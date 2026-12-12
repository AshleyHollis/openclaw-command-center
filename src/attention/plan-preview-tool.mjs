import { resolveBillActionLocalTime } from '../native-ui/bill-action-time.mjs';
import { digest } from './contracts.mjs';
import { localFinanceDate } from '../metadata/finance-bills.mjs';
import { assertNoUnexpectedKeys, sourceError } from '../sources/errors.mjs';

const dayMs = 86_400_000;
const maxSteps = 20;
const maxReminderDays = 90;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/u;
const timePattern = /^\d{2}:\d{2}$/u;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const stableId = { ...text(64), pattern: idPattern.source };
const date = { ...text(10), pattern: dayPattern.source };
const time = { ...text(5), pattern: timePattern.source };
const offset = { ...text(6), pattern: '^[+-][0-9]{2}:[0-9]{2}$' };
const object = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const choice = (kind, properties = {}, required = Object.keys(properties)) =>
  object({ kind: { const: kind }, ...properties }, ['kind', ...required]);

const taskTime = {
  oneOf: [
    choice('none'),
    choice('all-day', { date }),
    choice('timed', { date, time, offset }, ['date', 'time'])
  ]
};
const reminder = {
  oneOf: [
    choice('none'),
    choice('once', { date, time, offset, channel: text(100) }, ['date', 'time', 'channel']),
    choice('daily', { from: date, through: date, time, channel: text(100), stopWhen: text(300) }, ['from', 'through', 'time', 'channel'])
  ]
};
const step = object({
  stepId: stableId, title: text(300), completionCondition: text(500),
  dependsOn: { type: 'array', items: stableId, maxItems: maxSteps - 1 }, deferReason: text(300),
  planned: taskTime, due: taskTime, reminder
}, ['stepId', 'title', 'completionCondition', 'due', 'reminder']);
const parameters = object({
  planId: stableId, timeZone: text(80),
  steps: { type: 'array', items: step, minItems: 1, maxItems: maxSteps }
});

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
      for (let epoch = from; epoch <= through; epoch += dayMs) {
        last = resolveTime(new Date(epoch).toISOString().slice(0, 10), value.time, undefined, timeZone, now);
        first ??= last;
      }
      return { kind: 'daily', channel, first, last, occurrenceCount,
        ...(value.stopWhen === undefined ? {} : { stopWhen: readText(value.stopWhen, text(300), 'early stop condition') }) };
    }
    default:
      invalid('Choose none, once, or daily for the reminder.');
  }
}

export function previewAttentionPlan(input, now) {
  assertNoUnexpectedKeys(input, Object.keys(parameters.properties), 'plan preview');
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
    if (steps.has(stepId)) invalid(`Duplicate step ID ${stepId}.`);
    const dependsOn = item.dependsOn === undefined ? [] : item.dependsOn;
    if (!Array.isArray(dependsOn) || dependsOn.length >= maxSteps) invalid(`Invalid dependencies for ${stepId}.`);
    const dependencies = dependsOn.map(id => readText(id, stableId, 'dependency step ID'));
    if (new Set(dependencies).size !== dependencies.length) invalid(`Duplicate dependencies for ${stepId}.`);
    try {
      steps.set(stepId, {
        stepId, title: readText(item.title, text(300), 'title'), completionCondition: readText(item.completionCondition, text(500), 'completion condition'),
        dependsOn: dependencies, due: taskTimePreview(item.due, 'due date', timeZone, now, localToday), reminder: reminderPreview(item.reminder, timeZone, now),
        ...(item.planned === undefined ? {} : { planned: taskTimePreview(item.planned, 'planned date', timeZone, now, localToday) }),
        ...(item.deferReason === undefined ? {} : { deferReason: readText(item.deferReason, text(300), 'deferral reason') }),
        readiness: item.deferReason !== undefined ? 'deferred' : dependencies.length ? 'blocked' : 'ready-for-review'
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
  return { schemaVersion: 1, status: 'draft-preview', ...draft, previewDigest: digest(draft), nativeState: 'unchecked',
    commit: { availability: 'unavailable', reason: 'native-plan-confirmation-unavailable' } };
}

export const attentionPlanPreviewToolName = 'command_center_preview_attention_plan';

export function attentionPlanPreviewToolFactory({ now = Date.now } = {}) {
  return (context = {}) => ({
    name: attentionPlanPreviewToolName,
    description: 'Preview a bounded Attention plan from details in this conversation. Preserve step IDs on edits. Include completion conditions and dependencies. Keep planned work times, due dates and reminders separate. The draft checks dates and dependencies only. It cannot inspect native cards, verify a delivery channel, confirm a plan, or schedule anything.',
    parameters,
    async execute(_toolCallId, input, signal) {
      signal?.throwIfAborted();
      if (typeof context.assertInvocationCurrent !== 'function' || context.assertInvocationCurrent()?.then) {
        throw sourceError('unauthenticated', 'Current native tool invocation is required.');
      }
      const details = previewAttentionPlan(input, now());
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
    }
  });
}
