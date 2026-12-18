# 将 inf-agent 的只读 MCP 接入 ChatGPT 或 Dot
不需要 Auth0 账户。网页登录负责保护工作台；MCP 的 OAuth 负责让外部客户端仅代表获准用户、在一个固定站点上读数据。两种认证不可互换。单独升级工作台不会自动新增两条反代路由、授权服务器或客户端安装。

## 1. 主机侧一次性准备
- 选择已受信任并兼容的 OAuth 发行者，或按[自托管方案](MCP-SELF-HOSTED-OAUTH.md)独立安装 Logto OSS。Logto 并非预装。授权码 + PKCE S256，回调为客户端实际展示的 HTTPS 地址，不使用通配符。只给授权用户授权，不开放注册。固定单一用户 subject、预注册客户端 ID、resource 的完整 HTTPS URL（含 /mcp）与 scope `jr_agent:read`。
- 令牌必须是 RS256 签名的 RFC 9068 access JWT，带 `typ=at+jwt` 或 `application/at+jwt`、`kid`、唯一受众、精确 issuer/user/client_id、jti、iat、exp 与单一只读 scope。建议有效期 600–900 秒。Logto profile 的 issuer 必须以 /oidc 结束，JWKS 为同源 /oidc/jwks；standard profile 要求 issuer 为根路径、JWKS 为 /.well-known/jwks.json。同域但不同路径也拒绝。Logto 对资源颁发 JWT，实际客户端必须在申请时带上精确 resource。参阅[Logto API 资源](https://docs.logto.io/authorization/global-api-resources)和[上游令牌类型说明](https://github.com/logto-io/logto/blob/master/packages/core/CHANGELOG.md)。实际生产租户的签名算法、字段、客户端和续期均须实测；不可用 ID token 或放宽受众来代替。
- 从可信管理面确定唯一 engine ID、site ID、域名；为它单独发放只读 GFS 令牌，挂为独立文件（Node 用户可读，不能对所有用户可读）。不要提供站群令牌、VPS 密码或 Docker socket。
- 设立独立 Docker volume，里面只有一致生成的、**物理上仅含目标站点**的 `ops-ledger.sqlite`（普通单链接、0600 或 0400，Node 用户可读）。在一个新库中建立目标站点的快照，而不是仅删除其他站点的记录。不要挂在线主库、整个工作台卷或 WAL/SHM。快照需要宿主单独刷新，不能据此声称是实时操作记录。启动时只检查文件与站点范围；不会读取真实 GFS 验证令牌授权。
- 使用专用外部网络，只接 HTTPS 反代与只读容器；固定代理连接源 IPv4，允许必要的受控出站（精确配置的 JWKS、GFS）。不公开容器端口。
- Compose 的管理员必填项见 `compose.oauth-readonly.yaml`。镜像与网络/快照名、公开 resource、issuer、provider profile、JWKS、用户/客户端、代理 IP、站点三元组、GFS 端点和密钥文件属于一次性主机绑定。URL、ID 不是密钥；令牌内容不要放环境变量、日志、聊天、前端或提交到 Git。此候选尚无自动安装授权方或替管理员安全绑定生产数据卷的网页功能。

## 2. 仅启动只读服务
在审核的 fork 提交上，用 `docker/Dockerfile.oauth-readonly` 独立构建（不拷贝网页、旧版 MCP 入口或 Docker 控制工具）。它不替换 UI 镜像。部署者先验证当前官方 Node 22 LTS 的准确摘要，并设置 `NODE_IMAGE` 为含 `@sha256:` 的完整引用，`JR_OAUTH_READONLY_IMAGE` 为专用本地镜像标签。确认设置、备份与资源后：

```sh
docker build --build-arg NODE_IMAGE="$NODE_IMAGE" -f docker/Dockerfile.oauth-readonly -t "$JR_OAUTH_READONLY_IMAGE" .
docker compose -p inf-readonly -f compose.oauth-readonly.yaml --profile oauth-readonly config -q
docker compose -p inf-readonly -f compose.oauth-readonly.yaml --profile oauth-readonly up -d --no-build --no-deps oauth-readonly
```

现有 HTTPS 主机上只新增精确 /mcp 与 /.well-known/oauth-protected-resource/mcp 两条路由到 oauth-readonly:18877。保留原有网页保护；不代理 catch-all 或旧 mcp 服务。固定上游 Host 为资源主机、X-Forwarded-Proto 为 https；不要转发网页 Cookie 或 Basic 凭据。保留 OAuth Bearer 授权、MCP Accept、协议版本与 Content-Type，关闭敏感日志和代理缓冲，实施 16 KiB 请求上限与速率限制。失配应失败，不要创建临时公网转发。

## 3. 三道验收分开记录
1. **部署**：元数据返回精确资源、issuer、单一只读 scope；匿名请求是带 resource_metadata 的 Bearer 401，不是 HTML、Basic 或 200 工作台。
2. **客户端**：在目标 ChatGPT 账户将该 HTTPS MCP URL 添加为**私有**应用，选择 OAuth，按客户端支持配置预注册 ID 与实际回调。完成一次授权并确认仅有 get_site_release、get_site_pvuv、list_site_operations。未获授权的请求不能得到清单或数据。
3. **这个 Dot**：同一 Dot 中真实调用其中一个只读工具，确认目标站正确；初次 access token 到期后再试，区分自动续期/重新同意。数据源未连接、空记录、0 次访问与未验证要分开报告。只看到工具、只做模拟测试、只在另一客户端成功，都不是本 Dot 已接通。现阶段没有写待办或发布网站工具。
回滚只停此 Compose 服务、移除两个精确路由，并撤销专用客户端授权；保留原工作台配置与入口。
