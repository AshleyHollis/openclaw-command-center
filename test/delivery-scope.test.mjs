import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryScope } from '../scripts/delivery-scope.mjs';

const push = { GITHUB_EVENT_NAME: 'push', BASE_SHA: 'a'.repeat(40), HEAD_SHA: 'b'.repeat(40) };
const pr = { ...push, GITHUB_EVENT_NAME: 'pull_request' };
const app = 'host=false\napp=true\n';
const host = 'host=true\napp=false\n';
const both = 'host=true\napp=true\n';
const changed = (...paths) => deliveryScope(push, () => Buffer.from(paths.join('\0') + '\0'));

test('only the Finances presentation allowlist can skip the host', () => {
  const files = ['src/main.tsx', 'src/charts/forecast.ts', 'index.html', 'package.json',
    'package-lock.json', 'vite.config.mjs', 'tsconfig.json', 'journey.mjs', 'README.md'];
  assert.equal(changed(...files.map(file => 'apps/finances/' + file)), app);
  assert.equal(changed('src/plugin.mjs', 'README.md', 'package-lock.json'), host);
  assert.equal(changed('apps/finances/src/row\nhost=true.ts', 'apps/finances/src/名.ts'), app);
  assert.equal(changed('apps/finances/src/main.tsx', 'src/plugin.mjs'), both);
  assert.equal(changed('src/plugin.mjs', 'apps/finances/src/main.tsx'), both);
});

test('a new Gateway compatibility tuple qualifies the hosted app on the new pair', () => {
  for (const event of [pr, push]) {
    assert.equal(deliveryScope(event, () => Buffer.from('src/compatibility-tuple.json\0')), both);
  }
  assert.equal(changed('package.json', 'package-lock.json', 'src/compatibility-tuple.json'), both);
});

test('delivery, routing and unknown Finances paths require both lanes', () => {
  for (const path of [
    'apps/finances/release.mjs', 'apps/finances/release.test.mjs', 'apps/hosting/server.mjs',
    '.github/workflows/package-candidate.yml', 'scripts/delivery-scope.mjs',
    'test/delivery-scope.test.mjs', 'apps/finances/src-old/f.ts', 'apps/finances/src',
    'apps/finances/README.md.bak', 'apps/finances/src/../release.mjs',
  ]) assert.equal(changed(path), both, path);
});

test('a host change beyond the first 300 app paths still selects host checks', () => {
  const paths = Array.from({ length: 305 }, (_, i) => 'apps/finances/src/chart-' + i + '.ts');
  assert.equal(changed(...paths), app);
  assert.equal(changed(...paths, 'src/plugin.mjs'), both);
});

test('PR compares the merge base and push compares both tips, including deletions and both sides of moves', () => {
  for (const [event, range] of [
    [pr, ['--merge-base', push.BASE_SHA, push.HEAD_SHA]],
    [push, [push.BASE_SHA + '..' + push.HEAD_SHA]],
  ]) {
    let args;
    const scope = deliveryScope(event, input => {
      args = input;
      return Buffer.from('src/removed.mjs\0apps/finances/src/moved.ts\0');
    });
    assert.equal(scope, both);
    assert.deepEqual(args.slice(0, 4), ['diff', '--name-only', '-z', '--no-renames']);
    assert.deepEqual(args.slice(-range.length - 1), [...range, '--']);
  }
  assert.equal(changed('src/deleted.mjs'), host);
  assert.equal(changed('apps/finances/src/deleted.ts'), app);
  assert.equal(changed('apps/finances/src/old.ts', 'apps/finances/src/new.ts'), app);
});

test('manual or unknown events and unavailable revisions never run a partial diff', () => {
  for (const overrides of [
    { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_EVENT_NAME: 'unknown' },
    { BASE_SHA: '0'.repeat(40) }, { BASE_SHA: undefined }, { HEAD_SHA: '--stat' },
  ]) {
    let called = false;
    assert.equal(deliveryScope({ ...push, ...overrides }, () => { called = true; }), both);
    assert.equal(called, false);
  }
});

test('failed, empty, truncated or undecodable diffs run both lanes', () => {
  assert.equal(deliveryScope(pr, () => { throw new Error('multiple merge bases'); }), both);
  for (const bytes of [Buffer.alloc(0), Buffer.from('apps/finances/src/new.ts'),
    Buffer.from('apps/finances/src/new.ts\0\0'), Buffer.from([255, 0])]) {
    assert.equal(deliveryScope(push, () => bytes), both);
  }
});
