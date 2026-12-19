'use strict';

// 侧边分支提问 + 附件专项回归：直接服务并加载正式 static/index.html/app.js/app.css。
// 仅使用 Node 内置模块、本地 HTTP/WS 夹具与 Chromium CDP，不启动后端服务。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || path.join(ROOT, 'bin/chromium');
const SHOT_DIR = path.resolve(process.env.BRANCH_QA_SHOT_DIR || '/tmp/crewdeck-branch-qa-final');
const MAIN_ID = 'a1b2c3d4e5f6';
const BRANCH_ID = 'b2c3d4e5f6a1';
const OTHER_BRANCH_ID = 'c3d4e5f6a1b2';
const SHARED_QUESTION_ID = 'same-question-main-and-branch';
const FOLLOWUP_QUESTION_ID = 'branch-followup-question';
const SKIP_QUESTION_ID = 'branch-skip-question';
const NORMAL_QUESTION_ID = 'branch-normal-question';
const EXPIRED_QUESTION_ID = 'branch-expired-question';
const RETRY_QUESTION_ID = 'branch-retry-question';
const NETWORK_QUESTION_ID = 'branch-network-question';
const VIEWPORTS = [
  {name: 'desktop-1440x900', width: 1440, height: 900, hasTouch: false, deviceScaleFactor: 1},
  {name: 'ipad-landscape-1024x768', width: 1024, height: 768, hasTouch: true, deviceScaleFactor: 2},
  {name: 'ipad-portrait-768x1024', width: 768, height: 1024, hasTouch: true, deviceScaleFactor: 2},
  {name: 'mobile-390x844', width: 390, height: 844, hasTouch: true, deviceScaleFactor: 2},
];
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};
const clone = value => JSON.parse(JSON.stringify(value));
const flush = () => pause(40);

function makeThread(id, parent_thread_id = null) {
  return {
    id, parent_thread_id, title: parent_thread_id ? '侧边对话专项验收' : '主对话专项验收',
    workspace_dir: path.join(ROOT, 'workspaces/default'), pinned: 0, running: 0,
    compacting: false, queued_count: 0, unread_done: 0, last_status: 'done',
    last_msg_id: parent_thread_id ? 20 : 8, created_at: 1796801900, updated_at: 1796803000,
    preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
    preferred_exit: 'auto', permission_mode: 'plan', supports_steer: false, running_input_mode: 'queue',
  };
}

function pendingQuestion(id = SHARED_QUESTION_ID, messageId = 20, extra = {}) {
  return {
    id, message_id: messageId, mode: 'live', title: '请确认分支执行范围',
    source: 'subagent', source_run_id: 'run-branch-qa', source_label: '代码审查子代理',
    questions: [
      {id: `${id}-scope`, question: '选择执行范围', input_kind: 'choice', multi_select: false, required: true,
        options: [{value: 'small', label: '小范围'}, {value: 'full', label: '全范围'}]},
      {id: `${id}-note`, question: '补充执行说明', input_kind: 'text', required: false,
        options: [], placeholder: '填写补充说明'},
    ],
    ...extra,
  };
}

function mainMessages(pending = null) {
  const assistant = {id: 8, thread_id: MAIN_ID, role: 'assistant', engine: 'codex', status: pending ? 'awaiting_input' : 'done',
    content: pending ? '主对话正在等待回答' : '主对话原始回答', thinking: '', tool_events: [], created_at: 1796801920,
    awaiting_input: Boolean(pending), pending_question: pending};
  return [
    {id: 7, thread_id: MAIN_ID, role: 'user', content: '主对话原始问题', status: 'done', created_at: 1796801910},
    assistant,
  ];
}

function branchMessages(threadId = BRANCH_ID, pending = null, inherited = true) {
  const rows = inherited ? [{id: 7, thread_id: MAIN_ID, role: 'user', inherited: 1, content: '继承的主对话原文', status: 'done'}] : [];
  rows.push({id: 20, thread_id: threadId, role: 'assistant', engine: 'codex', status: pending ? 'awaiting_input' : 'done',
    content: pending ? '分支正在等待回答' : '分支原始回复', thinking: '', tool_events: [], created_at: 1796801930,
    awaiting_input: Boolean(pending), pending_question: pending});
  return rows;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(raw, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!boundary) return null;
  const marker = '--' + (boundary[1] || boundary[2]);
  const parts = raw.toString('utf8').split(marker);
  let payload = null;
  const files = [];
  for (const part of parts) {
    if (!part || part === '--\r\n' || part.startsWith('--')) continue;
    const split = part.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const headers = part.slice(0, split);
    const value = part.slice(split + 4).replace(/\r\n$/, '');
    const name = /name="([^"]+)"/i.exec(headers)?.[1];
    const filename = /filename="([^"]*)"/i.exec(headers)?.[1];
    if (name === 'payload') payload = JSON.parse(value);
    if (name === 'files') files.push({name: filename, content: value});
  }
  return {payload, files};
}

function websocketFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  assert.ok(body.length < 65536, 'WebSocket 夹具消息过长');
  const header = Buffer.alloc(body.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (body.length < 126) header[1] = body.length;
  else { header[1] = 126; header.writeUInt16BE(body.length, 2); }
  return Buffer.concat([header, body]);
}

function fixtureServer() {
  const sockets = new Set();
  const requests = [];
  const httpRequests = [];
  const hits = {forks: 0, snapshots: 0, branchSends: 0, mainSends: 0};
  let nextMessageId = 30;
  let forkIds = [BRANCH_ID, OTHER_BRANCH_ID, BRANCH_ID, OTHER_BRANCH_ID, OTHER_BRANCH_ID, BRANCH_ID];
  let state;

  const reset = () => {
    state = {
      main: makeThread(MAIN_ID),
      branch: {...makeThread(BRANCH_ID, MAIN_ID), awaiting_input: false, pending_question: null},
      other: {...makeThread(OTHER_BRANCH_ID, MAIN_ID), awaiting_input: false, pending_question: null},
      mainMessages: mainMessages(),
      branchMessages: branchMessages(),
      otherMessages: branchMessages(OTHER_BRANCH_ID, null, false),
      questionPlans: [],
      sendPlans: [],
    };
    requests.length = 0;
    httpRequests.length = 0;
    Object.keys(hits).forEach(key => { hits[key] = 0; });
    forkIds = [BRANCH_ID, OTHER_BRANCH_ID, BRANCH_ID, OTHER_BRANCH_ID, OTHER_BRANCH_ID, BRANCH_ID];
    nextMessageId = 30;
  };
  reset();

  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const detail = (thread, messages) => ({thread: clone(thread), messages: clone(messages), has_more_messages: false,
    queued_prompts: [], version: 'branch-question-attachments-ui-v1'});
  const threadById = id => id === MAIN_ID ? state.main : id === BRANCH_ID ? state.branch : id === OTHER_BRANCH_ID ? state.other : null;
  const messagesById = id => id === MAIN_ID ? state.mainMessages : id === BRANCH_ID ? state.branchMessages : state.otherMessages;

  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    httpRequests.push({method: req.method, path: pathname});
    if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/api/bootstrap') return json(res, {
      threads: [makeThread(MAIN_ID)], workspaces: [{path: path.join(ROOT, 'workspaces/default'), name: 'default'}],
      engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
      exits: [], context_windows: {}, engine_accounts: {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
      gateway_bindings: {}, thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
      ui_prefs: {thinking_display: 'auto', auto_translate_thinking: false}, custom_providers: [],
      native_orchestrator: {}, model_pricing: {},
    });
    if (pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [makeThread(MAIN_ID)]});
    const forkMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages\/(\d+)\/fork$/);
    if (forkMatch && req.method === 'POST') {
      assert.equal(forkMatch[1], MAIN_ID);
      assert.equal(Number(forkMatch[2]), 7);
      const id = forkIds.shift() || BRANCH_ID;
      hits.forks++;
      requests.push({kind: 'fork', method: req.method, path: pathname, threadId: id});
      return json(res, {thread: clone(threadById(id))});
    }
    const detailMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (detailMatch && req.method === 'GET') {
      const id = decodeURIComponent(detailMatch[1]);
      return json(res, detail(threadById(id) || makeThread(id), messagesById(id)));
    }
    const sendMatch = pathname.match(/^\/api\/threads\/([^/]+)\/(send|send-with-files)$/);
    if (sendMatch && req.method === 'POST') {
      const id = decodeURIComponent(sendMatch[1]), kind = sendMatch[2];
      const raw = await readBody(req);
      const multipart = kind === 'send-with-files' ? parseMultipart(raw, req.headers['content-type']) : null;
      const payload = multipart ? multipart.payload : JSON.parse(raw.toString('utf8') || '{}');
      const record = {kind: 'send', method: req.method, path: pathname, threadId: id, upload: kind,
        contentType: req.headers['content-type'] || '', payload, files: multipart?.files || []};
      requests.push(record);
      if (id === MAIN_ID) hits.mainSends++; else hits.branchSends++;
      const plan = state.sendPlans.shift();
      if (plan?.network) { req.socket.destroy(); return; }
      if (plan?.status) return json(res, {detail: plan.detail || '发送失败'}, plan.status);
      const user = {id: nextMessageId++, thread_id: id, role: 'user', content: payload.text || '附件消息',
        status: 'done', attachments: (multipart?.files || []).map(file => ({name: file.name}))};
      if (payload.mode === 'steer') {
        return json(res, {instruction: {id: `instruction-${nextMessageId}`, thread_id: id, message_id: 20, status: 'waiting', text: payload.text}});
      }
      if (payload.mode === 'queue') {
        const thread = {...threadById(id), running: true, queued_count: 1,
          queued_turns: [{id: `queued-${nextMessageId}`, text: payload.text, status: 'queued'}]};
        Object.assign(threadById(id), thread);
        return json(res, {queued: true, thread});
      }
      const assistant = {id: nextMessageId++, thread_id: id, role: 'assistant', engine: 'codex', status: 'streaming',
        content: '', thinking: '', tool_events: []};
      const targetMessages = messagesById(id);
      targetMessages.push(user, assistant);
      const thread = {...threadById(id), running: true, last_msg_id: assistant.id};
      Object.assign(threadById(id), thread);
      return json(res, {thread, user_message: user, assistant_message: assistant, interrupted: payload.mode === 'interrupt'});
    }
    const questionMatch = pathname.match(/^\/api\/threads\/([^/]+)\/question-response$/);
    if (questionMatch && req.method === 'POST') {
      const id = decodeURIComponent(questionMatch[1]);
      const raw = await readBody(req), payload = JSON.parse(raw.toString('utf8') || '{}');
      const record = {kind: 'question', method: req.method, path: pathname, threadId: id, payload};
      requests.push(record);
      const plan = state.questionPlans.shift() || {};
      if (plan.network) { req.socket.destroy(); return; }
      if (plan.status === 409) {
        const thread = threadById(id);
        const pending = thread.pending_question;
        thread.awaiting_input = false;
        thread.pending_question = null;
        thread.pending_question_count = 0;
        thread.pending_question_mode = '';
        const owner = messagesById(id).find(msg => msg.id === 20);
        if (owner && pending) {
          owner.awaiting_input = false;
          owner.pending_question = null;
          owner.pending_question_count = 0;
          owner.status = 'done';
          owner.question_resolution = {question_id: pending.id, action: 'expired', title: pending.title, questions: pending.questions, answers: {}};
        }
      }
      if (plan.status) return json(res, {detail: plan.detail || '提问状态冲突'}, plan.status);
      const thread = threadById(id);
      const oldPending = thread.pending_question;
      thread.awaiting_input = false;
      thread.pending_question = null;
      thread.pending_question_count = 0;
      thread.pending_question_mode = '';
      if (oldPending) {
        const owner = messagesById(id).find(msg => String(msg.id) === String(oldPending.message_id));
        if (owner) {
          owner.awaiting_input = false;
          owner.pending_question = null;
          owner.pending_question_count = 0;
          owner.question_resolution = {question_id: oldPending.id, action: payload.action === 'skip' ? 'skip' : 'answer',
            title: oldPending.title, questions: oldPending.questions, answers: payload.answers || {}, answered_at: 1796803100};
          owner.tool_events = [...(owner.tool_events || []), {id: `tool-${oldPending.id}`, name: 'ask_question', kind: 'question',
            status: 'done', question_id: oldPending.id, question_resolution: owner.question_resolution}];
        }
      }
      if (plan.mode === 'followup') {
        thread.running = true;
        return json(res, {mode: 'followup', started: true, thread, summary: '已提交追问，分支继续执行'});
      }
      return json(res, {thread, summary: payload.action === 'skip' ? '已跳过提问' : '已提交回答，继续执行中…'});
    }
    if (pathname.startsWith('/api/')) return json(res, {});
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store'}).end('');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(STATIC_DIR, relative);
    if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
    fs.readFile(file, (error, bytes) => {
      if (error) return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store'}).end(bytes);
    });
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const match = new URL(req.url, 'http://127.0.0.1').pathname.match(/^\/ws\/threads\/([^/]+)$/);
    socket.threadId = match ? decodeURIComponent(match[1]) : '';
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    hits.snapshots++;
    const thread = threadById(socket.threadId);
    if (thread) socket.write(websocketFrame({type: 'snapshot', thread: clone(thread), messages: clone(messagesById(socket.threadId))}));
  });

  return {
    server, requests, httpRequests, hits, reset,
    get state() { return state; },
    setMainPending(pending) {
      state.main.awaiting_input = Boolean(pending);
      state.main.pending_question = pending;
      state.mainMessages = mainMessages(pending);
    },
    setBranchPending(id, pending, threadId = BRANCH_ID) {
      const key = threadId === BRANCH_ID ? 'branch' : 'other';
      state[key].awaiting_input = Boolean(pending);
      state[key].pending_question = pending;
      state[key].pending_question_count = pending?.questions?.length || 0;
      state[key].pending_question_mode = pending?.mode || '';
      const keyMessages = threadId === BRANCH_ID ? 'branchMessages' : 'otherMessages';
      const owner = state[keyMessages].find(msg => msg.id === 20);
      if (owner) {
        owner.awaiting_input = Boolean(pending);
        owner.pending_question = pending;
        owner.status = pending ? 'awaiting_input' : 'done';
      }
    },
    expireBranchPending(pendingId, threadId = BRANCH_ID) {
      const key = threadId === BRANCH_ID ? 'branch' : 'other';
      const pending = state[key].pending_question;
      state[key].awaiting_input = false;
      state[key].pending_question = null;
      state[key].pending_question_count = 0;
      state[key].pending_question_mode = '';
      const owner = state[threadId === BRANCH_ID ? 'branchMessages' : 'otherMessages'].find(msg => msg.id === 20);
      if (owner && pending && String(pending.id) === String(pendingId)) {
        owner.awaiting_input = false;
        owner.pending_question = null;
        owner.status = 'done';
        owner.question_resolution = {question_id: pending.id, action: 'expired', title: pending.title, questions: pending.questions, answers: {}};
      }
    },
    send(threadId, event) {
      const frame = websocketFrame({thread_id: threadId, ...event});
      for (const socket of sockets) if (socket.threadId === threadId && !socket.destroyed) socket.write(frame);
    },
    socketCount(threadId) { return [...sockets].filter(socket => socket.threadId === threadId && !socket.destroyed).length; },
    close() {
      return new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.close(resolve);
        server.closeAllConnections?.();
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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(probe, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(50);
  }
  throw new Error('等待超时：' + label);
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  const waiting = browser.exitCode === null && !browser.signalCode ? once(browser, 'close') : null;
  try { process.kill(-browser.pid, 'SIGKILL'); }
  catch { try { browser.kill('SIGKILL'); } catch (_) {} }
  if (waiting) await Promise.race([waiting, pause(3000)]);
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少 static/' + name);
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-question-attachments-ui-'));
  const fixture = fixtureServer();
  let browser = null;
  const screenshots = [];
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(CHROMIUM, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
    ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true});
    await once(browser, 'spawn');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    let eventHandler = () => {};
    const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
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
      const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
      if (exceptionDetails) throw new Error((exceptionDetails.exception?.description || exceptionDetails.text) + '\n表达式：' + expression);
      return result.value;
    };
    const click = selector => evaluate(`(() => { const node=document.querySelector(${JSON.stringify(selector)}); if(!node) throw new Error('missing ${selector}'); node.click(); return true; })()`);
    const waitSelector = (selector, present = true) => until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)})) === ${present}`), `${present ? '出现' : '消失'} ${selector}`);
    const waitRequest = (kind, after = 0) => until(() => fixture.requests.slice(after).find(item => item.kind === kind), `${kind} 请求`);
    const pageState = () => evaluate(`(() => {
      const activeThreadId = new URL(location.href).searchParams.get('thread') || '';
      return {
      activeThreadId,
      activeThread: activeThreadId,
      mainIds: [...new Set([...document.querySelectorAll('#chatStream [data-msg-id]')].map(node => node.dataset.msgId))],
      mainText: document.querySelector('#chatStream')?.textContent || '',
      mainPending: document.querySelector('#chatStream .inline-question-card.is-pending')?.dataset.inlineQuestionId || '',
      mainDraft: document.querySelector('#promptInput')?.value || '',
      branchInput: document.querySelector('#branchInput')?.value || '',
      branchPending: document.querySelector('#branchLog .inline-question-card.is-pending')?.dataset.inlineQuestionId || '',
      branchFiles: [...document.querySelectorAll('#branchFiles .branch-file-chip')].map(node => node.textContent),
      mainFiles: [...document.querySelectorAll('#attachmentList .attachment-file')].map(node => node.textContent),
      sidebarAwaiting: Boolean(document.querySelector('[data-tid="${BRANCH_ID}"].is-awaiting-row')),
      rootScrollWidth: document.documentElement.scrollWidth,
      innerWidth,
      paneScrollWidth: document.querySelector('#branchPane')?.scrollWidth || 0,
      paneClientWidth: document.querySelector('#branchPane')?.clientWidth || 0,
    }; })()`);
    const draft = (threadId, questionId = SHARED_QUESTION_ID) => evaluate(`window.TailAIInteractiveQuestions.getDraft(${JSON.stringify(questionId)}, ${JSON.stringify(threadId)})`);
    const choose = (selector, optionIndex = 0) => evaluate(`(() => { const node=document.querySelector(${JSON.stringify(selector)}); if(!node) throw new Error('missing ${selector}'); node.click(); return true; })()`);
    const fillEditor = (selector, value) => evaluate(`(() => { const node=document.querySelector(${JSON.stringify(selector)}); if(!node) throw new Error('missing ${selector}'); node.value=${JSON.stringify(value)}; node.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
    const branchCard = id => `#branchLog .inline-question-card[data-inline-question-id="${id}"]`;
    const mainCard = id => `#chatStream .inline-question-card[data-inline-question-id="${id}"]`;
    const revealBranchAnswered = async () => evaluate(`(() => { const details=document.querySelector('#branchLog article[data-msg-id="20"] details.codex-worklog'); if(details && !details.open) details.querySelector('summary').click(); return Boolean(details); })()`);
    const assertMainIsolated = async before => {
      const current = await pageState();
      assert.equal(current.activeThreadId, before.activeThreadId, '分支操作不得切换主线 activeThreadId');
      assert.equal(current.activeThread, before.activeThread, '分支操作不得替换主线 activeThread');
      assert.deepEqual(current.mainIds, before.mainIds, '分支操作不得改写主线消息');
      assert.equal(current.mainText, before.mainText, '分支操作不得污染主线正文');
      assert.equal(current.mainPending, before.mainPending, '分支操作不得清除主线待回答状态');
      assert.equal(current.mainDraft, before.mainDraft, '分支操作不得覆盖主线输入草稿');
      assert.equal(fixture.socketCount(MAIN_ID), before.mainSockets, '分支操作不得重连或替换主线 WS');
      assert.equal(fixture.requests.some(item => item.threadId === MAIN_ID && ['send', 'question'].includes(item.kind)), false, '分支请求不得命中主线 threadId');
    };
    const branchLayout = () => evaluate(`(() => {
      const pane=document.querySelector('#branchPane'),handle=document.querySelector('#branchResizer'),box=pane.getBoundingClientRect(),hb=handle.getBoundingClientRect();
      const x=hb.left+hb.width/2,y=hb.top+Math.min(80,hb.height/2),hit=document.elementFromPoint(x,y);
      const root=document.documentElement;
      return {width:box.width,mainWidth:document.querySelector('#mainStage').getBoundingClientRect().width,
        rootScrollWidth:root.scrollWidth,innerWidth,paneScrollWidth:pane.scrollWidth,paneClientWidth:pane.clientWidth,
        handleLeft:hb.left,paneLeft:box.left,protrusion:box.left-hb.left,handleWidth:hb.width,display:getComputedStyle(handle).display,
        hit:Boolean(hit&&handle.contains(hit)),opacity:getComputedStyle(handle,'::before').opacity,
        ariaNow:Number(handle.getAttribute('aria-valuenow')),ariaMin:Number(handle.getAttribute('aria-valuemin')),ariaMax:Number(handle.getAttribute('aria-valuemax')),
        resizing:root.classList.contains('is-branch-resizing')&&handle.classList.contains('is-resizing'),
        inline:root.style.getPropertyValue('--branch-pane-width'),saved:localStorage.getItem('crewdeck.branchPaneWidth.v1')};
    })()`);
    const dragBranchHandle = async (delta, inspectDuring = false) => {
      const before=await branchLayout();
      const x=before.handleLeft+before.handleWidth/2,y=before.paneLeft+0;
      const startX=Math.round(x),startY=Math.max(1,Math.round(await evaluate(`document.querySelector('#branchResizer').getBoundingClientRect().top+50`)));
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:startX,y:startY,pointerType:'mouse'});
      await dev('Input.dispatchMouseEvent',{type:'mousePressed',x:startX,y:startY,button:'left',buttons:1,clickCount:1,pointerType:'mouse'});
      const during=await branchLayout();
      assert.equal(during.resizing,true,'拖拽中应标记根节点与分隔柄');
      const endX=Math.max(-500,Math.min(before.innerWidth+500,startX-delta));
      for(let step=1;step<=6;step++)await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:Math.round(startX+(endX-startX)*step/6),y:startY,button:'left',buttons:1,pointerType:'mouse'});
      if(inspectDuring){
        const moving=await branchLayout();
        assert.equal(moving.inline!==before.inline,true,'拖拽中应实时写入内联宽度');
        assert.equal(moving.resizing,true,'移动中仍应保持拖拽状态');
      }
      await dev('Input.dispatchMouseEvent',{type:'mouseReleased',x:endX,y:startY,button:'left',buttons:0,clickCount:1,pointerType:'mouse'});
      await flush();
      const after=await branchLayout();
      assert.equal(after.resizing,false,'松手后应清理拖拽状态');
      assert.equal(Number(after.saved),Math.round(after.width),'松手应持久化最终宽度');
      assert.equal(after.ariaNow,Math.round(after.width),'aria-valuenow 应同步实际宽度');
      assert.ok(after.rootScrollWidth<=after.innerWidth,'拖拽不得造成页面横向溢出');
      assert.ok(after.paneScrollWidth<=after.paneClientWidth+1,'拖拽不得造成分支面板横向溢出');
      return {before,after};
    };
    const pressBranchKey = async (key, modifiers = 0) => {
      await evaluate(`document.querySelector('#branchResizer').focus();window.__qaBranchKeys=[];document.addEventListener('keydown',e=>window.__qaBranchKeys.push({key:e.key,shift:e.shiftKey,target:e.target.id,prevented:e.defaultPrevented}),true);document.addEventListener('keydown',e=>window.__qaBranchKeys.push({key:e.key,bubble:true,prevented:e.defaultPrevented}));`);
      const virtualKey={ArrowLeft:37,ArrowRight:39,Enter:13}[key];
      await dev('Input.dispatchKeyEvent',{type:'keyDown',key,code:key,windowsVirtualKeyCode:virtualKey,nativeVirtualKeyCode:virtualKey,modifiers});
      await dev('Input.dispatchKeyEvent',{type:'keyUp',key,code:key,windowsVirtualKeyCode:virtualKey,nativeVirtualKeyCode:virtualKey,modifiers});
      await flush();
    };
    const keyLog = () => evaluate('window.__qaBranchKeys');
    const openApp = async (viewport = VIEWPORTS[0]) => {
      await dev('Emulation.setDeviceMetricsOverride', {width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor, mobile: viewport.hasTouch});
      await dev('Emulation.setTouchEmulationEnabled', {enabled: viewport.hasTouch, ...(viewport.hasTouch ? {maxTouchPoints: 5} : {})});
      await dev('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await dev('Page.navigate', {url: `${origin}/?thread=${MAIN_ID}`});
      await until(() => evaluate(`document.readyState === 'complete' && document.querySelector('[data-fork="7"]') !== null && document.querySelector('#lockOverlay')?.hidden === true`), '主对话就绪');
      await evaluate('document.fonts.ready.then(() => true)');
    };
    const openBranch = async () => {
      await click('[data-fork="7"]');
      await until(() => evaluate(`!document.querySelector('#branchPane')?.hidden && !document.querySelector('#branchSend')?.disabled`), '分支 snapshot 就绪');
    };
    const sendBranchQuestion = async id => {
      await waitSelector(branchCard(id));
      await waitRequest('question', fixture.requests.length);
    };
    const addBranchFile = async (name, content = 'branch-file', type = 'text/plain') => evaluate(`(() => {
      const transfer=new DataTransfer();
      transfer.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}, {type:${JSON.stringify(type)}}));
      const input=document.querySelector('#branchFileInput'); input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true})); return true;
    })()`);
    const addMainFile = async (name) => evaluate(`(() => {
      const transfer=new DataTransfer(); transfer.items.add(new File(['main-file'], ${JSON.stringify(name)}, {type:'text/plain'}));
      const input=document.querySelector('#attachmentPicker'); input.files=transfer.files; input.dispatchEvent(new Event('change',{bubbles:true})); return true;
    })()`);
    const dragFile = async (target, name) => evaluate(`(() => {
      const transfer=new DataTransfer(); transfer.items.add(new File(['drop-file'], ${JSON.stringify(name)}, {type:'text/plain'}));
      const node=document.querySelector(${JSON.stringify(target)}); const event=new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer});
      node.dispatchEvent(event); return event.defaultPrevented;
    })()`);

    try {
      await dev('Page.enable');
      await dev('Runtime.enable');
      await dev('Network.enable');
      await dev('Network.setBypassServiceWorker', {bypass: true});
      await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
      await dev('Page.addScriptToEvaluateOnNewDocument', {source: `try {
        localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped',at:Date.now()}));
        window.__qaObjectUrls={created:0,revoked:[]};
        window.__qaFailNextQuestionFetch=false;
        const nativeFetch=window.fetch.bind(window);
        window.fetch=(...args)=>{ if(window.__qaFailNextQuestionFetch && String(args[0]).includes('/question-response')){ window.__qaFailNextQuestionFetch=false; return Promise.reject(new TypeError('Failed to fetch')); } return nativeFetch(...args); };
        const create=URL.createObjectURL.bind(URL), revoke=URL.revokeObjectURL.bind(URL);
        URL.createObjectURL=(value)=>{window.__qaObjectUrls.created++; return create(value);};
        URL.revokeObjectURL=(value)=>{window.__qaObjectUrls.revoked.push(String(value)); return revoke(value);};
      } catch (_) {}`});

      // 场景 1/2：同题草稿隔离、两题提交、followup、普通提交与跳过均只写分支。
      fixture.setMainPending(pendingQuestion(SHARED_QUESTION_ID, 8));
      await openApp();
      await waitSelector(mainCard(SHARED_QUESTION_ID));
      await openBranch();
      let mainBefore = {...await pageState(), mainSockets: fixture.socketCount(MAIN_ID)};
      fixture.setBranchPending(BRANCH_ID, pendingQuestion());
      fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: true, pending_question: pendingQuestion(), event: 'opened'});
      await waitSelector(branchCard(SHARED_QUESTION_ID));
      assert.match(await evaluate(`document.querySelector(${JSON.stringify(branchCard(SHARED_QUESTION_ID))}).textContent`), /小范围/);
      assert.match(await evaluate(`document.querySelector(${JSON.stringify(branchCard(SHARED_QUESTION_ID))}).textContent`), /全范围/);
      await choose(`${mainCard(SHARED_QUESTION_ID)} [data-option-index="0"]`);
      await choose(`${branchCard(SHARED_QUESTION_ID)} [data-option-index="1"]`);
      await choose(`${mainCard(SHARED_QUESTION_ID)} [data-step="1"]`);
      await choose(`${branchCard(SHARED_QUESTION_ID)} [data-step="1"]`);
      await fillEditor(`${mainCard(SHARED_QUESTION_ID)} .iq-editor`, '主线补充');
      await fillEditor(`${branchCard(SHARED_QUESTION_ID)} .iq-editor`, '分支补充');
      assert.deepEqual((await draft(MAIN_ID)).answers[`${SHARED_QUESTION_ID}-scope`].selected, ['small']);
      assert.deepEqual((await draft(BRANCH_ID)).answers[`${SHARED_QUESTION_ID}-scope`].selected, ['full']);
      assert.equal((await draft(MAIN_ID)).answers[`${SHARED_QUESTION_ID}-note`].other_text, '主线补充');
      assert.equal((await draft(BRANCH_ID)).answers[`${SHARED_QUESTION_ID}-note`].other_text, '分支补充');
      mainBefore = {...await pageState(), mainSockets: fixture.socketCount(MAIN_ID)};
      const beforeSubmit = fixture.requests.length;
      await click(`${branchCard(SHARED_QUESTION_ID)} [data-action="submit"]`);
      const submitted = await waitRequest('question', beforeSubmit);
      assert.equal(submitted.threadId, BRANCH_ID);
      assert.equal(submitted.path, `/api/threads/${BRANCH_ID}/question-response`);
      assert.deepEqual(submitted.payload.answers[`${SHARED_QUESTION_ID}-scope`].selected, ['full']);
      assert.equal(submitted.payload.answers[`${SHARED_QUESTION_ID}-note`].other_text, '分支补充');
      await waitSelector(branchCard(SHARED_QUESTION_ID) + '.is-pending', false);
      await revealBranchAnswered();
      await waitSelector(branchCard(SHARED_QUESTION_ID) + '.is-answered');
      await until(async () => !(await pageState()).sidebarAwaiting, '分支侧栏待回答清除');
      await assertMainIsolated(mainBefore);

      for (const item of [
        {id: FOLLOWUP_QUESTION_ID, mode: 'followup', action: 'submit'},
        {id: NORMAL_QUESTION_ID, mode: 'live', action: 'submit'},
        {id: SKIP_QUESTION_ID, mode: 'live', action: 'skip'},
      ]) {
        const pending = pendingQuestion(item.id, 20, {mode: item.mode});
        fixture.setBranchPending(BRANCH_ID, pending);
        if (item.mode === 'followup') fixture.state.questionPlans.push({mode: 'followup'});
        fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: true, pending_question: pending, event: 'opened'});
        await waitSelector(branchCard(item.id));
        if (item.action === 'submit') await choose(`${branchCard(item.id)} [data-option-index="0"]`);
        const before = fixture.requests.length;
        await click(`${branchCard(item.id)} [data-action="${item.action}"]`);
        const request = await waitRequest('question', before);
        assert.equal(request.threadId, BRANCH_ID, `${item.id} 必须提交到分支`);
        assert.equal(request.path, `/api/threads/${BRANCH_ID}/question-response`);
        assert.equal(request.payload.action, item.action);
        await waitSelector(branchCard(item.id) + '.is-pending', false);
        await revealBranchAnswered();
        await waitSelector(branchCard(item.id) + '.is-answered');
        await assertMainIsolated(mainBefore);
      }
      assert.equal(fixture.requests.filter(item => item.kind === 'question' && item.threadId === MAIN_ID).length, 0);
      console.log('ok - 场景 1/2：同题草稿隔离、两题提交、followup/普通提交/跳过与主线隔离');

      // 场景 3：运行中 turn_question opened/cancelled 实时渲染与侧栏收敛。
      fixture.state.branch.running = true;
      fixture.send(BRANCH_ID, {type: 'thread_state', thread: clone(fixture.state.branch)});
      const livePending = pendingQuestion('branch-ws-live', 20);
      fixture.setBranchPending(BRANCH_ID, livePending);
      fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: true, pending_question: livePending, event: 'opened'});
      await waitSelector(branchCard('branch-ws-live'));
      assert.match(await evaluate(`document.querySelector(${JSON.stringify(branchCard('branch-ws-live'))}).textContent`), /小范围/);
      assert.match(await evaluate(`document.querySelector(${JSON.stringify(branchCard('branch-ws-live'))}).textContent`), /全范围/);
      assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(branchCard('branch-ws-live') + ' [data-step]')}).length`), 2);
      await until(async () => (await pageState()).sidebarAwaiting, 'WS opened 同步侧栏待回答');
      fixture.setBranchPending(BRANCH_ID, null);
      fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: false, pending_question: null, event: 'cancelled'});
      await waitSelector(branchCard('branch-ws-live') + '.is-pending', false);
      await revealBranchAnswered();
      await waitSelector('#branchLog .inline-question-card.is-answered');
      await until(async () => !(await pageState()).sidebarAwaiting, 'WS cancelled 清除侧栏待回答');
      await assertMainIsolated(mainBefore);
      console.log('ok - 场景 3：分支 WS turn_question opened/cancelled 实时渲染与收敛');

      // 场景 4：真实 409 刷新收敛并保留草稿；500/网络异常保持可重试。
      fixture.state.branch.running = false;
      fixture.send(BRANCH_ID, {type: 'thread_state', thread: clone(fixture.state.branch)});
      const expired = pendingQuestion(EXPIRED_QUESTION_ID);
      fixture.setBranchPending(BRANCH_ID, expired);
      fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: true, pending_question: expired, event: 'opened'});
      await waitSelector(branchCard(EXPIRED_QUESTION_ID));
      await choose(`${branchCard(EXPIRED_QUESTION_ID)} [data-option-index="1"]`);
      await choose(`${branchCard(EXPIRED_QUESTION_ID)} [data-step="1"]`);
      await fillEditor(`${branchCard(EXPIRED_QUESTION_ID)} .iq-editor`, '409 保留草稿');
      fixture.state.questionPlans.push({status: 409, detail: '提问已过期或已处理'});
      const expireBefore = fixture.requests.length;
      await click(`${branchCard(EXPIRED_QUESTION_ID)} [data-action="submit"]`);
      await waitRequest('question', expireBefore);
      await waitSelector(branchCard(EXPIRED_QUESTION_ID) + '.is-expired');
      assert.match(await evaluate(`document.querySelector(${JSON.stringify(branchCard(EXPIRED_QUESTION_ID))}).textContent`), /全范围/);
      assert.match(await evaluate(`document.querySelector(${JSON.stringify(branchCard(EXPIRED_QUESTION_ID))}).textContent`), /409 保留草稿/);
      assert.deepEqual((await draft(BRANCH_ID, EXPIRED_QUESTION_ID)).answers[`${EXPIRED_QUESTION_ID}-scope`].selected, ['full']);
      await until(async () => !(await pageState()).sidebarAwaiting, '409 刷新后侧栏收敛');
      await assertMainIsolated(mainBefore);

      for (const failure of [{status: 500, detail: '分支服务暂时不可用'}, {network: true}]) {
        const id = failure.network ? NETWORK_QUESTION_ID : RETRY_QUESTION_ID;
        const pending = pendingQuestion(id);
        fixture.setBranchPending(BRANCH_ID, pending);
        fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: true, pending_question: pending, event: 'opened'});
        await waitSelector(branchCard(id));
        await choose(`${branchCard(id)} [data-option-index="0"]`);
        await choose(`${branchCard(id)} [data-step="1"]`);
        await fillEditor(`${branchCard(id)} .iq-editor`, `${id} 草稿`);
        if (failure.network) await evaluate('window.__qaFailNextQuestionFetch=true');
        else fixture.state.questionPlans.push(failure);
        const before = fixture.requests.length;
        await click(`${branchCard(id)} [data-action="submit"]`);
        if (!failure.network) await waitRequest('question', before);
        await until(async () => {
          const feedback = await evaluate(`document.querySelector(${JSON.stringify(branchCard(id))})?.querySelector('.iq-feedback')?.textContent || ''`);
          return /失败/.test(feedback) && !(await evaluate(`document.querySelector(${JSON.stringify(branchCard(id))})?.querySelector('[data-action="submit"]')?.disabled`));
        }, `${id} 失败后可重试`);
        assert.equal((await draft(BRANCH_ID, id)).answers[`${id}-note`].other_text, `${id} 草稿`);
        assert.deepEqual((await draft(BRANCH_ID, id)).answers[`${id}-scope`].selected, ['small']);
        const retryBefore = fixture.requests.length;
        await click(`${branchCard(id)} [data-action="submit"]`);
        const retry = await waitRequest('question', retryBefore);
        assert.equal(retry.threadId, BRANCH_ID);
        await waitSelector(branchCard(id) + '.is-pending', false);
        await revealBranchAnswered();
        await waitSelector(branchCard(id) + '.is-answered');
        await assertMainIsolated(mainBefore);
      }
      console.log('ok - 场景 4：409 收敛保留草稿、500/网络异常可重试且草稿不丢');

      // 场景 5：粘贴、选文件、拖拽分流、ObjectURL 释放与分支草稿持久化。
      fixture.state.branch.awaiting_input = false;
      fixture.state.branch.pending_question = null;
      fixture.state.branch.running = false;
      await evaluate(`document.querySelector('#branchInput').value='分支 A 文本草稿'; document.querySelector('#promptInput').value='主线文本草稿';`);
      const pasteResult = await evaluate(`(() => {
        const transfer=new DataTransfer();
        transfer.items.add(new File(['png-bytes'], '', {type:'image/png'}));
        transfer.items.add(new File(['txt-bytes'], 'paste-note.txt', {type:'text/plain'}));
        const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:transfer});
        document.querySelector('#branchInput').dispatchEvent(event);
        return {prevented:event.defaultPrevented,names:[...document.querySelectorAll('#branchFiles .attachment-name')].map(node=>node.textContent)};
      })()`);
      assert.equal(pasteResult.prevented, true);
      assert.ok(pasteResult.names.some(name => /^pasted-image-.*\.png$/.test(name)), '截图粘贴应自动命名');
      assert.ok(pasteResult.names.includes('paste-note.txt'));
      const textPastePrevented = await evaluate(`(() => {
        const transfer=new DataTransfer(); transfer.setData('text/plain','纯文本粘贴');
        const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:transfer});
        document.querySelector('#branchInput').dispatchEvent(event); return event.defaultPrevented;
      })()`);
      assert.equal(textPastePrevented, false, '纯文本粘贴不得拦截');
      await addBranchFile('selected-note.txt');
      await addBranchFile('selected-image.png', 'image-bytes', 'image/png');
      await waitSelector('#branchFiles img.file-preview');
      assert.ok((await pageState()).branchFiles.some(text => text.includes('selected-note.txt')));
      assert.equal((await pageState()).mainFiles.length, 0, '分支选文件不得污染主线附件');
      const urlsBefore = await evaluate('window.__qaObjectUrls');
      assert.ok(urlsBefore.created >= 2, '图片预览应创建 ObjectURL');
      await click('#branchFiles .branch-file-chip:last-child .branch-file-remove');
      await flush();
      const urlsAfter = await evaluate('window.__qaObjectUrls');
      assert.equal(urlsAfter.revoked.length, urlsBefore.revoked.length + 1, '删除附件应释放 ObjectURL');

      await dragFile('#branchPane', 'branch-drop.txt');
      await until(async () => (await pageState()).branchFiles.some(text => text.includes('branch-drop.txt')), '分支拖拽入队');
      assert.equal((await pageState()).mainFiles.length, 0, '向分支拖拽不得进入主线 files');
      await dragFile('#chatStream', 'main-drop.txt');
      await until(async () => (await pageState()).mainFiles.some(text => text.includes('main-drop.txt')), '主区域拖拽进入主线');
      const branchCountAfterMainDrop = (await pageState()).branchFiles.length;
      assert.equal(branchCountAfterMainDrop, 4, '主区域拖拽不得增加分支附件');

      await evaluate(`document.querySelector('#branchInput').value='分支 A 独立草稿'`);
      await click('[data-fork="7"]');
      await until(() => evaluate(`document.querySelector('#branchTitle')?.textContent === '侧边对话专项验收' && window.TailAIBranchView.getOpenThreadId() === '${OTHER_BRANCH_ID}'`), '切换到分支 B');
      await evaluate(`document.querySelector('#branchInput').value='分支 B 独立草稿'`);
      await addBranchFile('branch-b.txt');
      await click('[data-fork="7"]');
      await until(() => evaluate(`window.TailAIBranchView.getOpenThreadId() === '${BRANCH_ID}'`), '切回分支 A');
      assert.equal((await pageState()).branchInput, '分支 A 独立草稿');
      assert.ok((await pageState()).branchFiles.some(text => text.includes('branch-drop.txt')), '切回分支 A 应恢复附件');
      await click('#branchClose');
      assert.equal(await evaluate(`document.querySelector('#branchPane').hidden`), true);
      await click('[data-fork="7"]');
      await until(() => evaluate(`window.TailAIBranchView.getOpenThreadId() === '${OTHER_BRANCH_ID}'`), '关闭后打开分支 B');
      assert.equal((await pageState()).branchInput, '分支 B 独立草稿');
      assert.ok((await pageState()).branchFiles.some(text => text.includes('branch-b.txt')));
      await click('#branchClose');
      await click('[data-fork="7"]');
      await until(() => evaluate(`window.TailAIBranchView.getOpenThreadId() === '${OTHER_BRANCH_ID}'`), '关闭后重新打开分支 B');
      assert.equal((await pageState()).branchInput, '分支 B 独立草稿');
      assert.ok((await pageState()).branchFiles.some(text => text.includes('branch-b.txt')), '关闭再打开同一分支应恢复附件');
      assert.equal((await pageState()).mainDraft, '主线文本草稿');
      await assertMainIsolated({...mainBefore, mainDraft: '主线文本草稿'});
      console.log('ok - 场景 5：粘贴/选文件/拖拽分流/ObjectURL 释放/分支附件草稿隔离');

      // 场景 6：纯附件、四模式 multipart、无附件 JSON 与失败恢复。
      fixture.state.branch.running = false;
      fixture.send(BRANCH_ID, {type: 'thread_state', thread: clone(fixture.state.branch)});
      // 回到分支 A，确保发送路径使用明确的 branch id。
      await click('[data-fork="7"]');
      await until(() => evaluate(`window.TailAIBranchView.getOpenThreadId() === '${BRANCH_ID}'`), '切回分支 A 发送');
      await evaluate(`(() => { let button; while((button=document.querySelector('#branchFiles .branch-file-remove'))) button.click(); })()`);
      // 纯附件发送：text 为空仍走 multipart。
      await evaluate(`document.querySelector('#branchInput').value=''`);
      await addBranchFile('attachment-only.txt');
      const attachmentOnlyBefore = fixture.requests.length;
      const attachmentOnlySnapshots = fixture.hits.snapshots;
      await click('#branchSend');
      const attachmentOnly = await waitRequest('send', attachmentOnlyBefore);
      assert.equal(attachmentOnly.path, `/api/threads/${BRANCH_ID}/send-with-files`);
      assert.equal(attachmentOnly.payload.text, '');
      assert.deepEqual(attachmentOnly.files.map(file => file.name), ['attachment-only.txt']);
      await until(() => evaluate(`document.querySelectorAll('#branchFiles .branch-file-chip').length === 0`), '纯附件发送后清空');
      await until(() => fixture.hits.snapshots > attachmentOnlySnapshots, '纯附件发送后的分支重连快照');
      for (const mode of ['start', 'queue', 'steer', 'interrupt']) {
        fixture.state.branch.running = mode !== 'start';
        fixture.state.branch.active_turn_id = mode === 'start' ? null : 20;
        fixture.state.branch.supports_steer = mode === 'steer';
        fixture.state.branch.running_input_mode = mode === 'interrupt' ? 'interrupt' : 'queue';
        fixture.send(BRANCH_ID, {type: 'thread_state', thread: clone(fixture.state.branch)});
        await evaluate(`document.querySelector('#branchInput').value=${JSON.stringify('附件模式-' + mode)}`);
        await addBranchFile(`mode-${mode}.txt`);
        const before = fixture.requests.length;
        const snapshotsBefore = fixture.hits.snapshots;
        if (mode === 'queue') await click('#branchQueue'); else await click('#branchSend');
        const request = await waitRequest('send', before);
        assert.equal(request.threadId, BRANCH_ID);
        assert.equal(request.path, `/api/threads/${BRANCH_ID}/send-with-files`);
        assert.match(request.contentType, /^multipart\/form-data; boundary=/);
        assert.equal(request.payload.mode, mode);
        assert.equal(request.payload.text, '附件模式-' + mode);
        assert.deepEqual(request.files.map(file => file.name), [`mode-${mode}.txt`]);
        await until(() => evaluate(`document.querySelector('#branchInput').value === '' && document.querySelectorAll('#branchFiles .branch-file-chip').length === 0`), `${mode} 发送后清空`);
        if (mode === 'start' || mode === 'interrupt') await until(() => fixture.hits.snapshots > snapshotsBefore, `${mode} 发送后的分支重连快照`);
      }
      // 无附件走 /send JSON。
      fixture.state.branch.running = false;
      fixture.send(BRANCH_ID, {type: 'thread_state', thread: clone(fixture.state.branch)});
      await evaluate(`document.querySelector('#branchInput').value='无附件 JSON'`);
      const jsonBefore = fixture.requests.length;
      await click('#branchSend');
      const jsonRequest = await waitRequest('send', jsonBefore);
      assert.equal(jsonRequest.path, `/api/threads/${BRANCH_ID}/send`);
      assert.equal(jsonRequest.contentType, 'application/json');
      assert.equal(jsonRequest.payload.mode, 'start');
      await until(() => evaluate(`document.querySelector('#branchInput').value === ''`), 'JSON 发送后清空');

      // 发送 500：完整保留文本和附件，随后可重试。
      fixture.state.sendPlans.push({status: 500, detail: '模拟上传失败'});
      await evaluate(`document.querySelector('#branchInput').value='失败恢复草稿'`);
      await addBranchFile('retry-upload.txt');
      const failedBefore = fixture.requests.length;
      await click('#branchSend');
      const failedRequest = await waitRequest('send', failedBefore);
      assert.equal(failedRequest.upload, 'send-with-files');
      await until(() => evaluate(`document.querySelector('#branchInput').value === '失败恢复草稿' && [...document.querySelectorAll('#branchFiles .attachment-name')].some(node=>node.textContent==='retry-upload.txt') && !document.querySelector('#branchSend').disabled`), '发送失败后草稿附件保留且可重试');
      const retryBefore = fixture.requests.length;
      await click('#branchSend');
      const retried = await waitRequest('send', retryBefore);
      assert.equal(retried.payload.text, '失败恢复草稿');
      assert.deepEqual(retried.files.map(file => file.name), ['retry-upload.txt']);
      await until(() => evaluate(`document.querySelector('#branchInput').value === '' && document.querySelectorAll('#branchFiles .branch-file-chip').length === 0`), '失败重试成功后清空');
      await assertMainIsolated({...mainBefore, mainDraft: '主线文本草稿'});
      console.log('ok - 场景 6：纯附件/四模式 multipart/无附件 JSON/失败恢复');

      // 场景 7：分隔柄 Pointer 拖拽、动态边界、持久化、窗口缩放与键盘/双击恢复。
      fixture.reset();
      await openApp(VIEWPORTS[0]);
      await openBranch();
      let geometry=await branchLayout();
      assert.equal(geometry.display,'block');
      assert.ok(geometry.protrusion<=3&&geometry.protrusion>=2,'分隔柄向左仅探出 2–3px（含 1px 边界）');
      assert.equal(geometry.handleWidth,10,'分隔柄总热区宽度为 10px');
      assert.equal(geometry.hit,true,'分隔柄热区应可命中');
      assert.equal(Number(geometry.opacity),0,'静止时细线透明无视觉噪音');
      const normalSelection=await evaluate(`getComputedStyle(document.querySelector('#branchTitle')).userSelect`);
      assert.notEqual(normalSelection,'none','正常状态不得全局禁用文本选择');
      const branchCss=fs.readFileSync(path.join(STATIC_DIR,'app.css'),'utf8');
      assert.match(branchCss,/@media\(hover:hover\) and \(pointer:fine\)\{\.branch-resizer:hover::before,\.branch-resizer:focus-visible::before,\.branch-resizer\.is-resizing::before\{opacity:\.72;transform:scaleX\(1\)\}\}/,'精细指针 hover/聚焦/拖拽态应显示主题细线');
      const moved=await dragBranchHandle(96,true);
      assert.equal(Math.round(moved.after.width),Math.round(moved.before.width+96),'向左拖拽应等量变宽');
      assert.ok(Math.abs(moved.after.mainWidth-(moved.before.mainWidth-96))<1,'主对话区应同步让位');
      const widened=await dragBranchHandle(-48);
      assert.equal(Math.round(widened.after.width),Math.round(widened.before.width-48),'向右拖拽应等量变窄');
      const persisted=Math.round(widened.after.width);
      await openApp(VIEWPORTS[0]);
      await openBranch();
      assert.equal(Math.round((await branchLayout()).width),persisted,'重新加载并打开分支应恢复持久化宽度');
      const maximum=await dragBranchHandle(5000);
      assert.equal(maximum.after.width,maximum.after.ariaMax,'拖至极右应钳制到动态最大值');
      const sidebarWidth=await evaluate(`document.querySelector('#sidebar').getBoundingClientRect().width`);
      assert.equal(maximum.after.ariaMax,Math.min(Math.floor(1440*.72),Math.max(320,1440-sidebarWidth-360)));
      assert.ok(maximum.after.mainWidth>=360,'最大宽度仍须保留主对话至少 360px');
      const minimum=await dragBranchHandle(-5000);
      assert.equal(minimum.after.width,300,'拖至极左应钳制到最小 300px');
      assert.ok(minimum.after.mainWidth>=360,'最小宽度不得破坏主对话安全宽度');
      await openApp(VIEWPORTS[0]);
      await openBranch();
      const resizedForPersistence=await dragBranchHandle(200);
      assert.equal(Math.round(resizedForPersistence.after.width),500,'打开分支后应恢复上次最小边界值并允许拖宽');
      await dev('Emulation.setDeviceMetricsOverride',{width:1024,height:768,deviceScaleFactor:2,mobile:true});
      await dev('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
      await until(async()=> (await branchLayout()).width===500,'缩至 iPad 横屏应保持自定义宽度');
      await dev('Emulation.setDeviceMetricsOverride',{width:700,height:900,deviceScaleFactor:1,mobile:true});
      await until(async()=> (await branchLayout()).width===500,'窗口变窄后抽屉宽度应保持 500px');
      await dev('Emulation.setDeviceMetricsOverride',{width:620,height:900,deviceScaleFactor:1,mobile:true});
      await until(async()=> (await branchLayout()).width===500,'窄抽屉应不超过视口可用宽度');
      await dev('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
      await until(async()=> (await branchLayout()).display==='none','手机窄屏应隐藏分隔柄');
      await dev('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
      await dev('Emulation.setTouchEmulationEnabled',{enabled:false});
      await dev('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await until(async()=> Math.round((await branchLayout()).width)===500,'恢复桌面宽度后应重新应用并 clamp 已保存宽度');
      await click('#branchResizer');
      const beforeArrow=await branchLayout();
      await pressBranchKey('ArrowLeft');
      const afterArrow=await branchLayout();
      assert.equal(Math.round(afterArrow.width),Math.round(beforeArrow.width+24),'ArrowLeft 应变宽 24px '+JSON.stringify({afterArrow,keys:await keyLog()}));
      await pressBranchKey('ArrowRight',8);
      assert.equal(Math.round((await branchLayout()).width),Math.round(beforeArrow.width-40),'Shift+ArrowRight 应变窄 64px '+JSON.stringify(await keyLog()));
      assert.equal(Number((await branchLayout()).saved),460,'键盘调宽也应持久化');
      await evaluate(`document.querySelector('#branchResizer').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
      const reset=await branchLayout();
      assert.equal(reset.inline,'','双击应清除内联宽度变量');
      assert.equal(reset.saved,null,'双击应清除持久化宽度');
      assert.match(await evaluate(`document.querySelector('#uxToast').textContent`),/已恢复默认宽度/);
      const beforeEnter=await dragBranchHandle(40);
      await pressBranchKey('Enter');
      assert.equal((await branchLayout()).inline,'','Enter 应恢复默认宽度');
      assert.equal((await branchLayout()).saved,null,'Enter 应清除持久化宽度');
      assert.deepEqual(errors,[],'拖拽/边界/恢复过程不得产生控制台错误');
      console.log('ok - 场景 7：Pointer 拖拽/动态 clamp/持久化/缩放/键盘/双击恢复与滚动条安全热区');

      // 四端实测：问题 + 附件预览同屏，检查横向溢出与关键元素遮挡并保存截图。
      for (const viewport of VIEWPORTS) {
        fixture.reset();
        fixture.setMainPending(pendingQuestion(SHARED_QUESTION_ID, 8));
        await openApp(viewport);
        await openBranch();
        const pending = pendingQuestion('viewport-question');
        fixture.setBranchPending(BRANCH_ID, pending);
        fixture.send(BRANCH_ID, {type: 'turn_question', awaiting_input: true, pending_question: pending, event: 'opened'});
        await waitSelector(branchCard('viewport-question'));
        await addBranchFile('viewport-image.png', 'image-bytes', 'image/png');
        await waitSelector('#branchFiles img.file-preview');
        await pause(150);
        if(viewport.name==='desktop-1440x900'){
          const resized=await dragBranchHandle(120,true);
          assert.ok(resized.after.mainWidth>=360,'桌面拉宽后主对话仍须保留安全宽度');
          const file=path.join(SHOT_DIR,'desktop-resized-1440x900.png');
          const {data}=await dev('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
          fs.writeFileSync(file,Buffer.from(data,'base64'));screenshots.push(file);
          await evaluate(`document.querySelector('#branchResizer').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
          await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:10,y:10,pointerType:'mouse'});
          await flush();
        }
        const layout = await evaluate(`(() => {
          const measure=(selector)=>{const node=document.querySelector(selector); if(!node) return null; node.scrollIntoView({block:'center',inline:'nearest'}); const box=node.getBoundingClientRect(); const x=box.x+box.width/2,y=box.y+box.height/2; const hit=x>=0&&y>=0&&x<innerWidth&&y<innerHeight?document.elementFromPoint(x,y):null; return {width:box.width,height:box.height,left:box.left,right:box.right,hit:Boolean(hit&&node.contains(hit))};};
          return {rootScrollWidth:document.documentElement.scrollWidth,innerWidth,paneScrollWidth:document.querySelector('#branchPane').scrollWidth,paneClientWidth:document.querySelector('#branchPane').clientWidth,
            input:measure('#branchInput'),send:measure('#branchSend'),attach:measure('#branchAttachBtn'),question:measure('#branchLog .inline-question-card.is-pending'),preview:measure('#branchFiles img.file-preview')};
        })()`);
        assert.ok(layout.rootScrollWidth <= layout.innerWidth, `${viewport.name} 页面横向溢出`);
        assert.ok(layout.paneScrollWidth <= layout.paneClientWidth + 1, `${viewport.name} 分支面板横向溢出`);
        for (const key of ['input', 'send', 'attach', 'question', 'preview']) {
          assert.ok(layout[key] && layout[key].width > 0 && layout[key].height > 0, `${viewport.name} ${key} 无可见尺寸`);
          assert.equal(layout[key].hit, true, `${viewport.name} ${key} 中心点被遮挡`);
        }
        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        const file = path.join(SHOT_DIR, viewport.name + '.png');
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        screenshots.push(file);
        console.log(`ok - 四端 ${viewport.name}：无横向溢出、提问/附件/输入/发送无遮挡`);
      }
      // 明暗主题均使用同一主题强调色，额外留档桌面暗色验收截图。
      await openApp(VIEWPORTS[0]);
      await openBranch();
      await evaluate(`localStorage.setItem('tailai_theme','dark');location.reload()`);
      await until(()=>evaluate(`document.readyState==='complete'&&document.querySelector('[data-fork="7"]')!==null`),'暗色主题重载');
      await openBranch();
      const dark=await evaluate(`(()=>{const h=document.querySelector('#branchResizer');return {theme:document.documentElement.dataset.theme,accent:getComputedStyle(h,'::before').backgroundColor,background:getComputedStyle(document.querySelector('#branchPane')).backgroundColor};})()`);
      assert.equal(dark.theme,'dark');
      assert.notEqual(dark.accent,'rgba(0, 0, 0, 0)');
      assert.notEqual(dark.accent,dark.background);
      const darkFile=path.join(SHOT_DIR,'desktop-dark-1440x900.png');
      const {data:darkData}=await dev('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
      fs.writeFileSync(darkFile,Buffer.from(darkData,'base64'));screenshots.push(darkFile);
      assert.deepEqual(errors, [], 'console.error / pageerror 必须为空');
      console.log(`BRANCH_QUESTION_AND_ATTACHMENTS_UI_OK (7 scenarios, ${screenshots.length} screenshots)`);
    } finally {
      eventHandler = () => {};
      try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
    }
  } finally {
    try { await stopBrowser(browser); } catch (_) {}
    try { await fixture.close(); } catch (_) {}
    try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}); } catch (_) {}
    if (browser?.pid) {
      try {
        const ps = execFileSync('ps', ['-eo', 'pid=,args='], {encoding: 'utf8'});
        const orphans = ps.split('\n').filter(line => line.includes('--user-data-dir=' + profile)).map(line => Number(line.trim().split(/\s+/)[0])).filter(Boolean);
        for (const pid of orphans) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
      } catch (_) {}
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
