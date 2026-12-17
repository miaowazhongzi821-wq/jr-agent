# 单站只读 MCP：OAuth 接入

这是可选的独立 Streamable HTTP 服务，与网页的 Basic Auth、旧版 MCP（含写入能力）和现有 Compose 服务分开。它只允许固定 scope `jr_agent:read` 下的 `get_site_release`、`get_site_pvuv`、`list_site_operations`，不修改站点，也不提供任意站点、账户或任务浏览权限。只有管理员配置准确站点范围与凭据后启动；本说明不代表任何线上部署或 ChatGPT/Dot 实测已经完成。

## 先准备授权

1. 在 Auth0 建独立 API，API Identifier 填最终 HTTPS 地址（例如 `https://readonly.example.com/mcp`），启用 RFC 9068 access token（RS256），只授予 `jr_agent:read`。按提供商文档准备支持 OAuth 资源标识的客户端，使用授权码 + PKCE S256，不要求 OpenID 个人资料范围。注册实际客户端给出的精确 redirect URI，禁止全域通配。服务端仅信任配置中的发行者、JWKS 地址、客户端 ID 和一个授权主体。不要把客户端 secret 或 Web Basic Auth 密码交给 MCP。
   若通过支持 OAuth 清单的 [ChatGPT 插件](https://developers.openai.com/plugins/build/plugins) 接入，按产品支持情况配置 `oidcEnabled:false`、`defaultScopes:[]`、`baseScopes:["jr_agent:read"]`、`client.mode:"provided"` 及预注册客户端 ID，回调按产品配置页实际显示值填写。[OpenAI 授权文档](https://developers.openai.com/plugins/build/auth) 说明，发行者声明 OIDC 范围时客户端可默认请求它们。私有安装和 Dot 能否选用等价配置仍未验证；若实际令牌有额外 UserInfo audience，停止部署，不放宽精确 audience 校验。
   将 Auth0 API 的访问令牌有效期设为 600–900 秒，并确认 VPS 时钟持续同步。验证器拒绝有效期超过 900 秒的访问令牌；不要把浏览器会话或 ID 令牌的有效期当成此设置。真实验收时，等初次签发的访问令牌过期后，从同一个 Dot 再发起一次只读调用，确认它能按授权来续期；若需要重新登录或同意，完成后再试，并核对仍只有原授权站点。未验证续期或重新授权时，不启用无人值守调用。
2. 在 VPS 私有目录放目标站的**单站专用只读** GFS 凭据；文件只对必要的服务进程开放。部署者先从可信管理面核对引擎 ID、站点 ID 和域名三个值。服务端只用固定站点 ID 调 `list_versions` 和 `pvuv_report`，不调用引擎或站点清单，不复用站群凭据。真实 GFS 单站凭据尚未验通。运营台账使用独立、经过范围审查的只读快照 Docker volume，由管理员在宿主机准备。不要把网页的完整生产数据卷、其他站点数据库、令牌库或 Docker socket 挂给此服务。快照更新由宿主机另行执行；未更新不代表线上数据没变化。
3. 准备专用 Docker 网络，只有受控 HTTPS 反向代理和该 MCP 容器加入；为代理分配固定 IPv4 地址。该网络还需允许受控出站到配置中的 Auth0 JWKS 与 GFS HTTPS 网关。不要把该服务接入其他应用共用网络。

## 配置与上线检查

单独的 `compose.oauth-readonly.yaml` 不映射宿主机端口，不包含 UI 服务，也不构建镜像。默认 profile 不运行服务。先用现有 Dockerfile 独立构建并审查仅读取入口使用的镜像，以摘要、镜像 ID 或独立标签显式配置；不要覆盖现有 UI 镜像标签。管理员需为它配置：

| 变量 | 值 |
| --- | --- |
| `JR_OAUTH_READONLY_IMAGE` | 独立、已审查且在 VPS 可用的镜像，不要复用 UI tag |
| `JR_OAUTH_RESOURCE_URL` | 公网专用 HTTPS 域名精确到 `/mcp` |
| `JR_OAUTH_ISSUER`、`JR_OAUTH_JWKS_URL` | 官方 HTTPS issuer 和 JWKS 地址 |
| `JR_OAUTH_SUBJECT`、`JR_OAUTH_CLIENT_ID` | 唯一获准主体与预注册客户端 |
| `JR_OAUTH_PROXY_IP`、`JR_OAUTH_INGRESS_NETWORK` | 私网代理固定 IPv4 与专用外部 Docker 网络 |
| `JR_RO_MCP_ENGINE_ID`、`JR_RO_MCP_SITE_ID`、`JR_RO_MCP_SITE_DOMAIN` | 唯一批准的 GFS 引擎、站点 ID、域名 |
| `JR_RO_MCP_GFS_URL`、`JR_RO_MCP_GFS_HOST_TOKEN_FILE` | 官方 GFS HTTPS MCP 地址、VPS 上只读令牌文件 |
| `JR_OAUTH_READONLY_VOLUME` | 独立的已准备只读快照 volume |

可用现有 HTTPS 虚拟主机（例如已有的 Sea 主机），也可用专用 DNS 名；无论哪种做法，只增加以下两个精确路由，不改既有 catch-all、登录认证或重写规则。HTTPS 代理仅把精确 `/mcp` 和 `/.well-known/oauth-protected-resource/mcp` 转给 `oauth-readonly:18877`。不把 catch-all、UI、旧 `mcp` 服务或直接容器端口暴露出去。必须覆盖上游 `Host` 为固定公网主机（与资源 URI 一致），覆盖 `X-Forwarded-Proto` 为 `https`，不得信任客户端提供的值。保留 OAuth `Authorization`、MCP `Accept`、`Content-Type` 和协议版本头；不传 Browser Cookie 或 Basic Auth，不记录请求中的令牌、授权头或内容。代理侧设置请求大小和速率限制（应用 JSON 上限 16 KiB），不要启用全局 CORS。代理真实连接源 IP 不符合固定配置时应失败，不得用放宽条件代替修复网络。

在变更前复核合并 Compose、主机资源和备份。待镜像包含新独立进程、创建授权配置及私网基础设施后，再单独启用：

```sh
docker compose -p jr-oauth-readonly -f compose.oauth-readonly.yaml --profile oauth-readonly up -d --no-build --no-deps oauth-readonly
```

验收顺序：元数据 GET 只返回 OAuth 资源发现信息；无 token 请求 `/mcp` 返回 OAuth 401 challenge；过期、错发行者、错 audience、错主体、错客户端或缺读 scope 的令牌不能读；授权客户端能初始化并只看见规定的只读工具；传其他站点的标识或直接访问旧 sidecar 均不得成功。HTTPS 代理不可用时不创建临时公网转发。需要停用可只停此 profile 的服务并撤掉两个 HTTPS 路由，不需要修改 UI。

参考：[Auth0 RFC 9068](https://auth0.com/blog/jwt-access-tokens-profiles-now-in-ga/) · [Auth0 MCP 资源标识](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0) · [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728.html)
