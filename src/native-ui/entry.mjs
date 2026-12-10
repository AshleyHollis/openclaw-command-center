import { createNativeTopicNavigation } from './topic-navigation.mjs';
import { createTopicGroupSetup } from './topic-group-setup.mjs';
import { createNativeCreationForm } from './creation-form.mjs';
import { createNativeState } from './mutations.mjs';
import { FIRST_LIVE_FEATURES } from './release-scope.mjs';
import { mountTopicSidebar, createTopicSidebarState } from './topic-sidebar.mjs';
import { topicSourceAvailable } from './topic-source-availability.mjs';
import { registerChatEntityReviews } from './chat-entity-review-registration.mjs';

/** Native Control UI contribution. OpenClaw owns Chat, its roster and its drafts. */
export function mountTopics(container, context, state = createNativeState()) {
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
  let focusTargets = new Map();
  const expandedOptions = new Set();
  const activeElement = () => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };
  const current = (value) => !signal.aborted && presented && host.connection.connected && host.connection.canRead && value === generation;
  const report = (error) => { if (!signal.aborted && error?.name !== 'AbortError') status.textContent = host.redact(error?.message || 'Topics are unavailable.'); };
  async function load() {
    const pending = ++generation;
    groupSetups.forEach(setup => setup.dispose()); groupSetups = [];
    if (signal.aborted || !presented) return;
    if (!host.connection.connected || !host.connection.canRead) {
      list.replaceChildren();
      status.textContent = 'Connect with read access to view Topics.';
      return;
    }
    status.textContent = 'Loading Topics…';
    try {
      const [response, statusResponse] = await Promise.all([
        host.request('command-center.v1.topics.list', { schemaVersion: 1 }),
        host.request('command-center.v1.sources.status', { schemaVersion: 1 })
      ]);
      if (!current(pending)) return;
      const mode = (statusResponse?.result ?? statusResponse)?.mode;
      if (!['ready', 'degraded', 'recovery-only'].includes(mode)) throw new Error('The operating mode is unavailable. Refresh Topics before continuing.');
      const destination = response?.result ?? response;
      if (!destination?.activeGroups) throw new Error('The Topic destination is unavailable.');
      const focused = activeElement();
      const focusedKey = [...focusTargets].find(([, control]) => control === focused)?.[0];
      const focusRoot = focusedKey ? focused.getRootNode() : null;
      const nextFocusTargets = new Map();
      const fragment = document.createDocumentFragment();
      let count = 0;
      for (const category of ['project', 'area', 'resource']) {
        const topics = destination.activeGroups[category];
        if (!Array.isArray(topics)) throw new Error('The Topic destination is incomplete.');
        if (!topics.length) continue;
        const title = document.createElement('h2');
        title.textContent = { project: 'Projects', area: 'Areas', resource: 'Resources' }[category];
        fragment.append(title);
        const group = document.createElement('ul');
        for (const topic of topics) {
          const row = document.createElement('li');
          const actions = document.createElement('div'); actions.className = 'cc-topic-row';
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = topic.name;
          button.className = 'cc-topic-title';
          button.setAttribute('aria-label', `Open ${topic.name} in Chat`);
          button.disabled = !topicSourceAvailable(topic, 'session') || mode === 'recovery-only';
          button.addEventListener('click', () => {
            if (!presented) return;
            status.textContent = 'Opening native Chat…';
            void navigation.openPrimary(topic.topicId).then(() => {
              if (!signal.aborted && presented) status.textContent = 'Opened in native Chat.';
            }).catch(report);
          }, { signal });
          nextFocusTargets.set(JSON.stringify(['chat', topic.topicId]), button);
          actions.append(button);
          const notes = document.createElement('button');
          notes.type = 'button'; notes.textContent = 'Notes';
          notes.setAttribute('aria-label', `View Notes for ${topic.name}`);
          notes.addEventListener('click', () => {
            if (!presented) return;
            navigation.cancel();
            host.navigation.openPage({ id: 'topic', params: { topicId: topic.topicId } });
          }, { signal });
          nextFocusTargets.set(JSON.stringify(['notes', topic.topicId]), notes);
          actions.append(notes);
          if (topicSourceAvailable(topic, 'session') && mode !== 'recovery-only') {
            const setup = createTopicGroupSetup({ host, document, topicId: topic.topicId, signal, presented: () => presented && pending === generation });
            const options = document.createElement('details');
            const label = document.createElement('summary'); label.textContent = 'More';
            label.setAttribute('aria-label', `More options for ${topic.name}`);
            options.open = expandedOptions.has(topic.topicId);
            options.addEventListener('toggle', () => {
              if (!options.isConnected) return;
              if (options.open) expandedOptions.add(topic.topicId); else expandedOptions.delete(topic.topicId);
            }, { signal });
            options.append(label, setup.container);
            groupSetups.push(setup); actions.append(options);
            nextFocusTargets.set(JSON.stringify(['more', topic.topicId]), label);
            nextFocusTargets.set(JSON.stringify(['group', topic.topicId]), setup.container.querySelector('button'));
          }
          row.append(actions);
          if (button.disabled) row.append(document.createTextNode(' — Source Recovery required'));
          group.append(row);
          count += 1;
        }
        fragment.append(group);
      }
      const recoveryTopics = destination.recovery ?? [];
      if (!Array.isArray(recoveryTopics)) throw new Error('The Topic recovery destination is incomplete.');
      if (recoveryTopics.length) {
        const title = document.createElement('h2'); title.textContent = 'Source Recovery';
        const recoveryList = document.createElement('ul');
        for (const topic of recoveryTopics) {
          const row = document.createElement('li');
          row.textContent = `${topic.name} — Source Recovery required.`;
          recoveryList.append(row);
        }
        fragment.append(title, recoveryList);
      }
      if (!current(pending)) return;
      list.replaceChildren(fragment);
      focusTargets = nextFocusTargets;
      const focusUnclaimed = focusedKey && focusRoot?.isConnected && (activeElement() === document.body
        || focusRoot.host && focusRoot.activeElement === null && activeElement() === focusRoot.host);
      const replacement = focusedKey && focusTargets.get(focusedKey);
      if (current(pending) && focusUnclaimed && replacement?.isConnected && !replacement.disabled) replacement.focus({ preventScroll: true });
      const summary = count ? `${count} Topics. Conversations open in native Chat.` : recoveryTopics.length ? `${recoveryTopics.length} Topics require Source Recovery.` : 'No active Topics.';
      status.textContent = mode === 'recovery-only' ? 'Recovery-only · diagnostics and safe reads only. Changes are unavailable until recovery is resolved.'
        : mode === 'degraded' ? `Degraded · some capabilities are unavailable. ${summary}` : summary;
    } catch (error) { if (current(pending)) { list.replaceChildren(); report(error); } }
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
  void load();
  return {
    update(next) {
      if (presented === next.presented) return;
      presented = next.presented;
      creation?.sync();
      generation += 1;
      navigation.cancel();
      if (presented) void load();
    },
    focus() { refresh.focus(); },
    dispose() { groupSetups.forEach(setup => setup.dispose()); creation?.dispose(); lifetime.abort(); unsubscribe(); container.replaceChildren(); }
  };
}

function deferredPage(label, loadMount, ...mountArgs) {
  return (container, initialContext) => {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([initialContext.signal, initialContext.host.signal, lifetime.signal]);
    let context = { ...initialContext, signal };
    let view;
    const status = container.ownerDocument.createElement('p');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    status.textContent = `Loading ${label}…`;
    container.replaceChildren(status);
    void loadMount().then(mount => {
      if (signal.aborted) return;
      const restoreFocus = status.getRootNode().activeElement === status;
      view = mount(container, context, ...mountArgs);
      if (restoreFocus) view.focus?.();
    }).catch(error => {
      if (signal.aborted) return;
      status.textContent = `${label} is unavailable.`;
      context.reportError?.(error);
    });
    return {
      update(next) { context = { ...next, signal }; view?.update(context); },
      focus() { if (view) view.focus?.(); else status.focus(); },
      dispose() { lifetime.abort(); view?.dispose(); status.remove(); }
    };
  };
}

const mountEntityHistoryPage = deferredPage('Entity history', () => import('./entity-history-page.mjs').then(module => module.mountNativeEntityHistory));
const mountImportedHistory = deferredPage('Imported History', () => import('./history-page.mjs').then(module => module.mountHistoryPage));
const mountChatEntityReviews = deferredPage('Entity reviews', () => import('./chat-entity-reviews.mjs').then(module => module.mountChatEntityReviews));
const mountDashboard = deferredPage('Dashboard', () => import('./attention-page.mjs').then(module => module.mountAttentionPage));
const mountPlanner = deferredPage('Planner', () => import('./attention-page.mjs').then(module => module.mountPlannerPage));

/** @type {import('openclaw/plugin-sdk/control-ui').ControlUiPlugin} */
export default {
  id: 'command-center',
  activate(host) {
    const state = createNativeState(host.signal);
    const sidebarState = createTopicSidebarState(host.signal);
    // Older compatible hosts still render the established Topics pages. They
    // must not fail activation merely because they predate the optional native
    // Files/session-list replacement surface.
    const replacements = typeof host.ui.registerReplacement === 'function' && typeof host.ui.selectReplacement === 'function';
    const dockedTopicFiles = typeof host.sessions.openFiles !== 'function' && typeof host.ui.registerPanel === 'function' && typeof host.ui.openPanel === 'function';
    const mountTopicFiles = deferredPage('Topic files', () => import('./topic-notes-panel.mjs').then(module => module.mountTopicNotesPanel),
      state, { docked: dockedTopicFiles });
    const topicFiles = dockedTopicFiles
      ? host.ui.registerPanel({ id: 'topic-files', label: 'Topic Files', icon: 'bookOpenText', mount: mountTopicFiles })
      : replacements
      ? host.ui.registerReplacement({ id: 'topic-files', label: 'Topic Files', surface: 'session-files', mount: mountTopicFiles })
      : () => {};
    const topicSidebar = replacements
      ? host.ui.registerReplacement({ id: 'topic-sidebar', label: 'Topics', surface: 'session-list', mount: (container, context) => mountTopicSidebar(container, context, sidebarState, state) })
      : () => {};
    if (replacements) {
      if (!dockedTopicFiles) host.ui.selectReplacement('session-files', 'topic-files');
      host.ui.selectReplacement('session-list', 'topic-sidebar');
    }
    // Topic browsing now lives beside native Chat. Keep this page as the
    // explicit administrative/recovery destination rather than presenting a
    // second competing workspace in the primary navigation.
    const page = host.ui.registerPage({ id: 'topics', label: 'Manage Topics', mount: (container, context) => mountTopics(container, context, state) });
    const topic = host.ui.registerPage({ id: 'topic', label: 'Topic Notes',
      mount: deferredPage('Topic Notes', () => import('./topic-page.mjs').then(module => module.mountTopicPage), state) });
    const histories = host.ui.registerPage({ id: 'histories', label: 'Imported History', mount: mountImportedHistory });
    const group = { id: 'workspace', label: 'Command Center' };
    const entityHistory = host.ui.registerPage({ id: 'entity-history', label: 'Entity history', mount: mountEntityHistoryPage });
    const chatEntityReviews = registerChatEntityReviews(host, mountChatEntityReviews);
    const entityNavigation = host.ui.registerNavigation({ id: 'entity-history', label: 'Entity history', page: { id: 'entity-history' }, group, order: 12 });
    const historyNavigation = host.ui.registerNavigation({ id: 'histories', label: 'Imported History', page: { id: 'histories' }, group, order: 11 });
    const navigation = host.ui.registerNavigation({ id: 'topics', label: 'Manage Topics', page: { id: 'topics' }, group, order: 10 });
    const attention = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerPage({ id: 'attention', label: 'Dashboard', mount: mountDashboard }) : () => {};
    const planner = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerPage({ id: 'planner', label: 'Planner', mount: mountPlanner }) : () => {};
    const attentionNavigation = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerNavigation({ id: 'attention', label: 'Dashboard', page: { id: 'attention' }, group, order: 8 }) : () => {};
    const plannerNavigation = FIRST_LIVE_FEATURES.dashboard ? host.ui.registerNavigation({ id: 'planner', label: 'Planner', page: { id: 'planner' }, group, order: 9 }) : () => {};
    return () => { state.retire(); sidebarState.retire(); if (replacements) { if (!dockedTopicFiles) host.ui.selectReplacement('session-files', null); host.ui.selectReplacement('session-list', null); } plannerNavigation(); attentionNavigation(); planner(); attention(); topicSidebar(); topicFiles(); chatEntityReviews(); entityNavigation(); entityHistory(); historyNavigation(); histories(); navigation(); topic(); page(); };
  }
};
