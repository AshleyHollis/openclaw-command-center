import assert from 'node:assert/strict';
import test from 'node:test';
import { historyRefusedDiscovery, startFictionalOpenAiModel } from './support/fictional-openai-model.mjs';

test('only one exact native discovery error proves the stale call was refused', () => {
  const row = { role: 'toolResult', toolName: 'command_center_discover_attention', toolCallId: 'call1', isError: true,
    content: [{ type: 'text', text: 'Tool command_center_discover_attention not found' }] };
  assert.equal(historyRefusedDiscovery([row], 'call1'), true);
  for (const rows of [[], [row, row], [{ ...row, details: { notes: ['inventory'] } }], [{ ...row, toolCallId: 'other' }], [{ ...row, isError: false }],
    [{ ...row, role: 'assistant' }], [{ ...row, content: [...row.content, { type: 'text', text: 'inventory' }] }]]) {
    assert.equal(historyRefusedDiscovery(rows, 'call1'), false);
  }
});

async function completion(model, messages, tools) {
  const response = await fetch(`${model.baseUrl}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture-model', stream: true, messages, tools })
  });
  assert.equal(response.status, 200);
  return response.text();
}

test('fictional model binds a response to the current exact tool result, not historic tool messages', async () => {
  const model = await startFictionalOpenAiModel();
  try {
    const maintenance = { type: 'function', function: { name: 'command_center_update_working_note' } };
    await completion(model, [{ role: 'user', content: 'Update fictional Notes.' }], [maintenance]);
    const first = model.requests.at(-1);
    assert.equal(first.action, 'maintain');
    assert.ok(first.issuedToolCallId);
    assert.match(first.issuedToolCallId, /^[a-z0-9]+$/iu, 'the real host preserves this portable provider call-id form');
    await completion(model, [
      { role: 'user', content: 'Update fictional Notes.' },
      { role: 'assistant', tool_calls: [{ id: first.issuedToolCallId }] },
      { role: 'tool', tool_call_id: first.issuedToolCallId, content: '{"status":"applied"}' },
      { role: 'user', content: 'Normalized current user record.' }
    ], [maintenance]);
    assert.equal(model.requests.at(-1).action, 'final', 'an exact pending result remains current when the host appends its normalized user record');
    assert.equal(model.requests.at(-1).completedCurrentTool, true);
    const second = model.requests.at(-1);
    assert.equal(second.issuedToolCallId, null);
    const filing = { type: 'function', function: { name: 'command_center_file_topic_attachment' } };
    await completion(model, [
      { role: 'user', content: 'Old turn' },
      { role: 'assistant', tool_calls: [{ id: first.issuedToolCallId }] },
      { role: 'tool', tool_call_id: first.issuedToolCallId, content: '{"status":"applied"}' },
      { role: 'user', content: 'File media://inbound/fictional-current-document now.' }
    ], [filing]);
    const latest = model.requests.at(-1);
    assert.equal(latest.action, 'file');
    assert.equal(latest.mediaRef, 'media://inbound/fictional-current-document');
    assert.equal(latest.completedCurrentTool, false);
  } finally { await model.close(); }
});

test('fictional isolated clarification proposal uses zero tools and only exact saved words', async () => {
  const model = await startFictionalOpenAiModel();
  try {
    const words = 'I paid the fictional invoice in full. Keep this statement on this bill only.';
    const response = await completion(model, [{ role: 'user', content: JSON.stringify({ userWords: words,
      acceptedObligation: { title: 'Pay fictional invoice' } }) }], []);
    assert.match(response, /paymentState/u);
    assert.equal(model.requests.at(-1).isolatedClarificationProposal, true);
    assert.deepEqual(model.requests.at(-1).tools, []);
  } finally { await model.close(); }
});

test('dedicated Attention fixture calls the advertised tool across normalized Chat input and binds one result', async () => {
  const attentionPlan = { planId: 'fictional', timeZone: 'Australia/Brisbane', steps: [] };
  const attentionAuthorityProbe = 'fixture_attention_authority';
  const model = await startFictionalOpenAiModel({ attentionPlan, attentionAuthorityProbe });
  try {
    const tools = [{ type: 'function', function: { name: 'command_center_preview_attention_plan' } }];
    const user = { role: 'user', content: 'Normalized Chat input for this fixture.' };
    await completion(model, [user], tools);
    const call = model.requests.at(-1);
    assert.equal(call.action, 'attention-preview');
    const draft = { status: 'draft-preview', planId: attentionPlan.planId };
    const transcript = [user, { role: 'assistant', tool_calls: [{ id: call.issuedToolCallId }] },
      { role: 'tool', tool_call_id: call.issuedToolCallId, content: JSON.stringify(draft) }, user];
    assert.match(await completion(model, transcript, tools), /Fictional Attention draft ready/u);
    await completion(model, transcript, tools);
    assert.deepEqual(model.attentionPlanResults, [draft]);
    assert.equal(model.requests.filter(request => request.action === 'attention-preview').length, 1);
    const probeTools = [{ type: 'function', function: { name: attentionAuthorityProbe } }];
    await completion(model, [user], probeTools);
    const probe = model.requests.at(-1);
    assert.equal(probe.action, 'attention-authority');
    const authority = { invocationCurrent: true, requestClient: false };
    const probeTranscript = [user, { role: 'assistant', tool_calls: [{ id: probe.issuedToolCallId }] },
      { role: 'tool', tool_call_id: probe.issuedToolCallId, content: JSON.stringify(authority) }];
    assert.match(await completion(model, probeTranscript, probeTools), /Fictional Attention authority probe finished/u);
    await completion(model, probeTranscript, probeTools);
    assert.deepEqual(model.attentionAuthorityResults, [authority]);
  } finally { await model.close(); }
});

test('fictional model can complete an explicit no-Note fixture turn without invoking an available maintenance tool', async () => {
  const model = await startFictionalOpenAiModel();
  try {
    const maintenance = { type: 'function', function: { name: 'command_center_update_working_note' } };
    await completion(model, [{ role: 'user', content: '[fixture:no-note] Acknowledge this turn without changing a Note.' }], [maintenance]);
    assert.equal(model.requests.at(-1).action, 'final');
    assert.equal(model.requests.at(-1).issuedToolCallId, null);
  } finally {
    await model.close();
  }
});

test('Finances handoff keeps the same tool-free reply after an earlier provider request and normalized turns', async () => {
  const model = await startFictionalOpenAiModel({ chatHandoffOnly: true });
  try {
    const maintenance = { type: 'function', function: { name: 'command_center_update_working_note' } };
    const reply = 'Fictional native Chat reply without a Note change.';
    for (const [content, tools] of [
      ['[fixture:no-note] Earlier fictional provider request.', []],
      ['Normalized fictional Finances turn.', []],
      ['Normalized fictional follow-up.', [maintenance]]
    ]) {
      const stream = await completion(model, [{ role: 'user', content }], tools);
      const chunks = stream.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      assert.equal(chunks.map(chunk => chunk.choices[0].delta.content).join(''), reply);
      assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
      assert.equal(model.requests.at(-1).issuedToolCallId, null);
    }
  } finally { await model.close(); }
});

test('Finances no-Note replies follow the current turn through native context after earlier provider calls', async () => {
  const model = await startFictionalOpenAiModel({ firstTurnFinal: true });
  try {
    const maintenance = { type: 'function', function: { name: 'command_center_update_working_note' } };
    const runtime = { role: 'user', content: '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nFictional native turn metadata\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>' };
    const request = { role: 'user', content: '[fixture:no-note] Fictional Finances question.' };
    await completion(model, [{ role: 'user', content: 'Earlier fictional prompt.' }], []);
    const reply = await completion(model, [request, runtime], [maintenance]);
    assert.match(reply, /Fictional native Chat reply without a Note change\./u);
    assert.equal(model.requests.at(-1).issuedToolCallId, null);
    await completion(model, [request, { role: 'assistant', content: 'Previous reply.' },
      { role: 'user', content: 'Update the fictional Note.' }, runtime], [maintenance]);
    assert.equal(model.requests.at(-1).action, 'maintain');
  } finally { await model.close(); }
});

test('a public refusal settled by history cannot consume the next private discovery', async () => {
  const model = await startFictionalOpenAiModel({ attentionDiscovery: true });
  try {
    const name = 'command_center_discover_attention';
    const tools = [{ type: 'function', function: { name } }];
    const user = { role: 'user', content: '[fixture:attention-discovery:notes]' };
    await completion(model, [user], tools);
    const id = model.requests.at(-1).issuedToolCallId;
    const text = 'Tool command_center_discover_attention not found';
    await completion(model, [user, { role: 'tool', tool_call_id: id, content: text }], tools);
    model.replayLastAttentionDiscovery();
    await completion(model, [user], []);
    const stale = model.requests.at(-1).issuedToolCallId;
    await completion(model, [user], []);
    const row = { role: 'toolResult', toolName: name, toolCallId: stale, isError: true, content: [{ type: 'text', text }] };
    assert.equal(model.settleDiscoveryFromHistory([], stale), false);
    assert.equal(model.settleDiscoveryFromHistory([row], stale), true);
    assert.equal(model.settleDiscoveryFromHistory([row], stale), false);
    model.expectAttentionDiscovery('notes');
    await completion(model, [{ role: 'tool', tool_call_id: stale, content: text }, user], tools);
    assert.equal(model.requests.at(-1).action, 'attention-discovery');
    assert.deepEqual(model.attentionDiscoveryRefusals, [id, stale]);
  } finally { await model.close(); }
});

test('fictional Attention discovery uses the current request and exact tool result', async () => {
  const model = await startFictionalOpenAiModel({ attentionDiscovery: true });
  try {
    const tools = [{ type: 'function', function: { name: 'command_center_discover_attention' } }];
    const previous = { role: 'user', content: '[fixture:attention-discovery:cards]' };
    const user = { role: 'user', content: '[fixture:attention-discovery:notes]' };
    const runtime = { role: 'user', content: '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nFictional native turn metadata\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>' };
    const issued = await completion(model, [previous, user, runtime], tools);
    const call = model.requests.at(-1);
    assert.equal(call.action, 'attention-discovery');
    assert.match(issued, /notes/u);
    const result = { notes: [{ referenceId: 'fictional-note', name: 'Pool Log.md' }] };
    assert.match(await completion(model, [previous, user, { role: 'assistant', tool_calls: [{ id: call.issuedToolCallId }] },
      { role: 'tool', tool_call_id: call.issuedToolCallId, content: JSON.stringify(result) }], tools), /Fictional Attention discovery finished/u);
    assert.deepEqual(model.attentionDiscoveryResults, [result]);
    await completion(model, [user, { role: 'user', content: 'A later unrelated message.' }, runtime], tools);
    assert.equal(model.requests.at(-1).issuedToolCallId, null);
    await completion(model, [user, runtime], tools);
    const refused = model.requests.at(-1).issuedToolCallId;
    assert.ok(refused);
    const refusal = await completion(model, [user, { role: 'assistant', tool_calls: [{ id: refused }] },
      { role: 'tool', tool_call_id: refused,
        content: 'command_center_discover_attention is not available in this turn. Do not retry command_center_discover_attention.' }], tools);
    assert.match(refusal, /Fictional Attention tool unavailable/u);
    assert.deepEqual(model.attentionDiscoveryResults, [result]);
    assert.deepEqual(model.attentionDiscoveryRefusals, [refused]);
    await completion(model, [user], []);
    assert.equal(model.requests.at(-1).issuedToolCallId, null);
    model.replayLastAttentionDiscovery();
    assert.match(await completion(model, [user], []), /notes/u);
    const stale = model.requests.at(-1).issuedToolCallId;
    assert.ok(stale && stale !== refused);
    await completion(model, [user, { role: 'assistant', tool_calls: [{ id: stale }] },
      { role: 'tool', tool_call_id: stale, content: 'Tool command_center_discover_attention not found' }], []);
    assert.deepEqual(model.attentionDiscoveryRefusals, [refused, stale]);
    assert.deepEqual(model.attentionDiscoveryResults, [result]);
    await completion(model, [user], []);
    assert.equal(model.requests.at(-1).issuedToolCallId, null);
    model.replayLastAttentionDiscovery();
    await completion(model, [user], []);
    await completion(model, [user, { role: 'tool', content: 'Tool command_center_discover_attention not found' }], []);
    assert.deepEqual(model.attentionDiscoveryRefusals, [refused, stale]);
  } finally { await model.close(); }
});

test('fictional reminder provider consumes only the armed reminder, including native prompts outside user messages', async () => {
  const attentionDelivery = { eventText: 'Fictional scheduled notice.', reply: 'Fictional notice delivered.' };
  const model = await startFictionalOpenAiModel({ attentionDelivery });
  try {
    model.expectAttentionReminder('fictional-selected-card', 'failed');
    const selected = { role: 'system', content: `[cron:fixture Reminder] ${attentionDelivery.eventText} Card ID fictional-selected-card.` };
    const unrelated = { role: 'user', content: `${attentionDelivery.eventText} Card ID fictional-other-card.` };
    const latest = { role: 'user', content: 'Fictional content after the scheduler prompt.' };
    await completion(model, [unrelated, latest], []);
    assert.notEqual(model.requests.at(-1).action, 'attention-reminder-delivery');
    assert.deepEqual(model.rejectedReminders, []);
    const response = await fetch(`${model.baseUrl}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fixture-model', messages: [selected, latest] })
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.message, 'Fictional reminder provider failure.');
    model.expectAttentionReminder('fictional-other-card', 'delivered');
    assert.match(await completion(model, [selected, unrelated, latest], []), /Fictional notice delivered/u);
    assert.doesNotMatch(await completion(model, [selected, unrelated, latest], []), /Fictional notice delivered/u);
    assert.deepEqual(model.rejectedReminders, ['fictional-selected-card']);
  } finally { await model.close(); }
});

test('fictional model finds the newest unconsumed native attachment before its normalized user record', async () => {
  const model = await startFictionalOpenAiModel();
  try {
    const filing = { type: 'function', function: { name: 'command_center_file_topic_attachment' } };
    await completion(model, [
      { role: 'user', content: 'File media://inbound/fictional-native-document now.' },
      { role: 'user', content: [{ type: 'text', text: 'File this attachment.' }] }
    ], [filing]);
    const first = model.requests.at(-1);
    assert.equal(first.action, 'file');
    assert.equal(first.mediaRef, 'media://inbound/fictional-native-document');
    await completion(model, [
      { role: 'user', content: 'File media://inbound/fictional-native-document now.' },
      { role: 'assistant', tool_calls: [{ id: first.issuedToolCallId }] },
      { role: 'tool', tool_call_id: first.issuedToolCallId, content: '{"status":"applied"}' },
      { role: 'user', content: [{ type: 'text', text: 'File this attachment.' }] }
    ], [filing]);
    assert.equal(model.requests.at(-1).action, 'final');
  } finally {
    await model.close();
  }
});

test('fictional model exercises explicit and vague natural-language capture through the real tool contract', async () => {
  const model = await startFictionalOpenAiModel();
  try {
    const capture = { type: 'function', function: { name: 'command_center_capture_commitment' } };
    const explicit = await completion(model, [{ role: 'user', content: '[fixture:capture-laundry] Add researching laundry storage to my list.' }], [capture]);
    assert.equal(model.requests.at(-1).action, 'capture');
    assert.match(explicit, /command_center_capture_commitment/);
    const vague = await completion(model, [{ role: 'user', content: '[fixture:capture-vague] Maybe utility-room storage could be interesting.' }], [capture]);
    assert.equal(model.requests.at(-1).action, 'capture');
    assert.match(vague, /provenance\\\":\\\"idea/);
  } finally { await model.close(); }
});

test('fictional targeted clarification calls exact read and interpretation tools across normalized native messages', async () => {
  const model = await startFictionalOpenAiModel();
  try {
    const target = { loopId: 'fictional-loop', expectedRevision: 4, clarificationObservationId: 'fictional-clarification' };
    const prompt = `Process one item.\n[fixture:targeted-clarification:${Buffer.from(JSON.stringify(target)).toString('base64url')}]`;
    const read = await completion(model, [{ role: 'user', content: prompt }], []);
    assert.equal(model.requests.at(-1).action, 'targeted-load');
    assert.match(read, /command_center_get_pending_clarification/u);
    const readId = model.requests.at(-1).issuedToolCallId;
    const interpreted = await completion(model, [
      { role: 'user', content: prompt },
      { role: 'assistant', tool_calls: [{ id: readId }] },
      { role: 'tool', tool_call_id: readId, content: JSON.stringify({ ...target, status: 'pending', processorVersion: 'fictional-v1', userWords: 'I paid the fictional bill in full.' }) },
      { role: 'user', content: 'Normalized current user record.' }
    ], []);
    assert.equal(model.requests.at(-1).action, 'targeted-interpret');
    assert.match(interpreted, /command_center_interpret_clarification/u);
    const interpretationId = model.requests.at(-1).issuedToolCallId;
    await completion(model, [
      { role: 'user', content: prompt },
      { role: 'assistant', tool_calls: [{ id: interpretationId }] },
      { role: 'tool', tool_call_id: interpretationId, content: '{"status":"applied"}' },
      { role: 'user', content: 'Normalized current user record.' }
    ], []);
    assert.equal(model.requests.at(-1).action, 'final');
  } finally { await model.close(); }
});

test('fictional recall provider routes the exact current result after native normalization', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true });
  try {
    const tool = { type: 'function', function: { name: 'command_center_recall_topic_notes' } };
    await completion(model, [{ role: 'user', content: '[fixture:notes-recall] Recall alpha.' }], [tool]);
    const id = model.requests.at(-1).issuedToolCallId;
    assert.equal(model.requests.at(-1).action, 'recall');
    const result = { groups: { notes: [{ excerpt: 'alpha actual tool evidence', navigation: {
      topicId: 'fictional-topic', referenceId: 'fictional-source', path: 'nested/source.md', observedRevision: 'v1'
    } }] } };
    const answer = await completion(model, [
      { role: 'user', content: '[fixture:notes-recall] Recall alpha.' },
      { role: 'assistant', tool_calls: [{ id }] },
      { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
      { role: 'user', content: 'Normalized current user record.' }
    ], [tool]);
    assert.match(answer, /alpha actual tool evidence/);
    assert.match(answer, /p.sourcePath=nested%2Fsource.md/);
    assert.deepEqual(model.recallResults, [result]);
    assert.equal(model.requests.at(-1).action, 'final');
  } finally { await model.close(); }
});

const discoveryTools = ['tool_search', 'tool_call'].map(name => ({ type: 'function', function: { name } }));
const discoveryPrompt = { role: 'user', content: '[fixture:notes-recall] Recall alpha.' };
const candidate = { id: 'fictional-catalog-opaque-id', name: 'command_center_recall_topic_notes', source: 'openclaw', sourceName: 'command-center' };
function issuedInput(response) {
  const frame = JSON.parse(response.split('\n').find(line => line.startsWith('data: ')).slice(6));
  const call = frame.choices[0].delta.tool_calls?.[0];
  return call ? { name: call.function.name, args: JSON.parse(call.function.arguments) } : null;
}
const returned = (id, value) => ({ role: 'tool', tool_call_id: id, content: JSON.stringify(value) });

test('fictional collection answers require fresh, tagged native memory hits', async () => {
  const prompt = { role: 'user', content: '[fixture:collection] What was recorded for Larkspur?' };
  const hit = { path: 'memory/record.md', startLine: 1, endLine: 2, source: 'memory', citation: 'memory/record.md#L1-L2',
    snippet: 'Fictional fixture fact.\n\nSource: memory/record.md#L1-L2' };
  for (const variant of ['direct', 'catalog', 'stale', 'missing', 'empty', 'foreign', 'wrong-path', 'wrong-lines', 'duplicate']) {
    const model = await startFictionalOpenAiModel({ memoryCollection: true });
    try {
      const direct = variant !== 'catalog';
      const tools = (direct ? ['memory_search'] : ['tool_search', 'dispatch_action']).map(name => ({ type: 'function', function: { name } }));
      const lookup = await completion(model, [prompt], tools);
      const args = { query: 'Larkspur', corpus: 'memory' };
      if (direct) assert.deepEqual(issuedInput(lookup), { name: 'memory_search', args });
      else {
        assert.equal(issuedInput(lookup)?.name, 'tool_search');
        const entry = { id: 'opaque', name: 'memory_search', source: 'openclaw', sourceName: 'memory-core' };
        const dispatch = await completion(model, [prompt, returned(model.requests.at(-1).issuedToolCallId, [entry])], tools);
        assert.deepEqual(issuedInput(dispatch), { name: 'dispatch_action', args: { id: entry.id, args } });
      }
      const id = variant === 'missing' ? undefined : variant === 'foreign' ? 'other' : model.requests.at(-1).issuedToolCallId;
      const row = { ...hit };
      if (variant === 'wrong-path') row.citation = 'old.md#L1-L2';
      if (variant === 'wrong-lines') row.snippet = row.snippet.replace('L2', 'L3');
      if (variant === 'duplicate') row.snippet += '\n\nSource: ' + hit.citation;
      const answer = await completion(model, [prompt, returned(id, {
        stale: variant === 'stale', results: variant === 'empty' ? [] : [row] })], tools);
      const valid = ['direct', 'catalog'].includes(variant);
      assert.equal(answer.includes('Fictional fixture fact.'), valid);
      assert.equal(answer.split('Source: memory/record.md#L1-L2').length - 1, valid ? 1 : 0);
    } finally { await model.close(); }
  }
});

test('fictional recall selects the current request before a complete native runtime carrier', async () => {
  const text = '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nFictional runtime context.\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>';
  for (const content of [text, [{ type: 'text', text }]]) {
    const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
    try {
      const response = await completion(model, [{ role: 'system', content: 'Fictional system.' }, discoveryPrompt, { role: 'user', content }], discoveryTools);
      assert.equal(issuedInput(response)?.name, 'tool_search');
    } finally { await model.close(); }
  }
});

test('fictional recall cannot borrow a marker from history, carrier or non-text metadata', async () => {
  const text = '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n[fixture:notes-recall]\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>';
  const carrier = { role: 'user', content: [{ type: 'text', text }] };
  const unmarked = { role: 'user', content: 'A new fictional request.' };
  const transcripts = [
    [discoveryPrompt, { role: 'assistant', content: 'Previous answer.' }, unmarked, carrier],
    [discoveryPrompt, unmarked, carrier],
    [unmarked, carrier],
    [discoveryPrompt, { role: 'assistant', content: 'Previous answer.' }, carrier],
    [discoveryPrompt, { role: 'tool', content: '{}' }, carrier],
    [{ role: 'system', content: '[fixture:notes-recall]' }, unmarked, carrier],
    [discoveryPrompt, { role: 'user', content: '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nPartial carrier.' }],
    [discoveryPrompt, { role: 'user', content: [{ type: 'text', text: text.replace('[fixture:notes-recall]', 'Context.') }, { type: 'image_url', image_url: { url: 'fictional-image' } }] }],
    [discoveryPrompt, { role: 'user', content: [{ type: 'image_url', image_url: { url: '[fixture:notes-recall]' } }] }],
    [discoveryPrompt, { role: 'user', content: '' }, carrier],
  ];
  for (const messages of transcripts) {
    const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
    try { assert.equal(issuedInput(await completion(model, messages, discoveryTools)), null); }
    finally { await model.close(); }
  }
});

test('fictional recall accepts the current substantive user text block', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    const response = await completion(model, [{ role: 'user', content: [{ type: 'text', text: discoveryPrompt.content }] }], discoveryTools);
    assert.equal(issuedInput(response)?.name, 'tool_search');
  } finally { await model.close(); }
});

test('fictional print requests more Notes than the response cap through the host dispatcher', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    const query = 'Which tiling guides should I print for the contractor?';
    const prompt = { role: 'user', content: '[fixture:notes-recall] [fixture:print] ' + query };
    await completion(model, [prompt], discoveryTools);
    const searchId = model.requests.at(-1).issuedToolCallId;
    const call = await completion(model, [prompt, returned(searchId, [candidate])], discoveryTools);
    assert.deepEqual(issuedInput(call), { name: 'tool_call', args: { id: candidate.id, args: { query, limit: 15 } } });
  } finally { await model.close(); }
});

test('fictional default discovery uses only the returned native catalog ID and exact current wrapped Recall result', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    const search = await completion(model, [discoveryPrompt], discoveryTools);
    assert.deepEqual(issuedInput(search), { name: 'tool_search', args: { query: 'command_center_recall_topic_notes', limit: 8 } });
    const searchId = model.requests.at(-1).issuedToolCallId;
    const call = await completion(model, [discoveryPrompt, returned(searchId, [candidate]), { role: 'user', content: 'Normalized current user record.' }], discoveryTools);
    assert.deepEqual(issuedInput(call), { name: 'tool_call', args: { id: candidate.id, args: { query: 'alpha' } } });
    assert.equal(model.requests.at(-1).recallCatalogMatched, true);
    assert.equal(model.requests.at(-1).recallCatalogOtherCommandCenterCount, 0);
    const callId = model.requests.at(-1).issuedToolCallId;
    const result = { schemaVersion: 1, selectionBasis: 'current-topic-notes', status: 'available', groups: { notes: [{ excerpt: 'alpha native-dispatched evidence', navigation: {
      topicId: 'fictional-topic', referenceId: 'fictional-source', path: 'nested/source.md', observedRevision: 'v1'
    } }] } };
    result.groups.conversations = [];
    const envelope = { tool: { id: candidate.id, name: candidate.name, source: candidate.source },
      result: { content: [{ type: 'text', text: JSON.stringify(result) }], details: result } };
    const transcript = [discoveryPrompt, returned(callId, envelope), returned('foreign-call-id', { groups: { notes: [] } }),
      { role: 'user', content: 'Normalized current user record.' }];
    const answer = await completion(model, transcript, discoveryTools);
    assert.match(answer, /alpha native-dispatched evidence/);
    assert.match(answer, /p.sourcePath=nested%2Fsource.md/);
    assert.deepEqual(model.recallResults, [result]);
    assert.equal(model.requests.at(-1).recallCatalogResultVerified, true);
    assert.equal(model.requests.at(-1).action, 'final');
    const repeat = await completion(model, [...transcript, discoveryPrompt], discoveryTools);
    assert.equal(issuedInput(repeat).name, 'tool_search', 'a new turn must rediscover rather than reuse the completed result');
    assert.equal(model.recallResults.length, 1);
  } finally { await model.close(); }
});

test('current discovery pairs dispatch_action target content with the exact outstanding catalog call', async () => {
  const tools = [discoveryTools[0], { type: 'function', function: { name: 'dispatch_action' } }];
  const carrier = { role: 'user', content: 'OpenClaw runtime context:\nFictional facts\nEnd OpenClaw runtime context.' };
  const result = { schemaVersion: 1, selectionBasis: 'current-topic-notes', status: 'available', groups: { conversations: [],
    notes: [{ excerpt: 'Alpha pier 7', navigation: { topicId: 'a', referenceId: 'r', path: 'Plan.md', observedRevision: 'v2' } }] } };
  for (const variant of ['valid', 'foreign', 'missing-id', 'foreign-basis']) {
    const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
    try {
      const search = await completion(model, [discoveryPrompt, carrier], tools);
      assert.equal(issuedInput(search)?.name, 'tool_search');
      const searchId = model.requests.at(-1).issuedToolCallId;
      const call = await completion(model, [discoveryPrompt, returned(searchId, [candidate])], tools);
      assert.deepEqual(issuedInput(call), { name: 'dispatch_action', args: { id: candidate.id, args: { query: 'alpha' } } });
      const id = model.requests.at(-1).issuedToolCallId;
      const row = returned(variant === 'foreign' ? 'other' : variant === 'missing-id' ? undefined : id,
        variant === 'foreign-basis' ? { ...result, selectionBasis: 'different' } : result);
      const answer = await completion(model, [discoveryPrompt, row], tools);
      assert.equal(model.requests.at(-1).recallCatalogResultVerified, variant === 'valid');
      assert.deepEqual(model.recallResults, variant === 'valid' ? [result] : []);
      assert.equal(answer.includes('Alpha pier 7'), variant === 'valid');
    } finally { await model.close(); }
  }
});

test('recall search never dispatches from an untagged catalog response', async () => {
  const tools = [discoveryTools[0], { type: 'function', function: { name: 'dispatch_action' } }];
  for (const tagged of [false, true]) {
    const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
    try {
      await completion(model, [discoveryPrompt], tools);
      const searchId = model.requests.at(-1).issuedToolCallId;
      const messages = [discoveryPrompt];
      if (tagged) messages.push(returned(searchId, [candidate]));
      messages.push(returned(undefined, [{ ...candidate, id: 'untrusted' }]));
      const call = await completion(model, messages, tools);
      assert.deepEqual(issuedInput(call), tagged
        ? { name: 'dispatch_action', args: { id: candidate.id, args: { query: 'alpha' } } }
        : null);
      assert.equal(model.requests.at(-1).recallCatalogMatched, tagged);
    } finally { await model.close(); }
  }
});

test('fictional discovery refuses missing controls without a direct Recall fallback', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    const direct = { type: 'function', function: { name: candidate.name } };
    for (const tools of [[], [discoveryTools[0]], [discoveryTools[1]], [direct], [...discoveryTools, direct]]) {
      assert.equal(issuedInput(await completion(model, [discoveryPrompt], tools)), null);
      assert.equal(model.requests.at(-1).action, 'final');
    }
    assert.deepEqual(model.recallResults, []);
  } finally { await model.close(); }
});

test('fictional discovery refuses absent, ambiguous or foreign catalog candidates without dispatch', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    for (const candidates of [null, {}, [], [candidate, candidate], [{ ...candidate, id: '' }], [{ ...candidate, id: ' ' }],
      [{ ...candidate, source: 'mcp' }], [{ ...candidate, sourceName: 'another-plugin' }], [{ ...candidate, name: 'another-tool' }]]) {
      await completion(model, [discoveryPrompt], discoveryTools);
      const searchId = model.requests.at(-1).issuedToolCallId;
      assert.equal(issuedInput(await completion(model, [discoveryPrompt, returned(searchId, candidates)], discoveryTools)), null);
      assert.equal(model.requests.at(-1).recallCatalogMatched, false);
    }
    assert.deepEqual(model.recallResults, []);
  } finally { await model.close(); }
});

test('fictional discovery refuses wrong native dispatch identities, errors and malformed results', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    const valid = { tool: { id: candidate.id, name: candidate.name, source: candidate.source },
      result: { content: [{ type: 'text', text: JSON.stringify({ schemaVersion: 1, selectionBasis: 'current-topic-notes', status: 'no-matches', groups: { notes: [], conversations: [] } }) }] } };
    for (const envelope of [...[{}, { status: 'error' }, { schemaVersion: 1, status: 'available', selectionBasis: 'other', groups: { notes: [], conversations: [] } }, { schemaVersion: 1, status: 'available', selectionBasis: 'current-topic-notes', groups: { notes: [], conversations: [{}] } }].map(value => ({ ...valid, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })), { ...valid, tool: { ...valid.tool, id: 'wrong-id' } }, { ...valid, tool: { ...valid.tool, name: 'wrong-name' } },
      { ...valid, tool: { ...valid.tool, source: 'mcp' } }, { ...valid, result: { ...valid.result, isError: true } },
      { ...valid, result: { content: [{ type: 'text', text: 'invalid' }] } }, { ...valid, result: { content: [{ type: 'text', text: 'null' }] } }]) {
      await completion(model, [discoveryPrompt], discoveryTools);
      const searchId = model.requests.at(-1).issuedToolCallId;
      await completion(model, [discoveryPrompt, returned(searchId, [candidate])], discoveryTools);
      const callId = model.requests.at(-1).issuedToolCallId;
      assert.equal(issuedInput(await completion(model, [discoveryPrompt, returned(callId, envelope)], discoveryTools)), null);
      assert.equal(model.requests.at(-1).recallCatalogResultVerified, false);
    }
    assert.deepEqual(model.recallResults, []);
  } finally { await model.close(); }
});

test('foreign or historical catalog responses cannot satisfy current discovery', async () => {
  const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
  try {
    await completion(model, [discoveryPrompt], discoveryTools);
    const oldId = model.requests.at(-1).issuedToolCallId;
    await completion(model, [discoveryPrompt, returned(oldId, [])], discoveryTools);
    for (const id of ['foreign-call-id', oldId]) {
      await completion(model, [discoveryPrompt], discoveryTools);
      await completion(model, [discoveryPrompt, returned(id, [candidate])], discoveryTools);
      assert.equal(model.requests.at(-1).completedCurrentTool, false);
      assert.equal(model.requests.at(-1).recallCatalogMatched, false);
      assert.notEqual(model.requests.at(-1).action, 'recall-call');
    }
    assert.deepEqual(model.recallResults, []);
  } finally { await model.close(); }
});

 test('non-tool transcript records cannot complete a pending native discovery call', async () => {
  for (const role of ['user', 'assistant']) {
    const model = await startFictionalOpenAiModel({ noteRecall: true, noteRecallDiscovery: true });
    try {
      await completion(model, [discoveryPrompt], discoveryTools);
      const id = model.requests.at(-1).issuedToolCallId;
      await completion(model, [discoveryPrompt, { ...returned(id, [candidate]), role }], discoveryTools);
      assert.equal(model.requests.at(-1).completedCurrentTool, false);
      assert.equal(model.requests.at(-1).recallCatalogMatched, false);
      assert.deepEqual(model.recallResults, []);
    } finally { await model.close(); }
  }
});
