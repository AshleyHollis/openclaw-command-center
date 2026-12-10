import assert from 'node:assert/strict';
import test from 'node:test';
import { projectFinanceCash } from '../src/native-ui/finance-cash-projection.mjs';
import { inferFinanceRecurringCharges } from '../src/native-ui/finance-recurring.mjs';
import { createFinancePlanDrafts } from '../src/native-ui/finance-topic-page.mjs';

const assumptions = {
  asOf: '2026-10-20', cashCents: 100_000, monthlyCashCents: 50_000,
  goal: { targetCents: 600_000, savedCents: 180_000, monthlyCents: 42_000 },
  bills: [{ name: 'Fictional annual insurance', date: '2026-11-11', cents: 70_000, annual: true }, { cents: 20_000 }]
};

test('compares separate purchase scenarios against dated recurring commitments and restricted savings', () => {
  const expected = projectFinanceCash(assumptions);
  const now = projectFinanceCash({ ...assumptions, purchase: { date: assumptions.asOf, cents: 80_000 } });
  const later = projectFinanceCash({ ...assumptions, purchase: { date: '2027-02-03', cents: 80_000 } });
  assert.equal(expected.fundedOn, '2027-08-20');
  assert.deepEqual(expected.low, { date: '2026-11-11', cashCents: 30_000 });
  assert.deepEqual(now.low, { date: '2026-11-11', cashCents: -50_000 });
  assert.deepEqual(later.low, { date: '2027-02-03', cashCents: -26_000 });
  assert.equal(now.fundedOn, '2027-09-20');
  assert.equal(later.fundedOn, '2027-09-20');
  assert.equal(expected.undatedBills, 1);
  assert.equal(expected.timeline.filter(event => event.date.endsWith('-11-11')).length, 5);
  assert.equal(expected.timeline.find(point => point.date === '2026-11-11').goalCents, 180_000);
  assert.deepEqual(expected.timeline.find(point => point.date === '2027-11-11').activity, [
    { label: 'Fictional annual insurance', cents: -70_000 }
  ]);
  assert.deepEqual(now.timeline[0].activity, [{ label: 'Optional purchase', cents: -80_000 }]);
  assert.deepEqual(expected.timeline[0].activity, []);
  for (const [previous, point] of expected.timeline.slice(1).map((point, index) => [expected.timeline[index], point])) {
    assert.equal(point.activity.reduce((sum, entry) => sum + entry.cents, 0), point.cashCents - previous.cashCents);
  }
  const reduced = projectFinanceCash({ ...assumptions, spendingReduction: { name: 'Household', cents: 10_000 } });
  assert.equal(reduced.fundedOn, '2027-07-20');
  assert.deepEqual(reduced.timeline[0], expected.timeline[0]);
  assert.deepEqual(reduced.timeline.find(point => point.date === '2026-11-20').activity, [
    { label: 'Monthly cash after regular costs', cents: 50_000 },
    { label: 'Reduced spending · Household', cents: 10_000 },
    { label: 'Contribution to savings goal', cents: -52_000 }
  ]);
  assert.ok(reduced.timeline.at(-1).cashCents > expected.timeline.at(-1).cashCents);
});

test('identifies funded and blocked goals and clamps calendar dates without shifting later months', () => {
  const input = { asOf: '2028-01-31', cashCents: 0, monthlyCashCents: 100, bills: [{ date: '2028-02-29', cents: 1_000, annual: true }] };
  const blocked = projectFinanceCash({ ...input, goal: { targetCents: 100, savedCents: 0, monthlyCents: 0 } });
  assert.equal(blocked.fundedOn, null);
  assert.equal(blocked.timeline[1].date, '2028-02-29');
  assert.equal(blocked.timeline[2].date, '2028-03-31');
  assert.ok(blocked.timeline.some(entry => entry.date === '2029-02-28'));
  const funded = projectFinanceCash({ ...input, goal: { targetCents: 100, savedCents: 100, monthlyCents: 83 } });
  assert.equal(funded.fundedOn, '2028-01-31');
  assert.ok(funded.timeline.every(entry => entry.goalCents === 100));
});

test('applies monthly and annual cancellations only on their first avoidable dates and preserves the expected plan', () => {
  const expected = projectFinanceCash(assumptions);
  const music = { name: 'Fictional Music', date: '2026-11-08', cents: 7_500 };
  const annual = { date: '2027-04-01', cents: 42_000, annual: true };
  const withMusic = projectFinanceCash({ ...assumptions, cancellations: [music] });
  const both = projectFinanceCash({ ...assumptions, cancellations: [music, annual] });
  assert.equal(expected.fundedOn, '2027-08-20');
  assert.equal(withMusic.fundedOn, '2027-07-20');
  assert.equal(both.fundedOn, '2027-06-20');
  assert.deepEqual(both.timeline[0], expected.timeline[0]);
  assert.equal(both.timeline.find(point => point.date === '2026-11-08').goalCents, 187_500);
  assert.deepEqual(both.timeline.find(point => point.date === '2026-11-08').activity, [
    { label: 'Avoided charge · Fictional Music', cents: 7_500 },
    { label: 'Contribution to savings goal', cents: -7_500 }
  ]);
  assert.equal(both.timeline.filter(point => point.date.endsWith('-04-01')).length, 5);
  assert.equal(projectFinanceCash({ ...assumptions, cancellations: [{ ...annual, date: '2026-10-19' }] }).fundedOn, expected.fundedOn);
});

test('uses the last day of each month when transaction evidence supports month-end billing', () => {
  const charges = ['2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28'].map(date => ({
    id: date, accountId: 'fictional-account', date, kind: 'expense', amountCents: -2_000, description: 'Example Monthly'
  }));
  const [asOfJanuary] = inferFinanceRecurringCharges(charges, { through: '2027-02-04' });
  const [asOfFebruary] = inferFinanceRecurringCharges(charges, { through: '2027-03-04' });
  assert.equal(asOfJanuary.nextAvoidableOn, '2027-02-28');
  assert.equal(asOfFebruary.nextAvoidableOn, '2027-03-31');
  assert.equal(asOfJanuary.monthEnd, true);
  const result = projectFinanceCash({ asOf: '2027-02-04', cashCents: 0, monthlyCashCents: 0,
    goal: { targetCents: 4_000, savedCents: 0, monthlyCents: 0 },
    cancellations: [{ date: asOfJanuary.nextAvoidableOn, cents: asOfJanuary.cents, monthEnd: asOfJanuary.monthEnd }] });
  assert.equal(result.fundedOn, '2027-03-31');
});

test('keeps finance assumptions scoped to the exact Topic and clears them when read access is lost', () => {
  const connection = { connected: true, canRead: true };
  const activation = new AbortController();
  let changed;
  const plans = createFinancePlanDrafts({ connection, signal: activation.signal, subscribe(listener) {
    changed = listener;
    return () => { changed = undefined; };
  } });
  plans.update('fictional-first', { goal: ['Example first'] });
  plans.update('fictional-second', { goal: ['Example second'] });
  assert.deepEqual(plans.read('fictional-first').goal, ['Example first']);
  assert.deepEqual(plans.read('fictional-second').goal, ['Example second']);
  connection.canRead = false;
  changed();
  plans.update('fictional-first', { goal: ['Should not be retained'] });
  connection.canRead = true;
  assert.equal(plans.read('fictional-first'), undefined);
  assert.equal(plans.read('fictional-second'), undefined);
  plans.dispose();
  assert.equal(changed, undefined);
});
