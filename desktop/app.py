"""LeetCode 桌面壳（PySide6 · 与 tft-desktop-simplified 同源架构）。

主窗口直接加载本地 web/ 前端（renderer.js 零改动，window.tracker 由 QWebChannel 提供），
登录在独立持久 Profile 的窗口完成，Cookie 经后端喂给 Python HTTP 采集层。
"""
import json
import os
import re
import sys
import threading
import time

os.environ.setdefault(
    "QTWEBENGINE_CHROMIUM_FLAGS",
    "--disable-component-update --disable-sync --disable-features=Translate --mute-audio "
    "--renderer-process-limit=1 --js-flags=--max-old-space-size=128 --disk-cache-size=8388608")

from PySide6.QtCore import (QObject, QRunnable, QThreadPool, QUrl, Signal, Slot, QTimer, QFile,
                            Qt)  # noqa: E401
from PySide6.QtNetwork import QLocalServer, QLocalSocket
from PySide6.QtGui import QAction, QIcon
from PySide6.QtWidgets import QApplication, QMainWindow, QMenu, QSystemTrayIcon
from PySide6.QtWebChannel import QWebChannel
from PySide6.QtWebEngineCore import (
    QWebEngineProfile, QWebEngineScript, QWebEnginePage, QWebEngineSettings)
from PySide6.QtWebEngineWidgets import QWebEngineView

from backend import TrackerBackend
from lc_http import host_of

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
ICON_PATH = os.path.join(WEB_DIR, "ui", "icon.ico")
INSTANCE_NAME = os.environ.get("LC_INSTANCE", "LeetCodeDesktop.single")

API_METHODS = {"state", "login", "collect", "saveSettings", "upload", "openProblem",
               "openCloud", "reviewAction", "batchReviewAction", "saveReviewSettings"}
METHOD_MAP = {
    "state": "view_cached", "login": "login", "collect": "collect",
    "saveSettings": "save_settings", "upload": "upload", "openProblem": "open_problem",
    "openCloud": "open_cloud", "reviewAction": "review_action",
    "batchReviewAction": "batch_review_action", "saveReviewSettings": "save_review_settings",
}
PROBLEM_RE = re.compile(r"^https://leetcode\.(cn|com)/problems/[A-Za-z0-9-]+/$")


def read_qwebchannel_js():
    """优先从 Qt 资源系统读取官方 qwebchannel.js，失败则回退到本目录副本。"""
    local = os.path.join(BASE_DIR, "qwebchannel.js")
    if os.path.exists(local):
        with open(local, encoding="utf-8") as fh:
            return fh.read()
    fh = QFile(":/qtwebchannel/qwebchannel.js")
    if fh.open(QFile.ReadOnly):
        text = bytes(fh.readAll()).decode("utf-8")
        fh.close()
        return text
    raise RuntimeError("找不到 qwebchannel.js")


class StatePayload:
    """view() 的缓存序列化结果：3 秒轮询在状态未变时不再重算/重序列化。"""
    __slots__ = ("json",)

    def __init__(self, text):
        self.json = text


class _TaskSignals(QObject):
    done = Signal(object)


class _BridgeTask(QRunnable):
    def __init__(self, backend, method, args):
        super().__init__()
        self.backend = backend
        self.method = method
        self.args = args
        self.signals = _TaskSignals()

    def run(self):
        try:
            value = getattr(self.backend, METHOD_MAP[self.method])(*self.args)
            if isinstance(value, StatePayload):
                self.signals.done.emit(("json", value.json))
            elif self.method == "openCloud" and isinstance(value, dict):
                # 附带通知 UI 打开云端查看窗口；renderer 只消费普通返回值。
                self.signals.done.emit(("cloud", value))
            else:
                self.signals.done.emit(("obj", value))
        except Exception as exc:
            self.signals.done.emit(("err", str(exc)[:300]))


class DesktopBridge(QObject):
    resultReady = Signal(int, str)
    eventReady = Signal(str, str)
    cloudPageArrived = Signal(str, str)

    def __init__(self, backend, parent=None):
        super().__init__(parent)
        self.backend = backend
        self.pool = QThreadPool.globalInstance()
        self._tasks = set()

    @Slot(str, str, int)
    def call(self, method, args_json, request_id):
        try:
            args = json.loads(args_json)
            if not isinstance(args, list):
                raise ValueError("参数格式错误")
            if method not in API_METHODS:
                raise ValueError("此操作不可用")
        except Exception as exc:
            self._reply(request_id, {"ok": False, "error": str(exc)[:300]})
            return
        task = _BridgeTask(self.backend, method, args)
        self._tasks.add(task)

        def _finish(payload, task_ref=task, rid=request_id, method=method):
            self._tasks.discard(task_ref)
            kind, body = payload
            if kind == "err":
                self._reply(rid, {"ok": False, "error": body})
            elif kind == "json":
                self.resultReady.emit(rid, '{"ok":true,"value":' + body + "}")
            elif kind == "cloud":
                self.cloudPageArrived.emit(body.get("html", ""), body.get("baseUrl", ""))
                self._reply(rid, {"ok": True, "value": None})
            else:
                self._reply(rid, {"ok": True, "value": body})

        task.signals.done.connect(_finish)
        self.pool.start(task)

    def _reply(self, request_id, obj):
        self.resultReady.emit(request_id, json.dumps(obj, ensure_ascii=False, default=str))

    def send_event(self, name, *args):
        self.eventReady.emit(name, json.dumps(args, ensure_ascii=False, default=str))


class ExternalPage(QWebEnginePage):
    """云端查看窗口：题目链接交给系统浏览器，其余外站导航拦截。"""

    def acceptNavigationRequest(self, url, nav_type, is_main_frame):
        text = url.toString()
        if PROBLEM_RE.match(text):
            os.startfile(text)  # noqa: S606
            return False
        if url.scheme() in ("http", "https") and url.host() not in ("cloud.bdprk.com",):
            return False
        return super().acceptNavigationRequest(url, nav_type, is_main_frame)


class CloudWindow(QMainWindow):
    def __init__(self, html, base_url, parent=None):
        super().__init__(parent)
        self.setWindowTitle("小云端 · LeetCode")
        self.resize(1000, 780)
        self.setAttribute(Qt.WA_DeleteOnClose, True)
        self.profile = QWebEngineProfile("cloud-view", self)
        self.profile.setPersistentCookiesPolicy(QWebEngineProfile.NoPersistentCookies)
        view = QWebEngineView(self)
        page = ExternalPage(self.profile, view)
        view.setPage(page)
        page.setContent(bytes(html, "utf-8"), "text/html", QUrl(base_url))
        self.setCentralWidget(view)


class LoginWindow(QMainWindow):
    """真实登录窗口：与主界面独立的按站点持久 Profile，Cookie 捕获后喂给采集层。"""

    def __init__(self, backend, site, on_closed):
        super().__init__(None)
        self.backend = backend
        self.site = site
        self._on_closed = on_closed
        self.setWindowTitle("登录力扣 · " + ("国际站" if site == "com" else "中国站"))
        self.resize(1100, 820)
        self.setAttribute(Qt.WA_DeleteOnClose, True)

        self.profile = QWebEngineProfile("leetcode-" + site, self)
        self.profile.setPersistentStoragePath(os.path.join(backend.dir, "webview-" + site))
        self.profile.setPersistentCookiesPolicy(QWebEngineProfile.ForcePersistentCookies)
        self.profile.setHttpAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8")
        store = self.profile.cookieStore()
        store.cookieAdded.connect(self._on_cookie)

        self.view = QWebEngineView(self)
        page = QWebEnginePage(self.profile, self.view)
        self.view.setPage(page)
        self.setCentralWidget(self.view)
        self.view.load(QUrl(host_of(site) + "/accounts/login/"))

    def _on_cookie(self, cookie):
        domain = cookie.domain() or ""
        if "leetcode" not in domain:
            return
        expires = None
        if not cookie.expirationDate().isNull():
            expires = cookie.expirationDate().toSecsSinceEpoch()
        self.backend.update_cookie(self.site, {
            "name": bytes(cookie.name()).decode("utf-8", "replace"),
            "value": bytes(cookie.value()).decode("utf-8", "replace"),
            "domain": domain, "path": cookie.path() or "/",
            "secure": cookie.isSecure(), "httpOnly": cookie.isHttpOnly(),
            "expires": expires,
        })

    def closeEvent(self, event):
        super().closeEvent(event)
        self._on_closed()


class MainWindow(QMainWindow):
    def __init__(self, backend):
        super().__init__()
        self.backend = backend
        self.quitting = False
        self.login_window = None
        self.cloud_window = None
        self.signals = BackendSignals()
        self._wire_backend()
        self.setWindowTitle("LeetCode")
        self.resize(1180, 820)
        self.setMinimumSize(840, 640)
        self.setWindowIcon(QIcon(ICON_PATH))

        self.profile = QWebEngineProfile(self)  # 无名 Profile：主界面不落盘
        self.profile.setHttpAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8")
        script = QWebEngineScript()
        script.setName("tracker-bridge")
        script.setInjectionPoint(QWebEngineScript.DocumentCreation)
        script.setWorldId(QWebEngineScript.MainWorld)
        script.setRunsOnSubFrames(False)
        script.setSourceCode(read_qwebchannel_js() + "\n" + _read_bridge_js())
        self.profile.scripts().insert(script)

        self.view = QWebEngineView(self)
        page = QWebEnginePage(self.profile, self.view)  # 显式挂到离线 Profile，确保注入脚本生效
        self.view.setPage(page)
        settings = page.settings()
        settings.setAttribute(QWebEngineSettings.WebAttribute.LocalContentCanAccessFileUrls, True)
        settings.setAttribute(QWebEngineSettings.WebAttribute.LocalContentCanAccessRemoteUrls, False)
        settings.setAttribute(QWebEngineSettings.WebAttribute.ScrollAnimatorEnabled, True)
        self.channel = QWebChannel(page)
        self.bridge = DesktopBridge(backend, self)
        self.channel.registerObject("backend", self.bridge)
        page.setWebChannel(self.channel)
        self.bridge.cloudPageArrived.connect(self.open_cloud_window)
        self.view.load(QUrl.fromLocalFile(os.path.join(WEB_DIR, "index.html")))
        self.setCentralWidget(self.view)

        self.tray = QSystemTrayIcon(QIcon(ICON_PATH), self)
        self.tray_menu = QMenu()
        self.tray.setContextMenu(self.tray_menu)
        self.tray.activated.connect(self._tray_activated)
        self.tray.messageClicked.connect(lambda: self.show_tab("review"))
        self.tray.show()
        self.signals.trayChanged.connect(self.update_tray)
        self.signals.notifyArrived.connect(self._notify)
        self.signals.loginRequested.connect(self.open_login)
        self.signals.closeLogin.connect(self.close_login)
        self.update_tray()

    # ---------- 后端事件 ----------

    def _wire_backend(self):
        self.backend.on_tray = self.signals.trayChanged.emit
        self.backend.on_notify = lambda payload: self.signals.notifyArrived.emit(
            payload.get("title", "LeetCode"), payload.get("body", ""))
        self.backend.on_switch_tab = self.signals.switchTab.emit
        self.backend.on_login_request = self.signals.loginRequested.emit
        self.backend.on_close_login = self.signals.closeLogin.emit

    def _tray_activated(self, reason):
        if reason == QSystemTrayIcon.ActivationReason.DoubleClick:
            self.show_tab("dashboard")

    def update_tray(self):
        try:
            state = self.backend.tray_state()
        except Exception:
            return
        pending = state["todayPendingCount"]
        total = state["todayTaskTotal"]
        tip = (f"今日待复习 {pending} 题 · " if pending > 0
               else ("今日复习达成 · " if state["isDailyGoalMet"] else ""))
        self.tray.setToolTip(f"LeetCode · {tip}今日 {state['attempted']} 题 / {state['submissions']} 次提交")
        if state["isDailyGoalMet"]:
            review_label = "🎉 今日艾宾浩斯复习已达成！"
        elif pending > 0:
            review_label = f"今日艾宾浩斯复习 ({total - pending}/{total} 题)"
        else:
            review_label = "今日复习已达成 🎉"
        self.tray_menu.clear()
        act_open = QAction("打开刷题面板", self)
        act_open.triggered.connect(lambda: self.show_tab("dashboard"))
        act_review = QAction(review_label, self)
        act_review.triggered.connect(lambda: self.show_tab("review"))
        act_collect = QAction("获取提交记录", self)
        act_collect.triggered.connect(self._collect_from_tray)
        act_quit = QAction("退出", self)
        act_quit.triggered.connect(self.exit_app)
        for act in (act_open, act_review, act_collect):
            self.tray_menu.addAction(act)
        self.tray_menu.addSeparator()
        self.tray_menu.addAction(act_quit)

    def _collect_from_tray(self):
        threading.Thread(target=self.backend.collect_safe, daemon=True).start()

    def _notify(self, title, body):
        self.tray.showMessage(title, body, QIcon(ICON_PATH), 12000)

    # ---------- 窗口行为 ----------

    def show_tab(self, tab=None):
        self.showNormal()
        self.raise_()
        self.activateWindow()
        if tab:
            self.bridge.send_event("switch_tab", tab)

    def open_login(self, site):
        existing = self.login_window
        if existing is not None and existing.isVisible() and existing.site == site:
            existing.showNormal()
            existing.raise_()
            existing.activateWindow()
            return
        if existing is not None:
            try:
                existing.close()
            except RuntimeError:
                pass
            self.login_window = None
        self.login_window = LoginWindow(self.backend, site, self._login_closed)
        self.login_window.show()

    def _login_closed(self):
        # WA_DeleteOnClose 会销毁窗口；这里只清引用并触发一次采集探测。
        self.login_window = None
        threading.Thread(target=self.backend.collect_safe, daemon=True).start()

    def close_login(self):
        window = self.login_window
        if window is not None:
            self.login_window = None
            try:
                window.close()
            except RuntimeError:
                pass

    def open_cloud_window(self, html, base_url):
        self.cloud_window = CloudWindow(html, base_url)
        self.cloud_window.show()

    def closeEvent(self, event):
        if self.quitting:
            event.accept()
        elif not QSystemTrayIcon.isSystemTrayAvailable():
            event.accept()
            QApplication.instance().quit()
        else:
            event.ignore()
            self.hide()

    def exit_app(self):
        self.quitting = True
        self.tray.hide()
        QApplication.instance().quit()


class BackendSignals(QObject):
    trayChanged = Signal()
    notifyArrived = Signal(str, str)
    switchTab = Signal(str)
    loginRequested = Signal(str)
    closeLogin = Signal()
    cloudPage = Signal(str, str)


def _read_bridge_js():
    with open(os.path.join(BASE_DIR, "bridge.js"), encoding="utf-8") as fh:
        return fh.read()


def single_instance(app):
    """第二个实例只唤起已有窗口后退出（对齐 Electron requestSingleInstanceLock）。

    握手带 ack 应答：旧进程被强杀后管道可能短暂残留，无应答视为陈旧管道并接管。
    """
    probe = QLocalSocket()
    probe.connectToServer(INSTANCE_NAME)
    if probe.waitForConnected(300):
        probe.write(b"show\n")
        probe.flush()
        ack = probe.waitForReadyRead(500)
        probe.disconnectFromServer()
        if ack:
            return False
    server = QLocalServer()
    QLocalServer.removeServer(INSTANCE_NAME)
    if not server.listen(INSTANCE_NAME):
        return False  # 管道仍被存活实例持有：让位，直接退出
    app._single_server = server

    def _on_connection():
        socket = server.nextPendingConnection()
        if socket:
            socket.readAll()
            socket.write(b"ack\n")
            socket.flush()
            window = app.property("mainWindow")
            if window:
                window.show_tab("dashboard")

    server.newConnection.connect(_on_connection)
    return True


def _install_crash_log(backend):
    """pythonw 启动时 stderr 不可见：未捕获异常与底层崩溃都追加到数据目录 app.log。"""
    import faulthandler
    import traceback
    log_path = os.path.join(backend.dir, "app.log")
    try:
        fh = open(log_path, "a", encoding="utf-8")
        faulthandler.enable(fh)  # 原生段错误等硬崩溃也留下 Python 栈
    except OSError:
        fh = None

    def _hook(kind, value, tb):
        try:
            target = fh if fh else open(log_path, "a", encoding="utf-8")
            target.write(time.strftime("[%Y-%m-%d %H:%M:%S] ") + "".join(
                traceback.format_exception(kind, value, tb)) + "\n")
            if target is not fh:
                target.close()
        except OSError:
            pass

    sys.excepthook = _hook


def main():
    app = QApplication(sys.argv)
    app.setApplicationName("LeetCode")
    app.setApplicationDisplayName("LeetCode")
    app.setQuitOnLastWindowClosed(False)
    app.setWindowIcon(QIcon(ICON_PATH))
    if not single_instance(app):
        return 0
    backend = TrackerBackend()
    _install_crash_log(backend)
    window = MainWindow(backend)
    app.setProperty("mainWindow", window)
    window.show()

    def _ensure_shown():
        """自诊断：Qt 认为已显示但系统层面被吞（如 shell.Run 的 SW_HIDE 经 STARTUPINFO 传入）
        时强制重新显示；用户主动关闭则不打扰。每次启动在 app.log 留一行状态。"""
        try:
            import ctypes
            hwnd = int(window.winId())
            qt_visible = window.isVisible()
            os_visible = bool(ctypes.windll.user32.IsWindowVisible(hwnd))
            if qt_visible and not os_visible:
                window.hide()
                window.showNormal()
                hwnd = int(window.winId())
                os_visible = bool(ctypes.windll.user32.IsWindowVisible(hwnd))
            with open(os.path.join(backend.dir, "app.log"), "a", encoding="utf-8") as fh:
                fh.write(time.strftime("[%Y-%m-%d %H:%M:%S] ") +
                         f"window qt_visible={qt_visible} os_visible={os_visible}\n")
        except Exception:
            pass

    QTimer.singleShot(800, _ensure_shown)
    backend.start()
    timer = QTimer()
    timer.setInterval(15000)
    timer.timeout.connect(backend.tick)
    timer.start()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
