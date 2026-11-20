"""core.cjs 的 Python 移植：北京时间日期、记录合并、提交规范化与统计。"""
import math
from datetime import datetime, timezone, timedelta

CN_TZ = timezone(timedelta(hours=8))


def key(timestamp):
    """Unix 秒 -> 北京时间日期字符串（与 JS 版 key() 一致）。"""
    dt = datetime.fromtimestamp(timestamp, tz=CN_TZ)
    return dt.strftime("%Y-%m-%d")


def _number(value):
    """模拟 JS Number() 的宽松转换；无法转换时返回 None（NaN 语义）。"""
    if value is None:
        return None
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, (int, float)):
        return float(value)
    try:
        text = str(value).strip()
        if not text:
            return None
        return float(text)
    except (TypeError, ValueError):
        return None


def merge(records, incoming):
    """按 account:site:id 去重合并，新记录覆盖旧记录，按时间倒序。"""
    index = {}
    for row in records:
        index[row["account"] + ":" + row["site"] + ":" + str(row["id"])] = row
    for row in incoming:
        index[row["account"] + ":" + row["site"] + ":" + str(row["id"])] = row
    return sorted(index.values(), key=lambda r: -float(r["timestamp"]))


def normalize(row, site, account):
    """采集行 -> 本地存储记录；缺关键字段时报错，绝不保存代码或凭证。"""
    if not isinstance(row, dict):
        raise ValueError("力扣提交接口字段发生变化，未保存不完整记录")
    question = row.get("question") if isinstance(row.get("question"), dict) else {}
    slug = row.get("title_slug") or row.get("titleSlug") or question.get("titleSlug")
    raw_id = row.get("id") if row.get("id") is not None else row.get("submissionId")
    raw_id = str(raw_id) if raw_id is not None else ""
    timestamp = _number(row.get("timestamp") if row.get("timestamp") is not None else row.get("submitTime"))
    if not raw_id or not slug or timestamp is None or not math.isfinite(timestamp):
        raise ValueError("力扣提交接口字段发生变化，未保存不完整记录")
    status = row.get("status_display") or row.get("statusDisplay")
    if not status and row.get("status") == 10:
        status = "Accepted"
    if not status:
        raise ValueError("提交结果缺失，请稍后刷新")
    title = question.get("translatedTitle") or row.get("title") or question.get("title") or slug
    number = question.get("questionFrontendId") or row.get("number") or ""
    difficulty = question.get("difficulty") or row.get("difficulty") or ""
    return {
        "id": raw_id,
        "site": site,
        "account": account,
        "slug": slug,
        "title": title,
        "number": str(number) if number is not None else "",
        "difficulty": difficulty,
        "timestamp": timestamp,
        "status": status,
        "lang": row.get("lang") or "Unknown",
    }


def history_view(records, mode="history", date=None, search=""):
    rows = records
    if mode == "today" and date is not None:
        rows = [r for r in records if key(r["timestamp"]) == date]
    if mode == "problems":
        questions = {}
        for row in sorted(rows, key=lambda r: r["timestamp"]):
            qid = row["site"] + ":" + row["slug"]
            prior = questions.get(qid)
            if prior is None:
                item = dict(row)
                item["attempts"] = 1
                item["everAccepted"] = row["status"] == "Accepted"
                questions[qid] = item
            else:
                prior["attempts"] += 1
                prior["everAccepted"] = prior["everAccepted"] or row["status"] == "Accepted"
        rows = list(questions.values())
    query = (search or "").strip().lower()
    if query:
        rows = [r for r in rows if any(
            query in str(r.get(field) or "").lower() for field in ("title", "slug", "number"))]
    return sorted(rows, key=lambda r: -float(r["timestamp"]))


def summary(records, date):
    rows = [r for r in records if key(r["timestamp"]) == date]
    return {
        "rows": rows,
        "attempted": len({r["site"] + ":" + r["slug"] for r in rows}),
        "accepted": len({r["site"] + ":" + r["slug"] for r in rows if r["status"] == "Accepted"}),
        "submissions": len(rows),
    }
