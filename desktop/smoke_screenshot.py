"""渲染截图冒烟：加载真实迁移数据，抓取主界面 PNG 供人工/视觉检查。

运行：./.venv/Scripts/python.exe smoke_screenshot.py  ->  smoke-dashboard.png
注意：只读打开真实 tracker.json，不触发任何写操作/网络。
"""
import os
import sys
import time

os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["LC_INSTANCE"] = "LeetCodeDesktop.smoke-shot"
os.environ["QTWEBENGINE_DISABLE_SANDBOX"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PySide6.QtWidgets import QApplication  # noqa: E402

import app as shell  # noqa: E402
from backend import TrackerBackend  # noqa: E402


def main():
    qapp = QApplication([])
    backend = TrackerBackend()  # 真实数据（已迁移），只读
    win = shell.MainWindow(backend)
    win.show()

    deadline = time.time() + 60
    loaded = {"ok": False}
    win.view.page().loadFinished.connect(lambda ok: loaded.__setitem__("ok", ok))
    while time.time() < deadline and not loaded["ok"]:
        qapp.processEvents()
        time.sleep(0.03)
    # 给渲染/动效留点时间，再多转几圈事件循环
    end = time.time() + 3
    while time.time() < end:
        qapp.processEvents()
        time.sleep(0.02)
    pix = win.view.grab()
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "smoke-dashboard.png")
    pix.save(out)
    print("SHOT", out, pix.width(), "x", pix.height(),
          "records=", len(backend.store.get("records", [])))
    win.close()
    qapp.processEvents()
    return 0


if __name__ == "__main__":
    sys.exit(main())
