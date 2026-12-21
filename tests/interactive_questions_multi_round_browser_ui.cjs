'use strict';

// 同一流式助手消息中的两轮交互提问：四端真实 Chromium 回归。
// 本测试只加载最终构建产物 static/index.html 与 static/app.js；默认不写任何文件，
// 仅当显式传入 SCREENSHOT_DIR 时保存四端截图。所有浏览器、HTTP 与临时目录均在 finally 中清理。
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
const SHOT_DIR = (process.env.SCREENSHOT_DIR || '').trim();
const THREAD_ID = '149eb3ec32fb';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const FIRST_QUESTION_ID = 'q_1';
const SECOND_QUESTION_ID = 'q_2';
const FIRST_TOOL_ID = 'call_q1';
const MID_TOOL_ID = 'call_mid1';
const COMMENTARY_ID = 'c_39';
const FIRST_ANSWER = '保留当前方案';
const FIRST_NOTE = '沿用现有配置';
const SECOND_ANSWER = '继续执行';
const VIEWPORTS = [
  {label: '桌面', slug: 'desktop_1440x900', width: 1440, height: 900, touch: false},
  {label: 'iPad 横屏', slug: 'ipad_land_1024x768', width: 1024, height: 768, touch: true},
  {label: 'iPad 竖屏', slug: 'ipad_port_768x1024', width: 768, height: 1024, touch: true},
  {label: '手机', slug: 'mobile_390x844', width: 390, height: 844, touch: true},
];
const VARIANTS = [
  {id: 'no-tool-id', label: '新 question 轨迹且无 tool_id'},
  {id: 'stale-old-tool-id', label: '异常旧 tool_id=call_q1 兜底'},
];

const FIRST_QUESTIONS = [{
  id: 'q_1_choice',
  question: '第一轮：是否保留当前方案？',
  input_kind: 'choice',
  multi_select: false,
  required: true,
  options: [
    {value: 'keep-current', label: FIRST_ANSWER},
    {value: 'replace-plan', label: '替换方案'},
  ],
}];
const SECOND_QUESTIONS = [{
  id: 'q_2_choice',
  question: '第二轮：采用哪个方案？',
  input_kind: 'choice',
  multi_select: false,
  required: true,
  options: [
    {value: 'approve', label: SECOND_ANSWER},
    {value: 'revise', label: '需要调整'},
  ],
}];
const FIRST_RESOLUTION = {
  question_id: FIRST_QUESTION_ID,
  action: 'answer',
  title: '第一轮交互提问',
  questions: FIRST_QUESTIONS,
  answers: {'q_1_choice': {selected: ['keep-current'], other_text: FIRST_NOTE}},
  answered_at: 1796802100,
};

const clone = value => JSON.parse(JSON.stringify(value));

function questionTool() {
  const detail = JSON.stringify({title: '第一轮交互提问', questions: FIRST_QUESTIONS});
  return {
    id: FIRST_TOOL_ID,
    question_id: FIRST_QUESTION_ID,
    tool: 'ask_question',
    name: 'ask_question',
    kind: 'question',
    status: 'done',
    input: detail,
    detail,
    question_resolution: clone(FIRST_RESOLUTION),
  };
}

function pendingQuestion(variant) {
  const pending = {
    id: SECOND_QUESTION_ID,
    message_id: 2,
    anchor_trace_id: COMMENTARY_ID,
    mode: 'live',
    title: '第二轮交互提问',
    questions: clone(SECOND_QUESTIONS),
  };
  // 场景 b 刻意模拟异常报文：新问题错误携带第一轮旧工具标识。
  if (variant === 'stale-old-tool-id') pending.tool_id = FIRST_TOOL_ID;
  return pending;
}

function traceStream() {
  return [
    {kind: 'commentary', id: 'c_4', text: '先确认第一轮执行方式。', ts_ms: 10},
    {
      kind: 'question',
      id: 'trace_q_1',
      question_id: FIRST_QUESTION_ID,
      tool_id: FIRST_TOOL_ID,
      status: 'answered',
      title: '第一轮交互提问',
      questions: clone(FIRST_QUESTIONS),
      question_resolution: clone(FIRST_RESOLUTION),
      ts_ms: 20,
    },
    {kind: 'tool', tool_id: FIRST_TOOL_ID, ts_ms: 30},
    {kind: 'tool', tool_id: MID_TOOL_ID, ts_ms: 40},
    {
      kind: 'commentary',
      id: COMMENTARY_ID,
      text: '第一轮选择已记录，工具检查完成。现在请确认第二轮方案。',
      ts_ms: 50,
    },
    // 两种变体都使用没有 tool_id 的新 question 轨迹；差异只在 pending_question 的异常旧标识。
    {
      kind: 'question',
      id: 'trace_q_2',
      question_id: SECOND_QUESTION_ID,
      status: 'running',
      title: '第二轮交互提问',
      questions: clone(SECOND_QUESTIONS),
      ts_ms: 60,
    },
  ];
}

function messages() {
  return [
    {
      id: 1,
      thread_id: THREAD_ID,
      role: 'user',
      engine: 'codex',
      model: 'gpt-5-codex',
      content: '请先确认方案，再检查工具结果；两轮问题必须在同一条流式消息中按顺序展示。',
      status: 'done',
      created_at: 1796801990,
    },
    {
      id: 2,
      thread_id: THREAD_ID,
      role: 'assistant',
      engine: 'codex',
      model: 'gpt-5-codex',
      content: '正在等待你的选择。',
      status: 'streaming',
      thinking: '',
      tool_events: [
        questionTool(),
        {
          id: MID_TOOL_ID,
          name: 'run_command',
          title: '检查发布清单',
          status: 'done',
          detail: 'git status --short',
          output: 'working tree clean',
        },
      ],
      stage_metrics: {trace_stream: traceStream()},
      created_at: 1796802000,
    },
  ];
}

function thread(variant) {
  const pending = pendingQuestion(variant);
  return {
    id: THREAD_ID,
    title: '同一流式消息多轮提问回归',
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
    pending_question: pending,
    pending_question_count: 1,
    pending_question_mode: 'live',
  };
}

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

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  let currentThread = thread('no-tool-id');
  let currentMessages = messages();
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const detail = () => ({
    thread: clone(currentThread),
    messages: clone(currentMessages),
    has_more_messages: false,
    queued_prompts: [],
    version: 'fixture-interactive-questions-multi-round-v1',
  });
  const bootstrap = {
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

  const server = http.createServer(async (req, res) => {
    try {
      const {pathname} = new URL(req.url, 'http://127.0.0.1');
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname === '/sw.js') {
        return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store'}).end('');
      }
      // 解锁桩必须与静态壳同时返回，避免首屏认证遮罩干扰真实布局与点击。
      if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
      if (pathname === '/api/bootstrap') {
        hit('bootstrap');
        return json(res, {...bootstrap, threads: [clone(currentThread)]});
      }
      if (pathname === '/api/threads' && req.method === 'GET') {
        hit('threads');
        return json(res, {threads: [clone(currentThread)]});
      }
      if (pathname === `/api/threads/${THREAD_ID}` && req.method === 'GET') {
        hit('threadDetail');
        return json(res, detail());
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
        const bytes = await fs.promises.readFile(path.join(STATIC_DIR, 'app.js'));
        return res.writeHead(200, {'Content-Type': CONTENT_TYPES['.js'], 'Cache-Control': 'no-store'}).end(bytes);
      }
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
      const file = path.resolve(STATIC_DIR, relative);
      if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
      let bytes;
      try { bytes = await fs.promises.readFile(file); }
      catch { return res.writeHead(404).end(); }
      return res.writeHead(200, {
        'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch (error) {
      res.writeHead(500, {'Content-Type': 'text/plain; charset=utf-8'}).end(String(error.stack || error));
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
    // 浏览器心跳与关闭帧无需解析，保持 data 监听即可避免 socket 暂停读取。
    socket.on('data', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });

  return {
    server,
    hits,
    setScenario(variant) {
      currentThread = thread(variant);
      currentMessages = messages();
      for (const key of Object.keys(hits)) delete hits[key];
    },
    threadSocketCount(threadId) {
      return [...sockets].filter(socket => socket.threadId === threadId && !socket.destroyed).length;
    },
    pushThreadEvent(threadId, event) {
      if (threadId === THREAD_ID && event?.type === 'turn_question' && !event.awaiting_input) {
        currentThread.awaiting_input = false;
        currentThread.pending_question = null;
        currentThread.pending_question_count = 0;
        currentThread.pending_question_mode = null;
        const trace = currentMessages[1].stage_metrics.trace_stream;
        const item = trace.find(entry => entry.kind === 'question' && entry.question_id === SECOND_QUESTION_ID);
        if (item && !item.question_resolution) {
          item.status = event.event === 'skip' ? 'skipped' : 'answered';
          item.question_resolution = {
            question_id: SECOND_QUESTION_ID,
            action: event.event === 'skip' ? 'skip' : 'answer',
            title: '第二轮交互提问',
            questions: clone(SECOND_QUESTIONS),
            answers: clone(event.answers || {}),
            answered_at: Date.now() / 1000,
          };
        }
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
      return new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        for (const socket of sockets) socket.destroy();
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0;
  let partial = '';
  const pending = new Map();
  const rejectAll = error => {
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  };
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      try { onEvent?.(message, message.sessionId); }
      finally { pending.get(message.id)?.resolve(message); }
    }
  });
  browser.once('close', () => rejectAll(new Error('Chromium 在调试命令完成前关闭')));
  browser.stdio[4].on('error', error => rejectAll(error));
  browser.stdio[3].on('error', error => rejectAll(error));
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('调试命令超时：' + method));
    }, 10000);
    pending.set(id, {
      resolve(message) {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error) reject(new Error(method + ': ' + message.error.message));
        else resolve(message.result);
      },
      reject(error) {
        clearTimeout(timer);
        reject(error);
      },
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0', error => {
      if (!error) return;
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      item.reject(error);
    });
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

function normalizedText(node) {
  return (node?.textContent || '').replace(/\s+/g, ' ').trim();
}

// 页面内只读快照：同时检查同题去重、轨迹顺序与两轮卡片的真实坐标。
function placementSnapshot() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const worklog = document.querySelector('[data-msg-id="2"] details.codex-worklog');
  const body = worklog?.querySelector('.worklog-body');
  const allCards = [...document.querySelectorAll('.inline-question-card')];
  const firstMatches = allCards.filter(card => card.dataset.inlineQuestionId === 'q_1');
  const secondMatches = allCards.filter(card => card.dataset.inlineQuestionId === 'q_2');
  const first = firstMatches[0];
  const second = secondMatches[0];
  const commentary = [...(body?.querySelectorAll('.worklog-step.is-commentary') || [])]
    .find(node => normalizedText(node).includes('第一轮选择已记录，工具检查完成'));
  const middleTool = body?.querySelector('details.tool-step[data-tool-index="1"]');
  const rect = node => {
    const box = node?.getBoundingClientRect();
    return box ? {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height} : null;
  };
  const firstRect = rect(first);
  const secondRect = rect(second);
  const commentaryRect = rect(commentary);
  const middleRect = rect(middleTool);
  const bodyRect = rect(body);
  const pending = second?.dataset.inlineQuestionKind === 'pending';
  return {
    worklogOpen: Boolean(worklog?.open),
    totalCards: allCards.length,
    ids: allCards.map(card => card.dataset.inlineQuestionId || ''),
    kinds: allCards.map(card => card.dataset.inlineQuestionKind || ''),
    firstCount: firstMatches.length,
    secondCount: secondMatches.length,
    firstKind: first?.dataset.inlineQuestionKind || '',
    firstStatus: first?.dataset.questionStatus || '',
    secondKind: second?.dataset.inlineQuestionKind || '',
    secondStatus: second?.dataset.questionStatus || '',
    secondSelected: Boolean(second?.querySelector('[data-mode="single"].is-selected')),
    firstText: normalizedText(first),
    secondText: normalizedText(second),
    firstRect,
    secondRect,
    commentaryRect,
    middleRect,
    firstBodyOffset: firstRect && bodyRect ? firstRect.top - bodyRect.top : null,
    firstAfterMiddle: Boolean(firstRect && middleRect && middleRect.top >= firstRect.bottom - 1),
    commentaryAfterMiddle: Boolean(middleRect && commentaryRect && commentaryRect.top >= middleRect.bottom - 1),
    secondBelowFirst: Boolean(firstRect && secondRect && secondRect.top > firstRect.bottom),
    secondBelowCommentary: Boolean(commentaryRect && secondRect && secondRect.top >= commentaryRect.bottom - 1),
    secondInFirstStep: Boolean(first?.closest('.worklog-step')?.contains(second)),
    secondStepKind: second?.closest('.worklog-step')?.dataset.worklogKind || '',
    pending,
    innerWidth,
    innerHeight,
    rootScrollWidth: document.documentElement.scrollWidth,
    rootClientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
  };
}

// 将控件滚到视口中央后，用中心点 elementFromPoint 验证没有遮罩、定位胶囊或输入岛遮挡。
function controlHitSnapshot(selector) {
  return (async () => {
    const card = document.querySelector('.inline-question-card[data-inline-question-id="q_2"]');
    const node = card?.querySelector(selector);
    if (!node || node.disabled || !node.getClientRects().length) return null;
    node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    return {
      selector,
      point: {x, y},
      hit: Boolean(hit && node.contains(hit)),
      hitTag: hit?.tagName || '',
      hitClass: hit?.className || '',
      disabled: node.disabled,
      rect: {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height},
    };
  })();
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

function assertNoOverflow(state, label) {
  assert.ok(state.rootScrollWidth <= state.innerWidth,
    `${label}：整页横向溢出 ${state.rootScrollWidth}/${state.innerWidth}`);
  assert.ok(state.rootScrollWidth <= state.rootClientWidth,
    `${label}：根节点横向溢出 ${state.rootScrollWidth}/${state.rootClientWidth}`);
  assert.ok(state.bodyScrollWidth <= state.innerWidth,
    `${label}：页面主体横向溢出 ${state.bodyScrollWidth}/${state.innerWidth}`);
}

function assertPendingPlacement(state, variant, label) {
  assert.equal(state.worklogOpen, true, label + '：待回答思考框未展开');
  assert.equal(state.totalCards, 2, label + '：同一流式消息只能有第 1 题已答与第 2 题待答两张卡片');
  assert.deepEqual(state.ids, [FIRST_QUESTION_ID, SECOND_QUESTION_ID], label + '：卡片标识或顺序错误');
  assert.deepEqual(state.kinds, ['answered', 'pending'], label + '：卡片类型或顺序错误');
  assert.equal(state.firstCount, 1, label + '：第 1 题 question 轨迹与 ask_question 工具出现一问两卡');
  assert.equal(state.secondCount, 1, label + '：第 2 题待答卡片重复或缺失');
  assert.equal(state.firstKind, 'answered', label + '：第 1 题不是已回答卡片');
  assert.equal(state.firstStatus, 'answered', label + '：第 1 题已回答状态错误');
  assert.equal(state.secondKind, 'pending', label + '：第 2 题不是待回答卡片');
  assert.equal(state.pending, true, label + '：第 2 题未处于 pending');
  assert.ok(state.firstText.includes(FIRST_ANSWER), label + '：第 1 题已选回答快照丢失');
  assert.ok(state.firstText.includes(FIRST_NOTE), label + '：第 1 题补充回答快照丢失');
  assert.ok(state.firstAfterMiddle, label + '：中间普通工具 call_mid1 未位于第 1 题之后');
  assert.ok(state.commentaryAfterMiddle, label + '：新 commentary c_39 未位于中间工具之后');
  assert.ok(state.secondBelowFirst,
    label + `：第 2 题未位于第 1 题下方（${state.firstRect.bottom} → ${state.secondRect.top}）`);
  assert.ok(state.secondBelowCommentary,
    label + `：第 2 题未位于新 commentary c_39 下方（${state.commentaryRect.bottom} → ${state.secondRect.top}）`);
  assert.equal(state.secondInFirstStep, false, label + '：第 2 题倒流回第 1 题旧轨迹位置');
  assert.equal(state.secondStepKind, 'question', label + '：第 2 题未落在新 question 轨迹步骤');
  assertNoOverflow(state, label + ' / ' + variant);
}

async function verifyScenario(browser, origin, fixture, viewport, variant) {
  fixture.setScenario(variant.id);
  const {label, width, height, touch} = viewport;
  const scenarioLabel = `${label} ${width}×${height} / ${variant.label}`;
  const {browserContextId} = await browser.call('Target.createBrowserContext');
  const {targetId} = await browser.call('Target.createTarget', {url: 'about:blank', browserContextId});
  const {sessionId} = await browser.call('Target.attachToTarget', {targetId, flatten: true});
  const dev = (method, params = {}) => browser.call(method, params, sessionId);
  const diagnostics = [];
  browser.onEvent = message => {
    if (message.sessionId && message.sessionId !== sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      diagnostics.push({type: 'pageerror', text: detail.exception?.description || detail.text || '未知页面异常'});
    } else if (message.method === 'Runtime.consoleAPICalled'
      && ['error', 'warning'].includes(message.params.type)) {
      diagnostics.push({
        type: message.params.type === 'warning' ? 'warning' : 'console.error',
        text: message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '),
      });
    }
  };
  const evaluate = async expression => {
    const {result, exceptionDetails} = await dev('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const dispatchClick = async point => {
    if (touch) {
      await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
      await pause(40);
      await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    } else {
      await dispatchMouseClick(point);
    }
  };
  const dispatchMouseClick = async point => {
    await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point, pointerType: 'mouse'});
    await pause(20);
    await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse'});
    await pause(20);
    await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse'});
  };
  const click = async (selector, index = 0) => {
    let previous = null;
    // 导航控件仍先用 elementFromPoint 验证未被遮挡；主审批准通过 DOM click 触发会话打开。
    await until(async () => {
      const current = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)}, ${index})`);
      if (!current) { previous = null; return null; }
      const settled = previous && Math.abs(current.x - previous.x) < 1 && Math.abs(current.y - previous.y) < 1;
      previous = current;
      return settled ? current : null;
    }, `稳定可点击 ${selector}[${index}]`);
    return evaluate(`(() => {
      const node = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
      if (!node) return false;
      node.click();
      return true;
    })()`);
  };
  const state = () => evaluate(`(${placementSnapshot})()`);
  const controlHit = selector => evaluate(`(${controlHitSnapshot})(${JSON.stringify(selector)})`);
  const ensureSidebarOpen = async () => {
    if (width <= 860) {
      if (!await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")) {
        await click('#toggleSidebarBtn');
      }
      await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"
        + " && !document.querySelector('#sidebarBackdrop').hidden"), '侧栏抽屉打开');
    } else if (await evaluate("document.querySelector('#appShell').classList.contains('sidebar-collapsed')")) {
      await click('#toggleSidebarBtn');
      await until(() => evaluate("!document.querySelector('#appShell').classList.contains('sidebar-collapsed')"), '桌面侧栏展开');
    }
    await until(() => evaluate(`document.querySelector('#threadList [data-tid="${THREAD_ID}"]')?.getClientRects().length > 0`),
      '侧栏会话行可见');
  };
  const closeMobileSidebar = async () => {
    if (width > 860) return;
    if (await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")) {
      await evaluate("document.querySelector('#toggleSidebarBtn')?.click()");
    }
    await until(() => evaluate("!document.querySelector('#sidebar').classList.contains('is-mobile-open')"
      + " && document.querySelector('#sidebarBackdrop').hidden"), '侧栏抽屉关闭');
  };

  try {
    await browser.call('Target.activateTarget', {targetId});
    await dev('Page.bringToFront');
    await dev('Page.enable');
    await dev('Runtime.enable');
    await dev('Network.enable');
    await dev('Network.setBypassServiceWorker', {bypass: true});
    await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: touch});
    await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
    await dev('Emulation.setEmulatedMedia', {features: [
      {name: 'prefers-color-scheme', value: 'light'},
      {name: 'prefers-reduced-motion', value: 'reduce'},
    ]});
    await dev('Page.addScriptToEvaluateOnNewDocument', {
      // 仅跳过首启推荐向导；不替换应用逻辑、不注入业务数据。
      source: `try {
        localStorage.setItem('tailai_theme', 'light');
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
      } catch (_) {}`,
    });
    await dev('Page.navigate', {url: `${origin}/?iq_multi_round=${width}x${height}-${variant.id}`});
    await until(() => evaluate(`document.readyState === 'complete'`
      + ` && document.querySelector('#threadList [data-tid="${THREAD_ID}"]') !== null`
      + ` && window.TailAIInteractiveQuestions?.__interactiveQuestionsReady === true`), '真实静态应用首屏渲染');
    await evaluate('document.fonts.ready.then(() => true)');
    await pause(100);
    await ensureSidebarOpen();
    await click(`#threadList [data-tid="${THREAD_ID}"]`);
    // DOM click 与历史稳定写法一致；请求在途时侧栏可能重绘或收起，不再重复点击会话行。
    await until(() => fixture.hits.threadDetail > 0, '会话详情请求已到达');
    await until(() => fixture.threadSocketCount(THREAD_ID) > 0, '会话专属 WebSocket 已连接');
    await closeMobileSidebar();
    await until(async () => {
      const current = await state();
      return current.worklogOpen && current.totalCards === 2 && current.pending
        && current.firstRect?.height > 0 && current.secondRect?.height > 0;
    }, '同一流式消息两轮提问卡片渲染');

    const initial = await state();
    assertPendingPlacement(initial, variant.id, scenarioLabel + ' / 初始');
    const firstBodyOffset = initial.firstBodyOffset;
    const firstAnswerText = initial.firstText;

    // 第 2 题单选必须先于提交按钮可用；两者都经滚动后验证中心点命中。
    const optionHit = await controlHit('[data-mode="single"]');
    assert.ok(optionHit, scenarioLabel + '：第 2 题单选选项缺失');
    assert.equal(optionHit.hit, true, scenarioLabel + '：第 2 题单选选项被遮挡');
    await dispatchClick(optionHit.point);
    await until(async () => {
      const current = await state();
      return current.pending && current.secondSelected;
    }, '第 2 题单选选中');
    const submitHit = await controlHit('[data-action="submit"]');
    assert.ok(submitHit, scenarioLabel + '：第 2 题提交按钮缺失或不可用');
    assert.equal(submitHit.disabled, false, scenarioLabel + '：第 2 题提交按钮仍为禁用');
    assert.equal(submitHit.hit, true, scenarioLabel + '：第 2 题提交按钮被遮挡');

    let screenshot = null;
    // 每个视口只保留一张正常轨迹实拍；异常旧 tool_id 变体继续断言但不额外产出文件。
    if (SHOT_DIR && variant.id === 'no-tool-id') {
      screenshot = path.join(SHOT_DIR, `multi_q_${viewport.slug}.png`);
      const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
      fs.writeFileSync(screenshot, Buffer.from(data, 'base64'));
    }

    // 模拟后端第 2 题回答完成事件：旧 tool_id 变体不得把回答写回第一题工具或轨迹。
    const sent = fixture.pushThreadEvent(THREAD_ID, {
      type: 'turn_question',
      thread_id: THREAD_ID,
      message_id: 2,
      awaiting_input: false,
      pending_question: null,
      event: 'answer',
      answers: {'q_2_choice': {selected: ['approve'], other_text: ''}},
      questions: clone(SECOND_QUESTIONS),
    });
    assert.ok(sent >= 1, scenarioLabel + '：第 2 题回答完成事件未发送');
    await until(async () => {
      const current = await state();
      return current.secondKind === 'answered' && current.secondStatus === 'answered';
    }, '第 2 题回答完成事件归档');
    if (!await evaluate("document.querySelector('[data-msg-id=\"2\"] details.codex-worklog')?.open")) {
      await click('[data-msg-id="2"] details.codex-worklog > summary');
    }
    await until(async () => {
      const current = await state();
      return current.worklogOpen && current.secondRect?.height > 0 && current.firstRect?.height > 0;
    }, '回答归档后两张卡片坐标稳定');
    await pause(120);
    const completed = await state();
    assert.equal(completed.totalCards, 2, scenarioLabel + '：回答收口后卡片数量错误');
    assert.deepEqual(completed.ids, [FIRST_QUESTION_ID, SECOND_QUESTION_ID], scenarioLabel + '：回答收口后卡片顺序错误');
    assert.deepEqual(completed.kinds, ['answered', 'answered'], scenarioLabel + '：回答收口后应有两张已回答卡片');
    assert.equal(completed.firstCount, 1, scenarioLabel + '：回答收口后第 1 题重复');
    assert.equal(completed.firstText, firstAnswerText, scenarioLabel + '：第 2 题回答完成事件覆盖了第 1 题答案文本');
    assert.ok(completed.firstText.includes(FIRST_ANSWER) && completed.firstText.includes(FIRST_NOTE),
      scenarioLabel + '：第 1 题原回答快照被覆盖');
    assert.ok(!completed.firstText.includes('第二轮：采用哪个方案？') && !completed.firstText.includes(SECOND_ANSWER),
      scenarioLabel + '：第 2 题内容倒流进第 1 题已答卡片');
    assert.ok(completed.secondText.includes('第二轮：采用哪个方案？') && completed.secondText.includes(SECOND_ANSWER),
      scenarioLabel + '：第 2 题回答未归档到新卡片');
    assert.ok(Math.abs(completed.firstBodyOffset - firstBodyOffset) <= 1,
      scenarioLabel + `：第 1 题已答卡片离开原位（${firstBodyOffset} → ${completed.firstBodyOffset}）`);
    assertNoOverflow(completed, scenarioLabel + ' / 回答收口');
    assert.deepEqual(diagnostics, [], scenarioLabel + '：console.error / console.warning / pageerror 必须为 0');

    const round = value => Math.round(value * 10) / 10;
    const report = {
      viewport,
      variant: variant.id,
      consoleErrors: diagnostics.filter(item => item.type === 'console.error').length,
      consoleWarnings: diagnostics.filter(item => item.type === 'warning').length,
      pageErrors: diagnostics.filter(item => item.type === 'pageerror').length,
      scrollWidth: initial.rootScrollWidth,
      innerWidth: initial.innerWidth,
      firstTop: round(initial.firstRect.top),
      firstBottom: round(initial.firstRect.bottom),
      firstBodyOffset: round(firstBodyOffset),
      completedFirstBodyOffset: round(completed.firstBodyOffset),
      commentaryBottom: round(initial.commentaryRect.bottom),
      secondTop: round(initial.secondRect.top),
      secondBottom: round(initial.secondRect.bottom),
      optionHit: optionHit.hit,
      optionPoint: optionHit.point,
      optionTarget: `${optionHit.hitTag}.${optionHit.hitClass}`,
      submitHit: submitHit.hit,
      submitPoint: submitHit.point,
      submitTarget: `${submitHit.hitTag}.${submitHit.hitClass}`,
      firstAnswerUnchanged: completed.firstText === firstAnswerText,
      screenshot,
    };
    console.log(`通过  ${scenarioLabel}｜console error/warning/pageerror 0/0/0`
      + `｜scrollWidth/innerWidth ${report.scrollWidth}/${report.innerWidth}`
      + `｜第1题 top/bottom ${report.firstTop}/${report.firstBottom}`
      + `｜c_39 bottom ${report.commentaryBottom}`
      + `｜第2题 top/bottom ${report.secondTop}/${report.secondBottom}`
      + `｜elementFromPoint option=${report.optionHit} submit=${report.submitHit}`
      + `｜第1题答案保持=${report.firstAnswerUnchanged}`);
    return report;
  } catch (error) {
    const diagnostic = await state().catch(() => null);
    throw new Error(`${scenarioLabel}：${error.message}\n页面快照：${JSON.stringify(diagnostic)}`
      + `\n控制台诊断：${JSON.stringify(diagnostics)}\n接口命中：${JSON.stringify(fixture.hits)}`, {cause: error});
  } finally {
    browser.onEvent = null;
    try { await browser.call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
  }
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  const waiting = browser.exitCode === null && !browser.signalCode ? once(browser, 'close') : null;
  const signalGroup = () => {
    try { process.kill(-browser.pid, 'SIGKILL'); }
    catch {
      try { browser.kill('SIGKILL'); } catch (_) {}
    }
  };
  try {
    if (browser.exitCode === null && !browser.signalCode) {
      try { process.kill(-browser.pid, 'SIGTERM'); } catch (_) {}
      if (waiting) await Promise.race([waiting, pause(2000)]);
    }
    if (browser.exitCode === null && !browser.signalCode) signalGroup();
    if (waiting) await Promise.race([waiting, pause(2000)]);
  } finally {
    if (browser.exitCode === null && !browser.signalCode) signalGroup();
  }
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少真实静态产物 static/' + name);
  }
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, {recursive: true});
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-questions-multi-round-'));
  let browser;
  let timer;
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
    const call = connect(browser, message => browser.onEvent?.(message, message.sessionId));
    browser.call = call;
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    const reports = [];
    for (const viewport of VIEWPORTS) {
      for (const variant of VARIANTS) reports.push(await verifyScenario(browser, origin, fixture, viewport, variant));
    }
    // 人工目视汇总：正常轨迹代表每端最终布局；异常变体的通过结果已逐条输出。
    for (const viewport of VIEWPORTS) {
      const normal = reports.find(report => report.viewport.slug === viewport.slug && report.variant === 'no-tool-id');
      const stale = reports.find(report => report.viewport.slug === viewport.slug && report.variant === 'stale-old-tool-id');
      assert.ok(normal && stale, viewport.label + '：缺少变体测试报告');
      assert.equal(stale.consoleErrors + stale.consoleWarnings + stale.pageErrors, 0, viewport.label + '：异常变体存在控制台问题');
      assert.ok(stale.scrollWidth <= stale.innerWidth, viewport.label + '：异常变体存在横向溢出');
      assert.equal(stale.optionHit && stale.submitHit && stale.firstAnswerUnchanged, true, viewport.label + '：异常变体未全部通过');
      console.log(`四端汇总  ${viewport.label} ${viewport.width}×${viewport.height}`
        + `｜两变体通过｜console error/warning/pageerror 0/0/0`
        + `｜scrollWidth/innerWidth ${normal.scrollWidth}/${normal.innerWidth}`
        + `｜第1题 top/bottom ${normal.firstTop}/${normal.firstBottom}（原位偏移 ${normal.firstBodyOffset} → ${normal.completedFirstBodyOffset}）`
        + `｜c_39 bottom ${normal.commentaryBottom}`
        + `｜第2题 top/bottom ${normal.secondTop}/${normal.secondBottom}`
        + `｜elementFromPoint option=${normal.optionHit}@${normal.optionPoint.x.toFixed(1)},${normal.optionPoint.y.toFixed(1)}`
        + ` submit=${normal.submitHit}@${normal.submitPoint.x.toFixed(1)},${normal.submitPoint.y.toFixed(1)}`
        + `｜第1题答案保持=${normal.firstAnswerUnchanged}`
        + (normal.screenshot ? `｜截图 ${normal.screenshot}` : ''));
    }
    console.log('同一流式消息两轮提问四端真实 Chromium 回归全部通过（含异常旧 tool_id 变体）');
  } finally {
    const cleanupErrors = [];
    const cleanup = async (label, action) => {
      try { await action(); } catch (error) { cleanupErrors.push(new Error(label + '：' + (error.stack || error), {cause: error})); }
    };
    await cleanup('清除测试超时定时器', () => { if (timer) clearTimeout(timer); });
    await cleanup('关闭 Chromium 进程组', () => stopBrowser(browser));
    await cleanup('关闭 HTTP/WebSocket 测试服务', () => fixture.close());
    await cleanup('删除临时浏览器目录', () => fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}));
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, '多轮提问测试资源清理失败');
  }
}

// 给完整四端测试设置内部上限；超时仍会进入 finally 关闭浏览器与服务，不依赖外层强杀。
const originalMain = main;
main = async () => {
  let timer;
  try {
    return await Promise.race([
      originalMain(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('多轮提问浏览器测试总超时（110 秒）')), 110000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
