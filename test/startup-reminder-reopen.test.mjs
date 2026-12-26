import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAttentionService } from '../src/attention/service.mjs';
import { openCommandCenterMetadataService } from '../src/metadata/service.mjs';
import { refreshStartupReminderAttention } from '../src/open-loops/startup-reminder-attention.mjs';
import { createAuthoritativeSourceService } from '../src/sources/service.mjs';

const topicId = 'paper-reminders';
const now = () => '2030-02-10T14:00:00.000Z';
const capabilities = { scheduler: true, attention: true, activity: true };
const job = id => ({ id, configRevision: 'r1', enabled: true,
  schedule: { kind: 'at', at: '2030-02-10T13:00:00.000Z' }, state: {} });

for (const fault of ['missing', 'stale']) {
  test('a ' + fault + ' second startup job preserves verified and unrelated Attention across SQLite reopen', async t => {
    const stateDir = await mkdtemp(join(tmpdir(), 'paper-reminders-'));
    let metadata, attention, sources;
    const reads = [];
    let fallback = 0;
    const gateway = { async request() { fallback++; throw new Error('Unexpected inventory fallback'); } };
    function open() {
      metadata = openCommandCenterMetadataService({ stateDir, capabilities });
      attention = createAttentionService({ metadata, now, host: 'paper', operatorId: 'reader' });
      attention.registerSourceCapability({ sourceCapabilityId: 'reminders', sourceKind: 'reminder',
        monitoring: true, actions: [], deriveEvidence: value => value.evidenceFacts,
        verifyTransition: value => value.transitionEvidence?.verifiedSource === 'scheduler-readback'
          && value.transitionEvidence.version === value.occurrenceVersion });
      sources = createAuthoritativeSourceService({ metadata, attentionService: attention, capabilities, gateway, now });
    }
    function close() { attention?.close(); metadata?.close(); }
    t.after(async () => { close(); await rm(stateDir, { recursive: true, force: true }); });
    open();
    metadata.createTopic({ topicId, name: 'Paper Canopy', paraCategory: 'project', lifecycle: 'active' });
    for (const suffix of ['a', 'b', 'c']) {
      metadata.createSourceReference({ version: 1, referenceId: 'paper-ref-' + suffix, topicId,
        sourceSystem: 'scheduler', sourceKind: 'reminder_schedule', externalSourceId: 'paper-job-' + suffix,
        observedRevision: 'r1' });
    }
    const [first, second, sibling] = metadata.listSourceReferences(topicId);
    const firstId = first.externalSourceId, secondId = second.externalSourceId;
    const siblingId = sibling.externalSourceId;
    await sources.ingestReminderRows(topicId, [{ sourceReference: sibling, job: job(siblingId) }],
      { completeInventory: false });
    const before = attention.allEpisodes();
    assert.equal(before.length, 1);
    const cron = { async getWithRevision(id) {
      reads.push(id);
      if (id === firstId) return job(id);
      assert.equal(id, secondId);
      assert.equal(attention.allEpisodes().filter(row => row.stableSubjectId === firstId).length, 1);
      return fault === 'missing' ? undefined : { ...job(id), configRevision: 'r0' };
    } };
    const run = () => refreshStartupReminderAttention({ sources, metadata, getCron: () => cron, assertActive() {} });
    await assert.rejects(run(), /Unverified Reminder job/u);
    const episodes = () => attention.allEpisodes().sort((a, b) => a.episodeId.localeCompare(b.episodeId));
    const accepted = episodes();
    assert.deepEqual(reads, [firstId, secondId]);
    assert.deepEqual(accepted.map(e => e.stableSubjectId).sort(), [firstId, siblingId].sort());
    assert.deepEqual(accepted.find(e => e.stableSubjectId === siblingId), before[0]);
    assert.ok(accepted.every(e => e.state === 'Active'));
    close();
    open();
    assert.deepEqual(episodes(), accepted);
    await assert.rejects(run(), /Unverified Reminder job/u);
    assert.deepEqual(reads, [firstId, secondId, firstId, secondId]);
    assert.deepEqual(episodes(), accepted);
    assert.equal(fallback, 0);
  });
}
