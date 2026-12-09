import assert from 'node:assert/strict';
import test from 'node:test';
import { projectAuthorizedEntityClaims } from '../src/sources/entity-claim-projection.mjs';

function claim(id, overrides = {}) {
  return { id, date: '2026-12-01', recordId: id, recordHash: 'a'.repeat(64),
    claim: { kind: 'assertion', lineageId: id, field: 'phone', slot: 'office', purpose: null,
      from: '2026-01-01', until: null, value: '555-0100', ...overrides } };
}
const value = (projection, id) => projection.current.find(item => item.lineageId === id);
const scope = { purpose: 'contracting', asOf: '2026-12-02' };

test('projection preserves corrections, scoped preference, conflicts, effectiveness, and lineage', () => {
  const office = claim('office');
  const copy = { ...office, id: 'office-copy', recordId: 'office-copy', claim: { ...office.claim, derivedFromBindingId: office.id } };
  const personal = claim('personal', { slot: 'personal', value: '555-0101' });
  const corrected = claim('correction', { kind: 'correction', targetLineageId: 'office', value: '555-0102', purpose: 'contracting' });
  const preferred = claim('preferred', { kind: 'preference', targetLineageId: 'correction', purpose: 'contracting', value: undefined });
  const conflicting = claim('conflicting', { value: '555-0103' });
  const former = claim('former', { field: 'employment', slot: 'previous', value: 'Fictional company A', until: '2026-02-01' });
  const current = claim('current', { field: 'employment', slot: 'employee', value: 'Fictional company B' });
  const simultaneous = claim('simultaneous', { field: 'employment', slot: 'advisor', value: 'Fictional company C' });
  const oldInvoice = claim('old-invoice', { field: 'address', slot: 'billing', from: '2024-01-01', until: '2024-12-01', value: 'Fictional old address' });
  const unknown = claim('unknown', { field: 'address', slot: 'billing', from: null, value: 'Fictional undated address' });
  const data = [preferred, former, oldInvoice, unknown, current, corrected, simultaneous, personal, conflicting, copy, office];
  const projection = projectAuthorizedEntityClaims(data, scope);
  assert.equal(value(projection, 'correction').value, '555-0102');
  assert.equal(value(projection, 'office'), undefined);
  assert.equal(value(projection, 'correction').preferred, true);
  assert.equal(value(projection, 'correction').conflicting, true);
  assert.equal(value(projection, 'personal').conflicting, false);
  assert.equal(value(projection, 'conflicting').conflicting, true);
  assert.equal(value(projection, 'old-invoice'), undefined);
  assert.equal(value(projection, 'unknown'), undefined);
  assert.deepEqual(projection.uncertainty, [{ lineageId: 'unknown', reason: 'unknown-effective-date' }]);
  assert.equal(value(projection, 'former'), undefined);
  assert(value(projection, 'current'));
  assert(value(projection, 'simultaneous'));
  assert.deepEqual(projection.history.filter(item => item.lineageId === 'office').map(item => item.bindingId), ['office-copy', 'office']);
  assert.equal(projection.history.find(item => item.lineageId === 'correction').targetLineageId, 'office');
  assert.equal(value(projectAuthorizedEntityClaims(data.toReversed(), scope), 'correction').value, '555-0102');

  const otherPurpose = projectAuthorizedEntityClaims(data, { ...scope, purpose: 'personal' });
  assert.equal(value(otherPurpose, 'office').value, '555-0100');
  assert.equal(value(otherPurpose, 'office').bindingId, office.id);
  assert.equal(projectAuthorizedEntityClaims([copy], scope).current.length, 0);
  assert.equal(projectAuthorizedEntityClaims([copy], scope).history[0].derivedFromBindingId, undefined);
  assert.equal(otherPurpose.current.filter(item => item.lineageId === 'office').length, 1);
  assert(!otherPurpose.history.some(item => item.lineageId === 'preferred' || item.lineageId === 'correction'));
  assert.throws(() => projectAuthorizedEntityClaims([office, { ...copy, claim: { ...copy.claim, value: '555-9999' } }], scope),
    { code: 'capability-unavailable' });
});
