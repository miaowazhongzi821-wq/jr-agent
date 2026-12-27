# 昨日成果：私有首页和本站长飞书

这是接入说明，不是已上线或已送达的记录。**先批准变更、核定版本和回退点，再做一次实际收件验收；最后才启用自动投递。** 禁止在服务器上部署飞书配置、复制个人凭据或再开一套调度。

## 服务器：用现有宿主生成一份成稿

- 发布前记录实际运行的 `ui`、`mcp` 镜像版本和摘要、当前末尾覆盖文件、已有配置的私有备份、数据卷备份与已验证的回退镜像；核对目标发布提交、目标镜像摘要和工作站代码一致。未核实或未获准则停。回退不能把文档中的示例当成生产版本。
- 两个服务共享原有私有 `JOT_DATA` 卷（Linux 数据目录 `0700`、账本 `0600`），使用同一组已有工作区运营站点（有效 `DOT_OPS_SITES_JSON`，不可为空）。`ui` 必须启用正式登录、`JOT_WORKSPACE_MODE=gfs`，且只有它保留 `JOT_OPS_HOST_PROCESS=1`。不要另开 `ops-scheduler` 或定时调用写稿接口。`GET /api/inf/daily` 只对已登录同源工作区可用，关闭登录也拒绝；未定稿返回 `{"status":"not_ready"}`。
- `compose.yaml` 不自动透传日报变量。普通 Compose 可将下面**示例**作为受控覆盖片段；先将两个值替换成实际核对的字面量。额外域名与运营站点取并集，无附加域名可填空串；项目只列短名，不放路径。**当前 Relay 生产**应将相同的键增量合入已登记的 `compose.loginfix.yaml` 中两个服务各自的 `environment`，保留原有配置、只读文件挂载、`mcp.env` 和镜像项，不覆盖整个文件。沿用 [Relay 顺序与恢复要求](relay-updater.md)：基础 `compose.yaml → compose.override.yaml → compose.update.yaml → compose.loginfix.yaml`，最后才是原 `current-image.compose.json`，不追加第六个文件。单文件绑定要确保挂载端看到相同内容。

```yaml
services:
  ui:
    environment:
      JOT_DAILY_DOMAINS: "extra.example.org"
      JOT_DAILY_PROJECTS: "work"
  mcp:
    environment:
      JOT_DAILY_DOMAINS: "extra.example.org"
      JOT_DAILY_PROJECTS: "work"
```

按获批发布流程重建 `ui` 和 `mcp`，Relay 还需重建 `ui-relay` 并核对网络命名空间、健康状态和 `/healthz`。只比对运行中两端的上述非敏感值、实际站点范围和私有卷，勿打印完整环境、凭据或配置。范围变更后原范围的定稿不能继续读，不要通过清空账本强行再生成。

## Windows 本机：单实例、手动授权

使用可信安装的 Node.js 24、`@larksuite/cli` 的 Windows npm 标准入口，以及站长本人的 Windows 账号。每次投递前核对 `jacob` 的机器人身份、验证结果、应用 ID 与用户 Open ID 的本机绑定；不需要用户身份登录，不允许从参数指定收件人。确认机器人可私信本人并具 `im:message:send_as_bot`。首次绑定须在本机独立核对应用和本人 Open ID，不能仅凭昵称。身份不符、权限不足、出现确认门禁均停，不加跳过确认的参数。

使用专用托管 Bearer 身份，只显式授予 `daily.write`、`daily.read`。不要用主令牌、历史预设或 URL 令牌。在已批准的本机受保护进程环境注入 `JOT_DAILY_TOKEN`，不要写进命令、仓库、日志或截图。以下仅示意非敏感配置，按真实范围替换：

```powershell
$env:JOT_DAILY_MCP_URL = 'https://<已核对的私有入口>/mcp'
$env:JOT_DAILY_SEO_ROOT = 'D:\project\sea\seo'
$env:JOT_DAILY_DOMAINS = 'site.example.org,extra.example.org'
$env:JOT_DAILY_PROJECT_PATHS = '{"work":"D:/project/sea/seo/projects/work"}'
```

本机域名必须是**完整并集**，项目映射的键与服务端短名一致，值为本机仓库绝对路径，仅用于采集；不上传原文件或 Git 日志。不要在两台设备、两个系统账号或两个独立状态目录并行运行。

1. 明确批准后，先从**独立于待配对 CLI 的可信渠道**取得 `jacob` 的 App ID 与本人在该应用下的 Open ID。缺任一值就停止；不可依赖姓名或把待验证 CLI 自报的值当成独立证明。本人在受保护的交互终端执行 `node scripts/deliver-daily.mjs --pair`，按两次无回显提示输入，不经命令行、环境变量、重定向或聊天传递。两值逐项匹配已验证的机器人上下文才写入一次绑定指纹；输入值不作为投递目标，不记录原值。旧版仅靠姓名建立的绑定不再生效，不可覆盖重绑。不带参数只显示用法。
2. 北京时间 09:00 后，先用已登录的 GFS 首页核对昨日正式稿，明确接收人为本人、发送身份为 `jacob` 机器人、内容为同日正式稿。`node scripts/deliver-daily.mjs --dry-run` 只预览调用，不记录送达、不输出正文或个人 ID。
3. **实际发送须经明确确认**：仅执行一次 `node scripts/deliver-daily.mjs --send-once`。本人私信确实收到，且正文与同日首页逐字相同，才算交付。`--status` 可查当前应投递日期的本机状态；`sent` 只代表收到有效消息 ID，不代替真人收件核对。预览、排队、命令启动、服务健康均不算送达。
4. 实际验收通过且自动发送获准后，才由唯一一个本机进程执行 `node scripts/deliver-daily.mjs --service`（前台运行，Ctrl+C 停止，不安装任务）。同一进程北京时间 08:50 至 09:00 前同步事实，09:00 起读取服务端成稿。仅在未就绪、网络超时、限流或服务端暂时不可用时按分钟重读；中断恢复仅处理今天应投递的昨天，不补历史。缺少材料按部分覆盖同步；若跨 09:00 收到封稿拒写（`sync_closed`），下一轮仍读取正式稿，不补写、不改稿。本机离线不影响首页。

## 故障与回退

- `confirmation_required`（退出码 10）：飞书要求对高风险写操作明确确认。操作为 `jacob` 机器人向已绑定本人私信当日应发的昨日成稿。停服后由站长核对操作风险、身份、范围和实际收件情况；不得自动追加确认参数或尝试再次发送。
- `permission_denied`、`identity_mismatch`、`cli_failure`：飞书权限、机器人或收件身份不符，或无法判定的 CLI 故障，均停止服务并返回非零状态。上述原因与确认门禁都**单独持久化**，`--status` 会提示原因；重启或跨日也不会再同步、读取或投递。`mcp_denied`、`mcp_failure`、`worker_failure` 分别提示日报授权不足、地址/响应异常或本机配置与数据错误，也会停服。不可使用其他账号或降低权限检查来恢复。
- **仅限非确认门禁类故障**：经明确批准并核实故障已修复后，本人可在原设备交互执行 `node scripts/deliver-daily.mjs --recover`，重新核验原 v2 绑定（同一已验证的机器人、同一对独立取得的 App ID 和 Open ID，无回显）。仅解除非确认类停服，不改绑定、`pending` 或 `sent`，也不投递或自启；核查状态后按原授权单独启动。`confirmation_required` 不允许这样恢复：须按官方协议明确确认并另行审查，脚本不提供放行途径。
- `blocked`：配置、日期或身份检查未满足条件。`not_ready` 表示尚无可读成稿；`waiting` 表示还未到时间。`unavailable` 时核查工作站环境和网络，已识别的暂时性飞书网络故障可在发送前重试，已占位则不能重发。`preview` 不是送达。
- `%LOCALAPPDATA%\InfAgent\daily\delivery.sqlite` 仅存绑定指纹、日期、消息回执 ID 及固定停服原因码。限制为本机本人可读写，迁移时先停进程并完整备份，保留最新记录。`worker.sqlite` 只用于进程互斥。飞书日期键幂等仅一小时，禁止通过删库、换账号、另起一份脚本或恢复旧状态来重试。
- `pending`：已先持久占位但没有可靠成功回执，含超时、中途退出和未知结果。先人工核对飞书会话与受保护的回执；不自动重发，也不把未确认写成成功。任何人工补救须另获确认。
- 回退先停本机服务，保留投递库和私有归档；按获批流程恢复预先记录的配置和镜像摘要，保持覆盖文件顺序，重建两端及 Relay 并复核健康、登录保护。不在回退时恢复旧业务卷、重新发送或重新配对；必要时由授权人单独吊销专用令牌。
