// Keep the existing isolated-host guard, including DNS, TLS, socket and IPC checks.
import '../../src/isolated-child-guard.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

// The portal hands an already connecting socket to http.request. Only accept
// a socket opened by the guarded loopback dialer, once, for the reader port.
const connecting = new WeakSet();
const dial = net.connect;
net.connect = function (options, ...rest) {
  const socket = dial.call(this, options, ...rest);
  if (options?.host === 'localhost' && options.port === 19484 && !options.path) {
    connecting.add(socket);
    socket.prependOnceListener('connect', () => {
      if (socket.remoteAddress !== '127.0.0.1' || socket.remotePort !== 19484) socket.destroy();
    });
  }
  return socket;
};
const guarded = http.request;
http.request = function (options, ...rest) {
  if (options?.hostname === 'localhost' && options.port === 19484 && !options.socketPath &&
      typeof options.createConnection === 'function' && !rest.length) {
    const peer = options.createConnection();
    assert.ok(connecting.delete(peer));
    return guarded.call(this, { ...options, hostname: '127.0.0.1', createConnection: () => peer });
  }
  return guarded.call(this, options, ...rest);
};
syncBuiltinESMExports();
