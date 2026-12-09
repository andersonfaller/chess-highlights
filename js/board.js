// Minimal DOM chessboard: pieces, drag & click moves, promotion picker and the move heatmap.

const FILES = 'abcdefgh';
const PROMO = ['q', 'n', 'r', 'b'];
const DIM = 0.16; // how much the unfocused heat fades while a piece or square is focused

const fileOf = (sq) => sq.charCodeAt(0) - 97;
const rankOf = (sq) => +sq[1] - 1;
const isLight = (sq) => (fileOf(sq) + rankOf(sq)) % 2 === 1;

export class Board {
  constructor(root, { onMove } = {}) {
    this.root = root;
    this.onMove = onMove;
    this.orientation = 'w';
    this.position = new Map(); // square -> { type, color }
    this.pieceEls = new Map(); // square -> element
    this.legal = [];
    this.turn = 'w';
    this.lastMove = null;
    this.checkSq = null;
    this.analysis = [];
    this.hover = null;
    this.selected = null;
    this.drag = null;
    this.promo = null;
    this._build();
    this._bind();
  }

  // ---------- setup ----------

  _build() {
    const r = this.root;
    r.classList.add('board');
    r.innerHTML = '';
    const layer = (cls) => {
      const el = document.createElement('div');
      el.className = `layer ${cls}`;
      r.appendChild(el);
      return el;
    };
    this.sqLayer = layer('squares');
    this.heatLayer = layer('heat');
    this.markLayer = layer('marks');
    this.pieceLayer = document.createElement('div');
    this.pieceLayer.className = 'pieces';
    r.appendChild(this.pieceLayer);
    this.labelLayer = layer('labels');
    this.overlay = document.createElement('div');
    this.overlay.className = 'overlay';
    r.appendChild(this.overlay);

    this.cells = { sq: [], heat: [], mark: [], label: [] };
    for (let i = 0; i < 64; i++) {
      for (const [key, parent, cls] of [
        ['sq', this.sqLayer, 'sq'],
        ['heat', this.heatLayer, 'tile'],
        ['mark', this.markLayer, 'mark'],
        ['label', this.labelLayer, 'lbl'],
      ]) {
        const c = document.createElement('div');
        c.className = cls;
        parent.appendChild(c);
        this.cells[key].push(c);
      }
    }
    this._layout();
  }

  _squareAt(i) {
    const col = i & 7;
    const row = i >> 3;
    const f = this.orientation === 'w' ? col : 7 - col;
    const rk = this.orientation === 'w' ? 7 - row : row;
    return FILES[f] + (rk + 1);
  }

  _indexOf(sq) {
    const f = fileOf(sq);
    const rk = rankOf(sq);
    const col = this.orientation === 'w' ? f : 7 - f;
    const row = this.orientation === 'w' ? 7 - rk : rk;
    return row * 8 + col;
  }

  _layout() {
    for (let i = 0; i < 64; i++) {
      const sq = this._squareAt(i);
      const c = this.cells.sq[i];
      c.className = `sq ${isLight(sq) ? 'light' : 'dark'}`;
      c.innerHTML = '';
      const col = i & 7;
      const row = i >> 3;
      if (row === 7) c.insertAdjacentHTML('beforeend', `<span class="coord file">${sq[0]}</span>`);
      if (col === 0) c.insertAdjacentHTML('beforeend', `<span class="coord rank">${sq[1]}</span>`);
    }
  }

  setOrientation(color) {
    if (color === this.orientation) return;
    this.orientation = color;
    this._layout();
    for (const [sq, el] of this.pieceEls) this._place(el, sq);
    this._closePromo();
    this._renderMarks();
    this._renderHeat();
  }

  // ---------- position ----------

  setPosition(chess, lastMove = null) {
    if (this.drag) {
      // Position changed under a drag (e.g. undo via keyboard): drop it back first.
      const { el, from } = this.drag;
      this.drag = null;
      el?.classList.remove('dragging', 'lift');
      if (el) this._place(el, from, true);
    }
    this.turn = chess.turn();
    this.legal = chess.moves({ verbose: true });
    this.lastMove = lastMove;
    this.checkSq = null;

    const next = new Map();
    for (const row of chess.board()) {
      for (const p of row) {
        if (!p) continue;
        next.set(p.square, { type: p.type, color: p.color });
        if (p.type === 'k' && p.color === this.turn && chess.inCheck()) this.checkSq = p.square;
      }
    }
    this.position = next;
    this._syncPieces();

    if (this.selected && !this._movesFrom(this.selected).length) this.selected = null;
    this._closePromo();
    this._renderMarks();
    this._renderHeat();
  }

  _syncPieces() {
    const old = new Map(this.pieceEls);
    const els = new Map();
    const missing = [];
    for (const [sq, p] of this.position) {
      const code = p.color + p.type.toUpperCase();
      const el = old.get(sq);
      if (el && el.dataset.code === code) {
        els.set(sq, el);
        old.delete(sq);
      } else {
        missing.push([sq, code]);
      }
    }
    const animate = missing.length <= 6;
    for (const [sq, code] of missing) {
      let from = null;
      let best = Infinity;
      if (animate) {
        for (const [osq, el] of old) {
          if (el.dataset.code !== code) continue;
          const d = Math.hypot(fileOf(osq) - fileOf(sq), rankOf(osq) - rankOf(sq));
          if (d < best) { best = d; from = osq; }
        }
      }
      if (from) {
        const el = old.get(from);
        old.delete(from);
        this._place(el, sq);
        els.set(sq, el);
      } else {
        const el = document.createElement('div');
        el.className = `piece ${code} enter`;
        el.dataset.code = code;
        this._place(el, sq, true);
        this.pieceLayer.appendChild(el);
        requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('enter')));
        els.set(sq, el);
      }
    }
    for (const el of old.values()) {
      el.classList.add('leave');
      setTimeout(() => el.remove(), 260);
    }
    this.pieceEls = els;
  }

  _place(el, sq, instant = false) {
    const i = this._indexOf(sq);
    const t = `translate(${(i & 7) * 100}%, ${(i >> 3) * 100}%)`;
    if (instant) {
      el.style.transition = 'none';
      el.style.transform = t;
      void el.offsetWidth;
      el.style.transition = '';
    } else {
      el.style.transform = t;
    }
  }

  // ---------- analysis / heat ----------

  // moves: [{ from, to, promotion, intensity (0..1), top (bool), label }]
  setAnalysis(moves) {
    this.analysis = moves;
    this._renderHeat();
  }

  setOverlay(text) {
    this.overlay.textContent = text || '';
    this.overlay.classList.toggle('on', !!text);
  }

  _focus() {
    const sq = this.drag?.from || this.selected || this.hover;
    if (!sq) return null;
    if (this.analysis.some((m) => m.from === sq)) return { type: 'from', sq };
    if (!this.drag && !this.selected && this.analysis.some((m) => m.to === sq)) return { type: 'to', sq };
    return null;
  }

  _renderHeat() {
    const all = new Map();
    const bump = (map, sq, m) => {
      const cur = map.get(sq);
      if (!cur || m.intensity > cur.intensity) map.set(sq, { intensity: m.intensity, top: m.top || cur?.top, move: m });
      else if (m.top) cur.top = true;
    };
    for (const m of this.analysis) { bump(all, m.from, m); bump(all, m.to, m); }

    const focus = this._focus();
    let focused = null;
    const labels = new Map();
    if (focus) {
      focused = new Map();
      for (const m of this.analysis) {
        if ((focus.type === 'from' ? m.from : m.to) !== focus.sq) continue;
        bump(focused, m.from, m);
        bump(focused, m.to, m);
        const at = focus.type === 'from' ? m.to : m.from;
        const cur = labels.get(at);
        if (!cur || m.intensity > cur.intensity) labels.set(at, m);
      }
    }

    for (let i = 0; i < 64; i++) {
      const sq = this._squareAt(i);
      const tile = this.cells.heat[i];
      const f = focused?.get(sq);
      const a = all.get(sq);
      let v = 0;
      let top = false;
      if (focused) {
        if (f) { v = f.intensity; top = f.top; } else if (a) v = a.intensity * DIM;
      } else if (a) { v = a.intensity; top = a.top; }
      tile.style.setProperty('--i', v.toFixed(3));
      tile.classList.toggle('top', top && v > 0);
      const lbl = this.cells.label[i];
      const m = labels.get(sq);
      if (m) lbl.dataset.v = m.label;
      lbl.classList.toggle('on', !!m);
      lbl.classList.toggle('light', isLight(sq));
    }
    this.root.classList.toggle('focused', !!focused);
  }

  // ---------- marks ----------

  _renderMarks() {
    const targets = new Set(this.selected ? this._movesFrom(this.selected).map((m) => m.to) : []);
    for (let i = 0; i < 64; i++) {
      const sq = this._squareAt(i);
      const c = this.cells.mark[i];
      c.className = 'mark';
      if (this.lastMove && (sq === this.lastMove.from || sq === this.lastMove.to)) c.classList.add('last');
      if (sq === this.checkSq) c.classList.add('check');
      if (sq === this.selected) c.classList.add('sel');
      if (targets.has(sq)) c.classList.add(this.position.has(sq) ? 'cap' : 'dot');
      if (this.drag && sq === this.hover && sq !== this.drag.from && targets.has(sq)) c.classList.add('over');
    }
  }

  // ---------- interaction ----------

  _movesFrom(sq) { return this.legal.filter((m) => m.from === sq); }

  _sqFromPoint(x, y) {
    const r = this.root.getBoundingClientRect();
    const col = Math.floor(((x - r.left) / r.width) * 8);
    const row = Math.floor(((y - r.top) / r.height) * 8);
    if (col < 0 || col > 7 || row < 0 || row > 7) return null;
    return this._squareAt(row * 8 + col);
  }

  _bind() {
    this.root.addEventListener('pointerdown', (e) => this._down(e));
    window.addEventListener('pointermove', (e) => this._move(e));
    window.addEventListener('pointerup', (e) => this._up(e));
    window.addEventListener('pointercancel', () => this._cancelDrag());
    this.root.addEventListener('pointerleave', (e) => {
      if (this.drag || e.pointerType !== 'mouse') return;
      this._setHover(null);
    });
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  _setHover(sq) {
    if (sq === this.hover) return;
    this.hover = sq;
    if (this.drag) this._renderMarks();
    this._renderHeat();
  }

  _down(e) {
    if (e.button !== 0 || this.promo) return;
    const sq = this._sqFromPoint(e.clientX, e.clientY);
    if (!sq) return;
    e.preventDefault();
    if (this.selected && this.selected !== sq && this._movesFrom(this.selected).some((m) => m.to === sq)) {
      this._attempt(this.selected, sq, true);
      return;
    }
    const p = this.position.get(sq);
    if (p && p.color === this.turn && this._movesFrom(sq).length) {
      const el = this.pieceEls.get(sq);
      const r = this.root.getBoundingClientRect();
      this.drag = { from: sq, el, x0: e.clientX, y0: e.clientY, moved: false, was: this.selected === sq, size: r.width / 8, rect: r };
      this.selected = sq;
      this.hover = sq;
      el?.classList.add('lift');
      this._renderMarks();
      this._renderHeat();
      return;
    }
    if (this.selected) {
      this.selected = null;
      this._renderMarks();
      this._renderHeat();
    }
  }

  _move(e) {
    const d = this.drag;
    if (!d) {
      if (e.pointerType === 'mouse') {
        const r = this.root.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
        this._setHover(inside ? this._sqFromPoint(e.clientX, e.clientY) : null);
      }
      return;
    }
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 4) {
      d.moved = true;
      d.el?.classList.add('dragging');
    }
    if (d.moved && d.el) {
      const x = e.clientX - d.rect.left - d.size / 2;
      const y = e.clientY - d.rect.top - d.size / 2;
      d.el.style.transform = `translate(${x}px, ${y}px)`;
    }
    this._setHover(this._sqFromPoint(e.clientX, e.clientY));
  }

  _up(e) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    d.el?.classList.remove('dragging', 'lift');
    const sq = this._sqFromPoint(e.clientX, e.clientY);
    if (d.moved && sq && sq !== d.from && this._movesFrom(d.from).some((m) => m.to === sq)) {
      if (d.el) this._place(d.el, sq, true);
      this._attempt(d.from, sq, false);
      return;
    }
    if (d.el) this._place(d.el, d.from, !d.moved);
    if (!d.moved && d.was) this.selected = null;
    if (e.pointerType !== 'mouse') this.hover = null;
    this._renderMarks();
    this._renderHeat();
  }

  _cancelDrag() {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    d.el?.classList.remove('dragging', 'lift');
    if (d.el) this._place(d.el, d.from);
    this._renderMarks();
    this._renderHeat();
  }

  _attempt(from, to, animate) {
    const options = this._movesFrom(from).filter((m) => m.to === to);
    if (!options.length) return;
    if (options[0].promotion) {
      if (!animate) this.pieceEls.get(from) && this._place(this.pieceEls.get(from), to, true);
      this._openPromo(from, to);
      return;
    }
    this.selected = null;
    this.hover = null;
    this.onMove?.({ from, to });
  }

  _openPromo(from, to) {
    const color = this.turn;
    const i = this._indexOf(to);
    const col = i & 7;
    const top = (i >> 3) === 0;
    const box = document.createElement('div');
    box.className = `promo ${top ? 'down' : 'up'}`;
    box.style.left = `${col * 12.5}%`;
    PROMO.forEach((t, k) => {
      const b = document.createElement('button');
      b.className = `piece-btn ${color}${t.toUpperCase()}`;
      b.style.top = `${(top ? k : 7 - k) * 12.5}%`;
      b.setAttribute('aria-label', t);
      b.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        this._closePromo(false);
        this.selected = null;
        this.hover = null;
        this.onMove?.({ from, to, promotion: t });
      });
      box.appendChild(b);
    });
    const shade = document.createElement('div');
    shade.className = 'promo-shade';
    shade.addEventListener('pointerdown', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      this._closePromo();
    });
    this.root.append(shade, box);
    this.promo = { from, to, box, shade };
  }

  _closePromo(restore = true) {
    if (!this.promo) return;
    const { from, box, shade } = this.promo;
    box.remove();
    shade.remove();
    this.promo = null;
    if (restore) {
      const el = this.pieceEls.get(from);
      if (el) this._place(el, from);
      this.selected = null;
      this._renderMarks();
      this._renderHeat();
    }
  }
}
