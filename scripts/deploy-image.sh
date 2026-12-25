#!/usr/bin/env bash
# Install as the forced command for the dedicated GitHub Actions SSH key.
set -euo pipefail
umask 077

DEPLOY_DIR=/home/michael/deployments/dunedin-euchre
STATE_DIR=/home/michael/state/dunedin-euchre
SERVICE=dunedin-euchre
ROLLBACK_IMAGE=dunedin-euchre:previous-production

request='^(preflight|deploy) (ghcr\.io/mbuckingham74/dunedin-euchre@sha256:[0-9a-f]{64})$'
if [[ ! ${SSH_ORIGINAL_COMMAND:-} =~ $request ]]; then
  echo 'Expected a preflight or deploy request for the Dunedin Euchre image digest.' >&2
  exit 2
fi
operation=${BASH_REMATCH[1]}
image=${BASH_REMATCH[2]}

IFS= read -r -t 10 registry_user
IFS= read -r -t 10 registry_token
[[ "$registry_user" =~ ^[A-Za-z0-9-]+$ && -n "$registry_token" ]]

cd "$DEPLOY_DIR"
mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/deploy.lock"
flock -n 9 || { echo 'A Dunedin Euchre deployment is already in progress.' >&2; exit 1; }

registry_dir=$(mktemp -d)
trap 'rm -rf -- "$registry_dir"' EXIT
printf '%s\n' "$registry_token" | DOCKER_CONFIG="$registry_dir" timeout -k 5s 25s docker login ghcr.io --username "$registry_user" --password-stdin
unset registry_token
DOCKER_CONFIG="$registry_dir" timeout -k 5s 120s docker pull "$image"

previous=$(timeout -k 5s 10s docker inspect --format '{{.Image}}' "$SERVICE")
candidate=$(timeout -k 5s 10s docker image inspect --format '{{.Id}}' "$image")

check_production() {
  local expected_image=$1
  local state
  state=$(timeout -k 5s 10s docker inspect --format '{{.Image}} {{.State.Health.Status}}' "$SERVICE") || return
  [[ "$state" == "$expected_image healthy" ]] || return 1
  timeout -k 5s 35s curl -fsS --connect-timeout 5 --max-time 7 --retry 3 --retry-delay 2 https://dunedin-euchre.com/healthz >/dev/null
}

compose_with_image() {
  local deploy_image=$1
  shift
  printf 'services:\n  %s:\n    image: "%s"\n' "$SERVICE" "$deploy_image" |
    timeout -k 8s 100s docker compose --project-name "$SERVICE" -f docker-compose.yml -f - "$@"
}

compose_with_image "$image" config --quiet
check_production "$previous"

if [[ "$operation" == preflight || "$previous" == "$candidate" ]]; then
  printf 'Production is healthy. Verified image %s.\n' "$image"
  exit 0
fi

timeout -k 5s 15s docker image tag "$previous" "$ROLLBACK_IMAGE"
if compose_with_image "$image" up -d --no-deps --no-build --pull never --wait --wait-timeout 60 "$SERVICE" &&
  check_production "$candidate"; then
  printf 'Deployed %s. Production is healthy.\n' "$image"
  exit 0
fi

echo 'Deployment failed health verification. Restoring the previous production image.' >&2
if compose_with_image "$ROLLBACK_IMAGE" up -d --no-deps --no-build --pull never --wait --wait-timeout 60 "$SERVICE" &&
  check_production "$previous"; then
  echo 'Previous production image restored and healthy.' >&2
else
  echo 'Rollback did not return the service to a healthy state. Check production.' >&2
fi
exit 1
