import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHost, assertNativeEvidence, hostingCases, verifyCases } from '../scripts/early-regressions.mjs';

test('early regressions reject missing, skipped and mismatched evidence', async () => {
  const file = 'test/fictional.test.mjs';
  const required = { [file]: ['selected'] };
  const pass = { type: 'test:pass', data: { name: 'selected', file } };
  await verifyCases(required, [pass]);
  await assert.rejects(verifyCases({}, []), /No required/);
  await assert.rejects(verifyCases(required, []), /Missing/);
  await assert.rejects(verifyCases(required, [pass, pass]), /duplicate/);
  for (const change of [{ name: file }, { name: 'misspelled' }, { file: 'test/other.test.mjs' }, { skip: true }, { skip: '' }, { todo: true }]) {
    await assert.rejects(verifyCases(required, [{ ...pass, data: { ...pass.data, ...change } }]), /Unexpected|skipped/);
  }
  await assert.rejects(verifyCases(required, [{ ...pass, type: 'test:fail' }]), /failed/);

  const pinFile = 'apps/hosting/pin-rehearsal.test.mjs';
  const events = Object.entries(hostingCases).flatMap(([file, names]) =>
    names.map(name => ({ type: 'test:pass', data: { name, file } })));
  const pins = events.filter(event => event.data.file === pinFile);
  assert.equal(pins.length, 5);
  await verifyCases(hostingCases, events);
  for (const selected of pins) {
    const others = events.filter(event => event !== selected);
    await assert.rejects(verifyCases(hostingCases, others), /Missing required tests/);
    for (const change of [{ name: selected.data.name + ' typo' }, { skip: true }]) {
      const changed = { ...selected, data: { ...selected.data, ...change } };
      await assert.rejects(verifyCases(hostingCases, [...others, changed]), /Unexpected|skipped/);
    }
  }

  const pin = { range: '=1.0.0', commit: 'a'.repeat(40) };
  assertHost(pin, { version: '1.0.0', commit: pin.commit });
  assert.throws(() => assertHost(pin, { version: '1.0.0', commit: 'b'.repeat(40) }), /SDK/);
  assert.throws(() => assertHost(pin, { version: '2.0.0', commit: pin.commit }), /SDK/);
  const record = JSON.stringify({ scenario: 'empty-recap-first-write', passed: true, durationMs: 2 });
  const host = JSON.stringify({ scenario: 'attention-plan-preview', version: '1.0.0', commit: pin.commit,
    toolDispatchedThroughChat: true, ownerStateUnchanged: true });
  const last = JSON.stringify({ scenario: 'attention-linked-pool-log', exactNoteAndHeading: true,
    duplicateFreeReplay: true, futureOccurrenceStopped: true });
  const partial = record + '\n' + host;
  const complete = partial + '\n' + last;
  assertNativeEvidence(complete, pin);
  for (const incomplete of [partial, complete + '\n' + last, complete.replace('Stopped":true', 'Stopped":false')]) {
    assert.throws(() => assertNativeEvidence(incomplete, pin), /incomplete full Gateway proof/);
  }
  assert.throws(() => assertNativeEvidence(record, pin), /identity/);
  assert.throws(() => assertNativeEvidence(record + '\n' + host.replace('1.0.0', '2.0.0'), pin), /SDK/);
  for (const invalid of ['', '{}', record.replace('true', 'false'), record + '\n' + record]) {
    assert.throws(() => assertNativeEvidence(invalid, pin), /empty-recap-first-write/);
  }
});
