import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { build, distRoot } from '../src/build.mjs';

test('sealed Solid Planner and Dashboard views use the native lifecycle and retire late requests', async () => {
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
      const mount = pages.get('planner').mount;
      const firstScope = new AbortController();
      const first = mount(root, { host, signal: firstScope.signal, props: {}, presented: true });
      const firstHeading = root.querySelector('h1');
      firstScope.abort();
      first.dispose();
      const cleared = root.childElementCount === 0;
      const secondScope = new AbortController();
      const second = mount(root, { host, signal: secondScope.signal, props: {}, presented: true });
      const secondHeading = root.querySelector('h1');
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
      return { ...result, dashboard: dashboardResult, subscribers: subscribers.size, mountedChildren: root.childElementCount, registeredPages: pages.size };
    });
    assert.deepEqual(finish, {
      firstTitle: 'Planner',
      secondTitle: 'Planner',
      cleared: true,
      distinctMounts: true,
      stableHeadingOnUpdate: true,
      lateReplyDiscarded: true,
      focus: 'Refresh Planner',
      requestCount: 3,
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
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
