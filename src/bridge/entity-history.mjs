import { errorResult, sourceError } from '../sources/errors.mjs';
import { createRequestScopedGatewayRequest } from './gateway-method-dispatch.mjs';
import { captureHistoryReadAuthority } from './read-authority.mjs';

const listMethod = 'command-center.v1.entity-history.list';
const readMethod = 'command-center.v1.entity-history.read';
const actionMethod = 'plugins.sessionAction';
const denied = () => sourceError('unauthenticated', 'The Entity history request is no longer current.');

function boundedParams(params, list) {
  const allowed = list ? ['schemaVersion'] : ['schemaVersion', 'entity', 'limit', 'cursor', 'originalId'];
  if (!params || params.schemaVersion !== 1 || Array.isArray(params)
    || Object.keys(params).some(key => !allowed.includes(key))) {
    throw sourceError('invalid-request', 'Invalid Entity history request.');
  }
  const { schemaVersion: _version, ...input } = params;
  return input;
}

function knowledgeReader(request, assertCurrent) {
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
  return async ({ agentId, vaultId, recordId }) => {
    const before = await action(agentId, 'status', {});
    if (before?.vault !== vaultId) return null;
    const value = await action(agentId, 'record', { id: recordId, includeEvidence: true });
    const after = await action(agentId, 'status', {});
    return value && after?.vault === vaultId ? { agentId, vaultId, record: value.record, evidence: value.evidence } : null;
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
        const runtime = { assertCurrent, readKnowledge: knowledgeReader(request, assertCurrent) };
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
