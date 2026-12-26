function boundedIdentity(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim() === value
    && value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function exactTopicSourcePage({ topicId, sourceReferenceId, sourcePath, evidenceSourceVersion }) {
  if (!boundedIdentity(topicId, 500) || !boundedIdentity(sourceReferenceId, 500)
    || !boundedIdentity(sourcePath, 1000) || !boundedIdentity(evidenceSourceVersion, 500)
    || sourcePath.includes('\\') || /^[a-z]:/iu.test(sourcePath)
    || sourcePath.split('/').some(part => part === '' || part === '.' || part === '..')) return null;
  return Object.freeze({ id: 'topic', params: Object.freeze({ topicId, sourceReferenceId, sourcePath, evidenceSourceVersion }) });
}

// Keep each response bounded. Use a private accumulator: overlapping mounts
// may share a first read and must never see a partially assembled directory.
export async function readTopicPages(host, current = () => true, deadline = performance.now() + 30_000) {
  const { assistantAgentId, canWrite } = host.connection;
  const expired = () => new Error('Topics are still unavailable. Use Refresh Topics to try again.');
  const check = () => {
    const c = host.connection;
    if (!current() || host.signal?.aborted || !c.connected || !c.canRead || c.assistantAgentId !== assistantAgentId || c.canWrite !== canWrite) {
      throw new Error('Topic access changed. Refresh Topics to continue.');
    }
    if (performance.now() >= deadline) throw expired();
  };
  const request = async offset => {
    let timer;
    try {
      return await Promise.race([
        host.request('command-center.v1.topics.list', { schemaVersion: 1, offset, limit: 100 }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(expired()), deadline - performance.now()); })
      ]);
    } finally { clearTimeout(timer); }
  };
  const all = { activeGroups: { project: [], area: [], resource: [] }, provisioning: [], recovery: [], archived: [], retired: [] };
  const seen = new Map();
  let revision;
  const changed = () => new Error('The Topic directory changed. Refresh Topics to continue.');
  // Never publish a partial directory, even if it keeps growing.
  for (let offset = 0; offset < 10_000; offset += 100) {
    check();
    const reply = await request(offset);
    const page = reply?.result ?? reply;
    check();
    if (!offset && page?.nextCursor == null) return reply;
    if (!offset) revision = page.directoryRevision;
    if (!page?.activeGroups || !revision || page.directoryRevision !== revision ||
        (page.nextCursor != null && page.nextCursor !== String(offset + 100))) throw changed();
    let count = 0;
    for (const key of ['project', 'area', 'resource', 'provisioning', 'recovery', 'archived', 'retired']) {
      const active = Object.hasOwn(all.activeGroups, key);
      const items = (active ? page.activeGroups : page)[key] ?? [];
      if (!Array.isArray(items) || (count += items.length) > 100) throw changed();
      for (const item of items) {
        const id = item?.topicId;
        const previous = seen.get(id);
        // A retired Topic can legitimately still need source recovery.
        if (!id || (previous && !(previous === 'recovery' && key === 'retired'))) throw changed();
        seen.set(id, key);
        (active ? all.activeGroups : all)[key].push(item);
      }
    }
    if (!count || (page.nextCursor != null && count !== 100)) throw changed();
    if (page.nextCursor == null) return all;
  }
  throw new Error('The Topic directory exceeds the current page limit.');
}
