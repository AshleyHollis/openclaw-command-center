import { planMessageIntake } from '../open-loops/message-intake.mjs';
import { confirmedAppointmentEvent } from '../open-loops/appointment-call.mjs';
import { bookingSenderStatus } from '../open-loops/confirmed-appointment.mjs';

export function installMessageIntake(service, { ErrorType }) {
  const fail = (code, message = code) => { throw new ErrorType(code, message); };
  const mergeSupplier = (existing, candidate, evidenceObservationIds, observation) => {
    const newerQuote = existing.evidenceObservationIds.some(id => {
      const evidence = service.getOpenLoopObservation(id);
      return evidence?.type === 'quote' && !evidence.historicalBaseline && Date.parse(evidence.occurredAt) >= Date.parse(observation.occurredAt);
    });
    const canUpdate = !observation.historicalBaseline && observation.type === 'quote' && !newerQuote &&
      ['waiting', 'decision-needed'].includes(existing.state) && !existing.attention?.priorUserActionOperationId;
    return { ...(canUpdate ? candidate : existing), loopId: existing.loopId, evidenceObservationIds, revision: existing.revision + 1 };
  };
  const merge = (existing, candidate, observation, disposition) => {
    const evidenceObservationIds = [...new Set([...existing.evidenceObservationIds, ...candidate.evidenceObservationIds])];
    if (observation.facts.supplierEvent) return mergeSupplier(existing, candidate, evidenceObservationIds, observation);
    const { historicalBaseline } = observation;
    const incomingCurrent = !historicalBaseline;
    const paymentConflict = incomingCurrent && existing.kind === 'payment' && (
      existing.state === 'resolved' && ['confirmed-obligation', 'source-reminder'].includes(disposition)
      || disposition === 'source-reminder' && candidate.amount !== undefined && existing.amount !== undefined && (candidate.amount !== existing.amount || candidate.currency !== existing.currency)
      || disposition === 'source-reminder' && candidate.dueAt !== undefined && existing.dueAt !== undefined && candidate.dueAt !== existing.dueAt
    );
    if (historicalBaseline) return { ...existing, evidenceObservationIds, revision: existing.revision + 1 };
    if (paymentConflict) return {
      ...existing,
      state: 'uncertain',
      paymentState: 'uncertain',
      attention: {
        reason: 'evidence-conflict',
        whyNow: 'Current source evidence conflicts with the recorded payment obligation.',
        actions: ['Open bill', 'Review payment evidence', 'Keep recorded outcome'],
        activated: true,
        currentEvidence: true
      },
      evidenceObservationIds,
      revision: existing.revision + 1
    };
    if (existing.state === 'suggested' && candidate.state === 'confirmed') return { ...candidate, loopId: existing.loopId, evidenceObservationIds, revision: existing.revision + 1 };
    const materialChange = incomingCurrent && candidate.state === 'confirmed' && (
      candidate.amount !== existing.amount || candidate.currency !== existing.currency || candidate.dueAt !== existing.dueAt
    );
    return {
      ...existing,
      ...(materialChange ? {
        amount: candidate.amount,
        currency: candidate.currency,
        dueAt: candidate.dueAt,
        attention: {
          reason: 'material-change',
          whyNow: 'Current source evidence materially changed this open loop.',
          actions: candidate.attention?.actions ?? existing.attention?.actions ?? ['Open original', 'Review change'],
          activated: true,
          currentEvidence: true
        }
      } : {}),
      evidenceObservationIds,
      revision: existing.revision + 1
    };
  };
  function reconcileAppointment(existing, candidate, observation) {
    if (existing.topicId !== candidate.topicId || existing.expectedEvent !== confirmedAppointmentEvent) {
      fail('conflict', 'That appointment confirmation already belongs to another record.');
    }
    const evidence = existing.evidenceObservationIds.map(id => service.getOpenLoopObservation(id)).filter(Boolean);
    const oldEnds = evidence.map(item => item.facts)
      .filter(facts => facts?.dueAt === existing.dueAt && facts.appointmentEndsAt).map(facts => facts.appointmentEndsAt);
    const newEnd = observation.facts.appointmentEndsAt;
    const conflict = existing.dueAt !== candidate.dueAt || Boolean(newEnd && oldEnds.length && !oldEnds.includes(newEnd));
    const earlierThanCorrection = evidence.some(item => item.source.kind === 'user-decision' && item.facts.decision === 'correct-date' &&
      Date.parse(item.occurredAt) >= Date.parse(observation.occurredAt));
    const attention = conflict && !earlierThanCorrection && existing.state === 'confirmed' ? {
      ...existing.attention, reason: 'evidence-conflict',
      whyNow: 'A reviewed email gives a different appointment time. Check both confirmations before changing the booking.',
      actions: ['Open evidence'], activated: true, currentEvidence: true
    } : existing.attention;
    return { conflict, loop: { ...existing, attention,
      evidenceObservationIds: [...new Set([...existing.evidenceObservationIds, observation.observationId])], revision: existing.revision + 1 } };
  }

  service.ingestIncomingMessage = (input, fence) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['schemaVersion', 'logicalOperationId', 'message'].includes(key)) || input.schemaVersion !== 1 || typeof input.logicalOperationId !== 'string' || input.logicalOperationId.trim() === '' || input.logicalOperationId.length > 300) fail('message-intake-invalid');
    const rootId = input.logicalOperationId.trim();
    const plan = planMessageIntake(input.message);
    const { digest: _observationDigest, ...observation } = plan.observation;
    const operationKind = 'message-intake';
    const target = fence?.appointmentTarget;
    const intent = target ? { message: input.message, appointmentTarget: target, linkReceipt: fence.appointmentLinkReceipt } : input.message;
    fence?.assertCurrent();
    const replay = service.replayOpenLoopChange({ schemaVersion: 1, logicalOperationId: rootId, operationKind, intent });
    if (replay) return Object.freeze({ ...replay, disposition: 'duplicate' });
    if (target && plan.loop?.expectedEvent !== confirmedAppointmentEvent) fail('not-applied', 'Select a reviewed appointment confirmation.');
    if (!plan.loop) {
      const changed = service.applyOpenLoopChange({ schemaVersion: 1, logicalOperationId: rootId, operationKind, intent, expectedRevision: 0, observation, loop: null, updatedAt: plan.observation.observedAt }, fence);
      return Object.freeze({ schemaVersion: 1, disposition: 'informational', observation: changed.observation, loop: null });
    }
    let existing;
    if (target) {
      const [call] = service.listCallAppointmentTargets({ topicId: fence.topicId, principalId: target.principalId,
        loopId: target.loopId }, fence.assertCurrent);
      if (!call || call.revision !== target.revision) {
        fail('conflict', 'The selected Planner appointment changed or is unavailable. Review the email again.');
      }
      const slot = observation.facts.supplierEvent.plannerSlot;
      const senderStatus = bookingSenderStatus(call.recipient, slot.sender);
      if (call.confirmationId !== observation.facts.appointmentConfirmationId || senderStatus === 'differs') {
        fail('not-applied', 'The reviewed reference or sender does not match the selected call booking. Keep the email as separate evidence if needed.');
      }
      if (senderStatus === 'unverified') {
        if (!target.verifiedProvider) fail('not-applied', 'Verify that the Outlook sender is the provider that booked the call before linking it.');
        observation.facts = { ...observation.facts, appointmentProviderVerifiedBy: target.principalId };
      }
      existing = service.getOpenLoop(target.loopId);
      if (existing?.revision !== target.revision) fail('conflict', 'The selected Planner appointment changed. Review the email again.');
    } else {
      existing = service.findOpenLoopBySubject(plan.loop.kind, plan.loop.stableSubjectId);
    }
    const appointment = existing && plan.loop.expectedEvent === confirmedAppointmentEvent
      ? reconcileAppointment(existing, plan.loop, observation) : null;
    const loop = appointment?.loop ?? (existing ? merge(existing, plan.loop, plan.observation, input.message.disposition) : plan.loop);
    const newObservationId = plan.observation.observationId;
    const conflict = appointment?.conflict ?? (loop.attention?.reason === 'evidence-conflict');
    const result = service.applyOpenLoopChange({
      schemaVersion: 1,
      logicalOperationId: rootId,
      operationKind,
      intent,
      expectedRevision: existing?.revision ?? 0,
      observation,
      loop,
      evidenceRoles: { [newObservationId]: conflict ? 'conflict' : existing ? 'update' : 'origin' },
      updatedAt: plan.observation.observedAt
    }, fence);
    return Object.freeze({ schemaVersion: 1, disposition: result.disposition, observation: result.observation, loop: result.loop });
  };
}
