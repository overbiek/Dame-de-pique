// engine-worker.js - hosts the real game engine for offline Casual vs computers.
// The page talks to it with three messages:
//   {type:'start'}                  fetch /engine/server.js and boot it  -> 'ready' | 'fail'
//   {type:'emit', ev, data}         a client event, exactly as socket.emit would send it
//   {type:'stop'}                   the game is over: let the engine clean up, then close
// and it answers with {type:'event', ev, data} for everything the engine emits.
// The AI's Monte Carlo search runs here, so it never blocks the table's animations.
'use strict';
importScripts('/offline/engine-host.js');

let host = null;

function post(msg) {
  try { self.postMessage(msg); }
  catch (e) {
    // Not structured-cloneable (should not happen: game state is plain data).
    try { self.postMessage(JSON.parse(JSON.stringify(msg))); } catch (e2) { /* drop it */ }
  }
}

self.onmessage = async function (e) {
  const m = e.data || {};
  if (m.type === 'start') {
    try {
      const res = await fetch('/engine/server.js');
      if (!res.ok) throw new Error('engine download failed (HTTP ' + res.status + ')');
      const src = await res.text();
      host = self.DdpEngineHost.makeHost(src, function (ev, data) {
        post({ type: 'event', ev: ev, data: data });
      }, { onError: function (msg) { post({ type: 'log', msg: msg }); } });
      post({ type: 'ready' });
    } catch (err) {
      post({ type: 'fail', msg: String((err && err.message) || err) });
    }
  } else if (m.type === 'emit') {
    if (host) host.dispatch(m.ev, m.data);
  } else if (m.type === 'stop') {
    if (host) host.disconnect();
    self.close();
  }
};
