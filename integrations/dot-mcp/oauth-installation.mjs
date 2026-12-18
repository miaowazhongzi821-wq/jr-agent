// Offline startup gate: do not listen if a broad workspace volume was mounted
// instead of a single-site snapshot. Do not log paths, identity, or key bytes.
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isIP } from 'node:net';
import { configuredSite } from './readonly-site-tools.mjs';

const fail = () => { throw new Error('Read-only deployment not prepared'); };
export async function assertReadonlyInstallation(env) {
  const site=configuredSite(env);
  if (!site.success || !isAbsolute(env.JOT_DATA || '') || !isAbsolute(env.DOT_GFS_PORTFOLIO_TOKEN_FILE || '')) fail();
  const gateway = new URL(env.DOT_GFS_PORTFOLIO_MCP_URL);
  if (gateway.protocol!=='https:' || gateway.username || gateway.password || gateway.search || gateway.hash ||
      gateway.href!==env.DOT_GFS_PORTFOLIO_MCP_URL || isIP(gateway.hostname) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(gateway.hostname) ||
      /\.(?:localhost|local|lan|internal|onion|invalid|test|home|example)$/.test(gateway.hostname)) fail();
  const root=await realpath(env.JOT_DATA), token=env.DOT_GFS_PORTFOLIO_TOKEN_FILE;
  const rel=relative(root,await realpath(token));
  if (rel!=='..' && !rel.startsWith('../')) fail();
  const tokenFd=await open(token,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=await tokenFd.stat();
    if (!st.isFile() || st.size<12 || st.size>2049 || (st.mode&0o007)!==0) fail();
    const buf=Buffer.alloc(2050);
    try {
      const {bytesRead}=await tokenFd.read(buf);
      if (bytesRead!==st.size || !/^[A-Za-z0-9_.~+\/=-]{12,2048}$/.test(buf.subarray(0,bytesRead).toString('utf8').trim())) fail();
    } finally { buf.fill(0); }
  } finally { await tokenFd.close(); }
  const entries=await readdir(root);
  if (entries.length!==1 || entries[0]!=='ops-ledger.sqlite') fail();
  const file=join(root,entries[0]), st=await lstat(file);
  if (!st.isFile() || st.nlink!==1 || (st.mode&0o077)!==0 || !st.size) fail();
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entries'").get()) fail();
    const foreign=db.prepare('SELECT 1 FROM entries WHERE engine_id IS NOT ? OR site_id IS NOT ? LIMIT 1').get(site.data.engineId,site.data.siteId);
    if (foreign) fail();
  } finally { db.close(); }
}
