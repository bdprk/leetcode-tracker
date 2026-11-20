"""collect.cjs 测试套件的移植（collect.test.cjs）。"""
from lc_collect import plan_submission_page


def test_增量页有新旧混合时只处理新记录并停止继续翻旧页():
    known = {"2": {"status": "Accepted"}, "1": {"status": "Wrong Answer"}}
    page = plan_submission_page([{"id": 3}, {"id": 2}, {"id": 1}], known)
    assert page["rows"] == [{"id": 3}]
    assert page["reachedKnown"] is True
    assert plan_submission_page([{"id": 2}], known)["rows"] == []


def test_新提交跨多页时继续获取_历史导入不受增量截止影响():
    known = {"1": {"status": "Accepted"}}
    assert plan_submission_page([{"id": 3}, {"id": 2}], known)["reachedKnown"] is False
    assert plan_submission_page([{"id": 2}, {"id": 1}], known, True) == {
        "rows": [{"id": 2}, {"id": 1}], "reachedKnown": False}


def test_正在判题的已知提交不能作为截止点():
    known = {"1": {"status": "Pending"}}
    assert plan_submission_page([{"id": 1}], known) == {"rows": [{"id": 1}], "reachedKnown": False}
