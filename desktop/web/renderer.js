const $=id=>document.getElementById(id),day=t=>new Date(t*1000+28800000).toISOString().slice(0,10);
let state,pageNumber=1,reviewPageNumber=1,running=false,tableSignature='',reviewTableSignature='',heatSignature='',activeTab='dashboard';
$('date').value=day(Date.now()/1000);

function notice(text=''){ $('notice').textContent=text;$('notice').hidden=!text; }
function reviewNotice(text=''){ $('review-notice').textContent=text;$('review-notice').hidden=!text; }

function switchTab(tab){
  activeTab=tab;
  const isDash=tab==='dashboard';
  $('dashboard-view').hidden=!isDash;
  $('review-view').hidden=isDash;
  $('dashboard').classList.toggle('active',isDash);
  $('review-nav').classList.toggle('active',!isDash);
  if(!isDash&&state)renderReview(state);
}

function render(s){
  state=s;
  const today=s.records.filter(r=>day(r.timestamp)===day(Date.now()/1000)),ready=!!s.lastCollected||s.records.length>0;
  for(const [id,value]of Object.entries({accepted:today.filter(r=>r.status==='Accepted').length,submissions:today.length,historical:new Set(s.records.filter(r=>r.status==='Accepted').map(r=>r.slug)).size})){
    Motion.number($(id),ready?value:'—');
  }
  $('account').textContent=s.account?'已登录':'未登录';
  if(!$('settings').open){
    $('site').value=s.site;
    $('token-state').textContent=s.hasToken?'云端已连接':'云端未连接';
    if(s.reviewSettings){
      $('review-notify').checked=s.reviewSettings.notify!==false;
      if(s.reviewSettings.dailyLimit)$('review-limit').value=String(s.reviewSettings.dailyLimit);
    }
  }
  $('website-state').textContent=s.cloudBusy?'同步中':s.cloudError?'待重试':s.lastUploaded?'云端已同步':s.hasToken?'云端连接中':'云端未连接';
  $('website-state').dataset.status=s.cloudError?'error':s.cloudBusy?'syncing':s.lastUploaded?'ready':'idle';
  $('website-state').title=s.cloudError||'';
  $('sync-state').textContent=s.busy?'正在获取记录':s.lastCollected?new Date(s.lastCollected).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+' 更新':'';
  const progress=s.imports?.[s.site+':'+s.account];
  $('import-history').hidden=!!progress?.complete||!s.account;
  $('import-history').disabled=running||s.busy;

  // 概览页与侧边栏的复习提示入口
  const rStats=s.reviewStats;
  if(rStats){
    const pending=rStats.todayPendingCount||0;
    $('review-nav-badge').textContent=pending>99?'99+':pending;
    $('review-nav-badge').hidden=pending===0;
    if(pending>0){
      $('review-banner').hidden=false;
      $('review-banner-title').textContent=`今日艾宾浩斯复习任务：${rStats.todayTaskTotal-pending} / ${rStats.todayTaskTotal} 题`;
      $('review-banner-desc').textContent=`科学控制单日负荷（配额 ${rStats.dailyLimit} 题），今日还剩 ${pending} 题待巩固，趁热打铁不遗忘`;
    }else{
      $('review-banner').hidden=false;
      $('review-banner-title').textContent='🎉 今日艾宾浩斯复习目标已全部达成！';
      $('review-banner-desc').textContent=`今日已巩固 ${rStats.reviewedTodayCount||0} 题，长期稳固 ${rStats.masteredCount||0} 题`;
    }
  }

  // 概览历史记录表格
  const selected=$('date').value,mode=$('view-mode').value;
  let displayed=mode==='today'?s.records.filter(r=>day(r.timestamp)===selected):[...s.records];
  if(mode==='problems'){
    const grouped=new Map();
    for(const r of displayed){
      const prior=grouped.get(r.slug);
      if(!prior)grouped.set(r.slug,{...r,attempts:1,everAccepted:r.status==='Accepted'});
      else{prior.attempts++;prior.everAccepted ||= r.status==='Accepted';}
    }
    displayed=[...grouped.values()];
  }
  const query=$('search').value.trim().toLowerCase();
  displayed=displayed.filter(r=>[r.title,r.slug,r.number].some(v=>String(v||'').toLowerCase().includes(query)));
  const size=Number($('page-size').value),pages=Math.max(1,Math.ceil(displayed.length/size));
  pageNumber=Math.min(pageNumber,pages);
  const sliced=displayed.slice((pageNumber-1)*size,pageNumber*size),signature=JSON.stringify([sliced,mode]);
  if(signature!==tableSignature){
    tableSignature=signature;
    $('rows').replaceChildren();
    for(const r of sliced){
      const tr=document.createElement('tr'),td=document.createElement('td'),button=document.createElement('button');
      button.className='problem';button.textContent=(r.number?r.number+'. ':'')+r.title;
      button.onclick=()=>run(()=>window.tracker.openProblem(r.slug));
      td.append(button);tr.append(td);
      for(const value of [mode==='problems'?(r.everAccepted?'Accepted':'待重做'):r.status,r.lang,new Date(r.timestamp*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})]){
        const cell=document.createElement('td');cell.textContent=value;
        if(value==='Accepted')cell.className='accepted-status';
        tr.append(cell);
      }
      $('rows').append(tr);
    }
    if(!sliced.length){
      const tr=document.createElement('tr'),td=document.createElement('td');
      td.colSpan=4;td.className='empty';td.textContent=s.account?'暂无记录':'登录后自动获取记录';
      tr.append(td);$('rows').append(tr);
    }
    Motion.swap($('rows'),Motion.direction);
  }
  $('total').textContent=displayed.length+' '+(mode==='problems'?'题':'条');
  $('page-label').textContent=pageNumber+' / '+pages;
  $('prev-page').disabled=pageNumber===1;
  $('next-page').disabled=pageNumber===pages;

  const heatKey=JSON.stringify([selected,s.records.map(r=>[r.id,r.status])]);
  if(heatKey!==heatSignature){heatSignature=heatKey;renderHeat(s.records,selected);}
  if(s.error)notice(s.error);

  renderReview(s);
}

function renderReview(s){
  const rStats=s.reviewStats;
  if(!rStats)return;
  const ready=!!s.lastCollected||s.records.length>0;
  $('rev-stat-due').textContent=ready?`${rStats.todayTaskTotal-rStats.todayPendingCount} / ${rStats.todayTaskTotal}`:'—';
  Motion.number($('rev-stat-done'),ready?rStats.reviewedTodayCount:'—');
  Motion.number($('rev-stat-overdue'),ready?rStats.naturalDueCount:'—');
  Motion.number($('rev-stat-mastered'),ready?rStats.masteredCount:'—');

  // 未来 7 天负载预测
  if(rStats.forecast){
    $('forecast-bars').replaceChildren();
    let maxCount=Math.max(1,...rStats.forecast.map(f=>f.count));
    let total7Days=rStats.forecast.reduce((sum,f)=>sum+f.count,0);
    $('forecast-total').textContent=`7 天共 ${total7Days} 题复习安排`;
    for(const f of rStats.forecast){
      const item=document.createElement('div');
      item.className='forecast-bar-item'+(f.dayLabel==='今天'?' is-today':'');
      const daySpan=document.createElement('span');daySpan.className='f-day';daySpan.textContent=f.dayLabel;
      const countSpan=document.createElement('span');countSpan.className='f-count';countSpan.textContent=f.count;
      const bar=document.createElement('div');bar.className='f-bar';
      const fill=document.createElement('div');fill.className='f-bar-fill';
      fill.style.width=Math.min(100,Math.round((f.count/maxCount)*100))+'%';
      bar.append(fill);
      item.append(daySpan,countSpan,bar);
      $('forecast-bars').append(item);
    }
  }

  // 待复习列表筛选与分页
  const schedule=s.reviewSchedule||[];
  const filter=$('review-filter').value;
  const search=$('review-search').value.trim().toLowerCase();
  let displayed=[...schedule];

  if(filter==='today_tasks'){
    displayed=displayed.filter(i=>i.isTodayTask);
    displayed.sort((a,b)=>{
      if(a.reviewedToday!==b.reviewedToday)return a.reviewedToday?1:-1;
      return b.priority-a.priority||a.number-b.number;
    });
  }else if(filter==='due'){
    displayed=displayed.filter(i=>(i.isDue||i.isEbbinghausNode)&&!i.mastered);
    displayed.sort((a,b)=>b.priority-a.priority||a.number-b.number);
  }else if(filter==='fails'){
    displayed=displayed.filter(i=>i.fails>0);
    displayed.sort((a,b)=>b.fails-a.fails||b.priority-a.priority);
  }else if(filter==='done'){
    displayed=displayed.filter(i=>i.reviewedToday);
    displayed.sort((a,b)=>(b.lastReviewedDate||'').localeCompare(a.lastReviewedDate||''));
  }else if(filter==='mastered'){
    displayed=displayed.filter(i=>i.mastered);
    displayed.sort((a,b)=>(a.number||'').localeCompare(b.number||''));
  }else{
    displayed.sort((a,b)=>(a.nextReviewDate||'').localeCompare(b.nextReviewDate||'')||b.priority-a.priority);
  }

  if(search){
    displayed=displayed.filter(i=>[i.title,i.slug,i.number].some(v=>String(v||'').toLowerCase().includes(search)));
  }

  const size=Number($('review-page-size').value);
  const pages=Math.max(1,Math.ceil(displayed.length/size));
  reviewPageNumber=Math.min(reviewPageNumber,pages);
  const sliced=displayed.slice((reviewPageNumber-1)*size,reviewPageNumber*size);
  const signature=JSON.stringify([sliced.map(i=>[i.slug,i.stage,i.isDue,i.isOverdue,i.reviewedToday,i.mastered]),filter]);

  if(signature!==reviewTableSignature){
    reviewTableSignature=signature;
    $('review-rows').replaceChildren();
    for(const item of sliced){
      const tr=document.createElement('tr');

      // 题目
      const tdProb=document.createElement('td');
      const probBtn=document.createElement('button');
      probBtn.className='problem';
      probBtn.textContent=(item.number?item.number+'. ':'')+item.title;
      probBtn.onclick=()=>run(()=>window.tracker.openProblem(item.slug));
      tdProb.append(probBtn);

      // 难度
      const tdDiff=document.createElement('td');
      const diffBadge=document.createElement('span');
      const diffClass=item.difficulty==='EASY'?'diff-easy':item.difficulty==='HARD'?'diff-hard':'diff-medium';
      diffBadge.className='diff-badge '+diffClass;
      diffBadge.textContent=item.difficulty||'—';
      tdDiff.append(diffBadge);

      // 复习状态与进度
      const tdStatus=document.createElement('td');
      const statusPill=document.createElement('span');
      if(!item.isOldQuestion){
        statusPill.className='status-pill';
        statusPill.textContent='今日首次通过 · 明天开始复习';
      }else if(item.mastered){
        statusPill.className='status-pill status-pill--mastered';
        statusPill.textContent='长期稳固 ⭐';
      }else if(item.reviewedToday){
        statusPill.className='status-pill status-pill--done';
        statusPill.textContent='今日已复习 ✔';
      }else if(item.isOverdue){
        statusPill.className='status-pill status-pill--overdue';
        statusPill.textContent=`逾期 ${item.overdueDays} 天 · 第 ${item.stage} 阶段`;
      }else if(item.isDue){
        statusPill.className='status-pill status-pill--due';
        statusPill.textContent=`今日到期 · 第 ${item.stage} 阶段`;
      }else{
        statusPill.className='status-pill status-pill--mastered';
        statusPill.textContent=`${item.nextReviewDate} 复习`;
      }
      tdStatus.append(statusPill);
      if(item.fails>0){
        const failTag=document.createElement('small');
        failTag.className='muted';failTag.style.marginLeft='6px';
        failTag.textContent=`(曾错${item.fails}次)`;
        tdStatus.append(failTag);
      }

      // 复习操作按钮
      const tdActions=document.createElement('td');
      const actionsDiv=document.createElement('div');
      actionsDiv.className='rev-actions';

      const passBtn=document.createElement('button');
      passBtn.className='rev-btn rev-btn--pass';
      passBtn.textContent='✔ 掌握';
      passBtn.title='记牢了，推进到下一复习周期';
      passBtn.onclick=()=>run(()=>window.tracker.reviewAction(item.slug,'pass'));

      const failBtn=document.createElement('button');
      failBtn.className='rev-btn rev-btn--fail';
      failBtn.textContent='↺ 生疏';
      failBtn.title='模糊或做错，重置回第1阶段明天巩固';
      passBtn.disabled=failBtn.disabled=!item.isOldQuestion;
      failBtn.onclick=()=>run(()=>window.tracker.reviewAction(item.slug,'fail'));

      const openBtn=document.createElement('button');
      openBtn.className='rev-btn rev-btn--open';
      openBtn.textContent='↗ 去做题';
      openBtn.title='在浏览器中打开 LeetCode 原题练习';
      openBtn.onclick=()=>run(()=>window.tracker.openProblem(item.slug));

      actionsDiv.append(passBtn,failBtn,openBtn);
      tdActions.append(actionsDiv);

      tr.append(tdProb,tdDiff,tdStatus,tdActions);
      $('review-rows').append(tr);
    }

    if(!sliced.length){
      const tr=document.createElement('tr'),td=document.createElement('td');
      td.colSpan=4;td.className='empty';
      td.textContent=s.account?'当前筛选下没有需要复习的题目 🎉':'登录后自动生成复习排期';
      tr.append(td);$('review-rows').append(tr);
    }
  }

  $('review-total').textContent=displayed.length+' 题';
  $('review-page-label').textContent=reviewPageNumber+' / '+pages;
  $('review-prev-page').disabled=reviewPageNumber===1;
  $('review-next-page').disabled=reviewPageNumber===pages;
}

function renderHeat(records,date){
  const counts=new Map();
  for(const r of records)if(r.status==='Accepted')counts.set(day(r.timestamp),(counts.get(day(r.timestamp))||0)+1);
  const end=Date.parse(date+'T12:00:00Z'),start=end-364*86400000,pad=(new Date(start).getUTCDay()+6)%7;
  const positionTip=(x,y)=>{
    const tip=$('heat-tooltip'),rect=tip.getBoundingClientRect();
    let px=x+14,py=y-rect.height-12;
    if(py<6)py=y+16;
    if(px+rect.width>innerWidth-8)px=innerWidth-rect.width-8;
    tip.style.left=px+'px';tip.style.top=py+'px';
  };
  $('heatmap').replaceChildren();$('month-labels').replaceChildren();let month=-1;
  for(let i=0;i<pad+365;i++){
    const c=document.createElement('button');c.type='button';c.className='cell';
    if(i<pad){c.disabled=true;c.classList.add('placeholder');$('heatmap').append(c);continue;}
    const d=new Date(start+(i-pad)*86400000),dateKey=d.toISOString().slice(0,10),n=counts.get(dateKey)||0;
    c.classList.add('level'+Math.min(4,n===0?0:Math.ceil(n/2)));c.dataset.date=dateKey;c.dataset.accepted=n;
    c.setAttribute('aria-label',dateKey+'，'+n+' 次 Accepted');
    const tip=e=>{
      $('heat-tooltip').textContent=dateKey+' · '+n+' 次 Accepted';
      $('heat-tooltip').classList.add('visible');
      if(e&&e.clientX!=null)positionTip(e.clientX,e.clientY);
      else{const b=c.getBoundingClientRect();positionTip(b.left+b.width/2,b.top)}
    };
    c.onpointerenter=tip;c.onfocus=()=>tip(null);c.onpointermove=e=>positionTip(e.clientX,e.clientY);
    c.onpointerleave=c.onblur=()=>{$('heat-tooltip').classList.remove('visible')};
    c.onclick=()=>{$('date').value=dateKey;$('view-mode').value='today';pageNumber=1;render(state)};
    $('heatmap').append(c);
    if(d.getUTCMonth()!==month){
      const label=document.createElement('span');label.textContent=d.getUTCMonth()+1+'月';
      label.style.gridColumn=String(Math.floor(i/7)+1);$('month-labels').append(label);month=d.getUTCMonth();
    }
  }
  $('activity-year').textContent=date.slice(0,4);
}

async function run(fn){
  if(running)return;running=true;$('collect').disabled=true;
  try{
    const result=await fn();
    if(result?.records)render(result);
    notice(result?.error||'');
  }catch(e){
    notice(e.message.replace(/^Error invoking remote method '[^']+': Error: /,''));
    try{render(await window.tracker.state())}catch{}
  }finally{
    running=false;$('collect').disabled=false;
  }
}

function settings(){$('token').value='';Motion.open($('settings'))}
$('website-state').onclick=()=>run(()=>window.tracker.openCloud());
$('website-state').tabIndex=0;$('website-state').setAttribute('role','button');
$('website-state').onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();$('website-state').click()}};
$('collect').onclick=$('refresh-review').onclick=()=>run(()=>window.tracker.collect());
$('login').onclick=()=>run(()=>window.tracker.login($('site').value));
$('account-menu').onclick=$('settings-button').onclick=settings;
$('cancel').onclick=()=>Motion.close($('settings'));
$('settings').addEventListener('cancel',e=>{e.preventDefault();Motion.close($('settings'))});

// 概览页面事件
$('date').onchange=()=>{if($('date').value&&state){pageNumber=1;render(state)}};
$('search').oninput=$('view-mode').onchange=$('page-size').onchange=()=>{pageNumber=1;if(state)render(state)};
$('prev-page').onclick=()=>{Motion.direction=-1;pageNumber--;render(state)};
$('next-page').onclick=()=>{Motion.direction=1;pageNumber++;render(state)};
$('import-history').onclick=()=>run(async()=>{
  let result;
  do{result=await window.tracker.collect({history:true});render(result);}
  while(!result.imports?.[result.site+':'+result.account]?.complete);
  return result;
});

// 标签页切换事件
$('dashboard').onclick=()=>switchTab('dashboard');
$('review-nav').onclick=$('banner-review-button').onclick=()=>switchTab('review');

// 复习模块筛选与分页事件
$('review-filter').onchange=$('review-search').oninput=$('review-page-size').onchange=()=>{reviewPageNumber=1;if(state)renderReview(state);};
$('review-prev-page').onclick=()=>{reviewPageNumber--;if(state)renderReview(state);};
$('review-next-page').onclick=()=>{reviewPageNumber++;if(state)renderReview(state);};

// 批量归档 30 天前旧题
$('batch-archive-btn').onclick=()=>run(async()=>{
  if(!confirm('确定将超过 30 天未复习的历史题目一键归档为长期稳固吗？'))return;
  return await window.tracker.batchReviewAction('masterOlderThan',{days:30});
});

// 设置保存
$('settings-form').onsubmit=e=>{
  e.preventDefault();
  run(async()=>{
    await window.tracker.saveReviewSettings({
      notify:$('review-notify').checked,
      dailyLimit:Number($('review-limit').value)||5
    });
    const result=await window.tracker.saveSettings({site:$('site').value,auto:true,token:$('token').value});
    $('token').value='';await Motion.close($('settings'));return result;
  });
};

// 监听从托盘或通知切换标签
if(window.tracker?.onSwitchTab){
  window.tracker.onSwitchTab(tab=>switchTab(tab));
}

run(()=>window.tracker.state());
/* 3 秒轮询：隐藏时不跑，状态没变不重绘。
   原来每次轮询都无条件 render()，即使什么都没变也会重算统计并重跑数字动画，
   最小化到托盘时仍在跑。 */
let lastStateKey='';
function stateKey(s){
  return [s.records?s.records.length:0,s.lastCollected,s.busy,s.cloudBusy,s.account,s.site,s.hasToken,s.error,s.cloudError].join('|');
}
setInterval(()=>{
  if(document.hidden)return;
  window.tracker.state().then(s=>{
    const key=stateKey(s);
    if(key===lastStateKey)return;
    lastStateKey=key;
    render(s);
  }).catch(()=>{});
},3000);
