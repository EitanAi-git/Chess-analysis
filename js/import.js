// Loading games: PGN text, Chess.com game links and Chess.com usernames.

import { Chess } from '../vendor/chess.js';

const API = 'https://api.chess.com/pub/player';

/** Parses PGN into the shape the review expects. */
export function parsePgn(pgn) {
  const chess = new Chess();
  try {
    chess.loadPgn(pgn.trim());
  } catch (err) {
    throw new Error('That PGN could not be read: ' + (err.message || err));
  }
  const headers = chess.getHeaders();
  const moves = chess.history({ verbose: true }).map((m) => ({
    color: m.color, from: m.from, to: m.to, piece: m.piece, captured: m.captured,
    promotion: m.promotion, flags: m.flags, san: m.san, lan: m.lan,
    before: m.before, after: m.after,
  }));
  if (!moves.length) throw new Error('The PGN has no moves.');
  return { headers, startFen: moves[0].before, moves };
}

/** Pulls the game type and id out of a Chess.com URL. */
export function parseChessComUrl(text) {
  const s = text.trim();
  if (!/chess\.com/i.test(s)) return null;
  const m = s.match(/(?:game\/|analysis\/game\/)(live|daily)\/(\d+)/i)
    || s.match(/(live|daily)\/game\/(\d+)/i)
    || s.match(/game\/(\d+)/i);
  if (!m) return null;
  return m.length === 3 ? { type: m[1].toLowerCase(), id: m[2] } : { type: 'live', id: m[1] };
}

// Chess.com's compact move encoding ("TCN"), used by its game pages.
const TCN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=';
export function decodeTcn(s) {
  const out = [];
  for (let i = 0; i < s.length; i += 2) {
    const a = TCN.indexOf(s[i]);
    let b = TCN.indexOf(s[i + 1]);
    const mv = {};
    if (b > 63) {
      mv.promotion = 'qnrbkp'[Math.floor((b - 64) / 3)];
      b = a + (a < 16 ? -8 : 8) + ((b - 1) % 3) - 1;
    }
    mv.from = TCN[a % 8] + (Math.floor(a / 8) + 1);
    mv.to = TCN[b % 8] + (Math.floor(b / 8) + 1);
    out.push(mv);
  }
  return out;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Chess.com answered ${res.status}`);
  return res.json();
}

/** The game page's own data (players, date, moves). Often blocked by CORS. */
async function fetchCallback({ type, id }) {
  try {
    return await getJson(`https://www.chess.com/callback/${type}/game/${id}`);
  } catch {
    return null;
  }
}

/** Monthly archive URLs of a player, newest first. */
async function archives(username) {
  const data = await getJson(`${API}/${encodeURIComponent(username.toLowerCase())}/games/archives`);
  if (!data) throw new Error(`No Chess.com player called "${username}".`);
  return [...data.archives].reverse();
}

/** Recent games of a Chess.com player (newest first). */
export async function recentGames(username, months = 2) {
  const list = (await archives(username)).slice(0, months);
  const games = [];
  for (const url of list) {
    const data = await getJson(url);
    if (data?.games) games.push(...data.games.reverse());
  }
  return games.filter((g) => g.pgn && (g.rules === 'chess' || !g.rules));
}

/**
 * Finds a game's PGN from its link. The public API has no lookup by id, so
 * the game is searched for in the players' monthly archives.
 */
export async function pgnFromChessComUrl(url, usernameHint, onStatus = () => {}) {
  const ref = parseChessComUrl(url);
  if (!ref) throw new Error('That does not look like a Chess.com game link.');
  onStatus('Looking up the game…');
  const cb = await fetchCallback(ref);
  const h = cb?.game?.pgnHeaders;
  const names = [usernameHint, h?.White, h?.Black].filter(Boolean);
  let months = null;
  if (h?.Date) {
    const [y, mo] = h.Date.split('.');
    months = [`${y}/${mo}`];
  }

  for (const name of names) {
    onStatus(`Searching ${name}'s games…`);
    let urls;
    try {
      urls = await archives(name);
    } catch {
      continue;
    }
    if (months) urls = urls.filter((u) => months.some((m) => u.endsWith(m)));
    for (const archiveUrl of urls.slice(0, 36)) {
      const data = await getJson(archiveUrl);
      const game = data?.games?.find((g) => g.url && g.url.split('/').pop() === ref.id);
      if (game?.pgn) return game.pgn;
    }
  }

  // Rebuild the PGN from the page data if the archives didn't have it.
  if (cb?.game?.moveList) {
    const chess = new Chess();
    for (const [k, v] of Object.entries(h || {})) chess.header(k, String(v));
    for (const mv of decodeTcn(cb.game.moveList)) chess.move(mv);
    return chess.pgn();
  }

  if (!usernameHint) {
    const err = new Error('Chess.com did not let this page read the game directly. Enter the username of one of the players and try again.');
    err.needsUsername = true;
    throw err;
  }
  throw new Error(`Game ${ref.id} was not found in ${usernameHint}'s games.`);
}
