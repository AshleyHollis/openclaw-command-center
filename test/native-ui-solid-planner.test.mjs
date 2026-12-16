import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { build, distRoot } from '../src/build.mjs';

test('sealed Solid workspace views preserve exact Activity, Intake, history and Topic directory interactions', async () => {
  const receipt = await build();
  const files = new Set(receipt.files.map(file => file.path));
  const server = createServer(async (request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end('<!doctype html><html lang="en"><title>Fictional native host</title><main></main></html>');
      return;
    }
    const file = request.url.slice(1);
    if (!files.has(file) || !file.endsWith('.mjs')) {
      response.writeHead(404).end();
      return;
    }
    try {
      const content = await readFile(path.join(distRoot, file));
      response.setHeader('content-type', 'text/javascript; charset=utf-8');
      response.end(content);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().url().startsWith(`${origin}/`) ? route.continue() : route.abort());
    await page.goto(origin);
    const finish = await page.evaluate(async () => {
      const { default: plugin } = await import('/native-ui/entry.mjs');
      const root = document.querySelector('main');
      const lifetime = new AbortController();
      const pages = new Map();
      const subscribers = new Set();
      const deferred = Promise.withResolvers();
      const messages = [];
      let requestCount = 0;
      const host = {
        signal: lifetime.signal,
        connection: { connected: true, canRead: true, canWrite: false },
        redact(message) { messages.push(message); return message; },
        subscribe(subscriber) { subscribers.add(subscriber); return () => subscribers.delete(subscriber); },
        ui: {
          registerPage(page) { pages.set(page.id, page); return () => pages.delete(page.id); },
          registerNavigation() { return () => {}; }
        },
        async request(method) {
          if (method !== 'command-center.v1.dashboard.get') throw new Error(`Unexpected request: ${method}`);
          if (++requestCount === 1) return deferred.promise;
          return { result: { attention: [], inProgress: [], topics: [] } };
        }
      };
      const deactivate = plugin.activate(host);
      const coldModules = performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname)
        .filter(pathname => pathname.startsWith('/native-ui/') && pathname.endsWith('.mjs'));
      const heading = () => {
        const existing = root.querySelector('h1');
        if (existing) return Promise.resolve(existing);
        return new Promise(resolve => {
          const observer = new MutationObserver(() => {
            const found = root.querySelector('h1');
            if (found) { observer.disconnect(); resolve(found); }
          });
          observer.observe(root, { childList: true, subtree: true });
        });
      };
      const mount = pages.get('planner').mount;
      const firstScope = new AbortController();
      const first = mount(root, { host, signal: firstScope.signal, props: {}, presented: true });
      const firstHeading = await heading();
      firstScope.abort();
      first.dispose();
      const cleared = root.childElementCount === 0;
      const secondScope = new AbortController();
      const second = mount(root, { host, signal: secondScope.signal, props: {}, presented: true });
      const secondHeading = await heading();
      second.update({ host, signal: secondScope.signal, props: { topicId: 'fictional-topic' }, presented: true });
      deferred.reject(new Error('Late retired Planner reply'));
      await new Promise(resolve => setTimeout(resolve, 0));
      second.focus();
      const result = {
        firstTitle: firstHeading?.textContent,
        secondTitle: secondHeading?.textContent,
        cleared,
        distinctMounts: firstHeading !== secondHeading,
        stableHeadingOnUpdate: root.querySelector('h1') === secondHeading && root.querySelectorAll('h1').length === 1,
        lateReplyDiscarded: !messages.includes('Late retired Planner reply'),
        focus: document.activeElement.textContent,
        requestCount
      };
      second.dispose();
      const navigation = [];
      const topicReplies = [];
      const coverageReplies = [];
      const tick = () => new Promise(resolve => setTimeout(resolve, 0));
      host.navigation = { openPage: target => navigation.push(target) };
      host.request = async (method, params) => {
        if (method === 'command-center.v1.topics.get' && params.topicId === 'fictional-topic') {
          const pending = Promise.withResolvers();
          topicReplies.push(pending);
          return pending.promise;
        }
        if (method === 'command-center.v1.open-loops.list') return { loops: [], offset: 0 };
        if (method === 'command-center.v1.open-loops.get') {
          const pending = Promise.withResolvers();
          coverageReplies.push({ loopId: params.loopId, pending });
          return pending.promise;
        }
        if (method === 'command-center.v1.dashboard.get') {
          return { attention: [], inProgress: [], topics: [], intakeCoverage: [{
            sourceKind: 'email', status: 'partial', discovery: { scope: 'bounded', scannedCount: 2, remainingCount: 1, failedReadCount: 1 },
            sourceCounts: { observed: 2, accounted: 1 }, recentSources: [{ checkpoint: 'fictional-checkpoint', outcomes: [
              { summary: 'Fictional bill', status: 'applied', target: { kind: 'open-loop', loopId: 'fictional-loop' } },
              { summary: 'Fictional retained Note', status: 'retained', target: { kind: 'topic-note', topicId: 'fictional-topic',
                sourceReferenceId: 'fictional-note', sourcePath: 'Overview.md', sourceVersion: 'fictional-version' } }
            ] }]
          }], activity: { records: [
            { activityId: 'fictional-activity', operationKind: 'Fictional plan update', outcome: 'recorded', topicId: 'fictional-topic', sourceReferenceId: 'fictional-source',
              navigation: { kind: 'source', verified: true, topicId: 'fictional-topic', referenceId: 'fictional-source' } },
            { operationKind: 'Unmatched source', topicId: 'fictional-topic', sourceReferenceId: 'other-source',
              navigation: { kind: 'source', verified: true, topicId: 'fictional-topic', referenceId: 'fictional-source' } }
          ] } };
        }
        throw new Error('Unexpected Dashboard request: ' + method);
      };
      const dashboardScope = new AbortController();
      const dashboard = pages.get('attention').mount(root, { host, signal: dashboardScope.signal, props: {}, presented: true });
      await heading();
      await tick();
      const activity = root.querySelector('[data-dashboard-section=activity]');
      const [action] = activity.querySelectorAll('button');
      const oneExactAction = activity.querySelectorAll('button').length === 1 && action.textContent.trim() === 'Open Topic';
      action.click();
      const disabledWhilePending = action.disabled;
      topicReplies[0].resolve({ topic: { topicId: 'fictional-topic' } });
      await tick();
      const refreshDashboard = [...root.querySelectorAll('button')].find(button => button.textContent === 'Refresh Dashboard');
      action.focus();
      refreshDashboard.click();
      await tick();
      const refreshedAction = root.querySelector('[data-focus-identity="activity:fictional-activity"]');
      const exactFocusRestored = document.activeElement === refreshedAction && refreshedAction !== action;
      refreshedAction.click();
      refreshDashboard.click();
      await tick();
      topicReplies[1].resolve({ topic: { topicId: 'fictional-topic' } });
      await tick();
      const coverage = root.querySelector('[data-dashboard-section=coverage]');
      const partialCoverageShown = coverage.textContent.includes('2 scanned · 1 remaining · 1 failed reads') &&
        coverage.textContent.includes('1 of 2 admitted sources accounted for');
      const recent = coverage.querySelector('.cc-coverage-card details');
      const reviewAction = recent.querySelector('button');
      recent.open = true;
      reviewAction.click();
      coverageReplies[0].pending.resolve({ loop: { loopId: 'fictional-loop' } });
      await tick();
      const exactEvidenceOpened = recent.querySelector('[data-intake-outcome-evidence]')?.open === true;
      reviewAction.focus();
      refreshDashboard.click();
      await tick();
      const newCoverage = root.querySelector('[data-dashboard-section=coverage]');
      const restoredReview = newCoverage.querySelector('.cc-coverage-card details button');
      const coverageFocusRestored = document.activeElement === restoredReview && restoredReview !== reviewAction;
      restoredReview.click();
      coverageReplies[1].pending.resolve({ loop: { loopId: 'different-fictional-loop' } });
      await tick();
      const wrongEvidenceHidden = !newCoverage.querySelector('[data-intake-outcome-evidence]');
      [...newCoverage.querySelectorAll('button')].find(button => button.textContent.trim() === 'Open retained Note').click();
      const dashboardResult = {
        title: root.querySelector('h1').textContent,
        activityReplaced: !activity.isConnected && root.querySelectorAll('[data-dashboard-section=activity]').length === 1,
        oneExactAction,
        exactFocusRestored,
        disabledWhilePending,
        partialCoverageShown, exactEvidenceOpened, coverageFocusRestored, wrongEvidenceHidden,
        readLoops: coverageReplies.map(({ loopId }) => loopId), navigation
      };
      dashboardScope.abort();
      dashboard.dispose();
      deactivate();
      return { ...result, coldModules, dashboard: dashboardResult, subscribers: subscribers.size, mountedChildren: root.childElementCount, registeredPages: pages.size };
    });
    const browserModules = await page.evaluate(() => performance.getEntriesByType('resource')
      .map(entry => new URL(entry.name).pathname).filter(pathname => pathname.startsWith('/native-ui/') && pathname.endsWith('.mjs')));
    assert.deepEqual(browserModules, ['/native-ui/entry.mjs', '/native-ui/planning.mjs'], 'native planning loads a single sealed bundle on first use');
    assert.deepEqual(finish, {
      firstTitle: 'Planner',
      secondTitle: 'Planner',
      cleared: true,
      distinctMounts: true,
      stableHeadingOnUpdate: true,
      lateReplyDiscarded: true,
      focus: 'Refresh Planner',
      requestCount: 3,
      coldModules: ['/native-ui/entry.mjs'],
      dashboard: {
        title: 'Command Center',
        activityReplaced: true,
        oneExactAction: true,
        exactFocusRestored: true,
        disabledWhilePending: true,
        partialCoverageShown: true,
        exactEvidenceOpened: true,
        coverageFocusRestored: true,
        wrongEvidenceHidden: true,
        readLoops: ['fictional-loop', 'fictional-loop'],
        navigation: [
          { id: 'topic', params: { topicId: 'fictional-topic' } },
          { id: 'topic', params: { topicId: 'fictional-topic', sourceReferenceId: 'fictional-note', sourcePath: 'Overview.md', evidenceSourceVersion: 'fictional-version' } }
        ]
      },
      subscribers: 0,
      mountedChildren: 0,
      registeredPages: 0
    });
    const requestedApp = Promise.withResolvers();
    const releaseApp = Promise.withResolvers();
    await page.route('**/native-ui/cooking-topic-page.mjs', async route => {
      requestedApp.resolve();
      await releaseApp.promise;
      await route.continue();
    });
    try {
      await page.evaluate(async () => {
        const { default: plugin } = await import('/native-ui/entry.mjs');
        const root = document.querySelector('main');
        const signal = new AbortController().signal;
        const pages = new Map();
        window.launchedTopics = [];
        const host = {
          signal, connection: { connected: true, canRead: true, canWrite: false },
          subscribe: () => () => {}, redact: message => message,
          ui: { registerPage(page) { pages.set(page.id, page); return () => pages.delete(page.id); }, registerNavigation: () => () => {} },
          async request(method, { topicId }) {
            if (method !== 'command-center.v1.topics.get') return {};
            window.launchedTopics.push(topicId);
            return { result: { topic: { topicId, name: 'Fictional current Topic', lifecycle: 'active', revision: 0 } } };
          }
        };
        const deactivate = plugin.activate(host);
        const context = topicId => ({ host, signal, props: { topicId }, presented: true });
        const mount = pages.get('cooking').mount;
        const old = mount(root, context('retired-topic'));
        window.switchCooking = () => {
          old.dispose();
          const view = mount(root, context('intermediate-topic'));
          view.update(context('current-topic'));
          window.disposeCooking = () => { view.dispose(); deactivate(); };
        };
      });
      await requestedApp.promise;
      await page.getByRole('status').getByText('Opening Cooking and Pantry…', { exact: true }).waitFor();
      await page.evaluate(() => window.switchCooking());
      releaseApp.resolve();
      await page.getByRole('heading', { name: 'Cooking and Pantry · Fictional current Topic', exact: true }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.launchedTopics), ['current-topic']);
      await page.evaluate(() => window.disposeCooking());
    } finally { releaseApp.resolve(); }
    const historyRequests = await page.evaluate(async () => {
      const { default: plugin } = await import('/native-ui/entry.mjs');
      const root = document.querySelector('main');
      const lifetime = new AbortController();
      const pages = new Map();
      const reads = [];
      const listeners = new Set();
      const connection = { connected: true, canRead: true, canWrite: false, canGrant: false, canAdmin: false, assistantAgentId: 'main' };
      let holdNext = false;
      let release;
      const bytes = new TextEncoder().encode('Fictional history export.\n');
      const revision = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
      const file = { attachmentId: 'fictional-attachment', filename: 'fictional-history.txt', revision,
        totalBytes: bytes.length, declaredBytes: bytes.length, preservationStatus: 'verified' };
      let view;
      let scope;
      const host = {
        signal: lifetime.signal,
        get connection() { return { ...connection }; },
        redact: message => message,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        ui: {
          registerPage(value) { pages.set(value.id, value); return () => pages.delete(value.id); },
          registerNavigation() { return () => {}; }
        },
        navigation: {
          openPage(target) {
            scope?.abort(); view?.dispose();
            scope = new AbortController();
            view = pages.get(target.id).mount(root, { host, signal: scope.signal, presented: true, props: target.params ?? {} });
          }
        },
        async request(method, params) {
          reads.push({ method, params });
          if (method.endsWith('histories.list')) return { histories: [
            { historyId: 'fictional-history', title: 'Fictional imported history', totalMessages: 2, readOnly: true }
          ] };
          if (method.endsWith('histories.read') && params.historyId === 'fictional-history') {
            const held = holdNext;
            holdNext = false;
            if (held) await new Promise(resolve => { release = resolve; });
            const first = params.offset === 0;
            return { historyId: 'fictional-history', title: 'Fictional imported history', offset: params.offset, totalMessages: 2,
              readOnly: true, hasMore: first, nextOffset: first ? 1 : null, messages: [{
                messageId: first ? 'fictional-message' : 'fictional-later',
                author: 'Fictional user', timestamp: '2026-10-23T00:00:00Z',
                text: held ? 'Fictional stale message.' : first ? 'Fictional retained message.' : 'Fictional later message.',
                detailsJson: JSON.stringify({ message: { embeds: [{ title: '<img src="/fictional-embed">', description: 'Fictional embed text' }] } }),
                attachments: first ? [file] : []
              }] };
          }
          if (method.endsWith('histories.attachment-read') && params.attachmentId === file.attachmentId &&
              params.historyId === 'fictional-history' && params.messageId === 'fictional-message' && params.observedRevision === revision) {
            return { ...file, historyId: params.historyId, messageId: params.messageId, byteOffset: 0,
              nextOffset: file.totalBytes, complete: true, contentBase64: btoa(String.fromCharCode(...bytes)) };
          }
          throw new Error('Unexpected fictional history request');
        }
      };
      const deactivate = plugin.activate(host);
      window.fictionalHistoryFixture = {
        reads,
        publish(change = {}) { Object.assign(connection, change); for (const listener of listeners) listener(); },
        hold() { holdNext = true; },
        release() { release(); },
        dispose() { scope?.abort(); view?.dispose(); deactivate(); }
      };
      host.navigation.openPage({ id: 'histories' });
      return reads.length;
    });
    assert.equal(historyRequests, 1);
    await page.getByRole('button', { name: 'Read Fictional imported history', exact: true }).click();
    const messages = page.getByRole('region', { name: 'Preserved messages', exact: true });
    await messages.getByText('Fictional retained message.', { exact: true }).waitFor();
    await messages.getByText('<img src="/fictional-embed">', { exact: true }).waitFor();
    assert.equal(await messages.locator('img').count(), 0);
    assert.equal(await messages.locator('textarea').count(), 0);
    const downloadEvent = page.waitForEvent('download');
    await messages.getByRole('button', { name: 'Download fictional-history.txt', exact: true }).click();
    const download = await downloadEvent;
    assert.equal(download.suggestedFilename(), 'fictional-history.txt');
    assert.equal(await readFile(await download.path(), 'utf8'), 'Fictional history export.\n');
    const pager = page.getByRole('navigation', { name: 'History pages', exact: true });
    const next = pager.getByRole('button', { name: 'Next Messages', exact: true });
    const previous = pager.getByRole('button', { name: 'Previous Messages', exact: true });
    const summary = messages.locator('summary');
    await messages.getByRole('button', { name: 'Download fictional-history.txt', exact: true }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await summary.evaluate(node => node === document.activeElement), true);
    const saved = page.getByRole('link', { name: 'Save fictional-history.txt', exact: true });
    assert.equal(await saved.count(), 1);
    await page.evaluate(() => window.fictionalHistoryFixture.publish());
    assert.equal(await summary.evaluate(node => node === document.activeElement), true);
    assert.equal(await saved.count(), 0);
    await page.keyboard.press('Tab');
    assert.equal(await next.evaluate(control => control === document.activeElement), true);
    await page.keyboard.press('Enter');
    await messages.getByText('Fictional later message.', { exact: true }).waitFor();
    assert.equal(await previous.evaluate(control => control === document.activeElement), true);
    assert.equal(await messages.getByRole('button', { name: 'Download fictional-history.txt', exact: true }).count(), 0);
    await page.keyboard.press('Enter');
    await messages.getByText('Fictional retained message.', { exact: true }).waitFor();
    assert.equal(await next.evaluate(control => control === document.activeElement), true);
    const offsets = await page.evaluate(() => window.fictionalHistoryFixture.reads
      .filter(read => read.method.endsWith('histories.read')).map(read => [read.params.historyId, read.params.offset]));
    assert.deepEqual(offsets, [['fictional-history', 0], ['fictional-history', 1], ['fictional-history', 0]]);

    // Never carry a pending read across a connection publication, even with unchanged grants.
    await page.evaluate(() => window.fictionalHistoryFixture.hold());
    await page.getByRole('button', { name: 'Refresh History', exact: true }).click();
    assert.equal(await messages.locator('article').count(), 0);
    await page.evaluate(() => window.fictionalHistoryFixture.publish());
    await messages.getByText('Fictional retained message.', { exact: true }).waitFor();
    await page.evaluate(() => window.fictionalHistoryFixture.release());
    assert.equal(await messages.getByText('Fictional retained message.', { exact: true }).count(), 1);
    assert.equal(await messages.getByText('Fictional stale message.', { exact: true }).count(), 0);
    await page.evaluate(() => window.fictionalHistoryFixture.publish({ canRead: false }));
    assert.equal(await messages.locator('article').count(), 0);
    assert.equal(await next.isDisabled(), true);
    await page.getByText('Connect with read access to view preserved history.', { exact: true }).waitFor();
    await page.evaluate(() => window.fictionalHistoryFixture.dispose());

    await page.evaluate(async () => {
      const { default: plugin } = await import('/native-ui/entry.mjs');
      const pages = new Map();
      const destinations = [];
      const lifetime = new AbortController();
      const host = {
        signal: lifetime.signal,
        connection: { connected: true, canRead: true, canWrite: false },
        redact: message => message,
        subscribe: () => () => {},
        ui: {
          registerPage(page) { pages.set(page.id, page); return () => pages.delete(page.id); },
          registerNavigation: () => () => {}
        },
        navigation: { openPage: destination => destinations.push(destination) },
        async request(method, params) {
          if (method.endsWith('dashboard.get')) return { attention: [], inProgress: [], topics: [] };
          if (method.endsWith('open-loops.list')) return { loops: [], offset: 0 };
          const row = { receiptId: 'fictional-receipt', sourceKind: 'email', recordedAt: '2026-11-19T00:00:00Z',
            status: 'unresolved-topic', summary: 'Fictional unassigned receipt', reason: 'Select an existing Topic.' };
          if (method.endsWith('intake-review.list')) return { rows: [row], total: 1 };
          if (method.endsWith('intake-review.get') && params.receiptId === row.receiptId) return { receipt: row, source: { availability: 'unavailable' } };
          if (method.endsWith('sources.status')) return { mode: 'ready' };
          if (method.endsWith('topics.list')) return {
            activeGroups: { project: [
              { topicId: 'fictional-exact-topic', name: 'Fictional exact Topic' },
              { topicId: 'fictional-repair-topic', name: 'Fictional repair Topic', recovery: [{ state: 'required', sourceKind: 'session' }] }
            ], area: [], resource: [] },
            recovery: [{ topicId: 'fictional-unavailable-topic', name: 'Fictional unavailable Topic' }]
          };
          throw new Error('Unexpected fictional Topic request');
        }
      };
      const deactivate = plugin.activate(host);
      const root = document.querySelector('main');
      const context = { host, signal: lifetime.signal, props: {}, presented: true };
      let view = pages.get('topics').mount(root, context);
      window.fictionalTopicsFixture = { destinations,
        openDashboard() { view.dispose(); view = pages.get('attention').mount(root, context); },
        dispose() { view.dispose(); deactivate(); } };

    });
    await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor();
    const repair = page.getByRole('button', { name: 'Open Fictional repair Topic in Chat', exact: true });
    assert.equal(await repair.isDisabled(), true);
    await page.getByText('Fictional unavailable Topic — Source Recovery required.', { exact: true }).waitFor();
    const refreshTopics = page.getByRole('button', { name: 'Refresh Topics', exact: true });
    assert.equal(await refreshTopics.evaluate(button => document.activeElement === button), true);
    const options = page.locator('summary[aria-label="More options for Fictional exact Topic"]');
    await options.click();
    const notes = page.getByRole('button', { name: 'View Notes for Fictional exact Topic', exact: true });
    await notes.focus();
    const oldNotes = await notes.elementHandle();
    await page.getByRole('button', { name: 'Refresh Topics', exact: true }).evaluate(button => button.click());
    await oldNotes.waitForElementState('hidden');
    assert.equal(await notes.evaluate(button => document.activeElement === button), true);
    assert.equal(await options.evaluate(summary => summary.parentElement.open), true);
    await notes.click();
    const destinations = await page.evaluate(() => window.fictionalTopicsFixture.destinations);
    assert.deepEqual(destinations, [{ id: 'topic', params: { topicId: 'fictional-exact-topic' } }]);
    await page.evaluate(() => window.fictionalTopicsFixture.openDashboard());
    const review = page.locator('[data-intake-review]');
    await review.getByText('Needs review', { exact: true }).press('Enter');
    const receipt = review.getByRole('listitem').filter({ hasText: 'Fictional unassigned receipt' });
    await receipt.getByRole('button', { name: 'Inspect receipt for Fictional unassigned receipt', exact: true }).click();
    await receipt.getByText('The exact source is unavailable.', { exact: true }).waitFor();
    assert.equal(await receipt.getByRole('button', { name: 'Assign and resume', exact: true }).count(), 0);
    await review.getByText('Needs review', { exact: true }).press('Enter');
    await receipt.waitFor({ state: 'detached' });
    await page.evaluate(() => window.fictionalTopicsFixture.dispose());

  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
