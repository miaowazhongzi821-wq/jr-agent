#!/bin/bash
# Disposable, loopback-only smoke of an official Logto release.
# Never uses project containers, databases, credentials, or public listeners.
set -euo pipefail
project="inf-mcp-smoke-${RANDOM}${RANDOM}"
net="${project}-net"
db="${project}-db"
auth="${project}-auth"
volume="${project}-dbdata"
image="svhd/logto@sha256:c978a471b214198592271e0f63c669ce2c87243f06481297ef9107e0ed68664f" 
postgres="postgres@sha256:af194ccf3e2d7fe367012c7b88ce8b816c5c889b18a5b316799a1f0d7eac746a"
work="$(mktemp -d /tmp/inf-mcp-local.XXXXXX)"
chmod 700 "$work"
cleanup() {
  unset dbpass
  docker rm -f "$auth" "$db" >/dev/null 2>&1 || :
  docker volume rm "$volume" >/dev/null 2>&1 || :
  docker network rm "$net" >/dev/null 2>&1 || :
  rm -rf -- "$work"
}
trap cleanup EXIT
docker pull --quiet "$image" >/dev/null
docker pull --quiet "$postgres" >/dev/null
docker image inspect "$image" "$postgres" >/dev/null
[[ "$image" == svhd/logto@sha256:* && "$postgres" == postgres@sha256:* ]]
printf 'Logto image: %s\n' "$image"
# DB credentials are ephemeral and never echo in log or output.
dbpass="$(openssl rand -hex 24)"
umask 077
printf 'POSTGRES_USER=stage\nPOSTGRES_PASSWORD=%s\nPOSTGRES_DB=logto\n' "$dbpass" > "$work/db.env"
printf 'DB_URL=postgres://stage:%s@%s:5432/logto\nTRUST_PROXY_HEADER=0\n' "$dbpass" "$db" > "$work/logto.env"
unset dbpass
docker network create "$net" >/dev/null
docker volume create "$volume" >/dev/null
docker run --detach --name "$db" --network "$net" --env-file "$work/db.env" --mount "source=$volume,target=/var/lib/postgresql/data" --memory 384m --cpus 0.65 --pids-limit 96 "$postgres" >/dev/null
dbready=0
for i in $(seq 1 30); do
  if docker exec "$db" pg_isready -U stage -d logto >/dev/null 2>&1; then dbready=1; break; fi
  sleep 1
done
test "$dbready" -eq 1
# Docker selects a free host port confined to IPv4 loopback; no admin port is mapped.
docker run --detach --name "$auth" --network "$net" --env-file "$work/logto.env" --publish 127.0.0.1::3001 --memory 950m --cpus 1 --pids-limit 160 --entrypoint sh "$image" -c 'npm run cli db seed -- --swe && npm start' >/dev/null
port="$(docker port "$auth" 3001/tcp | sed -nE 's/^127\.0\.0\.1:([0-9]+)$/\1/p')"
[[ "$port" =~ ^[0-9]+$ ]]
ready=0
for i in $(seq 1 90); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$port/oidc/.well-known/openid-configuration" -o "$work/issuer.json" 2>/dev/null; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  printf 'Logto OIDC endpoint did not become ready within the smoke window.\n' >&2
  exit 1
fi
python3 - "$work/issuer.json" <<'PY'
import json,sys
with open(sys.argv[1]) as f:
    x=json.load(f)
assert x['issuer'].endswith('/oidc')
assert 'S256' in x['code_challenge_methods_supported']
assert 'authorization_code' in x['grant_types_supported']
print('Discovery OK: OIDC issuer /oidc, authorization code, PKCE S256; no real Dot authorization tested.')
print('Token endpoint auth modes:', ', '.join(x.get('token_endpoint_auth_methods_supported', [])))
print('CIMD advertised in unconfigured default:', bool(x.get('client_id_metadata_document_supported',False)))
PY
