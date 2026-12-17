import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const repo='miaowazhongzi821-wq/jr-agent';
const image='ghcr.io/'+repo;
const old='sha256:'+'1'.repeat(64);
const next='sha256:'+'2'.repeat(64);
const digest='sha256:'+'3'.repeat(64);
const id='4'.repeat(64);
const file='/deploy/compose.yaml';
const request={version:'v1.1.0',digest};
async function fixture(t, {pending=true}={}) {
  const root=await fs.mkdtemp(join(tmpdir(),'jot-update-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const queue=join(root,'exchange');
  await fs.mkdir(join(queue,'status'),{recursive:true,mode:0o755});
  await fs.mkdir(join(queue,'requests'));
  const req=join(queue,'requests','request.json');
  if (pending) await fs.writeFile(req,JSON.stringify(request));
  return {root,queue,env:{JOT_UPDATE_EXCHANGE:queue,JOT_UPDATE_HOST_STATE:join(root,'private'),JOT_UPDATE_COMPOSE_PROJECT:'real',JOT_UPDATE_COMPOSE_FILES_JSON:JSON.stringify([file])},req,
    status:join(queue,'status','status.json')};
}
const releaseFetcher=(release=request)=>async (url,options)=>{
  assert.equal(url,'https://api.github.com/repos/'+repo+'/releases/latest');
  assert.equal(options.redirect,'error');
  return Response.json({tag_name:release.version,prerelease:false,draft:false,
    body:'Release summary\n\n```json\n'+JSON.stringify({...release,image,dataFormat:1,summary:'Test'})+'\n```'});
};
const fetcher=releaseFetcher();
function fakeDocker({ failHealth=false, badFormat=false, failPull=false, release=request }={}) {
  let active=old, activeFiles=file, running=true;
  const calls=[];
  const run=async args=>{
    calls.push(args);
    if (args[0]==='pull') {
      assert.equal(args[1],image+'@'+release.digest);
      if (failPull) throw Error('test pull failed');
      return '';
    }
    if (args[0]==='image') {
      const target=args[2].startsWith(image+'@');
      return JSON.stringify([{Id:target||args[2]===next?next:old,RepoDigests:[image+'@'+release.digest],
        Config:{Labels:{'org.opencontainers.image.version':target||args[2]===next?release.version:'v1.0.0','io.jr-agent.data-format':target&&badFormat?'2':'1'}}}]);
    }
    if (args[0]==='inspect') return JSON.stringify([{Id:id,Image:active,State:{Running:true,Health:{Status:'healthy'}},
      Mounts:[{Destination:'/var/lib/jr-agent',Type:'volume',Name:'real_data'}],
      Config:{Labels:{'com.docker.compose.project':'real','com.docker.compose.service':'ui','com.docker.compose.project.config_files':activeFiles}}}]);
    if (args[0]==='ps') return running ? id : '';
    if (args.includes('ps')) return args.at(-1)==='ui' ? id+'\n':'';
    if (args[0]==='cp') { await fs.writeFile(join(args.at(-1),'data.txt'),'mock preserved data'); return ''; }
    if (args.includes('stop')) { running=false; return ''; }
    if (args.includes('up')) {
      const override=args[args.lastIndexOf('--file')+1];
      const config=JSON.parse(await fs.readFile(override,'utf8'));
      active=config.services.ui.image===old?old:next;
      activeFiles=file+','+override;
      running=true;
      if (active===next && failHealth) throw Error('raw-health-output');
      return '';
    }
    throw Error('unexpected');
  };
  return {run,calls};
}

export { request, fixture, fetcher, releaseFetcher, fakeDocker, digest, old, image };
