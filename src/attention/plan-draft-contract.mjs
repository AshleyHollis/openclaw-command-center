export const maxSteps = 20;
export function attentionPlanReminderUnavailable(reminder, canSchedule) {
  if (reminder.kind === 'none') return undefined;
  if (reminder.channel !== 'main-session') return 'unsupported-delivery-channel';
  if (canSchedule === false) return 'native-reminder-admin-authority-required';
}
const dayPattern = /^\d{4}-\d{2}-\d{2}$/u;
const timePattern = /^\d{2}:\d{2}$/u;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
export const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
export const stableId = { ...text(64), pattern: idPattern.source };
export const date = { ...text(10), pattern: dayPattern.source };
export const time = { ...text(5), pattern: timePattern.source };
export const offset = { ...text(6), pattern: '^[+-][0-9]{2}:[0-9]{2}$' };
const object = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const choice = (kind, properties = {}, required = Object.keys(properties)) =>
  object({ kind: { const: kind }, ...properties }, ['kind', ...required]);

const taskTime = { oneOf: [
  choice('none'), choice('all-day', { date }), choice('timed', { date, time, offset }, ['date', 'time'])
] };
const reminder = { oneOf: [
  choice('none'),
  choice('once', { date, time, offset, channel: text(100) }, ['date', 'time', 'channel']),
  choice('daily', { from: date, through: date, time, channel: text(100), stopWhen: text(300) }, ['from', 'through', 'time', 'channel'])
] };
export const planNoteSelection = object({ referenceId: text(300),
  observedRevision: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' }, heading: text(200)
}, ['referenceId', 'observedRevision']);
export const step = object({
  stepId: stableId, title: text(300), completionCondition: text(500),
  revise: { const: true },
  dependsOn: { type: 'array', items: stableId, maxItems: maxSteps - 1 }, deferReason: text(300),
  planned: taskTime, due: taskTime, reminder, note: planNoteSelection
}, ['stepId', 'title', 'completionCondition', 'due', 'reminder']);
export const attentionPlanDraftSchema = object({
  planId: stableId, timeZone: text(80),
  steps: { type: 'array', items: step, minItems: 1, maxItems: maxSteps }
});
