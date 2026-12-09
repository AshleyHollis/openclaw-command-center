import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFinanceKnowledgeSource } from '../src/dashboard/finance-knowledge-source.mjs';

const amountLine = (index) => `example-${index},2026-09-03,fictional-account,-12.34,Café Example,expense\n`;
const exportBytes = Buffer.from('transaction_id,date,account,amount,description,kind\n' + Array.from({ length: 1800 }, (_, index) => amountLine(index)).join(''));
const locator = { id: 'fictional-record', path: 'fictional-export.csv', sha256: createHash('sha256').update(exportBytes).digest('hex') };
const utf8Boundary = exportBytes.indexOf(Buffer.from('é')) + 1;

function attachment(call) {
  assert.deepEqual({ id: call.id, path: call.path, sha256: call.sha256 }, locator);
  const end = Math.min(exportBytes.length, call.offset === 0 ? utf8Boundary : call.offset + 49_152);
  return { sha256: locator.sha256, size: exportBytes.length, offset: call.offset, data: exportBytes.subarray(call.offset, end).toString('base64'), nextOffset: end === exportBytes.length ? null : end };
}

test('reads the exact Knowledge original across chunk and UTF-8 boundaries', async () => {
  const offsets = [];
  const records = await readFinanceKnowledgeSource({ locator, readAttachment: async call => { offsets.push(call.offset); return attachment(call); } });
  assert.ok(offsets.length > 3);
  assert.equal(records.length, 1800);
  assert.equal(records[0].description, 'Café Example');
  assert.equal(records.at(-1).amountCents, -1234);
  assert.deepEqual(records.at(-1).sourceReference, { export: locator, record: 1800 });
});

test('rejects a changed original, a truncated chunk and access revoked mid-read', async () => {
  await assert.rejects(readFinanceKnowledgeSource({ locator, readAttachment: async call => ({ ...attachment(call), sha256: '0'.repeat(64) }) }), /could not be verified/);
  await assert.rejects(readFinanceKnowledgeSource({ locator, readAttachment: async call => ({ ...attachment(call), nextOffset: null }) }), /incomplete bytes/);
  await assert.rejects(readFinanceKnowledgeSource({ locator, readAttachment: async call => {
    const chunk = attachment(call);
    if (call.offset > 0) return chunk;
    const data = Buffer.from(chunk.data, 'base64');
    data[0] = 0x78;
    return { ...chunk, data: data.toString('base64') };
  } }), /attachment changed/);
  const controller = new AbortController();
  let requests = 0;
  await assert.rejects(readFinanceKnowledgeSource({ locator, signal: controller.signal, readAttachment: async call => {
    if (++requests === 2) controller.abort();
    return attachment(call);
  } }), { name: 'AbortError' });
  assert.equal(requests, 2);
});
