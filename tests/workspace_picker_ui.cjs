'use strict';
// 工作区目录选择器专项：真实 Chromium 四视口、浅深主题、远程目录树与原生壳桥接验收。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : '';
const threadId = 'abcdef123456';
const remoteHost = 'vps.tailai.test';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
const expectedShots = [
  'desktop-1440-vps-light.png',
  'desktop-1440-vps-dark.png',
  'desktop-1440-local-native.png',
  'ipad-1024-landscape.png',
  'ipad-820-portrait-sidebar.png',
  'mobile-390-vps-light.png',
];

// 内存目录树与真实后端 browse 响应字段保持一致，敏感目录只在服务端用于拒绝访问。
const directories = new Map([
  ['/', ['data', 'opt', 'tmp', 'etc', 'proc', 'root', '.ssh']],
  ['/data', ['apps', 'logs']],
  ['/data/apps', ['demo-a (git)', 'demo-b']],
  ['/data/apps/demo-a (git)', ['src']],
  ['/data/apps/demo-a (git)/src', []],
  ['/data/apps/demo-b', []],
  ['/data/logs', []],
  ['/opt', []],
  ['/tmp', []],
]);
const sensitiveRoots = ['/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/run', '/lost+found'];
const sensitiveNames = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.codex', '.gemini', '.claude']);
const hiddenNoise = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv', '.tox']);
let workspaces = [
  { id: 'demo', name: '默认空间', path: '/workspace/demo' },
  { id: 'demo-b', name: '演示项目 B', path: '/data/apps/demo-b' },
];
let activeThread = {
  id: threadId,
  title: '工作区目录验收会话',
  engine: 'agy',
  model: 'gemini-4-neon',
  status: 'idle',
  running: false,
  workspace_dir: '/workspace/demo',
  preferred_engine: 'agy',
  preferred_model: 'gemini-4-neon',
  preferred_exit: 'auto',
  permission_mode: 'auto',
  updated_at: 1796650000,
  created_at: 1796640000,
};

function bootstrapPayload() {
  return {
    ok: true,
    app_title: 'TailAI',
    auth_required: false,
    authenticated: true,
    tailnet_only: true,
    default_workspace: '/workspace/demo',
    thread_history_enabled: true,
    workspaces,
    threads: [activeThread],
    engines: [{ id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] }],
    engine_accounts: { agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } },
    custom_providers: [],
    exits: [{ id: 'auto', name: '智能分流', short_name: '智能', mode: 'direct' }],
    pc_hosts: [],
    pc_sessions_deferred: true,
    context_windows: {},
    active_runs: [],
    local_gateways: [],
    gateway_plugin_config: {},
    custom_exits: {},
    workbench_customization: {},
    ui_prefs: { browser_notify: false, task_popup_notify: false, show_unauth_engines: false, show_local_gateways: false },
  };
}

function threadDetailPayload() {
  return {
    thread: { ...activeThread },
    messages: [],
    has_more_messages: false,
    oldest_message_id: null,
    total_messages: 0,
    queued_prompts: [],
  };
}

function isSensitive(target) {
  return sensitiveRoots.some(item => target === item || target.startsWith(item + '/'))
    || [...target.split('/')].some(part => sensitiveNames.has(part));
}

function browsePayload(rawPath, showHidden) {
  const target = rawPath || '/data/apps';
  if (!target.startsWith('/')) throw new Error('浏览路径必须是以 / 开头的绝对路径');
  if (isSensitive(target)) throw new Error('不允许浏览系统或敏感目录');
  if (!directories.has(target)) throw new Error('目录不存在');
  const registered = new Set(workspaces.map(item => item.path));
  const list = directories.get(target)
    .filter(name => !sensitiveNames.has(name))
    .filter(name => showHidden || (!name.startsWith('.') && !hiddenNoise.has(name)))
    .filter(name => !isSensitive(path.posix.join(target, name)))
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map(name => {
      const itemPath = path.posix.join(target, name);
      return {
        name,
        path: itemPath,
        is_git: itemPath === '/data/apps/demo-a (git)',
        registered: registered.has(itemPath),
        selectable: itemPath !== '/',
      };
    });
  const breadcrumbs = [{ label: '/', path: '/' }];
  let current = '/';
  for (const part of target.split('/').filter(Boolean)) {
    current = path.posix.join(current, part);
    breadcrumbs.push({ label: part, path: current });
  }
  return {
    current_path: target,
    parent_path: target === '/' ? null : path.posix.dirname(target),
    selectable: target !== '/',
    select_hint: target === '/' ? '请选择或新建具体子文件夹' : '',
    breadcrumbs,
    roots: [
      { label: '/data/apps', path: '/data/apps' },
      { label: '/data', path: '/data' },
      { label: '/opt', path: '/opt' },
      { label: '/tmp', path: '/tmp' },
      { label: '根目录 /', path: '/' },
    ],
    directories: list,
    truncated: false,
  };
}

function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

async function startServer() {
  const calls = [];
  const sockets = new Set();
  let bootstrapRequests = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const call = { method: req.method, path: url.pathname, search: url.search, body: null };
    calls.push(call);
    const json = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const fail = message => json({ detail: message }, 400);
    if (req.method === 'POST' || req.method === 'PATCH') call.body = await readBody(req);

    if (url.pathname === '/api/bootstrap') {
      bootstrapRequests += 1;
      return json(bootstrapPayload());
    }
    if (url.pathname === '/api/workspaces/browse') {
      try { return json(browsePayload(url.searchParams.get('path') || '', url.searchParams.get('show_hidden') === 'true')); }
      catch (error) { return fail(error.message); }
    }
    if (url.pathname === '/api/workspaces/mkdir') {
      const parent = String(call.body.parent_path || '');
      const name = String(call.body.name || '').trim();
      if (!directories.has(parent) || parent === '/') return fail('不支持在该目录下新建文件夹');
      if (!name || name.length > 120 || /[/\\]/.test(name) || name === '.' || name === '..') return fail('文件夹名称不合法');
      if (sensitiveNames.has(name) || sensitiveRoots.some(item => name === item.split('/').pop())) return fail('不允许使用系统或敏感凭据目录名称');
      const target = path.posix.join(parent, name);
      directories.set(target, []);
      directories.get(parent).push(name);
      return json({ ok: true, path: target, name });
    }
    if (url.pathname === '/api/workspaces' && req.method === 'POST') {
      const target = String(call.body.path || '').trim();
      if (!target.startsWith('/') || target === '/' || isSensitive(target)) return fail('无效或敏感的工作目录');
      const name = String(call.body.name || '').trim() || path.posix.basename(target);
      let added = workspaces.find(item => item.path === target);
      if (!added) {
        added = { id: 'ws_' + workspaces.length, name, path: target, description: '自定义工作目录' };
        workspaces = [...workspaces, added];
      }
      return json({ workspaces, added });
    }
    if (url.pathname === `/api/threads/${threadId}` && req.method === 'PATCH') {
      activeThread = { ...activeThread, workspace_dir: String(call.body.workspace_dir || '') };
      return json({ ok: true, thread: activeThread });
    }
    if (url.pathname === `/api/threads/${threadId}` && req.method === 'GET') return json(threadDetailPayload());
    if (url.pathname.startsWith(`/api/threads/${threadId}/`)) return json({ ok: true });
    if (url.pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: call.body || {} });
    if (url.pathname === '/api/inbox') return json({ items: [], pending_count: 0, counts: { all: 0 } });
    if (url.pathname === '/api/usage/summary') return json({ quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [] } });
    if (url.pathname === '/api/dots/overview') return json({ tasks: [], recent_runs: [] });
    if (url.pathname === '/api/im/config') return json({ ok: true, defaults: { engine: 'auto', workspace_dir: activeThread.workspace_dir, permission_mode: 'auto' }, channels: {}, pairing: {}, status: {} });
    if (url.pathname === '/api/auth/status') return json({ access_mode: 'private', has_password: false, username: 'admin' });
    if (url.pathname === '/api/client/config') return json({ github_repo: 'tailaihq/tail-ai', mirror_mode: 'github_mirror', auto_sync_assets: true });
    if (url.pathname === '/api/client/releases') return json({ platforms: {} });
    if (url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' });
      return res.end('/* 专项测试不启用真实缓存 */');
    }
    if (url.pathname === '/manifest.webmanifest') return json({ name: 'TailAI', start_url: '/', display: 'standalone' });
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(staticRoot, 'index.html')));
    }
    if (url.pathname.startsWith('/static/')) {
      const file = path.resolve(staticRoot, '.' + url.pathname.slice('/static'.length));
      if (file.startsWith(staticRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(file));
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname !== '/ws/events' && !pathname.startsWith('/ws/threads/')) return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => {
      if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 2, 3, 232]));
    });
    if (pathname === '/ws/events') sendWs(socket, { type: 'events_snapshot', threads: [activeThread], context_windows: {} });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    calls,
    get bootstrapRequests() { return bootstrapRequests; },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

function findChromium() {
  return [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(file => file && fs.existsSync(file));
}

async function launchChromium() {
  const binary = findChromium();
  assert.ok(binary, '未找到 Chromium 可执行文件');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-workspace-picker-'));
  const child = spawn(binary, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--no-proxy-server', '--remote-debugging-port=0',
    '--host-resolver-rules=MAP vps.tailai.test 127.0.0.1',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 150; i++) {
    const file = path.join(profile, 'DevToolsActivePort');
    if (fs.existsSync(file)) {
      port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
      if (port) break;
    }
    await sleep(40);
  }
  assert.ok(port, 'Chromium 调试端口启动超时');
  const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
  const ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let serial = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'pageerror');
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
    return result.result.value;
  };
  const waitFor = async (expression, label, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evalJs(expression)) return;
      await sleep(40);
    }
    throw new Error(`等待超时：${label}`);
  };
  const click = async selector => {
    const point = await evalJs(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) throw new Error('缺少元素 ${selector}');
      element.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) throw new Error('元素不可点击 ${selector}');
      return {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2};
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  const typeText = async (selector, text) => {
    await click(selector);
    await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ''; el.dispatchEvent(new Event('input', {bubbles:true})); })()`);
    await send('Input.insertText', { text });
  };
  const setViewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height,
  });
  const navigationSource = (theme, native) => `(() => {
    localStorage.clear();
    localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
    delete window.TailAINative;
    ${native ? `window.__nativePickCalls = [];
    window.TailAINative = {
      protocolVersion: 1, platform: 'macos', version: '1.2.0', capabilities: {pcBridge: true},
      pickDirectory: async options => {
        window.__nativePickCalls.push(options || {});
        return '/Users/local/my-repo';  // privacy-audit: ignore
      }
    };` : ''}
  })();`;
  const navigate = async (url, theme, native = false) => {
    const added = await send('Page.addScriptToEvaluateOnNewDocument', { source: navigationSource(theme, native) });
    try {
      await send('Page.navigate', { url });
      await waitFor(`location.hostname === ${JSON.stringify(new URL(url).hostname)} && Boolean(document.querySelector('#workspaceBtn')) && document.readyState === 'complete'`, '页面加载 ' + url);
    } finally {
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: added.identifier });
    }
  };
  const screenshot = async filename => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    const result = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
    const file = path.join(shotDir, filename);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    assert.ok(fs.statSync(file).size > 1000, `截图为空或过小 ${filename}`);
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  return {
    send, evalJs, waitFor, click, typeText, setViewport, navigate, screenshot, errors,
    close() {
      try { ws.close(); } catch {}
      try { child.kill('SIGKILL'); } catch {}
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

async function waitForFixture(fixture, predicate, label) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`等待接口超时：${label}`);
}

async function openPage(cdp, fixture, options) {
  const { width, height, theme, native = false, sidebar = false } = options;
  await cdp.setViewport(width, height);
  const before = fixture.bootstrapRequests;
  const hostname = native ? '127.0.0.1' : remoteHost;
  await cdp.navigate(`http://${hostname}:${fixture.port}/`, theme, native);
  await waitForFixture(fixture, () => fixture.bootstrapRequests > before, `${width}x${height} 引导接口`);
  await cdp.waitFor(`Boolean(document.querySelector('#threadList [data-tid]')) && document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `${width}x${height} 会话列表与主题`);
  assert.equal(await cdp.evalJs(`document.documentElement.dataset.theme`), theme, `${width}x${height} 主题`);
  if (sidebar) {
    const sidebarButtonVisible = await cdp.evalJs(`(() => {
      const rect = document.querySelector('#sideAddFolderBtn').getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight;
    })()`);
    if (!sidebarButtonVisible) await cdp.click('#toggleSidebarBtn');
    await cdp.waitFor(`(() => {
      const rect = document.querySelector('#sideAddFolderBtn').getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight;
    })()`, `${width}x${height} 侧栏添加按钮可见可点`);
    await cdp.click('#sideAddFolderBtn');
    await cdp.waitFor(`!document.querySelector('#sheetOverlay').hidden && document.querySelector('#sheetTitle')?.textContent.includes('添加工作区文件夹到侧边栏')`, `${width}x${height} 添加侧栏文件夹弹窗`);
  } else {
    await cdp.evalJs('document.querySelector(\'#threadList [data-tid="' + threadId + '"]\')?.click()');
    await cdp.waitFor('document.querySelector(\'#threadList [data-tid="' + threadId + '"]\')?.getAttribute("aria-current") === "true"', width + 'x' + height + ' 活跃会话');
    await cdp.click('#workspaceBtn');
    await cdp.waitFor(`!document.querySelector('#sheetOverlay').hidden && document.querySelector('#sheetTitle')?.textContent.includes('宿主机本地工作目录')`, `${width}x${height} 工作目录弹窗`);
  }
}

async function expandBrowser(cdp, options = {}) {
  if (options.expectRemote !== false) {
    assert.equal(await cdp.evalJs(`document.querySelector('[data-ws-native-pick]') === null`), true, '远程模式不得显示原生选目录按钮');
    assert.equal(await cdp.evalJs(`document.querySelector('[data-ws-browse-toggle]')?.textContent.trim()`), '浏览服务器文件夹', '远程目录浏览入口文案');
  }
  await cdp.click('[data-ws-browse-toggle]');
  await cdp.waitFor(`document.querySelector('.ws-browser-card[aria-busy="false"]') && document.querySelectorAll('.ws-dir-row').length > 0`, '目录浏览器加载');
  assert.equal(await cdp.evalJs(`document.querySelector('[data-ws-browse-toggle]')?.textContent.trim()`), '收起目录列表', '展开目录浏览器按钮文案');
}

async function navigateDirectory(cdp, target) {
  await cdp.click(`.ws-browser-card [data-ws-nav="${target}"]`);
  await cdp.waitFor(`document.querySelector('.ws-browser-card[aria-busy="false"]') && document.querySelector('.ws-browser-cur .mono')?.textContent === ${JSON.stringify(target)}`, '切换到目录 ' + target);
}

async function expandMkdir(cdp) {
  const button = cdp.evalJs(`document.querySelector('[data-ws-mkdir-toggle]')`);
  assert.ok(button, '存在新建目录按钮');
  await cdp.click('[data-ws-mkdir-toggle]');
  await cdp.waitFor(`Boolean(document.querySelector('.ws-browser-mkdir #wsMkdirInp'))`, '新建目录表单展开');
}

async function inspectGeometry(cdp, label) {
  const metrics = await cdp.evalJs(`(() => {
    const rect = element => {
      const r = element.getBoundingClientRect();
      return {left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:r.width, height:r.height};
    };
    const panel = document.querySelector('#sheetPanel');
    const fields = ['wsPathInp', 'wsFilterInp', 'wsMkdirInp', 'wsNameInp'].map(id => document.getElementById(id)).filter(Boolean);
    const firstRow = document.querySelector('.ws-dir-row');
    const enter = firstRow?.querySelector('.ws-dir-enter');
    const pick = firstRow?.querySelector('.ws-dir-pick');
    const current = document.querySelector('.ws-browser-cur');
    const footButton = document.querySelector('.ws-browser-foot .solid-btn');
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      panel: panel ? rect(panel) : null,
      fonts: fields.map(el => ({id:el.id, size:parseFloat(getComputedStyle(el).fontSize)})),
      enter: enter ? rect(enter) : null,
      pick: pick ? rect(pick) : null,
      current: current ? rect(current) : null,
      footButton: footButton ? rect(footButton) : null,
    };
  })()`);
  assert.ok(metrics.panel, `${label} 弹窗面板存在`);
  assert.ok(metrics.scrollWidth <= metrics.innerWidth, `${label} 页面横向溢出 ${metrics.scrollWidth}>${metrics.innerWidth}`);
  assert.ok(metrics.panel.left >= 0 && metrics.panel.right <= metrics.innerWidth + 0.5, `${label} 弹窗横向越界 ${JSON.stringify(metrics.panel)}`);
  assert.ok(metrics.panel.bottom <= metrics.innerHeight + 0.5, `${label} 弹窗底部越界 ${JSON.stringify(metrics.panel)}`);
  for (const field of metrics.fonts) assert.ok(field.size >= 16, `${label} ${field.id} 字号不足 ${field.size}`);
  assert.ok(metrics.enter && metrics.pick, `${label} 首行进入与选用按钮存在`);
  assert.ok(metrics.enter.right <= metrics.pick.left + 0.5, `${label} 首行按钮重叠 ${JSON.stringify({enter:metrics.enter, pick:metrics.pick})}`);
  assert.ok(metrics.current && metrics.footButton, `${label} 底部当前目录与选用按钮存在`);
  const horizontallySeparated = metrics.current.right <= metrics.footButton.left + 0.5 || metrics.footButton.right <= metrics.current.left + 0.5;
  const verticallySeparated = metrics.current.bottom <= metrics.footButton.top + 0.5 || metrics.footButton.bottom <= metrics.current.top + 0.5;
  assert.ok(horizontallySeparated || verticallySeparated, `${label} 底部区域重叠 ${JSON.stringify({current:metrics.current, footButton:metrics.footButton})}`);
  return metrics;
}

async function prepareAppsMkdir(cdp) {
  await navigateDirectory(cdp, '/data/apps');
  await expandMkdir(cdp);
}

async function verifyRemoteFlow(cdp, fixture) {
  await expandBrowser(cdp);
  await navigateDirectory(cdp, '/');
  const rootState = await cdp.evalJs(`(() => ({
    names:[...document.querySelectorAll('.ws-dir-name')].map(el => el.textContent.trim()),
    up:document.querySelector('[data-ws-up]').disabled,
    mkdir:document.querySelector('[data-ws-mkdir-toggle]').disabled,
    pick:document.querySelector('.ws-browser-foot [data-ws-pick]').disabled,
    hint:document.querySelector('.ws-browser-cur small')?.textContent.trim() || '',
    path:document.querySelector('.ws-browser-cur .mono')?.textContent,
  }))()`);
  assert.deepEqual(rootState.names, ['data', 'opt', 'tmp'], '根目录仅显示允许的目录');
  for (const hidden of ['etc', 'proc', 'root']) assert.ok(!rootState.names.includes(hidden), `根目录隐藏敏感目录 ${hidden}`);
  assert.equal(rootState.up, true, '根目录上级按钮禁用');
  assert.equal(rootState.mkdir, true, '根目录新建按钮禁用');
  assert.equal(rootState.pick, true, '根目录选用当前目录按钮禁用');
  assert.equal(rootState.hint, '请选择或新建具体子文件夹', '根目录选用提示');
  assert.equal(rootState.path, '/', '根目录当前路径');
  assert.equal(await cdp.evalJs(`fetch('/api/workspaces/browse?path=%2Fetc').then(r => r.status)`), 400, '敏感目录接口返回 400');

  await navigateDirectory(cdp, '/data');
  await navigateDirectory(cdp, '/data/apps');
  const crumbs = await cdp.evalJs(`[...document.querySelectorAll('.ws-browser-crumbs .ws-crumb')].map(el => el.textContent.trim())`);
  assert.deepEqual(crumbs, ['/', 'data', 'apps'], '/data/apps 面包屑');
  assert.equal(await cdp.evalJs(`document.querySelector('.ws-browser-cur .mono')?.textContent`), '/data/apps', '/data/apps 当前路径');

  await cdp.typeText('#wsFilterInp', 'demo-a');
  await cdp.waitFor(`document.querySelectorAll('.ws-dir-row').length === 1 && document.querySelector('.ws-dir-name')?.textContent.trim() === 'demo-a (git)'`, '目录即时筛选');
  assert.equal(await cdp.evalJs(`document.activeElement?.id`), 'wsFilterInp', '筛选后输入框保持焦点');
  await cdp.click('[data-ws-nav="/data/apps/demo-a (git)"]');
  await cdp.waitFor(`document.querySelector('.ws-browser-cur .mono')?.textContent === '/data/apps/demo-a (git)' && document.querySelector('.ws-browser-card')?.getAttribute('aria-busy') === 'false'`, '下钻 Git 子目录');
  assert.equal(await cdp.evalJs(`document.querySelector('#wsFilterInp').value`), '', '下钻后筛选词自动清空');
  await cdp.click('[data-ws-up]');
  await cdp.waitFor(`document.querySelector('.ws-browser-cur .mono')?.textContent === '/data/apps' && document.querySelector('.ws-browser-card')?.getAttribute('aria-busy') === 'false'`, '返回上级目录');

  await expandMkdir(cdp);
  await inspectGeometry(cdp, '1440x900 light');
  await cdp.screenshot('desktop-1440-vps-light.png');
  await cdp.typeText('#wsMkdirInp', 'fresh-vps-dir');
  await cdp.click('[data-ws-mkdir-submit]');
  await cdp.waitFor(`document.querySelector('.ws-browser-cur .mono')?.textContent === '/data/apps/fresh-vps-dir' && document.querySelector('.ws-browser-card')?.getAttribute('aria-busy') === 'false'`, '创建并自动进入新目录');
  await waitForFixture(fixture, () => fixture.calls.some(call => call.method === 'POST' && call.path === '/api/workspaces/mkdir' && call.body?.name === 'fresh-vps-dir'), '新建目录接口');
  const patchBefore = fixture.calls.filter(call => call.method === 'PATCH' && call.path === `/api/threads/${threadId}`).length;
  await cdp.click('.ws-browser-foot [data-ws-pick]');
  await cdp.waitFor(`document.querySelector('#sheetOverlay').hidden`, '选用目录后弹窗关闭');
  await waitForFixture(fixture, () => fixture.calls.filter(call => call.method === 'PATCH' && call.path === `/api/threads/${threadId}`).length > patchBefore, '活跃会话工作目录更新接口');
  const patch = fixture.calls.filter(call => call.method === 'PATCH' && call.path === `/api/threads/${threadId}`).at(-1);
  assert.equal(patch.body.workspace_dir, '/data/apps/fresh-vps-dir', '活跃会话 workspace_dir 更新值');
}

async function verifySidebarFlow(cdp, fixture, label, screenshotName) {
  assert.equal(await cdp.evalJs(`Boolean(document.querySelector('#wsNameInp') && document.querySelector('#wsPathInp') && document.querySelector('#wsFilterInp'))`), false, '未展开时筛选框不提前渲染');
  await expandBrowser(cdp);
  assert.equal(await cdp.evalJs(`Boolean(document.querySelector('#wsNameInp') && document.querySelector('#wsPathInp') && document.querySelector('#wsFilterInp'))`), true, '侧栏添加表单三个输入框存在');
  await prepareAppsMkdir(cdp);
  const metrics = await inspectGeometry(cdp, label);
  assert.ok(metrics.fonts.some(field => field.id === 'wsNameInp'), `${label} 校验名称输入框字号`);
  if (screenshotName) await cdp.screenshot(screenshotName);
  const postBefore = fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/workspaces').length;
  await cdp.click('[data-ws-pick="/data/apps/demo-b"]');
  await cdp.waitFor(`document.querySelector('#sheetOverlay').hidden`, `${label} 添加侧栏文件夹后关闭`);
  await waitForFixture(fixture, () => fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/workspaces').length > postBefore, `${label} 添加工作区接口`);
  const post = fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/workspaces').at(-1);
  assert.equal(post.body.path, '/data/apps/demo-b', `${label} 添加工作区路径`);
}

async function verifyNativeFlow(cdp, fixture) {
  assert.equal(await cdp.evalJs(`document.querySelector('[data-ws-native-pick]')?.textContent.trim()`), '选择本机文件夹', '原生壳选择按钮文案');
  assert.equal(await cdp.evalJs(`document.querySelector('[data-ws-browse-toggle]')?.textContent.trim()`), '列表浏览', '原生壳列表浏览按钮收起态文案');
  await expandBrowser(cdp, { expectRemote: false });
  const addRow = await cdp.evalJs(`(() => {
    const nodes = [
      ['input', document.querySelector('#wsPathInp')],
      ['native', document.querySelector('[data-ws-native-pick]')],
      ['browse', document.querySelector('[data-ws-browse-toggle]')],
      ['add', document.querySelector('#addWsForm [type="submit"]')],
    ];
    return nodes.map(([name, element]) => {
      if (!element) throw new Error('原生壳添加表单缺少 ' + name);
      const rect = element.getBoundingClientRect();
      return { name, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, centerY: rect.top + rect.height / 2 };
    });
  })()`);
  assert.deepEqual(addRow.map(item => item.name), ['input', 'native', 'browse', 'add'], '原生壳添加表单元素顺序');
  for (let index = 1; index < addRow.length; index++) {
    assert.ok(addRow[index - 1].right <= addRow[index].left + 0.5, `原生壳添加表单元素顺序或重叠 ${JSON.stringify(addRow)}`);
    assert.ok(Math.abs(addRow[index].centerY - addRow[0].centerY) <= 0.5, `原生壳添加表单未同行 ${JSON.stringify(addRow)}`);
  }
  console.log('PASS desktop-1440-local-native 添加表单同行中心 y：' + addRow.map(item => `${item.name}=${item.centerY.toFixed(2)}`).join(', '));
  await cdp.screenshot('desktop-1440-local-native.png');
  const patchBefore = fixture.calls.filter(call => call.method === 'PATCH' && call.path === `/api/threads/${threadId}`).length;
  await cdp.click('[data-ws-native-pick]');
  await cdp.waitFor(`document.querySelector('#sheetOverlay').hidden`, '原生选目录后弹窗关闭');
  await waitForFixture(fixture, () => fixture.calls.filter(call => call.method === 'PATCH' && call.path === `/api/threads/${threadId}`).length > patchBefore, '原生目录切换会话接口');
  const patch = fixture.calls.filter(call => call.method === 'PATCH' && call.path === `/api/threads/${threadId}`).at(-1);
  assert.equal(patch.body.workspace_dir, '/Users/local/my-repo', '原生壳目录直接切换值');  // privacy-audit: ignore
  assert.deepEqual(await cdp.evalJs(`window.__nativePickCalls`), [{ defaultPath: '/data/apps/fresh-vps-dir' }], '原生桥接仅调用一次并携带默认目录');
}

async function main() {
  assert.ok(fs.existsSync(path.join(staticRoot, 'app.js')), '缺少构建产物 static/app.js');
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
  for (const filename of expectedShots) fs.rmSync(path.join(shotDir || os.tmpdir(), filename), { force: true });
  const fixture = await startServer();
  let cdp;
  try {
    cdp = await launchChromium();
    await openPage(cdp, fixture, { width: 1440, height: 900, theme: 'light' });
    await verifyRemoteFlow(cdp, fixture);
    console.log('PASS 1440x900 light：远程根目录、敏感目录、下钻、筛选焦点、新建与活跃会话切换');

    await openPage(cdp, fixture, { width: 1440, height: 900, theme: 'dark' });
    await expandBrowser(cdp);
    await prepareAppsMkdir(cdp);
    await inspectGeometry(cdp, '1440x900 dark');
    await cdp.screenshot('desktop-1440-vps-dark.png');
    console.log('PASS 1440x900 dark：远程目录浏览器几何与字号');

    await openPage(cdp, fixture, { width: 1440, height: 900, theme: 'light', native: true });
    await verifyNativeFlow(cdp, fixture);
    console.log('PASS 1440x900 light：本机桌面原生壳选目录桥接');

    await openPage(cdp, fixture, { width: 1024, height: 768, theme: 'light' });
    await expandBrowser(cdp);
    await prepareAppsMkdir(cdp);
    await inspectGeometry(cdp, '1024x768 light');
    await cdp.screenshot('ipad-1024-landscape.png');
    console.log('PASS 1024x768 light：iPad 横屏远程目录浏览器');

    await openPage(cdp, fixture, { width: 820, height: 1180, theme: 'light', sidebar: true });
    await verifySidebarFlow(cdp, fixture, '820x1180 light 侧栏', 'ipad-820-portrait-sidebar.png');
    console.log('PASS 820x1180 light：侧栏添加文件夹弹窗与目录选用');

    await openPage(cdp, fixture, { width: 390, height: 844, theme: 'light' });
    await expandBrowser(cdp);
    await prepareAppsMkdir(cdp);
    await inspectGeometry(cdp, '390x844 light');
    await cdp.screenshot('mobile-390-vps-light.png');
    console.log('PASS 390x844 light：手机远程目录浏览器');

    await openPage(cdp, fixture, { width: 390, height: 844, theme: 'light', sidebar: true });
    await verifySidebarFlow(cdp, fixture, '390x844 light 侧栏', '');
    console.log('PASS 390x844 light：手机抽屉侧栏添加文件夹弹窗与目录选用');

    await openPage(cdp, fixture, { width: 390, height: 844, theme: 'dark' });
    await expandBrowser(cdp);
    await prepareAppsMkdir(cdp);
    await inspectGeometry(cdp, '390x844 dark');
    console.log('PASS 390x844 dark：手机深色远程目录浏览器');

    assert.deepEqual(cdp.errors, [], `页面运行错误 ${JSON.stringify(cdp.errors)}`);
    if (shotDir) {
      for (const filename of expectedShots) {
        const file = path.join(shotDir, filename);
        assert.ok(fs.existsSync(file) && fs.statSync(file).size > 1000, `截图未落盘或为空 ${file}`);
      }
    }
    console.log(`验收通过：四视口、浅深主题、远程浏览、侧栏添加、原生桥接；截图 ${shotDir ? expectedShots.length + ' 张 -> ' + shotDir : '未启用'}`);
  } finally {
    if (cdp) cdp.close();
    await fixture.close();
  }
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
