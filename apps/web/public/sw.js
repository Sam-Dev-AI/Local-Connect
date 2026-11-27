const CACHE_PREFIX = 'local-transfer-shell-'
let shell

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const page = await fetch('/', {cache: 'reload'})
    if (!page.ok) throw Error('App shell unavailable')
    const html = await page.clone().text()
    const assets = [...html.matchAll(/["'](\/assets\/[^"']+)["']/g)].map(match => match[1])
    shell = CACHE_PREFIX + assets.join('|')
    const cache = await caches.open(shell)
    await cache.addAll([...new Set(assets), '/icon.svg', '/icon-192.png', '/icon-512.png', '/app.webmanifest'])
    await cache.put('/', page)
    await self.skipWaiting()
  })())
})
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    if (shell) await Promise.all((await caches.keys()).filter(key => key.startsWith(CACHE_PREFIX) && key !== shell).map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})
self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(response => response.ok ? response : Promise.reject()).catch(async () => (await caches.match('/')) || Response.error()))
  } else if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icon') || url.pathname === '/app.webmanifest') {
    event.respondWith((async () => (await caches.match(request)) || fetch(request))())
  }
})
