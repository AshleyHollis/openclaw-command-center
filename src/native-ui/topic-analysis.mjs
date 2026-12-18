// Manual checks evaluate one Topic. Reading the latest result never starts a run.
export function mountTopicAnalysis({ element, host, signal, current }) {
  const pane = element('details');
  pane.className = 'reader-topic-analysis';
  const run = element('button', 'Run analysis');
  run.type = 'button';
  const status = element('p');
  status.setAttribute('role', 'status');
  const proposals = element('div');
  pane.append(element('summary', 'Topic Analysis'),
    element('p', 'Check the Topic name for an explicit category or archive instruction. No changes are applied.'),
    run, status, proposals);
  let topic;
  let revision = 0;
  let busy = false;
  const writable = () => host.connection.canWrite && topic?.lifecycle === 'active' && topic.paraCategory !== 'archive';
  function sync() { run.disabled = busy || !writable(); }
  function reset(next) {
    revision++;
    busy = false;
    pane.open = false;
    topic = next;
    pane.hidden = !topic;
    status.textContent = '';
    proposals.replaceChildren();
    sync();
  }
  async function check(start) {
    if (!topic || busy || !current(topic) || (start && !writable())) return;
    const params = { schemaVersion: 1, topicId: topic.topicId };
    const pending = ++revision;
    const valid = () => pending === revision && current(topic);
    busy = true;
    sync();
    proposals.replaceChildren();
    status.textContent = start ? 'Checking this Topic…' : 'Loading the latest result…';
    try {
      let analysisId;
      if (start) {
        const response = await host.request('command-center.v1.analysis.run',
          { ...params, logicalOperationId: crypto.randomUUID(), input: {} });
        if (!valid()) return;
        const result = response?.result ?? response;
        analysisId = result.value?.analysisId;
        if (!analysisId || result.status !== 'applied') throw new Error();
      }
      const response = await host.request('command-center.v1.analysis.read', params);
      if (!valid()) return;
      const latest = response?.result ?? response;
      if (start && (latest.analysisId !== analysisId || latest.evaluatedCount !== 1)) throw new Error();
      status.textContent = latest.reason;
      for (const suggestion of latest.proposals) {
        const item = element('article');
        item.append(element('strong', suggestion.operation === 'archive' ? 'Proposed archive' :
          'Proposed category · ' + suggestion.paraCategory), element('p', suggestion.reason));
        for (const fact of suggestion.evidence) item.append(element('p', fact));
        proposals.append(item);
      }
    } catch {
      if (valid()) status.textContent = start ? 'Could not confirm the result. Reopen Topic Analysis to check the latest run.' :
        'No result available. Reopen Topic Analysis to try again.';
    } finally {
      if (valid()) { busy = false; sync(); }
    }
  }
  pane.addEventListener('toggle', () => { if (pane.open) void check(false); }, { signal });
  run.addEventListener('click', () => void check(true), { signal });
  reset();
  return { pane, reset, sync };
}
