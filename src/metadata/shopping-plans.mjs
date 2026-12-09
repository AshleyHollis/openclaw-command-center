import { createHash } from 'node:crypto';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';
import { localFinanceDate } from './finance-bills.mjs';

export const shoppingPlanCheckpoint = 'shopping-plan.checkpoint.v1';
export const shoppingPlanReceipt = 'shopping-plan.save.v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const prefix = principalId => `${shoppingPlanCheckpoint}:${digest(principalId)}:`;
const invalid = () => { throw new TypeError('Review the shopping plan or actual spend before saving.'); };

function closed(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      keys.some(key => !Object.hasOwn(value, key))) invalid();
}

function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/u.test(value)) invalid();
  return value.trim();
}

function day(value) {
  parseFinanceDate(value);
  return value;
}

function cents(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 900_000_000_000) invalid();
  return value;
}

function normalize(input) {
  switch (input?.action) {
    case 'confirm': {
      closed(input, ['action', 'name', 'shopOn', 'lines', 'allowanceCents']);
      if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 200) invalid();
      const lines = input.lines.map(line => {
        closed(line, ['name', 'packs', 'cents']);
        const name = text(line.name, 200);
        if (line.packs === null && line.cents === null) return { name, packs: null, cents: null };
        if (!Number.isSafeInteger(line.packs) || line.packs < 1) invalid();
        return { name, packs: line.packs, cents: cents(line.cents) };
      });
      const allowanceCents = lines.some(line => line.cents === null) ? cents(input.allowanceCents) : null;
      if (input.allowanceCents !== allowanceCents) invalid();
      return { action: 'confirm', name: text(input.name, 120), shopOn: day(input.shopOn), lines, allowanceCents,
        estimateCents: cents(lines.reduce((total, line) => total + (line.cents ?? 0), allowanceCents ?? 0)) };
    }
    case 'link': {
      closed(input, ['action', 'id', 'financeTopicId', 'financeRevision']);
      if (!Number.isSafeInteger(input.financeRevision) || input.financeRevision < 0) invalid();
      return { action: 'link', id: text(input.id, 64), financeTopicId: text(input.financeTopicId, 500), financeRevision: input.financeRevision };
    }
    case 'record-actual': {
      closed(input, ['action', 'id', 'paidOn', 'cents', 'reason']);
      return { action: 'record-actual', id: text(input.id, 64), paidOn: day(input.paidOn), cents: cents(input.cents), reason: text(input.reason, 500) };
    }
    case 'withdraw': {
      closed(input, ['action', 'id']);
      return { action: 'withdraw', id: text(input.id, 64) };
    }
    default: return invalid();
  }
}

function evolve(previous, input, topicId, id, revision, today, validateTarget, fail) {
  if (!previous) {
    if (input.action !== 'confirm') fail('not-found', 'The confirmed shopping plan is unavailable.');
    return { id, revision, kitchenTopicId: topicId, financeTopicId: null, name: input.name, shopOn: input.shopOn,
      lines: input.lines, allowanceCents: input.allowanceCents, estimateCents: input.estimateCents, status: 'confirmed', actual: null };
  }
  if (previous.kitchenTopicId !== topicId) fail('not-found', 'The confirmed shopping plan is unavailable.');
  if (previous.status === 'withdrawn') fail('not-applied', 'The shopping plan was withdrawn.');
  switch (input.action) {
    case 'link':
      if (previous.financeTopicId) fail('not-applied', 'This shopping plan is already linked to Finances.');
      validateTarget(input.financeTopicId, input.financeRevision);
      return { ...previous, revision, financeTopicId: input.financeTopicId };
    case 'record-actual':
      if (!today || input.paidOn > today) fail('not-applied', 'Actual spend needs a payment date on or before today.');
      return { ...previous, revision, status: 'settled',
        actual: { paidOn: input.paidOn, cents: input.cents, reason: input.reason } };
    case 'withdraw':
      if (previous.actual) fail('not-applied', 'Review the actual spend before changing a paid shopping plan.');
      return { ...previous, revision, status: 'withdrawn' };
    default:
      return fail('conflict', 'This shopping plan was already confirmed. Open the saved plan to update it.');
  }
}

export function installShoppingPlans(service, { mutate, inspect, fail, operation, insert, activeTopic }) {
  service.listShoppingPlans = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, topicId);
    const start = prefix(principalId);
    const rows = db.prepare(`SELECT result_identity FROM operation_journal
      WHERE logical_operation_id >= ? AND logical_operation_id < ? AND operation_kind = ?
      AND (json_extract(result_identity, '$.kitchenTopicId') = ? OR json_extract(result_identity, '$.financeTopicId') = ?)`)
      .all(start, `${start}g`, shoppingPlanCheckpoint, topicId, topicId);
    const plans = rows.map(row => JSON.parse(row.result_identity)).sort((left, right) => right.shopOn.localeCompare(left.shopOn) ||
      left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
    assertCurrent();
    return { plans };
  });

  service.saveShoppingPlan = (request, assertCurrent) => {
    let input;
    try { input = normalize(request.input); }
    catch { return fail('invalid-request', 'Review the shopping plan or actual spend before saving.'); }
    const { topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, timeZone = 'UTC' } = request;
    const id = input.action === 'confirm' ? digest([topicId, input.shopOn, input.name.toLowerCase().replace(/\s+/gu, ' ')]) : input.id;
    if (!/^[a-f0-9]{64}$/u.test(id)) return fail('invalid-request', 'Select a saved shopping plan.');
    const key = `${prefix(principalId)}${id}`;
    return mutate(null, db => {
      assertCurrent();
      const topic = activeTopic(db, topicId);
      const intent = digest([shoppingPlanReceipt, key, topicId, expectedRevision, expectedTopicRevision, input]);
      const receipt = operation(db, logicalOperationId);
      if (receipt) {
        if (receipt.operation_kind !== shoppingPlanReceipt || receipt.intent_digest !== intent) fail('conflict', 'This operation belongs to another shopping plan change.');
        return { id, revision: Number(receipt.observed_revision), updatedAt: receipt.updated_at };
      }
      if (topic.revision !== expectedTopicRevision) fail('conflict', 'The Topic changed. Reopen Cooking and Pantry before saving.');
      const row = operation(db, key);
      if (row && row.operation_kind !== shoppingPlanCheckpoint) fail('conflict', 'The shopping plan identity is unavailable.');
      const previous = row ? JSON.parse(row.result_identity) : null;
      const current = previous?.revision ?? 0;
      if (expectedRevision !== current) fail('conflict', 'The saved shopping plan changed. Reload before saving.');
      const revision = current + 1;
      const now = new Date().toISOString();
      const next = evolve(previous, input, topicId, id, revision, localFinanceDate(now, timeZone), (financeTopicId, financeRevision) => {
        if (activeTopic(db, financeTopicId).revision !== financeRevision) fail('conflict', 'The Finances Topic changed. Choose it again.');
      }, fail);
      const serialized = JSON.stringify(next);
      if (row) {
        db.prepare('UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?')
          .run(serialized, String(revision), now, key);
      } else insert(db, { id: key, kind: shoppingPlanCheckpoint, intent: digest(key), result: serialized, revision, now });
      insert(db, { id: logicalOperationId, kind: shoppingPlanReceipt, intent, result: key, revision, now });
      assertCurrent();
      return { id, revision, updatedAt: now };
    });
  };
}
