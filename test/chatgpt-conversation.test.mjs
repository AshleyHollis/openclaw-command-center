import assert from 'node:assert/strict';
import test from 'node:test';
import { corpus } from './fixtures/ingestion/generate.mjs';
import { chat, identity } from './fixtures/ingestion/source.mjs';

const { conversations, files } = corpus();
const project = row => chat('demo', Buffer.from(JSON.stringify(row)), files);
const roundTrip = value => JSON.parse(JSON.stringify(value));

test('order and citation targets are independent of mapping object order', () => {
  const example = structuredClone(conversations[0]);
  const before = project(example);
  const [first, second, last] = Object.keys(example.mapping);
  example.mapping = Object.fromEntries(Object.entries(example.mapping).reverse());
  const after = roundTrip(project(example));
  assert.equal(after.revision, before.revision);
  assert.notEqual(after.sourceHash, before.sourceHash);
  assert.deepEqual(after.lineage.path, [first, second, last]);
  assert.deepEqual(after.lineage.messages.map(m => m.id), [first, second, last]);
  assert.deepEqual(after.lineage.messages.map(m => m.actor), ['user', 'assistant', 'user']);
  assert.deepEqual(after.lineage.messages[2].parts, [{ index: 0, text: 'No red. Keep blue.' }]);
  assert.equal(after.lineage.messages[2].messageId, last);
  assert.deepEqual(identity(after), identity(before));
  const alternate = project(conversations[5]);
  assert.deepEqual(alternate.lineage.messages.map(m => m.selected), [true, false, true]);
  assert.equal(alternate.lineage.messages[1].parts[0].text, 'Cotton');
  assert.equal(alternate.lineage.messages[2].actor, 'assistant');
  assert.equal(alternate.lineage.messages[2].parts[0].text, 'Linen');
});

test('keeps explicit offsets and uncertainty, and reports the unsupported part index', () => {
  const example = structuredClone(conversations[3]);
  const message = example.mapping[example.current_node].message;
  message.create_time = '2031-01-10T12:00:30.123+10:00';
  delete message.author;
  delete example.is_archived;
  message.content.parts = ['One', { untrusted: 'not a command' }, 'Three'];
  const item = roundTrip(project(example));
  assert.equal(item.time, message.create_time);
  assert.equal(item.precision, 'fractional-second');
  assert.equal(item.archive, 'unknown');
  assert.equal(item.project, null);
  assert.equal(item.actor, null);
  assert.equal(item.coverage, 'partial');
  assert.ok(item.gaps.includes('unsupported-part'));
  const [entry] = item.lineage.messages;
  assert.deepEqual(entry.parts, [{ index: 0, text: 'One' }, { index: 2, text: 'Three' }]);
  assert.deepEqual(entry.unsupported, [1]);
  assert.equal(JSON.stringify(item).includes('not a command'), false);
});

test('never substitutes the first branch, including a cycle outside the selected path', () => {
  const example = structuredClone(conversations[5]);
  const [root, other, selected] = Object.keys(example.mapping);
  example.mapping[other].parent = other;
  const cyclic = project(example);
  assert.ok(cyclic.gaps.includes('cycle'));
  assert.deepEqual(cyclic.lineage.path, [root, selected]);
  example.current_node = null;
  const ambiguous = project(example);
  assert.ok(ambiguous.gaps.includes('unselected'));
  assert.deepEqual(ambiguous.lineage.path, []);
  assert.ok(ambiguous.lineage.messages.every(m => !m.selected));
  example.current_node = other;
  assert.deepEqual(project(example).lineage.path, []);
  example.current_node = 'missing';
  assert.deepEqual(project(example).lineage.path, []);
  assert.deepEqual(project(conversations[7]).lineage.path, []);
});

test('distinguishes null placeholders, missing messages and conflicting citation IDs', () => {
  const row = structuredClone(conversations[0]);
  const [first, second, third] = Object.keys(row.mapping);
  row.mapping[first].message = null;
  assert.deepEqual(project(row).gaps, []);
  assert.equal(project(row).lineage.messages[0].messageId, null);
  delete row.mapping[first].message;
  assert.ok(project(row).gaps.includes('malformed'));
  row.mapping[third].message.id = second;
  const conflict = project(row);
  assert.ok(conflict.gaps.includes('identity'));
  assert.deepEqual(conflict.lineage.path, []);
});

test('refuses invalid source identity, malformed bytes and oversized records before projection', () => {
  const row = conversations[2];
  assert.throws(() => project({ ...row, id: '' }), /Invalid/);
  assert.throws(() => project({ ...row, mapping: [] }), /Invalid/);
  assert.throws(() => chat('', JSON.stringify(row), files), /Invalid/);
  assert.throws(() => chat('demo', Buffer.from([0xff, 0xfd]), files), /Invalid/);
  assert.throws(() => chat('demo', Buffer.alloc(512 * 1024 + 1), files), /Invalid/);
});

test('an empty export cannot claim a missing tip; the byte limit is inclusive', () => {
  const row = { id: 'empty', current_node: null, mapping: {} };
  assert.equal(project(row).coverage, 'empty');
  assert.deepEqual(project({ ...row, current_node: 'missing' }).gaps, ['unselected']);
  assert.throws(() => project({ ...row, conversation_id: 'different' }), /Invalid/);
  assert.equal(chat('demo', JSON.stringify(row).padEnd(512 * 1024), files).coverage, 'empty');
});

test('all records replay deterministically and retain the same citations on both scale snapshots', () => {
  for (const snapshot of [1, 2]) {
    const { conversations: rows, manifest } = corpus('scale', 7, snapshot);
    const expected = manifest.expected.filter(row => row.provider === 'chatgpt');
    assert.equal(rows.length, 1025);
    for (const [index, row] of rows.entries()) {
      const item = roundTrip(project(row));
      assert.deepEqual(item, project(row));
      assert.equal(item.original, expected[index].id);
      assert.equal(item.lineage.branch, expected[index].selected);
      for (const id of expected[index].citations) {
        const target = item.lineage.messages.filter(m => m.id === id && m.selected);
        assert.equal(target.length, 1);
        assert.equal(target[0].messageId, id);
      }
    }
  }
});

for (const [name, input] of [
  ['repeated source ID', '{"id":"a","id":"b","mapping":{}}'],
  ['escaped nested key', '{"id":"a","mapping":{},"meta":[{"key":1,"\\u006bey":2}]}'],
  ['repeated branch', '{"id":"a","mapping":{"m":null,"m":{"id":"m","parent":null,"message":null}}}'],
  ['overflowing number', '{"id":"a","mapping":{},"meta":[1e999]}']
]) {
  test('rejects ambiguous provenance before revision hashing: ' + name, () => {
    assert.throws(() => chat('demo', input, files), { name: 'TypeError', message: 'Invalid offline conversation record' });
  });
}

test('quoted syntax and repeated keys in distinct objects do not collide', () => {
  const row = { id: 'a', mapping: {}, note: 'a\\"b : {"id":"c"}', extra: [{ id: 1 }, { id: 2 }] };
  assert.equal(project(row).coverage, 'empty');
  assert.equal(project({ ...row, note: ':'.repeat(490_000) }).original, 'a');
});

test('keeps source times verbatim but only claims precision for real wall times with offsets', () => {
  const row = structuredClone(conversations[3]);
  for (const [value, precision] of [
    ['2026-02-30T01:02:03Z', 'unknown'],
    ['2026-01-10T24:00:00Z', 'unknown'],
    ['2026-01-10T00:01:02', 'unknown'],
    ['2026-01-10T01:02:03+23:60', 'unknown'],
    ['2024-02-29T23:59:59-07:00', 'second'],
    ['2024-02-29T00:00:00.125+14:00', 'fractional-second']
  ]) {
    row.mapping[row.current_node].message.create_time = value;
    const item = project(row);
    assert.equal(item.time, value);
    assert.equal(item.precision, precision, value);
  }
});
