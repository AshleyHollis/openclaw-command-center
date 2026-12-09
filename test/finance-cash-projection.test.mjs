import assert from 'node:assert/strict';
import test from 'node:test';
import { projectFinanceCash } from '../src/native-ui/finance-cash-projection.mjs';

const assumptions = {
  asOf: '2026-10-20', cashCents: 100_000, monthlyCashCents: 50_000,
  goal: { targetCents: 600_000, savedCents: 180_000, monthlyCents: 42_000 },
  bills: [{ date: '2026-11-11', cents: 70_000, annual: true }, { cents: 20_000 }]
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
