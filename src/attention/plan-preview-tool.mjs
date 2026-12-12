import { resolveBillActionLocalTime } from '../native-ui/bill-action-time.mjs';
import { digest } from './contracts.mjs';
import { localFinanceDate } from '../metadata/finance-bills.mjs';
import { assertNoUnexpectedKeys, sourceError } from '../sources/errors.mjs';
import { attentionPlanDraftSchema, attentionPlanReminderUnavailable, date, maxSteps, offset, planNoteSelection, stableId, step, text, time } from './plan-draft-contract.mjs';

const dayMs = 86_400_000;
const maxReminderDays = 90;

function invalid(message, details) {
  throw sourceError('invalid-request', message, details);
}

function readText(value, schema, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > schema.maxLength ||
      schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) invalid(`Invalid ${name}.`);
  return value.trim();
}

function readDate(value, label) {
  readText(value, date, label);
  const epoch = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0, 10) !== value || value.startsWith('0000')) {
    invalid(`Invalid calendar date for ${label}.`);
  }
  return epoch;
}

function resolveTime(day, clock, requestedOffset, timeZone, now) {
  readDate(day, 'local date');
  readText(clock, time, 'local time');
  if (requestedOffset !== undefined) readText(requestedOffset, offset, 'UTC offset');
  const localDateTime = `${day}T${clock}`;
  let candidates;
  try {
    candidates = resolveBillActionLocalTime({ localDateTime, timeZone });
  } catch (error) {
    if (!['invalid_local_time', 'invalid_zone'].includes(error.code)) throw error;
    invalid(error.message, { reason: error.code });
  }
  if (!candidates.length) invalid(`${localDateTime} does not exist in ${timeZone}.`, { reason: 'nonexistent-local-time' });
  const match = requestedOffset ? candidates.find(candidate => candidate.offset === requestedOffset)
    : candidates.length === 1 ? candidates[0] : null;
  if (!match) {
    const offsets = candidates.map(candidate => candidate.offset);
    invalid(`Choose a UTC offset for ${localDateTime} in ${timeZone} (${offsets.join(', ')}).`,
      { reason: requestedOffset ? 'invalid-offset' : 'ambiguous-local-time', offsets });
  }
  if (Date.parse(match.reviewAt) <= now) invalid(`${localDateTime} must be in the future.`, { reason: 'past-time' });
  return { localDateTime, timeZone, offset: match.offset, at: match.reviewAt };
}

function taskTimePreview(value, label, timeZone, now, localToday) {
  const dateFields = ['kind', 'date'];
  switch (value?.kind) {
    case 'none':
      assertNoUnexpectedKeys(value, ['kind'], label);
      return { kind: 'none' };
    case 'all-day':
      assertNoUnexpectedKeys(value, dateFields, label);
      readDate(value.date, label);
      if (value.date < localToday) invalid(`The all-day ${label} must be today or later.`, { reason: 'past-date' });
      return { kind: 'all-day', date: value.date, timeZone };
    case 'timed':
      assertNoUnexpectedKeys(value, [...dateFields, 'time', 'offset'], label);
      return { kind: 'timed', ...resolveTime(value.date, value.time, value.offset, timeZone, now) };
    default:
      invalid(`Choose none, all-day, or timed for the ${label}.`);
  }
}

function reminderPreview(value, timeZone, now) {
  switch (value?.kind) {
    case 'none':
      assertNoUnexpectedKeys(value, ['kind'], 'reminder');
      return { kind: 'none' };
    case 'once':
      assertNoUnexpectedKeys(value, ['kind', 'date', 'time', 'offset', 'channel'], 'reminder');
      return { kind: 'once', channel: readText(value.channel, text(100), 'reminder channel'),
        ...resolveTime(value.date, value.time, value.offset, timeZone, now) };
    case 'daily': {
      assertNoUnexpectedKeys(value, ['kind', 'from', 'through', 'time', 'channel', 'stopWhen'], 'daily reminder');
      const from = readDate(value.from, 'first reminder date');
      const through = readDate(value.through, 'last reminder date');
      const occurrenceCount = (through - from) / dayMs + 1;
      if (occurrenceCount < 1 || occurrenceCount > maxReminderDays) invalid(`Daily reminders require 1 to ${maxReminderDays} calendar days.`);
      const channel = readText(value.channel, text(100), 'reminder channel');
      let first, last;
      const occurrences = [];
      for (let epoch = from; epoch <= through; epoch += dayMs) {
        last = resolveTime(new Date(epoch).toISOString().slice(0, 10), value.time, undefined, timeZone, now);
        first ??= last;
        occurrences.push(last.at);
      }
      return { kind: 'daily', channel, first, last, occurrenceCount, occurrences,
        ...(value.stopWhen === undefined ? {} : { stopWhen: readText(value.stopWhen, text(300), 'early stop condition') }) };
    }
    default:
      invalid('Choose none, once, or daily for the reminder.');
  }
}

export function noteSelection(value) {
  const fields = planNoteSelection.properties;
  assertNoUnexpectedKeys(value, Object.keys(fields), 'linked Note');
  return { referenceId: readText(value.referenceId, fields.referenceId, 'Note reference'),
    observedRevision: readText(value.observedRevision, fields.observedRevision, 'Note revision'),
    ...(value.heading === undefined ? {} : { heading: readText(value.heading, fields.heading, 'Note heading') }) };
}

export function previewAttentionPlan(input, now, { preservedStepIds, revisionTargets, completedDependencies, canScheduleReminder } = {}) {
  assertNoUnexpectedKeys(input, Object.keys(attentionPlanDraftSchema.properties), 'plan preview');
  const planId = readText(input.planId, stableId, 'plan ID');
  const timeZone = readText(input.timeZone, text(80), 'timezone');
  if (!Number.isFinite(now)) throw new TypeError('Plan preview requires the current server time.');
  const localToday = localFinanceDate(new Date(now).toISOString(), timeZone);
  if (!(timeZone === 'UTC' || timeZone.includes('/')) || !localToday) invalid('Choose an explicit IANA timezone.');
  if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > maxSteps) {
    invalid(`A plan requires 1 to ${maxSteps} steps.`);
  }
  const steps = new Map();
  for (const item of input.steps) {
    assertNoUnexpectedKeys(item, Object.keys(step.properties), 'step');
    const stepId = readText(item.stepId, stableId, 'step ID');
    if (item.revise !== undefined && item.revise !== true) invalid(`Invalid revision selection for ${stepId}.`);
    const isPreserved = preservedStepIds?.has(stepId) && revisionTargets?.get(stepId)?.status !== 'available';
    const stepNow = isPreserved ? -Infinity : now;
    const stepToday = isPreserved ? '0001-01-01' : localToday;
    if (steps.has(stepId)) invalid(`Duplicate step ID ${stepId}.`);
    const dependsOn = item.dependsOn === undefined ? [] : item.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.length >= maxSteps) invalid(`Invalid dependencies for ${stepId}.`);
    const dependencies = dependsOn.map(id => readText(id, stableId, 'dependency step ID'));
    if (new Set(dependencies).size !== dependencies.length) invalid(`Duplicate dependencies for ${stepId}.`);
    try {
      steps.set(stepId, {
        stepId, title: readText(item.title, text(300), 'title'), completionCondition: readText(item.completionCondition, text(500), 'completion condition'),
        ...(item.revise ? { revise: true } : {}),
        dependsOn: dependencies, due: taskTimePreview(item.due, 'due date', timeZone, stepNow, stepToday),
        reminder: reminderPreview(item.reminder, timeZone, preservedStepIds?.has(stepId) ? -Infinity : now),
        ...(item.planned === undefined ? {} : { planned: taskTimePreview(item.planned, 'planned date', timeZone, stepNow, stepToday) }),
        ...(item.note === undefined ? {} : { note: noteSelection(item.note) }),
        ...(item.deferReason === undefined ? {} : { deferReason: readText(item.deferReason, text(300), 'deferral reason') }),
        readiness: item.deferReason !== undefined ? 'deferred'
          : dependencies.some(id => !completedDependencies?.has(id)) ? 'blocked' : 'ready-for-review'
      });
    } catch (error) {
      if (error.code !== 'invalid-request') throw error;
      error.message = `${stepId} — ${error.message}`;
      throw error;
    }
  }
  const visiting = new Set();
  const visited = new Set();
  function checkDependencies(stepId) {
    if (visited.has(stepId)) return;
    if (visiting.has(stepId)) invalid(`Dependency cycle at ${stepId}.`);
    const item = steps.get(stepId);
    if (!item) invalid(`Unknown dependency ${stepId}.`);
    visiting.add(stepId);
    for (const dependency of item.dependsOn) checkDependencies(dependency);
    visiting.delete(stepId);
    visited.add(stepId);
  }
  for (const stepId of steps.keys()) checkDependencies(stepId);
  const draft = { planId, timeZone, steps: [...steps.values()] };
  const targets = draft.steps.filter(item => item.revise).map(item => [item.stepId, revisionTargets?.get(item.stepId) ?? null]);
  const dependencies = [...(completedDependencies ?? [])].sort(([left], [right]) => left.localeCompare(right));
  const cardOnly = canScheduleReminder === false && draft.steps.some(step =>
    step.reminder.kind !== 'none' && !attentionPlanReminderUnavailable(step.reminder));
  const scheduling = cardOnly ? { reminderPublicationAllowed: false } : {};
  const basis = { ...draft, ...(targets.length ? { targets } : {}), ...(dependencies.length ? { completedDependencies: dependencies } : {}), ...scheduling };
  return { schemaVersion: 1, status: 'draft-preview', ...draft, ...scheduling, previewDigest: digest(basis), nativeState: 'unchecked',
    commit: { availability: 'unavailable', reason: 'native-plan-confirmation-unavailable' } };
}

export const attentionPlanPreviewToolName = 'command_center_preview_attention_plan';

export function attentionPlanPreviewToolFactory({ now = Date.now } = {}) {
  return (context = {}) => ({
    name: attentionPlanPreviewToolName,
    description: 'Preview a bounded Attention plan from details in this conversation. Preserve step IDs on edits. Keep planned times, due dates and reminders separate. To offer the plan for owner review, include the exact submitted draft JSON in one fenced attention-plan block in your reply. The preview does not schedule or confirm anything.',
    parameters: attentionPlanDraftSchema,
    async execute(_toolCallId, input, signal) {
      signal?.throwIfAborted();
      if (typeof context.assertInvocationCurrent !== 'function' || context.assertInvocationCurrent()?.then) {
        throw sourceError('unauthenticated', 'Current native tool invocation is required.');
      }
      const details = previewAttentionPlan(input, now());
      details.steps = details.steps.map(item => {
        const reason = attentionPlanReminderUnavailable(item.reminder);
        return reason ? { ...item, reminderAvailability: { status: 'unavailable', reason } } : item;
      });
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
    }
  });
}
