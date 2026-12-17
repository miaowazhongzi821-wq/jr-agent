# jr-agent 运维台账

运维台账在 `/ops-dashboard.html`，也可从 GFS 首页进入。默认没有自动任务、没有发布权限，不要求本地代码目录。空数据卷可启动 MCP；旧 IRMAA 写工具仍只在建立专用项目后出现。

## 三个角色

1. **jr-agent 定时采集及排队**：北京时区 18:00 收集 GFS/PVUV 访问汇总；每天生成排名检查待办，星期一生成竞品比较、星期四生成外链调研，每月 1 日可选关键词复盘。没有真实 PVUV 数据则记阻塞，不填零。待办只进台账，不表示研究或优化已执行。
2. **Dot 读取并写回**：已有的 Dot 日常巡检仍可作为通知入口，不要再开另一份重复通知。接通此 MCP 后，读取 `list_ops_work`，按预先约定的监控范围与权限执行，再以原任务 key 调 `record_ops_result` 留下结果、证据或阻塞原因。第一版只运行一个 Dot 执行者，没有自动抢占并发任务。未连接时台账不会自动启用 Dot。
3. **经验收发版后写简介**：Dot 调 `record_ops_release`，填版本、改动摘要和本站 URL；服务核对 GFS 正式域及当前线上版本，再追加一条记录。按站点和版本去重，不负责发布。可在摘要注明验收结果和复查时间。不能回填尚未确认的发布、欠缺证据的数据或付费情况。

站点修改、发布、索引请求、外链投稿、联系第三方和购买均不在此接口。调研可以先做，真正对外动作仍受确认要求。只写公开可分享的证据和汇总，不记录凭据、订单身份或访客信息。GSC/Bing、PVUV 与真实订单是不同口径。当前定时采集只读取 **GFS/PVUV**，不会把它冒充官方排名或实付。AudioToMIDI 试点另读已完整的 UTC 七日漏斗，排除标记的验收流量，显示 60 秒下载发起和完整导出入口；未归因流量不算自然搜索，未核对支付不算零订单。

## 用一个站验收

从实际 GFS 工作台复制精确引擎 ID 和站点 ID。先只放一个站，示例值不是实际账号标识：

```sh
export DOT_OPS_SITES_JSON='[{"engineId":"eng_example","siteId":"s_example","domain":"audio.example.com","label":"Audio pilot"}]'
# 先完成 GFS-WORKSPACE.md 中的只读连接和合规入口。
export DOT_OPS_ALLOW_WRITE=1
export JOT_OPS_SCHEDULE=1
export JOT_OPS_KEYWORD_WATCH=1  # 可选
docker compose -p jr-irmaa-sea -f compose.yaml -f compose.gfs.yaml -f compose.ops.yaml \
  --profile mcp --profile ops config --quiet
docker compose -p jr-irmaa-sea -f compose.yaml -f compose.gfs.yaml -f compose.ops.yaml \
  --profile mcp --profile ops build ui
docker compose -p jr-irmaa-sea -f compose.yaml -f compose.gfs.yaml -f compose.ops.yaml \
  --profile mcp --profile ops up -d --no-build ui mcp ops
```

- 保持已有 Compose 项目名和数据卷。UI 和 MCP 仍为容器内 loopback；继续使用已验证的私有访问入口，不发布原始端口。GFS 读密钥与 jr-agent MCP 认证令牌分别管理。
- 查看台账计划；计划显示已启用不证明容器已运行。对照容器状态和首条当日任务或采集记录。启动不能补跑早于当天的任务。重启后同站、同任务、同窗口不重复落账。
- 先从 Dot 读一条任务，写回测试结果，核对网页与权限；再试一个**实际已验收**的发布版本。只有真实 VPS 和安全 MCP 入口验通后，才启用 Dot 端执行任务。
