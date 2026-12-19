# Relay 生产更新助手维护说明

适用场景：生产栈为 `ui` + `mcp` + `ui-relay`（Nginx Unix socket 转发），且存在独立的 `compose.loginfix.yaml`（含 `mcp.env` 引用）和 `current-image.compose.json`。

## 1. Compose 顺序与校验边界

- `JOT_UPDATE_COMPOSE_FILES_JSON` 必须登记 **4 个基础文件**（按实际顺序）：
  1. `<runtime>/compose.yaml`
  2. `<runtime>/compose.override.yaml`
  3. `<runtime>/compose.update.yaml`
  4. `<base>/compose.loginfix.yaml`
- 第 5 个文件 `<state>/current-image.compose.json` 由更新助手作为合法末尾覆盖项识别，**不要写进基础 4 文件列表**。
- `compose.loginfix.yaml` 与其引用的 `mcp.env` 通过**单文件只读 bind** 挂载进更新助手容器（同绝对路径），不挂载整个 `private/` 目录。
- `compose.loginfix.yaml` 内目前仍固定当前版本镜像摘要；更新助手通过最后一个覆盖文件 `current-image.compose.json` 优先覆盖，后续手工维护时也必须保留 `current-image.compose.json` 在最后。

## 2. Relay 健康检查（不冲突登录保护）

当环境变量 `JR_RELAY_SOCKET` 设置为绝对路径时，更新助手自动启用严格 Relay 模式：

- 必须存在运行中的 `mcp` 与 `ui-relay`；
- 校验 `ui-relay` 处于 `healthy`，且 `NetworkMode === container:<当前 UI 完整容器 ID>`；
- 通过 `JR_RELAY_SOCKET` 请求公共只读探活接口 **`GET /healthz`**（不携带 Cookie，不访问需登录的 `/api/system-update`），要求 HTTP `200` 且返回 `{"ok":true}`；
- 停机包含 `ui-relay`；升级与回滚均先重建 `ui` 与 `mcp`，再使用同一 override `--force-recreate ui-relay`，并重新核验网络命名空间与 `/healthz`。

## 3. 完整性校验与只读预检

- `docker/jr-update-relay.sh` 强制校验 `jr-update-host.mjs` 的 `JOT_UPDATE_HOST_SCRIPT_SHA256`（取自已审核的 Git 提交精确字节 SHA-256）；
- 支持 `--check-only` 只读预检模式：以只读方式挂载 `exchange/`，不加锁、不写 `status.json` 或 `terminal-receipt.json`、不消费 `request.json`，输出脱敏 JSON 状态并在异常时返回非零。

## 4. 恢复流程（历史失败回执归档）

1. 先暂停更新定时器（`systemctl stop jr-irmaa-update.timer`），确认无运行中的更新容器、无 `lock`、无待处理 `request.json`。
2. 备份现有 `run.sh`、`runtime/jr-update-host.mjs`、`terminal-receipt.json` 到 `<state>` 下独立 `0700` 目录。
3. 使用候选脚本执行 `--check-only` 预检，确认 `ok: true`、`relayOk: true`、版本与上游一致。
4. 原子安装经 SHA-256 校验的 `jr-update-host.mjs` 与 `run.sh`（保持 root 属主、`0600`/`0700` 权限）。
5. **仅在底层问题已解决后**，将已核实的历史 `failed` 回执原样归档（`mv` 至私有备份目录，不伪造或编辑回执）。
6. 手工运行一次 `systemctl start jr-irmaa-update.service`，核对 `state: idle`、`current === latest`、`canUpgrade: false` 后恢复定时器。
