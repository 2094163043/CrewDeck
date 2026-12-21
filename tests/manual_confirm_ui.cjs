'use strict';
// 对话手动标记待确认：四视口真实 Chromium UI 验收，磁盘产物 + 本地最小 mock + CDP 触控。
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
const targetId = 'manual0000011';
const now = Math.floor(Date.now() / 1000);
const threads = Array.from({length: 30}, (_, index) => ({
  id: index === 11 ? targetId : 'thread' + String(index).padStart(7, '0'),
  title: index === 11 ? '第十二位旧会话 · 手动待确认' : '验收会话 ' + String(index + 1).padStart(2, '0'),
  workspace_dir: workspace,
  pinned: 0,
  // 前 11 条更新且运行中，目标旧会话稳定排在第 12 位，其余 18 条被折叠。
  running: index < 11,
  compacting: false,
  queued_count: 0,
  unread_done: 0,
  inbox_manual: false,
  inbox_kind: null,
  inbox_excerpt: '',
  last_msg_id: index === 11 ? null : index + 100,
  last_status: index < 11 ? 'running' : 'idle',
  last_started_at: index < 11 ? now - 60 : null,
  last_done_at: index === 11 ? now - 3 * 86400 : null,
  created_at: now - 30 * 86400,
  updated_at: now - index * 3600 - (index === 11 ? 86400 : 0),
  preferred_engine: 'codex',
  preferred_model: 'gpt-5-codex',
}));
const target = () => threads.find(row => row.id === targetId);
const workspaces = [{path: workspace, name: 'default'}];
const engines = [{id: 'codex', name: 'Codex', models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}];
const contentTypes = {'.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8'};

function fixtureServer() {
  const sockets = new Set();
  const calls = [];
  const upgrades = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch (_) {}
    calls.push({method: req.method, path: url.pathname, query: url.search, body});
    const json = data => res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'})
      .end(JSON.stringify(data));
    if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
    if (url.pathname === '/api/bootstrap') return json({threads, workspaces, engines, exits: [], context_windows: {},
      engine_accounts: {}, gateway_bindings: {}, thread_history_enabled: false, slash_capabilities: {},
      pc_status: {hosts: [], sessions: [], session_count: 0}, ui_prefs: {sidebar_group_by: 'project'}});
    if (url.pathname === '/api/threads') return json({threads});
    if (url.pathname === '/api/workspaces') return json({workspaces});
    if (url.pathname === '/api/engines') return json({engines});
    if (url.pathname === '/api/ui-prefs') return json({ui_prefs: {}});
    if (url.pathname === '/api/pc/sessions') return json({hosts: [], sessions: [], session_count: 0});
    if (url.pathname === '/api/inbox') {
      const row = target();
      return json({counts: {all: row.inbox_manual ? 1 : 0}, items: row.inbox_manual ? [{
        thread_id: row.id, title: row.title, workspace_dir: row.workspace_dir, kind: 'needs_confirm',
        manual_confirm: true, last_msg_id: row.last_msg_id, updated_at: row.updated_at,
        excerpt: row.inbox_excerpt || '请确认执行方案',
      }] : []});
    }
    if (url.pathname === '/api/inbox/manual-confirm') {
      const row = target();
      if (!row || !body || typeof body.enabled !== 'boolean') return res.writeHead(422).end('{}');
      row.inbox_manual = body.enabled;
      row.inbox_kind = body.enabled ? 'needs_confirm' : null;
      row.inbox_excerpt = body.enabled ? '请确认执行方案' : '';
      return json({ok: true, manual_confirm: body.enabled, thread: row});
    }
    if (url.pathname === '/api/inbox/ack') {
      // 真实后端要求 message_id 必须是整数或 null，缺键在这里显式拒绝。
      if (!body || !Array.isArray(body.items) || body.items.some(item => !Object.hasOwn(item, 'message_id')))
        return res.writeHead(422).end('{}');
      return json({ok: true});
    }
    if (/^\/api\/threads\/[^/]+\/read$/.test(url.pathname)) return json({ok: true});
    if (/^\/api\/threads\/[^/]+\/send$/.test(url.pathname)) {
      const row = target();
      Object.assign(row, {running: true, inbox_manual: false, inbox_kind: null, inbox_excerpt: '', last_status: 'running'});
      return json({ok: true, thread: row});
    }
    if (/^\/api\/threads\/[^/]+$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      return json({thread: threads.find(row => row.id === id) || null, messages: [], version: 'v1'});
    }
    if (url.pathname.startsWith('/api/')) return json({});
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.promises.readFile(file);
      return res.writeHead(200, {'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store'}).end(bytes);
    } catch { return res.writeHead(404).end(); }
  });
  // 只完成 WebSocket 握手并保留通道，验收脚本用标准 RFC 6455 帧推送服务端事件。
  server.on('upgrade', (req, socket) => {
    upgrades.push(req.url);
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  return {server, calls, upgrades, broadcast(message) {
    const payload = Buffer.from(JSON.stringify(message));
    const head = payload.length < 126 ? Buffer.from([0x81, payload.length])
      : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
    const frame = Buffer.concat([head, payload]);
    for (const socket of sockets) if (socket.writable) socket.write(frame);
  }, close() {
    for (const socket of sockets) socket.destroy();
    server.close();
    server.closeAllConnections();
  }};
}

// CDP over pipe：复用 /tmp/chromium，不引入第三方依赖。
function connect(browser, onEvent) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      onEvent?.(message);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(probe, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(50);
  }
  throw new Error('等待超时：' + label);
}

function rowState(id) {
  const row = document.querySelector(`#threadList [data-tid="${CSS.escape(id)}"]`);
  if (!row) return null;
  const flag = row.querySelector('[data-manual-confirm]');
  return {text: row.textContent, flagClass: flag?.className || '', tag: Boolean(row.querySelector('.inbox-tag.needs_confirm'))};
}
function buttonPoint(selector, options = {}) {
  const node = document.querySelector(selector);
  if (!node) return null;
  if (options.scroll) node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height || getComputedStyle(node).visibility === 'hidden') return null;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}
function sheetGeometry(selector) {
  const node = document.querySelector(selector);
  if (!node) return null;
  const box = node.getBoundingClientRect();
  const style = getComputedStyle(node);
  const all = [...document.querySelectorAll('.history-actions .soft-btn')].filter(el => !el.hidden);
  const boxes = all.map(el => el.getBoundingClientRect());
  let overlap = false;
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) overlap = true;
  }
  return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height,
    text: node.textContent, overlap, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
    clipped: style.overflow === 'hidden' && (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)};
}
function cardState(id) {
  const card = document.querySelector(`#inboxPanel [data-inbox-id="${CSS.escape(id)}"]`);
  if (!card) return null;
  const buttons = [...card.querySelectorAll('button')];
  const box = card.getBoundingClientRect();
  const buttonBoxes = buttons.map(el => el.getBoundingClientRect());
  let overlap = false;
  for (let i = 0; i < buttonBoxes.length; i++) for (let j = i + 1; j < buttonBoxes.length; j++) {
    const a = buttonBoxes[i], b = buttonBoxes[j];
    if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) overlap = true;
  }
  return {text: card.textContent, labels: buttons.map(el => el.textContent.trim()), overlap,
    left: box.left, right: box.right, width: box.width, scrollWidth: card.scrollWidth, clientWidth: card.clientWidth,
    viewport: window.innerWidth};
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
  const viewports = [
    {label: '桌面宽屏 1440×900 浅色', width: 1440, height: 900, theme: 'light', touch: false, desktop: true},
    {label: '桌面宽屏 1440×900 深色', width: 1440, height: 900, theme: 'dark', touch: false, desktop: true},
    {label: 'iPad 横屏 1024×768', width: 1024, height: 768, theme: 'light', touch: true, desktop: false},
    {label: 'iPad 竖屏 768×1024', width: 768, height: 1024, theme: 'light', touch: true, desktop: false},
    {label: '手机窄屏 390×844', width: 390, height: 844, theme: 'light', touch: true, desktop: false},
  ];
  try {
    for (const viewport of viewports) {
      const {label, width, height, theme, touch, desktop} = viewport;
      Object.assign(target(), {inbox_manual: false, inbox_kind: null, inbox_excerpt: '', running: false,
        last_status: 'idle', unread_done: 0, last_msg_id: null, updated_at: now - 3 * 86400});
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId: pageId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId: pageId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      const networkErrors = [];
      const requestUrls = new Map();
      eventHandler = message => {
        if (message.sessionId && message.sessionId !== sessionId) return;
        if (message.method === 'Network.requestWillBeSent') {
          requestUrls.set(message.params.requestId, message.params.request.url);
        } else if (message.method === 'Network.responseReceived') {
          const {response, requestId} = message.params;
          if (response.status >= 400) networkErrors.push(`HTTP ${response.status} ${response.url}`);
          requestUrls.delete(requestId);
        } else if (message.method === 'Network.loadingFailed') {
          networkErrors.push(`请求失败 ${requestUrls.get(message.params.requestId) || message.params.requestId}`);
          requestUrls.delete(message.params.requestId);
        }
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') errors.push(message.params.entry.text);
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      };
      const dispatchClick = async point => {
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          for (const type of ['mousePressed', 'mouseReleased'])
            await dev('Input.dispatchMouseEvent', {type, ...point, button: 'left', clickCount: 1});
        }
      };
      const click = async (selector, options = {}) => {
        const point = await until(() => evaluate(`(${buttonPoint})(${JSON.stringify(selector)},${JSON.stringify(options)})`),
          selector + ' 可点击', 6000);
        await dispatchClick(point);
        await pause(120);
      };
      const read = () => evaluate(`(${rowState})(${JSON.stringify(targetId)})`);
      const sidebarOpen = () => evaluate("innerWidth<=860 || (innerHeight<=500 && innerWidth>innerWidth)"
        + " ? document.querySelector('#sidebar').classList.contains('is-mobile-open')"
        + " : !document.querySelector('#appShell').classList.contains('sidebar-collapsed')");
      const ensureSidebar = async () => {
        if (await sidebarOpen()) return;
        await click('#toggleSidebarBtn', {scroll: true});
        await until(sidebarOpen, '侧栏打开');
      };
      const closeSidebar = async () => {
        if (!(await sidebarOpen())) return;
        const isDrawer = await evaluate("Boolean(document.querySelector('#sidebar.is-mobile-open'))");
        if (isDrawer) {
          const point = await evaluate("(() => { const sb = document.querySelector('#sidebar').getBoundingClientRect(); return {x: Math.min(window.innerWidth - 16, Math.round(sb.right + 32)), y: 120}; })()");
          await dispatchClick(point);
          await pause(120);
        } else {
          await click('#toggleSidebarBtn', {scroll: true});
        }
        await until(async () => !(await sidebarOpen()), '侧栏关闭');
        await pause(220);
      };
      const closeSheet = async () => {
        const open = await evaluate("document.querySelector('#sheetOverlay') && !document.querySelector('#sheetOverlay').hidden");
        if (!open) return;
        await evaluate("document.querySelector('#sheetCloseBtn')?.click()");
        await until(() => evaluate("document.querySelector('#sheetOverlay')?.hidden"), '弹层关闭');
      };
      const expandFolder = async () => {
        const selector = `#threadList [data-expand-folder="${workspace}"]`;
        const expanded = await evaluate(`!!document.querySelector(${JSON.stringify(`#threadList [data-tid="${targetId}"]`)})`);
        if (expanded) return;
        await click(selector, {scroll: true});
        await until(() => evaluate(`!!document.querySelector(${JSON.stringify(`#threadList [data-tid="${targetId}"]`)})`), '文件夹展开且目标会话可见');
        await pause(280);
      };
      const collapseFolder = async () => {
        const selector = `#threadList [data-expand-folder="${workspace}"]`;
        await click(selector, {scroll: true});
        await until(() => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes('还有 18 条 · 展开')`), '文件夹恢复折叠');
        await pause(280);
      };
      const openMenu = async () => {
        await closeSheet();
        await ensureSidebar();
        await click(`[data-history-menu="${targetId}"]`, {scroll: true});
        await until(() => evaluate("document.querySelector('#historyManualConfirm')!==null"), '会话操作菜单打开');
        await pause(220);
      };
      const assertClean = async () => {
        const dimensions = await evaluate('({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,inner:window.innerWidth})');
        assert.ok(dimensions.scroll <= dimensions.inner + 1, label + '：页面横向溢出 ' + JSON.stringify(dimensions));
        assert.deepEqual(errors, [], label + '：必须无 pageerror / console.error');
        assert.deepEqual(networkErrors, [], label + '：必须无 HTTP 错误或失败请求');
      };
      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Log.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch});
        await dev('Emulation.setTouchEmulationEnabled', touch ? {enabled: true, maxTouchPoints: 5} : {enabled: false});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'no-preference'}]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source:
          `try{localStorage.setItem('tailai_theme',${JSON.stringify(theme)});localStorage.setItem('tailai_ui_prefs_v1',JSON.stringify({sidebar_group_by:'project'}));}catch(_){}`});
        const upgradeStart = fixture.upgrades.length;
        await dev('Page.navigate', {url: `${origin}/?manual-confirm=${width}x${height}-${theme}`});
        await until(() => evaluate("document.readyState==='complete' && document.querySelectorAll('#threadList .folder-group').length===1"), '首屏会话分组渲染');
        await until(() => fixture.upgrades.slice(upgradeStart).some(url => url.startsWith('/ws/events')), '/ws/events 握手成功');
        const assets = await evaluate(`['/static/app.js','/static/app.css'].map(url=>({url,status:performance.getEntriesByType('resource').find(item=>new URL(item.name).pathname===url)?.responseStatus||0}))`);
        assert.ok(assets.every(asset => asset.status === 200), label + '：磁盘静态产物未正常加载 ' + JSON.stringify(assets));
        if (touch) assert.equal(await evaluate("matchMedia('(pointer: coarse)').matches"), true, label + '：必须模拟 pointer:coarse');
        await ensureSidebar();
        await expandFolder();

        if (desktop) {
          // 1. 行内标记：POST + 标签 + 高亮 + 顶栏紧急计数。
          assert.equal((await read()).tag, false);
          const callStart = fixture.calls.length;
          await click(`[data-manual-confirm="${targetId}"]`, {scroll: true});
          await until(async () => (await read()).tag, '手动待确认标签出现');
          const enabledCall = fixture.calls.slice(callStart).find(call => call.path === '/api/inbox/manual-confirm' && call.body?.enabled === true);
          assert.ok(enabledCall, label + '：缺少 enabled=true 请求');
          assert.ok((await read()).flagClass.includes('is-manual-confirm'), label + '：行内按钮未高亮');
          assert.equal(await evaluate("document.querySelector('#topInboxBadge').textContent"), '1');
          assert.equal(await evaluate("document.querySelector('#topInboxBtn').classList.contains('is-urgent')"), true);

          // 先恢复默认折叠，证明是手动标记而非展开状态让第 12 条保持可见。
          await collapseFolder();
          const folders = await evaluate(`(()=>{const groups=[...document.querySelectorAll('#threadList .folder-group')];const g=groups.find(x=>x.querySelector('[data-tid="${targetId}"]'));return {rows:g?.querySelectorAll('.thread-row').length||0,more:g?.querySelector('.folder-more-row')?.textContent||'',hidden:!!g?.querySelector('.folder-more-row')?.textContent.includes('${targetId}')};})()`);
          assert.equal(folders.rows, 12, label + '：目标应为第 12 位且保持可见');
          assert.ok(folders.more.includes('还有 18 条 · 展开'), label + '：折叠数量不正确 ' + folders.more);
          assert.equal(folders.hidden, false, label + '：手动待确认会话不得被收进展开行');

          // 2. 打开阅读：详情与已读事件均不清除手动标记和计数（点击行左侧非操作区打开会话）。
          await click(`#threadList [data-tid="${targetId}"] .inbox-tag`, {scroll: true});
          await until(async () => (await evaluate(`Boolean(document.querySelector('#threadList [data-tid="${targetId}"].is-active'))`)) && fixture.calls.some(call => call.path === `/api/threads/${targetId}`), '会话详情打开');
          fixture.broadcast({type: 'thread_read', thread_id: targetId});
          await pause(200);
          assert.equal((await read()).tag, true, label + '：阅读后待确认标签不应消失');
          assert.equal(await evaluate("document.querySelector('#topInboxBadge').textContent"), '1');
          assert.ok(fixture.calls.some(call => call.path === `/api/threads/${targetId}`), label + '：缺少会话详情请求');

          // 3. 待办卡片动作语义：手动项不得提供“确认执行”。
          await click('#topInboxBtn');
          await until(() => evaluate(`(${cardState})(${JSON.stringify(targetId)})!==null`), '待办卡片出现');
          let card = await evaluate(`(${cardState})(${JSON.stringify(targetId)})`);
          assert.ok(card.text.includes('手动标记 · '), label + '：卡片缺少手动来源');
          assert.ok(card.labels.includes('打开') && card.labels.includes('取消待确认'), label + '：卡片操作不完整');
          assert.ok(!card.text.includes('✓ 确认执行'), label + '：手动项不应出现确认执行');
          assert.equal(card.overlap, false, label + '：卡片按钮重叠');
          await click(`#inboxPanel [data-inbox-id="${targetId}"] [data-inbox-action="unconfirm"]`);
          await until(() => evaluate("document.querySelector('#topInboxBadge').hidden"), '取消待确认后计数清空');
          assert.ok(fixture.calls.some(call => call.path === '/api/inbox/manual-confirm' && call.body?.enabled === false));
          assert.equal(await evaluate(`document.querySelector('#inboxPanel [data-inbox-id="${targetId}"]')===null`), true);

          // 4. 菜单重新标记并验证激活态，发送新消息后由 thread_state 自动解除。
          await closeSheet();
          await openMenu();
          const geometry = await evaluate(`(${sheetGeometry})('#historyManualConfirm')`);
          assert.ok(geometry.height >= 28 && !geometry.overlap && !geometry.clipped, label + '：菜单按钮几何异常 ' + JSON.stringify(geometry));
          await click('#historyManualConfirm');
          await until(async () => (await read()).tag, '菜单再次设为待确认');
          await openMenu();
          assert.equal(await evaluate("document.querySelector('#historyManualConfirm').classList.contains('is-active')"), true);
          assert.equal(await evaluate("document.querySelector('#historyManualConfirm').textContent.trim()"), '取消待确认');
          await closeSheet();
          // 通过真实输入事件与发送按钮完成一次新消息发送，再推服务端最终状态。
          await evaluate("const ta=document.querySelector('#promptInput');ta.value='继续推进验收';ta.dispatchEvent(new Event('input',{bubbles:true}))");
          await click('#sendBtn');
          await until(() => fixture.calls.some(call => call.path === `/api/threads/${targetId}/send`), '发送新消息');
          fixture.broadcast({type: 'thread_state', thread: {...target(), running: false, inbox_manual: false, inbox_kind: null,
            inbox_excerpt: '', last_status: 'idle', unread_done: 0}});
          await until(async () => !(await read()).tag, '服务端推送自动解除待确认');
          assert.equal(await evaluate("document.querySelector('#topInboxBadge').hidden"), true);
          assert.equal(await evaluate("document.querySelector('[data-theme]')?.dataset.theme || document.documentElement.dataset.theme"), theme);
        } else {
          // 平板与手机：侧栏 → 菜单 → 待确认 → 顶栏待办，逐项校验触控几何。
          await openMenu();
          const geometry = await evaluate(`(${sheetGeometry})('#historyManualConfirm')`);
          assert.ok(geometry, label + '：菜单按钮不存在');
          assert.ok(geometry.height >= 36, label + '：菜单按钮高度不足 ' + geometry.height);
          assert.ok(!geometry.overlap && !geometry.clipped, label + '：菜单截断或重叠 ' + JSON.stringify(geometry));
          assert.ok(geometry.left >= -1 && geometry.right <= width + 1, label + '：菜单横向越界');
          await click('#historyManualConfirm');
          await until(async () => (await read()).tag, '触屏菜单设为待确认');
          await closeSidebar();
          await click('#topInboxBtn');
          await until(() => evaluate(`(${cardState})(${JSON.stringify(targetId)})!==null`), '触屏待办卡片出现');
          const card = await evaluate(`(${cardState})(${JSON.stringify(targetId)})`);
          assert.ok(card.text.includes('手动标记 · '), label + '：卡片来源缺失');
          assert.equal(card.overlap, false, label + '：卡片按钮重叠');
          assert.ok(card.left >= -1 && card.right <= width + 1 && card.scrollWidth <= card.clientWidth + 1,
            label + '：卡片横向溢出 ' + JSON.stringify(card));
          assert.deepEqual(card.labels, ['打开', '取消待确认']);
        }
        await assertClean();
        console.log('通过  ' + label + (desktop ? '：完整交互闭环' : '：触控菜单与待办卡片'));
      } catch (error) {
        throw new Error(label + '：' + error.message, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally { eventHandler = () => {}; }
  console.log(`Chromium 手动待确认 ${viewports.length}/${viewports.length} 视口通过`);
}

async function main() {
  // 强制读取磁盘产物，避免源码拼接掩盖静态构建遗漏。
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少磁盘产物 ' + name);
  const app = fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.ok(app.includes('message_id:item.last_msg_id??null'), 'app.js 缺少空消息 ID 边界修复');
  assert.ok(css.includes('.thread-row .thread-del.is-manual-confirm'), 'app.css 缺少手动高亮样式');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-confirm-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-pipe',
      '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port, fixture);
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser, 'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
