import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

// Exercise the production native page. Only its external host boundary is
// fictional; operating mode and Topic responses are independently delayed.
async function fixture(run, startup) {
  const server = createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html lang="en"><title>Fictional operating mode</title><main></main></html>'); return; }
    if (!/^\/(?:native-ui\/[a-z-]+|sources\/errors|release-scope)\.mjs$/u.test(req.url)) { res.writeHead(404); res.end(); return; }
    try { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(new URL(`../src${req.url}`, import.meta.url))); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage(); page.setDefaultTimeout(3000);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    if (startup) {
      await page.clock.install({ time: new Date('2026-12-12T00:00:00Z') });
      await page.clock.pauseAt(new Date('2026-12-12T00:00:01Z'));
    }
    await page.evaluate(async startup => {
      const { mountTopics } = await import('/native-ui/entry.mjs');
      const lifetime = new AbortController(); const listeners = new Set();
      window.mode = 'recovery-only'; window.calls = []; window.delayed = false;
      window.destination = { activeGroups: { project: [], area: [], resource: [] }, recovery: [] };
      if (startup && !startup.sidebar) {
        window.mode = 'ready';
        window.destination.activeGroups.project.push({ topicId: 'garden', name: 'Garden', usable: true });
      }
      const host = {
        signal: lifetime.signal, connection: { connected: true, canRead: true, canWrite: true },
        redact: text => text, sessions: { open() { throw new Error('Unexpected Chat navigation'); } },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async request(method) {
          window.calls.push(method);
          if (startup?.delayRetry && window.calls.length === 4) {
            await new Promise(resolve => { window.resumeRetry = resolve; });
          }
          if (startup && window.calls.length <= startup.rounds * (startup.sidebar ? 1 : 2)) {
            const code = method.endsWith('topics.list') ? startup.topics : startup.sources;
            if (code) throw Object.assign(new Error('Fictional refusal'), { code, gatewayCode: code });
          }
          if (method.endsWith('sources.status')) {
            const value = { mode: window.mode, schemaVersion: 1, unavailableCapabilities: [] };
            if (window.delayed) { window.delayed = false; await new Promise(resolve => { window.releaseStatus = resolve; }); }
            return { result: value };
          }
          if (method.endsWith('topics.list')) return { result: structuredClone(window.destination) };
          throw new Error(`Unexpected host call: ${method}`);
        }
      };
      const context = { host, signal: lifetime.signal, presented: true };
      const root = document.querySelector('main');
      const view = startup?.sidebar
        ? (await import('/native-ui/topic-sidebar.mjs')).mountTopicSidebar(root, { ...context, props: { sessions: [] }, mountDefault() {} })
        : mountTopics(root, context);
      window.connection = patch => { Object.assign(host.connection, patch); for (const listener of listeners) listener(); };
      window.dispose = () => { view.dispose(); lifetime.abort(); };
      window.hide = () => view.update({ presented: false });
    }, startup);
    await run(page);
  } finally {
    await browser?.close();
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  }
}

test('native Topics distinguishes recovery-only, degraded and genuinely empty ready state', () => fixture(async page => {
  await page.getByRole('status').filter({ hasText: 'Recovery-only' }).waitFor();
  assert.equal(await page.getByText('No active Topics.', { exact: true }).count(), 0);
  assert.equal(await page.locator('form').count(), 0);
  for (const [mode, expected] of [['degraded', 'Degraded'], ['ready', 'No active Topics.']]) {
    await page.evaluate(value => { window.mode = value; }, mode);
    await page.getByRole('button', { name: 'Refresh Topics' }).click();
    await page.getByRole('status').filter({ hasText: expected }).waitFor();
  }
  await page.evaluate(() => { window.mode = 'unrecognized'; });
  await page.getByRole('button', { name: 'Refresh Topics' }).click();
  await page.getByRole('status').filter({ hasText: 'operating mode is unavailable' }).waitFor();
  assert.equal(await page.getByText('No active Topics.', { exact: true }).count(), 0);
}));

test('late operating status cannot replace a newer refresh or disclose Topics after access loss', () => fixture(async page => {
  await page.getByRole('status').filter({ hasText: 'Recovery-only' }).waitFor();
  await page.evaluate(() => { window.mode = 'ready'; window.delayed = true; });
  await page.getByRole('button', { name: 'Refresh Topics' }).click();
  await page.waitForFunction(() => typeof window.releaseStatus === 'function');
  await page.evaluate(() => { window.mode = 'recovery-only'; });
  await page.getByRole('button', { name: 'Refresh Topics' }).click();
  await page.getByRole('status').filter({ hasText: 'Recovery-only' }).waitFor();
  await page.evaluate(async () => { window.releaseStatus(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  assert.match(await page.getByRole('status').textContent(), /Recovery-only/u);
  await page.evaluate(() => { window.mode = 'ready'; window.delayed = true; delete window.releaseStatus; });
  await page.getByRole('button', { name: 'Refresh Topics' }).click();
  await page.waitForFunction(() => typeof window.releaseStatus === 'function');
  await page.evaluate(async () => { window.connection({ canRead: false }); window.releaseStatus(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  await page.getByText('Connect with read access to view Topics.', { exact: true }).waitFor();
  assert.equal(await page.getByText('No active Topics.', { exact: true }).count(), 0);
}));

test('Topics needing Source Recovery remain visible without writable or rebound destinations', () => fixture(async page => {
  await page.getByRole('status').filter({ hasText: 'Recovery-only' }).waitFor();
  await page.evaluate(() => {
    window.mode = 'ready';
    window.destination.recovery = [{ topicId: 'fictional-recovery-topic', name: 'Fictional source unavailable', usable: false }];
  });
  await page.getByRole('button', { name: 'Refresh Topics' }).click();
  await page.getByRole('heading', { name: 'Source Recovery', exact: true }).waitFor();
  await page.getByText('Fictional source unavailable — Source Recovery required.', { exact: true }).waitFor();
  assert.equal(await page.getByText('No active Topics.', { exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: /Open .* in Chat|Create|Relink/u }).count(), 0);
  assert.equal(await page.locator('form').count(), 0);
}));

const pending = { rounds: 1, topics: 'source-not-ready', sources: 'source-not-ready' };
const reads = ['command-center.v1.topics.list', 'command-center.v1.sources.status'];

test('initial Topics startup refusal recovers the same page without a click or mutation', () => fixture(async page => {
  assert.deepEqual(await page.evaluate(() => window.calls), reads);
  assert.match(await page.getByRole('status').textContent(), /starting/i);
  await page.clock.runFor(1_000);
  assert.equal(await page.getByRole('button', { name: 'View Notes for Garden' }).isVisible(), true);
  assert.deepEqual(await page.evaluate(() => window.calls), [...reads, ...reads]);
}, pending));

test('permission refusal wins over a simultaneous pending source and cannot be retried', () => fixture(async page => {
  await page.clock.runFor(60_000);
  assert.equal(await page.getByRole('status').textContent(), 'Fictional refusal');
  assert.deepEqual(await page.evaluate(() => window.calls), reads);
}, { ...pending, sources: 'unauthenticated' }));

test('the sidebar retries its initial read only and leaves the outside draft and focus intact', () => fixture(async page => {
  await page.evaluate(() => {
    const draft = document.createElement('textarea');
    document.body.append(draft);
    draft.value = 'Fictional draft';
    draft.focus();
  });
  await page.clock.runFor(2_000);
  assert.deepEqual(await page.evaluate(() => window.calls), [reads[0], reads[0]]);
  assert.equal(await page.evaluate(() => document.activeElement.value), 'Fictional draft');
  assert.equal(await page.getByText('Fictional refusal').count(), 0);
}, { ...pending, sidebar: true }));

for (const action of ['hide', 'dispose', 'revoke', 'refresh']) {
  test('pending Topics retry cannot outlive ' + action, () => fixture(async page => {
    await page.evaluate(action => {
      if (action === 'revoke') window.connection({ canRead: false });
      else if (action === 'refresh') document.querySelector('button').click();
      else window[action]();
    }, action);
    await page.clock.runFor(60_000);
    assert.deepEqual(await page.evaluate(() => window.calls), action === 'refresh' ? [...reads, ...reads] : reads);
    assert.equal(await page.getByRole('button', { name: 'View Notes for Garden' }).isVisible(), action === 'refresh');
  }, { ...pending, topics: null }));
}

for (const changed of [{ canWrite: false }, { assistantAgentId: 'other' }]) {
  test('initial retry rejects a changed ' + Object.keys(changed)[0], () => fixture(async page => {
    await page.evaluate(value => window.connection(value), changed);
    await page.clock.runFor(2_000);
    assert.deepEqual(await page.evaluate(() => window.calls), reads);
    assert.match(await page.getByRole('status').textContent(), /access changed/);
  }, pending));
}

test('late retry response cannot commit after the startup deadline', () => fixture(async page => {
  await page.clock.runFor(1_000);
  await page.clock.runFor(30_000);
  await page.evaluate(() => window.resumeRetry());
  assert.equal(await page.getByRole('button', { name: 'View Notes for Garden' }).isVisible(), false);
  assert.match(await page.getByRole('status').textContent(), /Refresh Topics/);
}, { ...pending, delayRetry: true }));

test('permanent startup refusal stops automatically and leaves Refresh Topics available', () => fixture(async page => {
  await page.clock.runFor(60_000);
  const calls = await page.evaluate(() => window.calls.length);
  assert.ok(calls > 2 && calls <= 40);
  assert.match(await page.getByRole('status').textContent(), /Refresh Topics/);
  assert.equal(await page.getByRole('button', { name: 'Refresh Topics' }).isEnabled(), true);
  await page.clock.runFor(60_000);
  assert.equal(await page.evaluate(() => window.calls.length), calls);
}, { ...pending, rounds: 100 }));
