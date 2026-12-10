import { isDeepStrictEqual } from 'node:util';
import { sourceError } from '../sources/errors.mjs';

const prefix = 'Life insurance check ';
const keyPrefix = 'command-center:insurance:';
export const insuranceCollectionToolName = 'command_center_check_insurance_evidence';

export function insuranceCollectionStatusTool() {
  return {
    name: insuranceCollectionToolName,
    description: 'Report the status of a staged Life insurance check. Collection requires separate activation.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    outputSchema: {
      type: 'object', additionalProperties: false, properties: { outcome: { type: 'string' } }, required: ['outcome']
    },
    async execute() {
      const details = { outcome: 'collection-inactive' };
      return { details, content: [{ type: 'text', text: JSON.stringify(details) }] };
    }
  };
}

export function insuranceScheduleDeclaration({ runId, parent, preview, scheduleVersion }) {
  const job = {
    name: prefix + runId,
    declarationKey: keyPrefix + runId,
    enabled: false,
    sessionKey: parent.sessionKey,
    sessionTarget: 'isolated',
    wakeMode: 'now',
    schedule: { kind: 'at', at: preview.checkAt },
    payload: { kind: 'agentTurn', message: 'Check the reviewed Life insurance evidence for ' + runId + ' using ' + insuranceCollectionToolName + '.',
      toolsAllow: [insuranceCollectionToolName] },
    delivery: { mode: 'none' }
  };
  // Persisted approvals without a version retain their original native declaration.
  if (scheduleVersion === undefined) return job;
  if (scheduleVersion !== 2) throw sourceError('conflict', 'The approved insurance schedule format is unavailable.');
  const [, month, day] = preview.checkOn.split('-');
  return {
    ...job,
    schedule: { kind: 'cron', expr: `0 9 ${Number(day)} ${Number(month)} *`, tz: preview.timeZone, staggerMs: 0 },
    trigger: {
      once: true,
      script: `const status = await ${insuranceCollectionToolName}({}); return {fire: status.outcome === "collection-approved"};`
    }
  };
}

const plan = job => ({ action: 'plan', names: [job.name] });
const add = job => ({ action: 'add', position: 1, job });

function matches(job, expected) {
  return typeof job?.id === 'string' && Boolean(job.id) && typeof job.configRevision === 'string' && Boolean(job.configRevision) &&
    job.owner?.sessionKey === expected.sessionKey &&
    ['name', 'declarationKey', 'enabled', 'sessionKey', 'sessionTarget', 'wakeMode', 'schedule']
      .every(key => isDeepStrictEqual(job[key], expected[key])) &&
    isDeepStrictEqual(job.trigger, expected.trigger) &&
    job.delivery?.mode === 'none' &&
    ['kind', 'message', 'toolsAllow'].every(key => isDeepStrictEqual(job.payload?.[key], expected.payload[key]));
}

export async function readStagedInsuranceSchedule(approval, gateway, assertCurrent, readReceipt) {
  const expected = insuranceScheduleDeclaration(approval);
  assertCurrent();
  const result = await gateway.request('cron.list', { includeDisabled: true, query: expected.name });
  assertCurrent();
  if (!Array.isArray(result?.jobs) || result.hasMore === true) throw sourceError('unknown', 'The native schedule search was incomplete.');
  const candidates = result.jobs.filter(job => job.name === expected.name || job.declarationKey === expected.declarationKey);
  const receipt = readReceipt();
  if (!candidates.length && !receipt) return { status: 'pending' };
  if (candidates.length !== 1 || typeof candidates[0].id !== 'string') {
    throw sourceError('conflict', 'The approved insurance check does not have one native staged job.');
  }
  const job = await gateway.request('cron.get', { id: candidates[0].id });
  assertCurrent();
  if (!matches(job, expected) || job.id !== candidates[0].id) throw sourceError('conflict', 'The native job differs from the approved disabled insurance check.');
  if (!receipt) throw sourceError('unknown', 'The native job is present and its creation receipt is unverified.');
  if (receipt.jobId !== job.id || receipt.configRevision !== job.configRevision) {
    throw sourceError('conflict', 'The native insurance job changed after staging.');
  }
  return { status: 'staged' };
}

export async function submitInsuranceSchedule(approval, assertCurrent, dispatch) {
  const job = insuranceScheduleDeclaration(approval);
  const message = 'Stage the exact disabled Life insurance check. Call automations with ' +
    JSON.stringify(plan(job)) + ', then with ' + JSON.stringify(add(job)) + '. Report the result in this Conversation.';
  const send = dispatch ?? (await import('openclaw/plugin-sdk/gateway-method-runtime')).dispatchGatewayMethod;
  assertCurrent();
  const result = await send('chat.send', {
    sessionKey: approval.parent.sessionKey, message, idempotencyKey: approval.runId
  }, { expectFinal: false, timeoutMs: 20_000 });
  assertCurrent();
  if (!result?.ok || result.payload?.runId !== approval.runId) {
    throw sourceError('unknown', 'OpenClaw did not confirm the insurance staging turn. Check the native job before retrying.');
  }
}

export function registerInsuranceScheduleGate(api, readApproval, recordReceipt) {
  if (typeof api.on !== 'function') return;
  const matcher = ['automations', 'cron'];
  const refused = { block: true, blockReason: 'The insurance job must match the reviewed disabled Life schedule.' };
  const insuranceName = name => typeof name === 'string' && name.startsWith(prefix);
  api.on('before_tool_call', async (event, context) => {
    const input = event.params;
    const reserved = insuranceName(input?.job?.name) || input?.job?.declarationKey?.startsWith?.(keyPrefix) ||
      (Array.isArray(input?.names) && input.names.some(insuranceName));
    let approval;
    try { approval = await readApproval(context); }
    catch { return refused; }
    if (!approval) return reserved ? refused : undefined;
    const expected = insuranceScheduleDeclaration(approval);
    if (!isDeepStrictEqual(input, plan(expected)) && !isDeepStrictEqual(input, add(expected))) return refused;
  }, { matcher });
  api.on('after_tool_call', async (event, context) => {
    const observed = event.result?.details;
    if (!event.toolCallId || event.error || observed?.created !== true || !insuranceName(observed.job?.name) ||
        (event.runId && event.runId !== context?.runId)) return;
    let approval;
    try { approval = await readApproval(context); }
    catch { return; }
    if (!approval) return;
    const expected = insuranceScheduleDeclaration(approval);
    if (isDeepStrictEqual(event.params, add(expected)) && matches(observed.job, expected)) {
      await recordReceipt(context, { jobId: observed.job.id, configRevision: observed.job.configRevision });
    }
  }, { matcher });
}
