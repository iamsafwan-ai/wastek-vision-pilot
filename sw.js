/* WASTEK Vision service worker: keeps the app usable with no connection.
   The page itself is fetched network-first (updates arrive when online) with the cached copy as fallback;
   images and the manifest are served from cache first. Inspections taken offline are queued by the page
   in IndexedDB and uploaded when a connection returns: by the page while it is open, and by this worker
   in the background (Background Sync, Android Chrome) when the app is closed. */
const CACHE = 'wv-shell-v4';
const SHELL = ['./', './index.html', './manifest.webmanifest', './img/wastek.png', './img/farnek.png', './img/wastek-white.png', './img/icon-192.png', './img/icon-512.png', './lib/jsqr.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

function withTimeout(p, ms){ return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), ms); p.then(v => { clearTimeout(t); res(v); }, e => { clearTimeout(t); rej(e); }); }); }

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;           /* API, fonts, CDN: straight to the network */
  if (/\/report(-template)?\.html$/.test(url.pathname)) return;   /* the report page always comes from the network and is never stored as the app page */
  const isPage = req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
  if (isPage) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const net = await withTimeout(fetch(req), 4000);
        if (net && net.ok) cache.put('./index.html', net.clone());
        return net;
      } catch (err) {
        return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    const refresh = fetch(req).then(r => { if (r && r.ok) cache.put(req, r.clone()); return r; }).catch(() => null);
    return hit || (await refresh) || Response.error();
  })());
});

/* ================= BACKGROUND UPLOAD =================
   The page registers a sync called 'wv-queue' whenever inspections are left waiting. The browser then wakes
   this worker when the phone has a connection, even with the app closed, and the queue is uploaded here.
   Same steps and same capture time as the page, so the server never saves an inspection twice.
   Keep API_URL the same as in index.html. */
const API_URL = 'https://ahmqlrisaxlnybgxfdbx.supabase.co/functions/v1/api';
const QDB = { name: 'wv', store: 'queue' };
function qOpen(){
  return new Promise((res, rej) => {
    const r = indexedDB.open(QDB.name, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(QDB.store, { keyPath: 'key' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error || new Error('Storage error'));
  });
}
function qTx(mode, fn){
  return qOpen().then(db => new Promise((res, rej) => {
    const tx = db.transaction(QDB.store, mode), st = tx.objectStore(QDB.store);
    const req = fn(st);
    tx.oncomplete = () => { db.close(); res(req && req.result); };
    tx.onerror = () => { db.close(); rej(tx.error || new Error('Storage error')); };
    tx.onabort = () => { db.close(); rej(tx.error || new Error('Storage error')); };
  }));
}
const qPut = item => qTx('readwrite', st => st.put(item));
const qDel = key => qTx('readwrite', st => st.delete(key));
const qAll = () => qTx('readonly', st => st.getAll()).then(a => (a || []).sort((x, y) => x.takenAt < y.takenAt ? -1 : 1));
async function api(action, payload){
  let r;
  try { r = await fetch(API_URL, { method: 'POST', body: JSON.stringify(Object.assign({ action }, payload || {})) }); }
  catch (e) { const ne = new Error('No connection'); ne.network = true; throw ne; }
  let j; try { j = await r.json(); } catch (e) { throw new Error('Server returned an unexpected reply (' + r.status + ')'); }
  if (!j.ok) throw new Error(j.error || 'Request failed');
  return j.data;
}
async function tell(msg){
  try { (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).forEach(c => c.postMessage(msg)); } catch (e) {}
}
async function bgUpload(){
  const todo = (await qAll()).filter(it => !it.err);
  for (const it of todo) {
    try {
      for (const n of [1, 2]) {
        if (it.ids[n]) continue;
        const r = await api('uploadPhoto', { binId: it.binId, which: n, photo: it.photos[n] });
        it.ids[n] = r.fileId; await qPut(it);
      }
      const r = await api('submitRefs', { binId: it.binId, cleaner: it.cleaner, fill: it.fill, note: it.note, photo1Id: it.ids[1], photo2Id: it.ids[2], takenAt: it.takenAt });
      await qDel(it.key);
      await tell({ type: 'wv-item', key: it.key, id: r && r.id });
    } catch (e) {
      if (e.network) throw e;                 /* still no connection: the browser calls this again later */
      it.tries = (it.tries || 0) + 1;
      if (/Photo not found/i.test(e.message) && it.tries < 4) { it.ids = {}; it.err = ''; }
      else it.err = e.message;
      await qPut(it);
    }
  }
  await tell({ type: 'wv-synced' });
}
/* one uploader at a time: if the open page is already uploading, this worker leaves it alone */
function bgSync(){
  const L = self.navigator && self.navigator.locks;
  if (L && L.request) return L.request('wv-sync', { ifAvailable: true }, lock => lock ? bgUpload() : null);
  return bgUpload();
}
self.addEventListener('sync', e => { if (e.tag === 'wv-queue') e.waitUntil(bgSync()); });
self.addEventListener('periodicsync', e => { if (e.tag === 'wv-queue') e.waitUntil(bgSync().catch(() => {})); });
