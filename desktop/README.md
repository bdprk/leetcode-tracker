# LeetCode 桌面版（PySide6 低内存壳）

与 `tft-desktop-simplified` 同源的架构：**PySide6 + QWebEngineView 直接加载本地前端 + QWebChannel 桥 + 托盘**，
不起 HTTP 服务、不用 Electron、不需要 Rust 工具链。

## 为什么重写

旧 Tauri 原生版（`../native` 与 `LeetCode-原生.exe`）有两处硬伤：

1. 登录按钮是假的：`backend.js` 里 `login()` 直接 `throw Error`，国际站/中国站都无法登录。
2. 采集跑在 webview 里，对 leetcode.cn/com 是跨源请求，被 CORS 拦截（旧数据里
   `error: "网络请求失败：Failed to fetch"`，2026-10-18 之后就一直采集失败）。

本版把网络层移到 Python `requests`：登录窗口（独立持久 Profile）负责真实登录与验证码，
`QWebEngineCookieStore` 捕获 Cookie，采集请求由 Python 直接携带 Cookie 发出——没有 CORS 问题，
中国站与国际站同一套代码。

## 运行

```bash
cd desktop
uv sync                                   # 依赖装到 D:\DevTools\uv-cache，venv 在本目录
./.venv/Scripts/python.exe app.py         # 开发运行
```

日常启动：双击 `启动LeetCode.vbs`（pythonw，无命令行窗口）。
崩溃/异常日志：`%APPDATA%\LeetCodeDesktop\app.log`。

## 测试

```bash
./.venv/Scripts/python.exe -m pytest tests/ -q      # 22 项：core/review/collect 移植 + 后端假网络测试
./.venv/Scripts/python.exe smoke_gui.py             # 离屏 GUI 冒烟（桥接往返/登录窗口/设置/云端守卫）
```

## 功能对齐（相对 Electron 版 main.cjs 逐项移植）

- 站点切换（中国站/国际站）+ 各站独立持久登录会话；「登录力扣」按钮打开所选站点的真实登录窗口
- 获取记录（增量）与「导入全部历史」分页续传，限流退避、断点记录与 Electron 一致
- 艾宾浩斯复习排期/每日配额/筛选/统计/7 天预测/打卡/批量归档/提交自动打卡联动
- 云端双向同步（www.bdprk.com 上传批次 + 全量归档拉回 + 10 分钟节流），设备密钥用 DPAPI 加密
- 概览三视图、题号/题名搜索、15/30/50 分页、年度热力图、今日统计
- 每日复习提醒（托盘气泡）、托盘菜单、关窗驻留、单实例
- 首次运行自动合并迁移旧版数据：Electron（%APPDATA%/trevv-leetcode）与 Tauri 原生版
  （%APPDATA%/com.native.leetcode）的记录/复习进度/云端密钥

## 内存优化点

- 主界面使用无盘缓存的 Off-the-record Profile；登录窗口按站点独立 Profile，关闭即释放
- 渲染进程合并（renderer-process-limit=1）+ V8 堆上限 128MB + 磁盘缓存上限 8MB
- 3 秒状态轮询带修订号缓存：状态未变时不重算排期、不重序列化（Electron 版每次全量重算）
- 单一 15 秒聚合定时器替代 Electron 的 4 个 setInterval；状态落盘为紧凑 JSON

参考基准：主进程 Private ~230MB + 渲染进程 ~21MB；Electron 版同功能约 350-450MB。
