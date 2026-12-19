'use strict';
// 选模浮层三端真机验收：复现手机满配头部挤压场景，验证列表高度保底、独立/兜底滑动、顶部单行思考胶囊免下滑与点击模型一键即选。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const cssType = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function findBrowser() {
  return [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/tmp/chromium',
    '/opt/crewdeck/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].find((file) => file && fsSync.existsSync(file));
}

function sendWs(socket, data) {
  const body = Buffer.from(JSON.stringify(data));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

function closeFrame(code) {
  return Buffer.from([136, 2, code >> 8, code & 255]);
}

async function until(fn, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw lastError || new Error('等待超时：' + label);
}

// 1:1 复刻用户截图场景：4 个已登录引擎 + 6 个未登录隐藏引擎 + 2 个多账号 + 最近常用 + 超过 6 组模型显示搜索框
function createFixture() {
  const agyModels = [
    { id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
    { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-pro-low', label: 'Gemini 4 Pro (Low)' },
    { id: 'gemini-4-pro-high', label: 'Gemini 4 Pro (High)' },
    { id: 'claude-sonnet-4-5-low', label: 'Claude Sonnet 4.5 (Low)' },
    { id: 'claude-sonnet-4-5-high', label: 'Claude Sonnet 4.5 (High)' },
    { id: 'claude-opus-4-5-low', label: 'Claude Opus 4.5 (Low)' },
    { id: 'claude-opus-4-5-high', label: 'Claude Opus 4.5 (High)' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', efforts: [''] },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: [''] },
    { id: 'gpt-oss-120b', label: 'GPT OSS 120B', efforts: [''] },
  ];
  const codexModels = Array.from({ length: 10 }, (_, i) => ({
    id: i === 0 ? 'gpt-5.4' : (i === 2 ? 'gpt-6.2-astra' : `gpt-codex-${i + 1}`),
    label: i === 0 ? 'GPT-5.4' : (i === 2 ? 'GPT-6.2 Astra' : `Codex 模型 ${i + 1}`),
    efforts: ['', 'low', 'medium', 'high', 'xhigh'],
  }));
  const droidModels = Array.from({ length: 9 }, (_, i) => ({
    id: `droid-model-${i + 1}`,
    label: `Droid 模型 ${i + 1}`,
    efforts: [''],
  }));
  const wbModels = Array.from({ length: 9 }, (_, i) => ({
    id: i === 0 ? 'MiniMax-M4' : `wb-model-${i + 1}`,
    label: i === 0 ? 'MiniMax-M4' : `WorkBuddy 模型 ${i + 1}`,
    tag: '目录倍率 0.35×',
    efforts: ['', 'low', 'medium', 'high', 'max'],
  }));

  const engines = [
    { id: 'droid', name: 'Factory Droid', logged_in: true, installed: true, default_model: 'droid-model-1', preset_models: droidModels, efforts: [''] },
    { id: 'agy', name: 'AGY (Gemini)', logged_in: true, installed: true, default_model: 'gemini-4-carbon-high', preset_models: agyModels, efforts: [''] },
    { id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5.4', preset_models: codexModels, efforts: ['', 'low', 'medium', 'high', 'xhigh'] },
    { id: 'workbuddy', name: 'WorkBuddy', logged_in: true, installed: true, default_model: 'MiniMax-M4', preset_models: wbModels, efforts: ['', 'low', 'medium', 'high', 'max'] },
    { id: 'claude', name: 'Claude', logged_in: false, installed: true, preset_models: [{ id: 'claude-4', label: 'Claude 4' }], efforts: ['', 'low', 'medium', 'high'] },
    { id: 'kimi', name: 'Kimi Code', logged_in: false, installed: true, preset_models: [{ id: 'kimi-k2', label: 'Kimi K2' }], efforts: [''] },
    { id: 'glm', name: 'GLM Coding', logged_in: false, installed: true, preset_models: [{ id: 'glm-5', label: 'GLM 5' }], efforts: ['', 'low', 'medium', 'high'] },
    { id: 'muse', name: 'Meta Muse', logged_in: false, installed: true, preset_models: [{ id: 'muse-1', label: 'Muse 1' }], efforts: [''] },
    { id: 'qwen', name: 'Qwen CLI', logged_in: false, installed: true, preset_models: [{ id: 'qwen-max', label: 'Qwen Max' }], efforts: [''] },
    { id: 'deepseek', name: 'DeepSeek CLI', logged_in: false, installed: true, preset_models: [{ id: 'ds-r1', label: 'DeepSeek R1' }], efforts: [''] },
  ];

  const engineAccounts = {
    agy: {
      active: 'official_20x',
      items: [
        { id: 'acc_5x', name: '5x' },
        { id: 'official_20x', name: '20X · 官方' },
      ],
    },
    codex: {
      active: 'default',
      items: [
        { id: 'default', name: '默认账号' },
        { id: 'example', name: 'example · Key' },
      ],
    },
  };

  const uiPrefs = {
    selected_engine: 'agy',
    selected_model: 'gemini-4-carbon-high',
    selected_effort: '',
    selected_exit: 'auto',
    show_unauth_engines: false,
    engine_models: {
      agy: { model: 'gemini-4-carbon-high', effort: '' },
      codex: { model: 'gpt-5.4', effort: 'high' },
      droid: { model: 'droid-model-1', effort: '' },
      workbuddy: { model: 'MiniMax-M4', effort: 'max' },
    },
    recent_models: [
      { engine: 'workbuddy', model: 'MiniMax-M4', effort: 'max' },
      { engine: 'droid', model: 'droid-model-1', effort: '' },
    ],
    sidebar_folders: ['/workspace/demo'],
    collapsed_folders: [],
  };

  const tid = 'mpop-verify-thread';
  const now = 1796525173;
  const thread = {
    id: tid, title: '手机选模与思考等级实测会话', engine: 'agy', model: 'gemini-4-carbon-high', effort: '',
    exit_id: 'auto', status: 'idle', workspace_dir: '/workspace/demo', turn_count: 1,
    created_at: now - 120, updated_at: now - 10,
  };
  const detail = {
    thread,
    messages: [
      { id: 1, thread_id: tid, turn_index: 1, role: 'user', content: '测试手机选模滑动与思考深度', status: 'done', created_at: now - 60 },
      { id: 2, thread_id: tid, turn_index: 1, role: 'assistant', engine: 'agy', model: 'gemini-4-carbon-high', content: '收到，请测试选模浮层。', status: 'done', created_at: now - 50 },
    ],
    has_more_messages: false, oldest_message_id: 1, total_messages: 2, queued_prompts: [],
  };
  return { engines, engineAccounts, uiPrefs, tid, thread, detail };
}

async function run() {
  // 静态契约断言
  const htmlSrc = fsSync.readFileSync(path.join(staticRoot, 'index.html'), 'utf8');
  const cssSrc = fsSync.readFileSync(path.join(staticRoot, 'app.css'), 'utf8');
  const jsSrc = fsSync.readFileSync(path.join(staticRoot, 'app.js'), 'utf8');
  // 本轮构建改用内容哈希版本号，js/css 各自带 v= 哈希即可随内容刷新缓存。
  assert.match(htmlSrc, /app\.css\?v=[0-9a-f]{8,}"/, 'index.html 缺少基于内容哈希的 CSS 缓存参数');
  assert.match(htmlSrc, /app\.js\?v=[0-9a-f]{8,}"/, 'index.html 缺少基于内容哈希的 JS 缓存参数');
  assert.match(cssSrc, /\.model-depth-bar\s*\{/, 'app.css 缺少 .model-depth-bar 样式');
  // 矮视口改为限高滚动：列表保留最大高度由外层浮层滚动承接，运行时再校验可视高度保底。
  assert.match(cssSrc, /#modelPopover\.is-compact-scroll\s+\.model-pop-list\s*\{[^}]*max-height:\s*196px/, '缺少矮视口列表限高滚动');
  assert.ok(jsSrc.includes('syncModelPopoverScroll') && jsSrc.includes('applyModelDepth') && jsSrc.includes('pickGroupOption'), 'app.js 缺少选模优化函数');

  const bin = findBrowser();
  assert.ok(bin, '未找到 Chromium 可执行文件');
  const html = await fs.readFile(path.join(staticRoot, 'index.html'), 'utf8');
  const sockets = new Set();
  let stateRef = createFixture();
  let scenario = 'blank';
  let browser;
  let cdp;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (body) => res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));

    if (req.method === 'POST' && url.pathname === '/api/ui-prefs') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        try { Object.assign(stateRef.uiPrefs, JSON.parse(raw || '{}')); } catch {}
        json({ ok: true, ui_prefs: stateRef.uiPrefs });
      });
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/engine-accounts/') && url.pathname.endsWith('/switch')) {
      const eng = url.pathname.split('/')[3];
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        if (stateRef.engineAccounts[eng]) stateRef.engineAccounts[eng].active = body.account;
        json(stateRef.engineAccounts[eng] || { active: 'default', items: [] });
      });
      return;
    }
    if (url.pathname === '/api/bootstrap') {
      return json({
        ok: true, app_title: 'TailAI', auth_required: false, authenticated: true, tailnet_only: true,
        default_workspace: '/workspace/demo',
        workspaces: [{ name: '默认远程 Agent', path: '/workspace/demo' }],
        exits: [{ id: 'auto', name: '智能分流', short_name: '智能分流', probe: { ok: true, ip: '192.0.2.1', loc: 'SG', latency_ms: 12 } }],
        engines: stateRef.engines,
        engine_accounts: stateRef.engineAccounts,
        custom_providers: [],
        threads: scenario === 'thread' ? [stateRef.thread] : [],
        pc_hosts: [], pc_sessions_deferred: true, ui_prefs: stateRef.uiPrefs, active_runs: [], context_windows: {},
      });
    }
    if (url.pathname === `/api/threads/${stateRef.tid}`) return json(stateRef.detail);
    if (url.pathname === '/api/inbox') return json({ ok: true, items: [], unread_count: 0 });
    if (url.pathname === '/api/dots/overview') return json({ ok: true, tasks: [], recent_runs: [] });
    if (url.pathname === '/api/usage') return json({ ok: true, quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [], recent_calls: [] } });
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    if (url.pathname === '/fixture-storage') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><title>fixture</title>');
    if (url.pathname === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    if (url.pathname.startsWith('/static/')) {
      const file = path.resolve(root, '.' + url.pathname);
      if (file.startsWith(staticRoot + path.sep)) {
        try {
          const bytes = await fs.readFile(file);
          return res.writeHead(200, { 'Content-Type': cssType[path.extname(file)] || 'application/octet-stream' }).end(bytes);
        } catch {}
      }
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${stateRef.tid}`].includes(pathname)) return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', (data) => { if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000)); });
    if (pathname === '/ws/events') return sendWs(socket, { type: 'events_snapshot', threads: scenario === 'thread' ? [stateRef.thread] : [], context_windows: {} });
    sendWs(socket, { type: 'snapshot', ...stateRef.detail });
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-mpop-verify-'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let browserError;
    browser = spawn(bin, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    browser.on('error', (err) => { browserError = err; });
    const [port, devtoolsPath] = await until(async () => {
      if (browserError) throw browserError;
      const val = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return val?.trim().split('\n');
    }, 'Chromium 调试端口', 10000);

    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp, 'open');
    let seqId = 0;
    const pending = new Map();
    const sessionListeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) pending.get(msg.id)?.(msg);
      else if (msg.sessionId && sessionListeners.has(msg.sessionId)) sessionListeners.get(msg.sessionId)(msg);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seqId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时：' + method)); }, 10000);
      pending.set(id, (resp) => {
        clearTimeout(timer); pending.delete(id);
        if (resp.error) reject(new Error(method + ': ' + resp.error.message));
        else resolve(resp.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    // 覆盖桌面浅深色、iPad 横屏与竖屏、手机常见屏与用户截图同款屏（360×660 空白页/对话页）、320×640 极窄屏、390×420 软键盘矮屏
    const viewports = [
      [1440, 900, 'light', 'blank'],
      [1440, 900, 'dark', 'thread'],
      [1180, 820, 'light', 'thread'],
      [820, 1180, 'light', 'blank'],
      [390, 844, 'light', 'blank'],
      [390, 844, 'dark', 'thread'],
      [360, 660, 'light', 'blank'],
      [360, 660, 'light', 'thread'],
      [320, 640, 'light', 'blank'],
      [390, 420, 'light', 'thread'],
    ];

    for (const [width, height, theme, kind] of viewports) {
      scenario = kind;
      stateRef = createFixture();
      const touch = width <= 860;
      const label = `${width}×${height} ${theme} ${kind}`;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const pageErrors = [];
      let sessionId = null;
      try {
        ({ sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true }));
        sessionListeners.set(sessionId, (evt) => {
          if (evt.method === 'Runtime.exceptionThrown') {
            pageErrors.push(evt.params?.exceptionDetails?.exception?.description || evt.params?.exceptionDetails?.text || 'RuntimeException');
          }
        });
        const session = (method, params) => dev(method, params, sessionId);
        await session('Runtime.enable');
        await session('Page.enable');
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `window.__uncaughtErrors=[];window.addEventListener('error',e=>window.__uncaughtErrors.push(e.message||String(e)));window.addEventListener('unhandledrejection',e=>window.__uncaughtErrors.push(String(e.reason||e)));`,
        });
        const evaluate = async (expression) => {
          const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
          return result.result.value;
        };
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch });
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });

        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '预置页');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)})`);
        await session('Page.navigate', { url: origin + (kind === 'thread' ? '/#thread=' + stateRef.tid : '/') });
        // 静态 HTML 自带占位工作区名，必须等到 bootstrap 下发真实工作区后再点击，避免启动竞态。
        await until(() => evaluate("(document.querySelector('#workspaceName')?.textContent || '').includes('默认远程 Agent') && document.documentElement.dataset.theme === " + JSON.stringify(theme)), '工作台就绪');

        // 1. 打开选模浮层（默认在 Gemini，含多账号 5x / 20X·官方 + 思考深度条 + 最近常用 + 搜索框 + 6个隐藏项底栏）
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("!document.querySelector('#modelPopover').hidden"), '选模浮层打开');
        // 新契约：默认展示紧凑账号状态条，账号按钮排收起；点「锁定」展开后才渲染可锁定账号。
        const accountBarState = await evaluate(`(() => {
          const pop = document.querySelector('#modelPopover');
          return {
            bar: !!pop.querySelector('.cli-account-bar'),
            choices: !!pop.querySelector('.cli-account-choices'),
            toggle: !!pop.querySelector('[data-account-picker-toggle="model-account"]'),
          };
        })()`);
        assert.deepEqual(accountBarState, { bar: true, choices: false, toggle: true }, `[${label}] 账号状态条默认收起契约不符`);
        await evaluate("document.querySelector('#modelPopover [data-account-picker-toggle=\"model-account\"]').click()");
        // 新契约：展开后按真实账号渲染按钮排（本夹具 AGY 有 5x / 20X·官方 两个账号），不再有旧的 other 占位。
        await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return !!p.querySelector('.cli-account-choices') && p.querySelectorAll('[data-model-account]').length >= 2; })()"), '账号按钮排展开');
        await evaluate("document.querySelector('#modelPopover [data-account-picker-toggle=\"model-account\"]').click()");
        await until(() => evaluate("!document.querySelector('#modelPopover .cli-account-choices')"), '账号按钮排重新收起');

        const metrics = await evaluate(`(() => {
          const pop = document.querySelector('#modelPopover');
          const list = pop.querySelector('.model-pop-list');
          const depthBar = pop.querySelector('.model-depth-bar');
          const filterInp = pop.querySelector('#modelFilterInp');
          const promptInp = document.querySelector('#promptInput');
          const pr = pop.getBoundingClientRect();
          const dr = depthBar ? depthBar.getBoundingClientRect() : null;
          // 检验列表真实可滚动性
          const prevScroll = list.scrollTop;
          list.scrollTop = 120;
          const scrolledList = list.scrollTop;
          list.scrollTop = prevScroll;
          // 检验内部关键块均无横向溢出
          const horizOverflow = ['.model-tabs', '.cli-account-bar', '.model-depth-bar', '.model-pop-list', 'footer']
            .map((sel) => {
              const el = pop.querySelector(sel);
              return el ? Math.max(0, el.scrollWidth - el.clientWidth - 1) : 0;
            });
          // 检验思考深度胶囊无需滚动即在浮层可视区内且未被遮挡
          const pills = [...pop.querySelectorAll('.model-depth-pill')];
          const pillsReachable = pills.length > 0 && pills.every((btn) => {
            const r = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1 && hit && btn.contains(hit);
          });
          return {
            listHeight: list.clientHeight,
            listScrollHeight: list.scrollHeight,
            scrolledList,
            hasOldDepthMenu: Boolean(pop.querySelector('.depth-menu')),
            hasDepthBar: Boolean(depthBar),
            pillsCount: pills.length,
            pillsReachable,
            depthAboveList: dr ? dr.bottom <= list.getBoundingClientRect().top + 50 : false,
            docOverflow: document.documentElement.scrollWidth - window.innerWidth,
            popInViewport: pr.left >= -0.5 && pr.right <= window.innerWidth + 0.5 && pr.top >= -0.5 && pr.bottom <= window.innerHeight + 0.5,
            horizOverflow,
            filterFont: filterInp ? parseFloat(getComputedStyle(filterInp).fontSize) : 16,
            promptFont: promptInp ? parseFloat(getComputedStyle(promptInp).fontSize) : 16,
          };
        })()`);

        assert.ok(metrics.listHeight >= 120, `[${label}] 模型列表可视高度不足：${metrics.listHeight}px`);
        assert.ok(metrics.scrolledList > 0, `[${label}] 模型列表无法纵向滑动（scrollHeight=${metrics.listScrollHeight}, clientHeight=${metrics.listHeight}）`);
        assert.equal(metrics.hasOldDepthMenu, false, `[${label}] 不应再生成旧版行下 .depth-menu`);
        assert.equal(metrics.hasDepthBar, true, `[${label}] 应固定展示顶部单行 .model-depth-bar`);
        assert.equal(metrics.pillsReachable, true, `[${label}] 思考深度胶囊必须无需下滑即直接可见可点`);
        assert.equal(metrics.docOverflow, 0, `[${label}] 页面存在横向溢出`);
        assert.equal(metrics.popInViewport, true, `[${label}] 浮层超出视口边界`);
        assert.deepEqual(metrics.horizOverflow, [0, 0, 0, 0, 0], `[${label}] 浮层内部模块横向溢出：${JSON.stringify(metrics.horizOverflow)}`);
        if (width <= 640) {
          assert.ok(metrics.filterFont >= 16 && metrics.promptFont >= 16, `[${label}] 手机输入框字号不足 16px`);
        }

        // 2. 验证顶部思考胶囊一键切档 + 点击模型行一键即选（无需二次点击或下滑）
        await evaluate("document.querySelector('#modelPopover [data-model-tab=\"codex\"]').click()");
        await until(() => evaluate("document.querySelector('#modelPopover [data-model-tab=\"codex\"]')?.getAttribute('aria-pressed') === 'true'"), '切到 Codex 页签');

        // 点顶部 XHigh 思考档位：立即同步底栏且浮层保持打开以继续选模
        await evaluate(`(() => {
          const btn = [...document.querySelectorAll('#modelPopover .model-depth-pill')].find(b => b.textContent.trim() === 'XHigh');
          btn.click();
        })()`);
        const afterDepth = await evaluate(`({
          open: !document.querySelector('#modelPopover').hidden,
          chipDepth: document.querySelector('#modelChipDepth').textContent.trim(),
          pressed: [...document.querySelectorAll('#modelPopover .model-depth-pill')].find(b => b.getAttribute('aria-pressed') === 'true')?.textContent.trim(),
        })`);
        assert.equal(afterDepth.open, true, `[${label}] 点思考档位后浮层保持打开以便继续选模`);
        assert.equal(afterDepth.chipDepth, 'XHigh', `[${label}] 底栏应实时同步显示 XHigh`);
        assert.equal(afterDepth.pressed, 'XHigh', `[${label}] 顶部 XHigh 胶囊应呈按下态`);

        // 滑动列表找到偏下的 GPT-6.2 Astra 模型并点击一次：必须直接选中模型、继承 XHigh 并收起浮层
        await evaluate(`(() => {
          const row = [...document.querySelectorAll('#modelPopover .model-opt-row')].find(r => r.textContent.includes('GPT-6.2 Astra'));
          row.scrollIntoView({ block: 'nearest' });
          row.click();
        })()`);
        await until(() => evaluate("document.querySelector('#modelPopover').hidden"), `[${label}] 点击模型行应一次直接选中并关闭浮层`);
        const selectedChip = await evaluate(`({
          label: document.querySelector('#modelChipLabel').textContent.trim(),
          depth: document.querySelector('#modelChipDepth').textContent.trim(),
          depthHidden: document.querySelector('#modelChipDepth').hidden,
        })`);
        assert.match(selectedChip.label, /GPT-6\.2 Astra/, `[${label}] 底栏应切换为 GPT-6.2 Astra，实际：${selectedChip.label}`);
        assert.equal(selectedChip.depth, 'XHigh', `[${label}] 切换模型后应保留 XHigh 思考等级`);
        assert.equal(selectedChip.depthHidden, false, `[${label}] 底栏应展示思考等级`);

        // 3. 验证「临时展开」10 个引擎 + 展开「输入模型 ID」极端高度场景仍保底可滑
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("!document.querySelector('#modelPopover').hidden"), '重开选模浮层');
        await evaluate("document.querySelector('#modelPopover [data-all-models]')?.click()");
        await evaluate("(() => { const d = document.querySelector('#modelPopover .manual-model'); if (d) { d.open = true; d.dispatchEvent(new Event('toggle')); } })()");
        const extreme = await evaluate(`(() => {
          const pop = document.querySelector('#modelPopover');
          const list = pop.querySelector('.model-pop-list');
          const customInp = pop.querySelector('#customModelInp');
          return {
            listH: list.clientHeight,
            customFont: customInp ? parseFloat(getComputedStyle(customInp).fontSize) : 16,
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`);
        assert.ok(extreme.listH >= 120, `[${label}] 10 引擎 + 展开手动输入极端场景列表仍须保底 >= 120px，实际：${extreme.listH}px`);
        if (width <= 640) assert.ok(extreme.customFont >= 16, `[${label}] 手动模型输入框字号须 >= 16px`);
        assert.equal(extreme.overflow, 0, `[${label}] 极端展开场景零横向溢出`);

        const errs = await evaluate('window.__uncaughtErrors || []');
        assert.equal(pageErrors.length, 0, `[${label}] CDP 异常：${pageErrors.join('; ')}`);
        assert.equal(errs.length, 0, `[${label}] 页面未捕获异常：${errs.join('; ')}`);
        console.log(`PASS [${label}] 列表可视高度=${metrics.listHeight}px 极端高度=${extreme.listH}px`);
      } finally {
        if (sessionId) sessionListeners.delete(sessionId);
        await dev('Target.closeTarget', { targetId }).catch(() => {});
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }
  } finally {
    try { cdp?.close(); } catch {}
    if (browser && browser.exitCode === null) browser.kill('SIGKILL');
    for (const s of sockets) s.destroy();
    server.close();
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

run().then(() => {
  console.log('选模浮层三端真机交互与高度保底验收全部通过');
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
