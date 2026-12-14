# Supabase查询与离线退避优化-26.11.27.01.32

修改时间：2026-11-27 01:32（Asia/Shanghai）。云服务器当前停用，未执行线上访问、迁移或部署。本轮依据本地源码和离线回归排查 Supabase 出站流量与失联重试路径。

## 修改范围

- `gateway/planning.py` 增加提醒专用看板读取。QQ 轮询只读取当天仍可能触发提醒的开放／超时实例，并把历史超时筛选限制在当前时间到未来 6 分钟；管理台默认 `today_board()` 仍读取完整历史。
- 提醒专用看板跳过管理台需要的自动重算状态查询，保留当前周期和提醒所需字段。
- `gateway/qqbot_planning.py` 改用提醒专用读取入口，避免每 10 秒把全部历史超时实例传回网关。
- `gateway/db.py` 为 Supabase 客户端初始化失败增加 30 秒退避。配置、网络或密钥暂时不可用时不重复探测全部候选密钥，退避结束后自动重试；初始化成功会立即清除退避。

## 原因

QQ 待办提醒循环每 10 秒执行一次，而原历史超时查询没有时间范围，随着 `planning_occurrence` 增长会重复传输大量已不可能触发提醒的行。Supabase 不可用时，多个上下文和后台任务还会重复触发客户端探测。两条路径都会增加出站流量和失败日志。

## 验证

- `.venv\\Scripts\\python.exe -m pytest -q tests/test_qqbot_planning.py tests/test_qqbot_reminders.py tests/test_qqbot_outbox_recovery.py tests/test_planning.py tests/test_planning_api_contract.py tests/test_db_postgrest_transport.py tests/test_memory_mcp_protocol.py`：192 passed，129 subtests passed。
- `python -m compileall -q gateway` 通过。
- 全量 pytest 收集被工作区历史验证目录中的同名测试文件阻断；顶层测试继续执行时，Node 前端延迟测试因临时目录只复制 `admin/js` 而缺少新增 `admin/assets/vendor` 文件失败。两项与本轮后端修改无关，未改写历史验证目录或前端资源。

## 遗留事项

服务器停用期间无法核对真实 Supabase 流量、线上容器和生产提醒行为。恢复服务器后需要观察 Supabase egress、QQ 提醒扫描日志和网关重启情况，再确认实际流量下降幅度。
