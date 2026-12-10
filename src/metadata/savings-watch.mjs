import { createHash } from 'node:crypto';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';
import { savedSavingsReviewDue } from '../native-ui/savings-comparison.mjs';

export const savingsWatchCheckpoint = 'savings-watch.checkpoint.v1';
export const savingsWatchReceipt = 'savings-watch.save.v1';
export const insuranceStage = 'savings-watch.insurance-stage.v1';
export const insuranceReceipt = 'savings-watch.insurance-job.v1';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const empty = () => ({ revision: 0, sources: [], cadence: null });
const sameRecord = (left, right) => left.agent === right.agent && left.vault === right.vault && left.recordId === right.recordId;
const sameSource = (left, right) => sameRecord(left, right) && left.sha256 === right.sha256;

function normalize({ action, source, previousSource, anchorOn, everyDays, reviewedOn, collection, ...rest }) {
  const invalid = () => { throw new TypeError('Choose a valid watch source or review cadence.'); };
  const calendarDay = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) invalid();
    parseFinanceDate(value);
    return value;
  };
  function version(source) {
    const bounded = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 160 && !/[\x00-\x1f\x7f]/u.test(value);
    if (!source || Object.keys(source).length !== 4 || !bounded(source.agent) || !bounded(source.vault) ||
        typeof source.recordId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,95}$/u.test(source.recordId) ||
        typeof source.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(source.sha256)) invalid();
    return { agent: source.agent, vault: source.vault, recordId: source.recordId, sha256: source.sha256 };
  }
  if (Object.keys(rest).length || (action !== 'replace' && previousSource !== undefined) ||
      (action !== 'collect-daily' && collection !== undefined)) invalid();
  if (action === 'collect-daily' && anchorOn === undefined && everyDays === undefined && reviewedOn === undefined) {
    return { action, source: version(source), collection: collectionSettings(collection, invalid) };
  }
  if (['watch', 'unwatch', 'replace'].includes(action) && anchorOn === undefined && everyDays === undefined && reviewedOn === undefined) {
    const selected = version(source);
    if (action !== 'replace') return { action, source: selected };
    const previous = version(previousSource);
    if (!sameRecord(selected, previous) || selected.sha256 === previous.sha256) invalid();
    return { action, source: selected, previousSource: previous };
  }
  if (source === undefined && reviewedOn === undefined && action === 'cadence' &&
      Number.isSafeInteger(everyDays) && everyDays >= 1 && everyDays <= 365) {
    return { action, anchorOn: calendarDay(anchorOn), everyDays };
  }
  if (source === undefined && anchorOn === undefined && everyDays === undefined) {
    if (action === 'reviewed') return { action, reviewedOn: calendarDay(reviewedOn) };
    if (['pause', 'remove-collection'].includes(action) && reviewedOn === undefined) return { action };
  }
  return invalid();
}

function collectionSettings(value, invalid) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const { productId, unit, size, count, listingUrl, area, store, channel, localTime, timeZone, nodeId, ...rest } = value;
  if (Object.keys(rest).length) invalid();
  const label = text => typeof text === 'string' && text.length > 0 && text.length <= 160 &&
    text === text.trim() && !/[\x00-\x1f\x7f]/u.test(text);
  if (![productId, area, store, timeZone].every(label) || (nodeId !== undefined && !label(nodeId)) || !['ml', 'g', 'each'].includes(unit) ||
      ![size, count].every(amount => Number.isSafeInteger(amount) && amount > 0) ||
      !['in-store', 'pickup', 'delivery'].includes(channel) ||
      typeof localTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(localTime) ||
      typeof listingUrl !== 'string' || listingUrl.length > 2048) invalid();
  const url = new URL(listingUrl);
  if (url.protocol !== 'https:' || url.username || url.password) invalid();
  new Intl.DateTimeFormat('en-AU', { timeZone });
  return { productId, unit, size, count, listingUrl: url.href, area, store, channel, localTime, timeZone,
    ...(nodeId === undefined ? {} : { nodeId }) };
}

export function installSavingsWatch(service, { mutate, inspect, fail, operation, insert, activeTopic }) {
  const checkpointId = (principalId, topicId) => `${savingsWatchCheckpoint}:${digest([principalId, topicId])}`;
  function checkpoint(row) {
    if (!row) return empty();
    if (row.operation_kind !== savingsWatchCheckpoint) fail('conflict', 'Saved Savings Review settings are unavailable.');
    return { ...JSON.parse(row.result_identity), revision: Number(row.observed_revision) };
  }
  service.getSavingsWatch = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, topicId);
    const settings = checkpoint(operation(db, checkpointId(principalId, topicId)));
    assertCurrent();
    return settings;
  });
  const insuranceSlot = ({ principalId, topicId, source, policyIndex, expectedRevision }) =>
    `${insuranceStage}:${digest([principalId, topicId, source, policyIndex, expectedRevision])}`;
  function currentInsuranceApproval(db, runId) {
    const row = operation(db, runId);
    if (row?.operation_kind !== insuranceStage || !row.logical_operation_id || row.logical_operation_id.startsWith(insuranceStage)) return null;
    const approval = JSON.parse(row.result_identity);
    const topic = activeTopic(db, approval.topicId);
    const watch = checkpoint(operation(db, checkpointId(approval.principalId, approval.topicId)));
    if (topic.revision !== approval.expectedTopicRevision || watch.revision !== approval.expectedRevision ||
        !watch.sources.some(source => sameSource(source, approval.source))) return null;
    return approval;
  }
  service.prepareInsuranceSchedule = (approval, assertCurrent) => mutate(null, db => {
    assertCurrent();
    const { runId, topicId, principalId, expectedTopicRevision, expectedRevision, source } = approval;
    const topic = activeTopic(db, topicId);
    const watch = checkpoint(operation(db, checkpointId(principalId, topicId)));
    if (topic.revision !== expectedTopicRevision || watch.revision !== expectedRevision ||
        !watch.sources.some(item => sameSource(item, source))) fail('conflict', 'The insurance schedule approval is stale.');
    const slot = insuranceSlot(approval);
    const intent = digest({ ...approval, runId: null });
    const attempt = operation(db, runId);
    if (attempt && (attempt.operation_kind !== insuranceStage || !currentInsuranceApproval(db, runId) || attempt.intent_digest !== intent)) {
      fail('conflict', 'This operation belongs to another change.');
    }
    const existing = operation(db, slot);
    if (existing) {
      const previous = currentInsuranceApproval(db, existing.result_identity);
      if (existing.operation_kind !== insuranceStage || existing.intent_digest !== intent || !previous) {
        fail('conflict', 'A different pre-renewal check already occupies this reviewed schedule.');
      }
      return previous;
    }
    const staged = { ...approval, scheduleVersion: 2 };
    const now = new Date().toISOString();
    for (const [id, result] of [[runId, JSON.stringify(staged)], [slot, runId]]) {
      insert(db, { id, kind: insuranceStage, intent, result, revision: expectedRevision, now });
    }
    assertCurrent();
    return staged;
  });
  service.getCurrentInsuranceSchedule = runId => inspect(db => currentInsuranceApproval(db, runId));
  service.getInsuranceScheduleReceipt = runId => inspect(db => {
    const row = operation(db, `${insuranceReceipt}:${runId}`);
    return row?.operation_kind === insuranceReceipt ? JSON.parse(row.result_identity) : null;
  });
  service.recordInsuranceScheduleReceipt = (runId, value) => mutate(null, db => {
    const approval = currentInsuranceApproval(db, runId);
    if (!approval) fail('conflict', 'The insurance schedule approval is stale.');
    const id = `${insuranceReceipt}:${runId}`;
    const index = `${insuranceReceipt}:job:${value.jobId}`;
    const body = JSON.stringify(value);
    const existing = operation(db, id);
    const byJob = operation(db, index);
    if (existing || byJob) {
      if (existing?.operation_kind !== insuranceReceipt || existing.result_identity !== body ||
          byJob?.operation_kind !== insuranceReceipt || byJob.result_identity !== id) {
        fail('conflict', 'A different native insurance job was recorded.');
      }
      return;
    }
    const now = new Date().toISOString();
    for (const [key, result] of [[id, body], [index, id]]) {
      insert(db, { id: key, kind: insuranceReceipt, intent: digest(value), result, revision: approval.expectedRevision, now });
    }
  });
  service.listSavingsReviewDates = ({ topicIds, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    const find = db.prepare(`SELECT operation_kind, result_identity, observed_revision FROM operation_journal
      WHERE logical_operation_id = ? AND EXISTS (SELECT 1 FROM topics WHERE topic_id = ? AND lifecycle = 'active' AND para_category <> 'archive')`);
    const dates = [];
    for (const topicId of topicIds) {
      const { cadence } = checkpoint(find.get(checkpointId(principalId, topicId), topicId));
      const dueOn = savedSavingsReviewDue(cadence);
      if (dueOn) dates.push({ topicId, dueOn });
    }
    assertCurrent();
    return dates.sort((left, right) => left.dueOn.localeCompare(right.dueOn) || left.topicId.localeCompare(right.topicId));
  });
  service.saveSavingsWatch = (request, assertCurrent, verifyCollection) => {
    let input;
    try { input = normalize(request.input); }
    catch { return fail('invalid-request', 'Choose a valid watch source or review cadence.'); }
    const { topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId } = request;
    const id = checkpointId(principalId, topicId);
    const intent = digest([savingsWatchReceipt, id, expectedRevision, expectedTopicRevision, input]);
    function currentCommand(db) {
      assertCurrent();
      const topic = activeTopic(db, topicId);
      const receipt = operation(db, logicalOperationId);
      if (receipt) {
        if (receipt.operation_kind !== savingsWatchReceipt || receipt.intent_digest !== intent) fail('conflict', 'This operation belongs to another change.');
        return { replay: { revision: Number(receipt.observed_revision), updatedAt: receipt.updated_at } };
      }
      if (topic.revision !== expectedTopicRevision) fail('conflict', 'The Topic changed. Reopen Finances before saving.');
      const row = operation(db, id);
      const settings = checkpoint(row);
      if (settings.revision !== expectedRevision) fail('conflict', 'Saved Savings Review settings changed. Reload before saving.');
      if (input.action === 'collect-daily' && !settings.sources.some(source => sameSource(source, input.source))) {
        fail('conflict', 'Review the exact current watch before saving collection settings.');
      }
      return { row, settings };
    }
    const commit = () => mutate(null, db => {
      const { replay, row, settings } = currentCommand(db);
      if (replay) return replay;
      const { revision: current, sources, cadence, retailerCollection } = settings;
      const next = { sources, cadence, ...(retailerCollection ? { retailerCollection } : {}) };
      if (input.action === 'watch') {
        if (sources.some(source => sameSource(source, input.source))) fail('not-applied', 'That version is already watched.');
        if (sources.length >= 6) fail('not-applied', 'Remove a watched source before adding another.');
        next.sources = [...sources, input.source];
      } else if (input.action === 'unwatch') {
        next.sources = sources.filter(source => !sameSource(source, input.source));
        if (next.sources.length === sources.length) fail('not-applied', 'That version is already unwatched.');
        if (retailerCollection && sameSource(retailerCollection.source, input.source)) delete next.retailerCollection;
      } else if (input.action === 'replace') {
        const index = sources.findIndex(source => sameSource(source, input.previousSource));
        if (index < 0) fail('conflict', 'The watched version changed. Review the latest saved settings.');
        if (sources.some(source => sameSource(source, input.source))) fail('not-applied', 'That version is already watched.');
        next.sources = sources.with(index, input.source);
        if (retailerCollection && sameSource(retailerCollection.source, input.previousSource)) {
          next.retailerCollection = { ...retailerCollection, source: input.source };
        }
      } else if (input.action === 'collect-daily') {
        next.retailerCollection = { source: input.source, ...input.collection };
      } else if (input.action === 'remove-collection') {
        delete next.retailerCollection;
      } else if (input.action === 'cadence') {
        next.cadence = { anchorOn: input.anchorOn, everyDays: input.everyDays, reviewedOn: null };
      } else if (input.action === 'reviewed') {
        if (!cadence || input.reviewedOn < cadence.anchorOn || input.reviewedOn <= (cadence.reviewedOn ?? '')) {
          fail('not-applied', 'This review date does not advance the saved cadence.');
        }
        next.cadence = { ...cadence, reviewedOn: input.reviewedOn };
      } else next.cadence = null;
      const revision = current + 1;
      const now = new Date().toISOString();
      const result = JSON.stringify(next);
      if (row) {
        db.prepare('UPDATE operation_journal SET result_identity = ?, observed_revision = ?, updated_at = ? WHERE logical_operation_id = ?')
          .run(result, String(revision), now, id);
      } else insert(db, { id, kind: savingsWatchCheckpoint, intent: digest(id), result, revision, now });
      insert(db, { id: logicalOperationId, kind: savingsWatchReceipt, intent, result: id, revision, now });
      assertCurrent();
      return { revision, updatedAt: now };
    });
    if (input.action !== 'collect-daily' && input.action !== 'replace') return commit();
    const { replay, settings } = inspect(currentCommand);
    if (replay) return replay;
    let collectionCheck = input;
    if (input.action === 'replace') {
      const saved = settings.retailerCollection;
      if (!saved || !sameSource(saved.source, input.previousSource)) return commit();
      collectionCheck = { action: 'replace', source: input.source, collection: saved };
    }
    if (typeof verifyCollection !== 'function') fail('capability-unavailable', 'The authenticated Knowledge reader is unavailable.');
    return verifyCollection(collectionCheck).then(commit);
  };
}
