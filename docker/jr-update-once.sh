#!/bin/bash
# Run only as the trusted Docker operator, with environment set by the host.
# No values are taken from inf-agent HTTP requests.
set -euo pipefail
: "${JOT_UPDATE_DEPLOY_DIR:?absolute directory of the existing deployment}"
: "${JOT_UPDATE_EXCHANGE:?absolute directory of the two exchange mounts}"
: "${JOT_UPDATE_HOST_STATE:?absolute private host state path}"
: "${JOT_UPDATE_COMPOSE_PROJECT:?existing Compose project name}"
: "${JOT_UPDATE_COMPOSE_FILES_JSON:?exact ordered absolute Compose paths}"
for dir in "$JOT_UPDATE_DEPLOY_DIR" "$JOT_UPDATE_EXCHANGE" "$JOT_UPDATE_HOST_STATE"; do
  [[ "$dir" == /* && "$dir" != / && "$dir" != *','* && "$dir" != *$'\n'* && -d "$dir" ]] || exit 2
done
args=(--rm --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges
  --tmpfs /tmp:rw,nosuid,nodev,size=64m,mode=1777
  --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock
  --mount "type=bind,src=$JOT_UPDATE_DEPLOY_DIR,dst=$JOT_UPDATE_DEPLOY_DIR,readonly"
  --mount "type=bind,src=$JOT_UPDATE_EXCHANGE,dst=$JOT_UPDATE_EXCHANGE"
  --mount "type=bind,src=$JOT_UPDATE_HOST_STATE,dst=$JOT_UPDATE_HOST_STATE"
  --workdir "$JOT_UPDATE_DEPLOY_DIR"
  --env JOT_UPDATE_EXCHANGE --env JOT_UPDATE_HOST_STATE --env JOT_UPDATE_COMPOSE_PROJECT
  --env JOT_UPDATE_COMPOSE_FILES_JSON --env JOT_UPDATE_ALLOW_UNLABELED_BASELINE
  --env "JR_UPDATE_EXCHANGE_DIR=$JOT_UPDATE_EXCHANGE")
if [[ -n ${JR_UPDATE_DOCKER_CONFIG_DIR:-} ]]; then
  [[ "$JR_UPDATE_DOCKER_CONFIG_DIR" == /* && "$JR_UPDATE_DOCKER_CONFIG_DIR" != / &&
     "$JR_UPDATE_DOCKER_CONFIG_DIR" != *','* && "$JR_UPDATE_DOCKER_CONFIG_DIR" != *$'\n'* && -d "$JR_UPDATE_DOCKER_CONFIG_DIR" ]] || exit 2
  args+=(--mount "type=bind,src=$JR_UPDATE_DOCKER_CONFIG_DIR,dst=/registry-auth,readonly" --env DOCKER_CONFIG=/registry-auth)
fi
exec /usr/bin/docker run "${args[@]}" jr-agent-update-host:local
