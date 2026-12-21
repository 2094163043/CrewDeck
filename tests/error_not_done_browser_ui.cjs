'use strict';
// 报错禁判完成：本地 HTTP 桩与 CDP 无头 Chromium 五视口真机验收，仅读取静态产物。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');
const staticDir = path.resolve(__dirname, '../static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const workspace = '/data/apps/tail-ai-hub/workspaces/default';
const types = {'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.json':'application/json'};
const base = {workspace_dir:workspace,pinned:0,compacting:false,queued_count:0,preferred_engine:'agy',preferred_model:'test-model',permission_mode:'auto'};
const threads = [
  {...base,id:'t_err',title:'报错会话',running:0,last_status:'error',last_done_at:1796800000,updated_at:1796805000,created_at:1796799000,last_duration_ms:12500,unread_done:0},
  {...base,id:'t_sw',title:'核验切号会话',running:0,last_status:'done',last_done_at:1796805100,updated_at:1796805100,created_at:1796804000,last_duration_ms:8000,unread_done:0},
];
const subagent = {id:'sa_err',thread_id:'t_err',message_id:2,parent_message_id:2,status:'error',error_text:'429 您的使用量已超出频率限制',harness:'agy',harness_name:'AGY',model:'test-model',task:'失败子代理',task_preview:'失败子代理',content:'',thinking:'',duration_ms:1200,tool_count:0,changed_files:[],ancestors:[],children:[],tool_events:[],stage_metrics:{}};
const longError = '执行失败：远端服务异常\nTraceback (most recent call last):\n  File "runner.py", line 42, in run\n    raise RuntimeError("upstream unavailable")\nRuntimeError: upstream unavailable';
const messages = {
  t_err: [
    {id:1,thread_id:'t_err',role:'user',status:'done',content:'执行任务',created_at:1796800010,done_at:1796800011,tool_events:[]},
    {id:2,thread_id:'t_err',role:'assistant',status:'error',engine:'agy',model:'test-model',content:'',thinking:'',error_text:longError,tool_events:[],subagent_runs:[subagent],created_at:1796800011,duration_ms:1200},
    {id:3,thread_id:'t_err',role:'assistant',status:'error',engine:'agy',model:'test-model',content:'',thinking:'',error_text:'',tool_events:[],created_at:1796800030,duration_ms:300},
  ],
  t_sw: [
    {id:4,thread_id:'t_sw',role:'user',status:'done',content:'继续任务',created_at:1796804010,done_at:1796804011,tool_events:[]},
    {id:5,thread_id:'t_sw',role:'assistant',status:'done',engine:'agy',model:'test-model',content:'续跑成功',thinking:'',tool_events:[],created_at:1796804011,done_at:1796805010,duration_ms:8000,stage_metrics:{account_switches:[{trigger:'agy_verification_required',from_label:'主账号',to_label:'备用号'}]}},
  ],
};
function fixtureServer() {
  const sockets = new Set();
  const bootstrap = {threads,workspaces:[{path:workspace,name:'default'}],engines:[{id:'agy',name:'AGY',logged_in:true,models:['test-model'],default_model:'test-model'}],exits:[],context_windows:{},engine_accounts:{},gateway_bindings:{},thread_history_enabled:false,slash_capabilities:{},pc_status:{hosts:[],sessions:[],session_count:0},ui_prefs:{},custom_providers:[],native_orchestrator:{},model_pricing:{}};
  const server = http.createServer(async (req,res) => {
    const {pathname} = new URL(req.url,'http://127.0.0.1');
    const json = (data,status=200) => res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/threads') return json({threads});
    const match = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      return messages[id] ? json({thread:threads.find(t=>t.id===id),messages:messages[id],has_more_messages:false,queued_prompts:[],version:'fixture-error-v1'}) : json({thread:null,messages:[]},404);
    }
    if (pathname.includes('/subagents/')) return json({run:subagent});
    if (pathname === '/api/ui-prefs') { for await (const chunk of req) {} return json({ok:true,ui_prefs:{}}); }
    if (pathname === '/api/inbox') return json({counts:{all:0},items:[]});
    if (pathname === '/api/workspaces') return json({workspaces:bootstrap.workspaces});
    if (pathname === '/api/engines') return json({engines:bootstrap.engines});
    if (pathname.startsWith('/api/')) return json({});
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/,'');
    const file = path.resolve(staticDir,rel);
    if (!file.startsWith(staticDir+path.sep)) return res.writeHead(404).end();
    try { const bytes = await fs.promises.readFile(file); return res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-store'}).end(bytes); }
    catch { res.writeHead(404).end(); }
  });
  server.on('upgrade',(req,socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket); socket.on('error',()=>socket.destroy()).on('close',()=>sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  });
  return {server,close(){for(const s of sockets)s.destroy();server.close();server.closeAllConnections();}};
}
function connect(browser,onEvent) {
  let seq=0,partial=''; const pending=new Map();
  browser.stdio[4].setEncoding('utf8').on('data',chunk=>{
    partial += chunk;
    const frames=partial.split('\0'); partial=frames.pop();
    for(const text of frames){const msg=JSON.parse(text);onEvent?.(msg);pending.get(msg.id)?.(msg);}
  });
  return (method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++seq; const timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP 超时：'+method));},5000);
    pending.set(id,msg=>{clearTimeout(timer);pending.delete(id);msg.error?reject(Error(method+': '+msg.error.message)):resolve(msg.result);});
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
}
async function until(probe,label,timeout=6000){const end=Date.now()+timeout;while(Date.now()<end){const v=await probe();if(v)return v;await pause(40);}throw Error('等待超时：'+label);}
function point(selector) {
  const n=document.querySelector(selector); if(!n||!n.getClientRects().length)return null;
  n.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
  const b=n.getBoundingClientRect();
  const x=n.tagName==='SUMMARY'?b.x+Math.min(20,b.width/4):b.x+b.width/2, y=b.y+Math.min(14,b.height/2);
  const hit=document.elementFromPoint(x,y); return hit&&n.contains(hit)&&(n.matches('button,a')||!hit.closest('button,a'))?{x,y}:null;
}
function layout(){const i=document.querySelector('#promptInput');return {w:innerWidth,h:innerHeight,scroll:document.documentElement.scrollWidth,font:i?parseFloat(getComputedStyle(i).fontSize):0};}
async function verify(browser,origin) {
  let handler=()=>{}; const call=connect(browser,m=>handler(m));
  const viewports=[['桌面浅色',1440,900,'light',false],['桌面深色',1440,900,'dark',false],['iPad 横屏',1024,768,'light',true],['iPad 竖屏',820,1180,'light',true],['手机窄屏',390,844,'light',true]];
  try { for(const [label,w,h,theme,touch] of viewports) {
    const {browserContextId}=await call('Target.createBrowserContext');
    try {
      const {targetId}=await call('Target.createTarget',{url:'about:blank',browserContextId});
      const {sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
      const dev=(m,p={})=>call(m,p,sessionId), errors=[];
      handler=m=>{if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);else if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push(m.params.args.map(a=>a.value??a.description??'').join(' '));};
      const evaluate=async expression=>{const {result,exceptionDetails}=await dev('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(exceptionDetails)throw Error(exceptionDetails.exception?.description||exceptionDetails.text);return result.value;};
      const click=async selector=>{const p=await until(()=>evaluate(`(${point})(${JSON.stringify(selector)})`),'点击 '+selector);if(touch){await dev('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[p]});await dev('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}else{await dev('Input.dispatchMouseEvent',{type:'mousePressed',...p,button:'left',clickCount:1});await dev('Input.dispatchMouseEvent',{type:'mouseReleased',...p,button:'left',clickCount:1});}};
      const text=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g,' ').trim()||''`);
      const visible=selector=>evaluate(`(()=>{const n=document.querySelector(${JSON.stringify(selector)});return !!(n?.getClientRects().length&&n.getBoundingClientRect().width&&getComputedStyle(n).visibility!=='hidden');})()`);
      const audit=async phase=>{const l=await evaluate(`(${layout})()`);assert.equal(l.w,w);assert.equal(l.h,h);assert.ok(l.scroll<=w,`${label}/${phase} 横向溢出 ${l.scroll}>${w}`);assert.ok(l.font>=16,`${label}/${phase} 输入字号 ${l.font}`);return l;};
      await dev('Page.enable');await dev('Runtime.enable');await dev('Network.enable');await dev('Network.setBypassServiceWorker',{bypass:true});
      await dev('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:touch?2:1,mobile:touch});
      await dev('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:touch?5:1});
      await dev('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
      await dev('Page.addScriptToEvaluateOnNewDocument',{source:`try{localStorage.setItem('tailai_theme','${theme}');localStorage.setItem('tailai_ui_prefs_v1',JSON.stringify({thinking_display:'auto',auto_translate_thinking:false}));}catch(_){}`});
      await dev('Page.navigate',{url:`${origin}/?error-viewport=${w}x${h}-${theme}`});
      await until(()=>evaluate("document.readyState==='complete'&&!!document.querySelector('[data-tid=\"t_err\"]')"),'会话列表');
      assert.equal(await evaluate('document.documentElement.dataset.theme'),theme);
      if(w<=860&&!await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"))await click('#toggleSidebarBtn');
      await until(()=>visible('[data-tid="t_err"]'),'侧栏异常会话');
      const row=await text('[data-tid="t_err"]'); assert.match(row,/执行异常/,label+' 侧栏异常状态');assert.doesNotMatch(row,/完成 /,label+' 侧栏禁判完成');assert.equal(await evaluate("!!document.querySelector('[data-tid=\"t_err\"] .thread-done-hover')"),false,label+' 无完成时钟');
      await click('[data-tid="t_err"]');
      if(w<=860&&await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")){await click('#toggleSidebarBtn');await until(()=>evaluate("!document.querySelector('#sidebar').classList.contains('is-mobile-open')"),'关闭侧栏抽屉');}
      await until(()=>visible('[data-msg-id="3"] .msg-error'),'两条错误消息');
      assert.equal(await evaluate("document.querySelectorAll('#chatStream .turn-assistant .msg-error').length"),2,label+' 两条错误卡片');
      for(const id of [2,3]){const card=await text(`[data-msg-id="${id}"]`);assert.doesNotMatch(card,/完成于|沉淀经验/,label+' 错误卡片完成态隔离');}
      await click('[data-msg-id="2"] .err-details summary');
      await until(()=>evaluate("document.querySelector('[data-msg-id=\"2\"] .err-details')?.open===true"),'展开技术详情');
      assert.match(await text('[data-msg-id="2"] .err-details'),/查看技术详情[\s\S]*upstream unavailable/);
      const geometry=await evaluate(`(()=>{const d=document.querySelector('[data-msg-id="2"] .err-details').getBoundingClientRect(),n=document.querySelector('[data-msg-id="3"]').getBoundingClientRect();return {bottom:d.bottom,next:n.top,left:d.left,right:d.right,w:innerWidth};})()`);
      assert.ok(geometry.bottom<=geometry.next+1,label+' 详情遮挡下方卡片');assert.ok(geometry.left>=-1&&geometry.right<=geometry.w+1,label+' 详情横向溢出');
      assert.match(await text('[data-msg-id="2"] .subagent-card .run-status'),/失败/,label+' 子代理失败态');assert.doesNotMatch(await text('[data-msg-id="2"] .subagent-card .run-status'),/已完成/);
      await audit('错误展开');
      if(w<=860&&!await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"))await click('#toggleSidebarBtn');
      await click('[data-tid="t_sw"]');
      if(w<=860&&await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")){await click('#toggleSidebarBtn');await until(()=>evaluate("!document.querySelector('#sidebar').classList.contains('is-mobile-open')"),'切换后关闭侧栏抽屉');}
      await until(()=>visible('[data-account-switch-banner="1"]'),'二次核验横幅');
      assert.match(await text('[data-account-switch-banner="1"]'),/主账号[\s\S]*触发二次核验拦截[\s\S]*备用号/);
      await audit('切号横幅'); await pause(120); assert.deepEqual(errors,[],label+' console/pageerror');
      console.log(`通过  ${label}｜0 横向溢出｜输入字号 ${(await audit('最终')).font}px｜console/pageerror 0`);
    } finally {handler=()=>{};try{await call('Target.disposeBrowserContext',{browserContextId});}catch(_){}}
  }} finally {handler=()=>{};}
  console.log('报错禁判完成 5/5 组视口全部通过');
}
async function main(){
  assert.ok(fs.existsSync(chromium),'Chromium 不存在'); const fixture=fixtureServer(),profile=fs.mkdtempSync(path.join(os.tmpdir(),'error-not-done-ui-'));let browser;
  try{fixture.server.listen(0,'127.0.0.1');await once(fixture.server,'listening');browser=spawn(chromium,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--no-first-run','--no-default-browser-check','--no-proxy-server','--remote-debugging-pipe','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});await once(browser,'spawn');const start=Date.now();await verify(browser,'http://127.0.0.1:'+fixture.server.address().port);console.log('总耗时 '+((Date.now()-start)/1000).toFixed(2)+'s');}
  finally{fixture.close();if(browser?.pid&&browser.exitCode===null&&!browser.signalCode){const stopped=once(browser,'close');browser.kill('SIGKILL');await stopped;}fs.rmSync(profile,{recursive:true,force:true,maxRetries:3});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
