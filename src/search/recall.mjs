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
  const question = /\?$/u.test(query) || all.some(word => ignored.has(word));
  const print = terms.includes('print');
  const subject = print && terms.find(term => !['print', 'guide', 'pdf', 'document', 'file', 'handout'].includes(term));
  return { terms: terms.length ? terms : all, question, print, subject };
}

// Apply one visibility rule to matching, excerpt ranges and linked originals.
// Keep original UTF-16 offsets, including CRLF and gaps between sections.
function currentSections(sections, query) {
  const result = [];
  let excludedLevel = 0;
  for (const section of sections) {
    const level = /^(#{1,6})\s/u.exec(section.text)?.[1].length;
    if (level) {
      if (excludedLevel && level <= excludedLevel) excludedLevel = 0;
      if (!excludedLevel && retired.test(section.heading)) excludedLevel = level;
    }
    if (excludedLevel) continue;
    if (query.print && !/\b(?:print(?:able)?|guides?|handouts?|appendix|diagrams?)\b/iu.test(section.text)
      && !words(section.heading ?? '').map(stem).includes(query.subject)) continue;
    const content = section.text.split(/\r?\n/u).find(line => retired.test(line));
    const body = (content === undefined ? section.text : section.text.slice(0, section.text.indexOf(content))).trimEnd();
    if (body) result.push({ ...section, text: body, end: section.start + body.length });
  }
  return result;
}

// Rank the entire current Note. A relevant title, print instructions and
// appendix may be in different sections. Keep one contiguous quoted range.
export function rankNote(text, sections, query) {
  const heading = text.match(/^#[ \t]+(.+)$/mu)?.[1] ?? '';
  if (retired.test(heading) || /^status:\s*(?:superseded|obsolete|withdrawn)\s*$/imu.test(text)) return;
  const visible = currentSections(sections, query);
  const body = new Set(words(visible.map(section => section.text).join('\n')).map(stem));
  const title = new Set(words(heading).map(stem));
  const matches = query.terms.filter(term => body.has(term));
  if (!query.phrase && (!matches.length || query.subject && !body.has(query.subject) ||
      matches.length < (query.question ? Math.min(2, query.terms.length) : query.terms.length))) return;
  const focus = query.phrase ?? matches.find(term => title.has(term)) ?? matches[0];
  const index = visible.findIndex(section => section.text.toLowerCase().includes(focus));
  if (index < 0) return;
  const selected = visible[index];
  let end = selected.end;
  for (const next of visible.slice(index + 1)) {
    if (text.slice(end, next.start).trim()) break;
    end = next.end;
  }
  const score = matches.length * 4 + matches.filter(term => title.has(term)).length * 2 +
    (matches.includes('print') && visible.some(section => /\]\([^()\r\n]+\.pdf\)/iu.test(section.text)) ? 3 : 0);
  return { score, match: selected.text.toLowerCase().indexOf(focus), start: selected.start, end,
    heading: selected.heading, links: visible.filter(section => /\.pdf\)/iu.test(section.text)).map(({ start, end }) => ({ start, end })) };
}

// Only ordinary in-folder Markdown links. No external requests or model paths.
export function linkedPdfs(note, links) {
  const paths = new Set();
  for (const { start, end } of links) {
    for (const match of note.text.slice(start, end).matchAll(/\[[^\]\r\n]*\]\(([^()\r\n]+\.pdf)\)/giu)) {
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
