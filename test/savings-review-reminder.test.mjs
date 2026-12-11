import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { savingsReviewReminder } from '../src/open-loops/savings-review-reminder.mjs';
import { createReminderAdapter } from '../src/sources/reminders.mjs';

test('stages one disabled native Reminder, recovers its exact enablement, and pauses by current version', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'fictional-savings-reminder-'));
  const open = () => openCommandCenterMetadataService({ stateDir, capabilities: { scheduler: true } });
  let metadata = open();
  const topicId = 'fictional-savings-reminder-topic';
  let job;
  let adds = 0;
  let updates = 0;
  let interrupted = false;
  let authorized = true;
  const gateway = { async request(method, params) {
    if (method === 'cron.add') {
      adds += 1;
      assert.equal(params.enabled, false);
      assert.equal(job, undefined);
      assert.equal(params.id, undefined);
      assert.match(params.declarationKey, /^command-center:reminder_schedule:/);
      job = { ...params, id: 'fictional-native-generated-id', configRevision: 'native-v1' };
      authorized = false;
      return structuredClone(job);
    }
    if (method === 'cron.get') {
      if (interrupted) { interrupted = false; throw new Error('Stopped before reconciliation'); }
      return job?.id === params.id ? structuredClone(job) : null;
    }
    if (method === 'cron.list') return { jobs: job ? [structuredClone(job)] : [] };
    assert.equal(method, 'cron.update');
    assert.equal(params.id, job.id);
    if (params.expectedConfigRevision !== job.configRevision) {
      throw Object.assign(new Error('The scheduler revision changed'), { code: 'CRON_JOB_CHANGED', actualConfigRevision: job.configRevision });
    }
    updates += 1;
    job = { ...job, ...params.patch, configRevision: `native-v${1 + updates}`,
      state: { nextRunAtMs: params.patch.enabled ? params.patch.schedule.anchorMs : null } };
    if (updates === 1) {
      interrupted = true;
      throw Object.assign(new Error('The native update committed and the reply was lost'), { code: 'timeout', ambiguous: true });
    }
    return structuredClone(job);
  } };
  const openOwner = (principalId = 'fictional-operator') => savingsReviewReminder({ metadata, topicId, principalId, timeZone: 'Australia/Brisbane',
    assertCurrent() { if (!authorized) throw new Error('Fictional authority ended'); }, reminder: createReminderAdapter({ metadata, topicId, gateway }) });
  try {
    metadata.createTopic({ topicId, name: 'Fictional savings', paraCategory: 'area', lifecycle: 'active' });
    const set = { action: 'set', expectedConfigRevision: null, logicalOperationId: randomUUID(),
      cadence: { anchorOn: '2028-02-29', reviewedOn: null, everyDays: 14 } };
    await assert.rejects(openOwner().save(set), /Fictional authority ended/);
    assert.equal(job.enabled, false);
    assert.equal(updates, 0);
    authorized = true;
    await assert.rejects(openOwner().save(set), /Stopped before reconciliation/);
    metadata.close();
    metadata = open();
    const owner = openOwner();
    const applied = { configRevision: 'native-v2', enabled: true, everyDays: 14, nextAt: '2028-02-28T23:00:00.000Z' };
    assert.deepEqual((await owner.save(set)).reminder, applied);
    assert.deepEqual((await owner.inspect()).reminder, applied);
    assert.equal((await openOwner('fictional-other').inspect()).reminder, null);
    assert.equal(adds, 1);
    assert.equal(updates, 1);
    await assert.rejects(owner.save({ ...set, logicalOperationId: randomUUID() }), { code: 'conflict' });
    const pause = { action: 'pause', expectedConfigRevision: 'native-v2', logicalOperationId: randomUUID() };
    assert.equal((await owner.save(pause)).reminder.enabled, false);
    assert.equal((await owner.save(pause)).reminder.enabled, false);
    assert.equal(adds, 1);
    assert.equal(updates, 2);
    const concurrent = count => openOwner().save({ ...set, expectedConfigRevision: 'native-v3', logicalOperationId: randomUUID(),
      cadence: { ...set.cadence, everyDays: count } });
    const competing = await Promise.allSettled([concurrent(7), concurrent(21)]);
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(competing.find(result => result.status === 'rejected')?.reason.code, 'conflict');
    assert.equal(adds, 1);
    assert.equal(updates, 3);
  } finally {
    metadata.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
