import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { nativeMutation } from '../src/native-ui/mutations.mjs';
import { assertDeclarativeMirror, compatibilityTuple, validateCompatibility } from '../src/compatibility.mjs';
import { mountTopicAttachmentReview } from '../src/native-ui/topic-attachment-review.mjs';

test('stock Control UI manifest declares only the browser entry', async () => {
  const manifest = JSON.parse(await readFile(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.controlUi, { entry: 'dist/native-ui/entry.mjs' });
});

test('attachment filing explains the missing transport without acquiring source authority', () => {
  let displayed;
  const notice = { remove() { displayed = undefined; } };
  const container = {
    ownerDocument: { createElement: () => notice },
    append(element) { displayed = element; }
  };
  const view = mountTopicAttachmentReview(container, {
    host: {},
    verifyContext() { assert.fail('attachment filing must not acquire source authority'); }
  });
  assert.match(displayed.textContent, /filing is unavailable/u);
  view.dispose();
  assert.equal(displayed, undefined);
});

test('Life 2026.12.1 host binding agrees across the tuple and package metadata', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(compatibilityTuple.host.commit, '6d7b13f49ab5bc5b9cb96129ab689acc96275ece');
  assertDeclarativeMirror(packageJson.commandCenter.compatibilityTuple);
  assertDeclarativeMirror(lock.packages[''].commandCenter.compatibilityTuple);
  const stock = structuredClone(compatibilityTuple);
  stock.host.commit = '6a27c358fd6ccffdaa274b0760eb99085835b588';
  assert.equal(validateCompatibility(stock).ok, false);
  const previous = structuredClone(compatibilityTuple);
  previous.host.commit = '6cdebd0aba6e610455f775dced1c9df42d161fab';
  assert.equal(validateCompatibility(previous).ok, false);
  const retainedNext2 = structuredClone(compatibilityTuple);
  retainedNext2.host = { range: '=2026.10.1', commit: '7aaa0289cc95f683decddfca1cc506e550d24b48' };
  retainedNext2.pluginApi.range = '=2026.10.1';
  assert.equal(validateCompatibility(retainedNext2).ok, false);
});

test('native mutation callers restrict the legacy relay to the exact POST paths', async () => {
  const paths = ['/plugins/command-center/api/topics/actions', '/plugins/command-center/api/topic/actions'];
  const signal = new AbortController().signal;
  for (const path of paths) {
    const input = { logicalOperationId: 'fictional-operation' };
    let calls = 0;
    const host = { connection: { connected: true, canRead: true }, async httpRequest(request, options) {
      calls++;
      assert.equal(request.method, 'POST');
      assert.equal(request.path, path);
      assert.equal(options.signal, signal);
      assert.equal(request.body, JSON.stringify(input));
      return { status: 200, body: JSON.stringify({ schemaVersion: 1, status: 'applied', logicalOperationId: input.logicalOperationId, result: { id: 'fictional-result' } }) };
    } };
    assert.deepEqual(await nativeMutation(host, path, input, signal), { id: 'fictional-result' });
    assert.equal(calls, 1);
  }
});
