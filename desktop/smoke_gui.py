"""离屏 GUI 冒烟：主窗口加载前端、QWebChannel 桥往返、登录/设置信号、视图缓存。

运行：.venv/Scripts/python.exe smoke_gui.py   （QT_QPA_PLATFORM=offscreen，无需真实桌面）
"""
import json
import os
import sys
import tempfile
import time

os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["LC_INSTANCE"] = "LeetCodeDesktop.smoke"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PySide6.QtWidgets import QApplication  # noqa: E402

import app as shell  # noqa: E402
from backend import TrackerBackend  # noqa: E402


def main():
    qapp = QApplication([])
    tmp = tempfile.mkdtemp(prefix="lc-smoke-")
    backend = TrackerBackend(store_path=os.path.join(tmp, "tracker.json"), migrate_sources=[])
    win = shell.MainWindow(backend)
    win.show()

    checks = {}
    results = {}
    win.bridge.resultReady.connect(lambda rid, text: results.__setitem__(rid, text))
    events = {}
    win.signals.loginRequested.connect(lambda site: events.__setitem__("login", site))
    win.signals.closeLogin.connect(lambda: events.__setitem__("closeLogin", True))
    win.view.page().loadFinished.connect(lambda ok: checks.setdefault("loaded", ok))

    # 桥接往返：state / login / saveSettings / openCloud(未配对报错)
    win.bridge.call("state", "[]", 1)
    win.bridge.call("login", "[]", 2)
    win.bridge.call("saveSettings", json.dumps([{"site": "com", "auto": True, "token": ""}]), 3)
    win.bridge.call("openCloud", "[]", 4)
    win.bridge.call("reviewAction", json.dumps(["two-sum", "pass"]), 5)

    # view 缓存命中（无状态变化时同一对象）
    checks["view_cache"] = backend.view_cached() is backend.view_cached()

    deadline = time.time() + 90
    while time.time() < deadline and len(results) < 5:
        qapp.processEvents()
        time.sleep(0.03)

    try:
        checks["state_ok"] = json.loads(results.get(1, "{}")).get("ok") is True
        state_value = json.loads(results.get(1, "{}")).get("value") or {}
        checks["state_has_stats"] = "reviewStats" in state_value and "reviewSchedule" in state_value
        checks["login_signal"] = events.get("login")
        checks["save_ok"] = json.loads(results.get(3, "{}")).get("ok") is True
        checks["site_switched"] = backend.store["site"] == "com"
        opencloud = json.loads(results.get(4, "{}"))
        checks["opencloud_unpaired"] = opencloud.get("ok") is False and "设备尚未配对" in opencloud.get("error", "")
        review = json.loads(results.get(5, "{}"))
        checks["review_empty_guard"] = review.get("ok") is False and "至少通过一次" in review.get("error", "")
    except Exception as exc:
        checks["results_parse"] = f"error: {exc}; raw={results}"

    # 等前端真正加载完，再验证 window.tracker 桥在页面内可用（完整 JS->Python->JS 往返）
    deadline = time.time() + 60
    while time.time() < deadline and "loaded" not in checks:
        qapp.processEvents()
        time.sleep(0.03)
    if checks.get("loaded"):
        probe = {}
        win.view.page().runJavaScript(
            "window.tracker ? window.tracker.state().then(s=>{window.__smoke=!!(s&&s.reviewStats)}).catch(e=>{window.__smoke='err:'+e.message}) : Promise.resolve()",
            0, lambda _: None)
        deadline = time.time() + 30
        while time.time() < deadline and "tracker_roundtrip" not in checks:
            qapp.processEvents()
            time.sleep(0.05)
            win.view.page().runJavaScript("window.__smoke === undefined ? 'pending' : String(window.__smoke)",
                                          0, lambda v: checks.__setitem__("tracker_roundtrip", v)
                                          if v != "pending" else None)
    else:
        checks["tracker_roundtrip"] = "page not loaded"

    # 登录窗口：信号应已创建 cn 登录窗；关闭后应触发一次真实采集探测（无 Cookie -> 请先登录力扣账号）
    deadline = time.time() + 30
    while time.time() < deadline and win.login_window is None:
        qapp.processEvents()
        time.sleep(0.05)
    checks["login_window_created"] = win.login_window is not None
    if win.login_window is not None:
        checks["login_profile"] = win.login_window.profile.objectName() if hasattr(
            win.login_window.profile, "objectName") else "set"
        win.login_window.close()
        qapp.processEvents()
        deadline = time.time() + 40
        while time.time() < deadline:
            qapp.processEvents()
            time.sleep(0.05)
            err = backend.store.get("error") or ""
            if err:
                break
        checks["collect_probe_error"] = backend.store.get("error") or "（无错误返回）"

    win.close()
    qapp.processEvents()
    print("SMOKE " + json.dumps(checks, ensure_ascii=False))
    failed = [k for k, v in checks.items() if v in (None, False, "page not loaded")]
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
