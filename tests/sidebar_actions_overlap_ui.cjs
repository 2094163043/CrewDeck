'use strict';
// 侧栏操作区重叠回归：static/src 只读拼接 runtime.js + 内存接口桩 + Headless Chromium CDP。
// 不读取或改写 static/app.js；浏览器、临时 profile、HTTP 服务均在 finally 中回收。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const shotDir = path.join(root, 'backups/sidebar-actions-overlap-20261217/qa-shots');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const ws = '/data/apps/tail-ai-hub/workspaces/default';
const ts = 1796880000;
const threads = [
  {id:'run-selected', title:'TailAI 术语重命名管理', workspace_dir:ws, running:true, last_status:'running', last_started_at:ts-60, created_at:ts-600, updated_at:ts-30, message_count:8, engine:'codex', preferred_engine:'codex', preferred_model:'gpt-5.4'},
  {id:'long-title', title:'超长标题会话：TailAI 术语重命名管理与侧栏操作按钮几何回归验证，以及排队角标和省略号同时存在时的完整显示场景', workspace_dir:ws, running:false, last_status:'idle', created_at:ts-500, updated_at:ts-50, message_count:6, engine:'codex', preferred_engine:'codex', preferred_model:'gpt-5.4'},
  {id:'queued', title:'带两个排队任务的会话标题', workspace_dir:ws, running:true, queued_count:2, last_status:'running', last_started_at:ts-70, created_at:ts-400, updated_at:ts-40, message_count:4, engine:'codex', preferred_engine:'codex', preferred_model:'gpt-5.4'},
  {id:'manual-confirm', title:'已标待确认的会话', workspace_dir:ws, running:false, inbox_manual:true, last_status:'idle', created_at:ts-300, updated_at:ts-35, message_count:3, engine:'codex', preferred_engine:'codex', preferred_model:'gpt-5.4'},
  {id:'idle', title:'普通空闲会话', workspace_dir:ws, running:false, last_status:'idle', created_at:ts-200, updated_at:ts-20, message_count:2, engine:'codex', preferred_engine:'codex', preferred_model:'gpt-5.4'},
];
const messages = Array.from({length:4}, (_, i) => ({id:'m'+i, role:i%2?'assistant':'user', status:'done', engine:'codex', created_at:ts+i,
  content:i%2?'助手回复：侧栏操作区回归夹具。':'用户消息：验证聊天流与侧栏布局。'}));

// 动态读取构建脚本中的生产模块顺序，仅 90_events_init.js 的启动入口替换为验收探针。
const buildSource = fs.readFileSync(path.join(root, 'scripts/build_app_js.mjs'), 'utf8');
const moduleMatch = buildSource.match(/const modules = \[([\s\S]*?)\]\.map/);
assert.ok(moduleMatch, '未能在 scripts/build_app_js.mjs 中定位 modules 数组');
const moduleNames = (moduleMatch[1].match(/'([^']+)'/g) || []).map(text => text.slice(1, -1));
assert.ok(moduleNames.includes('90_events_init'), '模块清单不完整');
const runtime = "(() => {\n'use strict';\n" + moduleNames.map(name => {
  const source = fs.readFileSync(path.join(staticDir, 'src', name + '.js'), 'utf8');
  if (name !== '90_events_init') return source;
  assert.equal((source.match(/  init\(\);/g) || []).length, 1, '90_events_init.js 启动入口数量变化');
  return source.replace('  init();', `window.__probe = {state, getRenderThreads: () => renderThreads, syncSelectedRow,
  bindEvents, injectIcons, initUxEnhancements, initMotionCraft, renderStream};`);
}).join('') + '\n})();';

const mime = {'.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.svg':'image/svg+xml', '.png':'image/png', '.woff2':'font/woff2', '.webmanifest':'application/manifest+json', '.json':'application/json'};

function startServer() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type':mime['.js'], 'Cache-Control':'no-store'}).end('/* 验收禁用 SW。 */');
    if (pathname === '/runtime.js') return res.writeHead(200, {'Content-Type':mime['.js'], 'Cache-Control':'no-store'}).end(runtime);
    if (pathname === '/api/auth/status') return res.writeHead(200, {'Content-Type':mime['.json'], 'Cache-Control':'no-store'}).end(JSON.stringify({unlocked:true, has_password:false, username:'admin'}));
    if (pathname.startsWith('/api/')) return res.writeHead(200, {'Content-Type':mime['.json'], 'Cache-Control':'no-store'}).end('{}');
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end('not found');
    let bytes = fs.readFileSync(file);
    if (pathname === '/') {
      const html = bytes.toString('utf8');
      const scriptTag = /<script defer src="\/static\/app\.js[^"]*"><\/script>/;
      assert.ok(scriptTag.test(html), 'index.html 构建脚本标签已变化');
      bytes = Buffer.from(html.replace(scriptTag, `<script defer src="/runtime.js"></script><script>window.addEventListener("load",()=>{const t=window.__probe,s=t.state;document.documentElement.removeAttribute('data-auth-locked');
        s.threadHistoryEnabled=true;s.hasPasscode=false;s.authInfo={username:"admin"};s.engineAccounts={};s.customProviders=[];
        s.threads=${JSON.stringify(threads)};s.workspaces=[{path:${JSON.stringify(ws)},name:"验收目录"}];s.messages=${JSON.stringify(messages)};
        s.uiPrefs.sidebar_sort_by="manual";s.uiPrefs.sidebar_group_by="none";s.uiPrefs.sidebar_mode="flat";
        s.uiPrefs.sidebar_manual_order=${JSON.stringify(threads.map(t => t.id))};s.activeThreadId="run-selected";s.activeThread=s.threads[0];
        t.bindEvents();t.injectIcons();t.initUxEnhancements();t.initMotionCraft();t.getRenderThreads()();t.syncSelectedRow();t.renderStream();window.__probeReady=true;});</script>`));
    }
    res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control':'no-store'}).end(bytes);
  });
  server.on('upgrade', (req, socket) => {
    if (!req.headers['sec-websocket-key']) return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  return {server, close() {for (const socket of sockets) socket.destroy(); server.close(); server.closeAllConnections();}};
}

function connect(browser, onEvent) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const parts = (partial + chunk).split('\0'); partial = parts.pop();
    for (const text of parts) {
      let message;
      try {message = JSON.parse(text);} catch {continue;}
      onEvent?.(message);
      pending.get(message.id)?.(message);
    }
  });
  browser.stdio[4].on('error', () => {});
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => {pending.delete(id); reject(Error('CDP 超时：' + method));}, 10000);
    pending.set(id, message => {clearTimeout(timer); pending.delete(id); message.error ? reject(Error(method + ': ' + message.error.message)) : resolve(message.result);});
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(probe, label, runtimeErrors, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {const value = await probe(); if (value) return value;} catch (_) {}
    await pause(35);
  }
  throw Error('等待超时：' + label + (runtimeErrors.length ? '；页面错误：' + runtimeErrors.join(' | ') : ''));
}

function sampleRows() {
  const rect = el => {const r = el.getBoundingClientRect(); return {left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:r.width, height:r.height};};
  return [...document.querySelectorAll('#threadList [data-tid]')].map(row => {
    const top = row.querySelector('.thread-row-top'), title = row.querySelector('.thread-row-title');
    const actions = row.querySelector('.thread-actions'), badge = row.querySelector('.queue-badge');
    const buttons = [...actions.querySelectorAll('.thread-del')].filter(el => {
      const s = getComputedStyle(el), r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0 && r.width > 0 && r.height > 0;
    }).map(el => {
      const r = rect(el), hit = document.elementFromPoint(r.left + r.width/2, r.top + r.height/2);
      return {label:el.getAttribute('aria-label') || el.title || el.textContent.trim(), classes:el.className, rect:r,
        hit:!!hit && (hit === el || el.contains(hit)), hitTag:hit?.tagName || null, display:getComputedStyle(el).display, opacity:getComputedStyle(el).opacity};
    });
    const style = getComputedStyle(top);
    return {id:row.dataset.tid, row:rect(row), top:rect(top), title:rect(title), actions:rect(actions), badge:badge ? rect(badge) : null,
      buttons, titleOverflow:getComputedStyle(title).overflow, titleEllipsis:getComputedStyle(title).textOverflow,
      titleWhiteSpace:getComputedStyle(title).whiteSpace, titleMask:getComputedStyle(title).maskImage,
      webkitTitleMask:getComputedStyle(title).webkitMaskImage, queueFlex:badge ? getComputedStyle(badge).flex : null,
      actionsPosition:getComputedStyle(actions).position, actionsTransform:getComputedStyle(actions).transform,
      actionsOpacity:getComputedStyle(actions).opacity, actionsPointerEvents:getComputedStyle(actions).pointerEvents,
      actionsTransition:getComputedStyle(actions).transitionDuration, paddingEnd:style.paddingInlineEnd, topMinHeight:style.minHeight,
      active:row.classList.contains('is-active'), manual:!!row.querySelector('[data-manual-confirm].is-manual-confirm')};
  });
}

function verifyGeometry(rows, label, mode, report) {
  for (const row of rows) {
    assert.ok(row.title.width > 0, label + ' ' + row.id + ' 标题被完全压缩');
    assert.ok(row.title.right <= row.actions.left + 0.5, label + ' ' + row.id + ' 标题与操作区重叠：' + JSON.stringify({title:row.title, actions:row.actions}));
    if (row.badge) assert.ok(row.badge.right <= row.actions.left + 0.5, label + ' ' + row.id + ' queue-badge 与操作区重叠');
    assert.equal(row.titleOverflow, 'hidden'); assert.equal(row.titleEllipsis, 'ellipsis'); assert.equal(row.titleWhiteSpace, 'nowrap');
    assert.ok(['none', ''].includes(row.titleMask), label + ' ' + row.id + ' 残留标题 mask：' + row.titleMask);
    assert.equal(row.queueFlex, row.badge ? '0 0 auto' : null);
    for (let i = 1; i < row.buttons.length; i++) assert.ok(row.buttons[i-1].rect.right <= row.buttons[i].rect.left + 0.5, label + ' ' + row.id + ' 相邻按钮重叠');
    for (const button of row.buttons) assert.ok(button.hit, label + ' ' + row.id + ' 按钮中心被遮挡：' + button.label + ' -> ' + button.hitTag);
    if (mode === 'desktop') {
      assert.equal(row.buttons.length, 5, label + ' ' + row.id + ' 桌面按钮数量不是 5：' + row.buttons.map(b => b.label));
      assert.equal(row.actionsPosition, 'static'); assert.equal(row.actionsTransform, 'none'); assert.equal(row.actionsOpacity, '1');
      assert.ok(row.buttons.every(b => ['flex', 'inline-flex'].includes(b.display)), label + ' ' + row.id + ' 按钮显示模式异常：' + JSON.stringify(row.buttons.map(b => ({label:b.label, display:b.display}))));
      assert.ok(Math.max(...row.buttons.map(b => b.rect.top)) - Math.min(...row.buttons.map(b => b.rect.top)) <= 0.5, label + ' ' + row.id + ' 按钮换行');
      const confirm = row.buttons.find(b => b.classes.includes('is-manual-confirm'));
      if (confirm) assert.ok(confirm.rect.width >= 18 && confirm.rect.width <= 24, label + ' ' + row.id + ' 待确认旗帜按钮宽度异常：' + confirm.rect.width);
    } else {
      assert.equal(row.buttons.length, 1, label + ' ' + row.id + ' 触屏/窄桌面应仅显示 ⋯');
      assert.ok(row.buttons[0].classes.includes('history-more'));
      assert.equal(row.actionsPosition, 'absolute'); assert.equal(row.actionsOpacity, '1'); assert.equal(row.actionsPointerEvents, 'auto');
      const minHeight = mode === 'narrow-desktop' ? 20 : 30;
      assert.ok(row.buttons[0].rect.width >= 22 && row.buttons[0].rect.height >= minHeight, label + ' ' + row.id + ' ⋯ 点击热区不足：' + JSON.stringify({mode, rect:row.buttons[0].rect, minHeight}));
      assert.ok(parseFloat(row.paddingEnd) >= 34);
    }
  }
  report.rows.push({label, mode, rows});
}

function documentSidebarOverflow() {const el = document.querySelector('#sidebar'); return el.scrollWidth - el.clientWidth;}
function documentOverflow() {const el = document.documentElement; return el.scrollWidth - el.clientWidth;}

const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const views = [
  {name:'desktop-1440-light-hover', width:1440, height:900, theme:'light', touch:false, apple:false, target:'run-selected', mode:'desktop'},
  {name:'desktop-1440-dark-hover', width:1440, height:900, theme:'dark', touch:false, apple:false, target:'long-title', mode:'desktop'},
  {name:'ipad-landscape-1024x768', width:1024, height:768, theme:'light', touch:true, apple:true, target:'run-selected', mode:'touch'},
  {name:'ipad-portrait-768x1024', width:768, height:1024, theme:'light', touch:true, apple:true, target:'run-selected', mode:'touch'},
  {name:'mobile-390x844', width:390, height:844, theme:'dark', touch:true, apple:false, target:'run-selected', mode:'touch'},
];

async function main() {
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  const braces = (css.match(/\{/g) || []).length;
  assert.equal(braces, (css.match(/\}/g) || []).length, 'app.css 花括号不配对');
  assert.ok(css.includes('@media (min-width:761px) {\n.subagent-topo-workers'), 'iPad 子代理拓扑媒体查询被误收紧');
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  fs.mkdirSync(shotDir, {recursive:true});
  const fixture = startServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-actions-overlap-'));
  const report = {generatedAt:new Date().toISOString(), cssBraces:braces, tolerance:0.5, runtimeErrors:[], results:[], rows:[], passed:false};
  let browser, currentSession = null;
  try {
    fixture.server.listen(0, '127.0.0.1'); await once(fixture.server, 'listening');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2', '--remote-debugging-pipe', '--user-data-dir='+profile, 'about:blank'], {stdio:['ignore','ignore','ignore','pipe','pipe']});
    browser.on('error', () => {}); await once(browser, 'spawn');
    const dispatch = connect(browser, message => {
      if (!currentSession || message.sessionId !== currentSession) return;
      if (message.method === 'Runtime.exceptionThrown') report.runtimeErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
      else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') report.runtimeErrors.push(message.params.args.map(a => a.value ?? a.description ?? '').join(' '));
    });
    const openPage = async config => {
      report.runtimeErrors.length = 0;
      const {browserContextId} = await dispatch('Target.createBrowserContext');
      const {targetId} = await dispatch('Target.createTarget', {url:'about:blank', browserContextId});
      const {sessionId} = await dispatch('Target.attachToTarget', {targetId, flatten:true}); currentSession = sessionId;
      const send = (method, params={}) => dispatch(method, params, sessionId);
      const ev = async expression => {
        const out = await send('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
        if (out.exceptionDetails) throw Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
        return out.result.value;
      };
      const frames = () => ev('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
      await send('Network.setBypassServiceWorker', {bypass:true});
      await send('Emulation.setDeviceMetricsOverride', {width:config.width, height:config.height, deviceScaleFactor:2, mobile:config.touch});
      if (config.touch) await send('Emulation.setTouchEmulationEnabled', {enabled:true, maxTouchPoints:5});
      if (config.apple) await send('Emulation.setUserAgentOverride', {userAgent:MAC_UA, platform:'MacIntel'});
      await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme', value:config.theme || 'light'}, {name:'prefers-reduced-motion', value:'no-preference'}]});
      await send('Page.addScriptToEvaluateOnNewDocument', {source:`localStorage.clear();localStorage.setItem('tailai_theme',${JSON.stringify(config.theme || 'light')});localStorage.setItem('tailai_ui_prefs_v1',JSON.stringify({collapsed_folders:[],sidebar_group_by:'none',sidebar_mode:'flat',sidebar_sort_by:'manual',drawer_open:false,drawer_pinned:false}));localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'done',at:Date.now()}));`});
      await send('Page.navigate', {url:origin + '/?view=' + config.name});
      await until(() => ev("document.readyState==='complete'&&window.__probeReady&&document.querySelectorAll('#threadList [data-tid]').length===5"), config.name + ' 页面就绪', report.runtimeErrors)
        .catch(async error => {throw Error(error.message + '；诊断：' + await ev("JSON.stringify({ready:document.readyState,probeReady:window.__probeReady,hasProbe:!!window.__probe,rows:[...document.querySelectorAll('#threadList [data-tid]')].map(r=>r.dataset.tid),state:window.__probe?.state&&{scope:__probe.state.sideScope,threads:__probe.state.threads.length,group:__probe.state.uiPrefs.sidebar_group_by,mode:__probe.state.uiPrefs.sidebar_mode}})"));});
      assert.equal(await ev("matchMedia('(hover:hover)').matches"), !config.touch, config.name + ' hover 媒体查询仿真异常');
      assert.equal(await ev("matchMedia('(pointer:fine)').matches"), !config.touch, config.name + ' fine 指针媒体查询仿真异常');
      await ev(`document.documentElement.classList.${config.apple ? 'add' : 'remove'}('is-apple-touch')`);
      if (config.width <= 1024) await openSidebar(send, ev, config.touch);
      await until(() => ev("document.querySelector('#sidebar').getBoundingClientRect().left>=-0.5&&document.querySelector('[data-tid=run-selected]').classList.contains('is-active')"), config.name + ' 侧栏与选中态就绪', report.runtimeErrors);
      await frames();
      const rows = () => ev(`(${sampleRows})()`);
      const overflow = () => ev(`({sidebar:(${documentSidebarOverflow})(),document:(${documentOverflow})()})`);
      const pointFor = selector => ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'nearest',inline:'nearest'});const r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
      const hover = async selector => {const point = await pointFor(selector); await send('Input.dispatchMouseEvent', {type:'mouseMoved', ...point}); await pause(180); await frames();};
      const park = async () => {await send('Input.dispatchMouseEvent', {type:'mouseMoved', x:0, y:0}); await pause(180); await frames();};
      const close = async () => {await dispatch('Target.disposeBrowserContext', {browserContextId}); currentSession = null;};
      return {send, ev, frames, rows, overflow, pointFor, hover, park, close};
    };
    const capture = async (page, name, crop=false) => {
      let clip;
      if (crop) clip = await page.ev("(()=>{const s=document.querySelector('#sidebar').getBoundingClientRect(),r=document.querySelector('[data-tid=run-selected]').getBoundingClientRect();return {x:Math.max(0,s.left+4),y:Math.max(0,r.top-18),width:Math.max(1,s.width-8),height:r.height+36,scale:3};})()");
      const shot = await page.send('Page.captureScreenshot', {format:'png', fromSurface:true, captureBeyondViewport:false, ...(crop ? {clip} : {})});
      const file = path.join(shotDir, name + '.png'); fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      assert.ok(fs.statSync(file).size > 10000, '截图无效：' + file); return file;
    };
    for (const view of views) {
      const page = await openPage(view);
      try {
        assert.equal(await page.ev("matchMedia('(pointer:coarse)').matches"), view.touch, view.name + ' coarse 指针仿真异常');
        assert.ok(await page.ev("document.querySelector('[data-tid=queued] .queue-badge').textContent.includes('2')"), '排队角标夹具未生效');
        assert.ok(await page.ev("document.querySelector('[data-tid=manual-confirm] [data-manual-confirm]').classList.contains('is-manual-confirm')"), '待确认夹具未生效');
        const selector = `[data-tid="${view.target}"]`;
        const initialOverflow = await page.overflow();
        assert.ok(initialOverflow.sidebar <= 0 && initialOverflow.document <= 0, view.name + ' 横向溢出：' + JSON.stringify(initialOverflow));
        let result = {name:view.name, width:view.width, height:view.height, theme:view.theme, mode:view.mode, overflow:initialOverflow,
          coarse:await page.ev("matchMedia('(pointer:coarse)').matches"), appleTouch:await page.ev("document.documentElement.classList.contains('is-apple-touch')")};
        if (view.mode === 'touch') {
          verifyGeometry(await page.rows(), view.name + ' 触屏常显', view.mode, report);
        } else {
          await page.ev('document.activeElement?.blur()');
          await page.park();
          const initial = (await page.rows()).find(r => r.id === view.target);
          assert.equal(initial.actionsPosition, 'absolute'); assert.equal(initial.actionsOpacity, '0'); assert.equal(initial.actionsPointerEvents, 'none');
          assert.equal(initial.actionsTransition, '0s');
          await page.hover('[data-tid="queued"] [data-archive-tid]');
          const queuedHovered = (await page.rows()).find(r => r.id === 'queued');
          assert.ok(queuedHovered.badge && queuedHovered.badge.right <= queuedHovered.actions.left + 0.5, view.name + ' queued 悬停时 queue-badge 与操作区重叠：' + JSON.stringify({badge:queuedHovered.badge, actions:queuedHovered.actions}));
          const beforeHeight = initial.row.height;
          await page.hover(selector + ' [data-archive-tid]');
          const hovered = (await page.rows()).find(r => r.id === view.target);
          verifyGeometry([hovered], view.name + ' 真实鼠标悬停', view.mode, report);
          assert.equal(hovered.active, view.target === 'run-selected', '选中态被破坏');
          const afterHeight = hovered.row.height;
          assert.ok(Math.abs(afterHeight - beforeHeight) <= 0.5, view.name + ' 悬停行高抖动：' + beforeHeight + ' -> ' + afterHeight);
          await page.park();
          await page.ev(`document.querySelector('${selector} [data-history-menu]').focus()`); await pause(180); await page.frames();
          const focused = (await page.rows()).find(r => r.id === view.target);
          verifyGeometry([focused], view.name + ' focus-within', view.mode, report);
          const focusedHeight = focused.row.height;
          assert.ok(Math.abs(focusedHeight - beforeHeight) <= 0.5, view.name + ' 聚焦行高抖动');
          await page.ev('document.activeElement.blur()');
          await page.hover(selector + ' [data-archive-tid]');
          Object.assign(result, {hoverTarget:view.target + ' [data-archive-tid]', beforeHeight, afterHeight, heightDelta:Math.abs(afterHeight-beforeHeight), focusedHeightDelta:Math.abs(focusedHeight-beforeHeight)});
        }
        result.screenshot = await capture(page, view.name);
        if (view.name === 'desktop-1440-light-hover') result.crop = await capture(page, view.name + '-crop', true);
        const finalOverflow = await page.overflow();
        assert.ok(finalOverflow.sidebar <= 0 && finalOverflow.document <= 0, view.name + ' 最终横向溢出');
        assert.deepEqual(report.runtimeErrors, [], view.name + ' console/page 错误：' + report.runtimeErrors.join(' | '));
        report.results.push(result);
        console.log('通过 ' + view.name + ' ' + view.width + '×' + view.height + ' @2x；标题/角标/按钮零重叠，命中与溢出检查通过');
      } finally {await page.close();}
    }
    // <=640px 桌面鼠标保留 absolute + 36px 预留，仅 ⋯；641~760px 桌面鼠标走 5 按钮 flex 占位。
    for (const width of [480, 640, 641, 760]) {
      const page = await openPage({name:'desktop-'+width, width, height:900, theme:'light', touch:false, apple:false});
      try {
        const row = (await page.rows()).find(r => r.id === 'long-title');
        assert.equal(row.actionsPosition, 'absolute', width + 'px 常态操作区应绝对定位');
        await page.hover('[data-tid="long-title"] [data-history-menu]');
        const hovered = (await page.rows()).find(r => r.id === 'long-title');
        verifyGeometry([hovered], 'desktop-' + width + '-hover', width <= 640 ? 'narrow-desktop' : 'desktop', report);
        const o = await page.overflow(); assert.ok(o.sidebar <= 0 && o.document <= 0, width + 'px 横向溢出：' + JSON.stringify(o));
        assert.deepEqual(report.runtimeErrors, [], width + 'px 页面错误');
        console.log('通过 desktop-' + width + 'px：' + (width <= 640 ? '仅 ⋯ 绝对定位' : '5 按钮 flex 占位') + '、零重叠、零横向溢出');
      } finally {await page.close();}
    }
    report.passed = true;
  } finally {
    currentSession = null;
    try {
      if (browser?.pid && browser.exitCode === null && !browser.signalCode) {const stopped = once(browser, 'close'); browser.kill('SIGKILL'); await stopped;}
    } finally {
      fixture.close(); fs.rmSync(profile, {recursive:true, force:true, maxRetries:3});
      report.finishedAt = new Date().toISOString();
      fs.writeFileSync(path.join(shotDir, 'qa-report.json'), JSON.stringify(report, null, 2) + '\n');
    }
  }
  console.log('侧栏操作区四端与窄桌面回归全部通过；截图/报告：' + shotDir);
}

async function openSidebar(send, ev, touch) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const state = await ev("(()=>{const s=document.querySelector('#sidebar');return {open:s.classList.contains('is-mobile-open'),left:s.getBoundingClientRect().left};})()");
    if (state.left >= -0.5) {await pause(180); if (await ev("document.querySelector('#sidebar').getBoundingClientRect().left>=-0.5")) return;}
    const point = await ev("(()=>{const r=document.querySelector('#toggleSidebarBtn').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
    if (touch) {
      await send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[point]});
      await send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
    } else {
      await send('Input.dispatchMouseEvent', {type:'mouseMoved', ...point});
      await send('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', clickCount:1});
      await send('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', clickCount:1});
    }
    await pause(220);
  }
  throw Error('侧栏抽屉展开超时');
}

main().catch(error => {console.error(error.stack || error.message); process.exitCode = 1;});
