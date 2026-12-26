import { readFile } from 'node:fs/promises';
import { launchPinnedChromium } from '../src/browser-setup.mjs';
import { createTopicsShellDataHttpHandler } from '../src/topics/http.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { invokeBridgeMethod } from '../src/bridge/register.mjs';
import { createTopicService } from '../src/topics/service.mjs';
import { readTopicDirectory } from '../src/native-ui/topic-source-availability.mjs';
import { readTopicPages } from '../src/native-ui/topic-source-navigation.mjs';

const method = 'command-center.v1.topics.list';
const rows = page => Object.values(page.activeGroups).flat();

function fixture(count) {
  const inventory = Array.from({ length: count }, (_, i) => ({
    topicId: 'fiction-' + i, paraCategory: 'project', lifecycle: 'active', revision: 1,
    privateField: 'not-for-display'
  }));
  const topics = createTopicService({
    metadata: { listTopics: () => inventory, listSourceReferences: () => [] },
    provisioning: {}, lifecycle: {}, recovery: {}, folderRecoveryBatch: {}
  });
  const calls = [];
  const host = {
    connection: { connected: true, canRead: true, canWrite: false, assistantAgentId: 'fictional' },
    async request(name, params) {
      assert.equal(name, method);
      calls.push(params);
      const result = await invokeBridgeMethod({ topics }, name, params);
      return { result };
    }
  };
  return { topics, host, calls, inventory };
}

test('native directory reads bounded verified pages through the real bridge, including the last Topic', async () => {
  for (const count of [0, 100, 101, 200, 201]) {
    const { host, inventory, calls } = fixture(count);
    const [reply] = await readTopicDirectory(host, { current: () => true, initial: true });
    const result = reply.result ?? reply;
    assert.deepEqual(rows(result).map(row => row.topicId), inventory.map(row => row.topicId));
    assert.equal(JSON.stringify(result).includes('not-for-display'), false);
    assert.deepEqual(calls, Array.from({ length: Math.max(1, Math.ceil(count / 100)) }, (_, i) =>
      ({ schemaVersion: 1, limit: 100, offset: i * 100 })));
  }
});

test('the cursor covers mixed categories, archive and exceptions, not 100 per category', async () => {
  const { inventory, host, topics } = fixture(104);
  inventory[99].paraCategory = 'area';
  inventory[100].paraCategory = 'resource';
  inventory[101].paraCategory = 'archive';
  inventory[102].lifecycle = 'provisioning';
  inventory[103].lifecycle = 'retired';
  const result = await readTopicPages(host);
  assert.equal(rows(result).length, 101);
  assert.equal(result.activeGroups.resource[0].topicId, 'fiction-100');
  for (const [key, id] of [['archived', 101], ['provisioning', 102], ['retired', 103]]) {
    assert.equal(result[key][0].topicId, 'fiction-' + id);
  }
  const legacy = await invokeBridgeMethod({ topics }, method, { schemaVersion: 1 });
  assert.equal('nextCursor' in legacy, false);
  for (const params of [{ offset: -1 }, { offset: 0.5 }, { offset: '0' }, { offset: 2 ** 53 },
    { limit: 101 }, { limit: 0 }, { extra: 1 }]) {
    await assert.rejects(invokeBridgeMethod({ topics }, method, { schemaVersion: 1, ...params }));
  }
});

test('never publish a partial directory if permission, generation or the next cursor changes', async () => {
  for (const failure of ['denied', 'agent', 'generation', 'repeat', 'unavailable']) {
    const { host, calls } = fixture(201);
    let active = true;
    const request = host.request;
    host.request = async (...args) => {
      const page = await request(...args);
      if (calls.length === 2) {
        if (failure === 'denied') host.connection.canRead = false;
        if (failure === 'agent') host.connection.assistantAgentId = 'other';
        if (failure === 'generation') active = false;
        if (failure === 'repeat') page.result.nextCursor = '100';
        if (failure === 'unavailable') throw new Error('unavailable');
      }
      return page;
    };
    await assert.rejects(readTopicPages(host, () => active), /changed|unavailable/u);
    assert.equal(calls.length, 2);
  }
});

test('the authenticated shell data route and bridge return the same second page', async () => {
  const { topics } = fixture(101);
  const request = createTopicsShellDataHttpHandler({ topics });
  const response = { setHeader() {}, end(value) { this.value = JSON.parse(value); } };
  await request({ method: 'GET', headers: {}, url: '/topics?view=destination&limit=100&cursor=100' }, response);
  assert.equal(response.statusCode, 200);
  const last = await invokeBridgeMethod({ topics }, method, { schemaVersion: 1, offset: 100, limit: 100 });
  assert.deepEqual(rows(response.value.result).map(row => row.topicId), rows(last).map(row => row.topicId));
  assert.equal(rows(response.value.result)[0].topicId, 'fiction-100');
  assert.equal(response.value.result.nextCursor, null);
});

test('the browser directory and search selector include Topic 101 through the authenticated bridge', async () => {
  const { host, calls, inventory } = fixture(101);
  const browser = await launchPinnedChromium();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6_000);
    await page.route('**/*', route => route.abort());
    await page.setContent(await readFile(new URL('../src/ui/index.html', import.meta.url), 'utf8'));
    await page.exposeFunction('fictionalTopicPage', (name, params) => host.request(name, params));
    await page.evaluate(() => {
      const reply = payload => window.postMessage({ type: 'openclaw:capability-bridge-receive', protocolVersion: 1, payload }, '*');
      window.addEventListener('message', async ({ data }) => {
        if (data?.type !== 'openclaw:capability-bridge-send') return;
        const { type, method, params, requestId } = data.payload;
        if (type === 'openclaw:capability-bridge-hello') return reply({
          type: 'openclaw:capability-bridge-ready',
          methods: ['command-center.v1.sources.status', 'command-center.v1.topics.list', 'command-center.v1.topics.get',
            'command-center.v1.sessions.browse', 'command-center.v1.sessions.history', 'command-center.v1.sessions.navigate',
            'command-center.v1.notes.browse', 'command-center.v1.search.query', 'command-center.v1.notes.read',
            'ui.session.navigateResolved', 'ui.http.get', 'ui.http.post']
        });
        if (type !== 'openclaw:capability-bridge-request') return;
        const result = method === 'command-center.v1.sources.status'
          ? { result: { schemaVersion: 1, mode: 'ready', unavailableCapabilities: [] } }
          : await window.fictionalTopicPage(method, params);
        reply({ type: 'openclaw:capability-bridge-response', requestId, result });
      });
    });
    await page.addScriptTag({ content: await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8') });
    await page.locator('.topic-row[data-topic-id="fiction-100"]').waitFor();
    assert.equal(await page.locator('.topic-row').count(), 101);
    assert.deepEqual(await page.locator('#topic-search-topic-id').selectOption('fiction-100'), ['fiction-100']);
    assert.deepEqual(calls.map(request => request.offset), [0, 100]);

    const request = host.request;
    host.request = async (...args) => {
      const reply = await request(...args);
      if (calls.length === 3) inventory.shift();
      return reply;
    };
    await page.evaluate(() => window.CommandCenterTopics.loadTopics());
    assert.match(await page.locator('#topic-status').textContent(), /directory changed/u);
    assert.equal(await page.locator('.topic-row').count(), 101);
    assert.equal(await page.locator('#topic-search-topic-id').inputValue(), 'fiction-100');
    assert.deepEqual(calls.map(args => args.offset), [0, 100, 0, 100]);
  } finally { await browser.close(); }
});

test('page walks reject revisions, shifts, omissions and overlaps, including changes to earlier rows', async () => {
  for (const drift of ['insert', 'delete', 'revision', 'duplicate', 'short', 'no revision']) {
    const { host, calls, inventory } = fixture(201);
    const request = host.request;
    host.request = async (...args) => {
      const reply = await request(...args);
      if (calls.length === 1) {
        if (drift === 'insert') inventory.unshift({ ...inventory[0], topicId: 'new-topic' });
        if (drift === 'delete') inventory.shift();
        if (drift === 'revision') inventory[0].revision++;
      }
      if (calls.length === 2) {
        if (drift === 'duplicate') reply.result.activeGroups.project[0].topicId = 'fiction-0';
        if (drift === 'short') reply.result.activeGroups.project.pop();
        if (drift === 'no revision') delete reply.result.directoryRevision;
      }
      return reply;
    };
    await assert.rejects(readTopicPages(host), /changed/u);
    assert.equal(calls.length, 2);
  }
});

test('retirement does not hide the same Topic in source recovery', async () => {
  const { host, inventory, topics } = fixture(100);
  inventory[99].lifecycle = 'retired';
  topics.metadata.getSourceReference = () => ({ observedRevision: 1 });
  topics.metadata.listSourceRecovery = topicId => topicId !== 'fiction-99' ? [] : [{
    recoveryId: 'demo', referenceId: 'demo', state: 'required', sourceKind: 'session', topicId
  }];
  const directory = await readTopicPages(host);
  assert.deepEqual(directory.retired.map(row => row.topicId), ['fiction-99']);
  assert.deepEqual(directory.recovery.map(row => row.topicId), ['fiction-99']);
});

test('one read deadline covers every request, including a stalled continuation', async () => {
  const { host, calls } = fixture(201);
  const request = host.request;
  host.request = async (...args) => {
    const reply = await request(...args);
    if (calls.length === 2) return new Promise(() => {});
    return reply;
  };
  await assert.rejects(readTopicPages(host, () => true, performance.now() - 1), /unavailable/u);
  assert.equal(calls.length, 0);
  await assert.rejects(readTopicPages(host, () => true, performance.now() + 500), /unavailable/u);
  assert.equal(calls.length, 2);
});
