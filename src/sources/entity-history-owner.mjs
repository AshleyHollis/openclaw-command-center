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

  async function readEntry(input, entry, { assertCurrent, readKnowledge, assertKnowledgeCurrent }, retainCatalogVisibility = false) {
    return readBoundEntityHistory({
      input, assertCurrent, readKnowledge, assertKnowledgeCurrent, prepareOriginal, retainCatalogVisibility,
      loadBindings: () => entry?.bindings ?? [],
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
        for (const { visibility } of checks) await visibility.verifyOriginals();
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
