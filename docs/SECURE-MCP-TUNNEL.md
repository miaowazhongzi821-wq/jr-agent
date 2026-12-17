# jr-agent: private, read-only Secure MCP Tunnel pilot
This is a deployment template, not evidence that the target VPS or OpenAI tunnel is configured.

## Prepare inside the intended VPS trust boundary
1. Confirm existing Compose project and image. Use a reviewed image built from the checkout containing `integrations/dot-mcp/stdio-readonly.mjs`, pinned by digest (or an independently verified local image ID) in the wrapper below. Do not restart or change the production stack just to run the pilot.
2. Make a consistent SQLite backup of the operations ledger into a staging directory using SQLite's backup facility, under existing administrator authorization. Do not copy an active SQLite main file in isolation if WAL may be present. Prefer a minimal, schema-valid single-site snapshot produced in staging, not a full multi-site ledger; verify it contains only the approved pair. Publish only the verified `ops-ledger.sqlite` snapshot to a dedicated directory; keep the file 0600 and readable by the image's nonroot Node UID. Do not mount production application data or its settings/secrets. The snapshot is stale until manually refreshed; this pilot does not schedule refresh.
3. Store a single explicitly approved site pair in a host-controlled env file readable only by the launcher account, e.g. `DOT_OPS_SITES_JSON=[{"engineId":"eng_example","siteId":"s_example","domain":"example.com","label":"Pilot"}]`. This is not a credential. Ship no other environment variables into the reader.
4. Place the following fixed stdio launcher under administrator control. Omit `-t`: stdio frames must not pass through a TTY. Do not mount the Docker socket into any container or web application. Treat access to the existing Docker daemon as privileged.

```sh
#!/bin/sh
set -eu
exec /usr/bin/docker run --rm -i --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true --memory 128m --cpus 0.5 --pids-limit 32 \
  --env-file /opt/jr-tunnel/pilot-sites.env -e JOT_DATA=/ledger \
  --mount type=bind,src=/opt/jr-tunnel/ledger-snapshot,dst=/ledger,readonly \
  --entrypoint node 'jr-agent-irmaa-pilot@sha256:REPLACE_WITH_VERIFIED_DIGEST' \
  /opt/jr-agent/integrations/dot-mcp/stdio-readonly.mjs
```

## Connect with OpenAI
Use the [official Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). The Platform organization and target ChatGPT workspace must be authorized before setup. Create/select a private tunnel in that organization and store its separately scoped runtime key using an approved host secret mechanism; never paste it into chat, shell history, or an env file used by the reader. Supply the key to the tunnel client only. Use the supported tunnel-client release and its current help before executing these templates:

```sh
tunnel-client init --sample sample_mcp_stdio_local --profile jr-readonly \
  --tunnel-id '<private-tunnel-id>' --mcp-command '/opt/jr-tunnel/jr-ops-stdio'
tunnel-client doctor --profile jr-readonly --explain
tunnel-client run --profile jr-readonly
```

The client needs outbound TCP 443 to the OpenAI control-plane hostname configured per official docs. Do not add inbound firewall rules, proxy routes, public plugin submission, or public ports. Keep any diagnostics endpoint on loopback. In ChatGPT's intended workspace, Add custom MCP server → Connection: Tunnel → select the approved tunnel and review authentication. No claim of availability on the user's account until verified there.

## Acceptance and rollback
- Discover exactly `list_ops_work`. Use the one approved pair and `limit:1`, then prove wrong engine/site and limit 6 are rejected. Output contains only fixed operation kind/status enums; no titles, URLs, or credentials.
- Confirm no public listener, production Compose change, or reader network access. Treat tunnel diagnostics/logs as private.
- Disconnect by stopping only this tunnel client, removing the custom app connection, and revoking only the pilot runtime credential. No production rollback is required; the pilot does not change production.

Record each snapshot's capture time privately on the host. An MCP read describes this snapshot, not live state or a freshly executed task. Do not report an empty successful snapshot as a fresh rank or traffic check. Before accepting a fresh result, refresh the SQLite backup and restart only the dedicated pilot client/worker (not the main service), then verify the capture time. The tool does not create, edit, schedule, publish, or auto-refresh anything.

Actual completion requires three independently verified results: (1) Platform access to the intended private tunnel with a scoped runtime credential; (2) authenticated host activation and tool discovery; (3) a read from the intended personal Dot, if it can select the private plugin. ChatGPT workspace discovery alone does not establish personal Dot support. A missing, corrupt, or wrong-schema snapshot must return unavailable; a truly empty schema-valid scoped ledger returning `ready` and an empty list passes the read test; do not add test entries to production.
