/** Resolve the linked Topic under the current caller before offering its private analysis view. */
export function mountLinkedTopicView(container, context, { label, mount, selected = context => context.props?.section }) {
  const status = container.ownerDocument.createElement('p');
  status.setAttribute('role', 'status');
  let activation;
  let view;
  const retire = () => { activation?.abort(); view?.dispose(); view = undefined; };
  async function open(next) {
    retire();
    const host = next.host;
    const topicId = next.props?.topicId;
    activation = new AbortController();
    const signal = AbortSignal.any([next.signal, activation.signal]);
    if (next.presented === false) { container.replaceChildren(); return; }
    status.textContent = `Opening ${label}…`;
    container.replaceChildren(status);
    try {
      if (typeof topicId !== 'string' || !topicId || !host.connection.connected || !host.connection.canRead) throw new Error(`Open ${label} from an accessible Topic.`);
      const response = await host.request('command-center.v1.topics.get', { schemaVersion: 1, topicId });
      signal.throwIfAborted();
      const topic = (response?.result ?? response)?.topic;
      if (topic?.topicId !== topicId || topic.lifecycle !== 'active') throw new Error('The linked Topic is unavailable.');
      view = mount(container, { ...next, signal }, { topicName: topic.name, topicRevision: topic.revision,
        returnToTopic: () => host.navigation.openPage({ id: 'topic', params: { topicId } }) });
    } catch (error) {
      if (!signal.aborted) status.textContent = host.redact(error.message);
    }
  }
  void open(context);
  return {
    update(next) {
      const changed = next.props?.topicId !== context.props?.topicId || selected(next) !== selected(context) ||
        next.presented !== context.presented || next.signal !== context.signal;
      context = next;
      if (changed) void open(next);
    },
    dispose() { retire(); status.remove(); }
  };
}
