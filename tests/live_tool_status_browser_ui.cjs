'use strict';
// 五视口真实 Chromium 端到端验收：回复末尾具体工具实时状态栏、工具间隙静默计时、待回答联动与完成态切换。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : '';
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const tid = '2a9a8f894656';
const mid = 2769;

const contentTypes = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

async function until(probe, label, timeout = 9000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const val = await probe();
    if (val) return val;
    await pause(50);
  }
  throw new Error('等待超时：' + label);
}

function frame(opcode, payload) {
  const len = payload.length;
  const header = len < 126
    ? Buffer.from([128 | opcode, len])
    : len < 65536
      ? Buffer.from([128 | opcode, 126, len >> 8, len & 255])
      : Buffer.from([128 | opcode, 127, 0, 0, 0, 0, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255]);
  return Buffer.concat([header, payload]);
}
const send = (sock, msg) => sock.write(frame(1, Buffer.from(JSON.stringify(msg))));
const closeFrame = code => frame(8, Buffer.from([code >> 8, code & 255]));

function makeFixture() {
  const nowSec = Math.floor(Date.now() / 1000);
  const startedSec = nowSec - 324;
  const thread = {
    id: tid,
    title: '后端的耦合逻辑',
    running: true,
    last_status: 'running',
    last_started_at: startedSec,
    preferred_engine: 'codex',
    preferred_model: 'gpt-6.2-astra',
    preferred_effort: 'xhigh',
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default',
    created_at: startedSec - 600,
    updated_at: nowSec,
  };
  const userMsg = {
    id: 2768, role: 'user', engine: 'codex', model: 'gpt-6.2-astra', status: 'done',
    content: '可以，同步改，多开子代理完成', created_at: startedSec - 2,
  };
  const liveMsg = {
    id: mid, role: 'assistant', engine: 'codex', model: 'gpt-6.2-astra', status: 'streaming',
    created_at: startedSec,
    content: '三端真机验收是否有现成的设备测试入口？我会继续完成隔离浏览器验证和发布。\n- 没有可连接真机，记录验收范围\n- 有现成设备入口，我补充连接方式',
    thinking: '',
    tool_events: [
      {
        id: 'sa-1',
        title: 'subAgentActivity',
        status: 'done',
        detail: JSON.stringify({ type: 'subAgentActivity', kind: 'interacted', agentPath: '/root/model_api', model: 'gpt-6.2-astra' }),
        output: 'ok',
      },
      {
        id: 'fc-1',
        title: 'fileChange',
        status: 'done',
        detail: JSON.stringify({ type: 'fileChange', changes: [{ path: '/data/apps/tail-ai-hub/static/src/20_messages_modes.js' }] }),
        output: 'updated',
      },
      {
        id: 'cmd-1',
        title: '/bin/bash -lc "timeout 75 .venv/bin/pytest -q tests/test_bluegreen_drain.py"',
        status: 'running',
        detail: JSON.stringify({ type: 'commandExecution', command: '/bin/bash -lc "timeout 75 .venv/bin/pytest -q tests/test_bluegreen_drain.py"' }),
        output: '',
      },
    ],
    stage_metrics: {
      current_phase: 'answer',
      first_body_ms: 275000,
      thinking_ms: 280000,
      total_tokens: 169600,
      input_tokens: 168000,
      output_tokens: 1600,
      cost_usd: 1.42,
      cost_known: true,
      trace_stream: [
        { kind: 'commentary', id: 'c1', text: '会话配置将复用现有 `settings` 表，不改生产表结构。', ts_ms: 210000 },
        { kind: 'tool', tool_id: 'sa-1', ts_ms: 290000, duration_ms: 1200 },
        { kind: 'tool', tool_id: 'fc-1', ts_ms: 300000, duration_ms: 800 },
        { kind: 'tool', tool_id: 'cmd-1', ts_ms: 318000 },
      ],
    },
  };
  const bootstrap = {
    threads: [thread],
    thread_history_enabled: true,
    workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认远程 AI 空间' }],
    engines: [{ id: 'codex', name: 'Codex', models: ['gpt-6.2-astra'], default_model: 'gpt-6.2-astra' }],
    exits: [{ id: 'jiaren', short_name: '家人云出口', name: '家人云出口' }],
    context_windows: { 'codex:gpt-6.2-astra': 258400 },
  };
  return { thread, messages: [userMsg, liveMsg], bootstrap, startedSec };
}

async function main() {
  let fixture = makeFixture();
  const sockets = new Set();
  const threadSockets = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
    if (url.pathname === '/api/bootstrap') return json(fixture.bootstrap);
    if (url.pathname === `/api/threads/${tid}`) return json({ thread: fixture.thread, messages: fixture.messages });
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticRoot, relative);
    if (!file.startsWith(staticRoot + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(file);
      return res.writeHead(200, {
        'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch {
      return res.writeHead(404).end();
    }
  });

  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${tid}`].includes(pathname)) return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('data', bytes => { if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000)); });
    if (pathname === '/ws/events') {
      send(socket, { type: 'events_snapshot', threads: [fixture.thread], context_windows: fixture.bootstrap.context_windows });
    } else {
      threadSockets.push(socket);
      send(socket, { type: 'snapshot', thread: fixture.thread, messages: fixture.messages });
    }
  });

  let browser, cdp, profile;
  try {
    if (shotDir) await fs.mkdir(shotDir, { recursive: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-live-status-ui-'));
    browser = spawn(chromium, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    const [port, devtools] = await until(async () => {
      const text = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      const lines = text.trim().split('\n').filter(Boolean);
      return lines.length === 2 ? lines : null;
    }, 'Chromium 调试端口', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtools}`);
    await once(cdp, 'open');

    let seq = 0;
    const pending = new Map();
    const listeners = new Set();
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
      for (const fn of listeners) fn(msg);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时：' + method)); }, 10000);
      pending.set(id, resp => {
        clearTimeout(timer);
        pending.delete(id);
        if (resp.error) reject(new Error(method + ': ' + resp.error.message));
        else resolve(resp.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const cases = [
      { name: '桌面宽屏浅色', width: 1440, height: 900, touch: false, theme: 'light', shot: '1440x900-light' },
      { name: 'iPad横屏浅色', width: 1180, height: 820, touch: true, theme: 'light', shot: '1180x820-light' },
      { name: 'iPad竖屏深色', width: 820, height: 1180, touch: true, theme: 'dark', shot: '820x1180-dark' },
      { name: '手机窄屏浅色', width: 390, height: 844, touch: true, theme: 'light', shot: '390x844-light' },
      { name: '手机窄屏深色', width: 390, height: 844, touch: true, theme: 'dark', shot: '390x844-dark' },
    ];

    for (const tc of cases) {
      fixture = makeFixture();
      threadSockets.length = 0;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
      const session = (m, p) => dev(m, p, sessionId);
      const errors = [];
      const onEvent = msg => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      };
      listeners.add(onEvent);

      try {
        await session('Page.enable');
        await session('Runtime.enable');
        await session('Network.enable');
        await session('Network.setBypassServiceWorker', { bypass: true });
        await session('Emulation.setDeviceMetricsOverride', { width: tc.width, height: tc.height, deviceScaleFactor: tc.touch ? 2 : 1, mobile: tc.touch });
        await session('Emulation.setTouchEmulationEnabled', { enabled: tc.touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: tc.theme }] });
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `localStorage.setItem('tailai_theme', ${JSON.stringify(tc.theme)});`,
        });

        const evalJs = async expr => {
          const resp = await session('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
          if (resp.exceptionDetails) throw new Error(resp.exceptionDetails.exception?.description || resp.exceptionDetails.text);
          return resp.result.value;
        };
        const snap = async suffix => {
          if (!shotDir) return;
          const { data } = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          await fs.writeFile(path.join(shotDir, `${tc.shot}-${suffix}.png`), Buffer.from(data, 'base64'));
        };

        await session('Page.navigate', { url: `${origin}/#thread=${tid}` });
        await until(() => evalJs(`document.querySelector('[data-msg-id="${mid}"] [data-live-status-bar="1"]') !== null`), '回复末尾实时状态栏');
        await until(() => threadSockets.length >= 1, '会话 WebSocket 连接');

        // 1. 核验具体运行工具名、无「复制全文」、工具步骤已可读化、输入框字号 >= 16px、零横向溢出
        const stateA = await evalJs(`(() => {
          const card = document.querySelector('[data-msg-id="${mid}"]');
          const bar = card.querySelector('[data-live-status-bar="1"]');
          bar.scrollIntoView({ block: 'center', inline: 'nearest' });
          const barStyle = getComputedStyle(bar);
          const promptSize = parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize);
          const overflows = [];
          for (const sel of ['html', 'body', '#chatStream', '[data-msg-id="${mid}"]', '[data-live-status-bar="1"]']) {
            const el = document.querySelector(sel);
            if (el && el.scrollWidth > el.clientWidth + 1) overflows.push(sel + ':' + el.scrollWidth + '/' + el.clientWidth);
          }
          return {
            tone: bar.dataset.liveTone,
            label: bar.querySelector('.turn-live-label')?.textContent || '',
            elapsed: bar.querySelector('[data-live-bar-elapsed]')?.textContent || '',
            cardText: card.textContent || '',
            hasCopyFull: Boolean(card.querySelector('[data-copy-msg]')),
            backdrop: barStyle.backdropFilter,
            promptSize,
            overflows,
          };
        })()`);
        assert.equal(stateA.tone, 'tool', tc.name + '：运行工具态 tone');
        assert.match(stateA.label, /正在运行测试：\.venv\/bin\/pytest -q/, tc.name + '：显示具体工具');
        assert.match(stateA.elapsed, /已用 5 分/, tc.name + '：显示中文已用耗时');
        assert.equal(stateA.hasCopyFull, false, tc.name + '：流式期不得提前出现复制全文');
        assert.match(stateA.cardText, /已与子代理交互（model_api）/, tc.name + '：subAgentActivity 可读化');
        assert.match(stateA.cardText, /已编辑 src\/20_messages_modes\.js/, tc.name + '：fileChange 可读化');
        assert.equal(stateA.backdrop, 'none', tc.name + '：禁止高开销毛玻璃');
        assert.ok(stateA.promptSize >= 16, `${tc.name}：输入框字号 ${stateA.promptSize} < 16`);
        assert.deepEqual(stateA.overflows, [], tc.name + '：存在横向溢出 ' + stateA.overflows.join(','));

        // 验证每秒计时原地自动推进（等待跨过下一秒刻度，避免固定 sleep 落在四舍五入同一秒内）
        const elapsedLater = await until(async () => {
          const cur = await evalJs(`document.querySelector('[data-msg-id="${mid}"] [data-live-bar-elapsed]')?.textContent || ''`);
          return cur && cur !== stateA.elapsed ? cur : null;
        }, tc.name + '：实时计时未自动推进', 4000);
        assert.notEqual(elapsedLater, stateA.elapsed, tc.name + '：实时计时未自动推进');
        await snap('tool-running');

        // 点开一条工具折叠项，确认内容展示且无横向溢出
        const openedTool = await evalJs(`(() => {
          const step = document.querySelector('[data-msg-id="${mid}"] details.tool-step');
          if (!step) return null;
          step.querySelector('summary').click();
          return { open: step.open, overflow: step.scrollWidth > step.clientWidth + 1 };
        })()`);
        assert.equal(openedTool?.open, true, tc.name + '：工具步骤展开');
        assert.equal(openedTool?.overflow, false, tc.name + '：工具步骤展开不得横向溢出');

        // 2. 工具结束进入思考间隙，通过新快照模拟 32 秒前刚完成测试工具，再推纯心跳验证不重置静默计时
        const doneTools = fixture.messages[1].tool_events.map(t => ({ ...t, status: 'done', output: 'passed in 4.2s' }));
        const doneSm = {
          ...fixture.messages[1].stage_metrics,
          current_phase: 'answer',
          trace_stream: [
            ...fixture.messages[1].stage_metrics.trace_stream.slice(0, 3),
            { kind: 'tool', tool_id: 'cmd-1', ts_ms: 290000, duration_ms: 1000 },
          ],
        };
        const gapMsg = { ...fixture.messages[1], tool_events: doneTools, stage_metrics: doneSm };
        fixture.messages = [fixture.messages[0], gapMsg];
        send(threadSockets[0], { type: 'snapshot', thread: fixture.thread, messages: fixture.messages });
        await until(() => evalJs(`(document.querySelector('[data-msg-id="${mid}"] .turn-live-label')?.textContent || '').includes('刚完成：运行测试')`), '工具间隙状态切换');
        send(threadSockets[0], { type: 'turn_heartbeat', thread_id: tid, message_id: mid, telemetry: { current_phase: 'answer' } });
        await until(() => evalJs(`(() => {
          const idle = document.querySelector('[data-msg-id="${mid}"] [data-live-bar-idle]');
          return idle && !idle.hidden && /距上次进展 \\d+ 秒/.test(idle.textContent || '');
        })()`), '距上次进展计时显示', 5000);
        if (tc.shot === '1440x900-light' || tc.shot === '390x844-light') await snap('gap-idle');

        // 3. 推送真正待回答事件 -> 底部状态条与橙色选择栏联动
        send(threadSockets[0], {
          type: 'turn_question', thread_id: tid, awaiting_input: true,
          pending_question: {
            id: 'q-real-1', mode: 'live', message_id: mid, title: '真机验收',
            questions: [{
              id: 'device', question: '三端真机验收是否有现成的设备测试入口？', required: true,
              options: [
                { value: 'none', label: '没有可连接真机，记录验收范围' },
                { value: 'has', label: '有现成设备入口，我补充连接方式' },
              ],
            }],
          },
        });
        await until(() => evalJs(`document.querySelector('[data-msg-id="${mid}"] [data-live-status-bar="1"]')?.dataset.liveTone === 'awaiting' && !document.querySelector('#questionDock')?.hidden`), '待回答状态联动');
        if (tc.shot === '1440x900-light' || tc.shot === '390x844-dark') await snap('awaiting');

        // 4. 清除待回答并结束轮次 -> 状态栏移除，复制全文/引用恢复
        fixture.thread.running = false;
        fixture.thread.awaiting_input = false;
        fixture.thread.pending_question = null;
        fixture.messages[1].status = 'done';
        fixture.messages[1].duration_ms = 330000;
        fixture.messages[1].tool_events = doneTools;
        send(threadSockets[0], { type: 'turn_question', thread_id: tid, awaiting_input: false, pending_question: null });
        send(threadSockets[0], { type: 'turn_done', thread_id: tid, message_id: mid, status: 'done', thread: fixture.thread });
        await until(() => evalJs(`document.querySelector('[data-msg-id="${mid}"] [data-live-status-bar="1"]') === null && document.querySelector('[data-msg-id="${mid}"] [data-copy-msg]') !== null`), '完成态恢复操作栏');

        assert.deepEqual(errors, [], `${tc.name} 控制台存在错误：${errors.join(' | ')}`);
        console.log(`通过  ${tc.name}（${tc.width}×${tc.height} ${tc.theme}）｜具体工具/计时推进/静默提示/待回答联动/完成恢复/零溢出/0 报错`);
      } finally {
        listeners.delete(onEvent);
        await dev('Target.closeTarget', { targetId }).catch(() => {});
        await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }
    console.log('回复末尾具体工具实时状态栏五视口真实 Chromium 端到端验收全部通过');
  } finally {
    for (const s of sockets) s.destroy();
    cdp?.close();
    browser?.kill('SIGKILL');
    server.close();
    if (profile) await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
