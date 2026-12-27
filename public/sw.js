// Bumped for the manifest going orientation:landscape (and its colours
// moving to the Bordeaux theme). manifest.json is cached cache-first and
// editing it does NOT change this file's own bytes, so without a bump
// here the browser never sees the service worker as updated and keeps
// serving the OLD manifest forever. This has bitten us before.
// v6: added the Marquee brand splash art to ASSETS. Any ASSETS change
// needs this string bumped or the browser never re-runs install() and
// keeps serving the old cache — same trap as the manifest note above.
// v7: manifest display standalone -> fullscreen (and background_color to
// the Marquee splash edge). Bumping is what makes the new manifest reach
// an already-installed copy at all — see the note above.
// v8: the SAME trap, but for a runtime-cached (not ASSETS-listed) file —
// the "keep the ring" avatar re-crops overwrote charmer.webp etc. in
// place under their EXISTING filenames. The fetch handler below is
// cache-first with no revalidation, so any browser that had already
// loaded the old bytes under that exact URL just kept serving them
// forever; the new file on the server was never even requested. Bumping
// CACHE deletes the whole old cache namespace (activate handler, below),
// which is what actually forces a re-fetch — editing the image files
// alone changes nothing this service worker will notice. Any future
// in-place overwrite of a runtime-cached asset (avatars, scenes, card
// fronts, rank art) needs the same bump, not just an ASSETS change.
// v9: recropped the four Clean Sheet crest tiers in place.
// v10: replaced the app icons (icon-192/512, icon-maskable-512,
// apple-touch-icon) in place — the OLD two-card artwork was still what
// Android's native launch splash and the installed icon showed, flashing
// briefly before the JS-driven #splash overlay (the NEW Marquee card
// mark) took over, i.e. two different pictures back to back on startup.
// Same in-place-overwrite trap as v8: bumping is what actually forces a
// re-fetch of the new bytes under those existing filenames.
// v11: the eight table backgrounds were replaced wholesale. Seven landed
// on NEW filenames (moulin_rouge/holiday/victorian_room/noir_casino/
// moon_balcony/conservatory/theater .webp), which need no bump — a new
// URL was never cached. But `observatory.webp` KEPT its filename with new
// bytes, which is exactly the v8 trap again: cache-first with no
// revalidation means a returning player who ever loaded the old
// Observatory would keep serving it forever and never even request the
// new one. One in-place overwrite is enough to require the bump.
// v12: same trap again — all 52 public/cardfronts/noir/*.webp files were
// re-cropped in place, same filenames. The original crop measured the
// card art's own true silhouette accurately (~0.46 aspect), but that's
// narrower than the app's 5:7 card box, so object-fit:cover scaled it up
// to fill the box's width and cropped the excess off the top and bottom
// — reported as "too zoomed in". Fixed at the source instead of in CSS:
// each card is now padded to the box's own 5:7 ratio (matching Bold's
// 500x700) before final resize, so cover no longer needs to crop
// anything. Any returning player who'd already loaded a Noir card face
// needs this bump or keeps seeing the old cropped bytes forever.
// v13: the v12 padding fix traded the top/bottom crop for visible white
// bars down both sides instead — correct proportions, but not what was
// wanted. Re-exported once more: same tight per-card crop, but stretched
// (non-uniform scale) directly to 500x700 instead of padded, on request
// — full-bleed like Bold Deck, at the cost of a slight, barely-visible
// horizontal stretch to the art. Same in-place-overwrite trap, same bump.
// v14: replaced all 8 public/ranks/<slug>/plate.webp files in place with
// updated banner art (same filenames). Cropped tight to each banner's own
// alpha bounds (>128, few px pad) rather than a forced uniform ratio —
// side ornaments already touched the source canvas edges horizontally on
// all 8, so only the top/bottom margin needed trimming. Same
// in-place-overwrite trap as v8/v9/v10/v12/v13: bumping is what forces a
// re-fetch under those existing URLs.
// v15: same 8 files, re-exported again with smaller emblem/lozenge/side-
// diamond overhangs (on request, so the new lobby-seat-card overflow
// treatment — see .slot-bg-art's own CSS note — doesn't need as much
// clearance between rows). Same filenames, same in-place-overwrite trap.
// v16: replaced icon-192/512, icon-maskable-512 and apple-touch-icon in
// place again (Ace-of-spades card -> the black envelope with the gold
// spade seal from the campaign prologue's own opening beat), same v10
// trap and same fix. The maskable variant is composited fresh rather
// than a plain resize of the source: the source is full-bleed with the
// envelope's corners close to the frame edges, which a circular/squircle
// launcher mask would clip — content is scaled to 72% of the canvas on
// a solid near-black background sampled from the source's own corner
// colour, comfortably inside the standard ~80% maskable safe zone. The
// two 'any'-purpose icons and the Apple touch icon stay plain resizes,
// same convention as the icon they replaced.
// v19: sfx.js gained ten new presets (trick sweep, queen sting, moon, timer,
// credit tally, ranked jingles) while index.html — loaded network-first —
// started calling them. sfx.js is NOT in ASSETS but the fetch handler caches
// every same-origin file on first sight and then serves it cache-first, so
// players kept the OLD sfx.js, every new `SFX.play('trickSweep')` hit
// "unknown sound", and the whole set was silent. Same in-place-overwrite trap
// as v8. Bumping drops the stale copy; the handler below now also fetches
// .js files network-first so a script change can never be stranded again.
// v20: offline Casual vs computers. The page, the socket.io client script and the
// game engine itself (/engine/server.js, the same file the online server runs, run in
// a Web Worker) are now kept for offline use. Added to ASSETS, hence the bump; the
// fresh copy of '/' is also stored on every successful page load (see 'navigate').
const CACHE = 'ddp-v20';
const ASSETS = ['/', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png',
                '/brand/marquee-logo.webp', '/brand/marquee-splash-portrait.webp',
                '/socket.io/socket.io.js', '/sfx.js', '/music.js',
                '/offline/engine-host.js', '/offline/engine-worker.js', '/engine/server.js'];

self.addEventListener('install', e => {
  // One by one, so a single asset that fails to download cannot leave the cache empty
  // (addAll is all-or-nothing).
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.all(ASSETS.map(a => c.add(a).catch(() => {}))))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// A weak signal can leave a request hanging for a minute instead of failing, and the
// game then sits on a blank screen. After this long the saved copy is used, if there
// is one; the network answer still refreshes it for next time.
const NET_WAIT_MS = 4000;
let weakUntil = 0;   // after one wait ran out, the next files don't each wait again

function networkFirst(event, request, cacheKey, store) {
  const saved = () => caches.match(cacheKey);
  let kept;
  // 'no-cache': always ask the server ("unchanged" is a tiny answer). Without it a phone that restores the app can be answered
  // from its own HTTP cache, and shows the previous version.
  const net = fetch(request, { cache: 'no-cache' }).then(res => {
    if (res.ok && store) {
      const copy = res.clone();
      kept = caches.open(CACHE).then(c => c.put(cacheKey, copy));
    }
    return res;
  });
  // stay alive until a slow answer has been saved, or the next start shows the old copy again
  event.waitUntil(net.then(() => kept).catch(() => {}));
  return new Promise(resolve => {
    let done = false;
    const answer = res => { if (!done) { done = true; clearTimeout(timer); resolve(res); } };
    const wait = Date.now() < weakUntil ? 300 : NET_WAIT_MS;
    const timer = setTimeout(() => saved().then(hit => {
      if (hit) { weakUntil = Date.now() + 30000; answer(hit); }
    }), wait);
    net.then(res => { weakUntil = 0; answer(res); })
       .catch(() => saved().then(hit => answer(hit || Response.error())));
  });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // Never touch the realtime connection (the client script itself is a plain file
  // and IS kept, otherwise the page cannot even start without a connection)
  if (url.pathname.startsWith('/socket.io') && url.pathname !== '/socket.io/socket.io.js') return;
  if (e.request.method !== 'GET') return;

  // Page loads: always try the network so updates land immediately
  if (e.request.mode === 'navigate') {
    // Keep the newest page for offline starts (a share link has a query; the page is the same)
    e.respondWith(networkFirst(e, e.request, '/', url.origin === location.origin && url.pathname === '/'));
    return;
  }

  // Scripts: NETWORK first, cache only as the offline fallback. index.html is
  // always fresh (navigations above) and calls into these files, so a stale
  // cached script next to a fresh page is exactly the mismatch that silenced
  // the sound effects. They're small, and offline play still works from the
  // copy kept below.
  if (url.origin === location.origin && url.pathname.endsWith('.js') && url.pathname !== '/sw.js') {
    e.respondWith(networkFirst(e, e.request, e.request, true));
    return;
  }

  // Everything else: cache first, fall back to network. The web fonts are kept too:
  // their stylesheet holds up the first paint, so a weak signal must not decide it.
  const isFont = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
  e.respondWith(
    caches.match(e.request).then(hit =>
      hit || fetch(e.request).then(res => {
        if ((res.ok && (url.origin === location.origin || isFont)) || (isFont && res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      })
    )
  );
});
