'use strict';

// 思考流内联时间线统一收口真实浏览器验收：
// 使用生产 hub.db 只读导出的 b76ada7608b0 真实载荷 + 模拟待回答会话，在四端双主题 Chromium 中实拍并断言。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/tmp/chromium';
const PYTHON = process.env.PYTHON_BIN || path.join(ROOT, '.venv', 'bin', 'python');
const DB_PATH = path.join(ROOT, 'data', 'hub.db');
const SHOT_DIR = '/tmp/inline-thinking-flow-verify';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const REAL_THREAD_ID = 'b76ada7608b0';
const REAL_MSG_ID = 3365;
const PENDING_THREAD_ID = 'inline-pending-sim-20261215';
const PENDING_MSG_ID = 9002;
const PENDING_QUESTION_ID = 'iq-inline-sim-20261215';
const PENDING_TOOL_ID = 'call_sim_ask_question';
const PENDING_BRIEF_TEXT = '前置说明：即将请你确认是否继续执行发布校验。';

const VIEWPORTS = [
  {label: '桌面 1440x900 深色', slug: 'desktop-1440', width: 1440, height: 900, theme: 'dark', touch: false},
  {label: '桌面 1440x900 浅色', slug: 'desktop-1440', width: 1440, height: 900, theme: 'light', touch: false},
  {label: '桌面 1180x820 深色', slug: 'desktop-1180', width: 1180, height: 820, theme: 'dark', touch: false},
  {label: '桌面 1180x820 浅色', slug: 'desktop-1180', width: 1180, height: 820, theme: 'light', touch: false},
  {label: '平板 820x1180 深色', slug: 'tablet-820', width: 820, height: 1180, theme: 'dark', touch: true},
  {label: '平板 820x1180 浅色', slug: 'tablet-820', width: 820, height: 1180, theme: 'light', touch: true},
  {label: '手机 390x844 深色', slug: 'mobile-390', width: 390, height: 844, theme: 'dark', touch: true},
  {label: '手机 390x844 浅色', slug: 'mobile-390', width: 390, height: 844, theme: 'light', touch: true},
];

const PENDING_QUESTION = {
  id: PENDING_QUESTION_ID,
  mode: 'live',
  message_id: PENDING_MSG_ID,
  tool_id: PENDING_TOOL_ID,
  title: '模拟待回答：是否继续执行发布校验？',
  questions: [{
    id: 'q-sim-choice',
    question: '是否确认继续执行发布校验？',
    input_kind: 'choice',
    multi_select: false,
    required: true,
    options: [
      {value: 'sim-yes', label: '继续执行'},
      {value: 'sim-no', label: '暂不执行'},
    ],
  }],
};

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

// 从生产 hub.db 只读导出真实会话载荷；全程使用 HubDatabase 只读连接，绝不向生产库写入。
function loadProductionFixture() {
  const script = [
    'import json, sys',
    'from pathlib import Path',
    'root = Path.cwd()',
    "sys.path.insert(0, str(root))",
    'from modules.db import HubDatabase',
    'from modules.http_routes import _slim_message, _slim_subagent_run',
    "db = HubDatabase(root / 'data' / 'hub.db', read_only=True, initialize=False)",
    'try:',
    "    thread = db.get_thread('b76ada7608b0')",
    "    page = db.message_page('b76ada7608b0', slim=False)",
    "    messages = [_slim_message(message) for message in page['messages']]",
    "    trace = db.message_trace('b76ada7608b0', 3365)",
    "    if trace is None:",
    "        raise SystemExit('缺少消息轨迹：b76ada7608b0/3365')",
    "    if trace.get('subagent_runs'):",
    "        trace['subagent_runs'] = [_slim_subagent_run(run) for run in trace['subagent_runs']]",
    '    else:',
    "        trace.pop('subagent_runs', None)",
    "    print('__INLINE_FIXTURE__' + json.dumps({",
    "        'thread': thread,",
    "        'messages': messages,",
    "        'before': page.get('before'),",
    "        'trace': dict(ok=True, **trace),",
    '    }, ensure_ascii=False))',
    'finally:',
    '    db.close()',
  ].join('\n');
  const result = spawnSync(PYTHON, ['-c', script], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
    env: {...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1'},
  });
  assert.equal(result.status, 0, '读取生产 hub.db 失败：' + (result.stderr || result.error || '未知错误'));
  const marker = '__INLINE_FIXTURE__';
  const markerIndex = result.stdout.lastIndexOf(marker);
  assert.ok(markerIndex >= 0, 'Python 导出结果缺少标记：' + result.stdout.slice(0, 400));
  const data = JSON.parse(result.stdout.slice(markerIndex + marker.length));
  const rawThread = data.thread || {};
  const thread = {
    id: REAL_THREAD_ID,
    title: rawThread.title || 'Jiari Cloud IP Google Service Region Issue',
    workspace_dir: rawThread.workspace_dir || WORKSPACE,
    pinned: 0,
    running: 0,
    compacting: false,
    queued_count: 0,
    unread_done: 0,
    last_status: 'done',
    last_started_at: rawThread.last_started_at || 1797304790,
    last_done_at: rawThread.last_done_at || 1797307695,
    created_at: rawThread.created_at || 1797304790,
    updated_at: rawThread.updated_at || 1797307695,
    preferred_engine: rawThread.preferred_engine || 'agy',
    preferred_model: rawThread.preferred_model || 'gemini-4-carbon-high',
    preferred_effort: rawThread.preferred_effort || '',
    preferred_exit: rawThread.preferred_exit || 'auto',
    permission_mode: rawThread.permission_mode || 'delegate',
    awaiting_input: false,
    pending_question: null,
    pending_question_count: 0,
    pending_question_mode: null,
  };
  const messages = Array.isArray(data.messages) ? data.messages : [];
  const trace = data.trace;
  const target = messages.find(message => Number(message.id) === REAL_MSG_ID);
  assert.ok(target, '导出载荷缺少消息 ' + REAL_MSG_ID);
  assert.equal(target.role, 'assistant', '消息 3365 必须为助手消息');
  assert.equal(target.trace_deferred, true, '首屏 slim 消息 3365 应处于延迟拉取轨迹状态');
  assert.ok(trace && Array.isArray(trace.tool_events) && trace.tool_events.length > 0, '轨迹缺少 tool_events');
  const traceStream = trace.stage_metrics?.trace_stream || [];
  const questionBriefs = traceStream
    .filter(item => item?.kind === 'commentary' && item?.question_brief === true && String(item.text || '').trim())
    .map(item => String(item.text));
  const isQuestionTool = tool => ['name', 'tool', 'title', 'kind'].some(field =>
    /ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation/i.test(String(tool?.[field] || '')));
  const toolById = new Map(trace.tool_events.map(tool => [String(tool.id), tool]));
  const questionToolIds = traceStream
    .filter(item => item?.kind === 'tool' && toolById.has(String(item.tool_id)) && isQuestionTool(toolById.get(String(item.tool_id))))
    .map(item => String(item.tool_id));
  assert.equal(questionBriefs.length, 4, '真实轨迹应包含 4 段提问前中间说明');
  assert.equal(questionToolIds.length, 4, '真实轨迹应包含 4 个 ask_question 工具步骤');
  assert.ok(Array.isArray(trace.subagent_runs) && trace.subagent_runs.length >= 2, '真实轨迹应包含子代理运行记录');
  const rootSubagentIds = trace.subagent_runs.filter(run => !run.parent_run_id).map(run => String(run.id));
  assert.ok(rootSubagentIds.length >= 1, '真实轨迹缺少根子代理');
  assert.ok(trace.subagent_runs.some(run => /WorkBuddy/i.test(String(run.harness_name || run.harness || ''))),
    '真实轨迹子代理应包含 WorkBuddy');
  return {thread, messages, trace, questionBriefs, questionToolIds, rootSubagentIds};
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

function makePendingMessages(cleared, recordedBody) {
  const question = clone(PENDING_QUESTION);
  const tool = {
    id: PENDING_TOOL_ID,
    duration_ms: 0,
    title: 'Tool: ask_question',
    detail: JSON.stringify({questions: question.questions, _title: 'Run ask_question'}),
    status: cleared ? 'done' : 'running',
    output: '',
  };
  if (cleared) {
    tool.question_resolution = {
      question_id: PENDING_QUESTION_ID,
      action: 'answer',
      answers: recordedBody?.answers && typeof recordedBody.answers === 'object' ? clone(recordedBody.answers) : {},
      note: String(recordedBody?.note || ''),
      questions: clone(question.questions),
      title: question.title,
      answered_at: Date.now() / 1000,
    };
  }
  return [
    {
      id: 9001,
      thread_id: PENDING_THREAD_ID,
      role: 'user',
      engine: 'codex',
      model: 'gpt-5-codex',
      effort: '',
      exit_id: '',
      exit_ip: '',
      handoff_from: '',
      content: '请先向我确认是否继续发布校验。',
      status: 'done',
      error_text: '',
      duration_ms: 0,
      created_at: 1797304900,
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cost_usd: 0,
      context_window: null,
      attachments: [],
      tool_events: [],
      stage_metrics: {},
    },
    {
      id: PENDING_MSG_ID,
      thread_id: PENDING_THREAD_ID,
      role: 'assistant',
      engine: 'codex',
      model: 'gpt-5-codex',
      effort: '',
      exit_id: '',
      exit_ip: '',
      handoff_from: '',
      content: '正在准备确认项。',
      thinking: '',
      status: cleared ? 'done' : 'streaming',
      error_text: '',
      duration_ms: 0,
      created_at: 1797305000,
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cost_usd: 0,
      context_window: null,
      attachments: [],
      tool_events: [tool],
      stage_metrics: {
        trace_stream: [
          {
            kind: 'commentary',
            id: 'c_sim_brief',
            text: PENDING_BRIEF_TEXT,
            ts_ms: 1000,
            duration_ms: 0,
            question_brief: true,
          },
          {kind: 'tool', tool_id: PENDING_TOOL_ID, ts_ms: 1500},
        ],
        thinking_ms: 1500,
        thinking_headline: '确认发布校验',
        commentary_count: 1,
        thinking_segments: 0,
        phases: {
          context_input: {tokens: 0},
          thinking: {duration_ms: 1500, tokens: 0},
          tools: {duration_ms: 0, tokens: 0},
          answer: {tokens: 0},
        },
        ctx_stats: [0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
      trace_deferred: false,
      thinking_chars: 0,
      tool_count: 1,
      has_stage_detail: true,
      has_thinking: false,
      has_tools: true,
    },
  ];
}

function makePendingThread(cleared) {
  const thread = {
    id: PENDING_THREAD_ID,
    title: '思考流内联待回答模拟验收',
    workspace_dir: WORKSPACE,
    pinned: 0,
    running: cleared ? 0 : 1,
    compacting: false,
    queued_count: 0,
    unread_done: 0,
    last_status: cleared ? 'done' : 'running',
    last_started_at: 1797305000,
    last_done_at: cleared ? 1797305100 : null,
    created_at: 1797304900,
    updated_at: 1797305100,
    preferred_engine: 'codex',
    preferred_model: 'gpt-5-codex',
    preferred_effort: '',
    preferred_exit: 'auto',
    permission_mode: 'auto',
    awaiting_input: !cleared,
    pending_question: cleared ? null : clone(PENDING_QUESTION),
    pending_question_count: cleared ? 0 : 1,
    pending_question_mode: cleared ? null : 'live',
  };
  return thread;
}

function fixtureServer(production) {
  const sockets = new Set();
  const hits = {};
  const requests = [];
  let pendingCleared = false;
  let pendingResponseBody = null;
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const threadSummaries = () => [clone(production.thread), clone(makePendingThread(pendingCleared))];
  const bootstrap = () => ({
    threads: threadSummaries(),
    workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [
      {id: 'agy', name: 'AGY', logged_in: true, models: ['gemini-4-carbon-high'], default_model: 'gemini-4-carbon-high'},
      {id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'},
    ],
    exits: [],
    context_windows: {},
    engine_accounts: {
      agy: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
      codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
    },
    gateway_bindings: {},
    thread_history_enabled: true,
    turn_controls: 1,
    slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {...prefs},
    auth: {unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false},
    custom_providers: [],
    native_orchestrator: {},
    model_pricing: {},
  });
  const detailFor = threadId => {
    if (threadId === REAL_THREAD_ID) {
      return {
        thread: clone(production.thread),
        messages: clone(production.messages),
        has_more_messages: false,
        before: null,
        queued_prompts: [],
        compact_events: [],
        compaction_status: null,
        version: 'fixture-inline-thinking-real-v1',
      };
    }
    if (threadId === PENDING_THREAD_ID) {
      return {
        thread: makePendingThread(pendingCleared),
        messages: makePendingMessages(pendingCleared, pendingResponseBody),
        has_more_messages: false,
        before: null,
        queued_prompts: [],
        compact_events: [],
        compaction_status: null,
        version: pendingCleared ? 'fixture-inline-thinking-pending-v2' : 'fixture-inline-thinking-pending-v1',
      };
    }
    return null;
  };

  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') {
      return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store'}).end('');
    }
    if (pathname === '/api/auth/status') {
      hit('authStatus');
      return json(res, {unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false});
    }
    if (pathname === '/api/bootstrap') {
      hit('bootstrap');
      return json(res, bootstrap());
    }
    if (pathname === '/api/threads' && req.method === 'GET') {
      hit('threads');
      return json(res, {threads: threadSummaries()});
    }
    const traceMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages\/(\d+)\/trace$/);
    if (traceMatch && req.method === 'GET') {
      const tid = decodeURIComponent(traceMatch[1]);
      const mid = Number(traceMatch[2]);
      if (tid === REAL_THREAD_ID && mid === REAL_MSG_ID) {
        hit('traceReal');
        return json(res, clone(production.trace));
      }
      if (tid === PENDING_THREAD_ID && mid === PENDING_MSG_ID) {
        hit('tracePending');
        const pendingMessages = makePendingMessages(pendingCleared, pendingResponseBody);
        const msg = pendingMessages[1];
        return json(res, {
          ok: true,
          id: msg.id,
          thinking: msg.thinking,
          tool_events: msg.tool_events,
          stage_metrics: msg.stage_metrics,
          subagent_runs: [],
        });
      }
      return json(res, {error: '消息不存在'}, 404);
    }
    const responseMatch = pathname.match(/^\/api\/threads\/([^/]+)\/question-response$/);
    if (responseMatch && req.method === 'POST') {
      hit('questionResponse');
      const requestThreadId = decodeURIComponent(responseMatch[1]);
      const body = await readBody(req);
      requests.push({path: pathname, method: req.method, body, thread_id: requestThreadId});
      if (requestThreadId !== PENDING_THREAD_ID) return json(res, {error: '会话不匹配'}, 404);
      if (!body || String(body.question_id || '') !== PENDING_QUESTION_ID) {
        return json(res, {error: '提问已失效'}, 409);
      }
      pendingCleared = true;
      pendingResponseBody = body;
      return json(res, {
        ok: true,
        mode: PENDING_QUESTION.mode,
        action: body.action,
        question_id: body.question_id,
        summary: '已提交 1 题回答',
        started: false,
      });
    }
    const readMatch = pathname.match(/^\/api\/threads\/([^/]+)\/read$/);
    if (readMatch && req.method === 'POST') {
      hit('read');
      const tid = decodeURIComponent(readMatch[1]);
      const detail = detailFor(tid);
      return json(res, {ok: true, thread: detail ? detail.thread : null});
    }
    const detailMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (detailMatch && req.method === 'GET') {
      const tid = decodeURIComponent(detailMatch[1]);
      if (tid === REAL_THREAD_ID) hit('detailReal');
      else if (tid === PENDING_THREAD_ID) hit('detailPending');
      const detail = detailFor(tid);
      if (!detail) return json(res, {error: '会话不存在'}, 404);
      return json(res, detail);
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
      try { bytes = await fs.promises.readFile(path.join(STATIC_DIR, 'app.js')); }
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
      pendingCleared = false;
      pendingResponseBody = null;
      requests.length = 0;
      for (const key of Object.keys(hits)) delete hits[key];
    },
    threadSocketCount(threadId) {
      return [...sockets].filter(socket => socket.threadId === threadId && !socket.destroyed).length;
    },
    pushThreadEvent(threadId, event) {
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

async function until(probe, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(60);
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

function collapsedSnapshot() {
  const normalize = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const msg = document.querySelector('[data-msg-id="3365"]');
  const worklogs = msg ? [...msg.querySelectorAll('details.codex-worklog')] : [];
  const worklog = worklogs[0] || null;
  const prose = msg?.querySelector('[data-prose-idx]');
  const dock = document.querySelector('#questionDock');
  const subagentCards = [...document.querySelectorAll('.subagent-card')];
  const outsideSubagents = subagentCards.filter(node => !node.closest('details.codex-worklog'));
  return {
    messageExists: Boolean(msg),
    worklogCount: worklogs.length,
    worklogOpen: Boolean(worklog?.open),
    proseExists: Boolean(prose),
    proseVisible: isVisible(prose),
    proseText: normalize(prose),
    subagentTotal: subagentCards.length,
    subagentOutsideWorklog: outsideSubagents.length,
    subagentOutsideVisible: outsideSubagents.filter(isVisible).length,
    inlineQuestionCount: document.querySelectorAll('.inline-question-card').length,
    dockExists: Boolean(dock),
    dockHidden: dock ? Boolean(dock.hidden) : true,
    dockVisible: isVisible(dock),
    rootClientWidth: document.documentElement.clientWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
  };
}

function expandedSnapshot() {
  const normalize = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const msg = document.querySelector('[data-msg-id="3365"]');
  const worklogs = msg ? [...msg.querySelectorAll('details.codex-worklog')] : [];
  const worklog = worklogs[0] || null;
  const body = worklog?.querySelector('.worklog-body');
  const steps = body ? [...body.querySelectorAll(':scope > .worklog-step')] : [];
  const sequence = steps.map((step, index) => {
    const card = step.querySelector('.inline-question-card.is-answered');
    const kind = step.dataset.worklogKind || '';
    return {
      index,
      kind,
      cardId: card?.dataset.inlineQuestionId || '',
      cardText: card ? normalize(card) : '',
      commentaryText: step.classList.contains('is-commentary') ? normalize(step) : '',
      subagentIds: [...step.querySelectorAll('.subagent-card')].map(node => node.dataset.subagentId || ''),
    };
  });
  const answeredCards = [...document.querySelectorAll('.inline-question-card.is-answered')];
  const insideWorklog = answeredCards.filter(card => worklog && worklog.contains(card));
  const outsideWorklog = answeredCards.filter(card => !card.closest('details.codex-worklog'));
  const subagentSegs = worklog ? [...worklog.querySelectorAll('.worklog-step.is-subagent-seg')] : [];
  return {
    worklogCount: worklogs.length,
    worklogOpen: Boolean(worklog?.open),
    worklogAwaiting: Boolean(worklog?.classList.contains('is-awaiting-question')),
    bodyExists: Boolean(body),
    stepCount: steps.length,
    sequence,
    answeredCount: answeredCards.length,
    answeredInWorklog: insideWorklog.length,
    answeredOutsideWorklog: outsideWorklog.length,
    answeredIds: insideWorklog.map(card => card.dataset.inlineQuestionId || ''),
    answeredTexts: insideWorklog.map(normalize),
    answeredStatuses: insideWorklog.map(card => normalize(card.querySelector('.iq-card-status'))),
    rawJsonInAnswered: insideWorklog.some(card => /[{}]/.test(normalize(card))),
    subagentSegCount: subagentSegs.length,
    subagentSegTexts: subagentSegs.map(normalize),
    subagentCardsInWorklog: worklog ? [...worklog.querySelectorAll('.subagent-card')].map(node => node.dataset.subagentId || '') : [],
    subagentTextsInWorklog: worklog ? [...worklog.querySelectorAll('.worklog-step.is-subagent-seg')].map(normalize) : [],
    rootClientWidth: document.documentElement.clientWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
  };
}

function pendingSnapshot() {
  const normalize = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const msg = document.querySelector('[data-msg-id="9002"]');
  const worklog = msg?.querySelector('details.codex-worklog') || null;
  const pending = document.querySelector('.inline-question-card.is-pending');
  const answeredCards = [...document.querySelectorAll('.inline-question-card.is-answered')];
  const answeredInMsg = answeredCards.filter(card => card.closest('[data-msg-id="9002"] details.codex-worklog'));
  const card = pending || answeredInMsg[0] || null;
  const dock = document.querySelector('#questionDock');
  const chat = document.querySelector('#chatScroll');
  const cardBox = card?.getBoundingClientRect();
  const chatBox = chat?.getBoundingClientRect();
  const collapseBtn = pending?.querySelector('.iq-inline-collapse-btn');
  const head = pending?.querySelector('.iq-inline-head');
  const footerNav = pending?.querySelector('.iq-footer-nav');
  const body = pending?.querySelector('.iq-body');
  const bodyStyle = body ? getComputedStyle(body) : null;
  const btnBox = collapseBtn?.getBoundingClientRect();
  const cardInViewport = Boolean(cardBox && chatBox && cardBox.width && cardBox.height
    && cardBox.bottom > Math.max(0, chatBox.top) + 4 && cardBox.top < Math.min(innerHeight, chatBox.bottom) - 4);
  return {
    worklogExists: Boolean(worklog),
    worklogOpen: Boolean(worklog?.open),
    worklogAwaiting: Boolean(worklog?.classList.contains('is-awaiting-question')),
    pendingCount: document.querySelectorAll('.inline-question-card.is-pending').length,
    pendingInWorklog: Boolean(pending && worklog && worklog.contains(pending)),
    pendingVisible: isVisible(pending),
    pendingId: pending?.dataset.inlineQuestionId || '',
    pendingTitle: normalize(pending?.querySelector('.iq-card-title')),
    pendingStatusText: normalize(pending?.querySelector('.iq-status-pill')),
    briefText: normalize(msg?.querySelector('.worklog-step.is-commentary')),
    cardInViewport,
    dockExists: Boolean(dock),
    dockHidden: dock ? Boolean(dock.hidden) : true,
    dockVisible: isVisible(dock),
    dockLocator: Boolean(dock?.classList.contains('iq-locator')),
    dockHeight: dock?.getBoundingClientRect().height || 0,
    dockScrollWidth: dock?.scrollWidth || 0,
    dockClientWidth: dock?.clientWidth || 0,
    locatorLabel: normalize(dock?.querySelector('.iq-locator-label')),
    locatorTitle: normalize(dock?.querySelector('.iq-locator-title')),
    locatorButton: normalize(dock?.querySelector('.iq-locator-btn')),
    focusInsideCard: Boolean(card && document.activeElement && card.contains(document.activeElement)),
    answeredCount: answeredCards.length,
    answeredInMsgWorklog: answeredInMsg.length,
    answeredIds: answeredInMsg.map(item => item.dataset.inlineQuestionId || ''),
    answeredTexts: answeredInMsg.map(normalize),
    answeredStatuses: answeredInMsg.map(item => normalize(item.querySelector('.iq-card-status'))),
    rawJsonInAnswered: answeredInMsg.some(item => /[{}]/.test(normalize(item))),
    cardHeight: cardBox?.height || 0,
    cardCollapsed: Boolean(pending?.classList.contains('is-collapsed')),
    collapseBtnText: normalize(collapseBtn),
    collapseBtnInHead: Boolean(collapseBtn && head && head.contains(collapseBtn)),
    collapseBtnAtTopRight: Boolean(btnBox && cardBox && btnBox.top <= cardBox.top + 40
      && btnBox.left >= cardBox.left + cardBox.width * 0.5 && btnBox.right <= cardBox.right + 1),
    footerNavHidden: Boolean(footerNav?.hidden),
    footerNavDisplay: footerNav ? getComputedStyle(footerNav).display : '',
    bodyOverflowY: bodyStyle?.overflowY || '',
    bodyMaxHeight: bodyStyle?.maxHeight || '',
    bodyOverscroll: bodyStyle?.overscrollBehavior || '',
    rootClientWidth: document.documentElement.clientWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
  };
}

function assertNoHorizontalOverflow(snapshot, viewport, phase) {
  const label = `${viewport.label} / ${phase}`;
  assert.ok(snapshot.rootScrollWidth <= snapshot.rootClientWidth + 1,
    `${label}：整页横向溢出 ${snapshot.rootScrollWidth}/${snapshot.rootClientWidth}`);
}

function markdownPlain(text) {
  return String(text || '').replace(/[*`#_~]/g, '').replace(/\s+/g, '');
}

async function verify(browser, origin, fixture, production, manifest) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  const briefPrefixes = production.questionBriefs.map(text => markdownPlain(text).slice(0, 24));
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
      const collapsedState = () => evaluate(`(${collapsedSnapshot})()`);
      const expandedState = () => evaluate(`(${expandedSnapshot})()`);
      const pendingState = () => evaluate(`(${pendingSnapshot})()`);
      const capture = async phase => {
        await pause(80);
        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        const filename = `${String(viewportIndex + 1).padStart(2, '0')}-${viewport.slug}-${theme}-${phase}.png`;
        fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(data, 'base64'));
        manifest.entries.push({
          file: filename,
          phase,
          viewport: {label, slug: viewport.slug, width, height, theme},
          captured_at: new Date().toISOString(),
        });
        fs.writeFileSync(path.join(SHOT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
        return filename;
      };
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

      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'reduce'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          // 跳过首启推荐向导并在首屏前写入主题，避免遮罩拦截真实点击。
          source: `try {
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          } catch (_) {}`,
        });
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}`});
        await until(() => evaluate(`document.readyState === 'complete'`
          + ` && document.querySelector('#threadList [data-tid="${REAL_THREAD_ID}"]') !== null`
          + ` && window.TailAIInteractiveQuestions?.__interactiveQuestionsReady === true`), '应用与真实会话首屏渲染');
        await evaluate('document.fonts.ready.then(() => true)');
        await pause(150);
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');

        // 一、真实会话 b76ada7608b0 收起态：仅 1 个收起的思考框，正文只留最终审查结论。
        await ensureSidebarOpen();
        await click(`#threadList [data-tid="${REAL_THREAD_ID}"]`);
        await until(() => evaluate(`document.querySelector('[data-msg-id="3365"] details.codex-worklog') !== null`),
          '真实会话思考框首屏出现');
        await closeMobileSidebar();
        await evaluate('document.fonts.ready.then(() => true)');
        await until(() => evaluate("document.readyState === 'complete'"), '首屏稳定');
        const collapsed = await collapsedState();
        assert.equal(collapsed.messageExists, true, label + '：真实会话消息 3365 缺失');
        assert.equal(collapsed.worklogCount, 1, label + '：折叠态应仅含 1 个 .codex-worklog');
        assert.equal(collapsed.worklogOpen, false, label + '：默认应处于收起态');
        assert.equal(collapsed.proseExists, true, label + '：主气泡 .md-prose 正文缺失');
        assert.equal(collapsed.proseVisible, true, label + '：主气泡正文不可见');
        assert.ok(collapsed.proseText.startsWith('审查结论：通过'),
          label + '：主气泡正文应以「审查结论：通过」开头，实际：' + collapsed.proseText.slice(0, 60));
        for (const forbidden of ['Account type: Free', '本机原生公网 IP 目前并未送中', '免费 WARP 共享池', '社区（NodeSeek']) {
          assert.ok(!collapsed.proseText.includes(forbidden),
            label + '：主气泡正文仍残留前 4 次已答提问的中间说明片段「' + forbidden + '」');
        }
        assert.equal(collapsed.subagentOutsideWorklog, 0, label + '：思考框外不应存在裸露 .subagent-card');
        assert.equal(collapsed.subagentOutsideVisible, 0, label + '：思考框外不应存在可见 .subagent-card');
        assert.equal(collapsed.inlineQuestionCount, 0, label + '：已答会话收起态不应存在待回答卡片');
        assert.equal(collapsed.dockHidden, true, label + '：已答会话 #questionDock 应处于 hidden');
        assert.equal(collapsed.dockVisible, false, label + '：已答会话 #questionDock 不应可见');
        assertNoHorizontalOverflow(collapsed, viewport, 'real-collapsed');
        const collapsedShot = await capture('real-collapsed');

        // 二、真实会话展开态：异步拉回完整轨迹后，按真实时间线内联说明、已答卡片与子代理。
        const traceHitsBefore = fixture.hits.traceReal || 0;
        await click(`[data-msg-id="3365"] details.codex-worklog > summary`);
        await until(() => evaluate(`(() => {
          const msg = document.querySelector('[data-msg-id="3365"]');
          const det = msg?.querySelector('details.codex-worklog');
          return Boolean(det && det.open
            && det.querySelectorAll('.inline-question-card.is-answered').length === 4
            && det.querySelectorAll('.worklog-step.is-subagent-seg').length >= 1);
        })()`), '展开思考框并拉回完整轨迹');
        await until(() => (fixture.hits.traceReal || 0) > traceHitsBefore, '/trace 接口被真实调用');
        await pause(120);
        const expanded = await expandedState();
        assert.equal(expanded.worklogCount, 1, label + '：展开后仍应仅含 1 个 .codex-worklog');
        assert.equal(expanded.worklogOpen, true, label + '：点击摘要后思考框未展开');
        assert.equal(expanded.worklogAwaiting, false, label + '：已答会话思考框不应带 is-awaiting-question');
        assert.equal(expanded.bodyExists, true, label + '：展开后缺少 .worklog-body');
        assert.equal(expanded.answeredCount, 4, label + '：展开后应渲染 4 张 .inline-question-card.is-answered');
        assert.equal(expanded.answeredInWorklog, 4, label + '：4 张已答卡片必须全部位于思考框内部');
        assert.equal(expanded.answeredOutsideWorklog, 0, label + '：思考框外不得裸露已答卡片');
        assert.equal(expanded.rawJsonInAnswered, false, label + '：已答卡片文本不得包含裸 JSON 大括号串');
        assert.ok(expanded.answeredStatuses.every(text => text.includes('已回答')),
          label + '：已答卡片状态文案异常：' + JSON.stringify(expanded.answeredStatuses));
        assert.deepEqual(expanded.answeredIds, production.questionToolIds,
          label + '：4 张已答卡片未按真实提问工具时间线顺序渲染');
        for (const cardText of expanded.answeredTexts) {
          assert.ok(!/[{}]/.test(cardText), label + '：已答卡片含裸 JSON 大括号');
          assert.ok(!/"questions"\s*:/.test(cardText), label + '：已答卡片泄漏原始 JSON 字段');
        }
        const stepIndexOfCard = new Map(expanded.sequence
          .filter(step => step.cardId)
          .map(step => [step.cardId, step.index]));
        const briefStepIndexes = [];
        for (let index = 0; index < briefPrefixes.length; index += 1) {
          const prefix = briefPrefixes[index];
          const found = expanded.sequence.find(step =>
            step.kind === 'commentary' && markdownPlain(step.commentaryText).includes(prefix));
          assert.ok(found, label + `：思考框缺少第 ${index + 1} 段提问前中间说明（前缀 ${prefix}）`);
          briefStepIndexes.push(found.index);
          const cardIndex = stepIndexOfCard.get(production.questionToolIds[index]);
          assert.ok(Number.isInteger(cardIndex), label + `：缺少第 ${index + 1} 张已答卡片步骤`);
          assert.ok(found.index < cardIndex,
            label + `：第 ${index + 1} 段中间说明应位于对应已答卡片之前（${found.index} >= ${cardIndex}）`);
        }
        for (let index = 1; index < briefStepIndexes.length; index += 1) {
          assert.ok(briefStepIndexes[index] > briefStepIndexes[index - 1],
            label + '：4 段提问前中间说明未按真实时间线递增');
        }
        assert.ok(expanded.subagentSegCount >= 1, label + '：思考框内缺少内联子代理步骤 .worklog-step.is-subagent-seg');
        assert.ok(expanded.subagentSegTexts.join(' ').includes('WorkBuddy'),
          label + '：内联子代理步骤未包含 WorkBuddy');
        for (const rootId of production.rootSubagentIds) {
          assert.ok(expanded.subagentCardsInWorklog.includes(rootId) || expanded.subagentSegTexts.join(' ').includes(rootId),
            label + '：内联子代理步骤缺少根子代理 ' + rootId);
        }
        assertNoHorizontalOverflow(expanded, viewport, 'real-expanded');
        const expandedShot = await capture('real-expanded');

        // 三、模拟待回答会话：自动展开思考框并内联待回答卡片，滚离视口显示单行定位胶囊。
        await ensureSidebarOpen();
        await click(`#threadList [data-tid="${PENDING_THREAD_ID}"]`);
        await closeMobileSidebar();
        await until(async () => {
          const state = await pendingState();
          return state.worklogExists && state.worklogOpen && state.worklogAwaiting
            && state.pendingCount === 1 && state.pendingInWorklog && state.pendingVisible
            && state.cardInViewport && state.dockExists && state.dockHidden && !state.dockVisible;
        }, '待回答会话思考框自动展开并内联待回答卡片');
        const pendingOpen = await pendingState();
        assert.equal(pendingOpen.pendingId, PENDING_QUESTION_ID, label + '：待回答卡片编号错误');
        assert.equal(pendingOpen.pendingTitle, PENDING_QUESTION.title, label + '：待回答卡片标题错误');
        assert.equal(pendingOpen.pendingStatusText, '待回答', label + '：待回答卡片状态文案错误');
        assert.ok(pendingOpen.briefText.includes(PENDING_BRIEF_TEXT), label + '：思考框内缺少前置说明');
        assert.equal(pendingOpen.answeredCount, 0, label + '：提交前不应出现已答卡片');
        assert.equal(pendingOpen.dockHidden, true, label + '：卡片在视口内时 #questionDock 应隐藏');
        assert.equal(pendingOpen.dockVisible, false, label + '：卡片在视口内时 #questionDock 不应可见');
        assert.equal(pendingOpen.footerNavHidden, true, label + '：单题卡片必须隐藏 .iq-footer-nav');
        assert.equal(pendingOpen.footerNavDisplay, 'none', label + '：单题卡片 .iq-footer-nav 必须为 display:none');
        assert.equal(pendingOpen.bodyOverflowY, 'visible', label + '：.iq-body overflowY 必须为 visible');
        assert.equal(pendingOpen.bodyMaxHeight, 'none', label + '：.iq-body maxHeight 必须为 none');
        assert.notEqual(pendingOpen.bodyOverscroll, 'contain', label + '：.iq-body 不得锁滚动链');
        assert.ok(pendingOpen.collapseBtnInHead && pendingOpen.collapseBtnAtTopRight,
          label + '：收起按钮必须位于卡片头部右上角');
        assert.ok(pendingOpen.cardHeight <= (width <= 760 ? 340 : 280),
          label + `：单题展开高度 ${pendingOpen.cardHeight.toFixed(1)}px 不够紧凑`);
        assertNoHorizontalOverflow(pendingOpen, viewport, 'pending-open');
        const pendingOpenShot = await capture('pending-open');

        await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
        await until(async () => {
          const state = await pendingState();
          return state.cardCollapsed && state.collapseBtnText === '展开';
        }, '待回答卡片收起为单行');
        const pendingCollapsed = await pendingState();
        assert.ok(pendingCollapsed.cardHeight > 0 && pendingCollapsed.cardHeight <= 56,
          label + `：收起态卡片高度 ${pendingCollapsed.cardHeight}px 超过 56px`);
        await click('.inline-question-card.is-pending .iq-inline-collapse-btn');
        await until(async () => {
          const state = await pendingState();
          return !state.cardCollapsed && state.collapseBtnText === '收起';
        }, '待回答卡片恢复展开');

        // 待回答期间手动收起思考框 -> 定位胶囊显现 -> 一键回跳并重新展开思考框与卡片。
        await click(`[data-msg-id="${PENDING_MSG_ID}"] details.codex-worklog > summary`);
        // 收起后触发一次滚动通知，让既有定位胶囊显隐监听重新评估卡片可见性。
        await evaluate(`(() => {
          window.dispatchEvent(new Event('scroll'));
          document.getElementById('chatScroll')?.dispatchEvent(new Event('scroll'));
          return true;
        })()`);
        await until(async () => {
          const state = await pendingState();
          return state.worklogOpen === false && state.dockHidden === false
            && state.dockVisible && state.dockLocator;
        }, '待回答期间手动收起思考框并显示定位胶囊');
        await click('#questionDock .iq-locator-btn');
        await until(async () => {
          const state = await pendingState();
          return state.worklogOpen && state.cardInViewport && state.dockHidden
            && !state.dockVisible && state.focusInsideCard;
        }, '定位胶囊重新打开思考框并聚焦');

        await evaluate(`(() => {
          const spacer = document.createElement('div');
          spacer.dataset.testSpacer = '1';
          spacer.style.height = '2200px';
          spacer.setAttribute('aria-hidden', 'true');
          document.querySelector('#chatStream').appendChild(spacer);
          const chat = document.querySelector('#chatScroll');
          chat.scrollTop = chat.scrollHeight;
          chat.dispatchEvent(new Event('scroll'));
          window.dispatchEvent(new Event('scroll'));
          return true;
        })()`);
        await until(async () => {
          const state = await pendingState();
          return !state.cardInViewport && state.dockVisible && !state.dockHidden && state.dockLocator;
        }, '卡片滚离视口后显示定位胶囊');
        const locator = await pendingState();
        assert.equal(locator.dockHidden, false, label + '：卡片滚离视口后 #questionDock 未显示');
        assert.equal(locator.dockLocator, true, label + '：#questionDock 未采用单行定位胶囊结构');
        assert.ok(locator.dockHeight > 0 && locator.dockHeight <= 56,
          label + `：定位胶囊未保持单行高度（${locator.dockHeight}px）`);
        assert.equal(locator.locatorLabel, '待你回答（1 题）', label + '：定位胶囊题数文案错误');
        assert.equal(locator.locatorTitle, PENDING_QUESTION.title, label + '：定位胶囊标题错误');
        assert.equal(locator.locatorButton, '定位到问题 ↑', label + '：定位按钮文案错误');
        assert.ok(locator.dockScrollWidth <= locator.dockClientWidth + 1, label + '：定位胶囊横向溢出');
        assertNoHorizontalOverflow(locator, viewport, 'pending-locator');
        const locatorShot = await capture('pending-locator');

        await click('#questionDock .iq-locator-btn');
        await until(async () => {
          const state = await pendingState();
          return state.cardInViewport && state.pendingVisible && state.dockHidden
            && !state.dockVisible && state.focusInsideCard;
        }, '点击定位胶囊滚回卡片并聚焦');
        await evaluate("document.querySelector('[data-test-spacer]')?.remove()");
        await pause(100);
        await until(async () => (await pendingState()).dockHidden, '移除占位后定位胶囊保持隐藏');

        await click('.inline-question-card.is-pending .iq-option', 0);
        await until(() => evaluate("document.querySelector('.inline-question-card.is-pending .iq-option[data-option-index=\"0\"]')?.classList.contains('is-selected') === true"),
          '待回答卡片首个选项选中');
        await click('.inline-question-card.is-pending [data-action="submit"]');
        await until(() => fixture.requests.length === 1, '提交请求到达桩服务');
        await until(async () => {
          const state = await pendingState();
          return state.pendingCount === 0 && state.answeredInMsgWorklog === 1;
        }, '提交后待回答卡片原位切换为已答卡片');
        await pause(100);
        const submitted = fixture.requests[0];
        assert.equal(submitted.path, `/api/threads/${PENDING_THREAD_ID}/question-response`, label + '：提交路径错误');
        assert.equal(submitted.method, 'POST', label + '：提交方法错误');
        assert.deepEqual(submitted.body, {
          question_id: PENDING_QUESTION_ID,
          action: 'submit',
          answers: {'q-sim-choice': {selected: ['sim-yes'], other_text: ''}},
          note: '',
        }, label + '：提交载荷错误');
        const answered = await pendingState();
        assert.equal(answered.pendingCount, 0, label + '：提交后仍残留待回答卡片');
        assert.equal(answered.worklogOpen, true, label + '：提交后已答卡片所在思考框应保持展开');
        assert.equal(answered.worklogAwaiting, false, label + '：提交后思考框仍处于待回答强制展开态');
        assert.equal(answered.answeredCount, 1, label + '：提交后应原位生成 1 张已答卡片');
        assert.equal(answered.answeredInMsgWorklog, 1, label + '：已答卡片必须位于原消息思考框内部');
        assert.deepEqual(answered.answeredIds, [PENDING_QUESTION_ID], label + '：原位已答卡片编号错误');
        assert.ok(answered.answeredStatuses[0].includes('已回答'), label + '：原位已答卡片状态文案错误');
        assert.ok(answered.answeredTexts[0].includes(PENDING_QUESTION.questions[0].question),
          label + '：原位已答卡片缺少问题文本');
        assert.ok(answered.answeredTexts[0].includes('继续执行'), label + '：原位已答卡片缺少所选答案');
        assert.equal(answered.rawJsonInAnswered, false, label + '：原位已答卡片文本不得包含裸 JSON 大括号串');
        assert.equal(answered.dockHidden, true, label + '：提交后 #questionDock 应隐藏');
        assert.equal(answered.dockVisible, false, label + '：提交后 #questionDock 不应可见');
        assertNoHorizontalOverflow(answered, viewport, 'pending-answered');
        const answeredShot = await capture('pending-answered');

        await pause(120);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        console.log(`通过  ${label}｜折叠结论/${expanded.answeredCount} 已答卡片/${expanded.subagentSegCount} 子代理段/待回答原位提交｜`
          + `截图 ${[collapsedShot, expandedShot, pendingOpenShot, locatorShot, answeredShot].join(', ')}`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          theme: document.documentElement.dataset.theme,
          readyState: document.readyState,
          bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 800),
          collapsed: (${collapsedSnapshot})(),
          expanded: (() => {
            const snap = (${expandedSnapshot})();
            return {worklogCount: snap.worklogCount, worklogOpen: snap.worklogOpen, answeredCount: snap.answeredCount,
              answeredIds: snap.answeredIds, subagentSegCount: snap.subagentSegCount, stepCount: snap.stepCount};
          })(),
          pending: (${pendingSnapshot})(),
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n命中统计：${JSON.stringify(fixture.hits)}`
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
  console.log('思考流内联时间线四视口双主题真实 Chromium 端到端验收全部通过');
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
  assert.ok(fs.existsSync(PYTHON), 'Python 解释器不存在：' + PYTHON);
  assert.ok(fs.existsSync(DB_PATH), '生产数据库不存在：' + DB_PATH);
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少静态资源 static/' + name);
  }
  const production = loadProductionFixture();
  fs.rmSync(SHOT_DIR, {recursive: true, force: true});
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  const manifest = {
    generated_at: new Date().toISOString(),
    thread_id: REAL_THREAD_ID,
    message_id: REAL_MSG_ID,
    data_source: 'sqlite3 read-only via HubDatabase.message_page + http_routes._slim_message + message_trace',
    real_message_count: production.messages.length,
    trace_tool_count: production.trace.tool_events.length,
    trace_stream_count: (production.trace.stage_metrics?.trace_stream || []).length,
    subagent_run_count: (production.trace.subagent_runs || []).length,
    question_brief_count: production.questionBriefs.length,
    question_tool_count: production.questionToolIds.length,
    viewports: VIEWPORTS.map(item => ({label: item.label, slug: item.slug, width: item.width, height: item.height, theme: item.theme})),
    entries: [],
  };
  fs.writeFileSync(path.join(SHOT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const fixture = fixtureServer(production);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-thinking-flow-browser-ui-'));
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
    await verify(browser, origin, fixture, production, manifest);
    manifest.finished_at = new Date().toISOString();
    manifest.screenshot_count = manifest.entries.length;
    fs.writeFileSync(path.join(SHOT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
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
