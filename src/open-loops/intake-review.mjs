import { createHash } from 'node:crypto';
import { intakeSourceOperationId } from './email-reader-locator.mjs';
import { projectIntakeAccounts } from './intake-accounting.mjs';
import { sourceError } from '../sources/errors.mjs';

const sourceKinds = ['email', 'chat', 'note'];
const reasons = Object.freeze({
  'unresolved-topic': 'Topic ownership needs review.',
  failed: 'The admitted outcome failed.',
  unknown: 'The admitted outcome is uncertain.'
});
const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receiptIdPattern = /^[a-f0-9]{64}$/u;

function compare(left, right) {
  return left.recordedAt.localeCompare(right.recordedAt) || left.receiptId.localeCompare(right.receiptId);
}

function parseCursor(value, reason) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > 200) throw sourceError('invalid-request', 'The Intake review cursor is invalid.');
  const [cursorReason, recordedAt, receiptId, ...extra] = value.split('|');
  if (extra.length || cursorReason !== (reason ?? '*') || !receiptIdPattern.test(receiptId) || !recordedAt ||
      !Number.isFinite(Date.parse(recordedAt)) || new Date(recordedAt).toISOString() !== recordedAt) {
    throw sourceError('invalid-request', 'The Intake review cursor is invalid.');
  }
  return { recordedAt, receiptId };
}

function readRows(metadata) {
  const operations = metadata.listOperations();
  const snapshot = { listOperations: () => operations };
  const topics = new Map();
  const rows = [];
  for (const sourceKind of sourceKinds) {
    for (const account of projectIntakeAccounts(snapshot, sourceKind, undefined, { review: true })) {
      for (const outcome of account.outcomes) {
        if (!Object.hasOwn(reasons, outcome.status) || !Number.isFinite(Date.parse(outcome.recordedAt))) continue;
        if (outcome.topicId) {
          if (!topics.has(outcome.topicId)) topics.set(outcome.topicId, metadata.getTopic(outcome.topicId));
          if (topics.get(outcome.topicId)?.lifecycle !== 'active') continue;
        }
        if (outcome.sourceReferenceId) {
          const reference = metadata.getSourceReference(outcome.sourceReferenceId);
          if (reference && reference.topicId !== outcome.topicId) continue;
        }
        rows.push({
          receiptId: hash([sourceKind, account.sourceExternalId, account.sourceVersion, outcome.outcomeId, outcome.status, outcome.recordedAt]),
          sourceKind,
          recordedAt: new Date(outcome.recordedAt).toISOString(),
          status: outcome.status,
          summary: outcome.summary,
          reason: outcome.status === 'failed' && outcome.revision
            ? 'The retained Note was missing. Restore the original revision and inspect again to retry this item.'
            : reasons[outcome.status],
          outcome
        });
      }
    }
  }
  return rows;
}

function publicRow({ outcome: _outcome, ...row }) {
  return row;
}

function resumeSelection(metadata, outcome) {
  if (outcome.sourceKind !== 'email' || !['unresolved-topic', 'failed'].includes(outcome.status) || outcome.kind !== 'obligation' || !outcome.revision) return undefined;
  const operation = metadata.getOperation(intakeSourceOperationId(outcome.sourceExternalId, outcome.sourceVersion));
  let plan;
  try { plan = JSON.parse(operation?.resultIdentity ?? 'null'); } catch { return undefined; }
  const obligation = plan?.acceptedExtraction?.obligations?.find(item => item.obligationId === outcome.outcomeId
    && item.classification === 'obligation' && item.provenance === 'explicit' && !item.correlationId);
  if (!obligation || !nonBlank(obligation.title)) return undefined;
  return {
    sourceExternalId: outcome.sourceExternalId, sourceVersion: outcome.sourceVersion,
    outcomeId: outcome.outcomeId, expectedOutcomeRevision: outcome.revision, title: obligation.title
  };
}

async function exactSource(metadata, sourceService, outcome) {
  if (![outcome.topicId, outcome.sourceReferenceId, outcome.sourcePath, outcome.sourceReferenceVersion].every(nonBlank)) {
    return { availability: 'unavailable' };
  }
  const reference = metadata.getSourceReference(outcome.sourceReferenceId);
  if (!reference || reference.topicId !== outcome.topicId || reference.observedRevision !== outcome.sourceReferenceVersion ||
      !['note', 'document'].includes(reference.sourceKind) || typeof sourceService?.notesRead !== 'function') {
    return { availability: 'unavailable' };
  }
  try {
    const read = await sourceService.notesRead({
      schemaVersion: 1, sourceKind: reference.sourceKind, topicId: outcome.topicId,
      referenceId: outcome.sourceReferenceId, path: outcome.sourcePath, observedRevision: outcome.sourceReferenceVersion, observe: false
    });
    const current = metadata.getSourceReference(outcome.sourceReferenceId);
    if (current?.topicId !== reference.topicId || current?.observedRevision !== reference.observedRevision ||
        current?.sourceKind !== reference.sourceKind || read.revision !== reference.observedRevision || read.path !== outcome.sourcePath) {
      return { availability: 'unavailable' };
    }
  } catch {
    return { availability: 'unavailable' };
  }
  return {
    availability: 'available', topicId: outcome.topicId, sourceReferenceId: outcome.sourceReferenceId,
    sourcePath: outcome.sourcePath, sourceVersion: outcome.sourceReferenceVersion
  };
}

export function createIntakeReviewService({ metadata, sourceService }) {
  function assertAuthority(assertCurrent) {
    if (typeof assertCurrent !== 'function') throw sourceError('unauthenticated', 'A current operator read is required.');
    assertCurrent();
  }

  return Object.freeze({
    list({ reason, cursor, limit = 20 } = {}, assertCurrent) {
      assertAuthority(assertCurrent);
      if (reason !== undefined && !Object.hasOwn(reasons, reason)) throw sourceError('invalid-request', 'The Intake review reason is invalid.');
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw sourceError('invalid-request', 'The Intake review limit must be between 1 and 50.');
      const after = parseCursor(cursor, reason);
      const matching = readRows(metadata).filter(row => reason === undefined || row.status === reason).sort(compare);
      const remaining = after ? matching.filter(row => compare(row, after) > 0) : matching;
      const page = remaining.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = last && remaining.length > page.length ? [reason ?? '*', last.recordedAt, last.receiptId].join('|') : null;
      assertCurrent();
      return { schemaVersion: 1, rows: page.map(publicRow), total: matching.length, nextCursor };
    },

    async get({ receiptId } = {}, assertCurrent) {
      assertAuthority(assertCurrent);
      if (typeof receiptId !== 'string' || !receiptIdPattern.test(receiptId)) throw sourceError('invalid-request', 'An exact Intake receipt is required.');
      const lookup = () => readRows(metadata).find(row => row.receiptId === receiptId);
      const selected = lookup();
      if (!selected) throw sourceError('not-found', 'The Intake receipt is no longer available for review.');
      const source = await exactSource(metadata, sourceService, selected.outcome);
      assertCurrent();
      const current = lookup();
      if (!current) throw sourceError('not-found', 'The Intake receipt is no longer available for review.');
      const selection = current.status === 'failed' && source.availability !== 'available'
        ? undefined : resumeSelection(metadata, current.outcome);
      return { schemaVersion: 1, receipt: publicRow(current), source, ...(selection ? { selection } : {}) };
    }
  });
}
