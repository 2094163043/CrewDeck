'use strict';

// 手机运行态输入区专项验收：正式 static 产物 + 本地回环 API/WS + Playwright/Chromium。
// 不注入或改写生产 bundle；通过真实 hash 深链、会话详情 API、DOM 输入和点击驱动页面。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');
const {chromium} = require(process.env.MOBILE_COMPOSER_PLAYWRIGHT_MODULE
  || '/data/apps/crewdeck-hub/home/.local/mcp-tools/node_modules/playwright');  // privacy-audit: ignore
const {buildDefaultApiMocks} = require('./helpers/browser_fixture.cjs');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/data/apps/crewdeck-hub/bin/chromium';
const SHOT_DIR = (process.env.QA_SCREENSHOT_DIR || '').trim();
const DRAFT = '请补充当前轮约束';
const TURN_ID = 101;
const WORKSPACE = '/fixture/workspace';
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};
const SCENARIOS = {
  steer: {id: 'a1b2c3d4e5f6', mode: 'steer', running: true, awaiting: false, draft: true},
  interrupt: {id: 'a1b2c3d4e5f7', mode: 'interrupt', running: true, awaiting: false, draft: true},
  queue: {id: 'a1b2c3d4e5f8', mode: 'queue', running: true, awaiting: false, draft: true},
  empty: {id: 'a1b2c3d4e5f9', mode: 'steer', running: true, awaiting: false, draft: false},
  awaiting: {id: 'a1b2c3d4e5fa', mode: 'steer', running: true, awaiting: true, draft: true},
  idle: {id: 'a1b2c3d4e5fb', mode: 'steer', running: false, awaiting: false, draft: true},
};
const VIEWPORTS = [
  {name: 'desktop-1440x900', width: 1440, height: 900, kind: 'desktop', hasTouch: false, isMobile: false,
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    maxTouchPoints: 1, shots: ['desktop-1440x900-steer.png']},
  {name: 'ipad-landscape-1024x768', width: 1024, height: 768, kind: 'tablet', hasTouch: true, isMobile: false,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 5, shots: ['ipad-landscape-1024x768-steer.png']},
  {name: 'ipad-portrait-768x1024', width: 768, height: 1024, kind: 'tablet', hasTouch: true, isMobile: false,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 5, shots: ['ipad-portrait-768x1024-steer.png']},
  {name: 'narrow-641x844', width: 641, height: 844, kind: 'tablet', hasTouch: true, isMobile: false,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 5, shots: []},
  {name: 'mobile-640x844', width: 640, height: 844, kind: 'mobile', hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 1, shots: []},
  {name: 'mobile-390x844', width: 390, height: 844, kind: 'mobile', hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 1, shots: ['mobile-390x844-steer-light.png', 'mobile-390x844-steer-dark.png']},
  {name: 'mobile-360x800', width: 360, height: 800, kind: 'mobile', hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 1, shots: ['mobile-360x800-steer-light.png']},
  {name: 'mobile-320x640', width: 320, height: 640, kind: 'mobile', hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 1, shots: []},
];
const EXPECTED_SHOTS = [
  'desktop-1440x900-steer.png', 'ipad-landscape-1024x768-steer.png', 'ipad-portrait-768x1024-steer.png',
  'mobile-390x844-steer-light.png', 'mobile-390x844-steer-dark.png', 'mobile-360x800-steer-light.png',
];

function makeThread(scenario) {
  return {
    id: scenario.id, title: `运行态输入区验收-${scenario.mode}-${scenario.id.slice(-2)}`,
    workspace_dir: WORKSPACE, pinned: 0, running: scenario.running ? 1 : 0, compacting: false,
    queued_count: 0, queued_turns: [], unread_done: 0, last_status: scenario.running ? 'running' : 'done',
    last_msg_id: TURN_ID, message_count: 2, last_started_at: 1700000000, last_done_at: scenario.running ? null : 1700000100,
    created_at: 1699999900, updated_at: 1700000100, active_turn_id: scenario.running ? TURN_ID : null,
    preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
    preferred_exit: 'auto', permission_mode: 'plan', supports_steer: scenario.mode === 'steer',
    supports_interrupt: scenario.mode === 'interrupt', running_input_mode: scenario.mode,
    awaiting_input: scenario.awaiting, pending_question: null,
  };
}

function makeMessages(scenario) {
  return [
    {id: 1, thread_id: scenario.id, role: 'user', content: '原始验收任务', status: 'done', created_at: 1699999999},
    {id: TURN_ID, thread_id: scenario.id, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: scenario.running ? 'streaming' : 'done', content: scenario.running ? '' : '验收任务已完成',
      thinking: '', tool_events: [], stage_metrics: {}, instructions: [], created_at: 1700000000},
  ];
}

function scenarioById(id) {
  return Object.values(SCENARIOS).find(scenario => scenario.id === id) || null;
}

async function readJsonBody(req) {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) raw += chunk;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

function createFixtureServer(requests) {
  const baseMocks = buildDefaultApiMocks();
  const auth = {...baseMocks['/api/auth/status'], unlocked: true, authenticated: true, auth_required: false,
    has_password: false, has_passcode: false, username: 'qa'};
  const threads = Object.values(SCENARIOS).map(makeThread);
  const bootstrap = {
    ...baseMocks['/api/bootstrap'],
    auth, has_passcode: false, threads, threads_version: 'mobile-running-composer-v1',
    workspaces: [{path: WORKSPACE, name: '验收工作区'}],
    engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
    engine_accounts: {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
    turn_controls: 1, thread_history_enabled: true,
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {thinking_display: 'auto', auto_translate_thinking: false, task_popup_notify: false, browser_notify: false},
  };
  const json = (res, payload, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(payload));
  const server = http.createServer(async (req, res) => {
    try {
      const {pathname} = new URL(req.url, 'http://127.0.0.1');
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname === '/sw.js') return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES['.js'], 'Cache-Control': 'no-store',
      }).end('/* service worker disabled in QA fixture */');
      if (pathname === '/api/auth/status') return json(res, auth);
      if (pathname === '/api/bootstrap') return json(res, bootstrap);
      if (pathname === '/api/threads' && req.method === 'GET') return json(res, {threads, threads_version: 'mobile-running-composer-v1'});
      const detailMatch = pathname.match(/^\/api\/threads\/([0-9a-f]{12})$/);
      if (detailMatch && req.method === 'GET') {
        const scenario = scenarioById(detailMatch[1]);
        if (!scenario) return json(res, {detail: 'Not Found'}, 404);
        return json(res, {
          thread: makeThread(scenario), messages: makeMessages(scenario), has_more_messages: false,
          queued_prompts: [], compact_events: [], compaction_status: {}, version: 'mobile-running-composer-v1',
        });
      }
      const sendMatch = pathname.match(/^\/api\/threads\/([0-9a-f]{12})\/send$/);
      if (sendMatch && req.method === 'POST') {
        const scenario = scenarioById(sendMatch[1]);
        if (!scenario) return json(res, {detail: 'Not Found'}, 404);
        const body = await readJsonBody(req);
        requests.push({path: pathname, method: req.method, threadId: sendMatch[1], body});
        if (body?.mode === 'steer') {
          return json(res, {instruction: {id: body.request_id, text: body.text, status: 'accepted'}, thread: makeThread(scenario)});
        }
        if (body?.mode === 'queue') {
          const queued = {id: 'qa-queued-turn', text: body.text, attachments: []};
          return json(res, {queued: true, thread: {...makeThread(scenario), queued_count: 1, queued_turns: [queued]}});
        }
        return json(res, {thread: makeThread(scenario)});
      }
      if (pathname.startsWith('/api/')) return json(res, {});
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
      const file = path.resolve(STATIC_DIR, relative);
      if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
      const bytes = await fs.promises.readFile(file);
      return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store',
      }).end(bytes);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, {'Content-Type': CONTENT_TYPES['.json']});
      res.end(JSON.stringify({detail: String(error?.message || error)}));
    }
  });
  // Playwright routeWebSocket 接管页面 WS；未命中时立即拒绝 upgrade，避免半开连接。
  server.on('upgrade', (_req, socket) => socket.destroy());
  return server;
}

function closeServer(server) {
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
    server.closeAllConnections();
  });
}

function expectedHint(scenario, viewport) {
  if (!scenario.running || scenario.awaiting) return null;
  const copy = {
    steer: {desktop: 'Enter 追加到当前轮 · Tab 排队发送', mobile: '运行中 · 点发送追加到当前轮'},
    interrupt: {desktop: 'Enter 打断当前轮并续聊 · Tab 排队发送', mobile: '运行中 · 点发送打断并续聊'},
    queue: {desktop: '当前对话暂不支持同轮追加，将排队发送', mobile: '当前对话暂不支持同轮追加，将排队发送'},
  }[scenario.mode];
  return copy[viewport.kind === 'mobile' ? 'mobile' : 'desktop'];
}

async function diagnosticSnapshot(page) {
  if (!page) return null;
  try {
    return await page.evaluate(() => {
      const byId = id => document.getElementById(id);
      const visible = id => {
        const el = byId(id);
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return getComputedStyle(el).display !== 'none' && rect.width > 0 && rect.height > 0;
      };
      return {
        url: location.href, readyState: document.readyState,
        authLocked: document.documentElement.getAttribute('data-auth-locked'),
        activeRows: [...document.querySelectorAll('#threadList [data-tid].is-active')].map(el => el.dataset.tid),
        rowCount: document.querySelectorAll('#threadList [data-tid]').length,
        mainEmpty: byId('mainStage')?.classList.contains('is-empty'),
        hint: {hidden: byId('turnHint')?.hidden, text: byId('turnHint')?.textContent?.trim(), display: byId('turnHint') ? getComputedStyle(byId('turnHint')).display : null},
        sendVisible: visible('sendBtn'), stopVisible: visible('stopBtn'), queueMobileVisible: visible('queueBtnMobile'),
        viewport: {innerWidth, innerHeight, scrollWidth: document.documentElement.scrollWidth},
      };
    });
  } catch (error) { return {snapshotError: String(error?.message || error)}; }
}

async function fillDraft(page, text) {
  const input = page.locator('#promptInput');
  await input.fill(text);
  // 移动端聚焦态可能触发额外覆盖层；草稿保留后失焦，按用户点击发送前的真实可命中状态采样。
  await input.evaluate(el => el.blur());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function openScenario(page, scenario, viewport, label) {
  await page.evaluate(id => { location.hash = 'thread=' + id; }, scenario.id);
  const hint = expectedHint(scenario, viewport);
  try {
    await page.waitForFunction(({id, running, awaiting, hint}) => {
      const active = document.querySelector(`#threadList [data-tid="${id}"].is-active`);
      const hintEl = document.getElementById('turnHint');
      const stop = document.getElementById('stopBtn');
      const main = document.getElementById('mainStage');
      if (!active || !hintEl || !stop || !main || main.classList.contains('is-empty')) return false;
      const rect = stop.getBoundingClientRect();
      const stopVisible = getComputedStyle(stop).display !== 'none' && rect.width > 0 && rect.height > 0;
      if (stopVisible !== running) return false;
      if (awaiting) return !hintEl.hidden;
      if (hint) return !hintEl.hidden && hintEl.textContent.trim() === hint;
      return hintEl.hidden;
    }, {id: scenario.id, running: scenario.running, awaiting: scenario.awaiting, hint}, {timeout: 12000});
  } catch (error) {
    throw new Error(`${label} 打开场景 ${scenario.id} 超时：${error.message}`);
  }
  await fillDraft(page, scenario.draft ? DRAFT : '');
}

async function readComposerMetrics(page) {
  return page.evaluate(() => {
    const byId = id => document.getElementById(id);
    const describe = el => {
      if (!el) return {found: false, display: null, visible: false, hit: false, rect: null};
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const hitEl = document.elementFromPoint(x, y);
      return {
        found: true, display: style.display, visibility: style.visibility,
        visible: style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0,
        hit: rect.width > 0 && rect.height > 0 && Boolean(hitEl) && (hitEl === el || el.contains(hitEl)),
        hitId: hitEl?.id || '', hitTag: hitEl?.tagName || '', hitClass: hitEl?.className || '',
        hitOuterHTML: hitEl ? hitEl.outerHTML.slice(0, 500) : '',
        stack: document.elementsFromPoint(x, y).slice(0, 8).map(el => ({tag: el.tagName, id: el.id, class: String(el.className || '').slice(0, 120)})),
        x, y,
        rect: {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height},
      };
    };
    const send = describe(byId('sendBtn')), stop = describe(byId('stopBtn'));
    const overlapWidth = send.rect && stop.rect ? Math.min(send.rect.right, stop.rect.right) - Math.max(send.rect.left, stop.rect.left) : 0;
    const overlapHeight = send.rect && stop.rect ? Math.min(send.rect.bottom, stop.rect.bottom) - Math.max(send.rect.top, stop.rect.top) : 0;
    const prompt = byId('promptInput');
    return {
      send, stop,
      queue: describe(document.querySelector('.composer-actions #queueBtn')),
      queueMobile: describe(byId('queueBtnMobile')),
      runningRow: describe(byId('composerRunningRow')),
      hint: byId('turnHint')?.textContent?.trim() || '',
      promptFontSize: prompt ? parseFloat(getComputedStyle(prompt).fontSize) : 0,
      sendClasses: byId('sendBtn')?.className || '',
      stopSendOverlap: overlapWidth > 0.5 && overlapHeight > 0.5,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      compact: window.matchMedia('(max-width: 640px)').matches,
    };
  });
}

function assertVisible(metrics, key, label) {
  assert.equal(metrics[key].found, true, `${label} 不存在`);
  assert.equal(metrics[key].display !== 'none' && metrics[key].visible, true,
    `${label} 应可见：display=${metrics[key].display} rect=${JSON.stringify(metrics[key].rect)}`);
}

function assertHidden(metrics, key, label) {
  assert.equal(metrics[key].found, true, `${label} 不存在`);
  assert.equal(metrics[key].display, 'none', `${label} 应 computed display:none，实际=${metrics[key].display}`);
  assert.equal(metrics[key].visible, false, `${label} 应无可见矩形`);
}

function assertHit(metrics, key, label) {
  assertVisible(metrics, key, label);
  assert.equal(metrics[key].hit, true, `${label} 中心点未真实命中：${JSON.stringify(metrics[key])}`);
}

function assertNoOverflow(metrics, label) {
  assert.ok(metrics.scrollWidth <= metrics.innerWidth,
    `${label} 横向溢出：scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`);
}

async function assertSteerDesktopContract(page, label) {
  const metrics = await readComposerMetrics(page);
  assert.equal(metrics.compact, false, `${label} 不应命中移动断点`);
  assertVisible(metrics, 'send', `${label} #sendBtn`);
  assertVisible(metrics, 'queue', `${label} .composer-actions #queueBtn`);
  assertHidden(metrics, 'queueMobile', `${label} #queueBtnMobile`);
  assert.equal(metrics.hint, 'Enter 追加到当前轮 · Tab 排队发送', `${label} 运行提示错误`);
  assertNoOverflow(metrics, label);
  return metrics;
}

function requestsForMode(requests, mode, threadId) {
  return requests.filter(request => request.path === `/api/threads/${threadId}/send` && request.body?.mode === mode);
}

async function clickAndAssertMode(page, requests, threadId, selector, mode, label) {
  const before = requestsForMode(requests, mode, threadId).length;
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      if (response.request().method() !== 'POST') return false;
      const url = new URL(response.url());
      if (url.pathname !== `/api/threads/${threadId}/send`) return false;
      try { return response.request().postDataJSON()?.mode === mode; } catch { return false; }
    }, {timeout: 8000}),
    page.locator(selector).click({timeout: 8000}),
  ]);
  assert.equal(response.status(), 200, `${label} ${mode} 请求未成功`);
  await response.finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  const after = requestsForMode(requests, mode, threadId);
  assert.equal(after.length, before + 1, `${label} 应真实发出 1 个 ${mode} 请求`);
  assert.equal(after.at(-1).body.text, DRAFT, `${label} ${mode} 请求草稿错误`);
}

async function setTheme(page, theme) {
  await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function runViewport(browser, origin, viewport, requests, allConsoleErrors, allPageErrors) {
  const consoleErrors = [], pageErrors = [], screenshots = [];
  let context = null;
  let page = null;
  const requestStart = requests.length;
  try {
    context = await browser.newContext({
      viewport: {width: viewport.width, height: viewport.height}, deviceScaleFactor: 1,
      isMobile: viewport.isMobile, hasTouch: viewport.hasTouch, userAgent: viewport.userAgent,
      locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
    });
    await context.addInitScript(maxTouchPoints => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped'}));
        Object.defineProperty(navigator, 'maxTouchPoints', {get: () => maxTouchPoints});
      } catch (_) {}
    }, viewport.maxTouchPoints);
    await context.routeWebSocket(/\/ws\//, socket => { socket.onMessage(() => {}); });
    page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 1000)); });
    page.on('pageerror', error => pageErrors.push(String(error.message || error).slice(0, 1000)));
    await page.goto(origin + '/#thread=' + SCENARIOS.steer.id, {waitUntil: 'domcontentloaded', timeout: 20000});
    await openScenario(page, SCENARIOS.steer, viewport, viewport.name);

    if (viewport.kind !== 'mobile') {
      const metrics = await assertSteerDesktopContract(page, viewport.name);
      for (const filename of (SHOT_DIR ? viewport.shots : [])) {
        await setTheme(page, 'light');
        const file = path.join(SHOT_DIR, filename);
        await page.screenshot({path: file, fullPage: false, animations: 'disabled'});
        screenshots.push(file);
      }
      return {name: viewport.name, kind: viewport.kind, status: 'passed', metrics, screenshots, consoleErrors, pageErrors};
    }

    let metrics = await readComposerMetrics(page);
    assert.equal(metrics.compact, true, `${viewport.name} 应命中移动断点`);
    assertHit(metrics, 'send', `${viewport.name} steer #sendBtn`);
    assertHidden(metrics, 'queue', `${viewport.name} steer .composer-actions #queueBtn`);
    assertHit(metrics, 'queueMobile', `${viewport.name} steer #queueBtnMobile`);
    assertVisible(metrics, 'stop', `${viewport.name} steer #stopBtn`);
    assert.equal(metrics.stopSendOverlap, false, `${viewport.name} #stopBtn 与 #sendBtn 重叠`);
    assert.equal(metrics.hint, '运行中 · 点发送追加到当前轮', `${viewport.name} steer 提示错误`);
    assert.ok(metrics.promptFontSize >= 16, `${viewport.name} 输入字号 ${metrics.promptFontSize}px < 16px`);
    assertNoOverflow(metrics, `${viewport.name} steer`);

    await clickAndAssertMode(page, requests, SCENARIOS.steer.id, '#sendBtn', 'steer', `${viewport.name} 单按钮插队`);
    await fillDraft(page, DRAFT);

    for (const [index, filename] of (SHOT_DIR ? viewport.shots : []).entries()) {
      await setTheme(page, filename.includes('-dark-') ? 'dark' : 'light');
      const shotMetrics = await readComposerMetrics(page);
      assertHit(shotMetrics, 'send', `${viewport.name} 截图 #sendBtn`);
      assertHit(shotMetrics, 'queueMobile', `${viewport.name} 截图 #queueBtnMobile`);
      assertNoOverflow(shotMetrics, `${viewport.name} 截图 ${index}`);
      const file = path.join(SHOT_DIR, filename);
      await page.screenshot({path: file, fullPage: false, animations: 'disabled'});
      screenshots.push(file);
    }

    metrics = await readComposerMetrics(page);
    assertHit(metrics, 'queueMobile', `${viewport.name} queue #queueBtnMobile`);
    await clickAndAssertMode(page, requests, SCENARIOS.steer.id, '#queueBtnMobile', 'queue', `${viewport.name} 次级排队`);

    await openScenario(page, SCENARIOS.interrupt, viewport, `${viewport.name} interrupt`);
    metrics = await readComposerMetrics(page);
    assertVisible(metrics, 'send', `${viewport.name} interrupt #sendBtn`);
    assert.ok(metrics.sendClasses.split(/\s+/).includes('is-interrupt'), `${viewport.name} interrupt 缺少 is-interrupt`);
    assertVisible(metrics, 'queueMobile', `${viewport.name} interrupt #queueBtnMobile`);
    assert.equal(metrics.hint, '运行中 · 点发送打断并续聊', `${viewport.name} interrupt 提示错误`);
    assertNoOverflow(metrics, `${viewport.name} interrupt`);

    await openScenario(page, SCENARIOS.queue, viewport, `${viewport.name} queue`);
    metrics = await readComposerMetrics(page);
    assertVisible(metrics, 'send', `${viewport.name} queue #sendBtn`);
    assert.ok(metrics.sendClasses.split(/\s+/).includes('is-queue'), `${viewport.name} queue 缺少 is-queue`);
    assertHidden(metrics, 'queueMobile', `${viewport.name} queue #queueBtnMobile`);
    assertNoOverflow(metrics, `${viewport.name} queue`);

    await openScenario(page, SCENARIOS.empty, viewport, `${viewport.name} empty`);
    metrics = await readComposerMetrics(page);
    assertHidden(metrics, 'send', `${viewport.name} empty #sendBtn`);
    assertHidden(metrics, 'queueMobile', `${viewport.name} empty #queueBtnMobile`);
    assertVisible(metrics, 'stop', `${viewport.name} empty #stopBtn`);
    assertNoOverflow(metrics, `${viewport.name} empty`);

    await openScenario(page, SCENARIOS.awaiting, viewport, `${viewport.name} awaiting`);
    metrics = await readComposerMetrics(page);
    assertHidden(metrics, 'send', `${viewport.name} awaiting #sendBtn`);
    assertHidden(metrics, 'queueMobile', `${viewport.name} awaiting #queueBtnMobile`);
    assertVisible(metrics, 'stop', `${viewport.name} awaiting #stopBtn`);
    assertNoOverflow(metrics, `${viewport.name} awaiting`);

    await openScenario(page, SCENARIOS.idle, viewport, `${viewport.name} idle`);
    metrics = await readComposerMetrics(page);
    assertHidden(metrics, 'runningRow', `${viewport.name} idle #composerRunningRow`);
    assertHidden(metrics, 'queueMobile', `${viewport.name} idle #queueBtnMobile`);
    assertHidden(metrics, 'stop', `${viewport.name} idle #stopBtn`);
    assertVisible(metrics, 'send', `${viewport.name} idle #sendBtn`);
    assertNoOverflow(metrics, `${viewport.name} idle`);

    const viewportRequests = requests.slice(requestStart).filter(request => request.path.endsWith('/send'));
    return {name: viewport.name, kind: viewport.kind, status: 'passed', metrics, screenshots, consoleErrors, pageErrors,
      steerRequests: viewportRequests.filter(request => request.body?.mode === 'steer').length,
      queueRequests: viewportRequests.filter(request => request.body?.mode === 'queue').length};
  } catch (error) {
    error.qaContext = {
      viewport: viewport.name, consoleErrors, pageErrors,
      snapshot: await diagnosticSnapshot(page),
      recentRequests: requests.slice(-12).map(request => ({path: request.path, mode: request.body?.mode})),
    };
    throw error;
  } finally {
    allConsoleErrors.push(...consoleErrors);
    allPageErrors.push(...pageErrors);
    if (context) await context.close().catch(() => {});
  }
}

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

async function main() {
  // 所有 browser/server 句柄在 try 头部预声明；任一阶段失败都由同一 finally 安全清理。
  let browser = null;
  let browserServer = null;
  let server = null;
  let tempRoot = null;
  let watchdog = null;
  let browserPid = null;
  let timedOut = false;
  let failure = null;
  const cleanupErrors = [];
  const results = [];
  const allConsoleErrors = [];
  const allPageErrors = [];
  const requests = [];
  const screenshotPaths = [];
  try {
    assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
    if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, {recursive: true});
    server = createFixtureServer(requests);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-running-composer-'));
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
    }, 110000);
    watchdog.unref?.();

    for (const viewport of VIEWPORTS) {
      const result = await runViewport(browser, origin, viewport, requests, allConsoleErrors, allPageErrors);
      results.push(result);
      screenshotPaths.push(...result.screenshots);
      console.log(`[PASS] ${viewport.name}${viewport.kind === 'mobile'
        ? ` — steer=${result.steerRequests} queue=${result.queueRequests}` : ''}`);
    }
    assert.equal(timedOut, false, '专项测试触发 110 秒内部看门狗');
    assert.deepEqual(allConsoleErrors, [], `console.error 必须为 0：${allConsoleErrors.join(' | ')}`);
    assert.deepEqual(allPageErrors, [], `pageerror 必须为 0：${allPageErrors.join(' | ')}`);
    assert.equal(results.length, VIEWPORTS.length, '视口结果数量不完整');
    const steerCount = Object.values(SCENARIOS).reduce((sum, scenario) => sum + requestsForMode(requests, 'steer', scenario.id).length, 0);
    const queueCount = Object.values(SCENARIOS).reduce((sum, scenario) => sum + requestsForMode(requests, 'queue', scenario.id).length, 0);
    assert.equal(steerCount, 4, `手机 steer 真实点击次数应为 4，实际=${steerCount}`);
    assert.equal(queueCount, 4, `手机 queue 真实点击次数应为 4，实际=${queueCount}`);
    if (SHOT_DIR) {
      assert.deepEqual(screenshotPaths.map(file => path.basename(file)).sort(), [...EXPECTED_SHOTS].sort(), '截图文件名集合不符合要求');
      for (const file of screenshotPaths) assert.ok(fs.statSync(file).size > 1000, '截图为空：' + file);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (watchdog) clearTimeout(watchdog);
    try { if (browser) await browser.close(); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    try { if (browserServer) await browserServer.close(); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    try { if (server) await closeServer(server); } catch (error) { cleanupErrors.push(String(error.message || error)); }
    try { if (tempRoot) fs.rmSync(tempRoot, {recursive: true, force: true, maxRetries: 3}); } catch (error) { cleanupErrors.push(String(error.message || error)); }
  }
  const residualBrowserProcess = processAlive(browserPid);
  const residualProfile = tempRoot ? fs.existsSync(tempRoot) : false;
  if (residualBrowserProcess || residualProfile) cleanupErrors.push(`清理残留 browser=${residualBrowserProcess} profile=${residualProfile}`);
  if (cleanupErrors.length) console.error('cleanup:', cleanupErrors.join(' | '));
  if (failure) {
    if (failure.qaContext) console.error('QA context:', JSON.stringify(failure.qaContext, null, 2));
    throw failure;
  }
  assert.deepEqual(cleanupErrors, [], '清理阶段发生错误');
  console.log(`\nPASS ${results.length} viewports; real clicks: steer=${requestsForMode(requests, 'steer', SCENARIOS.steer.id).length}, `
    + `queue=${requestsForMode(requests, 'queue', SCENARIOS.steer.id).length}; `
    + `console.error=${allConsoleErrors.length}; pageerror=${allPageErrors.length}; screenshots=${screenshotPaths.length}`);
  console.log('cleanup: browser=ok profile=ok server=ok');
  for (const file of screenshotPaths) console.log('screenshot: ' + file);
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
