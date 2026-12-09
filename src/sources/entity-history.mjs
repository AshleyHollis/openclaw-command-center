import { createHash } from 'node:crypto';
import { projectAuthorizedEntityClaims } from './entity-claim-projection.mjs';
import { sourceError } from './errors.mjs';

const maxBindings = 24;
const maxPageSize = 12;
const evidenceKinds = new Set(['message', 'quote', 'invoice', 'receipt']);
const hiddenSourceErrors = new Set(['source-recovery', 'not-found', 'conflict', 'capability-unavailable', 'ENOENT', 'EACCES']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 300;
const closed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const historyError = () => sourceError('invalid-request', 'Invalid bounded Entity history request.');
const unavailable = () => sourceError('not-found', 'The original is unavailable.');

function identityKey(entity) {
  if (!closed(entity, ['kind', 'agentId', 'vaultId', 'recordId']) || !['person', 'company'].includes(entity.kind) || !id(entity.agentId)
      || !id(entity.vaultId) || !id(entity.recordId)) throw historyError();
  return [entity.kind, entity.agentId, entity.vaultId, entity.recordId];
}

// Bindings come from the Source Service's trusted provider, never from the
// caller. A native evidence hash alone cannot create or select a binding.
function admitBinding(binding, entityKey) {
  if (!binding || JSON.stringify(identityKey(binding.entity)) !== JSON.stringify(entityKey)
      || !id(binding.id) || !id(binding.recordId) || !sha(binding.recordHash)
      || !sha(binding.evidenceSha256) || !id(binding.topicId) || !id(binding.referenceId)
      || !id(binding.path) || !evidenceKinds.has(binding.kind)
      || !Number.isSafeInteger(binding.startLine) || !Number.isSafeInteger(binding.endLine)
      || binding.startLine < 1 || binding.endLine < binding.startLine
      || (binding.date !== null && (typeof binding.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(binding.date)
        || !Number.isFinite(Date.parse(binding.date)) || new Date(binding.date).toISOString().slice(0, 10) !== binding.date))
      || typeof binding.label !== 'string' || binding.label.length < 1 || binding.label.length > 200) {
    throw sourceError('capability-unavailable', 'The Entity history bindings are unavailable.');
  }
  return { ...binding };
}

function compareRows(a, b) {
  if (a.date !== b.date) return (b.date ?? '').localeCompare(a.date ?? '');
  return a.id.localeCompare(b.id, 'en');
}

function hasExactEvidence(result, binding, entity) {
  return result?.agentId === entity[1] && result.vaultId === entity[2]
    && result.record?.id === binding.recordId && result.record.hash === binding.recordHash
    && Array.isArray(result.evidence) && result.evidence.some(item =>
      item.sha256 === binding.evidenceSha256 && item.start_line === binding.startLine && item.end_line === binding.endLine);
}

export async function readBoundEntityHistory({ input, assertCurrent, loadBindings, readKnowledge, prepareOriginal, listRelatedWork }) {
  if (!closed(input, ['entity', 'limit', 'cursor', 'originalId', 'claimScope'])) throw historyError();
  const entity = identityKey(input?.entity);
  const opening = input.originalId !== undefined;
  const limit = input.limit ?? maxPageSize;
  const offset = input.cursor?.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize
      || !Number.isInteger(offset) || offset < 0 || offset >= maxBindings
      || (input.cursor !== undefined && (!closed(input.cursor, ['snapshot', 'offset']) || !sha(input.cursor.snapshot) || offset < 1))
      || (opening && (!id(input.originalId) || input.cursor !== undefined || input.limit !== undefined || input.claimScope !== undefined))) {
    throw historyError();
  }

  assertCurrent();
  const supplied = await loadBindings(Object.freeze({ ...input.entity }), assertCurrent);
  assertCurrent();
  if (!Array.isArray(supplied) || supplied.length > maxBindings) {
    throw sourceError('capability-unavailable', 'The Entity history bindings are unavailable.');
  }
  const bindings = supplied.map(binding => admitBinding(binding, entity));
  if (new Set(bindings.map(binding => binding.id)).size !== bindings.length) {
    throw sourceError('capability-unavailable', 'The Entity history bindings are unavailable.');
  }

  const leases = [];
  try {
    for (const binding of bindings) {
      if (opening && binding.id !== input.originalId) continue;
      assertCurrent();
      const native = await readKnowledge(Object.freeze({ agentId: entity[1], vaultId: entity[2], recordId: binding.recordId }), assertCurrent);
      assertCurrent();
      if (!hasExactEvidence(native, binding, entity)) continue;
      let lease;
      try {
        lease = await prepareOriginal({
          topicId: binding.topicId, referenceId: binding.referenceId, path: binding.path,
          observedRevision: 'sha256:' + binding.evidenceSha256
        });
        const bytes = createHash('sha256').update(lease.note.text).digest('hex');
        if (bytes === binding.evidenceSha256 && binding.endLine <= lease.note.text.split(/\r?\n/u).length) {
          leases.push({ binding, lease });
          lease = undefined;
        }
      } catch (error) {
        if (!hiddenSourceErrors.has(error?.code)) throw error;
      } finally {
        lease?.close();
      }
      assertCurrent();
    }

    const visible = leases.filter(({ lease }) => {
      try {
        lease.assertCurrent();
        return true;
      } catch (error) {
        if (!hiddenSourceErrors.has(error?.code)) throw error;
        return false;
      }
    });
    assertCurrent();
    if (opening) {
      const original = visible[0];
      if (!original) throw unavailable();
      const { startLine, endLine } = original.binding;
      const text = original.lease.note.text.split(/\r?\n/u).slice(startLine - 1, endLine).join('\n');
      if (Buffer.byteLength(text) > 256 * 1024) throw unavailable();
      return { schemaVersion: 1, text, startLine, endLine };
    }

    const admitted = visible.map(({ binding }) => ({
      id: binding.id, date: binding.date, kind: binding.kind, label: binding.label,
      recordId: binding.recordId, recordHash: binding.recordHash,
      startLine: binding.startLine, endLine: binding.endLine, claim: binding.claim
    })).sort(compareRows);
    const rows = admitted.map(({ claim: _protectedClaim, ...row }) => row);
    const claims = input.claimScope === undefined ? undefined : projectAuthorizedEntityClaims(admitted, input.claimScope);
    const related = listRelatedWork?.(visible.map(({ binding }) => binding));
    const snapshot = digest([entity, rows, claims, related]);
    if (input.cursor && input.cursor.snapshot !== snapshot) {
      throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
    }
    const next = offset + limit;
    return { schemaVersion: 1, rows: rows.slice(offset, next), ...(related === undefined ? {} : { relatedWork: related }), ...(claims === undefined ? {} : { claims }),
      cursor: next < rows.length ? { snapshot, offset: next } : null };
  } finally {
    for (const { lease } of leases) lease.close();
  }
}
