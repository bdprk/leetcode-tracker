"""core.cjs 测试套件的移植（core.test.cjs）。"""
import time
import pytest

from lc_core import key, merge, normalize, summary, history_view


def test_北京时间_题目去重与多次提交():
    from datetime import datetime, timezone
    timestamp = datetime(2026, 10, 14, 16, 1, tzinfo=timezone.utc).timestamp()
    # 等价于 Date.parse('2026-10-14T16:01:00Z')/1000（北京时间 10-15 00:01）
    assert key(timestamp) == "2026-10-15"
    rows = [
        {"slug": "two-sum", "site": "cn", "timestamp": timestamp, "status": "Wrong Answer"},
        {"slug": "two-sum", "site": "cn", "timestamp": timestamp, "status": "Accepted"},
    ]
    result = summary(rows, "2026-10-15")
    assert result["attempted"] == 1
    assert result["accepted"] == 1
    assert result["submissions"] == 2


def test_提交ID去重并隔离站点和账号():
    row = {"id": "1", "site": "cn", "account": "a", "timestamp": 1, "status": "Wrong Answer"}
    result = merge([row], [{**row, "status": "Accepted"}, {**row, "account": "b"}])
    assert len(result) == 2
    assert next(r for r in result if r["account"] == "a")["status"] == "Accepted"


def test_采集数据不含代码或登录凭证_字段缺失时报错():
    row = normalize(
        {"id": 1, "title_slug": "two-sum", "title": "两数之和",
         "timestamp": "1700000000", "status_display": "Accepted", "code": "secret"},
        "cn", "a")
    assert "code" not in row
    assert row["id"] == "1"
    with pytest.raises(ValueError):
        normalize({}, "cn", "a")


def test_中国站无slug的提交通过题目目录补齐元数据():
    row = normalize({
        "id": 123, "title": "两数之和", "timestamp": 1700000000, "status_display": "Accepted",
        "question": {"titleSlug": "two-sum", "translatedTitle": "两数之和",
                     "questionFrontendId": "1", "difficulty": "Easy"},
    }, "cn", "a")
    assert row["slug"] == "two-sum"
    assert row["number"] == "1"
    assert row["difficulty"] == "Easy"


def test_历史视图按题目去重_保留通过情况并支持题号搜索():
    records = [
        {"site": "cn", "slug": "two-sum", "title": "两数之和", "number": "1", "timestamp": 1700000000, "status": "Accepted"},
        {"site": "cn", "slug": "two-sum", "title": "两数之和", "number": "1", "timestamp": 1700000100, "status": "Wrong Answer"},
    ]
    rows = history_view(records, mode="problems", search="1")
    assert len(rows) == 1
    assert rows[0]["attempts"] == 2
    assert rows[0]["everAccepted"] is True
    assert len(history_view(records, mode="history")) == 2
