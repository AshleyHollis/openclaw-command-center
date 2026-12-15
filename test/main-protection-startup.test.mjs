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

  const probe = { reads: 0, writes: 0, prepares: 0, commits: 0, warnings: [], entry: { sessionId, updatedAt: 123, history: ['seedling'] } };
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
      await probe.admit?.(probe.writes);
      probe.prepares++;
      const patch = request.prepare(probe.entry, { existingEntry: probe.entry });
      if (writeError) throw writeError;
      Object.assign(probe.entry, patch);
      probe.commits++;
      probe.afterCommit?.();
      return probe.entry;
    }
  };
  const service = createMetadataService({
    runtime: { state: { resolveStateDir: () => stateDir }, agent: { session } },
    logger: { warn: message => probe.warnings.push(message) }
  });
  t.after(async () => { await service.stop(); await rm(stateDir, { recursive: true, force: true }); });
  return { probe, service, stateDir };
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

test('readable before writable protects the original open Main with just one preparation and commit', async t => {
  const { probe, service } = await fixture(t);
  const waits = controlWaits(t);
  probe.admit = attempt => { if (attempt <= 2) throw pending(); };
  await service.start();
  assert.equal(waits(), 2);
  assert.deepEqual([probe.writes, probe.prepares, probe.commits], [3, 1, 1]);
  assert.deepEqual(probe.entry, { sessionId, updatedAt: 123, history: ['seedling'],
    lifecycleProtection: { owner: 'command-center', sessionKey, sessionId } });
  assert.ok(service.sourceService && service.dashboardService);
});

test('a pending error after commit cannot replay the patch or publish readiness', async t => {
  const { probe, service } = await fixture(t);
  const waits = controlWaits(t);
  const error = pending();
  probe.afterCommit = () => { throw error; };
  await assert.rejects(service.start(), actual => actual === error);
  assert.deepEqual([waits(), probe.writes, probe.prepares, probe.commits], [0, 1, 1, 1]);
  assert.equal(service.sourceService, undefined);
});

test('a different agent or permanent admission refusal cannot retry preparation', async t => {
  const { probe, service } = await fixture(t);
  const waits = controlWaits(t);
  for (const error of [pending('other'), pending('main', 'agent-database-access-denied')]) {
    probe.admit = () => { throw error; };
    await assert.rejects(service.start(), actual => actual === error);
  }
  assert.deepEqual([waits(), probe.writes, probe.prepares, probe.commits], [0, 2, 0, 0]);
});

test('inventory and pre-prepare refusals share one 30 second startup window', async t => {
  const { probe, service } = await fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const waits = controlWaits(t, resume => { now += 29_800; queueMicrotask(resume); });
  probe.read = attempt => { if (attempt === 1) throw pending(); };
  const error = pending();
  probe.admit = () => { throw error; };
  await assert.rejects(service.start(), actual => actual === error);
  assert.deepEqual([waits(), probe.writes, probe.commits], [1, 1, 0]);
});

test('expired admission at preparation cannot supply a patch', async t => {
  const { probe, service } = await fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const waits = controlWaits(t);
  const error = pending();
  probe.admit = attempt => { if (attempt === 1) throw error; now = 30_001; };
  await assert.rejects(service.start(), actual => actual === error);
  assert.deepEqual([waits(), probe.writes, probe.commits], [1, 2, 0]);
});

test('a stopped activation cannot retry a pending Main write', async t => {
  const { probe, service } = await fixture(t);
  const pause = Promise.withResolvers();
  controlWaits(t, pause.resolve);
  probe.admit = () => { throw pending(); };
  const start = service.start();
  const resume = await Promise.race([pause.promise, start]);
  await service.stop();
  resume();
  await assert.rejects(start, error => error.code === 'capability-unavailable');
  assert.deepEqual([probe.writes, probe.prepares, probe.commits], [1, 0, 0]);
  assert.equal(service.sourceService, undefined);
});

test('a changed Topic revision prevents a second SDK call', async t => {
  const { probe, service, stateDir } = await fixture(t);
  const waits = controlWaits(t, resume => {
    const peer = openCommandCenterMetadataService({ stateDir, capabilities: { sessions: true } });
    try {
      peer.setTopicName({ topicId, name: 'Renamed orchard', expectedRevision: peer.getTopic(topicId).revision });
    } finally { peer.close(); }
    queueMicrotask(resume);
  });
  probe.admit = attempt => { if (attempt === 1) throw pending(); };
  await service.start();
  assert.deepEqual([waits(), probe.writes, probe.prepares, probe.commits], [1, 1, 0, 0]);
  assert.ok(probe.warnings.some(message => message.includes('Main conversation protection')));
  assert.equal(service.sourceService.metadata.getTopicName(topicId), 'Renamed orchard');
});

for (const change of [{ sessionId: 'other' }, { archivedAt: 123 }, { sendPolicy: 'deny' },
  { lifecycleProtection: { owner: 'other', sessionKey, sessionId } }]) {
  test('fresh preparation rejects changed ' + Object.keys(change)[0] + ' without writing', async t => {
    const { probe, service } = await fixture(t);
    const waits = controlWaits(t, resume => { Object.assign(probe.entry, change); queueMicrotask(resume); });
    probe.admit = attempt => { if (attempt === 1) throw pending(); };
    await service.start();
    assert.deepEqual([waits(), probe.writes, probe.commits], [1, 2, 0]);
    assert.ok(probe.warnings.some(message => message.includes('Main conversation protection')));
    assert.deepEqual(probe.entry, { sessionId, updatedAt: 123, history: ['seedling'], ...change });
  });
}

test('pending admission during a write refuses startup without repeating the write', async t => {
  const writeError = pending();
  const { probe, service } = await fixture(t, { writeError });
  const waits = controlWaits(t);
  await assert.rejects(service.start(), actual => actual === writeError);
  assert.deepEqual([probe.prepares, probe.commits], [1, 0]);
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
