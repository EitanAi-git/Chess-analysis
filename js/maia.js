// Maia-3 input encoding and output decoding.
//
// Maia-3 (CSSLab, University of Toronto) is a human-like chess network: given a
// position and the two players' ratings it predicts which move a human of that
// rating would play (policy) and how the game is likely to end (value: loss /
// draw / win for the side to move). The encoding below follows the Maia
// platform's reference code (GPL-3.0): the board is always seen from the side
// to move, so positions with Black to move are mirrored.

import { Chess } from '../vendor/chess.js';

export const MAIA_MIN_ELO = 600;
export const MAIA_MAX_ELO = 2600;
export const MOVE_LOGITS = 4352;
const PIECES = 'PNBRQKpnbrqk';

const mirrorSquare = (sq) => sq[0] + (9 - Number(sq[1]));
export const mirrorUci = (uci) =>
  mirrorSquare(uci.slice(0, 2)) + mirrorSquare(uci.slice(2, 4)) + uci.slice(4);

export const clampElo = (elo) =>
  Math.max(MAIA_MIN_ELO, Math.min(MAIA_MAX_ELO, Number(elo) || 1500));

export class MaiaCodec {
  /** @param {Record<string, number>} moveIndex  UCI move -> logit index */
  constructor(moveIndex) {
    this.moveIndex = moveIndex;
  }

  /**
   * Encodes a FEN. Returns the 64x12 token tensor and the legal moves with
   * their logit indices (moves are in real board coordinates).
   */
  encode(fen) {
    const parts = fen.split(' ');
    const black = parts[1] === 'b';
    const tokens = new Float32Array(64 * 12);
    const rows = parts[0].split('/');
    for (let r = 0; r < 8; r++) {
      // FEN rank 8 comes first. Mirroring flips ranks and swaps colours.
      let rank = 7 - r;
      if (black) rank = 7 - rank;
      let file = 0;
      for (const ch of rows[r]) {
        if (ch >= '1' && ch <= '8') {
          file += Number(ch);
          continue;
        }
        let p = PIECES.indexOf(ch);
        if (black) p = (p + 6) % 12;
        tokens[(rank * 8 + file) * 12 + p] = 1;
        file++;
      }
    }
    const chess = new Chess(fen);
    const legal = [];
    for (const m of chess.moves({ verbose: true })) {
      const uci = m.from + m.to + (m.promotion || '');
      const idx = this.moveIndex[black ? mirrorUci(uci) : uci];
      if (idx !== undefined) legal.push({ uci, idx });
    }
    return { tokens, legal, black };
  }

  /**
   * Turns one position's logits into move probabilities (sorted, best first)
   * and an expected score for the side to move (win + half a draw).
   */
  decode(enc, logitsMove, logitsValue) {
    let max = -Infinity;
    for (const { idx } of enc.legal) max = Math.max(max, logitsMove[idx]);
    let sum = 0;
    const policy = enc.legal.map(({ uci, idx }) => {
      const e = Math.exp(logitsMove[idx] - max);
      sum += e;
      return [uci, e];
    });
    for (const p of policy) p[1] /= sum;
    policy.sort((a, b) => b[1] - a[1]);

    const [l, d, w] = logitsValue;
    const m = Math.max(l, d, w);
    const el = Math.exp(l - m), ed = Math.exp(d - m), ew = Math.exp(w - m);
    const value = (ew + 0.5 * ed) / (el + ed + ew);
    return { policy, value };
  }
}

/**
 * Batches position evaluations: callers ask for single positions and the
 * requests that pile up while the network is busy go in one batch.
 *
 * `infer(tokens, eloSelf, eloOppo, n)` must resolve to
 * `{ logitsMove: Float32Array(n*4352), logitsValue: Float32Array(n*3) }`.
 */
export class MaiaBatcher {
  /**
   * @param persist optional `{ get(key), putMany([[key, value]]) }` storage,
   *   so positions evaluated before an interruption are not evaluated again.
   */
  constructor(codec, infer, { maxBatch = 48, persist = null, onBatch = null } = {}) {
    this.codec = codec;
    this.infer = infer;
    this.maxBatch = maxBatch;
    this.persist = persist;
    this.onBatch = onBatch;
    this.queue = [];
    this.cache = new Map();
    this.running = false;
    this.evaluated = 0; // positions run through the network
    this.restored = 0; // positions found in storage
  }

  evaluate(fen, eloSelf, eloOppo) {
    const key = fen.split(' ').slice(0, 4).join(' ') + '|' + eloSelf + '|' + eloOppo;
    let p = this.cache.get(key);
    if (!p) {
      p = this.lookup(key, fen, eloSelf, eloOppo);
      this.cache.set(key, p);
    }
    return p;
  }

  async lookup(key, fen, eloSelf, eloOppo) {
    if (this.persist) {
      const hit = await this.persist.get(key);
      if (hit && hit.policy && typeof hit.value === 'number') {
        this.restored++;
        return hit;
      }
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ key, fen, eloSelf, eloOppo, resolve, reject });
      this.schedule();
    });
  }

  schedule() {
    if (this.running) return;
    this.running = true;
    // Let synchronous callers queue up before the first batch goes out.
    setTimeout(() => this.pump(), 0);
  }

  async pump() {
    while (this.queue.length) {
      const jobs = this.queue.splice(0, this.maxBatch);
      const n = jobs.length;
      const tokens = new Float32Array(n * 768);
      const es = new Float32Array(n), eo = new Float32Array(n);
      const encs = jobs.map((j, i) => {
        const enc = this.codec.encode(j.fen);
        tokens.set(enc.tokens, i * 768);
        es[i] = j.eloSelf;
        eo[i] = j.eloOppo;
        return enc;
      });
      try {
        const { logitsMove, logitsValue } = await this.infer(tokens, es, eo, n);
        const results = jobs.map((j, i) => this.codec.decode(
          encs[i],
          logitsMove.subarray(i * MOVE_LOGITS, (i + 1) * MOVE_LOGITS),
          logitsValue.subarray(i * 3, i * 3 + 3),
        ));
        jobs.forEach((j, i) => j.resolve(results[i]));
        this.evaluated += n;
        if (this.persist) this.persist.putMany(jobs.map((j, i) => [j.key, results[i]]));
        this.onBatch?.();
      } catch (err) {
        jobs.forEach((j) => j.reject(err));
      }
      // Give awaiting code a chance to queue its follow-up positions.
      await new Promise((r) => setTimeout(r, 0));
    }
    this.running = false;
  }
}
