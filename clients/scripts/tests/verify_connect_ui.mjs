#!/usr/bin/env node
/* 零依赖 Chromium 真机视口验收：首帧注入、原生三字段序列化与六张截图。 */
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dist = path.join(root, 'desktop/dist');
const outputDir = process.env.VERIFY_SHOTS_DIR || path.join(os.tmpdir(), 'tailai-connect-ui-shots');
const forbidden = ['服务器档案', '连接档案', '浏览器模式', '槽位', '/api/health', '/console'];
const viewports = [
  { name: 'desktop-1440-light', width: 1440, height: 900, mobile: false },
  { name: 'desktop-1440-editor', width: 1440, height: 900, mobile: false },
  { name: 'desktop-1440-dark', width: 1440, height: 900, mobile: false, dark: true },
  { name: 'ipad-1024x768', width: 1024, height: 768, mobile: true },
  { name: 'ipad-820x1180', width: 820, height: 1180, mobile: true },
  { name: 'mobile-390x844', width: 390, height: 844, mobile: true }
];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function contentType(file) {
  return ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' })[path.extname(file)] || 'application/octet-stream';
}

async function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, slot: 'green' }));
      return;
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.resolve(dist, relative);
    if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address === 'object', '临时 HTTP 服务未获得端口');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function waitForEndpoint(browser, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => finish(new Error('Chromium 启动超时：未发现 CDP 端点')), timeoutMs);
    const onData = (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) finish(null, match[1]);
    };
    const onExit = (code) => finish(new Error(`Chromium 提前退出：${code}\n${stderr.slice(-2000)}`));
    const finish = (error, endpoint) => {
      clearTimeout(timer);
      browser.stderr.off('data', onData);
      browser.off('exit', onExit);
      if (error) reject(error); else resolve(endpoint);
    };
    browser.stderr.on('data', onData);
    browser.on('exit', onExit);
  });
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    this.listeners = new Map();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`CDP ${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result || {});
        return;
      }
      const handlers = this.listeners.get(message.method) || [];
      for (const handler of handlers) handler(message.params || {}, message.sessionId);
    });
  }

  static async connect(endpoint) {
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); }, { once: true });
    });
    return new CDP(socket);
  }

  send(method, params = {}, sessionId) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 调用超时`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(method, handler) {
    const handlers = this.listeners.get(method) || [];
    handlers.push(handler);
    this.listeners.set(method, handlers);
  }

  close() { this.socket.close(); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(read, predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await sleep(50);
  }
  throw new Error(`等待超时：${label}；最后结果 ${JSON.stringify(last)}`);
}

async function attachPage(cdp) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  assert(sessionId, 'CDP 页面会话创建失败');
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

function firstFrameScript() {
  return `(function () {
    function applyInitialLook() {
      try {
        if (document && document.documentElement) {
          window.__initialLookApplied = true;
          var saved = localStorage.getItem('tailai_theme') || (window.__TEST_DEFAULT_THEME || 'light');
          var dark = saved === 'dark' || (saved === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
          document.documentElement.dataset.theme = dark ? 'dark' : 'light';
          document.documentElement.style.backgroundColor = dark ? '#0b0e14' : '#f6f7fa';
          var meta = document.querySelector('meta[name="theme-color"]');
          if (meta) meta.setAttribute('content', dark ? '#0b0e14' : '#f6f7fa');
          return true;
        }
      } catch (_) {}
      return false;
    }
    window.__initialLookDeferred = !document.documentElement;
    if (!applyInitialLook() && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', applyInitialLook, { once: true });
    }
    window.__TAILAI_SHELL_VERSION = '1.0.0';
    window.__TAILAI_INITIAL_THEME = window.__TEST_DEFAULT_THEME || 'light';
    window.__TAILAI_SHELL_PLATFORM = 'linux';
    window.__TAILAI_SHELL_ARCH = 'x64';
    window.__tailaiNavigate = function (url) { window.location.assign(url); };
    window.addEventListener('tailai-native', function (event) {
      if (typeof window.__tailaiNativeEvent === 'function') window.__tailaiNativeEvent(event.detail.type, event.detail.payload);
    });
  })();\n`;
}

function nativeStubScript() {
  return `(function () {
    window.__TEST_DEFAULT_THEME = '__DEFAULT_THEME__';
    try { localStorage.setItem('tailai_theme', window.__TEST_DEFAULT_THEME); } catch (_) {}
    try {
      localStorage.removeItem('tailai.servers.v1');
      localStorage.removeItem('tailai.active-server.v1');
    } catch (_) {}
    window.__nativeCalls = [];
    window.__healthRequests = [];
    window.__TAURI_INTERNALS__ = {
      invoke: function (cmd, args) {
        window.__nativeCalls.push({ cmd: cmd, args: args || {} });
        if (cmd === 'tailai_get_state') return Promise.resolve({ config: { servers: [], activeServerId: '' }, active_server: null });
        return Promise.resolve({ ok: true });
      }
    };
    var originalFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var value = typeof input === 'string' ? input : (input && input.url) || '';
      if (/\\/api\\/health(?:[?#]|$)/.test(value)) {
        window.__healthRequests.push(value);
        return originalFetch(${JSON.stringify('__ORIGIN__')} + '/api/health', init);
      }
      return originalFetch(input, init);
    };
  })();\n`;
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (result.exceptionDetails) throw new Error(`页面脚本异常：${result.exceptionDetails.text}`);
  return result.result.value;
}

async function click(cdp, sessionId, selector) {
  const point = await evaluate(cdp, sessionId, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('找不到点击目标：${selector}');
    element.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert(point.x >= 0 && point.y >= 0, `点击目标不在视口内：${selector}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }, sessionId);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 }, sessionId);
}

async function visibleButtonsDoNotOverlap(cdp, sessionId, label) {
  const overlaps = await evaluate(cdp, sessionId, `(() => {
    const visible = Array.from(document.querySelectorAll('button')).filter((button) => {
      const style = getComputedStyle(button);
      const rect = button.getBoundingClientRect();
      return !button.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    });
    const result = [];
    for (let i = 0; i < visible.length; i += 1) {
      for (let j = i + 1; j < visible.length; j += 1) {
        const a = visible[i].getBoundingClientRect();
        const b = visible[j].getBoundingClientRect();
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
          result.push([visible[i].textContent.trim(), visible[j].textContent.trim()]);
        }
      }
    }
    return result;
  })()`);
  assert(overlaps.length === 0, `${label} 按钮点击区重叠：${JSON.stringify(overlaps)}`);
}

async function assertPage(cdp, sessionId, origin, label, errors) {
  assert(errors.length === 0, `${label} 页面错误：${errors.join(' | ')}`);
  const state = await evaluate(cdp, sessionId, `(() => {
    const version = document.querySelector('#native-version');
    const update = document.querySelector('#check-update');
    const cards = Array.from(document.querySelectorAll('.startup-card h3')).map((node) => node.textContent.trim());
    return {
      text: document.body.innerText,
      version: version && version.textContent,
      updateVisible: Boolean(update && !update.hidden && getComputedStyle(update).display !== 'none' && update.getBoundingClientRect().height > 0),
      cards: cards,
      urls: Array.from(document.querySelectorAll('.server-url')).map((node) => node.textContent.trim()),
      enterEnabled: Array.from(document.querySelectorAll('.action-enter')).map((button) => button.disabled === false),
      width: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      initialApplied: window.__initialLookApplied === true,
      deferred: window.__initialLookDeferred === true,
      healthRequests: window.__healthRequests || [],
      healthy: Array.from(document.querySelectorAll('.server-meta .status.ok')).length,
      descriptions: Array.from(document.querySelectorAll('.startup-card p')).map((node) => node.textContent.trim()),
      startupVisible: Boolean(document.querySelector('#startup-options') && !document.querySelector('#startup-options').hidden),
      title: document.title,
      heading: document.querySelector('h1').textContent.trim(),
      subtitle: document.querySelector('.subtitle').textContent.trim(),
      tutorial: Boolean(document.querySelector('#troubleshoot')),
      theme: document.documentElement.dataset.theme
    };
  })()`);
  assert(state.version && state.version.includes('CrewDeck 桌面版 v1.0.0'), `${label} 原生版本错误：${state.version}`);
  assert(state.updateVisible, `${label} 检查更新按钮不可见`);
  for (const word of forbidden) assert(!state.text.includes(word), `${label} 页面泄露禁用文本：${word}`);
  assert(state.startupVisible, `${label} 首次引导入口未展示`);
  assert(state.title === '选择 CrewDeck 工作台' && state.heading === '选择工作台', `${label} 首次引导标题错误`);
  assert(state.subtitle === '使用本机内置引擎运行本地 CLI，或连接已部署的远程 VPS', `${label} 首次引导副标题错误`);
  assert(state.cards.length === 2 && state.cards[0] === '使用本机工作台' && state.cards[1] === '连接远程 VPS 工作台', `${label} 引导入口错误：${state.cards}`);
  assert(state.descriptions.length === 2 && state.descriptions[0].includes('本机内置引擎') && state.descriptions[1].includes('远程 CrewDeck Hub'), `${label} 引导说明错误：${state.descriptions}`);
  assert(!state.tutorial, `${label} 切换面板仍包含教程区`);
  assert(state.urls.length === 0, `${label} 首次引导不应展示未保存档案地址`);
  assert(state.enterEnabled.length === 0, `${label} 首次引导不应展示档案进入按钮`);
  assert(state.width <= state.innerWidth, `${label} 横向溢出 ${state.width - state.innerWidth}px`);
  assert(state.initialApplied, `${label} 首帧主题脚本未执行`);
  assert(state.deferred, `${label} 未覆盖 documentElement 尚未就绪的首帧场景`);
  assert(state.healthRequests.length === 0 && state.healthy === 0, `${label} 首次引导不应自动探测或启动本机服务：${JSON.stringify(state.healthRequests)}`);
  await visibleButtonsDoNotOverlap(cdp, sessionId, label);
  return state;
}

async function shot(cdp, sessionId, file, fullPage = false) {
  const metrics = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
  const height = fullPage ? Math.ceil(metrics.cssContentSize.height) : Math.ceil(metrics.cssLayoutViewport.clientHeight);
  const width = Math.ceil(metrics.cssLayoutViewport.clientWidth);
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: fullPage,
    clip: { x: 0, y: 0, width, height, scale: 1 }
  }, sessionId);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  const png = fs.readFileSync(file);
  assert(png.subarray(1, 4).toString() === 'PNG', `截图格式错误：${file}`);
  console.log(`截图 ${path.basename(file)} ${width}x${height}`);
}

let browser;
let cdp;
let sessionId;
let httpServer;
let tempProfile;
const errors = [];

try {
  assert(fs.existsSync('/tmp/chromium'), '未找到 /tmp/chromium');
  assert(fs.existsSync(path.join(dist, 'index.html')), 'desktop/dist 不存在，请先同步连接页资产');
  assert(fs.existsSync(path.join(dist, 'boot.html')), 'desktop/dist 缺少本机启动过渡页');
  fs.mkdirSync(outputDir, { recursive: true });
  const local = await startServer();
  httpServer = local.server;
  console.log(`临时 HTTP 服务 ${local.origin}`);
  tempProfile = fs.mkdtempSync('/tmp/tailai-connect-chromium-');
  browser = spawn('/tmp/chromium', [
    '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--remote-debugging-port=0', `--user-data-dir=${tempProfile}`, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await waitForEndpoint(browser);
  cdp = await CDP.connect(endpoint);
  sessionId = await attachPage(cdp);
  cdp.on('Runtime.exceptionThrown', (params, id) => {
    if (id === sessionId) errors.push(`Runtime.exceptionThrown: ${params.exceptionDetails.text}`);
  });
  cdp.on('Runtime.consoleAPICalled', (params, id) => {
    if (id === sessionId && params.type === 'error') errors.push(`console.error: ${params.args.map((arg) => arg.value || arg.description || '').join(' ')}`);
  });
  const shim = fs.readFileSync(path.join(root, 'shared/bridge-contract/bridge-shim.js'), 'utf8');

  for (const viewport of viewports) {
    errors.length = 0;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height, deviceScaleFactor: 1,
      mobile: viewport.mobile, screenWidth: viewport.width, screenHeight: viewport.height
    }, sessionId);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: viewport.dark ? 'dark' : 'light' }] }, sessionId);
    const injected = (firstFrameScript() + nativeStubScript() + shim)
      .replaceAll('__ORIGIN__', local.origin)
      .replaceAll('__DEFAULT_THEME__', viewport.dark ? 'dark' : 'light');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: injected }, sessionId);
    await cdp.send('Page.navigate', { url: local.origin + '/' }, sessionId);
    await waitUntil(() => evaluate(cdp, sessionId, `document.readyState === 'complete' && !!document.querySelector('#startup-options') && !document.querySelector('#startup-options').hidden && !!document.querySelector('#native-version')`), Boolean, `${viewport.name} 首次引导首屏`);
    let state = await assertPage(cdp, sessionId, local.origin, viewport.name, errors);
    assert(state.theme === (viewport.dark ? 'dark' : 'light'), `${viewport.name} 主题错误：${state.theme}`);

    if (viewport.name === 'desktop-1440-editor') {
      await click(cdp, sessionId, '#start-remote');
      await waitUntil(() => evaluate(cdp, sessionId, `!document.querySelector('#editor').hidden`), Boolean, '添加面板展开');
      const remoteDefault = await evaluate(cdp, sessionId, `(() => {
        const input = document.querySelector('#server-url');
        return {
          name: document.querySelector('#server-name').value,
          value: input.value,
          placeholder: input.placeholder,
          submit: document.querySelector('#save-server').textContent.trim(),
          hint: document.querySelector('#mode-hint').textContent,
          remotePressed: document.querySelector('[data-mode="vps"]').getAttribute('aria-pressed')
        };
      })()`);
      assert(remoteDefault.value === '', `远程面板不应预置连接地址：${remoteDefault.value}`);
      assert(remoteDefault.name === '远程 VPS 工作台', `远程工作台默认名称错误：${remoteDefault.name}`);
      assert(remoteDefault.placeholder === 'https://hub.example.com', `远程地址占位提示错误：${remoteDefault.placeholder}`);
      assert(remoteDefault.submit === '保存并连接', `远程工作台提交文案错误：${remoteDefault.submit}`);
      assert(remoteDefault.hint === '填写你自己部署的 CrewDeck Hub 服务器地址，例如 https://hub.example.com 或 http://100.x.x.x:18880', `远程地址帮助提示错误：${remoteDefault.hint}`);
      assert(remoteDefault.remotePressed === 'true', '远程 VPS 模式未默认选中');
      await click(cdp, sessionId, '[data-mode="local"]');
      const editor = await evaluate(cdp, sessionId, `(() => {
        const input = document.querySelector('#server-url');
        return { value: input.value, fontSize: parseFloat(getComputedStyle(input).fontSize), localPressed: document.querySelector('[data-mode="local"]').getAttribute('aria-pressed') };
      })()`);
      assert(editor.value === 'http://127.0.0.1:18880', `本机服务未自动填值：${editor.value}`);
      assert(editor.fontSize >= 16, `输入框字号不足 16px：${editor.fontSize}`);
      assert(editor.localPressed === 'true', '本机服务胶囊未选中');
      await click(cdp, sessionId, '[data-mode="vps"]');
      assert(await evaluate(cdp, sessionId, `document.querySelector('[data-mode="vps"]').getAttribute('aria-pressed') === 'true'`), '远程 VPS 胶囊未选中');
      assert(await evaluate(cdp, sessionId, `document.querySelector('#server-url').value === '' && document.querySelector('#server-url').placeholder === 'https://hub.example.com'`), '远程 VPS 地址未恢复为空白示例输入');
      assert(errors.length === 0, `编辑面板页面错误：${errors.join(' | ')}`);
      await visibleButtonsDoNotOverlap(cdp, sessionId, viewport.name);
      await evaluate(cdp, sessionId, `window.scrollTo(0, 0)`);
      await shot(cdp, sessionId, path.join(outputDir, viewport.name + '.png'));
      await click(cdp, sessionId, '#close-editor');
      await click(cdp, sessionId, '#start-local');
      await waitUntil(() => evaluate(cdp, sessionId, `window.__nativeCalls.some((call) => call.cmd === 'tailai_connect_server')`), Boolean, '原生连接调用');
      const native = await evaluate(cdp, sessionId, `window.__nativeCalls.filter((call) => call.cmd === 'tailai_save_servers')`);
      assert(native.length > 0, '未调用 tailai_save_servers');
      for (const call of native) {
        assert(Array.isArray(call.args.servers) && call.args.servers.length === 1, '原生服务器列表为空');
        for (const item of call.args.servers) {
          assert(JSON.stringify(Object.keys(item).sort()) === JSON.stringify(['id', 'name', 'url']), `原生 payload 含额外字段：${JSON.stringify(item)}`);
        }
      }
      assert(await evaluate(cdp, sessionId, `window.__nativeCalls.some((call) => call.cmd === 'tailai_connect_server' && call.args.serverId === 'preset-local')`), '本机工作台原生连接参数错误');
      continue;
    }

    if (viewport.name === 'mobile-390x844') {
      await click(cdp, sessionId, '#start-remote');
      await waitUntil(() => evaluate(cdp, sessionId, `!document.querySelector('#editor').hidden`), Boolean, '手机添加面板展开');
      await click(cdp, sessionId, '[data-mode="local"]');
      await click(cdp, sessionId, '[data-mode="vps"]');
      await visibleButtonsDoNotOverlap(cdp, sessionId, '手机添加面板');
      assert(await evaluate(cdp, sessionId, `document.documentElement.scrollWidth <= window.innerWidth`), '手机添加面板横向溢出');
      await click(cdp, sessionId, '#close-editor');
      await waitUntil(() => evaluate(cdp, sessionId, `document.querySelector('#editor').hidden`), Boolean, '手机添加面板关闭');
      await evaluate(cdp, sessionId, `window.scrollTo(0, 0)`);
      await assertPage(cdp, sessionId, local.origin, '手机恢复首屏', errors);
      await shot(cdp, sessionId, path.join(outputDir, viewport.name + '.png'), true);
      continue;
    }

    await shot(cdp, sessionId, path.join(outputDir, viewport.name + '.png'));
  }
  assert(errors.length === 0, `验收结束时页面错误：${errors.join(' | ')}`);
  console.log('验收通过：6 个视口、6 张 PNG、0 页面错误、0 横向溢出。');
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
} finally {
  if (cdp) cdp.close();
  if (browser && browser.exitCode === null) {
    browser.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => browser.once('exit', resolve)), sleep(3000)]);
    if (browser.exitCode === null) browser.kill('SIGKILL');
  }
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  if (tempProfile) fs.rmSync(tempProfile, { recursive: true, force: true });
}
