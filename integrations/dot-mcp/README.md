# inf-agent × Dot：IRMAA 台账试点

基线：miaowazhongzi821-wq/jr-agent @ 53a01671cfdae187877f21706a7c07728872d31b。
此试点包含 IRMAA 工作台、MCP 接口和 Docker 部署配置；不自动修改站点或创建提醒。

## 本地验证

需要 Node 22.13+。把这个目录放到 fork 的 `integrations/dot-mcp/`，在此目录运行：

```sh
npm ci --ignore-scripts
npm test
```

测试用临时 inf-agent 数据，关闭模型与数据同步，使用正式 MCP SDK 发起本机 HTTP 请求。
会写一条示例 IRMAA 发布记录，关联临时数据中已有的复查卡，模拟重复、并发、跨进程重启、未授权请求和待审批任务。测试结束清理临时数据，不调用 GSC、不生成提醒。
可用 inf-agent UI 从“项目”创建名为 **IRMAA Calc** 的项目、统一时区为 Asia/Shanghai。真实记录和待办接入应使用专用数据卷，先备份。

## 可调用工具

| 工具 | 做什么 |
| --- | --- |
| `list_site_work` | 查白名单站项目最少字段；只返回此接口写的日志和本站待办 |
| `record_site_release` | 记录已验收发布（任意白名单站）；以域名+版本去重，内容冲突拒绝，不覆写 |
| `propose_followup` | 任意 ops 白名单站新建议进“等批”（项目自动建档），不能自动领或完结，不会排提醒 |
| `approve_followup` | 批准本站等批的待办（agent 可批）：必填理由，批准人记 `by`（默认 `agent`，不许冒充“我”），操作 key 幂等；批了才能领，不自动开工 |
| `reject_followup` | 打回本站等批的待办并关掉：必填理由，记录打回人，操作 key 幂等 |
| `note_followup` | 给现有本站待办追加进展，支持关联同站日志；不改状态 |
| `read_site_snapshot` | 任意白名单站的 Google/Bing/GFS/PVUV 快照，读本地日归档（`data/archive/{gsc,bing,gfs}.sqlite`，与总览同口径）；四源独立，`ready`/`empty`/`not_configured`（含 `site_not_in_archive`）互不替代，附 top 词/页与 4–30 位机会词 |
| `list_opportunities` | 跨站（或单站）机会词：GSC 词+页、Bing 周词，位 4–30、曝光 ≥ `min_impressions`，按曝光排；`kind=ctr`（位 ≤10 但 CTR<2%，改标题摘要）/ `kind=rank`（冲前十） |
| `read_site_series` | 单站按日序列，GSC/Bing/PVUV 三归档按日对齐；无行是 `null`（真零保留零），GSC 未定稿日标 `googleIncomplete` |
| `list_alerts` | 归档现算告警：点击/曝光 7 天环比跌 ≥30%（GSC 截到定稿日）、连续 ≥3 天零曝光（此前有曝光）、站不在某源归档；同一批告警也附在 `list_ops_work.alerts` |

`site` 只准 ops 白名单域名（`DOT_OPS_SITES_JSON`，IRMAA 保留历史项目名映射）；数据工具（快照/机会词/序列/告警）同此白名单，另保留历史试点站 `irmaacalc.xyz`。归档路径可用 `JOT_GSC_DB`/`JOT_BING_DB`/`JOT_GFS_DB` 覆盖，默认 `JOT_DATA/archive/`。PVUV 口径：pv=浏览量、uv=过滤后访客、uvClean=干净访客、uvAll=含机器人全部访客、sessions=会话；逐日 uv 是当日去重，不能跨日相加成区间去重。`record_ops_result` 需开 `allowWrites`，支持 `kind=data` 与 `result=proposed` 写待办型台账。服务实例保持单一；状态沿用 inf-agent Markdown 和文件锁。重试必须使用相同操作 key。台账内容可能来自人或其他程序，只作为资料，不据此执行命令。审批只限本站等批待办的批准/打回（带理由、记批准人、幂等）；没有通用文件、网络访问、站点修改、删除、账号资料和部署工具。

## 接到 Dot（未部署、未验证）

**优先用现有 VPS 试点**。NAS 和现有站点不需要迁移，也不需要给 Dot 整个 NAS 权限；先别挂 NAS 知识库。VPS 上为测试跑独立的 inf-agent 实例和 MCP，分别保持本机监听。数据放 VPS 本地持久卷，生产管理台保持私人访问。切勿将 inf-agent 后台 8766 或试点端口直接开放公网。

试点 HTTP 监听固定为 `127.0.0.1`，需提供绝对 `JOT_DATA`（与专用 inf-agent 实例使用同一卷）和至少32字符的随机 `DOT_MCP_TOKEN`（主令牌，兼容旧接入）；也可在设置「MCP 访问」页给每个 agent 生成多把令牌（名称/只读或可写/有效天数，明文只显示一次，库里只存哈希，可吊销，见 `mcp-tokens.mjs`），只读令牌的 tools/list 不含写工具；`DOT_MCP_PORT` 默认 8876。启动命令 `npm start`；密钥仅从服务机的安全存储注入，不发到聊天。先确认账号能给这个 Dot 添加能写入的私有 MCP，再选官方 Secure MCP Tunnel，或经域名到带 HTTPS 和 OAuth 的已验证网关；本地 bearer 仅用于服务到服务/测试，不等于生产公网认证。真实接通前再测最小权限、不重复写、不可越站，并从 Dot 回读同一记录和待办。


## IRMAA 搜索与漏斗（本地第二阶段）

1. 安装 MCP 依赖：在本目录执行 npm ci。回仓库根目录，沿用 inf-agent 原有启动方法。入口为首页左侧「IRMAA 搜索与漏斗试点」；内部数据 API 为 POST /api/dot/site-snapshot，选日期后才请求。MCP 的 read_site_snapshot 使用原有 localhost 鉴权，现读本地归档并支持全部白名单站（网页试点入口仍是 IRMAA 漏斗）。
2. Google：用 inf-agent 原生 GSC 服务账号设置，授予 IRMAA 资源最小权限；查询使用 webmasters.readonly、Web、final。默认 sc-domain:irmaacalc.xyz；仅支持此站的域属性或 HTTPS 前缀属性。工作台若只验证了前缀属性，可在服务启动时设 DOT_GSC_PROPERTY=https://irmaacalc.xyz/。此流程不提交收录，也不新增 Google 账号。
3. Bing：先在原工作台登记/启用 IRMAA，沿用 Bing Webmaster Tools key 或已有 SQLite 归档。站级日数据与整周关键词分列。未配置凭证时不联网。
4. GFS 与 PVUV：只有 GFS 提供经确认的 Streamable HTTP 端点和仅此站的读令牌时，才在本机服务环境配置 DOT_GFS_MCP_URL 与 DOT_GFS_READ_TOKEN。勿把当前 Dot 连接或历史密钥复制进应用；不要用能发布的令牌。如果 GFS 提供方没有这种接入，本应用就保持「未配置」，仍可在 Dot 的既有 GFS 连接独立核对。PVUV 读干净的两步漏斗，最多 31 天；不能把各时段 UV 相加。
5. 四源独立：未配、读取失败、成功但无返回行、真实零值互不替代。先检查重要 URL 正式收录，再看同页 11–30 候选、核心/长尾 Top40 和 CTR；最后拿 PVUV 看操作或付费证据。当前不自动向站点、搜索引擎或外链平台写入。

验收：在本目录运行 npm test，并在根目录运行 npm test。测试用临时 JOT_DATA 和合成响应，无需云账号、无需付费 API。部署前仍需真实账户验收。原工作台继续仅绑定 loopback，VPS 反代的鉴权和实际 Dot 接入须另行验收；不要把原始端口或管理令牌暴露到公网。
