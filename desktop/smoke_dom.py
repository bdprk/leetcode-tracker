"""DOM 渲染断言：真实迁移数据下，概览/热力图/复习面板是否真正渲染出内容。

运行：./.venv/Scripts/python.exe smoke_dom.py
"""
import json
import os
import sys
import time

os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["LC_INSTANCE"] = "LeetCodeDesktop.smoke-dom"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from PySide6.QtWidgets import QApplication  # noqa: E402

import app as shell  # noqa: E402
from backend import TrackerBackend  # noqa: E402

PROBE = """JSON.stringify({
  title: document.title,
  rows: document.querySelectorAll('#rows tr').length,
  firstRow: (document.querySelector('#rows tr .problem')||{}).textContent || '',
  cells: document.querySelectorAll('#heatmap .cell:not(.placeholder)').length,
  accepted: document.getElementById('accepted').textContent,
  historical: document.getElementById('historical').textContent,
  account: document.getElementById('account').textContent,
  reviewRows: document.querySelectorAll('#review-rows tr').length,
  reviewStat: document.getElementById('rev-stat-mastered').textContent,
  banner: !document.getElementById('review-banner').hidden,
  navBadge: document.getElementById('review-nav-badge').textContent
})"""


def main():
    qapp = QApplication([])
    backend = TrackerBackend()  # 真实数据，只读
    win = shell.MainWindow(backend)
    win.show()
    loaded = {"ok": False}
    win.view.page().loadFinished.connect(lambda ok: loaded.__setitem__("ok", ok))
    deadline = time.time() + 60
    while time.time() < deadline and not loaded["ok"]:
        qapp.processEvents()
        time.sleep(0.03)
    result = {}
    deadline = time.time() + 45
    while time.time() < deadline:
        qapp.processEvents()
        time.sleep(0.1)
        win.view.page().runJavaScript(PROBE, 0, lambda v: result.__setitem__("dom", v))
        if isinstance(result.get("dom"), str) and '"rows"' in result["dom"]:
            rows = json.loads(result["dom"])
            if rows["rows"] > 0 and rows["cells"] > 300:  # 渲染齐了
                break
    checks = {}
    try:
        dom = json.loads(result.get("dom") or "{}")
        checks["page_title"] = dom.get("title") == "LeetCode"
        checks["table_rows_rendered"] = dom.get("rows", 0) > 0
        checks["first_row_text"] = dom.get("firstRow", "")[:24]
        checks["heatmap_cells"] = dom.get("cells", 0)
        checks["today_accepted"] = dom.get("accepted")
        checks["historical_unique"] = dom.get("historical")
        checks["account_badge"] = dom.get("account")
        checks["review_rows"] = dom.get("reviewRows", 0)
        checks["review_mastered_stat"] = dom.get("reviewStat")
        checks["review_banner_visible"] = dom.get("banner")
        checks["review_nav_badge"] = dom.get("navBadge")
        checks["records_in_store"] = len(backend.store.get("records", []))
    except Exception as exc:
        checks["parse"] = str(exc)
    win.close()
    qapp.processEvents()
    print("DOM " + json.dumps(checks, ensure_ascii=False))
    must = ["page_title", "table_rows_rendered", "review_banner_visible"]
    return 1 if any(not checks.get(k) for k in must) else 0


if __name__ == "__main__":
    sys.exit(main())
