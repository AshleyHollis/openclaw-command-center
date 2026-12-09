import { attentionStyles } from './attention-styles.mjs';
import { renderEntityReviewCards } from './entity-review-cards.mjs';

const panelId = 'entity-reviews';
const validSession = props => typeof props.sessionKey === 'string' && props.sessionKey.trim()
  && (props.agentId === undefined || typeof props.agentId === 'string' && props.agentId.trim());

function mountChatEntityReviews(container, context) {
  const { ownerDocument: document } = container;
  const { host } = context;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, host.signal, context.signal]);
  const operations = new Map();
  let presented = context.presented;
  let session = context.props;
  let view;
  const readable = () => !signal.aborted && presented && validSession(session)
    && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite === true;
  function render() {
    view?.abort();
    container.replaceChildren();
    if (!readable()) return;
    view = new AbortController();
    const active = AbortSignal.any([view.signal, signal]);
    const root = document.createElement('div');
    root.className = 'cc-command-center-page';
    Object.assign(root.style, { inlineSize: '100%', minInlineSize: '0', padding: '0.75rem' });
    const style = document.createElement('style');
    style.textContent = attentionStyles;
    root.append(style, renderEntityReviewCards(host, { document, signal: active, current: () => !active.aborted && readable(),
      writable, operations, expanded: true }));
    container.append(root);
  }
  let canRead = readable();
  let canWrite = writable();
  const unsubscribe = host.subscribe(() => {
    if (canRead === readable() && canWrite === writable()) return;
    if (!readable()) operations.clear();
    canRead = readable();
    canWrite = writable();
    render();
  });
  const cleanup = () => { view?.abort(); operations.clear(); unsubscribe(); container.replaceChildren(); };
  signal.addEventListener('abort', cleanup, { once: true });
  if (signal.aborted) cleanup();
  else render();
  return {
    update(next) {
      if (presented === next.presented && session.sessionKey === next.props.sessionKey && session.agentId === next.props.agentId) return;
      if (session.sessionKey !== next.props.sessionKey || session.agentId !== next.props.agentId) operations.clear();
      presented = next.presented;
      session = next.props;
      canRead = readable();
      canWrite = writable();
      render();
    },
    dispose() { lifetime.abort(); }
  };
}

export function registerChatEntityReviews(host) {
  if (![host.ui.registerPanel, host.ui.openPanel, host.ui.registerAction].every(value => typeof value === 'function')) return () => {};
  const panel = host.ui.registerPanel({ id: panelId, label: 'Entity reviews', icon: 'listChecks', mount: mountChatEntityReviews });
  const action = host.ui.registerAction({
    id: panelId,
    label: 'Entity reviews',
    placement: 'composer',
    icon: 'listChecks',
    resolve(props) { return { hidden: !validSession(props) || !host.connection.connected || !host.connection.canRead }; },
    run({ host: current, signal, sessionKey, agentId }) {
      if (signal.aborted || current.signal.aborted || !current.connection.connected || !current.connection.canRead
        || !validSession({ sessionKey, agentId })) return;
      current.ui.openPanel(panelId, { sessionKey, agentId });
    }
  });
  return () => { action(); panel(); };
}
