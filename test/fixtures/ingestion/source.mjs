// Test-only projection of the fictional records. No file access or source permissions.
import { createHash } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sorted = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;

export function identity({ provider, account, collection, original, revision }) {
  if (!['mail', 'chatgpt'].includes(provider) ||
      ![account, collection, original, revision].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('Incomplete fictional source identity');
  }
  return {
    sourceKind: provider === 'mail' ? 'email' : 'chat',
    sourceExternalId: digest(JSON.stringify([provider, account, collection, original])),
    sourceVersion: revision
  };
}

export function mail(account, row) {
  return {
    provider: 'mail', account, collection: 'inbox', grantScope: 'read-selected-mail',
    original: row.id, revision: digest(JSON.stringify(row, sorted)), actor: row.from,
    time: row.sent, precision: 'second', lineage: { thread: row.thread },
    attachments: [], coverage: 'selected-message'
  };
}

export function chat(account, bytes, files) {
  const row = JSON.parse(bytes);
  const { mapping, current_node: selected } = row;
  const path = [];
  const seen = new Set();
  const gaps = new Set();
  if (!selected && Object.keys(mapping).length) gaps.add('unselected');
  for (let id = selected; id !== null;) {
    if (seen.has(id)) { gaps.add('cycle'); break; }
    if (!Object.hasOwn(mapping, id)) { gaps.add('parent'); break; }
    seen.add(id);
    path.push(id);
    id = mapping[id].parent;
  }
  const messages = Object.entries(mapping).map(([key, node]) => {
    const message = node.message;
    if (key !== node.id || message?.id !== key) gaps.add('identity');
    if (!Array.isArray(message?.content?.parts) ||
        message.content.parts.some(part => typeof part !== 'string')) gaps.add('malformed');
    if (node.parent !== null && !Object.hasOwn(mapping, node.parent)) gaps.add('parent');
    const attachments = (message?.metadata?.attachments ?? []).map(({ id }) => {
      const available = Object.hasOwn(files, id);
      if (!available) gaps.add('file');
      return { id, available, digest: available ? digest(files[id]) : null };
    });
    return { id: key, parent: node.parent, actor: message?.author?.role ?? null,
      time: message?.create_time ?? null, attachments };
  });
  const tip = messages.find(message => message.id === selected);
  return {
    provider: 'chatgpt', account, collection: 'snapshot', grantScope: 'offline-preview',
    original: row.id, sourceHash: digest(bytes), revision: digest(JSON.stringify(row, sorted)),
    archive: row.is_archived ?? 'unknown', actor: tip?.actor ?? null, time: tip?.time ?? null,
    precision: tip?.time == null ? 'unknown' : 'second',
    lineage: { branch: selected, path: path.reverse(), messages },
    attachments: messages.flatMap(message => message.attachments),
    coverage: gaps.size ? 'partial' : selected ? 'selected-branch' : 'empty', gaps: [...gaps]
  };
}
