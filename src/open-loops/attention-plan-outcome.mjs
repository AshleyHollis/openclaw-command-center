import { assertLogicalOperationId } from '../sources/operation-journal.mjs';
import { assertNoUnexpectedKeys, sourceError } from '../sources/errors.mjs';
import { intentDigest, revisionForBytes } from '../sources/reference.mjs';
import { readPoolLog, writePoolLogEntry } from '../native-ui/pool-log-format.mjs';
import { withAttentionPlanNotes } from './attention-plan-notes.mjs';
import { supportingNoteOperationId } from './supporting-note-annotation.mjs';
import { withNoteFilesystemOwner } from '../sources/note-filesystem-owner.mjs';
import { planOutcomeKinds } from '../attention/plan-outcome-contract.mjs';

const invalid = () => sourceError('invalid-request', 'The Attention outcome or Pool Log entry is invalid.');

export function normalizeAttentionOutcome(value, logicalOperationId) {
  assertNoUnexpectedKeys(value, ['kind', 'detail', 'reviewAt', 'pool'], 'Attention outcome');
  if (!planOutcomeKinds.includes(value.kind) || typeof value.detail !== 'string' || !value.detail.trim() || value.detail.length > 500) throw invalid();
  const outcome = { kind: value.kind, detail: value.detail.trim() };
  if (value.kind === 'deferred') {
    if (typeof value.reviewAt !== 'string' || !Number.isFinite(Date.parse(value.reviewAt)) ||
        new Date(value.reviewAt).toISOString() !== value.reviewAt) throw invalid();
    outcome.reviewAt = value.reviewAt;
  } else if (value.reviewAt !== undefined) throw invalid();
  if (value.pool !== undefined) {
    assertNoUnexpectedKeys(value.pool, ['observedRevision', 'at', 'kind', 'readings', 'additions'], 'Pool observation');
    const { observedRevision, ...fields } = value.pool;
    const entry = { id: assertLogicalOperationId(logicalOperationId), ...fields };
    if (typeof observedRevision !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(observedRevision) ||
        !['checked-no-action', 'observed', 'done'].includes(outcome.kind) ||
        outcome.kind === 'checked-no-action' && (entry.kind !== 'check' || entry.additions?.length !== 0) ||
        entry.kind === 'check' && entry.additions?.length !== 0) throw invalid();
    try { writePoolLogEntry('```pool-log\n```\n', entry); }
    catch { throw invalid(); }
    outcome.pool = { observedRevision, entry };
  }
  return outcome;
}

export function getAttentionOutcomeTarget(loopId, binding, metadata) {
  const loop = metadata.getOpenLoop(loopId);
  if (loop?.topicId !== binding.topicId || loop.kind !== 'general') throw sourceError('unavailable', 'The exact Attention card is unavailable.');
  const origins = loop.evidenceObservationIds.map(id => metadata.getOpenLoopObservation(id)).filter(item =>
    item?.source?.system === 'command-center' && item.source.kind === 'attention-plan' && item.topicId === binding.topicId);
  const origin = origins[0]?.facts;
  if (origins.length !== 1 || origin.referenceId !== binding.referenceId || origin.sessionId !== binding.sessionId) {
    throw sourceError('unavailable', 'The exact Attention card is unavailable.');
  }
  return { loop, note: origin.linkedNote };
}

export async function withPreparedAttentionPoolLog(target, outcome, operationId, owners, usePrepared) {
  if (!outcome.pool) return usePrepared(undefined, owners.assertCurrent);
  if (!target.note) throw sourceError('invalid-request', 'The Attention card has no linked Pool Log.');
  const { observedRevision, entry } = outcome.pool;
  const note = { referenceId: target.note.referenceId, observedRevision, ...(target.note.heading ? { heading: target.note.heading } : {}) };
  return withAttentionPlanNotes([{ stepId: 'outcome', note }], owners, async ({ leases, assertNotesCurrent }) => {
    const exact = leases.get(note.referenceId).note;
    let replacement;
    try {
      const log = readPoolLog(exact.text);
      if (!log || log.entries.some(previous => previous.id === entry.id)) throw invalid();
      replacement = writePoolLogEntry(exact.text, entry);
    } catch { throw sourceError('conflict', 'The linked Pool Log is unavailable or already contains this entry ID.'); }
    return usePrepared({ schemaVersion: 1, logicalOperationId: supportingNoteOperationId(operationId), topicId: target.loop.topicId,
      referenceId: note.referenceId, path: exact.path, expectedRevision: observedRevision, poolLogEntry: entry,
      contentRevision: revisionForBytes(Buffer.from(replacement)), expectedTopicRevision: owners.expectedTopicRevision }, assertNotesCurrent);
  });
}

/** Keep the local decision even if independent Pool Log publication cannot be verified. */
export async function publishAttentionPoolLog(receipt, { metadata, sources, assertCurrent }) {
  const { poolIntent: original, ...result } = receipt;
  if (!original) return { ...result, poolLog: { status: 'none' } };
  return withNoteFilesystemOwner(metadata, () => {
    assertCurrent();
    const poolIntent = metadata.getAttentionPoolSaveHead(original.poolLogEntry.id) ?? original;
    return writeAcceptedPoolLog({ ...receipt, poolIntent }, { metadata, sources, assertCurrent });
  }).catch(() => {
    assertCurrent();
    return { ...result, poolLog: { status: 'unknown' } };
  });
}

async function writeAcceptedPoolLog(receipt, { metadata, sources, assertCurrent }) {
  const { poolIntent, ...result } = receipt;
  const effect = metadata.getOperation(poolIntent.logicalOperationId);
  const { schemaVersion: _version, ...effectInput } = poolIntent;
  const exactIntent = intentDigest({ action: 'notes.pool-log.edit', topicId: null, referenceId: null, input: effectInput });
  if (effect?.state === 'applied' && effect.operationKind === 'notes.pool-log.edit' && effect.intentDigest === exactIntent && effect.observedRevision === poolIntent.contentRevision) {
    return { ...result, poolLog: { status: 'applied', revision: effect.observedRevision, entryId: poolIntent.poolLogEntry.id } };
  }
  const assertPublication = () => {
    assertCurrent();
    if (metadata.getOpenLoop(receipt.loopId)?.revision !== receipt.revision) throw sourceError('conflict', 'The card changed before Pool Log publication.');
  };
  try {
    assertPublication();
    const applied = await sources.poolLogNativeEdit(poolIntent, { assertCurrent: assertPublication });
    assertPublication();
    if (applied.status === 'applied' && applied.revision === poolIntent.contentRevision) {
      return { ...result, poolLog: { status: 'applied', revision: applied.revision, entryId: poolIntent.poolLogEntry.id } };
    }
    return { ...result, poolLog: { status: applied.status === 'not-applied' ? 'not-applied' : 'unknown' } };
  } catch (error) {
    const code = error?.code;
    return { ...result, poolLog: { status: ['invalid-request', 'source-recovery', 'conflict', 'intent-mismatch'].includes(code) ? 'conflict' : 'unknown' } };
  }
}
