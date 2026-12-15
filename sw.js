/* VoiceScript Studio — service worker (optional but recommended).

   1. Speed. Browsers only allow multi-threaded WebAssembly on pages that
      are "cross-origin isolated", which needs two HTTP headers that static
      hosts such as GitHub Pages cannot send. This worker adds them to the
      page, so transcription on the CPU can use several cores.
   2. Offline. It keeps a copy of the page and of the (version-pinned)
      engine files from the CDN, so after one run — or Settings → Advanced →
      "Download models now" — the app starts and transcribes with no network.

   Nothing else is touched: model downloads, the AI assistant and every
   other request go straight to the network as before. Without this file
   the app still works, single-threaded. */
'use strict';
const CACHE = 'voicescript-shell-v1';
const COEP = new URL(self.location.href).searchParams.get('coep') === 'require-corp' ? 'require-corp' : 'credentialless';
const CDN = /^https:\/\/(cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)\//;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('voicescript-shell-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

function isolated(res) {
  if (!res || res.status === 0 || res.type === 'opaqueredirect') return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', COEP);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// The page: always the newest copy when online, the saved one when not.
async function page(req) {
  const u = new URL(req.url), key = u.origin + u.pathname;
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(key, res.clone()).catch(() => {});
    return isolated(res);
  } catch (err) {
    const saved = await cache.match(key);
    if (saved) return isolated(saved);
    throw err;
  }
}

// Engine files and fonts: the URLs carry a version, so a saved copy never goes stale.
async function library(req) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(req.url);
  if (saved) return saved;
  const res = await fetch(req);
  if (res.ok && res.type !== 'opaque') cache.put(req.url, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (req.mode === 'navigate') {
    if (new URL(req.url).origin === self.location.origin) e.respondWith(page(req));
  } else if (req.mode !== 'no-cors' && !req.headers.has('range') && CDN.test(req.url)) {
    e.respondWith(library(req));
  }
});
