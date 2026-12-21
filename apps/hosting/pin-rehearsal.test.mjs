import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { reopenPin } from './pin-rehearsal.mjs';

const entries = { 'ui.railShortcuts': ['route:usage', 'portal:cash-lab'] };

function trial({ initial = true, saved = entries } = {}) {
  const page = new EventEmitter();
  const socket = new EventEmitter();
  const calls = [];
  let stage;
  const toggle = {
    waitFor: async () => {},
    evaluate: async () => false,
    click: async () => { calls.push('click'); }
  };
  page.locator = () => toggle;
  const result = reopenPin({
    initial, page,
    progress: name => { stage = name; },
    entry: { waitFor: async () => { calls.push('visible'); } },
    open: async path => {
      calls.push(path);
      if (path === '/portals?portal=cash-lab') page.emit('websocket', socket);
    },
    rpc: async (method, params) => {
      assert.equal(method, 'users.prefs.get');
      assert.deepEqual(params, { keys: ['ui.railShortcuts'] });
      calls.push('readback');
      return { status: 'ok', entries: saved };
    }
  });
  const request = (id, value = entries) => socket.emit('framesent', {
    payload: JSON.stringify({ type: 'req', method: 'users.prefs.set', id, params: { entries: value } })
  });
  const reply = (id, status, target = socket) => target.emit('framereceived', {
    payload: JSON.stringify({ type: 'res', id, ok: true, payload: { status } })
  });
  return { page, calls, request, reply, result, stage: () => stage };
}

test('the optimistic link cannot interrupt a delayed write or accept an unrelated reply', async () => {
  const t = trial();
  await setImmediate();
  const pending = ['/portals?portal=cash-lab', 'click', 'visible'];
  assert.deepEqual(t.calls, pending);
  t.request('other', { 'ui.railShortcuts': ['portal:other'] });
  t.reply('other', 'ok');
  t.request('pin');
  const other = new EventEmitter();
  t.page.emit('websocket', other);
  t.reply('pin', 'ok', other);
  t.reply('unrelated', 'ok');
  await setImmediate();
  assert.deepEqual(t.calls, pending);
  t.reply('pin', 'ok');
  await t.result;
  assert.deepEqual(t.calls, [...pending, 'readback', '/chat', 'visible']);
});

test('a transport success carrying a write conflict fails before leaving the page', async () => {
  const t = trial();
  await setImmediate();
  t.request('pin');
  t.reply('pin', 'conflict');
  await assert.rejects(t.result);
  assert.equal(t.stage(), 'pin write conflict');
  assert.ok(!t.calls.includes('/chat'));
});

test('a missing acknowledgement fails within the bound and does not retry the click', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const t = trial();
  await setImmediate();
  t.request('pin');
  context.mock.timers.tick(10_000);
  await assert.rejects(t.result);
  assert.equal(t.stage(), 'pin write unacknowledged');
  assert.deepEqual(t.calls, ['/portals?portal=cash-lab', 'click', 'visible']);
});

test('an acknowledged pin missing from the fresh profile readback still fails', async () => {
  const t = trial({ saved: { 'ui.railShortcuts': ['portal:other'] } });
  await setImmediate();
  t.request('pin');
  t.reply('pin', 'ok');
  await assert.rejects(t.result);
  assert.equal(t.stage(), 'pin readback');
  assert.ok(!t.calls.includes('/chat'));
});

test('later phases read the saved preference and reopen the visible link without pinning again', async () => {
  const t = trial({ initial: false });
  await t.result;
  assert.deepEqual(t.calls, ['readback', '/chat', 'visible']);
});
