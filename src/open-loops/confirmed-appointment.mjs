import { createHash } from 'node:crypto';
import { normalizeLoop } from './contracts.mjs';
import { confirmedAppointmentEvent } from './appointment-call.mjs';

export function bookingSenderStatus(recipient, sender) {
  if (!/^[^\s@]+@[^\s@]+$/u.test(recipient)) return 'unverified';
  return recipient.toLowerCase() === sender?.toLowerCase() ? 'matches' : 'differs';
}

export function hasBookingReference(record, confirmationId) {
  const reference = RegExp.escape(confirmationId);
  const identifierCharacter = String.raw`[\p{L}\p{M}\p{N}_/+@-]`;
  const pattern = new RegExp(`(?<!${identifierCharacter})(?<!${identifierCharacter}[.:])${reference}(?!${identifierCharacter}|[.:]${identifierCharacter})`, 'u');
  return pattern.test(`${record.summary ?? ''}\n${record.excerpt ?? ''}`);
}

export function confirmedAppointmentSubject(namespace, confirmationId) {
  return `appointment:${createHash('sha256').update(JSON.stringify([namespace, confirmationId])).digest('hex')}`;
}

export function newConfirmedAppointment({ stableSubjectId, topicId, title, startsAt, observationId }) {
  return normalizeLoop({ schemaVersion: 1, loopId: `open-loop:${stableSubjectId}`, kind: 'general', stableSubjectId, topicId,
    title, state: 'confirmed', dueAt: startsAt, expectedEvent: confirmedAppointmentEvent,
    attention: { actions: [], currentEvidence: true }, evidenceObservationIds: [observationId], revision: 1 });
}
