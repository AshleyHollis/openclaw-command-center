import assert from 'node:assert/strict';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertNativeFormattedNote } from './native-topic-workspace.mjs';
import { requestAuthenticatedGateway } from './real-host-runtime.mjs';

const citationName = 'Open fictional Note citation';

export async function prepareInstalledCitationNote(folder) {
  const notePath = 'Z Projects/Citations/Devis été.md';
  const noteText = '# Fictional supplier quote\nExact linked acceptance source.\n';
  const file = path.join(folder, ...notePath.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, noteText, { flag: 'wx' });
  return { notePath, noteText, file };
}

export async function captureInstalledNoteCitation({ page, nativePage, fixture, note, noteReceipt, expectedPath }) {
  const context = page.context();
  const origin = new URL(page.url()).origin;
  const copy = nativePage.getByRole('button', { name: 'Copy citation', exact: true });
  const descriptor = { name: 'clipboard-write', allowWithoutSanitization: false };
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Browser.setPermission', { permission: descriptor, setting: 'denied', origin });
    await copy.press('Enter');
    await nativePage.getByText('The Note citation could not be copied.', { exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await copy.evaluate(button => button.getRootNode().activeElement === button), true, 'Clipboard refusal must keep focus');
    await cdp.send('Browser.setPermission', { permission: descriptor, setting: 'granted', origin });
  } finally { await cdp.detach(); }

  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await copy.press('Enter');
  await nativePage.getByText('Note citation copied.', { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await copy.evaluate(button => button.getRootNode().activeElement === button), true, 'Copy must retain keyboard focus');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  const lines = text.split('\n');
  assert.equal(lines.length, 2, 'Citation must contain only the Note name and link');
  assert.equal(lines[0], note.notePath.split('/').at(-1));
  const url = new URL(lines[1]);
  assert.ok(url.origin === origin && !url.hash && !url.password && !url.username, 'The copied destination must be a clean local route');
  assert.equal(url.pathname, expectedPath);
  assert.ok(noteReceipt?.sourceReference?.referenceId, 'The source identity must come from the authenticated read');
  assert.equal(noteReceipt.sourceReference.topicId, fixture.topicId);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    plugin: 'command-center', id: 'topic', 'p.topicId': fixture.topicId,
    'p.sourceReferenceId': noteReceipt.sourceReference.referenceId, 'p.sourcePath': note.notePath,
    'p.evidenceSourceVersion': noteReceipt.revision
  });
  assert.equal([...url.searchParams].length, 6, 'Citation must exclude ambient or duplicate query parameters');
  return { text, url };
}

export async function exerciseCitationFromNativeChat({ page, nativePage, chatPane, composer, revealComposer,
  fixture, note, citation, world, signal, onStage }) {
  const viewComposer = revealComposer ?? (() => composer.waitFor({ timeout: 20_000 }));
  const documentOwner = await page.evaluate(() => performance.timeOrigin);
  const draftPrefix = 'Fictional unsent citation draft.\n';
  await viewComposer();
  await composer.fill(draftPrefix);
  await composer.press('End');
  await composer.press('ControlOrMeta+V');
  assert.equal(await composer.inputValue(), draftPrefix + citation.text, 'Native paste must add the exact citation to the existing unsent draft');
  await onStage('citation-pasted-into-native-draft');

  // Use the real native transcript owner for a fictional assistant line. Its
  // rendered link can be activated while the pasted citation stays unsent.
  const injected = await requestAuthenticatedGateway({
    gatewayUrl: world.gateway.url, credential: world.gatewayCredential, method: 'chat.inject',
    params: { sessionKey: fixture.sessionKey, message: '[' + citationName + '](' + citation.url.href + ')' },
    scopes: ['operator.admin'], signal
  });
  assert.equal(injected.ok, true);
  assert.ok(injected.messageId);

  async function activateCitation() {
    const link = chatPane.getByRole('link', { name: citationName, exact: true });
    await link.waitFor({ timeout: 25_000 });
    assert.equal(await link.evaluate(anchor => anchor.href), citation.url.href);
    await link.press('Enter');
    await page.waitForURL(citation.url.href, { timeout: 20_000 });
    assert.equal(await page.evaluate(() => performance.timeOrigin), documentOwner, 'Native Chat citation must use the current Control UI document');
  }

  async function returnToDraft() {
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 20_000 });
    await chatPane.waitFor({ timeout: 20_000 });
    await page.waitForFunction(key => document.querySelector('openclaw-chat-pane[aria-hidden="false"]')?.sessionKey === key,
      fixture.sessionKey, { timeout: 20_000 });
    await viewComposer();
    assert.equal(await composer.inputValue(), draftPrefix + citation.text, 'Browser Back must retain the exact unsent draft');
  }

  await activateCitation();
  await assertNativeFormattedNote(nativePage.getByRole('region', { name: 'Note content', exact: true }), note);
  await onStage('citation-opened-from-native-chat');
  await returnToDraft();
  try {
    await writeFile(note.file, '# Fictional revised quote\nA different source revision.\n');
    await activateCitation();
    await nativePage.getByText(/current original is .*It was not opened as the earlier evidence/u).waitFor({ timeout: 20_000 });
    await nativePage.getByRole('button', { name: 'Open current Note', exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await nativePage.getByText('Fictional revised quote', { exact: true }).count(), 0);
    assert.equal(await nativePage.getByRole('button', { name: 'Copy citation', exact: true }).isVisible(), false);
    await returnToDraft();
    await onStage('citation-changed-revision-refused');

    await unlink(note.file);
    await activateCitation();
    await nativePage.getByText(/exact evidence source is no longer available in this Topic/u).waitFor({ timeout: 20_000 });
    const reader = nativePage.getByRole('region', { name: 'Note content', exact: true });
    for (const region of await reader.all()) {
      assert.equal((await region.textContent()).trim(), '', 'An empty desktop reader shell must not display stale Note content.');
    }
    assert.equal(await nativePage.getByRole('button', { name: 'Copy citation', exact: true }).isVisible(), false);
    await returnToDraft();
    await onStage('citation-unavailable-source-refused');
  } finally { await writeFile(note.file, note.noteText); }
  return { clipboardRefusalVisible: true, exactCitationPastedIntoNativeChat: true, exactCitationOpenedFromNativeChat: true,
    citationBrowserBack: true, changedOriginalRejected: true, unavailableOriginalRejected: true,
    configuredCitationBasePath: citation.url.pathname !== '/plugin' };
}
