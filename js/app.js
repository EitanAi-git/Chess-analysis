import { Board, CLASS_INFO, classIcon } from './board.js';
import { idbAll, idbDelete, idbPutMany } from './store.js';
import { parsePgn, pgnFromChessComUrl, recentGames, parseChessComUrl } from './import.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SAMPLE_PGN = `[Event "Paris Opera"]
[Site "Paris"]
[Date "1858.11.02"]
[White "Paul Morphy"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]
[WhiteElo "2500"]
[BlackElo "1500"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7
8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7
14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;

const SUMMARY_ROWS = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder'];

// ── State ─────────────────────────────────────────────────────────────────
let worker = null;
let review = null;
let cursor = 0; // number of moves played on the board (0 = start)
let showBest = true;
const board = new Board($('#board'));

const views = ['import', 'progress', 'review'];
function show(view) {
  for (const v of views) $(`#${v}-view`).hidden = v !== view;
  window.scrollTo({ top: 0 });
}

function setError(msg) {
  const el = $('#import-error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

// ── Worker ────────────────────────────────────────────────────────────────
const ls = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

function setProgress(title, frac, detail) {
  if (title != null) $('#progress-title').textContent = title;
  if (frac != null) $('#progress-bar').style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  if (detail != null) $('#progress-detail').textContent = detail;
}

function killWorker() {
  worker?.terminate();
  worker = null;
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.addEventListener('message', (e) => {
    const m = e.data;
    if (pending) pending.lastBeat = performance.now();
    if (m.type === 'loading') {
      $('#engine-status').textContent = `Maia-3 · downloading ${Math.round(m.progress * 100)}%`;
      if (pending) {
        pending.stage = 'downloading Maia-3';
        setProgress('Downloading Maia-3…', m.progress, `One-time download, kept on this device for offline use. ${Math.round(m.progress * 100)}%`);
      }
    } else if (m.type === 'stage') {
      if (pending) {
        pending.stage = m.text.replace(/…$/, '').toLowerCase();
        if (!pending.ready) setProgress(m.text, null, null);
      }
    } else if (m.type === 'starting') {
      if (pending) setProgress('Starting Maia-3…', 1, '');
    } else if (m.type === 'ready') {
      $('#engine-status').textContent = `Maia-3 · ${m.backend}`;
      $('#engine-status').classList.add('ok');
      $('#progress-backend').textContent = `Running on ${m.backend}`;
      if (pending) { pending.ready = true; pending.backend = m.backend; }
    } else if (m.type === 'heartbeat' && pending) {
      if (!pending.ticked) setProgress('Analyzing moves…', null, `${m.positions} positions evaluated…`);
    } else if (m.type === 'progress' && pending) {
      pending.ticked = true;
      pending.stage = 'analyzing';
      if (!pending.firstTick) pending.firstTick = { t: performance.now(), done: m.done };
      const ft = pending.firstTick;
      const elapsed = (performance.now() - ft.t) / 1000;
      const doneSince = m.done - ft.done;
      const left = doneSince > 4 ? Math.max(0, (elapsed / doneSince) * (m.total - m.done)) : null;
      setProgress(
        m.phase === 'Analyzing moves' ? 'Analyzing moves…' : 'Estimating game ratings…',
        m.done / m.total,
        left == null ? 'Maia is thinking…' : `About ${formatTime(left)} left`,
      );
      $('#progress-backend').textContent = `Running on ${m.backend}`;
    } else if (m.type === 'result' && pending?.id === m.id) {
      pending.resolve(m.result);
    } else if (m.type === 'error') {
      $('#engine-status').textContent = 'Maia-3 · error';
      if (pending && (m.id === undefined || pending.id === m.id)) engineFailed(m.message);
    }
  });
  worker.addEventListener('error', (e) => {
    e.preventDefault?.();
    if (!pending) { killWorker(); return; }
    const where = e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : '';
    engineFailed((e.message || 'The engine stopped unexpectedly') + where);
  });
  return worker;
}

function formatTime(s) {
  s = Math.ceil(s);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(s % 60).padStart(2, '0')} s`;
}

let pending = null;
let nextId = 1;
const STALL_MS = 120_000;

function runReview(game, level) {
  return new Promise((resolve, reject) => {
    pending = { game, level, resolve, reject, attempts: 0 };
    startAttempt();
  });
}

function startAttempt() {
  const p = pending;
  p.attempts++;
  p.id = nextId++;
  p.lastBeat = performance.now();
  p.stage = 'starting Maia-3';
  p.ready = false;
  p.ticked = false;
  p.firstTick = null;
  p.cpuOnly = ls.get('engine') === 'cpu';
  getWorker().postMessage({ type: 'review', id: p.id, game: p.game, level: p.level, cpuOnly: p.cpuOnly });
}

/**
 * The engine crashed, stalled or reported an error. Try again (on the CPU if
 * the GPU was involved), keeping the work already saved; give up after that.
 */
function engineFailed(reason) {
  const p = pending;
  if (!p) return;
  killWorker();
  // A crash while setting up or testing the GPU, or while running on it.
  const gpuInvolved = !p.cpuOnly && (/gpu/i.test(p.stage) || /GPU/.test(p.backend || '') ||
    (!p.ready && /starting|loading/.test(p.stage) && reason !== 'Failed to fetch' && !/download/i.test(reason)));
  console.warn('Maia failed while', p.stage, ':', reason);
  if (p.attempts < 3) {
    if (gpuInvolved) ls.set('engine', 'cpu');
    setProgress('Restarting Maia-3…', null,
      gpuInvolved ? 'The GPU had a problem, switching to the CPU. Work done so far is kept.' : 'Work done so far is kept.');
    setTimeout(() => { if (pending === p) startAttempt(); }, 1500);
    return;
  }
  p.reject(new Error(`${reason} (while ${p.stage})`));
}

// Watchdog: if the engine goes silent for too long while the page is on
// screen, treat it as stuck. (Hidden pages are paused by the phone.)
setInterval(() => {
  if (!pending || document.visibilityState !== 'visible') return;
  if (performance.now() - pending.lastBeat > STALL_MS) {
    engineFailed('Maia stopped responding');
  }
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && pending) pending.lastBeat = performance.now();
});

// Keep the screen on while Maia works (a sleeping phone pauses the page).
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* not allowed right now */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && pending) keepAwake(true);
});

// ── Import flow ───────────────────────────────────────────────────────────
const selectedLevel = () => document.querySelector('input[name="level"]:checked').value;

async function startReview(pgnText, level = selectedLevel(), { resumed = false } = {}) {
  setError('');
  let game;
  try {
    game = parsePgn(pgnText);
  } catch (err) {
    setError(err.message);
    show('import');
    return;
  }
  // Remember the job: if the app is closed or reloaded, it carries on from
  // where it stopped (finished positions are stored on the device).
  ls.set('pending-review', JSON.stringify({ pgn: pgnText, level }));
  show('progress');
  setProgress(resumed ? 'Resuming your review…' : 'Starting Maia-3…', 0,
    resumed ? 'Positions already analyzed are loaded from this device.' : '');
  keepAwake(true);
  try {
    review = await runReview(game, level);
    pending = null;
    ls.del('pending-review');
    review.pgn = pgnText;
    review.savedAt = Date.now();
    saveReview(review);
    openReview();
  } catch (err) {
    pending = null;
    if (err.message !== 'cancelled') setError('Analysis failed: ' + err.message);
    show('import');
  } finally {
    keepAwake(false);
  }
}

$('#cancel-btn').addEventListener('click', () => {
  ls.del('pending-review');
  killWorker();
  $('#engine-status').textContent = 'Maia-3 · not loaded';
  $('#engine-status').classList.remove('ok');
  pending?.reject(new Error('cancelled'));
});

// ── Saved reviews ─────────────────────────────────────────────────────────
async function saveReview(r) {
  const key = `${r.savedAt}`;
  await idbPutMany('reviews', [[key, r]]);
  renderRecent();
}

async function renderRecent() {
  const all = (await idbAll('reviews')).sort((a, b) => b[1].savedAt - a[1].savedAt);
  // keep the newest 30
  for (const [k] of all.slice(30)) idbDelete('reviews', k);
  const box = $('#recent');
  if (!all.length) { box.hidden = true; return; }
  box.hidden = false;
  $('#recent-list').replaceChildren(...all.slice(0, 30).map(([k, r]) => {
    const li = document.createElement('li');
    const h = r.headers || {};
    const acc = (c) => (r.summary?.[c]?.accuracy != null ? r.summary[c].accuracy.toFixed(1) : '–');
    li.innerHTML = `<button type="button" class="game-item">
      <span class="gi-main"><strong>${esc(h.White || 'White')}</strong> vs <strong>${esc(h.Black || 'Black')}</strong><br>
      <span class="muted small">${esc(r.opening?.name || '')}${r.opening ? ' · ' : ''}${new Date(r.savedAt).toLocaleDateString()}</span></span>
      <span class="gi-acc"><span class="acc-chip w">${acc('w')}</span><span class="acc-chip b">${acc('b')}</span></span></button>
      <button type="button" class="gi-del" aria-label="Delete this review">✕</button>`;
    li.querySelector('.game-item').addEventListener('click', () => { review = r; openReview(); });
    li.querySelector('.gi-del').addEventListener('click', async () => { await idbDelete('reviews', k); renderRecent(); });
    return li;
  }));
}

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t === tab);
    t.setAttribute('aria-selected', t === tab);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
  setError('');
}));

const savedUser = (() => { try { return localStorage.getItem('chesscom-user') || ''; } catch { return ''; } })();
$('#link-user').value = savedUser;
$('#user-input').value = savedUser;
const rememberUser = (u) => { try { localStorage.setItem('chesscom-user', u); } catch { /* ignore */ } };

$('#link-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('');
  const url = $('#link-input').value;
  const user = $('#link-user').value.trim();
  if (user) rememberUser(user);
  const btn = e.submitter || $('#link-form button');
  btn.disabled = true;
  const label = btn.textContent;
  try {
    const pgn = await pgnFromChessComUrl(url, user, (s) => { btn.textContent = s; });
    await startReview(pgn);
  } catch (err) {
    setError(err.message);
    if (err.needsUsername) $('#link-user').focus();
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

$('#pgn-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#pgn-input').value;
  if (parseChessComUrl(text)) {
    $('#link-input').value = text.trim();
    document.querySelector('.tab[data-tab="link"]').click();
    $('#link-form').requestSubmit();
    return;
  }
  startReview(text);
});

$('#sample-btn').addEventListener('click', () => {
  $('#pgn-input').value = SAMPLE_PGN;
  startReview(SAMPLE_PGN);
});

$('#user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('');
  const user = $('#user-input').value.trim();
  rememberUser(user);
  const list = $('#game-list');
  list.innerHTML = '<li class="muted">Loading games…</li>';
  try {
    const games = await recentGames(user);
    if (!games.length) { list.innerHTML = '<li class="muted">No recent games found.</li>'; return; }
    list.replaceChildren(...games.slice(0, 40).map((g) => {
      const li = document.createElement('li');
      const me = g.white.username.toLowerCase() === user.toLowerCase() ? g.white : g.black;
      const opp = me === g.white ? g.black : g.white;
      const result = me.result === 'win' ? 'win' : ['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient'].includes(me.result) ? 'draw' : 'loss';
      const date = new Date(g.end_time * 1000).toLocaleDateString();
      li.innerHTML = `<button type="button" class="game-item">
        <span class="res res-${result}">${result === 'win' ? 'W' : result === 'draw' ? '½' : 'L'}</span>
        <span class="gi-main"><strong>${esc(opp.username)}</strong> <span class="muted">(${esc(opp.rating)})</span><br>
        <span class="muted small">${me === g.white ? 'White' : 'Black'} · ${esc(g.time_class)} · ${esc(date)}</span></span>
        <span class="gi-go">Review ›</span></button>`;
      li.querySelector('button').addEventListener('click', () => startReview(g.pgn));
      return li;
    }));
  } catch (err) {
    list.innerHTML = '';
    setError(err.message);
  }
});

$('#new-btn').addEventListener('click', () => {
  show('import');
  renderRecent();
  history.replaceState(null, '', location.pathname);
});

// ── Review view ───────────────────────────────────────────────────────────
function cpText(score) {
  // White's expected score -> an engine-style pawn number (Lichess curve).
  if (score >= 0.999) return '1-0';
  if (score <= 0.001) return '0-1';
  const s = Math.min(0.995, Math.max(0.005, score));
  const cp = -Math.log(1 / s - 1) / 0.00368208;
  const v = Math.abs(cp) / 100;
  return (cp >= 0 ? '+' : '−') + (v >= 10 ? v.toFixed(0) : v.toFixed(1));
}

function openReview() {
  const h = review.headers;
  board.setFlipped(false);
  // Show the board from the reviewed player's side if we know who that is.
  const user = (() => { try { return (localStorage.getItem('chesscom-user') || '').toLowerCase(); } catch { return ''; } })();
  if (user && (h.Black || '').toLowerCase() === user) board.flipped = true;
  cursor = 0;
  renderSummary();
  renderMoves();
  renderGraph();
  show('review');
  goto(0);
}

function playerBar(color) {
  const h = review.headers;
  const name = color === 'w' ? h.White || 'White' : h.Black || 'Black';
  const elo = color === 'w' ? h.WhiteElo : h.BlackElo;
  const s = review.summary[color];
  return `<span class="pb-dot pb-${color}"></span><strong>${esc(name)}</strong>${elo && elo !== '?' ? ` <span class="muted">(${esc(elo)})</span>` : ''}
    <span class="pb-acc">${s.accuracy != null ? s.accuracy.toFixed(1) + '%' : ''}</span>`;
}

function renderSummary() {
  const { summary, headers: h, opening } = review;
  const acc = (c) => (summary[c].accuracy != null ? summary[c].accuracy.toFixed(1) : '–');
  const rating = (c) => (summary[c].rating ? summary[c].rating : '–');
  $('#summary').innerHTML = `
    <div class="sum-head">
      <div class="sum-player"><span class="pb-dot pb-w"></span><span class="nm">${esc(h.White || 'White')}</span></div>
      <div class="sum-player right"><span class="nm">${esc(h.Black || 'Black')}</span><span class="pb-dot pb-b"></span></div>
    </div>
    ${opening ? `<div class="sum-opening muted small">${esc(opening.eco + ' · ' + opening.name)}</div>` : ''}
    <div class="sum-row big"><span class="acc acc-w">${acc('w')}</span><span class="sum-label">Accuracy</span><span class="acc acc-b">${acc('b')}</span></div>
    <div class="sum-row"><span class="num">${rating('w')}</span><span class="sum-label" title="The rating whose moves Maia finds most similar to the moves played">Game rating</span><span class="num">${rating('b')}</span></div>
    <div class="sum-sep"></div>
    ${SUMMARY_ROWS.map((c) => `
      <button class="sum-row cls-row" data-cls="${c}" type="button">
        <span class="num c-${c}">${summary.w.counts[c]}</span>
        <span class="sum-label">${classIcon(c)} ${CLASS_INFO[c].label}</span>
        <span class="num c-${c}">${summary.b.counts[c]}</span>
      </button>`).join('')}
    <p class="muted small sum-foot">${esc(levelName(review.level))} review · ${review.positions.toLocaleString()} positions evaluated by Maia-3 in ${review.seconds.toFixed(0)} s</p>`;
  $('#summary').querySelectorAll('.cls-row').forEach((row) => row.addEventListener('click', () => {
    // Jump to the next move with this classification.
    const cls = row.dataset.cls;
    const idx = review.plies.findIndex((p, i) => i + 1 > cursor && p.cls === cls);
    const first = review.plies.findIndex((p) => p.cls === cls);
    const target = idx >= 0 ? idx : first;
    if (target >= 0) goto(target + 1);
  }));
}

const levelName = (l) => ({ fast: 'Fast', standard: 'Standard', deep: 'Deep' }[l] || l);

function renderMoves() {
  const ol = $('#moves');
  const items = [];
  review.plies.forEach((p, i) => {
    if (p.color === 'w' || i === 0) {
      items.push(`<li><span class="mv-no">${Math.floor(i / 2) + 1}.</span>`);
      if (p.color === 'b') items.push('<span class="mv empty">…</span>');
    }
    items.push(`<button class="mv" data-ply="${i + 1}" type="button">${classIcon(p.cls)}<span>${esc(p.san)}</span></button>`);
    if (p.color === 'b') items.push('</li>');
  });
  ol.innerHTML = items.join('');
  ol.querySelectorAll('.mv[data-ply]').forEach((b) => b.addEventListener('click', () => goto(Number(b.dataset.ply))));
}

function renderGraph() {
  const svg = $('#graph');
  const pts = review.curve;
  const n = pts.length - 1 || 1;
  const x = (i) => (i / n) * 600;
  const y = (v) => 120 - v * 120;
  const line = pts.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const marks = review.plies
    .map((p, i) => ({ p, i: i + 1 }))
    .filter(({ p }) => ['brilliant', 'great', 'blunder', 'mistake', 'miss'].includes(p.cls))
    .map(({ p, i }) => `<circle cx="${x(i)}" cy="${y(pts[i])}" r="4" class="gdot c-${p.cls}-fill"><title>${esc(p.san)}: ${CLASS_INFO[p.cls].label}</title></circle>`).join('');
  svg.innerHTML = `
    <rect x="0" y="0" width="600" height="120" class="g-black"/>
    <polygon points="0,120 ${line} 600,120" class="g-white"/>
    <line x1="0" y1="60" x2="600" y2="60" class="g-mid"/>
    <line id="g-cursor" x1="0" y1="0" x2="0" y2="120" class="g-cursor"/>
    ${marks}`;
  svg.onclick = (e) => {
    const r = svg.getBoundingClientRect();
    goto(Math.round(((e.clientX - r.left) / r.width) * n));
  };
}

function goto(ply) {
  if (!review) return;
  const total = review.plies.length;
  cursor = Math.max(0, Math.min(total, ply));
  const p = review.plies[cursor - 1];
  const next = review.plies[cursor];
  const fen = p ? p.move.after : review.startFen;

  const arrows = [];
  if (showBest && p && p.best !== p.uci && !['book', 'forced', 'best'].includes(p.cls)) {
    arrows.push({ from: p.best.slice(0, 2), to: p.best.slice(2, 4), kind: 'best' });
  }
  board.render({
    fen,
    lastMove: p ? { from: p.move.from, to: p.move.to } : null,
    badge: p ? { square: p.move.to, cls: p.cls } : null,
    arrows,
  });

  // Eval bar (White's expected score)
  const score = review.curve[cursor];
  const pct = Math.max(2, Math.min(98, score * 100));
  $('#evalbar-fill').style.height = `${pct}%`;
  $('#evalbar').classList.toggle('flipped', board.flipped);
  $('#evalbar-label').textContent = cpText(score);
  $('#evalbar-label').className = score >= 0.5 ? 'lbl-w' : 'lbl-b';

  // Player bars
  $('#top-player').innerHTML = playerBar(board.flipped ? 'w' : 'b');
  $('#bottom-player').innerHTML = playerBar(board.flipped ? 'b' : 'w');

  // Graph cursor
  const gc = $('#g-cursor');
  if (gc) {
    const xx = (cursor / (review.curve.length - 1 || 1)) * 600;
    gc.setAttribute('x1', xx); gc.setAttribute('x2', xx);
  }

  // Move list highlight
  document.querySelectorAll('#moves .mv').forEach((b) => b.classList.toggle('current', Number(b.dataset.ply) === cursor));
  const cur = document.querySelector(`#moves .mv[data-ply="${cursor}"]`);
  if (cur) {
    // scroll only the move list, never the page
    const box = $('.moves-card');
    const top = cur.offsetTop;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - cur.offsetHeight) {
      box.scrollTop = top - box.clientHeight / 2;
    }
  }

  renderCoach(p, next);
}

function renderCoach(p, next) {
  const el = $('#coach');
  if (!p) {
    const o = review.opening;
    el.innerHTML = `<div class="coach-head"><span class="coach-title">Game review</span></div>
      <p>${o ? `Opening: <strong>${esc(o.name)}</strong> (${esc(o.eco)}). ` : ''}Step through the moves with the arrows, the arrow keys, or by clicking the graph and move list.</p>
      ${next ? '<p class="muted small">Press → to start.</p>' : ''}`;
    return;
  }
  const who = p.color === 'w' ? review.headers.White || 'White' : review.headers.Black || 'Black';
  const lines = [];
  const verdict = {
    brilliant: `${p.san} is brilliant!`,
    great: `${p.san} is a great move — the only good one here.`,
    best: `${p.san} is the best move.`,
    excellent: `${p.san} is excellent.`,
    good: `${p.san} is good.`,
    book: `${p.san} is a book move.`,
    inaccuracy: `${p.san} is an inaccuracy.`,
    mistake: `${p.san} is a mistake.`,
    miss: `${p.san} is a miss.`,
    blunder: `${p.san} is a blunder.`,
    forced: `${p.san} was the only legal move.`,
  }[p.cls];
  if (p.cls === 'brilliant') lines.push('A sound piece sacrifice.');
  if (p.cls === 'miss') lines.push(`The opponent's last move was an error, and ${p.bestSan} would have punished it.`);
  if (!['best', 'book', 'forced', 'brilliant', 'great'].includes(p.cls) && p.best !== p.uci) {
    lines.push(`The best move was <strong>${esc(p.bestSan)}</strong>.`);
  }
  const lossPct = p.loss * 100;
  const winBefore = Math.round(p.bestScore * 100);
  const winAfter = Math.round(p.playedScore * 100);
  el.innerHTML = `
    <div class="coach-head">${classIcon(p.cls)}<span class="coach-title c-${p.cls}">${esc(verdict)}</span><span class="coach-eval">${cpText(review.curve[cursor])}</span></div>
    ${lines.length ? `<p>${lines.join(' ')}</p>` : ''}
    <dl class="coach-stats">
      <div><dt>Expected score</dt><dd>${winBefore}% → ${winAfter}%${lossPct >= 0.5 ? ` <span class="muted">(−${lossPct.toFixed(0)})</span>` : ''}</dd></div>
      <div><dt>Humans at ${esc(who)}'s level</dt><dd>play ${esc(p.san)} ${(p.humanProb * 100).toFixed(0)}% of the time${p.humanMove !== p.uci ? `; most often ${esc(p.humanMoveSan)}` : ''}</dd></div>
    </dl>
    <div class="cands">${p.candidates.map((c) => `<span class="cand${c.uci === p.uci ? ' played' : ''}${c.uci === p.best ? ' top' : ''}">${esc(c.san)} <span class="muted">${Math.round(c.score * 100)}%</span></span>`).join('')}</div>`;
}

$('#best-btn').addEventListener('click', () => {
  showBest = !showBest;
  $('#best-btn').setAttribute('aria-pressed', showBest);
  goto(cursor);
});
$('#flip-btn').addEventListener('click', () => { board.flipped = !board.flipped; goto(cursor); });
document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => {
  const t = b.dataset.nav;
  goto(t === 'start' ? 0 : t === 'end' ? Infinity : t === 'prev' ? cursor - 1 : cursor + 1);
}));
document.addEventListener('keydown', (e) => {
  if ($('#review-view').hidden || /input|textarea/i.test(e.target.tagName)) return;
  if (e.key === 'ArrowLeft') { goto(cursor - 1); e.preventDefault(); }
  else if (e.key === 'ArrowRight') { goto(cursor + 1); e.preventDefault(); }
  else if (e.key === 'Home') goto(0);
  else if (e.key === 'End') goto(Infinity);
  else if (e.key === 'f') $('#flip-btn').click();
});
// Swipe on the board to step through moves.
(() => {
  let x0 = null;
  $('#board').addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
  $('#board').addEventListener('touchend', (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 40) goto(cursor + (dx < 0 ? 1 : -1));
    x0 = null;
  });
})();

// ── PWA ───────────────────────────────────────────────────────────────────
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  $('#install-btn').hidden = false;
});
$('#install-btn').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  $('#install-btn').hidden = true;
});
window.addEventListener('appinstalled', () => { $('#install-btn').hidden = true; });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(() => {
    // The service worker adds the headers that let Maia use several CPU
    // threads; the page needs one reload under it to pick them up.
    if (!window.crossOriginIsolated && navigator.serviceWorker.controller === null) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        try {
          if (sessionStorage.getItem('coi-reloaded') || review || pending) return;
          sessionStorage.setItem('coi-reloaded', '1');
        } catch { return; }
        location.reload();
      });
    }
  }).catch(() => { /* offline support unavailable */ });
}

// Share target / deep link: ?pgn=… or ?url=…
(() => {
  const q = new URLSearchParams(location.search);
  const text = q.get('pgn') || q.get('url') || q.get('text');
  if (!text) return;
  if (parseChessComUrl(text)) {
    $('#link-input').value = (text.match(/https?:\/\/\S+/) || [text])[0];
  } else {
    document.querySelector('.tab[data-tab="pgn"]').click();
    $('#pgn-input').value = text;
  }
})();

// Warm up Maia in the background if it is already stored on this device.
caches?.match?.(new URL('models/maia3_webgpu.onnx', location.href).href).then((hit) => {
  if (hit && !pending) getWorker().postMessage({ type: 'load', cpuOnly: ls.get('engine') === 'cpu' });
}).catch(() => {});

// ── Startup ───────────────────────────────────────────────────────────────
(() => {
  // Analysis depth: remembered; Fast by default on phones without a GPU.
  const saved = ls.get('level');
  const phone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  const level = saved || (phone && !navigator.gpu ? 'fast' : 'standard');
  const radio = document.querySelector(`input[name="level"][value="${level}"]`);
  if (radio) radio.checked = true;
  document.querySelectorAll('input[name="level"]').forEach((r) =>
    r.addEventListener('change', () => ls.set('level', r.value)));

  renderRecent();

  // Carry on with a review the app was closed during.
  try {
    const job = JSON.parse(ls.get('pending-review') || 'null');
    if (job?.pgn) startReview(job.pgn, job.level, { resumed: true });
  } catch { ls.del('pending-review'); }
})();
