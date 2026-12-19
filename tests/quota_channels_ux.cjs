'use strict';
// 三端真机验收：设置凭据池 + 用量「额度与余额」弹窗。
// 单个无头 Chromium 实例通过 CDP 切换 6 个视口，本地静态服务模拟生产接口。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const staticDir = path.resolve(__dirname, '../static');
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const viewports = [[1440, 900, 'light'], [1440, 900, 'dark'], [1024, 768, 'light'],
  [820, 1180, 'light'], [390, 844, 'light'], [320, 640, 'light']];

// ---------- 生产关键场景数据 ----------
const official = {
  id: 'custom_openai_official', name: 'OpenAI 官方 API', has_key: true,
  base_url: 'https://api.openai.com/v1', masked_key: 'sk-…9f2a', protocol: 'openai-responses',
  models: ['gpt-5.1', 'gpt-5.1-mini', 'o6'], default_model: 'gpt-5.1',
  remote_quota_effective: {enabled: false, auto: false, preset: '', label: ''},
  today_cost_usd: 0, total_cost_usd: 24.81, today_tokens: 0, total_tokens: 35200000,
  total_limit_usd: 195, total_remaining_usd: 170.19, total_used_pct: 12.7
};
const stepQuota = {
  ok: true, provider_kind: 'air_outer', unlimited: false, total: 1000, used: 115.82,
  remaining: 884.18, used_pct: 11.6, remaining_pct: 88.4, currency: 'CNY',
  period_key: 'total', period_label: '累计', total_text: '¥1,000', used_text: '¥115.82',
  remaining_text: '¥884.18', updated_at: '2026-12-07T02:20:00Z'
};
const step = {
  id: 'custom_e76ed0e1', name: 'STEP', has_key: true, base_url: 'https://co.provider.example/v1',
  masked_key: '已保存', protocol: 'openai', models: ['gpt-5.1', 'claude-4.5-sonnet'],
  default_model: 'gpt-5.1',
  remote_quota_effective: {enabled: true, auto: true, preset: 'air_outer', label: 'Air Outer'},
  remote_quota: stepQuota,
  today_cost_usd: 0, total_cost_usd: 0, today_tokens: 30470882, total_tokens: 77050487
};
const agyForecast = (window, usedPct, tokens, cost, method, note, model) => ({
  engine: 'agy', account: '20X', window, group: 'Gemini Models', used_pct: usedPct,
  remaining_pct: Number((100 - usedPct).toFixed(1)), window_tokens: tokens, window_cost_usd: cost,
  sample_tokens: tokens, sample_cost_usd: cost, sample_pct: usedPct, cost_known: true,
  est_limit_tokens: Math.round(tokens / (usedPct / 100)), est_remaining_tokens: Math.round(tokens / (usedPct / 100) - tokens),
  est_limit_cost_usd: Number((cost / (usedPct / 100)).toFixed(2)),
  est_remaining_cost_usd: Number((cost / (usedPct / 100) - cost).toFixed(2)), method, note,
  model_breakdown: [{model, tokens, cost_usd: cost, cost_known: true, est_limit_tokens: Math.round(tokens / (usedPct / 100)),
    pricing: {pricing_known: true, in_per_1m: 4, cache_per_1m: 0.2, out_per_1m: 20}}]
});
const usage = {
  cache_schema_version: 2,
  quotas: [
    {engine: 'agy', name: 'Antigravity', logged_in: true, account: '20X', plan: 'Pro',
      note: '额度每 5 小时滚动重置；上游快照 UTC 2026-12-07 02:12', updated_at: 1796609567,
      windows: [{label: 'Gemini Models 5h', window: '5h', used_pct: 12.6},
        {label: 'Gemini Models weekly', window: 'weekly', used_pct: 17.8}],
      forecasts: [
        agyForecast('5h', 12.6, 244624914, 101.99, 'delta', '增量校准：本周期 +5% 对应本机 12 轮消耗', 'gemini-4-carbon-high'),
        agyForecast('weekly', 17.8, 284474507, 119.91, 'window', '按对齐窗口本机 151 轮累计消耗推算', 'gemini-4-neon-xhigh')
      ]},
    {engine: 'droid', name: 'Factory Droid', logged_in: true, plan: 'Standard',
      windows: [{label: 'Standard · 5 小时窗口', window: '5h', used_pct: 5},
        {label: 'Standard · 7 天周限额', window: 'weekly', used_pct: 1},
        {label: 'Standard · 月度限额', window: 'monthly', used_pct: 10}]},
    {engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits',
      credits_total: '4,180', credits_capacity: '5,000', credits_used: '820', credits_used_pct: 16.4,
      windows: [{label: '每日积分', window: 'daily', used_pct: 16}],
      checkin: {today_checked_in: true, daily_credit: 100, streak_days: 6, auto_enabled: true, next_run_label: '明日 09:10'}},
    {engine: 'codex', name: 'Codex', logged_in: true, plan: 'Pro', is_gateway_binding: true,
      provider_id: 'custom_openai_official',
      windows: [{label: '5 小时窗口', used_pct: 22}, {label: '7 天周限额', used_pct: 41}],
      accounts_quotas: [{account_id: 'default', account_label: '默认账号', logged_in: true, is_active: true,
        plan: 'Pro', windows: [{label: '5 小时窗口', used_pct: 22}], updated_at: 1796608800}]},
    {engine: 'pi', name: 'Pi', logged_in: true, plan: 'Pi', is_gateway_binding: true,
      provider_id: 'custom_e76ed0e1',
      windows: [{label: '5 小时窗口', used_pct: 8}, {label: '7 天周限额', used_pct: 19}],
      accounts_quotas: [{account_id: 'default', account_label: '默认账号', logged_in: true, is_active: true,
        plan: 'Pi', windows: [{label: '5 小时窗口', used_pct: 8}], updated_at: 1796609100}]},
    {engine: 'claude', name: 'Claude', logged_in: false, windows: []}
  ],
  exit_traffic: [],
  analytics: {days: 7,
    totals: {total_tokens: 128400000, today_tokens: 30470882, cache_hit_pct: 63.4,
      cached_tokens: 41000000, cost_usd: 104.2, turns: 37},
    daily: [],
    by_engine: [
      {engine: 'agy', today_tokens: 12000000, today_cost_usd: 60, tokens: 68000000, cost_usd: 104.2, share_pct: 53, turns: 20, avg_ms: 4200},
      {engine: 'droid', today_tokens: 9000000, today_cost_usd: 0, tokens: 41000000, cost_usd: 0, share_pct: 32, turns: 9, avg_ms: 3100},
      {engine: 'workbuddy', today_tokens: 9470882, today_cost_usd: 0, tokens: 19400000, cost_usd: 0, share_pct: 15, turns: 8, avg_ms: 2800}
    ],
    by_model: [],
    all_time_by_engine: {agy: {turns: 210}, droid: {turns: 96}, workbuddy: {turns: 64}}
  },
  custom_providers: [official, step],
  gateways: {}
};
const bootstrap = {
  threads: [], context_windows: {}, workspaces: [{id: 'demo', name: '测试项目', path: '/test/demo'}],
  engine_accounts: {
    codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
    pi: {active: 'default', items: [{id: 'default', name: '默认账号'}]}
  },
  engines: [
    {id: 'agy', name: 'Antigravity', logged_in: true, preset_models: []},
    {id: 'codex', name: 'Codex', logged_in: true, preset_models: []},
    {id: 'claude', name: 'Claude', logged_in: false, preset_models: []},
    {id: 'droid', name: 'Factory Droid', logged_in: true, preset_models: []},
    {id: 'workbuddy', name: 'WorkBuddy', logged_in: true, preset_models: []},
    {id: 'pi', name: 'Pi', logged_in: true, preset_models: []}
  ],
  exits: [
    {id: 'direct', name: 'Oracle SG', short_name: '新加坡直出', mode: 'direct'},
    {id: 'proxy_a', name: 'PROXY_LEGACY L2 美国', short_name: 'PROXY_LEGACY L2', mode: 'socks5', upstream_host: '127.0.0.1', upstream_port: 1080}
  ],
  custom_providers: [official, step],
  remote_quota_presets: [
    {id: 'air_outer', name: 'Air Outer', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'openai_billing', name: 'OpenAI Billing', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'deepseek', name: 'DeepSeek', default_method: 'GET', default_auth_type: 'bearer'},
    {id: 'custom', name: '自定义 JSON 字段映射', default_method: 'GET', default_auth_type: 'bearer'}
  ],
  provider_presets: [{id: 'deepseek', name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1',
    default_model: 'deepseek-chat', remote_quota_preset: 'deepseek'}],
  local_title_models: [], model_metadata_overrides: {}, local_gateways: [], gateway_plugin_config: {},
  custom_exits: {}, admin_panel_url: '', gateway_bindings: {},
  workbench_customization: {admin_panel_url: '', custom_pty_logins: [], extra_skill_dirs: {}, extra_auth_domains: [],
    translate_mode: 'google', translate_provider: '', translate_model: '', translate_exit: '', subagent_aliases: {}},
  ui_prefs: {show_local_gateways: true}
};

// ---------- 页面内几何与字号审计 ----------
function pageLayoutAudit() {
  const problems = [];
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth) problems.push(`页面横向溢出 ${doc.scrollWidth}>${doc.clientWidth}`);
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  for (const el of [document.querySelector('#settingsPane'), document.querySelector('#sheetBody')]) {
    if (el && visible(el) && el.scrollWidth > el.clientWidth + 1) problems.push(`容器横向溢出 ${el.id} ${el.scrollWidth}>${el.clientWidth}`);
  }
  for (const el of document.querySelectorAll('#gatewaySavedCards .channel-card, .budget-card, section[aria-label="官方订阅配额"] > .quota-card, #customProviderForm')) {
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.left < -1 || rect.right > doc.clientWidth + 1) problems.push(`元素横向越界 ${el.className} ${Math.round(rect.left)}~${Math.round(rect.right)}`);
  }
  for (const group of document.querySelectorAll('#gatewaySavedCards, .budget-cards, section[aria-label="官方订阅配额"]')) {
    const cards = [...group.children].filter(el => el.matches('.channel-card, .quota-card') && visible(el));
    for (let i = 1; i < cards.length; i += 1) {
      const a = cards[i - 1].getBoundingClientRect(), b = cards[i].getBoundingClientRect();
      if (b.top < a.bottom - 1 && b.left < a.right - 1 && a.left < b.right - 1) problems.push(`卡片重叠 ${cards[i].className}`);
    }
  }
  for (const el of document.querySelectorAll('.seg-tab, .usage-summary-pill, .channel-mount-pill')) {
    if (visible(el) && el.scrollWidth > el.clientWidth + 1) problems.push('文本裁切：' + (el.textContent || '').trim().slice(0, 10));
  }
  return problems;
}
function pageFontAudit() {
  const bad = [];
  for (const el of document.querySelectorAll('#sheetBody input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), #sheetBody select, #sheetBody textarea')) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') continue;
    const size = parseFloat(getComputedStyle(el).fontSize);
    if (size < 16) bad.push((el.id || el.name || el.tagName) + ':' + size);
  }
  return bad;
}

// ---------- 本地静态服务与 mock ----------
const fixtureOf = theme => read('index.html').replace('<head>', `<head><script>
try {
  localStorage.setItem('tailai_theme', '${theme}');
  localStorage.setItem('tailai:usage:v1', ${JSON.stringify(JSON.stringify(usage))});
  window.__uxErrors = [];
  const nativeError = console.error.bind(console);
  console.error = (...args) => {
    window.__uxErrors.push(args.map(a => (a && a.stack) || String(a)).join(' '));
    nativeError(...args);
  };
  addEventListener('error', e => window.__uxErrors.push(String(e.message || e.error)));
  addEventListener('unhandledrejection', e => window.__uxErrors.push(String((e.reason && (e.reason.stack || e.reason.message)) || e.reason)));
} catch (err) {}
</script>`);
const refreshedQuota = {...stepQuota, used: 116.5, remaining: 883.5, used_pct: 11.7, remaining_pct: 88.3,
  used_text: '¥116.50', remaining_text: '¥883.50', updated_at: '2026-12-07T02:25:00Z'};
const quotaChecks = [];
const types = {'.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json'};
let fixture = '';
const upgraded = new Set();
const server = http.createServer(async (req, res) => {
  const {pathname} = new URL(req.url, 'http://localhost');
  const json = data => res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify(data));
  try {
    let body = '';
    for await (const part of req) body += part;
    if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type': types['.html']}).end(fixture);
    if (pathname === '/api/auth/status') return json({ok: true, enabled: false, unlocked: true, has_password: false});
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/usage/summary') return json(usage);
    if (pathname === '/api/ui-prefs') return json({ui_prefs: {}});
    if (pathname === '/api/gateways/discover') return json({ok: true, magpie: {ok: false}, sub2api: {ok: false}, generic: [], plugin_config: {}});
    if (pathname === '/api/custom-providers/test-remote-quota' && req.method === 'POST') {
      quotaChecks.push(JSON.parse(body || '{}'));
      return json({ok: true, remote_quota: refreshedQuota});
    }
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']}).end(read('sw.js'));
    if (pathname === '/manifest.webmanifest') return res.writeHead(200, {'Content-Type': types['.webmanifest']}).end(read('manifest.webmanifest'));
    if (pathname.startsWith('/static/')) {
      const file = path.resolve(staticDir, '.' + pathname.slice('/static'.length));
      if (file.startsWith(staticDir + path.sep) && fs.statSync(file, {throwIfNoEntry: false})?.isFile()) {
        return res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'}).end(fs.readFileSync(file));
      }
      return res.writeHead(404).end();
    }
    if (pathname.startsWith('/api/')) return json({});
    res.writeHead(404).end();
  } catch (err) {
    res.destroy(err);
  }
});
server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  upgraded.add(socket);
  socket.on('close', () => upgraded.delete(socket));
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.on('error', () => socket.destroy());
});

// ---------- 极简 CDP 客户端 ----------
function launchChromium() {
  const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-quota-ux-'));
  const child = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--window-size=1440,900', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
  const endpoint = new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chromium DevTools 启动超时')), 15000);
    child.stderr.on('data', chunk => {
      buffer += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Chromium 提前退出：' + code)); });
  });
  return {child, profile, endpoint};
}
async function connectCdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const listeners = [];
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
    } else {
      for (const listener of listeners) listener(message);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const next = ++id;
    pending.set(next, {resolve, reject});
    socket.send(JSON.stringify({id: next, method, params, ...(sessionId ? {sessionId} : {})}));
  });
  return {socket, send, listeners};
}

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const {child, profile, endpoint} = launchChromium();
  const {socket, send, listeners} = await connectCdp(await endpoint);
  const {targetId} = await send('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  let cdpErrors = [];
  listeners.push(message => {
    if (message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown')
      cdpErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      cdpErrors.push(message.params.args.map(arg => arg.value ?? arg.description ?? arg.type).join(' '));
  });
  async function evaluate(expression, awaitPromise = false) {
    const result = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise, userGesture: true}, sessionId);
    if (result.exceptionDetails) throw new Error('页面断言失败：' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text));
    return result.result?.value;
  }
  const call = fn => evaluate('(' + fn.toString() + ')()');
  async function waitFor(expression, label, timeout = 8000) {
    for (const end = Date.now() + timeout; Date.now() < end;) {
      if (await evaluate(`Boolean(${expression})`)) return;
      await sleep(50);
    }
    throw new Error('等待超时：' + label);
  }
  const clickJs = selector => `(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (!node) throw new Error('控件不存在：' + ${JSON.stringify(selector)}); node.scrollIntoView({block:'nearest'}); node.click(); return true; })()`;
  const shot = async file => {
    const {data} = await send('Page.captureScreenshot', {format: 'png', fromSurface: true}, sessionId);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    console.log('截图：' + file);
  };

  async function runViewport(width, height, theme, deep) {
    cdpErrors = [];
    await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: height}, sessionId);
    fixture = fixtureOf(theme);
    await send('Page.navigate', {url: `http://127.0.0.1:${port}/fixture/page?w=${width}&t=${theme}&v=${Date.now()}`}, sessionId);
    await waitFor(`document.readyState === 'complete' && !!document.querySelector('#topUsageBtn')`, '首屏加载');
    // 引导：展开侧栏 → 设置 → 模型与账号；bootstrap 尚未返回时反复切换页签重建。
    await evaluate(`(() => { const toggle = document.querySelector('#toggleSidebarBtn'); if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click(); document.querySelector('#sideSettingsBtn').click(); return true; })()`);
    await waitFor(`!!document.querySelector('#settingsPane')`, '设置弹窗未打开');
    for (let i = 0; i < 60; i += 1) {
      if (await evaluate(`document.querySelectorAll('#gatewaySavedCards .channel-card').length === 2`)) break;
      await evaluate(clickJs('[data-settings-tab="general"]'));
      await evaluate(clickJs('[data-settings-tab="auth"]'));
      await sleep(100);
    }
    await evaluate(`(() => { const section = document.querySelector('#independentApiSection'); if (!section) throw new Error('凭据池缺失'); section.open = true; section.scrollIntoView({block:'start', behavior:'auto'}); return true; })()`);
    await waitFor(`document.querySelectorAll('#gatewaySavedCards .channel-card').length === 2 && !document.querySelector('#customProviderForm')`, '凭据池初始态');

    const initial = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('#gatewaySavedCards .channel-card')];
      const byName = name => cards.find(card => card.innerText.includes(name));
      const stepCard = byName('STEP'), openaiCard = byName('OpenAI 官方 API');
      const openBtn = document.querySelector('#openNewChannelFormBtn');
      return {
        count: cards.length, form: !!document.querySelector('#customProviderForm'),
        openBtn: !!openBtn && openBtn.getClientRects().length > 0,
        stepText: stepCard?.innerText || '', stepCheck: !!stepCard?.querySelector('[data-check-provider-quota="custom_e76ed0e1"]'),
        openaiConfig: !!openaiCard?.querySelector('[data-edit-custom-quota="custom_openai_official"]')
      };
    })()`);
    assert.equal(initial.count, 2, '已保存渠道应为 2 个');
    assert.equal(initial.form, false, '初始状态不应渲染 #customProviderForm');
    assert.equal(initial.openBtn, true, '#openNewChannelFormBtn 初始不可见');
    assert.match(initial.stepText, /¥884\.18/, 'STEP 卡片未直接展示实时余额');
    assert.match(initial.stepText, /自动余额监控/, 'STEP 卡片未展示自动余额监控');
    assert.equal(initial.stepCheck, true, 'STEP 卡片缺少「↻ 查余额」');
    assert.equal(initial.openaiConfig, true, 'OpenAI 官方卡缺少「配置余额」');
    assert.deepEqual(await call(pageLayoutAudit), [], '凭据池列表布局异常');
    if (deep) {
      await evaluate(`document.querySelector('#gatewaySavedCards').scrollIntoView({block:'start', behavior:'auto'})`);
      await sleep(120);
      await shot('/tmp/ux_desktop_settings_list.png');
      await evaluate(`(() => {
        const card = document.querySelector('#gatewaySavedCards .channel-card');
        if (!card) throw new Error('已保存渠道卡片缺失');
        card.scrollIntoView({block: 'center', behavior: 'auto'});
        return true;
      })()`);
      await sleep(150);
      await shot('/tmp/ux_desktop_settings_cards.png');
      quotaChecks.length = 0;
      await evaluate(clickJs('[data-check-provider-quota="custom_e76ed0e1"]'));
      await waitFor(`document.querySelector('#gatewaySavedCards').innerText.includes('¥883.50')`, 'STEP 实时余额未更新');
      assert.equal(quotaChecks.length, 1, '实时查余额请求数量异常');
      assert.deepEqual(quotaChecks[0], {provider_id: 'custom_e76ed0e1'}, '实时查余额请求体不正确');
      await waitFor(`document.querySelector('#uxToast').hidden`, '余额刷新提示未消失');
    }

    await evaluate(clickJs('#openNewChannelFormBtn'));
    await waitFor(`!!document.querySelector('#customProviderForm')`, '新增表单未展开');
    const formState = await evaluate(`(() => {
      const form = document.querySelector('#customProviderForm');
      const bar = form.querySelector('.provider-preset-bar');
      const pills = bar ? [...bar.querySelectorAll('.effort-pills .mini-seg')] : [];
      const first = pills[0]?.getBoundingClientRect(), barRect = bar?.getBoundingClientRect();
      return {
        officialNodes: document.querySelectorAll('.official-preset, [data-official-preset]').length,
        firstPreset: pills[0]?.textContent.trim() || '', justifyContent: bar ? getComputedStyle(bar.querySelector('.effort-pills')).justifyContent : '',
        leftAligned: !!first && !!barRect && first.left - barRect.left <= 1,
        addBtnGone: !document.querySelector('#openNewChannelFormBtn'), closeBtn: !!document.querySelector('#closeCustomFormBtn')
      };
    })()`);
    assert.equal(formState.officialNodes, 0, '页面不应存在 .official-preset 或 [data-official-preset]');
    assert.equal(formState.firstPreset, 'OpenAI 官方', '供应商预设首项应为 OpenAI 官方');
    assert.ok(formState.leftAligned && formState.justifyContent === 'flex-start', '供应商预设首项未左对齐');
    assert.equal(formState.addBtnGone, true, '表单展开后不应保留新增按钮');
    assert.equal(formState.closeBtn, true, '表单缺少「收起」按钮');
    await evaluate(`document.querySelector('#customProviderForm').scrollIntoView({block:'start', behavior:'auto'})`);
    await sleep(100);
    assert.deepEqual(await call(pageLayoutAudit), [], '展开表单布局异常');
    if (width <= 820) {
      const fonts = await call(pageFontAudit);
      assert.deepEqual(fonts, [], '窄屏输入/选择框字号不足 16px：' + fonts.join('，'));
    }
    if (deep) {
      await shot('/tmp/ux_desktop_settings_form.png');
      await evaluate(clickJs('[data-provider-preset="deepseek"]'));
      await waitFor(`document.querySelector('#remoteQuotaDetails')?.open === true && document.querySelector('#cpRqPresetSel')?.value === 'deepseek'`, 'DeepSeek 预设未自动展开余额区');
      await evaluate(clickJs('[data-provider-preset="openai_official"]'));
      await waitFor(`document.querySelector('#customProviderForm')?.dataset.official === 'true'`, '未切换到 OpenAI 官方模式');
      const officialMode = await evaluate(`(() => { const form = document.querySelector('#customProviderForm'); return {
        title: form.querySelector('.channel-form-head strong')?.textContent || '',
        details: !!form.querySelector('#remoteQuotaDetails'), preset: !!form.querySelector('#cpRqPresetSel'),
        legacy: document.querySelectorAll('.official-preset, [data-official-preset]').length}; })()`);
      assert.match(officialMode.title, /OpenAI 官方 API/, '官方模式标题不正确');
      assert.equal(officialMode.details, true, '官方模式未渲染 #remoteQuotaDetails');
      assert.equal(officialMode.preset, true, '官方模式缺少余额预设选择器');
      assert.equal(officialMode.legacy, 0, '官方模式不应出现旧预设节点');
    }
    await evaluate(clickJs('#closeCustomFormBtn'));
    await waitFor(`!document.querySelector('#customProviderForm') && !!document.querySelector('#openNewChannelFormBtn')`, '表单未收起');
    await evaluate(`document.querySelector('#independentApiSection').scrollIntoView({block:'start', behavior:'auto'})`);

    await evaluate(clickJs('#sheetCloseBtn'));
    await waitFor(`document.querySelector('#sheetOverlay').hidden`, '设置未关闭');
    await evaluate(clickJs('#topUsageBtn'));
    await waitFor(`document.querySelector('#sheetTitle')?.textContent === '用量与配额' && !!document.querySelector('.usage-top-row')`, '用量弹窗未就绪');
    await evaluate(`document.querySelector('#sheetBody').scrollTop = 0`);
    assert.deepEqual(await call(pageLayoutAudit), [], '用量弹窗布局异常');
    if (width <= 820) {
      const fonts = await call(pageFontAudit);
      assert.deepEqual(fonts, [], '窄屏用量弹窗字号不足 16px：' + fonts.join('，'));
    }

    if (deep) {
      const state = await evaluate(`(() => {
        const tabs = [...document.querySelectorAll('.seg-tab')].map(btn => btn.textContent.trim());
        const native = document.querySelector('[aria-label="官方订阅配额"]');
        const cards = [...document.querySelectorAll('.budget-card')];
        const byName = name => cards.find(card => card.innerText.includes(name));
        const agy = [...document.querySelectorAll('.quota-card')].find(card => card.innerText.includes('Antigravity'));
        const agyFold = agy?.querySelector('.quota-details');
        const stepCard = byName('STEP'), openaiCard = byName('OpenAI 官方 API');
        const stepFold = stepCard?.querySelector('details.budget-local-details');
        return {
          tabs, hasOldStrip: !!document.querySelector('.usage-summary-strip'),
          forecastCards: document.querySelectorAll('.quota-forecast-card').length,
          nativeBrands: native ? [...native.querySelectorAll('.quota-brand')].map(node => node.innerText.trim()) : [],
          agyText: agy?.innerText || '', agyFoldText: agyFold?.textContent || '', agyFoldSummary: agyFold?.querySelector('summary')?.textContent.trim() || '',
          agyDetails: agy?.querySelectorAll('.quota-forecast-details').length || 0,
          cards: cards.length,
          stepFold: !!stepFold, stepFoldOpen: Boolean(stepFold?.open), openaiFold: !!openaiCard?.querySelector('details.budget-local-details'),
          stepRemotePanels: stepCard?.querySelectorAll('.budget-card-body > .budget-remote-panel').length || 0,
          stepChildren: stepCard?.querySelector('.budget-card-body')?.children.length || 0,
          openaiChildren: openaiCard?.querySelector('.budget-card-body')?.children.length || 0,
          stepText: stepCard?.innerText || '',
          stepFoldText: stepFold?.textContent || '',
          stepStrong: stepCard ? [...stepCard.querySelectorAll('.budget-stats strong')].map(node => node.textContent.trim()) : [],
          stepSmall: stepCard ? [...stepCard.querySelectorAll('.budget-stats small')].map(node => node.textContent.trim()) : [],
        };
      })()`);
      assert.deepEqual(state.tabs, ['额度与余额', '消耗统计'], '用量页签文案不正确');
      assert.equal(state.hasOldStrip, false, '精简后不应再渲染 .usage-summary-strip 摘要条');
      assert.equal(state.forecastCards, 0, '页面不应存在独立 .quota-forecast-card');
      assert.ok(!state.nativeBrands.some(name => /^Codex|^Pi\b/.test(name)), '官方订阅组出现重复 Codex/Pi 套娃卡：' + state.nativeBrands.join('，'));
      assert.equal(state.agyFoldSummary, '更多明细', 'Antigravity 卡片低频信息应收纳进「更多明细」折叠区');
      assert.match(state.agyFoldText, /东八区 \d{2}-\d{2} \d{2}:\d{2} 更新/, 'Antigravity 卡片未显示东八区时间');
      assert.doesNotMatch(state.agyFoldText, /UTC/);
      assert.ok(state.agyDetails > 0, 'Antigravity 卡片缺少内嵌预测单价拆解');
      assert.equal(state.cards, 2, 'API 渠道余额与预算应有 2 张卡');
      assert.equal(state.stepChildren, 1, 'STEP 卡片主区仅保留远端余额面板');
      assert.equal(state.openaiChildren, 1, 'OpenAI 卡片主区仅保留远端余额面板');
      assert.equal(state.stepRemotePanels, 1, 'STEP 卡片缺少远端余额面板');
      assert.equal(state.stepFold, true, 'STEP 卡片缺少折叠的本地消耗与挂载明细');
      assert.equal(state.openaiFold, true, 'OpenAI 卡片缺少折叠的本地消耗与挂载明细');
      assert.equal(state.stepFoldOpen, false, '本地消耗与挂载明细应默认折叠');
      assert.match(state.stepFoldText, /已挂：Pi/, 'STEP 折叠区缺少「已挂：Pi」胶囊');
      assert.ok(state.stepStrong.some(text => text.includes('Tokens')), 'STEP 折叠区未展示 Tokens');
      assert.ok(!state.stepStrong.some(text => text.includes('$0.00')), 'STEP 折叠区仍放大 $0.00');
      assert.ok(state.stepSmall.includes('未设置模型单价'), 'STEP 折叠区缺少「未设置模型单价」');
      await shot('/tmp/ux_desktop_usage_quotas.png');
      await evaluate(`(() => {
        const section = document.querySelector('.budget-section');
        if (!section) throw new Error('API 渠道余额与预算区缺失');
        section.scrollIntoView({block: 'start', behavior: 'auto'});
        return true;
      })()`);
      await sleep(150);
      await shot('/tmp/ux_desktop_usage_channels.png');
      const detailsOpen = await evaluate(`(() => {
        const agy = [...document.querySelectorAll('.quota-card')].find(card => card.innerText.includes('Antigravity'));
        const fold = agy?.querySelector('.quota-details');
        if (fold && !fold.open) fold.querySelector('summary')?.click();
        const details = agy?.querySelector('.quota-forecast-details');
        if (!details) throw new Error('Antigravity 单价拆解不存在');
        details.querySelector('summary').click();
        return {open: details.open, text: details.innerText};
      })()`);
      assert.equal(detailsOpen.open, true, '单价拆解点击后未展开');
      assert.match(detailsOpen.text, /gemini-4-carbon-high/, '单价拆解缺少模型明细');
      assert.match(detailsOpen.text, /\$4\/\$0\.2\/\$20/, '单价拆解缺少单价');
      await evaluate(`(() => {
        const card = [...document.querySelectorAll('.budget-card')].find(node => node.innerText.includes('OpenAI 官方 API'));
        const button = card?.querySelector('.budget-remote-empty [data-edit-custom-quota]');
        if (!button) throw new Error('配置余额查询按钮缺失');
        button.click();
        return true;
      })()`);
      await waitFor(`document.querySelector('#settingsPane')?.dataset.tab === 'auth'`, '未跨弹窗切到设置凭据池');
      await waitFor(`document.querySelector('#remoteQuotaDetails')?.open === true`, '跨弹窗未展开余额配置');
      await waitFor(`document.activeElement?.id === 'cpRqPresetSel'`, '跨弹窗未聚焦余额预设选择器');
      assert.equal(await evaluate(`document.querySelector('#independentApiSection')?.open === true`), true, '跨弹窗未展开凭据池');
      await evaluate(clickJs('#sheetCloseBtn'));
      await waitFor(`document.querySelector('#sheetOverlay').hidden`, '跨弹窗后设置未关闭');
      await evaluate(clickJs('#topUsageBtn'));
      await waitFor(`!!document.querySelector('.usage-top-row')`, '用量弹窗未重开');
      await evaluate(clickJs('[data-usage-tab="analytics"]'));
      await waitFor(`!!document.querySelector('.kpi-grid-3') && document.querySelector('[data-usage-tab="analytics"]')?.classList.contains('is-active')`, '消耗统计页签未渲染');
    }
    if (width === 390) {
      await evaluate(`document.querySelector('#sheetBody').scrollTop = 0`);
      await sleep(120);
      await shot('/tmp/ux_mobile_usage_quotas.png');
    }
    const overflow = await evaluate(`({scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth})`);
    assert.ok(overflow.scroll <= overflow.client, `页面横向溢出 ${overflow.scroll}>${overflow.client}`);
    const pageErrors = await evaluate(`window.__uxErrors.slice()`);
    assert.deepEqual(pageErrors, [], '页面 console.error/pageerror：' + pageErrors.join(' | '));
    assert.deepEqual(cdpErrors, [], 'CDP 捕获 console.error/pageerror：' + cdpErrors.join(' | '));
    console.log(`${width}×${height} ${theme} 通过（零溢出 / 零错误）`);
  }

  try {
    for (const [width, height, theme] of viewports)
      await runViewport(width, height, theme, width === 1440 && theme === 'light');
    console.log('全部 6 视口与核心交互验收通过');
  } finally {
    try { socket.close(); } catch (_) {}
    const closed = new Promise(resolve => child.once('close', resolve));
    child.kill();
    server.closeAllConnections();
    for (const wsSocket of upgraded) wsSocket.destroy();
    await Promise.race([new Promise(resolve => server.close(resolve)), sleep(2000)]);
    await Promise.race([closed, sleep(2000)]);
    try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); }
    catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error; }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
