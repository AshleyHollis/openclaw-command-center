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
      api.registerGatewayMethod(plugin + '.' + action, async ({ params, respond, hasCurrentClientAuthority, signal }) => {
        const { operationId, parent, intent, interruption } = params;
        const input = { parent, intent };
        if (action === 'reserve') input.callId = randomUUID();
        const assertCurrent = () => {
          const current = JSON.parse(readFileSync(approvalsPath, 'utf8'));
          if (hasCurrentClientAuthority?.() !== true || signal?.aborted || current.parent !== parent || current.revoked) {
            throw new Error('Fictional requester authority is no longer current');
          }
        };
        try {
          assertCurrent();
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
          assertCurrent();
          const providerReceipt = randomUUID();
          await appendFile(dispatchLog, JSON.stringify({ operationId, callId: result.callId, providerReceipt }) + '\n', { flush: true });
          if (interruption === 'after-provider') await new Promise(() => {});
          respond(true, await apply('complete', { ...input, providerReceipt }));
        } catch (error) {
          respond(false, undefined, { code: 'UNAVAILABLE', message: String(error.message) });
        }
      }, { scope: action === 'status' ? 'operator.read' : 'operator.write' });
    }
  }
};
