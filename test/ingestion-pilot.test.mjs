import test from 'node:test';
import assert from 'node:assert/strict';
import { corpus } from './fixtures/ingestion/generate.mjs';
import { observe, compare, report } from './fixtures/ingestion/pilot.mjs';

const a = observe(corpus('pilot', 7, 1));
const b = observe(corpus('pilot', 7, 2));

test('both input tables are reproducible and do not claim that reference answers were verified', () => {
  const text = report();
  assert.equal(text, report());
  assert.equal(text.match(/^\| paper-7-/gmu).length, 56);
  assert.match(text, /not run/u);
  for (const rows of [a, b]) {
    assert.equal(rows.filter(row => row.provider === 'mail').length, 3);
    assert.deepEqual(rows.flatMap(row => row.gaps ?? []), ['parent', 'file', 'malformed']);
    const files = rows.flatMap(row => row.attachments);
    assert.deepEqual(files.filter(f => !f.available).map(f => f.id), ['missing.txt']);
    assert.equal(new Set(files.filter(f => f.available).map(f => f.id)).size, 2);
    assert.equal(new Set(files.filter(f => f.available).map(f => f.digest)).size, 1);
  }
});

test('duplicate and reordered observations converge without inferring absence from a partial read', () => {
  const replay = compare(a, [...a.toReversed(), a[0], a.at(-1)]);
  assert.equal(replay.unchanged.length, 28);
  const full = compare(a, b, { complete: true });
  assert.equal(full.unchanged.length, 26);
  assert.deepEqual(full.added, ['paper-7-25']);
  assert.deepEqual(full.revised, ['paper-7-3']);
  assert.deepEqual(full.omitted, ['paper-7-24']);
  assert.deepEqual(full.unknown, []);
  const partial = compare(a, b.slice(1));
  assert.deepEqual(partial.omitted, []);
  assert.deepEqual(partial.unknown, ['paper-7-0', 'paper-7-24']);
  assert.deepEqual(compare(a, [...b.toReversed(), b[0]], { complete: true }), full);
  assert.equal(Object.values(full).flat().length, 29);
});

test('a scope change, conflicting copy or changed attachment cannot silently pass as a replay', () => {
  for (const field of ['grantScope', 'account', 'collection']) {
    assert.throws(() => compare(a, a.map(row => ({ ...row, [field]: 'other' })), { complete: true }),
      /Incomparable/u);
  }
  assert.throws(() => compare(a, [...b, a[3]]), /Conflicting/u);
  const changed = structuredClone(b);
  changed[12].attachments[0].digest = 'a'.repeat(64);
  assert.throws(() => compare(a, changed), /Changed attachment evidence/u);
});
