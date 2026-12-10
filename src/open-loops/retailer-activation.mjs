import { isDeepStrictEqual } from 'node:util';
import { retailerObservationToolName } from './retailer-capture.mjs';
import { sourceError } from '../sources/errors.mjs';
import { intentDigest } from '../sources/reference.mjs';
import { assertLogicalOperationId } from '../sources/operation-journal.mjs';

const jobPrefix = 'Life retailer check ';
const enableKind = 'retailer-schedule.enable.v1';
const enableMarker = 'Life retailer enable ';
const markedOperation = job => /^Life retailer enable ([0-9a-f-]{36})$/u.exec(job?.description ?? '')?.[1];
const enableIntent = (approval, receipt) => intentDigest({ action: enableKind, topicId: approval.topicId, referenceId: null,
  input: { principalId: approval.principalId, runId: approval.runId, jobId: receipt.jobId, expectedConfigRevision: receipt.configRevision } });

export function retailerScheduleDeclaration(approval) {
  const { runId, parent, collection } = approval;
  const [hour, minute] = collection.localTime.split(':').map(Number);
  return {
    name: jobPrefix + runId,
    ...(approval.workflowVersion === 3 ? { id: runId } : { declarationKey: 'command-center:retailer:' + runId }),
    enabled: false,
    sessionKey: parent.sessionKey,
    sessionTarget: 'isolated',
    wakeMode: 'now',
    schedule: { kind: 'cron', expr: `${minute} ${hour} * * *`, tz: collection.timeZone, staggerMs: 0 },
    payload: {
      kind: 'agentTurn',
      message: [2, 3].includes(approval.workflowVersion)
        ? 'Run the Life retailer collection identified by ' + runId + '. First call ' + retailerObservationToolName +
          ' with action collection-scope. Use the returned watched digest, node and listing for begin-capture and the exact Edge observation.'
        : 'Run the Life retailer collection identified by ' + runId + ' when its exact collection approval is available.',
      toolsAllow: ['computer', retailerObservationToolName]
    },
    delivery: { mode: 'none' }
  };
}

export async function submitRetailerSchedule(approval, assertCurrent, dispatch) {
  const job = retailerScheduleDeclaration(approval);
  const message = 'Stage the exact disabled Life retailer check. Call automations with ' +
    JSON.stringify({ action: 'plan', names: [job.name] }) + ', then with ' +
    JSON.stringify({ action: 'add', position: 1, job }) + '. Report the result in this Conversation.';
  const dispatchNative = dispatch ?? (await import('openclaw/plugin-sdk/gateway-method-runtime')).dispatchGatewayMethod;
  assertCurrent();
  const result = await dispatchNative('chat.send', {
    sessionKey: approval.parent.sessionKey, message, idempotencyKey: approval.runId
  }, { expectFinal: false, timeoutMs: 20_000 });
  assertCurrent();
  if (!result?.ok || result.payload?.runId !== approval.runId) {
    throw sourceError('unknown', 'OpenClaw did not confirm the activation turn. Check the staged schedule before retrying.');
  }
}

function matchingRetailerJob(job, expected) {
  return typeof job?.id === 'string' && Boolean(job.id) &&
    typeof job.configRevision === 'string' && Boolean(job.configRevision) &&
    (expected.id === undefined || job.id === expected.id) &&
    job.owner?.sessionKey === expected.sessionKey &&
    ['name', 'declarationKey', 'enabled', 'sessionKey', 'sessionTarget', 'wakeMode', 'schedule']
      .every(key => isDeepStrictEqual(job[key], expected[key])) &&
    job.delivery?.mode === expected.delivery.mode &&
    ['kind', 'message', 'toolsAllow'].every(key => isDeepStrictEqual(job.payload?.[key], expected.payload[key]));
}

function originalDisabledRetailerJob(job, approval) {
  return job.enabled === false && job.reauthorizationRequired !== true && job.state?.lastRunAtMs === undefined &&
    Number.isSafeInteger(job.createdAtMs) && job.createdAtMs === job.updatedAtMs &&
    job.createdAtMs >= Date.parse(approval.preparedAt);
}

function verifiedEnable(job, { approval, receipt }, getOperation) {
  const logicalOperationId = markedOperation(job);
  const entry = logicalOperationId && getOperation(logicalOperationId);
  if (entry?.operationKind !== enableKind || entry.intentDigest !== enableIntent(approval, receipt)) return null;
  return entry;
}

export function assertRunnableRetailerJob(job, binding, getOperation) {
  const expected = { ...retailerScheduleDeclaration(binding.approval), enabled: true };
  const witnessed = verifiedEnable(job, binding, getOperation);
  if (job?.id !== binding.receipt.jobId || !matchingRetailerJob(job, expected) || job.reauthorizationRequired === true ||
      witnessed?.state !== 'applied' || witnessed.resultIdentity !== job.id || witnessed.observedRevision !== job.configRevision) {
    throw sourceError('unauthenticated', 'The enabled native job no longer matches the approved retailer check.');
  }
}

export async function readStagedRetailerSchedule(approval, gateway, assertCurrent, receipt, getOperation, recoverReceipt) {
  const expected = retailerScheduleDeclaration(approval);
  assertCurrent();
  const found = await gateway.request('cron.list', { includeDisabled: true, query: expected.id ?? expected.name });
  assertCurrent();
  if (!Array.isArray(found?.jobs) || found.hasMore === true) {
    throw sourceError('unknown', 'The native Scheduler did not return a complete result for this approval.');
  }
  const matches = found.jobs.filter(job => job.name === expected.name ||
    (expected.id ? job.id === expected.id : job.declarationKey === expected.declarationKey));
  if (!matches.length) {
    if (expected.id && receipt()) throw sourceError('conflict', 'The recorded native retailer job is unavailable.');
    return { status: 'pending' };
  }
  if (matches.length !== 1 || typeof matches[0].id !== 'string' || !matches[0].id) {
    throw sourceError('conflict', 'Native Scheduler returned competing jobs for this approval.');
  }
  const job = await gateway.request('cron.get', { id: matches[0].id });
  assertCurrent();
  if (job?.id !== matches[0].id || !matchingRetailerJob(job, { ...expected, enabled: job?.enabled === true })) {
    throw sourceError('conflict', 'The native job differs from this reviewed disabled schedule.');
  }
  const admitted = receipt();
  if (!admitted) {
    if (!expected.id || !originalDisabledRetailerJob(job, approval)) {
      throw sourceError('unknown', 'The native job is present and its creation receipt is unverified.');
    }
    if (!recoverReceipt) return { status: 'stage-recovery' };
    await recoverReceipt({ jobId: job.id, configRevision: job.configRevision });
    assertCurrent();
    return { status: 'staged', configRevision: job.configRevision };
  }
  if (job.enabled) {
    const entry = verifiedEnable(job, { approval, receipt: admitted }, getOperation);
    if (entry && ['pending', 'unknown', 'not-applied'].includes(entry.state)) {
      return { status: 'enable-recovery', logicalOperationId: entry.logicalOperationId, configRevision: admitted.configRevision };
    }
    assertRunnableRetailerJob(job, { approval, receipt: admitted }, getOperation);
    return { status: 'active' };
  }
  if (job.id !== admitted.jobId || job.configRevision !== admitted.configRevision) {
    throw sourceError('conflict', 'The native job changed after the approved staging turn.');
  }
  return { status: 'staged', configRevision: admitted.configRevision };
}

export async function enableRetailerSchedule({ approval, receipt, expectedConfigRevision, logicalOperationId, coordinator, gateway, assertCurrent, verifyParent }) {
  if (receipt.configRevision !== expectedConfigRevision) throw sourceError('conflict', 'Recheck the original staged scheduler revision.');
  const staged = retailerScheduleDeclaration(approval);
  const active = { ...staged, enabled: true };
  const commandId = assertLogicalOperationId(logicalOperationId);
  const marker = enableMarker + commandId;
  const read = async () => {
    assertCurrent();
    const job = await gateway.request('cron.get', { id: receipt.jobId });
    await verifyParent();
    assertCurrent();
    if (job?.id !== receipt.jobId) throw sourceError('conflict', 'The staged retailer job is unavailable.');
    return job;
  };
  const sameEnable = job => job.description === marker && matchingRetailerJob(job, active) && job.reauthorizationRequired !== true;
  const sameStage = job => job.configRevision === expectedConfigRevision && matchingRetailerJob(job, staged);
  const value = job => ({ id: job.id, revision: job.configRevision });
  const result = await coordinator.mutate({
    operationKind: enableKind, logicalOperationId: commandId, requestId: commandId,
    intentDigest: enableIntent(approval, receipt),
    async execute() {
      if (!sameStage(await read())) throw sourceError('conflict', 'The staged retailer job changed before enabling.');
      assertCurrent();
      const after = await gateway.request('cron.update', { id: receipt.jobId, expectedConfigRevision,
        patch: { enabled: true, description: marker } }, { requestId: commandId });
      assertCurrent();
      if (after?.id !== receipt.jobId || !sameEnable(after)) throw sourceError('unavailable', 'The native enable response could not be verified.');
      return value(after);
    },
    async reconcile({ applied, resultIdentity, observedRevision }) {
      const job = await read();
      if (sameEnable(job) && (!applied || (resultIdentity === job.id && observedRevision === job.configRevision))) {
        return { outcome: 'applied', value: value(job) };
      }
      if (!applied && sameStage(job)) return { outcome: 'not-applied' };
      return { outcome: 'unknown' };
    }
  });
  assertCurrent();
  if (result.status !== 'applied') throw sourceError('conflict', 'The scheduled enable operation requires review.');
  return { status: 'active' };
}

const addCommand = job => ({ action: 'add', position: 1, job });

export function registerRetailerActivationGate(api, readApproval, recordReceipt) {
  if (typeof api.on !== 'function') return;
  const refused = { block: true, blockReason: 'The native schedule must match the current reviewed Life activation.' };
  api.on('before_tool_call', async (event, context) => {
    const { sessionKey, sessionId, runId } = context ?? {};
    const input = event.params;
    const lifeName = name => typeof name === 'string' && name.startsWith(jobPrefix);
    const lifeRequest = Boolean(lifeName(input?.job?.name) ||
      (Array.isArray(input?.names) && input.names.some(lifeName)) ||
      (typeof input?.job?.declarationKey === 'string' && input.job.declarationKey.startsWith('command-center:retailer:')));
    if (!runId || !sessionId || !sessionKey) return lifeRequest ? refused : undefined;
    let approval;
    try {
      approval = await readApproval({ runId, sessionId, sessionKey });
    } catch {
      return refused;
    }
    if (!approval) return lifeRequest ? refused : undefined;
    const job = retailerScheduleDeclaration(approval);
    const plan = { action: 'plan', names: [job.name] };
    const add = addCommand(job);
    if (!isDeepStrictEqual(input, plan) && !isDeepStrictEqual(input, add)) return refused;
  }, { matcher: ['automations', 'cron'] });
  api.on('after_tool_call', async (event, context) => {
    const { sessionKey, sessionId, runId } = context ?? {};
    const observed = event.result?.details;
    const name = event.params?.job?.name;
    if (!sessionKey || !sessionId || !runId || !event.toolCallId ||
        (event.runId && event.runId !== runId) || event.error || event.params?.action !== 'add' ||
        typeof name !== 'string' || !name.startsWith(jobPrefix)) return;
    const identity = { sessionKey, sessionId, runId };
    let approval;
    try { approval = await readApproval(identity); }
    catch { return; }
    if (!approval) return;
    const expected = retailerScheduleDeclaration(approval);
    // The native conditional add returns the job itself. The legacy
    // declarative add wraps the job and explicitly reports whether it created it.
    const job = expected.id ? observed : observed?.created === true ? observed.job : undefined;
    if (isDeepStrictEqual(event.params, addCommand(expected)) && matchingRetailerJob(job, expected) &&
        (!expected.id || originalDisabledRetailerJob(job, approval))) {
      await recordReceipt(identity, { jobId: job.id, configRevision: job.configRevision });
    }
  }, { matcher: ['automations', 'cron'] });
}
