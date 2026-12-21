'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'static/app.js'), 'utf8');

function logic() {
  function boot(prefs) {
    const ctx = {navigator:{}, window:{addEventListener:()=>{}}, localStorage:{getItem:k=>k==='tailai_ui_prefs_v1'?JSON.stringify(prefs):null},
      document:{getElementById:()=>null,addEventListener:()=>{}}, setInterval:()=>0};
    vm.runInNewContext(app.replace('  init();', `
      Object.assign(globalThis,{state,effectiveSidebarGroupBy,effectiveSidebarSortBy,mergeSidebarPrefs,
        sidebarGroupPatch,sidebarWorkspaceInfo,sidebarStatusKey,sortedSidebarItems,visibleCloudThreads,inboxItems});
    `), ctx);
    return ctx;
  }
  const defaults = boot({});
  assert.equal(defaults.effectiveSidebarGroupBy(),'project');
  assert.equal(defaults.effectiveSidebarSortBy(),'manual');
  assert.equal(defaults.state.uiPrefs.sidebar_archived_only,false);
  assert.equal(boot({sidebar_mode:'flat'}).effectiveSidebarGroupBy(),'none');
  assert.equal(boot({sidebar_mode:'flat',sidebar_group_by:'project'}).effectiveSidebarGroupBy(),'project');
  const ctx = boot({sidebar_mode:'flat',sidebar_group_by:'repo',sidebar_manual_order:[' a ','a',null,'']});
  const {state} = ctx;
  assert.equal(ctx.effectiveSidebarGroupBy(),'repo');
  assert.deepEqual([...state.uiPrefs.sidebar_manual_order],['a']);
  Object.assign(state.uiPrefs,ctx.sidebarGroupPatch('none'),{sidebar_mode:'folders'});
  assert.equal(ctx.effectiveSidebarGroupBy(),'project');
  Object.assign(state.uiPrefs,ctx.sidebarGroupPatch('project'),{sidebar_mode:'flat'});
  assert.equal(ctx.effectiveSidebarGroupBy(),'none');
  ctx.mergeSidebarPrefs({sidebar_group_by:'env',sidebar_sort_by:'created',sidebar_archived_only:true,
    sidebar_manual_order:['c','a'],archived_threads:['b']});
  assert.equal(ctx.effectiveSidebarGroupBy(),'env');
  assert.equal(state.uiPrefs.sidebar_mode,'folders');
  assert.equal(ctx.effectiveSidebarSortBy(),'created');
  const items = [
    {id:'a',created_at:5,updated_at:2}, {id:'b',created_at:1,updated_at:6,last_status:'interrupted'},
    {id:'c',created_at:4,updated_at:3}, {id:'p',created_at:0.5,updated_at:1,pinned:1},
  ];
  const ids = list=>Array.from(list,t=>t.id);
  state.threads=items;
  assert.deepEqual(ids(ctx.visibleCloudThreads()),['b']);
  assert.equal(ctx.inboxItems().length,0);
  state.sideScope='pc';
  assert.deepEqual(ids(ctx.visibleCloudThreads()),['a','c','p']);
  assert.deepEqual(ids(ctx.sortedSidebarItems(items)),['p','a','c','b']);
  state.uiPrefs.sidebar_sort_by='updated';
  assert.deepEqual(ids(ctx.sortedSidebarItems(items)),['p','b','c','a']);
  state.uiPrefs.sidebar_sort_by='manual';
  assert.deepEqual(ids(ctx.sortedSidebarItems(items)),['p','b','c','a']);
  assert.deepEqual(ids(ctx.sortedSidebarItems([{id:'old',updated_at:8,source_updated_at:2},{id:'new',updated_at:1,source_updated_at:4}],true)),['new','old']);
  state.workspaces=[{path:'/ws/my-repo',repo_root:'/ws/my-repo',repo_name:'my-repo',is_worktree:false}];
  const info=ctx.sidebarWorkspaceInfo('/ws/.worktrees/my-repo-feature-0123456789/sub');
  assert.equal(info.root,'/ws/my-repo');
  assert.equal(info.isWorktree,true);
  assert.equal(ctx.sidebarWorkspaceInfo('/path/non-git').root,'');
  assert.equal(ctx.sidebarStatusKey({compacting:true},false),'status:running');
  assert.equal(ctx.sidebarStatusKey({last_status:'interrupted'},false),'status:inbox');
  assert.equal(ctx.sidebarStatusKey({last_status:'cancelled',last_done_at:10},false),'status:other');
  assert.equal(ctx.sidebarStatusKey({last_status:'done'},false),'status:done');
  assert.equal(ctx.sidebarStatusKey({message_count:2},true),'status:done');
  console.log('侧栏偏好、迁移、排序、归档、状态与 Worktree 兜底 VM 通过');
}

// 真实应用路由、静态资源和临时 SQLite；不启动引擎、出口探测或后台任务。
const fixture = String.raw`
import json, socket, time
import uvicorn
from modules import http_routes
from modules.cli_runners import ThreadRunManager
from modules.config import APP_ROOT, DB_PATH, WORKSPACES_ROOT
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.pc_bridge import PCBridgeManager

DB_PATH.parent.mkdir(parents=True)
db = HubDatabase(DB_PATH)
exits = LocalExitProxyRouter(host='127.0.0.1', port=0)
runner = ThreadRunManager(db=db, exit_router=exits)
bridge = PCBridgeManager(db=db, runner=runner)
async def engines(**kwargs): return []
async def whois(*args): return {}
runner.inspect_engines_status = engines
exits.list_exits_with_status = engines
http_routes.TailscaleWhoisCache.lookup = whois
main = WORKSPACES_ROOT / 'alpha'
meta = main / '.git' / 'worktrees' / 'feature'
meta.mkdir(parents=True)
(meta / 'commondir').write_text('../..\n')
linked = WORKSPACES_ROOT / '.worktrees' / 'alpha-feature-0123456789'
linked.mkdir(parents=True)
(linked / '.git').write_text(f'gitdir: {meta}\n')
plain = WORKSPACES_ROOT / 'plain'
plain.mkdir()
folders = [('Alpha 主目录', main), ('Alpha 工作树', linked), ('普通目录', plain)]
db.set_setting('custom_workspaces', [{'name': name, 'path': str(p)} for name, p in folders])
now = time.time()
seeds = [
    ('older', main, 45, 1), ('newer', main, 2, 12), ('running', linked, 80, 20),
    ('inbox', plain, 90, 30), ('done', main, 100, 40), ('child', main, 120, 50),
]
threads = {name: db.create_thread(title=name, workspace_dir=str(p))['id'] for name, p, _, _ in seeds}
db.set_thread_run_state(threads['running'], last_status='running')
db.upsert_run_lease(threads['running'])
db.set_thread_run_state(threads['inbox'], last_status='interrupted', unread_done=2)
db.add_message(threads['inbox'], 'assistant', '异常中断', status='interrupted')
db.set_thread_run_state(threads['done'], last_status='done', unread_done=1, last_done_at=now-50)
db.add_message(threads['done'], 'assistant', '正常完成', status='done')
with db._connect() as con:
    for name, _, created, updated in seeds:
        con.execute('UPDATE threads SET created_at=?, updated_at=? WHERE id=?', (now-created, now-updated, threads[name]))
    con.execute('UPDATE threads SET parent_thread_id=? WHERE id=?', (threads['done'], threads['child']))
bridge.upsert_synced_sessions('test-host', '测试本机', '100.64.1.2', [{  // privacy-audit: ignore
    'engine':'codex','native_session_id':'test-one','title':'测试本机会话','workspace_dir':'C:/fixture',
    'messages':[{'role':'user','content':'测试'},{'role':'assistant','content':'完成'}],
}])
local, = bridge.list_sessions()
app = http_routes.build_api_app(db, exits, runner, pc_bridge=bridge)
listener = socket.socket()
listener.bind(('127.0.0.1', 0))
(APP_ROOT / 'address.json').write_text(json.dumps(dict(port=listener.getsockname()[1], ids=threads, pc=local['id'], paths=[str(main),str(linked),str(plain)])))
try:
    uvicorn.Server(uvicorn.Config(app, log_level='warning', lifespan='off', proxy_headers=False)).run(sockets=[listener])
finally:
    listener.close()
    db.close()
`;

async function until(fn, label, timeout = 6000) {
  const end = Date.now() + timeout;
  do {
    const ok = await fn();
    if (ok) return ok;
    await delay(45);
  } while (Date.now() < end);
  throw Error(`超时：${label}`);
}
function start(command, args, options = {}) {
  const child = spawn(command,args,{cwd:root,...options});
  child.diag = '';
  child.stderr.on('data', b=>{child.diag=(child.diag+b).slice(-12000);});
  child.on('error', err=>{child.diag+=err.message;});
  child.done = new Promise(resolve=>child.once('close',resolve));
  return child;
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const group = child.isBrowser ? -child.pid : child.pid;
  const signal = name => { try { process.kill(group,name); } catch(e) { if (e.code!=='ESRCH') throw e; } };
  signal('SIGTERM');
  await Promise.race([child.done,delay(2000,null,{ref:false})]);
  if (child.isBrowser || (child.exitCode===null && child.signalCode===null)) signal('SIGKILL');
  await child.done;
}
function cdp(socket) {
  let n=0;
  const pending=new Map(), events=new Map();
  const ws=new WebSocket(socket);
  const ready=new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  ws.addEventListener('message', e=>{
    const msg=JSON.parse(e.data), task=pending.get(msg.id);
    if (task) { pending.delete(msg.id);clearTimeout(task.timer);if(msg.error) task.reject(Error(msg.error.message));else task.resolve(msg.result); }
    else for (const handler of events.get(msg.method)||[]) handler(msg.params,msg.sessionId);
  });
  ws.addEventListener('close',()=>{for(const task of pending.values()){clearTimeout(task.timer);task.reject(Error('DevTools 已断开'));}pending.clear();});
  return {ready, close:()=>ws.close(),on(method,fn){events.set(method,[...(events.get(method)||[]),fn]);},
    send(method,params={},sessionId){return new Promise((resolve,reject)=>{
      const id=++n, timer=setTimeout(()=>{pending.delete(id);reject(Error(`DevTools 超时：${method}`));},8000);
      pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,sessionId}));
    });}};
}

async function checkViewport(dev, config, address) {
  const {width,height,theme,touch} = config;
  const {port,ids,pc,paths} = address;
  const origin=`http://127.0.0.1:${port}`;
  const {browserContextId}=await dev.send('Target.createBrowserContext');
  try {
    const {targetId}=await dev.send('Target.createTarget',{url:'about:blank',browserContextId});
    const {sessionId}=await dev.send('Target.attachToTarget',{targetId,flatten:true});
    const send=(method,payload={})=>dev.send(method,payload,sessionId);
    const errors=[], apiErrors=[], pcRequests=[];
    dev.on('Runtime.exceptionThrown',(e,s)=>{if(s===sessionId) errors.push(e.exceptionDetails.exception?.description||e.exceptionDetails.text);});
    dev.on('Network.responseReceived',(e,s)=>{
      if(s!==sessionId)return;
      if(e.response.url.startsWith(origin+'/api/')&&e.response.status>=400) apiErrors.push([e.response.status,e.response.url]);
      if(e.response.url===origin+'/api/pc/sessions?limit=150') pcRequests.push(e.response.status);
    });
    await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:touch});
    await send('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:touch?5:1});
    await send('Page.addScriptToEvaluateOnNewDocument',{source:`localStorage.setItem('tailai_theme',${JSON.stringify(theme)});`});
    const ev=async fn=>{
      const out=await send('Runtime.evaluate',{expression:typeof fn==='function'?`(${fn})()`:fn,returnByValue:true,awaitPromise:true});
      if(out.exceptionDetails)throw Error(out.exceptionDetails.exception?.description||out.exceptionDetails.text);
      return out.result.value;
    };
    const query=(s, body)=>ev(`(()=>{const el=document.querySelector(${JSON.stringify(s)});return ${body};})()`);
    const text=s=>query(s,'el?.textContent.trim()');
    const attr=(s,k)=>query(s,`el?.getAttribute(${JSON.stringify(k)})`);
    const visible=s=>query(s,'Boolean(el?.getBoundingClientRect().width && el?.getBoundingClientRect().height)');
    const cloud=id=>`[data-tid="${ids[id]}"]`;
    const group=key=>`[data-toggle-folder="${key}"]`;
    const groups=()=>ev(()=>[...document.querySelectorAll('.folder-head .folder-title')].map(e=>e.textContent.trim()));
    const rows=()=>ev(()=>[...document.querySelectorAll('#threadList [data-tid]')].map(e=>e.dataset.tid));
    const waitVisible=s=>until(()=>visible(s),s);
    async function click(s) {
      const hit=()=>query(s,`(()=>{if(!el||el.disabled||!el.getClientRects().length)return null;
        el.scrollIntoView({block:'nearest',inline:'nearest'});const r=el.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;
        return el.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
      const point=await until(async()=>{
        const first=await hit(); if(!first)return null;
        await delay(35);
        const stable=await hit();
        return stable && Math.abs(stable.x-first.x)<.2 && Math.abs(stable.y-first.y)<.2 ? stable : null;
      },`可点击 ${s}`);
      const {x,y}=point;
      if(touch){
        await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
        await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      }else{
        await send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
        await send('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
        await send('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1});
      }
    }
    async function audit(label) {
      const result=await ev(async()=>{
        const selectors=['#sideFilterPopover','#sideFilterMain','#sideFilterChoices','.sheet-panel'];
        const edges=['left','top','right','bottom'];
        const deadline=performance.now()+3000;
        let previous, overlays;
        // 等浮层的入场动画结束，再用相邻两帧相同的边界做检查；不等待内部的无限转圈。
        for(;;){
          await new Promise(resolve=>requestAnimationFrame(resolve));
          overlays=selectors.map(s=>{
            const e=document.querySelector(s), r=e?.getBoundingClientRect();
            return r?.width&&r.height&&getComputedStyle(e).visibility==='visible' ? {e,r,s} : null;
          });
          const animating=overlays.some(o=>o?.e.getAnimations().some(a=>a.pending||a.playState==='running'||a.playState==='paused'));
          if(!animating&&previous&&overlays.every((o,i)=>{
            const p=previous[i];
            return o===p || (o&&p&&o.e===p.e&&edges.every(k=>o.r[k]===p.r[k]));
          }))break;
          if(performance.now()>=deadline)return {w:innerWidth,h:innerHeight,errors:['等待浮层动画结束和边界稳定超时']};
          previous=animating?null:overlays;
        }
        const w=innerWidth,h=innerHeight, errors=[];
        const has=e=>e?.getBoundingClientRect().width&&e?.getBoundingClientRect().height;
        if(document.documentElement.scrollWidth>w) errors.push(`根页面溢出：${document.documentElement.scrollWidth}>${w}`);
        for(const {s,e,r} of overlays.filter(Boolean)){
          if(r.left<-.5||r.top<-.5||r.right>w+.5||r.bottom>h+.5)errors.push(`边界越界 ${s} ${JSON.stringify(r.toJSON())}`);
          if(s==='#sideFilterChoices'&&e.classList.contains('is-inline')){
            const p=document.querySelector('#sideFilterMain').getBoundingClientRect();
            if(r.left<p.left||r.top<p.top||r.right>p.right||r.bottom>p.bottom)errors.push('内联子菜单被裁切');
          }
        }
        const setting=document.querySelector('#settingsPane [aria-label="侧栏默认分组"]');
        if(has(setting)){
          const r=setting.getBoundingClientRect(), p=setting.closest('#settingsPane').getBoundingClientRect();
          if(r.left<p.left||r.top<p.top||r.right>p.right||r.bottom>p.bottom)errors.push(`侧栏默认分组未完整显示在设置滚动区：${JSON.stringify(r.toJSON())}`);
        }
        for(const b of document.querySelectorAll('#sideFilterPopover button, .sheet-panel .history-actions button, .sheet-panel button[data-setting="sidebar_group_by"]')){
          if(!has(b)||b.disabled)continue;
          const r=b.getBoundingClientRect(),y=r.top+r.height/2;
          for(const x of [r.left+Math.min(5,r.width/4),r.left+r.width/2,r.right-Math.min(5,r.width/4)]){
            const hit=document.elementFromPoint(x,y);
            if(!b.contains(hit))errors.push(`点击被挡：${b.id||b.textContent} (${x}, ${y}) → ${hit?.id||hit?.className||hit?.tagName||'视口外'}`);
          }
        }
        for(const input of document.querySelectorAll('textarea,input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]),select')){
          if(has(input)&&parseFloat(getComputedStyle(input).fontSize)<16)errors.push(`输入字号不足 16px：${input.id||input.className}`);
        }
        return {w,h,errors};
      });
      assert.equal(result.w,width,label);assert.equal(result.h,height,label);
      assert.deepEqual(result.errors,[],label);
      assert.deepEqual(errors,[],label+' 页面错误');
    }
    async function openHistory(id,label) {
      await click(cloud(id)+' [data-history-menu]');await waitVisible('.sheet-panel');await audit(label);
    }
    async function checkReselect(row,label) {
      const closed=async()=>await attr('#toggleSidebarBtn','aria-expanded')==='false';
      await until(closed,`首次选择${label}后收起侧栏`);
      await click('#toggleSidebarBtn');
      assert.equal(await attr(row,'aria-current'),'true',`仍选中${label}`);
      await click(row);
      await until(closed,`再次点击当前${label}后收起侧栏`);
      await click('#toggleSidebarBtn');
    }
    async function open() { await click('#sideGroupModeBtn');await waitVisible('#sideFilterPopover');await audit('筛选主卡片'); }
    async function close() {
      await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await until(async()=>!await visible('#sideFilterPopover'),'Escape 关闭筛选');
      assert.equal(await attr('#sideGroupModeBtn','aria-expanded'),'false');
    }
    async function choose(kind,value,checked) {
      await open(); await click(kind==='group'?'#sideFilterGroup':'#sideFilterSort');
      await waitVisible('#sideFilterChoices');
      const sibling=await query('#sideFilterChoices','el.parentElement.id === "sideFilterPopover"');
      assert.equal(sibling,width>=820,'宽屏并排、手机内联');
      if(checked){
        assert.equal(await attr(`[data-side-option="${checked}"]`,'aria-pressed'),'true');
        assert.match(await text(`[data-side-option="${checked}"]`),/✓$/);
      }
      assert.deepEqual(await ev(()=>[...document.querySelectorAll('#sideFilterChoices button')].map(b=>b.dataset.sideOption)),
        kind==='group'?['project','repo','env','status','none']:['manual','updated','created']);
      await audit(`${kind} 子菜单`);await click(`[data-side-option="${value}"]`);
      await until(async()=>!await visible('#sideFilterPopover'),'选项关闭菜单');
      await audit(`选中 ${value}`);
    }
    await send('Page.navigate',{url:origin+'/'});
    await until(()=>query(cloud('running'),'Boolean(el)'),'真实启动接口已渲染会话',13000);
    assert.equal(await ev(()=>document.documentElement.dataset.theme),theme);
    assert.equal(await ev(()=>matchMedia('(pointer:coarse)').matches),touch);
    if(width<=860) await click('#toggleSidebarBtn');
    assert.equal(await text('#sideFolderHeading'),'项目');
    assert.equal(await text('#sideFilterSortValue'),'手动排序');
    assert.equal(await visible('#sideActiveFilterBar'),false);
    await audit('初始');
    await choose('group','project','project');
    for(const key of paths) assert.ok(await visible(group(key)),key);
    await click(group(paths[1]));
    assert.equal(await attr(group(paths[1]),'aria-expanded'),'false');
    assert.equal(await visible(group(paths[1])+' .folder-run-badge .spin-ring'),true);
    assert.equal(await visible(cloud('running')),false);
    await click(group(paths[1]));
    await choose('group','repo','project');
    assert.deepEqual(await groups(),['alpha','未关联仓库']);
    for(const name of ['older','running']) assert.equal(await query(cloud(name),`el.closest('.folder-group').querySelector('.folder-head').dataset.toggleFolder`),'repo:'+paths[0]);
    assert.equal(await attr(group('repo:'+paths[0]),'title'),paths[0]);
    await choose('group','env','repo');
    await waitVisible(`[data-pcsid="${pc}"]`);
    assert.deepEqual(await groups(),['云端常规目录','Worktree（分支工作树）','本机会话']);
    assert.equal(await query(cloud('running'),`el.closest('.folder-group').querySelector('.folder-head').dataset.toggleFolder`),'env:worktree');
    assert.deepEqual(pcRequests,[200],'环境分组静默拉取一次');
    await click(group('env:worktree'));
    assert.equal(await visible(group('env:worktree')+' .folder-run-badge .spin-ring'),true);
    await click(group('env:worktree'));
    const pcRow=`[data-pcsid="${pc}"]`;
    await click(pcRow);
    await until(()=>query(pcRow,'el?.getAttribute("aria-current")==="true"'),'环境组选择本机行');
    if(width<=860){
      await until(async()=> (await text('#chatStream'))?.includes('完成'),'本机模式 A 会话已加载');
      await checkReselect(pcRow,'本机会话');
    }
    if(await attr('#scopeCloudTab','aria-selected')!=='true')await click('#scopeCloudTab');
    await choose('group','status','env');
    assert.deepEqual(await groups(),['运行中','需处理','已完成','其他对话']);
    await click(group('status:done'));
    assert.equal(await visible(group('status:done')+' .folder-unread-badge'),true);
    await click(group('status:done'));
    await choose('group','none','status');
    assert.equal(await text('#sideFolderHeading'),'全部对话');
    assert.deepEqual(await groups(),[]);
    assert.equal(await query(cloud('child'),'el.style.marginInlineStart'),'10px');

    await choose('sort','manual','manual');assert.equal((await rows())[0],ids.older);
    await choose('sort','updated','manual');assert.equal((await rows())[0],ids.older);
    await choose('sort','created','updated');assert.equal((await rows())[0],ids.newer);
    await openHistory('newer','调序菜单');
    await click('#historyMoveDown');assert.equal(await text('#sideFilterSortValue'),'手动排序');assert.equal((await rows())[0],ids.older);
    await openHistory('newer','调序菜单');
    await click('#historyMoveUp');assert.equal((await rows())[0],ids.newer);

    await openHistory('inbox','归档菜单');
    assert.equal(await text('#historyArchive'),'归档');await click('#historyArchive');
    assert.ok(!(await rows()).includes(ids.inbox));
    await until(()=>ev(`fetch('/api/ui-prefs').then(r=>r.json()).then(o=>o.ui_prefs.archived_threads?.includes(${JSON.stringify(ids.inbox)}))`),'归档写入隔离 SQLite');
    await open();assert.equal(await attr('#sideArchivedOnly','aria-checked'),'false');await click('#sideArchivedOnly');
    assert.equal(await attr('#sideArchivedOnly','aria-checked'),'true');assert.deepEqual(await rows(),[ids.inbox]);
    assert.match(await text('#sideActiveFilterChips'),/仅已归档 1/);await audit('归档开关打开');await close();
    await openHistory('inbox','取消归档菜单');
    assert.equal(await text('#historyArchive'),'取消归档');await click('#historyArchive');
    assert.match(await text('#threadList'),/暂无已归档会话/);
    await open();await click('#sideArchivedOnly');await close();
    assert.ok((await rows()).includes(ids.inbox));assert.equal(await visible('#sideActiveFilterBar'),false);

    for(const [name,label,id] of [['running','运行中','running'],['inbox','需处理','inbox'],['done','已完成','done']]){
      await open();await click('#sideFilterAdvanced');await audit('高级');
      await click(`#${name}OnlyBtn`);
      assert.equal(await attr(`#${name}OnlyBtn`,'aria-pressed'),'true');
      assert.deepEqual(await rows(),[ids[id]]);
      assert.match(await text('#sideActiveFilterChips'),new RegExp(label+' 1'));
      await audit(label+' 已激活');await close();
      await click('#sideClearFilters');assert.equal(await visible('#sideActiveFilterBar'),false);
    }
    await click('#scopePcTab');await open();
    assert.equal(await query('#sideArchivedOnly','el.disabled'),true);assert.equal(await visible('#sideArchiveNote'),true);
    await click('#sideFilterAdvanced');assert.equal(await visible('#inboxOnlyBtn'),false);await audit('本机高级');await close();
    await click('#scopeCloudTab');
    await click('#sideSettingsBtn');await waitVisible('#settingsPane');await click('[data-settings-tab="general"]');
    assert.equal(await attr('#settingsPane','data-tab'),'general');
    assert.deepEqual(await ev(()=>[...document.querySelectorAll('[aria-label="侧栏默认分组"] button')].map(e=>e.textContent)),['项目','Repo','环境','状态','无']);
    // 窄屏设置区可滚动；先把整组控件滚入可视区，再检查边界和命中。
    await ev(()=>document.querySelector('[aria-label="侧栏默认分组"]').scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'}));
    assert.equal(await attr('[data-setting="sidebar_group_by"][data-value="none"]','aria-pressed'),'true');
    await audit('通用与外观');await click('[data-setting="sidebar_group_by"][data-value="project"]');
    assert.equal(await attr('[data-setting="sidebar_group_by"][data-value="project"]','aria-pressed'),'true');
    assert.equal(await text('#sideFolderHeading'),'项目');await audit('设置与侧栏同步');await click('#sheetCloseBtn');
    // 窄屏从侧栏进入设置时已自动收起侧栏与遮罩；关闭设置后验证遮罩未残留且顶栏侧栏按钮可直接点击。
    if(width<=860){assert.equal(await visible('#sidebarBackdrop'),false);await click('#toggleSidebarBtn');}
    await open();await click('#sideFolderHeading');assert.equal(await visible('#sideFilterPopover'),false);
    await open();await close();
    await until(async()=> (await (await fetch(origin+'/api/ui-prefs')).json()).ui_prefs.sidebar_group_by==='project','设置写入隔离 SQLite');
    if(width<=860){
      await click(cloud('done'));
      await until(async()=> (await text('#chatStream'))?.includes('正常完成'),'云端会话已加载');
      await checkReselect(cloud('done'),'云端会话');
    }
    assert.deepEqual(errors,[]);assert.deepEqual(apiErrors,[]);
    console.log(`${width}×${height} ${theme==='dark'?'深色':'浅色'}：真实点击、浮层和输入几何、0 横向溢出、0 页面异常通过`);
  } finally { await dev.send('Target.disposeBrowserContext',{browserContextId}); }
}

async function browser() {
  const chromium='/tmp/chromium';
  assert.ok(fs.existsSync(chromium),'/tmp/chromium 是该专项的必检项');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'tailai-sidebar-ui-'));
  let chrome, dev;
  try {
    const profile=path.join(temp,'chrome');fs.mkdirSync(profile);
    chrome=start(chromium,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
      '--no-first-run','--no-default-browser-check','--no-proxy-server','--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:['ignore','ignore','pipe'],detached:true});
    chrome.isBrowser=true;
    const debug=path.join(profile,'DevToolsActivePort');
    const [port,socket]=(await until(()=>fs.existsSync(debug)&&fs.readFileSync(debug,'utf8'),'Chromium DevTools')).trim().split('\n');
    dev=cdp(`ws://127.0.0.1:${port}${socket}`);await dev.ready;
    for(const [width,height,theme,touch] of [[1440,900,'light',false],[1440,900,'dark',false],[1024,768,'light',true],
      [820,1180,'light',true],[390,844,'light',true],[320,640,'light',true]]){
      const isolated=fs.mkdtempSync(path.join(temp,'service-'));
      fs.symlinkSync(path.join(root,'static'),path.join(isolated,'static'),'dir');
      const env={...process.env,HUB_APP_ROOT:isolated,HUB_RUNTIME_DIR:path.join(isolated,'runtime'),HUB_SLOT:'single',PYTHONDONTWRITEBYTECODE:'1'};
      delete env.TAILAI_ENGINE_ACCOUNTS;
      delete env.HUB_INSTANCE_ID;
      const svc=start(path.join(root,'.venv/bin/python'),['-c',fixture],{env,stdio:['ignore','ignore','pipe']});
      try {
        const file=path.join(isolated,'address.json');
        const addr=JSON.parse(await until(()=>fs.existsSync(file)&&fs.readFileSync(file,'utf8'),'隔离服务地址'));
        await until(async()=>{try{return (await fetch(`http://127.0.0.1:${addr.port}/api/health`)).ok;}catch{return false;}},'隔离服务健康检查');
        await checkViewport(dev,{width,height,theme,touch},addr);
      } catch(error) { throw Error(`${width}×${height} ${theme}：${error.stack}\n${svc.diag}`,{cause:error}); }
      finally {await stop(svc);fs.rmSync(isolated,{recursive:true,force:true});}
    }
  } finally { dev?.close();await stop(chrome);fs.rmSync(temp,{recursive:true,force:true}); }
}
logic();
browser().catch(error=>{console.error(error);process.exitCode=1;});
