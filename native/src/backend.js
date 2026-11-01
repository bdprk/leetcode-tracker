/* LeetCode 原生后端（Tauri 版）
   在 webview 内实现原 Electron main.cjs 的 window.tracker 接口，
   复用已适配到浏览器的纯逻辑模块 window.LCcore / window.LCreview / window.LCcollect。
   文件持久化/通知/打开外链走 Tauri 原生命令。 */
(function () {
  const api = window.__TAURI__;
  const C = window.LCcore, R = window.LCreview, P = window.LCcollect;

  let store = {
    site: "cn", account: "", records: [], lastCollected: null, lastUploaded: null,
    error: "", auto: true, token: "", reviews: {}, imports: {},
    reviewSettings: { notify: true, notifyTime: "09:00", lastNotifiedDate: "" },
  };
  let busy = false, cloudTask = null, writes = Promise.resolve();

  const host = () => "https://leetcode." + (store.site === "com" ? "com" : "cn");
  const todayKey = () => C.key(Date.now() / 1000);
  const LCcore = C, LCreview = R, LCcollect = P;

  /* 落盘合并：store 是原地修改的对象，已排队的那次写入执行时读到的就是最新值，
     所以连点设置/连续提交时不必排 N 次整份序列化 + IPC。 */
  let saveQueued = false;
  async function persist() {
    if (saveQueued) return writes;
    saveQueued = true;
    writes = writes.then(async () => {
      saveQueued = false;
      await api.core.invoke("save_store", { store });
    });
    return writes;
  }

  async function loadStore() {
    const saved = await api.core.invoke("load_store");
    store = { ...store, ...saved };
  }

  // ---------- 视图：给渲染器的 state ----------
  function view() {
    const { token, catalogues, uploaded, ...data } = store;
    const accountRecords = store.records.filter((r) => r.account === store.account && r.site === store.site);
    const today = todayKey();
    const dailyLimit = Number(store.reviewSettings?.dailyLimit) || 5;
    const schedule = LCreview.computeReviewSchedule(accountRecords, store.reviews || {}, today, { dailyLimit });
    const rStats = LCreview.reviewStats(schedule, today, { dailyLimit });
    return {
      ...data,
      records: accountRecords,
      hasToken: !!token,
      busy,
      cloudBusy: !!cloudTask,
      reviewSchedule: schedule,
      reviewStats: rStats,
      reviewSettings: store.reviewSettings || { notify: true, notifyTime: "09:00", dailyLimit: 5, lastNotifiedDate: "" },
      cloudError: store.cloudError || "",
    };
  }

  // ---------- 力扣 HTTP（带站点 Cookie，运行在 webview 内，通过扩展 fetch） ----------
  async function requestJson(url, options = {}, policy = {}) {
    const attempts = policy.history ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const init = { ...options, credentials: "include", method: options.method || "GET" };
      // 信任同站认证；这里用原生 opener 之外的 fetch。WebView2 对 leetcode.cn 为跨源，
      // 采集能力依赖 LeetCode 是否允许 CORS；桌面采集如需完成建议由用户用登录窗口。
      let response;
      try {
        response = await fetch(url, init);
      } catch (e) {
        throw Error("网络请求失败：" + (e.message || e));
      }
      if ([403, 429].includes(response.status) && policy.history && attempt < 2) {
        await new Promise((r) => setTimeout(r, 15000 * (attempt + 1)));
        continue;
      }
      if (!response.ok) throw Error("力扣 " + new URL(url).pathname + " 返回 " + response.status + "；请稍后重试");
      let data;
      try { data = await response.json(); } catch { throw Error("力扣返回验证页面，请打开登录窗口完成验证"); }
      return data;
    }
  }

  async function collect(options = {}) {
    if (busy) throw Error("正在同步，请稍候");
    busy = true;
    try {
      const started = Date.now();
      const history = options?.history === true;
      const profile = await requestJson(host() + "/graphql/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Referer: host() + "/" },
        body: JSON.stringify({ query: "query { userStatus { isSignedIn username } }" }),
      });
      const user = profile.data?.userStatus;
      if (!user?.isSignedIn || !user.username) throw Error("请先登录力扣账号");
      if (store.account && store.account !== user.username) throw Error("当前登录账号与本地记录不一致");
      store.account = user.username;
      store.imports ||= {};
      const importKey = store.site + ":" + store.account;
      const progress = store.imports[importKey] || { offset: 0, lastKey: null, complete: false };
      if (history && progress.complete) return view();
      const known = new Map(store.records.filter((r) => r.site === store.site && r.account === store.account).map((r) => [r.id, r]));
      let offset = history ? progress.offset : 0, lastKey = history ? progress.lastKey : null, complete = false;
      const cache = new Map(store.records.filter((r) => r.site === store.site).map((r) => [r.title, r]));
      for (let page = 0; page < 20; page++) {
        const url = host() + "/api/submissions/?offset=" + offset + "&limit=20" + (lastKey ? "&lastkey=" + encodeURIComponent(typeof lastKey === "string" ? lastKey : JSON.stringify(lastKey)) : "");
        const data = await requestJson(url, {}, { history });
        if (!Array.isArray(data.submissions_dump)) throw Error("提交接口不兼容，需适配");
        const plan = LCcollect.planSubmissionPage(data.submissions_dump, known, history);
        const rows = [];
        for (const raw of plan.rows) {
          const saved = known.get(String(raw.id || raw.submissionId));
          if (saved) { rows.push(C.normalize({ ...raw, question: { titleSlug: saved.slug, translatedTitle: saved.title, questionFrontendId: saved.number, difficulty: saved.difficulty } }, store.site, user.username)); continue; }
          let row = raw;
          if (!raw.title_slug && !raw.titleSlug && !raw.question?.titleSlug) {
            let question = cache.get(raw.title);
            if (question) question = { titleSlug: question.slug, translatedTitle: question.title, questionFrontendId: question.number, difficulty: question.difficulty };
            else throw Error("无法读取提交 " + raw.id + " 对应题目信息");
            row = { ...raw, question };
          }
          rows.push(C.normalize(row, store.site, user.username));
          cache.set(raw.title, rows[rows.length - 1]);
        }
        store.records = C.merge(store.records, rows);
        offset += data.submissions_dump.length;
        lastKey = data.last_key || null;
        const reachedEnd = !data.has_next || !data.submissions_dump.length;
        if (history || (!progress.offset && !progress.complete)) store.imports[importKey] = { offset, lastKey, complete: reachedEnd };
        const cur = store.records.filter((r) => r.account === store.account && r.site === store.site);
        const today = todayKey();
        const { reviews: syncedReviews, changed } = LCreview.autoSyncReviewsWithSubmissions(cur, store.reviews || {}, today);
        if (changed) store.reviews = syncedReviews;
        store.lastCollected = new Date().toISOString();
        store.error = "";
        await persist();
        if (reachedEnd || plan.reachedKnown) { complete = true; break; }
        if (history) await new Promise((r) => setTimeout(r, 1200));
      }
      store.error = complete ? "" : "本批已保存；点击「继续导入历史」获取更早的提交";
      store.lastCollectDurationMs = Date.now() - started;
      await persist();
      busy = false;
      return view();
    } catch (e) {
      store.error = e.message;
      await persist();
      busy = false;
      throw e;
    } finally {
      busy = false;
    }
  }

  async function saveSettings(options = {}) {
    if (busy || cloudTask) throw Error("请等待当前同步完成");
    if (!options || !["cn", "com"].includes(options.site)) throw Error("站点无效");
    if (store.site !== options.site) { store.site = options.site; store.account = ""; store.lastCollected = null; store.lastUploaded = null; }
    store.auto = !!options.auto;
    if (typeof options.token === "string" && options.token.trim()) store.token = options.token.trim();
    if (options.clearToken) store.token = "";
    await persist();
    return view();
  }

  async function reviewAction(slug, action) {
    if (typeof slug !== "string" || !slug) throw Error("题目无效");
    const today = todayKey();
    const question = LCreview.computeReviewSchedule(
      store.records.filter((r) => r.account === store.account && r.site === store.site),
      store.reviews || {}, today
    ).find((i) => i.slug === slug);
    if (!question) throw Error("至少通过一次的题目才能复习");
    if (!question.isOldQuestion) throw Error("首次通过的题目从明天开始复习");
    if (question.reviewedToday && action === "pass") return view();
    store.reviews = LCreview.applyReviewAction(store.reviews || {}, slug, action, today);
    await persist();
    return view();
  }

  async function batchReviewAction(action, options = {}) {
    const today = todayKey();
    const cur = store.records.filter((r) => r.account === store.account && r.site === store.site);
    if (action === "masterOlderThan") {
      const days = Number(options.days) || 30;
      const res = LCreview.batchMasterOlderThan(cur, store.reviews || {}, days, today);
      store.reviews = res.reviews;
      await persist();
      return view();
    }
    throw Error("不支持的批量操作");
  }

  async function saveReviewSettings(settings = {}) {
    store.reviewSettings = { ...(store.reviewSettings || {}), ...settings };
    await persist();
    return view();
  }

  async function upload() {
    if (!store.token) throw Error("请先设置网站同步密钥");
    const records = store.records.filter((r) => r.site === store.site && r.account === store.account);
    store.uploaded ||= {};
    const signature = (r) => JSON.stringify([r.status, r.title, r.lang]);
    const id = (r) => r.account + ":" + r.site + ":" + r.id;
    const pending = records.filter((r) => store.uploaded[id(r)] !== signature(r));
    for (let i = 0; i < pending.length; i += 100) {
      const batch = pending.slice(i, i + 100);
      const res = await fetch("https://www.bdprk.com/api/leetcode/sync", {
        method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + store.token },
        body: JSON.stringify({ records: batch.map(({ account, ...r }) => r) }),
      });
      if (!res.ok) throw Error("云端同步失败（" + res.status + "），稍后自动重试");
      for (const r of batch) store.uploaded[id(r)] = signature(r);
      await persist();
    }
    if (!records.length) throw Error("还没有可上传的本地提交记录");
    store.lastUploaded = new Date().toISOString();
    await persist();
    return view();
  }

  function openProblem(slug) {
    return api.core.invoke("open_external", { url: host() + "/problems/" + slug + "/" });
  }

  function login() { throw Error("请在桌面端顶部登录不同步的站点请用浏览器完成力扣登录后重试"); }

  async function openCloud() { throw Error("云端面板请先设置同步密钥"); }

  // 启动：加载本地数据
  const started = loadStore().catch(() => {}).then(() => store);

  const methods = {
    state: async () => { await started; return view(); },
    login,
    collect,
    upload,
    saveSettings,
    openProblem,
    openCloud,
    reviewAction,
    batchReviewAction,
    saveReviewSettings,
    onSwitchTab(cb) {
      try { api.event.listen("focus", () => cb("dashboard")); } catch (_) {}
      // 也处理单实例聚焦时不强制切页
      api.event.listen("focus", () => cb("dashboard"));
    },
  };

  window.tracker = Object.freeze(methods);
})();