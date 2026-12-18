# INF MCP：部署后怎样确认真的接通

该候选是 **一个明确授权站点的只读试点**。保持工作台登录保护不变，不把 VPS 端口、旧带写入能力的 MCP 或其他站的令牌公开。不要把配置模板中的 example 地址填进 ChatGPT。

1. **宿主机先验入口。** 在配置完成后，运行 `node scripts/check-readonly-mcp.mjs '<已部署的精确 HTTPS .../mcp>' '<准确 HTTPS issuer>'`。它不读令牌、不会写入，也不打印返回正文。必须同时通过 OAuth 发现、匿名 Bearer 401 和签发方的 PKCE S256 元数据检查。该脚本不证明真实 OAuth 已授权。
2. **再验真实授权。** 从实际添加流程读取回调与客户端设置，避免通配回调。让唯一授权用户在正常授权页完成同意；不得把浏览器 Cookie 或令牌拿来复制。首次签发和一次令牌到期后的续期都要能工作。
3. **最后验指定的 Dot。** ChatGPT 创建或安装成功后，在指定 Dot 里确认能发现三个工具：`get_site_release`、`get_site_pvuv`、`list_site_operations`。先执行一次 `get_site_release`，把回包中已确认的线上版本与同一引擎、同一站点的 GFS 入口核对。未确认线上版本时不以最近历史版替代。工具目录、连接页面、健康检查和单测均不代表 Dot 已实读。

若 ChatGPT 的当前账户没有可用的自定义 MCP 入口，可考虑连接已验证的服务为私有插件；先确认账户和 Dot 可使用，再打包保存。不要提前创建一个指向未部署地址的空插件。当前不提交公共目录，不开放写入。

官方说明：[在 ChatGPT 连接自定义 MCP](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)、[OpenAI MCP OAuth](https://developers.openai.com/plugins/build/auth)。
