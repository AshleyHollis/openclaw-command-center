import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: configFile, COMMAND_CENTER_REHEARSAL_IMPLEMENTATION_ROOT: implementation,
  COMMAND_CENTER_REHEARSAL_HOST_PACKAGE: hostPackage, COMMAND_CENTER_REHEARSAL_ARCHIVE_ROOT: authorizedCorpus } = process.env;
assert.ok(state && configFile === path.join(state, 'openclaw.json') && implementation && hostPackage,
  'An isolated workspace and installed package are required');
const runtime = name => import(pathToFileURL(path.join(implementation, 'dist', name)).href);
const req = createRequire(hostPackage);
const hostImport = name => import(pathToFileURL(req.resolve('openclaw/plugin-sdk/' + name)).href);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = async file => JSON.parse(await readFile(file, 'utf8'));
const operation = process.argv[2];
const planPath = path.join(state, 'archive-plan.json');
const port = 18789;

async function makeFictionalArchive(root) {
  const catalogue = [];
  for (const [format, subdirectory, threads] of [['accounts-center', 'accounts', 105], ['encrypted', 'encrypted', 1]]) {
    const exportRoot = path.join(root, subdirectory);
    await mkdir(path.join(exportRoot, 'manifests'), { recursive: true });
    const accounts = format === 'accounts-center';
    const attachment = Buffer.alloc(43 * 1024 * 1024, 39);
    const mediaPath = 'media/fictional-proof.jpg';
    if (!accounts) {
      await mkdir(path.join(exportRoot, 'media'));
      await writeFile(path.join(exportRoot, mediaPath), attachment);
    }
    for (let thread = 0; thread < threads; thread++) {
      const threadKey = accounts ? 'inbox/fictional-thread-' + thread : 'fictional-encrypted.json';
      const member = accounts ? 'messages/' + threadKey + '/message_1.json' : threadKey;
      const title = accounts ? 'Fictional account thread ' + thread : 'Fictional encrypted thread';
      const roster = Array.from({ length: thread === 0 ? 250 : 1 }, (_, ordinal) => 'Fictional participant ' + ordinal);
      const part = { participants: accounts ? roster.map(name => ({ name })) : roster,
        ...(accounts ? { title, thread_path: threadKey } : { threadName: title }),
        messages: Array.from({ length: accounts ? 2 : 14_000 }, (_, ordinal) => {
          const timestamp = 1767225600000 + ordinal;
          return accounts ? { sender_name: 'Fictional sender', timestamp_ms: timestamp, content: 'Fictional message ' + ordinal }
            : { senderName: 'Fictional sender', timestamp, text: 'Fictional message ' + ordinal,
              ...(ordinal === 0 ? { media: [{ uri: './media/./fictional-proof.jpg' }, { uri: './media/missing.jpg' }] } : {}) };
        }) };
      const bytes = JSON.stringify(part);
      await mkdir(path.dirname(path.join(exportRoot, member)), { recursive: true });
      await writeFile(path.join(exportRoot, member), bytes);
      const manifest = JSON.stringify({ schemaVersion: 1, format, threadKey, snapshotSha256: hash('fictional ' + format),
        parts: [{ path: member, sha256: hash(bytes) }],
        media: accounts ? [] : [{ path: mediaPath, bytes: attachment.length, sha256: hash(attachment) }] });
      const relative = 'manifests/' + hash(threadKey) + '.json';
      await writeFile(path.join(exportRoot, relative), manifest);
      catalogue.push({ root: subdirectory, path: relative, sha256: hash(manifest) });
    }
  }
  await writeFile(path.join(root, 'messenger-history.json'), JSON.stringify({ schemaVersion: 2, threads: catalogue }));
}

function rpc(method, params) {
  try {
    const out = execFileSync(process.execPath, [path.join(path.dirname(hostPackage), 'openclaw.mjs'),
      'gateway', 'call', method, '--json', '--params', JSON.stringify(params)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000 });
    const payload = JSON.parse(out);
    if (payload.ok === false) throw new Error('refused');
    return payload.result ?? payload;
  } catch { throw new Error('Isolated Gateway request failed: ' + method); }
}

if (operation === 'seed') {
  await mkdir(state, { recursive: true });
  const corpus = authorizedCorpus || path.join(state, 'fictional-archive');
  if (!authorizedCorpus) await makeFictionalArchive(corpus);
  const bytes = await readFile(path.join(corpus, 'messenger-history.json'));
  const sourceOptions = { root: corpus, expectedManifestSha256: hash(bytes) };
  const workspace = path.join(state, 'workspace');
  await mkdir(workspace);
  await writeFile(configFile, JSON.stringify({
    agents: { defaults: { workspace } },
    gateway: { mode: 'local', bind: 'loopback', port,
      auth: Object.fromEntries([['mode', 'token'], ['token', randomBytes(32).toString('hex')]]) },
    channels: {}, cron: { enabled: false },
    plugins: { load: { paths: [implementation] }, allow: ['command-center'], slots: { memory: 'none' },
      entries: { 'command-center': { enabled: true, config: { messengerHistorySource: sourceOptions } } } }
  }), { mode: 0o600 });
  const plan = { schemaVersion: 1, agentId: 'main', logicalOperationId: '5bab3657-5e38-497b-96cc-5592d5a8aa07', sourceOptions };
  await writeFile(planPath, JSON.stringify(plan), { mode: 0o600 });
  const { reconciliationPlanDigest } = await runtime('migration/reconcile.mjs');
  await writeFile(path.join(state, 'archive-plan-digest'), reconciliationPlanDigest(plan));
  const { openCommandCenterMetadataService } = await runtime('metadata/service.mjs');
  openCommandCenterMetadataService({ stateDir: state, capabilities: { sessions: true } }).close();
} else if (operation === 'interrupt') {
  assert.ok(!authorizedCorpus, 'Destructive interruption is exercised with fictional sources only');
  const { captureRuntimeConfigAsyncReader } = await hostImport('runtime-config-snapshot');
  await captureRuntimeConfigAsyncReader()();
  const [{ importMessengerPreservation }, { openCommandCenterMetadataService }, sessionStore, transcripts] = await Promise.all([
    runtime('migration/preserved-history-batch.mjs'), runtime('metadata/service.mjs'),
    hostImport('session-store-runtime'), hostImport('session-transcript-runtime')
  ]);
  const metadata = openCommandCenterMetadataService({ stateDir: state, capabilities: { sessions: true } });
  try {
    await importMessengerPreservation({ ...await read(planPath), mode: 'execute', metadata, sessionStore, transcripts,
      config: await read(configFile), assertCurrent: () => {}, afterNativeAppend() { process.kill(process.pid, 'SIGKILL'); } });
    assert.fail('Expected an interruption after the native append');
  } finally { metadata.close(); }
} else if (operation === 'rpc') {
  const { sourceOptions } = await read(planPath);
  const { openMessengerHistoryCollection } = await runtime('migration/messenger-history-collection.mjs');
  const { openCommandCenterMetadataService } = await runtime('metadata/service.mjs');
  const metadata = openCommandCenterMetadataService({ stateDir: state, capabilities: { sessions: true }, readOnly: true });
  const collection = await openMessengerHistoryCollection(sourceOptions);
  const catalog = rpc('command-center.v1.histories.list', { schemaVersion: 1 });
  const receipts = metadata.listImportedHistories();
  metadata.close();
  assert.equal(receipts.length, authorizedCorpus ? 425 : 106);
  assert.equal(catalog.histories.length, receipts.length);
  assert.ok(receipts.every(item => item.phase === 'verified' && item.intent.schemaVersion === 4 && item.verifiedCount === 1));
  const total = catalog.histories.reduce((sum, item) => sum + item.totalMessages, 0);
  assert.equal(total, authorizedCorpus ? 141659 : 14210);
  const observed = new Set();
  let verifiedChunks = 0;
  for (const item of [...receipts].sort((a, b) => b.intent.sourceMessageCount - a.intent.sourceMessageCount)) {
    if (observed.size === 2) break;
    const owner = await collection.open(item.intent.sourceManifestSha256);
    const [firstId] = owner.originalIds(0, 1);
    if (!firstId) continue;
    const first = owner.original(firstId).__openclaw.importedMessengerHistoryV1;
    if (observed.has(first.format)) continue;
    observed.add(first.format);
    const readPage = offset => rpc('command-center.v1.histories.read', { schemaVersion: 1, historyId: item.historyId, offset, limit: 5 });
    const page = readPage(0);
    const deepOffset = Math.max(0, item.intent.sourceMessageCount - 3);
    const tail = readPage(deepOffset);
    assert.equal(page.totalMessages, item.intent.sourceMessageCount);
    assert.equal(page.messages[0].messageId, firstId);
    assert.equal(JSON.parse(page.messages[0].detailsJson).memberSha256, first.memberSha256);
    assert.equal(tail.nextOffset, null);
    assert.equal(tail.messages[0].messageId, owner.originalIds(deepOffset, 1)[0]);
    const native = rpc('chat.history', { sessionKey: item.target.sessionKey, limit: 10 });
    assert.equal(native.messages.length, 1);
    assert.ok(JSON.stringify(native.messages[0]).includes('Preserved history reference'));
    if (!authorizedCorpus && first.format === 'encrypted') {
      const [attachment] = page.messages[0].attachments;
      assert.equal(attachment.totalBytes, 43 * 1024 * 1024);
      assert.equal(attachment.preservationStatus, 'export-copy-pending-verification');
      const offset = attachment.totalBytes - 16;
      const tailChunk = rpc('command-center.v1.histories.attachment-read', { schemaVersion: 1, historyId: item.historyId,
        messageId: firstId, attachmentId: attachment.attachmentId, offset, observedRevision: attachment.revision });
      assert.ok(Buffer.from(tailChunk.contentBase64, 'base64').equals(Buffer.alloc(16, 39)));
      assert.equal(tailChunk.complete, true);
      verifiedChunks++;
      assert.equal(JSON.parse(page.messages[0].detailsJson).unavailableAttachments.length, 1);
      const member = path.join(sourceOptions.root, 'encrypted', 'fictional-encrypted.json');
      await rename(member, member + '.withdrawn');
      assert.throws(() => readPage(0), /Gateway request failed/);
      assert.equal(rpc('command-center.v1.histories.list', { schemaVersion: 1 }).histories.length, catalog.histories.length - 1);
    }
  }
  assert.equal(observed.size, 2);
  const attention = rpc('command-center.v1.attention.list', { schemaVersion: 1 });
  assert.equal(attention.episodes.length, 0);
  assert.equal(attention.inProgress.length, 0);
  console.log(JSON.stringify({ isolatedGateway: true, threads: receipts.length, sourceRecords: total,
    oneOpaqueAnchorPerThread: true, sourceFormatsOpened: observed.size, exactFirstAndDeepPages: true,
    verifiedLargeAttachmentChunks: verifiedChunks, historicalAttention: 0 }));
} else {
  assert.fail('Unknown archive rehearsal mode');
}
