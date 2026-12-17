import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { opsSites, readOpsDashboard } from './ops-ledger.mjs';

const pairId = z.string().regex(/^[\w.:-]{1,120}$/);
const kinds = new Set(['data','rank','keyword','competitor','backlink','release']);
const states = new Set(['proposed','done','blocked']);
// This isolated launcher never reads the workspace settings file. The host
// supplies only the narrowed scope and dedicated read-only database directory.
const ledgerEnv = {JOT_DATA:process.env.JOT_DATA,DOT_OPS_SITES_JSON:process.env.DOT_OPS_SITES_JSON};
const sites = opsSites(ledgerEnv);
const server = new McpServer({name:'jr-agent-ops-readonly',version:'0.1.0'});
const response = result => ({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});
server.registerTool('list_ops_work', {
  title:'List recent site operations',
  description:'Read up to five recent operation kinds and statuses for an already authorized engine/site pair.',
  inputSchema:z.object({engineId:pairId,siteId:pairId,limit:z.number().int().min(1).max(5).optional()}).strict(),
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
}, args => {
  let result;
  try {
    if (sites.length !== 1) return response({status:'not_configured',entries:[]});
    if (args.engineId !== sites[0].engineId || args.siteId !== sites[0].siteId)
      return response({status:'unavailable',entries:[]});
    const r = readOpsDashboard({...args,env:ledgerEnv,limit:args.limit ?? 5,requireExisting:true});
    result = r.status === 'ready' ? {
      status:'ready',
      entries:r.entries.filter(e=>kinds.has(e.kind) && states.has(e.result)).map(e=>({kind:e.kind,status:e.result})),
    } : {status:r.status === 'not_configured' ? 'not_configured' : 'unavailable',entries:[]};
  } catch { result = {status:'unavailable',entries:[]}; }
  return response(result);
});
await server.connect(new StdioServerTransport());
