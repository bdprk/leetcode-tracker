"""几何探针：热力图网格是否溢出容器、今日格子是否可见、tooltip 行为。只读。"""
import json, os, sys, time
os.environ["QT_QPA_PLATFORM"] = "offscreen"
os.environ["LC_INSTANCE"] = "LeetCodeDesktop.smoke-geo"
os.environ["QTWEBENGINE_DISABLE_SANDBOX"] = "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PySide6.QtWidgets import QApplication
import app as shell
from backend import TrackerBackend

PROBE = """JSON.stringify({
  innerW: innerWidth,
  heatW: document.getElementById('heatmap').getBoundingClientRect().width,
  monthsW: document.querySelector('.months').getBoundingClientRect().width,
  panelW: document.querySelector('.activity').getBoundingClientRect().width,
  cells: document.querySelectorAll('#heatmap .cell:not(.placeholder)').length,
  lastCell: (()=>{const els=document.querySelectorAll('#heatmap .cell:not(.placeholder)');const e=els[els.length-1];const r=e.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),right:Math.round(r.right),date:e.dataset.date,level:e.className,inView:r.right<=innerWidth&&r.left>=0}})(),
  todayTip: (()=>{const els=document.querySelectorAll('#heatmap .cell:not(.placeholder)');const e=els[els.length-1];e.dispatchEvent(new PointerEvent('pointerenter',{bubbles:true,clientX:600,clientY:300}));const t=document.getElementById('heat-tooltip');return {text:t.textContent,visible:t.classList.contains('visible'),left:t.style.left,top:t.style.top,pos:getComputedStyle(t).position}})()
})"""

def main():
    qapp = QApplication([])
    backend = TrackerBackend()
    win = shell.MainWindow(backend)
    win.show()
    loaded = {"ok": False}
    win.view.page().loadFinished.connect(lambda ok: loaded.__setitem__("ok", ok))
    deadline = time.time() + 60
    while time.time() < deadline and not loaded["ok"]:
        qapp.processEvents(); time.sleep(0.03)
    result = {}
    deadline = time.time() + 45
    while time.time() < deadline:
        qapp.processEvents(); time.sleep(0.1)
        win.view.page().runJavaScript(PROBE, 0, lambda v: result.__setitem__("dom", v))
        if isinstance(result.get("dom"), str) and '"cells"' in result["dom"] and '"todayTip"' in result["dom"]:
            break
    try:
        print("GEO " + json.dumps(json.loads(result.get("dom") or "{}"), ensure_ascii=False, indent=1))
    except Exception as exc:
        print("parse fail:", exc, str(result.get("dom"))[:200])
    win.close(); qapp.processEvents()
    return 0

if __name__ == "__main__":
    sys.exit(main())
