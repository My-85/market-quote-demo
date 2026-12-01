# 全市场行情推送

在本仓库根目录执行以下命令可以运行一个只读的 SSE 服务。所有在线订阅者共享一个采集进程，每轮最多并行请求 4 批行情。首连或客户端积压时发送完整快照，其余轮次发送变更。最后一个订阅者离开后停止采集。

```sh
python -m pip install -r relay/requirements.txt
python -m uvicorn relay.app:app --host 127.0.0.1 --port 8000 --workers 1
```

接口为 `GET /api/heatmap/stream`。公网接入时使用 HTTPS 反向代理，关闭此路由的代理缓冲。在 `heatmap.html` 的 head 添加指向该服务的 `<meta name="heatmap-stream" content="https://你的域名/api/heatmap/stream">` 即可启用。服务允许当前 GitHub Pages 的来源读取行情。静态页面独立访问时会用浏览器 Worker 采集报价。
