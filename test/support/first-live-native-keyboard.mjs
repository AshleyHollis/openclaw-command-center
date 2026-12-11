import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fetchJsonWithDeadline, waitForConsecutiveReadiness } from '../../src/host-harness.mjs';
import { assertKeyboardFocus, tabTo } from './keyboard-navigation.mjs';
import { openTopicDetails, assertNativeFormattedNote, resolveNativeManageTopicsLink, selectNativeSidebarView, verifyNativeUnavailableChatDestination } from './native-topic-workspace.mjs';
import { requestAuthenticatedGateway } from './real-host-runtime.mjs';

const actionPath = '/plugins/command-center/api/topic/actions';
const unwrap = response => response?.result ?? response;

const createMethod = 'command-center.v1.sessions.create';
const recoveryMethod = action => `command-center.v1.sessions.creation.${action}`;
const operationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function hasExactCreatedReceipt(input, response) {
  const receipt = response?.payload;
  const result = receipt?.result;
  const value = result?.value;
  return response?.ok === true && receipt?.schemaVersion === 1 && receipt.status === 'applied'
    && receipt.requestId === response.id && receipt.logicalOperationId === input.logicalOperationId && result?.logicalOperationId === input.logicalOperationId
    && result?.status === 'applied' && value?.sourceReference?.topicId === input.topicId
    && typeof value.sourceReference.referenceId === 'string' && Boolean(value.sourceReference.referenceId)
    && typeof value.sessionId === 'string' && Boolean(value.sessionId);
}

// Only the existing guarded real-server route calls these hooks. Match one
// observation on its admitted socket, and leave every unrelated frame alone.
export function createKeyboardConversationWire({ gatewayUrl, credential, topicId }) {
  const origin = new URL(gatewayUrl);
  origin.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  let pending;
  let loss;
  let admissions = 0;
  return {
    get admittedConnections() { return admissions; },
    watch(method, { label, operationId, drop = false } = {}) {
      assert.equal(pending, undefined, 'Observe one native keyboard operation at a time');
      const action = { method, label, operationId, drop, sends: 0, dropped: 0 };
      pending = action;
      if (drop) loss = action;
      return action;
    },
    socket(url) {
      if (new URL(url).origin !== origin.origin) return;
      const socketIdentity = {};
      let connectId;
      let accepted = false;
      return {
        sent(message) {
          if (message?.type !== 'req') return;
          if (loss && message.method === createMethod) loss.sends += 1;
          if (typeof message.id !== 'string') return;
          if (message.method === 'connect') {
            accepted = false;
            connectId = Object.is(message.params?.auth?.token, credential) ? message.id : undefined;
            return;
          }
          const input = message.params;
          if (!accepted || input?.schemaVersion !== 1 || input.topicId !== topicId) return;
          if (loss?.admissionsAtLoss && admissions > loss.admissionsAtLoss && message.method === recoveryMethod('inspect')
            && !loss.restoredInspection) loss.restoredInspection = { socketIdentity, id: message.id, input };
          if (!pending || pending.request || message.method !== pending.method
            || pending.label !== undefined && input.label !== pending.label
            || pending.operationId !== undefined && input.logicalOperationId !== pending.operationId
            || message.method === createMethod && (input.isPrimary !== false || !Number.isInteger(input.expectedRevision)
              || !operationIdPattern.test(input.logicalOperationId ?? ''))) return;
          pending.request = { socketIdentity, id: message.id, input };
        },
        received(message) {
          if (message?.type !== 'res') return false;
          if (connectId !== undefined && message.id === connectId) {
            const auth = message.payload?.auth;
            accepted = message.ok === true && message.payload?.type === 'hello-ok' && auth?.role === 'operator'
              && Array.isArray(auth.scopes) && auth.scopes.some(scope => scope === 'operator.write' || scope === 'operator.admin');
            if (accepted) admissions += 1;
            connectId = undefined;
            return false;
          }
          const inspection = loss?.restoredInspection;
          if (inspection?.socketIdentity === socketIdentity && message.id === inspection.id) inspection.response = message;
          const action = pending;
          const request = action?.request;
          if (!request || request.socketIdentity !== socketIdentity || message.id !== request.id) return false;
          action.response = message;
          pending = undefined;
          if (!action.drop || !hasExactCreatedReceipt(request.input, message)) return false;
          action.dropped += 1;
          action.admissionsAtLoss = admissions;
          return true;
        }
      };
    }
  };
}

// Unlike the historical iframe audit, inspect the actual composed native tree.
// This only reads DOM/CSS: it does not add names, focus styles or host authority.
async function auditNativeState(page, surface, label) {
  await assertKeyboardFocus(page);
  let audit;
  const deadline = Date.now() + 2_000;
  do {
    audit = await surface.evaluate(root => {
    const parent = node => node.assignedSlot ?? node.parentElement ?? node.getRootNode()?.host ?? null;
    const visible = node => {
      if (!node.getClientRects().length) return false;
      for (let current = node; current; current = parent(current)) {
        const style = getComputedStyle(current);
        if (current.matches('[hidden], [inert], [aria-hidden="true"]') || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)) return false;
      }
      return true;
    };
    const nodes = [];
    const visit = node => {
      if (nodes.length >= 20_000) throw new Error('Native accessibility tree exceeds its bounded audit');
      nodes.push(node);
      const children = node.shadowRoot ? node.shadowRoot.children : node instanceof HTMLSlotElement ? node.assignedElements({ flatten: true }) : node.children;
      for (const child of children) visit(child);
    };
    visit(root);
    const shown = nodes.filter(visible);
    const name = node => node.getAttribute('aria-label')?.trim()
      || (node.getAttribute('aria-labelledby') ?? '').split(/\s+/u).map(id => node.getRootNode().getElementById?.(id)?.textContent?.trim() ?? '').join(' ').trim()
      || node.labels?.[0]?.textContent?.trim() || node.textContent?.trim() || node.getAttribute('title')?.trim();
    const durations = value => value.split(',').every(part => parseFloat(part) <= 0.001);
    const layouts = [document.documentElement, document.body, ...shown.filter(node => node === root || node.matches('main, [role="main"], pre[role="region"]'))].filter(node => node.clientWidth > 0);
    const stateful = shown.filter(node => node.matches('[aria-selected], [aria-current], [aria-checked], [data-status], [role="status"], [role="alert"], :disabled'));
    const motion = shown.map(node => {
      const style = getComputedStyle(node);
      return { node, animationDuration: style.animationDuration, transitionDuration: style.transitionDuration, scrollBehavior: style.scrollBehavior };
    }).filter(item => !durations(item.animationDuration) || !durations(item.transitionDuration) || item.scrollBehavior === 'smooth');
    return {
      forcedColors: matchMedia('(forced-colors: active)').matches,
      reducedMotionPreference: matchMedia('(prefers-reduced-motion: reduce)').matches,
      reducedMotion: motion.length === 0,
      motion: motion.slice(0, 10).map(item => ({ tag: item.node.tagName, className: item.node.className,
        animationDuration: item.animationDuration, transitionDuration: item.transitionDuration, scrollBehavior: item.scrollBehavior })),
      unnamed: shown.filter(node => node.matches('button, input, textarea, select, a[href]') && !name(node)).map(node => node.tagName),
      colorIndependent: stateful.every(node => !node.textContent?.trim() && node.matches('[role="status"], [role="alert"]') || Boolean(name(node))),
      overflow: layouts.filter(node => node.scrollWidth > node.clientWidth).map(node => ({ name: node.tagName, width: node.clientWidth, content: node.scrollWidth })),
      checked: shown.length
    };
    });
    if (audit.reducedMotion) break;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  assert.ok(audit.checked > 0, `${label}: no visible native content audited`);
  assert.equal(audit.forcedColors, true, `${label}: forced colors must remain enabled`);
  assert.equal(audit.reducedMotionPreference, true);
  assert.deepEqual(audit.motion, [], `${label}: native content retains motion under reduced-motion preference`);
  assert.deepEqual(audit.unnamed, [], `${label}: native controls need accessible names`);
  assert.equal(audit.colorIndependent, true, `${label}: state must have a non-color label`);
  assert.deepEqual(audit.overflow, [], `${label}: native page/Note content has horizontal overflow`);
  return { forcedColors: audit.forcedColors, reducedMotion: audit.reducedMotion, colorIndependent: audit.colorIndependent, noPageOverflow: audit.overflow.length === 0 };
}

async function requireExactFocus(page, target, label) {
  await assertKeyboardFocus(page);
  assert.equal(await target.evaluate(node => {
    let active = node.ownerDocument.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active === node;
  }), true, label);
}

// Called only after the shared native owner admits the pinned host, imports the
// exact revisioned entry and mounts its real page. It owns no alternate runtime.
export async function exerciseNativeKeyboardStates({ page, world, host: initialHost, fixture, native, signal, restartHost, reopenPage, conversations, workspaceOnly = false }) {
  page.setDefaultTimeout(30_000);
  const progress = phase => console.log(`native-keyboard-progress=${JSON.stringify({ phase })}`);
  let host = initialHost;
  const states = [];
  const audits = [];
  const announcements = [];
  let focusRestored = false;
  let nativePage = page.locator('openclaw-plugin-page');
  let chatPane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  // Approved first-live scope exception, tracked in #228. Native OpenClaw
  // deliberately leaves this scrollable transcript without a focus outline.
  // Observe every traversal without calling that missing indicator a pass.
  const deferredIndicator = {
    locator: chatPane.locator('.chat-thread[role="log"][tabindex="0"]'),
    record: () => console.log('keyboard-focus-deferral={"issue":228,"scope":"native-chat-transcript","indicator":"missing","status":"deferred"}')
  };
  const button = name => nativePage.getByRole('button', { name, exact: true });
  let note = nativePage.getByRole('region', { name: 'Note content', exact: true });
  let creation = nativePage.locator('form').filter({ has: page.getByRole('heading', { name: 'New Conversation', exact: true }) });
  const bindPage = nextPage => {
    page = nextPage;
    nativePage = page.locator('openclaw-plugin-page');
    chatPane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
    deferredIndicator.locator = chatPane.locator('.chat-thread[role="log"][tabindex="0"]');
    note = nativePage.getByRole('region', { name: 'Note content', exact: true });
    creation = nativePage.locator('form').filter({ has: page.getByRole('heading', { name: 'New Conversation', exact: true }) });
  };
  const createButton = () => creation.getByRole('button', { name: 'Create Conversation', exact: true });
  const gatewayRead = async (method, params = { schemaVersion: 1 }) => unwrap(await requestAuthenticatedGateway({ gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method, params, signal }));
  const ready = (predicate, deadlineMs = 30_000) => waitForConsecutiveReadiness(predicate, host.earlyExit, { deadlineMs, delayMs: 100, signal });
  const press = async (target, { reverse = false } = {}) => {
    signal.throwIfAborted();
    await tabTo(target, { reverse, deferredIndicator });
    await page.keyboard.press('Enter');
  };
  const type = async (target, value) => {
    await tabTo(target);
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(value);
  };
  const announced = async (owner, text) => {
    const status = owner.getByRole('status').filter({ hasText: text });
    await status.waitFor();
    const value = await status.textContent();
    assert.ok(value?.trim(), 'A dynamic status must expose actual readable text');
    announcements.push(value);
  };
  const complete = async (state, surface = nativePage) => {
    audits.push(await auditNativeState(page, surface, state));
    states.push(state);
    progress(`${state}:passed`);
  };
  const topicCatalog = () => gatewayRead('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: fixture.topicId, includeClosed: false });
  const exactConversation = async (referenceId, count) => {
    const catalog = await topicCatalog();
    assert.equal(catalog.topicId, fixture.topicId);
    assert.equal(catalog.conversations.length, count);
    assert.equal(catalog.conversations.filter(row => row.isPrimary).length, 1);
    assert.equal(catalog.conversations.find(row => row.isPrimary).referenceId, fixture.sessionReferenceId);
    assert.equal(catalog.conversations.find(row => row.isPrimary).sessionId, fixture.sessionId);
    const matches = catalog.conversations.filter(row => row.referenceId === referenceId);
    assert.equal(matches.length, 1);
    const target = await gatewayRead('command-center.v1.sessions.navigate', { schemaVersion: 1, topicId: fixture.topicId, referenceId, nativeChat: true });
    assert.equal(target.sourceReference.topicId, fixture.topicId);
    assert.equal(target.sourceReference.referenceId, referenceId);
    assert.equal(target.sessionId, matches[0].sessionId);
    assert.equal(typeof target.sessionKey, 'string');
    assert.ok(target.sessionKey);
    return target;
  };
  const verifyChat = async target => {
    await chatPane.waitFor({ timeout: 30_000 });
    await page.waitForFunction(key => document.querySelector('openclaw-chat-pane[aria-hidden="false"]')?.sessionKey === key, target.sessionKey, { timeout: 30_000 });
    // Reach the actual host composer through its composed tab order. No message
    // is sent in this row; native send/readback belongs to the primary journey.
    await tabTo(chatPane.locator('.agent-chat__composer-combobox textarea'), { deferredIndicator });
    await assertKeyboardFocus(page);
  };
  const openNotes = async () => {
    await press(button(`View Notes for ${fixture.name}`));
    const heading = nativePage.getByRole('heading', { name: fixture.name, exact: true });
    try {
      await heading.waitFor();
      await button(`Read ${fixture.notePath}`).waitFor();
    } catch (error) {
      const observed = await Promise.all([
        nativePage.getByRole('heading', { name: 'Topics', exact: true }).isVisible(),
        heading.isVisible(),
        button(`View Notes for ${fixture.name}`).isVisible(),
        button(`View Notes for ${fixture.name}`).evaluate(node => node.getRootNode().activeElement === node, undefined, { timeout: 1_000 }).catch(() => false),
      ]).catch(() => null);
      if (observed) console.log('native-keyboard-notes-observation=' + JSON.stringify({
        topicsVisible: observed[0], exactTopicVisible: observed[1], notesInvokerVisible: observed[2], notesInvokerFocused: observed[3]
      }));
      throw error;
    }
  };
  const returnFromChat = async () => {
    const returnLink = await resolveNativeManageTopicsLink(page, press);
    await press(returnLink);
    await nativePage.getByRole('heading', { name: 'Topics', exact: true }).waitFor();
    const refreshTopics = button('Refresh Topics');
    await announced(nativePage, '1 Topics. Conversations open in native Chat.');
    if (!await refreshTopics.evaluate(node => node.getRootNode().activeElement === node)) {
      await requireExactFocus(page, returnLink, 'Native return may retain its visible navigation invoker');
      await tabTo(refreshTopics);
    }
    await requireExactFocus(page, refreshTopics, 'The mounted Topics page must retain useful keyboard focus');
    await openNotes();
  };
  const readNote = async () => {
    await press(button(`Read ${fixture.notePath}`));
    await assertNativeFormattedNote(note, fixture);
    await requireExactFocus(page, note, 'Opening a Note must restore focus to its exact content, including inside native shadow DOM');
    await announced(nativePage, /Note opened · sha256:/u);
    assert.equal(await nativePage.getByRole('textbox', { name: 'Note draft', exact: true }).count(), 0);
    assert.equal(await nativePage.getByRole('button', { name: 'Save Note', exact: true }).count(), 0);
  };
  const observedResponse = async action => {
    await ready(() => Boolean(action.response));
    return { input: action.request.input, response: action.response };
  };
  const appliedReceipt = async (action, original) => {
    const { input, response } = await observedResponse(action);
    assert.equal(input.topicId, fixture.topicId);
    assert.equal(response.ok, true);
    const receipt = response.payload;
    assert.equal(receipt.schemaVersion, 1);
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.result.logicalOperationId, input.logicalOperationId);
    if (action.method === createMethod) {
      assert.equal(hasExactCreatedReceipt(input, response), true, 'Native creation must return the exact Topic/operation/Session receipt');
      return { input, logicalOperationId: input.logicalOperationId, referenceId: receipt.result.value.sourceReference.referenceId };
    }
    assert.equal(input.logicalOperationId, original.logicalOperationId);
    assert.equal(receipt.result.topicId, fixture.topicId);
    assert.equal(receipt.result.status, 'applied');
    assert.equal(typeof receipt.result.referenceId, 'string'); assert.ok(receipt.result.referenceId);
    return { input, logicalOperationId: input.logicalOperationId, referenceId: receipt.result.referenceId };
  };
  const acknowledge = async receipt => {
    const pending = conversations.watch(recoveryMethod('acknowledge'), { operationId: receipt.logicalOperationId });
    // Advance from the adjacent Open control through the real sequential order.
    await press(creation.getByRole('button', { name: 'Acknowledge created Conversation', exact: true }));
    const { input, response } = await observedResponse(pending);
    assert.deepEqual(input, { schemaVersion: 1, topicId: fixture.topicId, logicalOperationId: receipt.logicalOperationId, referenceId: receipt.referenceId });
    assert.equal(response.ok, true);
    const value = response.payload;
    assert.equal(value.schemaVersion, 1);
    assert.equal(value.status, 'acknowledged');
    assert.equal(value.result.status, 'acknowledged');
    assert.equal(value.result.logicalOperationId, receipt.logicalOperationId);
    assert.equal(value.result.referenceId, receipt.referenceId);
    await openTopicDetails(nativePage, press);
    await ready(() => createButton().isEnabled());
  };

  const keyboardEvidence = () => ({
    schemaVersion: 2, viewport: page.viewportSize(), keyboardOnly: true,
    forcedColors: audits.every(audit => audit.forcedColors), reducedMotion: audits.every(audit => audit.reducedMotion),
    focusRestored, announcements: announcements.every(value => value.trim().length > 0),
    colorIndependent: audits.every(audit => audit.colorIndependent), noPageOverflow: audits.every(audit => audit.noPageOverflow), states
  });

  assert.deepEqual(page.viewportSize(), { width: 1440, height: 900 });
  const topics = await gatewayRead('command-center.v1.topics.list');
  assert.equal(topics.activeGroups[fixture.paraCategory].find(row => row.topicId === fixture.topicId)?.usable, true);
  await press(button('Refresh Topics'));
  await announced(nativePage, '1 Topics. Conversations open in native Chat.');
  await requireExactFocus(page, button('Refresh Topics'), 'Refreshing Topics must preserve the exact keyboard invoker');
  await complete('topics-navigation');
  await openNotes();
  await tabTo(button(`Read ${fixture.notePath}`));
  await complete('notes-list');
  const noteCatalog = await gatewayRead('command-center.v1.notes.browse', { schemaVersion: 1, topicId: fixture.topicId, offset: 0, limit: 50 });
  assert.equal(noteCatalog.notes.length, 1);
  const originalNote = noteCatalog.notes[0];
  assert.equal(originalNote.path, fixture.notePath);
  assert.equal(originalNote.sourceReference.topicId, fixture.topicId);
  assert.equal(originalNote.revision, `sha256:${createHash('sha256').update(fixture.noteText).digest('hex')}`);
  await readNote(); focusRestored = true;
  // Exercise real backward as well as forward sequential traversal.
  await tabTo(button(`Read ${fixture.notePath}`), { reverse: true });
  await readNote();
  await requireExactFocus(page, note, 'Reopening the same Note must restore its exact reader focus');
  await complete('note-reader');
  const primary = await exactConversation(fixture.sessionReferenceId, 1);
  assert.equal(primary.sessionKey, fixture.sessionKey); assert.equal(primary.sessionId, fixture.sessionId);
  await press(button('Continue Chat'));
  await verifyChat(primary);
  await complete('native-chat-handoff', chatPane);
  await returnFromChat();
  if (workspaceOnly) {
    assert.deepEqual(states, ['topics-navigation', 'notes-list', 'note-reader', 'native-chat-handoff']);
    assert.ok(announcements.length >= states.length);
    return { ...keyboardEvidence(), nativeReturnFocusVerified: true };
  }
  await openTopicDetails(nativePage, press);

  await ready(() => createButton().isEnabled());
  const label = 'Fictional keyboard Conversation';
  await type(creation.getByRole('textbox', { name: 'Conversation label', exact: true }), label);
  const creating = conversations.watch(createMethod, { label });
  await press(createButton());
  const first = await appliedReceipt(creating);
  assert.equal(first.input.label, label);
  assert.deepEqual(Object.keys(first.input).sort(), ['expectedRevision', 'isPrimary', 'label', 'logicalOperationId', 'schemaVersion', 'topicId']);
  assert.match(first.input.logicalOperationId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  const created = await exactConversation(first.referenceId, 2);
  assert.notEqual(created.sessionId, fixture.sessionId);
  await verifyChat(created);
  // Creation is authoritative before the host roster necessarily finishes
  // reconciling its new native row. Verify it before returning through Pages,
  // which owns a different sidebar view and may unmount the roster.
  const sidebar = page.locator('openclaw-app-sidebar:visible').first();
  await selectNativeSidebarView(sidebar, 'sessions', press);
  await ready(() => sidebar.locator('[data-session-key]').evaluateAll(
    (rows, sessionKey) => rows.some(row => row.getAttribute('data-session-key') === sessionKey),
    created.sessionKey
  ));
  await returnFromChat();
  await openTopicDetails(nativePage, press);
  await announced(creation, first.input.logicalOperationId);
  assert.equal(await createButton().isDisabled(), true);
  await tabTo(creation.getByRole('button', { name: 'Open created Conversation', exact: true }));
  await complete('conversation-create');
  // Release only the exact owned applied receipt before a second deliberate ID.
  await acknowledge(first);

  const interruptedLabel = 'Fictional interrupted keyboard Conversation';
  await type(creation.getByRole('textbox', { name: 'Conversation label', exact: true }), interruptedLabel);
  const interrupted = conversations.watch(createMethod, { label: interruptedLabel, drop: true });
  await press(createButton());
  const lost = await appliedReceipt(interrupted);
  assert.equal(interrupted.dropped, 1, 'Suppress only the one exact applied response from the real Gateway');
  assert.equal(interrupted.sends, 1, 'The real Gateway must receive one create');
  assert.notEqual(lost.logicalOperationId, first.logicalOperationId);
  // The browser must re-admit itself on a real socket after losing the
  // applied response. Neither the reply nor a transport error is synthesized.
  await ready(() => conversations.admittedConnections > interrupted.admissionsAtLoss);
  // Reconnection can retire the previous plugin activation. Its replacement
  // inspects the durable operation before allowing another create.
  const unknown = creation.getByRole('status').filter({ hasText: /creation outcome is unknown/iu });
  await ready(async () => Boolean(interrupted.restoredInspection?.response) || await unknown.isVisible());
  const inspection = interrupted.restoredInspection;
  const returnedReceipt = inspection?.response?.payload?.result;
  progress(returnedReceipt?.status === 'applied' ? 'lost-reply-recovery:applied' : 'lost-reply-recovery:awaiting-explicit-reconcile');
  // Observe settled UI for the exact held operation before taking any action
  // that could repair a lost focus target. Details may have closed on remount.
  const settledStatus = nativePage.locator('form').filter({
    has: page.getByRole('heading', { name: 'New Conversation', exact: true, includeHidden: true })
  }).locator('[role="status"]').filter({ hasText: lost.logicalOperationId });
  await settledStatus.waitFor({ state: 'attached', timeout: 30_000 });
  await assertKeyboardFocus(page);
  await openTopicDetails(nativePage, press);
  await announced(creation, lost.logicalOperationId);
  assert.equal(await createButton().isDisabled(), true);
  await complete('unknown-creation');

  let recovered;
  if (await unknown.isVisible()) {
    const pending = conversations.watch(recoveryMethod('reconcile'), { operationId: lost.logicalOperationId });
    await press(creation.getByRole('button', { name: 'Check creation outcome', exact: true }));
    recovered = await appliedReceipt(pending, lost);
    assert.deepEqual(recovered.input, { schemaVersion: 1, topicId: fixture.topicId, logicalOperationId: lost.logicalOperationId });
  } else {
    assert.deepEqual(inspection?.input, { schemaVersion: 1, topicId: fixture.topicId });
    assert.equal(inspection?.response?.ok, true);
    assert.equal(inspection?.response?.payload?.schemaVersion, 1);
    assert.equal(inspection?.response?.payload?.status, 'applied');
    assert.equal(inspection.response.payload.requestId, inspection.id);
    assert.equal(returnedReceipt?.status, 'applied');
    assert.equal(returnedReceipt?.topicId, fixture.topicId);
    assert.equal(returnedReceipt?.logicalOperationId, lost.logicalOperationId);
    assert.equal(returnedReceipt?.referenceId, lost.referenceId);
    const confirmed = unwrap(await requestAuthenticatedGateway({
      gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method: recoveryMethod('reconcile'),
      params: { schemaVersion: 1, topicId: fixture.topicId, logicalOperationId: lost.logicalOperationId },
      scopes: ['operator.read', 'operator.write'], signal,
    }));
    assert.equal(confirmed.status, 'applied');
    assert.equal(confirmed.topicId, fixture.topicId);
    assert.equal(confirmed.logicalOperationId, lost.logicalOperationId);
    assert.equal(confirmed.referenceId, lost.referenceId);
    recovered = confirmed;
  }
  assert.equal(recovered.referenceId, lost.referenceId);
  const recoveredTarget = await exactConversation(lost.referenceId, 3);
  await press(creation.getByRole('button', { name: 'Open created Conversation', exact: true }));
  await verifyChat(recoveredTarget);
  await returnFromChat();
  await openTopicDetails(nativePage, press);
  await acknowledge(recovered);
  assert.equal(interrupted.sends, 1, 'Check/open/acknowledge must never submit another create');

  const originalConfig = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
  const nativeIdentities = async () => {
    const result = await gatewayRead('sessions.list', { agentId: 'main', limit: 100, offset: 0, includeGlobal: true, includeUnknown: true, archived: 'all' });
    assert.equal(result.hasMore, false); assert.equal(result.totalCount, result.sessions.length);
    return result.sessions.map(({ key, sessionId }) => ({ key, sessionId })).sort((a, b) => a.key.localeCompare(b.key));
  };
  const retainedSessions = await nativeIdentities();
  const retainedTopic = await gatewayRead('command-center.v1.topics.get', { schemaVersion: 1, topicId: fixture.topicId });
  // Real Note reads refresh source observation timestamps, not ownership or
  // content. Retain every other public field, including locator generations.
  const withoutObservationTimes = topic => ({ ...topic,
    sourceReferences: topic.sourceReferences.map(({ updatedAt, ...reference }) => reference)
  });
  for (const state of ['source-unavailable', 'permission-refused']) {
    progress(`${state}:started`);
    // Change only the supported isolated plugin configuration. This is source
    // availability / plugin write-grant refusal, not operator-profile revocation.
    await press(button('All Topics'));
    await nativePage.getByRole('heading', { name: 'Topics', exact: true }).waitFor();
    const config = structuredClone(originalConfig);
    const plugin = config.plugins.entries['command-center'].config;
    if (state === 'source-unavailable') plugin.sourceCapabilities = { ...plugin.sourceCapabilities, sessions: false };
    else plugin.controlUiGrant = false;
    await writeFile(world.manifest.configPath, `${JSON.stringify(config)}\n`);
    progress(`${state}:restart-started`);
    host = await restartHost();
    progress(`${state}:restart-launched`);
    await ready(async () => {
      try { const catalog = await gatewayRead('plugins.controlUi.list', {}); return catalog.plugins?.some(row => row.pluginId === 'command-center' && row.revision === native.revision); }
      catch { signal.throwIfAborted(); return false; }
    }, 90_000);
    progress(`${state}:catalog-ready`);
    const status = await gatewayRead('command-center.v1.sources.status');
    assert.equal(status.mode, 'degraded');
    assert.equal(status.unavailableCapabilities.includes('sessions'), state === 'source-unavailable');
    assert.equal(status.unavailableCapabilities.includes('control-ui-grant'), state === 'permission-refused');
    bindPage(await reopenPage(page));
    progress(`${state}:page-reopened`);
    await nativePage.getByRole('heading', { name: 'Topics', exact: true }).waitFor();
    await announced(nativePage, /Degraded · some capabilities are unavailable/u);
    await openNotes();
    if (state === 'source-unavailable') {
      announcements.push(await verifyNativeUnavailableChatDestination(nativePage));
      assert.equal(await chatPane.count(), 0);
    }
    await readNote();
    progress(`${state}:note-read`);
    const currentNotes = await gatewayRead('command-center.v1.notes.browse', { schemaVersion: 1, topicId: fixture.topicId, offset: 0, limit: 50 });
    assert.equal(currentNotes.notes.length, 1);
    assert.equal(currentNotes.notes[0].sourceReference.referenceId, originalNote.sourceReference.referenceId);
    assert.equal(currentNotes.notes[0].revision, originalNote.revision);
    await openTopicDetails(nativePage, press);
    if (state === 'source-unavailable') {
      assert.equal(await creation.count(), 0);
      assert.equal(await button('Create Conversation').count(), 0);
      assert.equal(await chatPane.count(), 0);
    } else {
      await announced(creation, /unavailable|recovery|write access|refused/iu);
      assert.equal(await createButton().isDisabled(), true);
      progress('permission-refused:disabled-form-confirmed');
      const inspection = conversations.watch(recoveryMethod('inspect'));
      await press(creation.getByRole('button', { name: 'Refresh creation status', exact: true }));
      const { input, response } = await observedResponse(inspection);
      assert.deepEqual(input, { schemaVersion: 1, topicId: fixture.topicId });
      assert.equal(response.ok, false);
      assert.equal(response.error?.code, 'capability-unavailable');
      assert.equal(response.error?.details?.schemaVersion, 1);
      assert.equal(response.error?.details?.requestId, response.id);
      progress('permission-refused:native-denial-received');
      // The native Gateway exposes its bounded source capability refusal.
      // Authentication still leaves the held create unavailable.
      await announced(creation, /^Creation status is unavailable\./u);
      await announced(creation, /The requested authoritative source capability is unavailable\./u);
      progress('permission-refused:native-denial-announced');
      assert.equal(await createButton().isDisabled(), true);
      await ready(() => creation.getByRole('button', { name: 'Refresh creation status', exact: true }).isEnabled());
    }
    const beforeRefusal = await gatewayRead('command-center.v1.topics.get', { schemaVersion: 1, topicId: fixture.topicId });
    assert.deepEqual(withoutObservationTimes(beforeRefusal.topic), withoutObservationTimes(retainedTopic.topic), 'Capability changes must preserve the existing Topic identity and revision');
    const refusal = await fetchJsonWithDeadline(`${world.gateway.url}${actionPath}`, {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${world.gatewayCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, action: 'conversations.create', topicId: fixture.topicId, expectedRevision: retainedTopic.topic.revision, logicalOperationId: randomUUID(), label: 'Fictional refused keyboard creation' })
    }, { label: `native keyboard ${state} authenticated refusal`, timeoutMs: 30_000 });
    assert.equal(refusal.parseError, undefined); assert.equal(refusal.response.status, 422);
    assert.equal(refusal.body.code, 'capability-unavailable');
    if (state === 'permission-refused') assert.equal(refusal.body.message, 'Control UI grant is unavailable.');
    assert.deepEqual(await nativeIdentities(), retainedSessions, 'Refused creation must not leave an unattached native Session');
    // Source observation timestamps may advance on the earlier real Note read;
    // the refused command itself must leave the complete current projection alone.
    assert.deepEqual(await gatewayRead('command-center.v1.topics.get', { schemaVersion: 1, topicId: fixture.topicId }), beforeRefusal);
    await press(button('Source'));
    const authoritativeSource = nativePage.getByRole('region', { name: 'Note source', exact: true });
    await authoritativeSource.filter({ hasText: fixture.noteText.trim() }).waitFor();
    assert.equal(await authoritativeSource.textContent(), fixture.noteText);
    await press(button('Reading'));
    await complete(state);
  }
  assert.equal(states.length, 8); assert.equal(new Set(states).size, 8);
  assert.ok(announcements.length >= 8);
  return keyboardEvidence();
}
