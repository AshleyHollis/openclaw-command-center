import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const [base, repo] = process.argv.slice(2);
if (!base || !repo) throw new Error('Pass the isolated OpenClaw npm installation and the Command Center checkout.');
const runtime = path.join(base, 'node_modules', 'openclaw');
const { bin, version } = JSON.parse(await readFile(path.join(runtime, 'package.json'), 'utf8'));
if (version !== '2026.12.1') throw new Error('This proof requires the stock OpenClaw 2026.12.1 npm package.');
const { chromium } = await import(pathToFileURL(path.join(repo, 'node_modules', 'playwright', 'index.mjs')));
// Knowledge creates nested temporary upload directories. Keep the isolated
// state path short enough for their Windows filesystem calls.
const fixture = await mkdtemp(path.join(tmpdir(), 'cc-fin-'));
const plugin = path.join(fixture, 'plugin');
const assets = path.join(plugin, 'dist', 'control-ui', 'preview');
const state = path.join(fixture, 'state');
const work = path.join(fixture, 'workspace');
await Promise.all([assets, state, work].map(directory => mkdir(directory, { recursive: true })));
const manifest = {
  id: 'fictional-finances', name: 'Fictional Finances', entry: 'server.mjs',
  activation: { onStartup: true },
  configSchema: { type: 'object', additionalProperties: false },
  controlUi: { entry: 'dist/control-ui/preview/entry.js', styles: ['dist/control-ui/preview/finance-dashboard.css'] }
};
await writeFile(path.join(plugin, 'openclaw.plugin.json'), JSON.stringify(manifest));
await writeFile(path.join(plugin, 'package.json'), JSON.stringify({ name:'fictional-finances', version:'0.0.1', type:'module', openclaw:{extensions:['./server.mjs']} }));
await writeFile(path.join(plugin, 'server.mjs'), "export default { id: 'fictional-finances', register() {} };\n");
await Promise.all(['finance-dashboard.mjs','finance-dashboard.css'].map(name =>
  copyFile(path.join(repo, 'dist', 'native-ui', name), path.join(assets, name.replace('.mjs', '.js')))));
await Promise.all(['finance-csv.mjs', 'finance-knowledge-source.mjs', 'finance-recurring.mjs', 'finance-spending.mjs'].map(name =>
  copyFile(path.join(repo, 'dist', 'dashboard', name), path.join(assets, name))));
await writeFile(path.join(assets, 'entry.js'), `
import { mountFinanceDashboard } from './finance-dashboard.js';
import { loadFinanceSpending } from './finance-knowledge-source.mjs';
const report = {
  coverage: 'Fictional export through 20 October.',
  goal: { name: 'Workshop upgrade', savedCents: 180000, targetCents: 600000, monthlyCents: 42000 }
};
export default { id: 'fictional-finances', activate(host) {
  const removePage = host.ui.registerPage({ id: 'finances', label: 'Fictional Finances', mount(container, context) {
    const doc = container.ownerDocument;
    const title = doc.createElement('h1');
    title.textContent = 'Fictional Finances Topic';
    const status = doc.createElement('p');
    status.setAttribute('role', 'status');
    status.dataset.financeLoadStatus = '';
    const load = doc.createElement('button');
    load.textContent = 'Read selected Knowledge export';
    const read = async (actionId, payload) => {
      context.signal.throwIfAborted();
      const response = await context.host.request('plugins.sessionAction', { pluginId: 'knowledge', actionId, payload });
      context.signal.throwIfAborted();
      if (response.ok !== true) throw new Error(response.error ?? 'Knowledge request failed');
      return response.result;
    };
    // The test creates its own fictional original with Knowledge's authenticated commands.
    window.financeFixtureSeed = async (parts) => {
      // Only authorized agent tools provision a new Knowledge store. Operators
      // read the established store, just as they do for an existing export.
      const session = await context.host.request('sessions.create', { label: 'Fictional finance setup', agentId: 'main' });
      await context.host.request('chat.send', { sessionKey: session.key, message: 'Prepare the fictional finance workspace.', idempotencyKey: crypto.randomUUID() });
      let ready = false;
      for (let attempt = 0; attempt < 90 && !ready; attempt++) {
        const state = await read('status', {});
        ready = state.store === 'ready';
        if (!ready) await new Promise(resolve => setTimeout(resolve, 350));
      }
      if (!ready) throw new Error('The fixture agent did not provision Knowledge');
      const requestId = crypto.randomUUID();
      let attachment;
      for (const [index, part] of parts.entries()) {
        attachment = await read('attach', { requestId, filename: 'fictional-transactions.csv', mediaType: 'text/csv', attribution: 'Fictional acceptance test', offset: part.offset, data: part.bytes, final: index === parts.length - 1 });
      }
      const saved = await read('save_page', { requestId: crypto.randomUUID(), title: 'Fictional transaction export', type: 'concept', body: 'Statement coverage from July through October.', attachments: [attachment.evidence] });
      if (saved.state !== 'published') throw new Error('Knowledge did not publish the fictional record');
      return { id: saved.id, path: attachment.evidence.path, sha256: attachment.evidence.sha256 };
    };
    let view;
    load.onclick = async () => {
      load.disabled = true;
      status.textContent = '';
      try {
        const spending = await loadFinanceSpending({
          month: '2026-10', through: '2026-10-20',
          sources: [{ locator: window.financeFixtureSelection, accounts: [{ accountId: 'fictional-account', coverage: [{ from: '2026-07-01', through: '2026-10-20' }] }] }],
          signal: context.signal, readAttachment: input => read('attachment', input)
        });
        view = mountFinanceDashboard(container, { ...report, spending, opportunities: spending.recurring }, { openSource(reference) {
          const result = doc.createElement('p');
          result.textContent = reference.export.id + ' / record ' + reference.record;
          container.append(result);
        } });
      } catch (error) {
        status.textContent = error.message;
        load.disabled = false;
      }
    };
    container.replaceChildren(title, load, status);
    return { dispose() { view?.dispose(); delete window.financeFixtureSeed; } };
  } });
  const removeNav = host.ui.registerNavigation({ id: 'finances', label: 'Fictional Finances', page: { id: 'finances' } });
  return () => { removeNav(); removePage(); };
} };
`);
const socket = createServer();
await new Promise((resolve, reject) => socket.once('error', reject).listen(0,'127.0.0.1',resolve));
const { port } = socket.address();
await new Promise(resolve => socket.close(resolve));
const credential = randomBytes(24).toString('hex');
const seedRequestId = randomUUID();
let seedModelCalls = 0;
let modelRequests = 0;
let advertisedKnowledgeTool = false;
const modelServer = createHttpServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return; }
  let raw = '';
  for await (const part of request) raw += part;
  const input = JSON.parse(raw);
  modelRequests++;
  const hasSeedTool = input.tools?.some(tool => tool.function?.name === 'knowledge_save_page');
  advertisedKnowledgeTool ||= Boolean(hasSeedTool);
  const seed = hasSeedTool &&
    input.messages.some(message => JSON.stringify(message.content ?? '').includes('Prepare the fictional finance workspace.')) &&
    !input.messages.some(message => message.role === 'tool');
  if (seed) seedModelCalls++;
  const delta = seed ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture_seed', type: 'function', function: {
    name: 'knowledge_save_page', arguments: JSON.stringify({ requestId: seedRequestId, title: 'Fictional finance workspace', type: 'concept', body: 'Isolated acceptance fixture.' })
  } }] } : { role: 'assistant', content: 'Fictional setup complete.' };
  const chunk = (content, reason) => JSON.stringify({ id: 'fixture-completion', object: 'chat.completion.chunk', created: 1, model: 'seed', choices: [{ index: 0, delta: content, finish_reason: reason }] });
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end('data: ' + chunk(delta, null) + '\n\ndata: ' + chunk({}, seed ? 'tool_calls' : 'stop') + '\n\ndata: [DONE]\n\n');
});
await new Promise((resolve, reject) => modelServer.once('error', reject).listen(0, '127.0.0.1', resolve));
const configFile = path.join(fixture, 'openclaw.json');
await writeFile(configFile, JSON.stringify({
  gateway: { mode: 'local', bind: 'loopback', port, auth: Object.fromEntries([['mode', 'token'], ['token', credential]]) },
  agents: { defaults: { workspace: work, skipBootstrap: true, model: { primary: 'fixture/seed' } } },
  tools: { profile: 'coding', alsoAllow: ['knowledge_save_page'], codeMode: { enabled: false }, toolSearch: false },
  models: { mode: 'replace', providers: { fixture: {
    baseUrl: 'http://127.0.0.1:' + modelServer.address().port + '/v1',
    ...Object.fromEntries([['apiKey', credential]]), api: 'openai-completions',
    request: { allowPrivateNetwork: true }, models: [{ id: 'seed', name: 'Fixture Seed' }]
  } } },
  discovery: { mdns: { mode: 'off' } },
  plugins: { slots: { memory: 'knowledge' }, allow: ['fictional-finances', 'knowledge'], load: { paths: [plugin] }, entries: { 'fictional-finances': { enabled: true }, knowledge: { enabled: true } } }
}));
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|LOCALAPPDATA|APPDATA|USERPROFILE)$/i.test(name)));
Object.assign(environment,{ OPENCLAW_CONFIG_PATH: configFile, OPENCLAW_HOME: fixture, OPENCLAW_STATE_DIR: state, OPENCLAW_DISABLE_BONJOUR: '1', OPENCLAW_NO_RESPAWN: '1' });
const processHandle = spawn(process.execPath,[path.join(runtime, bin.openclaw), 'gateway','run'],{ cwd: fixture, env: environment, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
let stdout = '', stderr = '';
processHandle.stdout.on('data', content => { stdout = (stdout + content).slice(-6000); });
processHandle.stderr.on('data', content => { stderr = (stderr + content).slice(-6000); });
let browser;
try {
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for(let attempt = 0; attempt < 220; attempt++) {
    if (processHandle.exitCode !== null) throw new Error('Isolated Gateway exited during startup');
    try { ready = (await fetch(origin, { signal: AbortSignal.timeout(1500) })).ok; } catch {}
    if (ready) break;
    await wait(350);
  }
  if (!ready) throw new Error('Isolated Gateway did not serve the Control UI');
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const requestUrl = new URL(route.request().url());
    return requestUrl.origin === origin || requestUrl.protocol === 'data:' ? route.continue() : route.abort();
  });
  await page.routeWebSocket(/.*/u, socket => {
    if (socket.url().startsWith(`ws://127.0.0.1:${port}/`)) socket.connectToServer();
    else socket.close();
  });
  const route = new URL('/plugin?plugin=fictional-finances&id=finances', origin);
  route.hash = new URLSearchParams([['token', credential]]).toString();
  await page.goto(route.href);
  try {
    await page.getByRole('heading',{ name: 'Fictional Finances Topic', exact: true }).waitFor({ timeout: 15000 });
  } catch {
    const body = (await page.locator('body').innerText()).replaceAll(credential, '[redacted]').slice(0, 2600);
    throw new Error('Native Finance mount did not appear: ' + body);
  }
  const exportBytes = Buffer.from([
    'transaction_id,date,account,amount,description,category,kind',
    'item-0000,2026-10-16,fictional-account,-124.00,Example Supply Co,Household,expense',
    ...['07','08','09'].map(month => 'prior-' + month + ',2026-' + month + '-14,fictional-account,-83.00,Example Supply Co,Household,expense'),
    ...['07','08','09','10'].map(month => 'music-' + month + ',2026-' + month + '-08,fictional-account,-30.00,Example Music,Entertainment,expense'),
    ...Array.from({ length: 1700 }, (_, index) => 'transfer-' + index + ',2026-10-14,fictional-account,1.00,Example transfer,,other')
  ].join('\n'));
  const parts = [];
  for (let offset = 0; offset < exportBytes.length; offset += 32_768) {
    parts.push({ offset, bytes: exportBytes.subarray(offset, offset + 32_768).toString('base64') });
  }
  const selection = await page.evaluate(async chunks => {
    window.financeFixtureSelection = await window.financeFixtureSeed(chunks);
    return window.financeFixtureSelection;
  }, parts);
  if (seedModelCalls !== 1) throw new Error('Expected one fixture model call to provision Knowledge');
  const selectExport = page.getByRole('button', { name: 'Read selected Knowledge export' });
  const finance = page.getByRole('heading', { name: 'Finances', exact: true });
  const failure = page.locator('[data-finance-load-status]').filter({ hasText: /\S/u });
  await page.evaluate(() => { window.financeFixtureSelection = { ...window.financeFixtureSelection, sha256: '0'.repeat(64) }; });
  await selectExport.click();
  await failure.waitFor({ timeout: 15_000 });
  if (await finance.count() || !/attachment unavailable|attachment changed/i.test(await failure.textContent())) {
    throw new Error('Knowledge did not reject the incorrect attachment digest');
  }
  await page.evaluate(source => { window.financeFixtureSelection = source; }, selection);
  await selectExport.click();
  try { await finance.waitFor({ timeout: 15_000 }); }
  catch { throw new Error('Selected export did not load: ' + (await failure.allTextContents()).join(' ')); }
  await page.getByRole('button', { name: /Household.*41\.00/ }).waitFor();
  await page.getByRole('checkbox',{ name: /Example Music/ }).check();
  const status = await page.getByRole('status').allTextContents();
  if (!status.some(line => line.includes('What-if: 9.3 months'))) throw new Error('Forecast did not update in installed Control UI');
  await page.getByRole('button',{ name:'Open source for Example Supply Co' }).click();
  await page.getByText(selection.id + ' / record 1',{ exact:true }).waitFor();
  console.log('Stock OpenClaw Control UI read a published Knowledge CSV, compared spending, and ran the what-if and source handoff.');
} catch (error) {
  console.error(String(error.message).replaceAll(credential, '[redacted]'));
  console.error(JSON.stringify({ modelRequests, advertisedKnowledgeTool, seedModelCalls }));
  console.error((stdout + '\n' + stderr).replaceAll(credential, '[redacted]').replaceAll(fixture, '[isolated fixture]'));
  process.exitCode = 1;
} finally {
  await browser?.close();
  processHandle.kill();
  modelServer.closeAllConnections();
  await new Promise(resolve => modelServer.close(resolve));
}
