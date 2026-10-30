(function () {
const REVIEW_INTERVALS = [1, 2, 4, 7, 15, 30]; // 艾宾浩斯复习间隔节点（天）

const key = timestamp => new Date(timestamp * 1000 + 28800000).toISOString().slice(0, 10);

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function diffDays(dateA, dateB) {
  const a = Date.parse(dateA + 'T00:00:00Z');
  const b = Date.parse(dateB + 'T00:00:00Z');
  return Math.round((a - b) / 86400000);
}

// 汇总记录中的题目
function aggregateQuestions(records) {
  const map = new Map();
  const sorted = [...records].sort((a, b) => a.timestamp - b.timestamp);
  for (const r of sorted) {
    let q = map.get(r.slug);
    if (!q) {
      q = {
        slug: r.slug,
        title: r.title,
        number: r.number,
        difficulty: r.difficulty,
        attempts: 0,
        fails: 0,
        everAccepted: false,
        firstSubmitTime: r.timestamp,
        firstAcceptedTime: null,
        lastSubmitTime: r.timestamp,
        lastAcceptedTime: null,
        lastLang: r.lang
      };
      map.set(r.slug, q);
    }
    q.attempts++;
    q.lastSubmitTime = r.timestamp;
    q.lastLang = r.lang;
    if (r.status === 'Accepted') {
      q.everAccepted = true;
      if (!q.firstAcceptedTime) q.firstAcceptedTime = r.timestamp;
      q.lastAcceptedTime = r.timestamp;
    } else {
      q.fails++;
    }
  }
  return map;
}

// 计算每道题的复习安排
function computeReviewSchedule(records, reviews = {}, today = key(Date.now() / 1000), options = {}) {
  const questionsMap = aggregateQuestions(records);
  const items = [];
  const dailyLimit = Number(options.dailyLimit) > 0 ? Number(options.dailyLimit) : 5; // 默认每日复习 5 题

  for (const [slug, q] of questionsMap.entries()) {
    // 复习只覆盖已经学会过的题；失败提交保留在历史中，不进入任何复习视图。
    if (!q.everAccepted) continue;
    const isOldQuestion = key(q.firstAcceptedTime) < today;
    // 旧版本把首次做题当复习：仅修复无来源标记的首次自动推进。
    const saved = reviews[slug] || null;
    const invalidFirstReview = saved && saved.lastReviewedDate <= key(q.firstAcceptedTime) && !saved.source;
    const existing = invalidFirstReview ? null : saved;
    const lastSubmitDate = key(q.lastSubmitTime);
    const lastAcceptedDate = q.lastAcceptedTime ? key(q.lastAcceptedTime) : null;

    let stage = existing?.stage || 1;
    let reviewCount = existing?.reviewCount || 0;
    let lastReviewedDate = existing?.lastReviewedDate || null;
    let nextReviewDate = existing?.nextReviewDate || null;
    let mastered = existing?.mastered || (stage >= 7);

    // 未手动安排排期时，根据最近做题日期推导下次复习时间（+1天）
    if (!nextReviewDate) {
      nextReviewDate = addDays(lastAcceptedDate || lastSubmitDate, 1);
    }

    const reviewedToday = isOldQuestion && lastReviewedDate === today;
    const daysSinceLastActivity = diffDays(today, lastReviewedDate || lastAcceptedDate || lastSubmitDate);
    const isEbbinghausNode = isOldQuestion && !existing?.nextReviewDate && REVIEW_INTERVALS.includes(daysSinceLastActivity);

    // 自然到期：排期日期 <= 今天 且 未打卡 且 未稳固
    const isDue = isOldQuestion && !mastered && !reviewedToday && nextReviewDate <= today;
    const isOverdue = isOldQuestion && !mastered && !reviewedToday && nextReviewDate < today;
    const overdueDays = isOverdue ? Math.max(0, diffDays(today, nextReviewDate)) : 0;

    // 艾宾浩斯优先级评分：
    // 1. 昨天刚做完（daysSinceLastActivity === 1），正处于第一天最陡峭的遗忘节点，必须第一优先复习！
    // 2. 错题加权（曾做错过的题目更需巩固）；
    // 3. 严格命中艾宾浩斯节点（2, 4, 7, 15, 30天）优先；
    // 4. 难度与阶段加权；
    let priority = 0;
    if (isDue || isEbbinghausNode) {
      if (daysSinceLastActivity === 1) priority += 100; // 昨天新题最高优
      else if (isEbbinghausNode) priority += 60;        // 周期节点次优
      if (q.fails > 0) priority += Math.min(40, q.fails * 12); // 错题高优
      priority += (7 - Math.min(6, stage)) * 4;         // 早期阶段优先
      if (q.difficulty === 'HARD') priority += 8;
      else if (q.difficulty === 'MEDIUM') priority += 4;
      if (overdueDays > 0) priority += Math.min(20, overdueDays * 2);
    }

    items.push({
      slug,
      isOldQuestion,
      title: q.title,
      number: q.number,
      difficulty: q.difficulty,
      attempts: q.attempts,
      fails: q.fails,
      everAccepted: q.everAccepted,
      lastSubmitDate,
      lastAcceptedDate,
      stage,
      stageInterval: REVIEW_INTERVALS[Math.min(stage - 1, REVIEW_INTERVALS.length - 1)],
      reviewCount,
      lastReviewedDate,
      nextReviewDate,
      mastered,
      reviewedToday,
      isDue,
      isOverdue,
      overdueDays,
      daysSinceLastActivity,
      isEbbinghausNode,
      priority,
      isTodayTask: false // 会在后续由每日配额分配
    });
  }

  // 科学挑选今日任务（Today's Tasks）：
  // 1. 今日已打卡完成的题目
  const completedToday = items.filter(i => i.reviewedToday);
  // 2. 候选池：自然到期或处于艾宾浩斯节点的未完成题目，按 priority 排序
  const candidates = items.filter(i => !i.reviewedToday && !i.mastered && (i.isDue || i.isEbbinghausNode));
  candidates.sort((a, b) => b.priority - a.priority || a.number - b.number);

  // 今日任务配额：限制为 dailyLimit（例如 5 题）
  // 已经完成的算在今日进度中，剩余配额从候选池中截取
  const quotaRemaining = Math.max(0, dailyLimit - completedToday.length);
  const pendingForToday = candidates.slice(0, quotaRemaining);

  for (const item of completedToday) item.isTodayTask = true;
  for (const item of pendingForToday) item.isTodayTask = true;

  return items;
}

// 执行打卡操作
function applyReviewAction(reviews, slug, action, today = key(Date.now() / 1000), source = 'manual') {
  if (!['pass', 'fail', 'master', 'reset'].includes(action)) throw Error('不支持的复习操作');
  let nextReviewDate;
  const current = reviews[slug] || { stage: 1, reviewCount: 0, lastReviewedDate: null, nextReviewDate: today, mastered: false };
  const updated = { ...reviews };
  let { stage = 1, reviewCount = 0, mastered = false } = current;

  if (action === 'pass') {
    reviewCount++;
    stage++;
    if (stage > 6) {
      stage = 7;
      mastered = true;
      nextReviewDate = addDays(today, 60);
    } else {
      const interval = REVIEW_INTERVALS[stage - 1];
      mastered = false;
      nextReviewDate = addDays(today, interval);
    }
  } else if (action === 'fail') {
    reviewCount++;
    stage = 1;
    mastered = false;
    nextReviewDate = addDays(today, 1);
  } else if (action === 'master') {
    stage = 7;
    mastered = true;
    nextReviewDate = addDays(today, 90);
  } else if (action === 'reset') {
    stage = 1;
    mastered = false;
    nextReviewDate = today;
  }

  updated[slug] = {
    stage,
    reviewCount,
    lastReviewedDate: today,
    nextReviewDate,
    mastered,
    source,
    updatedAt: Date.now()
  };

  return updated;
}

// 批量将早于指定天数的题目标记为已稳固/跳过
function batchMasterOlderThan(records, reviews, daysThreshold = 30, today = key(Date.now() / 1000)) {
  const schedule = computeReviewSchedule(records, reviews, today);
  const updated = { ...reviews };
  let count = 0;

  for (const item of schedule) {
    if (!item.mastered && item.daysSinceLastActivity >= daysThreshold) {
      updated[item.slug] = {
        stage: 7,
        reviewCount: (updated[item.slug]?.reviewCount || 0),
        lastReviewedDate: updated[item.slug]?.lastReviewedDate || null,
        source: 'archive',
        nextReviewDate: addDays(today, 90),
        mastered: true,
        updatedAt: Date.now()
      };
      count++;
    }
  }

  return { reviews: updated, count };
}

// 自动检测今日新 Accepted 提交，完成自动打卡并排期
function autoSyncReviewsWithSubmissions(records, reviews, today = key(Date.now() / 1000)) {
  let updated = { ...reviews };
  let changed = false;

  for (const [slug, question] of aggregateQuestions(records)) {
    const saved = updated[slug];
    if (saved && !saved.source && saved.lastReviewedDate <= key(question.firstAcceptedTime || question.firstSubmitTime)) {
      delete updated[slug];
      changed = true;
    }
  }
  const oldSlugs = new Set(records.filter(r => r.status === 'Accepted' && key(r.timestamp) < today).map(r => r.slug));
  const todayAccepted = records.filter(r => r.status === 'Accepted' && key(r.timestamp) === today && oldSlugs.has(r.slug));
  const acceptedSlugs = new Set(todayAccepted.map(r => r.slug));

  for (const slug of acceptedSlugs) {
    const existing = updated[slug];
    if (!existing || existing.lastReviewedDate !== today) {
      updated = applyReviewAction(updated, slug, 'pass', today, 'submission');
      changed = true;
    }
  }

  return { reviews: updated, changed };
}

// 统计信息与 7 天预测
function reviewStats(items, today = key(Date.now() / 1000), options = {}) {
  const dailyLimit = Number(options.dailyLimit) > 0 ? Number(options.dailyLimit) : 5;

  let todayTaskTotal = 0;
  let todayPendingCount = 0;
  let reviewedTodayCount = 0;
  let masteredCount = 0;
  let totalReviewCount = 0;
  let naturalDueCount = 0;
  let failedCount = 0;

  const forecastMap = {};
  for (let i = 0; i < 7; i++) {
    forecastMap[addDays(today, i)] = 0;
  }

  for (const item of items) {
    if (item.reviewedToday) reviewedTodayCount++;
    if (item.mastered) masteredCount++;
    if (item.isTodayTask) {
      todayTaskTotal++;
      if (!item.reviewedToday) todayPendingCount++;
    }
    if (!item.reviewedToday && !item.mastered && (item.isDue || item.isEbbinghausNode)) naturalDueCount++;
    if (item.fails > 0) failedCount++;
    totalReviewCount += item.reviewCount || 0;

    if (!item.mastered && item.nextReviewDate && forecastMap[item.nextReviewDate] !== undefined) {
      forecastMap[item.nextReviewDate]++;
    }
  }

  const isDailyGoalMet = todayTaskTotal > 0 && todayPendingCount === 0;

  const forecast = Object.entries(forecastMap).map(([date, count]) => ({
    date,
    dayLabel: date === today ? '今天' : date.slice(5),
    count: Math.min(count, dailyLimit * 2) // 展示合理视角的负荷
  }));

  return {
    dailyLimit,
    totalQuestions: items.length,
    todayTaskTotal,
    todayPendingCount,     // 今日待复习剩余题数（红点与通知展示这个！）
    isDailyGoalMet,        // 今日目标是否已全部达成
    naturalDueCount,       // 全部艾宾浩斯自然到期池
    reviewedTodayCount,    // 今日已复习题数
    masteredCount,
    failedCount,
    totalReviewCount,
    forecast
  };
}

// 待复习列表筛选与排序
function filterReviewItems(items, { filter = 'today_tasks', search = '' } = {}) {
  let filtered = [...items];

  if (filter === 'today_tasks') {
    // 今日艾宾浩斯任务（受每日配额保护，不堆积）
    filtered = filtered.filter(i => i.isTodayTask);
    filtered.sort((a, b) => {
      if (a.reviewedToday !== b.reviewedToday) return a.reviewedToday ? 1 : -1;
      return b.priority - a.priority || a.number - b.number;
    });
  } else if (filter === 'due') {
    // 艾宾浩斯自然到期池
    filtered = filtered.filter(i => (i.isDue || i.isEbbinghausNode) && !i.mastered);
    filtered.sort((a, b) => b.priority - a.priority || a.number - b.number);
  } else if (filter === 'fails') {
    // 重点错题 / 待攻克
    filtered = filtered.filter(i => i.fails > 0);
    filtered.sort((a, b) => b.fails - a.fails || b.priority - a.priority);
  } else if (filter === 'done') {
    // 今日已复习
    filtered = filtered.filter(i => i.reviewedToday);
    filtered.sort((a, b) => (b.lastReviewedDate || '').localeCompare(a.lastReviewedDate || ''));
  } else if (filter === 'mastered') {
    filtered = filtered.filter(i => i.mastered);
    filtered.sort((a, b) => String(a.number || '').localeCompare(String(b.number || '')));
  } else {
    // all 全部题目排期
    filtered.sort((a, b) => (a.nextReviewDate || '').localeCompare(b.nextReviewDate || '') || b.priority - a.priority);
  }

  if (search) {
    const q = search.trim().toLowerCase();
    filtered = filtered.filter(i =>
      [i.title, i.slug, i.number].some(v => String(v || '').toLowerCase().includes(q))
    );
  }

  return filtered;
}

window.LCreview = {
  REVIEW_INTERVALS,
  key,
  addDays,
  diffDays,
  aggregateQuestions,
  computeReviewSchedule,
  applyReviewAction,
  batchMasterOlderThan,
  autoSyncReviewsWithSubmissions,
  reviewStats,
  filterReviewItems
};
})();
