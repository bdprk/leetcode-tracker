"""力扣 HTTP 层：浏览器登录态（Cookie）+ Python requests，绕开 webview 跨源限制。

request_json 移植 Electron main.cjs 的 requestJson 语义（超时、限流退避、错误文案），
并修复其重试耗尽后隐式返回 undefined 的缺陷。
"""
import json
import threading
import time
from urllib.parse import urlparse

import requests

LC_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
         "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0")

SITES = {"cn": "https://leetcode.cn", "com": "https://leetcode.com"}


class LCError(Exception):
    """与 Electron 版一致的面向用户错误文案。"""


def host_of(site):
    return SITES.get(site, SITES["cn"])


def _domain_matches(cookie_domain, url_host):
    domain = cookie_domain.lstrip(".").lower()
    return url_host == domain or url_host.endswith("." + domain)


def _path_matches(cookie_path, url_path):
    return url_path.startswith(cookie_path or "/")


class CookieStore:
    """按站点保存登录 Cookie（内存字典 + 线程锁），由 Qt 登录窗口喂入。"""

    def __init__(self):
        self._cookies = {"cn": {}, "com": {}}  # site -> {name: cookie dict}
        self._lock = threading.RLock()

    def update(self, site, cookie):
        """cookie: {name,value,domain,path,secure,httpOnly,expires}"""
        name = cookie.get("name")
        if not name or site not in self._cookies:
            return
        with self._lock:
            if cookie.get("value") in (None, ""):
                self._cookies[site].pop(name, None)
            else:
                self._cookies[site][name] = dict(cookie)

    def get(self, site, name):
        with self._lock:
            return (self._cookies.get(site) or {}).get(name)

    def header_for(self, site, url):
        """构造该 URL 可用的 Cookie 头。"""
        parsed = urlparse(url)
        url_host = parsed.hostname or ""
        url_path = parsed.path or "/"
        secure = parsed.scheme == "https"
        with self._lock:
            pairs = []
            for c in (self._cookies.get(site) or {}).values():
                if not _domain_matches(c.get("domain", ""), url_host):
                    continue
                if not _path_matches(c.get("path", "/"), url_path):
                    continue
                if c.get("secure") and not secure:
                    continue
                pairs.append(c["name"] + "=" + c["value"])
            return "; ".join(pairs)

    def snapshot(self):
        with self._lock:
            return {site: {n: dict(c) for n, c in cookies.items()} for site, cookies in self._cookies.items()}

    def restore(self, snapshot):
        if not isinstance(snapshot, dict):
            return
        with self._lock:
            for site, cookies in snapshot.items():
                if site in self._cookies and isinstance(cookies, dict):
                    self._cookies[site] = {str(n): dict(c) for n, c in cookies.items()}


class LeetCodeClient:
    """采集用 HTTP 客户端。trust_env=False：不受坏代理影响，直连双站。"""

    def __init__(self, cookies: CookieStore, site="cn"):
        self.cookies = cookies
        self.site = site
        self.session = requests.Session()
        self.session.trust_env = False
        self.session.headers.update({"User-Agent": LC_UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"})

    @property
    def host(self):
        return host_of(self.site)

    def request_json(self, url, method="GET", body=None, headers=None, history=False):
        attempts = 3 if history else 1
        timeout = 30 if history else 12
        last_error = None
        for attempt in range(attempts):
            req_headers = {
                "Accept": "application/json, text/plain, */*",
                "Referer": self.host + "/",
                "Origin": self.host,
            }
            if method == "POST":
                req_headers["Content-Type"] = "application/json"
                csrf = self.cookies.get(self.site, "csrftoken")
                if csrf:
                    req_headers["x-csrftoken"] = csrf["value"]
            if headers:
                req_headers.update(headers)
            cookie_header = self.cookies.header_for(self.site, url)
            if cookie_header:
                req_headers["Cookie"] = cookie_header
            try:
                response = self.session.request(
                    method, url, data=body if body is None else body.encode("utf-8"),
                    headers=req_headers, timeout=timeout, allow_redirects=True)
            except requests.RequestException as exc:
                last_error = LCError("网络请求失败：" + (str(exc) or exc.__class__.__name__))
                if history and attempt < attempts - 1:
                    time.sleep(15 * (attempt + 1))
                    continue
                raise last_error
            if response.status_code in (403, 429) and history and attempt < attempts - 1:
                time.sleep(15 * (attempt + 1))
                continue
            if not response.ok:
                raise LCError("力扣 " + urlparse(url).path + " 返回 " + str(response.status_code)
                             + "；已保存进度，请稍后重试或在登录窗口完成验证")
            try:
                data = response.json()
            except ValueError:
                raise LCError("力扣返回验证页面，请打开登录窗口完成验证")
            errors = data.get("errors") if isinstance(data, dict) else None
            if history and attempt < attempts - 1 and errors and any(
                    "访问限制" in str(e.get("message", "")) or "rate.limit" in str(e.get("message", "")).lower()
                    for e in errors if isinstance(e, dict)):
                time.sleep(15 * (attempt + 1))
                continue
            return data
        # Electron 版此处会隐式返回 undefined；这里显式报错避免 TypeError。
        raise LCError("力扣接口多次受限，请稍后重试或在登录窗口完成验证")

    def user_status(self):
        """当前站点登录态探测（同 Electron collect() 的第一跳）。"""
        data = self.request_json(self.host + "/graphql/", method="POST", body=json.dumps(
            {"query": "query { userStatus { isSignedIn username } }"}))
        return ((data.get("data") or {}).get("userStatus") or {}) if isinstance(data, dict) else {}


def cloud_request(url, method="GET", token=None, json_body=None):
    """bdprk 云端接口：带 Bearer、禁止跳转、30 秒超时（同 Electron cloud-client 语义）。"""
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        response = requests.request(
            method, url, headers=headers, json=json_body,
            timeout=30, allow_redirects=False)
    except requests.RequestException as exc:
        raise LCError("云端连接失败：" + (str(exc) or exc.__class__.__name__))
    return response
