// Operator-only, on the trusted host/container. Read password from stdin; never from argv, URL or logs.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeVerifier,protectedDir } from '../src/workspace-auth.mjs';
const [user,...rest]=process.argv.slice(2);
try {
  if(!process.env.JOT_DATA||!path.isAbsolute(process.env.JOT_DATA)||!user||rest.length||process.stdin.isTTY)throw Error('需指定数据卷、用户名，并通过安全标准输入提交口令。');
  const dir=path.join(process.env.JOT_DATA,'.workspace-auth');protectedDir(dir);
  let n=0;const parts=[];for await(const chunk of process.stdin){n+=chunk.length;if(n>1030)throw Error('口令过长。');parts.push(chunk);}
  const verifier=await makeVerifier(user,Buffer.concat(parts).toString('utf8').replace(/\r?\n$/,''));
  const temp=path.join(dir,'.owner-'+randomUUID());fs.writeFileSync(temp,JSON.stringify(verifier)+'\n',{flag:'wx',mode:0o600});
  fs.renameSync(temp,path.join(dir,'owner.json'));console.log('登录校验已保存。此前的本设备及其他设备会话均已失效。');
}catch(e){console.error(e.message);process.exitCode=1;}
