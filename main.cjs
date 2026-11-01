const {app,BrowserWindow,ipcMain,session,Tray,Menu,nativeImage,safeStorage,Notification}=require('electron');
const fs=require('node:fs/promises');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {key,merge,normalize,summary}=require('./core.cjs');
const {computeReviewSchedule,applyReviewAction,batchMasterOlderThan,autoSyncReviewsWithSubmissions,reviewStats}=require('./review.cjs');
const fetch=require('./cloud-client.cjs');
const {planSubmissionPage}=require('./collect.cjs');
let win,tray,loginWindow,quitting=false,busy=false,cloudTask=null;
let lastCloudPull=0;
let store={site:'cn',account:'',records:[],lastCollected:null,lastUploaded:null,error:'',auto:true,token:'',reviews:{},reviewSettings:{notify:true,notifyTime:'09:00',lastNotifiedDate:''}};
const host=()=> 'https://leetcode.'+(store.site==='com'?'com':'cn');
const file=()=>path.join(app.getPath('userData'),'tracker.json');
let writes=Promise.resolve();
function persist(){const snapshot=JSON.stringify(store);const next=writes.catch(()=>{}).then(async()=>{await fs.writeFile(file()+'.tmp',snapshot,'utf8');await fs.rename(file()+'.tmp',file());});writes=next;return next;}
const lcSession=()=>session.fromPartition('persist:leetcode-'+store.site);
function view(){
  const {token,catalogues,uploaded,...data}=store;
  const accountRecords=store.records.filter(r=>r.account===store.account&&r.site===store.site);
  const today=key(Date.now()/1000);
  const dailyLimit=Number(store.reviewSettings?.dailyLimit)||5;
  const schedule=computeReviewSchedule(accountRecords,store.reviews||{},today,{dailyLimit});
  const rStats=reviewStats(schedule,today,{dailyLimit});
  return {...data,records:accountRecords,hasToken:!!token,busy,cloudBusy:!!cloudTask,reviewSchedule:schedule,reviewStats:rStats,reviewSettings:store.reviewSettings||{notify:true,notifyTime:'09:00',dailyLimit:5,lastNotifiedDate:''}};
}
async function requestJson(url,options={},policy={}){
  for(let attempt=0;attempt<(policy.history?3:1);attempt++){
    const response=await lcSession().fetch(url,{...options,signal:AbortSignal.timeout(policy.history?30000:12000)});
    if([403,429].includes(response.status)&&policy.history&&attempt<2){await response.body?.cancel();await new Promise(resolve=>setTimeout(resolve,15000*(attempt+1)));continue;}
    if(!response.ok)throw Error('力扣 '+new URL(url).pathname+' 返回 '+response.status+'；已保存进度，请稍后重试或在登录窗口完成验证');
    let data;try{data=await response.json()}catch{throw Error('力扣返回验证页面，请打开登录窗口完成验证')}
    if(data.errors?.some(e=>/访问限制|rate.limit/i.test(e.message))&&policy.history&&attempt<2){await new Promise(resolve=>setTimeout(resolve,15000*(attempt+1)));continue;}
    return data;
  }
}
async function collect(options={}){
  if(busy)throw Error('正在同步，请稍候');busy=true;
  try{
    const started=Date.now();
    const history=options?.history===true;
    const request=(url,opts)=>requestJson(url,opts,{history});
    const csrf=(await lcSession().cookies.get({url:host(),name:'csrftoken'}))[0]?.value;
    const profile=await request(host()+'/graphql/',{method:'POST',headers:{'Content-Type':'application/json','Referer':host()+'/',...(csrf?{'x-csrftoken':csrf}:{})},body:JSON.stringify({query:'query { userStatus { isSignedIn username } }'})});
    const user=profile.data?.userStatus;if(!user?.isSignedIn||!user.username)throw Error('请先登录力扣账号');
    if(store.account&&store.account!==user.username)throw Error('当前登录账号与本地记录不一致，请退出力扣并登录原账号');
    store.account=user.username;
    store.imports ||= {};
    const importKey=store.site+':'+store.account;
    const progress=store.imports[importKey]||{offset:0,lastKey:null,complete:false};
    if(history&&progress.complete)return view();
    const known=new Map(store.records.filter(r=>r.site===store.site&&r.account===store.account).map(r=>[r.id,r]));
    let offset=history?progress.offset:0,lastKey=history?progress.lastKey:null,complete=false;
    const cache=new Map(store.records.filter(r=>r.site===store.site).map(r=>[r.title,r]));
    if(store.site==='cn'){
      store.catalogues ||= {};
      let catalogue=store.catalogues.cn;
      // 常规同步复用已有目录；缺失题目按提交详情补齐，避免阻塞于全站目录扫描。
      catalogue ||= {questions:[]};
      for(const q of catalogue.questions){const cached={slug:q.titleSlug,title:q.translatedTitle||q.title,number:q.questionFrontendId,difficulty:q.difficulty};cache.set(q.title,cached);if(q.translatedTitle)cache.set(q.translatedTitle,cached);}
    }
    for(let page=0;page<20;page++){
      const data=await request(host()+'/api/submissions/?offset='+offset+'&limit=20'+(lastKey?'&lastkey='+encodeURIComponent(typeof lastKey==='string'?lastKey:JSON.stringify(lastKey)):''));
      if(!Array.isArray(data.submissions_dump))throw Error('此站点的提交接口不兼容，需适配后才能采集');
      const plan=planSubmissionPage(data.submissions_dump,known,history);
      const rows=[];
      for(const raw of plan.rows){
        const saved=known.get(String(raw.id||raw.submissionId));
        if(saved){rows.push(normalize({...raw,question:{titleSlug:saved.slug,translatedTitle:saved.title,questionFrontendId:saved.number,difficulty:saved.difficulty}},store.site,user.username));continue;}
        let row=raw;
        if(!raw.title_slug&&!raw.titleSlug&&!raw.question?.titleSlug){
          let question=cache.get(raw.title);
          if(question)question={titleSlug:question.slug,translatedTitle:question.title,questionFrontendId:question.number,difficulty:question.difficulty};
          else {
            const endpoint=store.site==='cn'?'/graphql/noj/':'/graphql/';
            const field=store.site==='cn'?'submissionDetail':'submissionDetails';
            const idType=store.site==='cn'?'ID!':'Int!';
            const detail=await request(host()+endpoint,{method:'POST',headers:{'Content-Type':'application/json',Referer:host()+'/',...(csrf?{'x-csrftoken':csrf}:{})},body:JSON.stringify({query:'query($id:'+idType+'){'+field+'(submissionId:$id){question{titleSlug title '+(store.site==='cn'?'translatedTitle ':'')+'questionFrontendId difficulty}}}',variables:{id:store.site==='cn'?String(raw.id):Number(raw.id)}})});
            question=detail.data?.[field]?.question;
            if(!question?.titleSlug)throw Error('无法读取提交 '+raw.id+' 对应题目信息：'+(detail.errors?.[0]?.message||'题目不可访问')+'；已获取的前页记录仍保留');
          }
          row={...raw,question};
        }
        const normalized=normalize(row,store.site,user.username);rows.push(normalized);cache.set(raw.title,normalized);
      }
      store.records=merge(store.records,rows);offset+=data.submissions_dump.length;lastKey=data.last_key||null;
      const reachedEnd=!data.has_next||!data.submissions_dump.length;
      if(history||(!progress.offset&&!progress.complete))store.imports[importKey]={offset,lastKey,complete:reachedEnd};
      const today=key(Date.now()/1000);
      const curRecords=store.records.filter(r=>r.account===store.account&&r.site===store.site);
      const {reviews:syncedReviews,changed}=autoSyncReviewsWithSubmissions(curRecords,store.reviews||{},today);
      if(changed)store.reviews=syncedReviews;
      store.lastCollected=new Date().toISOString();store.error='';await persist();updateTray();
      if(reachedEnd||plan.reachedKnown){complete=true;break;}
      if(history)await new Promise(resolve=>setTimeout(resolve,1200));
    }
    const today=key(Date.now()/1000);
    const curRecords=store.records.filter(r=>r.account===store.account&&r.site===store.site);
    const {reviews:syncedReviews,changed}=autoSyncReviewsWithSubmissions(curRecords,store.reviews||{},today);
    if(changed)store.reviews=syncedReviews;
    store.error=complete?'':'本批已保存；点击「继续导入历史」获取更早的提交';await persist();updateTray();
    store.lastCollectDurationMs=Date.now()-started;
    checkDailyNotification();
    busy=false;if(store.token)syncCloud();return view();
  }catch(e){store.error=e.message;await persist();throw e}finally{busy=false;}
}
async function upload(){
  if(!store.token)throw Error('请先设置网站同步密钥');
  const token=safeStorage.decryptString(Buffer.from(store.token,'base64'));
  const records=store.records.filter(r=>r.site===store.site&&r.account===store.account);
  store.uploaded ||= {};
  const signature=r=>JSON.stringify([r.status,r.title,r.lang]);
  const id=r=>r.account+':'+r.site+':'+r.id;
  const pending=records.filter(r=>store.uploaded[id(r)]!==signature(r));
  for(let i=0;i<pending.length;i+=100){const batch=pending.slice(i,i+100);const response=await fetch('https://www.bdprk.com/api/leetcode/sync',{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({records:batch.map(({account,...r})=>r)})});if(!response.ok)throw Error('云端同步失败（'+response.status+'），稍后自动重试');for(const r of batch)store.uploaded[id(r)]=signature(r);await persist();}
  if(!records.length)throw Error('还没有可上传的本地提交记录');
  store.lastUploaded=new Date().toISOString();await persist();return view();
}
// 全量拉云端归档不便宜：分页下载 + 全量合并 + 整库落盘，不能每分钟都跑。
// 规则：设置里关掉自动同步就只响应手动/明确触发；本地有未上传的改动时立即同步；
// 否则全量拉取最多 10 分钟一次。
function syncCloud(force=false){
  if(cloudTask)return cloudTask;
  if(!store.token||!store.account)return Promise.resolve(view());
  if(!force&&store.auto===false)return Promise.resolve(view());
  if(!force){
    const site=store.site,account=store.account;
    const pending=store.records.some(r=>{
      if(r.site!==site||r.account!==account)return false;
      const id=account+':'+site+':'+r.id;
      return store.uploaded?.[id]!==JSON.stringify([r.status,r.title,r.lang]);
    });
    if(!pending&&Date.now()-lastCloudPull<10*60*1000)return Promise.resolve(view());
  }
  cloudTask=(async()=>{try{
    const token=safeStorage.decryptString(Buffer.from(store.token,'base64'));
    const remote=[];for(let offset=0;offset<=1000000;offset+=500){const response=await fetch('https://www.bdprk.com/api/cloud/leetcode/archive?site='+store.site+'&offset='+offset,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});if(!response.ok)throw Error('云端连接失败（'+response.status+'）');const data=await response.json();remote.push(...data.records.map(r=>({...r,account:store.account})));if(!data.hasMore)break;}
    // Preserve richer local metadata; cloud restores records absent on this device.
    store.records=merge(remote,store.records);await persist();await upload();store.cloudError='';lastCloudPull=Date.now();await persist();updateTray();return view();
  }catch(e){store.cloudError=e.message;await persist();return view()}finally{cloudTask=null}})();return cloudTask;
}
function show(tab){
  if(!win)return;
  win.show();
  win.focus();
  if(tab)win.webContents.send('tracker:switchTab',tab);
}
function updateTray(){
  if(!tray)return;
  const today=key(Date.now()/1000);
  const cur=store.records.filter(r=>r.account===store.account&&r.site===store.site);
  const s=summary(cur,today);
  const dailyLimit=Number(store.reviewSettings?.dailyLimit)||5;
  const schedule=computeReviewSchedule(cur,store.reviews||{},today,{dailyLimit});
  const rStats=reviewStats(schedule,today,{dailyLimit});
  const dueTip=rStats.todayPendingCount>0?`今日待复习 ${rStats.todayPendingCount} 题 · `:rStats.isDailyGoalMet?'今日复习达成 · ':'';
  tray.setToolTip(`trevv · ${dueTip}今日 ${s.attempted} 题 / ${s.submissions} 次提交`);
  const reviewLabel=rStats.isDailyGoalMet
    ?'🎉 今日艾宾浩斯复习已达成！'
    :rStats.todayPendingCount>0
      ?`今日艾宾浩斯复习 (${rStats.todayTaskTotal-rStats.todayPendingCount}/${rStats.todayTaskTotal} 题)`
      :'今日复习已达成 🎉';
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'打开刷题面板',click:()=>show('dashboard')},
    {label:reviewLabel,click:()=>show('review')},
    {label:'获取提交记录',click:()=>collect().catch(()=>{})},
    {type:'separator'},
    {label:'退出',click:()=>app.quit()}
  ]));
}
function checkDailyNotification(){
  if(!win||store.reviewSettings?.notify===false)return;
  const today=key(Date.now()/1000);
  if(store.reviewSettings?.lastNotifiedDate===today)return;
  const localTime=new Date(Date.now()+28800000).toISOString().slice(11,16);
  if(localTime<(store.reviewSettings?.notifyTime||'09:00'))return;
  const cur=store.records.filter(r=>r.account===store.account&&r.site===store.site);
  if(!cur.length)return;
  const dailyLimit=Number(store.reviewSettings?.dailyLimit)||5;
  const schedule=computeReviewSchedule(cur,store.reviews||{},today,{dailyLimit});
  const rStats=reviewStats(schedule,today,{dailyLimit});
  if(rStats.todayPendingCount>0&&Notification.isSupported()){
    const dueSample=schedule.filter(i=>i.isTodayTask&&!i.reviewedToday).slice(0,3).map(i=>i.title).join('、');
    const n=new Notification({
      title:'力扣艾宾浩斯复习提醒 · trevv',
      body:`今日记忆巩固任务：${rStats.todayPendingCount} 道题（${dueSample}等），趁热打铁不遗忘！`,
      icon:path.join(__dirname,'ui','icon.png')
    });
    n.on('click',()=>show('review'));
    n.show();
    store.reviewSettings={...(store.reviewSettings||{}),lastNotifiedDate:today};
    persist();
  }
}
function login(){
  if(loginWindow&&!loginWindow.isDestroyed()){loginWindow.focus();return;}
  loginWindow=new BrowserWindow({width:1100,height:820,title:'登录力扣 · trevv',icon:path.join(__dirname,'ui','icon.ico'),autoHideMenuBar:true,webPreferences:{partition:'persist:leetcode-'+store.site,nodeIntegration:false,contextIsolation:true,sandbox:true}});
  loginWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  loginWindow.loadURL(host()+'/accounts/login/');
  loginWindow.on('closed',()=>{if(!busy)collect().catch(()=>{})});
}
app.setAppUserModelId('com.bdprk.leetcode');
if(!app.requestSingleInstanceLock())app.quit();
else {
app.on('second-instance',()=>{if(win)show()});app.on('before-quit',()=>{quitting=true});
app.on('window-all-closed',e=>e.preventDefault());
app.whenReady().then(async()=>{
  try{store={...store,...JSON.parse(await fs.readFile(file(),'utf8'))}}catch(e){if(e.code!=='ENOENT')throw e;}
  win=new BrowserWindow({width:1180,height:820,minWidth:840,minHeight:640,title:'trevv LeetCode',icon:path.join(__dirname,'ui','icon.ico'),autoHideMenuBar:true,backgroundColor:'#F5F3ED',webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true,spellcheck:false}});
  win.setTitle('LeetCode');
  win.on('page-title-updated',event=>event.preventDefault());
  const localUrl=pathToFileURL(path.join(__dirname,'index.html')).href;
  win.webContents.on('will-navigate',(event,url)=>{if(url!==localUrl)event.preventDefault()});win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  for(const [name,fn] of Object.entries({state:()=>view(),openCloud:async()=>{if(!store.token)throw Error('设备尚未配对');const response=await fetch('https://cloud.bdprk.com/cloud/leetcode',{headers:{Authorization:'Bearer '+safeStorage.decryptString(Buffer.from(store.token,'base64'))}});if(!response.ok)throw Error('云端空间暂时不可用');const cloudWindow=new BrowserWindow({width:1000,height:780,title:'小云端 · LeetCode',icon:path.join(__dirname,'ui','icon.ico'),autoHideMenuBar:true,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:'cloud-view'}});cloudWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));cloudWindow.webContents.on('will-navigate',(e,url)=>{e.preventDefault();if(/^https:\/\/leetcode\.(cn|com)\/problems\/[A-Za-z0-9-]+\/$/.test(url))require('electron').shell.openExternal(url)});await cloudWindow.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(await response.text()));},login:()=>{login();return view()},collect,upload,saveSettings:async(options)=>{
    if(busy||cloudTask)throw Error('请等待当前同步完成');if(!options||!['cn','com'].includes(options.site))throw Error('站点无效');
    if(store.site!==options.site){if(loginWindow&&!loginWindow.isDestroyed())loginWindow.close();store.site=options.site;store.account='';store.lastCollected=null;store.lastUploaded=null;}
    store.auto=!!options.auto;
    if(typeof options.token==='string'&&options.token.trim()){if(!safeStorage.isEncryptionAvailable())throw Error('系统加密不可用，无法保存密钥');store.token=safeStorage.encryptString(options.token.trim()).toString('base64');}
    if(options.clearToken)store.token='';await persist();updateTray();if(store.token)setTimeout(()=>syncCloud(true),0);return view();
  },openProblem:async(slug)=>{if(typeof slug!=='string'||!/^[A-Za-z0-9-]{1,180}$/.test(slug))throw Error('题目地址无效');await require('electron').shell.openExternal(host()+'/problems/'+slug+'/');},
  reviewAction:async(slug,action)=>{if(typeof slug!=='string'||!slug)throw Error('题目无效');const today=key(Date.now()/1000);const question=computeReviewSchedule(store.records.filter(r=>r.account===store.account&&r.site===store.site),store.reviews||{},today).find(i=>i.slug===slug);if(!question)throw Error('至少通过一次的题目才能复习');if(!question.isOldQuestion)throw Error('首次通过的题目从明天开始复习');if(question.reviewedToday&&action==='pass')return view();store.reviews=applyReviewAction(store.reviews||{},slug,action,today);await persist();updateTray();return view();},
  batchReviewAction:async(action,options={})=>{const today=key(Date.now()/1000);const cur=store.records.filter(r=>r.account===store.account&&r.site===store.site);if(action==='masterOlderThan'){const days=Number(options.days)||30;const res=batchMasterOlderThan(cur,store.reviews||{},days,today);store.reviews=res.reviews;await persist();updateTray();return view();}throw Error('不支持的批量操作');},
  saveReviewSettings:async(settings={})=>{store.reviewSettings={...(store.reviewSettings||{}),...settings};await persist();return view();}})){
    ipcMain.handle('tracker:'+name,async(event,...args)=>{if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw Error('来源无效');if(name==='upload'){if(busy)throw Error('正在同步，请稍候');busy=true;try{return await fn(...args)}finally{busy=false}}return fn(...args)});
  }
  const trayIconPath=process.platform==='win32'?path.join(__dirname,'ui','icon.ico'):path.join(__dirname,'ui','tray-icon.png');
  tray=new Tray(trayIconPath);updateTray();tray.on('double-click',()=>show('dashboard'));
  win.on('close',event=>{if(!quitting){event.preventDefault();win.hide()}});await win.loadFile('index.html');
  store.auto=true;
  setTimeout(()=>syncCloud(),1000);
  setTimeout(()=>{if(store.account&&!busy)collect().catch(()=>{})},8000);
  setTimeout(()=>checkDailyNotification(),3000);
  setInterval(()=>{if(!busy&&store.auto!==false)syncCloud()},60000);
  setInterval(()=>{if(store.auto&&store.account&&!busy)collect().catch(()=>{})},5*60*1000);
  setInterval(()=>checkDailyNotification(),60*1000);
}).catch(error=>{require('electron').dialog.showErrorBox('启动失败',error.message);app.quit()});
}
