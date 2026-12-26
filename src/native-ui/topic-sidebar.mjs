import { createNativeTopicNavigation } from './topic-navigation.mjs';
import { mountTopicConversationDialog } from './topic-creation-dialog.mjs';
import { mountTopicPage } from './topic-page.mjs';
import { createNativeState } from './mutations.mjs';
import { readTopicDirectory, topicSourceAvailable } from './topic-source-availability.mjs';

const liveChats = entry => entry.topic.paraCategory !== 'archive' && topicSourceAvailable(entry.topic, 'session')
  ? entry.conversations.filter(row => !row.availability) : [];

/** Presentation outlives a Session-scoped mount, never its plugin activation.
 * A retained projection may render during revalidation, but grants no authority. */
export function createTopicSidebarState(signal) {
  const state = { expandedTopics: new Set(), collapsedCategories: new Set(['project', 'area', 'resource', 'archive']), inboxOpen: false, nativeOpen: false, scrollTop: null, focusKey: null, active: !signal?.aborted,
    topicProjection: null, expandedTopicActions: new Set(), selection: null,
    retire() { state.active = false; state.expandedTopics.clear(); state.collapsedCategories.clear(); state.expandedTopicActions.clear(); state.inboxOpen = false; state.nativeOpen = false; state.scrollTop = null; state.focusKey = null; state.topicProjection = null; state.selection = null; signal?.removeEventListener('abort', state.retire); } };
  signal?.addEventListener('abort', state.retire, { once: true });
  return state;
}

/** PARA is presentation only; exact Topic references remain the authority. */
export function mountTopicSidebar(container, context, viewState = createTopicSidebarState(), creationState = createNativeState(context.signal), {
  mountShell, mountDirectory, mountWorkspace = mountTopicPage, readInitialTopics
} = {}) {
  const { host } = context;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, host.signal, lifetime.signal]);
  const document = container.ownerDocument;
  let activeContext = context;
  let presented = context.presented;
  let generation = 0;
  const authorityRevision = () => JSON.stringify([host.connection.connected, host.connection.canRead, host.connection.canWrite, host.connection.assistantAgentId]);
  let observedAuthority = authorityRevision();
  let defaultView;
  let destination;
  let topicRows = viewState.topicProjection?.authority === observedAuthority ? viewState.topicProjection.rows : [];
  let verifiedGeneration = -1;
  let assignments = null;
  let inboxRequest;
  let catalogUnavailable = false;
  let selectedBinding;
  let assignmentFailures = 0;
  let renderedSnapshot = '';
  const { expandedTopics, collapsedCategories } = viewState;
  let hasRendered = false;
  let pendingScroll;
  const mountId = Symbol();
  let deferredRefresh;
  let cancelDeferredRefresh;
  const paraId = `topic-para-${crypto.randomUUID()}`;
  const assignmentOperations = new Map();
  const assignmentPickers = [];
  let creationDialog;
  let closeFiles;
  let disposeDirectory;
  const dialogContainer = document.createElement('div');
  const navigation = createNativeTopicNavigation({ signal, get connection() { return host.connection; }, request: (method, params) => host.request(method, params), sessions: host.sessions, ui: host.ui });
  const refresh = document.createElement('button'); refresh.type = 'button'; refresh.textContent = 'Refresh Topic workspace';
  const status = document.createElement('p'); status.setAttribute('role', 'status');
  const projection = document.createElement('nav'); projection.setAttribute('aria-label', 'Topics and Conversations');
  const native = document.createElement('details'); native.setAttribute('aria-label', 'All native conversations');
  native.open = viewState.nativeOpen;
  const nativeSummary = document.createElement('summary'); nativeSummary.textContent = 'All conversations'; native.append(nativeSummary);
  // Keep host-native conversation rendering in its own mount. The optional
  // pagination control must not become part of, or be removed by, that view.
  const nativeMount = document.createElement('div'); native.append(nativeMount);
  const header = document.createElement('div'); header.className = 'topic-sidebar-header';
  const title = document.createElement('span'); title.textContent = 'Topics';
  refresh.textContent = '↻'; refresh.setAttribute('aria-label', 'Refresh Topic workspace'); refresh.title = 'Refresh Topics';
  header.append(title, refresh);
  const styles = document.createElement('style');
  styles.textContent = `
    .topic-sidebar { overflow-anchor:none; font:inherit; font-size:13px; color:var(--text,inherit); padding:4px 8px; }
    .topic-sidebar [hidden] { display:none !important; }
    .topic-sidebar-header { display:flex; align-items:center; justify-content:space-between; gap:6px; padding:2px 8px; font-weight:650; }
    .topic-sidebar .topic-options { position:relative; }
    .topic-sidebar .topic-options > summary { justify-content:center; min-inline-size:40px; font-size:18px; }
    .topic-sidebar .topic-options > summary::before { display:none; }
    .topic-sidebar .topic-options > div { position:absolute; inset-inline-end:0; z-index:2; inline-size:max-content; max-inline-size:200px; padding:4px; border:1px solid var(--border,currentColor); border-radius:8px; background:var(--card,var(--bg,Canvas)); }
    .topic-sidebar .topic-options button { display:block; inline-size:100%; }
    .topic-sidebar button, .topic-sidebar summary { font:inherit; color:inherit; cursor:pointer; border:0; background:transparent; border-radius:var(--radius-md,6px); box-sizing:border-box; min-height:30px; padding:6px 8px; text-align:start; }
    .topic-sidebar button:hover, .topic-sidebar summary:hover { background:var(--bg-hover,color-mix(in srgb,currentColor 8%,transparent)); }
    .topic-sidebar :is(button,summary,select):focus-visible { outline:2px solid var(--accent,currentColor); outline-offset:-2px; }
    .topic-sidebar button[aria-current] { background:var(--bg-accent,color-mix(in srgb,currentColor 12%,transparent)); font-weight:600; }
    .topic-sidebar nav > section { margin:4px 0; }
    .topic-sidebar h2 { margin:0; font:inherit; font-size:11px; font-weight:600; color:var(--muted,inherit); }
    .topic-sidebar h2 > button { width:100%; display:flex; gap:6px; align-items:center; text-transform:uppercase; letter-spacing:.04em; }
    .topic-sidebar h2 > button::before { content:''; inline-size:5px; block-size:5px; border-inline-end:1px solid; border-block-end:1px solid; transform:rotate(-45deg); transition:transform .1s; }
    .topic-sidebar h2 > button[aria-expanded=true]::before { transform:rotate(45deg); }
    .topic-sidebar ul { list-style:none; margin:0; padding:0; }
    .topic-sidebar .topic-para-body { padding-inline-start:12px; }
    .topic-sidebar .topic-entry { display:grid; grid-template-columns:minmax(0,1fr); align-items:center; }
    .topic-sidebar .topic-entry-children { grid-column:1 / -1; padding-inline-start:8px; border-inline-start:1px solid var(--border,color-mix(in srgb,currentColor 12%,transparent)); margin-inline-start:22px; }
    .topic-sidebar .topic-toggle::before { content:''; display:inline-block; inline-size:5px; block-size:5px; margin-inline:4px 13px; border-inline-end:1px solid; border-block-end:1px solid; transform:rotate(-45deg); }
    .topic-sidebar .topic-entry[data-expanded=true] > .topic-toggle::before { transform:rotate(45deg); }
    .topic-sidebar li button { display:block; width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .topic-sidebar summary { list-style:none; display:flex; align-items:center; gap:6px; }
    .topic-sidebar summary::-webkit-details-marker { display:none; }
    .topic-sidebar summary::before { content:''; flex:none; inline-size:5px; block-size:5px; border-inline-end:1px solid; border-block-end:1px solid; transform:rotate(-45deg); }
    .topic-sidebar details[open] > summary::before { transform:rotate(45deg); }
    .topic-sidebar p { font-size:12px; line-height:1.4; margin:4px 8px; color:var(--muted,inherit); }
    .topic-sidebar p:empty { display:none; }
    .topic-sidebar .topic-empty { font-size:12px; margin:4px 8px 8px; color:var(--muted,inherit); }
    .topic-sidebar .topic-tools { display:grid; grid-template-columns:max-content minmax(0,1fr); align-items:start; gap:2px; }
    .topic-sidebar .topic-tools button { width:auto; max-width:100%; white-space:normal; overflow-wrap:anywhere; font-size:12px; color:var(--muted,inherit); }
    .topic-sidebar .topic-tools summary { width:fit-content; font-size:12px; color:var(--muted,inherit); }
    .topic-sidebar [data-topic-catalog-action][aria-disabled=true] { cursor:default; }
    .topic-sidebar .topic-general { display:block; width:100%; }
    .topic-sidebar > details { margin-top:8px; border-top:1px solid var(--border,color-mix(in srgb,currentColor 12%,transparent)); }
    .topic-sidebar select { max-width:100%; font:inherit; background:var(--bg,transparent); color:inherit; border:1px solid var(--border,currentColor); border-radius:6px; padding:5px; }
    @media (pointer:coarse) {
      .topic-sidebar :is(button,summary,select) { min-height:44px; min-inline-size:44px; }
      .topic-sidebar .topic-options > summary { min-inline-size:44px; }
      .topic-sidebar li button { white-space:normal; overflow-wrap:anywhere; }
    }
    @media (prefers-reduced-motion:reduce) { .topic-sidebar h2 > button::before { transition:none; } }
  `;
  const shellContents = { styles, header, status, projection, native, dialogContainer };
  let disposeShell;
  if (mountShell) disposeShell = mountShell(container, shellContents);
  else {
    const shell = document.createElement('div'); shell.className = 'topic-sidebar';
    shell.append(header, status, projection, native); container.replaceChildren(styles, shell, dialogContainer);
  }

  // The host owns the scroll region. Locate it by scrolling behavior, not a
  // private host selector; a replacement can also be mounted through a shadow root.
  const parentElement = node => node.parentElement ?? node.getRootNode().host;
  let scrollRegion = container instanceof HTMLElement ? container : container.host;
  while (scrollRegion && scrollRegion !== document.body && !/^(auto|scroll)$/u.test(getComputedStyle(scrollRegion).overflowY)) scrollRegion = parentElement(scrollRegion);
  if (scrollRegion === document.body) scrollRegion = null;
  const activeElement = () => { let node = document.activeElement; while (node?.shadowRoot?.activeElement) node = node.shadowRoot.activeElement; return node; };
  function rememberView() {
    if (!viewState.active || !hasRendered) return;
    for (const entry of projection.querySelectorAll('[data-topic-id]')) {
      if (entry.dataset.expanded === 'true') expandedTopics.add(entry.dataset.topicId); else expandedTopics.delete(entry.dataset.topicId);
    }
    viewState.nativeOpen = native.open;
    rememberScroll();
    const focused = activeElement();
    viewState.focusKey = projection.contains(focused) ? focused?.getAttribute('data-topic-control-key') : null;
  }
  signal.addEventListener('abort', rememberView, { once: true });
  function rememberScroll() {
    if (!scrollRegion || !hasRendered || !viewState.active || scrollRegion.scrollTop === pendingScroll?.applied) return;
    pendingScroll = undefined;
    viewState.scrollTop = scrollRegion.scrollTop;
  }
  scrollRegion?.addEventListener('scroll', rememberScroll, { signal });
  native.addEventListener('toggle', () => { if (!signal.aborted && viewState.active) viewState.nativeOpen = native.open; }, { signal });

  const current = generationId => !signal.aborted && presented && host.connection.connected && host.connection.canRead && generationId === generation;
  const button = (label, action) => { const value = document.createElement('button'); value.type = 'button'; value.textContent = label; value.addEventListener('click', action, { signal }); return value; };
  const catalogButton = (label, action) => {
    const value = button(label, () => { if (current(verifiedGeneration) && observedAuthority === authorityRevision()) action(); });
    value.dataset.topicCatalogAction = '';
    if (!current(verifiedGeneration)) value.setAttribute('aria-disabled', 'true');
    return value;
  };
  const unwrap = value => value?.result ?? value;
  const selectedSessionId = () => activeContext.props.sessions?.find(row => row.key === activeContext.props.sessionKey)?.sessionId
    ?? host.sessions.rows?.find(row => row.key === activeContext.props.sessionKey)?.sessionId;
  async function resolveSelectedBinding(sessionKey) {
    if (selectedSessionId() || !sessionKey?.startsWith('agent:') || sessionKey === activeContext.props.mainSessionKey) return null;
    try {
      const value = unwrap(await host.request('command-center.v1.sessions.topic-context', { schemaVersion: 1, sessionKey }));
      if (value?.status !== 'bound' || value.sessionKey !== sessionKey ||
          [value.topicId, value.referenceId, value.sessionId].some(id => typeof id !== 'string' || !id)) return null;
      const { topicId, referenceId, sessionId } = value;
      return { sessionKey, topicId, referenceId, sessionId };
    } catch { return null; }
  }
  const allTopics = () => [...Object.values(destination?.activeGroups ?? {}).flat(), ...(destination?.recovery ?? [])]
    .filter((topic, index, rows) => topic?.lifecycle === 'active' && topicSourceAvailable(topic, 'session') && rows.findIndex(candidate => candidate.topicId === topic.topicId) === index);
  const visibleTopics = () => [...allTopics(), ...(destination?.recovery ?? []).filter(topic => topic?.lifecycle === 'active'), ...(destination?.archived ?? []).filter(topic => topic?.lifecycle === 'active' && topic.paraCategory === 'archive')]
    .filter((topic, index, rows) => rows.findIndex(candidate => candidate.topicId === topic.topicId) === index);
  const eligibleSessions = () => (activeContext.props.sessions ?? []).filter(row => {
    const main = activeContext.props.mainSessionKey;
    return row && typeof row.key === 'string' && row.key !== main && row.archived !== true && row.createdVia !== 'cron' && row.createdVia !== 'run' && typeof row.sessionId === 'string' && row.updatedAt != null && (row.status === undefined || row.status === null || row.status === 'open');
  });
  const unavailableHistoryCatalog = error => /authoritative source capability is unavailable/i.test(String(error?.message ?? error));
  // Host props are structured-cloned between renders. Compare the values this
  // sidebar actually owns instead of object identity, so a no-op host update
  // cannot replace the focused native Conversation control.
  const contextRevision = value => JSON.stringify({
    presented: value.presented === true,
    sessionKey: value.props.sessionKey ?? null,
    mainSessionKey: value.props.mainSessionKey ?? null,
    nativeSessionsHaveMore: value.props.nativeSessionsHaveMore === true,
    canLoadMore: typeof value.props.loadMoreNativeSessions === 'function',
    selectedSessionId: value.props.sessions?.find(row => row?.key === value.props.sessionKey)?.sessionId ?? null,
    sessions: viewState.inboxOpen ? (value.props.sessions ?? []).map(row => row && ({ key: row.key ?? null, sessionId: row.sessionId ?? null,
      updatedAt: row.updatedAt ?? null, status: row.status ?? null, archived: row.archived === true, createdVia: row.createdVia ?? null,
      displayName: row.displayName ?? null, title: row.title ?? null })) : null
  });

  async function browseTopic(topic, generationId) {
    const archived = topic.paraCategory === 'archive';
    const [conversationResponse, historyResponse] = await Promise.all([
      archived ? null : host.request('command-center.v1.sessions.browse', { schemaVersion: 1, topicId: topic.topicId, includeClosed: false }),
      host.request('command-center.v1.histories.list', { schemaVersion: 1, topicId: topic.topicId }).catch(error => {
        // Histories are optional for an active Topic. Their unavailable source
        // must not hide its exact Primary and linked native Conversations, but
        // it must stay visible as unavailable rather than being misrepresented
        // as a Topic with no preserved history.
        if (unavailableHistoryCatalog(error)) return { result: { histories: [] }, unavailable: true };
        throw error;
      })
    ]);
    if (!current(generationId)) return null;
    const catalog = unwrap(conversationResponse);
    const conversations = archived ? [] : catalog?.conversations;
    const histories = unwrap(historyResponse);
    if ((!archived && catalog?.topicId !== topic.topicId) || !Array.isArray(conversations) || !Array.isArray(histories?.histories)) throw new Error(`The exact Conversation catalog for ${topic.name} is unavailable.`);
    const active = conversations.filter(row => row?.status === 'open' && typeof row.referenceId === 'string' && typeof row.sessionId === 'string');
    const primary = active.filter(row => row.isPrimary === true);
    if (active.length && primary.length !== 1) throw new Error(`The exact Main conversation for ${topic.name} is unavailable.`);
    const seen = new Set();
    for (const row of active) { const identity = `${row.referenceId}\u0000${row.sessionId}`; if (seen.has(identity)) throw new Error(`The exact Conversation catalog for ${topic.name} is unavailable.`); seen.add(identity); }
    return {
      topic,
      conversations: [...primary, ...active.filter(row => row.isPrimary !== true).sort((left, right) => String(left.displayName ?? '').localeCompare(String(right.displayName ?? '')) || left.referenceId.localeCompare(right.referenceId))],
      histories: histories.histories.filter(row => row?.topicId === topic.topicId && row?.readOnly === true && typeof row.historyId === 'string' && typeof row.title === 'string').sort((left, right) => left.title.localeCompare(right.title) || left.historyId.localeCompare(right.historyId)),
      historyUnavailable: historyResponse?.unavailable === true
    };
  }

  async function readTopicRow(topic, generationId) {
    try { return await browseTopic(topic, generationId); }
    catch (error) { return { topic, conversations: [], histories: [], error }; }
  }

  // Only General can skip discovery by session ID. A selected or deep-linked
  // Conversation must still reveal its exact Topic, even in a closed category.
  const pendingRows = new WeakMap();
  async function revealCategories(generationId) {
    const active = () => current(generationId) && verifiedGeneration === generationId && observedAuthority === authorityRevision();
    if (!active()) return;
    // Finish any deferred reads before mounting Inbox assignment controls so
    // a later category response cannot replace a pending assignment picker.
    const needed = topicRows.filter(row => row.deferred && (viewState.inboxOpen || !collapsedCategories.has(row.topic.paraCategory)));
    if (!needed.length) return;
    const rows = await Promise.all(needed.map(row => {
      if (!pendingRows.has(row)) pendingRows.set(row, readTopicRow(row.topic, generationId));
      return pendingRows.get(row);
    }));
    if (!active()) return;
    for (const [index, row] of needed.entries()) Object.assign(row, rows[index], { deferred: false });
    render();
  }

  function assignmentView(generationId) {
    // Inbox is an admission result, not a list of candidates. A bound or
    // unknown Conversation stays out until its authoritative membership is known.
    const verified = assignments;
    const active = () => viewState.inboxOpen && assignments === verified && current(generationId) && current(verifiedGeneration) && observedAuthority === authorityRevision();
    const rows = verified && active() ? eligibleSessions().filter(row => verified.get(row.key) === 'unbound') : [];
    const body = document.createElement('div'); body.id = `${paraId}-inbox`; body.hidden = !viewState.inboxOpen;
    const label = verified && !assignmentFailures ? `Inbox / Unassigned (${rows.length})` : 'Inbox / Unassigned';
    const disclosure = button(label, () => {
      viewState.inboxOpen = !viewState.inboxOpen;
      clearInbox();
      render();
      if (viewState.inboxOpen) void loadInbox(verifiedGeneration);
    });
    disclosure.setAttribute('aria-expanded', String(viewState.inboxOpen)); disclosure.setAttribute('aria-controls', body.id);
    disclosure.setAttribute('data-topic-control-key', 'inbox');
    const noResults = assignmentFailures ? 'No verified unassigned conversations' : 'No unassigned conversations';
    const pending = catalogUnavailable ? 'Inbox is unavailable. Refresh the Topic workspace to try again.' : 'Checking unassigned conversations…';
    const empty = rows.length ? '' : verified ? noResults : pending;
    if (assignmentFailures) {
      const warning = document.createElement('p');
      warning.setAttribute('role', 'status');
      warning.textContent = `${assignmentFailures} native Conversation membership check${assignmentFailures === 1 ? '' : 's'} is unavailable; only verified unassigned Conversations appear in Inbox.`;
      body.append(warning);
    }
    const operationStatus = document.createElement('p');
    operationStatus.setAttribute('role', 'status');
    if (rows.length) body.append(operationStatus);
    const entries = rows.map(row => {
      const name = row.displayName || row.title || row.key;
      const chat = catalogButton('Open Chat', () => { if (active()) { creationDialog?.cancel(); host.sessions.open({ sessionKey: row.key }); } });
      const targetLabel = document.createElement('label'); targetLabel.textContent = `Assign ${name} to Topic`;
      const options = allTopics().map(topic => ({ value: topic.topicId, label: topic.name, description: `${topic.paraCategory} · ${topic.topicId}` }));
      let selectedTopicId = '';
      let assigning = false;
      const selection = document.createElement('p'); selection.textContent = 'Choose a Topic before assigning.';
      const assign = button('Assign to Topic', () => void (async () => {
        const target = allTopics().find(topic => topic.topicId === selectedTopicId);
        if (!target || !active() || !host.connection.canWrite || assigning) return;
        assigning = true;
        assign.disabled = true; operationStatus.textContent = 'Assigning exact Conversation…';
        const operationKey = `${target.topicId}\u0000${row.key}\u0000${row.sessionId}\u0000${row.updatedAt}`;
        const input = assignmentOperations.get(operationKey) ?? Object.freeze({ schemaVersion: 1, logicalOperationId: crypto.randomUUID(), topicId: target.topicId, expectedTopicRevision: target.revision, sessionKey: row.key, expectedSessionId: row.sessionId, expectedSessionRevision: String(row.updatedAt), expectedMembership: 'unassigned' });
        const { logicalOperationId } = input;
        const requestAuthority = authorityRevision();
        assignmentOperations.set(operationKey, input);
        try {
          const result = unwrap(await host.request('command-center.v1.sessions.assign-topic', input));
          if (!['applied', 'replayed'].includes(result?.status ?? '') || result?.logicalOperationId !== logicalOperationId || result?.referenceId !== `conversation-assignment:${logicalOperationId}` || result?.topicId !== target.topicId || result?.sessionKey !== row.key || result?.sessionId !== row.sessionId) throw new Error('The exact Topic assignment did not return an authoritative receipt.');
          if (assignmentOperations.get(operationKey) !== input) return;
          assignmentOperations.delete(operationKey);
          if (active()) operationStatus.textContent = `Assigned to ${target.name}.`;
          // The write can settle after Inbox closes or its rows are rebuilt.
          // Refresh the current mount, while the retired row stays inactive.
          if (current(generation) && observedAuthority === requestAuthority && authorityRevision() === requestAuthority) await load();
        } catch (error) { if (active()) operationStatus.textContent = host.redact(error?.message || 'Topic assignment outcome is unavailable.'); }
        finally { assigning = false; if (active()) assign.disabled = !host.connection.canWrite || !allTopics().some(topic => topic.topicId === selectedTopicId); }
      })());
      assign.disabled = true;
      const choose = value => {
        selectedTopicId = active() && allTopics().some(topic => topic.topicId === value) ? value : '';
        const target = allTopics().find(topic => topic.topicId === selectedTopicId);
        selection.textContent = target ? `Selected Topic: ${target.name} (${target.paraCategory} · ${target.topicId})` : 'Choose a Topic before assigning.';
        assign.disabled = !target || !host.connection.canWrite || assigning;
      };
      if (typeof host.components?.mountSelectPicker === 'function') {
        const picker = document.createElement('div'); targetLabel.append(picker);
        assignmentPickers.push(host.components.mountSelectPicker(picker, { options: [{ value: '', label: 'Choose a Topic…' }, ...options], value: '', searchable: true,
          accessibleLabel: targetLabel.textContent, disabled: !host.connection.canWrite, onSelect: choose }));
      } else {
        const select = document.createElement('select');
        for (const option of [{ value: '', label: 'Choose a Topic…' }, ...options]) {
          const node = document.createElement('option'); node.value = option.value; node.textContent = option.description ? `${option.label} (${option.description})` : option.label; select.append(node);
        }
        select.disabled = !host.connection.canWrite;
        select.addEventListener('change', () => choose(select.value), { signal }); targetLabel.append(select);
      }
      return { name, chat, targetLabel, selection, assign };
    });
    return { body, disclosure, empty, entries };
  }

  const publishNavigationError = error => { if (!signal.aborted && error?.name !== 'AbortError') status.textContent = host.redact(error.message); };
  async function openConversation(entry, conversation) {
    creationDialog?.cancel();
    await navigation.open({ topicId: entry.topic.topicId, referenceId: conversation.referenceId, expectedSessionId: conversation.sessionId });
  }
  function openOverview(entry) {
    creationDialog?.cancel();
    navigation.cancel();
    host.navigation.openPage({ id: 'topic', params: { topicId: entry.topic.topicId } });
  }
  function openTopicFiles(entry, returnFocusTarget) {
    creationDialog?.cancel();
    navigation.cancel();
    closeFiles?.();
    const content = document.createElement('div');
    const reader = document.createElement('div');
    reader.style.cssText = 'block-size:65dvh;min-inline-size:0';
    const lifetime = new AbortController();
    const readerSignal = AbortSignal.any([signal, lifetime.signal]);
    let dialog;
    let page;
    const close = () => {
      if (closeFiles !== close) return;
      closeFiles = undefined;
      lifetime.abort();
      page?.dispose();
      dialog?.dispose();
    };
    closeFiles = close;
    content.append(reader, button('Close Files', close));
    try {
      dialog = host.components.mountDialog(dialogContainer, {
        label: `Files for ${entry.topic.name}`, content, returnFocusTarget, style: '--openclaw-modal-width:52rem',
        onCancel: () => { close(); return false; }
      });
      page = mountWorkspace(reader, { ...activeContext, signal: readerSignal, props: { topicId: entry.topic.topicId } }, creationState, { panel: true, docked: true, useNativeExplorer: false });
    } catch (error) {
      close();
      publishNavigationError(error);
    }
  }
  const collapseAllTopics = () => { for (const category of ['project', 'area', 'resource', 'archive']) collapsedCategories.add(category); expandedTopics.clear(); renderedSnapshot = ''; render({ preserveDomExpansion: false }); };
  const expandAllTopics = () => { for (const category of ['project', 'area', 'resource', 'archive']) collapsedCategories.delete(category); for (const entry of topicRows) expandedTopics.add(entry.topic.topicId); renderedSnapshot = ''; render({ preserveDomExpansion: false }); void revealCategories(verifiedGeneration); };
  const options = document.createElement('details'); options.className = 'topic-options';
  const optionsToggle = document.createElement('summary'); optionsToggle.textContent = '⋯'; optionsToggle.setAttribute('aria-label', 'Topic options');
  const closeOptions = () => { options.open = false; optionsToggle.focus({ preventScroll: true }); };
  const collapseAll = button('Collapse all Topics', () => { collapseAllTopics(); closeOptions(); });
  const expandAll = button('Expand all Topics', () => { expandAllTopics(); closeOptions(); });
  const headerActions = document.createElement('div'); headerActions.append(collapseAll, expandAll, refresh);
  refresh.textContent = 'Refresh Topics'; options.append(optionsToggle, headerActions); header.replaceChildren(title, options);
  options.addEventListener('keydown', event => { if (options.open && event.key === 'Escape') { event.preventDefault(); closeOptions(); } }, { signal });

  function clearDirectory() {
    disposeDirectory?.();
    disposeDirectory = undefined;
    projection.replaceChildren();
  }

  function renderDirectory(general, inbox, categories) {
    const fragment = document.createDocumentFragment();
    const paragraph = value => { const node = document.createElement('p'); node.textContent = value; return node; };
    const list = items => {
      const group = document.createElement('ul');
      for (const item of items) {
        const row = document.createElement('li');
        row.append(item);
        group.append(row);
      }
      return group;
    };
    const generalSection = document.createElement('section');
    if (general) generalSection.append(general);
    const inboxSection = document.createElement('section');
    const inboxHeading = document.createElement('h2');
    inboxHeading.append(inbox.disclosure);
    inboxSection.append(inboxHeading, inbox.body);
    if (inbox.empty) inbox.body.append(paragraph(inbox.empty));
    else inbox.body.append(list(inbox.entries.map(entry => {
      const row = document.createDocumentFragment();
      const name = document.createElement('strong'); name.textContent = entry.name;
      row.append(name, document.createElement('br'), entry.chat, paragraph('No Topic assigned.'), entry.targetLabel, entry.selection, entry.assign);
      return row;
    })));
    fragment.append(generalSection, inboxSection);
    for (const { body, disclosure, entries, empty } of categories) {
      const section = document.createElement('section');
      const heading = document.createElement('h2');
      heading.append(disclosure);
      section.append(heading, body);
      if (empty) {
        const message = paragraph(empty); message.className = 'topic-empty';
        body.append(message);
      } else {
        for (const { children, notices, chats, chatListLabel, actions } of entries) {
          children.append(...notices.map(paragraph));
          if (chats.length) {
            const group = list(chats); group.setAttribute('aria-label', chatListLabel);
            children.append(group);
          }
          children.append(actions);
        }
        body.append(list(entries.map(entry => entry.details)));
      }
      fragment.append(section);
    }
    projection.append(fragment);
  }

  function render({ preserveDomExpansion = true } = {}) {
    const focusedKey = activeElement()?.getAttribute?.('data-topic-control-key') ?? (!hasRendered ? viewState.focusKey : null);
    const selectedKey = activeContext.props.sessionKey;
    const selectedSessionIdValue = selectedSessionId();
    const binding = selectedBinding?.sessionKey === selectedKey ? selectedBinding : null;
    const isSelectedChat = (entry, row) => selectedSessionIdValue
      ? row.sessionId === selectedSessionIdValue
      : entry.topic.topicId === binding?.topicId && row.referenceId === binding.referenceId && row.sessionId === binding.sessionId;
    if (preserveDomExpansion) for (const entry of projection.querySelectorAll('[data-topic-id]')) {
      if (entry.dataset.expanded === 'true') expandedTopics.add(entry.dataset.topicId); else expandedTopics.delete(entry.dataset.topicId);
    }
    if (!viewState.selection || viewState.selection.key !== selectedKey) viewState.selection = { key: selectedKey, revealed: false };
    if (!viewState.selection.revealed) {
      const selectedTopic = topicRows.find(entry => liveChats(entry).some(row => isSelectedChat(entry, row)));
      if (selectedTopic) {
        expandedTopics.add(selectedTopic.topic.topicId);
        collapsedCategories.delete(selectedTopic.topic.paraCategory);
        viewState.selection.revealed = true;
      }
    }
    const inboxSnapshot = viewState.inboxOpen ? { assignments: assignments ? [...assignments] : null, assignmentFailures, catalogUnavailable } : null;
    const snapshot = JSON.stringify({ selectedKey, selectedSessionId: selectedSessionIdValue, expandedTopics: [...expandedTopics].sort(), collapsedCategories: [...collapsedCategories].sort(), main: activeContext.props.mainSessionKey, topics: topicRows.map(entry => ({ id: entry.topic.topicId, revision: entry.topic.revision, name: entry.topic.name, category: entry.topic.paraCategory, lifecycle: entry.topic.lifecycle, deferred: entry.deferred, health: entry.topic.health ?? null, recoveries: entry.topic.recovery?.filter(row => row.state === 'required').map(row => [row.referenceId, row.sourceKind]), error: entry.error?.message ?? null, historyUnavailable: entry.historyUnavailable, conversations: entry.conversations?.map(row => [row.referenceId, row.sessionId, row.status, row.availability, row.displayName, row.isPrimary]), histories: entry.histories?.map(row => [row.historyId, row.title]) })), inbox: inboxSnapshot, more: activeContext.props.nativeSessionsHaveMore === true });
    const renderIdentity = `${generation}:${verifiedGeneration}:${authorityRevision()}:${JSON.stringify(binding)}:${snapshot}`;
    if (renderIdentity === renderedSnapshot) return;
    for (const picker of assignmentPickers.splice(0)) picker.dispose();
    const scrollTop = hasRendered ? scrollRegion?.scrollTop : viewState.scrollTop;
    renderedSnapshot = renderIdentity;
    const main = activeContext.props.mainSessionKey;
    let general;
    if (typeof main === 'string' && main.trim()) { general = button('General', () => { creationDialog?.cancel(); host.sessions.open({ sessionKey: main }); }); general.className = 'topic-general'; general.setAttribute('aria-label', 'Open General'); if (selectedKey === main) general.setAttribute('aria-current', 'page'); }
    const inbox = assignmentView(generation);
    const categories = [];
    for (const [category, label] of [['project', 'Projects'], ['area', 'Areas'], ['resource', 'Resources'], ['archive', 'Archives']]) {
      const body = document.createElement('div'); body.className = 'topic-para-body'; body.id = `${paraId}-${category}`; body.hidden = collapsedCategories.has(category);
      const disclosure = button(label, () => {
        if (collapsedCategories.has(category)) collapsedCategories.delete(category); else collapsedCategories.add(category);
        body.hidden = collapsedCategories.has(category); disclosure.setAttribute('aria-expanded', String(!body.hidden));
        if (!body.hidden) void revealCategories(verifiedGeneration);
      });
      disclosure.setAttribute('aria-label', label); disclosure.setAttribute('aria-expanded', String(!body.hidden)); disclosure.setAttribute('aria-controls', body.id); disclosure.setAttribute('data-topic-control-key', `para:${category}`);
      const entries = topicRows.filter(row => row.topic.paraCategory === category);
      const categoryView = { body, disclosure, entries: [], empty: entries.length ? '' : `No ${label.toLocaleLowerCase()}` };
      categories.push(categoryView);
      if (entries.some(row => row.deferred)) {
        categoryView.empty = 'Loading Topics…';
        body.setAttribute('aria-busy', 'true');
        continue;
      }
      for (const entry of entries) {
        const details = document.createElement('section'); details.className = 'topic-entry'; details.dataset.topicId = entry.topic.topicId;
        const children = document.createElement('div'); children.className = 'topic-entry-children'; children.id = `${paraId}-topic-${entry.topic.topicId}`;
        const required = entry.topic.recovery?.filter(row => row.state === 'required') ?? [];
        const notesRecovering = required.some(row => row.sourceKind === 'note_folder');
        const sessionsRecovering = required.some(row => row.sourceKind === 'session');
        const recoveryLabel = notesRecovering && sessionsRecovering ? 'Sources unavailable' : notesRecovering ? 'Notes unavailable' : sessionsRecovering ? 'Conversations unavailable' : entry.topic.health === 'source-recovery' ? 'Source Recovery required' : null;
        const label = recoveryLabel ? `${entry.topic.name} · ${recoveryLabel}` : entry.error ? `${entry.topic.name} · unavailable` : entry.topic.name;
        const disclosure = button(label, () => setOpen(details.dataset.expanded !== 'true'));
        disclosure.className = 'topic-toggle'; disclosure.title = label;
        disclosure.setAttribute('data-topic-control-key', `topic:${entry.topic.topicId}`);
        disclosure.setAttribute('aria-controls', children.id);
        const setOpen = open => {
          details.dataset.expanded = String(open); children.hidden = !open;
          if (open) expandedTopics.add(entry.topic.topicId); else expandedTopics.delete(entry.topic.topicId);
          disclosure.setAttribute('aria-expanded', String(open));
        };
        details.append(disclosure, children); setOpen(expandedTopics.has(entry.topic.topicId));
        const notices = [];
        if (entry.error && !recoveryLabel) notices.push(host.redact(entry.error.message || `The exact Topic catalog for ${entry.topic.name} is unavailable.`));
        if (notesRecovering) notices.push('Notes require Source Recovery. Independently verified Conversations remain available.');
        if (sessionsRecovering) notices.push('Conversations require Source Recovery.');
        const mainIssue = entry.conversations.find(row => row.isPrimary && row.availability)?.availability;
        if (mainIssue === 'native-archived') notices.push('Main is archived in OpenClaw. Open More → Topic overview → Conversations and history → Archived conversations to review it.');
        else if (mainIssue) notices.push('Main is unavailable. Open Conversations and history in the Topic to review it.');
        const chats = liveChats(entry).map(conversation => {
          const label = conversation.displayName || (conversation.isPrimary ? 'Main' : 'Linked Conversation');
          const control = catalogButton(label, () => void openConversation(entry, conversation).catch(publishNavigationError));
          control.setAttribute('data-topic-control-key', `conversation:${entry.topic.topicId}:${conversation.referenceId}`);
          if (isSelectedChat(entry, conversation)) control.setAttribute('aria-current', 'page');
          control.title = label;
          return control;
        });
        if (!chats.length && !entry.error && !sessionsRecovering) notices.push('No live conversations');
        const more = document.createElement('details');
        const moreLabel = document.createElement('summary'); moreLabel.textContent = 'More';
        moreLabel.setAttribute('aria-label', `More options for ${entry.topic.name}`);
        moreLabel.setAttribute('data-topic-control-key', `more:${entry.topic.topicId}`);
        more.open = viewState.expandedTopicActions.has(entry.topic.topicId);
        more.addEventListener('toggle', () => {
          if (!more.isConnected || signal.aborted) return;
          if (more.open) viewState.expandedTopicActions.add(entry.topic.topicId);
          else viewState.expandedTopicActions.delete(entry.topic.topicId);
        }, { signal });
        const overview = catalogButton('Topic overview', () => openOverview(entry));
        overview.setAttribute('data-topic-control-key', `overview:${entry.topic.topicId}`);
        more.append(moreLabel, overview);
        if (entry.topic.paraCategory !== 'archive' && !sessionsRecovering && entry.conversations.some(row => row.isPrimary && (!row.availability || row.availability === 'native-archived'))) {
          const create = catalogButton('New Conversation', () => {
            if (!current(generation) || !host.connection.canWrite) return;
            creationDialog?.dispose(); navigation.cancel();
            creationDialog = mountTopicConversationDialog(dialogContainer, { host, state: creationState, signal, presented: () => presented,
              topicId: entry.topic.topicId, returnFocusTarget: create });
          }); create.setAttribute('aria-label', 'New Topic Conversation'); create.disabled = !host.connection.canWrite;
          create.setAttribute('data-topic-control-key', `create:${entry.topic.topicId}`);
          more.append(create);
        }
        if (entry.histories.length) {
          const history = catalogButton('Imported History', () => {
            creationDialog?.cancel();
            navigation.cancel();
            host.navigation.openPage({ id: 'histories', params: { topicId: entry.topic.topicId,
              ...(entry.histories.length === 1 ? { historyId: entry.histories[0].historyId } : {}) } });
          });
          history.setAttribute('aria-label', 'Imported History (read-only)');
          history.setAttribute('data-topic-control-key', `history:${entry.topic.topicId}`);
          more.append(history);
        }
        if (entry.historyUnavailable) {
          const notice = document.createElement('p');
          notice.textContent = 'Imported History is currently unavailable; existing preserved history remains unchanged.';
          more.append(notice);
        }
        const actions = document.createElement('div'); actions.className = 'topic-tools';
        if (!notesRecovering && typeof host.components?.mountDialog === 'function') {
          const openFiles = catalogButton('Files', () => openTopicFiles(entry, openFiles));
          openFiles.setAttribute('data-topic-control-key', `files:${entry.topic.topicId}`);
          openFiles.setAttribute('aria-label', 'Open Topic Files');
          actions.append(openFiles);
        }
        actions.append(more);
        categoryView.entries.push({ details, children, notices, chats, chatListLabel: `${entry.topic.name} conversations`, actions });
      }
    }
    clearDirectory();
    if (mountDirectory) disposeDirectory = mountDirectory(projection, { general, inbox, categories });
    else renderDirectory(general, inbox, categories);
    hasRendered = true;
    const focused = activeElement();
    // Restore the originating control only if the user has not moved focus to
    // another live control (for example, the native Chat composer) while loading.
    if (focusedKey && (!focused || focused === document.body || focused === container || projection.contains(focused))) projection.querySelector(`[data-topic-control-key="${CSS.escape(focusedKey)}"]`)?.focus({ preventScroll: true });
    if (scrollRegion && scrollTop != null) {
      scrollRegion.scrollTop = scrollTop;
      // Only retry a clamped position after layout. A newer render, scroll
      // or navigation always owns the viewport.
      pendingScroll = undefined;
      if (scrollRegion.scrollTop !== scrollTop) {
        const pending = { applied: scrollRegion.scrollTop, generation };
        pendingScroll = pending;
        document.defaultView.requestAnimationFrame(() => {
          if (pendingScroll !== pending) return;
          pendingScroll = undefined;
          if (signal.aborted || !viewState.active || pending.generation !== generation) return;
          if (scrollRegion.scrollTop === pending.applied) scrollRegion.scrollTop = scrollTop;
          rememberScroll();
        });
      } else rememberScroll();
    }
  }

  function clearInbox() {
    inboxRequest = undefined;
    assignments = null;
    assignmentFailures = 0;
  }

  async function loadInbox(generationId) {
    const canCheck = () => viewState.inboxOpen && current(generationId) && observedAuthority === authorityRevision();
    if (!canCheck() || inboxRequest) return;
    const request = {};
    inboxRequest = request;
    await revealCategories(generationId);
    if (!canCheck() || inboxRequest !== request) return;
    let failures = 0;
    const memberships = await Promise.all(eligibleSessions().map(async ({ key }) => {
      try {
        const result = unwrap(await host.request('command-center.v1.sessions.topic-context', { schemaVersion: 1, sessionKey: key }));
        if (result?.sessionKey === key && ['unbound', 'bound', 'protected', 'protected-unavailable'].includes(result.status)) return [key, result.status];
      } catch { /* Refused or unavailable membership must not appear in Inbox. */ }
      failures += 1;
      return [key, 'unavailable'];
    }));
    if (!canCheck() || inboxRequest !== request) return;
    inboxRequest = undefined;
    assignments = new Map(memberships);
    assignmentFailures = failures;
    render();
  }

  function waitForHostPaint() {
    if (deferredRefresh) return deferredRefresh;
    const window = document.defaultView;
    deferredRefresh = new Promise(resolve => {
      const resume = () => { deferredRefresh = undefined; cancelDeferredRefresh = undefined; resolve(); };
      if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
        const callback = window.requestIdleCallback(resume, { timeout: 250 });
        cancelDeferredRefresh = () => { window.cancelIdleCallback(callback); resume(); };
      } else {
        const timer = window.setTimeout(resume, 0);
        cancelDeferredRefresh = () => { window.clearTimeout(timer); resume(); };
      }
    });
    return deferredRefresh;
  }

  async function load(initial = false, defer = false, passive = false) {
    async function readDirectory() {
      const [response] = await readTopicDirectory(host, {
        initial, readInitialTopics, current: () => current(generationId), status
      });
      const listed = unwrap(response);
      if (!current(generationId)) return;
      if (!['project', 'area', 'resource'].some(category => Array.isArray(listed?.activeGroups?.[category]))) throw new Error('Topics are unavailable.');
      destination = listed;
      const { sessionKey, mainSessionKey } = activeContext.props;
      const general = !!mainSessionKey && sessionKey === mainSessionKey && !viewState.inboxOpen;
      return Promise.all([
        Promise.all(visibleTopics().map(topic => general && collapsedCategories.has(topic.paraCategory)
          ? { topic, deferred: true, conversations: [], histories: [] }
          : readTopicRow(topic, generationId))),
        resolveSelectedBinding(activeContext.props.sessionKey)
      ]);
    }
    let pending;
    const generationId = ++generation; navigation.cancel(); clearInbox();
    catalogUnavailable = false;
    if (!defer || !current(generationId)) cancelDeferredRefresh?.();
    if (!host.connection.connected || !host.connection.canRead || (viewState.topicProjection && viewState.topicProjection.authority !== authorityRevision())) {
      viewState.topicProjection = null; topicRows = []; selectedBinding = null; renderedSnapshot = '';
      for (const picker of assignmentPickers.splice(0)) picker.dispose();
      clearDirectory(); hasRendered = false;
    }
    if (!current(generationId)) { for (const picker of assignmentPickers.splice(0)) picker.dispose(); clearDirectory(); hasRendered = false; projection.removeAttribute('aria-busy'); status.textContent = 'Connect with read access to view Topics.'; return; }
    status.textContent = 'Loading Topic workspace…';
    projection.setAttribute('aria-busy', 'true');
    if (!hasRendered || viewState.inboxOpen) render();
    for (const control of projection.querySelectorAll('[data-topic-catalog-action]')) control.setAttribute('aria-disabled', 'true');
    try {
      // Keep cached rows visible while giving native Chat a chance to paint
      // before the fresh catalog and Inbox checks start.
      if (defer) await waitForHostPaint();
      if (!current(generationId)) return;
      // Roster changes can arrive in a burst during native Chat handoff.
      // Discard the old result and let only the newest generation read again.
      // OpenClaw replaces this mount when the Session key changes. Carry only
      // a completion signal across mounts, never a result or navigation grant.
      const prior = viewState.pendingDirectory;
      if ((initial || passive) && prior?.authority === observedAuthority) {
        if (prior.mountId === mountId) await prior.done;
        else {
          // A retired mount's transport may never reply. Bound its head start
          // to the same idle window used for the native Chat paint.
          prior.handoff ??= new Promise(resolve => {
            const timer = setTimeout(resolve, 250);
            void prior.done.then(() => { clearTimeout(timer); resolve(); });
          });
          await prior.handoff;
        }
        if (!current(generationId)) return;
      }
      const request = readDirectory();
      pending = { mountId, authority: observedAuthority, done: request.then(() => {}, () => {}) };
      viewState.pendingDirectory = pending;
      const result = await request;
      if (!current(generationId)) return;
      const [rows, binding] = result;
      topicRows = rows.filter(Boolean); selectedBinding = binding; verifiedGeneration = generationId;
      if (viewState.active) viewState.topicProjection = { authority: authorityRevision(), rows: topicRows };
      render();
      status.textContent = '';
      if (!viewState.inboxOpen) void revealCategories(generationId);
      void loadInbox(generationId);
    } catch (error) {
      if (!current(generationId)) return;
      catalogUnavailable = true;
      status.textContent = host.redact(error?.message || 'Topics are unavailable.');
      if (viewState.inboxOpen) render();
    }
    finally {
      if (viewState.pendingDirectory === pending) viewState.pendingDirectory = undefined;
      if (generationId === generation) projection.removeAttribute('aria-busy');
    }
  }
  refresh.addEventListener('click', () => { closeOptions(); creationDialog?.cancel(); void load(); }, { signal });
  defaultView = context.mountDefault(nativeMount);
  const loadMore = button('Load more native Conversations', () => void (async () => {
    if (!activeContext.props.nativeSessionsHaveMore || typeof activeContext.props.loadMoreNativeSessions !== 'function') return;
    loadMore.disabled = true; status.textContent = 'Loading more native Conversations…';
    try { await activeContext.props.loadMoreNativeSessions(); if (!signal.aborted) await load(); }
    catch (error) { if (!signal.aborted) { status.textContent = host.redact(error?.message || 'Additional native Conversations are unavailable.'); loadMore.disabled = false; } }
  })());
  native.append(loadMore); loadMore.hidden = !context.props.nativeSessionsHaveMore || typeof context.props.loadMoreNativeSessions !== 'function';
  signal.addEventListener('abort', () => cancelDeferredRefresh?.(), { once: true });
  void load(true, topicRows.length > 0 && Boolean(context.props.sessionKey));
  return {
    update(next) {
      const authorityChanged = observedAuthority !== authorityRevision();
      observedAuthority = authorityRevision();
      const changed = contextRevision(activeContext) !== contextRevision(next);
      const sessionChanged = next.props.sessionKey !== activeContext.props.sessionKey;
      if (sessionChanged) { creationDialog?.cancel(); closeFiles?.(); }
      if (authorityChanged || !next.presented) closeFiles?.();
      activeContext = next; presented = next.presented; creationDialog?.sync();
      loadMore.hidden = !next.props.nativeSessionsHaveMore || typeof next.props.loadMoreNativeSessions !== 'function';
      if (changed || authorityChanged) {
        const defer = !authorityChanged && (cancelDeferredRefresh !== undefined || (sessionChanged && topicRows.length > 0));
        void load(false, defer, !authorityChanged && !sessionChanged);
      }
    },
    focus() { optionsToggle.focus(); },
    dispose() { closeFiles?.(); creationDialog?.dispose(); for (const picker of assignmentPickers.splice(0)) picker.dispose(); lifetime.abort(); navigation.cancel(); defaultView?.(); clearDirectory(); disposeShell?.(); container.replaceChildren(); }
  };
}
