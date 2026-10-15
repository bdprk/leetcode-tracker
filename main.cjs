const {app,BrowserWindow,ipcMain,session,Tray,Menu,nativeImage,safeStorage}=require('electron');
const fs=require('node:fs/promises');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {key,merge,normalize,summary}=require('./core.cjs');
const fetch=require('./cloud-client.cjs');
let win,tray,loginWindow,quitting=false,busy=false,cloudTask=null;
let store={site:'cn',account:'',records:[],lastCollected:null,lastUploaded:null,error:'',auto:true,token:''};
const host=()=> 'https://leetcode.'+(store.site==='com'?'com':'cn');
const file=()=>path.join(app.getPath('userData'),'tracker.json');
let writes=Promise.resolve();
function persist(){const snapshot=JSON.stringify(store);const next=writes.catch(()=>{}).then(async()=>{await fs.writeFile(file()+'.tmp',snapshot,'utf8');await fs.rename(file()+'.tmp',file());});writes=next;return next;}
const lcSession=()=>session.fromPartition('persist:leetcode-'+store.site);
function view(){const {token,catalogues,uploaded,...data}=store;return {...data,records:store.records.filter(r=>r.account===store.account&&r.site===store.site),hasToken:!!token,busy,cloudBusy:!!cloudTask};}
async function requestJson(url,options={}){
  for(let attempt=0;attempt<3;attempt++){
    const response=await lcSession().fetch(url,{...options,signal:AbortSignal.timeout(30000)});
    if([403,429].includes(response.status)&&attempt<2){await response.body?.cancel();await new Promise(resolve=>setTimeout(resolve,15000*(attempt+1)));continue;}
    if(!response.ok)throw Error('力扣 '+new URL(url).pathname+' 返回 '+response.status+'；已保存进度，请稍后重试或在登录窗口完成验证');
    let data;try{data=await response.json()}catch{throw Error('力扣返回验证页面，请打开登录窗口完成验证')}
    if(data.errors?.some(e=>/访问限制|rate.limit/i.test(e.message))&&attempt<2){await new Promise(resolve=>setTimeout(resolve,15000*(attempt+1)));continue;}
    return data;
  }
}
async function collect(options={}){
  if(busy)throw Error('正在同步，请稍候');busy=true;
  try{
    const csrf=(await lcSession().cookies.get({url:host(),name:'csrftoken'}))[0]?.value;
    const profile=await requestJson(host()+'/graphql/',{method:'POST',headers:{'Content-Type':'application/json','Referer':host()+'/',...(csrf?{'x-csrftoken':csrf}:{})},body:JSON.stringify({query:'query { userStatus { isSignedIn username } }'})});
    const user=profile.data?.userStatus;if(!user?.isSignedIn||!user.username)throw Error('请先登录力扣账号');
    if(store.account&&store.account!==user.username)throw Error('当前登录账号与本地记录不一致，请退出力扣并登录原账号');
    store.account=user.username;
    const history=options?.history===true;
    store.imports ||= {};
    const importKey=store.site+':'+store.account;
    const progress=store.imports[importKey]||{offset:0,lastKey:null,complete:false};
    if(history&&progress.complete)return view();
    const known=new Set(store.records.filter(r=>r.site===store.site&&r.account===store.account).map(r=>r.id));
    let offset=history?progress.offset:0,lastKey=history?progress.lastKey:null,complete=false;
    const cache=new Map(store.records.filter(r=>r.site===store.site).map(r=>[r.title,r]));
    if(store.site==='cn'){
      store.catalogues ||= {};
      let catalogue=store.catalogues.cn;
      if(!catalogue||Date.now()-catalogue.updated>86400000){
        const questions=[];
        for(let skip=0;skip<20000;){
          const listing=await requestJson(host()+'/graphql/noj/',{method:'POST',headers:{'Content-Type':'application/json',Referer:host()+'/',...(csrf?{'x-csrftoken':csrf}:{})},body:JSON.stringify({query:'query($skip:Int!){problemsetQuestionListV2(categorySlug:"all-code-essentials",skip:$skip,limit:100){hasMore questions{titleSlug title translatedTitle questionFrontendId difficulty}}}',variables:{skip}})});
          const result=listing.data?.problemsetQuestionListV2;
          if(!result?.questions)throw Error('获取题目目录失败：'+(listing.errors?.[0]?.message||'接口数据异常'));
          questions.push(...result.questions);skip+=result.questions.length;
          if(!result.hasMore||!result.questions.length)break;
          await new Promise(resolve=>setTimeout(resolve,180));
        }
        catalogue={updated:Date.now(),questions};store.catalogues.cn=catalogue;await persist();
      }
      for(const q of catalogue.questions){const cached={slug:q.titleSlug,title:q.translatedTitle||q.title,number:q.questionFrontendId,difficulty:q.difficulty};cache.set(q.title,cached);if(q.translatedTitle)cache.set(q.translatedTitle,cached);}
    }
    for(let page=0;page<20;page++){
      const data=await requestJson(host()+'/api/submissions/?offset='+offset+'&limit=20'+(lastKey?'&lastkey='+encodeURIComponent(typeof lastKey==='string'?lastKey:JSON.stringify(lastKey)):''));
      if(!Array.isArray(data.submissions_dump))throw Error('此站点的提交接口不兼容，需适配后才能采集');
      const rows=[];
      for(const raw of data.submissions_dump){
        let row=raw;
        if(!raw.title_slug&&!raw.titleSlug&&!raw.question?.titleSlug){
          let question=cache.get(raw.title);
          if(question)question={titleSlug:question.slug,translatedTitle:question.title,questionFrontendId:question.number,difficulty:question.difficulty};
          else {
            const endpoint=store.site==='cn'?'/graphql/noj/':'/graphql/';
            const field=store.site==='cn'?'submissionDetail':'submissionDetails';
            const idType=store.site==='cn'?'ID!':'Int!';
            const detail=await requestJson(host()+endpoint,{method:'POST',headers:{'Content-Type':'application/json',Referer:host()+'/',...(csrf?{'x-csrftoken':csrf}:{})},body:JSON.stringify({query:'query($id:'+idType+'){'+field+'(submissionId:$id){question{titleSlug title '+(store.site==='cn'?'translatedTitle ':'')+'questionFrontendId difficulty}}}',variables:{id:store.site==='cn'?String(raw.id):Number(raw.id)}})});
            question=detail.data?.[field]?.question;
            if(!question?.titleSlug)throw Error('无法读取提交 '+raw.id+' 对应题目信息：'+(detail.errors?.[0]?.message||'题目不可访问')+'；已获取的前页记录仍保留');
          }
          row={...raw,question};
        }
        const normalized=normalize(row,store.site,user.username);rows.push(normalized);cache.set(raw.title,normalized);
      }
      const unchanged=rows.length&&rows.every(r=>known.has(r.id));
      store.records=merge(store.records,rows);offset+=rows.length;lastKey=data.last_key||null;
      const reachedEnd=!data.has_next||!rows.length;
      if(history||(!progress.offset&&!progress.complete))store.imports[importKey]={offset,lastKey,complete:reachedEnd};
      store.lastCollected=new Date().toISOString();store.error='';await persist();updateTray();
      if(reachedEnd||(!history&&unchanged)){complete=true;break;}
      await new Promise(resolve=>setTimeout(resolve,1200));
    }
    store.error=complete?'':'本批已保存；点击「继续导入历史」获取更早的提交';await persist();updateTray();
    if(store.token)await syncCloud();return view();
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
function syncCloud(){
  if(cloudTask)return cloudTask;
  if(!store.token||!store.account)return Promise.resolve(view());
  cloudTask=(async()=>{try{
    const token=safeStorage.decryptString(Buffer.from(store.token,'base64'));
    const remote=[];for(let offset=0;offset<=1000000;offset+=500){const response=await fetch('https://www.bdprk.com/api/cloud/leetcode/archive?site='+store.site+'&offset='+offset,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});if(!response.ok)throw Error('云端连接失败（'+response.status+'）');const data=await response.json();remote.push(...data.records.map(r=>({...r,account:store.account})));if(!data.hasMore)break;}
    // Preserve richer local metadata; cloud restores records absent on this device.
    store.records=merge(remote,store.records);await persist();await upload();store.cloudError='';await persist();updateTray();return view();
  }catch(e){store.cloudError=e.message;await persist();return view()}finally{cloudTask=null}})();return cloudTask;
}
function show(){win.show();win.focus();}
function updateTray(){if(!tray)return;const s=summary(store.records.filter(r=>r.account===store.account&&r.site===store.site),key(Date.now()/1000));tray.setToolTip('trevv · 今日 '+s.attempted+' 题 / '+s.submissions+' 次提交');}
function login(){
  if(loginWindow&&!loginWindow.isDestroyed()){loginWindow.focus();return;}
  loginWindow=new BrowserWindow({width:1100,height:820,title:'登录力扣 · trevv',autoHideMenuBar:true,webPreferences:{partition:'persist:leetcode-'+store.site,nodeIntegration:false,contextIsolation:true,sandbox:true}});
  loginWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  loginWindow.loadURL(host()+'/accounts/login/');
  loginWindow.on('closed',()=>{if(!busy)collect().catch(()=>{})});
}
if(!app.requestSingleInstanceLock())app.quit();
else {
app.on('second-instance',()=>{if(win)show()});app.on('before-quit',()=>{quitting=true});
app.whenReady().then(async()=>{
  try{store={...store,...JSON.parse(await fs.readFile(file(),'utf8'))}}catch(e){if(e.code!=='ENOENT')throw e;}
  win=new BrowserWindow({width:1180,height:820,minWidth:840,minHeight:640,title:'trevv LeetCode',autoHideMenuBar:true,backgroundColor:'#F5F3ED',webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});
  win.setTitle('LeetCode');
  win.on('page-title-updated',event=>event.preventDefault());
  const localUrl=pathToFileURL(path.join(__dirname,'index.html')).href;
  win.webContents.on('will-navigate',(event,url)=>{if(url!==localUrl)event.preventDefault()});win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  for(const [name,fn] of Object.entries({state:()=>view(),openCloud:async()=>{if(!store.token)throw Error('设备尚未配对');const response=await fetch('https://cloud.bdprk.com/cloud/leetcode',{headers:{Authorization:'Bearer '+safeStorage.decryptString(Buffer.from(store.token,'base64'))}});if(!response.ok)throw Error('云端空间暂时不可用');const cloudWindow=new BrowserWindow({width:1000,height:780,title:'小云端 · LeetCode',autoHideMenuBar:true,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:'cloud-view'}});cloudWindow.webContents.setWindowOpenHandler(()=>({action:'deny'}));cloudWindow.webContents.on('will-navigate',(e,url)=>{e.preventDefault();if(/^https:\/\/leetcode\.(cn|com)\/problems\/[A-Za-z0-9-]+\/$/.test(url))require('electron').shell.openExternal(url)});await cloudWindow.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(await response.text()));},login:()=>{login();return view()},collect,upload,saveSettings:async(options)=>{
    if(busy||cloudTask)throw Error('请等待当前同步完成');if(!options||!['cn','com'].includes(options.site))throw Error('站点无效');
    if(store.site!==options.site){if(loginWindow&&!loginWindow.isDestroyed())loginWindow.close();store.site=options.site;store.account='';store.lastCollected=null;store.lastUploaded=null;}
    store.auto=!!options.auto;
    if(typeof options.token==='string'&&options.token.trim()){if(!safeStorage.isEncryptionAvailable())throw Error('系统加密不可用，无法保存密钥');store.token=safeStorage.encryptString(options.token.trim()).toString('base64');}
    if(options.clearToken)store.token='';await persist();updateTray();if(store.token)setTimeout(()=>syncCloud(),0);return view();
  },openProblem:async(slug)=>{if(typeof slug!=='string'||!/^[A-Za-z0-9-]{1,180}$/.test(slug))throw Error('题目地址无效');await require('electron').shell.openExternal(host()+'/problems/'+slug+'/');}})){
    ipcMain.handle('tracker:'+name,async(event,...args)=>{if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw Error('来源无效');if(name==='upload'){if(busy)throw Error('正在同步，请稍候');busy=true;try{return await fn(...args)}finally{busy=false}}return fn(...args)});
  }
  const pixels=Buffer.alloc(16*16*4);for(let y=0;y<16;y++)for(let x=0;x<16;x++){const i=(y*16+x)*4;pixels[i]=101;pixels[i+1]=124;pixels[i+2]=179;pixels[i+3]=(x>2&&x<13&&y>2&&y<13)?255:0;}
  tray=new Tray(nativeImage.createFromBitmap(pixels,{width:16,height:16}));tray.setContextMenu(Menu.buildFromTemplate([{label:'打开刷题面板',click:show},{label:'获取提交记录',click:()=>collect().catch(()=>{})},{type:'separator'},{label:'退出',click:()=>app.quit()}]));tray.on('double-click',show);updateTray();
  win.on('close',event=>{if(!quitting){event.preventDefault();win.hide()}});await win.loadFile('index.html');
  store.auto=true;
  setTimeout(()=>syncCloud(),1000).unref();
  setTimeout(()=>{if(store.account&&!busy)collect().catch(()=>{})},8000).unref();
  setInterval(()=>{if(!busy)syncCloud()},60000).unref();
  setInterval(()=>{if(store.auto&&store.account&&!busy)collect().catch(()=>{})},5*60*1000).unref();
}).catch(error=>{require('electron').dialog.showErrorBox('启动失败',error.message);app.quit()});
}
