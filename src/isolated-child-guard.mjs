/** Process preload used only by the isolated acceptance child. */
import dns from 'node:dns';
import { appendFileSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { destinationFromConnectionArguments, socketConnectionArguments } from './child-traffic.mjs';
import { fixtureEnvironment } from './fixtures.mjs';
import { createHostedCatalogIsolationFetch } from './host-catalog-isolation.mjs';
import { isContainedIpcDestination, isLoopbackDestination } from './isolation.mjs';

const manifest = JSON.parse(readFileSync(process.env[fixtureEnvironment], 'utf8'));
const isolatedIpcRoot = typeof manifest.tempRoot === 'string' ? realpathSync(manifest.tempRoot) : null;
const brokerStartupSleep = new Int32Array(new SharedArrayBuffer(4));

function resolveIpcParent(parent, target) {
  const waitForBroker = process.platform !== 'win32'
    && path.dirname(parent) === path.resolve(manifest.tempRoot)
    && /^oc-br-[a-f0-9]{32}$/u.test(path.basename(parent))
    && path.basename(target) === 'resource.sock';
  const deadline = waitForBroker ? performance.now() + 1_000 : 0;
  for (;;) {
    try { return realpathSync(parent); }
    catch (error) {
      if (!waitForBroker || error.code !== 'ENOENT'
          || realpathSync(manifest.tempRoot) !== isolatedIpcRoot) throw error;
      const entry = lstatSync(parent, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) throw error;
      if (performance.now() >= deadline) {
        if (entry) throw error;
        return undefined;
      }
      // The broker directory can appear between realpath and lstat. Resolve
      // the canonical path again before admitting any connection.
      Atomics.wait(brokerStartupSleep, 0, 0, 10);
    }
  }
}

function resolveFencedIpc(target) {
  if (!isolatedIpcRoot || !isContainedIpcDestination(target, manifest.tempRoot) || target !== path.normalize(target)) return null;
  try {
    const parent = resolveIpcParent(path.dirname(target), target);
    if (parent === undefined) return undefined;
    if (parent !== isolatedIpcRoot && !isContainedIpcDestination(parent, isolatedIpcRoot)) return null;
    const socket = path.join(parent, path.basename(target));
    const endpoint = lstatSync(socket, { throwIfNoEntry: false });
    // A missing endpoint preserves the client's native ENOENT startup retry.
    // lstat refuses a symlink even when its target is missing.
    return !endpoint || endpoint.isSocket() ? socket : null;
  } catch {
    return null;
  }
}

function assertDestination(target, source, permitted) {
  appendFileSync(manifest.trafficLog, `${JSON.stringify({ destination: target, source, permitted })}\n`);
  if (!permitted) throw new Error(`Prohibited isolated child ${source} destination`);
}

function guard(value, source) {
  const target = destinationFromConnectionArguments(value);
  assertDestination(target, source, isLoopbackDestination(target));
}

function guardSocket(options, source) {
  if (options.path) {
    const socket = resolveFencedIpc(options.path);
    if (socket === undefined) {
      // A verified absent broker directory has no endpoint to dial. Preserve
      // the retryable startup/teardown outcome without an unfenced connection.
      throw Object.assign(new Error('The isolated resource socket is not ready.'), { code: 'ENOENT' });
    }
    assertDestination(options.path, source, socket !== null);
    return socket;
  }
  const host = options.host;
  assertDestination(host, source, host === 'localhost' || (net.isIP(host) !== 0 && isLoopbackDestination(host)));
  return null;
}

// Resolve the explicit localhost alias without using system DNS or a caller lookup.
function lookupLoopback(_hostname, options, callback) {
  const ipv4 = { address: '127.0.0.1', family: 4 };
  const ipv6 = { address: '::1', family: 6 };
  const preferred = options.family === 6 ? ipv6 : ipv4;
  if (options.all) {
    process.nextTick(callback, null, options.family ? [preferred] : [ipv4, ipv6]);
  } else {
    process.nextTick(callback, null, preferred.address, preferred.family);
  }
}

function wrap(module, method, source, connection = false) {
  const original = module[method];
  if (typeof original !== 'function') return;
  module[method] = function guarded(value, ...rest) {
    guard(connection ? destinationFromConnectionArguments(value, rest) : value, source);
    return original.call(this, value, ...rest);
  };
}

function wrapDns(module, method, source) {
  const original = module?.[method];
  if (typeof original !== 'function') return;
  module[method] = function guardedDns(hostname, ...rest) {
    guard(hostname, source);
    return original.call(this, hostname, ...rest);
  };
}

for (const [method, source] of [['connect', 'net'], ['createConnection', 'net-create']]) {
  const original = net[method];
  net[method] = function guardedNetConnect(value, ...rest) {
    guardSocket(socketConnectionArguments(value, rest).options, source);
    return original.call(this, value, ...rest);
  };
}
const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedSocketConnect(value, ...rest) {
  const { options, callback } = socketConnectionArguments(value, rest);
  const admitted = { ...options };
  const socket = guardSocket(admitted, 'net-socket');
  if (socket) admitted.path = socket;
  else if (admitted.host === 'localhost') admitted.lookup = lookupLoopback;
  return socketConnect.call(this, admitted, callback);
};
wrap(tls, 'connect', 'tls', true);
wrap(http, 'request', 'http');
wrap(https, 'request', 'https');
wrap(http, 'get', 'http-get');
wrap(https, 'get', 'https-get');
wrap(http2, 'connect', 'http2');

for (const method of ['lookup', 'lookupService', 'reverse', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt']) {
  wrapDns(dns, method, `dns-${method}`);
  wrapDns(dns.promises, method, `dns-promises-${method}`);
  wrapDns(dns.Resolver?.prototype, method, `dns-resolver-${method}`);
  wrapDns(dns.promises?.Resolver?.prototype, method, `dns-promises-resolver-${method}`);
}

const nativeFetch = globalThis.fetch;
if (typeof nativeFetch === 'function') {
  const guardedFetch = function isolatedFetch(input, ...rest) {
    guard(input, 'fetch');
    return nativeFetch.call(this, input, ...rest);
  };
  // Suppress this one optional host refresh before it enters the generic
  // fetch/DNS/TLS path. It is not a permitted network destination because the
  // transport never begins. Every other fetch is checked above.
  globalThis.fetch = process.env.COMMAND_CENTER_DISABLE_HOSTED_PLUGIN_CATALOG === '1'
    ? createHostedCatalogIsolationFetch(guardedFetch)
    : guardedFetch;
}

const NativeWebSocket = globalThis.WebSocket;
if (typeof NativeWebSocket === 'function') {
  globalThis.WebSocket = class GuardedWebSocket extends NativeWebSocket {
    constructor(url, ...rest) {
      guard(url, 'websocket');
      super(url, ...rest);
    }
  };
}

// Built-in ESM named exports otherwise retain the pre-patch functions. Sync
// them after every mutation so imports in the host and its Node children use
// the same fail-closed guard.
syncBuiltinESMExports();
