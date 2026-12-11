export async function readVerifiedOutlookAttachment(readChunk, current) {
  const parts = [];
  let byteOffset = 0;
  let first;
  for (;;) {
    const { attachment } = await readChunk(byteOffset);
    if (!current()) return null;
    if (attachment?.status !== 'available' || attachment.byteOffset !== byteOffset ||
        !/^sha256:[a-f0-9]{64}$/u.test(attachment.revision) || typeof attachment.name !== 'string' ||
        !Number.isSafeInteger(attachment.totalBytes) || attachment.totalBytes < 1 || attachment.totalBytes > 16 * 1024 * 1024 ||
        typeof attachment.contentBase64 !== 'string' || attachment.contentBase64.length > 349_528 ||
        (first && (first.attachmentId !== attachment.attachmentId || first.totalBytes !== attachment.totalBytes ||
          first.revision !== attachment.revision || first.name !== attachment.name))) throw new Error('Quote attachment unavailable.');
    first ??= { attachmentId: attachment.attachmentId, totalBytes: attachment.totalBytes, revision: attachment.revision, name: attachment.name };
    const bytes = Uint8Array.from(atob(attachment.contentBase64), character => character.charCodeAt(0));
    byteOffset += bytes.length;
    if (!bytes.length || attachment.nextOffset !== byteOffset || byteOffset > first.totalBytes ||
        attachment.complete !== (byteOffset === first.totalBytes)) throw new Error('Quote attachment is incomplete.');
    parts.push(bytes);
    if (attachment.complete) break;
  }
  const blob = new Blob(parts, { type: 'application/octet-stream' });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  const revision = 'sha256:' + [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  if (!current()) return null;
  if (revision !== first.revision) throw new Error('Quote attachment verification failed.');
  return { blob, revision, name: first.name.replace(/[\\/\x00-\x1f]/gu, '_') };
}
