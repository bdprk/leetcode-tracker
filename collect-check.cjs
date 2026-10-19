const {_electron}=require('playwright');
const {mkdtemp,writeFile}=require('node:fs/promises');
const os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
(async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),'leetcode-collect-check-'));
 await writeFile(path.join(profile,'tracker.json'),JSON.stringify({site:'cn',account:'demo',auto:false,token:'',records:[{id:'1',site:'cn',account:'demo',slug:'old',title:'旧题',number:'1',status:'Accepted',timestamp:1700000000}],reviews:{}}));
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 const instance=await _electron.launch({executablePath:process.env.TREVV_ELECTRON_PATH||require('electron'),args:[__dirname,'--user-data-dir='+profile],env});
 try{
  await instance.evaluate(({session})=>{
   global.collectCalls=[];global.collectLimited=false;
   session.fromPartition('persist:leetcode-cn').fetch=async(url,options)=>{
    global.collectCalls.push(new URL(url).pathname);
    await new Promise(r=>setTimeout(r,30));
    if(global.collectLimited)return new Response('{}',{status:429});
    if(url.includes('/api/submissions/'))return new Response(JSON.stringify({has_next:true,submissions_dump:[{id:'2',title:'新题',timestamp:1700000100,status_display:'Accepted'},{id:'1',title:'旧题',timestamp:1700000000,status_display:'Accepted'}]}));
    const query=JSON.parse(options.body).query;
    return new Response(JSON.stringify(query.includes('userStatus')?{data:{userStatus:{isSignedIn:true,username:'demo'}}}:{data:{submissionDetail:{question:{titleSlug:'new',translatedTitle:'新题',questionFrontendId:'2',difficulty:'EASY'}}}}));
   };
  });
  const page=await instance.firstWindow();await page.waitForFunction(()=>window.tracker);
  const result=await page.evaluate(()=>window.tracker.collect());
  assert.equal(result.records.length,2);assert.equal(result.busy,false);
  const calls=await instance.evaluate(()=>global.collectCalls);
  assert.equal(calls.filter(p=>p.includes('/api/submissions/')).length,1);
  assert.equal(calls.length,3); // 身份校验 + 一页提交 + 一道新题详情
  await instance.evaluate(()=>{global.collectCalls=[];global.collectLimited=true;});
  await assert.rejects(()=>page.evaluate(()=>window.tracker.collect()),/429/);
  assert.equal((await instance.evaluate(()=>global.collectCalls)).length,1);
  assert.equal((await page.evaluate(()=>window.tracker.state())).busy,false);
  console.log('PASS: official collection uses 1 page + 1 new detail, skips old details and extra pages; 429 fails immediately; busy cleared. Mock network, not live latency.');
 }finally{await instance.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
