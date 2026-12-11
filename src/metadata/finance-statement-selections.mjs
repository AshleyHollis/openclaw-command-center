import { createHash } from 'node:crypto';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';

const checkpointKind = 'finance-statement-selections.checkpoint.v1';
const receiptKind = 'finance-statement-selections.save.v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const selectionKey = ({ agent, vault, id, path }) => JSON.stringify([agent, vault, id, path]);

function normalizeSelections(input) {
  const invalid = () => { throw new TypeError('Choose exact statements and valid coverage before saving.'); };
  const closed = (value, keys) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) invalid();
  };
  const text = (value, limit) => {
    if (typeof value !== 'string' || !value.length || value.length > limit || value !== value.trim() || /[\x00-\x1f\x7f]/u.test(value)) invalid();
    return value;
  };
  const date = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) invalid();
    parseFinanceDate(value);
    return value;
  };
  closed(input, ['sources']);
  if (!Array.isArray(input.sources) || input.sources.length > 24) invalid();
  const selections = input.sources.map(source => {
    closed(source, ['agent', 'vault', 'id', 'path', 'sha256', 'coverage']);
    const { agent, vault, id, path, sha256, coverage } = source;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(id) ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256) ||
        !Array.isArray(coverage) || !coverage.length || coverage.length > 64) invalid();
    const accounts = coverage.map(period => {
      closed(period, ['accountId', 'from', 'through']);
      const entry = { accountId: text(period.accountId, 200), from: date(period.from), through: date(period.through) };
      if (entry.from > entry.through) invalid();
      return entry;
    });
    if (new Set(accounts.map(entry => entry.accountId)).size !== accounts.length) invalid();
    accounts.sort((left, right) => left.accountId.localeCompare(right.accountId));
    return { agent: text(agent, 160), vault: text(vault, 160), id, path: text(path, 500), sha256, coverage: accounts };
  });
  if (new Set(selections.map(selectionKey)).size !== selections.length ||
      new Set(selections.map(({ agent, vault }) => JSON.stringify([agent, vault]))).size > 1) invalid();
  return selections.sort((left, right) => selectionKey(left).localeCompare(selectionKey(right)));
}

export function installFinanceStatementSelections(service, { mutate, inspect, fail, operation, insert, activeTopic }) {
  const checkpointId = (topicId, principalId) => `${checkpointKind}:${digest([principalId, topicId])}`;
  function readCheckpoint(db, id) {
    const row = operation(db, id);
    if (!row) return { revision: 0, sources: [] };
    if (row.operation_kind !== checkpointKind) fail('conflict', 'Saved statement selections are unavailable.');
    return { revision: Number(row.observed_revision), sources: JSON.parse(row.result_identity) };
  }
  service.getFinanceStatementSelections = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, topicId);
    return readCheckpoint(db, checkpointId(topicId, principalId));
  });
  service.saveFinanceStatementSelections = async ({
    topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, input
  }, assertCurrent, verifySelections) => {
    let sources;
    try { sources = normalizeSelections(input); }
    catch { return fail('invalid-request', 'Choose up to 24 exact statements with valid account coverage.'); }
    const id = checkpointId(topicId, principalId);
    const intent = digest([receiptKind, id, expectedRevision, expectedTopicRevision, sources]);
    function inspectIntent(db) {
      assertCurrent();
      const topic = activeTopic(db, topicId);
      const receipt = operation(db, logicalOperationId);
      if (receipt) {
        if (receipt.operation_kind !== receiptKind || receipt.intent_digest !== intent) fail('conflict', 'This operation belongs to another statement selection.');
        return { replay: { revision: Number(receipt.observed_revision), updatedAt: receipt.updated_at } };
      }
      const current = readCheckpoint(db, id);
      if (topic.revision !== expectedTopicRevision || current.revision !== expectedRevision) {
        fail('conflict', 'The Topic or saved statements changed. Reload before saving.');
      }
      return { current };
    }
    const { replay, current } = inspect(inspectIntent);
    if (replay) return replay;
    const prior = new Map(current.sources.map(source => [selectionKey(source), digest(source)]));
    const revised = sources.filter(source => prior.get(selectionKey(source)) !== digest(source));
    if (revised.length) {
      if (typeof verifySelections !== 'function') fail('capability-unavailable', 'The authenticated Knowledge reader is unavailable.');
      await verifySelections(revised);
    }
    return mutate(null, db => {
      const { replay, current } = inspectIntent(db);
      if (replay) return replay;
      const revision = expectedRevision + 1;
      const updatedAt = new Date().toISOString();
      const serialized = JSON.stringify(sources);
      if (current.revision) {
        db.prepare('UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?')
          .run(serialized, String(revision), updatedAt, id);
      } else {
        insert(db, { id, kind: checkpointKind, intent: digest(id), result: serialized, revision, now: updatedAt });
      }
      insert(db, { id: logicalOperationId, kind: receiptKind, intent, result: id, revision, now: updatedAt });
      assertCurrent();
      return { revision, updatedAt };
    });
  };
}
