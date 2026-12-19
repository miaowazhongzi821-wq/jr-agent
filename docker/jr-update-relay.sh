#!/bin/bash
# Trusted host-only runner for inf-agent stable updates with Nginx Unix-socket relay.
# Never run inside the web/MCP container and never pass values from HTTP requests.
# Required env (supplied by root-managed systemd/admin environment):
#   JOT_UPDATE_DEPLOY_BASE       e.g. /opt/jr-agent-irmaa
#   JOT_UPDATE_COMPOSE_PROJECT   e.g. jr-irmaa
#   JOT_UPDATE_COMPOSE_FILES_JSON JSON array of the 4 base absolute Compose files
#   JOT_UPDATE_HOST_SCRIPT_SHA256 exact SHA-256 of verified scripts/jr-update-host.mjs
#   JOT_UPDATE_NODE_IMAGE        pinned node:22-bookworm-slim image ID or digest
#   JR_RELAY_SOCKET              absolute path to relay Unix socket
# Optional env:
#   JOT_UPDATE_RUNTIME_DIR       defaults to $JOT_UPDATE_DEPLOY_BASE/updater/runtime
#   JOT_UPDATE_EXCHANGE          defaults to $JOT_UPDATE_DEPLOY_BASE/updater/exchange
#   JOT_UPDATE_HOST_STATE        defaults to /var/lib/jr-agent-updater
#   JOT_UPDATE_LOCK_FILE         defaults to $JOT_UPDATE_DEPLOY_BASE/.deploy.lock
#   JOT_UPDATE_ENV_FILE          defaults to $JOT_UPDATE_RUNTIME_DIR/deploy.env
#   JOT_UPDATE_RELAY_DIR         defaults to $JOT_UPDATE_DEPLOY_BASE/relay
#   JOT_UPDATE_RELAY_CONF        defaults to $JOT_UPDATE_DEPLOY_BASE/relay.conf
#   JOT_UPDATE_LOGINFIX_FILE     optional single Compose override file mounted read-only at same path
#   JOT_UPDATE_MCP_ENV_FILE      optional single MCP env file mounted read-only at same path
#   JOT_UPDATE_HOST_SCRIPT_FILE  optional override path for candidate preflight (must match SHA-256)
#   JR_RELAY_HOST                defaults to localhost
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

mode_args=()
if [[ "$#" -gt 1 ]]; then
  echo "usage: $0 [--check-only]" >&2
  exit 2
fi
if [[ "$#" -eq 1 ]]; then
  if [[ "$1" == "--check-only" ]]; then
    mode_args=(--check-only)
  else
    echo "unsupported argument: $1" >&2
    exit 2
  fi
fi

: "${JOT_UPDATE_DEPLOY_BASE:?absolute deployment base directory}"
: "${JOT_UPDATE_COMPOSE_PROJECT:?existing Compose project name}"
: "${JOT_UPDATE_COMPOSE_FILES_JSON:?exact ordered base Compose files JSON}"
: "${JOT_UPDATE_HOST_SCRIPT_SHA256:?pinned SHA-256 of jr-update-host.mjs}"
: "${JOT_UPDATE_NODE_IMAGE:?pinned node 22 image ID or digest}"
: "${JR_RELAY_SOCKET:?absolute path to relay Unix socket}"

base="$JOT_UPDATE_DEPLOY_BASE"
r="${JOT_UPDATE_RUNTIME_DIR:-$base/updater/runtime}"
x="${JOT_UPDATE_EXCHANGE:-$base/updater/exchange}"
state="${JOT_UPDATE_HOST_STATE:-/var/lib/jr-agent-updater}"
lock_file="${JOT_UPDATE_LOCK_FILE:-$base/.deploy.lock}"
env_file="${JOT_UPDATE_ENV_FILE:-$r/deploy.env}"
relay_dir="${JOT_UPDATE_RELAY_DIR:-$base/relay}"
relay_conf="${JOT_UPDATE_RELAY_CONF:-$base/relay.conf}"
script_file="${JOT_UPDATE_HOST_SCRIPT_FILE:-$r/jr-update-host.mjs}"
relay_host="${JR_RELAY_HOST:-localhost}"

[[ "$JOT_UPDATE_HOST_SCRIPT_SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo "invalid host script sha256" >&2; exit 2; }
for dir in "$base" "$r" "$x" "$state" "$relay_dir"; do
  [[ "$dir" == /* && "$dir" != / && "$dir" != *','* && "$dir" != *$'\n'* && -d "$dir" ]] || { echo "invalid dir: $dir" >&2; exit 2; }
done
for f in "$env_file" "$relay_conf" "$script_file"; do
  [[ "$f" == /* && "$f" != *','* && "$f" != *$'\n'* && -f "$f" ]] || { echo "missing file: $f" >&2; exit 2; }
done
[[ "$JR_RELAY_SOCKET" == /* && "$JR_RELAY_SOCKET" != *','* && "$JR_RELAY_SOCKET" != *$'\n'* ]] || { echo "invalid relay socket" >&2; exit 2; }

cd "$r"
if [[ "${#mode_args[@]}" -eq 0 ]]; then
  exec 9>>"$lock_file"
  flock -n 9 || exit 0
fi

actual_sha="$(sha256sum "$script_file" | cut -d' ' -f1)"
[[ "$actual_sha" == "$JOT_UPDATE_HOST_SCRIPT_SHA256" ]] || { echo "host script sha256 mismatch" >&2; exit 2; }

test "$(df -Pk "$state" | awk 'END{print $4}')" -gt 2097152

if [[ "${#mode_args[@]}" -gt 0 ]]; then
  exchange_mount="$x:$x:ro"
else
  exchange_mount="$x:$x"
fi

mount_args=(
  -v "$r:$r:ro"
  -v "$exchange_mount"
  -v "$state:$state"
  -v "$relay_dir:$relay_dir:ro"
  -v "$relay_conf:$relay_conf:ro"
  -v /usr/bin/docker:/usr/bin/docker:ro
  -v /usr/libexec/docker/cli-plugins:/usr/libexec/docker/cli-plugins:ro
  -v /var/run/docker.sock:/var/run/docker.sock
)

if [[ -n "${JOT_UPDATE_LOGINFIX_FILE:-}" ]]; then
  [[ "$JOT_UPDATE_LOGINFIX_FILE" == /* && -f "$JOT_UPDATE_LOGINFIX_FILE" ]] || { echo "invalid loginfix file" >&2; exit 2; }
  mount_args+=(--mount "type=bind,src=$JOT_UPDATE_LOGINFIX_FILE,dst=$JOT_UPDATE_LOGINFIX_FILE,readonly")
fi
if [[ -n "${JOT_UPDATE_MCP_ENV_FILE:-}" ]]; then
  [[ "$JOT_UPDATE_MCP_ENV_FILE" == /* && -f "$JOT_UPDATE_MCP_ENV_FILE" ]] || { echo "invalid mcp env file" >&2; exit 2; }
  mount_args+=(--mount "type=bind,src=$JOT_UPDATE_MCP_ENV_FILE,dst=$JOT_UPDATE_MCP_ENV_FILE,readonly")
fi
if [[ "$script_file" != "$r/jr-update-host.mjs" ]]; then
  mount_args+=(--mount "type=bind,src=$script_file,dst=$script_file,readonly")
fi

container_name="jr-update-once-${JOT_UPDATE_COMPOSE_PROJECT}"
if [[ "${#mode_args[@]}" -gt 0 ]]; then
  container_name="${container_name}-check-$$"
fi

exec /usr/bin/docker run --rm --name "$container_name" \
  --read-only --security-opt=no-new-privileges:true \
  --tmpfs /tmp:rw,nosuid,nodev,size=64m \
  --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add CHOWN --cap-add FOWNER \
  --memory 512m --pids-limit 128 \
  -e HOME=/tmp \
  -e "JOT_UPDATE_EXCHANGE=$x" \
  -e "JR_UPDATE_EXCHANGE_DIR=$x" \
  -e "JOT_UPDATE_HOST_STATE=$state" \
  -e "JOT_UPDATE_COMPOSE_PROJECT=$JOT_UPDATE_COMPOSE_PROJECT" \
  -e "JOT_UPDATE_COMPOSE_FILES_JSON=$JOT_UPDATE_COMPOSE_FILES_JSON" \
  -e "JR_RELAY_SOCKET=$JR_RELAY_SOCKET" \
  -e "JR_RELAY_HOST=$relay_host" \
  --env-file "$env_file" \
  "${mount_args[@]}" \
  -w "$r" \
  "$JOT_UPDATE_NODE_IMAGE" node "$script_file" ${mode_args[@]+"${mode_args[@]}"}
