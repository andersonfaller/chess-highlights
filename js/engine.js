// Stockfish (WASM, single-threaded) wrapped as a pool of web workers.
// Each analysis splits the legal moves across the workers with `searchmoves`
// and asks for one MultiPV line per move, so every legal move gets a score.

const ENGINE_URL = new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url).href;
const HASH_MB = 32;
const DEFAULT_RATIO = 1.55;

export function parseInfo(line) {
  const t = line.split(' ');
  const out = { depth: 0, multipv: 0, score: null, move: null, bound: false };
  for (let i = 1; i < t.length; i++) {
    switch (t[i]) {
      case 'depth': out.depth = +t[++i]; break;
      case 'multipv': out.multipv = +t[++i]; break;
      case 'score': {
        const kind = t[++i];
        const v = +t[++i];
        out.score = kind === 'mate' ? { mate: v } : { cp: v };
        break;
      }
      case 'lowerbound':
      case 'upperbound': out.bound = true; break;
      case 'pv': out.move = t[i + 1] || null; i = t.length; break;
    }
  }
  if (!out.multipv || !out.score || !out.move || out.bound) return null;
  return out;
}

class Engine {
  constructor(onCrash) {
    this.onCrash = onCrash;
    this.job = null;      // job currently searching
    this.pending = null;  // job waiting for the current search to stop
    this.searching = false;
    this.ready = this._spawn();
  }

  _spawn() {
    this.worker = new Worker(ENGINE_URL);
    this.searching = false;
    return new Promise((resolve, reject) => {
      let stage = 0;
      this.worker.onerror = (e) => {
        e.preventDefault?.();
        if (stage < 2) reject(e);
        else this._crash();
      };
      this.worker.onmessage = (e) => {
        const line = String(e.data);
        if (stage === 0 && line === 'uciok') {
          stage = 1;
          this.send(`setoption name Hash value ${HASH_MB}`);
          this.send('isready');
        } else if (stage === 1 && line === 'readyok') {
          stage = 2;
          this.worker.onmessage = (ev) => this._line(String(ev.data));
          resolve();
        }
      };
      this.send('uci');
    });
  }

  _crash() {
    const job = this.job || this.pending;
    this.job = this.pending = null;
    try { this.worker.terminate(); } catch { /* already gone */ }
    this.ready = this._spawn().catch(() => {});
    if (job && !job.cancelled) job.onFail?.();
    this.onCrash?.();
  }

  send(cmd) { this.worker.postMessage(cmd); }

  run(job) {
    if (this.searching) {
      if (this.job) this.job.cancelled = true;
      if (this.pending) this.pending.cancelled = true;
      this.pending = job;
      this.send('stop');
    } else {
      this._start(job);
    }
  }

  cancel() {
    if (this.pending) { this.pending.cancelled = true; this.pending = null; }
    if (this.job) this.job.cancelled = true;
    if (this.searching) this.send('stop');
  }

  _start(job) {
    if (job.cancelled) return;
    this.job = job;
    this.searching = true;
    job.t0 = performance.now();
    this.send(`setoption name MultiPV value ${job.moves.length}`);
    this.send(`position fen ${job.fen}`);
    this.send(`go depth ${job.depth} searchmoves ${job.moves.join(' ')}`);
  }

  _line(line) {
    if (line.startsWith('bestmove')) {
      const done = this.job;
      this.job = null;
      this.searching = false;
      if (done && !done.cancelled) done.finish();
      const next = this.pending;
      this.pending = null;
      if (next && !next.cancelled) this._start(next);
      return;
    }
    if (line.startsWith('info') && this.job && !this.job.cancelled) {
      const info = parseInfo(line);
      if (info) this.job.info(info);
    }
  }
}

// One engine's share of an analysis.
class Job {
  constructor(fen, moves, depth, onChange) {
    this.fen = fen;
    this.moves = moves;
    this.depth = depth;
    this.onChange = onChange;
    this.results = new Map();   // uci -> { score, depth }
    this.completed = 0;         // deepest depth reached by every move of this job
    this.times = [0];           // times[d] = ms (since t0) when depth d completed
    this.ratio = DEFAULT_RATIO; // estimated cost growth per extra ply
    this.done = false;
    this.cancelled = false;
    this.maxProgress = 0;
    this.t0 = 0;
  }

  info({ depth, score, move }) {
    if (!this.moves.includes(move)) return;
    this.results.set(move, { score, depth });
    if (this.results.size < this.moves.length) return;
    let min = Infinity;
    for (const r of this.results.values()) min = Math.min(min, r.depth);
    if (min > this.completed) {
      const now = performance.now() - this.t0;
      for (let d = this.completed + 1; d <= min; d++) this.times[d] = now;
      this.completed = min;
      this._updateRatio();
      this.onChange();
    }
  }

  finish() {
    this.done = true;
    this.completed = Math.max(this.completed, this.depth);
    this.onChange();
  }

  _updateRatio() {
    const d = this.completed;
    if (d < 3) return;
    const a = this.times[d] - this.times[d - 1];
    const b = this.times[d - 1] - this.times[d - 2];
    if (a < 15 || b < 8) return; // too fast to measure anything useful
    const r = Math.min(3, Math.max(1.2, a / b));
    this.ratio = this.ratio * 0.6 + r * 0.4;
  }

  // Estimated fraction of the work done, assuming each ply costs `ratio` times the previous one.
  progress(now) {
    if (this.done) return 1;
    if (!this.t0) return 0;
    const D = this.depth;
    const r = this.ratio;
    const P = (d) => (Math.pow(r, d) - 1) / (Math.pow(r, D) - 1);
    const c = Math.min(this.completed, D - 1);
    const tc = this.times[c] || 0;
    const last = c >= 1 ? Math.max(4, tc - (this.times[c - 1] || 0)) : 4;
    const expected = last * r;
    const x = (now - this.t0 - tc) / expected;
    const p = P(c) + (P(c + 1) - P(c)) * (1 - Math.exp(-1.25 * x));
    this.maxProgress = Math.max(this.maxProgress, Math.min(0.995, p));
    return this.maxProgress;
  }
}

export class EnginePool {
  constructor(size) {
    this.size = size;
    this.engines = [];
    this.jobs = [];
    this.onCrash = null;
  }

  async init() {
    this.engines = Array.from({ length: this.size }, () => new Engine(() => this.onCrash?.()));
    await Promise.all(this.engines.map((e) => e.ready));
  }

  // moves: array of UCI strings. Calls onUpdate(resultsMap, depthInfo) after each completed ply.
  analyze({ fen, moves, depth }, { onUpdate, onDone, onFail }) {
    this.stop();
    const n = Math.min(this.engines.length, moves.length);
    const chunks = Array.from({ length: n }, () => []);
    moves.forEach((m, i) => chunks[i % n].push(m));

    const run = { finished: false };
    const changed = () => {
      if (run.finished) return;
      const merged = new Map();
      for (const j of jobs) for (const [k, v] of j.results) merged.set(k, v);
      const complete = jobs.every((j) => j.done);
      const minDepth = Math.min(...jobs.map((j) => j.completed));
      const maxDepth = Math.max(...jobs.map((j) => j.completed));
      onUpdate?.(merged, { minDepth, maxDepth, complete });
      if (complete) { run.finished = true; onDone?.(merged); }
    };
    const fail = () => {
      if (run.finished) return;
      run.finished = true;
      for (const j of jobs) j.cancelled = true;
      onFail?.();
    };
    const jobs = chunks.map((c) => {
      const j = new Job(fen, c, depth, changed);
      j.onFail = fail;
      return j;
    });
    this.jobs = jobs;
    jobs.forEach((j, i) => this.engines[i].run(j));
  }

  progress() {
    if (!this.jobs.length) return 0;
    const now = performance.now();
    let sum = 0;
    for (const j of this.jobs) sum += j.progress(now);
    return sum / this.jobs.length;
  }

  stop() {
    for (const e of this.engines) e.cancel();
    this.jobs = [];
  }
}

export function defaultPoolSize() {
  const hc = navigator.hardwareConcurrency || 2;
  return Math.max(1, Math.min(4, hc - 1));
}
