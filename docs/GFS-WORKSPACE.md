# GFS 多引擎工作台：自托管

Docker 默认打开带原侧栏的工作台首页，无需设置本地代码目录。所有原有记录、项目和设置保留，不迁移、不覆盖。从左侧栏「总览」打开 GFS 站点标签（`/#/overview?source=gfs`），从「待办」打开站点运营标签（`/#/todos?section=ops`），在「设置」管理工作区连接（`/#/settings?section=workspace`）。Google Search Console 和 Bing 保持独立授权；PVUV 访问数据不是搜索排名、点击或支付数据。

## 连接引擎

新版默认使用 [网页设置](WEB-SETTINGS.md)。下方环境变量方式仅供兼容旧安装，不是必填。

1. 向 GFS 获取准确的、可由服务器访问的 **HTTPS Streamable HTTP MCP 端点**和覆盖目标引擎的**只读凭据**。目前的实现只连接有公网 IPv4 DNS 的 HTTPS 主机，不跟随重定向；不要在网址内放用户名、令牌或查询字符串。已有 Dot 的 GFS 插件连接不会复制到 VPS，也不要拿发布权限令牌代替。
2. 将令牌保存在仓库外、容器运行 UID 可读的文件，权限限制为所需用户。设置下面两个**非秘密**部署变量（示例地址和路径需替换）：

   ```sh
   export DOT_GFS_PORTFOLIO_MCP_URL='https://gfs.example.invalid/mcp'
   export DOT_GFS_PORTFOLIO_HOST_TOKEN_FILE='/secure/gfs-portfolio-token'
   docker compose -p jr-irmaa-sea -f compose.yaml -f compose.gfs.yaml config --quiet
   docker compose -p jr-irmaa-sea -f compose.yaml -f compose.gfs.yaml up -d --build ui
   docker compose -p jr-irmaa-sea -f compose.yaml -f compose.gfs.yaml ps
   ```

   请沿用自己的 Compose 项目名，避免另起一份数据卷。文件挂载进容器的固定位置是 `/run/secrets/gfs_portfolio_token`，由 `DOT_GFS_PORTFOLIO_TOKEN_FILE` 指定。不要把令牌值放进命令、仓库、环境示例、浏览器或日志。直接运行 Node 时同样可用 `DOT_GFS_PORTFOLIO_MCP_URL` 和 `DOT_GFS_PORTFOLIO_TOKEN_FILE`；旧单站变量不会被复用。
3. 在 GFS 网关负责账号的「引擎连接」里关联其他引擎，再刷新工作台。一个网关可列多个已授权引擎，不用每个引擎填一个端点。无法读取的引擎单列，不算零站点。列表按引擎和站点 ID 区分；如果当前网关无法唯一识别站点 ID，详情不会猜测读取目标。
4. 如要给 Dot 连上 inf-agent 的 MCP，仍先按 [Docker 预检](Docker-PREFLIGHT.md) 配好 `mcp` 服务。新增 `list_gfs_portfolio`、`read_gfs_portfolio_site` 为只读；台账写工具仍限定 IRMAA。跑通本地健康检查不等于已接通 Dot。在经过授权的访问入口建好前，不开放 UI/MCP 宿主端口、保留 loopback 和隔离数据卷。

## 验收

- 空卷打开 `/` 即见原版首页和侧栏，不跳转设置、不要求选择目录。打开「总览」里的 GFS 标签后，没有凭据时显示未配置，不显示虚假的零访客。
- 按引擎筛选，确认同域名跨引擎分别显示。打开单站才请求该站 GFS 发布信息和 PVUV 概览；访问统计以 PVUV 自身口径为准。
- 只调用 `list_engines`、`list_sites`、`list_versions`、`pvuv_report`。不读取订单身份、修改站点、提交索引或调用 GFS 发布。
- 两引擎、部分失败和重复 ID 用模拟响应测试；实际 VPS 与真实凭据仍需部署后验证。
