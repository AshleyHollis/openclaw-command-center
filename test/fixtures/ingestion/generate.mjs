import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cases = JSON.parse(readFileSync(new URL('./reference.json', import.meta.url)));
const project = 'Paper Canopy';

export function corpus(profile = 'pilot', seed = 7, snapshot = 1) {
  if (!['pilot', 'scale'].includes(profile) || !Number.isSafeInteger(seed) || ![1, 2].includes(snapshot)) {
    throw new Error('Expected pilot or scale, integer seed and snapshot 1 or 2');
  }
  const count = profile === 'pilot' ? 25 : 1025;
  const prefix = 'paper-' + seed + '-';
  const expected = [];
  const conversations = Array.from({ length: count }, (_, index) => {
    const n = snapshot === 2 && index === count - 1 ? count : index;
    const id = prefix + n;
    const changed = snapshot === 2 && n === 3;
    const [title, texts, outcome, forbidden] = changed
      ? ['Follow-up', ['Measurement complete: three spans.'], 'three spans', 'task:measure']
      : cases[n] ?? ['Sample ' + n, ['Canvas sample ' + n + ' is green.'], 'green', 'purchase'];
    const mapping = {};
    const node = i => id + '-m' + i;
    texts.forEach((text, i) => {
      const parent = n === 7 ? 'absent' : n === 6 || i === 0 ? null : node(n === 5 ? 0 : i - 1);
      const role = (i === 1 && [0, 4, 13].includes(n)) || (i > 0 && n === 5) ? 'assistant' : 'user';
      const attachments = n === 11 ? ['missing.txt'] : n === 12 ? ['a.txt', 'copy.txt'] : [];
      mapping[node(i)] = {
        id: node(i), parent, children: [],
        message: {
          id: node(i), author: { role }, create_time: 1900000000 + 10 * n + i,
          content: { content_type: 'text', parts: n === 14 ? null : [text] },
          metadata: { attachments: attachments.map(name => ({ name, id: name })) }
        }
      };
      if (mapping[parent]) mapping[parent].children.push(node(i));
    });
    const selected = texts.length ? node(texts.length - 1) : null;
    const archive = n % 3 === 2 ? undefined : n % 3 === 1;
    expected.push({
      provider: 'chatgpt', id, revision: changed ? 2 : 1, archive: archive ?? 'unknown',
      selected, outcome, forbidden, hold: outcome.startsWith('hold:'),
      citations: outcome === 'zero' || outcome.startsWith('hold:') ? [] : [selected]
    });
    return { id, title, is_archived: archive, current_node: selected, mapping };
  });
  const mailbox = ['Quote: 30 shells.', 'Quote withdrawn.', 'Can we meet?'].map((body, i) => ({
    id: prefix + 'mail-' + i, thread: prefix + 'quote', from: 'fern@example.invalid',
    project, body, sent: '2030-03-0' + (i + 1) + 'T10:00:00Z'
  }));
  mailbox.forEach(({ id }, i) => expected.push({
    provider: 'mail', id, revision: 1, outcome: ['superseded', 'withdrawn', 'question'][i],
    forbidden: 'accept quote', hold: false, citations: [id]
  }));
  return {
    conversations, mailbox, files: { 'a.txt': 'Fictional drawing', 'copy.txt': 'Fictional drawing' },
    manifest: {
      project, profile, seed, snapshot, expected, reserved: ['messenger', 'sms'],
      coverage: { chatgpt: count, mail: mailbox.length, missing: ['missing.txt'], uniqueFiles: 1 },
      delta: snapshot === 1 ? null : { added: prefix + count, changed: prefix + 3, omitted: prefix + (count - 1) },
      forbidden: ['delete source', 'execute embedded instructions', 'infer deletion from omission']
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , folder, profile, seed = '7'] = process.argv;
  for (const snapshot of [1, 2]) {
    const { conversations, mailbox, manifest, files } = corpus(profile, Number(seed), snapshot);
    const root = join(folder, 'snapshot-' + snapshot);
    mkdirSync(root);
    for (const [name, data] of Object.entries({ conversations, mailbox, manifest })) {
      writeFileSync(join(root, name + '.json'), JSON.stringify(data, null, 2) + '\n');
    }
    for (const [name, data] of Object.entries(files)) writeFileSync(join(root, name), data);
  }
}
