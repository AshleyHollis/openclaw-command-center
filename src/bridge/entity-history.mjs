import { createHash } from 'node:crypto';
import { errorResult, sourceError } from '../sources/errors.mjs';
import { createRequestScopedGatewayRequest } from './gateway-method-dispatch.mjs';
import { captureOperatorReadAuthority } from './read-authority.mjs';

const listMethod = 'command-center.v1.entity-history.list';
const readMethod = 'command-center.v1.entity-history.read';
const emailMethod = 'command-center.v1.entity-history.email.read';
const messengerMethod = 'command-center.v1.entity-history.messenger.read';
const smsMethod = 'command-center.v1.entity-history.sms.read';
const listSmsMethod = 'command-center.v1.entity-history.sms.list';
const filedDocumentMethod = 'command-center.v1.entity-history.document.read';
const reviewFiledDocumentMethod = 'command-center.v1.entity-history.document.review';
const reviewEmailMethod = 'command-center.v1.entity-history.email.review';
const lookupMethod = 'command-center.v1.entity-identity.lookup';
const reviewContactMethod = 'command-center.v1.entity-identity.contact.review';
const previewReviewMethod = 'command-center.v1.entity-identity.review.preview';
const readReviewMethod = 'command-center.v1.entity-identity.review.read';
const reconcileReviewMethod = 'command-center.v1.entity-identity.review.reconcile';
const readAllocationMethod = 'command-center.v1.entity-identity.allocation.read';
const reconcileAllocationMethod = 'command-center.v1.entity-identity.allocation.reconcile';
const reviewInboxMethod = 'command-center.v1.entity-identity.review.inbox';
export const ENTITY_IDENTITY_CONFIRM_METHOD = 'command-center.v1.entity-identity.confirm';
const actionMethod = 'plugins.sessionAction';
const workboardMethod = 'workboard.cards.list';
const denied = () => sourceError('unauthenticated', 'The Entity history request is no longer current.');
const entityOperatorId = client => client.authenticatedUserProfile !== undefined
  ? client.authenticatedUserProfile.profileId : client.authenticatedOperatorId ?? client.authenticatedUserId;

export function validateEntityHistoryReadParams(params, method) {
  const allowed = method === listMethod ? ['schemaVersion', 'query', 'searchCursor']
    : method === lookupMethod ? ['schemaVersion', 'query']
    : method === reviewContactMethod ? ['schemaVersion', 'entityId', 'evidence']
    : method === previewReviewMethod ? ['schemaVersion', 'action', 'survivor', 'absorbed', 'mergeId', 'mergeRevision', 'candidate', 'workId', 'workRevision', 'email']
    : method === readReviewMethod ? ['schemaVersion', 'requestId']
    : method === reconcileReviewMethod || method === reconcileAllocationMethod ? ['schemaVersion', 'originalIntent']
    : method === readAllocationMethod ? ['schemaVersion', 'allocationId']
    : method === reviewInboxMethod ? ['schemaVersion', 'requestId', 'kind']
    : method === messengerMethod ? ['schemaVersion', 'entityId', 'historyId', 'messageId', 'associationRevision']
    : method === smsMethod ? ['schemaVersion', 'entityId', 'sourceId', 'messageId', 'associationRevision']
    : method === listSmsMethod ? ['schemaVersion', 'offset', 'snapshotRevision', 'entityId']
    : method === filedDocumentMethod ? ['schemaVersion', 'entityId', 'referenceId', 'associationRevision']
    : method === reviewFiledDocumentMethod ? ['schemaVersion', 'topicId', 'referenceId', 'path', 'observedRevision']
    : method === reviewEmailMethod ? ['schemaVersion', 'topicId', 'referenceId', 'path', 'observedRevision',
      'includeOriginal', 'attachmentId', 'byteOffset']
    : method === emailMethod ? ['schemaVersion', 'entityId', 'sourceExternalId', 'sourceVersion', 'includeOriginal',
      'quoteId', 'quoteRevision', 'quoteContext', 'companyRevision', 'attachmentId', 'byteOffset', 'includeAttachments']
      : ['schemaVersion', 'entity', 'entityId', 'limit', 'cursor', 'originalId', 'workId', 'filter'];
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
  async function scopedStatus(agentId) {
    if (!scopes.has(agentId)) scopes.set(agentId, await snapshot(agentId));
    return scopes.get(agentId);
  }

  return {
    async findKnowledge(query, { ranked = false, cursor } = {}) {
      const agentId = 'main';
      const limit = 12;
      const maxOffset = 500;
      if (cursor !== undefined && (!ranked || !cursor || Array.isArray(cursor)
        || Object.keys(cursor).some(key => !['offset', 'snapshot'].includes(key))
        || !Number.isSafeInteger(cursor.offset) || cursor.offset < 1 || cursor.offset > maxOffset
        || typeof cursor.snapshot !== 'string' || !/^[a-f0-9]{64}$/u.test(cursor.snapshot))) {
        throw sourceError('invalid-request', 'Invalid Entity search continuation.');
      }
      const status = await scopedStatus(agentId);
      if (!status?.vault) return null;
      const offset = cursor?.offset ?? 0;
      const result = await action(agentId, ranked ? 'grep' : 'lookup', ranked ? { query, kind: 'page', limit, offset } : { query });
      if (!Array.isArray(result?.hits) || (ranked && (result.total === null || result.index && result.index.state !== 'ready'))) return null;
      const recordIds = [...new Set(result.hits.slice(0, limit)
        .map(hit => (hit?.record ?? hit)?.id).filter(id => typeof id === 'string' && id.length > 0 && id.length <= 300))];
      const snapshot = ranked ? createHash('sha256')
        .update(JSON.stringify([agentId, status.vault, status.snapshot, query, result.index?.snapshot])).digest('hex') : undefined;
      if (cursor && cursor.snapshot !== snapshot) throw sourceError('conflict', 'Knowledge changed. Search again to refresh the results.');
      const next = ranked && Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset && result.nextOffset <= maxOffset
        ? { offset: result.nextOffset, snapshot } : undefined;
      return { agentId, vaultId: status.vault, recordIds, ...(next ? { next } : {}) };
    },
    async readKnowledge({ agentId, vaultId, recordId }) {
      if ((await scopedStatus(agentId))?.vault !== vaultId) return null;
      const value = await action(agentId, 'record', { id: recordId, includeEvidence: true });
      return value ? { agentId, vaultId, record: value.record, evidence: value.evidence } : null;
    },
    async readRetainedEvidence({ agentId, vaultId, recordId, path, sha256, startLine, endLine }) {
      if (scopes.get(agentId)?.vault !== vaultId) return null;
      return action(agentId, 'evidence_read', { id: recordId, path, sha256, startLine, endLine });
    },
    async assertKnowledgeCurrent() {
      for (const [agentId, status] of scopes) {
        if (!status) continue;
        const after = await snapshot(agentId);
        if (after?.vault !== status.vault || after.snapshot !== status.snapshot) {
          throw sourceError('conflict', 'Knowledge changed during Entity history read. Refresh to continue.');
        }
      }
    }
  };
}

export function registerEntityHistoryBridge(api, sourceService, request = createRequestScopedGatewayRequest()) {
  const readers = new Map([
    [listMethod, (input, runtime) => sourceService.entityHistoryList(runtime, input)],
    [readMethod, (input, runtime) => sourceService.entityHistoryRead(input, runtime)],
    [lookupMethod, (input, runtime) => sourceService.entityIdentityLookup(input, runtime)],
    [reviewContactMethod, (input, runtime) => sourceService.entityContactAssignmentReview(input, runtime)],
    [previewReviewMethod, (input, runtime) => sourceService.entityReviewPreview(input, runtime)],
    [readReviewMethod, (input, runtime) => sourceService.entityReviewRead(input, runtime)],
    [reconcileReviewMethod, (input, runtime) => sourceService.entityReviewReconcile(input, runtime)],
    [readAllocationMethod, (input, runtime) => sourceService.entityAllocationRead(input, runtime)],
    [reconcileAllocationMethod, (input, runtime) => sourceService.entityAllocationReconcile(input, runtime)],
    [reviewInboxMethod, (input, runtime) => sourceService.entityReviewInbox(input, runtime)],
    [reviewEmailMethod, (input, runtime) => sourceService.entityHistoryReviewEmail(input, runtime)],
    [emailMethod, (input, runtime) => sourceService.entityHistoryReadEmail(input, runtime)],
    [messengerMethod, (input, runtime) => sourceService.entityHistoryReadMessenger(input, runtime)],
    [smsMethod, (input, runtime) => sourceService.entityHistorySms(input, runtime, false)],
    [listSmsMethod, (input, runtime) => sourceService.entityHistorySms(input, runtime, true)],
    [filedDocumentMethod, (input, runtime) => sourceService.entityHistoryFiledDocument(input, runtime, false)],
    [reviewFiledDocumentMethod, (input, runtime) => sourceService.entityHistoryFiledDocument(input, runtime, true)]
  ]);
  for (const [method, read] of readers) {
    api.registerGatewayMethod(method, async frame => {
      const requestId = frame.req?.id ?? null;
      const { client, context, signal, hasCurrentClientAuthority, params, respond } = frame;
      let published = false;
      try {
        const captured = captureOperatorReadAuthority({ client, context, signal });
        const assertCurrent = () => {
          captured();
          if (hasCurrentClientAuthority?.() === false) throw denied();
        };
        assertCurrent();
        const input = validateEntityHistoryReadParams(params, method);
        const publish = result => {
          if (Buffer.byteLength(JSON.stringify(result)) > 786_432) {
            throw sourceError('source-recovery', 'The Entity history response exceeds the bounded read size.');
          }
          assertCurrent();
          published = true;
          respond(true, { schemaVersion: 1, status: 'applied', requestId, result });
        };
        const runtime = { assertCurrent,
          ...([listMethod, readMethod].includes(method) ? { publish } : {}), signal, principalId: entityOperatorId(client), ...knowledgeReader(request, assertCurrent),
          ...(method === readMethod ? { async requestWorkboard(params) {
            assertCurrent();
            const result = await request(workboardMethod, params);
            assertCurrent();
            return result;
          } } : {}) };
        const result = await read(input, runtime);
        if (!published) publish(result);
      } catch (error) {
        if (!published) respond(false, null, errorResult(error, { requestId }));
      }
    }, { scope: 'operator.read', gatewayMethodDispatchMethods: method === readMethod ? [actionMethod, workboardMethod] : [actionMethod] });
  }
}

export function registerEntityIdentityBridge(api, sourceService, { mutationsAllowed, request = createRequestScopedGatewayRequest() }) {
  api.registerGatewayMethod(ENTITY_IDENTITY_CONFIRM_METHOD, async frame => {
    const requestId = frame.req?.id ?? null;
    const { client, context, signal, params, respond, sessionMutationCommitGuard, hasCurrentClientAuthority } = frame;
    try {
      if (!mutationsAllowed) throw sourceError('capability-unavailable', 'Entity identity writes are unavailable.');
      const captured = captureOperatorReadAuthority({ client, context, signal });
      const assertCurrent = () => {
        captured();
        sessionMutationCommitGuard?.();
        if (hasCurrentClientAuthority?.() !== true
          || !client.connect.scopes.some(scope => ['operator.write', 'operator.admin'].includes(scope))) throw denied();
      };
      const principalId = entityOperatorId(client);
      assertCurrent();
      const result = await sourceService.entityIdentityConfirm(params, { principalId, assertCurrent, signal, ...knowledgeReader(request, assertCurrent) });
      assertCurrent();
      respond(true, { schemaVersion: 1, status: 'applied', requestId, result });
    } catch (error) {
      respond(false, null, errorResult(error, { requestId }));
    }
  }, { scope: 'operator.write', gatewayMethodDispatchMethods: [actionMethod] });
}
