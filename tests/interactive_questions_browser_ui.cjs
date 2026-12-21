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
const SHOT_DIR = (process.env.IQ_SHOT_DIR || '').trim();
const THREAD_ID = 'a1b2c3d4e5f6';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const INITIAL_QUESTION_ID = 'iq-live-three-questions';
const FOLLOWUP_QUESTION_ID = 'iq-followup-websocket-question';
const MULTI_FIRST_QUESTION_ID = 'iq-multi-stream-first';
const MULTI_SECOND_QUESTION_ID = 'iq-multi-stream-second';
const MULTI_FIRST_TOOL_ID = 'tool-multi-stream-first';
const MULTI_SECOND_TOOL_ID = 'tool-multi-stream-second';
const MULTI_BRIDGE_TOOL_ID = 'tool-multi-stream-bridge';
const MULTI_COMMENTARY_ID = 'commentary-multi-stream-second';
const MULTI_FIRST_PENDING = {
  id: MULTI_FIRST_QUESTION_ID,
  message_id: 2,
  tool_id: MULTI_FIRST_TOOL_ID,
  mode: 'live',
  title: '同一流式消息 · 第一轮提问',
  questions: [{
    id: 'q-multi-stream-first-confirm',
    question: '第一轮：是否继续执行发布检查？',
    input_kind: 'confirm',
    multi_select: false,
    required: true,
    options: [],
  }],
};
const MULTI_SECOND_PENDING = {
  id: MULTI_SECOND_QUESTION_ID,
  message_id: 2,
  anchor_trace_id: MULTI_COMMENTARY_ID,
  mode: 'live',
  title: '同一流式消息 · 第二轮新提问',
  questions: [{
    id: 'q-multi-stream-second-choice',
    question: '第二轮：请确认收到的新方案',
    input_kind: 'choice',
    multi_select: false,
    required: true,
    options: [
      {value: 'approve-new-plan', label: '确认新方案'},
      {value: 'revise-new-plan', label: '需要修改'},
    ],
  }],
};
const OTHER_TEXT = '需要保留回滚方案，并补充审计日志。';
const VIEWPORTS = [
  {label: '桌面宽屏浅色', slug: 'desktop', width: 1440, height: 900, theme: 'light', touch: false},
  {label: '桌面宽屏深色', slug: 'desktop', width: 1440, height: 900, theme: 'dark', touch: false},
  {label: 'iPad 横屏浅色', slug: 'ipad-landscape', width: 1024, height: 768, theme: 'light', touch: true},
  {label: 'iPad 竖屏深色', slug: 'ipad-portrait', width: 768, height: 1024, theme: 'dark', touch: true},
  {label: '手机窄屏浅色', slug: 'mobile', width: 390, height: 844, theme: 'light', touch: true},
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

function multiRoundQuestionTool(toolId, questionId, pending, status) {
  const detail = JSON.stringify({title: pending.title, questions: pending.questions});
  return {
    id: toolId,
    question_id: questionId,
    tool: 'ask_question',
    name: 'ask_question',
    kind: 'question',
    status,
    input: detail,
    detail,
  };
}

function multiRoundMessages(firstAnswered = false) {
  const firstTool = multiRoundQuestionTool(MULTI_FIRST_TOOL_ID, MULTI_FIRST_QUESTION_ID, MULTI_FIRST_PENDING, firstAnswered ? 'done' : 'running');
  if (firstAnswered) {
    firstTool.question_resolution = {
      question_id: MULTI_FIRST_QUESTION_ID,
      action: 'answer',
      title: MULTI_FIRST_PENDING.title,
      questions: clone(MULTI_FIRST_PENDING.questions),
      answers: {'q-multi-stream-first-confirm': {selected: ['true'], other_text: ''}},
      answered_at: 1796802100,
    };
  }
  const secondTool = multiRoundQuestionTool(MULTI_SECOND_TOOL_ID, MULTI_SECOND_QUESTION_ID, MULTI_SECOND_PENDING, 'running');
  const bridgeTool = {
    id: MULTI_BRIDGE_TOOL_ID,
    name: 'run_command',
    title: '检查发布清单',
    status: 'done',
    detail: 'git status --short',
    output: 'working tree clean',
  };
  return [
    clone(MESSAGES[0]),
    {
      ...clone(MESSAGES[1]),
      content: '首轮提问已答复，正在检查工具结果并继续追问。',
      tool_events: firstAnswered ? [firstTool, bridgeTool, secondTool] : [firstTool],
      stage_metrics: {
        trace_stream: firstAnswered ? [
          {kind: 'tool', tool_id: MULTI_FIRST_TOOL_ID, ts_ms: 10},
          {kind: 'tool', tool_id: MULTI_BRIDGE_TOOL_ID, ts_ms: 20},
          {kind: 'commentary', id: MULTI_COMMENTARY_ID, text: '首轮选择已收到，工具检查完成。请再确认第二轮新方案。', ts_ms: 30},
          {kind: 'tool', tool_id: MULTI_SECOND_TOOL_ID, ts_ms: 40},
        ] : [{kind: 'tool', tool_id: MULTI_FIRST_TOOL_ID, ts_ms: 10}],
      },
    },
  ];
}

function multiRoundThread(pending) {
  return {
    ...makeThread(),
    awaiting_input: true,
    pending_question: clone(pending),
    pending_question_count: pending.questions.length,
    pending_question_mode: pending.mode,
  };
}

const LONG_CONCLUSION = [
  '审查结论：发布前检查全部通过。',
  ...Array.from({length: 36}, (_, index) =>
    `- 检查项 ${index + 1}：发布校验、回滚预案与灰度观察窗口均已确认通过。`),
].join('\n');

const MESSAGES = [
  {
    id: 1,
    thread_id: THREAD_ID,
    role: 'user',
    engine: 'codex',
    model: 'gpt-5-codex',
    content: LONG_CONCLUSION,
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
  let messages = clone(MESSAGES);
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
    messages: clone(messages),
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
    if (pathname === '/api/auth/status') {
      return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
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
      messages = clone(MESSAGES);
      requests.length = 0;
      for (const key of Object.keys(hits)) delete hits[key];
    },
    loadMultiRound() {
      thread = multiRoundThread(MULTI_FIRST_PENDING);
      messages = multiRoundMessages(false);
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

function inlineSnapshot() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const pending = document.querySelector('.inline-question-card.is-pending');
  const worklogs = [...document.querySelectorAll('[data-msg-id="2"] details.codex-worklog')];
  const worklog = pending?.closest('details.codex-worklog') || worklogs[0] || null;
  const editor = pending?.querySelector('.iq-editor');
  const options = [...(pending?.querySelectorAll('.iq-option') || [])];
  const steps = [...(pending?.querySelectorAll('.iq-step') || [])];
  const editorBox = editor?.getBoundingClientRect();
  const lastOptionBox = options.at(-1)?.getBoundingClientRect();
  const dock = document.querySelector('#questionDock');
  const chat = document.querySelector('#chatScroll');
  const cardBox = pending?.getBoundingClientRect();
  const chatBox = chat?.getBoundingClientRect();
  const cardInViewport = Boolean(cardBox && chatBox && cardBox.width && cardBox.height
    && cardBox.bottom > Math.max(0, chatBox.top) + 4 && cardBox.top < Math.min(innerHeight, chatBox.bottom) - 4);
  const inlineCards = [...document.querySelectorAll('.inline-question-card')];
  const worklogBox = worklog?.getBoundingClientRect();
  const collapseBtn = pending?.querySelector('.iq-inline-collapse-btn');
  const head = pending?.querySelector('.iq-inline-head');
  const footerNav = pending?.querySelector('.iq-footer-nav');
  const body = pending?.querySelector('.iq-body');
  const bodyStyle = body ? getComputedStyle(body) : null;
  const footer = pending?.querySelector('.iq-footer');
  const rectOf = node => {
    const box = node?.getBoundingClientRect();
    return box ? {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height} : null;
  };
  return {
    pending: Boolean(pending),
    pendingCount: document.querySelectorAll('.inline-question-card.is-pending').length,
    pendingId: pending?.dataset.inlineQuestionId || '',
    pendingVisible: isVisible(pending),
    pendingInWorklog: Boolean(pending && worklog && worklog.contains(pending)),
    cardInViewport,
    cardRect: cardBox ? {left: cardBox.left, right: cardBox.right, top: cardBox.top, bottom: cardBox.bottom, width: cardBox.width, height: cardBox.height, scrollWidth: pending?.scrollWidth || 0, clientWidth: pending?.clientWidth || 0} : null,
    worklogCount: worklogs.length,
    worklogOpen: Boolean(worklog?.open),
    worklogAwaiting: Boolean(worklog?.classList.contains('is-awaiting-question')),
    worklogRect: worklogBox ? {top: worklogBox.top, bottom: worklogBox.bottom} : null,
    statusText: normalizedText(pending?.querySelector('.iq-status-pill')),
    hint: normalizedText(pending?.querySelector('.iq-inline-hint')),
    title: normalizedText(pending?.querySelector('.iq-card-title')),
    stepNumbers: steps.map(step => normalizedText(step.querySelector('.iq-step-number'))),
    answeredSteps: steps.map(step => step.classList.contains('is-answered')),
    currentStep: steps.findIndex(step => step.classList.contains('is-current')),
    questionTitle: normalizedText(pending?.querySelector('.iq-question-title')),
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
    focusInEditor: Boolean(editor && document.activeElement === editor),
    focusInsideCard: Boolean(pending && document.activeElement && pending.contains(document.activeElement)),
    progress: normalizedText(pending?.querySelector('.iq-progress')),
    dockExists: Boolean(dock),
    dockHidden: dock?.hidden ?? true,
    dockVisible: isVisible(dock),
    dockLocator: Boolean(dock?.classList.contains('iq-locator')),
    dockHeight: dock?.getBoundingClientRect().height || 0,
    dockScrollWidth: dock?.scrollWidth || 0,
    dockClientWidth: dock?.clientWidth || 0,
    locatorLabel: normalizedText(dock?.querySelector('.iq-locator-label')),
    locatorTitle: normalizedText(dock?.querySelector('.iq-locator-title')),
    locatorButton: normalizedText(dock?.querySelector('.iq-locator-btn')),
    inlineCardCount: inlineCards.length,
    outsideInlineCards: inlineCards.filter(node => !node.closest('details.codex-worklog')).length,
    answeredCount: document.querySelectorAll('.inline-question-card.is-answered').length,
    collapsed: Boolean(pending?.classList.contains('is-collapsed')),
    collapseBtnText: normalizedText(collapseBtn),
    collapseBtnAriaExpanded: collapseBtn?.getAttribute('aria-expanded') || '',
    collapseBtnInHead: Boolean(collapseBtn && head && head.contains(collapseBtn)),
    collapseBtnRect: rectOf(collapseBtn),
    headRect: rectOf(head),
    footerRect: rectOf(footer),
    summaryText: normalizedText(pending?.querySelector('.iq-inline-summary')),
    footerNavHidden: Boolean(footerNav?.hidden),
    footerNavDisplay: footerNav ? getComputedStyle(footerNav).display : '',
    bodyOverflowY: bodyStyle?.overflowY || '',
    bodyMaxHeight: bodyStyle?.maxHeight || '',
    bodyOverscroll: bodyStyle?.overscrollBehavior || '',
  };
}

function chatScrollSnapshot() {
  const chat = document.querySelector('#chatScroll');
  const card = document.querySelector('.inline-question-card.is-pending');
  const box = card?.getBoundingClientRect();
  return {
    scrollTop: chat?.scrollTop || 0,
    scrollHeight: chat?.scrollHeight || 0,
    clientHeight: chat?.clientHeight || 0,
    cardRect: box ? {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height} : null,
  };
}

function answeredSnapshot() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const cards = [...document.querySelectorAll('.inline-question-card.is-answered')];
  return {
    count: cards.length,
    ids: cards.map(card => card.dataset.inlineQuestionId || ''),
    statuses: cards.map(card => normalizedText(card.querySelector('.iq-card-status'))),
    titles: cards.map(card => normalizedText(card.querySelector('.iq-card-title'))),
    texts: cards.map(card => normalizedText(card)),
    inWorklog: cards.every(card => Boolean(card.closest('details.codex-worklog'))),
    visibleCount: cards.filter(isVisible).length,
  };
}

function multiRoundPlacementSnapshot(firstQuestionId, secondQuestionId) {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const worklog = document.querySelector('[data-msg-id="2"] details.codex-worklog');
  const body = worklog?.querySelector('.worklog-body');
  const cards = [...(body?.querySelectorAll('.inline-question-card') || [])];
  const first = body?.querySelector(`[data-inline-question-kind="answered"][data-inline-question-id="${firstQuestionId}"]`);
  const pending = body?.querySelector(`[data-inline-question-kind="pending"][data-inline-question-id="${secondQuestionId}"]`);
  const commentary = [...(body?.querySelectorAll('.worklog-step.is-commentary') || [])]
    .find(node => normalizedText(node).includes('首轮选择已收到'));
  const rect = node => {
    const box = node?.getBoundingClientRect();
    return box ? {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height} : null;
  };
  const firstRect = rect(first);
  const pendingRect = rect(pending);
  const commentaryRect = rect(commentary);
  const bodyRect = rect(body);
  const submit = pending?.querySelector('[data-action="submit"]');
  let submitHit = false;
  let submitPoint = null;
  if (submit && !submit.disabled && submit.getClientRects().length) {
    submit.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
    const box = submit.getBoundingClientRect();
    const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    submitHit = Boolean(hit && submit.contains(hit));
    submitPoint = {x, y};
  }
  return {
    worklogOpen: Boolean(worklog?.open),
    totalCards: cards.length,
    ids: cards.map(card => card.dataset.inlineQuestionId || ''),
    kinds: cards.map(card => card.dataset.inlineQuestionKind || ''),
    answeredCount: body?.querySelectorAll('[data-inline-question-kind="answered"]').length || 0,
    pendingCount: body?.querySelectorAll('[data-inline-question-kind="pending"]').length || 0,
    firstRect,
    pendingRect,
    commentaryRect,
    firstBodyOffset: firstRect && bodyRect ? firstRect.top - bodyRect.top : null,
    firstInQuestionTool: Boolean(first?.closest('.worklog-step.is-question-tool')),
    pendingInOldQuestionTool: Boolean(pending?.closest('.worklog-step.is-question-tool')?.contains(first)),
    pendingAfterCommentary: Boolean(pendingRect && commentaryRect && pendingRect.top >= commentaryRect.bottom - 1),
    innerWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
    submitHit,
    submitPoint,
  };
}

function layoutSnapshot() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const card = document.querySelector('.inline-question-card.is-pending') || document.querySelector('.inline-question-card.is-answered');
  const body = card?.querySelector('.iq-body');
  const footer = card?.querySelector('.iq-footer');
  const dock = document.querySelector('#questionDock');
  const island = document.querySelector('.composer-island');
  const chat = document.querySelector('#chatScroll');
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
  const controls = [...(card?.querySelectorAll('.iq-option, .iq-btn') || [])]
    .filter(isVisible)
    .map(node => ({kind: node.classList.contains('iq-option') ? 'option' : 'button', text: normalizedText(node), ...rect(node)}));
  const steps = [...(card?.querySelectorAll('.iq-step') || [])].filter(isVisible).map(rect);
  return {
    innerWidth,
    innerHeight,
    rootClientWidth: document.documentElement.clientWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    card: card ? rect(card) : null,
    body: body ? rect(body) : null,
    footer: footer ? rect(footer) : null,
    island: island ? rect(island) : null,
    chat: chat ? rect(chat) : null,
    dock: dock ? rect(dock) : null,
    dockHidden: dock?.hidden ?? true,
    dockVisible: isVisible(dock),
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
  assert.ok(snapshot.card, label + '：内联提问卡片缺失');
  for (const name of ['card', 'body', 'footer']) {
    assert.ok(snapshot[name], `${label}：${name} 缺失`);
    assert.ok(snapshot[name].scrollWidth <= snapshot[name].clientWidth + 1,
      `${label}：${name} 横向溢出 ${snapshot[name].scrollWidth}/${snapshot[name].clientWidth}`);
    assert.ok(snapshot[name].left >= -1 && snapshot[name].right <= width + 1,
      `${label}：${name} 横向越界（${snapshot[name].left}/${snapshot[name].right}）`);
  }
  for (const name of ['body', 'footer']) {
    const box = snapshot[name];
    assert.ok(box.left >= snapshot.card.left - 1 && box.right <= snapshot.card.right + 1,
      `${label}：${name} 冲破提问卡片左右边界`);
    assert.ok(box.top >= snapshot.card.top - 1 && box.bottom <= snapshot.card.bottom + 1,
      `${label}：${name} 冲破提问卡片上下边界`);
  }
  assert.ok(snapshot.island.left >= -1 && snapshot.island.right <= width + 1,
    label + '：底部输入岛横向越界');
  assert.ok(snapshot.island.top >= -1 && snapshot.island.bottom <= height + 1,
    label + '：底部输入岛纵向越界或裁切');
  assert.ok(snapshot.dockImmediatelyBeforeIsland, label + '：提问定位栏未挂载在输入框上方');
  assert.ok(snapshot.controls.length >= (snapshot.steps.length > 1 ? 6 : 4), label + '：可见选项与操作按钮数量异常');
  const touchLike = width <= 760 || viewport.touch;
  const buttonMin = touchLike ? 38 : 32;
  const optionMin = touchLike ? 38 : 34;
  const stepMin = touchLike ? 34 : 28;
  for (const control of snapshot.controls) {
    const minHeight = control.kind === 'option' ? optionMin : buttonMin;
    assert.ok(control.height >= minHeight - 0.5,
      `${label}：${control.kind}「${control.text}」高度 ${control.height}px < ${minHeight}px`);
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
    assert.ok(step.height >= stepMin - 0.5, `${label}：步骤按钮高度 ${step.height}px < ${stepMin}px`);
  }
  if (snapshot.dockVisible) {
    assert.ok(snapshot.dock.left >= -1 && snapshot.dock.right <= width + 1,
      `${label}：定位胶囊横向越界`);
    assert.ok(snapshot.dock.scrollWidth <= snapshot.dock.clientWidth + 1,
      `${label}：定位胶囊横向溢出`);
    assert.ok(snapshot.dock.bottom <= snapshot.island.top + 1, label + '：定位胶囊与输入框顺序错误');
  }
}

function assertCollapseButtonTopRight(state, label) {
  assert.ok(state.collapseBtnInHead, label + '：收起/展开按钮不在 .iq-inline-head 内');
  assert.ok(state.collapseBtnRect && state.headRect && state.cardRect && state.footerRect,
    label + '：缺少收起按钮或卡片布局矩形');
  const button = state.collapseBtnRect;
  const head = state.headRect;
  const card = state.cardRect;
  assert.ok(button.top >= card.top - 1 && button.bottom <= card.bottom + 1,
    label + '：收起按钮超出卡片纵向范围');
  assert.ok(button.top >= head.top - 1 && button.bottom <= head.bottom + 1,
    label + '：收起按钮未对齐在头部区域内');
  assert.ok(button.top - card.top <= 40,
    label + `：收起按钮不在卡片顶部（距顶部 ${(button.top - card.top).toFixed(1)}px）`);
  assert.ok(button.left >= card.left + card.width * 0.5,
    label + '：收起按钮不在头部右侧');
  assert.ok(button.right <= card.right + 1 && button.left >= card.left - 1,
    label + '：收起按钮横向越界');
  assert.ok(button.bottom <= state.footerRect.top,
    label + '：收起按钮不应位于底部操作区');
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
      const inlineState = () => evaluate(`(${inlineSnapshot})()`);
      const answeredState = () => evaluate(`(${answeredSnapshot})()`);
      // 仅显式提供 IQ_SHOT_DIR 时留证，默认验收路径不生成任何截图。
      const capture = async phase => {
        if (!SHOT_DIR) return;
        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        const filename = `${String(viewportIndex + 1).padStart(2, '0')}-${viewport.slug}-${theme}-${phase}.png`;
        fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(data, 'base64'));
      };
      const layoutState = () => evaluate(`(${layoutSnapshot})()`);
      const chatScrollState = () => evaluate(`(${chatScrollSnapshot})()`);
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
      const assertInlineBasics = (state, expectedHint) => {
        assert.equal(state.pending, true, label + '：思考框内缺少待回答卡片');
        assert.equal(state.pendingInWorklog, true, label + '：待回答卡片不在 .codex-worklog 内部');
        assert.equal(state.worklogOpen, true, label + '：待回答思考框未自动展开');
        assert.equal(state.worklogAwaiting, true, label + '：思考框缺少 is-awaiting-question');
        assert.equal(state.statusText, '待回答', label + '：卡片待回答徽标错误');
        assert.equal(state.hint, expectedHint, label + '：内联卡片模式文案错误');
        assert.equal(state.dockExists, true, label + '：#questionDock 定位胶囊节点不存在');
        assert.equal(state.dockHidden, true, label + '：卡片在视口内时 #questionDock 应隐藏');
        assert.equal(state.dockVisible, false, label + '：卡片在视口内时 #questionDock 不应可见');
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
          // 每个新上下文都跳过与本题无关的首启推荐向导，避免遮罩拦截真实点击。
          source: `try {
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          } catch (_) {}`,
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
        await until(async () => {
          const state = await inlineState();
          return state.pending && state.pendingVisible && state.pendingInWorklog && state.worklogOpen
            && state.worklogAwaiting && state.dockExists && state.dockHidden && !state.dockVisible;
        }, '思考框内原位待回答卡片展开且定位胶囊隐藏');
        await closeMobileSidebar();
        await until(() => fixture.threadSocketCount(THREAD_ID) > 0, '会话专属 WebSocket 已连接');

        const initial = await inlineState();
        assertInlineBasics(initial, '原轮等待中 · 提交后直接继续');
        assert.equal(initial.pendingId, INITIAL_QUESTION_ID, label + '：待回答卡片编号错误');
        assert.equal(initial.title, INITIAL_PENDING.title, label + '：内联卡片标题错误');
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

        await click('.inline-question-card.is-pending .iq-option', 0);
        await until(async () => (await inlineState()).currentStep === 1, '第 1 题单选后自动切到第 2 题');
        const autoAdvanced = await inlineState();
        assert.equal(autoAdvanced.answeredSteps[0], true, label + '：自动切题后第 1 题未标为已答');
        assert.equal(autoAdvanced.progress, '已答 1 / 3 题', label + '：自动切题后第 1 题进度错误');
        assert.equal(autoAdvanced.questionTitle, '选择目标平台（可多选）', label + '：自动切题目标错误');
        assertLayout(await layoutState(), viewport, '第 1 题自动切到第 2 题布局');
        await capture('step2');

        await click('.inline-question-card.is-pending .iq-step[data-step="0"]');
        await until(async () => (await inlineState()).questionTitle === '选择发布策略', '返回第 1 题补写自定义回复');
        const firstReturned = await inlineState();
        assert.equal(firstReturned.options[0].selected, true, label + '：返回后第 1 题单选选中态丢失');
        assert.equal(firstReturned.options[0].checked, 'true', label + '：返回后单选选中语义错误');
        assert.equal(firstReturned.answeredSteps[0], true, label + '：返回后第 1 题已答标记丢失');
        await click('.inline-question-card.is-pending .iq-editor');
        await dev('Input.insertText', {text: OTHER_TEXT});
        await until(async () => (await inlineState()).editorValue === OTHER_TEXT, '自定义回复输入完成');
        await pause(220);
        const firstAnswered = await inlineState();
        assert.equal(firstAnswered.currentStep, 0, label + '：聚焦或输入备注后不得被自动切题打断');
        assert.equal(firstAnswered.progress, '已答 1 / 3 题', label + '：第 1 题进度错误');
        assert.equal(firstAnswered.focusInEditor, true, label + '：输入后焦点不在内联编辑器');
        assertLayout(await layoutState(), viewport, '第 1 题补写备注布局');

        // 同会话再次推送同一待回答问题，触发思考框重绘，校验草稿与输入焦点原位保留。
        const sameSent = fixture.pushThreadEvent(THREAD_ID, {
          type: 'turn_question',
          thread_id: THREAD_ID,
          awaiting_input: true,
          pending_question: clone(INITIAL_PENDING),
        });
        assert.ok(sameSent >= 1, label + '：同题重绘事件未发送');
        await pause(180);
        const retained = await inlineState();
        assert.equal(retained.editorValue, OTHER_TEXT, label + '：重绘后备注草稿丢失');
        assert.equal(retained.focusInEditor, true, label + '：重绘后输入焦点丢失');
        assert.equal(retained.options[0].selected, true, label + '：重绘后选项草稿丢失');
        assert.equal(retained.currentStep, 0, label + '：重绘后当前题号漂移');
        assert.equal(retained.progress, '已答 1 / 3 题', label + '：重绘后进度丢失');
        assertLayout(await layoutState(), viewport, '重绘后草稿与焦点保留布局');
        await capture('step1-edit');

        // a) 顶部收起/展开契约：按钮在头部右上角、收起为单行、草稿保留、刷新不弹回。
        const expandedBeforeCollapse = await inlineState();
        assertCollapseButtonTopRight(expandedBeforeCollapse, label + ' / 展开态');
        assert.equal(expandedBeforeCollapse.collapsed, false, label + '：初始卡片不应为收起态');
        assert.equal(expandedBeforeCollapse.collapseBtnText, '收起', label + '：展开态按钮文案应为「收起」');
        assert.equal(expandedBeforeCollapse.bodyOverflowY, 'visible', label + '：.iq-body overflowY 必须为 visible');
        assert.equal(expandedBeforeCollapse.bodyMaxHeight, 'none', label + '：.iq-body maxHeight 必须为 none');
        assert.notEqual(expandedBeforeCollapse.bodyOverscroll, 'contain', label + '：.iq-body 不得锁滚动链');
        assert.equal(expandedBeforeCollapse.footerNavHidden, false, label + '：三题卡片应显示题号导航');
        await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
        await until(async () => {
          const state = await inlineState();
          return state.collapsed && state.collapseBtnText === '展开';
        }, '点击收起按钮后卡片进入单行收起态');
        const collapsedCard = await inlineState();
        assert.equal(collapsedCard.collapseBtnAriaExpanded, 'false', label + '：收起态 aria-expanded 应为 false');
        assert.ok(collapsedCard.cardRect.height > 0 && collapsedCard.cardRect.height <= 56,
          label + `：收起态卡片高度 ${collapsedCard.cardRect.height}px 超过单行上限 56px`);
        assert.ok(collapsedCard.summaryText.includes('第 1/3 题'), label + '：收起态单行摘要未包含当前题号');
        assert.equal(collapsedCard.options[0].selected, true, label + '：收起后已选选项草稿丢失');
        assert.equal(collapsedCard.editorValue, OTHER_TEXT, label + '：收起后自定义回复草稿丢失');
        const heartbeatSent = fixture.pushThreadEvent(THREAD_ID, {
          type: 'turn_question',
          thread_id: THREAD_ID,
          awaiting_input: true,
          pending_question: clone(INITIAL_PENDING),
        });
        assert.ok(heartbeatSent >= 1, label + '：收起态刷新事件未发送');
        await pause(180);
        const refreshedCollapsed = await inlineState();
        assert.equal(refreshedCollapsed.collapsed, true, label + '：流式/心跳刷新后卡片弹回展开态');
        assert.equal(refreshedCollapsed.collapseBtnText, '展开', label + '：刷新后收起态按钮文案错误');
        assert.ok(refreshedCollapsed.cardRect.height <= 56,
          label + `：刷新后收起态高度 ${refreshedCollapsed.cardRect.height}px 超过 56px`);
        assert.equal(refreshedCollapsed.options[0].selected, true, label + '：刷新后已选选项草稿丢失');
        assert.equal(refreshedCollapsed.editorValue, OTHER_TEXT, label + '：刷新后自定义回复草稿丢失');
        await click('.inline-question-card.is-pending .iq-inline-head');
        await until(async () => {
          const state = await inlineState();
          return !state.collapsed && state.collapseBtnText === '收起';
        }, '点击头部恢复卡片展开');
        const expandedByHead = await inlineState();
        assert.ok(expandedByHead.cardRect.height > collapsedCard.cardRect.height + 30,
          label + '：点击头部展开后卡片高度未恢复');
        assert.equal(expandedByHead.editorValue, OTHER_TEXT, label + '：展开后自定义回复草稿丢失');
        assert.equal(expandedByHead.options[0].selected, true, label + '：展开后已选选项草稿丢失');
        await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
        await until(async () => (await inlineState()).collapsed, '再次收起卡片以验证展开按钮');
        await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
        await until(async () => {
          const state = await inlineState();
          return !state.collapsed && state.collapseBtnText === '收起';
        }, '点击「展开」按钮恢复卡片展开');

        // b) 待回答期间手动收起思考框显示结论 -> 底部定位胶囊显现 -> 回跳同时展开思考框与收起卡片。
        await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
        await until(async () => (await inlineState()).collapsed, '定位回跳前先收起卡片');
        await click('[data-msg-id="2"] details.codex-worklog > summary');
        await until(async () => {
          const state = await inlineState();
          return state.worklogOpen === false && state.dockHidden === false
            && state.dockVisible === true && state.dockLocator === true;
        }, '待回答期间点击思考框摘要可收起并自动显现定位胶囊');
        const manualCollapsed = await inlineState();
        assert.equal(manualCollapsed.worklogOpen, false, label + '：待回答期间思考框未能手动收起');
        assert.equal(manualCollapsed.dockHidden, false, label + '：思考框收起后定位胶囊未显示');
        assert.equal(manualCollapsed.dockLocator, true, label + '：定位胶囊结构错误');
        await click('#questionDock .iq-locator-btn');
        await until(async () => {
          const state = await inlineState();
          return state.worklogOpen && !state.collapsed && state.cardInViewport
            && state.pendingVisible && state.dockHidden && !state.dockVisible && state.focusInsideCard;
        }, '定位胶囊重新打开思考框、自动展开卡片并聚焦');
        const locatedRestored = await inlineState();
        assert.equal(locatedRestored.options[0].selected, true, label + '：定位回跳后已选选项草稿丢失');
        assert.equal(locatedRestored.editorValue, OTHER_TEXT, label + '：定位回跳后自定义回复草稿丢失');
        await capture('collapsed-locator-restored');

        await click('.inline-question-card.is-pending .iq-step[data-step="1"]');
        await until(async () => (await inlineState()).questionTitle === '选择目标平台（可多选）', '切换到第 2 题');
        const secondBefore = await inlineState();
        assert.equal(secondBefore.optionMode, 'multiple', label + '：第 2 题不是多选');
        assert.equal(secondBefore.options.length, 3, label + '：第 2 题选项数量错误');
        await click('.inline-question-card.is-pending .iq-option', 0);
        await click('.inline-question-card.is-pending .iq-option', 1);
        await until(async () => {
          const state = await inlineState();
          return state.options[0]?.selected === true && state.options[1]?.selected === true;
        }, '第 2 题两个选项同时保持选中');
        const secondAnswered = await inlineState();
        assert.equal(secondAnswered.options[0].checked, 'true', label + '：多选第 1 项选中语义错误');
        assert.equal(secondAnswered.options[1].checked, 'true', label + '：多选第 2 项选中语义错误');
        assert.equal(secondAnswered.answeredSteps[1], true, label + '：第 2 题未标为已答');
        await pause(220);
        assert.equal((await inlineState()).currentStep, 1, label + '：多选题点选后不得自动切题');
        assertLayout(await layoutState(), viewport, '第 2 题已答布局');
        await capture('step2-multiple');

        await click('.inline-question-card.is-pending .iq-step[data-step="2"]');
        await until(async () => (await inlineState()).questionTitle === '是否确认执行发布？', '切换到第 3 题');
        const thirdBefore = await inlineState();
        assert.deepEqual(thirdBefore.options.map(option => option.text), ['确认', '取消'],
          label + '：confirm 空选项未合成确认/取消双选');
        assert.equal(thirdBefore.optionMode, 'single', label + '：confirm 合成选项应为单选');
        await click('.inline-question-card.is-pending .iq-option', 0);
        await until(async () => (await inlineState()).options[0]?.selected === true, '确认选项高亮');
        const thirdAnswered = await inlineState();
        assert.equal(thirdAnswered.answeredSteps[2], true, label + '：第 3 题未标为已答');
        assert.equal(thirdAnswered.progress, '已答 3 / 3 题', label + '：三题进度错误');
        await pause(220);
        assert.equal((await inlineState()).currentStep, 2, label + '：末题 confirm 点击后必须停留在末题');
        assert.equal(fixture.requests.length, 0, label + '：末题 confirm 严禁自动提交');
        assertLayout(await layoutState(), viewport, '第 3 题已答布局');
        await capture('step3-confirm');

        // 卡片滚离视口时底部只保留单行定位胶囊，点击后滚回原位并聚焦首个控件。
        await evaluate(`(() => {
          const spacer = document.createElement('div');
          spacer.dataset.testSpacer = '1';
          spacer.style.height = '2200px';
          spacer.setAttribute('aria-hidden', 'true');
          document.querySelector('#chatStream').appendChild(spacer);
          const chat = document.querySelector('#chatScroll');
          chat.scrollTop = chat.scrollHeight;
          chat.dispatchEvent(new Event('scroll'));
          return true;
        })()`);
        await until(async () => {
          const state = await inlineState();
          return !state.cardInViewport && state.dockVisible && !state.dockHidden && state.dockLocator;
        }, '卡片滚出视口后显示定位胶囊');
        const locator = await inlineState();
        assert.equal(locator.dockHidden, false, label + '：卡片滚出视口后 #questionDock 未显示');
        assert.equal(locator.dockLocator, true, label + '：#questionDock 未采用单行定位胶囊结构');
        assert.ok(locator.dockHeight > 0 && locator.dockHeight <= 56,
          label + `：定位胶囊未保持单行高度（${locator.dockHeight}px）`);
        assert.equal(locator.locatorLabel, '待你回答（3 题）', label + '：定位胶囊题数文案错误');
        assert.equal(locator.locatorTitle, INITIAL_PENDING.title, label + '：定位胶囊标题错误');
        assert.equal(locator.locatorButton, '定位到问题 ↑', label + '：定位按钮文案错误');
        assert.ok(locator.dockScrollWidth <= locator.dockClientWidth + 1, label + '：定位胶囊横向溢出');
        await capture('locator');

        await click('#questionDock .iq-locator-btn');
        await until(async () => {
          const state = await inlineState();
          return state.cardInViewport && state.pendingVisible && state.dockHidden
            && !state.dockVisible && state.focusInsideCard;
        }, '点击定位胶囊滚回卡片并聚焦');
        await evaluate("document.querySelector('[data-test-spacer]')?.remove()");
        await pause(100);
        await until(async () => (await inlineState()).dockHidden, '移除占位后定位胶囊保持隐藏');

        await click('.inline-question-card.is-pending [data-action="submit"]');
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
        await until(async () => {
          const state = await inlineState();
          return state.pendingCount === 0 && !state.worklogOpen && state.dockHidden && !state.dockVisible;
        }, '提交成功后思考框收起且定位胶囊隐藏');
        const afterSubmit = await inlineState();
        assert.equal(afterSubmit.outsideInlineCards, 0, label + '：提交后框外不得裸露已答提问卡片');
        assert.equal(afterSubmit.worklogAwaiting, false, label + '：提交后思考框仍处于待回答强制展开态');
        await ensureSidebarOpen();
        assertSidebarCleared(await sidebarState(), label + ' / 提交后侧栏');
        await closeMobileSidebar();

        await click('[data-msg-id="2"] .codex-worklog > summary');
        await until(async () => {
          const state = await inlineState();
          return state.worklogOpen && state.answeredCount >= 1;
        }, '展开思考框显示原位已答卡片');
        const answered = await answeredState();
        assert.equal(answered.count, 1, label + '：展开后应原位显示一张已答卡片');
        assert.deepEqual(answered.ids, [INITIAL_QUESTION_ID], label + '：已答卡片编号错误');
        assert.deepEqual(answered.statuses, ['已回答'], label + '：已答卡片状态错误');
        assert.equal(answered.inWorklog, true, label + '：已答卡片必须位于思考框内部');
        assert.ok(answered.visibleCount >= 1, label + '：已答卡片不可见');
        for (const value of ['选择发布策略', '稳定方案', OTHER_TEXT, '选择目标平台', 'Linux', 'macOS', '是否确认执行发布', '确认']) {
          assert.ok(answered.texts[0].includes(value), label + '：已答卡片缺少结果 ' + value);
        }

        if (viewportIndex === 0 || viewportIndex === 4) {
          const sent = fixture.pushThreadEvent(THREAD_ID, {
            type: 'turn_question',
            thread_id: THREAD_ID,
            awaiting_input: true,
            pending_question: clone(FOLLOWUP_PENDING),
          });
          assert.ok(sent >= 1, label + '：WebSocket 追问事件未发送到浏览器');
          await until(async () => {
            const state = await inlineState();
            return state.pending && state.pendingId === FOLLOWUP_QUESTION_ID && state.pendingInWorklog
              && state.worklogOpen && state.worklogAwaiting
              && state.hint === '等待回复 · 提交后自动续聊'
              && state.dockHidden && !state.dockVisible;
          }, 'WebSocket 实时唤起内联 followup 提问卡片');
          const followup = await inlineState();
          assertInlineBasics(followup, '等待回复 · 提交后自动续聊');
          assert.equal(followup.title, FOLLOWUP_PENDING.title, label + '：WebSocket 追问标题错误');
          assert.deepEqual(followup.options.map(option => option.text), ['确认', '取消'],
            label + '：WebSocket 追问 confirm 选项合成错误');
          const followupAnswered = await answeredState();
          assert.equal(followupAnswered.count, 1, label + '：追问阶段已答卡片应继续保留在思考框内');
          assert.equal(followupAnswered.inWorklog, true, label + '：追问阶段已答卡片脱离思考框');
          assertLayout(await layoutState(), viewport, 'WebSocket 追问布局');

          // d) 单题紧凑契约：隐藏上一题/下一题导航，展开高度紧凑且无横向溢出。
          const singleOpen = await inlineState();
          assert.equal(singleOpen.footerNavHidden, true, label + '：单题卡片必须隐藏 .iq-footer-nav');
          assert.equal(singleOpen.footerNavDisplay, 'none', label + '：单题卡片 .iq-footer-nav 计算样式应为 display:none');
          assert.equal(singleOpen.bodyOverflowY, 'visible', label + '：单题卡片 .iq-body overflowY 必须为 visible');
          assert.equal(singleOpen.bodyMaxHeight, 'none', label + '：单题卡片 .iq-body maxHeight 必须为 none');
          assert.notEqual(singleOpen.bodyOverscroll, 'contain', label + '：单题卡片 .iq-body 不得锁滚动链');
          assertCollapseButtonTopRight(singleOpen, label + ' / 单题展开态');
          const singleExpandedHeight = singleOpen.cardRect.height;
          assert.ok(singleExpandedHeight <= (width <= 760 ? 340 : 280),
            label + `：单题展开态高度 ${singleExpandedHeight.toFixed(1)}px 不够紧凑`);
          assert.ok(singleOpen.cardRect.scrollWidth <= singleOpen.cardRect.clientWidth + 1,
            label + '：单题卡片存在横向溢出');

          // c) 框内滚动链贯通：长结论上方文本 -> 滚到底部看到卡片 -> 卡片内向上滚轮带动外层 chatScroll。
          await evaluate(`(() => {
            const chat = document.querySelector('#chatScroll');
            chat.scrollTop = chat.scrollHeight;
            chat.dispatchEvent(new Event('scroll'));
            return true;
          })()`);
          await until(async () => {
            const state = await inlineState();
            const scroll = await chatScrollState();
            return state.cardInViewport && scroll.scrollTop > 40;
          }, '单题卡片位于滚动底部视口内且外层存在上方内容');
          const scrollBefore = await chatScrollState();
          const wheelPoint = await evaluate(`(() => {
            const card = document.querySelector('.inline-question-card.is-pending');
            if (!card) return null;
            const box = card.getBoundingClientRect();
            const x = Math.min(innerWidth - 2, Math.max(1, box.left + box.width / 2));
            const y = Math.min(innerHeight - 2, Math.max(1, box.top + box.height / 2));
            const hit = document.elementFromPoint(x, y);
            return {x, y, hitInCard: Boolean(hit && card.contains(hit))};
          })()`);
          assert.ok(wheelPoint && wheelPoint.hitInCard, label + '：无法在卡片内部定位滚轮落点');
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', x: wheelPoint.x, y: wheelPoint.y});
          for (let attempt = 0; attempt < 3; attempt += 1) {
            await dev('Input.dispatchMouseEvent', {
              type: 'mouseWheel', x: wheelPoint.x, y: wheelPoint.y, deltaX: 0, deltaY: -220,
            });
            await pause(80);
            if ((await chatScrollState()).scrollTop < scrollBefore.scrollTop - 1) break;
          }
          await until(async () => (await chatScrollState()).scrollTop < scrollBefore.scrollTop - 1,
            '卡片内向上滚轮直接带动外层 chatScroll 上滚');
          const scrollAfter = await chatScrollState();
          const scrollDelta = scrollBefore.scrollTop - scrollAfter.scrollTop;
          assert.ok(scrollDelta > 0, label + '：卡片内上滚未使外层 chatScroll.scrollTop 减小');

          await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
          await until(async () => (await inlineState()).collapsed, '单题卡片收起');
          const singleCollapsed = await inlineState();
          const singleCollapsedHeight = singleCollapsed.cardRect.height;
          assert.equal(singleCollapsed.collapseBtnText, '展开', label + '：单题收起态按钮文案错误');
          assert.ok(singleCollapsedHeight > 0 && singleCollapsedHeight <= 56,
            label + `：单题收起态高度 ${singleCollapsedHeight.toFixed(1)}px 超过 56px`);
          console.log(`实测  ${label}｜单题展开高度 ${singleExpandedHeight.toFixed(1)}px｜收起高度 ${singleCollapsedHeight.toFixed(1)}px｜卡片内上滚 chatScroll.scrollTop ${scrollBefore.scrollTop.toFixed(1)} → ${scrollAfter.scrollTop.toFixed(1)}（Δ ${scrollDelta.toFixed(1)}）`);
          await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
          await until(async () => {
            const state = await inlineState();
            return !state.collapsed && state.collapseBtnText === '收起';
          }, '单题卡片重新展开');

          await click('.inline-question-card.is-pending [data-action="skip"]');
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
          await until(async () => {
            const state = await inlineState();
            return state.pendingCount === 0 && !state.worklogOpen && state.dockHidden && !state.dockVisible;
          }, '跳过后思考框收起且定位胶囊隐藏');
          const afterSkip = await inlineState();
          assert.equal(afterSkip.outsideInlineCards, 0, label + '：跳过后框外不得裸露已答提问卡片');
          await ensureSidebarOpen();
          assertSidebarCleared(await sidebarState(), label + ' / 跳过后侧栏');
          await closeMobileSidebar();
          await click('[data-msg-id="2"] .codex-worklog > summary');
          await until(async () => (await answeredState()).count >= 2, '展开思考框显示两张已答卡片');
          const finalAnswered = await answeredState();
          assert.equal(finalAnswered.count, 2, label + '：初始提问与追问应各归档一张卡片');
          assert.deepEqual(finalAnswered.ids, [INITIAL_QUESTION_ID, FOLLOWUP_QUESTION_ID],
            label + '：两张已答卡片顺序错误');
          assert.deepEqual(finalAnswered.statuses, ['已回答', '已跳过'], label + '：已答卡片状态顺序错误');
          assert.equal(finalAnswered.inWorklog, true, label + '：已答卡片必须位于思考框内部');
          assert.ok(finalAnswered.texts[1].includes(FOLLOWUP_PENDING.title), label + '：跳过卡片缺少追问题目');
        }

        if (viewportIndex === 0) {
          // 同一流式消息：第 1 题真实提交归档后，经过普通工具与新 commentary，再出现第 2 题。
          // 分别验证 pending 不含 tool_id 与误带旧 tool_id 两种报文，均不得回占第 1 题位置。
          fixture.loadMultiRound();
          await dev('Page.navigate', {url: `${origin}/?multi-round=${width}x${height}-${theme}`});
          await until(() => evaluate(`document.readyState === 'complete'`
            + ` && document.querySelector('#threadList [data-tid="${THREAD_ID}"]') !== null`
            + ` && window.TailAIInteractiveQuestions?.__interactiveQuestionsReady === true`), '多轮提问场景首屏渲染');
          await evaluate('document.fonts.ready.then(() => true)');
          await ensureSidebarOpen();
          await click(`#threadList [data-tid="${THREAD_ID}"]`);
          await until(async () => {
            const state = await inlineState();
            return state.pending && state.pendingId === MULTI_FIRST_QUESTION_ID && state.pendingInWorklog;
          }, '同一流式消息的第 1 题待回答卡片渲染');
          await click('.inline-question-card.is-pending .iq-option', 0);
          await click('.inline-question-card.is-pending [data-action="submit"]');
          await until(() => fixture.requests.length === 1, '多轮场景第 1 题提交请求到达桩服务');
          assert.equal(fixture.requests[0].body.question_id, MULTI_FIRST_QUESTION_ID,
            label + '：多轮场景第 1 题提交标识错误');
          await until(async () => (await inlineState()).pendingCount === 0, '多轮场景第 1 题提交后待答卡片消失');
          await click('[data-msg-id="2"] details.codex-worklog > summary');
          await until(async () => (await answeredState()).count === 1, '多轮场景第 1 题已答卡片原位展开');
          const placementProbe = `(${multiRoundPlacementSnapshot})(${JSON.stringify(MULTI_FIRST_QUESTION_ID)}, ${JSON.stringify(MULTI_SECOND_QUESTION_ID)})`;
          const beforeSecond = await evaluate(placementProbe);
          assert.equal(beforeSecond.answeredCount, 1, label + '：多轮场景第 1 题已答卡片数量错误');
          assert.equal(beforeSecond.pendingCount, 0, label + '：多轮场景第 2 题不应提前出现');
          assert.equal(beforeSecond.firstInQuestionTool, true, label + '：第 1 题已答卡片未落在原提问工具步骤');
          const firstBodyOffset = beforeSecond.firstBodyOffset;

          for (const variant of ['no-tool-id', 'stale-old-tool-id']) {
            const pending = clone(MULTI_SECOND_PENDING);
            if (variant === 'stale-old-tool-id') pending.tool_id = MULTI_FIRST_TOOL_ID;
            const sent = fixture.pushThreadEvent(THREAD_ID, {
              type: 'snapshot',
              thread: multiRoundThread(pending),
              messages: multiRoundMessages(true),
              compact_events: [],
              version: `fixture-multi-stream-${variant}`,
            });
            assert.ok(sent >= 1, label + '：多轮场景快照未发送：' + variant);
            await until(async () => {
              const state = await evaluate(placementProbe);
              return state.pendingCount === 1 && state.worklogOpen;
            }, '多轮场景第 2 题待答卡片渲染：' + variant);
            const placed = await evaluate(placementProbe);
            assert.equal(placed.totalCards, 2, label + '：多轮场景应仅有第 1 题已答与第 2 题待答两张卡片：' + variant);
            assert.equal(placed.answeredCount, 1, label + '：多轮场景第 1 题已答卡片重复或丢失：' + variant);
            assert.equal(placed.pendingCount, 1, label + '：多轮场景第 2 题待答卡片重复或丢失：' + variant);
            assert.deepEqual(placed.ids, [MULTI_FIRST_QUESTION_ID, MULTI_SECOND_QUESTION_ID],
              label + '：多轮场景卡片顺序错误：' + variant);
            assert.deepEqual(placed.kinds, ['answered', 'pending'], label + '：多轮场景卡片类型错误：' + variant);
            assert.ok(Math.abs(placed.firstBodyOffset - firstBodyOffset) <= 1,
              label + `：第 1 题已答卡片离开旧位置（${firstBodyOffset} → ${placed.firstBodyOffset}）：${variant}`);
            assert.ok(placed.pendingRect.top > placed.firstRect.bottom,
              label + `：第 2 题未渲染在第 1 题下方（${placed.firstRect.bottom} → ${placed.pendingRect.top}）：${variant}`);
            assert.equal(placed.firstInQuestionTool, true, label + '：第 1 题已答卡片脱离原工具步骤：' + variant);
            assert.equal(placed.pendingInOldQuestionTool, false, label + '：第 2 题误占第 1 题旧工具位置：' + variant);
            assert.equal(placed.pendingAfterCommentary, true, label + '：第 2 题未落到新 commentary 之后：' + variant);
            assert.ok(placed.rootScrollWidth <= placed.innerWidth,
              label + `：多轮场景横向溢出 ${placed.rootScrollWidth}/${placed.innerWidth}：${variant}`);
            assert.equal(placed.submitHit, true, label + '：第 2 题提交按钮被遮挡：' + variant);
            assertLayout(await layoutState(), viewport, '同一流式消息多轮提问 / ' + variant);
            await capture('multi-round-' + variant);
          }
          console.log(`通过  ${label}｜同一流式消息两轮提问：已答卡片原位保留／新 commentary 后落位／无重复／提交按钮无遮挡（含旧 tool_id 变体）`);
        }

        await pause(120);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        const extra = viewportIndex === 0 ? '｜WS followup 与 skip 通过' : '';
        console.log(`通过  ${label}｜思考框内联原位作答/草稿焦点保留/定位胶囊/提交归档/布局红线/控制台 0 错误${extra}`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          theme: document.documentElement.dataset.theme,
          readyState: document.readyState,
          bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1000),
          inline: (${inlineSnapshot})(),
          answered: (${answeredSnapshot})(),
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
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, {recursive: true});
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
