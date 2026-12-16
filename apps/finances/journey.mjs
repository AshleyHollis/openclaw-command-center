// Exercise the actual built app and the offline CLI without a Gateway or a dev server.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { serve } from './release.mjs';

const root = import.meta.dirname;
const runs = join(root, '.tmp');
mkdirSync(runs, { recursive: true });
const run = mkdtempSync(join(runs, 'journey-'));
const store = join(run, 'store');
const trace = { started: new Date().toISOString(), visits: [], passed: false };
const cli = (...args) => execFileSync(process.execPath, ['release.mjs', ...args],
  { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const select = id => {
  cli('select', store, id);
  assert.equal(cli('current', store), id);
};
const files = dir => {
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  const paths = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), m => m[1]);
  assert.equal(paths.length, 2);
  return Object.fromEntries(['/', ...paths].map(path => [path,
    digest(readFileSync(join(dir, path === '/' ? 'index.html' : path.slice(1))))]));
};
const a = join(root, 'build/baseline');
const b = join(root, 'dist');
const assets = { A: files(a), B: files(b) };
const errors = [];
let browser, server;
try {
  trace.a = cli('identify', a);
  assert.equal(cli('publish', a, store), trace.a);
  select(trace.a);
  server = await serve(store, 0);
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chromium', args: [
    '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1'
  ] });
  trace.browser = browser.version();
  const context = await browser.newContext();
  context.on('request', req => {
    if (new URL(req.url()).origin !== origin) errors.push('Unexpected network origin');
  });
  async function open(width) {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: width <= 420 ? 844 : 900 });
    page.on('pageerror', err => errors.push(err.name));
    page.setDefaultTimeout(10000);
    return page;
  }
  async function inspect(page, view, label, reload = false) {
    const responses = new Map();
    const record = response => responses.set(new URL(response.url()).pathname, response);
    page.on('response', record);
    try {
      if (reload) await page.reload();
      else await page.goto(origin);
      await page.locator('main[data-view="' + view + '"]').waitFor();
      assert.equal(await page.title(), 'Cash Plan · Fictional forecast');
      for (const [path, hash] of Object.entries(assets[view])) {
        const response = responses.get(path);
        assert.ok(response?.ok(), 'Missing response for ' + path);
        assert.equal(digest(await response.body()), hash);
      }
      const button = n => page.getByRole('button', { name: n + ' months', exact: true });
      const balance = page.locator('[data-balance]');
      assert.equal(await balance.innerText(), '$8,875.00');
      for (const [n, expected] of [[3, '$6,175.00'], [12, '$14,275.00'], [6, '$8,875.00']]) {
        await button(n).press('Enter');
        assert.equal(await button(n).getAttribute('aria-pressed'), 'true');
        assert.equal(await balance.innerText(), expected);
        assert.equal(await page.locator('[data-bar]').count(), n);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      const bars = await page.locator('[data-bar]').evaluateAll(nodes => nodes.map(el => {
        const { width, height } = el.getBoundingClientRect();
        return { width, height, cents: Number(el.dataset.cents) };
      }));
      bars.forEach(({width, height, cents}, i) => {
        assert.equal(cents, 347500 + (i + 1) * 90000);
        assert.ok(width > 0 && height > 0 && (view === 'A' ? width > height : height > width));
      });
      await page.screenshot({ path: join(run, label + '.png'), fullPage: true, animations: 'disabled' });
      trace.visits.push({ label, view, width: page.viewportSize().width, assets: assets[view] });
    } finally {
      page.off('response', record);
    }
  }
  const first = await open(1280);
  const second = await open(390);
  await inspect(first, 'A', 'baseline');
  await inspect(second, 'A', 'baseline-phone');
  trace.b = cli('identify', b);
  assert.equal(cli('publish', b, store), trace.b);
  assert.notEqual(trace.a, trace.b);
  assert.equal(cli('current', store), trace.a);
  select(trace.b);
  // An old tab must still be able to load its assets in either direction.
  async function retained(view) {
    for (const [path, hash] of Object.entries(assets[view])) {
      if (path === '/') continue;
      const response = await fetch(origin + path, { redirect: 'error' });
      assert.equal(response.status, 200);
      assert.equal(digest(Buffer.from(await response.arrayBuffer())), hash);
    }
  }
  await retained('A');
  await first.getByRole('button', { name: '12 months' }).click();
  assert.equal(await first.locator('[data-balance]').innerText(), '$14,275.00');
  await inspect(second, 'B', 'updated-phone', true);
  await inspect(first, 'B', 'updated');
  select(trace.a);
  await retained('B');
  await second.getByRole('button', { name: '3 months' }).click();
  assert.equal(await second.locator('[data-balance]').innerText(), '$6,175.00');
  await inspect(first, 'A', 'restored', true);
  await inspect(second, 'A', 'restored-phone');
  assert.deepEqual(errors, []);
  trace.passed = true;
} finally {
  try { await browser?.close(); } finally {
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    trace.ended = new Date().toISOString();
    writeFileSync(join(run, 'journey.json'), JSON.stringify(trace, null, 2) + '\n');
    console.log(run);
  }
}
