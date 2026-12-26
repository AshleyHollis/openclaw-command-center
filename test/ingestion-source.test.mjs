import test from 'node:test';
import assert from 'node:assert/strict';
import { corpus } from './fixtures/ingestion/generate.mjs';
import { chat, identity, mail } from './fixtures/ingestion/source.mjs';

const { conversations, mailbox, files } = corpus();
const project = (row, account = 'paper') => chat(account, JSON.stringify(row), files);

for (const [provider, read] of [
  ['mail', account => mail(account, mailbox[0])],
  ['chatgpt', account => project(conversations[0], account)]
]) {
  test(provider + ' retains provenance across replay without making a read grant', () => {
    const item = read('first');
    assert.deepEqual(JSON.parse(JSON.stringify(item)), read('first'));
    assert.notEqual(identity(item).sourceExternalId, identity(read('second')).sourceExternalId);
    assert.notEqual(identity(item).sourceExternalId, identity({ ...item, collection: 'other' }).sourceExternalId);
    assert.deepEqual(identity({ ...item, grantScope: 'revoked' }), identity(item));
    assert.equal(item.precision, 'second');
    assert.ok(item.time && item.actor && item.grantScope);
    assert.throws(() => identity({ ...item, account: '' }), /Incomplete/);
    if (provider === 'mail') {
      assert.equal(item.lineage.thread, mailbox[0].thread);
      assert.equal(item.time, mailbox[0].sent);
      assert.notEqual(identity(item).sourceExternalId, identity(mail('first', mailbox[1])).sourceExternalId);
    }
  });
}

test('all 25 records preserve selected citations, archive state and changed snapshot identity', () => {
  const revisions = [];
  for (const snapshot of [1, 2]) {
    const { conversations: rows, manifest } = corpus('pilot', 7, snapshot);
    const mapped = rows.map(row => project(row));
    const byId = new Map(mapped.map(item => [item.original, item]));
    assert.equal(byId.size, 25);
    for (const expected of manifest.expected.filter(item => item.provider === 'chatgpt')) {
      const item = JSON.parse(JSON.stringify(byId.get(expected.id)));
      assert.equal(item.archive, expected.archive);
      assert.equal(item.lineage.branch, expected.selected);
      for (const id of expected.citations) assert.ok(item.lineage.path.includes(id));
    }
    assert.deepEqual(mapped.filter(item => item.coverage === 'partial').map(item => item.gaps),
      [['parent'], ['file'], ['malformed']]);
    assert.equal(mapped[8].coverage, 'empty');
    assert.equal(mapped[11].attachments[0].available, false);
    assert.equal(mapped[12].attachments.length, 2);
    assert.equal(new Set(mapped[12].attachments.map(file => file.id)).size, 2);
    assert.ok(mapped[12].attachments.every(file => file.available && file.digest));
    assert.equal(new Set(mapped[12].attachments.map(file => file.digest)).size, 1);
    revisions.push(new Map(mapped.map(item => [identity(item).sourceExternalId, item.revision])));
  }
  const [a, b] = revisions;
  assert.deepEqual([...a.keys()].filter(key => b.has(key) && a.get(key) !== b.get(key)),
    [identity(project(conversations[3])).sourceExternalId]);
  assert.equal([...a.keys()].filter(key => !b.has(key)).length, 1);
  assert.equal([...b.keys()].filter(key => !a.has(key)).length, 1);
});

test('source bytes, revision and identity are distinct; alternative answers are not selected', () => {
  const row = structuredClone(conversations[5]);
  const first = project(row);
  const pretty = chat('paper', JSON.stringify(row, null, 2), files);
  assert.notEqual(first.sourceHash, pretty.sourceHash);
  assert.deepEqual(identity(first), identity(pretty));
  const ids = [0, 1, 2].map(i => row.id + '-m' + i);
  assert.deepEqual(first.lineage.path, [ids[0], ids[2]]);
  assert.deepEqual(first.lineage.messages.map(m => m.id), ids);
  assert.equal(first.lineage.messages[1].parent, ids[0]);
  assert.equal(first.actor, 'assistant');
  assert.notEqual(identity(project(conversations[0])).sourceExternalId,
    identity(project(conversations[1])).sourceExternalId);
  row.title = 'Renamed';
  const renamed = project(row);
  assert.equal(identity(renamed).sourceExternalId, identity(first).sourceExternalId);
  row.mapping[ids[1]].message.content.parts[0] = 'Changed unselected suggestion';
  const changed = project(row);
  assert.notEqual(changed.revision, renamed.revision);
  assert.deepEqual(changed.lineage.path, first.lineage.path);
  row.mapping[ids[0]].parent = ids[2];
  assert.deepEqual(project(row).gaps, ['cycle']);
  row.current_node = null;
  assert.ok(project(row).gaps.includes('unselected'));
});
