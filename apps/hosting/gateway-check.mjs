// Run by kubectl exec inside the synthetic Gateway container. Never log the launch URL.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { json } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import {
  createGatewayDeviceIdentity, isGatewayStartupPending, requestAuthenticatedGateway
} from '../../test/support/real-host-runtime.mjs';
import { gateway, headers, plugin, read, scopes, topicId } from './gateway-lab.mjs';

const [, , phase, view, expected] = process.argv;
const initial = phase === 'initial';
const pin = '/portals?portal=cash-lab&view=expanded';
let stage = 'inputs';

async function checkHost() {
  stage = 'plugin bytes';
  const host = read('node_modules/openclaw/dist/build-info.json');
  const receipt = read('receipt.json');
  for (const file of receipt.files) {
    const bytes = readFileSync(plugin + '/' + file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
  }
  const deviceIdentity = createGatewayDeviceIdentity();
  const rpc = (method, params, requested = scopes) => requestAuthenticatedGateway({
    gatewayUrl: gateway, method, params, deviceIdentity, scopes: requested, requireExactScopes: true,
    controlUiBuildId: host.buildId, fixtureProxyHeaders: headers, signal: AbortSignal.timeout(30000)
  });
  stage = 'operator';
  let user;
  for (let attempt = 0; attempt < 40 && !user; attempt++) {
    try { user = await rpc('users.self'); }
    catch (err) {
      if (!isGatewayStartupPending(err)) throw err;
      await sleep(400);
    }
  }
  assert.ok(user?.profile?.id);
  // The native UI requires a completed disposable profile before it opens plugins.
  if (initial && !user.profile.hasAvatar) await rpc('users.setAvatar', {
    profileId: user.profile.id, mime: 'image/png',
    avatarBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  });
  stage = 'native registration and authority';
  const { plugins } = await rpc('plugins.controlUi.list');
  const cc = plugins.find(entry => entry.pluginId === 'command-center');
  assert.match(cc?.revision, /^[a-f0-9]{64}$/);
  const params = { schemaVersion: 1, topicId };
  const { topic } = (await rpc('command-center.v1.topics.get', params)).result;
  assert.equal(topic.topicId, topicId);
  assert.equal(topic.revision, 3);
  const method = 'command-center.v1.finance-plan.get';
  assert.equal((await rpc(method, params)).result.saved, null);
  await assert.rejects(rpc(method, params, []), /FORBIDDEN.*missing scope: operator\.read/i);
  stage = 'permanent portal registration';
  const portals = (await rpc('portal.list', {})).portals.filter(p => p.permanent?.name === 'cash-lab');
  assert.ok(portals.length === 1 && portals[0].port === 19484 && portals[0].title === 'Cash Lab' &&
    (portals[0].path ?? '/') === '/');
  const identity = { commit: host.commit, build: receipt.buildDigest, revision: cc.revision, profile: user.profile.id };
  if (initial) writeFileSync('/state/identity.json', JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
  else assert.deepEqual(identity, read('/state/identity.json'));
  console.log('Gateway, Command Center build and UI revision', host.commit, receipt.buildDigest, cc.revision);
}

async function checkPin(bundle) {
  stage = 'browser';
  const context = await chromium.launchPersistentContext('/state/browser', {
    extraHTTPHeaders: headers, viewport: { width: 1440, height: 950 },
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1',
      '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost']
  });
  try {
    const page = await context.newPage();
    const hellos = [];
    let external = false;
    context.on('request', request => {
      const url = new URL(request.url());
      if (['http:', 'https:'].includes(url.protocol) && url.hostname !== '127.0.0.1') external = true;
    });
    page.on('websocket', ws => {
      if (new URL(ws.url()).hostname !== '127.0.0.1') external = true;
      ws.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string' || !payload.includes('hello-ok')) return;
        const message = JSON.parse(payload).payload;
        if (message?.type === 'hello-ok') hellos.push(message.auth?.scopes);
      });
    });
    const open = path => page.goto(gateway + path, { waitUntil: 'domcontentloaded' });
    stage = 'native Topics';
    await open('/plugin?plugin=command-center&id=topics');
    await page.locator('openclaw-plugin-page').getByRole('heading', { name: 'Topics', exact: true }).waitFor();
    const entry = page.locator('a[href="' + pin + '"]:visible').first();
    if (initial) {
      stage = 'create pin';
      await open('/portals?portal=cash-lab');
      const toggle = page.locator('button.portals-preview__pin');
      await toggle.waitFor();
      assert.ok(!await toggle.evaluate(el => el.classList.contains('portals-preview__pin--pinned')));
      await toggle.click();
      await entry.waitFor();
    }
    stage = 'reopen pin';
    await open('/chat');
    await entry.waitFor();
    const responses = new Map();
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin !== gateway) responses.set(url.origin + url.pathname, response);
    });
    const frame = page.frameLocator('iframe.portals-preview__frame');
    for (const action of ['open', 'reload']) {
      stage = 'portal ' + action;
      responses.clear();
      if (action === 'open') await entry.click();
      else await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForURL(gateway + pin, { waitUntil: 'domcontentloaded' });
      await frame.locator('main[data-view="' + view + '"]').waitFor();
      const src = new URL(await page.locator('iframe.portals-preview__frame').getAttribute('src'), gateway);
      assert.ok(src.protocol === 'http:' && src.hostname === '127.0.0.1' && src.pathname === '/' &&
        src.origin !== gateway && src.port !== '19484' && src.searchParams.has('openclaw_portal'));
      stage = 'anonymous refusal and portal bytes';
      const guest = await fetch(src.origin + '/', { redirect: 'error', signal: AbortSignal.timeout(5000) });
      await guest.body?.cancel();
      assert.equal(guest.status, 401);
      for (const [file, data] of Object.entries(bundle.files)) {
        const response = responses.get(src.origin + '/' + (file === 'index.html' ? '' : file));
        assert.ok(response?.ok());
        assert.equal((await response.body()).toString('base64'), data);
      }
      stage = 'interactive projection';
      for (const [n, balance] of [[3, '$6,175.00'], [12, '$14,275.00'], [6, '$8,875.00']]) {
        await frame.getByRole('button', { name: n + ' months', exact: true }).press('Enter');
        assert.equal(await frame.locator('[data-balance]').innerText(), balance);
        assert.equal(await frame.locator('[data-bar]').count(), n);
      }
    }
    stage = 'browser authority';
    assert.ok(hellos.length > 0 && !external);
    for (const granted of hellos) assert.deepEqual([...granted].sort(), scopes);
  } finally { await context.close(); }
}

try {
  const bundle = await json(process.stdin);
  assert.equal(bundle.id, expected);
  assert.match(bundle.id, /^[a-f0-9]{64}$/);
  await checkHost();
  await checkPin(bundle);
  stage = 'traffic isolation';
  const traffic = readFileSync('/tmp/traffic.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(traffic.length && traffic.every(attempt => attempt.permitted === true));
  console.log('Verified personal pin, ordinary reload, scoped access and exact app bytes', view, bundle.id);
} catch (error) {
  // Playwright exception strings can contain bearer URLs or headers.
  const line = error.stack?.match(/gateway-check\.mjs:(\d+)/)?.[1];
  console.error('Gateway lab failed during', stage, 'at line', line ?? 'unknown');
  process.exitCode = 1;
}
