/* 阿诺音乐 Service Worker — keep in sync with index.html version config */
const APP_VERSION='V2.2.3';
const BUILD_ID='ano-2.2.3-20270101-0149';
const BUILD_TIME='2027-01-01 01:49 KST';
const CACHE='ano-music-'+BUILD_ID;
const ASSETS=['.','index.html','manifest.webmanifest','icon-v4.svg','logo.png','sky-bg.webp','playlist-default.jpg','apple-touch-icon.png','icon-192.png','icon-512.png','release.json','lame.min.js'];

/* Install: precache the whole new version atomically. If any asset fails,
   install fails and the old version keeps serving (fallback). No skipWaiting
   here: the page prompts the user and only then activates, so playback is
   never interrupted. IndexedDB / local music are never touched. */
self.addEventListener('install',e=>{
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)));
});

self.addEventListener('message',e=>{
  if(e.data&&e.data.type==='SKIP_WAITING')self.skipWaiting();
});

/* Activate: drop every older cache so old/new assets can never mix. */
self.addEventListener('activate',e=>{
  e.waitUntil(
    caches.keys()
      .then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k))))
      .then(()=>self.clients.claim())
  );
});

self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const url=new URL(e.request.url);
  if(url.origin!==self.location.origin)return; /* APIs/artwork/lyrics: network only */
  if(e.request.mode==='navigate'){
    /* HTML: network-first so new versions are seen; offline falls back to cache */
    e.respondWith(
      fetch(e.request)
        .then(res=>{const copy=res.clone();caches.open(CACHE).then(c=>c.put('index.html',copy));return res})
        .catch(()=>caches.match('index.html').then(hit=>hit||caches.match('.')))
    );
    return;
  }
  /* Static assets: cache-first from this build's cache only (no mixing) */
  e.respondWith(
    caches.match(e.request).then(hit=>hit||fetch(e.request).then(res=>{
      if(res.ok){const copy=res.clone();caches.open(CACHE).then(c=>c.put(e.request,copy))}
      return res;
    }))
  );
});
