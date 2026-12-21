#!/usr/bin/env node
'use strict';

// iPad PWA 缩放验收：用无头 Chromium 模拟五组视口，校验 apple-touch 字号、手势与横向溢出。
// 仅依赖 Node 内置模块与原生 WebSocket，不读取任何其他测试文件。

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const STATIC = path.join(ROOT, 'static');
const CHROMIUM_BIN = process.env.CHROMIUM_BIN || '/tmp/chromium';
const SHOT_DIR = process.env.IPAD_ZOOM_SHOT_DIR || '';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const BOOTSTRAP = { ok: true, app_title: 'TailAI', auth_required: false, authenticated: true, tailnet_only: true, default_workspace: '/workspace/demo', workspaces: [{ id: 'demo', name: '默认空间', path: '/workspace/demo' }], threads: [{ id: 'abcdef123456', title: '视口验收会话', engine: 'agy', model: 'gemini-4-neon', status: 'idle', running: false, workspace_dir: '/workspace/demo', updated_at: 1796650000, created_at: 1796640000 }], engines: [{ id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] }], engine_accounts: { agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } }, custom_providers: [], exits: [{ id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'direct' }], pc_hosts: [], pc_sessions_deferred: true, context_windows: {}, active_runs: [], local_gateways: [], gateway_plugin_config: {}, custom_exits: {}, workbench_customization: {}, ui_prefs: { browser_notify: false, task_popup_notify: false, show_unauth_engines: false, show_local_gateways: false } };

const failures = [];
const errors = [];
const sockets = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function check(label, ok, detail = '') {
  if (ok) { console.log(`  ✓ ${label}`); return; }
  failures.push(`${label}（${detail}）`);
  console.log(`  ✗ ${label}：${detail}`);
}

// 极简静态服务：静态资源直读，其余接口返回本脚本内置的最小假数据
function startServer() {
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const json = (body) => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (p === '/' || p === '/index.html') return sendFile(res, path.join(STATIC, 'index.html'));
    if (p.startsWith('/static/')) {
      const file = path.join(STATIC, p.slice('/static/'.length));
      if (file.startsWith(STATIC + path.sep)) return sendFile(res, file);
    }
    if (p === '/manifest.webmanifest') return sendFile(res, path.join(STATIC, 'manifest.webmanifest'));
    if (p === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); return res.end('/* test */'); }
    if (p === '/api/bootstrap') return json(BOOTSTRAP);
    if (p === '/api/inbox') return json({ items: [], pending_count: 0, counts: { all: 0 } });
    if (p === '/api/auth/status') return json({ access_mode: 'private', has_password: false, username: 'admin', unlocked: true });
    if (p === '/api/im/config') return json({ ok: true, defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {}, pairing: {}, status: {} });
    if (p.startsWith('/api/')) return json({ ok: true });
    res.writeHead(404); res.end('not found');
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  // RFC 6455 握手：完成 101 后推送一帧事件快照
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    const key = req.headers['sec-websocket-key'] || '';
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sendFrame(socket, JSON.stringify({ type: 'events_snapshot', threads: [], context_windows: {} }));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function sendFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

function sendFrame(socket, text) {
  const payload = Buffer.from(text);
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  socket.write(Buffer.concat([head, payload]));
}

// 轻量 CDP 客户端：请求按 id 配对，事件交给监听器
class CDP {
  constructor(url) { this.url = url; this.seq = 0; this.pending = new Map(); this.listeners = new Map(); }
  connect() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id && this.pending.has(msg.id)) {
        const job = this.pending.get(msg.id); this.pending.delete(msg.id); clearTimeout(job.timer);
        return msg.error ? job.reject(new Error(`${msg.error.message}（${job.method}）`)) : job.resolve(msg.result);
      }
      if (msg.method) (this.listeners.get(msg.method) || []).forEach(fn => fn(msg.params));
    });
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')));
    });
  }
  on(method, fn) { if (!this.listeners.has(method)) this.listeners.set(method, []); this.listeners.get(method).push(fn); }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 调用超时：${method}`)); }, 15000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) { /* 忽略关闭异常 */ } }
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`页面脚本异常：${r.exceptionDetails.text}`);
  return r.result.value;
}

async function waitFor(cdp, expression, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(100);
  }
  throw new Error(`等待条件超时：${expression}`);
}

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-pwa-'));
  const child = spawn(CHROMIUM_BIN, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-proxy-server', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(portFile)) { if (Date.now() > deadline) throw new Error('Chromium 未在 20s 内写出 DevToolsActivePort'); await sleep(100); }
  const [port] = fs.readFileSync(portFile, 'utf8').split('\n');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find(t => t.type === 'page');
  if (!page) throw new Error('未找到 page target');
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  return { child, profile, cdp };
}

// 每场景注入：先对齐主题（localStorage + data-theme），再按需伪装 iPad 主屏环境
function buildInject(scheme, ipad) {
  const theme = JSON.stringify(scheme);
  return `(() => {
  try { localStorage.setItem('tailai_theme', ${theme}); } catch (_) { /* 忽略存储异常 */ }
  try { document.documentElement.dataset.theme = ${theme}; } catch (_) { /* 忽略属性异常 */ }
  ${ipad ? `try {
    Object.defineProperty(navigator, 'standalone', { get: () => true, configurable: true });
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5, configurable: true });
  } catch (_) { /* 注入失败则退化为默认环境 */ }` : ''}
})();`;
}

const SCENARIOS = [
  { name: 'desktop-light', width: 1440, height: 900, scheme: 'light', touch: false, mobile: false },
  { name: 'desktop-dark', width: 1440, height: 900, scheme: 'dark', touch: false, mobile: false },
  { name: 'ipad-landscape-keyboard-pwa', width: 1024, height: 768, scheme: 'light', touch: false, mobile: false, inject: true },
  { name: 'ipad-portrait-touch-pwa', width: 820, height: 1180, scheme: 'light', touch: true, mobile: true, inject: true },
  { name: 'mobile-light', width: 390, height: 844, scheme: 'light', touch: true, mobile: true },
];

async function applyViewport(cdp, v) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 2, mobile: v.mobile, screenWidth: v.width, screenHeight: v.height });
  await cdp.send('Emulation.setEmulatedMedia', { media: 'screen', features: [{ name: 'prefers-color-scheme', value: v.scheme }] });
  // CDP 要求 maxTouchPoints ∈ [1,16]，非触屏场景直接省略该参数（等价于 0 触点）
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: v.touch, ...(v.touch ? { maxTouchPoints: 5 } : {}) });
}

// 导航后等待 #promptInput 就绪，并以连续两次采样一致确认 250ms 稳定
async function navigateAndSettle(cdp, url) {
  await cdp.send('Page.navigate', { url });
  await waitFor(cdp, 'document.readyState === "complete" && !!document.getElementById("promptInput")');
  const sample = `(() => { const el = document.getElementById('promptInput'), d = document.documentElement;
    return el ? [d.scrollWidth, d.clientWidth, getComputedStyle(el).fontSize].join('|') : 'none'; })()`;
  let prev = 'none';
  for (let i = 0; i < 40; i++) {
    const cur = await evaluate(cdp, sample);
    if (cur === prev && cur !== 'none') return;
    prev = cur;
    await sleep(250);
  }
  throw new Error('页面未在预期时间内稳定');
}

async function screenshot(cdp, name) {
  if (!name || !SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(SHOT_DIR, `${name}.png`), Buffer.from(data, 'base64'));
}

async function checkSheet(cdp, shotName) {
  await evaluate(cdp, 'document.getElementById("sideSettingsBtn").click(), true');
  await waitFor(cdp, '!document.getElementById("sheetOverlay").hidden', 8000);
  await sleep(250);
  const data = await evaluate(cdp, `(() => {
    const d = document.documentElement, panel = document.getElementById('sheetPanel');
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const sizes = [...panel.querySelectorAll('input, select, textarea')].filter(visible).map(el => parseFloat(getComputedStyle(el).fontSize));
    return { count: sizes.length, min: sizes.length ? Math.min(...sizes) : 0, pageOver: d.scrollWidth - d.clientWidth, panelOver: panel.scrollWidth - panel.clientWidth };
  })()`);
  check('设置弹窗可见输入项存在', data.count > 0, `实际 ${data.count} 项`);
  check('设置弹窗输入字号 ≥ 16px', data.count > 0 && data.min >= 16, `最小 ${data.min}px`);
  check('弹窗打开后整页无横向溢出', data.pageOver <= 0, `溢出 ${data.pageOver}px`);
  check('弹窗面板无横向溢出', data.panelOver <= 1, `溢出 ${data.panelOver}px`);
  await screenshot(cdp, shotName);
  await evaluate(cdp, `(() => {
    const btn = document.getElementById('sheetCloseBtn') || document.getElementById('sheetClose');
    btn?.click();
    const overlay = document.getElementById('sheetOverlay');
    if (!overlay.hidden) overlay.hidden = true;
    return true;
  })()`);
}

async function runScenario(cdp, v, base) {
  console.log(`\n[${v.name}] ${v.width}×${v.height} ${v.scheme} touch=${v.touch}`);
  errors.length = 0;
  await applyViewport(cdp, v);
  // 每个场景独立注入主题与设备伪装，结束后立即注销，避免污染后续场景
  const identifier = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: buildInject(v.scheme, v.inject) });
  try {
    await navigateAndSettle(cdp, base + '/');
    const theme = await evaluate(cdp, `(() => ({ stored: localStorage.getItem('tailai_theme'), applied: document.documentElement.dataset.theme }))()`);
    check('主题与存储对齐', theme.stored === v.scheme && theme.applied === v.scheme, `stored=${theme.stored} applied=${theme.applied}`);
    if (v.name === 'desktop-light') {
      const s = await evaluate(cdp, `(() => ({ apple: document.documentElement.classList.contains('is-apple-touch'),
        standalone: document.documentElement.classList.contains('is-standalone'),
        fs: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize),
        pty: parseFloat(getComputedStyle(document.querySelector('.pty-code-input')).fontSize) }))()`);
      check('桌面 html 不含 is-apple-touch', !s.apple, String(s.apple));
      check('桌面 html 不含 is-standalone', !s.standalone, String(s.standalone));
      check('桌面输入字号 ≥ 15px', s.fs >= 15, `实际 ${s.fs}px`);
      check('桌面 .pty-code-input 字号 < 16px', s.pty < 16, `实际 ${s.pty}px`);
    }
    if (v.name === 'ipad-landscape-keyboard-pwa') {
      const s = await evaluate(cdp, `(() => ({ apple: document.documentElement.classList.contains('is-apple-touch'),
        standalone: document.documentElement.classList.contains('is-standalone'),
        pointerCoarse: matchMedia('(pointer: coarse)').matches,
        fs: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize),
        pty: parseFloat(getComputedStyle(document.querySelector('.pty-code-input')).fontSize),
        touchAction: getComputedStyle(document.documentElement).touchAction,
        overscroll: getComputedStyle(document.documentElement).overscrollBehavior }))()`);
      check('iPad 横屏 html 含 is-apple-touch', s.apple, String(s.apple));
      check('iPad 横屏 html 含 is-standalone', s.standalone, String(s.standalone));
      check('外接键盘环境非粗指针（pointer: coarse 不匹配）', !s.pointerCoarse, `coarse=${s.pointerCoarse}`);
      check('iPad 横屏输入字号 ≥ 16px', s.fs >= 16, `实际 ${s.fs}px`);
      check('iPad 横屏 .pty-code-input 字号 ≥ 16px', s.pty >= 16, `实际 ${s.pty}px`);
      check('常态外壳 touch-action 为 pan-x pan-y', s.touchAction === 'pan-x pan-y', s.touchAction);
      check('常态外壳 overscroll-behavior 含 none', s.overscroll.includes('none'), s.overscroll);
      const ov = await evaluate(cdp, `(() => {
        const el = document.getElementById('imageOverlay'), root = document.documentElement;
        // 模拟应用打开/关闭灯箱时同步根元素 has-image-overlay 类（openImagePreview/closeImagePreview）。
        el.hidden = false;
        root.classList.add('has-image-overlay');
        const open = { html: getComputedStyle(root).touchAction, overlay: getComputedStyle(el).touchAction };
        el.hidden = true;
        root.classList.remove('has-image-overlay');
        return { open, closed: getComputedStyle(root).touchAction };
      })()`);
      check('灯箱打开时外壳 touch-action 为 manipulation', ov.open.html === 'manipulation', ov.open.html);
      // Blink CSSOM 会把 pan-x pan-y pinch-zoom 等价序列化为 manipulation（滑动与双指捏合保留、双击放大禁用）
      check('灯箱自身允许捏合缩放', ov.open.overlay === 'manipulation' || ov.open.overlay.includes('pinch-zoom'), ov.open.overlay);
      check('灯箱关闭后外壳恢复 pan-x pan-y', ov.closed === 'pan-x pan-y', ov.closed);
      await checkSheet(cdp, 'ipad-landscape-settings');
    }
    if (v.name === 'ipad-portrait-touch-pwa') {
      const s = await evaluate(cdp, `(() => ({ apple: document.documentElement.classList.contains('is-apple-touch'),
        standalone: document.documentElement.classList.contains('is-standalone'),
        fs: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize) }))()`);
      check('iPad 竖屏 html 含 is-apple-touch', s.apple, String(s.apple));
      check('iPad 竖屏 html 含 is-standalone', s.standalone, String(s.standalone));
      check('iPad 竖屏输入字号 ≥ 16px', s.fs >= 16, `实际 ${s.fs}px`);
      await checkSheet(cdp, 'ipad-portrait-settings');
    }
    if (v.name === 'mobile-light') {
      const fs = await evaluate(cdp, `parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize)`);
      check('手机输入字号 ≥ 16px', fs >= 16, `实际 ${fs}px`);
    }
    if (['desktop-light', 'desktop-dark', 'ipad-portrait-touch-pwa', 'mobile-light'].includes(v.name)) {
      const over = await evaluate(cdp, 'document.documentElement.scrollWidth - document.documentElement.clientWidth');
      check('整页无横向溢出', over <= 0, `溢出 ${over}px`);
    }
    await screenshot(cdp, v.name);
    await sleep(200);
    check('控制台无错误', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
  }
}

async function main() {
  const server = await startServer();
  const base = `http://127.0.0.1:${server.address().port}`;
  let session = null;
  try {
    session = await launch();
    const { cdp } = session;
    cdp.on('Runtime.exceptionThrown', p => errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text || '未知异常'));
    cdp.on('Runtime.consoleAPICalled', p => { if (p.type === 'error') errors.push(p.args.map(a => a.value ?? a.description ?? a.type).join(' ')); });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    for (const v of SCENARIOS) await runScenario(cdp, v, base);
    console.log(failures.length ? `\n未通过 ${failures.length} 项：\n- ${failures.join('\n- ')}` : '\n全部视口场景通过');
    process.exitCode = failures.length ? 1 : 0;
  } finally {
    // 彻底清理：关连接、杀浏览器并等其真正退出后再删临时配置，避免子进程回写残留
    if (session) {
      session.cdp.close();
      const exited = new Promise(r => session.child.once('exit', r));
      session.child.kill('SIGKILL');
      await Promise.race([exited, sleep(3000)]);
      fs.rmSync(session.profile, { recursive: true, force: true });
    }
    for (const s of sockets) s.destroy();
    await new Promise(r => server.close(r));
  }
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
