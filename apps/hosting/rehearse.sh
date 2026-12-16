#!/usr/bin/env bash
# Review diagnostic on a fresh hosted runner. Never use an existing kubeconfig.
set -Eeuo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$GITHUB_EVENT_NAME" == push ]]
[[ "$GITHUB_REF" == refs/heads/review/finances/* && "$GITHUB_SHA" == "$(git rev-parse HEAD)" ]]
[[ "$BASELINE_ID" =~ ^[a-f0-9]{64}$ && "$CANDIDATE_ID" =~ ^[a-f0-9]{64}$ && "$BASELINE_ID" != "$CANDIDATE_ID" ]]
work=$(mktemp -d "$RUNNER_TEMP/finances.XXXXXXXX")
export KUBECONFIG="$work/config"
cluster="finances-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
namespace=life-app-lab
bundles="$RUNNER_TEMP/bundles"
a="$bundles/finances-a.json"
b="$bundles/finances.json"
plan() { node apps/hosting/plan.mjs "$@"; }

# Check the transfer and render from this checkout before creating anything.
sha256sum "$a" "$b"
plan setup > "$work/setup"
plan install empty "$BASELINE_ID" "$a" "$GITHUB_SHA" > "$work/bootstrap"
plan install "$BASELINE_ID" "$CANDIDATE_ID" "$b" "$GITHUB_SHA" > "$work/update"
plan rollback "$CANDIDATE_ID" "$BASELINE_ID" > "$work/rollback"
plan rollback "$BASELINE_ID" "$BASELINE_ID" > "$work/stale"

curl -fsSL --retry 3 https://github.com/kubernetes-sigs/kind/releases/download/v0.31.0/kind-linux-amd64 -o "$work/kind"
echo "eb244cbafcc157dff60cf68693c14c9a75c4e6e6fedaf9cd71c58117cb93e3fa  $work/kind" | sha256sum -c -
chmod +x "$work/kind"
trap '"$work/kind" delete cluster --name "$cluster" --kubeconfig "$KUBECONFIG"' EXIT
"$work/kind" create cluster --name "$cluster" --kubeconfig "$KUBECONFIG" --wait 120s \
  --image kindest/node:v1.34.3@sha256:08497ee19eace7b4b5348db5c6a1591d7752b164530a36f855cb0f2bdcbadd48
[[ "$(kubectl config current-context)" == "kind-$cluster" ]]
k() { kubectl --context "kind-$cluster" --namespace "$namespace" "$@"; }
k create namespace "$namespace"
trap 'k get pods,jobs,pvc; k get events --sort-by=.metadata.creationTimestamp | tail -30' ERR
k create -f "$work/setup"

writer() {
  local stage=$1 expected=$2 job condition=complete
  local start=$SECONDS
  if [[ "$stage" == stale ]]; then condition=failed; fi
  job=$(k create -f "$work/$stage" -o name | tail -1)
  [[ "$job" == job.batch/finances-* ]]
  k wait --for="condition=$condition" "$job" --timeout=200s
  if [[ "$stage" == stale ]]; then
    k logs "$job" 2>&1 | grep -F 'Selection has changed'
  else
    [[ "$(k logs "$job")" == "$expected" ]]
  fi
  echo "$stage $condition in $((SECONDS-start))s"
}
reader() {
  k get pods -l finances-reader=local -o json | jq -er '
    [.items[] | select(.metadata.deletionTimestamp == null)] | select(length == 1) | .[0] |
    [.metadata.name, .metadata.uid, (.status.containerStatuses | sort_by(.name)[] |
      .containerID, .restartCount)] | @tsv'
}
verify() {
  local actual
  actual=$(reader)
  [[ "$actual" == "$identity" ]]
  # Check from the sibling without mounting the volume or publishing a port.
  k exec -i "${actual%%$'\t'*}" -c portal-check -- node --input-type=module -e '
    import assert from "node:assert/strict";
    import { json } from "node:stream/consumers";
    const bundle = await json(process.stdin);
    for (const [file, data] of Object.entries(bundle.files)) {
      const entry = file === "index.html";
      const response = await fetch("http://127.0.0.1:19484/" + (entry ? "" : file),
        { redirect: "error", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), entry ? "no-cache" : "public, max-age=31536000, immutable");
      assert.equal(Buffer.from(await response.arrayBuffer()).toString("base64"), data);
    }
    console.log("Verified served bytes", bundle.id);
  ' < "$1"
}

# The reader waits on its first selection. Its probe will only pass after bootstrap.
writer bootstrap "$BASELINE_ID"
k rollout status deployment/finances --timeout=120s
identity=$(reader)
echo "Reader $identity"
verify "$a"
writer update "$CANDIDATE_ID"
verify "$b"
writer stale refused
verify "$b"
writer rollback "$BASELINE_ID"
verify "$a"
previous=$identity
k rollout restart deployment/finances
k rollout status deployment/finances --timeout=120s
identity=$(reader)
[[ "${identity%%$'\t'*}" != "${previous%%$'\t'*}" ]]
echo "Replacement reader $identity"
verify "$a"
k get jobs,pvc
