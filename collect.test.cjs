const {test}=require('node:test');
const assert=require('node:assert/strict');
const {planSubmissionPage}=require('./collect.cjs');
test('增量页有新旧混合时只处理新记录，并停止继续翻旧页',()=>{
  const known=new Map([['2',{status:'Accepted'}],['1',{status:'Wrong Answer'}]]);
  const page=planSubmissionPage([{id:3},{id:2},{id:1}],known);
  assert.deepEqual(page.rows,[{id:3}]);
  assert.equal(page.reachedKnown,true);
  assert.deepEqual(planSubmissionPage([{id:2}],known).rows,[]);
});
test('新提交跨多页时继续获取，历史导入不受增量截止影响',()=>{
  const known=new Map([['1',{status:'Accepted'}]]);
  assert.equal(planSubmissionPage([{id:3},{id:2}],known).reachedKnown,false);
  assert.deepEqual(planSubmissionPage([{id:2},{id:1}],known,true),{rows:[{id:2},{id:1}],reachedKnown:false});
});
test('正在判题的已知提交不能作为截止点，仍需刷新结果',()=>{
  const known=new Map([['1',{status:'Pending'}]]);
  assert.deepEqual(planSubmissionPage([{id:1}],known),{rows:[{id:1}],reachedKnown:false});
});
