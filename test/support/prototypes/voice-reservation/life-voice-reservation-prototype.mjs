// Throwaway prototype for #452, using a fresh disposable OpenClaw SQLite
// state directory and a mock provider receipt file. Run with a repository
// controller checkout and the exact installed Linux OpenClaw package path.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [controller, runtime] = process.argv.slice(2);
const useDefaultOverflow = process.argv.includes('--default-overflow');
assert.equal(process.platform, 'linux');
const { commit, version } = JSON.parse(await readFile(path.join(runtime, 'dist/build-info.json'), 'utf8'));
assert.equal(commit, '63ecb45d19ef5f0611da1c3e06f84ef81be63791');
assert.equal(version, '2026.12.3');
const load = relative => import(pathToFileURL(path.join(controller, relative)));
const { withIsolatedWorld, fixtureEnvironment } = await load('src/fixtures.mjs');
const { assertRecordedChildTraffic, stopPinnedHost } = await load('src/host-harness.mjs');
const { requestAuthenticatedGateway } = await load('test/support/real-host-runtime.mjs');
const guard = pathToFileURL(path.join(controller, 'src/isolated-child-guard.mjs'));
const pluginId = 'fictional-voice-reservation-prototype';
let parent;
let parentSessionId;
let parentLifecycleRevision;
const intent = 'fictional-approved-appointment-enquiry';

await withIsolatedWorld(async world => {
  const pluginRoot = path.join(world.root, 'fictional-reservation-prototype');
  await mkdir(pluginRoot);
  await copyFile(new URL('./life-voice-reservation-prototype-logic.mjs', import.meta.url), path.join(pluginRoot, 'logic.mjs'));
  await copyFile(new URL('./life-voice-reservation-prototype-plugin.mjs', import.meta.url), path.join(pluginRoot, 'index.mjs'));
  await writeFile(path.join(pluginRoot, 'openclaw.plugin.json'), JSON.stringify({
    id: pluginId, name: 'Fictional Voice Reservation Prototype', activation: { onStartup: true },
    configSchema: { type: 'object', additionalProperties: false }
  }));
  await writeFile(path.join(pluginRoot, 'package.json'), JSON.stringify({
    name: pluginId, version: '0.0.1', type: 'module', openclaw: { extensions: ['./index.mjs'] }
  }));
  const configuration = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
  configuration.plugins = { allow: [pluginId], load: { paths: [pluginRoot] }, slots: { memory: 'none' },
    entries: { [pluginId]: { enabled: true } } };
  configuration.discovery = { mdns: { mode: 'off' } };
  await writeFile(world.manifest.configPath, JSON.stringify(configuration));
  const approvalFile = path.join(path.dirname(world.manifest.configPath), 'fictional-approval.json');
  const updateApproval = (revoked, resume = false) => writeFile(approvalFile, JSON.stringify({
    parent, parentSessionId, parentLifecycleRevision, revoked, resume
  }));
  await updateApproval(false);
  const mockProviderFile = path.join(path.dirname(approvalFile), 'fictional-provider.jsonl');
  const dispatches = async operationId => {
    const text = await readFile(mockProviderFile, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    return text.trim().split('\n').filter(Boolean).map(JSON.parse).filter(row => row.operationId === operationId);
  };
  await world.gatewayReservation.release();
  const request = (method, params, scopes = ['operator.admin'], signal = AbortSignal.timeout(36000)) => requestAuthenticatedGateway({
    gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method,
    params, scopes, responseTimeoutMs: params?.interruption === 'rebind-before-provider' ? 32000 : 12000, signal
  });
  const rpc = (action, operationId, overrides = {}, scopes, signal) => request(pluginId + '.' + action,
    { operationId, parent, parentSessionId, parentLifecycleRevision, intent, ...overrides }, scopes, signal);
  const eventually = async (probe, label) => {
    const deadline = Date.now() + 9000;
    do {
      const result = await probe();
      if (result) return result;
      await wait(150);
    } while (Date.now() < deadline);
    throw new Error('Prototype condition did not arrive: ' + label);
  };
  let child;
  const start = async () => {
    child = spawn(process.execPath, [path.join(runtime, 'openclaw.mjs'), 'gateway', 'run', '--allow-unconfigured'], {
      cwd: world.root, env: { PATH: process.env.PATH, [fixtureEnvironment]: world.manifestPath, HOME: world.root,
        OPENCLAW_CONFIG_PATH: world.manifest.configPath, TMPDIR: world.tempRoot, TMP: world.tempRoot, TEMP: world.tempRoot,
        NODE_OPTIONS: '--import=' + guard.href, COMMAND_CENTER_DISABLE_HOSTED_PLUGIN_CATALOG: '1',
        FICTIONAL_DEFAULT_OVERFLOW: useDefaultOverflow ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log = (log + data).slice(-8000); });
    const deadline = Date.now() + 48000;
    let lastError;
    do {
      try { if ((await rpc('status', 'readiness')).status === 'ready') return; }
      catch (error) { lastError = error; }
      await wait(250);
    } while (Date.now() < deadline && child.exitCode === null);
    throw new Error('Isolated prototype startup failed: ' + lastError?.message + '\n' +
      log.replaceAll(world.root, '[fixture]').replaceAll(world.gatewayCredential, '[credential]'));
  };
  const crash = async () => {
    const exit = once(child, 'exit');
    assert.equal(child.kill('SIGKILL'), true);
    const [, signal] = await exit;
    assert.equal(signal, 'SIGKILL');
    child = undefined;
  };
  try {
    await start();
    const created = await eventually(() => request('sessions.create',
      { agentId: 'main', label: 'Fictional reservation requester' }).catch(error => {
      if (!error.message.includes('unavailable during gateway startup')) throw error;
    }), 'native requester Conversation');
    parent = created.key;
    parentSessionId = created.sessionId ?? created.entry?.sessionId;
    parentLifecycleRevision = created.entry?.lifecycleRevision ?? created.lifecycleRevision ?? null;
    assert.ok(parent && parentSessionId);
    await updateApproval(false);
    const refusal = await rpc('reserve', 'scope-negative', {}, ['operator.read']).then(() => 'accepted',
      error => /failed: ([A-Z_]+)/u.exec(error.message)?.[1]);
    assert.equal(refusal, 'FORBIDDEN');
    const before = await rpc('reserve', 'before-provider');
    const unclaimed = await rpc('reserve', 'reserved-only');
    assert.equal(before.status, 'reserved');
    assert.deepEqual(await rpc('reserve', 'before-provider'), before);
    assert.equal((await rpc('reserve', 'before-provider', { intent: 'different intent' })).status, 'conflict');
    const beforeCall = rpc('dispatch', 'before-provider', { interruption: 'before-provider' }).catch(() => 'interrupted');
    await eventually(async () => (await rpc('status', 'before-provider')).status === 'dispatching', 'durable first dispatch claim');
    assert.equal((await dispatches('before-provider')).length, 0);
    await crash();
    assert.equal(await beforeCall, 'interrupted');
    await start();
    const beforeRetry = await rpc('dispatch', 'before-provider');
    assert.deepEqual(beforeRetry, { status: 'uncertain', callId: before.callId });
    assert.equal((await dispatches('before-provider')).length, 0);
    console.log(JSON.stringify({ scenario: 'death before provider', result: beforeRetry.status, mockDispatches: 0 }));
    assert.deepEqual(await rpc('status', 'reserved-only'), unclaimed);
    const firstDispatch = await rpc('dispatch', 'reserved-only');
    assert.deepEqual(firstDispatch, { status: 'recorded', callId: unclaimed.callId });
    assert.equal((await dispatches('reserved-only')).length, 1);
    console.log(JSON.stringify({ scenario: 'death before claim', result: firstDispatch.status, mockDispatches: 1 }));

    const after = await rpc('reserve', 'after-provider');
    const afterCall = rpc('dispatch', 'after-provider', { interruption: 'after-provider' }).catch(() => 'interrupted');
    await eventually(async () => (await dispatches('after-provider')).length === 1, 'fictional provider saw one dispatch');
    await crash();
    assert.equal(await afterCall, 'interrupted');
    await start();
    const afterRetry = await rpc('dispatch', 'after-provider');
    assert.deepEqual(afterRetry, { status: 'uncertain', callId: after.callId });
    assert.equal((await dispatches('after-provider')).length, 1);
    console.log(JSON.stringify({ scenario: 'death after provider', result: afterRetry.status, mockDispatches: 1 }));

    const concurrent = await rpc('reserve', 'concurrent');
    const replies = await Promise.all([rpc('dispatch', 'concurrent'), rpc('dispatch', 'concurrent')]);
    assert.ok(replies.every(result => result.callId === concurrent.callId));
    assert.ok(replies.some(result => result.status === 'recorded'));
    assert.equal((await dispatches('concurrent')).length, 1);
    assert.equal((await rpc('status', 'concurrent')).status, 'recorded');
    console.log(JSON.stringify({ scenario: 'concurrent requests', responses: replies.map(result => result.status), mockDispatches: 1 }));

    await rpc('reserve', 'revoked');
    const revoked = rpc('dispatch', 'revoked', { interruption: 'revoke-before-provider' }).catch(() => 'refused');
    await eventually(async () => (await rpc('status', 'revoked')).status === 'dispatching', 'durable claim before revocation');
    await updateApproval(true);
    assert.equal(await revoked, 'refused');
    assert.equal((await dispatches('revoked')).length, 0);
    console.log(JSON.stringify({ scenario: 'fictional approval revoked before provider', result: 'refused', mockDispatches: 0 }));
    await updateApproval(false);
    const wrongParent = await rpc('dispatch', 'reserved-only', { parent: 'different fictional requester' }).then(() => 'accepted', () => 'refused');
    assert.equal(wrongParent, 'refused');
    const missing = await rpc('dispatch', 'missing-reservation');
    assert.equal(missing.status, 'missing');
    assert.equal((await dispatches('missing-reservation')).length, 0);
    console.log(JSON.stringify({ scenario: 'wrong parent and absent reservation', wrongParent, absent: missing.status }));

    await rpc('reserve', 'operator-disconnect');
    const connection = new AbortController();
    const disconnected = rpc('dispatch', 'operator-disconnect', { interruption: 'disconnect-before-provider' }, undefined,
      connection.signal).catch(() => 'disconnected');
    await eventually(async () => (await rpc('status', 'operator-disconnect')).status === 'dispatching', 'claim before connection loss');
    connection.abort();
    assert.equal(await disconnected, 'disconnected');
    const disconnectEvidence = path.join(path.dirname(approvalFile), 'fictional-disconnected');
    await eventually(async () => (await readFile(disconnectEvidence, 'utf8').catch(() => '')).includes('operator-disconnect'),
      'server refused the disconnected principal');
    assert.equal((await dispatches('operator-disconnect')).length, 0);
    assert.equal((await rpc('dispatch', 'operator-disconnect')).status, 'uncertain');
    await updateApproval(false);
    console.log(JSON.stringify({ scenario: 'native operator connection loses authority after the claim', result: 'refused', mockDispatches: 0 }));

    await rpc('reserve', 'native-rebind');
    const rebinding = rpc('dispatch', 'native-rebind', { interruption: 'rebind-before-provider' })
      .then(value => ({ value }), error => ({ error: error.message }));
    await eventually(async () => (await rpc('status', 'native-rebind')).status === 'dispatching', 'durable claim before native reset');
    const reset = await eventually(() => request('sessions.reset', { agentId: 'main', key: parent, reason: 'new', expectedSessionId: parentSessionId }).catch(error => {
      if (!error.message.includes('has not completed startup inspection and preparation')) throw error;
    }), 'writable native Conversation reset');
    const replacementId = reset.entry?.sessionId;
    const newLifecycleRevision = reset.entry?.lifecycleRevision;
    assert.equal(reset.key, parent);
    assert.equal(replacementId, parentSessionId);
    assert.ok(newLifecycleRevision && newLifecycleRevision !== parentLifecycleRevision);
    await updateApproval(false, true);
    assert.match((await rebinding).error ?? '', /The native requester Conversation changed/u);
    assert.equal((await dispatches('native-rebind')).length, 0);
    parentLifecycleRevision = newLifecycleRevision;
    await updateApproval(false);
    const rebindingRetry = await rpc('dispatch', 'native-rebind');
    assert.equal(rebindingRetry.status, 'wrong-parent');
    assert.equal((await dispatches('native-rebind')).length, 0);
    console.log(JSON.stringify({ scenario: 'real Conversation reset after the claim', sessionIdRetained: true,
      lifecycleRevisionChanged: true, originalClaim: 'refused', resetRetry: rebindingRetry.status, mockDispatches: 0 }));

    const capacityCase = await rpc('reserve', 'capacity-recorded');
    assert.equal((await rpc('dispatch', 'capacity-recorded')).status, 'recorded');
    let refusedForCapacity = false;
    for (let index = 1; index <= 24; index++) {
      const named = 'fictional-capacity-reservation-' + index;
      const result = await rpc('reserve', named).catch(error => {
        assert.match(error.message, /reached its 20-row limit/u);
        refusedForCapacity = true;
      });
      if (!result) break;
      assert.equal(result.status, 'reserved');
    }
    assert.equal(refusedForCapacity, !useDefaultOverflow);
    const retained = await rpc('status', 'capacity-recorded');
    if (useDefaultOverflow) {
      assert.equal(retained.status, 'missing');
      assert.equal((await rpc('dispatch', 'capacity-recorded')).status, 'missing');
    } else {
      assert.equal(retained.callId, capacityCase.callId);
      assert.equal(retained.status, 'recorded');
    }
    assert.equal((await dispatches('capacity-recorded')).length, 1);
    console.log(JSON.stringify({ scenario: 'bounded store capacity', policy: useDefaultOverflow ? 'default' : 'reject-new',
      refusedForCapacity, originalRecordedCall: retained.status, originalMockDispatches: 1 }));
  } finally {
    if (child) await stopPinnedHost(child);
    await assertRecordedChildTraffic(world);
  }
}, { candidateRoot: controller });
