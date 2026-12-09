import { openTopicDetails } from './native-topic-workspace.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { RELEASE_FIXTURE_COUNTS, RELEASE_MEASUREMENTS } from '../../src/performance-baseline.mjs';
import { fetchJsonWithDeadline, waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { requestAuthenticatedGateway, readAuthenticatedHistory, createGatewayDeviceIdentity } from './real-host-runtime.mjs';
import { assertNativeScaleSourcesUnchanged, readNativeLegacyBootstrap } from './first-live-native-bootstrap.mjs';

// The shared journey owns launch, authentication, assets and all six finalizers.
// Import lazily so the ordinary/keyboard entrypoints do not form an eager cycle.
export async function exerciseNativeScaleJourney({ descriptor, buildReceipt, signal, onFinalization, onScaleProgress }) {
  const { exerciseNativeJourney } = await import('./first-live-native-journey.mjs');
  return exerciseNativeJourney({ descriptor, buildReceipt, signal, onFinalization, onScaleProgress, scale: true });
}

function request(world, signal, method, params = {}, scopes = ['operator.read']) {
  return requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential,
    method: `command-center.v1.${method}`, params: { schemaVersion: 1, ...params }, scopes, signal }).then(value => value?.result ?? value);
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
  const sidebar = page.locator('openclaw-app-sidebar');
  const filter = sidebar.locator('.sidebar-session-toolbar')
    .getByRole('button', { name: /^Filter & sort · / });
  const expand = page.getByRole('button', { name: 'Expand sidebar', exact: true });
  if (await expand.isVisible()) await expand.click();
  // The rail switches to the host's Sessions view, whose toolbar owns the
  // roster link. The delegated conversation list only owns list rendering.
  if (!await filter.isVisible()) {
    const sessionsView = sidebar.getByRole('button', { name: 'Sessions', exact: true });
    await sessionsView.click();
  }
  await filter.click();
  await page.getByRole('link', { name: 'View all sessions', exact: true }).click();
  const roster = page.locator('openclaw-sessions-page');
  await roster.waitFor();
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
  const contentHandle = await content.elementHandle();
  assert.ok(contentHandle, 'Note content must be mounted before reading');
  await nativePage.getByRole('button', { name: `Read ${fixture.notePath}`, exact: true }).click();
  onProgress('large-note-clicked');
  let renderedNote;
  await ready(async () => {
    renderedNote = await contentHandle.evaluate(node => {
      const root = node.getRootNode();
      return {
        textLength: node.textContent?.length,
        draftCount: root.querySelectorAll('textarea:not([readonly])').length,
        viewerCount: root.querySelectorAll('textarea[data-large-note-viewer][readonly]').length,
        viewerLength: root.querySelector('textarea[data-large-note-viewer][readonly]')?.value.length ?? 0,
        footer: root.querySelector('.reader-footer')?.textContent ?? null,
      };
    });
      return renderedNote.viewerLength === 8_388_609;
  });
  onProgress('large-note-rendered');
  observations.largeNoteReadMs = now() - started;
  assert.deepEqual(renderedNote, {
    textLength: 0,
    draftCount: 0,
    viewerCount: 1,
    viewerLength: 8_388_609,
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
  const filePages = nativePage.getByRole('navigation', { name: 'Root file pages', exact: true });
  await filePages.getByRole('button', { name: 'Next files', exact: true }).click({ timeout: 30_000 });
  await ready(async () => observed().notePages?.get(50)?.value?.offset === 50);
  await filePages.getByRole('status').filter({ hasText: /^Files 51–100 of \d+\.$/u }).waitFor({ timeout: 30_000 });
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
  await contentHandle.evaluate((node, value) => {
    const form = [...node.getRootNode().querySelectorAll('form')]
      .find(candidate => candidate.querySelector('h2')?.textContent === 'New Conversation');
    const input = form?.querySelector('label input[type="text"]');
    if (!input) throw new Error('Conversation label is unavailable');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, conversationLabel);
  started = now();
  await contentHandle.evaluate(node => {
    const form = [...node.getRootNode().querySelectorAll('form')]
      .find(candidate => candidate.querySelector('h2')?.textContent === 'New Conversation');
    const submit = form?.querySelector('button[type="submit"]');
    if (!submit || submit.textContent !== 'Create Conversation') throw new Error('Create Conversation is unavailable');
    submit.click();
  });
  await ready(() => Boolean(observed().creation));
  const { input, response } = observed().creation;
  assert.equal(response.ok, true);
  assert.equal(input.topicId, fixture.topicId);
  assert.equal(input.label, conversationLabel);
  assert.equal(input.isPrimary, false);
  const receipt = response.payload;
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.logicalOperationId, input.logicalOperationId);
  const reference = receipt.result?.value?.sourceReference;
  assert.equal(reference?.topicId, fixture.topicId);
  const referenceId = reference?.referenceId;
  assert.equal(typeof referenceId, 'string');
  onProgress('conversation-open');
  // Successful creation already calls the verified onCreated navigation.
  // The retained button is a recovery action; clicking it while that route is
  // detaching the plugin page makes Playwright wait on a duplicate handoff.
  try {
    await waitForConsecutiveReadiness(async () => {
      return observed().navigation?.input?.referenceId === referenceId
        && typeof observed().navigation?.value?.sessionKey === 'string';
    }, host.earlyExit, { deadlineMs: 30_000, delayMs: 100, signal });
  } catch (error) {
    const navigation = observed().navigation;
    onProgress(`conversation-navigation-unavailable:${JSON.stringify({ observed: Boolean(navigation),
      referenceMatches: navigation?.input?.referenceId === referenceId,
      expectedSessionId: typeof navigation?.input?.expectedSessionId === 'string',
      sessionKey: typeof navigation?.value?.sessionKey === 'string', valueKeys: Object.keys(navigation?.value ?? {}) })}`);
    throw error;
  }
  const resolved = observed().navigation;
  const target = { sessionKey: resolved.value.sessionKey, sessionId: resolved.input.expectedSessionId };
  assert.equal(resolved.input.topicId, fixture.topicId);
  assert.equal(resolved.input.referenceId, referenceId);
  assert.deepEqual(Object.keys(resolved.value), ['sessionKey']);
  const chat = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  try {
    await waitForConsecutiveReadiness(async () => await chat.evaluateAll((panes, key) =>
      panes.some(pane => pane.sessionKey === key), target.sessionKey),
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
  assert.notEqual(target.sessionId, fixture.sessionId);
  const catalog = await request(world, signal, 'sessions.browse', { topicId: fixture.topicId, includeClosed: false });
  assert.equal(catalog.conversations.length, 101);
  assert.equal(catalog.conversations.find(row => row.referenceId === referenceId)?.sessionId, target.sessionId);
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
  const search = 'Fictional Native Scale';
  const filters = roster.getByRole('button', { name: 'Filters', exact: true });
  await filters.click();
  await roster.locator('.sessions-filter-popover').getByRole('searchbox').fill(search);
  const rosterRows = new Map();
  const loadMore = roster.getByRole('button', { name: 'Load more sessions', exact: true });
  let requestedOffset = 0;
  while (rosterRows.size < expectedSessions.size) {
    onProgress(`roster-load-${requestedOffset}`);
    let response;
    await ready(() => {
      assert.equal(observed().rosterOverflow, false, 'Native roster response evidence exceeded its bound');
      response = observed().rosters.findLast(({ input, value }) =>
        input.source === 'sessions-page' && input.search === search &&
        (input.offset ?? 0) === requestedOffset && Array.isArray(value?.sessions));
      return Boolean(response);
    });
    // Escape in the search field clears the active query.
    if (requestedOffset === 0) await filters.click();
    const { count, hasMore, nextOffset, totalCount } = response.value;
    onProgress('roster-reply-' + requestedOffset);
    assert.equal(totalCount, expectedSessions.size, 'The native roster search must count the exact fictional corpus');
    assert.equal(count, response.value.sessions.length);
    for (const row of response.value.sessions) {
      assert.equal(expectedSessions.get(row.key), row.sessionId, 'Native roster must preserve exact Topic-owned Session identities');
      assert.equal(rosterRows.has(row.key), false, 'Native roster pages must not repeat a Session');
      rosterRows.set(row.key, row.sessionId);
    }
    if (rosterRows.size === expectedSessions.size) {
      assert.equal(response.value.hasMore, false);
      break;
    }
    assert.equal(hasMore, true, 'The filtered native roster ended before all known Sessions were returned');
    assert.ok(Number.isSafeInteger(nextOffset) && nextOffset > requestedOffset);
    requestedOffset = nextOffset;
    await loadMore.click();
  }
  assert.deepEqual(rosterRows, expectedSessions);
  await roster.getByRole('combobox', { name: 'Rows per page', exact: true }).selectOption('50');
  const keyHeader = roster.locator('th.data-table-key-col[data-sortable]');
  if (await keyHeader.getAttribute('aria-sort') !== 'ascending') await keyHeader.getByRole('button').click();
  if (await keyHeader.getAttribute('aria-sort') !== 'ascending') await keyHeader.getByRole('button').click();
  assert.equal(await keyHeader.getAttribute('aria-sort'), 'ascending');
  const expectedKeys = [...expectedSessions.keys()].sort((left, right) => left.localeCompare(right));
  const tableViewport = roster.locator('.data-table-container');
  const rowsInWindow = () => roster.locator('tr.session-data-row input[type="checkbox"]').evaluateAll(inputs =>
    inputs.map(input => ({
      index: Number(input.closest('tr').getAttribute('aria-rowindex')) - 2,
      key: input.getAttribute('aria-label').replace(/^Select session: /, ''),
    })));
  const allKeys = [];
  const pageCounts = [];
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    onProgress(`roster-page-${pageIndex}`);
    const firstRow = pageIndex * 50;
    const expectedPage = expectedKeys.slice(firstRow, firstRow + 50);
    await roster.getByText(`${firstRow + 1}-${firstRow + expectedPage.length} of ${expectedKeys.length} rows`, { exact: true }).waitFor();
    await ready(async () => (await rowsInWindow()).some(row => row.index === 0 && row.key === expectedPage[0]));
    if (pageIndex === 1) observations.conversationNextPageMs = now() - started;
    const seen = new Map();
    const readWindow = async () => {
      for (const { index, key } of await rowsInWindow()) {
        assert.equal(key, expectedPage[index], 'The native roster must render the correct Session at each page row');
        seen.set(index, key);
      }
    };
    await readWindow();
    // The host windows large pages. Scroll through rendered rows to verify
    // every identity and its position outside the measured page transition.
    while (seen.size < expectedPage.length) {
      const prior = seen.size;
      const moved = await tableViewport.evaluate(element => {
        const before = element.scrollTop;
        element.scrollBy(0, Math.max(1, Math.floor(element.clientHeight / 2)));
        return element.scrollTop > before;
      });
      assert.ok(moved, 'The native table reached its scroll limit before exposing every expected row');
      await ready(async () => { await readWindow(); return seen.size > prior; });
    }
    pageCounts.push(seen.size);
    allKeys.push(...[...seen.entries()].sort(([left], [right]) => left - right).map(([, key]) => key));
    if (pageIndex < 2) {
      await tableViewport.evaluate(element => element.scrollTo(0, 0));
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
