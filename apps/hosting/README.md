# Independent static releases for the fictional Finances app

The [app](../finances/README.md) can change while its private listener, permanent portal, Gateway and Command Center stay in place. The reader serves files on loopback. A separate, short-lived writer checks an approved bundle, retains the old files and atomically switches the selected version. The portal gives the app no access to a Cash Plan. Use the native view for real data and editing.

These are offline plans for `life-app-lab`. They do not contact a cluster. The first setup changes the platform and needs Class 3 review under the [release policy](../../docs/agents/release-policy.md). A subsequent presentation-only change can use Class 1 while the host and runtime contracts stay fixed. The path filter selects build work. Reviewers must still classify the actual behavior.

## What CI builds

Both workflows keep the required `safety` and `package` checks on pull requests and pushes to main. Filtering occurs inside the workflows so the checks still report. See [GitHub required check behavior](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).

| Changed files | Work |
| --- | --- |
| Only the Finances source or [listed presentation and build inputs](../../scripts/delivery-scope.mjs) | Safety and ownership checks, hosting tests, app tests, two builds, browser journey and static bundle. No host download or Command Center package. |
| Only host or unrelated repository files | Existing host safety, validation and packaging. |
| Both, shared workflows or routing, hosting, installer, server, unknown Finances files, inconclusive diff or manual package run | Both packages. |

The final `package` job requires successful routing and every selected job to pass. Each unselected job must be skipped. The app job extracts only the app from the selected Git revision, installs its own lockfile and uploads `finances-<source-sha>/finances.json` for 14 days.

Review builds are for inspection only. For a release, use a successful approved main build. Record its source commit, run and artifact identity, file SHA-256 and the release ID printed by the pack step in a trusted record. Verify those against the downloaded file. The release ID covers the static files. It cannot establish who built them. Use reviewed, fixed hosting tools for delivery. Never run an installer supplied by an app artifact.

## Standalone Kubernetes exercise

Pushes to `review/finances/**` run the same checks under the names `review-safety` and `review-package`. This keeps the results for one push separate from the required checks on the entire pull request. Only these review pushes run a separate job after `finances` succeeds. It creates a disposable kind cluster and does not gate merges.

The job downloads baseline A and candidate B by artifact name from the same workflow run and checks both release IDs against the values recorded by the build job. It uses the standalone `setup` plan to verify A → B → A, rejection of a stale update and recovery after reader pod replacement. It reads back the served files and compares their exact bytes with the selected bundle.

## Combined Kubernetes exercise

When a push to the review branch or main builds both packages, `gateway-rehearsal` downloads those exact bundles and the Command Center archive and receipt. It checks the locked Gateway build, installs the plugin and runs a disposable kind cluster with fictional data. Chromium opens a personal Cash Lab pin and reloads it normally. The test checks the served files, a rejected stale rollback, A → B → A, and recovery from a pod replacement. The Gateway and reader must keep their container identities until the deliberate replacement.

Check the rehearsal result separately from `package`. This lab uses a local diagnostic image. Release qualification still requires the protected main artifacts, installed pair, performance checks and rollback evidence.

## Place the listener once

Use Node 24.24.0 from the repository root. Choose **one** topology. The commands print JSON for review.

| Plan | Purpose |
| --- | --- |
| `node apps/hosting/plan.mjs setup` | Standalone exercise with a persistent claim, immutable runtime and single reader Deployment. A sibling checks the loopback response. This topology has no Gateway. |
| `node apps/hosting/plan.mjs storage` followed by `node apps/hosting/plan.mjs sidecar fictional-gateway.json` | Claim and runtime plus a strategic merge patch for a compatible isolated Gateway Deployment. Inspect the merged template before any use. |

The portal needs the same network namespace as the listener. The patch targets only a single-replica `lab-gateway` with a `gateway` container, no host network, service account token mounting explicitly disabled, and an existing file system group of 1000. Verify the port is free and the storage and rollout strategy are compatible. The reader has read-only mounts, no Service and no management endpoint. The initial addition changes the pod template and can restart the Gateway. The shared pod still depends on storage availability and reader resources. Changes to the image, runtime, placement or routing require fresh platform review.

Set the permanent entry once in the isolated Gateway configuration. This fragment shows only the relevant keys.

```json
{
  "gateway": {
    "portals": {
      "permanent": {
        "cash-lab": { "port": 19484, "title": "Cash Lab", "path": "/" }
      }
    }
  }
}
```

The reader can wait for the first selection. Schedule it before bootstrap and do not wait for a successful portal check until the first writer has finished. The writer follows the reader's runtime label to the same node. Verify the storage class supports multiple pods on one node, exclusive directory creation and atomic file replacement. [ReadWriteOnce](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#access-modes) constrains node placement. The writer lock serializes changes to the store.

## Select a build and verify it

Use the expected previous ID, the independently approved release ID, the downloaded file and its expected source commit. Release IDs are 64 lower-case hex characters and commits are 40. Replace the placeholders before use.

```text
node apps/hosting/plan.mjs install empty <A> finances-a.json <commit-A>
node apps/hosting/plan.mjs install <A> <B> finances.json <commit-B>
node apps/hosting/plan.mjs rollback <B> <A>
```

1. Bootstrap with `empty` only when the store has no selection. For updates, record the prior working ID before promoting. Keep the prior version available.
2. Inspect the plan. An install contains an immutable candidate ConfigMap and one writer Job. Reuse a matching ConfigMap only after checking its data. A rollback contains just a Job. Each Job uses `generateName` and requires creation as a new object. Neither operation changes the Deployment or portal.
3. In an authorized isolated environment, run one writer at a time. Check completion and the printed target ID. The writer checks the current ID, source and decoded bytes before changing the pointer. It accepts one HTML file, one hashed script and one hashed stylesheet within a 512 KiB JSON bundle.
4. Reopen and ordinarily reload the pin. Inspect the chart, period controls, response bytes and a previously open tab. Check the Gateway identity and Command Center build still match. Record the outcome before a second promotion.
5. If the new build was selected and verification fails, select the retained prior ID with the rollback plan and repeat the same checks. If the job outcome is uncertain, inspect the selection first. A mismatched prior ID stops a stale writer. Reusing a prior ID after a rollback does not distinguish two visits to that version. Discard obsolete requests.

For a private filesystem exercise, use the same writer directly with an existing empty directory outside the build. Start the server after bootstrap and leave it running in a separate terminal for the update and rollback.

```text
node apps/finances/install.mjs install <store> empty <A> finances-a.json <commit-A>
node apps/finances/release.mjs serve <store> 19484
node apps/finances/install.mjs install <store> <A> <B> finances.json <commit-B>
node apps/finances/release.mjs current <store>
node apps/finances/install.mjs rollback <store> <B> <A>
```

The selection survives a reader restart on the same volume. Verify that separately from a release. Retention, capacity and interrupted writes need operator attention. Inspect `.installing` or `.publishing` after an interrupted writer and verify no writer is active before recovery. A damaged active version can be rolled back using its intact selection file. Quarantine damaged retained content before another publication, which checks retained versions. There is no automatic cleanup or guarantee of survival after a storage failure.

## Local validation

Run `node --test apps/hosting/*.test.mjs test/delivery-scope.test.mjs test/safety.test.mjs` and the [app checks](../finances/README.md#build-and-verify). The local tests substitute filesystem paths for volume mounts. Cluster admission, scheduling, pod restarts and the hosted Actions checks need a separate isolated exercise.
