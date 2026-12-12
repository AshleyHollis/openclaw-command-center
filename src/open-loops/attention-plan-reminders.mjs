import { attentionPlanReminderUnavailable } from '../attention/plan-draft-contract.mjs';
import { localFinanceDate } from '../metadata/finance-bills.mjs';
import { sourceError } from '../sources/errors.mjs';
import { assertLogicalOperationId, isAmbiguousMutationError } from '../sources/operation-journal.mjs';
import { effectiveSourceLocator } from '../sources/reference.mjs';
import { createReminderAdapter } from '../sources/reminders.mjs';
import { reminderOperationMarker } from '../sources/scheduler.mjs';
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

export function attentionPlanCardConversation(loop, metadata) {
  const [origin, other] = planOrigins(metadata, loop);
  if (!origin) return undefined;
  const { referenceId, sessionId } = origin.facts;
  const reference = metadata.getSourceReference(referenceId);
  if (other || !reference || reference.topicId !== loop.topicId || reference.sourceSystem !== 'openclaw' ||
      reference.sourceKind !== 'session' || typeof sessionId !== 'string' || !sessionId) {
    throw sourceError('unavailable', 'The Attention card’s exact Conversation binding is unavailable.');
  }
  return { sessionKey: effectiveSourceLocator(metadata, reference), sessionId, referenceId };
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

function acceptedBinding(metadata, topicId, { jobId, referenceId }) {
  const created = metadata.getOperation(jobId);
  const reference = metadata.getSourceReference(referenceId);
  return created?.operationKind === 'reminders.create' && created.state === 'applied' && created.resultIdentity === jobId &&
    reference?.topicId === topicId && reference.sourceSystem === 'scheduler' && reference.sourceKind === 'reminder_schedule' && reference.externalSourceId === jobId;
}

function matchesOccurrence(job, occurrence, expected) {
  return job?.id === occurrence.jobId && job.schedule?.kind === 'at' && Date.parse(job.schedule.at) === Date.parse(occurrence.at) &&
    job.sessionTarget === expected.sessionTarget && job.payload?.kind === expected.payload.kind && job.payload.text === expected.payload.text;
}

const operationMarkerId = job => /\[command-center:reminder-operation:([a-f0-9-]{36})\]$/iu.exec(job?.description ?? '')?.[1];

function recurringSnoozeIsInSlot(at, occurrence, planned) {
  const zone = planned.first?.timeZone;
  const date = zone && localFinanceDate(occurrence.at, zone);
  return Boolean(date && Date.parse(at) > Date.parse(occurrence.at) && localFinanceDate(at, zone) === date);
}

function witnessedReminderTime(metadata, job, occurrence, expected, planned) {
  const operationId = operationMarkerId(job);
  const operation = operationId && metadata.getOperation(operationId);
  const at = job?.schedule?.at;
  if (operation?.state === 'applied' && ['reminders.snooze', 'reminders.complete'].includes(operation.operationKind) &&
      operation.resultIdentity === occurrence.jobId && operation.observedRevision === job.configRevision &&
      Number.isFinite(Date.parse(at)) && matchesOccurrence(job, { ...occurrence, at }, expected)) {
    if (planned.kind === 'once') return at;
    if (!recurringSnoozeIsInSlot(at, occurrence, planned)) return;
    const change = metadata.getAttentionPlanReminderChange(operationId);
    const reviewedAt = change?.nativeIntent?.patch?.schedule?.at ?? change?.verifiedAt;
    if (change?.jobId === occurrence.jobId && change.nativeIntent.referenceId === occurrence.referenceId &&
        Date.parse(reviewedAt) === Date.parse(at)) return at;
    if (operation.operationKind === 'reminders.complete' && operationId === openLoopReminderOperationId(`stop:${occurrence.jobId}`)) return at;
  }
}

function savedReminderTime(metadata, job, occurrence, expected, planned) {
  return matchesOccurrence(job, occurrence, expected) ? occurrence.at : witnessedReminderTime(metadata, job, occurrence, expected, planned);
}

export async function readAttentionPlanReminderStatus({ loopId, offset = 0, notificationDraft }, binding, {
  metadata, readJob, readRunChat, assertCurrent, revalidate = assertCurrent, clock = Date.now
}) {
  assertCurrent();
  const loop = metadata.getOpenLoop(loopId);
  if (loop?.topicId !== binding.topicId) throw sourceError('unavailable', 'The selected card is unavailable.');
  const [origin, other] = planOrigins(metadata, loop);
  const facts = origin?.facts;
  if (!facts || other || facts.referenceId !== binding.referenceId || facts.sessionId !== binding.sessionId) {
    throw sourceError('unavailable', 'The selected card is unavailable.');
  }
  const planned = facts.plannedReminder;
  const occurrences = planned?.channel === 'main-session' ? planReminderOccurrences(loopId, planned) : [];
  if (notificationDraft?.occurrenceAt !== undefined) {
    const index = planned?.kind === 'daily' ? occurrences.findIndex(item => item.at === notificationDraft.occurrenceAt) : -1;
    if (index < 0) throw sourceError('unavailable', 'The proposed recurring notification is unavailable.');
    if (!recurringSnoozeIsInSlot(notificationDraft.at, occurrences[index], planned)) {
      throw sourceError('invalid-request', 'Choose a later time on the same day in the reminder timezone.');
    }
    offset = Math.floor(index / 20) * 20;
  }
  const topicRevision = metadata.getTopic(loop.topicId)?.revision;
  const stopped = Boolean(metadata.getAttentionPlanReminderStop(loopId));
  const rows = [];
  for (const occurrence of occurrences.slice(offset, offset + 20)) {
    assertCurrent();
    const row = { at: occurrence.at, ...(planned.kind === 'daily' ? { occurrenceAt: occurrence.at,
      ...(planned.first?.timeZone ? { timeZone: planned.first.timeZone } : {}) } : {}),
      schedule: 'unknown', execution: 'unknown', delivery: 'unknown' };
    if (!metadata.getOperation(occurrence.jobId)) {
      row.schedule = 'not-scheduled'; row.execution = 'not-run'; row.delivery = 'not-attempted';
    } else if (acceptedBinding(metadata, loop.topicId, occurrence)) {
      try {
        const result = await readJob(occurrence.jobId);
        assertCurrent();
        const job = result?.job ?? result;
        if (job?.id === occurrence.jobId) {
          const expected = declaration(loop, occurrence, facts);
          const at = savedReminderTime(metadata, job, occurrence, expected, planned);
          if (!at) row.schedule = 'changed';
          else {
            row.at = at;
            row.schedule = job.enabled === true ? 'scheduled' : job.enabled === false ? 'disabled' : 'unknown';
            const state = job.state ?? {};
            const lastRun = state.lastRunAtMs ?? job.lastRunAtMs;
            const delivered = state.lastDeliveryStatus ?? job.lastDeliveryStatus;
            const lastDelivered = state.lastDelivered ?? job.lastDelivered;
            if (Number.isFinite(lastRun) && lastRun >= Date.parse(at) && lastRun <= clock()) {
              const runStatus = state.lastRunStatus ?? state.lastStatus ?? job.lastRunStatus;
              if (runStatus === 'ok') row.execution = 'completed';
              if (runStatus === 'error') row.execution = 'failed';
              if (runStatus === 'skipped') row.execution = 'skipped';
              if (delivered === 'delivered' || delivered === undefined && lastDelivered === true) row.delivery = 'delivered';
              if (delivered === 'not-delivered' || delivered === undefined && lastDelivered === false) row.delivery = 'not-delivered';
              if (row.delivery === 'unknown' && row.execution === 'completed' && readRunChat) {
                const transcript = await readRunChat(occurrence.jobId, lastRun);
                assertCurrent();
                const runId = `cron:${occurrence.jobId}:${lastRun}`;
                const posted = transcript?.messages?.some(message => message.role === 'assistant' &&
                  message.openclawAutomation?.kind === 'cron' && message.openclawAutomation.jobId === occurrence.jobId &&
                  message.openclawAutomation.runId === runId && (typeof message.content === 'string' ? message.content.trim() :
                    Array.isArray(message.content) && message.content.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())));
                if (posted) row.delivery = 'posted-in-chat';
              }
            } else if (lastRun == null && state.runningAtMs == null && Date.parse(at) > clock()) {
              row.execution = 'not-run'; row.delivery = 'not-attempted';
              if (!stopped && row.schedule === 'scheduled' && Number.isSafeInteger(topicRevision) &&
                  !['resolved', 'cancelled'].includes(loop.state) && typeof job.configRevision === 'string' && job.configRevision) {
                const revision = { expectedConfigRevision: job.configRevision, expectedRevision: loop.revision, expectedTopicRevision: topicRevision };
                if (planned.kind === 'once') row.reschedule = revision;
                else if (job.configRevision === metadata.getOperation(occurrence.jobId)?.observedRevision ||
                    witnessedReminderTime(metadata, job, occurrence, expected, planned)) {
                  row.skip = revision;
                  if (planned.first?.timeZone) row.reschedule = revision;
                }
              }
            }
          }
        }
      } catch { assertCurrent(); }
    }
    rows.push(row);
  }
  await revalidate();
  assertCurrent();
  if (metadata.getOpenLoop(loopId)?.revision !== loop.revision ||
      metadata.getTopic(loop.topicId)?.revision !== topicRevision ||
      Boolean(metadata.getAttentionPlanReminderStop(loopId)) !== stopped) {
    throw sourceError('conflict', 'The Attention card or Reminder changed during readback. Refresh its status.');
  }
  const now = clock();
  const canRepair = loop.state === 'confirmed' && !stopped &&
    rows.some(row => ['not-scheduled', 'unknown'].includes(row.schedule) && Date.parse(row.at) > now) &&
    Number.isSafeInteger(topicRevision);
  const future = canRepair ? occurrences.filter(item => Date.parse(item.at) > now) : [];
  return { schemaVersion: 1, loopId, topicId: loop.topicId, cardState: loop.state, occurrences: rows,
    nextOffset: offset + rows.length < occurrences.length ? offset + rows.length : null,
    ...(future.length ? { repair: { expectedRevision: loop.revision, expectedTopicRevision: topicRevision },
      repairScope: { occurrenceCount: future.length, firstAt: future[0].at, lastAt: future.at(-1).at,
        timeZone: planned.first?.timeZone ?? planned.timeZone ?? 'UTC' } } : {}),
    ...(stopped && rows.some(row => row.schedule !== 'disabled' && row.schedule !== 'not-scheduled')
      ? { stop: { expectedRevision: loop.revision } } : {}) };
}

export async function repairAttentionPlanReminder(input, binding, owners) {
  const { metadata, assertCurrent } = owners;
  assertCurrent();
  const loop = metadata.getOpenLoop(input.loopId);
  const [origin, other] = planOrigins(metadata, loop);
  const facts = origin?.facts;
  if (loop?.topicId !== binding.topicId || other || facts?.referenceId !== binding.referenceId || facts.sessionId !== binding.sessionId ||
      facts.plannedReminder?.channel !== 'main-session') throw sourceError('unavailable', 'The exact linked Reminder is unavailable.');
  if (loop.revision !== input.expectedRevision || loop.state !== 'confirmed' || metadata.getAttentionPlanReminderStop(loop.loopId)) {
    throw sourceError('conflict', 'The reviewed card or Reminder changed.');
  }
  const result = await applyAttentionPlanReminders({ planId: facts.planId, topicId: binding.topicId, steps: [
    { status: 'created', stepId: facts.stepId, loopId: loop.loopId, revision: loop.revision }
  ] }, owners);
  const { reminder } = result.steps[0];
  return { schemaVersion: 1, topicId: loop.topicId, loopId: loop.loopId, status: reminder.status };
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

function capturePlanReminderChangeGuard(input, binding, { metadata, assertCurrent, nativeRequest }, kind) {
  if (typeof nativeRequest !== 'function') throw sourceError('unauthenticated', 'Current native Reminder administrator authority is required.');
  return () => {
    assertCurrent();
    const loop = metadata.getOpenLoop(input.loopId);
    const topic = metadata.getTopic(binding.topicId);
    const [origin, other] = planOrigins(metadata, loop);
    const facts = origin?.facts;
    if (loop?.topicId !== binding.topicId || !facts || other || facts.referenceId !== binding.referenceId || facts.sessionId !== binding.sessionId ||
        facts.plannedReminder?.kind !== kind || facts.plannedReminder.channel !== 'main-session') {
      throw sourceError('unavailable', 'The exact linked Reminder is unavailable in this Conversation.');
    }
    if (topic?.revision !== input.expectedTopicRevision || loop.revision !== input.expectedRevision || ['resolved', 'cancelled'].includes(loop.state)) {
      throw sourceError('conflict', 'The reviewed card or Topic revision changed.');
    }
    if (metadata.getAttentionPlanReminderStop(loop.loopId)) throw sourceError('conflict', 'The linked Reminder has an accepted stop.');
    return { loop, facts };
  };
}

export async function rescheduleAttentionPlanReminder(input, binding, owners) {
  const { metadata, nativeRequest, clock = Date.now } = owners;
  const logicalOperationId = assertLogicalOperationId(input.logicalOperationId);
  const at = Date.parse(input.at);
  if (typeof input.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(input.at) ||
      !Number.isFinite(at) || input.at !== new Date(at).toISOString()) throw sourceError('invalid-request', 'Choose an exact notification time in UTC.');
  const recurring = input.occurrenceAt !== undefined;
  const assertBinding = capturePlanReminderChangeGuard(input, binding, owners, recurring ? 'daily' : 'once');
  const { loop, facts } = assertBinding();
  const planned = facts.plannedReminder;
  const occurrences = planReminderOccurrences(loop.loopId, planned);
  const occurrence = recurring ? occurrences.find(item => item.at === input.occurrenceAt) : occurrences[0];
  if (!occurrence) throw sourceError('unavailable', 'The exact recurring notification is unavailable.');
  if (recurring && !recurringSnoozeIsInSlot(input.at, occurrence, planned)) {
    throw sourceError('invalid-request', 'Choose a later time on the same day in the reminder timezone.');
  }
  const { jobId, referenceId } = occurrence;
  if (!acceptedBinding(metadata, binding.topicId, occurrence)) throw sourceError('conflict', 'The exact native Reminder binding is unavailable.');
  const result = await nativeRequest('cron.get', { id: jobId }, assertBinding);
  assertBinding();
  const job = result?.job ?? result;
  const expected = declaration(loop, occurrence, facts);
  const prior = metadata.getOperation(logicalOperationId);
  const effect = prior && job?.description?.endsWith(reminderOperationMarker(logicalOperationId)) &&
    matchesOccurrence(job, { ...occurrence, at: input.at }, expected);
  const oldTime = savedReminderTime(metadata, job, occurrence, expected, planned);
  if (!effect && (at <= clock() || !oldTime || Date.parse(oldTime) <= clock() || job.enabled !== true ||
      job.state?.runningAtMs != null || (job.state?.lastRunAtMs ?? job.lastRunAtMs) != null)) {
    throw sourceError('conflict', 'Only the exact pending Reminder can be rescheduled.');
  }
  if (!effect && job.configRevision !== input.expectedConfigRevision) throw sourceError('conflict', 'The reviewed native Reminder configuration changed.');
  if (!effect && recurring && job.configRevision !== metadata.getOperation(jobId)?.observedRevision &&
      !witnessedReminderTime(metadata, job, occurrence, expected, planned)) {
    throw sourceError('conflict', 'The recurring notification configuration changed outside the plan.');
  }
  if (!effect && recurring && at <= Date.parse(oldTime)) {
    throw sourceError('invalid-request', 'Choose a time after the current notification.');
  }
  const accepted = metadata.recordAttentionPlanReminderChange({ schemaVersion: 1, status: 'reschedule-accepted',
    topicId: binding.topicId, loopId: loop.loopId, jobId, cardRevision: input.expectedRevision, topicRevision: input.expectedTopicRevision,
    principalId: binding.principalId, nativeIntent: { schemaVersion: 1, logicalOperationId, referenceId,
      expectedConfigRevision: input.expectedConfigRevision, patch: { schedule: { kind: 'at', at: new Date(at).toISOString() } } }
  }, assertBinding);
  const adapter = planAdapter(binding.topicId, { ...owners, nativeRequest(method, params, guard, options) {
    return nativeRequest(method, params, () => {
      guard();
      if (method === 'cron.update' && (!oldTime || at <= clock() || Date.parse(oldTime) <= clock())) {
        throw sourceError('conflict', 'The selected notification time elapsed before the change could be saved.');
      }
    }, options);
  } }, assertBinding);
  const applied = await adapter.reschedule(accepted.nativeIntent).catch(error => {
    if (isAmbiguousMutationError(error)) return { status: 'unknown' };
    throw error;
  });
  const status = applied.status === 'applied' && applied.value?.job?.id === jobId &&
    matchesOccurrence(applied.value.job, { ...occurrence, at: input.at }, expected) ? 'rescheduled'
    : applied.status === 'not-applied' ? 'not-applied' : 'unknown';
  return { schemaVersion: 1, status, topicId: binding.topicId, loopId: loop.loopId,
    ...(recurring ? { occurrenceAt: occurrence.at } : {}), at: new Date(at).toISOString() };
}

export async function skipAttentionPlanReminder(input, binding, owners) {
  const { metadata, nativeRequest, clock = Date.now } = owners;
  const logicalOperationId = assertLogicalOperationId(input.logicalOperationId);
  const assertBinding = capturePlanReminderChangeGuard(input, binding, owners, 'daily');
  const { loop, facts } = assertBinding();
  const occurrence = planReminderOccurrences(loop.loopId, facts.plannedReminder).find(item => item.at === input.occurrenceAt);
  if (!occurrence || !acceptedBinding(metadata, binding.topicId, occurrence)) {
    throw sourceError('unavailable', 'The exact recurring notification is unavailable.');
  }
  const { jobId, referenceId, at } = occurrence;
  const expected = declaration(loop, occurrence, facts);
  const result = await nativeRequest('cron.get', { id: jobId }, assertBinding);
  assertBinding();
  const job = result?.job ?? result;
  const prior = metadata.getAttentionPlanReminderChange(logicalOperationId);
  const witnessed = prior?.status === 'skip-accepted' &&
    job?.enabled === false && operationMarkerId(job) === logicalOperationId;
  const planned = facts.plannedReminder;
  const movedAt = witnessedReminderTime(metadata, job, occurrence, expected, planned);
  const savedAt = (witnessed ? prior.verifiedAt : movedAt) ?? at;
  if (!matchesOccurrence(job, { ...occurrence, at: savedAt }, expected) ||
      !witnessed && (job.enabled !== true || Date.parse(savedAt) <= clock() || job.state?.runningAtMs != null ||
        (job.state?.lastRunAtMs ?? job.lastRunAtMs) != null || job.configRevision !== input.expectedConfigRevision ||
        !movedAt && job.configRevision !== metadata.getOperation(jobId)?.observedRevision)) {
    throw sourceError('conflict', 'The reviewed recurring notification is no longer pending or its configuration changed.');
  }
  const saved = metadata.recordAttentionPlanReminderChange({ schemaVersion: 1, status: 'skip-accepted',
    topicId: binding.topicId, loopId: loop.loopId, jobId, cardRevision: input.expectedRevision, topicRevision: input.expectedTopicRevision,
    principalId: binding.principalId, ...(savedAt === at ? {} : { verifiedAt: savedAt }),
    nativeIntent: { schemaVersion: 1, logicalOperationId, referenceId,
      expectedConfigRevision: input.expectedConfigRevision }
  }, assertBinding);
  const adapter = planAdapter(binding.topicId, { ...owners, nativeRequest(method, params, guard, options) {
    return nativeRequest(method, params, () => {
      guard();
      if (method === 'cron.update' && Date.parse(savedAt) <= clock()) throw sourceError('conflict', 'The selected notification time elapsed.');
    }, options);
  } }, assertBinding);
  const applied = await adapter.complete(saved.nativeIntent).catch(error => {
    if (isAmbiguousMutationError(error)) return { status: 'unknown' };
    throw error;
  });
  const changed = applied.value?.job;
  const status = applied.status === 'applied' && changed?.enabled === false && matchesOccurrence(changed, { ...occurrence, at: savedAt }, expected) ? 'skipped'
    : applied.status === 'not-applied' ? 'not-applied' : 'unknown';
  return { schemaVersion: 1, status, topicId: binding.topicId, loopId: loop.loopId, occurrenceAt: at };
}

async function recoverMarkedReschedule(job, occurrence, expected, stop, owners, assertStopCurrent) {
  const marker = operationMarkerId(job);
  if (!marker) return;
  const { metadata, nativeRequest } = owners;
  const accepted = metadata.getAttentionPlanReminderChange(marker);
  const intent = accepted?.nativeIntent;
  const at = intent?.patch?.schedule?.at;
  if (accepted?.status !== 'reschedule-accepted' || accepted.topicId !== stop.topicId || accepted.loopId !== stop.loopId || accepted.jobId !== occurrence.jobId ||
      intent?.referenceId !== occurrence.referenceId || !at || !matchesOccurrence(job, { ...occurrence, at }, expected)) return;
  const readOnlyAdapter = planAdapter(stop.topicId, { ...owners, nativeRequest(method, params, guard, options) {
    if (method !== 'cron.get') throw sourceError('conflict', 'Stop recovery can only verify the prior native reschedule.');
    return nativeRequest(method, params, guard, options);
  } }, assertStopCurrent);
  const result = await readOnlyAdapter.reschedule(intent);
  if (result.status === 'applied' && result.value?.job?.id === occurrence.jobId) return result.value.job;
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
      const unavailable = attentionPlanReminderUnavailable(planned, receipt.reminderPublicationAllowed === false ? undefined : !!nativeRequest);
      if (unavailable) reminder = { status: 'unavailable', reason: unavailable };
      else if (receipt.reminderPublicationAllowed === false) reminder = { status: 'unavailable', reason: 'notification-requires-fresh-approval' };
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
            const intent = boundIntent(loop, occurrence, origin);
            if (metadata.getOperation(jobId)?.state === 'applied') {
              if (!acceptedBinding(metadata, loop.topicId, occurrence)) throw sourceError('conflict', 'The accepted Reminder binding changed.');
              const result = await nativeRequest('cron.get', { id: jobId }, assertCardCurrent);
              assertCardCurrent();
              const job = result?.job ?? result;
              const savedAt = savedReminderTime(metadata, job, occurrence, intent.declaration, planned);
              if (!savedAt) throw sourceError('conflict', 'The native Reminder configuration changed.');
              if (job.enabled === false && (job.state?.lastRunAtMs ?? job.lastRunAtMs) == null) {
                const marker = planned.kind === 'daily' && operationMarkerId(job);
                const recorded = marker && metadata.getOperation(marker);
                const skipped = recorded?.state === 'applied' && recorded.resultIdentity === jobId &&
                  recorded.observedRevision === job.configRevision && metadata.getAttentionPlanReminderChange(marker)?.status === 'skip-accepted';
                occurrences.push({ ...occurrence, at: savedAt, status: 'not-applied',
                  reason: skipped ? 'notification-skipped' : 'notification-disabled' });
                continue;
              }
              occurrences.push({ ...occurrence, at: savedAt, status: 'scheduled' });
              continue;
            } else {
              const result = await adapter.createBound(intent);
              if (result.status !== 'applied' || result.value?.job?.id !== jobId || result.value?.sourceReference?.referenceId !== occurrence.referenceId) {
                throw sourceError('unknown', 'The native Reminder receipt is unavailable.');
              }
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
      let { job } = await adapter.read({ schemaVersion: 1, referenceId });
      const expected = declaration(loop, occurrence, origin);
      if (job.enabled === false) {
        const prior = metadata.getOperation(logicalOperationId);
        const stopped = prior?.state === 'applied' && prior.resultIdentity === jobId && prior.observedRevision === job.configRevision;
        const savedAt = savedReminderTime(metadata, job, occurrence, expected, origin.plannedReminder);
        occurrences.push({ ...occurrence, at: savedAt ?? at, status: stopped ? 'stopped' : 'inactive' });
        continue;
      }
      const original = job.configRevision === created.observedRevision && matchesOccurrence(job, occurrence, expected);
      let rescheduled = witnessedReminderTime(metadata, job, occurrence, expected, origin.plannedReminder);
      if (!original && !rescheduled) {
        job = await recoverMarkedReschedule(job, occurrence, expected, stop, owners, assertStopCurrent) ?? job;
        rescheduled = witnessedReminderTime(metadata, job, occurrence, expected, origin.plannedReminder);
      }
      if (!original && !rescheduled) {
        throw sourceError('conflict', 'The exact accepted Reminder configuration changed.');
      }
      const result = await adapter.complete({ schemaVersion: 1, referenceId, logicalOperationId, expectedConfigRevision: job.configRevision });
      if (result.status !== 'applied' || result.value?.job?.id !== jobId || result.value.job.enabled !== false) {
        throw sourceError('unknown', 'The native Reminder stop receipt is unavailable.');
      }
      occurrences.push({ ...occurrence, at: rescheduled || at, status: 'stopped' });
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
