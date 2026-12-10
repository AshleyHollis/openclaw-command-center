import { formatFinanceMoney } from './finance-dashboard.mjs';
import { readFinanceKnowledgeSource } from './finance-knowledge-source.mjs';
import { knowledgeRecordUrl, sameKnowledgeScope } from './topic-knowledge.mjs';

export function mountFinanceStatementEvidence(doc, { host, reader, signal }) {
  const element = (tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text;
    return node;
  };
  const title = element('h3', 'Statement evidence');
  title.tabIndex = -1;
  const panel = element('section', '');
  panel.className = 'cc-finance-statement-evidence';
  panel.setAttribute('aria-label', title.textContent);
  panel.hidden = true;
  const status = element('p', '');
  status.setAttribute('role', 'status');
  const contents = element('div', '');
  panel.append(title, status, contents);
  let generation = 0;
  let reading;
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  function clear() {
    generation += 1;
    reading?.abort();
    contents.replaceChildren();
    status.textContent = '';
    panel.hidden = true;
  }

  async function open(reference, scope, { stillSelected = () => true, saved = false } = {}) {
    if (!readable()) return;
    const run = ++generation;
    reading?.abort();
    reading = new AbortController();
    const readSignal = AbortSignal.any([signal, reading.signal]);
    const current = () => run === generation && readable() && stillSelected();
    if (!current()) return;
    const unavailable = saved ? 'The saved statement version is unavailable.' : 'The original statement version is unavailable. Select the statement again.';
    contents.replaceChildren();
    status.textContent = 'Checking the original statement row...';
    panel.hidden = false;
    title.focus();
    try {
      const activeScope = await reader.scope();
      if (!current() || scope && !sameKnowledgeScope(scope, activeScope)) throw new Error(unavailable);
      const { id, path, sha256 } = reference.export;
      const candidates = (await reader.attachments(id, '.csv')).filter(item => item.sha256 === sha256 && (!path || item.path === path));
      if (!current() || candidates.length !== 1) throw new Error(unavailable);
      const [locator] = candidates;
      const rows = await readFinanceKnowledgeSource({ locator, readAttachment: reader.attachment, signal: readSignal });
      const posting = rows[reference.record - 1];
      if (!posting || !current() || !sameKnowledgeScope(activeScope, await reader.scope())) throw new Error(unavailable);
      if (!current()) return;
      const link = element('a', 'Open Knowledge source record for CSV row ' + reference.record);
      link.href = knowledgeRecordUrl(doc.defaultView.location.href, activeScope, id);
      link.target = '_blank';
      link.rel = 'noopener';
      const identity = element('details', '');
      identity.append(element('summary', 'Attachment version'), element('p', locator.path + ' · SHA-256 ' + sha256));
      contents.append(element('p', locator.name + ' · CSV row ' + reference.record),
        element('p', [posting.date, formatFinanceMoney(posting.amountCents), posting.description].join(' · ')), identity, link);
      status.textContent = '';
      if (title.getRootNode().activeElement === title) link.focus();
    } catch {
      if (current()) status.textContent = unavailable;
    } finally {
      if (run === generation && !current()) clear();
    }
  }

  return {
    panel, clear, open,
    openSaved(evidence, stillSelected, scope) {
      return open({ export: { id: evidence.recordId, sha256: evidence.sha256 }, record: evidence.row }, scope, { saved: true, stillSelected });
    }
  };
}
