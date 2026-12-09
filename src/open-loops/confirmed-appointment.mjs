import { createHash } from 'node:crypto';
import { normalizeLoop } from './contracts.mjs';
import { confirmedAppointmentEvent } from './appointment-call.mjs';

export function confirmedAppointmentSubject(namespace, confirmationId) {
  return `appointment:${createHash('sha256').update(JSON.stringify([namespace, confirmationId])).digest('hex')}`;
}

export function newConfirmedAppointment({ stableSubjectId, topicId, title, startsAt, observationId }) {
  return normalizeLoop({ schemaVersion: 1, loopId: `open-loop:${stableSubjectId}`, kind: 'general', stableSubjectId, topicId,
    title, state: 'confirmed', dueAt: startsAt, expectedEvent: confirmedAppointmentEvent,
    attention: { actions: [], currentEvidence: true }, evidenceObservationIds: [observationId], revision: 1 });
}
