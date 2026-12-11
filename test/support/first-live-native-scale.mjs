import { openTopicDetails } from './native-topic-workspace.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildControlUiSessionPath, parseControlUiSessionPath } from 'openclaw/plugin-sdk/session-discussion';
import { RELEASE_FIXTURE_COUNTS, RELEASE_MEASUREMENTS } from '../../src/performance-baseline.mjs';
import { fetchJsonWithDeadline, waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { requestAuthenticatedGateway, readAuthenticatedHistory, createGatewayDeviceIdentity } from './real-host-runtime.mjs';
import { assertNativeScaleSourcesUnchanged, readNativeLegacyBootstrap } from './first-live-native-bootstrap.mjs';

// The shared journey owns launch, authentication, assets and all six finalizers.
// Import lazily so the ordinary/keyboard entrypoints do not form an eager cycle.
export async function exerciseNativeScaleJourney({ descriptor, buildReceipt, signal, onFinalization, onScaleProgress, scaleSetupDeadlineMs }) {
  const { exerciseNativeJourney } = await import('./first-live-native-journey.mjs');
  return exerciseNativeJourney({ descriptor, buildReceipt, signal, onFinalization, onScaleProgress, scaleSetupDeadlineMs, scale: true });
}

function request(world, signal, method, params = {}, scopes = ['operator.read'], responseTimeoutMs) {
  return requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential,
    method: `command-center.v1.${method}`, params: { schemaVersion: 1, ...params }, scopes, signal, responseTimeoutMs }).then(value => value?.result ?? value);
}

async function action(world, signal, input) {
  const response = await fetchJsonWithDeadline(`${world.gateway.url}/plugins/command-center/api/topic/actions`, {
    method: 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${world.gatewayCredential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ schemaVersion: 1, ...input })
  }, { label: 'native scale authenticated Conversation owner', timeoutMs: 30_000 });
  assert.equal(response.response.ok, true);
  assert.equal(response.parseError, undefined);
  assert.equal(response.body.logicalOperationId, input.logicalOperationId);
  assert.equal(response.body.result.topicId, input.topicId);
  return response.body;
}

export async function prepareNativeScaleConversations({ world, signal, fixture }) {
  const deviceIdentity = createGatewayDeviceIdentity();
  const bootstrap = await fetchJsonWithDeadline(`${world.gateway.url}/__openclaw__/control-ui-config.json`, {
    headers: { authorization: `Bearer ${world.gatewayCredential}` }, signal
  }, { label: 'native scale authenticated build identity', timeoutMs: 10_000 });
  assert.equal(bootstrap.response.ok, true);
  assert.equal(bootstrap.parseError, undefined);
  const controlUiBuildId = bootstrap.body.serverBuildId;
  assert.ok(typeof controlUiBuildId === 'string' && controlUiBuildId.trim());
  const references = new Set([fixture.sessionReferenceId]);
  const { topic } = await request(world, signal, 'topics.get', { topicId: fixture.topicId });
  assert.equal(topic.topicId, fixture.topicId);
  assert.equal(topic.usable, true);
  for (let index = 1; index < 100; index += 1) {
    signal.throwIfAborted();
    const logicalOperationId = randomUUID();
    // Native creation requires a live authenticated connection, not a synthetic
    // HTTP identity. Use the existing Gateway command and its domain owner.
    const response = await requestAuthenticatedGateway({ gatewayUrl: world.gateway.url,
      credential: world.gatewayCredential, method: 'command-center.v1.sessions.create',
      params: { schemaVersion: 1, topicId: fixture.topicId, expectedRevision: topic.revision,
        logicalOperationId, label: `Fictional Native Scale ${String(index).padStart(3, '0')}` },
      scopes: ['operator.read', 'operator.write'], signal, deviceIdentity, controlUiBuildId });
    const created = response?.result ?? response;
    assert.equal(created.status, 'applied', `Conversation corpus preparation step ${index}: ${JSON.stringify(created)}`);
    assert.equal(created.logicalOperationId, logicalOperationId);
    const reference = created.value.sourceReference;
    assert.equal(reference.topicId, fixture.topicId);
    assert.equal(typeof reference.referenceId, 'string');
    assert.equal(references.has(reference.referenceId), false);
    references.add(reference.referenceId);
    const acknowledged = await action(world, signal, { action: 'conversations.creation.acknowledge',
      topicId: fixture.topicId, logicalOperationId, referenceId: reference.referenceId });
    assert.equal(acknowledged.status, 'acknowledged');
    assert.equal(acknowledged.result.referenceId, reference.referenceId);
  }
  const catalog = await request(world, signal, 'sessions.browse', { topicId: fixture.topicId, includeClosed: false });
  assert.equal(catalog.topicId, fixture.topicId);
  assert.equal(catalog.conversations.length, 100);
  assert.deepEqual(new Set(catalog.conversations.map(row => row.referenceId)), references);
}

export function rememberNativeScaleNotePage(pages, input, value) {
  if (!(pages instanceof Map) || !Number.isSafeInteger(input?.offset) || input.offset < 0) return false;
  pages.set(input.offset, { input, value });
  return true;
}

export async function openNativeSessionRoster(page) {
  // The native route is stable even when the account has no pinned Sessions
  // link or multi-identity menu. The independent page transition below is
  // measured through the actual native pagination controls.
  const destination = new URL('/sessions', page.url());
  await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  await page.waitForURL(url => url.pathname.endsWith('/sessions'), { timeout: 10_000 });
  const roster = page.locator('openclaw-sessions-page');
  await roster.waitFor({ timeout: 10_000 });
  return roster;
}

export async function exerciseNativeScaleStates({ page, world, host, signal, fixture, bootstrap,
  conversationLabel, messageText, startupReadinessMs, topicsStarted, observed, measure = true, onProgress = () => {} }) {
  const now = measure ? () => performance.now() : () => 0;
  const observations = { startupReadinessMs };
  // These waits surround the measured actions; they do not replace their
  // elapsed observations. Keep enough bounded headroom to record a slow first
  // exact observation so the immutable baseline and later budget can judge it.
  const ready = (probe) => waitForConsecutiveReadiness(probe, host.earlyExit, { deadlineMs: 120_000, delayMs: 100, signal });
  const nativePage = page.locator('openclaw-plugin-page');
  onProgress('topics-ready');
  await ready(async () => !!observed().topics?.activeGroups?.project?.some(topic => topic.topicId === fixture.topicId && topic.usable));
  await nativePage.getByRole('button', { name: `View Notes for ${fixture.name}`, exact: true }).waitFor();
  observations.topicsLoadMs = now() - topicsStarted;
  onProgress('cold-end');
  const authoritativeTopics = await request(world, signal, 'topics.list');
  assert.deepEqual(observed().topics.activeGroups, authoritativeTopics.activeGroups);

  onProgress('topic-open');
  let started = now();
  await nativePage.getByRole('button', { name: `View Notes for ${fixture.name}`, exact: true }).click();
  await nativePage.getByRole('heading', { name: fixture.name, exact: true }).waitFor();
  await ready(async () => observed().notePages?.get(0)?.value?.total === 5_000);
  onProgress('topic-catalog-observed');
  await nativePage.getByRole('button', { name: `Read ${fixture.notePath}`, exact: true }).waitFor();
  onProgress('topic-catalog-rendered');
  observations.topicOpenMs = now() - started;
  onProgress('large-note-read');
  started = now();
  const content = nativePage.getByRole('region', { name: 'Note content', exact: true });
  await content.waitFor({ state: 'attached' });
  await nativePage.getByRole('button', { name: `Read ${fixture.notePath}`, exact: true }).click();
  onProgress('large-note-clicked');
  let renderedNote;
  await ready(async () => {
    renderedNote = await content.evaluate(node => {
      const root = node.getRootNode();
      return {
        textLength: node.textContent?.length,
        draftCount: root.querySelectorAll('textarea:not([readonly])').length,
        viewerCount: root.querySelectorAll('textarea[data-large-note-viewer][readonly]').length,
        viewerLength: node.querySelector('textarea[data-large-note-viewer][readonly]')?.value.length ?? 0,
        footer: root.querySelector('.reader-footer')?.textContent ?? null,
      };
    });
    return renderedNote.viewerLength === RELEASE_FIXTURE_COUNTS.largeNoteBytes;
  });
  onProgress('large-note-rendered');
  observations.largeNoteReadMs = now() - started;
  assert.deepEqual(renderedNote, {
    textLength: 0,
    draftCount: 0,
    viewerCount: 1,
    viewerLength: RELEASE_FIXTURE_COUNTS.largeNoteBytes,
    footer: 'Read-only · Edit Notes in your external Note application.',
  });

  const expectedNotePaths = [bootstrap.notePath, ...bootstrap.scaleNotes.map(note => note.path)];
  const assertNotePage = (catalog, offset) => {
    assert.equal(catalog.offset, offset);
    assert.equal(catalog.total, 5_000);
    assert.equal(catalog.notes.length, 50);
    const paths = catalog.notes.map(note => {
      assert.equal(note.sourceReference.topicId, fixture.topicId);
      assert.equal(typeof note.sourceReference.referenceId, 'string');
      return note.path;
    });
    assert.deepEqual(paths, expectedNotePaths.slice(offset, offset + 50));
    return paths;
  };
  const firstPage = observed().notePages.get(0);
  const firstCatalog = firstPage.value;
  assert.equal(firstPage.input.topicId, fixture.topicId);
  assertNotePage(firstCatalog, 0);
  assert.equal(firstCatalog.nextOffset, 50);
  onProgress('notes-next-click');
  started = now();
  const pager = nativePage.getByRole('navigation', { name: 'Root file pages', exact: true });
  const next = pager.getByRole('button', { name: 'Next files', exact: true });
  // Readiness polls may run more than once. Activate the measured action
  // exactly once so a valid third page cannot mask the intended transition.
  try {
    await next.click({ timeout: 20_000 });
    onProgress('notes-next-dispatched');
    await waitForConsecutiveReadiness(async () => observed().notePages?.get(50)?.value?.offset === 50,
      host.earlyExit, { deadlineMs: 20_000, delayMs: 100, signal });
    onProgress('notes-second-catalog-observed');
    await pager.getByRole('status').filter({ hasText: /^Files 51–100 of \d+\.$/u }).waitFor({ timeout: 20_000 });
  } catch (cause) {
    const rootPager = await pager.evaluateAll(navs => navs.slice(0, 2).map(nav => ({
      visible: nav.getClientRects().length > 0,
      range: nav.querySelector('[role="status"]')?.textContent?.match(/^Files \d+–\d+ of \d+\.$/u)?.[0],
      nextDisabled: nav.querySelector('button:last-child')?.disabled
    }))).catch(() => []);
    const catalogueOffsets = [...(observed().notePages?.keys() ?? [])].slice(-5);
    throw new Error('The measured Notes page transition did not reach files 51–100: ' + JSON.stringify({
      rootPager, catalogueOffsets, secondPageRead: observed().notePages?.has(50) ?? false
    }), { cause });
  }
  onProgress('notes-next-rendered');
  observations.noteNextPageMs = now() - started;
  assertNotePage(observed().notePages.get(50).value, 50);
  // The UI proves the interactive first transition. Sample the middle and final
  // pages through the same authenticated snapshot cursor so the 5,000-item
  // ordering and terminal boundary are covered without 98 repetitive clicks.
  for (const offset of [2_500, 4_950]) {
    onProgress(`notes-page-${offset}`);
    const catalog = await request(world, signal, 'notes.browse', { topicId: fixture.topicId,
      offset, limit: 50, includeDocuments: true, cursor: firstCatalog.cursor });
    assertNotePage(catalog, offset);
    if (offset === 4_950) {
      assert.equal(catalog.hasMore, false);
      assert.equal(catalog.nextOffset, null);
    }
  }
  assert.equal(expectedNotePaths.length, 5_000);
  assert.equal(new Set(expectedNotePaths).size, 5_000);

  await openTopicDetails(nativePage);
  onProgress('conversation-create');
  await nativePage.getByRole('textbox', { name: 'Conversation label', exact: true }).fill(conversationLabel);
  started = now();
  onProgress('conversation-start');
  await nativePage.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await ready(() => Boolean(observed().creation));
  const { input, receipt } = observed().creation;
  assert.equal(input.topicId, fixture.topicId);
  assert.equal(input.label, conversationLabel);
  assert.equal(input.isPrimary, false);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.logicalOperationId, input.logicalOperationId);
  const source = receipt.result?.value?.sourceReference;
  assert.equal(source?.topicId, fixture.topicId);
  assert.equal(typeof source.referenceId, 'string');
  onProgress('conversation-open');
  // Successful creation already calls the verified onCreated navigation.
  // The retained button is a recovery action; clicking it while that route is
  // detaching the plugin page makes Playwright wait on a duplicate handoff.
  try {
    await waitForConsecutiveReadiness(async () => {
      return observed().navigation?.input?.referenceId === source.referenceId
        && typeof observed().navigation?.value?.sessionKey === 'string';
    }, host.earlyExit, { deadlineMs: 30_000, delayMs: 100, signal });
  } catch (error) {
    const navigation = observed().navigation;
    onProgress(`conversation-navigation-unavailable:${JSON.stringify({ observed: Boolean(navigation),
      referenceMatches: navigation?.input?.referenceId === source.referenceId,
      expectedSessionId: typeof navigation?.input?.expectedSessionId === 'string',
      sessionKey: typeof navigation?.value?.sessionKey === 'string', valueKeys: Object.keys(navigation?.value ?? {}) })}`);
    throw error;
  }
  const resolved = observed().navigation;
  const target = { sessionKey: resolved.value.sessionKey, sessionId: resolved.input.expectedSessionId };
  assert.equal(resolved.input.topicId, fixture.topicId);
  assert.equal(resolved.input.referenceId, source.referenceId);
  assert.deepEqual(Object.keys(resolved.value), ['sessionKey']);
  const chat = page.locator('openclaw-chat-pane.chat-pane-cache__pane--visible');
  try {
    await waitForConsecutiveReadiness(async () => await page.locator('openclaw-chat-pane').evaluateAll((panes, key) => panes.some(pane =>
      pane.classList.contains('chat-pane-cache__pane--visible') && pane.sessionKey === key), target.sessionKey),
    host.earlyExit, { deadlineMs: 10_000, delayMs: 100, signal });
  } catch (error) {
    const state = await page.evaluate(key => ({
      chatRoute: location.pathname.includes('/chat/'), filesRequest: new URLSearchParams(location.search).has('__openclawFilesPanel'),
      panes: [...document.querySelectorAll('openclaw-chat-pane')].map(pane => ({ selected: pane.classList.contains('chat-pane-cache__pane--visible'),
        active: pane.classList.contains('chat-pane-cache__pane--active'), presented: pane.getAttribute('aria-hidden') === 'false',
        inert: pane.hasAttribute('inert'), target: pane.sessionKey === key }))
    }), target.sessionKey);
    onProgress(`chat-pane-unavailable:${JSON.stringify(state)}`);
    throw error;
  }
  await chat.waitFor({ state: 'visible', timeout: 5_000 });
  onProgress('chat-pane-ready');
  observations.conversationCreateMs = now() - started;
  onProgress('conversation-end');
  assert.notEqual(target.sessionId, fixture.sessionId);
  if (measure) onProgress(`observations-before-catalog-readback:${JSON.stringify(observations)}`);
  // This independent verification runs after the measured create action. Let
  // the foreground and native sidebars finish fetching the same full roster.
  const catalog = await request(world, signal, 'sessions.browse', { topicId: fixture.topicId, includeClosed: false },
    ['operator.read'], 30_000);
  assert.equal(catalog.conversations.length, 101);
  assert.equal(catalog.conversations.find(row => row.referenceId === source.referenceId)?.sessionId, target.sessionId);
  assert.equal(catalog.conversations.find(row => row.isPrimary)?.sessionId, fixture.sessionId);

  onProgress('chat-send');
  await chat.locator('.agent-chat__composer-combobox textarea').fill(messageText);
  started = now();
  await chat.getByRole('button', { name: 'Send message', exact: true }).click();
  await ready(async () => !!observed().chatAcknowledgement);
  assert.equal(observed().chatAcknowledgement.ok, true);
  assert.equal(observed().chatSend.params.sessionKey, target.sessionKey);
  const containsMessage = history => history.messages?.some(message => message.role === 'user' && (message.text === messageText || message.content === messageText
    || Array.isArray(message.content) && message.content.some(part => part.type === 'text' && part.text === messageText)));
  await ready(async () => {
    const response = await readAuthenticatedHistory({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential,
      sessionKey: target.sessionKey, signal, responseTimeoutMs: 30_000 });
    const history = response?.result ?? response;
    assert.equal(history.sessionId, target.sessionId);
    assert.equal(history.sessionKey, target.sessionKey);
    return containsMessage(history);
  });
  observations.chatSendMs = now() - started;

  // Resolve the complete Topic-owned identity set independently of UI labels.
  // The label below only selects the issued fictional corpus in the native UI.
  const expectedSessions = new Map();
  if (measure) onProgress(`observations-before-session-paging:${JSON.stringify(observations)}`);
  onProgress('conversation-identities');
  for (const row of catalog.conversations) {
    assert.equal(row.status, 'open');
    const destination = await request(world, signal, 'sessions.navigate', { topicId: fixture.topicId, referenceId: row.referenceId, nativeChat: true }, ['operator.read', 'operator.write']);
    assert.equal(destination.sourceReference.referenceId, row.referenceId);
    assert.equal(destination.sourceReference.topicId, fixture.topicId);
    assert.equal(destination.sessionId, row.sessionId);
    assert.equal(expectedSessions.has(destination.sessionKey), false);
    expectedSessions.set(destination.sessionKey, destination.sessionId);
  }
  onProgress('native-roster');
  const roster = await openNativeSessionRoster(page);
  onProgress('native-roster-open');
  const search = roster.getByRole('searchbox', { name: 'Search sessions…', exact: true });
  const filters = roster.getByRole('button', { name: 'Filters', exact: true });
  const openFilters = !await search.isVisible();
  if (openFilters) await filters.click({ timeout: 10_000 });
  await search.fill('Fictional Native Scale', { timeout: 10_000 });
  if (openFilters) await filters.click({ timeout: 10_000 });
  await ready(async () => observed().rosters.some(entry => entry.input.search === 'Fictional Native Scale'));
  const rosterRows = new Map();
  while (true) {
    onProgress(`roster-load-${rosterRows.size}`);
    assert.equal(observed().rosterOverflow, false, 'Native roster response evidence exceeded its bound');
    for (const entry of observed().rosters.filter(entry => entry.input.search === 'Fictional Native Scale')) {
      for (const row of entry.value.sessions) {
        assert.equal(expectedSessions.get(row.key), row.sessionId, 'Native roster must preserve exact Topic-owned Session identities');
        rosterRows.set(row.key, row.sessionId);
      }
    }
    if (rosterRows.size === 101) break;
    assert.ok(rosterRows.size < 101);
    const before = observed().rosters.length;
    await roster.getByRole('button', { name: 'Load more sessions', exact: true }).click();
    await ready(async () => observed().rosters.length > before);
  }
  assert.deepEqual(rosterRows, expectedSessions);
  await roster.getByRole('combobox', { name: 'Rows per page', exact: true }).selectOption('50');
  const keyHeader = roster.locator('th.data-table-key-col[data-sortable]');
  if (await keyHeader.getAttribute('aria-sort') !== 'ascending') await keyHeader.getByRole('button').click();
  if (await keyHeader.getAttribute('aria-sort') !== 'ascending') await keyHeader.getByRole('button').click();
  assert.equal(await keyHeader.getAttribute('aria-sort'), 'ascending');
  const expectedKeys = await page.evaluate(keys => keys.sort((left, right) => left.localeCompare(right)), [...expectedSessions.keys()]);
  const table = roster.locator('.data-table-container');
  const rowCount = table.getByRole('table');
  const pageRange = roster.locator('.data-table-pagination__info');
  // The native checkbox describes the display title. The Session link carries
  // the exact literal key or the full compact UUID used by the host router.
  const expectedByRouteId = new Map();
  for (const key of expectedSessions.keys()) {
    const pathname = buildControlUiSessionPath({ namespace: 'chat', sessionKey: key, shortIdLength: 32 });
    const route = pathname && parseControlUiSessionPath(pathname);
    assert.ok(route?.kind === 'literal' || route?.kind === 'short', 'Expected an exact route for the authorized raw Session key');
    if (route.kind === 'literal') {
      assert.equal(route.sessionKey, key);
      continue;
    }
    assert.match(route.shortId, /^[a-f0-9]{32}$/);
    const routeId = `${route.agentId}:${route.shortId}`;
    assert.equal(expectedByRouteId.has(routeId), false);
    expectedByRouteId.set(routeId, key);
  }
  const rowsInWindow = async () => {
    const rows = await table.locator('tr.session-data-row').evaluateAll(elements => elements.map(row => {
      const link = row.querySelector('a.session-link');
      return {
        index: Number(row.getAttribute('aria-rowindex')) - 2,
        pathname: link?.origin === window.location.origin ? link.pathname : null
      };
    }));
    return rows.map(({ index, pathname }) => {
      const route = pathname && parseControlUiSessionPath(pathname);
      const key = route?.kind === 'literal'
        ? route.sessionKey
        : route?.kind === 'short' && /^[a-f0-9]{32}$/.test(route.shortId)
          ? expectedByRouteId.get(`${route.agentId}:${route.shortId}`)
          : undefined;
      return { index, key };
    });
  };
  const scrollWindow = (move) => table.evaluate((element, shouldAdvance) => {
    element.scrollTop = shouldAdvance ? element.scrollTop + Math.max(1, element.clientHeight * 0.7) : 0;
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(
      element.scrollHeight - element.scrollTop - element.clientHeight <= 1
    ))));
  }, move);
  const allKeys = [];
  const pageCounts = [];
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    onProgress(`roster-page-${pageIndex}`);
    const expectedPage = expectedKeys.slice(pageIndex * 50, (pageIndex + 1) * 50);
    const expectedRange = `${pageIndex * 50 + 1}-${pageIndex * 50 + expectedPage.length} of ${expectedKeys.length} rows`;
    // The host virtualizes the page, so readiness checks its full range and all
    // mounted positions. The separate scroll walk proves the remaining rows.
    await ready(async () => {
      if (await pageRange.textContent() !== expectedRange ||
          Number(await rowCount.getAttribute('aria-rowcount')) !== expectedPage.length + 1) return false;
      const mounted = await rowsInWindow();
      return mounted.some(row => row.index === 0) && mounted.some(row => row.index === expectedPage.length - 1)
        && mounted.every(row => row.key === expectedPage[row.index]);
    });
    if (pageIndex === 1) observations.conversationNextPageMs = now() - started;

    // The native table keeps the first and last rows mounted and windows the
    // rest. Walk the real scroll container and check each rendered position.
    const readback = new Map();
    for (let move = 0; move <= expectedPage.length; move += 1) {
      for (const row of await rowsInWindow()) {
        assert.equal(row.key, expectedPage[row.index], 'The rendered native roster position differs from the authorized order');
        readback.set(row.index, row.key);
      }
      if (readback.size === expectedPage.length) break;
      const reachedBottom = await scrollWindow(true);
      if (reachedBottom) {
        for (const row of await rowsInWindow()) {
          assert.equal(row.key, expectedPage[row.index]);
          readback.set(row.index, row.key);
        }
        break;
      }
    }
    const actual = Array.from({ length: expectedPage.length }, (_, index) => readback.get(index));
    assert.deepEqual(actual, expectedPage);
    pageCounts.push(readback.size);
    allKeys.push(...actual);
    if (pageIndex < 2) {
      await scrollWindow(false);
      started = now();
      await roster.getByRole('button', { name: 'Next', exact: true }).click();
    }
  }
  assert.deepEqual(pageCounts, [50, 50, 1]);
  assert.deepEqual(allKeys, expectedKeys);
  assert.equal(new Set(allKeys).size, 101);
  assert.equal(await roster.getByRole('button', { name: 'Next', exact: true }).isDisabled(), true);
  // Sending in the new Conversation must not alter the imported Primary corpus.
  onProgress('final-source-readback');
  await readNativeLegacyBootstrap({ world, host, signal, bootstrap, expectedConversationCount: 101 });
  await assertNativeScaleSourcesUnchanged(bootstrap, signal);
  assert.deepEqual(Object.keys(observations).sort(), [...RELEASE_MEASUREMENTS].sort());
  if (measure) for (const value of Object.values(observations)) assert.ok(Number.isFinite(value) && value > 0);
  const fixtureCounts = { largeNoteBytes: Buffer.byteLength(bootstrap.noteText), conversations: expectedSessions.size,
    noteFiles: expectedNotePaths.length, conversationMessages: bootstrap.prepared.occurrenceCount };
  assert.deepEqual(fixtureCounts, RELEASE_FIXTURE_COUNTS);
  // Corpus messages are the verified immutable Primary prefix; the separately
  // sent user message belongs to the final Conversation, not that denominator.
  return { ...(measure ? { observations } : { performanceQualified: false }), fixtureCounts,
    conversationPage: { firstPageCount: pageCounts[0], secondPageCount: pageCounts[1], thirdPageCount: pageCounts[2], unique: true, orderPreserved: true },
    notes: { largeNoteBytes: fixtureCounts.largeNoteBytes, readOnly: true, paginationVerified: true } };
}
