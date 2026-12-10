import { mountTopicPage } from './topic-page.mjs';
import { FIRST_LIVE_FEATURES } from './release-scope.mjs';
import { mountTopicAttachmentReview } from './topic-attachment-review.mjs';
import { createNativeTopicNavigation } from './topic-navigation.mjs';

/** The native pane supplies a locator; only the source owner resolves Topic identity. */
export function mountTopicNotesPanel(container, context, state, {
  docked = false, mountShell, mountLocation, mountNotice, mountWorkspace = mountTopicPage
} = {}) {
  const host = context.host;
  let sourceNavigation;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([context.signal, host.signal, lifetime.signal]);
  let currentContext = context;
  let generation = 0;
  let child;
  let childContext;
  let childLifetime;
  let attachmentReview;
  let defaultFiles;
  let disposeLocation;
  let disposeNotice;
  const controls = container.ownerDocument.createElement('div');
  const content = container.ownerDocument.createElement('section');
  content.style.padding = '12px'; content.style.minInlineSize = '0'; content.style.overflowWrap = 'anywhere';
  content.style.blockSize = '100%'; content.style.minBlockSize = '0'; content.style.boxSizing = 'border-box';
  controls.style.padding = '8px 12px 0';
  const shellStyle = 'block-size:100%;min-block-size:0;display:grid;grid-template-rows:auto minmax(0, 1fr);inline-size:100%;min-inline-size:0;flex:1 1 0';
  let disposeShell;
  if (mountShell) disposeShell = mountShell(container, { controls, content, style: shellStyle });
  else {
    const shell = container.ownerDocument.createElement('section');
    shell.style.cssText = shellStyle;
    shell.append(controls, content); container.replaceChildren(shell);
  }
  const readable = () => host.connection.connected && host.connection.canRead;
  const current = (pending) => !signal.aborted && currentContext.presented && readable() && generation === pending;
  function clearNotice() { disposeNotice?.(); disposeNotice = undefined; content.replaceChildren(); }
  function clear() {
    sourceNavigation?.cancel();
    attachmentReview?.dispose(); attachmentReview = undefined;
    defaultFiles?.(); defaultFiles = undefined;
    childLifetime?.abort(); child?.dispose(); child = undefined; childContext = undefined;
    disposeLocation?.(); disposeLocation = undefined; controls.replaceChildren();
    clearNotice();
  }
  function showFilesLocation(location = 'topic') {
    if (docked) return;
    disposeLocation?.();
    controls.replaceChildren();
    const selectLocation = value => {
      if (signal.aborted) return;
      if (value === 'session') openDefaultFiles(); else void load();
    };
    const style = 'font:inherit;font-size:12px;color:var(--text,inherit);background:var(--bg,transparent);border:1px solid var(--border,currentColor);border-radius:var(--radius-md,6px);padding:5px 8px;max-width:100%';
    if (mountLocation) {
      disposeLocation = mountLocation(controls, { location, selectLocation, style });
      return;
    }
    const select = container.ownerDocument.createElement('select');
    select.setAttribute('aria-label', 'Files location');
    select.style.cssText = style;
    for (const [value, label] of [['topic', 'Topic files'], ['session', 'Session files']]) {
      const option = container.ownerDocument.createElement('option'); option.value = value; option.textContent = label; select.append(option);
    }
    select.value = location;
    select.addEventListener('change', () => selectLocation(select.value), { signal });
    controls.append(select);
  }
  function openDefaultFiles() {
    if (signal.aborted || !currentContext.presented || typeof currentContext.mountDefault !== 'function') return;
    sourceNavigation?.cancel(); attachmentReview?.dispose(); attachmentReview = undefined;
    childLifetime?.abort(); child?.dispose(); child = undefined; childContext = undefined;
    defaultFiles?.(); clearNotice(); defaultFiles = currentContext.mountDefault(content);
    showFilesLocation('session');
  }
  function message(text, { sessionFiles = false } = {}) {
    clearNotice();
    const detail = sessionFiles ? ' Session Files are separate from Topic Notes and do not permanently file uploads.' : '';
    if (mountNotice) {
      disposeNotice = mountNotice(content, { text, detail });
      return;
    }
    const status = container.ownerDocument.createElement('p');
    status.setAttribute('role', 'status'); status.textContent = text;
    content.append(status, detail);
  }
  const key = () => host.sessions.normalizeKey(currentContext.props.sessionKey);
  async function load() {
    const pending = ++generation;
    clear();
    if (signal.aborted || !currentContext.presented) return;
    if (!readable()) { message('Connect with read access to view Topic Files.'); return; }
    const sessionKey = key();
    if (!sessionKey) { message('Select a Conversation to view its Topic Files.'); return; }
    if (!sessionKey.startsWith('agent:')) { showFilesLocation(); message('This native Conversation has no exact Topic binding.', { sessionFiles: true }); return; }
    message('Finding this Conversation’s Topic folder…');
    try {
      const response = await host.request('command-center.v1.sessions.topic-context', { schemaVersion: 1, sessionKey });
      if (!current(pending)) return;
      const value = response?.result ?? response;
      if (value?.sessionKey !== sessionKey) throw new Error('The exact Conversation context is unavailable.');
      if (value.status === 'unbound') {
        showFilesLocation();
        message('No Topic assigned. Native groups organize Chats; they do not assign Notes.', { sessionFiles: true });
        return;
      }
      if (value.status !== 'bound' || !value.topicId || !value.sessionId || !value.referenceId) throw new Error('The exact Topic binding is unavailable.');
      showFilesLocation();
      clearNotice();
      childLifetime = new AbortController();
      childContext = { ...currentContext,
        signal: AbortSignal.any([signal, childLifetime.signal]), props: { topicId: value.topicId }
      };
      child = mountWorkspace(content, childContext, state, { panel: true, docked, proposalPanel: { sessionKey: value.sessionKey, sessionId: value.sessionId, referenceId: value.referenceId }, verifyContext: async () => {
        const response = await host.request('command-center.v1.sessions.topic-context', { schemaVersion: 1, sessionKey });
        const latest = response?.result ?? response;
        if (!current(pending) || latest?.status !== 'bound' || latest.sessionKey !== value.sessionKey || latest.sessionId !== value.sessionId || latest.topicId !== value.topicId || latest.referenceId !== value.referenceId) throw new Error('The Conversation’s exact Topic binding changed. Refresh Topic Notes.');
      } });
      if (FIRST_LIVE_FEATURES.topicDocuments) {
        const ownedNavigation = createNativeTopicNavigation({ signal: AbortSignal.any([signal, childLifetime.signal]), get connection() { return host.connection; }, request: (...args) => host.request(...args), sessions: host.sessions });
        sourceNavigation = ownedNavigation;
        attachmentReview = mountTopicAttachmentReview(controls, { host, signal: AbortSignal.any([signal, childLifetime.signal]), binding: value,
          onFiled: document => child?.openFiledDocument(document),
          onSource: source => { if (!current(pending)) throw new Error('The source Conversation view changed.'); return ownedNavigation.open({ topicId: value.topicId, referenceId: source.referenceId, expectedSessionId: source.sessionId, expectedSessionKey: source.sessionKey }); },
          onSourceCancel: () => ownedNavigation.cancel(),
          verifyContext: async () => {
            const response = await host.request('command-center.v1.sessions.topic-context', { schemaVersion: 1, sessionKey });
            const latest = response?.result ?? response;
            if (!current(pending) || latest?.status !== 'bound' || latest.sessionKey !== value.sessionKey || latest.sessionId !== value.sessionId || latest.topicId !== value.topicId || latest.referenceId !== value.referenceId) throw new Error('The Conversation Topic changed. Refresh Files.');
          } });
      }
    } catch (error) {
      if (current(pending) && error?.name !== 'AbortError') message(host.redact(error?.message || 'Topic Notes are unavailable.'));
    }
  }
  let wasReadable = readable();
  const selectedIdentity = () => {
    const row = host.sessions.rows?.find(row => host.sessions.normalizeKey(row.key ?? row.sessionKey) === key());
    return JSON.stringify([row?.sessionId, row?.lifecycleRevision]);
  };
  let identity = selectedIdentity();
  const unsubscribe = host.subscribe(() => {
    const next = readable();
    const nextIdentity = next ? selectedIdentity() : '';
    if (next !== wasReadable || identity !== nextIdentity) { wasReadable = next; identity = nextIdentity; void load(); }
  });
  void load();
  return {
    update(next) {
      const changed = next.props.sessionKey !== currentContext.props.sessionKey || next.props.agentId !== currentContext.props.agentId || next.presented !== currentContext.presented;
      currentContext = next;
      if (changed) void load();
      else if (child && childContext && !signal.aborted && !childLifetime.signal.aborted) {
        // Refresh the host's revocable pane controls without remounting the
        // verified Topic reader or extending its original lifetime.
        childContext = { ...next, props: childContext.props, signal: childContext.signal };
        child.update(childContext);
      }
    },
    focus() { child?.focus?.(); },
    dispose() { generation += 1; lifetime.abort(); unsubscribe(); clear(); disposeShell?.(); container.replaceChildren(); }
  };
}
