export const planOutcomeKinds = Object.freeze(['done', 'checked-no-action', 'observed', 'deferred', 'skipped', 'blocked']);

const string = { type: 'string' };
const addition = { type: 'object', additionalProperties: false,
  properties: { product: string, amount: { type: 'number' }, unit: string }, required: ['product', 'amount', 'unit'] };
const pool = { type: 'object', additionalProperties: false, properties: {
  observedRevision: string, at: string, kind: { enum: ['check', 'treatment'] }, readings: string, additions: { type: 'array', items: addition }
}, required: ['observedRevision', 'at', 'kind', 'additions'] };
export const attentionOutcomeReport = { type: 'object', additionalProperties: false,
  properties: { kind: { enum: planOutcomeKinds }, detail: string, reviewAt: string, pool }, required: ['kind', 'detail'] };
