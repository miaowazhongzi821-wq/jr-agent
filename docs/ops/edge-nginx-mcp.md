# 边缘 nginx：MCP 公网入口（sea.heimaomi.com/mcp）

2026-12-19 上线。其他 agent 通过域名直连 inf MCP，不再需要 SSH 隧道。

- 公网端点：`https://sea.heimaomi.com/mcp`（Streamable HTTP，只 POST）
- 鉴权：
  - **常规模式**：`Authorization: Bearer <令牌>`，由 MCP 服务本身校验（`integrations/dot-mcp/server.mjs`，常量时间比较）；无令牌/错令牌返回 401。令牌在「设置 → MCP 访问」页设置/轮换，页面不回显原值。
  - **Dot 专用 URL 令牌模式（`dun_url`）**：针对无法设置自定义请求头的客户端，在「设置 → MCP 访问 → 多把令牌」选择 `Dot 专用链接（Dun）` 生成以 `inf_dot.` 开头的限时令牌（默认 7 天、最长 30 天），接入地址为 `https://sea.heimaomi.com/mcp?token=<inf_dot.令牌>`；边缘 nginx 无 URI 的 `proxy_pass http://127.0.0.1:18876;` 会原样转发 query，服务端立即剥离并仅以固定 `dun` 角色注册 `list_keyword_pool` 与 `discover_keyword`（不支持普通 Bearer/主令牌走 query，也不支持 `dun_url` 令牌走 Bearer 或混用）。
  - **URL 令牌风险与客户端要求**：URL 查询参数可能留在客户端历史、CDN 或代理错误日志中（边缘主配置已设 `access_log off`），因此必须使用短期可吊销 `dun_url` 专用链接并定期轮换；在 Dot 添加自定义 MCP 时，身份验证应选择「无 / No Auth」（不支持 OAuth 自动发现，如客户端强制仅支持 OAuth 则仍不兼容）。
- MCP 服务仍只监听 VPS `127.0.0.1:18876`，且只认 `Host: 127.0.0.1:18876`、拒绝带 `Origin` 的请求（防 DNS rebinding）。边缘 nginx 改写 Host、清 Origin 后转发，所以服务代码不用改、本地隧道方式也继续可用。

## 部署位置

边缘 nginx 是 VPS 上的 host 网络容器（`komari-agent-tls-agent-tls-1`），配置单文件挂载：`/opt/heimaomi-edge/sites.conf` → 容器内 `/etc/nginx/heimaomi.conf`（ro）。

注意：单文件 bind mount 必须**原地写**（保持 inode），用 `sed -i` 换新文件容器里看不到。改完：

```bash
docker exec komari-agent-tls-agent-tls-1 nginx -t
docker exec komari-agent-tls-agent-tls-1 nginx -s reload
```

## 配置片段（与线上一致）

http 层（sites.conf 顶部，`sea_rate` 旁边）：

```nginx
limit_req_zone $binary_remote_addr zone=mcp_rate:2m rate=10r/s;
limit_conn_zone $binary_remote_addr zone=mcp_conn:2m;
```

`sea.heimaomi.com` server 块内，`location /` 之前：

```nginx
# inf-agent MCP 公网入口：Bearer 令牌由 MCP 服务本身校验（无/错令牌 401）。
# 服务只认 Host 127.0.0.1:18876 且拒绝 Origin（防 DNS rebinding），边缘改写 Host、清 Origin。
location = /mcp {
    limit_req zone=mcp_rate burst=30 nodelay;
    limit_req_status 429;
    limit_conn mcp_conn 10;
    client_max_body_size 64k;
    proxy_pass http://127.0.0.1:18876;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:18876;
    proxy_set_header Origin '';
    proxy_set_header Authorization $http_authorization;
    proxy_set_header Cookie '';
    proxy_set_header Connection '';
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 60s;
    proxy_send_timeout 60s;
    proxy_cache off;
}
```

流量经 Cloudflare 代理，限流要按真实客户端 IP 算。sea server 块内（`server_name` 之后）加了 real_ip，只信任 Cloudflare 网段的 `CF-Connecting-IP` 头（网段来自 cloudflare.com/ips-v4 + ips-v6，2026-12-19 版；CF 改网段时同步更新）：

```nginx
# 经 Cloudflare 代理：还原真实客户端 IP，限流按真实 IP 算（只信任 CF 网段的头）
set_real_ip_from 173.245.48.0/20;
set_real_ip_from 103.21.244.0/22;
set_real_ip_from 103.22.200.0/22;
set_real_ip_from 103.31.4.0/22;
set_real_ip_from 141.101.64.0/18;
set_real_ip_from 108.162.192.0/18;
set_real_ip_from 190.93.240.0/20;
set_real_ip_from 188.114.96.0/20;
set_real_ip_from 197.234.240.0/22;
set_real_ip_from 198.41.128.0/17;
set_real_ip_from 162.158.0.0/15;
set_real_ip_from 104.16.0.0/13;
set_real_ip_from 104.24.0.0/14;
set_real_ip_from 172.64.0.0/13;
set_real_ip_from 131.0.72.0/22;
set_real_ip_from 2400:cb00::/32;
set_real_ip_from 2606:4700::/32;
set_real_ip_from 2803:f800::/32;
set_real_ip_from 2405:b500::/32;
set_real_ip_from 2405:8100::/32;
set_real_ip_from 2a06:98c0::/29;
set_real_ip_from 2c0f:f248::/32;
real_ip_header CF-Connecting-IP;
```

## 限流口径

- 每真实 IP：10 请求/秒，突发 30，超限 429；并发连接上限 10。
- 请求体上限 64k（服务本身只收 ≤16k JSON）。
- 令牌 32–128 字符，爆破不可行；限流主要是防滥用/DoS，正常 agent 调用（串行工具调用）碰不到。

## 已知坑

- Cloudflare 会拦某些默认 User-Agent（如 Python-urllib，返回 403 / error 1010）。agent 客户端带正常 UA（如 `inf-agent-mcp-client/1.0`）即可；主流 MCP 客户端（Node fetch 等）不受影响。
- 只支持 POST（无状态 JSON 响应），GET 返回 405，这是服务本身的行为。

## 上线实测（2026-12-19，v1.0.27 基线）

- 无令牌 POST `/mcp` → 401；错令牌 → 401。
- 带令牌 `initialize` → 200，`tools/list` → 200，共 15 个工具。
- `/healthz` 200、首页 302 到登录页，现有页面/登录不受影响。

## v1.0.28 协议说明（待生产升级后验收）

- 无令牌 POST `/mcp` → 401；错令牌 → 401；混用 `?token=` 与 `Authorization` 头 → 400。
- `Bearer` 模式与 `URL` 模式（`/mcp?token=inf_dot.<43位>`）共用同一套业务能力模型（不再硬编码仅限 2 个工具），未主动编辑的旧 `dun_url` 令牌仍保持仅 2 个新词工具；URL 模式强制 1–30 天有效期并在响应头返回 `Cache-Control: no-store` 与 `Referrer-Policy: no-referrer`。
- URL 链接在代理/CDN/客户端错误日志中仍有暴露风险，因此仅用于不支持自定义请求头的客户端（如 Dot），在客户端侧需选「无 / No Auth」（本服务不提供 OAuth）。
