const {_electron}=require('playwright');
const {mkdtemp,writeFile}=require('node:fs/promises');
const os=require('node:os');const path=require('node:path');
(async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),'trevv-desktop-smoke-'));
 const records=Array.from({length:40},(_,i)=>({
   account:'demo',site:'cn',id:String(i+1),slug:'problem-'+i,
   title:'测试题目 '+i,number:String(i+1),difficulty:i%3===0?'EASY':i%3===1?'MEDIUM':'HARD',
   timestamp:Math.floor(Date.now()/1000)-(i<20?86400:0)-i*60,status:i%2?'Wrong Answer':'Accepted',lang:'Python3'
 }));
 await writeFile(path.join(profile,'tracker.json'),JSON.stringify({
   site:'cn',account:'demo',records,lastCollected:new Date().toISOString(),imports:{'cn:demo':{complete:true}},
   reviews:{},reviewSettings:{notify:true,notifyTime:'09:00',lastNotifiedDate:''}
 }));
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 const instance=await _electron.launch({executablePath:process.env.TREVV_ELECTRON_PATH||require('electron'),args:[__dirname,'--user-data-dir='+profile],env,timeout:30000});
 try{
  const page=await instance.firstWindow();await page.waitForSelector('#historical');
  await page.waitForFunction(()=>document.querySelector('#rows').children.length>0);
  const assert=require('node:assert/strict');
  assert.equal(await page.locator('.brand').innerText(),'LeetCode');
  assert.equal(await page.locator('.cell[data-date]').count(),365);
  assert.equal(await page.locator('#rows tr').count(),15);
  await page.getByRole('button',{name:'下一页'}).click();assert.equal(await page.locator('#page-label').innerText(),'2 / 3');
  await page.locator('#page-size').selectOption('30');assert.equal(await page.locator('#rows tr').count(),30);
  await page.locator('#search').fill('测试题目 39');assert.equal(await page.locator('#rows tr').count(),1);await page.locator('#search').fill('');
  await page.locator('.cell[data-date]').last().hover();assert.match(await page.locator('#heat-tooltip').innerText(),/Accepted/);

  // 验证概览页复习 Banner 存在且有内容
  assert.equal(await page.locator('#review-banner').isVisible(),true);
  assert.match(await page.locator('#review-banner-title').innerText(),/待复习|复习任务/);

  // 点击侧边栏「复习计划」切换到复习视图
  await page.locator('#review-nav').click();
  await page.waitForFunction(()=>!document.querySelector('#review-view').hidden);
  assert.equal(await page.locator('#dashboard-view').isVisible(),false);
  assert.equal(await page.locator('#review-view').isVisible(),true);

  // 验证未来 7 天负载预测卡片
  assert.equal(await page.locator('.forecast-bar-item').count(),7);

  // 验证复习列表和操作按钮
  await page.waitForFunction(()=>document.querySelector('#review-rows tr td .problem')!==null);
  const firstProblemTitle=await page.locator('#review-rows tr td .problem').first().innerText();
  assert.ok(firstProblemTitle.length>0);

  // 验证「掌握」打卡交互
  const initialDone=await page.locator('#rev-stat-done').innerText();
  await page.locator('#review-rows tr td .rev-btn--pass').first().click();
  await page.waitForTimeout(500);
  const updatedDone=await page.locator('#rev-stat-done').innerText();
  assert.notEqual(initialDone,updatedDone);

  // 验证设置对话框中的复习通知选项
  await page.getByRole('button',{name:'设置',exact:true}).click();
  assert.equal(await page.locator('dialog').isVisible(),true);
  assert.equal(await page.locator('#review-notify').isChecked(),true);
  await page.locator('#site').selectOption('com');
  await page.getByRole('button',{name:'保存',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('dialog').open);
  assert.equal((await page.evaluate(()=>window.tracker.state())).site,'com');

  // 切回复习面板并截图
  await page.locator('#review-nav').click();
  await page.waitForTimeout(300);
  await page.screenshot({path:path.join(__dirname,'preview.png')});
  console.log('PASS: Electron launches; spaced repetition review module, forecast bars, pass/fail actions, notifications setting, heatmap verified.');
 } finally {await instance.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
