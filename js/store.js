// Tiny IndexedDB wrapper shared by the page and the worker.
//   evals:   Maia outputs per position, so an interrupted review resumes fast
//   reviews: finished reviews, listed on the home screen

const DB_NAME = 'maia-review';
const DB_VERSION = 1;
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no indexedDB')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('evals')) db.createObjectStore('evals');
      if (!db.objectStoreNames.contains('reviews')) db.createObjectStore('reviews');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error);
});

export async function idbGet(store, key) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const r = db.transaction(store).objectStore(store).get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(undefined);
    });
  } catch {
    return undefined;
  }
}

export async function idbPutMany(store, entries) {
  try {
    const db = await openDb();
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    for (const [k, v] of entries) os.put(v, k);
    await done(tx);
  } catch { /* storage full or unavailable: caching is best effort */ }
}

export async function idbDelete(store, key) {
  try {
    const db = await openDb();
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    await done(tx);
  } catch { /* ignore */ }
}

export async function idbAll(store) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const os = db.transaction(store).objectStore(store);
      const keys = os.getAllKeys();
      const vals = os.getAll();
      vals.onsuccess = () => resolve(keys.result.map((k, i) => [k, vals.result[i]]));
      vals.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function idbCount(store) {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const r = db.transaction(store).objectStore(store).count();
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(0);
    });
  } catch {
    return 0;
  }
}

export async function idbClear(store) {
  try {
    const db = await openDb();
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    await done(tx);
  } catch { /* ignore */ }
}
