import test from 'node:test';
import assert from 'node:assert/strict';
import { createTopicService } from '../src/topics/service.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';
import { inspectTopicDiscoverability } from '../src/topics/discoverability.mjs';

function fixture(count = 3) {
  const topics = Array.from({ length: count }, (_, i) => ({
    topicId: 'fiction-' + i, revision: 1, lifecycle: 'active', paraCategory: 'project'
  }));
  const references = topics.map(({ topicId }) => ({
    referenceId: 'ref-' + topicId, sourceSystem: 'openclaw', sourceKind: 'session',
    topicId, externalSourceId: 'agent:main:' + topicId
  }));
  const state = {
    rows: references.map(ref => ({ sessionKey: ref.externalSourceId, entry: { sessionId: 'id-' + ref.topicId } })),
    metadata: {
      listTopics: () => topics,
      getSourceReference: id => references.find(ref => ref.referenceId === id),
      listSourceReferences: id => references.filter(ref => ref.topicId === id),
      getSessionState: ref => ({ isPrimary: true, sessionId: 'id-' + ref.slice(4) })
    },
    storePath: '/fictional/sessions', reads: 0, sync: 0, checks: 0
  };
  const store = state.store = {
    resolveStorePath(unset, scope) {
      assert.equal(unset, undefined);
      assert.deepEqual(scope, { agentId: 'main' });
      return state.storePath;
    },
    async createSessionEntryListReader(scope) {
      assert.deepEqual(scope, { agentId: 'main', storePath: '/fictional/sessions' });
      return async () => {
        state.reads++;
        await state.hook?.();
        return { entries: state.rows, assertCurrent() {
          state.checks++;
          if (state.checks === state.failCheck) throw new Error('Source generation changed');
        } };
      };
    },
    listSessionEntries() { state.sync++; return state.rows; }
  };
  const api = state.api = { runtime: { agent: { session: store } } };
  state.service = createTopicService({ api, metadata: state.metadata, lifecycle: {}, provisioning: {}, folderRecoveryBatch: {} });
  return state;
}

test('one guarded Session read per list and a fresh inventory per page', async () => {
  const f = fixture(40);
  const first = await f.service.listDestinationVerified();
  assert.equal(first.activeGroups.project.length, 40);
  assert.equal(first.recovery.length, 0);
  assert.deepEqual([f.reads, f.sync, f.checks], [1, 0, 2]);
  f.rows = f.rows.slice(1);
  const second = await f.service.listDestinationPageVerified();
  assert.equal(second.activeGroups.project.length, 39);
  assert.equal(second.recovery[0].topicId, 'fiction-0');
  assert.deepEqual([f.reads, f.sync, f.checks], [2, 0, 4]);
});

test('empty destination does not read the store', async () => {
  const f = fixture(0);
  await f.service.listDestinationVerified();
  assert.deepEqual([f.reads, f.sync], [0, 0]);
});

test('explicit recovery keeps its original owner and does not borrow the inventory', async () => {
  const f = fixture();
  await f.service.listDestinationVerified();
  f.rows = [];
  const inspection = await f.service.recoveryInspect({ topicId: 'fiction-0', referenceId: 'ref-fiction-0' });
  assert.equal(inspection.available, false);
  assert.equal(inspection.failure, 'exact-session-missing');
  assert.deepEqual([f.reads, f.sync], [1, 1]);
});

test('a custom owner still receives each inspection', async () => {
  const f = fixture();
  let calls = 0;
  const service = createTopicService({ api: f.api, metadata: f.metadata, lifecycle: {}, provisioning: {}, folderRecoveryBatch: {},
    recovery: { async inspect() { calls++; return { available: true }; } } });
  await service.listDestinationVerified();
  assert.deepEqual([calls, f.reads, f.sync], [3, 0, 0]);
});

for (const [label, arrange] of [
  ['duplicate key', f => { f.rows.push(f.rows[0]); }],
  ['replaced Conversation', f => { f.rows[0].entry.sessionId = 'other'; }],
  ['missing Conversation', f => { f.rows.shift(); }]
]) test('exact Session checks preserve detection of ' + label, async () => {
  const f = fixture();
  arrange(f);
  const result = await f.service.listDestinationVerified();
  assert.deepEqual(result.recovery.map(t => t.topicId), ['fiction-0']);
  assert.equal(result.activeGroups.project.length, 2);
  assert.equal(f.sync, 0);
});

for (const [label, arrange] of [
  ['missing store locator', f => { f.storePath = ''; }],
  ['invalid row identity', f => { f.rows[0].entry.sessionId = ''; }],
  ['malformed inventory', f => { f.rows = null; }],
  ['source invalid before consumption', f => { f.failCheck = 1; }],
  ['source invalid before publication', f => { f.failCheck = 2; }],
  ['changed locator', f => { f.hook = () => { f.storePath = '/fictional/changed'; }; }],
  ['replaced reader', f => { f.hook = () => { f.store.createSessionEntryListReader = async () => {}; }; }],
  ['replaced store', f => { f.hook = () => { f.api.runtime.agent.session = {}; }; }],
  ['worker error', f => { f.hook = () => { throw new Error('Worker failed'); }; }]
]) test('never fall back to an unverified list after ' + label, async () => {
  const f = fixture();
  arrange(f);
  await assert.rejects(f.service.listDestinationVerified(), /inventory|Source generation|Worker failed/);
  assert.equal(f.sync, 0);
});

for (const nativeReader of [true, false]) {
  test('disabled Sessions cannot read the ' + (nativeReader ? 'native snapshot' : 'fallback inventory'), async () => {
    const f = fixture(2);
    if (!nativeReader) delete f.store.createSessionEntryListReader;
    f.api.pluginConfig = { sourceCapabilities: { sessions: false } };
    let acquisitions = 0;
    const create = f.store.createSessionEntryListReader;
    if (create) f.store.createSessionEntryListReader = function (input) {
      acquisitions++;
      return create.call(this, input);
    };
    const topics = createTopicService({ api: f.api, metadata: f.metadata,
      lifecycle: {}, provisioning: {}, folderRecoveryBatch: {} });
    for (const page of [await topics.listDestinationVerified(), await topics.listDestinationPageVerified()]) {
      assert.deepEqual(page.activeGroups.project, []);
      assert.deepEqual(page.recovery.map(t => t.topicId), ['fiction-0', 'fiction-1']);
    }
    assert.deepEqual([acquisitions, f.reads, f.sync], [0, 0, 0]);
  });
}

test('Session permission lost during the inventory read blocks the destination response', async () => {
  const f = fixture();
  f.hook = () => { f.api.pluginConfig = { sourceCapabilities: { sessions: false } }; };
  await assert.rejects(f.service.listDestinationVerified(), error => error.code === 'capability-unavailable');
  assert.deepEqual([f.reads, f.sync], [1, 0]);
});

for (const backend of ['native', 'gateway']) {
  test('the activation can deny ' + backend + ' Session reads independently of plugin settings', async () => {
    const f = fixture(1);
    let requests = 0;
    if (backend === 'gateway') delete f.api.runtime.agent.session;
    f.api.runtime.gateway = { async request() { requests++; return []; } };
    const topics = createTopicService({ api: f.api, metadata: f.metadata, sessionsAvailable: () => false,
      lifecycle: {}, provisioning: {}, folderRecoveryBatch: {} });
    const result = await topics.listDestinationVerified();
    assert.deepEqual([f.reads, f.sync, requests], [0, 0, 0]);
    assert.deepEqual(result.recovery.map(t => t.topicId), ['fiction-0']);
  });
}

test('fallback Session inspection cannot return a destination after activation loss', async () => {
  const f = fixture(1);
  let available = true;
  delete f.api.runtime.agent.session;
  let requests = 0;
  f.api.runtime.gateway = { async request(method) {
    assert.equal(method, 'sessions.list');
    requests++;
    available = false;
    return [{ key: f.rows[0].sessionKey, sessionId: f.rows[0].entry.sessionId }];
  } };
  const topics = createTopicService({ api: f.api, metadata: f.metadata, sessionsAvailable: () => available,
    lifecycle: {}, provisioning: {}, folderRecoveryBatch: {} });
  await assert.rejects(topics.listDestinationPageVerified(), error => error.code === 'capability-unavailable');
  assert.equal(requests, 1);
});

test('a final snapshot check cannot revoke the activation and still return destinations', async () => {
  const f = fixture(1);
  let available = true;
  let checks = 0;
  f.store.createSessionEntryListReader = async () => async () => ({
    entries: f.rows, assertCurrent() { if (++checks === 2) available = false; }
  });
  const topics = createTopicService({ api: f.api, metadata: f.metadata, sessionsAvailable: () => available,
    lifecycle: {}, provisioning: {}, folderRecoveryBatch: {} });
  await assert.rejects(topics.listDestinationVerified(), error => error.code === 'capability-unavailable');
  assert.equal(checks, 2);
});

function startup(count = 3) {
  const f = fixture(count);
  const topics = f.metadata.listTopics();
  f.metadata.getTopic = id => topics.find(t => t.topicId === id);
  const original = f.metadata.getSessionState;
  f.metadata.getSessionState = id => ({
    ...original(id), topicId: id.slice(4), referenceId: id, status: 'open',
    displayName: 'Paper test', updatedAt: '2030-03-01T00:00:00.000Z'
  });
  const sources = createAuthoritativeSourceService({ api: f.api, metadata: f.metadata, capabilities: { sessions: true } });
  const inspect = (signal) => inspectTopicDiscoverability({ metadata: f.metadata, topics: f.service, sources, signal });
  return { f, sources, inspect };
}

test('startup verifies 101 Topics with one inventory per page and one shared primary check', async t => {
  const { f, sources, inspect } = startup(101);
  t.after(() => sources.close());
  const healthy = await inspect();
  assert.equal(healthy.visibleTopics, 101);
  assert.equal(healthy.primaryConversationsVerified, 101);
  assert.deepEqual([f.reads, f.sync], [3, 0]);
  f.rows[100].entry.sendPolicy = 'deny';
  await assert.rejects(inspect(), err => err.code === 'topic-discoverability-unhealthy' &&
    err.summary.primaryConversationsVerified === 100);
  assert.deepEqual([f.reads, f.sync], [6, 0]);
  const list = await sources.sessionsList({ schemaVersion: 1, topicId: 'fiction-100' });
  assert.equal(list.conversations[0].availability, 'inaccessible');
  assert.deepEqual([f.reads, f.sync], [7, 0]);
});

for (const [label, change] of [
  ['activation loss', (_f, sources) => sources.close()],
  ['revocation', f => { f.api.pluginConfig = { sourceCapabilities: { sessions: false } }; }],
  ['reader replacement', f => { f.store.createSessionEntryListReader = async () => {}; }],
  ['stale snapshot', f => { f.failCheck = 4; }]
]) test('startup rejects a primary inventory after ' + label + ' without fallback', async t => {
  const { f, sources, inspect } = startup();
  t.after(() => sources.close());
  f.hook = () => { if (f.reads === 2) change(f, sources); };
  await assert.rejects(inspect(), error => error.code === 'capability-unavailable' || /Source generation changed/.test(error.message));
  assert.deepEqual([f.reads, f.sync], [2, 0]);
});

test('an explicitly disabled source cannot be read by the startup audit', async t => {
  const { f, sources, inspect } = startup();
  t.after(() => sources.close());
  f.api.pluginConfig = { sourceCapabilities: { sessions: false } };
  await assert.rejects(inspect(), error => error.code === 'topic-discoverability-unhealthy' &&
    error.summary.primaryConversationsVerified === 0);
  assert.deepEqual([f.reads, f.sync], [0, 0]);
});

for (const engine of ['synchronous', 'gateway']) {
  test('startup cannot finish a ' + engine + ' fallback after Session access is withdrawn', async t => {
    const f = fixture(1);
    const [topic] = f.metadata.listTopics();
    f.metadata.getTopic = () => topic;
    const original = f.metadata.getSessionState;
    f.metadata.getSessionState = id => ({ ...original(id), status: 'open', updatedAt: '2030-03-01', displayName: 'Paper' });
    delete f.store.createSessionEntryListReader;
    let calls = 0;
    const withdraw = () => {
      if (++calls === 2) f.api.pluginConfig = { sourceCapabilities: { sessions: false } };
    };
    if (engine === 'synchronous') {
      f.store.listSessionEntries = () => { withdraw(); return f.rows; };
    } else {
      delete f.api.runtime.agent.session;
      f.api.runtime.gateway = { async request() {
        withdraw();
        return [{ sessionKey: f.rows[0].sessionKey, sessionId: f.rows[0].entry.sessionId }];
      } };
    }
    const sources = createAuthoritativeSourceService({ api: f.api, metadata: f.metadata, capabilities: { sessions: true } });
    t.after(() => sources.close());
    const topics = createTopicService({ api: f.api, metadata: f.metadata, lifecycle: {}, provisioning: {}, folderRecoveryBatch: {} });
    await assert.rejects(inspectTopicDiscoverability({ metadata: f.metadata, topics, sources }),
      { code: 'capability-unavailable' });
    assert.equal(calls, 2);
  });
}

test('a replaced activation store is never read through the primary audit', async t => {
  const { f, sources } = startup(1);
  t.after(() => sources.close());
  const input = { schemaVersion: 1, topicId: 'fiction-0' };
  await sources.sessionsList(input);
  f.api.runtime.agent.session = { ...f.store };
  await assert.rejects(sources.countStartupPrimaries([input.topicId]), { code: 'capability-unavailable' });
  assert.equal(f.reads, 1);
});

test('interruption after inventory acquisition cannot publish a successful audit', async t => {
  const { f, sources, inspect } = startup();
  t.after(() => sources.close());
  const controller = new AbortController();
  f.hook = () => { if (f.reads === 2) controller.abort(); };
  await assert.rejects(inspect(controller.signal), { name: 'AbortError' });
  assert.deepEqual([f.reads, f.sync], [2, 0]);
});

test('losing an established native reader cannot downgrade to a cached synchronous adapter', async t => {
  const { f, sources } = startup(1);
  t.after(() => sources.close());
  await sources.sessionsList({ schemaVersion: 1, topicId: 'fiction-0' });
  delete f.store.createSessionEntryListReader;
  await assert.rejects(sources.countStartupPrimaries(['fiction-0']), { code: 'capability-unavailable' });
  assert.deepEqual([f.reads, f.sync], [1, 0]);
});

for (const [what, change] of [
  ['archived', f => { f.rows[0].entry.archived = true; }],
  ['duplicate', f => { f.rows.push(f.rows[0]); }],
  ['replaced', f => { f.rows[0].entry.sessionId = 'other'; }],
  ['missing', f => { f.rows.shift(); }]
]) test('the startup primary index never claims a ' + what + ' Session', async t => {
  const { f, sources } = startup(3);
  t.after(() => sources.close());
  change(f);
  const ids = f.metadata.listTopics().map(topic => topic.topicId);
  assert.equal(await sources.countStartupPrimaries(ids), 2);
  assert.deepEqual([f.reads, f.sync], [1, 0]);
});
