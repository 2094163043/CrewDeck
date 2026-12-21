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
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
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
        { id: 'npu365', name: 'NPU365 · Key' },  // privacy-audit: ignore
        // 固定出口账号：用于验证账号固定出口接管态的透明提示与防误切。
        { id: 'fixed_l2', name: '固定 L2 · Key', fixed_exit_id: 'vmrack_l2' },
      ],
    },
  };

  // 6 条物理出口线路夹具：覆盖智能分流、新加坡直连、美国 L3/L2、静态家宽与日本优化。
  const exits = [
    { id: 'auto', name: '智能分流', short_name: '智能分流', description: '按模型自动分流：默认走甲骨文直出，仅 Claude 走家宽，OpenAI 官方 API 走 VMRACK L2', probe: { ok: true, ip: '192.0.2.1', loc: 'SG', latency_ms: 12 } },
    { id: 'oracle_sg', name: '新加坡直连', short_name: '新加坡直连', mode: 'direct', probe: { ok: true, ip: '192.0.2.1', loc: 'SG', latency_ms: 18 } },
    { id: 'vmrack_us', name: '美国 L3', short_name: '美国 L3', mode: 'socks5', probe: { ok: true, ip: '104.28.21.31', loc: 'US', latency_ms: 138 } },
    { id: 'vmrack_l2', name: '美国 L2', short_name: '美国 L2', mode: 'socks5', probe: { ok: true, ip: '104.28.21.32', loc: 'US', latency_ms: 152 } },
    { id: 'nat_ai', name: '静态家宽', short_name: '静态家宽', mode: 'socks5', probe: { ok: true, ip: '104.28.21.33', loc: 'US', latency_ms: 166 } },
    { id: 'jp_node', name: '日本优化', short_name: '日本优化', mode: 'socks5', probe: { ok: true, ip: '104.28.21.34', loc: 'JP', latency_ms: 64 } },
  ];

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
  return { engines, engineAccounts, exits, uiPrefs, tid, thread, detail };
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

    if (url.pathname === '/api/auth/status') {
      return json({ unlocked: true, has_password: false, has_passcode: false, admin_node_bypass: false, username: '' });
    }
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
        exits: stateRef.exits,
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
    // 终端会话池桩：GET 返回空列表，POST 返回可用会话，支撑 375px 终端抽屉几何验收。
    if (url.pathname === '/api/pty/sessions') {
      if (req.method === 'GET') return json({ ok: true, sessions: [] });
      if (req.method === 'POST') return json({
        ok: true,
        session: { session_id: 'pty-mobile-verify', title: '原生终端', cwd: '/workspace/demo', exit_id: 'oracle_sg', alive: true },
      });
    }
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
    // 覆盖桌面浅深色、iPad 横屏与竖屏、手机常见屏与用户截图同款屏（360×660 空白页/对话页）、
    // 320×640 极窄屏、390×420 软键盘矮屏，以及 375/390/414/430px 四个手机专项视口。
    const viewports = [
      [1440, 900, 'light', 'blank'],
      [1440, 900, 'dark', 'thread'],
      [1180, 820, 'light', 'thread'],
      [820, 1180, 'light', 'blank'],
      [390, 844, 'light', 'blank', true],
      [390, 844, 'dark', 'thread'],
      [360, 660, 'light', 'blank'],
      [360, 660, 'light', 'thread'],
      [320, 640, 'light', 'blank'],
      [390, 420, 'light', 'thread'],
      [375, 667, 'light', 'blank', true],
      [414, 896, 'light', 'thread', true],
      [430, 932, 'light', 'blank', true],
    ];

    for (const [width, height, theme, kind, mobileSuite] of viewports) {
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

        // ==================== 手机专项：顶栏精简 / 多出口抽屉 / 双入口 / 固定接管 / 终端防裁切 ====================
        if (mobileSuite) {
          const mobileLabel = `[${label}] 手机专项`;
          const expectedExitIds = ['auto', 'oracle_sg', 'vmrack_us', 'vmrack_l2', 'nat_ai', 'jp_node'];

          // 既有流程结束时可能仍停留在极端展开的选模浮层，先关闭恢复默认空/非运行态。
          if (await evaluate("!document.querySelector('#modelPopover').hidden")) {
            await evaluate("document.querySelector('#modelChipBtn')?.click()");
            await until(() => evaluate("document.querySelector('#modelPopover').hidden"), '关闭遗留选模浮层');
          }
          if (!(await evaluate("document.querySelector('#sheetOverlay').hidden"))) {
            await evaluate("document.querySelector('#sheetCloseBtn')?.click()");
            await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭遗留底部抽屉');
          }

          // a) 手机单行输入胶囊 + 顶栏精简。
          await until(() => evaluate("(() => { const b = document.querySelector('#topMoreBtn'); return !!b && b.getClientRects().length > 0; })()"), '顶栏更多按钮挂载');
          const mobileTopMetrics = await evaluate(`(() => {
            const visible = (el) => {
              if (!el) return false;
              const style = getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0;
            };
            const rightButtons = [...document.querySelectorAll('.floating-header .fh-right button')]
              .filter(visible)
              .map((btn) => btn.id || btn.getAttribute('data-dock-pin-btn') || String(btn.className || ''));
            const modelBtn = document.querySelector('#mobileTopModelBtn');
            const modelRect = modelBtn ? modelBtn.getBoundingClientRect() : null;
            const modelHit = modelBtn && modelRect
              ? document.elementFromPoint(modelRect.left + modelRect.width / 2, modelRect.top + modelRect.height / 2)
              : null;
            const island = document.querySelector('.composer-island');
            const islandRect = island ? island.getBoundingClientRect() : null;
            const prompt = document.querySelector('#promptInput');
            const plusBtn = document.querySelector('#mobileComposerPlusBtn');
            const plusRect = plusBtn ? plusBtn.getBoundingClientRect() : null;
            const plusHit = plusBtn && plusRect
              ? document.elementFromPoint(plusRect.left + plusRect.width / 2, plusRect.top + plusRect.height / 2)
              : null;
            const header = document.querySelector('.floating-header');
            return {
              rightButtons,
              modelVisible: Boolean(modelBtn && visible(modelBtn)),
              modelHit: Boolean(modelHit && (modelHit === modelBtn || modelBtn.contains(modelHit))),
              modelRectInView: Boolean(modelRect && modelRect.left >= -0.5 && modelRect.right <= window.innerWidth + 0.5),
              docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
              headerOverflow: header ? Math.max(0, header.scrollWidth - header.clientWidth) : 0,
              islandHeight: islandRect ? islandRect.height : 999,
              promptFont: prompt ? parseFloat(getComputedStyle(prompt).fontSize) : 0,
              plusVisible: Boolean(plusBtn && visible(plusBtn)),
              plusHit: Boolean(plusHit && (plusHit === plusBtn || plusBtn.contains(plusHit))),
            };
          })()`);
          assert.deepEqual([...mobileTopMetrics.rightButtons].sort(), ['newChatTopBtn', 'topMoreBtn'], `${mobileLabel} 顶栏右侧可见按钮仅保留新建对话与更多`);
          assert.equal(mobileTopMetrics.modelVisible, true, `${mobileLabel} 顶栏 #mobileTopModelBtn 必须可见`);
          assert.equal(mobileTopMetrics.modelHit, true, `${mobileLabel} 顶栏 #mobileTopModelBtn 必须可点（elementFromPoint 命中）`);
          assert.equal(mobileTopMetrics.modelRectInView, true, `${mobileLabel} 顶栏 #mobileTopModelBtn 超出视口`);
          assert.equal(mobileTopMetrics.docOverflow, 0, `${mobileLabel} 页面存在横向溢出`);
          assert.ok(mobileTopMetrics.headerOverflow <= 1, `${mobileLabel} 顶栏存在横向溢出：${mobileTopMetrics.headerOverflow}px`);
          assert.ok(mobileTopMetrics.islandHeight <= 72, `${mobileLabel} 默认空/非运行态输入胶囊高度应 <= 72px，实际 ${mobileTopMetrics.islandHeight}px`);
          assert.ok(mobileTopMetrics.promptFont >= 16, `${mobileLabel} #promptInput 字号须 >= 16px，实际 ${mobileTopMetrics.promptFont}px`);
          assert.equal(mobileTopMetrics.plusVisible, true, `${mobileLabel} #mobileComposerPlusBtn 必须可见`);
          assert.equal(mobileTopMetrics.plusHit, true, `${mobileLabel} #mobileComposerPlusBtn 必须可点（elementFromPoint 命中）`);

          // b) 模型底部抽屉多出口零裁切 + 子代理去误挂。
          await evaluate("document.querySelector('#mobileTopModelBtn').click()");
          await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return !!p && !p.hidden && p.classList.contains('is-mobile-sheet'); })()"), '手机模型底部抽屉打开');
          const mobileSheetMetrics = await evaluate(`(() => {
            const pop = document.querySelector('#modelPopover');
            const egress = pop.querySelector('.mp-egress-section');
            const body = pop.querySelector('.model-mode-body');
            const footer = pop.querySelector('footer');
            const list = pop.querySelector('.model-pop-list');
            if (!egress || !body || !list) return { missing: true };
            const er = egress.getBoundingClientRect();
            const pr = pop.getBoundingClientRect();
            const style = getComputedStyle(egress);
            const prevScroll = list.scrollTop;
            list.scrollTop = 80;
            const scrolledList = list.scrollTop;
            list.scrollTop = prevScroll;
            return {
              missing: false,
              outsideBody: !body.contains(egress) && egress.closest('.model-mode-body') === null,
              betweenBodyFooter: body.nextElementSibling === egress && (!footer || egress.nextElementSibling === footer),
              parentIsPop: egress.parentElement === pop,
              flexShrink: style.flexShrink,
              display: style.display,
              rect: { top: er.top, left: er.left, right: er.right, bottom: er.bottom, width: er.width, height: er.height },
              inViewport: er.top >= -1 && er.left >= -1 && er.right <= window.innerWidth + 1 && er.bottom <= window.innerHeight + 1,
              zeroClip: er.top >= pr.top - 1 && er.bottom <= pr.bottom + 1 && er.left >= pr.left - 1 && er.right <= pr.right + 1
                && egress.scrollHeight <= egress.clientHeight + 1,
              viewportHeight: window.innerHeight,
              listHeight: list.clientHeight,
              listScrollHeight: list.scrollHeight,
              scrolledList,
              pills: [...egress.querySelectorAll('[data-mp-egress-id]')].map((btn) => btn.dataset.mpEgressId),
            };
          })()`);
          assert.equal(mobileSheetMetrics.missing, false, `${mobileLabel} 模型抽屉缺少出口区或模型列表`);
          assert.equal(mobileSheetMetrics.outsideBody, true, `${mobileLabel} .mp-egress-section 必须挂载在 .model-mode-body 外部`);
          assert.equal(mobileSheetMetrics.betweenBodyFooter, true, `${mobileLabel} .mp-egress-section 必须位于 .model-mode-body 与 footer 之间`);
          assert.equal(mobileSheetMetrics.parentIsPop, true, `${mobileLabel} .mp-egress-section 必须直接挂载在 #modelPopover 下`);
          assert.equal(mobileSheetMetrics.flexShrink, '0', `${mobileLabel} .mp-egress-section flex-shrink 必须为 0`);
          assert.notEqual(mobileSheetMetrics.display, 'none', `${mobileLabel} .mp-egress-section 不得被隐藏`);
          assert.equal(mobileSheetMetrics.inViewport, true, `${mobileLabel} .mp-egress-section 超出视口：${JSON.stringify(mobileSheetMetrics.rect)}`);
          assert.ok(mobileSheetMetrics.rect.bottom <= mobileSheetMetrics.viewportHeight + 1, `${mobileLabel} .mp-egress-section 底部被视口裁切：${mobileSheetMetrics.rect.bottom} > ${mobileSheetMetrics.viewportHeight}`);
          assert.equal(mobileSheetMetrics.zeroClip, true, `${mobileLabel} .mp-egress-section 存在裁切`);
          assert.deepEqual(mobileSheetMetrics.pills, expectedExitIds, `${mobileLabel} 模型抽屉应展示全部 6 条出口线路`);
          assert.ok(mobileSheetMetrics.listHeight >= 120, `${mobileLabel} 模型列表可视高度不足：${mobileSheetMetrics.listHeight}px`);
          assert.ok(mobileSheetMetrics.listScrollHeight > mobileSheetMetrics.listHeight, `${mobileLabel} 模型列表应可纵向滚动`);
          assert.ok(mobileSheetMetrics.scrolledList > 0, `${mobileLabel} 模型列表无法滚动`);

          // 切到主审子做并确认停留在 subagent 子代理页签：绝不误挂主对话出口。
          await evaluate("document.querySelector('#modelPopover [data-mode=\"delegate\"]').click()");
          await until(() => evaluate("document.querySelector('#modelPopover')?.dataset.popoverTab === 'subagent'"), '切到主审子做子代理页签');
          await evaluate("document.querySelector('#modelPopover [data-popover-tab=\"subagent\"]')?.click()");
          await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return p && p.dataset.popoverTab === 'subagent'; })()"), '确认子代理页签');
          const subagentEgress = await evaluate(`(() => {
            const pop = document.querySelector('#modelPopover');
            const sections = [...pop.querySelectorAll('.mp-egress-section')];
            const visibleSection = sections.some((section) => {
              const style = getComputedStyle(section);
              const rect = section.getBoundingClientRect();
              return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
            });
            return { tab: pop.dataset.popoverTab, count: sections.length, visible: visibleSection };
          })()`);
          assert.equal(subagentEgress.tab, 'subagent', `${mobileLabel} 应处于 subagent 子代理页签`);
          assert.equal(subagentEgress.visible, false, `${mobileLabel} 子代理页签不得出现可见的 .mp-egress-section（count=${subagentEgress.count}）`);
          // 切回读写执行并关闭模型抽屉，供后续双入口与接管态用例使用。
          await evaluate("document.querySelector('#modelPopover [data-mode=\"auto\"]').click()");
          await until(() => evaluate("document.querySelector('#modelPopover')?.dataset.popoverTab === 'main'"), '切回主模型页签');
          await evaluate("document.querySelector('#mobileTopModelBtn').click()");
          await until(() => evaluate("document.querySelector('#modelPopover').hidden"), '关闭手机模型抽屉');

          // c) 手机双入口出口选择：顶栏「更多」与底栏「+」。
          await evaluate("document.querySelector('#topMoreBtn').click()");
          await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); return !!o && !o.hidden && !!document.querySelector('#sheetBody .top-more-sheet'); })()"), '顶栏更多抽屉打开');
          const topMoreExit = await evaluate(`(() => {
            const item = document.querySelector('#sheetBody [data-more-proxy="topExitBtn"]');
            return { exists: !!item, text: item ? item.textContent.trim() : '' };
          })()`);
          assert.equal(topMoreExit.exists, true, `${mobileLabel} 顶栏更多抽屉缺少 [data-more-proxy="topExitBtn"]`);
          assert.ok(topMoreExit.text.includes('新加坡直连'), `${mobileLabel} 顶栏更多出口入口应展示当前生效短名，实际：${topMoreExit.text}`);
          await evaluate("document.querySelector('#sheetBody [data-more-proxy=\"topExitBtn\"]').click()");
          await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); const b = document.querySelector('#sheetBody'); return !!o && !o.hidden && !!b && !b.querySelector('.top-more-sheet') && b.querySelectorAll('[data-set-exit]').length >= 6; })()"), '顶栏更多直达出口抽屉');
          const moreExitIds = await evaluate("[...document.querySelectorAll('#sheetBody [data-set-exit]')].map((btn) => btn.getAttribute('data-set-exit'))");
          assert.deepEqual([...moreExitIds].sort(), [...expectedExitIds].sort(), `${mobileLabel} 顶栏更多直达出口抽屉应包含 6 条线路`);
          await evaluate("document.querySelector('#sheetCloseBtn').click()");
          await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭出口抽屉');

          await evaluate("document.querySelector('#mobileComposerPlusBtn').click()");
          await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); return !!o && !o.hidden && !!document.querySelector('#sheetBody .mobile-composer-sheet'); })()"), '底栏+抽屉打开');
          const plusSheet = await evaluate(`(() => {
            const root = document.querySelector('#sheetBody .mobile-composer-sheet');
            if (!root) return { missing: true };
            const exitRow = root.querySelector('[data-mcs-action="exit"]');
            const text = root.textContent || '';
            return {
              missing: false,
              hasAttach: !!root.querySelector('[data-mcs-action="attach"]'),
              hasModel: !!root.querySelector('[data-mcs-action="model"]'),
              hasExit: !!exitRow,
              exitText: exitRow ? exitRow.textContent.trim() : '',
              hasContext: !!root.querySelector('[data-mcs-action="context"]'),
              hasQuota: !!root.querySelector('[data-mcs-action="quota"]'),
              hasStats: !!root.querySelector('[data-mcs-action="stats"]'),
              hasContextText: text.includes('上下文'),
              hasQuotaText: text.includes('配额'),
              hasStatsText: text.includes('速率'),
            };
          })()`);
          assert.equal(plusSheet.missing, false, `${mobileLabel} 底栏+抽屉缺少 .mobile-composer-sheet`);
          assert.equal(plusSheet.hasAttach, true, `${mobileLabel} 底栏+抽屉缺少附件项`);
          assert.equal(plusSheet.hasModel, true, `${mobileLabel} 底栏+抽屉缺少模型项`);
          assert.equal(plusSheet.hasExit, true, `${mobileLabel} 底栏+抽屉缺少 AI 出口项`);
          assert.ok(plusSheet.exitText.includes('AI 出口'), `${mobileLabel} 底栏+抽屉出口项缺少 AI 出口文案：${plusSheet.exitText}`);
          assert.ok(plusSheet.exitText.includes('新加坡直连'), `${mobileLabel} 底栏+抽屉出口项未展示当前生效短名：${plusSheet.exitText}`);
          assert.equal(plusSheet.hasContext, true, `${mobileLabel} 底栏+抽屉缺少上下文项`);
          assert.equal(plusSheet.hasQuota, true, `${mobileLabel} 底栏+抽屉缺少配额项`);
          assert.equal(plusSheet.hasStats, true, `${mobileLabel} 底栏+抽屉缺少速率项`);
          assert.equal(plusSheet.hasContextText && plusSheet.hasQuotaText && plusSheet.hasStatsText, true, `${mobileLabel} 底栏+抽屉指标文案不完整`);
          await evaluate("document.querySelector('#sheetBody [data-mcs-action=\"exit\"]').click()");
          await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); const b = document.querySelector('#sheetBody'); return !!o && !o.hidden && !!b && !b.querySelector('.mobile-composer-sheet') && b.querySelectorAll('[data-set-exit]').length >= 6; })()"), '底栏+直达出口抽屉');
          const plusExitIds = await evaluate("[...document.querySelectorAll('#sheetBody [data-set-exit]')].map((btn) => btn.getAttribute('data-set-exit'))");
          assert.deepEqual([...plusExitIds].sort(), [...expectedExitIds].sort(), `${mobileLabel} 底栏+直达出口抽屉应包含 6 条线路`);
          await evaluate("document.querySelector('#sheetCloseBtn').click()");
          await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭底栏出口抽屉');

          // d) 固定出口接管态透明度：390×844 必测。
          if (width === 390 && height === 844) {
            await evaluate("document.querySelector('#mobileTopModelBtn').click()");
            await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return !!p && !p.hidden && p.dataset.popoverTab === 'main'; })()"), '固定接管测试打开模型抽屉');
            // 既有流程已切到 Codex；若未选中则显式切回 Codex 页签再选择固定出口账号。
            if (!(await evaluate("document.querySelector('#modelPopover [data-model-tab=\"codex\"]')?.getAttribute('aria-pressed') === 'true'"))) {
              await evaluate("document.querySelector('#modelPopover [data-model-tab=\"codex\"]').click()");
              await until(() => evaluate("document.querySelector('#modelPopover [data-model-tab=\"codex\"]')?.getAttribute('aria-pressed') === 'true'"), '固定接管测试切到 Codex');
            }
            await evaluate("document.querySelector('#modelPopover [data-account-picker-toggle=\"model-account\"]')?.click()");
            await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return !!p.querySelector('.cli-account-choices') && !!p.querySelector('[data-model-account=\"fixed_l2\"]'); })()"), '展开固定出口账号列表');
            await evaluate("document.querySelector('#modelPopover [data-model-account=\"fixed_l2\"]').click()");
            await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); const sec = p.querySelector('.mp-egress-section'); if (!sec) return false; const active = sec.querySelector('.mp-egress-pill.is-active'); return !!active && active.dataset.mpEgressId === 'vmrack_l2' && !!sec.querySelector('.mp-egress-lock-note'); })()"), '切换到固定出口账号并呈现接管说明');
            const fixedModelState = await evaluate(`(() => {
              const pop = document.querySelector('#modelPopover');
              const section = pop.querySelector('.mp-egress-section');
              const note = section ? section.querySelector('.mp-egress-lock-note') : null;
              const noteStyle = note ? getComputedStyle(note) : null;
              const noteRect = note ? note.getBoundingClientRect() : null;
              return {
                active: section ? [...section.querySelectorAll('.mp-egress-pill.is-active')].map((btn) => btn.dataset.mpEgressId) : [],
                pressed: section ? [...section.querySelectorAll('.mp-egress-pill[aria-pressed="true"]')].map((btn) => btn.dataset.mpEgressId) : [],
                noteExists: !!note,
                noteVisible: Boolean(note && noteStyle.display !== 'none' && noteStyle.visibility !== 'hidden' && noteRect.width > 0 && noteRect.height > 0),
                noteText: note ? note.textContent.trim() : '',
              };
            })()`);
            assert.deepEqual(fixedModelState.active, ['vmrack_l2'], `${mobileLabel} 模型抽屉应高亮实际生效线路 vmrack_l2`);
            assert.deepEqual(fixedModelState.pressed, ['vmrack_l2'], `${mobileLabel} 模型抽屉 aria-pressed 应停在 vmrack_l2`);
            assert.equal(fixedModelState.noteExists, true, `${mobileLabel} 模型抽屉缺少 .mp-egress-lock-note 接管说明`);
            assert.equal(fixedModelState.noteVisible, true, `${mobileLabel} 模型抽屉接管说明不可见`);
            assert.match(fixedModelState.noteText, /接管/, `${mobileLabel} 模型抽屉接管说明缺少接管文案：${fixedModelState.noteText}`);
            assert.match(fixedModelState.noteText, /固定出口/, `${mobileLabel} 模型抽屉接管说明未标明账号固定出口：${fixedModelState.noteText}`);
            const fixedModelClick = await evaluate(`(() => {
              const pop = document.querySelector('#modelPopover');
              const btn = pop.querySelector('.mp-egress-pill[data-mp-egress-id="oracle_sg"]');
              if (!btn) return { missing: true };
              btn.click();
              const toast = document.querySelector('#uxToast');
              const section = pop.querySelector('.mp-egress-section');
              return {
                missing: false,
                toastHidden: toast ? toast.hidden : true,
                toastText: toast ? toast.textContent.trim() : '',
                active: section ? [...section.querySelectorAll('.mp-egress-pill.is-active')].map((item) => item.dataset.mpEgressId) : [],
                pressed: section ? [...section.querySelectorAll('.mp-egress-pill[aria-pressed="true"]')].map((item) => item.dataset.mpEgressId) : [],
              };
            })()`);
            assert.equal(fixedModelClick.missing, false, `${mobileLabel} 模型抽屉缺少 oracle_sg 线路按钮`);
            assert.equal(fixedModelClick.toastHidden, false, `${mobileLabel} 点击未生效线路应弹出接管 toast`);
            assert.match(fixedModelClick.toastText, /接管/, `${mobileLabel} 接管 toast 缺少接管说明：${fixedModelClick.toastText}`);
            assert.ok(!fixedModelClick.toastText.includes('已切换'), `${mobileLabel} 接管态不得弹出误导性的「已切换」：${fixedModelClick.toastText}`);
            assert.deepEqual(fixedModelClick.active, ['vmrack_l2'], `${mobileLabel} 接管态点击其他线路后高亮仍须停在 vmrack_l2`);
            assert.deepEqual(fixedModelClick.pressed, ['vmrack_l2'], `${mobileLabel} 接管态点击其他线路后 aria-pressed 仍须停在 vmrack_l2`);
            await evaluate("document.querySelector('#mobileTopModelBtn').click()");
            await until(() => evaluate("document.querySelector('#modelPopover').hidden"), '关闭固定接管模型抽屉');

            // 独立出口抽屉：同样展示接管横幅、高亮 vmrack_l2 并拦截误切换。
            await evaluate("document.querySelector('#topMoreBtn').click()");
            await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); return !!o && !o.hidden && !!document.querySelector('#sheetBody .top-more-sheet'); })()"), '固定接管顶栏更多打开');
            await evaluate("document.querySelector('#sheetBody [data-more-proxy=\"topExitBtn\"]').click()");
            await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); const b = document.querySelector('#sheetBody'); return !!o && !o.hidden && !!b && !b.querySelector('.top-more-sheet') && !!b.querySelector('.exit-lock-banner') && b.querySelectorAll('[data-set-exit]').length >= 6; })()"), '固定接管独立出口抽屉打开');
            const fixedExitSheet = await evaluate(`(() => {
              const body = document.querySelector('#sheetBody');
              const banner = body.querySelector('.exit-lock-banner');
              const style = banner ? getComputedStyle(banner) : null;
              const rect = banner ? banner.getBoundingClientRect() : null;
              return {
                bannerExists: !!banner,
                bannerVisible: Boolean(banner && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0),
                bannerText: banner ? banner.textContent.trim() : '',
                selected: [...body.querySelectorAll('[data-set-exit].is-selected')].map((btn) => btn.getAttribute('data-set-exit')),
                active: [...body.querySelectorAll('[data-set-exit].is-active')].map((btn) => btn.getAttribute('data-set-exit')),
                lockedCount: body.querySelectorAll('[data-set-exit][data-exit-locked="1"]').length,
              };
            })()`);
            assert.equal(fixedExitSheet.bannerExists, true, `${mobileLabel} 独立出口抽屉缺少 .exit-lock-banner 接管横幅`);
            assert.equal(fixedExitSheet.bannerVisible, true, `${mobileLabel} 独立出口抽屉接管横幅不可见`);
            assert.match(fixedExitSheet.bannerText, /当前实际生效/, `${mobileLabel} 接管横幅缺少当前实际生效说明：${fixedExitSheet.bannerText}`);
            assert.match(fixedExitSheet.bannerText, /接管原因/, `${mobileLabel} 接管横幅缺少接管原因说明：${fixedExitSheet.bannerText}`);
            assert.match(fixedExitSheet.bannerText, /接管/, `${mobileLabel} 接管横幅缺少接管文案：${fixedExitSheet.bannerText}`);
            assert.deepEqual(fixedExitSheet.selected, ['vmrack_l2'], `${mobileLabel} 独立出口抽屉选中态应停在 vmrack_l2`);
            assert.deepEqual(fixedExitSheet.active, ['vmrack_l2'], `${mobileLabel} 独立出口抽屉激活态应停在 vmrack_l2`);
            assert.ok(fixedExitSheet.lockedCount >= 1, `${mobileLabel} 独立出口抽屉应对未生效线路标记锁定`);
            const fixedExitClick = await evaluate(`(() => {
              const btn = document.querySelector('#sheetBody [data-set-exit="oracle_sg"]');
              if (!btn) return { missing: true };
              btn.click();
              const toast = document.querySelector('#uxToast');
              const body = document.querySelector('#sheetBody');
              return {
                missing: false,
                toastHidden: toast ? toast.hidden : true,
                toastText: toast ? toast.textContent.trim() : '',
                selected: [...body.querySelectorAll('[data-set-exit].is-selected')].map((item) => item.getAttribute('data-set-exit')),
              };
            })()`);
            assert.equal(fixedExitClick.missing, false, `${mobileLabel} 独立出口抽屉缺少 oracle_sg 线路按钮`);
            assert.equal(fixedExitClick.toastHidden, false, `${mobileLabel} 独立出口抽屉点击未生效线路应弹出接管 toast`);
            assert.match(fixedExitClick.toastText, /接管/, `${mobileLabel} 独立出口抽屉接管 toast 缺少接管说明：${fixedExitClick.toastText}`);
            assert.ok(!fixedExitClick.toastText.includes('已切换'), `${mobileLabel} 独立出口抽屉接管态不得弹出误导性的「已切换」：${fixedExitClick.toastText}`);
            assert.deepEqual(fixedExitClick.selected, ['vmrack_l2'], `${mobileLabel} 独立出口抽屉接管态点击其他线路后选中态仍须停在 vmrack_l2`);
            await evaluate("document.querySelector('#sheetCloseBtn').click()");
            await until(() => evaluate("document.querySelector('#sheetOverlay').hidden"), '关闭固定接管出口抽屉');
          }

          // e) 375px 终端出口按钮防裁切。
          if (width === 375 && height === 667) {
            await evaluate("document.querySelector('#topMoreBtn').click()");
            await until(() => evaluate("(() => { const o = document.querySelector('#sheetOverlay'); return !!o && !o.hidden && !!document.querySelector('#sheetBody .top-more-sheet'); })()"), '终端测试顶栏更多打开');
            await evaluate("document.querySelector('#sheetBody [data-more-proxy=\"topPtyBtn\"]').click()");
            await until(() => evaluate("(() => { const o = document.querySelector('#ptyOverlay'); if (!o || o.hidden) return false; const b = document.querySelector('#ptyExitBtn'); const r = b ? b.getBoundingClientRect() : null; return !!r && r.width > 0 && r.height > 0; })()"), '终端抽屉打开');
            const ptyMetrics = await evaluate(`(() => {
              const overlay = document.querySelector('#ptyOverlay');
              const btn = document.querySelector('#ptyExitBtn');
              const rect = btn.getBoundingClientRect();
              return {
                overlayVisible: !overlay.hidden && getComputedStyle(overlay).display !== 'none',
                left: rect.left,
                right: rect.right,
                width: rect.width,
                viewportWidth: window.innerWidth,
              };
            })()`);
            assert.equal(ptyMetrics.overlayVisible, true, `${mobileLabel} #ptyOverlay 未显示`);
            assert.ok(ptyMetrics.left >= 0, `${mobileLabel} #ptyExitBtn 左侧被裁切：left=${ptyMetrics.left}`);
            assert.ok(ptyMetrics.right <= ptyMetrics.viewportWidth + 1, `${mobileLabel} #ptyExitBtn 右侧被裁切：right=${ptyMetrics.right} > ${ptyMetrics.viewportWidth + 1}`);
            assert.ok(ptyMetrics.width >= 48, `${mobileLabel} #ptyExitBtn 宽度不足 48px：width=${ptyMetrics.width}`);
          }

          console.log(`PASS ${mobileLabel} 顶栏/胶囊/多出口/双入口/接管/终端断言通过`);
        }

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

    // ==================== 空白首屏几何居中与打开浮层零跳动：四端六视口 ====================
    const geometryViewports = [
      [1646, 835, 'light'],
      [1440, 900, 'light'],
      [1920, 1080, 'light'],
      [1440, 731, 'light'],
      [1024, 768, 'light'],
      [768, 1024, 'light'],
      [390, 844, 'light'],
    ];
    for (const [width, height, theme] of geometryViewports) {
      scenario = 'blank';
      stateRef = createFixture();
      const label = `${width}×${height} 空白首屏居中`;
      const touch = width <= 860;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      let sessionId = null;
      try {
        ({ sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true }));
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
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '居中预置页');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)})`);
        await session('Page.navigate', { url: origin + '/' });
        await until(() => evaluate("(document.querySelector('#workspaceName')?.textContent || '').includes('默认远程 Agent') && document.querySelector('#mainStage')?.classList.contains('is-empty')"), label + ' 空白首屏就绪');
        await new Promise((resolve) => setTimeout(resolve, 220));

        const collectGeometry = () => evaluate(`(() => {
          const main = document.querySelector('#mainStage').getBoundingClientRect();
          const hero = document.querySelector('.hero-title').getBoundingClientRect();
          const island = document.querySelector('.composer-island').getBoundingClientRect();
          const pop = document.querySelector('#modelPopover').getBoundingClientRect();
          const cy = (hero.top + island.bottom) / 2;
          const cx = (Math.min(hero.left, island.left) + Math.max(hero.right, island.right)) / 2;
          return {
            dx: cx - (main.left + main.width / 2),
            dy: cy - (main.top + main.height / 2),
            island: { left: island.left, top: island.top, right: island.right, bottom: island.bottom },
            pop: { top: pop.top, bottom: pop.bottom, left: pop.left, right: pop.right },
          };
        })()`);

        const before = await collectGeometry();
        assert.ok(Math.abs(before.dx) <= 4, `[${label}] 水平中心偏差应 <=4px，实际 ${before.dx.toFixed(2)}px`);
        assert.ok(Math.abs(before.dy) <= 12, `[${label}] 垂直中心偏差应 <=12px，实际 ${before.dy.toFixed(2)}px`);

        const sheetLayout = width <= 640 || (width <= 860 && height > width);
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("!document.querySelector('#modelPopover').hidden"), label + ' 选模浮层打开');
        await new Promise((resolve) => setTimeout(resolve, 300));
        const opened = await collectGeometry();
        if (sheetLayout) {
          assert.ok(Math.abs(opened.island.top - before.island.top) <= 1 && Math.abs(opened.island.left - before.island.left) <= 1,
            `[${label}] 底部抽屉态打开浮层后 .composer-island 发生跳动：before=${JSON.stringify(before.island)}, after=${JSON.stringify(opened.island)}`);
          assert.ok(Math.abs(opened.island.bottom - before.island.bottom) <= 1,
            `[${label}] 底部抽屉态打开浮层后 .composer-island 底边发生跳动：before=${before.island.bottom}, after=${opened.island.bottom}`);
        } else {
          assert.ok(Math.abs(opened.island.left - before.island.left) <= 1,
            `[${label}] 桌面/横屏打开浮层后 .composer-island 水平方向发生跳动：before=${before.island.left}, after=${opened.island.left}`);
          assert.ok(opened.island.top >= before.island.top - 1 && opened.island.bottom >= before.island.bottom - 1,
            `[${label}] 桌面/横屏打开浮层后 .composer-island 只允许平滑下移让位：before=${JSON.stringify(before.island)}, after=${JSON.stringify(opened.island)}`);
          assert.ok(opened.pop.bottom <= opened.island.top - 4 && opened.pop.bottom >= opened.island.top - 20,
            `[${label}] 浮层应完整悬于下移后输入岛正上方 8px：popBottom=${opened.pop.bottom}, islandTop=${opened.island.top}`);
        }

        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("document.querySelector('#modelPopover').hidden"), label + ' 选模浮层关闭');
        if (!sheetLayout) {
          await until(() => evaluate(`Math.abs(document.querySelector('.composer-island').getBoundingClientRect().top - ${before.island.top}) <= 2`), label + ' 关闭后输入岛平滑回中', 2500);
        }
        const errs = await evaluate('window.__uncaughtErrors || []');
        assert.deepEqual(errs, [], `[${label}] 页面未捕获异常：${errs.join('; ')}`);
        console.log(`PASS [${label}] 水平偏差=${before.dx.toFixed(2)}px 垂直偏差=${before.dy.toFixed(2)}px 打开零遮挡`);
      } finally {
        if (sessionId) sessionListeners.delete(sessionId);
        await dev('Target.closeTarget', { targetId }).catch(() => {});
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }

    // ==================== 桌面/宽屏高分屏缩放矮视口：空白首屏选模浮层必须与在用会话一致朝上展开 ====================
    // 覆盖 1440x900、1646x835（2880x1462@175%）、1440x731 矮宽屏与 1024x768 平板横屏，验证单栏紧凑卡片贴触发胶囊上方展开。
    const topFixViewports = [
      [1440, 900, 'light'],
      [1646, 835, 'light'],
      [1440, 731, 'light'],
      [1024, 768, 'light'],
    ];
    for (const [width, height, theme] of topFixViewports) {
      scenario = 'blank';
      stateRef = createFixture();
      // 主审子做 + Codex 末位模型，确保选中模型行位于列表底部且需要列表自身滚动定位。
      stateRef.uiPrefs.last_engine = 'codex';
      stateRef.uiPrefs.last_model = 'gpt-codex-9';
      stateRef.uiPrefs.last_effort = 'high';
      stateRef.uiPrefs.last_permission_mode = 'delegate';
      stateRef.uiPrefs.default_subagent = 'codex';
      stateRef.uiPrefs.default_subagent_model = 'gpt-6.2-astra';
      stateRef.uiPrefs.default_subagent_effort = 'high';
      stateRef.uiPrefs.engine_models.codex = { model: 'gpt-codex-9', effort: 'high' };
      const label = `${width}×${height} ${theme} blank-delegate`;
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
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await session('Emulation.setTouchEmulationEnabled', { enabled: false });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });

        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '预置页');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)})`);
        await session('Page.navigate', { url: origin + '/' });
        await until(() => evaluate("(document.querySelector('#workspaceName')?.textContent || '').includes('默认远程 Agent') && document.documentElement.dataset.theme === " + JSON.stringify(theme)), '工作台就绪');
        await until(() => evaluate("document.querySelector('#mainStage').classList.contains('is-empty')"), '空白首屏就绪');

        // 等待空首屏让位过渡（200ms 平移 + 150ms 渐隐）稳定到目标状态，避免采集到动画中间帧。
        const waitStageState = async (initialTop, open, labelText) => {
          await until(() => evaluate(`(() => {
            const st = document.querySelector('#mainStage');
            const shift = parseFloat(st.style.getPropertyValue('--empty-popover-shift')) || 0;
            const top = document.querySelector('.composer-island').getBoundingClientRect().top;
            const opacity = getComputedStyle(document.querySelector('#emptyHero')).opacity;
            if (${open}) return st.classList.contains('is-empty-popover-open') && Math.abs(top - (${initialTop} + shift)) <= 2 && opacity === '0';
            return !st.classList.contains('is-empty-popover-open') && Math.abs(top - ${initialTop}) <= 2 && opacity === '1';
          })()`), labelText, 2500);
          await new Promise((resolve) => setTimeout(resolve, 30));
        };
        const initialIslandTop = await evaluate("document.querySelector('.composer-island').getBoundingClientRect().top");

        const collectMetrics = (withList) => evaluate(`(() => {
          const pop = document.querySelector('#modelPopover');
          const island = document.querySelector('.composer-island');
          const hero = document.querySelector('#emptyHero');
          const list = pop.querySelector('.model-pop-list');
          const row = pop.querySelector('.model-pop-list [aria-current="true"]');
          const pr = pop.getBoundingClientRect(), ir = island.getBoundingClientRect(), hr = hero.getBoundingClientRect();
          const lr = list ? list.getBoundingClientRect() : null, rr = row ? row.getBoundingClientRect() : null;
          const footer = pop.querySelector('footer');
          const fr = footer ? footer.getBoundingClientRect() : null;
          const footerBtn = footer ? footer.querySelector('button') : null;
          const fbr = footerBtn ? footerBtn.getBoundingClientRect() : null;
          const footerHitEl = fbr ? document.elementFromPoint(fbr.left + fbr.width / 2, fbr.top + fbr.height / 2) : null;
          const combo = document.querySelector('#modelModeCombo');
          const cr = combo ? combo.getBoundingClientRect() : null;
          const chipHit = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return Boolean(hit && !pop.contains(hit) && (hit === el || el.contains(hit) || hit.contains(el)));
          };
          const hitSel = (sel) => {
            const el = pop.querySelector(sel);
            if (!el) return { ok: false, missing: true };
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            const inPop = r.width > 0 && r.height > 0 && r.top >= pr.top - 1 && r.bottom <= pr.bottom + 1 && r.left >= pr.left - 1 && r.right <= pr.right + 1;
            return { ok: inPop && Boolean(hit && (hit === el || el.contains(hit) || el.parentElement?.contains(hit))), inPop };
          };
          const recent = pop.querySelector('.model-recent');
          const roleSmall = pop.querySelector('.model-role-tabs small');
          const filterInp = pop.querySelector('#modelFilterInp');
          const stage = document.querySelector('#mainStage');
          return {
            empty: stage.classList.contains('is-empty'),
            stageOpen: stage.classList.contains('is-empty-popover-open'),
            shiftVar: stage.style.getPropertyValue('--empty-popover-shift'),
            heroOpacity: getComputedStyle(hero).opacity,
            dir: pop.getAttribute('data-placement-dir'),
            responsive: pop.hasAttribute('data-responsive-placement'),
            tightSpace: pop.hasAttribute('data-tight-space'),
            mobileSheet: pop.classList.contains('is-mobile-sheet'),
            popTop: pr.top, popBottom: pr.bottom, popLeft: pr.left, popRight: pr.right,
            popWidth: pr.right - pr.left,
            comboTop: cr ? cr.top : 0,
            islandTop: ir.top,
            islandBottom: ir.bottom, heroBottom: hr.bottom,
            recentVisible: recent ? getComputedStyle(recent).display !== 'none' : true,
            roleSmallVisible: roleSmall ? getComputedStyle(roleSmall).display !== 'none' : true,
            filterHeight: filterInp ? filterInp.getBoundingClientRect().height : null,
            modelChipHit: chipHit('#modelChipBtn'),
            modeChipHit: chipHit('#modeChipBtn'),
            scrollTop: pop.scrollTop,
            bodyHeight: pop.querySelector('.model-mode-body')?.clientHeight || 0,
            compactScroll: pop.classList.contains('is-compact-scroll'),
            viewportW: window.innerWidth, viewportH: window.innerHeight,
            listHeight: list ? list.clientHeight : 0,
            rowVisible: Boolean(lr && rr && rr.top >= lr.top - 1 && rr.bottom <= lr.bottom + 1),
            footerInPop: Boolean(fr && fr.top >= pr.top - 1 && fr.bottom <= pr.bottom + 1),
            footerHit: Boolean(fbr && fbr.width > 0 && fbr.height > 0 && footerHitEl && (footerHitEl === footerBtn || footerBtn.contains(footerHitEl))),
            modeHit: hitSel('.mode-segments button[aria-pressed="true"]'),
            roleHit: hitSel('.model-role-tabs > button[aria-selected="true"]'),
            tabsHit: hitSel('.model-tabs button[aria-pressed="true"]'),
            accountHit: hitSel('.cli-account-bar'),
            depthHit: hitSel('.model-depth-bar button[aria-pressed="true"]'),
          };
        })()`);

        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return !p.hidden && p.dataset.popoverTab === 'main'; })()"), '主审子做选模浮层朝上展开');
        await waitStageState(initialIslandTop, true, label + ' 输入岛下移让位到位');
        const mainMetrics = await collectMetrics(true);
        assert.equal(mainMetrics.empty, true, `[${label}] 应处于空白首屏`);
        assert.equal(mainMetrics.stageOpen, true, `[${label}] 打开浮层后 #mainStage 必须添加 is-empty-popover-open`);
        assert.equal(mainMetrics.heroOpacity, '0', `[${label}] 打开浮层后 #emptyHero 必须柔和渐隐为 opacity:0，绝不露出半截标题`);
        assert.equal(mainMetrics.tightSpace, false, `[${label}] 不得再出现 data-tight-space 压扁标记`);
        assert.equal(mainMetrics.dir, null, `[${label}] 空白首屏朝上展开不得标记 data-placement-dir`);
        assert.equal(mainMetrics.responsive, false, `[${label}] 统一单栏卡片不应标记 data-responsive-placement`);
        assert.equal(mainMetrics.mobileSheet, false, `[${label}] 桌面/横屏不得落入底部抽屉态`);
        assert.ok(mainMetrics.popWidth <= 440, `[${label}] 浮层应保持紧凑单栏宽度：width=${mainMetrics.popWidth}`);
        assert.equal(mainMetrics.recentVisible, true, `[${label}] 最近常用 .model-recent 不得被隐藏`);
        assert.equal(mainMetrics.roleSmallVisible, true, `[${label}] .model-role-tabs small 摘要不得被隐藏`);
        assert.ok(mainMetrics.filterHeight === null || mainMetrics.filterHeight >= 32, `[${label}] 搜索框必须保持原尺寸高度 >= 32px：height=${mainMetrics.filterHeight}`);
        assert.ok(mainMetrics.popBottom <= mainMetrics.islandTop - 4, `[${label}] 浮层底边必须位于下移后输入岛上方且不得重叠：popBottom=${mainMetrics.popBottom}, islandTop=${mainMetrics.islandTop}`);
        assert.ok(mainMetrics.popBottom >= mainMetrics.islandTop - 20, `[${label}] 浮层应紧贴下移后输入岛正上方 8px：popBottom=${mainMetrics.popBottom}, islandTop=${mainMetrics.islandTop}`);
        assert.ok(mainMetrics.islandTop >= initialIslandTop - 1, `[${label}] 输入岛只允许向下让位：initial=${initialIslandTop}, current=${mainMetrics.islandTop}`);
        assert.ok(mainMetrics.popTop >= -1, `[${label}] 浮层顶部超出视口：${mainMetrics.popTop}`);
        assert.equal(mainMetrics.modelChipHit, true, `[${label}] #modelChipBtn 不得被浮层遮挡`);
        assert.equal(mainMetrics.modeChipHit, true, `[${label}] #modeChipBtn 不得被浮层遮挡`);
        assert.equal(mainMetrics.scrollTop, 0, `[${label}] 打开浮层后外层 scrollTop 必须为 0，实际 ${mainMetrics.scrollTop}`);
        for (const [key, text] of [['modeHit', '执行模式分段'], ['roleHit', '主审/子代理角色页签'], ['tabsHit', '引擎标签栏'], ['accountHit', '账号状态条'], ['depthHit', '思考深度胶囊']]) {
          assert.equal(mainMetrics[key].ok, true, `[${label}] 顶部${text}必须完整可见且可命中：${JSON.stringify(mainMetrics[key])}`);
        }
        assert.ok(mainMetrics.listHeight >= 140, `[${label}] 模型列表可视高度不足：${mainMetrics.listHeight}px`);
        assert.equal(mainMetrics.rowVisible, true, `[${label}] 偏下选中模型行必须位于列表可视区内`);
        assert.equal(mainMetrics.compactScroll, false, `[${label}] 默认打开态不应触发 is-compact-scroll 外层滚动`);
        assert.equal(mainMetrics.footerInPop, true, `[${label}] 底栏必须完整位于浮层可视框内：${JSON.stringify({ popTop: mainMetrics.popTop, popBottom: mainMetrics.popBottom })}`);
        assert.equal(mainMetrics.footerHit, true, `[${label}] 底栏按钮必须可直接点中且无遮挡`);

        // 切换引擎后外层滚位仍为 0，顶部固定区持续可见且浮层保持下移后输入岛正上方朝上展开。
        await evaluate("document.querySelector('#modelPopover [data-model-tab=\"agy\"]').click()");
        await until(() => evaluate("document.querySelector('#modelPopover [data-model-tab=\"agy\"]')?.getAttribute('aria-pressed') === 'true'"), '切到 AGY 引擎');
        await waitStageState(initialIslandTop, true, label + ' 切引擎后输入岛让位稳定');
        const switchedMetrics = await collectMetrics(true);
        assert.equal(switchedMetrics.stageOpen, true, `[${label}] 切引擎后仍保持 is-empty-popover-open`);
        assert.equal(switchedMetrics.dir, null, `[${label}] 切引擎后仍应朝上展开`);
        assert.ok(switchedMetrics.popBottom <= switchedMetrics.islandTop - 4, `[${label}] 切引擎后浮层底边应位于下移后输入岛上方：popBottom=${switchedMetrics.popBottom}, islandTop=${switchedMetrics.islandTop}`);
        assert.ok(switchedMetrics.popBottom >= switchedMetrics.islandTop - 20, `[${label}] 切引擎后浮层应紧贴下移后输入岛正上方 8px`);
        assert.ok(switchedMetrics.popWidth <= 440, `[${label}] 切引擎后浮层仍应保持紧凑单栏宽度`);
        assert.equal(switchedMetrics.modelChipHit, true, `[${label}] 切引擎后 #modelChipBtn 不得被浮层遮挡`);
        assert.equal(switchedMetrics.modeChipHit, true, `[${label}] 切引擎后 #modeChipBtn 不得被浮层遮挡`);
        assert.equal(switchedMetrics.scrollTop, 0, `[${label}] 切换引擎后外层 scrollTop 必须为 0，实际 ${switchedMetrics.scrollTop}`);
        for (const [key, text] of [['modeHit', '执行模式分段'], ['roleHit', '角色页签'], ['tabsHit', '引擎标签栏'], ['accountHit', '账号状态条'], ['depthHit', '思考深度胶囊']]) {
          assert.equal(switchedMetrics[key].ok, true, `[${label}] 切引擎后顶部${text}必须可见可命中`);
        }
        assert.ok(switchedMetrics.listHeight >= 140, `[${label}] 切引擎后模型列表可视高度不足：${switchedMetrics.listHeight}px`);

        // 关闭后完整清理定位属性、让位状态与 CSS 变量，输入岛平滑回中且欢迎标题恢复显示。
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("document.querySelector('#modelPopover').hidden"), '关闭选模浮层');
        const cleaned = await evaluate(`(() => {
          const p = document.querySelector('#modelPopover');
          const st = document.querySelector('#mainStage');
          return {
            responsive: p.hasAttribute('data-responsive-placement'),
            dir: p.hasAttribute('data-placement-dir'),
            tightSpace: p.hasAttribute('data-tight-space'),
            top: p.style.getPropertyValue('--model-top'),
            bottom: p.style.getPropertyValue('--model-bottom'),
            room: p.style.getPropertyValue('--model-room'),
            stageOpen: st.classList.contains('is-empty-popover-open'),
            shiftVar: st.style.getPropertyValue('--empty-popover-shift'),
          };
        })()`);
        assert.deepEqual(cleaned, { responsive: false, dir: false, tightSpace: false, top: '', bottom: '', room: '', stageOpen: false, shiftVar: '' }, `[${label}] closeModelMenu 未完整清理定位属性与让位状态：${JSON.stringify(cleaned)}`);
        await waitStageState(initialIslandTop, false, label + ' 关闭后输入岛回中');
        const restored = await evaluate(`({
          islandTop: document.querySelector('.composer-island').getBoundingClientRect().top,
          heroOpacity: getComputedStyle(document.querySelector('#emptyHero')).opacity,
        })`);
        assert.ok(Math.abs(restored.islandTop - initialIslandTop) <= 2, `[${label}] 关闭后输入岛未恢复初始居中位置：initial=${initialIslandTop}, restored=${restored.islandTop}`);
        assert.equal(restored.heroOpacity, '1', `[${label}] 关闭后欢迎标题应恢复 opacity:1，实际 ${restored.heroOpacity}`);

        // 模式入口打开子代理页签同样下移让位并紧贴输入岛朝上展开、顶部固定区可见且外层不滚动。
        await evaluate("document.querySelector('#modeChipBtn').click()");
        await until(() => evaluate("(() => { const p = document.querySelector('#modelPopover'); return !p.hidden && p.dataset.popoverTab === 'subagent'; })()"), '模式入口打开子代理页签');
        await waitStageState(initialIslandTop, true, label + ' 模式入口打开让位到位');
        const modeMetrics = await collectMetrics(false);
        assert.equal(modeMetrics.stageOpen, true, `[${label}] 模式入口打开后必须添加 is-empty-popover-open`);
        assert.equal(modeMetrics.heroOpacity, '0', `[${label}] 模式入口打开后 #emptyHero 必须渐隐为 opacity:0`);
        assert.equal(modeMetrics.tightSpace, false, `[${label}] 模式入口打开不得出现 data-tight-space 压扁标记`);
        assert.equal(modeMetrics.dir, null, `[${label}] 模式入口打开应朝上展开`);
        assert.equal(modeMetrics.mobileSheet, false, `[${label}] 模式入口打开不得落入底部抽屉态`);
        assert.ok(modeMetrics.popBottom <= modeMetrics.islandTop - 4, `[${label}] 模式入口浮层底边应位于下移后输入岛上方：popBottom=${modeMetrics.popBottom}, islandTop=${modeMetrics.islandTop}`);
        assert.ok(modeMetrics.popBottom >= modeMetrics.islandTop - 20, `[${label}] 模式入口浮层应紧贴下移后输入岛正上方 8px`);
        assert.ok(modeMetrics.popWidth <= 440, `[${label}] 模式入口浮层应保持紧凑单栏宽度`);
        assert.equal(modeMetrics.modelChipHit, true, `[${label}] 模式入口打开时 #modelChipBtn 不得被浮层遮挡`);
        assert.equal(modeMetrics.modeChipHit, true, `[${label}] 模式入口打开时 #modeChipBtn 不得被浮层遮挡`);
        assert.equal(modeMetrics.scrollTop, 0, `[${label}] 模式入口打开外层 scrollTop 必须为 0，实际 ${modeMetrics.scrollTop}`);
        assert.ok(modeMetrics.bodyHeight >= 140, `[${label}] 子代理页签正文可视高度不足：${modeMetrics.bodyHeight}px`);
        assert.equal(modeMetrics.footerInPop, true, `[${label}] 子代理页签底栏必须完整位于浮层内`);
        assert.equal(modeMetrics.footerHit, true, `[${label}] 子代理页签底栏按钮必须可直接点中`);
        for (const [key, text] of [['modeHit', '执行模式分段'], ['roleHit', '角色页签'], ['tabsHit', '引擎标签栏'], ['accountHit', '账号状态条']]) {
          assert.equal(modeMetrics[key].ok, true, `[${label}] 模式入口顶部${text}必须可见可命中`);
        }
        // 从子代理页签切回主审对话页签：顶部思考深度胶囊同样可见且外层保持 0 滚动。
        await evaluate("document.querySelector('#modelPopover [data-popover-tab=\"main\"]').click()");
        await until(() => evaluate("document.querySelector('#modelPopover')?.dataset.popoverTab === 'main'"), '切回主审对话页签');
        await waitStageState(initialIslandTop, true, label + ' 切回主审页签后让位稳定');
        const modeMainMetrics = await collectMetrics(true);
        assert.equal(modeMainMetrics.stageOpen, true, `[${label}] 模式入口切回主审后仍保持 is-empty-popover-open`);
        assert.equal(modeMainMetrics.dir, null, `[${label}] 模式入口切回主审仍应朝上展开`);
        assert.ok(modeMainMetrics.popBottom <= modeMainMetrics.islandTop - 4, `[${label}] 模式入口切回主审浮层底边应位于下移后输入岛上方：popBottom=${modeMainMetrics.popBottom}, islandTop=${modeMainMetrics.islandTop}`);
        assert.ok(modeMainMetrics.popBottom >= modeMainMetrics.islandTop - 20, `[${label}] 模式入口切回主审浮层应紧贴下移后输入岛正上方 8px`);
        assert.ok(modeMainMetrics.popWidth <= 440, `[${label}] 模式入口切回主审浮层仍应保持紧凑单栏宽度`);
        assert.equal(modeMainMetrics.modelChipHit, true, `[${label}] 模式入口切回主审后 #modelChipBtn 不得被浮层遮挡`);
        assert.equal(modeMainMetrics.modeChipHit, true, `[${label}] 模式入口切回主审后 #modeChipBtn 不得被浮层遮挡`);
        assert.equal(modeMainMetrics.scrollTop, 0, `[${label}] 模式入口切回主审外层 scrollTop 必须为 0`);
        assert.equal(modeMainMetrics.compactScroll, false, `[${label}] 模式入口切回主审不应触发 is-compact-scroll 外层滚动`);
        assert.ok(modeMainMetrics.listHeight >= 140, `[${label}] 模式入口切回主审模型列表可视高度不足：${modeMainMetrics.listHeight}px`);
        for (const [key, text] of [['modeHit', '执行模式分段'], ['roleHit', '角色页签'], ['tabsHit', '引擎标签栏'], ['accountHit', '账号状态条'], ['depthHit', '思考深度胶囊']]) {
          assert.equal(modeMainMetrics[key].ok, true, `[${label}] 模式入口主审页签顶部${text}必须可见可命中`);
        }
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("document.querySelector('#modelPopover').hidden"), '关闭主审页签');
        await waitStageState(initialIslandTop, false, label + ' 模式入口关闭后回中');

        const errs = await evaluate('window.__uncaughtErrors || []');
        assert.equal(pageErrors.length, 0, `[${label}] CDP 异常：${pageErrors.join('; ')}`);
        assert.equal(errs.length, 0, `[${label}] 页面未捕获异常：${errs.join('; ')}`);
        console.log(`PASS [${label}] 空白首屏浮层悬于下移后输入岛正上方 scrollTop=${mainMetrics.scrollTop} 列表高度=${mainMetrics.listHeight}px 让位=${mainMetrics.shiftVar}`);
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
