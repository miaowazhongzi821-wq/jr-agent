import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const src = readFileSync(new URL('../public/settings.js', import.meta.url), 'utf8');
const fixture = { enabled:true, current:'v1.0.0', latest:{version:'v1.1.0',digest:'sha256:fixture',summary:'<plain text>'}, state:'idle', canUpgrade:true, runningVersion:'v1.0.0',statusReportedAt:'2026-12-17T16:01:02Z' };

test('system settings gate update requests and verify the requested version after restart', async () => {
  assert.match(src, /section === 'system'\) stMountSystemUpdate/);
  const node = () => ({
    children:[], listeners:{}, hidden:false, isConnected:true, setAttribute(){}, focus(){},
    showModal(){this.open=true;}, close(){this.open=false;},
    append(...items) { this.children.push(...items); },
    get firstChild() { return this.children[0]; },
    addEventListener(k, f) { this.listeners[k] = f; },
  });
  const card = node(), queue = [], writes = [], timers = [], session = new Map();

  const { stMountSystemUpdate } = runInNewContext(src.split('function stMountSystemUpdate')[1]
    .split('function stAiCard')[0].replace(/^/, 'function stMountSystemUpdate') + '\n({stMountSystemUpdate})', {
    document:{createElement:node},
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
  queue.push(fixture);
  stMountSystemUpdate(card);
  await new Promise(setImmediate);
  const [,versions, summary, status, actions] = card.children;
  const [,running,,host,,published,,pending,,checked]=versions.children;
  assert.equal(running.textContent,'v1.0.0');
  assert.equal(host.textContent,'v1.0.0');
  assert.equal(published.textContent,'v1.1.0');
  assert.equal(checked.textContent,'2026-12-17 16:01:02 UTC');
  const [refresh, upgrade] = actions.children;
  assert.equal(summary.textContent,'<plain text>');
  assert.equal(upgrade.hidden,false);
  await upgrade.listeners.click();
  assert.equal(writes.length,0);
  const prompt = card.children.at(-1), [cancel,confirm] = prompt.children.at(-1).children;
  assert.equal(prompt.open,true);
  cancel.listeners.click();
  assert.equal(prompt.open,false);
  await upgrade.listeners.click();
  queue.push({...fixture,latest:{...fixture.latest,digest:'sha256:different'}});
  await confirm.listeners.click();
  assert.match(status.textContent,/状态已变化/);
  assert.equal(writes.length,0);
  queue.push(fixture);
  await refresh.listeners.click();
  await upgrade.listeners.click();
  queue.push(fixture,{...fixture,state:'queued'});
  await Promise.all([confirm.listeners.click(),confirm.listeners.click()]);
  assert.equal(writes.length,1);
  assert.equal(writes[0],'{"version":"v1.1.0","digest":"sha256:fixture"}');
  assert.doesNotMatch(status.textContent,/已验证/);
  assert.equal(pending.textContent,'已排队，尚未确认开始');
  queue.push({...fixture,state:'updating',canUpgrade:false});
  await timers.shift()();
  assert.match(pending.textContent,/主机处理中/);
  assert.equal(running.textContent,'v1.0.0');
  queue.push(Error());
  await timers.shift()();
  assert.match(status.textContent,/重启/);
  queue.push({...fixture,state:'success',canUpgrade:false});
  await timers.shift()();
  assert.doesNotMatch(status.textContent,/已验证/);
  queue.push({...fixture,state:'success',current:'v1.1.0',canUpgrade:false});
  await timers.shift()();
  assert.match(status.textContent,/不能确认/);
  assert.equal(pending.textContent,'主机结果与运行版本不一致');
  queue.push({...fixture,state:'success',current:'v1.1.0',runningVersion:'v1.1.0',canUpgrade:false});
  await timers.shift()();
  assert.match(status.textContent,/已验证/);
  queue.push({...fixture,state:'queued',statusStale:true,canUpgrade:false});
  await refresh.listeners.click();
  assert.match(checked.textContent,/已过期/);
  assert.match(pending.textContent,/尚未确认开始/);
  queue.push({...fixture,enabled:false,state:'disabled'});
  await refresh.listeners.click();
  assert.equal(upgrade.hidden,true);
  assert.match(status.textContent,/一次性主机配置/);
});
