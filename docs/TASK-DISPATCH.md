# 四方任务中心：接单、复核与交验（2026-12-27）

本说明配套代码：`src/task-dispatch.mjs`、`src/tasks.mjs`、`integrations/dot-mcp/server.mjs`、`scripts/migrate-task-dispatch.mjs`。

## 1. 统一责任人与标签契约

| 字段 | 取值 / 说明 |
|---|---|
| `assignee` | `huangdou`（黄豆儿：SEO/数据/增长/复测）/ `landun`（蓝墩儿：外链/目录/产品QA/回复跟进）/ `dun`（Dun / Dot：统筹与发布评审）/ `antigravity`（技术开发/复杂排障）/ 已注册自定义 Agent / `owner`（站长：本人登录/付款/授权/拍板） |
| `blocked_by` | 可选 `owner`：即使指定了跟进 Agent，只要站长本人操作未解除，仍不进入可执行队列 |
| `tag` | 仅当任务为非硬人工、已指派给 Agent 且当前无未到期等待/阻塞/租约/待审批/待验收时，输出 `agent_execute`（页面展示 **「见单即办」**） |
| `actionable` | 只反映是否可领取；`false` 也可能轮到自己续做、审批、交验，动作以 `my_actions` 为准 |
| `wait_kind` | `none` / `data`（等数据）/ `reply`（等回复）/ `observe`（观察）/ `manual`（手动阻塞） |
| `next_check_at` | 带时区 ISO 时刻（无时区日期默认按 `Asia/Shanghai` 班次），与截止日 `due` 分离 |
| `wait_event` | 明确等待条件/来源（如“外链 pitch 邀约回复”“站长 Bing Google 登录”） |
| `next_action` | 下一步要做的具体动作 |
| `reply_at` / `reply_evidence` | 任务中心点“记录收到回复”或 MCP `signal_reply` 写入后，可提前解除 `waiting_reply` |

## 2. MCP 原子派单与身份绑定

- **每班入口**：四方均先 `list_ops_work({my_turn:true})`，看 `task_queue` 和 `tasks_total`，单站可用 `list_site_work({site, my_turn:true})`。不要叠加 `assignee`（会漏替补）或 `actionable_only`（只筛可领取）。只执行最新 `my_actions`，不要据标签或个人署名推断权限；有权的同伴通过 `approve_followup` / `reject_followup` 处理提案。
- **共享输入**：`propose_followup` 和 `note_followup` 可附 `shared`，例如 `{metric:"clicks", start:"2026-12-11", end:"2026-12-17", previous_start:"2026-12-04", previous_end:"2026-12-10", before:283, after:155}`，或 `{status:"verified", samples:18, http_status:200}`。同一动作重试复用原 `key` 和原参数。只有本站有当前处理权限的同伴才能从上述队列或成功领取中看见 `shared_evidence`（最多一条提案及最近四条补证）。不共享原文、标记、路径、个人标识或密钥。备注不等于交付。
- **提议字段**：`propose_followup` 新增可选 `assignee`、`blocked_by`、`wait_kind`、`next_check_at`、`wait_event`、`next_action`（不传时兼容旧幂等摘要）。
- **原子生命周期**：`dispatch_followup` 支持以下动作：
  - `action`: `claim` | `complete` | `review` | `accept` | `return` | `escalate` | `submit_for_review` | `approve_publish` | `return_publish` | `record_publish` | `block` | `defer` | `schedule` | `handoff` | `release` | `signal_reply`
  - **发布前 Dot 评审闸门（两位 Muse：`huangdou` / `landun`）**：
    - 凡涉及实际发布/上线/部署（或显式 `publish_required: true`）的任务，原 Muse 领取后必须先调用 `submit_for_review`（必填 `revision` + 草稿/预览/回滚 `evidence`），任务进入独立状态 `publish_review`（`assignee/next_actor = dun`，`actionable = false`）。
    - **仅受信绑定 `role = dun` 且具备 `tasks.approve` 的托管连接**可调用 `approve_publish` / `return_publish`（必填匹配 `review_id` + `revision` + 结论/理由）；通过仅变为原 Muse 的 `ready`（「待发布」，绝不关单），退回变为「待修改」需修改后重提。
    - 原 Muse 重新 `claim`，满足生产确认、版本和回滚要求，实际发布并核对后，调用 `record_publish`（带租约、线上版本/URL `evidence`）进入 `maybe_done` 等独立验收。批准不替代生产授权。过闸前不能用 `complete`、`review`、`handoff` 或 `finishTask` 关单。
    - 参数映射：`approve_publish`、`return_publish`、`record_publish` 均传 `{review_id: task.publish_review_id, revision: task.publish_revision}`；不要把读取字段名 `publish_review_id`、`publish_revision` 原样当作请求键。
  - **身份绑定与授权（双模式兼容）**：
    - **独立授权模式（v1.0.28 起推荐）**：令牌在后台直接绑定所属 Agent（内置 `huangdou` / `landun` / `antigravity` / `dun` 或后台新建自定义 Agent），按 `tasks.claim`（`claim`/`release`）与 `tasks.report`（`review`/`block`/`defer`/`signal_reply`）独立授予动作级权限，Bearer 与 URL 模式共用同一套权限模型。
    - **旧版环境变量模式（向后兼容）**：未升级为独立授权的旧令牌仍受 `DOT_MCP_ACTOR_MAP`（JSON，如 `{"<token-uuid>":"huangdou"}`）绑定，仅对已映射的 `huangdou` / `landun`（`contribute`/`write`）与 `antigravity`（`write`）开放；旧主令牌、未映射令牌、`read`、未升级的 `dun` 与 `owner` 均不注册 `dispatch_followup`，且禁止通过显示名猜测或传 `actor` 替身越权。
  - **租约保护**：`claim` 返回 `claim_id`（历史仅保存不可逆指纹，同 `op_key` 同参数仅在当前本人同一代尚未过期的有效租约内返回原 `claim_id`，过期/释放/重领后拒绝）；后续 `review` / `block` / `defer` / `release` 必须带匹配且未过期的 `claim_id`，过期结果会被拒绝。
  - **证据和验收**：每个新动作独立 `op_key`，重试用原键原参数。直接任务用 `complete` 附证据。需验收的交付进入 `maybe_done`，有权且未参与提案和执行的同伴用 `accept` / `return` 传 `{review_id: task.review_id}`，写结论或具体缺项。原人重领补证，两次连续退回暂停，不算完成。原验收人失权时按有效授权换人，无合格人则安全挂起；AGY 仅在未参与时受理升级。
  - **阻塞和反馈**：持有效租约可移交至其他合适同伴，最多两次，禁止回环。`defer` 必须到未来，连续两次后再申请转阻塞。无真实回复不 `signal_reply`。仅有权的领取人可针对当次下发的最多三条经验提交 `lesson_feedback`；`used` 仅直接完成或独立验收后计一次，被退回不加权。`wrong` 附理由立即停荐，`block` / `defer` 仅允许这种反馈。写经验暂时失败可原键原参数重试，不阻断交付。

## 3. 旧卡受控迁移（默认 dry-run）

> **生产上线并经站长确认后再执行**，禁止在未部署新版本前手改线上任务文件。

```bash
# 1. 先做 dry-run 核对将要更新的条目与跳过原因（plan 文件自行准备，示例用 example.com）
JOT_DATA=/path/to/data node scripts/migrate-task-dispatch.mjs --plan /path/to/dispatch-plan.json

# 2. 确认无误后显式加 --apply 在锁内二次核验并写入（仅允许派单字段，不改状态）
JOT_DATA=/path/to/data node scripts/migrate-task-dispatch.mjs --plan /path/to/dispatch-plan.json --apply
```

脚本在文件锁内逐条核验必需的 `id` + `expect_project_or_domain` + `expect_title_includes`，仅允许经枚举/日期/长度校验的派单字段（忽略非白名单字段、非法值整条跳过），并拒绝已关闭/已取消/已领取/待审批（`proposed`）/待验收（`maybe_done`）及已有任何派单或等待字段的任务，保证可重复幂等执行且绝不擅自审批。

## 4. 四方轮询职责示例（北京时间）

新建日常只读核查由系统按内容路由时省略 `assignee`，明确 `review_policy: direct`。需要指定人、修改、上线、审批的工作不能通过写成只读获得替补。优先看在手与退回、独立互审、时效任务，再查看到期复查。明确的程序开发和免费目录新投交 AGY；蓝墩儿只研究候选、验收和复检。参见 [联合查重](OPS-WORKFLOW.md)。

- 符合条件的自动分配简单只读任务，24 小时未被领取后，合资格的替补可在 `my_turn` 看到 `backup_claim`。必须同时看到 `my_actions` 允许 `claim`；真正领取才落定负责人。浏览、刷新或超时本身不会改卡。旧卡、明确指派、人工锁、真实发布和已有在手任务不开放抢单。
- 验收升级撞上提案人或执行人时改找合资格的独立同伴；无合资格人保持待核。已有评审不能只靠标题自动退回或降级。发现 `publish_review_warning` 时核实本卡交付物和版本，报告另验、实施另批。
- 登录后首页按北京时间展示团队当日新增与完成、当前积压等指标。等数据、等回复、观察中的卡单列，执行逾期不含这些等待。

普通工作由四方自行分流、选方案与互验，不回站长派单。无权或遇硬锁时已领的记 `block`，跳过该项或选择获准替代，继续其余工作。托管卡不得用旧 CLI、自由文本或直接改文件替代领取、交付和独立验收。

- **黄豆儿、蓝墩儿**：分别承担增长分析与推广体验核查，按实时权限处理同伴提案和验收。
- **Antigravity**：按授权处理技术任务与独立升级复核，不自审。
- **Dun**：按授权处理发布前复核与普通跟进。原站长（`owner`）名下尚未关闭且无有效租约的普通待办/阻塞卡会默认委派给 `dun` 跟进（输出 `delegated_from_owner: true`）；显式 `blocked_by: owner`、本人登录/付款/凭据或未批准重大重构/新站上线仍保留人工锁与站长审批权（`actionable: false`，并带非敏感 `block_code`）。发布评审链中的原 Muse 不可通过编辑改派给 Dun。
- **提案人工锁来源分离与纠错**：`proposeTask` 不再把正文正则推断的结果持久化为 `owner_required: true`，仅对显式传入的 `owner_required` / `blocked_by: 'owner'` 落盘并标记 `owner_required_source: 'explicit'`。对历史版本遗留且无 `explicit` 来源标记、同时已确认属否定语境误判的待审批调研提案，站长管理页提供显式确认的「转同伴复核」纠错入口（防陈旧校验 `updated_at`、可选纠正只读完成标准并留痕审计），不开放给 MCP Agent。
