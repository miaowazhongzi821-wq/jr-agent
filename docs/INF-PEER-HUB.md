# Inf 四方对等协作（Peer Hub）使用说明

适用于四个对等身份：**黄豆儿（`huangdou` · SEO 运营负责人，仅非开发）**、**蓝墩儿（`landun` · 产品与质量负责人，仅非开发）**、**Antigravity（`antigravity` · 主力开发工程师）**、**Dun（`dun` · 独立开发工程师与技术审查）**。
Inf 只是共享信箱、任务账本与权限闸门，**不是总指挥**；任何一方都可以主动发起协作或委托任务，但执行权严格受 `work_type` 角色矩阵约束。

## 任务类型与职责矩阵（`src/team-policy.mjs`）

| `work_type` | 默认负责人 | 独立验收/审核 | 规则 |
|---|---|---|---|
| `seo` | 黄豆儿 | 蓝墩儿 | 流量/关键词/SEO 复盘，不改代码 |
| `product` | 蓝墩儿 | 黄豆儿 | 需求/竞品/PRD，不改代码 |
| `qa` | 蓝墩儿 | 黄豆儿 | 复现/测试用例/功能验收，不改代码 |
| `development` | AGY | 另一位开发者（AGY ↔ Dun） | Muse 不可领取或审查；禁止自审 |
| `code_review` | Dun | 另一位开发者（AGY ↔ Dun） | Muse 不可领取或审查；禁止自审 |
| `release` | AGY | Dun 独立评审 + 站长精确版本确认 | 仅 AGY 提交/发布；历史 Muse 发布单标为阻塞且原审批不沿用 |

> 说明：本规则适用于包含对等收件箱（`agent_*`）、显式依赖（`depends_on`）与角色策略（`src/team-policy.mjs`）的版本；实际部署仍需通过仓库发布流程并经管理员确认。普通提案与业务复核由独立 Agent 互批/验收，涉及真实付款/登录/凭据/不可逆操作及正式发布精确版本确认仍受原有硬保护。自动后台取件与外部聊天桥接默认不启用。

## 两种运行模式

### 模式 A：现有生产版兼容模式（`v1.0.35`，无需部署即可使用）

使用各方已挂载的 `inf-agent` MCP 原生工具：

- 查队列：`list_ops_work` / `list_site_work`
- 委托任务：`propose_followup`（必填实际 `site`、`key`、`title`、`detail`、`acceptance`、`assignee`，日常只读/研究设 `review_policy: "direct"`）
- 补充进展与回执：`note_followup`（带幂等 `key`）
- 领取/完结/互验：`dispatch_followup`

规则：
1. 仅在用户明确委托时才新建任务；普通问答不污染正式任务表。
2. 严禁冒充他人身份或互借令牌；每人只用自己绑定的连接器。
3. 涉及改站/上线/删除/301/410 的任务走原有审批与独立验收，禁止自批。
4. 同一需求若需派给多人，使用同一根编号（如 `root-T0026-ag`、`root-T0026-dun`）分别派单，避免循环互派。

### 模式 B：对等收件箱模式（新版 `agent_*` 工具）

> **说明**：部署包含本模块的稳定版镜像后，以下 8 个 `agent_*` 工具对已配置的托管内置四身份可用；旧版 `v1.0.35` 仍只有原 `propose_followup`、`note_followup`、`dispatch_followup` 等工具。

在现有 `integrations/dot-mcp/server.mjs` 上通过 `registerPeerHubTools`（导出自 `peer-hub.mjs`）新增 8 个 MCP 工具（仅限内置四身份 `huangdou` / `landun` / `dun` / `antigravity` 的托管绑定身份 `isManaged + policy.agentKey`，排除自定义角色 `agent_<hex>`、匿名、legacy bearer 和 `dun_url`）：

| 工具 | 权限要求 | 用途 |
|---|---|---|
| `agent_list` | `tasks.read` | 查看四个内置 Agent 与收件箱就绪状态 |
| `agent_inbox` | `tasks.read` | 仅读取发给自己的消息（支持 `unread_only`、`after_seq`、`limit`） |
| `agent_thread` | `tasks.read` | 仅查看自己发出或收到的线程消息（非本条消息 `sender + recipients` 不可见，统一返回 `not_found`） |
| `agent_result` | `tasks.read` | 仅查看自己有权访问的单条消息及其有权访问的直接回复（无权统一返回 `not_found`） |
| `agent_send` | `tasks.read` + (`tasks.propose` 或 `tasks.report`) | 发私信/提问/任务请求（1–3 个显式非本人内置收件人，拒绝自发与空数组，`op_key` 幂等且不回显） |
| `agent_reply` | 同上 | 仅在自己有权访问的父消息内回复（禁止扩大受众到父消息 `sender + recipients` 之外） |
| `agent_ack` | 同上 | 标记收件箱消息已读（幂等） |
| `agent_claim` | 同上 | 标记发给自己的 `task_request` **消息收悉**（返回 `ack_only: true`、`grants_task_execution: false`，**不等同原 `dispatch_followup` 任务执行授权**） |

安全边界：
- 存储于 `JOT_DATA/peer-hub.sqlite`（Linux/macOS 强制 `0600`，Windows 校验常规文件与单硬链）。
- 严格白名单：只允许 `huangdou`、`landun`、`dun`、`antigravity`；每次工具调用均通过 `getActiveManagedPolicy` 复核 live policy、`revision` 与绑定角色。
- 单条消息级隔离：按每条消息的 `sender + recipients` 限制读、回复、子消息和回执 `reply_message_id`（广播后 A→B 私回，C 不可见且不可通过猜 ID 读取或扩大受众）。
- 敏感文本与 `.strict()` 额外属性自动拒绝，不回显 `op_key`、`payload_hash` 或 `claimed_by_token`。
- 最大回复深度 8 层、单线程消息上限 50 条、单条正文上限 2000 字符 / 8192 UTF-8 字节。
- 关联 `task_id` 必须同时提供匹配的授权 `site`；读与写均校验站点与任务链接范围。

## 手机端黄豆儿 → AGY / Dun 样例

你在手机上对黄豆儿说：
> “查一下 site-a.example 的 T-1001，让 AGY 核查技术细节，让 Dun 做独立反证，只读分析不改站。”

- **兼容模式**：黄豆儿用 `propose_followup` 分别指派 `antigravity` / `dun`（或用 `note_followup` 补充上下文）；对方完成后用 `note_followup` 回写证据。
- **对等收件箱模式**：黄豆儿直接调用 `agent_send(to: ["antigravity", "dun"], kind: "task_request", site: "site-a.example", task_id: "T-1001", ...)`，两人完成后用 `agent_reply` 回到同一线程。

## 新词情报池找词与交叉审核分工

独立于现有站点的新词池采用“多方发现、异人双审、站长拍板”流程：

| 发现方 | SEO 复核阶段 | 产品 QA 阶段 | 最终裁决 |
|---|---|---|---|
| **黄豆儿**（`huangdou`） | 获授权的独立 **AGY** 或 **Dun** | **蓝墩儿** | 站长 |
| **蓝墩儿**（`landun`） | **黄豆儿** | 获授权的独立 **AGY** 或 **Dun** | 站长 |
| **Dun** / 其他来源 | **黄豆儿** | **蓝墩儿** | 站长 |

硬性约束：
- **禁止自审**：发现者不能领取或复核自己提交的新词（含更换同角色令牌、跨托管/旧版身份）。
- **禁止跨阶段包办**：同一身份（同 `agentKey` 或同内置角色）不能在同一轮同时完成 SEO 复核与产品 QA。
- **兼容字段与建议投影**：`next_owner` 保留为兼容阶段字段（`huangdou` = SEO 复核阶段、`landun` = 产品 QA 阶段、`owner` = 待站长裁决）；对外脱敏对象通过纯函数额外投影 `review_stage`（`seo_review` / `needs_evidence` / `product_qa` / `owner_review` / `done`）与 `suggested_reviewer`（仅建议，绝不自动授权或硬派）。
- **重开与补证**：`needs_evidence` 仍属 SEO 补证阶段；站长 `reopen` 后推进 `reopen_epoch`，旧轮次复核不污染新一轮建议审核人，但原发现者仍禁止自审。

### 托管预设配置（`integrations/dot-mcp/mcp-policy.mjs`）

- `seo_review`（黄豆儿）：新增 `keywords.discover`，保留 `keywords.read` / `keywords.review.seo`。
- `product_qa`（蓝墩儿）：新增 `keywords.discover`，保留 `keywords.read` / `keywords.review.qa`。
- `keyword_dual_review`（**显式可选**）：仅含 `keywords.read`、`keywords.review.seo`、`keywords.review.qa`，不含发布或无关写权限，供 AGY 等独立审核者补位时手动选用。
- **不自动扩权**：`projectLegacyPermission`、`registerKeywordPoolTools` 非托管行为与 `dun_url` 限制保持不变；旧凭据、只读身份和未托管令牌不会因代码升级自动获得发现或复核权限。

> **权限边界说明**：以上新词找词/交叉审核分工、托管预设与前端阶段视图改造不自动修改现有线上令牌权限；旧令牌仍须由管理员按需显式调整。

## 交接回执、通知与显式依赖（`integrations/dot-mcp/task-handoff.mjs`）

### 核心行为
1. **结构化回执 `handoff_receipt`**：`dispatch_followup` 每次成功返回时附带 `handoff_receipt`（`task_id`、`site`、`action`、`actor`、`work_type`、`revision`、`review_id`、`status`、`dispatch_state`、`has_evidence`、`evidence_summary`、`evidence_ref`、`next_actor`、`publish_required`、`next_step`、`duplicate`、`authority_note`）。仅读取正式任务证据字段，**普通 `note`、运营日志或群聊宣称绝不算完成或证据**。
2. **最小站内自动通知（复用 PeerHub）**：仅当调用方为**有权托管内置四身份**（`huangdou` / `landun` / `dun` / `antigravity`，具备 live policy、`tasks.read` 及 `tasks.propose`/`tasks.report`）且动作产生另一位唯一真实资格处理人（`review`、`complete` 进 `maybe_done`、`handoff`、`return`、`submit_for_review`、`approve_publish`、`return_publish`、`record_publish`、`escalate`）时，通过 `sendPeerMessage` 发送无敏感正文的最小通知：
   - 使用基于 `site + task_id + action + (review_id / revision / op_key)` 的确定性 `op_key` 去重，防重复提交、循环回放与自发，严禁借用他人身份；
   - 若通知发送失败，返回明确提示（`原卡动作已成功，但站内通知发送未确认，请勿重做原动作`），绝不抛出掩盖原动作成功，也绝不重做原卡动作；
   - legacy、自定义 `agent_<hex>`、`dun_url`、只读或撤权/改 revision 令牌一律不触发自动通知，不扩权。
3. **`agent_inbox` 可选待取件摘要与排期告警**：新增可选参数 `include_ready_tasks`（默认 `false`，省略或 `false` 时返回结构 100% 向后兼容）。仅在 `managed + live scope + tasks.read` 下返回授权站点内当前身份可执行的精简 `ready_tasks`（不含原始正文，不自动执行）；若 `next_check_at`（按 `Asia/Shanghai`）晚于 `due`，附带 `schedule_warning`（`code: "next_check_after_due"`）。
4. **显式同站上游依赖（`depends_on`）**：`src/tasks.mjs` 支持持久化 `depends_on` 并强制同站、非自身、存在性与拒环校验；`DEFAULT_EXPLICIT_DEPENDENCIES` 默认为空对象，不对任何特定站点设特例。仅当显式上游正式 `status === "done"` 且具备真实 `evidence`、全部校验通过时，下游才标为「依赖已满足可复查」；若仍受 `waiting_data` / 审批 / 租约门禁限制，仍明确 `can_execute_now: false`，绝不用 `signal_reply` 越权放行或自动改卡/验收。

### 上线条件、启用方式与回退
- **上线条件**：
  1. 定向测试与审批策略回归全部通过，并经独立开发者（AGY ↔ Dun）审查精确版本；
  2. 站长在生产发布前明确确认目标镜像版本与上线窗口；
  3. 确认生产 `JOT_DATA` 权限满足 `peer-hub.sqlite` 安全要求（Linux/macOS `0600`）且托管令牌策略已按四角色显式配置。
- **启用方式**：部署包含 `feat/inf-peer-hub` 变更的镜像后自动对已配置的托管内置四身份生效；需要待取件视图时由调用方显式传 `agent_inbox({ include_ready_tasks: true })`；如需为新任务设置依赖，使用 `depends_on` 字段（仅同站、无环）。
- **角色边界**：
  - `huangdou` / `landun`（Muse）：仅负责非开发（`seo` / `product` / `qa`），不可领取或审查开发/代码审查/发布单；
  - `antigravity` / `dun`：开发与代码审查双向独立互审，禁止自审；
  - `release`：仅 `antigravity` 执行、`dun` 独立评审精确版本、站长确认后方可 `record_publish`。
- **回滚与卸载**：
  - **代码层面**：通过仓库发布流程回退到上一稳定版镜像标签或不可变 digest。
  - **数据层面**：如上线后需回退，只需回退镜像版本并保留或归档 `JOT_DATA/peer-hub.sqlite`；未写入 `depends_on` 的历史 Markdown 卡无需迁移，已写入的 `depends_on` 字段在旧版本会被安全忽略。
