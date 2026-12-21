'use strict';
// 用量刷新 100× 与多积分池四端真机 QA：托管真实静态产物，用 /tmp/chromium 纯 CDP 实拍验收。
// 覆盖桌面 1440×900、iPad 横屏 1024×768、iPad 竖屏 768×1024、手机 390×844 共 4 端 5 张截图。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const chromiumBin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const shotDir = path.resolve(
  process.env.SHOT_DIR || path.join(
    __dirname,
    '../home/.engine-accounts/agy/c2696b3085554f1db894e08956e654fc/.gemini/antigravity-cli/brain/7a539365-d342-412e-95f6-b4a778cc5ca8/scratch/qa_shots'  // privacy-audit: ignore
  )
);
const mime = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

const CN_RATE_HINT = { model: 'deepseek-v4.1-flash', rate: 0.11, rate_tag: '0.11×' };
const INTL_RATE_HINT = { model: 'deepseek-v4.1-flash-sg', rate: 0.03, rate_tag: '0.03×' };

function cnTodayKey() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

// 构造含 3 个独立积分池（WB 国内 6,015 / WB 国际 640 / Qoder 500）与 1 个订阅引擎的响应数据。
function makeQuotas() {
  const updated = Date.now();
  const agyWindows = [
    { window: '5h', label: 'Gemini · 5h', used_pct: 21 },
    { window: 'weekly', label: 'Gemini · 周', used_pct: 38 },
  ];
  const agyAccount = {
    account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true,
    plan: 'Ultra', account: 'main@example.com', windows: agyWindows, updated_at: updated,
  };
  const wbCnAccount = {
    account_id: 'wb-cn', account_label: '国内主号', is_active: true, logged_in: true,
    display_mode: 'credits', credits_total: 6015, credits_capacity: 10000, windows: [],
    credit_rate_hint: CN_RATE_HINT, updated_at: updated,
  };
  const wbIntlAccount = {
    account_id: 'wb-intl', account_label: '国际主号', is_active: true, logged_in: true,
    display_mode: 'credits', credits_total: 640, credits_capacity: 2000, windows: [],
    credit_rate_hint: INTL_RATE_HINT, updated_at: updated,
  };
  const qoderAccount = {
    account_id: 'qd-1', account_label: 'Qoder 主号', is_active: true, logged_in: true,
    display_mode: 'credits', credits_total: 500, credits_capacity: 2000, windows: [], updated_at: updated,
  };
  return [
    {
      engine: 'agy', name: 'Antigravity', installed: true, logged_in: true, plan: 'Ultra',
      account_count: 1, active_account_id: 'agy-main', windows: agyWindows, updated_at: updated,
      accounts_quotas: [agyAccount],
    },
    {
      engine: 'workbuddy', name: 'WorkBuddy 国内', installed: true, logged_in: true,
      display_mode: 'credits', plan: '中国站', account_count: 1, active_account_id: 'wb-cn',
      credits_total: 6015, credits_capacity: 10000, windows: [], credit_rate_hint: CN_RATE_HINT,
      updated_at: updated, accounts_quotas: [wbCnAccount],
    },
    {
      engine: 'workbuddy_intl', name: 'WorkBuddy 国际', installed: true, logged_in: true,
      display_mode: 'credits', plan: '国际站 · Pro', account_count: 1, active_account_id: 'wb-intl',
      credits_total: 640, credits_capacity: 2000, windows: [], credit_rate_hint: INTL_RATE_HINT,
      updated_at: updated, accounts_quotas: [wbIntlAccount],
    },
    {
      engine: 'qoder', name: 'Qoder', installed: true, logged_in: true,
      display_mode: 'credits', plan: 'Pro', account_count: 1, active_account_id: 'qd-1',
      credits_total: 500, credits_capacity: 2000, windows: [],
      updated_at: updated, accounts_quotas: [qoderAccount],
    },
  ];
}

// 与前端趋势/排行/单日数据口径兼容的 7 天统计样例，总量控制在约 33.3k Tokens。
function makeAnalytics(days = 7) {
  const [year, month, day] = cnTodayKey().split('-').map(Number);
  const end = Date.UTC(year, month - 1, day);
  const daily = Array.from({ length: days }, (_, index) => {
    const date = new Date(end - (days - 1 - index) * 86400000).toISOString().slice(0, 10);
    const tokens = 3800 + index * 520;
    const inputTokens = Math.round(tokens * 0.82);
    const cachedTokens = Math.round(inputTokens * 0.63);
    const outputTokens = tokens - inputTokens;
    const costUsd = Number((tokens / 100000).toFixed(6));
    return {
      date, tokens, input_tokens: inputTokens, cached_tokens: cachedTokens, output_tokens: outputTokens,
      cost_usd: costUsd, turns: 7,
      by_engine: [
        { engine: 'agy', turns: 4, avg_ms: 810, tokens: Math.round(tokens * 0.58), share_pct: 58, cost_usd: Number((costUsd * 0.58).toFixed(6)) },
        { engine: 'workbuddy', turns: 3, avg_ms: 920, tokens: tokens - Math.round(tokens * 0.58), share_pct: 42, cost_usd: Number((costUsd * 0.42).toFixed(6)) },
      ],
      by_model: [
        {
          engine: 'workbuddy', model: 'deepseek-v4.1-flash', turns: 3, tokens: Math.round(tokens * 0.4),
          input_tokens: Math.round(tokens * 0.33), cached_tokens: Math.round(tokens * 0.2), output_tokens: Math.round(tokens * 0.07),
          cost_usd: Number((costUsd * 0.4).toFixed(6)), cost_known: true, cache_hit_pct: 61,
          pricing: { pricing_known: true, in_per_1m: 2.5, cache_per_1m: 0.25, out_per_1m: 15 },
        },
        {
          engine: 'workbuddy_intl', model: 'deepseek-v4.1-flash-sg', turns: 2, tokens: Math.round(tokens * 0.2),
          input_tokens: Math.round(tokens * 0.17), cached_tokens: Math.round(tokens * 0.1), output_tokens: Math.round(tokens * 0.03),
          cost_usd: Number((costUsd * 0.2).toFixed(6)), cost_known: true, cache_hit_pct: 58,
          pricing: { pricing_known: true, in_per_1m: 1.5, cache_per_1m: 0.15, out_per_1m: 9 },
        },
        {
          engine: 'agy', model: 'gemini-3-pro', turns: 2, tokens: tokens - Math.round(tokens * 0.6),
          input_tokens: Math.round(tokens * 0.33), cached_tokens: Math.round(tokens * 0.2), output_tokens: Math.round(tokens * 0.07),
          cost_usd: Number((costUsd * 0.4).toFixed(6)), cost_known: true, cache_hit_pct: 64,
          pricing: { pricing_known: true, in_per_1m: 2.5, cache_per_1m: 0.25, out_per_1m: 15 },
        },
      ],
    };
  });
  const totals = daily.reduce((sum, item) => ({
    total_tokens: sum.total_tokens + item.tokens,
    today_tokens: item.tokens,
    input_tokens: sum.input_tokens + item.input_tokens,
    cached_tokens: sum.cached_tokens + item.cached_tokens,
    output_tokens: sum.output_tokens + item.output_tokens,
    cost_usd: Number((sum.cost_usd + item.cost_usd).toFixed(6)),
    turns: sum.turns + item.turns,
  }), { total_tokens: 0, today_tokens: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: 0, turns: 0 });
  totals.cache_hit_pct = totals.input_tokens ? Number((totals.cached_tokens * 100 / totals.input_tokens).toFixed(1)) : 0;
  const byEngine = [
    { engine: 'agy', turns: days * 4, avg_ms: 810, tokens: Math.round(totals.total_tokens * 0.58), share_pct: 58, cost_usd: Number((totals.cost_usd * 0.58).toFixed(6)) },
    { engine: 'workbuddy', turns: days * 3, avg_ms: 920, tokens: totals.total_tokens - Math.round(totals.total_tokens * 0.58), share_pct: 42, cost_usd: Number((totals.cost_usd * 0.42).toFixed(6)) },
  ];
  const byModel = [
    {
      engine: 'workbuddy', model: 'deepseek-v4.1-flash', turns: days * 3, tokens: Math.round(totals.total_tokens * 0.4),
      input_tokens: Math.round(totals.input_tokens * 0.4), cached_tokens: Math.round(totals.cached_tokens * 0.4), output_tokens: Math.round(totals.output_tokens * 0.4),
      cost_usd: Number((totals.cost_usd * 0.4).toFixed(6)), cost_known: true, cache_hit_pct: 61,
      pricing: { pricing_known: true, in_per_1m: 2.5, cache_per_1m: 0.25, out_per_1m: 15 },
    },
    {
      engine: 'workbuddy_intl', model: 'deepseek-v4.1-flash-sg', turns: days * 2, tokens: Math.round(totals.total_tokens * 0.2),
      input_tokens: Math.round(totals.input_tokens * 0.2), cached_tokens: Math.round(totals.cached_tokens * 0.2), output_tokens: Math.round(totals.output_tokens * 0.2),
      cost_usd: Number((totals.cost_usd * 0.2).toFixed(6)), cost_known: true, cache_hit_pct: 58,
      pricing: { pricing_known: true, in_per_1m: 1.5, cache_per_1m: 0.15, out_per_1m: 9 },
    },
    {
      engine: 'agy', model: 'gemini-3-pro', turns: days * 2, tokens: totals.total_tokens - Math.round(totals.total_tokens * 0.6),
      input_tokens: totals.input_tokens - Math.round(totals.input_tokens * 0.6), cached_tokens: totals.cached_tokens - Math.round(totals.cached_tokens * 0.6), output_tokens: totals.output_tokens - Math.round(totals.output_tokens * 0.6),
      cost_usd: Number((totals.cost_usd * 0.4).toFixed(6)), cost_known: true, cache_hit_pct: 64,
      pricing: { pricing_known: true, in_per_1m: 2.5, cache_per_1m: 0.25, out_per_1m: 15 },
    },
  ];
  return {
    days, daily, totals, by_engine: byEngine, by_model: byModel,
    all_time_by_engine: { agy: { turns: days * 4 }, workbuddy: { turns: days * 3 } },
  };
}

function makeSummary(days = 7) {
  const analytics = makeAnalytics(days);
  return {
    cache_schema_version: 2,
    days,
    analytics,
    usage: analytics,
    quotas: makeQuotas(),
    custom_providers: [],
    gateways: [],
    active_cooldowns: [],
    exit_traffic: [],
  };
}

const frame = (opcode, payload) => Buffer.concat([
  Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]),
  payload,
]);
const sendWs = (socket, msg) => socket.write(frame(1, Buffer.from(JSON.stringify(msg))));

async function until(probe, label, timeout = 8000) {
  for (const end = performance.now() + timeout; performance.now() < end;) {
    const found = await probe();
    if (found) return found;
    await wait(30);
  }
  throw new Error('等待超时：' + label);
}

async function main() {
  if (!(await fs.access(chromiumBin).then(() => true, () => false))) throw new Error('未找到 Chromium：' + chromiumBin);
  await fs.mkdir(shotDir, { recursive: true });

  const summaryRequests = [];
  const sockets = new Set();
  let server = null;
  let browser = null;
  let cdp = null;
  let profile = null;
  let browserExited = null;

  const engines = () => [
    { id: 'agy', name: 'Antigravity', installed: true, logged_in: true, default_model: 'gemini-3-pro', preset_models: [{ id: 'gemini-3-pro', label: 'Gemini 3 Pro' }], efforts: [''] },
    { id: 'workbuddy', name: 'WorkBuddy 国内', installed: true, logged_in: true, default_model: 'deepseek-v4.1-flash', preset_models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' }], efforts: [''] },
    { id: 'workbuddy_intl', name: 'WorkBuddy 国际', installed: true, logged_in: true, default_model: 'deepseek-v4.1-flash-sg', preset_models: [{ id: 'deepseek-v4.1-flash-sg', label: 'DeepSeek V4.1 Flash SG' }], efforts: [''] },
    { id: 'qoder', name: 'Qoder', installed: true, logged_in: true, default_model: 'qoder-pro', preset_models: [{ id: 'qoder-pro', label: 'Qoder Pro' }], efforts: [''] },
  ];
  const engineAccounts = {
    agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }] },
    workbuddy: { active: 'wb-cn', items: [{ id: 'wb-cn', name: '国内主号' }] },
    workbuddy_intl: { active: 'wb-intl', items: [{ id: 'wb-intl', name: '国际主号' }] },
    qoder: { active: 'qd-1', items: [{ id: 'qd-1', name: 'Qoder 主号' }] },
  };

  try {
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
      if (url.pathname === '/api/auth/status') return json({ ok: true, enabled: false, unlocked: true, has_password: false });
      if (url.pathname === '/api/bootstrap') return json({
        threads: [], thread_history_enabled: true,
        workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
        engines: engines(), engine_accounts: engineAccounts, default_account_meta: {},
        exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }],
        context_windows: {}, ui_prefs: {},
      });
      if (url.pathname === '/api/usage/summary') {
        const days = Number(url.searchParams.get('days') || 7);
        const streamMulti = url.searchParams.get('stream_multi') === '1';
        summaryRequests.push({ url: req.url, streamMulti, at: performance.now() });
        return json(makeSummary(days));
      }
      if (url.pathname === '/api/usage/agy/quota-query' || url.pathname === '/api/usage/agy-query') {
        return json({ ok: true, queried_model: '', quota: makeQuotas()[0] });
      }
      if (url.pathname === '/api/ui-prefs') return json({ ui_prefs: {} });
      if (url.pathname === '/api/inbox') return json({ items: [] });
      if (url.pathname === '/sw.js') return res.writeHead(200, { 'Content-Type': mime['.js'] }).end('// 真机验收不启用服务工作线程缓存');
      if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
      if (url.pathname.startsWith('/api/')) return json({ ok: true });
      const asset = url.pathname === '/' ? '/index.html' : url.pathname.startsWith('/static/') ? url.pathname.slice(7) : '';
      if (asset) {
        try {
          const file = path.join(staticRoot, asset);
          return res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(await fs.readFile(file));
        } catch { /* 静态资源缺失时统一落入 404 */ }
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (req, socket) => {
      if (new URL(req.url, 'http://127.0.0.1').pathname !== '/ws/events') return socket.destroy();
      const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sockets.add(socket);
      socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
      socket.on('data', data => { if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(frame(8, Buffer.from([1000 >> 8, 1000 & 255]))); });
      sendWs(socket, { type: 'events_snapshot', threads: [], context_windows: {} });
    });

    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-usage-refresh-pools-'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;

    browser = spawn(chromiumBin, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    let browserError = null;
    browser.on('error', error => { browserError = error; });
    browserExited = new Promise(resolve => browser.once('close', resolve));
    const [port, wsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      return value.trim() ? value.trim().split('\n') : null;
    }, 'Chromium 调试端口', 10000);

    cdp = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    await once(cdp, 'open');
    let seq = 0;
    const pending = new Map(), listeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.sessionId && listeners.has(message.sessionId)) listeners.get(message.sessionId)(message);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 12000);
      pending.set(id, response => {
        clearTimeout(timer);
        pending.delete(id);
        if (response.error) reject(new Error(method + ': ' + response.error.message));
        else resolve(response.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const viewports = [
      { width: 1440, height: 900, label: '桌面 1440×900', file: 'usage_desktop_1440x900.png' },
      { width: 1024, height: 768, label: 'iPad 横屏 1024×768', file: 'usage_ipad_landscape_1024x768.png' },
      { width: 768, height: 1024, label: 'iPad 竖屏 768×1024', file: 'usage_ipad_portrait_768x1024.png' },
      { width: 390, height: 844, label: '手机 390×844', file: 'usage_mobile_390x844.png', overviewFile: 'usage_mobile_overview_390x844.png' },
    ];

    for (const [index, vp] of viewports.entries()) {
      const { width, height, label } = vp;
      const narrow = width <= 860;
      const touch = width <= 1024;
      const pageErrors = [];
      const consoleErrors = [];
      let browserContextId = '';
      summaryRequests.length = 0;

      {
        const created = await dev('Target.createBrowserContext');
        browserContextId = created.browserContextId;
      }
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
      listeners.set(sessionId, event => {
        if (event.method === 'Runtime.exceptionThrown') {
          pageErrors.push(event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text || '未知运行时异常');
        }
        if (event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error') {
          consoleErrors.push((event.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' '));
        }
      });
      const session = (method, params) => dev(method, params, sessionId);
      const evaluate = async expression => {
        const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      };

      try {
        await session('Runtime.enable');
        await session('Page.enable');
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: "window.__uncaughtErrors=[];window.addEventListener('error',e=>window.__uncaughtErrors.push(e.message||String(e)));window.addEventListener('unhandledrejection',e=>window.__uncaughtErrors.push(String(e.reason||e)));try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped',at:1}));localStorage.setItem('tailai_theme','light');}catch(_){}",
        });
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch });
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
        await session('Page.navigate', { url: origin + '/?vp=' + index });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区'"), label + ' 工作台初始化');
        await evaluate("document.body.classList.remove('onboarding-open'); const o=document.querySelector('#onboardingOverlay'); if(o) o.hidden=true;");
        await evaluate("document.querySelector('#topUsageBtn').click()");
        await until(() => evaluate("Boolean(document.querySelector('[data-usage-workbench]'))"), label + ' 用量与配额工作台渲染');
        await until(() => evaluate("document.querySelectorAll('.usage-hero-card').length >= 5"), label + ' 积分池 Hero 卡组渲染');
        await wait(160);

        // 读取刷新按钮几何与文本状态，校验中心命中、零折行与零裁切。
        const readRefreshBtn = () => evaluate(`(() => {
          const btn = document.querySelector('#refreshUsageBtn');
          if (!btn) return null;
          const rect = btn.getBoundingClientRect();
          const cs = getComputedStyle(btn);
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          // 仅统计文本节点行盒，避免按钮内 SVG 图标被误计为额外一行。
          const rects = [];
          const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!(node.textContent || '').trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const item of range.getClientRects()) {
              if (item.width > 0 && item.height > 0) rects.push(item);
            }
          }
          return {
            label: btn.textContent.trim(),
            width: rect.width,
            height: rect.height,
            hitOk: Boolean(hit && (hit === btn || btn.contains(hit))),
            scrollWidth: btn.scrollWidth,
            clientWidth: btn.clientWidth,
            scrollHeight: btn.scrollHeight,
            clientHeight: btn.clientHeight,
            whiteSpace: cs.whiteSpace,
            lines: rects.length,
            textHeight: rects.reduce((max, item) => Math.max(max, item.height), 0),
            lineHeight: parseFloat(cs.lineHeight) || 0,
          };
        })()`);
        const assertRefreshBtnGeometry = (info, phase) => {
          assert.ok(info, `${label} ${phase}缺少 #refreshUsageBtn`);
          assert.equal(info.hitOk, true, `${label} ${phase}刷新按钮中心被遮挡`);
          assert.equal(info.whiteSpace, 'nowrap', `${label} ${phase}刷新按钮必须禁止折行`);
          assert.ok(info.scrollWidth <= info.clientWidth + 1, `${label} ${phase}刷新按钮出现横向裁切：${info.scrollWidth} > ${info.clientWidth}`);
          assert.ok(info.scrollHeight <= info.clientHeight + 1, `${label} ${phase}刷新按钮出现纵向裁切：${info.scrollHeight} > ${info.clientHeight}`);
          assert.ok(info.lines <= 1, `${label} ${phase}刷新按钮文字折行为 ${info.lines} 行`);
          assert.ok(!info.lineHeight || info.textHeight <= info.lineHeight * 1.35, `${label} ${phase}刷新按钮文字高度超出单行`);
        };

        const assertRateRows = async phase => {
          const rows = await evaluate(`(() => [...document.querySelectorAll('.usage-hc-rate')].map(el => {
            const core = el.querySelector('.usage-hc-rate-core');
            const model = el.querySelector('.usage-hc-rate-model');
            const coreRect = core?.getBoundingClientRect();
            const modelRect = model?.getBoundingClientRect();
            return {
              title: el.getAttribute('title') || '',
              coreText: core?.textContent.trim() || '',
              coreScrollWidth: core?.scrollWidth || 0,
              coreClientWidth: core?.clientWidth || 0,
              coreFlexShrink: core ? getComputedStyle(core).flexShrink : '',
              modelText: model?.textContent.trim() || '',
              overlap: Boolean(coreRect && modelRect && coreRect.right > modelRect.left + 1),
              fullText: el.textContent.replace(/\\s+/g, ' ').trim(),
            };
          }))()`);
          assert.ok(rows.length >= 2, `${label} ${phase}应渲染 2 条真实倍率折算行`);
          for (const row of rows) {
            assert.ok(row.coreScrollWidth <= row.coreClientWidth + 1, `${label} ${phase}核心折算行被裁切：${row.coreText} (${row.coreScrollWidth} > ${row.coreClientWidth})`);
            assert.equal(row.coreFlexShrink, '0', `${label} ${phase}核心折算行必须 flex-shrink: 0`);
            assert.equal(row.overlap, false, `${label} ${phase}核心折算行与模型名重叠：${row.coreText}`);
          }
          const allCore = rows.map(row => row.coreText).join(' | ');
          assert.ok(allCore.includes('约可调 54.7k 次 · 0.11×'), `${label} ${phase}未完整展示 0.11× 倍率：${allCore}`);
          assert.ok(allCore.includes('约可调 21.3k 次 · 0.03×'), `${label} ${phase}未完整展示 0.03× 倍率：${allCore}`);
          const allTitles = rows.map(row => row.title).join(' | ');
          assert.ok(allTitles.includes('按 DeepSeek V4.1 Flash (0.11×) 折算约可调用 54,681 次'), `${label} ${phase}折算 title 丢失完整模型名或精确次数：${allTitles}`);
          assert.ok(allTitles.includes('按 DeepSeek V4.1 Flash SG (0.03×) 折算约可调用 21,333 次'), `${label} ${phase}国际池折算 title 丢失完整模型名或精确次数：${allTitles}`);
          for (const row of rows) {
            assert.match(row.modelText, /^· DS V4\.1 Flash/, `${label} ${phase}模型名应紧凑简写后置：${row.modelText}`);
          }
        };

        const assertNoOverflow = async phase => {
          const state = await evaluate(`(() => ({
            doc: document.documentElement.scrollWidth - window.innerWidth,
            body: (document.querySelector('#sheetBody')?.scrollWidth || 0) - (document.querySelector('#sheetBody')?.clientWidth || 0),
          }))()`);
          assert.ok(state.doc <= 0, `${label} ${phase}页面横向溢出 ${state.doc}px`);
          assert.ok(state.body <= 1, `${label} ${phase}弹窗内容横向溢出 ${state.body}px`);
        };

        const clickRefreshAndVerify = async () => {
          const before = await readRefreshBtn();
          assertRefreshBtnGeometry(before, '点击前');
          const beforeCount = summaryRequests.length;
          const center = await evaluate(`(() => {
            const btn = document.querySelector('#refreshUsageBtn');
            const rect = btn.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          })()`);
          const clickedAt = performance.now();
          await session('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y });
          await session('Input.dispatchMouseEvent', { type: 'mousePressed', x: center.x, y: center.y, button: 'left', clickCount: 1 });
          await session('Input.dispatchMouseEvent', { type: 'mouseReleased', x: center.x, y: center.y, button: 'left', clickCount: 1 });
          const hit = await until(() => {
            const row = summaryRequests.slice(beforeCount).find(item => item.streamMulti);
            return row || null;
          }, label + ' 流式强刷请求', 3000);
          assert.match(hit.url, /[?&]stream_multi=1(?:&|$)/, `${label} 刷新请求未携带 stream_multi=1：${hit.url}`);
          assert.match(hit.url, /[?&]force_quota=true(?:&|$)/, `${label} 刷新请求未携带 force_quota=true：${hit.url}`);
          await until(async () => {
            const info = await readRefreshBtn();
            return info && info.label.includes('✓ 刷新完成');
          }, label + ' 刷新完成反馈', 3000);
          const elapsed = performance.now() - clickedAt;
          assert.ok(elapsed <= 1500, `${label} 刷新完成耗时 ${elapsed.toFixed(0)}ms 超过极速阈值 1500ms`);
          const done = await readRefreshBtn();
          assert.match(done.label, /刷新完成/, `${label} 刷新后按钮未展示完成态`);
          assertRefreshBtnGeometry(done, '刷新完成态');
          return elapsed;
        };

        if (!narrow) {
          // 桌面与 iPad：先核对 Hero 卡核心折算行，再实拍，最后验证刷新按钮。
          await assertRateRows('概览态');
          await evaluate("document.querySelector('#sheetBody')?.scrollTo(0, 0); const dp = document.querySelector('.usage-detail-pane'); if (dp) dp.scrollTop = 0; true");
          await wait(80);
          await assertNoOverflow('截图前');
          const shot = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          await fs.writeFile(path.join(shotDir, vp.file), Buffer.from(shot.data, 'base64'));
          const elapsed = await clickRefreshAndVerify();
          await assertNoOverflow('刷新后');
          console.log(`${label}：核心折算行零裁切、刷新极速完成 ${elapsed.toFixed(0)}ms、截图已保存`);
        } else {
          // 手机：先核对顶栏多积分池紧凑摘要条，实拍列表态，再验证刷新，最后打开总览详情实拍。
          const strip = await evaluate(`(() => {
            const strip = document.querySelector('.usage-mob-kpi-strip');
            const item = strip?.querySelector('.usage-mob-kpi:nth-child(3)');
            const val = item?.querySelector('.usage-mob-kpi-val');
            const labelEl = item?.querySelector('.usage-mob-kpi-label');
            const bodyText = document.body.innerText || '';
            return {
              stripDisplay: strip ? getComputedStyle(strip).display : '',
              label: labelEl?.textContent.trim() || '',
              text: val?.textContent.trim() || '',
              title: val?.getAttribute('title') || '',
              scrollWidth: val?.scrollWidth || 0,
              clientWidth: val?.clientWidth || 0,
              values: [...document.querySelectorAll('.usage-mob-kpi-strip .usage-mob-kpi-val')].map(el => ({
                text: el.textContent.trim(), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
              })),
              bodyText,
            };
          })()`);
          assert.notEqual(strip.stripDisplay, 'none', `${label} 手机摘要条不可见`);
          assert.equal(strip.label, '分池积分', `${label} 三积分池摘要标签应为分池积分：${strip.label}`);
          assert.equal(strip.text, '6k / 640 / 500', `${label} 手机摘要条多池紧凑数值不符：${strip.text}`);
          assert.ok(strip.scrollWidth <= strip.clientWidth + 1, `${label} 手机积分摘要被省略截断：${strip.scrollWidth} > ${strip.clientWidth}`);
          for (const value of strip.values) {
            assert.ok(value.scrollWidth <= value.clientWidth + 1, `${label} 手机摘要项被省略截断：${value.text} (${value.scrollWidth} > ${value.clientWidth})`);
          }
          assert.ok(strip.title.includes('WorkBuddy 国内 6,015') && strip.title.includes('WorkBuddy 国际 640') && strip.title.includes('Qoder 500'),
            `${label} 手机积分摘要 title 未保留完整池名与精确积分：${strip.title}`);
          assert.ok(!/6,655|7,155/.test(strip.bodyText), `${label} 页面出现跨池相加积分 6,655 / 7,155`);

          await evaluate("(() => { document.querySelector('#sheetBody')?.scrollTo(0, 0); const mp = document.querySelector('.usage-master-pane'); if (mp) mp.scrollTop = 0; return true; })()");
          await wait(80);
          await assertNoOverflow('列表态截图前');
          const listShot = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          await fs.writeFile(path.join(shotDir, vp.file), Buffer.from(listShot.data, 'base64'));
          const elapsed = await clickRefreshAndVerify();
          await assertNoOverflow('刷新后');

          await evaluate("document.querySelector('[data-usage-select=\"overview\"]').click()");
          await until(() => evaluate("document.querySelector('[data-usage-mobile-drawer]')?.classList.contains('is-open')"), label + ' 打开焦点总览抽屉');
          await until(() => evaluate("document.querySelectorAll('.usage-hc-rate-core').length >= 2"), label + ' 总览 Hero 折算行渲染');
          await assertRateRows('总览抽屉态');
          await wait(120);
          await assertNoOverflow('总览抽屉态');
          if (vp.overviewFile) {
            await evaluate("(() => { document.querySelector('#sheetBody')?.scrollTo(0, 0); const mb = document.querySelector('.usage-mobile-sheet-body'); if (mb) mb.scrollTop = 0; return true; })()");
            const overviewShot = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
            await fs.writeFile(path.join(shotDir, vp.overviewFile), Buffer.from(overviewShot.data, 'base64'));
            console.log(`${label}：分池摘要零截断（6k / 640 / 500）、核心折算行零裁切、刷新极速完成 ${elapsed.toFixed(0)}ms、2 张截图已保存`);
          } else {
            console.log(`${label}：分池摘要零截断、核心折算行零裁切、刷新极速完成 ${elapsed.toFixed(0)}ms、截图已保存`);
          }
        }

        const uncaught = await evaluate('window.__uncaughtErrors || []');
        assert.deepEqual(pageErrors, [], `${label} 捕获运行时异常：${pageErrors.join('; ')}`);
        assert.deepEqual(consoleErrors, [], `${label} 捕获控制台错误：${consoleErrors.join('; ')}`);
        assert.deepEqual(uncaught, [], `${label} 捕获未处理异常：${uncaught.join('; ')}`);
        for (const file of [vp.file, vp.overviewFile].filter(Boolean)) {
          const stat = await fs.stat(path.join(shotDir, file));
          assert.ok(stat.size > 10000, `${label} 截图 ${file} 体积异常：${stat.size}`);
        }
      } finally {
        if (browserContextId) {
          try { await dev('Target.disposeBrowserContext', { browserContextId }); } catch (_) { /* 上下文释放失败不阻断后续清理 */ }
        }
      }
    }
    console.log(`用量刷新与多积分池四端真机 QA 通过：4 端 5 张截图已覆盖保存至 ${shotDir}`);
  } finally {
    // 独立 try/catch 保证进程、socket、server 与临时目录零残留，且任一清理异常不影响其余步骤。
    if (cdp) {
      try { if (cdp.readyState === WebSocket.OPEN) cdp.close(); } catch (_) { /* 忽略 CDP 关闭异常 */ }
    }
    if (browser && browser.pid && browser.exitCode === null && browser.signalCode === null) {
      try {
        browser.kill();
        await Promise.race([browserExited || Promise.resolve(), wait(3000)]);
        if (browser.exitCode === null && browser.signalCode === null) {
          browser.kill('SIGKILL');
          await Promise.race([browserExited || Promise.resolve(), wait(1500)]);
        }
      } catch (_) { /* 忽略浏览器终止异常 */ }
    }
    try { for (const socket of sockets) socket.destroy(); } catch (_) { /* 忽略 socket 销毁异常 */ }
    if (server) {
      try {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 2000);
          server.close(() => { clearTimeout(timer); resolve(); });
        });
      } catch (_) { /* 忽略 server 关闭异常 */ }
    }
    if (profile) {
      try {
        await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error; // 忽略浏览器退出竞态导致的临时目录非空
      }
    }
  }
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exit(1);
});
