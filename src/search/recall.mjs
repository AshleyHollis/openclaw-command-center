import path from 'node:path';
import { normalizeTopicFilePath } from '../sources/note-path.mjs';

const ignored = new Set('a an and are can do for from how i in is it me my of on our please should the to we what when where which who would you'.split(' '));
const retired = /\b(?:superseded|obsolete|withdrawn|replaced by|do not (?:use|print))\b/iu;
const words = value => value.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
const stem = word => word.length > 4 && !word.endsWith('ss') ? word.replace(/s$/u, '') : word;

export function recallQuery(query, tokens) {
  if (tokens[0].kind === 'phrase') return { phrase: tokens[0].value.toLowerCase(), terms: [] };
  const all = words(query);
  const terms = [...new Set(all.filter(word => !ignored.has(word)).map(stem))];
  return { terms: terms.length ? terms : all, question: /\?$/u.test(query) || all.some(word => ignored.has(word)) };
}

// Rank the complete current Note. Its title, print instructions and links can
// be in separate sections. Never use a filename from the caller as a locator.
export function rankNote(text, query) {
  const heading = text.match(/^#\s+(.+)$/mu)?.[1] ?? '';
  if (retired.test(heading) || /^status:\s*(?:superseded|obsolete|withdrawn)\s*$/imu.test(text)) return;
  if (query.phrase) {
    const match = text.toLowerCase().indexOf(query.phrase);
    return match < 0 ? undefined : { score: 1, match };
  }
  const body = new Set(words(text).map(stem));
  const title = new Set(words(heading).map(stem));
  const matches = query.terms.filter(term => body.has(term));
  if (!matches.length || matches.length < (query.question ? Math.min(2, query.terms.length) : query.terms.length)) return;
  const focus = matches.find(term => title.has(term)) ?? matches[0];
  const score = matches.length * 4 + matches.filter(term => title.has(term)).length * 2 +
    (matches.includes('print') && /\]\([^()\r\n]+\.pdf\)/iu.test(text) ? 3 : 0);
  return { score, match: Math.max(0, text.toLowerCase().indexOf(focus)) };
}

// Only ordinary in-folder Markdown links. No external requests, path
// traversal, file URLs, shell paths or model-selected attachments.
export function linkedPdfs(note) {
  const paths = new Set();
  let excludedLevel = 0;
  for (const line of note.text.split(/\r?\n/u)) {
    const heading = /^(#{1,6})\s/u.exec(line);
    if (heading) {
      if (excludedLevel && heading[1].length <= excludedLevel) excludedLevel = 0;
      if (!excludedLevel && retired.test(line)) excludedLevel = heading[1].length;
    }
    if (excludedLevel || retired.test(line)) continue;
    for (const match of line.matchAll(/\[[^\]\r\n]*\]\(([^()\r\n]+\.pdf)\)/giu)) {
      try {
        const target = decodeURIComponent(match[1]).replace(/^\.\//u, '');
        if (/[:?#\\\p{Cc}]/u.test(target)) continue;
        normalizeTopicFilePath(target, { sourceKind: 'document' });
        paths.add(path.posix.join(path.posix.dirname(note.path), target));
      } catch { /* Malformed or unsafe links are not original sources. */ }
    }
  }
  return paths;
}

export function originalUrl({ topicId, referenceId, path, observedRevision }) {
  const params = new URLSearchParams({ plugin: 'command-center', id: 'topic', 'p.topicId': topicId,
    'p.sourceReferenceId': referenceId, 'p.sourcePath': path, 'p.evidenceSourceVersion': observedRevision });
  return '/plugin?' + params;
}

export function recoverableRecallError(error) {
  return ['conflict', 'source-recovery', 'not-found', 'ENOENT', 'EACCES', 'source-unavailable', 'unsafe-path'].includes(error.code);
}

// Keep adjacent appendix evidence in the exact contiguous citation range.
// Never extend an excerpt across a retired instruction.
export function recallSection(text, selected) {
  const rest = text.slice(selected.start);
  const end = rest.split(/\r?\n/u).find(line => retired.test(line));
  const content = (end === undefined ? rest : rest.slice(0, rest.indexOf(end))).trimEnd();
  return { ...selected, text: content };
}
