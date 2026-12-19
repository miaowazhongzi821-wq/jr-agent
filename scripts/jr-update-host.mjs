#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { get as httpGet } from 'node:http';
import { resolve, join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = 'miaowazhongzi821-wq/jr-agent';
const IMAGE = 'ghcr.io/' + REPO;
const SOURCE = 'https://api.github.com/repos/' + REPO + '/releases/latest';
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const versionPattern = /^v(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const match = (v,re) => typeof v === 'string' && re.test(v);
const schema = 1;
class UpdateError extends Error {}
const fail = code => { throw new UpdateError(code); };
const safe = e => e instanceof UpdateError ? e.message : 'host_update_failed';
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const sameKeys = (x, keys) => object(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x,k));

async function privateDir(path) {
  await fs.mkdir(path, { recursive:true, mode:0o700 });
  const st = await fs.lstat(path);
  if (!st.isDirectory() || (st.mode & 0o077)) fail('unsafe_host_state');
}
async function atomic(path, payload, mode) {
  const next = path + '.' + randomUUID();
  try {
    await fs.writeFile(next, JSON.stringify(payload) + '\n', { flag:'wx', mode });
    await fs.rename(next, path);
  } finally { await fs.unlink(next).catch(() => {}); }
}
async function safeRequest(path) {
  let file;
  try { file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if (e.code === 'ENOENT') return null; fail('invalid_update_request'); }
  try {
    let st = await file.stat();
    if (st.nlink === 2) { // Atomic publication briefly links the complete request twice.
      await new Promise(resolve => setTimeout(resolve,50));
      st = await file.stat();
    }
    if (!st.isFile() || st.size > 4096 || st.nlink !== 1) fail('invalid_update_request');
    const buf = Buffer.alloc(4097);
    const { bytesRead } = await file.read(buf,0,buf.length,0);
    if (bytesRead > 4096) fail('invalid_update_request');
    let input;
    try { input = JSON.parse(buf.subarray(0,bytesRead)); } catch { fail('invalid_update_request'); }
    if (!sameKeys(input, ['version','digest']) || !match(input.version,versionPattern) || !match(input.digest,digestPattern)) fail('invalid_update_request');
    return input;
  } finally { await file.close(); }
}
async function jsonAt(fetcher, url) {
  const r = await fetcher(url, {redirect:'error', signal:AbortSignal.timeout(8000),
    headers:{ accept:'application/json', 'User-Agent':'jr-agent-host-updater/1' }});
  if (!r.ok || r.redirected) fail('release_source_unavailable');
  const reader = r.body?.getReader();
  if (!reader) fail('release_source_unavailable');
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 262144) fail('release_metadata_invalid');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}
export async function discover(fetcher = globalThis.fetch) {
  const release = await jsonAt(fetcher, SOURCE);
  const version = release?.tag_name;
  if (!match(version,versionPattern) || release.prerelease !== false || release.draft !== false) fail('release_metadata_invalid');
  const tagBase = 'https://github.com/' + REPO + '/releases/';
  if (typeof release.body !== 'string' || release.body.length > 64000) fail('release_metadata_invalid');
  const blocks = [...release.body.matchAll(/(?:^|\n)```json[ \t]*\r?\n([\s\S]*?)\r?\n```(?=\r?\n|$)/g)];
  if (blocks.length !== 1) fail('release_metadata_invalid');
  let manifest;
  try { manifest = JSON.parse(blocks[0][1]); } catch { fail('release_metadata_invalid'); }
  if (!sameKeys(manifest,['version','image','digest','dataFormat','summary']) || manifest.version !== version ||
      manifest.image !== IMAGE || !match(manifest.digest,digestPattern) || manifest.dataFormat !== schema) {
    fail('release_incompatible_or_invalid');
  }
  const summary = typeof manifest.summary === 'string'
    ? manifest.summary.replace(/[\x00-\x1f\x7f<>]/g,' ').trim().slice(0,240) : '';
  return {version,digest:manifest.digest,url:tagBase+'tag/'+version,summary};
}
function runDocker(args, timeout=120000) {
  return new Promise((resolve,reject) => {
    const proc = spawn('docker', args, { shell:false, stdio:['ignore','pipe','ignore'], signal:AbortSignal.timeout(timeout),
      killSignal:'SIGKILL' });
    const chunks = []; let bytes = 0;
    proc.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 1048576) { proc.kill('SIGKILL'); reject(Error()); }
      else chunks.push(chunk);
    });
    proc.once('error',reject);
    proc.once('close', code => code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(Error()));
  });
}
const serviceNames = ['ui','mcp'];
function config(env) {
  const exchange = env.JOT_UPDATE_EXCHANGE ?? '/run/jot-update';
  const stateDir = env.JOT_UPDATE_HOST_STATE ?? '/var/lib/jot-update';
  const project = env.JOT_UPDATE_COMPOSE_PROJECT;
  const relaySocket = env.JR_RELAY_SOCKET ? String(env.JR_RELAY_SOCKET) : '';
  const relayHost = env.JR_RELAY_HOST ? String(env.JR_RELAY_HOST).trim() : 'localhost';
  let files;
  try { files = JSON.parse(env.JOT_UPDATE_COMPOSE_FILES_JSON ?? 'null'); } catch {}
  if (![exchange,stateDir].every(x => typeof x==='string' && isAbsolute(x)) ||
      (resolve(exchange) === resolve(stateDir) || resolve(stateDir).startsWith(resolve(exchange) + '/')) ||
      !match(project,/^[a-z0-9][a-z0-9_-]{0,62}$/) || !Array.isArray(files) || !files.length || files.length>8 ||
      files.some(f => typeof f !== 'string' || !isAbsolute(f) || /[\r\n\0]/.test(f))) fail('invalid_host_configuration');
  if (relaySocket && (!isAbsolute(relaySocket) || /[\r\n\0]/.test(relaySocket))) fail('invalid_host_configuration');
  if (relaySocket && (!relayHost || relayHost.length > 253 || /[\s\r\n\0/]/.test(relayHost))) fail('invalid_host_configuration');
  return {exchange,stateDir,project,files,relaySocket:relaySocket||null,relayHost};
}
function checkSameFiles(paths, files, stateDir, persistentOverride) {
  if (typeof paths !== 'string') return false;
  const actual = paths.split(',');
  const suffix = actual.length === files.length + 1 ? actual.pop() : null;
  return actual.length === files.length && actual.every((p,i)=>p===files[i]) &&
    (!suffix || suffix === persistentOverride ||
      (suffix.startsWith(stateDir+'/backup-') && /\/(?:candidate|previous)\.compose\.json$/.test(suffix)));
}
function probeRelaySocket(socketPath, hostHeader) {
  return new Promise((resolveProbe, rejectProbe) => {
    const req = httpGet({
      socketPath,
      path: '/healthz',
      headers: { Host: hostHeader || 'localhost', Accept: 'application/json' },
      timeout: 5000,
    }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 4096) { req.destroy(); rejectProbe(new UpdateError('relay_health_failed')); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return rejectProbe(new UpdateError('relay_health_failed'));
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (parsed?.ok !== true) return rejectProbe(new UpdateError('relay_health_failed'));
          resolveProbe({ ok: true, status: 200 });
        } catch {
          rejectProbe(new UpdateError('relay_health_failed'));
        }
      });
      res.on('error', () => rejectProbe(new UpdateError('relay_health_failed')));
    });
    req.on('timeout', () => { req.destroy(); rejectProbe(new UpdateError('relay_health_failed')); });
    req.on('error', () => rejectProbe(new UpdateError('relay_health_failed')));
  });
}
async function verifyRelay(run, base, project, uiId, relaySocket, relayHost, probeRelay = probeRelaySocket) {
  const id = (await run([...base,'ps','--status','running','-q','ui-relay'],15000)).trim();
  if (!match(id,/^[0-9a-f]{12,64}$/)) fail('relay_missing');
  const inspect = JSON.parse(await run(['inspect',id],15000));
  if (!Array.isArray(inspect) || inspect.length !== 1) fail('relay_missing');
  const relay = inspect[0];
  if (relay?.Config?.Labels?.['com.docker.compose.project'] !== project ||
      relay.Config.Labels['com.docker.compose.service'] !== 'ui-relay' ||
      relay?.State?.Running !== true ||
      relay.State.Health?.Status !== 'healthy' ||
      relay.HostConfig?.NetworkMode !== 'container:' + uiId) {
    fail('relay_wrong_namespace');
  }
  try {
    const res = await probeRelay(relaySocket, relayHost);
    if (!res || res.ok !== true) fail('relay_health_failed');
  } catch {
    fail('relay_health_failed');
  }
  return { id: relay.Id, files: relay.Config.Labels['com.docker.compose.project.config_files'], health: relay.State.Health.Status };
}
function liveService(item, project, service) {
  const mounts = item?.Mounts?.filter(m => m.Destination === '/var/lib/jr-agent');
  if (item?.Config?.Labels?.['com.docker.compose.project'] !== project ||
      item.Config.Labels['com.docker.compose.service'] !== service || item?.State?.Running !== true ||
      !match(item.Id,/^[0-9a-f]{64}$/) || !match(item.Image,digestPattern) || mounts?.length !== 1 ||
      mounts[0].Type !== 'volume' || !match(mounts[0].Name,/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/)) {
    fail('unsafe_compose_layout');
  }
  return {id:item.Id,image:item.Image,volume:mounts[0].Name,health:item.State.Health?.Status,files:item.Config.Labels['com.docker.compose.project.config_files']};
}
async function identify(run, base, project) {
  const installed = {};
  for (const service of serviceNames) {
    const id = (await run([...base,'ps','--status','running','-q',service],15000)).trim();
    if (!id) continue;
    if (!match(id,/^[0-9a-f]{12,64}$/)) fail('unsafe_compose_layout');
    const inspect = JSON.parse(await run(['inspect',id],15000));
    if (!Array.isArray(inspect) || inspect.length!==1) fail('unsafe_compose_layout');
    installed[service] = liveService(inspect[0],project,service);
  }
  if (!installed.ui || Object.values(installed).some(x => x.volume !== installed.ui.volume)) fail('unsafe_compose_layout');
  return installed;
}

const labelVersion = 'org.opencontainers.image.version';
const labelFormat = 'io.jr-agent.data-format';
async function imageMeta(run, ref, digestExpected) {
  const response = JSON.parse(await run(['image','inspect',ref],15000));
  if (!Array.isArray(response) || response.length !== 1 || !match(response[0]?.Id,digestPattern)) fail('unsafe_image_metadata');
  const item = response[0];
  if (digestExpected && !item.RepoDigests?.includes(IMAGE + '@' + digestExpected)) fail('digest_verification_failed');
  return {id:item.Id,version:item.Config?.Labels?.[labelVersion],format:item.Config?.Labels?.[labelFormat]};
}
function overrides(serviceToImage) {
  return { services: Object.fromEntries(Object.entries(serviceToImage).map(([name,image]) => [name,{image}])) };
}
export async function inspectInstallation({ env=process.env, run=runDocker, fetcher=globalThis.fetch, probeRelay=probeRelaySocket } = {}) {
  const {exchange,stateDir,project,files,relaySocket,relayHost} = config(env);
  const persistentOverride = join(stateDir,'current-image.compose.json');
  const base = ['compose','--project-name',project,'--profile','mcp',...files.flatMap(f=>['--file',f])];
  let receiptState = null;
  let receiptMessage = null;
  let hasLock = false;
  let hasRequest = false;
  try {
    const r = JSON.parse(await fs.readFile(join(stateDir,'terminal-receipt.json'),'utf8'));
    receiptState = typeof r?.state === 'string' ? r.state : null;
    receiptMessage = typeof r?.message === 'string' ? r.message : null;
  } catch {}
  try { await fs.lstat(join(stateDir,'lock')); hasLock = true; } catch {}
  try { await fs.lstat(join(exchange,'requests','request.json')); hasRequest = true; } catch {}
  try {
    const installed = await identify(run,base,project);
    const services = Object.keys(installed);
    if (relaySocket && !installed.mcp) fail('mcp_not_running');
    if (Object.values(installed).some(x=>!checkSameFiles(x.files,files,stateDir,persistentOverride))) fail('unsafe_compose_config');
    let relayInfo = null;
    if (relaySocket) {
      relayInfo = await verifyRelay(run,base,project,installed.ui.id,relaySocket,relayHost,probeRelay);
      if (!checkSameFiles(relayInfo.files,files,stateDir,persistentOverride)) fail('unsafe_compose_config');
    }
    const oldMeta = await Promise.all(services.map(service=>imageMeta(run,installed[service].image)));
    if (oldMeta.some((img,i)=>img.id!==installed[services[i]].image)) fail('unsafe_image_metadata');
    if (oldMeta.some(img => img.format !== String(schema) &&
        !(env.JOT_UPDATE_ALLOW_UNLABELED_BASELINE === '1' && img.format == null && img.version == null))) {
      fail('installed_data_format_unverified');
    }
    if (new Set(oldMeta.map(x=>x.version ?? null)).size!==1) fail('mixed_installed_versions');
    const current = match(oldMeta[0].version,versionPattern) ? oldMeta[0].version : 'local';
    if (current==='local' && oldMeta[0].version!=null && oldMeta[0].version!=='local') fail('installed_version_unverified');
    const writersSet = new Set((await run(['ps','--filter','volume='+installed.ui.volume,'--no-trunc','--quiet'],15000)).split(/\s+/).filter(Boolean));
    const writersOk = writersSet.size === services.length && services.every(s=>writersSet.has(installed[s].id));
    let latest = null;
    let discoverError = null;
    try { latest = await discover(fetcher); } catch (e) { discoverError = safe(e); }
    const ord = v => v.slice(1).split('.').reduce((x,c)=>x*1000000n+BigInt(c),0n);
    const available = latest ? (current==='local' || ord(latest.version) > ord(current)) : false;
    return {
      ok: writersOk && !discoverError,
      relayMode: Boolean(relaySocket),
      relayOk: relaySocket ? Boolean(relayInfo) : null,
      current,
      latest,
      available,
      writersCount: writersSet.size,
      writersOk,
      hasLock,
      hasRequest,
      receiptState,
      receiptMessage,
      error: !writersOk ? 'other_volume_writers_running' : discoverError,
    };
  } catch (e) {
    return {
      ok: false,
      relayMode: Boolean(relaySocket),
      relayOk: relaySocket ? false : null,
      current: null,
      latest: null,
      available: false,
      writersCount: null,
      writersOk: false,
      hasLock,
      hasRequest,
      receiptState,
      receiptMessage,
      error: safe(e),
    };
  }
}
export async function hostUpdate({ env=process.env, run=runDocker, fetcher=globalThis.fetch, probeRelay=probeRelaySocket } = {}) {
  const {exchange,stateDir,project,files,relaySocket,relayHost} = config(env);
  await privateDir(stateDir);
  const statusDir = join(exchange,'status');
  const requestFile = join(exchange,'requests','request.json');
  const statusSt = await fs.lstat(statusDir);
  if (!statusSt.isDirectory() || (statusSt.mode & 0o022)) fail('unsafe_status_directory');
  const lock = join(stateDir,'lock');
  try { await fs.mkdir(lock,{mode:0o700}); }
  catch (e) { if (e.code === 'EEXIST') return {state:'updating',message:'host_updater_busy'}; throw e; }
  const statusFile = join(statusDir,'status.json');
  const receiptFile=join(stateDir,'terminal-receipt.json');
  const persistentOverride = join(stateDir,'current-image.compose.json');
  const base = ['compose','--project-name',project,'--profile','mcp',...files.flatMap(f=>['--file',f])];
  let current = null;
  let latest = null;
  const status = async (state,allowUpgrade=false,message) => {
    const result={state,current,latest,updatedAt:new Date().toISOString(),allowUpgrade,...(message ? {message} : {})};
    if (['success','failed','rolled_back'].includes(state)) await atomic(receiptFile,result,0o600);
    await atomic(statusFile,result,0o644);
    return result;
  };
  try {
    let receipt = null;
    try { receipt = JSON.parse(await fs.readFile(receiptFile,'utf8')); }
    catch(e) { if(e.code!=='ENOENT') throw e; }
    if (['failed','rolled_back'].includes(receipt?.state)) {
      const heartbeat = {...receipt,updatedAt:new Date().toISOString()};
      await atomic(statusFile,heartbeat,0o644);
      return heartbeat;
    }
    if (!receipt) await status('checking');
    const installed = await identify(run,base,project);
    const services = Object.keys(installed);
    if (relaySocket && !installed.mcp) fail('mcp_not_running');
    if (Object.values(installed).some(x=>!checkSameFiles(x.files,files,stateDir,persistentOverride))) fail('unsafe_compose_config');
    if (relaySocket) {
      const relayInfo = await verifyRelay(run,base,project,installed.ui.id,relaySocket,relayHost,probeRelay);
      if (!checkSameFiles(relayInfo.files,files,stateDir,persistentOverride)) fail('unsafe_compose_config');
    }
    const oldMeta = await Promise.all(services.map(service=>imageMeta(run,installed[service].image)));
    if (oldMeta.some((img,i)=>img.id!==installed[services[i]].image)) fail('unsafe_image_metadata');
    if (oldMeta.some(img => img.format !== String(schema) &&
        !(env.JOT_UPDATE_ALLOW_UNLABELED_BASELINE === '1' && img.format == null && img.version == null))) {
      fail('installed_data_format_unverified');
    }
    if (new Set(oldMeta.map(x=>x.version ?? null)).size!==1) fail('mixed_installed_versions');
    current = match(oldMeta[0].version,versionPattern) ? oldMeta[0].version : 'local';
    if (current==='local' && oldMeta[0].version!=null && oldMeta[0].version!=='local') fail('installed_version_unverified');
    try { latest = await discover(fetcher); }
    catch {
      // First install may precede the first stable Release; outage/no Release isn't
      // an upgrade attempt and must not latch the manual recovery switch.
      if (receipt?.state === 'success' && receipt.current === current) {
        const heartbeat = {...receipt,updatedAt:new Date().toISOString(),allowUpgrade:false};
        await atomic(statusFile,heartbeat,0o644);
        return heartbeat;
      }
      return status('idle',false,'release_source_unavailable');
    }
    const ord = v => v.slice(1).split('.').reduce((x,c)=>x*1000000n+BigInt(c),0n);
    const available = current==='local' || ord(latest.version) > ord(current);
    let request;
    try { request = await safeRequest(requestFile); }
    catch (e) { await fs.unlink(requestFile).catch(() => {}); throw e; }
    if (!request) {
      if (receipt?.state==='success' && !available && receipt.current===current) {
        const heartbeat = {...receipt,updatedAt:new Date().toISOString()};
        await atomic(statusFile,heartbeat,0o644);
        return heartbeat;
      }
      return status('idle',available);
    }
    await fs.unlink(requestFile);
    if (!available || request.version!==latest.version || request.digest!==latest.digest) fail('release_no_longer_available');
    const candidate = IMAGE+'@'+latest.digest;
    await status('updating');
    await run(['pull',candidate],240000);
    const target=await imageMeta(run,candidate,latest.digest);
    if (target.version!==latest.version || target.format!==String(schema)) fail('release_labels_mismatch');
    const backup = join(stateDir,'backup-' + new Date().toISOString().replace(/[^0-9]/g,'')+'-'+randomUUID());
    await privateDir(backup);
    const snapshotDir=join(backup,'data');
    await privateDir(snapshotDir);
    const oldOverride=join(backup,'previous.compose.json');
    const nextOverride=join(backup,'candidate.compose.json');
    await atomic(oldOverride,overrides(Object.fromEntries(services.map(s=>[s,installed[s].image]))),0o600);
    await atomic(nextOverride,overrides(Object.fromEntries(services.map(s=>[s,candidate]))),0o600);
    // Keep the exact deployment configuration and data. No down, rm, volume restore or prune.
    const launch = async override => {
      await run([...base,'--file',override,'up','-d','--no-build','--no-deps','--pull','never','--wait','--wait-timeout','120',...services],135000);
      if (relaySocket) {
        await run([...base,'--file',override,'up','-d','--no-build','--no-deps','--pull','never','--force-recreate','--wait','--wait-timeout','65','ui-relay'],80000);
        const active = await identify(run,base,project);
        await verifyRelay(run,base,project,active.ui.id,relaySocket,relayHost,probeRelay);
      }
    };
    const check = async expected=>{
      const rows=await identify(run,base,project);
      for(const service of services) if (rows[service]?.image!==expected[service] || rows[service].volume!==installed[service].volume || rows[service].health!=='healthy') fail('service_verification_failed');
      if (relaySocket) await verifyRelay(run,base,project,rows.ui.id,relaySocket,relayHost,probeRelay);
    };
    const writers = async () => new Set((await run(['ps','--filter','volume='+installed.ui.volume,'--no-trunc','--quiet'],15000)).split(/\s+/).filter(Boolean));
    const before = await writers();
    if (before.size !== services.length || services.some(s=>!before.has(installed[s].id))) fail('other_volume_writers_running');
    const previousVersion = current;
    try {
      const stopTargets = relaySocket ? ['ui-relay',...services] : services;
      await run([...base,'stop','--timeout','25',...stopTargets],45000);
      if ((await writers()).size) fail('other_volume_writers_running');
      await run(['cp',installed.ui.id+':/var/lib/jr-agent/.',snapshotDir],180000);
      await fs.writeFile(join(backup,'snapshot-complete'),new Date().toISOString()+'\n',{flag:'wx',mode:0o600});
      await launch(nextOverride);
      await check(Object.fromEntries(services.map(s=>[s,target.id])));
      await atomic(persistentOverride,overrides(Object.fromEntries(services.map(s=>[s,candidate]))),0o600);
      current=latest.version;
      return await status('success');
    } catch {
      try {
        await launch(oldOverride);
        await check(Object.fromEntries(services.map(s=>[s,installed[s].image])));
        await atomic(persistentOverride,overrides(Object.fromEntries(services.map(s=>[s,installed[s].image]))),0o600);
        current=previousVersion;
      } catch { fail('rollback_failed_manual_recovery_required'); }
      return await status('rolled_back',false,'previous_image_restored');
    }
  } catch(e) { return await status('failed',false,safe(e)); }
  finally { await fs.rmdir(lock).catch(() => {}); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--check-only') {
    inspectInstallation().then(result => {
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    }).catch(e => { console.error(safe(e)); process.exitCode = 1; });
  } else if (args.length === 0) {
    hostUpdate().then(result => {
      if (result.state==='failed' || result.state==='rolled_back') process.exitCode=1;
    }).catch(e => { console.error(safe(e)); process.exitCode=1; });
  } else {
    console.error('invalid_arguments');
    process.exitCode = 2;
  }
}
