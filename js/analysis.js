// Game Review logic, modelled on how Chess.com describes its Game Review:
//
// * Every position gets an "expected points" score (0..1, win = 1, draw = 0.5)
//   for the side to move. Chess.com gets it from its engine (Torch Human) and
//   the players' ratings; here it comes from Maia-3's value head plus a small
//   policy-guided search (Maia proposes the candidate moves, Maia judges the
//   resulting positions).
// * A move is classified by how many expected points it gives away compared
//   with the best move:  Best 0 · Excellent <0.02 · Good <0.05 ·
//   Inaccuracy <0.10 · Mistake <0.20 · Blunder >=0.20.
// * Special labels: Brilliant (a good piece sacrifice), Great (the only good
//   move), Miss (failing to punish the opponent's error), Book, Forced.
// * Accuracy uses the published Lichess formula on win percentages (Chess.com's
//   CAPS2 formula is not public), and the "game rating" is Maia's estimate of
//   the rating whose moves look most like the ones played.

import { Chess } from '../vendor/chess.js';
import { clampElo } from './maia.js';

export const CLASSES = [
  'brilliant', 'great', 'best', 'excellent', 'good', 'book',
  'inaccuracy', 'mistake', 'miss', 'blunder', 'forced',
];

export const ANALYSIS_DEPTHS = {
  fast: { depth: 1, width: [5] },
  standard: { depth: 2, width: [5, 3] },
  deep: { depth: 3, width: [6, 4, 2] },
};

const SEARCH_ELO = 2600; // the strongest Maia: used as the "engine"
const RATING_GRID = [600, 1000, 1400, 1800, 2200, 2600];
const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Moves are analyzed a few at a time so progress (and saved work) is steady. */
const POOL = 12;
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

const shortFen = (fen) => fen.split(' ').slice(0, 4).join(' ');

function playUci(fen, uci) {
  const c = new Chess(fen);
  c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  return c.fen();
}

/** Exact result for finished positions, from the side to move. */
function terminalValue(chess) {
  if (chess.isCheckmate()) return 0;
  if (chess.isStalemate() || chess.isInsufficientMaterial() || chess.isDrawByFiftyMoves()) return 0.5;
  return null;
}

// ── Search ───────────────────────────────────────────────────────────────────

export class Searcher {
  constructor(batcher, { depth, width }) {
    this.batcher = batcher;
    this.depth = depth;
    this.width = width;
    this.memo = new Map();
  }

  net(fen) {
    return this.batcher.evaluate(fen, SEARCH_ELO, SEARCH_ELO);
  }

  /** Expected score for the side to move, searched `depth` plies deep. */
  value(fen, depth) {
    const key = shortFen(fen) + '|' + depth;
    let p = this.memo.get(key);
    if (!p) {
      p = this.computeValue(fen, depth);
      this.memo.set(key, p);
    }
    return p;
  }

  async computeValue(fen, depth) {
    const t = terminalValue(new Chess(fen));
    if (t !== null) return t;
    const r = await this.net(fen);
    if (depth === 0) return r.value;
    const k = this.width[this.depth - depth] ?? 3;
    const moves = r.policy.slice(0, k).map(([m]) => m);
    const vals = await Promise.all(moves.map((m) => this.value(playUci(fen, m), depth - 1)));
    return Math.max(...vals.map((v) => 1 - v));
  }

  /**
   * Scores the candidate moves in a position (Maia's top choices plus
   * `extra`), each as the mover's expected score after the move.
   */
  async scoreMoves(fen, extra) {
    const r = await this.net(fen);
    const k = this.width[0];
    const set = new Set(r.policy.slice(0, k).map(([m]) => m));
    for (const m of extra) set.add(m);
    const moves = [...set];
    const vals = await Promise.all(moves.map((m) => this.value(playUci(fen, m), this.depth - 1)));
    return moves.map((m, i) => ({ uci: m, score: 1 - vals[i] })).sort((a, b) => b.score - a.score);
  }
}

// ── Material / sacrifices ────────────────────────────────────────────────────

/** Static exchange: what the side to move wins by capturing on `sq`. */
function see(chess, sq, depth = 0) {
  if (depth > 8) return 0;
  const target = chess.get(sq);
  if (!target) return 0;
  const caps = chess.moves({ verbose: true }).filter((m) => m.to === sq && m.captured);
  if (!caps.length) return 0;
  caps.sort((a, b) => VALUE[a.piece] - VALUE[b.piece] || (a.piece === 'k') - (b.piece === 'k'));
  const m = caps[0];
  chess.move(m);
  const gain = VALUE[target.type] - see(chess, sq, depth + 1);
  chess.undo();
  return Math.max(0, gain);
}

/** The most material the side to move can win with one capture sequence. */
function bestCaptureGain(chess) {
  let best = 0;
  const squares = new Set(chess.moves({ verbose: true }).filter((m) => m.captured).map((m) => m.to));
  for (const sq of squares) {
    const piece = chess.get(sq);
    if (!piece || piece.type === 'p') continue; // pawn sacrifices are not "brilliant"
    best = Math.max(best, see(chess, sq));
  }
  return best;
}

/**
 * True when a move leaves a piece (not just a pawn) en prise for clearly
 * less than it is worth: a sacrifice, as Chess.com's Brilliant requires.
 */
function isSacrifice(fenBefore, move) {
  const before = new Chess(fenBefore);
  const hangingBefore = (() => {
    // what the opponent could already win before the move (null move)
    const parts = fenBefore.split(' ');
    parts[1] = parts[1] === 'w' ? 'b' : 'w';
    parts[3] = '-';
    try { return bestCaptureGain(new Chess(parts.join(' '))); } catch { return 0; }
  })();
  const captured = move.captured ? VALUE[move.captured] : 0;
  before.move(move.san);
  if (before.isCheckmate()) return false;
  const gain = bestCaptureGain(before);
  return gain - captured >= 2 && gain > hangingBefore;
}

// ── Accuracy ─────────────────────────────────────────────────────────────────

/** Lichess move accuracy from the mover's win % before and after. */
export function moveAccuracy(beforePct, afterPct) {
  const diff = Math.max(0, beforePct - afterPct);
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * diff) - 3.1669 + 1));
}

function stdev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}

/** Lichess game accuracy: volatility-weighted mean and harmonic mean, averaged. */
function gameAccuracy(whitePcts, plies, color) {
  const n = whitePcts.length;
  const window = Math.max(2, Math.min(8, Math.floor(n / 10)));
  const weights = [];
  for (let i = 0; i < n - 1; i++) {
    const lo = Math.max(0, Math.min(i, n - window));
    weights.push(Math.max(0.5, Math.min(12, stdev(whitePcts.slice(lo, lo + window)))));
  }
  const acc = [], w = [];
  plies.forEach((p, i) => {
    if (p.color !== color) return;
    acc.push(p.accuracy);
    w.push(weights[i] ?? 1);
  });
  if (!acc.length) return null;
  const weighted = acc.reduce((s, a, i) => s + a * w[i], 0) / w.reduce((a, b) => a + b, 0);
  const harmonic = acc.length / acc.reduce((s, a) => s + 1 / Math.max(a, 1), 0);
  return (weighted + harmonic) / 2;
}

// ── Rating estimate ──────────────────────────────────────────────────────────

function estimateRating(logLik) {
  // logLik[g] summed over the player's moves for each grid rating
  let bi = 0;
  logLik.forEach((v, i) => { if (v > logLik[bi]) bi = i; });
  let elo = RATING_GRID[bi];
  if (bi > 0 && bi < RATING_GRID.length - 1) {
    const [a, b, c] = [logLik[bi - 1], logLik[bi], logLik[bi + 1]];
    const denom = a - 2 * b + c;
    if (denom < 0) elo += (0.5 * (a - c) / denom) * (RATING_GRID[1] - RATING_GRID[0]);
  }
  return Math.round(elo / 25) * 25;
}

// ── Game review ──────────────────────────────────────────────────────────────

/**
 * @param game { headers, startFen, moves: verbose chess.js moves }
 * @param openings  map "placement side castling" -> [eco, name]
 */
export async function reviewGame(batcher, game, openings, { level = 'standard', onProgress = () => {} } = {}) {
  const searcher = new Searcher(batcher, ANALYSIS_DEPTHS[level] || ANALYSIS_DEPTHS.standard);
  const whiteElo = clampElo(game.headers.WhiteElo);
  const blackElo = clampElo(game.headers.BlackElo);
  const moves = game.moves;
  const total = moves.length;

  // Book: positions on the opening list, while the game is still in it.
  let inBook = true;
  let opening = null;
  const book = moves.map((m) => {
    const entry = openings[m.after.split(' ').slice(0, 3).join(' ')];
    if (entry) opening = entry;
    inBook = inBook && !!entry;
    return inBook;
  });

  let done = 0;
  const tick = (phase) => onProgress({ phase, done: ++done, total: total * 2 });

  // Phase 1: engine-style scoring of every move.
  const scored = await mapPool(moves, POOL, async (m) => {
    const legal = new Chess(m.before).moves().length;
    const cands = await searcher.scoreMoves(m.before, [m.lan]);
    tick('Analyzing moves');
    return { legal, cands };
  });

  // Phase 2: how humans at each rating would play (Maia's policy).
  const human = await mapPool(moves, POOL, async (m, i) => {
    const white = m.color === 'w';
    const self = white ? whiteElo : blackElo;
    const oppo = white ? blackElo : whiteElo;
    // Maia at the grid ratings around the player's own (always) and at the
    // whole grid for the rating estimate (moves after the book only).
    const skipGrid = book[i] || scored[i].legal === 1;
    let hi = RATING_GRID.findIndex((e) => e >= self);
    if (hi <= 0) hi = Math.max(hi, 1);
    const lo = hi - 1;
    const needed = skipGrid ? [lo, hi] : RATING_GRID.map((_, g) => g);
    const evals = [];
    await Promise.all(needed.map(async (g) => { evals[g] = await batcher.evaluate(m.before, RATING_GRID[g], oppo); }));
    tick('Estimating ratings');
    const probAt = (r) => r.policy.find(([u]) => u === m.lan)?.[1] ?? 1e-4;
    // Interpolate between the two grid ratings around the player's rating.
    const t = Math.max(0, Math.min(1, (self - RATING_GRID[lo]) / (RATING_GRID[hi] - RATING_GRID[lo])));
    const near = t < 0.5 ? evals[lo] : evals[hi];
    return {
      logLik: skipGrid ? [] : evals.map((r) => Math.log(Math.max(probAt(r), 1e-4))),
      prob: probAt(evals[lo]) * (1 - t) + probAt(evals[hi]) * t,
      humanMove: near.policy[0],
    };
  });

  // Classify.
  const plies = [];
  for (let i = 0; i < total; i++) {
    const m = moves[i];
    const { legal, cands } = scored[i];
    const best = cands[0];
    const played = cands.find((c) => c.uci === m.lan);
    const second = cands.find((c) => c.uci !== best.uci);
    const loss = Math.max(0, best.score - played.score);
    const prev = plies[i - 1];

    let cls;
    if (legal === 1) cls = 'forced';
    else if (book[i]) cls = 'book';
    else if (loss < 0.005 || played.uci === best.uci) cls = 'best';
    else if (loss < 0.02) cls = 'excellent';
    else if (loss < 0.05) cls = 'good';
    else if (loss < 0.10) cls = 'inaccuracy';
    else if (loss < 0.20) cls = 'mistake';
    else cls = 'blunder';

    // Miss: the opponent just erred and this move lets them off the hook.
    if (prev && ['mistake', 'blunder', 'miss'].includes(prev.cls) &&
        ['inaccuracy', 'mistake', 'blunder'].includes(cls) && loss >= 0.08) {
      const beforeTheirError = 1 - prev.bestScore; // our score before their slip
      if (played.score >= beforeTheirError - 0.1) cls = 'miss';
    }

    const topChoice = played.uci === best.uci || loss < 0.005;
    if (topChoice && !['forced', 'book'].includes(cls)) {
      const onlyMove = second && best.score - second.score >= 0.15;
      const recapture = prev && prev.move.captured && m.to === prev.move.to;
      // Brilliant: a sound piece sacrifice that wasn't needed to stay alive
      // nor played from a position that was already totally won.
      if (loss <= 0.02 && played.score >= 0.4 && (best.score < 0.97 || played.score >= 0.999) &&
          isSacrifice(m.before, m)) {
        cls = 'brilliant';
      } else if (onlyMove && !recapture && (second.score < 0.5 || best.score - second.score >= 0.25)
                 && human[i].prob < 0.6) {
        cls = 'great';
      }
    }

    const beforePct = best.score * 100;
    const afterPct = played.score * 100;
    plies.push({
      ply: i,
      move: m,
      san: m.san,
      uci: m.lan,
      color: m.color,
      cls,
      loss,
      bestScore: best.score,
      playedScore: played.score,
      best: best.uci,
      bestSan: sanOf(m.before, best.uci),
      candidates: cands.slice(0, 4).map((c) => ({ ...c, san: sanOf(m.before, c.uci) })),
      accuracy: cls === 'book' || cls === 'forced' ? 100 : moveAccuracy(beforePct, afterPct),
      humanProb: human[i].prob,
      humanMove: human[i].humanMove[0],
      humanMoveSan: sanOf(m.before, human[i].humanMove[0]),
      humanMoveProb: human[i].humanMove[1],
    });
  }

  // Evaluation curve: White's expected score at every position.
  const curve = plies.map((p) => (p.color === 'w' ? p.bestScore : 1 - p.bestScore));
  const last = plies[total - 1];
  const endChess = new Chess(moves.length ? moves[total - 1].after : game.startFen);
  const endTerminal = terminalValue(endChess);
  const finalForMover = last ? last.playedScore : 0.5;
  let finalWhite = last ? (last.color === 'w' ? finalForMover : 1 - finalForMover) : 0.5;
  if (endTerminal !== null) finalWhite = endChess.turn() === 'w' ? endTerminal : 1 - endTerminal;
  curve.push(finalWhite);

  const pcts = curve.map((v) => v * 100);
  const summary = {};
  for (const color of ['w', 'b']) {
    const mine = plies.filter((p) => p.color === color);
    const counts = Object.fromEntries(CLASSES.map((c) => [c, 0]));
    mine.forEach((p) => counts[p.cls]++);
    const logLik = RATING_GRID.map((_, g) =>
      mine.reduce((s, p) => s + (book[p.ply] || p.cls === 'forced' ? 0 : human[p.ply].logLik[g]), 0));
    const counted = mine.filter((p) => !book[p.ply] && p.cls !== 'forced').length;
    summary[color] = {
      accuracy: gameAccuracy(pcts, plies, color),
      counts,
      rating: counted >= 5 ? estimateRating(logLik) : null,
    };
  }

  return {
    headers: game.headers,
    startFen: game.startFen,
    opening: opening ? { eco: opening[0], name: opening[1] } : null,
    plies,
    curve,
    summary,
    level,
    positions: batcher.evaluated + batcher.restored,
  };
}

function sanOf(fen, uci) {
  try {
    const c = new Chess(fen);
    return c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san;
  } catch {
    return uci;
  }
}
