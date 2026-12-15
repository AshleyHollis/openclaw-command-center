import { sourceError } from './errors.mjs';
import { effectiveSourceLocator } from './reference.mjs';

const owner = 'command-center';
// A promotion reserves the target at its original Topic revision. An older
// release receipt must never clear a later reservation for the same Session.
const claimRevision = value => value === owner ? -1
  : /^command-center:[0-9]+$/u.test(value) ? Number(value.slice(owner.length + 1)) : null;
const archived = entry => entry.archived === true || entry.archivedAt != null;

export async function patchConversation({ store, metadata, reference, state, action, assertCurrent, authority = assertCurrent, expectedArchive, expectedKey, revision }) {
  if (!store?.prepareSessionEntryPatch) throw sourceError('capability-unavailable', 'OpenClaw cannot safely update this conversation.');
  const sessionKey = effectiveSourceLocator(metadata, reference);
  if (expectedKey !== sessionKey) throw sourceError('conflict', 'The conversation location changed.');
  const sessionId = state.sessionId;
  const claim = action === 'protect' && !state.isPrimary ? owner + ':' + revision : owner;
  const verify = () => {
    assertCurrent();
    const latest = metadata.getSessionState(reference.referenceId);
    const source = metadata.getSourceReference(reference.referenceId);
    const topic = metadata.getTopic(reference.topicId);
    if (!sessionId || !source || source.sourceSystem !== 'openclaw' || source.sourceKind !== 'session' ||
        source.topicId !== reference.topicId || effectiveSourceLocator(metadata, source) !== sessionKey ||
        topic?.lifecycle !== 'active' || topic.paraCategory === 'archive' ||
        (action === 'protect' && !state.isPrimary && topic.revision !== revision) ||
        latest?.sessionId !== sessionId || latest.status !== state.status || latest.isPrimary !== state.isPrimary ||
        (action === 'release' && latest.isPrimary)) throw sourceError('conflict', 'The conversation changed. Refresh the Topic.');
  };
  verify();
  const protect = action === 'protect' || (action === 'restore' && state.isPrimary);
  const result = await store.prepareSessionEntryPatch({
    agentId: 'main', sessionKey, authority: { kind: 'host', assertCurrent: authority }, preserveActivity: true, requireWriteSuccess: true,
    prepare(entry, { existingEntry }) {
      verify();
      const held = entry.lifecycleProtection;
      if (!existingEntry || entry.sessionId !== sessionId || existingEntry.sessionId !== sessionId ||
          (held && (claimRevision(held.owner) === null || held.sessionKey !== sessionKey || held.sessionId !== sessionId))) {
        throw sourceError('source-recovery', 'Verify the exact conversation and its owner in OpenClaw.');
      }
      if (action !== 'release' && entry.sendPolicy === 'deny') throw sourceError('read-only', 'Chat access is disabled for this conversation.');
      if (action === 'restore' && (!Number.isSafeInteger(expectedArchive) || entry.archivedAt !== expectedArchive)) {
        throw sourceError('conflict', 'Archive state changed. Refresh before restoring.');
      }
      if (action === 'protect' && !state.isPrimary && held && claimRevision(held.owner) > revision) {
        throw sourceError('conflict', 'A newer change owns this protection.');
      }
      if (action === 'protect' && archived(entry)) throw sourceError('conflict', 'Restore the archived conversation first.');
      if (action === 'release') {
        if (!Number.isSafeInteger(revision) || (held && claimRevision(held.owner) > revision)) throw sourceError('conflict', 'Another change owns this protection.');
        return { lifecycleProtection: undefined };
      }
      return {
        ...(action === 'restore' ? { archivedAt: undefined, archivedBy: undefined, archiveReason: undefined } : {}),
        ...(protect ? { lifecycleProtection: { owner: claim, sessionKey, sessionId } } : {})
      };
    }
  });
  verify();
  const held = result?.lifecycleProtection;
  if (result?.sessionId !== sessionId || (action !== 'release' && archived(result)) ||
      (protect && (held?.owner !== claim || held.sessionKey !== sessionKey || held.sessionId !== sessionId)) ||
      (action === 'release' && held)) throw sourceError('source-recovery', 'OpenClaw did not confirm the conversation update. Refresh before retrying.');
}

function admissionError(error) {
  return error instanceof Error && error.name === 'AgentDatabaseAdmissionError';
}

// Reads can be admitted before writable inspection finishes. Share one
// startup budget across the inventory and all unprotected Main sessions.
function startupAdmission(assertCurrent) {
  const deadline = performance.now() + 30_000;
  let waits = 0;
  let pending;
  function check() {
    assertCurrent();
    if (pending && performance.now() >= deadline) throw pending;
  }
  async function run(operation) {
    let prepared = false;
    const preparing = () => { prepared = true; check(); };
    for (;;) {
      check();
      let result;
      try {
        result = await operation(preparing);
      } catch (error) {
        assertCurrent();
        if (prepared || !admissionError(error) || error.refusal?.agentId !== 'main' ||
            error.refusal.code !== 'agent-database-inspection-pending' || waits >= 120 ||
            performance.now() + 250 >= deadline) throw error;
        pending = error;
        waits++;
        await new Promise(resolve => setTimeout(resolve, 250));
        continue;
      }
      check();
      return result;
    }
  }
  return { run, check };
}

export async function protectTopicMains(metadata, store, assertCurrent, topics = metadata.listTopics()) {
  if (!store?.prepareSessionEntryPatch || !store.listSessionEntries) return topics.filter(row => row.lifecycle === 'active' && row.paraCategory !== 'archive').length;
  const admission = startupAdmission(assertCurrent);
  const rows = await admission.run(() => store.listSessionEntries({ agentId: 'main', readOnly: true }));
  assertCurrent();
  const entries = new Map(rows.map(row => [row.sessionKey, row.entry]));
  let failed = 0;
  for (const topic of topics) {
    if (topic.lifecycle !== 'active' || topic.paraCategory === 'archive') continue;
    // Only release an exact, journaled assignment after a completed promotion
    // or when a competing promotion has advanced the original Topic revision.
    for (const operation of metadata.listTopicOperations(topic.topicId)) {
      if (operation.operationKind !== 'topics.replace-primary-session' || !operation.intent.target) continue;
      const old = operation.state === 'applied' ? operation.intent.completion.primary
        : topic.revision > operation.intent.expectedRevision ? operation.intent.target : null;
      if (!old) continue;
      const reference = metadata.getSourceReference(old.referenceId);
      const state = metadata.getSessionState(old.referenceId);
      if (reference?.topicId !== topic.topicId || state?.isPrimary !== false || state.sessionId !== old.sessionId) continue;
      const expectedKey = operation.state === 'applied' ? operation.intent.oldKey : old.sessionKey;
      const entry = entries.get(expectedKey);
      const reserved = claimRevision(entry?.lifecycleProtection?.owner);
      const revision = operation.intent.expectedRevision;
      if (reserved === null || reserved > revision || entry.sessionId !== old.sessionId) continue;
      try { await patchConversation({ store, metadata, reference, state, action: 'release', assertCurrent, expectedKey, revision }); }
      catch (error) { assertCurrent(); if (admissionError(error)) throw error; failed++; }
    }
    const matches = metadata.listSourceReferences(topic.topicId).filter(ref => ref.sourceKind === 'session' &&
      ref.sourceSystem === 'openclaw' && metadata.getSessionState(ref.referenceId)?.isPrimary);
    if (matches.length !== 1) { failed++; continue; }
    const reference = matches[0];
    const state = metadata.getSessionState(reference.referenceId);
    const key = effectiveSourceLocator(metadata, reference);
    const entry = entries.get(key);
    if (!entry || entry.sessionId !== state.sessionId || archived(entry) || state.status !== 'open') { failed++; continue; }
    const held = entry.lifecycleProtection;
    if (claimRevision(held?.owner) !== null && held.sessionKey === key && held.sessionId === state.sessionId) continue;
    // The SDK must call prepare to obtain a patch. Once entered, even a
    // pending rejection could be a lost commit receipt. Never replay it.
    const verify = () => {
      admission.check();
      if (metadata.getTopic(topic.topicId)?.revision !== topic.revision) {
        throw sourceError('conflict', 'The Topic changed before Main protection.');
      }
    };
    try {
      await admission.run(preparing => patchConversation({
        metadata, reference, state, action: 'protect', assertCurrent: verify, expectedKey: key,
        store: {
          prepareSessionEntryPatch: request => store.prepareSessionEntryPatch({
            ...request,
            prepare(entry, context) {
              preparing();
              if (entry.lifecycleProtection) throw sourceError('conflict', 'Main protection changed.');
              return request.prepare(entry, context);
            }
          })
        }
      }));
    }
    catch (error) { assertCurrent(); if (admissionError(error)) throw error; failed++; }
  }
  return failed;
}
