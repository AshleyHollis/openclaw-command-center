import { isDeepStrictEqual } from 'node:util';
import { retailerObservationToolName } from './retailer-capture.mjs';
import { sourceError } from '../sources/errors.mjs';

const jobPrefix = 'Life retailer check ';

export function retailerScheduleDeclaration(approval) {
  const { runId, parent, collection } = approval;
  const [hour, minute] = collection.localTime.split(':').map(Number);
  return {
    name: jobPrefix + runId,
    declarationKey: 'command-center:retailer:' + runId,
    enabled: false,
    sessionKey: parent.sessionKey,
    sessionTarget: 'isolated',
    wakeMode: 'now',
    schedule: { kind: 'cron', expr: `${minute} ${hour} * * *`, tz: collection.timeZone, staggerMs: 0 },
    payload: {
      kind: 'agentTurn',
      message: 'Run the Life retailer collection identified by ' + runId + ' when its exact collection approval is available.',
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

export async function readStagedRetailerSchedule(approval, gateway, assertCurrent) {
  const expected = retailerScheduleDeclaration(approval);
  assertCurrent();
  const found = await gateway.request('cron.list', { includeDisabled: true, query: expected.name });
  assertCurrent();
  if (!Array.isArray(found?.jobs) || found.hasMore === true) {
    throw sourceError('unknown', 'The native Scheduler did not return a complete result for this approval.');
  }
  const matches = found.jobs.filter(job => job.name === expected.name || job.declarationKey === expected.declarationKey);
  if (!matches.length) return { status: 'pending' };
  if (matches.length !== 1 || typeof matches[0].id !== 'string' || !matches[0].id) {
    throw sourceError('conflict', 'Native Scheduler returned competing jobs for this approval.');
  }
  const job = await gateway.request('cron.get', { id: matches[0].id });
  assertCurrent();
  if (!job || job.id !== matches[0].id || !job.configRevision ||
      ['name', 'declarationKey', 'enabled', 'sessionKey', 'sessionTarget', 'wakeMode', 'schedule']
        .some(key => !isDeepStrictEqual(job[key], expected[key])) ||
      job.delivery?.mode !== expected.delivery.mode ||
      ['kind', 'message', 'toolsAllow'].some(key => !isDeepStrictEqual(job.payload?.[key], expected.payload[key]))) {
    throw sourceError('conflict', 'The native job differs from this reviewed disabled schedule.');
  }
  return { status: 'staged' };
}

export function registerRetailerActivationGate(api, readApproval) {
  if (typeof api.on !== 'function') return;
  const refused = { block: true, blockReason: 'The native schedule must match the current reviewed Life activation.' };
  api.on('before_tool_call', (event, context) => {
    const { sessionKey, sessionId, runId } = context ?? {};
    const input = event.params;
    const lifeName = name => typeof name === 'string' && name.startsWith(jobPrefix);
    const lifeRequest = Boolean(lifeName(input?.job?.name) ||
      (Array.isArray(input?.names) && input.names.some(lifeName)) ||
      (typeof input?.job?.declarationKey === 'string' && input.job.declarationKey.startsWith('command-center:retailer:')));
    if (!runId || !sessionId || !sessionKey) return lifeRequest ? refused : undefined;
    let approval;
    try {
      approval = readApproval({ runId, sessionId, sessionKey });
    } catch {
      return refused;
    }
    if (!approval) return lifeRequest ? refused : undefined;
    const job = retailerScheduleDeclaration(approval);
    const plan = { action: 'plan', names: [job.name] };
    const add = { action: 'add', position: 1, job };
    if (!isDeepStrictEqual(input, plan) && !isDeepStrictEqual(input, add)) return refused;
  }, { matcher: ['automations', 'cron'] });
}
