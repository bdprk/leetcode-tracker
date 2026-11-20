"""登录链路专项验证（离屏）：
1. 打开中国站登录窗 -> 真实加载 leetcode.cn/accounts/login/
2. 页面 Cookie 被 QWebEngineCookieStore 捕获并进入后端（csrftoken 等匿名 Cookie 也会下发）
3. 切到国际站 -> 旧登录窗关闭，新登录窗加载 leetcode.com/accounts/login/
运行：./.venv/Scripts/python.exe smoke_login.py
"""
import json
import os
import sys
import tempfile
import time
from urllib.parse import urlparse

os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["LC_INSTANCE"] = "LeetCodeDesktop.smoke-login"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PySide6.QtWidgets import QApplication  # noqa: E402

import app as shell  # noqa: E402
from backend import TrackerBackend  # noqa: E402


def wait(qapp, predicate, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        qapp.processEvents()
        time.sleep(0.05)
        if predicate():
            return True
    return False


def page_host(win):
    window = win.login_window
    if window is None:
        return None
    host = urlparse(window.view.page().url().toString()).hostname or ""
    return host


def main():
    qapp = QApplication([])
    tmp = tempfile.mkdtemp(prefix="lc-login-")
    backend = TrackerBackend(store_path=os.path.join(tmp, "tracker.json"), migrate_sources=[])
    win = shell.MainWindow(backend)

    checks = {}

    # 1) 中国站登录窗
    win.open_login("cn")
    checks["cn_window"] = wait(qapp, lambda: win.login_window is not None, 15)
    checks["cn_loaded"] = wait(qapp, lambda: page_host(win) == "leetcode.cn", 60)
    # 2) Cookie 捕获（匿名阶段 leetcode.cn 也会种 csrftoken）
    checks["cn_cookies"] = wait(
        qapp, lambda: bool(backend.cookies.get("cn", "csrftoken")), 40)
    checks["cn_cookie_header"] = ("csrftoken=" in backend.cookies.header_for(
        "cn", "https://leetcode.cn/graphql/"))

    # 3) 未保存直接登录国际站：login('com') 应切换站点、关旧窗（新路径，还原用户实际操作）
    checks["login_switch"] = False
    cn_ref = win.login_window
    try:
        backend.login("com")
        checks["login_switch"] = backend.store["site"] == "com"
    except Exception:
        pass

    def cn_closed():
        try:
            return not cn_ref.isVisible()
        except RuntimeError:
            return True  # WA_DeleteOnClose 已销毁

    checks["cn_window_closed"] = wait(qapp, cn_closed, 15)

    # 4) 国际站登录窗（由 login() 的 loginRequested 信号打开）
    checks["com_window"] = wait(qapp, lambda: win.login_window is not None and win.login_window is not cn_ref, 15)
    checks["com_loaded"] = wait(qapp, lambda: page_host(win) == "leetcode.com", 60)

    try:
        win.login_window.close()
    except RuntimeError:
        pass
    qapp.processEvents()
    print("LOGIN " + json.dumps(checks, ensure_ascii=False))
    bad = [k for k, v in checks.items() if not v]
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
