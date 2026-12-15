import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createMetadataService } from '../src/plugin-service.mjs';

const sessionKey = 'agent:main:fictional-garden';
const sessionId = 'fictional-original';
const topicId = 'fictional-garden';
const pending = (agentId = 'main', code = 'agent-database-inspection-pending') =>
  Object.assign(new Error('synthetic admission refusal'), {
    name: 'AgentDatabaseAdmissionError', refusal: { agentId, code }
  });

async function fixture(t, { empty = false, writeError } = {}) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'fictional-main-'));
  const metadata = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
  const referenceId = 'fictional-main';
  try {
    metadata.createTopic({ topicId, lifecycle: 'active', paraCategory: 'area' });
    if (!empty) {
      metadata.createSourceReference({ version: 1, referenceId, topicId, sourceKind: 'session',
        sourceSystem: 'openclaw', externalSourceId: sessionKey });
      metadata.setSessionState({ referenceId, sessionId, status: 'open', isPrimary: true, displayName: 'Orchard' });
    }
  } finally { metadata.close(); }

  const probe = { reads: 0, writes: 0, warnings: [], entry: { sessionId, updatedAt: 123, history: ['seedling'] } };
  const session = {
    resolveStorePath: () => path.join(stateDir, 'fictional-store'),
    listSessionEntries: () => assert.fail('Expected the published host reader'),
    createSessionEntryListReader: () => async () => {
      await probe.read?.(++probe.reads);
      return { entries: empty ? [] : [{ sessionKey, entry: probe.entry }], assertCurrent() {} };
    },
    async prepareSessionEntryPatch(request) {
      probe.writes++;
      assert.equal(request.sessionKey, sessionKey);
      assert.equal(request.agentId, 'main');
      request.authority.assertCurrent();
      if (writeError) throw writeError;
      Object.assign(probe.entry, request.prepare(probe.entry, { existingEntry: probe.entry }));
      return probe.entry;
    }
  };
  const service = createMetadataService({
    runtime: { state: { resolveStateDir: () => stateDir }, agent: { session } },
    logger: { warn: message => probe.warnings.push(message) }
  });
  t.after(async () => { await service.stop(); await rm(stateDir, { recursive: true, force: true }); });
  return { probe, service };
}

function controlWaits(t, wait = resume => queueMicrotask(resume)) {
  const native = globalThis.setTimeout;
  let count = 0;
  t.mock.method(globalThis, 'setTimeout', (resume, delay, ...args) => {
    if (delay !== 250) return native(resume, delay, ...args);
    assert.ok(++count <= 120, 'Admission wait limit exceeded');
    wait(resume);
  });
  return () => count;
}

test('delayed admission protects the original Main exactly once and never replays a write', async t => {
  const { probe, service } = await fixture(t);
  const waits = controlWaits(t);
  probe.read = attempt => { if (attempt <= 2) throw pending(); };
  await service.start();
  assert.equal(waits(), 2);
  assert.equal(probe.writes, 1);
  assert.deepEqual(probe.entry, { sessionId, updatedAt: 123, history: ['seedling'],
    lifecycleProtection: { owner: 'command-center', sessionKey, sessionId } });
  assert.equal(service.sourceService.metadata.getSessionState('fictional-main').displayName, 'Orchard');
  assert.ok(service.dashboardService);
});

test('an empty active Topic remains empty after delayed admission', async t => {
  const { probe, service } = await fixture(t, { empty: true });
  const waits = controlWaits(t);
  probe.read = attempt => { if (attempt === 1) throw pending(); };
  await service.start();
  assert.equal(waits(), 1);
  assert.equal(probe.writes, 0);
  assert.deepEqual(service.sourceService.metadata.listSessionStates(), []);
  assert.ok(probe.warnings.some(message => message.includes('Main conversation protection')));
});

test('pending admission during a write refuses startup without repeating the write', async t => {
  const writeError = pending();
  const { probe, service } = await fixture(t, { writeError });
  const waits = controlWaits(t);
  await assert.rejects(service.start(), actual => actual === writeError);
  assert.equal(waits(), 0);
  assert.equal(probe.writes, 1);
  assert.equal(probe.entry.lifecycleProtection, undefined);
  assert.equal(service.sourceService, undefined);
});

test('an ordinary per-Topic protection conflict still warns without repeating the write', async t => {
  const { probe, service } = await fixture(t, { writeError: new Error('conflict') });
  const waits = controlWaits(t);
  await service.start();
  assert.equal(waits(), 0);
  assert.equal(probe.writes, 1);
  assert.equal(probe.entry.lifecycleProtection, undefined);
  assert.ok(probe.warnings.some(message => message.includes('Main conversation protection')));
});

test('permanent denials, unrelated failures and lookalikes are terminal', async t => {
  const { probe, service } = await fixture(t);
  const waits = controlWaits(t);
  for (const error of [pending('main', 'agent-database-access-denied'), pending('other'),
    Object.assign(pending(), { name: 'Error' }), { ...pending() }, new Error('unavailable')]) {
    probe.reads = 0;
    probe.read = () => { throw error; };
    await assert.rejects(service.start(), actual => actual === error);
    assert.equal(probe.reads, 1);
    assert.equal(probe.writes, 0);
    assert.equal(service.sourceService, undefined);
    assert.equal(service.dashboardService, undefined);
  }
  assert.equal(waits(), 0);
});

test('a stalled admission fails closed even when the monotonic clock does not advance', async t => {
  const { probe, service } = await fixture(t);
  const error = pending();
  probe.read = () => { throw error; };
  t.mock.method(performance, 'now', () => 0);
  const waits = controlWaits(t);
  await assert.rejects(service.start(), actual => actual === error);
  assert.equal(waits(), 120);
  assert.equal(probe.reads, 121);
  assert.equal(probe.writes, 0);
  assert.equal(service.sourceService, undefined);
});

test('the elapsed deadline bounds admission even after a delayed timer', async t => {
  const { probe, service } = await fixture(t);
  const error = pending();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const waits = controlWaits(t, resume => { now += 30001; queueMicrotask(resume); });
  probe.read = () => { throw error; };
  await assert.rejects(service.start(), actual => actual === error);
  assert.equal(waits(), 1);
  assert.equal(probe.reads, 1);
  assert.equal(probe.writes, 0);
  assert.equal(service.sourceService, undefined);
});

test('a retry that finishes after the deadline cannot write protection or publish readiness', async t => {
  const { probe, service } = await fixture(t);
  const error = pending();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const waits = controlWaits(t);
  probe.read = attempt => {
    if (attempt === 1) throw error;
    now = 30001;
  };
  await assert.rejects(service.start(), actual => actual === error);
  assert.equal(waits(), 1);
  assert.equal(probe.reads, 2);
  assert.equal(probe.writes, 0);
  assert.equal(service.sourceService, undefined);
});

test('stop during admission prevents a stale start from touching the replacement', async t => {
  const { probe, service } = await fixture(t);
  const paused = Promise.withResolvers();
  controlWaits(t, paused.resolve);
  probe.read = attempt => { if (attempt === 1) throw pending(); };
  const started = service.start();
  const resume = await Promise.race([paused.promise, started]);
  assert.equal(typeof resume, 'function');
  assert.equal(service.sourceService, undefined);
  assert.equal(service.dashboardService, undefined);
  assert.equal(probe.writes, 0);
  await service.stop();
  await service.start();
  const current = service.sourceService;
  const reads = probe.reads;
  assert.ok(current);
  assert.equal(probe.writes, 1);
  resume();
  await assert.rejects(started, error => error.code === 'capability-unavailable');
  assert.equal(service.sourceService, current);
  assert.ok(service.dashboardService);
  assert.equal(probe.reads, reads);
  assert.equal(probe.writes, 1);
});
