import { createHash } from 'node:crypto';
import { parseFinanceCsv } from './finance-csv.mjs';

/** Read the exact original from a caller-scoped Knowledge attachment action. */
export async function readFinanceKnowledgeSource({ locator, readAttachment, signal }) {
  const { id, path, sha256 } = locator;
  if (!id || !path || !/^[0-9a-f]{64}$/u.test(sha256)) throw new TypeError('Select an exact Knowledge attachment');

  const digest = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size;
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const chunk = await readAttachment({ id, path, sha256, offset });
    signal?.throwIfAborted();
    if (chunk?.sha256 !== sha256 || chunk.offset !== offset || !Number.isSafeInteger(chunk.size) || chunk.size < 0 ||
        (size !== undefined && size !== chunk.size) || typeof chunk.data !== 'string' || chunk.data.length > 65_536) {
      throw new Error('The selected Knowledge attachment could not be verified');
    }
    size = chunk.size;
    const bytes = Buffer.from(chunk.data, 'base64');
    const end = offset + bytes.length;
    const expectedNext = end === size ? null : end;
    if (bytes.toString('base64') !== chunk.data || end > size || chunk.nextOffset !== expectedNext || (expectedNext !== null && end === offset)) {
      throw new Error('The Knowledge attachment returned incomplete bytes');
    }
    digest.update(bytes);
    text += decoder.decode(bytes, { stream: expectedNext !== null });
    if (expectedNext === null) break;
    offset = expectedNext;
  }
  if (digest.digest('hex') !== sha256) throw new Error('The selected Knowledge attachment changed');
  return parseFinanceCsv(text, { id, path, sha256 });
}
