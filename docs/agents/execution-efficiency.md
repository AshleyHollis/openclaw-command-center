# Command Center execution efficiency

Keep one reviewable outcome per batch. A focused diagnostic may answer a design or integration question, but it does not replace the release-policy evidence for the final candidate.

## Early regression checks

Run `node scripts/early-regressions.mjs routing` before using the delivery
selector. This replays a Gateway compatibility change on push and pull request.
Both paths must include the hosted app.

Before building the hosted app, run `node scripts/early-regressions.mjs hosting`
without installing the SDK. This runs every `apps/hosting/*.test.mjs` case once
and checks its file, name and outcome against `hostingCases`. Keep that list
in sync with new cases. The five pin checks cover delayed writes and unrelated
replies, conflicts, missing acknowledgement, missing saved preferences and
reopening an existing pin.

For host changes, install the locked SDK and dependencies as in package CI.
Use Linux and the locked Playwright Chromium. Run these before packaging.

| Command | Behavior checked |
| --- | --- |
| `node scripts/early-regressions.mjs browser` | Native Chat handoff to the exact Session, active control labels, one history disclosure alongside Analysis, and Topic Search |
| `node scripts/early-regressions.mjs core` | All four native fixture checks below, host failure classification, empty and damaged recap caches, and the registered Notes tool in private General and Topic Chat. Each first call with a limit of 15 or no limit must return both current fictional PDFs, exclude the retired handout, respect the eight-excerpt cap and reflect edits. |

The runner checks the owner file and exact case name. Missing, duplicate,
skipped and pending cases fail. A failed handoff establishes what the browser
observed. A failed model invocation alone does not establish a credential or
bootstrap problem.

The existing networkless `full` Gateway fixture then generates a real empty
recap, checks Note search, writes the first message, checks both sources and
runs manual Analysis. Capture that fixture's stdout as `full-proof.jsonl`
and run `node scripts/early-regressions.mjs native full-proof.jsonl` to
verify its completion and pinned host. Preserve the fixture's own exit code.
The package workflow includes the exact launch and isolation settings.

Record the elapsed time to the first actionable failure and the added time
on a passing PR. Count a prevented retry once across overlapping checks.
For each later escape, add the smallest faithful case alongside its fix.
Keep all installed-host, recovery, performance and live checks in place.

## Reproduce fictional native inputs

Run `node scripts/reproduce-native-fixture.mjs scale` on the same source
revision as the failing run. Use the profile from `acceptance-fixture-inputs`
to reproduce a smaller case. The record binds the profile, schema version,
UTC seed, content digest and expected counts. Its digest covers the fictional
Topic ID and name, export bytes and ordered Note paths and bytes. Each run
creates a private temporary directory, checks all bytes and parses the export
with the migration reader. No account, credentials or external inputs are used.

| Profile | Notes | Imported messages | Expected outcome of the installed journey |
| --- | ---: | ---: | --- |
| `small` | 1 | 2 | Original overview and immutable Primary history |
| `catalog` | 120 | 2 | Distinct paths for the three nested Plan files |
| `scale` | 5,000 | 5,000 | 8,388,609-byte Note and 101 Conversations after native creation |

The installed journey always generates fresh inputs. It retains real import,
Folder enrollment, native writes and authenticated readbacks. Generation,
writing and validation are timed separately. `acceptance-fixture-migration`
measures startup through verified import together. This interval overlaps
startup and cannot be counted as a separate saving. The diagnostic command
checks source data only. It never launches a Gateway or produces release proof.

To compare repeat setup, give an unprivileged user a private `TMPDIR` on a
disposable Linux Btrfs filesystem with owner subvolume deletion enabled and
`btrfs` in `PATH`. Run `node scripts/reproduce-native-fixture.mjs scale --btrfs`.
Both paths perform the same validation with newly observed file identities.
The first clone also gets a deliberate edit that validation must reject.
Compare the five subsequent timings on each path. The report separates
template setup and disposal and includes break-even uses only when clones
save time. Use logical bytes to compare input sizes. The extent sample can
omit inline files and delayed writes. It cannot predict disk savings.
Any failure stops the run and preserves completed observations on stderr.
Never reuse a failed working directory or grant
extra privileges to run this comparison. Omit `--btrfs` for fresh generation.

Use `node --test test/native-fixture-inputs.test.mjs` to check the recipe,
migration mapping, isolation and damage detection. In the isolated Linux
test environment, `test/current-search.test.mjs` covers the mixed 27-Topic
workspace, empty Primary, linked Conversations and malformed history.
`test/current-topic-note-recall.test.mjs` covers edits, current and retired
originals, scope and empty results. Keep those cases independent of the
release-scale journey.

## Fast admission before an isolated host journey

Use a Linux-local source snapshot, Linux-installed dependencies and an isolated temporary state directory. Record the source commit, package lockfile, build digest, host commit and package digest before testing. Preserve earlier artifacts and logs; do not relabel a build after source changes. Normalize permissions on a Windows-to-Linux copy before packaging or testing. OpenClaw rejects a world-writable plugin path or entry file.

After packaging, run the read-only admission gate from the candidate root with the same environment as the intended acceptance run:

```sh
COMMAND_CENTER_ISOLATED_HOST="$(cat /path/to/isolated-host/descriptor.json)" \
COMMAND_CENTER_SEALED_CANDIDATE=1 \
COMMAND_CENTER_ACCEPTANCE_SCENARIO=diagnostic-clarification-worker \
COMMAND_CENTER_DIAGNOSTIC_HOST_PROFILE=conditional-cron-id-pr53 \
node scripts/preflight-isolated-acceptance.mjs
```

The named profile selects only the exact OpenClaw #53 candidate host for this one diagnostic; omit it for the normal release pin. The gate checks the exact harness host pin, checkout/receipt/installed-build identity, candidate file permissions, sealed plugin build receipt, and the installed `cron.add` schema when the journey needs a bound Reminder ID. It makes no Gateway request and does not read a mailbox or mutate state. It is a fast rejection gate, not full host-integrity verification or installed-package proof. The acceptance harness repeats the gate and stops before starting a slice if preparation fails.

Use the smallest relevant scenario after admission. Run focused tests while the code changes; run an installed journey when the package is stable; run the selected release-policy qualification on the final candidate. Do not repeat an unaffected expensive suite merely to refresh its timestamp. A dependency on an unmerged OpenClaw capability must be tested on its exact pinned candidate host and reported separately from the deployed host.

## Batch checkpoint template

- Outcome and repository: canonical path, branch, source commit, clean/dirty state, preserved worktrees.
- Authorization and scope: allowed local work; any separate personal-data, automation or deployment action.
- Evidence: focused tests, exact plugin build/archive digest, host commit/package digest, isolated scenario, UI inspection, process-death boundary, and whether external services were fictional.
- Limits: failed/skipped checks, unproven journeys, external dependencies, and live state left unchanged.
- Next action: one concrete reviewable batch and its smallest qualifying test.
