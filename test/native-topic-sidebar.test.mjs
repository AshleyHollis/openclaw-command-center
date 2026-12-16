import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { build, distRoot } from '../src/build.mjs';

test('sealed Solid Topic sidebar projects exact links, General and the loaded unassigned Conversation catalog', { timeout: 90_000 }, async () => {
  const files = new Set((await build()).files.map(file => file.path));
  const server = createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><style>#scroll{height:260px;width:360px;overflow:auto}</style><div id="scroll"><main id="mount"></main></div><input aria-label="Outside composer">'); return; }
    const file = req.url?.slice(1);
    if (!files.has(file) || !file.endsWith('.mjs')) { res.writeHead(404); res.end(); return; }
    try { res.setHeader('content-type', 'text/javascript'); res.end(await readFile(path.join(distRoot, file))); }
    catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      const { default: plugin } = await import('/native-ui/entry.mjs');
      const lifetime = new AbortController(); window.calls = []; window.opened = [];
      const host = {
        signal: lifetime.signal, connection: { connected: true, canRead: true, canWrite: true }, redact: text => text,
        subscribe: () => () => {},
        sessions: { open: value => { window.opened.push(value); if (window.remountOnOpen) window.remountSidebar(value.sessionKey); } },
        components: {
          mountDialog: (container, { label, content, returnFocusTarget, onCancel }) => {
            const dialog = document.createElement('dialog');
            dialog.setAttribute('aria-label', label);
            dialog.style.inlineSize = 'min(52rem, calc(100vw - 64px))';
            dialog.addEventListener('cancel', event => { if (onCancel() === false) event.preventDefault(); });
            dialog.append(content); container.append(dialog); dialog.showModal();
            return { dispose: () => { dialog.close(); dialog.remove(); returnFocusTarget.focus(); } };
          }
        },
        ui: {
          registerReplacement: spec => { if (spec.id === 'topic-sidebar') window.mountSidebar = spec.mount; return () => {}; },
          selectReplacement() {},
          registerPage: spec => { if (spec.id === 'topics') window.mountManageTopics = spec.mount; return () => {}; },
          registerNavigation: () => () => {}
        },
        navigation: { openPage: value => window.calls.push(['page', value]) },
        request: async (method, params) => {
          window.calls.push([method, params]);
          if (method.endsWith('sources.status')) return { result: { mode: 'ready' } };
          if (method.endsWith('topics.list')) {
            if (window.heldList) {
              const held = window.heldList;
              window.heldList = null;
              await held;
            }
            if (window.topicCatalogFailure === 'rejected') throw new Error('Fictional Topic catalog request failed.');
            if (window.topicCatalogFailure === 'incomplete') return { result: { activeGroups: {} } };
            const recovery = window.topicRecovery ? [{ referenceId: window.topicRecovery === 'sessions' ? 'session:fictional' : 'folder:fictional', sourceKind: window.topicRecovery === 'sessions' ? 'session' : 'note_folder', state: 'required' }] : [];
            const topic = { topicId: 'topic-project', name: 'Fictional Project', paraCategory: window.archivedTopic ? 'archive' : 'project', lifecycle: 'active', usable: !window.archivedTopic && !window.topicRecovery, health: window.topicRecovery ? 'source-recovery' : 'ready', recovery, revision: 4 };
            const project = window.topicRecovery || window.archivedTopic ? [] : [topic];
            if (window.secondTopic) project.push({ ...topic, topicId: 'other-project', name: 'Another fictional Topic', recovery: [], usable: true, health: 'ready' });
            return { result: { activeGroups: { project, area: [], resource: [] }, recovery: window.topicRecovery ? [topic] : [], archived: window.archivedTopic ? [topic] : [] } };
          }
          if (method.endsWith('sessions.browse')) {
            if (window.sidebarCatalogHold) await window.sidebarCatalogHold;
            if (params.topicId === 'other-project') return { result: { topicId: params.topicId, conversations: [{ referenceId: 'other-ref', sessionId: 'other-id', isPrimary: true, status: 'open' }] } };
            if (window.noLiveChats) return { result: { topicId: 'topic-project', conversations: [] } };
            if (window.archivedPrimary) return { result: { topicId: 'topic-project', conversations: [
              { referenceId: 'primary-ref', sessionId: 'primary-id', isPrimary: true, status: 'open', availability: 'native-archived' },
              { referenceId: 'linked-ref', sessionId: 'linked-id', isPrimary: false, status: 'open', displayName: 'Fictional Reports' },
              { referenceId: 'films-ref', sessionId: 'films-id', isPrimary: false, status: 'open', displayName: 'Fictional Films' }
            ] } };
            return { result: { topicId: 'topic-project', conversations: [
              { referenceId: 'primary-ref', sessionId: 'primary-id', isPrimary: true, status: 'open', displayName: 'Main' },
              { referenceId: 'linked-ref', sessionId: 'linked-id', isPrimary: false, status: 'open', displayName: 'Linked Conversation' },
              ...(window.inboxAssignment ? [{ referenceId: window.inboxAssignment.referenceId, sessionId: window.inboxAssignment.sessionId, isPrimary: false, status: 'open', displayName: 'Assigned third conversation' }] : [])
            ] } };
          }
          if (method.endsWith('histories.list')) {
            if (window.historyUnavailable) throw new Error('The requested authoritative source capability is unavailable.');
            const histories = [{ topicId: 'topic-project', historyId: 'a'.repeat(64), title: 'Imported history', readOnly: true }];
            if (window.archivedPrimary) histories.push({ topicId: 'topic-project', historyId: 'b'.repeat(64), title: 'Imported films', readOnly: true });
            return { result: { histories } };
          }
          if (method.endsWith('topics.get')) return { result: { topic: { topicId: params.topicId, name: 'Fictional Project', paraCategory: window.archivedTopic ? 'archive' : 'project', lifecycle: 'active', revision: 4 } } };
          if (method.endsWith('notes.browse')) return { result: { notes: [{ path: 'brief.md', revision: 'r1', sourceReference: { topicId: params.topicId, referenceId: 'fixture-note' } }], total: 1, offset: 0, nextOffset: null, hasMore: false, cursor: 'fixture-cursor' } };
          if (method.endsWith('notes.read')) {
            const text = 'Fictional Topic file';
            return { result: { path: 'brief.md', revision: 'r1', sourceReference: { topicId: params.topicId, referenceId: 'fixture-note' },
              contentEncoding: 'identity', contentBase64: btoa(text), byteOffset: 0, nextOffset: text.length, totalBytes: text.length, complete: true } };
          }
          if (method.endsWith('sessions.topic-context')) {
            if (window.membershipHold) await window.membershipHold;
            if (window.failedMembership === params.sessionKey) throw new Error('membership unavailable');
            if (params.sessionKey === 'agent:main:history') return { result: { status: 'protected', sessionKey: params.sessionKey } };
            if (params.sessionKey === 'agent:main:replaced-history') return { result: { status: 'protected-unavailable', sessionKey: params.sessionKey } };
            if (window.bindDeepLink && params.sessionKey === 'agent:main:linked') return { result: { schemaVersion: 1, status: 'bound', sessionKey: params.sessionKey, topicId: 'topic-project', referenceId: 'linked-ref', sessionId: 'linked-id' } };
            if (window.inboxAssignment?.sessionKey === params.sessionKey) return { result: { ...window.inboxAssignment, status: 'bound' } };
            return { result: { schemaVersion: 1, status: 'unbound', sessionKey: params.sessionKey } };
          }
          if (method.endsWith('sessions.resolve-native')) return { result: { sessionKey: ({
            'other-ref': 'agent:main:other-project', 'linked-ref': 'agent:main:linked',
            'films-ref': 'agent:main:films', 'primary-ref': 'agent:main:primary'
          })[params.referenceId] } };
          if (method.endsWith('sessions.assign-topic')) {
            if (window.loseAssignmentReceipt && params.sessionKey === 'agent:main:inbox') throw new Error('Fictional assignment response was lost.');
            const result = { schemaVersion: 1, status: 'applied', logicalOperationId: params.sessionKey === 'agent:main:inbox' ? 'wrong-operation' : params.logicalOperationId, topicId: 'topic-project', referenceId: `conversation-assignment:${params.logicalOperationId}`, sessionKey: params.sessionKey, sessionId: params.expectedSessionId, topicRevision: 5 };
            if (window.holdInboxAssignment && params.sessionKey === 'agent:main:inbox-three') {
              await new Promise(resolve => { window.releaseInboxAssignment = resolve; });
              window.inboxAssignment = result;
            }
            return { result };
          }
          throw new Error(`unexpected ${method}`);
        }
      };
      window.deactivate = plugin.activate(host);
      let viewLifetime = new AbortController();
      let context;
      context = { host, signal: viewLifetime.signal, presented: true, props: {
        sessionKey: 'agent:main:inbox', mainSessionKey: 'agent:main:main', nativeSessionsHaveMore: true,
        sessions: [
          { key: 'agent:main:inbox', sessionId: 'inbox-id', updatedAt: 17, displayName: 'Inbox one' },
          { key: 'agent:main:inbox-two', sessionId: 'inbox-two-id', updatedAt: 18, displayName: 'Inbox two' },
          { key: 'agent:main:history', sessionId: 'history-id', updatedAt: 19, displayName: 'Preserved transcript' },
          { key: 'agent:main:replaced-history', sessionId: 'replacement-id', updatedAt: 20, displayName: 'Replaced transcript' },
          { key: 'agent:main:failed', sessionId: 'failed-id', updatedAt: 21, status: 'failed', displayName: 'Terminal failed conversation' }
        ],
        async loadMoreNativeSessions() { context = { ...context, props: { ...context.props, nativeSessionsHaveMore: false, sessions: [...context.props.sessions, { key: 'agent:main:inbox-three', sessionId: 'inbox-three-id', updatedAt: 19, displayName: 'Inbox three' }] } }; window.sidebar.update(context); }
      }, mountDefault: element => { element.textContent = 'Native conversation fallback'; return () => element.replaceChildren(); } };
      window.sidebar = window.mountSidebar(document.querySelector('#mount'), context);
      const directory = document.createElement('section');
      directory.id = 'manage-topics';
      document.body.append(directory);
      const directoryLifetime = new AbortController();
      const directoryView = window.mountManageTopics(directory, { host, signal: directoryLifetime.signal, presented: true, props: {} });
      window.disposeDirectory = () => { directoryLifetime.abort(); directoryView.dispose(); directory.remove(); };
      window.remountSidebar = (sessionKey, delayRoster = false) => {
        viewLifetime.abort(); window.sidebar.dispose(); viewLifetime = new AbortController();
        const chosen = { 'agent:main:other-project': 'other-id', 'agent:main:primary': 'primary-id', 'agent:main:linked': 'linked-id' }[sessionKey];
        const sessions = context.props.sessions.filter(row => row.key !== sessionKey || !chosen);
        if (chosen && !delayRoster) sessions.push({ key: sessionKey, sessionId: chosen, updatedAt: 21 });
        context = { ...context, signal: viewLifetime.signal, props: { ...context.props, sessionKey, sessions } };
        if (window.holdCatalogOnRemount) window.sidebarCatalogHold = new Promise(resolve => { window.releaseSidebarCatalog = resolve; });
        window.sidebar = window.mountSidebar(document.querySelector('#mount'), context);
      };
      window.loadDeepLinkedRoster = () => {
        context = { ...context, props: { ...context.props, sessions: [...context.props.sessions, { key: 'agent:main:primary', sessionId: 'primary-id', updatedAt: 22 }] } };
        window.sidebar.update(context);
      };
      window.reactivateSidebar = () => {
        viewLifetime.abort(); window.sidebar.dispose(); window.deactivate(); window.deactivate = plugin.activate(host);
        viewLifetime = new AbortController(); context = { ...context, signal: viewLifetime.signal };
        window.sidebar = window.mountSidebar(document.querySelector('#mount'), context);
      };
      window.updateWithSemanticallyIdenticalSessions = () => window.sidebar.update({ ...context, props: {
        ...context.props, sessions: context.props.sessions.map(row => ({ ...row }))
      } });
      window.updateWithCurrentInbox = () => { context = { ...context, props: { ...context.props, sessions: context.props.sessions.map(row => row.key === 'agent:main:inbox' ? { ...row, sessionId: 'inbox-id-current', updatedAt: 20, displayName: 'Inbox refreshed' } : row) } }; window.sidebar.update(context); };
      window.toggleRosterPage = () => {
        context = { ...context, props: { ...context.props, nativeSessionsHaveMore: !context.props.nativeSessionsHaveMore } };
        window.sidebar.update(context);
      };
      window.updatePendingRoster = () => {
        context = { ...context, props: { ...context.props, sessions: context.props.sessions.map(row =>
          row.key === 'agent:main:inbox' ? { ...row, updatedAt: row.updatedAt + 1 } : row) } };
        window.sidebar.update(context);
      };
      window.holdHostIdle = () => {
        const { requestIdleCallback, cancelIdleCallback } = window;
        const pending = new Map();
        let next = 0;
        window.pendingIdle = pending;
        window.requestIdleCallback = (callback, { timeout }) => { pending.set(++next, { callback, timeout }); return next; };
        window.cancelIdleCallback = key => pending.delete(key);
        window.releaseHostIdle = () => {
          Object.assign(window, { requestIdleCallback, cancelIdleCallback });
          for (const { callback } of pending.values()) callback();
          pending.clear();
        };
      };
      window.closeSidebar = () => { lifetime.abort(); window.sidebar.dispose(); window.deactivate(); };
    });
    const directory = page.locator('#manage-topics');
    const countTopicReads = () => page.evaluate(() => window.calls.filter(([method]) => method.endsWith('topics.list')).length);
    const membershipReads = () => page.evaluate(() => window.calls.filter(([method]) => method.endsWith('sessions.topic-context')).map(([, params]) => params.sessionKey));
    await directory.getByRole('button', { name: 'View Notes for Fictional Project' }).waitFor();
    assert.equal(await countTopicReads(), 1, 'the first sidebar and Manage Topics mounts share one verified list');
    await directory.getByRole('button', { name: 'Refresh Topics' }).click();
    assert.equal(await countTopicReads(), 2, 'an explicit refresh requests its own verified list');
    await page.evaluate(() => window.disposeDirectory());
    assert.equal(
      await page.getByRole('button', { name: 'Manage Topics', exact: true }).count(),
      0,
      'the native host navigation owns the single Manage Topics action',
    );
    const projects = page.getByRole('button', { name: 'Projects', exact: true });
    const topicOption = async name => {
      await page.locator('summary[aria-label="Topic options"]').click();
      await page.getByRole('button', { name, exact: true }).click();
    };
    assert.equal(await projects.getAttribute('aria-expanded'), 'false', 'fresh activation keeps PARA children collapsed');
    await topicOption('Expand all Topics');
    assert.equal(await projects.getAttribute('aria-expanded'), 'true', 'Expand all opens only the Topic projection');
    await topicOption('Collapse all Topics');
    assert.equal(await projects.getAttribute('aria-expanded'), 'false', 'Collapse all restores the collapsed Topic projection');
    await projects.click();
    assert.equal(await projects.getAttribute('aria-expanded'), 'true');
    await page.waitForTimeout(300);
    assert.match(await page.locator('#mount').innerText(), /Fictional Project/);
    const project = page.getByRole('button', { name: 'Fictional Project', exact: true });
    const projectToggle = page.locator('[data-topic-control-key="topic:topic-project"]');
    await project.waitFor();
    const inbox = page.getByRole('button', { name: /^Inbox \/ Unassigned/ });
    assert.equal(await inbox.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(await membershipReads(), [], 'a cold collapsed Inbox dispatches no membership lookup');
    assert.equal(await inbox.textContent(), 'Inbox / Unassigned', 'unverified Inbox count is omitted');
    assert.equal(await page.getByRole('button', { name: 'Assign to Topic', exact: true }).first().isVisible(), false);
    await page.evaluate(() => { window.membershipHold = new Promise(resolve => { window.releaseMembership = resolve; }); });
    await inbox.press('Enter');
    assert.equal(await inbox.getAttribute('aria-expanded'), 'true');
    await page.getByText('Checking unassigned conversations…', { exact: true }).waitFor();
    assert.equal(await inbox.textContent(), 'Inbox / Unassigned');
    assert.equal(await page.getByRole('button', { name: 'Assign to Topic', exact: true }).count(), 0);
    assert.deepEqual((await membershipReads()).sort(), ['agent:main:history', 'agent:main:inbox', 'agent:main:inbox-two', 'agent:main:replaced-history']);
    await inbox.press('Enter');
    await page.evaluate(() => {
      window.releaseRetiredMembership = window.releaseMembership;
      window.membershipHold = new Promise(resolve => { window.releaseMembership = resolve; });
    });
    await inbox.press('Enter');
    await page.evaluate(async () => {
      window.releaseRetiredMembership();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal((await membershipReads()).length, 8, 'reopening checks the current native roster again');
    assert.equal(await page.getByRole('button', { name: 'Assign to Topic', exact: true }).count(), 0, 'a retired lookup cannot enable the reopened Inbox');
    await page.evaluate(() => { window.membershipHold = null; window.releaseMembership(); });
    await page.getByRole('button', { name: 'Inbox / Unassigned (2)', exact: true }).waitFor();
    assert.equal(await inbox.evaluate(el => el === document.activeElement), true, 'verified Inbox results preserve disclosure focus');
    assert.equal(await page.getByText('Preserved transcript', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Replaced transcript', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Assign to Topic', exact: true }).first().isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Assign to Topic', exact: true }).first().isDisabled(), true, 'a single eligible Topic must still be chosen explicitly');
    await inbox.press('Space');
    assert.equal(await inbox.getAttribute('aria-expanded'), 'false');
    await inbox.press('Enter');
    await projectToggle.click();
    await topicOption('Collapse all Topics');
    assert.equal(await projectToggle.getAttribute('aria-expanded'), 'false', 'Collapse all closes every Topic child disclosure');
    await topicOption('Expand all Topics');
    assert.equal(await projectToggle.getAttribute('aria-expanded'), 'true', 'Expand all opens every Topic child disclosure');
    const paraBox = await page.getByRole('button', { name: 'Projects', exact: true }).boundingBox();
    const topicBox = await project.boundingBox();
    const projectChats = page.getByRole('list', { name: 'Fictional Project conversations' });
    const primary = projectChats.getByRole('button', { name: 'Main', exact: true });
    assert.ok(topicBox.x >= paraBox.x + 12, 'Topics are visibly indented under their PARA category');
    const actionsBeforeToggle = await page.evaluate(() => window.opened.length + window.calls.filter(([method]) => method === 'page').length);
    await project.click();
    assert.equal(await primary.isVisible(), false);
    await project.press('Space');
    assert.equal(await primary.isVisible(), true);
    assert.equal(await page.evaluate(() => window.opened.length + window.calls.filter(([method]) => method === 'page').length), actionsBeforeToggle, 'the Topic name only changes expansion');
    const alternate = page.locator('summary[data-topic-control-key="more:topic-project"]');
    assert.equal(await page.getByRole('button', { name: 'Open Topic Files', exact: true }).isVisible(), true);
    for (const name of ['Topic overview', 'New Topic Conversation', 'Imported History (read-only)']) {
      assert.equal(await page.getByRole('button', { name, exact: true }).isVisible(), false);
    }
    await alternate.press('Enter');
    assert.equal(await primary.isVisible(), true, 'a specific Primary remains reachable when alternate Conversations exist');
    assert.equal(await page.getByRole('button', { name: 'New Topic Conversation', exact: true }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Linked Conversation', exact: true }).getAttribute('title'), 'Linked Conversation', 'truncated Conversation labels retain their full hover label');
    const history = page.getByRole('button', { name: 'Imported History (read-only)', exact: true });
    await history.press('Enter');
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['page', {
      id: 'histories', params: { topicId: 'topic-project', historyId: 'a'.repeat(64) }
    }]);
    for (const name of ['Projects', 'Areas', 'Resources', 'Archives']) {
      const group = page.getByRole('button', { name, exact: true });
      if (await group.getAttribute('aria-expanded') !== 'true') await group.press('Enter');
      assert.equal(await group.getAttribute('aria-expanded'), 'true');
      await group.press('Enter');
      assert.equal(await group.getAttribute('aria-expanded'), 'false');
      const bodyId = await group.getAttribute('aria-controls');
      assert.equal(await page.locator(`#${bodyId}`).isVisible(), false);
      assert.equal(await group.evaluate(el => el === document.activeElement), true);
      await group.press('Space');
      assert.equal(await group.getAttribute('aria-expanded'), 'true');
    }
    await projects.click();
    await page.evaluate(() => { window.historyUnavailable = true; });
    await topicOption('Refresh Topic workspace');
    await page.waitForFunction(() => document.querySelector('[role="status"]').textContent === '');
    assert.equal(await projects.getAttribute('aria-expanded'), 'false', 'refresh retains collapsed PARA state');
    await projects.press('Enter');
    await primary.waitFor();
    assert.doesNotMatch(await page.locator('#mount').innerText(), /authoritative source capability is unavailable/i);
    await page.getByText('Imported History is currently unavailable; existing preserved history remains unchanged.', { exact: true }).waitFor();
    await primary.click();
    await page.waitForFunction(() => window.opened.length === 1);
    assert.deepEqual(await page.evaluate(() => window.opened), [{ sessionKey: 'agent:main:primary', agentId: 'main' }]);
    assert.equal(await page.evaluate(() => window.filesOpened), undefined, 'Conversation controls open Chat without requesting Files');
    assert.equal(await inbox.getAttribute('aria-expanded'), 'true', 'inbox disclosure state survives a refresh');
    await page.getByRole('button', { name: 'Open General' }).click();
    await page.waitForFunction(() => window.opened.length === 2);
    assert.deepEqual(await page.evaluate(() => window.opened[1]), { sessionKey: 'agent:main:main' });
    await primary.focus();
    await page.evaluate(() => window.updateWithSemanticallyIdenticalSessions());
    assert.equal(await primary.evaluate(node => node === document.activeElement && node.isConnected), true, 'A host-cloned but unchanged Session catalog must not recreate the focused Conversation control.');
    assert.equal(await page.getByText('Inbox one', { exact: true }).count(), 1);
    assert.equal(await page.getByText('Terminal failed conversation', { exact: true }).count(), 0, 'terminal native Conversations must not be offered for assignment');
    assert.equal(await page.getByText('Inbox two', { exact: true }).count(), 1);
    await page.getByText('All conversations', { exact: true }).click();
    await page.getByRole('button', { name: 'Load more native Conversations' }).click();
    await page.getByText('Inbox three', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Load more native Conversations' }).count(), 0);
    await projects.click();
    await page.evaluate(() => window.updateWithCurrentInbox());
    await page.getByText('Inbox refreshed', { exact: true }).waitFor();
    assert.equal(await projects.getAttribute('aria-expanded'), 'false', 'a changed host roster retains collapsed PARA state');
    await projects.press('Space');
    assert.equal(await primary.isVisible(), true, 'nested Topic expansion survives parent collapse and refreshed rendering');
    await page.getByRole('listitem').filter({ hasText: 'Inbox refreshed' }).getByRole('combobox').selectOption('topic-project');
    await page.getByRole('listitem').filter({ hasText: 'Inbox refreshed' }).getByRole('button', { name: 'Assign to Topic' }).click();
    await page.waitForFunction(() => window.calls.some(([method]) => method.endsWith('sessions.assign-topic')));
    const assignment = await page.evaluate(() => window.calls.find(([method]) => method.endsWith('sessions.assign-topic'))[1]);
    assert.deepEqual(assignment, { schemaVersion: 1, logicalOperationId: assignment.logicalOperationId, topicId: 'topic-project', expectedTopicRevision: 4, sessionKey: 'agent:main:inbox', expectedSessionId: 'inbox-id-current', expectedSessionRevision: '20', expectedMembership: 'unassigned' });
    await page.getByText('The exact Topic assignment did not return an authoritative receipt.', { exact: true }).waitFor();
    const third = page.getByRole('listitem').filter({ hasText: 'Inbox three' });
    await page.evaluate(() => { window.holdInboxAssignment = true; });
    await third.getByRole('combobox').selectOption('topic-project');
    await third.getByRole('button', { name: 'Assign to Topic' }).click();
    await page.waitForFunction(() => typeof window.releaseInboxAssignment === 'function');
    await inbox.press('Enter');
    await inbox.press('Enter');
    await third.waitFor();
    await page.evaluate(() => window.releaseInboxAssignment());
    await third.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Assigned third conversation', exact: true }).waitFor();
    assert.equal(await page.getByText('Assigned to Fictional Project.', { exact: true }).count(), 0, 'a retired disclosure cannot publish its assignment message');
    for (const failure of ['rejected', 'incomplete']) {
      const reads = (await membershipReads()).length;
      await page.evaluate(value => { window.topicCatalogFailure = value; }, failure);
      await topicOption('Refresh Topic workspace');
      await page.getByText('Inbox is unavailable. Refresh the Topic workspace to try again.', { exact: true }).waitFor();
      assert.equal(await inbox.textContent(), 'Inbox / Unassigned');
      assert.equal(await page.getByText('Checking unassigned conversations…', { exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Assign to Topic', exact: true }).count(), 0);
      assert.equal((await membershipReads()).length, reads, 'a failed catalog cannot admit any Inbox checks');
    }
    await page.evaluate(() => { window.topicCatalogFailure = undefined; });
    await topicOption('Refresh Topic workspace');
    await page.getByText('Inbox refreshed', { exact: true }).waitFor();
    await page.evaluate(() => { window.loseAssignmentReceipt = true; });
    const retried = page.getByRole('listitem').filter({ hasText: 'Inbox refreshed' });
    await retried.getByRole('combobox').selectOption('topic-project');
    await retried.getByRole('button', { name: 'Assign to Topic' }).click();
    await page.getByText('Fictional assignment response was lost.', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([method, params]) =>
      method.endsWith('sessions.assign-topic') && params.sessionKey === 'agent:main:inbox').map(([, params]) => params)), [assignment, assignment]);
    await page.evaluate(() => { window.failedMembership = 'agent:main:inbox-two'; });
    await topicOption('Refresh Topic workspace');
    await page.getByText('1 native Conversation membership check is unavailable; only verified unassigned Conversations appear in Inbox.', { exact: true }).waitFor();
    assert.match(await page.locator('#mount').innerText(), /Native conversation fallback/);
    await page.evaluate(() => { window.secondTopic = true; });
    await topicOption('Refresh Topic workspace');
    const second = page.getByRole('button', { name: 'Another fictional Topic', exact: true });
    await second.waitFor();
    await second.press('Enter');
    // The real host aborts/disposes the replacement on a sessionKey change.
    // A props-only update cannot catch this navigation regression.
    await page.getByRole('button', { name: 'Areas', exact: true }).click();
    const secondChat = page.getByRole('list', { name: 'Another fictional Topic conversations' }).getByRole('button', { name: 'Main', exact: true });
    await inbox.press('Enter');
    assert.equal(await inbox.getAttribute('aria-expanded'), 'false');
    await secondChat.focus();
    await page.locator('#scroll').evaluate(el => { el.scrollTop = 150; });
    const beforeScroll = await page.locator('#scroll').evaluate(el => el.scrollTop);
    assert.ok(beforeScroll > 0);
    await page.evaluate(() => { window.remountOnOpen = true; window.holdCatalogOnRemount = true; window.holdHostIdle(); });
    const readsBeforeHandoff = await countTopicReads();
    const membershipBeforeHandoff = (await membershipReads()).length;
    await secondChat.press('Enter');
    await page.waitForFunction(() => typeof window.releaseSidebarCatalog === 'function');
    assert.equal(await countTopicReads(), readsBeforeHandoff, 'the new native Chat mount does not start sidebar requests before its idle turn');
    const deferred = await page.evaluate(() => {
      const first = [...window.pendingIdle.keys()];
      window.updatePendingRoster();
      window.updatePendingRoster();
      return { first, pending: [...window.pendingIdle].map(([id, { timeout }]) => ({ id, timeout })) };
    });
    assert.equal(deferred.first.length, 1);
    assert.equal(deferred.pending.length, 1, 'roster updates share the original idle deadline');
    assert.equal(deferred.pending[0].id, deferred.first[0]);
    assert.ok(deferred.pending[0].timeout > 0 && deferred.pending[0].timeout <= 250, 'sidebar hydration has a bounded idle wait');
    assert.equal(await project.isVisible(), true, 'an open Topic stays visible before the deferred catalog starts');
    assert.equal(await projectToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await second.isVisible(), true);
    assert.equal(await secondChat.getAttribute('aria-current'), 'page', 'the exact selected chat is highlighted during loading');
    assert.equal(await second.getAttribute('aria-expanded'), 'true');
    assert.equal(await primary.getAttribute('aria-disabled'), 'true', 'the retained row must wait for current authority');
    await page.evaluate(() => window.releaseHostIdle());
    assert.equal(await countTopicReads(), readsBeforeHandoff + 1, 'only the newest mount requests a fresh catalog');
    await page.evaluate(() => { window.toggleRosterPage(); window.toggleRosterPage(); });
    assert.equal(await countTopicReads(), readsBeforeHandoff + 1, 'passive roster changes do not overlap the pending directory request');
    const openCallsWhilePending = await page.evaluate(() => window.opened.length);
    await secondChat.press('Enter');
    assert.equal(await page.evaluate(() => window.opened.length), openCallsWhilePending, 'a stale action cannot navigate');
    await page.evaluate(() => { window.holdCatalogOnRemount = false; window.releaseSidebarCatalog(); });
    await page.locator('nav[aria-busy="true"]').waitFor({ state: 'detached' });
    assert.equal(await countTopicReads(), readsBeforeHandoff + 2, 'the latest roster receives one fresh trailing read');
    assert.equal((await membershipReads()).length, membershipBeforeHandoff, 'a retained Chat handoff skips membership work while the Inbox stays closed');
    assert.equal(await page.getByRole('button', { name: 'Areas', exact: true }).getAttribute('aria-expanded'), 'false', 'Conversation navigation retains collapsed PARA groups across the host remount');
    assert.equal(await secondChat.isVisible(), true, 'a single live chat remains visible after remount');
    assert.equal(await page.getByText('Native conversation fallback', { exact: true }).isVisible(), true, 'native fallback disclosure is retained');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#scroll').evaluate(el => el.scrollTop), beforeScroll, 'Conversation navigation restores the sidebar scroll position');
    assert.equal(await secondChat.evaluate(el => el === document.activeElement), true, 'keyboard navigation restores its originating sidebar control');
    await inbox.press('Enter');
    await page.getByText('Inbox refreshed', { exact: true }).waitFor();
    // The temporary presentation carries no authority or callbacks from the
    // old mount and never steals focus from the native composer.
    await page.evaluate(() => { window.remountSidebar('agent:main:other'); document.querySelector('input').focus(); });
    await primary.waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'Outside composer' }).evaluate(el => el === document.activeElement), true);
    await page.getByRole('button', { name: 'Linked Conversation', exact: true }).click();
    await page.waitForFunction(() => window.opened.at(-1)?.sessionKey === 'agent:main:linked');
    await page.evaluate(() => { window.remountSidebar('agent:main:other'); document.querySelector('input').value = 'Fictional unsent draft'; });
    await primary.waitFor();
    const chatsBeforeFiles = await page.evaluate(() => window.opened.length);
    const files = page.locator('[data-topic-control-key="files:topic-project"]');
    const fileDialog = page.getByRole('dialog', { name: 'Files for Fictional Project' });
    await files.click();
    await fileDialog.getByRole('button', { name: 'Read brief.md' }).click();
    await fileDialog.getByText('Fictional Topic file', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.calls.filter(([method]) => method.endsWith('notes.read')).at(-1)?.[1]?.topicId), 'topic-project');
    await page.keyboard.press('Escape');
    await fileDialog.waitFor({ state: 'detached' });
    assert.equal(await files.evaluate(el => el === document.activeElement), true);
    assert.equal(await page.evaluate(() => window.opened.length), chatsBeforeFiles, 'Files does not select Chat or remount its transcript');
    assert.equal(await page.getByRole('textbox', { name: 'Outside composer' }).inputValue(), 'Fictional unsent draft');
    await page.evaluate(() => window.reactivateSidebar());
    assert.equal(await projects.getAttribute('aria-expanded'), 'false', 'a new plugin activation starts from the collapsed PARA defaults');
    assert.equal(await primary.isVisible(), false);
    await page.evaluate(() => { window.topicRecovery = 'notes'; });
    await topicOption('Refresh Topic workspace');
    await page.getByText('Fictional Project · Notes unavailable', { exact: true }).waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Projects', exact: true }).click();
    await page.getByRole('button', { name: 'Fictional Project · Notes unavailable', exact: true }).waitFor();
    await projectToggle.click();
    await page.getByText('Notes require Source Recovery. Independently verified Conversations remain available.', { exact: true }).waitFor();
    assert.equal(await primary.isVisible(), true);
    await page.evaluate(() => { window.topicRecovery = 'sessions'; });
    await topicOption('Refresh Topic workspace');
    await page.getByRole('button', { name: 'Fictional Project · Conversations unavailable', exact: true }).waitFor();
    await page.getByText('Conversations require Source Recovery.', { exact: true }).waitFor();
    await page.setViewportSize({ width: 300, height: 800 });
    const archiveSidebar = page.locator('#scroll');
    await archiveSidebar.evaluate(sidebar => { sidebar.style.maxWidth = '100%'; });
    assert.ok((await archiveSidebar.boundingBox()).width <= 300);
    await page.evaluate(() => { window.topicRecovery = null; window.archivedPrimary = true; window.historyUnavailable = false; });
    await topicOption('Refresh Topic workspace');
    const activeChats = page.getByRole('list', { name: 'Fictional Project conversations' });
    await activeChats.waitFor();
    await page.getByText('Main is archived in OpenClaw. Open More → Topic overview → Conversations and history → Archived conversations to review it.', { exact: true }).waitFor();
    assert.equal(await page.getByText(/Main is unavailable/).count(), 0);
    assert.deepEqual(await activeChats.getByRole('button').allTextContents(), ['Fictional Films', 'Fictional Reports']);
    assert.equal(await activeChats.evaluate(list => list.scrollWidth <= list.clientWidth), true);
    assert.equal(await page.getByText('Primary · Archived', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Open Topic Files', exact: true }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Imported History (read-only)', exact: true }).isVisible(), false);
    await page.getByText('More', { exact: true }).and(page.locator('summary[aria-label="More options for Fictional Project"]')).click();
    await page.getByRole('button', { name: 'Topic overview', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([method]) => method === 'page').at(-1)), [
      'page', { id: 'topic', params: { topicId: 'topic-project' } }
    ]);
    await page.getByRole('button', { name: 'Fictional Reports', exact: true }).click();
    assert.equal(await page.evaluate(() => window.opened.at(-1)?.sessionKey), 'agent:main:linked');
    await page.getByRole('button', { name: 'Fictional Films', exact: true }).click();
    assert.equal(await page.evaluate(() => window.opened.at(-1)?.sessionKey), 'agent:main:films');
    await files.click();
    await fileDialog.getByRole('button', { name: 'Read brief.md' }).waitFor();
    await fileDialog.getByRole('button', { name: 'Close Files', exact: true }).click();
    await page.getByRole('button', { name: 'Imported History (read-only)', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.calls.filter(([method]) => method === 'page').at(-1)), [
      'page', { id: 'histories', params: { topicId: 'topic-project' } }
    ]);
    await page.evaluate(() => { window.noLiveChats = true; });
    await topicOption('Refresh Topic workspace');
    await page.getByText('No live conversations', { exact: true }).waitFor();
    assert.equal(await files.isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'New Topic Conversation', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Imported History (read-only)', exact: true }).isVisible(), true);
    await projects.click();
    assert.equal(await projects.getAttribute('aria-expanded'), 'false');
    await page.evaluate(() => { window.noLiveChats = false; window.archivedPrimary = false; window.remountSidebar('agent:main:primary', true); });
    await page.locator('nav[aria-busy="true"]').waitFor({ state: 'detached' });
    assert.equal(await projects.getAttribute('aria-expanded'), 'false');
    await page.evaluate(() => window.loadDeepLinkedRoster());
    await primary.waitFor();
    assert.equal(await projects.getAttribute('aria-expanded'), 'true', 'deep linked chat reveals its category');
    assert.equal(await projectToggle.getAttribute('aria-expanded'), 'true', 'deep linked chat reveals its Topic');
    assert.equal(await primary.getAttribute('aria-current'), 'page');
    await projectToggle.click();
    await topicOption('Refresh Topic workspace');
    await page.locator('nav[aria-busy="true"]').waitFor({ state: 'detached' });
    assert.equal(await projectToggle.getAttribute('aria-expanded'), 'false', 'a refresh preserves an explicit collapse on the same chat');
    await projects.click();
    await page.evaluate(() => { window.bindDeepLink = true; window.remountSidebar('agent:main:linked', true); });
    await projectChats.getByRole('button', { name: 'Linked Conversation', exact: true }).waitFor();
    assert.equal(await projectChats.getByRole('button', { name: 'Linked Conversation', exact: true }).getAttribute('aria-current'), 'page', 'exact membership reveals a chat outside the loaded roster');
    await projectToggle.click();
    const catalogCalls = await page.evaluate(() => window.calls.filter(([method]) => method.endsWith('sessions.browse')).length);
    await page.evaluate(() => { window.archivedTopic = true; window.secondTopic = false; });
    await topicOption('Refresh Topic workspace');
    await page.locator('nav[aria-busy="true"]').waitFor({ state: 'detached' });
    const archives = page.getByRole('button', { name: 'Archives', exact: true });
    if (await archives.getAttribute('aria-expanded') === 'false') await archives.click();
    await project.click();
    await page.getByText('No live conversations', { exact: true }).waitFor();
    if (!await page.getByRole('button', { name: 'Topic overview', exact: true }).isVisible()) await alternate.click();
    assert.equal(await page.getByRole('button', { name: 'Topic overview', exact: true }).isVisible(), true);
    assert.equal(await history.isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'New Topic Conversation', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.calls.filter(([method]) => method.endsWith('sessions.browse')).length), catalogCalls);
    const beforeBurst = await countTopicReads();
    await page.evaluate(() => {
      window.heldList = new Promise(resolve => { window.releaseList = resolve; });
      window.remountSidebar('agent:main:primary');
    });
    await page.waitForFunction(count => window.calls.filter(([name]) => name.endsWith('topics.list')).length === count + 1, beforeBurst);
    const pendingReads = await page.evaluate(async () => {
      window.holdHostIdle();
      window.remountSidebar('agent:main:linked');
      window.releaseHostIdle();
      await Promise.resolve();
      return window.calls.filter(([name]) => name.endsWith('topics.list')).length;
    });
    assert.equal(pendingReads, beforeBurst + 1, 'a remount waits for outstanding directory work');
    await page.evaluate(() => { window.archivedTopic = false; window.releaseList(); });
    await page.locator('nav[aria-busy="true"]').waitFor({ state: 'detached' });
    assert.equal(await countTopicReads(), beforeBurst + 2, 'the replacement mount verifies its own current directory');
    await page.evaluate(() => {
      window.heldList = new Promise(resolve => { window.releaseList = resolve; });
      window.remountSidebar('agent:main:primary');
    });
    await page.waitForFunction(count => window.calls.filter(([name]) => name.endsWith('topics.list')).length === count + 3, beforeBurst);
    const deadlines = await page.evaluate(async () => {
      const original = window.setTimeout;
      let waits = 0;
      window.setTimeout = (fn, ms, ...args) => {
        if (ms === 250) waits++;
        return original(fn, ms, ...args);
      };
      try {
        window.holdHostIdle();
        window.remountSidebar('agent:main:linked');
        window.releaseHostIdle();
        await Promise.resolve();
        window.toggleRosterPage();
        window.toggleRosterPage();
        return waits;
      } finally { window.setTimeout = original; }
    });
    assert.equal(deadlines, 1, 'passive updates share the retired request deadline');
    await page.locator('nav[aria-busy="true"]').waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await countTopicReads(), beforeBurst + 4, 'a lost response cannot strand a new mount');
    await page.evaluate(() => { window.releaseList(); window.closeSidebar(); });
  } finally {
    await browser?.close();
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  }
});

test('General only reads opened Topic categories and ignores expired reads', { timeout: 90_000 }, async () => {
  const files = new Set((await build()).files.map(file => file.path));
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
  try {
    for (const width of [1440, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: width === 360 });
      page.setDefaultTimeout(5000);
      await page.route('**/*', route => {
        const { origin, pathname } = new URL(route.request().url());
        if (origin !== 'https://fictional.invalid') return route.abort();
        if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main></main><input aria-label="Outside composer">' });
        if (!files.has(pathname.slice(1)) || !pathname.endsWith('.mjs')) return route.abort();
        return route.fulfill({ contentType: 'text/javascript', path: path.join(distRoot, pathname.slice(1)) });
      });
      await page.goto('https://fictional.invalid');
      await page.evaluate(async () => {
        const { default: plugin } = await import('/native-ui/entry.mjs');
        const signal = new AbortController().signal;
        const activeGroups = { project: [], area: [], resource: [] };
        for (let i = 0; i < 40; i++) {
          const paraCategory = i < 10 ? 'project' : 'area';
          activeGroups[paraCategory].push({ topicId: 't' + i, name: i === 2 ? 'Fictional' + 'Project'.repeat(12) : 'Topic ' + i, lifecycle: 'active', paraCategory, usable: true, revision: 1 });
        }
        const hold = new Promise(resolve => { window.release = resolve; });
        window.reads = [];
        const host = {
          signal, connection: { connected: true, canRead: true, canWrite: false }, sessions: {}, subscribe: () => () => {}, redact: text => text,
          ui: { registerReplacement(spec) { if (spec.id === 'topic-sidebar') window.mount = spec.mount; return () => {}; },
            registerPage: () => () => {}, registerNavigation: () => () => {}, selectReplacement() {} },
          async request(method, { topicId }) {
            window.reads.push([method, topicId]);
            if (method.endsWith('topics.list')) return { result: { activeGroups } };
            if (method.endsWith('histories.list')) return { result: { histories: [] } };
            if (method.endsWith('sessions.browse')) {
              if (topicId === 't1') throw new Error('Fictional refusal');
              if (topicId === 't11' && window.holdAreas) await hold;
              return { result: { topicId, conversations: [{ sessionId: topicId, referenceId: 'r-' + topicId, status: 'open', isPrimary: true }] } };
            }
            throw new Error('Unexpected call');
          }
        };
        plugin.activate(host);
        const context = { host, signal, presented: true, props: { sessionKey: 'agent:main:main', mainSessionKey: 'agent:main:main', sessions: [] }, mountDefault() {} };
        const view = window.mount(document.querySelector('main'), context);
        window.revoke = () => { host.connection.canRead = false; view.update(context); };
        window.reconnect = () => {
          host.connection.canRead = true;
          view.update({ ...context, props: { ...context.props, sessionKey: 'agent:main:deep', sessions: [{ key: 'agent:main:deep', sessionId: 't22' }] } });
        };
      });
      const reads = () => page.evaluate(() => window.reads);
      await page.locator('nav[aria-busy]').waitFor({ state: 'detached' });
      assert.deepEqual(await reads(), [['command-center.v1.topics.list', undefined]]);
      const projects = page.getByRole('button', { name: 'Projects', exact: true });
      await projects.press('Enter');
      await page.getByRole('button', { name: 'Topic 1 · unavailable' }).waitFor();
      assert.equal(await projects.evaluate(node => document.activeElement === node), true);
      await page.getByRole('button', { name: 'Topic 0', exact: true }).press('Enter');
      await page.getByRole('button', { name: 'Main', exact: true }).waitFor();
      if (width === 360) {
        await page.locator('summary[aria-label="Topic options"]').tap();
        const sizes = await page.locator('.topic-sidebar :is(button,summary,select):visible').evaluateAll(controls =>
          controls.map(control => [control.offsetWidth, control.offsetHeight, control.scrollWidth - control.clientWidth, control.scrollHeight - control.clientHeight]));
        assert.ok(sizes.length > 10);
        assert.ok(sizes.every(([w, h, dx, dy]) => w >= 44 && h >= 44 && dx <= 1 && dy <= 1), JSON.stringify(sizes));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.keyboard.press('Escape');
      }
      await projects.press('Enter');
      await projects.press('Enter');
      const observed = await reads();
      assert.equal(observed.length, 21);
      for (const method of ['sessions.browse', 'histories.list']) {
        assert.deepEqual(observed.filter(([name]) => name.endsWith(method)).map(([, id]) => id), Array.from({ length: 10 }, (_, i) => 't' + i));
      }
      await page.evaluate(() => { window.holdAreas = true; });
      const areas = page.getByRole('button', { name: 'Areas', exact: true });
      await areas.press('Enter');
      await areas.press('Enter');
      await areas.press('Enter');
      const complete = await reads();
      assert.equal(complete.length, 81);
      for (const method of ['sessions.browse', 'histories.list']) {
        assert.deepEqual(complete.filter(([name]) => name.endsWith(method)).map(([, id]) => id), Array.from({ length: 40 }, (_, i) => 't' + i));
      }
      await areas.press('Enter');
      assert.equal(await areas.getAttribute('aria-expanded'), 'false');
      await page.evaluate(async () => { window.revoke(); window.release(); await new Promise(resolve => requestAnimationFrame(resolve)); });
      assert.equal(await page.locator('[data-topic-id]').count(), 0);
      await page.evaluate(() => window.reconnect());
      const selected = page.locator('[data-topic-id="t22"] button[aria-current="page"]');
      await selected.waitFor();
      assert.equal(await selected.textContent(), 'Main');
      assert.equal(await areas.getAttribute('aria-expanded'), 'true');
      await page.close();
    }
  } finally { await browser.close(); }
});
