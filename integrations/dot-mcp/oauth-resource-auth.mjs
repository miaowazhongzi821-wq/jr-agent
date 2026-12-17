import { createPublicKey } from 'node:crypto';
import { jwtVerify } from 'jose';
class JwksUnavailable extends Error {}

const scope = 'jr_agent:read';
const MAX_AGE = 900;
const MAX_JSON = 32*1024;
const KID = /^[A-Za-z0-9_-]{1,128}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function https(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x20\x7f"\\]/.test(value)) throw Error('Invalid OAuth configuration.');
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.href !== value) throw Error('Invalid OAuth configuration.');
  return u;
}
async function boundedJson(r) {
  if (r.status !== 200 || r.redirected || !r.body ||
      !/^application\/json(?:\s*;|$)/i.test(r.headers.get('content-type') || '') ||
      Number(r.headers.get('content-length')) > MAX_JSON) {
    await r.body?.cancel().catch(()=>{});
    throw Error();
  }
  const reader = r.body.getReader();
  try {
    const chunks = []; let total = 0;
    for (;;) {
      const {done,value} = await reader.read(); if (done) break;
      total += value.length; if (total > MAX_JSON) throw Error();
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total)));
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

export function createOAuthResourceAuth({env=process.env,fetcher=globalThis.fetch,now=Date.now} = {}) {
  const resource = https(env.JR_OAUTH_RESOURCE_URL);
  const issuer = https(env.JR_OAUTH_ISSUER);
  const jwks = https(env.JR_OAUTH_JWKS_URL);
  const subject = env.JR_OAUTH_SUBJECT;
  const clientId = env.JR_OAUTH_CLIENT_ID;
  // Both profiles require the same RFC9068 tokens. Only the pinned URL layout changes.
  const profile = env.JR_OAUTH_PROVIDER_PROFILE ?? 'standard';
  const paths = profile === 'standard' ? ['/', '/.well-known/jwks.json'] :
    profile === 'logto' ? ['/oidc', '/oidc/jwks'] : null;
  const identity = x => typeof x === 'string' && /^[\x21-\x7e]{1,256}$/.test(x);
  if (resource.pathname !== '/mcp' || !paths || issuer.pathname !== paths[0] || jwks.origin !== issuer.origin ||
      jwks.pathname !== paths[1] || !identity(subject) || !identity(clientId))
    throw Error('Invalid OAuth configuration.');
  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  const metadataUrl = resource.origin + metadataPath;
  const metadata = () => ({resource:resource.href,authorization_servers:[issuer.href],scopes_supported:[scope],bearer_methods_supported:['header']});
  const challenge = error => 'Bearer resource_metadata="'+metadataUrl+'"'+
      (error === 'invalid_token' ? ', error="invalid_token"' : error === 'insufficient_scope' ? ', error="insufficient_scope", scope="'+scope+'"' : '');
  const deny = (status,error) => ({ok:false,status,challenge:challenge(error)});
  let cache, pending, lastAttempt = -Infinity;
  async function refresh() {
    if (pending) return pending;
    if (now()-lastAttempt < 5000) return false;
    lastAttempt = now();
    pending = (async()=>{
      try {
        const result = await boundedJson(await fetcher(jwks.href,{redirect:'error',cache:'no-store',
          headers:{accept:'application/json'},signal:AbortSignal.timeout(3000)}));
        if (!object(result) || !Array.isArray(result.keys) || result.keys.length < 1 || result.keys.length > 32) return false;
        const next = new Map();
        for (const k of result.keys) {
          if (!object(k) || k.kty !== 'RSA' || (k.alg !== undefined && k.alg !== 'RS256') ||
              (k.use !== undefined && k.use !== 'sig') || (k.key_ops !== undefined &&
              (!Array.isArray(k.key_ops) || !k.key_ops.includes('verify'))) || !KID.test(typeof k.kid==='string'?k.kid:'')) continue;
          if (next.has(k.kid) || typeof k.n !== 'string' || k.n.length > 1400 || typeof k.e !== 'string' || k.e.length > 12) return false;
          const key = createPublicKey({key:{kty:'RSA',n:k.n,e:k.e},format:'jwk'});
          if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048 ||
              key.asymmetricKeyDetails.modulusLength > 8192) continue;
          next.set(k.kid,key);
        }
        if (!next.size) return false;
        cache = {keys:next,until:now()+60_000};
        return true;
      } catch { return false; }
    })();
    try { return await pending; } finally { pending = null; }
  }
  async function authorize(authorization) {
    if (authorization === undefined || authorization === '') return deny(401);
    const match = typeof authorization === 'string' && authorization.length <= 8192 &&
      /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
    if (!match) return deny(401,'invalid_token');
    let payload;
    try {
      ({payload} = await jwtVerify(match[1],async header=>{
        if (header.alg !== 'RS256' || typeof header.typ !== 'string' ||
            !['at+jwt','application/at+jwt'].includes(header.typ.toLowerCase()) ||
            typeof header.kid !== 'string' || !KID.test(header.kid) ||
            ['crit','jku','jwk','x5u','x5c','b64'].some(k=>Object.hasOwn(header,k))) throw Error();
        let key = cache?.until > now() ? cache.keys.get(header.kid) : undefined;
        if (!key) {
          const fresh = await refresh();
          if (!fresh && !(cache?.until > now())) throw new JwksUnavailable();
          key = cache?.until > now() ? cache.keys.get(header.kid) : undefined;
          if (!key) throw Error();
        }
        return key;
      }, {algorithms:['RS256'],typ:'at+jwt',issuer:issuer.href,audience:resource.href,subject,
        requiredClaims:['exp','iat','jti','client_id'],maxTokenAge:MAX_AGE,currentDate:new Date(now())}));
    } catch (error) { return error instanceof JwksUnavailable ? deny(503) : deny(401,'invalid_token'); }
    const ts = Math.floor(now()/1000);
    const aud = Array.isArray(payload?.aud) && payload.aud.length === 1 ? payload.aud[0] : payload?.aud;
    if (!object(payload) || payload.iss !== issuer.href || aud !== resource.href || payload.sub !== subject ||
        payload.client_id !== clientId || !identity(payload.jti) || payload.cnf !== undefined ||
        !Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat) ||
        payload.exp <= ts || payload.iat > ts || payload.exp <= payload.iat || payload.exp-payload.iat > MAX_AGE ||
        (payload.nbf !== undefined && (!Number.isSafeInteger(payload.nbf) || payload.nbf > ts))) return deny(401,'invalid_token');
    if (typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(scope)) return deny(403,'insufficient_scope');
    return {ok:true,status:200,subject};
  }
  const authenticate = req => {
    if (Array.isArray(req.rawHeaders) && req.rawHeaders.reduce((n,v,i)=>n+(i%2 === 0 && v.toLowerCase()==='authorization' ? 1 : 0),0)>1)
      return Promise.resolve(deny(401,'invalid_token'));
    return authorize(req.headers?.authorization);
  };
  return {metadataPath,metadataUrl,metadata,challenge,authorize,authenticate};
}
