import { sourceError } from './errors.mjs';
import { createEntityHistoryCatalog } from './entity-history-catalog.mjs';
import { readBoundEntityHistory } from './entity-history.mjs';

const unavailable = () => sourceError('capability-unavailable', 'The Entity history source is unavailable.');

export function createEntityHistoryOwner({ config, prepareOriginal, getOpenLoop }) {
  const catalog = createEntityHistoryCatalog(config);

  function relatedWork(entry, visible) {
    const visibleBindings = new Map(visible.map(binding => [binding.id, binding.topicId]));
    return entry.relatedWork.flatMap(ref => {
      const topicId = visibleBindings.get(ref.bindingId);
      if (!topicId) return [];
      const loop = getOpenLoop(ref.loopId);
      if (!loop || loop.loopId !== ref.loopId || loop.stableSubjectId !== ref.stableSubjectId || loop.topicId !== topicId) return [];
      return [{ loopId: loop.loopId, title: loop.title, state: loop.state, ...(loop.dueAt ? { dueAt: loop.dueAt } : {}) }];
    });
  }

  async function readEntry(input, entry, { assertCurrent, readKnowledge, assertKnowledgeCurrent, readRetainedEvidence }, retainCatalogVisibility = false) {
    let nativeEntity;
    if (entry) {
      const { agentId, vaultId, recordId, kind } = entry.entity;
      nativeEntity = await readKnowledge({ agentId, vaultId, recordId });
      assertCurrent();
      const { record } = nativeEntity ?? {};
      if (nativeEntity?.agentId !== agentId || nativeEntity?.vaultId !== vaultId || record?.id !== recordId
          || record?.type !== kind || record.status === 'withdrawn' || record.lifecycle?.state === 'withdrawn') nativeEntity = undefined;
    }
    const readLinkedRecord = async target => {
      const result = await readKnowledge(target);
      const { record } = result ?? {};
      const links = [...(Array.isArray(record?.about) ? record.about : []), record?.from, record?.to];
      return links.some(link => (link?.id ?? link) === entry.entity.recordId) ? result : null;
    };
    return readBoundEntityHistory({
      input, assertCurrent, readKnowledge: nativeEntity ? readLinkedRecord : readKnowledge, assertKnowledgeCurrent, readRetainedEvidence, prepareOriginal, retainCatalogVisibility,
      loadBindings: () => nativeEntity ? entry.bindings : [],
      listRelatedWork: visible => entry ? relatedWork(entry, visible) : []
    });
  }

  return {
    async list(runtime) {
      const { assertCurrent, assertKnowledgeCurrent } = runtime;
      const checks = [];
      try {
        for (const entry of await catalog.list(assertCurrent)) {
          const visibility = await readEntry({ entity: entry.entity, limit: 1 }, entry, runtime, true);
          checks.push({ entry, visibility });
          assertCurrent();
        }
        await assertKnowledgeCurrent?.();
        assertCurrent();
        const entities = checks.filter(({ visibility }) => visibility.isVisible())
          .map(({ entry }) => ({ entity: entry.entity, label: entry.label }));
        return { schemaVersion: 1, configured: catalog.configured, entities };
      } finally {
        for (const { visibility } of checks) visibility.close();
      }
    },
    async read(input, runtime) {
      if (!catalog.configured) throw unavailable();
      const { assertCurrent } = runtime;
      const entry = await catalog.find(input?.entity, assertCurrent);
      const claimScope = entry?.claimPurpose && input.originalId === undefined && input.workId === undefined
        ? { asOf: new Date().toISOString().slice(0, 10), purpose: entry.claimPurpose }
        : undefined;
      return readEntry({ ...input, ...(claimScope ? { claimScope } : {}) }, entry, runtime);
    }
  };
}
