import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const [base, repo] = process.argv.slice(2);
if (!base || !repo) throw new Error('Pass the isolated OpenClaw npm installation and the Command Center checkout.');
const runtime = path.join(base, 'node_modules', 'openclaw');
const { bin, version } = JSON.parse(await readFile(path.join(runtime, 'package.json'), 'utf8'));
if (version !== '2026.12.1') throw new Error('This proof requires the stock OpenClaw 2026.12.1 npm package.');
const { chromium } = await import(pathToFileURL(path.join(repo, 'node_modules', 'playwright', 'index.mjs')));
const fixture = await mkdtemp(path.join(base, 'fixture-'));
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
await writeFile(path.join(assets, 'entry.js'), `
import { mountFinanceDashboard } from './finance-dashboard.js';
const report = {
  coverage: 'Fictional export through 20 October.',
  goal: { name: 'Workshop upgrade', savedCents: 180000, targetCents: 600000, monthlyCents: 42000 },
  spending: { status: 'ready', periods: [{ through: '2026-10-20' }], categories: [{ id: 'household', name: 'Household', currentCents: 12400, previousCents: 8300, baselineCents: 8300, charges: [{ date: '2026-10-16', description: 'Example Supply Co', amountCents: 12400, sourceReference: 'fictional-charge-r2' }] }] },
  opportunities: [{ name: 'Example Music', monthlyCents: 3000 }]
};
export default { id: 'fictional-finances', activate(host) {
  const removePage = host.ui.registerPage({ id: 'finances', label: 'Fictional Finances', mount(container) {
    return mountFinanceDashboard(container, report, { openSource(reference) {
      const result = container.ownerDocument.createElement('p');
      result.textContent = reference;
      container.append(result);
    } });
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
const configFile = path.join(fixture, 'openclaw.json');
await writeFile(configFile, JSON.stringify({
  gateway: { mode: 'local', bind: 'loopback', port, auth: Object.fromEntries([['mode', 'token'], ['token', credential]]) },
  agents: { defaults: { workspace: work } },
  discovery: { mdns: { mode: 'off' } },
  plugins: { allow: ['fictional-finances'], load: { paths: [plugin] }, entries: { 'fictional-finances': { enabled: true } } }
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
    await page.getByRole('heading',{ name: 'Finances', exact: true }).waitFor({ timeout: 15000 });
  } catch {
    const body = (await page.locator('body').innerText()).replaceAll(credential, '[redacted]').slice(0, 2600);
    throw new Error('Native Finance mount did not appear: ' + body);
  }
  await page.getByRole('checkbox',{ name: /Example Music/ }).check();
  const status = await page.getByRole('status').allTextContents();
  if (!status.some(line => line.includes('What-if: 9.3 months'))) throw new Error('Forecast did not update in installed Control UI');
  await page.getByRole('button',{ name:'Open source for Example Supply Co' }).click();
  await page.getByText('fictional-charge-r2',{ exact:true }).waitFor();
  console.log('Stock OpenClaw Control UI mounted the fictional Finances plugin and ran its what-if and source handoff.');
} catch (error) {
  console.error(String(error.message).replaceAll(credential, '[redacted]'));
  console.error((stdout + '\n' + stderr).replaceAll(credential, '[redacted]').replaceAll(fixture, '[isolated fixture]'));
  process.exitCode = 1;
} finally {
  await browser?.close();
  processHandle.kill();
}
