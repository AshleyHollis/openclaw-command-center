import { isDeepStrictEqual } from 'node:util';
import { listAcceptedEmailCommitmentOutcomes } from '../open-loops/intake-accounting.mjs';
import { readBoundBillWorkboardCard } from '../open-loops/bill-actions.mjs';
import { openLoopDeadlineMs } from '../open-loops/quiet-attention.mjs';
import { hiddenSourceErrors } from './entity-history.mjs';
import { entityReviewSlots as slots } from './entity-review-slots.mjs';
import { sourceError } from './errors.mjs';
import { readEntityEmailNote } from './entity-originals.mjs';

const sourceLimit = 48;
const commitmentLimit = 12;
const currentStates = new Set(['confirmed', 'waiting', 'monitoring', 'decision-needed', 'action-running']);
const nativeUnavailable = new Set(['unavailable', 'not-found', 'conflict', 'capability-unavailable', 'permission-denied', 'forbidden',
  'unauthenticated', 'read-only', 'unknown-method', 'method-not-found', 'invalid-request']);
const currentLoop = (loop, note) => loop?.topicId === note.topicId && currentStates.has(loop.state)
  && !['paid', 'cancelled'].includes(loop.paymentState);

function currentCommitmentRow({ loopId, title, state, dueAt, dueDate, dueTimeZone }) {
  return { loopId, title, state, ...(dueAt ? { dueAt } : dueDate ? { dueDate, dueTimeZone } : {}) };
}

export function readAllocationEmailCommitments(metadata, item, note) {
  return readEmailWork(metadata, item, note, { limit: commitmentLimit }).map(currentCommitmentRow);
}

export function readEmailIdentityWork(metadata, item, note, workId) {
  // The picker is scoped to one accepted intake plan, which already bounds its outcomes.
  return readEmailWork(metadata, item, note, { workId, eligible: loop => ['confirmed', 'decision-needed'].includes(loop.state) })
    .map(loop => ({ ...currentCommitmentRow(loop), revision: loop.revision }));
}

function readEmailWork(metadata, item, note, { workId, limit = Infinity, eligible = () => true }) {
  const rows = new Map();
  for (const { loopId, outcomeId } of listAcceptedEmailCommitmentOutcomes(metadata, item)) {
    if ((workId && workId !== loopId) || rows.has(loopId)) continue;
    const loop = metadata.getOpenLoop(loopId);
    if (!currentLoop(loop, note) || loop.kind === 'payment' || !eligible(loop) || !metadata.hasExactEmailCommitmentEvidence(loopId, {
      sourceExternalId: item.sourceExternalId, sourceVersion: item.sourceVersion, outcomeId
    }, note)) continue;
    rows.set(loopId, loop);
    if (workId || rows.size === limit) break;
  }
  return [...rows.values()];
}

export async function prepareEntityCurrentCommitments({ entityId, workId, metadata, prepareOriginal, prepareFiledDocument, runtime }) {
  const { assertCurrent, requestWorkboard } = runtime;
  const currentWork = { workId };
  const list = () => metadata.listEntityEmailHistory(entityId, { kind: 'message', limit: sourceLimit + 1, currentWork, includeCompany: true })
    .filter(item => !metadata.isEntitySlotUnresolved(slots.email(item)));
  const selection = list();
  const listDocuments = () => prepareFiledDocument ? metadata.listEntityFiledDocuments(entityId, { limit: sourceLimit + 1, currentWork })
    .filter(item => !metadata.isEntitySlotUnresolved(slots.document(item))) : [];
  const documents = listDocuments();
  const leases = [];
  const candidates = new Map();
  const close = () => { for (const { lease } of leases) lease.close(); };
  function hasEvidence(loop, source, outcome) {
    if (source.document) {
      return currentLoop(loop, source.document)
        && metadata.listExactFiledCommitmentIds(source.document, { workId: loop.loopId, limit: 1 }).length === 1;
    }
    return currentLoop(loop, source.note) && metadata.hasExactEmailCommitmentEvidence(loop.loopId, {
      sourceExternalId: source.item.sourceExternalId, sourceVersion: source.item.sourceVersion, outcomeId: outcome.outcomeId
    }, source.note);
  }
  function sourceVisible({ lease, item, noteEvidence, document }) {
    try { lease.assertCurrent(); } catch (error) {
      if (hiddenSourceErrors.has(error?.code)) return false;
      throw error;
    }
    return document ? isDeepStrictEqual(metadata.getFiledDocumentAssociation(document.referenceId), document)
      && !metadata.isEntitySlotUnresolved(slots.document(document)) : isDeepStrictEqual(readEntityEmailNote(metadata, item), noteEvidence);
  }
  function add(source, outcomes) {
    leases.push(source);
    for (const outcome of outcomes) {
      if (!candidates.has(outcome.loopId)) candidates.set(outcome.loopId, []);
      candidates.get(outcome.loopId).push({ source, outcome });
    }
  }
  try {
    for (const item of selection.slice(0, sourceLimit)) {
      assertCurrent();
      const noteEvidence = readEntityEmailNote(metadata, item);
      const note = noteEvidence?.accepted;
      if (!note || item.companyEmail && note.observedRevision !== item.noteRevision) continue;
      const outcomes = listAcceptedEmailCommitmentOutcomes(metadata, item)
        .filter(outcome => !workId || outcome.loopId === workId)
        .filter(outcome => hasEvidence(metadata.getOpenLoop(outcome.loopId), { item, note }, outcome));
      if (!outcomes.length) continue;
      let lease;
      try {
        lease = await prepareOriginal(noteEvidence.current, assertCurrent, { retainContent: false });
        if (lease.note?.revision !== noteEvidence.current.observedRevision) continue;
        const source = { lease, item, note, noteEvidence };
        add(source, outcomes);
        lease = undefined;
      } catch (error) {
        if (!hiddenSourceErrors.has(error?.code)) throw error;
      } finally { lease?.close(); }
    }
    for (const document of documents.slice(0, sourceLimit)) {
      assertCurrent();
      const matches = metadata.listExactFiledCommitmentIds(document, { workId: workId ?? null, limit: commitmentLimit + 1 });
      if (!matches.length) continue;
      try {
        const lease = await prepareFiledDocument(document);
        add({ lease, document }, matches.map(loopId => ({ loopId })));
      } catch (error) {
        if (!hiddenSourceErrors.has(error?.code)) throw error;
      }
    }
    const initial = [...candidates].map(([loopId, evidence]) => ({ loop: metadata.getOpenLoop(loopId), evidence }))
      .filter(({ loop, evidence }) => evidence.some(({ source, outcome }) => hasEvidence(loop, source, outcome)))
      .map(value => ({ ...value, deadline: openLoopDeadlineMs(value.loop) }))
      .sort((a, b) => a.deadline - b.deadline || a.loop.loopId.localeCompare(b.loop.loopId));
    const boards = new Map();
    const projected = [];
    let visibleCount = 0;
    let nativeLimitReached = false;
    for (const value of initial) {
      if (visibleCount >= commitmentLimit) {
        nativeLimitReached = true;
        break;
      }
      const { loop, evidence } = value;
      const binding = loop.kind === 'payment' ? metadata.getBillActionBinding(loop.loopId) : null;
      const exact = binding?.cardId && evidence.find(({ source, outcome }) => !source.document && binding.source?.externalId === source.item.sourceExternalId
        && binding.source.version === source.item.sourceVersion && binding.source.outcomeId === outcome.outcomeId);
      let native = binding?.cardId ? { availability: 'unavailable' } : undefined;
      if (exact && requestWorkboard) {
        try {
          const card = await readBoundBillWorkboardCard(binding, (_method, { boardId }) => {
            if (!boards.has(boardId)) boards.set(boardId, requestWorkboard({ boardId }));
            return boards.get(boardId);
          });
          native = { availability: 'available', status: card.status, cardId: binding.cardId, boardId: binding.boardId, tenantId: binding.tenantId };
        } catch (error) { if (!nativeUnavailable.has(error?.code)) throw error; }
        assertCurrent();
      }
      projected.push({ ...value, binding, exact, native });
      if (native?.status !== 'done') visibleCount++;
    }
    return {
      close,
      read() {
        assertCurrent();
        if (!isDeepStrictEqual(list(), selection) || !isDeepStrictEqual(listDocuments(), documents)) {
          throw sourceError('conflict', 'Entity commitment sources changed. Refresh to continue.');
        }
        const rows = projected.flatMap(({ loop, evidence, binding, exact, native }) => {
          const current = metadata.getOpenLoop(loop.loopId);
          const visible = evidence.filter(({ source, outcome }) => hasEvidence(current, source, outcome) && sourceVisible(source));
          if (!visible.length || !isDeepStrictEqual(current, loop)) return [];
          const unchangedBinding = !binding || isDeepStrictEqual(metadata.getBillActionBinding(loop.loopId), binding);
          const nativeVisible = unchangedBinding && exact && visible.includes(exact);
          if (nativeVisible && native?.status === 'done') return [];
          const document = visible.find(({ source }) => source.document)?.source.document;
          return [{ ...currentCommitmentRow(current),
            ...(document ? { sourcePath: document.path, filedDocument: { entityId: document.entityId, referenceId: document.referenceId,
              associationRevision: document.revision } } : {}),
            ...(native ? { workboard: nativeVisible ? native : { availability: 'unavailable' } } : {}) }];
        });
        return { rows, limited: selection.length > sourceLimit || documents.length > sourceLimit || nativeLimitReached };
      }
    };
  } catch (error) { close(); throw error; }
}
