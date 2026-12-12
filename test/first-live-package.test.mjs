import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build, distRoot } from '../src/build.mjs';

test('the built first-live plugin can register without optional services or missing release-policy modules', async t => {
  const receipt = await build();
  const { default: plugin } = await import(pathToFileURL(path.join(distRoot, 'plugin.mjs')).href);
  const services = [];
  const tools = [];
  const methods = new Map();
  let previewFactory;
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'fictional-first-live-package-'));
  t.after(async () => {
    try { await services[0]?.stop(); }
    finally { await rm(stateDir, { recursive: true, force: true }); }
  });
  plugin.register({ pluginConfig: {}, runtime: { state: { resolveStateDir: () => stateDir } }, logger: { warn() {} },
    get notifications() { assert.fail('The built plugin must not acquire optional notification authority.'); },
    registerGatewayMethod(method, handler) { methods.set(method, handler); }, registerHttpRoute() {},
    registerTool(tool, options) {
      tools.push(options?.name);
      assert.equal(options?.optional, true);
      if (['command_center_plan_intake_source', 'command_center_preview_attention_plan', 'command_center_discover_attention'].includes(options.name)) {
        assert.deepEqual(Object.keys(tool).sort(), ['contextVersion', 'create']);
        assert.equal(tool.contextVersion, 2);
        assert.equal(typeof tool.create, 'function');
        if (options.name === 'command_center_preview_attention_plan') {
          assert.equal(options.workspaceAccess, false);
          previewFactory = tool.create;
        }
      } else assert.equal(typeof tool, 'function');
    },
    registerService(service) { services.push(service); }
  });
  assert.equal(services.length, 1);
  await services[0].start();
  const preview = previewFactory({ assertInvocationCurrent() {} });
  const draft = await preview.execute('fictional-plan-call', {
    planId: 'annual-inspection', timeZone: 'Australia/Brisbane',
    steps: [{ stepId: 'test-equipment', title: 'Test equipment', completionCondition: 'Record the test result.',
      due: { kind: 'none' }, reminder: { kind: 'none' } }]
  });
  assert.equal(draft.details.status, 'draft-preview');
  assert.equal(draft.details.steps[0].stepId, 'test-equipment');
  assert.equal(draft.details.commit.availability, 'unavailable');
  const client = { connId: 'fictional-connection', authenticatedOperatorId: 'fictional-operator',
    connect: { role: 'operator', scopes: ['operator.read'] } };
  await methods.get('command-center.v1.finance-plan.retailer-schedule-preview')({
    req: { id: 'fictional-schedule-preview' }, client,
    params: { schemaVersion: 1, topicId: 'fictional-shopping', expectedRevision: 0, expectedTopicRevision: 0 },
    context: { getClientConnIds: filter => new Set(filter(client) ? [client.connId] : []) },
    respond(ok, _result, error) {
      assert.equal(ok, false);
      assert.equal(error.code, 'not-found');
    }
  });
  assert.deepEqual(tools, ['command_center_recall_topic_notes', 'command_center_capture_commitment', 'command_center_preview_attention_plan', 'command_center_discover_attention', 'command_center_open_capacity_review', 'command_center_resolve_source_topic', 'command_center_save_source_note', 'command_center_capture_source_commitment', 'command_center_plan_intake_source', 'command_center_get_intake_source_account', 'command_center_get_pending_clarification', 'command_center_interpret_clarification', 'command_center_record_intake_outcome', 'command_center_record_intake_receipt', 'command_center_publish_briefing', 'command_center_prepare_retailer_refresh', 'command_center_check_insurance_evidence']);
  assert.ok(receipt.files.some(file => file.path === 'native-ui/entry.mjs'));
  for (const path of ['native-ui/note-render.mjs', 'native-ui/vendor/markdown-it.mjs', 'native-ui/vendor/purify.es.mjs', 'native-ui/vendor/markdown-it-LICENSE.txt', 'native-ui/vendor/dompurify-LICENSE.txt']) {
    assert.ok(receipt.files.some(file => file.path === path), `sealed native asset is missing: ${path}`);
  }
  assert.ok(receipt.files.some(file => file.path === 'documents/filing.mjs'), 'sealed document filing owner is missing');
});
