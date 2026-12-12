import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';
import { previewAttentionPlan } from '../src/attention/plan-preview-tool.mjs';
import { withAttentionPlanNotes } from '../src/open-loops/attention-plan-notes.mjs';
import { getAttentionOutcomeTarget, normalizeAttentionOutcome, publishAttentionPoolLog, withPreparedAttentionPoolLog } from '../src/open-loops/attention-plan-outcome.mjs';
import { readPoolLog } from '../src/native-ui/pool-log-format.mjs';
import { prepareTopicSearchSnapshot, publishTopicSearchSnapshot } from '../src/search/rebuild.mjs';
import { createTopicSearchService } from '../src/search/service.mjs';
import { createCurrentTopicNoteRecallPolicy, topicContextLimits } from '../src/search/context.mjs';
import { currentTopicNoteRecallToolFactory } from '../src/search/tool.mjs';
import { revisionForBytes } from '../src/sources/reference.mjs';
import { installHostFileAccessFixture } from './support/host-file-access-fixture.mjs';
import { enrollFixtureFolder } from './support/note-folder-fixture.mjs';
import { verifyInstalledRecallEvidence, assertNotesQualificationReceipt } from './support/notes-installed-journey.mjs';

const release = installHostFileAccessFixture();
test.after(release);
const fsSafeRootFactory = async rootDir => ({ rootDir, rootReal: rootDir, resolve: async relative => path.join(rootDir, relative), open: async relative => ({ handle: await (await import('node:fs/promises')).open(path.join(rootDir, relative), 'r') }) });
async function fixture(run, { count = 2, crlf = false, beforePathIo, withProjection = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cc-note-recall-'));
  const stateDir = path.join(root, 'state');
  const metadata = { ...openCommandCenterMetadataService({ stateDir, capabilities: { notes: true, sessions: true, search: true } }) };
  let sources, search;
  try {
    const notes = [];
    for (const topicId of ['topic-one', 'topic-two']) {
      const folder = path.join(root, topicId);
      await mkdir(path.join(folder, 'nested'), { recursive: true });
      metadata.createTopic({ topicId, paraCategory: 'project', lifecycle: 'active' });
      metadata.createSourceReference({ version: 1, referenceId: `folder:${topicId}`, topicId, sourceSystem: 'obsidian', sourceKind: 'note_folder', externalSourceId: folder, observedRevision: null });
      await enrollFixtureFolder(metadata, `folder:${topicId}`, folder);
      for (let index = 0; index < count; index++) {
        const notePath = index === 0 ? 'shared.md' : `nested/note-${index}.md`;
        const text = `# Recall ${index}${crlf ? '\r\n' : '\n'}alpha shared ${topicId} ${'bounded text '.repeat(50)}`;
        await writeFile(path.join(folder, notePath), text);
        const revision = revisionForBytes(Buffer.from(text));
        const sourceReference = metadata.createSourceReference({ version: 1, referenceId: `note:${topicId}:${index}`, topicId, sourceSystem: 'obsidian', sourceKind: 'note', externalSourceId: `${folder}/${notePath}`, observedRevision: revision });
        notes.push({ kind: 'note', topicId, sourceReference, folderReferenceId: `folder:${topicId}`, path: notePath, heading: `Recall ${index}`, revision, text: text.replaceAll('\r\n', '\n').trim(), provenance: 'native' });
      }
    }
    const sessionKey = 'agent:main:fictional-recall';
    metadata.createSourceReference({ version: 1, referenceId: 'session:recall', topicId: 'topic-one', sourceSystem: 'openclaw', sourceKind: 'session', externalSourceId: sessionKey, observedRevision: null });
    metadata.setSessionState({ referenceId: 'session:recall', sessionId: 'fictional-incarnation', status: 'open', isPrimary: true });
    if (withProjection) {
      const prepared = await prepareTopicSearchSnapshot({ stateDir, metadata, topicIds: ['topic-one', 'topic-two'], authoritativeSources: { readTopicSnapshot: async ({ topicId }) => ({ note: { notes: notes.filter(note => note.topicId === topicId), sourceRevision: `fixture:${topicId}` }, conversation: { conversations: [], sourceRevision: 'empty' }, notes: notes.filter(note => note.topicId === topicId), conversations: [] }) } });
      await publishTopicSearchSnapshot({ stateDir, metadata, prepared });
    }
    sources = createAuthoritativeSourceService({ metadata, capabilities: { notes: true }, fsSafeRootFactory, beforePathIo, noteRecoveryEffects: false });
    search = createTopicSearchService({ stateDir, metadata, sourceService: sources });
    const policy = createCurrentTopicNoteRecallPolicy({ metadata, searchService: search });
    const context = { sessionKey, sessionId: 'fictional-incarnation' };
    const tool = currentTopicNoteRecallToolFactory(policy)(context);
    await run({ metadata, sources, search, policy, tool, context, root, notes });
  } finally { search?.close(); sources?.close(); metadata.close(); await rm(root, { recursive: true, force: true }); }
}

test('public recall tool returns fresh root/shared and nested Notes from only the trusted Topic', async () => {
  await fixture(async ({ tool, notes, search }) => {
    const response = await tool.execute('recall', { query: 'alpha' });
    assert.equal(response.details.status, 'available');
    assert.equal(response.details.groups.notes.length, 2);
    assert.equal(response.details.groups.conversations.length, 0);
    const evidenceBasis = { topicId: 'topic-one', noteTextByReference: new Map(notes.filter(note => note.topicId === 'topic-one').map(note => [note.sourceReference.referenceId, { text: note.text, revision: note.revision, path: note.path }])) };
    verifyInstalledRecallEvidence(response.details, evidenceBasis);
    for (const mutate of [
      value => { value.currentTopic.topicId = 'topic-two'; },
      value => { value.retrievedTopic.topicId = 'topic-two'; },
      value => { value.groups.notes[0].sourceReference.topicId = 'topic-two'; },
      value => { value.groups.notes[0].navigation.topicId = 'topic-two'; },
      value => { value.groups.notes[0].citation.start = -1; },
      value => { value.groups.notes[0].citation.start = 0.5; },
      value => { value.groups.notes[0].citation.end = Number.MAX_SAFE_INTEGER; }
    ]) {
      const tampered = structuredClone(response.details); mutate(tampered);
      assert.throws(() => verifyInstalledRecallEvidence(tampered, evidenceBasis), { name: 'AssertionError' });
    }
    for (const item of response.details.groups.notes) {
      assert.equal(item.originatingTopic.topicId, 'topic-one');
      const note = notes.find(note => note.sourceReference.referenceId === item.sourceReference.referenceId);
      assert.equal(note.text.slice(item.citation.start, item.citation.end), item.excerpt);
      assert.equal(item.citation.revision, item.navigation.observedRevision);
      const opened = await search.navigate(item.navigation);
      assert.equal(opened.revision, item.citation.revision);
    }
    for (const params of [{ query: 'alpha', targetTopicId: 'topic-two' }, { query: 'alpha', sessionId: 'forged' }, { query: 'alpha', crossTopicBasis: 'task-necessity' }]) await assert.rejects(tool.execute('invalid', params), error => error.code === 'invalid-request');
  });
});

test('CRLF citation offsets preserve exact original bytes and existing navigation', async () => {
  await fixture(async ({ tool, search }) => {
    const response = await tool.execute('recall', { query: 'alpha' });
    assert.equal(response.details.status, 'available');
    for (const item of response.details.groups.notes) {
      const opened = await search.navigate(item.navigation);
      assert.equal(opened.text.slice(item.citation.start, item.citation.end), item.excerpt);
    }
  }, { crlf: true });
});

test('plan links bind the exact Topic Note and heading and refuse a file changed during card commit', async () => {
  await fixture(async ({ metadata, sources, root, notes }) => {
    const note = notes.find(item => item.topicId === 'topic-one');
    const original = path.join(root, note.topicId, note.path);
    const originalBytes = await readFile(original);
    const source = { referenceId: note.sourceReference.referenceId, observedRevision: note.revision, heading: note.heading };
    const draft = { planId: 'fictional-pool-plan', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'retest', title: 'Retest the fictional pool', completionCondition: 'Record the observed result.',
        due: { kind: 'none' }, reminder: { kind: 'none' }, note: source }
    ] };
    const before = { operations: metadata.listOperations(), references: metadata.listSourceReferences(), loops: metadata.listOpenLoops() };
    const owners = { topicId: note.topicId, metadata, sources, assertCurrent() {} };
    const preview = previewAttentionPlan(draft, Date.now());
    const review = await withAttentionPlanNotes(preview.steps, owners, ({ links }) => links.get('retest'));
    assert.deepEqual(review, { kind: 'note', ...source, name: 'shared.md' });
    assert.deepEqual(metadata.listSourceReferences(), before.references);
    assert.deepEqual(metadata.listOperations(), before.operations);
    const other = notes.find(item => item.topicId === 'topic-two');
    await assert.rejects(withAttentionPlanNotes([{ ...draft.steps[0], note: { ...source, referenceId: other.sourceReference.referenceId } }], owners,
      () => assert.fail('Foreign Note reached review.')), { code: 'source-recovery' });
    await assert.rejects(withAttentionPlanNotes([{ ...draft.steps[0], note: { ...source, heading: 'Unknown section' } }], owners,
      () => assert.fail('Missing heading reached review.')), { code: 'conflict' });
    const confirmation = { draft, previewDigest: preview.previewDigest, logicalOperationId: 'fictional-pool-plan-confirmed' };
    const authority = { ...owners, principalId: 'fictional-operator', referenceId: 'session:recall', sessionId: 'fictional-incarnation', expectedTopicRevision: 0 };
    assert.throws(() => metadata.confirmAttentionPlanCards(confirmation, authority), { code: 'unauthenticated' });
    const confirm = ({ links, assertNotesCurrent }) => metadata.confirmAttentionPlanCards(confirmation, { ...authority, noteLinks: links, assertNotesCurrent });
    await assert.rejects(withAttentionPlanNotes(draft.steps, owners, async prepared => {
      await writeFile(original, `${note.text}\n## An intervening edit`);
      return confirm(prepared);
    }), { code: 'conflict' });
    assert.deepEqual(metadata.listOpenLoops(), before.loops);
    await writeFile(original, originalBytes);
    const receipt = await withAttentionPlanNotes(draft.steps, owners, confirm);
    assert.deepEqual(receipt.steps[0].note, review);
    const [loop] = metadata.listOpenLoops();
    assert.deepEqual(metadata.getOpenLoopObservation(loop.evidenceObservationIds[0]).facts.linkedNote, review);
    assert.deepEqual(await withAttentionPlanNotes(draft.steps, owners, confirm), receipt);
    assert.equal(metadata.listOpenLoops().length, 1);

    const duplicateHeading = `${originalBytes.toString('utf8')}\n# ${note.heading}\nFictional duplicate section.\n`;
    await writeFile(original, duplicateHeading);
    const duplicateRevision = revisionForBytes(Buffer.from(duplicateHeading));
    metadata.observeSourceReference({ referenceId: source.referenceId, observedRevision: duplicateRevision });
    await assert.rejects(withAttentionPlanNotes([{ ...draft.steps[0], note: { ...source, observedRevision: duplicateRevision } }], owners,
      () => assert.fail('Ambiguous heading reached review.')), { code: 'conflict' });
    await rm(original);
    assert.deepEqual(metadata.getAttentionPlanConfirmationReceipt(confirmation, authority), receipt);
    assert.deepEqual(metadata.confirmAttentionPlanCards(confirmation, authority), receipt);
    await assert.rejects(withAttentionPlanNotes([{ ...draft.steps[0], note: { ...source, observedRevision: duplicateRevision } }], owners,
      () => assert.fail('Deleted Note reached review.')), error => ['not-found', 'source-recovery'].includes(error.code));
  }, { count: 1, withProjection: false });
});

test('linked Pool Log outcomes preserve no-dose checks and confirmed treatment through lost save receipts', async () => {
  await fixture(async ({ metadata, sources, root, notes }) => {
    const source = notes.find(item => item.topicId === 'topic-one');
    const filename = path.join(root, source.topicId, source.path);
    const text = '# Fictional Pool\n\n## Observations\n\n```pool-log\n```\n';
    await writeFile(filename, text);
    const observedRevision = revisionForBytes(Buffer.from(text));
    metadata.observeSourceReference({ referenceId: source.sourceReference.referenceId, observedRevision });
    const note = { referenceId: source.sourceReference.referenceId, observedRevision, heading: 'Observations' };
    const draft = { planId: 'fictional-pool-outcomes', timeZone: 'Australia/Brisbane', steps: ['check', 'treatment'].map(stepId => ({
      stepId, title: `Fictional pool ${stepId}`, completionCondition: 'Record the owner’s observation.', due: { kind: 'none' }, reminder: { kind: 'none' }, note
    })) };
    const owners = { topicId: source.topicId, metadata, sources, expectedTopicRevision: 0, assertCurrent() {} };
    const authority = { ...owners, principalId: 'fictional-operator', referenceId: 'session:recall', sessionId: 'fictional-incarnation' };
    const preview = previewAttentionPlan(draft, Date.now());
    const confirmed = await withAttentionPlanNotes(preview.steps, owners, ({ links, assertNotesCurrent }) => metadata.confirmAttentionPlanCards({
      draft, previewDigest: preview.previewDigest, logicalOperationId: 'fixture-pool-outcomes-confirmed'
    }, { ...authority, noteLinks: links, assertNotesCurrent }));
    const checkId = '98aa17ed-638a-4234-9eef-20d80c2f8c83';
    const treatmentId = 'a9a6c19b-bdfd-47ac-801c-80d3e7172a65';
    const at = new Date(Date.now() - 60_000).toISOString();
    const save = async (step, logicalOperationId, report) => {
      const outcome = normalizeAttentionOutcome(report, logicalOperationId);
      const input = { loopId: step.loopId, expectedRevision: step.revision, expectedTopicRevision: 0, logicalOperationId, outcome };
      const target = getAttentionOutcomeTarget(step.loopId, authority, metadata);
      const receipt = await withPreparedAttentionPoolLog(target, outcome, logicalOperationId, owners, (poolIntent, assertNoteCurrent) =>
        metadata.recordAttentionPlanOutcome(input, { ...authority, assertNoteCurrent }, poolIntent));
      return { input, receipt };
    };
    const check = await save(confirmed.steps[0], checkId, { kind: 'checked-no-action', detail: 'Fictional readings independently verified.',
      pool: { kind: 'check', at, observedRevision, readings: 'Fictional observation', additions: [] } });
    assert.equal(metadata.getOpenLoop(check.receipt.loopId).state, 'resolved');
    assert.equal(readPoolLog(await readFile(filename, 'utf8')).entries.length, 0);
    const lost = await publishAttentionPoolLog(check.receipt, { ...owners, sources: { async poolLogNativeEdit(...args) {
      const saved = await sources.poolLogNativeEdit(...args);
      assert.equal(saved.status, 'applied');
      throw new Error('Fictional response lost after Pool Log commit');
    } } });
    assert.equal(lost.poolLog.status, 'unknown');
    const reopened = openCommandCenterMetadataService({ stateDir: path.join(root, 'state'), capabilities: { notes: true, sessions: true } });
    try {
      const exactReceipt = reopened.getAttentionPlanOutcomeReceipt(check.input, authority);
      const recovered = await publishAttentionPoolLog(exactReceipt, { ...owners, metadata: reopened, sources: { poolLogNativeEdit() { assert.fail('A witnessed Pool Log save must not run twice'); } } });
      assert.deepEqual(recovered.poolLog, { status: 'applied', revision: check.receipt.poolIntent.contentRevision, entryId: checkId });
      assert.equal('poolIntent' in recovered, false);
    } finally { reopened.close(); }
    const treatment = await save(confirmed.steps[1], treatmentId, { kind: 'done', detail: 'The owner confirmed this fictional addition.',
      pool: { kind: 'treatment', at, observedRevision: check.receipt.poolIntent.contentRevision,
        readings: 'Fictional follow-up reading', additions: [{ product: 'Fictional fixture product', amount: 1, unit: 'fixture units' }] } });
    const edited = `${await readFile(filename, 'utf8')}\nFictional intervening text.\n`;
    await writeFile(filename, edited);
    const freshRevision = revisionForBytes(Buffer.from(edited));
    metadata.observeSourceReference({ referenceId: note.referenceId, observedRevision: freshRevision });
    const stale = await publishAttentionPoolLog(treatment.receipt, owners);
    assert.equal(stale.poolLog.status, 'conflict');
    assert.equal(await readFile(filename, 'utf8'), edited);
    const pool = metadata.readAttentionPoolRecovery(treatment.input, authority);
    assert.equal(pool.originalId, treatmentId);
    assert.equal(metadata.readAttentionPoolRecovery(treatment.input, { ...authority, principalId: 'fictional-other-operator' }), null);
    const recovery = { loopId: treatment.input.loopId, logicalOperationId: '6af8b1c8-af43-47f9-a81f-dda9dffd15f4',
      originalId: treatmentId, supersedes: pool.retained.logicalOperationId, expectedRevision: pool.recorded.revision,
      expectedTopicRevision: 0, observedRevision: freshRevision };
    const target = getAttentionOutcomeTarget(recovery.loopId, authority, metadata);
    const recover = (command, preparedOutcome) => withPreparedAttentionPoolLog(target, preparedOutcome, command.logicalOperationId, owners,
      (prepared, assertNoteCurrent) => metadata.recordAttentionPoolRecovery(command, { ...authority, assertNoteCurrent }, prepared));
    const refreshed = { pool: { observedRevision: freshRevision, entry: pool.retained.poolLogEntry } };
    await assert.rejects(recover({ ...recovery, expectedRevision: recovery.expectedRevision + 1 }, refreshed), { code: 'conflict' });
    const accepted = await recover(recovery, refreshed);
    assert.equal(accepted.revision, stale.revision);
    assert.equal((await publishAttentionPoolLog(accepted, owners)).poolLog.status, 'applied');
    const replay = metadata.getAttentionPoolRecoveryReceipt(recovery, authority);
    assert.deepEqual(await publishAttentionPoolLog(replay, owners), await publishAttentionPoolLog(treatment.receipt, owners));
    assert.equal(metadata.getOpenLoop(recovery.loopId).revision, stale.revision);
    assert.ok((await readFile(filename, 'utf8')).includes('Fictional intervening text.'));
    const entries = readPoolLog(await readFile(filename, 'utf8')).entries;
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.find(row => row.id === checkId).additions, []);
    assert.deepEqual(entries.find(row => row.id === treatmentId).additions, [{ product: 'Fictional fixture product', amount: 1, unit: 'fixture units' }]);
    assert.throws(() => metadata.getAttentionPlanOutcomeReceipt({ ...check.input, outcome: { ...check.input.outcome, detail: 'Changed report' } }, authority), { code: 'open-loop-intent-mismatch' });
  }, { count: 1, withProjection: false });
});

test('recall respects eight excerpts, Unicode excerpt bounds and serialized output bounds', async () => {
  await fixture(async ({ tool }) => {
    const response = await tool.execute('recall', { query: 'alpha' });
    assert.equal(response.details.groups.notes.length, 8);
    assert.equal(response.details.truncation.notes, true);
    assert.ok(Buffer.byteLength(response.content[0].text) <= topicContextLimits.maxOutputBytes);
    assert.ok(response.details.groups.notes.every(item => Array.from(item.excerpt).length <= 320));
    await assert.rejects(tool.execute('invalid', { query: 'alpha', limit: 9 }));
  }, { count: 10 });
});

for (const race of ['reset', 'reassignment', 'folder-binding', 'folder-replacement', 'revision', 'permission', 'nested-permission', 'reference-removal', 'cancel']) {
  test(`recall rejects ${race} during an awaited second Note read`, async () => {
    let change;
    let reads = 0;
    await fixture(async ({ metadata, sources, root, tool }) => {
      const controller = new AbortController();
      let firstPath;
      const originalRead = sources.prepareNotesRecall.bind(sources);
      sources.prepareNotesRecall = async input => {
        const lease = await originalRead(input);
        firstPath ??= lease.note.path;
        return lease;
      };
      change = async () => {
        if (race === 'reset') metadata.setSessionState({ referenceId: 'session:recall', sessionId: 'replacement', status: 'open', isPrimary: true });
        if (race === 'reassignment') {
          // Deployed metadata forbids reassignment of an already linked Session;
          // model a host/owner successor at the read authority boundary.
          const original = metadata.listSourceReferences;
          metadata.listSourceReferences = id => original(id).map(reference => reference.referenceId === 'session:recall' ? { ...reference, topicId: 'topic-two' } : reference);
        }
        if (race === 'folder-binding') metadata.setSourceLocator({ referenceId: 'folder:topic-one', locator: path.join(root, 'topic-two'), observedRevision: 'replaced', ownership: 'external' });
        if (race === 'revision') await writeFile(path.join(root, 'topic-one', firstPath), 'changed');
        if (race === 'folder-replacement') { await rename(path.join(root, 'topic-one'), path.join(root, 'replaced-folder')); await mkdir(path.join(root, 'topic-one')); }
        if (race === 'nested-permission') await chmod(path.join(root, 'topic-one/nested'), 0o000);
        if (race === 'reference-removal') { const original = metadata.getSourceReference; metadata.getSourceReference = id => id.startsWith('note:') ? null : original(id); }
        if (race === 'permission') await chmod(path.join(root, 'topic-one'), 0o000);
        if (race === 'cancel') controller.abort(new Error('fixture cancelled'));
      };
      try {
        if (race === 'nested-permission') {
          let response;
          try { response = await tool.execute('recall', { query: 'alpha' }, controller.signal); }
          catch (error) { assert.ok(['source-recovery', 'EACCES'].includes(error.code)); assert.ok(firstPath.startsWith('nested/')); }
          if (response) { assert.equal(response.details.status, 'partial'); assert.ok(!firstPath.startsWith('nested/')); assert.ok(response.details.groups.notes.every(item => !item.navigation.path.startsWith('nested/'))); }
        } else await assert.rejects(tool.execute('recall', { query: 'alpha' }, controller.signal), error => race === 'cancel' ? error.message === 'fixture cancelled' : ['source-recovery', 'conflict', 'EACCES'].includes(error.code));
        assert.ok(reads >= 2, 'the second read boundary was reached');
      } finally {
        if (race === 'permission') await chmod(path.join(root, 'topic-one'), 0o700);
        if (race === 'nested-permission') await chmod(path.join(root, 'topic-one/nested'), 0o700);
      }
    }, { beforePathIo: async ({ operation }) => { if (operation === 'read' && ++reads === 2) await change(); } });
  });
}

test('publication remains fenced through the tool await and releases all leases', async () => {
  await fixture(async ({ metadata, policy, context }) => {
    let closed = false;
    const tool = currentTopicNoteRecallToolFactory({ retrieve: async input => {
      const publication = await policy.retrieve(input);
      queueMicrotask(() => metadata.setSessionState({ referenceId: 'session:recall', sessionId: 'after-read-reset', status: 'open', isPrimary: true }));
      return { ...publication, close() { closed = true; publication.close(); } };
    } })(context);
    await assert.rejects(tool.execute('recall', { query: 'alpha' }), error => error.code === 'source-recovery');
    assert.equal(closed, true);
  });
});

test('empty result still requires an available Note owner', async () => {
  await fixture(async ({ sources, tool, root }) => {
    const response = await tool.execute('recall', { query: 'nomatches' });
    assert.equal(response.details.status, 'no-matches');
    sources.close();
    await assert.rejects(tool.execute('recall', { query: 'nomatches' }), error => error.code === 'capability-unavailable');
  });
});


test('a missing projection falls back to verified Notes and returns an exact current citation', async () => {
  await fixture(async ({ tool, metadata, root }) => {
    const notePath = path.join(root, 'topic-one', 'shared.md');
    const text = '# Restored Note\r\nAlpha restored from authoritative bytes.';
    await writeFile(notePath, text);
    const response = await tool.execute('recall', { query: 'alpha restored' });
    assert.equal(response.details.status, 'available');
    const [result] = response.details.groups.notes;
    assert.equal(response.details.groups.notes.length, 1);
    assert.equal(result.navigation.path, 'shared.md');
    assert.equal(result.navigation.topicId, 'topic-one');
    assert.equal(result.navigation.referenceId, 'note:topic-one:0');
    assert.equal(result.citation.revision, revisionForBytes(Buffer.from(text)));
    assert.equal(text.slice(result.citation.start, result.citation.end), result.excerpt);
    assert.equal(metadata.getSourceReference('note:topic-one:0').observedRevision, result.citation.revision);
    assert.equal((await tool.execute('recall', { query: 'not-present' })).details.status, 'no-matches');
  }, { withProjection: false });
});

test('a missing projection reports partial coverage at the direct Note scan limit', async () => {
  await fixture(async ({ tool }) => {
    const response = await tool.execute('recall', { query: 'not-present' });
    assert.equal(response.details.status, 'partial');
    assert.equal(response.details.truncation.notes, true);
    assert.deepEqual(response.details.groups.notes, []);
  }, { withProjection: false, count: 34 });
});

test('unavailable committed projection returns an honest empty unavailable state', async () => {
  await fixture(async ({ search, tool }) => {
    await search.invalidate({ preserveCommittedProjection: true });
    const response = await tool.execute('recall', { query: 'alpha' });
    assert.equal(response.details.status, 'unavailable');
    assert.deepEqual(response.details.groups.notes, []);
  });
});


test('qualification receipt pins both synthetic immutable artifacts and rejects substitution', async () => {
  const identities = JSON.parse(await readFile(new URL('fixtures/notes-qualification-artifacts.json', import.meta.url), 'utf8'));
  for (const expected of Object.values(identities.candidates)) {
    const receipt = { sourceCommit: expected.sourceCommit, buildDigest: expected.buildDigest, archive: { sha256: expected.archiveSha256 } };
    assert.doesNotThrow(() => assertNotesQualificationReceipt(receipt, expected));
    for (const field of ['sourceCommit', 'buildDigest']) assert.throws(() => assertNotesQualificationReceipt({ ...receipt, [field]: 'substituted' }, expected));
    assert.throws(() => assertNotesQualificationReceipt({ ...receipt, archive: { sha256: 'substituted' } }, expected));
    const other = Object.values(identities.candidates).find(value => value !== expected);
    assert.throws(() => assertNotesQualificationReceipt(receipt, other));
  }
});
