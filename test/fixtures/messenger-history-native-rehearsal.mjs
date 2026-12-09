import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { attachmentBytes, mediaPath, missingPath, writeMessengerFixture } from './messenger-history-fixture.mjs';

const { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configFile,
  COMMAND_CENTER_REHEARSAL_IMPLEMENTATION_ROOT: implementation, COMMAND_CENTER_REHEARSAL_HOST_PACKAGE: hostPackage } = process.env;
assert.ok(state && configFile === path.join(state, 'openclaw.json') && implementation && hostPackage,
  'A parent-owned isolated state and exact installed packages are required');
const runtime = name => import(pathToFileURL(path.join(implementation, 'dist', name)).href);
const config = async () => JSON.parse(await readFile(configFile, 'utf8'));
const planFile = path.join(state, 'fictional-import-plan.json');
const operator = process.argv[2];
const port = 18789;
const hostCli = path.join(path.dirname(hostPackage), 'openclaw.mjs');
const methods = 'command-center.v1.';
function rpc(name, params = {}, scope = true) {
  const output = execFileSync(process.execPath, [hostCli, 'gateway', 'call', scope ? methods + name : name,
    '--json', '--params', JSON.stringify(params)], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, encoding: 'utf8' });
  const parsed = JSON.parse(output);
  assert.notEqual(parsed.ok, false);
  return parsed.result ?? parsed;
}

if (operator === 'seed') {
  await mkdir(state, { recursive: true });
  const fixture = await writeMessengerFixture(path.join(state, 'synthetic-export'));
  const workspace = path.join(state, 'workspace');
  await mkdir(workspace);
  await writeFile(configFile, JSON.stringify({
    agents: { defaults: { workspace } },
    gateway: { mode: 'local', bind: 'loopback', port, auth: Object.fromEntries([['mode', 'token'], ['token', randomBytes(32).toString('hex')]]),
      controlUi: { enabled: true } },
    channels: {}, cron: { enabled: false },
    plugins: { load: { paths: [implementation] }, allow: ['command-center'], slots: { memory: 'none' },
      entries: { 'command-center': { enabled: true, config: { messengerHistorySource: fixture.sourceOptions } } } }
  }), { mode: 0o600 });
  const plan = { schemaVersion: 1, agentId: 'main', logicalOperationId: '7919cc10-07ac-4361-ac04-c556151d7b98', sourceOptions: fixture.sourceOptions };
  await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
  const { reconciliationPlanDigest } = await runtime('migration/reconcile.mjs');
  await writeFile(path.join(state, 'fixture-plan-sha256'), reconciliationPlanDigest(plan));
  const { openCommandCenterMetadataService } = await runtime('metadata/service.mjs');
  openCommandCenterMetadataService({ stateDir: state, capabilities: { sessions: true } }).close();
} else if (operator === 'interrupt' || operator === 'checkpoint') {
  const req = createRequire(hostPackage);
  const hostImport = name => import(pathToFileURL(req.resolve('openclaw/plugin-sdk/' + name)).href);
  const [{ openCommandCenterMetadataService }, { importMessengerPreservation }, sessionStore, transcripts] = await Promise.all([
    runtime('metadata/service.mjs'), runtime('migration/preserved-history-batch.mjs'),
    hostImport('session-store-runtime'), hostImport('session-transcript-runtime')
  ]);
  const { captureRuntimeConfigAsyncReader } = await hostImport('runtime-config-snapshot');
  await captureRuntimeConfigAsyncReader()();
  const metadata = openCommandCenterMetadataService({ stateDir: state, capabilities: { sessions: true } });
  try {
    if (operator === 'checkpoint') {
      const [receipt] = metadata.listImportedHistories();
      assert.equal(receipt.phase, 'importing');
      assert.equal(receipt.verifiedCount, 0);
      const entries = await transcripts.readVisibleSessionTranscriptMessageEntries(receipt.target);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].message.content, 'Preserved history reference');
      assert.equal(entries[0].message.__openclaw?.importedMessengerHistoryV1, undefined);
      assert.equal(sessionStore.getSessionEntry(receipt.target).sendPolicy, 'deny');
      console.log(JSON.stringify({ nativeRowsBeforeResume: 1, checkpointRows: 0 }));
    } else {
      const plan = JSON.parse(await readFile(planFile, 'utf8'));
      await importMessengerPreservation({ ...plan, mode: 'execute', metadata, sessionStore, transcripts, config: await config(),
        assertCurrent: () => {}, afterNativeAppend({ index }) {
          assert.equal(index, 0);
          process.kill(process.pid, 'SIGKILL');
        } });
      assert.fail('did not reach native-append interruption');
    }
  } finally { metadata.close(); }
} else if (operator === 'rpc') {
  const auth = await config();
  assert.equal(auth.cron.enabled, false);
  assert.deepEqual(auth.channels, {});
  const catalog = rpc('histories.list', { schemaVersion: 1 });
  assert.equal(catalog.histories.length, 1);
  const [{ historyId, title, totalMessages }] = catalog.histories;
  assert.equal(title, 'Fictional Builder');
  assert.equal(totalMessages, 24);
  const messages = [];
  let offset = 0;
  while (offset !== null) {
    const page = rpc('histories.read', { schemaVersion: 1, historyId, offset, limit: 10 });
    assert.equal(page.totalMessages, 24);
    assert.equal(page.readOnly, true);
    assert.ok(page.messages.length && page.messages.length <= 10);
    messages.push(...page.messages);
    offset = page.nextOffset;
  }
  assert.equal(new Set(messages.map(message => message.messageId)).size, 24);
  assert.equal(messages[0].text, messages[1].text);
  const first = JSON.parse(messages[0].detailsJson);
  assert.equal(first.ordinal, 0);
  assert.equal(first.original.content, messages[0].text);
  assert.deepEqual(first.attachmentReferences, [mediaPath, missingPath]);
  assert.deepEqual(first.unavailableAttachments, [missingPath]);
  const file = messages[0].attachments[0];
  assert.equal(file.preservationStatus, 'verified-export-copy');
  const attachment = rpc('histories.attachment-read', { schemaVersion: 1, historyId,
    messageId: messages[0].messageId, attachmentId: file.attachmentId, offset: 0 });
  assert.deepEqual(Buffer.from(attachment.contentBase64, 'base64'), attachmentBytes);
  assert.throws(() => rpc('histories.attachment-read', { schemaVersion: 1, historyId,
    messageId: messages[1].messageId, attachmentId: file.attachmentId, offset: 0 }));
  const attention = rpc('attention.list', { schemaVersion: 1 });
  assert.deepEqual(attention.episodes, []);
  assert.deepEqual(attention.inProgress, []);
  await writeFile(path.join(state, 'fictional-history-id'), historyId);
  console.log(JSON.stringify({ publishedRows: messages.length, exactProvenance: true, preservedAttachment: true,
    unsupportedAttachmentRefused: true, unavailableAttachmentVisible: true, historicalAttention: attention.episodes.length }));
} else if (operator === 'browser') {
  const credential = (await config()).gateway.auth.token;
  const historyId = await readFile(path.join(state, 'fictional-history-id'), 'utf8');
  const browser = spawn('/usr/bin/chromium', ['--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-background-networking', '--remote-debugging-port=19227', '--user-data-dir=/tmp/fictional-messenger-browser', 'about:blank'], { stdio: 'ignore' });
  let socket;
  try {
    let target;
    for (let attempt = 0; attempt < 50 && !target; attempt++) {
      try {
        const response = await fetch('http://127.0.0.1:19227/json/list');
        target = (await response.json()).find(entry => entry.type === 'page');
      } catch { await delay(200); }
    }
    assert.ok(target?.webSocketDebuggerUrl);
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const reply = JSON.parse(event.data);
      pending.get(reply.id)?.(reply);
    });
    async function send(method, params) {
      const current = ++id;
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(current); reject(new Error('Chromium command expired')); }, 10_000);
        pending.set(current, value => { clearTimeout(timer); pending.delete(current); resolve(value); });
        socket.send(JSON.stringify({ id: current, method, params }));
      });
      assert.ok(!reply.error, method);
      return reply.result;
    }
    async function evaluate(expression) {
      const reply = await send('Runtime.evaluate', { expression, returnByValue: true });
      assert.ok(!reply.exceptionDetails, expression);
      return reply.result.value;
    }
    async function waitFor(expression) {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await evaluate(expression)) return;
        await delay(250);
      }
      assert.fail('Expected installed history view: ' + expression);
    }
    async function click(label) {
      assert.equal(await evaluate('(() => { const button = [...document.querySelectorAll("button")].find(x => x.textContent.trim() === '
        + JSON.stringify(label) + ' && !x.disabled); if (!button) return false; button.click(); return true; })()'), true, label);
    }
    const query = new URLSearchParams({ plugin: 'command-center', id: 'histories' });
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/plugin?' + query + '#' + new URLSearchParams([['token', credential]]) });
    await waitFor('document.body.innerText.includes("Read Fictional Builder")');
    await click('Read Fictional Builder');
    await waitFor('document.body.innerText.includes("One attachment is unavailable in this export.")');
    assert.equal(await evaluate('document.querySelector("section[aria-label=\\"Preserved messages\\"] textarea") === null'), true);
    assert.equal(await evaluate('document.querySelector("details > summary").textContent'), 'Original message and provenance');
    await evaluate('document.querySelector("details > summary").click()');
    await waitFor('document.body.innerText.includes("memberSha256")');
    await click('Next Messages');
    await waitFor('document.body.innerText.includes("Messages 11–20 of 24.")');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await click('Previous Messages');
    await waitFor('document.body.innerText.includes("Messages 1–10 of 24.")');
    const source = path.join(state, 'synthetic-export', 'inbox', 'fictional-builder', 'message_1.json');
    await rename(source, source + '.withdrawn');
    await click('Refresh History');
    await waitFor('document.querySelector("section[aria-label=\\"Preserved messages\\"] article") === null && document.querySelector("p[role=status]")?.textContent !== "Loading preserved history…"');
    assert.deepEqual(rpc('histories.list', { schemaVersion: 1 }).histories, []);
    assert.throws(() => rpc('histories.read', { schemaVersion: 1, historyId, offset: 10 }));
    const native = rpc('chat.history', { sessionKey: 'agent:main:command-center:history:' + historyId, limit: 10 }, false);
    assert.ok(native.messages.length);
    assert.ok(native.messages.every(message => JSON.stringify(message).includes('Preserved history reference')));
    assert.ok(!JSON.stringify(native).includes('Fictional identical historical message.'));
    console.log(JSON.stringify({ renderedMobile390: true, renderedDesktop1280: true, exactProvenanceDisclosure: true,
      forwardsBackwardsPaging: true, revocationClearedUIAndDeniedGateway: true, nativeSessionHasOnlyOpaqueAnchors: true }));
  } finally { socket?.close(); browser.kill(); }
} else {
  assert.fail('Unknown isolated rehearsal mode');
}
