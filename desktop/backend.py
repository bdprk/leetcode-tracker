"""LeetCode 桌面后端：Electron main.cjs 的 Python 移植（线程安全版）。

职责：状态存储与持久化、双站采集（含历史分页/断点续传）、云端双向同步、
艾宾浩斯复习排期操作、每日提醒、托盘状态。登录窗口由 app.py 提供并回喂 Cookie。
"""
import json
import os
import re
import threading
import time
from concurrent.futures import Future

import secure_store
from lc_core import key, merge, normalize, summary
from lc_collect import plan_submission_page
from lc_http import LCError, CookieStore, LeetCodeClient, cloud_request, host_of
import lc_review

APP_NAME = "LeetCodeDesktop"


def data_dir():
    base = os.environ.get("APPDATA") or os.path.expanduser("~")
    return os.path.join(base, APP_NAME)


def default_store():
    return {
        "site": "cn", "account": "", "records": [], "lastCollected": None,
        "lastUploaded": None, "error": "", "auto": True, "token": "",
        "reviews": {}, "imports": {}, "uploaded": {}, "catalogues": {},
        "cloudError": "", "lastCollectDurationMs": None,
        "reviewSettings": {"notify": True, "notifyTime": "09:00", "lastNotifiedDate": ""},
    }


SLUG_RE = re.compile(r"^[A-Za-z0-9-]{1,180}$")


class TrackerBackend:
    def __init__(self, store_path=None, cookies_path=None, migrate_sources=None):
        if store_path:
            self.store_path = store_path
            self.dir = os.path.dirname(os.path.abspath(store_path))
        else:
            self.dir = data_dir()
            self.store_path = os.path.join(self.dir, "tracker.json")
        self.cookies_path = cookies_path or os.path.join(self.dir, "cookies.bin")
        self.store = default_store()
        self.cookies = CookieStore()
        self.busy = False
        self.cloud_task = None          # 运行中的云端同步线程
        self.cloud_result = None
        self._state_lock = threading.RLock()
        self._write_lock = threading.Lock()
        self._busy_lock = threading.Lock()
        # 由 app.py 注入的 UI 回调（可在任意线程调用，内部用 Qt 信号封送）
        self.on_tray = lambda: None
        self.on_notify = lambda payload: None
        self.on_switch_tab = lambda tab: None
        self.on_login_request = lambda site: None
        self.on_close_login = lambda: None
        self.last_collect_at = 0.0
        self.last_probe_at = 0.0
        self.last_cloud_at = 0.0
        self.last_notify_at = 0.0
        self._persist_rev = 0
        self._view_cache = None
        os.makedirs(self.dir, exist_ok=True)
        self._load()
        self._migrate_legacy(migrate_sources)
        self._load_cookies()

    # ---------- 持久化 ----------

    def _load(self):
        try:
            with open(self.store_path, "r", encoding="utf-8") as fh:
                saved = json.load(fh)
            if isinstance(saved, dict):
                for field in ("site", "account", "records", "lastCollected", "lastUploaded",
                              "error", "auto", "token", "reviews", "imports", "uploaded",
                              "catalogues", "cloudError", "lastCollectDurationMs", "reviewSettings"):
                    if field in saved:
                        self.store[field] = saved[field]
        except (OSError, ValueError):
            pass  # 首次运行或损坏文件：使用默认值（与 Electron ENOENT 分支一致）

    def persist(self):
        with self._state_lock:
            self._persist_rev += 1
            self._view_cache = None
            snapshot = json.dumps(self.store, ensure_ascii=False, separators=(",", ":"))
        tmp = self.store_path + ".tmp"
        with self._write_lock:
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(snapshot)
            os.replace(tmp, self.store_path)
        self.save_cookies()

    def save_cookies(self):
        snapshot = json.dumps(self.cookies.snapshot(), ensure_ascii=False)
        encrypted = secure_store.protect(snapshot)
        tmp = self.cookies_path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(encrypted)
            os.replace(tmp, self.cookies_path)
        except OSError:
            pass

    def _load_cookies(self):
        try:
            with open(self.cookies_path, "r", encoding="utf-8") as fh:
                plain = secure_store.unprotect(fh.read())
            if plain:
                self.cookies.restore(json.loads(plain))
        except (OSError, ValueError):
            pass

    def update_cookie(self, site, cookie):
        """Qt 登录窗口 cookieAdded 回调入口。"""
        self.cookies.update(site, cookie)
        self.save_cookies()

    # ---------- 旧版数据迁移（native Tauri 版 + Electron 版） ----------

    def _migrate_legacy(self, sources=None):
        if os.path.exists(self.store_path) and (
                self.store["records"] or self.store["token"] or self.store["reviews"]):
            return
        if sources is None:
            base = os.environ.get("APPDATA") or os.path.expanduser("~")
            sources = [
                os.path.join(base, "trevv-leetcode", "tracker.json"),       # Electron 版
                os.path.join(base, "com.native.leetcode", "tracker.json"),  # Tauri 原生版
            ]
        loaded = []
        for path in sources:
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    loaded.append(json.load(fh))
            except (OSError, ValueError):
                continue
        if not loaded:
            return
        records = []
        for src in loaded:  # 后加载的（native）在冲突时胜出
            records.extend(src.get("records") or [])
        with self._state_lock:
            self.store["records"] = merge([], records)
            reviews = {}
            imports = {}
            review_settings = None
            token = ""
            for src in loaded:
                reviews.update(src.get("reviews") or {})
                imports.update(src.get("imports") or {})
                if isinstance(src.get("reviewSettings"), dict):
                    review_settings = src["reviewSettings"]
                if src.get("token"):
                    token = src["token"]  # native 为明文；electron 为 DPAPI base64
            if not token:
                for src in loaded:
                    decrypted = secure_store.unprotect(src.get("token") or "")
                    if decrypted:
                        token = decrypted
                        break
            if token:
                self.store["token"] = secure_store.protect(token)
            self.store["reviews"] = reviews
            self.store["imports"] = imports
            if review_settings:
                merged = dict(self.store["reviewSettings"])
                merged.update(review_settings)
                self.store["reviewSettings"] = merged
            newest = max((src.get("lastCollected") for src in loaded if src.get("lastCollected")), default=None)
            self.store["lastCollected"] = newest
            self.store["account"] = next(
                (src.get("account") for src in reversed(loaded) if src.get("account")), "")
        self.persist()

    # ---------- 视图 ----------

    def view_cached(self):
        """3 秒轮询专用：状态未变（无落盘且 busy/cloudBusy 不变）时直接复用上次视图。"""
        cache_key = (self._persist_rev, self.busy,
                     bool(self.cloud_task and self.cloud_task.is_alive()))
        cached = self._view_cache
        if cached and cached[0] == cache_key:
            return cached[1]
        value = self.view()
        self._view_cache = (cache_key, value)
        return value

    def view(self):
        with self._state_lock:
            store = self.store
            data = {k: v for k, v in store.items()
                    if k not in ("token", "catalogues", "uploaded", "cookies")}
            account_records = [r for r in store["records"]
                               if r.get("account") == store["account"] and r.get("site") == store["site"]]
            today = key(time.time())
            settings = store.get("reviewSettings") or {}
            daily_limit = int(settings.get("dailyLimit") or 0) or 5
            schedule = lc_review.compute_review_schedule(
                account_records, store.get("reviews") or {}, today, {"dailyLimit": daily_limit})
            r_stats = lc_review.review_stats(schedule, today, {"dailyLimit": daily_limit})
            review_settings = dict(settings)
            review_settings.setdefault("notify", True)
            review_settings.setdefault("notifyTime", "09:00")
            review_settings.setdefault("dailyLimit", 5)
            review_settings.setdefault("lastNotifiedDate", "")
            data.update({
                "records": account_records,
                "hasToken": bool(store.get("token")),
                "busy": self.busy,
                "cloudBusy": bool(self.cloud_task and self.cloud_task.is_alive()),
                "reviewSchedule": schedule,
                "reviewStats": r_stats,
                "reviewSettings": review_settings,
            })
            return data

    def tray_state(self):
        """托盘提示与菜单所需的最小状态（主线程外可安全调用）。"""
        with self._state_lock:
            store = self.store
            cur = [r for r in store["records"]
                   if r.get("account") == store["account"] and r.get("site") == store["site"]]
            today = key(time.time())
            settings = store.get("reviewSettings") or {}
            daily_limit = int(settings.get("dailyLimit") or 0) or 5
            schedule = lc_review.compute_review_schedule(cur, store.get("reviews") or {}, today, {"dailyLimit": daily_limit})
            r_stats = lc_review.review_stats(schedule, today, {"dailyLimit": daily_limit})
            s = summary(cur, today)
            return {
                "attempted": s["attempted"], "submissions": s["submissions"],
                "todayPendingCount": r_stats["todayPendingCount"],
                "todayTaskTotal": r_stats["todayTaskTotal"],
                "isDailyGoalMet": r_stats["isDailyGoalMet"],
                "site": store["site"], "account": store["account"],
            }

    # ---------- 采集 ----------

    def collect(self, options=None):
        options = options or {}
        with self._busy_lock:
            if self.busy:
                raise LCError("正在同步，请稍候")
            self.busy = True
        try:
            return self._collect(options)
        except BaseException as exc:
            message = str(exc)
            with self._state_lock:
                changed = self.store["error"] != message
                self.store["error"] = message
            if changed:
                self.persist()  # 周期探测期间同一错误不反复落盘
            raise
        finally:
            with self._busy_lock:
                self.busy = False

    def _collect(self, options):
        from lc_http import host_of
        started = time.time() * 1000
        history = options.get("history") is True
        site = self.store["site"]
        client = LeetCodeClient(self.cookies, site)
        host = client.host

        csrf = self.cookies.get(site, "csrftoken")
        profile = client.request_json(
            host + "/graphql/", method="POST",
            body=json.dumps({"query": "query { userStatus { isSignedIn username } }"}))
        user = ((profile.get("data") or {}).get("userStatus") or {}) if isinstance(profile, dict) else {}
        if not user.get("isSignedIn") or not user.get("username"):
            raise LCError("请先登录力扣账号")
        username = user["username"]
        with self._state_lock:
            if self.store["account"] and self.store["account"] != username:
                raise LCError("当前登录账号与本地记录不一致，请退出力扣并登录原账号")
            self.store["account"] = username
            if not self.store.get("imports"):
                self.store["imports"] = {}
            import_key = site + ":" + username
            progress = dict(self.store["imports"].get(import_key) or {"offset": 0, "lastKey": None, "complete": False})
            known = {r["id"]: r for r in self.store["records"]
                     if r.get("site") == site and r.get("account") == username}
            cache = {r["title"]: r for r in self.store["records"] if r.get("site") == site}
            if site == "cn":
                if not isinstance(self.store.get("catalogues"), dict):
                    self.store["catalogues"] = {}
                catalogue = self.store["catalogues"].get("cn") or {"questions": []}
                for q in catalogue.get("questions", []):
                    cached = {"slug": q.get("titleSlug"), "title": q.get("translatedTitle") or q.get("title"),
                              "number": q.get("questionFrontendId"), "difficulty": q.get("difficulty")}
                    cache[q.get("title")] = cached
                    if q.get("translatedTitle"):
                        cache[q.get("translatedTitle")] = cached

        offset = progress["offset"] if history else 0
        last_key = progress.get("lastKey") if history else None
        complete = False
        if history and progress.get("complete"):
            return self.view()

        for _page in range(20):
            if site == "com":
                # 国际站 /api/submissions/ 被 Cloudflare 挑战拦截：改用不受限的 graphql 最近提交
                data = client.request_json(host + "/graphql/", method="POST", body=json.dumps({
                    "query": "query recentSubmissions($username:String!,$limit:Int!){"
                             "recentSubmissionList(username:$username,limit:$limit)"
                             "{id title titleSlug timestamp statusDisplay lang}}",
                    "variables": {"username": username, "limit": 20}}))
                dump = ((data.get("data") or {}).get("recentSubmissionList") or []) if isinstance(data, dict) else []
                if not isinstance(dump, list):
                    raise LCError("此站点的提交接口不兼容，需适配后才能采集")
            else:
                url = (host + "/api/submissions/?offset=" + str(offset) + "&limit=20"
                       + (("&lastkey=" + _quote(last_key)) if last_key is not None else ""))
                data = client.request_json(url, history=history)
                if not isinstance(data, dict) or not isinstance(data.get("submissions_dump"), list):
                    raise LCError("此站点的提交接口不兼容，需适配后才能采集")
                dump = data["submissions_dump"]
            plan = plan_submission_page(dump, known, history)
            rows = []
            for raw in plan["rows"]:
                saved = known.get(str(raw.get("id") if raw.get("id") is not None else raw.get("submissionId") or ""))
                if saved:
                    enriched = dict(raw)
                    enriched["question"] = {
                        "titleSlug": saved["slug"], "translatedTitle": saved["title"],
                        "questionFrontendId": saved.get("number"), "difficulty": saved.get("difficulty"),
                    }
                    rows.append(normalize(enriched, site, username))
                    continue
                row = raw
                need_slug = (not raw.get("title_slug") and not raw.get("titleSlug")
                             and not (raw.get("question") or {}).get("titleSlug"))
                # 国际站 graphql 最近提交不带题号/难度：新题补一次明细（同样不受 CF 保护）
                need_meta = site == "com" and not (raw.get("question") or {}).get("questionFrontendId")
                if need_slug or need_meta:
                    question = cache.get(raw.get("title"))
                    if question:
                        question = {"titleSlug": question["slug"], "translatedTitle": question["title"],
                                    "questionFrontendId": question.get("number"), "difficulty": question.get("difficulty")}
                    else:
                        # 中国站走 noj 网关 submissionDetail(ID!)，国际站走 submissionDetails(Int!)
                        if site == "cn":
                            endpoint, field, id_type, var_id = "/graphql/noj/", "submissionDetail", "ID!", str(raw.get("id"))
                        else:
                            endpoint, field, id_type, var_id = "/graphql/", "submissionDetails", "Int!", int(float(raw.get("id") or 0))
                        query = ("query($id:" + id_type + "){" + field + "(submissionId:$id){question{titleSlug title "
                                 + ("translatedTitle " if site == "cn" else "")
                                 + "questionFrontendId difficulty}}}")
                        detail = None
                        question = None
                        try:
                            detail = client.request_json(
                                host + endpoint, method="POST",
                                body=json.dumps({"query": query, "variables": {"id": var_id}}))
                            question = ((detail.get("data") or {}).get(field) or {}).get("question") if isinstance(detail, dict) else None
                        except LCError:
                            if need_slug:
                                raise  # 连题目 slug 都拿不到才算失败；仅缺元数据时继续
                        if not question or not question.get("titleSlug"):
                            if need_slug:
                                reason = "题目不可访问"
                                if isinstance(detail, dict) and detail.get("errors"):
                                    first = detail["errors"][0]
                                    reason = first.get("message", reason) if isinstance(first, dict) else reason
                                raise LCError("无法读取提交 " + str(raw.get("id")) + " 对应题目信息：" + reason + "；已获取的前页记录仍保留")
                        else:
                            row = dict(raw)
                            row["question"] = {"titleSlug": question.get("titleSlug"), "title": question.get("title"),
                                               "questionFrontendId": question.get("questionFrontendId"),
                                               "difficulty": question.get("difficulty")}
                normalized = normalize(row, site, username)
                rows.append(normalized)
                cache[raw.get("title")] = normalized

            with self._state_lock:
                self.store["records"] = merge(self.store["records"], rows)
                offset += len(dump)
                last_key = data.get("last_key") if data.get("last_key") else None
                reached_end = (not data.get("has_next")) or not dump
                if history or (not progress.get("offset") and not progress.get("complete")):
                    self.store["imports"][import_key] = {"offset": offset, "lastKey": last_key, "complete": reached_end}
                cur = [r for r in self.store["records"]
                       if r.get("account") == username and r.get("site") == site]
                today = key(time.time())
                synced = lc_review.auto_sync_reviews_with_submissions(cur, self.store.get("reviews") or {}, today)
                if synced["changed"]:
                    self.store["reviews"] = synced["reviews"]
                self.store["lastCollected"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
                self.store["error"] = ""
            self.persist()
            self.on_tray()
            if reached_end or plan["reachedKnown"]:
                complete = True
                break
            if history:
                time.sleep(1.2)

        with self._state_lock:
            cur = [r for r in self.store["records"]
                   if r.get("account") == self.store["account"] and r.get("site") == site]
            today = key(time.time())
            synced = lc_review.auto_sync_reviews_with_submissions(cur, self.store.get("reviews") or {}, today)
            if synced["changed"]:
                self.store["reviews"] = synced["reviews"]
            self.store["error"] = "" if complete else "本批已保存；点击「继续导入历史」获取更早的提交"
        self.persist()
        self.on_tray()
        with self._state_lock:
            self.store["lastCollectDurationMs"] = int(time.time() * 1000 - started)
        self.persist()
        notify = self.check_daily_notification()
        if notify:
            self.on_notify(notify)
        if self.store.get("token"):
            self.sync_cloud()
        return self.view()

    # ---------- 云端 ----------

    def _token(self):
        with self._state_lock:
            token = self.store.get("token") or ""
        if not token:
            return ""
        plain = secure_store.unprotect(token)
        return plain or ""

    def upload(self):
        token = self._token()
        if not token:
            raise LCError("请先设置网站同步密钥")
        with self._state_lock:
            store = self.store
            records = [r for r in store["records"]
                       if r.get("site") == store["site"] and r.get("account") == store["account"]]
            if not store.get("uploaded"):
                store["uploaded"] = {}
            uploaded = store["uploaded"]
        signature = lambda r: json.dumps([r["status"], r["title"], r["lang"]], ensure_ascii=False)
        rid = lambda r: r["account"] + ":" + r["site"] + ":" + str(r["id"])
        pending = [r for r in records if uploaded.get(rid(r)) != signature(r)]
        for i in range(0, len(pending), 100):
            batch = pending[i:i + 100]
            response = cloud_request(
                "https://www.bdprk.com/api/leetcode/sync", method="POST", token=token,
                json_body={"records": [{k: v for k, v in r.items() if k != "account"} for r in batch]})
            if response.status_code != 200:
                raise LCError("云端同步失败（" + str(response.status_code) + "），稍后自动重试")
            with self._state_lock:
                for r in batch:
                    self.store["uploaded"][rid(r)] = signature(r)
            self.persist()
        if not records:
            raise LCError("还没有可上传的本地提交记录")
        with self._state_lock:
            self.store["lastUploaded"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
        self.persist()
        return self.view()

    def sync_cloud(self, force=False):
        if self.cloud_task and self.cloud_task.is_alive():
            return self.cloud_result
        with self._state_lock:
            if not self.store.get("token") or not self.store.get("account"):
                return None
            if not force and self.store.get("auto") is False:
                return None
            if not force:
                site, account = self.store["site"], self.store["account"]
                uploaded = self.store.get("uploaded") or {}

                def has_pending():
                    for r in self.store["records"]:
                        if r.get("site") != site or r.get("account") != account:
                            continue
                        sig = json.dumps([r["status"], r["title"], r["lang"]], ensure_ascii=False)
                        if uploaded.get(account + ":" + site + ":" + str(r["id"])) != sig:
                            return True
                    return False

                if not has_pending() and time.time() - self.last_cloud_at < 10 * 60:
                    return None

        future = Future()
        self.cloud_result = future
        self.cloud_task = threading.Thread(target=self._sync_cloud_task, args=(force, future), daemon=True)
        self.cloud_task.start()
        return future

    def _sync_cloud_task(self, force, future):
        try:
            token = self._token()
            remote = []
            offset = 0
            while offset <= 1000000:
                response = cloud_request(
                    "https://www.bdprk.com/api/cloud/leetcode/archive?site=" + self.store["site"]
                    + "&offset=" + str(offset), token=token)
                if response.status_code != 200:
                    raise LCError("云端连接失败（" + str(response.status_code) + "）")
                data = response.json()
                remote.extend([dict(r, account=self.store["account"]) for r in data.get("records", [])])
                if not data.get("hasMore"):
                    break
                offset += 500
            # 本地更丰富的元数据优先；云端补回本机缺失的记录。
            with self._state_lock:
                self.store["records"] = merge(remote, self.store["records"])
            self.persist()
            self.upload()
            with self._state_lock:
                self.store["cloudError"] = ""
            self.last_cloud_at = time.time()
            self.persist()
            self.on_tray()
            future.set_result(self.view())
        except Exception as exc:  # 云端失败不打断本地功能
            with self._state_lock:
                self.store["cloudError"] = str(exc)
            self.persist()
            self.on_tray()
            future.set_result(self.view())
        finally:
            self.cloud_task = None

    # ---------- 设置 ----------

    def save_settings(self, options=None):
        options = options or {}
        with self._busy_lock:
            busy_or_cloud = self.busy or bool(self.cloud_task and self.cloud_task.is_alive())
        if busy_or_cloud:
            raise LCError("请等待当前同步完成")
        site = options.get("site")
        if not options or site not in ("cn", "com"):
            raise LCError("站点无效")
        with self._state_lock:
            if self.store["site"] != site:
                self.on_close_login()
                self.store["site"] = site
                self.store["account"] = ""
                self.store["lastCollected"] = None
                self.store["lastUploaded"] = None
            self.store["auto"] = bool(options.get("auto"))
            token = options.get("token")
            if isinstance(token, str) and token.strip():
                try:
                    probe = secure_store.protect("ping")
                except OSError:
                    probe = ""
                if not probe:
                    raise LCError("系统加密不可用，无法保存密钥")
                self.store["token"] = secure_store.protect(token.strip())
            if options.get("clearToken"):
                self.store["token"] = ""
        self.persist()
        self.on_tray()
        if self.store.get("token"):
            threading.Thread(target=lambda: self.sync_cloud(force=True), daemon=True).start()
        return self.view()

    def save_review_settings(self, settings=None):
        settings = settings or {}
        with self._state_lock:
            merged = dict(self.store.get("reviewSettings") or {})
            merged.update(settings)
            self.store["reviewSettings"] = merged
        self.persist()
        return self.view()

    # ---------- 复习操作 ----------

    def review_action(self, slug, action):
        if not isinstance(slug, str) or not slug:
            raise LCError("题目无效")
        today = key(time.time())
        with self._state_lock:
            cur = [r for r in self.store["records"]
                   if r.get("account") == self.store["account"] and r.get("site") == self.store["site"]]
            question = next((i for i in lc_review.compute_review_schedule(
                cur, self.store.get("reviews") or {}, today) if i["slug"] == slug), None)
            if not question:
                raise LCError("至少通过一次的题目才能复习")
            if not question["isOldQuestion"]:
                raise LCError("首次通过的题目从明天开始复习")
            if question["reviewedToday"] and action == "pass":
                return self.view()
            self.store["reviews"] = lc_review.apply_review_action(self.store.get("reviews") or {}, slug, action, today)
        self.persist()
        self.on_tray()
        return self.view()

    def batch_review_action(self, action, options=None):
        options = options or {}
        today = key(time.time())
        with self._state_lock:
            cur = [r for r in self.store["records"]
                   if r.get("account") == self.store["account"] and r.get("site") == self.store["site"]]
            if action == "masterOlderThan":
                days = int(options.get("days") or 0) or 30
                result = lc_review.batch_master_older_than(cur, self.store.get("reviews") or {}, days, today)
                self.store["reviews"] = result["reviews"]
            else:
                raise LCError("不支持的批量操作")
        self.persist()
        self.on_tray()
        return self.view()

    # ---------- 其他 UI 动作 ----------

    def login(self, site=None):
        """设置里的「登录力扣」：跟随设置页当前所选站点，未保存也立即切换并持久化。"""
        if site is not None:
            if site not in ("cn", "com"):
                raise LCError("站点无效")
            with self._busy_lock:
                blocked = self.busy or bool(self.cloud_task and self.cloud_task.is_alive())
            if blocked:
                raise LCError("请等待当前同步完成")
            with self._state_lock:
                if self.store["site"] != site:
                    self.on_close_login()
                    self.store["site"] = site
                    self.store["account"] = ""
                    self.store["lastCollected"] = None
                    self.store["lastUploaded"] = None
            self.persist()
            self.on_tray()
        self.on_login_request(self.store["site"])
        return self.view()

    def collect_safe(self):
        """登录窗口关闭后的自动采集（与 Electron on('closed') 行为一致）。"""
        if self.busy:
            return
        try:
            self.collect()
        except Exception:
            pass

    def open_problem(self, slug):
        if not isinstance(slug, str) or not SLUG_RE.match(slug):
            raise LCError("题目地址无效")
        url = host_of(self.store["site"]) + "/problems/" + slug + "/"
        os.startfile(url)  # noqa: S606 - 系统默认浏览器

    def open_cloud(self):
        token = self._token()
        if not token:
            raise LCError("设备尚未配对")
        response = cloud_request("https://cloud.bdprk.com/cloud/leetcode", token=token)
        if response.status_code != 200:
            raise LCError("云端空间暂时不可用")
        return {"html": response.text, "baseUrl": "https://cloud.bdprk.com/"}

    # ---------- 提醒 ----------

    def check_daily_notification(self):
        settings = self.store.get("reviewSettings") or {}
        if settings.get("notify") is False:
            return None
        today = key(time.time())
        if settings.get("lastNotifiedDate") == today:
            return None
        local_time = time.strftime("%H:%M", time.gmtime(time.time() + 8 * 3600))
        if local_time < (settings.get("notifyTime") or "09:00"):
            return None
        with self._state_lock:
            cur = [r for r in self.store["records"]
                   if r.get("account") == self.store["account"] and r.get("site") == self.store["site"]]
            if not cur:
                return None
            daily_limit = int(settings.get("dailyLimit") or 0) or 5
            schedule = lc_review.compute_review_schedule(cur, self.store.get("reviews") or {}, today, {"dailyLimit": daily_limit})
            r_stats = lc_review.review_stats(schedule, today, {"dailyLimit": daily_limit})
            if r_stats["todayPendingCount"] <= 0:
                return None
            due_sample = "、".join(
                [i["title"] for i in schedule if i["isTodayTask"] and not i["reviewedToday"]][:3])
            settings["lastNotifiedDate"] = today
            self.store["reviewSettings"] = settings
        self.persist()
        return {
            "title": "LeetCode 艾宾浩斯复习提醒",
            "body": "今日记忆巩固任务：" + str(r_stats["todayPendingCount"]) + " 道题（" + due_sample + "等），趁热打铁不遗忘！",
        }

    # ---------- 定时器（app.py 每 15 秒调用一次） ----------

    def tick(self):
        now = time.time()
        if self.store.get("account") and not self.busy and now - self.last_collect_at >= 5 * 60:
            self.last_collect_at = now
            threading.Thread(target=self._tick_collect, daemon=True).start()
        elif (not self.store.get("account") and not self.busy
              and now - self.last_probe_at >= 60
              and self.cookies.get(self.store["site"], "LEETCODE_SESSION")):
            # 首次登录识别：账号为空但登录窗口已捕获会话 Cookie，每分钟探测直到识别成功
            self.last_probe_at = now
            threading.Thread(target=self._tick_collect, daemon=True).start()
        if now - self.last_cloud_at >= 60:
            self.last_cloud_at = now
            self.sync_cloud()
        if now - self.last_notify_at >= 60:
            self.last_notify_at = now
            threading.Thread(target=self._tick_notify, daemon=True).start()

    def _tick_collect(self):
        try:
            self.collect()
        except Exception:
            pass  # 自动采集失败静默，手动刷新时可见错误

    def _tick_notify(self):
        payload = self.check_daily_notification()
        if payload:
            self.on_notify(payload)

    def start(self):
        """启动钩子（对齐 Electron whenReady 末尾：auto 常开 + 延迟首轮同步）。"""
        self.store["auto"] = True
        self.last_collect_at = time.time()
        threading.Thread(target=self._startup, daemon=True).start()

    def _startup(self):
        time.sleep(1.0)
        self.sync_cloud()
        time.sleep(7.0)
        if self.store.get("account") and not self.busy:
            try:
                self.collect()
            except Exception:
                pass
        self._tick_notify()


def _quote(value):
    from urllib.parse import quote
    if isinstance(value, str):
        return quote(value, safe="")
    return quote(json.dumps(value), safe="")
