import { attentionStyles } from './attention-styles.mjs';
import { renderEntityReviewCards } from './entity-review-cards.mjs';
import { validSession } from './chat-entity-review-registration.mjs';

export function mountChatEntityReviews(container, context) {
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
