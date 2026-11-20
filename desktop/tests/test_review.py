"""review.cjs 测试套件的移植（review.test.cjs）。"""
from datetime import datetime, timezone

import pytest

from lc_review import (
    REVIEW_INTERVALS, add_days, diff_days, aggregate_questions,
    compute_review_schedule, apply_review_action, batch_master_older_than,
    auto_sync_reviews_with_submissions, review_stats, filter_review_items,
)


def test_日期工具函数计算正确():
    assert add_days("2026-10-15", 1) == "2026-10-16"
    assert add_days("2026-10-15", 7) == "2026-10-22"
    assert diff_days("2026-10-16", "2026-10-15") == 1
    assert diff_days("2026-10-15", "2026-10-16") == -1


def test_艾宾浩斯每日配额保护_避免单日复习题量过载():
    today = "2026-10-16"
    yesterday_ts = datetime(2026, 10, 15, 12, 0, tzinfo=timezone.utc).timestamp()
    records = [{
        "slug": f"prob-{i}", "title": f"题目 {i}", "number": str(i + 1), "difficulty": "MEDIUM",
        "status": "Accepted", "timestamp": yesterday_ts - i * 60, "lang": "C++",
    } for i in range(20)]

    schedule = compute_review_schedule(records, {}, today, {"dailyLimit": 5})
    stats = review_stats(schedule, today, {"dailyLimit": 5})
    assert stats["dailyLimit"] == 5
    assert stats["todayTaskTotal"] == 5
    assert stats["todayPendingCount"] == 5

    today_tasks = filter_review_items(schedule, "today_tasks")
    assert len(today_tasks) == 5

    updated_reviews = apply_review_action({}, today_tasks[0]["slug"], "pass", today)
    updated_schedule = compute_review_schedule(records, updated_reviews, today, {"dailyLimit": 5})
    updated_stats = review_stats(updated_schedule, today, {"dailyLimit": 5})
    assert updated_stats["todayPendingCount"] == 4
    assert updated_stats["reviewedTodayCount"] == 1


def test_打卡操作pass推进阶段_fail重置阶段():
    today = "2026-10-16"
    reviews = apply_review_action({}, "two-sum", "pass", today)
    assert reviews["two-sum"]["stage"] == 2
    assert reviews["two-sum"]["nextReviewDate"] == "2026-10-18"
    assert reviews["two-sum"]["reviewCount"] == 1

    reviews = apply_review_action(reviews, "two-sum", "pass", "2026-10-18")
    assert reviews["two-sum"]["stage"] == 3
    assert reviews["two-sum"]["nextReviewDate"] == "2026-10-22"

    reviews = apply_review_action(reviews, "two-sum", "fail", "2026-10-22")
    assert reviews["two-sum"]["stage"] == 1
    assert reviews["two-sum"]["nextReviewDate"] == "2026-10-23"


def ts(date):
    return datetime.strptime(date, "%Y-%m-%d").replace(hour=4, tzinfo=timezone.utc).timestamp()


def record(slug, date, status="Accepted"):
    return {"slug": slug, "title": slug, "number": "1", "timestamp": ts(date), "status": status}


def test_今日首次做题不算复习_次日进入推荐_旧题今日通过只打卡一次():
    records = [record("new", "2026-10-17"), record("old", "2026-10-16"), record("old", "2026-10-17")]
    result = auto_sync_reviews_with_submissions(records, {}, "2026-10-17")
    assert "new" not in result["reviews"]
    assert result["reviews"]["old"]["reviewCount"] == 1
    assert auto_sync_reviews_with_submissions(records, result["reviews"], "2026-10-17")["changed"] is False
    items = compute_review_schedule(records, result["reviews"], "2026-10-17")
    assert next(i for i in items if i["slug"] == "new")["reviewedToday"] is False
    assert next(i for i in items if i["slug"] == "new")["isTodayTask"] is False
    assert next(i for i in compute_review_schedule(records, result["reviews"], "2026-10-18") if i["slug"] == "new")["isTodayTask"] is True


def test_修复旧版本首次自动打卡_手动未来排期不被间隔节点提前抽取():
    records = [record("new", "2026-10-17"), record("old", "2026-10-16")]
    reviews = {
        "new": {"stage": 2, "reviewCount": 1, "lastReviewedDate": "2026-10-17", "nextReviewDate": "2026-10-19"},
        "old": {"stage": 2, "reviewCount": 1, "lastReviewedDate": "2026-10-16", "nextReviewDate": "2026-10-20", "source": "manual"},
    }
    items = compute_review_schedule(records, reviews, "2026-10-17")
    assert next(i for i in items if i["slug"] == "new")["reviewCount"] == 0
    assert next(i for i in items if i["slug"] == "new")["nextReviewDate"] == "2026-10-18"
    assert next(i for i in items if i["slug"] == "old")["isTodayTask"] is False


def test_从未通过的题从所有复习视图_统计和批量归档排除_即使有旧打卡():
    records = [record("failed", "2026-09-01", "Wrong Answer"), record("passed", "2026-10-16"),
               record("passed", "2026-10-17", "Wrong Answer")]
    reviews = {"failed": {"stage": 2, "reviewCount": 1, "lastReviewedDate": "2026-10-17", "nextReviewDate": "2026-10-17"}}
    items = compute_review_schedule(records, reviews, "2026-10-17")
    assert [i["slug"] for i in items] == ["passed"]
    for filt in ["today_tasks", "due", "fails", "done", "mastered", "all"]:
        assert not any(i["slug"] == "failed" for i in filter_review_items(items, filt))
    assert review_stats(items, "2026-10-17")["totalQuestions"] == 1
    assert batch_master_older_than(records, {}, 30, "2026-10-17")["count"] == 0
    assert items[0]["isTodayTask"] is True


def test_以前只失败_今天首次通过仍是首次学习_明天才开始复习():
    records = [record("first-pass", "2026-10-15", "Wrong Answer"), record("first-pass", "2026-10-17")]
    synced = auto_sync_reviews_with_submissions(records, {}, "2026-10-17")
    assert "first-pass" not in synced["reviews"]
    item = compute_review_schedule(records, synced["reviews"], "2026-10-17")[0]
    assert item["reviewedToday"] is False
    assert item["isTodayTask"] is False
    assert item["nextReviewDate"] == "2026-10-18"
    assert compute_review_schedule(records, {}, "2026-10-18")[0]["isTodayTask"] is True
