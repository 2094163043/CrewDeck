'use strict';
// 说明：用真实 Chromium 在 6 组三端视口下，端到端验证「全引擎通用：默认自动选号 + 按需手动锁定账号」。
// 不依赖线上服务进程：本地静态服务器 + 接口夹具，页面内场景通过真实点击逐项断言。
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');

// 6 组视口：桌面明暗、iPad 横竖屏、手机窄屏、超窄手机；触屏视口开启真实触摸模拟。
const VIEWPORTS = [
  { width: 1440, height: 900, theme: 'light', touch: false, label: '桌面宽屏浅色' },
  { width: 1440, height: 900, theme: 'dark', touch: false, label: '桌面宽屏深色' },
  { width: 1024, height: 768, theme: 'light', touch: true, label: 'iPad 横屏' },
  { width: 820, height: 1180, theme: 'light', touch: true, label: 'iPad 竖屏' },
  { width: 390, height: 844, theme: 'light', touch: true, label: '手机窄屏' },
  { width: 320, height: 640, theme: 'light', touch: true, label: '超窄手机' },
];

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.html': 'text/html; charset=utf-8',
};

let viewport = VIEWPORTS[0];
let mock = null;
let reportResolve = null;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// WebSocket 连接池：页面启动后会连 /ws/events，必须完成握手，否则 Chromium 持续重连并记录连接失败
const eventSockets = new Set();
const threadSockets = new Set();
// 计算 WebSocket 握手校验值（RFC6455 固定 GUID）
function wsAccept(key) { return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'); }
// 按 RFC6455 发送文本帧，覆盖短帧与 16 位扩展长度两种帧头
function sendWsJson(socket, obj) {
  const data = Buffer.from(JSON.stringify(obj));
  const n = data.length;
  const head = n <= 125 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255]);
  try { socket.write(Buffer.concat([head, data])); } catch (_) {}
}
// 向指定通道的所有连接广播事件
function broadcast(set, obj) { for (const socket of set) sendWsJson(socket, obj); }

// 读取原始请求体
function raw(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}
// 读取 JSON 请求体，解析失败按空对象处理
async function jsonBody(req) {
  try { return JSON.parse((await raw(req)) || '{}'); } catch (_) { return {}; }
}
// 生成未来若干小时的 ISO 时间，用于积分到期批次
function isoInHours(hours) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}
// WorkBuddy 签到夹具
function wbCheckin(overrides = {}) {
  return {
    auto_enabled: true,
    today_checked_in: true,
    daily_credit: 100,
    streak_days: 3,
    next_run_label: '今日 14:20',
    paused_reason: '',
    last_message: '',
    ...overrides,
  };
}
// WorkBuddy 三个中国站积分制账号的配额夹具，is_active 跟随当前活动账号
function wbQuotaRows(active) {
  const rows = [
    {
      account_id: 'default', account_label: 'htw', logged_in: true, display_mode: 'credits',
      plan: '中国站', site: 'China', account: 'htw@example.com',
      credits_total: 1200, credits_capacity: 5000, credits_used_pct: 76, windows: [],
      credit_expiries: [{ remain: 200, expires_at_iso: isoInHours(120), package: '月度积分包' }],
      checkin: wbCheckin(),
    },
    {
      account_id: 'wb_zs', account_label: 'zs', logged_in: true, display_mode: 'credits',
      plan: '中国站', site: 'China', account: 'zs@example.com',
      credits_total: 800, credits_capacity: 2000, credits_used_pct: 60, windows: [],
      checkin: wbCheckin({ today_checked_in: false, auto_enabled: false }),
    },
    {
      account_id: 'wb_ghx', account_label: 'ghx', logged_in: true, display_mode: 'credits',
      plan: '中国站', site: 'China', account: 'ghx@example.com',
      credits_total: 300, credits_capacity: 1000, credits_used_pct: 70, windows: [],
      credit_expiries: [{ remain: 180, expires_at_iso: isoInHours(48), package: '周度积分包' }],
      checkin: wbCheckin({ today_checked_in: false }),
    },
  ];
  return rows.map(row => ({ ...row, is_active: row.account_id === active }));
}
// 引擎列表：agy / workbuddy / codex / claude 四个原生引擎
function engineRows() {
  return [
    {
      id: 'agy', name: 'AGY (Gemini)', logged_in: true, installed: true,
      default_model: 'gemini-4-neon', default_exit: 'oracle_sg',
      preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }, { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' }],
      efforts: ['', 'low', 'medium', 'high', 'xhigh'],
    },
    {
      id: 'workbuddy', name: 'WorkBuddy', logged_in: true, installed: true,
      default_model: 'wb-model', default_exit: 'oracle_sg',
      preset_models: [{ id: 'wb-model', label: 'WorkBuddy 模型' }], efforts: [''],
    },
    {
      id: 'codex', name: 'Codex', logged_in: true, installed: true,
      default_model: 'gpt-5', default_exit: 'oracle_sg',
      preset_models: [{ id: 'gpt-5', label: 'GPT-5' }], efforts: [''],
    },
    {
      id: 'claude', name: 'Claude', logged_in: true, installed: true,
      default_model: 'claude-sonnet', default_exit: 'oracle_sg',
      preset_models: [{ id: 'claude-sonnet', label: 'Claude Sonnet' }], efforts: [''],
    },
  ];
}
// 每个视口重建夹具，保证账号锁与偏好互不影响
function createMock() {
  return {
    engines: engineRows(),
    accounts: {
      agy: { active: 'main', items: [{ id: 'main', name: '5x' }, { id: 'other', name: '20X' }] },
      workbuddy: {
        active: 'default',
        items: [{ id: 'default', name: 'htw' }, { id: 'wb_zs', name: 'zs' }, { id: 'wb_ghx', name: 'ghx' }],
      },
      codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }, { id: 'bound', name: '绑定渠道' }] },
      claude: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    },
    gatewayBindings: {
      codex: {
        bound: {
          provider_name: '绑定渠道', provider_id: 'custom_bound', account_id: 'bound',
          default_exit: 'oracle_sg', name: '绑定渠道',
        },
      },
    },
    uiPrefs: {
      last_engine: 'agy',
      last_model: 'gemini-4-neon',
      last_effort: 'xhigh',
      last_permission_mode: 'auto',
      last_exit: 'oracle_sg',
      default_subagent: 'workbuddy',
      default_subagent_model: '',
      default_subagent_effort: '',
      default_subagent_account: '',
      subagent_models: {},
      account_locks: {},
      subagent_account_locks: {},
      auto_switch_account: true,
      prefer_expiring_credits: true,
    },
    switchLog: [],
    prefLog: [],
  };
}
// 服务端按引擎浅合并锁表，空串代表删除该引擎的锁键
function mergeUiPrefs(patch) {
  for (const [key, value] of Object.entries(patch || {})) {
    if ((key === 'account_locks' || key === 'subagent_account_locks') && value && typeof value === 'object' && !Array.isArray(value)) {
      const next = { ...(mock.uiPrefs[key] || {}) };
      for (const [engine, account] of Object.entries(value)) {
        if (account === '' || account === null || account === undefined) delete next[engine];
        else next[engine] = account;
      }
      mock.uiPrefs[key] = next;
    } else if ((key === 'subagent_models' || key === 'engine_models') && value && typeof value === 'object' && !Array.isArray(value)) {
      mock.uiPrefs[key] = { ...(mock.uiPrefs[key] || {}), ...value };
    } else {
      mock.uiPrefs[key] = value;
    }
  }
}
// WorkBuddy 用量页配额卡：多账号 + 到期批次
function workbuddyQuotaCard() {
  const rows = wbQuotaRows(mock.accounts.workbuddy.active);
  const creditsTotal = rows.reduce((sum, row) => sum + Number(row.credits_total || 0), 0);
  const creditsCapacity = rows.reduce((sum, row) => sum + Number(row.credits_capacity || 0), 0);
  return {
    engine: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true,
    display_mode: 'credits', plan: '中国站', account: 'htw@example.com',
    account_count: rows.length,
    credits_total: creditsTotal,
    credits_capacity: creditsCapacity,
    credits_used: creditsCapacity - creditsTotal,
    credits_used_pct: Math.round((creditsCapacity - creditsTotal) / creditsCapacity * 100),
    windows: [],
    accounts_quotas: rows,
    checkin: rows[0].checkin,
  };
}

// 本地夹具服务器：静态资源 + 接口路由拦截
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  const send = (type, data) => {
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  };
  const json = obj => send('application/json; charset=utf-8', JSON.stringify(obj));

  // 页面入口：注入主题、错误收集与结果上报
  if (p === '/fixture/page') {
    const html = fs.readFileSync(path.join(STATIC_DIR, 'index.html'), 'utf8');
    const boot = '<script>' +
      'localStorage.setItem("tailai_theme",' + JSON.stringify(viewport.theme) + ');' +
      'localStorage.setItem("tailai_chat_width","full");' +
      'localStorage.setItem("tailai:onboarding:v1",JSON.stringify({status:"done"}));' +
      'window.__errs=[];window.__checks=[];' +
      'const __ce=console.error.bind(console);' +
      'console.error=(...a)=>{try{window.__errs.push("console.error: "+a.map(x=>typeof x==="string"?x:(()=>{try{return JSON.stringify(x)}catch(_){return String(x)}})()).join(" "))}catch(_){}__ce(...a)};' +
      'addEventListener("error",e=>{if(e&&e.message)window.__errs.push("error: "+e.message)});' +
      'addEventListener("unhandledrejection",e=>{window.__errs.push("unhandledrejection: "+String((e.reason&&(e.reason.stack||e.reason.message||e.reason))||e.reason))});' +
      'window.testReport=t=>fetch("/fixture/result",{method:"POST",body:t});' +
      '</script>';
    return send('text/html; charset=utf-8', html.replace('<head>', '<head>' + boot));
  }

  // 浏览器内场景运行结果
  if (p === '/fixture/result') {
    const text = await raw(req);
    if (reportResolve) { const done = reportResolve; reportResolve = null; done(text); }
    return json({ ok: true });
  }

  // 供页面断言服务端真实状态
  if (p === '/fixture/state') {
    return json({
      ui_prefs: mock.uiPrefs,
      accounts: mock.accounts,
      switchLog: mock.switchLog,
      prefLog: mock.prefLog,
    });
  }

  // 基础数据
  if (p === '/api/bootstrap') {
    return json({
      engines: mock.engines,
      engine_accounts: mock.accounts,
      threads: [],
      thread_history_enabled: true,
      workspaces: [{ id: 'demo', name: '测试项目', path: '/test/demo' }],
      exits: [{ id: 'oracle_sg', name: '新加坡直出', short_name: '新加坡直出', mode: 'direct', active: true, ok: true }],
      custom_providers: [],
      gateway_bindings: mock.gatewayBindings,
      default_account_meta: {},
      context_windows: {},
      ui_prefs: mock.uiPrefs,
    });
  }

  // 界面偏好：GET 返回完整偏好，POST 按引擎合并并删除空串锁键
  if (p === '/api/ui-prefs') {
    if (req.method === 'POST') {
      const body = await jsonBody(req);
      mock.prefLog.push(body);
      mergeUiPrefs(body);
    }
    return json({ ui_prefs: mock.uiPrefs });
  }

  // 引擎刷新：返回最新账号组，保证切号后活动账号不被覆盖
  if (p === '/api/engines/refresh') {
    return json({
      engines: mock.engines,
      engine_accounts: mock.accounts,
      gateway_bindings: mock.gatewayBindings,
      default_account_meta: {},
      custom_providers: [],
    });
  }

  // 子代理执行器清单
  if (p === '/api/subagents/harnesses') {
    return json({
      harnesses: mock.engines.map(row => ({
        id: row.id, name: row.name, installed: true, logged_in: true, default_exit: row.default_exit,
      })),
    });
  }

  // 账号组读取
  const accountMatch = /^\/api\/engine-accounts\/([^/]+)$/.exec(p);
  if (accountMatch) {
    const engine = decodeURIComponent(accountMatch[1]);
    const group = mock.accounts[engine];
    if (!group) return json({ active: '', items: [] });
    return json({ active: group.active, items: group.items, default_account_meta: {}, gateway_bindings: mock.gatewayBindings });
  }

  // 账号配额读取
  const quotaMatch = /^\/api\/engine-accounts\/([^/]+)\/quotas$/.exec(p);
  if (quotaMatch) {
    const engine = decodeURIComponent(quotaMatch[1]);
    const group = mock.accounts[engine];
    if (engine === 'workbuddy' && group) {
      return json({ ok: true, engine, active: group.active, items: group.items, accounts: wbQuotaRows(group.active), default_account_meta: {} });
    }
    return json({ ok: true, engine, active: group?.active || '', items: group?.items || [], accounts: [], default_account_meta: {} });
  }

  // 真实切号：更新活动账号，并按 lock 意图维护主账号锁
  const switchMatch = /^\/api\/engine-accounts\/([^/]+)\/switch$/.exec(p);
  if (switchMatch && req.method === 'POST') {
    const engine = decodeURIComponent(switchMatch[1]);
    const body = await jsonBody(req);
    mock.switchLog.push({ engine, body });
    const group = mock.accounts[engine];
    if (group && body.account && group.items.some(row => row.id === body.account)) group.active = body.account;
    if (typeof body.lock === 'boolean') {
      const locks = { ...(mock.uiPrefs.account_locks || {}) };
      if (body.lock && body.account) locks[engine] = body.account;
      else delete locks[engine];
      mock.uiPrefs.account_locks = locks;
    }
    return json({ ...(group || { active: '', items: [] }), ui_prefs: mock.uiPrefs });
  }

  // 用量汇总：WorkBuddy 多账号紧凑行与到期批次
  if (p === '/api/usage/summary') {
    return json({
      analytics: {
        days: 7,
        totals: { tokens: 0, cost_usd: 0, messages: 0, threads: 0, today_tokens: 0, cache_hit_pct: 0, turns: 0, cached_tokens: 0 },
        daily: [], by_engine: [], by_model: [],
      },
      quotas: [workbuddyQuotaCard()],
      custom_providers: [], gateways: [], exit_traffic: [],
    });
  }

  // AGY 配额查询兜底
  if (p === '/api/usage/agy-query') {
    return json({ ok: true, queried_model: '', quota: null });
  }

  // 待办
  if (p === '/api/inbox') return json({ items: [], counts: { all: 0, unread: 0, needs_confirm: 0, needs_review: 0 } });

  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }

  // 静态资源：app.js 末尾注入浏览器场景
  if (p.startsWith('/static/')) {
    const file = path.resolve(STATIC_DIR, p.slice('/static/'.length));
    if (!file.startsWith(STATIC_DIR + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    if (p === '/static/app.js') {
      let js = fs.readFileSync(file, 'utf8');
      const boot = '  init().then(() => (' + scenario.toString() + ')(' + JSON.stringify(viewport) + ')).then(' +
        'r => window.testReport(JSON.stringify({ok:true, checks:(r&&r.checks)||window.__checks, errs:window.__errs})), ' +
        'e => window.testReport(JSON.stringify({ok:false, error:(e&&(e.stack||e.message))||String(e), checks:window.__checks, errs:window.__errs})));';
      // 用函数式替换，避免替换串中的 $ / $$ 被 String.replace 当成转义序列（否则 const $$ 会被折叠成 const $）
      js = js.includes('  init();') ? js.replace('  init();', () => boot) : js.replace(/\binit\(\);/g, () => boot);
      return send(MIME['.js'], js);
    }
    return send(MIME[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file));
  }

  if (p.startsWith('/api/')) return json({});
  res.writeHead(404); res.end();
});

// WebSocket 握手：/ws/events 与 /ws/threads/* 按通道登记连接，保证前端事件总线正常建连
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
  const bucket = req.url.startsWith('/ws/events') ? eventSockets : threadSockets;
  bucket.add(socket);
  const drop = () => { eventSockets.delete(socket); threadSockets.delete(socket); };
  socket.on('close', drop);
  socket.on('error', drop);
  socket.on('data', () => {});
});

// 浏览器内主场景：逐项真实点击并断言，任何失败都会抛出中文原因
async function scenario(vp) {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
    window.__checks.push(message);
  };
  const waitFor = async (fn, message, timeout = 8000) => {
    const started = Date.now();
    for (;;) {
      try { if (await fn()) return; } catch (_) {}
      if (Date.now() - started > timeout) throw new Error('等待超时：' + message);
      await pause(50);
    }
  };
  const text = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const rect = el => el.getBoundingClientRect();
  const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  // 折叠 <details> 的后代在 Chromium 中不会被绘制，但布局盒仍在；必须按真实可见性排除，避免把隐藏按钮算进重叠检测
  const hiddenInClosedDetails = el => {
    for (let box = el.parentElement?.closest('details'); box; box = box.parentElement?.closest('details')) {
      if (box.open) continue;
      const summary = el.closest('summary');
      if (!summary || summary.parentElement !== box) return true;
    }
    return false;
  };
  // 统一浮层使用独立滚动区，固定页脚之下被父容器裁掉的布局盒没有点击区域。
  const clippedRect = el => {
    const r=rect(el);
    let left=Math.max(0,r.left),top=Math.max(0,r.top);
    let right=Math.min(innerWidth,r.right),bottom=Math.min(innerHeight,r.bottom);
    for(let parent=el.parentElement;parent && parent!==document.body;parent=parent.parentElement){
      const style=getComputedStyle(parent),box=parent.getBoundingClientRect();
      if(/auto|scroll|hidden|clip/.test(style.overflowX)){left=Math.max(left,box.left);right=Math.min(right,box.right);}
      if(/auto|scroll|hidden|clip/.test(style.overflowY)){top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);}
    }
    return {left,top,right,bottom,width:Math.max(0,right-left),height:Math.max(0,bottom-top)};
  };
  const visibleButtons = root => {
    const scope = root === document.body ? $$('button') : $$('button').filter(el => root.contains(el));
    return scope.filter(el => {
      if (hiddenInClosedDetails(el)) return false;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 &&
        r.width > 1 && r.height > 1 && r.right > 1 && r.left < innerWidth - 1 && r.bottom > 1 && r.top < innerHeight - 1;
    });
  };
  const noOverflow = (el, message) => {
    check(Boolean(el), message + '（元素存在）');
    check(el.scrollWidth <= el.clientWidth + 1, message);
  };
  const buttonsNoOverlap = (root, message) => {
    const list = visibleButtons(root);
    const brief = el => {
      const r = rect(el);
      const box = el.closest('details');
      return (el.id || text(el).slice(0, 12)) + '[' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + '×' + Math.round(r.height) + ']'
        + (box ? '(details open=' + box.open + ')' : '');
    };
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (overlaps(clippedRect(list[i]), clippedRect(list[j]))) {
          throw new Error(message + '：' + brief(list[i]) + ' 与 ' + brief(list[j]) + ' 点击区重叠');
        }
      }
    }
    check(true, message);
  };
  const serverState = async () => (await fetch('/fixture/state', { cache: 'no-store' })).json();

  // 0. 初始化与触屏模拟
  await waitFor(() => $('#modelChipBtn') && state.engines.length === 4, '应用初始化完成');
  check(state.selectedEngine === 'agy', '主审引擎初始为 agy');
  if (vp.touch) check(navigator.maxTouchPoints > 0, '触屏视口已启用触摸模拟');

  // 1. 选模型浮层：多账号引擎默认收起一行，展开后可锁定/切号/恢复自动
  $('#modelChipBtn').click();
  await waitFor(() => !$('#modelPopover').hidden && $('#modelPopover .model-tabs'), '选模型浮层打开');

  const assertCollapsedBar = async (engine, activeLabel) => {
    const tab = $('#modelPopover').querySelector('[data-model-tab="' + engine + '"]');
    check(Boolean(tab), engine + ' 应出现在选模型页签');
    tab.click();
    await waitFor(() => text($('#modelPopover .cli-account-bar')).includes(activeLabel), engine + ' 账号条显示当前 ' + activeLabel);
    const bars = $$('#modelPopover .cli-account-bar');
    check(bars.length === 1, engine + ' 默认只显示 1 行账号状态条');
    check(!$('#modelPopover .cli-account-choices'), engine + ' 默认收起账号按钮排');
    check(text(bars[0]).startsWith('账号：自动 · 当前'), engine + ' 默认处于自动选号态');
    check(Boolean(bars[0].querySelector('[data-account-picker-toggle="model-account"]')), engine + ' 提供锁定入口');
    check(!bars[0].classList.contains('is-locked'), engine + ' 默认不是锁定态');
  };

  const expandModelChoices = async engine => {
    const bar = $('#modelPopover .cli-account-bar');
    check(Boolean(bar), engine + ' 账号状态条存在');
    bar.querySelector('[data-account-picker-toggle="model-account"]').click();
    await waitFor(() => $('#modelPopover .cli-account-choices'), engine + ' 展开账号按钮排');
    const choices = $('#modelPopover .cli-account-choices');
    check(Boolean(choices.querySelector('[data-model-account="__auto__"]')), engine + ' 展开后含自动（推荐）');
    check(text(choices.querySelector('[data-model-account="__auto__"]')) === '自动（推荐）', engine + ' 自动按钮文案正确');
    noOverflow($('#modelPopover'), engine + ' 展开态浮层无横向溢出');
    noOverflow(choices, engine + ' 展开态按钮排无横向溢出');
    buttonsNoOverlap($('#modelPopover'), engine + ' 展开态按钮点击区无重叠');
    return choices;
  };

  const lockCurrentModelAccount = async (engine, accountId, accountLabel) => {
    await expandModelChoices(engine);
    const before = (await serverState()).switchLog.length;
    $('#modelPopover').querySelector('[data-model-account="' + accountId + '"]').click();
    await waitFor(() => !$('#modelPopover .cli-account-choices'), engine + ' 锁定当前号后自动收起');
    await waitFor(() => $('#modelPopover .cli-account-bar')?.classList.contains('is-locked'), engine + ' 状态条进入锁定态');
    const bar = $('#modelPopover .cli-account-bar');
    check(text(bar).includes('已锁定 · ' + accountLabel), engine + ' 状态条显示已锁定 · ' + accountLabel);
    check(text(bar.querySelector('[data-account-picker-toggle="model-account"]')) === '更换', engine + ' 锁定态按钮为更换');
    check(Boolean(bar.querySelector('[data-account-unlock="model-account"]')), engine + ' 锁定态提供恢复自动');
    await pause(450);
    const after = await serverState();
    check(after.switchLog.length === before, engine + ' 锁定当前活跃号不触发切号请求');
    check(after.ui_prefs.account_locks[engine] === accountId, engine + ' 锁定当前活跃号已写入锁偏好');
  };

  const switchAndLockModelAccount = async (engine, accountId, accountLabel) => {
    $('#modelPopover .cli-account-bar [data-account-picker-toggle="model-account"]').click();
    await waitFor(() => $('#modelPopover .cli-account-choices'), engine + ' 更换时展开账号按钮排');
    const target = $('#modelPopover').querySelector('[data-model-account="' + accountId + '"]');
    check(Boolean(target), engine + ' 展开后含目标账号按钮');
    target.click();
    await waitFor(async () => {
      const data = await serverState();
      return data.switchLog.some(item => item.engine === engine && item.body.account === accountId && item.body.lock === true);
    }, engine + ' 切号请求携带 lock=true');
    await waitFor(() => {
      const bar = $('#modelPopover .cli-account-bar');
      return bar?.classList.contains('is-locked') && text(bar).includes('已锁定 · ' + accountLabel);
    }, engine + ' 切号后状态条更新为 ' + accountLabel);
    await waitFor(async () => {
      const data = await serverState();
      return data.accounts[engine].active === accountId && data.ui_prefs.account_locks[engine] === accountId;
    }, engine + ' 服务端活动账号与锁偏好同步');
    check(!$('#modelPopover .cli-account-choices'), engine + ' 切号后自动收起');
    check(text($('#modelPopover .cli-account-bar')).includes(accountLabel), engine + ' 锁定账号名更新');
  };

  const unlockModelAccount = async (engine, expectedActiveLabel) => {
    const button = $('#modelPopover .cli-account-bar [data-account-unlock="model-account"]');
    check(Boolean(button), engine + ' 锁定态提供恢复自动按钮');
    button.click();
    await waitFor(() => {
      const bar = $('#modelPopover .cli-account-bar');
      return bar && !bar.classList.contains('is-locked');
    }, engine + ' 恢复自动后退出锁定态');
    const bar = $('#modelPopover .cli-account-bar');
    check(text(bar).includes('账号：自动 · 当前 ' + expectedActiveLabel), engine + ' 恢复自动后状态条回到自动态');
    check(!$('#modelPopover .cli-account-choices'), engine + ' 恢复自动后按钮排保持收起');
    await waitFor(async () => {
      const data = await serverState();
      return !data.ui_prefs.account_locks[engine];
    }, engine + ' 恢复自动已删除锁键');
  };

  // workbuddy：默认收起 → 锁定当前号 → 换号并锁定 → 恢复自动
  await assertCollapsedBar('workbuddy', 'htw');
  await lockCurrentModelAccount('workbuddy', 'default', 'htw');
  await switchAndLockModelAccount('workbuddy', 'wb_ghx', 'ghx');
  await unlockModelAccount('workbuddy', 'ghx');

  // agy：锁定当前 main，保留给子代理同引擎测试使用
  await assertCollapsedBar('agy', '5x');
  await lockCurrentModelAccount('agy', 'main', '5x');

  // codex：默认收起，展开含网关 · Key 账号，锁定当前号后恢复自动
  await assertCollapsedBar('codex', '默认账号');
  await expandModelChoices('codex');
  check(
    $$('#modelPopover [data-model-account]').some(button => text(button).includes('绑定渠道 · Key')),
    'codex 网关账号按钮显示 · Key 标记'
  );
  $('#modelPopover').querySelector('[data-model-account="default"]').click();
  await waitFor(() => !$('#modelPopover .cli-account-choices'), 'codex 锁定当前号后自动收起');
  await waitFor(() => $('#modelPopover .cli-account-bar')?.classList.contains('is-locked'), 'codex 状态条进入锁定态');
  await pause(450);
  check((await serverState()).ui_prefs.account_locks.codex === 'default', 'codex 锁定当前活跃号已写入锁偏好');
  await unlockModelAccount('codex', '默认账号');

  // claude：单账号普通官方引擎不渲染账号状态条
  $('#modelPopover').querySelector('[data-model-tab="claude"]').click();
  await waitFor(() => text($('#modelPopover')).includes('Claude'), 'claude 页签切换完成');
  await pause(80);
  check(!$('#modelPopover .cli-account-bar'), 'claude 单账号官方引擎不渲染账号状态条');
  check(!$('#modelPopover .cli-account-choices'), 'claude 单账号官方引擎不渲染账号按钮排');
  noOverflow($('#modelPopover'), 'claude 页签无横向溢出');
  $('#modelChipBtn').click();
  await waitFor(() => $('#modelPopover').hidden, '关闭选模型浮层');

  // 2. 子代理浮层：进入执行子代理页签默认直接外露账号胶囊，锁定/恢复自动后仍保持外露
  $('#modeChipBtn').click();
  await waitFor(() => !$('#modelPopover').hidden, '子代理浮层打开');
  $('#modelPopover').querySelector('[data-mode="delegate"]').click();
  await waitFor(() => $('#modelPopover').dataset.popoverTab==='subagent', '主审子做展开子代理配置');
  await waitFor(() => $('#modelPopover .cli-account-bar'), '子代理账号条出现');

  check(subagentOptions().default_subagent === 'workbuddy', '默认子代理为 workbuddy');
  check(text($('#modelPopover .cli-account-bar')).startsWith('账号：自动 · 当前'), '子代理默认自动选号');
  check(Boolean($('#modelPopover .cli-account-choices')), '子代理默认直接外露账号按钮排');
  {
    const opt = subagentOptions();
    check(opt.default_subagent_account === '' && opt.default_subagent_account_locked === false, '子代理自动态不写账号与锁');
  }
  check(!['htw', 'zs', 'ghx'].some(name => text($('#modeChipText')).includes(name)), '子代理胶囊不展示自动账号名');
  {
    const auto = $('#modelPopover [data-subagent-account="__auto__"]');
    check(Boolean(auto) && text(auto) === '自动（推荐）' && auto.getAttribute('aria-pressed') === 'true', '子代理默认外露自动（推荐）并选中');
    check(Boolean($('#modelPopover [data-subagent-account="wb_zs"]')) && Boolean($('#modelPopover [data-subagent-account="wb_ghx"]')), '子代理默认外露全部具体账号');
    const toggle = $('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]');
    check(text(toggle) === '收起' && toggle.getAttribute('aria-expanded') === 'true', '子代理展开态按钮显示收起且 aria-expanded 为 true');
  }
  noOverflow($('#modelPopover'), '子代理默认展开态浮层无横向溢出');
  buttonsNoOverlap($('#modelPopover'), '子代理默认展开态按钮点击区无重叠');

  // 后台状态快照刷新重绘浮层时不得丢失 subagent 页签展开态
  modeMenu.snapshot = '__stale_background_refresh__';
  applyGatewayResult({}, { clearUsage: false });
  await waitFor(() => $('#modelPopover .cli-account-choices') && modeMenu.accountPickerOpen === true, '后台刷新重绘后保持账号按钮排展开');

  // 点击「收起」折叠，再点击「锁定」重新展开
  $('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]').click();
  await waitFor(() => !$('#modelPopover .cli-account-choices'), '子代理点击收起折叠账号按钮排');
  check(text($('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]')) === '锁定' &&
    $('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]').getAttribute('aria-expanded') === 'false', '子代理折叠态恢复锁定文案');
  $('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]').click();
  await waitFor(() => $('#modelPopover .cli-account-choices'), '子代理再次点击锁定展开账号按钮排');

  $('#modelPopover').querySelector('[data-subagent-account="wb_zs"]').click();
  await waitFor(() => $('#modelPopover .cli-account-bar')?.classList.contains('is-locked'), '子代理状态条进入锁定态');
  await waitFor(() => $('#modelPopover .cli-account-choices'), '子代理锁定后账号按钮排保持外露');
  check(text($('#modelPopover .cli-account-bar')).includes('已锁定 · zs'), '子代理状态条显示已锁定 · zs');
  check($('#modelPopover [data-subagent-account="wb_zs"]').getAttribute('aria-pressed') === 'true', '子代理锁定后对应账号胶囊高亮');
  await waitFor(() => text($('#modeChipText')).includes('锁:'), '子代理胶囊出现锁标记');
  {
    const opt = subagentOptions();
    check(opt.default_subagent_account === 'wb_zs' && opt.default_subagent_account_locked === true, '子代理锁定态选项正确');
  }
  await waitFor(async () => {
    const data = await serverState();
    return data.ui_prefs.subagent_account_locks.workbuddy === 'wb_zs';
  }, '子代理锁偏好落盘');
  noOverflow($('#modelPopover'), '子代理锁定外露态浮层无横向溢出');
  buttonsNoOverlap($('#modelPopover'), '子代理锁定外露态按钮点击区无重叠');

  $('#modelPopover [data-account-unlock="subagent-account"]').click();
  await waitFor(() => !$('#modelPopover .cli-account-bar')?.classList.contains('is-locked'), '子代理恢复自动退出锁定态');
  await waitFor(() => {
    const opt = subagentOptions();
    return opt.default_subagent_account === '' && opt.default_subagent_account_locked === false;
  }, '子代理恢复自动选项清空');
  await waitFor(() => $('#modelPopover .cli-account-choices') && $('#modelPopover [data-subagent-account="__auto__"]')?.getAttribute('aria-pressed') === 'true', '子代理恢复自动后账号按钮排保持外露');
  check(!text($('#modeChipText')).includes('锁:'), '子代理胶囊移除锁标记');
  await waitFor(async () => {
    const data = await serverState();
    return !data.ui_prefs.subagent_account_locks.workbuddy;
  }, '子代理锁键已删除');

  // 同引擎分号：跟随主锁默认外露，折叠态显示「单独锁定」，单独锁 other 不改主号与主锁
  $('#modelPopover').querySelector('[data-harness="agy"]').click();
  await waitFor(() => text($('#modelPopover .cli-account-bar')).includes('跟随主模型锁定'), '同引擎子代理显示跟随主模型锁定');
  {
    const bar = $('#modelPopover .cli-account-bar');
    check(text(bar).includes('5x'), '同引擎跟随主锁显示主号 5x');
    check(Boolean($('#modelPopover .cli-account-choices')), '同引擎子代理默认保持账号按钮排外露');
    check(text(bar.querySelector('[data-account-picker-toggle="subagent-account"]')) === '收起', '同引擎外露态按钮显示收起');
    check(!bar.querySelector('[data-account-unlock="subagent-account"]'), '同引擎跟随态不出现恢复自动，避免误伤主锁');
    bar.querySelector('[data-account-picker-toggle="subagent-account"]').click();
    await waitFor(() => !$('#modelPopover .cli-account-choices'), '同引擎点击收起折叠账号按钮排');
    check(text($('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]')) === '单独锁定', '同引擎折叠态提供单独锁定按钮');
    $('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]').click();
    await waitFor(() => $('#modelPopover .cli-account-choices'), '同引擎再次展开账号按钮排');
  }
  $('#modelPopover').querySelector('[data-subagent-account="other"]').click();
  await waitFor(() => {
    const bar = $('#modelPopover .cli-account-bar');
    return bar?.classList.contains('is-locked') && text(bar).includes('已锁定 · 20X');
  }, '同引擎单独锁定 other');
  await waitFor(() => $('#modelPopover .cli-account-choices') && text($('#modeChipText')).includes('锁:20X'), '同引擎单独锁定后保持账号按钮排外露');
  await pause(500);
  {
    const data = await serverState();
    check(data.accounts.agy.active === 'main', '同引擎单独锁定不改主审全局活动账号');
    check(data.ui_prefs.account_locks.agy === 'main', '同引擎单独锁定不改主审主锁');
    check(data.ui_prefs.subagent_account_locks.agy === 'other', '同引擎单独锁定写入子代理锁');
    check(data.switchLog.filter(item => item.engine === 'agy').length === 0, '同引擎单独锁定不发切号请求');
  }

  // 恢复自动后回到跟随主锁，且主锁保持不变
  $('#modelPopover [data-account-unlock="subagent-account"]').click();
  await waitFor(() => text($('#modelPopover .cli-account-bar')).includes('跟随主模型锁定'), '同引擎恢复自动后回到跟随主锁');
  await waitFor(() => $('#modelPopover .cli-account-choices'), '同引擎恢复自动后账号按钮排保持外露');
  await waitFor(async () => {
    const data = await serverState();
    return !data.ui_prefs.subagent_account_locks.agy;
  }, '同引擎子代理锁已删除');
  check((await serverState()).ui_prefs.account_locks.agy === 'main', '子代理解锁不影响主锁');

  // 仅本会话作用域：切换后保持外露，锁定与恢复自动只写会话覆盖，不污染全局默认 uiPrefs
  await pause(500);
  const globalSnapshot = JSON.stringify((await serverState()).ui_prefs);
  $('#modelPopover').querySelector('[data-subagent-scope="thread"]').click();
  await waitFor(() => $('#modelPopover').querySelector('[data-subagent-scope="thread"]')?.getAttribute('aria-pressed') === 'true', '切到仅本会话作用域');
  await waitFor(() => $('#modelPopover .cli-account-choices'), '切换作用域后账号按钮排保持外露');
  $('#modelPopover').querySelector('[data-subagent-account="other"]').click();
  await waitFor(() => text($('#modeChipText')).includes('锁:20X'), '本会话锁定 other 生效');
  await waitFor(() => $('#modelPopover .cli-account-choices'), '本会话锁定后账号按钮排保持外露');
  await pause(500);
  check(JSON.stringify((await serverState()).ui_prefs) === globalSnapshot, '仅本会话锁定不污染全局默认 uiPrefs');
  $('#modelPopover [data-account-unlock="subagent-account"]').click();
  await waitFor(() => {
    const opt = subagentOptions();
    return opt.default_subagent_account === '' && opt.default_subagent_account_locked === false;
  }, '本会话恢复自动选项清空');
  check(!text($('#modeChipText')).includes('锁:'), '本会话恢复自动后胶囊无锁标记');
  await waitFor(() => $('#modelPopover .cli-account-choices'), '本会话恢复自动后账号按钮排保持外露');
  await pause(500);
  check(JSON.stringify((await serverState()).ui_prefs) === globalSnapshot, '仅本会话恢复自动不污染全局默认 uiPrefs');

  // 3. 设置页「模型与账号 → 账号管理」：已锁定徽标与解锁按钮
  $('#modelChipBtn').click();
  await waitFor(() => !$('#modelPopover').hidden, '再次打开选模型浮层');
  $('#modelPopover').querySelector('[data-model-tab="workbuddy"]').click();
  await waitFor(() => $('#modelPopover .cli-account-bar'), 'workbuddy 账号条出现');
  $('#modelPopover .cli-account-bar [data-account-picker-toggle="model-account"]').click();
  await waitFor(() => $('#modelPopover .cli-account-choices'), 'workbuddy 展开账号按钮排');
  $('#modelPopover').querySelector('[data-model-account="wb_zs"]').click();
  await waitFor(() => $('#modelPopover .cli-account-bar')?.classList.contains('is-locked'), 'workbuddy 锁定 wb_zs');
  await waitFor(async () => {
    const data = await serverState();
    return data.ui_prefs.account_locks.workbuddy === 'wb_zs';
  }, 'workbuddy 锁偏好落盘');
  $('#modelChipBtn').click();
  await waitFor(() => $('#modelPopover').hidden, '关闭选模型浮层');

  $('#sideSettingsBtn').click();
  await waitFor(() => !$('#sheetOverlay').hidden && $('#settingsPane'), '设置页打开');
  // 设置页签按钮在 #sheetPanel 的左侧导航里，#settingsPane 只承载当前页内容
  const authTab = $('#sheetPanel')?.querySelector('[data-settings-tab="auth"]');
  check(Boolean(authTab), '设置页提供「模型与账号」页签');
  authTab.click();
  await waitFor(() => $('#settingsPane')?.dataset.tab === 'auth', '切到模型与账号页签');
  const manageButton = $('#settingsPane').querySelector('[data-manage-accounts="workbuddy"]');
  check(Boolean(manageButton), '模型与账号页存在 workbuddy 账号管理入口');
  manageButton.click();
  await waitFor(() => $('#accountPanel')?.dataset.engine === 'workbuddy', '进入 workbuddy 账号管理');
  // 账号配额是异步拉取的，返回后会整体重绘账号行；先等到期批次渲染出来，确保后续取到的是重绘后的最新节点
  await waitFor(() => $('#accountPanel .credit-expiries'), '账号管理展示多账号积分到期批次');
  await waitFor(() => $('#accountPanel .acct-lock-badge'), '账号管理显示已锁定徽标');
  {
    const badge = $('#accountPanel .acct-lock-badge');
    check(text(badge) === '已锁定', '账号管理徽标文案为已锁定');
    const unlockButton = $('#accountPanel [data-account-action="unlock"]');
    check(Boolean(unlockButton), '账号管理提供解锁按钮');
    check(text(unlockButton) === '解锁', '解锁按钮文案正确');
    const lockedRow = badge.closest('.option-row');
    check(lockedRow && text(lockedRow).includes('zs'), '已锁定徽标位于 zs 账号行');
    check(text($('#accountPanel')).includes('最近到期'), '账号管理到期批次文案正确');
    // 点击前在同一同步任务内重新查询按钮：若期间又发生异步重绘，缓存的旧节点已脱离文档，点它会空点
    const liveUnlock = $('#accountPanel [data-account-action="unlock"]');
    check(Boolean(liveUnlock), '重绘后解锁按钮仍存在');
    liveUnlock.click();
    await waitFor(() => !$('#accountPanel .acct-lock-badge'), '点击解锁后徽标立即消失');
    await waitFor(() => !$('#accountPanel [data-account-action="unlock"]'), '点击解锁后解锁按钮立即消失');
  }
  await waitFor(async () => {
    const data = await serverState();
    return !data.ui_prefs.account_locks.workbuddy;
  }, '账号管理解锁后主锁清空');
  check(!state.uiPrefs.account_locks.workbuddy, '前端锁偏好已清空 workbuddy');
  $('#sheetCloseBtn').click();
  await waitFor(() => $('#sheetOverlay').hidden, '关闭设置页');

  // 4. 用量页多账号紧凑行：已锁定徽标、当前使用、到期胶囊互不重叠
  $('#modelChipBtn').click();
  await waitFor(() => !$('#modelPopover').hidden, '打开选模型浮层准备用量验收');
  $('#modelPopover').querySelector('[data-model-tab="workbuddy"]').click();
  await waitFor(() => $('#modelPopover .cli-account-bar'), 'workbuddy 账号条出现');
  $('#modelPopover .cli-account-bar [data-account-picker-toggle="model-account"]').click();
  await waitFor(() => $('#modelPopover .cli-account-choices'), '展开 workbuddy 账号按钮排');
  $('#modelPopover').querySelector('[data-model-account="wb_ghx"]').click();
  await waitFor(async () => {
    const data = await serverState();
    return data.accounts.workbuddy.active === 'wb_ghx' && data.ui_prefs.account_locks.workbuddy === 'wb_ghx';
  }, '切号并锁定 wb_ghx');
  await waitFor(() => $('#modelPopover .cli-account-bar')?.classList.contains('is-locked'), 'wb_ghx 锁定态');
  $('#modelChipBtn').click();
  await waitFor(() => $('#modelPopover').hidden, '关闭选模型浮层');

  $('#topUsageBtn').click();
  await waitFor(() => !$('#sheetOverlay').hidden && $('#sheetBody [data-account-locked-badge="1"]'), '用量页显示已锁定徽标', 10000);
  {
    const lockBadge = $('#sheetBody [data-account-locked-badge="1"]');
    check(text(lockBadge) === '已锁定', '用量页已锁定徽标文案正确');
    const item = lockBadge.closest('.multi-acct-item');
    check(Boolean(item), '已锁定徽标位于多账号紧凑行');
    check(text(item).includes('ghx'), '已锁定行对应 ghx 账号');
    const activeBadge = item.querySelector('.subtle-tag.is-ok');
    check(activeBadge && text(activeBadge) === '当前使用', '已锁定行同时显示当前使用');
    const expiry = item.querySelector('.multi-acct-expiry-pill');
    // 用量页精简后不强制渲染到期胶囊；若当前版本仍渲染则一并校验不重叠。
    check(!overlaps(rect(lockBadge), rect(activeBadge)), '已锁定与当前使用不重叠');
    if (expiry) {
      check(!overlaps(rect(lockBadge), rect(expiry)), '已锁定与到期胶囊不重叠');
      check(!overlaps(rect(activeBadge), rect(expiry)), '当前使用与到期胶囊不重叠');
    }
    const quotaBox = $('#sheetBody [data-multi-acct-engine="workbuddy"]');
    check(Boolean(quotaBox), '用量页存在 workbuddy 多账号紧凑区');
    noOverflow(quotaBox, '多账号紧凑区无横向溢出');
    noOverflow(item, '已锁定紧凑行无横向溢出');
    buttonsNoOverlap(item, '已锁定紧凑行按钮点击区无重叠');
    noOverflow($('#sheetBody'), '用量页面板无横向溢出');
    buttonsNoOverlap($('#sheetBody'), '用量页按钮点击区无重叠');
  }
  $('#sheetCloseBtn').click();
  await waitFor(() => $('#sheetOverlay').hidden, '关闭用量页');

  // 5. 严格布局门禁：零横向溢出、零按钮重叠、触屏输入框字号不小于 16px、零脚本错误
  check(document.documentElement.scrollWidth <= window.innerWidth + 1, '页面根节点无横向溢出');
  check(document.body.scrollWidth <= window.innerWidth + 1, '页面主体无横向溢出');
  buttonsNoOverlap(document.body, '全页可见按钮点击区无重叠');
  if (vp.touch) {
    const textTypes = new Set(['text', 'search', 'url', 'password', 'email', 'number', 'tel']);
    const fields = $$('input,textarea').filter(el => {
      if (el.tagName !== 'TEXTAREA' && !textTypes.has(String(el.type || 'text').toLowerCase())) return false;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' &&
        r.width > 1 && r.height > 1 && r.right > 1 && r.left < innerWidth - 1;
    });
    for (const field of fields) {
      const size = parseFloat(getComputedStyle(field).fontSize);
      check(size >= 16, '触屏可见输入框字号不小于 16px（' + (field.id || field.className || field.tagName) + ' 为 ' + size + 'px）');
    }
  }
  check(window.__errs.length === 0, '零页面错误与 console.error：' + window.__errs.join(' | '));
  return { checks: window.__checks };
}

// 读取 Chromium 调试端口文件
async function waitDevToolsPort(profile, timeout = 12000) {
  const started = Date.now();
  for (;;) {
    const value = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
    if (value) return value.trim().split('\n');
    if (Date.now() - started > timeout) throw new Error('Chromium 调试端口未就绪');
    await sleep(80);
  }
}

// 单个视口：启动独立 Chromium，设置设备指标与触摸，等待页面内场景上报
async function runViewport(vp, binary, origin) {
  viewport = vp;
  mock = createMock();
  const profile = fs.mkdtempSync('/tmp/aml-' + vp.width + 'x' + vp.height + '-');
  let child = null;
  let cdp = null;
  const consoleErrors = [];
  const started = Date.now();
  try {
    child = spawn(binary, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--mute-audio',
      '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: 'ignore' });
    const [port, wsPath] = await waitDevToolsPort(profile);
    cdp = new WebSocket('ws://127.0.0.1:' + port + wsPath);
    await new Promise((resolve, reject) => {
      cdp.addEventListener('open', resolve);
      cdp.addEventListener('error', reject);
    });

    let seq = 0;
    const pending = new Map();
    cdp.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        pending.get(message.id)?.(message);
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params?.exceptionDetails;
        consoleErrors.push(details?.exception?.description || details?.text || '未捕获异常');
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
        consoleErrors.push((message.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' '));
      }
    });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('调试命令超时：' + method));
      }, 12000);
      pending.set(id, message => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error) reject(new Error(method + ': ' + message.error.message));
        else resolve(message.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const session = (method, params) => send(method, params, sessionId);
    await session('Page.enable');
    await session('Runtime.enable');
    await session('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.touch ? 2 : 1,
      mobile: vp.touch,
    });
    await session('Emulation.setTouchEmulationEnabled', {
      enabled: vp.touch,
      maxTouchPoints: vp.touch ? 5 : 1,
    });

    const reported = new Promise(resolve => { reportResolve = resolve; });
    // 单个视口只等 20 秒：超时立即导出页面诊断，避免卡满整轮 180 秒
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(async () => {
        let diag = '未取得诊断';
        try {
          const evaluated = await session('Runtime.evaluate', {
            expression: 'JSON.stringify({ready:document.readyState,href:location.href,'
              + 'errs:(window.__errs||[]).slice(0,5),checks:(window.__checks||[]).slice(-5),'
              + 'hasState:typeof state!=="undefined",'
              + 'engineCount:(typeof state!=="undefined"&&state.engines)?state.engines.length:-1})',
            returnByValue: true,
          });
          diag = evaluated?.result?.value || diag;
        } catch (error) { diag = '诊断失败：' + (error.message || error); }
        reject(new Error('20 秒内未收到浏览器结果；页面诊断=' + diag
          + (consoleErrors.length ? '；控制台错误=' + consoleErrors.join(' | ') : '')));
      }, 20000);
    });
    await session('Page.navigate', { url: origin + '/fixture/page' });
    const textResult = await Promise.race([reported, timeout]);
    clearTimeout(timer);
    reportResolve = null;

    let parsed;
    try { parsed = JSON.parse(textResult); } catch (_) { parsed = { ok: textResult === '通过', checks: [], error: textResult }; }
    if (parsed.ok && consoleErrors.length) {
      parsed.ok = false;
      parsed.error = '浏览器出现 console.error / 未捕获异常：' + consoleErrors.join(' | ');
    }
    if (parsed.ok) {
      console.log('通过  ' + vp.width + '×' + vp.height + ' ' + vp.label + ' · ' + (parsed.checks || []).length + ' 项断言');
      return { ok: true, checks: parsed.checks || [], elapsed: Date.now() - started };
    }
    console.log('失败  ' + vp.width + '×' + vp.height + ' ' + vp.label);
    // 失败时留存当前视口截图，便于核对夹具与真实 DOM 的差异
    try {
      const shot = await session('Page.captureScreenshot', { format: 'png' });
      const shotPath = '/tmp/aml-fail-' + vp.width + 'x' + vp.height + '.png';
      if (shot?.data) { fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64')); console.log('截图：' + shotPath); }
    } catch (_) {}
    if (parsed.error) console.log('原因：' + parsed.error);
    if (parsed.errs?.length) console.log('页面错误：' + parsed.errs.join(' | '));
    if (parsed.checks?.length) console.log('已通过断言：\n  - ' + parsed.checks.join('\n  - '));
    return { ok: false, error: parsed.error || '未知失败', checks: parsed.checks || [] };
  } finally {
    reportResolve = null;
    try { cdp?.close(); } catch (_) {}
    try { child?.kill('SIGKILL'); } catch (_) {}
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// 主流程：逐组视口启动浏览器并汇总结果
async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  let passed = 0;
  const failures = [];

  for (const vp of VIEWPORTS) {
    try {
      const result = await runViewport(vp, binary, origin);
      if (result.ok) passed += 1;
      else failures.push({ vp, error: result.error });
    } catch (error) {
      console.log('失败  ' + vp.width + '×' + vp.height + ' ' + vp.label + '\n' + (error.stack || error.message));
      failures.push({ vp, error: error.message });
    }
  }

  server.close();
  console.log('\n结果：' + passed + '/' + VIEWPORTS.length + ' 组视口通过');
  if (failures.length) {
    console.log('失败清单：');
    for (const failure of failures) {
      console.log('  - ' + failure.vp.width + '×' + failure.vp.height + ' ' + failure.vp.label + '：' + failure.error);
    }
  }
  process.exit(passed === VIEWPORTS.length ? 0 : 1);
}

main().catch(error => {
  console.error(error);
  server.close();
  process.exit(1);
});
