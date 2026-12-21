'use strict';
// 五视口无头 Chromium 验收：子代理原位时序、历史骨架懒加载、流式思考与详情抽屉。
// 仅使用 Node 内置模块、真实静态产物、本地接口桩和远程调试管道。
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
const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : '';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const THREAD_ID = 't_inline';
const PREFS_KEY = 'tailai_ui_prefs_v1';
const DONE = '[data-msg-id="2"]';
const SLIM = '[data-msg-id="3"]';
const LIVE = '[data-msg-id="4"]';
const contentTypes = {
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

const NOW_SEC = Math.floor(Date.now() / 1000);
const thread = {
  id: THREAD_ID,
  title: '子代理原位工作流五视口验收',
  workspace_dir: WORKSPACE,
  pinned: 0,
  running: 1,
  compacting: false,
  queued_count: 0,
  unread_done: 0,
  last_status: 'running',
  last_started_at: NOW_SEC - 5,
  last_done_at: null,
  created_at: 1796801900,
  updated_at: 1796803000,
  preferred_engine: 'codex',
  preferred_model: 'gpt-5-codex',
  preferred_effort: 'medium',
  preferred_exit: 'auto',
  permission_mode: 'auto',
};

function run(id, index, overrides = {}) {
  return {
    id,
    parent_run_id: '',
    depth: 1,
    status: 'done',
    harness: 'codex',
    harness_name: 'Codex',
    model: 'gpt-5-codex',
    effort: 'high',
    permission_mode: 'auto',
    task: `子代理${index}：核验职责边界并回交客观结果`,
    task_preview: `子代理${index}：核验职责边界并回交客观结果`,
    tool_count: 2,
    child_count: 0,
    changed_files: [],
    tool_events: [],
    content: `子代理${index} 已完成核验。`,
    ...overrides,
  };
}

function traceMessage3() {
  return {
    thinking: '**瘦身消息的第一段思考**\n先检查既有接口。\n\n**瘦身消息加载后的第二段接着思考**\n子代理回交后继续核验边界。',
    tool_events: [{
      id: 'ts_1',
      name: 'run_command',
      title: 'Tool: run_command',
      status: 'done',
      detail: JSON.stringify({CommandLine: 'tailai-subagent 核验历史骨架', toolSummary: '核验历史骨架'}),
      output: '会话：sa_slim_1\n已完成',
    }],
    stage_metrics: {
      thinking_ms: 8000,
      trace_stream: [
        {kind: 'thinking', text: '**瘦身消息的第一段思考**\n先检查既有接口。', ts_ms: 1000, duration_ms: 3000},
        {kind: 'tool', tool_id: 'ts_1', ts_ms: 5000},
        {kind: 'thinking', text: '**瘦身消息加载后的第二段接着思考**\n子代理回交后继续核验边界。', ts_ms: 26000, duration_ms: 4000},
      ],
    },
  };
}

function buildMessages() {
  const tools = [
    {
      id: 't_read1', name: 'read_file', title: 'Tool: read_file', status: 'done',
      detail: {path: '/data/apps/tail-ai-hub/http_routes.py', start_line: 1, end_line: 80},
      output: '读取完成',
    },
    ...[1, 2, 3].map(index => ({
      id: `t_sa${index}`,
      name: 'run_command',
      title: 'Tool: run_command',
      status: 'done',
      detail: JSON.stringify({
        CommandLine: `tailai-subagent 核验子任务 ${index}`,
        toolSummary: `派发并等待子代理${index}`,
      }),
      output: `会话：sa_${index}\n子代理${index} 已回交`,
      duration_ms: index === 3 ? 72000 : index === 1 ? 75000 : 78000,
    })),
    {
      id: 't_steps', name: 'update_steps', title: 'Tool: update_steps', status: 'done',
      detail: JSON.stringify({steps: [
        {title: '拆解职责', status: 'done'},
        {title: '并发派单', status: 'done'},
        {title: '边界复核', status: 'done'},
        {title: '终审裁决', status: 'done'},
      ]}),
      output: 'OK',
    },
  ];
  return [
    {
      id: 1, thread_id: THREAD_ID, role: 'user', engine: 'codex', model: 'gpt-5-codex',
      content: '请拆解职责、并行派单，并在边界复核后收口。', status: 'done', created_at: 1796801990,
    },
    {
      id: 2, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', created_at: 1796802000, done_at: 1796802300, duration_ms: 300000,
      thinking: '', content: '已完成全链路改造并通过审查。', tool_events: tools,
      stage_metrics: {
        thinking_ms: 19000,
        trace_stream: [
          {kind: 'thinking', text: '**第一阶段拆解**\n分析前后端职责并准备并行派发两个子任务。', ts_ms: 1000, duration_ms: 6000},
          {kind: 'commentary', text: '我先读取 `http_routes.py` 并并发派发两个互不重叠的子代理。', ts_ms: 7500},
          {kind: 'tool', tool_id: 't_read1', ts_ms: 8000},
          {kind: 'tool', tool_id: 't_sa1', ts_ms: 12000},
          {kind: 'tool', tool_id: 't_sa2', ts_ms: 13000},
          {kind: 'thinking', text: '**第二阶段客观核验**\n两个并发子代理均已回交，核对 diff 后发现一处边界需派发第 3 个子代理收口。', ts_ms: 95000, duration_ms: 8000},
          {kind: 'tool', tool_id: 't_sa3', ts_ms: 105000},
          {kind: 'thinking', text: '**第三阶段终审裁决**\n全部单测与真机指标核验通过，输出审查结论。', ts_ms: 185000, duration_ms: 5000},
        ],
      },
      subagent_runs: [
        run('sa_1', 1, {created_at: 1796802012.3, finished_at: 1796802087.3, duration_ms: 75000}),
        run('sa_2', 2, {created_at: 1796802013.4, finished_at: 1796802091.4, duration_ms: 78000}),
        run('sa_3', 3, {created_at: 1796802105.4, finished_at: 1796802177.4, duration_ms: 72000, round_index: 2}),
      ],
    },
    {
      id: 3, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', created_at: 1796802400, done_at: 1796802430, duration_ms: 30000,
      content: '历史瘦身消息已完成。', thinking: '', tool_events: [],
      trace_deferred: true, has_thinking: true, thinking_chars: 180, tool_count: 2,
      subagent_runs: [run('sa_slim_1', 1, {ts_ms: 5000, end_ts_ms: 25000})],
      stage_metrics: {
        thinking_ms: 8000,
        trace_skeleton: [
          {kind: 'thinking', ts_ms: 1000, duration_ms: 3000},
          {kind: 'tool', tool_id: 'ts_1', ts_ms: 5000},
          {kind: 'thinking', ts_ms: 26000, duration_ms: 4000},
        ],
      },
    },
    {
      id: 4, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'streaming', created_at: NOW_SEC - 5, content: '', thinking: '',
      tool_events: [{
        id: 't_live', name: 'run_command', title: 'Tool: run_command', status: 'done',
        detail: JSON.stringify({CommandLine: 'tailai-subagent 实时复核', toolSummary: '实时复核子代理输出'}),
        output: '会话：sa_live\n已启动',
      }],
      subagent_runs: [run('sa_live', 1, {
        status: 'running', ts_ms: 4000, end_ts_ms: 60000, duration_ms: 12000,
        activity_kind: 'thinking', activity_text: '正在复核实时输出',
      })],
      stage_metrics: {
        current_phase: 'thinking', thinking_ms: 7000,
        trace_stream: [
          {kind: 'thinking', text: '**前段实时准备**\n已派出实时子代理，先封口前段工作日志。', ts_ms: 1000, duration_ms: 2500},
          {kind: 'tool', tool_id: 't_live', ts_ms: 4000},
          {kind: 'thinking', text: '**正在流式复核子代理实时输出**\n持续读取 sa_live 的新增量。', ts_ms: 65000},
        ],
      },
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

function wsText(socket, text) {
  const payload = Buffer.from(text);
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length <= 65535) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length)); }
  socket.write(Buffer.concat([header, payload]));
}

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const messages = buildMessages();
  const threads = [thread];
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const bootstrap = {
    threads,
    workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
    exits: [], context_windows: {},
    engine_accounts: {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
    gateway_bindings: {}, thread_history_enabled: true, slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {...prefs}, custom_providers: [], native_orchestrator: {}, model_pricing: {},
  };
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': 'application/javascript'}).end('');
    if (pathname === '/api/bootstrap') { hit('bootstrap'); return json(res, bootstrap); }
    if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/fixture/heartbeat' && req.method === 'POST') {
      const event = await readBody(req);
      for (const socket of sockets) wsText(socket, JSON.stringify(event));
      return json(res, {ok: true});
    }
    if (pathname === '/api/threads' && req.method === 'GET') { hit('threads'); return json(res, {threads}); }
    if (pathname === '/api/threads/t_inline/messages/3/trace') {
      hit('trace3');
      return json(res, traceMessage3());
    }
    const detail = pathname.match(/^\/api\/subagents\/runs\/([^/]+)$/);
    if (detail) {
      const id = decodeURIComponent(detail[1]);
      hit('run:' + id);
      const found = messages.flatMap(message => message.subagent_runs || []).find(item => item.id === id);
      if (!found) return json(res, {error: '未找到子代理'}, 404);
      return json(res, {run: {...found, ancestors: [{id: found.id, depth: found.depth}], children: []}});
    }
    if (pathname === '/api/threads/t_inline' && req.method === 'GET') {
      hit('threadDetail');
      return json(res, {thread, messages, has_more_messages: false, queued_prompts: [], version: 'fixture-inline-v1'});
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readBody(req);
        if (body && typeof body === 'object') Object.assign(prefs, body);
        return json(res, {ok: true, ui_prefs: prefs});
      }
      return json(res, {ui_prefs: prefs});
    }
    if (pathname.startsWith('/api/')) { hit('otherApi'); return json(res, {}); }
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
    server,
    hits,
    send(event) { for (const socket of sockets) wsText(socket, JSON.stringify(event)); },
    liveRun() { return messages[3].subagent_runs[0]; },
    resetHits() {
      for (const key of Object.keys(hits)) delete hits[key];
      Object.assign(prefs, {thinking_display: 'auto', auto_translate_thinking: false});
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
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

function normalizedText(node) {
  return (node?.textContent || '').replace(/\s+/g, ' ').trim();
}

function isVisible(node) {
  if (!node?.getClientRects().length) return false;
  const box = node.getBoundingClientRect();
  const style = getComputedStyle(node);
  return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
}

function visibleCount(selector) {
  return [...document.querySelectorAll(selector)].filter(isVisible).length;
}

function stableClickPoint(selector, index = 0) {
  const node = document.querySelectorAll(selector)[index];
  if (!node || node.disabled || !node.getClientRects().length) return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const sample = () => {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? {x, y} : null;
  };
  const first = sample();
  return first;
}

// 以下四个函数会被序列化进浏览器，所需辅助函数必须在各自作用域内定义。
function readOverflow(selectors) {
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const rows = [];
  for (const selector of selectors) {
    for (const node of document.querySelectorAll(selector)) {
      if (!isVisible(node)) continue;
      rows.push({selector, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
        overflow: node.scrollWidth - node.clientWidth});
    }
  }
  return rows;
}

function foldedState() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const root = document.querySelector('[data-msg-id="2"]');
  const logs = [...root.querySelectorAll('.codex-worklog')];
  const stepsBox = root.querySelector('.codex-steps-worklog');
  const prose = root.querySelector('.md-prose[data-prose-idx]');
  const expected = [logs[0], stepsBox, prose];
  const order = expected.map((node, index) => ({
    kind: node?.classList.contains('codex-worklog') ? 'worklog'
      : node?.classList.contains('codex-steps-worklog') ? 'steps-worklog' : 'prose',
    present: Boolean(node),
    adjacent: index === 0 ? node?.previousElementSibling?.classList.contains('asst-head')
      : expected[index - 1]?.nextElementSibling === node,
  }));
  const geometry = expected.map(node => {
    const box = node?.getBoundingClientRect();
    return box ? {top: box.top, bottom: box.bottom, width: box.width, height: box.height} : null;
  });
  return {
    count: logs.length,
    open: logs.map(node => node.open),
    nakedCards: root.querySelectorAll('.subagent-card').length,
    headNextIsFirst: root.querySelector('.asst-head')?.nextElementSibling === logs[0],
    order,
    geometry,
    summaries: logs.map(node => normalizedText(node.querySelector(':scope > summary'))),
    stepsOpen: Boolean(stepsBox?.open),
    stepsSummary: normalizedText(stepsBox?.querySelector(':scope > summary')),
    messageText: normalizedText(root),
  };
}

function expandedOrderState() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const root = document.querySelector('[data-msg-id="2"]');
  const logs = [...root.querySelectorAll('.codex-worklog')];
  const groups = [...root.querySelectorAll('.codex-subagent-group')];
  const lists = [...root.querySelectorAll('.subagent-list')];
  const thinks = logs[0] ? [...logs[0].querySelectorAll('.worklog-think-prose')] : [];
  const cards = lists.flatMap(list => [...list.querySelectorAll('.subagent-card')]);
  const markers = [
    {label: '第一阶段拆解', node: thinks[0]},
    {label: 'sa_1', node: cards[0]},
    {label: 'sa_2', node: cards[1]},
    {label: '第二阶段客观核验', node: thinks[1]},
    {label: 'sa_3', node: cards[2]},
    {label: '第三阶段终审裁决', node: thinks[2]},
    {label: '执行步骤', node: root.querySelector('.codex-steps-worklog .worklog-plan-list')},
  ];
  return {
    open: logs.map(node => node.open),
    listCount: lists.length,
    listIds: lists.map(list => [...list.querySelectorAll('.subagent-card')].map(card => card.dataset.subagentId)),
    labels: cards.map(card => normalizedText(card.querySelector('.subagent-level'))),
    groupOpen: groups.map(g => g.open),
    groupSummaries: groups.map(g => normalizedText(g.querySelector(':scope > summary'))),
    groupBorders: groups.map(g => getComputedStyle(g.querySelector(':scope > summary')).borderTopWidth),
    insideWorklog: cards.every(card => Boolean(card.closest('.codex-worklog .worklog-step.is-subagent-seg'))),
    toolOpen: root.querySelector('.tool-step')?.open,
    toolCount: root.querySelectorAll('.tool-step').length,
    text: normalizedText(root),
    markers: markers.map(({label, node}) => ({label, visible: isVisible(node),
      y: node?.getBoundingClientRect().top ?? null, text: normalizedText(node)})),
  };
}

function drawerState() {
  const normalizedText = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const pane = document.querySelector('#subagentPane');
  const body = document.querySelector('#subagentBody');
  const rows = [...body.querySelectorAll('.subagent-meta > div')].map(row => ({
    label: normalizedText(row.querySelector('dt')), value: normalizedText(row.querySelector('dd')),
  }));
  return {
    hidden: pane.hidden,
    shadeHidden: document.querySelector('#subagentShade').hidden,
    title: normalizedText(document.querySelector('#subagentTitle')),
    crumbs: normalizedText(document.querySelector('#subagentCrumbs')),
    rows,
    paneOverflow: pane.scrollWidth - pane.clientWidth,
    bodyOverflow: body.scrollWidth - body.clientWidth,
    paneBox: (() => { const b = pane.getBoundingClientRect(); return {left: b.left, right: b.right, top: b.top, bottom: b.bottom}; })(),
    text: normalizedText(body),
  };
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  const shots = new Set();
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
      eventHandler = (message, eventSessionId) => {
        if (eventSessionId && eventSessionId !== sessionId) return;
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        }
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: true,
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
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const click = async (selector, index = 0) => {
        const point = await until(
          () => evaluate(`(${stableClickPoint})(${JSON.stringify(selector)}, ${index})`),
          `可点击 ${selector}[${index}]`, 6000,
        );
        await pause(70);
        const current = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)}, ${index})`);
        assert.ok(current && Math.abs(current.x - point.x) < 1 && Math.abs(current.y - point.y) < 1,
          `${label}：点击目标位移 ${selector}[${index}]`);
        await dispatchClick(current);
      };
      const scrollTo = async (selector, index = 0) => {
        await evaluate(`(() => {
          const node=document.querySelectorAll(${JSON.stringify(selector)})[${index}];
          if (!node) return false;
          node.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
          return true;
        })()`);
        await pause(120);
      };
      const capture = async name => {
        if (!shotDir) return;
        const {data} = await dev('Page.captureScreenshot', {
          format: 'png', fromSurface: true, captureBeyondViewport: false,
        });
        assert.ok(data && data.length > 1000, label + '：截图数据异常');
        fs.mkdirSync(shotDir, {recursive: true});
        fs.writeFileSync(path.join(shotDir, name), Buffer.from(data, 'base64'));
        shots.add(name);
        console.log(`出图  ${name}`);
      };
      const audit = async (phase, drawer = false) => {
        const selectors = [
          'html', 'body', '#chatScroll', '#chatStream', '.turn-assistant', '.codex-worklog',
          '.worklog-body', '.tool-step', '.subagent-list', '.subagent-card', '.md-prose',
          '.codex-subagent-group', '.codex-steps-worklog', '.worklog-step.is-subagent-seg',
        ];
        if (drawer) selectors.push('#subagentPane', '#subagentBody', '.subagent-meta', '.subagent-meta dd');
        const result = await evaluate(`(() => ({
          width: innerWidth, height: innerHeight,
          rootOverflow: document.documentElement.scrollWidth - innerWidth,
          rows: (${readOverflow})(${JSON.stringify(selectors)}),
          promptFontSize: Number.parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize),
        }))()`);
        assert.equal(result.width, width, label + '：视口宽度漂移');
        assert.equal(result.height, height, label + '：视口高度漂移');
        assert.ok(result.rootOverflow <= 1, `${label} / ${phase}：整页横向溢出 ${result.rootOverflow}px`);
        for (const row of result.rows) {
          assert.ok(row.overflow <= 1,
            `${label} / ${phase}：${row.selector} 横向溢出 scrollWidth=${row.scrollWidth}, clientWidth=${row.clientWidth}`);
        }
        assert.ok(result.promptFontSize >= (touch ? 16 : 15), `${label} / ${phase}：输入框字号 ${result.promptFontSize}px 低于 ${touch ? 16 : 15}px`);
      };
      try {
        fixture.resetHits();
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'reduce'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `(() => {
          try {
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PREFS_KEY)}, JSON.stringify({
              thinking_display: 'auto', auto_translate_thinking: false,
            }));
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          } catch (_) {}
        })();`});
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}`});
        await until(() => evaluate(`document.readyState === 'complete'`
          + ` && document.querySelector('[data-tid="${THREAD_ID}"]') !== null`), '会话列表渲染');
        // 触屏窄视口默认收起侧栏，先按真实用户路径展开，再选择验收会话。
        if (await evaluate('document.querySelector("#sidebar").getBoundingClientRect().right <= 0.5')) {
          await click('#toggleSidebarBtn');
          await until(() => evaluate('document.querySelector("#sidebar").classList.contains("is-mobile-open")'),
            '侧栏抽屉打开');
        }
        // 会话主键使用接口约定的 t_inline，只能通过真实侧栏入口打开，不伪造应用哈希格式。
        await click(`[data-tid="${THREAD_ID}"]`);
        await until(() => evaluate(`document.querySelectorAll('${DONE} .codex-worklog').length === 1`
          + ` && document.querySelectorAll('${SLIM} .codex-worklog').length === 1`
          + ` && document.querySelectorAll('${LIVE} .codex-worklog').length === 1`), '三条核心消息首屏渲染');
        await evaluate('document.fonts.ready.then(() => true)');
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');
        assert.equal(await evaluate('document.querySelector("#chatStream").dataset.thinkingDisplay'),
          'auto', label + '：默认显示档位不是 auto');
        await pause(200);
        assert.equal(fixture.hits.trace3 || 0, 0, label + '：首屏不得请求历史 /trace');

        // 折叠态新契约：完成轮次默认收起，框外不得裸露子代理卡片。
        const folded = await evaluate(`(${foldedState})()`);
        assert.equal(folded.count, 1, label + '：完成消息合并为单个思考框');
        assert.deepEqual(folded.open, [false], label + '：完成消息思考框必须默认收起');
        assert.equal(folded.nakedCards, 0, label + '：收起态框外不得裸露子代理卡片');
        assert.match(folded.summaries[0], /已处理 .* · 4 个工具/,
          label + '：完成轮次摘要未汇总处理时长与工具数');
        assert.equal(folded.stepsOpen, false, label + '：独立执行步骤必须默认折叠');
        assert.match(folded.stepsSummary, /执行步骤 · 已完成 4\/4[\s\S]*4\/4 步/,
          label + '：执行步骤折叠摘要错误');
        assert.equal(folded.headNextIsFirst, true, label + '：asst-head 后必须是思考框');
        assert.deepEqual(folded.order.map(row => row.kind),
          ['worklog', 'steps-worklog', 'prose'],
          label + '：原位 DOM 兄弟顺序错误');
        for (const row of folded.order) assert.equal(row.present && row.adjacent, true,
          label + '：相邻块 DOM 关系断裂 ' + row.kind);
        for (let index = 1; index < folded.geometry.length; index++) {
          const previous = folded.geometry[index - 1];
          const current = folded.geometry[index];
          assert.ok(current.height > 0 && current.top > previous.top,
            `${label}：第 ${index + 1} 块垂直位置未严格递增`);
          assert.ok(previous.bottom <= current.top + 1,
            `${label}：相邻块重叠 ${previous.bottom} > ${current.top}`);
        }
        assert.match(folded.messageText, /已完成全链路改造并通过审查/, label + '：主对话正文缺失');
        await audit('折叠态');
        await scrollTo(`${DONE} .codex-worklog`, 0);
        if (theme === 'light' && width === 1440 && height === 900) await capture('desktop-light-folded.png');
        if (width === 1024 && height === 768) await capture('ipad-landscape-folded.png');
        if (width === 390 && height === 844) await capture('mobile-390-folded.png');

        // 展开思考框后批量子代理内联呈现，再展开两批子代理与执行步骤检查时序 Y 坐标。
        await click(`${DONE} .codex-worklog > summary`, 0);
        await until(() => evaluate(`document.querySelectorAll('${DONE} .codex-worklog')[0].open`
          + ` && document.querySelectorAll('${DONE} .codex-subagent-group').length === 2`), '完成消息思考框展开');
        const batchFolded = await evaluate(`(() => {
          const root=document.querySelector('${DONE}');
          const groups=[...root.querySelectorAll('.codex-worklog .codex-subagent-group')];
          return {
            listIds: groups.map(g => [...g.querySelectorAll('.subagent-card')].map(card => card.dataset.subagentId)),
            labels: groups.flatMap(g => [...g.querySelectorAll('.subagent-card .subagent-level')]).map(node => (node.textContent||'').trim()),
            groupOpen: groups.map(g => g.open),
            summaries: groups.map(g => (g.querySelector(':scope > summary')?.textContent||'').replace(/\s+/g,' ').trim()),
            borders: groups.map(g => getComputedStyle(g.querySelector(':scope > summary')).borderTopWidth),
            inside: [...root.querySelectorAll('.subagent-card')].every(card => Boolean(card.closest('.codex-worklog .worklog-step.is-subagent-seg'))),
            listed: root.querySelectorAll('.subagent-list').length,
          };
        })()`);
        assert.deepEqual(batchFolded.listIds, [['sa_1', 'sa_2'], ['sa_3']], label + '：并行批次归属错误');
        assert.equal(batchFolded.listed, 2, label + '：完成消息必须有两批子代理列表');
        assert.deepEqual(batchFolded.labels, ['子代理1', '子代理2', '子代理3'], label + '：卡片编号错误');
        assert.deepEqual(batchFolded.groupOpen, [false, false], label + '：已完成子代理分组必须自动折叠');
        assert.deepEqual(batchFolded.borders, ['0px', '0px'], label + '：子代理分组折叠头有边框');
        assert.match(batchFolded.summaries[0], /已完成 2 个子代理（子代理1–子代理2）/,
          label + '：首批已完成子代理摘要错误');
        assert.match(batchFolded.summaries[1], /已完成 子代理3（Codex）/,
          label + '：单个已完成子代理摘要错误');
        assert.equal(batchFolded.inside, true, label + '：子代理卡片必须内联在思考框内');
        await click(`${DONE} .tool-step > summary`, 0);
        await until(() => evaluate(`document.querySelector('${DONE} .tool-step').open`), '首个工具行展开');
        for (let index = 0; index < 2; index++) {
          await click(`${DONE} .codex-worklog .codex-subagent-group > summary`, index);
          await until(() => evaluate(`document.querySelectorAll('${DONE} .codex-worklog .codex-subagent-group')[${index}].open`),
            `第 ${index + 1} 批子代理展开`);
        }
        await click(`${DONE} .codex-steps-worklog > summary`);
        await until(() => evaluate(`document.querySelector('${DONE} .codex-steps-worklog').open`), '执行步骤展开');
        const expanded = await evaluate(`(${expandedOrderState})()`);
        assert.deepEqual(expanded.open, [true], label + '：思考框未保持展开');
        assert.equal(expanded.listCount, 2, label + '：展开后必须有两批子代理列表');
        assert.deepEqual(expanded.listIds, [['sa_1', 'sa_2'], ['sa_3']], label + '：展开后并行批次归属错误');
        assert.deepEqual(expanded.labels, ['子代理1', '子代理2', '子代理3'], label + '：展开后卡片编号错误');
        assert.deepEqual(expanded.groupOpen, [true, true], label + '：子代理分组未全部展开');
        assert.equal(expanded.insideWorklog, true, label + '：展开后子代理卡片必须位于思考框内联段');
        assert.equal(expanded.toolOpen, true, label + '：首个工具行未展开');
        assert.equal(expanded.toolCount, 4, label + '：四个普通工具行各须且仅须渲染一次');
        for (const marker of expanded.markers) {
          assert.equal(marker.visible, true, label + '：时序标记不可见 ' + marker.label);
          assert.ok(Number.isFinite(marker.y), label + '：时序标记缺少 Y 坐标 ' + marker.label);
        }
        for (let index = 1; index < expanded.markers.length; index++) {
          assert.ok(expanded.markers[index].y > expanded.markers[index - 1].y,
            `${label}：时序 Y 未严格递增 ${expanded.markers[index - 1].label}(${expanded.markers[index - 1].y})`
            + ` -> ${expanded.markers[index].label}(${expanded.markers[index].y})`);
        }
        assert.match(expanded.markers[0].text, /第一阶段拆解/, label + '：首段思考标题错误');
        assert.match(expanded.markers[3].text, /第二阶段客观核验/, label + '：第二段思考标题错误');
        assert.match(expanded.markers[5].text, /第三阶段终审裁决/, label + '：第三段思考标题错误');
        assert.match(expanded.text, /4\/4 步/, label + '：完成计划进度缺失');
        assert.match(expanded.text, /http_routes\.py/, label + '：首个工具行内容缺失');
        await audit('展开态');

        // 原位点击第三张卡片，抽屉标题、面包屑与横向几何均须通过真机检查。
        await click(`${DONE} .subagent-card[data-subagent-id="sa_3"]`);
        await until(() => evaluate(`!document.querySelector('#subagentPane').hidden`
          + ` && document.querySelector('#subagentTitle').textContent.includes('子代理3 执行详情')`
          + ` && document.querySelector('#subagentBody .subagent-meta') !== null`), '子代理3详情抽屉');
        const drawer = await evaluate(`(${drawerState})()`);
        assert.equal(drawer.hidden, false, label + '：抽屉不可见');
        assert.equal(drawer.shadeHidden, false, label + '：抽屉遮罩不可见');
        assert.equal(drawer.title, '子代理3 执行详情', label + '：抽屉标题错误');
        assert.equal(drawer.crumbs, '主对话 › 子代理3', label + '：抽屉面包屑错误');
        assert.ok(drawer.rows.some(row => row.label === '轮次' && /2/.test(row.value)), label + '：第二轮元信息缺失');
        assert.ok((fixture.hits['run:sa_3'] || 0) >= 1, label + '：未请求子代理3详情');
        await audit('详情抽屉', true);
        await click('#subagentClose');
        await until(() => evaluate(`document.querySelector('#subagentPane').hidden`
          + ` && document.querySelector('#subagentShade').hidden`), '详情抽屉关闭');

        // 历史瘦身消息：首屏不拉全量，点击第二段只请求一次且不裂变。
        const slim = await evaluate(`(() => {
          const root=document.querySelector('${SLIM}');
          const logs=[...root.querySelectorAll('.codex-worklog')];
          return {
            count: logs.length, open: logs.map(node => node.open),
            cards: root.querySelectorAll('.subagent-card').length,
            order: Boolean(logs[0]?.nextElementSibling === root.querySelector('.md-prose[data-prose-idx]')),
          };
        })()`);
        assert.equal(slim.count, 1, label + '：瘦身消息首屏合并为单个思考框');
        assert.deepEqual(slim.open, [false], label + '：瘦身消息首屏不得展开');
        assert.equal(slim.cards, 0, label + '：瘦身消息收起态不得裸露子代理卡片');
        assert.equal(slim.order, true, label + '：瘦身消息原位顺序错误');
        await click(`${SLIM} .codex-worklog > summary`, 0);
        await until(() => evaluate(`document.querySelectorAll('${SLIM} .codex-worklog')[0].open`
          + ` && document.querySelectorAll('${SLIM} .codex-worklog')[0].textContent.includes('瘦身消息加载后的第二段接着思考')`),
        '瘦身消息思考框懒加载');
        await pause(200);
        assert.equal(fixture.hits.trace3 || 0, 1, label + '：历史 /trace 必须且只能请求一次');
        const slimLoaded = await evaluate(`(() => {
          const root=document.querySelector('${SLIM}');
          const logs=[...root.querySelectorAll('.codex-worklog')];
          const cards=[...root.querySelectorAll('.subagent-card')];
          return {
            count: logs.length, open: logs.map(node => node.open), text: root.textContent,
            runId: root.querySelector('.codex-worklog .worklog-step.is-subagent-seg .subagent-card')?.dataset.subagentId,
            inside: cards.every(card => Boolean(card.closest('.codex-worklog .worklog-step.is-subagent-seg'))),
          };
        })()`);
        assert.equal(slimLoaded.count, 1, label + '：懒加载后工作流段数裂变');
        assert.deepEqual(slimLoaded.open, [true], label + '：懒加载后思考框应保持展开');
        assert.match(slimLoaded.text, /瘦身消息加载后的第二段接着思考/, label + '：第二段正文未渲染');
        assert.equal(slimLoaded.runId, 'sa_slim_1', label + '：瘦身消息子代理编号错误');
        assert.equal(slimLoaded.inside, true, label + '：瘦身消息子代理卡片必须内联在思考框内');
        await audit('历史懒加载');

        // 流式消息：前段封口显示用时，中间实时卡片，下段保持自动展开。
        const live = await evaluate(`(() => {
          const root=document.querySelector('${LIVE}');
          const logs=[...root.querySelectorAll('.codex-worklog')];
          const group=logs[0]?.querySelector('.worklog-step.is-subagent-seg .codex-subagent-group');
          const card=logs[0]?.querySelector('.worklog-step.is-subagent-seg .subagent-card');
          const kinds=[...(logs[0]?.querySelectorAll('.worklog-step') || [])].map(node => node.dataset.worklogKind || '');
          return {
            count: logs.length, open: logs.map(node => node.open), groupOpen: group?.open,
            summaries: logs.map(node => node.querySelector(':scope > summary').textContent.replace(/\\s+/g,' ').trim()),
            text: logs[0]?.textContent || '',
            cardStatus: card?.dataset.status,
            cardText: card?.textContent || '',
            kinds,
            naked: root.querySelectorAll('.codex-worklog .worklog-step.is-subagent-seg').length > 0,
          };
        })()`);
        assert.equal(live.count, 1, label + '：流式消息合并为单个思考框');
        assert.deepEqual(live.open, [true], label + '：流式运行中思考框必须自动展开');
        assert.equal(live.groupOpen, true, label + '：运行中子代理分组必须保持展开');
        assert.match(live.summaries[0], /正在运行子代理/, label + '：流式思考框摘要缺少运行中提示');
        assert.equal(live.cardStatus, 'running', label + '：实时子代理不是运行态');
        assert.match(live.cardText, /运行中/, label + '：实时卡片运行中文案缺失');
        assert.match(live.text, /正在流式复核子代理实时输出/, label + '：流式思考正文缺失');
        assert.deepEqual(live.kinds, ['thinking', 'tool', 'subagent', 'thinking'], label + '：流式内联时序错误');
        assert.equal(live.naked, true, label + '：流式子代理批次必须内联在思考框内');
        const livePanel = await evaluate(`(() => {
          const root=document.querySelector('${LIVE}'),det=root.querySelector('details.codex-worklog'),panel=det.querySelector(':scope > .worklog-panel');
          const style=getComputedStyle(panel),card=root.querySelector('.subagent-card[data-subagent-id="sa_live"]');
          return {live:det.classList.contains('is-live-viewport'),maxHeight:style.maxHeight,overflowY:style.overflowY,
            clientHeight:panel.clientHeight,scrollHeight:panel.scrollHeight,expand:!!det.querySelector('[data-expand-live-think]'),
            cardTop:card.getBoundingClientRect().top,cardHeight:card.getBoundingClientRect().height};
        })()`);
        assert.equal(livePanel.live, false, label + '：含子代理流式轮次未退出限高视窗');
        assert.equal(livePanel.maxHeight, 'none');
        assert.equal(livePanel.overflowY, 'visible');
        assert.ok(livePanel.scrollHeight <= livePanel.clientHeight + 1, label + '：子代理自然高度面板仍存在内层滚动条');
        assert.equal(livePanel.expand, false, label + '：自然高度面板不应显示展开按钮');
        const liveNodes = await evaluate(`[...document.querySelectorAll('${LIVE} .subagent-card')].map(node=>node.dataset.subagentId)`);
        const liveRun = fixture.liveRun();
        for (let i = 1; i <= 3; i++) {
          liveRun.duration_ms = 12000 + i * 1100;
          liveRun.activity_text = '正在复核实时输出｜心跳 ' + i;
          const response = await fetch(`${origin}/fixture/heartbeat`, {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({type: 'turn_heartbeat', thread_id: THREAD_ID, message_id: 4, subagent_runs: [liveRun]})});
          assert.equal(response.status, 200);
          await until(() => evaluate(`document.querySelector('${LIVE} .subagent-activity-text')?.textContent.includes('心跳 ${i}')`), '流式子代理心跳 ' + i);
        }
        const liveHeartbeat = await evaluate(`(() => {
          const root=document.querySelector('${LIVE}'),cards=[...root.querySelectorAll('.subagent-card')],card=cards[0];
          return {ids:cards.map(node=>node.dataset.subagentId),cardTop:card.getBoundingClientRect().top,cardHeight:card.getBoundingClientRect().height,
            panelClient:root.querySelector(':scope > details.codex-worklog > .worklog-panel').clientHeight,
            panelScroll:root.querySelector(':scope > details.codex-worklog > .worklog-panel').scrollHeight};
        })()`);
        assert.deepEqual(liveHeartbeat.ids, liveNodes, label + '：子代理心跳重建了卡片节点');
        assert.ok(Math.abs(liveHeartbeat.cardTop - livePanel.cardTop) <= 1, label + '：子代理心跳导致卡片 Y 坐标跳动');
        assert.ok(Math.abs(liveHeartbeat.cardHeight - livePanel.cardHeight) <= 0.5, label + '：子代理心跳导致单卡跳高');
        assert.ok(liveHeartbeat.panelScroll <= liveHeartbeat.panelClient + 1, label + '：心跳后自然高度面板出现内滚动条');
        await audit('流式消息');

        // 截图统一落在核心完成消息，保证深色与各触屏视口都记录展开态证据。
        await scrollTo(`${DONE} .codex-worklog`, 1);
        if (theme === 'light' && width === 1440 && height === 900) await capture('desktop-light-expanded.png');
        else if (theme === 'dark') await capture('desktop-dark-expanded.png');
        else if (width === 820 && height === 1180) await capture('ipad-portrait-expanded.png');
        else if (width === 390 && height === 844) await capture('mobile-390-expanded.png');
        await pause(250);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        console.log(`通过  ${label}｜原位时序与几何｜五段 Y 递增｜子代理3抽屉｜历史懒加载 1 次｜流式下段展开｜溢出与字号｜控制台错误 ${errors.length} 条`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href, theme: document.documentElement.dataset.theme,
          chatText: (document.querySelector('#chatStream')?.textContent || '').replace(/\\s+/g,' ').trim().slice(0,1000),
          worklogs: [...document.querySelectorAll('${DONE} .codex-worklog')].map(node => ({open:node.open,
            text:node.querySelector(':scope > summary')?.textContent.trim()})),
          drawerHidden: document.querySelector('#subagentPane')?.hidden,
          drawerText: document.querySelector('#subagentBody')?.textContent.replace(/\\s+/g,' ').trim().slice(0,400),
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}`
          + `\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  if (shotDir) {
    const expected = [
      'desktop-light-folded.png', 'desktop-light-expanded.png', 'desktop-dark-expanded.png',
      'ipad-landscape-folded.png', 'ipad-portrait-expanded.png',
      'mobile-390-folded.png', 'mobile-390-expanded.png',
    ];
    assert.deepEqual([...shots].sort(), expected.sort(), '七张实拍截图未完整生成');
  }
  console.log('子代理原位工作流五视口验收 5/5 组全部通过');
}

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少最终构建产物 static/' + name);
  }
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'static/app.css 花括号不配对');
  if (shotDir) fs.mkdirSync(shotDir, {recursive: true});
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-inline-worklog-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
    ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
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

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
