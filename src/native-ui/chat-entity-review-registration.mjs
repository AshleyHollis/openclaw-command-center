const panelId = 'entity-reviews';
export const validSession = props => typeof props.sessionKey === 'string' && props.sessionKey.trim()
  && (props.agentId === undefined || typeof props.agentId === 'string' && props.agentId.trim());

export function registerChatEntityReviews(host, mount) {
  if (![host.ui.registerPanel, host.ui.openPanel, host.ui.registerAction].every(value => typeof value === 'function')) return () => {};
  const panel = host.ui.registerPanel({ id: panelId, label: 'Entity reviews', icon: 'listChecks', mount });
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
