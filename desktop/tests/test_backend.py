"""后端级测试：假 HTTP 客户端隔离网络，验证采集/设置/迁移移植语义。"""
import json

import pytest
import secure_store
import backend as backend_mod
from backend import TrackerBackend


class FakeClient:
    calls = []
    submissions = None
    recent = None  # com 站 graphql recentSubmissionList

    def __init__(self, cookies, site="cn"):
        self.site = site
        self.host = "https://leetcode." + ("com" if site == "com" else "cn")

    def request_json(self, url, method="GET", body=None, headers=None, history=False):
        FakeClient.calls.append((self.site, url, body))
        if "/graphql/" in url and "userStatus" in (body or ""):
            return {"data": {"userStatus": {"isSignedIn": True, "username": "tester"}}}
        if "/graphql/" in url and "recentSubmissionList" in (body or ""):
            return {"data": {"recentSubmissionList": FakeClient.recent or []}}
        if "/graphql/" in url and "submissionDetails" in (body or ""):
            return {"data": {"submissionDetails": {"question": {
                "titleSlug": "two-sum", "title": "Two Sum",
                "questionFrontendId": "1", "difficulty": "Easy"}}}}
        if "/api/submissions/" in url:
            return FakeClient.submissions(url)
        raise AssertionError("unexpected url " + url)


@pytest.fixture
def be(tmp_path, monkeypatch):
    FakeClient.calls = []
    FakeClient.submissions = lambda url: {"submissions_dump": [], "has_next": False}
    FakeClient.recent = []
    monkeypatch.setattr(backend_mod, "LeetCodeClient", FakeClient)
    return TrackerBackend(store_path=str(tmp_path / "tracker.json"), migrate_sources=[])


def test_cn_增量采集(be):
    FakeClient.submissions = lambda url: {"submissions_dump": [
        {"id": 5001, "title_slug": "two-sum", "title": "两数之和", "timestamp": 1700000000,
         "status_display": "Accepted", "lang": "Python3"}], "has_next": False, "last_key": None}
    view = be.collect()
    assert be.store["account"] == "tester"
    assert len(be.store["records"]) == 1
    rec = be.store["records"][0]
    assert rec["slug"] == "two-sum"
    assert rec["site"] == "cn"
    assert rec["status"] == "Accepted"
    assert be.store["imports"]["cn:tester"]["complete"] is True
    assert view["reviewStats"] is not None


def test_com_采集走_graphql最近提交并补齐题目信息(be):
    be.store["site"] = "com"
    FakeClient.recent = [{"id": "6001", "title": "Two Sum", "titleSlug": "two-sum",
                          "timestamp": "1700000100", "statusDisplay": "Accepted", "lang": "cpp"}]
    be.collect()
    rec = next(r for r in be.store["records"] if r["site"] == "com")
    assert rec["slug"] == "two-sum"
    assert rec["number"] == "1"
    assert rec["difficulty"] == "Easy"
    # profile 探测 + graphql 最近提交 + 题目详情 = 3 次请求
    assert len(FakeClient.calls) == 3


def test_增量采集_遇到已知最终结果即截止(be):
    be.store["records"] = [{"id": "1", "site": "cn", "account": "tester", "slug": "a",
                            "title": "a", "number": "1", "difficulty": "Easy",
                            "timestamp": 1, "status": "Accepted", "lang": "Python3"}]
    be.store["account"] = "tester"
    FakeClient.submissions = lambda url: {"submissions_dump": [
        {"id": 2, "title_slug": "b", "title": "b", "timestamp": 5,
         "status_display": "Accepted", "lang": "Python3"},
        {"id": 1, "title_slug": "a", "timestamp": 1, "status_display": "Accepted", "lang": "Python3"}],
        "has_next": True}
    be.collect()
    # 增量截停在已知记录时：本批新记录已保存，但「全量历史」并未导入完（complete 仅由 reachedEnd 驱动）
    assert be.store["imports"]["cn:tester"]["complete"] is False
    assert len(FakeClient.calls) == 2  # profile + 1 页
    assert len(be.store["records"]) == 2


def test_未登录时报错文案(be, monkeypatch):
    def guarded(self, url, method="GET", body=None, headers=None, history=False):
        if "userStatus" in (body or ""):
            return {"data": {"userStatus": {"isSignedIn": False}}}
        raise AssertionError("未登录时不应继续采集请求")

    monkeypatch.setattr(FakeClient, "request_json", guarded)
    with pytest.raises(Exception, match="请先登录力扣账号"):
        be.collect()


def test_登录跟随所选站点_未保存也立即切换(be):
    be.store["account"] = "someone"
    be.store["lastCollected"] = "x"
    view = be.login("com")
    assert be.store["site"] == "com"
    assert be.store["account"] == ""
    assert be.store["lastCollected"] is None
    # 已持久化到磁盘
    on_disk = json.loads(open(be.store_path, encoding="utf-8").read())
    assert on_disk["site"] == "com"
    assert view["site"] == "com"


def test_登录同站不重置账号(be):
    be.store["account"] = "keeper"
    be.login("cn")  # 当前已是 cn
    assert be.store["account"] == "keeper"


def test_登录站点无效(be):
    with pytest.raises(Exception, match="站点无效"):
        be.login("jp")


def test_切换站点重置账号(be):
    be.store["account"] = "someone"
    be.save_settings({"site": "com", "auto": True, "token": ""})
    assert be.store["site"] == "com"
    assert be.store["account"] == ""
    assert be.store["lastCollected"] is None
    be.save_settings({"site": "cn", "auto": True})
    assert be.store["site"] == "cn"


def test_站点无效报错(be):
    with pytest.raises(Exception, match="站点无效"):
        be.save_settings({"site": "jp"})


def test_迁移合并两代旧数据(tmp_path):
    legacy_electron = tmp_path / "electron.json"
    legacy_electron.write_text(json.dumps({
        "records": [{"id": "1", "site": "cn", "account": "a", "slug": "x", "title": "x",
                     "timestamp": 10, "status": "Accepted", "lang": "py"}],
        "account": "a", "reviews": {"x": {"stage": 2}},
        "token": "not-a-valid-dpapi-payload",
    }), encoding="utf-8")
    legacy_native = tmp_path / "native.json"
    legacy_native.write_text(json.dumps({
        "records": [{"id": "1", "site": "cn", "account": "a", "slug": "x", "title": "x",
                     "timestamp": 11, "status": "Accepted", "lang": "Python3"},
                    {"id": "2", "site": "cn", "account": "a", "slug": "y", "title": "y",
                     "timestamp": 12, "status": "Accepted", "lang": "Python3"}],
        "account": "a", "reviews": {"x": {"stage": 3}},
        "token": "plain-cloud-token",
    }), encoding="utf-8")
    be = TrackerBackend(store_path=str(tmp_path / "merged" / "tracker.json"),
                        migrate_sources=[str(legacy_electron), str(legacy_native)])
    assert len(be.store["records"]) == 2
    kept = next(r for r in be.store["records"] if r["id"] == "1")
    assert kept["lang"] == "Python3" and kept["timestamp"] == 11  # native 胜出
    assert be.store["reviews"]["x"]["stage"] == 3
    assert secure_store.unprotect(be.store["token"]) == "plain-cloud-token"
    assert be.store["account"] == "a"
