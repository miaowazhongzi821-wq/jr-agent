// Redirect only provider reads inside the test process. No remote request is made.
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  if (!url.endsWith('/integrations/dot-mcp/gfs-portfolio.mjs')) return next(url, context);
  return { format:'module', shortCircuit:true, source:`
const make = (engineId,id,domain,liveVersion) => ({id,engineId,domain,domainReady:true,status:'published',liveVersion});
const sites=[make('eng_a','s_first','same.example.com',7),make('eng_b','s_second','same.example.com',9),make('eng_a','s_unique','bird.example.com',12)];
export async function readGfsPortfolio() { return {status:'ready',engines:[{id:'eng_a',name:'甲引擎',status:'ready'},{id:'eng_b',name:'乙引擎',status:'ready'}],sites}; }
export async function readGfsPortfolioSite({id,engineId,period}) { const site=sites.find(x=>x.id===id&&x.engineId===engineId);
  return site ? {status:'ready',site,pvuv:{status:'ready',period,pv:0,uv:0},release:{status:'ready',liveVersion:site.liveVersion,history:[]}} : {status:'error'}; }
export async function readAudioOpsFunnel(){return {status:'not_configured'};}
` };
} });
