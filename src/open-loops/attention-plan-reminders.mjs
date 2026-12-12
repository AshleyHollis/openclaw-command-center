import { sourceError } from '../sources/errors.mjs';
import { createReminderAdapter } from '../sources/reminders.mjs';
import { openLoopReminderOperationId, openLoopReminderReferenceId } from './reminder-coordinator.mjs';

/** A reminder is an independent effect on a card whose SQLite receipt already exists. */
export async function applyAttentionPlanReminders(receipt, { metadata, coordinator, nativeRequest, assertCurrent, clock = Date.now }) {
  const steps = [];
  for (const step of receipt.steps) {
    if (step.status !== 'created' || step.reminder?.status === 'none') {
      steps.push(step);
      continue;
    }
    let reminder;
    try {
      const assertCardCurrent = () => {
        assertCurrent();
        const loop = metadata.getOpenLoop(step.loopId);
        if (loop?.topicId !== receipt.topicId || loop.revision !== step.revision || loop.state !== 'confirmed') {
          throw sourceError('conflict', 'The confirmed card changed before Reminder publication.');
        }
        return loop;
      };
      const loop = assertCardCurrent();
      const accepted = loop.evidenceObservationIds.map(id => metadata.getOpenLoopObservation(id))
        .filter(item => item?.source?.system === 'command-center' && item.source.kind === 'attention-plan' &&
          item.topicId === receipt.topicId && item.facts.planId === receipt.planId && item.facts.stepId === step.stepId);
      if (accepted.length !== 1 || !accepted[0].facts.plannedReminder) throw sourceError('unknown', 'The exact accepted Reminder intent is missing.');
      const planned = accepted[0].facts.plannedReminder;
      if (planned.channel !== 'main-session') reminder = { status: 'unavailable', reason: 'unsupported-delivery-channel' };
      else if (planned.kind !== 'once') reminder = { status: 'unavailable', reason: 'native-bounded-recurrence-unavailable' };
      else if (!nativeRequest) reminder = { status: 'unavailable', reason: 'native-reminder-admin-authority-required' };
      else {
        const referenceId = openLoopReminderReferenceId(loop.loopId);
        const operationId = openLoopReminderOperationId(loop.loopId);
        const notifyAt = Date.parse(planned.at);
        // Native conditional create and its journal own retries. An elapsed,
        // never-attempted reminder cannot silently become a new immediate job.
        if (!metadata.getOperation(operationId) && notifyAt <= clock()) {
          reminder = { status: 'not-applied', reason: 'notification-time-elapsed' };
        } else {
          const adapter = createReminderAdapter({ topicId: receipt.topicId, metadata, coordinator, gateway: {
            async request(method, params, options) {
              assertCardCurrent();
              if (method === 'cron.add' && notifyAt <= clock()) {
                throw sourceError('not-applied', 'The accepted notification time has elapsed.');
              }
              const result = await nativeRequest(method, params, assertCardCurrent, options);
              assertCardCurrent();
              return result;
            }
          } });
          const result = await adapter.createBound({
            schemaVersion: 1, logicalOperationId: operationId, referenceId,
            declaration: { name: `Attention: ${loop.title}`, description: `Command Center plan reminder (${loop.loopId})`,
              enabled: true, deleteAfterRun: false, schedule: { kind: 'at', at: new Date(notifyAt).toISOString() },
              payload: { kind: 'systemEvent', text: `Review the Attention card: ${loop.title}` },
              sessionTarget: 'main', wakeMode: 'next-heartbeat' }
          });
          const job = result.value?.job;
          if (result.status !== 'applied' || job?.id !== operationId || result.value?.sourceReference?.referenceId !== referenceId) {
            throw sourceError('unknown', 'The native Reminder receipt is unavailable.');
          }
          reminder = { status: 'scheduled', referenceId, jobId: job.id, at: planned.at, channel: planned.channel };
        }
      }
    } catch (error) {
      const status = ['conflict', 'not-applied', 'unknown'].includes(error?.code) ? error.code
        : error?.code === 'capability-unavailable' || error?.code === 'unauthenticated' ? 'unavailable' : 'unknown';
      reminder = { status, reason: 'native-reminder-effect-unconfirmed' };
    }
    steps.push({ ...step, reminder });
  }
  return { ...receipt, steps };
}
