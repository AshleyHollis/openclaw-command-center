// Synthetic source files only. A fresh issued world still owns its configuration,
// Gateway, Note Folder enrollment, migrations and native Conversation creation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readLegacyDiscordExport } from '../../src/migration/export-v1.mjs';

const issued = new WeakSet();
const seed = '2026-08-20';
const topicId = '44444444-4444-4444-8444-444444444444';
const sha = value => createHash('sha256').update(value).digest('hex');
// Captured from the original inputs, before introducing the recipe. Keep these
// independent of generation code and the measured performance identity.
const profiles = {
  small: {
    digest: 'd59c5975b9957fdacd5c8d40b1ddb49364e3167acfed261a35a48d561342e0ad',
    expected: { noteFiles: 1, conversationMessages: 2, conversations: 1 }
  },
  catalog: {
    digest: 'edd54b8467bb30a358b1961597915e3c00fe112c4e5ae48cdf5f86c4177c7002',
    expected: { noteFiles: 120, conversationMessages: 2, conversations: 1 }
  },
  scale: {
    digest: '37bf02f31008167131f3a37bb2f169a82a0bd665b07dc9d0762e9fa4b4402748',
    expected: { largeNoteBytes: 8_388_609, noteFiles: 5_000, conversationMessages: 5_000, conversations: 101 }
  }
};

function recipeFor(profile) {
  assert.ok(Object.hasOwn(profiles, profile), 'Unknown native fixture profile');
  const { expected, digest } = profiles[profile];
  return Object.freeze({ schemaVersion: 1, profile, seed, contentDigest: 'sha256:' + digest, expected: Object.freeze(expected) });
}

export async function nativeInputs(profile) {
  const recipe = recipeFor(profile);
  const scale = profile === 'scale';
  const name = scale ? 'Fictional Native Scale' : 'Fictional Native Journey';
  const notes = [scale ? { path: '00000-Large.md', text: 'L'.repeat(8_388_609) }
    : { path: 'Overview.md', text: '# Fictional Native Journey\nExisting authoritative Note — read only.\n' }];
  for (let index = 1; index < recipe.expected.noteFiles; index += 1) {
    if (scale) {
      notes.push({ path: `Note-${String(index).padStart(5, '0')}.md`, text: `# Fictional scale Note ${index}\nRead-only acceptance source.\n` });
    } else {
      const branch = index % 3 === 0 ? 'Z Projects/Alpha/Planning'
        : index % 3 === 1 ? 'Z Projects/Beta/Planning' : 'Z Reference/Archive/2026';
      const leaf = index <= 3 ? 'Plan.md' : `Fictional-Document-${String(index).padStart(3, '0')}.md`;
      notes.push({ path: branch + '/' + leaf, text: `# Fictional document ${index}\nNested catalogue fixture — read only.\n` });
    }
  }
  const source = JSON.parse(await readFile(new URL('../fixtures/legacy-discord-export.v1.json', import.meta.url), 'utf8'));
  assert.equal(source.channels.length, 1);
  const [channel] = source.channels;
  assert.equal(channel.messages.length, 2);
  channel.channelId = 'fictional-native-bootstrap-channel';
  channel.displayName = name;
  if (scale) {
    const epoch = Date.parse(seed + 'T00:00:00.000Z');
    channel.messages = Array.from({ length: 5_000 }, (_, index) => ({
      messageId: `fictional-scale-message-${String(index).padStart(5, '0')}`, displayOrder: index,
      author: { id: 'fictional-scale-author', displayName: 'Fictional Scale Author' },
      timestamp: new Date(epoch + index * 1_000).toISOString(), text: `Fictional immutable scale occurrence ${index}.`,
      edits: [], replyToMessageId: null, thread: null, reactions: [], attachments: []
    }));
  }
  const exportBytes = JSON.stringify(source) + '\n';
  const digest = sha(JSON.stringify([topicId, name, sha(exportBytes), notes.map(n => [n.path, sha(n.text)])]));
  assert.equal('sha256:' + digest, recipe.contentDigest, 'Native input bytes differ from the reviewed recipe');
  const inputs = Object.freeze({ topicId, name, recipe, exportBytes, notes: Object.freeze(notes.map(Object.freeze)) });
  issued.add(inputs);
  return inputs;
}

function destinations(inputs, { vault, tempRoot }) {
  assert.ok(issued.has(inputs), 'Expected inputs from the reviewed native fixture recipe');
  const { name } = inputs;
  return { folder: path.join(vault, 'Projects', name), exportPath: path.join(tempRoot, 'native-existing-data-export.json') };
}

export async function writeNativeInputs(inputs, paths, signal) {
  signal.throwIfAborted();
  const { folder, exportPath } = destinations(inputs, paths);
  await mkdir(path.dirname(folder), { recursive: true });
  await mkdir(folder);
  for (const note of inputs.notes) {
    signal.throwIfAborted();
    const file = path.join(folder, ...note.path.split('/'));
    if (inputs.recipe.profile === 'catalog') await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, note.text, { flag: 'wx', signal });
  }
  await mkdir(paths.tempRoot, { recursive: true });
  await writeFile(exportPath, inputs.exportBytes, { flag: 'wx', signal });
}

export async function originalNoteIdentity(file) {
  const stat = await lstat(file, { bigint: true });
  assert.ok(stat.isFile() && stat.nlink === 1n, 'Expected a private regular Note');
  // Reads may advance atime. Neither bootstrap nor retained reading may replace
  // the original inode, change its content, or touch its write timestamps.
  return Object.fromEntries(['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
}

export async function verifyNativeInputs(inputs, paths, signal) {
  signal.throwIfAborted();
  assert.deepEqual(inputs.recipe, recipeFor(inputs.recipe.profile), 'Unexpected native fixture recipe');
  const { folder, exportPath } = destinations(inputs, paths);
  assert.equal(await realpath(folder), folder);
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  assert.ok(entries.every(entry => entry.isDirectory() || entry.isFile()), 'Unsafe Note inventory');
  assert.equal(entries.filter(entry => entry.isFile()).length, inputs.recipe.expected.noteFiles, 'Unexpected Note inventory');
  const notes = [];
  for (const note of inputs.notes) {
    signal.throwIfAborted();
    const file = path.join(folder, ...note.path.split('/'));
    const identity = await originalNoteIdentity(file);
    assert.ok((await readFile(file)).equals(Buffer.from(note.text)), 'Fictional Note bytes changed');
    notes.push({ ...note, identity });
  }
  const stat = await lstat(exportPath);
  assert.ok(stat.isFile() && stat.nlink === 1, 'Unsafe fictional export');
  assert.ok((await readFile(exportPath)).equals(Buffer.from(inputs.exportBytes)), 'Fictional export bytes changed');
  const normalized = await readLegacyDiscordExport(exportPath);
  assert.equal(normalized.channels.length, 1);
  assert.equal(normalized.channels[0].occurrences.length, inputs.recipe.expected.conversationMessages);
  return { folder, exportPath, notes };
}
