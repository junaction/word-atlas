const scopeURL=self.registration.scope;
const family='word-atlas-'+scopeURL+'-';
const version=family+'c24720e8fa8fea75';
const entry=new URL('index.html',scopeURL).href;
const assets=['index.html','voice-map.js','quick.js','neural-worker.js','ort.wasm.min.js','ort-wasm-simd-threaded.mjs','ort-wasm-simd-threaded.wasm','app.webmanifest','icon-192.png','icon-512.png','apple-touch-icon.png'].map(path=>new URL(path,scopeURL).href);
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const cache=await caches.open(version);
    await cache.addAll(assets.map(url=>new Request(url,{cache:'reload'})));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    for(const key of await caches.keys())if(key.startsWith(family)&&key!==version)await caches.delete(key);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch',event=>{
  const req=event.request,url=new URL(req.url);
  if(req.method!=='GET'||!url.href.startsWith(scopeURL))return;
  url.search='';url.hash='';
  const key=url.href===scopeURL?entry:url.href;
  if(!assets.includes(key))return;
  event.respondWith((async()=>{
    const cached=await (await caches.open(version)).match(key);
    if(key===entry){
      try{
        const fresh=await fetch(req);
        if(fresh.ok&&fresh.headers.get('Content-Type')?.includes('text/html'))return fresh;
        return cached||fresh;
      }catch(error){if(cached)return cached;throw error}
    }
    return cached||fetch(req);
  })());
});
