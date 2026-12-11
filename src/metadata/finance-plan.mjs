import { createHash } from 'node:crypto';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';
import { listFinanceBills, maxFinanceBillLinks, readFinanceBill } from './finance-bills.mjs';
import { installShoppingPlans } from './shopping-plans.mjs';
import { installSavingsWatch } from './savings-watch.mjs';
import { installSubscriptionReviews } from './subscription-reviews.mjs';
import { installFinanceStatementSelections } from './finance-statement-selections.mjs';

export const financePlanCheckpoint = 'finance-plan.checkpoint.v1';
export const financePlanReceipt = 'finance-plan.save.v1';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxCents = Math.floor(Number.MAX_SAFE_INTEGER / 10_000);

/** Admit only the assumptions that contribute to the expected Cash Projection. */
function normalizePlan(input) {
  const invalid = () => { throw new TypeError('Enter valid Cash Plan assumptions before saving.'); };
  const closed = (value, keys) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) invalid();
  };
  const date = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) invalid();
    parseFinanceDate(value);
    return value;
  };
  const name = value => {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) invalid();
    return value.trim();
  };
  const cents = (value, minimum = 0) => {
    if (!Number.isSafeInteger(value) || value < minimum || value > maxCents) invalid();
    return value;
  };
  const keys = ['start', 'availableCents', 'monthlyCents', 'goal', 'commitments'];
  if (input && Object.hasOwn(input, 'linkedBills')) keys.push('linkedBills');
  closed(input, keys);
  const { goal, commitments, linkedBills = [] } = input;
  if (!Array.isArray(commitments) || commitments.length > 100) invalid();
  if (!Array.isArray(linkedBills) || linkedBills.length > maxFinanceBillLinks) invalid();
  const links = linkedBills.map(link => {
    closed(link, ['id', 'revision', 'dueOn']);
    if (typeof link.id !== 'string' || !link.id.trim() || link.id.trim() !== link.id || link.id.length > 500 ||
        !Number.isSafeInteger(link.revision) || link.revision < 1) invalid();
    return { id: link.id, revision: link.revision, dueOn: date(link.dueOn) };
  });
  if (new Set(links.map(link => link.id)).size !== links.length) invalid();
  if (goal !== null) closed(goal, ['name', 'targetCents', 'savedCents', 'monthlyCents']);
  return {
    start: date(input.start),
    availableCents: cents(input.availableCents, -maxCents),
    monthlyCents: cents(input.monthlyCents, -maxCents),
    goal: goal === null ? null : { name: name(goal.name), targetCents: cents(goal.targetCents, 1),
      savedCents: cents(goal.savedCents), monthlyCents: cents(goal.monthlyCents) },
    commitments: commitments.map(commitment => {
      closed(commitment, ['name', 'cents', 'upperCents', 'dueOn', 'annual']);
      const amount = cents(commitment.cents);
      if (typeof commitment.annual !== 'boolean') invalid();
      return { name: name(commitment.name), cents: amount,
        upperCents: commitment.upperCents === null ? null : cents(commitment.upperCents, amount),
        dueOn: commitment.dueOn === null ? null : date(commitment.dueOn), annual: commitment.annual };
    }),
    ...(links.length ? { linkedBills: links.sort((left, right) => left.id.localeCompare(right.id)) } : {})
  };
}

export function installFinancePlan(service, { mutate, inspect, ErrorType }) {
  const fail = (code, message) => { throw new ErrorType(code, message); };
  const operation = (db, id) => db.prepare('SELECT * FROM operation_journal WHERE logical_operation_id = ?').get(id);
  const checkpointId = (topicId, principalId) => `${financePlanCheckpoint}:${digest([principalId, topicId])}`;
  function activeTopic(db, topicId) {
    const topic = db.prepare("SELECT revision FROM topics WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive'").get(topicId);
    if (!topic) fail('not-found', 'The active Finance Topic is unavailable.');
    return topic;
  }
  function checkpoint(row) {
    if (!row?.operation_kind) return null;
    if (row.operation_kind !== financePlanCheckpoint) fail('conflict', 'The Cash Plan identity is unavailable.');
    return { revision: Number(row.observed_revision), updatedAt: row.updated_at, plan: JSON.parse(row.result_identity) };
  }
  function insert(db, { id, kind, intent, result, revision, now }) {
    db.prepare(`INSERT INTO operation_journal
      (logical_operation_id, transport_request_id, intent_digest, operation_kind, state, result_status, result_identity, observed_revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'applied', 'applied', ?, ?, ?, ?)`).run(id, id, intent, kind, result, String(revision), now, now);
  }
  installShoppingPlans(service, { mutate, inspect, fail, operation, insert, activeTopic });
  installSavingsWatch(service, { mutate, inspect, fail, operation, insert, activeTopic });
  installSubscriptionReviews(service, { mutate, inspect, fail, operation, insert, activeTopic });
  installFinanceStatementSelections(service, { mutate, inspect, fail, operation, insert, activeTopic });

  service.getFinancePlan = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    const row = db.prepare(`SELECT journal.* FROM topics LEFT JOIN operation_journal AS journal ON journal.logical_operation_id = ?
      WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive'`).get(checkpointId(topicId, principalId), topicId);
    if (!row) fail('not-found', 'The active Cash Plan Topic is unavailable.');
    assertCurrent();
    return checkpoint(row);
  });
  service.listFinancePlanBills = ({ topicId, linkedIds, timeZone }, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, topicId);
    if (!Array.isArray(linkedIds) || linkedIds.length > maxFinanceBillLinks ||
        linkedIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 500)) {
      fail('invalid-request', 'Select exact bills from active Topics.');
    }
    const result = listFinanceBills(db, linkedIds, timeZone);
    assertCurrent();
    return result;
  });
  service.saveFinancePlan = ({ topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input, timeZone = 'UTC' }, assertCurrent) => {
    let plan;
    try { plan = normalizePlan(input); }
    catch { return fail('invalid-request', 'Enter valid Cash Plan assumptions before saving.'); }
    return mutate(null, db => {
      assertCurrent();
      const topic = activeTopic(db, topicId);
      const id = checkpointId(topicId, principalId);
      const intent = digest([financePlanReceipt, id, expectedRevision, expectedTopicRevision, plan]);
      const receipt = operation(db, logicalOperationId);
      if (receipt) {
        if (receipt.operation_kind !== financePlanReceipt || receipt.intent_digest !== intent) fail('conflict', 'This operation belongs to another Cash Plan change.');
        return { revision: Number(receipt.observed_revision), updatedAt: receipt.updated_at };
      }
      if (topic.revision !== expectedTopicRevision) fail('conflict', 'The Topic changed. Reopen Finances before saving.');
      const current = checkpoint(operation(db, id));
      if ((current?.revision ?? 0) !== expectedRevision) fail('conflict', 'The saved Cash Plan changed. Reload it before saving.');
      const priorLinks = new Map((current?.plan.linkedBills ?? []).map(link => [link.id, link]));
      for (const link of plan.linkedBills ?? []) {
        const prior = priorLinks.get(link.id);
        if (prior?.revision === link.revision && prior.dueOn === link.dueOn) continue;
        const bill = readFinanceBill(db, link.id, timeZone);
        if (bill?.status !== 'available' || bill.revision !== link.revision || bill.dueOn !== link.dueOn) {
          fail('not-applied', 'A newly linked bill changed. Refresh bills and review the current amount and date.');
        }
      }
      const revision = expectedRevision + 1;
      const now = new Date().toISOString();
      const serialized = JSON.stringify(plan);
      if (current) {
        db.prepare('UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?')
          .run(serialized, String(revision), now, id);
      } else {
        insert(db, { id, kind: financePlanCheckpoint, intent: digest(id), result: serialized, revision, now });
      }
      insert(db, { id: logicalOperationId, kind: financePlanReceipt, intent, result: id, revision, now });
      assertCurrent();
      return { revision, updatedAt: now };
    });
  };
}
