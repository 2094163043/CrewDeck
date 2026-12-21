'use strict';
// 手机端输入框顶部状态细条 + 输入与工具 5 个子浮层（出口/模型/上下文/配额/速率）
// 返回、关闭与系统返回手势逐层退回专项真机 E2E。
// 真实构建产物 static/app.js + static/app.css + static/index.html + 本地接口桩 + Playwright Chromium。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');
const {chromium} = require(process.env.MOBILE_COMPOSER_PLAYWRIGHT_MODULE
  || '/data/apps/crewdeck-hub/home/.local/mcp-tools/node_modules/playwright');  // privacy-audit: ignore
const {buildDefaultApiMocks} = require('./helpers/browser_fixture.cjs');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const shotDir = path.join(root, 'backups/mobile-composer-back-status-20261220/qa');
const CHROMIUM = process.env.CHROMIUM_BIN
  || ['/data/apps/crewdeck-hub/bin/chromium', '/data/apps/tail-ai-hub/bin/chromium', '/tmp/chromium'].find(p => fs.existsSync(p))
  || '/tmp/chromium';
const THREAD_ID = 'a1b2c3d4e5f6';
const WORKSPACE = '/fixture/workspace';
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};

function makeExits() {
  return [
    {id: 'auto', name: '智能分流', short_name: '智能分流', description: '按模型自动分流：默认走新加坡直连，仅 Claude 走静态家宽', probe: {ok: true, ip: '203.0.113.10', loc: 'SG', latency_ms: 12}},
    {id: 'oracle_sg', name: '新加坡直连', short_name: '新加坡直连', mode: 'direct', probe: {ok: true, ip: '203.0.113.10', loc: 'SG', latency_ms: 18}},
    {id: 'vmrack_us', name: '美国 L3', short_name: '美国 L3', mode: 'socks5', probe: {ok: true, ip: '198.51.100.21', loc: 'US', latency_ms: 138}},
  ];
}

function makeEngines() {
  return [
    {id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5-codex', efforts: ['', 'low', 'medium', 'high'],
      preset_models: [
        {id: 'gpt-5-codex', label: 'GPT-5 Codex', efforts: ['', 'low', 'medium', 'high']},
        {id: 'gpt-5', label: 'GPT-5', efforts: ['', 'low', 'medium', 'high']},
      ]},
    {id: 'agy', name: 'AGY (Gemini)', logged_in: true, installed: true, default_model: 'gemini-4-carbon-high', efforts: [''],
      preset_models: [
        {id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', efforts: ['']},
        {id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', efforts: ['']},
      ]},
  ];
}

function makeThread() {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: THREAD_ID, title: '移动端浮层返回层级验收会话', workspace_dir: WORKSPACE, pinned: 0,
    running: 0, compacting: false, queued_count: 0, queued_turns: [], unread_done: 0, last_status: 'done',
    last_msg_id: 2, message_count: 2, last_started_at: now - 90, last_done_at: now - 30,
    created_at: now - 180, updated_at: now - 30, active_turn_id: null,
    preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
    preferred_exit: 'auto', permission_mode: 'auto', supports_steer: true, supports_interrupt: true,
    running_input_mode: 'steer', awaiting_input: false, pending_question: null,
  };
}

function makeMessages() {
  const now = Math.floor(Date.now() / 1000);
  return [
    {id: 1, thread_id: THREAD_ID, turn_index: 1, role: 'user', content: '检查手机端输入框状态细条与浮层逐层返回。', status: 'done', created_at: now - 80},
    {id: 2, thread_id: THREAD_ID, turn_index: 1, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      content: '已确认状态细条与 5 个子浮层的返回层级。', thinking: '', tool_events: [], status: 'done',
      stage_metrics: {input_tokens: 120000, output_tokens: 8000, cached_tokens: 60000, cache_reported: true,
        estimated_body_tps: 18.4, ttft_ms: 250, exact_usage: true,
        api_steps: [{input_tokens: 120000, output_tokens: 8000, cached_tokens: 60000, cache_reported: true, exact_usage: true}]},
      duration_ms: 12000, created_at: now - 40},
  ];
}

function makeQuotaCard() {
  const resetAt = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const windows = [{label: '5 小时窗口', window: '5h', used_pct: 22, reset_at_iso: resetAt}];
  return {
    engine: 'codex', logged_in: true, active_account_id: 'default',
    windows,
    accounts_quotas: [{account_id: 'default', account_label: '默认账号', windows}],
  };
}

function makeAnalytics() {
  return {days: 7, totals: {}, daily: [], by_engine: [], by_model: [], recent_calls: []};
}

function makeUiPrefs() {
  return {
    selected_engine: 'codex', selected_model: 'gpt-5-codex', selected_effort: 'medium', selected_exit: 'auto',
    last_engine: 'codex', last_model: 'gpt-5-codex', last_effort: 'medium', last_exit: 'auto',
    last_permission_mode: 'auto', show_unauth_engines: false,
    thinking_display: 'auto', auto_translate_thinking: false, task_popup_notify: false, browser_notify: false,
    hud_capsules: ['context', 'delta', 'cache', 'speed', 'phase'],
    engine_models: {codex: {model: 'gpt-5-codex', effort: 'medium'}},
    recent_models: [],
  };
}

function createFixtureServer() {
  const baseMocks = buildDefaultApiMocks();
  const auth = {...baseMocks['/api/auth/status'], unlocked: true, authenticated: true, auth_required: false,
    has_password: false, has_passcode: false, username: 'qa'};
  const thread = makeThread();
  const detail = {thread, messages: makeMessages(), has_more_messages: false, oldest_message_id: 1,
    total_messages: 2, queued_prompts: [], compact_events: [], compaction_status: {}, version: 'mobile-composer-back-nav-v1'};
  const quotaCard = makeQuotaCard();
  const analytics = makeAnalytics();
  const engines = makeEngines();
  const exits = makeExits();
  const engineAccounts = {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}};
  const uiPrefs = makeUiPrefs();
  const scenarioOf = req => String(req.headers['x-qa-scenario'] || 'normal');

  const json = (res, payload, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(payload));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const scenario = scenarioOf(req);
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname === '/sw.js') return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES['.js'], 'Cache-Control': 'no-store',
      }).end('/* service worker disabled in QA fixture */');
      if (pathname === '/api/auth/status') return json(res, auth);
      if (pathname === '/api/bootstrap') {
        const empty = scenario === 'empty';
        return json(res, {
          ...baseMocks['/api/bootstrap'],
          ok: true, app_title: 'CrewDeck', auth, auth_required: false, authenticated: true, tailnet_only: true,
          default_workspace: WORKSPACE, workspaces: [{path: WORKSPACE, name: '验收工作区'}],
          threads: empty ? [] : [thread], threads_version: 'mobile-composer-back-nav-v1',
          engines, engine_accounts: engineAccounts, exits,
          engine_ui_meta: empty ? {codex: {composer_quota_supported: false}} : {},
          context_windows: {models: {codex: {'gpt-5-codex': {tokens: 400000, source: 'reported'}}}},
          custom_providers: [], ui_prefs: uiPrefs, active_runs: [], has_passcode: false,
          pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
          turn_controls: 1, thread_history_enabled: true,
          discovered_engines: [], installed_discovered_clis: [], slash_capabilities: {},
          gateway_bindings: [], gateway_model_efforts: {}, default_account_meta: {},
          dots_enabled: false, dots_summary: {}, pc_hosts: [], peer: {ip: '127.0.0.1', node: '', user: ''},
        });
      }
      if (pathname === '/api/threads' && req.method === 'GET') {
        return json(res, {threads: scenario === 'empty' ? [] : [thread], threads_version: 'mobile-composer-back-nav-v1'});
      }
      const detailMatch = pathname.match(/^\/api\/threads\/([0-9a-zA-Z_-]+)$/);
      if (detailMatch) {
        if (scenario === 'empty' || detailMatch[1] !== THREAD_ID) return json(res, {detail: 'Not Found'}, 404);
        if (req.method === 'PATCH') return json(res, {ok: true, thread});
        return json(res, detail);
      }
      if (/^\/api\/threads\/[^/]+\/send$/.test(pathname)) return json(res, {ok: true, thread});
      if (pathname === '/api/usage/summary') {
        if (scenario === 'empty') return json(res, {days: 7, quotas: [], analytics, usage: analytics, cache_schema_version: 2});
        return json(res, {days: 7, quotas: [quotaCard], analytics, usage: analytics, cache_schema_version: 2});
      }
      if (pathname === '/api/usage') {
        return json(res, {ok: true, quotas: scenario === 'empty' ? [] : [quotaCard], analytics, usage: analytics});
      }
      if (pathname === '/api/inbox') return json(res, {ok: true, items: [], unread_count: 0});
      if (pathname === '/api/dots/overview') return json(res, {ok: true, tasks: [], recent_runs: []});
      if (pathname === '/api/subagents/harnesses') {
        return json(res, {harnesses: [{id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5-codex', preset_models: [{id: 'gpt-5-codex', label: 'GPT-5 Codex'}]}]});
      }
      if (pathname === '/api/ui-prefs' && req.method === 'POST') return json(res, {ok: true, ui_prefs: uiPrefs});
      if (pathname.startsWith('/api/engine-accounts/') && pathname.endsWith('/switch')) {
        return json(res, {ok: true, active: 'default', items: [{id: 'default', name: '默认账号'}]});
      }
      if (pathname.startsWith('/api/')) return json(res, {ok: true});
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
      const file = path.resolve(staticDir, relative);
      if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
      const bytes = await fs.promises.readFile(file);
      return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store',
      }).end(bytes);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, {'Content-Type': CONTENT_TYPES['.json']});
      res.end(JSON.stringify({detail: String(error?.message || error)}));
    }
  });
  server.on('upgrade', (_req, socket) => socket.destroy());
  return {server, quotaCard, analytics, uiPrefs};
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) { server.closeAllConnections(); resolve(); return; }
    server.close(error => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
    server.closeAllConnections();
  });
}

async function waitFrames(page, count = 2) {
  await page.evaluate(n => new Promise(resolve => {
    let left = n;
    const tick = () => (--left <= 0 ? resolve(true) : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  }), count);
}

async function hitInfo(page, selector) {
  return page.evaluate(sel => {
    const el = document.querySelector(sel);
    if (!el) return {found: false, visible: false, hit: false};
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const visible = !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hitEl = document.elementFromPoint(x, y);
    return {found: true, visible, hit: visible && !!hitEl && (hitEl === el || el.contains(hitEl)),
      rect: {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height},
      hitTag: hitEl?.tagName || '', hitId: hitEl?.id || '', hitClass: String(hitEl?.className || '').slice(0, 120)};
  }, selector);
}

async function assertVisibleHit(page, selector, label) {
  const m = await hitInfo(page, selector);
  assert.ok(m.found, `${label} 不存在：${selector}`);
  assert.ok(m.visible, `${label} 不可见：${JSON.stringify(m)}`);
  assert.ok(m.hit, `${label} 中心点被遮挡：${JSON.stringify(m)}`);
  return m;
}

async function assertHidden(page, selector, label) {
  const m = await hitInfo(page, selector);
  assert.ok(!m.found || !m.visible, `${label} 应隐藏但可见：${JSON.stringify(m)}`);
  return m;
}

async function assertNoOverflow(page, label) {
  const m = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body?.scrollWidth || 0,
  }));
  assert.ok(m.scrollWidth <= m.innerWidth + 1, `${label} 横向溢出 scrollWidth=${m.scrollWidth} > innerWidth=${m.innerWidth}`);
  return m;
}

async function capture(page, name) {
  await waitFrames(page, 2);
  await pause(80);
  const file = path.join(shotDir, name);
  await page.screenshot({path: file, fullPage: false, timeout: 15000});
  assert.ok(fs.statSync(file).size > 1000, '截图为空：' + file);
  console.log('截图留证：' + file);
  return file;
}

function attachErrors(page, sink) {
  page.on('console', message => {
    if (message.type() === 'error') sink.push('console.error: ' + message.text().slice(0, 800));
  });
  page.on('pageerror', error => sink.push('pageerror: ' + String(error?.message || error).slice(0, 800)));
}

async function waitSheet(page, title) {
  await page.waitForFunction(expected => {
    const overlay = document.getElementById('sheetOverlay');
    if (!overlay || overlay.hidden) return false;
    return !expected || document.getElementById('sheetTitle')?.textContent === expected;
  }, title || null, {timeout: 8000});
  await waitFrames(page, 2);
}

async function waitPopover(page, id, open = true) {
  await page.waitForFunction(({id, open}) => {
    const el = document.getElementById(id);
    return !!el && el.hidden === !open;
  }, {id, open}, {timeout: 8000});
  await waitFrames(page, 2);
}

async function waitStack(page, ids) {
  await page.waitForFunction(expected => {
    const got = window.CrewDeckOverlayNav?.stackIds?.() || [];
    return JSON.stringify(got) === JSON.stringify(expected);
  }, ids, {timeout: 5000});
}

async function waitClosedClean(page) {
  await page.waitForFunction(() => {
    const byId = id => document.getElementById(id);
    const stack = window.CrewDeckOverlayNav?.stackIds?.() || [];
    return byId('sheetOverlay')?.hidden && byId('modelPopover')?.hidden
      && byId('contextPopover')?.hidden && byId('quotaPopover')?.hidden && byId('statsPopover')?.hidden
      && stack.length === 0;
  }, null, {timeout: 8000});
  await page.waitForFunction(() => !(history.state && history.state.__cdOverlay), null, {timeout: 5000}).catch(() => {});
  await waitFrames(page, 2);
  await pause(80);
}

async function waitThreadReady(page) {
  await page.waitForFunction(id => {
    const byId = id => document.getElementById(id);
    const main = byId('mainStage');
    const ctx = byId('contextChipBtn'), quota = byId('quotaChipBtn'), speed = byId('speedChip');
    return document.readyState === 'complete' && !!main && !main.classList.contains('is-empty')
      && !!ctx && !ctx.hidden && !!quota && !quota.hidden && !!speed && !speed.hidden;
  }, THREAD_ID, {timeout: 15000});
  await page.evaluate(() => document.fonts?.ready);
  await waitFrames(page, 2);
}

async function readStatusMetrics(page) {
  return page.evaluate(() => {
    const pills = document.querySelector('.composer-pills');
    const island = document.querySelector('.composer-island');
    const chip = id => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {hidden: el.hidden, visible: el.getClientRects().length > 0, x: r.x, y: r.y, w: r.width, h: r.height,
        cy: r.y + r.height / 2, whiteSpace: getComputedStyle(el).whiteSpace,
        hit: !!(hit && (hit === el || el.contains(hit)))};
    };
    const row = ['mobileComposerPlusBtn', 'promptInput', 'sendBtn'].map(id => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {id, visible: el.getClientRects().length > 0, x: r.x, y: r.y, w: r.width, h: r.height,
        cx: r.x + r.width / 2, cy: r.y + r.height / 2,
        hit: !!(hit && (hit === el || el.contains(hit)))};
    });
    const pr = pills.getBoundingClientRect();
    const prompt = document.getElementById('promptInput');
    return {
      pillsDisplay: getComputedStyle(pills).display, pillsRects: pills.getClientRects().length,
      pillsW: pr.width, pillsH: pr.height, pillsLeft: pr.left, pillsRight: pr.right,
      pillsTop: pr.top, pillsBottom: pr.bottom, pillsScrollW: pills.scrollWidth, pillsClientW: pills.clientWidth,
      islandH: island.getBoundingClientRect().height,
      ctx: chip('contextChipBtn'), quota: chip('quotaChipBtn'), speed: chip('speedChip'), row,
      fontSize: parseFloat(getComputedStyle(prompt).fontSize),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
}

async function openDrawer(page) {
  await page.locator('#mobileComposerPlusBtn').click({timeout: 8000});
  await waitSheet(page, '输入与工具');
  await waitStack(page, ['mobile-composer']);
  assert.equal(await page.evaluate(() => document.getElementById('sheetBackBtn').hidden), true, '主抽屉不应显示返回按钮');
}

async function drawerAction(page, action) {
  await page.locator(`[data-mcs-action="${action}"]`).click({timeout: 8000});
}

async function directChipTest(page, {chipSel, popoverId, stackId, backSel, closeSel, label}) {
  const url0 = page.url();
  await page.locator(chipSel).click({timeout: 8000});
  await waitPopover(page, popoverId, true);
  await waitStack(page, [stackId]);
  await assertHidden(page, backSel, `${label} 直接打开不应显示返回按钮`);
  const closeBtn = await assertVisibleHit(page, closeSel, `${label} 直接打开关闭按钮`);
  assert.equal((await page.evaluate(sel => document.querySelector(sel)?.textContent?.trim(), closeSel)), '✕', `${label} 关闭按钮文案应为 ✕`);
  assert.equal(await page.evaluate(() => document.getElementById('sheetOverlay').hidden), true, `${label} 直接打开不应弹出抽屉`);
  await assertNoOverflow(page, `${label} 直接打开`);
  await page.evaluate(() => history.back());
  await waitPopover(page, popoverId, false);
  await waitClosedClean(page);
  assert.equal(page.url(), url0, `${label} history.back 后 URL 不应变化`);
  assert.equal(await page.evaluate(() => document.getElementById('sheetOverlay').hidden), true, `${label} 直接返回应回到主页面`);
  return closeBtn;
}

async function runBasicViewport(browser, origin, vp) {
  const errors = [];
  let context = null;
  try {
    context = await browser.newContext({
      viewport: {width: vp.width, height: vp.height}, deviceScaleFactor: 1,
      isMobile: vp.isMobile, hasTouch: vp.hasTouch, userAgent: vp.userAgent,
      locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
      extraHTTPHeaders: {'x-qa-scenario': 'normal'},
    });
    await context.routeWebSocket(/\/ws\//, socket => { socket.onMessage(() => {}); });
    await context.addInitScript(({uiPrefs, usage}) => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped'}));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify(uiPrefs));
        localStorage.setItem('tailai:usage:v1', JSON.stringify(usage));
      } catch (_) {}
    }, {uiPrefs: makeUiPrefs(), usage: {cache_schema_version: 2, quotas: [makeQuotaCard()],
      analytics: makeAnalytics(), usage: makeAnalytics(), analytics_by_days: [], active_cooldowns: [], custom_providers: []}});
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    attachErrors(page, errors);
    await page.goto(origin + '/#thread=' + THREAD_ID, {waitUntil: 'domcontentloaded', timeout: 20000});
    await waitThreadReady(page);
    await assertNoOverflow(page, vp.name);
    await assertVisibleHit(page, '#promptInput', vp.name + ' #promptInput');
    await assertVisibleHit(page, '#sendBtn', vp.name + ' #sendBtn');
    const metrics = await readStatusMetrics(page);
    if (vp.mobile) assert.ok(metrics.fontSize >= 16, vp.name + ' #promptInput 字号不足 16px：' + metrics.fontSize);
    else assert.ok(metrics.fontSize > 0, vp.name + ' #promptInput 字号异常：' + metrics.fontSize);
    const file = await capture(page, vp.shot);
    assert.deepEqual(errors, [], `${vp.name} console/page 报错：${errors.join(' | ')}`);
    console.log(`[PASS] ${vp.name} scrollWidth=${await page.evaluate(() => document.documentElement.scrollWidth)}/${vp.width} `
      + `promptFont=${metrics.fontSize}px islandH=${Math.round(metrics.islandH)}px`);
    return {name: vp.name, shot: file, metrics, errors: errors.length};
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

async function runMobileEmpty(browser, origin) {
  const errors = [];
  let context = null;
  try {
    context = await browser.newContext({
      viewport: {width: 390, height: 844}, deviceScaleFactor: 1, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
      extraHTTPHeaders: {'x-qa-scenario': 'empty'},
    });
    await context.routeWebSocket(/\/ws\//, socket => { socket.onMessage(() => {}); });
    await context.addInitScript(uiPrefs => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped'}));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify(uiPrefs));
        localStorage.removeItem('tailai:usage:v1');
      } catch (_) {}
    }, makeUiPrefs());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    attachErrors(page, errors);
    await page.goto(origin + '/', {waitUntil: 'domcontentloaded', timeout: 20000});
    await page.waitForFunction(() => document.readyState === 'complete'
      && !!document.getElementById('promptInput') && !!document.getElementById('mobileComposerPlusBtn')
      && window.CrewDeckComposerQuota?.installed === true, null, {timeout: 15000});
    await page.evaluate(() => document.fonts?.ready);
    // 空会话无上下文/配额/速率数据：三枚胶囊均 hidden，校验状态细条彻底零占位。
    await page.evaluate(() => { for (const id of ['contextChipBtn', 'quotaChipBtn', 'speedChip']) document.getElementById(id).hidden = true; });
    await waitFrames(page, 3);
    const metrics = await readStatusMetrics(page);
    assert.equal(metrics.pillsDisplay, 'none', '手机空态状态细条应 display:none（零占位）：' + JSON.stringify(metrics));
    assert.equal(metrics.pillsRects, 0, '手机空态状态细条不应有可见矩形');
    assert.equal(metrics.pillsH, 0, '手机空态状态细条高度应为 0');
    for (const key of ['ctx', 'quota', 'speed']) {
      assert.equal(metrics[key].hidden, true, `手机空态 ${key} 应 hidden`);
      assert.equal(metrics[key].visible, false, `手机空态 ${key} 不应可见`);
    }
    assert.ok(metrics.islandH <= 54, '手机空态输入胶囊高度异常：' + metrics.islandH);
    assert.ok(metrics.fontSize >= 16, '手机空态 #promptInput 字号不足 16px：' + metrics.fontSize);
    assert.ok(metrics.overflow <= 1, '手机空态横向溢出 ' + metrics.overflow);
    await assertNoOverflow(page, 'mobile-390x844-empty');
    await assertVisibleHit(page, '#mobileComposerPlusBtn', '手机空态 [+] 按钮');
    await assertVisibleHit(page, '#promptInput', '手机空态输入框');
    const file = await capture(page, 'mobile-390x844-empty.png');
    assert.deepEqual(errors, [], '手机空态 console/page 报错：' + errors.join(' | '));
    console.log(`[PASS] mobile-390x844-empty pillsDisplay=${metrics.pillsDisplay} pillsH=${metrics.pillsH} `
      + `islandH=${Math.round(metrics.islandH)}px promptFont=${metrics.fontSize}px`);
    return {name: 'mobile-390x844-empty', shot: file, metrics, errors: errors.length};
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

async function runMobileNormal(browser, origin) {
  const errors = [];
  const shots = [];
  let context = null;
  try {
    context = await browser.newContext({
      viewport: {width: 390, height: 844}, deviceScaleFactor: 1, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
      extraHTTPHeaders: {'x-qa-scenario': 'normal'},
    });
    await context.routeWebSocket(/\/ws\//, socket => { socket.onMessage(() => {}); });
    await context.addInitScript(({uiPrefs, usage}) => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped'}));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify(uiPrefs));
        localStorage.setItem('tailai:usage:v1', JSON.stringify(usage));
      } catch (_) {}
    }, {uiPrefs: makeUiPrefs(), usage: {cache_schema_version: 2, quotas: [makeQuotaCard()],
      analytics: makeAnalytics(), usage: makeAnalytics(), analytics_by_days: [], active_cooldowns: [], custom_providers: []}});
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    attachErrors(page, errors);
    await page.goto(origin + '/#thread=' + THREAD_ID, {waitUntil: 'domcontentloaded', timeout: 20000});
    await waitThreadReady(page);

    // ===== 1) 顶部 26px 状态细条 + 单行输入行 =====
    const status = await readStatusMetrics(page);
    assert.equal(status.pillsDisplay, 'flex', '状态细条未显示');
    assert.ok(status.pillsRects > 0 && status.pillsW > 0, '状态细条无可见矩形');
    assert.ok(Math.abs(status.pillsH - 26) <= 1.5, '状态细条高度应约 26px，实际 ' + status.pillsH);
    assert.ok(status.pillsScrollW <= status.pillsClientW + 1, `状态细条内部横向溢出 ${status.pillsScrollW}>${status.pillsClientW}`);
    const chips = [status.ctx, status.quota, status.speed];
    for (const [idx, chip] of chips.entries()) {
      assert.ok(chip.visible && !chip.hidden, '状态细条芯片不可见：' + idx);
      assert.ok(chip.h > 0 && chip.h <= 26.5, '状态细条芯片高度异常：' + idx + ' ' + chip.h);
      assert.equal(chip.whiteSpace, 'nowrap', '状态细条芯片换行：' + idx);
      assert.ok(chip.hit, '状态细条芯片不可点击：' + idx);
      assert.ok(chip.x >= status.pillsLeft - 0.5 && chip.x + chip.w <= status.pillsRight + 0.5, '状态细条芯片越界：' + idx);
    }
    assert.ok(Math.max(...chips.map(c => c.cy)) - Math.min(...chips.map(c => c.cy)) < 2, '状态细条芯片未单行排列');
    const [plusRow, inputRow, sendRow] = status.row;
    assert.ok(plusRow.visible && inputRow.visible && sendRow.visible, '输入行按钮不完整：' + JSON.stringify(status.row.map(r => [r.id, r.visible])));
    assert.ok(plusRow.cx < inputRow.cx && inputRow.cx < sendRow.cx, '输入行顺序应为 [+][输入框][发送]');
    assert.ok(Math.max(plusRow.cy, inputRow.cy, sendRow.cy) - Math.min(plusRow.cy, inputRow.cy, sendRow.cy) < 3, '输入行未单行排列');
    assert.ok(plusRow.hit && inputRow.hit && sendRow.hit, '输入行关键控件被遮挡');
    assert.ok(Math.min(plusRow.y, inputRow.y, sendRow.y) >= status.pillsBottom - 1, '输入行未位于状态细条下方');
    assert.ok(status.fontSize >= 16, '手机 #promptInput 字号不足 16px：' + status.fontSize);
    assert.ok(status.overflow <= 1, '手机运行态横向溢出 ' + status.overflow);
    await assertNoOverflow(page, 'mobile-390x844-status-bar');
    shots.push(await capture(page, 'mobile-390x844-status-bar.png'));
    const urlMain = page.url();

    // ===== 2) 框内顶部状态细条直接打开上下文/配额/速率：无「← 返回」、有「✕」、history.back 直接关回主页面 =====
    await directChipTest(page, {chipSel: '#contextChipBtn', popoverId: 'contextPopover', stackId: 'meter-popover',
      backSel: '#contextPopover [data-meter-back]', closeSel: '#contextPopover [data-meter-close]', label: '状态细条直开上下文'});
    await directChipTest(page, {chipSel: '#quotaChipBtn', popoverId: 'quotaPopover', stackId: 'quota-popover',
      backSel: '#quotaPopover [data-quota-back]', closeSel: '#quotaPopover [data-quota-close]', label: '状态细条直开配额'});
    await directChipTest(page, {chipSel: '#speedChip', popoverId: 'statsPopover', stackId: 'meter-popover',
      backSel: '#statsPopover [data-meter-back]', closeSel: '#statsPopover [data-meter-close]', label: '状态细条直开速率'});
    assert.equal(page.url(), urlMain, '状态细条直开返回后 URL 不应变化');

    // ===== 3) 打开「输入与工具」抽屉 =====
    await openDrawer(page);
    await assertVisibleHit(page, '#sheetCloseBtn', '输入与工具关闭按钮');
    await assertNoOverflow(page, '输入与工具抽屉');
    shots.push(await capture(page, 'mobile-390x844-sheet.png'));

    // ===== 4) AI 出口线路 =====
    await drawerAction(page, 'exit');
    await waitSheet(page, '选择 AI 出口路由');
    await waitStack(page, ['mobile-composer', 'mobile-exit']);
    await assertVisibleHit(page, '#sheetBackBtn', 'AI 出口返回按钮');
    await assertVisibleHit(page, '#sheetCloseBtn', 'AI 出口关闭按钮');
    await assertNoOverflow(page, 'AI 出口线路');
    shots.push(await capture(page, 'mobile-390x844-sub-exit.png'));
    await page.locator('#sheetBackBtn').click({timeout: 8000});
    await waitSheet(page, '输入与工具');
    await waitStack(page, ['mobile-composer']);
    assert.equal(await page.evaluate(() => document.getElementById('sheetBackBtn').hidden), true, '返回抽屉后返回按钮应隐藏');
    // 出口 ✕ 彻底关闭
    await drawerAction(page, 'exit');
    await waitSheet(page, '选择 AI 出口路由');
    await page.locator('#sheetCloseBtn').click({timeout: 8000});
    await waitClosedClean(page);
    // 出口 history.back 两级
    await openDrawer(page);
    await drawerAction(page, 'exit');
    await waitSheet(page, '选择 AI 出口路由');
    await page.evaluate(() => history.back());
    await waitSheet(page, '输入与工具');
    await waitStack(page, ['mobile-composer']);
    assert.equal(page.url(), urlMain, '出口子页 history.back 退回抽屉后 URL 不应变化');
    await page.evaluate(() => history.back());
    await waitClosedClean(page);
    assert.equal(page.url(), urlMain, '出口两级返回后 URL 不应变化');

    // ===== 5) 模型与执行模式 =====
    await openDrawer(page);
    await drawerAction(page, 'model');
    await waitPopover(page, 'modelPopover', true);
    await waitStack(page, ['mobile-composer', 'model-popover']);
    await assertVisibleHit(page, '[data-model-back]', '模型浮层返回按钮');
    await assertVisibleHit(page, '[data-model-close]', '模型浮层关闭按钮');
    await assertNoOverflow(page, '模型与执行模式');
    shots.push(await capture(page, 'mobile-390x844-sub-model.png'));
    await page.locator('[data-model-back]').click({timeout: 8000});
    await waitPopover(page, 'modelPopover', false);
    await waitSheet(page, '输入与工具');
    await waitStack(page, ['mobile-composer']);
    // 再进入并切到「执行子代理」页签，确认 [data-model-back] 依然存在
    await drawerAction(page, 'model');
    await waitPopover(page, 'modelPopover', true);
    await page.locator('#modelPopover [data-mode="delegate"]').click({timeout: 8000});
    await page.waitForFunction(() => {
      const pop = document.getElementById('modelPopover');
      const tab = pop?.querySelector('[data-popover-tab="subagent"]');
      return !!tab && tab.getAttribute('aria-selected') === 'true';
    }, null, {timeout: 8000});
    await assertVisibleHit(page, '[data-model-back]', '执行子代理页签返回按钮');
    // 主审对话 / 执行子代理页签来回切换，返回按钮保持存在
    await page.locator('#modelPopover [data-popover-tab="main"]').click({timeout: 8000});
    await page.waitForFunction(() => document.querySelector('#modelPopover [data-popover-tab="main"]')?.getAttribute('aria-selected') === 'true', null, {timeout: 8000});
    await assertVisibleHit(page, '[data-model-back]', '主审对话页签返回按钮');
    await page.locator('#modelPopover [data-popover-tab="subagent"]').click({timeout: 8000});
    await page.waitForFunction(() => document.querySelector('#modelPopover [data-popover-tab="subagent"]')?.getAttribute('aria-selected') === 'true', null, {timeout: 8000});
    await assertVisibleHit(page, '[data-model-back]', '执行子代理页签再次切换返回按钮');
    await assertNoOverflow(page, '执行子代理页签');
    // 还原为读写执行模式并用 ✕ 彻底关闭
    await page.locator('#modelPopover [data-mode="auto"]').click({timeout: 8000});
    await waitFrames(page, 2);
    await page.locator('[data-model-close]').click({timeout: 8000});
    await waitClosedClean(page);
    // 模型 ✕ 关闭（从抽屉再进）
    await openDrawer(page);
    await drawerAction(page, 'model');
    await waitPopover(page, 'modelPopover', true);
    await page.locator('[data-model-close]').click({timeout: 8000});
    await waitClosedClean(page);
    // 模型 history.back 两级
    await openDrawer(page);
    await drawerAction(page, 'model');
    await waitPopover(page, 'modelPopover', true);
    await waitStack(page, ['mobile-composer', 'model-popover']);
    await page.evaluate(() => history.back());
    await waitPopover(page, 'modelPopover', false);
    await waitSheet(page, '输入与工具');
    await waitStack(page, ['mobile-composer']);
    assert.equal(page.url(), urlMain, '模型 history.back 退回抽屉后 URL 不应变化');
    await page.evaluate(() => history.back());
    await waitClosedClean(page);
    assert.equal(page.url(), urlMain, '模型两级返回后 URL 不应变化');

    // ===== 6) 上下文 / 配额 / 速率（抽屉进入） =====
    const meterCases = [
      {action: 'context', popoverId: 'contextPopover', stackId: 'meter-popover', backSel: '#contextPopover [data-meter-back]',
        closeSel: '#contextPopover [data-meter-close]', shot: 'mobile-390x844-sub-context.png', label: '上下文'},
      {action: 'quota', popoverId: 'quotaPopover', stackId: 'quota-popover', backSel: '#quotaPopover [data-quota-back]',
        closeSel: '#quotaPopover [data-quota-close]', shot: 'mobile-390x844-sub-quota.png', label: '配额'},
      {action: 'stats', popoverId: 'statsPopover', stackId: 'meter-popover', backSel: '#statsPopover [data-meter-back]',
        closeSel: '#statsPopover [data-meter-close]', shot: 'mobile-390x844-sub-stats.png', label: '速率'},
    ];
    for (const item of meterCases) {
      // 返回按钮回到输入与工具
      await openDrawer(page);
      await drawerAction(page, item.action);
      await waitPopover(page, item.popoverId, true);
      await waitStack(page, ['mobile-composer', item.stackId]);
      await assertVisibleHit(page, item.backSel, item.label + '返回按钮');
      await assertVisibleHit(page, item.closeSel, item.label + '关闭按钮');
      await assertNoOverflow(page, item.label + '浮层');
      if (item.shot) shots.push(await capture(page, item.shot));
      await page.locator(item.backSel).click({timeout: 8000});
      await waitPopover(page, item.popoverId, false);
      await waitSheet(page, '输入与工具');
      await waitStack(page, ['mobile-composer']);
      // × 彻底关闭
      await drawerAction(page, item.action);
      await waitPopover(page, item.popoverId, true);
      await page.locator(item.closeSel).click({timeout: 8000});
      await waitClosedClean(page);
      // history.back 两级
      await openDrawer(page);
      await drawerAction(page, item.action);
      await waitPopover(page, item.popoverId, true);
      await waitStack(page, ['mobile-composer', item.stackId]);
      await page.evaluate(() => history.back());
      await waitPopover(page, item.popoverId, false);
      await waitSheet(page, '输入与工具');
      await waitStack(page, ['mobile-composer']);
      assert.equal(page.url(), urlMain, `${item.label} history.back 退回抽屉后 URL 不应变化`);
      await page.evaluate(() => history.back());
      await waitClosedClean(page);
      assert.equal(page.url(), urlMain, `${item.label} 两级返回后 URL 不应变化`);
    }

    assert.deepEqual(errors, [], '手机正常态 console/page 报错：' + errors.join(' | '));
    console.log(`[PASS] mobile-390x844 status-bar pills=${Math.round(status.pillsW)}x${status.pillsH} `
      + `chips ctx=${Math.round(status.ctx.w)} quota=${Math.round(status.quota.w)} speed=${Math.round(status.speed.w)} `
      + `font=${status.fontSize}px; 5 子浮层返回/关闭/history.back 两级退回全部通过`);
    return {name: 'mobile-390x844', shots, status, errors: errors.length};
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少构建产物 ' + name);
  }
  fs.mkdirSync(shotDir, {recursive: true});
  let server = null;
  let browser = null;
  let browserServer = null;
  let tempRoot = null;
  let browserPid = null;
  let watchdog = null;
  let timedOut = false;
  let failure = null;
  const cleanupErrors = [];
  const results = [];
  try {
    const fixture = createFixtureServer();
    server = fixture.server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-composer-back-nav-'));
    browserServer = await chromium.launchServer({
      headless: true, executablePath: CHROMIUM, timeout: 20000,
      args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-background-networking',
        '--disable-breakpad', '--disable-crash-reporter', '--no-first-run', '--no-default-browser-check'],
      env: {...process.env, TMPDIR: tempRoot},
    });
    browserPid = browserServer.process()?.pid || null;
    browser = await chromium.connect({wsEndpoint: browserServer.wsEndpoint()});
    watchdog = setTimeout(() => {
      timedOut = true;
      if (browser) browser.close().catch(() => {});
    }, 150000);
    watchdog.unref?.();

    const desktop = [
      {name: 'desktop-1440x900', width: 1440, height: 900, isMobile: false, hasTouch: false, mobile: false,
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
        shot: 'desktop-1440x900.png'},
      {name: 'ipad-landscape-1024x768', width: 1024, height: 768, isMobile: false, hasTouch: true, mobile: false,
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        shot: 'ipad-landscape-1024x768.png'},
      {name: 'ipad-portrait-768x1024', width: 768, height: 1024, isMobile: false, hasTouch: true, mobile: false,
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        shot: 'ipad-portrait-768x1024.png'},
    ];
    for (const vp of desktop) {
      results.push(await runBasicViewport(browser, origin, vp));
    }
    results.push(await runMobileEmpty(browser, origin));
    results.push(await runMobileNormal(browser, origin));
    assert.equal(timedOut, false, '专项测试触发 150 秒内部看门狗');
    const expectedShots = [
      'desktop-1440x900.png', 'ipad-landscape-1024x768.png', 'ipad-portrait-768x1024.png',
      'mobile-390x844-empty.png', 'mobile-390x844-status-bar.png', 'mobile-390x844-sheet.png',
      'mobile-390x844-sub-exit.png', 'mobile-390x844-sub-model.png', 'mobile-390x844-sub-context.png',
      'mobile-390x844-sub-quota.png', 'mobile-390x844-sub-stats.png',
    ];
    for (const name of expectedShots) {
      const file = path.join(shotDir, name);
      assert.ok(fs.existsSync(file) && fs.statSync(file).size > 1000, '缺少实拍截图：' + file);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (watchdog) clearTimeout(watchdog);
    try { if (browser) await browser.close(); } catch (error) { cleanupErrors.push(String(error?.message || error)); }
    try { if (browserServer) await browserServer.close(); } catch (error) { cleanupErrors.push(String(error?.message || error)); }
    try { if (server) await closeServer(server); } catch (error) { cleanupErrors.push(String(error?.message || error)); }
    try { if (tempRoot) fs.rmSync(tempRoot, {recursive: true, force: true, maxRetries: 3}); } catch (error) { cleanupErrors.push(String(error?.message || error)); }
  }
  const residualBrowser = processAlive(browserPid);
  const residualProfile = tempRoot ? fs.existsSync(tempRoot) : false;
  if (residualBrowser || residualProfile) cleanupErrors.push(`清理残留 browser=${residualBrowser} profile=${residualProfile}`);
  if (cleanupErrors.length) console.error('cleanup:', cleanupErrors.join(' | '));
  if (failure) throw failure;
  assert.deepEqual(cleanupErrors, [], '清理阶段发生错误');
  console.log(`\nPASS ${results.length} 组视口/场景；console.error=0；pageerror=0；截图=${fs.readdirSync(shotDir).filter(n => n.endsWith('.png')).length}；cleanup: browser=ok profile=ok server=ok`);
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
