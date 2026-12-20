# 网页系统更新（VPS / Docker Compose，默认关闭）

入口：原有「设置 → 应用与桌面 → 系统更新」。如有可安装的新版本，原侧栏「设置」出现「新版」。网页显示当前版本、稳定版及简介，管理员确认后才提交请求。推 main 不会更新 VPS。

## 发布端

1. 推送到 **用户自己的 fork** `main` 分支且改动命中运行/构建路径时，**Publish inf-agent stable release** 在全套测试、浏览器回归、Compose 校验和升级回退演练通过后，会自动递增 patch 版本（如 `v1.0.29` → `v1.0.30`）、构建并推送镜像至 `ghcr.io/miaowazhongzi821-wq/jr-agent`，创建稳定 GitHub Release（同 SHA 已发布或 HEAD 已移动时自动跳过，绝不覆盖已有标签）。
2. 如需指定 `vX.Y.Z` 或自定义一行简介，仍可在 GitHub Actions 手动运行 **Publish inf-agent stable release**（`workflow_dispatch`）。推 `main` 只自动发布 GitHub Release 与 GHCR 镜像，**不会自动切换 VPS 生产容器**；生产仍须管理员在设置页确认后升级。
3. 校验失败时不创建 Release。首次使用 GHCR 时，确认包与 fork 关联并允许该工作流写入；VPS 如需鉴权，用专用只读 registry 凭据。不要把凭据放在网页、聊天或源码里。已有标签不会覆盖。
4. 服务器必须能用 HTTPS 访问 GitHub 官方 API 和 GHCR（包括 registry 要求的认证及镜像下载来源）。没发布过稳定版并非故障，页面不会伪造版本。当前只接受数据格式 1、不需要不可逆迁移的发布；要变更数据格式，走另行验证和批准的迁移流程。

## 一次性接入（先建隔离实例演练）

在有备份的前提下，确认原 Compose 项目名、精确且有序的配置文件列表及现有数据卷。**不要重建新卷替换现有数据。** 先用独立项目、端口、数据卷测试。现阶段支持正在运行的 `ui` 以及可选 `mcp`，共用同一个本项目命名卷；其他容器也在读写这个卷时拒绝升级。宿主机需 Docker Engine 与支持 `compose up --wait` 的 Compose v2，建议先验证当前版本。网页必须位于已有认证的 HTTPS 反向代理之后，或仅可信本机回环；`JOT_ADMIN_ORIGIN` 是准确的 HTTPS Origin，不能代替登录。不要把端口、Docker API 或更新目录暴露到公网。

下面三个路径是示例；应在首次接入前用管理员账户创建，部署时用真实绝对路径：
- `/srv/jr-agent-update/status`：宿主机管理员拥有，仅宿主机写；以只读方式挂给网页。
- `/srv/jr-agent-update/requests`：网页 UID 1000 可写的请求目录，仅更新助手读取消费；例如 root 创建后将该子目录设为 UID 1000、权限 0700。
- `/var/lib/jr-agent-updater`：管理员私有状态和备份，0700，**不要挂给网页**，不要置于 exchange 下。先检查空间，备份含私人数据和令牌，应限制访问；不会自动删除历史备份。

在原 Compose 命令后追加 `-f /绝对路径/compose.update.yaml`（例如原命令已有配置覆写，就保留原文件顺序）。设 `JR_UPDATE_EXCHANGE_DIR=/srv/jr-agent-update` 后用同一项目重建 `ui`，已有 `mcp` 也须用相同的有序配置文件列表重新创建（保留配置/卷），不要启动原本未启动的服务。**这是一次性接入操作，不是每次发版要重复。**

让宿主机可信管理员进程每约 90 秒运行一次 `node scripts/jr-update-host.mjs`。建议用 systemd oneshot 服务和 `OnUnitInactiveSec=90s` 的定时器，服务工作目录就是原部署目录；同一项目只启用一个更新助手。宿主机服务环境变量只由管理员设置：

```dotenv
JOT_UPDATE_DEPLOY_DIR=/srv/jr-agent
JOT_UPDATE_EXCHANGE=/srv/jr-agent-update
JOT_UPDATE_HOST_STATE=/var/lib/jr-agent-updater
JOT_UPDATE_COMPOSE_PROJECT=jr-irmaa-pilot
JOT_UPDATE_COMPOSE_FILES_JSON=["/srv/jr-agent/compose.yaml","/srv/jr-agent/compose.update.yaml"]
JR_UPDATE_EXCHANGE_DIR=/srv/jr-agent-update
```

原先无任何版本标签的旧镜像，只在确认该基线与数据格式 1 兼容后，才可临时加 `JOT_UPDATE_ALLOW_UNLABELED_BASELINE=1`。当前新版源码编译出的本地镜像带 `local` 和数据格式标签，通常不需此例外。

**旧 CentOS 7 不必在宿主机装 Node 22。** 可用专用助手镜像：在可信 checkout 运行 `docker build -f docker/Dockerfile.update-host -t jr-agent-update-host:local .`，先在测试机核对镜像里的 Docker/Compose CLI；定时服务改用绝对路径的 `/bin/bash /srv/jr-agent/docker/jr-update-once.sh`。这个助手容器具有 Docker 宿主机操作权限，等同宿主机受信任管理员；**只有它**能挂 Docker socket，普通网页容器永远不挂。配置文件与其相对引用应位于原部署目录，且助手内外绝对路径一致；有外部文件时须由管理员单独按原路径只读授权，不用扩大挂载范围。私有 registry 可使用管理员单独创建的只读 Docker 凭据目录 `JR_UPDATE_DOCKER_CONFIG_DIR`，不给网页。

## 升级、验证和恢复

- 助手每次独立读取官方发布清单，校验仓库、版本、数据格式和镜像摘要。网页不提供命令、下载链接或 Compose 路径。下载镜像成功后才停止会写入该卷的 inf-agent 服务，做一致性副本，再启动目标镜像；现有版本和卷不删除。
- 完成时核对 UI 以及本来运行的 MCP 的健康检查、镜像 ID、数据卷。失败时回到原镜像并再次检查；回退不自动覆盖数据。监控期可能短暂断开，页面不会在确认前显示成功。
- 不要在网页升级后直接执行普通 `docker compose up --build`，否则可能切回源码构建版。手工维护时沿用原有文件并在最后加 `-f /var/lib/jr-agent-updater/current-image.compose.json`，使用 `--no-build`。首次成功更新前这个文件可能不存在。
- 回退失败或助手硬退出，要先停定时器，保留数据卷。检查私有目录里的 `terminal-receipt.json`、`lock` 及最近的 `backup-*/previous.compose.json` 和 `snapshot-complete`；确认无运行中的助手后，才能手工用旧 override 恢复健康，并归档失败回执与残留请求、释放残留锁，再重新启用。不运行 `down -v`，不删备份或旧镜像。涉及不兼容数据迁移不自动拷回备份。
- 生产接入前，务必在隔离实例做一次成功升级和故意健康检查失败后的回退，验收左侧菜单、设置、数据与 MCP。只通过单测或模拟 Docker 不等于已经验证你的 VPS。
