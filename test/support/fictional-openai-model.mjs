import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { producerIntakePlanDigest } from '../../src/open-loops/producer-intake-plan.mjs';

export const fictionalAccountedEmailBinding = `sha256:${'a'.repeat(64)}`;
export const fictionalAccountedEmailSourceNamespace = `microsoft-graph:${fictionalAccountedEmailBinding}`;
export const fictionalAccountedEmailRawId = 'fictional-real-host-mixed-message';
export const fictionalAccountedEmailSourceId = `namespaced:v1:sha256:${createHash('sha256').update(JSON.stringify([fictionalAccountedEmailSourceNamespace, fictionalAccountedEmailRawId])).digest('hex')}`;
export const fictionalAccountedEmailAcceptedExtraction = { schemaVersion: 1, proposedTopic: 'Fictional Native Journey', notePath: 'Inbox/fictional-real-host-mixed-email.md', knowledgeMarkdown: '# Fictional retained real-host reference\n', knowledgeOutcomeId: 'real-host-reference', obligations: [{ obligationId: 'real-host-choice', title: 'Choose fictional real-host delivery window', provenance: 'inferred', classification: 'decision' }, { obligationId: 'real-host-payment', title: 'Pay fictional real-host invoice', provenance: 'explicit', obligationKind: 'payment' }, { obligationId: 'real-host-reply', title: 'Reply with fictional real-host reference', provenance: 'explicit' }] };
export const fictionalAccountedEmailPlan = retainedNoteRevision => ({ schemaVersion: 1, purpose: 'command-center-producer-intake', runId: 'fictional-real-host-original', sourceKind: 'email', sourceNamespace: fictionalAccountedEmailSourceNamespace,
  scope: { accountBinding: fictionalAccountedEmailBinding, folders: ['inbox'], sinceUtc: '2026-09-21T00:00:00.000Z', beforeUtc: '2026-09-22T00:00:00.000Z', maxMessages: 50, batchKind: 'bounded' }, processorVersion: 'fictional-real-host-processor-v1', nextExpectedAt: '2026-09-23T04:02:00.000Z',
  enumeration: { scope: 'complete', scannedCount: 1, remainingCount: 0, failedReadCount: 0, scanCapReached: false }, records: [{ schemaVersion: 1, sourceExternalId: fictionalAccountedEmailRawId, sourceVersion: 'email-change-key-real-host-52', checkpoint: 'page-1:fictional-real-host-mixed-message', retainedNoteRevision, acceptedExtraction: fictionalAccountedEmailAcceptedExtraction }] });

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
}

function latestUserMessage(messages) {
  return [...messages].reverse().find((message) => message?.role === 'user') ?? null;
}

function currentUserText(messages) {
  // Native serializes its hidden runtime context as an additional user record.
  // Skip only that complete carrier, never an arbitrary newer user or old turn.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'system') continue;
    if (message?.role !== 'user') return '';
    const content = message.content;
    const singleText = typeof content === 'string' ? content
      : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
        && typeof content[0].text === 'string' ? content[0].text : null;
    if (singleText?.startsWith('<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\n')
      && singleText.endsWith('\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>')) continue;
    if (singleText?.startsWith('OpenClaw runtime context:\n') && singleText.endsWith('\nEnd OpenClaw runtime context.')) continue;
    return typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
  }
  return '';
}

function currentTurnToolResultId(messages, pendingToolCalls) {
  // The host may append its normalized current-user record after the provider
  // tool result. Match an exact outstanding ID across the transcript first:
  // completed calls are removed immediately, so a historic result cannot
  // satisfy a new call.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const id = typeof message?.tool_call_id === 'string' ? message.tool_call_id
      : typeof message?.toolCallId === 'string' ? message.toolCallId : null;
    if (message?.role === 'tool' && id && pendingToolCalls.has(id)) return id;
  }
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') { latestUserIndex = index; break; }
  }
  for (let index = messages.length - 1; index > latestUserIndex; index -= 1) {
    const message = messages[index];
    const id = typeof message?.tool_call_id === 'string' ? message.tool_call_id
      : typeof message?.toolCallId === 'string' ? message.toolCallId : null;
    // The pinned host's OpenAI-compatible transcript occasionally omits the
    // provider call id on a tool-result message. It is still safe to complete
    // only when that result is after the current user turn and exactly one
    // fixture call remains pending; a historic result or two pending calls
    // never satisfies this fallback.
    if (message?.role === 'tool' && !id && pendingToolCalls.size === 1) return pendingToolCalls.values().next().value;
  }
  return null;
}

function toolResultStatus(message) {
  if (message?.role !== 'tool') return null;
  const match = JSON.stringify(message.content ?? null).match(/"status"\s*:\s*"(applied|reconciled|conflict|unknown|failed)"/u);
  return match?.[1] ?? null;
}

function mediaReference(message) {
  const match = JSON.stringify(message ?? null).match(/media:\/\/inbound\/[^"\\\s]+/u);
  return match?.[0] ?? null;
}

function newestUnusedMediaReference(messages, usedMediaReferences) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const reference = mediaReference(messages[index]);
    if (reference && !usedMediaReferences.has(reference)) return reference;
  }
  return null;
}

function discoveryRefusal(text) {
  return text?.trim() === 'command_center_discover_attention is not available in this turn. Do not retry command_center_discover_attention.'
    || text?.trim() === 'Tool command_center_discover_attention not found';
}

export function historyRefusedDiscovery(messages, callId) {
  const matches = messages.filter(message => message.role === 'toolResult' && message.toolCallId === callId);
  const [row] = matches;
  return Boolean(callId && matches.length === 1 && row.toolName === 'command_center_discover_attention'
    && (row.details == null || JSON.stringify(row.details) === '{}')
    && row.isError === true && Array.isArray(row.content) && row.content.length === 1
    && row.content[0].type === 'text' && discoveryRefusal(row.content[0].text));
}

function latestToolResultText(messages, callId) {
  const rows = [...messages].reverse();
  const message = callId ? rows.find(item => item?.role === 'tool' && (item.tool_call_id ?? item.toolCallId) === callId)
    ?? rows.find(item => item?.role === 'tool' && !item.tool_call_id && !item.toolCallId) : rows.find(item => item?.role === 'tool');
  if (!message) return null;
  return typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.map(part => part?.text ?? part?.content ?? '').join('') : '';
}

function latestToolResult(messages, callId) {
  const content = latestToolResultText(messages, callId);
  if (content === null) return null;
  try { return JSON.parse(content); } catch { return null; }
}

function taggedRecallResult(messages, callId) {
  const matches = messages.filter(row => row?.role === 'tool' && (row.tool_call_id ?? row.toolCallId) === callId);
  return matches.length === 1 ? latestToolResult(matches) : null;
}

function isCitedMemoryHit(hit) {
  if (hit?.source !== 'memory' || typeof hit.path !== 'string' || !hit.path || typeof hit.snippet !== 'string'
    || !Number.isSafeInteger(hit.startLine) || hit.startLine < 1 || !Number.isSafeInteger(hit.endLine) || hit.endLine < hit.startLine) return false;
  const lines = hit.startLine === hit.endLine ? `#L${hit.startLine}` : `#L${hit.startLine}-L${hit.endLine}`;
  const [text, source, ...extra] = hit.snippet.split('\n\nSource: ');
  return Boolean(text.trim()) && !extra.length && hit.citation === hit.path + lines && source === hit.citation;
}

function transcriptShape(messages) {
  return messages.slice(-12).map((message) => Object.freeze({
    role: typeof message?.role === 'string' ? message.role : null,
    toolCallId: typeof message?.tool_call_id === 'string' ? message.tool_call_id
      : typeof message?.toolCallId === 'string' ? message.toolCallId : null,
    assistantToolCallIds: Array.isArray(message?.tool_calls)
      ? message.tool_calls.map((call) => typeof call?.id === 'string' ? call.id : null).filter(Boolean)
      : [],
    contentKind: Array.isArray(message?.content) ? 'array' : message?.content === null ? 'null' : typeof message?.content,
    contentPartTypes: Array.isArray(message?.content)
      ? message.content.map((part) => typeof part?.type === 'string' ? part.type : null).filter(Boolean)
      : [],
    contentHasManagedMedia: /media:\/\/inbound\//u.test(JSON.stringify(message?.content ?? null)),
    attachmentCount: Array.isArray(message?.attachments) ? message.attachments.length : 0
  }));
}

function completionChunk({ id, model, delta, finishReason = null }) {
  return { id, object: 'chat.completion.chunk', created: 1_789_000_000, model, choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

function stableToolCallId(id) {
  // The host's native OpenAI-compatible transcript normalizes provider call
  // identifiers. Emit the portable subset from the outset so the fictional
  // provider can bind only the exact current returned result.
  return `callfixture${String(id).replace(/[^a-z0-9]/giu, '')}`;
}

function toolCall({ id, model, name, arguments: input }) {
  return [
    completionChunk({ id, model, delta: { role: 'assistant', tool_calls: [{ index: 0, id: stableToolCallId(id), type: 'function', function: { name, arguments: JSON.stringify(input) } }] } }),
    completionChunk({ id, model, delta: {}, finishReason: 'tool_calls' })
  ];
}

function textCompletion({ id, model, text }) {
  return [
    completionChunk({ id, model, delta: { role: 'assistant', content: text } }),
    completionChunk({ id, model, delta: {}, finishReason: 'stop' })
  ];
}

// The host may add normalized user/context records after the worker prompt.
function isWorkboardWorkerPrompt(messages) {
  const texts = messages.filter(message => message?.role === 'user').map(message => (
    typeof message.content === 'string' ? message.content
      : Array.isArray(message.content) ? message.content.map(part => part?.text ?? '').join('\n') : ''
  ));
  return texts.some(text => text.includes('Work on this OpenClaw Workboard card:'))
    && texts.some(text => text.includes('## Worker protocol'));
}

const noNoteReply = 'Fictional native Chat reply without a Note change.';

/** A loopback-only OpenAI-compatible model for fictional host acceptance. */
export async function startFictionalOpenAiModel({ chatHandoffOnly = false, firstTurnFinal = false, noteRecall = false, noteRecallDiscovery = false, memoryCollection = false, firstTurnFinalText = noNoteReply, completeWorkboardResult, attentionPlan, attentionAuthorityProbe, attentionDelivery, attentionDiscovery = false } = {}) {
  const requests = [];
  const recallResults = [];
  const attentionPlanResults = [];
  const attentionAuthorityResults = [];
  const attentionDiscoveryResults = [];
  const attentionDiscoveryRefusals = [];
  let expectedReminder;
  const rejectedReminders = [];
  const ingress = [];
  const pendingToolCalls = new Set();
  const pendingToolActions = new Map();
  const pendingRecallTargets = new Map();
  const usedMediaReferences = new Set();
  const accounted = { phaseOneStep: 0, phaseTwoStep: 0, resolved: null, saved: null, captured: null, clarification: null };
  let sequence = 0;
  let initialTurnCompleted = false;
  let nextAttentionOrganization;
  let nextAttentionNotification;
  let nextAttentionDiscovery;
  let lastOfferedDiscoveryKind;
  const server = createServer(async (request, response) => {
    ingress.push(Object.freeze({ method: request.method ?? null, path: request.url ?? null }));
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404); response.end(); return; }
    let body;
    try { body = await readJson(request); }
    catch { response.writeHead(400); response.end(JSON.stringify({ error: { message: 'Invalid fictional request.' } })); return; }
    const id = `fictional-${++sequence}`;
    const model = typeof body.model === 'string' ? body.model : 'fixture-model';
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const tools = new Set((Array.isArray(body.tools) ? body.tools : []).map(entry => entry?.function?.name).filter(value => typeof value === 'string'));
    const currentMessage = messages.at(-1) ?? null;
    const currentToolResultId = currentTurnToolResultId(messages, pendingToolCalls);
    const completedToolAction = currentToolResultId === null ? null : pendingToolActions.get(currentToolResultId) ?? null;
    const completedRecallTarget = pendingRecallTargets.get(currentToolResultId);
    const completedCurrentTool = currentToolResultId !== null && pendingToolCalls.delete(currentToolResultId);
    if (completedCurrentTool) { pendingToolActions.delete(currentToolResultId); pendingRecallTargets.delete(currentToolResultId); }
    // Native Chat appends a normalized current-user record after the original
    // attachment-bearing record. Select the newest unconsumed managed reference
    // rather than assuming that the last user record carries every attachment.
    const mediaRef = newestUnusedMediaReference(messages, usedMediaReferences);
    // The real-host journey needs one settled native turn whose normal
    // completion schedules catch-up work, followed by a separate turn that
    // writes a Note. Keep that distinction explicit in the test-only model;
    // production tool selection remains entirely host/model owned.
    const noNoteFixtureTurn = currentUserText(messages).includes('[fixture:no-note]');
    const serializedMessages = JSON.stringify(messages);
    // The native scheduler can supply its prompt outside the final user record.
    // Match only the exact synthetic card armed for this run and consume it
    // before replying, so retained prompts cannot trigger another notice.
    const isAttentionReminder = attentionDelivery && expectedReminder &&
      serializedMessages.includes(`${attentionDelivery.eventText} Card ID ${expectedReminder.loopId}.`);
    const reminder = isAttentionReminder ? expectedReminder : undefined;
    if (reminder) expectedReminder = undefined;
    if (reminder?.outcome === 'failed') {
      rejectedReminders.push(reminder.loopId);
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Fictional reminder provider failure.' } }));
      return;
    }
    const savingsReviewWake = serializedMessages.includes('Savings Review is due. Open Savings reviews in the Command Center dashboard or Planner.');
    const isolatedClarificationProposal = tools.size === 0 && serializedMessages.includes('acceptedObligation') && serializedMessages.includes('userWords');
    const captureFixtureTurn = serializedMessages.includes('[fixture:capture-laundry]');
    const vagueFixtureTurn = serializedMessages.includes('[fixture:capture-vague]');
    const accountedPhaseOne = serializedMessages.includes('[fixture:accounted-mixed-email-phase-1]');
    const accountedPhaseTwo = serializedMessages.includes('[fixture:accounted-mixed-email-phase-2]');
    const targetedMatch = serializedMessages.match(/\[fixture:targeted-clarification:([A-Za-z0-9_-]+)\]/u);
    const targeted = targetedMatch ? JSON.parse(Buffer.from(targetedMatch[1], 'base64url').toString('utf8')) : null;
    const recallFixtureTurn = noteRecall && currentUserText(messages).includes('[fixture:notes-recall]');
    const workboardWorkerPrompt = completeWorkboardResult ? isWorkboardWorkerPrompt(messages) : false;
    if (completedCurrentTool && (accountedPhaseOne || accountedPhaseTwo || targeted)) {
      const result = latestToolResult(messages);
      if (completedToolAction === 'command_center_get_intake_source_account') accounted.loaded = result;
      if (completedToolAction === 'command_center_resolve_source_topic') accounted.resolved = result;
      if (completedToolAction === 'command_center_save_source_note') accounted.saved = result;
      if (completedToolAction === 'command_center_capture_source_commitment') accounted.captured = result;
      if (completedToolAction === 'command_center_get_pending_clarification') accounted.clarification = result;
    }
    const source = { sourceKind: 'email', sourceExternalId: fictionalAccountedEmailSourceId, sourceVersion: 'email-change-key-real-host-52' };
    const acceptedExtraction = fictionalAccountedEmailAcceptedExtraction;
    let frames;
    let action = 'final';
    let workboardCatalogMatches = null;
    let recallCatalogTarget;
    let recallCatalogMatched = false;
    let recallCatalogResultVerified = false;
    let recallCatalogCandidateCount = null;
    let recallCatalogOtherCommandCenterCount = null;
    const recallContinuation = completedCurrentTool && (completedToolAction === 'command_center_recall_topic_notes'
      || (noteRecallDiscovery && ['tool_search', 'tool_call', 'dispatch_action'].includes(completedToolAction)));
    // The terminal fixture turn can arrive with a host-normalized transcript
    // envelope. Locate its synthetic marker in the submitted messages.
    const fictionalOutcome = attentionPlan && /\[fixture:attention-outcome:([a-f0-9]{64})\]/u.exec(serializedMessages);
    const discovery = nextAttentionDiscovery;
    nextAttentionDiscovery = undefined;
    const discoveryKind = attentionDiscovery && (discovery?.kind ??
      /\[fixture:attention-discovery:(topics|notes|plans|cards)\]/u.exec(currentUserText(messages))?.[1]);
    if (memoryCollection && (currentUserText(messages).includes('[fixture:collection]') || completedCurrentTool)) {
      const args = { query: 'Larkspur', corpus: 'memory' };
      const result = completedCurrentTool && taggedRecallResult(messages, currentToolResultId);
      const hits = result?.results;
      if (!completedCurrentTool && tools.has('memory_search')) {
        action = 'collection-search';
        frames = toolCall({ id, model, name: 'memory_search', arguments: args });
      } else if (!completedCurrentTool && tools.has('tool_search') && tools.has('dispatch_action')) {
        action = 'collection-discovery';
        frames = toolCall({ id, model, name: 'tool_search', arguments: { query: 'memory_search', limit: 8 } });
      } else if (completedToolAction === 'tool_search' && Array.isArray(result)) {
        const matches = result.filter(row => row?.name === 'memory_search' && row.source === 'openclaw'
          && row.sourceName === 'memory-core' && typeof row.id === 'string' && row.id.trim());
        if (matches.length === 1 && tools.has('dispatch_action')) {
          action = 'collection-search';
          frames = toolCall({ id, model, name: 'dispatch_action', arguments: { id: matches[0].id, args } });
        }
      } else if (['memory_search', 'dispatch_action'].includes(completedToolAction)
        && !result?.disabled && !result?.stale && !result?.partial && !result?.warning && !result?.action
        && Array.isArray(hits) && hits.length && hits.every(isCitedMemoryHit)) {
        recallResults.push(result);
        const text = hits.map(hit => hit.snippet).join('\n\n');
        frames = textCompletion({ id, model, text });
      }
      frames ??= textCompletion({ id, model, text: 'Fictional collection unavailable.' });
    } else if (chatHandoffOnly) {
      // Provider calls can precede the dock send. This isolated journey checks
      // the accepted Gateway messages, independent of model request order.
      frames = textCompletion({ id, model, text: noNoteReply });
    } else if (reminder) {
      action = 'attention-reminder-delivery';
      frames = textCompletion({ id, model, text: attentionDelivery.reply });
    } else if (nextAttentionOrganization) {
      action = 'attention-organization';
      frames = textCompletion({ id, model, text: `Fictional batch ready.\n\n\`\`\`attention-organization\n${JSON.stringify(nextAttentionOrganization)}\n\`\`\`` });
      nextAttentionOrganization = undefined;
    } else if (nextAttentionNotification) {
      action = 'attention-notification';
      frames = textCompletion({ id, model, text: `Fictional notification draft ready.\n\n\`\`\`attention-notification\n${JSON.stringify(nextAttentionNotification)}\n\`\`\`` });
      nextAttentionNotification = undefined;
    } else if (fictionalOutcome) {
      action = 'attention-outcome';
      const draft = { loopId: `open-loop:${fictionalOutcome[1]}`, report: { kind: 'checked-no-action', detail: 'The fictional owner confirmed no action was needed.' } };
      frames = textCompletion({ id, model, text: `Fictional outcome ready.\n\n\`\`\`attention-outcome\n${JSON.stringify(draft)}\n\`\`\`` });
    } else if (attentionAuthorityProbe && completedCurrentTool && completedToolAction === attentionAuthorityProbe) {
      attentionAuthorityResults.push(latestToolResult(messages, currentToolResultId));
      frames = textCompletion({ id, model, text: 'Fictional Attention authority probe finished.' });
    } else if (attentionDiscovery && completedCurrentTool && completedToolAction === 'command_center_discover_attention') {
      const result = latestToolResultText(messages, currentToolResultId);
      const exactResult = messages.some(message => message.role === 'tool'
        && (message.tool_call_id ?? message.toolCallId) === currentToolResultId);
      if (exactResult && discoveryRefusal(result)) {
        attentionDiscoveryRefusals.push(currentToolResultId);
        frames = textCompletion({ id, model, text: 'Fictional Attention tool unavailable.' });
      } else {
        attentionDiscoveryResults.push(latestToolResult(messages, currentToolResultId));
        frames = textCompletion({ id, model, text: 'Fictional Attention discovery finished.' });
      }
    } else if (discoveryKind && (tools.has('command_center_discover_attention') || discovery?.replay)) {
      if (tools.has('command_center_discover_attention')) lastOfferedDiscoveryKind = discoveryKind;
      action = 'attention-discovery';
      await discovery?.beforeTool?.();
      frames = toolCall({ id, model, name: 'command_center_discover_attention', arguments: { kind: discoveryKind } });
    } else if (attentionPlan && completedCurrentTool && completedToolAction === 'command_center_preview_attention_plan') {
      const result = latestToolResult(messages, currentToolResultId);
      attentionPlanResults.push(result);
        frames = textCompletion({ id, model, text: result?.status === 'draft-preview'
          ? `Fictional Attention draft ready.\n\n\`\`\`attention-plan\n${JSON.stringify(attentionPlan)}\n\`\`\`` : 'Fictional Attention draft unavailable.' });
    } else if (attentionPlan) {
      // This provider belongs to one dedicated acceptance turn. Native Chat can
      // normalize the user record, so select the exact advertised tool once.
      if (tools.has('command_center_preview_attention_plan') && !pendingToolCalls.size && !attentionPlanResults.length) {
        action = 'attention-preview';
        frames = toolCall({ id, model, name: 'command_center_preview_attention_plan', arguments: attentionPlan });
      } else if (tools.has(attentionAuthorityProbe) && !pendingToolCalls.size && attentionPlanResults[0]?.status === 'draft-preview' && !attentionAuthorityResults.length) {
        action = 'attention-authority';
        frames = toolCall({ id, model, name: attentionAuthorityProbe, arguments: {} });
      } else frames = textCompletion({ id, model, text: 'Fictional Attention tool unavailable.' });
    } else if (savingsReviewWake) {
      frames = textCompletion({ id, model, text: 'Fictional Savings Review reminder received.' });
    } else if (recallFixtureTurn || (noteRecall && recallContinuation)) {
      let result;
      if (completedCurrentTool && completedToolAction === 'command_center_recall_topic_notes') result = latestToolResult(messages, currentToolResultId);
      if (completedCurrentTool && completedRecallTarget) {
        const envelope = taggedRecallResult(messages, currentToolResultId);
        // The current dispatch_action exposes the target's content to the model.
        // Only accept a response to our exact, previously catalogued call.
        if (completedToolAction === 'dispatch_action') result = envelope;
        else if (completedToolAction === 'tool_call' && envelope?.tool?.id === completedRecallTarget.id && envelope.tool.name === 'command_center_recall_topic_notes'
          && envelope.tool.source === 'openclaw' && envelope.result?.isError !== true) {
          const content = envelope.result?.content;
          const text = Array.isArray(content) ? content.map(part => part?.type === 'text' ? part.text : '').join('') : null;
          try { result = JSON.parse(text); }
          catch { /* A failed or malformed native dispatch is not Note evidence. */ }
        }
        recallCatalogResultVerified = result?.schemaVersion === 1 && ['current-topic-notes', 'general-notes'].includes(result.selectionBasis)
          && ['available', 'partial', 'no-matches', 'unavailable'].includes(result.status)
          && Array.isArray(result.groups?.notes) && Array.isArray(result.groups?.conversations) && result.groups.conversations.length === 0;
        if (!recallCatalogResultVerified) result = undefined;
      }
      if (result) {
        recallResults.push(result);
        const items = result?.groups?.notes ?? [];
        // The controlled provider formats an ordinary supported root-path link
        // from the ACTUAL tool result. This is fixture routing evidence, not a
        // production model or arbitrary-base-path formatting guarantee.
        const text = items.map(item => {
          if (item.originals?.length) return item.originals.map(file => '[' + file.path + '](' + file.url + ')').join('\n');
          const target = item.navigation;
          const params = new URLSearchParams({ plugin: 'command-center', id: 'topic', 'p.topicId': target.topicId,
            'p.sourceReferenceId': target.referenceId, 'p.sourcePath': target.path, 'p.evidenceSourceVersion': target.observedRevision });
          return `${item.excerpt}\n[Source: ${target.path}](/plugin?${params})`;
        }).join('\n\n') || 'Fictional recall unavailable.';
        frames = textCompletion({ id, model, text });
      } else if (noteRecallDiscovery) {
        const dispatcher = ['dispatch_action', 'tool_call'].find(name => tools.has(name));
        if (completedCurrentTool && completedToolAction === 'tool_search') {
          const candidates = taggedRecallResult(messages, currentToolResultId);
          recallCatalogCandidateCount = Array.isArray(candidates) ? candidates.length : null;
          const matches = Array.isArray(candidates) ? candidates.filter(candidate => candidate?.name === 'command_center_recall_topic_notes'
            && candidate.source === 'openclaw' && candidate.sourceName === 'command-center' && typeof candidate.id === 'string' && candidate.id.trim()) : [];
          recallCatalogOtherCommandCenterCount = Array.isArray(candidates) ? candidates.filter(candidate => candidate?.sourceName === 'command-center'
            && candidate.name !== 'command_center_recall_topic_notes').length : null;
          if (matches.length === 1 && dispatcher) {
            recallCatalogTarget = matches[0]; recallCatalogMatched = true; action = 'recall-call';
            frames = toolCall({ id, model, name: dispatcher, arguments: { id: recallCatalogTarget.id, args: serializedMessages.includes('[fixture:print]') ?
              { query: 'Which tiling guides should I print for the contractor?', limit: 15 } : { query: 'alpha' } } });
          } else frames = textCompletion({ id, model, text: 'Fictional authorized Recall catalog entry unavailable.' });
        } else if (completedCurrentTool) frames = textCompletion({ id, model, text: 'Fictional Recall catalog dispatch unavailable.' });
        else if (tools.has('tool_search') && dispatcher && !tools.has('command_center_recall_topic_notes')) {
          action = 'recall-search'; frames = toolCall({ id, model, name: 'tool_search', arguments: { query: 'command_center_recall_topic_notes', limit: 8 } });
        } else frames = textCompletion({ id, model, text: 'Fictional default Recall discovery controls unavailable.' });
      } else if (tools.has('command_center_recall_topic_notes')) {
        action = 'recall'; frames = toolCall({ id, model, name: 'command_center_recall_topic_notes', arguments: { query: 'alpha' } });
      } else frames = textCompletion({ id, model, text: 'Fictional recall tool not registered.' });
    } else if (isolatedClarificationProposal) {
      const content = latestUserMessage(messages)?.content;
      const words = JSON.parse(typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text ?? '').join('') : 'null')?.userWords;
      if (typeof words !== 'string') throw new Error('Fictional isolated clarification lacks the saved words.');
      const proposal = words === 'I paid the fictional invoice in full. Keep this statement on this bill only.'
        ? { outcome: 'clear', paymentState: 'paid', evidenceQuote: words }
        : { outcome: 'ambiguous' };
      frames = textCompletion({ id, model, text: JSON.stringify(proposal) });
    } else if (targeted && completedToolAction === 'command_center_get_pending_clarification') {
      const context = accounted.clarification;
      if (context?.status !== 'pending' || context.clarificationObservationId !== targeted.clarificationObservationId)
        throw new Error(`Fictional targeted clarification context mismatch: ${JSON.stringify({ status: context?.status ?? null,
          observationMatches: context?.clarificationObservationId === targeted.clarificationObservationId,
          resultKeys: context && typeof context === 'object' ? Object.keys(context) : [] })}`);
      action = 'targeted-interpret';
      frames = toolCall({ id, model, name: 'command_center_interpret_clarification', arguments: {
        ...targeted, processorVersion: context.processorVersion, outcome: 'clear', paymentState: 'paid'
      } });
    } else if (targeted && !completedCurrentTool) {
      action = 'targeted-load';
      frames = toolCall({ id, model, name: 'command_center_get_pending_clarification', arguments: {
        loopId: targeted.loopId, expectedRevision: targeted.expectedRevision
      } });
    } else if (accountedPhaseOne && accounted.phaseOneStep <= 6) {
      const step = accounted.phaseOneStep++;
      if (step === 0) { action = 'accounted-resolve'; frames = toolCall({ id, model, name: 'command_center_resolve_source_topic', arguments: { topicName: acceptedExtraction.proposedTopic } }); }
      else if (step === 1) { action = 'accounted-save'; frames = toolCall({ id, model, name: 'command_center_save_source_note', arguments: { topicId: accounted.resolved?.topicId, noteFolderReferenceId: accounted.resolved?.noteFolderReferenceId, ...source, path: acceptedExtraction.notePath, markdown: acceptedExtraction.knowledgeMarkdown } }); }
      else if (step === 2) { action = 'accounted-plan'; frames = toolCall({ id, model, name: 'command_center_plan_intake_source', arguments: { ...source, checkpoint: 'page-1:fictional-real-host-mixed-message', observedAt: '2026-09-22T04:00:00.000Z', processorVersion: 'fictional-real-host-processor-v1', retainedNoteRevision: accounted.saved?.revision, acceptedExtraction, outcomes: [{ outcomeId: 'real-host-choice', kind: 'decision' }, { outcomeId: 'real-host-payment', kind: 'obligation' }, { outcomeId: 'real-host-reply', kind: 'obligation' }, { outcomeId: 'real-host-reference', kind: 'information' }], enumeration: { scope: 'complete', scannedCount: 1, remainingCount: 0, failedReadCount: 0, scanCapReached: false } } }); }
      else if (step === 3) { action = 'accounted-outcome-reference'; frames = toolCall({ id, model, name: 'command_center_record_intake_outcome', arguments: { ...source, outcomeId: 'real-host-reference', kind: 'information', status: 'quiet', summary: 'Retain fictional real-host reference', topicId: accounted.resolved?.topicId, sourceReferenceId: accounted.saved?.sourceReferenceId, sourcePath: accounted.saved?.path, sourceReferenceVersion: accounted.saved?.revision, recordedAt: '2026-09-22T04:00:05.000Z' } }); }
      else if (step === 4) { action = 'accounted-capture-choice'; frames = toolCall({ id, model, name: 'command_center_capture_source_commitment', arguments: { topicId: accounted.resolved?.topicId, ...source, sourceReferenceId: accounted.saved?.sourceReferenceId, sourcePath: accounted.saved?.path, sourceReferenceVersion: accounted.saved?.revision, title: 'Choose fictional real-host delivery window', obligationId: 'real-host-choice', provenance: 'inferred' } }); }
      else if (step === 5) { action = 'accounted-outcome-choice'; frames = toolCall({ id, model, name: 'command_center_record_intake_outcome', arguments: { ...source, outcomeId: 'real-host-choice', kind: 'decision', status: 'pending-decision', summary: 'Choose fictional real-host delivery window', loopId: accounted.captured?.loopId, recordedAt: '2026-09-22T04:00:10.000Z' } }); }
      else { const plan = fictionalAccountedEmailPlan(accounted.saved?.revision); action = 'accounted-receipt-pending'; frames = toolCall({ id, model, name: 'command_center_record_intake_receipt', arguments: { sourceKind: 'email', runId: plan.runId, planDigest: producerIntakePlanDigest(plan), checkpoint: 'start', status: 'pending', observedAt: '2026-09-22T04:00:11.000Z', nextExpectedAt: plan.nextExpectedAt, processedCount: 0, actionableCount: 0, noteCount: 0, scope: plan.scope, enumeration: plan.enumeration } }); }
    } else if (accountedPhaseTwo && accounted.phaseTwoStep <= 6) {
      const step = accounted.phaseTwoStep++;
      const durableExtraction = accounted.loaded?.acceptedExtraction;
      const durableOutcomes = Array.isArray(accounted.loaded?.outcomes) ? accounted.loaded.outcomes : [];
      const durableOutcome = outcomeId => durableOutcomes.find(outcome => outcome.outcomeId === outcomeId);
      const retained = durableOutcome('real-host-reference');
      if (step === 0 || step === 6) { action = step === 0 ? 'accounted-load' : 'accounted-load-final'; frames = toolCall({ id, model, name: 'command_center_get_intake_source_account', arguments: source }); }
      else if (step === 1 || step === 3) { const payment = step === 1; const obligation = durableExtraction?.obligations?.find(item => item.obligationId === (payment ? 'real-host-payment' : 'real-host-reply')); action = payment ? 'accounted-capture-payment' : 'accounted-capture-reply'; frames = toolCall({ id, model, name: 'command_center_capture_source_commitment', arguments: { ...obligation, classification: undefined, topicId: retained?.topicId, ...source, sourceReferenceId: retained?.sourceReferenceId, sourcePath: retained?.sourcePath, sourceReferenceVersion: retained?.sourceReferenceVersion } }); }
      else if (step === 2 || step === 4) { const payment = step === 2; const outcome = durableOutcome(payment ? 'real-host-payment' : 'real-host-reply'); const obligation = durableExtraction?.obligations?.find(item => item.obligationId === outcome?.outcomeId); action = payment ? 'accounted-outcome-payment' : 'accounted-outcome-reply'; frames = toolCall({ id, model, name: 'command_center_record_intake_outcome', arguments: { ...source, outcomeId: outcome?.outcomeId, kind: outcome?.kind, status: 'applied', summary: obligation?.title, loopId: accounted.captured?.loopId, recordedAt: payment ? '2026-09-22T04:01:10.000Z' : '2026-09-22T04:01:20.000Z' } }); }
      else { action = 'accounted-receipt'; frames = toolCall({ id, model, name: 'command_center_record_intake_receipt', arguments: { sourceKind: 'email', runId: 'fictional-real-host-resume', checkpoint: 'page-1:fictional-real-host-mixed-message', status: 'healthy-processed', observedAt: '2026-09-22T04:02:00.000Z', lastSuccessfulAt: '2026-09-22T04:02:00.000Z', nextExpectedAt: '2026-09-23T04:02:00.000Z', processedCount: 1, actionableCount: 2, noteCount: 0, scope: { accountBinding: fictionalAccountedEmailBinding, folders: ['inbox'], sinceUtc: '2026-09-21T00:00:00.000Z', beforeUtc: '2026-09-22T00:00:00.000Z', maxMessages: 50, batchKind: 'bounded' }, enumeration: { scope: 'complete', scannedCount: 1, remainingCount: 0, failedReadCount: 0, scanCapReached: false } } }); }
    } else if (workboardWorkerPrompt) {
      const directTool = 'workboard_complete';
      const dispatchTool = 'dispatch_action';
      const direct = tools.has(directTool);
      const submitted = completedCurrentTool && [directTool, dispatchTool].includes(completedToolAction);
      const lookup = completedCurrentTool && completedToolAction === 'tool_search';
      const candidates = lookup ? latestToolResult(messages, currentToolResultId) : null;
      const matches = Array.isArray(candidates) ? candidates.filter(candidate =>
        candidate?.name === directTool && candidate.source === 'openclaw'
        && candidate.sourceName === 'workboard' && typeof candidate.id === 'string' && candidate.id.trim()) : [];
      if (lookup) workboardCatalogMatches = matches.length;
      if (submitted) {
        frames = textCompletion({ id, model, text: 'Fictional Workboard result sent for review.' });
      } else if (direct || (matches.length === 1 && tools.has(dispatchTool))) {
        let input;
        try {
          input = await completeWorkboardResult();
          if (!input) throw new Error('Missing fixture result');
        } catch {
          response.writeHead(400);
          response.end(JSON.stringify({ error: { message: 'The exact fictional Workboard run did not become ready.' } }));
          return;
        }
        action = 'workboard-result';
        frames = toolCall({ id, model, ...(direct
          ? { name: directTool, arguments: input }
          : { name: dispatchTool, arguments: { id: matches[0].id, args: input } }) });
      } else if (!completedCurrentTool && tools.has('tool_search') && tools.has(dispatchTool)) {
        action = 'workboard-search';
        frames = toolCall({ id, model, name: 'tool_search', arguments: { query: directTool, limit: 8 } });
      } else {
        frames = textCompletion({ id, model, text: 'Fictional authorized Workboard completion tool unavailable.' });
      }
    } else if (completedCurrentTool) {
      frames = textCompletion({ id, model, text: 'Fictional native tool action completed.' });
    } else if (firstTurnFinal && !initialTurnCompleted) {
      // The native Chat transport may normalize user content before it reaches
      // an OpenAI-compatible provider. This journey needs one explicit
      // tool-free settled turn before it exercises the two granted tools.
      initialTurnCompleted = true;
      frames = textCompletion({ id, model, text: firstTurnFinalText });
    } else if (noNoteFixtureTurn) {
      frames = textCompletion({ id, model, text: noNoteReply });
    } else if (mediaRef && tools.has('command_center_file_topic_attachment')) {
      action = 'file'; frames = toolCall({ id, model, name: 'command_center_file_topic_attachment', arguments: { mediaRef } });
    } else if ((captureFixtureTurn || vagueFixtureTurn) && tools.has('command_center_capture_commitment')) {
      action = 'capture';
      frames = toolCall({ id, model, name: 'command_center_capture_commitment', arguments: vagueFixtureTurn
        ? { title: 'Maybe explore utility-room ideas', obligationId: 'utility-room-ideas', provenance: 'idea', confidence: 0.55 }
        : { title: 'Research laundry storage', obligationId: 'laundry-storage-research', provenance: 'explicit', importance: 'normal', importanceOrigin: 'processing', effortMinutes: 30, contexts: ['home'] } });
    } else if (tools.has('command_center_update_working_note')) {
      action = 'maintain';
      frames = toolCall({ id, model, name: 'command_center_update_working_note', arguments: { path: 'Overview.md', text: '# Fictional Native Journey\n- Native working Note update from an isolated fictional model.\n' } });
    } else {
      frames = textCompletion({ id, model, text: 'Fictional native Chat reply.' });
    }
    const issuedTool = frames[0]?.choices?.[0]?.delta?.tool_calls?.[0];
    const issuedToolCallId = issuedTool ? stableToolCallId(id) : null;
    if (issuedToolCallId) { pendingToolCalls.add(issuedToolCallId); pendingToolActions.set(issuedToolCallId, issuedTool.function.name); }
    if (issuedToolCallId && recallCatalogTarget) pendingRecallTargets.set(issuedToolCallId, { id: recallCatalogTarget.id });
    if (action === 'file' && mediaRef) usedMediaReferences.add(mediaRef);
    requests.push(Object.freeze({ id, action, savingsReviewWake, recallCatalogMatched, recallCatalogResultVerified, recallCatalogCandidateCount, recallCatalogOtherCommandCenterCount,
      isolatedClarificationProposal, workboardWorkerPrompt, workboardCatalogMatches, mediaRef, tools: [...tools].sort(), messageCount: messages.length, currentRole: currentMessage?.role ?? null, currentToolResultId, currentToolStatus: toolResultStatus(currentMessage), completedCurrentTool, issuedToolCallId, transcriptShape: transcriptShape(messages), loadedProcessorVersion: accounted.loaded?.processorVersion ?? null, loadedOutcomeStatuses: accounted.loaded?.outcomes?.map(outcome => [outcome.outcomeId, outcome.status]) ?? [] }));
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port: 0 }, resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fictional model did not bind a loopback endpoint.');
  return Object.freeze({ baseUrl: `http://127.0.0.1:${address.port}/v1`, requests, ingress, recallResults, attentionPlanResults, attentionAuthorityResults,
    attentionDiscoveryResults, attentionDiscoveryRefusals, rejectedReminders,
    expectAttentionReminder(loopId, outcome) { expectedReminder = { loopId, outcome }; },
    proposeAttentionOrganization(draft) { nextAttentionOrganization = draft; },
    proposeAttentionNotification(draft) { nextAttentionNotification = draft; },
    expectAttentionDiscovery(kind, beforeTool) { nextAttentionDiscovery = { kind, beforeTool }; },
    settleDiscoveryFromHistory(messages, callId) {
      if (pendingToolActions.get(callId) !== 'command_center_discover_attention'
        || !historyRefusedDiscovery(messages, callId) || !pendingToolCalls.delete(callId)) return false;
      pendingToolActions.delete(callId);
      attentionDiscoveryRefusals.push(callId);
      return true;
    },
    replayLastAttentionDiscovery() {
      if (!lastOfferedDiscoveryKind) throw new Error('No advertised discovery call to replay');
      nextAttentionDiscovery = { kind: lastOfferedDiscoveryKind, replay: true };
    },
    close: () => new Promise(resolve => server.close(resolve)) });
}
