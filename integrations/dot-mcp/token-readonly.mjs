// Standalone machine-to-machine adapter, not an OAuth issuer or browser login.
import {createHash,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createOAuthReadonlyServer} from './oauth-readonly.mjs';

const CLIENT_FILE='/run/secrets/inf_client_token';
const RESOURCE='https://sea.heimaomi.com/mcp';
const hash=v=>createHash('sha256').update(v).digest();
const fail=()=>{throw new Error('Dedicated token unavailable')};
export async function loadClientFingerprint(file) {
  const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=await fd.stat();
    if(!st.isFile() || st.nlink!==1 || st.uid!==process.geteuid() || (st.mode & 0o777)!==0o400 && (st.mode & 0o777)!==0o600 ||
      ![64,65].includes(st.size)) fail();
    const buf=Buffer.alloc(66);
    try {
      const {bytesRead:n}=await fd.read(buf);
      if(n!==st.size || n===65 && buf[64]!==10 || !buf.subarray(0,64).every(b=>b>=48 && b<=57 || b>=97 && b<=102)) fail();
      return hash(buf.subarray(0,64));
    } finally {buf.fill(0)}
  } finally {await fd.close()}
}
export function createTokenAuth(fingerprint) {
  if(!Buffer.isBuffer(fingerprint)||fingerprint.length!==32) fail();
  return {authorize(header){
    const token=typeof header==='string' && /^Bearer ([0-9a-f]{64})$/.exec(header);
    return token && timingSafeEqual(hash(token[1]),fingerprint) ? {ok:true,subject:'fixed-site-reader'} :
      {ok:false,status:401,challenge:'Bearer realm="inf-agent"'};
  }};
}
async function main(env) {
  try {
    const port=Number(env.JR_MCP_TOKEN_PORT||18878);
    if(env.JR_TOKEN_RESOURCE_URL!==RESOURCE||!Number.isInteger(port)||port<1024||port>65535) fail();
    const {assertReadonlyInstallation}=await import('./oauth-installation.mjs');
    const {registerReadonlySiteTools}=await import('./readonly-site-tools.mjs');
    await assertReadonlyInstallation(env);
    const fp=await loadClientFingerprint(CLIENT_FILE);
    // Refuse an accidentally reused upstream token, including duplicate files.
    let upstream=await open(env.DOT_GFS_PORTFOLIO_TOKEN_FILE,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const buf=Buffer.alloc(2050);
      try {
        const {bytesRead}=await upstream.read(buf);
        let lo=0,hi=bytesRead;
        while(lo<hi && buf[lo]<=32) lo++;
        while(hi>lo && buf[hi-1]<=32) hi--;
        if(timingSafeEqual(hash(buf.subarray(lo,hi)),fp)) fail();
      } finally {buf.fill(0)}
    } finally {await upstream.close()}
    const {McpServer}=await import('@modelcontextprotocol/sdk/server/mcp.js');
    const {StreamableHTTPServerTransport}=await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const server=createOAuthReadonlyServer({auth:createTokenAuth(fp),resource:RESOURCE,proxyIp:env.JR_TOKEN_PROXY_IP,exposeOAuthMetadata:false,
      buildToolServer:async()=>{
        const mcp=new McpServer({name:'inf-agent-readonly',version:'1.0.0'});
        registerReadonlySiteTools(mcp,{env,authMode:'static-bearer'});
        return mcp;
      },
      transportFor:()=>new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})});
    server.on('error',()=>{console.error('Read-only MCP listener unavailable');process.exitCode=1});
    server.listen(port,'0.0.0.0',()=>console.error('Static-token read-only MCP ready on private ingress'));
    const stop=()=>{server.close();server.closeAllConnections()};
    process.once('SIGTERM',stop);process.once('SIGINT',stop);
  } catch {console.error('Static-token MCP configuration or dependencies unavailable');process.exitCode=1}
}
if(process.argv[1] && fileURLToPath(import.meta.url)===process.argv[1]) await main(process.env);
