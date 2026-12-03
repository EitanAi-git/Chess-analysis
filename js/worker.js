// Runs Maia-3 (ONNX Runtime Web) and the whole game review off the main
// thread. Uses the GPU (WebGPU) when the device has one that passes a
// self-test, otherwise the CPU (WebAssembly, several threads when possible).

import * as ort from '../vendor/ort/ort.webgpu.min.mjs';
import { MaiaCodec, MaiaBatcher } from './maia.js';
import { reviewGame } from './analysis.js';
import { idbGet, idbPutMany, idbCount, idbClear } from './store.js';

const base = new URL('../', import.meta.url);
const MODEL_URL = new URL('models/maia3_webgpu.onnx', base);
const MODEL_BYTES = 45_692_009;
ort.env.wasm.wasmPaths = new URL('vendor/ort/', base).href;
// Phones have a few fast cores and several slow ones; more than 4 threads
// mostly adds memory.
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1))
  : 1;
ort.env.logLevel = 'error';

let ready = null;
let backend = null;
const stage = (text) => postMessage({ type: 'stage', text });

// Report anything that escapes, so the page can say what went wrong.
self.addEventListener('unhandledrejection', (e) => {
  postMessage({ type: 'error', fatal: true, message: 'Engine error: ' + (e.reason?.message || String(e.reason)) });
});

async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download ${url} (${res.status})`);
  const total = Number(res.headers.get('content-length')) || MODEL_BYTES;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(Math.min(1, got / total));
  }
  const out = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function makeInfer(session) {
  return async (tokens, eloSelf, eloOppo, n) => {
    const r = await session.run({
      tokens: new ort.Tensor('float32', tokens, [n, 64, 12]),
      elo_self: new ort.Tensor('float32', eloSelf, [n]),
      elo_oppo: new ort.Tensor('float32', eloOppo, [n]),
    });
    return { logitsMove: r.logits_move.data, logitsValue: r.logits_value.data };
  };
}

/** Runs two reference positions and compares with known CPU outputs. */
async function selfTest(infer, codec, check) {
  const tokens = new Float32Array(check.length * 768);
  const encs = check.map((c, i) => {
    const e = codec.encode(c.fen);
    tokens.set(e.tokens, i * 768);
    return e;
  });
  const n = check.length;
  const { logitsMove, logitsValue } = await infer(tokens, new Float32Array(n).fill(1500), new Float32Array(n).fill(1500), n);
  let worst = 0;
  check.forEach((c, i) => {
    c.value.forEach((v, k) => { worst = Math.max(worst, Math.abs(v - logitsValue[i * 3 + k])); });
    encs[i].legal.forEach((l, k) => { worst = Math.max(worst, Math.abs(c.legal[k] - logitsMove[i * 4352 + l.idx]) / 4); });
  });
  return Number.isFinite(worst) && worst < 0.2;
}

async function createSession(model, codec, check, cpuOnly) {
  const opts = { graphOptimizationLevel: 'basic' };
  let gpuNote = cpuOnly ? ' (GPU off)' : '';
  if (!cpuOnly && self.navigator?.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter && adapter.features.has('shader-f16')) {
        stage('Preparing Maia on the GPU…');
        const session = await ort.InferenceSession.create(model, { ...opts, executionProviders: ['webgpu'] });
        const infer = makeInfer(session);
        stage('Testing the GPU…');
        if (await selfTest(infer, codec, check)) return { infer, name: 'GPU', maxBatch: 96 };
        gpuNote = ' (GPU failed self-test)';
        await session.release?.();
      } else if (adapter) {
        gpuNote = ' (GPU lacks fp16)';
      }
    } catch (err) {
      gpuNote = ' (GPU unavailable)';
      console.warn('WebGPU failed, using CPU:', err);
    }
  }
  stage('Preparing Maia on the CPU…');
  const session = await ort.InferenceSession.create(model, { ...opts, executionProviders: ['wasm'] });
  const t = ort.env.wasm.numThreads;
  return { infer: makeInfer(session), name: `CPU · ${t} thread${t > 1 ? 's' : ''}${gpuNote}`, maxBatch: 32 };
}

function load(cpuOnly = false) {
  if (ready) return ready;
  ready = (async () => {
    const post = (p) => postMessage({ type: 'loading', progress: p });
    const [model, moves, openings, check] = await Promise.all([
      fetchWithProgress(MODEL_URL, post),
      fetch(new URL('data/all_moves_maia3.json', base)).then((r) => r.json()),
      fetch(new URL('data/openings.json', base)).then((r) => r.json()),
      fetch(new URL('data/gpu-check.json', base)).then((r) => r.json()),
    ]);
    postMessage({ type: 'starting' });
    const codec = new MaiaCodec(moves);
    backend = await createSession(model, codec, check, cpuOnly);
    postMessage({ type: 'ready', backend: backend.name });
    pruneCache();
    return { codec, openings };
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

/** Keeps the stored evaluations from growing without bound. */
async function pruneCache() {
  if (await idbCount('evals') > 80000) await idbClear('evals');
}

const persist = {
  get: (key) => idbGet('evals', key),
  putMany: (entries) => idbPutMany('evals', entries),
};

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      await load(msg.cpuOnly);
    } else if (msg.type === 'review') {
      stage('Loading Maia-3…');
      const { codec, openings } = await load(msg.cpuOnly);
      stage('Analyzing…');
      const batcher = new MaiaBatcher(codec, backend.infer, {
        maxBatch: backend.maxBatch,
        persist,
        // a heartbeat per batch, so the page knows Maia is still working
        onBatch: () => postMessage({ type: 'heartbeat', positions: batcher.evaluated + batcher.restored }),
      });
      const started = performance.now();
      const result = await reviewGame(batcher, msg.game, openings, {
        level: msg.level,
        onProgress: (p) => postMessage({ type: 'progress', ...p, backend: backend.name }),
      });
      result.seconds = (performance.now() - started) / 1000;
      result.backend = backend.name;
      postMessage({ type: 'result', id: msg.id, result });
    }
  } catch (err) {
    postMessage({ type: 'error', id: msg.id, fatal: true, message: err?.message || String(err) });
  }
};
