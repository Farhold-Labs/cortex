// Keeping the process up through a passing fault, and stopping it in order
// (v2.185.10, NEON-022).
//
// Node ends the process on an error nobody caught, in a timer or in a promise
// just as in a request. A database that was locked for a moment (a backup) in
// the wrong one of forty timers was enough. And a restart cut everything off
// where it stood: no handler for the signal existed.

/** Repeating jobs: each run's failure is logged and the next one still comes. */
export class Jobs {
  constructor({ log = console.error } = {}) {
    this.log = log;
    this.timers = new Set();
    this.running = new Set();
    this.stopped = false;
  }

  /** Run `fn` now, caught. Its promise, if it has one, is caught and waited for at the end. */
  run(name, fn) {
    if (this.stopped) return;
    try {
      const out = fn();
      if (typeof out?.then !== 'function') return;
      const settled = out.then(() => {}, (err) => this.log(`[${name}] failed: ${err?.message}`)).finally(() => this.running.delete(settled));
      this.running.add(settled);
    } catch (err) {
      this.log(`[${name}] failed: ${err?.message}`);
    }
  }

  every(name, fn, ms) {
    const timer = setInterval(() => this.run(name, fn), ms);
    timer.unref?.();
    this.timers.add(timer);
    return timer;
  }

  /** No run starts after this. Resolves when those under way have ended. */
  stop() {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    return Promise.allSettled([...this.running]);
  }
}

/**
 * Express 4 calls a handler and forgets what it returns, so an async one that
 * fails leaves the request hanging and an unhandled rejection behind. Wrap
 * every handler `app` is given from now on; one that fails answers 500.
 */
export function catchAsyncHandlers(app, { log = console.error } = {}) {
  const caught = (handler) => {
    if (Array.isArray(handler)) return handler.map(caught);
    // Four parameters is an error handler; a router or app has its own.
    if (typeof handler !== 'function' || handler.length > 3 || typeof handler.handle === 'function') return handler;
    return function guarded(req, res, next) {
      const out = handler.call(this, req, res, next);
      if (typeof out?.then !== 'function') return out;
      return out.then(undefined, (err) => {
        // The pattern, not the address asked for, which can hold an id or token.
        log(`${req.method} ${typeof req.route?.path === 'string' ? req.route.path : '(no route)'} failed: ${err?.stack || err}`);
        if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.' });
        else if (!res.writableEnded) res.destroy();
      });
    };
  };
  for (const method of ['use', 'all', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']) {
    const register = app[method];
    app[method] = function (...args) { return register.apply(this, args.map(caught)); };
  }
}

/**
 * Stop once, in order, within `graceMs`: whatever `drain` waits for, then
 * `finish` (synchronous: the database), then exit. A second request to stop
 * doesn't wait. PM2 kills a process 1.6 seconds after asking it to stop.
 */
export function createStopper({ drain, finish, graceMs = 1000, exit = (code) => process.exit(code), log = console.log }) {
  let stopping = false;
  return async function stop(why, code = 0) {
    if (stopping) return;
    stopping = true;
    log(`🛑 Stopping (${why})`);
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(drain).catch((err) => log(`   while stopping: ${err?.message}`)),
        new Promise((resolve) => { timer = setTimeout(resolve, graceMs); }),
      ]);
    } finally {
      clearTimeout(timer);
      // Nothing may run between closing the database and leaving.
      try { finish(); } catch (err) { log(`   closing the database: ${err?.message}`); }
      log('👋 Stopped');
      exit(code);
    }
  };
}
