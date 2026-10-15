const key = timestamp => new Date(timestamp*1000+28800000).toISOString().slice(0,10);
function merge(records, incoming) {
  const index=new Map(records.map(r=>[r.account+':'+r.site+':'+r.id,r]));
  for(const r of incoming) index.set(r.account+':'+r.site+':'+r.id,r);
  return [...index.values()].sort((a,b)=>b.timestamp-a.timestamp);
}
function normalize(row,site,account) {
  const slug=row.title_slug||row.titleSlug||row.question?.titleSlug;
  const id=String(row.id||row.submissionId||'');
  const timestamp=Number(row.timestamp||row.submitTime);
  if(!id||!slug||!Number.isFinite(timestamp))throw Error('力扣提交接口字段发生变化，未保存不完整记录');
  const status=row.status_display||row.statusDisplay||(row.status===10?'Accepted':null);
  if(!status)throw Error('提交结果缺失，请稍后刷新');
  return {id,site,account,slug,title:row.question?.translatedTitle||row.title||row.question?.title||slug,number:row.question?.questionFrontendId||row.number||'',difficulty:row.question?.difficulty||row.difficulty||'',timestamp,status,lang:row.lang||'Unknown'};
}
function historyView(records,{mode='history',date,search=''}={}){
  let rows=mode==='today'?records.filter(r=>key(r.timestamp)===date):records;
  if(mode==='problems'){const questions=new Map();for(const r of [...rows].sort((a,b)=>b.timestamp-a.timestamp)){const id=r.site+':'+r.slug;const prior=questions.get(id);if(!prior)questions.set(id,{...r,attempts:1,everAccepted:r.status==='Accepted'});else{prior.attempts++;prior.everAccepted ||= r.status==='Accepted';}}rows=[...questions.values()];}
  const query=search.trim().toLowerCase();return rows.filter(r=>!query||[r.title,r.slug,r.number].some(value=>String(value||'').toLowerCase().includes(query))).sort((a,b)=>b.timestamp-a.timestamp);
}
function summary(records,date){const rows=records.filter(r=>key(r.timestamp)===date);return {rows,attempted:new Set(rows.map(r=>r.site+':'+r.slug)).size,accepted:new Set(rows.filter(r=>r.status==='Accepted').map(r=>r.site+':'+r.slug)).size,submissions:rows.length};}
module.exports={key,merge,normalize,summary,historyView};
