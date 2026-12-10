#!/usr/bin/env bash
set -euo pipefail

[[ "$IMAGE" =~ ^ghcr\.io/ashleyhollis/openclaw@sha256:[a-f0-9]{64}$ ]]
[[ "$HOST_SOURCE_REPOSITORY" =~ ^AshleyHollis/[A-Za-z0-9_.-]+$ ]]
[[ "$OPENCLAW_COMMIT" =~ ^[a-f0-9]{40}$ ]]

host="$RUNNER_TEMP/command-center-host"
checkout="$host/checkout"
mkdir -p "$host/runtime"
git init --quiet "$checkout"
git -C "$checkout" -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --depth 1 \
  "https://github.com/$HOST_SOURCE_REPOSITORY.git" "$OPENCLAW_COMMIT"
git -C "$checkout" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$checkout" rev-parse HEAD)" = "$OPENCLAW_COMMIT"
test -z "$(git -C "$checkout" status --porcelain --untracked-files=no)"
git -C "$checkout" -c core.autocrlf=false -c core.eol=lf archive --format=tar "$OPENCLAW_COMMIT" > "$RUNNER_TEMP/openclaw-source.tar"
printf 'sha256:%s\n' "$(sha256sum "$RUNNER_TEMP/openclaw-source.tar" | cut -d ' ' -f 1)" > "$RUNNER_TEMP/source-digest.txt"

printf '%s' "$GHCR_TOKEN" | docker login ghcr.io --username "$GITHUB_ACTOR" --password-stdin >/dev/null
trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
docker pull "$IMAGE"
docker logout ghcr.io >/dev/null
trap - EXIT
test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$IMAGE")" = "$OPENCLAW_COMMIT"
test "$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$IMAGE")" = "$OPENCLAW_VERSION"

container="$(docker create "$IMAGE")"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker cp "$container:/app/." "$host/runtime"
docker rm "$container" >/dev/null
trap - EXIT
sudo chown -R "$(id -u):$(id -g)" "$host"
