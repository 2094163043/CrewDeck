'use strict';

// 柔焦片与贴底跟随的真实浏览器回归测试：开启动效、按段落整段到达（AGY 思考节奏），
// 逐帧确认贴底状态下内容只上移、不回跳，且段落间空白不会被包成 span.mc-tok；
// 增量停在链接地址中段或 "1. *" 时，半截 Markdown 不能先渲染成更高的结构再回缩。
// 支持 APP_STATIC_DIR 指向旧产物目录，用于验证旧行为会失败、新行为通过。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');
const {WebSocketServer, WebSocket} = require(process.env.GEOMETRY_WS_MODULE
  || '/data/apps/crewdeck-hub/.node24-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/ws');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE
  || '/data/apps/crewdeck-hub/home/.local/mcp-tools/node_modules/playwright');  // privacy-audit: ignore

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_STATIC_DIR = path.join(ROOT, 'static');
const STATIC_DIR = path.resolve(ROOT, process.env.APP_STATIC_DIR || 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/data/apps/crewdeck-hub/bin/chromium';
const SHOT_DIR = path.join(ROOT, 'qa-stream-token-follow');
const THREAD_ID = 'c3d4e5f6a1b2';
const USER_ID = 7000;
const ASSISTANT_ID = 7001;
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const VIEWPORTS = [
  {name: 'desktop-1440x900', width: 1440, height: 900, hasTouch: false, isMobile: false, userAgent: undefined},
  {name: 'ipad-landscape-1180x820', width: 1180, height: 820, hasTouch: true, isMobile: false, userAgent: IPAD_UA},
  {name: 'ipad-portrait-820x1180', width: 820, height: 1180, hasTouch: true, isMobile: false, userAgent: IPAD_UA},
  {name: 'mobile-390x844', width: 390, height: 844, hasTouch: true, isMobile: true, userAgent: IPHONE_UA},
];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json',
};
const THINK_PARAS = [
  'Schema inspection reveals the complete set of tables and the columns that matter for pending state.',
  'Thread metrics indicate several sessions since yesterday, so abandoned threads must be separated from halted ones.',
  'Filtered counts reveal a few cancelled sessions, while finished states might still mask pending user inputs.',
  'Cross-session handoff patterns suggest some threads continued elsewhere, which needs one more structural query.',
];
const LONG_DIR = 'file:///data/apps/crewdeck-hub/workspaces/default/opensource/modules/inbox_cleanup';
const COMMENTARY = `先核对改动位置：[routes.py](${LONG_DIR}/handlers/routes.py) 和 [db.py](${LONG_DIR}/storage/db.py)。`;
const BODY_PARAS = [
  '统计结论：昨天以来共有若干会话，其中运行中两条，其余均已正常结束。',
  '### 待处理（2 个）\n1. **[任务状态统计](conversation://ce69bbc6594a)** 等待用户确认。\n2. **[刷新额度很慢](conversation://f15f4a11dc9a)** 仍在运行。',
  `相关文件：[routes.py](${LONG_DIR}/handlers/routes.py) 与 [db.py](${LONG_DIR}/storage/db.py)。`,
];
// 页面上应看到的纯文字：链接只剩标签，去掉强调与标题标记。
const visibleText = text => text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*#]/g, '').trim();
const visibleTail = text => visibleText(text.split('\n').at(-1)).slice(-8);

const clone = value => JSON.parse(JSON.stringify(value));
const nowSec = () => Math.floor(Date.now() / 1000);

function makeThread() {
  const now = nowSec();
  return {
    id: THREAD_ID, parent_thread_id: null, title: '柔焦片贴底验收', workspace_dir: '/fixture/workspace',
    pinned: 0, running: 1, compacting: false, queued_count: 0, unread_done: 0, last_status: 'running',
    last_msg_id: ASSISTANT_ID, created_at: now - 300, updated_at: now,
    preferred_engine: 'agy', preferred_model: 'gemini-4-neon-high', preferred_effort: 'high',
    preferred_exit: 'auto', permission_mode: 'auto', active_turn_id: ASSISTANT_ID,
    supports_steer: true, supports_interrupt: true, running_input_mode: 'steer',
  };
}

function initialMessages() {
  const createdAt = nowSec();
  const rows = [];
  for (let i = 0; i < 4; i++) {
    rows.push({id: 6000 + i * 2, thread_id: THREAD_ID, role: 'user', status: 'done',
      content: `历史第 ${i + 1} 轮：统计任务状态。`, created_at: createdAt - 600 + i * 20});
    rows.push({id: 6001 + i * 2, thread_id: THREAD_ID, role: 'assistant', engine: 'agy', model: 'gemini-4-neon-high',
      status: 'done', content: `历史回复 ${i + 1}：` + '用于撑满滚动容器的历史正文段落。\n\n'.repeat(10),
      thinking: '历史思考。', tool_events: [], stage_metrics: {}, created_at: createdAt - 599 + i * 20});
  }
  rows.push({id: USER_ID, thread_id: THREAD_ID, role: 'user', status: 'done',
    content: '统计昨天到现在的会话和任务状态。', created_at: createdAt - 60});
  rows.push({id: ASSISTANT_ID, thread_id: THREAD_ID, role: 'assistant', engine: 'agy', model: 'gemini-4-neon-high',
    status: 'streaming', content: '', thinking: '', tool_events: [],
    stage_metrics: {current_phase: 'thinking', trace_stream: [], prompt_dispatched: true}, created_at: createdAt - 59});
  return rows;
}

// 截断点：半句、停在 "1. *"、停在链接地址中段，最后补全。
function partialCuts(text) {
  const cuts = new Set([Math.ceil(text.length / 2), text.length]);
  for (const m of text.matchAll(/\d\. \*\*/g)) cuts.add(m.index + 4);
  for (const m of text.matchAll(/\]\(/g)) cuts.add(Math.min(text.length, m.index + 40));
  return [...cuts].sort((a, b) => a - b);
}

// 每段先到半句、再补全：补全时同一 <p> 内文本增长，必然生成正常柔焦片；
// 新段落整块到达时，段落后的换行走纯空白增量路径，这正是旧实现产生回跳的位置。
// 汇报与正文还会停在链接地址中段和 "1. *"，覆盖半截 Markdown 先撑高再回缩的回跳。
function buildStates() {
  const states = [];
  const thinkingItem = text => ({id: 'th_1', kind: 'thinking', text, ts_ms: 1000, duration_ms: 4000});
  const commentaryItem = text => ({id: 'c_1', kind: 'commentary', text, ts_ms: 6000});
  let elapsed = 2000;
  for (let n = 1; n <= THINK_PARAS.length; n++) {
    const para = THINK_PARAS[n - 1];
    for (const [suffix, last] of [['a', para.slice(0, Math.ceil(para.length / 2))], ['b', para]]) {
      const thinking = [...THINK_PARAS.slice(0, n - 1), last].join('\n\n');
      elapsed += 500;
      states.push({label: `thinking-${n}${suffix}`, thinking, content: '', phase: 'thinking', trace: [thinkingItem(thinking)],
        elapsed_ms: elapsed, expect: suffix === 'b' ? para : null});
    }
  }
  const thinking = THINK_PARAS.join('\n\n');
  for (const cut of partialCuts(COMMENTARY)) {
    elapsed += 500;
    states.push({label: `commentary-${cut}`, thinking, content: '', phase: 'commentary',
      trace: [thinkingItem(thinking), commentaryItem(COMMENTARY.slice(0, cut))], elapsed_ms: elapsed,
      expect: cut === COMMENTARY.length ? visibleTail(COMMENTARY) : null});
  }
  const trace = [thinkingItem(thinking), commentaryItem(COMMENTARY)];
  for (let n = 1; n <= BODY_PARAS.length; n++) {
    const para = BODY_PARAS[n - 1];
    for (const cut of partialCuts(para)) {
      elapsed += 500;
      states.push({label: `body-${n}-${cut}`, thinking, content: [...BODY_PARAS.slice(0, n - 1), para.slice(0, cut)].join('\n\n'), phase: 'answer',
        trace, first_body_ms: 7000, elapsed_ms: elapsed, expect: cut === para.length ? visibleTail(para) : null});
    }
  }
  return states;
}

function createFixture() {
  const auth = {access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
    unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true, min_password_len: 8, retry_after: 0};
  const uiPrefs = {thinking_display: 'auto', auto_translate_thinking: false, hide_thinking: false,
    sidebar_mode: 'flat', task_popup_notify: false, browser_notify: false};
  const sockets = new Set();
  let thread = makeThread();
  let messages = initialMessages();
  const json = (res, value, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}).end(JSON.stringify(value));
  const bootstrap = () => ({
    engine_ui_meta: {}, context_windows: {}, threads_version: 'stf-v1', thread_history_enabled: true, turn_controls: 1,
    slash_capabilities: {}, engines: [{id: 'agy', name: 'AGY', logged_in: true, models: ['gemini-4-neon-high'], default_model: 'gemini-4-neon-high'}],
    discovered_engines: [], installed_discovered_clis: [], engine_accounts: [], gateway_bindings: {}, gateway_model_efforts: {},
    default_account_meta: {}, custom_providers: [], dots_enabled: false, dots_summary: {}, exits: [],
    workspaces: [{name: 'Fixture', path: '/fixture/workspace'}], threads: [clone(thread)],
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false}, peer: null, has_passcode: false, auth,
    ui_prefs: clone(uiPrefs), remote_quota_presets: [], provider_presets: [], local_title_models: [], model_metadata_overrides: {},
    model_pricing: {}, local_gateways: {}, gateway_plugin_config: {}, custom_exits: {}, admin_panel_url: '',
    workbench_customization: {}, native_orchestrator: {},
  });
  const detail = () => ({thread: clone(thread), messages: clone(messages), compact_events: [], compaction_status: null,
    has_more_messages: false, version: 'stf-' + THREAD_ID, before: null});
  const resolveStaticFile = relative => {
    const bases = [STATIC_DIR];
    if (path.resolve(DEFAULT_STATIC_DIR) !== STATIC_DIR) bases.push(DEFAULT_STATIC_DIR);
    for (const base of bases) {
      const file = path.resolve(base, relative);
      if (!file.startsWith(base + path.sep)) continue;
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
    return null;
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/api/auth/status') return json(res, auth);
      if (url.pathname === '/api/bootstrap') return json(res, bootstrap());
      if (url.pathname === '/api/ui-prefs') return json(res, {ui_prefs: clone(uiPrefs)});
      if (url.pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [clone(thread)]});
      const match = url.pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (match && req.method === 'GET') {
        if (decodeURIComponent(match[1]) !== THREAD_ID) return json(res, {detail: 'Thread not found'}, 404);
        return json(res, detail());
      }
      if (url.pathname.startsWith('/api/')) return json(res, {});
      if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
      if (url.pathname === '/sw.js') return res.writeHead(204, {'Content-Type': 'application/javascript; charset=utf-8'}).end();
      const relative = url.pathname === '/' ? 'index.html'
        : url.pathname.startsWith('/static/') ? url.pathname.slice('/static/'.length) : url.pathname.replace(/^\//, '');
      const file = resolveStaticFile(relative);
      if (!file) return json(res, {detail: 'Not Found'}, 404);
      res.writeHead(200, {'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store'})
        .end(fs.readFileSync(file));
    } catch (error) {
      json(res, {detail: String(error.message || error)}, 500);
    }
  });
  const wss = new WebSocketServer({noServer: true});
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!url.pathname.startsWith('/ws/')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, url));
  });
  wss.on('connection', (ws, req, url) => {
    const match = url.pathname.match(/^\/ws\/threads\/([^/]+)$/);
    ws._threadId = match ? decodeURIComponent(match[1]) : '';
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => {});
    ws.on('message', data => { if (String(data) === 'ping' && ws.readyState === WebSocket.OPEN) ws.send('pong'); });
    if (ws._threadId === THREAD_ID) {
      const d = detail();
      ws.send(JSON.stringify({type: 'snapshot', thread: d.thread, messages: d.messages, compact_events: [], compaction_status: null, version: d.version}));
    }
  });
  return {
    reset() {
      for (const ws of sockets) { try { ws.terminate(); } catch (_) {} }
      sockets.clear();
      thread = makeThread();
      messages = initialMessages();
    },
    emit(state) {
      const msg = messages.find(item => item.id === ASSISTANT_ID);
      const stageMetrics = {current_phase: state.phase, trace_stream: clone(state.trace), prompt_dispatched: true,
        ...(state.first_body_ms != null ? {first_body_ms: state.first_body_ms} : {})};
      Object.assign(msg, {status: 'streaming', content: state.content, thinking: state.thinking, tool_events: [], stage_metrics: clone(stageMetrics)});
      const text = JSON.stringify({type: 'turn_update', thread_id: THREAD_ID, message_id: ASSISTANT_ID,
        content: msg.content, thinking: msg.thinking, tool_events: [],
        telemetry: {current_phase: state.phase, stage_metrics: clone(stageMetrics), elapsed_ms: state.elapsed_ms, prompt_dispatched: true}});
      for (const ws of sockets) if (ws._threadId === THREAD_ID && ws.readyState === WebSocket.OPEN) ws.send(text);
    },
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      for (const ws of sockets) { try { ws.terminate(); } catch (_) {} }
      sockets.clear();
      wss.close();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// 逐帧记录：用户提问气泡在视口中的 top 只能随新内容上移；任何下移都是可见回跳。
function installFrameProbe({userId, msgId}) {
  const sc = document.getElementById('chatScroll');
  const W = window.__stf = {frames: 0, downs: [], whitespaceTokens: 0, textTokenFrames: 0, rawLinkFrames: 0, rawLinkSample: '', whitespaceSample: '', maxGap: 0, stopped: false, prevTop: null};
  const tick = () => {
    if (W.stopped) return;
    W.frames++;
    const bubble = document.querySelector(`#chatStream [data-msg-id="${userId}"]`);
    const top = bubble ? bubble.getBoundingClientRect().top : NaN;
    if (W.prevTop != null && Number.isFinite(top) && top > W.prevTop + 0.5 && W.downs.length < 20) {
      W.downs.push({from: Math.round(W.prevTop * 10) / 10, to: Math.round(top * 10) / 10, at: Math.round(performance.now())});
    }
    if (Number.isFinite(top)) W.prevTop = top;
    const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    if (gap > W.maxGap) W.maxGap = gap;
    let textTokens = 0;
    for (const span of document.querySelectorAll('#chatStream span.mc-tok')) {
      if (/\S/.test(span.textContent || '')) textTokens++;
      else {
        W.whitespaceTokens++;
        const prev = span.previousSibling, next = span.nextSibling;
        const name = node => !node ? '∅' : node.nodeType === 3 ? JSON.stringify(node.data.slice(-10)) : node.nodeName;
        W.whitespaceSample ||= `${span.parentElement?.nodeName}: ${name(prev)} [${JSON.stringify(span.textContent)}] ${name(next)}`;
      }
    }
    if (textTokens) W.textTokenFrames++;
    const cardText = document.querySelector(`#chatStream article[data-msg-id="${msgId}"]`)?.textContent || '';
    const raw = cardText.match(/.{0,12}\]\((?:file|conversation):.{0,12}/);
    if (raw) {
      W.rawLinkFrames++;
      if (!W.rawLinkSample) {
        const host = [...document.querySelectorAll(`#chatStream article[data-msg-id="${msgId}"] *`)].reverse().find(el => /\]\((?:file|conversation):/.test(el.textContent || ''));
        W.rawLinkSample = `${host ? host.nodeName + '.' + String(host.className || '').split(' ').join('.') : '?'}: ${raw[0]}`;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function readCard({msgId}) {
  const card = document.querySelector(`#chatStream article[data-msg-id="${msgId}"]`);
  const think = card?.querySelector('.worklog-think-prose');
  const prose = card?.querySelector('[data-prose-idx]');
  const sc = document.getElementById('chatScroll');
  return {
    hasCard: Boolean(card),
    thinkingText: think?.textContent || '',
    proseText: prose?.textContent || '',
    cardText: card?.textContent || '',
    tokens: card ? card.querySelectorAll('span.mc-tok').length : 0,
    gap: sc ? sc.scrollHeight - sc.scrollTop - sc.clientHeight : null,
    rootScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  };
}

async function waitFor(fn, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last.ok) return last.value;
    await pause(25);
  }
  throw new Error(`等待超时：${label}；最后状态=${JSON.stringify(last?.value)}`);
}

async function runViewport(browser, fixture, origin, viewport) {
  fixture.reset();
  const errors = [];
  const context = await browser.newContext({
    viewport: {width: viewport.width, height: viewport.height}, deviceScaleFactor: 1,
    hasTouch: viewport.hasTouch, isMobile: viewport.isMobile, userAgent: viewport.userAgent,
    // 必须开启动效：柔焦片只在非减弱动效下生成，减弱动效会掩盖本问题。
    reducedMotion: 'no-preference',
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
        localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({task_popup_notify: false, browser_notify: false}));
      } catch (_) {}
    });
    page.on('pageerror', error => errors.push('pageerror: ' + String(error?.message || error).slice(0, 500)));
    page.on('console', message => {
      if (message.type() === 'error' && !/does not have a MIME type/.test(message.text())) errors.push('console.error: ' + message.text().slice(0, 500));
    });
    await page.goto(`${origin}/?thread=${THREAD_ID}&viewport=${viewport.name}`, {waitUntil: 'domcontentloaded', timeout: 20000});
    await page.waitForFunction(id => document.readyState === 'complete'
      && document.querySelector(`#chatStream article[data-msg-id="${id}"]`) !== null
      && document.querySelector('#lockOverlay')?.hidden === true, ASSISTANT_ID, {timeout: 15000});
    await page.evaluate(() => document.fonts?.ready?.then(() => true));
    const motion = await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    assert.equal(motion, false, `${viewport.name} 必须在开启动效的条件下运行`);
    await waitFor(async () => {
      const s = await page.evaluate(readCard, {msgId: ASSISTANT_ID});
      return {ok: s.hasCard && s.gap <= 2, value: s};
    }, `${viewport.name} 首屏贴底`);
    await pause(300);
    await page.evaluate(installFrameProbe, {userId: USER_ID, msgId: ASSISTANT_ID});

    for (const state of buildStates()) {
      fixture.emit(state);
      if (state.expect) {
        await waitFor(async () => {
          const s = await page.evaluate(readCard, {msgId: ASSISTANT_ID});
          return {ok: s.cardText.includes(state.expect), value: s.cardText.slice(-200)};
        }, `${viewport.name} 事件 ${state.label}`);
      }
      // 留出柔焦片渐显与 480ms 拆包时间，回跳发生在拆包那一帧。
      await pause(700);
    }
    const stats = await page.evaluate(() => { window.__stf.stopped = true; return clone(window.__stf); function clone(v) { return JSON.parse(JSON.stringify(v)); } });
    const final = await page.evaluate(readCard, {msgId: ASSISTANT_ID});
    fs.mkdirSync(SHOT_DIR, {recursive: true});
    await page.screenshot({path: path.join(SHOT_DIR, `${viewport.name}-streaming.png`), fullPage: false});

    assert.ok(stats.textTokenFrames > 0, `${viewport.name} 未生成任何文字柔焦片，测试未覆盖动效路径`);
    assert.ok(stats.frames > 60, `${viewport.name} 采样帧数过少：${stats.frames}`);
    assert.deepEqual(stats.downs, [], `${viewport.name} 贴底跟随时内容向下回跳：${JSON.stringify(stats.downs)}`);
    assert.equal(stats.whitespaceTokens, 0, `${viewport.name} 出现纯空白柔焦片 ${stats.whitespaceTokens} 帧次（段落间换行被包成 span）：${stats.whitespaceSample}`);
    assert.equal(stats.rawLinkFrames, 0, `${viewport.name} 流式期间露出半截链接原文 ${stats.rawLinkFrames} 帧：${stats.rawLinkSample}`);
    assert.ok(stats.maxGap <= 2, `${viewport.name} 贴底间隙超过 2px：${stats.maxGap}`);
    for (const para of THINK_PARAS) assert.ok(final.thinkingText.includes(para), `${viewport.name} 思考段落缺失：${para.slice(0, 30)}`);
    for (const para of [COMMENTARY, ...BODY_PARAS]) {
      for (const line of para.split('\n')) assert.ok(final.cardText.includes(visibleText(line).replace(/^\d+\. /, '')), `${viewport.name} 段落缺失：${line.slice(0, 20)}`);
    }
    assert.ok(final.rootScrollWidth <= final.innerWidth + 1, `${viewport.name} 页面横向溢出 ${final.rootScrollWidth}/${final.innerWidth}`);
    assert.deepEqual(errors, [], `${viewport.name} 存在页面错误：${JSON.stringify(errors)}`);
    console.log(`通过  ${viewport.name}｜${stats.frames} 帧｜0 次回跳｜0 个纯空白柔焦片｜0 帧半截链接｜最大贴底间隙 ${Math.round(stats.maxGap * 10) / 10}px`);
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少静态产物：' + path.join(STATIC_DIR, name));
  }
  const fixture = createFixture();
  let browserServer = null, browser = null;
  try {
    const origin = await fixture.listen();
    browserServer = await chromium.launchServer({headless: true, executablePath: CHROMIUM,
      args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-background-networking'], timeout: 20000});
    browser = await chromium.connect({wsEndpoint: browserServer.wsEndpoint()});
    for (const viewport of VIEWPORTS) await runViewport(browser, fixture, origin, viewport);
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (browserServer) await browserServer.close(); } catch (_) {}
    try { await fixture.close(); } catch (_) {}
  }
  console.log(`柔焦片贴底回归全部通过；截图目录：${SHOT_DIR}`);
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
