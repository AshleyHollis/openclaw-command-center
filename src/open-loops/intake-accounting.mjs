import { normalizePaymentIdentity } from './payment-identity.mjs';
import { createHash } from 'node:crypto';
import { sourceError } from '../sources/errors.mjs';
import { assertAcceptedChatEffect } from './accepted-chat-scope.mjs';

const sourceKinds = new Set(['email', 'chat', 'note']);
const outcomeKinds = new Set(['obligation', 'decision', 'information', 'no-action']);
const outcomeStatuses = new Set(['applied', 'pending-decision', 'quiet', 'no-action', 'unresolved-topic', 'failed', 'unknown']);
const provisionalStatuses = new Set(['unresolved-topic', 'failed', 'unknown']);
const unsettledLoopStates = new Set(['suggested', 'decision-needed', 'uncertain']);
const completedOutcomeStatus = new Map([
  ['obligation', 'applied'], ['decision', 'pending-decision'],
  ['information', 'quiet'], ['no-action', 'no-action']
]);
const provisionalOutcomeStatuses = new Set(['unresolved-topic', 'failed', 'unknown']);

export function matchesIntakeOutcomeKind(kind, status) {
  return completedOutcomeStatus.get(kind) === status || provisionalOutcomeStatuses.has(status);
}

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]))
  : value;
const digest = value => `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`;
function stableUuid(value) { const hex = createHash('sha256').update(value).digest('hex').slice(0, 32).split(''); hex[12] = '4'; hex[16] = ['8', '9', 'a', 'b'][Number.parseInt(hex[16], 16) % 4]; return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex.slice(12, 16).join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`; }
const fail = (code, message = code) => { throw sourceError(code, message); };
function text(value, name, limit = 500) { if (typeof value !== 'string' || !value.trim() || value.length > limit) fail('invalid-request', `${name} is invalid.`); return value.trim(); }
function instant(value, name) { const result = text(value, name, 64); if (!Number.isFinite(Date.parse(result))) fail('invalid-request', `${name} is invalid.`); return new Date(result).toISOString(); }
function count(value, name) { if (!Number.isSafeInteger(value) || value < 0) fail('invalid-request', `${name} is invalid.`); return value; }
function jsonObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid-request', `${name} is invalid.`);
  let encoded;
  try { encoded = JSON.stringify(value); } catch { fail('invalid-request', `${name} is invalid.`); }
  if (!encoded || encoded.length > 262_144) fail('invalid-request', `${name} is invalid.`);
  return Object.freeze(JSON.parse(encoded));
}
const extractionKeys = new Set(['schemaVersion', 'proposedTopic', 'notePath', 'knowledgeMarkdown', 'knowledgeOutcomeId', 'knowledgeSummary', 'obligations', 'noAction']);
const obligationKeys = new Set(['obligationId', 'title', 'classification', 'obligationKind', 'provenance', 'correlationNamespace', 'correlationId', 'confidence', 'dueAt', 'reviewAt', 'plannedAt', 'importance', 'importanceOrigin', 'effortMinutes', 'contexts', 'dependencies', 'paymentIdentity']);
export function normalizeAcceptedExtraction(input) {
  const value = jsonObject(input, 'acceptedExtraction');
  if (value.schemaVersion !== 1 || Object.keys(value).some(key => !extractionKeys.has(key)) || !Array.isArray(value.obligations) || value.obligations.length > 100 || typeof value.notePath !== 'string' || value.notePath.length > 1000 || typeof value.knowledgeMarkdown !== 'string' || value.knowledgeMarkdown.length > 262_144) fail('invalid-request', 'acceptedExtraction is invalid.');
  if (value.proposedTopic !== undefined && value.proposedTopic !== null && (typeof value.proposedTopic !== 'string' || !value.proposedTopic.trim() || value.proposedTopic.length > 200)) fail('invalid-request', 'acceptedExtraction.proposedTopic is invalid.');
  for (const field of ['knowledgeOutcomeId', 'knowledgeSummary']) if (value[field] !== undefined) text(value[field], `acceptedExtraction.${field}`, field === 'knowledgeSummary' ? 300 : 500);
  const obligations = value.obligations.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !obligationKeys.has(key))) fail('invalid-request', `acceptedExtraction.obligations[${index}] is invalid.`);
    const normalized = { ...item, obligationId: text(item.obligationId, `acceptedExtraction.obligations[${index}].obligationId`, 300), title: text(item.title, `acceptedExtraction.obligations[${index}].title`, 500), provenance: item.provenance, classification: item.classification ?? 'obligation' };
    if (!['explicit', 'inferred', 'idea', 'quoted'].includes(normalized.provenance) || !['obligation', 'decision'].includes(normalized.classification)) fail('invalid-request', `acceptedExtraction.obligations[${index}] is invalid.`);
    if (normalized.obligationKind !== undefined && (normalized.obligationKind !== 'payment' || normalized.classification !== 'obligation')) fail('invalid-request', `acceptedExtraction.obligations[${index}] cannot use that obligationKind.`);
    if (item.paymentIdentity !== undefined) {
      if (normalized.classification !== 'obligation' || normalized.obligationKind !== 'payment' || normalized.provenance !== 'explicit') fail('invalid-request', 'Accepted payment identity requires an explicit payment obligation.');
      normalized.paymentIdentity = normalizePaymentIdentity(item.paymentIdentity);
    }
    return Object.freeze(normalized);
  });
  if (value.noAction !== undefined && (!value.noAction || typeof value.noAction !== 'object' || Array.isArray(value.noAction) || Object.keys(value.noAction).some(key => !['outcomeId', 'summary'].includes(key)))) fail('invalid-request', 'acceptedExtraction.noAction is invalid.');
  const noAction = value.noAction === undefined ? undefined : Object.freeze({ outcomeId: text(value.noAction.outcomeId, 'acceptedExtraction.noAction.outcomeId', 300), summary: text(value.noAction.summary, 'acceptedExtraction.noAction.summary', 300) });
  return Object.freeze({ schemaVersion: 1, ...(value.proposedTopic !== undefined ? { proposedTopic: value.proposedTopic } : {}), notePath: value.notePath, knowledgeMarkdown: value.knowledgeMarkdown, ...(value.knowledgeOutcomeId !== undefined ? { knowledgeOutcomeId: value.knowledgeOutcomeId.trim() } : {}), ...(value.knowledgeSummary !== undefined ? { knowledgeSummary: value.knowledgeSummary.trim() } : {}), obligations: Object.freeze(obligations), ...(noAction ? { noAction } : {}) });
}
function sourceIdentity(input) {
  return Object.freeze({
    sourceKind: sourceKinds.has(input?.sourceKind) ? input.sourceKind : fail('invalid-request', 'sourceKind is invalid.'),
    sourceExternalId: text(input.sourceExternalId, 'sourceExternalId'),
    sourceVersion: text(input.sourceVersion, 'sourceVersion', 300)
  });
}

export function normalizeIntakeSourcePlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-request', 'Intake source plan is invalid.');
  const allowed = ['schemaVersion', 'sourceKind', 'sourceExternalId', 'sourceVersion', 'checkpoint', 'observedAt', 'processorVersion', 'retainedNoteRevision', 'acceptedExtraction', 'outcomes', 'enumeration', 'acceptedChat'];
  if (input.schemaVersion !== 1 || Object.keys(input).some(key => !allowed.includes(key)) || !Array.isArray(input.outcomes) || input.outcomes.length < 1 || input.outcomes.length > 100) fail('invalid-request', 'Intake source plan is invalid.');
  const source = sourceIdentity(input);
  if (source.sourceKind !== 'email' && input.acceptedExtraction?.obligations?.some(item => item.paymentIdentity !== undefined)) fail('invalid-request', 'Structured payment identity is supported only for email intake.');
  const outcomes = input.outcomes.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !['outcomeId', 'kind'].includes(key)) || !outcomeKinds.has(item.kind)) fail('invalid-request', `outcomes[${index}] is invalid.`);
    return Object.freeze({ outcomeId: text(item.outcomeId, `outcomes[${index}].outcomeId`, 300), kind: item.kind });
  });
  if (new Set(outcomes.map(item => item.outcomeId)).size !== outcomes.length) fail('invalid-request', 'Intake outcome identities must be unique.');
  const enumeration = input.enumeration ?? { scope: 'complete', scannedCount: 1, remainingCount: 0, failedReadCount: 0, scanCapReached: false };
  if (!enumeration || typeof enumeration !== 'object' || Array.isArray(enumeration) || Object.keys(enumeration).some(key => !['scope', 'scannedCount', 'remainingCount', 'failedReadCount', 'scanCapReached', 'scopeId', 'resumeCursor'].includes(key)) || !['complete', 'bounded', 'partial'].includes(enumeration.scope) || typeof enumeration.scanCapReached !== 'boolean') fail('invalid-request', 'enumeration is invalid.');
  const incomplete = enumeration.scope !== 'complete' || enumeration.remainingCount > 0 || enumeration.failedReadCount > 0 || enumeration.scanCapReached;
  if (incomplete && (enumeration.scopeId === undefined || enumeration.resumeCursor === undefined)) fail('invalid-request', 'Incomplete enumeration requires an exact resume scope and cursor.');
  const retainedNoteRevision = input.retainedNoteRevision === undefined ? undefined : text(input.retainedNoteRevision, 'retainedNoteRevision', 100);
  return Object.freeze({ schemaVersion: 1, ...source, ...(input.acceptedChat === undefined ? {} : { acceptedChat: jsonObject(input.acceptedChat, 'acceptedChat') }), checkpoint: text(input.checkpoint, 'checkpoint'), observedAt: instant(input.observedAt, 'observedAt'), processorVersion: text(input.processorVersion, 'processorVersion', 300), ...(retainedNoteRevision ? { retainedNoteRevision } : {}), acceptedExtraction: normalizeAcceptedExtraction(input.acceptedExtraction), outcomes: Object.freeze(outcomes), enumeration: Object.freeze({ scope: enumeration.scope, scannedCount: count(enumeration.scannedCount, 'scannedCount'), remainingCount: count(enumeration.remainingCount, 'remainingCount'), failedReadCount: count(enumeration.failedReadCount, 'failedReadCount'), scanCapReached: enumeration.scanCapReached, ...(incomplete ? { scopeId: text(enumeration.scopeId, 'scopeId'), resumeCursor: text(enumeration.resumeCursor, 'resumeCursor') } : {}) }) });
}

export function recordIntakeSourcePlan(metadata, input) {
  if (!metadata?.commitIntakeAccountingOperation) throw new TypeError('Intake accounting requires metadata ownership.');
  const plan = normalizeIntakeSourcePlan(input);
  if (plan.sourceKind === 'chat') assertAcceptedChatEffect(metadata, plan, 'plan');
  const identity = { schemaVersion: 1, ...(plan.acceptedChat ? { acceptedChat: plan.acceptedChat } : {}), sourceKind: plan.sourceKind, sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion, checkpoint: plan.checkpoint, processorVersion: plan.processorVersion, ...(plan.retainedNoteRevision ? { retainedNoteRevision: plan.retainedNoteRevision } : {}), acceptedExtraction: plan.acceptedExtraction, outcomes: plan.outcomes, enumeration: plan.enumeration };
  const logicalOperationId = stableUuid(`command-center:intake-source:${plan.sourceKind}:${plan.sourceExternalId}:${plan.sourceVersion}`);
  const intentDigest = digest(identity);
  const committed = metadata.commitIntakeAccountingOperation({ logicalOperationId, intentDigest, operationKind: `intake-source.${plan.sourceKind}.v1`, state: 'applied', resultStatus: 'planned', resultIdentity: JSON.stringify(plan), observedRevision: plan.sourceVersion, createdAt: plan.observedAt });
  let durablePlan;
  try { durablePlan = JSON.parse(committed.operation.resultIdentity); } catch { fail('conflict', 'The durable intake source plan is unavailable.'); }
  const account = projectIntakeAccounts(metadata, plan.sourceKind).find(item => item.sourceExternalId === plan.sourceExternalId && item.sourceVersion === plan.sourceVersion);
  return Object.freeze({ schemaVersion: 1, disposition: committed.disposition, logicalOperationId, plan: Object.freeze(durablePlan), account });
}

export function loadIntakeSourceAccount(metadata, input) {
  if (!metadata?.getOperation) throw new TypeError('Intake accounting requires metadata ownership.');
  const source = sourceIdentity(input);
  const selected = readIntakePlan(metadata, source);
  if (!selected) return null;
  const account = projectIntakeAccounts(metadata, source.sourceKind).find(item => item.sourceExternalId === source.sourceExternalId && item.sourceVersion === source.sourceVersion);
  return Object.freeze({ schemaVersion: 1, ...selected, account });
}

function readIntakePlan(metadata, source) {
  const logicalOperationId = stableUuid(`command-center:intake-source:${source.sourceKind}:${source.sourceExternalId}:${source.sourceVersion}`);
  const operation = metadata.getOperation(logicalOperationId);
  if (!operation) return null;
  const plan = parsedResult(operation);
  if (!plan || plan.sourceKind !== source.sourceKind || plan.sourceExternalId !== source.sourceExternalId || plan.sourceVersion !== source.sourceVersion) fail('conflict', 'The durable intake source plan is unavailable.');
  return { logicalOperationId, plan: Object.freeze(plan) };
}

export function normalizeIntakeOutcome(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-request', 'Intake outcome is invalid.');
  const allowed = ['schemaVersion', 'sourceKind', 'sourceExternalId', 'sourceVersion', 'outcomeId', 'kind', 'status', 'summary', 'loopId', 'topicId', 'sourceReferenceId', 'sourcePath', 'sourceReferenceVersion', 'recordedAt', 'errorCode'];
  if (input.schemaVersion !== 1 || Object.keys(input).some(key => !allowed.includes(key)) || !outcomeKinds.has(input.kind) || !outcomeStatuses.has(input.status)) fail('invalid-request', 'Intake outcome is invalid.');
  const source = sourceIdentity(input);
  const value = { schemaVersion: 1, ...source, outcomeId: text(input.outcomeId, 'outcomeId', 300), kind: input.kind, status: input.status, summary: text(input.summary, 'summary', 300), recordedAt: instant(input.recordedAt, 'recordedAt') };
  if (input.loopId !== undefined) value.loopId = text(input.loopId, 'loopId', 300);
  if (input.topicId !== undefined) value.topicId = text(input.topicId, 'topicId', 300);
  if (input.sourceReferenceId !== undefined) value.sourceReferenceId = text(input.sourceReferenceId, 'sourceReferenceId', 300);
  if (input.sourcePath !== undefined) value.sourcePath = text(input.sourcePath, 'sourcePath', 1000);
  if (input.sourceReferenceVersion !== undefined) value.sourceReferenceVersion = text(input.sourceReferenceVersion, 'sourceReferenceVersion', 300);
  if (input.errorCode !== undefined) value.errorCode = text(input.errorCode, 'errorCode', 100);
  if (['applied', 'pending-decision'].includes(value.status) && !value.loopId) fail('invalid-request', 'An actionable intake outcome requires loopId.');
  if (value.status === 'quiet' && (!value.topicId || !value.sourceReferenceId || !value.sourcePath || !value.sourceReferenceVersion)) fail('invalid-request', 'A quiet intake outcome requires exact Source Reference evidence.');
  if (value.status === 'pending-decision' && value.kind !== 'decision') fail('invalid-request', 'Only a decision outcome can remain pending.');
  return Object.freeze(value);
}

function outcomeOperationId(outcome) {
  const suffix = provisionalStatuses.has(outcome.status) ? `:${outcome.status}` : '';
  return stableUuid(`command-center:intake-outcome:${outcome.sourceKind}:${outcome.sourceExternalId}:${outcome.sourceVersion}:${outcome.outcomeId}${suffix}`);
}

export function planIntakeOutcomeOperation(input) {
  const outcome = normalizeIntakeOutcome(input);
  const logicalOperationId = outcomeOperationId(outcome);
  const intent = { schemaVersion: 1, sourceKind: outcome.sourceKind, sourceExternalId: outcome.sourceExternalId, sourceVersion: outcome.sourceVersion, outcomeId: outcome.outcomeId, kind: outcome.kind };
  const { recordedAt: _recordedAt, ...semanticResult } = outcome;
  const intentDigest = digest({ ...intent, result: semanticResult });
  return Object.freeze({ logicalOperationId, intentDigest, operationKind: `intake-outcome.${outcome.sourceKind}.v1`, state: ['failed', 'unknown'].includes(outcome.status) ? 'not-applied' : 'applied', resultStatus: outcome.status, resultIdentity: JSON.stringify(outcome), observedRevision: outcome.sourceVersion, createdAt: outcome.recordedAt });
}

export function recordIntakeOutcome(metadata, input) {
  if (!metadata?.commitIntakeAccountingOperation) throw new TypeError('Intake accounting requires metadata ownership.');
  const outcome = normalizeIntakeOutcome(input);
  if (outcome.sourceKind === 'chat') assertAcceptedChatEffect(metadata, outcome, 'outcome');
  const operation = planIntakeOutcomeOperation(outcome);
  const committed = metadata.commitIntakeAccountingOperation(operation);
  let durableOutcome;
  try { durableOutcome = JSON.parse(committed.operation.resultIdentity); } catch { fail('conflict', 'The durable intake outcome is unavailable.'); }
  return Object.freeze({ schemaVersion: 1, disposition: committed.disposition, logicalOperationId: operation.logicalOperationId, outcome: Object.freeze(durableOutcome) });
}

function parsedResult(operation) { try { return JSON.parse(operation?.resultIdentity ?? 'null'); } catch { return null; } }

function readAcceptedEmailOutcome(metadata, { sourceExternalId, sourceVersion, outcomeId }) {
  const id = stableUuid(`command-center:intake-outcome:email:${sourceExternalId}:${sourceVersion}:${outcomeId}`);
  const operation = metadata.getOperation(id);
  const evidence = parsedResult(operation);
  if (operation?.operationKind !== 'intake-outcome.email.v1' || operation.state !== 'applied' || operation.resultStatus !== evidence?.status
    || operation.observedRevision !== sourceVersion || evidence?.sourceKind !== 'email' || evidence.sourceExternalId !== sourceExternalId
    || evidence.sourceVersion !== sourceVersion || evidence.outcomeId !== outcomeId) return null;
  return evidence;
}

export function readAcceptedEmailNote(metadata, selector) {
  const evidence = readAcceptedEmailOutcome(metadata, selector);
  if (evidence?.kind !== 'information'
    || evidence.status !== 'quiet' || ![evidence.topicId, evidence.sourceReferenceId, evidence.sourcePath, evidence.sourceReferenceVersion].every(value => typeof value === 'string' && value.trim())) return null;
  return Object.freeze({ topicId: evidence.topicId, referenceId: evidence.sourceReferenceId, path: evidence.sourcePath,
    observedRevision: evidence.sourceReferenceVersion });
}

export function listAcceptedEmailCommitmentOutcomes(metadata, { sourceExternalId, sourceVersion }) {
  const source = { sourceKind: 'email', sourceExternalId, sourceVersion };
  const { plan } = readIntakePlan(metadata, source) ?? {};
  if (!plan) return [];
  const accepted = new Map(plan.acceptedExtraction.obligations.filter(item => item.provenance === 'explicit')
    .map(item => [item.obligationId, item.classification]));
  return plan.outcomes.flatMap(({ outcomeId, kind }) => {
    if (accepted.get(outcomeId) !== kind || !['obligation', 'decision'].includes(kind)) return [];
    const result = readAcceptedEmailOutcome(metadata, { ...source, outcomeId });
    const status = kind === 'obligation' ? 'applied' : 'pending-decision';
    return result?.kind === kind && result.status === status && result.loopId ? [{ outcomeId, loopId: result.loopId }] : [];
  });
}

export function readEntityEmailNote(metadata, item) {
  const accepted = readAcceptedEmailNote(metadata, item);
  if (!accepted) return null;
  const revision = metadata.resolveEmailSupportingNoteRevision?.(item, accepted) ?? accepted.observedRevision;
  return { accepted, current: { ...accepted, observedRevision: revision } };
}

export function findAcceptedEmailForNote(metadata, note, { includeSupportingRevisions = false } = {}) {
  const exact = metadata.findAcceptedEmailNoteOutcomes(note);
  const candidates = !exact.length && includeSupportingRevisions
    ? metadata.findAcceptedEmailNoteOutcomes({ ...note, observedRevision: null }) : exact;
  if (candidates.length !== 1) return null;
  const { sourceExternalId, sourceVersion, outcomeId } = parsedResult(candidates[0]) ?? {};
  if (![sourceExternalId, sourceVersion, outcomeId].every(value => typeof value === 'string' && value.trim())) return null;
  const evidence = { sourceExternalId, sourceVersion, outcomeId, noteRevision: note.observedRevision };
  const selected = includeSupportingRevisions ? readEntityEmailNote(metadata, evidence)?.current : readAcceptedEmailNote(metadata, evidence);
  return selected && Object.keys(selected).every(key => selected[key] === note[key]) ? evidence : null;
}

// Internal preflight for an exact routing decision. The write owner must
// repeat these checks in the capture transaction and verify the retained Note.
export function inspectEmailIntakeResumeSelection(metadata, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.schemaVersion !== 1 ||
      Object.keys(input).some(key => !['schemaVersion', 'sourceExternalId', 'sourceVersion', 'outcomeId', 'expectedOutcomeRevision', 'topicId', 'expectedTopicRevision'].includes(key)) ||
      !Number.isSafeInteger(input.expectedTopicRevision) || input.expectedTopicRevision < 0) fail('invalid-request', 'An exact email outcome and Topic revision are required.');
  const source = sourceIdentity({ ...input, sourceKind: 'email' });
  const outcomeId = text(input.outcomeId, 'outcomeId', 300);
  const topicId = text(input.topicId, 'topicId', 300);
  const expectedOutcomeRevision = text(input.expectedOutcomeRevision, 'expectedOutcomeRevision', 71);
  if (!/^sha256:[a-f0-9]{64}$/u.test(expectedOutcomeRevision)) fail('invalid-request', 'The reviewed outcome revision is required.');
  const selected = readIntakePlan(metadata, source);
  const outcomeFor = status => parsedResult(metadata.getOperation(outcomeOperationId({ ...source, outcomeId, status })));
  const outcome = outcomeFor('unresolved-topic');
  const failed = outcomeFor('failed');
  if (!selected || !outcome || outcome.kind !== 'obligation' || digest(outcome) !== expectedOutcomeRevision || outcomeFor('applied') ||
      failed && Date.parse(failed.recordedAt) >= Date.parse(outcome.recordedAt)) {
    fail('conflict', 'The exact unresolved intake outcome changed or is unavailable.');
  }
  if (outcomeFor('unknown')) {
    fail('unknown', 'An earlier effect is still unverified.');
  }
  const superseded = metadata.listOperations().filter(operation => operation.operationKind === 'intake-source.email.v1')
    .map(parsedResult).some(plan => plan?.sourceExternalId === source.sourceExternalId &&
      plan.sourceVersion !== source.sourceVersion && Date.parse(plan.observedAt) >= Date.parse(selected.plan.observedAt));
  if (superseded) fail('conflict', 'A newer source revision supersedes the selected outcome.');
  const extraction = selected.plan.acceptedExtraction;
  const obligation = extraction.obligations.find(item => item.obligationId === outcomeId);
  if (!obligation || obligation.provenance !== 'explicit' || obligation.classification !== 'obligation') {
    fail('invalid-request', 'Assign and resume requires one explicit email obligation.');
  }
  if (!extraction.notePath || !selected.plan.retainedNoteRevision) {
    fail('source-recovery', 'An exact retained Note revision is missing from the admitted plan.');
  }
  const topic = metadata.getTopic(topicId);
  if (!topic || topic.lifecycle !== 'active' || topic.paraCategory === 'archive' || topic.revision !== input.expectedTopicRevision) {
    fail('conflict', 'The selected Topic changed or is unavailable.');
  }
  return Object.freeze({
    schemaVersion: 1, source, outcomeId, expectedOutcomeRevision, topicId,
    expectedTopicRevision: topic.revision, observedAt: selected.plan.observedAt, obligation: Object.freeze(obligation),
    notePath: extraction.notePath, retainedNoteRevision: selected.plan.retainedNoteRevision
  });
}

export function projectIntakeAccounts(metadata, sourceKind, limit) {
  if (!sourceKinds.has(sourceKind) || limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)) fail('invalid-request', 'Intake account projection is invalid.');
  const operations = metadata?.listOperations?.() ?? [];
  const allPlans = operations.filter(item => item.operationKind === `intake-source.${sourceKind}.v1`).map(operation => ({ operation, plan: parsedResult(operation) })).filter(item => item.plan).reverse();
  const plans = limit === undefined ? allPlans : allPlans.slice(0, limit);
  const outcomes = operations.filter(item => item.operationKind === `intake-outcome.${sourceKind}.v1`).map(parsedResult).filter(Boolean);
  return Object.freeze(plans.map(({ plan }) => {
    const matching = new Map();
    for (const item of outcomes) {
      if (item.sourceExternalId !== plan.sourceExternalId || item.sourceVersion !== plan.sourceVersion) continue;
      const previous = matching.get(item.outcomeId);
      if (!previous || provisionalStatuses.has(previous.status) || !provisionalStatuses.has(item.status)) matching.set(item.outcomeId, item);
    }
    const projected = plan.outcomes.map(expected => {
      const outcome = matching.get(expected.outcomeId);
      if (!outcome) return Object.freeze({ ...expected, status: 'missing' });
      if (outcome.kind !== expected.kind || !matchesIntakeOutcomeKind(expected.kind, outcome.status)) {
        return Object.freeze({ ...expected, status: 'unknown', errorCode: 'intake-outcome-kind-mismatch' });
      }
      const loop = outcome.loopId ? metadata.getOpenLoop?.(outcome.loopId) : null;
      const clarified = outcome.status === 'pending-decision' && loop && !unsettledLoopStates.has(loop.state);
      return Object.freeze({ ...outcome, ...(outcome.status === 'unresolved-topic' ? { revision: digest(outcome) } : {}),
        ...(clarified ? { status: 'clarified', loopRevision: loop.revision } : loop ? { loopRevision: loop.revision } : {}) });
    });
    const accounted = projected.every(item => item.status !== 'missing');
    const resolved = accounted && projected.every(item => !['pending-decision', 'unresolved-topic', 'failed', 'unknown'].includes(item.status));
    return Object.freeze({ schemaVersion: 1, sourceKind, sourceExternalId: plan.sourceExternalId, sourceVersion: plan.sourceVersion, checkpoint: plan.checkpoint, observedAt: plan.observedAt, enumeration: plan.enumeration, accounted, resolved, counts: Object.freeze({ expected: projected.length, accounted: projected.filter(item => item.status !== 'missing').length, obligations: projected.filter(item => item.kind === 'obligation').length, decisionsPending: projected.filter(item => item.status === 'pending-decision').length, quiet: projected.filter(item => item.status === 'quiet').length, unresolvedTopics: projected.filter(item => item.status === 'unresolved-topic').length, failed: projected.filter(item => ['failed', 'unknown'].includes(item.status)).length }), outcomes: Object.freeze(projected) });
  }));
}
