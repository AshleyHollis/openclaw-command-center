import { createHash } from 'node:crypto';
import { normalizeLoop, normalizeObservation } from './contracts.mjs';
import { confirmedAppointmentSubject, newConfirmedAppointment } from './confirmed-appointment.mjs';

const dispositions = new Set(['informational', 'explicit-request', 'potential-obligation', 'confirmed-obligation', 'source-reminder']);
const requestKinds = new Set(['none', 'reply', 'payment', 'review', 'form', 'confirm-appointment']);
const channels = new Set(['email', 'sms']);
const supplierKinds = new Set(['quote', 'support-waiting', 'appointment-confirmed']);
const keys = new Set([
  'schemaVersion', 'channel', 'source', 'occurredAt', 'observedAt', 'historicalBaseline', 'topicId',
  'disposition', 'requestKind', 'explicitRequest', 'summary', 'payee', 'purpose', 'amount',
  'currency', 'dueAt', 'deadlineAt', 'authorityId', 'invoiceId', 'accountId', 'obligationId', 'conversationId',
  'appointmentId', 'attachmentIds', 'evidenceSelectors', 'mailboxBinding', 'mailboxSystem', 'supplierEvent', 'supportingNote'
]);
const sourceKeys = new Set(['system', 'externalId', 'version']);

function fail(message) { throw new TypeError(message); }
function text(value, field, maximum = 300) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maximum) fail(`${field} must be a non-blank string of at most ${maximum} characters`);
  return value.trim();
}
function optionalText(value, field, maximum = 300) { return value === undefined || value === null ? undefined : text(value, field, maximum); }
function timestamp(value, field) {
  const result = text(value, field, 64);
  if (Number.isNaN(Date.parse(result))) fail(`${field} must be a valid instant`);
  return result;
}
function stringList(value, field, maximum) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximum) fail(`${field} must be an array of at most ${maximum} strings`);
  const result = value.map((item, index) => text(item, `${field}[${index}]`, 300));
  if (new Set(result).size !== result.length) fail(`${field} must not contain duplicates`);
  return result;
}
function closed(value, allowed, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${field} must be an object`);
  const extra = Object.keys(value).find(key => !allowed.has(key));
  if (extra) fail(`${field} contains unsupported field ${extra}`);
  return value;
}
function stableId(parts) { return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32); }

export function supplierMailboxNamespace(system, binding) {
  return `mailbox:${createHash('sha256').update(JSON.stringify([system, binding])).digest('hex')}`;
}

export function supplierCaseSubject(topicId, sourceSystem, mailboxBinding, caseId) {
  return `supplier:${stableId([topicId, sourceSystem, mailboxBinding, caseId])}`;
}

export const supplierCaseLoopId = subject => `open-loop:${stableId(['response', subject])}`;

function supplierEvent(value) {
  if (value.supplierEvent === undefined) return undefined;
  const input = closed(value.supplierEvent, new Set(['kind', 'caseId', 'appointmentAt', 'plannerSlot']), 'supplier event');
  if (value.channel !== 'email' || !supplierKinds.has(input.kind) || !value.topicId) fail('Supplier evidence requires a Topic and email source');
  if (input.kind === 'quote' ? !['none', 'review'].includes(value.requestKind) : value.requestKind !== 'none') fail('Supplier evidence has an unsupported request kind');
  if (input.kind !== 'appointment-confirmed' && (input.appointmentAt !== undefined || input.plannerSlot !== undefined)) fail('Appointment timing requires a confirmed appointment event');
  if (input.kind === 'appointment-confirmed' && !value.appointmentId) fail('A confirmed appointment requires its exact appointment identity');
  const appointmentAt = input.kind === 'appointment-confirmed' ? timestamp(input.appointmentAt, 'appointmentAt') : undefined;
  let plannerSlot;
  if (input.plannerSlot !== undefined) {
    const slot = closed(input.plannerSlot, new Set(['sender', 'endsAt']), 'reviewed Planner appointment');
    const sender = text(slot.sender, 'appointment sender').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/u.test(sender)) fail('Use the sender of the reviewed appointment message');
    const endsAt = slot.endsAt === null ? null : new Date(timestamp(slot.endsAt, 'appointmentEndsAt')).toISOString();
    if (endsAt && Date.parse(endsAt) <= Date.parse(appointmentAt)) fail('The appointment end must follow the start');
    plannerSlot = Object.freeze({ sender, endsAt });
  }
  return Object.freeze({ kind: input.kind, caseId: text(input.caseId, 'supplier case identity'),
    ...(appointmentAt ? { appointmentAt } : {}), ...(plannerSlot ? { plannerSlot } : {}) });
}

export function normalizeMessageIntake(input) {
  const value = closed(input, keys, 'message intake');
  if (value.schemaVersion !== 1 || !channels.has(value.channel) || !dispositions.has(value.disposition) || !requestKinds.has(value.requestKind)) fail('message intake vocabulary is unsupported');
  if (typeof value.explicitRequest !== 'boolean' || typeof value.historicalBaseline !== 'boolean') fail('message intake flags must be boolean');
  const source = closed(value.source, sourceKeys, 'message source');
  const amount = value.amount === undefined || value.amount === null ? undefined : Number(value.amount);
  if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) fail('amount must be a non-negative integer in minor currency units');
  const currency = optionalText(value.currency, 'currency', 3)?.toUpperCase();
  if ((amount === undefined) !== (currency === undefined) || currency !== undefined && !/^[A-Z]{3}$/u.test(currency)) fail('amount and ISO currency must be provided together');
  if (value.disposition === 'informational' && (value.explicitRequest || value.requestKind !== 'none')) fail('informational messages cannot claim a request');
  if (value.disposition === 'explicit-request' && (!value.explicitRequest || value.requestKind === 'none')) fail('explicit requests require an action kind');
  if (['potential-obligation', 'confirmed-obligation', 'source-reminder'].includes(value.disposition) && value.requestKind !== 'payment') fail('payment obligations require requestKind payment');
  if (value.requestKind === 'payment' && !['potential-obligation', 'confirmed-obligation', 'source-reminder'].includes(value.disposition)) fail('payment requests require an obligation disposition');
  if (value.dueAt !== undefined && value.requestKind !== 'payment') fail('dueAt belongs to a payment obligation');
  if (value.deadlineAt !== undefined && value.requestKind === 'payment') fail('payment deadlines use dueAt');
  const supplier = supplierEvent(value);
  const mailboxBinding = supplier || value.mailboxBinding !== undefined ? text(value.mailboxBinding, 'mailbox binding') : undefined;
  const mailboxSystem = mailboxBinding ? text(value.mailboxSystem, 'mailbox system', 80) : undefined;
  const note = value.supportingNote === undefined ? undefined : closed(value.supportingNote, new Set(['referenceId', 'path', 'revision']), 'supporting Note');
  if (note && !supplier) fail('A supporting Note requires exact supplier evidence');
  return Object.freeze({
    schemaVersion: 1,
    channel: value.channel,
    source: Object.freeze({ system: text(source.system, 'source.system', 80), externalId: text(source.externalId, 'source.externalId', 500), version: text(source.version, 'source.version', 300) }),
    occurredAt: timestamp(value.occurredAt, 'occurredAt'),
    observedAt: timestamp(value.observedAt, 'observedAt'),
    historicalBaseline: value.historicalBaseline,
    ...(value.topicId === undefined ? {} : { topicId: text(value.topicId, 'topicId') }),
    disposition: value.disposition,
    requestKind: value.requestKind,
    explicitRequest: value.explicitRequest,
    ...(supplier ? { supplierEvent: supplier } : {}),
    ...(mailboxBinding ? { mailboxBinding, mailboxSystem } : {}),
    ...(note ? { supportingNote: Object.freeze({ referenceId: text(note.referenceId, 'Note reference'), path: text(note.path, 'Note path', 1000), revision: text(note.revision, 'Note revision') }) } : {}),
    summary: text(value.summary, 'summary'),
    ...(value.payee === undefined ? {} : { payee: text(value.payee, 'payee', 200) }),
    ...(value.purpose === undefined ? {} : { purpose: text(value.purpose, 'purpose', 300) }),
    ...(amount === undefined ? {} : { amount, currency }),
    ...(value.dueAt === undefined ? {} : { dueAt: timestamp(value.dueAt, 'dueAt') }),
    ...(value.deadlineAt === undefined ? {} : { deadlineAt: timestamp(value.deadlineAt, 'deadlineAt') }),
    ...Object.fromEntries(['authorityId', 'invoiceId', 'accountId', 'obligationId', 'conversationId', 'appointmentId'].flatMap(field => value[field] === undefined ? [] : [[field, text(value[field], field, 300)]])),
    attachmentIds: Object.freeze(stringList(value.attachmentIds, 'attachmentIds', 16)),
    evidenceSelectors: Object.freeze(stringList(value.evidenceSelectors, 'evidenceSelectors', 24))
  });
}

function subjectFor(value) {
  if (value.supplierEvent) return supplierCaseSubject(value.topicId, value.source.system, value.mailboxBinding, value.supplierEvent.caseId);
  if (value.requestKind === 'payment') {
    const authority = value.authorityId ?? value.source.system;
    const account = value.accountId ?? 'unscoped';
    if (value.invoiceId) return `invoice:${stableId([authority, account, value.invoiceId])}`;
    if (value.obligationId) return `obligation:${stableId([authority, account, value.obligationId])}`;
  }
  if (value.conversationId) return `conversation:${value.conversationId}`;
  if (value.appointmentId) return `appointment:${value.appointmentId}`;
  return `source:${value.source.system}:${value.channel}:${value.source.externalId}`;
}

export function planMessageIntake(input) {
  const value = normalizeMessageIntake(input);
  const supplier = value.supplierEvent;
  const plannerSlot = supplier?.plannerSlot;
  const startsAt = plannerSlot ? new Date(supplier.appointmentAt).toISOString() : undefined;
  const observationId = `message-observation:${stableId([value.source.system, value.channel, value.source.externalId, value.source.version,
    ...(value.mailboxBinding ? [value.mailboxBinding] : [])])}`;
  const facts = {
    disposition: value.disposition,
    requestKind: value.requestKind,
    explicitRequest: value.explicitRequest,
    summary: value.summary,
    ...(supplier ? { supplierEvent: supplier } : {}),
    ...(value.mailboxBinding ? { mailboxBinding: value.mailboxBinding, mailboxSystem: value.mailboxSystem } : {}),
    ...(value.supportingNote ? { sourceReferenceId: value.supportingNote.referenceId, sourcePath: value.supportingNote.path, sourceReferenceVersion: value.supportingNote.revision } : {}),
    ...(supplier && value.deadlineAt ? { dueAt: value.deadlineAt } : {}),
    ...(plannerSlot ? { eventKind: 'appointment-confirmed', appointmentConfirmationId: value.appointmentId, dueAt: startsAt,
      ...(plannerSlot.endsAt ? { appointmentEndsAt: plannerSlot.endsAt } : {}) } : {}),
    ...Object.fromEntries(['payee', 'purpose', 'amount', 'currency', 'dueAt', 'deadlineAt', 'authorityId', 'invoiceId', 'accountId', 'obligationId', 'conversationId', 'appointmentId'].flatMap(field => value[field] === undefined ? [] : [[field, value[field]]])),
    attachmentIds: value.attachmentIds,
    evidenceSelectors: value.evidenceSelectors
  };
  const observationType = supplier ? { quote: 'quote', 'support-waiting': 'reply-evidence', 'appointment-confirmed': 'appointment' }[supplier.kind]
    : value.requestKind === 'payment' ? (value.disposition === 'source-reminder' ? 'payment-request' : 'bill')
    : value.requestKind === 'reply' || value.requestKind === 'confirm-appointment' ? 'reply-request'
      : value.requestKind === 'none' ? 'general' : 'decision-evidence';
  const observation = normalizeObservation({
    schemaVersion: 1,
    observationId,
    source: { system: value.source.system, kind: value.channel, externalId: value.source.externalId, version: value.source.version },
    type: observationType,
    occurredAt: value.occurredAt,
    observedAt: value.observedAt,
    historicalBaseline: value.historicalBaseline,
    ...(value.topicId === undefined ? {} : { topicId: value.topicId }),
    entityRefs: [
      ...Object.entries({ invoice: value.invoiceId, account: value.accountId, obligation: value.obligationId, conversation: value.conversationId, appointment: value.appointmentId }).flatMap(([kind, id]) => id === undefined ? [] : [{ kind, id, evidence: value.evidenceSelectors }])
    ],
    facts
  });
  const waiting = supplier?.kind === 'support-waiting';
  if (plannerSlot && !value.historicalBaseline) {
    const stableSubjectId = confirmedAppointmentSubject([value.source.system, plannerSlot.sender], value.appointmentId);
    const loop = newConfirmedAppointment({ stableSubjectId, topicId: value.topicId, title: value.summary, startsAt, observationId });
    return Object.freeze({ schemaVersion: 1, observation, loop });
  }
  if (value.disposition === 'informational' && !waiting) return Object.freeze({ schemaVersion: 1, observation, loop: null });

  const subject = subjectFor(value);
  const currentEvidence = !value.historicalBaseline;
  const isPayment = value.requestKind === 'payment';
  const suggested = value.disposition === 'potential-obligation' || value.disposition === 'source-reminder';
  const actions = isPayment
    ? suggested ? ['Open original', 'Confirm obligation', 'Dismiss suggestion'] : ['Open bill', 'Record payment', 'Remind me', 'Review or query']
    : ['Open original', value.requestKind === 'reply' || value.requestKind === 'confirm-appointment' ? 'Draft reply' : 'Review request', 'Remind me'];
  let attention;
  if (!waiting && !suggested && currentEvidence && (!isPayment || !value.dueAt)) attention = { reason: isPayment ? 'material-change' : value.requestKind === 'reply' || value.requestKind === 'confirm-appointment' ? 'response-requested' : 'decision-requested', whyNow: value.summary, actions, activated: true, currentEvidence: true };
  else attention = { actions, activated: !suggested, currentEvidence };
  const title = isPayment ? [suggested ? 'Review' : 'Pay', value.purpose ?? 'payment request', value.payee ? `from ${value.payee}` : ''].filter(Boolean).join(' ') : value.summary;
  const loop = normalizeLoop({
    schemaVersion: 1,
    loopId: supplier ? supplierCaseLoopId(subject) : `open-loop:${stableId([isPayment ? 'payment' : 'response', subject])}`,
    kind: isPayment ? 'payment' : supplier || value.requestKind === 'reply' || value.requestKind === 'confirm-appointment' ? 'response' : 'decision',
    stableSubjectId: subject,
    title,
    ...(value.topicId === undefined ? {} : { topicId: value.topicId }),
    state: waiting ? 'waiting' : supplier ? 'decision-needed' : suggested ? 'suggested' : 'confirmed',
    ...(isPayment ? { paymentState: suggested ? 'potential' : 'unpaid' } : {}),
    ...(value.amount === undefined ? {} : { amount: value.amount, currency: value.currency }),
    ...(value.dueAt === undefined ? {} : { dueAt: value.dueAt }),
    ...(value.deadlineAt === undefined ? {} : { dueAt: value.deadlineAt }),
    attention,
    evidenceObservationIds: [observation.observationId],
    revision: 1
  });
  return Object.freeze({ schemaVersion: 1, observation, loop });
}
