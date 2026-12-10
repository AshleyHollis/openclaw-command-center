import { createHash } from 'node:crypto';
import { sourceError } from '../sources/errors.mjs';

const captureLifetimeMs = 10 * 60_000;
const maximumPendingCaptures = 32;
const scheduledKey = /^agent:([^:]+):cron:([^:]+):run:([^:]+)$/u;
const edgeNames = new Set(['edge', 'microsoft-edge', 'msedge', 'msedge-exe']);
export const retailerObservationToolName = 'command_center_prepare_retailer_refresh';
const sessionIdentity = context => context?.sessionKey + '\0' + context?.sessionId;

function currentSession(context) {
  const { sessionKey, sessionId, assertInvocationCurrent } = context ?? {};
  if (!scheduledKey.test(sessionKey ?? '') || typeof sessionId !== 'string' || !sessionId ||
      typeof assertInvocationCurrent !== 'function') {
    throw sourceError('unauthenticated', 'A retailer capture requires the current native scheduled run.');
  }
  try {
    if (assertInvocationCurrent()?.then) throw new Error('Asynchronous invocation guard.');
  } catch {
    throw sourceError('unauthenticated', 'The native retailer capture invocation is no longer current.');
  }
  return sessionIdentity(context);
}

export function registerRetailerCapture(api, { now = () => new Date(), authorize, isManaged } = {}) {
  const runs = new Map();
  const invocations = new Map();
  const find = context => {
    const key = sessionIdentity(context);
    const run = runs.get(key);
    if (run && run.expiresAt <= now().getTime()) {
      runs.delete(key);
      return undefined;
    }
    return run;
  };
  const invocationKey = (context, toolCallId) => sessionIdentity(context) + '\0' + toolCallId;
  function takeInvocation(context, toolCallId) {
    currentSession(context);
    const key = invocationKey(context, toolCallId);
    const invocation = invocations.get(key);
    invocations.delete(key);
    if (!invocation || invocation.expiresAt <= now().getTime()) {
      throw sourceError('unauthenticated', 'The native Scheduler did not admit this capture invocation.');
    }
    return invocation.runId;
  }
  async function checkApproval(context, input) {
    if (!authorize) return;
    const target = scheduledKey.exec(context.sessionKey);
    if (!target || target[3] !== context.sessionId) {
      throw sourceError('unauthenticated', 'The native occurrence does not own this capture Session.');
    }
    const collection = await authorize({ agentId: target[1], jobId: target[2],
      ...(input ? { nodeId: input.nodeId, watchedSha256: input.watchedSha256 } : {}) });
    currentSession(context);
    return collection;
  }

  if (typeof api.on === 'function') {
    api.on('before_tool_call', (event, context) => {
      const run = find(context);
      if (event.toolName === retailerObservationToolName) {
        const input = event.params;
        if (!run && !authorize && input?.action === undefined && input?.captureRef === undefined) return;
        if (context?.trigger !== 'cron' || !scheduledKey.test(context?.sessionKey ?? '') || !event.toolCallId || !event.runId) return;
        const time = now().getTime();
        for (const [key, invocation] of invocations) {
          if (invocation.expiresAt <= time) invocations.delete(key);
        }
        if (invocations.size < maximumPendingCaptures) {
          invocations.set(invocationKey(context, event.toolCallId), { runId: event.runId, expiresAt: time + captureLifetimeMs });
        }
        return;
      }
      if (event.toolName !== 'computer') return;
      const targetSession = scheduledKey.exec(context?.sessionKey ?? '');
      if (targetSession && isManaged?.(targetSession[2])) {
        return guardComputer(event, context, run, targetSession);
      }
      if (!run) return;
      run.capture = undefined;
      run.pending = undefined;
      if (context.trigger !== 'cron' || event.runId !== run.runId) {
        run.edgeWindows.clear();
        return;
      }
      trackComputer(event, run);
    }, { matcher: ['computer', retailerObservationToolName] });

    api.on('after_tool_call', (event, context) => {
      const run = find(context);
      const pending = run?.pending;
      if (!pending || event.toolName !== 'computer' || event.toolCallId !== pending.toolCallId ||
          event.runId !== pending.runId) return;
      run.pending = undefined;
      const details = event.result?.details;
      const result = details?.result;
      if (event.error || details?.action !== pending.action || details.node !== run.nodeId || result?.ok !== true) return;
      if (pending.action === 'list_windows') {
        const windows = result.details?.windows;
        if (!Array.isArray(windows)) return;
        for (const window of windows) {
          const app = typeof window?.appName === 'string' ? window.appName.toLowerCase().replace(/[ ._]+/gu, '-') : null;
          if (typeof window.windowRef === 'string' && edgeNames.has(app)) run.edgeWindows.add(window.windowRef);
        }
        return;
      }
      const image = result.observation;
      if (image?.kind !== 'window' || typeof image.observationId !== 'string' || image.base64 !== '[image]') return;
      const receipt = { runId: pending.runId, toolCallId: pending.toolCallId, nodeId: run.nodeId,
        windowRef: pending.windowRef, observationId: image.observationId, observedAt: now().toISOString(), watchedSha256: run.watchedSha256 };
      run.capture = { ...receipt, captureRef: createHash('sha256').update(JSON.stringify(receipt)).digest('hex') };
    }, { matcher: ['computer'] });
  }

  function trackComputer(event, run) {
    const { action, target, node, windowRef } = event.params ?? {};
    if (action === 'list_windows') run.edgeWindows.clear();
    if (target !== 'node' || node !== run.nodeId || !event.toolCallId || !event.runId) return;
    if (action !== 'list_windows' && (action !== 'get_window_state' || !run.edgeWindows.has(windowRef))) return;
    run.pending = { action, windowRef, toolCallId: event.toolCallId, runId: event.runId };
  }

  async function guardComputer(event, context, run, targetSession) {
    const refused = { block: true, blockReason: 'Scheduled retailer capture can read only its approved Edge window and node.' };
    if (!run || context.trigger !== 'cron' || context.sessionId !== targetSession[3] || event.runId !== run.runId) return refused;
    run.capture = undefined;
    run.pending = undefined;
    try {
      await authorize({ agentId: targetSession[1], jobId: targetSession[2], nodeId: run.nodeId, watchedSha256: run.watchedSha256 });
    } catch {
      return refused;
    }
    if (find(context) !== run) return refused;
    trackComputer(event, run);
    if (!run.pending) return refused;
  }

  return {
    isArmed: context => Boolean(find(context)),
    needsCapture: context => Boolean(authorize && scheduledKey.test(context?.sessionKey ?? '')),
    async scope(context, toolCallId) {
      takeInvocation(context, toolCallId);
      const collection = await checkApproval(context);
      if (!collection) throw sourceError('capability-unavailable', 'The approved retailer collection scope is unavailable.');
      const { source, nodeId, productId, unit, size, count, listingUrl, area, store, channel, timeZone } = collection;
      return { outcome: 'collection-ready', source, nodeId, listing: { productId, unit, size, count, listingUrl, area, store, channel }, timeZone };
    },
    async begin(context, toolCallId, { nodeId, watchedSha256 }) {
      if (typeof api.on !== 'function') throw sourceError('capability-unavailable', 'Native capture hooks are unavailable.');
      const runId = takeInvocation(context, toolCallId);
      const key = sessionIdentity(context);
      if (typeof nodeId !== 'string' || !nodeId || nodeId.trim() !== nodeId || nodeId.length > 160 ||
          typeof watchedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(watchedSha256)) {
        throw sourceError('invalid-request', 'Supply the exact approved node and watched comparison digest.');
      }
      await checkApproval(context, { nodeId, watchedSha256 });
      const time = now().getTime();
      for (const [id, run] of runs) {
        if (run.expiresAt <= time) runs.delete(id);
      }
      const existing = runs.get(key);
      if (existing) {
        if (existing.runId !== runId || existing.nodeId !== nodeId || existing.watchedSha256 !== watchedSha256) {
          throw sourceError('conflict', 'This run already selected a different node or watched comparison.');
        }
        return { outcome: 'capture-ready' };
      }
      if (runs.size >= maximumPendingCaptures) throw sourceError('capability-unavailable', 'Retailer capture capacity is unavailable.');
      runs.set(key, { runId, nodeId, watchedSha256, edgeWindows: new Set(), expiresAt: time + captureLifetimeMs });
      return { outcome: 'capture-ready' };
    },
    async receipt(context, toolCallId) {
      const runId = takeInvocation(context, toolCallId);
      const run = find(context);
      const collection = run?.runId === runId ? await checkApproval(context, run) : undefined;
      const capture = run?.runId === runId ? run.capture : undefined;
      return capture ? { outcome: 'capture-observed', ...capture, ...(collection ? { collection } : {}) } : { outcome: 'capture-unavailable' };
    }
  };
}
