# Finances portal

This exercise displays one fictional Cash Plan. The forecast adds AUD 900 each month to AUD 3,475. The only interaction changes the projection period in memory. There is no API client, account, agent identity, private input, persistent ledger or save action. Keep real Finances in the native app.

The app has a separate lockfile and build. The Command Center plugin packager excludes this directory. The [hosting and CI guide](../hosting/README.md) describes the independent build, bundle verification and promotion path in this checkout.

## Build and verify

Use Node 24.12 or later in the Node 24 line and npm 11. Run from this folder, or copy the source folder by itself. The browser test expects the Chromium installation matching the locked Playwright version. If missing, use `npx playwright install chromium` in a local development environment.

```sh
npm ci --ignore-scripts
npm test
npm run build:baseline
npm run build
npm run test:browser
```

The baseline produces horizontal bars in `build/baseline`. The default build produces columns in `dist`. Both are ordinary Vite static builds. The browser check reads both builds, starts a disposable local server and tests selection, old tabs, restoration, keyboard input and phone and desktop layouts. Its report and screenshots are in the displayed `.tmp` directory.

## Check the review artifacts

On an existing `review/finances/**` branch, a push limited to the listed app inputs should skip the `host` job. Check `review-safety`, `review-package` and the separate `rehearsal` result on the same commit. Compare the release IDs in the build log with the ones served by Kubernetes. The baseline and candidate are two builds of that commit. A new source commit changes the bundle metadata even when it produces identical static files.

For a visual check, both versions should show “Cash Plan · Fictional forecast” in a standalone tab. Reopen the same address after each switch. Confirm the chart changes from horizontal bars to columns and back. The six-month projection should remain AUD 8,875 throughout.

## Exercise a release on loopback

Use two terminals in the app directory. Use a fresh store outside the input build. This exercise uses a private local filesystem. No registry, Git remote, running Gateway or Command Center build is required to serve a prepared package.

In the first terminal select the baseline once and keep the server running. The following examples use PowerShell.

```powershell
$store = '.tmp/preview'
$a = node release.mjs publish build/baseline $store
if ($LASTEXITCODE) { throw 'Publication failed' }
node release.mjs select $store $a
if ($LASTEXITCODE) { throw 'Selection failed' }
node release.mjs serve $store 19484
```

In the second terminal save the current selection. Identify the new build at the trusted build step and retain that digest separately. This local example performs both steps on the same machine.

```powershell
$store = '.tmp/preview'
$prior = node release.mjs current $store
if ($LASTEXITCODE) { throw 'No working baseline' }
$expected = node release.mjs identify dist
if ($LASTEXITCODE) { throw 'Invalid build' }
$b = node release.mjs publish dist $store
if ($LASTEXITCODE -or $expected -cne $b) { throw 'Unexpected artifact' }
node release.mjs select $store $b
if ($LASTEXITCODE) { throw 'Selection failed' }
node release.mjs current $store
```

Open or ordinarily reload the same loopback URL on port 19484. Verify the expected chart and the 3, 6 and 12 month controls. Recover on a failed check or finish the rollback exercise with the following commands.

```powershell
node release.mjs select $store $prior
if ($LASTEXITCODE) { throw 'Rollback failed' }
node release.mjs current $store
```

Verify the horizontal chart again. Stop the server with Ctrl+C. Repeating the serve command with the same store must reopen the selected build. Update by selecting another verified ID while the same server is running. No rebuild or service restart is required for selection.

## Operating limits

- Transfer just the static output to a host with the reviewed `release.mjs` and Node. There are no runtime npm dependencies. Only a trusted operator may manage this store. A digest checks bytes against a retained value. It cannot authenticate the publisher.
- Publication validates a single-entry Vite build, stages its exact files under a content digest and leaves selection unchanged. Selection rechecks those bytes and atomically replaces the local `current` file. The entry revalidates on each visit. Keep old immutable assets for existing tabs and rollback.
- Use one publisher, one selector and a private local disk. Retained versions are never pruned automatically. A terminated publisher may leave `.publishing` behind. Investigate that store before another publication. There is no distributed locking, automatic recovery or crash durability claim.
- The CLI listens only on loopback. It exposes static files and has no management route. Its input is trusted build output. Never put secrets or personal records into the app or rely on a portal link as proof of identity.
- An isolated permanent pin can target the same listener throughout. In a container, loopback is local to its network namespace. Production placement and routing need their own review. Do not change the Gateway configuration per app release.
- Classify a presentation-only change under the [release policy](../../docs/agents/release-policy.md). Introducing the serving process or changing deployment, authentication or routing needs separate platform review. These commands exercise an isolated build only.
