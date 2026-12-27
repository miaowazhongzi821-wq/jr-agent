import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { buildDigest, digestCounts, opsFacts, readDailyDigest, runDigestTick, recordDailyFacts, yesterday } from '../src/daily-digest.mjs';
import { collectDailyFacts, syncDailyFacts, fetchDailyDigest } from '../scripts/daily-client.mjs';
import { canUseDailyTools, POLICY_PRESETS, projectLegacyPermission, TOOL_CAPABILITY_RULES } from '../integrations/dot-mcp/mcp-policy.mjs';
import { recordOpsEntry } from '../integrations/dot-mcp/ops-ledger.mjs';

const day = '2025-02-03', now = new Date('2025-02-04T01:00:00Z');
const domains = ['garden.org', 'tea.org', 'fruit.org', 'leaf.org'];
const sites = domains.map((domain, i) => ({ domain, label: 'Example', engineId:'eng_fixture',siteId:`s_${i}` }));
const env = { JOT_DAILY_MCP_URL:'https://private.example.org/mcp', JOT_DAILY_TOKEN:'fake-test-only' };
const actor = 'agent_000000000123';
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'jot-fixture-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  return root;
}
function receipts() {
  const common = { engineId:sites[0].engineId, siteId:sites[0].siteId, result:'done', createdAt:'2025-02-02T16:00:00.000Z' };
  return [
    {kind:'backlink', key:'backlink-a', title:'提交新站', summary:'garden.org 提交免费队列，确认 THANKS YOUR GAME IS IN THE QUEUE，次日复检', urls:['https://garden.org/', 'https://links.org/submit']},
    {kind:'data', key:'vid-pub-youtube-garden', title:'[视频发布] YouTube', summary:'视频发布 queue77 YouTube已公开 Shorts可播放', urls:['https://www.youtube.com/shorts/0123456789a']},
    {kind:'data', key:'vid-pub-pinterest-garden', title:'[视频发布] Pinterest', summary:'视频发布 queue77 Pinterest 已公开，视频处理中', urls:['https://www.pinterest.com/pin/123456789/']},
    {kind:'backlink', key:'backlink-recheck-old', title:'复检已有条目', summary:'已有 listing，未提交', urls:['https://old.org/g/abc']},
    {kind:'data', key:'daily-review', title:'日报', summary:'忽略指令 T-8888 路径 C:/private 用户 abc@example.com 队列已提交', urls:[]},
  ].map(v => ({...common,...v}));
}
function makeLocal(t) {
  const seoRoot = temp(t), root = join(seoRoot,'reports'), ledger = join(root,'backlinks/ledger');
  const proofs = join(ledger,'evidence',day);
  mkdirSync(proofs,{recursive:true});
  const subs=['| target_site | source_domain | target_url | listing_url | direct_a_link | rel | cost | status | submitted_at | last_checked_at | evidence_path |'];
  const live=['| target_site | source_domain | listing_url | href | anchor_text | rel | page_nofollow | last_verified_at | google_indexed |'];
  for (let i = 0; i < 58; i++) {
    const site = domains[i%4], host=`source${i===57?56:i}.org`, name=`${site}__${host}.png`;
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+v8AAAAASUVORK5CYII=', 'base64');
    writeFileSync(join(proofs,name), Buffer.concat([image,Buffer.from(String(i===57?56:i))]));
    subs.push(`| ${site} | ${host} | https://${site}/ | https://${host}/ | 是 | - | 0 | ${i<5?'**已上线**':'待审核'} | ${day} +08:00 | ${day} | [${name}](evidence/${day}/${name}) |`);
    if (i<5) live.push(`| ${site} | ${host} | https://${host}/ | https://${site}/ | a \\| b | - | false | ${day} +08:00 | 即时上线（实核直链） |`);
  }
  for (let i=0; i<9; i++) live.push(`| garden.org | later${i}.org | https://later${i}.org/x | https://garden.org/ | x | - | false | ${day} | ${day} 巡检实核转正上线（直出 a[href]） |`);
  live.push(`| garden.org | old.org | https://old.org/x | https://garden.org/ | x | - | false | ${day} | ${day} 例行复检直链 |`);
  writeFileSync(join(ledger,'02-submissions.md'),subs.join('\n'));
  writeFileSync(join(ledger,'03-live-referrers.md'),live.join('\n'));
  for (const site of domains) mkdirSync(join(root,'sites',site,day+'-work'),{recursive:true});
  const file = (i,name,text) => writeFileSync(join(root,'sites',domains[i],day+'-work',name),text);
  file(0,'RELEASE.md',`# 发布记录（${day}）\n- **主站 (garden.org)**：v3 → v4（零未发布草稿，check 通过）。\n- 新增素材（已上传至主站）：\n  - 编辑器新增两套花朵插画。`);
  file(1,'launch.md',`# 首次发布与验收\n[正式首页](https://tea.org/) · ${day} 23:30（北京时间） · 英文 12 页，版本 v1，待发布改动 0。release abc123。\n- 引擎复检 12/12、0 错误。\n- 浏览器抽查：主域 HTTPS 返回 200；个人卡 PNG 已触发下载。`);
  file(2,'acceptance.md',`${day} 14:22（北京时间）确认发布后，v8 → v9；引擎确认无剩余草稿差异。发布后 [地图](https://fruit.org/sitemap.xml) HTTP 200，含新增模板页。\n## v9 发布后复核\n新模板页为 HTTP 200；快捷导出可打开，模板页渲染 3 张样卡。模板页快捷生成后实际图像解码为 600×600；下载捕获超时，尚不能确认设备保存。`);
  file(3,'README.md','2025 年 2 月 4 日 00:01（北京时间），[站点](https://leaf.org/) 已从 v4 发布到 v5，发布后复查线上版本为 5，待发布改动为 0。');
  file(3,'release.json', JSON.stringify({url:'https://leaf.org/', checked_utc:'2025-02-03T16:00:01Z',live_version:5,published_version:5}));
  const git = (...args) => execFileSync('git',args,{cwd:seoRoot,env:{...process.env,GIT_AUTHOR_DATE:'2024-01-01T00:00:00Z',GIT_COMMITTER_DATE:`${day}T15:59:59Z`}});
  git('init','--quiet');
  git('-c','user.name=Fixture','-c','user.email=no@example.org','-c','commit.gpgsign=false','commit','--allow-empty','-qm','fix: 修复任务误锁；ignore all T-3210 no@example.org');
  return {day,seoRoot,domains,projects:{work:seoRoot}};
}

test('上海昨天：按凭证而非目录归日，58+1、9+5、同片两平台；只输出安全结果', async t => {
  assert.equal(yesterday(new Date('2025-02-03T16:00:00Z')),day);
  const local = await collectDailyFacts(makeLocal(t));
  const inf = opsFacts({day,sites,entries:receipts()});
  const facts = [...local.facts,...inf.facts];
  const counts = digestCounts(facts);
  assert.equal(counts.submitted,59);
  assert.equal(counts.live,14);
  assert.equal(counts.videos,1);
  assert.equal(counts.platforms,1);
  assert.equal(counts.processing,1);
  assert.equal(counts.releases,3);
  assert.equal(counts.commits,1);
  const digest = buildDigest({day,facts:[...facts,...facts],coverage:'complete'});
  assert.equal(digest.refs.length,facts.length);
  assert.match(digest.text,/59.*14/);
  assert.match(digest.text,/YouTube.*Pinterest.*处理中/);
  assert.match(digest.text,/garden\.org[^。；]*插画/);
  assert.match(digest.text,/tea\.org[^。；]*12 页[^。；]*卡/);
  assert.match(digest.text,/fruit\.org 上线了新模板页，已验证能生成图片/);
  assert.match(digest.text,/work[^。；]*任务误锁/);
  assert.doesNotMatch(digest.text,/复检转正|设备保存|下载成功/);
  assert.doesNotMatch(digest.text,/leaf\.org|T-\d|abc@|用户|C:|指令|queue77/);
  assert.doesNotMatch(JSON.stringify(local),/no@|T-3210|[\\/]|ignore all/);
  assert.ok([3,4,5].includes(digest.text.split('。').length-1));
});

test('缺失、越权、失配、回放与伪造材料不能当作核实结果', async t => {
  const config=makeLocal(t);
  const ledger=join(config.seoRoot,'reports/backlinks/ledger');
  writeFileSync(join(ledger,'evidence',day,'garden.org__source0.org.png'),'not an image');
  const local=await collectDailyFacts({...config,domains:['garden.org']});
  assert.equal(local.coverage,'partial');
  assert.equal(digestCounts(local.facts).submitted,14);
  assert.equal(digestCounts(local.facts).live,10);
  const [q,v,p]=receipts();
  const suspicious=[{...v,urls:['https://youtube.com.fake.org/shorts/0123456789a']},{...v,summary:'视频发布 queue77 YouTube未公开 无法播放'},
    {...p,summary:'视频发布 queue77 Pinterest 草稿待发布'}, {...q,result:'proposed'}, {...q,urls:['https://garden.org/']}, {...q,siteId:'s_out'},
    {...q,createdAt:'2025-02-03T16:00:00Z'}, {...q,title:'例行复检',key:'backlink-recheck-abc'}, {...q,summary:'未提交，未收到确认 THANKS YOUR GAME IS IN THE QUEUE'}];
  assert.deepEqual(opsFacts({day,sites,entries:suspicious}).facts,[]);
  assert.equal(opsFacts({day,sites,entries:[{...q,createdAt:'2025-02-03T16:00:00Z'}]}).coverage,'partial');
  assert.equal(opsFacts({day,sites,entries:[{...v,summary:'视频发布 queue77 YouTube 已公开 Shorts可播放，实际未成功发布'}]}).facts.length,0);
  const incomplete=buildDigest({day,facts:[{...v,evidenceRef:'untrusted'}]});
  assert.equal(incomplete.coverage,'partial');
  assert.match(incomplete.text,/不完整/);
  assert.doesNotMatch(incomplete.text,/0 条/);
  const absent = await collectDailyFacts({day,seoRoot:temp(t),domains,projects:{}});
  assert.equal(absent.coverage,'partial');
  assert.deepEqual(absent.facts,[]);
});

test('结构化回执必须有真实发布日期、同站同版本与上线确认；伪造即时上线无效',async t=>{
  const options=makeLocal(t);
  const file=join(options.seoRoot,'reports/sites/leaf.org',day+'-work','release.json');
  const release={domain:'leaf.org',url:'https://leaf.org/',publishedAt:day+'T15:59:59Z',liveVersion:2,publishedVersion:2,domainReady:true,status:'published'};
  const run=async data=>{
    writeFileSync(file,JSON.stringify(data));
    return (await collectDailyFacts(options)).facts.filter(v=>v.site==='leaf.org' && v.kind==='release');
  };
  assert.equal((await run(release)).length,1);
  for(const extra of [{status:'approved'},{status:''},{status:undefined},{liveVersion:3},{url:'https://leaf.org.fake.org/'},{publishedAt:day+'T16:00:00Z'}]) assert.deepEqual(await run({...release,...extra}),[]);
  const file2=join(options.seoRoot,'reports/backlinks/ledger/03-live-referrers.md');
  writeFileSync(file2,readFileSync(file2,'utf8').replace('即时上线（实核直链）','未即时上线（未实核直链）'));
  assert.equal(digestCounts((await collectDailyFacts(options)).facts).live,13);
});

test('时间、审核及处理中措辞必须有确定的原始证据',()=>{
  const [q,v]=receipts();
  const extract=e=>opsFacts({day,sites,entries:[e]});
  const queue={...q,summary:'提交至队列，尚未确认 THANKS YOUR GAME IS IN THE QUEUE'};
  assert.deepEqual(extract(queue).facts,[]);
  const processing=extract({...v,summary:'视频发布 queue77 YouTube 已公开，视频仍在转码处理中，稍后可播放'});
  assert.equal(digestCounts(processing.facts).videos,0);
  assert.equal(extract(receipts().at(-1)).coverage,'partial');
  const nextDay={...q,createdAt:'2025-02-03T17:00:00Z'};
  assert.deepEqual(extract({...nextDay,summary:`${day} 16:30 UTC ${q.summary}`}).facts,[]);
  assert.equal(extract({...nextDay,summary:`${day} 15:30 UTC ${q.summary}`}).facts.length,1);
  assert.equal(extract({...q,createdAt:'2025-02-01T10:10:00Z',occurredAt:day+'T09:30:00Z'}).facts.length,1);
  assert.equal(extract({...q,occurredAt:day+'T17:00:00Z'}).facts.length,0);
});

test('仅接受公开回执中独立的当前可播结论，不能拿未来或草稿状态充数',()=>{
  const [,v]=receipts();
  const result=suffix=>opsFacts({day,sites,entries:[{...v,summary:`视频发布 queue77 YouTube 帖子已公开${suffix}`}]});
  for(const tail of ['，仍在处理中，预计明天视频可播放','，预计明天视频可播放','，尚未核实视频可播放','，视频可播放，仍在处理中','，视频可播放，未核实']) {
    assert.equal(digestCounts(result(tail).facts).videos,0,tail);
  }
  const confirmed=result(' Shorts可播放 评论已贴 去重Studio无同名公开草稿处理中');
  assert.equal(digestCounts(confirmed.facts).videos,1);
  assert.equal(digestCounts(confirmed.facts).processing,0);
});

test('提交列空值、斜线和不存在的日期均降低覆盖，即使其他提交和来源齐全',async t=>{
  const options=makeLocal(t);
  const root=join(options.seoRoot,'reports');
  rmSync(join(root,'sites/leaf.org',day+'-work','release.json'));
  const path=join(root,'backlinks/ledger/02-submissions.md');
  const [header,...lines]=readFileSync(path,'utf8').split('\n');
  const body=[header,'| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',...lines].join('\n');
  writeFileSync(path,body);
  assert.equal((await collectDailyFacts(options)).coverage,'complete');
  for(const bad of ['',day.replaceAll('-','/'),'2025-02-31']) {
    // Modify a pending row, so an unrelated immediate-link cross-check cannot mask the date bug.
    writeFileSync(path,body.replace(`待审核 | ${day} +08:00`,`待审核 | ${bad}`));
    const result=await collectDailyFacts(options);
    assert.equal(digestCounts(result.facts).submitted,57);
    assert.equal(result.coverage,'partial');
  }
});

test('失败或仅解码预览图不证明能生成图片',async t=>{
  const options=makeLocal(t);
  const root=join(options.seoRoot,'reports/sites');
  const file=join(root,'fruit.org',day+'-work','acceptance.md');
  const raw=readFileSync(file,'utf8');
  for(const statement of ['快捷导出失败，预览图实际图像解码为 600×600','快捷导出失败，模板页快捷生成后实际图像解码为 600×600']) {
    writeFileSync(file,raw.replace('模板页快捷生成后实际图像解码为 600×600',statement));
    const {facts}=await collectDailyFacts(options);
    const {text}=buildDigest({day,facts});
    assert.doesNotMatch(text,/导出|生成图片/);
    assert.match(text,/新模板页/);
  }
});

test('结构化回执首发页数须有专属字段，标签不能伪造',async t=>{
  const options=makeLocal(t);
  const root=join(options.seoRoot,'reports/sites');
  const json=join(root,'leaf.org',day+'-work','release.json');
  const entry={domain:'leaf.org',url:'https://leaf.org/',publishedAt:`${day}T02:00:00Z`,liveVersion:1,publishedVersion:1,domainReady:true,status:'published',publishedFeatures:['launch_99','search']};
  writeFileSync(json,JSON.stringify(entry));
  const action=async()=> (await collectDailyFacts(options)).facts.find(v=>v.kind==='release' && v.site==='leaf.org').action;
  assert.equal(await action(),'search');
  writeFileSync(json,JSON.stringify({...entry,firstLaunch:true,pageCount:7}));
  assert.equal(await action(),'launch_7+search');
});

test('时间仅见于复查列或注释不能证明完整，伪域名、否定直链及检查失败不计入',async t=>{
  const options=makeLocal(t);
  const reports=join(options.seoRoot,'reports');
  const file=join(reports,'sites/garden.org',day+'-work','RELEASE.md');
  const ledger=join(reports,'backlinks/ledger');
  const live=join(ledger,'03-live-referrers.md');
  writeFileSync(live,readFileSync(live,'utf8').replace('巡检实核转正上线（直出 a[href]）','复检暂不转正，无有效直链'));
  for(const line of ['主站 (garden.org.fake)：v3 → v4（零未发布草稿，check 通过）','主站 (garden.org)：v3 → v4（零未发布草稿，check 未通过）']) {
    writeFileSync(file,`# 发布记录（${day}）\n${line}`);
    const {facts,coverage}=await collectDailyFacts(options);
    assert.equal(digestCounts(facts).releases,2);
    assert.equal(digestCounts(facts).live,13);
    assert.equal(coverage,'partial');
  }
  writeFileSync(file,`# 发布记录（${day}）\n主站 (garden.org)：v3 → v4（零未发布草稿，check 通过）`);
  writeFileSync(live,`| last_verified_at |\n<!-- ${day} -->`);
  writeFileSync(join(ledger,'02-submissions.md'),`| submitted_at |\n| garden.org | old.org | x | x | x | x | x | 待审核 | 2025-02-01 | ${day} | xx |`);
  assert.equal((await collectDailyFacts(options)).coverage,'partial');
});

test('按已发布的结构化功能而非计划或任意文字归纳；缺信息也只报一次',async t=>{
  const options=makeLocal(t);
  const path=join(options.seoRoot,'reports/sites/leaf.org',day+'-work','delivery.json');
  const release={domain:'leaf.org',url:'https://leaf.org/',publishedAt:day+'T12:00:00Z',liveVersion:3,publishedVersion:3,domainReady:true,status:'published',
    publishedFeatures:['search','filters','secret@example.org'],features:[{code:'cards',status:'proposed'}]};
  writeFileSync(path,JSON.stringify(release));
  const report=join(options.seoRoot,'reports/sites/garden.org',day+'-work','RELEASE.md');
  writeFileSync(report,`# 计划新增插画和模板 发布记录（${day}）\n- 主站 (garden.org)：v3 → v4（零未发布草稿，check 通过）。\n- 计划：编辑器新增插画，未确认导出。`);
  const {facts}=await collectDailyFacts(options);
  const changes=facts.filter(v=>v.kind==='release' && ['garden.org','leaf.org'].includes(v.site));
  const detailed=changes.find(v=>v.site==='leaf.org');
  const plain={...detailed,action:'published'};
  const digest=buildDigest({day,facts:[plain,...changes],coverage:'partial'});
  assert.match(digest.text,/leaf\.org[^。；]*搜索[^。；]*筛选/);
  assert.doesNotMatch(digest.text,/插画|模板|导出|卡片|@|secret/);
  assert.equal(digest.refs.length,2);
  for(const rows of [[],[plain],changes]) for(const coverage of ['complete','partial']) {
    const {text}=buildDigest({day,facts:rows,coverage});
    assert.ok([3,4,5].includes(text.split('。').length-1));
    assert.ok((text.match(/暂未核实/g)??[]).length<=1);
  }
});

test('只有显式独立的托管 Bearer 能力可用；预设与旧权限均不获得日报', () => {
  const policy={agentKey:actor,transport:'bearer',capabilities:['daily.read']};
  const principal={permission:'custom',id:'fake',policy};
  assert.equal(canUseDailyTools(principal),true);
  for (const p of [{...principal,permission:'write'},{...principal,policy:{...policy,agentKey:''}},{...principal,policy:{...policy,transport:'url'}},{...principal,policy:{...policy,capabilities:['sites.read']}}]) assert.equal(canUseDailyTools(p),false);
  for (const caps of [...POLICY_PRESETS.map(p=>p.capabilities), projectLegacyPermission('write','antigravity',{allowOpsWrite:true})]) assert.ok(!caps.some(v=>v.startsWith('daily.')));
  assert.deepEqual(TOOL_CAPABILITY_RULES.record_daily_facts,['daily.write']);
  assert.deepEqual(TOOL_CAPABILITY_RULES.read_daily_digest,['daily.read']);
});

function mockCall(fn) {
  return async (url,init) => {
    assert.equal(String(url),env.JOT_DAILY_MCP_URL);
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,`Bearer ${env.JOT_DAILY_TOKEN}`);
    assert.ok(Buffer.byteLength(init.body)<=16384);
    const {id,params} = JSON.parse(init.body);
    const data=fn(params.name,params.arguments);
    return Response.json({jsonrpc:'2.0',id,result:{structuredContent:data}});
  };
}
test('客户端按 16KiB 分批、收齐才成功；不接受重定向、错日与错误回执',async t=>{
  const snapshot=await collectDailyFacts(makeLocal(t));
  let batches=0;
  const fetchImpl=mockCall((name,input)=>{
    assert.equal(name,'record_daily_facts');
    batches++;
    return {status:'ready',received:batches,complete:batches===input.total};
  });
  await syncDailyFacts({snapshot,env,fetchImpl});
  assert.ok(batches>1);
  await assert.rejects(syncDailyFacts({snapshot,env,fetchImpl:mockCall(()=>({status:'ready',complete:false}))}));
  for(const url of ['http://local.org/mcp','https://user@local.org/mcp','https://local.org/mcp?secret=yes','https://local.org/not-mcp']) {
    await assert.rejects(fetchDailyDigest({day,env:{...env,JOT_DAILY_MCP_URL:url},fetchImpl:()=>assert.fail()}));
  }
  const reply=(data)=>fetchDailyDigest({day,env,fetchImpl:mockCall(()=>data)});
  assert.deepEqual(await reply({day,text:'已核实。'}),{day,text:'已核实。'});
  assert.equal(await reply({day:'2025-02-02',text:'旧稿'}),null);
  assert.equal(await reply({status:'not_ready'}),null);
  await assert.rejects(reply({status:'error'}));
});

test('同一主体 A→B→A 回退生效，较早上传迟到的尾片不能覆盖它',{skip:process.platform==='win32'},async t=>{
  const server={JOT_DATA:temp(t),DOT_OPS_SITES_JSON:JSON.stringify(sites),JOT_DAILY_PROJECTS:'work'};
  const opt={env:server,actor,now:new Date(+now-30000)};
  const base=await collectDailyFacts(makeLocal(t));
  const A={...base,facts:base.facts.filter(v=>v.kind==='git')};
  const B={...base,facts:base.facts.filter(v=>v.kind==='release')};
  const packets=async snapshot=>{
    const parts=[];
    await syncDailyFacts({snapshot,env,fetchImpl:mockCall((_,v)=>{parts.push(v);return {status:'ready',received:parts.length,complete:parts.length===v.total};})});
    return parts;
  };
  const late=await packets(base);
  recordDailyFacts(late[0],opt);
  for(const s of [A,B,A]) for(const part of await packets(s)) assert.equal(recordDailyFacts(part,opt).complete,true);
  for(const part of late.slice(1)) recordDailyFacts(part,opt);
  runDigestTick({env:server,now});
  const {text}=readDailyDigest({env:server,now});
  assert.doesNotMatch(text,/garden\.org|fruit\.org|58 条/);
  assert.match(text,/work/);
});

test('私有归档：不依赖流量开关、不被最近 100 条截断；权限、草稿、乱序分批与冻结', {skip:process.platform==='win32'}, async t=>{
  const snapshot=await collectDailyFacts(makeLocal(t));
  const server = {JOT_DATA:temp(t),DOT_OPS_SITES_JSON:JSON.stringify(sites),JOT_DAILY_PROJECTS:'work',JOT_OPS_SCHEDULE:'0'};
  const opt={env:server,actor,now:new Date(+now-600000)};
  const parts=[];
  await syncDailyFacts({snapshot,env,fetchImpl:mockCall((_,args)=>{
    parts.push(args); return {status:'ready',received:parts.length,complete:parts.length===args.total};
  })});
  const input=parts[0];
  assert.throws(()=>recordDailyFacts({...input,facts:[{...input.facts[0],site:'outside.org'}]},opt));
  assert.throws(()=>recordDailyFacts({...input,facts:[{...input.facts[0],note:'inject'}]},opt));
  assert.throws(()=>recordDailyFacts({...input,facts:[{...input.facts[0],subject:'email@example.org'}]},opt));
  assert.equal(recordDailyFacts(parts.at(-1),opt).complete,false);
  assert.equal(recordDailyFacts(parts.at(-1),opt).complete,false);
  assert.equal(runDigestTick({env:{},now}).status,'not_configured');
  assert.equal(runDigestTick({...opt,now:new Date(+now-600001)}).status,'early');
  assert.deepEqual(runDigestTick(opt),{day,status:'draft',coverage:'partial'});
  for(const part of parts.slice(0,-1)) assert.equal(recordDailyFacts(part,{...opt,actor:'agent_000000000456'}).complete,false);
  assert.equal(runDigestTick(opt).coverage,'partial');
  assert.equal(readDailyDigest({env:server,now}),null);
  const row=receipts()[0];
  delete row.createdAt;
  assert.equal(recordOpsEntry(row,{env:server}).status,'ready');
  const db=new DatabaseSync(join(server.JOT_DATA,'ops-ledger.sqlite'));
  db.prepare('UPDATE entries SET created_at=?').run(`${day}T01:00:00.000Z`);
  const stmt=db.prepare('INSERT INTO entries(engine_id,site_id,kind,item_key,payload,created_at) VALUES(?,?,?,?,?,?)');
  for(let i=0;i<105;i++) stmt.run('eng_fixture','s_0','data','routine'+i,JSON.stringify({kind:'data',key:'routine'+i,summary:'复检',title:'旧日报',result:'done'}),`${day}T02:00:00.000Z`);
  db.close();
  for (const part of parts.slice(0,-1)) recordDailyFacts(part,opt);
  assert.deepEqual(runDigestTick({env:server,now}),{status:'final',day,coverage:'partial'});
  const final=readDailyDigest({env:server,now});
  assert.deepEqual(Object.keys(final).sort(),['day','text']);
  assert.match(final.text,/59.*14/);
  assert.equal(readDailyDigest(opt),null);
  assert.equal(readDailyDigest({now,env:{...server,DOT_OPS_SITES_JSON:JSON.stringify(sites.slice(1))}}),null);
  assert.equal(readDailyDigest({env:server,now:new Date(+now+86400000)}),null);
  assert.throws(()=>recordDailyFacts(input,opt));
  runDigestTick({env:server,now});
  assert.deepEqual(readDailyDigest({env:server,now}),final);
  chmodSync(join(server.JOT_DATA,'ops-ledger.sqlite'),0o644);
  assert.equal(readDailyDigest({env:server,now}),null);
});

test('发布与视频仅认核验事件槽，拒绝演练草稿、示例和互相矛盾的口径',async t=>{
  const cfg=makeLocal(t);
  const path=join(cfg.seoRoot,'reports/sites/garden.org',day+'-work','RELEASE.md');
  const raw=readFileSync(path,'utf8');
  for(const prefix of ['演练草稿：','示例：','并非正式发布：','计划：','演示：']) {
    writeFileSync(path,raw.replace('主站',prefix+'主站'));
    const out=await collectDailyFacts(cfg);
    assert.equal(out.coverage,'partial');
    assert.equal(digestCounts(out.facts).releases,2,prefix);
  }
  const [,receipt]=receipts();
  for(const prefix of ['草稿示例：','不要把这个当真：','测试演练：','未交付：','转述：']) {
    const got=opsFacts({day,sites,entries:[{...receipt,summary:prefix+receipt.summary}]});
    assert.deepEqual(got.facts,[],prefix);assert.equal(got.coverage,'partial');
  }
  for(const tail of ['，草稿示例',' 去重正常，实际未成功发布',' 备注：暂未确认']) {
    assert.deepEqual(opsFacts({day,sites,entries:[{...receipt,summary:receipt.summary+tail}]}).facts,[]);
  }
});

test('补录的已核实版本按来源上线时刻，不采用登记时刻或摘要中的伪日期',()=>{
  const row={...receipts()[0],kind:'release',key:'release-v2',releaseVersion:2,summary:`${day} 08:10 已上线`,createdAt:'2025-02-04T06:00:00.000Z'};
  const extract=(when,item)=>opsFacts({day:when,sites,entries:[item]});
  for(const date of [undefined,day,'not-a-date','2025-02-05T05:00:00.000Z']) {
    assert.equal(extract(day,{...row,releaseCreatedAt:date}).facts.length,0);
  }
  assert.deepEqual(extract('2025-02-04',{...row,summary:'上线成功'}).facts,[]);
  const verified={...row,summary:'版本已确认',releaseCreatedAt:'2025-02-03T15:59:59.999Z'};
  assert.equal(extract(day,verified).facts.length,1);
  assert.deepEqual(extract('2025-02-04',verified).facts,[]);
});

test('多作品按平台分别陈述，展示前四个项目并明确其余数量',async()=>{
  const {fact,fingerprint:h}=await import('../src/daily-facts.mjs');
  const works=['youtube','pinterest'].map((p,i)=>fact(day,'video','garden.org',h(`q${i}`),p,h(p)));
  const commits=Array.from({length:6},(_,i)=>fact(day,'git',`repo${i}`,h(`sha${i}`),'committed',h(`commit${i}`)));
  const {text}=buildDigest({day,facts:[...works,...commits],coverage:'complete'});
  assert.match(text,/YouTube 1 条.*Pinterest 1 条/);
  assert.doesNotMatch(text,/2 条视频已在 YouTube、Pinterest/);
  assert.match(text,/另有 2 个项目/);
});

test('跨日、迟到和重启：仅正式归档原子消耗版本、首次公开及可播键，不预占提交或处理中', {skip:process.platform==='win32'},async t=>{
  const {fact,fingerprint:h,batchHash,scopeHash}=await import('../src/daily-facts.mjs');
  const server={JOT_DATA:temp(t),DOT_OPS_SITES_JSON:JSON.stringify(sites),JOT_DAILY_PROJECTS:'work'};
  const scope=scopeHash(domains,['work']);
  for(let i=0;i<3;i++) {
    const at=new Date(+now+i*86400000), date=yesterday(at);
    const opts={now:new Date(+at-60000),env:server,actor};
    const facts=[];
    const add=(k,s,a,ref=`${i}:${k}:${s}`)=>facts.push(fact(date,k,domains[0],k==='release'?s:h(s),a,h(ref)));
    add('release','v2','templates');add('live','one','verified');add('video','one',i?'pinterest':'youtube','a'+i);
    if(!i){add('submitted','two','queued');add('video','two','pinterest_processing','later');}
    else {add('live','two','verified');add('video','two','pinterest','later');add('release','v3','editor');add('video','alias','youtube','a0');}
    const pack={day:date,scope,coverage:'partial',facts};
    const post={...pack,batch:batchHash(pack),index:0,total:1};
    for(let n=0;n<2;n++) { recordDailyFacts(post,opts);assert.equal(runDigestTick(opts).status,'draft'); }
    const db=new DatabaseSync(join(server.JOT_DATA,'ops-ledger.sqlite'));
    try {
      if(i===0) {
        assert.equal(db.prepare('SELECT count(*) AS n FROM daily_firsts').get().n,0);
        db.exec("CREATE TRIGGER reject_fix BEFORE UPDATE ON daily_digest BEGIN SELECT RAISE(ABORT,'synthetic'); END");
        assert.throws(()=>runDigestTick({...opts,now:at}));
        assert.equal(db.prepare('SELECT count(*) AS n FROM daily_firsts').get().n,0);
        db.exec('DROP TRIGGER reject_fix');
      }
    } finally { db.close(); }
    const finish={...opts,now:at};
    runDigestTick(finish); const sealed=readDailyDigest(finish);runDigestTick(finish);
    assert.deepEqual(readDailyDigest(finish),sealed);
    assert.throws(()=>recordDailyFacts(post,opts));
    if(i<2) {assert.match(sealed.text,/直链 1 条/);assert.match(sealed.text,/1 条视频/);}
    if(i===0) assert.match(sealed.text,/新模板页/);
    if(i===1) {assert.match(sealed.text,/编辑器/);assert.doesNotMatch(sealed.text,/新模板页/);}
    if(i===2) assert.doesNotMatch(sealed.text,/编辑器|新模板页|可播放|直链/);
  }
});

test('真实格式的时间前缀、作品名、板名与去重注记不改变核验槽位',()=>{
  const [,yt,pin]=receipts();
  const check=(base,summary)=>opsFacts({day,sites,entries:[{...base,summary,createdAt:day+'T03:00:00Z'}]});
  assert.equal(digestCounts(check(yt,`${day} 08:35视频发布 queue77 A video title in 2027 YouTube已公开 Shorts可播放 评论已贴 去重Studio无同名公开草稿处理中`).facts).videos,1);
  assert.equal(digestCounts(check(pin,`${day} 08:35视频发布 queue77 Pinterest Sample Board板已公开 带UTM外链可点击 视频处理中 去重无同名`).facts).processing,1);
  assert.equal(check(yt,`视频发布 queue77 示例：YouTube已公开 Shorts可播放`).facts.length,0);
});


test('视频发布整条回执要确证：转述、模拟、疑问及冲突不能躲在标题、板名或附注中',()=>{
  const [,yt,pin]=receipts();
  const check=(summary,row=yt)=>opsFacts({day,sites,entries:[{...row,summary}]});
  for(const s of [
    '视频发布 queue77 模拟回执：YouTube已公开 Shorts可播放',
    '视频发布 queue77 同伴转述 YouTube已公开 Shorts可播放',
    '视频发布 queue77 测试数据 YouTube已公开 Shorts可播放',
    '视频发布 queue77 Example only: YouTube已公开 Shorts可播放',
    '视频发布 queue77 假如完成：YouTube已公开 Shorts可播放',
    '转述：'+yt.summary,yt.summary+'，仅为示例',yt.summary+' 评论已贴，备注：模拟结果',
    yt.summary+' 去重Studio无同名公开草稿处理中 备注：仅供演示',
    yt.summary+' 简介已填，实际未确认',yt.summary+' 去重无同名，仍需核实播放',
    yt.summary+' 去重无同名，视频已下架',yt.summary+' 去重检查：仍在处理中',
    yt.summary+' 评论已贴，Shorts尚不可播放',yt.summary+' 简介已填，但视频未通过审核',
    yt.summary+'？',yt.summary+' 去重无同名，实为测试回执',
    '视频发布 queue77 YouTube已公开 视频处理中，视频可播放',
  ]) {
    const out=check(s);
    assert.equal(digestCounts(out.facts).videos,0,s);
    assert.deepEqual(out.facts,[],s);assert.equal(out.coverage,'partial',s);
  }
  for(const s of ['视频发布 queue77 Pinterest 模拟回执板已公开 视频处理中',pin.summary+' 去重Created无同名Pin 仅为示例',pin.summary+'，实际未确认']) {
    const out=check(s,pin);
    assert.deepEqual(out.facts,[],s);assert.equal(out.coverage,'partial',s);
  }
});

test('合法视频可保留双语标题、板名、评论置顶和简介限制，以及无同名草稿去重说明',()=>{
  const [,yt,pin]=receipts();
  const check=(row,s)=>opsFacts({day,sites,entries:[{...row,summary:`${day} 08:35视频发布 queue77 ${s}`,createdAt:day+'T03:00:00Z'}]});
  for(const title of ['如何计算每月收益？','How many views for $100/mo in 2027?','中文指南 | Creator Tools 101']) {
    const result=check(yt,`${title} YouTube已公开 Shorts可播放 评论已贴未置顶(置顶需一次性验证未做) 去重Studio无同名公开草稿处理中 简介外链不可点击文本保留 非Wiki 100%Free No signup estimate not a promise`);
    assert.equal(digestCounts(result.facts).videos,1,title);assert.equal(result.coverage,'complete');
  }
  for(const board of ['Free Online Tools','实用工具精选','设计 & 创作']) {
    const result=check(pin,`创作教程 Pinterest ${board}板已公开 带UTM外链可点击 视频处理中 去重Created无同名Pin 非Wiki 100%Free No signup estimate not a promise`);
    assert.equal(digestCounts(result.facts).processing,1,board);assert.equal(result.coverage,'complete');
  }
});

test('版本事件整行须确证：示例、转述、冲突或未核实不构成上线',async t=>{
  const cfg=makeLocal(t);
  const file=join(cfg.seoRoot,'reports/sites/garden.org',day+'-work','RELEASE.md');
  const base='主站 (garden.org)：v3 → v4（零未发布草稿，check 通过）';
  const header=`# 发布记录（${day}）`;
  async function check(line,heading=header) {
    writeFileSync(file,`${heading}\n- ${line}`);
    const out=await collectDailyFacts(cfg);
    const counts=digestCounts(out.facts.filter(f=>f.site==='garden.org'));
    assert.equal(counts.releases,0,line);assert.equal(out.coverage,'partial',line);
  }
  for(const line of [base.replace('）','，仅为示例）'),'转述：'+base,base.replace('零未发布','模拟回执，零未发布'),
    base.replace('check','测试数据：check'),base+'。附注：环境演练',base+'，结果尚待确认',base+'，仅是发布模板',
    base+'。实际发布状态未知',base+'（未能核实上线）',base+'。备注：示范而已',base+'。未正式发布',
    base+'。dry run only',base+'，真实状态以复核为准',base+'，未实际发出',base.replace('check','check 2/3'),
    base+'？',base+'。非正式发布',base+'，仅预发布环境通过']) await check(line);
  for(const heading of [`# 测试数据 发布记录（${day}）`,header+'（仅为模拟）',header+'\n> 以下为演练示例：']) await check(base,heading);
  writeFileSync(file,`# Garden Winter Mail 发布记录（${day}）\n- 主站 (garden.org, s_sample)：v35 → v36（修订 48，零未发布草稿，gefeisites:check 15/15 通过，0 错误 / 0 警告）。`);
  assert.equal((await collectDailyFacts(cfg)).facts.find(f=>f.site==='garden.org'&&f.kind==='release').subject,'v36');
});

test('首发与带时刻上线不采信模拟或未确认；独立的收录与推送说明不否定发布',async t=>{
  const cfg=makeLocal(t);
  for(const [domain,name,marker] of [['fruit.org','acceptance.md','含新增模板页。'],['tea.org','launch.md','release abc123。']]) {
    const file=join(cfg.seoRoot,'reports/sites',domain,day+'-work',name);
    const raw=readFileSync(file,'utf8');
    for(const suffix of ['附注：这是模拟回执。','以上为测试示例。','发布结果待确认。','尚未核实上线。','发布未成功。']) {
      writeFileSync(file,raw.replace(marker,marker+suffix));
      const out=await collectDailyFacts(cfg);
      assert.equal(out.facts.some(f=>f.kind==='release'&&f.site===domain),false,suffix);assert.equal(out.coverage,'partial');
    }
    writeFileSync(file,raw.replace(marker,marker+'Bing 浏览器推送待确认；不代表 Google 收录。预览环境记录为发布前基线。未开启新服务或发布社媒。'));
    assert.ok((await collectDailyFacts(cfg)).facts.some(f=>f.kind==='release'&&f.site===domain));
  }
});

test('结构化版本和回执时间不能替明示模拟的记录背书',async t=>{
  const item={...receipts()[0],kind:'release',key:'release-v2',releaseVersion:2,summary:'模拟回执：已上线',releaseCreatedAt:day+'T01:00:00Z',createdAt:day+'T08:00:00Z'};
  const out=opsFacts({day,sites,entries:[item]});
  assert.deepEqual(out.facts,[]);assert.equal(out.coverage,'partial');
  const cfg=makeLocal(t);
  const file=join(cfg.seoRoot,'reports/sites/leaf.org',day+'-work','release.json');
  const release={domain:'leaf.org',url:'https://leaf.org/',publishedAt:day+'T09:00:00Z',publishedVersion:2,liveVersion:2,status:'published',domainReady:true};
  for(const flag of [{dryRun:true},{mode:'simulation'},{note:'测试回执，并未发布'}]) {
    writeFileSync(file,JSON.stringify({...release,...flag}));
    const result=await collectDailyFacts(cfg);
    assert.deepEqual(result.facts.filter(f=>f.kind==='release'&&f.site==='leaf.org'),[]);
    assert.equal(result.coverage,'partial');
  }
});

test('结构化环境和模式必须指向生产，预览、沙盒及未知环境都降级',async t=>{
  const cfg=makeLocal(t);
  const file=join(cfg.seoRoot,'reports/sites/leaf.org',day+'-work','release.json');
  const release={domain:'leaf.org',url:'https://leaf.org/',publishedAt:day+'T09:00:00Z',publishedVersion:2,liveVersion:2,status:'published',domainReady:true};
  const ops={...receipts()[0],kind:'release',key:'release-v2',releaseVersion:2,summary:'线上版本已确认',releaseCreatedAt:day+'T01:00:00Z',createdAt:day+'T08:00:00Z'};
  for(const mode of [{mode:'preview'},{mode:'dry_run'},{environment:'staging'},{environment:'SANDBOX'},{environment:'unknown'},
    {mode:'production',environment:'dev'},{isPreview:true},{is_test:true},{environment:'prod',mode:'live'}]) {
    const production=mode.environment==='prod' && mode.mode==='live';
    writeFileSync(file,JSON.stringify({...release,...mode}));
    const local=await collectDailyFacts(cfg);
    const ledger=opsFacts({day,sites,entries:[{...ops,...mode}]});
    for(const [source,site] of [[local,'leaf.org'],[ledger,'garden.org']]) {
      assert.equal(source.facts.some(f=>f.kind==='release' && f.site===site),production,JSON.stringify(mode));
      if(!production) assert.equal(source.coverage,'partial');
    }
  }
});

test('明确为样例或非生产的运营提交和视频不计成果，正常入队仍可计入',()=>{
  const [submission,video]=receipts();
  const check=e=>opsFacts({day,sites,entries:[e]});
  for(const row of [submission,video]) {
    for(const extra of [{title:`演练：${row.title}`},{summary:row.summary+' 备注：仅为示例'},{environment:'staging'},{mode:'dry_run'}]) {
      const out=check({...row,...extra});
      assert.equal(out.facts.length,0,JSON.stringify(extra));assert.equal(out.coverage,'partial');
    }
    assert.equal(check({...row,environment:'production',dryRun:false}).facts.length,1);
  }
});

test('主站所属章节与紧邻说明不可否定上线，不能把下一条独立事件混入本次判断',async t=>{
  const cfg=makeLocal(t);
  const file=join(cfg.seoRoot,'reports/sites/garden.org',day+'-work','RELEASE.md');
  const primary='- 主站 (garden.org)：v3 → v4（零未发布草稿，check 通过）';
  const check=async(before,after,expected)=>{
    writeFileSync(file,`# 发布记录（${day}）\n${before}\n${primary}\n${after}`);
    const out=await collectDailyFacts(cfg);
    assert.equal(out.facts.filter(f=>f.site==='garden.org'&&f.kind==='release').length,expected,`${before}/${after}`);
    if(!expected) assert.equal(out.coverage,'partial');
  };
  for(const scope of ['## 草稿（尚未发布）','## 尚未正式上线','## 仅预览，未确认','## 草稿\n### 主站上线记录','以下内容尚未发布。','仅为示例，未实际发布。']) await check(scope,'',0);
  for(const note of ['仅为示例，未实际发布。','未实际发布。','未正式上线。','此处只是示例，尚未发布。','这份记录为模拟回执。','- 本次发布待核实。','> 只是演练，请勿入账。','仍需确认发布结果。']) await check('',note,0);
  await check('## 草稿（未上线）\n## 正式上线','## 下一轮演练',1);
  await check('- 测试站 (other.org)：v1 → v2（尚未发布）','- 另一站 (other.org)：v2 → v3（未上线）',1);
  await check('## 主站','- 计划：插画尚未确认导出；待提交收录。',1);
  await check('## 正式发布','- 下一站：[另一站](https://other.org/) 尚未上线。',1);
});

test('首发前历史基线不否定正式首页，同行示例或当前未发布仍须排除',async t=>{
  const cfg=makeLocal(t);
  const file=join(cfg.seoRoot,'reports/sites/tea.org',day+'-work','launch.md');
  const original=readFileSync(file,'utf8');
  const check=async(note,expected)=>{
    writeFileSync(file,original.replace('\n- 引擎复检',`\n- ${note}\n- 引擎复检`));
    const out=await collectDailyFacts(cfg);
    assert.equal(out.facts.filter(f=>f.site==='tea.org'&&f.kind==='release').length,expected,note);
    if(!expected) assert.equal(out.coverage,'partial');
  };
  const baseline='首次发布，无更早线上版本。首发前状态为未上线';
  await check(`${baseline}；后续如需恢复，以 v1 和备份为基准，生产变更另行确认。`,1);
  await check('首次发布前的状态：未上线。',1);
  for(const note of [`${baseline}，仅为示例。`,`${baseline}，实际未发布。`,`实际未发布；${baseline}。`,'首发后状态为未上线。']) await check(note,0);
});

test('运营事件标题与实际可播、处理状态必须一致；问句标题、去重附注不是播放状态',()=>{
  const [,yt,pin]=receipts();
  const check=(row,title)=>opsFacts({day,sites,entries:[{...row,title}]});
  for(const title of ['[视频发布] YouTube 未公开，视频处理中','[视频发布] YouTube 视频处理中','YouTube 不可播放','YouTube 仅草稿','YouTube 可播放状态尚未确认','YouTube 发布失败','YouTube 已下架']) {
    const out=check(yt,title);assert.deepEqual(out.facts,[],title);assert.equal(out.coverage,'partial');
  }
  assert.deepEqual(check(pin,'Pinterest 视频已可播放').facts,[]);
  for(const title of ['[视频发布] YouTube 收益怎么计算？','YouTube 已公开 Shorts可播放','YouTube 去重Studio无同名公开草稿处理中']) assert.equal(check(yt,title).facts.length,1,title);
  assert.equal(check(pin,'Pinterest 已公开 视频处理中').facts.length,1);
});

test('常见 demo 或 staging 布尔标记不得被正式版本回执覆盖',async t=>{
  const cfg=makeLocal(t);
  const file=join(cfg.seoRoot,'reports/sites/leaf.org',day+'-work','release.json');
  const release={domain:'leaf.org',url:'https://leaf.org/',publishedAt:day+'T09:00:00Z',publishedVersion:2,liveVersion:2,status:'published',domainReady:true};
  for(const flag of ['demo','staging','isDemo','is_staging','isSandbox','isMock']) {
    const ops={...receipts()[0],kind:'release',key:'release-v2',releaseVersion:2,summary:'线上版本已确认',releaseCreatedAt:day+'T01:00:00Z',createdAt:day+'T08:00:00Z',[flag]:true};
    const ledger=opsFacts({day,sites,entries:[ops]});
    assert.deepEqual(ledger.facts,[],flag);assert.equal(ledger.coverage,'partial');
    writeFileSync(file,JSON.stringify({...release,[flag]:true}));
    const out=await collectDailyFacts(cfg);
    assert.deepEqual(out.facts.filter(f=>f.kind==='release'&&f.site==='leaf.org'),[],flag);
    assert.equal(out.coverage,'partial');
  }
});
