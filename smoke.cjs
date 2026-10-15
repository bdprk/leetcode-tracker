const {_electron}=require('playwright');
const {mkdtemp,writeFile}=require('node:fs/promises');
const os=require('node:os');const path=require('node:path');
(async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),'trevv-desktop-smoke-'));
 const records=Array.from({length:40},(_,i)=>({account:'demo',site:'cn',id:String(i+1),slug:'problem-'+i,title:'测试题目 '+i,number:String(i+1),timestamp:Math.floor(Date.now()/1000)-i*60,status:i%2?'Wrong Answer':'Accepted',lang:'Python3'}));
 await writeFile(path.join(profile,'tracker.json'),JSON.stringify({site:'cn',account:'demo',records,lastCollected:new Date().toISOString(),imports:{'cn:demo':{complete:true}}}));
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 const instance=await _electron.launch({executablePath:process.env.TREVV_ELECTRON_PATH||require('electron'),args:[__dirname,'--user-data-dir='+profile],env,timeout:30000});
 try{
  const page=await instance.firstWindow();await page.waitForSelector('#historical');
  await page.waitForFunction(()=>document.querySelector('#rows').children.length>0);
  const assert=require('node:assert/strict');assert.equal(await page.locator('.brand').innerText(),'LeetCode');
  assert.equal(await page.locator('.cell[data-date]').count(),365);
  assert.equal(await page.locator('#rows tr').count(),15);
  await page.getByRole('button',{name:'下一页'}).click();assert.equal(await page.locator('#page-label').innerText(),'2 / 3');
  await page.locator('#page-size').selectOption('30');assert.equal(await page.locator('#rows tr').count(),30);
  await page.locator('#search').fill('测试题目 39');assert.equal(await page.locator('#rows tr').count(),1);await page.locator('#search').fill('');
  await page.locator('.cell[data-date]').last().hover();assert.match(await page.locator('#heat-tooltip').innerText(),/Accepted/);
  assert.equal(await page.locator('#show-more').count(),0);
  await page.getByRole('button',{name:'设置',exact:true}).click();assert.equal(await page.locator('dialog').isVisible(),true);
  await page.locator('#site').selectOption('com');await page.getByRole('button',{name:'保存',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('dialog').open);
  assert.equal((await page.evaluate(()=>window.tracker.state())).site,'com');
  assert.equal(await page.locator('#theme').count(),0);
  assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor),'rgb(245, 243, 237)');
  assert.equal(await page.evaluate(()=>typeof require),'undefined');
  await page.emulateMedia({reducedMotion:'reduce'});await page.getByRole('button',{name:'账号',exact:true}).click();assert.equal(await page.locator('dialog').evaluate(el=>el.getAnimations().length),0);await page.getByRole('button',{name:'取消',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('dialog').open);
  await page.screenshot({path:path.join(__dirname,'preview.png')});
  console.log('PASS: Electron launches; IPC, settings, 365-day heatmap, warm palette, sandbox verified.');
 } finally {await instance.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
