import { errorResult, sourceError } from '../sources/errors.mjs';
import { createRequestScopedGatewayRequest } from './gateway-method-dispatch.mjs';
import { captureHistoryReadAuthority } from './read-authority.mjs';

const listMethod = 'command-center.v1.entity-history.list';
const readMethod = 'command-center.v1.entity-history.read';
const actionMethod = 'plugins.sessionAction';
const denied = () => sourceError('unauthenticated', 'The Entity history request is no longer current.');

function boundedParams(params, list) {
  const allowed = list ? ['schemaVersion'] : ['schemaVersion', 'entity', 'limit', 'cursor', 'originalId', 'workId'];
  if (!params || params.schemaVersion !== 1 || Array.isArray(params)
    || Object.keys(params).some(key => !allowed.includes(key))) {
    throw sourceError('invalid-request', 'Invalid Entity history request.');
  }
  const { schemaVersion: _version, ...input } = params;
  return input;
}

function knowledgeReader(request, assertCurrent) {
  const scopes = new Map();
  async function action(agentId, actionId, payload) {
    assertCurrent();
    try {
      const response = await request(actionMethod, { pluginId: 'knowledge', actionId, agentId, payload });
      assertCurrent();
      return response?.ok === true ? response.result : null;
    } catch (error) {
      if (['not-found', 'permission-denied', 'forbidden'].includes(error?.code)) return null;
      throw error;
    }
  }
  const snapshot = async agentId => {
    const status = await action(agentId, 'status', {});
    return status?.agent === agentId && status.store === 'ready' && status.scope === 'private'
      && typeof status.snapshot === 'string' && status.snapshot.length ? status : null;
  };

  return {
    async readKnowledge({ agentId, vaultId, recordId }) {
      if (!scopes.has(agentId)) scopes.set(agentId, await snapshot(agentId));
      const before = scopes.get(agentId);
      if (before?.vault !== vaultId) return null;
      const value = await action(agentId, 'record', { id: recordId, includeEvidence: true });
      return value ? { agentId, vaultId, record: value.record, evidence: value.evidence } : null;
    },
    async assertKnowledgeCurrent() {
      for (const [agentId, before] of scopes) {
        if (!before) continue;
        const after = await snapshot(agentId);
        if (after?.vault !== before.vault || after.snapshot !== before.snapshot) {
          throw sourceError('conflict', 'Knowledge changed during Entity history read. Refresh to continue.');
        }
      }
    }
  };
}

export function registerEntityHistoryBridge(api, sourceService, request = createRequestScopedGatewayRequest()) {
  for (const method of [listMethod, readMethod]) {
    const list = method === listMethod;
    api.registerGatewayMethod(method, async frame => {
      const requestId = frame.req?.id ?? null;
      const { client, context, signal, hasCurrentClientAuthority, params, respond } = frame;
      try {
        const captured = captureHistoryReadAuthority({ client, context, signal });
        const assertCurrent = () => {
          captured();
          if (hasCurrentClientAuthority?.() === false) throw denied();
        };
        assertCurrent();
        const input = boundedParams(params, list);
        const runtime = { assertCurrent, ...knowledgeReader(request, assertCurrent) };
        const result = await (list ? sourceService.entityHistoryList(runtime) : sourceService.entityHistoryRead(input, runtime));
        if (Buffer.byteLength(JSON.stringify(result)) > 786_432) {
          throw sourceError('source-recovery', 'The Entity history response exceeds the bounded read size.');
        }
        assertCurrent();
        respond(true, { schemaVersion: 1, status: 'applied', requestId, result });
      } catch (error) {
        respond(false, null, errorResult(error, { requestId }));
      }
    }, { scope: 'operator.read', gatewayMethodDispatchMethods: [actionMethod] });
  }
}
