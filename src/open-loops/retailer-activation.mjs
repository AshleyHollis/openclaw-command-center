import { isDeepStrictEqual } from 'node:util';
import { retailerObservationToolName } from './retailer-capture.mjs';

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
