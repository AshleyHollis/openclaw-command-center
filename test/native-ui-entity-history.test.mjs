import assert from 'node:assert/strict';
import test from 'node:test';
import { createSmsRecipientEstablishment } from '../src/native-ui/sms-recipient-establishment.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { mountNativeEntityHistory } from '../src/native-ui/entity-history-page.mjs';
import { mountHistoryPage } from '../src/native-ui/history-page.mjs';

class Element extends EventTarget {
  constructor(ownerDocument, tag = 'main') {
    super();
    this.ownerDocument = ownerDocument;
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.style = {};
  }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0]; }
  get textContent() { return (this.text ?? '') + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  set textContent(text) { this.text = text; this.children = []; }
  get value() { return this.selectedValue ?? (this.tag === 'select' ? this.children[0]?.value ?? '' : ''); }
  set value(value) { this.selectedValue = value; }
  append(...nodes) { this.children.push(...nodes); }
  insertBefore(node, sibling) { this.children.splice(this.children.indexOf(sibling), 0, node); }
  replaceChildren(...nodes) { this.text = undefined; this.children = nodes.flatMap(node => node?.tag === 'fragment' ? node.children : [node]); }
  replaceWith(node) { this.replacement = node; }
  setAttribute(key, value) { this.attributes[key] = value; }
  focus() { this.ownerDocument.activeElement = this; }
  getRootNode() { return this.ownerDocument; }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find?.(predicate);
      if (found) return found;
    }
  }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const entity = { kind: 'company', agentId: 'main', vaultId: 'fictional', recordId: 'company' };

test('the source filter continues through an empty bounded history window', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const reads = [];
  const cursor = { snapshot: 'a'.repeat(64), offset: 0, sourceOffset: 0 };
  const host = {
    connection: { connected: true, canRead: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.list')) return { configured: true, entities: [{ entityId: 'fixture-company', label: 'Fictional company' }] };
      reads.push(input);
      if (!input.filter) return { rows: [], cursor: null };
      if (!input.cursor) return { rows: [], cursor, coverage: [{ source: 'messenger', scope: 'confirmed-links', visibleCount: 0, limited: true }] };
      return { rows: [{ id: 'older', date: '2026-12-05', kind: 'message', label: 'Later source window',
        messenger: { entityId: 'fixture-company', historyId: 'fictional', messageId: 'older', associationRevision: 1 } }], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    mounted.focus();
    assert.match(document.activeElement.textContent, /Loading Entity history/);
    await tick();
    assert.equal(document.activeElement.tag, 'h1');
    assert.equal(document.activeElement.textContent, 'Entity history');
    const filters = container.find(node => node.attributes['aria-label'] === 'History filters');
    const source = filters.find(node => node.tag === 'select' && node.children[0].value === '');
    source.value = 'messenger';
    filters.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    assert.match(container.textContent, /No accessible originals in this window/u);
    assert.deepEqual(reads.at(-1).filter, { source: 'messenger' });
    const more = container.find(node => node.tag === 'button' && node.textContent === 'Load more');
    assert.equal(more.hidden, false);
    more.dispatchEvent(new Event('click'));
    await tick();
    assert.deepEqual(reads.at(-1).cursor, cursor);
    assert.match(container.textContent, /Later source window/u);
    assert.equal(more.hidden, true);
  } finally { mounted.dispose(); }
});

test('opens the exact noninitial Messenger message in its preserved reader', async () => {
  const document = { createElement: tag => new Element(document, tag),
    createDocumentFragment: () => new Element(document, 'fragment') };
  const container = new Element(document);
  const lifetime = new AbortController();
  const historyId = 'a'.repeat(64);
  const messageId = 'cc-messenger-history-' + 'b'.repeat(64);
  const navigation = [];
  const reads = [];
  const source = { entityId: 'fixture-person', historyId, messageId, associationRevision: 1 };
  const text = 'Fictional exact original.';
  const author = 'Fictional sender';
  const timestamp = '2026-12-01T00:00:00.000Z';
  let returnedMessageId = messageId;
  const host = {
    connection: { connected: true, canRead: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    navigation: { openPage(target) { navigation.push(target); } },
    redact(message) { return message; },
    async request(method, input) {
      if (method === 'command-center.v1.entity-history.list') return { configured: true,
        entities: [{ entityId: source.entityId, label: author }] };
      if (method === 'command-center.v1.entity-history.read') return { rows: [
        { kind: 'message', id: 'fixture', label: author, date: '2026-12-01', messenger: source }], cursor: null };
      if (method === 'command-center.v1.entity-history.messenger.read') {
        assert.deepEqual(input, { schemaVersion: 1, ...source });
        return { author, timestamp, text, position: 12 };
      }
      assert.equal(method, 'command-center.v1.histories.read');
      reads.push(input);
      return { historyId, readOnly: true, title: 'Fictional archive', offset: 12, totalMessages: 13,
        nextOffset: null, hasMore: false, messages: [{ author, timestamp, text,
          messageId: returnedMessageId, detailsJson: '{"unavailableAttachments":["fictional"]}', attachments: [] }] };
    }
  };
  const context = { host, signal: lifetime.signal, presented: true };
  const entityPage = mountNativeEntityHistory(container, context);
  try {
    await tick();
    container.find(node => node.tag === 'button' && node.textContent === 'Open original').dispatchEvent(new Event('click'));
    await tick();
    container.find(node => node.tag === 'button' && node.textContent === 'Open in Imported History').dispatchEvent(new Event('click'));
    assert.deepEqual(navigation, [{ id: 'histories', params: { historyId, messageId, position: '12' } }]);
  } finally { entityPage.dispose(); }

  const preservedPage = mountHistoryPage(container, { ...context, props: navigation[0].params });
  try {
    await tick();
    assert.deepEqual(reads, [{ schemaVersion: 1, historyId, offset: 12, limit: 10 }]);
    assert.equal(document.activeElement.tag, 'article');
    assert.equal(container.find(node => node.tag === 'button' && node.textContent === 'Previous Messages').disabled, true);
    assert.match(container.textContent, /Fictional exact original/u);
    assert.match(container.textContent, /One attachment is unavailable/u);
    assert.match(container.textContent, /Original message and provenance/u);
    returnedMessageId = 'cc-messenger-history-' + 'c'.repeat(64);
    container.find(node => node.tag === 'button' && node.textContent === 'Refresh History').dispatchEvent(new Event('click'));
    await tick();
    assert.match(container.textContent, /The exact preserved message is unavailable/u);
    assert.doesNotMatch(container.textContent, /Fictional exact original/u);
  } finally { preservedPage.dispose(); }
});

test('Entity view clears disclosure when read-capable connection is replaced', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  let result;
  let catalog = [{ entity, label: 'Initial company' }];
  const host = {
    get connection() { return { connected: true, canRead: true }; }, signal: lifetime.signal,
    subscribe() { return () => {}; },
    async request(method) {
      if (method.endsWith('.list')) return { result: { configured: true, entities: catalog } };
      return new Promise(resolve => { result = resolve; });
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    assert.match(container.textContent, /Initial company/u);
    const oldResponse = result;
    catalog = [];
    lifetime.abort();
    assert.doesNotMatch(container.textContent, /Initial company/u);
    oldResponse({ result: { rows: [{ kind: 'quote', id: 'old', label: 'Old protected source' }], cursor: null } });
    await tick();
    assert.equal(container.textContent, '');
    assert.doesNotMatch(container.textContent, /Initial company|Old protected source/u);
  } finally { mounted.dispose(); }
});

test('confirmed Entity history opens the retained email and verifies the issuer attachment', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const requests = [];
  const attachmentRevision = 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const email = { entityId: 'fixture-company', quoteId: 'fixture-quote', quoteRevision: 2 };
  const host = {
    connection: { connected: true, canRead: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      requests.push({ method, input });
      if (method.endsWith('.list')) return { configured: true, entities: [{ entityId: email.entityId, label: 'Fictional company' }] };
      if (method.endsWith('history.read')) return { rows: [{ kind: 'quote', id: 'source', label: 'Quote attachment', date: '2026-12-02', email }], cursor: null };
      if (input.byteOffset !== undefined) return { attachment: { status: 'available', byteOffset: 0, nextOffset: 3,
        complete: true, totalBytes: 3, name: 'Fictional quote.pdf', revision: attachmentRevision, attachmentId: 'fixture-file', contentBase64: 'YWJj' } };
      return { retainedNote: { text: 'Fictional retained note' }, original: { status: 'unavailable' }, quote: { quoteId: email.quoteId } };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    assert.match(container.textContent, /Fictional company.*2026-12-02/u);
    const open = container.find(node => node.tag === 'button' && node.textContent === 'Open original');
    open.dispatchEvent(new Event('click'));
    await tick();
    assert.match(container.textContent, /The original Outlook email is unavailable.*Fictional retained note/u);
    const file = container.find(node => node.tag === 'button' && node.textContent === 'Get quote attachment');
    file.dispatchEvent(new Event('click'));
    // Web Crypto completes on a worker. Immediate queue turns are not a
    // duration bound when this suite runs alongside other package checks.
    const deadline = Date.now() + 2000;
    while (!file.replacement && Date.now() < deadline) await delay(10);
    assert.equal(file.replacement?.download, 'Fictional quote.pdf');
    assert.deepEqual(requests.at(-1).input, { schemaVersion: 1, ...email, byteOffset: 0 });
  } finally { mounted.dispose(); }
});

test('confirmed quote grouping retries the same intent and keeps both original destinations', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const email = { entityId: 'fictional-company', quoteId: 'fictional-quote', quoteRevision: 2 };
  const filedDocument = { entityId: email.entityId, referenceId: 'fictional-filing', associationRevision: 1 };
  const copy = { filedDocument, label: 'Fictional filed copy.pdf', date: '2026-12-03' };
  const descriptor = { topicId: 'fictional-topic', referenceId: filedDocument.referenceId,
    path: copy.label, observedRevision: 'fictional-revision', sourceKind: 'document' };
  const events = [];
  let grouped;
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.list')) return { configured: true, entities: [
        { entityId: email.entityId, entityRevision: 3, kind: 'company', label: 'Fictional company' }
      ] };
      if (method.endsWith('history.read')) return { rows: [{
        kind: 'quote', id: 'fictional-quote-row', label: 'Outlook quote', date: '2026-12-02', email,
        ...(grouped ? { filedCopies: [{ ...copy, groupingId: grouped }] } : { copyCandidates: [copy] })
      }], cursor: null };
      if (method.endsWith('.confirm')) {
        events.push(input);
        if (input.decision === 'group') grouped = input.logicalOperationId;
        else grouped = undefined;
        if (events.length === 1) throw new Error('Fictional response lost after commit');
        return { groupingId: input.logicalOperationId, decision: input.decision };
      }
      if (method.endsWith('.document.read')) {
        assert.deepEqual(input, { schemaVersion: 1, ...filedDocument });
        return { document: descriptor };
      }
      if (method.endsWith('.notes.read')) {
        assert.deepEqual(input, { schemaVersion: 1, ...descriptor, offset: 0 });
        return { contentBase64: 'YWJj', path: copy.label, sourceReference: { topicId: descriptor.topicId, referenceId: descriptor.referenceId },
          revision: descriptor.observedRevision, contentEncoding: 'identity', byteOffset: 0, nextOffset: 3, totalBytes: 3, complete: true };
      }
      assert.deepEqual(input, { schemaVersion: 1, ...email, includeOriginal: true });
      return { retainedNote: { text: 'Original Outlook retained Note' }, original: { status: 'unavailable' }, quote: { quoteId: email.quoteId } };
    }
  };
  const click = label => {
    const control = container.find(node => node.tag === 'button' && node.textContent === label);
    assert.ok(control && !control.disabled, label);
    control.dispatchEvent(new Event('click'));
  };
  const mounted = mountNativeEntityHistory(container, { host, signal, presented: true });
  try {
    await tick();
    click('Confirm same original');
    await tick();
    click('Retry the same copy decision');
    await tick();
    assert.deepEqual(events[0], events[1]);
    assert.deepEqual(events[0], { schemaVersion: 1, action: 'quote-copy', logicalOperationId: grouped, ...email,
      entityRevision: 3, referenceId: filedDocument.referenceId, associationRevision: 1, decision: 'group', expectedGroupingId: null });
    click('Open original');
    await tick();
    assert.match(container.textContent, /Original Outlook retained Note/u);
    click('Open filed copy');
    await tick();
    assert.ok(container.find(node => node.tag === 'a' && node.download === copy.label));
    click('Show separately');
    await tick();
    assert.deepEqual(events[2], { ...events[0], logicalOperationId: events[2].logicalOperationId,
      decision: 'separate', expectedGroupingId: events[0].logicalOperationId });
    assert.match(container.textContent, /Possible filed copy/u);
    assert.match(container.textContent, /Quote copies shown separately/u);
  } finally { mounted.dispose(); }
});

test('automatically grouped native filings retain distinct read buttons without a manual quote decision', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const entityId = 'fictional-company';
  const primary = { entityId, referenceId: 'fictional-primary-file', associationRevision: 1 };
  const duplicate = { entityId, referenceId: 'fictional-duplicate-file', associationRevision: 1 };
  const opens = [];
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.list')) return { configured: true, entities: [
        { entityId, entityRevision: 1, kind: 'company', label: 'Fictional company' }
      ] };
      if (method.endsWith('.document.read')) {
        opens.push(input);
        return { text: input.referenceId, startLine: 1, endLine: 1 };
      }
      assert.equal(method, 'command-center.v1.entity-history.read');
      return { rows: [{ id: 'fictional-grouped-invoice', kind: 'invoice', label: 'Invoice.pdf', filedDocument: primary,
        filedCopies: [{ filedDocument: duplicate, label: 'Copy of invoice.pdf' }] }], cursor: null,
        ...(input.workId ? { work: { loopId: 'fictional-work', title: 'Check invoice', state: 'confirmed', filedDocument: primary } }
          : { currentCommitments: [{ loopId: 'fictional-work', title: 'Check invoice', state: 'confirmed' }] }) };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal, presented: true });
  try {
    await tick();
    for (const label of ['Open original', 'Open filed copy']) {
      const control = container.find(node => node.tag === 'button' && node.textContent === label);
      assert.ok(control);
      control.dispatchEvent(new Event('click'));
      await tick();
    }
    for (const label of ['Open work', 'Open filed original']) {
      const control = container.find(node => node.tag === 'button' && node.textContent === label);
      assert.ok(control, label);
      control.dispatchEvent(new Event('click'));
      await tick();
    }
    assert.deepEqual(opens, [{ schemaVersion: 1, ...primary }, { schemaVersion: 1, ...duplicate }, { schemaVersion: 1, ...primary }]);
    assert.doesNotMatch(container.textContent, /Show separately|Confirm same original/u);
  } finally { mounted.dispose(); }
});

test('Entity refresh reloads the authorized catalogue after the last source is withdrawn', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  let catalogueReads = 0;
  const host = {
    connection: { connected: true, canRead: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method) {
      if (method.endsWith('.list')) return { result: { configured: true, entities: catalogueReads++ === 0 ? [{ entity, label: 'Initial company' }] : [] } };
      return { result: { rows: [{ kind: 'quote', id: 'source', label: 'Fictional source' }], cursor: null } };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    assert.match(container.textContent, /Initial company.*Fictional source/u);
    container.find(node => node.tag === 'button' && node.textContent === 'Refresh history').dispatchEvent(new Event('click'));
    await tick();
    assert.equal(catalogueReads, 2);
    assert.doesNotMatch(container.textContent, /Initial company|Fictional source/u);
  } finally { mounted.dispose(); }
});

test('a bounded Entity catalogue can find and explicitly select an Entity beyond the first page', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const { signal } = new AbortController();
  const found = { entityId: 'fictional-later-company', label: 'Cuttlebrick Works', kind: 'company' };
  const searchCursor = { offset: 12, snapshot: 'a'.repeat(64) };
  const calls = [];
  const host = {
    connection: { connected: true, canRead: true }, signal, subscribe() { return () => {}; },
    async request(method, input) {
      calls.push({ method, input });
      if (method.endsWith('.list')) return input.query
        ? { configured: true, ...(input.searchCursor ? { entities: [found] } : { entities: [], nextSearch: searchCursor }) }
        : { configured: true, entityListTruncated: true, entities: [{ entity, label: 'Initial company' }] };
      return { rows: [], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal, presented: true });
  try {
    await tick();
    const form = container.find(node => node.attributes['aria-label'] === 'Find a person or company');
    assert.ok(form);
    form.find(node => node.tag === 'input').value = '  Cuttlebrick  ';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    assert.deepEqual(calls.at(-1).input, { schemaVersion: 1, query: 'Cuttlebrick' });
    assert.match(container.textContent, /No confirmed people or companies on this page/u);
    form.find(node => node.tag === 'button' && node.textContent === 'More search results').dispatchEvent(new Event('click'));
    await tick();
    assert.deepEqual(calls.at(-1).input, { schemaVersion: 1, query: 'Cuttlebrick', searchCursor });
    const chooser = container.find(node => node.tag === 'select');
    assert.equal(chooser.children[1].textContent, found.label + ' · ' + found.entityId.slice(-8));
    assert.equal(chooser.value, '');
    chooser.value = chooser.children[1].value;
    chooser.dispatchEvent(new Event('change'));
    await tick();
    assert.equal(calls.at(-1).input.entityId, found.entityId);
    form.find(node => node.tag === 'button' && node.textContent === 'Clear search').dispatchEvent(new Event('click'));
    await tick();
    assert.match(container.textContent, /Initial company/u);
    assert.doesNotMatch(container.textContent, /Cuttlebrick Works/u);
  } finally { mounted.dispose(); }
});

test('current commitments open the exact Workboard destination after detail readback', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const entityId = 'fictional-entity';
  const workboard = { availability: 'available', status: 'todo', cardId: 'fictional-card', tenantId: 'fictional-tenant', boardId: 'fictional-board' };
  const work = { loopId: 'fictional-loop', title: 'Confirm fictional availability', state: 'confirmed', dueDate: '2026-12-10',
    dueTimeZone: 'Australia/Brisbane', workboard };
  const navigation = [];
  const host = {
    connection: { connected: true, canRead: true }, signal, subscribe() { return () => {}; },
    navigation: { openPage(target) { navigation.push(target); } },
    async request(method, input) {
      if (method.endsWith('.list')) return { configured: true, entities: [{ entityId, label: 'Fictional company' }] };
      if (input.workId) {
        assert.deepEqual(input, { schemaVersion: 1, entityId, workId: work.loopId });
        return { work };
      }
      return { rows: [], cursor: null, currentCommitments: [{ ...work, workboard: { availability: 'unavailable' } }] };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal, presented: true });
  try {
    await tick();
    assert.match(container.textContent, /Current commitments.*Workboard status unavailable/u);
    container.find(node => node.tag === 'button' && node.textContent === 'Open work').dispatchEvent(new Event('click'));
    await tick();
    assert.match(container.textContent, /Due 2026-12-10 \(Australia\/Brisbane\).*Workboard · todo/u);
    container.find(node => node.tag === 'button' && node.textContent === 'Open Workboard card').dispatchEvent(new Event('click'));
    assert.deepEqual(navigation, [{ pluginId: 'workboard', id: 'workboard', path: ['fictional-board'],
      params: { cardId: 'fictional-card', tenant: 'fictional-tenant' } }]);
  } finally { mounted.dispose(); }
});

test('reviewed retained SMS keeps its exact intent on retry and opens only the linked original', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const entityId = 'fictional-sms-entity';
  const ids = { sourceId: 'a'.repeat(64), messageId: 'b'.repeat(64) };
  const messageRevision = 'c'.repeat(64);
  const timestamp = Date.parse('2026-12-06T12:40:00Z');
  const attempts = [];
  const click = label => {
    const control = container.find(node => node.tag === 'button' && !node.hidden && node.textContent === label);
    assert.ok(control && !control.disabled, label);
    control.dispatchEvent(new Event('click'));
    return control;
  };
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.sms.list')) return { items: [{ ...ids, messageRevision, timestamp, direction: 'received',
        address: '+12025550101', excerpt: 'Fictional preview', associationRevision: null }], window: { pageLimitReached: true, offset: 0 }, nextOffset: null };
      if (method.endsWith('.list')) return { smsConfigured: true, configured: true,
        entities: [{ entityId, entityRevision: 3, kind: 'person', label: 'Fictional person' }] };
      if (method.endsWith('.confirm')) {
        attempts.push(input);
        if (attempts.length === 1) throw Error('Fictional lost reply');
        return { entityId, associationRevision: 1 };
      }
      const sms = { entityId, ...ids, associationRevision: 1 };
      if (method.endsWith('.sms.read')) {
        assert.deepEqual(input, { schemaVersion: 1, ...sms });
        return { original: { timestamp, direction: 'received', address: '+12025550101', text: 'Fictional exact SMS body.' } };
      }
      return { rows: attempts.length < 2 ? [] : [{ kind: 'message', id: 'fictional-sms', label: 'Received SMS', date: '2026-12-06', sms }],
        coverage: [{ source: 'sms', scope: 'confirmed-links', visibleCount: attempts.length < 2 ? 0 : 1,
          retainedSearch: { from: '2026-12-04', through: '2026-12-06' }, partialProviderWindow: true },
          { source: 'messenger', scope: 'unknown', reason: 'not-configured' },
          { source: 'email', scope: 'confirmed-links', visibleCount: 2, from: '2026-12-02', through: '2026-12-04' }], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    click('Link retained SMS');
    await tick();
    assert.match(container.textContent, /Only a portion.*Fictional preview/u);
    click('Review link');
    assert.match(container.textContent, /Link the selected SMS to Fictional person/u);
    const confirm = click('Confirm SMS link');
    await tick();
    assert.equal(click('Retry the same confirmation'), confirm);
    await tick();
    assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(attempts[0], { schemaVersion: 1, action: 'sms-correspondent', logicalOperationId: attempts[0].logicalOperationId,
      entityId, entityRevision: 3, ...ids, messageRevision, expectedRevision: null });
    assert.match(container.textContent, /SMS link confirmed/u);
    assert.match(container.textContent, /SMS · 1 accessible link/u);
    assert.match(container.textContent, /Retained search 2026-12-04 to 2026-12-06 \(UTC\) \u00b7 Only part of the provider search is retained/u);
    assert.match(container.textContent, /Messenger · Source not configured/u);
    assert.match(container.textContent, /Retained email and quote Notes · 2 accessible links · 2026-12-02 to 2026-12-04/u);
    click('Open original');
    await tick();
    assert.match(container.textContent, /From \+12025550101.*Fictional exact SMS body/u);
    assert.doesNotMatch(container.textContent, /Fictional preview/u);
  } finally { mounted.dispose(); }
});

test('retained SMS continuation carries the snapshot revision and can reopen after it changes', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const revision = 'a'.repeat(64);
  const requests = [];
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.sms.list')) {
        requests.push(input);
        if (input.offset > 0) throw Object.assign(new Error('Fictional replaced snapshot'), { code: 'conflict' });
        return { items: [], window: { offset: 0 }, nextOffset: 20, snapshotRevision: revision };
      }
      if (method.endsWith('.list')) return { configured: true, smsConfigured: true,
        entities: [{ entityId: 'fictional-sms-entity', label: 'Fictional person' }] };
      return { rows: [], cursor: null };
    }
  };
  const click = async label => {
    container.find(node => node.tag === 'button' && !node.hidden && node.textContent === label).dispatchEvent(new Event('click'));
    await tick();
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    await click('Link retained SMS');
    await click('Next retained SMS');
    assert.match(container.textContent, /The retained SMS changed. Reopen the review to start again./u);
    await click('Link retained SMS');
    assert.deepEqual(requests, [
      { schemaVersion: 1, entityId: 'fictional-sms-entity', offset: 0 },
      { schemaVersion: 1, entityId: 'fictional-sms-entity', offset: 20, snapshotRevision: revision },
      { schemaVersion: 1, entityId: 'fictional-sms-entity', offset: 0 }
    ]);
  } finally { mounted.dispose(); }
});

test('affiliation date editing retains the exact parties, revision and request across a lost response', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const entities = [
    { entityId: 'fixture-company', entityRevision: 3, kind: 'company', label: 'Fictional Company' }
  ];
  let relationship = { affiliationId: 'fixture-employment', revision: 4, personId: 'fixture-person', companyId: 'fixture-company',
    personRevision: 2, personLabel: 'Fictional Person', companyRevision: 3, companyLabel: 'Fictional Company',
    kind: 'employment', label: 'Fictional Person', from: '2026-12-01', until: null };
  const attempts = [];
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.list')) return { configured: true, entityListTruncated: true, entities };
      if (method.endsWith('.confirm')) {
        attempts.push(input);
        if (attempts.length === 1) throw new Error('Fictional lost response');
        relationship = { ...relationship, revision: 5, until: input.until };
        return { affiliationId: relationship.affiliationId, affiliationRevision: relationship.revision };
      }
      return { rows: [], cursor: null, identityDetails: { aliases: [],
        relationships: input.entityId === relationship.companyId ? [relationship] : [] } };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    const chooser = container.find(node => node.tag === 'label' && node.textContent.startsWith('Person or company')
      && node.children[0]?.tag === 'select').children[0];
    chooser.value = '0';
    chooser.dispatchEvent(new Event('change'));
    await tick();
    const click = name => {
      const control = container.find(node => node.tag === 'button' && !node.hidden && node.textContent === name);
      assert.ok(control, container.textContent);
      control.dispatchEvent(new Event('click'));
    };
    click('Edit affiliation dates');
    const endDate = container.find(node => node.tag === 'label' && node.textContent.startsWith('Ends before')).children[0];
    endDate.value = '2026-12-09';
    const editForm = container.find(node => node.tag === 'form' && node.textContent.includes('Edit affiliation dates'));
    editForm.dispatchEvent(new Event('submit', { cancelable: true }));
    assert.equal(attempts.length, 0);
    click('Confirm affiliation');
    await tick();
    click('Retry the same confirmation');
    await tick();
    assert.deepEqual(attempts[0], {
      schemaVersion: 1, action: 'affiliate', logicalOperationId: attempts[0].logicalOperationId,
      affiliationId: 'fixture-employment', expectedRevision: 4, relationship: 'employment',
      personId: 'fixture-person', personRevision: 2, companyId: 'fixture-company', companyRevision: 3,
      from: '2026-12-01', until: '2026-12-09'
    });
    assert.deepEqual(attempts[1], attempts[0]);
    assert.match(container.textContent, /Affiliation dates updated/u);
    assert.match(container.textContent, /Employment · Fictional Person · From 2026-12-01 · Ends before 2026-12-09/u);
  } finally { mounted.dispose(); }
});

test('the retained SMS review confirms a reusable number separately with the exact period and retry intent', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const person = { entityId: 'fictional-contact-entity', entityRevision: 2, kind: 'person', label: 'Fictional person' };
  const evidence = { sourceKind: 'sms', sourceId: 'a'.repeat(64), messageId: 'b'.repeat(64), messageRevision: 'c'.repeat(64) };
  const evidenceRevision = 'd'.repeat(64);
  const attempts = [];
  const click = label => {
    const control = container.find(node => node.tag === 'button' && !node.hidden && node.textContent === label);
    assert.ok(control && !control.disabled, label);
    control.dispatchEvent(new Event('click'));
  };
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.sms.list')) return { items: [{ ...evidence, direction: 'sent', address: '+12025550101',
        timestamp: Date.parse('2026-12-06'), associationRevision: null }], window: { offset: 0 }, nextOffset: null };
      if (method.endsWith('.list')) return { configured: true, smsConfigured: true, entities: [person] };
      if (method.endsWith('.contact.review')) {
        assert.deepEqual(input, { schemaVersion: 1, entityId: person.entityId, evidence });
        return { entityRevision: person.entityRevision, assignments: [], contact: { kind: 'phone-number',
          role: 'recipient', value: '+12025550101', occurredOn: '2026-12-06', evidence, evidenceRevision } };
      }
      if (method.endsWith('.confirm')) {
        attempts.push(input);
        if (attempts.length === 1) throw Error('Fictional lost response');
        return { assignmentId: 'fictional-assignment', assignmentRevision: 1, entityId: person.entityId, withdrawn: false };
      }
      return { rows: [], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    click('Link retained SMS');
    await tick();
    click('Review link');
    click('Review reusable contact');
    await tick();
    assert.match(container.textContent, /Confirm \+12025550101 for Fictional person as recipient/u);
    click('Confirm reusable contact');
    assert.equal(attempts.length, 0);
    const effectiveFrom = container.find(item => item.tag === 'label' && item.textContent.startsWith('Effective from'));
    effectiveFrom.children[0].value = '2026-12-01';
    click('Confirm reusable contact');
    await tick();
    click('Retry the same contact operation');
    await tick();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.deepEqual(attempts[0], { schemaVersion: 1, action: 'contact-assignment', logicalOperationId: attempts[0].logicalOperationId,
      entityId: person.entityId, entityRevision: person.entityRevision, assignmentId: null, expectedRevision: null,
      evidence, evidenceRevision, from: '2026-12-01', until: null });
    assert.match(container.textContent, /Reusable contact confirmed/u);
  } finally { mounted.dispose(); }
});

test('matching sent SMS uses one exact snapshot across Entities and retries the same request', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const sourceId = 'a'.repeat(64);
  const snapshotRevision = 'b'.repeat(64);
  const attempts = [];
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.sms.list')) return { items: [], window: { offset: 0 }, nextOffset: null, sourceId, snapshotRevision };
      if (method.endsWith('.list')) return { configured: true, smsConfigured: true,
        entities: [{ entityId: 'fictional-entity', entityRevision: 2, kind: 'person', label: 'Fictional person' }] };
      if (method.endsWith('.confirm')) {
        attempts.push(input);
        if (attempts.length === 1) throw Error('Fictional response loss');
        return { sourceId, snapshotRevision, linked: 2, alreadyLinked: 1, unmatched: 3, needsReview: 1, unavailable: 0, notEligible: 4 };
      }
      return { rows: [], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  const click = label => container.find(node => node.tag === 'button' && !node.hidden && node.textContent === label).dispatchEvent(new Event('click'));
  try {
    await tick();
    click('Link retained SMS');
    await tick();
    click('Match sent SMS across Entities');
    await tick();
    click('Retry the same SMS match');
    await tick();
    assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(attempts[0], { schemaVersion: 1, action: 'sms-match-recipients', logicalOperationId: attempts[0].logicalOperationId,
      sourceId, snapshotRevision });
    assert.match(container.textContent, /2 linked · 1 already linked · 3 unmatched · 1 unresolved · 4 skipped/u);
  } finally { mounted.dispose(); }
});

test('quiet creation through snapshot matching refreshes the Entity selector and announces its receipt', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const sourceId = 'a'.repeat(64);
  const snapshotRevision = 'b'.repeat(64);
  const person = { entityId: 'fictional-existing-entity', entityRevision: 2, kind: 'person', label: 'Existing fictional person' };
  const company = { entityId: 'fictional-new-company', entityRevision: 1, kind: 'company', label: 'New fictional company' };
  let catalogueReads = 0;
  const reads = [];
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.sms.list')) return { items: [], window: { offset: 0 }, nextOffset: null, sourceId, snapshotRevision };
      if (method.endsWith('.list')) return { configured: true, smsConfigured: true,
        entities: ++catalogueReads === 1 ? [person] : [company, person] };
      if (method.endsWith('.confirm')) return {
        sourceId, snapshotRevision, created: 1, linked: 2, alreadyLinked: 0, unmatched: 0, needsReview: 0, unavailable: 0, notEligible: 0
      };
      reads.push(input);
      return { rows: [], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    container.find(node => node.textContent === 'Link retained SMS').dispatchEvent(new Event('click'));
    await tick();
    container.find(node => node.textContent === 'Match sent SMS across Entities').dispatchEvent(new Event('click'));
    await tick();
    assert.equal(catalogueReads, 2);
    assert.equal(reads.at(-1).entityId, person.entityId);
    const chooser = document.activeElement;
    assert.deepEqual(chooser.children.map(node => node.textContent), [company.label, person.label]);
    assert.match(container.textContent, /1 new Entity · 2 linked/u);
    chooser.value = '0';
    chooser.dispatchEvent(new Event('change'));
    await tick();
    assert.equal(reads.at(-1).entityId, company.entityId);
  } finally { mounted.dispose(); }
});

test('retained SMS can be kept separate from the selected Entity and withdrawn at the shown revision', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const sourceId = 'a'.repeat(64);
  const messageId = 'b'.repeat(64);
  const messageRevision = 'c'.repeat(64);
  const snapshotRevision = 'd'.repeat(64);
  const attempts = [];
  let keptSeparate = false;
  let protectionRevision;
  const entity = { entityId: 'fictional-entity', entityRevision: 2, kind: 'person', label: 'Fictional person' };
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.sms.list')) {
        assert.equal(input.entityId, entity.entityId);
        return { sourceId, snapshotRevision, items: [{ sourceId, messageId, messageRevision, direction: 'sent',
          timestamp: Date.parse('2026-12-06T01:00:00Z'), address: '+12025550101', associationRevision: null,
          canKeepSeparate: true, keptSeparate, protectionRevision,
          protectionId: protectionRevision ? attempts.at(-1).logicalOperationId : undefined }], window: { offset: 0 }, nextOffset: null };
      }
      if (method.endsWith('.list')) return { configured: true, smsConfigured: true, entities: [entity] };
      if (method.endsWith('.confirm')) {
        attempts.push(input);
        if (attempts.length === 1) throw Error('Fictional response loss');
        keptSeparate = input.action === 'sms-keep-separate';
        protectionRevision = keptSeparate ? 1 : 2;
        return { entityId: entity.entityId, keptSeparate, protectionRevision };
      }
      return { rows: [], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  const button = label => container.find(node => node.tag === 'button' && !node.hidden && node.textContent === label);
  const click = label => button(label).dispatchEvent(new Event('click'));
  try {
    await tick();
    click('Link retained SMS');
    await tick();
    click('Review link');
    click('Keep separate from Fictional person');
    await tick();
    click('Retry the same SMS decision');
    await tick();
    assert.deepEqual(attempts[0], attempts[1]);
    assert.deepEqual(attempts[0], { schemaVersion: 1, action: 'sms-keep-separate', logicalOperationId: attempts[0].logicalOperationId,
      entityId: entity.entityId, entityRevision: 2, sourceId, messageId, messageRevision, expectedRevision: null });
    click('Review link');
    assert.equal(button('Confirm SMS link').disabled, true);
    assert.match(container.textContent, /This SMS is kept separate from Fictional person/u);
    click('Withdraw keep-separate decision');
    await tick();
    assert.equal(attempts[2].expectedRevision, 1);
    assert.equal(attempts[2].expectedProtectionId, attempts[1].logicalOperationId);
    assert.equal(attempts[2].action, 'sms-withdraw-keep-separate');
    assert.match(container.textContent, /Keep-separate decision withdrawn/u);
  } finally { mounted.dispose(); }
});

test('SMS recipient establishment submits the exact original, Knowledge revision, and effective period', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const signal = new AbortController().signal;
  const sent = { messageId: 'fixture-message', messageRevision: 'fixture-message-revision', timestamp: Date.parse('2026-12-06T01:00:00Z'), address: '+12025550109' };
  const page = { sourceId: 'fixture-handset', snapshotRevision: 'fixture-snapshot' };
  const knowledge = { kind: 'company', agentId: 'main', vaultId: 'fictional', recordId: 'fixture-company', revision: 4, hash: 'a'.repeat(64) };
  const attempts = [];
  let saved;
  const panel = createSmsRecipientEstablishment({ document, signal, current: () => true, page, item: sent,
    onSaved(receipt) { saved = receipt; },
    async request(method, input) {
      if (method.endsWith('.lookup')) return { candidates: [{ label: 'Fictional supplier', knowledge }] };
      attempts.push(input);
      if (attempts.length === 1) throw new Error('Fictional lost response');
      return { sourceId: page.sourceId, snapshotRevision: page.snapshotRevision, entityId: 'fixture-entity', linked: 2 };
    }
  });
  panel.find(node => node.type === 'search').value = 'Fictional';
  panel.find(node => node.textContent === 'Find recipient in Knowledge').dispatchEvent(new Event('click'));
  await tick();
  panel.find(node => node.tag === 'select').value = '0';
  panel.find(node => node.textContent === 'Confirm recipient and match sent SMS').dispatchEvent(new Event('click'));
  await tick();
  panel.find(node => node.textContent === 'Retry the same recipient confirmation').dispatchEvent(new Event('click'));
  await tick();
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual({ ...attempts[0], logicalOperationId: null }, { action: 'sms-establish-recipient',
    logicalOperationId: null, ...page, messageId: sent.messageId, messageRevision: sent.messageRevision,
    knowledge, from: '2026-12-06', until: null });
  assert.equal(saved.linked, 2);
});

test('native confirmation uses the selected Knowledge revision and retries the same intent', async () => {
  const document = { createElement: tag => new Element(document, tag) };
  const container = new Element(document);
  const lifetime = new AbortController();
  const attempts = [];
  const knowledge = { kind: 'company', agentId: 'main', vaultId: 'fictional', recordId: 'company-2', revision: 4, hash: 'a'.repeat(64) };
  const host = {
    connection: { connected: true, canRead: true, canWrite: true }, signal: lifetime.signal, subscribe() { return () => {}; },
    async request(method, input) {
      if (method.endsWith('.list')) return { configured: false, entities: [] };
      if (method.endsWith('.lookup')) return { candidates: [{ label: 'Fictional company', knowledge },
        { label: 'Fictional retired record', previouslyLinked: true, knowledge: { ...knowledge, recordId: 'former-company' } }] };
      if (method.endsWith('.confirm')) {
        attempts.push(input);
        if (attempts.length === 1) throw new Error('Lost response');
        return { entityId: 'fictional-entity' };
      }
      return { rows: [], cursor: null };
    }
  };
  const mounted = mountNativeEntityHistory(container, { host, signal: lifetime.signal, presented: true });
  try {
    await tick();
    const search = container.find(node => node.type === 'search');
    search.value = 'Fictional';
    const form = container.find(node => node.tag === 'form' && node.textContent.includes('Find in Knowledge'));
    form.dispatchEvent(new Event('submit'));
    await tick();
    const retired = container.find(node => node.tag === 'li' && node.textContent.includes('Fictional retired record'));
    assert.match(retired.textContent, /Previously linked to an Entity/u);
    assert.equal(retired.find(node => node.tag === 'button'), undefined);
    container.find(node => node.textContent === 'Review record').dispatchEvent(new Event('click'));
    container.find(node => node.textContent === 'Confirm Entity').dispatchEvent(new Event('click'));
    await tick();
    assert.match(container.textContent, /confirmation outcome is unknown/u);
    container.find(node => node.textContent === 'Retry the same confirmation').dispatchEvent(new Event('click'));
    await tick();
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.deepEqual(attempts[0].knowledge, knowledge);
    assert.match(container.textContent, /Entity confirmed/u);
  } finally { mounted.dispose(); }
});
