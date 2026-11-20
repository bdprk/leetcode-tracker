"""review.cjs 的 Python 移植：艾宾浩斯复习排期、打卡、统计与筛选。"""
import time
from datetime import datetime, timezone

REVIEW_INTERVALS = [1, 2, 4, 7, 15, 30]  # 艾宾浩斯复习间隔节点（天）


def now_key():
    """当前北京时间的日期字符串。"""
    from lc_core import key
    return key(time.time())


def add_days(date_str, n):
    d = datetime.strptime(date_str, "%Y-%m-%d")
    from datetime import timedelta
    d = (d + timedelta(days=n)).replace(tzinfo=timezone.utc)
    return d.strftime("%Y-%m-%d")


def diff_days(date_a, date_b):
    a = datetime.strptime(date_a, "%Y-%m-%d")
    b = datetime.strptime(date_b, "%Y-%m-%d")
    return round((a - b).total_seconds() / 86400.0)


def _num(value):
    """JS 的 a.number - b.number 语义：字符串数字参与运算，其余按 0。"""
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def aggregate_questions(records):
    """按 slug 汇总题目，输入须按时间升序处理（与 JS 一致：先排序）。"""
    result = {}
    for r in sorted(records, key=lambda row: row["timestamp"]):
        slug = r["slug"]
        q = result.get(slug)
        if q is None:
            q = {
                "slug": slug, "title": r["title"], "number": r.get("number"),
                "difficulty": r.get("difficulty"), "attempts": 0, "fails": 0,
                "everAccepted": False, "firstSubmitTime": r["timestamp"],
                "firstAcceptedTime": None, "lastSubmitTime": r["timestamp"],
                "lastAcceptedTime": None, "lastLang": r.get("lang"),
            }
            result[slug] = q
        q["attempts"] += 1
        q["lastSubmitTime"] = r["timestamp"]
        q["lastLang"] = r.get("lang")
        if r["status"] == "Accepted":
            q["everAccepted"] = True
            if not q["firstAcceptedTime"]:
                q["firstAcceptedTime"] = r["timestamp"]
            q["lastAcceptedTime"] = r["timestamp"]
        else:
            q["fails"] += 1
    return result


def _limit(options):
    """JS Number() 语义的每日配额解析：非正数回落到默认 5。"""
    from lc_core import _number
    value = _number(options.get("dailyLimit"))
    return int(value) if value is not None and value > 0 else 5


def compute_review_schedule(records, reviews=None, today=None, options=None):
    from lc_core import key
    reviews = reviews or {}
    options = options or {}
    today = today or now_key()
    daily_limit = _limit(options)

    items = []
    questions_map = aggregate_questions(records)
    for slug, q in questions_map.items():
        # 复习只覆盖已经学会过的题；失败提交保留在历史中，不进入任何复习视图。
        if not q["everAccepted"]:
            continue
        is_old_question = key(q["firstAcceptedTime"]) < today
        saved = reviews.get(slug)
        # 旧版本把首次做题当复习：仅修复无来源标记的首次自动推进。
        invalid_first_review = bool(saved) and saved.get("lastReviewedDate", "") <= key(q["firstAcceptedTime"]) and not saved.get("source")
        existing = None if invalid_first_review else saved
        last_submit_date = key(q["lastSubmitTime"])
        last_accepted_date = key(q["lastAcceptedTime"]) if q["lastAcceptedTime"] else None

        stage = (existing or {}).get("stage") or 1
        review_count = (existing or {}).get("reviewCount") or 0
        last_reviewed_date = (existing or {}).get("lastReviewedDate")
        next_review_date = (existing or {}).get("nextReviewDate")
        mastered = bool((existing or {}).get("mastered")) or stage >= 7

        if not next_review_date:
            next_review_date = add_days(last_accepted_date or last_submit_date, 1)

        reviewed_today = is_old_question and last_reviewed_date == today
        days_since_last_activity = diff_days(today, last_reviewed_date or last_accepted_date or last_submit_date)
        is_ebbinghaus_node = is_old_question and not (existing or {}).get("nextReviewDate") and days_since_last_activity in REVIEW_INTERVALS

        is_due = is_old_question and not mastered and not reviewed_today and next_review_date <= today
        is_overdue = is_old_question and not mastered and not reviewed_today and next_review_date < today
        overdue_days = max(0, diff_days(today, next_review_date)) if is_overdue else 0

        # 艾宾浩斯优先级：昨天新题 > 周期节点 > 错题 > 早期阶段/难度/逾期
        priority = 0
        if is_due or is_ebbinghaus_node:
            if days_since_last_activity == 1:
                priority += 100
            elif is_ebbinghaus_node:
                priority += 60
            if q["fails"] > 0:
                priority += min(40, q["fails"] * 12)
            priority += (7 - min(6, stage)) * 4
            if q["difficulty"] == "HARD":
                priority += 8
            elif q["difficulty"] == "MEDIUM":
                priority += 4
            if overdue_days > 0:
                priority += min(20, overdue_days * 2)

        items.append({
            "slug": slug, "isOldQuestion": is_old_question, "title": q["title"],
            "number": q["number"], "difficulty": q["difficulty"], "attempts": q["attempts"],
            "fails": q["fails"], "everAccepted": q["everAccepted"],
            "lastSubmitDate": last_submit_date, "lastAcceptedDate": last_accepted_date,
            "stage": stage,
            "stageInterval": REVIEW_INTERVALS[min(stage - 1, len(REVIEW_INTERVALS) - 1)],
            "reviewCount": review_count, "lastReviewedDate": last_reviewed_date,
            "nextReviewDate": next_review_date, "mastered": mastered,
            "reviewedToday": reviewed_today, "isDue": is_due, "isOverdue": is_overdue,
            "overdueDays": overdue_days, "daysSinceLastActivity": days_since_last_activity,
            "isEbbinghausNode": is_ebbinghaus_node, "priority": priority,
            "isTodayTask": False,
        })

    # 每日配额保护：先计入今日已完成，剩余配额从候选池按优先级截取
    completed_today = [i for i in items if i["reviewedToday"]]
    candidates = [i for i in items if not i["reviewedToday"] and not i["mastered"] and (i["isDue"] or i["isEbbinghausNode"])]
    candidates.sort(key=lambda a: (-a["priority"], _num(a["number"])))
    quota_remaining = max(0, daily_limit - len(completed_today))
    for item in completed_today:
        item["isTodayTask"] = True
    for item in candidates[:quota_remaining]:
        item["isTodayTask"] = True
    return items


def apply_review_action(reviews, slug, action, today=None, source="manual"):
    from lc_core import key
    today = today or now_key()
    if action not in ("pass", "fail", "master", "reset"):
        raise ValueError("不支持的复习操作")
    current = reviews.get(slug) or {"stage": 1, "reviewCount": 0, "lastReviewedDate": None, "nextReviewDate": today, "mastered": False}
    updated = dict(reviews)
    stage = current.get("stage") or 1
    review_count = current.get("reviewCount") or 0
    mastered = bool(current.get("mastered"))

    if action == "pass":
        review_count += 1
        stage += 1
        if stage > 6:
            stage = 7
            mastered = True
            next_review_date = add_days(today, 60)
        else:
            mastered = False
            next_review_date = add_days(today, REVIEW_INTERVALS[stage - 1])
    elif action == "fail":
        review_count += 1
        stage = 1
        mastered = False
        next_review_date = add_days(today, 1)
    elif action == "master":
        stage = 7
        mastered = True
        next_review_date = add_days(today, 90)
    else:  # reset
        stage = 1
        mastered = False
        next_review_date = today

    updated[slug] = {
        "stage": stage, "reviewCount": review_count, "lastReviewedDate": today,
        "nextReviewDate": next_review_date, "mastered": mastered,
        "source": source, "updatedAt": int(time.time() * 1000),
    }
    return updated


def batch_master_older_than(records, reviews, days_threshold=30, today=None):
    today = today or now_key()
    schedule = compute_review_schedule(records, reviews, today)
    updated = dict(reviews)
    count = 0
    for item in schedule:
        if not item["mastered"] and item["daysSinceLastActivity"] >= days_threshold:
            saved = updated.get(item["slug"]) or {}
            updated[item["slug"]] = {
                "stage": 7,
                "reviewCount": saved.get("reviewCount") or 0,
                "lastReviewedDate": saved.get("lastReviewedDate"),
                "source": "archive",
                "nextReviewDate": add_days(today, 90),
                "mastered": True,
                "updatedAt": int(time.time() * 1000),
            }
            count += 1
    return {"reviews": updated, "count": count}


def auto_sync_reviews_with_submissions(records, reviews=None, today=None):
    """今日 Accepted 自动打卡：仅限此前（北京时间更早日子）已通过过的旧题。"""
    from lc_core import key
    reviews = reviews or {}
    today = today or now_key()
    updated = dict(reviews)
    changed = False

    for slug, question in aggregate_questions(records).items():
        saved = updated.get(slug)
        if saved and not saved.get("source") and saved.get("lastReviewedDate", "") <= key(
                question["firstAcceptedTime"] if question["firstAcceptedTime"] else question["firstSubmitTime"]):
            del updated[slug]
            changed = True

    old_slugs = {r["slug"] for r in records if r["status"] == "Accepted" and key(r["timestamp"]) < today}
    today_accepted = [r for r in records if r["status"] == "Accepted" and key(r["timestamp"]) == today and r["slug"] in old_slugs]
    accepted_slugs = []
    seen = set()
    for r in today_accepted:
        if r["slug"] not in seen:
            seen.add(r["slug"])
            accepted_slugs.append(r["slug"])

    for slug in accepted_slugs:
        existing = updated.get(slug)
        if not existing or existing.get("lastReviewedDate") != today:
            updated = apply_review_action(updated, slug, "pass", today, "submission")
            changed = True
    return {"reviews": updated, "changed": changed}


def review_stats(items, today=None, options=None):
    options = options or {}
    today = today or now_key()
    daily_limit = _limit(options)

    today_task_total = 0
    today_pending_count = 0
    reviewed_today_count = 0
    mastered_count = 0
    total_review_count = 0
    natural_due_count = 0
    failed_count = 0

    from datetime import timedelta
    today_dt = datetime.strptime(today, "%Y-%m-%d")
    forecast_map = {}
    for i in range(7):
        d = (today_dt + timedelta(days=i)).replace(tzinfo=timezone.utc)
        forecast_map[d.strftime("%Y-%m-%d")] = 0

    for item in items:
        if item["reviewedToday"]:
            reviewed_today_count += 1
        if item["mastered"]:
            mastered_count += 1
        if item["isTodayTask"]:
            today_task_total += 1
            if not item["reviewedToday"]:
                today_pending_count += 1
        if not item["reviewedToday"] and not item["mastered"] and (item["isDue"] or item["isEbbinghausNode"]):
            natural_due_count += 1
        if item["fails"] > 0:
            failed_count += 1
        total_review_count += item.get("reviewCount") or 0
        next_date = item.get("nextReviewDate")
        if not item["mastered"] and next_date and next_date in forecast_map:
            forecast_map[next_date] += 1

    forecast = []
    for date, count in forecast_map.items():
        forecast.append({
            "date": date,
            "dayLabel": "今天" if date == today else date[5:],
            "count": min(count, daily_limit * 2),
        })

    return {
        "dailyLimit": daily_limit,
        "totalQuestions": len(items),
        "todayTaskTotal": today_task_total,
        "todayPendingCount": today_pending_count,
        "isDailyGoalMet": today_task_total > 0 and today_pending_count == 0,
        "naturalDueCount": natural_due_count,
        "reviewedTodayCount": reviewed_today_count,
        "masteredCount": mastered_count,
        "failedCount": failed_count,
        "totalReviewCount": total_review_count,
        "forecast": forecast,
    }


def filter_review_items(items, filt="today_tasks", search=""):
    filtered = list(items)

    if filt == "today_tasks":
        filtered = [i for i in filtered if i["isTodayTask"]]
        filtered.sort(key=lambda a: (a["reviewedToday"], -a["priority"], _num(a["number"])))
    elif filt == "due":
        filtered = [i for i in filtered if (i["isDue"] or i["isEbbinghausNode"]) and not i["mastered"]]
        filtered.sort(key=lambda a: (-a["priority"], _num(a["number"])))
    elif filt == "fails":
        filtered = [i for i in filtered if i["fails"] > 0]
        filtered.sort(key=lambda a: (-a["fails"], -a["priority"]))
    elif filt == "done":
        filtered = [i for i in filtered if i["reviewedToday"]]
        filtered.sort(key=lambda a: a.get("lastReviewedDate") or "", reverse=True)
    elif filt == "mastered":
        filtered = [i for i in filtered if i["mastered"]]
        filtered.sort(key=lambda a: str(a.get("number") or ""))
    else:
        filtered.sort(key=lambda a: (a.get("nextReviewDate") or "", -a["priority"]))

    query = (search or "").strip().lower()
    if query:
        filtered = [i for i in filtered if any(
            query in str(v or "").lower() for v in (i.get("title"), i.get("slug"), i.get("number")))]
    return filtered
