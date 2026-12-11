import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { openNativeSessionRoster, rememberNativeScaleNotePage } from './support/first-live-native-scale.mjs';
import { nativeScaleHistorySampleOffsets, nativeScaleHistorySourceStart } from './support/first-live-native-bootstrap.mjs';

// Route orchestration only. The installed scale journey independently exercises
// the native roster and its real pagination controls.
function navigation({ failure } = {}) {
  const events = [];
  const origin = 'http://127.0.0.1:18789';
  const roster = { waitFor: async () => events.push('roster-ready') };
  const page = {
    url: () => origin + '/plugin?plugin=command-center&id=topic',
    async goto(destination) {
      assert.equal(destination, origin + '/sessions');
      events.push('sessions-route');
      if (failure) throw failure;
    },
    async waitForURL(matches) {
      assert.equal(matches(new URL(origin + '/sessions')), true);
      assert.equal(matches(new URL(origin + '/chat')), false);
      events.push('route-ready');
    },
    locator(selector) {
      assert.equal(selector, 'openclaw-sessions-page');
      return roster;
    }
  };
  return { page, roster, events };
}

test('opens the same-origin native Sessions route and waits for the roster', async () => {
  const state = navigation();
  assert.equal(await openNativeSessionRoster(state.page), state.roster);
  assert.deepEqual(state.events, ['sessions-route', 'route-ready', 'roster-ready']);
});

test('a failed native Sessions navigation stops before waiting for roster evidence', async () => {
  const failure = new Error('Fictional native Sessions route unavailable');
  const state = navigation({ failure });
  await assert.rejects(openNativeSessionRoster(state.page), error => error === failure);
  assert.deepEqual(state.events, ['sessions-route']);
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
