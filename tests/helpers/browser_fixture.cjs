'use strict';
// 公共浏览器测试夹具：统一模块真源、HTTP 接口契约、Chromium/CDP 生命周期与可复用检查。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: pause } = require('node:timers/promises');

const defaultRootDir = path.resolve(__dirname, '../..');
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
};

// 顺序与构建脚本完全一致；动态导入 build_app_js.mjs 不会触发构建或改写产物。
async function getFrontendModules(rootDir = defaultRootDir, selectedModules) {
  const { FRONTEND_MODULES } = await import(pathToFileURL(path.join(rootDir, 'scripts/build_app_js.mjs')).href);
  const all = [...FRONTEND_MODULES];
  if (selectedModules === undefined) return all;
  if (!Array.isArray(selectedModules)) throw new TypeError('selectedModules 必须是数组');
  const requested = new Set(selectedModules.map(name => String(name).endsWith('.js') ? String(name) : `${name}.js`));
  const unknown = [...requested].filter(name => !all.includes(name));
  if (unknown.length) throw new Error(`未知前端模块：${unknown.join(', ')}`);
  // 按真源顺序过滤并天然去重，调用方传入的排列不影响加载顺序。
  return all.filter(name => requested.has(name));
}

// 只保留前端启动/读取会话实际依赖的最小生产契约；覆盖项按路径浅合并。
function buildDefaultApiMocks(overrides = {}) {
  const auth = {
    access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
    unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true,
    min_password_len: 8, retry_after: 0,
  };
  const thread = {
    id: 1, title: 'Fixture thread', engine: 'codex', model: 'test', status: 'idle',
    running: false, unread_done: false, messages: [], tool_events: [],
  };
  return {
    '/api/health': { ok: true, service: 'tail-ai-hub' },
    '/api/auth/status': { ...auth },
    '/api/bootstrap': {
      engine_ui_meta: {}, context_windows: {}, threads_version: 'fixture-v1',
      thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      engines: [], discovered_engines: [], installed_discovered_clis: [], engine_accounts: [],
      gateway_bindings: [], gateway_model_efforts: {}, default_account_meta: {},
      custom_providers: [], dots_enabled: false, dots_summary: {}, exits: [], workspaces: [],
      threads: [], pc_status: {}, peer: { ip: '127.0.0.1', node: '', user: '' },
      has_passcode: false, auth: { ...auth }, ui_prefs: {}, remote_quota_presets: [],
      provider_presets: [], local_title_models: [], model_metadata_overrides: {},
      model_pricing: {}, local_gateways: [], gateway_plugin_config: {}, custom_exits: {},
      admin_panel_url: '', workbench_customization: {}, native_orchestrator: {},
    },
    '/api/threads': { threads: [] },
    // 与 GET /api/threads/{id} 的 cached_detail 响应一致，server 会回填路径中的真实 id。
    '/api/threads/:thread_id': {
      thread: { ...thread }, messages: [], compact_events: [], compaction_status: {}, version: 'fixture-v1',
    },
    '/api/ui-prefs': { ui_prefs: {} },
    ...overrides,
  };
}

const STANDARD_VIEWPORTS = Object.freeze([
  Object.freeze({ name: 'desktop', width: 1440, height: 900, mobile: false }),
  Object.freeze({ name: 'ipad-landscape', width: 1024, height: 768, mobile: false }),
  Object.freeze({ name: 'ipad-portrait', width: 768, height: 1024, mobile: true }),
  Object.freeze({ name: 'phone', width: 390, height: 844, mobile: true }),
]);

function routePattern(pathname) {
  const parts = pathname.split('/');
  return new RegExp('^' + parts.map(part => part.startsWith(':') ? '([^/]+)' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '$');
}

function findRoute(routes, pathname) {
  if (Object.hasOwn(routes, pathname)) return { value: routes[pathname], params: {} };
  for (const [route, value] of Object.entries(routes)) {
    if (!route.includes(':')) continue;
    const match = pathname.match(routePattern(route));
    if (!match) continue;
    const keys = route.split('/').filter(part => part.startsWith(':'));
    return { value, params: Object.fromEntries(keys.map((key, index) => [key.slice(1), decodeURIComponent(match[index + 1])])) };
  }
  return null;
}

function sendPayload(res, payload, forcedType) {
  if (payload === undefined || payload === null) return res.writeHead(204).end();
  const wrapped = payload && typeof payload === 'object' && !Buffer.isBuffer(payload)
    && (Object.hasOwn(payload, 'body') || Object.hasOwn(payload, 'status') || Object.hasOwn(payload, 'headers'));
  const status = wrapped ? Number(payload.status || 200) : 200;
  const headers = { 'Cache-Control': 'no-store', ...(wrapped ? payload.headers || {} : {}) };
  let body = wrapped ? payload.body : payload;
  if (body === undefined || body === null) body = '';
  if (Buffer.isBuffer(body)) {
    // 静态文件已经是字节流，必须原样返回；显式 MIME（如 text/css）优先于默认值。
    headers['Content-Type'] = forcedType || headers['Content-Type'] || contentTypes['.png'];
    return res.writeHead(status, headers).end(body);
  }
  if (typeof body !== 'string') {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json; charset=utf-8';
    body = JSON.stringify(body);
  }
  headers['Content-Type'] ||= forcedType || 'text/plain; charset=utf-8';
  return res.writeHead(status, headers).end(body);
}

async function createFixtureServer(opts) {
  const rootDir = opts.rootDir || defaultRootDir;
  const staticDir = path.resolve(opts.staticDir || path.join(rootDir, 'static'));
  const page = opts.page || '<!doctype html><meta charset="utf-8"><script src="/runtime.js"></script>';
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname === '/' || pathname === '/runtime.js') {
        return sendPayload(res, pathname === '/' ? page : opts.runtime, pathname === '/' ? contentTypes['.html'] : contentTypes['.js']);
      }
      const custom = findRoute(opts.routes || {}, pathname);
      if (custom) return sendPayload(res, await custom.value({ req, res, url, params: custom.params }));
      const api = findRoute(opts.apiMocks || {}, pathname);
      if (api) {
        let payload = typeof api.value === 'function' ? await api.value({ req, res, url, params: api.params }) : api.value;
        if (pathname.startsWith('/api/threads/') && payload && typeof payload === 'object' && payload.thread && api.params.thread_id) {
          payload = { ...payload, thread: { ...payload.thread, id: api.params.thread_id } };
        }
        return sendPayload(res, payload);
      }
      if (!pathname.startsWith('/static/')) return res.writeHead(404, { 'Content-Type': contentTypes['.json'] }).end('{"detail":"Not Found"}');
      const file = path.resolve(staticDir, `.${pathname.slice('/static'.length)}`);
      if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
      return sendPayload(res, fs.readFileSync(file), contentTypes[path.extname(file)] || 'application/octet-stream');
    } catch (error) {
      if (!res.headersSent) res.writeHead(404, { 'Content-Type': contentTypes['.json'] });
      res.end(JSON.stringify({ detail: error.code === 'ENOENT' ? 'Not Found' : String(error.message || error) }));
    }
  });
  return server;
}

function closeHttpServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      server.closeAllConnections();
      resolve();
      return;
    }
    server.close(error => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
    // 不等待 keep-alive 连接自然超时，避免测试退出阶段悬挂。
    server.closeAllConnections();
  });
}

// CDP pipe 使用 NUL 分帧；断连时主动拒绝所有等待项，不让失败清理被超时拖住。
function connectCdp(browser, onEvent) {
  let sequence = 0;
  let partial = '';
  const pending = new Map();
  const failAll = error => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  };
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      onEvent?.(message, message.sessionId);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(`${message.method || 'CDP'}: ${message.error.message}`));
        else waiter.resolve(message.result);
      }
    }
  });
  browser.stdio[4].on('end', () => failAll(new Error('CDP 输出管道已关闭')));
  browser.stdio[4].on('error', failAll);
  browser.stdio[3].on('error', failAll);
  browser.on('error', failAll);
  browser.on('close', () => failAll(new Error('Chromium 已退出')));
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试超时：' + method)); }, 10000);
    pending.set(id, { resolve, reject, timer });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0', error => {
      if (!error) return;
      pending.delete(id); clearTimeout(timer); reject(error);
    });
  });
  call.close = () => failAll(new Error('CDP 会话已关闭'));
  return call;
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  // 独立进程组确保 renderer/zygote 等后代也退出，而不只结束 Chromium 主进程。
  try { process.kill(-browser.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  if (browser.exitCode === null && !browser.signalCode) browser.kill('SIGKILL');
  if (browser.exitCode === null && !browser.signalCode) {
    await new Promise(resolve => {
      const timer = setTimeout(done, 3000);
      function done() { clearTimeout(timer); browser.off('close', done); resolve(); }
      browser.once('close', done);
    });
  }
}

async function until(probe, label, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await probe();
    if (value) return value;
    await pause(30);
  }
  throw new Error('等待超时：' + label);
}

async function launchBrowserCdp(opts = {}) {
  // 所有资源在 try 头部预声明；初始化任一阶段失败也走同一套幂等清理。
  let browser = null;
  let server = null;
  let profileDir = null;
  let call = null;
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    const errors = [];
    try { call?.close(); } catch (error) { errors.push(error); }
    try { await stopBrowser(browser); } catch (error) { errors.push(error); }
    try { if (server) await closeHttpServer(server); } catch (error) { errors.push(error); }
    try { if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }); } catch (error) { errors.push(error); }
    if (errors.length) throw errors[0];
  };
  try {
    const rootDir = opts.rootDir || defaultRootDir;
    const chromium = opts.chromium || process.env.CHROMIUM_BIN || '/tmp/chromium';
    assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
    const modules = await getFrontendModules(rootDir, opts.modules);
    const runtime = opts.runtime || "(() => {\n'use strict';\n" + modules.map(name =>
      fs.readFileSync(path.join(rootDir, 'static/src', name), 'utf8')).join('') + (opts.runtimeTail || '') + '\n})();';
    server = await createFixtureServer({ ...opts, rootDir, runtime, apiMocks: opts.apiMocks || buildDefaultApiMocks() });
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-browser-fixture-'));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-breakpad', '--disable-crash-reporter', '--no-first-run',
      '--no-default-browser-check', '--no-proxy-server', '--remote-debugging-pipe', '--user-data-dir=' + profileDir, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    await once(browser, 'spawn');
    const errors = [];
    let handler = () => {};
    call = connectCdp(browser, (message, sessionId) => handler(message, sessionId));
    const { browserContextId } = await call('Target.createBrowserContext');
    const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const dev = (method, params = {}) => call(method, params, sessionId);
    handler = (message, sid) => {
      if (sid && sid !== sessionId) return;
      if (message.method === 'Runtime.exceptionThrown') {
        const detail = message.params.exceptionDetails;
        errors.push(detail.exception?.description || detail.text);
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
      }
    };
    const evaluate = async expression => {
      const { result, exceptionDetails } = await dev('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    await dev('Page.enable'); await dev('Runtime.enable'); await dev('Network.enable');
    await dev('Network.setBypassServiceWorker', { bypass: true });
    await dev('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: opts.reducedMotion || 'no-preference' }] });
    const setViewport = viewport => {
      const width = Number(viewport.width), height = Number(viewport.height);
      assert.ok(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0, '视口宽高必须为正数');
      return dev('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: viewport.deviceScaleFactor || 1, mobile: viewport.mobile ?? width <= 768,
      });
    };
    await setViewport(opts.viewport || STANDARD_VIEWPORTS[0]);
    await dev('Page.navigate', { url: origin + (opts.pathname || '/') });
    try {
      await until(() => evaluate(`document.readyState === 'complete' && (${opts.waitFor || 'true'})`), opts.readyLabel || '专项页面就绪', opts.readyTimeout || 8000);
    } catch (error) { throw new Error(error.message + '；页面错误：' + errors.join(' | ')); }
    return {
      rootDir, modules, runtime, page: opts.page, origin, browser, server, profileDir, errors,
      call, dev, evaluate, setViewport, close: cleanup,
      captureScreenshot: name => maybeCaptureScreenshot(dev, name),
    };
  } catch (error) {
    try { await cleanup(); }
    catch (cleanupError) { error.message += `；清理失败：${cleanupError.message}`; }
    throw error;
  }
}

async function withBrowserSession(opts, fn) {
  // 即使 launch 只完成一半，launchBrowserCdp 自身也已负责失败路径清理。
  let session = null;
  let result;
  let failure;
  try { session = await launchBrowserCdp(opts); result = await fn(session); }
  catch (error) { failure = error; }
  finally {
    if (session) {
      try { await session.close(); }
      catch (error) { if (!failure) failure = error; }
    }
  }
  if (failure) throw failure;
  return result;
}

async function maybeCaptureScreenshot(cdp, name) {
  const directory = (process.env.SCREENSHOT_DIR || '').trim();
  if (!directory) return null;
  const dev = typeof cdp === 'function' ? cdp : cdp.dev;
  const filename = String(name).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '') + '.png';
  const screenshot = await dev('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, filename);
  fs.writeFileSync(file, Buffer.from(screenshot.data, 'base64'));
  return file;
}

function assertNoHorizontalOverflow(metrics, label = '页面') {
  assert.ok(metrics && Number.isFinite(metrics.scrollWidth) && Number.isFinite(metrics.innerWidth), label + ' 缺少有效的宽度快照');
  assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1, `${label} 横向溢出 ${metrics.scrollWidth}>${metrics.innerWidth}`);
}

const readHorizontalOverflow = evaluate => evaluate('({scrollWidth:document.documentElement.scrollWidth,innerWidth:window.innerWidth})');

async function readElementCenterHit(evaluate, selector, { scrollIntoView = true } = {}) {
  return evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return {found:false,hit:false};
    ${scrollIntoView ? "el.scrollIntoView({block:'center',inline:'nearest'});" : ''}
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {found:true,hit:!!r.width&&!!r.height&&!!hit&&(hit===el||el.contains(hit)),x,y,tag:hit?.tagName||'',id:hit?.id||''};
  })()`);
}

function assertCenterHit(metrics, label = '元素') {
  assert.ok(metrics && metrics.hit, `${label} 中心点被遮挡或不可命中：${JSON.stringify(metrics)}`);
}

async function assertElementCenterHit(evaluate, selector, label = selector) {
  const metrics = await readElementCenterHit(evaluate, selector);
  assert.ok(metrics.found, label + ' 不存在');
  assertCenterHit(metrics, label);
  return metrics;
}

function assertNoConsoleErrors(errors, label = '专项页面') {
  assert.deepEqual(errors, [], `${label} 出现控制台错误：${errors.join(' | ')}`);
}

module.exports = {
  getFrontendModules, buildDefaultApiMocks, launchBrowserCdp, withBrowserSession,
  maybeCaptureScreenshot, STANDARD_VIEWPORTS, until,
  assertNoHorizontalOverflow, readHorizontalOverflow,
  readElementCenterHit, assertCenterHit, assertElementCenterHit, assertNoConsoleErrors,
};
