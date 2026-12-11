import { createHash } from 'node:crypto';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';

export const subscriptionReviewCheckpoint = 'subscription-review.checkpoint.v1';
export const subscriptionReviewReceipt = 'subscription-review.save.v1';
export const subscriptionChargeReceipt = 'subscription-review.observe.v1';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fullDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new TypeError('A calendar date is required.');
  parseFinanceDate(value);
  return value;
};
function normalizeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || Object.keys(evidence).length !== 3 ||
      typeof evidence.recordId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(evidence.recordId) ||
      typeof evidence.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(evidence.sha256) ||
      !Number.isSafeInteger(evidence.row) || evidence.row < 1) throw new TypeError('Identify the exact statement row.');
  return { recordId: evidence.recordId, sha256: evidence.sha256, row: evidence.row };
}

function normalizeReview(input) {
  const invalid = () => { throw new TypeError('Review the exact recurring charge before saving the choice.'); };
  const closed = (value, keys) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
        keys.some(key => !Object.hasOwn(value, key))) invalid();
  };
  const text = (value, max) => {
    if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length > max) invalid();
    return value;
  };
  closed(input, ['id', 'name', 'cents', 'annual', 'monthEnd', 'ambiguous', 'choice', 'lastSeen', 'evidence', 'revisitOn', 'effectiveOn', 'includedInMonthlyCash']);
  const id = text(input.id, 700);
  const name = text(input.name, 300);
  const [account, payee, ...rest] = JSON.parse(id);
  if (rest.length || JSON.stringify([text(account, 300), name.toLowerCase()]) !== id || !payee) invalid();
  if (!Number.isSafeInteger(input.cents) || input.cents <= 0 || input.cents > 900_000_000_000 ||
      typeof input.annual !== 'boolean' || typeof input.monthEnd !== 'boolean' || input.annual && input.monthEnd ||
      typeof input.includedInMonthlyCash !== 'boolean' || typeof input.ambiguous !== 'boolean' ||
      !['keep', 'revisit', 'act', 'cancelled'].includes(input.choice)) invalid();
  const lastSeen = fullDate(input.lastSeen);
  const evidence = normalizeEvidence(input.evidence);
  const revisitOn = input.choice === 'revisit' ? fullDate(input.revisitOn) : null;
  const effectiveOn = input.choice === 'cancelled' ? fullDate(input.effectiveOn) : null;
  if (input.revisitOn !== revisitOn || input.effectiveOn !== effectiveOn || (effectiveOn && effectiveOn <= lastSeen) ||
      (input.includedInMonthlyCash && !effectiveOn) || (effectiveOn && input.ambiguous)) invalid();
  return { id, name, cents: input.cents, annual: input.annual, monthEnd: input.monthEnd, ambiguous: input.ambiguous,
    choice: input.choice, lastSeen, evidence, revisitOn, effectiveOn, includedInMonthlyCash: input.includedInMonthlyCash };
}

/** Own the operator's review decisions separately from the expected Cash Plan assumptions. */
export function installSubscriptionReviews(service, { mutate, inspect, fail, operation, insert, activeTopic }) {
  const key = (topicId, principalId) => `${subscriptionReviewCheckpoint}:${digest([principalId, topicId])}`;
  function choices(row) {
    if (!row?.operation_kind) return [];
    if (row.operation_kind !== subscriptionReviewCheckpoint) fail('conflict', 'The Savings Review identity is unavailable.');
    return JSON.parse(row.result_identity);
  }

  service.listSubscriptionReviews = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    const row = db.prepare(`SELECT journal.* FROM topics LEFT JOIN operation_journal AS journal ON journal.logical_operation_id = ?
      WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive'`).get(key(topicId, principalId), topicId);
    if (!row) fail('not-found', 'The active Savings Review Topic is unavailable.');
    assertCurrent();
    return { reviews: choices(row) };
  });
  function command(db, { topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId }, kind, input) {
    const id = key(topicId, principalId);
    const intent = digest([kind, id, expectedRevision, expectedTopicRevision, input]);
    const receipt = operation(db, logicalOperationId);
    if (receipt && (receipt.operation_kind !== kind || receipt.intent_digest !== intent)) {
      fail('conflict', 'This operation belongs to another subscription review.');
    }
    return { id, intent, replay: receipt ? { revision: Number(receipt.observed_revision), updatedAt: receipt.updated_at } : null };
  }

  function write(request, assertCurrent, kind, input, change) {
    const { topicId, expectedRevision, expectedTopicRevision, logicalOperationId } = request;
    return mutate(null, db => {
      assertCurrent();
      const topic = activeTopic(db, topicId);
      const { id, intent, replay } = command(db, request, kind, input);
      if (replay) return replay;
      if (topic.revision !== expectedTopicRevision) fail('conflict', 'The Topic changed. Reopen Finances before saving.');
      const row = operation(db, id);
      const reviews = choices(row);
      const index = reviews.findIndex(item => item.id === input.id);
      if ((reviews[index]?.revision ?? 0) !== expectedRevision) fail('conflict', 'This subscription review changed. Reload it before saving.');
      if (index < 0 && reviews.length >= 300) fail('not-applied', 'This Topic has reached its saved subscription review limit.');
      const revision = expectedRevision + 1;
      const now = new Date().toISOString();
      const next = { ...change(reviews[index]), revision, updatedAt: now };
      if (index < 0) reviews.push(next);
      else reviews[index] = next;
      const result = JSON.stringify(reviews);
      if (row) {
        db.prepare('UPDATE operation_journal SET result_identity = ?, updated_at = ? WHERE logical_operation_id = ?')
          .run(result, now, id);
      } else {
        insert(db, { id, kind: subscriptionReviewCheckpoint, intent: digest(id), result, revision, now });
      }
      insert(db, { id: logicalOperationId, kind, intent, result: id, revision, now });
      assertCurrent();
      return { revision, updatedAt: now };
    });
  }

  service.saveSubscriptionReview = (request, assertCurrent) => {
    let review;
    try { review = normalizeReview(request.input); }
    catch { return fail('invalid-request', 'Review the exact recurring charge before saving the choice.'); }
    return write(request, assertCurrent, subscriptionReviewReceipt, review, prior => {
      if (review.effectiveOn && prior?.laterCharge && review.effectiveOn <= prior.laterCharge.date) {
        fail('not-applied', 'The first avoided charge must follow the later verified debit.');
      }
      return review;
    });
  };

  service.observeSubscriptionCharge = async (request, assertCurrent, verifyEvidence) => {
    let input;
    try {
      const { id, date, cents, evidence, scope } = request.input;
      if (Object.keys(request.input).length !== (scope === undefined ? 4 : 5) || typeof id !== 'string' || !id || id.length > 700 ||
          !Number.isSafeInteger(cents) || cents <= 0 || cents > 900_000_000_000) throw new TypeError('Invalid charge.');
      if (scope !== undefined && (!scope || typeof scope !== 'object' || Object.keys(scope).length !== 2 ||
          ![scope.agent, scope.vault].every(value => typeof value === 'string' && value.trim() && value.length <= 300))) {
        throw new TypeError('Invalid statement scope.');
      }
      input = { id, date: fullDate(date), cents, evidence: normalizeEvidence(evidence),
        ...(scope === undefined ? {} : { scope: { agent: scope.agent, vault: scope.vault } }) };
    } catch { return fail('invalid-request', 'Identify the exact later charge.'); }
    const replay = inspect(db => {
      assertCurrent();
      activeTopic(db, request.topicId);
      return command(db, request, subscriptionChargeReceipt, input).replay;
    });
    if (replay) return replay;
    if (!input.scope) fail('invalid-request', 'Select the statement in its current Knowledge store before recording the charge.');
    if (typeof verifyEvidence !== 'function') fail('capability-unavailable', 'Current Knowledge statement evidence is unavailable.');
    const verifiedScope = await verifyEvidence(input);
    return write(request, assertCurrent, subscriptionChargeReceipt, input, prior => {
      if (prior?.choice !== 'cancelled' || input.date < prior.effectiveOn || (prior.laterCharge && input.date <= prior.laterCharge.date)) {
        fail('not-applied', 'The later charge does not change the saved review.');
      }
      return { ...prior, laterCharge: { date: input.date, cents: input.cents, evidence: input.evidence,
        ...(verifiedScope ? { scope: verifiedScope } : {}) } };
    });
  };
}
