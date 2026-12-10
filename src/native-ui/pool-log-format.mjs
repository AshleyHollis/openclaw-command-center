// The explicit fence opts a Topic Note into the Pool Log view. Ordinary Notes
// and examples inside other Markdown fences keep their normal rendering.
const opener = /^```pool-log\s*$/u;
const closer = /^```\s*$/u;

function sections(text) {
  let fence;
  let start;
  let fenceStart;
  let offset = 0;
  const blocks = [];
  for (const line of text.split(/(?<=\n)/u)) {
    const end = offset + line.length;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.trimEnd());
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        if (start !== undefined) {
          if (!closer.test(line)) throw new Error('Close the Pool Log with three backticks.');
          blocks.push({ start, end: offset, fenceStart, fenceEnd: end });
        }
        fence = undefined;
        start = undefined;
      }
    } else if (marker) {
      fence = marker[1];
      if (opener.test(line)) {
        start = end;
        fenceStart = offset;
      }
    }
    offset = end;
  }
  if (start !== undefined || blocks.length > 1) throw new Error('The Pool Log needs one complete block.');
  return blocks[0];
}

const isText = (value, limit) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value);
const keysAre = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));

function validEntry(entry) {
  if (!keysAre(entry, ['id', 'at', 'kind', 'readings', 'additions'])) return false;
  if (typeof entry.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(entry.id)) return false;
  if (typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at)) || new Date(entry.at).toISOString() !== entry.at) return false;
  if (!['check', 'treatment'].includes(entry.kind) || (entry.readings !== undefined && !isText(entry.readings, 240))) return false;
  return Array.isArray(entry.additions) && entry.additions.length <= 12 && (entry.kind === 'check' || entry.additions.length > 0)
    && entry.additions.every(addition => keysAre(addition, ['product', 'amount', 'unit']) && isText(addition.product, 100) && isText(addition.unit, 24)
      && typeof addition.amount === 'number' && Number.isFinite(addition.amount) && addition.amount > 0);
}

export function readPoolLog(text) {
  if (!text.includes('```pool-log')) return null;
  const block = sections(text);
  if (!block) return null;
  const entries = new Map();
  for (const line of text.slice(block.start, block.end).split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { throw new Error('A Pool Log entry is unreadable.'); }
    if (!validEntry(entry) || entries.has(entry.id)) throw new Error('A Pool Log entry is invalid or duplicated.');
    entries.set(entry.id, entry);
  }
  return { lines: block, entries: [...entries.values()].sort((a, b) => b.at.localeCompare(a.at)) };
}

export function writePoolLogEntry(text, entry) {
  if (!validEntry(entry)) throw new Error('Enter a valid date and a product, positive amount, and unit for each addition.');
  const log = readPoolLog(text);
  if (!log) throw new Error('The Pool Log is no longer available.');
  const { start, end } = log.lines;
  const newline = text.slice(0, start).endsWith('\r\n') ? '\r\n' : '\n';
  const record = JSON.stringify(entry) + newline;
  const body = text.slice(start, end);
  const lines = body.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const index = lines.findIndex(line => line.trim() && JSON.parse(line).id === entry.id);
  if (index === -1) lines.push(record);
  else lines[index] = record;
  return text.slice(0, start) + lines.join('') + text.slice(end);
}
