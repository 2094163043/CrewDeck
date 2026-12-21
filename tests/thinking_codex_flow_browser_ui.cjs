'use strict';

// 思考/工具过程流式展开与整轮结束一次性折叠的真实浏览器回归测试。
// 支持 APP_STATIC_DIR 指向旧产物目录，用于验证旧行为会失败、新行为通过。
const assert = require('node:assert/strict');
const {once} = require('node:events');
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
const SHOT_DIR = path.join(ROOT, 'qa-thinking-codex-flow');
const FOLLOW_DIR = path.join(SHOT_DIR, 'follow');
const MAIN_ID = 'a1b2c3d4e5f6';
const BRANCH_ID = 'b2c3d4e5f6a1';
const ASSISTANT_ID = 3728;
const BRANCH_ASSISTANT_ID = 21;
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

const THINKING_PART1 = `**核对思考流**

先确认运行中思考区自然展开，工具步骤按顺序追加，不在中途折叠。

- 增量思考第一段
`;
const THINKING_PART2 = `${THINKING_PART1}
### 第二阶段

继续确认正文晋升超过 480 字时思考区保持展开，不出现内滚视窗或折叠按钮。
`;
const PROVISIONAL_TEXT = '正在核对过渡正文与正文晋升边界，确保过程始终自然可见。';
const LONG_BODY = `**思考流验收正文**

${'This paragraph verifies that the promoted answer body keeps the thinking process naturally expanded during streaming and folds once when the whole turn ends. '.repeat(4)}`;
const FINAL_CONTENT = `${LONG_BODY}\n最终回答已生成，思考过程折叠为单行摘要。`;

const clone = value => JSON.parse(JSON.stringify(value));
const round = value => Math.round(Number(value) * 100) / 100;
const nowSec = () => Math.floor(Date.now() / 1000);

function makeTool(index, status, output = '') {
  const specs = [
    {name: 'read_file', title: '读取思考渲染入口', detail: 'static/src/20_messages_modes.js'},
    {name: 'run_command', title: '运行思考流回归', detail: 'node tests/thinking_codex_flow_browser_ui.cjs'},
    {name: 'grep', title: '搜索折叠判定', detail: '{"pattern":"foldEligible","path":"static/src"}'},
    {name: 'read_file', title: '复核侧边对话渲染', detail: 'static/src/95_branch_view.js'},
  ];
  const spec = specs[index] || {name: 'read_file', title: `工具步骤 ${index + 1}`, detail: ''};
  return {
    id: `flow-tool-${index + 1}`,
    name: spec.name,
    title: spec.title,
    detail: spec.detail,
    output,
    status,
    duration_ms: status === 'running' ? 0 : 240,
  };
}

function makeThread(id, parentThreadId = null) {
  const now = nowSec();
  return {
    id, parent_thread_id: parentThreadId,
    title: parentThreadId ? '侧边对话思考流验收' : '主对话思考流验收',
    workspace_dir: '/fixture/workspace', pinned: 0, running: 1, compacting: false,
    queued_count: 0, unread_done: 0, last_status: 'running',
    last_msg_id: parentThreadId ? BRANCH_ASSISTANT_ID : ASSISTANT_ID,
    created_at: now - 120, updated_at: now,
    preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
    preferred_exit: 'auto', permission_mode: 'auto',
    active_turn_id: parentThreadId ? BRANCH_ASSISTANT_ID : ASSISTANT_ID,
    supports_steer: true, supports_interrupt: true, running_input_mode: 'steer',
  };
}

function makeStreamingAssistant(id, threadId) {
  return {
    id, thread_id: threadId, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
    status: 'streaming', content: '', thinking: '', tool_events: [],
    stage_metrics: {current_phase: 'thinking', trace_stream: [], thinking_ms: 0, prompt_dispatched: true},
    created_at: nowSec() - 90,
  };
}

function historyMessages(createdAt) {
  const rows = [];
  for (let i = 0; i < 7; i++) {
    const id = 5000 + i * 2;
    rows.push({
      id, thread_id: MAIN_ID, role: 'user', status: 'done',
      content: `历史第 ${i + 1} 轮：核对流式思考、工具步骤与阅读位置保持。`,
      created_at: createdAt - 600 + i * 20,
    });
    rows.push({
      id: id + 1, thread_id: MAIN_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done',
      content: `历史回复 ${i + 1}：` + '这是用于撑满滚动容器的历史正文，包含足够多的换行与段落。\n\n'.repeat(14),
      thinking: '历史思考内容。'.repeat(16), tool_events: [], stage_metrics: {},
      created_at: createdAt - 599 + i * 20,
    });
  }
  return rows;
}

function initialMainMessages() {
  const createdAt = nowSec();
  return [
    ...historyMessages(createdAt),
    {
      id: 100, thread_id: MAIN_ID, role: 'user', status: 'done',
      content: '请核对思考流程与滚动位置。', created_at: createdAt - 50,
    },
    makeStreamingAssistant(ASSISTANT_ID, MAIN_ID),
  ];
}

function initialBranchMessages() {
  const createdAt = nowSec();
  return [
    {
      id: 20, thread_id: BRANCH_ID, role: 'user', status: 'done',
      content: '侧边对话也按同一套思考流渲染。', created_at: createdAt - 40,
    },
    makeStreamingAssistant(BRANCH_ASSISTANT_ID, BRANCH_ID),
  ];
}

function createFixture() {
  const auth = {
    access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
    unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true,
    min_password_len: 8, retry_after: 0,
  };
  const uiPrefs = {
    thinking_display: 'auto', auto_translate_thinking: false, hide_thinking: false,
    sidebar_mode: 'flat', task_popup_notify: false, browser_notify: false,
  };
  const sockets = new Set();
  const frames = [];
  const requests = [];
  let mainThread = makeThread(MAIN_ID);
  let branchThread = makeThread(BRANCH_ID, MAIN_ID);
  let mainMessages = initialMainMessages();
  let branchMessages = initialBranchMessages();

  const threadFor = id => id === MAIN_ID ? mainThread : id === BRANCH_ID ? branchThread : null;
  const messagesFor = id => id === MAIN_ID ? mainMessages : id === BRANCH_ID ? branchMessages : null;
  const assistantIdFor = id => id === MAIN_ID ? ASSISTANT_ID : BRANCH_ASSISTANT_ID;
  const json = (res, value, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(value));

  function bootstrap() {
    return {
      engine_ui_meta: {}, context_windows: {}, threads_version: 'flow-v1',
      thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
      discovered_engines: [], installed_discovered_clis: [], engine_accounts: [],
      gateway_bindings: {}, gateway_model_efforts: {}, default_account_meta: {}, custom_providers: [],
      dots_enabled: false, dots_summary: {}, exits: [], workspaces: [{name: 'Fixture', path: '/fixture/workspace'}],
      threads: [clone(mainThread)], pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
      peer: null, has_passcode: false, auth,
      ui_prefs: clone(uiPrefs), remote_quota_presets: [], provider_presets: [], local_title_models: [],
      model_metadata_overrides: {}, model_pricing: {}, local_gateways: {}, gateway_plugin_config: {},
      custom_exits: {}, admin_panel_url: '', workbench_customization: {}, native_orchestrator: {},
    };
  }

  function detailFor(id) {
    const thread = threadFor(id), messages = messagesFor(id);
    return {
      thread: clone(thread), messages: clone(messages), compact_events: [], compaction_status: null,
      has_more_messages: false, version: 'flow-' + id, before: null,
    };
  }

  function send(threadId, payload) {
    frames.push({threadId, type: payload.type, keys: Object.keys(payload).sort()});
    const text = JSON.stringify(payload);
    for (const ws of sockets) {
      if (ws._threadId === threadId && ws.readyState === WebSocket.OPEN) ws.send(text);
    }
  }

  function resolveStaticFile(relative) {
    const bases = [STATIC_DIR];
    if (path.resolve(DEFAULT_STATIC_DIR) !== path.resolve(STATIC_DIR)) bases.push(DEFAULT_STATIC_DIR);
    for (const base of bases) {
      const file = path.resolve(base, relative);
      if (!file.startsWith(base + path.sep)) continue;
      if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({method: req.method, path: url.pathname});
    try {
      if (url.pathname === '/api/auth/status') return json(res, auth);
      if (url.pathname === '/api/bootstrap') return json(res, bootstrap());
      if (url.pathname === '/api/ui-prefs') return json(res, {ui_prefs: clone(uiPrefs)});
      if (url.pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [clone(mainThread)]});
      const forkMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/messages\/(\d+)\/fork$/);
      if (forkMatch && req.method === 'POST') {
        assert.equal(forkMatch[1], MAIN_ID, '仅允许从主对话分叉');
        return json(res, {thread: clone(branchThread)});
      }
      const threadMatch = url.pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch && req.method === 'GET') {
        const id = decodeURIComponent(threadMatch[1]);
        if (!threadFor(id)) return json(res, {detail: 'Thread not found'}, 404);
        return json(res, detailFor(id));
      }
      if (url.pathname === '/api/overview' || url.pathname === '/api/health') return json(res, {});
      if (url.pathname.startsWith('/api/')) return json(res, {});
      if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
      if (url.pathname === '/sw.js') {
        return res.writeHead(204, {'Content-Type': 'application/javascript; charset=utf-8'}).end();
      }
      const relative = url.pathname === '/' ? 'index.html'
        : url.pathname.startsWith('/static/') ? url.pathname.slice('/static/'.length)
          : url.pathname.replace(/^\//, '');
      const file = resolveStaticFile(relative);
      if (!file) return json(res, {detail: 'Not Found'}, 404);
      const bytes = fs.readFileSync(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch (error) {
      return json(res, {detail: String(error.message || error)}, 500);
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
    const threadId = match ? decodeURIComponent(match[1]) : '';
    ws._threadId = threadId;
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => {});
    ws.on('message', data => {
      if (String(data) === 'ping' && ws.readyState === WebSocket.OPEN) ws.send('pong');
    });
    if (threadFor(threadId)) {
      const detail = detailFor(threadId);
      ws.send(JSON.stringify({
        type: 'snapshot', thread: detail.thread, messages: detail.messages,
        compact_events: [], compaction_status: null, version: detail.version,
      }));
    }
  });

  return {
    server, frames, requests,
    reset() {
      for (const ws of sockets) { try { ws.terminate(); } catch (_) {} }
      sockets.clear();
      frames.length = 0;
      requests.length = 0;
      mainThread = makeThread(MAIN_ID);
      branchThread = makeThread(BRANCH_ID, MAIN_ID);
      mainMessages = initialMainMessages();
      branchMessages = initialBranchMessages();
    },
    emitUpdate(threadId, state) {
      const thread = threadFor(threadId), messages = messagesFor(threadId);
      const msg = messages.find(item => item.id === assistantIdFor(threadId));
      assert.ok(thread && msg, '夹具线程或助手消息不存在：' + threadId);
      const stageMetrics = {
        current_phase: state.phase,
        trace_stream: clone(state.trace),
        thinking_ms: state.thinking_ms,
        prompt_dispatched: true,
        ...(state.first_body_ms != null ? {first_body_ms: state.first_body_ms} : {}),
      };
      Object.assign(msg, {
        status: 'streaming', content: state.content, thinking: state.thinking,
        tool_events: clone(state.tools), stage_metrics: clone(stageMetrics),
      });
      send(threadId, {
        type: 'turn_update', thread_id: threadId, message_id: msg.id,
        content: msg.content, thinking: msg.thinking, tool_events: clone(msg.tool_events),
        telemetry: {
          current_phase: state.phase, stage_metrics: clone(stageMetrics),
          elapsed_ms: state.elapsed_ms || 0, prompt_dispatched: true,
        },
      });
    },
    completeTurn(threadId, state, finalContent) {
      const thread = threadFor(threadId), messages = messagesFor(threadId);
      const msg = messages.find(item => item.id === assistantIdFor(threadId));
      assert.ok(thread && msg, '夹具线程或助手消息不存在：' + threadId);
      const tools = state.tools.map(tool => ({...tool, status: 'done'}));
      const stageMetrics = {
        current_phase: 'answer',
        trace_stream: clone(state.trace),
        thinking_ms: state.thinking_ms,
        prompt_dispatched: true,
        ...(state.first_body_ms != null ? {first_body_ms: state.first_body_ms} : {}),
      };
      Object.assign(msg, {
        status: 'done', content: finalContent, thinking: state.thinking,
        tool_events: clone(tools), stage_metrics: clone(stageMetrics),
      });
      Object.assign(thread, {running: 0, active_turn_id: null, last_status: 'done', last_msg_id: msg.id});
      send(threadId, {
        type: 'turn_done', thread_id: threadId, message_id: msg.id, status: 'done',
        content: finalContent, thread: clone(thread),
      });
    },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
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

// 读取主对话或侧边对话卡片的当前状态；缺失节点以可读字段返回，交由断言报告。
function readProbe({rootSelector, msgId}) {
  const round = value => Math.round(Number(value) * 100) / 100;
  const root = document.querySelector(rootSelector);
  const card = root?.querySelector(`article[data-msg-id="${msgId}"]`) || root?.querySelector(`[data-msg-id="${msgId}"]`);
  const det = card?.querySelector('details.codex-worklog');
  const summary = det?.querySelector(':scope > summary');
  const label = summary?.querySelector('.worklog-sum-label');
  const sc = document.getElementById('chatScroll');
  const floor = sc?.querySelector('.chat-reading-floor');
  const anchor = window.__qaAnchor;
  const scroller = rootSelector === '#branchLog' ? document.getElementById('branchLog') : sc;
  const prose = card?.querySelector('[data-prose-idx]');
  const toolDetails = card ? [...card.querySelectorAll('details.tool-step')] : [];
  return {
    hasCard: Boolean(card),
    cardHeight: card ? round(card.getBoundingClientRect().height) : 0,
    detExists: Boolean(det),
    open: det ? det.open === true : null,
    hasOpenAttr: det ? det.hasAttribute('open') : null,
    liveViewport: det ? det.classList.contains('is-live-viewport') : null,
    isFolding: Boolean(card?.querySelector('.codex-worklog.is-folding')),
    expandBtn: Boolean(card?.querySelector('[data-expand-live-think], .worklog-expand-btn')),
    floorHeight: floor ? round(floor.getBoundingClientRect().height) : 0,
    anchorTop: anchor && anchor.isConnected ? round(anchor.getBoundingClientRect().top) : null,
    scrollTop: scroller ? round(scroller.scrollTop) : null,
    scrollHeight: scroller ? round(scroller.scrollHeight) : null,
    clientHeight: scroller ? round(scroller.clientHeight) : null,
    gap: scroller ? round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) : null,
    toolSteps: toolDetails.length,
    toolStatuses: toolDetails.map(item => item.dataset.status || ''),
    provisional: card?.querySelector('[data-provisional-commentary="1"]')?.textContent || '',
    proseText: prose?.textContent || '',
    proseHidden: prose ? prose.hidden === true || getComputedStyle(prose).display === 'none' : null,
    thinkingText: card?.querySelector('.worklog-think-prose')?.textContent || '',
    summaryText: summary?.textContent?.replace(/\s+/g, ' ').trim() || '',
    summaryHeight: summary ? round(summary.getBoundingClientRect().height) : 0,
    summaryLineHeight: summary ? round(Number.parseFloat(getComputedStyle(summary).lineHeight) || 0) : 0,
    summaryLabelWhiteSpace: label ? getComputedStyle(label).whiteSpace : '',
    worklogText: det?.querySelector('.worklog-body')?.textContent?.slice(0, 600) || '',
    rootScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body?.scrollWidth || 0,
    innerWidth: window.innerWidth,
    backBottomVisible: !document.getElementById('backBottom')?.hidden,
    branchVisible: !document.getElementById('branchPane')?.hidden,
  };
}

function buildEvents(bodyText = LONG_BODY) {
  // 每个事件都携带完整快照，便于服务端模拟真实 turn_update。
  const state = {thinking: '', content: '', tools: [], trace: [], phase: 'thinking', thinking_ms: 0, first_body_ms: null, elapsed_ms: 0};
  const events = [];
  const push = (label, mutate, wait, streaming = true) => {
    mutate(state);
    events.push({label, state: clone(state), wait, streaming});
  };
  push('thinking-1', s => {
    s.thinking = THINKING_PART1;
    s.phase = 'thinking';
    s.thinking_ms = 1200;
    s.elapsed_ms = 1200;
    s.trace = [{id: 'th_flow', kind: 'thinking', text: s.thinking, ts_ms: 0, duration_ms: 1200}];
  }, s => s.thinkingText.includes('增量思考第一段'));
  push('thinking-2', s => {
    s.thinking = THINKING_PART2;
    s.phase = 'thinking';
    s.thinking_ms = 2400;
    s.elapsed_ms = 2400;
    s.trace = [{id: 'th_flow', kind: 'thinking', text: s.thinking, ts_ms: 0, duration_ms: 2400}];
  }, s => s.thinkingText.includes('第二阶段'));
  push('tool-1', s => {
    s.phase = 'tools';
    s.tools = [makeTool(0, 'running')];
    s.trace = [...s.trace, {id: 'tr_tool_1', kind: 'tool', tool_id: 'flow-tool-1', text: '', ts_ms: 2400, duration_ms: 0}];
  }, s => s.toolSteps >= 1);
  push('tool-2', s => {
    s.phase = 'tools';
    s.tools = [makeTool(0, 'done', '已确认渲染入口'), makeTool(1, 'running')];
    s.trace = [...s.trace, {id: 'tr_tool_2', kind: 'tool', tool_id: 'flow-tool-2', text: '', ts_ms: 2600, duration_ms: 0}];
  }, s => s.toolSteps >= 2);
  push('tool-3', s => {
    s.phase = 'tools';
    s.tools = [makeTool(0, 'done', '已确认渲染入口'), makeTool(1, 'done', '1 passed'), makeTool(2, 'running')];
    s.trace = [...s.trace, {id: 'tr_tool_3', kind: 'tool', tool_id: 'flow-tool-3', text: '', ts_ms: 2800, duration_ms: 0}];
  }, s => s.toolSteps >= 3);
  push('commentary', s => {
    s.phase = 'commentary';
    s.tools = [makeTool(0, 'done', '已确认渲染入口'), makeTool(1, 'done', '1 passed'), makeTool(2, 'done', '2 matches')];
    s.content = PROVISIONAL_TEXT;
    s.thinking_ms = 3600;
    s.elapsed_ms = 3600;
    s.trace = [{id: 'th_flow', kind: 'thinking', text: s.thinking, ts_ms: 0, duration_ms: 3600}, ...s.trace.slice(1)];
  }, s => s.provisional.includes('过渡正文与正文晋升边界'));
  push('promote', s => {
    s.phase = 'answer';
    s.content = bodyText;
    s.thinking_ms = 4200;
    s.first_body_ms = 3200;
    s.elapsed_ms = 4200;
  }, s => s.proseText.includes('思考流验收正文') && !s.provisional);
  push('tool-4', s => {
    s.phase = 'tools';
    s.tools = [...s.tools, makeTool(3, 'running')];
    s.trace = [...s.trace, {id: 'tr_tool_4', kind: 'tool', tool_id: 'flow-tool-4', text: '', ts_ms: 4400, duration_ms: 0}];
  }, s => s.toolSteps >= 4);
  push('tool-4-done', s => {
    s.phase = 'writing';
    s.tools = s.tools.map((tool, index) => index === 3 ? {...tool, status: 'done', output: '已复核侧边对话'} : tool);
    s.thinking_ms = 4800;
    s.elapsed_ms = 4800;
    s.trace = [{id: 'th_flow', kind: 'thinking', text: s.thinking, ts_ms: 0, duration_ms: 4800}, ...s.trace.slice(1)];
  }, s => s.toolSteps >= 4 && s.toolStatuses[3] === 'done');
  return {events, finalState: clone(state)};
}

async function waitForProbe(probe, predicate, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await probe();
    if (predicate(last)) return last;
    await pause(25);
  }
  throw new Error(`等待超时：${label}；最后状态=${JSON.stringify(last)}`);
}

async function waitFrames(page, count = 2) {
  await page.evaluate(n => new Promise(resolve => {
    let left = n;
    const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }), count);
}

async function openMainPage(browser, origin, viewport, errors) {
  const context = await browser.newContext({
    viewport: {width: viewport.width, height: viewport.height},
    deviceScaleFactor: 1,
    hasTouch: viewport.hasTouch,
    isMobile: viewport.isMobile,
    userAgent: viewport.userAgent,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  // 跳过首次引导遮罩并关闭通知弹窗，避免遮挡摘要点击。
  await page.addInitScript(() => {
    try {
      localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
      localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({task_popup_notify: false, browser_notify: false}));
    } catch (_) {}
  });
  page.on('console', message => {
    if (message.type() === 'error') errors.push('console.error: ' + message.text().slice(0, 1000));
  });
  page.on('pageerror', error => errors.push('pageerror: ' + String(error?.message || error).slice(0, 1000)));
  await page.goto(`${origin}/?thread=${MAIN_ID}&viewport=${viewport.name}`, {waitUntil: 'domcontentloaded', timeout: 20000});
  await page.waitForFunction(() => document.readyState === 'complete'
    && document.querySelector('#chatStream article[data-msg-id="3728"]') !== null
    && document.querySelector('#lockOverlay')?.hidden === true, null, {timeout: 15000});
  await page.evaluate(() => document.fonts?.ready?.then(() => true));
  await waitForProbe(
    () => page.evaluate(readProbe, {rootSelector: '#chatStream', msgId: String(ASSISTANT_ID)}),
    sample => sample.hasCard && sample.clientHeight > 0 && sample.gap <= 2,
    '主对话首屏与初始贴底',
  );
  return {context, page};
}

async function runMainScenario(browser, fixture, origin, viewport, mode) {
  fixture.reset();
  const errors = [];
  const {context, page} = await openMainPage(browser, origin, viewport, errors);
  const rootSelector = '#chatStream';
  const msgId = String(ASSISTANT_ID);
  const probe = () => page.evaluate(readProbe, {rootSelector, msgId});
  try {
    if (mode === 'A') {
      // 用户向上翻离底部约 200px，进入非贴底阅读状态；初始落底 rAF 尚未结束时重试直到释放跟随。
      await waitFrames(page, 2);
      let leftFollow = false;
      for (let attempt = 0; attempt < 25 && !leftFollow; attempt++) {
        await page.evaluate(() => {
          const sc = document.getElementById('chatScroll');
          sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 200);
          sc.dispatchEvent(new Event('scroll'));
        });
        await pause(60);
        leftFollow = await page.evaluate(() => !document.getElementById('backBottom')?.hidden);
      }
      assert.ok(leftFollow, `${viewport.name} 场景 A 未能离开底部进入非贴底阅读状态`);
      await waitFrames(page, 2);
      const anchorInfo = await page.evaluate(() => {
        const sc = document.getElementById('chatScroll');
        const scRect = sc.getBoundingClientRect();
        const card = document.querySelector('#chatStream article[data-msg-id="3728"]');
        const nodes = [...document.querySelectorAll('#chatStream p, #chatStream li, #chatStream .user-pill, #chatStream .asst-head')];
        let best = null, bestTop = Infinity;
        for (const node of nodes) {
          if (card?.contains(node)) continue;
          const r = node.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (r.top < scRect.top + 40 || r.bottom > scRect.bottom - 40) continue;
          if (r.top < bestTop) { bestTop = r.top; best = node; }
        }
        window.__qaAnchor = best;
        return {
          found: Boolean(best),
          top: best ? Math.round(best.getBoundingClientRect().top * 100) / 100 : null,
          text: best?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 60) || '',
        };
      });
      assert.ok(anchorInfo.found, `${viewport.name} 场景 A 未找到视口内阅读锚点`);
    } else {
      // 贴底跟随：逐帧采样滚动间隙。
      await page.evaluate(() => {
        window.__qaGap = {max: 0, frames: 0, violations: [], stopped: false};
        const sc = document.getElementById('chatScroll');
        const tick = () => {
          if (window.__qaGap.stopped) return;
          const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
          window.__qaGap.frames++;
          if (gap > window.__qaGap.max) window.__qaGap.max = gap;
          if (gap > 2 && window.__qaGap.violations.length < 20) {
            window.__qaGap.violations.push({gap: round(gap), at: Math.round(performance.now())});
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    }

    const {events, finalState} = buildEvents(LONG_BODY);
    const samples = [];
    const record = async (label, streaming) => {
      await waitFrames(page, 2);
      const sample = await probe();
      sample.label = label;
      sample.streaming = streaming;
      samples.push(sample);
      return sample;
    };
    const threadId = MAIN_ID;
    for (const event of events) {
      fixture.emitUpdate(threadId, event.state);
      await waitForProbe(probe, event.wait, `${viewport.name} 场景${mode} 事件 ${event.label}`);
      const sample = await record(event.label, true);
      // 旧产物在运行中会挂 is-live-viewport；尽早失败以便旧产物验证快速结束。
      assert.equal(sample.liveViewport, false,
        `${viewport.name} 场景${mode} 事件 ${event.label}：streaming 期间出现 is-live-viewport`);
      assert.equal(sample.open, true,
        `${viewport.name} 场景${mode} 事件 ${event.label}：streaming 期间思考区被收起（运行中不得折叠）`);
      if (mode === 'A' && event.label === 'commentary') {
        await page.screenshot({path: path.join(SHOT_DIR, `${viewport.name}-streaming.png`), fullPage: false});
      }
      if (mode === 'B' && event.label === 'commentary') {
        await page.screenshot({path: path.join(FOLLOW_DIR, `${viewport.name}-streaming.png`), fullPage: false});
      }
    }
    fixture.completeTurn(threadId, finalState, FINAL_CONTENT);
    await waitForProbe(probe, sample => sample.open === false
      && sample.summaryText.length > 0 && /已处理|用时|思考过程/.test(sample.summaryText)
      && sample.proseText.includes('最终回答已生成'),
    `${viewport.name} 场景${mode} done 收起`);
    const done = await record('done', false);
    if (mode === 'A') {
      await page.screenshot({path: path.join(SHOT_DIR, `${viewport.name}-done.png`), fullPage: false});
    }
    if (mode === 'B') {
      await page.screenshot({path: path.join(FOLLOW_DIR, `${viewport.name}-done.png`), fullPage: false});
    }
    // done 后多等一会儿再取一次，确认不会重新弹开。
    await pause(280);
    await waitFrames(page, 2);
    const doneStable = await probe();
    doneStable.label = 'done-stable';
    doneStable.streaming = false;
    samples.push(doneStable);

    const streamingSamples = samples.filter(sample => sample.streaming);
    assert.ok(streamingSamples.length === events.length, '每个 streaming 事件都应有采样记录');
    for (const sample of streamingSamples) {
      assert.equal(sample.liveViewport, false, `${viewport.name} 场景${mode} ${sample.label}：出现 is-live-viewport`);
      assert.equal(sample.open, true, `${viewport.name} 场景${mode} ${sample.label}：运行中被收起`);
      assert.equal(sample.expandBtn, false, `${viewport.name} 场景${mode} ${sample.label}：出现旧展开按钮`);
      assert.equal(sample.isFolding, false, `${viewport.name} 场景${mode} ${sample.label}：出现折叠过渡类`);
      assert.ok(sample.rootScrollWidth <= sample.innerWidth + 1,
        `${viewport.name} 场景${mode} ${sample.label}：页面横向溢出 ${sample.rootScrollWidth}/${sample.innerWidth}`);
      assert.ok(sample.bodyScrollWidth <= sample.innerWidth + 1,
        `${viewport.name} 场景${mode} ${sample.label}：body 横向溢出 ${sample.bodyScrollWidth}/${sample.innerWidth}`);
    }
    // 卡片高度在 streaming 期间单调不减（允许亚像素误差）。
    for (let i = 1; i < streamingSamples.length; i++) {
      const prev = streamingSamples[i - 1], curr = streamingSamples[i];
      assert.ok(curr.cardHeight >= prev.cardHeight - 0.5,
        `${viewport.name} 场景${mode} 卡片高度回退：${prev.label}=${prev.cardHeight} -> ${curr.label}=${curr.cardHeight}`);
    }
    assert.ok(streamingSamples.at(-1).cardHeight > streamingSamples[0].cardHeight + 20,
      `${viewport.name} 场景${mode} 卡片高度未随流式内容增长`);
    // 垫块高度在 streaming 期间保持恒定。
    const floorHeights = streamingSamples.map(sample => sample.floorHeight);
    assert.ok(Math.max(...floorHeights) - Math.min(...floorHeights) <= 0.5,
      `${viewport.name} 场景${mode} .chat-reading-floor 高度变化：${JSON.stringify(floorHeights)}`);
    if (mode === 'A') {
      const anchorTops = streamingSamples.map(sample => sample.anchorTop);
      assert.ok(anchorTops.every(top => typeof top === 'number'),
        `${viewport.name} 场景 A 阅读锚点丢失：${JSON.stringify(anchorTops)}`);
      const drift = Math.max(...anchorTops) - Math.min(...anchorTops);
      assert.ok(drift <= 2,
        `${viewport.name} 场景 A 阅读锚点 top 漂移 ${drift}px（应 ≤2px）：${JSON.stringify(anchorTops)}`);
    } else {
      const gapStats = await page.evaluate(() => {
        window.__qaGap.stopped = true;
        return {max: window.__qaGap.max, frames: window.__qaGap.frames, violations: window.__qaGap.violations};
      });
      assert.ok(gapStats.frames > 0, `${viewport.name} 场景 B 未采到滚动帧`);
      assert.ok(gapStats.max <= 2,
        `${viewport.name} 场景 B 逐帧滚动间隙超过 2px：max=${gapStats.max}，样本=${JSON.stringify(gapStats.violations)}`);
      for (const sample of samples) {
        assert.ok(sample.gap <= 2, `${viewport.name} 场景 B ${sample.label} 未贴底：gap=${sample.gap}`);
      }
    }
    // 开合状态：streaming 0 次 true->false，done 恰好一次 true->false。
    let streamingCloseTransitions = 0;
    for (let i = 1; i < streamingSamples.length; i++) {
      if (streamingSamples[i - 1].open === true && streamingSamples[i].open === false) streamingCloseTransitions++;
    }
    assert.equal(streamingCloseTransitions, 0,
      `${viewport.name} 场景${mode} streaming 期间出现 ${streamingCloseTransitions} 次 open->closed`);
    const ordered = [...streamingSamples, done, doneStable];
    let closeTransitions = 0, reopenTransitions = 0;
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i - 1].open === true && ordered[i].open === false) closeTransitions++;
      if (ordered[i - 1].open === false && ordered[i].open === true) reopenTransitions++;
    }
    assert.equal(closeTransitions, 1,
      `${viewport.name} 场景${mode} done 后 open true->false 次数应为 1，实际 ${closeTransitions}`);
    assert.equal(reopenTransitions, 0, `${viewport.name} 场景${mode} done 后出现重新展开`);
    assert.equal(done.open, false, `${viewport.name} 场景${mode} done 后应收起`);
    assert.equal(doneStable.open, false, `${viewport.name} 场景${mode} done 稳定后仍应收起`);
    // 摘要单行、文案正确、可点开查看完整过程。
    assert.ok(done.summaryHeight <= 34,
      `${viewport.name} 场景${mode} done 摘要不是单行：height=${done.summaryHeight} lineHeight=${done.summaryLineHeight}`);
    assert.equal(done.summaryLabelWhiteSpace, 'nowrap', `${viewport.name} 场景${mode} done 摘要标签未禁止换行`);
    assert.match(done.summaryText, /已处理|用时|思考过程/, `${viewport.name} 场景${mode} done 摘要文案异常：${done.summaryText}`);
    assert.match(done.summaryText, /4\s*(?:个工具|步)/, `${viewport.name} 场景${mode} done 摘要工具数异常：${done.summaryText}`);
    await page.locator(`${rootSelector} article[data-msg-id="${msgId}"] details.codex-worklog > summary`).click({timeout: 5000});
    const expanded = await waitForProbe(probe, sample => sample.open === true
      && sample.toolSteps >= 4 && sample.thinkingText.includes('第二阶段'),
    `${viewport.name} 场景${mode} 点击摘要展开完整过程`);
    assert.equal(expanded.liveViewport, false, `${viewport.name} 场景${mode} 展开后仍不应出现 is-live-viewport`);
    assert.deepEqual(errors, [], `${viewport.name} 场景${mode} 存在 console.error / pageerror：${JSON.stringify(errors)}`);
    console.log(`通过  ${viewport.name} 场景${mode}｜streaming ${streamingSamples.length} 事件始终展开｜done 收起 1 次｜摘要可展开｜0 错误`);
    return {samples, done};
  } finally {
    await context.close().catch(() => {});
  }
}

async function runBranchScenario(browser, fixture, origin, viewport) {
  fixture.reset();
  const errors = [];
  const {context, page} = await openMainPage(browser, origin, viewport, errors);
  const rootSelector = '#branchLog';
  const msgId = String(BRANCH_ASSISTANT_ID);
  const probe = () => page.evaluate(readProbe, {rootSelector, msgId});
  try {
    await page.locator('[data-fork="100"]').click({timeout: 5000});
    await page.waitForFunction(() => !document.getElementById('branchPane')?.hidden
      && document.querySelector('#branchLog article[data-msg-id="21"]') !== null, null, {timeout: 10000});
    await waitForProbe(probe, sample => sample.hasCard, '侧边对话卡片就绪');

    const {events, finalState} = buildEvents(LONG_BODY);
    const samples = [];
    for (const event of events) {
      fixture.emitUpdate(BRANCH_ID, event.state);
      await waitForProbe(probe, event.wait, `侧边对话事件 ${event.label}`);
      await waitFrames(page, 2);
      const sample = await probe();
      sample.label = event.label;
      sample.streaming = true;
      samples.push(sample);
      assert.equal(sample.liveViewport, false,
        `侧边对话事件 ${event.label}：streaming 期间出现 is-live-viewport`);
      assert.equal(sample.open, true,
        `侧边对话事件 ${event.label}：streaming 期间思考区被收起（运行中不得折叠）`);
      if (event.label === 'commentary') {
        await page.screenshot({path: path.join(FOLLOW_DIR, 'branch-streaming.png'), fullPage: false});
      }
    }
    fixture.completeTurn(BRANCH_ID, finalState, FINAL_CONTENT);
    await waitForProbe(probe, sample => sample.open === false
      && sample.summaryText.length > 0 && /已处理|用时|思考过程/.test(sample.summaryText)
      && sample.proseText.includes('最终回答已生成'),
    '侧边对话 done 收起');
    await waitFrames(page, 2);
    const done = await probe();
    done.label = 'done';
    done.streaming = false;
    samples.push(done);
    await pause(280);
    await waitFrames(page, 2);
    const doneStable = await probe();
    doneStable.label = 'done-stable';
    doneStable.streaming = false;
    samples.push(doneStable);

    const streamingSamples = samples.filter(sample => sample.streaming);
    assert.ok(streamingSamples.length === events.length, '侧边对话每个 streaming 事件都应有采样记录');
    for (const sample of streamingSamples) {
      assert.equal(sample.liveViewport, false, `侧边对话 ${sample.label}：出现 is-live-viewport`);
      assert.equal(sample.open, true, `侧边对话 ${sample.label}：运行中被收起`);
      assert.equal(sample.expandBtn, false, `侧边对话 ${sample.label}：出现旧展开按钮`);
    }
    let streamingCloseTransitions = 0;
    for (let i = 1; i < streamingSamples.length; i++) {
      if (streamingSamples[i - 1].open === true && streamingSamples[i].open === false) streamingCloseTransitions++;
    }
    assert.equal(streamingCloseTransitions, 0,
      `侧边对话 streaming 期间出现 ${streamingCloseTransitions} 次 open->closed`);
    const ordered = [...streamingSamples, done, doneStable];
    let closeTransitions = 0, reopenTransitions = 0;
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i - 1].open === true && ordered[i].open === false) closeTransitions++;
      if (ordered[i - 1].open === false && ordered[i].open === true) reopenTransitions++;
    }
    assert.equal(closeTransitions, 1, `侧边对话 done 后 open true->false 次数应为 1，实际 ${closeTransitions}`);
    assert.equal(reopenTransitions, 0, '侧边对话 done 后出现重新展开');
    assert.equal(done.open, false, '侧边对话 done 后应收起');
    assert.equal(doneStable.open, false, '侧边对话 done 稳定后仍应收起');
    assert.ok(done.summaryHeight <= 34,
      `侧边对话 done 摘要不是单行：height=${done.summaryHeight} lineHeight=${done.summaryLineHeight}`);
    assert.equal(done.summaryLabelWhiteSpace, 'nowrap', '侧边对话 done 摘要标签未禁止换行');
    assert.match(done.summaryText, /已处理|用时|思考过程/, `侧边对话 done 摘要文案异常：${done.summaryText}`);
    await page.screenshot({path: path.join(FOLLOW_DIR, 'branch-done.png'), fullPage: false});
    await page.locator(`${rootSelector} article[data-msg-id="${msgId}"] details.codex-worklog > summary`).click({timeout: 5000});
    const expanded = await waitForProbe(probe, sample => sample.open === true
      && sample.toolSteps >= 4 && sample.thinkingText.includes('第二阶段'),
    '侧边对话点击摘要展开完整过程');
    assert.equal(expanded.liveViewport, false, '侧边对话展开后仍不应出现 is-live-viewport');
    assert.deepEqual(errors, [], `侧边对话存在 console.error / pageerror：${JSON.stringify(errors)}`);
    console.log('通过  侧边对话 #branchPane｜streaming 始终展开｜done 收起 1 次｜摘要可展开｜0 错误');
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少静态产物：' + path.join(STATIC_DIR, name));
  }
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  fs.mkdirSync(FOLLOW_DIR, {recursive: true});
  const fixture = createFixture();
  let browser = null;
  let browserServer = null;
  let origin = null;
  try {
    origin = await fixture.listen();
    browserServer = await chromium.launchServer({
      headless: true,
      executablePath: CHROMIUM,
      args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage', '--disable-background-networking'],
      timeout: 20000,
    });
    browser = await chromium.connect({wsEndpoint: browserServer.wsEndpoint()});
    for (const viewport of VIEWPORTS) {
      await runMainScenario(browser, fixture, origin, viewport, 'A');
      await runMainScenario(browser, fixture, origin, viewport, 'B');
    }
    await runBranchScenario(browser, fixture, origin, VIEWPORTS[0]);
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (browserServer) await browserServer.close(); } catch (_) {}
    try { await fixture.close(); } catch (_) {}
  }
  console.log(`思考流浏览器回归全部通过；截图目录：${SHOT_DIR}`);
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
