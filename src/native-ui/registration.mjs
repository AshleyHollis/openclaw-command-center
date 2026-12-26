import { createNativeTopicNavigation } from './topic-navigation.mjs';
import { mountTopicPage } from './topic-page.mjs';
import { createTopicPurchasePreview } from './topic-purchase-preview.mjs';
import { mountTopicNotesPanel } from './topic-notes-panel.mjs';
import { createTopicGroupSetup } from './topic-group-setup.mjs';
import { mountHistoryPage } from './history-page.mjs';
import { mountNativeEntityHistory } from './entity-history-page.mjs';
import { createNativeCreationForm } from './creation-form.mjs';
import { createNativeState } from './mutations.mjs';
import { FIRST_LIVE_FEATURES } from './release-scope.mjs';
import { mountTopicSidebar, createTopicSidebarState } from './topic-sidebar.mjs';
import { readTopicPages } from './topic-source-navigation.mjs';
import { readTopicDirectory, topicSourceAvailable } from './topic-source-availability.mjs';

/** Native Control UI contribution. OpenClaw owns Chat, its roster and its drafts. */
export function mountTopics(container, context, state = createNativeState(), mountDirectory, readInitialTopics) {
  const host = context.host;
  let presented = context.presented;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, host.signal, lifetime.signal]);
  const navigation = createNativeTopicNavigation({
    signal,
    get connection() { return host.connection; },
    request: (method, params) => host.request(method, params),
    sessions: host.sessions
  });
  const document = container.ownerDocument;
  const heading = document.createElement('h1');
  heading.textContent = 'Topics';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = 'Refresh Topics';
  const list = document.createElement('div');
  list.className = 'cc-topic-directory';
  const styles = document.createElement('style');
  styles.textContent = `
    .cc-topic-directory ul { list-style:none; padding:0; margin:0; }
    .cc-topic-directory li { padding-block:6px; }
    .cc-topic-directory .cc-topic-row { display:flex; align-items:flex-start; gap:4px; flex-wrap:wrap; }
    .cc-topic-directory .cc-topic-row > button, .cc-topic-directory summary {
      box-sizing:border-box; min-height:36px; padding:7px 9px; border:0; background:transparent;
      border-radius:var(--radius-md,6px); color:inherit; font:inherit; text-align:start; cursor:pointer;
    }
    .cc-topic-directory .cc-topic-row > button:not(:disabled):hover, .cc-topic-directory summary:hover {
      background:var(--bg-hover,color-mix(in srgb,currentColor 8%,transparent));
    }
    .cc-topic-directory .cc-topic-row > button:disabled { opacity:.65; cursor:default; }
    .cc-topic-directory .cc-topic-row > .cc-topic-title { font-weight:600; max-inline-size:100%; overflow-wrap:anywhere; }
    .cc-topic-directory details { max-inline-size:100%; }
    .cc-topic-directory summary { line-height:22px; }
    .cc-topic-directory :is(button,summary):focus-visible { outline:2px solid var(--accent,currentColor); outline-offset:2px; }
  `;
  const creation = FIRST_LIVE_FEATURES.topicProvisioning ? createNativeCreationForm({ host, state, document, signal, presented: () => presented,
    onCreated: (_result, input) => { navigation.cancel(); host.navigation.openPage({ id: 'topic', params: { topicId: input.topicId } }); } }) : null;
  const scopeNotice = document.createElement('p');
  scopeNotice.textContent = 'Existing Topics are available. New Topic creation is not available in this release.';
  container.replaceChildren(styles, heading, status, refresh, ...(creation ? [creation.form] : [scopeNotice]), list);
  let generation = 0;
  let groupSetups = [];
  let disposeDirectory;
  let focusTargets = new Map();
  let focusOnEntry = presented;
  const expandedOptions = new Set();
  const activeElement = () => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };
  const current = (value) => !signal.aborted && presented && host.connection.connected && host.connection.canRead && value === generation;
  const restoreEntryFocus = () => {
    if (!focusOnEntry) return;
    focusOnEntry = false;
    // Native navigation may unmount its invoker. Keep focus already held by
    // the shell and give an otherwise unfocused page a keyboard entry point.
    if (activeElement() === document.body && document.hasFocus() && refresh.isConnected) refresh.focus({ preventScroll: true });
  };
  const report = (error) => { if (!signal.aborted && error?.name !== 'AbortError') status.textContent = host.redact(error?.message || 'Topics are unavailable.'); };
  function removeDirectory() {
    disposeDirectory?.(); disposeDirectory = undefined;
    list.replaceChildren();
  }

  function renderDirectory(groups, recoveryTopics) {
    const fragment = document.createDocumentFragment();
    for (const { heading, rows } of groups) {
      const title = document.createElement('h2'); title.textContent = heading;
      const group = document.createElement('ul');
      for (const topic of rows) {
        const row = document.createElement('li');
        const actions = document.createElement('div'); actions.className = 'cc-topic-row';
        const chat = document.createElement('button');
        chat.type = 'button'; chat.textContent = topic.name; chat.className = 'cc-topic-title';
        chat.setAttribute('aria-label', 'Open ' + topic.name + ' in Chat'); chat.disabled = !topic.canChat;
        chat.onclick = topic.openChat;
        topic.remember('chat', chat);
        const notes = document.createElement('button'); notes.type = 'button'; notes.textContent = 'Notes';
        notes.setAttribute('aria-label', 'View Notes for ' + topic.name); notes.onclick = topic.openNotes;
        topic.remember('notes', notes);
        actions.append(chat, notes);
        if (topic.setup) {
          const options = document.createElement('details');
          const label = document.createElement('summary'); label.textContent = 'More';
          label.setAttribute('aria-label', 'More options for ' + topic.name);
          options.open = topic.expanded;
          options.ontoggle = () => topic.toggleOptions(options);
          options.append(label, topic.setup); actions.append(options);
          topic.remember('more', label);
        }
        row.append(actions);
        if (!topic.canChat) row.append(document.createTextNode(' — Source Recovery required'));
        group.append(row);
      }
      fragment.append(title, group);
    }
    if (recoveryTopics.length) {
      const title = document.createElement('h2'); title.textContent = 'Source Recovery';
      const recovery = document.createElement('ul');
      for (const topic of recoveryTopics) {
        const item = document.createElement('li'); item.textContent = topic.name + ' — Source Recovery required.';
        recovery.append(item);
      }
      fragment.append(title, recovery);
    }
    list.replaceChildren(fragment);
  }

  async function load(initial = false) {
    const pending = ++generation;
    groupSetups.forEach(setup => setup.dispose()); groupSetups = [];
    if (signal.aborted || !presented) return;
    if (!host.connection.connected || !host.connection.canRead) {
      removeDirectory();
      status.textContent = 'Connect with read access to view Topics.';
      restoreEntryFocus();
      return;
    }
    status.textContent = 'Loading Topics…';
    try {
      const [response, statusResponse] = await readTopicDirectory(host, {
        initial, readInitialTopics, includeStatus: true, current: () => current(pending), status
      });
      if (!current(pending)) return;
      const mode = (statusResponse?.result ?? statusResponse)?.mode;
      if (!['ready', 'degraded', 'recovery-only'].includes(mode)) throw new Error('The operating mode is unavailable. Refresh Topics before continuing.');
      const destination = response?.result ?? response;
      if (!destination?.activeGroups) throw new Error('The Topic destination is unavailable.');
      const focused = activeElement();
      const focusedKey = [...focusTargets].find(([, control]) => control === focused)?.[0];
      const focusRoot = focusedKey ? focused.getRootNode() : null;
      const nextFocusTargets = new Map();
      const groups = [];
      let count = 0;
      for (const [category, heading] of [['project', 'Projects'], ['area', 'Areas'], ['resource', 'Resources']]) {
        const topics = destination.activeGroups[category];
        if (!Array.isArray(topics)) throw new Error('The Topic destination is incomplete.');
        if (!topics.length) continue;
        const rows = topics.map(topic => {
          const canChat = topicSourceAvailable(topic, 'session') && mode !== 'recovery-only';
          const remember = (key, element) => nextFocusTargets.set(JSON.stringify([key, topic.topicId]), element);
          const openChat = () => {
            if (!current(pending) || !canChat) return;
            status.textContent = 'Opening native Chat…';
            void navigation.openPrimary(topic.topicId).then(() => {
              if (current(pending)) status.textContent = 'Opened in native Chat.';
            }).catch(error => { if (current(pending)) report(error); });
          };
          const openNotes = () => {
            if (!current(pending)) return;
            navigation.cancel();
            host.navigation.openPage({ id: 'topic', params: { topicId: topic.topicId } });
          };
          // The browser queues toggle after updating details.open. A quick
          // refresh can replace the row before that event is delivered.
          const more = focusTargets.get(JSON.stringify(['more', topic.topicId]));
          const expanded = more?.isConnected ? more.parentElement.open : expandedOptions.has(topic.topicId);
          const toggleOptions = options => {
            if (!options.isConnected || !current(pending)) return;
            if (options.open) expandedOptions.add(topic.topicId); else expandedOptions.delete(topic.topicId);
          };
          let setup;
          if (canChat) {
            const owner = createTopicGroupSetup({ host, document, topicId: topic.topicId, signal, presented: () => current(pending) });
            groupSetups.push(owner);
            setup = owner.container;
            remember('group', setup.querySelector('button'));
          }
          return { name: topic.name, canChat, setup, expanded, remember, openChat, openNotes, toggleOptions };
        });
        groups.push({ heading, rows });
        count += rows.length;
      }
      const recoveryTopics = destination.recovery ?? [];
      if (!Array.isArray(recoveryTopics)) throw new Error('The Topic recovery destination is incomplete.');
      if (!current(pending)) return;
      removeDirectory();
      if (mountDirectory) disposeDirectory = mountDirectory(list, groups, recoveryTopics);
      else renderDirectory(groups, recoveryTopics);
      focusTargets = nextFocusTargets;
      const focusUnclaimed = focusedKey && focusRoot?.isConnected && (activeElement() === document.body
        || focusRoot.host && focusRoot.activeElement === null && activeElement() === focusRoot.host);
      const replacement = focusedKey && focusTargets.get(focusedKey);
      if (current(pending) && focusUnclaimed && replacement?.isConnected && !replacement.disabled) replacement.focus({ preventScroll: true });
      const summary = count ? `${count} Topics. Conversations open in native Chat.` : recoveryTopics.length ? `${recoveryTopics.length} Topics require Source Recovery.` : 'No active Topics.';
      status.textContent = mode === 'recovery-only' ? 'Recovery-only · diagnostics and safe reads only. Changes are unavailable until recovery is resolved.'
        : mode === 'degraded' ? `Degraded · some capabilities are unavailable. ${summary}` : summary;
      restoreEntryFocus();
    } catch (error) { if (current(pending)) { removeDirectory(); report(error); restoreEntryFocus(); } }
  }
  refresh.addEventListener('click', () => void load(), { signal });
  const canRead = () => host.connection.connected && host.connection.canRead;
  let readable = canRead();
  const unsubscribe = host.subscribe(() => {
    creation?.sync();
    const next = canRead();
    if (next === readable) return;
    readable = next;
    navigation.cancel();
    void load();
  });
  void load(true);
  return {
    update(next) {
      if (presented === next.presented) return;
      presented = next.presented;
      creation?.sync();
      generation += 1;
      navigation.cancel();
      focusOnEntry = presented;
      if (presented) void load();
    },
    focus() { refresh.focus(); },
    dispose() { groupSetups.forEach(setup => setup.dispose()); creation?.dispose(); lifetime.abort(); unsubscribe(); removeDirectory(); container.replaceChildren(); }
  };
}

function lazyNativePage(label, load) {
  return (container, context) => {
    const status = container.ownerDocument.createElement('p');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    let view;
    let loading = false;
    let disposed = false;
    const presented = () => !disposed && !context.signal.aborted && !context.host.signal.aborted && context.presented !== false;

    async function open() {
      if (!presented()) return;
      if (loading) {
        if (status.parentNode !== container) container.replaceChildren(status);
        return;
      }
      loading = true;
      status.textContent = `Opening ${label}…`;
      container.replaceChildren(status);
      try {
        const mount = await load();
        if (!presented()) return;
        const restoreFocus = status.getRootNode().activeElement === status;
        status.remove();
        view = mount(container, context);
        if (restoreFocus) view?.focus?.();
      } catch {
        if (presented()) {
          status.textContent = `Could not open ${label}. Reload OpenClaw Life and try again.`;
          container.replaceChildren(status);
        }
      } finally {
        loading = false;
      }
    }
    void open();
    return {
      update(next) {
        context = next;
        if (view) view.update?.(next);
        else if (presented()) void open();
        else status.remove();
      },
      focus() { if (view) view.focus?.(); else if (presented()) status.focus(); },
      dispose() { disposed = true; view?.dispose(); status.remove(); }
    };
  };
}

/** @returns {import('openclaw/plugin-sdk/control-ui').ControlUiPluginV2} */
export function createNativePlugin({
  loadPlanning = async () => {
    const { mountPlannerPage, mountAttentionPage } = await import('./attention-page.mjs');
    return { mountPlanner: mountPlannerPage,
      mountDashboard: (container, context, intakeResumes) => mountAttentionPage(container, context, undefined, undefined, undefined, intakeResumes) };
  },
  mountHistory = mountHistoryPage,
  mountTopicsPage = (container, context, state, readInitialTopics) => mountTopics(container, context, state, undefined, readInitialTopics),
  mountTopicWorkspace = mountTopicPage,
  sidebarRenderers,
  filesRenderers
} = {}) {
  function activate(host) {
    const state = createNativeState(host.signal);
    const sidebarState = createTopicSidebarState(host.signal);
    const purchases = createTopicPurchasePreview(host);
    let financePlans;
    // The two routes can mount together from a cold URL. Share only their
    // overlapping first reads, under the owning activation's authority.
    let initialTopics;
    const started = new Set();
    const authority = () => {
      const { connected, canRead, canWrite, assistantAgentId } = host.connection;
      return JSON.stringify([connected, canRead, canWrite, assistantAgentId]);
    };
    let readAuthority = authority();
    let authorityGeneration = 0;
    const stopTrackingTopicAuthority = host.subscribe(() => {
      const next = authority();
      if (next !== readAuthority) { authorityGeneration++; initialTopics = undefined; }
      readAuthority = next;
    });
    function readInitialTopics(surface, deadline) {
      const owner = authorityGeneration;
      const request = () => readTopicPages(host, () => owner === authorityGeneration, deadline);
      if (started.has(surface)) return request();
      started.add(surface);
      if (initialTopics && readAuthority === authority()) return initialTopics;
      const read = request();
      initialTopics = read;
      const release = () => { if (initialTopics === read) initialTopics = undefined; };
      void read.then(release, release);
      return read;
    }
    const sidebarOptions = { ...sidebarRenderers, mountWorkspace: mountTopicWorkspace, readInitialTopics: deadline => readInitialTopics('sidebar', deadline) };
    const filesOptions = { ...filesRenderers, mountWorkspace: mountTopicWorkspace };
    // Older compatible hosts still render the established Topics pages. They
    // must not fail activation merely because they predate the optional native
    // Files/session-list replacement surface.
    const replacements = typeof host.ui.registerReplacement === 'function' && typeof host.ui.selectReplacement === 'function';
    const dockedTopicFiles = typeof host.sessions?.openFiles !== 'function' && typeof host.ui.registerPanel === 'function' && typeof host.ui.openPanel === 'function';
    const topicFiles = dockedTopicFiles
      ? host.ui.registerPanel({ id: 'topic-files', label: 'Topic Files', icon: 'bookOpenText', mount: (container, context) => mountTopicNotesPanel(container, context, state, { ...filesOptions, docked: true }) })
      : replacements
      ? host.ui.registerReplacement({ id: 'topic-files', label: 'Topic Files', surface: 'session-files', mount: (container, context) => mountTopicNotesPanel(container, context, state, filesOptions) })
      : () => {};
    const topicSidebar = replacements
      ? host.ui.registerReplacement({ id: 'topic-sidebar', label: 'Topics', surface: 'session-list', mount: (container, context) => mountTopicSidebar(container, context, sidebarState, state, sidebarOptions) })
      : () => {};
    if (replacements) {
      if (!dockedTopicFiles) host.ui.selectReplacement('session-files', 'topic-files');
      host.ui.selectReplacement('session-list', 'topic-sidebar');
    }
    // Topic browsing now lives beside native Chat. Keep this page as the
    // explicit administrative/recovery destination rather than presenting a
    // second competing workspace in the primary navigation.
    const page = host.ui.registerPage({ id: 'topics', label: 'Manage Topics', mount: (container, context) => mountTopicsPage(container, context, state, deadline => readInitialTopics('page', deadline)) });
    const topic = host.ui.registerPage({ id: 'topic', label: 'Topic Notes', mount: (container, context) => mountTopicWorkspace(container, context, state, { lastConversations: sidebarState.lastConversations }) });
    const finances = host.ui.registerPage({ id: 'finances', label: 'Finances', mount: lazyNativePage('Finances', async () => {
      const { createFinancePlanDrafts, mountLinkedFinanceTopicPage } = await import('./finance-topic-page.mjs');
      return (container, context) => mountLinkedFinanceTopicPage(container, context, purchases, financePlans ??= createFinancePlanDrafts(host), sidebarState.lastConversations);
    }) });
    const cooking = host.ui.registerPage({ id: 'cooking', label: 'Cooking and Pantry',
      mount: lazyNativePage('Cooking and Pantry', async () => (await import('./cooking-topic-page.mjs')).mountLinkedCookingTopicPage) });
    const research = host.ui.registerPage({ id: 'research', label: 'Research and Purchases', mount: lazyNativePage('Research and Purchases', async () => {
      const { mountLinkedResearchTopicPage } = await import('./research-topic-page.mjs');
      return (container, context) => mountLinkedResearchTopicPage(container, context, purchases);
    }) });
    const supplier = host.ui.registerPage({ id: 'supplier-requests', label: 'Supplier Requests',
      mount: lazyNativePage('Supplier Requests', async () => (await import('./supplier-outbound-page.mjs')).mountLinkedSupplierOutbound) });
    const histories = host.ui.registerPage({ id: 'histories', label: 'Imported History', mount: mountHistory });
    const entityHistory = host.ui.registerPage({ id: 'entity-history', label: 'Entity history', mount: mountNativeEntityHistory });
    const attention = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerPage({ id: 'attention', label: 'Dashboard',
      mount: lazyNativePage('Dashboard', async () => {
        const { mountDashboard } = await loadPlanning();
        return (container, context) => mountDashboard(container, context, state.intakeResumes);
      })
    }) : () => {};
    const planner = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerPage({ id: 'planner', label: 'Planner',
      mount: lazyNativePage('Planner', async () => (await loadPlanning()).mountPlanner)
    }) : () => {};
    const section = 'command-center';
    const sectionNavigation = host.ui.registerNavigation({ id: section, label: 'Command Center', page: { id: FIRST_LIVE_FEATURES.dashboard ? 'attention' : 'topics' }, order: 7 });
    const historyNavigation = host.ui.registerNavigation({ id: 'histories', label: 'Imported History', page: { id: 'histories' }, parent: section, order: 11 });
    const entityNavigation = host.ui.registerNavigation({ id: 'entity-history', label: 'Entity history', page: { id: 'entity-history' }, parent: section, order: 12 });
    const navigation = host.ui.registerNavigation({ id: 'topics', label: 'Manage Topics', page: { id: 'topics' }, parent: section, order: 10 });
    const financeNavigation = host.ui.registerNavigation({ id: 'finances', label: 'Finances', page: { id: 'finances' }, parent: section, defaultVisible: false });
    const attentionNavigation = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerNavigation({ id: 'attention', label: 'Dashboard', page: { id: 'attention' }, parent: section, order: 8 }) : () => {};
    const plannerNavigation = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerNavigation({ id: 'planner', label: 'Planner', page: { id: 'planner' }, parent: section, order: 9 }) : () => {};
    return () => {
      stopTrackingTopicAuthority(); state.retire(); sidebarState.retire(); purchases.dispose(); financePlans?.dispose();
      if (replacements) {
        if (!dockedTopicFiles) host.ui.selectReplacement('session-files', null);
        host.ui.selectReplacement('session-list', null);
      }
      plannerNavigation(); attentionNavigation(); planner(); attention(); topicSidebar(); topicFiles();
      entityNavigation(); entityHistory(); historyNavigation(); histories(); financeNavigation(); navigation(); sectionNavigation();
      supplier(); research(); cooking(); finances(); topic(); page();
    };
  }
  return { id: 'command-center', activate };
}
