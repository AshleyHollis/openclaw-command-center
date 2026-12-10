
import assert from 'node:assert/strict';
import { waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { controlUiPluginUrl } from '../../src/acceptance-readiness.mjs';
import { runtimeCapability } from '../../src/runtime-capability.mjs';
import { requestAuthenticatedGateway } from './real-host-runtime.mjs';

export const fictionalReviewSummary = 'The fictional garden plan and budget are ready for review.';
export const fictionalReviewProof = 'Fictional planting and budget checks';

export async function exerciseInstalledResultReview({ world, page, cardUrl, cardId, earlyExit, restart, capturedResolution, signal }) {
  const scope = { tenant: 'fictional-plan', boardId: 'default', cardId };
  const rpc = async (method, params = scope, scopes = ['operator.read']) => {
    const value = await requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method, params, scopes, signal });
    return value?.result ?? value;
  };
  const requests = () => rpc('workboard.resultReviews.list');
  const open = url => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const dashboard = controlUiPluginUrl({ gatewayUrl: world.gateway.url, pluginId: 'command-center', routeId: 'attention',
    fragmentParameter: runtimeCapability.authentication.urlFragmentParameter, credential: world.gatewayCredential });
  const drawer = page.locator('#workboard-card-detail-drawer');
  const cardDestination = new URL(cardUrl);
  const dashboardDestination = new URL(dashboard);
  assert.equal(cardDestination.origin, dashboardDestination.origin);
  assert.equal(cardDestination.searchParams.get('p.cardId'), cardId);
  cardDestination.hash = dashboardDestination.hash;
  await open(cardDestination.href);
  // Tracking left the card at todo. Start its default agent explicitly in Workboard.
  await drawer.getByRole('button', { name: 'Run default agent', exact: true }).click({ timeout: 30_000 });
  let pending;
  await waitForConsecutiveReadiness(async () => {
    const list = (await requests()).requests;
    assert.ok(list.length <= 1, 'Only one review can own the tracked card.');
    pending = list[0];
    return pending?.status === 'pending';
  }, earlyExit, { required: 1, deadlineMs: 90_000, delayMs: 500, signal });
  assert.equal(pending.cardId, cardId);
  assert.ok(pending.sessionKey && pending.runId);
  assert.equal(pending.result.summary, fictionalReviewSummary);
  assert.equal(pending.result.proof[0]?.label, fictionalReviewProof);

  const lookup = { ...scope, requestId: pending.id };
  await assert.rejects(rpc('workboard.resultReviews.get', { ...lookup, tenant: 'fictional-other-tenant' }), /scope changed/i);
  await open(dashboard);
  const plugin = page.locator('openclaw-plugin-page');
  const attention = plugin.getByRole('region', { name: 'Focus', exact: true })
    .getByRole('button', { name: 'Review requested result', exact: true });
  await attention.waitFor({ timeout: 30_000 });
  assert.equal(await attention.count(), 1);
  await attention.click({ timeout: 10_000 });
  const review = drawer.getByRole('region', { name: 'Completed result review', exact: true });
  await review.getByText(fictionalReviewSummary, { exact: true }).waitFor({ timeout: 30_000 });
  assert.equal(new URL(page.url()).searchParams.get('p.cardId'), cardId);
  const markReviewed = review.getByRole('button', { name: 'Mark result reviewed', exact: true });
  await markReviewed.click({ timeout: 15_000 });
  await markReviewed.waitFor({ state: 'hidden', timeout: 30_000 });
  const { request: reviewed } = await rpc('workboard.resultReviews.get', lookup);
  assert.equal(reviewed.status, 'reviewed');
  assert.deepEqual(reviewed.result, pending.result);
  const resolution = capturedResolution();
  assert.deepEqual(resolution, { ...lookup, decision: 'reviewed', expectedRevision: pending.revision, expectedUpdatedAt: resolution?.expectedUpdatedAt });
  assert.ok(Number.isSafeInteger(resolution.expectedUpdatedAt));

  await restart();
  const recovered = await rpc('workboard.resultReviews.get', lookup);
  assert.deepEqual(recovered.request, reviewed);
  const replay = await rpc('workboard.resultReviews.resolve', resolution, ['operator.read', 'operator.write']);
  assert.deepEqual(replay.request, reviewed);
  assert.equal(replay.card.id, cardId);
  assert.equal(replay.card.status, 'done');
  await open(dashboard);
  await plugin.getByText(/1 tracked plans\. Coverage:/u).waitFor({ timeout: 30_000 });
  assert.equal(await attention.count(), 0);
  return { nativeStartExplicit: true, exactAttentionReview: true, wrongScopeRefused: true, terminalReceiptAfterRestart: true };
}
