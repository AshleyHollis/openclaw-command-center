import assert from 'node:assert/strict';

export const nativeConversationCreateMethod = 'command-center.v1.sessions.create';

export function createNativeConversationObservation({ gatewayUrl, credential, topicId, label }) {
  const gateway = new URL(gatewayUrl);
  gateway.protocol = gateway.protocol === 'https:' ? 'wss:' : 'ws:';
  let result;
  let requests = 0;
  return {
    forSocket(url) {
      if (new URL(url).origin !== gateway.origin) return;
      let connecting;
      let authenticated = false;
      let creating;
      return {
        sent(message) {
          if (message?.type !== 'req' || typeof message.id !== 'string') return;
          if (message.method === 'connect' && message.params?.auth?.token === credential
              && message.params?.role === 'operator') connecting = message.id;
          if (authenticated && message.method === nativeConversationCreateMethod
              && message.params?.topicId === topicId && message.params?.label === label) {
            requests += 1;
            if (requests === 1) creating = { id: message.id, input: message.params };
          }
        },
        received(message) {
          if (message?.type !== 'res') return;
          const hello = message.payload;
          if (message.id === connecting && message.ok === true && hello?.type === 'hello-ok'
              && hello.auth?.role === 'operator'
              && hello.auth.scopes?.some(scope => scope === 'operator.write' || scope === 'operator.admin')) authenticated = true;
          if (creating && message.id === creating.id) {
            result = { ...creating, receipt: message.payload, ok: message.ok === true };
            creating = undefined;
          }
        },
      };
    },
    result: () => result && { ...result, requests },
  };
}

export function assertNativeConversationCreation({ id, input, receipt, ok, requests }, { topicId, label }) {
  assert.equal(requests, 1, 'The user activation must submit one browser Conversation request');
  assert.equal(ok, true, 'The authenticated browser Conversation request must succeed');
  assert.deepEqual(Object.keys(input).sort(), ['expectedRevision', 'isPrimary', 'label', 'logicalOperationId', 'schemaVersion', 'topicId']);
  assert.equal(input.schemaVersion, 1);
  assert.equal(input.topicId, topicId);
  assert.equal(input.label, label);
  assert.equal(input.isPrimary, false);
  assert.ok(Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 0);
  assert.match(input.logicalOperationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.requestId, id);
  assert.equal(receipt.logicalOperationId, input.logicalOperationId);
  assert.equal(receipt.result.logicalOperationId, input.logicalOperationId);
  const { sourceReference, sessionId } = receipt.result.value;
  assert.equal(sourceReference.topicId, topicId);
  assert.ok(typeof sourceReference.referenceId === 'string' && sourceReference.referenceId.trim());
  assert.ok(typeof sessionId === 'string' && sessionId.trim());
  return sourceReference.referenceId;
}

export async function verifyNativeUnavailableChatDestination(nativePage) {
  const chat = nativePage.getByRole('button', { name: 'Continue Chat', exact: true });
  await chat.waitFor();
  const descriptionId = await chat.getAttribute('aria-describedby');
  assert.ok(descriptionId, 'An unavailable Chat destination needs an accessible explanation');
  const status = nativePage.locator('[id=' + JSON.stringify(descriptionId) + ']')
    .filter({ hasText: /^(?:Chat is unavailable for this Topic|The exact Conversation is unavailable)\.$/u });
  await status.waitFor();
  assert.equal(await chat.isDisabled(), true);
  return status.textContent();
}

export async function openTopicDetails(page, activate = summary => summary.press('Enter')) {
  const summary = page.locator('summary', { hasText: 'Conversations and history' });
  if (!await summary.evaluate(node => node.parentElement.open)) await activate(summary);
}

function renderedMarkdownLines(markdown) {
  return String(markdown).split(/\r?\n/u)
    .map((line) => line.replace(/^#{1,6}\s+/u, '').trim())
    .filter(Boolean);
}

/** Reading view is formatted; Source is the exact authoritative Markdown. */
export async function assertNativeFormattedNote(noteContent, fixture) {
  const expected = renderedMarkdownLines(fixture.noteText);
  assert.ok(expected.length > 0, 'Fixture Note requires readable Markdown content');
  await noteContent.getByRole('heading', { name: expected[0], exact: true }).waitFor({ timeout: 30_000 });
  const rendered = await noteContent.innerText();
  for (const line of expected) assert.ok(rendered.includes(line), `Formatted Reading view omitted: ${line}`);
}

export async function assertNativeNoteSource(nativePage, fixture) {
  await nativePage.getByRole('button', { name: 'Source', exact: true }).click();
  const source = nativePage.getByRole('region', { name: 'Note source', exact: true });
  await source.filter({ hasText: fixture.noteText.trim() }).waitFor({ timeout: 30_000 });
  assert.equal(await source.textContent(), fixture.noteText);
  await nativePage.getByRole('button', { name: 'Reading', exact: true }).click();
}

export async function selectNativeSidebarView(sidebar, view, activate = button => button.press('Enter', { timeout: 10_000 })) {
  const control = sidebar.locator(`button[data-navigation-view="${view}"]:visible`);
  if (await control.isVisible() && await control.getAttribute('aria-pressed') !== 'true') await activate(control);
}

export async function resolveNativeCommandCenterLink(page, { id, label }, activate = button => button.press('Enter', { timeout: 10_000 })) {
  const sidebar = page.locator('openclaw-app-sidebar:visible').first();
  const entryLink = (entryId, name) => {
    const entry = `[data-sidebar-entry="plugin:command-center/${entryId}"]`;
    return sidebar.getByRole('link', { name, exact: true })
      .and(sidebar.locator(`${entry}, ${entry} a`)).filter({ visible: true }).first();
  };
  const destination = entryLink(id, label);
  if (await destination.isVisible()) return destination;
  const section = entryLink('command-center', 'Command Center');
  if (!await section.isVisible()) {
    const pages = sidebar.locator('button[data-rail-more]');
    if (await pages.isVisible()) {
      if (await pages.getAttribute('aria-expanded') !== 'true') await activate(pages);
    } else await selectNativeSidebarView(sidebar, 'pages', activate);
  }
  await section.or(destination).first().waitFor({ state: 'visible', timeout: 10_000 });
  if (await destination.isVisible()) return destination;
  await activate(section);
  const expand = page.getByRole('button', { name: 'Expand sidebar', exact: true }).filter({ visible: true }).first();
  await destination.or(expand).first().waitFor({ state: 'visible', timeout: 10_000 });
  if (!await destination.isVisible()) await activate(expand);
  await destination.waitFor({ state: 'visible', timeout: 10_000 });
  return destination;
}

export function resolveNativeManageTopicsLink(page, activate) {
  return resolveNativeCommandCenterLink(page, { id: 'topics', label: 'Manage Topics' }, activate);
}

// Native sidebar grouping is an operator presentation preference, not Topic
// ownership. Exercise the host control explicitly so this journey can prove
// that a verified Topic category is actually reachable in the sidebar.
export async function selectNativeCategoryGrouping(page) {
  let sidebar = page.locator('openclaw-app-sidebar:visible').first();
  let topicSidebar;
  let nativeDisclosure;
  let groupingControl;
  try {
    if (!await sidebar.count()) {
      const expand = page.locator('button[aria-label="Expand sidebar"]:visible').first();
      await expand.click({ timeout: 10_000 });
    }
    // A fresh isolated host can place its sticky community invitation over
    // the session toolbar. Dismiss that real native surface before exercising
    // the grouping control so the click remains an actual pointer interaction.
    const invitation = sidebar.locator('button[aria-label="Dismiss and don\'t show again"]:visible').first();
    if (await invitation.count()) await invitation.click({ timeout: 10_000 });

    // Team mode deliberately offers only roster filters. Switch through the
    // native workspace menu to the single-agent presentation before choosing
    // a category grouping, which exists only in that presentation's menu.
    const workspaceMenu = sidebar.locator('.sidebar-workspace-header__main:visible').first();
    if (await workspaceMenu.count()) {
      await workspaceMenu.click({ timeout: 10_000 });
      const showOneAgent = page.locator('wa-dropdown-item[value="command:sidebar-agents"]:visible').first();
      await showOneAgent.waitFor({ state: 'visible', timeout: 10_000 });
      await showOneAgent.click({ timeout: 10_000 });
      sidebar = page.locator('openclaw-app-sidebar:visible').first();
      await sidebar.locator('.sidebar-agent-card__main:visible').first().waitFor({ state: 'visible', timeout: 10_000 });
      await page.locator('wa-dropdown.sidebar-agent-menu').waitFor({ state: 'hidden', timeout: 10_000 });
    }
    // Keep the plugin projection compact before revealing its delegated native
    // Conversations view. The native grouping control lives inside that closed
    // disclosure and is not actionable until an operator opens it.
    const topicOptions = sidebar.locator('.topic-sidebar summary[aria-label="Topic options"]:visible').first();
    if (await topicOptions.count() && !(await topicOptions.evaluate(node => node.parentElement.open))) await topicOptions.click();
    const collapseTopics = sidebar.getByRole('button', { name: 'Collapse all Topics', exact: true }).first();
    if (await collapseTopics.isVisible()) await collapseTopics.click({ timeout: 10_000 });

    topicSidebar = sidebar.locator('.topic-sidebar:visible').first();
    await topicSidebar.waitFor({ state: 'visible', timeout: 10_000 });
    const disclosureSelector = '.topic-sidebar:visible > details[aria-label="All native conversations"]';
    nativeDisclosure = sidebar.locator(disclosureSelector).first();
    await nativeDisclosure.waitFor({ state: 'attached', timeout: 10_000 });
    if (!await nativeDisclosure.evaluate(element => element.open)) {
      await nativeDisclosure.locator('summary').first().click({ timeout: 10_000 });
    }
    await sidebar.locator(`${disclosureSelector}[open]`).first().waitFor({ state: 'attached', timeout: 10_000 });

    const sortSelector = 'button.sidebar-session-sort:not(.sidebar-session-catalog-grouping):visible';
    groupingControl = sidebar.locator(`.sidebar-session-toolbar ${sortSelector}, ${disclosureSelector}[open] ${sortSelector}`).first();
    await groupingControl.waitFor({ state: 'visible', timeout: 10_000 });
    await groupingControl.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await groupingControl.click({ timeout: 10_000 });
  }
  catch (error) {
    const state = await sidebar.count() ? await sidebar.evaluate(element => {
      const scroller = element.querySelector('.sidebar-shell__body');
      const disclosures = Array.from(element.querySelectorAll('.topic-sidebar > details[aria-label="All native conversations"]'));
      const controls = Array.from(element.querySelectorAll('button.sidebar-session-sort:not(.sidebar-session-catalog-grouping)'));
      return {
        workspaceHeader: Boolean(element.querySelector('.sidebar-workspace-header')),
        agentCard: Boolean(element.querySelector('.sidebar-agent-card__main')),
        agentRoster: Boolean(element.querySelector('.sidebar-agent-roster')),
        disclosures: disclosures.slice(0, 4).map(disclosure => ({
          open: disclosure.open,
          visible: disclosure.checkVisibility(),
          summaryVisible: disclosure.querySelector(':scope > summary')?.checkVisibility() ?? false,
          nativeMountVisible: disclosure.querySelector(':scope > div')?.checkVisibility() ?? false
        })),
        sortControls: controls.slice(0, 8).map(control => ({
          visible: control.checkVisibility(),
          disabled: control.disabled,
          ariaLabel: control.getAttribute('aria-label'),
          nearestDisclosureOpen: control.closest('details')?.open ?? null
        })),
        scroller: scroller ? { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight } : null
      };
    }) : null;
    const failure = { name: error?.name, tail: String(error?.message ?? error).split('\n').slice(-12) };
    throw new Error(`Native session grouping control is unavailable: ${JSON.stringify({ failure, state })}`, { cause: error });
  }
  const filters = page.locator('openclaw-sidebar-session-filter-popover .sidebar-session-filter-panel:visible').first();
  const grouping = filters.locator('openclaw-select-picker').filter({ has: page.locator('#sidebar-sessions-group') });
  await grouping.locator('#sidebar-sessions-group').click({ timeout: 10_000 });
  const category = grouping.locator('[role="option"][data-value="category"]:visible');
  await category.waitFor({ state: 'visible', timeout: 10_000 });
  await category.click({ timeout: 10_000 });
  await page.keyboard.press('Escape');
  await filters.waitFor({ state: 'hidden', timeout: 10_000 });
}

// Exercise only the visible native UI, using the authenticated journey's real
// Gateway and fixture. No mocked transport, injected app state, or raw writes.
export async function organizeNativeTopicConversations({ page, nativePage, fixture, sidebarPage = page, observedRosters = () => [] }) {
  const row = nativePage.getByRole('listitem').filter({ has: page.getByRole('button', { name: `View Notes for ${fixture.name}`, exact: true }) });
  await row.locator('summary').filter({ hasText: 'More' }).click();
  await row.getByRole('button', { name: 'Organize Conversations in native group', exact: true }).click({ timeout: 30_000 });
  const status = row.getByRole('status');
  await status.filter({ hasText: /Conversations organized|Setup stopped/ }).waitFor({ timeout: 30_000 });
  assert.match(await status.textContent(), /1 Conversations organized\. 0 already grouped and preserved\. 0 blocked and left unchanged\./);
  // Sidebar reconciliation can briefly retain a hidden predecessor beside
  // the current section. Bind the journey to the visible native section.
  const sidebar = sidebarPage.locator('openclaw-app-sidebar:visible').first();
  const group = sidebar.locator(`[data-session-section="category:${fixture.name}"]`);
  try { await group.waitFor({ state: 'visible', timeout: 30_000 }); }
  catch (error) {
    const rosters = observedRosters().slice(-3).map(item => ({
      keys: Object.keys(item),
      matching: (item.value?.sessions ?? item.sessions ?? []).filter(session => session.key === fixture.sessionKey).map(session => ({ category: session.category, kind: session.kind, ownerPresent: Boolean(session.ownerId) }))
    }));
    const sections = await sidebarPage.locator('[data-session-section]').evaluateAll(elements => elements.map(element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return { id: element.getAttribute('data-session-section'), display: style.display, visibility: style.visibility,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        sidebarVisible: Boolean(element.closest('openclaw-app-sidebar')?.getBoundingClientRect().width) };
    }));
    throw new Error(`Native grouping sidebar not visible: ${JSON.stringify({ rosters, sections })}`, { cause: error });
  }
  const toggle = group.getByRole('button', { name: fixture.name, exact: true });
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await group.locator(`[data-session-key="${fixture.sessionKey}"]`).waitFor({ state: 'visible' });
}

async function revealNativeTopic({ page, fixture, actionLabel }) {
  const sidebar = page.locator('openclaw-app-sidebar:visible').first();
  const topicSidebar = sidebar.locator('.topic-sidebar:visible').first();
  const topic = topicSidebar.locator(`[data-topic-id=${JSON.stringify(fixture.topicId)}]`);
  try {
    if (!await topicSidebar.isVisible()) await selectNativeSidebarView(sidebar, 'sessions');
    await topicSidebar.waitFor({ state: 'visible', timeout: 10_000 });
    const category = topicSidebar.locator(`[data-topic-control-key=${JSON.stringify(`para:${fixture.paraCategory}`)}]`);
    await category.waitFor({ state: 'visible', timeout: 10_000 });
    if (await category.getAttribute('aria-expanded') !== 'true') {
      await category.click({ timeout: 10_000 });
      await page.waitForFunction((control) => control.getAttribute('aria-expanded') === 'true', await category.elementHandle(), { timeout: 10_000 });
    }
    await topic.waitFor({ state: 'visible', timeout: 10_000 });
    if (await topic.getAttribute('data-expanded') !== 'true') {
      await topic.locator(`[data-topic-control-key=${JSON.stringify(`toggle:${fixture.topicId}`)}]`).click({ timeout: 10_000 });
      await page.waitForFunction((entry) => entry.getAttribute('data-expanded') === 'true', await topic.elementHandle(), { timeout: 10_000 });
    }
    return { sidebar, topic };
  } catch (error) {
    const diagnostics = await sidebar.evaluate((element, topicId) => ({
      categories: Array.from(element.querySelectorAll('[data-topic-control-key^="para:"]'), (control) => ({
        key: control.getAttribute('data-topic-control-key'), expanded: control.getAttribute('aria-expanded'), visible: control.checkVisibility()
      })),
      topics: Array.from(element.querySelectorAll('[data-topic-id]'), (entry) => ({
        topicId: entry.getAttribute('data-topic-id'), expanded: entry.getAttribute('data-expanded'), visible: entry.checkVisibility(), exact: entry.getAttribute('data-topic-id') === topicId
      }))
    }), fixture.topicId).catch(() => null);
    throw new Error(`Native Topic ${actionLabel} action is unavailable: ${JSON.stringify(diagnostics)}`, { cause: error });
  }
}

export async function openNativeTopicConversation({ page, fixture, referenceId, onStage } = {}) {
  await onStage?.('open-topic-conversation');
  const { sidebar, topic } = await revealNativeTopic({ page, fixture, actionLabel: 'Conversation' });
  const key = `conversation:${fixture.topicId}:${referenceId}`;
  const more = topic.locator(`[data-topic-control-key=${JSON.stringify(`more:${fixture.topicId}`)}]`);
  let conversation = topic.locator(`[data-topic-control-key=${JSON.stringify(key)}]`);
  try {
    await topic.locator('[data-topic-catalog-action]:not([aria-disabled="true"])').first().waitFor({ timeout: 10_000 });
    if (await conversation.count()) {
      if (!(await more.evaluate(node => node.parentElement.open))) await more.click();
    } else if (referenceId === fixture.sessionReferenceId) {
      conversation = topic.locator(`[data-topic-control-key=${JSON.stringify(`topic:${fixture.topicId}`)}]`);
    }
    await conversation.waitFor({ state: 'visible', timeout: 10_000 });
    await conversation.click({ timeout: 10_000 });
  } catch (error) {
    const diagnostics = await sidebar.evaluate((element, expectedKey) => ({
      expectedKey,
      conversations: Array.from(element.querySelectorAll('[data-topic-control-key^="conversation:"]'), (control) => ({
        key: control.getAttribute('data-topic-control-key'), visible: control.checkVisibility(), disabled: control.disabled
      })).slice(0, 40)
    }), key).catch(() => null);
    throw new Error(`Native Topic Conversation control is unavailable: ${JSON.stringify(diagnostics)}`, { cause: error });
  }
}

async function openNativeTopicFilesFromSidebar({ page, fixture, onStage } = {}) {
  await onStage?.('verify-active-native-chat');
  const activeChat = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  await activeChat.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction((sessionKey) => document.querySelector('openclaw-chat-pane[aria-hidden="false"]')?.sessionKey === sessionKey, fixture.sessionKey, { timeout: 30_000 });

  await onStage?.('open-topic-files');
  const { sidebar, topic } = await revealNativeTopic({ page, fixture, actionLabel: 'Files' });
  const files = topic.locator(`[data-topic-control-key=${JSON.stringify(`files:${fixture.topicId}`)}]`);
  try {
    await files.waitFor({ state: 'visible', timeout: 10_000 });
    await files.click({ timeout: 10_000 });
  } catch (error) {
    const diagnostics = await sidebar.evaluate((element, topicId) => ({
      files: Array.from(element.querySelectorAll('[data-topic-control-key^="files:"]'), (control) => ({
        key: control.getAttribute('data-topic-control-key'), visible: control.checkVisibility(),
        exact: control.getAttribute('data-topic-control-key') === `files:${topicId}`, disabled: control.disabled
      })).slice(0, 40)
    }), fixture.topicId).catch(() => null);
    throw new Error(`Native Topic Files control is unavailable: ${JSON.stringify(diagnostics)}`, { cause: error });
  }
  return { activeChat, files };
}

export async function verifyNativeTopicFilesDialog({ page, fixture, onStage }) {
  const { activeChat, files } = await openNativeTopicFilesFromSidebar({ page, fixture, onStage });
  const dialog = page.getByRole('dialog', { name: 'Files for ' + fixture.name, exact: true });
  await dialog.getByRole('button', { name: 'Read ' + fixture.notePath, exact: true }).press('Enter', { timeout: 30_000 });
  await assertNativeFormattedNote(dialog.getByRole('region', { name: 'Note content', exact: true }), fixture);
  await assertNativeNoteSource(dialog, fixture);
  assert.equal(await dialog.getByRole('textbox', { name: 'Note draft', exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: 'Save Note', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
  await files.and(page.locator(':focus')).waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await files.evaluate(node => node.getRootNode().activeElement === node), true);
  assert.equal(await activeChat.evaluate(pane => pane.sessionKey), fixture.sessionKey);
}

export async function openNativeTopicFiles({ page, fixture, onStage } = {}) {
  await openNativeTopicFilesFromSidebar({ page, fixture, onStage });
  await onStage?.('resolve-topic-files-slot');
  const workspace = page.locator('[data-panel-slot="workspace"]:visible').filter({ has: page.locator('openclaw-plugin-view') });
  const reader = workspace.locator('[data-topic-reader-page="panel"]');
  try {
    await reader.waitFor({ state: 'visible', timeout: 30_000 });
    const identity = await workspace.locator('openclaw-plugin-view').evaluate((view) => ({
      kind: Reflect.get(view, 'kind'), contributionKey: Reflect.get(view, 'contributionKey'),
      presented: Reflect.get(view, 'presented'), props: Reflect.get(view, 'props')
    }));
    if (identity.presented !== true || identity.props?.sessionKey !== fixture.sessionKey) {
      throw new Error(`Resolved native Files slot has the wrong identity: ${JSON.stringify(identity)}`);
    }
    return workspace;
  } catch (error) {
    const diagnostics = await page.locator('[data-panel-slot="workspace"]').evaluateAll((slots) => slots.slice(0, 8).map((slot) => ({
      hidden: slot.hidden, region: slot.getAttribute('data-region'), text: slot.textContent?.trim().slice(0, 1_000) ?? '',
      views: Array.from(slot.querySelectorAll('openclaw-plugin-view'), (view) => ({
        kind: Reflect.get(view, 'kind'), contributionKey: Reflect.get(view, 'contributionKey'),
        presented: Reflect.get(view, 'presented'), props: Reflect.get(view, 'props')
      }))
    })));
    throw new Error(`Native Topic Files workspace is unavailable: ${JSON.stringify(diagnostics).slice(0, 4_000)}`, { cause: error });
  }
}

export async function swapNativeTopicFilesWithChat({ page, nativeChat, docked = false }) {
  if (docked) {
    const position = nativeChat.locator('[data-region-header="side"]').getByRole('button', { name: 'Panel position', exact: true });
    const menu = page.locator('.side-panel-position-menu:visible');
    try {
      await position.click({ timeout: 10_000 });
      const swap = menu.getByRole('menuitem', { name: /^Swap (?:Chat and Topic Files|Topic Files and Chat)$/u });
      await swap.waitFor({ state: 'visible', timeout: 10_000 });
      await swap.click({ timeout: 10_000 });
      await menu.waitFor({ state: 'hidden', timeout: 10_000 });
    } catch (error) {
      const diagnostic = await nativeChat.evaluate(pane => ({
        menuItems: [...pane.querySelectorAll('.side-panel-position-menu [role^="menuitem"]')]
          .filter(item => item.checkVisibility())
          .slice(0, 8)
          .map(item => ({
            label: (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().slice(0, 100),
            disabled: item.getAttribute('aria-disabled') === 'true' || item.disabled === true
          })),
        filesRegion: pane.querySelector('[data-panel-slot="plugin:command-center/topic-files"]')?.getAttribute('data-region') ?? null,
        chatRegion: pane.querySelector('.sidebar-region__primary')?.getAttribute('data-region') ?? null
      })).catch(() => null);
      throw new Error(`The native Topic Files dock did not expose a single usable swap action: ${JSON.stringify(diagnostic)}`, { cause: error });
    }
    return;
  }
  const swap = nativeChat.locator('.chat-panel-swap:visible').first();
  try {
    const layoutMenu = nativeChat.locator('wa-dropdown.chat-pane__layout-menu:visible').first();
    if (await layoutMenu.count()) await layoutMenu.locator('button[slot="trigger"]').click({ timeout: 10_000 });
    await swap.waitFor({ state: 'visible', timeout: 10_000 });
    assert.equal(await swap.getAttribute('aria-label'), 'Swap Files and Chat');
    await swap.click({ timeout: 10_000 });
  } catch (error) {
    const diagnostics = await page.locator('.chat-panel-swap').evaluateAll((controls) => controls.slice(0, 8).map((control) => ({
      label: control.getAttribute('aria-label'), visible: control.checkVisibility(),
      activeChat: control.closest('openclaw-chat-pane')?.getAttribute('aria-hidden') === 'false'
    }))).catch(() => []);
    throw new Error(`Native Topic Files swap control is unavailable: ${JSON.stringify(diagnostics)}`, { cause: error });
  }
}

export async function openNativeDockedTopicFiles({ page, fixture }) {
  const nativeChat = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  await nativeChat.locator('.sidebar-region__panels-toggle').getByRole('button', { name: 'Panels', exact: true }).click({ timeout: 30_000 });
  await page.locator('.side-panel-launcher:visible').getByRole('button').filter({
    has: page.getByText('Topic Files', { exact: true }).and(page.locator('.side-panel-type-option__label'))
  }).click({ timeout: 30_000 });
  const workspace = nativeChat.locator('[data-panel-slot="plugin:command-center/topic-files"][data-region="side"]:visible');
  await workspace.waitFor({ state: 'visible', timeout: 30_000 });
  const identity = await workspace.locator('openclaw-plugin-view').evaluate(view => ({
    contributionKey: view.contributionKey, kind: view.kind, presented: view.presented, sessionKey: view.props?.sessionKey
  }));
  assert.deepEqual(identity, { contributionKey: 'command-center/topic-files', kind: 'panels', presented: true, sessionKey: fixture.sessionKey });
  return workspace;
}

export async function verifyNativeTopicNotesPane({ page, fixture, docked = false, onPromoted, onSuggestionOpen, onStage } = {}) {
  const nativeChat = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  const panel = page.locator(docked
    ? '[data-panel-slot="plugin:command-center/topic-files"]'
    : '[data-panel-slot="workspace"]');
  const workspace = docked
    ? await openNativeDockedTopicFiles({ page, fixture })
    : await openNativeTopicFiles({ page, fixture, onStage });
  await onStage?.('select-overview-note');
  // The preceding reader journey deliberately leaves a filename filter and
  // selected nested Note in place.  Reusing that mounted native panel is the
  // contract we need to prove; reset only its visible filter before choosing
  // the fixture Overview.  The former assertion assumed a fresh panel and
  // therefore mistook preserved reader state for missing Conversation context.
  const reader = workspace.locator('[data-topic-reader-page="panel"]');
  const showFiles = reader.getByRole('button', { name: 'Show Files', exact: true });
  if (await showFiles.isVisible()) await showFiles.click({ timeout: 10_000 });
  const nativeFilter = reader.getByRole('searchbox', { name: 'Filter files by name or path', exact: true });
  const filenameFilter = reader.getByRole('searchbox', { name: 'Filter filenames', exact: true });
  const filter = nativeFilter.or(filenameFilter);
  try {
    await filter.waitFor({ state: 'visible', timeout: 15_000 });
  } catch (error) {
    const diagnostic = await workspace.evaluate((panel) => ({
      text: panel.innerText.slice(0, 2_000),
      statuses: Array.from(panel.querySelectorAll('[role="status"], [role="alert"]'), (status) => status.textContent?.trim().slice(0, 500) ?? ''),
      pluginViews: Array.from(panel.querySelectorAll('openclaw-plugin-view'), (view) => ({
        kind: Reflect.get(view, 'kind'),
        contributionKey: Reflect.get(view, 'contributionKey'),
        presented: Reflect.get(view, 'presented'),
        props: Reflect.get(view, 'props'),
        text: (view.textContent ?? '').slice(0, 500)
      })),
      tabs: Array.from(panel.querySelectorAll('[role="tab"]'), (tab) => ({ name: tab.getAttribute('aria-label') ?? tab.textContent?.trim(), selected: tab.getAttribute('aria-selected') }))
    }), undefined, { timeout: 5_000 }).catch(() => null);
    throw new Error(`Topic Notes panel did not mount its native reader: ${JSON.stringify(diagnostic).slice(0, 3_000)}`, { cause: error });
  }
  await onStage?.('filter-docked-files');
  await filter.fill(fixture.notePath, { timeout: 10_000 });
  const usesSharedExplorer = await nativeFilter.isVisible();
  if (!usesSharedExplorer) await reader.getByText('1 matching Topic file.', { exact: true }).waitFor({ timeout: 30_000 });
  const overviewName = usesSharedExplorer ? fixture.notePath.split('/').at(-1) : `Read ${fixture.notePath}`;
  const overview = reader.getByRole('button', { name: overviewName, exact: true });
  try {
    await overview.waitFor({ state: 'visible', timeout: 30_000 });
  } catch (error) {
    const diagnostic = await workspace.evaluate((panel) => ({
      text: panel.innerText.slice(0, 2_000),
      pluginViews: Array.from(panel.querySelectorAll('openclaw-plugin-view'), (view) => ({
        kind: Reflect.get(view, 'kind'),
        contributionKey: Reflect.get(view, 'contributionKey'),
        text: (view.textContent ?? '').slice(0, 500)
      })),
      tabs: Array.from(panel.querySelectorAll('[role="tab"]'), (tab) => ({ name: tab.getAttribute('aria-label') ?? tab.textContent?.trim(), selected: tab.getAttribute('aria-selected') }))
    }), undefined, { timeout: 5_000 }).catch(() => null);
    throw new Error(`Topic Notes panel did not receive the selected native Conversation context: ${JSON.stringify(diagnostic)}`, { cause: error });
  }
  await onStage?.('open-exact-overview');
  await overview.press('Enter', { timeout: 10_000 });
  if (docked) {
    await onStage?.('wait-for-exact-docked-note');
    // Selecting a Note can refresh native Files while its reader settles.
    // Open the frame menu once the selected Note is usable in the side pane.
    await assertNativeFormattedNote(workspace.getByRole('region', { name: 'Note content', exact: true }), fixture);
    await onStage?.('promote-files');
    await swapNativeTopicFilesWithChat({ page, nativeChat, docked });
  }
  await onStage?.('read-promoted-overview');
  // Native Chat retains its historical "primary" class when moved aside.
  // Region assignment, visible geometry and content prove actual promotion.
  const mainPanel = panel.and(page.locator('[data-region="main"]:visible'));
  const promoted = mainPanel.getByRole('region', { name: 'Note content', exact: true });
  try {
    await assertNativeFormattedNote(promoted, fixture);
  } catch (error) {
    // Keep an acceptance failure bounded but actionable. This records only the
    // fixture UI state, not a host path, credential, or unredacted transport.
    const diagnostic = await panel.evaluateAll(nodes => nodes.map(node => ({
      region: node.getAttribute('data-region'),
      visible: node.checkVisibility(),
      dock: node.closest('[data-dock]')?.getAttribute('data-dock'),
      text: node.innerText.slice(0, 800),
      viewPresented: node.querySelector('openclaw-plugin-view')?.presented
    }))).catch(() => []);
    throw new Error(`Promoted Topic Notes did not render the selected authoritative Note: ${JSON.stringify(diagnostic)}`, { cause: error });
  }
  await onStage?.('verify-centre-pane');
  const sideChat = page.locator('.sidebar-region__primary[data-region="side"]');
  await sideChat.waitFor({ state: 'visible', timeout: 10_000 });
  const [notesBox, chatBox] = await Promise.all([mainPanel.boundingBox(), sideChat.boundingBox()]);
  assert.ok(notesBox && chatBox && notesBox.width > 0 && chatBox.width > 0);
  assert.ok(notesBox.x + notesBox.width <= chatBox.x + 2, 'Selected Note must occupy the center pane before Chat on the right');
  await onPromoted?.();
  await onStage?.('verify-note-suggestion-menu');
  const noteMenu = mainPanel.locator('summary', { hasText: 'Note actions' });
  const suggestion = mainPanel.getByRole('dialog', { name: 'Suggest an edit', exact: true });
  assert.equal(await mainPanel.getByRole('group', { name: 'Reference notes', exact: true }).count(), 0);
  await noteMenu.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await suggestion.getByRole('group', { name: 'Reference notes', exact: true }).waitFor();
  assert.equal(await suggestion.getByLabel('Saved suggestion ID', { exact: true }).isVisible(), false);
  await onSuggestionOpen?.();
  await page.keyboard.press('Escape');
  await suggestion.waitFor({ state: 'hidden' });
  assert.equal(await noteMenu.evaluate(summary => summary.getRootNode().activeElement === summary), true);
  await assertNativeFormattedNote(promoted, fixture);
  // Pane promotion is host-owned.  Put an unsent value into its actual native
  // composer before swapping so the reader journey proves that the host moves
  // the existing Chat surface rather than replacing its session or draft.
  const composer = nativeChat.locator('.agent-chat__composer-combobox textarea');
  const unsentDraft = 'Fictional unsent native Chat draft retained through pane swap.';
  await composer.fill(unsentDraft);
  assert.equal(await nativeChat.evaluate((pane) => pane.sessionKey), fixture.sessionKey);
  assert.equal(await composer.inputValue(), unsentDraft);
  await onStage?.('swap-pane');
  assert.equal(await page.locator('.sidebar-region__right-runtime .tabstrip-tab[data-tab-value="conversation"]').count(), 1);
  await swapNativeTopicFilesWithChat({ page, nativeChat, docked });
  await onStage?.('verify-swapped-pane');
  await page.locator('.sidebar-region__primary[data-region="main"]').waitFor({ state: 'visible', timeout: 10_000 });
  await assertNativeFormattedNote(panel.and(page.locator('[data-region="side"]:visible')).getByRole('region', { name: 'Note content', exact: true }), fixture);
  await nativeChat.waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await nativeChat.evaluate((pane) => pane.sessionKey), fixture.sessionKey, 'Pane swap must retain the exact linked native Conversation.');
  assert.equal(await composer.inputValue(), unsentDraft, 'Pane swap must retain the unsent native Chat draft.');
}
