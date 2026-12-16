import { openTopicDetails } from './support/native-topic-workspace.mjs';
import { previewAttentionPlan } from '../src/attention/plan-preview-tool.mjs';
import { createHash } from 'node:crypto';
import { assertFirstLiveCommand } from '../src/release-scope.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { FIRST_LIVE_FEATURES } from '../src/native-ui/release-scope.mjs';

// ADR 0004: preserve held feature tests without pretending they qualify the
// first-live UI. No retained Conversation, read-only Note or denial test skips.
const noteAuthoring = { timeout: 30000, skip: !FIRST_LIVE_FEATURES.noteWrite && 'Deferred #220: Note editing/creation; not first-live acceptance.' };
const topicProvisioning = { timeout: 30000, skip: !FIRST_LIVE_FEATURES.topicProvisioning && 'Deferred #221: Topic creation; not first-live acceptance.' };

async function fixture(run, { viewport } = {}) {
  const server = createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html lang="en"><title>Fictional native host</title><main id="mount"></main></html>'); return; }
    const vendor = { '/vendor/markdown-it.mjs': '../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', '/vendor/purify.es.mjs': '../node_modules/dompurify/dist/purify.es.mjs' }[req.url];
    if (!vendor && !/^\/[a-z-]+\.mjs$/.test(req.url)) { res.writeHead(404); res.end(); return; }
    try { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(new URL(vendor ?? `../src/native-ui${req.url}`, import.meta.url))); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(3000);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const plugin = (await import('/entry.mjs')).default;
      const lifetime = new AbortController(); const registrations = new Map(); const subscribers = new Set();
      window.posts = []; window.requests = []; window.opened = []; window.mode = 'success';
      window.workboard = {};
      window.recovery = { status: 'clear' };
      window.notes = [{ path: 'brief.md', revision: 'r1', text: 'Authoritative brief', sourceReference: { topicId: '11111111-1111-4111-8111-111111111111', referenceId: 'note:brief' } }, { path: 'other.md', revision: 'r1', text: 'Other Note', sourceReference: { topicId: '11111111-1111-4111-8111-111111111111', referenceId: 'note:other' } }];
      const topic = { topicId: '11111111-1111-4111-8111-111111111111', name: 'Fictional project', revision: 4, usable: true, lifecycle: 'active', sourceReferences: [{ topicId: '11111111-1111-4111-8111-111111111111', referenceId: 'folder:fictional', sourceSystem: 'obsidian', sourceKind: 'note_folder' }] };
      let view; let context; let scope;
      const host = {
        signal: lifetime.signal, connection: { connected: true, canRead: true, canWrite: true }, redact: (text) => text,
        subscribe: (fn) => { subscribers.add(fn); return () => subscribers.delete(fn); },
        sessions: { open: (value) => window.opened.push(value) },
        navigation: { pageHref: target => `/plugins/command-center/${target.id}?${new URLSearchParams(Object.entries(target.params).map(([key, value]) => [`p.${key}`, value]))}`, openPage: (target) => {
          scope?.abort(); view?.dispose(); scope = new AbortController();
          // The real host creates a distinct authority object for each mounted view.
          const scopedHost = { ...host, signal: AbortSignal.any([lifetime.signal, scope.signal]) };
          context = { host: scopedHost, signal: scope.signal, props: target.params ?? {}, presented: true };
          view = registrations.get(target.id).mount(document.querySelector('#mount'), context);
        } },
        request: async (method, params) => {
          window.requests.push({ method, params: structuredClone(params) });
          if (method === 'command-center.v1.pool-log.restock') {
            const card = window.workboard[params.poolLogEntryId] ??= { ...params, status: 'todo', id: 'fictional-card-id' };
            if (window.loseWorkboardAck) { window.loseWorkboardAck = false; throw new Error('Fictional lost Workboard response'); }
            return { result: { cardId: card.id } };
          }
          if (method.endsWith('sources.status')) return { result: { schemaVersion: 1, mode: 'ready', unavailableCapabilities: [] } };
          if (method.endsWith('sessions.create')) {
            window.recovery = { status: 'unknown', logicalOperationId: params.logicalOperationId,
              result: { expectedTopicRevision: params.expectedRevision, label: params.label ?? `Topic Conversation ${params.logicalOperationId}` } };
            return { result: { key: 'agent:fictional:new', sessionId: 'new-session', revision: 'fictional-session-revision' } };
          }
          if (method.endsWith('topics.get')) {
            if (window.delayTopic) { window.delayTopic = false; await new Promise((resolve) => { window.finishTopic = resolve; }); }
            return { result: { topic } };
          }
          if (method.endsWith('topics.list')) return { result: { activeGroups: { project: [topic], area: [], resource: [] } } };
          if (method.endsWith('open-loops.list') && params.sessionKey && window.batchCards) {
            return { result: { schemaVersion: 1, topic: { topicId: topic.topicId, revision: topic.revision },
              loops: window.batchCards, nextCursor: null } };
          }
          if (method.endsWith('attention.organization-preview')) {
            const selected = params.selection ?? window.chatBatch.selection;
            return { result: { schemaVersion: 1, organization: params.organization ?? window.chatBatch.organization,
              expectedTopicRevision: topic.revision, selection: selected, previewDigest: `sha256:${'b'.repeat(64)}`,
              items: selected.map(({ loopId }) => ({
                loopId, title: window.batchCards.find(card => card.loopId === loopId).title,
                status: 'ready', currentState: 'confirmed', nextState: 'confirmed', reminderEffect: 'unchanged'
              })) } };
          }
          if (method.endsWith('attention.organization-confirm')) {
            if (window.loseBatchAck) { window.loseBatchAck = false; throw new Error('Fictional batch acknowledgement lost'); }
            return { result: { schemaVersion: 1, confirmedAt: '2032-02-28T05:00:00.000Z', items: [
              { loopId: params.selection[0].loopId, status: 'applied', state: 'confirmed', revision: 4 },
              { loopId: params.selection[1].loopId, status: 'conflict' }
            ] } };
          }
          if (method.endsWith('attention.plan-preview')) {
            const draft = params.draft ?? window.attentionDraft;
            const previewDigest = `sha256:${(params.draft ? 'e' : 'd').repeat(64)}`;
            return { result: { status: 'draft-preview', topic: { topicId: topic.topicId, revision: topic.revision }, planId: draft.planId, previewDigest, draft, notes: [],
              steps: draft.steps.map(step => ({ ...step, disposition: step.revise ? 'revise' : window.seriesConfirmed ? 'preserve' : 'create', dependsOn: [], planned: 'None', due: 'None', notification: 'None',
                ...(window.seriesConfirmed ? { series: { loopId: 'fictional-series-card', revision: 1, stopRecorded: false } } : {}) })) } };
          }
          if (method.endsWith('attention.plan-confirm')) {
            if (window.loseAttentionAck) { window.loseAttentionAck = false; throw new Error('Fictional response lost'); }
            if (params.draft.steps[0].revise) return { result: { status: 'cards-recorded', topicId: topic.topicId, planId: params.draft.planId,
              steps: [{ stepId: params.draft.steps[0].stepId, status: 'revised', revision: 2 }] } };
            if (window.seriesAcceptance) {
              window.seriesConfirmed = true;
              return { result: { status: 'cards-recorded', topicId: topic.topicId, planId: params.draft.planId,
                steps: [{ stepId: 'check', status: 'created', loopId: 'fictional-series-card', revision: 1,
                  reminder: { status: 'scheduled', occurrences: [{ status: 'scheduled' }, { status: 'scheduled' }] } }] } };
            }
            return { result: { status: 'cards-recorded', topicId: topic.topicId, planId: params.draft.planId,
              steps: [{ stepId: 'check', status: 'created', reminder: { status: 'unavailable' },
                note: { referenceId: 'note:brief', name: 'brief.md', heading: 'Test result', observedRevision: 'r1' } }] } };
          }
          if (method.endsWith('attention.plan-reminders-stop')) return { result: { status: 'stopped', topicId: topic.topicId, loopId: params.loopId } };
          if (method.endsWith('attention.plan-reminder-skip')) {
            const status = window.loseSkipAck ? 'unknown' : 'skipped';
            window.loseSkipAck = false;
            return { result: { status, topicId: topic.topicId, loopId: params.loopId, occurrenceAt: params.occurrenceAt } };
          }
          if (method.endsWith('attention.plan-reminder-status') && window.skipAcceptance) return { result: { topicId: topic.topicId, loopId: params.loopId,
            cardState: 'confirmed', nextOffset: null,
            ...(params.fromChat ? { proposedAt: '2032-02-29T08:15:00.000Z', proposedOccurrenceAt: '2032-02-29T07:00:00Z' } : {}),
            occurrences: ['2032-02-28T07:00:00Z', '2032-02-29T07:00:00Z'].map((at, index) => {
              const basis = { expectedConfigRevision: `fictional-config-${index}`, expectedRevision: 1, expectedTopicRevision: topic.revision };
              return { at, occurrenceAt: at, timeZone: 'Australia/Brisbane', schedule: 'scheduled', execution: 'not-run',
                delivery: 'not-attempted', skip: basis, reschedule: basis };
            }) } };
          if (method.endsWith('attention.plan-reminder-status') && window.rescheduleAcceptance) return { result: { topicId: topic.topicId, loopId: params.loopId, cardState: 'confirmed',
            occurrences: [{ at: '2032-02-28T07:00:00Z', schedule: 'scheduled', execution: 'not-run', delivery: 'not-attempted',
              reschedule: { expectedConfigRevision: 'fictional-config', expectedRevision: 1, expectedTopicRevision: topic.revision } }],
            ...(params.fromChat ? { proposedAt: '2032-02-28T07:45:00.000Z' } : {}), nextOffset: null } };
          if (method.endsWith('attention.plan-reminder-reschedule')) {
            const status = window.loseRescheduleAck ? 'unknown' : 'rescheduled';
            window.loseRescheduleAck = false;
            return { result: { status, topicId: topic.topicId, loopId: params.loopId, at: params.at,
              ...(params.occurrenceAt ? { occurrenceAt: params.occurrenceAt } : {}) } };
          }
          if (method.endsWith('attention.plan-reminder-status') && window.repairAcceptance) {
            const dates = Array.from({ length: 21 }, (_, index) => `2032-03-${String(index + 1).padStart(2, '0')}T07:00:00Z`);
            const occurrences = dates.slice(0, 20).map(at => ({ at, schedule: 'not-scheduled', execution: 'not-run', delivery: 'not-attempted' }));
            return { result: { topicId: topic.topicId, loopId: params.loopId, cardState: 'confirmed', occurrences, nextOffset: 20,
              repair: { expectedRevision: 1, expectedTopicRevision: topic.revision },
              repairScope: { occurrenceCount: dates.length, firstAt: dates[0], lastAt: dates.at(-1), timeZone: 'Australia/Brisbane' } } };
          }
          if (method.endsWith('attention.plan-reminder-repair')) return { result: { status: 'scheduled', topicId: topic.topicId, loopId: params.loopId } };
          if (method.endsWith('attention.plan-reminder-status')) return { result: { topicId: topic.topicId, loopId: params.loopId, cardState: 'confirmed',
            occurrences: [{ at: '2032-02-28T07:00:00Z', schedule: 'disabled', execution: 'completed', delivery: 'delivered' }], nextOffset: null } };
          if (method.endsWith('attention.plan-outcome-draft')) return { result: { topicId: topic.topicId, loopId: params.loopId,
            revision: 1, topicRevision: topic.revision, note: { name: 'Fictional Pool Log' },
            ...(window.poolRecovery ? { noteRecovery: window.poolRecovery } : {}),
            report: { kind: 'checked-no-action', detail: 'Fictional readings were in range.' } } };
          if (method.endsWith('attention.plan-outcome-note-recovery')) return { result: {
            status: 'outcome-recorded', topicId: topic.topicId, loopId: params.loopId, state: 'resolved', poolLog: { status: 'applied' }
          } };
          if (method.endsWith('attention.plan-outcome')) {
            const poolStatus = window.losePoolLogAck ? 'unknown' : 'applied';
            window.losePoolLogAck = false;
            return { result: { status: 'outcome-recorded', topicId: topic.topicId, loopId: params.loopId, state: 'resolved', poolLog: { status: poolStatus } } };
          }
          if (method.endsWith('notes.browse')) {
            if (window.notesUnavailable) throw new Error('Notes capability is unavailable.');
            const notes = window.shareCatalogRows ? window.notes : structuredClone(window.notes);
            if (window.splitBrowse) {
              if (params.offset) await new Promise(resolve => { window.finishBrowse = resolve; });
              return { result: { notes: [notes[params.offset]], total: 2, offset: params.offset,
                hasMore: !params.offset, nextOffset: params.offset ? null : 1, cursor: 'fictional-note-cursor' } };
            }
            if (window.delayBrowse) { window.delayBrowse = false; await new Promise((resolve) => { window.finishBrowse = resolve; (window.finishBrowses ??= []).push(resolve); }); }
            return { result: { notes, total: notes.length, offset: 0, hasMore: false, nextOffset: null, cursor: 'fictional-note-cursor' } };
          }
          if (method.endsWith('notes.read')) {
            if (window.holdRead) { window.holdRead = false; await new Promise(resolve => { window.releaseRead = resolve; }); }
            const note = window.notes.find((note) => note.sourceReference.referenceId === params.referenceId);
            const bytes = new TextEncoder().encode(note.text);
            return { result: { ...note, contentEncoding: 'identity', contentBase64: btoa(String.fromCharCode(...bytes)), byteOffset: 0, nextOffset: bytes.length, totalBytes: bytes.length, complete: true } };
          }
          if (method.endsWith('conversation-plans.messages')) return { result: { messages: [{
            source: { topicId: topic.topicId, referenceId: 'session:primary', messageId: 'plan-message', messageDigest: 'digest',
              sessionKey: 'agent:fictional:primary', sessionId: window.changedChat ? 'different' : 'primary-session' },
            text: 'Write the brief\nCheck the date\nVerification code 123456\n342567\nSMS code 651123\nYour code is 623478'
          }] } };
          if (method.endsWith('sessions.browse')) return { result: { topicId: topic.topicId, conversations: [{ referenceId: 'session:primary', sessionId: 'primary-session', status: 'open', isPrimary: true }, { referenceId: 'session:new', sessionId: 'new-session', status: 'open', isPrimary: false, ...(window.linkedConversationTitle ? { displayName: window.linkedConversationTitle } : {}) }] } };
          if (method.endsWith('sessions.navigate') || method.endsWith('sessions.resolve-native')) {
            if (method.endsWith('sessions.resolve-native') && window.delayNativeResolve) {
              window.delayNativeResolve = false;
              await new Promise(resolve => { window.finishNativeResolve = resolve; });
            }
            if (window.navigationFailure) throw new Error('Native Chat is temporarily unavailable.');
            const sessionKey = params.referenceId === 'session:primary' ? 'agent:fictional:primary' : 'agent:fictional:new';
            if (method.endsWith('sessions.resolve-native')) return { result: { sessionKey } };
            return { result: { sessionKey, sessionId: params.referenceId === 'session:primary' ? 'primary-session' : 'new-session', sourceReference: { topicId: topic.topicId, referenceId: params.referenceId } } };
          }
          throw new Error(`Unexpected method: ${method}`);
        },
        httpRequest: async (request, { signal }) => {
          const body = JSON.parse(request.body); window.posts.push({ ...request, body });
          // Model the current server receipt protocol separately from original
          // dispatch. Inspection remains available while a dispatch is delayed.
          if (body.action.startsWith('conversations.creation.')) {
            const current = structuredClone(window.recovery);
            let value;
            if (body.action.endsWith('.inspect')) value = { schemaVersion: 1, ...current, result: { action: body.action, topicId: body.topicId, ...current.result } };
            else if (body.action.endsWith('.reconcile')) value = { schemaVersion: 1, status: window.reconcileStatus ?? 'applied', logicalOperationId: body.logicalOperationId, result: { action: body.action, topicId: body.topicId, referenceId: 'session:new' } };
            else if (body.action.endsWith('.acknowledge')) value = { schemaVersion: 1, status: 'acknowledged', logicalOperationId: body.logicalOperationId, result: { action: body.action, topicId: body.topicId, referenceId: body.referenceId } };
            else throw new Error(`Unexpected recovery action: ${body.action}`);
            if (body.action.endsWith('.acknowledge')) window.recovery = { status: 'clear' };
            if (body.action.endsWith('.reconcile')) window.recovery = { ...current, status: value.status, result: { ...current.result, referenceId: value.result.referenceId } };
            return { status: 200, body: JSON.stringify(value) };
          }
          if (window.mode === 'delay') await new Promise((resolve, reject) => { window.finishPost = resolve; if (!window.ignoreAbort) signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }); });
          if (window.mode === 'unknown') throw new Error('Connection lost');
          if (window.mode === 'conflict') return { status: 409, body: JSON.stringify({ schemaVersion: 1, status: 'error', code: 'conflict' }) };
          let result;
          if (['notes.create', 'notes.create.reconcile'].includes(body.action)) {
            const status = body.action.endsWith('.reconcile') ? window.reconcileStatus ?? 'applied' : 'applied';
            result = { action: body.action, topicId: body.topicId, referenceId: status === 'applied' ? window.createdReferenceId ?? 'note:created' : body.referenceId, path: body.path, ...(status === 'applied' ? { revision: 'created-r1' } : {}) };
            return { status: 200, body: JSON.stringify({ schemaVersion: 1, status, logicalOperationId: body.logicalOperationId, result }) };
          }
          if (['notes.edit.reconcile', 'notes.pool-log.edit.reconcile'].includes(body.action)) {
            const note = window.notes.find((note) => note.sourceReference.referenceId === body.referenceId);
            const status = window.reconcileStatus ?? 'applied';
            result = { action: body.action, topicId: body.topicId, referenceId: body.referenceId, path: body.path, ...(status === 'applied' ? { revision: note.revision } : {}) };
            return { status: 200, body: JSON.stringify({ schemaVersion: 1, status, logicalOperationId: body.logicalOperationId, result }) };
          }
          if (['notes.edit', 'notes.pool-log.edit'].includes(body.action)) {
            const note = window.notes.find((note) => note.sourceReference.referenceId === body.referenceId);
            note.text = new TextDecoder().decode(Uint8Array.from(atob(body.contentBase64), (c) => c.charCodeAt(0))); note.revision = 'r2';
            if (window.mode === 'lost-after-apply') throw new Error('Connection lost after saving');
            result = { action: body.action, topicId: body.topicId, referenceId: body.referenceId, path: body.path, revision: note.revision };
          } else if (body.action === 'create') result = { value: { status: 'applied', topicId: body.topicId } };
          else {
            result = { action: body.action, topicId: body.topicId, referenceId: 'session:new' };
            window.recovery = { ...window.recovery, status: 'applied', result: { ...window.recovery.result, referenceId: result.referenceId } };
          }
          return { status: 200, body: JSON.stringify({ schemaVersion: 1, status: 'applied', logicalOperationId: body.logicalOperationId, result }) };
        },
        ui: { registerPanel: () => () => {}, registerPage: (page) => { registrations.set(page.id, page); return () => registrations.delete(page.id); }, registerNavigation: () => () => {} }
      };
      window.stop = plugin.activate(host);
      window.replaceActivation = () => { scope?.abort(); view?.dispose(); window.stop(); window.stop = plugin.activate(host); window.navigate('topic'); };
      window.navigate = (id, props = {}) => host.navigation.openPage({ id, params: { topicId: topic.topicId, ...props } });
      window.setPresented = (presented) => view.update({ ...context, presented });
      window.updateTopic = (topicId) => { context = { ...context, props: { topicId } }; view.update(context); };
      window.changeTopicPolicy = (patch) => { Object.assign(topic, patch); window.navigate('topic'); };
      window.setConnection = (patch) => { Object.assign(host.connection, patch); for (const fn of subscribers) fn(); };
      window.dispose = () => { view.dispose(); window.stop(); lifetime.abort(); };
      window.navigate('topic');
    });
    await run(page);
    await page.evaluate(() => window.dispose());
  } finally { await browser?.close(); await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }); }
}

test('Topic Note find checks saved text per revision and denies stale or foreign results', () => fixture(async page => {
  await page.evaluate(() => {
    window.notes[0].text = '- [ ] Compare door prices\n- [x] Buy a DOOR stop\nDoor schedule';
    window.notes[1].text = 'No match';
  });
  await page.getByText('Find text in Topic Notes').click();
  const input = page.getByLabel('Find text in saved Notes');
  await input.fill('door');
  const submit = page.getByRole('button', { name: 'Find in Notes' });
  await submit.click();
  const matches = page.getByText(/Matching lines 3 · Unchecked 1 · Checked 1/);
  await matches.waitFor();
  await page.getByText('Checked 2 of 2 Notes. Matches in 1.').waitFor();
  await page.locator('details').filter({ has: input }).getByRole('button', { name: 'brief.md' }).click();
  await page.waitForFunction(() => window.requests.filter(r => r.method.endsWith('notes.read') && r.params.referenceId === 'note:brief').length >= 2);
  assert.equal(await matches.count(), 0);
  await page.evaluate(() => { window.notes[0].revision = 'stale'; });
  await submit.click();
  const denied = page.getByText('A Note changed or is unavailable. Refresh the Topic and try again.');
  await denied.waitFor();
  assert.equal(await matches.count(), 0);
  await page.evaluate(() => { window.notes[0].revision = 'r1'; window.notes[0].sourceReference.topicId = 'other-topic'; });
  await submit.click();
  await denied.waitFor();
  assert.equal(await matches.count(), 0);
  await page.evaluate(() => {
    window.notes[0].sourceReference.topicId = '11111111-1111-4111-8111-111111111111';
    window.holdRead = true;
  });
  await submit.click();
  await page.waitForFunction(() => !!window.releaseRead);
  await page.evaluate(() => { window.updateTopic('other-topic'); window.releaseRead(); });
  await page.waitForFunction(() => document.body.textContent.includes('exact Topic is unavailable'));
  assert.equal(await matches.count(), 0);
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.evaluate(() => window.requests.some(({ method, params }) =>
    method.endsWith('search.query') || method.endsWith('notes.read') && params.topicId !== '11111111-1111-4111-8111-111111111111')), false);
}, { viewport: { width: 360, height: 780 } }));

test('Topic Note find reports a bounded scan and clears results after read access loss', () => fixture(async page => {
  await page.evaluate(() => {
    window.notes = Array.from({ length: 25 }, (_, index) => ({
      ...window.notes[0], text: 'Fictional task', path: 'task-' + index + '.md',
      sourceReference: { ...window.notes[0].sourceReference, referenceId: 'note:task-' + index }
    }));
    window.navigate('topic');
  });
  await page.getByText('Find text in Topic Notes').click();
  await page.getByLabel('Find text in saved Notes').fill('fictional');
  await page.getByRole('button', { name: 'Find in Notes' }).click();
  await page.getByText(/Checked 20 of 25 Notes. Matches in 20. Partial results/).waitFor();
  assert.equal(await page.getByText(/Matching lines 1/).count(), 20);
  await page.evaluate(() => window.setConnection({ canRead: false }));
  assert.equal(await page.getByText(/Matching lines 1/).count(), 0);
}));

test('late Topic Notes reach the open capture picker without replacing a Chat selection or draft', () => fixture(async page => {
  await page.evaluate(() => { window.delayBrowse = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByText('Capture tasks from Chat or a Note').click();
  const picker = page.getByLabel('Capture source');
  const load = page.getByRole('button', { name: 'Show source lines' });
  await load.click();
  await page.getByLabel('Write the brief').check();
  await page.getByText('Edit draft', { exact: true }).click();
  const draft = page.getByLabel('Attention draft JSON');
  await draft.fill('Keep this draft');
  await page.evaluate(() => window.finishBrowse());
  await picker.locator('option', { hasText: 'brief.md' }).waitFor({ state: 'attached' });
  assert.equal(await picker.inputValue(), 'Chat · recent assistant replies');
  assert.equal(await draft.inputValue(), 'Keep this draft');
  assert.ok(await page.getByLabel('Write the brief').isChecked());
  await picker.selectOption({ label: 'brief.md' });
  await page.evaluate(() => { window.notes[0].revision = 'r2'; });
  await load.click();
  await page.getByText('Source unavailable. Refresh the Topic and try again.').waitFor();
  assert.equal(await picker.inputValue(), 'brief.md');
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.method.endsWith('conversation-plans.messages')).length), 1);
  assert.equal(await page.evaluate(() => window.requests.findLast(r => r.method.endsWith('notes.read')).params.observedRevision), 'r1');
}));

test('a later catalog page preserves the selected Note and its checked lines', () => fixture(async page => {
  await page.evaluate(() => { window.splitBrowse = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByText('Capture tasks from Chat or a Note').click();
  const picker = page.getByLabel('Capture source');
  await picker.selectOption({ label: 'brief.md' });
  await page.getByRole('button', { name: 'Show source lines' }).click();
  const line = page.getByLabel('Authoritative brief');
  await line.check();
  await page.evaluate(() => window.finishBrowse());
  await picker.locator('option', { hasText: 'other.md' }).waitFor({ state: 'attached' });
  assert.equal(await picker.inputValue(), 'brief.md');
  assert.equal(await picker.locator('option').count(), 3);
  assert.ok(await line.isChecked());
  assert.equal(await page.evaluate(() => window.requests.some(r => r.method.endsWith('conversation-plans.messages'))), false);
}));

test('a delayed catalog cannot repopulate the picker after losing read access', () => fixture(async page => {
  await page.evaluate(() => { window.delayBrowse = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByText('Capture tasks from Chat or a Note').click();
  await page.getByLabel('Capture source').locator('option').waitFor({ state: 'attached' });
  await page.evaluate(() => { window.setConnection({ canRead: false }); window.finishBrowse(); });
  assert.equal(await page.getByLabel('Capture source').count(), 0);
}));

test('reopening capture never follows a saved revision in a same-length catalog', () => fixture(async page => {
  await page.evaluate(() => { window.shareCatalogRows = true; window.splitBrowse = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  const toggle = page.getByText('Capture tasks from Chat or a Note');
  await toggle.click();
  const picker = page.getByLabel('Capture source');
  await picker.selectOption({ label: 'brief.md' });
  await toggle.click();
  await page.evaluate(() => { window.notes[0].revision = 'r2'; });
  await toggle.click();
  await page.getByText('Source unavailable. Refresh the Topic and try again.').waitFor();
  assert.equal(await picker.evaluate(node => node.selectedIndex), -1);
  await page.evaluate(() => window.finishBrowse());
  await picker.locator('option', { hasText: 'other.md' }).waitFor({ state: 'attached' });
  assert.equal(await picker.evaluate(node => node.selectedIndex), -1);
  await picker.selectOption({ label: 'brief.md' });
  await page.getByRole('button', { name: 'Show source lines' }).click();
  await page.getByLabel('Authoritative brief').waitFor();
  assert.equal(await page.evaluate(() => window.requests.findLast(r => r.method.endsWith('notes.read')).params.observedRevision), 'r2');
}));

test('a foreign next page invalidates Note choices without switching the source to Chat', () => fixture(async page => {
  await page.evaluate(() => {
    window.splitBrowse = true;
    window.notes[1].sourceReference.topicId = 'different-topic';
    window.navigate('topic');
  });
  await page.waitForFunction(() => window.finishBrowse);
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByText('Capture tasks from Chat or a Note').click();
  const picker = page.getByLabel('Capture source');
  await picker.selectOption({ label: 'brief.md' });
  const load = page.getByRole('button', { name: 'Show source lines' });
  await load.click();
  await page.getByLabel('Authoritative brief').check();
  await page.evaluate(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    crypto.subtle.digest = async (...args) => {
      crypto.subtle.digest = digest;
      await new Promise(resolve => { window.resumeDigest = resolve; });
      return digest(...args);
    };
  });
  await page.getByRole('button', { name: 'Preview selected tasks' }).click();
  await page.waitForFunction(() => window.resumeDigest);
  await page.evaluate(() => window.finishBrowse());
  await picker.locator('option', { hasText: 'brief.md' }).waitFor({ state: 'detached' });
  await page.evaluate(() => window.resumeDigest());
  await page.waitForFunction(() => !document.querySelector('[aria-label="Capture source"]').disabled);
  assert.equal(await page.evaluate(() => window.requests.some(r => r.method.endsWith('attention.plan-preview') && r.params.draft)), false);
  assert.equal(await picker.evaluate(node => node.selectedIndex), -1);
  assert.equal(await picker.locator('option').count(), 1);
  assert.equal(await page.getByLabel('Authoritative brief').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Preview selected tasks' }).isDisabled(), true);
  await load.click();
  assert.equal(await page.evaluate(() => window.requests.some(r => r.method.endsWith('conversation-plans.messages'))), false);
  assert.equal(await page.evaluate(() => window.requests.filter(r => r.method.endsWith('notes.read')).length), 1);
}));

test('selected Chat and Note lines require a scoped preview and explicit confirmation', () => fixture(async page => {
  const text = '# Plan\n- [ ] Check materials\n- [x] Finished\n- Get estimates';
  const revision = 'sha256:' + createHash('sha256').update(text).digest('hex');
  await page.evaluate(data => { Object.assign(window.notes[0], data); window.navigate('topic'); }, { text, revision });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByText('Capture tasks from Chat or a Note').click();
  const load = page.getByRole('button', { name: 'Show source lines' });
  const preview = page.getByRole('button', { name: 'Preview selected tasks' });
  await load.click();
  await page.getByLabel('Write the brief').check();
  await page.getByLabel('Check the date').check();
  const messages = await page.evaluate(() => window.requests.find(r => r.method.endsWith('conversation-plans.messages')));
  assertFirstLiveCommand('bridge', messages.method);
  assert.deepEqual(messages.params, { schemaVersion: 1, topicId: '11111111-1111-4111-8111-111111111111', referenceId: 'session:primary' });
  assert.equal(await page.getByText(/123456|342567|651123|623478/).count(), 0);
  await preview.click();
  await page.getByRole('heading', { name: 'Write the brief' }).waitFor();
  const latest = () => page.evaluate(() => window.requests.filter(r => r.method.endsWith('attention.plan-preview')).at(-1).params.draft);
  const chat = await latest();
  assert.doesNotThrow(() => previewAttentionPlan(chat, Date.now()));
  assert.equal(chat.steps.length, 2);
  assert.ok(chat.steps.every(step => step.due.kind === 'none' && step.reminder.kind === 'none'));
  await page.getByLabel('Write the brief').uncheck();
  assert.equal(await page.getByRole('button', { name: 'Confirm cards and reminders' }).count(), 0);
  await preview.click();
  await page.getByRole('heading', { name: 'Check the date' }).waitFor();
  const revised = await latest();
  assert.equal(chat.planId, revised.planId);
  assert.deepEqual(revised.steps, [chat.steps[1]]);
  await page.evaluate(() => { window.changedChat = true; });
  await load.click();
  await page.getByText('Source unavailable. Refresh the Topic and try again.').waitFor();
  assert.equal(await preview.isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Confirm cards and reminders' }).count(), 0);
  await page.getByLabel('Capture source').selectOption({ label: 'brief.md' });
  await load.click();
  await page.getByLabel('Check materials').check();
  await page.getByLabel('Get estimates').check();
  await preview.click();
  await page.getByRole('heading', { name: 'Check materials' }).waitFor();
  const note = await latest();
  assert.notEqual(chat.planId, note.planId);
  assert.deepEqual(note.steps.map(s => s.title), ['Check materials', 'Get estimates']);
  assert.ok(note.steps.every(step => step.note.referenceId === 'note:brief' && step.note.observedRevision === revision));
  assert.doesNotThrow(() => previewAttentionPlan(note, Date.now()));
  assert.equal(await page.evaluate(() => window.requests.some(r => r.method.endsWith('attention.plan-confirm'))), false);
}));

test('Attention review refreshes edited drafts, confirms by explicit click and retries the same operation', () => fixture(async page => {
  await page.evaluate(() => {
    window.notes[0].text = '# Fictional Pool\n\n## Test result\n\nFictional test observation.';
    window.attentionDraft = { planId: 'fictional-pool-review', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Check the fictional pool', completionCondition: 'Record the fictional check.', due: { kind: 'none' }, reminder: { kind: 'none' } }
    ] };
    window.loseAttentionAck = true;
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('heading', { name: 'Check the fictional pool' }).waitFor();
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-confirm')).length), 0);
  await page.getByText('Edit draft', { exact: true }).click();
  const editor = page.getByLabel('Attention draft JSON');
  const draft = JSON.parse(await editor.inputValue());
  draft.steps[0].title = 'Retest the fictional pool';
  await editor.fill(JSON.stringify(draft));
  assert.equal(await page.getByRole('button', { name: 'Confirm cards and reminders' }).count(), 0);
  await page.getByRole('button', { name: 'Preview edits' }).click();
  await page.getByRole('heading', { name: 'Retest the fictional pool' }).waitFor();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Retry same confirmation' }).waitFor();
  await page.getByText('Capture tasks from Chat or a Note').click();
  assert.equal(await page.getByLabel('Capture source').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Show source lines' }).isDisabled(), true);
  await page.evaluate(() => window.navigate('topic'));
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Retry same confirmation' }).click();
  await page.getByText(/Card saved · Reminder unavailable/u).waitFor();
  const confirmations = await page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-confirm')).map(x => x.params));
  assert.equal(confirmations.length, 2);
  assert.deepEqual(confirmations[0], confirmations[1]);
  assert.equal(confirmations[0].expectedTopicRevision, 4);
  assert.equal(confirmations[0].previewDigest, `sha256:${'e'.repeat(64)}`);
  await page.getByRole('button', { name: 'Open brief.md · Test result' }).click();
  const target = page.getByRole('heading', { name: 'Test result' });
  await target.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === 'Test result');
}));

test('Attention bulk controls preview exact selections and recover a partial receipt after remount', () => fixture(async page => {
  await page.evaluate(() => {
    window.batchCards = [
      { loopId: 'fictional-heating', revision: 3, title: 'Inspect heating', state: 'confirmed' },
      { loopId: 'fictional-vent', revision: 2, title: 'Inspect vent', state: 'confirmed' }
    ];
    window.loseBatchAck = true;
    window.navigate('topic', { returnTo: 'organize-attention' });
  });
  await page.getByRole('button', { name: 'Organize Attention cards' }).first().click();
  const panel = page.getByRole('region', { name: 'Organize Attention cards' });
  await panel.getByRole('checkbox', { name: /Inspect heating/u }).check();
  await panel.getByRole('checkbox', { name: /Inspect vent/u }).check();
  await panel.getByRole('button', { name: 'Preview selected cards' }).click();
  await panel.getByText(/Inspect heating · confirmed → confirmed · Keep linked reminders/u).waitFor();
  assert.equal(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('organization-confirm')).length), 0);

  await panel.getByLabel('Priority', { exact: true }).selectOption('low');
  await panel.getByRole('button', { name: 'Confirm selected changes' }).waitFor({ state: 'hidden' });
  await panel.getByRole('button', { name: 'Preview selected cards' }).click();
  await panel.getByRole('button', { name: 'Confirm selected changes' }).click();
  await panel.getByText('The batch receipt could not be verified. Retry the same batch.').waitFor();
  await page.evaluate(() => window.navigate('topic'));
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Organize Attention cards' }).first().click();
  await panel.getByRole('button', { name: 'Retry same batch' }).click();
  await panel.getByText('Inspect heating · Card saved', { exact: false }).waitFor();
  await panel.getByText('Inspect vent · Card changed. Review it again.', { exact: false }).waitFor();
  const issued = await page.evaluate(() => window.requests.filter(row => row.method.endsWith('organization-confirm')).map(row => row.params));
  assert.equal(issued.length, 2);
  assert.deepEqual(issued[0], issued[1]);
  assert.deepEqual(issued[0].selection, [{ loopId: 'fictional-heating', expectedRevision: 3 }, { loopId: 'fictional-vent', expectedRevision: 2 }]);
  assert.deepEqual(issued[0].organization, { action: 'set-priority', importance: 'low' });
  assert.equal(issued[0].expectedTopicRevision, 4);
  assert.ok(issued[0].sessionKey && issued[0].sessionId);
  assert.equal(await panel.evaluate(node => node.scrollWidth <= node.clientWidth), true);
  if (process.env.COMMAND_CENTER_BULK_SCREENSHOT) await panel.screenshot({ path: process.env.COMMAND_CENTER_BULK_SCREENSHOT });
}, { viewport: { width: 390, height: 844 } }));

test('a Chat organization proposal only becomes a signed write after the owner confirms', () => fixture(async page => {
  await page.evaluate(() => {
    window.batchCards = [
      { loopId: 'fictional-first-card', revision: 4, title: 'Fictional first card', state: 'confirmed' },
      { loopId: 'fictional-second-card', revision: 7, title: 'Fictional second card', state: 'confirmed' }
    ];
    window.chatBatch = { selection: window.batchCards.map(card => ({ loopId: card.loopId, expectedRevision: card.revision })),
      organization: { action: 'plan', plannedAt: '2032-02-29T04:00:00.000Z' } };
    window.navigate('topic', { returnTo: 'organize-attention' });
  });
  await page.getByRole('button', { name: 'Organize Attention cards' }).first().click();
  const panel = page.getByRole('region', { name: 'Organize Attention cards' });
  await panel.getByRole('button', { name: 'Load batch from Chat' }).click();
  await panel.getByText('Plan work time · 2032-02-29T04:00:00.000Z').waitFor();
  assert.equal(await page.evaluate(() => window.requests.filter(row => row.method.endsWith('organization-confirm')).length), 0);
  await panel.getByRole('button', { name: 'Confirm selected changes' }).click();
  await panel.getByText(/Fictional first card · Card saved/u).waitFor();
  const preview = await page.evaluate(() => window.requests.find(row => row.method.endsWith('organization-preview')).params);
  assert.deepEqual(Object.keys(preview).sort(), ['schemaVersion', 'sessionId', 'sessionKey']);
  const applied = await page.evaluate(() => window.requests.find(row => row.method.endsWith('organization-confirm')).params);
  assert.deepEqual(applied.selection, [{ loopId: 'fictional-first-card', expectedRevision: 4 }, { loopId: 'fictional-second-card', expectedRevision: 7 }]);
  assert.deepEqual(applied.organization, { action: 'plan', plannedAt: '2032-02-29T04:00:00.000Z' });
  assert.equal(applied.sessionId, preview.sessionId);
  assert.equal(applied.expectedTopicRevision, 4);
}));

test('Attention review stops the exact daily reminder series with a separate owner click', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.attentionDraft = { planId: 'fictional-pool-daily', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Record fictional test', completionCondition: 'Record what was observed.', due: { kind: 'none' },
        reminder: { kind: 'daily', from: '2032-02-28', through: '2032-02-29', time: '17:00', channel: 'main-session' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByText('2 of 2 notifications scheduled').waitFor();
  await page.getByRole('button', { name: 'Check reminder status' }).click();
  await page.getByText('Card status: confirmed', { exact: true }).waitFor();
  await page.getByText('2032-02-28T07:00:00Z · Schedule: disabled · Run: completed · Delivery: delivered', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-reminders-stop')).length), 0);
  await page.evaluate(() => window.navigate('topic'));
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Stop daily reminders' }).click();
  await page.getByText('Daily reminders stopped.').waitFor();
  const request = await page.evaluate(() => window.requests.find(x => x.method.endsWith('attention.plan-reminders-stop')).params);
  assert.equal(request.sessionId, 'primary-session');
  assert.equal(request.loopId, 'fictional-series-card');
  assert.equal(request.expectedRevision, 1);
  assert.equal('draft' in request, false);
}));

test('Attention reminder review skips one selected occurrence and retries that exact operation', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.skipAcceptance = true;
    window.loseSkipAck = true;
    window.attentionDraft = { planId: 'fictional-maintenance', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Fictional inspection', completionCondition: 'Record the observation.', due: { kind: 'none' },
        reminder: { kind: 'daily', from: '2032-02-28', through: '2032-02-29', time: '17:00', channel: 'main-session' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Check reminder status' }).click();
  const occurrence = page.getByRole('listitem').filter({ hasText: /^2032-02-29T07:00:00Z/u });
  const requests = () => page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-reminder-skip')).map(x => x.params));
  assert.deepEqual(await requests(), []);
  await occurrence.getByRole('button', { name: 'Skip this notification' }).click();
  await occurrence.getByRole('button', { name: 'Retry skipping this notification' }).click();
  await occurrence.getByText('Notification skipped.', { exact: true }).waitFor();
  const [first, retry] = await requests();
  assert.deepEqual(first, retry);
  assert.equal(first.occurrenceAt, '2032-02-29T07:00:00Z');
  assert.equal(first.expectedConfigRevision, 'fictional-config-1');
  assert.equal(await page.getByRole('button', { name: 'Skip this notification' }).filter({ visible: true }).count(), 1);
}));

test('Attention loads a Chat snooze into only the selected daily occurrence', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.skipAcceptance = true;
    window.attentionDraft = { planId: 'fictional-snooze', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Fictional inspection', completionCondition: 'Record the observation.', due: { kind: 'none' },
        reminder: { kind: 'daily', from: '2032-02-28', through: '2032-02-29', time: '17:00', channel: 'main-session' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Load notification change from Chat' }).click();
  const rows = page.getByRole('listitem');
  const occurrence = rows.filter({ hasText: /^2032-02-29T07:00:00Z/u });
  const time = occurrence.getByLabel('New notification time (UTC)');
  await time.waitFor();
  assert.equal(await time.inputValue(), '2032-02-29T08:15');
  assert.equal(await rows.filter({ hasText: /^2032-02-28T07:00:00Z/u }).getByLabel('New notification time (UTC)').isVisible(), false);
  const requests = () => page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-reminder-reschedule')).map(x => x.params));
  assert.deepEqual(await requests(), []);
  await occurrence.getByRole('button', { name: 'Confirm notification time' }).click();
  await occurrence.getByText('Notification rescheduled to 2032-02-29T08:15:00.000Z.', { exact: true }).waitFor();
  const [saved] = await requests();
  assert.equal(saved.occurrenceAt, '2032-02-29T07:00:00Z');
  assert.equal(saved.expectedConfigRevision, 'fictional-config-1');
  assert.equal('dueAt' in saved, false);
}));

test('Attention reminder repair discloses the full series before scheduling any missing notifications', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.repairAcceptance = true;
    window.attentionDraft = { planId: 'fictional-pending-series', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Fictional daily notification', completionCondition: 'Check the fictional status.', due: { kind: 'none' },
        reminder: { kind: 'daily', from: '2032-03-01', through: '2032-03-21', time: '17:00', channel: 'main-session' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Check reminder status' }).click();
  await page.getByRole('button', { name: 'More occurrences' }).waitFor();
  await page.getByText(/Check all 21 future notifications from .*21.*Australia\/Brisbane.*schedule any that are missing in Chat/u).waitFor();
  const requests = () => page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-reminder-repair')).map(x => x.params));
  assert.deepEqual(await requests(), []);
  await page.getByRole('button', { name: 'Approve notification repair' }).click();
  await page.getByText('Notifications verified.', { exact: true }).waitFor();
  const [saved] = await requests();
  assert.equal(saved.loopId, 'fictional-series-card');
  assert.equal(saved.expectedRevision, 1);
  assert.equal(saved.expectedTopicRevision, 4);
}));

test('Attention review can confirm a selected revision when no new cards are requested', () => fixture(async page => {
  await page.evaluate(() => {
    window.attentionDraft = { planId: 'fictional-maintenance', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Revised fictional maintenance', completionCondition: 'Report the observed condition.',
        revise: true, due: { kind: 'none' }, reminder: { kind: 'none' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByText('Revise existing card', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByText('Revised fictional maintenance · Existing card revised', { exact: true }).waitFor();
}));

test('Attention reminder reschedule confirms a notification edit and retries the same request', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.rescheduleAcceptance = true;
    window.loseRescheduleAck = true;
    window.attentionDraft = { planId: 'fictional-renewal', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Fictional renewal', completionCondition: 'Read the fictional renewal notice.', due: { kind: 'none' },
        reminder: { kind: 'once', date: '2032-02-28', time: '17:00', channel: 'main-session' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Check reminder status' }).click();
  await page.getByText('Reschedule notification', { exact: true }).click();
  assert.equal(await page.getByLabel('New notification time (UTC)').inputValue(), '2032-02-28T07:00');
  await page.getByRole('button', { name: 'Load notification change from Chat' }).click();
  await page.waitForFunction(() => document.querySelector('input[type="datetime-local"]')?.value === '2032-02-28T07:45');
  await page.getByText('The card keeps its due date.', { exact: true }).waitFor();
  const requests = () => page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-reminder-reschedule')).map(x => x.params));
  assert.deepEqual(await requests(), []);
  await page.getByRole('button', { name: 'Confirm notification time' }).click();
  await page.getByRole('button', { name: 'Retry same reschedule' }).click();
  await page.getByText('Notification rescheduled to 2032-02-28T07:45:00.000Z.').waitFor();
  const submitted = await requests();
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[0], submitted[1]);
  assert.equal(submitted[0].expectedConfigRevision, 'fictional-config');
  assert.equal('dueAt' in submitted[0], false);
}));

test('Attention outcome review confirms the same saved Pool Log entry against a fresh revision', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.poolRecovery = { originalId: '98aa17ed-638a-4234-9eef-20d80c2f8c83',
      supersedes: '6af8b1c8-af43-47f9-a81f-dda9dffd15f4', observedRevision: `sha256:${'a'.repeat(64)}`, expectedRevision: 2,
      expectedTopicRevision: 1, entry: { at: '2032-02-28T07:00:00Z', kind: 'check', additions: [] } };
    window.attentionDraft = { planId: 'fictional-pool-recovery', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Fictional pool check', completionCondition: 'Record the observations.', due: { kind: 'none' },
        reminder: { kind: 'none' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Review outcome from Chat' }).click();
  const savedEntry = page.getByRole('textbox', { name: 'Outcome report' });
  assert.equal(await savedEntry.isDisabled(), true);
  assert.deepEqual(JSON.parse(await savedEntry.inputValue()).additions, []);
  await page.getByRole('button', { name: 'Confirm Pool Log save' }).click();
  await page.getByText('Card outcome recorded · resolved. Pool Log: entry saved.', { exact: true }).waitFor();
  const [request] = await page.evaluate(() => window.requests.filter(item => item.method.endsWith('attention.plan-outcome-note-recovery')));
  assert.equal(request.params.expectedRevision, 2);
  assert.equal(request.params.originalId, '98aa17ed-638a-4234-9eef-20d80c2f8c83');
  assert.equal('report' in request.params || 'entry' in request.params, false);
}));

test('Attention outcome review confirms explicitly and retries an unverified Pool Log save with the same report', () => fixture(async page => {
  await page.evaluate(() => {
    window.seriesAcceptance = true;
    window.losePoolLogAck = true;
    window.attentionDraft = { planId: 'fictional-pool-outcome', timeZone: 'Australia/Brisbane', steps: [
      { stepId: 'check', title: 'Fictional pool check', completionCondition: 'Record the observations.', due: { kind: 'none' }, reminder: { kind: 'none' } }
    ] };
  });
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Review Attention draft' }).first().click();
  await page.getByRole('button', { name: 'Confirm cards and reminders' }).click();
  await page.getByRole('button', { name: 'Review outcome from Chat' }).click();
  const report = page.getByRole('textbox', { name: 'Outcome report' });
  await report.waitFor();
  assert.equal(JSON.parse(await report.inputValue()).kind, 'checked-no-action');
  const outcomeRequests = () => page.evaluate(() => window.requests.filter(x => x.method.endsWith('attention.plan-outcome')).map(x => x.params));
  assert.deepEqual(await outcomeRequests(), []);
  await page.getByRole('button', { name: 'Confirm and record outcome' }).click();
  await page.getByText('Card outcome recorded · resolved. Pool Log: unknown.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Retry same outcome' }).click();
  await page.getByText('Card outcome recorded · resolved. Pool Log: entry saved.', { exact: true }).waitFor();
  const requests = await outcomeRequests();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].sessionId, 'primary-session');
  assert.equal(requests[0].expectedRevision, 1);
}));

test('a routine opens the exact Pool Log Note and keeps general Note authoring unavailable', () => fixture(async page => {
  const entries = Array.from({ length: 53 }, (_, index) => ({
    id: `39d8ecc7-8388-4581-85db-${String(index).padStart(12, '0')}`,
    at: new Date(Date.UTC(2026, 6, 1 + index)).toISOString(),
    kind: index < 52 ? 'treatment' : 'check',
    additions: index < 52 ? [{ product: 'Fictional product', amount: 1.25, unit: 'mL' }] : []
  }));
  const currentLog = ['# Pool', '', '```pool-log', ...entries.map(entry => JSON.stringify(entry)), '```', ''].join('\n');
  await page.evaluate(text => {
    window.notes[0].text = text;
    window.navigate('topic', { routineSourceReferenceId: 'note:brief' });
  }, currentLog);
  const history = page.getByRole('region', { name: 'Pool treatment history' });
  await history.getByText('Check — no treatment').waitFor();
  const dates = history.locator('time');
  assert.equal(await dates.count(), 25);
  assert.equal(await dates.first().getAttribute('datetime'), entries.at(-1).at);
  await history.getByRole('button', { name: 'Show older entries' }).click();
  await history.getByRole('button', { name: 'Show older entries' }).click();
  assert.equal(await dates.count(), entries.length);
  assert.equal(await dates.last().getAttribute('datetime'), entries[0].at);
  assert.equal(await page.getByRole('button', { name: 'Save Note', exact: true }).isVisible(), false);
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  await page.getByRole('region', { name: 'Note source' }).getByText(/pool-log/u).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Note source' }).textContent(), currentLog);
  await page.evaluate(() => window.navigate('topic', { routineSourceReferenceId: 'note:missing' }));
  await page.getByText('The routine’s Note is unavailable in this Topic.').waitFor();
  assert.equal(await page.getByRole('region', { name: 'Pool treatment history' }).count(), 0);
}));

test('a phone Pool Log records a check, backdates two additions, and reconciles a correction without replay', () => fixture(async page => {
  await page.getByRole('heading', { name: 'Fictional project' }).waitFor();
  await page.evaluate(() => {
    window.notes[0].text = '# Pool\n\n```pool-log\n```\n';
    window.linkedConversationTitle = 'Pool — replace the chlorinator';
    window.navigate('topic', { routineSourceReferenceId: 'note:brief' });
  });
  const history = page.getByRole('region', { name: 'Pool treatment history' });
  await history.getByRole('button', { name: 'Log pool check or treatment' }).click();
  assert.equal(await page.locator('.pool-log-form').evaluate(form => form.scrollWidth <= form.clientWidth), true);
  await history.getByRole('button', { name: 'Save log entry' }).click();
  await history.getByText('Check — no treatment').waitFor();
  await history.getByRole('button', { name: 'Log pool check or treatment' }).click();
  await history.getByLabel('Date and time').fill('2025-10-04T14:30');
  await history.getByLabel('Water was checked').uncheck();
  for (const [product, amount, unit] of [['Fictional chlorine', '2.5', 'mL'], ['Fictional acid', '1.25', 'mL']]) {
    await history.getByRole('button', { name: 'Add a product' }).click();
    const row = history.getByRole('group', { name: 'Product added' }).last();
    await row.getByLabel('Product name').fill(product);
    await row.getByLabel('Amount').fill(amount);
    await row.getByLabel('Unit').fill(unit);
  }
  await history.getByRole('button', { name: 'Save log entry' }).click();
  await history.getByText('Fictional acid · 1.25 mL').waitFor();
  await history.getByRole('button', { name: /Correct entry from/ }).last().click();
  await history.getByRole('group', { name: 'Product added' }).last().getByLabel('Amount').fill('1.5');
  await page.evaluate(() => { window.mode = 'lost-after-apply'; });
  await history.getByRole('button', { name: 'Save log entry' }).click();
  await page.getByRole('button', { name: 'Check save outcome' }).click();
  await history.getByText('Fictional acid · 1.5 mL').waitFor();
  assert.equal(await history.getByText('Fictional acid · 1.25 mL').count(), 0);
  const posts = await page.evaluate(() => window.posts.map(post => post.body).filter(body => body.action.startsWith('notes.pool-log.')));
  assert.deepEqual(posts.map(post => post.action), ['notes.pool-log.edit', 'notes.pool-log.edit', 'notes.pool-log.edit', 'notes.pool-log.edit.reconcile']);
  assert.deepEqual(posts[3], { ...posts[2], action: 'notes.pool-log.edit.reconcile' });
  assert.equal(posts[2].poolLogEntryId, posts[1].poolLogEntryId);
  await history.getByRole('button', { name: /Correct entry from/ }).last().click();
  const amount = history.getByRole('group', { name: 'Product added' }).last().getByLabel('Amount');
  await amount.fill('3');
  await page.evaluate(() => { window.mode = 'conflict'; });
  await history.getByRole('button', { name: 'Save log entry' }).click();
  await history.getByText(/newer authoritative state conflicts/i).waitFor();
  assert.equal(await amount.inputValue(), '3');
  await history.getByText('Fictional acid · 1.5 mL').waitFor();
  assert.equal(await page.evaluate(() => window.posts.filter(post => post.body.action === 'notes.pool-log.edit').length), 4);
  await history.getByRole('button', { name: 'Cancel' }).click();
  await page.evaluate(() => { window.loseWorkboardAck = true; });
  const restock = history.getByRole('button', { name: 'Create restock to-do' });
  await restock.click();
  await history.getByText('Workboard did not confirm the to-do. You can retry this same entry.').waitFor();
  await restock.click();
  await history.getByText('Linked restock to-do is in Workboard.').waitFor();
  const workboard = await page.evaluate(() => ({ cards: Object.values(window.workboard), requests: window.requests.filter(request => request.method.endsWith('pool-log.restock')) }));
  assert.equal(workboard.cards.length, 1);
  assert.equal(workboard.cards[0].status, 'todo');
  assert.deepEqual(workboard.requests, [{ method: 'command-center.v1.pool-log.restock', params: workboard.requests[0].params }, workboard.requests[0]]);
  const sourceParams = Object.fromEntries([...new URL(workboard.cards[0].sourceUrl).searchParams].map(([key, value]) => [key.slice(2), value]));
  assert.equal(sourceParams.poolLogEntryId, posts[2].poolLogEntryId);
  await page.evaluate(params => window.navigate('topic', params), sourceParams);
  await history.getByText('Linked entry').waitFor();
  await history.getByText('Fictional acid · 1.5 mL').waitFor();
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Pool — replace the chlorinator', exact: true }).click();
  await page.waitForFunction(() => window.opened.length > 0);
  assert.ok(await page.evaluate(() => window.requests.some(request => request.method.endsWith('sessions.resolve-native') && request.params.referenceId === 'session:new' && request.params.expectedSessionId === 'new-session')));
  await history.getByText('Fictional acid · 1.5 mL').waitFor();
}, { viewport: { width: 320, height: 800 } }));

test('uncertain Note creation checks the original operation without replay and retains newer local text across remount', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('textbox', { name: 'New Note path (required)' }).fill('nested/new.md');
  await page.getByRole('textbox', { name: 'New Note content' }).fill('Submitted creation');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Create Note', exact: true }).click();
  await page.getByText(/Note creation outcome is unknown/).waitFor();
  await page.getByRole('textbox', { name: 'New Note content' }).fill('Newer local creation draft');
  await page.evaluate(() => { window.navigate('topics'); window.navigate('topic'); window.mode = 'success'; });
  assert.equal(await page.getByRole('textbox', { name: 'New Note content' }).inputValue(), 'Newer local creation draft');
  await page.getByRole('button', { name: 'Check creation outcome' }).focus(); await page.keyboard.press('Enter');
  await page.getByText(/Note created and verified/).waitFor();
  const posts = await page.evaluate(() => window.posts);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.referenceId, 'folder:fictional');
  assert.deepEqual(posts[1].body, { ...posts[0].body, action: 'notes.create.reconcile' });
  assert.equal(await page.getByRole('textbox', { name: 'New Note content' }).inputValue(), 'Newer local creation draft');
  assert.equal(await page.getByRole('button', { name: 'Create Note', exact: true }).isDisabled(), true);
}));

test('confirmed absent Note creation retains input and requires an explicit new submission', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('textbox', { name: 'New Note path (required)' }).fill('new.md');
  await page.getByRole('textbox', { name: 'New Note content' }).fill('Retained creation');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Create Note', exact: true }).click();
  await page.getByText(/Note creation outcome is unknown/).waitFor();
  await page.evaluate(() => { window.mode = 'success'; window.reconcileStatus = 'not-applied'; });
  await page.getByRole('button', { name: 'Check creation outcome' }).click();
  await page.getByText(/creation was not applied/).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'New Note content' }).inputValue(), 'Retained creation');
  assert.equal(await page.evaluate(() => window.posts.length), 2);
  await page.getByRole('button', { name: 'Create Note', exact: true }).click();
  await page.getByText(/Note created and verified/).waitFor();
  const posts = await page.evaluate(() => window.posts);
  assert.equal(posts.length, 3); assert.notEqual(posts[2].body.logicalOperationId, posts[0].body.logicalOperationId);
}));

test('a Note creation receipt returning the Folder ID cannot acknowledge creation', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('textbox', { name: 'New Note path (required)' }).fill('new.md');
  await page.evaluate(() => { window.createdReferenceId = 'folder:fictional'; });
  await page.getByRole('button', { name: 'Create Note', exact: true }).click();
  await page.getByText(/Note creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Note', exact: true }).isDisabled(), true);
  await page.evaluate(() => { window.mode = 'conflict'; });
  await page.getByRole('button', { name: 'Check creation outcome' }).click();
  await page.getByText(/Newer authoritative state conflicts/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Note', exact: true }).isDisabled(), true);
}));

for (const interruption of ['permission', 'topic-switch', 'activation']) test(`a late Note creation response cannot acknowledge ${interruption} cancellation`, noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('textbox', { name: 'New Note path (required)' }).fill('new.md');
  await page.getByRole('textbox', { name: 'New Note content' }).fill('Original creation draft');
  await page.evaluate(() => { window.mode = 'delay'; window.ignoreAbort = true; });
  await page.getByRole('button', { name: 'Create Note', exact: true }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate((interruption) => {
    if (interruption === 'permission') window.setConnection({ canWrite: false });
    else if (interruption === 'topic-switch') { window.navigate('topics'); window.navigate('topic'); }
    else window.replaceActivation();
  }, interruption);
  await page.getByRole('textbox', { name: 'New Note content' }).waitFor();
  await page.evaluate(async () => { window.finishPost(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  if (interruption === 'activation') {
    assert.equal(await page.getByRole('textbox', { name: 'New Note content' }).inputValue(), '');
    assert.equal(await page.getByRole('button', { name: 'Check creation outcome' }).isHidden(), true);
  } else {
    await page.getByText(/Note creation outcome is unknown/).waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'New Note content' }).inputValue(), 'Original creation draft');
    assert.equal(await page.getByRole('button', { name: 'Create Note', exact: true }).isDisabled(), true);
  }
  assert.equal(await page.evaluate(() => window.posts.length), 1);
}));

test('Note creation requires the exact Folder and current active Topic write policy', noteAuthoring, () => fixture(async (page) => {
  for (const patch of [{ lifecycle: 'archived' }, { lifecycle: 'active', usable: false }, { usable: true, sourceReferences: [] }]) {
    await page.evaluate((patch) => window.changeTopicPolicy(patch), patch);
    await page.getByRole('button', { name: 'Create Note', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Create Note', exact: true }).isDisabled(), true);
  }
  assert.equal(await page.evaluate(() => window.posts.length), 0);
}));

test('a superseded Note creation outcome check cannot replace a newer exact receipt', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('textbox', { name: 'New Note path (required)' }).fill('new.md');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Create Note', exact: true }).click();
  await page.getByText(/Note creation outcome is unknown/).waitFor();
  await page.evaluate(() => { window.mode = 'delay'; window.ignoreAbort = true; });
  await page.getByRole('button', { name: 'Check creation outcome' }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(() => { window.oldFinish = window.finishPost; window.navigate('topics'); window.navigate('topic'); window.mode = 'success'; });
  await page.getByRole('button', { name: 'Check creation outcome' }).click();
  await page.getByText(/Note created and verified/).waitFor();
  await page.evaluate(async () => { window.reconcileStatus = 'not-applied'; window.oldFinish(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  await page.getByText(/Note created and verified/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Note', exact: true }).isDisabled(), true);
  const posts = await page.evaluate(() => window.posts);
  assert.equal(posts.filter((post) => post.body.action === 'notes.create').length, 1);
  assert.deepEqual(posts[2].body, posts[1].body);
}));

test('an uncertain save has an explicit reconcile-only action preserving exact intent and newer edits', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  const editor = page.getByRole('textbox', { name: 'Note draft' });
  await editor.fill('Submitted uncertain draft'); await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]').textContent.includes('outcome unknown'));
  await editor.fill('Newer local edit');
  await page.evaluate(() => { window.mode = 'success'; window.notes[0].text = 'Submitted uncertain draft'; window.notes[0].revision = 'r2'; });
  await page.getByRole('button', { name: 'Check save outcome' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-note-state]').textContent.includes('outcome unknown'));
  const posts = await page.evaluate(() => window.posts);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].body, { ...posts[0].body, action: 'notes.edit.reconcile' });
  assert.equal(await editor.inputValue(), 'Newer local edit');
  assert.match(await page.locator('[data-note-state]').textContent(), /r2.*unsaved draft/);
  assert.equal(await page.getByRole('region', { name: 'Note content', exact: true }).textContent(), 'Submitted uncertain draft');
}));

test('confirmed not-applied restores editing without silently retrying the save', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Unsent draft');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]').textContent.includes('outcome unknown'));
  await page.evaluate(() => { window.mode = 'success'; window.reconcileStatus = 'not-applied'; });
  await page.getByRole('button', { name: 'Check save outcome' }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]').textContent.includes('not applied'));
  assert.equal(await page.getByRole('button', { name: 'Save Note', exact: true }).isEnabled(), true);
  assert.equal(await page.getByRole('textbox', { name: 'Note draft' }).inputValue(), 'Unsent draft');
  assert.equal(await page.evaluate(() => window.posts.length), 2);
}));

test('native Note saves use the authoritative revision and preserve edits typed during a save', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  const editor = page.getByRole('textbox', { name: 'Note draft' });
  await editor.fill('Submitted draft');
  await page.evaluate(() => { window.mode = 'delay'; });
  await editor.press('Control+s');
  await page.waitForFunction(() => window.posts.length === 1);
  await editor.fill('Newer local draft');
  await page.evaluate(() => window.finishPost());
  await page.waitForFunction(() => document.querySelector('[data-note-state]')?.textContent.includes('r2'));
  assert.equal(await editor.inputValue(), 'Newer local draft');
  assert.equal(await page.getByRole('region', { name: 'Note content' }).innerText(), 'Submitted draft');
  const [post] = await page.evaluate(() => window.posts);
  assert.equal(post.path, '/plugins/command-center/api/topic/actions');
  assert.equal(post.body.expectedRevision, 'r1');
  assert.equal(post.body.expectedTopicRevision, 4);
  assert.equal(Buffer.from(post.body.contentBase64, 'base64').toString(), 'Submitted draft');
}));

test('native Conversation creation uses authenticated Session dispatch and its exact domain receipt before opening Chat', { timeout: 30000 }, () => fixture(async (page) => {
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Fictional discussion');
  await page.getByRole('button', { name: 'Create Conversation' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.opened.length === 1);
  assert.deepEqual(await page.evaluate(() => window.opened), [{ sessionKey: 'agent:fictional:new', agentId: 'fictional' }]);
  const posts = await page.evaluate(() => window.posts);
  assert.deepEqual(posts.map(post => post.body.action), ['conversations.creation.inspect', 'conversations.create']);
  assert.equal(posts[1].body.expectedRevision, 4);
  assert.equal(posts[1].body.authoritativeSession, undefined);
  const dispatches = await page.evaluate(() => window.requests.filter(request => request.method.endsWith('sessions.create')));
  assert.equal(dispatches.length, 1);
  assert.deepEqual(dispatches[0].params, { schemaVersion: 1, logicalOperationId: posts[1].body.logicalOperationId,
    topicId: posts[1].body.topicId, expectedRevision: 4, label: 'Fictional discussion', isPrimary: false });
}));

test('native Topic creation uses the domain HTTP owner', topicProvisioning, () => fixture(async (page) => {
  await page.evaluate(() => window.navigate('topics'));
  await page.getByRole('textbox', { name: 'Topic name (required)' }).fill('New fictional Topic');
  await page.getByRole('combobox', { name: 'PARA Category' }).selectOption('area');
  await page.getByRole('button', { name: 'Create Topic' }).click();
  await page.waitForFunction(() => window.posts.some(post => post.body.action === 'create'));
  const [post] = await page.evaluate(() => window.posts.filter(post => post.body.action === 'create'));
  assert.equal(post.path, '/plugins/command-center/api/topics/actions');
  assert.equal(post.body.name, 'New fictional Topic');
  assert.equal(post.body.paraCategory, 'area');
  assert.match(post.body.topicId, /^[0-9a-f-]{36}$/);
  assert.notEqual(post.body.topicId, post.body.logicalOperationId);
}));

test('healthy native Sessions remain usable when Notes are unavailable', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => {
    window.notesUnavailable = true;
    window.changeTopicPolicy({ usable: false, recovery: [{ referenceId: 'folder:fictional', sourceKind: 'note_folder', state: 'required' }] });
  });
  await page.getByText('Notes capability is unavailable.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('searchbox', { name: 'Filter filenames' }).isDisabled(), true);
  assert.equal(await page.getByText('0 Topic files available.', { exact: true }).isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isEnabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Read brief.md' }).count(), 0);
  await page.getByRole('button', { name: 'Continue Chat' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.opened.length === 1);
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Discussion without Notes');
  await page.getByRole('button', { name: 'Create Conversation' }).click();
  await page.waitForFunction(() => window.opened.length === 2);
  assert.deepEqual(await page.evaluate(() => window.opened), [
    { sessionKey: 'agent:fictional:primary', agentId: 'fictional' },
    { sessionKey: 'agent:fictional:new', agentId: 'fictional' }
  ]);
  const [post] = await page.evaluate(() => window.posts.filter(post => post.body.action === 'conversations.create'));
  assert.equal(post.path, '/plugins/command-center/api/topic/actions');
  assert.equal(post.body.action, 'conversations.create');
  assert.equal(post.body.topicId, '11111111-1111-4111-8111-111111111111');
  assert.equal(post.body.expectedRevision, 4);
}));

test('healthy native Notes remain usable when Sessions require recovery', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => window.changeTopicPolicy({ usable: false, recovery: [{ referenceId: 'session:primary', sourceKind: 'session', state: 'required' }] }));
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent === 'Authoritative brief');
  assert.equal(await page.getByRole('region', { name: 'Note content', exact: true }).innerText(), 'Authoritative brief');
  await openTopicDetails(page);
  assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation', exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}));

test('refused Conversation creation does not strand a pending Notes catalog', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => { window.delayBrowse = true; window.mode = 'conflict'; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  await openTopicDetails(page);
  await page.getByRole('button', { name: 'Create Conversation' }).click();
  await page.getByRole('status').filter({ hasText: 'creation outcome is unknown' }).waitFor();
  await page.evaluate(() => window.finishBrowse());
  await page.getByRole('button', { name: 'Read brief.md' }).waitFor();
  await page.getByRole('button', { name: 'Read other.md', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Check creation outcome' }).isEnabled(), true);
  assert.equal(await page.evaluate(() => window.requests.filter(request => request.method.endsWith('sessions.create')).length), 1);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}));

test('failed native Chat navigation does not strand a pending Notes catalog', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => { window.delayBrowse = true; window.navigationFailure = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  await page.getByRole('button', { name: 'Continue Chat' }).click();
  await page.getByText('Native Chat is temporarily unavailable.', { exact: true }).waitFor();
  await page.evaluate(() => window.finishBrowse());
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent === 'Authoritative brief');
  assert.equal(await page.getByRole('region', { name: 'Note content', exact: true }).innerText(), 'Authoritative brief');
  assert.equal(await page.getByRole('textbox', { name: 'Note draft' }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}));

for (const automaticRead of ['remembered selection', 'evidence link']) {
  test(`automatic ${automaticRead} cannot cancel an explicit native Chat handoff`, { timeout: 30000 }, () => fixture(async (page) => {
    await page.getByRole('button', { name: 'Read brief.md', exact: true }).click();
    await page.getByRole('region', { name: 'Note content', exact: true }).getByText('Authoritative brief', { exact: true }).waitFor();
    await page.evaluate(read => {
      window.delayBrowse = true;
      window.delayNativeResolve = true;
      const props = read === 'evidence link'
        ? { sourceReferenceId: 'note:brief', sourcePath: 'brief.md', evidenceSourceVersion: 'r1' }
        : {};
      window.navigate('topic', props);
    }, automaticRead);
    await page.waitForFunction(() => window.finishBrowse);
    await page.getByRole('button', { name: 'Continue Chat', exact: true }).click();
    await page.waitForFunction(() => window.finishNativeResolve);

    // Let the catalog's synthetic response and promise continuations settle
    // before the explicitly requested Chat target finishes resolving.
    await page.evaluate(async () => {
      window.finishBrowse();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await page.getByRole('button', { name: 'Read brief.md', exact: true }).waitFor();
    await page.evaluate(async () => {
      window.finishNativeResolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.deepEqual(await page.evaluate(() => window.opened), [
      { sessionKey: 'agent:fictional:primary', agentId: 'fictional' }
    ]);
  }));
}

test('ordinary Note restoration and later explicit Note selection still work', { timeout: 30000 }, () => fixture(async (page) => {
  const reader = page.getByRole('region', { name: 'Note content', exact: true });
  await page.getByRole('button', { name: 'Read brief.md', exact: true }).click();
  await reader.getByText('Authoritative brief', { exact: true }).waitFor();
  await page.evaluate(() => window.navigate('topic'));
  await reader.getByText('Authoritative brief', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.requests.filter(request => request.method.endsWith('notes.read') && request.params.path === 'brief.md').length), 2);

  await page.evaluate(() => { window.delayNativeResolve = true; });
  await page.getByRole('button', { name: 'Continue Chat', exact: true }).click();
  await page.waitForFunction(() => window.finishNativeResolve);
  await page.getByRole('button', { name: 'Read other.md', exact: true }).click();
  await reader.getByText('Other Note', { exact: true }).waitFor();
  await page.evaluate(async () => {
    window.finishNativeResolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}));

for (const transition of ['write permission loss', 'read permission loss', 'disposal', 'Topic switch']) {
test(`pending Notes cannot restore Session controls after ${transition}`, { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => { window.delayBrowse = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishBrowse);
  assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isEnabled(), true);
  await openTopicDetails(page);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation' }).isEnabled(), true);
  const requestsBeforeTransition = await page.evaluate(() => window.posts);
  await page.evaluate(async (transition) => {
    if (transition === 'write permission loss') window.setConnection({ canWrite: false });
    else if (transition === 'read permission loss') window.setConnection({ canRead: false });
    else if (transition === 'disposal') window.dispose();
    else window.updateTopic('22222222-2222-4222-8222-222222222222');
    window.finishBrowse();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }, transition);
  if (transition === 'write permission loss') {
    assert.equal(await page.getByRole('button', { name: 'Create Conversation' }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isEnabled(), true);
  } else {
    assert.equal(await page.getByRole('button', { name: 'Create Conversation' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Read brief.md' }).count(), 0);
    if (transition === 'disposal') assert.equal(await page.locator('#mount').innerText(), '');
    else assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isDisabled(), true);
  }
  assert.deepEqual(await page.evaluate(() => window.posts), requestsBeforeTransition);
  assert.equal(await page.evaluate(() => window.requests.filter(request => request.method.endsWith('sessions.create')).length), 0);
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}));
}

test('a stale Topic response cannot restore controls after switching to an invalid Topic', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => { window.delayTopic = true; window.navigate('topic'); });
  await page.waitForFunction(() => window.finishTopic);
  await page.evaluate(() => window.updateTopic('22222222-2222-4222-8222-222222222222'));
  await page.getByText('The exact Topic is unavailable.', { exact: true }).waitFor();
  await page.evaluate(async () => { window.finishTopic(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Create Conversation' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Read brief.md' }).count(), 0);
}));

test('a hidden creation cannot navigate after a delayed receipt, even when shown again', topicProvisioning, () => fixture(async (page) => {
  await page.evaluate(() => { window.navigate('topics'); window.mode = 'delay'; });
  await page.getByRole('textbox', { name: 'Topic name (required)' }).fill('Delayed Topic');
  // Deliberately ignore cancellation at the host boundary to exercise late receipts.
  await page.evaluate(() => { window.ignoreAbort = true; });
  await page.getByRole('button', { name: 'Create Topic' }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(async () => { window.setPresented(false); window.setPresented(true); window.finishPost(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(await page.getByRole('heading', { name: 'Topics', exact: true }).count(), 1);
}));

test('unknown Note saves retain the exact draft across remount and authoritative reload without retrying', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  const editor = page.getByRole('textbox', { name: 'Note draft' });
  await editor.fill('Unconfirmed draft');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]')?.textContent.includes('outcome unknown'));
  await page.evaluate(() => { window.navigate('topics'); window.navigate('topic'); });
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  assert.equal(await editor.inputValue(), 'Unconfirmed draft');
  await page.getByRole('button', { name: 'Reload authoritative Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent === 'Authoritative brief');
  assert.equal(await page.getByRole('button', { name: 'Save Note', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Discard draft and use authoritative Note' }).isVisible(), false);
  await editor.press('Control+s');
  assert.equal(await page.evaluate(() => window.posts.length), 1);
}));

test('a conflicting draft keeps its base revision until explicit discard and never transfers to another Note', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  const editor = page.getByRole('textbox', { name: 'Note draft' });
  await editor.fill('Local conflict');
  await page.evaluate(() => { window.notes[0].text = 'External change'; window.notes[0].revision = 'r2'; window.mode = 'conflict'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]')?.textContent.includes('conflict'));
  await page.getByRole('button', { name: 'Read other.md' }).click();
  assert.equal(await editor.inputValue(), 'Other Note');
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('button', { name: 'Reload authoritative Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent === 'External change');
  assert.equal(await editor.inputValue(), 'Local conflict');
  assert.match(await page.locator('[data-note-state]').innerText(), /^r1 · unsaved draft/);
  await page.getByRole('button', { name: 'Discard draft and use authoritative Note' }).click();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'External change');
  assert.match(await page.locator('[data-note-state]').innerText(), /^r2 · saved/);
}));

test('a later Note selection cancels navigation from a pending Conversation creation', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => { window.mode = 'delay'; });
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Delayed discussion');
  await page.getByRole('button', { name: 'Create Conversation' }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.evaluate(async () => { window.finishPost(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.deepEqual(await page.evaluate(() => window.opened), []);
}));

for (const responseOrder of ['older-first', 'newer-first']) test(`the latest read-only Notes refresh owns its catalog: ${responseOrder}`, { timeout: 30000 }, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.evaluate(() => { window.delayBrowse = true; window.notes[0].text = 'Older version'; window.notes[0].revision = 'r2'; window.notes[1].path = 'old-only.md'; });
  await page.getByRole('button', { name: 'Refresh Notes', exact: true }).click();
  await page.waitForFunction(() => window.finishBrowse);
  await page.evaluate(() => { window.delayBrowse = true; window.notes[0].text = 'Newest version'; window.notes[0].revision = 'r3'; window.notes[1].path = 'other.md'; });
  await page.getByRole('button', { name: 'Refresh Notes', exact: true }).click();
  await page.waitForFunction(() => window.finishBrowses.length === 2);
  const first = responseOrder === 'older-first' ? 0 : 1;
  await page.evaluate(async index => { window.finishBrowses[index](); await new Promise(resolve => setTimeout(resolve, 0)); }, first);
  assert.equal(await page.getByRole('button', { name: 'Read old-only.md', exact: true }).count(), 0);
  if (first === 0) assert.equal(await page.getByRole('button', { name: 'Read brief.md', exact: true }).count(), 0);
  await page.evaluate(async index => { window.finishBrowses[index](); await new Promise(resolve => setTimeout(resolve, 0)); }, 1 - first);
  assert.equal(await page.getByRole('button', { name: 'Read old-only.md', exact: true }).count(), 0);
  // Refresh clears selection. A new explicit read must use the newest catalog
  // revision, not the old catalog's reference or an editing-only reload control.
  await page.getByRole('button', { name: 'Read brief.md', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent === 'Newest version');
  assert.equal(await page.getByRole('region', { name: 'Note content' }).innerText(), 'Newest version');
}));

test('losing write access cancels an in-flight Note write and retains an unknown outcome', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Interrupted draft');
  await page.evaluate(() => { window.mode = 'delay'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(() => window.setConnection({ canWrite: false }));
  await page.waitForFunction(() => document.querySelector('[data-note-state]')?.textContent.includes('outcome unknown'));
  assert.equal(await page.getByRole('textbox', { name: 'Note draft' }).inputValue(), 'Interrupted draft');
}));

test('a late save response cannot acknowledge a revoked view even when transport ignores abort', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Interrupted draft');
  await page.evaluate(() => { window.mode = 'delay'; window.ignoreAbort = true; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(async () => { window.setConnection({ canWrite: false }); window.finishPost(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.match(await page.locator('[data-note-state]').textContent(), /r1.*outcome unknown/);
}));

test('a replacement activation never receives an old save acknowledgement or its draft', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Old activation private draft');
  await page.evaluate(() => { window.mode = 'delay'; window.ignoreAbort = true; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(() => window.replaceActivation());
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  assert.equal(await page.getByRole('textbox', { name: 'Note draft' }).inputValue(), 'Authoritative brief');
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Replacement activation draft');
  await page.evaluate(async () => { window.finishPost(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(await page.getByRole('textbox', { name: 'Note draft' }).inputValue(), 'Replacement activation draft');
  assert.match(await page.locator('[data-note-state]').textContent(), /^r1 · unsaved draft$/);
}));

test('a superseded reconcile response cannot overwrite the current operation result', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Submitted');
  await page.evaluate(() => { window.mode = 'unknown'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]').textContent.includes('outcome unknown'));
  await page.evaluate(() => { window.mode = 'delay'; window.ignoreAbort = true; window.notes[0].revision = 'r2'; window.notes[0].text = 'Submitted'; });
  await page.getByRole('button', { name: 'Check save outcome' }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(() => { window.oldFinish = window.finishPost; window.navigate('topics'); window.navigate('topic'); });
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.evaluate(() => { window.mode = 'success'; });
  await page.getByRole('button', { name: 'Check save outcome' }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]').textContent === 'r2 · saved');
  await page.evaluate(async () => { window.notes[0].revision = 'r99'; window.oldFinish(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(await page.locator('[data-note-state]').textContent(), 'r2 · saved');
  assert.equal(await page.evaluate(() => window.posts.filter((post) => post.body.action === 'notes.edit').length), 1);
}));

test('a multi-megabyte UTF-8 Note uses the bounded HTTP body and remains editable', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('é'.repeat(1024 * 1024));
  await page.getByRole('button', { name: 'Save Note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-note-state]')?.textContent === 'r2 · saved');
  assert.equal(await page.evaluate(() => atob(window.posts[0].body.contentBase64).length), 2 * 1024 * 1024);
  assert.equal(await page.getByRole('textbox', { name: 'Note draft' }).inputValue().then((text) => text.length), 1024 * 1024);
}));

test('creation disposal retains an unknown operation and does not create a duplicate on remount', { timeout: 30000 }, () => fixture(async (page) => {
  await page.evaluate(() => { window.mode = 'delay'; });
  await openTopicDetails(page);
  await page.getByRole('textbox', { name: 'Conversation label' }).fill('Interrupted Conversation');
  await page.getByRole('button', { name: 'Create Conversation' }).click();
  await page.waitForFunction(() => window.finishPost);
  await page.evaluate(() => { window.navigate('topics'); window.navigate('topic'); });
  await openTopicDetails(page);
  await page.getByText(/Conversation creation outcome is unknown/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Create Conversation' }).isDisabled(), true);
  assert.equal(await page.getByRole('textbox', { name: 'Conversation label' }).inputValue(), 'Interrupted Conversation');
  assert.equal(await page.evaluate(() => window.posts.filter(post => post.body.action === 'conversations.create').length), 1);
  assert.equal(await page.evaluate(() => window.requests.filter(request => request.method.endsWith('sessions.create')).length), 1);
}));

test('keyboard save returns focus to Save Note after a refused write', noteAuthoring, () => fixture(async (page) => {
  await page.getByRole('button', { name: 'Read brief.md' }).click();
  await page.getByRole('textbox', { name: 'Note draft' }).fill('Keyboard draft');
  await page.evaluate(() => { window.mode = 'conflict'; });
  await page.getByRole('button', { name: 'Save Note', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-note-state]')?.textContent.includes('conflict'));
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Save Note');
}));
