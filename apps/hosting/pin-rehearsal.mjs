import assert from 'node:assert/strict';

const key = 'ui.railShortcuts';
const hasPin = entries => Array.isArray(entries?.[key]) && entries[key].includes('portal:cash-lab');

// Frame text (including parser errors) can contain private launch details.
function frame(payload) {
  try { return JSON.parse(payload); } catch { return null; }
}

// The native rail is optimistic. Observe the actual mutation on the portal
// page's socket before the click so even a synchronous reply is captured.
function observeSave(page) {
  const { promise, resolve } = Promise.withResolvers();
  let armed = false;
  let sent = false;
  page.on('websocket', socket => {
    socket.on('framesent', ({ payload }) => {
      if (!armed || sent || typeof payload !== 'string' || !payload.includes('users.prefs.set')) return;
      const request = frame(payload);
      if (request?.type !== 'req' || request.method !== 'users.prefs.set' ||
          typeof request.id !== 'string' || !hasPin(request.params?.entries)) return;
      const { id } = request;
      sent = true;
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string' || !payload.includes(id)) return;
        const response = frame(payload);
        if (response?.type !== 'res' || response.id !== id) return;
        resolve(response.ok === true ? response.payload?.status : 'rejected');
      });
    });
  });
  return {
    arm() { armed = true; },
    async wait() {
      const timer = setTimeout(() => resolve(sent ? 'unacknowledged' : 'unsent'), 10_000);
      try { return await promise; }
      finally { clearTimeout(timer); }
    }
  };
}

export async function reopenPin({ initial, page, entry, open, rpc, progress }) {
  if (initial) {
    progress('create pin');
    const save = observeSave(page);
    await open('/portals?portal=cash-lab');
    const toggle = page.locator('button.portals-preview__pin');
    await toggle.waitFor();
    assert.ok(!await toggle.evaluate(el => el.classList.contains('portals-preview__pin--pinned')));
    save.arm();
    await toggle.click();
    await entry.waitFor();
    progress('pin write');
    const status = await save.wait();
    if (status !== 'ok') {
      const reason = ['conflict', 'unacknowledged', 'unsent'].includes(status) ? status : 'rejected';
      progress('pin write ' + reason);
      assert.fail('Pin write did not complete');
    }
  }
  progress('pin readback');
  const saved = await rpc('users.prefs.get', { keys: [key] });
  assert.ok(saved?.status === 'ok' && hasPin(saved.entries));
  progress('open chat');
  await open('/chat');
  progress('reopen pin');
  await entry.waitFor();
}
