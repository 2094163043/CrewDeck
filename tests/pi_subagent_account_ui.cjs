'use strict';
// Pi 异构渠道账号端到端验收：真实 Chromium + 本地接口夹具，覆盖主模型/子代理直选账号与模型防串号。
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const USE_SRC = process.env.USE_SRC === '1';
const VIEWPORTS = [
  { width: 1440, height: 900, theme: 'light', touch: false, label: '桌面宽屏浅色' },
  { width: 1440, height: 900, theme: 'dark', touch: false, label: '桌面宽屏深色' },
  { width: 1024, height: 768, theme: 'light', touch: true, label: 'iPad 横屏' },
  { width: 768, height: 1024, theme: 'light', touch: true, label: 'iPad 竖屏' },
  { width: 390, height: 844, theme: 'light', touch: true, label: '手机窄屏' },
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
const eventSockets = new Set();
const threadSockets = new Set();

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function sendWsJson(socket, obj) {
  const data = Buffer.from(JSON.stringify(obj));
  const n = data.length;
  const head = n <= 125 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255]);
  try { socket.write(Buffer.concat([head, data])); } catch (_) {}
}
function broadcast(set, obj) { for (const socket of set) sendWsJson(socket, obj); }
function raw(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => resolve(body));
  });
}
async function jsonBody(req) {
  try { return JSON.parse((await raw(req)) || '{}'); } catch (_) { return {}; }
}

// 与 build_app_js.mjs 保持同一模块顺序；USE_SRC=1 时每次请求重新读取源码拼接，不依赖公共构建产物。
function sourceApp() {
  if (!USE_SRC) return fs.readFileSync(path.join(STATIC_DIR, 'app.js'), 'utf8');
  const build = fs.readFileSync(path.join(ROOT, 'scripts', 'build_app_js.mjs'), 'utf8');
  const block = /const modules\s*=\s*\[([\s\S]*?)\]\.map/.exec(build);
  if (!block) throw new Error('无法从 scripts/build_app_js.mjs 解析模块顺序');
  const modules = [...block[1].matchAll(/'([^']+)'/g)].map(match => match[1] + '.js');
  if (!modules.length) throw new Error('build_app_js.mjs 模块清单为空');
  const parts = modules.map(file => fs.readFileSync(path.join(STATIC_DIR, 'src', file), 'utf8'));
  return "(() => {\n  'use strict';\n" + parts.join('\n') + '\n})();\n';
}

function engineRows() {
  return [
    {
      id: 'pi', name: 'Pi Coding Agent', installed: true, logged_in: true, default_exit: 'oracle_sg',
      default_model: 'google-ai-ultra/gemini-4-carbon',
      efforts: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      preset_models: [
        { id: '', label: 'Pi 默认模型', tag: '可自定义', efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'google-ai-ultra/gemini-4-carbon', label: 'google-ai-ultra/gemini-4-carbon', tag: 'google-ai-ultra', efforts: ['', 'low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'google-ai-ultra/gemini-4-neon', label: 'google-ai-ultra/gemini-4-neon', tag: 'google-ai-ultra', efforts: ['', 'low', 'medium', 'high'] },
      ],
    },
    {
      id: 'agy', name: 'AGY (Gemini)', installed: true, logged_in: true, default_exit: 'oracle_sg',
      default_model: 'gemini-4-neon-high', efforts: [''],
      preset_models: [
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (low)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (high)' },
        { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (xhigh)' },
        { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (high)' },
      ],
    },
    {
      id: 'codex', name: 'Codex', installed: true, logged_in: true, default_exit: 'oracle_sg',
      default_model: 'gpt-5', efforts: ['', 'low', 'high', 'xhigh'],
      preset_models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['', 'low', 'high', 'xhigh'] }],
    },
  ];
}

function createMock() {
  return {
    engines: engineRows(),
    accounts: {
      pi: { active: 'default', items: [{ id: 'default', name: '默认账号' }, { id: 'acc_step_pi', name: 'STEP' }] },
      agy: { active: 'main', items: [{ id: 'main', name: '5x' }, { id: 'other', name: '20X' }] },
      codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    },
    gatewayBindings: {
      pi: {
        acc_step_pi: {
          name: 'STEP', provider_id: 'custom_step', provider_name: 'STEP', protocol: 'openai',
          model: 'step-5', models: ['step-5', 'step-5-preview'], default_exit: 'oracle_sg',
        },
      },
    },
    gatewayModelEfforts: {
      pi: {
        acc_step_pi: {
          'step-5': ['', 'low', 'medium', 'high', 'xhigh', 'max'],
          'step-5-preview': ['', 'low', 'medium', 'high'],
        },
      },
    },
    customProviders: [
      { id: 'custom_step', name: 'STEP', protocol: 'openai', default_model: 'step-5', models: ['step-5', 'step-5-preview'], has_key: true },
    ],
    uiPrefs: {
      last_engine: 'agy', last_model: 'gemini-4-neon-high', last_effort: '', last_permission_mode: 'auto', last_exit: 'oracle_sg',
      default_subagent: 'codex', default_subagent_model: 'gpt-5', default_subagent_effort: '', default_subagent_account: '',
      // 故意不写 Pi 锁表：验证旧偏好只有网关模型/账号引用时也能反查归属，不被默认账号承接。
      subagent_models: {
        codex: { model: 'gpt-5', effort: '', account: '' },
        pi: { model: 'tailai_gateway/step-5', effort: 'high', account: 'acc_step_pi' },
      },
      account_locks: {}, subagent_account_locks: {}, agy_native_orchestrator: false,
      subagent_escalate_effort: true, auto_switch_account: true, prefer_expiring_credits: true,
    },
    thread: {id:'fixture-main',preferred_engine:'pi',preferred_model:'tailai_gateway/step-5'},
    switchLog: [],
    prefLog: [],
  };
}

function mergeUiPrefs(patch) {
  for (const [key, value] of Object.entries(patch || {})) {
    if (['account_locks', 'subagent_account_locks', 'subagent_models', 'engine_models'].includes(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      const next = { ...(mock.uiPrefs[key] || {}) };
      for (const [entry, item] of Object.entries(value)) {
        if (['account_locks', 'subagent_account_locks'].includes(key) && (item === '' || item === null || item === undefined)) delete next[entry];
        else next[entry] = item;
      }
      mock.uiPrefs[key] = next;
    } else {
      mock.uiPrefs[key] = value;
    }
  }
}

function bootstrapPayload() {
  return {
    engines: mock.engines,
    engine_accounts: mock.accounts,
    gateway_bindings: mock.gatewayBindings,
    gateway_model_efforts: mock.gatewayModelEfforts,
    custom_providers: mock.customProviders,
    default_account_meta: {},
    context_windows: {},
    threads: [],
    thread_history_enabled: true,
    workspaces: [{ id: 'demo', name: '测试项目', path: '/test/demo' }],
    exits: [{ id: 'oracle_sg', name: '新加坡直出', short_name: '新加坡直出', mode: 'direct', active: true, ok: true }],
    ui_prefs: mock.uiPrefs,
    slash_capabilities: { compact: true, diff: true, native: true, discovery: true },
    subagent_runtime_defaults: { default_subagent_timeout: 300, delegate_review_rounds: 2, subagent_lock_wait_sec: 180, delegate_max_parallel: 4 },
    subagent_runtime_limits: { default_subagent_timeout: [60, 1800], delegate_review_rounds: [0, 10], subagent_lock_wait_sec: [30, 300], delegate_max_parallel: [1, 8] },
    model_metadata_overrides: {},
    model_pricing: {},
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  const send = (type, data) => {
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  };
  const json = obj => send('application/json; charset=utf-8', JSON.stringify(obj));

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
  if (p === '/fixture/result') {
    const text = await raw(req);
    if (reportResolve) { const done = reportResolve; reportResolve = null; done(text); }
    return json({ ok: true });
  }
  if (p === '/fixture/state') {
    return json({ ui_prefs: mock.uiPrefs, accounts: mock.accounts, switchLog: mock.switchLog, prefLog: mock.prefLog });
  }
  if (p === '/fixture/legacy') { mock.legacy=(await jsonBody(req)).enabled; return json({ok:true}); }
  if (p === '/api/threads/fixture-main') {
    if(req.method === 'PATCH'){
      const patch=await jsonBody(req);
      if(mock.legacy){delete patch.preferred_account_mode;delete patch.preferred_account;delete patch.subagent_override;}
      Object.assign(mock.thread,patch);
    }
    const thread={...mock.thread};
    if(mock.legacy){delete thread.preferred_account_mode;delete thread.preferred_account;delete thread.subagent_override;}
    return json({thread});
  }
  if (p === '/api/bootstrap') return json(bootstrapPayload());
  if (p === '/api/ui-prefs') {
    if (req.method === 'POST') {
      const body = await jsonBody(req);
      mock.prefLog.push(body);
      mergeUiPrefs(body);
    }
    return json({ ui_prefs: mock.uiPrefs });
  }
  if (p === '/api/engines/refresh') {
    return json({
      engines: mock.engines, engine_accounts: mock.accounts, gateway_bindings: mock.gatewayBindings,
      gateway_model_efforts: mock.gatewayModelEfforts, custom_providers: mock.customProviders, default_account_meta: {},
    });
  }
  if (p === '/api/subagents/harnesses') {
    return json({ harnesses: mock.engines.map(row => ({ id: row.id, name: row.name, installed: true, logged_in: true, default_exit: row.default_exit })) });
  }
  const accountMatch = /^\/api\/engine-accounts\/([^/]+)$/.exec(p);
  if (accountMatch) {
    const engine = decodeURIComponent(accountMatch[1]);
    const group = mock.accounts[engine] || { active: '', items: [] };
    return json({ ...group, default_account_meta: {}, gateway_bindings: mock.gatewayBindings });
  }
  const quotaMatch = /^\/api\/engine-accounts\/([^/]+)\/quotas$/.exec(p);
  if (quotaMatch) {
    const engine = decodeURIComponent(quotaMatch[1]);
    const group = mock.accounts[engine] || { active: '', items: [] };
    return json({ ok: true, engine, ...group, accounts: [], default_account_meta: {} });
  }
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
  if (p === '/api/usage/summary') {
    return json({
      analytics: { days: 7, totals: { tokens: 0, cost_usd: 0, messages: 0, threads: 0, today_tokens: 0, cache_hit_pct: 0, turns: 0, cached_tokens: 0 }, daily: [], by_engine: [], by_model: [] },
      quotas: mock.engines.map(row => ({ engine: row.id, name: row.name, installed: true, logged_in: true, windows: [] })),
      custom_providers: mock.customProviders, gateways: [], exit_traffic: [],
    });
  }
  if (p === '/api/inbox') return json({ items: [], counts: { all: 0, unread: 0, needs_confirm: 0, needs_review: 0 } });
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }

  if (p.startsWith('/static/')) {
    const file = path.resolve(STATIC_DIR, p.slice('/static/'.length));
    if (!file.startsWith(STATIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); return res.end();
    }
    if (p === '/static/app.js') {
      let js = sourceApp();
      if (!js.includes('  init();')) throw new Error('app.js 缺少 init(); 注入锚点');
      const boot = '  init().then(() => (' + scenario.toString() + ')(' + JSON.stringify(viewport) + ')).then(' +
        'r => window.testReport(JSON.stringify({ok:true, checks:(r&&r.checks)||window.__checks, errs:window.__errs})), ' +
        'e => window.testReport(JSON.stringify({ok:false, error:(e&&(e.stack||e.message))||String(e), checks:window.__checks, errs:window.__errs})));';
      js = js.replace('  init();', () => boot);
      return send(MIME['.js'], js);
    }
    return send(MIME[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file));
  }
  if (p.startsWith('/api/')) return json({});
  res.writeHead(404); res.end();
});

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

async function scenario(vp) {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => Array.from(document.querySelectorAll(selector));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
    window.__checks.push(message);
  };
  const waitFor = async (fn, message, timeout = 10000) => {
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
  const hiddenInClosedDetails = el => {
    for (let box = el.parentElement?.closest('details'); box; box = box.parentElement?.closest('details')) {
      if (box.open) continue;
      const summary = el.closest('summary');
      if (!summary || summary.parentElement !== box) return true;
    }
    return false;
  };
  const clippedRect = el => {
    const r = rect(el);
    let left = Math.max(0, r.left), top = Math.max(0, r.top);
    let right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const overflow = getComputedStyle(parent);
      if (!/auto|scroll|hidden|clip/.test(overflow.overflowX + overflow.overflowY)) continue;
      const box = parent.getBoundingClientRect();
      left = Math.max(left, box.left);
      top = Math.max(top, box.top);
      right = Math.min(right, box.right);
      bottom = Math.min(bottom, box.bottom);
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const visibleButtons = root => $$('button').filter(el => root.contains(el)).filter(el => {
    if (hiddenInClosedDetails(el)) return false;
    const r = rect(el), style = getComputedStyle(el);
    if (!(style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 &&
      r.width > 1 && r.height > 1)) return false;
    // getBoundingClientRect 不反映滚动容器的裁剪；只检查真实露在容器内的有效可见按钮。
    const c = clippedRect(el);
    return c.width > 1 && c.height > 1 && (r.left + r.width / 2) > c.left && (r.left + r.width / 2) < c.right &&
      (r.top + r.height / 2) > c.top && (r.top + r.height / 2) < c.bottom;
  });
  const noOverflow = (el, message) => {
    check(Boolean(el), message + '（元素存在）');
    check(el.scrollWidth <= el.clientWidth + 1, message);
  };
  const buttonsNoOverlap = (root, message) => {
    const list = visibleButtons(root);
    const rects = list.map(clippedRect);
    for (let i = 0; i < list.length; i += 1) {
      const a = rects[i];
      if (vp.touch && list[i].closest('.cli-account-choices')) check(rect(list[i]).height >= 24, '触屏账号按钮高度不小于 24px');
      if (vp.touch && list[i].hasAttribute('data-level')) check(rect(list[i]).height >= 24, '触屏思考深度按钮高度不小于 24px');
      const hit = document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2);
      check(Boolean(hit) && (hit === list[i] || list[i].contains(hit)), message + '：按钮「' + text(list[i]).slice(0, 20) + '」未被遮挡');
      for (let j = i + 1; j < list.length; j += 1) {
        if (overlaps(a, rects[j])) throw new Error(message + '：按钮点击区重叠');
      }
    }
    check(true, message);
  };
  const assertLayout = label => {
    check(document.documentElement.scrollWidth <= innerWidth + 1, label + '：页面无横向溢出');
    check(document.body.scrollWidth <= innerWidth + 1, label + '：主体无横向溢出');
    const pop = $('#modelPopover'), box = rect(pop);
    check(box.left >= -1 && box.right <= innerWidth + 1, label + '：浮层不超出视口');
    noOverflow(pop, label + '：浮层无横向溢出');
    noOverflow(pop.querySelector('.model-mode-body'), label + '：浮层正文无横向溢出');
    const choices = pop.querySelector('.cli-account-choices');
    if (choices) noOverflow(choices, label + '：账号按钮排无横向溢出');
    buttonsNoOverlap(pop, label + '：按钮无重叠遮挡');
  };
  const serverState = async () => (await fetch('/fixture/state', { cache: 'no-store' })).json();
  const waitServer = async (fn, message) => waitFor(async () => fn(await serverState()), message);
  const clickAccount = async (engine, account, attribute) => {
    const button = $('#modelPopover').querySelector(`[data-${attribute}="${account}"]`);
    check(Boolean(button), engine + ' 提供账号按钮 ' + account);
    button.click();
  };
  const clickDepth = level => {
    const index = modeMenu.group?.options.findIndex(opt => (opt.level || '') === level);
    check(index >= 0, '当前模型提供思考深度 ' + level);
    $('#modelPopover').querySelector(`[data-level="${index}"]`).click();
  };
  const clickModel = id => {
    const index = modeMenu.groups.findIndex(group => group.id === id || group.options.some(opt => opt.id === id));
    check(index >= 0, '当前账号目录提供模型 ' + id);
    $('#modelPopover').querySelector(`[data-model="${index}"]`).click();
  };
  const assertGatewayPersisted = async (label, effort = '') => {
    check(state.uiPrefs.default_subagent_account === 'acc_step_pi', label + '：前端默认子代理账号保持 STEP');
    check(state.uiPrefs.subagent_models.pi.account === 'acc_step_pi', label + '：前端模型条目账号保持 STEP');
    const opt = subagentOptions();
    check(opt.default_subagent_account === 'acc_step_pi', label + '：发送选项保持 STEP');
    if (effort) check(opt.default_subagent_effort === effort, label + '：思考深度为 ' + effort);
    await waitServer(data => data.ui_prefs.default_subagent_account === 'acc_step_pi' &&
      data.ui_prefs.subagent_models.pi.account === 'acc_step_pi' && (!effort || data.ui_prefs.default_subagent_effort === effort),
    label + '：服务端偏好保持 STEP');
  };

  await waitFor(() => $('#modelChipBtn') && state.engines.length === 3, '应用初始化完成');
  check(state.selectedEngine === 'agy', '主审引擎初始为 AGY');
  if (vp.theme === 'dark') check(document.documentElement.dataset.theme === 'dark', '深色主题已应用');
  if (vp.touch) check(navigator.maxTouchPoints > 0, '触屏视口已启用真实触摸模拟');

  // 1. 主审子做 -> 执行子代理 -> Pi：无需展开锁定即可直接看到两个渠道账号。
  $('#modeChipBtn').click();
  await waitFor(() => !$('#modelPopover').hidden, '模式浮层打开');
  $('#modelPopover').querySelector('[data-mode="delegate"]').click();
  await waitFor(() => $('#modelPopover').dataset.popoverTab === 'subagent' && $('#modelPopover .mode-subagent-content'), '执行子代理页签打开');
  $('#modelPopover').querySelector('[data-harness="pi"]').click();
  await waitFor(() => subagentOptions().default_subagent === 'pi' && $('#modelPopover .cli-account-choices'), 'Pi 子代理账号按钮排直接出现');

  {
    const choices = $('#modelPopover .cli-account-choices');
    const labels = $$('#modelPopover [data-subagent-account]').map(text);
    check(labels.length === 2 && labels.includes('默认账号') && labels.includes('STEP · Key'), 'Pi 直接显示默认账号与 STEP · Key');
    check(!$('#modelPopover [data-subagent-account="__auto__"]'), 'Pi 不提供跨供应商自动（推荐）');
    check(!text($('#modelPopover')).includes('自动（推荐）'), 'Pi 不展示误导性自动按钮文案');
    check(!$('#modelPopover [data-account-picker-toggle="subagent-account"]'), 'Pi 账号按钮不隐藏在锁定折叠入口后');
    check(text($('#modelPopover .cli-account-bar')).startsWith('渠道'), 'Pi 单行状态条明确标注渠道');
    check($('#modelPopover .cli-account-bar .model-depth-lbl')?.textContent === '渠道', 'Pi 渠道标签与思考条使用同风格类名');
    check($('#modelPopover .cli-account-bar').contains(choices), 'Pi 账号按钮排合并进单行状态条');
    check($('#modelPopover [data-subagent-account="acc_step_pi"]').getAttribute('aria-pressed') === 'true', '旧网关模型反查后 STEP 为当前账号');
    const opt = subagentOptions();
    check(opt.default_subagent_account === 'acc_step_pi' && opt.default_subagent_model === 'tailai_gateway/step-5', '无锁表时按模型反查 STEP 并保留 step-5');
    check(opt.default_subagent_account_locked === false, '反查归属不伪造显式锁定态');
    check($('#modelPopover .mode-models').textContent.includes('step-5'), 'Pi 初始模型目录属于 STEP');
    assertLayout('Pi 异构账号直选');
  }

  // 2. 点 STEP 立即切目录；改深度、切模型均不清空网关账号。
  await clickAccount('pi', 'acc_step_pi', 'subagent-account');
  await waitFor(() => modeMenu.groups.some(group => group.id === 'tailai_gateway/step-5') &&
    !modeMenu.groups.some(group => group.id.startsWith('google-ai-ultra/')), '点击 STEP 立即切到 step 模型目录');
  await waitServer(data => data.accounts.pi.active === 'acc_step_pi' && data.ui_prefs.subagent_account_locks.pi === 'acc_step_pi', 'STEP 全局账号与子代理锁同步');
  check(subagentOptions().default_subagent_effort === 'high', 'STEP 初始深度为 high');
  clickDepth('xhigh');
  await waitFor(() => subagentOptions().default_subagent_effort === 'xhigh', '思考深度切到 xhigh');
  await assertGatewayPersisted('改思考深度为 xhigh', 'xhigh');
  clickDepth('max');
  await waitFor(() => subagentOptions().default_subagent_effort === 'max', '思考深度切到 max');
  await assertGatewayPersisted('改思考深度为 max', 'max');
  clickModel('tailai_gateway/step-5-preview');
  await waitFor(() => subagentOptions().default_subagent_model === 'tailai_gateway/step-5-preview', '切换 STEP 预览模型');
  await assertGatewayPersisted('切换 STEP 模型');
  assertLayout('STEP 深度与模型切换');

  // 3. 切回默认账号：目录立即回到 google-ai-ultra，且无残留网关模型。
  await clickAccount('pi', 'default', 'subagent-account');
  await waitFor(() => modeMenu.groups.some(group => group.id.startsWith('google-ai-ultra/')) &&
    !modeMenu.groups.some(group => group.id.includes('step-5')), '默认账号立即恢复原生模型目录');
  check(!$('#modelPopover .mode-models').textContent.includes('tailai_gateway/step-5'), '默认账号列表无 tailai_gateway/step-5 残留');
  check(!modeMenu.groups.some(group => group.id.includes('tailai_gateway/')), '默认账号目录无任何 tailai_gateway 模型');
  check(subagentOptions().default_subagent_account === 'default', '默认子代理账号为 default');
  check(subagentOptions().default_subagent_model.startsWith('google-ai-ultra/'), '默认账号生效模型为 google-ai-ultra 原生模型');
  await waitServer(data => data.accounts.pi.active === 'default' && data.ui_prefs.default_subagent_account === 'default' &&
    data.ui_prefs.subagent_models.pi.account === 'default', '默认账号与模型条目同步落盘');
  assertLayout('Pi 默认原生账号');

  // 4. 同页签切 AGY：进入执行子代理页签后默认直接外露账号胶囊，无需先点锁定。
  $('#modelPopover').querySelector('[data-harness="agy"]').click();
  await waitFor(() => subagentOptions().default_subagent === 'agy' && $('#modelPopover .cli-account-bar'), '切到 AGY 子代理');
  {
    const bar = $('#modelPopover .cli-account-bar');
    check($$('#modelPopover .cli-account-bar').length === 1, 'AGY 默认只显示一行账号状态条');
    check(Boolean($('#modelPopover .cli-account-choices')), 'AGY 默认直接外露账号按钮排');
    check(text(bar).startsWith('账号：自动 · 当前 5x'), 'AGY 保留自动选号原文案');
    check(!bar.classList.contains('is-locked'), 'AGY 默认不是锁定态');
    const toggle = bar.querySelector('[data-account-picker-toggle="subagent-account"]');
    check(text(toggle) === '收起' && toggle.getAttribute('aria-expanded') === 'true', 'AGY 展开态按钮显示收起且 aria-expanded 为 true');
    const auto = $('#modelPopover [data-subagent-account="__auto__"]');
    check(Boolean(auto) && text(auto) === '自动（推荐）' && auto.getAttribute('aria-pressed') === 'true', 'AGY 默认外露自动（推荐）并选中');
    const labels = $$('#modelPopover [data-subagent-account]').map(text);
    check(labels.includes('5x · 官方') && labels.includes('20X · 官方'), 'AGY 默认外露全部具体账号');
    const opt = subagentOptions();
    check(opt.default_subagent_account === '' && opt.default_subagent_account_locked === false, 'AGY 自动模式仍回空账号且不伪造锁');
    assertLayout('AGY 默认账号胶囊外露');
    // 后台状态快照刷新重绘浮层时不得丢失 subagent 页签展开态
    modeMenu.snapshot = '__stale_background_refresh__';
    applyGatewayResult({}, { clearUsage: false });
    await waitFor(() => $('#modelPopover .cli-account-choices') && modeMenu.accountPickerOpen === true, '后台刷新重绘后保持账号按钮排展开');
    // 一键锁定具体账号后仍保持外露，便于随时继续切换
    $('#modelPopover').querySelector('[data-subagent-account="other"]').click();
    await waitFor(() => subagentOptions().default_subagent_account === 'other' && subagentOptions().default_subagent_account_locked === true, 'AGY 点击账号直接锁定');
    await waitFor(() => $('#modelPopover .cli-account-bar')?.classList.contains('is-locked') && $('#modelPopover .cli-account-choices'), 'AGY 锁定后账号按钮排保持外露');
    check($('#modelPopover [data-subagent-account="other"]').getAttribute('aria-pressed') === 'true', 'AGY 锁定后对应账号胶囊高亮');
    check(text($('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]')) === '收起', 'AGY 锁定外露态按钮仍显示收起');
    assertLayout('AGY 锁定后外露');
    // 一键恢复自动且保持外露
    $('#modelPopover [data-account-unlock="subagent-account"]').click();
    await waitFor(() => {
      const o = subagentOptions();
      return o.default_subagent_account === '' && o.default_subagent_account_locked === false;
    }, 'AGY 恢复自动选号');
    await waitFor(() => $('#modelPopover .cli-account-choices') && $('#modelPopover [data-subagent-account="__auto__"]')?.getAttribute('aria-pressed') === 'true', 'AGY 恢复自动后仍保持账号按钮排外露');
    assertLayout('AGY 恢复自动后外露');
    // 点击收起折叠，再点击锁定重新展开
    $('#modelPopover [data-account-picker-toggle="subagent-account"]').click();
    await waitFor(() => !$('#modelPopover .cli-account-choices'), 'AGY 点击收起折叠账号按钮排');
    check(text($('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]')) === '锁定' &&
      $('#modelPopover .cli-account-bar [data-account-picker-toggle="subagent-account"]').getAttribute('aria-expanded') === 'false', 'AGY 折叠后按钮恢复锁定文案');
    $('#modelPopover [data-account-picker-toggle="subagent-account"]').click();
    await waitFor(() => $('#modelPopover .cli-account-choices'), 'AGY 再次点击锁定重新展开账号按钮排');
    assertLayout('AGY 重新展开');
  }

  // 过滤边界：账号列表为空但命中网关绑定时仍渲染具体账号，不能只剩「自动（推荐）」。
  {
    const savedAccounts = state.engineAccounts.pi;
    state.engineAccounts.pi = { active: 'acc_step_pi', items: [] };
    try {
      const html = renderCliAccountChoices('pi', 'acc_step_pi', 'subagent-account', { expanded: true });
      check(html.includes('data-subagent-account="acc_step_pi"') && html.includes('自动（推荐）'), '过滤边界下用网关绑定兜底渲染具体账号而非只剩自动');
    } finally {
      state.engineAccounts.pi = savedAccounts;
    }
  }

  // 主模型浮层同样直接外露 Pi 渠道账号，并验证主模型目录也不串号。
  $('#modelPopover').querySelector('[data-popover-tab="main"]').click();
  await waitFor(() => $('#modelPopover').dataset.popoverTab === 'main', '切到主模型浮层');
  $('#modelPopover').querySelector('[data-model-tab="pi"]').click();
  await waitFor(() => $('#modelPopover .cli-account-choices') && modelMenu.engId === 'pi', '主模型 Pi 渠道账号直接外露');
  {
    const labels = $$('#modelPopover [data-model-account]').map(text);
    check(labels.includes('默认账号') && labels.includes('STEP · Key'), '主模型 Pi 直接显示两个渠道账号');
    check(!$('#modelPopover [data-model-account="__auto__"]') && !text($('#modelPopover')).includes('自动（推荐）'), '主模型 Pi 不提供跨供应商自动');
    check(!modelMenu.groups.some(group => group.id.includes('step-5')), '主模型默认账号列表无 STEP 残留');
    assertLayout('主模型 Pi 直选');
  }
  await clickAccount('pi', 'acc_step_pi', 'model-account');
  await waitFor(() => state.engineAccounts.pi.active === 'acc_step_pi' && modelMenu.groups.some(group => group.id === 'tailai_gateway/step-5'), '主模型切 STEP 后目录同步');
  await clickAccount('pi', 'default', 'model-account');
  await waitFor(() => state.engineAccounts.pi.active === 'default' && modelMenu.groups.some(group => group.id.startsWith('google-ai-ultra/')) &&
    !modelMenu.groups.some(group => group.id.includes('step-5')), '主模型切回默认后目录同步且无残留');
  assertLayout('主模型 Pi 切回默认');

  // 固定账号快照与历史条目跨越全局切号，两个标签页通过会话接口共享子代理覆盖。
  const model='tailai_gateway/step-5';
  const tid='fixture-main';
  state.activeThreadId=tid;
  const getSaved=async()=> (await (await fetch('/api/threads/'+tid)).json()).thread;
  state.activeThread=await getSaved();
  state.threads=[state.activeThread];
  commitModel('pi',model,'high','fixed','acc_step_pi');
  await pendingChoices.get(tid)?.done;
  let saved=await getSaved();
  check(saved.preferred_account_mode==='fixed' && saved.preferred_account==='acc_step_pi','会话保存指定的 STEP 账号');
  const recent=state.uiPrefs.recent_models[0];
  check(recent.account_mode==='fixed' && recent.account==='acc_step_pi','最近模型保留账号与策略');
  check(state.engineAccounts.pi.active==='default','恢复模型不会切换引擎全局账号');
  restoreComposerChoice(saved.preferred_engine,saved.preferred_model,saved.preferred_effort,false,saved.preferred_account_mode,saved.preferred_account);
  openModelSheet('pi');
  check(modelMenu.account==='acc_step_pi' && modelMenu.groups.some(row=>row.id===model),'恢复会话使用固定账号的模型目录');
  check(mainAccountOptions().account==='acc_step_pi' && mainAccountOptions().account_mode==='fixed','继续发送及排队使用已保存的固定策略');
  const delegated={harness:'pi',model,effort:'high',account:'acc_step_pi',account_locked:true};
  setThreadSubagentOverride(tid,delegated);
  syncModeChip();
  check($('#modeChipBtn').title.split(' · '+model)[0].includes('STEP'),'模式按钮悬浮摘要展示实际主审账号');
  check(isSameReviewerExecutor(),'全局活动账号不同时同模型同固定账号仍判定主子配置一致');
  check(subagentOptions().subagent_override?.account==='acc_step_pi','保存仍在途时立即发送也携带新覆盖');
  await pendingChoices.get(tid)?.done;
  saved=await getSaved();
  check(saved.subagent_override?.model===model && saved.subagent_override?.account==='acc_step_pi','子代理配置写入目标会话');
  state.threadSubagentOverrides={};
  const fromPeer=subagentOptions({thread:saved});
  check(fromPeer.default_subagent==='pi' && fromPeer.default_subagent_account==='acc_step_pi','另一标签页仅用云端配置即可恢复子代理');
  state.activeThreadId='other-thread';
  state.activeThread={id:'other-thread',subagent_override:{harness:'codex',model:'gpt-5',account:'',effort:'',account_locked:false}};
  check(subagentOptions().default_subagent==='codex' && subagentOptions({thread:saved}).default_subagent==='pi','分支发送按目标会话选子代理');
  state.activeThreadId=tid;state.activeThread=saved;
  clearThreadSubagentOverride(tid);
  await pendingChoices.get(tid)?.done;
  check((await getSaved()).subagent_override===null,'恢复全局默认清空云端会话覆盖');
  const legacy=enabled=>fetch('/fixture/legacy',{method:'POST',body:JSON.stringify({enabled})});
  await legacy(true);
  const fixed={preferred_account_mode:'fixed',preferred_account:'acc_step_pi'};
  check(await saveThreadChoice(tid,fixed)===false,'旧槽 200 缺字段时不会误判云端已保存');
  const waiting=JSON.parse(sessionStorage.getItem(UNSYNCED_THREAD_CHOICE_KEY));
  check(waiting[tid]?.preferred_account==='acc_step_pi','保存未确认的账号策略以供刷新后续传');
  const fromOld=await getSaved();
  overlayThreadChoice(fromOld,fromOld,true);
  check(fromOld.preferred_account==='acc_step_pi' && !pendingChoices.has(tid),'旧槽回读保留本地选择且不重复发送');
  await legacy(false);
  const fromNew=await getSaved();
  overlayThreadChoice(fromNew,fromNew,true);
  await pendingChoices.get(tid)?.done;
  check(!state.unsyncedThreadChoices[tid] && (await getSaved()).preferred_account==='acc_step_pi','回到新槽自动同步并清除待同步项');
  applyGatewayResult({gateway_bindings:state.gatewayBindings,gateway_model_efforts:{pi:{acc_step_pi:{'step-5':['high']}}}});
  check(JSON.stringify(gatewayAccountCatalog('pi','acc_step_pi').preset_models[0].efforts)==='["high"]','设置页刷新后使用新深度目录');
  state.gatewayBindings.droid={work:{provider_id:'custom_step',model:'A',models:['A','B','C']}};
  state.customProviders.push({id:'fixture-droid',models:['A','C','B']});
  state.gatewayBindings.droid.work.provider_id='fixture-droid';
  check(gatewayAccountCatalog('droid','work').preset_models.map(row=>row.id).join(',')==='A,B,C','Droid 发送稳定 ID，目录依据已安装绑定');
  check(stableDroidModel('droid','work','custom:TailAI-Gateway-1')==='B','兼容旧 Droid 序号会话');

  check(window.__errs.length === 0, '零页面错误与 console.error：' + window.__errs.join(' | '));
  return { checks: window.__checks };
}

async function waitDevToolsPort(profile, timeout = 12000) {
  const started = Date.now();
  for (;;) {
    const value = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
    if (value) return value.trim().split('\n');
    if (Date.now() - started > timeout) throw new Error('Chromium 调试端口未就绪');
    await sleep(80);
  }
}

async function runViewport(vp, binary, origin) {
  viewport = vp;
  mock = createMock();
  const profile = fs.mkdtempSync('/tmp/pi-subagent-account-' + vp.width + 'x' + vp.height + '-');
  let child = null, cdp = null;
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
      if (message.id) { pending.get(message.id)?.(message); return; }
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
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 12000);
      pending.set(id, message => {
        clearTimeout(timer); pending.delete(id);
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
      width: vp.width, height: vp.height, deviceScaleFactor: vp.touch ? 2 : 1, mobile: vp.touch,
    });
    await session('Emulation.setTouchEmulationEnabled', { enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1 });

    const reported = new Promise(resolve => { reportResolve = resolve; });
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(async () => {
        let diag = '未取得诊断';
        try {
          const evaluated = await session('Runtime.evaluate', {
            expression: 'JSON.stringify({ready:document.readyState,href:location.href,errs:(window.__errs||[]).slice(0,5),checks:(window.__checks||[]).slice(-5),hasState:typeof state!=="undefined",engineCount:(typeof state!=="undefined"&&state.engines)?state.engines.length:-1})',
            returnByValue: true,
          });
          diag = evaluated?.result?.value || diag;
        } catch (error) { diag = '诊断失败：' + (error.message || error); }
        reject(new Error('30 秒内未收到浏览器结果；页面诊断=' + diag + (consoleErrors.length ? '；控制台错误=' + consoleErrors.join(' | ') : '')));
      }, 30000);
    });
    await session('Page.navigate', { url: origin + '/fixture/page' });
    const textResult = await Promise.race([reported, timeout]);
    clearTimeout(timer); reportResolve = null;
    let parsed;
    try { parsed = JSON.parse(textResult); } catch (_) { parsed = { ok: false, error: textResult }; }
    if (parsed.ok && consoleErrors.length) {
      parsed.ok = false;
      parsed.error = '浏览器出现 console.error / 未捕获异常：' + consoleErrors.join(' | ');
    }
    if (parsed.ok) {
      console.log('通过  ' + vp.width + '×' + vp.height + ' ' + vp.label + ' · ' + (parsed.checks || []).length + ' 项断言');
      return { ok: true };
    }
    console.log('失败  ' + vp.width + '×' + vp.height + ' ' + vp.label);
    try {
      const shot = await session('Page.captureScreenshot', { format: 'png' });
      const shotPath = '/tmp/pi-subagent-account-fail-' + vp.width + 'x' + vp.height + '.png';
      if (shot?.data) { fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64')); console.log('截图：' + shotPath); }
    } catch (_) {}
    if (parsed.error) console.log('原因：' + parsed.error);
    if (parsed.errs?.length) console.log('页面错误：' + parsed.errs.join(' | '));
    if (parsed.checks?.length) console.log('已通过断言：\n  - ' + parsed.checks.join('\n  - '));
    return { ok: false, error: parsed.error || '未知失败' };
  } finally {
    reportResolve = null;
    try { cdp?.close(); } catch (_) {}
    try { child?.kill('SIGKILL'); } catch (_) {}
    await sleep(250);
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function main() {
  new vm.Script(sourceApp(), { filename: USE_SRC ? 'app.src.js' : 'app.js' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  let passed = 0;
  const failures = [];
  console.log('模式：' + (USE_SRC ? 'USE_SRC 实时源码拼接' : '已构建 static/app.js'));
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
    for (const failure of failures) console.log('  - ' + failure.vp.width + '×' + failure.vp.height + ' ' + failure.vp.label + '：' + failure.error);
  }
  process.exit(passed === VIEWPORTS.length ? 0 : 1);
}

main().catch(error => {
  console.error(error);
  server.close();
  process.exit(1);
});
