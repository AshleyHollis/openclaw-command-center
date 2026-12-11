import { createHash } from 'node:crypto';
import { savedSavingsReviewDue } from '../native-ui/savings-comparison.mjs';
import { sourceError } from '../sources/errors.mjs';
import { zonedDateAtNine } from './reminder-coordinator.mjs';

const dayMs = 86_400_000;
const name = 'Savings Review';
const inactiveDeclaration = Object.freeze({ name, enabled: false, wakeMode: 'now', sessionTarget: 'main',
  schedule: { kind: 'every', everyMs: dayMs, anchorMs: 1_700_000_000_000 },
  payload: { kind: 'systemEvent', text: 'Savings Review is due. Open Savings reviews in the Command Center dashboard or Planner.' } });

function binding(principalId, topicId) {
  const bytes = createHash('sha256').update(JSON.stringify(['savings-review-reminder', principalId, topicId])).digest();
  const referenceId = `savings-review-reminder:${bytes.toString('hex').slice(0, 40)}`;
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  const operationId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return { referenceId, operationId };
}

function publicReminder(job) {
  const period = job.schedule?.kind === 'every' ? job.schedule.everyMs / dayMs : null;
  return { configRevision: job.configRevision, enabled: job.enabled === true,
    everyDays: Number.isSafeInteger(period) && period > 0 ? period : null,
    nextAt: Number.isSafeInteger(job.state?.nextRunAtMs) && job.state.nextRunAtMs > 0
      ? new Date(job.state.nextRunAtMs).toISOString() : null };
}

export function savingsReviewReminder({ metadata, reminder, topicId, principalId, timeZone, assertCurrent }) {
  const { referenceId, operationId } = binding(principalId, topicId);
  const params = { schemaVersion: 1, referenceId };
  function reference() {
    const ref = metadata.getSourceReference(referenceId);
    if (ref && (ref.topicId !== topicId || ref.sourceKind !== 'reminder_schedule' || ref.sourceSystem !== 'scheduler')) {
      throw sourceError('conflict', 'The Savings Review Reminder binding changed.');
    }
    return ref;
  }
  function stagedReceipt(ref) {
    const receipt = metadata.getOperation(operationId);
    if (!ref || receipt?.state !== 'applied' || receipt.resultIdentity !== ref.externalSourceId) {
      throw sourceError('source-recovery', 'The staged Savings Review Reminder needs reconciliation.');
    }
    return receipt;
  }
  return {
    async inspect() {
      assertCurrent();
      const ref = reference();
      if (ref) stagedReceipt(ref);
      const record = ref ? await reminder.read(params) : null;
      assertCurrent();
      return { reminder: record ? publicReminder(record.job) : null, timeZone };
    },
    async save({ action, expectedConfigRevision, logicalOperationId, cadence }) {
      assertCurrent();
      if (action === 'set' && !cadence) throw sourceError('not-applied', 'Save a review cadence before scheduling its Reminder.');
      const schedule = action === 'set' ? { kind: 'every', everyMs: cadence.everyDays * dayMs,
        anchorMs: Date.parse(zonedDateAtNine(savedSavingsReviewDue(cadence), timeZone)) } : null;
      if (!reference()) {
        if (action !== 'set' || expectedConfigRevision !== null) throw sourceError('conflict', 'The existing Savings Review Reminder is unavailable.');
        const staged = await reminder.create({ ...params, logicalOperationId: operationId, declaration: inactiveDeclaration });
        if (staged.value.job.enabled !== false) throw sourceError('conflict', 'The Scheduler did not stage the Reminder disabled.');
      }
      assertCurrent();
      const receipt = stagedReceipt(reference());
      // Initial enable and its retries pin the revision of the original disabled
      // creation. A competing enable or a later edit cannot replace that base.
      const base = expectedConfigRevision ?? receipt.observedRevision;
      if (!base) throw sourceError('source-recovery', 'The staged Reminder revision is unavailable.');
      const intent = { ...params, expectedConfigRevision: base, logicalOperationId };
      const result = action === 'pause' ? await reminder.complete(intent)
        : await reminder.snooze({ ...intent, patch: { schedule } });
      assertCurrent();
      return { reminder: publicReminder(result.value.job), timeZone };
    }
  };
}
