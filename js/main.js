import { Chess, validateFen } from '../vendor/chess.js/chess.js';
import { Board } from './board.js';
import { EnginePool, defaultPoolSize } from './engine.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEFAULTS = { depth: 14, hue: 168, heat: 85, contrast: 50, board: 30 };
const STORE = 'move-heatmap.settings';
const FLOOR = 0.14; // intensity of the worst legal move: faint, but still visible

const $ = (s) => document.querySelector(s);

// ---------- state ----------

const settings = loadSettings();
let chess = new Chess();
let redoStack = [];
let orientation = 'w';
let moveIndex = new Map(); // uci -> verbose move, for the current position
let results = new Map();   // uci -> { score, depth }
let token = 0;
let ready = false;
let analysisTimer = 0;
let running = false;
let shown = 0;             // displayed progress (smoothed)

const ui = {
  fen: $('#fen'),
  fenRow: $('.fen-row'),
  copy: $('#copy'),
  undo: $('#undo'),
  redo: $('#redo'),
  evalText: $('#eval'),
  evalbar: $('#evalbar'),
  turn: $('#turn'),
  progress: $('#progress'),
  depthNow: $('#depth-now'),
  note: $('#note'),
};

const board = new Board($('#board'), { onMove: (m) => play(m) });
const pool = new EnginePool(defaultPoolSize());

// ---------- settings ----------

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings() {
  try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch { /* private mode */ }
}

function applyTheme() {
  const root = document.documentElement.style;
  root.setProperty('--hue', settings.hue);
  root.setProperty('--heat', (settings.heat / 100).toFixed(2));
  // Board tone: 0 = almost flat stone, 100 = high contrast.
  const t = settings.board / 100;
  const sat = 2 + t * 6;
  root.setProperty('--sq-light', `hsl(40 ${sat}% ${80 + t * 6}%)`);
  root.setProperty('--sq-dark', `hsl(40 ${sat * 0.8}% ${76 - t * 40}%)`);
}

const sliders = [
  { id: 'depth', key: 'depth', fmt: (v) => v },
  { id: 'hue', key: 'hue', fmt: (v) => v },
  { id: 'heat', key: 'heat', fmt: (v) => v },
  { id: 'contrast', key: 'contrast', fmt: (v) => v },
  { id: 'board-tone', key: 'board', fmt: (v) => v },
];

function paintSlider(input) {
  const pct = ((input.value - input.min) / (input.max - input.min)) * 100;
  input.style.setProperty('--pct', `${pct}%`);
}

for (const s of sliders) {
  const input = document.getElementById(s.id);
  const out = document.getElementById(`${s.id}-out`);
  input.value = settings[s.key];
  out.textContent = s.fmt(settings[s.key]);
  paintSlider(input);
  input.addEventListener('input', () => {
    settings[s.key] = +input.value;
    out.textContent = s.fmt(settings[s.key]);
    paintSlider(input);
    if (s.key !== 'depth') {
      applyTheme();
      renderHeat();
    }
  });
  input.addEventListener('change', () => {
    saveSettings();
    if (s.key === 'depth') analyze();
  });
}

// ---------- scoring ----------

// Expected score in [-1, 1] for the side to move.
function winProb(score) {
  if (score.mate != null) {
    const n = Math.min(Math.abs(score.mate), 99);
    return score.mate > 0 ? 1 - n * 1e-4 : -1 + n * 1e-4;
  }
  return 2 / (1 + Math.exp(-0.00368208 * score.cp)) - 1;
}

// Contrast slider -> falloff scale (in win-probability units).
function falloff() {
  const c = settings.contrast / 100;
  return Math.exp(Math.log(0.6) + (Math.log(0.012) - Math.log(0.6)) * c);
}

function fmtScore(score, turn, digits = 1) {
  const sign = turn === 'w' ? 1 : -1;
  if (score.mate != null) {
    const m = score.mate * sign;
    return `#${m < 0 ? '−' : ''}${Math.abs(m)}`;
  }
  const v = (score.cp * sign) / 100;
  const abs = Math.abs(v);
  const s = abs.toFixed(abs >= 10 ? Math.max(0, digits - 1) : digits);
  if (+s === 0) return (0).toFixed(digits);
  return `${v > 0 ? '+' : '−'}${s}`;
}

function heatMoves() {
  const turn = chess.turn();
  const list = [];
  for (const [uci, r] of results) {
    const m = moveIndex.get(uci);
    if (m) list.push({ m, r, v: winProb(r.score) });
  }
  if (!list.length) return { moves: [], best: null };
  let best = list[0];
  let worst = list[0];
  for (const x of list) {
    if (x.v > best.v) best = x;
    if (x.v < worst.v) worst = x;
  }
  const k = falloff();
  const rawMin = Math.exp(-(best.v - worst.v) / k);
  const span = 1 - rawMin;
  const moves = list.map(({ m, r, v }) => {
    const raw = Math.exp(-(best.v - v) / k);
    const norm = span > 1e-9 ? (raw - rawMin) / span : 1;
    return {
      from: m.from,
      to: m.to,
      promotion: m.promotion,
      intensity: FLOOR + (1 - FLOOR) * norm,
      top: best.v - v < 1e-9,
      label: fmtScore(r.score, turn),
    };
  });
  return { moves, best: best.r.score };
}

let heatFrame = 0;
function renderHeat() {
  if (heatFrame) return;
  heatFrame = requestAnimationFrame(() => {
    heatFrame = 0;
    const { moves, best } = heatMoves();
    board.setAnalysis(moves);
    renderEval(best);
  });
}

function renderEval(score) {
  const turn = chess.turn();
  if (!score) {
    ui.evalText.classList.add('stale');
    return;
  }
  ui.evalText.classList.toggle('stale', running);
  ui.evalText.textContent = fmtScore(score, turn, 2);
  const white = winProb(score) * (turn === 'w' ? 1 : -1);
  ui.evalbar.style.setProperty('--w', ((white + 1) / 2).toFixed(4));
}

// ---------- analysis ----------

function analyze() {
  clearTimeout(analysisTimer);
  token++;
  results = new Map();
  moveIndex = new Map(chess.moves({ verbose: true }).map((m) => [m.lan, m]));
  board.setAnalysis([]);
  ui.depthNow.textContent = '';
  shown = 0;
  setBar(0);
  ui.progress.classList.remove('done');

  if (!moveIndex.size) {
    pool.stop();
    running = false;
    ui.evalText.classList.remove('stale');
    if (chess.isCheckmate()) {
      ui.evalText.textContent = chess.turn() === 'w' ? '0–1' : '1–0';
      ui.evalbar.style.setProperty('--w', chess.turn() === 'w' ? '0' : '1');
    } else {
      ui.evalText.textContent = '½–½';
      ui.evalbar.style.setProperty('--w', '.5');
    }
    return;
  }
  if (!ready) return; // picked up once the engines are loaded

  running = true;
  ui.evalText.classList.add('stale');
  const my = token;
  const fen = chess.fen();
  const moves = [...moveIndex.keys()];
  analysisTimer = setTimeout(() => {
    pool.analyze({ fen, moves, depth: settings.depth }, {
      onUpdate: (res, info) => {
        if (my !== token) return;
        results = res;
        ui.depthNow.textContent = info.minDepth || '';
        renderHeat();
      },
      onDone: () => {
        if (my !== token) return;
        running = false;
        ui.progress.classList.add('done');
        renderHeat();
      },
      onFail: () => {
        if (my !== token) return;
        running = false;
        // The engine crashed on this position; it restarts itself, try once more.
        setTimeout(() => { if (my === token) analyze(); }, 300);
      },
    });
    tick();
  }, 40);
}

function setBar(p) {
  ui.progress.style.setProperty('--p', p.toFixed(4));
}

let ticking = false;
function tick() {
  if (ticking) return;
  ticking = true;
  const step = () => {
    const target = running ? pool.progress() : 1;
    shown += (target - shown) * (running ? 0.12 : 0.25);
    if (!running && target - shown < 0.002) shown = 1;
    setBar(shown);
    if (running || shown < 1) requestAnimationFrame(step);
    else ticking = false;
  };
  requestAnimationFrame(step);
}

// ---------- game state ----------

function refresh() {
  const last = chess.history({ verbose: true }).at(-1);
  board.setPosition(chess, last ? { from: last.from, to: last.to } : null);
  const fen = chess.fen();
  if (document.activeElement !== ui.fen) ui.fen.value = fen;
  ui.turn.className = `turn ${chess.turn()}`;
  ui.undo.disabled = !chess.history().length;
  ui.redo.disabled = !redoStack.length;
  try { history.replaceState(null, '', `#${fen.replaceAll(' ', '_')}`); } catch { /* sandboxed */ }
  if (chess.isCheckmate()) board.setOverlay(chess.turn() === 'w' ? '0–1' : '1–0');
  else if (chess.isStalemate()) board.setOverlay('½–½');
  else board.setOverlay(null);
  analyze();
}

function play(m) {
  try {
    chess.move(m);
  } catch {
    board.setPosition(chess);
    return;
  }
  redoStack = [];
  refresh();
}

function undo() {
  const m = chess.undo();
  if (!m) return;
  redoStack.push(m);
  refresh();
}

function redo() {
  const m = redoStack.pop();
  if (!m) return;
  chess.move({ from: m.from, to: m.to, promotion: m.promotion });
  refresh();
}

function normalizeFen(text) {
  const parts = text.trim().replace(/_/g, ' ').split(/\s+/);
  if (!parts[0] || parts.length > 6) return null;
  const defaults = ['', 'w', '-', '-', '0', '1'];
  for (let i = parts.length; i < 6; i++) parts.push(defaults[i]);
  if (!/^([pnbrqkPNBRQK1-8]+\/){7}[pnbrqkPNBRQK1-8]+$/.test(parts[0])) return null;
  return sanitize(parts);
}

// Drop castling rights and en-passant squares the position cannot back up
// (chess.js keeps them as given, which would allow impossible moves).
function sanitize(parts) {
  const rows = parts[0].split('/');
  const at = (sq) => {
    let f = 0;
    for (const ch of rows[8 - +sq[1]] || '') {
      if (ch >= '1' && ch <= '8') f += +ch;
      else if (f++ === sq.charCodeAt(0) - 97) return ch;
    }
    return null;
  };
  const need = { K: ['e1', 'K', 'h1', 'R'], Q: ['e1', 'K', 'a1', 'R'], k: ['e8', 'k', 'h8', 'r'], q: ['e8', 'k', 'a8', 'r'] };
  const rights = [...'KQkq'].filter((c) => parts[2].includes(c) && at(need[c][0]) === need[c][1] && at(need[c][2]) === need[c][3]);
  parts[2] = rights.join('') || '-';

  const ep = parts[3];
  if (ep !== '-') {
    const white = parts[1] === 'w';
    const ok = /^[a-h][36]$/.test(ep)
      && ep[1] === (white ? '6' : '3')
      && at(ep[0] + (white ? '5' : '4')) === (white ? 'p' : 'P')
      && !at(ep) && !at(ep[0] + (white ? '7' : '2'));
    if (!ok) parts[3] = '-';
  }
  return parts.join(' ');
}

// The side that just moved must not be left in check.
function legalForEngine(fen) {
  const p = fen.split(' ');
  p[1] = p[1] === 'w' ? 'b' : 'w';
  p[3] = '-';
  try {
    return !new Chess(p.join(' ')).inCheck();
  } catch {
    return false;
  }
}

function loadFen(text) {
  const fen = normalizeFen(text || '');
  if (!fen || !validateFen(fen).ok || !legalForEngine(fen)) return false;
  chess = new Chess(fen);
  redoStack = [];
  refresh();
  return true;
}

function flashInvalid() {
  ui.fenRow.classList.remove('invalid');
  void ui.fenRow.offsetWidth;
  ui.fenRow.classList.add('invalid');
  setTimeout(() => ui.fenRow.classList.remove('invalid'), 700);
}

function flip() {
  orientation = orientation === 'w' ? 'b' : 'w';
  board.setOrientation(orientation);
  ui.evalbar.classList.toggle('flipped', orientation === 'b');
}

// ---------- wiring ----------

ui.fen.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    if (loadFen(ui.fen.value)) ui.fen.blur();
    else flashInvalid();
  } else if (e.key === 'Escape') {
    ui.fen.value = chess.fen();
    ui.fen.blur();
  }
});
ui.fen.addEventListener('paste', () => {
  setTimeout(() => {
    if (loadFen(ui.fen.value)) ui.fen.blur();
    else flashInvalid();
  });
});
ui.fen.addEventListener('focus', () => ui.fen.select());
ui.fen.addEventListener('blur', () => { ui.fen.value = chess.fen(); });

document.addEventListener('paste', (e) => {
  if (e.target === ui.fen) return;
  const text = e.clipboardData?.getData('text') || '';
  if (text && loadFen(text)) e.preventDefault();
});

ui.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(chess.fen());
    ui.copy.classList.add('ok');
    setTimeout(() => ui.copy.classList.remove('ok'), 1100);
  } catch {
    ui.fen.focus();
  }
});

$('#start').addEventListener('click', () => loadFen(START));
ui.undo.addEventListener('click', undo);
ui.redo.addEventListener('click', redo);
$('#flip').addEventListener('click', flip);

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t instanceof HTMLInputElement && (t.type !== 'range' || e.key.startsWith('Arrow'))) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); undo(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); redo(); }
  else if (e.key === 'f' || e.key === 'F') flip();
});

window.addEventListener('hashchange', () => {
  const fen = decodeURIComponent(location.hash.slice(1));
  if (fen && normalizeFen(fen) !== chess.fen()) loadFen(fen);
});

// ---------- boot ----------

applyTheme();
const initial = decodeURIComponent(location.hash.slice(1));
if (!initial || !loadFen(initial)) loadFen(START);

pool.onCrash = () => {};
pool.init().then(() => {
  ready = true;
  ui.progress.classList.remove('loading');
  analyze();
}).catch((err) => {
  console.error(err);
  ui.progress.classList.remove('loading');
  ui.progress.classList.add('error');
  ui.note.hidden = false;
  ui.note.textContent = location.protocol === 'file:'
    ? 'Serve over http to run the engine.'
    : 'Engine failed to load.';
});
