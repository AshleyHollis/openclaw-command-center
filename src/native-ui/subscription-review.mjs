import { financeMonthFrom } from './finance-cash-projection.mjs';
import { parseFinanceDate } from './finance-csv.mjs';

export function sameSubscriptionBasis(review, opportunity) {
  return review.cents === opportunity.cents && review.annual === Boolean(opportunity.annual) &&
    review.monthEnd === Boolean(opportunity.monthEnd) && review.ambiguous === Boolean(opportunity.blocked);
}

/** Apply saved choices to the current verified statement view. */
export function projectSubscriptionReviews({ reviews, opportunities, latestDebits, today }) {
  const candidates = new Map(opportunities.map(item => [item.id, item]));
  const states = new Map();
  const hidden = new Set();
  const confirmed = [];
  for (const review of reviews) {
    const candidate = candidates.get(review.id);
    const latest = latestDebits.get(review.id);
    const debit = latest && (!review.laterCharge || latest.date >= review.laterCharge.date) ? latest : review.laterCharge;
    if (review.choice === 'cancelled' && debit && debit.date >= review.effectiveOn) {
      states.set(review.id, { kind: 'continued-charge', debit });
      hidden.add(review.id);
      continue;
    }
    if (candidate && !sameSubscriptionBasis(review, candidate)) {
      states.set(review.id, { kind: 'terms-changed' });
      continue;
    }
    if (review.choice !== 'cancelled' && latest?.sourceReference && latest.date > review.lastSeen && latest.cents !== review.cents) {
      states.set(review.id, { kind: 'amount-changed', debit: latest });
      hidden.add(review.id);
      continue;
    }
    if (review.choice === 'keep' || review.choice === 'revisit' && review.revisitOn > today) hidden.add(review.id);
    if (review.choice === 'cancelled') {
      hidden.add(review.id);
      if (review.includedInMonthlyCash) {
        const date = review.effectiveOn;
        confirmed.push({ id: review.id, name: review.name, date, cents: review.cents, annual: review.annual, evidence: review.evidence,
          monthEnd: review.monthEnd && financeMonthFrom(parseFinanceDate(date), 0, 31) === date });
      }
    }
  }
  return { opportunities: opportunities.filter(item => !hidden.has(item.id)), confirmed, states };
}
