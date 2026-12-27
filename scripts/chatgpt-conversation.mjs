import { createHash } from 'node:crypto';
import { occurrencePayloadDigest } from '../src/migration/occurrence.mjs';
import { transcriptEntries } from '../src/migration/transcript.mjs';

const id = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const refuse = () => { throw new TypeError('Invalid offline conversation record'); };

function parse(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 512 * 1024) refuse();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    let members = 0;
    const row = JSON.parse(text, (_, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) refuse();
      if (record(value)) members += Object.keys(value).length;
      return value;
    });
    // Valid JSON has one unquoted colon per member. Fewer retained keys mean
    // JSON.parse collapsed a duplicate, including escaped or nested aliases.
    for (const [piece] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) {
      if (piece === ':') members--;
    }
    if (members !== 0 || !id(row?.id) || !record(row.mapping) ||
        (row.conversation_id !== undefined && row.conversation_id !== row.id)) refuse();
    return { row, revision: occurrencePayloadDigest(row).slice('sha256:'.length) };
  } catch { refuse(); }
}

function precision(time) {
  if (Number.isFinite(time)) return Number.isInteger(time) ? 'second' : 'fractional-second';
  const match = typeof time === 'string' &&
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.exec(time);
  if (!match || !Number.isFinite(Date.parse(time))) return 'unknown';
  // Date.parse can normalize February 30. Check the local date before applying the offset.
  if (new Date(match[1]).toISOString().slice(0, 10) !== match[1]) return 'unknown';
  return time.includes('.') ? 'fractional-second' : 'second';
}

// Check every parent chain once, including alternatives not on the selected path.
function trace(nodes, selected, gaps) {
  const done = new Set();
  const path = [];
  if ((nodes.size || selected !== null) && !nodes.has(selected)) gaps.add('unselected');
  for (const start of nodes.keys()) {
    const chain = new Set();
    for (let key = start; key !== null && !done.has(key); key = nodes.get(key).parent) {
      if (!nodes.has(key)) { gaps.add('parent'); break; }
      if (chain.has(key)) { gaps.add('cycle'); break; }
      chain.add(key);
    }
    for (const key of chain) done.add(key);
  }
  if (gaps.has('identity')) return path;
  const seen = new Set();
  for (let key = selected; key !== null; key = nodes.get(key).parent) {
    if (!nodes.has(key) || seen.has(key)) return [];
    seen.add(key);
    path.push(key);
  }
  return path.reverse();
}

// In-memory provenance only. No reader grants, native Session IDs, or publication.
export function projectConversation(account, bytes, attachmentDigests = new Map()) {
  if (!id(account)) refuse();
  const { row, revision } = parse(bytes);
  const gaps = new Set();
  const nodes = new Map();
  const selected = id(row.current_node) ? row.current_node : null;
  if (row.current_node != null && selected === null) gaps.add('unselected');
  for (const key of Object.keys(row.mapping).sort()) {
    const node = row.mapping[key];
    if (!record(node) || !id(key) || node.id !== key) gaps.add('identity');
    const message = node?.message;
    if (message !== null && !record(message)) gaps.add('malformed');
    if (record(message) && message.id !== key) gaps.add('identity');
    nodes.set(key, { id: key, parent: node?.parent, message: record(message) ? message : null });
  }
  const path = trace(nodes, selected, gaps);
  const onPath = new Set(path);
  const entries = transcriptEntries([...nodes.values()]);
  const messagesById = new Map(entries.map(entry => [entry.eventId, entry.message]));
  const messages = Array.from(nodes.values(), node => {
    const message = messagesById.get(node.id);
    const parts = [];
    const unsupported = [];
    if (message) {
      if (!Array.isArray(message.content?.parts)) gaps.add('malformed');
      else message.content.parts.forEach((text, index) => {
        if (message.content.content_type === 'text' && typeof text === 'string') parts.push({ index, text });
        else { unsupported.push(index); gaps.add('unsupported-part'); }
      });
    }
    const refs = message?.metadata?.attachments ?? [];
    if (!Array.isArray(refs)) gaps.add('malformed');
    const attachments = (Array.isArray(refs) ? refs : []).map(ref => {
      const key = id(ref?.id) ? ref.id : null;
      const digest = key && attachmentDigests.get(key);
      const available = typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest);
      if (!available) gaps.add('file');
      return { id: key, available, digest: available ? digest : null };
    });
    const time = message?.create_time;
    return { id: node.id, parent: id(node.parent) ? node.parent : null,
      messageId: id(message?.id) ? message.id : null, selected: onPath.has(node.id),
      actor: id(message?.author?.role) ? message.author.role : null,
      time: typeof time === 'string' || Number.isFinite(time) ? time : null, parts, unsupported, attachments };
  });
  const tip = messages.find(message => message.id === path.at(-1));
  return {
    provider: 'chatgpt', account, collection: 'snapshot', grantScope: 'offline-preview',
    original: row.id, sourceHash: createHash('sha256').update(bytes).digest('hex'), revision,
    project: id(row.project_id) ? row.project_id : null,
    archive: typeof row.is_archived === 'boolean' ? row.is_archived : 'unknown',
    actor: tip?.actor ?? null, time: tip?.time ?? null, precision: precision(tip?.time),
    lineage: { branch: selected, path, messages }, attachments: messages.flatMap(message => message.attachments),
    coverage: gaps.size ? 'partial' : selected ? 'selected-branch' : 'empty', gaps: [...gaps]
  };
}
