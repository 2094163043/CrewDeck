'use strict';

// 侧边对话思考时间线四端真实浏览器验收：正式 static 产物 + 本地 HTTP/WebSocket 夹具。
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
const SHOT_DIR = (process.env.SCREENSHOT_DIR || '').trim()
  || path.join(ROOT, 'backups/branch-view-refactor-20261218/qa');
const MAIN_ID = 'a1b2c3d4e5f6';
const BRANCH_ID = 'b2c3d4e5f6a1';
const MAIN_ASSISTANT_ID = 2;
const BRANCH_ASSISTANT_ID = 21;
const FULL_THINKING = `**检查接口契约**

先确认主对话与侧边对话使用同一套卡片渲染，再验证稀疏帧不会丢失思考。

- thinking-only 帧必须独立合并
- tool_events 增量必须进入共享时间线
- 完成后正文正常晋升，思考仍可展开

\`\`\`js
const sharedRenderer = true;
\`\`\`

最终检查：主侧结构一致、四端无横向溢出。`;
const FINAL_CONTENT = `**侧聊完成**。

- 思考时间线已保留
- 工具步骤已归档
- 正文 Markdown 正常渲染`;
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
const makeThread = (id, parentThreadId = null) => {
  const now = Math.floor(Date.now() / 1000);
  return {
  id, parent_thread_id: parentThreadId, title: parentThreadId ? '侧边对话思考验收' : '主对话思考验收',
  workspace_dir: path.join(ROOT, 'workspaces/default'), pinned: 0, running: 1,
  compacting: false, queued_count: 0, unread_done: 0, last_status: 'running',
  last_msg_id: parentThreadId ? BRANCH_ASSISTANT_ID : MAIN_ASSISTANT_ID,
  created_at: now - 120, updated_at: now,
  preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
  preferred_exit: 'auto', permission_mode: 'plan', active_turn_id: parentThreadId ? BRANCH_ASSISTANT_ID : MAIN_ASSISTANT_ID,
  supports_steer: true, supports_interrupt: true, running_input_mode: 'steer',
};
};
const makeUser = (id, threadId, content, inherited = false) => ({
  id, thread_id: threadId, role: 'user', content, status: 'done', created_at: Math.floor(Date.now() / 1000) - 100,
  ...(inherited ? {inherited: 1} : {}),
});
const makeAssistant = (id, threadId) => ({
  id, thread_id: threadId, role: 'assistant', engine: 'codex', model: 'gpt-5',
  status: 'streaming', content: '', thinking: '', tool_events: [], stage_metrics: {}, created_at: Math.floor(Date.now() / 1000) - 90,
});
const toolEvents = () => [
  {id: 'tool-read', name: 'read_file', title: '读取共享渲染入口', detail: 'static/src/95_branch_view.js', output: '已确认 createBranchMessageView', status: 'done'},
  {id: 'tool-test', name: 'run_command', title: '运行侧聊回归', detail: 'node tests/side_branch.cjs', output: '', status: 'running'},
];
const traceStream = () => [
  {kind: 'thinking', text: FULL_THINKING, ts_ms: 10, duration_ms: 1200},
  {kind: 'tool', tool_id: 'tool-read', ts_ms: 1300, duration_ms: 200},
  {kind: 'tool', tool_id: 'tool-test', ts_ms: 1600, duration_ms: 0},
];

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
  const hits = {forks: 0, snapshots: 0, traces: 0};
  let mainThread = makeThread(MAIN_ID);
  let branchThread = makeThread(BRANCH_ID, MAIN_ID);
  let mainMessages = [makeUser(1, MAIN_ID, '主对话原始问题'), makeAssistant(MAIN_ASSISTANT_ID, MAIN_ID)];
  let branchMessages = [
    makeUser(1, BRANCH_ID, '继承的主对话原文', true),
    makeUser(20, BRANCH_ID, '侧聊验收问题'),
    makeAssistant(BRANCH_ASSISTANT_ID, BRANCH_ID),
  ];
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const detail = (thread, messages) => ({
    thread: clone(thread), messages: clone(messages), has_more_messages: false,
    queued_prompts: [], version: 'branch-thinking-browser-ui-v1',
  });
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    httpRequests.push({method: req.method, path: pathname});
    if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/api/bootstrap') return json(res, {
      threads: [clone(mainThread)], workspaces: [{path: path.join(ROOT, 'workspaces/default'), name: 'default'}],
      engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
      exits: [], context_windows: {}, engine_accounts: {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
      gateway_bindings: {}, thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
      ui_prefs: {thinking_display: 'auto', auto_translate_thinking: false, task_popup_notify: false, browser_notify: false}, custom_providers: [],
      native_orchestrator: {}, model_pricing: {},
    });
    if (pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [clone(mainThread)]});
    if (pathname === `/api/threads/${MAIN_ID}` && req.method === 'GET') return json(res, detail(mainThread, mainMessages));
    if (pathname === `/api/threads/${BRANCH_ID}` && req.method === 'GET') return json(res, detail(branchThread, branchMessages));
    if (pathname.includes('/trace')) hits.traces++;
    const forkMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages\/(\d+)\/fork$/);
    if (forkMatch && req.method === 'POST') {
      assert.equal(forkMatch[1], MAIN_ID);
      assert.equal(Number(forkMatch[2]), 1);
      hits.forks++;
      requests.push({kind: 'fork', method: req.method, path: pathname});
      return json(res, {thread: clone(branchThread)});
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
    if (socket.threadId === MAIN_ID || socket.threadId === BRANCH_ID) {
      hits.snapshots++;
      const snapshot = socket.threadId === MAIN_ID
        ? {thread: clone(mainThread), messages: clone(mainMessages)}
        : {thread: clone(branchThread), messages: clone(branchMessages)};
      socket.write(websocketFrame({type: 'snapshot', ...snapshot}));
    }
  });
  const emit = (threadId, payload) => {
    assert.ok([MAIN_ID, BRANCH_ID].includes(threadId), '未知夹具线程');
    frames.push({threadId, type: payload.type, keys: Object.keys(payload).sort()});
    const frame = websocketFrame(payload);
    for (const socket of sockets) if (socket.threadId === threadId) socket.write(frame);
  };
  const emitSnapshot = (threadId, messages) => {
    assert.ok([MAIN_ID, BRANCH_ID].includes(threadId), '未知夹具线程');
    const thread = threadId === MAIN_ID ? mainThread : branchThread;
    const current = threadId === MAIN_ID ? mainMessages : branchMessages;
    const payload = {type: 'snapshot', thread: clone(thread), messages: clone(messages || current)};
    frames.push({threadId, type: 'snapshot', keys: Object.keys(payload).sort()});
    const frame = websocketFrame(payload);
    for (const socket of sockets) if (socket.threadId === threadId) socket.write(frame);
  };
  const complete = (threadId, messageId, content) => {
    const isMain = threadId === MAIN_ID;
    const thread = isMain ? mainThread : branchThread;
    const messages = isMain ? mainMessages : branchMessages;
    const message = messages.find(item => item.id === messageId);
    assert.ok(message, '完成帧目标消息不存在');
    Object.assign(thread, {running: 0, active_turn_id: null, last_status: 'done', last_msg_id: messageId});
    Object.assign(message, {
      status: 'done', content, thinking: FULL_THINKING,
      tool_events: toolEvents().map(tool => tool.id === 'tool-test' ? {...tool, status: 'done', output: '1 passed'} : tool),
      stage_metrics: {trace_stream: traceStream(), thinking_ms: 1200}, duration_ms: 4200,
    });
    emit(threadId, {type: 'turn_done', thread_id: threadId, message_id: messageId, status: 'done', content, thread: clone(thread)});
  };
  return {
    server, requests, httpRequests, frames, hits, emit, emitSnapshot, complete,
    openSocketCount() { return sockets.size; },
    reset() {
      requests.length = 0; httpRequests.length = 0; frames.length = 0;
      mainThread = makeThread(MAIN_ID); branchThread = makeThread(BRANCH_ID, MAIN_ID);
      mainMessages = [makeUser(1, MAIN_ID, '主对话原始问题'), makeAssistant(MAIN_ASSISTANT_ID, MAIN_ID)];
      branchMessages = [
        makeUser(1, BRANCH_ID, '继承的主对话原文', true),
        makeUser(20, BRANCH_ID, '侧聊验收问题'),
        makeAssistant(BRANCH_ASSISTANT_ID, BRANCH_ID),
      ];
      for (const key of Object.keys(hits)) hits[key] = 0;
    },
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

function browserProbe() {
  const cardLayout = root => {
  if (!root) return null;
  const head = root.querySelector('.asst-head');
  const avatar = root.querySelector('.asst-avatar');
  const engine = root.querySelector('.asst-engine');
  const telemetry = root.querySelector('.asst-telemetry');
  const timer = root.querySelector('.live-timer');
  const meta = root.querySelector('.turn-live-meta');
  const rect = node => node ? Object.fromEntries(['top', 'right', 'bottom', 'left', 'width', 'height']
    .map(key => [key, Math.round(node.getBoundingClientRect()[key] * 100) / 100])) : null;
  const style = node => node ? Object.fromEntries(['display', 'visibility', 'flexWrap', 'flexShrink', 'whiteSpace', 'overflow', 'lineHeight', 'fontSize']
    .map(key => [key, getComputedStyle(node)[key]])) : null;
  const card = rect(root), headBox = rect(head);
  const matched = node => {
    if (!node) return [];
    const rules = [];
    for (const sheet of document.styleSheets) {
      let list;
      try { list = sheet.cssRules; } catch { continue; }
      const visit = entries => {
        for (const rule of entries) {
          if (rule.cssRules) visit(rule.cssRules);
          if (!rule.selectorText) continue;
          try { if (node.matches(rule.selectorText)) rules.push(rule.cssText); } catch (_) {}
        }
      };
      visit(list);
    }
    return rules;
  };
  return {
    card, head: headBox, avatar: rect(avatar), engine: rect(engine), telemetry: rect(telemetry), timer: rect(timer),
    headTopGap: headBox ? Math.round((headBox.top - card.top) * 100) / 100 : null,
    headHeight: headBox?.height ?? null, engineText: engine?.textContent?.replace(/\s+/g, ' ').trim() || '',
    timerText: timer?.textContent?.replace(/\s+/g, ' ').trim() || '',
    headStyle: style(head), engineStyle: style(engine), timerStyle: style(timer), metaStyle: style(meta),
    engineRules: matched(engine), timerRules: matched(timer),
  };
  };
  const describe = node => ({
    tag: node.tagName.toLowerCase(), id: node.id || '',
    className: String(node.className || '').slice(0, 160),
    left: Math.round(node.getBoundingClientRect().left * 10) / 10,
    right: Math.round(node.getBoundingClientRect().right * 10) / 10,
    clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
    text: (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
  });
  const log = document.querySelector('#branchLog');
  const branchRoot = document.querySelector('#branchLog article[data-msg-id="21"]');
  const mainRoot = document.querySelector('#chatStream article[data-msg-id="2"]');
  const logRect = log.getBoundingClientRect();
  const overflows = [];
  for (const node of log.querySelectorAll('*')) {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const outside = rect.right > logRect.right + 1 || rect.left < logRect.left - 1;
    if (outside) overflows.push({...describe(node), reason: 'outside-branch-log'});
  }
  const signature = root => root ? {
    thinking: root.querySelectorAll('details.codex-worklog.trace-item.is-thinking.is-worklog').length,
    thinkingItems: root.querySelectorAll('.trace-item.is-thinking').length,
    toolSteps: root.querySelectorAll('.tool-step').length,
    liveBars: root.querySelectorAll('.turn-live-bar[role="status"]').length,
    liveViewports: root.querySelectorAll('.is-live-viewport').length,
    expandButtons: root.querySelectorAll('[data-expand-live-think], .worklog-expand-btn').length,
    folding: root.querySelectorAll('.is-folding').length,
    thinkingOpen: Boolean(root.querySelector('details.codex-worklog')?.open),
  } : null;
  const worklogInfo = root => {
    const det = root?.querySelector('details.codex-worklog');
    if (!det) return null;
    const panel = det.querySelector(':scope > .worklog-panel');
    const style = panel ? getComputedStyle(panel) : null;
    return {
      open: det.open,
      liveViewport: det.classList.contains('is-live-viewport'),
      folding: det.classList.contains('is-folding'),
      expandButtons: det.querySelectorAll('[data-expand-live-think], .worklog-expand-btn').length,
      panelOverflowY: style?.overflowY || null,
      panelMaxHeight: style?.maxHeight || null,
      panelClipped: panel ? panel.scrollHeight > panel.clientHeight + 1 : false,
    };
  };
  const input = document.querySelector('#branchInput');
  const body = branchRoot?.querySelector('.md-prose[data-prose-idx="2"]');
  return {
    rootScrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    branchLogClientWidth: log.clientWidth,
    branchLogScrollWidth: log.scrollWidth,
    overflows,
    inputFontSizePx: Number.parseFloat(getComputedStyle(input).fontSize),
    branch: signature(branchRoot),
    main: signature(mainRoot),
    branchCardLayout: cardLayout(branchRoot), mainCardLayout: cardLayout(mainRoot),
    branchText: branchRoot?.textContent || '',
    bodyText: body?.textContent || '',
    bodyHidden: body ? body.hidden || getComputedStyle(body).display === 'none' : null,
    thinkingOpen: Boolean(branchRoot?.querySelector('details.codex-worklog')?.open),
    branchWorklog: worklogInfo(branchRoot),
    mainWorklog: worklogInfo(mainRoot),
    summaryText: (branchRoot?.querySelector('details.codex-worklog > summary .worklog-sum-label')?.textContent || '').replace(/\s+/g, ' ').trim(),
    thinkingMarkdown: branchRoot?.querySelector('.worklog-think-prose')?.innerHTML || '',
    taskPopupVisible: Boolean(document.querySelector('#taskPopupStack') && !document.querySelector('#taskPopupStack').hidden
      && document.querySelector('#taskPopupStack .task-popup')),
    paneVisible: !document.querySelector('#branchPane')?.hidden,
  };
}

function hitProbe(selector) {
  const node = document.querySelector(selector);
  if (!node) return {selector, found: false};
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const rect = node.getBoundingClientRect();
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  const hit = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? document.elementFromPoint(x, y) : null;
  return {
    selector, found: true, width: rect.width, height: rect.height,
    hitSelfOrChild: Boolean(hit && node.contains(hit)), hitTag: hit?.tagName || null, hitId: hit?.id || null,
  };
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  const waiting = browser.exitCode === null && !browser.signalCode ? once(browser, 'close') : null;
  try { process.kill(-browser.pid, 'SIGKILL'); }
  catch { try { browser.kill('SIGKILL'); } catch (_) {} }
  if (waiting) await Promise.race([waiting, pause(3000)]);
}

async function verify(browser, origin, fixture, report) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  try {
    for (const viewport of VIEWPORTS) {
      fixture.reset();
      const {name, width, height, hasTouch, deviceScaleFactor} = viewport;
      const errors = [], consoleErrors = [], pageErrors = [];
      const item = {
        ...viewport, status: 'running', consoleErrors: 0, pageErrors: 0, errors: [],
        screenshots: {}, overflows: [], inputFontSizePx: null, sharedStructure: false,
      };
      report.viewports.push(item);
      let browserContextId, sessionId, contextDisposed = false;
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
        const click = async selector => {
          const point = await until(async () => {
            const current = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)})`);
            if (!current) return null;
            const previous = click[selector];
            click[selector] = current;
            return previous && Math.abs(previous.x - current.x) < 1 && Math.abs(previous.y - current.y) < 1 ? current : null;
          }, `稳定可点击 ${selector}`);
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
        const probe = () => evaluate(`(${browserProbe})()`);
        const assertBranchCard = (snapshot, phase) => {
          const layout = snapshot.branchCardLayout;
          assert.ok(layout?.head && layout?.avatar && layout?.engine, `${phase}：侧聊助手卡片头部结构缺失`);
          assert.ok(layout.headTopGap < 24, `${phase}：侧聊卡片顶部异常空白 ${layout.headTopGap}px`);
          assert.ok(layout.avatar.width > 0 && layout.avatar.height > 0, `${phase}：侧聊助手头像不可见`);
          assert.ok(layout.engine.width > 0 && layout.engine.height > 0
            && layout.engineStyle.display !== 'none' && layout.engineStyle.visibility !== 'hidden',
          `${phase}：侧聊助手引擎名不可见 ${JSON.stringify(layout.engine)}`);
          assert.match(layout.engineText, /Codex/i, `${phase}：侧聊助手引擎名文本缺失`);
        };
        const assertLayout = (snapshot, phase) => {
          assert.equal(snapshot.paneVisible, true, `${phase}：侧边对话未打开`);
          assert.equal(snapshot.taskPopupVisible, false, `${phase}：存在遮挡侧栏的任务提醒弹窗`);
          assert.ok(snapshot.rootScrollWidth <= snapshot.innerWidth, `${phase}：页面横向溢出 ${snapshot.rootScrollWidth}/${snapshot.innerWidth}`);
          assert.deepEqual(snapshot.overflows, [], `${phase}：#branchLog 内存在超宽元素 ${JSON.stringify(snapshot.overflows)}`);
          assert.ok(snapshot.branchLogScrollWidth <= snapshot.branchLogClientWidth + 1,
            `${phase}：#branchLog 自身横向溢出 ${snapshot.branchLogScrollWidth}/${snapshot.branchLogClientWidth}`);
          assert.ok(snapshot.inputFontSizePx >= 16, `${phase}：#branchInput 字号不得小于 16px：${snapshot.inputFontSizePx}`);
        };
        const capture = async stage => {
          await evaluate("document.querySelector('#branchLog').scrollTop = document.querySelector('#branchLog').scrollHeight");
          await pause(120);
          const filename = `${name}-${stage}.png`;
          const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
          fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(data, 'base64'));
          item.screenshots[stage] = path.join(SHOT_DIR, filename);
        };

        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor, mobile: hasTouch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: hasTouch, maxTouchPoints: hasTouch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `try {
          localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({task_popup_notify: false, browser_notify: false}));
        } catch (_) {}`});
        await dev('Page.navigate', {url: `${origin}/?thread=${MAIN_ID}&viewport=${name}`});
        await until(() => evaluate(`document.readyState === 'complete' && document.querySelector('[data-fork="1"]') !== null`
          + ` && document.querySelector('#lockOverlay')?.hidden === true`), '主对话与开侧边按钮就绪');
        await evaluate('document.fonts.ready.then(() => true)');
        await click('[data-fork="1"]');
        await until(async () => {
          const snapshot = await probe();
          return snapshot.paneVisible && snapshot.branch && snapshot.branch.liveBars === 0;
        }, '侧边对话 snapshot 就绪');
        assert.equal(fixture.hits.forks, 1);
        assert.ok(fixture.hits.snapshots >= 2, '主对话与侧边对话都应收到 snapshot');
        // 记录侧聊思考区 open 属性变化，验证运行中不自动收起、整轮结束只收起一次。
        await evaluate(`(() => {
          window.__thinkOpenMutations = [];
          window.__thinkStage = 'running';
          window.__thinkObserver?.disconnect?.();
          const log = document.querySelector('#branchLog');
          window.__thinkObserver = new MutationObserver(records => {
            for (const record of records) {
              if (record.type !== 'attributes' || record.attributeName !== 'open') continue;
              const target = record.target;
              if (!target?.matches?.('details.codex-worklog')) continue;
              window.__thinkOpenMutations.push({
                stage: window.__thinkStage,
                open: target.hasAttribute('open'),
                traceKey: target.getAttribute('data-trace-key') || '',
              });
            }
          });
          window.__thinkObserver.observe(log, {subtree: true, attributes: true, attributeFilter: ['open']});
          return true;
        })()`);

        // 1) 仅 thinking、没有 content 的稀疏帧：主侧都必须出现共享思考时间线与运行状态栏。
        const thinkingFrame = {type: 'turn_update', thread_id: MAIN_ID, message_id: MAIN_ASSISTANT_ID, thinking: FULL_THINKING};
        assert.equal(Object.hasOwn(thinkingFrame, 'content'), false);
        fixture.emit(MAIN_ID, thinkingFrame);
        fixture.emit(BRANCH_ID, {...thinkingFrame, thread_id: BRANCH_ID, message_id: BRANCH_ASSISTANT_ID});
        await until(async () => {
          const snapshot = await probe();
          return snapshot.branch?.thinking === 1 && snapshot.main?.thinking === 1
            && snapshot.branch?.liveBars === 1 && snapshot.main?.liveBars === 1
            && snapshot.branchText.includes('检查接口契约');
        }, 'thinking-only 帧渲染思考时间线');
        const thinkingOnly = await probe();
        assert.equal(thinkingOnly.branch.toolSteps, 0);
        assert.equal(thinkingOnly.bodyHidden, true);
        assert.equal(thinkingOnly.bodyText, '');
        assert.deepEqual(thinkingOnly.branch, thinkingOnly.main, 'thinking-only 后主侧共享结构必须一致');
        item.thinkingOnlyFrame = fixture.frames.find(frame => frame.threadId === BRANCH_ID && frame.type === 'turn_update');

        // 2) tool_events 增量与 trace_stream 保真合并：主侧都出现两步工具，状态栏仍在。
        const firstTools = toolEvents().slice(0, 1);
        fixture.emit(MAIN_ID, {
          type: 'turn_update', thread_id: MAIN_ID, message_id: MAIN_ASSISTANT_ID, tool_events: firstTools,
          telemetry: {stage_metrics: {trace_stream: traceStream().slice(0, 2)}},
        });
        fixture.emit(BRANCH_ID, {
          type: 'turn_update', thread_id: BRANCH_ID, message_id: BRANCH_ASSISTANT_ID, tool_events: firstTools,
          telemetry: {stage_metrics: {trace_stream: traceStream().slice(0, 2)}},
        });
        await until(async () => (await probe()).branch?.toolSteps === 1, '第一个工具步骤');
        fixture.emit(MAIN_ID, {
          type: 'turn_update', thread_id: MAIN_ID, message_id: MAIN_ASSISTANT_ID, tool_events: toolEvents(),
          telemetry: {stage_metrics: {trace_stream: traceStream()}},
        });
        fixture.emit(BRANCH_ID, {
          type: 'turn_update', thread_id: BRANCH_ID, message_id: BRANCH_ASSISTANT_ID, tool_events: toolEvents(),
          telemetry: {stage_metrics: {trace_stream: traceStream()}},
        });
        await until(async () => {
          const snapshot = await probe();
          return snapshot.branch?.toolSteps === 2 && snapshot.main?.toolSteps === 2;
        }, '第二个工具步骤');

        // 运行中 WS snapshot 必须走增量更新：已有卡片/思考面板保持同一 DOM 引用，且不改变运行态。
        const snapshotThinking = `${FULL_THINKING}\n\n快照增量核对：保留同一思考节点。`;
        const snapshotTraceStream = traceStream().map(item => item.kind === 'thinking' ? {...item, text: snapshotThinking} : item);
        const liveSnapshotMessages = [
          makeUser(1, BRANCH_ID, '继承的主对话原文', true),
          makeUser(20, BRANCH_ID, '侧聊验收问题'),
          {...makeAssistant(BRANCH_ASSISTANT_ID, BRANCH_ID), thinking: snapshotThinking, tool_events: toolEvents(), stage_metrics: {trace_stream: snapshotTraceStream, thinking_ms: 1200}},
        ];
        await evaluate(`(() => {
          const root = document.querySelector('#branchLog article[data-msg-id="21"]');
          const details = root?.querySelector('details.codex-worklog');
          const panel = details?.querySelector(':scope > .worklog-panel');
          window.__branchSnapshotRefs = {root, details, panel};
          return Boolean(root && details && panel);
        })()`);
        fixture.emitSnapshot(BRANCH_ID, liveSnapshotMessages);
        await until(async () => (await probe()).branchText.includes('快照增量核对'), '运行中 WS snapshot 增量更新');
        const snapshotRefsPreserved = await evaluate(`(() => {
          const refs = window.__branchSnapshotRefs || {};
          const root = document.querySelector('#branchLog article[data-msg-id="21"]');
          return Boolean(refs.root && root === refs.root
            && refs.details && root.querySelector('details.codex-worklog') === refs.details
            && refs.panel && root.querySelector('details.codex-worklog > .worklog-panel') === refs.panel);
        })()`);
        assert.equal(snapshotRefsPreserved, true, '运行中 WS snapshot 到达后已有卡片/思考节点应保持同一 DOM 引用（增量更新）');
        const afterSnapshot = await probe();
        assert.equal(afterSnapshot.branch.thinking, 1, '运行中 snapshot 后侧聊思考区数量不变');
        assert.equal(afterSnapshot.branch.toolSteps, 2, '运行中 snapshot 后侧聊工具步骤保留');
        assert.equal(afterSnapshot.branch.liveBars, 1, '运行中 snapshot 后状态栏保留');
        assert.equal(afterSnapshot.branch.thinkingOpen, true, '运行中 snapshot 后思考区仍保持展开');

        await pause(150);
        const streaming = await probe();
        assert.equal(streaming.branch.thinking, 1);
        assert.equal(streaming.branch.thinkingItems, 1);
        assert.equal(streaming.branch.toolSteps, 2);
        assert.equal(streaming.branch.liveBars, 1);
        assert.equal(streaming.branch.thinkingOpen, true, '运行中：侧聊思考区应展开');
        assert.equal(streaming.branch.liveViewports, 0, '运行中：侧聊不应存在 is-live-viewport 内滚窗');
        assert.equal(streaming.branch.expandButtons, 0, '运行中：侧聊不应存在展开按钮');
        assert.equal(streaming.branch.folding, 0, '运行中：侧聊不应存在 is-folding 折叠过渡');
        assert.equal(streaming.main.thinkingOpen, true, '运行中：主对话思考区应展开');
        assert.equal(streaming.main.liveViewports, 0, '运行中：主对话不应存在 is-live-viewport 内滚窗');
        assert.equal(streaming.main.expandButtons, 0, '运行中：主对话不应存在展开按钮');
        assert.equal(streaming.branchWorklog?.open, true, '运行中：侧聊思考 details 必须展开');
        assert.equal(streaming.branchWorklog?.liveViewport, false, '运行中：侧聊思考区不得带 is-live-viewport');
        assert.ok(!['auto', 'scroll'].includes(streaming.branchWorklog?.panelOverflowY),
          `运行中：侧聊思考面板不应为内部滚动容器 ${streaming.branchWorklog?.panelOverflowY}`);
        assert.equal(streaming.branchWorklog?.panelClipped, false, '运行中：侧聊思考面板应保持自然高度，不被内滚裁剪');
        assert.equal(streaming.branchWorklog?.panelMaxHeight, 'none', '运行中：侧聊思考面板不应限高');
        assert.deepEqual(streaming.branch, streaming.main, '流式主侧思考/工具/状态栏结构必须一致');
        assert.equal(streaming.bodyHidden, true);
        const runningFoldMutations = await evaluate(`window.__thinkOpenMutations.filter(item => item.stage === 'running' && item.open === false)`);
        assert.deepEqual(runningFoldMutations, [], `运行中不得发生自动收起或折叠往返：${JSON.stringify(runningFoldMutations)}`);
        assertLayout(streaming, '流式中');
        assertBranchCard(streaming, '流式中');
        assert.ok(streaming.branchCardLayout.timer, '流式中：侧聊遥测实时计时缺失');
        assert.ok(streaming.branchCardLayout.timer.height
          <= Number.parseFloat(streaming.branchCardLayout.timerStyle.lineHeight) + 0.5,
        `流式中：侧聊实时计时折行 ${JSON.stringify(streaming.branchCardLayout.timer)}`);
        assert.equal(streaming.branchCardLayout.timerStyle.whiteSpace, 'nowrap', '流式中：侧聊实时计时未禁止折行');
        assert.equal(streaming.branchCardLayout.timerStyle.flexShrink, '0', '流式中：侧聊实时计时仍可被压缩');
        item.sharedStructure = true;
        item.streaming = {
          branch: streaming.branch, main: streaming.main, bodyHidden: streaming.bodyHidden,
          rootScrollWidth: streaming.rootScrollWidth, innerWidth: streaming.innerWidth,
          branchLogClientWidth: streaming.branchLogClientWidth, branchLogScrollWidth: streaming.branchLogScrollWidth,
          inputFontSizePx: streaming.inputFontSizePx, overflows: streaming.overflows, taskPopupVisible: streaming.taskPopupVisible,
          branchCardLayout: streaming.branchCardLayout, mainCardLayout: streaming.mainCardLayout,
        };
        const selectors = {
          thinking: '#branchLog article[data-msg-id="21"] details.codex-worklog > summary',
          tool: '#branchLog article[data-msg-id="21"] .tool-step > summary',
          live: '#branchLog article[data-msg-id="21"] .turn-live-bar',
          input: '#branchInput', send: '#branchSend',
        };
        item.hitChecks = {};
        for (const [key, selector] of Object.entries(selectors)) {
          const hit = await evaluate(`(${hitProbe})(${JSON.stringify(selector)})`);
          item.hitChecks[key] = hit;
          assert.equal(hit.found, true, `流式中：${key} 不存在`);
          assert.equal(hit.hitSelfOrChild, true, `流式中：${key} 中心点被遮挡 ${JSON.stringify(hit)}`);
        }
        await capture('streaming');

        // 3) 最终 turn_done：正文晋升、状态栏收起，重连 snapshot 不冲短思考。
        await evaluate(`window.__thinkStage = 'done'; true`);
        fixture.complete(MAIN_ID, MAIN_ASSISTANT_ID, FINAL_CONTENT);
        fixture.complete(BRANCH_ID, BRANCH_ASSISTANT_ID, FINAL_CONTENT);
        await until(async () => {
          const snapshot = await probe();
          return snapshot.branch?.liveBars === 0 && snapshot.main?.liveBars === 0
            && !snapshot.bodyHidden && snapshot.bodyText.includes('侧聊完成')
            && snapshot.bodyText.includes('正文 Markdown 正常渲染');
        }, 'turn_done 后正文渲染并重连快照');
        const completed = await probe();
        assert.equal(completed.branch.thinking, 1);
        assert.equal(completed.main.thinking, 1);
        assert.equal(completed.branch.liveBars, 0);
        assert.equal(completed.main.liveBars, 0);
        assert.equal(completed.bodyHidden, false);
        assert.equal(completed.thinkingOpen, false, 'done 后：侧聊思考区应一次性收起');
        assert.equal(completed.branch.thinkingOpen, false, 'done 后：侧聊思考区应一次性收起');
        assert.equal(completed.branchWorklog?.open, false, 'done 后：侧聊思考 details 应关闭');
        assert.equal(completed.branch.liveViewports, 0, 'done 后：侧聊不应残留 is-live-viewport');
        assert.equal(completed.branch.expandButtons, 0, 'done 后：侧聊不应残留展开按钮');
        assert.match(completed.summaryText, /(?:已处理|用时|思考过程)/, `done 后摘要应保留单行过程摘要：${completed.summaryText}`);
        const doneFoldMutations = await evaluate(`window.__thinkOpenMutations.filter(item => item.stage === 'done' && item.open === false)`);
        assert.equal(doneFoldMutations.length, 1, `done 后思考区应只收起一次：${JSON.stringify(doneFoldMutations)}`);
        const doneReopenMutations = await evaluate(`window.__thinkOpenMutations.filter(item => item.stage === 'done' && item.open === true)`);
        assert.deepEqual(doneReopenMutations, [], 'done 后自动收起不得被重连快照重新展开');
        assertLayout(completed, '完成后');
        assertBranchCard(completed, '完成后');
        item.completed = {
          branch: completed.branch, main: completed.main, bodyHidden: completed.bodyHidden,
          bodyText: completed.bodyText, thinkingOpen: completed.thinkingOpen, taskPopupVisible: completed.taskPopupVisible,
          rootScrollWidth: completed.rootScrollWidth, innerWidth: completed.innerWidth,
          inputFontSizePx: completed.inputFontSizePx, overflows: completed.overflows,
        };
        await capture('completed');

        // 4) 思考可展开，且展开后保留完整 Markdown 与两步工具。
        if (!completed.thinkingOpen) await click(selectors.thinking);
        await until(async () => {
          const snapshot = await probe();
          return snapshot.thinkingOpen && snapshot.thinkingMarkdown.includes('<strong>检查接口契约</strong>')
            && snapshot.branchText.includes('最终检查：主侧结构一致、四端无横向溢出。');
        }, '展开完整思考 Markdown');
        const expanded = await probe();
        assert.equal(expanded.thinkingOpen, true, 'done 后点击摘要应能重新展开思考区');
        assert.equal(expanded.branch.thinkingOpen, true, 'done 后点击摘要应能重新展开侧聊思考区');
        assert.equal(expanded.branch.toolSteps, 2, '展开思考后应看到两步工具');
        assert.equal(expanded.branch.liveBars, 0);
        assertLayout(expanded, '展开思考后');
        item.expanded = {
          thinkingOpen: expanded.thinkingOpen, toolSteps: expanded.branch.toolSteps,
          thinkingMarkdown: expanded.thinkingMarkdown, taskPopupVisible: expanded.taskPopupVisible,
          rootScrollWidth: expanded.rootScrollWidth, innerWidth: expanded.innerWidth,
          inputFontSizePx: expanded.inputFontSizePx, overflows: expanded.overflows,
        };
        await evaluate(`document.querySelector(${JSON.stringify(selectors.thinking)}).scrollIntoView({block: 'center', behavior: 'instant'})`);
        await pause(120);
        const filename = `${name}-thinking-expanded.png`;
        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(data, 'base64'));
        item.screenshots['thinking-expanded'] = path.join(SHOT_DIR, filename);

        assert.equal(fixture.hits.traces, 0, '侧边对话不得发起 /trace 懒加载');
        assert.deepEqual(errors, [], 'console.error / pageerror 必须为空');
        Object.assign(item, {
          status: 'passed', consoleErrors: consoleErrors.length, pageErrors: pageErrors.length,
          inputFontSizePx: expanded.inputFontSizePx, overflows: expanded.overflows,
          noHorizontalOverflow: expanded.rootScrollWidth <= expanded.innerWidth,
          traceRequests: fixture.hits.traces, contextDisposed: true,
        });
        console.log(`通过  ${name}｜思考时间线/工具 2 步/状态栏｜主侧结构一致｜字号 ${item.inputFontSizePx}px｜无溢出无遮挡｜0 错误`);
      } catch (error) {
        item.status = 'failed';
        item.consoleErrors = consoleErrors.length;
        item.pageErrors = pageErrors.length;
        item.errors = errors;
        item.contextDisposed = contextDisposed;
        const diagnostic = sessionId ? await call('Runtime.evaluate', {expression: `(() => ({href: location.href, readyState: document.readyState,
          lockHidden: document.querySelector('#lockOverlay')?.hidden, bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1600)}))()`, returnByValue: true}, sessionId)
          .then(result => result.result.value).catch(() => ({})) : {};
        throw new Error(`${name}：${error.message}\n帧：${JSON.stringify(fixture.frames)}\nHTTP：${JSON.stringify(fixture.httpRequests)}\n页面：${JSON.stringify(diagnostic)}\n控制台：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        if (browserContextId) {
          try { await call('Target.disposeBrowserContext', {browserContextId}); contextDisposed = true; } catch (_) {}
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

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少 static/' + name);
  const app = fs.readFileSync(path.join(STATIC_DIR, 'app.js'), 'utf8');
  assert.ok(app.includes('createBranchMessageView'), '正式产物缺少 createBranchMessageView');
  assert.ok(!app.includes('branchMessageHtml'), '正式产物仍包含旧 branchMessageHtml');
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-thinking-browser-ui-'));
  const fixture = fixtureServer();
  const report = {
    status: 'running', generatedAt: new Date().toISOString(),
    target: 'static/index.html + static/app.js + static/app.css',
    artifacts: Object.fromEntries(['index.html', 'app.js', 'app.css'].map(name => [name, artifact(name)])),
    viewports: [], cleanup: {},
  };
  let browser = null, serverClosed = false, profileRemoved = false;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(CHROMIUM, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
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
    try { await stopBrowser(browser); } catch (error) { report.cleanup.browserError = String(error); }
    try { await fixture.close(); serverClosed = !fixture.server.listening; } catch (error) { report.cleanup.serverError = String(error); }
    try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}); profileRemoved = !fs.existsSync(profile); }
    catch (error) { report.cleanup.profileError = String(error); }
    let orphanBrowserPids = [];
    try {
      const ps = execFileSync('ps', ['-eo', 'pid=,args='], {encoding: 'utf8'});
      orphanBrowserPids = ps.split('\n').filter(line => line.includes('--user-data-dir=' + profile)).map(line => Number(line.trim().split(/\s+/)[0])).filter(Boolean);
    } catch (_) {}
    Object.assign(report.cleanup, {
      browserExited: !browser || browser.exitCode !== null || browser.signalCode !== null,
      httpClosed: serverClosed, profileRemoved, profile, orphanBrowserPids,
      browserContextsDisposed: report.viewports.every(item => item.contextDisposed === true),
      temporarySocketsClosed: fixture.openSocketCount() === 0,
    });
    report.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(SHOT_DIR, 'branch-thinking-qa-report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(`侧边对话思考时间线四端真实浏览器验收全部通过；报告：${path.join(SHOT_DIR, 'branch-thinking-qa-report.json')}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
