import { findSelectedFinanceStatement, readSelectedFinanceStatement } from './finance-knowledge-source.mjs';
import { sameKnowledgeScope } from './topic-knowledge.mjs';

export function mountFinanceStatementSelectionControls(doc, { host, signal, topicId, topicRevision, reader, capture, apply, updateActions }) {
  const area = doc.createElement('div');
  area.className = 'cc-finance-plan-actions';
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const save = doc.createElement('button');
  const reload = doc.createElement('button');
  save.type = reload.type = 'button';
  reload.textContent = 'Reload saved statements';
  area.append(status, save, reload);
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  const writable = () => readable() && host.connection.canWrite;
  let hasAccess = readable();
  let generation = 0;
  let busy = false;
  let dirty = false;
  let revision = null;
  let pending;
  const current = run => readable() && generation === run;
  const editable = () => readable() && !busy && !pending;
  const say = text => { status.textContent = text; };
  function sync() {
    save.textContent = pending ? 'Retry saving statements' : 'Save statement selections';
    save.disabled = busy || !writable() || (!pending && (!dirty || revision === null));
    reload.disabled = busy || !readable();
    updateActions(editable());
  }

  async function load() {
    if (reload.disabled) return;
    const run = ++generation;
    busy = true;
    apply([], false);
    say('Checking saved statement selections…');
    sync();
    try {
      const response = await host.request('command-center.v1.finance-plan.statement-selections', { schemaVersion: 1, topicId });
      if (!current(run)) return;
      const { sources, revision: savedRevision } = response.result ?? response;
      if (!Array.isArray(sources) || !Number.isSafeInteger(savedRevision) || savedRevision < 0) {
        throw new Error('The saved statement selections could not be verified.');
      }
      const restored = [];
      const unavailable = selection => ({ selection, unavailable: true });
      for (const selection of sources) {
        if (!current(run)) return;
        try { restored.push(await readSelectedFinanceStatement(reader, selection, signal)); }
        catch { restored.push(unavailable(selection)); }
      }
      if (restored.some(source => !source.unavailable)) {
        if (restored.length > 1) {
          await Promise.all(restored.map(async (source, index) => {
            if (source.unavailable) return;
            try { await findSelectedFinanceStatement(reader, source.selection); }
            catch { restored[index] = unavailable(source.selection); }
          }));
        }
        const scope = await reader.scope().catch(() => null);
        for (const [index, source] of restored.entries()) {
          if (!sameKnowledgeScope(source.selection, scope)) restored[index] = unavailable(source.selection);
        }
      }
      if (!current(run)) return;
      revision = savedRevision;
      pending = undefined;
      dirty = false;
      apply(restored, true);
      say(restored.some(source => source.unavailable) ? 'A saved statement is unavailable. Replace or remove it to resume the spending comparison.'
        : restored.length ? 'Saved statements verified in Knowledge.' : '');
    } catch (error) {
      if (current(run)) {
        revision = null;
        say(host.redact(error.message || 'Saved statements are unavailable.'));
      }
    } finally {
      if (current(run)) { busy = false; sync(); }
    }
  }

  async function submit() {
    if (save.disabled) return;
    pending ??= { schemaVersion: 1, topicId, expectedTopicRevision: topicRevision, expectedRevision: revision,
      logicalOperationId: crypto.randomUUID(), input: { sources: capture() } };
    const request = pending;
    const run = ++generation;
    busy = true;
    say('Saving statement selections…');
    sync();
    try {
      const response = await host.request('command-center.v1.finance-plan.statement-selections-save', request);
      if (!current(run)) return;
      if ((response.result ?? response).revision !== request.expectedRevision + 1) {
        throw new Error('The statement selection receipt could not be verified.');
      }
      revision = request.expectedRevision + 1;
      pending = undefined;
      dirty = false;
      say('Statement selections saved.');
    } catch (error) {
      if (!current(run)) return;
      if (['conflict', 'invalid-request', 'not-found', 'not-applied', 'unauthenticated', 'capability-unavailable'].includes(error.code)) {
        if (error.code === 'conflict') revision = null;
        pending = undefined;
      }
      say(host.redact(error.message || 'The statement selection save result is unavailable.'));
    } finally {
      if (current(run)) { busy = false; sync(); }
    }
  }

  save.addEventListener('click', () => void submit(), { signal });
  reload.addEventListener('click', () => void load(), { signal });
  sync();
  return {
    area, editable, load,
    edited() {
      dirty = true;
      say(revision === null ? 'Reload saved statements before saving.' : 'Statement selections have unsaved changes.');
      sync();
    },
    connectionChanged() {
      const connected = readable();
      const changed = connected !== hasAccess;
      hasAccess = connected;
      if (changed && !connected) {
        generation += 1;
        busy = dirty = false;
        revision = null;
        pending = undefined;
        say('Connect with read access to open saved statements.');
      }
      sync();
      if (changed && connected) void load();
    }
  };
}
