import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { build, distRoot } from '../src/build.mjs';

test('the sealed Solid Planner mounts, updates, and retires through the native page registration', async () => {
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
      deactivate();
      return { ...result, subscribers: subscribers.size, mountedChildren: root.childElementCount, registeredPages: pages.size };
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
      subscribers: 0,
      mountedChildren: 0,
      registeredPages: 0
    });
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
