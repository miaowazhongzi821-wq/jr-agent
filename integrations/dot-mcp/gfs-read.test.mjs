import test from 'node:test';
import assert from 'node:assert/strict';
import { readGfs } from './gfs-read.mjs';

const site = 'irmaacalc.xyz';
const input = { site, startDate: '2026-12-12', endDate: '2026-12-16' };
const dummyToken = 'synthetic-fixture-token-145312';
const network = {
  DOT_GFS_MCP_URL: 'https://gfs-test.example.invalid/mcp',
  DOT_GFS_READ_TOKEN: dummyToken,
};
const counts = {
  entered: 6, clean_only: true, options: { mode: 'ordered', traffic: 'clean' },
  steps: [
    { type: 'page', value: '/*', visitors: 6, low_sample: true },
    { type: 'event', value: 'irmaa_calc_interact', visitors: 2, low_sample: true },
  ],
  breakdown: { dim: 'release', rows: [
    {key: 'v11', counts: [5, 1], visitor_id: 'private-fixture'},
    {key: 'fixturehash', counts: [1, 1]},
  ] },
  data_note: 'fixture data-quality note',
};
const detail = {
  site: { domain: site, live_version: 11, published_version: 13, status: 'live', settings: { token: 'private-fixture' } },
  domain: { ready: true, note: 'private-fixture' },
};
const versions = [
  { version: 13, release: 'fixturehash', created_at: 1797493503819 },
  { version: 11, created_at: 1796741847700, actor: 'private-fixture', note: 'private-fixture' },
];
const text = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const fixtures = {
  get_site: { structuredContent: detail },
  list_versions: text(versions),
  pvuv_report: { structuredContent: counts },
};
function runWith(overrides = {}) {
  const calls = [];
  const callTool = async (name, args) => {
    assert.equal(args.site, site);
    calls.push([name, args]);
    if (overrides[name] instanceof Error) throw overrides[name];
    return (overrides[name] ?? fixtures[name]);
  };
  return { callTool, calls };
}

test('unconfigured sources are not zero traffic; other domain rejected without invocation', async () => {
  const forbidden = { callTool: async () => assert.fail('tool called for wrong site') };
  assert.deepEqual(await readGfs({ ...input, site: 'saversmatch.site' }, forbidden), {
    gfs: { status: 'error', reason: 'site_not_allowed' },
    pvuv: { status: 'error', reason: 'site_not_allowed' },
  });
  const out = await readGfs(input, { env: {} });
  assert.equal(out.gfs.status, 'not_configured');
  assert.equal(out.pvuv.status, 'not_configured');
  assert.doesNotMatch(JSON.stringify(out), /"entered"|"interacted"/);
});

test('uses current running version after rollback, dates the release row, projects clean totals only', async () => {
  const { calls, callTool } = runWith();
  const out = await readGfs(input, { callTool });
  assert.deepEqual(out.gfs, { status: 'ready', data: {
    source: 'gfs_mcp', site, state: 'live', live_version: 11, published_version: 13,
    domain_ready: true, release: null, release_created_at: '2026-12-08T14:57:27.700Z', history_row_found: true,
  } });
  assert.equal(out.pvuv.status, 'ready');
  assert.equal(out.pvuv.data.entered, 6);
  assert.equal(out.pvuv.data.interacted, 2);
  assert.equal(out.pvuv.data.low_sample, true);
  assert.equal(out.pvuv.data.history_quality_notice, true);
  assert.equal(out.pvuv.data.qa_filter, 'utm_source_is_not_dotqa_requested');
  assert.deepEqual(out.pvuv.data.release_rows, [
    { release: 'v11', entered: 5, interacted: 1 },
    { release: 'fixturehash', entered: 1, interacted: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(out), /private-fixture|fixture data-quality note/);
  assert.deepEqual(calls.map(([name]) => name).sort(), ['get_site', 'list_versions', 'pvuv_report']);
  assert.deepEqual(calls.find(([name]) => name === 'pvuv_report')[1].params, {
    period: '2026-12-12..2026-12-16',
    steps: [{ type: 'page', value: '/*' }, { type: 'event', value: 'irmaa_calc_interact' }],
    mode: 'ordered', base: 'all', traffic: 'clean', breakdown: 'release',
    filters: [{ dim: 'utm_source', op: 'is_not', value: 'dotqa' }],
  });
});

test('empty clean funnel is zero, malformed counts and unsupported breakdown are not', async () => {
  const zero = {
    ...counts, entered: 0, steps: counts.steps.map(s => ({ ...s, visitors: 0 })),
    breakdown: { dim: 'release', rows: [] },
  };
  const out = await readGfs(input, runWith({ pvuv_report: text(zero) }));
  assert.equal(out.pvuv.status, 'ready');
  assert.equal(out.pvuv.data.entered, 0);
  for (const bad of [
    { ...zero, clean_only: false }, { ...zero, breakdown: { dim: 'source', rows: [] } },
    { ...zero, entered: 2 }, { ...zero, steps: [...zero.steps].reverse() },
    { ...zero, breakdown: { dim: 'release', rows: [{ key: 'unsafe output & foo', counts: [0, 0] }] } },
  ]) assert.equal((await readGfs(input, runWith({ pvuv_report: text(bad) }))).pvuv.status, 'error');
});

test('PVUV domain warning and GFS failures are independent and sanitized', async () => {
  const warn = await readGfs(input, runWith({ pvuv_report: text({ domain_warning: 'raw secret' }) }));
  assert.equal(warn.gfs.status, 'ready');
  assert.deepEqual(warn.pvuv, { status: 'error', reason: 'pvuv_domain_not_registered' });
  const down = await readGfs(input, runWith({ get_site: new Error('token or URL must not be exposed') }));
  assert.equal(down.pvuv.status, 'ready');
  assert.deepEqual(down.gfs, { status: 'error', reason: 'gfs_read_failed' });
  const scope = await readGfs(input, runWith({ get_site: text({ site: { ...detail.site, domain: 'bad.example' } }) }));
  assert.deepEqual(scope.gfs, { status: 'error', reason: 'site_scope_mismatch' });
  assert.equal(scope.pvuv.status, 'ready');
});

test('invalid calendar, reversed and overwide periods make no PVUV request', async () => {
  for (const period of [
    { startDate: '2026-02-31' }, { startDate: '2026-12-30' }, { startDate: '2026-11-10' },
  ]) {
    const { calls, callTool } = runWith();
    const out = await readGfs({ ...input, ...period }, { callTool });
    assert.equal(out.gfs.status, 'ready');
    assert.deepEqual(out.pvuv, { status: 'error', reason: 'invalid_pvuv_date_range' });
    assert.ok(!calls.some(([name]) => name === 'pvuv_report'));
  }
});

test('connection configuration requires HTTPS without embedded auth and closes after reads', async () => {
  for (const endpoint of [
    'http://gfs-test.example.invalid/mcp', 'https://u:p@gfs-test.example.invalid/mcp',
    'https://gfs-test.example.invalid/mcp?secret=foo', 'https://gfs-test.example.invalid/mcp#secret',
  ]) {
    const out = await readGfs(input, { env: { ...network, DOT_GFS_MCP_URL: endpoint }, connect: async () => assert.fail() });
    assert.equal(out.gfs.status, 'error');
    assert.equal(out.gfs.reason, 'invalid_gfs_mcp_configuration');
  }
  let closes = 0;
  const out = await readGfs(input, { env: network, connect: async ({ url, token }) => {
    assert.equal(url.href, network.DOT_GFS_MCP_URL);
    assert.equal(token, dummyToken);
    return { callTool: runWith().callTool, close: async () => { closes++; } };
  } });
  assert.equal(out.pvuv.status, 'ready');
  assert.equal(closes, 1);
  assert.doesNotMatch(JSON.stringify(out), /synthetic-fixture-token/);
});

test('actual MCP client handshake with an injected HTTP fixture; no remote calls', async () => {
  const methods = [], calls = [];
  const fetch = async (url, init) => {
    assert.equal(String(url), network.DOT_GFS_MCP_URL);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + dummyToken);
    assert.ok(init.redirect === 'error' || init.redirect === 'manual');
    assert.ok(init.signal instanceof AbortSignal);
    if (init.method === 'GET') {
      methods.push('GET');
      return new Response(null, { status: 405 });
    }
    assert.equal(init.method, 'POST');
    const msg = JSON.parse(init.body);
    methods.push(msg.method);
    let result;
    if (msg.method === 'initialize') {
      result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '0.1.0' } };
    } else if (msg.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    } else {
      assert.equal(msg.method, 'tools/call');
      const name = msg.params.name;
      assert.equal(msg.params.arguments.site, site);
      assert.ok(Object.hasOwn(fixtures, name));
      calls.push(name);
      const fixture = fixtures[name];
      result = { ...fixture, content: fixture.content ?? [] };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }),
      { headers: { 'content-type': 'application/json' } });
  };
  const out = await readGfs(input, { env: network, fetch });
  assert.equal(out.gfs.status, 'ready');
  assert.equal(out.pvuv.status, 'ready');
  assert.ok(methods.includes('initialize'));
  assert.ok(methods.includes('notifications/initialized'));
  assert.deepEqual(calls.sort(), ['get_site', 'list_versions', 'pvuv_report']);
});
