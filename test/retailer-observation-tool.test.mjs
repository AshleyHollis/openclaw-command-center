import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { retailerObservationToolFactory } from '../src/open-loops/retailer-observation-tool.mjs';
import { registerRetailerCapture, retailerObservationToolName } from '../src/open-loops/retailer-capture.mjs';
import { compareWatchedProduct, parseSavingsComparisons, savingsReviewTiming } from '../src/native-ui/savings-comparison.mjs';

const pack = { productId: 'fictional-blue-soda', unit: 'ml', size: 250, count: 4 };
const market = { area: 'Fictional North', store: 'Fictional Market', channel: 'delivery' };
const listingUrl = 'https://grocer.example.test/products/fictional-blue-soda';
const offer = { ...pack, market, listingUrl, provider: 'Fictional Grocer', checkedOn: '2026-10-24',
  expiresOn: '2026-10-25', cents: 800, available: true };
const product = { ...pack, market, name: 'Fictional soda', quantity: 2, usual: { ...offer, expiresOn: '2026-11-01' },
  offers: [offer, { ...offer, market: { ...market, store: 'Fictional South branch' }, cents: 400 }] };
const baseline = { schemaVersion: 1, products: [product],
  review: { lastOn: '2026-10-18', everyDays: 14 }, policies: [{ name: 'Fictional home cover', renewalOn: '2026-11-01',
    current: { provider: 'Fictional Mutual', premiumCents: 98000 }, quotes: [] }] };
const observation = { ...pack, ...market, listingUrl, observedAt: '2026-10-24T15:00:00.000Z', evidence: 'fictional-observation',
  evidenceSha256: '1'.repeat(64), expiresOn: '2026-10-29', available: true, cents: 650, deliveryFeeCents: 700,
  multibuy: { packCount: 2, totalCents: 1000, maxBundles: 1 } };
const digest = text => createHash('sha256').update(text).digest('hex');
const clock = () => new Date('2026-10-24T17:00:00.000Z');
const tool = retailerObservationToolFactory({ now: clock })();
const input = (observed = observation, parent = baseline) => {
  const watchedText = JSON.stringify(parent, null, 2);
  return { observation: observed, watchedText, watchedSha256: digest(watchedText), timeZone: 'Australia/Brisbane' };
};
const run = async request => (await tool.execute('fixture-call', request)).details;

test('prepares deterministic bytes for the exact store, pack and parent comparison', async () => {
  const request = input();
  const result = await run(request);
  assert.deepEqual(await run(request), result);
  assert.equal(result.outcome, 'candidate');
  assert.equal(result.checkedOn, '2026-10-25');
  assert.equal(result.sha256, digest(result.candidateText));
  assert.ok(result.filename.endsWith(`.${request.watchedSha256}.savings-refresh.json`));
  const candidate = JSON.parse(result.candidateText);
  assert.deepEqual(candidate.refresh, { replacesSha256: request.watchedSha256, observedOn: '2026-10-25' });
  assert.deepEqual(candidate.policies, baseline.policies);
  assert.deepEqual(candidate.review, baseline.review);
  assert.deepEqual(candidate.products[0].usual, product.usual);
  assert.deepEqual(candidate.products[0].offers[1], product.offers[1]);
  assert.equal(candidate.products[0].offers[0].evidenceSha256, observation.evidenceSha256);
  const [deal] = compareWatchedProduct(parseSavingsComparisons(result.candidateText).products[0], result.checkedOn);
  assert.deepEqual([deal.savingCents, deal.deliveryFeeCents, deal.eligiblePacks], [600, 700, 2]);
  assert.equal((await run(input(observation, candidate))).outcome, 'observation-already-recorded');
  const late = { ...observation, observedAt: '2026-10-24T14:05:00.000Z', evidenceSha256: '6'.repeat(64) };
  assert.equal((await run(input(late, candidate))).outcome, 'observation-older-than-watch');
});

test('keeps checked listings with unavailable stock or missing prices out of savings', async () => {
  for (const overrides of [{ cents: null, multibuy: null }, { available: false }]) {
    const checked = { ...observation, ...overrides };
    const result = await run(input(checked));
    assert.equal(result.outcome, 'candidate');
    assert.equal(result.sha256, digest(result.candidateText));
    const candidate = JSON.parse(result.candidateText);
    const recorded = candidate.products[0].offers[0];
    assert.equal(recorded.evidenceSha256, checked.evidenceSha256);
    assert.equal(recorded.available, checked.available);
    assert.equal(recorded.cents, checked.cents);
    const comparison = parseSavingsComparisons(result.candidateText);
    const [offer] = compareWatchedProduct(comparison.products[0], result.checkedOn);
    assert.equal(offer.savingCents, null);
    assert.equal(offer.totalCents, null);
    assert.ok(!savingsReviewTiming(comparison, result.checkedOn).timely.some(item => item.target.kind === 'product'));
    assert.equal((await run(input(checked, candidate))).outcome, 'observation-already-recorded');
  }
});

test('withholds candidates for moved, ambiguous, stale and unverified observations', async () => {
  for (const overrides of [{ store: 'Fictional South branch' }, { count: 1 }, { channel: 'pickup' },
    { listingUrl: 'https://grocer.example.test/products/something-else' }]) {
    assert.equal((await run(input({ ...observation, ...overrides }))).outcome, 'watch-scope-unverified');
  }
  const ambiguous = { ...baseline, products: [{ ...product, offers: [offer, offer] }] };
  assert.equal((await run(input(observation, ambiguous))).outcome, 'watch-scope-unverified');
  for (const observedAt of ['2026-10-24T13:59:59.000Z', '2026-10-24T17:00:01.000Z']) {
    assert.equal((await run(input({ ...observation, observedAt }))).outcome, 'observation-outside-current-day');
  }
  assert.equal((await run(input({ ...observation, expiresOn: '2026-10-24' }))).outcome, 'observation-expired');
  const unverified = await run(input({ ...observation, available: null }));
  assert.equal(unverified.outcome, 'price-or-stock-unverified');
  assert.equal(unverified.candidateText, undefined);
  await assert.rejects(run({ ...input(), watchedSha256: '0'.repeat(64) }), { code: 'conflict' });
  await assert.rejects(run(input({ ...observation, cents: -1 })), { code: 'invalid-request' });
});

test('binds scheduled preparation to the current native Edge window capture', async () => {
  const hooks = new Map();
  let now = new Date('2026-10-24T17:00:00.000Z');
  let approved = true;
  const nodeId = 'fictional-edge-node';
  const watchedSha256 = input().watchedSha256;
  const approvedSource = { agent: 'fictional', vault: 'fictional-vault', recordId: 'fictional-original', sha256: watchedSha256 };
  const approvedListing = { ...pack, ...market, listingUrl };
  const approvedCollection = { ...approvedListing, nodeId, source: approvedSource, timeZone: input().timeZone, localTime: '08:15' };
  const capture = registerRetailerCapture({ on: (name, hook) => hooks.set(name, hook) }, {
    now: () => now,
    isManaged: jobId => jobId === 'daily-retailer',
    async authorize(scope) {
      if (!approved || scope.jobId !== 'daily-retailer' || scope.agentId !== 'fictional' ||
          (scope.nodeId !== undefined && (scope.nodeId !== nodeId || scope.watchedSha256 !== watchedSha256))) {
        throw Object.assign(new Error('Fictional schedule approval is unavailable.'), { code: 'unauthenticated' });
      }
      return approvedCollection;
    }
  });
  const context = { sessionKey: 'agent:fictional:cron:daily-retailer:run:fictional-occurrence', sessionId: 'fictional-occurrence',
    assertInvocationCurrent() {} };
  let invocation = 0;
  const invoke = async (input, contextForTool = context, runId = 'native-run') => {
    const toolCallId = 'fixture-retailer-tool-' + ++invocation;
    hooks.get('before_tool_call')({ toolName: retailerObservationToolName, toolCallId, runId, params: input }, { ...contextForTool, trigger: 'cron' });
    const tool = retailerObservationToolFactory({ now: () => now, capture })(contextForTool);
    return (await tool.execute(toolCallId, input)).details;
  };
  assert.deepEqual(await invoke({ action: 'collection-scope' }), { outcome: 'collection-ready', source: approvedSource,
    listing: approvedListing, nodeId, timeZone: input().timeZone });
  await assert.rejects(invoke({ action: 'collection-scope', nodeId: 'forged-fixture-node' }), { code: 'invalid-request' });
  await assert.rejects(invoke({ action: 'collection-scope' }, { ...context, sessionKey: 'agent:fictional:cron:copied-job:run:fictional-occurrence' }),
    { code: 'unauthenticated' });
  await assert.rejects(retailerObservationToolFactory({ capture })(context).execute('unadmitted-scope', { action: 'collection-scope' }),
    { code: 'unauthenticated' });
  assert.equal((await invoke(input())).outcome, 'capture-unavailable');
  await assert.rejects(invoke({ action: 'begin-capture', nodeId, watchedSha256 }, {
    ...context, sessionKey: 'agent:fictional:cron:copied-job:run:fictional-occurrence'
  }), { code: 'unauthenticated' });
  await assert.rejects(invoke({ action: 'begin-capture', nodeId, watchedSha256 }, {
    ...context, sessionId: 'another-occurrence'
  }), { code: 'unauthenticated' });
  const earlyComputer = await hooks.get('before_tool_call')({ toolName: 'computer', toolCallId: 'fictional-premature',
    runId: 'native-run', params: { action: 'list_windows', target: 'node', node: nodeId } }, { ...context, trigger: 'cron' });
  assert.equal(earlyComputer?.block, true);
  assert.equal((await invoke({ action: 'begin-capture', nodeId, watchedSha256 })).outcome, 'capture-ready');
  await assert.rejects(invoke({ action: 'begin-capture', nodeId: 'another-node', watchedSha256 }), { code: 'unauthenticated' });

  const observedContext = { ...context, trigger: 'cron' };
  let call = 0;
  const computer = async (action, result, { node = nodeId, windowRef, trigger = 'cron', runId = 'native-run' } = {}) => {
    const event = { toolName: 'computer', params: { action, target: 'node', node, windowRef }, runId,
      toolCallId: 'native-call-' + ++call };
    const policy = await hooks.get('before_tool_call')(event, { ...observedContext, trigger });
    if (policy?.block) return policy;
    hooks.get('after_tool_call')({ ...event, result: { details: { action, node, result } } }, observedContext);
  };
  const windows = { ok: true, details: { windows: [
    { appName: 'Microsoft-edge', windowRef: 'fictional-edge' },
    { appName: 'Fictional browser', windowRef: 'fictional-other-window' }
  ] } };
  const frame = { ok: true, observation: { kind: 'window', observationId: 'fictional-frame', base64: '[image]' } };
  assert.equal((await computer('list_windows', windows, { trigger: 'user' }))?.block, true);
  assert.equal((await computer('get_window_state', frame, { windowRef: 'fictional-edge' }))?.block, true);
  assert.equal((await invoke({ action: 'capture-status' })).outcome, 'capture-unavailable');
  assert.equal(await computer('list_windows', windows), undefined);
  assert.equal((await computer('get_window_state', frame, { windowRef: 'fictional-other-window' }))?.block, true);
  assert.equal((await invoke({ action: 'capture-status' })).outcome, 'capture-unavailable');
  assert.equal((await computer('get_window_state', frame, { node: 'another-node', windowRef: 'fictional-edge' }))?.block, true);
  assert.equal((await invoke({ action: 'capture-status' })).outcome, 'capture-unavailable');
  assert.equal(await computer('get_window_state', frame, { windowRef: 'fictional-edge' }), undefined);
  const { outcome, ...receipt } = await invoke({ action: 'capture-status' });
  assert.equal(outcome, 'capture-observed');
  assert.equal(receipt.observationId, 'fictional-frame');
  assert.equal(receipt.nodeId, nodeId);
  assert.equal(receipt.collection, undefined, 'Capture status excludes the private approval object.');
  const request = { ...input({ ...observation, observedAt: receipt.observedAt }), captureRef: receipt.captureRef };
  await assert.rejects(invoke({ ...request, captureRef: undefined }), { code: 'conflict' });
  await assert.rejects(invoke({ ...request, captureRef: 'a'.repeat(64) }), { code: 'conflict' });
  await assert.rejects(invoke({ ...request, observation }), { code: 'conflict' });
  await assert.rejects(invoke({ ...request, timeZone: 'UTC' }), { code: 'conflict' });
  await assert.rejects(invoke({ ...request, observation: { ...request.observation, store: 'Fictional South branch' } }), { code: 'conflict' });
  const prepared = await invoke(request);
  assert.equal(prepared.outcome, 'candidate');
  assert.deepEqual(await invoke(request), prepared);
  assert.deepEqual(JSON.parse(prepared.candidateText).products[0].offers[0].capture, receipt);
  approved = false;
  await assert.rejects(invoke(request), { code: 'unauthenticated' });
  await assert.rejects(invoke({ action: 'collection-scope' }), { code: 'unauthenticated' });
  assert.equal((await computer('get_window_state', frame, { windowRef: 'fictional-edge' }))?.block, true);
  approved = true;

  assert.equal((await invoke({ action: 'capture-status' }, { ...context, sessionId: 'different-occurrence' })).outcome, 'capture-unavailable');
  assert.equal((await invoke({ action: 'capture-status' }, context, 'different-run')).outcome, 'capture-unavailable');
  await assert.rejects(invoke({ action: 'capture-status' }, { ...context, assertInvocationCurrent() { throw new Error('revoked'); } }),
    { code: 'unauthenticated' });
  await assert.rejects(retailerObservationToolFactory({ capture })(context).execute('unadmitted', { action: 'capture-status' }),
    { code: 'unauthenticated' });
  assert.equal((await computer('browser_navigate', { ok: true }, { windowRef: 'fictional-edge' }))?.block, true);
  assert.equal((await invoke(request)).outcome, 'capture-unavailable');
  now = new Date(now.getTime() + 11 * 60_000);
  assert.equal((await invoke({ action: 'capture-status' })).outcome, 'capture-unavailable');
});
