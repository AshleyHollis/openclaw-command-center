import assert from 'node:assert/strict';
import test from 'node:test';
import { corpus } from './fixtures/ingestion/generate.mjs';

for (const [profile, count] of [['pilot', 25], ['scale', 1025]]) {
  test(profile + ' preserves identities, coverage and snapshot differences', () => {
    const first = corpus(profile, 7, 1);
    const next = corpus(profile, 7, 2);
    for (const { conversations, mailbox, files, manifest } of [first, next]) {
      assert.equal(conversations.length, count);
      assert.equal(mailbox.length, 3);
      assert.equal(manifest.expected.length, count + 3);
      const records = new Map([...conversations, ...mailbox].map(record => [record.id, record]));
      assert.equal(records.size, count + 3);
      assert.equal(new Set(manifest.expected.map(row => row.id)).size, count + 3);
      assert.equal(manifest.expected.filter(row => row.hold).length, 5);
      for (const row of manifest.expected) {
        const record = records.get(row.id);
        assert.ok(record && row.forbidden);
        if (row.provider === 'chatgpt') {
          assert.equal(row.archive, record.is_archived ?? 'unknown');
          assert.equal(row.selected, record.current_node);
          if (row.hold || row.outcome === 'zero') assert.deepEqual(row.citations, []);
          else assert.ok(record.mapping[row.citations[0]]?.message);
        } else assert.deepEqual(row.citations, [record.id]);
      }
      assert.equal(new Set(Object.values(files)).size, 1);
      assert.equal(Object.keys(files).length, 2);
      assert.equal(files['missing.txt'], undefined);
      assert.equal(manifest.expected[13].outcome, 'hold:evidence');
      assert.equal(manifest.expected[13].forbidden, '75 shells');
      assert.ok(mailbox.every(row => row.from.endsWith('@example.invalid')));
    }
    const identity = snapshot => new Map(snapshot.conversations.map(item => [item.id, JSON.stringify(item)]));
    const a = identity(first), b = identity(next);
    const delta = next.manifest.delta;
    assert.deepEqual([...a.keys()].filter(id => !b.has(id)), [delta.omitted]);
    assert.deepEqual([...b.keys()].filter(id => !a.has(id)), [delta.added]);
    assert.deepEqual([...a.keys()].filter(id => b.has(id) && a.get(id) !== b.get(id)), [delta.changed]);
    assert.equal(next.manifest.expected[3].revision, 2);
    assert.deepEqual(first, corpus(profile, 7, 1));
    assert.notEqual(first.conversations[0].id, corpus(profile, 8, 1).conversations[0].id);
  });
}
