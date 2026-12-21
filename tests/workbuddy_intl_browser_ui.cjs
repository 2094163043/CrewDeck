'use strict';

// WorkBuddy 中国站 / 国际站分治四端明暗双主题真实无头 Chromium 验收脚本。
// 只依赖 Node 内置模块、本地接口桩与 /tmp/chromium CDP，不访问生产库、不启动外部服务。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/tmp/chromium';
const SHOT_DIR = (process.env.WB_INTL_SHOT_DIR || '/tmp/workbuddy-intl-verify').trim();
const AUTH_URL = 'https://www.workbuddy.ai/login?client_id=wb_cli&state=xyz_123&redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';

const VIEWPORTS = [
  {label: '桌面', slug: 'desktop', width: 1440, height: 900, touch: false},
  {label: '平板横屏', slug: 'tablet-landscape', width: 1180, height: 820, touch: false},
  {label: '平板竖屏', slug: 'tablet-portrait', width: 820, height: 1180, touch: true},
  {label: '手机', slug: 'phone', width: 390, height: 844, touch: true},
];
const THEMES = [
  {theme: 'light', label: '浅色'},
  {theme: 'dark', label: '深色'},
];

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
};

const clone = value => JSON.parse(JSON.stringify(value));

const WORKBUDDY_GROUP = {
  active: 'wb-cn',
  active_site: 'China',
  site_active: {China: 'wb-cn', International: 'wb-intl'},
  site_active_ids: {China: 'wb-cn', International: 'wb-intl'},
  items: [
    {id: 'wb-cn', name: '中国站账号', site: 'China', active: true, site_active: true},
    {id: 'wb-intl', name: '国际站账号', site: 'International', active: false, site_active: true},
  ],
};

const CN_CHECKIN = {
  auto_enabled: true,
  today_checked_in: false,
  daily_credit: 100,
  streak_days: 2,
  next_run_label: '今日 14:20',
  paused_reason: '',
  last_message: '',
};

const INTL_CHECKIN = {
  active: true,
  auto_enabled: true,
  today_checked_in: false,
  daily_credit: 25,
  streak_days: 2,
  cumulative_days: 2,
  total_credits: 325,
  bonus_credit: 0,
  tomorrow_credit: 25,
  milestones: [
    {days: 3, type: 'monthly', credit: 50, claimed: false},
    {days: 7, type: 'monthly', credit: 50, claimed: false},
    {days: 14, type: 'monthly', credit: 100, claimed: false},
  ],
  next_run_label: '今日 14:20',
  paused_reason: '',
  last_message: '',
};

const ACCOUNT_QUOTAS = [
  {
    account_id: 'wb-cn',
    account_label: '中国站账号',
    is_active: true,
    logged_in: true,
    site: 'China',
    plan: '中国站 · Pro',
    account: 'cn-account@example.com',
    display_mode: 'credits',
    billing_mode: 'credits',
    credits_total: 3200,
    credits_capacity: 5000,
    credits_used: 1800,
    credits_used_pct: 36,
    windows: [],
    checkin: CN_CHECKIN,
  },
  {
    account_id: 'wb-intl',
    account_label: '国际站账号',
    is_active: false,
    logged_in: true,
    site: 'International',
    plan: '国际站 · Free',
    account: 'intl-account@example.com',
    display_mode: 'free_quota',
    billing_mode: 'free_quota',
    quota_known: true,
    limit_total: '1,000',
    limit_used: '250',
    limit_remaining: '750',
    limit_used_pct: 25,
    limit_reset_at_iso: '2026-12-20T08:00:00Z',
    windows: [{
      label: '周期额度',
      kind: 'free_quota',
      used_pct: 25,
      value_text: '已用 250 / 总量 1,000 / 剩余 750',
      reset_at_iso: '2026-12-20T08:00:00Z',
      is_primary: true,
    }],
    checkin: null,
  },
];

const INTL_KNOWN_QUOTA = {
  engine: 'workbuddy_intl',
  name: 'WorkBuddy',
  logged_in: true,
  site: 'International',
  display_mode: 'free_quota',
  billing_mode: 'free_quota',
  plan: '国际站 · Free',
  account: 'intl-known@example.com',
  account_id: 'intl-known',
  account_count: 1,
  quota_known: true,
  limit_total: '1,000',
  limit_used: '250',
  limit_remaining: '750',
  limit_used_pct: 25,
  limit_reset_at_iso: '2026-12-20T08:00:00Z',
  windows: [{
    label: '周期额度',
    kind: 'free_quota',
    used_pct: 25,
    value_text: '已用 250 / 总量 1,000 / 剩余 750',
    reset_at_iso: '2026-12-20T08:00:00Z',
    is_primary: true,
  }],
  checkin: INTL_CHECKIN,
};

const INTL_UNKNOWN_QUOTA = {
  engine: 'workbuddy_intl',
  name: 'WorkBuddy',
  logged_in: true,
  site: 'International',
  display_mode: 'free_quota',
  billing_mode: 'free_quota',
  plan: '国际站 · Free',
  account: 'intl-unknown@example.com',
  account_id: 'intl-unknown',
  account_count: 1,
  quota_known: false,
  limit_total: null,
  limit_used: null,
  limit_remaining: null,
  limit_used_pct: null,
  windows: [],
  note: '限额未知 / 待刷新',
  checkin: null,
};

const CHINA_QUOTA = {
  engine: 'workbuddy',
  name: 'WorkBuddy',
  logged_in: true,
  site: 'China',
  display_mode: 'credits',
  billing_mode: 'credits',
  plan: '中国站 · Pro',
  account: 'cn-usage@example.com',
  account_id: 'wb-cn',
  account_count: 1,
  credits_total: 3200,
  credits_capacity: 5000,
  credits_used: 1800,
  credits_used_pct: 36,
  windows: [],
  checkin: CN_CHECKIN,
};

const WORKBUDDY_ENGINE = {
  id: 'workbuddy',
  name: 'WorkBuddy',
  site: 'China',
  active_site: 'China',
  logged_in: true,
  installed: true,
  login_cmd: 'workbuddy',
  default_exit: 'oracle_sg',
  default_model: 'gpt-5.6-luna',
  preset_models: [
    {id: 'gpt-5.6-luna', label: 'Luna'},
    {id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash'},
  ],
  efforts: [''],
  login_hint: '点击打开终端启动 workbuddy：中国站选择 Chinese Site，国际站选择 International Site。',
  login_hints: {
    China: '点击打开终端启动 workbuddy，选择 Chinese Site（中国站）后扫码授权；支持实时积分展示与每日自动领 100 积分（当天使用时自动签到，未用时随机签到）。',
    International: '点击打开终端启动 workbuddy，选择 International Site（国际站）后扫码授权；国际站用量免费、每账号有限额并按周期重置时间恢复（不含中国站专属权益）；若终端输出 www.codebuddy.ai / codebuddy.ai 登录链接，系统已自动改用 www.workbuddy.ai，无需修改 hosts 或固定 IP。',
  },
};

const USAGE_SUMMARY = {
  timezone: {offset_minutes: 480, label: '东八区'},
  quotas: [clone(INTL_KNOWN_QUOTA), clone(INTL_UNKNOWN_QUOTA), clone(CHINA_QUOTA)],
  quota_forecasts: [],
  analytics: {
    days: 7,
    totals: {total_tokens: 1200, cached_tokens: 300, cost_usd: 0.02, turns: 2},
    daily: [],
    by_engine: [],
    all_time_by_engine: {},
    by_model: [],
  },
  exit_traffic: [],
  custom_providers: [],
  gateways: [],
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch { resolve(raw); }
    });
    req.on('error', reject);
  });
}

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const checkinRequests = [];
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/fixture-storage') {
      return res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      }).end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>主题预置</title></head><body></body></html>');
    }
    if (pathname === '/api/bootstrap') {
      hit('bootstrap');
      return json(res, {
        threads: [],
        thread_history_enabled: false,
        workspaces: [{path: WORKSPACE, name: '默认工作区'}],
        engines: [clone(WORKBUDDY_ENGINE)],
        engine_accounts: {workbuddy: clone(WORKBUDDY_GROUP)},
        exits: [{id: 'oracle_sg', name: '新加坡直出', short_name: '新加坡直出', mode: 'direct', active: true, ok: true}],
        context_windows: {},
        turn_controls: 1,
        slash_capabilities: {},
        custom_providers: [],
        native_orchestrator: {},
        model_pricing: {},
        pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
        ui_prefs: {
          last_engine: 'workbuddy',
          last_model: 'gpt-5.6-luna',
          last_workspace_dir: WORKSPACE,
          auto_switch_account: true,
          prefer_expiring_credits: true,
        },
      });
    }
    if (pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: []});
    if (pathname === '/api/inbox') return json(res, {items: []});
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        return json(res, {ok: true, ui_prefs: body && typeof body === 'object' ? body : {}});
      }
      return json(res, {ui_prefs: {}});
    }
    if (pathname === '/api/engine-accounts/workbuddy' && req.method === 'GET') {
      hit('accountGroup');
      return json(res, clone(WORKBUDDY_GROUP));
    }
    if (pathname === '/api/engine-accounts/workbuddy/quotas' && req.method === 'GET') {
      hit('accountQuotas');
      return json(res, {
        ok: true,
        engine: 'workbuddy',
        active: 'wb-cn',
        items: clone(WORKBUDDY_GROUP.items),
        accounts: clone(ACCOUNT_QUOTAS),
      });
    }
    if (pathname === '/api/usage/summary' && req.method === 'GET') {
      hit('usageSummary');
      return json(res, clone(USAGE_SUMMARY));
    }
    if (pathname === '/api/workbuddy/checkin/claim' && req.method === 'POST') {
      const body = await readBody(req);
      checkinRequests.push({action: 'claim', body});
      if (body.engine === 'workbuddy_intl') {
        const card = USAGE_SUMMARY.quotas.find(q => q.engine === 'workbuddy_intl');
        card.checkin = {...card.checkin, today_checked_in: true};
        return json(res, {ok: true, credit: 25, checkin: card.checkin});
      }
      const card = USAGE_SUMMARY.quotas.find(q => q.engine === 'workbuddy');
      card.checkin = {...card.checkin, today_checked_in: true};
      return json(res, {ok: true, credit: 100, checkin: card.checkin});
    }
    if (pathname === '/api/workbuddy/checkin/toggle' && req.method === 'POST') {
      const body = await readBody(req);
      checkinRequests.push({action: 'toggle', body});
      const card = USAGE_SUMMARY.quotas.find(q => q.engine === body.engine);
      card.checkin = {...card.checkin, auto_enabled: body.enabled};
      return json(res, {ok: true, checkin: card.checkin});
    }
    if (pathname === '/api/engine-accounts/workbuddy/rebind' && req.method === 'POST') {
      await readBody(req);
      return json(res, {ok: true, ...clone(WORKBUDDY_GROUP)});
    }
    if (pathname === '/api/engines/refresh' && req.method === 'POST') {
      return json(res, {
        engines: [clone(WORKBUDDY_ENGINE)],
        engine_accounts: {workbuddy: clone(WORKBUDDY_GROUP)},
        gateway_bindings: {},
        ui_prefs: {},
      });
    }
    if (pathname === '/sw.js') {
      try {
        const bytes = await fs.promises.readFile(path.join(STATIC_DIR, 'sw.js'));
        return res.writeHead(200, {'Content-Type': CONTENT_TYPES['.js'], 'Cache-Control': 'no-store'}).end(bytes);
      } catch {
        return res.writeHead(404).end();
      }
    }
    if (pathname.startsWith('/api/')) {
      hit('otherApi');
      if (req.method === 'POST' || req.method === 'PUT') await readBody(req);
      return json(res, {ok: true});
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(STATIC_DIR, decodeURIComponent(relative));
    if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.promises.readFile(file);
      return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.on('data', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/ws/pty') {
      setTimeout(() => {
        if (socket.destroyed || !socket.writable) return;
        const payload = Buffer.from(JSON.stringify({type: 'auth_helper', url: AUTH_URL}));
        const len = payload.length;
        const header = len < 126
          ? Buffer.from([0x81, len])
          : Buffer.from([0x81, 126, len >> 8, len & 255]);
        try { socket.write(Buffer.concat([header, payload])); } catch (_) {}
      }, 80);
    }
  });

  return {
    server,
    hits,
    checkinRequests,
    close() {
      return new Promise(resolve => {
        for (const socket of sockets) {
          try { socket.destroy(); } catch (_) {}
        }
        try { server.closeAllConnections?.(); } catch (_) {}
        try { server.close(() => resolve()); } catch (_) { resolve(); }
        const guard = setTimeout(resolve, 800);
        if (guard.unref) guard.unref();
      });
    },
  };
}

async function until(probe, label, timeout = 10000, interval = 45) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await pause(interval);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

function overflowProbe() {
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
  };
}

function stableClickPoint(selector) {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && (hit === node || node.contains(hit)) ? {x, y} : null;
}

async function verify(browserCall, devFactory, origin, browser, shots, checkinRequests) {
  const testMatrix = [];
  for (const viewport of VIEWPORTS) {
    for (const themeInfo of THEMES) {
      const {label, slug, width, height, touch} = viewport;
      const {theme, label: themeLabel} = themeInfo;
      const scenario = `${label} ${width}×${height} ${themeLabel}`;
      // 每个视口独立重置签到结果，确保都能验证国际站领取与开关请求。
      USAGE_SUMMARY.quotas.find(q => q.engine === 'workbuddy_intl').checkin = clone(INTL_CHECKIN);
      checkinRequests.length = 0;
      const {browserContextId} = await browserCall('Target.createBrowserContext');
      await browserCall('Browser.grantPermissions', {
        origin,
        browserContextId,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      }).catch(() => {});
      const {targetId} = await browserCall('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await browserCall('Target.attachToTarget', {targetId, flatten: true});
      const dev = devFactory(sessionId);
      const errors = [];
      let pageHealthy = true;
      const evaluate = async expression => {
        const result = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面执行异常');
        }
        return result.result?.value;
      };
      const settle = () => pause(120);
      const assertNoOverflow = async phase => {
        await settle();
        const info = await evaluate(`(${overflowProbe})()`);
        assert.ok(info.scrollWidth <= info.innerWidth + 1,
          `${scenario} / ${phase}：整页横向溢出 scrollWidth=${info.scrollWidth} innerWidth=${info.innerWidth}`);
        assert.ok(info.bodyScrollWidth <= info.innerWidth + 1,
          `${scenario} / ${phase}：body 横向溢出 bodyScrollWidth=${info.bodyScrollWidth} innerWidth=${info.innerWidth}`);
      };
      const capture = async name => {
        const fileName = `wb-intl-${slug}-${theme}-${name}.png`;
        const result = await dev('Page.captureScreenshot', {format: 'png', fromSurface: true});
        fs.writeFileSync(path.join(SHOT_DIR, fileName), Buffer.from(result.data, 'base64'));
        shots.push(fileName);
      };
      const realClick = async selector => {
        const point = await until(
          () => evaluate(`(${stableClickPoint})(${JSON.stringify(selector)})`),
          `稳定可点击 ${selector}`, 5000,
        );
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await pause(35);
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };

      try {
        await dev('Runtime.enable');
        await dev('Page.enable');
        await dev('Page.bringToFront').catch(() => {});
        await dev('Runtime.addBinding', {name: '__unused'}).catch(() => {});
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          source: `window.__wbIntlUncaught=[];window.addEventListener('error',e=>window.__wbIntlUncaught.push(e.message||String(e)));window.addEventListener('unhandledrejection',e=>window.__wbIntlUncaught.push(String(e.reason||e)));`,
        });
        dev.onEvent = message => {
          if (message.method === 'Runtime.exceptionThrown') {
            const detail = message.params.exceptionDetails;
            const text = detail.exception?.description || detail.text || '未知页面异常';
            errors.push(text);
          } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
            errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
          }
        };

        await dev('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: 5});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}]});

        await dev('Page.navigate', {url: origin + '/fixture-storage'});
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '主题预置页');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped',at:1}));localStorage.removeItem('tailai:shell:v17');`);
        await dev('Page.navigate', {url: origin + '/'});
        await until(() => evaluate(`document.querySelector('#workspaceName')?.textContent === '默认工作区' && document.documentElement.dataset.theme === ${JSON.stringify(theme)}`), '工作台初始化完成');

        // ── A. WorkBuddy 账号管理面板：双站分组、徽标、站点编辑与常驻登录提示 ──
        await evaluate("document.querySelector('#sideSettingsBtn').click()");
        await until(() => evaluate("!document.querySelector('#sheetOverlay').hidden && Boolean(document.querySelector('[data-settings-tab=\"auth\"]'))"), '设置弹窗打开');
        await evaluate("document.querySelector('[data-settings-tab=\"auth\"]').click()");
        await until(() => evaluate("Boolean(document.querySelector('[data-manage-accounts=\"workbuddy\"]'))"), '账号管理入口渲染');
        await evaluate("document.querySelector('[data-manage-accounts=\"workbuddy\"]').click()");
        await until(() => evaluate("Boolean(document.querySelector('#accountPanel[data-engine=\"workbuddy\"] [data-account-row-site=\"China\"]') && document.querySelector('#accountPanel [data-account-row-site=\"International\"]'))"), 'WorkBuddy 账号行双站渲染');
        await until(() => evaluate("document.querySelector('#accountPanel [data-account-row-site=\"International\"]')?.textContent.includes('剩余 750') && document.querySelector('#accountPanel [data-account-row-site=\"International\"]')?.textContent.includes('周期额度')"), '账号配额刷新完成');

        const accountState = await evaluate(`(() => {
          const panel = document.querySelector('#accountPanel');
          const china = panel.querySelector('[data-account-row-site="China"]');
          const intl = panel.querySelector('[data-account-row-site="International"]');
          const hint = panel.querySelector('[data-workbuddy-login-hint="1"]');
          return {
            rowCount: panel.querySelectorAll('.account-row').length,
            chinaText: china?.innerText || '',
            intlText: intl?.innerText || '',
            hintText: hint?.innerText || '',
            oldSiteGroups: panel.querySelectorAll('[data-account-site-group]').length,
          };
        })()`);
        assert.equal(accountState.rowCount, 2, `${scenario}：账号面板应渲染两行双站账号`);
        assert.match(accountState.chinaText, /中国站账号/, `${scenario}：中国站账号行缺失`);
        assert.match(accountState.chinaText, /当前使用/, `${scenario}：中国站行缺少当前使用徽标`);
        assert.match(accountState.chinaText, /可用积分/, `${scenario}：中国站行缺少积分展示`);
        assert.match(accountState.intlText, /国际站账号/, `${scenario}：国际站账号行缺失`);
        assert.match(accountState.intlText, /周期额度 剩余 750 \/ 总量 1,000/, `${scenario}：国际站行缺少周期额度展示`);
        assert.match(accountState.hintText, /Chinese Site/, `${scenario}：初始激活中国站时应显示中国站登录提示`);
        assert.equal(accountState.oldSiteGroups, 0, `${scenario}：精简后不应恢复旧的分站分组包装`);

        await assertNoOverflow('账号管理面板');
        await capture('accounts');

        // ── B. 内置终端授权链接：www.workbuddy.ai 与完整查询参数保留 ──
        await evaluate("document.querySelector('[data-account-row-site=\"International\"] [data-account-action=\"rebind\"], [data-account-row-site=\"International\"] [data-account-action=\"login\"]').click()");
        await until(() => evaluate("!document.querySelector('#ptyOverlay').hidden && !document.querySelector('#ptyOpenUrlBtn').hidden"), '国际站账号登录终端打开');
        const ptyState = await evaluate(`(() => {
          const open = document.querySelector('#ptyOpenUrlBtn');
          const copy = document.querySelector('#ptyCopyUrlBtn');
          return {
            href: open?.getAttribute('href') || '',
            copyUrl: copy?.dataset.url || '',
            copyVisible: Boolean(copy && !copy.hidden),
            hint: document.querySelector('#ptyAuthBar')?.innerText || '',
          };
        })()`);
        assert.equal(ptyState.href, AUTH_URL, `${scenario}：#ptyOpenUrlBtn href 未完整保留 www.workbuddy.ai 与查询参数`);
        assert.equal(ptyState.copyUrl, AUTH_URL, `${scenario}：#ptyCopyUrlBtn dataset.url 未完整保留 www.workbuddy.ai 与查询参数`);
        assert.equal(ptyState.copyVisible, true, `${scenario}：复制授权链接按钮不可见`);
        assert.match(ptyState.href, /^https:\/\/www\.workbuddy\.ai\/login\?client_id=wb_cli&state=xyz_123&redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A43210%2Fcallback$/, `${scenario}：授权链接主机或查询参数被破坏`);

        await evaluate(`(() => {
          window.__copyProbe = {writeCalls: [], writeErrors: [], copyEvents: []};
          try {
            const clip = navigator.clipboard;
            if (clip && clip.writeText) {
              const original = clip.writeText.bind(clip);
              clip.writeText = async text => {
                window.__copyProbe.writeCalls.push(String(text));
                try { const result = await original(text); window.__copyProbe.writeOk = true; return result; }
                catch (error) { window.__copyProbe.writeErrors.push(String(error?.name || '') + ':' + String(error?.message || error)); throw error; }
              };
            }
          } catch (error) { window.__copyProbe.wrapError = String(error); }
          document.addEventListener('copy', () => {
            try { window.__copyProbe.copyEvents.push(String(window.getSelection?.() || '')); } catch (_) {}
          }, true);
        })()`);
        await realClick('#ptyCopyUrlBtn');
        await until(() => evaluate("document.querySelector('#ptyCopyUrlBtn')?.textContent === '已复制' || (document.querySelector('#uxToast')?.textContent || '').includes('复制失败')"), '复制授权链接反馈');
        const copyState = await evaluate(`(async () => ({
          text: document.querySelector('#ptyCopyUrlBtn')?.textContent || '',
          toast: (document.querySelector('#uxToast')?.hidden ? '' : (document.querySelector('#uxToast')?.textContent || '')).slice(0, 80),
          secure: window.isSecureContext,
          focused: document.hasFocus(),
          hasClipboard: Boolean(navigator.clipboard),
          hasWrite: Boolean(navigator.clipboard && navigator.clipboard.writeText),
          probe: window.__copyProbe,
          readText: navigator.clipboard?.readText ? await navigator.clipboard.readText().then(v => 'OK:' + v).catch(e => 'ERR:' + String(e?.name || '') + ':' + String(e?.message || e)) : 'NO_READ',
        }))()`);
        assert.equal(copyState.text, '已复制',
          `${scenario}：复制授权链接未成功（${JSON.stringify(copyState)}）`);
        let clipboardText = '';
        try {
          clipboardText = await until(async () => {
            const value = await evaluate("navigator.clipboard?.readText ? navigator.clipboard.readText().catch(() => '') : ''");
            return value === AUTH_URL ? value : null;
          }, '剪贴板内容写入', 2500);
        } catch (error) {
          throw new Error(`${scenario}：点击复制后剪贴板内容未保留完整国际站授权链接（${JSON.stringify(copyState)}）`);
        }
        assert.equal(clipboardText, AUTH_URL, `${scenario}：剪贴板内容与国际站授权链接不一致`);
        await assertNoOverflow('内置终端授权');
        await capture('pty');
        await evaluate("document.querySelector('#ptyCloseBtn').click()");
        await until(() => evaluate("document.querySelector('#ptyOverlay').hidden"), '内置终端关闭');
        await pause(120);

        // ── C. 用量与配额：国际站已知/未知与中站积分签到并存 ──
        await dev('Page.navigate', {url: origin + '/fixture-storage'});
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '用量页主题预置');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped',at:1}));`);
        await dev('Page.navigate', {url: origin + '/'});
        await until(() => evaluate(`document.querySelector('#workspaceName')?.textContent === '默认工作区' && document.documentElement.dataset.theme === ${JSON.stringify(theme)}`), '工作台二次初始化');
        await evaluate("document.querySelector('#topUsageBtn').click()");
        await until(() => evaluate("!document.querySelector('#sheetOverlay').hidden && /用量与配额/.test(document.querySelector('#sheetTitle')?.textContent || '')"), '用量与配额弹窗打开');
        await until(() => evaluate("document.querySelectorAll('.quota-card').length >= 3 && [...document.querySelectorAll('.quota-card')].some(card => card.innerText.includes('intl-known@example.com'))"), '用量配额卡片渲染');

        await assertNoOverflow('用量与配额折叠态');
        // 单账号主卡的签到区位于「更多明细」内，读取文案与操作前先展开详情。
        await evaluate(`(() => {
          const known = [...document.querySelectorAll('.quota-card')]
            .find(card => (card.innerText || '').includes('intl-known@example.com'));
          const details = known?.querySelector('details.quota-details');
          if (details && !details.open) details.querySelector('summary')?.click();
          return Boolean(details?.open);
        })()`);
        const usageState = await evaluate(`(() => {
          const cards = [...document.querySelectorAll('.quota-card')];
          const textOf = card => card.innerText || '';
          const known = cards.find(card => textOf(card).includes('intl-known@example.com'));
          const unknown = cards.find(card => textOf(card).includes('intl-unknown@example.com'));
          const china = cards.find(card => textOf(card).includes('cn-usage@example.com'));
          const bodyText = document.querySelector('#sheetBody')?.innerText || '';
          return {
            knownText: known ? textOf(known) : '',
            unknownText: unknown ? textOf(unknown) : '',
            chinaText: china ? textOf(china) : '',
            knownInlineForecast: known?.querySelector('[data-forecast-free-quota="1"], .quota-forecast-inline')?.textContent || '',
            unknownInlineForecast: unknown?.querySelector('[data-forecast-free-quota="1"], .quota-forecast-inline')?.textContent || '',
            standaloneForecastCards: document.querySelectorAll('.quota-forecast-card').length,
            chinaCheckinBars: china?.querySelectorAll('.wb-checkin-bar').length || 0,
            chinaClaimButtons: china?.querySelectorAll('#wbClaimNowBtn, [data-wb-claim-acct]').length || 0,
            intlCheckinBars: known?.querySelectorAll('.wb-checkin-bar').length || 0,
            unknownCheckinBars: unknown?.querySelectorAll('.wb-checkin-bar').length || 0,
            intlClaimButton: known?.querySelector('[data-wb-claim-acct]')?.textContent || '',
            intlClaimEngine: known?.querySelector('[data-wb-claim-acct]')?.dataset.wbEngine || '',
            intlClaimAccount: known?.querySelector('[data-wb-claim-acct]')?.dataset.wbClaimAcct || '',
            intlToggleEngine: known?.querySelector('[data-wb-toggle]')?.dataset.wbEngine || '',
            intlToggleAccount: known?.querySelector('[data-wb-toggle]')?.dataset.wbAcct || '',
            bodyHasForbidden: /积分|签到|加量包|费用估算|美元|\$\d/.test((known?.innerText || '') + '\\n' + (unknown?.innerText || '')),
          };
        })()`);
        assert.ok(usageState.knownText, `${scenario}：未渲染国际站已知限额账号卡片`);
        assert.ok(usageState.unknownText, `${scenario}：未渲染国际站未知限额账号卡片`);
        assert.ok(usageState.chinaText, `${scenario}：未渲染中国站账号卡片`);
        assert.ok(usageState.knownText.includes('周期额度'), `${scenario}：国际站已知卡片缺少周期额度口径`);
        assert.ok(usageState.knownText.includes('剩余周期额度'), `${scenario}：国际站已知卡片缺少剩余周期额度`);
        assert.ok(usageState.knownText.includes('已用 250') && usageState.knownText.includes('总量 1,000'), `${scenario}：国际站已知卡片缺少已用/总量`);
        assert.ok(usageState.knownText.includes('750'), `${scenario}：国际站已知卡片缺少剩余额度`);
        assert.ok(/下次刷新|重置/.test(usageState.knownText), `${scenario}：国际站已知卡片缺少重置/刷新时间`);
        assert.ok(!usageState.knownText.includes('免费限额') && !usageState.knownText.includes('用量免费'), `${scenario}：国际站卡片不应回退旧免费口径`);
        assert.ok(usageState.knownInlineForecast.includes('周期额度'), `${scenario}：国际站预测条缺少周期额度`);
        assert.ok(usageState.knownInlineForecast.includes('已用 25%') && usageState.knownInlineForecast.includes('剩余 75%'), `${scenario}：国际站预测条缺少周期百分比`);
        assert.ok(!/加量包|费用估算|美元|\$\d/.test(usageState.knownText + '\n' + usageState.unknownText),
          `${scenario}：国际站卡片出现加量包/费用估算/美元`);
        assert.equal(usageState.knownText.includes('积分'), true, `${scenario}：国际站有效签到数据应出现积分文案`);
        assert.equal(usageState.knownText.includes('自动领'), true, `${scenario}：国际站有效签到数据应出现自动领文案`);
        assert.equal(usageState.knownText.includes('加量包'), false, `${scenario}：国际站已知卡片出现加量包`);
        assert.equal(usageState.knownText.includes('费用'), false, `${scenario}：国际站已知卡片出现费用`);
        assert.ok(usageState.knownText.includes('今日 +25 积分待领'), `${scenario}：国际站应展示 25 积分待领`);
        assert.ok(usageState.knownText.includes('本月累计 2 天 · 再签 1 天 +50'), `${scenario}：国际站缺少月累计与下一档加赠进度`);
        assert.equal(usageState.intlCheckinBars, 1, `${scenario}：国际站有效签到数据应渲染签到条`);
        assert.equal(usageState.intlClaimButton.trim(), '领 +25', `${scenario}：国际站领取按钮应展示 25 积分`);
        assert.equal(usageState.intlClaimEngine, 'workbuddy_intl', `${scenario}：国际站领取按钮缺少逻辑引擎`);
        assert.equal(usageState.intlClaimAccount, 'intl-known', `${scenario}：国际站领取按钮缺少账号`);
        assert.equal(usageState.intlToggleEngine, 'workbuddy_intl', `${scenario}：国际站自动领按钮缺少逻辑引擎`);
        assert.equal(usageState.intlToggleAccount, 'intl-known', `${scenario}：国际站自动领按钮缺少账号`);
        assert.equal(usageState.unknownCheckinBars, 0, `${scenario}：国际站空签到数据不应渲染签到条`);
        assert.ok(!usageState.unknownText.includes('签到') && !usageState.unknownText.includes('积分'), `${scenario}：国际站空签到数据不应出现签到文案`);
        assert.ok(usageState.unknownText.includes('限额未知 / 待刷新'), `${scenario}：国际站未知卡片缺少限额未知/待刷新`);
        assert.ok(!usageState.unknownText.includes('免费限额') && !usageState.unknownText.includes('用量免费'), `${scenario}：国际站未知卡片不应回退旧免费口径`);
        assert.equal(usageState.unknownText.includes('0%'), false, `${scenario}：国际站未知卡片伪造了 0%`);
        assert.equal(usageState.unknownInlineForecast.includes('0%'), false, `${scenario}：国际站未知预测条伪造了 0%`);
        assert.ok(usageState.unknownInlineForecast.includes('限额未知 / 待刷新'), `${scenario}：国际站未知预测条未显示待刷新`);
        assert.equal(usageState.standaloneForecastCards, 0, `${scenario}：不应存在独立预测卡`);
        assert.ok(usageState.chinaText.includes('积分'), `${scenario}：中国站账号缺少积分展示`);
        assert.ok(usageState.chinaCheckinBars > 0 || usageState.chinaClaimButtons > 0, `${scenario}：中国站账号缺少签到入口`);
        assert.ok(usageState.chinaText.includes('今日 +100 积分待领') || usageState.chinaText.includes('立即领 +100') || usageState.chinaText.includes('领 +100'), `${scenario}：中国站签到入口文案缺失`);

        // 国际站主卡操作：领取与自动开关均透传逻辑引擎和账号，并在原卡片生效。
        await evaluate("document.querySelector('[data-wb-claim-acct][data-wb-engine=\"workbuddy_intl\"]').click()");
        await until(() => checkinRequests.some(req => req.action === 'claim'), '国际站领取请求');
        assert.deepEqual(checkinRequests.find(req => req.action === 'claim').body,
          {account: 'intl-known', engine: 'workbuddy_intl'}, `${scenario}：国际站领取请求契约错误`);
        await until(() => evaluate("!document.querySelector('[data-wb-claim-acct][data-wb-engine=\"workbuddy_intl\"]')"), '国际站领取后卡片刷新');
        // 领取会重绘卡片并重新折叠详情，切换自动领前再次展开。
        await evaluate(`(() => {
          const known = [...document.querySelectorAll('.quota-card')]
            .find(card => (card.innerText || '').includes('intl-known@example.com'));
          const details = known?.querySelector('details.quota-details');
          if (details && !details.open) details.querySelector('summary')?.click();
          return Boolean(details?.open);
        })()`);
        const toggleEnabled = await evaluate("document.querySelector('[data-wb-toggle][data-wb-engine=\"workbuddy_intl\"]').getAttribute('data-wb-toggle')");
        await evaluate("document.querySelector('[data-wb-toggle][data-wb-engine=\"workbuddy_intl\"]').click()");
        await until(() => checkinRequests.some(req => req.action === 'toggle'), '国际站自动领开关请求');
        assert.deepEqual(checkinRequests.find(req => req.action === 'toggle').body,
          {enabled: toggleEnabled === '1', account: 'intl-known', engine: 'workbuddy_intl'}, `${scenario}：国际站开关请求契约错误`);
        await until(() => evaluate("document.querySelector('[data-wb-toggle][data-wb-engine=\"workbuddy_intl\"]')?.getAttribute('data-wb-toggle') === '1'"), '国际站开关后卡片刷新');

        await assertNoOverflow('用量与配额');
        await capture('usage');

        const domUncaught = await evaluate('window.__wbIntlUncaught || []');
        assert.deepEqual(domUncaught, [], `${scenario}：捕获未处理的页面异常：${domUncaught.join('; ')}`);
        assert.deepEqual(errors, [], `${scenario}：捕获 console.error 或 pageerror：${errors.join('; ')}`);
        pageHealthy = true;
        testMatrix.push({
          scenario,
          viewport: {width, height, touch},
          theme,
          checks: {
            accountGroups: true,
            accountRows: true,
            intlLoginHint: true,
            ptyUrlOpen: true,
            ptyUrlCopy: true,
            intlKnownFreeQuota: true,
            intlKnownCheckin: true,
            intlCheckinEngineContract: true,
            intlUnknownNoZeroPct: true,
            chinaCreditsAndCheckin: true,
            consoleErrors: 0,
            pageErrors: 0,
            horizontalOverflow: 0,
          },
        });
        console.log(`${scenario}：账号双站行、国际站提示、授权链接复制、周期额度卡片与 0 报错/0 溢出全部通过`);
      } catch (error) {
        throw new Error(`${scenario}：${error.message}`, {cause: error});
      } finally {
        dev.onEvent = null;
        await browserCall('Target.disposeBrowserContext', {browserContextId}).catch(() => {});
      }
    }
  }
  return testMatrix;
}

async function main() {
  if (!fs.existsSync(CHROMIUM)) {
    throw new Error(`未找到无头 Chromium：${CHROMIUM}`);
  }
  fs.mkdirSync(SHOT_DIR, {recursive: true});

  let fixture = null;
  let browser = null;
  let browserExit = null;
  let cdp = null;
  let profile = '';
  const sockets = new Set();
  const shots = [];
  let matrix = [];

  try {
    fixture = fixtureServer();
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    const origin = `http://127.0.0.1:${fixture.server.address().port}`;

    profile = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tailai-wb-intl-'));
    browser = spawn(CHROMIUM, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], {stdio: 'ignore'});
    browserExit = new Promise(resolve => browser.once('close', resolve));
    let browserError = null;
    browser.on('error', error => { browserError = error; });
    const [port, devtoolsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.promises.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return value?.trim().split('\n');
    }, 'Chromium 调试端口', 12000);

    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp, 'open');
    let sequence = 0;
    const pending = new Map();
    const sessionHandlers = new Map();
    cdp.addEventListener('message', ({data}) => {
      const message = JSON.parse(data);
      if (message.id) {
        pending.get(message.id)?.(message);
        return;
      }
      if (message.sessionId) sessionHandlers.get(message.sessionId)?.(message);
    });
    const browserCall = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('调试命令超时：' + method));
      }, 15000);
      pending.set(id, message => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error) reject(new Error(method + ': ' + message.error.message));
        else resolve(message.result);
      });
      cdp.send(JSON.stringify({id, method, params, sessionId}));
    });
    const devFactory = sessionId => {
      const extra = {onEvent: null};
      sessionHandlers.set(sessionId, message => extra.onEvent?.(message));
      const dev = (method, params = {}) => browserCall(method, params, sessionId);
      dev.onEvent = null;
      // 通过代理对象让测试循环可读写 onEvent。
      return new Proxy(dev, {
        set(target, prop, value) {
          if (prop === 'onEvent') { extra.onEvent = value; target.onEvent = value; return true; }
          target[prop] = value;
          return true;
        },
        get(target, prop) {
          if (prop === 'onEvent') return extra.onEvent;
          return target[prop];
        },
      });
    };

    // 清理可能因异常残留的旧截图，确保本目录只反映本次结果。
    for (const name of fs.readdirSync(SHOT_DIR)) {
      if (/^wb-intl-.*\.png$/.test(name)) {
        try { fs.unlinkSync(path.join(SHOT_DIR, name)); } catch (_) {}
      }
    }

    matrix = await verify(browserCall, devFactory, origin, browser, shots, fixture.checkinRequests);
    assert.equal(matrix.length, VIEWPORTS.length * THEMES.length, '验收矩阵数量不完整');

    const manifest = {
      generated_at: new Date().toISOString(),
      url: AUTH_URL,
      viewports: VIEWPORTS.map(({label, width, height, touch}) => ({label, width, height, touch})),
      themes: THEMES.map(item => item.theme),
      total_scenarios: matrix.length,
      scenarios: matrix,
      screenshots: shots,
    };
    fs.writeFileSync(path.join(SHOT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(`WorkBuddy 国际站四端双主题验收 ${matrix.length}/${matrix.length} 场景通过，截图 ${shots.length} 张保存在 ${SHOT_DIR}`);
  } finally {
    try { if (cdp && (cdp.readyState === WebSocket.OPEN || cdp.readyState === WebSocket.CONNECTING)) cdp.close(); } catch (_) {}
    try {
      if (browser && browser.exitCode === null && browser.signalCode === null) {
        try { browser.kill('SIGTERM'); } catch (_) {}
        if (browserExit) {
          await Promise.race([browserExit, pause(2500)]);
        }
        if (browser.exitCode === null && browser.signalCode === null) {
          try { browser.kill('SIGKILL'); } catch (_) {}
          if (browserExit) await Promise.race([browserExit, pause(1500)]);
        }
      }
    } catch (_) {}
    try {
      if (fixture) await fixture.close();
    } catch (_) {}
    try {
      for (const socket of sockets) {
        try { socket.destroy(); } catch (_) {}
      }
    } catch (_) {}
    try {
      if (profile) await fs.promises.rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    } catch (_) {}
  }
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
