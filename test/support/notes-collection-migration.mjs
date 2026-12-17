import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { build, readBuiltReceipt } from '../../src/build.mjs';
import { withIsolatedWorld } from '../../src/fixtures.mjs';
import {
  assertNoFatalHostOutput, assertRecordedChildTraffic, launchPinnedHost, parseHostDescriptor,
  restartPinnedHost, stopPinnedHost, verifyHost, waitForConsecutiveReadiness
} from '../../src/host-harness.mjs';
import { readAttentionStartupReadiness } from './attention-startup-readiness.mjs';
import { migrateCollection } from './notes-collection-fixture.mjs';
import { requestAuthenticatedGateway } from './real-host-runtime.mjs';
import { startFictionalOpenAiModel } from './fictional-openai-model.mjs';
import { configureRecallProvider } from './notes-recall-diagnostics.mjs';

// This probes Memory Core's documented replacement for QMD. Knowledge and Topic
// recall use different providers. All model requests stay on loopback.
export function registerCollectionMigration(askFresh) {
  test('Memory Core migrates scoped QMD Notes and serves fresh lexical citations across restart',
  { timeout: 480_000 }, async t => {
    const { signal } = t;
    const descriptor = parseHostDescriptor();
    const host = await verifyHost(descriptor);
    const buildReceipt = await (process.env.COMMAND_CENTER_SEALED_CANDIDATE === '1' ? readBuiltReceipt() : build());
    await withIsolatedWorld(async world => {
      let run;
      const stop = async () => {
        if (!run) return;
        await stopPinnedHost(run.child);
        await run.outputDrained;
        assertNoFatalHostOutput(run.diagnostics);
      };
      try {
        const fixture = await migrateCollection(world, host, signal);
        await assertRecordedChildTraffic(world);
        const model = await startFictionalOpenAiModel({ memoryCollection: true });
        t.after(() => model.close());
        const config = JSON.parse(await readFile(world.manifest.configPath, 'utf8'));
        configureRecallProvider(config, model.baseUrl);
        await writeFile(world.manifest.configPath, JSON.stringify(config));
        const rpc = async (method, params, scopes = ['operator.read'], requestSignal = signal) => {
          const response = await requestAuthenticatedGateway({
            gatewayUrl: world.gateway.url, credential: world.gatewayCredential, signal: requestSignal,
            method, params, scopes, requireExactScopes: true, responseTimeoutMs: 30_000
          });
          return response.result ?? response;
        };
        const start = async () => {
          run = run ? await restartPinnedHost(run, { signal })
            : await launchPinnedHost({ descriptor, world, buildReceipt, signal });
          await waitForConsecutiveReadiness(probe => readAttentionStartupReadiness({ world, signal: probe }),
            run.earlyExit, { required: 1, deadlineMs: 120_000, delayMs: 250, signal });
          // A resident manager starts dirty even with a populated index. Wait for
          // watcher sync without warming the evidence query or opening a chat.
          for (const agentId of ['main', 'other']) {
            await waitForConsecutiveReadiness(async probe => {
              let reply;
              try {
                reply = await rpc('memory.search', { agentId, query: 'xqzreadinessprobe' }, ['operator.read'], probe);
              } catch (error) {
                // Gateway readiness can precede startup inspection of this agent's database.
                if (error.message?.startsWith(`Authenticated memory.search failed: UNAVAILABLE (Agent ${agentId} (`) &&
                    error.message.includes(`): Agent ${agentId} has not completed startup inspection and preparation.`)) return false;
                throw error;
              }
              assert.equal(reply.agentId, agentId);
              assert.equal(reply.provider, 'none');
              if (reply.stale && reply.warning === 'Memory index has pending updates. Results use the last published index.') return false;
              assert.ok(!reply.stale && !reply.warning && !reply.action);
              assert.deepEqual(reply.results, []);
              return true;
            }, run.earlyExit, { required: 1, deadlineMs: 30_000, delayMs: 300, signal });
          }
        };
        const search = async (query, agentId = 'main') => {
          const reply = await rpc('memory.search', { agentId, query });
          assert.equal(reply.agentId, agentId);
          assert.equal(reply.provider, 'none');
          assert.ok(!reply.stale && !reply.warning);
          assert.ok(Array.isArray(reply.results));
          return reply.results;
        };
        const checkCitation = (hits, key, agent) => {
          assert.equal(hits.length, 1, `Expected exactly one ${key} citation for ${agent}`);
          const [hit] = hits;
          assert.equal(hit.source, 'memory');
          const workspace = agent === 'main' ? fixture.workspace : fixture.other;
          assert.equal(path.resolve(workspace, hit.path), fixture.files[key]);
          assert.ok(hit.startLine === 1 && hit.endLine >= 2 && hit.endLine <= 3);
          assert.ok(hit.snippet.includes(fixture.notes[key]));
        };
        const expectNote = async (key, phrase, agent = 'main') =>
          checkCitation(await search(phrase, agent), key, agent);
        const checkChat = async () => {
          const sessionKey = `agent:main:collection:${randomUUID()}`;
          const created = await rpc('sessions.create', { agentId: 'main', key: sessionKey },
            ['operator.read', 'operator.write']);
          assert.equal(created.key, sessionKey);
          assert.ok(created.sessionId && !created.runStarted);
          const before = model.recallResults.length;
          const answer = await askFresh({ host: run, signal, rpc, sessionKey, sessionId: created.sessionId,
            message: '[fixture:collection] What did we record for Larkspur? Give both findings and cite each source.' });
          assert.equal(model.recallResults.length, before + 1);
          const { results } = model.recallResults.at(-1);
          assert.equal(results.length, 2);
          for (const key of ['ledger', 'crossing']) {
            const hits = results.filter(hit => path.resolve(fixture.workspace, hit.path) === fixture.files[key]);
            checkCitation(hits, key, 'main');
            const [hit] = hits;
            assert.equal(hit.citation, `${hit.path}#L1-L${hit.endLine}`);
            const markdown = await readFile(fixture.files[key], 'utf8');
            assert.equal(hit.snippet, `${markdown.trimEnd()}\n\nSource: ${hit.citation}`);
          }
          assert.equal(answer.trim(), results.map(hit => hit.snippet).join('\n\n').trim());
          assert.doesNotMatch(answer, /onyx beacon|excluded\.md|sapphire observatory/iu);
        };
        const checkScope = async () => {
          await expectNote('ledger', 'ruby filament');
          await expectNote('separate', 'sapphire observatory', 'other');
          assert.deepEqual(await search('onyx beacon'), []);
          assert.deepEqual(await search('sapphire observatory'), []);
        };
        await start();
        await checkChat();
        await checkScope();
        await expectNote('crossing', 'violet catamaran');
        await expectNote('retired', 'jade mooring');
        assert.deepEqual(await search('violet catamaran', 'other'), []);
        await expectNote('crossing', 'Which boat carries navigation gear?');
        const paraphrase = await search('Which sailboat holds navigation instruments?');
        if (paraphrase.length) checkCitation(paraphrase, 'crossing', 'main');
        t.diagnostic(`Lexical fallback only. The query sharing “carries” matched. The synonym-only query ${paraphrase.length ? 'matched' : 'missed'}. No embedding model was loaded.`);

        await start();
        await checkChat();
        await expectNote('ledger', 'ruby filament');
        await expectNote('crossing', 'violet catamaran');
        await stop();
        await world.gatewayReservation.reacquire({ signal });
        try { await fixture.refresh(); }
        finally { await world.gatewayReservation.release(); }
        await start();
        await checkChat();
        await checkScope();
        await expectNote('crossing', 'amber ferry');
        assert.deepEqual(await search('amber ferry', 'other'), []);
        assert.deepEqual(await search('violet catamaran'), []);
        assert.deepEqual(await search('jade mooring'), []);
      } finally {
        try { await stop(); }
        finally { await assertRecordedChildTraffic(world); }
      }
    }, { candidateRoot: process.cwd() });
  });
}
