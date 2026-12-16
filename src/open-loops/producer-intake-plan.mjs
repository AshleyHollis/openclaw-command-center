import { createHash } from 'node:crypto';
import { normalizeAcceptedExtraction } from './intake-accounting.mjs';

const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]))
  : value;
function text(value, maximum, code = 'producer-plan-invalid') {
  if (!nonBlank(value) || value !== value.trim() || value.length > maximum) fail(code);
  return value;
}
function instant(value) {
  const selected = text(value, 64);
  if (!Number.isFinite(Date.parse(selected))) fail('producer-plan-invalid');
  return new Date(selected).toISOString();
}
function count(value) { if (!Number.isSafeInteger(value) || value < 0) fail('producer-plan-invalid'); return value; }
export function normalizeProducerIntakeScope(value, recordCount = 0) {
  const keys = ['accountBinding', 'folders', 'sinceUtc', 'beforeUtc', 'maxMessages', 'batchKind'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)) || !Array.isArray(value.folders) || value.folders.length < 1 || value.folders.length > 10 || !['canary', 'bounded'].includes(value.batchKind)) fail('producer-plan-invalid');
  const folders = value.folders.map(folder => text(folder, 200));
  const maxMessages = count(value.maxMessages);
  const sinceUtc = instant(value.sinceUtc); const beforeUtc = instant(value.beforeUtc);
  if (new Set(folders).size !== folders.length || maxMessages < 1 || maxMessages > 50 || value.batchKind === 'canary' && maxMessages > 5 || recordCount > maxMessages || Date.parse(sinceUtc) >= Date.parse(beforeUtc)) fail('producer-plan-invalid');
  return Object.freeze({ accountBinding: text(value.accountBinding, 300), folders: Object.freeze(folders), sinceUtc, beforeUtc, maxMessages, batchKind: value.batchKind });
}
function enumeration(value, recordCount, maxMessages) {
  const selected = value ?? { scope: 'complete', scannedCount: recordCount, remainingCount: 0, failedReadCount: 0, scanCapReached: false };
  const keys = ['scope', 'scannedCount', 'remainingCount', 'failedReadCount', 'scanCapReached', 'scopeId', 'resumeCursor'];
  if (!selected || typeof selected !== 'object' || Array.isArray(selected) || Object.keys(selected).some(key => !keys.includes(key)) || !['complete', 'bounded', 'partial'].includes(selected.scope) || typeof selected.scanCapReached !== 'boolean') fail('producer-plan-invalid');
  const result = { scope: selected.scope, scannedCount: count(selected.scannedCount), remainingCount: count(selected.remainingCount), failedReadCount: count(selected.failedReadCount), scanCapReached: selected.scanCapReached };
  if (result.scannedCount < recordCount || result.scannedCount > maxMessages) fail('producer-plan-invalid');
  const incomplete = result.scope !== 'complete' || result.remainingCount > 0 || result.failedReadCount > 0 || result.scanCapReached;
  if (incomplete) { result.scopeId = text(selected.scopeId, 500); result.resumeCursor = text(selected.resumeCursor, 1000); }
  else if (selected.scopeId !== undefined || selected.resumeCursor !== undefined) fail('producer-plan-invalid');
  return Object.freeze(result);
}

export function normalizeProducerIntakePlan(input) {
  const keys = ['schemaVersion', 'purpose', 'runId', 'sourceKind', 'sourceNamespace', 'scope', 'processorVersion', 'nextExpectedAt', 'enumeration', 'records', 'exactReviewDigest'];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key)) || input.schemaVersion !== 1 || !['command-center-producer-intake', 'command-center-exact-email'].includes(input.purpose) || input.sourceKind !== 'email' || !Array.isArray(input.records) || input.records.length > 50) fail('producer-plan-invalid');
  const records = input.records.map(record => {
    const recordKeys = ['schemaVersion', 'sourceExternalId', 'sourceVersion', 'checkpoint', 'retainedNoteRevision', 'acceptedExtraction'];
    if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).some(key => !recordKeys.includes(key)) || record.schemaVersion !== 1) fail('producer-plan-invalid');
    try {
      const acceptedExtraction = normalizeAcceptedExtraction(record.acceptedExtraction);
      const retainedNoteRevision = record.retainedNoteRevision === undefined ? undefined : text(record.retainedNoteRevision, 100);
      if (acceptedExtraction.notePath && !/^sha256:[a-f0-9]{64}$/u.test(retainedNoteRevision ?? '')) fail('producer-plan-invalid');
      return Object.freeze({ schemaVersion: 1, sourceExternalId: text(record.sourceExternalId, 1000), sourceVersion: text(record.sourceVersion, 300), checkpoint: text(record.checkpoint, 1000), ...(retainedNoteRevision ? { retainedNoteRevision } : {}), acceptedExtraction });
    } catch (error) { if (error?.code === 'producer-plan-invalid') throw error; fail('producer-plan-invalid'); }
  });
  if (new Set(records.map(record => `${record.sourceExternalId}\0${record.sourceVersion}`)).size !== records.length) fail('producer-plan-invalid');
  const scope = normalizeProducerIntakeScope(input.scope, records.length);
  const exact = input.purpose === 'command-center-exact-email';
  const selected = /^outlook-selected-(payment|reply|approval)-v2$/u.exec(input.processorVersion)?.[1];
  if (String(input.processorVersion).startsWith('outlook-selected-') && !selected) fail('producer-plan-invalid');
  const selectedDate = records[0]?.checkpoint.slice(74);
  const action = records[0]?.acceptedExtraction.obligations[0];
  if (selected && (scope.folders[0] !== 'inbox' || scope.batchKind !== 'canary' ||
      !/^sha256:[a-f0-9]{64}$/u.test(scope.accountBinding) || !/^[a-f0-9]{64}$/u.test(action?.obligationId) ||
      action.correlationId !== undefined || action.correlationNamespace !== undefined || action.paymentIdentity !== undefined ||
      (selectedDate && (action.dueAt !== undefined || !action.title.endsWith('(due ' + selectedDate + ')') ||
        instant(selectedDate).slice(0, 10) !== selectedDate)) ||
      (action.dueAt !== undefined && instant(action.dueAt) !== action.dueAt.replace(/Z$/u, '.000Z')))) fail('producer-plan-invalid');
  if (selected && (!exact || input.sourceNamespace !== 'microsoft-graph:' + scope.accountBinding ||
      !/^selected:[a-f0-9]{64}(?::\d{4}-\d\d-\d\d)?$/u.test(records[0]?.checkpoint) ||
      input.runId !== 'outlook-exact-' + records[0]?.acceptedExtraction.obligations[0]?.obligationId)) fail('producer-plan-invalid');
  // The frozen operator review includes the exact reader URL and observation
  // time as well as the action intent. A fresh review cannot reuse this admission.
  if (!exact && input.exactReviewDigest !== undefined) fail('producer-plan-invalid');
  if (exact && (!/^sha256:[a-f0-9]{64}$/u.test(text(input.exactReviewDigest, 71)) || input.nextExpectedAt !== undefined || scope.maxMessages !== 1 || scope.folders.length !== 1 ||
      records.length !== 1 || input.enumeration !== undefined || !records[0].retainedNoteRevision ||
      !records[0].acceptedExtraction.notePath || records[0].acceptedExtraction.obligations.length !== 1 ||
      records[0].acceptedExtraction.knowledgeMarkdown || records[0].acceptedExtraction.noAction ||
      records[0].acceptedExtraction.obligations[0].obligationKind !== (selected && selected !== 'payment' ? undefined : 'payment') ||
      records[0].acceptedExtraction.obligations[0].provenance !== 'explicit' ||
      records[0].acceptedExtraction.obligations[0].classification !== 'obligation')) fail('producer-plan-invalid');
  return Object.freeze({ schemaVersion: 1, purpose: input.purpose, runId: text(input.runId, 300), sourceKind: input.sourceKind, sourceNamespace: text(input.sourceNamespace, 300), scope,
    processorVersion: text(input.processorVersion, 300), ...(exact ? { exactReviewDigest: input.exactReviewDigest } : { nextExpectedAt: instant(input.nextExpectedAt), enumeration: enumeration(input.enumeration, records.length, scope.maxMessages) }), records: Object.freeze(records) });
}

export function producerIntakePlanDigest(input) {
  const plan = normalizeProducerIntakePlan(input);
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(plan))).digest('hex')}`;
}
