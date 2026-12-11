import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { openNativeSessionRoster, rememberNativeScaleNotePage } from './support/first-live-native-scale.mjs';
import { nativeScaleHistorySampleOffsets, nativeScaleHistorySourceStart } from './support/first-live-native-bootstrap.mjs';

// The native roster route must stay on the authenticated Control UI origin.
function navigation({ failure } = {}) {
  const events = [];
  let url = 'https://gateway.fictional.test/chat';
  const roster = { waitFor: async () => events.push('roster-ready') };
  const page = {
    url: () => url,
    async goto(destination) {
      if (failure) throw failure;
      url = destination;
      events.push(url);
    },
    async waitForURL(match) { assert.ok(match(new URL(url))); },
    locator(selector) {
      assert.equal(selector, 'openclaw-sessions-page');
      return roster;
    }
  };
  return { page, roster, events };
}

test('opens the native Sessions roster from the authenticated Control UI origin', async () => {
  const state = navigation();
  assert.equal(await openNativeSessionRoster(state.page), state.roster);
  assert.deepEqual(state.events, ['https://gateway.fictional.test/sessions', 'roster-ready']);
});

test('a failed native route does not report roster readiness', async () => {
  const failure = new Error('Fictional native route unavailable');
  const state = navigation({ failure });
  await assert.rejects(openNativeSessionRoster(state.page), error => error === failure);
  assert.deepEqual(state.events, []);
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
