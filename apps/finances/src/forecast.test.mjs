import assert from 'node:assert/strict';
import test from 'node:test';
import { forecast } from './forecast.ts';

for (const [months, last, end] of [[3, 'March', 617_500], [6, 'June', 887_500], [12, 'December', 1_427_500]]) {
  test(`${months} monthly surpluses, excluding the opening balance from the bars`, () => {
    const plan = forecast(months);
    assert.equal(plan.series.length, months);
    assert.deepEqual(plan.series[0], { month: 'January', cents: 437_500 });
    assert.deepEqual(plan.series.at(-1), { month: last, cents: end });
    assert.equal(plan.endMonth, last);
    assert.equal(plan.end, end);
    assert.equal(plan.growth, end - 347_500);
    for (const [index, row] of plan.series.entries()) {
      assert.equal(row.cents, 347_500 + 90_000 * (index + 1));
    }
  });
}
