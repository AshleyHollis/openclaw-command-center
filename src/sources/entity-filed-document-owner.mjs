import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hiddenSourceErrors } from './entity-history.mjs';
import { sourceError } from './errors.mjs';
import { entityReviewSlots as slots } from './entity-review-slots.mjs';

const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim()
  && !/[\u0000-\u001f\u007f]/u.test(value);
const isRevision = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const unavailable = () => sourceError('not-found', 'The exact filed document is unavailable.');
const descriptor = ({ topicId, referenceId, path, observedRevision }) => ({ topicId, referenceId, path, observedRevision, sourceKind: 'document' });

export function createEntityFiledDocumentOwner({ metadata, prepareOriginal, verifyKnowledgeLink }) {
  async function prepare(item, runtime) {
    runtime.assertCurrent();
    const lease = await prepareOriginal(descriptor(item), runtime.assertCurrent, { retainContent: false });
    if (lease.note?.revision === item.observedRevision && lease.note.verifiedBytes === true) {
      // Retain the original-reader fences across publication. History and
      // confirmations do not carry the document body in memory or in SQLite.
      return { assertCurrent: lease.assertCurrent, close: lease.close, originalAttachmentKey: lease.originalAttachmentKey };
    }
    lease.close();
    throw unavailable();
  }
  const readBinding = input => metadata.getFiledDocumentAssociation(input.referenceId);
  const isUnresolved = item => metadata.isEntitySlotUnresolved(slots.document(item));

  return {
    prepare,
    async confirm(intent, runtime) {
      const knowledge = intent.knowledge;
      const link = knowledge ? { ...knowledge, recordRevision: knowledge.revision, recordHash: knowledge.hash }
        : metadata.getEntityKnowledgeLink(intent.entityId);
      if (link?.kind !== 'company' || !knowledge && link.entityRevision !== intent.entityRevision || !await verifyKnowledgeLink(link, runtime)) {
        throw sourceError('conflict', 'The selected issuer company is unavailable or has changed.');
      }
      const lease = await prepare(intent, runtime);
      try {
        await runtime.assertKnowledgeCurrent();
        const filedDocumentProof = { referenceId: intent.referenceId, observedRevision: intent.observedRevision };
        return metadata.commitEntityIdentity(intent, {
          ...runtime, filedDocumentProof,
          assertCurrent() { runtime.assertCurrent(); lease.assertCurrent(); }
        });
      } finally { lease.close(); }
    },
    async review(input, runtime) {
      if (!text(input.topicId, 300) || !text(input.referenceId, 300) || !text(input.path, 1000) || !isRevision(input.observedRevision)) {
        throw sourceError('invalid-request', 'Select an exact filed document.');
      }
      const lease = await prepare(input, runtime);
      try {
        runtime.assertCurrent();
        lease.assertCurrent();
        const binding = readBinding(input);
        return { document: descriptor(input), association: binding && binding.observedRevision === input.observedRevision
          ? { revision: binding.revision, kind: binding.kind, date: binding.date,
            ...(isUnresolved(binding) ? { placement: 'unresolved' } : { entityId: binding.entityId }) } : null };
      } finally { lease.close(); }
    },
    async read(input, runtime) {
      if (!text(input.entityId, 300) || !text(input.referenceId, 300)
        || !Number.isSafeInteger(input.associationRevision) || input.associationRevision < 1) {
        throw sourceError('invalid-request', 'Select an exact linked filed document.');
      }
      runtime.assertCurrent();
      const resolve = () => readBinding(input);
      const binding = resolve();
      const link = metadata.getEntityKnowledgeLink(input.entityId);
      if (binding?.entityId !== input.entityId || binding.revision !== input.associationRevision
        || !await verifyKnowledgeLink(link, runtime)) throw unavailable();
      const lease = await prepare(binding, runtime);
      try {
        await runtime.assertKnowledgeCurrent();
        runtime.assertCurrent();
        lease.assertCurrent();
        if (!isDeepStrictEqual(resolve(), binding) || isUnresolved(binding)
          || !isDeepStrictEqual(metadata.getEntityKnowledgeLink(input.entityId), link)) throw unavailable();
        return { document: descriptor(binding) };
      } finally { lease.close(); }
    },
    async prepareHistory(entityId, { kind, since, until, ...query }, runtime) {
      const list = () => {
        const ownerQuery = { ...query, limit: query.limit + 1 };
        const candidates = metadata.listEntityFiledDocuments(entityId, { ...ownerQuery, kind, since, until });
        const window = query.sourceOffset === undefined ? candidates : candidates.slice(0, query.limit);
        const bounds = kind || since || until ? metadata.listEntityFiledDocuments(entityId, ownerQuery) : candidates;
        return { items: window.filter(item => !isUnresolved(item)),
          limited: bounds.length > query.limit, ...(query.sourceOffset === undefined ? {} : { candidates }) };
      };
      const selected = list();
      const items = selected.items.slice(0, query.limit);
      const leases = [];
      const close = () => { for (const { lease } of leases) lease.close(); };
      try {
        for (const item of items) {
          try { leases.push({ item, lease: await prepare(item, runtime) }); }
          catch (error) { if (!hiddenSourceErrors.has(error?.code)) throw error; }
        }
        return {
          close,
          read() {
            runtime.assertCurrent();
            if (!isDeepStrictEqual(list(), selected)) throw sourceError('conflict', 'Entity history changed. Refresh to continue.');
            const rows = leases.flatMap(({ item, lease }) => {
              try { lease.assertCurrent(); } catch (error) {
                if (hiddenSourceErrors.has(error?.code)) return [];
                throw error;
              }
              const filedDocument = { entityId: item.entityId, referenceId: item.referenceId, associationRevision: item.revision };
              const id = 'filed-document:' + createHash('sha256').update(JSON.stringify(filedDocument)).digest('hex');
              return [{ id, date: item.date, kind: item.kind, label: item.path.split('/').at(-1).slice(0, 200),
                documentRevision: item.observedRevision, originalAttachmentKey: lease.originalAttachmentKey, filedDocument }];
            });
            return { rows, limited: selected.limited, partial: rows.length < items.length };
          }
        };
      } catch (error) { close(); throw error; }
    }
  };
}
