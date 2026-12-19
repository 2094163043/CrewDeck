'use strict';
// 四端真机刷新反馈与目视验收：
// 直接托管真实构建后的 static/index.html 与 /static/* 资源，通过本地最小接口夹具驱动生产页面，
// 验证「立即重载、新页面就绪后展示已刷新 ✓」的完整时序、草稿恢复、一次性标记消费、
// 普通刷新不误触发、窄屏轻提示、二级浮层无遮挡截断、零横向溢出与零控制台报错。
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
const shotDir = '/tmp/refresh-qa-20261219';
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const threadId = 'abcdef123456';
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

// 工作台就绪所需的最小启动载荷；结构与生产 /api/bootstrap 契约保持一致。
const bootstrap = {
  ok: true,
  app_title: 'CrewDeck',
  auth_required: false,
  authenticated: true,
  tailnet_only: true,
  default_workspace: '/workspace/demo',
  workspaces: [{ id: 'demo', name: '验收工作区', path: '/workspace/demo' }],
  threads: [{
    id: threadId,
    title: '刷新反馈验收会话',
    engine: 'codex',
    model: 'gpt-5.4',
    status: 'idle',
    running: false,
    pinned: 0,
    inbox_kind: null,
    inbox_excerpt: '',
    workspace_dir: '/workspace/demo',
    updated_at: 1796650000,
    created_at: 1796640000,
  }],
  engines: [
    {
      id: 'codex', name: 'Codex', installed: true, logged_in: true, default_model: 'gpt-5.4',
      preset_models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }, { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' }],
    },
    {
      id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon',
      preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
    },
  ],
  engine_accounts: {
    codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  },
  custom_providers: [],
  exits: [{ id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'direct' }],
  pc_hosts: [],
  pc_sessions_deferred: true,
  context_windows: {},
  active_runs: [],
  local_gateways: [],
  gateway_plugin_config: {},
  custom_exits: {},
  workbench_customization: {},
  ui_prefs: { browser_notify: false, task_popup_notify: false, show_unauth_engines: false, show_local_gateways: false },
  auth: { access_mode: 'private', has_password: false, username: 'admin', unlocked: true },
  has_password: false,
  thread_history_enabled: true,
};

const threadDetail = {
  thread: { ...bootstrap.threads[0] },
  messages: [],
  has_more_messages: false,
  oldest_message_id: null,
  total_messages: 0,
  queued_prompts: [],
};

function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

// 本地最小 HTTP 夹具：托管真实静态产物，提供鉴权/启动/线程/推送/SW 响应与 /ws/events 握手。
async function startFixture() {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const json = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') req.resume();
    if (pathname === '/api/auth/status') {
      return json({ ok: true, access_mode: 'private', has_password: false, unlocked: true, username: 'admin' });
    }
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/threads') return json({ ok: true, threads: bootstrap.threads });
    if (pathname === `/api/threads/${threadId}`) return json(threadDetail);
    if (pathname === '/api/inbox') return json({ items: [], pending_count: 0, counts: { all: 0 } });
    if (pathname === '/api/usage/summary') {
      return json({ quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [] } });
    }
    if (pathname === '/api/dots/overview') return json({ tasks: [], recent_runs: [] });
    if (pathname === '/api/im/config') {
      return json({ ok: true, defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {}, pairing: {}, status: {} });
    }
    if (pathname === '/api/client/config') {
      return json({ github_repo: 'tailaihq/tail-ai', mirror_mode: 'github_mirror', auto_sync_assets: false });
    }
    if (pathname === '/api/client/releases') return json({ platforms: {} });
    if (pathname === '/api/push/config') return json({ ok: true, enabled: false, channels: {} });
    if (pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: bootstrap.ui_prefs });
    if (pathname.startsWith('/api/')) return json({ ok: true });
    if (pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' });
      return res.end('/* 刷新验收夹具空 Service Worker，仅用于验证更新检查路径 */');
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (pathname === '/manifest.webmanifest') {
      const file = path.join(staticRoot, 'manifest.webmanifest');
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': mime['.webmanifest'], 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(file));
      }
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(staticRoot, 'index.html')));
    }
    if (pathname.startsWith('/static/')) {
      const file = path.resolve(staticRoot, '.' + pathname.slice('/static'.length));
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
    if (pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => {
      if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 2, 3, 232]));
    });
    sendWs(socket, { type: 'events_snapshot', threads: bootstrap.threads, context_windows: {} });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`,
    close() {
      for (const socket of sockets) socket.destroy();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

// 每个新文档启动前注入：跳过引导、固定主题、记录刷新点击与离场快照、包装标记读取以识别 completeStartup 消费时刻。
function buildInitScript(theme) {
  return `(() => {
    try {
      localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
      localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() }));
      localStorage.removeItem('tailai_ui_prefs_v1');
      localStorage.removeItem('tailai:shell:v17');
    } catch (_) {}
    window.__refreshQa = {
      doc: String(performance.timeOrigin) + ':' + Math.random().toString(36).slice(2),
      lastClick: null,
      feedbackConsumedAt: 0
    };
    // 捕获阶段记录刷新按钮点击时刻，用于计算点击到导航离场的真实间隔。
    window.addEventListener('click', event => {
      const target = event.target && event.target.closest ? event.target.closest('#topRefreshBtn') : null;
      if (!target) return;
      window.__refreshQa.lastClick = { id: target.id, at: performance.now() };
    }, true);
    // 导航离场前快照按钮加载态、一次性标记与草稿，存入 sessionStorage 供新页面断言。
    window.addEventListener('pagehide', () => {
      const q = window.__refreshQa;
      if (!q || !q.lastClick) return;
      const top = document.getElementById('topRefreshBtn');
      const text = node => (node ? String(node.textContent || '').trim() : '');
      const marker = (() => { try { return sessionStorage.getItem('tailai_reload_done_v1'); } catch (_) { return null; } })();
      const draft = (() => { try { return sessionStorage.getItem('tailai_reload_draft_v1'); } catch (_) { return null; } })();
      const snap = {
        clickedId: q.lastClick.id,
        clickAt: q.lastClick.at,
        navigatingAt: performance.now(),
        deltaMs: performance.now() - q.lastClick.at,
        top: {
          spinning: Boolean(top?.classList.contains('is-spinning')),
          busy: top?.getAttribute('aria-busy'),
          disabled: Boolean(top?.disabled),
          text: text(top),
          hasSvg: Boolean(top?.querySelector('svg'))
        },
        markerRaw: marker,
        draftRaw: draft
      };
      try { sessionStorage.setItem('__refresh_qa_probe_v1', JSON.stringify(snap)); } catch (_) {}
    });
    // 包装 sessionStorage.getItem：consumeReloadDoneFeedback 读取一次性标记时记录时刻，作为新页面就绪信号。
    try {
      const proto = Object.getPrototypeOf(window.sessionStorage);
      const originalGet = proto.getItem;
      if (!proto.__refreshQaWrapped) {
        proto.getItem = function(key) {
          const value = originalGet.call(this, key);
          if (key === 'tailai_reload_done_v1' && window.__refreshQa && !window.__refreshQa.feedbackConsumedAt) {
            window.__refreshQa.feedbackConsumedAt = performance.now();
          }
          return value;
        };
        proto.__refreshQaWrapped = true;
      }
    } catch (_) {}
  })();`;
}

async function launchBrowser(binary, profile) {
  const child = spawn(binary, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--no-proxy-server', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore' });
  let port = 0;
  for (let i = 0; i < 200; i++) {
    const file = path.join(profile, 'DevToolsActivePort');
    if (fs.existsSync(file)) {
      port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
      if (port) break;
    }
    await sleep(40);
  }
  assert.ok(port, 'Chromium 调试端口启动超时');
  let tabs = null;
  for (let i = 0; i < 40; i++) {
    try {
      tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
      if (Array.isArray(tabs) && tabs.some(tab => tab.type === 'page')) break;
    } catch (_) {}
    await sleep(50);
  }
  const tab = tabs && tabs.find(item => item.type === 'page');
  assert.ok(tab?.webSocketDebuggerUrl, '未找到可调试的页面目标');
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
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
      const detail = message.params.exceptionDetails;
      errors.push('pageerror: ' + (detail?.exception?.description || detail?.text || '未知页面异常'));
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      const type = message.params.type;
      if (type === 'error' || type === 'warning' || type === 'assert') {
        const text = message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' ');
        errors.push(`console.${type === 'warning' ? 'warn' : type}: ${text}`);
      }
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
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('CDP 调用超时：' + method));
    }, 15000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
    }
    return result.result?.value;
  };
  const waitFor = async (expression, label, timeout = 10000, interval = 20) => {
    const deadline = Date.now() + timeout;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await evalJs(expression);
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await sleep(interval);
    }
    throw new Error('等待超时：' + label + (lastError ? '（最后错误：' + lastError.message + '）' : ''));
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  return {
    child, send, evalJs, waitFor, errors,
    close() {
      try { ws.close(); } catch (_) {}
      try { child.kill('SIGKILL'); } catch (_) {}
    },
  };
}

// 真实点击（触控端走触摸事件，桌面端走鼠标事件）；点击前校验目标未被遮挡且可命中。
async function clickSelector(cdp, selector, options = {}) {
  const { touch = false, label = selector } = options;
  const point = await cdp.waitFor(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled || !el.getClientRects().length) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) return null;
    return { x, y };
  })()`, `可点击目标 ${label}`, 8000, 20);
  if (touch) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y, radiusX: 2, radiusY: 2, force: 1 }] });
    await sleep(20);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  }
  await sleep(30);
}

async function pressEscape(cdp) {
  const params = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
  await sleep(30);
}

async function screenshot(cdp, name, settleMs = 0) {
  if (settleMs) await sleep(settleMs);
  try {
    await cdp.evalJs('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
  } catch (_) {}
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
  const file = path.join(shotDir, name);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  assert.ok(fs.statSync(file).size > 1000, '截图为空：' + name);
  console.log('  截图留证：' + file);
}

async function fullPageScreenshot(cdp, name) {
  const metrics = await cdp.send('Page.getLayoutMetrics');
  const size = metrics.cssContentSize || metrics.contentSize;
  const width = Math.max(1, Math.ceil(Number(size?.width) || 0));
  const height = Math.max(1, Math.ceil(Number(size?.height) || 0));
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: true,
    clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  const file = path.join(shotDir, name);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  assert.ok(fs.statSync(file).size > 1000, '长截图为空：' + name);
  console.log('  长图留证：' + file);
}

// 等待新文档启动完成：readyState 完整、completeStartup 已消费刷新标记、顶部「更多」控制器已挂载且已解锁。
async function waitStartupReady(cdp, oldDoc, label, timeout = 12000) {
  await cdp.waitFor(`(() => {
    const q = window.__refreshQa;
    if (!q || q.doc === ${JSON.stringify(oldDoc || '')}) return false;
    if (document.readyState !== 'complete') return false;
    if (!q.feedbackConsumedAt) return false;
    if (document.documentElement.getAttribute('data-auth-locked') === '1') return false;
    if (!document.getElementById('sideSettingsBtn')) return false;
    if (!document.getElementById('topMoreBtn')) return false;
    if (document.getElementById('lockOverlay') && !document.getElementById('lockOverlay').hidden) return false;
    return true;
  })()`, label, timeout, 20);
  await sleep(60);
  return cdp.evalJs('window.__refreshQa.doc');
}

async function assertNoOverflow(cdp, label) {
  const info = await cdp.evalJs(`({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body ? document.body.scrollWidth : 0
  })`);
  assert.ok(info.scrollWidth <= info.innerWidth,
    `${label} 出现横向溢出：scrollWidth=${info.scrollWidth} innerWidth=${info.innerWidth}`);
}

async function readProbe(cdp) {
  const raw = await cdp.evalJs(`(() => {
    const value = sessionStorage.getItem('__refresh_qa_probe_v1');
    sessionStorage.removeItem('__refresh_qa_probe_v1');
    return value;
  })()`);
  assert.ok(raw, '重载前应写入刷新离场探针快照');
  return JSON.parse(raw);
}

// 校验离场探针：点击后保持旋转禁用态、未提前显示已刷新、无 700ms 人工等待、一次性标记与草稿已写入。
function assertProbe(probe, expected, label) {
  assert.equal(probe.clickedId, expected.clickedId, `${label} 点击源按钮异常`);
  assert.ok(probe.deltaMs >= 0 && probe.deltaMs < 700,
    `${label} 点击到导航离场耗时 ${Math.round(probe.deltaMs)}ms，疑似仍存在 700ms 人工阻塞`);
  for (const [name, state] of [['top', probe.top]]) {
    assert.equal(state.spinning, true, `${label} 重载前 ${name} 刷新按钮未保持 is-spinning`);
    assert.equal(state.busy, 'true', `${label} 重载前 ${name} 刷新按钮 aria-busy 异常`);
    assert.equal(state.disabled, true, `${label} 重载前 ${name} 刷新按钮未保持 disabled`);
    assert.ok(!state.text.includes('已刷新') && !state.text.includes('✓'),
      `${label} 重载前 ${name} 刷新按钮提前渲染了完成文案：${state.text}`);
  }
  assert.ok(probe.markerRaw, `${label} 重载前未写入 tailai_reload_done_v1 标记`);
  const marker = JSON.parse(probe.markerRaw);
  assert.equal(marker.source, expected.source, `${label} 一次性标记 source 异常`);
  assert.ok(Number.isFinite(marker.ts) && marker.ts > 0, `${label} 一次性标记 ts 非法`);
  assert.ok(Date.now() - marker.ts >= 0 && Date.now() - marker.ts < 15000, `${label} 一次性标记时间戳偏差过大`);
  if (expected.draftText !== undefined) {
    assert.ok(probe.draftRaw, `${label} 重载前未写入刷新草稿`);
    const draft = JSON.parse(probe.draftRaw);
    assert.equal(draft.text, expected.draftText, `${label} 刷新草稿内容异常`);
    assert.equal(draft.scope, 'cloud', `${label} 刷新草稿作用域异常`);
    assert.equal(draft.id, '', `${label} 无活跃会话时刷新草稿 id 应为空`);
  }
  return marker;
}

// 桌面端完整流程：侧栏刷新胶囊 + 草稿恢复 + 图标恢复 + 普通刷新不误触发 + 更多菜单刷新轻提示。
async function runDesktopScenario(cdp, fixture, vp, shots) {
  const label = vp.name;
  const doc0 = await waitStartupReady(cdp, '', `${label} 首屏就绪`);
  await sleep(260);
  await assertNoOverflow(cdp, `${label} 首屏`);
  const promptFont = await cdp.evalJs(`parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize)`);
  if (vp.touch) assert.ok(promptFont >= 16, `${label} 触控端输入框字号不足 16px：${promptFont}`);
  const baseline = await cdp.evalJs(`(() => {
    const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const footer = document.querySelector('.settings-footer');
    const ids = ['sideSettingsBtn', 'themeBtn'];
    return {
      sidebarWidth: document.getElementById('sidebar').getBoundingClientRect().width,
      footerHeight: footer.getBoundingClientRect().height,
      children: Object.fromEntries(ids.map(id => [id, rect(document.getElementById(id))])),
      removed: { sideRefresh: Boolean(document.getElementById('sideRefreshBtn')), sideExtensions: Boolean(document.getElementById('sideExtensionsBtn')) },
    };
  })()`);
  assert.equal(baseline.removed.sideRefresh, false, `${label} 左下角应已移除 #sideRefreshBtn`);
  assert.equal(baseline.removed.sideExtensions, false, `${label} 左下角应已移除 #sideExtensionsBtn`);
  await screenshot(cdp, `${shots.prefix}_01_initial.png`);
  await fullPageScreenshot(cdp, `${shots.prefix}_01_initial_full.png`);

  // ===== 顶栏「…」更多菜单刷新：输入未发送草稿后点击「刷新会话」 =====
  const draftText = `刷新后恢复草稿-${vp.theme}-${Date.now()}`;
  const focused = await cdp.evalJs(`(() => {
    const input = document.getElementById('promptInput');
    input.focus();
    return document.activeElement === input;
  })()`);
  assert.equal(focused, true, `${label} 无法聚焦输入框`);
  await cdp.send('Input.insertText', { text: draftText });
  await sleep(60);
  assert.equal(await cdp.evalJs(`document.getElementById('promptInput').value`), draftText, `${label} 输入草稿失败`);

  const beforeClickDoc = await cdp.evalJs('window.__refreshQa.doc');
  const clickAt = Date.now();
  await clickSelector(cdp, '#topMoreBtn', { touch: vp.touch, label: `${label} 打开更多菜单刷新` });
  await cdp.waitFor(`!document.getElementById('sheetOverlay').hidden && Boolean(document.querySelector('#sheetBody .top-more-sheet'))`,
    `${label} 更多菜单打开`, 5000, 20);
  await sleep(120);
  await clickSelector(cdp, '[data-more-proxy="topRefreshBtn"]', { touch: vp.touch, label: `${label} 更多菜单刷新会话` });
  await cdp.waitFor(`(() => {
    const q = window.__refreshQa;
    if (!q || q.doc === ${JSON.stringify(beforeClickDoc)}) return false;
    if (document.readyState !== 'complete' || !q.feedbackConsumedAt) return false;
    const toast = document.getElementById('uxToast');
    return Boolean(toast && !toast.hidden && toast.textContent.includes('已刷新 ✓'));
  })()`, `${label} 新页面轻提示反馈`, 12000, 10);
  const feedbackAt = Date.now();
  const totalReloadMs = feedbackAt - clickAt;
  console.log(`  ${label} 点击→新页面反馈耗时 ${totalReloadMs}ms`);
  assert.ok(totalReloadMs < 1800, `${label} 总重载耗时异常偏长：${totalReloadMs}ms`);

  const probe = await readProbe(cdp);
  assertProbe(probe, { clickedId: 'topRefreshBtn', source: 'top', draftText }, label);

  // 轻提示几何与文案断言：单行、不溢出、底栏仅留设置与主题、草稿恢复、标记清空。
  const feedback = await cdp.evalJs(`(() => {
    const toast = document.getElementById('uxToast');
    const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const footer = document.querySelector('.settings-footer');
    const sideSettings = document.getElementById('sideSettingsBtn');
    const themeBtn = document.getElementById('themeBtn');
    return {
      toastHidden: toast.hidden,
      toastText: toast.textContent.trim(),
      toastRect: rect(toast),
      footer: rect(footer),
      footerScrollWidth: footer.scrollWidth,
      footerClientWidth: footer.clientWidth,
      sidebarWidth: document.getElementById('sidebar').getBoundingClientRect().width,
      sideSettings: { display: getComputedStyle(sideSettings).display, rect: rect(sideSettings), scrollWidth: sideSettings.scrollWidth, clientWidth: sideSettings.clientWidth },
      themeBtn: { display: getComputedStyle(themeBtn).display, rect: rect(themeBtn) },
      removed: { sideRefresh: Boolean(document.getElementById('sideRefreshBtn')), sideExtensions: Boolean(document.getElementById('sideExtensionsBtn')) },
      marker: sessionStorage.getItem('tailai_reload_done_v1'),
      draftValue: document.getElementById('promptInput').value,
      draftMarker: sessionStorage.getItem('tailai_reload_draft_v1'),
      promptFontSize: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize),
      scrollWidthDoc: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      authLocked: document.documentElement.getAttribute('data-auth-locked'),
      lockHidden: document.getElementById('lockOverlay') ? document.getElementById('lockOverlay').hidden : true,
    };
  })()`);
  assert.equal(feedback.toastHidden, false, `${label} 重载后未显示轻提示`);
  assert.equal(feedback.toastText, '已刷新 ✓', `${label} 轻提示文案异常：${feedback.toastText}`);
  assert.ok(feedback.toastRect.width > 0 && feedback.toastRect.height > 0, `${label} 轻提示尺寸为零`);
  assert.ok(feedback.toastRect.left >= -1 && feedback.toastRect.right <= feedback.innerWidth + 1
    && feedback.toastRect.top >= -1 && feedback.toastRect.bottom <= feedback.innerHeight + 1,
    `${label} 轻提示超出视口：${JSON.stringify(feedback.toastRect)}`);
  assert.equal(feedback.removed.sideRefresh, false, `${label} 左下角应已移除 #sideRefreshBtn`);
  assert.equal(feedback.removed.sideExtensions, false, `${label} 左下角应已移除 #sideExtensionsBtn`);
  assert.notEqual(feedback.sideSettings.display, 'none', `${label} 左下角设置按钮被隐藏`);
  assert.notEqual(feedback.themeBtn.display, 'none', `${label} 左下角主题按钮被隐藏`);
  assert.ok(feedback.sideSettings.rect.width > 0 && feedback.sideSettings.rect.height > 0, `${label} 设置按钮尺寸异常`);
  assert.ok(feedback.themeBtn.rect.width > 0 && feedback.themeBtn.rect.height > 0, `${label} 主题按钮尺寸异常`);
  assert.ok(feedback.sideSettings.scrollWidth <= feedback.sideSettings.clientWidth + 1, `${label} 设置按钮文字被挤压截断`);
  assert.ok(Math.abs(feedback.themeBtn.rect.width - baseline.children.themeBtn.width) <= 0.5, `${label} 主题按钮宽度被挤动`);
  assert.ok(Math.abs((feedback.footer.bottom - feedback.footer.top) - baseline.footerHeight) <= 1.5,
    `${label} 底栏高度跳动`);
  assert.ok(Math.abs(feedback.sidebarWidth - baseline.sidebarWidth) <= 0.5, `${label} 侧栏宽度跳动`);
  assert.ok(feedback.footerScrollWidth <= feedback.footerClientWidth + 1, `${label} 底栏出现横向溢出`);
  assert.equal(feedback.marker, null, `${label} 一次性刷新标记未被消费清空`);
  assert.equal(feedback.draftValue, draftText, `${label} 重载后未恢复输入草稿`);
  assert.equal(feedback.draftMarker, null, `${label} 草稿临时标记未被清理`);
  if (vp.touch) assert.ok(feedback.promptFontSize >= 16, `${label} 重载后触控端输入框字号不足 16px：${feedback.promptFontSize}`);
  else assert.ok(Math.abs(feedback.promptFontSize - promptFont) <= 0.5, `${label} 重载后输入框字号异常：${feedback.promptFontSize}`);
  assert.equal(feedback.authLocked, null, `${label} 解锁状态异常`);
  assert.equal(feedback.lockHidden, true, `${label} 锁屏层未隐藏`);
  assert.ok(feedback.scrollWidthDoc <= feedback.innerWidth,
    `${label} 轻提示态横向溢出：${feedback.scrollWidthDoc} > ${feedback.innerWidth}`);
  await screenshot(cdp, `${shots.prefix}_02_toast.png`, 120);

  // ~1.5s 后轻提示自动隐藏，不残留完成态。
  await cdp.waitFor(`document.getElementById('uxToast').hidden === true`, `${label} 轻提示自动隐藏`, 2500, 30);
  const restored = await cdp.evalJs(`(() => {
    const top = document.getElementById('topRefreshBtn');
    const toast = document.getElementById('uxToast');
    return {
      topText: top.textContent.trim(),
      topFeedback: top.classList.contains('is-feedback-ok'),
      toastHidden: toast.hidden,
      marker: sessionStorage.getItem('tailai_reload_done_v1'),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  })()`);
  assert.equal(restored.topText, '', `${label} 刷新后顶栏按钮残留文案：${restored.topText}`);
  assert.equal(restored.topFeedback, false, `${label} 刷新后顶栏按钮残留完成态`);
  assert.equal(restored.toastHidden, true, `${label} 轻提示未按时隐藏`);
  assert.equal(restored.marker, null, `${label} 恢复后刷新标记异常`);
  assert.ok(restored.scrollWidth <= restored.innerWidth, `${label} 恢复态横向溢出`);
  await screenshot(cdp, `${shots.prefix}_03_restored.png`);

  // ===== 普通浏览器刷新（Page.reload）：没有一次性标记，不得误触发任何已刷新反馈 =====
  const beforePlainReloadDoc = await cdp.evalJs('window.__refreshQa.doc');
  await cdp.send('Page.reload', { ignoreCache: true });
  await waitStartupReady(cdp, beforePlainReloadDoc, `${label} 普通刷新就绪`);
  await sleep(160);
  const plain = await cdp.evalJs(`(() => {
    const top = document.getElementById('topRefreshBtn');
    const toast = document.getElementById('uxToast');
    return {
      topText: top.textContent.trim(),
      topFeedback: top.classList.contains('is-feedback-ok'),
      topHasSvg: Boolean(top.querySelector('svg')),
      toastHidden: toast.hidden,
      toastText: toast.textContent.trim(),
      marker: sessionStorage.getItem('tailai_reload_done_v1'),
      probe: sessionStorage.getItem('__refresh_qa_probe_v1'),
      sideRefreshExists: Boolean(document.getElementById('sideRefreshBtn')),
      sideExtensionsExists: Boolean(document.getElementById('sideExtensionsBtn')),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  })()`);
  assert.equal(plain.sideRefreshExists, false, `${label} 左下角应已移除 #sideRefreshBtn`);
  assert.equal(plain.sideExtensionsExists, false, `${label} 左下角应已移除 #sideExtensionsBtn`);
  assert.equal(plain.topText, '', `${label} 普通刷新误触发顶栏按钮文案`);
  assert.equal(plain.topFeedback, false, `${label} 普通刷新误触发顶栏按钮完成态`);
  assert.equal(plain.topHasSvg, true, `${label} 普通刷新后顶栏图标异常`);
  assert.equal(plain.toastHidden, true, `${label} 普通刷新误触发 Toast`);
  assert.ok(!plain.toastText.includes('已刷新'), `${label} 普通刷新 Toast 文案异常：${plain.toastText}`);
  assert.equal(plain.marker, null, `${label} 普通刷新后存在残留标记`);
  assert.equal(plain.probe, null, `${label} 普通刷新不应写入刷新探针`);
  assert.ok(plain.scrollWidth <= plain.innerWidth, `${label} 普通刷新后横向溢出`);

  // ===== 选模浮层：核验无遮挡截断 =====
  await clickSelector(cdp, '#modelChipBtn', { touch: vp.touch, label: `${label} 打开选模浮层` });
  await cdp.waitFor(`!document.getElementById('modelPopover').hidden`, `${label} 选模浮层打开`, 5000, 20);
  await sleep(180);
  const modelPop = await cdp.evalJs(`(() => {
    const pop = document.getElementById('modelPopover');
    const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const rows = [...pop.querySelectorAll('.model-opt-row')];
    const tabs = [...pop.querySelectorAll('.model-tabs button')];
    const activeTab = pop.querySelector('.model-tabs [aria-pressed="true"]') || tabs[0] || null;
    return {
      hidden: pop.hidden,
      rect: rect(pop),
      scrollWidth: pop.scrollWidth,
      clientWidth: pop.clientWidth,
      rowsCount: rows.length,
      firstRow: rect(rows[0] || null),
      firstRowText: rows[0] ? rows[0].textContent.trim() : '',
      activeTab: rect(activeTab),
      activeTabText: activeTab ? activeTab.textContent.trim() : '',
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidthDoc: document.documentElement.scrollWidth,
    };
  })()`);
  assert.equal(modelPop.hidden, false, `${label} 选模浮层未显示`);
  assert.ok(modelPop.rect.width > 0 && modelPop.rect.height > 0, `${label} 选模浮层尺寸为零`);
  assert.ok(modelPop.rect.left >= -1 && modelPop.rect.top >= -1
    && modelPop.rect.right <= modelPop.innerWidth + 1 && modelPop.rect.bottom <= modelPop.innerHeight + 1,
    `${label} 选模浮层超出视口：${JSON.stringify(modelPop.rect)}`);
  assert.ok(modelPop.scrollWidth <= modelPop.clientWidth + 1,
    `${label} 选模浮层横向截断：scrollWidth=${modelPop.scrollWidth} clientWidth=${modelPop.clientWidth}`);
  assert.ok(modelPop.rowsCount >= 1, `${label} 选模浮层模型列表为空`);
  assert.ok(modelPop.firstRow && modelPop.firstRow.left >= modelPop.rect.left - 1 && modelPop.firstRow.right <= modelPop.rect.right + 1,
    `${label} 选模浮层首行超出浮层边界`);
  assert.ok(modelPop.activeTab && modelPop.activeTab.left >= modelPop.rect.left - 1 && modelPop.activeTab.right <= modelPop.rect.right + 1,
    `${label} 选模浮层当前页签被截断`);
  assert.ok(modelPop.scrollWidthDoc <= modelPop.innerWidth, `${label} 选模浮层打开后横向溢出`);
  await screenshot(cdp, `${shots.prefix}_04_model_popover.png`);
  await pressEscape(cdp);
  await cdp.waitFor(`document.getElementById('modelPopover').hidden === true`, `${label} 选模浮层关闭`, 4000, 20);

  // ===== 更多菜单：二级浮层无遮挡截断 + 点「刷新会话」触发真实重载并出现轻提示 =====
  await clickSelector(cdp, '#topMoreBtn', { touch: vp.touch, label: `${label} 打开更多菜单` });
  await cdp.waitFor(`!document.getElementById('sheetOverlay').hidden && Boolean(document.querySelector('#sheetBody .top-more-sheet'))`,
    `${label} 更多菜单打开`, 5000, 20);
  await sleep(220);
  const moreMenu = await cdp.evalJs(`(() => {
    const overlay = document.getElementById('sheetOverlay');
    const panel = document.getElementById('sheetPanel');
    const sheet = document.querySelector('#sheetBody .top-more-sheet');
    const item = sheet ? sheet.querySelector('[data-more-proxy="topRefreshBtn"]') : null;
    if (item) item.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const labelNode = item ? item.querySelector('.top-more-item-txt b') : null;
    return {
      overlayHidden: overlay.hidden,
      panel: rect(panel),
      sheet: rect(sheet),
      item: rect(item),
      itemText: item ? item.textContent.replace(/\\s+/g, ' ').trim() : '',
      itemLabel: labelNode ? labelNode.textContent.trim() : '',
      labelScrollWidth: labelNode ? labelNode.scrollWidth : 0,
      labelClientWidth: labelNode ? labelNode.clientWidth : 0,
      panelScrollWidth: panel ? panel.scrollWidth : 0,
      panelClientWidth: panel ? panel.clientWidth : 0,
      sheetScrollWidth: sheet ? sheet.scrollWidth : 0,
      sheetClientWidth: sheet ? sheet.clientWidth : 0,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidthDoc: document.documentElement.scrollWidth,
    };
  })()`);
  assert.equal(moreMenu.overlayHidden, false, `${label} 更多菜单未显示`);
  assert.ok(moreMenu.panel && moreMenu.panel.width > 0 && moreMenu.panel.height > 0, `${label} 更多菜单面板尺寸异常`);
  assert.ok(moreMenu.panel.left >= -1 && moreMenu.panel.top >= -1
    && moreMenu.panel.right <= moreMenu.innerWidth + 1 && moreMenu.panel.bottom <= moreMenu.innerHeight + 1,
    `${label} 更多菜单面板超出视口：${JSON.stringify(moreMenu.panel)}`);
  assert.ok(moreMenu.panelScrollWidth <= moreMenu.panelClientWidth + 1,
    `${label} 更多菜单面板横向溢出：${moreMenu.panelScrollWidth} > ${moreMenu.panelClientWidth}`);
  assert.ok(moreMenu.sheet && moreMenu.sheetScrollWidth <= moreMenu.sheetClientWidth + 1,
    `${label} 更多菜单内容横向截断`);
  assert.ok(moreMenu.item, `${label} 更多菜单缺少刷新会话入口`);
  assert.equal(moreMenu.itemLabel, '刷新会话', `${label} 更多菜单刷新入口文案异常：${moreMenu.itemLabel}`);
  assert.ok(moreMenu.labelScrollWidth <= moreMenu.labelClientWidth + 1,
    `${label} 更多菜单刷新入口文字被截断`);
  assert.ok(moreMenu.item.left >= moreMenu.panel.left - 1 && moreMenu.item.right <= moreMenu.panel.right + 1
    && moreMenu.item.top >= moreMenu.panel.top - 1 && moreMenu.item.bottom <= moreMenu.panel.bottom + 1,
    `${label} 更多菜单刷新入口超出面板可见区域：${JSON.stringify(moreMenu.item)}`);
  assert.ok(moreMenu.scrollWidthDoc <= moreMenu.innerWidth, `${label} 更多菜单打开后横向溢出`);
  await screenshot(cdp, `${shots.prefix}_05_more_menu.png`);

  const beforeMoreRefreshDoc = await cdp.evalJs('window.__refreshQa.doc');
  const moreClickAt = Date.now();
  await clickSelector(cdp, '[data-more-proxy="topRefreshBtn"]', { touch: vp.touch, label: `${label} 更多菜单刷新会话` });
  await cdp.waitFor(`(() => {
    const q = window.__refreshQa;
    if (!q || q.doc === ${JSON.stringify(beforeMoreRefreshDoc)}) return false;
    if (document.readyState !== 'complete' || !q.feedbackConsumedAt) return false;
    const toast = document.getElementById('uxToast');
    return Boolean(toast && !toast.hidden && toast.textContent.includes('已刷新 ✓'));
  })()`, `${label} 更多菜单刷新后轻提示`, 12000, 10);
  const moreTotalMs = Date.now() - moreClickAt;
  console.log(`  ${label} 更多菜单刷新点击→轻提示耗时 ${moreTotalMs}ms`);
  assert.ok(moreTotalMs < 1800, `${label} 更多菜单刷新总耗时异常偏长：${moreTotalMs}ms`);
  const toastState = await cdp.evalJs(`(() => {
    const toast = document.getElementById('uxToast');
    const rect = toast.getBoundingClientRect();
    return {
      hidden: toast.hidden,
      text: toast.textContent.trim(),
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      marker: sessionStorage.getItem('tailai_reload_done_v1'),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  })()`);
  assert.equal(toastState.hidden, false, `${label} 更多菜单刷新后未显示轻提示`);
  assert.equal(toastState.text, '已刷新 ✓', `${label} 轻提示文案异常：${toastState.text}`);
  assert.ok(toastState.rect.width > 0 && toastState.rect.height > 0, `${label} 轻提示尺寸为零`);
  assert.ok(toastState.rect.left >= -1 && toastState.rect.right <= toastState.innerWidth + 1
    && toastState.rect.top >= -1 && toastState.rect.bottom <= toastState.innerHeight + 1,
    `${label} 轻提示超出视口：${JSON.stringify(toastState.rect)}`);
  assert.equal(toastState.marker, null, `${label} 更多菜单刷新后标记未清空`);
  assert.ok(toastState.scrollWidth <= toastState.innerWidth, `${label} 轻提示态横向溢出`);
  const moreProbe = await readProbe(cdp);
  assertProbe(moreProbe, { clickedId: 'topRefreshBtn', source: 'top' }, `${label} 更多菜单刷新`);
  await screenshot(cdp, `${shots.prefix}_06_toast.png`, 120);
  return doc0;
}

// 打开选模浮层与更多菜单做二级浮层核验（窄屏公共段）。
async function verifyNarrowOverlays(cdp, vp, shots) {
  const label = vp.name;
  await clickSelector(cdp, '#modelChipBtn', { touch: vp.touch, label: `${label} 打开选模浮层` });
  await cdp.waitFor(`!document.getElementById('modelPopover').hidden`, `${label} 选模浮层打开`, 5000, 20);
  await sleep(180);
  const modelPop = await cdp.evalJs(`(() => {
    const pop = document.getElementById('modelPopover');
    const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const rows = [...pop.querySelectorAll('.model-opt-row')];
    const activeTab = pop.querySelector('.model-tabs [aria-pressed="true"]') || pop.querySelector('.model-tabs button');
    return {
      hidden: pop.hidden,
      rect: rect(pop),
      scrollWidth: pop.scrollWidth,
      clientWidth: pop.clientWidth,
      rowsCount: rows.length,
      firstRow: rect(rows[0] || null),
      activeTab: rect(activeTab),
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidthDoc: document.documentElement.scrollWidth,
    };
  })()`);
  assert.equal(modelPop.hidden, false, `${label} 选模浮层未显示`);
  assert.ok(modelPop.rect.width > 0 && modelPop.rect.height > 0, `${label} 选模浮层尺寸为零`);
  assert.ok(modelPop.rect.left >= -1 && modelPop.rect.top >= -1
    && modelPop.rect.right <= modelPop.innerWidth + 1 && modelPop.rect.bottom <= modelPop.innerHeight + 1,
    `${label} 选模浮层超出视口：${JSON.stringify(modelPop.rect)}`);
  assert.ok(modelPop.scrollWidth <= modelPop.clientWidth + 1,
    `${label} 选模浮层横向截断：${modelPop.scrollWidth} > ${modelPop.clientWidth}`);
  assert.ok(modelPop.rowsCount >= 1, `${label} 选模浮层模型列表为空`);
  assert.ok(modelPop.firstRow && modelPop.firstRow.left >= modelPop.rect.left - 1 && modelPop.firstRow.right <= modelPop.rect.right + 1,
    `${label} 选模浮层首行超出浮层边界`);
  assert.ok(modelPop.activeTab && modelPop.activeTab.left >= modelPop.rect.left - 1 && modelPop.activeTab.right <= modelPop.rect.right + 1,
    `${label} 选模浮层当前页签被截断`);
  assert.ok(modelPop.scrollWidthDoc <= modelPop.innerWidth, `${label} 选模浮层打开后横向溢出`);
  await screenshot(cdp, `${shots.prefix}_02_model_popover.png`);
  await pressEscape(cdp);
  await cdp.waitFor(`document.getElementById('modelPopover').hidden === true`, `${label} 选模浮层关闭`, 4000, 20);

  await clickSelector(cdp, '#topMoreBtn', { touch: vp.touch, label: `${label} 打开更多菜单` });
  await cdp.waitFor(`!document.getElementById('sheetOverlay').hidden && Boolean(document.querySelector('#sheetBody .top-more-sheet'))`,
    `${label} 更多菜单打开`, 5000, 20);
  await sleep(220);
  const moreMenu = await cdp.evalJs(`(() => {
    const overlay = document.getElementById('sheetOverlay');
    const panel = document.getElementById('sheetPanel');
    const sheet = document.querySelector('#sheetBody .top-more-sheet');
    const item = sheet ? sheet.querySelector('[data-more-proxy="topRefreshBtn"]') : null;
    if (item) item.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const labelNode = item ? item.querySelector('.top-more-item-txt b') : null;
    return {
      overlayHidden: overlay.hidden,
      panel: rect(panel),
      item: rect(item),
      itemLabel: labelNode ? labelNode.textContent.trim() : '',
      labelScrollWidth: labelNode ? labelNode.scrollWidth : 0,
      labelClientWidth: labelNode ? labelNode.clientWidth : 0,
      panelScrollWidth: panel ? panel.scrollWidth : 0,
      panelClientWidth: panel ? panel.clientWidth : 0,
      sheetScrollWidth: sheet ? sheet.scrollWidth : 0,
      sheetClientWidth: sheet ? sheet.clientWidth : 0,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidthDoc: document.documentElement.scrollWidth,
    };
  })()`);
  assert.equal(moreMenu.overlayHidden, false, `${label} 更多菜单未显示`);
  assert.ok(moreMenu.panel && moreMenu.panel.width > 0 && moreMenu.panel.height > 0, `${label} 更多菜单面板尺寸异常`);
  assert.ok(moreMenu.panel.left >= -1 && moreMenu.panel.top >= -1
    && moreMenu.panel.right <= moreMenu.innerWidth + 1 && moreMenu.panel.bottom <= moreMenu.innerHeight + 1,
    `${label} 更多菜单面板超出视口：${JSON.stringify(moreMenu.panel)}`);
  assert.ok(moreMenu.panelScrollWidth <= moreMenu.panelClientWidth + 1, `${label} 更多菜单面板横向溢出`);
  assert.ok(moreMenu.sheetScrollWidth <= moreMenu.sheetClientWidth + 1, `${label} 更多菜单内容横向截断`);
  assert.ok(moreMenu.item, `${label} 更多菜单缺少刷新会话入口`);
  assert.equal(moreMenu.itemLabel, '刷新会话', `${label} 更多菜单刷新入口文案异常`);
  assert.ok(moreMenu.labelScrollWidth <= moreMenu.labelClientWidth + 1, `${label} 更多菜单刷新入口文字被截断`);
  assert.ok(moreMenu.item.left >= moreMenu.panel.left - 1 && moreMenu.item.right <= moreMenu.panel.right + 1
    && moreMenu.item.top >= moreMenu.panel.top - 1 && moreMenu.item.bottom <= moreMenu.panel.bottom + 1,
    `${label} 更多菜单刷新入口超出面板可见区域`);
  assert.ok(moreMenu.scrollWidthDoc <= moreMenu.innerWidth, `${label} 更多菜单打开后横向溢出`);
  await screenshot(cdp, `${shots.prefix}_03_more_menu.png`);
  await clickSelector(cdp, '#sheetCloseBtn', { touch: vp.touch, label: `${label} 关闭更多菜单` });
  await cdp.waitFor(`document.getElementById('sheetOverlay').hidden === true`, `${label} 更多菜单关闭`, 4000, 20);
}

// 窄屏端流程：先核验二级浮层，再打开移动侧栏或更多菜单触发真实重载并断言轻提示与标记清空。
async function runNarrowScenario(cdp, vp, shots, mode) {
  const label = vp.name;
  await waitStartupReady(cdp, '', `${label} 首屏就绪`);
  await sleep(260);
  await assertNoOverflow(cdp, `${label} 首屏`);
  const promptFont = await cdp.evalJs(`parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize)`);
  assert.ok(promptFont >= 16, `${label} 触控端输入框字号不足 16px：${promptFont}`);
  await screenshot(cdp, `${shots.prefix}_01_initial.png`);
  await fullPageScreenshot(cdp, `${shots.prefix}_01_initial_full.png`);

  await verifyNarrowOverlays(cdp, vp, shots);

  if (mode === 'topmore') {
    // iPad 横屏：通过「更多」菜单点刷新会话，触发真实重载并出现轻提示。
    await clickSelector(cdp, '#topMoreBtn', { touch: vp.touch, label: `${label} 再次打开更多菜单` });
    await cdp.waitFor(`!document.getElementById('sheetOverlay').hidden && Boolean(document.querySelector('#sheetBody .top-more-sheet'))`,
      `${label} 更多菜单再次打开`, 5000, 20);
    await sleep(160);
    const beforeDoc = await cdp.evalJs('window.__refreshQa.doc');
    const clickAt = Date.now();
    await clickSelector(cdp, '[data-more-proxy="topRefreshBtn"]', { touch: vp.touch, label: `${label} 更多菜单刷新会话` });
    await cdp.waitFor(`(() => {
      const q = window.__refreshQa;
      if (!q || q.doc === ${JSON.stringify(beforeDoc)}) return false;
      if (document.readyState !== 'complete' || !q.feedbackConsumedAt) return false;
      const toast = document.getElementById('uxToast');
      return Boolean(toast && !toast.hidden && toast.textContent.includes('已刷新 ✓'));
    })()`, `${label} 更多菜单刷新后轻提示`, 12000, 10);
    const totalMs = Date.now() - clickAt;
    console.log(`  ${label} 更多菜单刷新点击→轻提示耗时 ${totalMs}ms`);
    assert.ok(totalMs < 1800, `${label} 更多菜单刷新总耗时异常偏长：${totalMs}ms`);
    const state = await cdp.evalJs(`(() => {
      const toast = document.getElementById('uxToast');
      const top = document.getElementById('topRefreshBtn');
      const rect = toast.getBoundingClientRect();
      return {
        toastHidden: toast.hidden,
        toastText: toast.textContent.trim(),
        toastRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
        topText: top.textContent.trim(),
        topFeedback: top.classList.contains('is-feedback-ok'),
        marker: sessionStorage.getItem('tailai_reload_done_v1'),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        promptFont: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize),
      };
    })()`);
    assert.equal(state.toastHidden, false, `${label} 更多菜单刷新后未显示轻提示`);
    assert.equal(state.toastText, '已刷新 ✓', `${label} 轻提示文案异常：${state.toastText}`);
    assert.ok(state.toastRect.width > 0 && state.toastRect.height > 0, `${label} 轻提示尺寸为零`);
    assert.ok(state.toastRect.left >= -1 && state.toastRect.right <= state.innerWidth + 1
      && state.toastRect.top >= -1 && state.toastRect.bottom <= state.innerHeight + 1,
      `${label} 轻提示超出视口`);
    assert.equal(state.topFeedback, false, `${label} 顶栏隐藏刷新按钮不应展示完成态`);
    assert.equal(state.topText, '', `${label} 顶栏隐藏刷新按钮不应残留完成文案`);
    assert.equal(state.marker, null, `${label} 更多菜单刷新后标记未清空`);
    assert.ok(state.scrollWidth <= state.innerWidth, `${label} 轻提示态横向溢出`);
    assert.ok(state.promptFont >= 16, `${label} 重载后输入框字号不足 16px：${state.promptFont}`);
    const probe = await readProbe(cdp);
    assertProbe(probe, { clickedId: 'topRefreshBtn', source: 'top' }, `${label} 更多菜单刷新`);
    await screenshot(cdp, `${shots.prefix}_04_toast.png`, 120);
    return;
  }

  // iPad 竖屏 / 手机：先验证移动侧栏仅保留设置与主题入口，关闭后通过「…」更多菜单刷新并出现轻提示。
  await clickSelector(cdp, '#toggleSidebarBtn', { touch: vp.touch, label: `${label} 打开移动侧栏` });
  await cdp.waitFor(`document.getElementById('sidebar').classList.contains('is-mobile-open')`, `${label} 移动侧栏打开`, 4000, 20);
  await sleep(380);
  const sidebar = await cdp.evalJs(`(() => {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    const footer = document.querySelector('.settings-footer');
    const rect = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const children = ['sideSettingsBtn', 'themeBtn'].map(id => {
      const el = document.getElementById(id);
      return { id, rect: rect(el), display: el ? getComputedStyle(el).display : 'missing' };
    });
    return {
      open: sidebar.classList.contains('is-mobile-open'),
      backdropHidden: backdrop.hidden,
      sidebar: rect(sidebar),
      children,
      removed: { sideRefresh: Boolean(document.getElementById('sideRefreshBtn')), sideExtensions: Boolean(document.getElementById('sideExtensionsBtn')) },
      footerScrollWidth: footer.scrollWidth,
      footerClientWidth: footer.clientWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidthDoc: document.documentElement.scrollWidth,
    };
  })()`);
  assert.equal(sidebar.open, true, `${label} 移动侧栏未打开`);
  assert.equal(sidebar.backdropHidden, false, `${label} 移动侧栏遮罩未显示`);
  assert.ok(sidebar.sidebar.width > 0 && sidebar.sidebar.left >= -1 && sidebar.sidebar.right <= sidebar.innerWidth + 1
    && sidebar.sidebar.top >= -1 && sidebar.sidebar.bottom <= sidebar.innerHeight + 1,
    `${label} 移动侧栏超出视口：${JSON.stringify(sidebar.sidebar)}`);
  assert.equal(sidebar.removed.sideRefresh, false, `${label} 移动侧栏应已移除 #sideRefreshBtn`);
  assert.equal(sidebar.removed.sideExtensions, false, `${label} 移动侧栏应已移除 #sideExtensionsBtn`);
  for (const child of sidebar.children) {
    assert.notEqual(child.display, 'none', `${label} 移动侧栏按钮被隐藏：${child.id}`);
    assert.ok(child.rect.width > 0 && child.rect.height > 0, `${label} 移动侧栏按钮尺寸异常：${child.id}`);
  }
  assert.ok(sidebar.footerScrollWidth <= sidebar.footerClientWidth + 1, `${label} 移动侧栏底栏横向溢出`);
  assert.ok(sidebar.scrollWidthDoc <= sidebar.innerWidth, `${label} 移动侧栏打开后横向溢出`);
  await screenshot(cdp, `${shots.prefix}_04_mobile_sidebar.png`);

  await cdp.evalJs(`document.getElementById('sidebarBackdrop').click(); true`);
  await cdp.waitFor(`!document.getElementById('sidebar').classList.contains('is-mobile-open')`, `${label} 移动侧栏关闭`, 4000, 20);

  await clickSelector(cdp, '#topMoreBtn', { touch: vp.touch, label: `${label} 打开更多菜单` });
  await cdp.waitFor(`!document.getElementById('sheetOverlay').hidden && Boolean(document.querySelector('#sheetBody .top-more-sheet'))`,
    `${label} 更多菜单打开`, 5000, 20);
  await sleep(160);
  const beforeDoc = await cdp.evalJs('window.__refreshQa.doc');
  const clickAt = Date.now();
  await clickSelector(cdp, '[data-more-proxy="topRefreshBtn"]', { touch: vp.touch, label: `${label} 更多菜单刷新会话` });
  await cdp.waitFor(`(() => {
    const q = window.__refreshQa;
    if (!q || q.doc === ${JSON.stringify(beforeDoc)}) return false;
    if (document.readyState !== 'complete' || !q.feedbackConsumedAt) return false;
    const toast = document.getElementById('uxToast');
    return Boolean(toast && !toast.hidden && toast.textContent.includes('已刷新 ✓'));
  })()`, `${label} 更多菜单刷新后轻提示`, 12000, 10);
  const totalMs = Date.now() - clickAt;
  console.log(`  ${label} 更多菜单刷新点击→轻提示耗时 ${totalMs}ms`);
  assert.ok(totalMs < 1800, `${label} 更多菜单刷新总耗时异常偏长：${totalMs}ms`);
  const state = await cdp.evalJs(`(() => {
    const toast = document.getElementById('uxToast');
    const top = document.getElementById('topRefreshBtn');
    const sidebar = document.getElementById('sidebar');
    const rect = toast.getBoundingClientRect();
    return {
      toastHidden: toast.hidden,
      toastText: toast.textContent.trim(),
      toastRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      topText: top.textContent.trim(),
      topFeedback: top.classList.contains('is-feedback-ok'),
      sidebarOpen: sidebar.classList.contains('is-mobile-open'),
      marker: sessionStorage.getItem('tailai_reload_done_v1'),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      promptFont: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize),
    };
  })()`);
  assert.equal(state.toastHidden, false, `${label} 窄屏重载后未显示轻提示`);
  assert.equal(state.toastText, '已刷新 ✓', `${label} 轻提示文案异常：${state.toastText}`);
  assert.ok(state.toastRect.width > 0 && state.toastRect.height > 0, `${label} 轻提示尺寸为零`);
  assert.ok(state.toastRect.left >= -1 && state.toastRect.right <= state.innerWidth + 1
    && state.toastRect.top >= -1 && state.toastRect.bottom <= state.innerHeight + 1,
    `${label} 轻提示超出视口`);
  assert.equal(state.sidebarOpen, false, `${label} 重载后移动侧栏应默认收起`);
  assert.equal(state.topFeedback, false, `${label} 隐藏顶栏刷新按钮不应展示完成态`);
  assert.equal(state.topText, '', `${label} 隐藏顶栏刷新按钮不应残留完成文案`);
  assert.equal(state.marker, null, `${label} 更多菜单刷新后标记未清空`);
  assert.ok(state.scrollWidth <= state.innerWidth, `${label} 轻提示态横向溢出`);
  assert.ok(state.promptFont >= 16, `${label} 重载后输入框字号不足 16px：${state.promptFont}`);
  const probe = await readProbe(cdp);
  assertProbe(probe, { clickedId: 'topRefreshBtn', source: 'top' }, `${label} 更多菜单刷新`);
  await screenshot(cdp, `${shots.prefix}_05_toast.png`, 120);

  // 手机端额外验证轻提示约 1.5s 后自动隐藏。
  if (vp.kind === 'phone') {
    const remaining = Math.max(0, 1700 - (Date.now() - clickAt));
    await sleep(remaining);
    const toastHidden = await cdp.waitFor(`document.getElementById('uxToast').hidden === true`, `${label} 轻提示自动隐藏`, 1500, 30);
    assert.equal(toastHidden, true, `${label} 轻提示未按时隐藏`);
  }
}

const viewports = [
  {
    name: 'desktop_1440x900_light', kind: 'desktop', width: 1440, height: 900,
    theme: 'light', touch: false, mobile: false, prefix: '01',
  },
  {
    name: 'desktop_1440x900_dark', kind: 'desktop', width: 1440, height: 900,
    theme: 'dark', touch: false, mobile: false, prefix: '02',
  },
  {
    name: 'ipad_landscape_1024x768', kind: 'ipad_landscape', width: 1024, height: 768,
    theme: 'light', touch: true, mobile: true, prefix: '03',
  },
  {
    name: 'ipad_portrait_768x1024', kind: 'ipad_portrait', width: 768, height: 1024,
    theme: 'light', touch: true, mobile: true, prefix: '04',
  },
  {
    name: 'phone_390x844', kind: 'phone', width: 390, height: 844,
    theme: 'light', touch: true, mobile: true, prefix: '05',
  },
];

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css', 'sw.js']) {
    assert.ok(fs.existsSync(path.join(staticRoot, name)), '缺少真实构建产物：' + name);
  }
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);

  fs.rmSync(shotDir, { recursive: true, force: true });
  fs.mkdirSync(shotDir, { recursive: true });

  let fixture = null;
  let browser = null;
  let profile = null;
  try {
    fixture = await startFixture();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-refresh-qa-'));
    browser = await launchBrowser(chromium, profile);
    const { send, evalJs, waitFor, errors } = browser;

    for (const vp of viewports) {
      errors.length = 0;
      // 切换视口前清理同源存储，避免上一端口的草稿或标记串入本端。
      try {
        const currentUrl = await evalJs('location.href');
        if (String(currentUrl).startsWith(fixture.origin)) {
          await evalJs('sessionStorage.clear(); localStorage.clear(); true');
        }
      } catch (_) {}
      await send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height,
        deviceScaleFactor: vp.touch ? 2 : 1,
        mobile: vp.mobile,
      });
      await send('Emulation.setTouchEmulationEnabled', { enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1 });
      await send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-color-scheme', value: vp.theme },
          { name: 'prefers-reduced-motion', value: 'no-preference' },
        ],
      });
      const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: buildInitScript(vp.theme) });
      try {
        await send('Page.navigate', { url: fixture.origin + '/' });
        const shots = { prefix: `${vp.prefix}_${vp.name}` };
        console.log(`\n== 视口 ${vp.name}（${vp.width}x${vp.height} ${vp.theme}${vp.touch ? ' 触控' : ''}）==`);
        if (vp.kind === 'desktop') {
          await runDesktopScenario(browser, fixture, vp, shots);
        } else if (vp.kind === 'ipad_landscape') {
          await runNarrowScenario(browser, vp, shots, 'topmore');
        } else {
          await runNarrowScenario(browser, vp, shots, 'sidebar');
        }
        await sleep(160);
        assert.deepEqual(errors, [], `${vp.name} 存在 console.error / console.warn / pageerror：\n${errors.join('\n')}`);
        console.log(`通过｜${vp.name}｜零横向溢出、零控制台报错、刷新反馈与浮层验收通过`);
      } finally {
        try { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); } catch (_) {}
      }
    }
    console.log('\n全部四端真机刷新反馈与目视验收通过，截图目录：' + shotDir);
  } finally {
    try { browser?.close(); } catch (_) {}
    try {
      if (browser?.child && browser.child.exitCode === null && !browser.child.signalCode) {
        const stopped = once(browser.child, 'close');
        browser.child.kill('SIGKILL');
        await stopped;
      }
    } catch (_) {}
    try { if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch (_) {}
    try { await fixture?.close(); } catch (_) {}
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
