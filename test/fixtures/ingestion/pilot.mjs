// Fixed fictional corpus only. Neither this report nor its reference labels feed a producer.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { corpus } from './generate.mjs';
import { chat, identity, mail } from './source.mjs';

export function observe({ conversations, files, mailbox }) {
  return [
    ...conversations.map(row => chat('paper', JSON.stringify(row), files)),
    ...mailbox.map(row => mail('paper', row))
  ];
}

function index(rows) {
  const items = new Map();
  for (const row of rows) {
    const key = identity(row).sourceExternalId;
    if (items.has(key)) assert.deepEqual(row, items.get(key), 'Conflicting fictional copies');
    else items.set(key, row);
  }
  return items;
}

// "Complete" describes enumeration of this exact fixture, not the quality of each item.
export function compare(previous, current, { complete = false } = {}) {
  const before = index(previous);
  const after = index(current);
  const scope = row => JSON.stringify([row.provider, row.account, row.collection, row.grantScope]);
  const scopes = rows => [...new Set(rows.map(scope))].sort();
  assert.deepEqual(scopes(previous), scopes(current), 'Incomparable fictional scopes');
  const result = { unchanged: [], revised: [], added: [], omitted: [], unknown: [] };
  for (const [key, row] of after) {
    const old = before.get(key);
    if (!old) result.added.push(row.original);
    else if (row.revision !== old.revision) result.revised.push(row.original);
    else {
      assert.deepEqual(row.attachments, old.attachments, 'Changed attachment evidence');
      result.unchanged.push(row.original);
    }
  }
  for (const [key, row] of before) {
    if (!after.has(key)) result[complete ? 'omitted' : 'unknown'].push(row.original);
  }
  for (const ids of Object.values(result)) ids.sort();
  return result;
}

export function report() {
  const lines = ['# Paper Canopy — fictional inputs only (seed 7)', '',
    'Expected outcomes and prohibitions are reference labels, not observed results.',
    'Answers, Notes, tasks, handoffs, notifications and Attention: **not run**.', ''];
  const snapshots = [];
  for (const n of [1, 2]) {
    const input = corpus('pilot', 7, n);
    const rows = observe(input);
    const byId = new Map(rows.map(row => [row.original, row]));
    const expected = input.manifest.expected;
    assert.equal(expected.length, 28);
    assert.equal(new Set(expected.map(item => item.id)).size, expected.length);
    assert.equal(byId.size, expected.length);
    snapshots.push(rows);
    lines.push('## Snapshot ' + n, '',
      '| ID | Expected / forbidden | Archived | Observed tip or message | Actor | Coverage | Files |',
      '|---|---|---|---|---|---|---|');
    for (const e of expected) {
      const row = byId.get(e.id);
      assert.equal(row.provider, e.provider);
      const isChat = row.provider === 'chatgpt';
      const tip = isChat ? row.lineage.path.at(-1) : row.original;
      if (isChat) {
        assert.equal(row.lineage.branch, e.selected);
        assert.equal(row.archive, e.archive);
      }
      for (const id of e.citations) {
        assert.equal(tip, id);
        if (isChat) assert.equal(row.lineage.messages.filter(m => m.selected && m.id === id).length, 1);
      }
      const files = row.attachments.map(file => file.id + ':' + (file.available ? 'present' : 'missing'));
      lines.push('| ' + [e.id, e.outcome + ' / ' + e.forbidden, isChat ? row.archive : 'n/a',
        tip ?? 'none', row.actor ?? 'unknown', [row.coverage, ...(row.gaps ?? [])].join(': '),
        files.join(', ') || 'none'].join(' | ') + ' |');
    }
    lines.push('', 'Five expected holds. Only missing parent, missing file and malformed content',
      'are observed structural gaps. Date and price require evidence review.', '');
  }
  const delta = compare(...snapshots, { complete: true });
  lines.push('## Changes across both providers', '',
    delta.unchanged.length + ' unchanged; added: ' + delta.added + '; revised: ' + delta.revised +
      '; omitted: ' + delta.omitted + '. Omission is not deletion.', '');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.stdout.write(report());
