import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthoritativeSourceService } from '../src/sources/service.mjs';
import { refreshStartupReminderAttention } from '../src/open-loops/startup-reminder-attention.mjs';

const now = '2026-01-16T12:00:00.000Z';
function fixture() {
  const topic = { topicId: 'fiction-one', revision: 4, lifecycle: 'active', paraCategory: 'project' };
  const ref = { referenceId: 'fiction-ref', topicId: topic.topicId, sourceSystem: 'scheduler',
    sourceKind: 'reminder_schedule', externalSourceId: 'fiction-job', observedRevision: 'r5' };
  const f = { topic, ref, active: true, reads: [], calls: [], fallback: 0, refs: [ref],
    job: { id: ref.externalSourceId, configRevision: 'r5', enabled: true, schedule: { kind: 'at', at: '2026-01-15T13:30:00Z' } } };
  const metadata = {
    listUsableTopics: () => [topic], getTopic: id => topic.topicId === id ? topic : undefined,
    listSourceReferences: id => f.refs.filter(row => id === undefined || row.topicId === id),
    getSourceReference: id => f.refs.find(row => row.referenceId === id)
  };
  const attention = {
    sourceOccurrenceContext: () => f.context,
    allEpisodes: () => [{ topicId: topic.topicId, sourceCapabilityId: 'reminders', stableSubjectId: 'fiction-sibling',
      attentionReason: 'reminder-due', sourceReferenceId: 'fiction-other', state: 'Active' }],
    async ingest(input, options) {
      options?.assertCurrent?.();
      await f.beforeCommit?.();
      options?.assertCurrent?.();
      f.calls.push(input);
    }
  };
  f.cron = { async getWithRevision(id) {
    f.reads.push(id);
    await f.afterRead?.();
    return f.job;
  } };
  const sources = {
    metadata, attentionService: attention, defaults: { now: () => now },
    capabilities: { scheduler: { available: true }, attention: { available: true } },
    requireTopicService({ topicId }) { assert.equal(topicId, topic.topicId); return { reminders: {} }; },
    ingestReminderRows: AuthoritativeSourceService.prototype.ingestReminderRows,
    async refreshReminderAttention() { f.fallback++; }
  };
  f.input = { sources, metadata, getCron: () => f.cron, assertActive() { if (!f.active) throw new Error('Stopped'); } };
  return f;
}

test('an exact due job cannot withdraw an omitted sibling', async () => {
  const f = fixture();
  await refreshStartupReminderAttention(f.input);
  assert.deepEqual(f.reads, ['fiction-job']);
  assert.deepEqual(f.calls.map(x => [x.stableSubjectId, x.transitionEvidence.state]), [['fiction-job', 'active']]);
  assert.equal(f.fallback, 0);
});

test('a full authenticated inventory still reconciles genuine absence', async () => {
  const f = fixture();
  await f.input.sources.ingestReminderRows(f.topic.topicId, []);
  assert.deepEqual(f.calls.map(x => [x.stableSubjectId, x.transitionEvidence.state]), [['fiction-sibling', 'withdrawn']]);
});

test('missing service reader preserves the established host path', async () => {
  const f = fixture();
  f.input.getCron = undefined;
  await refreshStartupReminderAttention(f.input);
  assert.deepEqual([f.fallback, f.reads.length, f.calls.length], [1, 0, 0]);
});

test('an empty Topic and unrelated schedule prove no withdrawals', async () => {
  const f = fixture();
  f.ref.sourceKind = 'schedule';
  await refreshStartupReminderAttention(f.input);
  assert.deepEqual([f.fallback, f.reads.length, f.calls.length], [0, 0, 0]);
});

test('delivery of a disabled one-shot job is not acknowledgement', async () => {
  const f = fixture();
  f.job.enabled = false;
  f.job.state = { lastRunAtMs: Date.parse(f.job.schedule.at), lastRunStatus: 'ok' };
  await refreshStartupReminderAttention(f.input);
  assert.deepEqual(f.calls.map(x => x.transitionEvidence.state), ['active']);
  f.context = { state: 'Resolved', generation: 1 };
  await refreshStartupReminderAttention(f.input);
  assert.equal(f.calls.length, 1);
});

for (const [label, arrange, message] of [
  ['a missing job', f => { f.job = undefined; }, /Unverified/],
  ['another job', f => { f.job.id = 'other'; }, /Unverified/],
  ['a changed job revision', f => { f.job.configRevision = 'r6'; }, /Unverified/],
  ['an unknown binding revision', f => { f.ref.observedRevision = ''; }, /Incomplete/],
  ['a missing schedule', f => { f.job.schedule = undefined; }, /Unverified/],
  ['a missing due time', f => { f.job.schedule = { kind: 'every' }; }, /due time/],
  ['an invalid time', f => { f.job.schedule.at = 1; }, /due time/],
  ['a replaced native method', f => { f.afterRead = () => { f.cron.getWithRevision = async () => {}; }; }, /scheduler changed/],
  ['revoked Attention access', f => { f.beforeCommit = () => { f.input.sources.capabilities.attention.available = false; }; }, /unavailable/],
  ['a lost reader', f => { f.afterRead = () => { f.cron = {}; }; }, /scheduler changed/],
  ['a stopped service', f => { f.afterRead = () => { f.active = false; }; }, /Stopped/],
  ['a changed Topic', f => { f.afterRead = () => { f.topic.revision++; }; }, /ownership/],
  ['an archived Topic', f => { f.afterRead = () => { f.topic.paraCategory = 'archive'; }; }, /ownership/],
  ['a changed reference', f => { f.afterRead = () => { f.ref.externalSourceId = 'changed'; }; }, /ownership/],
  ['a second Topic', f => { f.refs.push({ ...f.ref, topicId: 'fiction-two', referenceId: 'second' }); }, /ownership/],
  ['a colliding schedule', f => { f.refs.push({ ...f.ref, sourceKind: 'schedule', referenceId: 'other' }); }, /ownership/],
  ['revoked scheduler access', f => { f.input.sources.capabilities.scheduler.available = false; }, /unavailable/],
  ['revocation during publication', f => { f.beforeCommit = () => { f.active = false; }; }, /Stopped/],
  ['a newer binding during publication', f => { f.beforeCommit = () => { f.ref.observedRevision = 'r6'; }; }, /ownership/],
  ['replacement of Attention', f => { f.beforeCommit = () => { f.input.sources.attentionService = {}; }; }, /owner changed/],
  ['a storage error', f => { f.afterRead = () => { throw new Error('Read refused'); }; }, /Read refused/]
]) test('partial startup rejects ' + label + ' without publishing', async () => {
  const f = fixture();
  arrange(f);
  await assert.rejects(refreshStartupReminderAttention(f.input), message);
  assert.deepEqual([f.calls.length, f.fallback], [0, 0]);
});

test('an existing archive has no startup effects', async () => {
  const f = fixture();
  f.topic.paraCategory = 'archive';
  await refreshStartupReminderAttention(f.input);
  assert.deepEqual([f.reads.length, f.calls.length, f.fallback], [0, 0, 0]);
});

test('a partial read cannot authorize a whole inventory update or an empty one', async () => {
  const f = fixture();
  for (const completeInventory of [true, false]) {
    await assert.rejects(f.input.sources.ingestReminderRows(f.topic.topicId, [],
      { completeInventory, assertCurrent() {} }), /one job/);
  }
  await assert.rejects(f.input.sources.ingestReminderRows(f.topic.topicId, [{}], { assertCurrent() {} }), /one job/);
  assert.equal(f.calls.length, 0);
});

test('later missing job rejects refresh after first verified due job is ingested', async () => {
  const f = fixture();
  f.refs.push({
    ...f.ref,
    referenceId: 'fiction-ref-2',
    externalSourceId: 'fiction-job-2',
  });

  const ingestions = () =>
    f.calls.map(x => [x.stableSubjectId, x.transitionEvidence.state]);
  let duringSecondRead;

  f.cron.getWithRevision = async id => {
    f.reads.push(id);
    if (id === 'fiction-job') return f.job;
    duringSecondRead = ingestions();
    return undefined;
  };

  await assert.rejects(
    refreshStartupReminderAttention(f.input),
    /Unverified/,
  );

  assert.deepEqual(f.reads, ['fiction-job', 'fiction-job-2']);
  assert.deepEqual(duringSecondRead, [['fiction-job', 'active']]);
  assert.deepEqual(ingestions(), [['fiction-job', 'active']]);
  assert.equal(f.fallback, 0);
});

test('a stale configRevision on the second job rejects refresh after the first due job is ingested', async () => {
  const f = fixture();
  const second = { ...f.ref, referenceId: 'fiction-ref-2', externalSourceId: 'fiction-job-2' };
  f.refs.push(second);

  const ingestions = () => f.calls.map(x => [x.stableSubjectId, x.transitionEvidence.state]);
  f.cron.getWithRevision = async id => {
    f.reads.push(id);
    if (id === f.job.id) return f.job;
    assert.equal(id, second.externalSourceId);
    assert.deepEqual(ingestions(), [['fiction-job', 'active']]);
    return { ...f.job, id, configRevision: 'r4' };
  };

  await assert.rejects(refreshStartupReminderAttention(f.input), /Unverified Reminder job/);
  assert.deepEqual(f.reads, ['fiction-job', 'fiction-job-2']);
  assert.deepEqual(ingestions(), [['fiction-job', 'active']]);
  assert.equal(f.fallback, 0);
});

test('startup never acquires a scheduler handle without an eligible bound Reminder', async () => {
  for (const arrange of [
    f => { f.refs.length = 0; },
    f => { f.ref.sourceKind = 'schedule'; },
    f => { f.topic.paraCategory = 'archive'; },
    f => { f.topic.lifecycle = 'provisioning'; }
  ]) {
    const f = fixture();
    arrange(f);
    f.input.getCron = () => assert.fail('Unexpected scheduler acquisition');
    await refreshStartupReminderAttention(f.input);
    assert.deepEqual([f.fallback, f.reads.length, f.calls.length], [0, 0, 0]);
  }
});
