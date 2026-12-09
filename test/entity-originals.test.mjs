import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareEntityHistoryOriginal } from '../src/sources/entity-originals.mjs';

test('filed original retains the verified document lease and closes it when the filing fence fails', async () => {
  const source = { sourceKind: 'document', topicId: 'fictional', referenceId: 'filing', path: 'proof.pdf', observedRevision: 'sha256:fixture' };
  const note = { bytes: Buffer.from('fictional'), revision: source.observedRevision };
  let closes = 0;
  let observed = false;
  const service = {
    prepareNotesRecall: async input => {
      assert.deepEqual(input, { ...source, returnBytes: true });
      observed = true;
      return { note, close() { closes++; }, assertCurrent() {} };
    },
    documents: { readOriginalDocument: async (input, read) => {
      assert.deepEqual(input, source);
      return read(false);
    } }
  };
  await assert.rejects(() => prepareEntityHistoryOriginal(service, source, () => {}), { code: 'source-recovery' });
  assert.equal(observed, false);
  service.documents.readOriginalDocument = async (_input, read) => {
    const result = await read(true);
    assert.equal(result.revision, source.observedRevision);
    throw Object.assign(new Error('Fictional filing fence failed.'), { code: 'conflict' });
  };
  await assert.rejects(() => prepareEntityHistoryOriginal(service, source, () => {}), { code: 'conflict' });
  assert.equal(closes, 1);
});

test('native message adapter rechecks the exact linked Session and visible entry', async () => {
  const source = { sourceKind: 'session', topicId: 'fictional-topic', referenceId: 'linked-session', sessionKey: 'agent:main:fixture',
    sessionId: 'session-id', entryId: 'entry-a' };
  let text = 'Fictional message';
  let sessionId = source.sessionId;
  const sessions = { resolveExact: async ({ referenceId }) => {
    assert.equal(referenceId, source.referenceId);
    return { sessionKey: source.sessionKey, sessionId };
  } };
  const service = {
    requireTopicService: (input, { requiredSourceKinds }) => {
      assert.equal(input.topicId, source.topicId);
      assert.deepEqual(requiredSourceKinds, ['session']);
      return { sessions };
    },
    getTopicSourceReference: ({ topicId, referenceId, sourceKind }) => {
      assert.equal(topicId, source.topicId);
      assert.equal(referenceId, source.referenceId);
      assert.equal(sourceKind, 'session');
      return { sourceSystem: 'openclaw', externalSourceId: source.sessionKey };
    },
    metadata: { getSessionState: () => ({ sessionId }) },
    defaults: { transcriptReader: async input => {
      assert.deepEqual(input, { agentId: 'main', sessionKey: source.sessionKey, sessionId, maxMessages: 1000 });
      return [
        { entryId: source.entryId, message: { role: 'user', content: text } },
        { entryId: 'entry-b', message: { role: 'user', content: 'Different message' } }
      ];
    } }
  };
  const lease = await prepareEntityHistoryOriginal(service, source, () => {});
  assert.equal(lease.note.text, text);
  await lease.verify();
  text = 'Edited fictional message';
  await assert.rejects(() => lease.verify(), { code: 'source-recovery' });
  sessionId = 'changed';
  assert.throws(() => lease.assertCurrent(), { code: 'source-recovery' });
});
