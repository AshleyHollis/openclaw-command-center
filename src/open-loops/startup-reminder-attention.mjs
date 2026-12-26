import { requireCapability } from '../sources/capabilities.mjs';

// Startup has only a service read for individual jobs. It cannot establish
// an exhaustive scheduler inventory, or establish that a sibling is absent.
export async function refreshStartupReminderAttention({ sources, metadata, getCron, assertActive }) {
  assertActive();
  let cron, get;
  const attention = sources.attentionService;
  const current = () => {
    assertActive();
    if (getCron() !== cron || cron.getWithRevision !== get) throw new Error('The service scheduler changed.');
    if (sources.metadata !== metadata || sources.attentionService !== attention || !attention?.ingest) {
      throw new Error('The Reminder service owner changed.');
    }
    requireCapability(sources.capabilities, 'scheduler');
    requireCapability(sources.capabilities, 'attention');
  };
  for (const { topicId, lifecycle, paraCategory } of metadata.listUsableTopics()) {
    if (lifecycle !== 'active' || paraCategory === 'archive') continue;
    const references = metadata.listSourceReferences(topicId)
      .filter(ref => ref.sourceSystem === 'scheduler' && ref.sourceKind === 'reminder_schedule');
    if (!references.length) continue;
    if (!get) {
      assertActive();
      requireCapability(sources.capabilities, 'scheduler');
      requireCapability(sources.capabilities, 'attention');
      cron = getCron?.();
      get = cron?.getWithRevision;
      if (typeof get !== 'function') {
        await sources.refreshReminderAttention();
        assertActive();
        return;
      }
    }
    current();
    if (!sources.requireTopicService({ topicId }).reminders) throw new Error('Reminders are unavailable.');
    const revision = metadata.getTopic(topicId)?.revision;
    for (const { referenceId, externalSourceId: id, observedRevision } of references) {
      if (![topicId, referenceId, id, observedRevision].every(value => typeof value === 'string' && value.trim()) ||
          !Number.isSafeInteger(revision) || revision < 0) throw new Error('Incomplete Reminder binding.');
      const bound = () => {
        current();
        const topic = metadata.getTopic(topicId);
        const owners = metadata.listSourceReferences().filter(ref =>
          ref.sourceSystem === 'scheduler' && ref.externalSourceId === id);
        const ref = metadata.getSourceReference(referenceId);
        const exact = value => value?.sourceSystem === 'scheduler' && value.sourceKind === 'reminder_schedule'
          && value.topicId === topicId && value.referenceId === referenceId && value.externalSourceId === id
          && value.observedRevision === observedRevision;
        if (topic?.lifecycle !== 'active' || topic.paraCategory === 'archive' || topic.revision !== revision ||
            owners.length !== 1 || !exact(owners[0]) || !exact(ref)) throw new Error('Reminder ownership changed.');
        return ref;
      };
      bound();
      const job = await get.call(cron, id);
      const sourceReference = bound();
      if (job?.id !== id || job.configRevision !== observedRevision || typeof job.enabled !== 'boolean' ||
          !['at', 'every', 'cron'].includes(job.schedule?.kind)) throw new Error('Unverified Reminder job.');
      if (job.schedule.kind === 'at' ? typeof job.schedule.at !== 'string' || !Number.isFinite(Date.parse(job.schedule.at))
        : job.enabled && !Number.isFinite(job.state?.nextRunAtMs)) throw new Error('Unverified Reminder due time.');
      const assertCurrent = () => { bound(); };
      await sources.ingestReminderRows(topicId, [{ schemaVersion: 1, sourceReference, job }],
        { completeInventory: false, assertCurrent });
      current();
    }
  }
}
