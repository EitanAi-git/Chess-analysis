// Runs Maia-3 (ONNX Runtime Web, WebAssembly) and the whole game review off
// the main thread.

import * as ort from '../vendor/ort/ort.wasm.min.mjs';
import { MaiaCodec, MaiaBatcher } from './maia.js';
import { reviewGame } from './analysis.js';

const base = new URL('../', import.meta.url);
ort.env.wasm.wasmPaths = new URL('vendor/ort/', base).href;
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1))
  : 1;

let ready = null;

async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download ${url} (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 45_683_801;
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

function load() {
  if (ready) return ready;
  ready = (async () => {
    const post = (p) => postMessage({ type: 'loading', progress: p });
    const [model, moves, openings] = await Promise.all([
      fetchWithProgress(new URL('models/maia3_simplified.onnx', base), post),
      fetch(new URL('data/all_moves_maia3.json', base)).then((r) => r.json()),
      fetch(new URL('data/openings.json', base)).then((r) => r.json()),
    ]);
    const session = await ort.InferenceSession.create(model, { graphOptimizationLevel: 'basic' });
    const infer = async (tokens, eloSelf, eloOppo, n) => {
      const r = await session.run({
        tokens: new ort.Tensor('float32', tokens, [n, 64, 12]),
        elo_self: new ort.Tensor('float32', eloSelf, [n]),
        elo_oppo: new ort.Tensor('float32', eloOppo, [n]),
      });
      return { logitsMove: r.logits_move.data, logitsValue: r.logits_value.data };
    };
    postMessage({ type: 'ready', threads: ort.env.wasm.numThreads });
    return { codec: new MaiaCodec(moves), infer, openings };
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      await load();
    } else if (msg.type === 'review') {
      const { codec, infer, openings } = await load();
      const batcher = new MaiaBatcher(codec, infer);
      const started = performance.now();
      const result = await reviewGame(batcher, msg.game, openings, {
        level: msg.level,
        onProgress: (p) => postMessage({ type: 'progress', ...p }),
      });
      result.seconds = (performance.now() - started) / 1000;
      postMessage({ type: 'result', id: msg.id, result });
    }
  } catch (err) {
    postMessage({ type: 'error', id: msg.id, message: err?.message || String(err) });
  }
};
