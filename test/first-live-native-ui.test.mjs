import { openTopicDetails } from './support/native-topic-workspace.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

test('Entity history and affiliation review distinguish exact same-name records', { timeout: 30000 }, () => fixture(async page => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.evaluate(async () => {
    const { mountEntityHistory } = await import('/native-ui/entity-history-page.mjs');
    window.historySelections = [];
    window.affiliationConfirmations = [];
    mountEntityHistory(document.querySelector('#mount'), {
      entities: [
        { entityId: 'fictional-person-cedar-one', entityRevision: 1, label: 'Fictional Cedar', kind: 'person' },
        { entityId: 'fictional-person-cedar-two', entityRevision: 2, label: 'Fictional Cedar', kind: 'person' },
        { entityId: 'fictional-company', entityRevision: 3, label: 'Fictional Company', kind: 'company' },
        { entity: { kind: 'person', agentId: 'main', vaultId: 'fixture', recordId: 'fictional-legacy-cedar' }, label: 'Fictional Cedar' }
      ],
      confirmation: {
        canWrite: () => true,
        confirm: intent => window.affiliationConfirmations.push(intent),
        onConfirmed() {}
      },
      read({ entityId, entity }) {
        window.historySelections.push(entityId ?? entity.recordId);
        return { rows: [{ id: 'fixture-source', kind: 'message', date: '2026-12-05', label: 'Original for ' + entityId }], cursor: null };
      }
    });
  });
  const chooser = page.getByRole('combobox', { name: 'Person or company', exact: true });
  assert.deepEqual(await chooser.locator('option').allTextContents(),
    ['Fictional Cedar · edar-one', 'Fictional Cedar · edar-two', 'Fictional Company', 'Fictional Cedar · Record legacy-cedar']);
  await chooser.selectOption({ label: 'Fictional Cedar · Record legacy-cedar' });
  await page.waitForFunction(() => window.historySelections.at(-1) === 'fictional-legacy-cedar');
  await chooser.selectOption({ label: 'Fictional Cedar · edar-two' });
  await page.getByText(/Original for fictional-person-cedar-two/u).waitFor();
  assert.equal(await page.evaluate(() => window.historySelections.at(-1)), 'fictional-person-cedar-two');
  await page.getByText('Confirm identities and affiliations', { exact: true }).press('Enter');
  const person = page.getByRole('combobox', { name: 'Person', exact: true });
  assert.deepEqual(await person.locator('option').allTextContents(),
    ['Select a person', 'Fictional Cedar · edar-one', 'Fictional Cedar · edar-two']);
  await person.selectOption({ label: 'Fictional Cedar · edar-two' });
  await page.getByRole('combobox', { name: 'Company', exact: true }).selectOption({ label: 'Fictional Company' });
  await page.getByRole('button', { name: 'Review affiliation', exact: true }).press('Enter');
  await page.getByText('Fictional Cedar · edar-two works for Fictional Company', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.affiliationConfirmations.length), 0);
  await page.getByRole('button', { name: 'Confirm affiliation', exact: true }).press('Enter');
  const [intent] = await page.evaluate(() => window.affiliationConfirmations);
  assert.equal(intent.personId, 'fictional-person-cedar-two');
  assert.equal(intent.personRevision, 2);
  assert.equal(intent.companyId, 'fictional-company');
}));

test('affiliation search selects exact confirmed parties omitted from the chooser', { timeout: 30000 }, () => fixture(async page => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.evaluate(async () => {
    const { mountEntityHistory } = await import('/native-ui/entity-history-page.mjs');
    window.affiliationConfirmations = [];
    mountEntityHistory(document.querySelector('#mount'), {
      entities: [{ entityId: 'fictional-other', entityRevision: 1, label: 'Other company', kind: 'company' }],
      entityListTruncated: true,
      confirmation: {
        canWrite: () => true,
        request: async (_method, { query }) => ({ entities: query === 'Cedar'
          ? [{ entityId: 'fictional-cedar', entityRevision: 2, label: 'Cedar Surveyor', kind: 'person' }]
          : [{ entityId: 'fictional-builder', entityRevision: 3, label: 'Fictional Builder', kind: 'company' }] }),
        confirm: intent => window.affiliationConfirmations.push(intent),
        onConfirmed() {}
      },
      read: async () => ({ rows: [], cursor: null })
    });
  });
  await page.getByText('Confirm identities and affiliations', { exact: true }).press('Enter');
  for (const [role, query, label] of [['person', 'Cedar', 'Cedar Surveyor'], ['company', 'Builder', 'Fictional Builder']]) {
    const search = page.getByRole('searchbox', { name: 'Find confirmed ' + role, exact: true });
    await search.fill(query);
    await search.press('Enter');
    await page.getByRole('button', { name: 'Use ' + label, exact: true }).press('Enter');
  }
  await page.getByRole('button', { name: 'Review affiliation', exact: true }).press('Enter');
  await page.getByText('Cedar Surveyor works for Fictional Builder', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.affiliationConfirmations), []);
  await page.getByRole('button', { name: 'Confirm affiliation', exact: true }).press('Enter');
  const [intent] = await page.evaluate(() => window.affiliationConfirmations);
  assert.deepEqual([intent.personId, intent.personRevision, intent.companyId, intent.companyRevision],
    ['fictional-cedar', 2, 'fictional-builder', 3]);
}));

test('similar filed invoice commitments identify and open their own work', { timeout: 30000 }, () => fixture(async page => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.evaluate(async () => {
    const { mountEntityHistory } = await import('/native-ui/entity-history-page.mjs');
    const commitments = ['Porch', 'Deck'].map(project => ({
      loopId: 'fixture-' + project.toLowerCase(), title: 'Review the invoice', state: 'confirmed',
      dueDate: '2026-12-10', sourcePath: 'Documents/' + project + '/invoice.pdf',
      filedDocument: { entityId: 'fixture-company', referenceId: 'fixture-file-' + project, associationRevision: 1 }
    }));
    window.workReads = [];
    mountEntityHistory(document.querySelector('#mount'), {
      entities: [{ entityId: 'fixture-company', label: 'Fictional Company', kind: 'company' }],
      read(input) {
        if (input.workId) {
          window.workReads.push(input.workId);
          return { work: commitments.find(work => work.loopId === input.workId) };
        }
        return { rows: [], currentCommitments: commitments, cursor: null };
      },
      readFiledDocument: async () => ({})
    });
  });
  await page.getByRole('heading', { name: 'Current commitments', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Open work for Review the invoice.*Porch\/invoice\.pdf/u }).count(), 1);
  await page.getByRole('button', { name: /Open work for Review the invoice.*Deck\/invoice\.pdf/u }).press('Enter');
  await page.getByRole('button', { name: 'Open filed original', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.workReads), ['fixture-deck']);
}));

test('Entity history can continue a selected source at a narrow viewport', { timeout: 30000 }, () => fixture(async page => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.evaluate(async () => {
    const { mountEntityHistory } = await import('/native-ui/entity-history-page.mjs');
    window.sourceRequests = [];
    const coverage = [{ source: 'messenger', scope: 'confirmed-links', visibleCount: 0, limited: true }];
    const cursor = { snapshot: 'a'.repeat(64), offset: 0, sourceOffset: 0 };
    mountEntityHistory(document.querySelector('#mount'), {
      entities: [{ entityId: 'fictional-company', label: 'Fictional company' }],
      read(input) {
        window.sourceRequests.push(input);
        if (!input.filter?.source) return { rows: [], cursor: null };
        if (!input.cursor) return { rows: [], coverage, cursor };
        return { rows: [{ id: 'fixture-older', kind: 'message', date: '2026-12-05', label: 'Original from the next window' }],
          coverage: [{ source: 'messenger', scope: 'confirmed-links', visibleCount: 1 }], cursor: null };
      }
    });
  });
  await page.getByRole('combobox', { name: /^Source\b/u }).selectOption('messenger');
  await page.getByRole('button', { name: 'Apply filters' }).press('Enter');
  await page.getByText('No accessible originals in this window. Load more to continue.').waitFor();
  await page.getByRole('button', { name: 'Load more' }).press('Enter');
  await page.getByText(/Original from the next window/u).waitFor();
  assert.equal(await page.locator('html').evaluate(element => element.scrollWidth), 390);
  assert.deepEqual(await page.evaluate(() => window.sourceRequests.at(-1)), {
    entityId: 'fictional-company', limit: 12, filter: { source: 'messenger' },
    cursor: { snapshot: 'a'.repeat(64), offset: 0, sourceOffset: 0 }
  });
}));

test('first retained SMS recipient can establish and open its Entity by keyboard', { timeout: 30000 }, () => fixture(async page => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.evaluate(async () => {
    const { mountNativeEntityHistory } = await import('/native-ui/entity-history-page.mjs');
    const scope = new AbortController();
    const sourceId = 'a'.repeat(64);
    const snapshotRevision = 'b'.repeat(64);
    const entity = { entityId: 'fictional-first-entity', entityRevision: 1, kind: 'person', label: 'Fictional recipient' };
    const knowledge = { kind: 'person', agentId: 'main', vaultId: 'fictional', recordId: 'fictional-recipient', revision: 4, hash: 'c'.repeat(64) };
    const item = { sourceId, messageId: 'd'.repeat(64), messageRevision: 'e'.repeat(64),
      timestamp: Date.parse('2026-12-06T01:00:00Z'), direction: 'sent', address: '+12025550109' };
    let created = false;
    window.smsRequests = [];
    const host = {
      connection: { connected: true, canRead: true, canWrite: true }, signal: scope.signal, subscribe() { return () => {}; },
      async request(method, input) {
        window.smsRequests.push({ method, input });
        if (method.endsWith('.sms.list')) return { items: [item], window: { offset: 0 }, nextOffset: null, sourceId, snapshotRevision };
        if (method.endsWith('.list')) return { configured: true, smsConfigured: true, entities: created ? [entity] : [] };
        if (method.endsWith('.lookup')) return { candidates: [{ label: entity.label, knowledge }] };
        if (method.endsWith('.confirm')) {
          created = true;
          return { sourceId, snapshotRevision, entityId: entity.entityId, linked: 1 };
        }
        if (method.endsWith('.sms.read')) return { original: { timestamp: item.timestamp, direction: item.direction,
          address: item.address, text: 'Fictional sent original' } };
        return { rows: [{ kind: 'message', id: 'fictional-sms', label: 'Sent SMS', date: '2026-12-06',
          sms: { entityId: entity.entityId, sourceId, messageId: item.messageId, associationRevision: 1 } }], cursor: null };
      }
    };
    mountNativeEntityHistory(document.querySelector('#mount'), { host, signal: scope.signal, presented: true });
  });
  await page.getByRole('button', { name: 'Link retained SMS', exact: true }).press('Enter');
  assert.equal(await page.getByRole('button', { name: 'Review link', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Review a new recipient' }).press('Enter');
  await page.getByRole('searchbox', { name: 'Recipient name' }).fill('Fictional');
  await page.getByRole('button', { name: 'Find recipient in Knowledge' }).press('Enter');
  await page.getByRole('combobox', { name: 'Knowledge recipient' }).selectOption('0');
  await page.getByRole('button', { name: 'Confirm recipient and match sent SMS' }).press('Enter');
  await page.getByText('Recipient confirmed and 1 sent SMS linked.').waitFor();
  const chooser = page.getByRole('combobox', { name: 'Person or company' });
  assert.equal(await chooser.evaluate(control => control === control.getRootNode().activeElement), true);
  await page.getByRole('button', { name: 'Open original for Sent SMS' }).press('Enter');
  await page.getByText('Fictional sent original', { exact: true }).waitFor();
  const requests = await page.evaluate(() => window.smsRequests);
  assert.deepEqual(requests.find(entry => entry.method.endsWith('.sms.list')).input, { schemaVersion: 1, offset: 0 });
  const creation = requests.find(entry => entry.method.endsWith('.confirm')).input;
  assert.equal(creation.action, 'sms-establish-recipient');
  assert.equal(creation.knowledge.revision, 4);
  assert.equal(creation.snapshotRevision, 'b'.repeat(64));
  assert.equal(creation.messageRevision, 'e'.repeat(64));
  assert.deepEqual(requests.at(-1).input, { schemaVersion: 1, entityId: 'fictional-first-entity',
    sourceId: 'a'.repeat(64), messageId: 'd'.repeat(64), associationRevision: 1 });
}));

// The production plugin mounts in a real DOM. Only the external native host is
// fictional; no internal UI owner is replaced and no live Gateway is contacted.
async function fixture(run, options = {}) {
  const server = createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html lang="en"><title>Fictional first-live host</title><main id="mount"></main></html>'); return; }
    const vendor = { '/native-ui/vendor/markdown-it.mjs': '../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', '/native-ui/vendor/purify.es.mjs': '../node_modules/dompurify/dist/purify.es.mjs' }[req.url];
    const file = vendor ?? (['/release-scope.mjs', '/sources/errors.mjs'].includes(req.url) || /^\/native-ui\/[a-z-]+\.mjs$/.test(req.url) ? `../src${req.url}` : null);
    if (!file) { res.writeHead(404); res.end(); return; }
    try { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(new URL(file, import.meta.url))); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage(); page.setDefaultTimeout(4000);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const mountFixture = () => page.evaluate(async options => {
      const plugin = (await import('/native-ui/entry.mjs')).default;
      const mount = options.shadow ? document.querySelector('#mount').attachShadow({ mode: 'open' }) : document.querySelector('#mount');
      let lifetime = new AbortController(); const pages = new Map(); const subscribers = new Set();
      const topicId = '11111111-1111-4111-8111-111111111111';
      const topic = { topicId, name: 'Fictional project', revision: 4, usable: true, lifecycle: 'active', sourceReferences: [{ topicId, referenceId: 'folder:fictional', sourceSystem: 'obsidian', sourceKind: 'note_folder' }] };
      window.posts = []; window.requests = []; window.opened = []; window.mode = 'success';
      let emailSender = null;
      let emailCompany;
      let emailQuote = null;
      window.recovery = options.recovery ?? { status: 'clear' };
      window.recoveryUnavailable = options.recoveryUnavailable ?? false;
      window.delayActions = options.delayActions ?? []; window.pendingHttp = [];
      window.notes = Array.from({ length: options.paginated ? 51 : 1 }, (_, index) => ({ path: index === 50 ? 'zz-note-50.md' : `note-${index}.md`, revision: 'r1', sourceReference: { topicId, referenceId: `note:${index}` } }));
      window.text = options.large ? 'Large authoritative Note.\n'.repeat(50000) : 'Authoritative Note';
      if (options.filedReview) {
        window.text = 'abc';
        window.notes[0].path = 'Invoice.pdf';
        window.notes[0].revision = 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
        window.notes[0].sourceReference.sourceKind = 'document';
      }
      let view; let context; let scope;
      const host = {
        signal: lifetime.signal, connection: { connected: true, canRead: true, canWrite: true }, redact: text => text,
        subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn); },
        sessions: { open: value => window.opened.push(value) },
        navigation: { openPage(target) {
          window.lastPageTarget = structuredClone(target);
          scope?.abort(); view?.dispose(); scope = new AbortController();
          context = { host: { ...host, signal: AbortSignal.any([lifetime.signal, scope.signal]) }, signal: scope.signal, props: target.params ?? {}, presented: true };
          view = pages.get(target.id).mount(mount, context);
          if (options.focusPage) view.focus?.();
        } },
        async request(method, params) {
          window.requests.push({ method, params });
          if (method.endsWith('histories.read')) {
            if (options.historyRace) {
              const offset = params.offset;
              const attachment = { attachmentId: 'fictional-attachment', filename: 'receipt.txt', totalBytes: options.historyRace.bytes.length,
                declaredBytes: options.historyRace.bytes.length, preservationStatus: 'preserved', revision: options.historyRace.revision };
              return { result: { schemaVersion: 1, historyId: params.historyId, title: 'Fictional preserved history', readOnly: true,
                totalMessages: 3, offset, nextOffset: offset < 2 ? offset + 1 : null, hasMore: offset < 2,
                messages: [{ messageId: `event-${offset}`, author: 'Fictional author', bot: false, timestamp: '2026-01-01T00:00:00Z',
                  text: `Preserved message ${offset + 1}`, detailsJson: '{}', attachments: offset === 1 ? [attachment] : [] }] } };
            }
            const offset = params.offset; const end = Math.min(offset + 10, 30);
            return { result: { schemaVersion: 1, historyId: params.historyId, title: 'Fictional preserved history', readOnly: true,
              totalMessages: 30, offset, nextOffset: end < 30 ? end : null, hasMore: end < 30,
              messages: Array.from({ length: end - offset }, (_, index) => ({ messageId: `event-${offset + index}`,
                author: options.messengerBatch && index === 1 ? 'Another fictional author' : 'Fictional author',
                bot: false, timestamp: '2026-01-01T00:00:00Z', text: `Preserved message ${offset + index + 1}`,
                detailsJson: options.messengerLink ? JSON.stringify({ messageRevision: 'a'.repeat(64), senderAssociationRevision: null }) : '{}',
                attachments: [] })) } };
          }
          if (method.endsWith('histories.attachment-read') && options.historyRace) {
            const held = Promise.withResolvers(); window.pendingAttachment = { params, release: held.resolve };
            await held.promise;
            return { result: { historyId: params.historyId, messageId: params.messageId, attachmentId: params.attachmentId,
              revision: options.historyRace.revision, totalBytes: options.historyRace.bytes.length,
              declaredBytes: options.historyRace.bytes.length, preservationStatus: 'preserved', byteOffset: 0,
              nextOffset: options.historyRace.bytes.length, complete: true, contentBase64: btoa(options.historyRace.bytes) } };
          }
          if (method.endsWith('histories.list')) return { result: { histories: options.duplicateHistories ? ['a', 'b'].map(id => ({
            historyId: id.repeat(64), title: 'Fictional preserved history', readOnly: true, totalMessages: 30
          })) : [] } };
          if (options.sourceEntitySearch && method.endsWith('entity-history.list') && params.query) {
            return { result: { configured: true, entities: [
              { entityId: 'fictional-found-person', entityRevision: 5, kind: 'person', label: 'Cedar Surveyor', reviewTopology: { revision: 0 } },
              { entityId: 'fictional-found-company', entityRevision: 7, kind: 'company', label: 'Cedar Builders' }
            ] } };
          }
          if (options.messengerLink && method.endsWith('entity-history.list')) return { result: { configured: true, entities: [
            { entityId: 'fictional-person', entityRevision: 3, kind: 'person', label: 'Fictional sender' }
          ], entityListTruncated: options.sourceEntitySearch } };
          if (options.messengerLink && method.endsWith('entity-identity.confirm')) {
            if (params.action !== 'messenger-senders') return { result: { associationRevision: 1 } };
            if (window.mode === 'success') { window.mode = 'retried'; throw new Error('Fictional lost receipt'); }
            return { result: { entityId: params.entityId, historyId: params.historyId,
              linked: params.messages.map(item => ({ messageId: item.messageId, associationRevision: 1 })) } };
          }
          if (options.filedReview && method.endsWith('entity-history.list')) return { result: { configured: true, entities: [
            { entityId: 'fictional-company', entityRevision: 2, kind: 'company', label: 'Fictional issuer' }
          ], entityListTruncated: options.sourceEntitySearch } };
          if (options.filedReview && method.endsWith('entity-history.document.review')) return {
            result: { document: { ...params, sourceKind: 'document' }, association: null }
          };
          if (options.filedReview && method.endsWith('entity-identity.lookup')) {
            const knowledge = { kind: 'company', agentId: 'main', vaultId: 'fictional-vault', recordId: 'fictional-supplier',
              revision: 4, hash: 'a'.repeat(64) };
            return { result: { candidates: [{ label: 'Fictional issuer', knowledge }] } };
          }
          if (options.filedReview && method.endsWith('entity-identity.confirm')) return {
            result: { referenceId: params.referenceId, associationRevision: 1, entityId: 'fictional-new-company', entityRevision: 1 }
          };
          if (options.stallSenderCatalogue && method.endsWith('entity-history.list')) return await new Promise(() => {});
          if (options.emailReview && method.endsWith('entity-history.list')) return { result: { configured: true, entities: [
            { entityId: 'fictional-person', entityRevision: 1, kind: 'person', label: 'Fictional sender', reviewTopology: { revision: 0, merged: false } },
            { entityId: 'fictional-company', entityRevision: 2, kind: 'company', label: 'Fictional issuer' }
          ], entityListTruncated: options.sourceEntitySearch } };
          if (options.emailReview && method.endsWith('entity-history.email.review')) {
            if (params.topicId !== topicId || params.referenceId !== 'note:0' || params.path !== 'note-0.md' || params.observedRevision !== 'r1') {
              return { result: { evidence: null } };
            }
            const evidence = { sourceExternalId: 'fixture-email', sourceVersion: 'fixture-source-version', outcomeId: 'fixture-retained', noteRevision: 'r1' };
            if (params.attachmentId === 'fixture-attachment') return { result: { evidence, quote: emailQuote, attachment: {
              status: 'available', attachmentId: params.attachmentId, byteOffset: 0, nextOffset: 3, complete: true, totalBytes: 3,
              name: 'Quote.pdf', contentBase64: 'YWJj',
              revision: 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
            } } };
            if (!params.includeOriginal) return { result: { evidence } };
            return { result: { evidence, sender: emailSender, company: emailCompany,
              ...(options.emailIdentityRequest ? { identityWork: [
                ...Array.from({ length: 12 }, (_, index) => ({ loopId: 'fictional-sibling-' + index, revision: 1, title: 'Fictional sibling ' + index })),
                { loopId: 'fictional-reply', revision: 5, title: 'Confirm fictional timing' }
              ] } : {}),
              original: { status: 'available', subject: 'Fictional quote email', sender: { address: 'sender@example.test' }, text: 'Fictional message' },
              attachments: { files: options.emailWithoutQuote ? [] : [{ attachmentId: 'fixture-attachment', name: 'Quote.pdf', totalBytes: 3 }], complete: true } } };
          }
          if (options.emailIdentityRequest && method.endsWith('entity-identity.review.preview')) {
            return { result: { plan: { planDigest: 'sha256:' + 'a'.repeat(64) } } };
          }
          if (options.emailIdentityRequest && method.endsWith('entity-identity.review.inbox')) {
            return { result: { requestId: 'fictional-sender-review', requestRevision: 1, plan: { planDigest: 'sha256:' + 'a'.repeat(64) },
              ...(options.pendingSenderPublication ? { publication: 'pending' }
                : { publication: 'available', attentionEpisodeId: 'fictional-sender-episode' }) } };
          }
          if (options.emailReview && method.endsWith('entity-identity.confirm')) {
            if (params.action === 'request-review') {
              if (options.pendingSenderPublication && !window.lostSenderPublication) {
                window.lostSenderPublication = true;
                throw new Error('Fictional response lost after receipt commit');
              }
              return { result: { requestId: 'fictional-sender-review', requestRevision: 1, planDigest: params.planDigest } };
            }
            if (params.action === 'email-sender') {
              emailSender = { entityId: params.entityId, revision: 1 };
              return { result: { associationRevision: 1 } };
            }
            if (params.action === 'email-company') {
              const first = !emailCompany;
              emailCompany = { entityId: params.entityId, revision: 1 };
              if (options.emailWithoutQuote && first) throw new Error('Fictional response lost after commit');
              return { result: { associationRevision: 1 } };
            }
            emailQuote = { entityId: params.entityId, quoteId: 'fixture-quote', quoteDate: params.quoteDate, revision: 1 };
            return { result: { quoteId: emailQuote.quoteId } };
          }
          if (options.rpcCreation && method.endsWith('sessions.creation.inspect')) {
            return { schemaVersion: 1, status: 'clear', result: { status: 'clear', topicId } };
          }
          if (method.endsWith('sessions.create')) {
            if (options.rpcCreation) return { schemaVersion: 1, status: 'applied', logicalOperationId: params.logicalOperationId,
              result: { logicalOperationId: params.logicalOperationId, value: { sessionId: 'receipt-session',
                sourceReference: { topicId, referenceId: 'session:new' } } } };
            return { result: { key: 'agent:fictional:new', sessionId: 'new-id', revision: 'fictional-revision' } };
          }
          if (method.endsWith('sources.status')) return { result: { schemaVersion: 1, mode: 'ready', unavailableCapabilities: [] } };
          if (method.endsWith('topics.list')) return { result: { activeGroups: { project: [topic], area: [], resource: [] } } };
          if (method.endsWith('topics.get')) return { result: { topic: window.wrongTopic ? { ...topic, topicId: 'wrong-topic' } : structuredClone(topic) } };
          if (method.endsWith('notes.browse')) {
            if (window.notesUnavailable) throw new Error('Notes are unavailable.');
            const offset = params.offset ?? 0; const next = Math.min(offset + 50, window.notes.length);
            return { result: { notes: window.notes.slice(offset, next), offset, total: window.notes.length, hasMore: next < window.notes.length, nextOffset: next, cursor: 'fictional-cursor' } };
          }
          if (method.endsWith('notes.read')) {
            const note = structuredClone(window.notes.find(note => note.sourceReference.referenceId === params.referenceId));
            const bytes = new TextEncoder().encode(window.text); const end = Math.min(params.offset + 16384, bytes.length);
            const value = { ...note, contentEncoding: 'identity', contentBase64: btoa(String.fromCharCode(...bytes.subarray(params.offset, end))), byteOffset: params.offset, nextOffset: end, totalBytes: bytes.length, complete: end === bytes.length };
            if (window.wrongNote) value.sourceReference.referenceId = 'note:unrelated';
            if (window.delayRead) { window.delayRead = false; await new Promise(resolve => { window.finishRead = resolve; }); }
            return { result: value };
          }
          if (method.endsWith('sessions.browse')) return { result: { topicId, conversations: [{ referenceId: 'session:primary', sessionId: 'primary-id', status: 'open', isPrimary: true }, { referenceId: 'session:new', sessionId: 'new-id', status: 'open', isPrimary: false }] } };
          if (method.endsWith('sessions.resolve-native')) {
            if (params.referenceId === 'session:created') {
              if (params.expectedSessionId !== 'created-id') throw new Error('The exact expected Session generation changed.');
              return { sessionKey: 'agent:fictional:created' };
            }
            return { result: { sessionKey: params.referenceId === 'session:primary' ? 'agent:fictional:primary' : 'agent:fictional:new' } };
          }
          throw new Error(`Unsupported native host call: ${method}`);
        },
        async httpRequest(request, { signal }) {
          const body = JSON.parse(request.body); window.posts.push({ ...request, body });
          if (body.action.startsWith('conversations.creation.')) {
            const current = structuredClone(window.recovery);
            let value;
            if (body.action.endsWith('.inspect')) value = { schemaVersion: 1, ...current, result: { action: body.action, topicId, ...current.result } };
            else if (body.action.endsWith('.reconcile')) value = { schemaVersion: 1, status: window.reconcileStatus ?? 'applied', logicalOperationId: body.logicalOperationId, result: { action: body.action, topicId, referenceId: 'session:new' } };
            else value = { schemaVersion: 1, status: 'acknowledged', logicalOperationId: body.logicalOperationId, result: { action: body.action, topicId, referenceId: body.referenceId } };
            if (window.wrongRecoveryId) value.logicalOperationId = '33333333-3333-4333-8333-333333333333';
            if (window.wrongRecoveryReference) value.result.referenceId = 'session:unrelated';
            if (window.delayActions.includes(body.action)) await new Promise(resolve => { window.pendingHttp.push({ action: body.action, resolve }); });
            if (window.recoveryUnavailable) throw new Error('Recovery unavailable');
            if (body.action.endsWith('.acknowledge')) window.recovery = { status: 'clear' };
            if (body.action.endsWith('.reconcile')) window.recovery = { ...current, status: value.status, result: { ...current.result, referenceId: value.result.referenceId } };
            return { status: 200, body: JSON.stringify(value) };
          }
          if (!window.ignoreClaim) window.recovery = { status: 'unknown', logicalOperationId: body.logicalOperationId, result: { expectedTopicRevision: body.expectedRevision, label: body.label ?? `Topic Conversation ${body.logicalOperationId}` } };
          if (window.mode === 'unknown') throw new Error('Connection lost');
          if (window.mode === 'delay') await new Promise((resolve, reject) => { window.finishPost = resolve; signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }); });
          if (window.mode === 'ignore-abort') await new Promise(resolve => { window.finishPost = resolve; });
          if (!window.ignoreClaim) window.recovery = { ...window.recovery, status: 'applied', result: { ...window.recovery.result, referenceId: 'session:new' } };
          return { status: 200, body: JSON.stringify({ schemaVersion: 1, status: 'applied', logicalOperationId: body.logicalOperationId, result: {
            action: window.wrongCreationAction ? 'conversations.creation.acknowledge' : body.action,
            topicId: window.wrongCreationTopic ? 'fictional-foreign-topic' : body.topicId,
            referenceId: 'session:new'
          } }) };
        },
        ui: { registerPanel() { return () => {}; }, registerPage(page) { pages.set(page.id, page); return () => pages.delete(page.id); }, registerNavigation() { return () => {}; } }
      };
      if (options.rpcCreation) delete host.httpRequest;
      window.stop = plugin.activate(host); window.registeredPages = [...pages.keys()];
      window.mountDeferredForms = async () => {
        const { createNativeCreationForm, createNativeNoteCreationForm } = await import('/native-ui/creation-form.mjs');
        const { createNativeState } = await import('/native-ui/mutations.mjs');
        const args = { host, state: createNativeState(lifetime.signal), document, signal: lifetime.signal, presented: () => true, onCreated() {} };
        const forms = [createNativeCreationForm(args), createNativeNoteCreationForm({ ...args, getTopic: () => topic })];
        document.querySelector('#mount').replaceChildren(...forms.map(value => value.form));
        for (const value of forms) { value.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); value.sync(); }
      };
      window.navigate = id => host.navigation.openPage({ id, params: { topicId } });
      window.openHistory = historyId => host.navigation.openPage({ id: 'histories', params: { historyId } });
      window.updateHistory = props => { context = { ...context, props: structuredClone(props) }; view.update(context); };
      window.setConnection = patch => { Object.assign(host.connection, patch); for (const fn of subscribers) fn(); };
      window.replaceConnection = () => { host.connection = { ...host.connection }; context.host.connection = host.connection; for (const fn of subscribers) fn(); };
      window.setPolicy = patch => { Object.assign(topic, patch); window.navigate('topic'); };
      window.setPresented = presented => view.update({ ...context, presented });
      window.reactivate = () => { scope?.abort(); view?.dispose(); window.stop(); lifetime.abort(); lifetime = new AbortController(); host.signal = lifetime.signal; window.stop = plugin.activate(host); window.navigate('topic'); };
      window.dispose = () => { scope?.abort(); view?.dispose(); window.stop(); lifetime.abort(); };
      window.navigate(options.start ?? 'topics');
    }, options);
    await mountFixture();
    await run(page, { reload: async () => { await page.reload(); await mountFixture(); } });
  } finally {
    await browser?.close();
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  }
}

test('Imported History distinguishes preserved histories with the same title', { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => window.openHistory());
  await page.getByRole('button', { name: 'Read Fictional preserved history · aaaaaaaa', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Read Fictional preserved history · bbbbbbbb', exact: true }).press('Enter');
  await page.getByText('Messages 1–10 of 30.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.requests.find(row => row.method.endsWith('histories.read')).params.historyId),
    'b'.repeat(64));
}, { duplicateHistories: true }));

test('Imported History Previous returns to the actual prior byte-limited page', { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => window.openHistory('a'.repeat(64)));
  await page.getByText('Messages 1–10 of 30.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next Messages', exact: true }).click();
  await page.getByText('Messages 11–20 of 30.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next Messages', exact: true }).click();
  await page.getByText('Messages 21–30 of 30.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Previous Messages', exact: true }).click();
  await page.getByRole('button', { name: 'Next Messages', exact: true }).waitFor({ state: 'visible' });
  assert.equal(await page.getByRole('status').textContent(), 'Messages 11–20 of 30.');
  await page.getByRole('button', { name: 'Previous Messages', exact: true }).click();
  await page.getByText('Messages 1–10 of 30.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Previous Messages', exact: true }).isDisabled(), true);
}));

const historyRaceBytes = 'Fictional receipt bytes.\n';

test('Imported History confirms the selected Messenger original from the keyboard', { timeout: 30000 }, () => fixture(async page => {
  const historyId = 'b'.repeat(64);
  await page.evaluate(id => window.openHistory(id), historyId);
  const message = page.locator('article').filter({ hasText: 'Preserved message 3' });
  await message.getByRole('button', { name: 'Link Messenger sender', exact: true }).press('Enter');
  await message.getByRole('combobox', { name: 'Sender Entity', exact: true }).selectOption('fictional-person');
  await message.getByRole('button', { name: 'Confirm Messenger sender', exact: true }).press('Enter');
  await message.getByText('Messenger sender confirmed.', { exact: true }).waitFor();
  const [request] = await page.evaluate(() => window.requests.filter(item => item.method.endsWith('entity-identity.confirm')));
  assert.deepEqual({ ...request.params, logicalOperationId: 'fictional-operation' }, {
    schemaVersion: 1, action: 'messenger-sender', entityId: 'fictional-person', entityRevision: 3,
    historyId, messageId: 'event-2', messageRevision: 'a'.repeat(64), expectedRevision: null, logicalOperationId: 'fictional-operation'
  });
}, { messengerLink: true }));

test('Imported History confirms only the checked Messenger originals and retries the exact group', { timeout: 30000 }, () => fixture(async page => {
  await page.setViewportSize({ width: 390, height: 820 });
  const historyId = 'b'.repeat(64);
  await page.evaluate(id => window.openHistory(id), historyId);
  const message = page.locator('article').filter({ has: page.getByText('Preserved message 3', { exact: true }) });
  await message.getByRole('button', { name: 'Link Messenger sender', exact: true }).press('Enter');
  const search = message.getByRole('searchbox', { name: 'Find confirmed Messenger sender', exact: true });
  await search.fill('Cedar');
  await search.press('Enter');
  await message.getByRole('button', { name: 'Use Cedar Surveyor', exact: true }).press('Enter');
  assert.equal(await message.getByRole('combobox', { name: 'Sender Entity', exact: true }).inputValue(), 'fictional-found-person');
  assert.equal(await message.getByRole('checkbox', { name: /Preserved message 2$/u }).count(), 0);
  const extra = message.getByRole('checkbox', { name: /Preserved message 4$/u });
  assert.equal(await extra.isChecked(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await extra.press('Space');
  await message.getByRole('button', { name: 'Confirm sender for 2 messages', exact: true }).press('Enter');
  await message.getByRole('button', { name: 'Retry the same confirmation', exact: true }).press('Enter');
  await message.getByText('Messenger sender confirmed for 2 messages.', { exact: true }).waitFor();
  const requests = await page.evaluate(() => window.requests.filter(item => item.method.endsWith('entity-identity.confirm')).map(row => row.params));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(requests[0].entityRevision, 5);
  assert.deepEqual(requests[0].messages.map(item => item.messageId), ['event-2', 'event-3']);
  assert.equal(requests[0].historyId, historyId);
}, { messengerLink: true, messengerBatch: true, sourceEntitySearch: true }));
const historyRace = { bytes: historyRaceBytes, revision: createHash('sha256').update(historyRaceBytes).digest('hex') };

test('equivalent retained History context preserves a held attachment and its byte-limited page', { timeout: 30000 }, () => fixture(async page => {
  const historyId = 'a'.repeat(64); const downloads = [];
  page.on('download', download => downloads.push(download));
  await page.evaluate(id => window.openHistory(id), historyId);
  await page.getByText('Messages 1–1 of 3.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next Messages', exact: true }).click();
  await page.getByText('Messages 2–2 of 3.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('histories.read')).map(row => row.params.offset)), [0, 1]);
  await page.getByRole('button', { name: 'Download receipt.txt', exact: true }).click();
  await page.waitForFunction(() => Boolean(window.pendingAttachment));
  await page.evaluate(id => window.updateHistory({ historyId: id }), historyId);
  assert.equal(await page.getByRole('status').textContent(), 'Reading receipt.txt…');
  assert.deepEqual(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('histories.read')).map(row => row.params.offset)), [0, 1]);
  await page.evaluate(() => window.pendingAttachment.release());
  await page.getByText('Verified preserved export bytes for receipt.txt. Download started.', { exact: true }).waitFor();
  assert.equal(downloads.length, 1);
  const downloaded = await readFile(await downloads[0].path());
  assert.equal(downloaded.length, Buffer.byteLength(historyRaceBytes));
  assert.equal(createHash('sha256').update(downloaded).digest('hex'), historyRace.revision);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('histories.attachment-read')).map(row => row.params.offset)), [0]);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('histories.read')).map(row => row.params.offset)), [0, 1]);
  await page.getByRole('button', { name: 'Next Messages', exact: true }).click();
  await page.getByText('Messages 3–3 of 3.', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('histories.read')).map(row => row.params.offset)), [0, 1, 2]);
}, { historyRace }));

test('changed History identity cancels a held attachment result', { timeout: 30000 }, () => fixture(async page => {
  const downloads = []; page.on('download', download => downloads.push(download));
  await page.evaluate(() => window.openHistory('a'.repeat(64)));
  await page.getByText('Messages 1–1 of 3.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next Messages', exact: true }).click();
  await page.getByRole('button', { name: 'Download receipt.txt', exact: true }).click();
  await page.waitForFunction(() => Boolean(window.pendingAttachment));
  await page.evaluate(() => window.updateHistory({ historyId: 'b'.repeat(64) }));
  await page.getByText('Messages 1–1 of 3.', { exact: true }).waitFor();
  await page.evaluate(() => window.pendingAttachment.release());
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  assert.equal(downloads.length, 0);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('histories.read')).map(row => [row.params.historyId, row.params.offset])),
    [['a'.repeat(64), 0], ['a'.repeat(64), 1], ['b'.repeat(64), 0]]);
}, { historyRace }));

for (const name of ['Topic context', 'hidden view', 'read authority loss', 'disconnect and reconnect', 'connection replacement', 'navigation', 'disposal'])
  test(`${name} invalidates a held History attachment`, { timeout: 30000 }, () => fixture(async page => {
    const downloads = []; page.on('download', download => downloads.push(download));
    await page.evaluate(() => window.openHistory('a'.repeat(64)));
    await page.getByText('Messages 1–1 of 3.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Next Messages', exact: true }).click();
    await page.getByRole('button', { name: 'Download receipt.txt', exact: true }).click();
    await page.waitForFunction(() => Boolean(window.pendingAttachment));
    await page.evaluate(name => {
      if (name === 'Topic context') window.updateHistory({ historyId: 'a'.repeat(64), topicId: 'fictional-other-topic' });
      if (name === 'hidden view') window.setPresented(false);
      if (name === 'read authority loss') window.setConnection({ canRead: false });
      if (name === 'disconnect and reconnect') { window.setConnection({ connected: false }); window.setConnection({ connected: true }); }
      if (name === 'connection replacement') window.replaceConnection();
      if (name === 'navigation') window.openHistory('b'.repeat(64));
      if (name === 'disposal') window.dispose();
    }, name);
    await page.evaluate(() => window.pendingAttachment.release());
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    assert.equal(downloads.length, 0);
  }, { historyRace }));

test('Conversation creation waits for a current server inspection before enabling a new ID', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  await page.waitForFunction(() => window.pendingHttp.length === 1);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body)), [{ schemaVersion: 1, action: 'conversations.creation.inspect', topicId: '11111111-1111-4111-8111-111111111111' }]);
  await page.evaluate(() => window.pendingHttp.shift().resolve());
  await page.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
  assert.equal(await page.evaluate(() => window.posts.length), 1);
}, { start: 'topic', delayActions: ['conversations.creation.inspect'] }));

const recoveredCreation = (status) => ({ status, logicalOperationId: '22222222-2222-4222-8222-222222222222',
  result: { expectedTopicRevision: 1, label: 'Original server-owned label', ...(status === 'applied' ? { referenceId: 'session:new' } : {}) } });

test('native shadow form keeps exact keyboard focus through unknown creation, reconciliation and acknowledgement', { timeout: 30000 }, () => fixture(async page => {
  assert.equal(await page.getByRole('region', { name: 'Topic Notes workspace' }).evaluate(node => getComputedStyle(node).display), 'grid');
  await openTopicDetails(page);
  await page.evaluate(() => { window.mode = 'unknown'; });
  const submit = page.getByRole('button', { name: 'Create Conversation', exact: true });
  await submit.focus(); await page.keyboard.press('Enter');
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  const check = page.getByRole('button', { name: 'Check creation outcome', exact: true });
  assert.equal(await check.evaluate(node => node.matches(':focus')), true, 'Unknown creation must retain an exact keyboard recovery path in the native shadow root');
  await page.keyboard.press('Enter');
  const open = page.getByRole('button', { name: 'Open created Conversation', exact: true });
  await open.waitFor();
  assert.equal(await open.evaluate(node => node.matches(':focus')), true, 'Reconciliation must move focus off its now-hidden Check action');
  const acknowledge = page.getByRole('button', { name: 'Acknowledge created Conversation', exact: true });
  await acknowledge.focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#mount').shadowRoot.querySelector('button[type=submit]').disabled);
  assert.equal(await submit.evaluate(node => node.matches(':focus')), true, 'Acknowledgement must move focus off its now-hidden action');
}, { start: 'topic', shadow: true }));

for (const mismatch of ['Action', 'Topic']) test(`a forged native creation ${mismatch.toLowerCase()} is retained as unknown without opening a Session`, { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.evaluate(mismatch => { window[`wrongCreation${mismatch}`] = true; }, mismatch);
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  const posted = await page.evaluate(() => window.posts[1].body);
  assert.equal(posted.action, 'conversations.create');
  assert.equal(posted.topicId, '11111111-1111-4111-8111-111111111111');
  assert.match(await page.getByRole('status').filter({ hasText: 'Conversation creation outcome' }).textContent(), /outcome is unknown/i);
}, { start: 'topic' }));

test('late recovery settlement does not steal newer keyboard focus in the native shadow root', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  const check = page.getByRole('button', { name: 'Check creation outcome', exact: true });
  await check.waitFor(); await check.focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.pendingHttp.length === 1);
  const refresh = page.getByRole('button', { name: 'Refresh Notes', exact: true });
  await refresh.focus();
  await page.evaluate(() => window.pendingHttp.shift().resolve());
  await page.getByRole('button', { name: 'Open created Conversation', exact: true }).waitFor();
  assert.equal(await refresh.evaluate(node => node.matches(':focus')), true);
}, { start: 'topic', shadow: true, recovery: recoveredCreation('unknown'), delayActions: ['conversations.creation.reconcile'] }));

test('a fresh activation recovers original unknown intent and requires explicit reconcile, open and acknowledgement', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), 'Original server-owned label');
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect']);
  await page.getByRole('button', { name: 'Check creation outcome', exact: true }).click();
  await page.getByRole('button', { name: 'Open created Conversation', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.opened), []);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Open created Conversation', exact: true }).click();
  await page.waitForFunction(() => window.opened.length === 1);
  assert.deepEqual(await page.evaluate(() => window.opened[0]), { sessionKey: 'agent:fictional:new', agentId: 'fictional' });
  await page.getByRole('button', { name: 'Acknowledge created Conversation', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
  const posts = await page.evaluate(() => window.posts.map(row => row.body));
  const base = { schemaVersion: 1, topicId: '11111111-1111-4111-8111-111111111111', logicalOperationId: '22222222-2222-4222-8222-222222222222' };
  assert.deepEqual(posts.slice(1), [{ ...base, action: 'conversations.creation.reconcile' }, { ...base, action: 'conversations.creation.acknowledge', referenceId: 'session:new' }]);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('New deliberate label');
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.waitForFunction(() => window.opened.length === 2);
  const created = await page.evaluate(() => window.posts.at(-1).body);
  assert.equal(created.action, 'conversations.create'); assert.equal(created.expectedRevision, 4);
  assert.notEqual(created.logicalOperationId, base.logicalOperationId);
}, { start: 'topic', recovery: recoveredCreation('unknown') }));

test('document reload recovers a server-owned applied receipt without any browser intent storage', { timeout: 30000 }, () => fixture(async (page, { reload }) => {
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Open created Conversation', exact: true }).waitFor();
  await reload();
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Open created Conversation', exact: true }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), 'Original server-owned label');
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect']);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}, { start: 'topic', recovery: recoveredCreation('applied') }));

test('native creation hands the verified receipt incarnation to the resolver without rereading the roster', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Fictional native receipt');
  await page.evaluate(() => { window.requests.length = 0; });
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.waitForFunction(() => window.opened.length === 1);
  const { resolver, catalogReads } = await page.evaluate(() => ({
    resolver: window.requests.find(row => row.method.endsWith('sessions.resolve-native')).params,
    catalogReads: window.requests.filter(row => row.method.endsWith('sessions.browse')).length
  }));
  assert.equal(catalogReads, 0);
  assert.equal(resolver.referenceId, 'session:new');
  assert.equal(resolver.expectedSessionId, 'receipt-session');
}, { start: 'topic', rpcCreation: true }));

test('Topics loads secondary page modules only when their registered pages open', { timeout: 30000 }, () => fixture(async page => {
  const fetched = path => page.evaluate(modulePath => performance.getEntriesByType('resource')
    .some(entry => new URL(entry.name).pathname === '/native-ui/' + modulePath), path);
  const pages = [
    ['topic', 'topic-page.mjs', 'Fictional project'],
    ['entity-history', 'entity-history-page.mjs', 'Entity history'],
    ['histories', 'history-page.mjs', 'Imported History'],
    ['attention', 'attention-page.mjs', 'Command Center'],
    ['planner', 'attention-page.mjs', 'Planner']
  ];
  await page.getByRole('heading', { name: 'Topics', exact: true }).waitFor();
  assert.equal(await fetched('topic-notes-panel.mjs'), false);
  assert.equal(await fetched('entity-review-cards.mjs'), false);
  assert.equal(await fetched('attention-styles.mjs'), false);
  for (const [, module] of pages) assert.equal(await fetched(module), false, module);
  for (const [id, module, heading] of pages) {
    await page.evaluate(destination => window.navigate(destination), id);
    await page.getByRole('heading', { name: heading, exact: true }).waitFor();
    assert.equal(await fetched(module), true, module);
  }
}, { messengerLink: true }));

test('keyboard focus follows lazy Entity history from loading to the page heading', { timeout: 30000 }, () => fixture(async page => {
  const pendingImport = Promise.withResolvers();
  await page.route('**/native-ui/entity-history-page.mjs', async route => {
    await pendingImport.promise;
    await route.continue();
  });
  try {
    await page.evaluate(() => window.navigate('entity-history'));
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Loading Entity history…');
    pendingImport.resolve();
    await page.waitForFunction(() => document.activeElement.matches('h1') && document.activeElement.textContent === 'Entity history');
  } finally { pendingImport.resolve(); }
}, { messengerLink: true, focusPage: true }));

test('leaving a pending Imported History module keeps the new Topics view', { timeout: 30000 }, () => fixture(async page => {
  let release;
  let intercepted;
  const pendingImport = new Promise(resolve => { release = resolve; });
  const startedImport = new Promise(resolve => { intercepted = resolve; });
  await page.route('**/native-ui/history-page.mjs', async route => {
    intercepted();
    await pendingImport;
    await route.continue();
  });
  try {
    await page.evaluate(() => window.navigate('histories'));
    await startedImport;
    await page.getByText('Loading Imported History…').waitFor();
    await page.evaluate(() => window.navigate('topics'));
    const fetched = page.waitForResponse(response => new URL(response.url()).pathname === '/native-ui/history-page.mjs');
    release();
    await fetched;
    await page.evaluate(() => import('/native-ui/history-page.mjs'));
    await page.getByRole('button', { name: 'View Notes for Fictional project', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Imported History', exact: true }).count(), 0);
  } finally { release(); }
}, { messengerLink: true }));

test('normal creation keeps an applied receipt across reactivation until explicit acknowledgement', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Original new Conversation');
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.waitForFunction(() => window.opened.length === 1);
  const original = await page.evaluate(() => window.posts[1].body);
  await page.evaluate(() => window.reactivate());
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Open created Conversation', exact: true }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), original.label);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect', 'conversations.create', 'conversations.creation.inspect']);
  assert.equal(await page.evaluate(() => window.opened.length), 1);
}, { start: 'topic' }));

for (const unavailable of [false, true]) test(`server ${unavailable ? 'unavailability' : 'foreign ownership'} blocks new creation without automatic actions`, { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByText(unavailable ? /Creation status is unavailable/ : /blocked by another operator/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Check creation outcome', exact: true }).isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Open created Conversation', exact: true }).isVisible(), false);
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).click();
  await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Authoritative Note' }).waitFor();
  await page.getByRole('button', { name: 'Continue Chat', exact: true }).click();
  await page.waitForFunction(() => window.opened.length === 1);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect']);
}, { start: 'topic', recovery: { status: 'blocked' }, recoveryUnavailable: unavailable }));

test('a clear inspection cannot release a local dispatch that may claim the server later', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.evaluate(() => { window.ignoreClaim = true; window.mode = 'ignore-abort'; });
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.waitForFunction(() => typeof window.finishPost === 'function');
  const original = await page.evaluate(() => window.posts[1].body);
  await page.evaluate(() => { window.navigate('topics'); window.navigate('topic'); });
  await openTopicDetails(page);
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  await page.evaluate(() => window.finishPost());
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect', 'conversations.create', 'conversations.creation.inspect']);
  assert.equal(await page.getByText(new RegExp(original.logicalOperationId)).count(), 1);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}, { start: 'topic' }));

for (const action of ['inspect', 'reconcile', 'acknowledge']) test(`late ${action} cannot publish after write authority is revoked and restored`, { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  if (action !== 'inspect') {
    await page.getByRole('button', { name: action === 'reconcile' ? 'Check creation outcome' : 'Acknowledge created Conversation', exact: true }).click();
  }
  await page.waitForFunction(() => window.pendingHttp.length === 1);
  await page.evaluate(() => { window.setConnection({ canWrite: false }); window.setConnection({ canWrite: true }); window.pendingHttp.shift().resolve(); });
  await page.waitForTimeout(50);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  if (action === 'reconcile') {
    await page.getByText(/Conversation creation outcome is unknown/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Open created Conversation', exact: true }).isVisible(), false);
  }
  if (action === 'acknowledge') await page.getByRole('button', { name: 'Acknowledge created Conversation', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.posts.length), action === 'inspect' ? 1 : 2);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}, { start: 'topic', recovery: action === 'inspect' ? { status: 'clear' } : recoveredCreation(action === 'reconcile' ? 'unknown' : 'applied'), delayActions: [`conversations.creation.${action}`] }));

test('a retired activation cannot publish its delayed own receipt into a new foreign-blocked activation', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.waitForFunction(() => window.pendingHttp.length === 1);
  await page.evaluate(() => { window.recovery = { status: 'blocked' }; window.delayActions = []; window.reactivate(); });
  await openTopicDetails(page);
  await page.getByText(/blocked by another operator/).waitFor();
  await page.evaluate(() => window.pendingHttp.shift().resolve());
  await page.waitForTimeout(50);
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), '');
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Open created Conversation', exact: true }).isVisible(), false);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect', 'conversations.creation.inspect']);
}, { start: 'topic', recovery: recoveredCreation('applied'), delayActions: ['conversations.creation.inspect'] }));

test('an omitted label retains its exact local input while inspecting the server-assigned display label', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  const original = await page.evaluate(() => window.posts[1].body);
  assert.equal(Object.hasOwn(original, 'label'), false);
  await page.evaluate(() => { window.navigate('topics'); window.navigate('topic'); });
  await openTopicDetails(page);
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  await page.waitForFunction(() => document.querySelector('input').value.startsWith('Topic Conversation '));
  await page.evaluate(() => { window.reconcileStatus = 'unknown'; });
  await page.getByRole('button', { name: 'Check creation outcome', exact: true }).click();
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  const posts = await page.evaluate(() => window.posts.map(row => row.body));
  assert.deepEqual(posts.map(row => row.action), ['conversations.creation.inspect', 'conversations.create', 'conversations.creation.inspect', 'conversations.creation.reconcile']);
  assert.deepEqual(posts[1], original);
  assert.deepEqual(posts[3], { schemaVersion: 1, action: 'conversations.creation.reconcile', topicId: original.topicId, logicalOperationId: original.logicalOperationId });
}, { start: 'topic' }));

for (const mismatch of ['Id', 'Reference']) test(`an acknowledgement with the wrong ${mismatch} cannot release creation`, { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Acknowledge created Conversation', exact: true }).waitFor();
  await page.evaluate(mismatch => { window[`wrongRecovery${mismatch}`] = true; }, mismatch);
  await page.getByRole('button', { name: 'Acknowledge created Conversation', exact: true }).click();
  await page.getByText(/The outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Open created Conversation', exact: true }).isVisible(), true);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect', 'conversations.creation.acknowledge']);
}, { start: 'topic', recovery: recoveredCreation('applied') }));

test('default native activation exposes existing Topics and quiet Attention without Topic provisioning', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'View Notes for Fictional project' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.registeredPages), ['topics', 'topic', 'histories', 'entity-history', 'attention', 'planner']);
  assert.equal(await page.locator('form').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Create Topic', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Refresh Topics' }).focus(); await page.keyboard.press('Enter');
  await page.getByText('1 Topics. Conversations open in native Chat.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.posts), []);
}));

test('Notes remain authoritative read-only content without direct authoring controls', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).focus(); await page.keyboard.press('Enter');
  await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Authoritative Note' }).waitFor();
  // Enabled suggestion review retains a hidden staging field; the reader
  // must still expose no editable Note control until that explicit workflow.
  assert.equal(await page.locator('textarea:visible').count(), 0);
  assert.equal(await page.getByRole('button', { name: /Save Note|Check save outcome|Create Note|Discard draft/ }).count(), 0);
  assert.equal(await page.getByRole('textbox', { name: 'New Note path (required)' }).count(), 0);
  await page.getByText('Read-only · Edit Notes in your external Note application.').waitFor();
  await page.evaluate(() => { window.text = 'Externally updated Note'; window.notes[0].revision = 'r2'; });
  await page.getByRole('button', { name: 'Refresh Notes' }).click();
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).click();
  await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Externally updated Note' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect', 'conversations.creation.inspect']);
}, { start: 'topic' }));

test('a selected retained email Note can confirm its sender and independently verified quote issuer', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Link email to an Entity', exact: true }).press('Enter');
  await page.getByText('From sender@example.test', { exact: true }).waitFor();
  const sender = page.getByRole('searchbox', { name: 'Find confirmed email sender', exact: true });
  await sender.fill('Cedar');
  await sender.press('Enter');
  await page.getByRole('button', { name: 'Use Cedar Surveyor', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Review sender link', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Confirm sender', exact: true }).press('Enter');
  await page.getByText('Email sender confirmed.', { exact: true }).waitFor();
  await page.getByRole('combobox', { name: 'Original attachment', exact: true }).selectOption('fixture-attachment');
  await page.getByRole('button', { name: 'Verify attachment', exact: true }).press('Enter');
  await page.getByRole('link', { name: 'Save verified Quote.pdf', exact: true }).waitFor();
  const issuer = page.getByRole('searchbox', { name: 'Find confirmed quote issuer', exact: true });
  await issuer.fill('Cedar');
  await issuer.press('Enter');
  await page.getByRole('button', { name: 'Use Cedar Builders', exact: true }).press('Enter');
  assert.equal(await page.getByRole('button', { name: 'Use Cedar Surveyor', exact: true }).count(), 0);
  await page.getByLabel('Quote date (if known)').fill('2026-12-02');
  await page.getByRole('button', { name: 'Review quote issuer', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Confirm quote issuer', exact: true }).press('Enter');
  await page.getByText('Quote issuer confirmed.', { exact: true }).waitFor();
  const actions = await page.evaluate(() => window.requests.filter(row => row.method.endsWith('entity-identity.confirm')));
  assert.deepEqual(actions.map(({ params }) => [params.action, params.entityId, params.entityRevision, params.noteRevision, params.outcomeId]), [
    ['email-sender', 'fictional-found-person', 5, 'r1', 'fixture-retained'],
    ['quote-issuer', 'fictional-found-company', 7, 'r1', 'fixture-retained']
  ]);
  assert.equal(actions[1].params.attachmentRevision, 'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(actions[1].params.quoteDate, '2026-12-02');
  await page.evaluate(() => window.navigate('topics'));
  assert.equal(await page.getByRole('region', { name: 'Review retained email' }).count(), 0);
}, { start: 'topic', emailReview: true, sourceEntitySearch: true }));

test('a retained email without a quote confirms its company and retries the same intent', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Link email to an Entity', exact: true }).press('Enter');
  const company = page.getByRole('searchbox', { name: 'Find confirmed email company', exact: true });
  await company.fill('Cedar');
  await company.press('Enter');
  await page.getByRole('button', { name: 'Use Cedar Builders', exact: true }).press('Enter');
  assert.equal(await page.getByRole('combobox', { name: 'Original attachment', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Review company link', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Confirm company link', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Retry the same confirmation', exact: true }).press('Enter');
  await page.getByText('Company link confirmed.', { exact: true }).waitFor();
  await page.getByText('A company is linked. Search to review that Entity.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'Email sender', exact: true }).inputValue(), '');
  const writes = await page.evaluate(() => window.requests.filter(row => row.method.endsWith('entity-identity.confirm')).map(row => row.params));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(writes[0].action, 'email-company');
  assert.equal(writes[0].expectedRevision, null);
  assert.equal(writes[0].entityId, 'fictional-found-company');
  assert.equal(writes[0].entityRevision, 7);
}, { start: 'topic', emailReview: true, emailWithoutQuote: true, sourceEntitySearch: true }));

test('a retained email can require sender confirmation for exact accepted work before choosing a sender', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Link email to an Entity', exact: true }).press('Enter');
  assert.equal(await page.getByRole('combobox', { name: 'Email sender', exact: true }).inputValue(), '');
  const work = page.getByRole('combobox', { name: 'Commitment that needs the sender' });
  assert.equal(await work.locator('option').count(), 14);
  await work.selectOption('fictional-reply');
  await page.getByRole('button', { name: 'Require sender confirmation' }).press('Enter');
  await page.getByText('Sender review sent to Attention.', { exact: true }).waitFor();
  const writes = await page.evaluate(() => window.requests.filter(row => row.method.endsWith('entity-identity.confirm')));
  assert.deepEqual(writes.map(item => item.params.action), ['request-review']);
  const { candidate, workId, workRevision, email } = writes[0].params.selection;
  assert.equal(candidate, null);
  assert.equal(workId, 'fictional-reply');
  assert.equal(workRevision, 5);
  assert.equal(email.noteRevision, 'r1');
}, { start: 'topic', emailReview: true, emailIdentityRequest: true }));

test('sender review admission and publication recovery are available while the Entity catalogue is stalled', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Link email to an Entity', exact: true }).press('Enter');
  await page.getByRole('combobox', { name: 'Commitment that needs the sender' }).selectOption('fictional-reply');
  await page.getByRole('button', { name: 'Require sender confirmation' }).press('Enter');
  await page.getByRole('button', { name: 'Retry the same confirmation' }).press('Enter');
  await page.getByText('Attention publication is pending. Open the review to recover it.', { exact: true }).waitFor();
  assert.equal(await page.getByText('Sender review sent to Attention.', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Open sender review in Attention' }).press('Enter');
  const result = await page.evaluate(() => ({ opened: window.lastPageTarget,
    writes: window.requests.filter(row => row.method.endsWith('entity-identity.confirm')).map(row => row.params) }));
  assert.equal(result.writes.length, 2);
  assert.deepEqual(result.writes[0], result.writes[1]);
  assert.deepEqual(result.opened, { id: 'attention', params: { entityReview: 'fictional-sender-review', entityReviewKind: 'preview-email-sender' } });
}, { start: 'topic', emailReview: true, emailIdentityRequest: true, stallSenderCatalogue: true, pendingSenderPublication: true }));

test('a selected filed document can confirm its exact issuer, type and date', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'View attachment information for Invoice.pdf', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Link filed document', exact: true }).press('Enter');
  const issuer = page.getByRole('searchbox', { name: 'Find confirmed issuer', exact: true });
  await issuer.fill('Cedar');
  await issuer.press('Enter');
  await page.getByRole('button', { name: 'Use Cedar Builders', exact: true }).press('Enter');
  await page.getByRole('combobox', { name: 'Document type', exact: true }).selectOption('invoice');
  await page.getByLabel('Document date (if known)').fill('2026-12-02');
  await page.getByRole('button', { name: 'Review document link', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Confirm filed document issuer', exact: true }).press('Enter');
  await page.getByText('Filed document issuer confirmed.', { exact: true }).waitFor();
  const [action] = await page.evaluate(() => window.requests.filter(row => row.method.endsWith('entity-identity.confirm')));
  assert.equal(action.params.action, 'filed-document-issuer');
  assert.equal(action.params.entityId, 'fictional-found-company');
  assert.equal(action.params.entityRevision, 7);
  assert.equal(action.params.referenceId, 'note:0');
  assert.equal(action.params.documentKind, 'invoice');
  assert.equal(action.params.documentDate, '2026-12-02');
  assert.match(action.params.observedRevision, /^sha256:[a-f0-9]{64}$/u);
}, { start: 'topic', filedReview: true, sourceEntitySearch: true }));

test('a filed invoice can establish and link a reviewed Knowledge company in one confirmation', { timeout: 30000 }, () => fixture(async page => {
  await page.getByRole('button', { name: 'View attachment information for Invoice.pdf', exact: true }).press('Enter');
  await page.getByRole('button', { name: 'Link filed document', exact: true }).press('Enter');
  await page.getByLabel('Company name in Knowledge').fill('Fictional issuer');
  await page.getByRole('button', { name: 'Find company', exact: true }).press('Enter');
  await page.getByRole('combobox', { name: 'Issuer company', exact: true }).selectOption('knowledge-0');
  await page.getByRole('combobox', { name: 'Document type', exact: true }).selectOption('invoice');
  await page.getByRole('button', { name: 'Review document link', exact: true }).press('Enter');
  await page.getByText(/Create an Entity for Fictional issuer/u).waitFor();
  await page.getByRole('button', { name: 'Confirm filed document issuer', exact: true }).press('Enter');
  await page.getByText('Filed document issuer confirmed.', { exact: true }).waitFor();
  const [action, ...others] = await page.evaluate(() => window.requests.filter(row => row.method.endsWith('entity-identity.confirm')));
  assert.deepEqual(others, []);
  assert.equal(action.params.knowledge.recordId, 'fictional-supplier');
  assert.equal(action.params.knowledge.revision, 4);
  assert.equal(action.params.expectedRevision, null);
  assert.equal(action.params.referenceId, 'note:0');
  assert.equal(action.params.entityId, undefined);
}, { start: 'topic', filedReview: true }));

test('deferred form constructors expose no controls or submission effects', { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => window.mountDeferredForms());
  assert.equal(await page.locator('input, textarea, select, button, form').count(), 0);
  await page.getByText('New Topic creation is not available in this release.').waitFor();
  await page.getByText('Note authoring is not available in this release.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.posts), []);
}));

test('keyboard native Chat and Conversation creation remain usable when Notes are unavailable', { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => { window.notesUnavailable = true; window.navigate('topic'); });
  await openTopicDetails(page);
  await page.getByText('Notes are unavailable.').waitFor();
  await page.getByRole('button', { name: 'Continue Chat', exact: true }).focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.opened.length === 1);
  assert.deepEqual(await page.evaluate(() => window.opened[0]), { sessionKey: 'agent:fictional:primary', agentId: 'fictional' });
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Fictional follow-up');
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.opened.length === 2);
  const posts = await page.evaluate(() => window.posts);
  assert.deepEqual(posts.map(row => row.body.action), ['conversations.creation.inspect', 'conversations.create']);
  assert.equal(posts[1].method, 'POST'); assert.equal(posts[1].path, '/plugins/command-center/api/topic/actions');
  assert.deepEqual({ ...posts[1].body, logicalOperationId: 'retained-uuid' }, { schemaVersion: 1, logicalOperationId: 'retained-uuid', action: 'conversations.create', topicId: '11111111-1111-4111-8111-111111111111', expectedRevision: 4, label: 'Fictional follow-up' });
  assert.match(posts[1].body.logicalOperationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await page.evaluate(() => window.opened[1]), { sessionKey: 'agent:fictional:new', agentId: 'fictional' });
}));

test('unknown Conversation delivery retains its original submission across scoped remounts and never retries automatically', { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Original uncertain Conversation');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  const original = await page.evaluate(() => window.posts[1]);
  await page.evaluate(() => { window.navigate('topics'); window.navigate('topic'); window.mode = 'success'; });
  await openTopicDetails(page);
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), 'Original uncertain Conversation');
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.equal(await page.getByText(new RegExp(original.body.logicalOperationId)).count(), 1);
  const posts = await page.evaluate(() => window.posts);
  assert.deepEqual(posts.map(row => row.body.action), ['conversations.creation.inspect', 'conversations.create', 'conversations.creation.inspect']);
  assert.deepEqual(posts[1], original);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}, { start: 'topic' }));

for (const interruption of ['remount', 'permission']) test(`a late Conversation receipt cannot clear an interrupted submission after ${interruption}`, { timeout: 30000 }, () => fixture(async page => {
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Original interrupted Conversation');
  await page.evaluate(() => { window.mode = 'ignore-abort'; });
  await page.getByRole('button', { name: 'Create Conversation', exact: true }).click();
  await page.waitForFunction(() => typeof window.finishPost === 'function');
  const original = await page.evaluate(() => window.posts[1]);
  await page.evaluate(interruption => {
    if (interruption === 'remount') { window.navigate('topics'); window.navigate('topic'); }
    else { window.setConnection({ canWrite: false }); window.setConnection({ canWrite: true }); }
  }, interruption);
  await openTopicDetails(page);
  await page.getByRole('heading', { name: 'Fictional project', exact: true }).waitFor();
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  await page.evaluate(() => window.finishPost());
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), 'Original interrupted Conversation');
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).isDisabled(), true);
  assert.equal(await page.getByText(new RegExp(original.body.logicalOperationId)).count(), 1);
  const posts = await page.evaluate(() => window.posts);
  assert.deepEqual(posts.map(row => row.body.action), ['conversations.creation.inspect', 'conversations.create', ...(interruption === 'remount' ? ['conversations.creation.inspect'] : [])]);
  assert.deepEqual(posts[1], original);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}, { start: 'topic' }));

test('large Notes page through one cursor-pinned catalog and retain exact revision reads', { timeout: 30000 }, () => fixture(async page => {
  await page.getByText('Files 1–50 of 51.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next files', exact: true }).click();
  await page.getByText('Files 51–51 of 51.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Read zz-note-50.md', exact: true }).click();
  await page.getByText('Note opened · r1', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const sourceViewer = page.getByRole('region', { name: 'Note source', exact: true }).getByRole('textbox', { name: 'Large Note content', exact: true });
  assert.equal(await sourceViewer.inputValue(), 'Large authoritative Note.\n'.repeat(50000));
  assert.equal(await sourceViewer.evaluate(node => node.readOnly), true, 'the bounded source viewer preserves raw bytes without authoring');
  const requests = await page.evaluate(() => window.requests);
  assert.ok(requests.some(row => row.method.endsWith('notes.browse') && row.params.offset === 50 && row.params.cursor === 'fictional-cursor'));
  const reads = requests.filter(row => row.method.endsWith('notes.read'));
  assert.ok(reads.length > 2);
  assert.ok(reads.every(row => row.params.referenceId === 'note:50' && row.params.path === 'zz-note-50.md' && row.params.observedRevision === 'r1'));
  await page.getByRole('button', { name: 'Previous files', exact: true }).click();
  await page.getByText('Files 1–50 of 51.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Previous files|Next files/ }).count(), 2);
  assert.equal(await page.locator('textarea:not([readonly]):visible').count(), 0);
}, { start: 'topic', large: true, paginated: true }));

test('wrong Note identity cannot publish content', { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => { window.wrongNote = true; });
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).click();
  await page.getByText('The exact authoritative Note is unavailable.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Note content' }).textContent(), '');
}, { start: 'topic' }));

for (const interruption of ['permission', 'remount', 'dispose']) test(`a delayed Note cannot publish after ${interruption}`, { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => { window.delayRead = true; });
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).click();
  await page.waitForFunction(() => typeof window.finishRead === 'function');
  await page.evaluate(interruption => {
    if (interruption === 'permission') window.setConnection({ canRead: false, canWrite: false });
    if (interruption === 'remount') window.navigate('topics');
    if (interruption === 'dispose') window.dispose();
    window.finishRead();
  }, interruption);
  if (interruption === 'permission') await page.getByText('Connect with read access to view Notes.').waitFor();
  if (interruption === 'remount') await page.getByRole('heading', { name: 'Topics', exact: true }).waitFor();
  assert.equal(await page.getByText('Authoritative Note', { exact: true }).count(), 0);
  assert.equal(await page.locator('textarea').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.posts.map(row => row.body.action)), ['conversations.creation.inspect']);
}, { start: 'topic' }));

test('wrong or read-only Topic cannot expose a writable Conversation or native Chat destination', { timeout: 30000 }, () => fixture(async page => {
  await page.evaluate(() => { window.wrongTopic = true; window.navigate('topic'); });
  await page.getByText('The exact Topic is unavailable.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Continue Chat', exact: true }).isDisabled(), true);
  await page.evaluate(() => { window.wrongTopic = false; window.setPolicy({ lifecycle: 'archived', usable: false }); });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Read note-0.md', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).and(page.locator(':enabled')).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Continue Chat', exact: true }).and(page.locator(':enabled')).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.posts), []);
}));
