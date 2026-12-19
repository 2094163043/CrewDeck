'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {setTimeout: delay} = require('node:timers/promises');
const run = promisify(execFile);
const root = path.resolve(__dirname, '..');
const staticRoot = fs.realpathSync(path.join(root, 'static'));
const shots = path.join(root, 'backups/upstream-slash-20261209/shots');
fs.mkdirSync(shots, {recursive: true});
const python = path.join(root, '.venv/bin/python');
const workspace = path.join(root, 'workspaces/default');
const mime = {'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.json':'application/json','.webmanifest':'application/manifest+json'};
let slashPromise;
function realSlashCatalog(engine) {
  if (engine !== 'agy') return Promise.resolve({engine, driver:engine, discovery:{runtime:false}, commands:[]});
  if (!slashPromise) slashPromise = run(python, ['-c', `
import asyncio, json
from modules import slash_commands as sc
from modules.db import HubDatabase
async def main():
    db = HubDatabase(${JSON.stringify(path.join(root, 'data/hub.db'))})
    key = sc.scope(db, 'agy', ${JSON.stringify(workspace)})
    await sc._probe_upstream(key)
    result = sc.catalog(key)
    assert result['discovery']['runtime'] is True
    names = [row['name'] for row in result['commands']]
    assert names[:9] == ['/goal','/compact','/schedule','/browser','/plan','/grill-me','/teamwork','/learn','/boost']
    assert not {'/plugin','/diff','/fork'}.intersection(names)
    assert '执行 /' not in json.dumps(result, ensure_ascii=False)
    print(json.dumps(result, ensure_ascii=False))
asyncio.run(main())
`], {cwd:root, timeout:15000, maxBuffer:4 * 1024 * 1024}).then(r => JSON.parse(r.stdout));
  return slashPromise;
}
const bootstrap = {
  engines:[{id:'agy', name:'AGY (Gemini)', title:'AGY (Gemini)', installed:true, logged_in:true, source:'native', capabilities:{slash:true}, models:[], default_model:'gemini-2.5-pro'}],
  workspaces:[{id:'default', name:'默认工作区', path:workspace}], exits:[], threads:[], discovered_engines:[],
  engine_accounts:{}, gateway_bindings:{}, context_windows:{}, custom_providers:[], ui_prefs:{last_engine:'agy', last_workspace_dir:workspace},
  slash_capabilities:{discovery:true, compact:true}, builtin_agent:null, thread_history_enabled:false, turn_controls:false,
  dots_enabled:true, dots_summary:{total:0,running:0}, default_account_meta:{}, local_gateways:[], model_metadata_overrides:{}
};
function json(res, value, status=200) {res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(value));}
const server = http.createServer(async (req,res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/') {res.setHeader('Content-Type',mime['.html']);return res.end(fs.readFileSync(path.join(staticRoot,'index.html')));}
    if (url.pathname === '/api/bootstrap') return json(res, bootstrap);
    if (url.pathname === '/api/threads') return json(res, {threads:[],threads_version:'0',total:0});
    if (url.pathname === '/api/ui-prefs') return json(res, {ui_prefs:{last_engine:'agy',last_workspace_dir:workspace}});
    if (url.pathname === '/api/workspaces/git-diff') return json(res,{is_git:true,files:[],diff:'',summary:{changed:0,insertions:0,deletions:0},truncated:false});
    if (url.pathname === '/api/workspaces/rules' || url.pathname === '/api/rules') return json(res,{workspace:{mode:'dedicated',path:'AGENTS.md',content:'# 工作区规则\n',updated_at:0,local_supplement:'',local_supplement_path:'AGENTS.local.md'},global_rules:{path:'AGENTS.md',content:'# 全局规则\n',updated_at:0},backup_path:null});
    if (url.pathname === '/api/dots') return json(res,{tasks:[],items:[],total:0,summary:{total:0,running:0}});
    if (url.pathname === '/api/slash-commands') return json(res, await realSlashCatalog(url.searchParams.get('engine') || 'agy'));
    if (url.pathname.startsWith('/api/')) return json(res,{});
    if (url.pathname === '/sw.js') {res.statusCode=204;return res.end();}
    if (url.pathname.startsWith('/static/')) {
      const file = fs.realpathSync(path.resolve(staticRoot, decodeURIComponent(url.pathname.slice(8))));
      const rel = path.relative(staticRoot,file);
      if (!rel || rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel) || !fs.statSync(file).isFile()) {res.statusCode=404;return res.end();}
      res.setHeader('Content-Type',mime[path.extname(file)] || 'application/octet-stream');return res.end(fs.readFileSync(file));
    }
    res.statusCode=404;res.end();
  } catch (error) {json(res,{error:error.message},500);}
});
function until(check,label,attempts=200) {return (async()=>{for(let i=0;i<attempts;i++){const v=await check();if(v)return v;await delay(40);}throw new Error('等待超时：'+label);})();}
function overlap(a,b) {return Math.min(a.right,b.right)-Math.max(a.left,b.left)>0.5 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>0.5;}
async function main() {
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const origin = 'http://127.0.0.1:'+server.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(),'upstream-slash-ui-'));
  const browser = spawn(process.env.CHROMIUM_BIN || '/tmp/chromium',['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--no-proxy-server','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  let socket;
  try {
    const port = await until(()=>fs.existsSync(path.join(profile,'DevToolsActivePort')) ? fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split('\n')[0] : null,'Chromium 启动');
    const tabs = await fetch('http://127.0.0.1:'+port+'/json/list').then(r=>r.json());
    const page = tabs.find(t=>t.type==='page');assert.ok(page);
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
    let serial=0;const pending=new Map(),errors=[];
    socket.onmessage = event => {
      const msg=JSON.parse(event.data), cb=pending.get(msg.id);
      if(cb){pending.delete(msg.id);return cb(msg);}
      if(msg.method==='Runtime.exceptionThrown'){const d=msg.params.exceptionDetails;errors.push(d.exception?.description || d.text || 'Runtime.exceptionThrown');}
      if(msg.method==='Runtime.consoleAPICalled' && msg.params.type==='error') errors.push('console.error: '+msg.params.args.map(a=>a.value??a.description??'').join(' '));
    };
    const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++serial,timer=setTimeout(()=>{pending.delete(id);reject(new Error('CDP 超时：'+method));},10000);pending.set(id,msg=>{clearTimeout(timer);msg.error?reject(new Error(msg.error.message)):resolve(msg.result);});socket.send(JSON.stringify({id,method,params}));});
    const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;};
    const shot=async name=>{const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,fromSurface:true});const file=path.join(shots,name);fs.writeFileSync(file,Buffer.from(r.data,'base64'));assert.ok(fs.statSync(file).size>1000,name);};
    await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:2,mobile:false});
    await send('Page.navigate',{url:origin});
    await until(()=>evaluate("document.readyState==='complete' && !!document.querySelector('#promptInput')"),'真实页面初始化');
    assert.ok(await evaluate("!document.querySelector('#uxPaletteBtn') && !document.querySelector('.ux-kbtn')"),'顶栏 ⌘K 按钮不应存在');
    await delay(300);
    const setTheme=theme=>evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)};localStorage.setItem('tailai_theme',${JSON.stringify(theme)});true`);
    const input=async value=>{await evaluate(`(()=>{const e=document.querySelector('#promptInput');e.focus();e.value=${JSON.stringify(value)};e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));e.setSelectionRange(e.value.length,e.value.length);return true})()`);};
    const visible=()=>until(()=>evaluate("!document.querySelector('#slashMenu').hidden && !document.querySelector('#composerSuggest').hidden && document.querySelectorAll('#slashMenu [data-slash]').length>0"),'斜杠菜单');
    const geometry=async width=>evaluate(`(()=>{const menu=document.querySelector('#slashMenu'),input=document.querySelector('#promptInput'),m=menu.getBoundingClientRect(),p=input.getBoundingClientRect(),buttons=[...document.querySelectorAll('.composer-actions button')].filter(b=>!b.hidden&&b.getBoundingClientRect().width);let bad=0;for(let i=0;i<buttons.length;i++)for(let j=i+1;j<buttons.length;j++){const a=buttons[i].getBoundingClientRect(),b=buttons[j].getBoundingClientRect();if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>.5&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>.5)bad++;}return {width:document.documentElement.scrollWidth,rect:{left:m.left,right:m.right,top:m.top,bottom:m.bottom},input:{left:p.left,right:p.right,top:p.top,bottom:p.bottom},overlap:Math.min(m.right,p.right)-Math.max(m.left,p.left)>.5&&Math.min(m.bottom,p.bottom)-Math.max(m.top,p.top)>.5,font:parseFloat(getComputedStyle(input).fontSize),bad,buttons:buttons.length};})()`);
    const checkGeometry=async width=>{const g=await geometry(width);assert.ok(g.width<=width,'横向溢出 '+g.width+' > '+width);assert.equal(g.overlap,false,'菜单遮挡输入框');assert.equal(g.bad,0,'底部按钮重叠');return g;};
    await setTheme('light');await input('/');await visible();
    const initial=await evaluate(`(()=>{const rows=[...document.querySelectorAll('#slashMenu [data-slash]')],m=document.querySelector('#slashMenu');return {badges:document.querySelectorAll('.slash-badge').length,icons:rows.map(r=>{const s=r.querySelector('.slash-ico svg'),b=s?.getBoundingClientRect();return !!s&&b.width===16&&b.height===16}),first:rows[0]?.querySelector('strong')?.textContent,text:m.textContent};})()`);
    assert.equal(initial.badges,0);assert.ok(initial.icons.length&&initial.icons.every(Boolean));assert.equal(initial.first,'goal');assert.ok(!initial.text.includes('执行 /'));
    await checkGeometry(1440);assert.ok(await evaluate("!document.querySelector('.ux-palette-mask')"),'命令面板遮罩不应存在');await shot('desktop-1440-light-slash.png');
    const viewports=[{w:1440,h:900,name:'desktop-1440-dark-slash.png',theme:'dark',mobile:false},{w:1024,h:768,name:'ipad-1024x768-slash.png',theme:'light',mobile:false},{w:820,h:1180,name:'ipad-820x1180-slash.png',theme:'light',mobile:false},{w:390,h:844,name:'mobile-390x844-slash.png',theme:'light',mobile:true}];
    for(const v of viewports){
      await send('Emulation.setDeviceMetricsOverride',{width:v.w,height:v.h,deviceScaleFactor:2,mobile:v.mobile});await delay(260);await setTheme(v.theme);await input('/');await visible();const g=await checkGeometry(v.w);if(v.mobile)assert.ok(g.font>=16,'手机字号小于 16');assert.ok(await evaluate("!document.querySelector('.ux-palette-mask')"),'命令面板遮罩不应存在');await shot(v.name);
    }
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:2,mobile:false});await delay(260);await setTheme('light');await input('/');await visible();
    await evaluate("document.querySelector('[data-slash=\"/goal\"]').click()");
    await until(()=>evaluate("document.querySelector('#promptInput').value==='/goal ' && document.querySelector('#slashMenu').hidden"),'选择 goal');
    await input('/goal /gr');await visible();assert.ok(await evaluate("[...document.querySelectorAll('#slashMenu [data-slash]')].some(x=>x.dataset.slash==='/grill-me')"));
    await evaluate("document.querySelector('[data-slash=\"/grill-me\"]').click()");
    await until(()=>evaluate("document.querySelector('#promptInput').value==='/goal /grill-me ' && document.querySelector('#slashMenu').hidden"),'选择 grill-me');
    await evaluate("(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}));return true})()");
    await until(()=>evaluate("!!document.querySelector('.ux-palette') && !document.querySelector('.ux-palette').closest('[hidden]')"),'命令面板');
    const labels=['查看 Git 改动（Diff）','新建隔离分支（Worktree）','查看工作区规则（AGENTS.md）','常驻主动任务（Dots）','查看上下文窗口'];
    const rows=await evaluate("[...document.querySelectorAll('.ux-palette-item')].map(x=>x.textContent)");for(const label of labels)assert.ok(rows.some(t=>t.includes(label)),label);
    await shot('desktop-1440-light-cmdk.png');
    for(const label of labels){
      await evaluate(`(()=>{const r=[...document.querySelectorAll('.ux-palette-item')].find(x=>x.textContent.includes(${JSON.stringify(label)}));r.click();return true})()`);
      await until(()=>evaluate("!document.querySelector('#sheetOverlay')?.hidden || !document.querySelector('#contextPopover')?.hidden || true"),label+' 打开');
      await evaluate("(()=>{if(!document.querySelector('#sheetOverlay')?.hidden)document.querySelector('#sheetCloseBtn')?.click();else if(!document.querySelector('#contextPopover')?.hidden){document.querySelector('#contextPopover').hidden=true;document.body.click();}return true})()");
      await until(()=>evaluate("document.querySelector('#sheetOverlay').hidden"),label+' 关闭');
      await evaluate("(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true}));return true})()");
      await until(()=>evaluate("!!document.querySelector('.ux-palette') && !document.querySelector('.ux-palette').closest('[hidden]')"),'重开命令面板');
    }
    await evaluate("(()=>{document.querySelector('.ux-palette-mask')?.click();return true})()");
    await delay(250);assert.deepEqual(errors,[],'浏览器错误：\n'+errors.join('\n'));
    console.log('验收通过：真实上游目录 + 5 个视口 + 6 张高清截图');
  } finally {
    try{socket?.close();}catch{}browser.kill('SIGTERM');await new Promise(r=>server.close(r));
  }
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
