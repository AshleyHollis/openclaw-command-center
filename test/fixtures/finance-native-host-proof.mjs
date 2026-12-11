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
await writeFile(path.join(plugin, 'server.mjs'), `
export default { id: 'fictional-finances', register(api) {
  api.registerGatewayMethod('command-center.v1.topics.get', ({ params, respond }) => {
    const topic = params.topicId === 'fictional-topic' ? { topicId: 'fictional-topic', name: 'Fictional Topic', lifecycle: 'active' } : null;
    respond(true, { topic });
  }, { scope: 'operator.read' });
} };
`);
await Promise.all([
  'finance-dashboard.mjs', 'finance-dashboard.css', 'finance-topic-page.mjs', 'finance-statement-evidence.mjs', 'finance-statement-selection-controls.mjs', 'finance-paypal-panel.mjs', 'finance-paypal-evidence.mjs', 'finance-csv.mjs', 'finance-plan-controls.mjs',
  'finance-bill-controls.mjs', 'outlook-web-link.mjs',
  'subscription-review-controls.mjs', 'subscription-review.mjs',
  'finance-knowledge-source.mjs', 'finance-recurring.mjs', 'finance-spending.mjs', 'finance-cash-panel.mjs', 'finance-cash-chart.mjs', 'finance-cash-projection.mjs',
  'finance-subscription-impact.mjs',
  'linked-topic-view.mjs', 'topic-knowledge.mjs', 'cooking-topic-page.mjs', 'cooking-offer-comparison.mjs', 'cooking-plan.mjs', 'shopping-plan-controls.mjs', 'cooking.css',
  'research-topic-page.mjs', 'research-options.mjs', 'topic-purchase-preview.mjs', 'topic-attachment-picker.mjs',
  'savings-comparison-panel.mjs', 'savings-comparison.mjs', 'savings-watch-controls.mjs', 'savings-collection-settings.mjs'
].map(name => copyFile(path.join(repo, 'dist', 'native-ui', name), path.join(assets, name))));
await writeFile(path.join(assets, 'entry.js'), `
import { createFinancePlanDrafts, mountLinkedFinanceTopicPage } from './finance-topic-page.mjs';
import { mountLinkedCookingTopicPage } from './cooking-topic-page.mjs';
import { mountLinkedResearchTopicPage } from './research-topic-page.mjs';
import { createTopicPurchasePreview } from './topic-purchase-preview.mjs';
export default { id: 'fictional-finances', activate(host) {
  const purchases = createTopicPurchasePreview(host);
  const plans = createFinancePlanDrafts(host);
  const removeFinances = host.ui.registerPage({ id: 'finances', label: 'Finances', mount: (surface, context) => mountLinkedFinanceTopicPage(surface, context, purchases, plans) });
  const removeCooking = host.ui.registerPage({ id: 'cooking', label: 'Cooking and Pantry', mount: mountLinkedCookingTopicPage });
  const removeResearch = host.ui.registerPage({ id: 'research', label: 'Research and Purchases', mount: (surface, context) => mountLinkedResearchTopicPage(surface, context, purchases) });
  const removeTopic = host.ui.registerPage({ id: 'topic', label: 'Fictional Topic', mount(container, context) {
    const doc = container.ownerDocument;
    const title = doc.createElement('h1');
    title.textContent = 'Fictional Topic';
    const open = doc.createElement('button');
    open.textContent = 'Open Finances';
    open.onclick = () => context.host.navigation.openPage({ id: 'finances', params: { topicId: 'fictional-topic' } });
    const cook = doc.createElement('button');
    cook.textContent = 'Open Cooking and Pantry';
    cook.onclick = () => context.host.navigation.openPage({ id: 'cooking', params: { topicId: 'fictional-topic' } });
    const research = doc.createElement('button');
    research.textContent = 'Open Research and Purchases';
    research.onclick = () => context.host.navigation.openPage({ id: 'research', params: { topicId: 'fictional-topic' } });
    const read = async (actionId, payload) => {
      context.signal.throwIfAborted();
      const response = await context.host.request('plugins.sessionAction', { pluginId: 'knowledge', actionId, payload });
      context.signal.throwIfAborted();
      if (response.ok !== true) throw new Error(response.error ?? 'Knowledge request failed');
      return response.result;
    };
    // The test creates its own fictional original with Knowledge's authenticated commands.
    window.financeFixtureSeed = async ({ parts, filename, mediaType, title, provision }) => {
      // Only authorized agent tools provision a new Knowledge store. Operators
      // read the established store, just as they do for an existing export.
      if (provision) {
        const session = await context.host.request('sessions.create', { label: 'Fictional finance setup', agentId: 'main' });
        await context.host.request('chat.send', { sessionKey: session.key, message: 'Prepare the fictional finance workspace.', idempotencyKey: crypto.randomUUID() });
      }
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
        attachment = await read('attach', { requestId, filename, mediaType, attribution: 'Fictional acceptance test', offset: part.offset, data: part.bytes, final: index === parts.length - 1 });
      }
      const saved = await read('save_page', { requestId: crypto.randomUUID(), title, type: 'concept', body: 'Isolated acceptance fixture.', attachments: [attachment.evidence] });
      if (saved.state !== 'published') throw new Error('Knowledge did not publish the fictional record');
      return { id: saved.id, path: attachment.evidence.path, sha256: attachment.evidence.sha256 };
    };
    container.replaceChildren(title, open, cook, research);
    return { dispose() { delete window.financeFixtureSeed; } };
  } });
  return () => { plans.dispose(); purchases.dispose(); removeTopic(); removeResearch(); removeCooking(); removeFinances(); };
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
  const browserContext = await browser.newContext({ reducedMotion: 'reduce' });
  await browserContext.route('**/*', route => {
    const requestUrl = new URL(route.request().url());
    return requestUrl.origin === origin || requestUrl.protocol === 'data:' ? route.continue() : route.abort();
  });
  await browserContext.routeWebSocket(/.*/u, socket => {
    if (socket.url().startsWith(`ws://127.0.0.1:${port}/`)) socket.connectToServer();
    else socket.close();
  });
  const page = await browserContext.newPage();
  const route = new URL('/plugin?plugin=fictional-finances&id=topic', origin);
  route.hash = new URLSearchParams([['token', credential]]).toString();
  await page.goto(route.href);
  try {
    await page.getByRole('heading',{ name: 'Fictional Topic', exact: true }).waitFor({ timeout: 15000 });
  } catch {
    const body = (await page.locator('body').innerText()).replaceAll(credential, '[redacted]').slice(0, 2600);
    throw new Error('Native Finance mount did not appear: ' + body);
  }
  const exportBytes = Buffer.from([
    '16/10/2026,-124.00,Example Supply Co,,,,,',
    ...['07','08','09'].map(month => `14/${month}/2026,-83.00,Example Supply Co,,,,,`),
    ...['07','08'].map(month => `08/${month}/2026,-75.00,Example Music archive,,,,,`),
    ...['09','10'].map(month => `08/${month}/2026,-75.00,Example Music,,,,,`),
    '17/10/2025,-120.00,Example annual membership,,,,,',
    '17/10/2026,-120.00,Example annual membership,,,,,',
    ...Array.from({ length: 1700 }, () => '14/10/2026,1.00,Example transfer,,,,,')
  ].join('\n'));
  const parts = [];
  for (let offset = 0; offset < exportBytes.length; offset += 32_768) {
    parts.push({ offset, bytes: exportBytes.subarray(offset, offset + 32_768).toString('base64') });
  }
  const selection = await page.evaluate(config => window.financeFixtureSeed(config), {
    parts, filename: 'fictional-transactions.csv', mediaType: 'text/csv', title: 'Fictional transaction export', provision: true
  });
  if (seedModelCalls !== 1) throw new Error('Expected one fixture model call to provision Knowledge');
  await page.getByRole('button', { name: 'Open Finances' }).click();
  try { await page.getByRole('heading', { name: 'Finances · Fictional Topic', exact: true }).waitFor({ timeout: 15_000 }); }
  catch { throw new Error('Finances Topic did not open: ' + (await page.locator('body').innerText()).slice(0, 1600)); }
  await page.getByLabel('Knowledge record ID or link').fill(selection.id);
  await page.getByRole('button', { name: 'Find CSV attachments' }).click();
  try { await page.getByText('1 verified CSV attachment found.', { exact: true }).waitFor({ timeout: 15_000 }); }
  catch { throw new Error('Knowledge picker did not find the CSV: ' + (await page.locator('[data-finance-source-status]').textContent())); }
  await page.getByRole('button', { name: 'Read selected CSV' }).click();
  await page.getByLabel('ANZ account label').fill('fictional-account');
  await page.getByLabel('Statement from', { exact: true }).fill('2025-10-01');
  await page.getByLabel('Statement through', { exact: true }).fill('2026-10-20');
  await page.getByRole('button', { name: 'Add statement' }).click();
  await page.getByText('1709 unclassified transactions are excluded from this comparison.').waitFor();
  const group = page.getByLabel('Transaction group');
  for (const [description, classification, category, payee] of [
    ['Example Supply Co', 'expense', 'Household'], ['Example Music', 'expense', 'Entertainment'],
    ['Example Music archive', 'expense', 'Entertainment', 'Example Music'],
    ['Example annual membership', 'expense', 'Memberships'], ['Example transfer', 'other', null]
  ]) {
    const direction = classification === 'expense' ? 'debit' : 'credit';
    await group.selectOption({ label: `${description} · fictional-account · ${direction}` });
    await page.getByLabel('Classification', { exact: true }).selectOption(classification);
    if (category) await page.getByLabel('Spending category').fill(category);
    if (payee) await page.getByLabel('Recurring payee (optional)').fill(payee);
    await page.getByRole('button', { name: 'Apply classification' }).click();
  }
  await page.getByRole('button', { name: /Household.*41\.00/ }).waitFor();
  await page.getByLabel('Savings goal', { exact: true }).fill('Workshop upgrade');
  await page.getByLabel('Target amount (AUD)').fill('6000');
  await page.getByLabel('Saved so far (AUD)').fill('1800');
  await page.getByLabel('Expected monthly saving (AUD)').fill('420');
  await page.getByRole('checkbox', { name: /Example Music/ }).check();
  const status = await page.getByRole('status').allTextContents();
  if (!status.some(line => line.includes('$900.00 estimated per year'))) throw new Error('Savings Review did not update in installed Control UI');
  await page.getByRole('checkbox', { name: /Example annual membership/ }).check();
  await page.getByRole('button', { name: 'Show cash projection' }).click();
  if (!(await page.getByRole('heading', { name: 'Cash projection', exact: true }).evaluate(node => node === document.activeElement))) throw new Error('Savings Review did not focus the cash projection');
  await page.getByLabel('Projection start', { exact: true }).fill('2026-10-20');
  await page.getByLabel('Available cash (AUD)', { exact: true }).fill('1000');
  await page.getByLabel('Monthly cash after regular income and costs (AUD)', { exact: true }).fill('500');
  await page.getByRole('button', { name: 'Add a bill or commitment' }).click();
  const bill = page.getByRole('group', { name: 'Commitment', exact: true });
  await bill.getByLabel('Name', { exact: true }).fill('Example renewal');
  await bill.getByLabel('Amount (AUD)', { exact: true }).fill('700');
  await page.getByText(/excludes commitments.*Example renewal/).waitFor();
  await bill.getByLabel('Upper estimate (AUD, optional)').fill('850');
  await bill.getByLabel('Repeats yearly').check();
  await bill.getByLabel('Due date').fill('2026-11-11');
  await page.getByLabel('Optional purchase (AUD)').fill('800');
  await page.getByLabel('Later purchase date').fill('2027-02-03');
  const projection = name => page.getByRole('region', { name, exact: true });
  await projection('Expected plan').getByText('Lowest first-year cash $300.00 on 2026-11-11', { exact: true }).waitFor();
  await projection('Buy now').getByText('Lowest first-year cash -$500.00 on 2026-11-11', { exact: true }).waitFor();
  await projection('Buy later').getByText('Lowest first-year cash -$260.00 on 2027-02-03', { exact: true }).waitFor();
  await projection('Cancel Example Music').getByText('Goal funding · 2027-07-20', { exact: true }).waitFor();
  await projection('Cancel Example Music').getByText('31 days sooner than the expected plan').waitFor();
  await page.getByRole('heading', { name: 'Cancel selected subscriptions' }).waitFor();
  await projection('Expected plan').getByText('Goal funding · 2027-08-20', { exact: true }).waitFor();
  await page.getByText('Goal funding · 2027-09-20', { exact: true }).first().waitFor();
  await page.getByText('Goal funding · 2027-09-20 to 2027-10-20', { exact: true }).waitFor();
  await page.getByRole('button', { name: /Household.*41\.00/ }).click();
  await page.getByRole('button', { name: 'Open source for Example Supply Co' }).click();
  const link = page.getByRole('link', { name: 'Open Knowledge source record for CSV row 1' });
  const source = new URL(await link.getAttribute('href'));
  if (source.origin !== origin || source.searchParams.get('p.record') !== selection.id || !(await link.evaluate(node => node === document.activeElement))) {
    throw new Error('Finance did not open the exact source link from the selected row');
  }
  const opened = browserContext.waitForEvent('page');
  await link.click();
  const knowledge = await opened;
  await knowledge.getByRole('heading', { name: 'Fictional transaction export', exact: true }).waitFor({ timeout: 15_000 });
  await knowledge.close();
  const householdPayee = page.getByText('Example Supply Co · +$41.00', { exact: true });
  await householdPayee.press('Enter');
  const priorCharge = page.locator('details').filter({ has: householdPayee }).getByRole('listitem').filter({ hasText: '2026-09-14' });
  await priorCharge.getByRole('button', { name: 'Open source for Example Supply Co' }).press('Enter');
  await page.getByRole('link', { name: 'Open Knowledge source record for CSV row 4', exact: true }).waitFor();
  await householdPayee.press('Enter');
  if (process.env.COMMAND_CENTER_FINANCE_DESKTOP_SCREENSHOT) {
    await page.getByRole('heading', { name: 'Expected plan' }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: process.env.COMMAND_CENTER_FINANCE_DESKTOP_SCREENSHOT, animations: 'disabled' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await group.evaluate(select => {
    if (select.getBoundingClientRect().right > select.closest('fieldset').getBoundingClientRect().right) {
      throw new Error('Transaction group selector overflows the phone layout');
    }
  });
  if (process.env.COMMAND_CENTER_FINANCE_PHONE_SCREENSHOT) {
    await page.getByRole('heading', { name: 'Expected plan' }).evaluate(element => element.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: process.env.COMMAND_CENTER_FINANCE_PHONE_SCREENSHOT, animations: 'disabled' });
  }
  await page.getByRole('button', { name: /^Remove statement fictional-transactions\.csv/ }).click();
  if (await page.getByRole('button', { name: /Household.*41\.00/ }).count()) throw new Error('Removed statement still contributes spending');
  if (await page.getByRole('heading', { name: 'Cancel Example Music', exact: true }).count()) throw new Error('Removed statement still contributes cancellation savings');
  await page.getByText('Goal funding · 2027-08-20', { exact: true }).waitFor();
  await page.getByLabel('Knowledge record ID or link').evaluate(input => {
    if (input !== document.activeElement) throw new Error('Removing the last source lost focus');
  });
  await page.getByRole('button', { name: 'Back to Topic' }).click();
  await page.getByRole('heading', { name: 'Fictional Topic', exact: true }).waitFor();
  const kitchen = {
    schemaVersion: 1,
    recipes: [
      { name: 'Example rice bowl', ingredients: [{ ingredient: 'Rice', quantity: 0.7, unit: 'kg' }, { ingredient: 'Beans', quantity: 2, unit: 'each' }] },
      { name: 'Example pasta', ingredients: [{ ingredient: 'Pasta', quantity: 500, unit: 'g' }, { ingredient: 'Tomatoes', quantity: 2, unit: 'each' }, { ingredient: 'Oil', quantity: 25, unit: 'ml' }] }
    ],
    pantry: [
      { ingredient: 'Rice', quantity: 200, unit: 'g' }, { ingredient: 'Beans', quantity: 0, unit: 'each' },
      { ingredient: 'Pasta', quantity: 100, unit: 'g' }, { ingredient: 'Tomatoes', quantity: 0, unit: 'each' },
      { ingredient: 'Oil', quantity: 80, unit: 'ml' }, { ingredient: 'Oil', quantity: 10, unit: 'ml' }
    ],
    prices: [
      { ingredient: 'Rice', quantity: 0.5, unit: 'kg', cents: 320, checkedOn: '2026-10-18', validThrough: '2026-10-21', available: true },
      { ingredient: 'Beans', quantity: 1, unit: 'each', cents: 125, checkedOn: '2026-10-18', validThrough: '2026-10-21', available: true },
      { ingredient: 'Pasta', quantity: 0.5, unit: 'kg', cents: 160, checkedOn: '2026-10-18', validThrough: '2026-10-19', available: true },
      { ingredient: 'Tomatoes', quantity: 2, unit: 'each', cents: 200, checkedOn: '2026-10-18', validThrough: '2026-10-21', available: false }
    ]
  };
  const seedKitchen = (data, filename, title) => page.evaluate(config => window.financeFixtureSeed(config), {
    parts: [{ offset: 0, bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, ...data })).toString('base64') }],
    filename, mediaType: 'application/json', title
  });
  const kitchenRecord = await seedKitchen({ recipes: kitchen.recipes }, 'fictional-recipes.json', 'Fictional recipe records');
  const pantryRecord = await seedKitchen({ pantry: kitchen.pantry, prices: kitchen.prices }, 'fictional-pantry.json', 'Fictional pantry records');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: 'Open Cooking and Pantry' }).click();
  await page.getByRole('heading', { name: 'Cooking and Pantry · Fictional Topic', exact: true }).waitFor();
  const wrongScope = new URL('/plugin', origin);
  wrongScope.search = new URLSearchParams({ plugin: 'knowledge', id: 'overview', 'p.record': kitchenRecord.id, 'p.agent': 'fictional-unrelated' }).toString();
  await page.getByLabel('Knowledge record ID or link').fill(wrongScope.href);
  await page.getByRole('button', { name: 'Find kitchen attachments' }).press('Enter');
  await page.getByText('That record link belongs to a different Knowledge store.', { exact: true }).waitFor();
  for (const [record, name] of [[kitchenRecord, 'fictional-recipes.json'], [pantryRecord, 'fictional-pantry.json']]) {
    await page.getByLabel('Knowledge record ID or link').fill(record.id);
    await page.getByRole('button', { name: 'Find kitchen attachments' }).press('Enter');
    await page.getByText('Select a verified kitchen attachment.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Load selected attachment' }).press('Enter');
    await page.getByText(`Loaded ${name}.`, { exact: true }).waitFor();
  }
  await page.getByLabel('Shopping date').fill('2026-10-20');
  await page.getByRole('button', { name: 'Add meal', exact: true }).press('Enter');
  await page.getByText('Estimated shop total $5.70', { exact: true }).waitFor();
  const price = page.getByRole('link', { name: 'Price checked 2026-10-18' }).first();
  if (new URL(await price.getAttribute('href')).searchParams.get('p.record') !== pantryRecord.id) throw new Error('Grocery quote lost its exact Knowledge source');
  if (process.env.COMMAND_CENTER_COOKING_DESKTOP_SCREENSHOT) {
    await page.getByRole('heading', { name: 'Grocery list', exact: true }).evaluate(element => element.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: process.env.COMMAND_CENTER_COOKING_DESKTOP_SCREENSHOT, animations: 'disabled' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('Meal 1').press('ArrowDown');
  await page.getByText('Priced groceries $0.00 · 3 items need checking', { exact: true }).waitFor();
  await page.getByText(/Price check is out of date/).waitFor();
  await page.getByText(/Unavailable at checked sources/).waitFor();
  await page.getByText(/Conflicting quantities or units/).waitFor();
  if (await page.evaluate(() => document.documentElement.scrollWidth) > 390) throw new Error('Cooking and Pantry overflows the phone layout');
  if (process.env.COMMAND_CENTER_COOKING_PHONE_SCREENSHOT) {
    await page.getByRole('heading', { name: 'Grocery list', exact: true }).evaluate(element => element.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: process.env.COMMAND_CENTER_COOKING_PHONE_SCREENSHOT, animations: 'disabled' });
  }
  await page.getByRole('button', { name: 'Back to Topic' }).press('Enter');
  await page.getByRole('heading', { name: 'Fictional Topic', exact: true }).waitFor();
  const evidence = await seedKitchen({ detail: 'Fictional equipment receipt and manual.' }, 'fictional-equipment-evidence.json', 'Fictional equipment evidence');
  const shortlist = await seedKitchen({
    options: [
      { id: 'example-a', name: 'Example water system A', compatibility: 'verified', finding: 'Supplier documentation fits the recorded dimensions.', evidence: evidence.id,
        quote: { version: 'Q-17', cents: 80000, checkedOn: '2026-10-18', expiresOn: '2026-10-25', deliveryOn: '2026-11-22', evidence: evidence.id } },
      { id: 'example-b', name: 'Example water system B', compatibility: 'uncertain', finding: 'The supplier has yet to confirm the connection size.',
        quote: { version: 'Q-5', cents: 65000, checkedOn: '2026-10-12', expiresOn: '2026-10-19' } }
    ],
    equipment: [
      { name: 'Existing example system', purchased: { date: '2024-05-13', evidence: evidence.id },
        installed: { date: '2024-05-22', evidence: evidence.id }, manual: evidence.id }
    ]
  }, 'fictional-research.json', 'Fictional equipment shortlist');
  await page.getByRole('button', { name: 'Open Research and Purchases' }).click();
  await page.getByRole('heading', { name: 'Research and Purchases · Fictional Topic', exact: true }).waitFor();
  await page.getByLabel('Review date').fill('2026-10-20');
  await page.getByLabel('Knowledge record ID or link').fill(shortlist.id);
  await page.getByRole('button', { name: 'Find research attachments' }).click();
  await page.getByText('Select a verified research attachment.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Load research options' }).click();
  await page.getByRole('region', { name: 'Example water system B', exact: true }).getByText(/Expired quote/).waitFor();
  if (await page.getByRole('button', { name: 'Preview Example water system B in Finances' }).count()) throw new Error('Expired quote can enter the cash preview');
  await page.getByRole('link', { name: 'Installed 2024-05-22', exact: true }).waitFor();
  if (await page.getByRole('link', { name: /Delivered/ }).count()) throw new Error('The equipment view inferred delivery from installation');
  if (new URL(await page.getByRole('link', { name: 'Manual', exact: true }).getAttribute('href')).searchParams.get('p.record') !== evidence.id) {
    throw new Error('Equipment manual lost its exact Knowledge record');
  }
  if (process.env.COMMAND_CENTER_RESEARCH_PHONE_SCREENSHOT) {
    await page.getByRole('heading', { name: 'Example water system A', exact: true }).evaluate(element => element.scrollIntoView({ block: 'center' }));
    await page.screenshot({ path: process.env.COMMAND_CENTER_RESEARCH_PHONE_SCREENSHOT, animations: 'disabled' });
  }
  await page.getByRole('checkbox', { name: 'Example water system B', exact: true }).uncheck();
  await page.getByRole('button', { name: 'Preview Example water system A in Finances' }).press('Enter');
  await page.getByRole('heading', { name: 'Finances · Fictional Topic', exact: true }).waitFor();
  const purchaseSource = page.getByRole('link', { name: 'Open purchase evidence', exact: true });
  await purchaseSource.waitFor();
  if (await page.getByLabel('Optional purchase (AUD)').inputValue() !== '800.00') throw new Error('Finances did not receive the verified quote amount');
  if (new URL(await purchaseSource.getAttribute('href')).searchParams.get('p.record') !== shortlist.id) throw new Error('Finances lost the quoted source version');
  await projection('Expected plan').getByText('Lowest first-year cash $300.00 on 2026-11-11', { exact: true }).waitFor();
  await projection('Expected plan').getByText('Goal funding · 2027-08-20', { exact: true }).waitFor();
  if (await page.getByLabel('Later purchase date').inputValue()) throw new Error('The old optional purchase date leaked into a different quote scenario');
  await page.getByRole('button', { name: 'Remove commitment' }).press('Enter');
  await page.getByRole('region', { name: 'Buy now', exact: true }).getByText('Lowest first-year cash $200.00 on 2026-10-20', { exact: true }).waitFor();
  await page.getByRole('region', { name: 'Expected plan', exact: true }).getByText('Lowest first-year cash $1,000.00 on 2026-10-20', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Return to research comparison', exact: true }).press('Enter');
  const restoredQuote = page.getByRole('heading', { name: 'Example water system A', exact: true });
  await restoredQuote.waitFor();
  if (await page.getByLabel('Review date').inputValue() !== '2026-10-20' || await page.getByRole('checkbox', { name: 'Example water system B', exact: true }).isChecked()) {
    throw new Error('The original research comparison was not restored');
  }
  if (!await restoredQuote.evaluate(heading => heading === heading.getRootNode().activeElement)) throw new Error('Returning did not focus the original research option');
  await page.getByRole('button', { name: 'Back to Topic', exact: true }).press('Enter');
  await page.getByRole('heading', { name: 'Fictional Topic', exact: true }).waitFor();
  const pack = { productId: 'fictional-soda', size: 250, unit: 'ml', count: 4 };
  const deal = (provider, cents) => ({ ...pack, provider, cents, available: true, checkedOn: '2026-10-18', expiresOn: '2026-10-22', evidence: evidence.id });
  const savingsRecord = await seedKitchen({
    review: { lastOn: '2026-10-06', everyDays: 14 },
    products: [{ ...pack, name: 'Example soda', quantity: 3, usual: deal('Usual shop', 800),
      offers: [deal('Exact shop', 650), { ...deal('Different pack', 500), count: 6 }] }],
    policies: [{ name: 'Example home policy', renewalOn: '2026-11-06',
      current: { provider: 'Example Mutual', premiumCents: 120000, excessCents: 50000, cover: ['Storm', 'Flood'], exclusions: [], endsOn: '2026-11-05' },
      quotes: [{ provider: 'Example Cover', premiumCents: 98000, excessCents: 80000, cover: ['Storm'], exclusions: ['Flood'],
        checkedOn: '2026-10-18', expiresOn: '2026-10-22', startsOn: '2026-11-08', evidence: evidence.id }] }]
  }, 'fictional-savings.json', 'Fictional savings comparison');
  await page.getByRole('button', { name: 'Open Finances', exact: true }).press('Enter');
  await page.getByText('Watched deals and insurance renewals', { exact: true }).click();
  await page.getByLabel('Savings review date').fill('2026-10-20');
  await page.getByLabel('Knowledge record for savings comparisons').fill(savingsRecord.id);
  await page.getByRole('button', { name: 'Find savings attachments' }).click();
  await page.getByText('Select a verified savings attachment.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Load savings options' }).click();
  await page.getByText('Source review due 2026-10-20', { exact: true }).waitFor();
  await page.getByText('$4.50 estimated saving', { exact: true }).waitFor();
  await page.getByLabel('Planned packs for Example soda').fill('5');
  await page.getByText('$7.50 estimated saving', { exact: true }).waitFor();
  await page.getByText('Different product or pack size', { exact: true }).waitFor();
  await page.getByText(/\$980\.00 per year.*\$800\.00 excess.*\$220\.00 lower/).waitFor();
  await page.getByText(/Potential 2-day coverage gap/).waitFor();
  await page.getByText('New exclusions · Flood', { exact: true }).waitFor();
  const policyEvidence = page.getByRole('link', { name: 'Open insurance quote evidence', exact: true });
  if (new URL(await policyEvidence.getAttribute('href')).searchParams.get('p.record') !== evidence.id) throw new Error('Insurance quote did not preserve its source');
  if (process.env.COMMAND_CENTER_SAVINGS_PHONE_SCREENSHOT) {
    await page.getByRole('heading', { name: 'Example home policy', exact: true }).evaluate(element => element.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: process.env.COMMAND_CENTER_SAVINGS_PHONE_SCREENSHOT, animations: 'disabled' });
  }
  console.log('Stock OpenClaw Control UI verified Finances, Cooking and Pantry, Research, and watched deals and renewals.');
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
