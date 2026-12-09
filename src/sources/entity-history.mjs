import { createHash } from 'node:crypto';
import { projectAuthorizedEntityClaims } from './entity-claim-projection.mjs';
import { sourceError } from './errors.mjs';

const maxBindings = 24;
const maxPageSize = 12;
const evidenceKinds = new Set(['message', 'quote', 'invoice', 'receipt']);
const hiddenSourceErrors = new Set(['source-recovery', 'not-found', 'conflict', 'capability-unavailable', 'ENOENT', 'EACCES', 'unsafe-path']);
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
function validOriginal(binding, entityKey) {
  if (binding.sourceKind === 'session') {
    return binding.kind === 'message' && binding.path === undefined && id(binding.sessionKey)
      && binding.sessionKey.startsWith('agent:' + entityKey[1] + ':') && id(binding.sessionId) && id(binding.entryId);
  }
  return [undefined, 'note', 'document'].includes(binding.sourceKind) && id(binding.path)
    && binding.sessionKey === undefined && binding.sessionId === undefined && binding.entryId === undefined;
}

function originalRequest(binding) {
  const { topicId, referenceId, path, sourceKind, sessionKey, sessionId, entryId } = binding;
  return { topicId, referenceId, observedRevision: 'sha256:' + binding.evidenceSha256,
    ...(sourceKind ? { sourceKind } : {}), ...(sourceKind === 'session' ? { sessionKey, sessionId, entryId } : { path }) };
}

function admitBinding(binding, entityKey) {
  if (!binding || JSON.stringify(identityKey(binding.entity)) !== JSON.stringify(entityKey)
      || !id(binding.id) || !id(binding.recordId) || !sha(binding.recordHash)
      || !sha(binding.evidenceSha256) || !id(binding.topicId) || !id(binding.referenceId)
      || !validOriginal(binding, entityKey) || !evidenceKinds.has(binding.kind)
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

export async function readBoundEntityHistory({ input, assertCurrent, loadBindings, readKnowledge, assertKnowledgeCurrent, prepareOriginal, listRelatedWork, retainCatalogVisibility = false }) {
  if (!closed(input, ['entity', 'limit', 'cursor', 'originalId', 'workId', 'claimScope'])) throw historyError();
  const entity = identityKey(input?.entity);
  const opening = input.originalId !== undefined;
  const openingWork = input.workId !== undefined;
  const limit = input.limit ?? maxPageSize;
  const offset = input.cursor?.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize
      || !Number.isInteger(offset) || offset < 0 || offset >= maxBindings
      || (input.cursor !== undefined && (!closed(input.cursor, ['snapshot', 'offset']) || !sha(input.cursor.snapshot) || offset < 1))
      || (openingWork && (!id(input.workId) || opening || input.cursor !== undefined || input.limit !== undefined || input.claimScope !== undefined))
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
  const close = () => { for (const { lease } of leases) lease.close(); };
  const currentlyVisible = () => leases.filter(({ lease }) => {
    try {
      lease.assertCurrent();
      return true;
    } catch (error) {
      if (!hiddenSourceErrors.has(error?.code)) throw error;
      return false;
    }
  });
  let retained = false;
  try {
    for (const binding of bindings) {
      if (opening && binding.id !== input.originalId) continue;
      assertCurrent();
      const native = await readKnowledge(Object.freeze({ agentId: entity[1], vaultId: entity[2], recordId: binding.recordId }), assertCurrent);
      assertCurrent();
      if (!hasExactEvidence(native, binding, entity)) continue;
      let lease;
      try {
        lease = await prepareOriginal(originalRequest(binding), assertCurrent);
        const content = lease.note.bytes ?? lease.note.text;
        const hash = createHash('sha256').update(content).digest('hex');
        if (hash === binding.evidenceSha256 && (Buffer.isBuffer(content) || binding.endLine <= content.split(/\r?\n/u).length)) {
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

    const verifyOriginals = async () => {
      for (const evidence of [...leases]) {
        try { await evidence.lease.verify?.(); }
        catch (error) {
          if (!hiddenSourceErrors.has(error?.code)) throw error;
          evidence.lease.close();
          leases.splice(leases.indexOf(evidence), 1);
        }
      }
    };
    if (retainCatalogVisibility) {
      retained = true;
      return { isVisible: () => currentlyVisible().length > 0, verifyOriginals, close };
    }
    await verifyOriginals();
    await assertKnowledgeCurrent?.();
    const visible = currentlyVisible();
    assertCurrent();
    if (opening) {
      const original = visible[0];
      if (!original) throw unavailable();
      const { startLine, endLine } = original.binding;
      if (Buffer.isBuffer(original.lease.note.bytes)) {
        return { schemaVersion: 1, document: originalRequest(original.binding) };
      }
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
    if (openingWork) {
      const work = related?.find(item => item.loopId === input.workId);
      if (!work) throw sourceError('not-found', 'The related work is unavailable.');
      return { schemaVersion: 1, work };
    }
    const snapshot = digest([entity, rows, claims, related]);
    if (input.cursor && input.cursor.snapshot !== snapshot) {
      throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
    }
    const next = offset + limit;
    return { schemaVersion: 1, rows: rows.slice(offset, next), ...(related === undefined ? {} : { relatedWork: related }), ...(claims === undefined ? {} : { claims }),
      cursor: next < rows.length ? { snapshot, offset: next } : null };
  } finally {
    if (!retained) close();
  }
}
