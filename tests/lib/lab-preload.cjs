'use strict';

// Loaded with --require into every server the federation lab starts.
//
// A controllable clock: the lab sends { clockOffsetMs } over the IPC channel
// and from then on Date (now(), and new Date() without arguments) runs that
// far ahead. Timers are untouched, so sockets and the server's own timeouts
// behave normally; only what the server *reads* as the time moves. Every node
// in a lab is moved together, so signatures' Date headers stay acceptable.

const RealDate = Date;
let offset = 0;

class LabDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offset);
    else super(...args);
  }
  static now() { return RealDate.now() + offset; }
}
LabDate.parse = RealDate.parse;
LabDate.UTC = RealDate.UTC;
globalThis.Date = LabDate;

if (typeof process.send === 'function') {
  process.on('message', (m) => {
    if (m && typeof m.clockOffsetMs === 'number') {
      offset = m.clockOffsetMs;
      process.send({ clockAck: m.seq });
    }
  });
  // The IPC channel must not keep a server alive once the lab is gone.
  process.channel?.unref?.();
  process.on('disconnect', () => process.exit(0));
}
