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
    if (query.print && query.subject) {
      const relevant = words(section.text).map(stem).includes(query.subject);
      const instructions = /\b(?:print(?:able)?|handouts?|appendix|diagrams?)\b/iu;
      if (!relevant && !instructions.test(section.text)) continue;
    }
    // A warning can precede the current instructions. Split at each warning
    // so the quoted text never spans an excluded line, even on CRLF input.
    let offset = 0;
    const append = end => {
      const body = section.text.slice(offset, end).trimEnd();
      if (body) result.push({ ...section, start: section.start + offset, text: body, end: section.start + offset + body.length });
    };
    if (retired.test(section.text)) {
      for (const line of section.text.matchAll(/^.*(?:\r?\n|$)/gmu)) {
        if (!retired.test(line[0])) continue;
        append(line.index);
        offset = line.index + line[0].length;
      }
    }
    append(section.text.length);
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
  const instruction = query.print ? visible.findIndex(section => /\bprint(?:able)?\b/iu.test(section.text) && /\.pdf\)/iu.test(section.text)) : -1;
  const index = instruction >= 0 ? instruction : visible.findIndex(section => section.text.toLowerCase().includes(focus));
  if (index < 0) return;
  const selected = visible[index];
  let end = selected.end;
  for (const next of visible.slice(index + 1)) {
    if (text.slice(end, next.start).trim()) break;
    end = next.end;
  }
  const score = matches.length * 4 + matches.filter(term => title.has(term)).length * 2 +
    (matches.includes('print') && visible.some(section => /\]\([^()\r\n]+\.pdf\)/iu.test(section.text)) ? 3 : 0);
  return { score, match: selected.text.toLowerCase().indexOf(instruction >= 0 ? 'print' : focus), start: selected.start, end,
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
