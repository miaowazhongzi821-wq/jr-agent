import { effectiveWorkspaceEnv } from './workspace-settings.mjs';
import { readGfsPortfolioSite } from './gfs-portfolio.mjs';
import { opsSites, recordedRelease, recordOpsEntry } from './ops-ledger.mjs';

export async function recordVerifiedOpsRelease(data, {env=effectiveWorkspaceEnv(), readSite=readGfsPortfolioSite, actor=null}={}) {
  const target = opsSites(env).find(x => x.engineId === data?.engineId && x.siteId === data?.siteId);
  if (!target) return {status:'error',reason:'site_not_allowed'};
  if (!Number.isSafeInteger(data.releaseVersion) || data.releaseVersion < 1 || data.releaseVersion > 99999) {
    return {status:'error',reason:'invalid_ops_entry'};
  }
  const entry={...data,kind:'release',key:`release-v${data.releaseVersion}`,result:'done'};
  if (Object.hasOwn(data,'releaseCreatedAt') || Object.hasOwn(data,'verifiedRelease')) return {status:'error',reason:'invalid_ops_entry'};
  // A retry of an existing immutable row does not require that this version
  // still be live; conflicting contents still never overwrite it.
  try {
    if (recordedRelease(target,entry.key,env)) return recordOpsEntry(entry,{env,actor});
    const live = await readSite({id:target.siteId,engineId:target.engineId,env});
    if (live.status === 'ready' && live.site?.id === target.siteId &&
        live.site.engineId === target.engineId && live.site.domain === target.domain &&
        live.site.status === 'live' && live.site.domainReady === true &&
        live.release?.status === 'ready' && live.release.liveVersion === data.releaseVersion) {
      return recordOpsEntry(entry,{env,verifiedRelease:live.release,actor});
    }
  } catch { /* Never quote upstream response/errors in the journal. */ }
  return {status:'error',reason:'live_version_not_verified'};
}
