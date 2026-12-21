'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: pause} = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const shotDir = process.env.SHOT_DIR || path.join(root, 'backups/new-send-instant-20261209/shots');
const types = {'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.webmanifest':'application/manifest+json'};
const views = [
  {label:'desktop-light',width:1440,height:900,theme:'light',touch:false},
  {label:'desktop-dark',width:1440,height:900,theme:'dark',touch:false},
  {label:'ipad-landscape',width:1024,height:768,theme:'light',touch:true},
  {label:'ipad-portrait',width:820,height:1180,theme:'light',touch:true},
  {label:'mobile-narrow',width:390,height:844,theme:'light',touch:true},
];
function thread(id, running=false) { return {id,title:id==='t_lag'?'历史验收会话':'新发送验收',workspace_dir:'/data/apps/tail-ai-hub/workspaces/default',pinned:0,running,compacting:false,queued_count:0,unread_done:0,last_status:running?'running':'done',last_started_at:1796810000,last_done_at:running?null:1796809000,created_at:1796808000,updated_at:1796810000,active_turn_id:running?4:null,preferred_engine:'agy',preferred_model:'gemini-4-carbon-high',preferred_effort:'medium',preferred_exit:'auto',permission_mode:'plan'}; }
function fixture() {
  const hits = {};
  let threads = [thread('t_lag')];
  const hit = k => hits[k]=(hits[k]||0)+1;
  const bootstrap = {threads,workspaces:[{path:'/data/apps/tail-ai-hub/workspaces/default',name:'default'}],engines:[{id:'agy',name:'AGY',logged_in:true,models:['gemini-4-carbon-high'],default_model:'gemini-4-carbon-high'}],exits:[],context_windows:{},engine_accounts:{},gateway_bindings:{},thread_history_enabled:false,slash_capabilities:{},pc_status:{hosts:[],sessions:[],session_count:0,sessions_deferred:false},ui_prefs:{},custom_providers:[],native_orchestrator:{},model_pricing:{}};
  const server = http.createServer(async (req,res) => {
    const u = new URL(req.url,'http://127.0.0.1');
    const p = u.pathname;
    const json = (v,status=200) => res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(v));
    hit(req.method+' '+p);
    if (p==='/favicon.ico') return res.writeHead(204).end();
    if (p==='/api/bootstrap') return json(bootstrap);
    if (p==='/api/threads' && req.method==='GET') return json({threads});
    if (p==='/api/threads/new/send' && req.method==='POST') {
      let raw=''; for await (const c of req) raw+=c;
      const body=JSON.parse(raw||'{}');
      assert.match(body.client_thread_id,/^[0-9a-f]{12}$/);
      await pause(1000);
      const row=thread(body.client_thread_id,true);
      threads=[row,...threads.filter(t=>t.id!==row.id)]; bootstrap.threads=threads;
      return json({thread:row,user_message:{id:11,thread_id:row.id,role:'user',content:body.text,status:'done'},assistant_message:{id:12,thread_id:row.id,role:'assistant',engine:body.engine,model:body.model,status:'streaming',content:'',thinking:''},effective_exit:'auto'});
    }
    let m;
    if ((m=p.match(/^\/api\/threads\/([^/]+)\/stop$/)) && req.method==='POST') { const t=threads.find(x=>x.id===m[1]); if(t)t.running=false; return json({ok:true,stopped:true}); }
    if ((m=p.match(/^\/api\/threads\/([^/]+)$/))) {
      if(req.method==='DELETE'){threads=threads.filter(t=>t.id!==m[1]);bootstrap.threads=threads;return json({ok:true});}
      const row=threads.find(t=>t.id===m[1]);
      if(!row)return json({error:'not found'},404);
      if(u.searchParams.get('peek')==='1') await pause(5000);
      return json({thread:row,messages:[],has_more_messages:false,queued_prompts:[],version:'fixture-v1'});
    }
    if(p==='/api/ui-prefs') return json({ok:true,ui_prefs:{}});
    if(p==='/api/workspaces')return json({workspaces:bootstrap.workspaces});
    if(p==='/api/engines')return json({engines:bootstrap.engines});
    if(p==='/api/inbox')return json({counts:{all:0},items:[]});
    if(p==='/api/pc/sessions')return json({hosts:[],sessions:[],session_count:0});
    if(p.startsWith('/api/'))return json({});
    const rel=p==='/'?'index.html':p.replace(/^\/static\//,'');
    const file=path.resolve(staticDir,rel);
    if(!file.startsWith(staticDir+path.sep))return res.writeHead(404).end();
    fs.readFile(file,(err,data)=>{if(err)return res.writeHead(404).end();res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-store'}).end(data);});
  });
  server.on('upgrade',(req,socket)=>{
    const key=req.headers['sec-websocket-key']; if(!key)return socket.destroy();
    const accept=require('node:crypto').createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    socket.on('error',()=>{}); socket.on('data',()=>{});
  });
  return {server,hits,get threads(){return threads;}};
}
function connect(browser,onEvent) {
  let seq=0,partial=''; const pending=new Map();
  browser.stdio[4].setEncoding('utf8').on('data',chunk=>{
    const frames=(partial+chunk).split('\0');partial=frames.pop();
    for(const text of frames){const msg=JSON.parse(text);onEvent?.(msg);pending.get(msg.id)?.(msg);}
  });
  return (method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method));},10000);
    pending.set(id,msg=>{clearTimeout(timer);pending.delete(id);if(msg.error)reject(Error(method+': '+msg.error.message));else resolve(msg.result);});
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
}
async function until(fn,label,timeout=8000){const end=Date.now()+timeout;while(Date.now()<end){const v=await fn();if(v)return v;await pause(10);}throw Error('timeout '+label);}
async function main(){
  fs.mkdirSync(shotDir,{recursive:true});
  const f=fixture();f.server.listen(0,'127.0.0.1');await once(f.server,'listening');
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'new-send-ui-'));
  const browser=spawn(chromium,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--no-first-run','--no-default-browser-check','--no-proxy-server','--host-resolver-rules=MAP ai.example.com 127.0.0.1','--ignore-certificate-errors','--remote-debugging-pipe','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe'],detached:true});
  await once(browser,'spawn');
  let handler=()=>{};const call=connect(browser,m=>handler(m));const results=[];
  try{
    for(const v of views){
      const {label,width,height,theme,touch}=v;
      const {browserContextId}=await call('Target.createBrowserContext');
      const {targetId}=await call('Target.createTarget',{url:'about:blank',browserContextId});
      const {sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
      const dev=(method,params={})=>call(method,params,sessionId);
      const errors=[];
      handler=m=>{if(m.method==='Runtime.exceptionThrown'){const d=m.params.exceptionDetails;errors.push(d.exception?.description||d.text);}else if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push(m.params.args.map(a=>a.value??a.description??'').join(' '));};
      const ev=async expression=>{const r=await dev('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
      const click=async selector=>{const pt=await until(()=>ev(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.disabled)return null;n.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=n.getBoundingClientRect(),s=getComputedStyle(n);if(!r.width||!r.height||s.display==='none'||s.visibility==='hidden')return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(n.contains(h)||h.contains(n))?{x,y}:null;})()`),'click '+selector,3000);if(touch){await dev('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[pt]});await dev('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}else{await dev('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...pt});await dev('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...pt});}await pause(30);};
      const visible=selector=>ev(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});return !!(n&&n.getClientRects().length&&getComputedStyle(n).display!=='none'&&getComputedStyle(n).visibility!=='hidden');})()`);
      const escape=()=>ev("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
      const audit=async phase=>{
        const a=await ev(`(()=>{const font=parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize);const bad=['#modelPopover','#modePopover','#contextPopover','#sheetPanel'].filter(q=>{const n=document.querySelector(q);if(!n||n.hidden||getComputedStyle(n).display==='none')return false;const r=n.getBoundingClientRect();return r.left < -1||r.right>innerWidth+1;}).map(q=>{const n=document.querySelector(q),r=n.getBoundingClientRect();return {q,left:r.left,right:r.right,width:innerWidth,overflow:n.scrollWidth-n.clientWidth};});const controls=['#modelChipBtn','#modeChipBtn','#contextChipBtn','#sendBtn','#promptInput'].map(q=>document.querySelector(q)).filter(Boolean);let overlap=false;for(let i=0;i<controls.length;i++)for(let j=i+1;j<controls.length;j++){const a=controls[i].getBoundingClientRect(),b=controls[j].getBoundingClientRect();if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1)overlap=true;}return {root:document.documentElement.scrollWidth-innerWidth,font,bad,overlap};})()`);
        assert.ok(a.root<=0,label+' '+phase+' root overflow '+a.root);assert.ok(a.font>=16,label+' font '+a.font);assert.deepEqual(a.bad,[],label+' '+phase+' horizontal overflow '+JSON.stringify(a.bad));assert.equal(a.overlap,false,label+' '+phase+' controls overlap');
      };
      try{
        await dev('Page.enable');await dev('Runtime.enable');await dev('Network.enable');await dev('Network.setBypassServiceWorker',{bypass:true});
        await dev('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:2,mobile:touch});
        await dev('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:touch?5:1});
        await dev('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
        await dev('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
          if(!localStorage.getItem('tailai_theme'))localStorage.setItem('tailai_theme',${JSON.stringify(theme)});
          const native=window.fetch.bind(window);window.__net=[];window.__activePeek=new Set();window.__abortedPeek=0;window.__metric=null;
          window.fetch=function(input,init={}){const url=typeof input==='string'?input:input.url;const rec={url,method:init.method||'GET',start:performance.now(),end:null,peek:url.includes('peek=1')};window.__net.push(rec);const signal=init.signal;
            if(rec.peek){window.__activePeek.add(rec);if(signal)signal.addEventListener('abort',()=>{window.__abortedPeek++;window.__activePeek.delete(rec);},{once:true});}
            return native(input,init).then(r=>{rec.status=r.status;rec.end=performance.now();return r;},e=>{rec.end=performance.now();throw e;}).finally(()=>window.__activePeek.delete(rec));};
          const btn=document.querySelector('#sendBtn');if(btn)btn.addEventListener('click',()=>{window.__metric={start:performance.now(),row:null,ms:null,cid:null};window.__activePeek.forEach(r=>r.atSend=true);},true);
          document.addEventListener('DOMContentLoaded',()=>{const list=document.querySelector('#threadList'),btn=document.querySelector('#sendBtn');if(btn)btn.addEventListener('click',()=>{window.__metric={start:performance.now(),row:null,ms:null,cid:null};window.__activePeek.forEach(r=>r.atSend=true);},true);if(!list)return;new MutationObserver(()=>{const m=window.__metric;if(!m||m.row)return;const row=[...list.querySelectorAll('[data-tid]')].find(n=>/^[0-9a-f]{12}$/.test(n.dataset.tid)&&n.classList.contains('is-active'));if(row){m.cid=row.dataset.tid;m.row=row;m.ms=performance.now()-m.start;}}).observe(list,{childList:true,subtree:true,attributes:true});});
        })();`});
        await dev('Page.navigate',{url:`http://127.0.0.1:${f.server.address().port}/?viewport=${label}`});
        await until(()=>ev("document.readyState==='complete'&&!!document.querySelector('#sendBtn')"),'ready '+label);
        if(theme==='dark'){await dev('Page.reload',{ignoreCache:true});await until(()=>ev("document.readyState==='complete'&&!!document.querySelector('#sendBtn')"),'dark reload');assert.equal(await ev("document.documentElement.dataset.theme"),'dark');assert.equal(await ev("localStorage.getItem('tailai_theme')"),'dark');}
        await pause(250);await audit('initial');
        // Wait until the application's own idle peek prefetch is in flight, then send.
        await until(()=>ev('window.__activePeek.size>0'),'idle peek in flight');
        await ev("(()=>{const n=document.querySelector('#promptInput');n.value='新会话即时上屏验收';n.dispatchEvent(new Event('input',{bubbles:true}));})()");
        await ev("(()=>{document.querySelector('#sendBtn').click();const m=window.__metric,list=document.querySelector('#threadList');const row=m&&[...list.querySelectorAll('[data-tid]')].find(n=>n.dataset.tid===m.cid||(/^[0-9a-f]{12}$/.test(n.dataset.tid)&&n.classList.contains('is-active')));if(row){m.cid=row.dataset.tid;m.row=row;m.ms=performance.now()-m.start;}})()");
        const metric=await until(()=>ev('window.__metric?.row?window.__metric:null'),'optimistic row');
        assert.ok(metric.ms<100,label+' click-to-row '+metric.ms+'ms');assert.match(metric.cid,/^[0-9a-f]{12}$/);
        assert.equal(await ev(`document.querySelectorAll('#threadList [data-tid="${metric.cid}"]').length`),1);
        assert.equal(await ev(`document.querySelector('#threadList [data-tid="${metric.cid}"]').classList.contains('is-active')`),true);
        assert.equal(await ev(`!!document.querySelector('#threadList [data-tid="${metric.cid}"] .thread-state-ic.is-running')`),true);
        assert.equal(await ev(`document.querySelector('#threadList [data-tid="${metric.cid}"]')===window.__metric.row`),true);
        assert.ok(await ev('window.__abortedPeek>0'),label+' in-flight peek not aborted');
        assert.equal(await ev('window.__activePeek.size'),0,label+' peek still in flight during send');
        await until(()=>ev("window.__net.find(r=>r.url==='/api/threads/new/send'&&r.status===200)"),'send 200');
        await pause(50);
        assert.equal(await ev(`document.querySelectorAll('#threadList [data-tid="${metric.cid}"]').length`),1);
        assert.equal(await ev(`document.querySelector('#threadList [data-tid="${metric.cid}"]')===window.__metric.row`),true,label+' row was replaced');
        const mid=await ev("window.__net.find(r=>r.url==='/api/threads/new/send').end");
        assert.equal(await ev(`window.__net.some(r=>r.method==='POST'&&r.url==='/api/ui-prefs'&&r.start>=window.__metric.start&&r.start<=${mid})`),false,label+' ui-prefs raced send');
        // Stub-backed cleanup, still exercising the same page-level stop/delete contract.
        await ev(`(async()=>{for(const [url,method] of [['/api/threads/${metric.cid}/stop','POST'],['/api/threads/${metric.cid}','DELETE']]){const r=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:method==='POST'?'{}':undefined});if(r.status!==200)throw Error(method+' '+url+' '+r.status);}})()`);
        if(label==='mobile-narrow'){
          await click('#toggleSidebarBtn');await until(()=>visible(`#threadList [data-tid="${metric.cid}"]`),'mobile drawer row');
          assert.equal(await ev(`document.querySelector('#sidebar').classList.contains('is-mobile-open')`),true);
          assert.equal(await ev(`document.querySelector('#threadList [data-tid="${metric.cid}"]').classList.contains('is-active')`),true);
          await ev("document.querySelector('#sidebarBackdrop').click()");
        }
        await click('#modelChipBtn');await until(()=>visible('#modelPopover'),'model popover');await audit('model popover');await click('#modelChipBtn');await until(()=>ev("document.querySelector('#modelPopover').hidden"),'model closed');await pause(200);
        await ev("document.querySelector('#modeChipBtn').click()");await until(()=>visible('#modePopover'),'mode popover');await audit('mode popover');await ev("document.querySelector('#modeChipBtn').click()");await until(()=>ev("document.querySelector('#modePopover').hidden"),'mode closed');await pause(200);
        await ev("document.querySelector('#contextChipBtn').click()");await until(()=>visible('#contextPopover'),'context popover');await audit('context popover');await ev("document.querySelector('#contextChipBtn').click()");await until(()=>ev("document.querySelector('#contextPopover').hidden"),'context closed');await pause(200);
        if(width<=860)await click('#toggleSidebarBtn');
        await click('#sideSettingsBtn');await until(()=>visible('#settingsPane'),'settings');
        for(const tab of ['general','channels','auth','cowork','network','system']){await click(`[data-settings-tab="${tab}"]`);await until(()=>ev(`document.querySelector('#settingsPane')?.dataset.tab==='${tab}'`),'settings '+tab);await audit('settings '+tab);}
        await click('#sheetCloseBtn');await pause(100);
        if(label==='mobile-narrow'){if(!await ev("document.querySelector('#sidebar').classList.contains('is-mobile-open')"))await click('#toggleSidebarBtn');await until(()=>ev("document.querySelector('#sidebar').classList.contains('is-mobile-open')"),'mobile final drawer');assert.equal(await visible(`#threadList [data-tid="${metric.cid}"]`),true);}
        await pause(150);assert.deepEqual(errors,[],label+' console/pageerror '+JSON.stringify(errors));await audit('final');
        const shot=path.join(shotDir,label+'.png');const {data}=await dev('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,fromSurface:true});fs.writeFileSync(shot,Buffer.from(data,'base64'));assert.ok(fs.statSync(shot).size>1000);
        results.push({label,ms:metric.ms,cid:metric.cid,shot});console.log('PASS '+label+' click_to_sidebar='+metric.ms.toFixed(3)+'ms cid='+metric.cid+' errors=0 screenshot='+shot);
      }catch(e){const diag=await ev(`({href:location.href,ready:document.readyState,metric:window.__metric?{start:window.__metric.start,cid:window.__metric.cid,ms:window.__metric.ms,row:!!window.__metric.row}:null,net:window.__net,disabled:document.querySelector('#sendBtn')?.disabled,rows:document.querySelectorAll('#threadList [data-tid]').length,prompt:document.querySelector('#promptInput')?.value,text:document.body.innerText.slice(0,300)})`).catch(()=>({}));throw Error(label+': '+e.message+'\nDIAG '+JSON.stringify(diag)+'\nHITS '+JSON.stringify(f.hits)+'\nERRORS '+JSON.stringify(errors),{cause:e});}
      finally{handler=()=>{};try{await call('Target.disposeBrowserContext',{browserContextId});}catch{}}
    }
    assert.equal(results.length,5);console.log('ALL 5 VIEWPORTS PASS');
  }finally{
    f.server.close();f.server.closeAllConnections();
    try{process.kill(-browser.pid,'SIGKILL');}catch{}
    if(browser.exitCode===null&&!browser.signalCode){const closed=once(browser,'close');browser.kill('SIGKILL');await closed;}
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:3});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
