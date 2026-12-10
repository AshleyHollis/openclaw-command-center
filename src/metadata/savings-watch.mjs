import { createHash } from 'node:crypto';
import { parseFinanceDate } from '../native-ui/finance-csv.mjs';
import { savedSavingsReviewDue } from '../native-ui/savings-comparison.mjs';

export const savingsWatchCheckpoint = 'savings-watch.checkpoint.v1';
export const savingsWatchReceipt = 'savings-watch.save.v1';
export const retailerActivationIntent = 'savings-watch.retailer-activation.v1';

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
  const activationSlot = (topicId, principalId, revision) =>
    `${retailerActivationIntent}:slot:${digest([topicId, principalId, revision])}`;
  const activationJob = jobId => `${retailerActivationIntent}:job:${jobId}`;
  const activationReceipt = runId => `${retailerActivationIntent}:receipt:${runId}`;
  function activationBase(db, { topicId, principalId, expectedRevision, expectedTopicRevision, parent }) {
    const topic = activeTopic(db, topicId);
    const watch = checkpoint(operation(db, checkpointId(principalId, topicId)));
    if (topic.revision !== expectedTopicRevision || watch.revision !== expectedRevision) {
      fail('conflict', 'The Topic or reviewed retailer schedule changed.');
    }
    const collection = watch.retailerCollection;
    if (!collection?.nodeId) fail('not-applied', 'Save the exact listing, Computer Use node and time before activation.');
    const session = db.prepare(`SELECT state.session_id, COALESCE(locator.locator, reference.external_source_id) AS session_key
      FROM source_references AS reference JOIN session_state AS state USING(reference_id)
      LEFT JOIN source_locators AS locator USING(reference_id)
      WHERE reference.reference_id = ? AND reference.topic_id = ? AND reference.source_system = 'openclaw'
        AND reference.source_kind = 'session' AND state.status = 'open' AND state.is_primary = 1`).get(parent.referenceId, topicId);
    if (session?.session_id !== parent.sessionId || session.session_key !== parent.sessionKey ||
        parent.sessionKey.split(':')[1] !== collection.source.agent) {
      fail('conflict', 'The reviewed Primary Conversation no longer owns this retailer schedule.');
    }
    return collection;
  }

  service.prepareRetailerActivation = async (request, assertCurrent, verify) => {
    const { topicId, principalId, expectedRevision, expectedTopicRevision, logicalOperationId, parent } = request;
    if (typeof logicalOperationId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(logicalOperationId) ||
        typeof parent?.referenceId !== 'string' || !parent.referenceId || typeof parent.sessionId !== 'string' || !parent.sessionId ||
        typeof parent.sessionKey !== 'string' || !/^agent:[^:]+:(?!cron:).+$/u.test(parent.sessionKey) ||
        (parent.lifecycleRevision !== null && (typeof parent.lifecycleRevision !== 'string' || !parent.lifecycleRevision))) {
      fail('invalid-request', 'Retailer activation requires the exact Primary Conversation and an operation ID.');
    }
    const binding = { referenceId: parent.referenceId, sessionId: parent.sessionId, sessionKey: parent.sessionKey,
      lifecycleRevision: parent.lifecycleRevision };
    const reviewed = { topicId, principalId, expectedRevision, expectedTopicRevision, parent: binding };
    const ticket = digest([retailerActivationIntent, reviewed]);
    const slot = activationSlot(topicId, principalId, expectedRevision);
    function inspectRequest(db) {
      assertCurrent();
      const existing = operation(db, logicalOperationId);
      if (existing) {
        if (existing.operation_kind !== retailerActivationIntent || existing.intent_digest !== ticket) {
          fail('conflict', 'This operation belongs to another change.');
        }
        return { replay: JSON.parse(existing.result_identity) };
      }
      if (operation(db, slot)) fail('conflict', 'An activation already exists for this reviewed schedule. Recover that activation.');
      return { collection: activationBase(db, reviewed) };
    }
    const { replay, collection } = inspect(inspectRequest);
    if (replay) return replay;
    if (typeof verify !== 'function') fail('capability-unavailable', 'Retailer activation requires live evidence and Conversation verification.');
    await verify({ collection, parent: binding });
    return mutate(null, db => {
      const current = inspectRequest(db);
      if (current.replay) return current.replay;
      const now = new Date().toISOString();
      const value = { ...reviewed, runId: logicalOperationId, collection: current.collection, preparedAt: now, workflowVersion: 3 };
      insert(db, { id: logicalOperationId, kind: retailerActivationIntent, intent: ticket, result: JSON.stringify(value), revision: expectedRevision, now });
      insert(db, { id: slot, kind: retailerActivationIntent, intent: ticket, result: logicalOperationId, revision: expectedRevision, now });
      assertCurrent();
      return value;
    });
  };

  function currentRetailerActivation(db, { runId, sessionId, sessionKey }) {
    const existing = operation(db, runId);
    if (!existing || existing.operation_kind !== retailerActivationIntent || existing.logical_operation_id.startsWith(retailerActivationIntent)) return null;
    const approval = JSON.parse(existing.result_identity);
    if (approval.parent.sessionId !== sessionId || approval.parent.sessionKey !== sessionKey) {
      fail('unauthenticated', 'This turn does not own the retailer activation.');
    }
    activationBase(db, approval);
    return approval;
  }
  service.getCurrentRetailerActivation = (identity, assertCurrent) => inspect(db => {
    assertCurrent();
    const approval = currentRetailerActivation(db, identity);
    assertCurrent();
    return approval;
  });
  service.recordRetailerScheduleReceipt = (identity, { jobId, configRevision }, assertCurrent) => mutate(null, db => {
    assertCurrent();
    const approval = currentRetailerActivation(db, identity);
    if (!approval) fail('not-applied', 'The native schedule has no current retailer approval.');
    if (typeof jobId !== 'string' || !jobId || typeof configRevision !== 'string' || !configRevision) {
      fail('invalid-request', 'The exact native schedule receipt is required.');
    }
    const receiptId = activationReceipt(approval.runId);
    const jobKey = activationJob(jobId);
    const value = { jobId, configRevision, runId: approval.runId };
    const body = JSON.stringify(value);
    const receipt = operation(db, receiptId);
    const index = operation(db, jobKey);
    if (receipt || index) {
      if (receipt?.result_identity !== body || index?.result_identity !== receiptId) {
        fail('conflict', 'The retailer approval or native job already has a different receipt.');
      }
    } else {
      const now = new Date().toISOString();
      const common = { kind: retailerActivationIntent, intent: digest(value), revision: approval.expectedRevision, now };
      insert(db, { ...common, id: receiptId, result: body });
      insert(db, { ...common, id: jobKey, result: receiptId });
    }
    assertCurrent();
    return value;
  });
  service.getRetailerScheduleReceipt = (approval, assertCurrent) => inspect(db => {
    assertCurrent();
    if (!currentRetailerActivation(db, { runId: approval.runId, ...approval.parent })) return null;
    const receipt = operation(db, activationReceipt(approval.runId));
    assertCurrent();
    return receipt ? JSON.parse(receipt.result_identity) : null;
  });
  service.getRetailerScheduleBinding = (jobId, assertCurrent) => inspect(db => {
    assertCurrent();
    const index = operation(db, activationJob(jobId));
    if (!index) return null;
    const receipt = operation(db, index.result_identity);
    if (receipt?.intent_digest !== index.intent_digest) fail('conflict', 'The native retailer job receipt is unavailable.');
    const exact = JSON.parse(receipt.result_identity);
    const prepared = JSON.parse(operation(db, exact.runId)?.result_identity ?? 'null');
    if (!prepared || exact.jobId !== jobId) fail('conflict', 'The native retailer job approval is unavailable.');
    activationBase(db, prepared);
    assertCurrent();
    return { approval: prepared, receipt: exact };
  });
  service.isRetailerScheduleJob = jobId => inspect(db =>
    operation(db, activationJob(jobId))?.operation_kind === retailerActivationIntent);
  service.findPreparedRetailerActivation = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, topicId);
    const watch = checkpoint(operation(db, checkpointId(principalId, topicId)));
    const slot = operation(db, activationSlot(topicId, principalId, watch.revision));
    if (!slot) return null;
    const receipt = operation(db, slot.result_identity);
    if (slot.operation_kind !== retailerActivationIntent || receipt?.operation_kind !== retailerActivationIntent ||
        receipt.intent_digest !== slot.intent_digest) {
      fail('conflict', 'The original retailer activation receipt is unavailable.');
    }
    const approval = JSON.parse(receipt.result_identity);
    activationBase(db, approval);
    assertCurrent();
    return approval;
  });
  service.getSavingsWatch = ({ topicId, principalId }, assertCurrent) => inspect(db => {
    assertCurrent();
    activeTopic(db, topicId);
    const settings = checkpoint(operation(db, checkpointId(principalId, topicId)));
    assertCurrent();
    return settings;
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
