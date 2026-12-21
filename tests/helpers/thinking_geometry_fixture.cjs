'use strict';

// Thinking-geometry replay fixture. Serves the selected production static tree
// byte-for-byte and speaks the small HTTP/WebSocket contract used by the app.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {WebSocketServer, WebSocket} = require(process.env.GEOMETRY_WS_MODULE
  || '/data/apps/crewdeck-hub/.node24-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/ws');

const THREAD_ID = 'a1b2c3d4e5f6';
const MESSAGE_ID = 3728;
const THINKING = `**核对统一 DOM 契约**

先确认外层卡片、摘要、计时槽与内滚视窗各自的责任边界。外层高度必须从首个非空思考帧起保持稳定，摘要节点不能随 Markdown 增长被替换。

## 检查滚动锚点

- 外层滚动容器只负责对话历史与最终贴底
- 思考面板内部负责展示正在增长的思考文本
- 用户上滑阅读后，自动跟随必须让位于用户意图
- 工具调用插入与移除不得改变摘要左缘

\`\`\`js
const geometry = {
  outerHeight: 'fixed-on-first-frame',
  summary: 'stable-node',
  timer: 'textContent-only',
  fold: 'single-controller'
};
\`\`\`

## 验证工具与正文晋升

中途插入一个工具调用，检查时间线、状态标签和面板内部贴底是否同时工作。随后先出现 provisional commentary，再晋升正文；晋升前后的变化必须发生在采样区间之外。

最后继续检查多段 Markdown、列表、代码块与长文本组合下是否仍有横向溢出，并确认自动折叠只发生一次。`.repeat(2);
const ANSWER = `**几何验收完成**

思考流式期间，外层卡片、摘要与计时槽保持稳定；内层视窗贴底且尊重用户上滑。

- 单一控制器完成一次折叠
- 计时文本不触发结构 morph
- 工具调用与正文晋升均无残留跳动

最终答案继续增长两秒，验证完成态不会把思考区重新撑开。`.repeat(5);
const PROVISIONAL = '正在核对思考区几何与滚动锚点。';
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.webmanifest': 'application/manifest+json',
};
const clone = value => JSON.parse(JSON.stringify(value));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createGeometryFixture({staticRoot}) {
  assert.ok(staticRoot && fs.existsSync(path.join(staticRoot, 'index.html')), '静态根目录缺少 index.html：' + staticRoot);
  const staticDir = path.resolve(staticRoot);
  const runs = new Map();
  const sockets = new Set();
  const requests = [];
  const wsFrames = [];
  let sequence = 0;
  const auth = {
    access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
    unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true,
    min_password_len: 8, retry_after: 0,
  };
  const nowSec = () => Math.floor(Date.now() / 1000);
  function historyMessages(run) {
    const rows = [];
    for (let i = 0; i < 7; i++) {
      const id = 5000 + i * 2;
      rows.push({id, thread_id: THREAD_ID, role: 'user', status: 'done',
        content: `历史第 ${i + 1} 轮：核对流式思考、工具步骤和贴底行为。`, created_at: run.createdAt - 600 + i * 20});
      rows.push({id: id + 1, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
        status: 'done', content: `历史回复 ${i + 1}：` + '这是用于撑满滚动容器的历史正文，包含足够多的换行与段落。\n\n'.repeat(14),
        thinking: '历史思考内容。'.repeat(24), tool_events: [], stage_metrics: {}, created_at: run.createdAt - 599 + i * 20});
    }
    return rows;
  }
  function makeRun(config = {}) {
    const id = ++sequence;
    const run = {
      id, config, createdAt: nowSec() - (config.mode === 'tail-bounce' ? 768 : 0), done: false, thinking: config.mode === 'probe' ? THINKING : '',
      content: config.mode === 'tail-bounce' ? ANSWER.slice(0, 900) : '', toolEvents: [], metrics: {current_phase: 'thinking', trace_stream: [], thinking_ms: 0, prompt_dispatched: true},
      timer: null, socket: null, readyAt: 0, startAt: 0, sentDone: false, lastTick: -1, paused: false,
    };
    runs.set(id, run);
    if (config.mode === 'tail-bounce') buildReplayState(run, 0);
    return run;
  }
  function currentMessage(run) {
    return {
      id: MESSAGE_ID, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: run.done ? 'done' : 'streaming', content: run.content, thinking: run.thinking,
      tool_events: clone(run.toolEvents), subagent_runs: run.config.mode === 'tail-bounce' ? run.subagentRuns || [] : undefined,
      stage_metrics: clone(run.metrics), created_at: run.createdAt,
      duration_ms: run.done ? 10900 : Math.max(0, Date.now() - run.createdAt * 1000),
      input_tokens: 1200, cached_tokens: 0, output_tokens: 900, reasoning_tokens: 320, cost_usd: 0.0004,
    };
  }
  function threadRow(run) {
    return {
      id: THREAD_ID, title: '思考区几何流式验收', workspace_dir: '/fixture/workspace',
      preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
      preferred_exit: 'auto', permission_mode: 'auto', running: !run.done, compacting: false,
      queued_count: 0, unread_done: 0, last_status: run.done ? 'done' : 'running',
      last_msg_id: MESSAGE_ID, created_at: run.createdAt - 60, updated_at: nowSec(),
      active_turn_id: run.done ? null : MESSAGE_ID, supports_steer: true, supports_interrupt: true,
      running_input_mode: 'steer',
    };
  }
  function detail(run) {
    return {thread: threadRow(run), messages: [...historyMessages(run), currentMessage(run)],
      compact_events: [], compaction_status: null, version: 'geometry-' + run.id, before: null};
  }
  function bootstrap(run) {
    return {
      engine_ui_meta: {}, context_windows: {}, threads_version: 'geometry-' + run.id,
      thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
      discovered_engines: [], installed_discovered_clis: [], engine_accounts: [],
      gateway_bindings: {}, gateway_model_efforts: {}, default_account_meta: {}, custom_providers: [],
      dots_enabled: false, dots_summary: {}, exits: [], workspaces: [{name: 'Fixture', path: '/fixture/workspace'}],
      threads: [threadRow(run)], pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
      peer: null, has_passcode: false, auth,
      ui_prefs: {thinking_display: 'auto', auto_translate_thinking: false, hide_thinking: false,
        sidebar_mode: 'flat', task_popup_notify: false, browser_notify: false},
      remote_quota_presets: [], provider_presets: [], local_title_models: [], model_metadata_overrides: {},
      model_pricing: {}, local_gateways: {}, gateway_plugin_config: {}, custom_exits: {},
      admin_panel_url: '', workbench_customization: {}, native_orchestrator: {},
    };
  }
  function json(res, value, status = 200) {
    res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'})
      .end(JSON.stringify(value));
  }
  function runFor(req, url) {
    const queryRun = Number(url.searchParams.get('run'));
    const cookie = String(req.headers.cookie || '').match(/(?:^|;\s*)qa_run=(\d+)/);
    return runs.get(queryRun) || runs.get(Number(cookie?.[1])) || null;
  }
  function telemetry(run, t) {
    return {
      current_phase: run.metrics.current_phase, stage_metrics: clone(run.metrics), elapsed_ms: Math.round(t * 1000),
      last_api_step: 'fixture.step', input_tokens: 1200, cached_tokens: 0,
      output_tokens: 900, reasoning_tokens: 320, cost_usd: 0.0004,
    };
  }
  function send(run, payload) {
    wsFrames.push({runId: run.id, type: payload.type, keys: Object.keys(payload).sort()});
    if (run.socket?.readyState === WebSocket.OPEN) run.socket.send(JSON.stringify(payload));
  }
  function buildReplayState(run, t) {
    // 尾部跳动回归：正文与思考完全定格，只改变工具活动、并行数与运行脚本状态。
    if (run.config.mode === 'tail-bounce') {
      const script = Math.floor(t * 1.4) % 2 === 1;
      run.content = ANSWER.slice(0, 900);
      run.thinking = THINKING;
      run.toolEvents = (Math.floor(t * 1.4) % 2 === 1 ? [] : Array.from({length: 8}, (_, index) => ({
        id: `bounce-tool-${index}`, name: script ? 'bash' : 'delegate_task',
        title: script ? '运行脚本' : 'Pi Coding Agent (STEP)',
        detail: JSON.stringify({path: `static/src/${index}_fixture.js`, parallel: index + 1}),
        output: `progress-${Math.floor(t * 10)}`, status: 'running', duration_ms: Math.round(t * 1000), parallel: 8,
      })));
      run.subagentRuns = [{id: 'bounce-subagent', parent_run_id: null, harness: 'pi', harness_name: 'Pi Coding Agent (STEP)',
        status: 'running', activity_text: `正在核对第 ${Math.floor(t * 2) % 8 + 1} 项 · ${script ? '运行脚本' : '工具并行'}`,
        tool_count: 8 + Math.floor(t) % 3, parallel_count: 8, current_phase: script ? 'tools' : 'running', started_at: run.createdAt}];
      run.metrics = {current_phase: script ? 'tools' : 'tool', trace_stream: [
        {id: 'bounce-think', kind: 'thinking', text: run.thinking, ts_ms: 0, duration_ms: Math.round(t * 1000), truncated: false},
        {id: 'bounce-tools', kind: 'tool', text: script ? '运行脚本' : '子代理工具并行', ts_ms: 0, duration_ms: Math.round(t * 1000)},
      ], thinking_ms: Math.round(t * 1000), first_body_ms: 1200, prompt_dispatched: true,
        total_tokens: 51200 + Math.floor(t * 10), input_tokens: 51200, output_tokens: 1500, reasoning_tokens: 320, cost_usd: 0.0004};
      return;
    }
    if (t >= 8.7) {
      const p = Math.min(1, (t - 8.7) / 2);
      run.content = t >= 10.8 ? ANSWER : ANSWER.slice(0, Math.max(500, Math.floor(500 + (ANSWER.length - 500) * p)));
      run.thinking = THINKING;
      run.metrics = {...run.metrics, current_phase: 'answer', thinking_ms: 8700, first_body_ms: 8700};
      return;
    }
    const p = Math.max(0, Math.min(1, t / 7.4));
    run.thinking = THINKING.slice(0, Math.max(24, Math.floor(THINKING.length * p)));
    run.content = t >= 7.45 ? PROVISIONAL : '';
    run.toolEvents = t < 3.05 ? [] : [{
      id: 'geometry-tool', name: 'read_file', title: '读取思考区契约',
      detail: '{"path":"static/src/20_messages_modes.js"}',
      output: t >= 3.48 ? 'fixture-ok' : '', status: t >= 3.48 ? 'done' : 'running',
      duration_ms: t >= 3.48 ? 430 : 0,
    }];
    const trace = [{id: 'th_geometry', kind: 'thinking', text: run.thinking, ts_ms: Math.round(t * 1000), duration_ms: Math.round(t * 1000), truncated: false}];
    if (t >= 3.05) trace.push({id: 'trace_tool_geometry', kind: 'tool', tool_id: 'geometry-tool', text: '', ts_ms: 3050, duration_ms: 430});
    run.metrics = {
      current_phase: t >= 7.45 ? 'commentary' : 'thinking', trace_stream: trace,
      thinking_ms: Math.round(t * 1000), prompt_dispatched: true,
      total_tokens: 900, input_tokens: 1200, output_tokens: 900, reasoning_tokens: 320, cost_usd: 0.0004,
    };
  }
  function startReplay(run) {
    if (run.timer || run.sentDone || run.config.mode === 'probe') return;
    run.startAt = Date.now() + 300;
    // 无正文增长的回放持续 12 秒，验收脚本负责结束与清理。
    const tailBounce = run.config.mode === 'tail-bounce';
    run.timer = setInterval(() => {
      // M7 定格探针期间暂停推帧，避免流式同步覆盖探针写入的 data-think-frozen-ms。
      if (run.paused) return;
      const t = (Date.now() - run.startAt) / 1000;
      if (t < 0) return;
      if (tailBounce && t >= 12) { clearInterval(run.timer); run.timer = null; return; }
      if (!tailBounce && t >= 10.8 && !run.sentDone) {
        run.done = true;
        run.content = ANSWER;
        run.thinking = THINKING;
        run.metrics = {...run.metrics, current_phase: 'answer', thinking_ms: 8700};
        send(run, {type: 'turn_done', thread_id: THREAD_ID, message_id: MESSAGE_ID,
          status: 'done', content: ANSWER, thread: threadRow(run)});
        run.sentDone = true;
        clearInterval(run.timer);
        run.timer = null;
        return;
      }
      const tick = Math.floor(t * 20);
      if (tick === run.lastTick) return;
      run.lastTick = tick;
      buildReplayState(run, t);
      if (tick % 4 === 0) send(run, {type: 'turn_update', thread_id: THREAD_ID, message_id: MESSAGE_ID,
        content: run.content, thinking: run.thinking, tool_events: clone(run.toolEvents),
        subagent_runs: clone(run.subagentRuns || []), telemetry: telemetry(run, t)});
      if (tick % 20 === 0) send(run, {type: 'turn_heartbeat', thread_id: THREAD_ID, message_id: MESSAGE_ID});
    }, 25);
    run.timer.unref?.();
  }
  async function readBody(req) {
    let text = '';
    for await (const chunk of req) text += chunk;
    return text.slice(0, 8192);
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = {method: req.method, path: url.pathname, status: null};
    requests.push(record);
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status, ...rest) => { record.status = Number(status) || 200; return writeHead(status, ...rest); };
    try {
      if (url.pathname === '/api/qa/create' && req.method === 'POST') {
        const config = JSON.parse(await readBody(req) || '{}');
        const run = makeRun(config);
        res.setHeader('Set-Cookie', `qa_run=${run.id}; Path=/; SameSite=Lax`);
        return json(res, {runId: run.id, threadId: THREAD_ID, messageId: MESSAGE_ID});
      }
      const run = runFor(req, url);
      if (!run && url.pathname !== '/favicon.ico') return json(res, {detail: 'Run not found'}, 404);
      if (url.pathname === '/api/qa/ready' && req.method === 'POST') {
        run.readyAt = Date.now();
        startReplay(run);
        return json(res, {ok: true, startAt: run.startAt});
      }
      if (url.pathname === '/api/qa/pause' && req.method === 'POST') {
        run.paused = true;
        return json(res, {ok: true, paused: true});
      }
      if (url.pathname === '/api/qa/resume' && req.method === 'POST') {
        run.paused = false;
        return json(res, {ok: true, paused: false});
      }
      if (url.pathname === '/api/qa/append' && req.method === 'POST') {
        // M9 通过真实 WebSocket 增量推入思考内容，直接验证生产滚动路径。
        const payload = JSON.parse(await readBody(req) || '{}');
        const text = String(payload.text || '');
        if (!text) return json(res, {detail: 'text required'}, 400);
        run.thinking += text;
        run.metrics = {...run.metrics, current_phase: 'thinking', trace_stream: [
          {id: 'th_geometry', kind: 'thinking', text: run.thinking, ts_ms: Date.now(), duration_ms: 0, truncated: false},
        ]};
        send(run, {type: 'turn_update', thread_id: THREAD_ID, message_id: MESSAGE_ID,
          content: run.content, thinking: run.thinking, tool_events: clone(run.toolEvents), telemetry: telemetry(run, 0)});
        return json(res, {ok: true, thinkingLength: run.thinking.length});
      }
      if (url.pathname === '/api/auth/status') return json(res, auth);
      if (url.pathname === '/api/bootstrap') return json(res, bootstrap(run));
      if (url.pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [threadRow(run)]});
      if (url.pathname === `/api/threads/${THREAD_ID}` && req.method === 'GET') return json(res, detail(run));
      if (url.pathname === '/api/ui-prefs') return json(res, {ui_prefs: bootstrap(run).ui_prefs});
      if (url.pathname === '/api/overview' || url.pathname === '/api/health') return json(res, {});
      if (url.pathname === '/api/qa/state') return json(res, {done: run.done, paused: run.paused, sentFrames: wsFrames.filter(x => x.runId === run.id).length});
      if (url.pathname.startsWith('/api/')) return json(res, {});
      if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
      if (url.pathname === '/sw.js') return res.writeHead(204).end();
      const relative = url.pathname === '/' ? 'index.html'
        : url.pathname.startsWith('/static/') ? url.pathname.slice('/static/'.length)
          : url.pathname.replace(/^\//, '');
      const file = path.resolve(staticDir, relative);
      if (!file.startsWith(staticDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return json(res, {detail: 'Not Found'}, 404);
      }
      const body = fs.readFileSync(file);
      res.writeHead(200, {'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store'});
      return res.end(body);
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
    const run = runFor(req, url);
    sockets.add(ws);
    ws.on('close', () => { sockets.delete(ws); if (run?.socket === ws) run.socket = null; });
    ws.on('error', () => {});
    ws.on('message', data => { if (String(data) === 'ping' && ws.readyState === WebSocket.OPEN) ws.send('pong'); });
    if (url.pathname === `/ws/threads/${THREAD_ID}` && run) {
      run.socket = ws;
      ws.send(JSON.stringify({type: 'snapshot', thread: threadRow(run), messages: detail(run).messages,
        compact_events: [], compaction_status: null, version: 'geometry-' + run.id}));
      if (run.readyAt) startReplay(run);
    }
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const run of runs.values()) if (run.timer) clearInterval(run.timer);
    for (const socket of sockets) socket.terminate();
    for (const client of wss.clients) client.terminate();
    sockets.clear();
    wss.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  return {
    server, close, runs, requests, wsFrames, THREAD_ID, MESSAGE_ID,
    THINKING, ANSWER, PROVISIONAL,
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      return `http://127.0.0.1:${server.address().port}`;
    },
  };
}

module.exports = {createGeometryFixture, THREAD_ID, MESSAGE_ID, THINKING, ANSWER, PROVISIONAL, sleep};
