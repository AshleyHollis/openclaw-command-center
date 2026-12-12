import { errorResult, sourceError } from '../sources/errors.mjs';
import { createRequestScopedGatewayRequest } from './gateway-method-dispatch.mjs';
import { assertWorkspaceAccess, captureOperatorReadAuthority } from './read-authority.mjs';

const listMethod = 'command-center.v1.entity-history.list';
const readMethod = 'command-center.v1.entity-history.read';
const actionMethod = 'plugins.sessionAction';
const denied = () => sourceError('unauthenticated', 'The Entity history request is no longer current.');

function boundedParams(params, list) {
  const allowed = list ? ['schemaVersion'] : ['schemaVersion', 'entity', 'limit', 'cursor', 'originalId', 'workId', 'filter'];
  if (!params || params.schemaVersion !== 1 || Array.isArray(params)
    || Object.keys(params).some(key => !allowed.includes(key))) {
    throw sourceError('invalid-request', 'Invalid Entity history request.');
  }
  const { schemaVersion: _version, ...input } = params;
  return input;
}

function knowledgeReader(request, assertCurrent) {
  let scope;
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
      scope ??= { agentId, status: await snapshot(agentId) };
      if (scope.agentId !== agentId || scope.status?.vault !== vaultId) return null;
      const value = await action(agentId, 'record', { id: recordId, includeEvidence: true });
      return value ? { agentId, vaultId, record: value.record, evidence: value.evidence } : null;
    },
    async readRetainedEvidence({ agentId, vaultId, recordId, path, sha256, startLine, endLine }) {
      if (scope?.agentId !== agentId || scope.status?.vault !== vaultId) return null;
      return action(agentId, 'evidence_read', { id: recordId, path, sha256, startLine, endLine });
    },
    async assertKnowledgeCurrent() {
      if (!scope?.status) return;
      const after = await snapshot(scope.agentId);
      if (after?.vault !== scope.status.vault || after.snapshot !== scope.status.snapshot) {
        throw sourceError('conflict', 'Knowledge changed during Entity history read. Refresh to continue.');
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
      let published = false;
      try {
        await assertWorkspaceAccess();
        const captured = captureOperatorReadAuthority({ client, context, signal });
        const assertCurrent = () => {
          captured();
          if (hasCurrentClientAuthority?.() === false) throw denied();
        };
        assertCurrent();
        const input = boundedParams(params, list);
        const publish = result => {
          if (Buffer.byteLength(JSON.stringify(result)) > 786_432) {
            throw sourceError('source-recovery', 'The Entity history response exceeds the bounded read size.');
          }
          assertCurrent();
          published = true;
          respond(true, { schemaVersion: 1, status: 'applied', requestId, result });
        };
        const runtime = { assertCurrent, publish, ...knowledgeReader(request, assertCurrent) };
        await (list ? sourceService.entityHistoryList(runtime) : sourceService.entityHistoryRead(input, runtime));
        if (!published) throw sourceError('capability-unavailable', 'Entity history did not publish a result.');
      } catch (error) {
        if (!published) respond(false, null, errorResult(error, { requestId }));
      }
    }, { scope: 'operator.read', gatewayMethodDispatchMethods: [actionMethod] });
  }
}
