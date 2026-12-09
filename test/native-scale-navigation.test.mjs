import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { openNativeSessionRoster, rememberNativeScaleNotePage } from './support/first-live-native-scale.mjs';
import { nativeScaleHistorySampleOffsets, nativeScaleHistorySourceStart } from './support/first-live-native-bootstrap.mjs';

// Locator orchestration only; the real-host roster-only diagnostic exercises
// the same helper against the actual native sidebar and authenticated host.
function navigation({ collapsed = false, inSessions = false, failure } = {}) {
  const events = [];
  let visible = inSessions && !collapsed;
  let menuOpen = false;
  const expand = {
    isVisible: async () => collapsed,
    click: async () => { events.push('expand'); visible = inSessions; }
  };
  const roster = { waitFor: async () => events.push('roster-ready') };
  const sidebar = {
    locator(selector) {
      assert.equal(selector, '.sidebar-session-toolbar');
      return { getByRole(role, { name }) {
        assert.equal(role, 'button');
        assert.match('Filter & sort · Active', name);
        return {
          isVisible: async () => visible,
          click: async () => {
            assert.equal(visible, true);
            events.push('menu');
            if (failure) throw failure;
            menuOpen = true;
          }
        };
      } };
    },
    getByRole(role, options) {
      assert.deepEqual([role, options], ['button', { name: 'Sessions', exact: true }]);
      return { click: async () => { events.push('sessions-view'); visible = true; } };
    }
  };
  const page = {
    locator(selector) {
      if (selector === 'openclaw-app-sidebar') return sidebar;
      assert.equal(selector, 'openclaw-sessions-page');
      return roster;
    },
    getByRole(role, options) {
      if (role === 'button') {
        assert.deepEqual(options, { name: 'Expand sidebar', exact: true });
        return expand;
      }
      assert.deepEqual([role, options], ['link', { name: 'View all sessions', exact: true }]);
      return { click: async () => { assert.equal(menuOpen, true); events.push('sessions-link'); } };
    }
  };
  return { page, roster, events };
}

test('opens the sidebar and switches to the native Sessions toolbar before opening the roster', async () => {
  const state = navigation({ collapsed: true });
  assert.equal(await openNativeSessionRoster(state.page), state.roster);
  assert.deepEqual(state.events, ['expand', 'sessions-view', 'menu', 'sessions-link', 'roster-ready']);
});

test('uses the visible native toolbar when the Sessions view is already open', async () => {
  const state = navigation({ inSessions: true });
  await openNativeSessionRoster(state.page);
  assert.deepEqual(state.events, ['menu', 'sessions-link', 'roster-ready']);
});

test('unavailable native menu fails without a route or permission bypass', async () => {
  const failure = new Error('Fictional native menu unavailable');
  const state = navigation({ failure });
  await assert.rejects(openNativeSessionRoster(state.page), error => error === failure);
  assert.deepEqual(state.events, ['sessions-view', 'menu']);
});

test('retains every observed scale Note page when responses race ahead of UI assertions', () => {
  const pages = new Map();
  assert.equal(rememberNativeScaleNotePage(pages, { topicId: 'fictional-topic', offset: 0 }, { offset: 0, total: 5_000 }), true);
  assert.equal(rememberNativeScaleNotePage(pages, { topicId: 'fictional-topic', offset: 50 }, { offset: 50, total: 5_000 }), true);
  assert.equal(pages.get(0).value.offset, 0);
  assert.equal(pages.get(50).value.offset, 50);
  assert.equal(rememberNativeScaleNotePage(pages, { topicId: 'fictional-topic', offset: -1 }, {}), false);
});

test('samples scale history across the exact 5,000-message corpus without walking every page', () => {
  const sampled = nativeScaleHistorySampleOffsets.flatMap(offset => {
    const start = nativeScaleHistorySourceStart(5_000, offset, 200);
    return Array.from({ length: 200 }, (_, index) => start + index);
  });
  assert.equal(sampled.length, 1_000);
  assert.equal(new Set(sampled).size, sampled.length);
  assert.equal(Math.min(...sampled), 0);
  assert.equal(Math.max(...sampled), 4_999);
  assert.deepEqual(nativeScaleHistorySampleOffsets, [0, 1_200, 2_400, 3_600, 4_800]);
});

for (const refusal of ['capture', 'unsealed']) {
  test(`scale diagnostic refuses ${refusal} before opening a host or browser`, () => {
    const env = { ...process.env };
    delete env.COMMAND_CENTER_CAPTURE_PERFORMANCE_BASELINE;
    delete env.COMMAND_CENTER_SEALED_CANDIDATE;
    delete env.COMMAND_CENTER_ISOLATED_HOST;
    if (refusal === 'capture') {
      env.COMMAND_CENTER_CAPTURE_PERFORMANCE_BASELINE = '1';
      env.COMMAND_CENTER_SEALED_CANDIDATE = '1';
    }
    const result = spawnSync(process.execPath, ['scripts/diagnose-native-scale.mjs'], {
      env, encoding: 'utf8', timeout: 10_000
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AssertionError/);
    assert.match(result.stderr, refusal === 'capture' ? /Scale diagnostics cannot capture a performance baseline/ : /Scale diagnostics require a sealed candidate/);
    assert.equal(result.stdout, '');
  });
}
