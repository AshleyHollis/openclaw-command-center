import assert from 'node:assert/strict';
import test from 'node:test';
import { compareCurrentResearchQuotes, parseResearchOptions, researchQuoteStatus, verifyEquipmentEvidence } from '../src/native-ui/research-options.mjs';
import { createTopicPurchasePreview, verifyTopicPurchasePreview } from '../src/native-ui/topic-purchase-preview.mjs';

const scope = { agent: 'fictional-agent', vault: 'fictional-vault' };
const locator = { id: 'fictional-research', path: 'fictional-research.json', sha256: 'a'.repeat(64) };
const preview = { title: 'Example equipment', cents: 80000, locator, scope };

test('keeps quote revisions, expiry and distinct equipment events tied to evidence', () => {
  const option = { id: 'example', name: 'Example equipment', compatibility: 'uncertain', finding: 'Dimensions need checking.',
    quote: { version: 'Q-4', cents: 80000, checkedOn: '2026-10-18', expiresOn: '2026-10-20', deliveryOn: '2026-11-01' } };
  const input = { schemaVersion: 1, options: [option], equipment: [{ name: 'Existing example',
    purchased: { date: '2025-04-12', evidence: 'fictional-purchase' }, installed: { date: '2025-04-19', evidence: 'fictional-install' },
    manual: 'fictional-manual', warranty: 'fictional-warranty' }] };
  const result = parseResearchOptions(JSON.stringify(input));
  assert.equal(result.options[0].compatibility, 'uncertain');
  assert.equal(researchQuoteStatus(result.options[0].quote, '2026-10-20'), 'Current quote');
  assert.equal(researchQuoteStatus(result.options[0].quote, '2026-10-21'), 'Expired quote');
  assert.deepEqual(result.equipment[0].history.map(event => [event.type, event.date, event.evidence]), [
    ['purchased', '2025-04-12', 'fictional-purchase'], ['installed', '2025-04-19', 'fictional-install']
  ]);
  assert.throws(() => parseResearchOptions(JSON.stringify({ ...input, options: [option, option] })), /unique ID/);
});

test('orders verified quotes current on the review date without changing the shortlist', () => {
  const option = (id, cents, changes = {}, compatibility = 'verified') => ({
    id, compatibility, quote: { cents, checkedOn: '2026-10-18', expiresOn: '2026-10-20', ...changes }
  });
  const options = [
    option('higher', 20000), option('lower', 10000), option('tied', 10000),
    option('expired', 5000, { expiresOn: '2026-10-19' }),
    option('future', 5000, { checkedOn: '2026-10-21', expiresOn: '2026-10-21' }),
    option('unknown-expiry', 1000, { expiresOn: null }), option('wrong-fit', 1000, {}, 'incompatible'),
    option('uncertain', 1000, {}, 'uncertain'), { id: 'no-quote', compatibility: 'verified', quote: null }
  ];
  assert.deepEqual(compareCurrentResearchQuotes(options, '2026-10-20').map(({ id }) => id), ['lower', 'tied', 'higher']);
  assert.equal(options[0].id, 'higher');
});

test('carries a preview once for the same Topic and clears it when read access is lost', () => {
  let notify;
  const routes = [];
  const host = { connection: { connected: true, canRead: true }, subscribe(callback) { notify = callback; return () => {}; },
    navigation: { openPage: route => routes.push(route) } };
  const transfer = createTopicPurchasePreview(host);
  transfer.open('example-topic', preview);
  assert.deepEqual(routes[0], { id: 'finances', params: { topicId: 'example-topic' } });
  assert.equal(transfer.take('other-topic'), undefined);
  transfer.open('example-topic', preview);
  assert.equal(transfer.take('example-topic'), preview);
  assert.equal(transfer.take('example-topic'), undefined);
  transfer.openResearch('example-topic', preview);
  assert.deepEqual(routes.at(-1), { id: 'research', params: { topicId: 'example-topic' } });
  assert.equal(transfer.takeResearch('example-topic'), preview);
  assert.equal(transfer.takeResearch('example-topic'), undefined);
  transfer.openResearch('example-topic', preview);
  assert.equal(transfer.take('example-topic'), undefined);
  assert.equal(transfer.takeResearch('example-topic'), undefined);
  transfer.openResearch('example-topic', preview);
  assert.equal(transfer.takeResearch('other-topic'), undefined);
  transfer.open('example-topic', preview);
  host.connection.canRead = false;
  notify();
  host.connection.canRead = true;
  assert.equal(transfer.take('example-topic'), undefined);
  transfer.dispose();
});

test('checks pinned equipment evidence against both the current digest and Knowledge scope', async () => {
  let current = scope;
  let candidate = locator;
  const reader = {
    scope: () => current,
    attachments(id) {
      assert.equal(id, locator.id);
      return [candidate];
    }
  };
  assert.equal(await verifyEquipmentEvidence(reader, scope, locator), locator.id);
  candidate = { ...locator, sha256: 'b'.repeat(64) };
  await assert.rejects(verifyEquipmentEvidence(reader, scope, locator), /evidence version is unavailable/);
  current = { ...scope, vault: 'fictional-replacement' };
  await assert.rejects(verifyEquipmentEvidence(reader, scope, locator), /store changed/);
});

test('rechecks an exact Knowledge attachment and refuses a replaced digest or scope', async () => {
  const host = { connection: { connected: true, canRead: true }, async request(method, { actionId }) {
    assert.equal(method, 'plugins.sessionAction');
    if (actionId === 'status') return { ok: true, result: { ...scope, store: 'ready' } };
    return { ok: true, result: { record: { id: locator.id }, sourceFiles: [{ evidence: {
      path: locator.path, filename: locator.path, sha256: locator.sha256, verified: true
    } }] } };
  } };
  const signal = new AbortController().signal;
  assert.equal(await verifyTopicPurchasePreview(host, signal, preview), preview);
  await assert.rejects(verifyTopicPurchasePreview(host, signal, { ...preview, locator: { ...locator, sha256: 'b'.repeat(64) } }), /source changed/);
  await assert.rejects(verifyTopicPurchasePreview(host, signal, { ...preview, scope: { ...scope, agent: 'fictional-other' } }), /different Knowledge store/);
});
