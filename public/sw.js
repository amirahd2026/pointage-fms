// Permet d'ouvrir la page de pointage sans réseau (si elle a déjà été ouverte une fois)
const C='fms-pointage-v2',FILES=['/code.html','/projeter.html','/style.css','/logo-fms.png','/etudiant.html','/cal.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(e.request.method!=='GET'||u.origin!==location.origin||u.pathname.startsWith('/api/'))return;
  e.respondWith(fetch(e.request).then(r=>{if(r.ok&&FILES.includes(u.pathname)){const cp=r.clone();caches.open(C).then(c=>c.put(u.pathname,cp));}return r;})
    .catch(()=>caches.match(u.pathname).then(r=>r||(e.request.mode==='navigate'?caches.match('/code.html'):undefined))));
});
