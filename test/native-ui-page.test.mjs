import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { distRoot, readBuiltReceipt } from '../src/build.mjs';

for (const scenario of ['native Chat handoff', 'initial connection', 'reconnection', 'hidden retained view', 'Topic Notes', 'Exact Note citation', 'Topic overview', 'Topic Search', 'Note pagination', 'Note selection during pagination', 'Note snapshot mismatch', 'Note tree filter', 'Note selection superseded', 'Original attachments', 'Evidence deep link', 'Changed evidence deep link', 'Note evidence deep link', 'Changed Note evidence deep link', 'Topic Conversations', 'Main controls', 'Archived primary with linked chats and histories', 'Topic histories', 'Read-only Archive overview', 'Topic overview without a primary', 'Malformed Topic Conversations', 'Note cancels Chat', 'Old Chat error', 'Missing panel promotion', 'Unbound panel', 'General panel Session switches', 'Late panel context', 'Late panel Note', 'Replaced panel Session', 'Replaced panel document', 'Group setup']) test(`native Topics: ${scenario}`, { timeout: 30000 }, async () => {
  const packaged = process.env.COMMAND_CENTER_PACKAGED_TOPIC_UI === '1';
  const files = packaged ? new Set((await readBuiltReceipt()).files.map(file => file.path)) : null;
  const server = createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html lang="en"><title>Fictional native host</title><style>#mount{height:700px;width:900px}</style><main id="mount"></main></html>'); return; }
    // Serve the actual native module directory, including newly added siblings.
    // Keep the fixture boundary to one plain module filename; no traversal.
    const vendor = { '/vendor/markdown-it.mjs': '../node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', '/vendor/purify.es.mjs': '../node_modules/dompurify/dist/purify.es.mjs' }[req.url];
    if (!vendor && !/^\/[a-z-]+\.mjs$/u.test(req.url)) { res.writeHead(404); res.end(); return; }
    try {
      res.setHeader('content-type', 'text/javascript');
      const sealedPath = `native-ui${req.url}`;
      if (files && !files.has(sealedPath)) { res.writeHead(404).end(); return; }
      const source = await readFile(files ? path.join(distRoot, sealedPath) : new URL(vendor ?? `../src/native-ui${req.url}`, import.meta.url));
      res.end(source);
    }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage();
    page.setDefaultTimeout(4500);
    if (scenario === 'Archived primary with linked chats and histories') page.setDefaultTimeout(5000);
    let downloadCount = 0;
    page.on('download', () => { downloadCount++; });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    if (['Evidence deep link', 'Note evidence deep link'].includes(scenario)) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addStyleTag({ content: '#mount { width: 100%; }' });
    }
    await page.evaluate(async (scenario) => {
      const plugin = (await import('/entry.mjs')).default;
      const lifetime = new AbortController();
      window.opened = [];
      window.promoted = 0;
      window.methods = [];
      window.noteBrowseInputs = [];
      window.groupCommands = [];
      window.sessionReplaced = false;
      let citationRevision = 'note-v1';
      const weekAway = scenario === 'Topic overview';
      let venueAvailable = true;
      let attentionState = 'active';
      const citationPath = 'Invoices/Résumé draft.md';
      const switchPanel = scenario === 'General panel Session switches';
      if (scenario === 'Exact Note citation' || switchPanel) Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) {
        if (window.clipboardDenied) throw new Error('Fictional clipboard refusal');
        window.copiedCitation = text;
      } } });
      const registrations = new Map();
      const subscribers = new Set();
      let delayedNavigation;
      let view;
      let context;
      const host = {
        apiVersion: 1, pluginId: 'command-center', signal: lifetime.signal,
        connection: { connected: scenario !== 'initial connection', canRead: true, canWrite: true },
        redact: (text) => text,
        subscribe: (listener) => { subscribers.add(listener); return () => subscribers.delete(listener); },
        // Match the public Control UI SDK exactly: native Chat receives only
        // the resolver-authorized Session key and agent id through openChat.
        sessions: { open: value => window.opened.push(value), ...(weekAway ? { selectedKey: 'agent:fictional:venue', rows: [{ key: 'agent:fictional:venue', sessionId: 'venue-session', updatedAt: Date.parse('2026-11-20T12:00:00Z') }] } : {}), normalizeKey: (key) => key, refresh: async () => {} },
        navigation: { pageHref: (target, options) => {
          if (options?.preserveSearch !== false) throw new Error('Citation must exclude ambient search');
          const params = Object.entries(target.params).map(([key, value]) => ['p.' + key, value]);
          return '/life/plugins/command-center/' + target.id + '?' + new URLSearchParams(params) + (window.citationFragment ? '#fictional-fragment' : '');
        }, openPage: (target) => {
          view.dispose();
          context = { ...context, props: target.params };
          view = registrations.get(`page:${target.id}`).mount(document.querySelector('#mount'), context);
        } },
        request: async (method, params) => {
          window.methods.push(method);
          if (switchPanel) {
            const { sessionKey, topicId = sessionKey?.split(':').at(-1) } = params;
            if (method.endsWith('sessions.topic-context')) return topicId === 'main'
              ? { schemaVersion: 1, status: 'unbound', sessionKey }
              : { schemaVersion: 1, status: 'bound', sessionKey, sessionId: `session-${topicId}`, topicId, referenceId: `chat-${topicId}` };
            if (method.endsWith('topics.get')) return { result: { topic: { topicId, name: topicId, paraCategory: 'project', revision: 1, usable: true, lifecycle: 'active' } } };
            const note = { path: 'brief.md', revision: `revision-${topicId}`, sourceReference: { topicId, referenceId: `note-${topicId}` } };
            if (method.endsWith('notes.browse')) return { result: { notes: [note], total: 1, offset: 0, nextOffset: null, hasMore: false, cursor: `cursor-${topicId}` } };
            if (method.endsWith('notes.read')) {
              const text = `Pickup at ${topicId}`;
              return { result: { ...note, contentEncoding: 'identity', contentBase64: btoa(text), byteOffset: 0, nextOffset: text.length, totalBytes: text.length, complete: true } };
            }
          }
          if (scenario === 'Main controls') {
            if (method.endsWith('sessions.browse')) {
              if (!params.includeClosed) throw new Error('The Topic must request its full conversation list.');
              return { result: { topicId: params.topicId, conversations: [
                { referenceId: 'fictional-secondary', sessionId: 'two', displayName: 'Reading club', isPrimary: !!window.promoted, status: 'open', lastActivity: 1767225600000, messageCount: 7 },
                { referenceId: 'fictional-original', sessionId: 'one', displayName: 'Reading club', isPrimary: !window.promoted, status: 'open', lastActivity: 1767139200000, messageCount: 0 },
                { referenceId: 'fictional-closed', sessionId: 'three', displayName: 'Past events', isPrimary: false, status: window.restored ? 'open' : 'closed' }
              ] } };
            }
            if (method.endsWith('sessions.reopen')) { window.restored = params; return { result: { status: 'applied' } }; }
            if (method.endsWith('topics.replace-primary-session')) { window.promoted = params; return { result: { value: { revision: 2 } } }; }
          }
          if (method.endsWith('sessions.group-preview')) return { schemaVersion: 1, topicId: 'fictional-topic', name: 'Fictional project', revision: 1, members: [
            { referenceId: 'fixture-ref', sessionId: 'fixture-session', lifecycleRevision: 'fixture-revision', eligible: true },
            { referenceId: 'already-grouped-ref', eligible: false, grouped: true }
          ] };
          if (method.endsWith('sessions.group')) {
            window.groupCommands.push(params);
            return { status: 'applied', logicalOperationId: params.logicalOperationId, value: { topicId: params.topicId, referenceId: params.referenceId, sessionId: params.expectedSessionId, name: params.name } };
          }
          if (method.endsWith('sessions.topic-context')) {
            if (window.sessionReplaced) throw new Error('The native Session was replaced.');
            if (scenario === 'Late panel context' && params.sessionKey === 'agent:fictional:chat') {
              const delayed = Promise.withResolvers(); window.resolveContext = delayed.resolve; await delayed.promise;
            }
            if (scenario === 'Unbound panel' || params.sessionKey === 'agent:fictional:unbound') return { schemaVersion: 1, status: 'unbound', sessionKey: params.sessionKey };
            return { schemaVersion: 1, status: 'bound', sessionKey: params.sessionKey, sessionId: 'fictional-session', topicId: 'fictional-topic', referenceId: 'fictional-reference' };
          }
          if (method.endsWith('sources.status')) return { result: { schemaVersion: 1, mode: 'ready', unavailableCapabilities: [] } };
          if (method.endsWith('analysis.run')) {
            if (params.topicId !== 'fictional-topic' || !params.logicalOperationId || Object.keys(params.input).length) throw new Error('Invalid scope');
            window.analysisRuns = (window.analysisRuns ?? 0) + 1;
            return { result: { status: 'applied', value: { analysisId: 'fixture-run' } } };
          }
          if (method.endsWith('analysis.read')) return { result: window.analysisRuns
            ? { status: 'applied', analysisId: 'fixture-run', evaluatedCount: 1, proposalCount: 1, reason: 'Check the category.',
                proposals: [{ operation: 'recategorize', paraCategory: 'area', reason: 'The name requests an Area.', evidence: ['Explicit category prefix'] }] }
            : { status: 'ready', evaluatedCount: 0, proposalCount: 0, reason: 'No current analysis.', proposals: [] } };
          if (method.endsWith('search.query')) return { result: { topicId: params.topicId, notes: { results: [{ heading: 'Shared heading', path: 'brief.md', snippet: 'Fictional search match', navigation: { kind: 'note', topicId: 'fictional-topic', referenceId: 'fictional-note', path: 'brief.md', observedRevision: 'r1' } }] }, conversations: { results: [{ conversationName: 'Main', date: '2026-08-27', snippet: 'Fictional conversation match', provenance: { role: 'primary', status: 'open', importedPrimaryHistory: false }, navigation: { kind: 'conversation', topicId: 'fictional-topic', referenceId: 'primary-reference', sessionKey: 'agent:fictional:chat', sessionId: 'fictional-session' } }] } } };
          if (method.endsWith('attention.list') && weekAway) {
            if (params.topicId !== 'fictional-topic' || attentionState === 'unavailable') throw new Error('Fictional owner unavailable.');
            return { result: { schemaVersion: 1, episodes: attentionState === 'active' ? [{
              topicId: params.topicId, episodeId: 'venue-quote', sourceReferenceId: 'quote-reference', sourceRevision: 'quote-v1',
              state: 'Active', severity: 'High', revision: 1, diagnosis: { reason: 'Review the venue quote' },
              actions: [{ actionId: 'fixture.review', label: 'Review quote', kind: 'navigation' }]
            }] : [], inProgress: [] } };
          }
          if (method.endsWith('topics.get')) return { result: { topic: { topicId: 'fictional-topic', name: 'Fictional project', paraCategory: 'project', revision: window.promoted ? 2 : 1, usable: scenario !== 'Read-only Archive overview', lifecycle: 'active', paraCategory: scenario === 'Read-only Archive overview' ? 'archive' : 'project' } } };
          if (scenario === 'Archived primary with linked chats and histories') {
            const histories = ['TV Shows', 'Movies'].map((name, index) => ({
              historyId: ['a', 'b'][index].repeat(64), topicId: 'fictional-topic',
              title: `${name} history`, totalMessages: 1, readOnly: true
            }));
            if (method.endsWith('histories.list')) return { result: { histories } };
            if (method.endsWith('histories.read')) {
              const history = histories.find((entry) => entry.historyId === params.historyId);
              if (!history) throw new Error('Unexpected history target');
              return { result: { ...history, offset: 0, nextOffset: null, hasMore: false, messages: [
                { messageId: history.historyId, author: 'Fictional author', bot: false, timestamp: '2026-01-01T00:00:00Z', text: `Original ${history.title} message`, detailsJson: '{}', attachments: [] }
              ] } };
            }
          }
          if (method.endsWith('histories.list')) return { result: { histories: ['Topic histories', 'Read-only Archive overview', 'Topic overview without a primary'].includes(scenario) ? [{ historyId: 'a'.repeat(64), topicId: 'fictional-topic', title: 'Fictional preserved history', totalMessages: 2, readOnly: true }] : [] } };
          if (method.endsWith('histories.read')) return { result: { historyId: 'a'.repeat(64), title: 'Fictional preserved history', readOnly: true, totalMessages: 2, offset: 0, nextOffset: null, hasMore: false, messages: [
            { messageId: 'event-1', author: 'Fictional author', bot: false, timestamp: '2026-01-01T00:00:00Z', text: 'Preserved message 1', detailsJson: '{}', attachments: [] },
            { messageId: 'event-2', author: 'Fictional author', bot: false, timestamp: '2026-01-01T00:00:00Z', text: 'Preserved message 2', detailsJson: '{}', attachments: [] }
          ] } };
          if (method.endsWith('notes.browse')) {
            window.noteBrowseInputs.push(params);
            if (scenario === 'Note selection during pagination') {
              const next = params.offset === 50;
              if (next) { const delayed = Promise.withResolvers(); window.resolveRemainingNotes = delayed.resolve; await delayed.promise; }
              return { result: { notes: (next ? ['zz-last.md'] : Array.from({ length: 50 }, (_, index) => `note-${index}.md`)).map((path) => ({ path, revision: 'r1', sourceReference: { topicId: 'fictional-topic', referenceId: `fictional:${path}` } })), total: 51, offset: next ? 50 : 0, nextOffset: next ? null : 50, hasMore: !next, cursor: 'fictional-cursor' } };
            }
            if (scenario === 'Note pagination') {
              const next = params.offset === 50;
              if (next && params.cursor !== 'fictional-cursor') throw new Error('Pagination lost the authoritative snapshot.');
              return { result: { notes: (next ? ['zz-last.md'] : Array.from({ length: 50 }, (_, index) => `note-${index}.md`)).map((path) => ({ path, revision: 'r1', sourceReference: { topicId: 'fictional-topic', referenceId: `fictional:${path}` } })), total: 51, offset: next ? 50 : 0, nextOffset: next ? null : 50, hasMore: !next, cursor: 'fictional-cursor' } };
            }
            if (scenario === 'Note snapshot mismatch') {
              const next = params.offset === 50;
              return { result: { notes: (next ? ['last.md'] : Array.from({ length: 50 }, (_, index) => `note-${index}.md`)).map((path) => ({ path, revision: 'r1', sourceReference: { topicId: 'fictional-topic', referenceId: `fictional:${path}` } })), total: 51, offset: next ? 50 : 0, nextOffset: next ? null : 50, hasMore: !next, cursor: next ? 'changed-cursor' : 'fictional-cursor' } };
            }
            if (scenario === 'Exact Note citation') return { result: { notes: [{ path: citationPath, revision: citationRevision, sourceReference: { topicId: 'fictional-topic', referenceId: 'fictional-note' } }], total: 1, offset: 0, nextOffset: null, hasMore: false, cursor: 'fictional-citation-cursor' } };
            if (scenario === 'Note tree filter') return { result: { notes: ['root.md', 'planning/brief.md', 'planning/invoice.md'].map((path) => ({ path, revision: 'r1', sourceReference: { topicId: 'fictional-topic', referenceId: `fictional:${path}` } })), total: 3, offset: 0, nextOffset: null, hasMore: false, cursor: 'fictional-cursor' } };
            if (scenario === 'Note selection superseded') return { result: { notes: ['first.md', 'nested/second.md'].map((path) => ({ path, revision: 'r1', sourceReference: { topicId: 'fictional-topic', referenceId: `fictional:${path}` } })), total: 2, offset: 0, nextOffset: null, hasMore: false, cursor: 'fictional-cursor' } };
            if (['Note evidence deep link', 'Changed Note evidence deep link'].includes(scenario)) return { result: { notes: [{ path: 'Inbox/reference.md', revision: scenario === 'Changed Note evidence deep link' ? 'note-v2' : 'note-v1', sourceKind: 'note', sourceReference: { topicId: 'fictional-topic', referenceId: 'fictional-note-evidence', sourceKind: 'note' } }], total: 1, offset: 0, nextOffset: null, hasMore: false, cursor: 'fictional-note-cursor' } };
            if (['Original attachments', 'Replaced panel document', 'Evidence deep link', 'Changed evidence deep link'].includes(scenario)) return { result: { notes: [{ path: 'Documents/ATO/return.pdf', revision: scenario === 'Changed evidence deep link' ? 'sha256:current-version' : 'sha256:8c39a3fe40d6c8d46260914e943df7d2a921ab4c92b6f48803c867fb854bf1b2', sourceKind: 'document', sourceReference: { topicId: 'fictional-topic', referenceId: 'fictional-document', sourceKind: 'document' } }], total: 1, offset: 0, nextOffset: null, hasMore: false, cursor: 'fictional-cursor' } };
            return { result: { notes: [{ path: 'brief.md', revision: 'r1', ...(weekAway ? { modifiedAt: '2026-11-21T12:00:00.000Z' } : {}), sourceReference: { topicId: 'fictional-topic', referenceId: 'fictional-note' } }], total: 1, offset: 0, nextOffset: null, hasMore: false, cursor: 'fictional-cursor' } };
          }
          if (method.endsWith('notes.read')) {
            if (['Original attachments', 'Replaced panel document', 'Evidence deep link'].includes(scenario)) {
              if (scenario === 'Replaced panel document') { const delayed = Promise.withResolvers(); window.resolveDocumentRead = delayed.resolve; await delayed.promise; }
              const bytes = 'fictional original bytes';
              return { result: { path: 'Documents/ATO/return.pdf', revision: 'sha256:8c39a3fe40d6c8d46260914e943df7d2a921ab4c92b6f48803c867fb854bf1b2', sourceReference: { topicId: 'fictional-topic', referenceId: 'fictional-document' }, contentEncoding: 'identity', contentBase64: btoa(bytes), byteOffset: 0, nextOffset: bytes.length, totalBytes: bytes.length, complete: true } };
            }
            if (['Late panel Note', 'Replaced panel Session'].includes(scenario)) { const delayed = Promise.withResolvers(); window.resolveNote = delayed.resolve; await delayed.promise; }
            if (scenario === 'Note selection superseded' && params.path === 'first.md') { const delayed = Promise.withResolvers(); window.resolveFirstNote = delayed.resolve; await delayed.promise; }
            const path = scenario === 'Exact Note citation' ? citationPath : ['Note tree filter', 'Note selection superseded', 'Note selection during pagination', 'Note evidence deep link', 'Changed Note evidence deep link'].includes(scenario) ? params.path : 'brief.md';
            const referenceId = ['Note evidence deep link', 'Changed Note evidence deep link'].includes(scenario) ? 'fictional-note-evidence' : ['Note tree filter', 'Note selection superseded', 'Note selection during pagination'].includes(scenario) ? `fictional:${path}` : 'fictional-note';
            const revision = scenario === 'Exact Note citation' ? citationRevision : scenario === 'Changed Note evidence deep link' ? 'note-v2' : scenario === 'Note evidence deep link' ? 'note-v1' : 'r1';
            const text = scenario === 'Exact Note citation' ? 'Fictional private Note body' : path === 'brief.md' ? '<img src=x onerror=alert(1)>Fictional Note' : `Fictional Note ${path}`;
            return { result: { path, revision, sourceReference: { topicId: 'fictional-topic', referenceId }, contentEncoding: 'identity', contentBase64: btoa(text), byteOffset: 0, nextOffset: text.length, totalBytes: text.length, complete: true } };
          }
          if (method.endsWith('topics.list')) return { result: { activeGroups: { project: [{ topicId: 'fictional-topic', name: 'Fictional project', usable: true }], area: [], resource: [] } } };
          if (method.endsWith('sessions.browse')) {
            if (scenario === 'Topic overview without a primary') return { result: { topicId: 'fictional-topic', conversations: [] } };
            if (scenario === 'Archived primary with linked chats and histories') return { result: { topicId: 'fictional-topic', conversations: [
              { referenceId: 'primary-reference', sessionId: 'primary-session', displayName: 'Main', isPrimary: true, status: 'open', availability: 'native-archived' },
              { referenceId: 'tv-shows', sessionId: 'tv-session', displayName: 'TV Shows', isPrimary: false, status: 'open' },
              { referenceId: 'movies', sessionId: 'movies-session', displayName: 'Movies', isPrimary: false, status: 'open' }
            ] } };
            if (weekAway) return { result: { topicId: 'fictional-topic', conversations: [
              { referenceId: 'primary-reference', sessionId: 'primary-session', displayName: 'Main', isPrimary: true, status: 'open', updatedAt: '2026-11-19T12:00:00.000Z' },
              ...(venueAvailable ? [{ referenceId: 'venue-reference', sessionId: 'venue-session', displayName: 'Venue Conversation', isPrimary: false, status: 'open', updatedAt: '2026-11-20T12:00:00.000Z' }] : [])
            ] } };
            if (scenario === 'Topic Conversations') return { result: { topicId: 'fictional-topic', conversations: [
              { referenceId: 'linked-beta', sessionId: 'linked-beta-session', displayName: 'Beta linked Conversation', isPrimary: false, status: 'open' },
              { referenceId: 'primary-reference', sessionId: 'primary-session', displayName: 'Main', isPrimary: true, status: 'open' },
              { referenceId: 'linked-alpha', sessionId: 'linked-alpha-session', displayName: 'Alpha linked Conversation', isPrimary: false, status: 'open' }
            ] } };
            if (scenario === 'Malformed Topic Conversations') return { result: { topicId: 'fictional-topic', conversations: [{ referenceId: 'primary-reference', displayName: 'Main', isPrimary: true, status: 'open' }] } };
            return { result: { topicId: 'fictional-topic', conversations: [{ topicId: 'fictional-topic', referenceId: 'fictional-reference', sessionId: 'fictional-session', isPrimary: true, status: 'open' }] } };
          }
          if (method.endsWith('sessions.resolve-native')) {
            if (scenario === 'Archived primary with linked chats and histories') {
              if (!['tv-shows', 'movies'].includes(params.referenceId)) throw new Error('Unexpected native chat target');
              return { result: { sessionKey: `agent:fictional:${params.referenceId}` } };
            }
            if (weekAway) return { result: { sessionKey: params.referenceId === 'venue-reference' && params.expectedSessionId === 'venue-session' && venueAvailable ? 'agent:fictional:venue' : 'agent:fictional:primary' } };
            if (['hidden retained view', 'Note cancels Chat', 'Old Chat error'].includes(scenario)) {
              delayedNavigation = Promise.withResolvers();
              window.navigationAttempt = (window.navigationAttempt ?? 0) + 1;
              window.resolveNavigation = delayedNavigation.resolve;
              window.rejectNavigation = delayedNavigation.reject;
              await delayedNavigation.promise;
            }
            if (scenario === 'Topic Conversations') {
              const sessionId = params.referenceId === 'primary-reference' ? 'primary-session' : `${params.referenceId}-session`;
              return { result: { sessionKey: `agent:fictional:${params.referenceId}` } };
            }
            return { result: { sessionKey: 'agent:fictional:chat' } };
          }
          throw new Error('Unexpected method');
        },
        ui: {
          registerReplacement: (value) => { registrations.set(`replacement:${value.id}`, value); return () => registrations.delete(`replacement:${value.id}`); },
          selectReplacement: () => {},
          registerPanel: (value) => { registrations.set(`panel:${value.id}`, value); return () => registrations.delete(`panel:${value.id}`); },
          registerPage: (value) => { registrations.set(`page:${value.id}`, value); return () => registrations.delete(`page:${value.id}`); },
          registerNavigation: (value) => { registrations.set(`navigation:${value.id}`, value); return () => registrations.delete(`navigation:${value.id}`); }
        }
      };
      window.deactivate = plugin.activate(host);
      window.registrationCount = () => registrations.size;
      window.registrationKeys = () => [...registrations.keys()].sort();
      const panel = scenario.includes('panel');
      const evidence = ['Evidence deep link', 'Changed evidence deep link', 'Note evidence deep link', 'Changed Note evidence deep link'].includes(scenario);
      context = { host, signal: lifetime.signal, props: panel ? { sessionKey: 'agent:fictional:chat', agentId: 'fictional' } : ['Note evidence deep link', 'Changed Note evidence deep link'].includes(scenario) ? { topicId: 'fictional-topic', sourceReferenceId: 'fictional-note-evidence', sourcePath: 'Inbox/reference.md', evidenceSourceVersion: 'note-v1' } : evidence ? { topicId: 'fictional-topic', sourceReferenceId: 'fictional-document', sourcePath: 'Documents/ATO/return.pdf', evidenceSourceVersion: 'sha256:8c39a3fe40d6c8d46260914e943df7d2a921ab4c92b6f48803c867fb854bf1b2' } : {}, presented: true,
        ...(scenario === 'Missing panel promotion' ? {} : { panel: { showInMain: () => window.promoted++ } }) };
      if (switchPanel) {
        window.selectSession = id => {
          context = { ...context, props: { sessionKey: `agent:main:${id}`, agentId: 'main' } };
          view?.update(context);
        };
        window.selectSession('main');
      }
      view = registrations.get(panel ? 'replacement:topic-files' : evidence ? 'page:topic' : 'page:topics').mount(document.querySelector('#mount'), context);
      window.overviewFixture = (state, venue) => { attentionState = state; venueAvailable = venue; };
      window.changeCitationRevision = () => { citationRevision = 'note-v2'; };
      window.followCitation = (href) => host.navigation.openPage({ id: 'topic', params: Object.fromEntries([...new URL(href).searchParams].map(([key, value]) => [key.slice(2), value])) });
      window.selectUnbound = () => { context = { ...context, props: { sessionKey: 'agent:fictional:unbound', agentId: 'fictional' } }; view.update(context); };
      window.setPresented = (presented) => view.update?.({ ...context, presented });
      window.setConnected = (connected) => { host.connection = { ...host.connection, connected }; for (const listener of subscribers) listener(); };
      window.focusNative = () => view.focus?.();
      window.returnToFixtureTopic = () => host.navigation.openPage({ id: 'topic', params: { topicId: 'fictional-topic' } });
      window.disposeNative = () => { lifetime.abort(); view.dispose(); window.deactivate(); };
    }, scenario);
    if (scenario === 'Topic overview') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      const overview = page.getByRole('region', { name: 'Topic overview' });
      const chat = overview.getByRole('button', { name: 'Continue Chat' });
      await overview.getByText('Review the venue quote', { exact: true }).waitFor();
      await chat.press('Enter');
      await page.waitForFunction(() => window.opened[0]?.sessionKey === 'agent:fictional:venue');
      assert.match(await overview.innerText(), /Project · Last active/);
      const recentNote = overview.getByRole('button', { name: 'brief.md', exact: true });
      await recentNote.press('Enter');
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note' }).waitFor();
      await page.getByRole('button', { name: 'Back to Topic overview' }).press('Enter');
      assert.equal(await recentNote.evaluate(node => node.getRootNode().activeElement === node), true);
      await overview.getByRole('button', { name: 'Review action' }).press('Enter');
      await page.locator('[data-episode-id="venue-quote"]').waitFor();
      await page.evaluate(() => window.overviewFixture('quiet', false));
      await page.getByRole('button', { name: 'Back to Topic overview' }).press('Enter');
      await overview.getByText('Nothing needs you right now.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', { name: 'Fictional project' }).evaluate(node => node.getRootNode().activeElement === node), true);
      await chat.press('Enter');
      await page.waitForFunction(() => window.opened[1]?.sessionKey === 'agent:fictional:primary');
      await page.evaluate(() => { document.querySelector('#mount').style.width = '310px'; window.overviewFixture('unavailable', false); });
      await page.getByRole('button', { name: 'Refresh Notes' }).click();
      await overview.getByText('Attention is unavailable.', { exact: true }).waitFor();
      assert.equal(await overview.evaluate(node => node.scrollWidth <= node.clientWidth), true);
      assert.equal(await page.evaluate(() => window.methods.some(method => method.endsWith('attention.act'))), false);
      return;
    }
    if (scenario === 'Exact Note citation') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.locator('summary').filter({ hasText: 'Invoices' }).click();
      await page.getByRole('button', { name: 'Read Invoices/Résumé draft.md' }).click();
      const copy = page.getByRole('button', { name: 'Copy citation' });
      await copy.focus();
      await copy.press('Enter');
      await page.getByText('Note citation copied.').waitFor();
      assert.equal(await copy.evaluate(button => button.getRootNode().activeElement === button), true);
      const [title, href] = (await page.evaluate(() => window.copiedCitation)).split('\n');
      assert.equal(title, 'Résumé draft.md');
      assert.equal(new URL(href).pathname, '/life/plugins/command-center/topic');
      assert.deepEqual(Object.fromEntries(new URL(href).searchParams), {
        'p.topicId': 'fictional-topic', 'p.sourceReferenceId': 'fictional-note', 'p.sourcePath': 'Invoices/Résumé draft.md', 'p.evidenceSourceVersion': 'note-v1'
      });
      assert.equal(href.includes('private'), false);
      await page.evaluate(() => { window.citationFragment = true; });
      await copy.press('Enter');
      await page.getByText('The Note citation could not be copied.').waitFor();
      assert.equal(await page.evaluate(() => window.copiedCitation), title + '\n' + href);
      await page.evaluate(() => { window.citationFragment = false; });
      await copy.press('Enter');
      await page.getByText('Note citation copied.').waitFor();
      await page.evaluate(() => { window.clipboardDenied = true; });
      await copy.press('Enter');
      await page.getByText('The Note citation could not be copied.').waitFor();
      await page.evaluate(href => window.followCitation(href), href);
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional private Note body' }).waitFor({ timeout: 4000 });
      await page.evaluate(href => { window.changeCitationRevision(); window.followCitation(href); }, href);
      await page.getByText('It was not opened as the earlier evidence.', { exact: false }).waitFor();
      assert.equal(await copy.count(), 0);
      return;
    }
    if (scenario === 'Group setup') {
      const organize = page.getByRole('button', { name: 'Organize Conversations in native group' });
      assert.equal(await organize.isVisible(), false);
      await page.locator('summary').filter({ hasText: 'More' }).press('Enter');
      await page.getByRole('button', { name: 'Organize Conversations in native group' }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.groupCommands), []);
      await page.getByRole('button', { name: 'Organize Conversations in native group' }).click();
      await page.getByText('1 Conversations organized. 1 already grouped and preserved. 0 blocked and left unchanged.', { exact: false }).waitFor();
      const commands = await page.evaluate(() => window.groupCommands);
      assert.equal(commands.length, 1);
      assert.equal(commands[0].referenceId, 'fixture-ref');
      assert.equal(commands[0].expectedLifecycleRevision, 'fixture-revision');
      assert.equal(commands[0].expectedTopicRevision, 1);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Evidence deep link') {
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'invalid file signature' }).waitFor({ timeout: 5_000 });
      assert.equal(await page.evaluate(() => window.methods.filter(method => method.endsWith('notes.read')).length), 1);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Changed evidence deep link') {
      await page.getByText('The evidence used source version', { exact: false }).waitFor();
      await page.getByText('It was not opened as the earlier evidence.', { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => window.methods.some(method => method.endsWith('notes.read'))), false);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Note evidence deep link') {
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note' }).waitFor();
      assert.equal(await page.evaluate(() => window.methods.filter(method => method.endsWith('notes.read')).length), 1);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Changed Note evidence deep link') {
      await page.getByText('The evidence used source version note-v1; the current original is note-v2.', { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => window.methods.some(method => method.endsWith('notes.read'))), false);
      await page.getByRole('button', { name: 'Open current Note', exact: true }).click();
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note Inbox/reference.md' }).waitFor();
      await page.getByText('Opened the current Note at note-v2. The earlier evidence used note-v1; this is a later revision.', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => window.methods.filter(method => method.endsWith('notes.read')).length), 1);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'General panel Session switches') {
      const select = key => page.evaluate(key => window.selectSession(key), key);
      const copy = page.getByRole('button', { name: 'Copy citation' });
      const filter = page.getByLabel('Filter filenames');
      const general = async () => {
        await page.getByText('No Topic assigned.', { exact: false }).waitFor();
        assert.equal(await copy.count(), 0);
        assert.equal(await filter.count(), 0);
        assert.equal(await page.getByRole('region', { name: 'Note content' }).count(), 0);
      };
      await general();
      for (const topicId of ['alpha', 'beta']) {
        await select(topicId);
        const read = page.getByRole('button', { name: 'Read brief.md' });
        await read.waitFor();
        assert.equal(await filter.inputValue(), '');
        assert.equal(await copy.count(), 0);
        const reader = page.getByRole('region', { name: 'Note content' });
        assert.equal(await reader.getByText(/Pickup at/).count(), 0);
        await filter.fill('brief');
        await read.click();
        await reader.getByText(`Pickup at ${topicId}`, { exact: true }).waitFor();
        await copy.click();
        const [, href] = (await page.evaluate(() => window.copiedCitation)).split('\n');
        assert.deepEqual(Object.fromEntries(new URL(href).searchParams), {
          'p.topicId': topicId, 'p.sourceReferenceId': `note-${topicId}`, 'p.sourcePath': 'brief.md', 'p.evidenceSourceVersion': `revision-${topicId}`
        });
      }
      await select('main');
      await general();
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario.includes('panel')) {
      if (scenario === 'Replaced panel document') {
        await page.locator('summary').filter({ hasText: 'Documents' }).click();
        await page.locator('summary').filter({ hasText: 'ATO' }).click();
        const attachment = page.getByRole('button', { name: 'View attachment information for Documents/ATO/return.pdf' });
        try { await attachment.waitFor({ timeout: 5_000 }); }
        catch (error) {
          const diagnostic = await page.evaluate(() => ({ text: document.body.innerText, methods: window.methods }));
          throw new Error(`Document panel did not expose its exact attachment: ${JSON.stringify(diagnostic)}`, { cause: error });
        }
        await attachment.click();
        const download = page.getByRole('button', { name: 'Download original attachment' });
        await download.waitFor({ timeout: 5_000 });
        await download.click();
        await page.waitForFunction(() => typeof window.resolveDocumentRead === 'function', undefined, { timeout: 5_000 });
        await page.evaluate(() => { window.sessionReplaced = true; window.resolveDocumentRead(); });
        await page.getByText('The native Session was replaced.', { exact: false }).waitFor();
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(downloadCount, 0);
        await page.evaluate(() => window.disposeNative());
        return;
      }
      if (scenario === 'Replaced panel Session') {
        await page.getByRole('button', { name: 'Read brief.md' }).click();
        await page.waitForFunction(() => window.resolveNote);
        await page.evaluate(() => { window.sessionReplaced = true; window.resolveNote(); });
        await page.getByText('The native Session was replaced.', { exact: false }).waitFor();
        assert.equal(await page.evaluate(() => window.promoted), 0);
        assert.doesNotMatch(await page.getByRole('region', { name: 'Note content' }).innerText(), /Fictional Note/);
        await page.evaluate(() => window.disposeNative());
        return;
      }
      if (scenario === 'Late panel context') {
        await page.waitForFunction(() => window.resolveContext);
        await page.evaluate(() => window.selectUnbound());
        await page.waitForFunction(() => document.body.textContent.includes('No Topic assigned'));
        await page.evaluate(async () => { window.resolveContext(); await new Promise(resolve => setTimeout(resolve, 0)); });
      } else if (scenario !== 'Unbound panel') {
        await page.getByRole('button', { name: 'Read brief.md' }).click({ timeout: 5_000 });
        if (scenario === 'Missing panel promotion') {
          await page.getByText('This OpenClaw host cannot show Topic Notes in the centre pane.', { exact: true }).waitFor();
          assert.equal(await page.evaluate(() => window.promoted), 0);
          assert.match(await page.getByRole('region', { name: 'Note content' }).innerText(), /Fictional Note/);
        } else if (scenario === 'Late panel Note') {
          await page.waitForFunction(() => window.resolveNote);
          await page.evaluate(() => window.selectUnbound());
          await page.waitForFunction(() => document.body.textContent.includes('No Topic assigned'));
          await page.evaluate(async () => { window.resolveNote(); await new Promise(resolve => setTimeout(resolve, 0)); });
        } else {
          await page.waitForFunction(() => window.promoted === 1, undefined, { timeout: 5_000 });
          assert.match(await page.getByRole('region', { name: 'Note content' }).innerText(), /Fictional Note/);
          assert.equal(await page.locator('img').count(), 0);
          await page.getByRole('button', { name: 'Source', exact: true }).click();
          assert.match(await page.getByRole('region', { name: 'Note source' }).innerText(), /<img src=x onerror=alert\(1\)>Fictional Note/);
          await page.getByRole('button', { name: 'Reading', exact: true }).click();
          await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note' }).waitFor();
          assert.match(await page.getByRole('region', { name: 'Note content' }).innerText(), /Fictional Note/);
          assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).count(), 0);
          await page.evaluate(() => window.focusNative());
          assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Refresh Notes');
        }
      }
      if (scenario !== 'Missing panel promotion') {
        await page.waitForFunction(() => document.body.textContent.includes('No Topic assigned'));
        assert.equal(await page.evaluate(() => window.promoted), 0);
        assert.equal(await page.getByRole('region', { name: 'Note content' }).count(), 0);
        if (scenario !== 'Late panel Note') assert.equal(await page.evaluate(() => window.methods.some(method => method.endsWith('notes.browse'))), false);
      }
      await page.evaluate(() => window.disposeNative());
      assert.equal(await page.evaluate(() => window.registrationCount()), 0);
      return;
    }
    if (scenario === 'Note cancels Chat' || scenario === 'Old Chat error') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.getByRole('button', { name: 'Continue Chat' }).click();
      await page.waitForFunction(() => window.resolveNavigation);
      if (scenario === 'Note cancels Chat') {
        await page.getByRole('button', { name: 'Read brief.md' }).click();
        await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent.includes('Fictional Note'));
      } else await page.evaluate(() => window.setConnected(false));
      const status = await page.getByRole('status').first().innerText();
      await page.evaluate(async (scenario) => {
        if (scenario === 'Note cancels Chat') window.resolveNavigation();
        else window.rejectNavigation(new Error('Old failed request'));
        await new Promise((resolve) => setTimeout(resolve, 0));
      }, scenario);
      assert.deepEqual(await page.evaluate(() => window.opened), []);
      assert.equal(await page.getByRole('status').first().innerText(), status);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Note pagination') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.getByRole('button', { name: 'Read note-0.md' }).waitFor();
      await page.getByText('Files 1–50 of 51.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Next files', exact: true }).click();
      await page.getByText('Files 51–51 of 51.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Read zz-last.md' }).waitFor({ timeout: 2000 });
      assert.equal(await page.locator('[data-topic-notes] .note-tree-item').count(), 1);
      assert.equal(await page.getByRole('button', { name: /Previous files|Next files/ }).count(), 2);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Note selection during pagination') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.getByRole('button', { name: 'Read note-0.md' }).click();
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note note-0.md' }).waitFor();
      assert.equal(await page.evaluate(() => window.methods.filter(method => method.endsWith('notes.read')).length), 1);
      await page.evaluate(() => window.resolveRemainingNotes());
      await page.getByText('Files 1–50 of 51.', { exact: true }).waitFor();
      await page.waitForTimeout(50);
      assert.equal(await page.evaluate(() => window.methods.filter(method => method.endsWith('notes.read')).length), 1,
        'completing the catalog must not reopen an already selected Note');
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Note snapshot mismatch') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.getByText('The Note catalogue is unavailable; refresh Notes.', { exact: true }).waitFor();
      assert.equal(await page.locator('[data-topic-notes] .note-tree-item').count(), 0, 'a changed snapshot is never made actionable');
      assert.equal(await page.getByRole('navigation', { name: 'Root file pages', exact: true }).count(), 0);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Note tree filter') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.getByText('planning', { exact: true }).waitFor();
      const filter = page.getByLabel('Filter filenames');
      await filter.fill('invoice');
      await page.getByText('1 matching Topic file.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Read planning/invoice.md' }).count(), 1);
      assert.equal(await page.getByRole('button', { name: 'Read planning/brief.md' }).count(), 0);
      await page.getByRole('button', { name: 'Read planning/invoice.md' }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note planning/invoice.md' }).waitFor();
      assert.equal(await page.locator('img').count(), 0);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Note selection superseded') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      // Nested folders intentionally start collapsed. Expand the real tree
      // disclosure before attempting the second selection so this scenario
      // exercises stale-read fencing rather than waiting on a hidden button.
      await page.locator('summary').filter({ hasText: 'nested' }).click();
      await page.getByRole('button', { name: 'Read first.md' }).click();
      await page.waitForFunction(() => Boolean(window.resolveFirstNote));
      await page.getByRole('button', { name: 'Read nested/second.md' }).click();
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note nested/second.md' }).waitFor();
      await page.evaluate(async () => { window.resolveFirstNote(); await new Promise((resolve) => setTimeout(resolve, 0)); });
      assert.doesNotMatch(await page.getByRole('region', { name: 'Note content' }).innerText(), /first\.md/u);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Main controls') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.locator('summary', { hasText: 'Conversations and history' }).click();
      const rows = page.locator('[data-topic-conversations] > li');
      await rows.first().waitFor();
      assert.equal(await rows.count(), 2);
      assert.match(await rows.first().innerText(), /Possible duplicate.*0 messages/su);
      assert.match(await rows.last().innerText(), /7 messages/u);
      assert.equal(await rows.first().getAttribute('data-session-id'), 'one');
      assert.equal(await page.evaluate(() => window.promoted || window.restored), undefined);
      await rows.last().getByRole('button', { name: /Make Main/u }).click();
      await page.waitForFunction(() => document.querySelector('[data-topic-conversations] > li')?.dataset.sessionId === 'two');
      assert.equal(await page.evaluate(() => window.promoted.expectedSessionId), 'two');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('summary', { hasText: 'Archived conversations (1)' }).click();
      await page.getByRole('button', { name: 'Restore · Past events' }).click();
      await rows.nth(2).waitFor();
      assert.equal(await page.evaluate(() => window.restored.expectedSessionId), 'three');
      assert.equal(await page.evaluate(() => window.restored.expectedTopicRevision), 2);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Topic Conversations') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      const disclosure = page.locator('summary', { hasText: 'Conversations and history' });
      const primary = page.getByRole('button', { name: 'Main', exact: true });
      assert.equal(await primary.isVisible(), false);
      await disclosure.press('Enter');
      await primary.waitFor();
      assert.deepEqual(await page.locator('[data-topic-conversations] > li').evaluateAll((rows) => rows.map((row) => row.dataset.referenceId)), ['primary-reference', 'linked-alpha', 'linked-beta']);
      await page.getByRole('button', { name: 'Alpha linked Conversation', exact: true }).click();
      await page.waitForFunction(() => window.opened.length === 1);
      assert.deepEqual(await page.evaluate(() => window.opened), [{ sessionKey: 'agent:fictional:linked-alpha', agentId: 'fictional' }]);
      assert.deepEqual(await page.evaluate(() => window.methods.filter((method) => method.endsWith('sessions.resolve-native'))), ['command-center.v1.sessions.resolve-native']);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Original attachments') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click({ timeout: 5_000 });
      // Nested folders intentionally start collapsed. Exercise the real tree
      // disclosure instead of relying on a forced click through hidden UI.
      await page.locator('summary').filter({ hasText: 'Documents' }).click({ timeout: 5_000 });
      await page.locator('summary').filter({ hasText: 'ATO' }).click({ timeout: 5_000 });
      await page.getByRole('button', { name: 'View attachment information for Documents/ATO/return.pdf' }).click({ timeout: 5_000 });
      // These original bytes intentionally are not a PDF. Preview must fail
      // safely while the exact original download remains available.
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'invalid file signature' }).waitFor({ timeout: 5_000 });
      const download = page.waitForEvent('download', { timeout: 5_000 });
      await page.getByRole('button', { name: 'Download original attachment' }).click();
      assert.equal(await (await download).suggestedFilename(), 'return.pdf');
      await page.getByText('Verified original attachment downloaded', { exact: false }).waitFor();
      assert.equal(await page.evaluate(() => window.methods.filter((method) => method.endsWith('notes.read')).length), 2);
      assert.equal(await page.evaluate(() => window.noteBrowseInputs.every((input) => input.includeDocuments === true)), true);
      assert.equal(await page.locator('iframe,img,object,embed').count(), 0);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Archived primary with linked chats and histories') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.locator('summary', { hasText: 'Conversations and history' }).click();
      await page.getByText('Main · Archived in OpenClaw', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isDisabled(), true);
      for (const [index, name] of ['TV Shows', 'Movies'].entries()) {
        await page.getByRole('button', { name, exact: true }).click();
        await page.waitForFunction((count) => window.opened.length === count, index + 1);
      }
      assert.deepEqual(await page.evaluate(() => window.opened.map((entry) => entry.sessionKey)), ['agent:fictional:tv-shows', 'agent:fictional:movies']);
      for (const name of ['TV Shows', 'Movies']) {
        if (name === 'Movies') {
          await page.evaluate(() => window.returnToFixtureTopic());
          await page.locator('summary', { hasText: 'Conversations and history' }).click();
        }
        await page.getByRole('button', { name: `${name} history`, exact: true }).click();
        await page.getByRole('heading', { name: `${name} history`, exact: true }).waitFor();
        await page.getByText(`Original ${name} history message`, { exact: true }).waitFor();
        assert.equal(await page.getByText('Read-only preserved history. Continue ongoing conversations in native Chat.').count(), 1);
      }
      assert.equal(await page.evaluate(() => window.opened.length), 2);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Topic overview without a primary') {
      await page.evaluate(() => window.returnToFixtureTopic());
      await page.locator('summary', { hasText: 'Conversations and history' }).click();
      await page.getByText('No unique Main conversation. Check the Topic in Source Recovery.', { exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isDisabled(), true);
      assert.equal(await page.getByRole('region', { name: 'Topic Conversation actions' }).getByRole('button').count(), 0);
      await page.getByRole('button', { name: 'Fictional preserved history', exact: true }).waitFor();
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Read-only Archive overview') {
      await page.evaluate(() => window.returnToFixtureTopic());
      await page.getByRole('button', { name: 'Read brief.md' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Continue Chat' }).isVisible(), false);
      await page.locator('summary', { hasText: 'Conversations and history' }).click();
      await page.getByRole('button', { name: 'Fictional preserved history', exact: true }).waitFor();
      assert.equal(await page.getByRole('region', { name: 'Topic Conversation actions' }).getByRole('button').count(), 0);
      assert.equal(await page.evaluate(() => window.methods.some(method => method.endsWith('sessions.browse'))), false);
      await page.getByRole('button', { name: 'Read brief.md' }).click();
      await page.getByRole('region', { name: 'Note content' }).getByText(/Fictional Note/).waitFor();
      assert.equal(await page.getByText('Note actions', { exact: true }).isVisible(), false);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Topic histories') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.locator('summary', { hasText: 'Conversations and history' }).click();
      const preservedHistory = page.getByRole('button', { name: 'Fictional preserved history', exact: true });
      await preservedHistory.waitFor({ timeout: 2000 });
      await preservedHistory.click();
      await page.getByRole('heading', { name: 'Fictional preserved history', exact: true }).waitFor();
      assert.equal(await page.getByText('Read-only preserved history. Continue ongoing conversations in native Chat.').count(), 1);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Malformed Topic Conversations') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      await page.locator('summary', { hasText: 'Conversations and history' }).click();
      await page.getByText('The exact Topic Conversation is unavailable.', { exact: true }).waitFor();
      assert.equal(await page.locator('[data-topic-conversations] > li').count(), 0);
      assert.equal(await page.evaluate(() => window.methods.some((method) => method.endsWith('sessions.resolve-native'))), false);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    if (scenario === 'Topic Notes') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click({ timeout: 2000 });
      assert.equal(await page.evaluate(() => window.methods.some((method) => method.endsWith('metadata.read'))), false);
      const file = page.getByRole('button', { name: 'Read brief.md' });
      await file.waitFor({ timeout: 2000 });
      assert.equal(await page.getByRole('heading', { name: 'Files', exact: true }).isVisible(), true);
      assert.equal(await page.getByRole('heading', { name: 'Choose a file to preview' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Source', exact: true }).isVisible(), false);
      assert.equal(await page.getByRole('heading', { name: 'Conversations', exact: true }).isVisible(), false);
      assert.equal(await page.getByRole('heading', { name: 'Imported History', exact: true }).isVisible(), false);
      await file.click({ timeout: 2000 });
      assert.equal(await page.getByRole('button', { name: 'Source', exact: true }).isVisible(), true);
      await page.waitForFunction(() => document.querySelector('[aria-label="Note content"]')?.textContent.includes('Fictional Note'));
      const noteContent = page.getByRole('region', { name: 'Note content' });
      assert.equal(await noteContent.innerText(), '<img src=x onerror=alert(1)>Fictional Note');
      assert.equal(await noteContent.evaluate(node => document.activeElement === node), true);
      assert.equal(await page.locator('img').count(), 0);
      await page.getByRole('button', { name: 'Continue Chat' }).click();
      await page.waitForFunction(() => window.opened.length === 1);
      await page.evaluate(() => window.disposeNative());
      assert.equal(await page.evaluate(() => window.registrationCount()), 0);
      return;
    }
    if (scenario === 'Topic Search') {
      await page.getByRole('button', { name: 'View Notes for Fictional project' }).click();
      const conversations = page.locator('details.reader-topic-details');
      assert.equal(await conversations.count(), 1);
      await conversations.getByText('Conversations and history', { exact: true }).waitFor();
      await page.getByText('Topic Analysis', { exact: true }).click();
      await page.getByText('No current analysis.').waitFor();
      assert.equal(await page.evaluate(() => window.analysisRuns ?? 0), 0);
      await page.getByRole('button', { name: 'Run analysis' }).click();
      await page.getByText('The name requests an Area.').waitFor();
      await page.getByText('Explicit category prefix').waitFor();
      assert.equal(await page.evaluate(() => window.analysisRuns), 1);
      const search = page.getByRole('region', { name: 'Search this Topic' });
      await search.getByRole('searchbox', { name: 'Search this Topic' }).fill('fictional');
      await search.getByRole('button', { name: 'Search', exact: true }).click();
      await search.getByText('1 Notes · 1 Conversations').waitFor();
      assert.match(await search.innerText(), /Shared heading[\s\S]*brief\.md[\s\S]*Main[\s\S]*2026-08-27 · primary · open/u);
      await search.getByRole('button', { name: 'Open Note' }).click();
      await page.getByRole('region', { name: 'Note content' }).filter({ hasText: 'Fictional Note' }).waitFor();
      await search.getByRole('button', { name: 'Open Conversation' }).click();
      await page.waitForFunction(() => window.opened.length === 1);
      assert.deepEqual(await page.evaluate(() => window.opened), [{ sessionKey: 'agent:fictional:chat', agentId: 'fictional' }]);
      await page.evaluate(() => window.disposeNative());
      return;
    }
    const topic = page.getByRole('button', { name: 'Open Fictional project in Chat', exact: true });
    if (scenario === 'reconnection') {
      await topic.waitFor();
      await page.evaluate(() => window.setConnected(false));
    }
    if (scenario === 'initial connection' || scenario === 'reconnection') {
      assert.equal(await topic.count(), 0);
      await page.evaluate(() => window.setConnected(true));
    }
    await topic.waitFor({ timeout: 2000 });
    assert.equal(await topic.count(), 1);
    await topic.focus();
    await page.keyboard.press('Enter');
    if (scenario === 'hidden retained view') {
      await page.waitForFunction(() => window.resolveNavigation);
      const cancelledAttempt = await page.evaluate(() => window.navigationAttempt);
      await page.evaluate(async () => {
        window.setPresented(false);
        window.resolveNavigation();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.deepEqual(await page.evaluate(() => window.opened), []);
      await page.evaluate(() => window.setPresented(true));
      await topic.click();
      await page.waitForFunction((cancelledAttempt) => window.navigationAttempt > cancelledAttempt, cancelledAttempt);
      await page.evaluate(() => window.resolveNavigation());
    }
    await page.waitForFunction(() => window.opened.length === 1, null, { timeout: 2000 });
    assert.deepEqual(await page.evaluate(() => window.opened), [{ sessionKey: 'agent:fictional:chat', agentId: 'fictional' }]);
    assert.equal(await page.locator('textarea,[contenteditable=true],iframe').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.registrationKeys()), [
      'navigation:attention', 'navigation:command-center', 'navigation:entity-history', 'navigation:finances', 'navigation:histories', 'navigation:planner', 'navigation:topics',
      'page:attention', 'page:cooking', 'page:entity-history', 'page:finances', 'page:histories', 'page:planner',
      'page:research', 'page:supplier-requests', 'page:topic', 'page:topics', 'replacement:topic-files', 'replacement:topic-sidebar'
    ]);
    await page.evaluate(() => window.disposeNative());
    assert.equal(await page.evaluate(() => window.registrationCount()), 0);
    assert.equal(await page.locator('#mount').innerText(), '');
  } finally {
    await browser?.close();
    await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  }
});
