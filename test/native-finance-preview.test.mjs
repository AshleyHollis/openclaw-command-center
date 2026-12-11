import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { parseFinanceCsv } from '../src/native-ui/finance-csv.mjs';
import { compareFinanceSpending } from '../src/native-ui/finance-spending.mjs';

const accountId = 'fictional-account';
const transaction = (id, date, category, amountCents, kind = 'expense') => ({
  id, date, category, amountCents, kind, accountId, description: 'Example Supply Co', sourceReference: `fictional-${id}`
});
const comparison = {
  month: '2026-10', through: '2026-10-20',
  accounts: [{ accountId, coverage: [{ from: '2026-07-01', through: '2026-10-20' }] }],
  transactions: [
    transaction('charge-r2', '2026-10-16', 'Household', 12_400),
    transaction('transport', '2026-10-13', 'Transport', 4_000),
    ...['07', '08', '09'].flatMap(month => [
      transaction(`household-${month}`, `2026-${month}-14`, 'Household', 8_300),
      transaction(`transport-${month}`, `2026-${month}-19`, 'Transport', 5_500)
    ])
  ]
};
const report = {
  coverage: 'Fictional exports cover 1–20 October.',
  goal: { name: 'Workshop upgrade', savedCents: 180_000, targetCents: 600_000, monthlyCents: 42_000 },
  spending: compareFinanceSpending({ ...comparison, transactions: [
    ...comparison.transactions,
    ...['07', '08', '09', '10'].map(month => ({
      ...transaction(`classes-${month}`, `2026-${month}-04`, 'Leisure', 1_200), description: 'Example Classes'
    })),
    { ...transaction('extra-class', '2026-10-12', 'Leisure', 1_200), description: 'Example Classes' },
    { ...transaction('class-refund', '2026-10-14', 'Leisure', 200, 'refund'), description: 'Example Classes' },
    { ...transaction('new-payee', '2026-10-15', 'Leisure', 1_500), description: 'Example Event' }
  ] }),
  opportunities: [
    { id: 'music', name: 'Example Music', cents: 3_000, monthlyCents: 3_000, monthEnd: true, nextAvoidableOn: '2026-11-30', lastSeen: '2026-10-31' },
    { id: 'reading', name: 'Example Reading', cents: 14_400, annual: true, nextAvoidableOn: '2027-05-01', lastSeen: '2026-05-01' }
  ]
};

const lastMonthSpending = compareFinanceSpending({ ...comparison,
  accounts: [{ accountId, coverage: [{ from: '2026-09-01', through: '2026-10-20' }] }],
  transactions: [...comparison.transactions, transaction('unclassified', '2026-10-16', '', 100, 'unclassified')]
});

test('monthly comparison requires equivalent coverage and keeps deduplication scoped to an account', () => {
  const repeated = [
    ...comparison.transactions,
    { ...comparison.transactions[0] },
    transaction('refund', '2026-10-02', 'Household', 100, 'refund'),
    transaction('transfer', '2026-10-12', 'Household', 200, 'other'),
    transaction('late', '2026-08-21', 'Household', 200),
    ...Array.from({ length: 1_650 }, (_, index) => transaction(`transfer-${index}`, '2026-10-14', '', 1, 'other'))
  ];
  const independent = { ...comparison, accounts: [...comparison.accounts, { ...comparison.accounts[0], accountId: 'second-account' }], transactions: [...repeated, { ...repeated[0], accountId: 'second-account' }] };
  const result = compareFinanceSpending(independent);
  assert.equal(result.status, 'ready');
  const household = result.categories.find(category => category.name === 'Household');
  assert.equal(household.currentCents, 24_700);
  assert.equal(household.baselineCents, 8_300);
  assert.equal(household.previousCents, 8_300);
  assert.equal(household.charges.length, 3);
  assert.deepEqual(household.payees.map(payee => [payee.name, payee.currentCents, payee.baselineCents, payee.charges.length]),
    [['Example Supply Co', 24_700, 8_300, 6]]);
  const incomplete = compareFinanceSpending({ ...comparison, accounts: [{ accountId, coverage: [{ from: '2026-07-01', through: '2026-10-19' }] }] });
  assert.deepEqual(incomplete.periods.map(period => period.covered), [false, true, true, true]);
  assert.deepEqual(incomplete.categories, []);
  assert.equal(compareFinanceSpending({ ...independent, transactions: [...independent.transactions, { ...repeated[0], amountCents: 5 }] }).status, 'conflict');
  assert.equal(compareFinanceSpending({ ...independent, transactions: [...independent.transactions, { ...repeated[0], recurringPayee: 'Example corrected payee' }] }).status, 'conflict');
  const shortMonth = compareFinanceSpending({ month: '2026-03', through: '2026-03-31', accounts: [{ accountId, coverage: [{ from: '2025-12-01', through: '2026-03-31' }] }], transactions: [] });
  assert.deepEqual(shortMonth.periods.map(period => period.through), ['2026-03-28', '2026-02-28', '2026-01-28', '2025-12-28']);
});

test('normalized CSV preserves exact cents, escaped evidence and unclassified rows', () => {
  const header = 'transaction_id,date,account,amount,description,direction,category,kind';
  const csv = `\uFEFF${header}\r\nitem-10,2026-10-12,fictional-account,-53.04,"Fictional, ""quoted""\nrow",debit,Household,expense\r\nitem-11,2026-10-12,fictional-account,4.25,Adjustment,credit,Household,`;
  const records = parseFinanceCsv(csv, 'fictional-export-r3');
  assert.equal(records[0].amountCents, -5304);
  assert.equal(records[0].description, 'Fictional, "quoted"\nrow');
  assert.deepEqual(records[1].sourceReference, { export: 'fictional-export-r3', record: 2 });
  assert.equal(records[1].direction, 'credit');
  const result = compareFinanceSpending({ ...comparison, transactions: records });
  assert.equal(result.status, 'needs-classification');
  assert.equal(result.unclassifiedCount, 1);
  assert.equal(result.categories[0].currentCents, 5304);
  assert.throws(() => parseFinanceCsv(csv.replace('4.25', '4.251'), 'fictional-export-r3'), /two decimal places/);
  assert.throws(() => parseFinanceCsv(csv + '\n"', 'fictional-export-r3'), /Unterminated/);
});

test('Finance preview links evidence and compares independent scenarios at desktop and phone widths', async () => {
  const nativeUi = new URL(`../${process.env.COMMAND_CENTER_BUILT_UI ? 'dist' : 'src'}/native-ui/`, import.meta.url);
  const assets = new Map([
    ['/', ['text/html', '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fictional Finances</title><link rel="stylesheet" href="/finance-dashboard.css"><main></main></html>']],
    ['/finance-dashboard.mjs', ['text/javascript', await readFile(new URL('finance-dashboard.mjs', nativeUi))]],
    ['/finance-dashboard.css', ['text/css', await readFile(new URL('finance-dashboard.css', nativeUi))]]
  ]);
  for (const name of ['finance-cash-panel.mjs', 'finance-cash-chart.mjs', 'finance-cash-projection.mjs', 'finance-subscription-impact.mjs',
    'finance-csv.mjs', 'outlook-web-link.mjs']) {
    assets.set('/' + name, ['text/javascript', await readFile(new URL(name, nativeUi))]);
  }
  const server = createServer((request, response) => {
    const asset = assets.get(request.url);
    if (!asset) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Type': asset[0] }).end(asset[1]);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
    const page = await browser.newPage({ viewport: { width: 1100, height: 720 }, hasTouch: true });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async fixture => {
      const { mountFinanceDashboard } = await import('/finance-dashboard.mjs');
      window.sources = [];
      window.view = mountFinanceDashboard(document.querySelector('main'), fixture, {
        openSource: source => window.sources.push(source), onCancellationChange: selected => { window.cancellations = selected; },
        previewSpendingReduction: category => { window.previewCategory = category; }
      });
    }, report);
    const household = page.getByRole('button', { name: /^Household/ });
    assert.equal(await household.getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: /^Transport/ }).press('Enter');
    assert.equal(await household.getAttribute('aria-pressed'), 'false');
    await household.press('Enter');
    await page.getByRole('button', { name: 'Preview a spending cut for Household', exact: true }).press('Enter');
    assert.equal(await page.evaluate(() => window.previewCategory.name), 'Household');
    await page.getByRole('button', { name: 'Open source for Example Supply Co' }).press('Enter');
    assert.deepEqual(await page.evaluate(() => window.sources), ['fictional-charge-r2']);
    const payee = page.getByText('Example Supply Co · +$41.00', { exact: true });
    await payee.press('Enter');
    const history = page.locator('details').filter({ has: payee });
    await history.getByText('$124.00 this month · $83.00 three-month average', { exact: true }).waitFor();
    await history.getByText('One charge appears in each comparison period.', { exact: true }).waitFor();
    const breakdown = history.getByRole('table', { name: 'Charges and refunds in the compared periods' });
    await breakdown.getByRole('row', { name: '2026-10 1 $124.00 $0.00' }).waitFor();
    await breakdown.getByRole('row', { name: '2026-09 1 $83.00 $0.00' }).waitFor();
    await history.getByRole('listitem').filter({ hasText: '2026-09-14' }).getByRole('button', { name: 'Open source for Example Supply Co' }).press('Enter');
    assert.deepEqual(await page.evaluate(() => window.sources), ['fictional-charge-r2', 'fictional-household-09']);
    await payee.press('Enter');
    await page.getByRole('button', { name: /^Leisure/ }).press('Enter');
    const classes = page.getByText('Example Classes · +$10.00', { exact: true });
    await classes.press('Enter');
    await page.locator('details').filter({ has: classes }).getByRole('row', { name: '2026-10 2 $12.00 $2.00' }).waitFor();
    const firstCharge = page.getByText('Example Event · +$15.00', { exact: true });
    await firstCharge.press('Enter');
    const event = page.locator('details').filter({ has: firstCharge });
    await event.getByText('Charges appear only in the current comparison period.', { exact: true }).waitFor();
    await event.getByRole('row', { name: '2026-09 0 — $0.00' }).waitFor();
    const music = page.getByRole('checkbox', { name: /Example Music/ });
    await music.press('Space');
    assert.match(await page.getByRole('status').textContent(), /\$360\.00 estimated per year/);
    await page.getByRole('checkbox', { name: /Example Reading/ }).check();
    assert.match(await page.getByRole('status').textContent(), /\$504\.00 estimated per year/);
    await page.getByLabel('First avoidable charge for Example Reading').fill('2027-06-01');
    assert.deepEqual(await page.evaluate(() => window.cancellations.map(item => [item.date, item.monthEnd])), [['2026-11-30', true], ['2027-06-01', undefined]]);
    await page.getByLabel('First avoidable charge for Example Music').fill('2026-12-15');
    assert.deepEqual(await page.evaluate(() => window.cancellations.map(item => [item.date, item.monthEnd])), [['2026-12-15', undefined], ['2027-06-01', undefined]]);
    if (process.env.COMMAND_CENTER_FINANCE_DESKTOP_SCREENSHOT) await page.screenshot({ path: process.env.COMMAND_CENTER_FINANCE_DESKTOP_SCREENSHOT });
    await page.setViewportSize({ width: 320, height: 720 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    if (process.env.COMMAND_CENTER_FINANCE_PHONE_SCREENSHOT) await page.screenshot({ path: process.env.COMMAND_CENTER_FINANCE_PHONE_SCREENSHOT, fullPage: true });
    await page.evaluate(() => window.view.dispose());
    assert.equal(await page.getByRole('heading', { name: 'Finances' }).count(), 0);
    await page.evaluate(async spending => {
      const { mountFinanceDashboard } = await import('/finance-dashboard.mjs');
      window.view = mountFinanceDashboard(document.querySelector('main'), { spending, opportunities: [] }, {
        openSource: source => window.sources.push(source), onCancellationChange: () => {}
      });
    }, lastMonthSpending);
    await page.getByText('Days 1–20, compared with the same days last month.', { exact: true }).waitFor();
    await page.getByText(/Statement coverage is incomplete/).waitFor();
    await page.getByText('1 unclassified transaction is excluded from this comparison.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Household +$41.00', exact: true }).press('Enter');
    const partialPayee = page.getByText('Example Supply Co · +$41.00', { exact: true });
    await partialPayee.press('Enter');
    const partialHistory = page.locator('details').filter({ has: partialPayee });
    await partialHistory.getByText('$124.00 this month · $83.00 last month', { exact: true }).waitFor();
    assert.equal(await partialHistory.getByRole('row').count(), 3);
    await partialHistory.getByRole('listitem').filter({ hasText: '2026-09-14' }).getByRole('button', { name: 'Open source for Example Supply Co' }).press('Enter');
    assert.equal(await page.evaluate(() => window.sources.at(-1)), 'fictional-household-09');
    await page.evaluate(() => window.view.dispose());
    await page.setViewportSize({ width: 1100, height: 720 });

    await page.evaluate(async () => {
      const { mountFinanceCashPanel } = await import('/finance-cash-panel.mjs');
      window.chartCancellations = [];
      window.cashGoalTarget = 3000000;
      const cash = mountFinanceCashPanel(document, {
        signal: new AbortController().signal,
        readGoal: () => ({ name: 'Fictional renovation', savedCents: 10000, monthlyCents: 5000, targetCents: window.cashGoalTarget }),
        readCancellations: () => window.chartCancellations,
        draft: { start: '2026-12-01', available: '1000', monthly: '100',
          bills: [{ name: 'Fictional invoice', cost: '250', date: '2026-12-15' },
            { name: 'Fictional future commitment', cost: '500', date: '2031-12-02' }] }
      });
      window.refreshCashChart = cash.render;
      window.openSpendingReduction = cash.previewSpendingReduction;
      window.keepSpendingPreview = cash.keepSpendingPreview;
      window.readCashDraft = cash.readDraft;
      window.setCashCancellationCandidates = cash.setCancellationCandidates;
      document.querySelector('main').append(cash.panel);
    });
    const goalProgress = page.getByRole('progressbar', { name: 'Saved toward Fictional renovation' });
    await goalProgress.waitFor();
    assert.equal(await goalProgress.getAttribute('aria-valuetext'), '$100.00 of $30,000.00 saved');
    await page.getByText('Still $26,900.00 short after five years at the expected amounts.', { exact: true }).waitFor();
    await page.getByText('Commitments after 2031-12-01 are outside this forecast.', { exact: true }).waitFor();
    await page.getByText('Fictional future commitment · 2031-12-02', { exact: true }).waitFor();
    const forecast = page.getByRole('region', { name: 'Cash and savings forecast chart' });
    const date = forecast.getByRole('slider', { name: 'Inspect projection date' });
    const plot = forecast.locator('canvas');
    const positionForFirstYear = async daysFromStart => {
      const bounds = await plot.boundingBox();
      assert.ok(bounds);
      return { x: bounds.width * (8 + 664 * daysFromStart / 365) / 680, y: bounds.height / 2 };
    };
    await forecast.getByText('2026-12-01 · Available cash $1,000.00 · Saved toward goal $100.00', { exact: true }).waitFor();
    const legend = forecast.locator('.cc-finance-chart-legend span');
    assert.deepEqual(await legend.evaluateAll(items => items.map(item => {
      const marker = getComputedStyle(item, '::before');
      return [item.textContent, marker.borderRadius, marker.clipPath];
    })), [
      ['Available cash', '50%', 'none'],
      ['Saved toward goal', '0px', 'polygon(50% 0px, 100% 50%, 50% 100%, 0px 50%)']
    ]);
    await plot.click({ position: await positionForFirstYear(14) });
    assert.equal(await date.getAttribute('aria-valuetext'), '2026-12-15');
    await forecast.getByText('Fictional invoice · -$250.00', { exact: true }).waitFor();
    await date.press('Home');
    await date.press('ArrowRight');
    await forecast.getByText('2026-12-15 · Available cash $750.00 · Saved toward goal $100.00', { exact: true }).waitFor();
    await date.press('End');
    await forecast.getByText('2027-12-01 · Available cash $1,350.00 · Saved toward goal $700.00', { exact: true }).waitFor();
    assert.equal(await date.getAttribute('aria-valuetext'), '2027-12-01');
    await page.getByText('First-year cash and savings timeline', { exact: true }).press('Enter');
    await page.getByRole('row', { name: '2027-12-01 $1,350.00 $700.00' }).waitFor();
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('150');
    await page.getByLabel('Later purchase date', { exact: true }).fill('2026-12-20');
    const comparison = forecast.getByLabel('Compare with', { exact: true });
    await comparison.selectOption('buy-later');
    await page.setViewportSize({ width: 320, height: 720 });
    await plot.tap({ position: await positionForFirstYear(19) });
    assert.equal(await date.getAttribute('aria-valuetext'), '2026-12-20');
    await forecast.getByText('Optional purchase · -$150.00', { exact: true }).waitFor();
    await date.press('Home');
    await date.press('ArrowRight');
    await date.press('ArrowRight');
    await forecast.getByText('2026-12-20 · Expected plan · Available cash $750.00 · Saved toward goal $100.00', { exact: true }).waitFor();
    await forecast.getByText('Buy later · Available cash $600.00 · Saved toward goal $100.00', { exact: true }).waitFor();
    await forecast.getByText('No projected cash movements on this date.', { exact: true }).waitFor();
    await forecast.getByText('Optional purchase · -$150.00', { exact: true }).waitFor();
    await forecast.getByLabel('Forecast period', { exact: true }).selectOption('horizon');
    assert.equal(await date.getAttribute('aria-valuetext'), '2026-12-20');
    await date.press('End');
    assert.equal(await date.getAttribute('aria-valuetext'), '2031-12-01');
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('');
    assert.equal(await comparison.isVisible(), false);
    assert.equal(await date.getAttribute('aria-valuetext'), '2031-12-01');
    await page.evaluate(() => {
      window.chartCancellations = [{ id: 'fictional-streaming', name: 'Fictional Streaming', date: '2026-12-20', cents: 3000 }];
      window.refreshCashChart();
    });
    await comparison.selectOption('cancel:fictional-streaming');
    await date.press('Home');
    await date.press('ArrowRight');
    await date.press('ArrowRight');
    await forecast.getByText('2026-12-20 · Expected plan · Available cash $750.00 · Saved toward goal $100.00', { exact: true }).waitFor();
    await forecast.getByText('Cancel Fictional Streaming · Available cash $750.00 · Saved toward goal $130.00', { exact: true }).waitFor();
    const combined = page.getByRole('region', { name: 'Buy later and cancel selected subscriptions', exact: true });
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('150');
    await combined.waitFor();
    await page.getByRole('region', { name: 'Buy now and cancel selected subscriptions', exact: true }).waitFor();
    await comparison.selectOption('buy-later-with-cancellations');
    await forecast.getByText('2026-12-20 · Expected plan · Available cash $750.00 · Saved toward goal $100.00', { exact: true }).waitFor();
    await forecast.getByText('Buy later and cancel selected subscriptions · Available cash $600.00 · Saved toward goal $130.00', { exact: true }).waitFor();
    await forecast.getByText('Avoided charge · Fictional Streaming · +$30.00', { exact: true }).waitFor();
    await forecast.getByText('Contribution to savings goal · -$30.00', { exact: true }).waitFor();
    await page.evaluate(() => {
      window.chartCancellations.push({ id: 'unknown', name: 'Fictional Undated', date: '', cents: 500 });
      window.refreshCashChart();
    });
    assert.equal(await combined.count(), 0);
    assert.equal(await comparison.inputValue(), '');
    await page.getByRole('region', { name: 'Buy later', exact: true }).waitFor();
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('');
    await page.evaluate(() => {
      window.cashGoalTarget = 30000;
      window.chartCancellations = [];
      window.setCashCancellationCandidates([
        { id: 'annual', name: 'Fictional Annual', date: '2027-05-01', cents: 14400, annual: true },
        { id: 'monthly', name: 'Fictional Streaming', date: '2026-12-20', cents: 3000 },
        { id: 'undated', name: 'Fictional Unknown', date: '', cents: 500 },
        { id: 'processor', name: 'Fictional Processor', date: '', cents: 1200, blocked: 'Check which service was charged.' },
        { id: 'after-horizon', name: 'Fictional Far Future', date: '2031-12-02', cents: 600 }
      ]);
    });
    await page.getByText('$100.00 saved of $300.00 · $200.00 to go', { exact: true }).waitFor();
    await page.getByText('Estimated wait from the projection start · 4 months', { exact: true }).waitFor();
    const unchangedDraft = await page.evaluate(() => window.readCashDraft());
    await page.evaluate(() => window.openSpendingReduction(window.previewCategory));
    const reduction = page.getByLabel('Monthly spending reduction (AUD)', { exact: true });
    assert.ok(await reduction.evaluate(field => field === field.ownerDocument.activeElement && field.value === ''));
    await reduction.fill('50');
    const reducedPlan = page.getByRole('region', { name: 'Reduce Household spending', exact: true });
    await reducedPlan.getByText('59 days sooner than the expected plan', { exact: true }).waitFor();
    await page.getByRole('region', { name: 'Expected plan', exact: true }).getByText('Goal funding · 2027-04-01', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.readCashDraft()), unchangedDraft);
    await comparison.selectOption('reduce-spending');
    await date.press('Home');
    await date.press('ArrowRight');
    await date.press('ArrowRight');
    await forecast.getByText('Reduced spending · Household · +$50.00', { exact: true }).waitFor();
    await page.evaluate(() => window.keepSpendingPreview([]));
    assert.equal(await reduction.isVisible(), false);
    assert.equal(await reducedPlan.count(), 0);
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('900');
    await page.getByRole('region', { name: 'Buy now', exact: true })
      .getByText('30 days later than the expected plan', { exact: true }).waitFor();
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('30000');
    await page.getByRole('region', { name: 'Buy now', exact: true })
      .getByText('Pushes funding beyond the five-year projection.', { exact: true }).waitFor();
    await page.getByLabel('Optional purchase (AUD)', { exact: true }).fill('');
    await page.getByText('Subscription impact on your savings goal', { exact: true }).press('Enter');
    const impact = page.getByRole('table', { name: 'Expected funding date 2027-04-01' });
    await impact.getByRole('row', { name: 'Fictional Streaming 2026-12-20 $360.00 2027-03-01 31 days sooner', exact: true }).waitFor();
    await impact.getByRole('row', { name: 'Fictional Annual 2027-05-01 $144.00 2027-04-01 Same date', exact: true }).waitFor();
    await impact.getByRole('row', { name: /Fictional Unknown.*Enter a first avoidable charge/ }).waitFor();
    await impact.getByRole('row', { name: /Fictional Processor.*Check the source charges/ }).waitFor();
    await impact.getByRole('row', { name: /Fictional Far Future.*beyond the five-year forecast/ }).waitFor();
    assert.deepEqual(await impact.getByRole('rowheader').allTextContents(), [
      'Fictional Streaming', 'Fictional Annual', 'Fictional Far Future', 'Fictional Unknown', 'Fictional Processor'
    ]);
    assert.equal(await comparison.isVisible(), false);
    const impactBounds = await impact.boundingBox();
    assert.ok(impactBounds.x >= 0 && impactBounds.x + impactBounds.width <= 320);
    await page.evaluate(() => {
      window.cashGoalTarget = 10000;
      window.refreshCashChart();
    });
    await page.getByText('Goal already funded.', { exact: true }).waitFor();
    assert.equal(await goalProgress.getAttribute('value'), '10000');
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const bounds = await forecast.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320, `Forecast must fit at 320px in ${colorScheme} mode`);
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
