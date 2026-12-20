import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { run } from 'node:test';
import { compatibilityTuple } from '../src/compatibility.mjs';

// Exact names are independent of test discovery. A successful test-file
// wrapper (Node's output when nothing matched) cannot satisfy a named case.
const checks = {
  routing: {
    'early-regressions': ['early regressions reject missing, skipped and mismatched evidence'],
    'delivery-scope': ['a new Gateway compatibility tuple qualifies the hosted app on the new pair']
  },
  core: {
    'native-fixture-inputs': [
      'native release inputs match the original full corpus and migration owner',
      'catalog reproduces three distinct nested Plans and two immutable occurrences',
      'edited, interrupted or stale inputs cannot be accepted or reused',
      'standalone reproduction only accepts fictional profiles and retires its temporary files'
    ],
    harness: ['categorizes host bootstrap and plugin failures without retaining authentication material'],
    'notes-recall-diagnostics': ['native observation ignores non-events, invalid JSON and assistant content'],
    'current-search': ['an empty recap for the exact uninitialized primary leaves Notes and other Conversations searchable'],
    'plugin-integration': [
      'registered Notes recall finds both originals on first dispatch with limit 15',
      'registered Notes recall finds both originals on first dispatch with limit omitted'
    ]
  },
  browser: {
    'native-ui-page': ['native Topics: native Chat handoff', 'native Topics: Topic Search'],
    'native-workspace-selectors': ['native Files swap uses the active Chat pane control and current replacement label']
  }
};

export function assertHost(pin, build) {
  if (!pin?.commit || !build?.version || pin.range !== '=' + build.version || pin.commit !== build.commit) {
    throw new Error('OpenClaw SDK build differs from the compatibility tuple. Check the locked archive.');
  }
}

export function assertNativeEvidence(output, pin) {
  const records = output.trim().split(/\r?\n/u).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const results = records.filter(row => row.scenario === 'empty-recap-first-write');
  if (results.length !== 1 || results[0].passed !== true || !Number.isSafeInteger(results[0].durationMs) || results[0].durationMs < 0) {
    throw new Error('Expected one completed empty-recap-first-write from the full disposable Gateway proof.');
  }
  const host = records.filter(row => row.scenario === 'attention-plan-preview');
  if (host.length !== 1) throw new Error('Missing or ambiguous disposable Gateway identity');
  assertHost(pin, host[0]);
  const completed = records.filter(row => row.scenario === 'attention-linked-pool-log');
  if (host[0].toolDispatchedThroughChat !== true || host[0].ownerStateUnchanged !== true ||
      completed.length !== 1 || completed[0].exactNoteAndHeading !== true ||
      completed[0].duplicateFreeReplay !== true || completed[0].futureOccurrenceStopped !== true) {
    throw new Error('Missing or incomplete full Gateway proof after the recap and preview');
  }
}

export async function verifyCases(expected, events, report = () => {}) {
  const remaining = new Set(Object.entries(expected).flatMap(([file, names]) => names.map(name => file + ' / ' + name)));
  if (!remaining.size) throw new Error('No required tests');
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const label = path.relative(process.cwd(), data.file ?? '').split(path.sep).join('/') + ' / ' + data.name;
    if (type === 'test:fail' || data.skip !== undefined || data.todo !== undefined) {
      throw new Error('Required test failed or skipped ' + label, { cause: data.details?.error });
    }
    if (!remaining.delete(label)) throw new Error('Unexpected or duplicate test ' + label);
    report(label);
  }
  if (remaining.size) throw new Error('Missing required tests ' + [...remaining].join(', '));
}

async function main(lane, evidence) {
  const json = async file => JSON.parse(await readFile(file, 'utf8'));
  if (lane !== 'routing') assertHost(compatibilityTuple.host, await json('node_modules/openclaw/dist/build-info.json'));
  if (lane === 'native' && evidence) return assertNativeEvidence(await readFile(evidence, 'utf8'), compatibilityTuple.host);
  if (!Object.hasOwn(checks, lane) || evidence) throw new Error('Select routing, core, browser or native <proof-output>');
  const expected = Object.fromEntries(Object.entries(checks[lane]).map(([id, names]) => ['test/' + id + '.test.mjs', names]));
  const patterns = Object.values(expected).flat().map(name => new RegExp('^' + RegExp.escape(name) + '$', 'u'));
  const events = run({ files: Object.keys(expected), testNamePatterns: patterns, concurrency: 1 });
  await verifyCases(expected, events, label => console.log('Passed ' + label));
}

if (import.meta.main) {
  const [lane, evidence] = process.argv.slice(2);
  const started = performance.now();
  try {
    await main(lane, evidence);
  } catch (error) {
    const command = 'node scripts/early-regressions.mjs ' + (lane === 'native' ? 'native full-proof.jsonl' : lane);
    console.error(`Early regression failure after ${Math.ceil(performance.now() - started)} ms. Reproduce with ${command}`, error);
    process.exitCode = 1;
  }
  if (!process.exitCode) console.log(`Early regressions passed (${lane}) in ${Math.ceil(performance.now() - started)} ms`);
}
