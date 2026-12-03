// A small read-only chessboard: pieces, last-move highlight, arrows and a
// move-classification badge.

const FILES = 'abcdefgh';
const NS = 'http://www.w3.org/2000/svg';

export class Board {
  constructor(el) {
    this.el = el;
    this.flipped = false;
    el.classList.add('board');
    this.squares = document.createElement('div');
    this.squares.className = 'squares';
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.setAttribute('viewBox', '0 0 800 800');
    this.svg.classList.add('arrows');
    this.svg.innerHTML = `<defs>
      ${['best', 'played', 'human'].map((k) => `<marker id="ah-${k}" markerWidth="4" markerHeight="4" refX="2.2" refY="2" orient="auto">
        <path d="M0,0 L4,2 L0,4 z" class="ah-${k}"/></marker>`).join('')}
    </defs><g class="arrow-layer"></g>`;
    el.append(this.squares, this.svg);
  }

  setFlipped(f) {
    this.flipped = f;
    if (this.state) this.render(this.state);
  }

  xy(sq) {
    let f = FILES.indexOf(sq[0]);
    let r = 8 - Number(sq[1]);
    if (this.flipped) { f = 7 - f; r = 7 - r; }
    return [f, r];
  }

  /** state: { fen, lastMove: {from,to}, badge: {square, cls, label}, arrows: [{from,to,kind}] } */
  render(state) {
    this.state = state;
    const rows = state.fen.split(' ')[0].split('/');
    const grid = [];
    rows.forEach((row, r) => {
      let f = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) { f += Number(ch); continue; }
        grid[r * 8 + f] = ch;
        f++;
      }
    });
    const frag = document.createDocumentFragment();
    for (let vr = 0; vr < 8; vr++) {
      for (let vf = 0; vf < 8; vf++) {
        const f = this.flipped ? 7 - vf : vf;
        const r = this.flipped ? 7 - vr : vr;
        const sq = FILES[f] + (8 - r);
        const d = document.createElement('div');
        d.className = 'sq ' + ((f + r) % 2 ? 'dark' : 'light');
        if (state.lastMove && (sq === state.lastMove.from || sq === state.lastMove.to)) {
          d.classList.add('hl');
          if (state.badge) d.classList.add('hl-' + state.badge.cls);
        }
        const p = grid[r * 8 + f];
        if (p) {
          const img = document.createElement('img');
          const color = p === p.toUpperCase() ? 'w' : 'b';
          img.src = `pieces/${color}${p.toUpperCase()}.svg`;
          img.alt = p;
          img.draggable = false;
          d.append(img);
        }
        if (vf === 0) d.insertAdjacentHTML('beforeend', `<span class="coord rank">${8 - r}</span>`);
        if (vr === 7) d.insertAdjacentHTML('beforeend', `<span class="coord file">${FILES[f]}</span>`);
        if (state.badge && sq === state.badge.square) {
          const b = document.createElement('span');
          b.className = 'badge';
          b.innerHTML = classIcon(state.badge.cls);
          d.append(b);
        }
        frag.append(d);
      }
    }
    this.squares.replaceChildren(frag);

    const layer = this.svg.querySelector('.arrow-layer');
    layer.replaceChildren();
    for (const a of state.arrows || []) {
      const [x1, y1] = this.xy(a.from).map((v) => v * 100 + 50);
      const [x2, y2] = this.xy(a.to).map((v) => v * 100 + 50);
      const len = Math.hypot(x2 - x1, y2 - y1);
      const k = (len - 36) / len;
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', x1); line.setAttribute('y1', y1);
      line.setAttribute('x2', x1 + (x2 - x1) * k); line.setAttribute('y2', y1 + (y2 - y1) * k);
      line.setAttribute('class', 'arrow arrow-' + a.kind);
      line.setAttribute('marker-end', `url(#ah-${a.kind})`);
      layer.append(line);
    }
  }
}

export const CLASS_INFO = {
  brilliant: { label: 'Brilliant', sym: '!!' },
  great: { label: 'Great', sym: '!' },
  best: { label: 'Best', sym: '★' },
  excellent: { label: 'Excellent', sym: '👍' },
  good: { label: 'Good', sym: '✓' },
  book: { label: 'Book', sym: 'B' },
  inaccuracy: { label: 'Inaccuracy', sym: '?!' },
  mistake: { label: 'Mistake', sym: '?' },
  miss: { label: 'Miss', sym: '✕' },
  blunder: { label: 'Blunder', sym: '??' },
  forced: { label: 'Forced', sym: '→' },
};

export function classIcon(cls) {
  const sym = CLASS_INFO[cls]?.sym ?? '';
  const icon = cls === 'excellent'
    ? '<path d="M7.5 11v6h2v-6zm3 6h4.2c.6 0 1-.4 1.1-.9l.7-3.6c.1-.7-.4-1.3-1.1-1.3H13l.4-2.2c.1-.5-.3-1-.8-1L10.5 11z" fill="#fff"/>'
    : cls === 'book'
      ? '<path d="M7 8.5c1.6-.6 3.3-.5 5 .6 1.7-1.1 3.4-1.2 5-.6v8c-1.6-.6-3.3-.5-5 .6-1.7-1.1-3.4-1.2-5-.6z" fill="#fff"/>'
      : `<text x="12" y="12.5" text-anchor="middle" dominant-baseline="central" font-size="${sym.length > 1 ? 9.5 : 12}" font-weight="800" fill="#fff" font-family="system-ui, sans-serif">${sym}</text>`;
  return `<svg class="cls-icon cls-${cls}" viewBox="0 0 24 24" aria-label="${CLASS_INFO[cls]?.label ?? cls}" role="img"><circle cx="12" cy="12" r="11" class="cls-bg"/>${icon}</svg>`;
}
