const unwrap = value => value?.result ?? value;
const nonBlank = value => typeof value === 'string' && value.trim().length > 0;
const dated = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export async function readTopicAttention(host, topicId) {
  const result = unwrap(await host.request('command-center.v1.attention.list', { schemaVersion: 1, topicId }));
  if (result?.schemaVersion !== 1 || !Array.isArray(result.episodes) || !Array.isArray(result.inProgress)) {
    throw new Error('Topic Attention is unavailable.');
  }
  const seen = new Set();
  let partial = result.episodes.length === 100;
  const actions = result.episodes.filter(row => {
    if (row?.topicId !== topicId || row.state !== 'Active' || !nonBlank(row.episodeId)
        || !Array.isArray(row.actions) || seen.has(row.episodeId)) throw new Error('Topic Attention is incomplete.');
    seen.add(row.episodeId);
    if (row.sourceCapabilityId === 'topic-review' || !row.actions.some(action => nonBlank(action?.label))) return false;
    const exact = nonBlank(row.sourceReferenceId) && nonBlank(row.sourceRevision) && Number.isSafeInteger(row.revision);
    if (!exact) partial = true;
    return exact;
  });
  return { actions, partial, ongoing: result.inProgress.length > 0 };
}

export function topicAttentionLabel(episode) {
  return episode.diagnosis?.reason || episode.attentionReason || 'Attention item';
}

function renderOverview(root, controls, element) {
  const { info, chat, chatDestination, attentionStatus, review, recentStatus, changes } = controls;
  const start = element('div'); start.className = 'topic-overview-start';
  const resume = element('div'); resume.append(chat, chatDestination);
  const needs = element('section'); needs.append(element('h2', 'Needs you'), attentionStatus, review);
  const recent = element('section'); recent.append(element('h2', 'Recent changes'), recentStatus, changes);
  start.append(resume, needs); root.append(info, start, recent);
  return () => root.replaceChildren();
}

export function mountTopicOverview({ element, signal, chat, heading, onReview, onNote, onConversation, render = renderOverview }) {
  const root = element('section'); root.className = 'topic-overview'; root.setAttribute('aria-label', 'Topic overview');
  const chatDestination = element('p'); chatDestination.id = 'topic-continue-destination-' + crypto.randomUUID();
  chat.setAttribute('aria-describedby', chatDestination.id);
  const attentionStatus = element('p'); attentionStatus.setAttribute('role', 'status');
  attentionStatus.id = 'topic-attention-status-' + crypto.randomUUID();
  const review = element('button', 'Review action'); review.type = 'button'; review.hidden = true; review.setAttribute('aria-describedby', attentionStatus.id);
  const recentStatus = element('p'); recentStatus.setAttribute('role', 'status');
  const changes = element('ul');
  const info = element('p'); info.className = 'topic-overview-meta';
  const dispose = render(root, { info, chat, chatDestination, attentionStatus, review, recentStatus, changes }, element);
  let episode;
  let noteComplete;
  let conversationsComplete;
  let noteRows = [];
  let conversationRows = [];
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  const time = value => { const node = element('time', date.format(Date.parse(value))); node.dateTime = new Date(value).toISOString(); return node; };
  const back = element('button', 'Back to Topic overview'); back.type = 'button'; back.hidden = true;
  let sourceControl;
  back.addEventListener('click', () => {
    const target = sourceControl?.isConnected ? sourceControl : heading;
    back.hidden = true;
    target.focus();
  }, { signal });
  review.addEventListener('click', () => { if (episode) onReview(episode); }, { signal });
  function renderChanges() {
    const rows = [...noteRows, ...conversationRows].sort((left, right) => Date.parse(right.at) - Date.parse(left.at)).slice(0, 2);
    const incomplete = noteComplete === false || conversationsComplete === false;
    const loading = noteComplete === undefined || conversationsComplete === undefined;
    recentStatus.textContent = incomplete ? 'Some changes could not be verified.' : loading ? 'Checking for changes…'
      : rows.length ? '' : 'No dated changes are available.';
    changes.replaceChildren(...rows.map(row => {
      const item = element('li');
      const button = element('button', row.label); button.type = 'button';
      button.addEventListener('click', () => {
        if (row.kind === 'conversation') { onConversation(row.value); return; }
        void onNote(row.value).then(opened => {
          if (!opened || signal.aborted || !button.isConnected) return;
          sourceControl = button;
          back.hidden = false;
        });
      }, { signal });
      item.append(button, time(row.at)); return item;
    }));
  }
  return {
    root, back, dispose,
    reset() {
      episode = undefined; noteRows = []; conversationRows = []; noteComplete = undefined; conversationsComplete = undefined;
      sourceControl = undefined; back.hidden = true; review.hidden = true; info.replaceChildren();
      chatDestination.textContent = 'Checking the Chat destination…'; attentionStatus.textContent = 'Checking Attention…'; renderChanges();
    },
    describeTopic(topic, activity) {
      const category = { project: 'Project', area: 'Area', resource: 'Resource', archive: 'Archive' }[topic.paraCategory];
      info.replaceChildren();
      if (category) info.append(category);
      if (dated(activity)) info.append(category ? ' · Last active ' : 'Last active ', time(activity));
    },
    chatDestination(conversation, available) {
      chatDestination.textContent = conversation?.displayName || (available ? 'The exact Conversation is unavailable.' : 'Chat is unavailable for this Topic.');
    },
    attention(result, restoreFocus) {
      episode = result?.actions[0];
      review.hidden = !episode;
      attentionStatus.textContent = episode ? topicAttentionLabel(episode) : !result ? 'Attention is unavailable.'
        : result.partial ? 'The full Attention list could not be verified.' : result.ongoing ? 'An Attention action is in progress.' : 'Nothing needs you right now.';
      if (restoreFocus) (episode ? review : heading).focus();
    },
    notes(value) {
      noteComplete = Boolean(value);
      noteRows = (value ?? []).flatMap(note => note.sourceKind !== 'document' && dated(note.modifiedAt)
        ? [{ label: note.displayTitle || note.path, kind: 'note', value: note, at: note.modifiedAt }] : []);
      renderChanges();
    },
    conversations(value) {
      conversationsComplete = Boolean(value);
      conversationRows = (value ?? []).flatMap(row => dated(row.updatedAt)
        ? [{ label: row.displayName, kind: 'conversation', value: row, at: row.updatedAt }] : []);
      renderChanges();
    }
  };
}
