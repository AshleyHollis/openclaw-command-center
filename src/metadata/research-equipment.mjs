import { createHash } from 'node:crypto';
import { supplierOutboundKind } from '../open-loops/supplier-outbound.mjs';

const checkpoint = 'research-equipment.checkpoint.v1';
const receipt = 'research-equipment.link.v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const bounded = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);

export function installResearchEquipment(service, { mutate, inspect, fail }) {
  function prefix({ topicId, principalId, attachment }) {
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment) || Object.keys(attachment).length !== 5 ||
        !bounded(attachment.agent, 160) || !bounded(attachment.vault, 160) ||
        !bounded(attachment.id, 96) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(attachment.id) ||
        !bounded(attachment.path, 500) || typeof attachment.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(attachment.sha256)) {
      fail('invalid-request', 'Select the exact Knowledge equipment attachment.');
    }
    return `${checkpoint}:${digest([principalId, topicId, attachment.agent, attachment.vault, attachment.id, attachment.path, attachment.sha256])}:`;
  }

  function activeTopic(db, topicId) {
    const topic = db.prepare("SELECT revision FROM topics WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive'").get(topicId);
    if (!topic) fail('not-found', 'The Research Topic is unavailable.');
    return topic;
  }

  service.listResearchEquipmentLinks = (request, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, request.topicId);
    const id = prefix(request);
    const rows = db.prepare('SELECT result_identity FROM operation_journal WHERE operation_kind = ? AND logical_operation_id >= ? AND logical_operation_id < ? ORDER BY logical_operation_id')
      .all(checkpoint, id, `${id}~`);
    assertCurrent();
    return { links: rows.map(row => JSON.parse(row.result_identity)) };
  });

  service.saveResearchEquipmentLink = async (request, assertCurrent, verifyEvidence) => {
    const { assetIndex, expectedRevision, expectedTopicRevision, topicId, principalId, logicalOperationId, purchaseId, quoteRevision } = request;
    if (!Number.isSafeInteger(assetIndex) || assetIndex < 0 || assetIndex >= 500 ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        !Number.isSafeInteger(expectedTopicRevision) || expectedTopicRevision < 0 ||
        typeof logicalOperationId !== 'string' || !uuid.test(logicalOperationId) ||
        (purchaseId === null ? quoteRevision !== null : typeof purchaseId !== 'string' || !uuid.test(purchaseId) || !bounded(quoteRevision, 300))) {
      fail('invalid-request', 'Choose a confirmed quote for the selected equipment entry.');
    }
    const id = `${prefix(request)}${assetIndex}`;
    const intent = digest([receipt, id, expectedRevision, expectedTopicRevision, purchaseId, quoteRevision]);
    const inspectIntent = db => {
      assertCurrent();
      const topic = activeTopic(db, topicId);
      const read = db.prepare('SELECT operation_kind, intent_digest, result_identity, observed_revision FROM operation_journal WHERE logical_operation_id = ?');
      const prior = read.get(logicalOperationId);
      if (prior) {
        if (prior.operation_kind !== receipt || prior.intent_digest !== intent) fail('conflict', 'This operation belongs to a different equipment link.');
        return { replay: JSON.parse(prior.result_identity) };
      }
      const stored = read.get(id);
      if (topic.revision !== expectedTopicRevision || (stored && stored.operation_kind !== checkpoint) ||
          Number(stored?.observed_revision ?? 0) !== expectedRevision) fail('conflict', 'The Topic or equipment link changed. Review it again.');
      if (purchaseId !== null && !db.prepare(`SELECT 1 FROM operation_journal
        WHERE logical_operation_id = ? AND operation_kind = ? AND state = 'applied' AND result_status IN ('quote-accepted','quote-confirmed')
        AND json_extract(result_identity, '$.intent.draft.topicId') = ?
        AND json_extract(result_identity, '$.intent.principalId') = ?
        AND json_extract(result_identity, '$.result.purchase.quoteRevision') = ?`)
        .get(purchaseId, supplierOutboundKind, topicId, principalId, quoteRevision)) {
        fail('not-applied', 'The exact confirmed quote is unavailable in this Research Topic.');
      }
      return { stored };
    };
    const { replay } = inspect(inspectIntent);
    if (replay) return replay;
    if (typeof verifyEvidence !== 'function') fail('capability-unavailable', 'The authenticated equipment evidence reader is unavailable.');
    await verifyEvidence();
    return mutate(null, db => {
      const { replay, stored } = inspectIntent(db);
      if (replay) return replay;
      const link = { assetIndex, revision: expectedRevision + 1, purchaseId, quoteRevision };
      const time = new Date().toISOString();
      const result = JSON.stringify(link);
      const insert = db.prepare(`INSERT INTO operation_journal (logical_operation_id, transport_request_id, intent_digest, operation_kind,
        state, result_status, result_identity, observed_revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'applied', 'applied', ?, ?, ?, ?)`);
      if (stored) {
        db.prepare('UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?')
          .run(result, String(link.revision), time, id);
      } else insert.run(id, logicalOperationId, digest(id), checkpoint, result, String(link.revision), time, time);
      insert.run(logicalOperationId, logicalOperationId, intent, receipt, result, String(link.revision), time, time);
      assertCurrent();
      return link;
    });
  };
}
