// engine-host.js - runs the REAL server.js game engine inside the page (a Web Worker),
// so Casual vs computers works with no connection.
//
// There is no second copy of the rules: the worker downloads the very same server.js
// the online game runs (served at /engine/server.js, cached by the service worker) and
// evaluates it against a handful of stand-ins for the Node modules it imports. All it
// ever touches of socket.io is `socket.on/emit/id/join/leave` and `io.to().emit`, which
// is why a tiny in-memory stand-in is enough: there is exactly one client, so every emit
// goes to it. No DATABASE_URL, so the engine is guest-only (no stats, credits or
// accounts): an offline game counts for nothing, by design.
//
// UMD: loaded with importScripts() in the worker, require()d by the Node test.
(function (root) {
  'use strict';

  function makeHost(serverSource, send, opts) {
    opts = opts || {};
    const quiet = opts.quiet !== false;
    const sockets = new Map();
    let connectionCb = null;
    let nextId = 1;

    class StandInSocket {
      constructor() {
        this.id = 'local-' + (nextId++);
        this.handlers = {};
        this.rooms = new Set();
        this.accountId = null;
      }
      on(ev, fn) { this.handlers[ev] = fn; return this; }
      emit(ev, data) { send(ev, data); return true; }
      join(r) { this.rooms.add(r); }
      leave(r) { this.rooms.delete(r); }
    }

    // `io.to(anything).emit(...)`: one client, so everything is for it.
    const io = {
      on(ev, cb) { if (ev === 'connection') connectionCb = cb; return io; },
      to() { return { emit(ev, data) { send(ev, data); } }; },
      emit(ev, data) { send(ev, data); },
      sockets: { sockets },
    };

    // A uniform 0..max-1 pick. The online game uses crypto.randomInt for its shuffles;
    // nothing here is adversarial (one player against the computer), so Math.random is
    // plenty and needs no Web Crypto in every environment.
    const rnd = (a, b) => (b === undefined ? Math.floor(Math.random() * a) : a + Math.floor(Math.random() * (b - a)));
    const cryptoStandIn = {
      randomInt: rnd,
      randomBytes(n) {
        const bytes = new Array(n);
        for (let i = 0; i < n; i++) bytes[i] = rnd(256);
        return { toString() { return bytes.map(b => b.toString(16).padStart(2, '0')).join(''); } };
      },
      createHash() { throw new Error('createHash is only used by the account system, which is off here'); },
    };

    const expressStandIn = Object.assign(function () {
      return { use() {}, get() {}, post() {}, listen() {} };
    }, { static() { return function () {}; } });

    const modules = {
      express: expressStandIn,
      http: { createServer() { return { listen(port, cb) { if (cb) cb(); } }; } },
      'socket.io': { Server: function () { return io; } },
      crypto: cryptoStandIn,
      path: { join() { return Array.prototype.join.call(arguments, '/'); } },
    };
    const requireStandIn = (name) => {
      if (Object.prototype.hasOwnProperty.call(modules, name)) return modules[name];
      throw new Error('offline engine: unexpected require(' + name + ')');
    };
    const processStandIn = { env: {}, on() {}, exit() {} };
    const consoleStandIn = quiet
      ? { log() {}, warn() {}, error: (...a) => { if (opts.onError) opts.onError(a.join(' ')); }, info() {} }
      : console;

    // Evaluate server.js in a function scope with the stand-ins as its globals.
    // eslint-disable-next-line no-new-func
    const run = new Function('require', 'process', 'console', '__dirname', 'module', 'exports', serverSource);
    run(requireStandIn, processStandIn, consoleStandIn, '/', { exports: {} }, {});
    if (!connectionCb) throw new Error('offline engine: server.js never registered a connection handler');

    const socket = new StandInSocket();
    sockets.set(socket.id, socket);
    connectionCb(socket);

    return {
      socketId: socket.id,
      // Deliver a client event to the engine, exactly as socket.io would.
      dispatch(ev, data) {
        const h = socket.handlers[ev];
        if (!h) return;
        try {
          const r = h(data);
          if (r && typeof r.catch === 'function') r.catch(e => send('errorMsg', { msg: 'Something went wrong offline: ' + (e && e.message) }));
        } catch (e) {
          send('errorMsg', { msg: 'Something went wrong offline: ' + (e && e.message) });
        }
      },
      // The player's connection went away (app closed): lets the engine run its own clean-up.
      disconnect() {
        const h = socket.handlers.disconnect;
        if (h) { try { h('client namespace disconnect'); } catch (e) { /* nothing to clean up */ } }
      },
    };
  }

  const api = { makeHost };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DdpEngineHost = api;
})(typeof self !== 'undefined' ? self : this);
