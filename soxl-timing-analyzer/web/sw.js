/**
 * SOXL 타이밍 분석기 PWA Service Worker (HTTPS / localhost 전용)
 * - 정적 자산: Network-first with Cache fallback (항상 최신 코드 우선, 오프라인 시 캐시)
 * - 시세/뉴스 데이터: Network-first + 마지막 정상 스냅샷 캐시 (오프라인에서도 조회 가능)
 */
const CACHE_NAME = 'soxl-analyzer-v3';
const STATIC_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icon.svg',
  './js/vendor/lightweight-charts.standalone.production.js',
  './js/qr.js',
  './js/indicators.js',
  './js/backtest.js',
  './js/charts.js',
  './js/app.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache live-quote / health polling errors; cache market-data & news & static snapshots
  const isApi = url.pathname.startsWith('/api/');
  if (isApi && (url.pathname === '/api/health' || url.pathname === '/api/live-quote' || url.pathname === '/api/binance-quote')) {
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
  );
});
