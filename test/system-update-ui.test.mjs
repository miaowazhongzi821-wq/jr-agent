import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/settings.js', import.meta.url), 'utf8');
const fixture = { enabled:true, current:'v1.0.0', latest:{version:'v1.1.0',digest:'sha256:fixture',summary:'<plain text>'}, state:'idle', canUpgrade:true };

function settingsHarness(session = new Map()) {
  const node = () => ({
    children:[], listeners:{}, hidden:false, isConnected:true, setAttribute(){},
    append(...items) { this.children.push(...items); },
    get firstChild() { return this.children[0]; },
    addEventListener(k, f) { this.listeners[k] = f; },
  });
  const card = node(), queue = [], writes = [], timers = [], confirmations = [];
  let allow = false;
  const { stMountSystemUpdate } = runInNewContext(src.split('function stMountSystemUpdate')[1]
    .split('function stAiCard')[0].replace(/^/, 'function stMountSystemUpdate') + '\n({stMountSystemUpdate})', {
    document:{createElement:node}, window:{confirm:message=>{ confirmations.push(message); return allow; }},
    sessionStorage:{getItem:k=>session.get(k),setItem:(k,v)=>session.set(k,v),removeItem:k=>session.delete(k)},
    clearTimeout(){}, setTimeout(fn){timers.push(fn);return timers.length;},
    api:async (endpoint, options) => {
      assert.equal(endpoint,'/api/system-update');
      if (options) writes.push(JSON.stringify(options.body));
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { queue,writes,timers,confirmations,session,allow:()=>{ allow=true; },mount:async()=> {
    stMountSystemUpdate(card);
    await new Promise(setImmediate);
    const [, , summary, status, actions] = card.children;
    const [refresh, upgrade] = actions.children;
    return {summary,status,refresh,upgrade};
  }};
}

test('system settings gate update requests and verify the requested version after restart', async () => {
  assert.match(src, /section === 'system'\) stMountSystemUpdate/);
  const {queue,writes,timers,mount,allow} = settingsHarness();
  queue.push(fixture);
  const {summary,status,refresh,upgrade}=await mount();
  assert.equal(summary.textContent,'<plain text>');
  assert.equal(upgrade.hidden,false);
  await upgrade.listeners.click();
  assert.equal(writes.length,0);
  allow();
  queue.push({...fixture,state:'queued'});
  await upgrade.listeners.click();
  assert.equal(writes[0],'{"version":"v1.1.0","digest":"sha256:fixture"}');
  assert.doesNotMatch(status.textContent,/已验证/);
  queue.push(Error());
  await timers.shift()();
  assert.match(status.textContent,/重启/);
  queue.push({...fixture,state:'success',canUpgrade:false});
  await timers.shift()();
  assert.doesNotMatch(status.textContent,/已验证/);
  queue.push({...fixture,state:'success',current:'v1.1.0',canUpgrade:false});
  await timers.shift()();
  assert.match(status.textContent,/已验证/);
  queue.push({...fixture,enabled:false,state:'disabled'});
  await refresh.listeners.click();
  assert.equal(upgrade.hidden,true);
  assert.match(status.textContent,/一次性主机配置/);
});
const staleStatus = {
  ...fixture,state:'rejected',latest:{version:'v1.2.0',digest:'sha256:replacement',summary:'new release'},
  message:'发布版本或镜像摘要已变化，原请求未执行。',
};
for (const initialTarget of [fixture.latest.version,JSON.stringify({version:fixture.latest.version,digest:fixture.latest.digest})]) {
  test('reloaded settings clears stale browser state and asks for a new exact confirmation',async ()=>{
    const session = new Map([['jr-update-target',initialTarget]]);
    const {queue,writes,timers,mount,allow,confirmations}=settingsHarness(session);
    queue.push(staleStatus);
    const {status,upgrade}=await mount();
    assert.equal(session.has('jr-update-target'),false);
    assert.equal(timers.length,0);
    assert.equal(upgrade.hidden,false);
    assert.equal(upgrade.disabled,false);
    assert.equal(upgrade.textContent,'重新确认更新');
    assert.match(status.textContent,/原请求未执行/);
    assert.deepEqual(writes,[]);
    await upgrade.listeners.click();
    assert.match(confirmations[0],/v1\.2\.0/);
    assert.deepEqual(writes,[]);
    allow();
    queue.push({...staleStatus,state:'queued'});
    await upgrade.listeners.click();
    const exact={version:'v1.2.0',digest:'sha256:replacement'};
    assert.deepEqual(writes.map(JSON.parse),[exact]);
    assert.deepEqual(JSON.parse(session.get('jr-update-target')),exact);
  });
}
test('a same-tag replacement cancels an old exact approval even if the sticky notice is missed',async ()=>{
  const exact = {version:fixture.latest.version,digest:fixture.latest.digest};
  const session = new Map([['jr-update-target',JSON.stringify(exact)]]);
  const {queue,mount,writes,confirmations}=settingsHarness(session);
  queue.push({...fixture,latest:{...fixture.latest,digest:'sha256:different'}});
  const {status,upgrade}=await mount();
  assert.equal(upgrade.textContent,'重新确认更新');
  assert.equal(session.has('jr-update-target'),false);
  assert.match(status.textContent,/发布已变化/);
  assert.deepEqual(writes,[]);
  await upgrade.listeners.click();
  assert.match(confirmations[0],/发布信息有变化/);
  assert.deepEqual(writes,[]);
});
test('a success for a different digest with the same version is not success for the old exact request',async ()=>{
  const exact = {version:fixture.latest.version,digest:fixture.latest.digest};
  const session = new Map([['jr-update-target',JSON.stringify(exact)]]);
  const {queue,mount}=settingsHarness(session);
  queue.push({...fixture,current:exact.version,latest:{...fixture.latest,digest:'sha256:different'},
    state:'success',canUpgrade:false});
  const {status,upgrade}=await mount();
  assert.equal(upgrade.hidden,true);
  assert.equal(session.has('jr-update-target'),false);
  assert.match(status.textContent,/无法确认/);
  assert.doesNotMatch(status.textContent,/已验证更新完成/);
});
test('rejection clears pending even when no release can be installed',async ()=>{
  const session = new Map([['jr-update-target',fixture.latest.version]]);
  const {queue,mount,timers}=settingsHarness(session);
  queue.push({...staleStatus,latest:null,canUpgrade:false,message:'尚未发布稳定版，或主机暂时无法连接 GitHub。'});
  const {status,upgrade}=await mount();
  assert.equal(session.has('jr-update-target'),false);
  assert.equal(timers.length,0);
  assert.equal(upgrade.hidden,true);
  assert.match(status.textContent,/无需等待/);
});
