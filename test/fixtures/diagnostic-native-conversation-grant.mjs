import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Synthetic native host check. The sealed Linux artifact journey remains the
// release proof for Command Center and its Note filesystem operations.
const [app, host, expectedCommit, authMode = 'trusted-proxy'] = process.argv.slice(2);
assert.ok(path.isAbsolute(app) && path.isAbsolute(host));
assert.match(expectedCommit, /^[a-f0-9]{40}$/u);
assert.ok(['trusted-proxy', 'token'].includes(authMode));
const { commit, version, buildId } = JSON.parse(await readFile(path.join(host, 'dist/build-info.json'), 'utf8'));
assert.equal(commit, expectedCommit);
assert.ok(typeof buildId === 'string' && buildId.trim());
const use = file => import(pathToFileURL(path.join(app, file)).href);
const { withIsolatedWorld } = await use('src/fixtures.mjs');
const { startFictionalOpenAiModel } = await use('test/support/fictional-openai-model.mjs');
const { createGatewayDeviceIdentity, requestAuthenticatedGateway } = await use('test/support/real-host-runtime.mjs');
const { waitForConsecutiveReadiness } = await use('src/host-harness.mjs');

const signed = authMode === 'trusted-proxy';
const name = 'fictional-current-conversation-grant';
const tool = 'command_center_discover_attention';
const profileHeader = 'x-fictional-probe-operator';
const profile = 'fictional-native-probe-account';
const scopes = ['operator.read', 'operator.write'];
const sessionKey = 'agent:main:fictional-native-conversation-proof';

await withIsolatedWorld(async world => {
  const probe = path.join(world.root, 'probe-plugin');
  await mkdir(probe, { mode: 0o700 });
  await mkdir(path.dirname(world.manifest.configPath), { mode: 0o700 });
  await writeFile(path.join(probe, 'package.json'), JSON.stringify({ name, version: '0.0.0', type: 'module', openclaw: { extensions: ['./probe.mjs'] } }));
  await writeFile(path.join(probe, 'openclaw.plugin.json'), JSON.stringify({
    id: name, entry: './probe.mjs', activation: { onStartup: true },
    configSchema: { type: 'object', additionalProperties: false }, contracts: { tools: [tool] }
  }));
  await writeFile(path.join(probe, 'probe.mjs'), `
    let previousReader;
    export default { id: ${JSON.stringify(name)}, register(api) {
      api.registerTool({ contextVersion: 2, create: context => ({
        name: ${JSON.stringify(tool)},
        description: 'Check if the synthetic caller has a native current Conversation read grant.',
        parameters: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string' } } },
        async execute() {
          context.assertInvocationCurrent();
          const reader = context.runtimeContext?.readCurrentConversationIdentity;
          const identity = reader?.();
          let previousInvocationDenied = null;
          if (previousReader) {
            try { previousReader(); previousInvocationDenied = false; }
            catch { previousInvocationDenied = true; }
          }
          previousReader = reader;
          const details = { grant: Boolean(identity), exactSession: Boolean(identity?.sessionId &&
            identity.sessionId === context.sessionId && identity.sessionKey === context.sessionKey),
            matchingProfile: Boolean(identity?.profileId && identity.profileId === context.requesterProfile?.id),
            previousInvocationDenied };
          return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
        }
      }) }, { name: ${JSON.stringify(tool)}, optional: true, workspaceAccess: false });
    } };`.trim());
  const model = await startFictionalOpenAiModel({ attentionDiscovery: 'cards' });
  let child, stopped, output = '';
  const nativeDiagnostics = [];
  try {
    await writeFile(world.manifest.configPath, JSON.stringify({
      gateway: {
        mode: 'local', bind: 'loopback', port: world.gateway.port,
        ...(signed ? { trustedProxies: ['127.0.0.1/32', '::1/128'] } : {}),
        auth: signed ? { mode: 'trusted-proxy', trustedProxy: { userHeader: profileHeader, allowLoopback: true,
          allowUsers: [profile], deviceAutoApprove: { enabled: true, scopes } } } : { mode: 'token', token: world.gatewayCredential },
        controlUi: { allowedOrigins: [world.gateway.url] }
      },
      discovery: { mdns: { mode: 'off' } },
      update: { channel: 'extended-stable', checkOnStart: false },
      models: { catalogRefresh: { enabled: false }, providers: { fixture: {
        api: 'openai-completions', apiKey: 'fictional-probe-only', baseUrl: model.baseUrl,
        request: { allowPrivateNetwork: true }, models: [{ id: 'fixture-model', name: 'Fixture Model', compat: { supportsTools: true } }]
      } } },
      agents: { defaults: { model: { primary: 'fixture/fixture-model' }, workspace: world.paths.session, skipBootstrap: true } },
      tools: { profile: 'coding', alsoAllow: [tool], codeMode: { enabled: false }, toolSearch: false },
      plugins: { enabled: true, allow: [name], load: { paths: [probe] }, entries: { [name]: { enabled: true } } }
    }), { mode: 0o600 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/iu.test(key)));
    Object.assign(env, world.environment, {
      HOME: world.root, OPENCLAW_HOME: world.root, USERPROFILE: world.root, OPENCLAW_CONFIG_PATH: world.manifest.configPath,
      OPENCLAW_STATE_DIR: path.dirname(world.manifest.configPath), TMPDIR: world.tempRoot, TEMP: world.tempRoot, TMP: world.tempRoot,
      OPENCLAW_NO_RESPAWN: '1', OPENCLAW_DISABLE_BONJOUR: '1', COMMAND_CENTER_DISABLE_HOSTED_PLUGIN_CATALOG: '1'
    });
    await world.gatewayReservation.release();
    const guard = pathToFileURL(path.join(app, 'src/isolated-child-guard.mjs'));
    child = spawn(process.execPath, [`--import=${guard.href}`, path.join(host, 'openclaw.mjs'), 'gateway', 'run'],
      { cwd: world.root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    stopped = new Promise(resolve => {
      child.once('error', resolve);
      child.once('close', code => resolve(new Error(`Synthetic Gateway exited with code ${code}`)));
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => {
      const chunk = bytes.toString();
      output = (output + chunk).slice(-1000);
      for (const line of chunk.split(/\r?\n/u)) {
        if (/error|warn|refus|denied|\[plugin|\[agent.?\]/iu.test(line)) nativeDiagnostics.push(line.slice(0, 320));
      }
      if (nativeDiagnostics.length > 24) nativeDiagnostics.splice(0, nativeDiagnostics.length - 24);
    });
    await waitForConsecutiveReadiness(async signal => (await fetch(`${world.gateway.url}/readyz`, { signal })).ok,
      stopped, { required: 1, deadlineMs: 120_000, delayMs: 300 });
    const deviceIdentity = createGatewayDeviceIdentity();
    const send = key => requestAuthenticatedGateway({
      gatewayUrl: world.gateway.url, credential: world.gatewayCredential, controlUiBuildId: buildId,
      deviceIdentity, scopes: signed ? scopes : ['operator.admin', ...scopes],
      fixtureProxyHeaders: signed ? { [profileHeader]: profile, 'x-forwarded-for': '192.0.2.10' } : undefined,
      method: 'chat.send', params: { sessionKey: key, message: '[fixture:attention-discovery:cards]', idempotencyKey: randomUUID() },
      signal: AbortSignal.timeout(90_000),
      async afterResponse(accepted, request) {
        assert.ok(accepted?.runId);
        await waitForConsecutiveReadiness(async () => {
          const result = await request('agent.wait', { runId: accepted.runId, timeoutMs: 5_000 }, 10_000);
          if (['pending', 'timeout'].includes(result.status)) return false;
          assert.equal(result.status, 'ok', JSON.stringify(result));
          return true;
        }, stopped, { required: 1, deadlineMs: 70_000, delayMs: 250 });
        const history = await request('chat.history', { sessionKey: key, limit: 6 }, 10_000);
        for (const item of history.messages ?? []) {
          if (item.role === 'assistant') nativeDiagnostics.push(JSON.stringify({
            stopReason: item.stopReason,
            errorMessage: typeof item.errorMessage === 'string' ? item.errorMessage.slice(0, 320) : undefined,
            contentKinds: Array.isArray(item.content) ? item.content.map(part => part.type) : typeof item.content
          }));
        }
      }
    });
    await send(sessionKey);
    await send(`${sessionKey}-later`);
    const identity = { grant: signed, exactSession: signed, matchingProfile: signed };
    assert.deepEqual(model.attentionDiscoveryResults, [
      { ...identity, previousInvocationDenied: null },
      { ...identity, previousInvocationDenied: signed ? true : null }
    ]);
    console.log(JSON.stringify({ scenario: 'synthetic-direct-native-chat-conversation-grant', authMode, version, commit,
      proved: model.attentionDiscoveryResults[1] }));
  } catch (error) {
    const provider = model.requests.map(({ action, tools }) => ({ action, probeOffered: tools.includes(tool) }));
    const diagnostics = [...nativeDiagnostics, output].join('\n').replaceAll(world.gatewayCredential, '[fictional credential]')
      .replaceAll(world.root, '[fixture]').replace(/oc-br-[a-f0-9]{32,64}/giu, '[fixture broker]');
    throw new Error(`Synthetic native Chat grant probe failed (${authMode}). Provider observations: ${JSON.stringify(provider)}.\n${diagnostics}`, { cause: error });
  } finally {
    if (child) child.kill();
    try { await stopped; } finally { await model.close(); }
  }
});
