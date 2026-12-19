'use strict';
// 全站状态切换按钮防折行/防裁切与版本更新条弹窗避让四端验收：
// 1. 校验源码契约（纯图标按钮守卫、禁用内联 overflow:hidden 掩盖、错误态放宽与弹窗避让 CSS）；
// 2. 启动本地最小 HTTP 夹具与真实无头 Chromium，覆盖桌面 1440x900、iPad 横屏 1024x768、
//    iPad 竖屏 768x1024、手机 390x844 四端，真实点击 WorkBuddy 组头刷新图标按钮、
//    校验「刷新中」与「刷新完成」两态零文字写入/零裁切/零重叠，校验顶部刷新全部四态、
//    底部 #tailaiSwUpdateBar 窄屏长文案零折行及弹窗避让，并输出四端实拍截图。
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
const shotDir = process.env.QA_SHOT_DIR || '/tmp/button-state-qa-20261219';
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

// ===== 第一部分：静态源码与 CSS 契约检查 =====
function runStaticContracts() {
  const usageSrc = fs.readFileSync(path.join(staticRoot, 'src/30_usage_analytics.js'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(staticRoot, 'src/40_settings_history.js'), 'utf8');
  const boardSrc = fs.readFileSync(path.join(staticRoot, 'src/86_multi_chat_board.js'), 'utf8');
  const eventsSrc = fs.readFileSync(path.join(staticRoot, 'src/90_events_init.js'), 'utf8');
  const feedbackSrc = fs.readFileSync(path.join(staticRoot, 'src/00_state_markdown.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(staticRoot, 'app.css'), 'utf8');

  assert.match(usageSrc, /function isIconOnlyRefreshButton\s*\(/, '缺少纯图标刷新按钮判定函数');
  assert.doesNotMatch(
    usageSrc,
    /class="usage-icon-btn[^"]*"[^>]*data-quota-label=/,
    '纯图标组头按钮禁止挂 data-quota-label，避免被写入文字'
  );
  assert.doesNotMatch(
    usageSrc,
    /class="usage-icon-btn[^"]*"[^>]*overflow\s*:\s*hidden/,
    '纯图标组头按钮禁止使用内联 overflow:hidden 掩盖裁切'
  );
  assert.match(usageSrc, /class="usage-icon-btn[^"]*"[^>]*data-icon-only="1"/, '纯图标组头按钮须显式声明 data-icon-only="1"');
  assert.match(settingsSrc, /iconOnly\s*===\s*['"]1['"]/, 'syncAccountQuotaButtons 须具备纯图标按钮保护');
  assert.match(eventsSrc, /function isFixedIconOnlyButton\s*\(/, 'setOperationBusy/Result 须具备纯图标按钮保护');
  assert.match(eventsSrc, /tailai-sw-update-bar/, '#tailaiSwUpdateBar 须绑定 tailai-sw-update-bar 样式类');
  // 四类纯图标刷新均委托共享 IconButtonFeedback：以 SVG 绿勾完成态替代成功 Toast，
  // 并在默认 1200ms 后原位复原；静态契约同时锁定共享实现与各调用方委托，避免业务语义放宽。
  assert.match(feedbackSrc, /const DONE_MS = 1200;/, '共享图标反馈完成态须保持默认 1200ms');
  assert.match(feedbackSrc, /classList\?\.add\?\.\('is-refresh-done'\)/, '共享图标反馈须添加绿勾完成态类');
  assert.match(feedbackSrc, /classList\?\.toggle\?\.\('is-refresh-restoring'/, '共享图标反馈须具备平滑恢复态类');
  assert.match(feedbackSrc, /usage-refresh-done-ico/, '共享图标反馈须绘制 SVG 绿勾完成态');
  assert.match(feedbackSrc, /<path d="M3\.5 8\.5 6\.5 11\.5 12\.5 5"\/>/, '共享图标反馈绿勾路径不得缺失');
  assert.match(feedbackSrc, /setTimeout\(\(\) => finishKey\(key, active\), duration\)/, '共享按 key 完成态须在 1200ms 窗口后原位恢复');
  assert.match(usageSrc, /QUOTA_REFRESH_DONE_MS\s*=\s*1200/, '用量组头刷新完成态须保持 1200ms');
  assert.match(usageSrc, /quotaRefreshDoneIconSvg\(/, '用量组头刷新须复用共享 SVG 绿勾');
  assert.match(usageSrc, /markQuotaCardRefreshDone\(eng,\s*1200\)/, '用量组头刷新成功须进入绿勾完成态');
  assert.match(settingsSrc, /IconButtonFeedback\.setDone\(refreshBtn\)/, '概览抽屉刷新须委托共享绿勾完成态');
  assert.match(boardSrc, /feedback\.setDone\(refreshBtn,\s*\{\s*key:\s*feedbackKey,\s*duration:\s*1200\s*\}\)/, '多对话看板刷新须委托共享绿勾完成态并保持 1200ms');
  assert.match(eventsSrc, /isFixedIconOnlyButton\s*\(/, '事件刷新须识别纯图标按钮');
  assert.match(eventsSrc, /setOperationResult\(button,\s*text,\s*ok,\s*restoreMs\s*=\s*1200\)/, '事件刷新完成态须默认 1200ms 复原');
  assert.match(eventsSrc, /if \(!isFixedIconOnlyButton\(button\)\) \{\s*lockButtonWidthForStateSwitch\(button\);\s*button\.innerHTML = escapeHtml\(text\);/, '事件刷新禁止向纯图标按钮写入文字');
  assert.match(cssSrc, /#drawerRefresh\.is-refresh-restoring svg\s*\{[^}]*refresh-icon-restore/, '概览抽屉恢复态须命中后代选择器与恢复动效');
  assert.match(cssSrc, /#drawerRefresh svg\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;/, '概览抽屉后代 SVG 须固定 14px');
  assert.match(cssSrc, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*#drawerRefresh\.is-refresh-restoring svg[^}]*animation:\s*none !important/s, '减少动态效果时须禁用抽屉旋转、绿勾与恢复动效');
  assert.doesNotMatch(cssSrc, /#drawerRefresh(?:\.[\w-]+)*\s*>\s*svg/, '抽屉 SVG 规则禁止使用直接子元素选择器，避免漏命中 span 内图标');
  const usageSuccessBlock = usageSrc.slice(usageSrc.indexOf('async function refreshEngineQuotaCard'), usageSrc.indexOf('function engineQuotaQueryKey'));
  assert.doesNotMatch(usageSuccessBlock, /showToast\([^)]*(成功|已刷新|已更新)/, '纯图标刷新成功禁止弹成功 Toast');
  assert.match(cssSrc, /\.ghost-icon-btn:is\(\#sideRefreshBtn,\s*\#topRefreshBtn\):is\(\.is-feedback-ok,\s*\.is-feedback-error\)/, '刷新完成/错误胶囊态须保持单行防裁切');
  assert.match(cssSrc, /\.ghost-icon-btn:is\(\.is-feedback-ok,\s*\.is-feedback-error\)/, '图标按钮错误态须放宽宽度防折行');
  assert.match(cssSrc, /\.usage-refresh-btn\.is-phase-error/, '顶部刷新全部错误态须放宽宽度防裁切');
  assert.match(cssSrc, /body:has\(#sheetOverlay:not\(\[hidden\]\)/, '弹窗打开时底部版本更新条须自动避让');
  assert.doesNotMatch(cssSrc, /\bal-items\s*:/, '不应存在 al-items 拼写错误');
  console.log('static contracts: passed');
}

// ===== 第二部分：真实四端无头 Chromium 交互与几何门禁 =====
const nowIso = offsetMin => new Date(Date.now() + offsetMin * 60000).toISOString();
const todayStr = () => {
  const d = new Date(Date.now() + 8 * 3600000);
  return d.toISOString().slice(0, 10);
};

function buildMockUsageSummary() {
  const day = todayStr();
  const wbAccounts = [
    { account_id: 'wb-2', account_label: '2', is_active: true, logged_in: true, credits: 316, credits_total: 316, rate_limited: true, cooldowns: [{ engine: 'workbuddy', account_id: 'wb-2', is_429: true, until_iso: nowIso(317), remaining_sec: 317 * 60 }] },
    { account_id: 'wb-intl', account_label: '国际版', is_active: false, logged_in: true, credits: 348, credits_total: 348, rate_limited: true, cooldowns: [{ engine: 'workbuddy', account_id: 'wb-intl', is_429: true, until_iso: nowIso(317), remaining_sec: 317 * 60 }] },
    { account_id: 'wb-1', account_label: '1', is_active: false, logged_in: true, credits: 225, credits_total: 225, rate_limited: true, cooldowns: [{ engine: 'workbuddy', account_id: 'wb-1', is_429: true, until_iso: nowIso(329), remaining_sec: 329 * 60 }] },
    { account_id: 'wb-3', account_label: '3', is_active: false, logged_in: true, credits: 475, credits_total: 475, rate_limited: true, cooldowns: [{ engine: 'workbuddy', account_id: 'wb-3', is_429: true, until_iso: nowIso(317), remaining_sec: 317 * 60 }] },
    { account_id: 'wb-4', account_label: '4', is_active: false, logged_in: true, credits: 520, credits_total: 520, rate_limited: true, cooldowns: [{ engine: 'workbuddy', account_id: 'wb-4', is_429: true, until_iso: nowIso(325), remaining_sec: 325 * 60 }] },
    { account_id: 'wb-5', account_label: '5', is_active: false, logged_in: true, credits: 610, credits_total: 610, rate_limited: true, cooldowns: [{ engine: 'workbuddy', account_id: 'wb-5', is_429: true, until_iso: nowIso(317), remaining_sec: 317 * 60 }] },
  ];
  const agyAccounts = [
    {
      account_id: 'agy-1', account_label: '5x', is_active: true, logged_in: true,
      windows: [{ label: 'Gem 周', window: 'weekly', used_pct: 54, remaining_pct: 46, reset_at: nowIso(1440) }],
    },
  ];
  const analytics = {
    days: 7,
    totals: { tokens: 295170000, cost_usd: 18.4, turns: 42 },
    daily: [{
      date: day,
      tokens: 295170000,
      cost_usd: 18.4,
      turns: 42,
      by_account: {
        'workbuddy:wb-2': { total_tokens: 80180000, cost_usd: 5.1, turns: 12 },
        'workbuddy:wb-intl': { total_tokens: 69530000, cost_usd: 4.3, turns: 10 },
        'workbuddy:wb-3': { total_tokens: 1290000, cost_usd: 0.2, turns: 2 },
        'agy:agy-1': { total_tokens: 103410000, cost_usd: 6.2, turns: 14 },
      },
    }],
    by_engine: [
      { engine: 'workbuddy', tokens: 191760000, today_tokens: 191760000, cost_usd: 12.2, turns: 28 },
      { engine: 'agy', tokens: 103410000, today_tokens: 103410000, cost_usd: 6.2, turns: 14 },
    ],
    by_model: [{ model: 'gpt-5.4', tokens: 191760000, cost_usd: 12.2, turns: 28 }],
    by_account: [],
  };
  return {
    cache_schema_version: 2,
    analytics,
    usage: analytics,
    quotas: [
      {
        engine: 'agy',
        logged_in: true,
        live_query_supported: true,
        account_id: 'agy-1',
        account_label: '5x',
        windows: agyAccounts[0].windows,
        accounts_quotas: agyAccounts,
        updated_at: Date.now(),
      },
      {
        engine: 'workbuddy',
        logged_in: true,
        live_query_supported: true,
        account_id: 'wb-2',
        account_label: '2',
        credits: 316,
        credits_total: 316,
        rate_limited: true,
        accounts_quotas: wbAccounts,
        updated_at: Date.now(),
      },
    ],
    custom_providers: [],
    gateways: [],
    active_cooldowns: wbAccounts.flatMap(a => a.cooldowns),
    quota_forecasts: {},
  };
}

const threadId = 'qa1122334455';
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
    title: '按钮防裁切验收会话',
    engine: 'workbuddy',
    model: 'gpt-5.4',
    status: 'idle',
    running: false,
    pinned: 0,
    inbox_kind: null,
    inbox_excerpt: '',
    workspace_dir: '/workspace/demo',
    updated_at: 1797656000,
    created_at: 1797655000,
  }],
  engines: [
    { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] },
    { id: 'workbuddy', name: 'WorkBuddy 国际', installed: true, logged_in: true, default_model: 'gpt-5.4', preset_models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] },
  ],
  engine_accounts: {
    agy: { active: 'agy-1', items: [{ id: 'agy-1', name: '5x' }] },
    workbuddy: {
      active: 'wb-2',
      items: [
        { id: 'wb-2', name: '2' },
        { id: 'wb-intl', name: '国际版' },
        { id: 'wb-1', name: '1' },
        { id: 'wb-3', name: '3' },
        { id: 'wb-4', name: '4' },
        { id: 'wb-5', name: '5' },
      ],
    },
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

function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

async function startFixture() {
  const sockets = new Set();
  const usageData = buildMockUsageSummary();
  let pendingRefreshResolvers = [];
  let failNextRefresh = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const json = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (pathname === '/api/usage/quotas/refresh' && req.method === 'POST') {
      req.resume();
      // 可控挂起，让测试稳定捕获「刷新中」和「刷新完成」两态。
      new Promise(resolve => pendingRefreshResolvers.push(resolve)).then(() => {
        const fail = failNextRefresh;
        failNextRefresh = false;
        const wbCard = usageData.quotas.find(q => q.engine === 'workbuddy');
        if (fail) {
          json({ ok: false, engine: 'workbuddy', error: '验收 mock：刷新失败' });
          return;
        }
        json({ ok: true, engine: 'workbuddy', quota: { ...wbCard, updated_at: Date.now() } });
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') req.resume();
    if (pathname === '/api/auth/status') return json({ ok: true, access_mode: 'private', has_password: false, unlocked: true, username: 'admin' });
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/threads') return json({ ok: true, threads: bootstrap.threads });
    if (pathname === `/api/threads/${threadId}`) {
      return json({ thread: { ...bootstrap.threads[0] }, messages: [], has_more_messages: false, oldest_message_id: null, total_messages: 0, queued_prompts: [] });
    }
    if (pathname === '/api/inbox') return json({ items: [], pending_count: 0, counts: { all: 0 } });
    if (pathname === '/api/usage/summary') return json(usageData);
    if (pathname === '/api/dots/overview') return json({ tasks: [], recent_runs: [] });
    if (pathname === '/api/im/config') return json({ ok: true, defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {}, pairing: {}, status: {} });
    if (pathname === '/api/client/config') return json({ github_repo: 'tailaihq/tail-ai', mirror_mode: 'github_mirror', auto_sync_assets: false });
    if (pathname === '/api/client/releases') return json({ platforms: {} });
    if (pathname === '/api/push/config') return json({ ok: true, enabled: false, channels: {} });
    if (pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: bootstrap.ui_prefs });
    if (pathname.startsWith('/api/')) return json({ ok: true });
    if (pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' });
      return res.end('self.addEventListener("message", () => {});');
    }
    if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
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
    res.writeHead(404); res.end('not found');
  });
  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    sendWs(socket, { type: 'events_snapshot', threads: bootstrap.threads, context_windows: {} });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    flushPendingRefreshes() {
      const list = pendingRefreshResolvers;
      pendingRefreshResolvers = [];
      for (const fn of list) fn();
      return list.length;
    },
    pendingCount: () => pendingRefreshResolvers.length,
    failNextRefresh() { failNextRefresh = true; },
    close() {
      for (const fn of pendingRefreshResolvers) fn();
      pendingRefreshResolvers = [];
      for (const socket of sockets) socket.destroy();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

async function launchBrowser(binary, profile) {
  const child = spawn(binary, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chromium 启动超时: ' + stderr)), 15000);
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`Chromium 退出(${code}): ${stderr}`)); });
  });
  return { child, wsUrl };
}

class CDPClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params || {});
      }
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error('页面脚本异常: ' + JSON.stringify(res.exceptionDetails));
    }
    return res.result?.value;
  }
  async shot(filename) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, filename), Buffer.from(data, 'base64'));
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function openPageCdp(browserWsUrl) {
  const host = new URL(browserWsUrl).host;
  const targets = await (await fetch(`http://${host}/json/list`)).json();
  const page = targets.find(t => t.type === 'page') || targets[0];
  assert.ok(page?.webSocketDebuggerUrl, '未找到调试页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const cdp = new CDPClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Console.enable');
  return cdp;
}

async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(60);
  }
  throw new Error('等待超时: ' + label);
}

async function runBrowserMatrix() {
  fs.mkdirSync(shotDir, { recursive: true });
  let fixture = null;
  let browser = null;
  let cdp = null;
  let profile = null;
  try {
    fixture = await startFixture();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crewdeck-btn-qa-'));
    browser = await launchBrowser(chromium, profile);
    cdp = await openPageCdp(browser.wsUrl);

    const errors = [];
    cdp.on('Runtime.exceptionThrown', p => errors.push('exception: ' + (p.exceptionDetails?.text || 'unknown')));
    cdp.on('Console.messageAdded', p => {
      if (p.message?.level === 'error') errors.push('console.error: ' + p.message.text);
    });

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        try {
          localStorage.setItem('tailai_theme', 'light');
          localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() }));
        } catch (_) {}
      })();`,
    });

    const viewports = [
      { name: 'desktop', width: 1440, height: 900, mobile: false },
      { name: 'ipad-landscape', width: 1024, height: 768, mobile: true },
      { name: 'ipad-portrait', width: 768, height: 1024, mobile: true },
      { name: 'mobile', width: 390, height: 844, mobile: true },
    ];

    for (const vp of viewports) {
      errors.length = 0;
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: vp.mobile,
      });
      await cdp.send('Emulation.setTouchEmulationEnabled', {
        enabled: vp.mobile,
        maxTouchPoints: vp.mobile ? 5 : 1,
      });
      await cdp.send('Page.navigate', { url: fixture.origin + '/' });
      await waitFor(() => cdp.eval(`Boolean(document.getElementById('promptInput') && document.getElementById('topUsageBtn'))`), 10000, `${vp.name} 首页就绪`);
      await sleep(250);

      // 1. 触控端输入框字号检查与首屏横向溢出检查。
      const baseMetrics = await cdp.eval(`(() => {
        const prompt = document.getElementById('promptInput');
        const fsPx = prompt ? parseFloat(getComputedStyle(prompt).fontSize || '0') : 0;
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          promptFontSize: fsPx,
        };
      })()`);
      assert.ok(baseMetrics.overflowX <= 1, `${vp.name} 首页存在横向溢出: ${baseMetrics.overflowX}px`);
      if (vp.mobile) {
        assert.ok(baseMetrics.promptFontSize >= 16, `${vp.name} 输入框字号应 >= 16px，实际 ${baseMetrics.promptFontSize}px`);
      }

      // 2. 主动构造 #tailaiSwUpdateBar，检查首页展示时按钮不折行、长提示不挤切、无溢出。
      const swCheck = await cdp.eval(`(() => {
        const existing = document.getElementById('tailaiSwUpdateBar');
        if (existing) existing.remove();
        // 通过真实 installSafeWebUpdater 的渲染结构复现提示条，或者调用已有 watcher 触发。
        const fakeWorker = {
          state: 'installed',
          shellKey: 'tailai-shell-next999999',
          addEventListener() {},
          postMessage() {},
        };
        if (typeof window.__tailaiWatchSafeWebUpdater === 'function') {
          try {
            Object.defineProperty(navigator, 'serviceWorker', {
              configurable: true,
              value: {
                controller: { state: 'activated' },
                getRegistration: () => Promise.resolve(null),
                addEventListener() {},
              },
            });
          } catch (_) {}
          window.__tailaiWatchSafeWebUpdater({ waiting: fakeWorker, addEventListener() {} });
        }
        return true;
      })()`);
      assert.equal(swCheck, true);
      await waitFor(() => cdp.eval(`Boolean(document.getElementById('tailaiSwUpdateBar'))`), 4000, `${vp.name} 版本更新条出现`);
      await sleep(180);

      const barMetrics = await cdp.eval(`(() => {
        const bar = document.getElementById('tailaiSwUpdateBar');
        const text = bar.querySelector('span');
        const btns = Array.from(bar.querySelectorAll('button'));
        const measure = () => {
          const br = bar.getBoundingClientRect();
          return {
            opacity: getComputedStyle(bar).opacity,
            pointerEvents: getComputedStyle(bar).pointerEvents,
            left: br.left,
            right: br.right,
            innerWidth: window.innerWidth,
            btns: btns.map(b => {
              const r = b.getBoundingClientRect();
              return {
                text: b.textContent.trim(),
                w: r.width,
                h: r.height,
                scrollW: b.scrollWidth,
                clientW: b.clientWidth,
                scrollH: b.scrollHeight,
                clientH: b.clientHeight,
              };
            }),
          };
        };
        const normal = measure();
        // 切换为长提示（IME / 新会话阻塞态）验证按钮仍单行不折行。
        text.textContent = '正在输入法组合或提交新会话，请稍候再刷新';
        const longState = measure();
        text.textContent = '发现新版本，点击无损刷新';
        return { normal, longState };
      })()`);
      assert.equal(barMetrics.normal.opacity, '1', `${vp.name} 首页下版本条应可见`);
      for (const stateName of ['normal', 'longState']) {
        const m = barMetrics[stateName];
        assert.ok(m.left >= 0 && m.right <= m.innerWidth + 1, `${vp.name} 版本条(${stateName})超出视口: left=${m.left} right=${m.right} vw=${m.innerWidth}`);
        for (const b of m.btns) {
          assert.ok(b.h <= 38, `${vp.name} 版本条按钮「${b.text}」(${stateName})疑似折行: h=${b.h}`);
          assert.ok(b.scrollW <= b.clientW + 1 && b.scrollH <= b.clientH + 1, `${vp.name} 版本条按钮「${b.text}」(${stateName})被裁切`);
        }
      }
      if (vp.name === 'mobile') await cdp.shot(`01-${vp.name}-sw-bar-home.png`);

      // 3. 打开「用量与配额」弹窗：
      //    (a) 校验底部版本更新条在弹窗打开时自动避让隐藏（opacity=0, pointer-events=none），不遮挡列表；
      //    (b) 真实点击 WorkBuddy 组头 .usage-icon-btn，校验刷新中 & 刷新完成两态零文字写入、零裁切、零重叠；
      //    (c) 校验顶部「刷新全部」按钮在普通态与错误长文案态均不折行、不裁切。
      await cdp.eval(`(() => { document.getElementById('topUsageBtn')?.click(); })()`);
      await waitFor(() => cdp.eval(`Boolean(document.querySelector('#sheetOverlay:not([hidden]) [data-quota-card-refresh="workbuddy"]'))`), 8000, `${vp.name} 用量弹窗渲染完成`);
      // 过渡时长有限但渲染调度有抖动，等待实际计算样式到位，避免固定 sleep 造成偶发误报。
      await waitFor(() => cdp.eval(`(() => {
        const bar = document.getElementById('tailaiSwUpdateBar');
        if (!bar) return false;
        const st = getComputedStyle(bar);
        return st.opacity === '0' && st.pointerEvents === 'none';
      })()`), 3000, `${vp.name} 版本更新条完成弹窗避让过渡`);

      const hiddenWhileSheetOpen = await cdp.eval(`(() => {
        const bar = document.getElementById('tailaiSwUpdateBar');
        if (!bar) return null;
        const st = getComputedStyle(bar);
        return { opacity: st.opacity, pointerEvents: st.pointerEvents };
      })()`);
      assert.equal(hiddenWhileSheetOpen?.opacity, '0', `${vp.name} 打开用量弹窗时版本更新条应自动避让隐藏`);
      assert.equal(hiddenWhileSheetOpen?.pointerEvents, 'none', `${vp.name} 避让态版本更新条不得拦截点击`);

      // 点击前记住静止态文案，完成态必须完全替换为绿勾且不改动邻居几何。
      const groupSelector = '.usage-nav-group[data-engine="workbuddy"] [data-quota-card-refresh="workbuddy"]';
      const idleGroupSnap = await cdp.eval(`(() => {
        const b = document.querySelector(${JSON.stringify(groupSelector)});
        return { title: b.title, ariaLabel: b.getAttribute('aria-label'), idleTitle: b.dataset.iconIdleTitle };
      })()`);
      // 点击 WorkBuddy 组头纯图标刷新按钮，触发真实 POST /api/usage/quotas/refresh（先在服务端挂起以抓刷新中态）。
      await cdp.eval(`(() => { document.querySelector(${JSON.stringify(groupSelector)}).click(); })()`);
      await waitFor(() => fixture.pendingCount() > 0, 5000, `${vp.name} 触发单卡刷新请求`);
      await sleep(120);

      const measureGroupRefresh = () => cdp.eval(`(() => {
        const btn = document.querySelector(${JSON.stringify(groupSelector)});
        const meta = btn?.closest('.usage-nav-group-meta');
        const sum = meta?.querySelector('.usage-nav-group-sum');
        const gear = meta?.querySelector('[data-manage-accounts="workbuddy"]');
        const br = btn.getBoundingClientRect();
        const sr = sum ? sum.getBoundingClientRect() : null;
        const gr = gear ? gear.getBoundingClientRect() : null;
        const svg = btn.querySelector('svg');
        const style = svg ? getComputedStyle(svg) : null;
        return {
          text: String(btn.textContent || '').trim(),
          hasSvg: Boolean(svg),
          spinning: Boolean(svg?.classList.contains('is-spinning') || btn.classList.contains('is-busy')),
          done: btn.classList.contains('is-refresh-done'),
          restoring: btn.classList.contains('is-refresh-restoring'),
          doneIcon: Boolean(svg?.classList.contains('usage-refresh-done-ico') || svg?.querySelector('path')?.getAttribute('d') === 'M3.5 8.5 6.5 11.5 12.5 5'),
          title: btn.title,
          ariaLabel: btn.getAttribute('aria-label'),
          idleTitle: btn.dataset.iconIdleTitle,
          animationName: style?.animationName || '',
          color: style?.color || '',
          svgW: svg ? svg.getBoundingClientRect().width : 0,
          svgH: svg ? svg.getBoundingClientRect().height : 0,
          disabled: Boolean(btn.disabled),
          ariaBusy: btn.getAttribute('aria-busy'),
          w: br.width,
          h: br.height,
          scrollW: btn.scrollWidth,
          clientW: btn.clientWidth,
          scrollH: btn.scrollHeight,
          clientH: btn.clientHeight,
          overlapSum: sr ? (sr.right > br.left + 0.5) : false,
          overlapGear: gr ? (br.right > gr.left + 0.5) : false,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);

      const busySnap = await measureGroupRefresh();
      assert.equal(busySnap.text, '', `${vp.name} 刷新中态纯图标按钮不得写入任何文字，实际: "${busySnap.text}"`);
      assert.equal(busySnap.hasSvg, true, `${vp.name} 刷新中态须保留 SVG 图标`);
      assert.equal(busySnap.spinning, true, `${vp.name} 刷新中态应呈 SVG 旋转态`);
      assert.equal(busySnap.spinning && busySnap.hasSvg, true);
      assert.equal(busySnap.done, false, `${vp.name} 刷新中态不得提前显示绿勾`);
      assert.equal(busySnap.title, '刷新中…', `${vp.name} 刷新中态标题应保持刷新中`);
      assert.ok(busySnap.scrollW <= busySnap.clientW + 1 && busySnap.scrollH <= busySnap.clientH + 1, `${vp.name} 刷新中态按钮被裁切: ${JSON.stringify(busySnap)}`);
      assert.equal(busySnap.overlapSum, false, `${vp.name} 刷新中态按钮与左侧「6 限流」重叠`);
      assert.equal(busySnap.overlapGear, false, `${vp.name} 刷新中态按钮与右侧齿轮重叠`);
      assert.ok(busySnap.overflowX <= 1, `${vp.name} 弹窗刷新中态存在横向溢出: ${busySnap.overflowX}`);
      await cdp.shot(`02-${vp.name}-usage-refresh-busy.png`);

      // 放行成功返回后当帧即断言绿勾完成态，不弹成功 Toast。
      fixture.flushPendingRefreshes();
      await waitFor(() => cdp.eval(`(() => {
        const b = document.querySelector(${JSON.stringify(groupSelector)});
        return Boolean(b?.classList.contains('is-refresh-done'));
      })()`), 3000, `${vp.name} 单卡刷新进入绿勾完成态`);

      const assertDoneGroup = async label => {
        const snap = await measureGroupRefresh();
        assert.equal(snap.done, true, `${vp.name} ${label}须保持 .is-refresh-done`);
        assert.equal(snap.doneIcon, true, `${vp.name} ${label}须呈现绿勾 SVG`);
        assert.equal(snap.text, '', `${vp.name} ${label}纯图标按钮不得写入任何文字，实际: "${snap.text}"`);
        assert.equal(snap.title, '已刷新', `${vp.name} ${label}标题应为已刷新`);
        assert.equal(snap.ariaLabel, '已刷新', `${vp.name} ${label}无障碍名称应为已刷新`);
        assert.equal(snap.disabled, false, `${vp.name} ${label}按钮应恢复可操作`);
        assert.notEqual(snap.ariaBusy, 'true', `${vp.name} ${label}不得保留忙碌态`);
        assert.equal(snap.spinning, false, `${vp.name} ${label}绿勾不得继续旋转`);
        assert.ok(snap.scrollW <= snap.clientW + 1 && snap.scrollH <= snap.clientH + 1, `${vp.name} ${label}按钮被裁切: ${JSON.stringify(snap)}`);
        assert.equal(snap.overlapSum, false, `${vp.name} ${label}按钮与左侧汇总重叠`);
        assert.equal(snap.overlapGear, false, `${vp.name} ${label}按钮与右侧齿轮重叠`);
        assert.ok(snap.overflowX <= 1, `${vp.name} ${label}存在横向溢出: ${snap.overflowX}`);
        return snap;
      };
      const assertNoSuccessToast = async label => {
        const toast = await cdp.eval(`(() => {
          const el = document.getElementById('uxToast');
          if (!el) return { visible: false, text: '', success: false };
          const st = getComputedStyle(el);
          const visible = !el.hidden && st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0;
          const text = String(el.textContent || '').trim();
          return { visible, text, success: visible && /已刷新|刷新完成|刷新成功|已更新/.test(text) };
        })()`);
        assert.equal(toast.success, false, `${vp.name} ${label}成功不得弹成功 Toast: ${JSON.stringify(toast)}`);
      };
      const doneSnap = await assertDoneGroup('刷新完成态');
      await assertNoSuccessToast('刷新完成态');
      await cdp.shot(`03-${vp.name}-usage-refresh-done.png`);

      // 绿勾窗口内约 200ms 主动触发真实统计重绘，验证新 DOM 节点仍读取到期时间戳。
      await sleep(200);
      const oldDoneNode = await cdp.eval(`window.__qaUsageDoneNode = document.querySelector(${JSON.stringify(groupSelector)}); true`);
      assert.equal(oldDoneNode, true);
      const redrawOk = await cdp.eval(`(async () => {
        if (typeof window.redrawUsageView === 'function') { window.redrawUsageView(); return 'direct'; }
        if (typeof window.refreshUsageAnalyticsOnly === 'function') {
          return (await window.refreshUsageAnalyticsOnly({ force: true, manual: false })) ? 'real-redraw' : 'redraw-failed';
        }
        return 'unmounted';
      })()`);
      assert.notEqual(redrawOk, 'redraw-failed', `${vp.name} 绿勾窗口内真实重绘失败`);
      await assertDoneGroup('绿勾窗口 200ms 重绘后');
      await assertNoSuccessToast('绿勾窗口重绘后');

      // 绿勾展示 1200ms；等待完整窗口后须自动清除并平滑恢复原刷新图标与原文案。
      await sleep(1150);
      const restoredSnap = await measureGroupRefresh();
      assert.equal(restoredSnap.done, false, `${vp.name} 绿勾态到期未自动清除`);
      assert.equal(restoredSnap.doneIcon, false, `${vp.name} 恢复态仍保留绿勾`);
      assert.equal(restoredSnap.restoring, true, `${vp.name} 恢复态须命中 refresh-icon-restore 动效`);
      assert.equal(restoredSnap.spinning, false, `${vp.name} 恢复态不得继续旋转`);
      assert.equal(restoredSnap.hasSvg, true, `${vp.name} 恢复态须保留刷新 SVG`);
      assert.equal(restoredSnap.text, '', `${vp.name} 恢复态不得写入文字`);
      assert.equal(restoredSnap.title, idleGroupSnap.title, `${vp.name} 恢复态标题须还原`);
      assert.equal(restoredSnap.ariaLabel, idleGroupSnap.ariaLabel, `${vp.name} 恢复态无障碍名称须还原`);
      assert.ok(restoredSnap.scrollW <= restoredSnap.clientW + 1 && restoredSnap.scrollH <= restoredSnap.clientH + 1, `${vp.name} 恢复态按钮被裁切: ${JSON.stringify(restoredSnap)}`);
      assert.equal(restoredSnap.overlapSum, false, `${vp.name} 恢复态按钮与左侧汇总重叠`);
      assert.equal(restoredSnap.overlapGear, false, `${vp.name} 恢复态按钮与右侧齿轮重叠`);
      await assertNoSuccessToast('恢复态');
      await cdp.shot(`04-${vp.name}-usage-refresh-restored.png`);

      // 失败路径只弹错误 Toast，绝不打绿勾；成功路径已在上面逐端验证。
      fixture.failNextRefresh();
      await cdp.eval(`(() => { document.querySelector(${JSON.stringify(groupSelector)}).click(); })()`);
      await waitFor(() => fixture.pendingCount() > 0, 3000, `${vp.name} 触发刷新失败请求`);
      fixture.flushPendingRefreshes();
      await waitFor(() => cdp.eval(`(() => {
        const toast = document.getElementById('uxToast');
        return Boolean(toast && !toast.hidden && /刷新失败/.test(toast.textContent || ''));
      })()`), 4000, `${vp.name} 失败 Toast 出现`);
      const failedSnap = await measureGroupRefresh();
      assert.equal(failedSnap.done, false, `${vp.name} 刷新失败不得打绿勾`);
      assert.equal(failedSnap.doneIcon, false, `${vp.name} 刷新失败不得显示绿勾 SVG`);
      assert.equal(failedSnap.text, '', `${vp.name} 刷新失败不得向纯图标按钮写入文字`);
      assert.ok(failedSnap.scrollW <= failedSnap.clientW + 1 && failedSnap.scrollH <= failedSnap.clientH + 1, `${vp.name} 刷新失败态被裁切`);

      // 4. 校验顶部「刷新全部」按钮在错误长文案「刷新失败，重试」下也不裁切不折行。
      const refreshAllCheck = await cdp.eval(`(() => {
        const btn = document.getElementById('refreshUsageBtn');
        if (!btn) return null;
        const origHtml = btn.innerHTML;
        const origClass = btn.className;
        btn.className = 'soft-btn usage-refresh-btn is-phase-error';
        btn.textContent = '刷新失败，重试';
        const r = btn.getBoundingClientRect();
        const result = {
          w: r.width,
          h: r.height,
          scrollW: btn.scrollWidth,
          clientW: btn.clientWidth,
          scrollH: btn.scrollHeight,
          clientH: btn.clientHeight,
        };
        btn.className = origClass;
        btn.innerHTML = origHtml;
        return result;
      })()`);
      assert.ok(refreshAllCheck, `${vp.name} 未找到 #refreshUsageBtn`);
      assert.ok(refreshAllCheck.h <= 40, `${vp.name} 顶部刷新全部错误态折行: h=${refreshAllCheck.h}`);
      assert.ok(refreshAllCheck.scrollW <= refreshAllCheck.clientW + 1, `${vp.name} 顶部刷新全部错误态被裁切: ${JSON.stringify(refreshAllCheck)}`);

      // 5. 关闭弹窗后，校验底部版本更新条恢复可见。
      await cdp.eval(`(() => { document.getElementById('sheetCloseBtn')?.click(); })()`);
      await waitFor(() => cdp.eval(`document.getElementById('sheetOverlay')?.hidden === true`), 4000, `${vp.name} 关闭用量弹窗`);
      await waitFor(() => cdp.eval(`(() => {
        const bar = document.getElementById('tailaiSwUpdateBar');
        if (!bar) return false;
        const st = getComputedStyle(bar);
        return st.opacity === '1' && st.pointerEvents !== 'none';
      })()`), 3000, `${vp.name} 版本更新条完成恢复过渡`);
      await sleep(220);
      const restored = await cdp.eval(`(() => {
        const bar = document.getElementById('tailaiSwUpdateBar');
        const st = bar ? getComputedStyle(bar) : null;
        return st ? { opacity: st.opacity, pointerEvents: st.pointerEvents } : null;
      })()`);
      assert.equal(restored?.opacity, '1', `${vp.name} 关闭弹窗后版本更新条应恢复可见`);

      // 桌面端额外覆盖多对话看板与右侧概览抽屉两类纯图标刷新。
      if (vp.name === 'desktop') {
        const boardOpened = await cdp.eval(`(() => {
          if (typeof window.MultiChatBoard?.open !== 'function') return false;
          if (!window.MultiChatBoard.open()) return false;
          if (!document.querySelector('.mcb-refresh')) window.MultiChatBoard.addThread(${JSON.stringify(threadId)});
          return Boolean(document.querySelector('.mcb-refresh'));
        })()`);
        assert.equal(boardOpened, true, '桌面端多对话看板须真实打开并生成刷新按钮');
        await waitFor(() => cdp.eval(`Boolean(document.querySelector('.mcb-refresh.is-refresh-done'))`), 4000, '桌面端看板刷新绿勾完成态');
        const boardDone = await cdp.eval(`(() => {
          const b = document.querySelector('.mcb-refresh');
          const svg = b.querySelector('svg');
          const r = b.getBoundingClientRect();
          return {
            text: b.textContent.trim(),
            done: b.classList.contains('is-refresh-done'),
            check: Boolean(svg?.classList.contains('usage-refresh-done-ico')),
            title: b.title,
            ariaLabel: b.getAttribute('aria-label'),
            noClip: b.scrollWidth <= b.clientWidth + 1 && b.scrollHeight <= b.clientHeight + 1,
            w: r.width, h: r.height,
          };
        })()`);
        assert.equal(boardDone.done, true, '桌面端看板刷新须进入绿勾态');
        assert.equal(boardDone.check, true, '桌面端看板刷新须呈现绿勾 SVG');
        assert.equal(boardDone.text, '', '桌面端看板刷新不得写入文字');
        assert.equal(boardDone.title, '已刷新', '桌面端看板绿勾标题应为已刷新');
        assert.equal(boardDone.ariaLabel, '已刷新', '桌面端看板绿勾无障碍名称应为已刷新');
        assert.equal(boardDone.noClip, true, '桌面端看板绿勾不得裁切');
        await cdp.shot('05-desktop-board-refresh-done.png');
        await sleep(1350);
        const boardRestored = await cdp.eval(`(() => {
          const b = document.querySelector('.mcb-refresh');
          return {
            done: b.classList.contains('is-refresh-done'),
            restoring: b.classList.contains('is-refresh-restoring'),
            check: Boolean(b.querySelector('.usage-refresh-done-ico')),
            text: b.textContent.trim(),
            title: b.title,
            hasSvg: Boolean(b.querySelector('svg')),
          };
        })()`);
        assert.deepEqual(boardRestored, { done: false, restoring: true, check: false, text: '', title: '刷新消息', hasSvg: true }, '桌面端看板刷新须在 1200ms 后平滑恢复原图标');
        await cdp.shot('06-desktop-board-refresh-restored.png');
        await cdp.eval(`window.MultiChatBoard.close()`);

        await cdp.eval(`document.getElementById('toggleDrawerBtn').click()`);
        await waitFor(() => cdp.eval(`document.getElementById('overviewDrawer')?.hidden === false`), 4000, '桌面端概览抽屉打开');
        await cdp.eval(`document.getElementById('drawerRefresh').click()`);
        await waitFor(() => fixture.pendingCount() > 0, 4000, '桌面端抽屉触发刷新请求');
        fixture.flushPendingRefreshes();
        await waitFor(() => cdp.eval(`Boolean(document.getElementById('drawerRefresh')?.classList.contains('is-refresh-done'))`), 4000, '桌面端抽屉绿勾完成态');
        const drawerDone = await cdp.eval(`(() => {
          const b = document.getElementById('drawerRefresh');
          const svg = b.querySelector('svg');
          const r = b.getBoundingClientRect();
          const sr = svg.getBoundingClientRect();
          const st = getComputedStyle(svg);
          return {
            text: b.textContent.trim(),
            title: b.title,
            ariaLabel: b.getAttribute('aria-label'),
            done: b.classList.contains('is-refresh-done'),
            check: svg.getAttribute('viewBox') === '0 0 16 16' && Boolean(svg.querySelector('path')),
            w: r.width, h: r.height,
            // 绿勾入场有 180ms 缩放动画，固定尺寸以 CSS 布局尺寸为准，不能用动画中的视觉外接框。
            svgW: parseFloat(st.width), svgH: parseFloat(st.height),
            noClip: b.scrollWidth <= b.clientWidth + 1 && b.scrollHeight <= b.clientHeight + 1,
            inDrawer: r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1,
            animationName: st.animationName,
          };
        })()`);
        assert.equal(drawerDone.done, true, '桌面端抽屉刷新须进入绿勾态');
        assert.equal(drawerDone.check, true, '桌面端抽屉刷新须呈现绿勾 SVG');
        assert.equal(drawerDone.text, '', '桌面端抽屉刷新不得写入文字');
        assert.equal(drawerDone.title, '已刷新', '桌面端抽屉绿勾标题应为已刷新');
        assert.equal(drawerDone.ariaLabel, '已刷新', '桌面端抽屉绿勾无障碍名称应为已刷新');
        assert.equal(drawerDone.w, 26, `桌面端抽屉按钮应固定 26px 宽，实际 ${drawerDone.w}`);
        assert.equal(drawerDone.h, 26, `桌面端抽屉按钮应固定 26px 高，实际 ${drawerDone.h}`);
        assert.equal(drawerDone.svgW, 14, `桌面端抽屉绿勾 SVG 应固定 14px 宽，实际 ${drawerDone.svgW}`);
        assert.equal(drawerDone.svgH, 14, `桌面端抽屉绿勾 SVG 应固定 14px 高，实际 ${drawerDone.svgH}`);
        assert.equal(drawerDone.noClip, true, '桌面端抽屉绿勾不得裁切');
        assert.equal(drawerDone.inDrawer, true, '桌面端抽屉按钮不得溢出视口');
        await cdp.shot('07-desktop-drawer-refresh-done.png');
        await waitFor(() => cdp.eval(`Boolean(document.getElementById('drawerRefresh')?.classList.contains('is-refresh-restoring'))`), 3000, '桌面端抽屉自动恢复态');
        const drawerRestored = await cdp.eval(`(() => {
          const b = document.getElementById('drawerRefresh');
          const svg = b.querySelector('svg');
          const st = getComputedStyle(svg);
          return {
            done: b.classList.contains('is-refresh-done'),
            restoring: b.classList.contains('is-refresh-restoring'),
            text: b.textContent.trim(),
            title: b.title,
            ariaLabel: b.getAttribute('aria-label'),
            wrapper: b.querySelector(':scope > span[data-ic="refresh"] > svg') !== null,
            svgW: parseFloat(st.width), svgH: parseFloat(st.height),
            animationName: st.animationName,
            noClip: b.scrollWidth <= b.clientWidth + 1 && b.scrollHeight <= b.clientHeight + 1,
          };
        })()`);
        assert.equal(drawerRestored.done, false, '桌面端抽屉绿勾到期未自动清除');
        assert.equal(drawerRestored.restoring, true, '桌面端抽屉恢复态类缺失');
        assert.equal(drawerRestored.wrapper, true, '桌面端抽屉须恢复为 span[data-ic=refresh] > svg 原图标');
        assert.equal(drawerRestored.svgW, 14, '桌面端抽屉恢复 SVG 未命中 14px 固定尺寸');
        assert.equal(drawerRestored.svgH, 14, '桌面端抽屉恢复 SVG 未命中 14px 固定尺寸');
        assert.equal(drawerRestored.animationName, 'refresh-icon-restore', '桌面端抽屉恢复 SVG 未命中 refresh-icon-restore 动效');
        assert.equal(drawerRestored.title, '强制刷新额度', '桌面端抽屉恢复标题应还原');
        assert.equal(drawerRestored.ariaLabel, '强制刷新额度', '桌面端抽屉恢复无障碍名称应还原');
        assert.equal(drawerRestored.text, '', '桌面端抽屉恢复态不得写入文字');
        assert.equal(drawerRestored.noClip, true, '桌面端抽屉恢复态不得裁切');
        await cdp.shot('08-desktop-drawer-refresh-restored.png');
        await cdp.eval(`document.getElementById('drawerCloseBtn')?.click() || document.getElementById('drawerClose')?.click()`);
      }

      assert.deepEqual(errors, [], `${vp.name} 存在控制台/页面错误: ${errors.join(' | ')}`);
      console.log(`viewport ${vp.name} (${vp.width}x${vp.height}): passed`);
    }
  } finally {
    try { cdp?.close(); } catch (_) {}
    try { browser?.child?.kill('SIGKILL'); } catch (_) {}
    try { await fixture?.close(); } catch (_) {}
    try { if (profile) fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  }
}

(async () => {
  runStaticContracts();
  await runBrowserMatrix();
  console.log('button_state_no_clip_ui: all static contracts & 4-viewport interactive checks passed; screenshots -> ' + shotDir);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
