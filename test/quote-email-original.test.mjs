import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createGraphMailboxReader } from '../src/open-loops/graph-mailbox-reader.mjs';
import { createTopicMailbox } from '../src/open-loops/topic-mailbox.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';

const topicId = 'paper-canopy';
const principalId = 'paper-reader';
const binding = { id: 'demo-account', mailboxId: 'demo-mailbox', principalId, topicIds: [topicId],
  folders: [{ id: 'Inbox' }, { id: 'Archive' }], accessTokenFile: 'fixture' };
const scope = { accountBinding: binding.id, folders: ['Inbox'], sinceUtc: '2030-03-01T00:00:00Z',
  beforeUtc: '2030-03-08T00:00:00Z', maxMessages: 1, batchKind: 'bounded' };
const original = { id: 'Quote_19', changeKey: 'Draft_A', isDraft: false, parentFolderId: 'Inbox',
  receivedDateTime: '2030-03-02T15:00:00Z', lastModifiedDateTime: '2030-03-02T15:01:00Z',
  subject: 'Canvas quote', from: { emailAddress: { address: 'fern@example.invalid' } },
  body: { contentType: 'text', content: 'Fictional linen quote 🌱.' },
  webLink: 'https://outlook.office.com/mail/inbox/id/Quote_19' };
const bytes = Buffer.from('Fictional quote for twelve shells');
const attachment = { id: 'File_19', revision: revisionForBytes(bytes) };
const otherBytes = Buffer.from('Alternate valid file');
const otherFile = { id: 'File_20', revision: revisionForBytes(otherBytes) };

async function setup(t, withFile = true, beforeAcceptance) {
  const dir = await mkdtemp(join(tmpdir(), 'fictional-quote-'));
  let metadata = openCommandCenterMetadataService({ stateDir: dir });
  t.after(async () => { metadata.close(); await rm(dir, { recursive: true, force: true }); });
  metadata.createTopic({ topicId, lifecycle: 'active', paraCategory: 'project' });
  const state = { binding: structuredClone(binding), mail: structuredClone(original), account: binding.mailboxId,
    active: true, requests: [], bytes, info: { id: attachment.id, isInline: false, size: bytes.length,
      '@odata.type': '#microsoft.graph.fileAttachment' } };
  const reader = createGraphMailboxReader({
    loadAccessToken: async () => 'fictional.access',
    async fetchGraph(url, options) {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.match(options.headers.prefer, /ImmutableId/);
      assert.equal(url.origin, 'https://graph.microsoft.com');
      state.requests.push(url.pathname);
      if (url.pathname === '/v1.0/me') return Response.json({ id: state.account });
      const base = '/v1.0/me/mailFolders/' + state.mail.parentFolderId + '/messages/' + original.id;
      if (url.pathname === base) {
        if (state.invalidBytes) return new Response(Buffer.concat([
          Buffer.from(JSON.stringify(state.mail).split('🌱')[0]), Buffer.from([0xff]),
          Buffer.from(JSON.stringify(state.mail).split('🌱')[1])
        ]));
        return Response.json(state.mail);
      }
      if (url.pathname === base + '/attachments/' + otherFile.id) {
        return Response.json({ ...state.info, id: otherFile.id, size: otherBytes.length });
      }
      if (url.pathname === base + '/attachments/' + otherFile.id + '/$value') return new Response(otherBytes);
      if (url.pathname === base + '/attachments/' + attachment.id) return Response.json(state.info);
      if (url.pathname === base + '/attachments/' + attachment.id + '/$value') {
        state.onDownload?.();
        return new Response(state.bytes);
      }
      return new Response(null, { status: 404 });
    }
  });
  const chosen = withFile ? attachment.id : undefined;
  const owner = quoteAttachmentId => createTopicMailbox({ metadata, reader, topicId, principalId, quoteAttachmentId, getBindings: () => [state.binding],
    current() { if (!state.active) throw new Error('Access revoked'); } });
  const selection = { scope, message: { externalId: original.id, version: original.changeKey } };
  const review = await owner(chosen).review(selection);
  assert.deepEqual(review.quoteAttachment, withFile ? attachment : undefined);
  const record = { ...selection, reviewDigest: review.reviewDigest, topicRevision: review.topicRevision,
    outcome: { kind: 'quote', caseId: 'Fictional case 19', amount: 1200, deadlineAt: null } };
  if (beforeAcceptance) {
    await beforeAcceptance({ state, owner, selection, record });
    return;
  }
  const result = await owner(chosen).record(record);
  state.record = ({ attachmentId = chosen, ...options } = {}) => owner(attachmentId).record({ ...record, ...options });
  state.review = ({ attachmentId }) => owner(attachmentId).review(selection);
  metadata.close();
  metadata = openCommandCenterMetadataService({ stateDir: dir });
  const observationId = result.observationId;
  state.requests = [];
  state.evidence = () => metadata.getOpenLoopObservation(observationId);
  state.read = options => owner().readQuoteOriginal({ scope, attachment, observationId, ...options });
  return state;
}

test('an accepted quote reopens after SQLite restart; both folders remain required after a move', async t => {
  const s = await setup(t);
  const stored = s.evidence();
  const email = await s.read({ attachment: null });
  assert.equal(email.text, original.body.content);
  assert.equal(email.sender, 'fern@example.invalid');
  assert.ok(!s.requests.some(url => url.includes('attachments')));
  s.mail.parentFolderId = 'Archive';
  const moved = { scope: { ...scope, folders: ['Archive'] } };
  const quote = await s.read(moved);
  assert.equal(quote.text, original.body.content);
  assert.equal(quote.externalId, original.id);
  assert.equal(quote.version, original.changeKey);
  assert.deepEqual(quote.attachment, { ...attachment, bytes });
  assert.deepEqual(s.evidence(), stored);
  assert.doesNotMatch(JSON.stringify(stored), /Fictional linen|twelve shells/);
  s.binding.folders = [{ id: 'Archive' }];
  const count = s.requests.length;
  await assert.rejects(s.read(moved));
  assert.equal(s.requests.length, count);
});

test('no caller-supplied original, unauthorized folder, substituted identity, corrupt text or changed revision', async t => {
  const s = await setup(t);
  await assert.rejects(s.read({ observationId: 'not-admitted' }));
  await assert.rejects(s.read({ externalId: 'not-admitted' }));
  await assert.rejects(s.read({ scope: { ...scope, folders: ['Personal'] } }));
  await assert.rejects(s.read({ attachment: { ...attachment, id: '../other' } }));
  assert.equal(s.requests.length, 0);
  s.account = 'other';
  await assert.rejects(s.read(), { code: 'unauthenticated' });
  s.account = binding.mailboxId;
  for (const change of [{ id: 'other' }, { changeKey: 'changed' }, { isDraft: true },
    { parentFolderId: 'Personal' }, { body: { contentType: 'html', content: '<b>wrong</b>' } }]) {
    s.mail = { ...original, ...change };
    await assert.rejects(s.read());
  }
  s.mail = structuredClone(original);
  s.invalidBytes = true;
  await assert.rejects(s.read());
  assert.ok(!s.requests.some(url => url.includes('attachments')));
});

test('refuses the wrong file, an oversized body and stale authority during download', async t => {
  const s = await setup(t);
  const info = s.info;
  for (const change of [{ id: 'Other' }, { isInline: true }, { '@odata.type': '#microsoft.graph.itemAttachment' },
    { size: 2 * 1024 * 1024 + 1 }]) {
    s.info = { ...info, ...change };
    await assert.rejects(s.read());
  }
  assert.ok(!s.requests.some(url => url.endsWith('$value')));
  s.info = info;
  s.bytes = Buffer.alloc(bytes.length, 42);
  await assert.rejects(s.read());
  s.bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
  await assert.rejects(s.read());
  s.bytes = bytes;
  s.onDownload = () => { s.mail.changeKey = 'changed-during-read'; };
  await assert.rejects(s.read());
  s.mail = structuredClone(original);
  s.onDownload = () => { s.binding.mailboxId = 'other'; };
  await assert.rejects(s.read(), { code: 'unauthenticated' });
  s.binding = structuredClone(binding);
  s.onDownload = () => { s.active = false; };
  await assert.rejects(s.read(), /Access revoked/);
});

test('a valid second file on the same message cannot replace the accepted attachment', async t => {
  const s = await setup(t);
  await assert.rejects(s.read({ attachment: otherFile }));
  assert.deepEqual(s.requests, []);
});

test('receipt replay stays bound to the originally reviewed file and bytes', async t => {
  const s = await setup(t);
  const accepted = s.evidence();
  assert.equal((await s.record()).disposition, 'duplicate');
  await assert.rejects(s.record({ attachmentId: otherFile.id }), { code: 'conflict' });
  const alternate = await s.review({ attachmentId: otherFile.id });
  assert.deepEqual(alternate.quoteAttachment, otherFile);
  await assert.rejects(s.record({ attachmentId: otherFile.id, reviewDigest: alternate.reviewDigest }), { code: 'conflict' });
  s.bytes = Buffer.alloc(bytes.length, 53);
  await assert.rejects(s.record(), { code: 'conflict' });
  assert.deepEqual(s.evidence(), accepted);
});

test('legacy message-only evidence can reopen text but never gain attachment rights', async t => {
  const s = await setup(t, false);
  await assert.rejects(s.read(), { code: 'not-found' });
  assert.deepEqual(s.requests, []);
  assert.equal((await s.read({ attachment: null })).text, original.body.content);
});

test('an identically named account cannot reuse a review after physical mailbox reassignment', async t => {
  const s = await setup(t);
  s.binding.mailboxId = 'changed-physical-owner';
  s.account = s.binding.mailboxId;
  await assert.rejects(s.record(), { code: 'conflict' });
  s.requests = [];
  await assert.rejects(s.read(), { code: 'not-found' });
  assert.deepEqual(s.requests, []);
});

test('message-only acceptance requires the physical account that produced the review', async t => {
  await setup(t, false, async ({ state, owner, record }) => {
    state.binding.mailboxId = 'another-account';
    state.account = state.binding.mailboxId;
    await assert.rejects(owner().record(record), { code: 'conflict' });
  });
});

test('ordinary bridge input cannot opt into attachment access', async t => {
  await setup(t, false, async ({ state, owner, selection, record }) => {
    state.requests = [];
    await assert.rejects(owner().review({ ...selection, attachmentId: attachment.id }), { code: 'invalid-request' });
    await assert.rejects(owner().record({ ...record, attachmentId: attachment.id }), { code: 'invalid-request' });
    assert.deepEqual(state.requests, []);
  });
});
