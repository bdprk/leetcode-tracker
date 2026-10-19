const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  REVIEW_INTERVALS,
  addDays,
  diffDays,
  aggregateQuestions,
  computeReviewSchedule,
  applyReviewAction,
  batchMasterOlderThan,
  autoSyncReviewsWithSubmissions,
  reviewStats,
  filterReviewItems
} = require('./review.cjs');

test('日期工具函数计算正确', () => {
  assert.equal(addDays('2026-10-15', 1), '2026-10-16');
  assert.equal(addDays('2026-10-15', 7), '2026-10-22');
  assert.equal(diffDays('2026-10-16', '2026-10-15'), 1);
  assert.equal(diffDays('2026-10-15', '2026-10-16'), -1);
});

test('艾宾浩斯每日配额保护，避免单日复习题量过载', () => {
  const today = '2026-10-16';
  const yesterdayTs = Date.parse('2026-10-15T12:00:00Z') / 1000;
  // 模拟昨天做了 20 道题目
  const records = Array.from({ length: 20 }, (_, i) => ({
    slug: 'prob-' + i, title: '题目 ' + i, number: String(i + 1), difficulty: 'MEDIUM',
    status: 'Accepted', timestamp: yesterdayTs - i * 60, lang: 'C++'
  }));

  // 默认每日配额 5 题
  const schedule = computeReviewSchedule(records, {}, today, { dailyLimit: 5 });
  const stats = reviewStats(schedule, today, { dailyLimit: 5 });

  assert.equal(stats.dailyLimit, 5);
  assert.equal(stats.todayTaskTotal, 5);
  assert.equal(stats.todayPendingCount, 5);

  // 过滤今日任务
  const todayTasks = filterReviewItems(schedule, { filter: 'today_tasks' });
  assert.equal(todayTasks.length, 5);

  // 打卡完成 1 题后，今日待复习数从 5 变为 4
  const updatedReviews = applyReviewAction({}, todayTasks[0].slug, 'pass', today);
  const updatedSchedule = computeReviewSchedule(records, updatedReviews, today, { dailyLimit: 5 });
  const updatedStats = reviewStats(updatedSchedule, today, { dailyLimit: 5 });
  assert.equal(updatedStats.todayPendingCount, 4);
  assert.equal(updatedStats.reviewedTodayCount, 1);
});

test('打卡操作 pass 推进阶段，fail 重置阶段', () => {
  const today = '2026-10-16';
  let reviews = {};
  reviews = applyReviewAction(reviews, 'two-sum', 'pass', today);
  assert.equal(reviews['two-sum'].stage, 2);
  assert.equal(reviews['two-sum'].nextReviewDate, '2026-10-18');
  assert.equal(reviews['two-sum'].reviewCount, 1);

  reviews = applyReviewAction(reviews, 'two-sum', 'pass', '2026-10-18');
  assert.equal(reviews['two-sum'].stage, 3);
  assert.equal(reviews['two-sum'].nextReviewDate, '2026-10-22');

  reviews = applyReviewAction(reviews, 'two-sum', 'fail', '2026-10-22');
  assert.equal(reviews['two-sum'].stage, 1);
  assert.equal(reviews['two-sum'].nextReviewDate, '2026-10-23');
});
const ts = date => Date.parse(date + 'T04:00:00Z') / 1000;
const record = (slug, date, status = 'Accepted') => ({slug, title: slug, number:'1', timestamp:ts(date), status});
test('今日首次做题不算复习，次日进入推荐；旧题今日通过只打卡一次', () => {
  const records = [record('new','2026-10-17'), record('old','2026-10-16'),record('old','2026-10-17')];
  const result = autoSyncReviewsWithSubmissions(records, {}, '2026-10-17');
  assert.equal(result.reviews.new, undefined);
  assert.equal(result.reviews.old.reviewCount, 1);
  assert.equal(autoSyncReviewsWithSubmissions(records,result.reviews,'2026-10-17').changed,false);
  const items=computeReviewSchedule(records,result.reviews,'2026-10-17');
  assert.equal(items.find(i=>i.slug==='new').reviewedToday,false);
  assert.equal(items.find(i=>i.slug==='new').isTodayTask,false);
  assert.equal(computeReviewSchedule(records,result.reviews,'2026-10-18').find(i=>i.slug==='new').isTodayTask,true);
});
test('修复旧版本首次自动打卡，手动未来排期不被间隔节点提前抽取', () => {
  const records=[record('new','2026-10-17'),record('old','2026-10-16')];
  const reviews={new:{stage:2,reviewCount:1,lastReviewedDate:'2026-10-17',nextReviewDate:'2026-10-19'},old:{stage:2,reviewCount:1,lastReviewedDate:'2026-10-16',nextReviewDate:'2026-10-20',source:'manual'}};
  const items=computeReviewSchedule(records,reviews,'2026-10-17');
  assert.equal(items.find(i=>i.slug==='new').reviewCount,0);
  assert.equal(items.find(i=>i.slug==='new').nextReviewDate,'2026-10-18');
  assert.equal(items.find(i=>i.slug==='old').isTodayTask,false);
});

test('从未通过的题从所有复习视图、统计和批量归档排除，即使有旧打卡', () => {
  const records=[record('failed','2026-09-01','Wrong Answer'),record('passed','2026-10-16'),record('passed','2026-10-17','Wrong Answer')];
  const reviews={failed:{stage:2,reviewCount:1,lastReviewedDate:'2026-10-17',nextReviewDate:'2026-10-17'}};
  const items=computeReviewSchedule(records,reviews,'2026-10-17');
  assert.deepEqual(items.map(i=>i.slug),['passed']);
  for(const filter of ['today_tasks','due','fails','done','mastered','all']){
    assert.equal(filterReviewItems(items,{filter}).some(i=>i.slug==='failed'),false);
  }
  assert.equal(reviewStats(items,'2026-10-17').totalQuestions,1);
  assert.equal(batchMasterOlderThan(records,{},30,'2026-10-17').count,0);
  assert.equal(items[0].isTodayTask,true);
});
test('以前只失败、今天首次通过仍是首次学习，明天才开始复习', () => {
  const records=[record('first-pass','2026-10-15','Wrong Answer'),record('first-pass','2026-10-17')];
  const synced=autoSyncReviewsWithSubmissions(records,{},'2026-10-17');
  assert.equal(synced.reviews['first-pass'],undefined);
  const item=computeReviewSchedule(records,synced.reviews,'2026-10-17')[0];
  assert.equal(item.reviewedToday,false);
  assert.equal(item.isTodayTask,false);
  assert.equal(item.nextReviewDate,'2026-10-18');
  assert.equal(computeReviewSchedule(records,{},'2026-10-18')[0].isTodayTask,true);
});
