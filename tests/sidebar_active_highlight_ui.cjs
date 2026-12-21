'use strict';
// 侧栏当前对话高亮：真实静态产物 + 只读夹具 + CDP 四端高清实拍。
// 不启动业务服务、不写磁盘业务文件；Chromium 与 HTTP server 均在 finally 中回收。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');

const staticDir = path.resolve(__dirname, '../static');
const shotDir = '/tmp/sidebar-active-verify';
const wsOpen = '/data/apps/tail-ai-hub/workspaces/default';
const wsCollapsed = '/data/apps/tail-ai-hub/workspaces/archive';
const ts = 1796880000;
const threads = [
  { id: 'run-selected', title: '正在运行的选中对话', workspace_dir: wsOpen, running: true, last_status: 'running', last_started_at: ts - 60, created_at: ts - 600, updated_at: ts - 30, engine: 'codex', preferred_engine: 'codex', preferred_model: 'gpt-5.4' },
  { id: 'cloud-normal', title: '普通云端选中对话', workspace_dir: wsOpen, running: false, last_status: 'idle', created_at: ts - 500, updated_at: ts - 50, engine: 'codex', preferred_engine: 'codex', preferred_model: 'gpt-5.4' },
  { id: 'run-other', title: '未选中的运行对话', workspace_dir: wsOpen, running: true, awaiting_input: true, pending_question_count: 1, last_status: 'running', last_started_at: ts - 90, created_at: ts - 400, updated_at: ts - 60, engine: 'codex', preferred_engine: 'codex', preferred_model: 'gpt-5.4' },
  { id: 'cloud-peer', title: '普通未选中对话', workspace_dir: wsOpen, running: false, last_status: 'idle', created_at: ts - 300, updated_at: ts - 40, engine: 'codex', preferred_engine: 'codex', preferred_model: 'gpt-5.4' },
  { id: 'collapsed-active', title: '折叠组当前对话', workspace_dir: wsCollapsed, running: false, last_status: 'idle', created_at: ts - 200, updated_at: ts - 35, engine: 'codex', preferred_engine: 'codex', preferred_model: 'gpt-5.4' },
  { id: 'collapsed-hidden', title: '折叠组隐藏对话', workspace_dir: wsCollapsed, running: false, last_status: 'idle', created_at: ts - 100, updated_at: ts - 10, engine: 'codex', preferred_engine: 'codex', preferred_model: 'gpt-5.4' },
];
const liveProgress = { phase: 'tools', tokens: 1330000, elapsed_ms: 612000, started_at_ms: Date.now() - 612000, main_tokens: 1300000, subagent_tokens: 30000, subagent_count: 2 };
threads[0].live_progress = liveProgress;
threads[2].live_progress = { ...liveProgress, phase: 'awaiting' };
const local = {
  id: 'local-selected', title: '本机会话：侧栏检查', host_id: 'localhost', workspace_dir: wsOpen,
  engine: 'codex', running: false, message_count: 8, last_status: 'idle',
  created_at: ts - 300, updated_at: ts - 20,
};
const bootstrap = {
  threads, workspaces: [{ path: wsOpen, name: 'default' }, { path: wsCollapsed, name: 'archive' }],
  engines: [{ id: 'codex', name: 'Codex', models: ['gpt-5.4'], default_model: 'gpt-5.4' }],
  exits: [], context_windows: {}, engine_accounts: {}, gateway_bindings: {},
  thread_history_enabled: true, slash_capabilities: {}, ui_prefs: {},
  pc_status: { hosts: [], sessions: [local], session_count: 1, sessions_deferred: false, sessions_loaded: true },
  dots_enabled: false, dots_summary: {}, auth: { access_mode: 'private', has_password: false, username: 'admin' },
  peer: { ip: '127.0.0.1', node: '本机', user: 'admin' }, has_passcode: false,
};
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

function startServer() {
  // 仅在内存中暴露只读验收钩子，磁盘 static/app.js 保持构建原样。
  const app = fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8')
    .replace('  init();', '  Object.assign(globalThis,{state,renderThreads,applyThreadEvent,runText});\n  init();');
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const json = value => res.writeHead(200, { 'Content-Type': mime['.json'], 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/threads') return json({ threads });
    if (pathname === '/api/pc/sessions') return json({ sessions: [local], session_count: 1 });
    if (/^\/api\/(?:threads|pc\/sessions)\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').pop());
      const pc = pathname.startsWith('/api/pc/');
      const thread = (pc ? [local] : threads).find(row => row.id === id);
      return json(pc ? { session: thread, messages: [] } : { thread, messages: [] });
    }
    if (pathname === '/api/ui-prefs') return json({ ui_prefs: {} });
    if (pathname === '/api/inbox') return json({ items: [], counts: { all: 0 } });
    if (pathname === '/api/auth/status') return json(bootstrap.auth);
    if (pathname.startsWith('/api/')) return json({});
    if (pathname === '/sw.js') return res.writeHead(200, { 'Content-Type': mime['.js'] }).end('/* 验收禁用 SW。 */');
    if (pathname === '/static/app.js') return res.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' }).end(app);
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end('not found');
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(fs.readFileSync(file));
  });
  server.on('upgrade', (req, socket) => {
    if (!req.headers['sec-websocket-key']) return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  return {
    server,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const parts = (partial + chunk).split('\0');
    partial = parts.pop();
    for (const text of parts) {
      let message;
      try { message = JSON.parse(text); } catch { continue; }
      onEvent?.(message);
      pending.get(message.id)?.(message);
    }
  });
  browser.stdio[4].on('error', () => {});
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error('CDP 超时：' + method)); }, 12000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

async function until(probe, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { const value = await probe(); if (value) return value; } catch (_) {}
    await pause(40);
  }
  throw Error('等待超时：' + label);
}

// 选中样式采样：颜色、边框、竖条、标题字重、几何与横向溢出。
const sampleRow = selector => {
  const row = document.querySelector(selector);
  if (!row) return null;
  const css = getComputedStyle(row), before = getComputedStyle(row, '::before');
  // Canvas 由 Chromium 原生归一化 CSS Color 4，避免手写 oklab/oklch/srgb 解析偏差。
  const toRgba = cssColor => {
    const canvas = document.createElement('canvas'); canvas.width = 1; canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = cssColor; ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  };
  const title = row.querySelector('.thread-row-title'), rect = row.getBoundingClientRect();
  const titleRect = title?.getBoundingClientRect();
  const sub = row.querySelector('.thread-row-sub'), time = row.querySelector('.thread-time');
  return {
    active: row.classList.contains('is-active'), aria: row.getAttribute('aria-current'),
    running: row.classList.contains('is-running-row'), collapsed: row.classList.contains('is-collapsed-active'),
    background: toRgba(css.backgroundColor), border: toRgba(css.borderTopColor), borderAlpha: toRgba(css.borderTopColor)[3] / 255, borderWidth: css.borderTopWidth,
    shadow: css.boxShadow, color: toRgba(css.color), radius: css.borderRadius,
    titleWeight: title ? getComputedStyle(title).fontWeight : null,
    titleColor: title ? toRgba(getComputedStyle(title).color) : null,
    titleX: titleRect?.left, titleWidth: titleRect?.width, rowX: rect.left,
    iconLeft: [...row.querySelectorAll('.thread-row-top > .thread-state-ic, .thread-row-top > .pc-row-ic, .thread-row-top > .side-ic, .pc-row-top > .thread-state-ic, .pc-row-top > .pc-row-ic')].find(el => el.getBoundingClientRect().width > 0)?.getBoundingClientRect().left ?? null,
    brandSvg: row.querySelector('.pc-row-ic svg')?.innerHTML ?? null,
    brandColor: (() => { const mark = row.querySelector('.pc-row-ic svg [stroke]:not([stroke="none"]), .pc-row-ic svg [fill]:not([fill="none"])'); return mark ? toRgba(getComputedStyle(mark).stroke !== 'none' ? getComputedStyle(mark).stroke : getComputedStyle(mark).fill) : null; })(),
    paddingLeft: css.paddingLeft, paddingRight: css.paddingRight,
    subColor: sub ? toRgba(getComputedStyle(sub).color) : null,
    timeColor: time ? toRgba(getComputedStyle(time).color) : null,
    before: { content: before.content, width: parseFloat(before.width), left: before.left, radius: before.borderRadius, background: toRgba(before.backgroundColor), opacity: before.opacity, position: before.position },
    outline: css.outlineStyle, outlineWidth: css.outlineWidth,
    accentRgb: (()=>{const el=document.createElement('span');el.style.color='var(--accent)';document.body.append(el);const value=toRgba(getComputedStyle(el).color);el.remove();return value})(),
    sidebarBackground: toRgba(getComputedStyle(document.querySelector('#sidebar')).backgroundColor),
    sidebarOverflow: document.querySelector('#sidebar').scrollWidth - document.querySelector('#sidebar').clientWidth,
    listOverflow: document.querySelector('#threadList').scrollWidth - document.querySelector('#threadList').clientWidth,
  };
};

function rgb(value) {
  if (Array.isArray(value)) return value.slice(0, 3);
  const text = String(value);
  const nums = text.match(/[\d.]+/g)?.map(Number) || [];
  return (text.startsWith('color(srgb') ? nums.slice(0, 3).map(v => v * 255) : nums.slice(0, 3));
}
function colorDistance(a, b) {
  const x = rgb(a), y = rgb(b);
  return Math.sqrt(x.reduce((sum, v, i) => sum + (v - y[i]) ** 2, 0));
}
function assertSelected(row, label) {
  assert.ok(row.active && row.aria === 'true', label + ' 缺少 is-active/aria-current');
  assert.ok(colorDistance(row.background, row.sidebarBackground) >= 25, label + ' 选中底色与侧栏对比不足：' + row.background);
  assert.ok(colorDistance(row.background, row.accentRgb) < colorDistance(row.sidebarBackground, row.accentRgb), label + ' 选中底色未比侧栏更靠近主题主色：' + row.background);
  assert.ok(row.borderAlpha >= 0.15 && colorDistance(row.border, [0, 0, 0, 0]) > 15 && row.borderWidth === '1px', label + ' 缺少清晰 1px 边框：' + JSON.stringify(row.border));
  assert.ok(colorDistance(row.border, row.accentRgb) < 90, label + ' 选中边框未贴近主题主色：' + row.border);
  assert.equal(row.before.content, '""', label + ' 缺少独立竖条');
  assert.equal(row.before.position, 'absolute', label + ' 竖条非独立定位');
  assert.ok(Math.abs(row.before.width - 3) < 0.1, label + ' 竖条宽度不是 3px：' + row.before.width);
  assert.equal(row.before.left, '2px', label + ' 竖条未贴圆角直边内侧');
  assert.ok(row.iconLeft !== null && row.iconLeft - (row.rowX + 1 + 2 + 3) >= 4.5, label + ' 竖条与行首图标呼吸间距不足 5px');
  assert.ok(parseFloat(row.before.radius) >= 1.5, label + ' 竖条不是圆角胶囊');
  assert.equal(row.before.opacity, '1', label + ' 竖条透明度不足');
  assert.ok(colorDistance(row.before.background, row.accentRgb) < 2, label + ' 竖条未使用主题主色：' + row.before.background + '/' + row.accentRgb);
  assert.ok(Number(row.titleWeight) >= 600, label + ' 标题未加粗：' + row.titleWeight);
  assert.ok(colorDistance(row.titleColor, row.background) > 55, label + ' 标题对比不足');
  assert.ok(colorDistance(row.subColor, row.background) > 35, label + ' 副信息对比不足');
  assert.ok(colorDistance(row.timeColor, row.background) > 35, label + ' 时间对比不足');
  assert.ok(!/inset\s+[2-9]\s*px\s+0/.test(row.shadow), label + ' 残留贴边 inset 月牙阴影');
  assert.ok(row.sidebarOverflow <= 1 && row.listOverflow <= 1, label + ' 侧栏横向溢出');
}

async function verify(browser, origin) {
  const runtimeErrors = [];
  const call = connect(browser, message => {
    if (message.method === 'Runtime.exceptionThrown') runtimeErrors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'pageerror');
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') runtimeErrors.push(message.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  });
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const dev = (method, params = {}) => call(method, params, sessionId);
  const evaluate = async expression => {
    const result = await dev('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  const read = selector => evaluate(`(${sampleRow})(${JSON.stringify(selector)})`);
  const twoFrames = () => evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  const ensureSidebar = async () => {
    const mobile = await evaluate('window.innerWidth <= 1024');
    if (mobile) {
      const deadline = Date.now() + 10000;
      let lastTap = 0;
      while (Date.now() < deadline) {
        const current = await evaluate("(()=>{const s=document.querySelector('#sidebar');return {open:s.classList.contains('is-mobile-open'),left:s.getBoundingClientRect().left}})()");
        // 选中会话的异步处理器可能稍后才收起侧栏；打开态需稳定，期间关闭则重新真实触控打开。
        if (current.open && current.left >= -0.5) {
          await pause(260);
          const stable = await evaluate("(()=>{const s=document.querySelector('#sidebar');return s.classList.contains('is-mobile-open')&&s.getBoundingClientRect().left>=-0.5})()");
          if (stable) break;
          continue;
        }
        if (!current.open && Date.now() - lastTap >= 300) {
          const point = await evaluate("(()=>{const r=document.querySelector('#toggleSidebarBtn').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
          for (const type of ['touchStart', 'touchEnd']) await dev('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchStart' ? [point] : [] });
          lastTap = Date.now();
        }
        await pause(40);
      }
      const settled = await evaluate("(()=>{const s=document.querySelector('#sidebar');return s.classList.contains('is-mobile-open')&&s.getBoundingClientRect().left>=-0.5})()");
      assert.ok(settled, '侧栏完全归位');
    } else {
      await until(() => evaluate("document.querySelector('#sidebar').getBoundingClientRect().left >= -0.5"), '侧栏完全归位');
    }
    await pause(260);
  };
  const clickRow = async (selector, touch) => {
    const point = await until(async () => {
      const value = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`);
      return value;
    }, selector + ' 可点击');
    if (touch) {
      await dev('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await dev('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      for (const type of ['mousePressed', 'mouseReleased']) await dev('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  };
  const hover = async selector => {
    const { root } = await dev('DOM.getDocument');
    const { nodeId } = await dev('DOM.querySelector', { nodeId: root.nodeId, selector });
    assert.ok(nodeId, 'hover 节点缺失');
    await dev('CSS.enable');
    await dev('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
    await pause(240);
    const row = await read(selector);
    await dev('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
    return row;
  };
  const clean = async label => {
    const captured = await evaluate('({console:window.__sidebarConsoleErrors||[],page:window.__sidebarPageErrors||[]})');
    assert.deepEqual(captured.console, [], label + ' console.error：' + captured.console.join(' | '));
    assert.deepEqual(captured.page, [], label + ' pageerror：' + captured.page.join(' | '));
    assert.deepEqual(runtimeErrors, [], label + ' Chromium 错误：' + runtimeErrors.join(' | '));
  };
  fs.mkdirSync(shotDir, { recursive: true });
  const views = [
    { name: 'desktop_light', width: 1440, height: 900, theme: 'light' },
    { name: 'desktop_dark', width: 1440, height: 900, theme: 'dark' },
    { name: 'ipad_light', width: 768, height: 1024, theme: 'light' },
    { name: 'mobile_dark', width: 390, height: 844, theme: 'dark' },
  ];
  try {
    await dev('Page.enable'); await dev('Runtime.enable');
    await dev('Network.enable');
    await dev('Network.setBypassServiceWorker', { bypass: true });
    for (const view of views) {
      runtimeErrors.length = 0;
      const touch = view.width <= 1024;
      await dev('Emulation.setDeviceMetricsOverride', { width: view.width, height: view.height, deviceScaleFactor: 2, mobile: touch });
      await dev('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
      await dev('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: view.theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
      await dev('Page.addScriptToEvaluateOnNewDocument', { source: `(()=>{
        window.__sidebarConsoleErrors=[];window.__sidebarPageErrors=[];
        const err=console.error.bind(console);console.error=(...a)=>{window.__sidebarConsoleErrors.push(a.map(String).join(' '));err(...a)};
        addEventListener('error',e=>window.__sidebarPageErrors.push(e.message||String(e.error)));
        addEventListener('unhandledrejection',e=>window.__sidebarPageErrors.push('unhandledrejection: '+(e.reason?.message||e.reason)));
        localStorage.clear();localStorage.setItem('tailai_theme',${JSON.stringify(view.theme)});
        localStorage.setItem('tailai_ui_prefs_v1',JSON.stringify({collapsed_folders:[${JSON.stringify(wsCollapsed)}],sidebar_group_by:'project',drawer_open:false,drawer_pinned:false}));
        localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'done',at:Date.now()}));
      })();` });
      await dev('Page.navigate', { url: origin + '/?view=' + view.name });
      await until(() => evaluate("document.readyState==='complete'&&window.state&&document.querySelectorAll('#threadList .folder-group').length===2"), view.name + ' bootstrap/侧栏未就绪');
      await ensureSidebar();
      await evaluate(`(()=>{state.activeThreadId='run-selected';state.activePcSessionId=null;state.sideScope='cloud';renderThreads()})()`);
      await twoFrames();
      const runSelector = '[data-tid="run-selected"]';
      const normalSelector = '[data-tid="cloud-normal"]';
      const otherSelector = '[data-tid="run-other"]';
      const peerSelector = '[data-tid="cloud-peer"]';
      const collapsedSelector = '[data-tid="collapsed-active"]';
      const collapsedFolderSelector = `.folder-head[data-toggle-folder=${JSON.stringify(wsCollapsed)}]`;
      const running = await read(runSelector);
      assert.ok(running, view.name + ' 运行中选中行缺失：' + await evaluate("JSON.stringify({scope:state.sideScope,active:state.activeThreadId,threads:state.threads.map(t=>t.id),rows:[...document.querySelectorAll('#threadList .thread-row')].map(r=>r.dataset.tid||r.dataset.pcsid),errors:window.__sidebarConsoleErrors})"));
      assertSelected(running, view.name + ' 运行中选中');
      assert.ok(running.running, view.name + ' 运行夹具未生效');
      const other = await read(otherSelector);
      const peer = await read(peerSelector);
      assert.ok(peer && !peer.active && !peer.running && peer.before.width < 3, view.name + ' 展开组普通未选中对照行缺失');
      assert.ok(!other.active && other.running && other.before.width < 3 && colorDistance(other.background, running.background) > 25, view.name + ' 未选中运行行与选中运行行混淆');
      assert.ok(running.brandColor && colorDistance(running.brandColor, other.brandColor) === 0 && running.brandSvg === other.brandSvg, view.name + ' 选中态篡改了引擎品牌图标色彩/结构：' + JSON.stringify({ running: { color: running.brandColor, svg: running.brandSvg }, other: { color: other.brandColor, svg: other.brandSvg } }));
      // live_progress 快照必须初始化主/子拆分与计时；待回答仅保留一个黄色徽章。
      const liveState = await evaluate(`(()=>{const p=state.liveProgress.get('run-selected');const row=document.querySelector('[data-tid="run-other"]');const pill=row.querySelector('.run-live-pill');const text=pill.querySelector('[data-run-clock-text]');const sub=row.querySelector('.thread-row-sub');const r=row.getBoundingClientRect(),s=sub.getBoundingClientRect(),pRect=pill.getBoundingClientRect();return {progress:p&&{phase:p.phase,mainTokens:p.mainTokens,subagentTokens:p.subagentTokens,subagentCount:p.subagentCount,tokens:p.tokens},waitingCount:row.textContent.match(/待回答/g)?.length||0,compact:text.textContent,omit:pill.dataset.omitPhase,pulse:!!pill.querySelector('.run-pulse-dot'),yellow:!!row.querySelector('.iq-status-pill-sm'),title:pill.title,subRight:s.right,rowRight:r.right,pillRight:pRect.right,height:s.height,numeric:getComputedStyle(sub).fontVariantNumeric}})()`);
      assert.deepEqual(liveState.progress, {phase:'tools',mainTokens:1300000,subagentTokens:30000,subagentCount:2,tokens:1330000}, view.name + ' live_progress 快照未初始化');
      assert.equal(liveState.waitingCount,1,view.name+' 待回答徽章重复');
      assert.equal(liveState.yellow,true,view.name+' 黄色待回答徽章缺失');
      assert.equal(liveState.omit,'1'); assert.equal(liveState.pulse,false);
      assert.match(liveState.compact,/^\d+[mh] \d+s · ≈1\.33M$/);
      assert.match(liveState.title,/主代理 1\.30M tok \+ 子代理 30\.0k tok（2 个）/);
      assert.ok(liveState.pillRight<=liveState.rowRight+0.5&&liveState.subRight<=liveState.rowRight+0.5,view.name+' 待回答计时/token 右侧裁切：'+JSON.stringify(liveState));
      assert.equal(liveState.height,16,view.name+' 侧栏次行行高变化');
      assert.match(liveState.numeric,/tabular-nums/);
      const phases = await evaluate(`(()=>{const p=state.liveProgress.get('run-selected');return ['thinking','tools','answer','connecting','awaiting'].map(phase=>{p.phase=phase;return runText('run-selected',${ts * 1000})})})()`);
      for(const [index,label] of ['思考中','工具中','回复中','连接中','待回答'].entries()) assert.ok(phases[index].startsWith(label+' · '),view.name+' 阶段短词错误：'+phases[index]);
      // 契约：较新 thread_progress 后，renderThreads() 不得被旧 live_progress 快照回退。
      const progressRegression = await evaluate(`(()=>{
        const thread=state.threads.find(item=>item.id==='run-selected');
        const priorActive=state.activeThread,oldStartedAtMs=${(ts - 60) * 1000};
        const readProgress=()=>{const p=state.liveProgress.get('run-selected');return p&&{phase:p.phase,tokens:p.tokens,mainTokens:p.mainTokens,subagentTokens:p.subagentTokens,subagentCount:p.subagentCount,startedAtMs:p.startedAtMs,updatedAtMs:p.updatedAtMs,source:p.source}};
        thread.live_progress={phase:'thinking',tokens:50000,main_tokens:40000,subagent_tokens:10000,subagent_count:1,cost_usd:0.01,started_at_ms:oldStartedAtMs,elapsed_ms:60000};
        state.activeThread={...thread,live_progress:{...thread.live_progress}};
        state.liveProgress.delete('run-selected');
        renderThreads(new Set(['run-selected']));
        const mountedText=document.querySelector('[data-tid="run-selected"] [data-run-clock-text]').textContent;
        applyThreadEvent({type:'thread_progress',thread_id:'run-selected',phase:'tools',tokens:280000,main_tokens:80000,subagent_tokens:200000,subagent_count:2,cost_usd:0.08,elapsed_ms:65000});
        const eventProgress=readProgress();
        renderThreads(new Set(['run-selected']));
        const row=document.querySelector('[data-tid="run-selected"]'),pill=row.querySelector('.run-live-pill');
        const result={oldStartedAtMs,mountedText,eventProgress,afterProgress:readProgress(),afterThreadProgress:{...thread.live_progress},afterActiveProgress:{...state.activeThread.live_progress},text:pill.querySelector('[data-run-clock-text]').textContent,title:pill.title};
        state.activeThread=priorActive;
        return result;
      })()`);
      assert.match(progressRegression.mountedText,/思考中/);
      assert.match(progressRegression.mountedText,/≈50\.0k/);
      assert.equal(progressRegression.eventProgress.source,'event');
      assert.ok(Number.isFinite(progressRegression.eventProgress.updatedAtMs));
      assert.equal(progressRegression.eventProgress.startedAtMs,progressRegression.oldStartedAtMs,view.name+' 进度事件重置原计时基准');
      const expectedProgress={phase:'tools',tokens:280000,mainTokens:80000,subagentTokens:200000,subagentCount:2};
      const progressFields = progress => ({phase:progress.phase,tokens:progress.tokens,mainTokens:progress.mainTokens,subagentTokens:progress.subagentTokens,subagentCount:progress.subagentCount});
      assert.deepEqual(progressFields(progressRegression.eventProgress),expectedProgress,view.name+' 进度事件字段错误');
      assert.deepEqual(progressFields(progressRegression.afterProgress),expectedProgress,view.name+' renderThreads 后实时进度被旧快照回退');
      assert.equal(progressRegression.afterProgress.startedAtMs,progressRegression.eventProgress.startedAtMs,view.name+' renderThreads 后计时基准回退');
      assert.equal(progressRegression.afterProgress.updatedAtMs,progressRegression.eventProgress.updatedAtMs,view.name+' renderThreads 后进度时间戳回退');
      for(const [label,progress] of [['列表',progressRegression.afterThreadProgress],['活动',progressRegression.afterActiveProgress]]){
        assert.equal(progress.phase,'tools',view.name+' '+label+'线程阶段回退');
        assert.equal(progress.tokens,280000,view.name+' '+label+'线程 Token 回退');
        assert.equal(progress.main_tokens,80000,view.name+' '+label+'线程主代理 Token 回退');
        assert.equal(progress.subagent_tokens,200000,view.name+' '+label+'线程子代理 Token 回退');
        assert.equal(progress.subagent_count,2,view.name+' '+label+'线程子代理数回退');
        assert.equal(progress.started_at_ms,progressRegression.eventProgress.startedAtMs,view.name+' '+label+'线程计时基准回退');
      }
      assert.match(progressRegression.text,/工具中.*≈280\.0k/,view.name+' 侧栏未保留新阶段与合并 Token：'+progressRegression.text);
      assert.match(progressRegression.title,/主代理 80\.0k tok \+ 子代理 200\.0k tok（2 个）/,view.name+' 侧栏未保留主/子拆分：'+progressRegression.title);
      // 推送快照与进度事件均增量合并主/子 token；停止后清理。
      await evaluate(`(()=>{applyThreadEvent({type:'events_snapshot',version:9,threads:[{id:'run-selected',running:true,live_progress:{phase:'answer',elapsed_ms:62000,tokens:99,main_tokens:60,subagent_tokens:39,subagent_count:3}}]});
        applyThreadEvent({type:'thread_progress',thread_id:'run-selected',elapsed_ms:63000,phase:'thinking',tokens:100,main_tokens:70,subagent_tokens:30,subagent_count:4});})()`);
      const pushed = await evaluate(`(()=>{const p=state.liveProgress.get('run-selected');return {main:p.mainTokens,sub:p.subagentTokens,count:p.subagentCount,tokens:p.tokens}})()`);
      assert.deepEqual(pushed,{main:70,sub:30,count:4,tokens:100},view.name+' thread_progress 主/子字段未同步');
      await evaluate(`applyThreadEvent({type:'thread_state',thread:{id:'run-selected',running:false}})`);
      assert.equal(await evaluate(`state.liveProgress.has('run-selected')`),false,view.name+' 非运行态未清理实时进度');
      await evaluate(`applyThreadEvent({type:'events_snapshot',version:10,threads:[{id:'run-selected',running:true,live_progress:{phase:'tools',elapsed_ms:1000,tokens:10,main_tokens:10,subagent_tokens:0,subagent_count:0}}]})`);
      const runningHover = await hover(runSelector);
      assertSelected(runningHover, view.name + ' 运行中选中 hover');
      assert.ok(colorDistance(runningHover.background, running.sidebarBackground) >= 25, view.name + ' 运行中选中 hover 退回灰底');

      // 点击普通云端行：真实切换 is-active/aria-current，并验证所有行左右内边距一致、标题零跳动。
      const beforeOther = await read(otherSelector);
      await clickRow(normalSelector, touch);
      await until(() => evaluate(`document.querySelector('[data-tid="cloud-normal"]').classList.contains('is-active')&&document.querySelector('[data-tid="cloud-normal"]').getAttribute('aria-current')==='true'`), view.name + ' 点击普通云端行未选中');
      await ensureSidebar();
      await pause(220);
      const normal = await read(normalSelector);
      const afterOther = await read(otherSelector);
      assertSelected(normal, view.name + ' 展开组当前选中');
      assert.ok(!normal.collapsed, view.name + ' 展开组当前选中行误标折叠活跃');
      assert.ok(!(await read(runSelector)).active && (await read(runSelector)).aria === null, view.name + ' 原运行中选中行未取消');
      assert.ok(Math.abs(afterOther.titleX - beforeOther.titleX) <= 1, view.name + ' 切换选中标题横向跳动：' + beforeOther.titleX + ' -> ' + afterOther.titleX);
      const afterPeer = await read(peerSelector);
      assert.ok(normal.brandColor && colorDistance(normal.brandColor, afterPeer.brandColor) === 0 && normal.brandSvg === afterPeer.brandSvg, view.name + ' 普通选中态篡改了引擎品牌图标色彩/结构');
      for (const row of [running, normal, other, peer]) {
        assert.equal(row.paddingLeft, '10px', view.name + ' 左侧内边距不一致');
        assert.equal(row.paddingRight, '8px', view.name + ' 右侧内边距不一致');
      }
      assert.equal(await evaluate(`document.querySelector('.folder-group:has([data-tid="run-selected"])').classList.contains('is-collapsed')`), false, view.name + ' 对照文件夹未展开');
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(collapsedFolderSelector)}).closest('.folder-group').classList.contains('is-collapsed')`), true, view.name + ' 归档文件夹未折叠');
      await ensureSidebar();
      await twoFrames();
      const shot = await dev('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      const file = path.join(shotDir, view.name + '.png');
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      assert.ok(fs.statSync(file).size > 10000, view.name + ' 截图无效');

      // 折叠组只保留当前活跃行；按真实用户操作先展开、选中，再收起验证组头与保留行样式。
      await ensureSidebar();
      await clickRow(collapsedFolderSelector, touch);
      await until(() => evaluate(`document.querySelector(${JSON.stringify(collapsedSelector)})!==null`), view.name + ' 归档组展开后活跃行未出现');
      await clickRow(collapsedSelector, touch);
      await until(() => evaluate(`document.querySelector(${JSON.stringify(collapsedSelector)}).classList.contains('is-active')&&document.querySelector(${JSON.stringify(collapsedSelector)}).getAttribute('aria-current')==='true'`), view.name + ' 折叠组活跃行未选中');
      await ensureSidebar();
      await clickRow(collapsedFolderSelector, touch);
      await until(() => evaluate(`(()=>{const head=document.querySelector(${JSON.stringify(collapsedFolderSelector)});const row=document.querySelector(${JSON.stringify(collapsedSelector)});return !!head?.closest('.folder-group').classList.contains('is-collapsed')&&!!row?.classList.contains('is-active')&&row.classList.contains('is-collapsed-active')&&document.querySelector('[data-tid="collapsed-hidden"]')===null})()`), view.name + ' 归档组收起后未保留活跃行');
      await ensureSidebar();
      await pause(220);
      const collapsed = await read(collapsedSelector);
      assertSelected(collapsed, view.name + ' 折叠组活跃行');
      assert.ok(collapsed.collapsed, view.name + ' 折叠组活跃行缺少 is-collapsed-active');
      assert.equal(await evaluate(`document.querySelector('[data-tid="collapsed-hidden"]')!==null`), false, view.name + ' 折叠组隐藏行不应显示');
      assert.ok(!(await read(normalSelector)).active && (await read(normalSelector)).aria === null, view.name + ' 展开组原选中行未取消');
      const folder = await evaluate(`(()=>{const toRgba=cssColor=>{const canvas=document.createElement('canvas');canvas.width=1;canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.clearRect(0,0,1,1);ctx.fillStyle='#000';ctx.fillStyle=cssColor;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data]};const el=document.querySelector('.folder-group.is-collapsed.has-active .folder-head'),s=getComputedStyle(el),b=getComputedStyle(el,'::before');return {bg:toRgba(s.backgroundColor),border:s.borderTopWidth,shadow:s.boxShadow,bw:b.width,radius:b.borderRadius,content:b.content,caret:toRgba(getComputedStyle(el.querySelector('.folder-caret')).color),accent:(()=>{const n=document.createElement('span');n.style.color='var(--accent)';document.body.append(n);const c=toRgba(getComputedStyle(n).color);n.remove();return c})()}})()`);
      assert.ok(colorDistance(folder.bg, normal.sidebarBackground) > 8 && folder.shadow.includes('inset'), view.name + ' 折叠文件夹标题缺少主色淡底/细内环');
      assert.equal(folder.border, '0px', view.name + ' 折叠组头 border 造成 1px 偏移');
      assert.equal(folder.bw, 'auto', view.name + ' 折叠组头不应添加第二条左竖条');
      assert.ok(folder.content === 'none' || folder.content === 'normal', view.name + ' 折叠组头仍存在竖条伪元素');
      assert.ok(colorDistance(folder.caret, folder.accent) < 2, view.name + ' 折叠组头箭头未使用主色');
      const collapsedHover = await hover(collapsedSelector);
      assertSelected(collapsedHover, view.name + ' 折叠选中 hover');
      assert.ok(colorDistance(collapsedHover.background, collapsed.sidebarBackground) >= 25, view.name + ' 折叠选中 hover 退回灰底');

      // 本机会话走真实 tab 切换与点击，不修改业务状态来伪造选中。
      await ensureSidebar();
      await clickRow('#scopePcTab', touch);
      await until(() => evaluate("window.state.sideScope==='pc'&&document.querySelector('[data-pcsid=\"local-selected\"]')!==null"), view.name + ' 本机会话未渲染');
      await clickRow('[data-pcsid="local-selected"]', touch);
      await until(() => evaluate("document.querySelector('[data-pcsid=\"local-selected\"]')?.classList.contains('is-active')&&document.querySelector('[data-pcsid=\"local-selected\"]')?.getAttribute('aria-current')==='true'"), view.name + ' 本机会话未选中');
      await ensureSidebar();
      assertSelected(await read('[data-pcsid="local-selected"]'), view.name + ' 本机选中');
      await clean(view.name);
      console.log('通过  ' + view.name + ' ' + view.width + '×' + view.height + ' @2x（普通/运行/折叠/本机/hover/切换）');
    }
  } finally {
    try { await call('Target.disposeBrowserContext', { browserContextId: 'default' }); } catch (_) {}
    try { await call('Browser.close'); } catch (_) {}
  }
  console.log('Chromium 侧栏选中高亮 4/4 通过；截图：' + shotDir);
}

async function main() {
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/}/g) || []).length, 'app.css 花括号不配对');
  assert.ok(css.includes('.thread-row.is-running-row:not(.is-active)::before'), '运行态竖条未排除选中行');
  assert.ok(css.includes('.thread-row.is-running-row.is-active::before'), '缺少运行中选中样式');
  const fixture = startServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-active-ui-'));
  const bin = process.env.CHROMIUM_BIN || '/data/apps/tail-ai-hub/bin/chromium';
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    browser.on('error', () => {});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port);
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser, 'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
