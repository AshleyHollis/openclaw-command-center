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
