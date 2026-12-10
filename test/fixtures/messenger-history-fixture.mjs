import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const attachmentBytes = Buffer.from('Fictional receipt attachment.');
export const mediaPath = 'media/fictional-receipt.txt';
export const missingPath = 'media/fictional-missing.jpg';
export const messageTime = 1767225600000;

export async function writeMessengerFixture(root, format = 'accounts-center') {
  await mkdir(root, { recursive: true });
  await mkdir(path.join(root, 'media'));
  await writeFile(path.join(root, mediaPath), attachmentBytes);
  const accounts = format === 'accounts-center';
  const threadKey = accounts ? 'inbox/fictional-builder' : 'fictional-builder.json';
  const title = 'Fictional Builder';
  const names = ['Fictional Builder', 'Fictional Account'];
  const messages = Array.from({ length: 24 }, (_, index) => {
    const text = index < 2 ? 'Fictional identical historical message.' : 'Fictional message ' + index;
    const timestamp = messageTime + Math.max(0, index - 1) * 1000;
    const media = index === 0 ? [{ uri: mediaPath }, { uri: missingPath }] : undefined;
    return accounts
      ? { sender_name: names[0], timestamp_ms: timestamp, content: text, ...(media ? { files: media } : {}) }
      : { senderName: names[0], timestamp, text, type: 'text', ...(media ? { media } : {}) };
  });
  if (accounts) await mkdir(path.join(root, threadKey), { recursive: true });
  const parts = [];
  for (const [index, rows] of (accounts ? [messages.slice(0, 12), messages.slice(12)] : [messages]).entries()) {
    const member = accounts ? threadKey + '/message_' + (index + 1) + '.json' : threadKey;
    const part = accounts
      ? { participants: names.map(name => ({ name })), title, thread_path: threadKey, messages: rows }
      : { participants: names, threadName: title, messages: rows };
    const raw = JSON.stringify(part);
    await writeFile(path.join(root, member), raw);
    parts.push({ path: member, sha256: hash(raw) });
  }
  const manifest = JSON.stringify({ schemaVersion: 1, format, snapshotSha256: hash('fictional-export:' + format),
    threadKey, parts, media: [{ path: mediaPath, sha256: hash(attachmentBytes), bytes: attachmentBytes.length }] });
  await writeFile(path.join(root, 'messenger-history.json'), manifest);
  return { sourceOptions: { root, expectedManifestSha256: hash(manifest) }, parts, messages, threadKey, title };
}
