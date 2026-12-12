import assert from 'node:assert/strict';
import test from 'node:test';
import { attentionDiscoveryToolFactory } from '../src/attention/discovery-tool.mjs';

const identity = { profileId: 'signed-fixture', sessionKey: 'agent:main:fixture', sessionId: 'fixture-incarnation' };
const context = readCurrentConversationIdentity => ({ runtimeContext: { readCurrentConversationIdentity } });

test('discovery requires the host grant and takes no model-authored scope', async () => {
  const requests = [];
  const create = attentionDiscoveryToolFactory({
    discover(input, runtime) {
      runtime.assertCurrent();
      requests.push({ input, topicSession: runtime.sessionId });
      return { cards: [] };
    }
  });
  assert.equal(create({ requesterProfile: { id: identity.profileId }, ...identity }), null);
  const tool = create(context(() => identity));
  for (const forged of [{ topicId: 'other' }, { profileId: 'other' }, { sessionId: 'other' }, { filters: { topicId: 'other' } }]) {
    await assert.rejects(tool.execute('call', { kind: 'cards', ...forged }), { code: 'invalid-request' });
  }
  assert.deepEqual(requests, []);
  const result = await tool.execute('call', { kind: 'cards', offset: 20, filters: { state: 'confirmed' } });
  assert.deepEqual(result.details, { cards: [] });
  assert.deepEqual(requests, [{ input: { kind: 'cards', offset: 20, limit: 20, filters: { state: 'confirmed' } }, topicSession: identity.sessionId }]);
});

test('discovery discards loaded content if the profile or Session changes', async () => {
  for (const changed of [{ profileId: 'other' }, { sessionId: 'other' }]) {
    let current = identity;
    const create = attentionDiscoveryToolFactory({
      async discover() {
        current = { ...identity, ...changed };
        return { notes: [{ name: 'private fixture' }] };
      }
    });
    await assert.rejects(create(context(() => current)).execute('call', { kind: 'notes' }),
      { code: 'unauthenticated' });
  }
});
