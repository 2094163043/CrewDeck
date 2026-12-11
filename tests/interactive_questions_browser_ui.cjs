'use strict';

// 交互式提问五视口真实浏览器验收：仅使用 Node 内置模块、本地接口桩与 Chromium CDP。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/tmp/chromium';
const LOAD_FROM_SOURCE = process.env.IQ_LOAD_FROM_SRC === '1';
const THREAD_ID = 'a1b2c3d4e5f6';
const WORKSPACE = path.join(ROOT, 'workspaces', 'default');
const INITIAL_QUESTION_ID = 'iq-live-three-questions';
const FOLLOWUP_QUESTION_ID = 'iq-followup-websocket-question';
const OTHER_TEXT = '需要保留回滚方案，并补充审计日志。';
const VIEWPORTS = [
  {label: '桌面宽屏浅色', width: 1440, height: 900, theme: 'light', touch: false},
  {label: '桌面宽屏深色', width: 1440, height: 900, theme: 'dark', touch: false},
  {label: 'iPad 横屏浅色', width: 1024, height: 768, theme: 'light', touch: true},
  {label: 'iPad 竖屏深色', width: 768, height: 1024, theme: 'dark', touch: true},
  {label: '手机窄屏浅色', width: 390, height: 844, theme: 'light', touch: true},
];

// 顺序必须与 scripts/build_app_js.mjs 的固定模块清单完全一致。
const APP_MODULES = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge',
  '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board',
  '87_plugins_center', '88_motion_craft', '89_extensions_hub', '89_interactive_questions',
  '90_events_init',
].map(name => `${name}.js`);

const INITIAL_PENDING = {
  id: INITIAL_QUESTION_ID,
  mode: 'live',
  title: '请确认本次发布的三个关键选择',
  questions: [
    {
      id: 'q-release',
      question: '选择发布策略',
      input_kind: 'choice',
      multi_select: false,
      required: true,
      options: [
        {value: 'raw-stable-recommended', label: '稳定方案 (Recommended)', description: '保留现有行为并补齐回归测试'},
        {value: 'raw-canary', label: '灰度方案', description: '先向少量会话开放'},
        {value: 'raw-preview', label: '预览方案', description: '仅在预览环境启用'},
      ],
    },
    {
      id: 'q-targets',
      question: '选择目标平台（可多选）',
      input_kind: 'choice',
      multi_select: true,
      required: true,
      options: [
        {value: 'raw-linux', label: 'Linux'},
        {value: 'raw-macos', label: 'macOS'},
        {value: 'raw-windows', label: 'Windows'},
      ],
    },
    {
      id: 'q-confirm',
      question: '是否确认执行发布？',
      input_kind: 'confirm',
      multi_select: false,
      required: true,
      options: [],
    },
  ],
};

const FOLLOWUP_PENDING = {
  id: FOLLOWUP_QUESTION_ID,
  mode: 'followup',
  title: '实时追问：是否继续处理后续事项？',
  questions: [{
    id: 'q-followup-confirm',
    question: '是否继续自动处理后续事项？',
    input_kind: 'confirm',
    multi_select: false,
    required: true,
    options: [],
  }],
};

const MESSAGES = [
  {
    id: 1,
    thread_id: THREAD_ID,
    role: 'user',
    engine: 'codex',
    model: 'gpt-5-codex',
    content: '请完成发布前的交互式确认。',
    status: 'done',
    created_at: 1796801990,
  },
  {
    id: 2,
    thread_id: THREAD_ID,
    role: 'assistant',
    engine: 'codex',
    model: 'gpt-5-codex',
    content: '发布检查已就绪，正在等待你的选择。',
    status: 'streaming',
    thinking: '',
    tool_events: [],
    created_at: 1796802000,
  },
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
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
};

const clone = value => JSON.parse(JSON.stringify(value));

function makeThread() {
  return {
    id: THREAD_ID,
    title: '交互式提问五视口验收',
    workspace_dir: WORKSPACE,
    pinned: 0,
    running: 1,
    compacting: false,
    queued_count: 0,
    unread_done: 0,
    last_status: 'running',
    last_started_at: 1796802000,
    last_done_at: null,
    created_at: 1796801900,
    updated_at: 1796803000,
    preferred_engine: 'codex',
    preferred_model: 'gpt-5-codex',
    preferred_effort: 'medium',
    preferred_exit: 'auto',
    permission_mode: 'auto',
    awaiting_input: true,
    pending_question: clone(INITIAL_PENDING),
    pending_question_count: 3,
    pending_question_mode: 'live',
  };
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

function sourceBundle() {
  if (!LOAD_FROM_SOURCE) return null;
  const parts = APP_MODULES.map(name => {
    const file = path.join(STATIC_DIR, 'src', name);
    assert.ok(fs.existsSync(file), '缺少源码模块：' + file);
    return fs.readFileSync(file, 'utf8');
  });
  const bundle = "(() => {\n  'use strict';\n" + parts.join('') + '\n})();\n';
  new vm.Script(bundle, {filename: 'static/app.js（源码内存拼接）'});
  return Buffer.from(bundle, 'utf8');
}

function websocketFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  assert.ok(body.length < 65536, '测试桩消息过长，不支持扩展帧长度');
  const header = Buffer.alloc(body.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (body.length < 126) header[1] = body.length;
  else {
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  }
  return Buffer.concat([header, body]);
}

function fixtureServer(bundle) {
  const sockets = new Set();
  const hits = {};
  const requests = [];
  let thread = makeThread();
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const bootstrap = {
    threads: [thread],
    workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [
      {id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'},
      {id: 'pi', name: 'Pi', logged_in: true, models: ['tailai_gateway/step-5'], default_model: 'tailai_gateway/step-5'},
    ],
    exits: [],
    context_windows: {},
    engine_accounts: {
      codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
      pi: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
    },
    gateway_bindings: {},
    thread_history_enabled: true,
    turn_controls: 1,
    slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {...prefs},
    custom_providers: [],
    native_orchestrator: {},
    model_pricing: {},
  };
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const detail = () => ({
    thread: clone(thread),
    messages: clone(MESSAGES),
    has_more_messages: false,
    queued_prompts: [],
    version: 'fixture-interactive-questions-v1',
  });

  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') {
      return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store'}).end('');
    }
    if (pathname === '/api/bootstrap') {
      hit('bootstrap');
      return json(res, {...bootstrap, threads: [clone(thread)]});
    }
    if (pathname === '/api/threads' && req.method === 'GET') {
      hit('threads');
      return json(res, {threads: [clone(thread)]});
    }
    if (pathname === `/api/threads/${THREAD_ID}` && req.method === 'GET') {
      hit('threadDetail');
      return json(res, detail());
    }
    const responseMatch = pathname.match(/^\/api\/threads\/([^/]+)\/question-response$/);
    if (responseMatch && req.method === 'POST') {
      hit('questionResponse');
      const requestThreadId = decodeURIComponent(responseMatch[1]);
      const body = await readBody(req);
      requests.push({path: pathname, method: req.method, body, thread_id: requestThreadId});
      if (requestThreadId !== THREAD_ID) return json(res, {error: '会话不匹配'}, 404);
      if (!body || body.question_id !== thread.pending_question?.id) {
        return json(res, {error: '提问已失效'}, 409);
      }
      const answered = clone(thread.pending_question);
      thread.awaiting_input = false;
      thread.pending_question = null;
      thread.pending_question_count = 0;
      thread.pending_question_mode = null;
      return json(res, {
        ok: true,
        mode: answered.mode,
        action: body.action,
        question_id: body.question_id,
        summary: body.action === 'skip' ? '已跳过提问' : '已提交 3 题回答',
        started: false,
      });
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        if (body && typeof body === 'object') Object.assign(prefs, body);
        return json(res, {ok: true, ui_prefs: prefs});
      }
      return json(res, {ui_prefs: prefs});
    }
    if (pathname.startsWith('/api/')) {
      hit('otherApi');
      return json(res, {});
    }
    if (pathname === '/static/app.js' || pathname === '/app.js') {
      let bytes;
      try { bytes = bundle || await fs.promises.readFile(path.join(STATIC_DIR, 'app.js')); }
      catch { return res.writeHead(404).end('缺少 static/app.js'); }
      return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES['.js'],
        'Cache-Control': 'no-store',
      }).end(bytes);
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(STATIC_DIR, relative);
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
    const match = new URL(req.url, 'http://127.0.0.1').pathname.match(/^\/ws\/threads\/([^/]+)$/);
    socket.threadId = match ? decodeURIComponent(match[1]) : '';
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    // 浏览器心跳与关闭帧无需解析，保留数据监听即可避免 socket 暂停读取。
    socket.on('data', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });

  return {
    server,
    hits,
    requests,
    reset() {
      thread = makeThread();
      requests.length = 0;
      for (const key of Object.keys(hits)) delete hits[key];
    },
    threadSocketCount(threadId) {
      return [...sockets].filter(socket => socket.threadId === threadId && !socket.destroyed).length;
    },
    pushThreadEvent(threadId, event) {
      if (threadId === THREAD_ID && event?.type === 'turn_question') {
        thread.awaiting_input = Boolean(event.awaiting_input && event.pending_question);
        thread.pending_question = thread.awaiting_input ? clone(event.pending_question) : null;
        thread.pending_question_count = thread.pending_question ? (thread.pending_question.questions || []).length : 0;
        thread.pending_question_mode = thread.pending_question ? (thread.pending_question.mode || 'live') : null;
      }
      const frame = websocketFrame(event);
      let sent = 0;
      for (const socket of sockets) {
        if (socket.threadId !== threadId || socket.destroyed || !socket.writable) continue;
        socket.write(frame);
        sent += 1;
      }
      return sent;
    },
    close() {
      return new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0;
  let partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      onEvent?.(message, message.sessionId);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('调试命令超时：' + method));
    }, 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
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

function stableClickPoint(selector, index = 0) {
  const node = document.querySelectorAll(selector)[index];
  if (!node || node.disabled || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function normalizedText(node) {
  return (node?.textContent || '').replace(/\s+/g, ' ').trim();
}

function sidebarSnapshot(threadId) {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const row = document.querySelector(`#threadList [data-tid="${threadId}"]`);
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const icon = row?.querySelector('.thread-state-ic.is-awaiting-input');
  const pill = row?.querySelector('.iq-status-pill-sm');
  const iconStyle = icon ? getComputedStyle(icon) : null;
  const pillStyle = pill ? getComputedStyle(pill) : null;
  const box = row?.getBoundingClientRect();
  return {
    rowExists: Boolean(row),
    rowVisible: isVisible(row),
    rowRect: box ? {left: box.left, right: box.right, top: box.top, bottom: box.bottom} : null,
    drawerOpen: document.querySelector('#sidebar')?.classList.contains('is-mobile-open') || false,
    backdropHidden: document.querySelector('#sidebarBackdrop')?.hidden ?? true,
    iconVisible: isVisible(icon),
    iconText: normalizedText(icon),
    iconColor: iconStyle?.color || '',
    iconAnimation: iconStyle?.animationName || '',
    iconWidth: icon?.getBoundingClientRect().width || 0,
    iconHeight: icon?.getBoundingClientRect().height || 0,
    pillVisible: isVisible(pill),
    pillText: normalizedText(pill),
    pillColor: pillStyle?.color || '',
  };
}

function dockSnapshot() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const dock = document.querySelector('#questionDock');
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const editor = dock?.querySelector('.iq-editor');
  const options = [...(dock?.querySelectorAll('.iq-option') || [])];
  const steps = [...(dock?.querySelectorAll('.iq-step') || [])];
  const editorBox = editor?.getBoundingClientRect();
  const lastOptionBox = options.at(-1)?.getBoundingClientRect();
  return {
    exists: Boolean(dock),
    hidden: dock?.hidden ?? true,
    visible: isVisible(dock),
    statusText: normalizedText(dock?.querySelector('.iq-status-pill')),
    hint: normalizedText(dock?.querySelector('.iq-dock-hint')),
    title: normalizedText(dock?.querySelector('.iq-dock-title')),
    stepNumbers: steps.map(step => normalizedText(step.querySelector('.iq-step-number'))),
    answeredSteps: steps.map(step => step.classList.contains('is-answered')),
    currentStep: steps.findIndex(step => step.classList.contains('is-current')),
    questionTitle: normalizedText(dock?.querySelector('.iq-question-title')),
    optionMode: options[0]?.dataset.mode || '',
    options: options.map(option => ({
      text: normalizedText(option.querySelector('.iq-option-text')),
      fullText: normalizedText(option),
      selected: option.classList.contains('is-selected'),
      checked: option.getAttribute('aria-checked'),
      recommended: normalizedText(option.querySelector('.iq-recommend')),
    })),
    editorValue: editor?.value || '',
    editorFontSize: editor ? Number.parseFloat(getComputedStyle(editor).fontSize) : 0,
    editorTag: editor?.tagName || '',
    editorBelowOptions: !lastOptionBox || !editorBox ? true : editorBox.top >= lastOptionBox.bottom - 1,
    progress: normalizedText(dock?.querySelector('.iq-progress')),
  };
}

function layoutSnapshot() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const dock = document.querySelector('#questionDock');
  const body = dock?.querySelector('.iq-body');
  const footer = dock?.querySelector('.iq-footer');
  const island = document.querySelector('.composer-island');
  const rect = node => {
    const box = node.getBoundingClientRect();
    return {
      left: box.left, right: box.right, top: box.top, bottom: box.bottom,
      width: box.width, height: box.height,
      scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
      scrollHeight: node.scrollHeight, clientHeight: node.clientHeight,
    };
  };
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden'
      && box.right > 0 && box.left < innerWidth && box.bottom > 0 && box.top < innerHeight);
  };
  const controls = [...document.querySelectorAll('#questionDock .iq-option, #questionDock .iq-btn')]
    .filter(isVisible)
    .map(node => ({kind: node.classList.contains('iq-option') ? 'option' : 'button', text: normalizedText(node), ...rect(node)}));
  const steps = [...document.querySelectorAll('#questionDock .iq-step')].filter(isVisible).map(rect);
  return {
    innerWidth,
    innerHeight,
    rootClientWidth: document.documentElement.clientWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    dock: dock ? rect(dock) : null,
    body: body ? rect(body) : null,
    footer: footer ? rect(footer) : null,
    island: island ? rect(island) : null,
    dockImmediatelyBeforeIsland: Boolean(dock && island && dock.nextElementSibling === island),
    controls,
    steps,
  };
}

function assertWarmColor(color, label) {
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(color);
  assert.ok(match, `${label}：无法解析暖琥珀色 ${color}`);
  const [, red, green, blue] = match.map(Number);
  assert.ok(red > 150 && red > green && green > blue,
    `${label}：待回答颜色不是暖琥珀色 ${color}`);
}

function assertSidebarWaiting(snapshot, label) {
  assert.ok(snapshot.rowExists, label + '：侧栏会话行缺失');
  assert.ok(snapshot.rowVisible, label + '：侧栏会话行不可见');
  assert.ok(snapshot.iconVisible, label + '：待回答问号图标缺失');
  assert.equal(snapshot.iconText, '?', label + '：待回答图标不是问号');
  assert.equal(snapshot.iconAnimation, 'none', label + '：待回答图标不应闪烁');
  assert.ok(snapshot.iconWidth >= 14 && snapshot.iconHeight >= 14, label + '：待回答图标尺寸异常');
  assertWarmColor(snapshot.iconColor, label + ' / 问号图标');
  assert.ok(snapshot.pillVisible, label + '：待回答徽标缺失');
  assert.equal(snapshot.pillText, '待回答 · 3 题', label + '：待回答题数徽标错误');
  assert.equal(snapshot.pillColor, snapshot.iconColor, label + '：徽标与问号图标暖色不一致');
}

function assertSidebarCleared(snapshot, label) {
  assert.ok(snapshot.rowExists, label + '：提交后侧栏会话行缺失');
  assert.equal(snapshot.iconVisible, false, label + '：提交后仍显示待回答问号');
  assert.equal(snapshot.pillVisible, false, label + '：提交后仍显示待回答徽标');
}

function assertLayout(snapshot, viewport, phase) {
  const label = `${viewport.label} / ${phase}`;
  const {width, height} = viewport;
  assert.equal(snapshot.innerWidth, width, label + '：视口宽度漂移');
  assert.equal(snapshot.innerHeight, height, label + '：视口高度漂移');
  assert.ok(snapshot.rootScrollWidth <= snapshot.rootClientWidth,
    `${label}：整页横向溢出 ${snapshot.rootScrollWidth}/${snapshot.rootClientWidth}`);
  assert.ok(snapshot.bodyScrollWidth <= width, `${label}：页面主体横向溢出 ${snapshot.bodyScrollWidth}/${width}`);
  for (const name of ['dock', 'body', 'footer', 'island']) {
    assert.ok(snapshot[name], `${label}：${name} 缺失`);
    assert.ok(snapshot[name].scrollWidth <= snapshot[name].clientWidth + 1,
      `${label}：${name} 横向溢出 ${snapshot[name].scrollWidth}/${snapshot[name].clientWidth}`);
  }
  for (const name of ['dock', 'body', 'footer']) {
    const box = snapshot[name];
    assert.ok(box.left >= -1 && box.right <= width + 1,
      `${label}：${name} 横向越界（${box.left}/${box.right}）`);
    assert.ok(box.top >= -1 && box.bottom <= height + 1,
      `${label}：${name} 纵向越界或裁切（${box.top}/${box.bottom}，视口高 ${height}）`);
  }
  for (const name of ['body', 'footer']) {
    const box = snapshot[name];
    assert.ok(box.left >= snapshot.dock.left - 1 && box.right <= snapshot.dock.right + 1,
      `${label}：${name} 冲破选择栏左右边界`);
    assert.ok(box.top >= snapshot.dock.top - 1 && box.bottom <= snapshot.dock.bottom + 1,
      `${label}：${name} 冲破选择栏上下边界`);
  }
  assert.ok(snapshot.island.left >= -1 && snapshot.island.right <= width + 1,
    label + '：底部输入岛横向越界');
  assert.ok(snapshot.island.top >= -1 && snapshot.island.bottom <= height + 1,
    label + '：底部输入岛纵向越界或裁切');
  assert.ok(snapshot.dockImmediatelyBeforeIsland, label + '：选择栏未紧邻输入框上方');
  assert.ok(snapshot.dock.bottom <= snapshot.island.top + 1, label + '：选择栏与输入框顺序错误');
  assert.ok(snapshot.controls.length >= (snapshot.steps.length > 1 ? 6 : 4), label + '：可见选项与操作按钮数量异常');
  for (const control of snapshot.controls) {
    assert.ok(control.height >= 40,
      `${label}：${control.kind}「${control.text}」高度 ${control.height}px < 40px`);
  }
  for (let first = 0; first < snapshot.controls.length; first += 1) {
    for (let second = first + 1; second < snapshot.controls.length; second += 1) {
      const a = snapshot.controls[first];
      const b = snapshot.controls[second];
      const overlapWidth = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapHeight = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(overlapWidth <= 1 || overlapHeight <= 1,
        `${label}：按钮「${a.text}」与「${b.text}」重叠 ${overlapWidth}×${overlapHeight}px`);
    }
  }
  for (const step of snapshot.steps) {
    assert.ok(step.height >= 40, `${label}：步骤按钮高度 ${step.height}px < 40px`);
  }
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  try {
    for (const [viewportIndex, viewport] of VIEWPORTS.entries()) {
      fixture.reset();
      const {label, width, height, theme, touch} = viewport;
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      eventHandler = (message, eventSessionId) => {
        if (eventSessionId && eventSessionId !== sessionId) return;
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text || '未知页面异常');
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        }
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (exceptionDetails) {
          throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        }
        return result.value;
      };
      const dispatchClick = async point => {
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await pause(40);
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const click = async (selector, index = 0) => {
        let prev = null;
        const current = await until(async () => {
          const point = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)}, ${index})`);
          if (!point) {
            prev = null;
            return null;
          }
          const settled = prev && Math.abs(point.x - prev.x) < 1 && Math.abs(point.y - prev.y) < 1;
          prev = point;
          return settled ? point : null;
        }, `稳定可点击 ${selector}[${index}]`);
        await dispatchClick(current);
      };
      const dockState = () => evaluate(`(${dockSnapshot})()`);
      const layoutState = () => evaluate(`(${layoutSnapshot})()`);
      const sidebarState = () => evaluate(`(${sidebarSnapshot})(${JSON.stringify(THREAD_ID)})`);
      const ensureSidebarOpen = async () => {
        if (width <= 860) {
          if (!await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")) {
            await click('#toggleSidebarBtn');
          }
          await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"
            + " && !document.querySelector('#sidebarBackdrop').hidden"), '侧栏抽屉打开');
        } else if (await evaluate("document.querySelector('#appShell').classList.contains('sidebar-collapsed')")) {
          await click('#toggleSidebarBtn');
          await until(() => evaluate("!document.querySelector('#appShell').classList.contains('sidebar-collapsed')"),
            '桌面侧栏展开');
        }
        await until(async () => (await sidebarState()).rowVisible, '侧栏会话行可见');
      };
      const closeMobileSidebar = async () => {
        if (width > 860) return;
        const open = await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')");
        if (open) {
          await dispatchClick({x: width - 12, y: Math.round(height / 2)});
        }
        await until(() => evaluate("!document.querySelector('#sidebar').classList.contains('is-mobile-open')"
          + " && document.querySelector('#sidebarBackdrop').hidden"), '侧栏抽屉关闭');
      };
      const assertDockBasics = (state, expectedHint) => {
        assert.ok(state.exists, label + '：#questionDock 不存在');
        assert.equal(state.hidden, false, label + '：#questionDock 处于隐藏状态');
        assert.ok(state.visible, label + '：#questionDock 不可见');
        assert.equal(state.statusText, '待回答', label + '：顶栏待回答状态徽标错误');
        assert.equal(state.hint, expectedHint, label + '：顶栏模式文案错误');
      };

      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: touch ? 2 : 1,
          mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'reduce'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          source: `try { localStorage.setItem('tailai_theme', ${JSON.stringify(theme)}); } catch (_) {}`,
        });
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}`});
        await until(() => evaluate(`document.readyState === 'complete'`
          + ` && document.querySelector('#threadList [data-tid="${THREAD_ID}"]') !== null`
          + ` && window.TailAIInteractiveQuestions?.__interactiveQuestionsReady === true`), '应用与待回答会话首屏渲染');
        await evaluate('document.fonts.ready.then(() => true)');
        await pause(150);
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');

        await ensureSidebarOpen();
        assertSidebarWaiting(await sidebarState(), label + ' / 首屏侧栏');
        await click(`#threadList [data-tid="${THREAD_ID}"]`);
        await until(async () => (await dockState()).visible, '打开会话后选择栏立即出现');
        await closeMobileSidebar();
        await until(() => fixture.threadSocketCount(THREAD_ID) > 0, '会话专属 WebSocket 已连接');

        const initial = await dockState();
        assertDockBasics(initial, '原轮等待中 · 提交后直接继续');
        assert.equal(initial.title, INITIAL_PENDING.title, label + '：选择栏标题错误');
        assert.deepEqual(initial.stepNumbers, ['1', '2', '3'], label + '：三题步骤条错误');
        assert.equal(initial.currentStep, 0, label + '：初始步骤不是第 1 题');
        assert.equal(initial.questionTitle, '选择发布策略', label + '：第 1 题标题错误');
        assert.equal(initial.optionMode, 'single', label + '：第 1 题不是单选');
        assert.equal(initial.options.length, 3, label + '：第 1 题选项数量错误');
        assert.equal(initial.options[0].text, '稳定方案', label + '：推荐选项原始标记未清理');
        assert.equal(initial.options[0].recommended, '推荐', label + '：推荐徽标缺失');
        assert.doesNotMatch(initial.options[0].fullText, /\(Recommended\)/i, label + '：仍展示原始推荐标记');
        assert.ok(initial.editorBelowOptions, label + '：自定义回复未位于选项下方');
        assertLayout(await layoutState(), viewport, '第 1 题初始布局');

        await click('#questionDock .iq-option', 0);
        await until(async () => (await dockState()).options[0]?.selected === true, '第 1 个单选高亮');
        assert.equal((await dockState()).options[0].checked, 'true', label + '：单选选中语义错误');
        await click('#questionDock .iq-editor');
        await dev('Input.insertText', {text: OTHER_TEXT});
        await until(async () => (await dockState()).editorValue === OTHER_TEXT, '自定义回复输入完成');
        const firstAnswered = await dockState();
        assert.equal(firstAnswered.answeredSteps[0], true, label + '：第 1 题未标为已答');
        assert.equal(firstAnswered.progress, '已答 1 / 3 题', label + '：第 1 题进度错误');
        assertLayout(await layoutState(), viewport, '第 1 题已答布局');

        await click('#questionDock .iq-step[data-step="1"]');
        await until(async () => (await dockState()).questionTitle === '选择目标平台（可多选）', '切换到第 2 题');
        const secondBefore = await dockState();
        assert.equal(secondBefore.optionMode, 'multiple', label + '：第 2 题不是多选');
        assert.equal(secondBefore.options.length, 3, label + '：第 2 题选项数量错误');
        await click('#questionDock .iq-option', 0);
        await click('#questionDock .iq-option', 1);
        await until(async () => {
          const state = await dockState();
          return state.options[0]?.selected === true && state.options[1]?.selected === true;
        }, '第 2 题两个选项同时保持选中');
        const secondAnswered = await dockState();
        assert.equal(secondAnswered.options[0].checked, 'true', label + '：多选第 1 项选中语义错误');
        assert.equal(secondAnswered.options[1].checked, 'true', label + '：多选第 2 项选中语义错误');
        assert.equal(secondAnswered.answeredSteps[1], true, label + '：第 2 题未标为已答');
        assertLayout(await layoutState(), viewport, '第 2 题已答布局');

        await click('#questionDock .iq-step[data-step="2"]');
        await until(async () => (await dockState()).questionTitle === '是否确认执行发布？', '切换到第 3 题');
        const thirdBefore = await dockState();
        assert.deepEqual(thirdBefore.options.map(option => option.text), ['确认', '取消'],
          label + '：confirm 空选项未合成确认/取消双选');
        assert.equal(thirdBefore.optionMode, 'single', label + '：confirm 合成选项应为单选');
        await click('#questionDock .iq-option', 0);
        await until(async () => (await dockState()).options[0]?.selected === true, '确认选项高亮');
        const thirdAnswered = await dockState();
        assert.equal(thirdAnswered.answeredSteps[2], true, label + '：第 3 题未标为已答');
        assert.equal(thirdAnswered.progress, '已答 3 / 3 题', label + '：三题进度错误');
        assertLayout(await layoutState(), viewport, '第 3 题已答布局');

        await click('#questionDock [data-action="submit"]');
        await until(() => fixture.requests.length === 1, '提交请求到达桩服务');
        const submitRequest = fixture.requests[0];
        assert.equal(submitRequest.path, `/api/threads/${THREAD_ID}/question-response`, label + '：提交路径错误');
        assert.equal(submitRequest.method, 'POST', label + '：提交方法错误');
        assert.equal(submitRequest.thread_id, THREAD_ID, label + '：提交会话错误');
        assert.deepEqual(submitRequest.body, {
          question_id: INITIAL_QUESTION_ID,
          action: 'submit',
          answers: {
            'q-release': {selected: ['raw-stable-recommended'], other_text: OTHER_TEXT},
            'q-targets': {selected: ['raw-linux', 'raw-macos'], other_text: ''},
            'q-confirm': {selected: ['true'], other_text: ''},
          },
          note: '',
        }, label + '：提交载荷与原始选项值不一致');
        await until(async () => (await dockState()).hidden, '提交成功后选择栏自动隐藏');
        await ensureSidebarOpen();
        assertSidebarCleared(await sidebarState(), label + ' / 提交后侧栏');
        await closeMobileSidebar();

        if (viewportIndex === 0) {
          const sent = fixture.pushThreadEvent(THREAD_ID, {
            type: 'turn_question',
            thread_id: THREAD_ID,
            awaiting_input: true,
            pending_question: clone(FOLLOWUP_PENDING),
          });
          assert.ok(sent >= 1, label + '：WebSocket 追问事件未发送到浏览器');
          await until(async () => {
            const state = await dockState();
            return state.visible && state.hint === '等待回复 · 提交后自动续聊';
          }, 'WebSocket 实时唤起 followup 选择栏');
          const followup = await dockState();
          assertDockBasics(followup, '等待回复 · 提交后自动续聊');
          assert.equal(followup.title, FOLLOWUP_PENDING.title, label + '：WebSocket 追问标题错误');
          assert.deepEqual(followup.options.map(option => option.text), ['确认', '取消'],
            label + '：WebSocket 追问 confirm 选项合成错误');
          assertLayout(await layoutState(), viewport, 'WebSocket 追问布局');
          await click('#questionDock [data-action="skip"]');
          await until(() => fixture.requests.length === 2, '跳过请求到达桩服务');
          assert.equal(fixture.requests[1].path, `/api/threads/${THREAD_ID}/question-response`,
            label + '：跳过请求路径错误');
          assert.equal(fixture.requests[1].method, 'POST', label + '：跳过请求方法错误');
          assert.deepEqual(fixture.requests[1].body, {
            question_id: FOLLOWUP_QUESTION_ID,
            action: 'skip',
            answers: {},
            note: '',
          }, label + '：跳过载荷错误');
          await until(async () => (await dockState()).hidden, '跳过后选择栏收起');
          assertSidebarCleared(await sidebarState(), label + ' / 跳过后侧栏');
        }

        await pause(120);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        const extra = viewportIndex === 0 ? '｜WS followup 与 skip 通过' : '';
        console.log(`通过  ${label}｜三题交互/原始值提交/布局红线/控制台 0 错误${extra}`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          theme: document.documentElement.dataset.theme,
          readyState: document.readyState,
          bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1000),
          dock: document.querySelector('#questionDock')?.outerHTML.slice(0, 1200) || null,
          sidebar: document.querySelector('#threadList [data-tid="${THREAD_ID}"]')?.outerHTML.slice(0, 800) || null,
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}`
          + `\n提问请求：${JSON.stringify(fixture.requests)}`
          + `\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  console.log('交互式提问五视口真实 Chromium 端到端验收全部通过');
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  const waiting = browser.exitCode === null && !browser.signalCode ? once(browser, 'close') : null;
  try { process.kill(-browser.pid, 'SIGKILL'); }
  catch {
    try { browser.kill('SIGKILL'); } catch (_) {}
  }
  if (waiting) await Promise.race([waiting, pause(3000)]);
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.css']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少静态资源 static/' + name);
  }
  if (!LOAD_FROM_SOURCE) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, 'app.js')), '缺少最终构建产物 static/app.js');
  }
  assert.equal(INITIAL_PENDING.questions[2].options.length, 0, 'confirm 题桩数据必须使用空选项');
  const bundle = sourceBundle();
  const fixture = fixtureServer(bundle);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-questions-browser-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(CHROMIUM, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      '--remote-debugging-pipe',
      '--user-data-dir=' + profile,
      'about:blank',
    ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true});
    await once(browser, 'spawn');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    await verify(browser, origin, fixture);
  } finally {
    await stopBrowser(browser);
    await fixture.close();
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
