import { sourceError } from '../sources/errors.mjs';
import { createReminderAdapter } from '../sources/reminders.mjs';
import { openLoopReminderOperationId, openLoopReminderReferenceId } from './reminder-coordinator.mjs';

function outcomeOf(error) {
  const code = error?.code;
  if (['conflict', 'not-applied', 'unknown'].includes(code)) return code;
  return ['capability-unavailable', 'unauthenticated'].includes(code) ? 'unavailable' : 'unknown';
}

function planOrigins(metadata, loop) {
  return (loop?.evidenceObservationIds ?? []).map(id => metadata.getOpenLoopObservation(id)).filter(item =>
    item?.source?.system === 'command-center' && item.source.kind === 'attention-plan' && item.topicId === loop.topicId);
}

export function isAttentionPlanCard(loop, metadata) {
  return planOrigins(metadata, loop).length === 1;
}

function readPlanReminderOrigin(metadata, loop) {
  const origins = planOrigins(metadata, loop);
  if (origins.length !== 1 || !origins[0].facts.plannedReminder) throw sourceError('unknown', 'The exact accepted Reminder intent is missing.');
  return origins[0].facts;
}

export function readAttentionPlanSeries(loop, binding, metadata) {
  const [origin] = planOrigins(metadata, loop);
  const facts = origin?.facts;
  if (facts?.plannedReminder?.kind !== 'daily' || facts.referenceId !== binding.referenceId || facts.sessionId !== binding.sessionId ||
      facts.plannedReminder.channel !== 'main-session' || !facts.plannedReminder.occurrences) return undefined;
  const stopRecorded = Boolean(metadata.getAttentionPlanReminderStop(loop.loopId));
  if (!stopRecorded && !planReminderOccurrences(loop.loopId, facts.plannedReminder).some(item => metadata.getOperation(item.jobId))) return undefined;
  return { loopId: loop.loopId, revision: loop.revision, stopRecorded };
}

export function planReminderOccurrences(loopId, reminder) {
  const instants = reminder.kind === 'once' ? [reminder.at] : reminder.occurrences;
  if (!Array.isArray(instants) || !instants.length || instants.length > 90 ||
      instants.some((at, index) => !Number.isFinite(Date.parse(at)) || index > 0 && Date.parse(at) <= Date.parse(instants[index - 1]))) {
    throw sourceError('source-recovery', 'The exact accepted Reminder occurrences are unavailable.');
  }
  return instants.map((at, index) => {
    if (reminder.kind === 'once') return { at, referenceId: openLoopReminderReferenceId(loopId), jobId: openLoopReminderOperationId(loopId) };
    return { at, referenceId: `attention-plan-reminder:${loopId}:${index}`, jobId: openLoopReminderOperationId(`${loopId}:${at}`) };
  });
}

function declaration(loop, occurrence, origin) {
  const title = origin.reminderTitle ?? loop.title;
  const text = origin.reminderPayloadVersion === 1
    ? `Tell the owner their Attention card is ready for review. Card ID ${loop.loopId}. Wait for their report. Do not use tools or perform work on the card.`
    : `Review the Attention card: ${title}`;
  return { name: `Attention: ${title}`,
    description: `Command Center plan reminder (${loop.loopId})`,
    enabled: true, deleteAfterRun: false, schedule: { kind: 'at', at: new Date(occurrence.at).toISOString() },
    payload: { kind: 'systemEvent', text },
    sessionTarget: 'main', wakeMode: 'next-heartbeat' };
}

function boundIntent(loop, occurrence, origin) {
  return { schemaVersion: 1, logicalOperationId: occurrence.jobId, referenceId: occurrence.referenceId,
    declaration: declaration(loop, occurrence, origin) };
}

function planAdapter(topicId, { metadata, coordinator, nativeRequest }, guard) {
  return createReminderAdapter({ topicId, metadata, coordinator, gateway: { async request(method, params, options) {
    guard();
    const result = await nativeRequest(method, params, guard, options);
    guard();
    return result;
  } } });
}

function summarizeOccurrences(occurrences, kind, channel) {
  if (kind === 'once') return { ...occurrences[0], channel };
  const statuses = new Set(occurrences.map(item => item.status));
  return { status: statuses.size === 1 ? occurrences[0].status : 'partial', channel, occurrences };
}

/** Publish only the exact approved, bounded Cron occurrences for an existing card. */
export async function applyAttentionPlanReminders(receipt, owners) {
  const { metadata, nativeRequest, assertCurrent, clock = Date.now } = owners;
  const steps = [];
  for (const step of receipt.steps) {
    if (step.status !== 'created' || step.reminder?.status === 'none') { steps.push(step); continue; }
    let reminder;
    try {
      const assertCardCurrent = () => {
        assertCurrent();
        const loop = metadata.getOpenLoop(step.loopId);
        if (loop?.topicId !== receipt.topicId || loop.revision !== step.revision || loop.state !== 'confirmed') {
          throw sourceError('conflict', 'The confirmed card changed before Reminder publication.');
        }
        if (metadata.getAttentionPlanReminderStop(loop.loopId)) throw sourceError('not-applied', 'The plan Reminder was stopped.');
        return loop;
      };
      const loop = assertCardCurrent();
      const origin = readPlanReminderOrigin(metadata, loop);
      if (origin.planId !== receipt.planId || origin.stepId !== step.stepId) throw sourceError('unknown', 'The accepted Reminder belongs to another plan step.');
      const planned = origin.plannedReminder;
      if (planned.channel !== 'main-session') reminder = { status: 'unavailable', reason: 'unsupported-delivery-channel' };
      else if (!nativeRequest) reminder = { status: 'unavailable', reason: 'native-reminder-admin-authority-required' };
      else {
        const occurrences = [];
        for (const occurrence of planReminderOccurrences(loop.loopId, planned)) {
          const { jobId, at } = occurrence;
          const notifyAt = Date.parse(at);
          try {
            assertCardCurrent();
            if (!metadata.getOperation(jobId) && notifyAt <= clock()) {
              occurrences.push({ status: 'not-applied', at, reason: 'notification-time-elapsed' });
              continue;
            }
            const adapter = planAdapter(receipt.topicId, { ...owners, nativeRequest(method, params, guard, options) {
              const commit = () => {
                guard();
                if (method === 'cron.add' && notifyAt <= clock()) throw sourceError('not-applied', 'The accepted notification time has elapsed.');
              };
              commit();
              return nativeRequest(method, params, commit, options);
            } }, assertCardCurrent);
            const result = await adapter.createBound(boundIntent(loop, occurrence, origin));
            if (result.status !== 'applied' || result.value?.job?.id !== jobId || result.value?.sourceReference?.referenceId !== occurrence.referenceId) {
              throw sourceError('unknown', 'The native Reminder receipt is unavailable.');
            }
            occurrences.push({ status: 'scheduled', ...occurrence });
          } catch (error) { occurrences.push({ status: outcomeOf(error), at, reason: 'native-reminder-effect-unconfirmed' }); }
        }
        reminder = summarizeOccurrences(occurrences, planned.kind, planned.channel);
      }
    } catch (error) { reminder = { status: outcomeOf(error), reason: 'native-reminder-effect-unconfirmed' }; }
    steps.push({ ...step, reminder });
  }
  return { ...receipt, steps };
}

/** Reconcile and disable only the original native jobs after the stop is durable. */
export async function stopAttentionPlanReminders(stop, owners) {
  const { metadata, assertCurrent } = owners;
  const assertStopCurrent = () => {
    assertCurrent();
    const current = metadata.getAttentionPlanReminderStop(stop.loopId);
    if (current?.topicId !== stop.topicId || current.stoppedAt !== stop.stoppedAt) throw sourceError('conflict', 'The recorded reminder stop changed.');
  };
  assertStopCurrent();
  const loop = metadata.getOpenLoop(stop.loopId);
  const origin = readPlanReminderOrigin(metadata, loop);
  const adapter = planAdapter(stop.topicId, owners, assertStopCurrent);
  const occurrences = [];
  for (const occurrence of planReminderOccurrences(loop.loopId, origin.plannedReminder)) {
    const { jobId, referenceId, at } = occurrence;
    const logicalOperationId = openLoopReminderOperationId(`stop:${jobId}`);
    try {
      assertStopCurrent();
      let created = metadata.getOperation(jobId);
      if (created && created.state !== 'applied') {
        const recovered = await adapter.recoverBound(boundIntent(loop, occurrence, origin));
        if (recovered.status !== 'not-applied') created = metadata.getOperation(jobId);
        else created = null;
      }
      if (!created) { occurrences.push({ at, status: 'inactive' }); continue; }
      const reference = metadata.getSourceReference(referenceId);
      if (created.state !== 'applied' || created.operationKind !== 'reminders.create' || created.resultIdentity !== jobId ||
          reference?.topicId !== stop.topicId || reference.externalSourceId !== jobId) {
        throw sourceError('conflict', 'The exact accepted Reminder binding changed.');
      }
      if (!metadata.getOperation(logicalOperationId)) {
        const { job } = await adapter.read({ schemaVersion: 1, referenceId });
        if (job.enabled === false) { occurrences.push({ ...occurrence, status: 'inactive' }); continue; }
      }
      const result = await adapter.complete({ schemaVersion: 1, referenceId, logicalOperationId, expectedConfigRevision: created.observedRevision });
      if (result.status !== 'applied' || result.value?.job?.id !== jobId || result.value.job.enabled !== false) {
        throw sourceError('unknown', 'The native Reminder stop receipt is unavailable.');
      }
      occurrences.push({ ...occurrence, status: 'stopped' });
    } catch (error) { occurrences.push({ at, status: outcomeOf(error), reason: 'native-reminder-stop-unconfirmed' }); }
  }
  return { ...stop, status: occurrences.every(item => ['inactive', 'stopped'].includes(item.status)) ? 'stopped' : 'partial', occurrences };
}

export function isAttentionPlanReminder(row, metadata) {
  const { sourceReference, job } = row;
  if (!sourceReference || !job || job.id !== sourceReference.externalSourceId) return false;
  const daily = /^attention-plan-reminder:(open-loop:[a-f0-9]{64}):(\d+)$/u.exec(sourceReference.referenceId);
  const single = /^Command Center plan reminder \((open-loop:[a-f0-9]{64})\)/u.exec(job.description ?? '');
  const loopId = daily?.[1] ?? single?.[1];
  if (!loopId) return false;
  const loop = metadata.getOpenLoop(loopId);
  if (loop?.topicId !== sourceReference.topicId) return false;
  try {
    const { plannedReminder } = readPlanReminderOrigin(metadata, loop);
    const occurrence = planReminderOccurrences(loopId, plannedReminder)[daily ? Number(daily[2]) : 0];
    const created = metadata.getOperation(job.id);
    return occurrence?.referenceId === sourceReference.referenceId && occurrence.jobId === job.id &&
      created?.operationKind === 'reminders.create' && created.state === 'applied' && created.resultIdentity === job.id;
  } catch { return false; }
}
