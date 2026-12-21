'use strict';

// 待回答卡片 + 文件胶囊持续心跳防闪烁四端真实浏览器验收。
// 仅使用 Node 内置模块、本地 HTTP/WebSocket 夹具与正式 static 产物；所有句柄在 finally 中清理。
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
const CHROMIUM = process.env.CHROMIUM_BIN || '/data/apps/crewdeck-hub/bin/chromium';
const SHOT_DIR = path.resolve((process.env.SCREENSHOT_DIR || '').trim()
  || path.join(ROOT, 'backups/inline-flicker-fix-20261218/qa'));
const THREAD_ID = 'a1b2c3d4e5f6';
const ASSISTANT_ID = 2;
const QUESTION_ID = 'iq-heartbeat-file-chip';
const QUESTION_TOOL_ID = 'tool-heartbeat-question';
const FILE_PATH = '/data/apps/crewdeck-hub/workspaces/default/clash_fronting.py';
const OTHER_TEXT = '需要保留回滚方案，并补充中文审计日志。';
const HEARTBEAT_COUNT = 12;
const HEARTBEAT_INTERVAL_MS = 800;
const VIEWPORTS = [
  {name: 'desktop-1440x900', width: 1440, height: 900, hasTouch: false, deviceScaleFactor: 1},
  {name: 'ipad-landscape-1024x768', width: 1024, height: 768, hasTouch: true, deviceScaleFactor: 2},
  {name: 'ipad-portrait-768x1024', width: 768, height: 1024, hasTouch: true, deviceScaleFactor: 2},
  {name: 'mobile-390x844', width: 390, height: 844, hasTouch: true, deviceScaleFactor: 2},
];
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};
const clone = value => JSON.parse(JSON.stringify(value));

const PENDING = {
  id: QUESTION_ID,
  message_id: ASSISTANT_ID,
  tool_id: QUESTION_TOOL_ID,
  mode: 'live',
  title: '请确认这次修改的三个关键选择',
  questions: [
    {
      id: 'q-strategy', question: '选择发布策略', input_kind: 'choice', multi_select: false, required: true,
      options: [
        {value: 'stable', label: '稳定方案', description: '保留现有行为并补齐回归'},
        {value: 'canary', label: '灰度方案', description: '先向少量会话开放'},
        {value: 'preview', label: '预览方案', description: '仅在预览环境启用'},
      ],
    },
    {
      id: 'q-scope', question: '选择修改范围', input_kind: 'choice', multi_select: false, required: true,
      options: [
        {value: 'frontend', label: '仅前端'},
        {value: 'frontend-tests', label: '前端与回归测试'},
        {value: 'full-check', label: '全量检查'},
      ],
    },
    {
      id: 'q-confirm', question: '是否确认继续执行？', input_kind: 'choice', multi_select: false, required: true,
      options: [
        {value: 'confirm', label: '确认继续'},
        {value: 'pause', label: '暂时暂停'},
        {value: 'cancel', label: '取消本轮'},
      ],
    },
  ],
};

function makeThread() {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: THREAD_ID, title: '红框闪烁与中文输入验收', workspace_dir: path.join(ROOT, 'workspaces/default'),
    pinned: 0, running: 1, compacting: false, queued_count: 0, unread_done: 0,
    last_status: 'running', last_msg_id: ASSISTANT_ID, last_started_at: now - 30, last_done_at: null,
    created_at: now - 60, updated_at: now, preferred_engine: 'codex', preferred_model: 'gpt-5-codex',
    preferred_effort: 'medium', preferred_exit: 'auto', permission_mode: 'auto', active_turn_id: ASSISTANT_ID,
    awaiting_input: true, pending_question: clone(PENDING), pending_question_count: 3, pending_question_mode: 'live',
  };
}

function questionTool() {
  const detail = JSON.stringify({title: PENDING.title, questions: PENDING.questions});
  return {
    id: QUESTION_TOOL_ID, question_id: QUESTION_ID, tool: 'ask_question', name: 'ask_question', kind: 'question',
    status: 'running', input: detail, detail,
  };
}

function initialTrace() {
  return [
    {id: 'think-heartbeat', kind: 'thinking', text: '先核对文件位置与调用链，再确认发布策略。', ts_ms: 10, duration_ms: 1200},
    {
      id: 'commentary-file-chip', kind: 'commentary', ts_ms: 20,
      text: `已定位到 [clash_fronting.py](file://${FILE_PATH}#L100-L101)，正在核对这段调用顺序。`,
    },
    {
      id: 'trace-heartbeat-question', kind: 'question', question_id: QUESTION_ID, tool_id: QUESTION_TOOL_ID,
      title: PENDING.title, questions: clone(PENDING.questions), status: 'running', ts_ms: 30,
    },
  ];
}

function makeMessages() {
  const now = Math.floor(Date.now() / 1000);
  return [
    {id: 1, thread_id: THREAD_ID, role: 'user', engine: 'codex', model: 'gpt-5-codex',
      content: '检查红框闪烁和中文输入，确认后继续。', status: 'done', created_at: now - 20},
    {
      id: ASSISTANT_ID, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      content: '正在核对修改范围。', status: 'streaming', thinking: '', tool_events: [questionTool()],
      stage_metrics: {current_phase: 'thinking', thinking_ms: 1200, trace_stream: initialTrace()},
      created_at: now - 10,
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
  const frames = [];
  let thread = makeThread();
  let messages = makeMessages();
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false, task_popup_notify: false, browser_notify: false};
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const detail = () => ({thread: clone(thread), messages: clone(messages), has_more_messages: false,
    queued_prompts: [], version: 'inline-question-heartbeat-flicker-v1'});
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    httpRequests.push({method: req.method, path: pathname});
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store',
    }).end('');
    if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/api/bootstrap') return json(res, {
      threads: [clone(thread)], workspaces: [{path: path.join(ROOT, 'workspaces/default'), name: 'default'}],
      engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
      exits: [], context_windows: {},
      engine_accounts: {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
      gateway_bindings: {}, thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
      ui_prefs: {...prefs}, custom_providers: [], native_orchestrator: {}, model_pricing: {},
    });
    if (pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [clone(thread)]});
    if (pathname === `/api/threads/${THREAD_ID}` && req.method === 'GET') return json(res, detail());
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        if (body && typeof body === 'object') Object.assign(prefs, body);
        return json(res, {ok: true, ui_prefs: prefs});
      }
      return json(res, {ui_prefs: prefs});
    }
    if (pathname.startsWith('/api/')) return json(res, {});
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(STATIC_DIR, relative);
    if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
    fs.readFile(file, (error, bytes) => {
      if (error) return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store'}).end(bytes);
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
  });
  return {
    server, requests, httpRequests, frames,
    reset() {
      thread = makeThread(); messages = makeMessages(); requests.length = 0; httpRequests.length = 0; frames.length = 0;
    },
    threadSocketCount(threadId) {
      return [...sockets].filter(socket => socket.threadId === threadId && !socket.destroyed).length;
    },
    pushThreadEvent(threadId, event) {
      frames.push({threadId, type: event.type, keys: Object.keys(event).sort()});
      const frame = websocketFrame(event);
      let sent = 0;
      for (const socket of sockets) {
        if (socket.threadId !== threadId || socket.destroyed || !socket.writable) continue;
        socket.write(frame); sent += 1;
      }
      return sent;
    },
    openSocketCount() { return sockets.size; },
    close() {
      return new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.close(() => resolve());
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
      clearTimeout(timer); pending.delete(id);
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
    await pause(40);
  }
  throw new Error('等待超时：' + label);
}

function stableClickPoint(selector) {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function centerHit(selector) {
  const node = document.querySelector(selector);
  if (!node) return {selector, found: false, hit: false};
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return {selector, found: true, hit: Boolean(box.width && box.height && hit && node.contains(hit)),
    x, y, hitTag: hit?.tagName || null, hitId: hit?.id || null};
}

function installProbe() {
  const card = document.querySelector('.inline-question-card.is-pending');
  const editor = card?.querySelector('.iq-editor');
  const chip = card?.closest('details.codex-worklog')?.querySelector('.md-file-chip');
  const question = card?.querySelector('.iq-question');
  if (!card || !editor || !chip || !question) throw new Error('验收探针缺少 card/editor/chip/question 节点');
  const state = {
    refs: {card, editor, chip, question},
    animations: [], chipAnimations: [], questionAnimations: [],
    mutations: {cardClass: 0, chipClass: 0, cardChildLists: 0, chipChildLists: 0,
      cardReplacements: 0, editorReplacements: 0, chipReplacements: 0, chipPopAdds: 0},
    focus: {violations: 0, samples: 0, lastActiveTag: '', events: []},
  };
  window.__inlineHeartbeatQa = state;
  const animationHandler = event => {
    const item = {target: event.target?.className || '', animationName: event.animationName || '', at: performance.now()};
    state.animations.push(item);
  };
  card.addEventListener('animationstart', animationHandler, true);
  chip.addEventListener('animationstart', event => {
    if (event.target === chip) state.chipAnimations.push({animationName: event.animationName || '', at: performance.now()});
  });
  question.addEventListener('animationstart', event => {
    if (event.target === question) state.questionAnimations.push({animationName: event.animationName || '', at: performance.now()});
  });
  const countReplacement = (records, node, key) => {
    for (const record of records) {
      if ([...(record.addedNodes || []), ...(record.removedNodes || [])].some(item => item === node || item?.contains?.(node))) {
        state.mutations[key] += 1;
      }
    }
  };
  const cardObserver = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' && record.attributeName === 'class') state.mutations.cardClass += 1;
      if (record.type === 'childList') {
        state.mutations.cardChildLists += 1;
        countReplacement([record], editor, 'editorReplacements');
        countReplacement([record], chip, 'chipReplacements');
      }
    }
  });
  cardObserver.observe(card, {subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true});
  const chipObserver = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' && record.attributeName === 'class') {
        state.mutations.chipClass += 1;
        const previous = new Set(String(record.oldValue || '').split(/\s+/).filter(Boolean));
        if (chip.classList.contains('mc-chip-pop') && !previous.has('mc-chip-pop')) state.mutations.chipPopAdds += 1;
      }
      if (record.type === 'childList') state.mutations.chipChildLists += 1;
    }
  });
  chipObserver.observe(chip, {subtree: true, childList: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true});
  const parentObserver = new MutationObserver(records => countReplacement(records, card, 'cardReplacements'));
  parentObserver.observe(card.parentNode, {childList: true});
  const focusSample = () => {
    state.focus.samples += 1;
    if (document.activeElement !== editor) {
      state.focus.violations += 1;
      state.focus.lastActiveTag = document.activeElement?.tagName || '';
    }
  };
  state.focus.timer = setInterval(focusSample, 20);
  document.addEventListener('focusin', event => {
    if (event.target !== editor) state.focus.events.push({type: 'focusin', tag: event.target?.tagName || '', at: performance.now()});
  }, true);
  document.addEventListener('focusout', event => {
    if (event.target === editor) state.focus.events.push({type: 'focusout', tag: event.target?.tagName || '', at: performance.now()});
  }, true);
  return true;
}

function probeMetrics() {
  const state = window.__inlineHeartbeatQa;
  return {
    focus: {violations: state.focus.violations, samples: state.focus.samples,
      lastActiveTag: state.focus.lastActiveTag, events: state.focus.events},
    mutations: {...state.mutations},
    animations: state.animations, chipAnimations: state.chipAnimations, questionAnimations: state.questionAnimations,
  };
}

function probeSnapshot() {
  const state = window.__inlineHeartbeatQa;
  const refs = state.refs;
  const card = document.querySelector('.inline-question-card.is-pending');
  const editor = card?.querySelector('.iq-editor');
  const chip = card?.closest('details.codex-worklog')?.querySelector('.md-file-chip');
  const det = card?.closest('details.codex-worklog');
  return {
    sameCardNode: card === refs.card,
    sameEditorNode: editor === refs.editor,
    sameChipNode: chip === refs.chip && Boolean(chip.isConnected),
    focusInEditor: document.activeElement === refs.editor,
    value: refs.editor.value,
    selectionStart: refs.editor.selectionStart,
    selectionEnd: refs.editor.selectionEnd,
    chipClass: chip.className,
    questionClass: refs.question.className,
    worklogOpen: Boolean(det?.open),
    newCommentaryVisible: Boolean(det?.textContent?.includes('补充核对完成')),
    toolStepCount: det?.querySelectorAll('.worklog-step.is-tool-seg').length || 0,
  };
}

async function verify(browser, origin, fixture, report) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  try {
    for (const viewport of VIEWPORTS) {
      fixture.reset();
      const {name, width, height, hasTouch, deviceScaleFactor} = viewport;
      const errors = [], consoleErrors = [], pageErrors = [];
      const item = {...viewport, status: 'running', consoleErrors: [], pageErrors: [], errors: [],
        screenshots: {}, cleanup: {contextDisposed: false}};
      report.viewports.push(item);
      let browserContextId = null;
      let sessionId = null;
      try {
        ({browserContextId} = await call('Target.createBrowserContext'));
        const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
        ({sessionId} = await call('Target.attachToTarget', {targetId, flatten: true}));
        const dev = (method, params = {}) => call(method, params, sessionId);
        eventHandler = (message, eventSessionId) => {
          if (eventSessionId && eventSessionId !== sessionId) return;
          if (message.method === 'Runtime.exceptionThrown') {
            const detail = message.params.exceptionDetails;
            const error = detail.exception?.description || detail.text || '未知页面异常';
            errors.push(error); pageErrors.push(error);
          } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
            const error = message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' ');
            errors.push(error); consoleErrors.push(error);
          }
        };
        const evaluate = async expression => {
          const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
          return result.value;
        };
        const dispatchClick = async point => {
          if (hasTouch) {
            await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
            await pause(40);
            await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
          } else {
            await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
            await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
            await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
          }
        };
        const click = async selector => {
          let previous = null;
          const point = await until(async () => {
            const current = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)})`);
            if (!current) { previous = null; return null; }
            const settled = previous && Math.abs(previous.x - current.x) < 1 && Math.abs(previous.y - current.y) < 1;
            previous = current;
            return settled ? current : null;
          }, '稳定可点击 ' + selector);
          await dispatchClick(point);
        };
        const snapshot = () => evaluate(`(${probeSnapshot})()`);

        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor, mobile: hasTouch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: hasTouch, maxTouchPoints: hasTouch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: 'light'},
          {name: 'prefers-reduced-motion', value: 'no-preference'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `try {
          localStorage.setItem('tailai_theme', 'light');
          localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({task_popup_notify: false, browser_notify: false}));
        } catch (_) {}`});
        await dev('Page.navigate', {url: `${origin}/?thread=${THREAD_ID}&viewport=${name}`});
        await until(() => evaluate(`document.readyState === 'complete'
          && window.TailAIInteractiveQuestions?.__interactiveQuestionsReady === true
          && document.querySelector('.inline-question-card.is-pending .iq-editor') !== null
          && document.querySelector('.inline-question-card.is-pending')?.closest('details.codex-worklog')?.querySelector('.md-file-chip') !== null`),
        '正式产物首屏与待回答卡片/文件胶囊就绪');
        await evaluate('document.fonts.ready.then(() => true)');
        await until(() => fixture.threadSocketCount(THREAD_ID) > 0, '会话 WebSocket 已连接');

        const initialAt = Date.now();
        await until(async () => {
          if (Date.now() - initialAt < 500) return false;
          return evaluate(`(() => {
            const card=document.querySelector('.inline-question-card.is-pending');
            const chip=card?.closest('details.codex-worklog')?.querySelector('.md-file-chip');
            return Boolean(card && chip && !chip.classList.contains('mc-chip-pop') && !chip.classList.contains('mc-card-in'));
          })()`);
        }, '文件胶囊初始入场动画自动清理', 3000);
        const initialAnimationCleanupMs = Date.now() - initialAt;
        const initial = await evaluate(`(() => {
          const card=document.querySelector('.inline-question-card.is-pending');
          const worklog=card?.closest('details.codex-worklog');
          const chip=worklog?.querySelector('.md-file-chip');
          return {
            cardCount: document.querySelectorAll('.inline-question-card.is-pending').length,
            worklogOpen: Boolean(worklog?.open), optionCount: card?.querySelectorAll('.iq-option').length || 0,
            optionMode: card?.querySelector('.iq-option')?.dataset.mode || '',
            chipText: (chip?.textContent || '').replace(/\\s+/g, ' ').trim(),
            chipClass: chip?.className || '', hasSkip: Boolean(card?.querySelector('[data-action="skip"]')),
            hasSubmit: Boolean(card?.querySelector('[data-action="submit"]')),
            editorFontSizePx: card?.querySelector('.iq-editor') ? Number.parseFloat(getComputedStyle(card.querySelector('.iq-editor')).fontSize) : 0,
          };
        })()`);
        assert.equal(initial.cardCount, 1, name + '：待回答卡片数量错误');
        assert.equal(initial.worklogOpen, true, name + '：思考框未展开');
        assert.equal(initial.optionCount, 3, name + '：不是三个单选');
        assert.equal(initial.optionMode, 'single', name + '：选项不是单选');
        assert.match(initial.chipText, /clash_fronting\.py/, name + '：文件胶囊文件名缺失');
        assert.match(initial.chipText, /L100[–-]101/, name + '：文件胶囊行号缺失');
        assert.equal(initial.hasSkip, true, name + '：跳过按钮缺失');
        assert.equal(initial.hasSubmit, true, name + '：提交按钮缺失');
        item.initial = {...initial, animationCleanupMs: initialAnimationCleanupMs};

        await click('.inline-question-card.is-pending .iq-editor');
        await until(() => evaluate("document.activeElement === document.querySelector('.inline-question-card.is-pending .iq-editor')"), 'Other 输入框聚焦');
        await evaluate(`(${installProbe})()`);
        const probe = () => evaluate(`(${probeMetrics})()`);
        const beforeInput = await snapshot();
        assert.equal(beforeInput.value, '', name + '：Other 输入框初始值不为空');

        const chunks = ['需要保留回滚方案', '，并补充', '中文', '审计日志。'];
        const chunkAtBeat = new Set([2, 5, 8, 11]);
        const startedAt = Date.now();
        let typed = '';
        let chunkIndex = 0;
        const heartbeats = [];
        for (let beat = 1; beat <= HEARTBEAT_COUNT; beat += 1) {
          await pause(HEARTBEAT_INTERVAL_MS);
          const elapsed = beat * 1000;
          const event = {type: 'turn_heartbeat', thread_id: THREAD_ID, message_id: ASSISTANT_ID,
            telemetry: {elapsed_ms: elapsed, duration_ms: elapsed, thinking_ms: elapsed}};
          assert.ok(Object.keys(event.telemetry).every(key => ['elapsed_ms', 'duration_ms', 'thinking_ms'].includes(key)),
            name + '：心跳载荷不是纯计时');
          assert.ok(fixture.pushThreadEvent(THREAD_ID, event) >= 1, name + '：心跳未发送');
          heartbeats.push({beat, elapsedMs: elapsed, durationMs: elapsed, thinkingMs: elapsed});
          if (chunkAtBeat.has(beat)) {
            const chunk = chunks[chunkIndex++];
            await evaluate(`(() => {
              const editor=window.__inlineHeartbeatQa.refs.editor;
              editor.dispatchEvent(new CompositionEvent('compositionstart', {data:'', isComposing:true, bubbles:true}));
            })()`);
            await dev('Input.insertText', {text: chunk});
            typed += chunk;
            await evaluate(`(() => {
              const editor=window.__inlineHeartbeatQa.refs.editor;
              editor.dispatchEvent(new CompositionEvent('compositionupdate', {data:editor.value, isComposing:true, bubbles:true}));
              editor.setSelectionRange(editor.value.length, editor.value.length);
            })()`);
            await evaluate(`(() => {
              const editor=window.__inlineHeartbeatQa.refs.editor;
              editor.dispatchEvent(new CompositionEvent('compositionend', {data:editor.value, isComposing:false, bubbles:true}));
            })()`);
          }
          const current = await snapshot();
          assert.equal(current.sameCardNode, true, name + `：第 ${beat} 次心跳替换待回答卡片`);
          assert.equal(current.sameEditorNode, true, name + `：第 ${beat} 次心跳替换 Other 输入框`);
          assert.equal(current.sameChipNode, true, name + `：第 ${beat} 次心跳替换文件胶囊`);
          assert.equal(current.focusInEditor, true, name + `：第 ${beat} 次心跳丢失输入焦点`);
          assert.equal(current.value, typed, name + `：第 ${beat} 次心跳中文输入值漂移`);
          assert.equal(current.selectionStart, typed.length, name + `：第 ${beat} 次心跳选区起点漂移`);
          assert.equal(current.selectionEnd, typed.length, name + `：第 ${beat} 次心跳选区终点漂移`);
        }
        const heartbeatDurationMs = Date.now() - startedAt;
        assert.equal(typed, OTHER_TEXT, name + '：中文输入最终值不完整');
        assert.ok(heartbeatDurationMs >= 9500, name + '：持续心跳时长不足 10 秒：' + heartbeatDurationMs);
        const afterHeartbeat = await snapshot();
        const heartbeatProbe = await probe();
        assert.equal(afterHeartbeat.sameCardNode, true);
        assert.equal(afterHeartbeat.sameEditorNode, true);
        assert.equal(afterHeartbeat.sameChipNode, true);
        assert.equal(afterHeartbeat.focusInEditor, true);
        assert.equal(afterHeartbeat.value, OTHER_TEXT);
        assert.equal(afterHeartbeat.selectionStart, OTHER_TEXT.length);
        assert.equal(afterHeartbeat.selectionEnd, OTHER_TEXT.length);
        assert.equal(heartbeatProbe.focus.violations, 0, name + '：心跳期间焦点监测发现漂移');
        assert.equal(heartbeatProbe.chipAnimations.length, 0, name + '：心跳期间文件胶囊重播动画');
        assert.equal(heartbeatProbe.questionAnimations.length, 0, name + '：心跳期间提问卡片重播动画');
        assert.equal(heartbeatProbe.mutations.chipPopAdds, 0, name + '：心跳期间文件胶囊新增 mc-chip-pop');
        assert.equal(heartbeatProbe.mutations.cardReplacements, 0, name + '：心跳期间待回答卡片被替换');
        assert.equal(heartbeatProbe.mutations.editorReplacements, 0, name + '：心跳期间输入框被替换');
        assert.equal(heartbeatProbe.mutations.chipReplacements, 0, name + '：心跳期间文件胶囊被替换');
        item.heartbeat = {
          count: HEARTBEAT_COUNT, durationMs: heartbeatDurationMs, intervalMs: HEARTBEAT_INTERVAL_MS,
          pureTimingOnly: true, events: heartbeats, sameCardNode: true, sameEditorNode: true, sameChipNode: true,
          focusInEditor: true, focusViolations: heartbeatProbe.focus.violations, focusSamples: heartbeatProbe.focus.samples,
          value: afterHeartbeat.value, selectionStart: afterHeartbeat.selectionStart, selectionEnd: afterHeartbeat.selectionEnd,
          chipAnimationStarts: heartbeatProbe.chipAnimations.length, questionAnimationStarts: heartbeatProbe.questionAnimations.length,
          cardAnimationStarts: heartbeatProbe.animations.length, chipPopAdds: heartbeatProbe.mutations.chipPopAdds,
          cardReplacements: heartbeatProbe.mutations.cardReplacements, editorReplacements: heartbeatProbe.mutations.editorReplacements,
          chipReplacements: heartbeatProbe.mutations.chipReplacements, cardClassMutations: heartbeatProbe.mutations.cardClass,
          chipClassMutations: heartbeatProbe.mutations.chipClass, cardChildListMutations: heartbeatProbe.mutations.cardChildLists,
          chipChildListMutations: heartbeatProbe.mutations.chipChildLists,
        };

        const structuralTrace = initialTrace();
        structuralTrace.splice(2, 0, {id: 'commentary-before-question', kind: 'commentary', ts_ms: 25,
          text: '补充核对完成：文件胶囊与提问卡片必须保持原节点。'});
        structuralTrace.push({id: 'tool-after-question', kind: 'tool', tool_id: 'tool-heartbeat-check', ts_ms: 40});
        const updatedTools = [questionTool(), {id: 'tool-heartbeat-check', name: 'run_command', title: '复核输入链路',
          status: 'done', detail: 'node tests/inline_question_heartbeat_flicker_browser_ui.cjs', output: 'checks passed'}];
        assert.ok(fixture.pushThreadEvent(THREAD_ID, {type: 'turn_update', thread_id: THREAD_ID, message_id: ASSISTANT_ID,
          tool_events: updatedTools, telemetry: {stage_metrics: {trace_stream: structuralTrace, thinking_ms: 2200}}}) >= 1,
        name + '：真实结构更新未发送');
        await until(async () => (await snapshot()).newCommentaryVisible, '前置 commentary 结构更新完成');
        await pause(120);
        const afterStructural = await snapshot();
        const structuralProbe = await probe();
        assert.equal(afterStructural.sameCardNode, true, name + '：结构 morph 替换待回答卡片');
        assert.equal(afterStructural.sameEditorNode, true, name + '：结构 morph 替换 Other 输入框');
        assert.equal(afterStructural.sameChipNode, true, name + '：结构 morph 替换文件胶囊');
        assert.equal(afterStructural.focusInEditor, true, name + '：结构 morph 丢失输入焦点');
        assert.equal(afterStructural.value, OTHER_TEXT, name + '：结构 morph 丢失中文输入值');
        assert.equal(afterStructural.selectionStart, OTHER_TEXT.length, name + '：结构 morph 选区起点漂移');
        assert.equal(afterStructural.selectionEnd, OTHER_TEXT.length, name + '：结构 morph 选区终点漂移');
        assert.equal(structuralProbe.chipAnimations.length, 0, name + '：结构 morph 重播文件胶囊动画');
        assert.equal(structuralProbe.questionAnimations.length, 0, name + '：结构 morph 重播提问动画');
        assert.equal(structuralProbe.mutations.chipPopAdds, 0, name + '：结构 morph 新增 mc-chip-pop');
        assert.equal(structuralProbe.mutations.cardReplacements, 0, name + '：结构 morph 替换卡片节点');
        assert.equal(structuralProbe.mutations.editorReplacements, 0, name + '：结构 morph 替换输入框节点');
        assert.equal(structuralProbe.mutations.chipReplacements, 0, name + '：结构 morph 替换胶囊节点');
        item.structuralUpdate = {
          type: 'turn_update', newCommentaryVisible: afterStructural.newCommentaryVisible,
          toolStepCount: afterStructural.toolStepCount, sameCardNode: true, sameEditorNode: true, sameChipNode: true,
          focusInEditor: true, value: afterStructural.value, selectionStart: afterStructural.selectionStart,
          selectionEnd: afterStructural.selectionEnd, chipAnimationStarts: structuralProbe.chipAnimations.length,
          questionAnimationStarts: structuralProbe.questionAnimations.length, chipPopAdds: structuralProbe.mutations.chipPopAdds,
          cardReplacements: structuralProbe.mutations.cardReplacements, editorReplacements: structuralProbe.mutations.editorReplacements,
          chipReplacements: structuralProbe.mutations.chipReplacements,
        };

        const editorHit = await evaluate(`(${centerHit})('.inline-question-card.is-pending .iq-editor')`);
        const submitHit = await evaluate(`(${centerHit})('.inline-question-card.is-pending [data-action="submit"]')`);
        const layout = await evaluate(`({innerWidth, rootScrollWidth: document.documentElement.scrollWidth,
          bodyScrollWidth: document.body.scrollWidth, editorFontSizePx: Number.parseFloat(getComputedStyle(document.querySelector('.inline-question-card.is-pending .iq-editor')).fontSize)})`);
        assert.equal(editorHit.found, true, name + '：编辑器不存在');
        assert.equal(editorHit.hit, true, name + '：编辑器中心点被遮挡');
        assert.equal(submitHit.found, true, name + '：提交按钮不存在');
        assert.equal(submitHit.hit, true, name + '：提交按钮中心点被遮挡');
        assert.ok(layout.rootScrollWidth <= layout.innerWidth, name + `：页面横向溢出 ${layout.rootScrollWidth}/${layout.innerWidth}`);
        assert.ok(layout.bodyScrollWidth <= layout.innerWidth, name + `：页面主体横向溢出 ${layout.bodyScrollWidth}/${layout.innerWidth}`);
        item.layout = {...layout, noHorizontalOverflow: true, editorHit, submitHit};
        assert.deepEqual(errors, [], name + '：console.error / pageerror 必须为空');
        item.consoleErrors = consoleErrors;
        item.pageErrors = pageErrors;

        await evaluate(`document.querySelector('.inline-question-card.is-pending').scrollIntoView({block:'start', behavior:'instant'})`);
        await pause(120);
        const filename = `${name}.png`;
        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        const screenshotPath = path.join(SHOT_DIR, filename);
        fs.writeFileSync(screenshotPath, Buffer.from(data, 'base64'));
        item.screenshots.final = screenshotPath;
        item.status = 'passed';
        console.log(`通过  ${name}｜12 次纯计时心跳 ${heartbeatDurationMs}ms｜卡片/输入框/胶囊节点复用｜焦点/中文值/选区保留｜0 动画重播｜前置 morph 保活｜无溢出无遮挡｜0 错误`);
      } catch (error) {
        item.status = 'failed';
        item.errors.push(error.stack || error.message);
        item.consoleErrors = consoleErrors;
        item.pageErrors = pageErrors;
        const diagnostic = sessionId ? await call('Runtime.evaluate', {expression: `(() => ({
          href: location.href, readyState: document.readyState,
          bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
          probe: window.__inlineHeartbeatQa ? ({focus: window.__inlineHeartbeatQa.focus,
            mutations: window.__inlineHeartbeatQa.mutations,
            chipAnimations: window.__inlineHeartbeatQa.chipAnimations,
            questionAnimations: window.__inlineHeartbeatQa.questionAnimations}) : null,
        }))()`, returnByValue: true}, sessionId).then(result => result.result.value).catch(() => ({})) : {};
        throw new Error(`${name}：${error.message}\n页面：${JSON.stringify(diagnostic)}\nHTTP：${JSON.stringify(fixture.httpRequests)}\n帧：${JSON.stringify(fixture.frames)}\n控制台：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        if (browserContextId) {
          try { await call('Target.disposeBrowserContext', {browserContextId}); item.cleanup.contextDisposed = true; } catch (_) {}
        }
      }
    }
  } finally {
    eventHandler = () => {};
  }
}

function artifact(name) {
  const bytes = fs.readFileSync(path.join(STATIC_DIR, name));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {bytes: bytes.length, sha256, short: sha256.slice(0, 10)};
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
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少正式静态产物 static/' + name);
  }
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-heartbeat-flicker-'));
  const fixture = fixtureServer();
  const report = {
    status: 'running', generatedAt: new Date().toISOString(),
    target: 'static/index.html + static/app.js + static/app.css',
    artifacts: Object.fromEntries(['index.html', 'app.js', 'app.css', 'sw.js'].map(name => [name, artifact(name)])),
    viewports: [], cleanup: {},
  };
  let browser = null;
  let serverClosed = false;
  let profileRemoved = false;
  const cleanupErrors = [];
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(CHROMIUM, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-breakpad', '--disable-crash-reporter',
      '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
    ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port, fixture, report);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack || error.message;
    throw error;
  } finally {
    try { await stopBrowser(browser); } catch (error) { cleanupErrors.push(String(error)); }
    try { await fixture.close(); serverClosed = !fixture.server.listening; } catch (error) { cleanupErrors.push(String(error)); }
    try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}); profileRemoved = !fs.existsSync(profile); }
    catch (error) { cleanupErrors.push(String(error)); }
    let orphanBrowserPids = [];
    try {
      const ps = execFileSync('ps', ['-eo', 'pid=,args='], {encoding: 'utf8'});
      orphanBrowserPids = ps.split('\n').filter(line => line.includes('--user-data-dir=' + profile))
        .map(line => Number(line.trim().split(/\s+/)[0])).filter(Boolean);
    } catch (_) {}
    Object.assign(report.cleanup, {
      browserExited: !browser || browser.exitCode !== null || browser.signalCode !== null,
      httpClosed: serverClosed, profileRemoved, profile, orphanBrowserPids,
      temporarySocketsClosed: fixture.openSocketCount() === 0,
      browserContextsDisposed: report.viewports.every(item => item.cleanup?.contextDisposed === true),
      errors: cleanupErrors,
    });
    report.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(SHOT_DIR, 'qa-report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  const cleanup = report.cleanup;
  assert.equal(cleanup.browserExited, true, 'Chromium 未退出');
  assert.equal(cleanup.httpClosed, true, 'HTTP 服务未关闭');
  assert.equal(cleanup.profileRemoved, true, '临时 profile 未删除');
  assert.deepEqual(cleanup.orphanBrowserPids, [], '存在 Chromium 孤儿进程');
  assert.equal(cleanup.temporarySocketsClosed, true, 'WebSocket 句柄未关闭');
  assert.equal(cleanup.browserContextsDisposed, true, '浏览器上下文未释放');
  assert.deepEqual(cleanup.errors, [], '清理过程出现错误');
  console.log(`待回答卡片持续心跳与中文输入四端验收全部通过；报告：${path.join(SHOT_DIR, 'qa-report.json')}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
