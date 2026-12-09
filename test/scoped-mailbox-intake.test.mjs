import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createScopedMailboxIntake } from '../src/open-loops/scoped-mailbox-intake.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';

const topicId = 'fictional-maintenance-topic';
const scope = { accountBinding: 'fictional-mailbox', folders: ['inbox'], sinceUtc: '2026-10-01T00:00:00Z',
  beforeUtc: '2026-11-01T00:00:00Z', maxMessages: 5, batchKind: 'canary' };
const providerCase = 'fictional-support-123';

function record(externalId, occurredAt, accepted, overrides = {}) {
  return { externalId, version: 'fixture-v1', accountBinding: scope.accountBinding, folder: 'inbox', system: 'fictional-mail',
    occurredAt, observedAt: '2026-10-26T00:00:00.000Z', summary: `Fictional message ${externalId}`, evidenceSelectors: ['body:1'],
    ...(accepted ? { accepted: { topicId, caseId: providerCase, ...accepted } } : {}), ...overrides };
}

function fixtureMailbox(records) {
  const messages = new Map(records.map(value => [value.externalId, value]));
  let admitted = true;
  let hold;
  return {
    invalidate() { admitted = false; },
    pause() { hold = Promise.withResolvers(); return hold; },
    async readExact(selected, identity) {
      assert.equal(selected.accountBinding, scope.accountBinding);
      if (hold) await hold.promise;
      return messages.get(identity.externalId);
    },
    isCurrent(selected, identity, target) {
      return admitted && selected.accountBinding === scope.accountBinding && target.topicId === topicId && messages.has(identity.externalId);
    }
  };
}

async function useMetadata(run) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'life-mailbox-'));
  const options = { stateDir, capabilities: { notes: true } };
  let metadata = openCommandCenterMetadataService(options);
  metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
  const reopen = () => { metadata.close(); metadata = openCommandCenterMetadataService(options); return metadata; };
  try { await run(metadata, reopen, stateDir); }
  finally { metadata.close(); await rm(stateDir, { recursive: true, force: true }); }
}

const select = (workflow, externalId, version = 'fixture-v1', options = {}) => workflow.intake({ scope, topicId, message: { externalId, version }, ...options });

test('one supplier case moves from Waiting to a quote decision without a duplicate or overwritten accepted choice', () => useMetadata(async (metadata, reopen) => {
  const source = [
    record('support', '2026-10-10T00:00:00Z', { kind: 'support-waiting' }),
    record('quote-new', '2026-10-15T00:00:00Z', { kind: 'quote', requiresDecision: true, amount: 80000, currency: 'AUD', deadlineAt: '2026-10-30T00:00:00Z' }),
    record('quote-delayed', '2026-10-12T00:00:00Z', { kind: 'quote', requiresDecision: true, amount: 72000, currency: 'AUD' }),
    record('quote-after-decision', '2026-10-23T00:00:00Z', { kind: 'quote', requiresDecision: true, amount: 85000, currency: 'AUD' })
  ];
  const mailbox = fixtureMailbox(source);
  let workflow = createScopedMailboxIntake({ mailbox, metadata });
  const waiting = await select(workflow, 'support');
  assert.equal(waiting.loop.state, 'waiting');
  assert.equal(metadata.getQuietAttentionInbox({ now: '2026-10-26T01:00:00Z' }).waiting.length, 1);
  const quote = await select(workflow, 'quote-new');
  assert.equal(quote.loop.loopId, waiting.loop.loopId);
  assert.equal(quote.loop.state, 'decision-needed');
  assert.equal(quote.loop.amount, 80000);
  assert.equal(metadata.getQuietAttentionInbox({ now: '2026-10-26T01:00:00Z' }).attention[0].reason, 'decision-requested');
  const late = await select(workflow, 'quote-delayed');
  assert.equal(late.loop.amount, 80000);
  assert.equal(late.loop.dueAt, '2026-10-30T00:00:00Z');
  metadata.reconcileOpenLoop({ schemaVersion: 1, logicalOperationId: 'fictional-decision', expectedRevision: late.loop.revision,
    loop: { ...late.loop, state: 'resolved', revision: late.loop.revision + 1 }, updatedAt: '2026-10-24T00:00:00Z' });
  metadata = reopen();
  workflow = createScopedMailboxIntake({ mailbox, metadata });
  assert.equal((await select(workflow, 'quote-delayed')).disposition, 'duplicate');
  const newer = await select(workflow, 'quote-after-decision');
  assert.equal(newer.loop.state, 'resolved');
  assert.equal(newer.loop.amount, 80000);
  assert.equal(newer.observation.source.externalId, 'quote-after-decision');
  assert.equal(newer.observation.facts.amount, 85000);
  assert.equal(metadata.listOpenLoops().length, 1);
  assert.equal(metadata.listOpenLoopObservations().length, 4);
}));

test('keeps unmatched mail and confirmed appointment evidence separate from actionable work', () => useMetadata(async metadata => {
  const mailbox = fixtureMailbox([
    record('unmatched', '2026-10-21T00:00:00Z', { topicId: 'different-topic', kind: 'quote', requiresDecision: true }),
    record('booking', '2026-10-22T00:00:00Z', { kind: 'appointment-confirmed', appointmentId: 'fictional-booking-89', appointmentAt: '2026-11-02T04:15:00Z' })
  ]);
  const workflow = createScopedMailboxIntake({ mailbox, metadata });
  const unfiled = await select(workflow, 'unmatched');
  assert.equal(unfiled.association, 'unmatched');
  assert.equal(unfiled.observation.topicId, undefined);
  assert.equal(unfiled.observation.type, 'general');
  const booked = await select(workflow, 'booking');
  assert.equal(booked.observation.type, 'appointment');
  assert.equal(booked.observation.facts.supplierEvent.appointmentAt, '2026-11-02T04:15:00Z');
  assert.equal(booked.observation.entityRefs[0].id, 'fictional-booking-89');
  assert.equal(booked.loop, null);
  assert.equal(metadata.listOpenLoops().length, 0);
}));

test('publishes the exact retained Note revision or rejects the whole supplier observation', () => useMetadata(async metadata => {
  const note = { referenceId: 'fictional-support-note', path: 'Inbox/fictional-supplier.md', revision: `sha256:${'a'.repeat(64)}` };
  metadata.createSourceReference({ version: 1, referenceId: note.referenceId, topicId, sourceSystem: 'obsidian', sourceKind: 'note',
    externalSourceId: 'fictional-note-identity', observedRevision: note.revision });
  const mailbox = fixtureMailbox([
    record('quote-with-note', '2026-10-20T00:00:00Z', { kind: 'quote', requiresDecision: true, supportingNote: note }),
    record('quote-with-stale-note', '2026-10-21T00:00:00Z', { kind: 'quote', requiresDecision: true, supportingNote: { ...note, revision: `sha256:${'b'.repeat(64)}` } })
  ]);
  const workflow = createScopedMailboxIntake({ mailbox, metadata });
  const result = await select(workflow, 'quote-with-note');
  assert.equal(result.observation.facts.sourceReferenceId, note.referenceId);
  assert.equal(result.observation.facts.sourcePath, note.path);
  assert.equal(result.observation.facts.sourceReferenceVersion, note.revision);
  await assert.rejects(select(workflow, 'quote-with-stale-note'), { code: 'open-loop-supplier-evidence-stale' });
  assert.equal(metadata.getOpenLoop(result.loop.loopId).revision, 1);
  assert.equal(metadata.listOpenLoopObservations().length, 1);
}));

test('refuses an unavailable message, replaced version, wrong folder and revoked in-flight mailbox grant', () => useMetadata(async metadata => {
  const mailbox = fixtureMailbox([record('selected', '2026-10-10T00:00:00Z', { kind: 'support-waiting' }),
    record('outside', '2026-10-11T00:00:00Z', { kind: 'support-waiting' }, { folder: 'archive' })]);
  const workflow = createScopedMailboxIntake({ mailbox, metadata });
  await assert.rejects(select(workflow, 'missing'), { code: 'mailbox-message-unavailable' });
  await assert.rejects(select(workflow, 'selected', 'fixture-v0'), { code: 'mailbox-message-replaced' });
  await assert.rejects(select(workflow, 'outside'), { code: 'mailbox-scope-mismatch' });
  const hold = mailbox.pause();
  const reading = select(workflow, 'selected');
  mailbox.invalidate();
  hold.resolve();
  await assert.rejects(reading, { code: 'mailbox-admission-stale' });
  assert.deepEqual(metadata.listOpenLoops(), []);
  assert.deepEqual(metadata.listOpenLoopObservations(), []);
}));

test('the same provider ID in two mailboxes has distinct source observations and case identity', () => useMetadata(async metadata => {
  const original = record('shared-inbox-id', '2026-10-10T00:00:00Z', { kind: 'support-waiting' });
  const otherScope = { ...scope, accountBinding: 'fictional-second-mailbox' };
  const mailbox = { async readExact(selected) { return { ...original, accountBinding: selected.accountBinding }; }, isCurrent() { return true; } };
  const workflow = createScopedMailboxIntake({ mailbox, metadata });
  const first = await select(workflow, original.externalId);
  const second = await select(workflow, original.externalId, original.version, { scope: otherScope });
  assert.equal(first.observation.source.externalId, second.observation.source.externalId);
  assert.notEqual(first.observation.source.system, second.observation.source.system);
  assert.notEqual(first.loop.loopId, second.loop.loopId);
  assert.equal(metadata.listOpenLoops().length, 2);
}));

test('a process terminated before returning its response replays the durable email receipt', { timeout: 30000 }, () => useMetadata(async (metadata, _reopen, stateDir) => {
  const source = record('lost-reply', '2026-10-10T00:00:00Z', { kind: 'support-waiting' });
  const ownerModule = new URL('../src/open-loops/scoped-mailbox-intake.mjs', import.meta.url).href;
  const storageModule = new URL('../src/metadata/service.mjs', import.meta.url).href;
  const program = `
    import {createScopedMailboxIntake} from ${JSON.stringify(ownerModule)};
    import {openCommandCenterMetadataService} from ${JSON.stringify(storageModule)};
    const input = ${JSON.stringify({ scope, topicId, message: { externalId: source.externalId, version: source.version } })};
    const source = ${JSON.stringify(source)};
    const metadata = openCommandCenterMetadataService({stateDir: process.argv[1]});
    const workflow = createScopedMailboxIntake({metadata,mailbox:{readExact:async()=>source,isCurrent:()=>true}});
    await workflow.intake(input);
    process.send('committed');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program, stateDir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    await Promise.race([once(child, 'message'), exited.then(result => { throw new Error(`Mailbox worker exited before commit: ${result}`); })]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  const replay = await select(createScopedMailboxIntake({ mailbox: fixtureMailbox([source]), metadata }), source.externalId);
  assert.equal(replay.disposition, 'duplicate');
  assert.equal(replay.loop.revision, 1);
  assert.equal(metadata.listOpenLoopObservations().length, 1);
}));
