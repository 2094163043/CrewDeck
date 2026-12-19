'use strict';
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const staticDir=path.join(__dirname,'../static'),read=name=>fs.readFileSync(path.join(staticDir,name),'utf8');
const chromium=process.env.CHROMIUM_BIN||['/tmp/chromium','/usr/bin/chromium','/usr/bin/chromium-browser'].find(fs.existsSync)||'chromium';

// —— 浏览器内单元场景：假时钟、定时器记录、增量渲染原地刷新契约 ——
async function unitScenario(){
  const check=(ok,label)=>{if(!ok)throw Error(label);};
  const row=id=>document.querySelector(`[data-tid="${id}"]`),timeOf=id=>row(id)?.querySelector('.thread-time');
  let nowMs=new Date(2026,11,7,12,0,0).getTime();               // 固定本地时间 2026-12-07 12:00:00
  const nowSec=Math.floor(nowMs/1000);
  Date.now=()=>nowMs;
  const nativeSetTimeout=setTimeout,nativeClearTimeout=clearTimeout; // 保留原定时器，避免阻塞上报
  const activeTimers=new Map();let clearedCount=0;
  window.setTimeout=function(fn,delay,...args){
    const id=nativeSetTimeout(()=>{activeTimers.delete(id);fn(...args);},delay);
    activeTimers.set(id,{fn,delay});return id;
  };
  window.clearTimeout=function(id){if(activeTimers.delete(id))clearedCount++;return nativeClearTimeout(id);};
  const nearTimer=()=>[...activeTimers.entries()].find(([,timer])=>timer.delay<=62000);
  // 置空后台请求，避免真实网络与首屏刷新
  apiFetch=()=>Promise.resolve({});refreshInbox=()=>{};paintInbox=()=>{};refreshOverview=()=>{};
  syncPcStatusUI=()=>{};syncControlsUI=()=>{};notifyInbox=()=>{};renderStream=()=>{};
  state.workspaces=[{path:'/work',name:'work'}];state.uiPrefs={};state.sideScope='cloud';
  state.threads=[
    {id:'a',title:'已完成会话',workspace_dir:'/work',last_done_at:nowSec-30,updated_at:nowSec-30,last_status:'done',running:false},
    {id:'b',title:'运行中会话',workspace_dir:'/work',updated_at:nowSec-40,last_started_at:nowSec-40,running:true}
  ];
  startLiveTicker();renderThreads();
  // 初始：两条都在一分钟内，均应显示「刚刚」，并带数据时间戳
  check(timeOf('a')?.textContent==='刚刚'&&timeOf('b')?.textContent==='刚刚','初始两条会话应显示刚刚');
  check(timeOf('a')?.dataset.shortTs&&timeOf('b')?.dataset.shortTs,'时间节点应带 data-short-ts');
  check(row('a')?.querySelector('.thread-done-hover')?.dataset.doneTs,'完成会话应带 data-done-ts');
  row('a').__keep='a';row('b').__keep='b';
  // 35 秒后 a、b 超过一分钟，头部插入 5 秒前的 c，仅按变更集增量渲染
  nowMs+=35000;
  state.threads.unshift({id:'c',title:'新会话',workspace_dir:'/work',updated_at:Math.floor(nowMs/1000)-5,running:false});
  renderThreads(new Set(['c']));
  check(row('a').__keep==='a'&&row('b').__keep==='b','未变化行应复用原节点而非重建');
  check(timeOf('a').textContent===fmtFullTime(nowSec-30).slice(11,16)&&timeOf('b').textContent===fmtFullTime(nowSec-40).slice(11,16),'已有行应原地刷新为 HH:MM');
  check(timeOf('c').textContent==='刚刚','新会话应显示刚刚');
  const scheduled=nearTimer();
  check(scheduled&&scheduled[1].delay<=62000,'应预约 62 秒内的侧栏刷新定时器');
  // 56 秒后 c 也满 61 秒，触发刚才预约的回调
  nowMs+=56000;
  const fired=nearTimer();
  check(fired,'缺少待触发的侧栏刷新定时器');
  activeTimers.delete(fired[0]);nativeClearTimeout(fired[0]);fired[1].fn();
  check(/^\d\d:\d\d$/.test(timeOf('c').textContent),'c 满 61 秒后应自动更新为 HH:MM');
  check(![...document.querySelectorAll('#threadList .thread-time')].some(el=>el.textContent==='刚刚'),'列表中不应再出现刚刚');
  const lowFreq=[...activeTimers.values()];
  check(lowFreq.length===1&&lowFreq[0].delay>60000,'全部更新后应改为次日零点低频调度');
  // 页面隐藏：清掉侧栏定时器且不留残余
  let vis='visible';
  Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>vis});
  const beforeCleared=clearedCount;
  vis='hidden';document.dispatchEvent(new Event('visibilitychange'));
  check(clearedCount>beforeCleared&&activeTimers.size===0,'隐藏页面应清除侧栏定时器且无残留');
  // 次日可见：全部变为「昨天 HH:MM」，完成时间悬停带日期
  nowMs+=25*3600*1000;vis='visible';document.dispatchEvent(new Event('visibilitychange'));
  check(['a','b','c'].every(id=>timeOf(id).textContent.startsWith('昨天 ')),'次日所有行应显示昨天时间');
  check(/^\d\d-\d\d \d\d:\d\d$/.test(row('a').querySelector('.thread-done-hover').textContent),'完成时间悬停应含日期');
  // 本机会话：同样支持刚刚与原地刷新
  state.sideScope='pc';
  state.pcSessions=[{id:'pc1',title:'本机会话',engine:'codex',workspace_dir:'/work',source_updated_at:Math.floor(nowMs/1000)-50}];
  renderThreads();
  const pcTime=document.querySelector('[data-pcsid="pc1"] .thread-time');
  check(pcTime?.dataset.shortTs&&pcTime.textContent==='刚刚','本机会话应显示刚刚');
  nowMs+=20000;refreshSidebarTimes();
  check(/^\d\d:\d\d$/.test(pcTime.textContent),'本机会话应原地刷新为 HH:MM');
}

// —— 浏览器内真机场景：真实时钟，按当前视口跑完整交互 ——
async function liveScenario(){
  const check=(ok,label)=>{if(!ok)throw Error(label);};
  const $=selector=>document.querySelector(selector);
  apiFetch=()=>Promise.resolve({});refreshInbox=()=>{};paintInbox=()=>{};refreshOverview=()=>{};
  syncPcStatusUI=()=>{};syncControlsUI=()=>{};notifyInbox=()=>{};renderStream=()=>{};
  bindEvents();startLiveTicker();
  const nowSec=Math.floor(Date.now()/1000);
  state.workspaces=[{path:'/work',name:'work'}];state.uiPrefs={};state.pcSessions=[];state.sideScope='cloud';
  state.threads=[
    {id:'t1',title:'临近一分钟',workspace_dir:'/work',updated_at:Date.now()/1000-57.5,running:false},
    {id:'t2',title:'较早会话',workspace_dir:'/work',updated_at:nowSec-1200,running:false}
  ];
  renderThreads();
  const opened=()=>$('#sidebar').classList.contains('is-mobile-open')||(window.innerWidth>860&&!$('#appShell').classList.contains('sidebar-collapsed'));
  if(window.innerWidth<=1024&&!opened())toggleMobileSidebar(true);
  const row=$('[data-tid="t1"]'),time=row.querySelector('.thread-time');
  check(time.textContent==='刚刚','t1 初始应显示刚刚');
  row.__keep=1;
  // 轮询等待真实定时器把「刚刚」改成 HH:MM（约 2 秒）
  const deadline=Date.now()+5500;
  while(Date.now()<deadline&&time.textContent==='刚刚')await new Promise(resolve=>setTimeout(resolve,200));
  const kept=$('[data-tid="t1"]');
  check(kept&&kept.__keep===1,'t1 行节点不应重建');
  check(/^\d\d:\d\d$/.test(kept.querySelector('.thread-time').textContent),'t1 应自动刷新为 HH:MM');
  // 分组筛选浮层：点开一次再点关一次
  $('#sideGroupModeBtn').click();
  check(!$('#sideFilterPopover').hidden,'筛选浮层应打开');
  check($('#sideFilterPopover').getBoundingClientRect().right<=window.innerWidth+1,'筛选浮层不应超出视口右边界');
  $('#sideGroupModeBtn').click();
  check($('#sideFilterPopover').hidden,'筛选浮层应关闭');
  // 窄屏关闭抽屉后检查输入框字号与页面横向溢出
  if(window.innerWidth<=860)toggleMobileSidebar(false);
  if(window.innerWidth<=640)check(parseFloat(getComputedStyle($('#promptInput')).fontSize)>=16,'手机输入框字号应不小于 16px');
  check(document.documentElement.scrollWidth<=window.innerWidth+1,'页面不应横向溢出');
  check(window.__errors.length===0,'不应有脚本或控制台错误：'+window.__errors.slice(0,3).join(' | '));
}

const scriptOf=fn=>read('app.js').replace('  init();',`(${fn.toString()})().then(()=>report('通过'),error=>report(String(error&&error.stack||error)));`);
const scripts={unit:scriptOf(unitScenario),live:scriptOf(liveScenario)};
// 在 <head> 注入错误收集器与上报函数，先于 app.js 生效
const collector=`<script>window.__errors=[];addEventListener('error',event=>__errors.push(String(event.message||event.error)));addEventListener('unhandledrejection',event=>__errors.push(String(event.reason&&event.reason.stack||event.reason)));const nativeConsoleError=console.error.bind(console);console.error=(...args)=>{__errors.push(args.map(String).join(' '));nativeConsoleError(...args);};function report(result){fetch('/result',{method:'POST',body:String(result)});}</script>`;
const page=read('index.html').replace('<head>','<head>'+collector);
const mime=file=>({'.css':'text/css','.js':'application/javascript','.html':'text/html','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'}[path.extname(file)]||'application/octet-stream');

let resultHandler=null,currentMode='unit';
const server=http.createServer((req,res)=>{
  const pathname=req.url.split('?')[0];
  if(pathname==='/result'){
    let body='';req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{res.end('ok');resultHandler?.(body);});return;
  }
  if(pathname==='/'){res.setHeader('content-type','text/html; charset=utf-8');res.end(page);return;}
  if(pathname.startsWith('/static/app.css')){res.setHeader('content-type','text/css; charset=utf-8');res.end(read('app.css'));return;}
  if(pathname.startsWith('/static/app.js')){
    res.setHeader('content-type','application/javascript; charset=utf-8');
    res.end(currentMode==='live'?scripts.live:scripts.unit);return;
  }
  if(pathname.startsWith('/static/')){
    const file=path.normalize(path.join(staticDir,decodeURIComponent(pathname.slice(8))));
    if(file.startsWith(staticDir)&&fs.existsSync(file)&&fs.statSync(file).isFile()){
      res.setHeader('content-type',mime(file));res.end(fs.readFileSync(file));return;
    }
  }
  res.statusCode=200;res.end(''); // 其余静态资源统一空响应，避免控制台 404
});

function runCase(name,mode,width,height){
  return new Promise(resolve=>{
    const profile=fs.mkdtempSync(path.join(os.tmpdir(),'sidebar-time-'));
    let browser,settled=false,timer;
    const finish=result=>{
      if(settled)return;settled=true;resultHandler=null;clearTimeout(timer);
      const cleanup=()=>{try{fs.rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});}catch{}};
      if(browser&&browser.exitCode===null){browser.once('exit',cleanup);browser.kill('SIGKILL');}else cleanup();
      const ok=result==='通过';
      console.log(`${ok?'通过':'失败'}  ${name}  ${width}×${height}${ok?'':'  → '+result}`);
      resolve(ok);
    };
    resultHandler=finish;currentMode=mode;
    const args=['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
      `--window-size=${width},${height}`,`--user-data-dir=${profile}`,`http://127.0.0.1:${server.address().port}/?mode=${mode}&w=${width}&h=${height}`];
    browser=spawn(chromium,args,{stdio:'ignore'});
    browser.on('error',error=>finish('浏览器启动失败：'+error.message));
    browser.on('exit',code=>{if(!settled)finish('浏览器提前退出：'+code);});
    timer=setTimeout(()=>finish('单场景超时（20 秒）'),20000);
  });
}

server.listen(0,'127.0.0.1',async()=>{
  const cases=[
    ['单元：假时钟与增量原地刷新','unit',1440,900],
    ['真机：桌面 1440×900','live',1440,900],
    ['真机：横屏 1024×768','live',1024,768],
    ['真机：平板 768×1024','live',768,1024],
    ['真机：手机 390×844','live',390,844]
  ];
  let passed=true;
  for(const [name,mode,width,height] of cases)passed=await runCase(name,mode,width,height)&&passed;
  server.close();server.closeAllConnections();
  console.log(passed?'全部 5 个场景通过':'存在失败场景');
  process.exitCode=passed?0:1;
});
