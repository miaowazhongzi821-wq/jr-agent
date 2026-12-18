# inf-agent MCP：不用注册 Auth0 的自托管候选方案

这也是一个部署候选，不代表已在真实 VPS、CIMD/OAuth 回调或个人 Dot 上验通。现有 Auth0 路径仍保留，默认配置不会改变。

## 推荐路径：Logto OSS 独立部署

- 在独立 Compose 项目部署已经审阅并固定版本/摘要的 Logto OSS 及专用持久化 PostgreSQL。先检查现有机器内存/存储，备份已有业务，不复用 inf-agent 的数据卷、数据库、VPS 管理员密码。持久化数据库应先配置再首次初始化。以 [官方 OSS 安装说明](https://docs.logto.io/logto-oss/get-started-with-oss) 为准。
- 按 [官方反代说明](https://docs.logto.io/logto-oss/deployment-and-configuration)，只给面向使用者的登录端点一个 HTTPS 域名，如 `https://auth.example.com`；Logto 管理面板和数据库保持私网。只创建管理员指定的登录身份，不开公开注册。此处不要求注册 Logto Cloud。
- 在 Logto 建立 API 资源，标识是最终 MCP 的精确 HTTPS 地址，例如 `https://sea.example.com/mcp`，授权范围只为 `jr_agent:read`。固定预注册 OAuth 客户端及其实际回调；以实际 ChatGPT 界面显示值为准，不用通配回调。授权码启用 PKCE S256；签名采用 RS256（Logto 默认 EC，首次在独立环境[设置 RSA 签名密钥](https://docs.logto.io/logto-oss/using-cli/rotate-signing-keys)）。Access token 生命周期不超过 900 秒。
- 部署既有只读 MCP sidecar，只补 `JR_OAUTH_PROVIDER_PROFILE=logto`、`JR_OAUTH_ISSUER=https://auth.example.com/oidc`、`JR_OAUTH_JWKS_URL=https://auth.example.com/oidc/jwks`，并限定唯一的获准用户 subject 与固定 client ID。验证器只接受 RFC 9068 access JWT，不接受 ID token、多个 audience 或其他客户端；密钥发现只用管理员指定的同域精确地址。客户端机密不要进入 inf-agent 或聊天。
- 采用固定客户端时，按 [Logto 第三方 MCP 文档](https://docs.logto.io/use-cases/ai/mcp-server-enable-third-party-ai-agent-access) 注册；不要随意打开所有动态客户端。若当前个人 Dot 无法选用固定客户端，或实际客户端会改写 resource 的末尾斜杠，保留为阻塞，不能改成匿名访问或接受额外 audience。

## 验收顺序

1. 先在隔离部署验证正式设备登录、回调和第一枚真实 access token：仅看必要字段是否符合预期，不把原始 token 打进日志。用真实签发方的 OIDC metadata 验证 PKCE，签名、精确 audience、client ID、用户和 scope 均要符合。授权和续期（跨首次令牌有效期）都要过。
2. 再用同一条指定的个人 Dot 测一遍授权后发现只读工具，并成功做一次不会改变数据的读请求。仅文档、模拟 JWT、网页 ChatGPT 或健康检查通过都不能视为个人 Dot 接通。
3. 关闭部署只停独立授权/MCP 项目和相应精确反代路由，现有工作台保持原样。
