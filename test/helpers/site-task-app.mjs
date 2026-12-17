import assert from 'node:assert/strict';
import {recordOpsEntry} from '../../integrations/dot-mcp/ops-ledger.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
export async function siteTaskFixture() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const dir = await mkdtemp(join(tmpdir(), 'inf-site-task-'));
  const origin = 'http://127.0.0.1:' + port;
  const sites = [
    {engineId:'eng_a',siteId:'s_first',domain:'same.example.com',label:'站甲'},
    {engineId:'eng_b',siteId:'s_second',domain:'same.example.com',label:'站乙'},
    {engineId:'eng_a',siteId:'s_unique',domain:'bird.example.com',label:'蓝鸟'}
  ];
  const opsEnv={JOT_DATA:dir,DOT_OPS_SITES_JSON:JSON.stringify(sites)};
  for (const [n,site] of sites.entries()) {
    const record = recordOpsEntry({engineId:site.engineId,siteId:site.siteId,kind:'data',key:'sample-data',
      title:'合成采集记录 '+n,summary:'本地验收样本',result:n===1?'blocked':'done'}, {env:opsEnv});
    assert.equal(record.status,'ready');
  }
  const server = spawn(process.execPath, ['--import','./test/helpers/site-task-gfs-fixture.mjs','src/server.mjs'], {env:{
    PATH:process.env.PATH, HOME:dir, JOT_DATA:dir, JOT_PORT:String(port), JOT_AI:'none',
    JOT_CONNECT_SYNC:'0', JOT_WORKSPACE_MODE:'gfs', DOT_GFS_PORTFOLIO_MCP_URL:'https://mcp.example.com/mcp',
    DOT_GFS_PORTFOLIO_READ_TOKEN:'fake_fixture_only', DOT_OPS_SITES_JSON:JSON.stringify(sites),
  }});
  let output = ''; server.stderr.on('data', c => output += c); server.stdout.on('data', c => output += c);
  const close = async () => { if (server.exitCode === null) { server.kill(); await once(server,'exit'); } await rm(dir,{recursive:true,force:true}); };
  for (let i=0;i<60;i++) {
    if (await fetch(origin, {signal:AbortSignal.timeout(300)}).then(r=>r.ok).catch(()=>false)) return {origin,sites,close};
    await new Promise(ok=>setTimeout(ok,40));
  }
  await close(); throw Error(output);
}
