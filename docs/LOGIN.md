# 管理员登录页

正式登录页替代反向代理的 Basic Auth 弹窗，登录状态用会话 cookie 记住 30 天。

## 启用

给 ui 服务两个环境变量（compose 已透传）：

- `JOT_ADMIN_USER`：用户名，默认 `admin`
- `JOT_ADMIN_PASSWORD_HASH`：现有 htpasswd 的 sha512crypt 哈希（`$6$...` 整段）

没配哈希就不启用，本地使用保持原样。密码明文不落盘、不进仓库；改密码（换哈希）会让所有已登录会话失效。

## 行为

- 未登录访问页面跳 `/login`，API 返回 401
- 会话 cookie：`jr_session`，HttpOnly、Secure（HTTPS 下）、SameSite=Lax、30 天
- 侧栏底部有退出登录按钮（启用登录时才显示）
- `/healthz` 不挡，供容器健康检查
- 登录失败有延迟，10 分钟内失败 10 次后暂时拒绝（429）
- MCP 是独立进程、独立令牌，不受登录页影响

## 反向代理配合

边缘 nginx 去掉 `auth_basic`，并透传 Cookie（不要 `proxy_set_header Cookie ''`），
同时带上 `X-Forwarded-Proto https`，应用据此给 cookie 加 Secure。
