import MarkdownIt from './markdown-runtime.mjs';
import { noteSelection } from '../attention/plan-preview-tool.mjs';
import { sourceError } from '../sources/errors.mjs';
import { effectiveSourceLocator } from '../sources/reference.mjs';

const markdown = new MarkdownIt({ html: false });
const maxNoteBytes = 256 * 1024;

function hasUniqueHeading(text, heading) {
  const envelope = /^(?:\uFEFF)?---\r?\n[\s\S]{0,16384}?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/u.exec(text);
  const tokens = markdown.parse(envelope ? text.slice(envelope[0].length) : text, {});
  return tokens.filter((token, index) => token.type === 'heading_open' && token.level === 0 &&
    tokens[index + 1].content.trim() === heading).length === 1;
}

/** Open bounded exact Note revisions under an already admitted Conversation. */
export async function withAttentionPlanNotes(steps, { topicId, sources, metadata, assertCurrent }, useNotes) {
  const leases = new Map();
  const links = new Map();
  try {
    for (const step of steps) {
      if (step.note === undefined) continue;
      assertCurrent();
      const { referenceId, observedRevision, heading } = noteSelection(step.note);
      let lease = leases.get(referenceId);
      if (!lease) {
        const reference = sources.getTopicSourceReference({ topicId, referenceId, sourceKind: 'note' });
        const folders = sources.listTopicSourceReferences(topicId).filter(source => source.sourceSystem === 'obsidian' && source.sourceKind === 'note_folder');
        const locator = effectiveSourceLocator(metadata, reference);
        const root = folders.length === 1 && effectiveSourceLocator(metadata, folders[0]);
        const prefix = `${String(root).replace(/\/+$/u, '')}/`;
        if (reference.sourceSystem !== 'obsidian' || !root || !locator?.startsWith(prefix)) {
          throw sourceError('source-recovery', 'The exact linked Note is unavailable in this Topic.');
        }
        lease = await sources.prepareNotesRecall({ topicId, referenceId, observedRevision,
          path: locator.slice(prefix.length), sourceKind: 'note', maxBytes: maxNoteBytes });
        leases.set(referenceId, lease);
      }
      assertCurrent();
      if (lease.note.revision !== observedRevision) throw sourceError('conflict', 'The exact linked Note revision changed.');
      if (heading !== undefined && !hasUniqueHeading(lease.note.text, heading)) {
        throw sourceError('conflict', 'The linked heading is missing or ambiguous in the exact Note.');
      }
      links.set(step.stepId.trim(), { kind: 'note', referenceId, observedRevision, name: lease.note.path.split('/').at(-1),
        ...(heading === undefined ? {} : { heading }) });
    }
    const assertNotesCurrent = () => {
      assertCurrent();
      for (const lease of leases.values()) lease.assertCurrent();
    };
    assertNotesCurrent();
    return await useNotes({ links, leases, assertNotesCurrent });
  } catch (error) {
    if (error?.code === 'ENOENT') throw sourceError('source-recovery', 'The linked Note is no longer available.');
    throw error;
  } finally {
    for (const lease of leases.values()) lease.close();
  }
}
