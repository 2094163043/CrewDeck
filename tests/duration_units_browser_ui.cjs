'use strict';
// 全站耗时分钟/小时单位换算：纯 Node 本地桩服务与 CDP 无头 Chromium 五视口验收。
// 仅读取静态构建产物，所有业务接口与 WebSocket 握手均由本地桩提供。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const staticDir = path.resolve(__dirname, '../static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const THREAD_ID = 't_duration_units';
const SUBAGENT_ID = 'sa_duration_minute';
const PREFS_KEY = 'tailai_ui_prefs_v1';
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};

const thread = {
  id: THREAD_ID, title: '耗时分钟与小时单位验收', workspace_dir: WORKSPACE,
  pinned: 0, running: 0, compacting: false, queued_count: 0, unread_done: 0,
  last_status: 'done', last_started_at: 1796774000, last_done_at: 1796778000,
  created_at: 1796774000, updated_at: 1796778000,
  preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
  preferred_exit: 'auto', permission_mode: 'auto',
};

const subagentRun = {
  id: SUBAGENT_ID, thread_id: THREAD_ID, parent_message_id: 3, status: 'done',
  harness: 'codex', harness_name: 'Codex', model: 'gpt-5-codex', effort: 'medium',
  permission_mode: 'auto', task: '核对分钟级子代理耗时显示', task_preview: '核对分钟级子代理耗时显示',
  content: '子代理检查完成。', thinking: '**核对耗时**\n逐项检查分钟级显示。',
  duration_ms: 296400, tool_count: 4, input_tokens: 1000, output_tokens: 200,
  changed_files: [], ancestors: [], children: [], tool_events: [],
  stage_metrics: {usage_source: 'reported', pricing: {pricing_known: false}, checkpoint: {step_count: 3, elapsed_sec: 125}},
};

function buildToolEvents(prefix, count) {
  return Array.from({length: count}, (_, index) => ({
    id: `${prefix}-${index + 1}`, name: 'shell', title: index === 0 ? 'Shell: tailai-subagent' : 'Shell',
    status: 'done', detail: index === 0 ? 'tailai-subagent --harness codex 核对分钟级子代理耗时显示' : 'pwd',
    output: index === 0 ? '子代理：Codex｜会话：sa_duration_minute｜模式：auto' : WORKSPACE,
    duration_ms: index === 0 ? 296400 : 1000,
  }));
}

function buildMessages() {
  return [
    {
      id: 1, thread_id: THREAD_ID, role: 'user', engine: 'codex', model: 'gpt-5-codex',
      content: '请验证秒级、分钟级与小时级耗时显示。', thinking: '', tool_events: [], status: 'done',
      created_at: 1796774390, done_at: 1796774391,
    },
    {
      id: 2, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', content: '秒级耗时显示正常。', thinking: '**秒级验证**\n检查十八秒边界。',
      tool_events: [], duration_ms: 18000, first_body_ms: 1200,
      stage_metrics: {
        current_phase: 'answer', first_body_ms: 1200, estimated_body_tps: 32.5, thinking_ms: 2500,
        phases: {thinking: {duration_ms: 2500}, answer: {duration_ms: 15500, chars: 10}},
        trace_stream: [
          {kind: 'thinking', text: '**秒级验证**\n检查十八秒边界。', ts_ms: 10},
          {kind: 'answer', text: '秒级耗时显示正常。', ts_ms: 2600},
        ],
      },
      created_at: 1796774391, done_at: 1796774409,
      input_tokens: 1000, output_tokens: 120, total_tokens: 1120,
    },
    {
      id: 3, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', content: '分钟级耗时显示正常。', thinking: '**分钟级验证**\n检查子代理与工具耗时。',
      tool_events: buildToolEvents('minute-tool', 8), subagent_runs: [subagentRun],
      duration_ms: 296400, first_body_ms: 13700,
      stage_metrics: {
        current_phase: 'answer', first_body_ms: 13700, estimated_body_tps: 101.7, thinking_ms: 13700,
        phases: {
          thinking: {duration_ms: 13700},
          tools: {duration_ms: 280000, step_count: 8, steps: [
            {id: 'minute-tool-1', title: 'Shell: tailai-subagent', duration_ms: 296400, arg_tokens: 100, output_tokens: 200},
            ...Array.from({length: 7}, (_, index) => ({id: `minute-tool-${index + 2}`, title: 'Shell', duration_ms: 1000, arg_tokens: 10, output_tokens: 20})),
          ]},
          answer: {duration_ms: 2700, chars: 10},
        },
        trace_stream: [
          {kind: 'thinking', text: '**分钟级验证**\n检查子代理与工具耗时。', ts_ms: 10},
          {kind: 'commentary', text: '正在核对八次工具调用', ts_ms: 500},
          {kind: 'tool', tool_id: 'minute-tool-1', ts_ms: 700},
          {kind: 'answer', text: '分钟级耗时显示正常。', ts_ms: 13700},
        ],
      },
      created_at: 1796774409, done_at: 1796774705,
      input_tokens: 2000, output_tokens: 240, total_tokens: 2240,
    },
    {
      id: 4, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', content: '小时级耗时显示正常。', thinking: '**小时级验证**\n检查超过一小时的思考与总耗时。',
      tool_events: [], duration_ms: 3725000, first_body_ms: 75000,
      stage_metrics: {
        current_phase: 'answer', first_body_ms: 75000, estimated_body_tps: 101.7, thinking_ms: 3720000,
        phases: {thinking: {duration_ms: 3720000}, answer: {duration_ms: 5000, chars: 10}},
        trace_stream: [
          {kind: 'thinking', text: '**小时级验证**\n检查超过一小时的思考与总耗时。', ts_ms: 10},
          {kind: 'answer', text: '小时级耗时显示正常。', ts_ms: 3725000},
        ],
      },
      created_at: 1796774705, done_at: 1796778430,
      input_tokens: 3000, output_tokens: 360, total_tokens: 3360,
    },
  ];
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch { resolve(raw); }
    });
    req.on('error', reject);
  });
}

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const messages = buildMessages();
  const threads = [thread];
  const bootstrap = {
    threads, workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
    exits: [], context_windows: {}, engine_accounts: {}, gateway_bindings: {},
    thread_history_enabled: false, slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {}, auth: {unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false},
    custom_providers: [], native_orchestrator: {}, model_pricing: {},
  };
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    const json = (data, status = 200) => res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/auth/status') {
      hit('authStatus');
      return json({unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false});
    }
    if (pathname === '/api/bootstrap') { hit('bootstrap'); return json(bootstrap); }
    if (pathname === '/api/threads' && req.method === 'GET') { hit('threads'); return json({threads}); }
    if (/^\/api\/threads\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').pop());
      if (id === THREAD_ID) {
        hit('threadDetail');
        return json({thread, messages, has_more_messages: false, queued_prompts: [], version: 'fixture-duration-v1'});
      }
      return json({thread: null, messages: []}, 404);
    }
    if (pathname === `/api/subagents/runs/${SUBAGENT_ID}` || pathname === `/api/subagents/${SUBAGENT_ID}`) {
      hit('subagentDetail'); return json({run: subagentRun});
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        hit('uiPrefsPut'); await readBody(req); return json({ok: true, ui_prefs: {}});
      }
      return json({ui_prefs: {}});
    }
    if (pathname === '/api/workspaces') return json({workspaces: bootstrap.workspaces});
    if (pathname === '/api/engines') return json({engines: bootstrap.engines});
    if (pathname === '/api/inbox') return json({counts: {all: 0}, items: []});
    if (pathname === '/api/pc/sessions') return json({hosts: [], sessions: [], session_count: 0});
    if (pathname.endsWith('/cowork')) return json({assistant_id: null, enabled_skills: [], disabled_skills: []});
    if (pathname.endsWith('/read')) return json({ok: true});
    if (pathname.startsWith('/api/')) return json({});
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.promises.readFile(file);
      return res.writeHead(200, {
        'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  return {
    server, hits,
    resetHits() { for (const key of Object.keys(hits)) delete hits[key]; },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close(); server.closeAllConnections();
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      onEvent?.(message);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
    pending.set(id, message => {
      clearTimeout(timer); pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(probe, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(50);
  }
  throw new Error('等待超时：' + label);
}

function stableClickPoint(selector) {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.visibility === 'hidden' || style.display === 'none') return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const sample = () => {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? {x, y} : null;
  };
  return sample();
}

async function stableClickPointStable(selector) {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const sample = () => {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    if (node.tagName === 'SUMMARY') {
      // 窄屏摘要内的详情按钮可能占据中心；改点摘要文本，避免误开抽屉。
      const x = Math.min(innerWidth - 1, Math.max(0, box.x + Math.min(20, box.width / 4)));
      const y = Math.min(innerHeight - 1, Math.max(0, box.y + Math.min(14, box.height / 2)));
      const hit = document.elementFromPoint(x, y);
      return hit && node.contains(hit) && !hit.closest('button,a') ? {x, y} : null;
    }
    const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? {x, y} : null;
  };
  const first = sample();
  if (!first) return null;
  await new Promise(resolve => setTimeout(resolve, 60));
  const second = sample();
  return second && Math.abs(second.x - first.x) < 1 && Math.abs(second.y - first.y) < 1 ? second : null;
}

function readLayout() {
  const input = document.querySelector('#promptInput');
  return {
    width: innerWidth,
    height: innerHeight,
    documentScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    promptFontSize: input ? Number.parseFloat(getComputedStyle(input).fontSize) : 0,
  };
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
  const viewports = [
    {label: '桌面 1440×900 浅色', width: 1440, height: 900, theme: 'light', touch: false},
    {label: '桌面 1440×900 深色', width: 1440, height: 900, theme: 'dark', touch: false},
    {label: 'iPad 横屏 1024×768', width: 1024, height: 768, theme: 'light', touch: true},
    {label: 'iPad 竖屏 820×1180', width: 820, height: 1180, theme: 'light', touch: true},
    {label: '手机窄屏 390×844', width: 390, height: 844, theme: 'light', touch: true},
  ];
  try {
    for (const viewport of viewports) {
      const {label, width, height, theme, touch} = viewport;
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      eventHandler = message => {
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
          errors.push(message.params.entry.text);
        }
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      };
      const dispatchClick = async point => {
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const click = async selector => {
        const point = await until(() => evaluate(`(${stableClickPointStable})(${JSON.stringify(selector)})`), '可点击 ' + selector, 6000);
        await dispatchClick(point);
      };
      const visible = selector => evaluate(`(() => {
        const node=document.querySelector(${JSON.stringify(selector)});
        return Boolean(node?.getClientRects().length && node.getBoundingClientRect().width && node.getBoundingClientRect().height
          && getComputedStyle(node).visibility!=='hidden' && getComputedStyle(node).display!=='none');
      })()`);
      const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent?.replace(/\\s+/g,' ').trim() || ''`);
      const openDetails = async selector => {
        if (await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})?.closest('details')?.open)`)) return;
        await click(selector);
        await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})?.closest('details')?.open)`), '展开 ' + selector);
      };
      const audit = async phase => {
        const layout = await evaluate(`(${readLayout})()`);
        assert.equal(layout.width, width, label + '：视口宽度漂移');
        assert.equal(layout.height, height, label + '：视口高度漂移');
        assert.ok(layout.documentScrollWidth <= layout.width,
          `${label} / ${phase}：文档横向溢出 scrollWidth=${layout.documentScrollWidth}, innerWidth=${layout.width}`);
        assert.ok(layout.bodyScrollWidth <= layout.width,
          `${label} / ${phase}：页面横向溢出 scrollWidth=${layout.bodyScrollWidth}, innerWidth=${layout.width}`);
        // 桌面精细指针下 Pi 输入岛字号为 15px；触屏/窄屏必须保持 16px 防止聚焦缩放。
        const minPromptFont = touch ? 16 : 15;
        assert.ok(layout.promptFontSize >= minPromptFont,
          `${label} / ${phase}：#promptInput 字号 ${layout.promptFontSize}px < ${minPromptFont}px`);
        return layout;
      };
      const ensureSidebar = async () => {
        if (await evaluate("document.querySelector('#sidebar').getBoundingClientRect().right > 0")) return;
        await click('#toggleSidebarBtn');
        await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"), '侧栏抽屉打开');
      };
      const waitBoot = () => until(() => evaluate(`document.readyState==='complete' && document.querySelector('[data-tid="${THREAD_ID}"]')!==null`), '首屏与演示会话渲染');

      try {
        fixture.resetHits();
        await dev('Page.enable'); await dev('Runtime.enable'); await dev('Log.enable'); await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme}, {name: 'prefers-reduced-motion', value: 'no-preference'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `(() => {
          try {
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped', at: Date.now()}));
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PREFS_KEY)}, JSON.stringify({thinking_display:'auto',auto_translate_thinking:false}));
          } catch (_) {}
        })();`});
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}`});
        await waitBoot();
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');
        await ensureSidebar();
        await click(`[data-tid="${THREAD_ID}"]`);
        await until(() => visible('[data-msg-id="4"] .turn-report'), '小时级完成消息渲染');
        if (width <= 860) {
          await until(() => evaluate("document.querySelector('#sidebar').getBoundingClientRect().right <= 0.5"), '选择会话后侧栏收起');
        }
        await audit('会话首屏');

        // 首屏摘要覆盖秒、分钟、小时三档，并禁止总秒数回退。
        const pageText = await evaluate("document.querySelector('#chatStream').textContent.replace(/\\s+/g,' ').trim()");
        assert.match(pageText, /首字 13\.7 秒 · ≈101\.7 tok\/s · 工具 8 次 · 总耗时 4 分 56 秒/, label + '：分钟级摘要缺失');
        assert.match(pageText, /总耗时 1 小时 2 分 5 秒/, label + '：小时级摘要缺失');
        assert.match(await text('[data-msg-id="2"] .turn-report > summary'), /总耗时 18\.0 秒/, label + '：秒级摘要缺失');
        assert.match(await text('[data-msg-id="4"] .codex-worklog > summary'), /(?:已思考|用时|已处理) 1 小时 2 分/, label + '：小时级思考摘要缺失');
        assert.doesNotMatch(pageText, /296\.4 秒|3725\.0 秒/, label + '：不得出现总秒数回退');

        // 分钟级与小时级底部报告、执行时间线、阶段估算均真实点击展开。
        await openDetails('[data-msg-id="3"] .turn-report > summary');
        await openDetails('[data-msg-id="3"] .turn-report .is-exec-timeline > summary');
        await openDetails('[data-msg-id="3"] .turn-report .is-stages > summary');
        const minuteTimeline = await text('[data-msg-id="3"] .turn-report .is-exec-timeline');
        assert.match(minuteTimeline, /工具累计 4 分 40 秒/, label + '：分钟级执行时间线工具耗时缺失');
        assert.match(minuteTimeline, /总耗时 4 分 56 秒/, label + '：分钟级执行时间线总耗时缺失');
        await openDetails('[data-msg-id="3"] .turn-report .is-exec-timeline .timeline-subagent > summary');
        assert.match(await text('[data-msg-id="3"] .turn-report .is-exec-timeline .timeline-subagent'), /子代理[\s\S]*4 分 56 秒/, label + '：分钟级子代理时间线缺失');
        const minuteStages = await text('[data-msg-id="3"] .turn-report .is-stages');
        assert.match(minuteStages, /4m 40s/, label + '：分钟级阶段估算缺失');
        assert.match(minuteStages, /4m 56s/, label + '：分钟级子代理阶段估算缺失');

        await openDetails('[data-msg-id="4"] .turn-report > summary');
        await openDetails('[data-msg-id="4"] .turn-report .is-exec-timeline > summary');
        await openDetails('[data-msg-id="4"] .turn-report .is-stages > summary');
        const hourTimeline = await text('[data-msg-id="4"] .turn-report .is-exec-timeline');
        assert.match(hourTimeline, /思考 · 完成 · 1 小时 2 分/, label + '：小时级执行时间线思考耗时缺失');
        assert.match(hourTimeline, /总耗时 1 小时 2 分 5 秒/, label + '：小时级执行时间线总耗时缺失');
        const hourStages = await text('[data-msg-id="4"] .turn-report .is-stages');
        assert.match(hourStages, /1h 2m/, label + '：小时级阶段估算缺失');
        const expandedText = await evaluate("document.querySelector('#chatStream').textContent.replace(/\\s+/g,' ').trim()");
        assert.doesNotMatch(expandedText, /296\.4 秒|3725\.0 秒/, label + '：展开后不得出现总秒数回退');
        await audit('分钟与小时报告展开');

        // 已完成子代理默认折叠，真实展开后才核验卡片与详情抽屉的分钟级耗时。
        // 新契约下思考区收起时不渲染内部步骤，先展开思考区再核验子代理分组。
        if (!(await evaluate("document.querySelector('[data-msg-id=\"3\"] .codex-worklog')?.open === true"))) {
          await click('[data-msg-id="3"] .codex-worklog > summary');
          await until(() => evaluate("document.querySelector('[data-msg-id=\"3\"] .codex-worklog')?.open === true"), '分钟级思考区展开');
        }
        const subagentSelector = `[data-msg-id="3"] [data-subagent-open], [data-msg-id="3"] .subagent-card[data-subagent-id]`;
        assert.equal(await evaluate("document.querySelector('[data-msg-id=\"3\"] .codex-subagent-group')?.open === false"), true,
          label + '：分钟级已完成子代理必须默认折叠');
        assert.match(await text('[data-msg-id="3"] .codex-subagent-group > summary'), /4 分 56 秒/,
          label + '：子代理分组折叠摘要耗时缺失');
        await click('[data-msg-id="3"] .codex-subagent-group > summary');
        await until(() => evaluate("document.querySelector('[data-msg-id=\"3\"] .codex-subagent-group')?.open === true"),
          '分钟级子代理分组展开');
        assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(subagentSelector)}))`), true,
          label + '：子代理卡片缺失');
        assert.match(await text('[data-msg-id="3"] .subagent-card'), /4 分 56 秒/, label + '：子代理卡片耗时缺失');
        await click(subagentSelector);
        await until(() => visible('#subagentPane:not([hidden]) .subagent-meta'), '子代理详情抽屉打开');
        const subMeta = await text('#subagentBody .subagent-meta');
        assert.match(subMeta, /耗时\s*4 分 56 秒/, label + '：子代理详情元数据耗时缺失');
        assert.match(subMeta, /阶段检查点[\s\S]*耗时 2 分 5 秒/, label + '：子代理阶段检查点耗时缺失');
        assert.ok((fixture.hits.subagentDetail || 0) >= 1, label + '：未请求子代理详情桩接口');
        await audit('子代理抽屉打开');
        await click('#subagentClose');
        await until(() => evaluate("document.querySelector('#subagentPane').hidden && document.querySelector('#subagentShade').hidden"), '子代理详情抽屉关闭');
        await audit('子代理抽屉关闭');

        await pause(250);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        console.log(`通过  ${label}｜文档宽度 ${width}px｜输入字号 ${(await audit('最终收尾')).promptFontSize}px｜console/pageerror ${errors.length} 条`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          readyState: document.readyState,
          theme: document.documentElement.dataset.theme,
          chatText: (document.querySelector('#chatStream')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 800),
          layout: (${readLayout})(),
          subagentHidden: document.querySelector('#subagentPane')?.hidden,
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  console.log('全站耗时分钟/小时单位换算 5/5 组视口全部通过');
}

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少最终构建产物 static/' + name);
  }
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'static/app.css 花括号不配对');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'duration-units-browser-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'],
    {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port, fixture);
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser, 'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
