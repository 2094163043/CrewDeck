'use strict';
// 五视口无头 Chromium 验收：真实多段对话、插话时序、工具摘要、几何红线与实拍出图。
// 仅使用 Node 内置模块、本地 HTTP 桩和远程调试管道，不依赖第三方包。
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
const THREAD_ID = 't_codex';
const PREFS_KEY = 'tailai_ui_prefs_v1';
// 夹具时间戳随运行时刻平移，避免运行中的已用时长无限增长导致摘要与计时区域横向溢出。
const FIXTURE_SHIFT = Math.floor(Date.now() / 1000) - 1796803000;
const fixtureTime = sec => sec + FIXTURE_SHIFT;
const DONE = '[data-msg-id="2"]';
const LIVE = '[data-msg-id="3"]';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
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

const thread = {
  id: THREAD_ID,
  title: '思考工作流与中途插话真机验收',
  workspace_dir: WORKSPACE,
  pinned: 0,
  running: 1,
  compacting: false,
  queued_count: 0,
  unread_done: 0,
  last_status: 'running',
  last_started_at: fixtureTime(1796802607),
  last_done_at: null,
  created_at: fixtureTime(1796802500),
  updated_at: fixtureTime(1796802952),
  preferred_engine: 'codex',
  preferred_model: 'gpt-5-codex',
  preferred_effort: 'medium',
  preferred_exit: 'auto',
  permission_mode: 'auto',
};

function buildMessages() {
  return [
    {
      id: 1,
      thread_id: THREAD_ID,
      role: 'user',
      engine: 'codex',
      model: 'gpt-5-codex',
      content: '发射台结构状态数据仿真那个软件的发送数据频率控制能否开放出来，测试需要',
      thinking: '',
      tool_events: [],
      status: 'done',
      created_at: fixtureTime(1796802590),
      done_at: fixtureTime(1796802591),
    },
    {
      id: 2,
      thread_id: THREAD_ID,
      role: 'assistant',
      engine: 'codex',
      model: 'gpt-5-codex',
      status: 'done',
      duration_ms: 345000,
      created_at: fixtureTime(1796802607),
      done_at: fixtureTime(1796802952),
      instructions: [{
        id: 'st_1',
        text: '这前端，插话也应该按照对应的时段插进去',
        status: 'accepted',
        created_at: fixtureTime(1796802907),
        attachments: [{
          name: '1-image.png',
          rel_path: 'shot/1-image.png',
          is_image: true,
        }],
      }],
      tool_events: [
        {
          id: 't1',
          name: 'read_file',
          title: 'Tool: read_file',
          status: 'done',
          detail: JSON.stringify({
            Path: '/data/apps/tail-ai-hub/static/src/20_messages_modes.js',
            StartLine: 140,
            EndLine: 340,
          }),
          output: 'ok',
        },
        {
          id: 't2',
          name: 'run_command',
          title: 'Tool: run_command',
          status: 'done',
          detail: JSON.stringify({
            CommandLine: 'python3 - <<\'PY\'\nprint("=== 检查样式 ===")\nPY',
            toolSummary: 'Inspect CSS rules for message cards and worklog',
          }),
          output: 'Command exited with code 0.\n\nCommand output:\nOK',
        },
        {
          id: 't3',
          name: 'run_command',
          title: 'Tool: run_command',
          status: 'cancelled',
          detail: 'python3 - <<\'PY\'\nprint("=== 检索本机会话日志 ===")\nPY',
          output: '',
        },
        {
          id: 't_plan',
          name: 'update_steps',
          title: 'Tool: update_steps',
          status: 'done',
          detail: JSON.stringify({
            steps: [
              {title: '核对单测契约', status: 'done'},
              {title: '改造后端时序锚点', status: 'done'},
              {title: '重构前端极简样式', status: 'done'},
              {title: '执行多视口真机验收', status: 'done'},
            ],
          }),
          output: 'OK',
        },
      ],
      stage_metrics: {
        thinking_ms: 145000,
        first_body_ms: 320000,
        trace_stream: [
          {
            kind: 'thinking',
            text: '**Locate rendering bottleneck**\nInspecting worklog grid template and tool summary extraction.',
            ts_ms: 1200,
            duration_ms: 18000,
          },
          {
            kind: 'commentary',
            text: '我先只读读取 `20_messages_modes.js` 与 [app.css](file:///data/apps/tail-ai-hub/static/app.css#L10-L30) 的工作流渲染结构，确认 **反引号胶囊** 与工具摘要逻辑。',
            ts_ms: 20000,
          },
          {kind: 'tool', tool_id: 't1', ts_ms: 21000},
          {kind: 'tool', tool_id: 't2', ts_ms: 68000},
          {kind: 'steer', id: 'st_st_1', instruction_id: 'st_1', ts_ms: 145000},
          {
            kind: 'thinking',
            text: '**Align mid-turn steer timeline**\nSplitting segments around user steer bubble in chronological order.',
            ts_ms: 148000,
            duration_ms: 22000,
          },
          {
            kind: 'commentary',
            text: '收到你的插话反馈，现按真实时段切开思考流并处理 `cancelled` 工具状态。',
            ts_ms: 175000,
          },
          {kind: 'tool', tool_id: 't3', ts_ms: 180000},
        ],
      },
      content: '已完成思考工作流与中途插话时序重构：\n\n1. **极简无框折叠**：按时段展示 `用时` 与步骤进度；\n2. **原位用户插话气泡**：带截图缩略图按真实发生时刻切入时间线。',
      input_tokens: 1800,
      output_tokens: 360,
      total_tokens: 2160,
    },
    {
      id: 3,
      thread_id: THREAD_ID,
      role: 'assistant',
      engine: 'codex',
      model: 'gpt-5-codex',
      status: 'streaming',
      content: '',
      thinking: '',
      created_at: fixtureTime(1796802952),
      tool_events: [{
        id: 't_live',
        name: 'run_command',
        title: 'Tool: run_command',
        status: 'running',
        detail: JSON.stringify({
          CommandLine: 'python3 - <<\'PY\'\nprint("=== 流式执行检查 ===")\nPY',
          toolSummary: 'Run live streaming worklog check',
        }),
        output: '',
        duration_ms: 0,
      }],
      stage_metrics: {
        current_phase: 'tools',
        thinking_ms: 3000,
        trace_stream: [
          {
            kind: 'thinking',
            text: '**Verify live tool state**\nKeeping the streaming footer free of completed-only panels.',
            ts_ms: 100,
            duration_ms: 2800,
          },
          {kind: 'tool', tool_id: 't_live', ts_ms: 3000},
        ],
      },
      input_tokens: 1600,
      output_tokens: 48,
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
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(raw);
      }
    });
    req.on('error', reject);
  });
}

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const prefWrites = [];
  const messages = buildMessages();
  const threads = [thread];
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const bootstrap = {
    threads,
    workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [{
      id: 'codex',
      name: 'Codex',
      logged_in: true,
      models: ['gpt-5-codex'],
      default_model: 'gpt-5-codex',
    }],
    exits: [],
    context_windows: {},
    engine_accounts: {},
    gateway_bindings: {},
    thread_history_enabled: false,
    slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {...prefs},
    auth: {unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false},
    custom_providers: [],
    native_orchestrator: {},
    model_pricing: {},
  };
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    const json = (data, status = 200) => res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/auth/status') {
      hit('authStatus');
      return json({unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false});
    }
    if (pathname === '/api/bootstrap') {
      hit('bootstrap');
      return json(bootstrap);
    }
    if (pathname === '/api/threads' && req.method === 'GET') {
      hit('threads');
      return json({threads});
    }
    if (/^\/api\/threads\/t_codex\/uploads\/shot\/1-image\.png$/.test(pathname)) {
      hit('upload');
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': PNG_1X1.length,
        'Cache-Control': 'no-store',
      });
      return res.end(PNG_1X1);
    }
    if (/^\/api\/threads\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').pop());
      if (id === THREAD_ID) {
        hit('threadDetail');
        return json({
          thread,
          messages,
          has_more_messages: false,
          queued_prompts: [],
          version: 'fixture-v1',
        });
      }
      return json({thread: null, messages: []}, 404);
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        hit('uiPrefsPut');
        const body = await readBody(req);
        prefWrites.push(body);
        if (body && typeof body === 'object') Object.assign(prefs, body);
        return json({ok: true, ui_prefs: prefs});
      }
      hit('uiPrefsGet');
      return json({ui_prefs: prefs});
    }
    if (pathname === '/api/cli-powertools/translate-thinking' && req.method === 'POST') {
      hit('translate');
      await readBody(req);
      return json({ok: true, translated: '这是中文对照译文'});
    }
    if (pathname === '/api/workspaces') return json({workspaces: bootstrap.workspaces});
    if (pathname === '/api/engines') return json({engines: bootstrap.engines});
    if (pathname === '/api/inbox') return json({counts: {all: 0}, items: []});
    if (pathname === '/api/pc/sessions') {
      return json({hosts: [], sessions: [], session_count: 0});
    }
    if (pathname.endsWith('/cowork')) {
      return json({assistant_id: null, enabled_skills: [], disabled_skills: []});
    }
    if (pathname.endsWith('/read')) {
      await readBody(req);
      return json({ok: true});
    }
    if (pathname.startsWith('/api/')) return json({});
    const relative = pathname === '/'
      ? 'index.html'
      : pathname.replace(/^\/(?:static\/)?/, '');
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
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  return {
    server,
    hits,
    prefWrites,
    resetHits() {
      for (const key of Object.keys(hits)) delete hits[key];
      prefWrites.length = 0;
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

function isVisible(node) {
  if (!node || !node.getClientRects().length) return false;
  const box = node.getBoundingClientRect();
  const style = getComputedStyle(node);
  return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
}

async function stableClickPointAsync(selector, index = 0) {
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
  if (!first) return null;
  await new Promise(resolve => setTimeout(resolve, 60));
  const second = sample();
  return second && Math.abs(second.x - first.x) < 1 && Math.abs(second.y - first.y) < 1 ? second : null;
}

function readOverflow(selectors) {
  const rows = [];
  for (const selector of selectors) {
    for (const node of document.querySelectorAll(selector)) {
      if (!node || !node.getClientRects().length) continue;
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      if (!box.width || !box.height || style.display === 'none' || style.visibility === 'hidden') continue;
      rows.push({
        selector,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        overflow: node.scrollWidth - node.clientWidth,
      });
    }
  }
  return rows;
}

function visibleCount(selector) {
  return [...document.querySelectorAll(selector)].filter(node => {
    if (!node || !node.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  }).length;
}

function normalizedText(node) {
  return (node?.textContent || '').replace(/\s+/g, ' ').trim();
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
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {
            type: 'mousePressed', ...point, button: 'left', clickCount: 1,
          });
          await dev('Input.dispatchMouseEvent', {
            type: 'mouseReleased', ...point, button: 'left', clickCount: 1,
          });
        }
      };
      const click = async (selector, index = 0) => {
        const point = await until(
          () => evaluate(`(${stableClickPointAsync})(${JSON.stringify(selector)}, ${index})`),
          `可点击 ${selector}[${index}]`,
          6000,
        );
        await dispatchClick(point);
      };
      const visible = selector => evaluate(`(${visibleCount})(${JSON.stringify(selector)}) > 0`);
      const text = selector => evaluate(`(${normalizedText})(document.querySelector(${JSON.stringify(selector)}))`);
      const scrollTo = async (selector, index = 0) => {
        await evaluate(`(() => {
          const node=document.querySelectorAll(${JSON.stringify(selector)})[${index}];
          if (!node) return false;
          node.scrollIntoView({block:'start', inline:'nearest', behavior:'instant'});
          scrollBy(0, -12);
          return true;
        })()`);
        await pause(120);
      };
      const capture = async name => {
        if (!shotDir) return;
        const {data} = await dev('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false,
        });
        assert.ok(data && data.length > 1000, label + '：截图数据异常');
        fs.mkdirSync(shotDir, {recursive: true});
        fs.writeFileSync(path.join(shotDir, name), Buffer.from(data, 'base64'));
        shots.add(name);
        console.log(`出图  ${name}`);
      };
      const audit = async phase => {
        const result = await evaluate(`(() => {
          const selectors=${JSON.stringify([
            '.turn-assistant',
            '.turn-user',
            '.codex-worklog',
            '.worklog-body',
            '.worklog-step',
            '.worklog-commentary-text',
            '.worklog-think-prose',
            '.worklog-plan-list',
            '.codex-steps-worklog',
            '.tool-step',
          ])};
          return {
            width: innerWidth,
            height: innerHeight,
            rootOverflow: document.documentElement.scrollWidth - innerWidth,
            rows: (${readOverflow})(selectors),
            promptFontSize: Number.parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize),
          };
        })()`);
        assert.equal(result.width, width, label + '：视口宽度漂移');
        assert.equal(result.height, height, label + '：视口高度漂移');
        assert.ok(result.rootOverflow <= 1,
          `${label} / ${phase}：整页横向溢出 ${result.rootOverflow}px`);
        for (const row of result.rows) {
          assert.ok(row.overflow <= 1,
            `${label} / ${phase}：${row.selector} 横向溢出 scrollWidth=${row.scrollWidth}, clientWidth=${row.clientWidth}`);
        }
        // 桌面精细指针下 Pi 输入岛字号为 15px；触屏/窄屏保持 16px 防止聚焦缩放。
        const minPromptFont = touch ? 16 : 15;
        assert.ok(result.promptFontSize >= minPromptFont,
          `${label} / ${phase}：输入框字号 ${result.promptFontSize}px < ${minPromptFont}px`);
        return result;
      };

      try {
        fixture.resetHits();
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
        await dev('Emulation.setTouchEmulationEnabled', {
          enabled: touch,
          maxTouchPoints: touch ? 5 : 1,
        });
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'reduce'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `(() => {
          try {
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped', at: Date.now()}));
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(PREFS_KEY)}, JSON.stringify({
              thinking_display: 'auto',
              auto_translate_thinking: false,
            }));
          } catch (_) {}
        })();`});
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}`});
        await until(
          () => evaluate('document.readyState === "complete" && document.querySelector(\'[data-tid="t_codex"]\') !== null'),
          '首屏与验收会话渲染',
        );
        assert.equal(
          await evaluate('document.documentElement.getAttribute("data-theme")'),
          theme,
          label + '：主题未生效',
        );
        if (await evaluate('document.querySelector("#sidebar").getBoundingClientRect().right <= 0')) {
          await click('#toggleSidebarBtn');
          await until(
            () => evaluate('document.querySelector("#sidebar").classList.contains("is-mobile-open")'),
            '侧栏抽屉打开',
          );
        }
        await click('[data-tid="t_codex"]');
        await until(() => visible(`${DONE} .codex-worklog`), '完成消息工作流渲染');
        await until(() => visible(`${LIVE} .codex-worklog`), '流式工具消息渲染');
        if (width <= 860) {
          await until(
            () => evaluate('document.querySelector("#sidebar").getBoundingClientRect().right <= 0.5'),
            '选择会话后侧栏收起',
          );
        }
        assert.equal(
          await evaluate('document.querySelector("#chatStream").dataset.thinkingDisplay'),
          'auto',
          label + '：默认显示档位不是 auto',
        );

        // 折叠态：两段工作流必须夹着可见插话气泡，并保持真实图片加载。
        const folded = await evaluate(`(() => {
          const logs=[...document.querySelectorAll(${JSON.stringify(`${DONE} .codex-worklog`)})];
          const steer=document.querySelector(${JSON.stringify(`${DONE} .turn-user.turn-steer-user`)});
          const stepsBox=document.querySelector(${JSON.stringify(`${DONE} .codex-steps-worklog`)});
          return {
            count: logs.length,
            open: logs.map(node => node.open),
            summaries: logs.map(node => ({
              text: (${normalizedText})(node.querySelector(':scope > summary')),
              borderTopWidth: getComputedStyle(node.querySelector(':scope > summary')).borderTopWidth,
            })),
            steerVisible: (${visibleCount})(${JSON.stringify(`${DONE} .turn-steer-user`)}) === 1,
            between: Boolean(steer && logs[0]?.nextElementSibling === steer && steer.nextElementSibling === logs[1]),
            logsWithoutPlan: logs.every(node => !node.querySelector('.worklog-plan-pill, .worklog-plan-list')),
            stepsOpen: stepsBox?.open === false,
            stepsBorderTopWidth: stepsBox ? getComputedStyle(stepsBox.querySelector(':scope > summary')).borderTopWidth : '',
            stepsAfterLogs: Boolean(logs[1]?.nextElementSibling === stepsBox),
            stepsBeforeProse: Boolean(stepsBox?.nextElementSibling === document.querySelector(${JSON.stringify(`${DONE} .md-prose[data-prose-idx]`)})),
            pillText: (${normalizedText})(steer?.querySelector('.user-pill')),
            planText: (${normalizedText})(stepsBox?.querySelector('.worklog-plan-pill')),
            receiptCount: document.querySelectorAll('.turn-input-receipt').length,
          };
        })()`);
        assert.equal(folded.count, 2, label + '：完成消息必须切为两段工作流');
        assert.deepEqual(folded.open, [false, false], label + '：auto 模式两段均须默认收起');
        assert.equal(folded.steerVisible, true, label + '：用户插话气泡不可见');
        assert.equal(folded.between, true, label + '：插话气泡未位于两段工作流之间');
        assert.equal(folded.logsWithoutPlan, true, label + '：步骤进度胶囊不得嵌入工作流');
        assert.equal(folded.stepsOpen, true, label + '：独立执行步骤折叠块未默认收起');
        assert.equal(folded.stepsBorderTopWidth, '0px', label + '：执行步骤折叠头有边框');
        assert.equal(folded.stepsAfterLogs, true, label + '：执行步骤折叠块未紧接第二段工作流');
        assert.equal(folded.stepsBeforeProse, true, label + '：执行步骤折叠块未紧邻主对话正文');
        assert.match(folded.pillText, /这前端，插话也应该按照对应的时段插进去/, label + '：插话文本缺失');
        assert.match(folded.summaries[0].text, /(?:用时|已处理) 2 分 25 秒/, label + '：首段封口时长错误');
        assert.match(folded.planText, /4\/4 步/, label + '：第二段缺少完成计划进度');
        assert.equal(folded.receiptCount, 0, label + '：页面不得出现旧版输入回执');
        for (const [index, summary] of folded.summaries.entries()) {
          assert.equal(summary.borderTopWidth, '0px', `${label}：第 ${index + 1} 段折叠头有边框`);
        }
        await scrollTo(`${DONE} .turn-steer-user`);
        await until(() => evaluate(`(() => {
          const img=document.querySelector(${JSON.stringify(`${DONE} .turn-steer-user .user-pill img`)});
          return Boolean(img && img.complete && img.naturalWidth > 0);
        })()`), '插话截图缩略图自然加载');
        const steerGeometry = await evaluate(`(() => {
          const card=document.querySelector(${JSON.stringify(DONE)});
          const pill=card.querySelector('.turn-steer-user .user-pill');
          const cardBox=card.getBoundingClientRect(), pillBox=pill.getBoundingClientRect();
          return {
            cardCenter: cardBox.left + cardBox.width / 2,
            pillCenter: pillBox.left + pillBox.width / 2,
            pillVisible: (${visibleCount})(${JSON.stringify(`${DONE} .turn-steer-user .user-pill`)}) === 1,
          };
        })()`);
        assert.equal(steerGeometry.pillVisible, true, label + '：插话胶囊不可见');
        assert.ok(steerGeometry.pillCenter > steerGeometry.cardCenter + 1,
          `${label}：插话胶囊未右对齐，胶囊中心 ${steerGeometry.pillCenter}，消息中心 ${steerGeometry.cardCenter}`);
        assert.ok((fixture.hits.upload || 0) >= 1, label + '：缩略图未请求上传接口');
        await audit('折叠态');
        await scrollTo(`${DONE} .codex-worklog`);
        if (theme === 'light' && width === 1440 && height === 900) {
          await capture('desktop-light-folded.png');
        }

        // 真机依次展开两个折叠头，再打开首个工具行，检查内部渲染契约。
        await click(`${DONE} .codex-worklog > summary`, 0);
        await until(() => evaluate(`document.querySelectorAll(${JSON.stringify(`${DONE} .codex-worklog`)})[0].open`), '首段展开');
        await click(`${DONE} .codex-worklog > summary`, 1);
        await until(() => evaluate(`document.querySelectorAll(${JSON.stringify(`${DONE} .codex-worklog`)})[1].open`), '第二段展开');
        await click(`${DONE} .codex-steps-worklog > summary`);
        await until(() => evaluate(`document.querySelector(${JSON.stringify(`${DONE} .codex-steps-worklog`)}).open`), '独立执行步骤展开');
        assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${DONE} .codex-steps-worklog .worklog-plan-list li`)}).length`), 4,
          label + '：执行步骤列表必须包含 4 项');
        await click(`${DONE} .tool-step > summary`, 0);
        await until(() => evaluate(`document.querySelector(${JSON.stringify(`${DONE} .tool-step`)}).open`), '首个工具行展开');
        const expanded = await evaluate(`(() => {
          const logs=[...document.querySelectorAll(${JSON.stringify(`${DONE} .codex-worklog`)})];
          const thinking=logs[0].querySelector('.worklog-step.is-thinking-seg');
          const prose=logs[0].querySelector('.worklog-think-prose');
          const commentary=logs[0].querySelector('.worklog-step.is-commentary');
          const code=commentary?.querySelector('code.inline-code');
          return {
            open: logs.map(node => node.open),
            visibleWorklogTime: (${visibleCount})('.worklog-time'),
            thinkingBorderTopWidth: getComputedStyle(thinking).borderTopWidth,
            thinkMaxHeight: getComputedStyle(prose).maxHeight,
            thinkOverflowY: getComputedStyle(prose).overflowY,
            commentaryText: (${normalizedText})(commentary),
            inlineCodeText: (${normalizedText})(code),
            inlineCodeTag: code?.tagName || '',
            fileChipText: (${normalizedText})(commentary?.querySelector('.md-file-chip')),
            fileChipPath: commentary?.querySelector('.md-file-chip')?.getAttribute('data-copy-path') || '',
            toolRows: [...document.querySelectorAll(${JSON.stringify(`${DONE} .tool-step`)})].map(node => ({
              status: node.dataset.status,
              text: (${normalizedText})(node.querySelector(':scope > summary')),
            })),
            messageText: (${normalizedText})(document.querySelector(${JSON.stringify(DONE)})),
          };
        })()`);
        assert.deepEqual(expanded.open, [true, true], label + '：两段工作流未同时展开');
        assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(`${DONE} .tool-step`)}).length`), 3,
          label + '：t1、t2、t3 各仅渲染 1 次，尾段不得重复追加前段工具');
        assert.equal(expanded.visibleWorklogTime, 0, label + '：展开后不得出现可见旧版时间行');
        assert.equal(expanded.thinkingBorderTopWidth, '0px', label + '：思考段有边框');
        assert.equal(expanded.thinkMaxHeight, 'none', label + '：思考正文仍存在最大高度限制');
        assert.notEqual(expanded.thinkOverflowY, 'auto', label + '：思考正文仍有自动滚动容器');
        assert.notEqual(expanded.thinkOverflowY, 'scroll', label + '：思考正文仍有强制滚动容器');
        assert.equal(expanded.inlineCodeTag, 'CODE', label + '：行内代码未渲染为 code 元素');
        assert.equal(expanded.inlineCodeText, '20_messages_modes.js', label + '：行内代码内容错误');
        assert.ok(expanded.fileChipText.includes('app.css'), label + '：文件胶囊文本缺失');
        assert.match(expanded.fileChipPath, /app\.css:10-30$/, label + '：文件胶囊路径或行号丢失');
        assert.ok(!expanded.commentaryText.includes('`'), label + '： commentary 中残留裸露反引号');
        const readRow = expanded.toolRows.find(row => row.status === 'done' && row.text.includes('已读取'));
        const runRow = expanded.toolRows.find(row => row.status === 'done' && row.text.includes('已运行'));
        const cancelRow = expanded.toolRows.find(row => row.status === 'cancelled');
        assert.ok(readRow, label + '：缺少已读取工具行');
        assert.match(readRow.text, /已读取 20_messages_modes\.js/, label + '：读取文件名错误');
        assert.match(readRow.text, /L140\s*[–—-]\s*L?340/, label + '：读取行号范围错误');
        assert.ok(runRow, label + '：缺少已运行工具行');
        assert.match(runRow.text, /已运行 Inspect CSS rules for message cards and worklog/, label + '：命令摘要未采用工具摘要');
        assert.ok(cancelRow, label + '：缺少已取消工具行');
        assert.match(cancelRow.text, /已取消 检索本机会话日志/, label + '：取消命令摘要错误');
        assert.doesNotMatch(expanded.messageText, /\bexit\s+0\b/i, label + '：工具摘要区域不得裸露 exit 0');
        await audit('展开态');

        // 流式消息只保留过程直播，不得泄漏完成态阶段与执行时间线。
        const liveFooter = await evaluate(`(() => {
          const root=document.querySelector(${JSON.stringify(LIVE)});
          return {
            stages: (${visibleCount})(${JSON.stringify(`${LIVE} .is-stages`) }),
            timeline: (${visibleCount})(${JSON.stringify(`${LIVE} .is-exec-timeline`) }),
            toolText: (${normalizedText})(root?.querySelector('.codex-worklog > summary')),
          };
        })()`);
        assert.equal(liveFooter.stages, 0, label + '：流式底部出现可见阶段估算');
        assert.equal(liveFooter.timeline, 0, label + '：流式底部出现可见执行时间线');
        assert.match(liveFooter.toolText, /正在执行工具/, label + '：流式工具状态未显示');
        await audit('流式底部');
        await scrollTo(`${DONE} .codex-worklog`);
        if (theme === 'light' && width === 1440 && height === 900) {
          await capture('desktop-light-expanded.png');
        } else if (theme === 'dark') {
          await capture('desktop-dark-expanded.png');
        } else if (width === 820 && height === 1180) {
          await capture('ipad-portrait-expanded.png');
        } else if (width === 390 && height === 844) {
          await capture('mobile-390-expanded.png');
        }
        await pause(250);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        console.log(`通过  ${label}｜两段折叠与展开｜插话右对齐与 PNG 加载｜工具摘要｜流式底部｜横向溢出与输入字号｜控制台错误 ${errors.length} 条`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          readyState: document.readyState,
          theme: document.documentElement.dataset.theme,
          chatText: (document.querySelector('#chatStream')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
          worklogs: [...document.querySelectorAll(${JSON.stringify(`${DONE} .codex-worklog`)})].map(node => ({
            open: node.open,
            text: (${normalizedText})(node.querySelector(':scope > summary')),
          })),
          sidebarClass: document.querySelector('#sidebar')?.className,
        }))()`).catch(() => ({}));
        const overflow = await evaluate(`(${readOverflow})(['.turn-assistant', '.codex-worklog', '.worklog-body'])`)
          .catch(() => []);
        throw new Error(
          `${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}`
          + `\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}`
          + (overflow.length ? '\n当前溢出测量：' + JSON.stringify(overflow) : ''),
          {cause: error},
        );
      } finally {
        eventHandler = () => {};
        try {
          await call('Target.disposeBrowserContext', {browserContextId});
        } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  if (shotDir) {
    const expected = [
      'desktop-light-folded.png',
      'desktop-light-expanded.png',
      'desktop-dark-expanded.png',
      'ipad-portrait-expanded.png',
      'mobile-390-expanded.png',
    ];
    assert.deepEqual([...shots].sort(), expected.sort(), '五张实拍截图未完整生成');
  }
  console.log('五视口工作流与中途插话验收 5/5 组全部通过');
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-worklog-browser-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, [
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
