import { constants as C } from 'node:fs';
import { open, lstat, link, unlink } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX = 16 * 1024;
const STALE_MS = 15 * 60 * 1000;
const states = new Set(['idle','ready','available','up_to_date','checking','queued','upgrading','updating','running','success','succeeded','failed','error','rolled_back','blocked','disabled']);
const active = new Set(['checking','queued','upgrading','updating','running','blocked','disabled']);
const versionOk = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(v);
const releaseVersionOk = v => typeof v === 'string' && /^v(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/.test(v);
const digestOk = d => typeof d === 'string' && /^sha256:[a-f0-9]{64}$/.test(d);
const disabled = () => ({enabled:false,current:null,latest:null,state:'disabled',canUpgrade:false});
const unavailable = () => ({enabled:true,current:null,latest:null,state:'unavailable',canUpgrade:false,message:'暂时无法读取升级状态。'});
const fail = (status, message) => Object.assign(new Error(message),{status});
const publicUrl = (raw, version) => {
  const expected = 'https://github.com/miaowazhongzi821-wq/jr-agent/releases/tag/'+version;
  return raw === expected ? expected : null;
};
const cleanSummary = s => typeof s === 'string' && s.length <= 600 && !/[\x00-\x08\x0b-\x1f\x7f<>]/.test(s) ? s : '';
async function directory(env) {
  const path = env.JOT_SYSTEM_UPDATE_DIR;
  if (!path || !isAbsolute(path)) return null;
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error();
  return path;
}
async function childDir(dir,name) {
  const path = join(dir,name);
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error();
  return path;
}
// Read from the image serving this HTTP response, not the host updater status or latest Release.
export async function readRunningVersion(file = new URL('../.image-version', import.meta.url)) {
  try {
    const handle = await open(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size < 1 || st.size > 85) return null;
      const buffer = Buffer.alloc(86);
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 85) return null;
      const version = buffer.subarray(0, bytesRead).toString('utf8').trim();
      return version === 'local' || releaseVersionOk(version) ? version : null;
    } finally { await handle.close(); }
  } catch { return null; }
}
async function statusFrom(dir, now = Date.now()) {
  const handle = await open(join(await childDir(dir,'status'),'status.json'), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size < 2 || st.size > MAX) throw Error();
    const buffer = Buffer.alloc(MAX+1);
    let offset = 0;
    while (offset < buffer.length) {
      const {bytesRead} = await handle.read(buffer, offset, buffer.length-offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX) throw Error();
    const data = JSON.parse(buffer.subarray(0, offset).toString('utf8'));
    if (!data || !states.has(data.state)) throw Error();
    const stamp = typeof data.updatedAt === 'string' && /^\d{4}-\d\d-\d\dT/.test(data.updatedAt) ? Date.parse(data.updatedAt) : NaN;
    const statusReportedAt = Number.isFinite(stamp) && stamp <= now + 60_000 ? new Date(stamp).toISOString() : null;
    if (!statusReportedAt || now - stamp > STALE_MS)
      return {...unavailable(),statusReportedAt,statusStale:true,state:'stale',message:'升级状态已过期，请稍后刷新。'};
    const current = versionOk(data.current) ? data.current : versionOk(data.current?.version) ? data.current.version : null;
    const currentDigest = digestOk(data.current?.digest) ? data.current.digest : null;
    const messages = {
      release_source_unavailable:'尚未发布稳定版，或主机暂时无法连接 GitHub。',
      previous_image_restored:'旧镜像与数据卷已通过健康检查。请先查看主机日志，再决定是否重试。',
      rollback_failed_manual_recovery_required:'自动回退未通过，需管理员从主机检查备份与服务。',
      other_volume_writers_running:'还有别的容器在使用数据卷，未执行升级。',
    };
    const message = Object.hasOwn(messages, data.message) ? messages[data.message] : '';
    const raw = data.latest;
    const latest = releaseVersionOk(raw?.version) && digestOk(raw?.digest) ? {
      version:raw.version,digest:raw.digest,url:publicUrl(raw.url,raw.version),summary:cleanSummary(raw.summary),
    } : null;
    return {
      enabled:true,current,latest,statusReportedAt,state:data.state,...(message ? {message} : {}),
      canUpgrade:data.allowUpgrade === true && !!current && !!latest && current !== latest.version &&
        currentDigest !== latest.digest && !active.has(data.state),
    };
  } finally { await handle.close(); }
}
async function hasRequest(dir) {
  const requests = await childDir(dir,'requests');
  try { await lstat(join(requests,'request.json')); return true; }
  catch(e) { if (e?.code === 'ENOENT') return false; throw e; }
}
export async function readSystemUpdate(env = process.env) {
  try {
    const dir = await directory(env);
    if (!dir) return disabled();
    const state = await statusFrom(dir);
    if (await hasRequest(dir)) return {...state,state:'queued',canUpgrade:false};
    return state;
  } catch { return unavailable(); }
}
export async function queueSystemUpdate(input,env = process.env) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['version','digest'].includes(k)) || !releaseVersionOk(input.version) || !digestOk(input.digest))
    throw fail(400,'升级版本信息无效。');
  let temp;
  try {
    const dir = await directory(env);
    if (!dir) throw fail(503,'未启用网页升级。');
    const state = await statusFrom(dir);
    if (!state.canUpgrade || state.latest.version !== input.version || state.latest.digest !== input.digest || await hasRequest(dir))
      throw fail(409,'升级信息已变化、不可用或已有请求，请刷新。');
    const requests = await childDir(dir,'requests');
    const tmp = join(requests,'.request-'+randomUUID());
    const handle = await open(tmp,C.O_CREAT|C.O_EXCL|C.O_WRONLY|C.O_NOFOLLOW,0o660);
    temp = tmp;
    try {
      await handle.writeFile(JSON.stringify({version:input.version,digest:input.digest})+'\n');
      await handle.sync();
    } finally { await handle.close(); }
    // Hard linking an already-closed complete file publishes it atomically without replacing an existing request.
    await link(temp,join(requests,'request.json'));
    return {...state,state:'queued',canUpgrade:false};
  } catch (e) {
    if ([400,409,503].includes(e?.status)) throw e;
    if (e?.code === 'EEXIST') throw fail(409,'已有升级请求，请刷新。');
    throw fail(503,'暂时无法提交升级请求。');
  } finally { if (temp) await unlink(temp).catch(()=>{}); }
}
