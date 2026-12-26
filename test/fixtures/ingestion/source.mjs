// Test-only projection of the fictional records. No file access or source permissions.
import { projectConversation } from '../../../scripts/chatgpt-conversation.mjs';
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
  const attachments = new Map(Object.entries(files).map(([key, data]) => [key, digest(data)]));
  return projectConversation(account, Buffer.from(bytes), attachments);
}
