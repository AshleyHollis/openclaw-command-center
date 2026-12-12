import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import test from 'node:test';
import { configureEvidencePage, createGatewayDeviceIdentity, requestAuthenticatedGateway, isGatewayStartupPending } from './support/real-host-runtime.mjs';
import { readNativeControlUiReadiness } from './support/first-live-native-journey.mjs';
import { waitForConsecutiveReadiness } from '../src/host-harness.mjs';

// Protocol doubles check the test transport only, not host authorization.
// The non-measuring real-host Conversation preparation proves that boundary.
function transport(t, { refusal = false, connectErrors = [], methodPayload } = {}) {
  const sockets = [];
  class Socket extends EventTarget {
    readyState = 1;
    requests = [];
    closed = false;
    constructor(url, options) {
      super(); this.url = url; this.options = options; sockets.push(this);
      setImmediate(() => {
        this.dispatchEvent(new Event('open'));
        this.frame({ type: 'event', event: 'connect.challenge', payload: { nonce: 'fictional-challenge' } });
      });
    }
    frame(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
    send(raw) {
      const request = JSON.parse(raw); this.requests.push(request);
      const connectError = request.method === 'connect' ? connectErrors[sockets.indexOf(this)] : undefined;
      if (connectError) {
        queueMicrotask(() => this.frame({ type: 'res', id: request.id, ok: false, error: connectError }));
        return;
      }
      queueMicrotask(() => this.frame({ type: 'res', id: request.id,
        ok: request.method === 'connect' || !refusal,
        payload: request.method !== 'connect' && methodPayload ? methodPayload : { accepted: request.method }, error: { code: 'FORBIDDEN', message: 'Fictional refusal' } }));
    }
    close() { this.closed = true; this.readyState = 3; }
  }
  t.mock.method(globalThis, 'WebSocket', function (...args) { return new Socket(...args); });
  return sockets;
}

const base = { gatewayUrl: 'http://127.0.0.1:12345', credential: 'fictional-test-credential',
  method: 'command-center.v1.sessions.create', params: { schemaVersion: 1, topicId: 'fictional-topic',
    expectedRevision: 17, logicalOperationId: 'fictional-operation', label: 'Fictional Conversation' },
  scopes: ['operator.read', 'operator.write'] };

function evidencePageDouble() {
  const routes = [];
  return {
    routes,
    setDefaultTimeout() {},
    async route(_pattern, handler) { routes.push(handler); },
    async routeWebSocket() {},
    on() {}
  };
}

function routeDouble({ destination = '127.0.0.1', onContinue = async () => {}, onAbort = async () => {} } = {}) {
  return {
    request: () => ({ url: () => `http://${destination}:12345/fixture`, method: () => 'GET' }),
    continue: onContinue,
    abort: onAbort
  };
}

test('browser evidence observer uses one terminal action and reports route transport failures after draining', async () => {
  const page = evidencePageDouble();
  const evidence = { requests: [], responses: [], console: [], errors: [] };
  const observer = await configureEvidencePage(page, { assert() {} }, evidence);
  let continues = 0;
  let aborts = 0;
  await page.routes[0](routeDouble({
    onContinue: async () => { continues += 1; throw new Error('Invalid InterceptionId'); },
    onAbort: async () => { aborts += 1; throw new Error('Route is already handled'); }
  }));
  await observer.drain();
  assert.equal(continues, 1);
  assert.equal(aborts, 0, 'a failed continuation is already terminal and must not be aborted again');
  assert.equal(evidence.errors.includes('Invalid InterceptionId'), true);
  assert.throws(() => observer.assertClean(), error => error?.category === 'browser-route-transport');
});

test('browser evidence observer continues admitted routes and aborts denied routes exactly once', async () => {
  const allowedPage = evidencePageDouble();
  const allowedObserver = await configureEvidencePage(allowedPage, { assert() {} }, { requests: [], responses: [], console: [], errors: [] });
  let allowedContinues = 0;
  let allowedAborts = 0;
  await allowedPage.routes[0](routeDouble({ onContinue: async () => { allowedContinues += 1; }, onAbort: async () => { allowedAborts += 1; } }));
  await allowedObserver.drain();
  allowedObserver.assertClean();
  assert.deepEqual({ allowedContinues, allowedAborts }, { allowedContinues: 1, allowedAborts: 0 });

  const deniedPage = evidencePageDouble();
  const deniedObserver = await configureEvidencePage(deniedPage, { assert() { throw new Error('blocked destination'); } }, { requests: [], responses: [], console: [], errors: [] });
  let deniedContinues = 0;
  let deniedAborts = 0;
  await deniedPage.routes[0](routeDouble({ onContinue: async () => { deniedContinues += 1; }, onAbort: async () => { deniedAborts += 1; } }));
  await deniedObserver.drain();
  deniedObserver.assertClean();
  assert.deepEqual({ deniedContinues, deniedAborts }, { deniedContinues: 0, deniedAborts: 1 });
});

test('browser evidence observer drains a pending terminal action without changing live route registration', async () => {
  const page = evidencePageDouble();
  const observer = await configureEvidencePage(page, { assert() {} }, { requests: [], responses: [], console: [], errors: [] });
  let release;
  const pendingRoute = page.routes[0](routeDouble({ onContinue: () => new Promise(resolve => { release = resolve; }) }));
  await new Promise(resolve => setImmediate(resolve));
  let drained = false;
  const draining = observer.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, 'observer cleanup must wait for an intercepted request already in flight');
  release();
  await pendingRoute;
  await draining;
  observer.assertClean();
});

test('existing CLI requests keep their client, parameters, scopes and close contract', async t => {
  const sockets = transport(t);
  await requestAuthenticatedGateway(base);
  const [socket] = sockets;
  assert.equal(socket.options, undefined);
  assert.deepEqual(socket.requests[0].params.client, { id: 'cli', version: '1', platform: 'test', mode: 'cli' });
  assert.equal(socket.requests[0].params.device, undefined);
  assert.deepEqual(socket.requests[1].params, base.params);
  assert.deepEqual(socket.requests[0].params.scopes, base.scopes);
  assert.equal(socket.closed, true);
});

test('Control UI preparation signs its actual client, nonce and scopes and sends the pinned build identity', async t => {
  const sockets = transport(t);
  await requestAuthenticatedGateway({ ...base, deviceIdentity: createGatewayDeviceIdentity(), controlUiBuildId: 'fictional-build' });
  const [socket] = sockets;
  const { client, device, scopes } = socket.requests[0].params;
  assert.deepEqual(socket.options, { headers: { Origin: base.gatewayUrl } });
  assert.deepEqual(client, { id: 'openclaw-control-ui', version: '1', platform: 'test', mode: 'ui', buildId: 'fictional-build' });
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(device.publicKey, 'base64url')]), format: 'der', type: 'spki' });
  const signed = ['v3', device.id, client.id, client.mode, 'operator', scopes.join(','), String(device.signedAt), base.credential, 'fictional-challenge', client.platform, ''].join('|');
  assert.equal(verify(null, Buffer.from(signed), publicKey, Buffer.from(device.signature, 'base64url')), true);
  assert.deepEqual(socket.requests[1].params, base.params);
  assert.equal(socket.closed, true);
});

test('Control UI preparation refuses missing signed identity before connecting', async t => {
  const sockets = transport(t);
  await assert.rejects(requestAuthenticatedGateway({ ...base, controlUiBuildId: 'fictional-build' }), /signed device identity/);
  assert.equal(sockets.length, 0);
});

test('Chat follow-up waits on the same signed Gateway connection and closes after settlement', async t => {
  const sockets = transport(t);
  const result = await requestAuthenticatedGateway({
    ...base, method: 'chat.send', deviceIdentity: createGatewayDeviceIdentity(), controlUiBuildId: 'fictional-build',
    async afterResponse(sent, request) {
      assert.deepEqual(sent, { accepted: 'chat.send' });
      assert.equal(sockets[0].closed, false);
      return request('agent.wait', { runId: 'fictional-run' });
    }
  });
  assert.deepEqual(result, { accepted: 'agent.wait' });
  assert.deepEqual(sockets.map(socket => socket.requests.map(request => request.method)), [['connect', 'chat.send', 'agent.wait']]);
  assert.equal(sockets[0].closed, true);
});

test('test transport preserves refusal and closes without retrying the mutation', async t => {
  const sockets = transport(t, { refusal: true });
  await assert.rejects(requestAuthenticatedGateway(base), /FORBIDDEN/);
  assert.equal(sockets[0].requests.length, 2);
  assert.equal(sockets[0].closed, true);
});

const starting = { code: 'UNAVAILABLE', retryable: true, details: { reason: 'startup-sidecars' } };
const world = { gateway: { url: base.gatewayUrl }, gatewayCredential: base.credential };

test('native readiness polls the exact startup refusal, then reads the actual authenticated catalog', async t => {
  const sockets = transport(t, { connectErrors: [starting], methodPayload: { plugins: [{ pluginId: 'command-center', revision: 'fictional-revision' }] } });
  await waitForConsecutiveReadiness(signal => readNativeControlUiReadiness({ world, signal }), new Promise(() => {}),
    { required: 1, attempts: 2, delayMs: 1 });
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets.map(socket => socket.requests.map(request => request.method)), [['connect'], ['connect', 'plugins.controlUi.list']]);
  assert.equal(sockets.every(socket => socket.closed), true);
});

for (const refusal of [
  { code: 'UNAVAILABLE' }, { ...starting, retryable: false },
  { ...starting, details: { reason: 'authenticated-profile-unavailable' } },
  { ...starting, code: 'FORBIDDEN' }, { code: 'UNAUTHORIZED' }, { code: 'INVALID_REQUEST' }
]) {
  test(`native readiness preserves non-startup refusal ${JSON.stringify(refusal)}`, async t => {
    const sockets = transport(t, { connectErrors: [refusal] });
    await assert.rejects(readNativeControlUiReadiness({ world }), error => !isGatewayStartupPending(error));
    assert.equal(sockets.length, 1);
    assert.deepEqual(sockets[0].requests.map(request => request.method), ['connect']);
    assert.equal(sockets[0].closed, true);
  });
}

test('a mutation caller never retries even an exact startup connect refusal', async t => {
  const sockets = transport(t, { connectErrors: [starting] });
  await assert.rejects(requestAuthenticatedGateway(base), isGatewayStartupPending);
  assert.equal(sockets.length, 1);
  assert.deepEqual(sockets[0].requests.map(request => request.method), ['connect']);
  assert.equal(sockets[0].closed, true);
});

test('native readiness stops at its bound if startup stays pending', async t => {
  const sockets = transport(t, { connectErrors: [starting, starting] });
  await assert.rejects(waitForConsecutiveReadiness(signal => readNativeControlUiReadiness({ world, signal }), new Promise(() => {}),
    { required: 1, attempts: 2, delayMs: 1 }), /consecutive readiness/);
  assert.equal(sockets.length, 2);
  assert.equal(sockets.every(socket => socket.closed), true);
});

test('native readiness does not convert a method refusal into startup polling', async t => {
  const sockets = transport(t, { refusal: true });
  await assert.rejects(readNativeControlUiReadiness({ world }), /FORBIDDEN/);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].requests.length, 2);
  assert.equal(sockets[0].closed, true);
});

test('cancelled native readiness opens no connection', async t => {
  const sockets = transport(t);
  const failure = new Error('Fictional cancellation');
  await assert.rejects(readNativeControlUiReadiness({ world, signal: AbortSignal.abort(failure) }), error => error === failure);
  assert.equal(sockets.length, 0);
});
