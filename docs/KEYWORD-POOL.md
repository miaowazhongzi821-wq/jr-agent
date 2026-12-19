# 新词情报池（Keyword Pool）运维与集成说明

## 1. 功能定位与边界

- **独立非绑定存储**：数据独立保存于 `JOT_DATA/keyword-pool.json`（`dataFormat: 1`），不写入既有站点待办卡或 `ops-ledger`，新词无需绑定现有站点即可入池流转。
- **未授权默认关闭**：MCP 端仅依据 `mcp-tokens.sqlite` 认证返回的 `principal.id` 精确匹配环境变量 `DOT_MCP_ACTOR_MAP`；未显式映射的令牌（包含旧单令牌 `DOT_MCP_TOKEN`）**默认不注册任何新词池工具**。
- **人类最终裁决**：`decideKeyword` 仅对本地 Web UI（`#/keywords`，受 GFS 模式、同源 Origin/Fetch-Site 与认证保护）开放，**不向任何 MCP 暴露终审裁决工具**；批准独立建站或挂靠现有站仅更新情报池状态，不自动购买域名、不自动建站、不修改线上 SEO 页面。

## 2. 三方协作角色与状态机

| 角色 (`role`) | 允许的 MCP 工具 | 状态机职责 |
|---|---|---|
| `dun` | `list_keyword_pool`, `discover_keyword` | 提交英文新词线索（`discovered` → 待 `huangdou`），禁止自审。 |
| `huangdou` | `list_keyword_pool`, `claim_keyword`, `append_keyword_evidence`, `review_keyword` | 领取 `discovered`/`needs_evidence`/`seo_review`，补齐 HTTPS 证据与指标（`a_fresh` 需 `new_pages_90d >= 6`、`rd_0_5_count >= 6`、`fresh_low_rd_count >= 6` 三者全满足；`b_aged` 需 `niche_site_age_days >= 180`），交 `landun` 实测（`pass_to_qa`）或建议淘汰（`reject_candidate` → `owner_review`）。 |
| `landun` | `list_keyword_pool`, `claim_keyword`, `append_keyword_evidence`, `review_keyword` | 领取 `product_qa` 做产品与竞品实测，提交 `to_owner` / `reject_candidate`（交 `owner_review`）或 `need_more_evidence`（退回 `huangdou`），不得篡改 `seo_class`。 |
| `antigravity` | `list_keyword_pool`（或任意 `read` 权限令牌） | 仅可读取脱敏列表，无写入权限。 |
| `owner`（仅 Web UI） | `GET/POST /api/inf/keywords`（`discover` / `decide`） | 仅在 `owner_review` 阶段执行 `approve_new_site` / `attach_existing`（校验白名单）/ `reject`；终态支持 `reopen`（保留 `decision_history` 并重置本轮复核状态）。 |

## 3. 激活与配置（`DOT_MCP_ACTOR_MAP`）

1. 在 inf-agent 网页设置中为各智能体签发独立 MCP 令牌，从令牌列表复制各自的 **Token ID（UUID，非令牌明文）**。
2. 编辑绑定前须经站长授权，在部署环境或 `compose` 环境变量中设置 `DOT_MCP_ACTOR_MAP`（默认留空即关闭；若已有其他任务使用此变量，合并新增映射即可）：

```env
DOT_MCP_ACTOR_MAP={"<dun-token-uuid>":"dun","<huangdou-token-uuid>":"huangdou","<landun-token-uuid>":"landun"}
```

3. 重启 `mcp` 服务生效。`compose.yaml` 中 `mcp` 服务已支持透传 `DOT_MCP_ACTOR_MAP`（默认空字符串）。

## 4. 回滚方式

- **撤回本次池绑定**：从 `DOT_MCP_ACTOR_MAP` 中仅还原修改前设置或移除本次新增的映射条目并重启 `mcp` 服务（切勿误删其他任务共用的既有映射）。
- **版本回滚**：按 `docs/SYSTEM-UPDATE.md` 与 `docs/ops/relay-updater.md` 回退到上一稳定镜像标签；`JOT_DATA/keyword-pool.json` 为独立 JSON 文件，不影响原有任务卡与站点台账。
