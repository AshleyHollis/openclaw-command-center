import { formatFinanceMoney } from './finance-dashboard.mjs';
import { readFinancePostingEvidence } from './finance-knowledge-source.mjs';
import { knowledgeRecordUrl } from './topic-knowledge.mjs';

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
  let reviewing = false;
  const readable = () => !signal.aborted && host.connection.connected && host.connection.canRead;
  function clear() {
    generation += 1;
    reading?.abort();
    reviewing = false;
    contents.replaceChildren();
    status.textContent = '';
    panel.hidden = true;
  }

  async function open(reference, scope, { stillSelected = () => true, saved = false, review } = {}) {
    if (!readable()) return;
    const run = ++generation;
    reading?.abort();
    reading = new AbortController();
    const readSignal = AbortSignal.any([signal, reading.signal]);
    const current = () => run === generation && readable() && stillSelected();
    if (!current()) return;
    reviewing = Boolean(review);
    const unavailable = saved ? 'The saved statement version is unavailable.' : 'The original statement version is unavailable. Select the statement again.';
    contents.replaceChildren();
    status.textContent = 'Checking the original statement row...';
    panel.hidden = false;
    title.focus();
    try {
      const { id, path, sha256 } = reference.export;
      const { locator, posting, scope: originalScope } = await readFinancePostingEvidence({
        reader, reference: { recordId: id, path, sha256, row: reference.record }, scope, signal: readSignal
      });
      if (!current()) return;
      const link = element('a', 'Open Knowledge source record for CSV row ' + reference.record);
      link.href = knowledgeRecordUrl(doc.defaultView.location.href, originalScope, id);
      link.target = '_blank';
      link.rel = 'noopener';
      const identity = element('details', '');
      identity.append(element('summary', 'Attachment version'), element('p', locator.path + ' · SHA-256 ' + sha256));
      contents.append(element('p', locator.name + ' · CSV row ' + reference.record),
        element('p', [posting.date, formatFinanceMoney(posting.amountCents), posting.description].join(' · ')));
      if (posting.direction === 'debit' || posting.direction === 'credit') {
        contents.append(element('p', 'Transaction direction · ' + (posting.direction === 'debit' ? 'Debit' : 'Credit')));
      }
      if (posting.accountId) contents.append(element('p', 'Account in export · ' + posting.accountId));
      else if (review) contents.append(element('p', 'This export does not contain an account identifier.'));
      if (posting.recurringPayee) contents.append(element('p', 'Payee in export · ' + posting.recurringPayee));
      if (review) {
        contents.append(element('p', 'Account in subscription review · ' + review.accountId),
          element('p', 'Subscription in review · ' + review.name));
      }
      contents.append(identity, link);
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
    clearReview() { if (reviewing) clear(); },
    openSaved(evidence, stillSelected, scope, review) {
      return open({ export: { id: evidence.recordId, sha256: evidence.sha256 }, record: evidence.row }, scope, { saved: true, stillSelected, review });
    }
  };
}
