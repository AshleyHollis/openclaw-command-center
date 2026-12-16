import { createHash } from 'node:crypto';
import { createCommitmentCaptureService } from './commitment-capture.mjs';
import { sourceNoteOperationId } from './source-intake-tool.mjs';
import { loadIntakeSourceAccount, recordIntakeOutcome } from './intake-accounting.mjs';
import { requireAcceptedChatScope } from './accepted-chat-scope.mjs';
import { normalizeAcceptedExtraction } from './intake-accounting.mjs';

const kinds = new Set(['email', 'chat', 'note']);
const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
const fail = code => { throw Object.assign(new Error(code), { code }); };

function assertRecord(record) {
  const hasRawText = nonBlank(record?.rawText);
  const hasAcceptedExtraction = record?.acceptedExtraction !== undefined;
  if (!record || record.schemaVersion !== 1 || !kinds.has(record.sourceKind) || !nonBlank(record.sourceExternalId) || !nonBlank(record.sourceVersion) || !nonBlank(record.checkpoint) || hasRawText === hasAcceptedExtraction) fail('producer-record-invalid');
}

function exactEvidence(value) {
  if (!value || !nonBlank(value.sourceReferenceId) || !nonBlank(value.sourcePath) || !nonBlank(value.topicId)) fail('producer-evidence-unavailable');
  const sourceReferenceVersion = value.sourceReferenceVersion ?? value.revision;
  if (!nonBlank(sourceReferenceVersion)) fail('producer-evidence-unavailable');
  return { topicId: value.topicId, sourceReferenceId: value.sourceReferenceId, sourcePath: value.sourcePath, sourceReferenceVersion };
}

function acceptedExtraction(value) {
  try { return normalizeAcceptedExtraction(value); }
  catch { fail('producer-extraction-invalid'); }
}

function accountingResult(value) { return value?.details ?? value; }
function accountOutcome(account, outcomeId) { return account?.outcomes?.find(item => item.outcomeId === outcomeId); }
function unfinished(account, outcomeId) { return !accountOutcome(account, outcomeId) || ['missing', 'unresolved-topic', 'failed', 'unknown'].includes(accountOutcome(account, outcomeId).status); }

/**
 * Orchestrates a maintained producer without owning extraction or source storage.
 * Injected functions are the supported Command Center tool boundaries. The
 * producer retains its queue and advances its own checkpoint only after this
 * function returns a healthy receipt.
 */
export function createProducerIntakeAdapter({ processorVersion, extract, loadIntakeSourceAccount, resolveTopic, saveSourceNote, captureSourceCommitment, captureChatCommitment, recordIntakeSourcePlan, recordIntakeOutcome, recordIntakeReceipt, now = () => new Date().toISOString() } = {}) {
  if (!nonBlank(processorVersion) || ![extract, loadIntakeSourceAccount, resolveTopic, saveSourceNote, captureSourceCommitment, captureChatCommitment, recordIntakeSourcePlan, recordIntakeOutcome, recordIntakeReceipt].every(value => typeof value === 'function')) fail('producer-adapter-invalid');

  return Object.freeze({
    async process({ runId, sourceKind: selectedSourceKind, records, nextExpectedAt, enumeration, scope, purpose = 'producer', retryOfRunId, planDigest, unadmittedSourceCount }) {
      const exact = purpose === 'exact-email';
      if (exact && (selectedSourceKind !== 'email' || records?.length !== 1 || scope?.maxMessages !== 1 ||
          enumeration !== undefined || records[0]?.enumeration !== undefined || nextExpectedAt !== undefined ||
          !planDigest || retryOfRunId !== undefined || unadmittedSourceCount !== undefined)) fail('producer-batch-invalid');
      if (!nonBlank(runId) || !Array.isArray(records) || records.length > 500 || (!exact && !nonBlank(nextExpectedAt)) || selectedSourceKind !== undefined && !kinds.has(selectedSourceKind)) fail('producer-batch-invalid');
      if (!['producer', 'admitted-retry', 'exact-email'].includes(purpose) || purpose === 'admitted-retry' && (!nonBlank(retryOfRunId) || !/^sha256:[a-f0-9]{64}$/u.test(planDigest) || enumeration !== undefined || selectedSourceKind !== 'email') || purpose === 'producer' && (retryOfRunId !== undefined || unadmittedSourceCount !== undefined) || unadmittedSourceCount !== undefined && (!Number.isSafeInteger(unadmittedSourceCount) || unadmittedSourceCount < 0) || planDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(planDigest)) fail('producer-batch-invalid');
      const counts = { processedCount: 0, actionableCount: 0, noteCount: 0, skippedCount: 0, uncertainCount: 0, failedCount: 0 };
      let checkpoint = 'start';
      const observedAt = now();
      const sourceKinds = new Set([selectedSourceKind, ...records.map(record => record?.sourceKind)].filter(kind => kinds.has(kind)));
      if (sourceKinds.size !== 1) fail('producer-batch-source-kind-mismatch');
      const sourceKind = [...sourceKinds][0];
      const receiptCounts = () => ({ processedCount: counts.processedCount, actionableCount: counts.actionableCount, noteCount: counts.noteCount });
      const recordEnumerations = records.map(record => record?.enumeration).filter(Boolean);
      if (enumeration && recordEnumerations.length || recordEnumerations.length > 1) fail('producer-enumeration-scope-invalid');
      const receiptEnumeration = enumeration ?? recordEnumerations[0];
      const incompleteEnumeration = receiptEnumeration && (receiptEnumeration.scope !== 'complete' || receiptEnumeration.remainingCount > 0 || receiptEnumeration.failedReadCount > 0 || receiptEnumeration.scanCapReached);
      if (incompleteEnumeration && (!nonBlank(receiptEnumeration.scopeId) || !nonBlank(receiptEnumeration.resumeCursor))) fail('producer-continuation-required');
      const continuation = incompleteEnumeration ? { scopeId: receiptEnumeration.scopeId, cursor: receiptEnumeration.resumeCursor, remainingCount: receiptEnumeration.remainingCount, failedReadCount: receiptEnumeration.failedReadCount, scanCapReached: receiptEnumeration.scanCapReached } : undefined;
      const receiptContext = { ...(purpose === 'admitted-retry' ? { purpose, retryOfRunId, ...(unadmittedSourceCount === undefined ? {} : { unadmittedSourceCount }) } : {}), ...(planDigest ? { planDigest } : {}), ...(scope ? { scope } : {}), ...(receiptEnumeration ? { enumeration: { scope: receiptEnumeration.scope, scannedCount: receiptEnumeration.scannedCount, remainingCount: receiptEnumeration.remainingCount, failedReadCount: receiptEnumeration.failedReadCount, scanCapReached: receiptEnumeration.scanCapReached } } : {}) };
      const pending = await recordIntakeReceipt({ sourceKind, runId, checkpoint, status: 'pending', observedAt, nextExpectedAt, ...receiptContext, ...receiptCounts() });
      if (pending?.receipt && pending.receipt.status !== 'pending') return Object.freeze({ schemaVersion: 1, checkpoint: pending.receipt.checkpoint, status: pending.receipt.status, processedCount: pending.receipt.processedCount, actionableCount: pending.receipt.actionableCount, noteCount: pending.receipt.noteCount, skippedCount: 0, uncertainCount: 0, failedCount: pending.receipt.status === 'failed' ? 1 : 0, ...(pending.receipt.continuation ? { continuation: pending.receipt.continuation } : {}), receipt: pending });
      try {
        for (const record of records) {
          assertRecord(record);
          const enumerationValue = receiptEnumeration ?? { scope: 'complete', scannedCount: records.length, remainingCount: 0, failedReadCount: 0, scanCapReached: false };
          let durable = accountingResult(await loadIntakeSourceAccount({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion }));
          if (purpose === 'admitted-retry' && !durable) fail('producer-retry-source-not-admitted');
          // Exact replay must compare the approved checkpoint and extraction
          // with the retained source intent, even when an account already exists.
          if (!durable || exact) {
            const proposed = record.acceptedExtraction === undefined
              ? acceptedExtraction(await extract({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, rawText: record.rawText }))
              : acceptedExtraction(record.acceptedExtraction);
            const proposedOutcomes = proposed.obligations.map(obligation => ({ outcomeId: obligation.obligationId, kind: obligation.classification }));
            const proposedKnowledgeId = proposed.knowledgeMarkdown.trim() ? proposed.knowledgeOutcomeId ?? `${record.sourceExternalId}:information` : null;
            if (proposedKnowledgeId) proposedOutcomes.push({ outcomeId: proposedKnowledgeId, kind: 'information' });
            if (proposed.noAction) proposedOutcomes.push({ outcomeId: proposed.noAction.outcomeId, kind: 'no-action' });
            if (proposedOutcomes.length === 0) proposedOutcomes.push({ outcomeId: `${record.sourceExternalId}:no-action`, kind: 'no-action' });
            durable = accountingResult(await recordIntakeSourcePlan({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, checkpoint: record.checkpoint, observedAt, processorVersion, ...(record.retainedNoteRevision ? { retainedNoteRevision: record.retainedNoteRevision } : {}), acceptedExtraction: proposed, outcomes: proposedOutcomes, enumeration: enumerationValue }));
          }
          if (!durable?.plan || durable.plan.sourceKind !== record.sourceKind || durable.plan.sourceExternalId !== record.sourceExternalId || durable.plan.sourceVersion !== record.sourceVersion || durable.plan.retainedNoteRevision !== record.retainedNoteRevision || !nonBlank(durable.plan.processorVersion)) fail('producer-durable-plan-unavailable');
          const extraction = acceptedExtraction(durable.plan.acceptedExtraction);
          const plannedOutcomes = durable.plan.outcomes;
          const account = durable.account;
          const shouldProcess = outcomeId => purpose === 'admitted-retry' ? accountOutcome(account, outcomeId)?.status === 'missing' : unfinished(account, outcomeId);
          const obligations = extraction.obligations;
          // A lost receipt or an item resumed through Needs review may already
          // have its only applied outcome. Never recapture or reassign it.
          if (exact && processorVersion.startsWith('outlook-selected-') && obligations.length === 1 &&
              accountOutcome(account, obligations[0].obligationId)?.status === 'applied') {
            counts.processedCount++; counts.actionableCount++; checkpoint = record.checkpoint; continue;
          }
          const knowledgeOutcomeId = extraction.knowledgeMarkdown.trim() ? extraction.knowledgeOutcomeId ?? `${record.sourceExternalId}:information` : null;
          const noAction = extraction.noAction;
          if (noAction && obligations.length === 0 && !knowledgeOutcomeId) {
            if (shouldProcess(noAction.outcomeId)) await recordIntakeOutcome({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, outcomeId: noAction.outcomeId, kind: 'no-action', status: 'no-action', summary: noAction.summary, recordedAt: now() });
            counts.skippedCount += 1; counts.processedCount += 1; checkpoint = record.checkpoint; continue;
          }
          // Only a newly admitted ordinary email is known to precede every capture.
          const firstAdmission = purpose === 'producer' && record.sourceKind === 'email' && durable.disposition === 'recorded';
          const topic = await resolveTopic({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, proposedTopic: extraction.proposedTopic, notePath: extraction.notePath, expectedNoteRevision: record.retainedNoteRevision,
            ...(firstAdmission ? { firstAdmission: durable.plan } : {}) });
          if (!topic || !nonBlank(topic.topicId)) {
            for (const outcome of plannedOutcomes.filter(item => shouldProcess(item.outcomeId))) await recordIntakeOutcome({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, outcomeId: outcome.outcomeId, kind: outcome.kind, status: 'unresolved-topic', summary: 'Topic ownership requires review', recordedAt: now() });
            counts.uncertainCount += 1; counts.processedCount += 1; checkpoint = record.checkpoint; continue;
          }
          if (record.retainedNoteRevision && !topic.evidence) fail('producer-evidence-unavailable');
          let evidence;
          const retainedKnowledge = knowledgeOutcomeId ? accountOutcome(account, knowledgeOutcomeId) : null;
          if (retainedKnowledge?.status === 'quiet') evidence = exactEvidence(retainedKnowledge);
          else if (record.existingEvidence ?? topic.evidence) {
            const selected = record.existingEvidence ?? { topicId: topic.topicId, sourceReferenceId: topic.evidence.sourceReferenceId, sourcePath: topic.evidence.sourcePath ?? topic.evidence.path, sourceReferenceVersion: topic.evidence.sourceReferenceVersion ?? topic.evidence.revision };
            evidence = exactEvidence(selected);
          }
          else if (extraction.knowledgeMarkdown.trim()) {
            if (!nonBlank(topic.noteFolderReferenceId) || !nonBlank(extraction.notePath)) fail('producer-note-destination-unavailable');
            const saved = await saveSourceNote({ topicId: topic.topicId, noteFolderReferenceId: topic.noteFolderReferenceId, sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, path: extraction.notePath, markdown: extraction.knowledgeMarkdown });
            evidence = exactEvidence({ ...saved, topicId: topic.topicId });
            counts.noteCount += saved.replayed === true ? 0 : 1;
          }
          if (knowledgeOutcomeId && shouldProcess(knowledgeOutcomeId)) {
            if (!evidence) fail('producer-evidence-required');
            await recordIntakeOutcome({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, outcomeId: knowledgeOutcomeId, kind: 'information', status: 'quiet', summary: extraction.knowledgeSummary ?? 'Information retained in the Topic Note', topicId: evidence.topicId, sourceReferenceId: evidence.sourceReferenceId, sourcePath: evidence.sourcePath, sourceReferenceVersion: evidence.sourceReferenceVersion, recordedAt: now() });
          }
          if (obligations.length && !evidence) fail('producer-evidence-required');
          for (const obligation of obligations) {
            if (!obligation || !nonBlank(obligation.obligationId) || !nonBlank(obligation.title) || !['explicit', 'inferred', 'idea', 'quoted'].includes(obligation.provenance)) fail('producer-obligation-invalid');
            if (!shouldProcess(obligation.obligationId)) continue;
            const { classification, ...captureObligation } = obligation;
            const params = { ...captureObligation, topicId: topic.topicId, sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, sourceReferenceId: evidence.sourceReferenceId, sourcePath: evidence.sourcePath, sourceReferenceVersion: evidence.sourceReferenceVersion };
            let captured;
            try {
              captured = record.sourceKind === 'chat' ? await captureChatCommitment(params) : await captureSourceCommitment(params);
            } catch (error) {
              if (record.sourceKind !== 'email' || classification !== 'obligation' || obligation.provenance !== 'explicit') throw error;
              // An operator may have committed this very outcome since the
              // producer loaded its account. Only that durable result is proof.
              const latest = accountingResult(await loadIntakeSourceAccount({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion }));
              const recorded = accountOutcome(latest?.account, obligation.obligationId);
              if (recorded?.status !== 'applied' || recorded.sourceKind !== record.sourceKind
                || recorded.sourceExternalId !== record.sourceExternalId || recorded.sourceVersion !== record.sourceVersion || !nonBlank(recorded.loopId)) throw error;
              if (exact) counts.actionableCount++;
              continue;
            }
            const loop = captured?.loop ?? captured?.details?.loop;
            if (!nonBlank(loop?.loopId)) fail('producer-outcome-evidence-required');
            await recordIntakeOutcome({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, outcomeId: obligation.obligationId, kind: classification, status: classification === 'decision' ? 'pending-decision' : 'applied', summary: obligation.title, loopId: loop.loopId, recordedAt: now() });
            counts.actionableCount += 1;
          }
          const noActionOutcome = noAction ?? { outcomeId: `${record.sourceExternalId}:no-action`, summary: 'No action required' };
          if ((noAction || !extraction.knowledgeMarkdown.trim() && obligations.length === 0) && shouldProcess(noActionOutcome.outcomeId)) {
            await recordIntakeOutcome({ sourceKind: record.sourceKind, sourceExternalId: record.sourceExternalId, sourceVersion: record.sourceVersion, outcomeId: noActionOutcome.outcomeId, kind: 'no-action', status: 'no-action', summary: noActionOutcome.summary, recordedAt: now() });
            counts.skippedCount += 1;
          }
          counts.processedCount += 1; checkpoint = record.checkpoint;
        }
        if (counts.uncertainCount > 0) fail('producer-outcomes-unsettled');
        const completedAt = now();
        const status = incompleteEnumeration ? 'incomplete' : counts.processedCount === 0 && counts.uncertainCount === 0 ? 'healthy-empty' : 'healthy-processed';
        const receipt = await recordIntakeReceipt({ sourceKind, runId, checkpoint, status, observedAt: completedAt, ...(status === 'incomplete' ? { continuation } : { lastSuccessfulAt: completedAt }), nextExpectedAt, ...receiptContext, ...receiptCounts() });
        return Object.freeze({ schemaVersion: 1, checkpoint, status, ...counts, ...(continuation ? { continuation: Object.freeze(continuation) } : {}), receipt });
      } catch (error) {
        counts.failedCount += 1;
        await recordIntakeReceipt({ sourceKind, runId, checkpoint, status: 'failed', observedAt: now(), ...(continuation ? { continuation } : {}), ...receiptContext, ...receiptCounts() });
        throw Object.assign(error instanceof Error ? error : new Error('producer-intake-failed'), { checkpoint, counts: Object.freeze({ ...counts }) });
      }
    }
  });
}

function captureId(plan, outcomeId) {
  const hex = createHash('sha256').update(['command-center.source-capture.v1', 'chat', plan.sourceExternalId, plan.sourceVersion, outcomeId].join('\0')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(Number.parseInt(hex[16], 16) & 3 | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Explicit capture-only replay: no scan, extraction, scheduler or producer-health receipt.
export async function processAcceptedChatPlan({ metadata, sourceService, plan, assertCurrent }) {
  requireAcceptedChatScope(metadata);
  const extraction = plan.acceptedExtraction;
  let evidence;
  const information = plan.outcomes.find(item => item.kind === 'information');
  const current = () => loadIntakeSourceAccount(metadata, plan).account;
  const missing = id => current().outcomes.find(item => item.outcomeId === id)?.status === 'missing';
  if (information) {
    const retained = current().outcomes.find(item => item.outcomeId === information.outcomeId);
    if (retained.status === 'quiet') evidence = retained;
    else if (missing(information.outcomeId)) {
      const logicalOperationId = sourceNoteOperationId({ ...plan, topicId: plan.acceptedChat.topicId });
      const saved = await sourceService.notesCreate({ schemaVersion: 1, topicId: plan.acceptedChat.topicId, referenceId: plan.acceptedChat.noteFolderReferenceId, path: extraction.notePath, text: extraction.knowledgeMarkdown, sourceKind: 'note', logicalOperationId, requestId: logicalOperationId });
      assertCurrent();
      const note = saved?.value?.note ?? saved?.note;
      const reference = note?.sourceReference;
      if (!reference || reference.sourceKind !== 'note' || reference.topicId !== plan.acceptedChat.topicId || note.path !== extraction.notePath || reference.observedRevision !== note.revision) fail('unknown', 'The created Note did not return its exact accepted reference.');
      evidence = { topicId: plan.acceptedChat.topicId, sourceReferenceId: reference.referenceId, sourcePath: note.path, sourceReferenceVersion: note.revision };
      recordIntakeOutcome(metadata, { schemaVersion: 1, sourceKind: 'chat', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion, outcomeId: information.outcomeId, kind: 'information', status: 'quiet', summary: extraction.knowledgeSummary ?? 'Information retained in the Topic Note', ...evidence, recordedAt: plan.observedAt });
    }
  }
  for (const obligation of extraction.obligations) {
    if (!missing(obligation.obligationId)) continue;
    const { classification, ...intent } = obligation;
    const captured = await createCommitmentCaptureService({ metadata, sourceService }).capture({ schemaVersion: 1, logicalOperationId: captureId(plan, obligation.obligationId), sourceKind: 'chat', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion, topicId: plan.acceptedChat.topicId, ...intent, ...(classification === 'decision' ? { classification } : {}), ...(evidence ? { sourceReferenceId: evidence.sourceReferenceId, sourcePath: evidence.sourcePath, sourceReferenceVersion: evidence.sourceReferenceVersion } : {}), occurredAt: plan.observedAt, observedAt: plan.observedAt, historicalBaseline: false });
    assertCurrent();
    recordIntakeOutcome(metadata, { schemaVersion: 1, sourceKind: 'chat', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion, outcomeId: obligation.obligationId, kind: classification, status: classification === 'decision' ? 'pending-decision' : 'applied', summary: obligation.title, loopId: captured.loop.loopId, recordedAt: plan.observedAt });
  }
  if (extraction.noAction && missing(extraction.noAction.outcomeId)) recordIntakeOutcome(metadata, { schemaVersion: 1, sourceKind: 'chat', sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion, ...extraction.noAction, kind: 'no-action', status: 'no-action', recordedAt: plan.observedAt });
  assertCurrent();
  return loadIntakeSourceAccount(metadata, plan);
}
