export function parseKnowledgeSelection(value, pageUrl) {
  const text = value.trim();
  if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(text)) return { id: text };
  const url = new URL(text, pageUrl);
  const current = new URL(pageUrl);
  const id = url.searchParams.get('p.record');
  if (url.origin !== current.origin || url.pathname !== current.pathname || url.searchParams.get('plugin') !== 'knowledge' ||
      url.searchParams.get('id') !== 'overview' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(id ?? '')) {
    throw new Error('Paste a Knowledge record ID or a record link from this OpenClaw instance.');
  }
  return { id, agent: url.searchParams.get('p.agent'), vault: url.searchParams.get('p.vault') };
}

export function createTopicKnowledgeReader(host, signal) {
  async function query(actionId, payload) {
    signal.throwIfAborted();
    if (!host.connection.connected || !host.connection.canRead) throw new Error('Connect with read access to open the selected Knowledge source.');
    const response = await host.request('plugins.sessionAction', { pluginId: 'knowledge', actionId, payload });
    signal.throwIfAborted();
    if (response?.ok !== true) throw new Error(response?.error ?? 'Knowledge is unavailable.');
    return response.result;
  }

  async function recordDetail(id, includeEvidence) {
    const detail = await query('record_detail', { id, view: 'summary', metadataView: 'none', includeEvidence, maxEvidenceChars: 0 });
    if (detail?.record?.id !== id) throw new Error('The selected Knowledge record is unavailable.');
    return detail;
  }
  async function readScope() {
    const state = await query('status', {});
    if (state?.store !== 'ready' || !state.agent || !state.vault) throw new Error('The current Knowledge store is unavailable.');
    return { agent: state.agent, vault: state.vault };
  }

  return {
    scope: readScope,
    async searchPages(queryText) {
      const result = await query('grep', { query: queryText, kind: 'page', limit: 12 });
      if (result?.index?.state !== 'ready' || !Array.isArray(result.hits)) throw new Error('Knowledge search is unavailable.');
      return result.hits.map(hit => hit.record).filter(record =>
        /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(record?.id ?? '') && typeof record.title === 'string' && record.title.trim());
    },
    async attachments(id, extension) {
      const detail = await recordDetail(id, true);
      return (detail.sourceFiles ?? []).map(entry => entry.evidence)
        .filter(entry => entry.verified && entry.filename?.toLowerCase().endsWith(extension) && /^[a-f0-9]{64}$/u.test(entry.sha256))
        .map(entry => ({ id, path: entry.path, sha256: entry.sha256, name: entry.filename }));
    },
    async checkRecord(id, scope) {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(id) || !sameKnowledgeScope(scope, await readScope())) {
        throw new Error('The selected Knowledge record is unavailable.');
      }
      const { record } = await recordDetail(id, false);
      if (!sameKnowledgeScope(scope, await readScope())) throw new Error('The selected Knowledge store changed.');
      return record;
    },
    attachment: input => query('attachment', input)
  };
}

export function knowledgeRecordUrl(pageUrl, { agent, vault }, id) {
  const url = new URL(pageUrl);
  url.search = new URLSearchParams({ plugin: 'knowledge', id: 'overview', 'p.agent': agent, 'p.vault': vault, 'p.record': id }).toString();
  url.hash = '';
  return url.href;
}

export const sameKnowledgeScope = (left, right) => left?.agent === right?.agent && left?.vault === right?.vault;

export function requireSelectionScope(selection, scope) {
  if ((selection.agent && selection.agent !== scope.agent) || (selection.vault && selection.vault !== scope.vault)) {
    throw new Error('That record link belongs to a different Knowledge store.');
  }
}

/** Read the exact original from a caller-scoped Knowledge attachment action. */
export async function readVerifiedKnowledgeText({ locator, readAttachment, signal, maxBytes = Infinity }) {
  const { id, path, sha256 } = locator;
  if (!id || !path || !/^[0-9a-f]{64}$/u.test(sha256)) throw new TypeError('Select an exact Knowledge attachment');

  const parts = [];
  let size;
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const chunk = await readAttachment({ id, path, sha256, offset });
    signal?.throwIfAborted();
    if (chunk?.sha256 !== sha256 || chunk.offset !== offset || !Number.isSafeInteger(chunk.size) || chunk.size < 0 ||
        (size !== undefined && size !== chunk.size) || typeof chunk.data !== 'string' || chunk.data.length > 65_536) {
      throw new Error('The selected Knowledge attachment could not be verified');
    }
    if (chunk.size > maxBytes) throw new Error('The selected Knowledge attachment is too large for this view');
    size = chunk.size;
    const decoded = atob(chunk.data);
    const end = offset + decoded.length;
    const expectedNext = end === chunk.size ? null : end;
    if (btoa(decoded) !== chunk.data || end > chunk.size || chunk.nextOffset !== expectedNext || (expectedNext !== null && end === offset)) {
      throw new Error('The Knowledge attachment returned incomplete bytes');
    }
    parts.push(Uint8Array.from(decoded, character => character.charCodeAt(0)));
    if (expectedNext === null) break;
    offset = expectedNext;
  }
  const original = new Uint8Array(size);
  let position = 0;
  for (const part of parts) {
    original.set(part, position);
    position += part.length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', original));
  signal?.throwIfAborted();
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== sha256) throw new Error('The selected Knowledge attachment changed');
  return new TextDecoder('utf-8', { fatal: true }).decode(original);
}
