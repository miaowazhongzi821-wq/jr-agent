// Read-only projection. Never materialize remote records in sites.json.
const ttl = 60_000; // 过期只触发后台刷新，旧名单继续用（stale-while-revalidate），总览不被远程引擎拖住
const validDomain = (s) => typeof s === 'string' && s.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(s);
export const canonicalSiteDomain = (s) => String(s || '').toLowerCase().replace(/^www\./, '');
const tuple = (engineId, siteId) => JSON.stringify([engineId, siteId]);
let last, pending, generation = 0, status = 'not_configured';
export const gfsRegistryStatus = () => status;

export function invalidateGfsRegistry() {
  last = null;
  status = 'not_configured';
  generation++;
}

export function projectGfsRegistry(selection, inventory) {
  const chosen = new Map((Array.isArray(selection) ? selection : []).map((s) => [tuple(s.engineId, s.siteId), s]));
  const engines = new Map((inventory?.engines || []).filter((e) => e.status === 'ready').map((e) => [e.id, e.name]));
  const byDomain = new Map();
  for (const remote of inventory?.sites || []) {
    const key = tuple(remote.engineId, remote.id);
    const stored = chosen.get(key);
    if (!stored || !engines.has(remote.engineId) || !validDomain(remote.domain)) continue;
    chosen.delete(key);
    const domain = canonicalSiteDomain(remote.domain);
    if (!validDomain(domain)) continue;
    const list = byDomain.get(domain) || [];
    list.push({
      engineId: remote.engineId, siteId: remote.id,
      instanceId: remote.instanceId || 'main', instanceLabel: remote.instanceLabel || '主引擎',
      engineLabel: engines.get(remote.engineId) || 'GFS 引擎',
      name: stored.label || remote.name || remote.domain,
      liveVersion: Number.isSafeInteger(remote.liveVersion) && remote.liveVersion > 0 ? remote.liveVersion : null,
      ...(typeof remote.firstPublishedAt === 'string' && remote.firstPublishedAt ? { firstPublishedAt: remote.firstPublishedAt } : {}),
      domainReady: remote.domainReady === true,
      status: remote.status,
    });
    byDomain.set(domain, list);
  }
  return byDomain;
}

export function mergeGfsRegistry(local, projected) {
  if (!projected?.size) return local;
  const localOwners = new Map();
  for (const site of local) for (const host of new Set([site.domain, ...site.aliases].map(canonicalSiteDomain))) {
    localOwners.set(host, (localOwners.get(host) || 0) + 1);
  }
  const sites = local.map((site) => {
    const domain = canonicalSiteDomain(site.domain);
    const peers = projected.get(domain);
    return peers?.length === 1 && localOwners.get(domain) === 1 ? { ...site, gfs: peers[0] } : site;
  });
  for (const [domain, peers] of projected) {
    if (localOwners.has(domain) || peers.length !== 1) continue;
    const gfs = peers[0];
    const online = gfs.domainReady && Number.isSafeInteger(gfs.liveVersion);
    sites.push({ domain, status: gfs.status === 'paused' ? 'paused' : online ? 'live' : 'unpublished',
      project: null, aliases: [], dir: null, stats: null, models: {}, template: null,
      payment: null, locales: null, localeCount: null, category: null, repo: null,
      gsc: null, gscAccess: null, plausible: null, timezone: null, gfs, gfsOnly: true });
  }
  return sites;
}

export function currentGfsRegistry() {
  return last ? last.rows : null;
}

export function selectGfsRegistryPair(projected, rawDomain, pair) {
  if (!pair || !/^eng_[\w-]{1,100}$/.test(pair.engineId || '') ||
      !/^s_[\w-]{1,100}$/.test(pair.siteId || '')) return null;
  const domain = canonicalSiteDomain(rawDomain);
  const gfs = projected?.get(domain)?.find((s) => s.engineId === pair.engineId && s.siteId === pair.siteId);
  return gfs ? { domain, gfs } : null;
}

export function gfsRegistryConflicts() {
  const rows = currentGfsRegistry();
  return rows ? [...rows].filter(([, matches]) => matches.length > 1).map(([domain]) => domain) : [];
}

function waitFor(p, maxWait) {
  if (!Number.isFinite(maxWait)) return p;
  let timer;
  return Promise.race([p, new Promise((done) => { timer = setTimeout(done, maxWait); })]).finally(() => clearTimeout(timer));
}

export function refreshGfsRegistry({ maxWait = Infinity } = {}) {
  if (process.env.JOT_DEMO === '1') return Promise.resolve();
  if (pending) return waitFor(pending, maxWait);
  const started = generation;
  pending = (async () => {
    try {
      const { readWorkspaceSettings } = await import('../integrations/dot-mcp/workspace-settings.mjs');
      const settings = readWorkspaceSettings();
      const chosen = settings?.ops?.sites || [];
      // Inventory does not run for demo/unconnected/unselected settings.
      const anyGfs = (settings?.gfs?.endpointConfigured && settings?.gfs?.tokenConfigured) || (settings?.gfs?.instances || []).some(x => x.endpointConfigured && x.tokenConfigured);
      if (settings?.status !== 'ready' || !anyGfs || !chosen.length) {
        last = null;
        status = settings?.status !== 'ready' ? 'unavailable' :
          anyGfs ? 'unselected' : 'not_configured';
        return;
      }
      const key = JSON.stringify([settings.gfs.host, (settings.gfs.instances || []).map(x => [x.id, x.host]), chosen]);
      if (last?.key === key && last.until > Date.now()) return;
      if (last?.key !== key) last = null; // 配置变了才清；同配置刷新期间旧名单照常显示
      status = last ? status : 'loading';
      const { readGfsPortfolio } = await import('../integrations/dot-mcp/gfs-portfolio.mjs');
      const inventory = await readGfsPortfolio();
      if (started !== generation) return;
      if (!['ready', 'partial'].includes(inventory.status)) {
        status = inventory.reason === 'gfs_authorization_failed' ? 'authorization_failed' : 'unavailable';
        return;
      }
      const rows = projectGfsRegistry(chosen, inventory);
      last = { key, rows, until: Date.now() + ttl };
      status = inventory.status;
    } catch { if (started === generation && !last) status = 'unavailable'; }
  })().finally(() => { pending = null; });
  return waitFor(pending, maxWait);
}
