# 全市场行情推送

## AI 行情研究

行情助手可输入「当前 A 股涨幅超过 3% 或跌幅超过 3% 的股票有哪些」「筛选出期货市场中价格大于 100 的标的」「查一下寒武纪最新营收」「苹果公司最新新闻」。A 股和美股的公司详情会自动展示最新资讯，保留发布来源和原文链接。

| 接口 | 输入和结果 |
| --- | --- |
| `POST /api/research/ask` | 输入 `question` 和可选的 `current`、`market`、`name`。返回回答、查询计划、解析方式、入选理由或资讯。模型通过服务端 `EFUNDS_API_KEY` 调用。普通单品种指标交由已有助手处理。 |
| `POST /api/research/screen` | 例如 `{"markets":["cn","us"],"field":"abs_change_pct","op":"gt","value":3,"basis":"prev_close","limit":20}`。返回入选标的、匹配总数、各市场可比较数、缺失数和源时间。 |
| `GET /api/research/news?symbol=sh688256` | 每家公司最多 10 条。美股可传 `US.AAPL`，省略代码可查询市场事件。 |
| `GET /api/research/fundamentals?symbol=sh688256` | 返回财报或估值指标、单位、报告期或报价时点、来源和链接。 |

价格筛选按原生计价单位逐项比较。市场使用不同基准时可传 `basis` 指定昨收 `prev_close`、昨结算 `prev_settlement` 或供应商参考价 `reference`。源时间缺失或超出筛选时效的行计入覆盖说明。收盘和节假日以结果里的源时间为准，当前时效判断未接入逐交易所节假日日历。

筛选快照与资讯使用 `MARKET_RESEARCH_DB` 指定的 SQLite 文件，默认路径为 `data/research.db`。数据库独立保存文章和公司关联。后台分页读取市场公告，游标与该页文章一同提交。补历史时按公司分批，单源请求共享并发和退避机制。同一公司同时打开多个页面会复用刷新请求。公司页面前台每 5 分钟复查，新增资讯显示数量。

Render 免费实例休眠期间，由仓库的 `Archive public company news` 定时任务独立更新 `heatmap-archive` 分支的资讯快照。服务冷启动从该快照恢复公开资讯，再联网更新。归档包含标题、时间、来源、链接及公司关联。源站不足 10 条时按实际条数展示。

在本仓库根目录执行以下命令可以运行一个只读的 SSE 服务。所有在线订阅者共享一个采集进程，每轮最多并行请求 4 批行情。首连或客户端积压时发送完整快照，其余轮次发送变更。最后一个订阅者离开后停止采集。

```sh
python -m pip install -r relay/requirements.txt
python -m uvicorn relay.app:app --host 127.0.0.1 --port 8000 --workers 1
```

接口为 `GET /api/heatmap/stream`。公网接入时使用 HTTPS 反向代理，关闭此路由的代理缓冲。在 `heatmap.html` 的 head 添加指向该服务的 `<meta name="heatmap-stream" content="https://你的域名/api/heatmap/stream">` 即可启用。服务允许当前 GitHub Pages 的来源读取行情。图表通过项目服务的 `/api/chart/` 和 `/api/world/` 读取。上游访问在服务端完成。部分境外品种另外提供标明采集时间的只读快照。

`/api/world/us/board` 和 `/api/world/fx/board` 提供市场目录与报价。单标的历史示例为 `/api/world/us/history?symbol=AAPL&period=1m`。

在线 `review.html` 展示从本机采集的验收记录，包括单股 SSE、Redis 最新值、SQLite 历史、暂停写库及恢复。现场可在运行行情中心的电脑上打开 8765 进行相同操作，8766 用于实时订阅。
