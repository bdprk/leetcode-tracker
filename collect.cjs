const TERMINAL = new Set(['Accepted','Wrong Answer','Time Limit Exceeded','Memory Limit Exceeded','Output Limit Exceeded','Runtime Error','Compile Error','Internal Error']);
// 已保存的最终结果无需再次读取题目详情；排队/判题中的结果仍需刷新。
function planSubmissionPage(rawRows, known, history = false) {
  const cached = raw => known.get(String(raw.id || raw.submissionId || ''));
  const isFinal = raw => TERMINAL.has(cached(raw)?.status);
  return {
    rows: history ? rawRows : rawRows.filter(raw => !isFinal(raw)),
    reachedKnown: !history && rawRows.some(isFinal)
  };
}
module.exports = { planSubmissionPage };
