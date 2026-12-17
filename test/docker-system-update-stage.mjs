#!/usr/bin/env node
// Real Docker acceptance, intentionally outside npm test. Reuses the CI-built
// base image but never touches the smoke project's containers or volume.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { hostUpdate } from '../scripts/jr-update-host.mjs';

const docker = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const baseImage = 'jr-agent-irmaa-pilot:local';
const project = 'jr-update-stage-' + randomUUID().replaceAll('-', '').slice(0, 14);
const repo = 'miaowazhongzi821-wq/jr-agent';
const releaseImage = 'ghcr.io/' + repo;
const api = 'https://api.github.com/repos/' + repo + '/releases/latest';
const seedPath = '/var/lib/jr-agent/update-acceptance-seed';
const seed = 'persistent-volume:' + randomUUID();
const versions = [
  { version:'v900001.0.0', digest:'sha256:'+'a'.repeat(64), localRef:project+':healthy', unhealthy:false },
  { version:'v900002.0.0', digest:'sha256:'+'b'.repeat(64), localRef:project+':unhealthy', unhealthy:true },
];
const run = async (args, timeout = 120_000) => {
  try { return (await docker('docker', args, {cwd:root,timeout,maxBuffer:2_000_000,killSignal:'SIGKILL'})).stdout; }
  catch (e) { throw Error('Docker stage command failed: ' + args.slice(0,2).join(' ') + '\n' + (e.stderr ?? '').slice(-3000), { cause:e }); }
};
const tmp = await fs.mkdtemp(join(tmpdir(), project + '-'));
const override = join(tmp, 'stage.compose.json');
const files = [join(root,'compose.yaml'),override];
const base = ['compose','--project-name',project,'--profile','mcp',...files.flatMap(f=>['--file',f])];
const exchange = join(tmp,'exchange');
const state = join(tmp,'private');
const requestFile = join(exchange,'requests','request.json');
const statusFile = join(exchange,'status','status.json');
const labels = 'org.opencontainers.image.version';
const env = { JOT_UPDATE_EXCHANGE:exchange, JOT_UPDATE_HOST_STATE:state,
  JOT_UPDATE_COMPOSE_PROJECT:project, JOT_UPDATE_COMPOSE_FILES_JSON:JSON.stringify(files) };
const inspect = async ref => JSON.parse(await run(['inspect',ref]))[0];
const imageInspect = async ref => JSON.parse(await run(['image','inspect',ref]))[0];
const ui = async () => inspect((await run([...base,'ps','--status','running','--quiet','ui'])).trim());
const volume = x=>x.Mounts.find(y=>y.Destination==='/var/lib/jr-agent' && y.Type==='volume')?.Name;
async function build(candidate) {
  const context = join(tmp, candidate.unhealthy?'unhealthy':'healthy');
  await fs.mkdir(context);
  await fs.writeFile(join(context,'Dockerfile'),[
    'FROM '+baseImage,
    'LABEL '+labels+'="'+candidate.version+'" io.jr-agent.data-format="1"',
    // Keep the process alive without answering the actual Compose HTTP healthcheck.
    ...(candidate.unhealthy ? ['USER root','COPY unavailable.mjs /opt/jr-agent/src/server.mjs','USER node'] : []),
    '',
  ].join('\n'));
  if(candidate.unhealthy) await fs.writeFile(join(context,'unavailable.mjs'),'setInterval(() => {}, 60000);\n');
  await run(['build','--network','none','--pull=false','--tag',candidate.localRef,context],120_000);
}

let realBadHealthObserved=false;
function simulatedRegistry(candidate) {
  const immutable = releaseImage+'@'+candidate.digest;
  const fetcher = async (url, init) => {
    assert.equal(url,api);
    assert.equal(init.redirect,'error');
    return Response.json({ tag_name:candidate.version,draft:false,prerelease:false,
      body:'```json\n'+JSON.stringify({version:candidate.version,image:releaseImage,digest:candidate.digest,dataFormat:1,summary:'Disposable staging image'})+'\n```' });
  };
  const stageRun = async (args, timeout) => {
    if (args[0]==='pull' && args[1]===immutable) {
      assert.equal((await imageInspect(candidate.localRef)).Config.Labels[labels],candidate.version);
      return '';
    }
    if (args[0]==='image' && args[1]==='inspect' && args[2]===immutable) {
      return JSON.stringify([{ ...await imageInspect(candidate.localRef), RepoDigests:[immutable] }]);
    }
    if (args[0]==='compose' && args.includes('up')) {
      const file=args[args.lastIndexOf('--file')+1];
      // Only replace the registry ref in the candidate override. Keep the actual
      // path intact so docker records and updater verifies real config_files labels.
      if(file.startsWith(state+'/backup-') && file.endsWith('/candidate.compose.json')){
        const stack=JSON.parse(await fs.readFile(file,'utf8'));
        for (const spec of Object.values(stack.services)) {
          assert.equal(spec.image,immutable);
          spec.image=candidate.localRef;
        }
        await fs.writeFile(file,JSON.stringify(stack));
        try { return await run(args,timeout); }
        catch(e) {
          if(candidate.unhealthy){
            const cid=(await run([...base,'ps','--all','--quiet','ui'])).trim();
            const checked=await inspect(cid);
            assert.equal(checked.Image,(await imageInspect(candidate.localRef)).Id);
            assert.equal(checked.State.Health?.Status,'unhealthy');
            realBadHealthObserved=true;
          }
          throw e;
        }
      }
    }
    return run(args,timeout);
  };
  return {env,fetcher,run:stageRun};
}
async function verifyBackupCount(expected) {
  const folders=(await fs.readdir(state)).filter(n=>n.startsWith('backup-'));
  assert.equal(folders.length,expected);
  for (const folder of folders) {
    const dir=join(state,folder);
    assert.ok(await fs.stat(join(dir,'snapshot-complete')));
    assert.equal(await fs.readFile(join(dir,'data','update-acceptance-seed'),'utf8'),seed);
  }
}
async function request(candidate) {
  await fs.writeFile(requestFile,JSON.stringify({version:candidate.version,digest:candidate.digest}));
  const result=await hostUpdate(simulatedRegistry(candidate));
  const published=JSON.parse(await fs.readFile(statusFile,'utf8'));
  assert.deepEqual(published,result);
  return result;
}
try {
  await imageInspect(baseImage);
  await fs.mkdir(dirname(statusFile),{recursive:true,mode:0o755});
  await fs.mkdir(dirname(requestFile),{recursive:true,mode:0o700});
  // Same production HTTP healthcheck, quicker observation on a disposable runner.
  await fs.writeFile(override, JSON.stringify({ services:{ui:{healthcheck:{interval:'1s',timeout:'4s',retries:4,start_period:'10s'}}} }));
  await run([...base,'up','-d','--no-deps','--no-build','--pull','never','--wait','--wait-timeout','60','ui']);
  const original=await ui();
  const originalVolume=volume(original);
  assert.equal(originalVolume,project+'_pilot_data');
  assert.equal(original.State.Health.Status,'healthy');
  await run(['exec',original.Id,'node','-e','require("node:fs").writeFileSync(process.argv[1],process.argv[2])',seedPath,seed]);
  for (const candidate of versions) await build(candidate);
  // A second release may arrive between approval and the host's next poll.
  // Real Compose identity/image inspection still runs, but no Docker mutation is allowed.
  await fs.writeFile(requestFile,JSON.stringify({version:'v900000.0.0',digest:versions[0].digest}));
  const found=simulatedRegistry(versions[0]);
  const noMutation={...found,run:(args,timeout)=>{
    assert.ok(args[0]==='inspect' || (args[0]==='image' && args[1]==='inspect') ||
      (args[0]==='compose' && args.includes('ps')), 'outdated requests cannot pull or change services');
    return found.run(args,timeout);
  }};
  assert.equal((await hostUpdate(noMutation)).state,'rejected');
  assert.equal((await hostUpdate(noMutation)).allowUpgrade,true);
  assert.equal((await ui()).Id,original.Id);
  await verifyBackupCount(0);
  await assert.rejects(fs.stat(requestFile),{code:'ENOENT'});
  await assert.rejects(fs.stat(join(state,'terminal-receipt.json')),{code:'ENOENT'});
  const ok=await request(versions[0]);
  assert.equal(ok.state,'success',JSON.stringify(ok));
  assert.equal(ok.current,versions[0].version);
  const healthy=await ui();
  assert.notEqual(healthy.Image,original.Image);
  assert.equal(healthy.Image,(await imageInspect(versions[0].localRef)).Id);
  assert.equal(healthy.State.Health.Status,'healthy');
  assert.equal(volume(healthy),originalVolume);
  await verifyBackupCount(1);
  const rollback=await request(versions[1]);
  assert.equal(rollback.state,'rolled_back',JSON.stringify(rollback));
  assert.equal(rollback.current,versions[0].version);
  assert.ok(realBadHealthObserved,'unhealthy candidate must actually start and fail its Docker healthcheck');
  const restored=await ui();
  assert.equal(restored.Image,healthy.Image);
  assert.equal(restored.State.Health.Status,'healthy');
  assert.equal(volume(restored),originalVolume);
  assert.equal(await run(['exec',restored.Id,'cat',seedPath]),seed);
  await verifyBackupCount(2);
  console.log('Docker staging passed: stale approval rejected without mutation, real healthy upgrade, failed HTTP-health candidate, rollback and persisted/backup data.');
} finally {
  // Only this script's randomly generated Compose project is disposable.
  try { await run([...base,'down','--volumes','--remove-orphans','--timeout','10'],30_000); }
  catch(e) { console.error(e.message); process.exitCode=1; }
  for (const candidate of versions) await run(['image','rm',candidate.localRef],20_000).catch(()=>{});
  await fs.rm(tmp,{recursive:true,force:true});
}
