import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { sha512crypt } from '../src/auth.mjs';
import { readDailyDigest, runDigestTick } from '../src/daily-digest.mjs';
import * as delivery from '../scripts/deliver-daily.mjs';
const { createDailyWorker, deliverDaily, openDeliveryStore } = delivery;

const cwd = fileURLToPath(new URL('../', import.meta.url));
const day = '2026-12-26';
const at = time => new Date(`2026-12-27T${time}+08:00`);
const report = { day, text: '昨天新增了两个页面。已复核上线。部分数据尚未收齐。' };
const recipient = { verified:true, identity:'bot', appId:'cli_fixture', identities:{
  bot:{status:'ready'}, user:{userName:'Fixture', openId:'ou_fixture', status:'not_logged_in'},
} };
const receipt = { ok:true, identity:'bot', data:{message_id:'om_fixture'} };
function temp(t, beforeRemove) {
  const root = mkdtempSync(join(tmpdir(), 'jot-delivery-'));
  t.after(async () => {
    await beforeRemove?.();
    rmSync(root, {recursive:true,force:true});
  });
  return root;
}
const independent = {appId:'cli_fixture',openId:'ou_fixture'};
function fixture(t, paired=true) {
  const stores = [];
  const file = join(temp(t, () => stores.forEach(s => s.close())), 'state.sqlite');
  const open = () => {
    const store = openDeliveryStore(file);
    stores.push(store);
    return store;
  };
  const store = open();
  if (paired) store.pair(recipient,independent);
  return { store, open, file, report, recipient, now:at('09:00') };
}

test('首次绑定拒绝同名错人、错应用、未独立核对和缺失任一 ID；拒绝后库仍为空', t => {
  const {store,open} = fixture(t,false);
  const otherUser = {...recipient.identities.user,openId:'ou_other'};
  const wrong = {...recipient,identities:{...recipient.identities,user:otherUser}};
  for (const [status,proof] of [[wrong,independent],[{...recipient,appId:'cli_other'},independent],
    [recipient,undefined],[recipient,{appId:independent.appId}],[recipient,{openId:independent.openId}],
    [recipient,{userName:'Fixture'}],[{...recipient,verified:false},independent]]) {
    assert.throws(() => store.pair(status,proof));
    assert.equal(store.paired(),false);
  }
  assert.equal(open().paired(),false);
  store.pair(recipient,independent);
  assert.equal(open().matches(recipient),true);
  assert.throws(() => store.pair(wrong,{...independent,openId:'ou_other'}));
  assert.equal(open().matches(wrong),false);
});

test('首配要求交互 TTY 无回显输入，不能用昵称或人工输入指定收件人', async t => {
  const {store,file} = fixture(t,false);
  let calls = 0;
  const run = async args => {calls++; assert.deepEqual(args,['--profile','jacob','auth','status','--json','--verify']);return recipient;};
  const input = new PassThrough();
  input.setRawMode = enabled => { input.isRaw = enabled; };
  const output = new PassThrough();
  output.isTTY = true;
  const args = {store,run,input,output};
  await assert.rejects(delivery.pairOwner(args));
  assert.equal(calls,0);
  input.isTTY = true;
  let transcript = '';
  const answers = ['cli_other','ou_fixture','cli_fixture','ou_fixture'];
  output.on('data',chunk => {
    transcript += chunk;
    if (chunk.toString().includes('ID')) {
      assert.equal(input.isRaw,true);
      setImmediate(() => input.write(answers.shift()+'\r'));
    }
  });
  await assert.rejects(delivery.pairOwner(args));
  assert.equal(store.paired(),false);
  await delivery.pairOwner(args);
  assert.equal(store.matches(recipient),true);
  assert.equal(input.isRaw,false);
  assert.equal(calls,2);
  assert.doesNotMatch(transcript + readFileSync(file).toString(),/ou_fixture|cli_other|cli_fixture|Fixture/);
});

test('独占日记录：并发、重启和一小时之后都不会重复发送；正文和日期键不变', async t => {
  const options = fixture(t), sent = [];
  const send = async msg => { sent.push(msg); return receipt; };
  await Promise.all([options.store, options.open()].map(store => deliverDaily({...options,store,send})));
  assert.equal(await deliverDaily({...options,store:options.open(),now:at('22:00'),send}), 'sent');
  assert.equal(sent.length, 1);
  const [recorded] = sent;
  assert.equal(recorded.text, report.text);
  assert.equal(recorded.idempotencyKey, `inf-daily-${day}`);
  assert.equal(recorded.recipient, recipient.identities.user.openId);
  assert.doesNotMatch(readFileSync(options.file).toString(), /ou_fixture|cli_fixture|昨天新增/);
});

test('应用或本人变更、同名冒用、未验证、旧稿、草稿、提前投递均拒绝且不占位', async t => {
  let calls = 0;
  const send = () => { calls++; return receipt; };
  const user = { ...recipient.identities.user, openId:'ou_other' };
  for (const change of [
    {recipient:{...recipient,appId:'cli_other'}}, {recipient:{...recipient,verified:false}}, {recipient:{...recipient,ok:false}},
    {recipient:{...recipient,identity:'user'}}, {recipient:{...recipient,identities:{...recipient.identities,user}}},
    {recipient:{...recipient,identities:{...recipient.identities,bot:{status:'expired'}}}},
    {recipient:'ou_fixture'}, {report:{...report,day:'2026-12-25'}}, {report:{...report,stage:'draft'}},
    {report:{day,text:''}}, {report:{day,text:'<at user_id="all">不可转发</at>'}}, {report:null}, {now:at('08:59:59')},
  ]) {
    const options = fixture(t);
    await deliverDaily({...options,send,...change});
    assert.equal(options.store.status(day), null);
  }
  assert.equal(calls, 0);
});

test('不明回执、超时、进程在发送前退出均保留待核，重启也不自动重发', async t => {
  for (const result of [{ok:true}, {ok:true,data:{message_id:' ' }}, {...receipt,ok:false},
    {code:0,data:receipt.data}, () => { throw Object.assign(Error('lost'),{code:'ECONNRESET'}); }, () => new Promise(() => {})]) {
    const options = fixture(t);
    let calls = 0, beforeSend;
    const send = () => {
      calls++;
      beforeSend = options.open().status(day);
      return typeof result === 'function' ? result() : result;
    };
    assert.equal(await deliverDaily({...options,send,timeoutMs:15}), 'pending');
    assert.equal(await deliverDaily({...options,store:options.open(),send,timeoutMs:15}), 'pending');
    assert.equal(beforeSend, 'pending');
    assert.equal(calls, 1);
  }
  const crashed = fixture(t);
  assert.equal(crashed.store.claim(day),true);
  let retried = false;
  assert.equal(await deliverDaily({...crashed,store:crashed.open(),send:()=>{retried=true;}}),'pending');
  assert.equal(retried,false);
});

function mockMcp(fn) {
  return async (_url, {body}) => {
    const {params} = JSON.parse(body);
    const structuredContent = fn(params.name, params.arguments);
    return {ok:true, json:async () => ({jsonrpc:'2.0', id:1, result:{structuredContent}})};
  };
}
const env = {JOT_DAILY_MCP_URL:'https://test.example.org/mcp',JOT_DAILY_TOKEN:'synthetic-only',JOT_DAILY_DOMAINS:'example.org'};

test('exit 10 停服不重发：不回显原文，重启和次日均拒绝读取、同步及投递', async t => {
  const {store,open,file} = fixture(t);
  const secret = 'synthetic-sensitive-value';
  let now = at('09:00'), calls = 0, sends = 0;
  const opts = {store,env,clock:()=>now,fetchImpl:mockMcp(()=>{calls++; return report;}),run:async (_,text)=>{
    if (!text) return recipient;
    sends++;
    throw Object.assign(Error(secret),{code:10,stderr:JSON.stringify({ok:false,error:{type:'confirmation',
      subtype:'confirmation_required',risk:'high-risk-write',action:secret,hint:secret}})});
  }};
  const tick = createDailyWorker(opts);
  assert.equal(await tick(),'confirmation_required');
  assert.equal(store.status(day),'pending');
  assert.equal(open().haltReason(),'confirmation_required');
  assert.equal(await tick(),'confirmation_required');
  for (const utc of ['2026-12-28T00:50:00Z','2026-12-28T01:00:00Z']) {
    now = new Date(utc);
    assert.equal(await createDailyWorker({...opts,store:open()})(),'confirmation_required');
  }
  assert.equal(await deliverDaily({store:open(),report:{...report,day:'2026-12-27'},recipient,now,send:()=>{sends++;}}),'confirmation_required');
  assert.equal(sends,1); assert.equal(calls,1);
  const logs = [];
  const code = await delivery.runDeliveryLoop({service:true,tick,log:value=>logs.push(value),sleepImpl:()=>assert.fail('不得继续轮询')});
  assert.equal(code,10);
  assert.match(logs.join(' '),/confirmation_required.*high-risk-write/);
  assert.doesNotMatch(logs.join(' ') + readFileSync(file).toString(),/synthetic-sensitive-value|ou_fixture|cli_fixture|昨天新增/);
});

test('身份核对或预览触发确认门禁也要持久停服；不伪造一条发送记录', async t => {
  for (const preview of [false,true]) {
    const {store,open} = fixture(t);
    const run = async (_,text) => {
      if (preview && !text) return recipient;
      if (!preview) throw Object.assign(Error('fixture'),{code:10});
      return {ok:false,error:{type:'confirmation',subtype:'confirmation_required'}};
    };
    const tick = createDailyWorker({store,preview,run,clock:()=>at('09:01'),env,fetchImpl:mockMcp(()=>report)});
    assert.equal(await tick(),'confirmation_required');
    assert.equal(open().haltReason(),'confirmation_required');
    assert.equal(store.status(day),null);
  }
});

test('权限失败或身份漂移持久停服，不向下一轮或次日放行；临时网络故障才允许重读', async t => {
  for (const scenario of ['permission','auth','wrong','unverified','unknown','sender']) {
    const {store,open} = fixture(t);
    let cli = 0;
    const opts = {store,env,clock:()=>at('09:00'),fetchImpl:mockMcp(()=>report),run:async (_,text)=>{
      cli++;
      if (scenario === 'wrong') return {...recipient,appId:'cli_other'};
      if (scenario === 'sender') return text ? {...receipt,identity:'user'} : recipient;
      if (scenario === 'unverified') return {...recipient,verified:false};
      if (scenario === 'unknown') throw Object.assign(Error('fixture'),{code:1,stderr:'invalid'});
      if (scenario === 'permission' && !text) return recipient;
      const error = {type:scenario==='permission'?'authorization':'authentication',subtype:'missing_scope',message:'never-echo'};
      throw Object.assign(Error('fixture'),{code:1,stderr:JSON.stringify({ok:false,error})});
    }};
    const expected = ['wrong','unverified','sender'].includes(scenario) ? 'identity_mismatch' : scenario === 'unknown' ? 'cli_failure' : 'permission_denied';
    const tick = createDailyWorker(opts);
    assert.equal(await tick(),expected);
    assert.equal(await tick(),expected);
    assert.equal(store.status(day),['permission','sender'].includes(scenario) ? 'pending' : null);
    const restarted = createDailyWorker({...opts,store:open(),clock:()=>new Date('2026-12-28T01:00:00Z')});
    const logs = [];
    assert.notEqual(await delivery.runDeliveryLoop({service:true,tick:restarted,log:v=>logs.push(v),sleepImpl:()=>assert.fail('不得轮询')}),0);
    assert.equal(cli,['permission','sender'].includes(scenario) ? 2 : 1);
    assert.match(logs.join(' '),new RegExp(expected));
    assert.doesNotMatch(logs.join(' '),/never-echo|ou_fixture|cli_other/);
  }
  const {store} = fixture(t);
  let first = true;
  const tick = createDailyWorker({store,env,clock:()=>at('09:00'),fetchImpl:mockMcp(()=>report),run:async (_,text)=>{
    if (first) {first=false;throw Object.assign(Error('network'),{code:'ETIMEDOUT'});}
    return text ? receipt : recipient;
  }});
  assert.equal(await tick(),'unavailable'); assert.equal(store.haltReason(),null);
  assert.equal(await tick(),'sent');
});

test('MCP 拒绝或重定向须停服；429、5xx、超时和未就绪可重读', async t => {
  for (const fail of [() => ({status:401}),() => ({status:403}),() => ({status:302}),() => ({ok:true,redirected:true}),
    () => {throw TypeError('unexpected redirect');},
    () => Response.json({jsonrpc:'2.0',id:1,result:{isError:true,content:[{text:'Permission denied or token policy revoked/updated.'}]}})]) {
    const {store,open} = fixture(t);
    let calls = 0;
    const tick = createDailyWorker({store,env,clock:()=>at('09:00'),fetchImpl:async()=>{calls++;return fail();},run:()=>assert.fail()});
    assert.match(await tick(),/^mcp_(denied|failure)$/);
    assert.equal(await tick(),open().haltReason()); assert.equal(calls,1);
  }
  const {store} = fixture(t);
  const replies = [()=>({status:429}),()=>({status:503}),()=>{throw new DOMException('timeout','TimeoutError');},
    mockMcp(()=>({status:'not_ready'})),mockMcp(()=>report)];
  const tick = createDailyWorker({store,env,clock:()=>at('09:00'),fetchImpl:(...args)=>replies.shift()(...args),run:async (_,text)=>text?receipt:recipient});
  for (const next of ['unavailable','unavailable','unavailable','not_ready','sent']) assert.equal(await tick(),next);
  assert.equal(store.haltReason(),null);
});

test('08:59 缺本机材料按 partial 同步，跨 09:00 封稿拒写后依然读正式稿', async t => {
  const {store} = fixture(t);
  let now = at('08:59:58'), coverage;
  const tick = createDailyWorker({store,env:{...env,JOT_DAILY_SEO_ROOT:temp(t)},clock:()=>now,
    fetchImpl:async (url,opts)=>{
      const {name,arguments:args} = JSON.parse(opts.body).params;
      if (name === 'record_daily_facts') {
        coverage = args.coverage; now = at('09:00:01');
        return Response.json({jsonrpc:'2.0',id:1,result:{isError:true,content:[{type:'text',text:'Daily evidence unavailable or invalid.'}]}});
      }
      return mockMcp(()=>report)(url,opts);
    },run:async (_,text)=>text?receipt:recipient});
  assert.equal(await tick(),'sync_closed'); assert.equal(coverage,'partial');
  assert.equal(await tick(),'sent');
});

test('受控恢复核对同一绑定且保留已发及待核；确认门禁不能恢复或降级', async t => {
  const {store,open} = fixture(t);
  store.claim(day); store.claim('2026-12-25'); store.sent('2026-12-25','om_fixture');
  store.halt('permission_denied');
  const input = new PassThrough(), output = new PassThrough();
  input.isTTY = output.isTTY = true;
  input.setRawMode = value => {input.isRaw=value;};
  const answers = ['cli_fixture','ou_other','cli_fixture','ou_fixture'];
  output.on('data',()=>setImmediate(()=>input.write(answers.shift()+'\r')));
  let calls = 0;
  const args = {store,run:async()=>{calls++;return recipient;},input,output,recover:true};
  await assert.rejects(delivery.pairOwner(args));
  assert.equal(open().haltReason(),'permission_denied');
  await delivery.pairOwner(args);
  assert.equal(open().haltReason(),null);
  assert.equal(store.status(day),'pending'); assert.equal(store.status('2026-12-25'),'sent');
  store.halt('confirmation_required'); store.halt('cli_failure');
  await assert.rejects(delivery.pairOwner(args));
  assert.equal(calls,2); assert.equal(open().haltReason(),'confirmation_required');
});

test('同一个本机服务 08:50 同步，09:00 只等正式稿，再用固定 jacob bot、本人和 stdin 投递', async t => {
  const { store } = fixture(t), rpc = [], cli = [];
  let now = at('08:49:59'), data = {status:'not_ready'};
  const worker = createDailyWorker({store,env:{...env,JOT_DAILY_SEO_ROOT:temp(t)},clock:()=>now,
    fetchImpl:mockMcp((name,args) => {
      rpc.push(name);
      if (name === 'record_daily_facts') {
        assert.equal(args.day,day);
        return {status:'ready',received:1,complete:true};
      }
      return data;
    }),
    run:async (args,input) => { cli.push([args,input]); return input ? receipt : recipient; },
  });
  await worker(); assert.equal(rpc.length,0);
  now = at('08:50'); await worker(); await worker();
  assert.deepEqual(rpc,['record_daily_facts']);
  now = at('09:00'); await worker();
  assert.equal(cli.length,0);
  data = report;
  now = at('09:01'); assert.equal(await worker(),'sent'); await worker();
  assert.deepEqual(rpc,['record_daily_facts','read_daily_digest','read_daily_digest']);
  assert.deepEqual(cli,[
    [['--profile','jacob','auth','status','--json','--verify'],undefined],
    [['--profile','jacob','im','+messages-send','--as','bot','--user-id','ou_fixture','--idempotency-key',`inf-daily-${day}`,'--text','-','--json'],report.text],
  ]);
});

test('离线后仅补当日应发正文；预览不入账，跨午夜迟到的响应不得投递', async t => {
  const {store} = fixture(t), sent = [];
  let now = at('23:59:56'), data = {...report,day:'2026-12-24'};
  const opts = {store,env,clock:()=>now,fetchImpl:mockMcp(name => {
    assert.equal(name,'read_daily_digest'); return data;
  }), run:async (args,text) => {
    if (!text) return recipient;
    sent.push([args.at(-1),text]); return receipt;
  }};
  await createDailyWorker(opts)();
  data = report;
  await createDailyWorker({...opts,preview:true})();
  assert.equal(store.status(day),null);
  await createDailyWorker({...opts,run:async () => { now = new Date('2026-12-27T16:00:00Z'); return recipient; }})();
  assert.equal(store.status(day),null);
  assert.deepEqual(sent,[['--dry-run',report.text]]);
  now = new Date('2026-12-28T01:01:00Z');
  data = {day:'2026-12-27',text:'新的成果。'};
  assert.equal(await createDailyWorker(opts)(),'sent');
  assert.deepEqual(sent.at(-1), ['--json',data.text]);
  assert.equal(store.status(day),null);
});

test('MCP 即使附带日期和正文，也拒收草稿、预览及异常字段', async t => {
  let calls = 0;
  for (const extra of [{status:'draft'},{stage:'preview'},{refs:[]},{status:'not_ready'}]) {
    const {store} = fixture(t);
    const worker = createDailyWorker({store,env,clock:()=>at('09:01'),
      fetchImpl:mockMcp(()=>({...report,...extra})),run:async()=>{calls++;return recipient;}});
    assert.equal(await worker(),'worker_failure');
    assert.equal(store.status(day),null);
  }
  assert.equal(calls,0);
});

test('默认入口只显示用法，运行测试不调飞书', () => {
  const output = execFileSync(process.execPath, ['scripts/deliver-daily.mjs'], {cwd,encoding:'utf8',timeout:5000,env:{SystemRoot:process.env.SystemRoot}});
  assert.match(output,/--service/);
});

// Isolated loopback fixture: no real settings, sessions, agents, background schedules or external services.
async function dailyServer(t, auth) {
  let child;
  const root = temp(t, async () => {
    if (child?.exitCode === null && child.signalCode === null) {const stopped=once(child,'exit'); child.kill(); await stopped;}
  });
  const s = createServer().listen(0,'127.0.0.1');
  await once(s,'listening');
  const { port } = s.address();
  s.close(); await once(s,'close');
  const origin = `http://127.0.0.1:${port}`;
  const now = at('09:00');
  const serverEnv = {JOT_PORT:String(port),JOT_WORKSPACE_MODE:'gfs',JOT_DATA:root,JOT_AI:'none',JOT_CONNECT_SYNC:'0',
    JOT_AICODING:root,JOT_BUTLER:root,JOT_CODEX_HOME:root,JOT_CLAUDE_DIR:root,JOT_KNOWN_SECRETS:'off',
    DOT_OPS_SITES_JSON:JSON.stringify([{domain:'example.org',label:'Fixture',engineId:'eng_fixture',siteId:'s_test'}])};
  if (auth) serverEnv.JOT_ADMIN_PASSWORD_HASH = sha512crypt('fixture-only','$6$rounds=1000$fixture$');
  if (process.platform !== 'win32') runDigestTick({env:serverEnv,now}); // POSIX-only private archive
  const expected = readDailyDigest({env:serverEnv,now});
  child = spawn(process.execPath,['--input-type=module','-e',
    `import {mock} from 'node:test'; mock.timers.enable({apis:['Date'],now:${+now}}); await import('./src/server.mjs');`],
    {cwd,env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,...serverEnv},stdio:['ignore','pipe','pipe']});
  await new Promise((resolve,reject) => {
    child.stdout.on('data', buf => {if (buf.toString().includes(`localhost:${port}`)) resolve();});
    child.once('exit', () => reject(Error('Fixture server exited')));
    child.once('error',reject);
  });
  const get = (headers={},method='GET') => fetch(`${origin}/api/inf/daily`,{method,headers,signal:AbortSignal.timeout(3000)});
  return {origin,get,expected};
}

test('私有首页：关闭认证、无会话、跨站、非 GET 均不能读；登录后只返回与归档一致的成稿', {timeout:20000}, async t => {
  const unprotected = await dailyServer(t,false);
  assert.equal((await unprotected.get()).status,403);
  const {origin,get,expected} = await dailyServer(t,true);
  assert.equal((await get()).status,401);
  const login = await fetch(`${origin}/api/auth/login`,{method:'POST',headers:{origin,'content-type':'application/json'},
    body:JSON.stringify({user:'admin',password:'fixture-only'})});
  assert.equal(login.status,200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await get({cookie,origin:'https://outside.example.org'})).status,403);
  assert.equal((await get({cookie,origin,'content-type':'application/json'},'POST')).status,405);
  const response = await get({cookie,origin});
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const homeReport = await response.json();
  assert.deepEqual(homeReport,expected ?? {status:'not_ready'});
  if (process.platform !== 'win32') {
    assert.equal(expected.day,day);
    const sent = [];
    const worker = createDailyWorker({store:fixture(t).store,clock:()=>at('09:00'),env,
      fetchImpl:mockMcp(()=>expected),run:async (_,text)=>{if(!text) return recipient; sent.push(text); return receipt;}});
    assert.equal(await worker(),'sent');
    assert.deepEqual(sent,[homeReport.text]);
  }
});

const source = name => readFileSync(join(cwd,'public',name),'utf8');
function home() {
  const calls = [], timers = new Map(), listeners = new Set(), observers = new Set();
  const node = () => ({textContent:'',set innerHTML(_) {assert.fail('日报只接受纯文本');}});
  const text = node(), date = node();
  const card = {isConnected:true,querySelector:key => key === '[data-inf-day]' ? date : text};
  let privateMode = true, now = +at('08:59'), nextId = 0;
  const document = {hidden:false, documentElement:{classList:{contains:n=>n==='pv-on' && privateMode}},
    querySelector:() => ({}), addEventListener:(event,fn)=>listeners.add(fn),removeEventListener:(event,fn)=>listeners.delete(fn)};
  const window = {};
  const context = {window,document, AbortController, Date:class extends Date {static now(){return now;}},
    MutationObserver:class {constructor(fn){this.fn=fn;} observe(){observers.add(this.fn);} disconnect(){observers.delete(this.fn);} },
    setTimeout:(fn,ms)=>{const id=++nextId;timers.set(id,{fn,due:now+ms});return id;}, clearTimeout:id=>timers.delete(id),
    fetch:(url,{signal})=>new Promise(resolve => calls.push({signal,url,reply:(data,ok=true)=>resolve({ok,json:async()=>data})})),
  };
  runInNewContext(source('inf-shell.js'), context);
  const mount = () => window.InfShell.mountHomeSummary(card);
  const change = value => {privateMode=value; for(const fn of [...observers]) fn();};
  const hide = value => {document.hidden=value; for(const fn of [...listeners]) fn();};
  const advance = time => {
    assert.ok(+time>=now);
    for(let n=0; n<100; n++) {
      const job=[...timers].sort((a,b)=>a[1].due-b[1].due)[0];
      if(!job || job[1].due>+time) {now=+time;return;}
      const [id,{fn,due}]=job;
      timers.delete(id);now=due;fn();
    }
    assert.fail('时钟未按实际到期时间向前推进');
  };
  return {mount,change,hide,advance,text,date,card,calls,timers,listeners,observers};
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('GFS 首屏纯文本、移动换行、隐私模式清除并停止请求、后台和跨日更新、不重复定时器', async () => {
  const app = source('app.js'), css = source('inf-shell.css');
  assert.match(app,/id="infHomeSummary"[\s\S]*昨天的成果[\s\S]*id="infPulseRoot"/);
  assert.doesNotMatch(source('inf-shell.js'),/需要你决策|AI 团队最近活动/);
  assert.match(css,/\.inf-daily-text\s*\{[^}]*overflow-wrap:\s*anywhere/);
  const h = home();
  h.mount(); h.mount(); h.change(false);
  assert.equal(h.calls.length,0); assert.equal(h.timers.size,1); assert.equal(h.listeners.size,1);
  const deadline=()=>{assert.equal(h.timers.size,1);return [...h.timers.values()][0].due;};
  const due=+at('09:00');
  assert.equal(deadline(),due);assert.equal(h.observers.size,1);
  h.advance(due-1);assert.equal(h.calls.length,0);
  h.advance(due);assert.equal(h.calls.length,1);assert.equal(h.calls[0].url,'/api/inf/daily');
  h.change(true); assert.equal(h.calls[0].signal.aborted,true); assert.equal(h.timers.size,0);
  h.change(false);
  const text = '<img src=x onerror=bad()>。' + 'long'.repeat(80);
  h.calls[1].reply({day,text}); await flush();
  h.calls[0].reply(report); await flush();
  assert.equal(h.text.textContent,text);
  h.change(true); assert.equal(h.text.textContent,'');
  h.change(false); h.calls[2].reply({...report,day:'2026-12-25'}); await flush();
  assert.notEqual(h.text.textContent,report.text);
  h.hide(true); assert.equal(h.timers.size,0);
  h.hide(false); h.calls[3].reply(report); await flush();
  assert.equal(h.text.textContent,report.text); assert.equal(h.timers.size,1);
  const midnight=Date.parse('2026-12-27T16:00:00Z');
  assert.equal(deadline(),midnight);h.advance(midnight-1);assert.equal(h.text.textContent,report.text);
  h.advance(midnight);assert.equal(h.date.textContent,'2026-12-27');
  assert.notEqual(h.text.textContent,report.text);
  const tomorrow=midnight+9*3600000;
  assert.equal(deadline(),tomorrow);h.advance(tomorrow-1);assert.equal(h.calls.length,4);
  h.advance(tomorrow);h.calls[4].reply(report,false);await flush();
  assert.notEqual(h.text.textContent,report.text);assert.equal(deadline(),tomorrow+60000);
  h.advance(tomorrow+59999);assert.equal(h.calls.length,5);
  h.advance(tomorrow+60000);assert.equal(h.calls.length,6);
  h.calls[5].reply(report);await flush();assert.notEqual(h.text.textContent,report.text);
  assert.equal(deadline(),tomorrow+120000);
  h.advance(tomorrow+120000);h.calls[6].reply({...report,day:'2026-12-27'});await flush();
  assert.equal(h.text.textContent,report.text);assert.equal(deadline(),midnight+86400000);
  h.card.isConnected=false; h.change(false);
  assert.equal(h.observers.size + h.listeners.size + h.timers.size,0);
});

test('本机断网只重试发送前的同步和读取，恢复后仅投递一次',async t=>{
  for(const code of ['ENOTFOUND','EHOSTUNREACH','ENETDOWN','EHOSTDOWN']) {
    const {store}=fixture(t); let now=at('08:50'),sent=0;
    const drop=()=>{ throw Object.assign(new TypeError('fetch failed'),{cause:{code}}); };
    const replies=[drop,mockMcp(()=>({status:'ready',received:1,complete:true})),drop,mockMcp(()=>report)];
    const worker=createDailyWorker({store,env:{...env,JOT_DAILY_SEO_ROOT:temp(t)},clock:()=>now,
      fetchImpl:(...args)=>replies.shift()(...args),run:async(_,input)=>{ if(input){sent++;return receipt;}return recipient; }});
    assert.equal(await worker(),'unavailable',code);assert.equal(store.haltReason(),null);
    assert.equal(await worker(),'synced');now=at('09:00');
    assert.equal(await worker(),'unavailable');assert.equal(store.haltReason(),null);
    assert.equal(await worker(),'sent');assert.equal(await worker(),'sent');assert.equal(sent,1);
  }
});
