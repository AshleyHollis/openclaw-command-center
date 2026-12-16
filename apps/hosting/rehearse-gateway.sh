#!/usr/bin/env bash
# Combined diagnostic only. Build a runner-local image, never publish it.
set -Eeuo pipefail
[[ "$RUNNER_ENVIRONMENT" == github-hosted && "$GITHUB_EVENT_NAME" == push ]]
[[ "$GITHUB_REF" == refs/heads/review/finances/* || "$GITHUB_REF" == refs/heads/main ]]
[[ "$GITHUB_SHA" == "$(git rev-parse HEAD)" ]]
[[ "$BASELINE_ID" =~ ^[a-f0-9]{64}$ && "$CANDIDATE_ID" =~ ^[a-f0-9]{64}$ && "$BASELINE_ID" != "$CANDIDATE_ID" ]]
work=$(mktemp -d "$RUNNER_TEMP/combined.XXXXXXXX")
export KUBECONFIG="$work/config"
cluster="combined-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
image="gateway-lab:$GITHUB_SHA"
bundles="$RUNNER_TEMP/bundles"
a="$bundles/finances-a.json"
b="$bundles/finances.json"
plan() { node apps/hosting/plan.mjs "$@"; }
plan storage > "$work/storage"
plan install empty "$BASELINE_ID" "$a" "$GITHUB_SHA" > "$work/bootstrap"
plan install "$BASELINE_ID" "$CANDIDATE_ID" "$b" "$GITHUB_SHA" > "$work/update"
plan rollback "$BASELINE_ID" "$BASELINE_ID" > "$work/stale"
plan rollback "$CANDIDATE_ID" "$BASELINE_ID" > "$work/rollback"
node apps/hosting/gateway-lab.mjs deployment "$image" > "$work/gateway"
plan sidecar "$work/gateway" > "$work/sidecar"

# Only committed source and the verified inputs enter the build context.
mkdir "$work/image"
git archive "$GITHUB_SHA" package.json package-lock.json src test/support/real-host-runtime.mjs \
  apps/hosting scripts/fetch-pinned-openclaw.mjs | tar -x -C "$work/image"
cp "$bundles/command-center.tgz" "$bundles/receipt.json" "$work/image/"
(
  cd "$work/image"
  node scripts/fetch-pinned-openclaw.mjs
  docker build --tag "$image" --build-arg "SOURCE_SHA=$GITHUB_SHA" -f apps/hosting/gateway.Dockerfile .
)

curl -fsSL --retry 3 https://github.com/kubernetes-sigs/kind/releases/download/v0.31.0/kind-linux-amd64 -o "$work/kind"
echo "eb244cbafcc157dff60cf68693c14c9a75c4e6e6fedaf9cd71c58117cb93e3fa  $work/kind" | sha256sum -c -
chmod +x "$work/kind"
trap '"$work/kind" delete cluster --name "$cluster" --kubeconfig "$KUBECONFIG"' EXIT
"$work/kind" create cluster --name "$cluster" --kubeconfig "$KUBECONFIG" --wait 120s \
  --image kindest/node:v1.34.3@sha256:08497ee19eace7b4b5348db5c6a1591d7752b164530a36f855cb0f2bdcbadd48
[[ "$(kubectl config current-context)" == "kind-$cluster" ]]
"$work/kind" load docker-image "$image" --name "$cluster"
k() { kubectl --context "kind-$cluster" --namespace life-app-lab "$@"; }
k create namespace life-app-lab
trap 'k get pods,jobs,pvc; k get events --sort-by=.metadata.creationTimestamp | tail -30' ERR
k create -f "$work/storage"
# The browser profile and synthetic Gateway state use a different claim from the app.
jq '.items[] | select(.kind=="PersistentVolumeClaim") | .metadata.name="gateway-state"' "$work/storage" | k create -f -
k patch --local --type=strategic -f "$work/gateway" --patch-file "$work/sidecar" -o json | k create -f -

writer() {
  local job stage=$1 expected=$2 condition=complete
  if [[ "$stage" == stale ]]; then condition=failed; fi
  job=$(k create -f "$work/$stage" -o name | tail -1)
  [[ "$job" == job.batch/finances-* ]]
  k wait --for="condition=$condition" "$job" --timeout=200s
  if [[ "$stage" == stale ]]; then
    k logs "$job" 2>&1 | grep -F 'Selection has changed'
  else
    [[ "$(k logs "$job")" == "$expected" ]]
  fi
}
identity() {
  k get pods -l finances-reader=local -o json | jq -er '
    [.items[] | select(.metadata.deletionTimestamp == null)] | select(length == 1) | .[0] |
    (.status.containerStatuses | sort_by(.name)) as $c |
    select([$c[].name] == ["finances","gateway"] and all($c[]; .ready and .restartCount == 0)) |
    [.metadata.name, .metadata.uid, $c[].containerID] | @tsv'
}
verify() {
  [[ "$(identity)" == "$pod" ]]
  echo "Checking $1 via the permanent portal"
  k exec -i "${pod%%$'\t'*}" -c gateway -- node apps/hosting/gateway-check.mjs "$1" "$2" "$3" < "$4"
  [[ "$(identity)" == "$pod" ]]
}
writer bootstrap "$BASELINE_ID"
k rollout status deployment/lab-gateway --timeout=300s
pod=$(identity)
echo "Combined pod $pod"
verify initial A "$BASELINE_ID" "$a"
writer update "$CANDIDATE_ID"
verify update B "$CANDIDATE_ID" "$b"
writer stale refused
verify stale B "$CANDIDATE_ID" "$b"
writer rollback "$BASELINE_ID"
verify rollback A "$BASELINE_ID" "$a"
previous=$pod
k rollout restart deployment/lab-gateway
k rollout status deployment/lab-gateway --timeout=300s
pod=$(identity)
[[ "${pod%%$'\t'*}" != "${previous%%$'\t'*}" ]]
echo "Replacement pod $pod"
verify replacement A "$BASELINE_ID" "$a"
k get jobs,pvc
