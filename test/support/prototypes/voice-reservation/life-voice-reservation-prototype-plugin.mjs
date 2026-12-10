// Throwaway prototype. The provider is a flushed fictional journal, with no
// telephony code, provider configuration, browser, or external connection.
import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { nextReservation } from './logic.mjs';

const fixtureDir = path.dirname(process.env.OPENCLAW_CONFIG_PATH);
const approvalsPath = path.join(fixtureDir, 'fictional-approval.json');
const dispatchLog = path.join(fixtureDir, 'fictional-provider.jsonl');
const plugin = 'fictional-voice-reservation-prototype';

export default {
  id: plugin,
  name: 'Fictional Voice Reservation Prototype',
  register(api) {
    for (const action of ['reserve', 'dispatch', 'status']) {
      api.registerGatewayMethod(plugin + '.' + action, async ({ params, respond, client, context, hasCurrentClientAuthority, signal }) => {
        const { operationId, parent, parentSessionId, parentLifecycleRevision, intent, interruption } = params;
        const currentOperator = () => client?.authenticatedUserProfile?.profileId ??
          client?.authenticatedOperatorId ?? client?.authenticatedUserId;
        const operatorId = currentOperator();
        const connectionId = client?.connId;
        const connectionIsCurrent = () => Boolean(connectionId && context.getClientConnIds(current => current === client).has(connectionId));
        const input = { parent, parentSessionId, parentLifecycleRevision, operatorId, intent };
        if (action === 'reserve') input.callId = randomUUID();
        const assertCurrent = () => {
          const current = JSON.parse(readFileSync(approvalsPath, 'utf8'));
          if (hasCurrentClientAuthority?.() !== true || signal?.aborted || !connectionIsCurrent() ||
              typeof operatorId !== 'string' || currentOperator() !== operatorId ||
              current.parent !== parent || current.parentSessionId !== parentSessionId ||
              current.parentLifecycleRevision !== parentLifecycleRevision || current.revoked) {
            throw new Error('Fictional requester authority is no longer current');
          }
        };
        const assertNativeParent = async () => {
          assertCurrent();
          const exact = await api.runtime.agent.session.getSessionEntryAsync({
            agentId: 'main', sessionKey: parent, readConsistency: 'latest'
          });
          assertCurrent();
          if (!exact || exact.sessionId !== parentSessionId ||
              (exact.lifecycleRevision ?? null) !== parentLifecycleRevision || typeof exact.archivedAt === 'number') {
            throw new Error('The native requester Conversation changed');
          }
        };
        try {
          // Fixture-only readiness probe. It does not read reservation state.
          if (action === 'status' && operationId === 'readiness') {
            if (parent && parentSessionId) await assertNativeParent();
            respond(true, { status: 'ready' });
            return;
          }
          assertCurrent();
          await assertNativeParent();
          const useDefaultOverflow = process.env.FICTIONAL_DEFAULT_OVERFLOW === '1';
          const store = api.runtime.state.openKeyedStoreV2({ namespace: 'fictional-reservations', maxEntries: 20,
            ...(useDefaultOverflow ? {} : { overflowPolicy: 'reject-new' }) });
          const apply = async (kind, data) => {
            assertCurrent();
            const observed = await store.observe(operationId);
            assertCurrent();
            const decision = nextReservation(observed.value, kind, data);
            if (!decision.next) return decision;
            const result = await store.compareAndApply(operationId, observed.comparison,
              { operation: 'update', action: 'set', value: decision.next });
            assertCurrent();
            if (result.status === 'conflict') {
              return nextReservation(result.current.value, kind === 'dispatch' ? 'dispatch' : 'status', data);
            }
            if (result.status !== 'applied') return { status: 'uncertain' };
            return { status: decision.status, callId: decision.next.callId };
          };
          const result = await apply(action, input);
          if (action !== 'dispatch' || result.status !== 'claimed' || result.next) {
            respond(true, { status: result.next ? 'conflict' : result.status, callId: result.callId });
            return;
          }
          if (interruption === 'before-provider') await new Promise(() => {});
          if (interruption === 'revoke-before-provider') {
            while (!(await readFile(approvalsPath, 'utf8')).includes('"revoked":true')) await wait(15);
          }
          if (interruption === 'disconnect-before-provider') {
            while (connectionIsCurrent()) await wait(15);
          }
          if (interruption === 'rebind-before-provider') {
            while (!(await readFile(approvalsPath, 'utf8')).includes('"resume":true')) await wait(15);
          }
          await assertNativeParent();
          const providerReceipt = randomUUID();
          await appendFile(dispatchLog, JSON.stringify({ operationId, callId: result.callId, providerReceipt }) + '\n', { flush: true });
          if (interruption === 'after-provider') await new Promise(() => {});
          respond(true, await apply('complete', { ...input, providerReceipt }));
        } catch (error) {
          if (interruption === 'disconnect-before-provider' &&
              error.message === 'Fictional requester authority is no longer current') {
            await appendFile(path.join(fixtureDir, 'fictional-disconnected'), operationId + '\n');
          }
          respond(false, undefined, { code: 'UNAVAILABLE', message: String(error.message) });
        }
      }, { scope: action === 'status' ? 'operator.read' : 'operator.write' });
    }
  }
};
