# VPS 上的 Docker 试点：预检，不是上线

本页用于获准的操作者在目标主机进行隔离预检。只用空的试点卷和临时令牌，不迁移现有 inf-agent，不挂 NAS/真实站点目录，不写入真实 GSC、Bing、GFS 或 PVUV 密钥，不调用发布、业务查询、写待办或真实用户数据。镜像构建需要按现有批准流程拉取基础镜像和 npm 依赖。

## 1. 确认环境与隔离

先用 `docker context show`、`docker version`、`docker compose version` 确认你连的是预定的 Docker Engine，且 Compose 支持本文件语法。检查宿主机没有反向代理、现有容器或转发规则把这个试点接到公网；不要修改现有 Docker 防火墙、代理或服务端口。

CentOS 7 的 3.10 内核并不会被容器替换。如果这是已在运行其他业务的服务器，先由获准的会话只读核对宿主和 Docker 响应。历史日志不代表当前状态。先检查当前情况，若仍存在大量 I/O 等待、磁盘空间告急、Docker 命令超时或现有服务不健康，停止预检，不拉镜像或启动新容器：

```sh
uname -r
uptime
df -h / /var/lib/docker
ps -e -o stat=,comm= | awk '$1 ~ /^D/ {count[$2]++} END {for (name in count) print count[name],name}'
timeout 8s docker version
```

宿主和现有服务检查通过后，允许使用独立的一次性容器测试 Node。此测试只绑定容器自己的内存数据库，不读数据卷、不开放端口；本地没有该镜像时 Docker 会拉取官方镜像：

```sh
docker run --rm --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges:true --user 1000:1000 \
  node:22-bookworm-slim node -e '
const {DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync(":memory:");
db.exec("CREATE TABLE probe(v INTEGER); INSERT INTO probe VALUES(7)");
if(db.prepare("SELECT v FROM probe").get().v!==7) process.exit(1);
console.log(process.version+" / SQLITE_OK");
'
```

如果 Node 或 SQLite 启不来，停止，不关闭 seccomp/SELinux，不更换宿主内核。即使测试成功，也不等于此旧宿主进入 Node.js 的官方生产支持范围。

- 基础 Compose **没有宿主机端口映射**。UI 和 MCP 仍各自只绑定容器内 `127.0.0.1`，监听 `18766` 和 `18876`。容器之间不能靠服务名直接访问对方的监听。服务通过同一试点卷交换台账文件，不互相调用 HTTP。
- 仅共享 Compose 项目内的命名数据卷，不挂生产数据、整个家目录或 Docker socket。应用镜像里的非 root 用户运行两个服务；容器根文件系统只读，只给数据卷和临时目录写权限。Docker 主机管理员仍能访问其管理的容器和卷。
- [Docker 官方端口说明](https://docs.docker.com/engine/network/port-publishing/) 提醒，Engine **低于 28.0.0** 时，同二层网络的主机可能访问发布到 localhost 的端口。即便新版本也不要把这里的 UI/MCP 直接发布为公网服务，默认不改监听、不加 `ports`、不启用 `network_mode: host`。未来需要远端接入，另审私有认证通道、转发范围和 Host 白名单。

## 2. 准备独立的验证项目

从本仓库根目录执行。下面的变量只作用于当前 shell；务必使用新项目名，不复用现有部署的项目名或数据卷。保存输出的非敏感项目名以便停止试点。

```sh
umask 077
PRECHECK_DIR="$(mktemp -d "$HOME/.jr-irmaa-preflight.XXXXXX")"
COMPOSE_PROJECT="jr-irmaa-preflight-$(date +%s)"
openssl rand -hex 32 > "$PRECHECK_DIR/dot-mcp-token"
printf 'DOT_MCP_TOKEN_FILE=%s/dot-mcp-token\n' "$PRECHECK_DIR" > "$PRECHECK_DIR/compose.env"
jc() { docker compose --env-file "$PRECHECK_DIR/compose.env" -p "$COMPOSE_PROJECT" "$@"; }
jc --profile mcp config --quiet
jc build ui
```

按使用真实 Docker Engine 的用户命名空间确认保护的令牌文件可被容器内运行用户读取。File secret 的 Compose 实现可能是只读绑定挂载，不能指望 Compose 的 `uid/gid/mode` 重新映射属主；[Compose services secrets 文档](https://docs.docker.com/reference/compose-file/services/#secrets)。若检查报权限错，按实际宿主 UID 映射修正文件属主或改用目标机已有的安全存储，不要 chmod 644/777，不要把令牌贴到聊天、命令参数或 Compose 环境文件。

```sh
jc --profile mcp run --rm --no-deps mcp node -e '
const fs=require("node:fs");
const p="/run/secrets/dot_mcp_token";
if(!/^[A-Za-z0-9_-]{32,128}$/.test(fs.readFileSync(p,"utf8").trim())) process.exit(1)'
```

MCP 现在可以在空卷启动。只有需要旧 IRMAA 台账写工具时，才需有名为 `IRMAA Calc` 的项目。先用已有应用函数在**新试点卷**里做一次初始化；命令可重跑，不把初始化挂在任一常驻服务的入口。此处只写试点卷的项目设置，并把自动整理关掉；不连接数据源。如果卷不是全新空卷，先停止，不覆盖已有配置。

```sh
jc run --rm --no-deps ui node --input-type=module -e '
import path from "node:path";
import { dirs,ensureDirs,updateUserConfig } from "./src/config.mjs";
import { addProject,projectNames } from "./src/projects.mjs";
import { withFileLock } from "./src/tasks.mjs";
ensureDirs();
withFileLock(path.join(dirs.state,"docker-preflight-init"),"Docker preflight init",()=>{
  if (!projectNames().includes("IRMAA Calc")) addProject({name:"IRMAA Calc"});
  updateUserConfig(c=>{c.organize={...c.organize,enabled:false};c.ai={...c.ai,provider:"none"};});
});
'
jc --profile mcp up -d --no-build ui mcp
jc --profile mcp ps
```

## 3. 验收状态与权限，不写业务

等两个服务的内部 healthcheck 成为 healthy，再执行：

```sh
jc --profile mcp port ui 18766 || :
jc --profile mcp port mcp 18876 || :
jc exec -T ui node -e 'fetch("http://127.0.0.1:18766/",{signal:AbortSignal.timeout(3000)}).then(r=>{console.log("UI health",r.status);if(r.status!==200) process.exitCode=1}).catch(()=>{process.exitCode=1})'
jc --profile mcp exec -T mcp node --input-type=module -e '
import { readFileSync } from "node:fs";
const url="http://127.0.0.1:18876/mcp";
const base={"content-type":"application/json",accept:"application/json, text/event-stream"};
const req={jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"fixture-preflight",version:"1"}}};
async function call(headers){return fetch(url,{method:"POST",headers,body:JSON.stringify(req),signal:AbortSignal.timeout(3000)});}
const rejected=await call(base);
if(rejected.status!==401) throw new Error("Unauthenticated MCP did not return 401");
const token=readFileSync("/run/secrets/dot_mcp_token","utf8").trim();
const accepted=await call({...base,authorization:"Bearer "+token});
if(accepted.status!==200) throw new Error("MCP initialize: "+accepted.status);
const reply=await accepted.json();
if(reply.result?.serverInfo?.name!=="jr-agent-irmaa-pilot") throw new Error("Unexpected MCP identity");
console.log("MCP auth/initialize OK (no business calls)");
'
```

应无法查到任何端口映射，UI 返回 200；MCP 无认证 401，临时令牌初始化成功。只报上述状态/错误类别，不回显令牌、数据卷内容或请求头。**这些不是** Dot 远程接通、GSC/Bing/GFS 授权或线上验收。

停止验收容器：`jc --profile mcp down`。此命令保留试点数据卷。任何卷清理或复用都必须确认独立试点范围，无需为了结束预检删除卷；不要对已有部署执行带 `-v` 的停止命令。随后妥善处理临时令牌文件。
