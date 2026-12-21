'use strict';
// 子代理卡片移动端横向溢出回归：仅使用 Node 内置模块、本地静态/接口桩与真实 Chromium。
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
const srcDir = path.join(staticDir, 'src');
const {FRONTEND_MODULES} = require('../scripts/build_app_js.mjs');
// 与正式构建使用同一模块清单、包裹和拼接方式；仅不执行构建瘦身与产物发布。
const frontendSource = "(() => {\n  'use strict';\n" + FRONTEND_MODULES
  .map(name => fs.readFileSync(path.join(srcDir, name), 'utf8')).join('') + '})();\n';
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const THREAD_ID = 'a1b2c3d4e5f6';
const QUEUE_REASON = '显式指定模型参数｜排队等锁：等待 sa_9c45f7cb78c2 释放（static/src/00_state_markdown.js, static/src/10_shell_threads.js, static/src/90_events_init.js, static/app.css, tests/inbox_notify.cjs）';
const HOLDER_TITLE = '移动端持锁对话';
const HOLDER_LABEL = `「${HOLDER_TITLE}」子代理2`;
const STRUCTURED_PATHS = ['static/src/00_state_markdown.js', 'static/src/90_events_init.js', 'tests/inbox_notify.cjs'];
const MODEL_NAME = 'Pi Coding Agent（STEP）';
const MODEL_ID = 'tailai_gateway/step-5';
const TASK_PREVIEW = 'build_app_js.mjs / static/app.js / index.html / sw.js';
const LONG_ACTIVITY = '正在核验：' + Array.from({length: 14}, () => 'static/src/00_state_markdown.js->static/src/10_shell_threads.js->static/src/90_events_init.js->static/app.css->tests/inbox_notify.cjs').join('->');
const LONG_ERROR = '执行超时：' + Array.from({length: 12}, () => 'static/src/00_state_markdown.js->static/src/10_shell_threads.js->static/src/90_events_init.js->static/app.css->tests/inbox_notify.cjs').join('->');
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
  title: '子代理移动端超长文本溢出验收',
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

function queuedRun(id, childCount = 0) {
  return {
    id,
    parent_run_id: '',
    depth: 1,
    status: 'running',
    harness: 'pi',
    harness_name: MODEL_NAME,
    model: MODEL_ID,
    effort: 'high',
    permission_mode: 'auto',
    task: TASK_PREVIEW,
    task_preview: TASK_PREVIEW,
    routing_reason: QUEUE_REASON,
    activity_kind: 'queued',
    activity_text: '',
    tool_count: 0,
    child_count: childCount,
    duration_ms: 2400,
    changed_files: [],
    tool_events: [],
    content: '',
  };
}

const queueParent = {...queuedRun('sa_queue_children', 2),
  lock_wait: {holders: [{label: HOLDER_LABEL, thread_title: HOLDER_TITLE, subagent_index: 2, overlap_paths: STRUCTURED_PATHS}]}};
const queuePlain = queuedRun('sa_queue_plain', 0);
const activityRun = {
  id: 'sa_long_activity',
  parent_run_id: '',
  depth: 1,
  status: 'running',
  harness: 'pi',
  harness_name: MODEL_NAME,
  model: MODEL_ID,
  effort: 'high',
  permission_mode: 'auto',
  task: '核验超长无空格活动文本',
  task_preview: '核验超长无空格活动文本',
  activity_kind: 'tool',
  activity_text: LONG_ACTIVITY,
  tool_count: 3,
  child_count: 0,
  duration_ms: 6400,
  changed_files: [],
  tool_events: [],
  content: '',
};
const errorRun = {
  id: 'sa_long_error',
  parent_run_id: '',
  depth: 1,
  status: 'error',
  harness: 'pi',
  harness_name: MODEL_NAME,
  model: MODEL_ID,
  effort: 'high',
  permission_mode: 'auto',
  task: '核验超长失败原因',
  task_preview: '核验超长失败原因',
  error_text: LONG_ERROR,
  activity_kind: 'stopped',
  activity_text: '',
  tool_count: 2,
  child_count: 0,
  duration_ms: 5000,
  changed_files: [],
  tool_events: [],
  content: '',
};
const childRuns = [queuedRun('sa_queue_child_1'), queuedRun('sa_queue_child_2')];
const runs = [queueParent, queuePlain, activityRun, errorRun];
const messages = [
  {
    id: 1,
    thread_id: THREAD_ID,
    role: 'user',
    engine: 'codex',
    model: 'gpt-5-codex',
    content: '请复现排队等锁、长活动文本与失败原因在窄屏下的卡片边界。',
    status: 'done',
    created_at: 1796801990,
  },
  {
    id: 2,
    thread_id: THREAD_ID,
    role: 'assistant',
    engine: 'codex',
    model: 'gpt-5-codex',
    content: '正在核验子代理卡片在桌面、平板与手机窄屏下的横向几何。',
    status: 'streaming',
    thinking: '',
    tool_events: [],
    subagent_runs: runs,
    created_at: NOW_SEC - 5,
  },
];
const detail = {thread, messages, has_more_messages: false, queued_prompts: [], version: 'fixture-mobile-overflow-v1'};
const runById = new Map([...runs, ...childRuns].map(run => [run.id, run]));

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

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const prefs = {thinking_display: 'auto', auto_translate_thinking: false};
  const bootstrap = {
    threads: [thread],
    workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [
      {id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'},
      {id: 'pi', name: 'Pi', logged_in: true, models: [MODEL_ID], default_model: MODEL_ID},
    ],
    exits: [],
    context_windows: {},
    engine_accounts: {
      codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
      pi: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
    },
    gateway_bindings: {},
    thread_history_enabled: true,
    slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {...prefs},
    custom_providers: [],
    native_orchestrator: {},
    model_pricing: {},
  };
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8'}).end('');
    if (pathname === '/api/bootstrap') { hit('bootstrap'); return json(res, bootstrap); }
    if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/api/threads' && req.method === 'GET') { hit('threads'); return json(res, {threads: [thread]}); }
    if (pathname === `/api/threads/${THREAD_ID}` && req.method === 'GET') { hit('threadDetail'); return json(res, detail); }
    const runMatch = pathname.match(/^\/api\/subagents\/runs\/([^/]+)$/);
    if (runMatch) {
      const id = decodeURIComponent(runMatch[1]);
      hit('run:' + id);
      const found = runById.get(id);
      if (!found) return json(res, {error: '未找到子代理'}, 404);
      const children = id === queueParent.id ? childRuns : [];
      return json(res, {run: {...found, ancestors: [{id: found.id, depth: found.depth}], children}});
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
    if (relative === 'app.js') {
      return res.writeHead(200, {'Content-Type': contentTypes['.js'], 'Cache-Control': 'no-store'}).end(frontendSource);
    }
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

function stableClickPoint(selector, index = 0) {
  const node = document.querySelectorAll(selector)[index];
  if (!node || node.disabled || !node.getClientRects().length) return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function scenarioState(expected) {
  const normalized = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const card = id => document.querySelector(`.subagent-card[data-subagent-id="${id}"]`);
  return {
    queued: expected.queueIds.map(id => {
      const node = card(id);
      const hint = node?.querySelector('.subagent-queue-hint');
      const style = hint ? getComputedStyle(hint) : null;
      return {
        id,
        status: node?.dataset.status,
        title: normalized(node?.querySelector('.subagent-card-title b')),
        preview: normalized(node?.querySelector('.subagent-preview')),
        hint: normalized(hint),
        hintTitle: hint?.getAttribute('title') || '',
        foot: normalized(node?.querySelector('.subagent-card-foot')),
        whiteSpace: style?.whiteSpace,
        textOverflow: style?.textOverflow,
        overflow: style?.overflow,
      };
    }),
    activity: normalized(card(expected.activityId)?.querySelector('.subagent-activity-text')),
    error: normalized(card(expected.errorId)?.querySelector('.subagent-error-hint')),
  };
}

function layoutSnapshot() {
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const rect = node => {
    const box = node.getBoundingClientRect();
    return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
  };
  const chat = document.querySelector('#chatScroll');
  chat.scrollLeft = 200;
  const forcedScrollLeft = chat.scrollLeft;
  chat.scrollLeft = 0;
  const turns = [...document.querySelectorAll('.turn-assistant')].filter(isVisible).map(node => ({
    id: node.dataset.msgId || '', ...rect(node), scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
  }));
  const cards = [...document.querySelectorAll('.subagent-card')].filter(isVisible).map(node => {
    const outer = rect(node);
    const turn = node.closest('.turn-assistant');
    const descendants = [...node.querySelectorAll('*')].filter(isVisible).map(child => ({
      className: String(child.className || ''), tag: child.tagName.toLowerCase(), ...rect(child),
    }));
    return {
      id: node.dataset.subagentId,
      ...outer,
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
      turn: turn ? rect(turn) : null,
      descendants,
      required: Object.fromEntries([
        '.subagent-card-head', '.subagent-card-title', '.subagent-preview', '.subagent-activity',
        '.subagent-error-hint', '.subagent-card-foot', '.subagent-queue-hint',
        '.subagent-card-foot > span[aria-hidden="true"]',
      ].map(selector => {
        const child = node.querySelector(selector);
        return [selector, isVisible(child) ? rect(child) : null];
      })),
    };
  });
  return {
    innerWidth,
    rootScrollWidth: document.documentElement.scrollWidth,
    chat: {scrollWidth: chat.scrollWidth, clientWidth: chat.clientWidth, forcedScrollLeft},
    stream: (() => {
      const node = document.querySelector('#chatStream');
      return {scrollWidth: node.scrollWidth, clientWidth: node.clientWidth};
    })(),
    promptFontSize: Number.parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize),
    turns,
    cards,
  };
}

function drawerSnapshot() {
  const isVisible = node => {
    if (!node?.getClientRects().length) return false;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return Boolean(box.width && box.height && style.display !== 'none' && style.visibility !== 'hidden');
  };
  const rect = node => {
    const box = node.getBoundingClientRect();
    return {left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height};
  };
  const pane = document.querySelector('#subagentPane');
  const body = document.querySelector('#subagentBody');
  const cards = [...body.querySelectorAll('.subagent-card')].filter(isVisible).map(node => ({
    id: node.dataset.subagentId,
    ...rect(node),
    scrollWidth: node.scrollWidth,
    clientWidth: node.clientWidth,
    descendants: [...node.querySelectorAll('*')].filter(isVisible).map(child => ({
      className: String(child.className || ''), tag: child.tagName.toLowerCase(), ...rect(child),
    })),
  }));
  return {
    hidden: pane.hidden,
    pane: {...rect(pane), scrollWidth: pane.scrollWidth, clientWidth: pane.clientWidth},
    body: {...rect(body), scrollWidth: body.scrollWidth, clientWidth: body.clientWidth},
    listCount: body.querySelectorAll('.subagent-list').length,
    cards,
  };
}

function assertCardGeometry(card, label, turnRight = null) {
  assert.ok(card.scrollWidth <= card.clientWidth, `${label}：卡片 ${card.id} 内容横向溢出 ${card.scrollWidth}/${card.clientWidth}`);
  assert.ok(card.left >= -1, `${label}：卡片 ${card.id} 左边界异常`);
  if (card.turn) assert.ok(card.right <= card.turn.right + 1, `${label}：卡片 ${card.id} 冲破消息气泡右边框`);
  else if (turnRight !== null) assert.ok(card.right <= turnRight + 1, `${label}：抽屉卡片 ${card.id} 冲破内容区右边框`);
  for (const [selector, box] of Object.entries(card.required || {})) {
    if (!box) continue;
    assert.ok(box.right <= card.right + 1 && box.left >= card.left - 1,
      `${label}：卡片 ${card.id} 的 ${selector} 越界（${box.left}/${box.right}，卡片 ${card.left}/${card.right}）`);
  }
  for (const child of card.descendants) {
    assert.ok(child.right <= card.right + 1 && child.left >= card.left - 1,
      `${label}：卡片 ${card.id} 的可见子元素 ${child.tag}.${child.className} 越界（${child.left}/${child.right}）`);
  }
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  const viewports = [
    {label: '桌面宽屏 1440×900 浅色', width: 1440, height: 900, theme: 'light', touch: false},
    {label: 'iPad 横屏 1024×768 浅色', width: 1024, height: 768, theme: 'light', touch: true},
    {label: 'iPad 竖屏 768×1024 浅色', width: 768, height: 1024, theme: 'light', touch: true},
    {label: '手机端 390×844 浅色', width: 390, height: 844, theme: 'light', touch: true},
    {label: '手机端 390×844 深色', width: 390, height: 844, theme: 'dark', touch: true},
    {label: '窄安卓端 360×800 浅色', width: 360, height: 800, theme: 'light', touch: true},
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
      try {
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
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          // 跳过与本题无关的首启推荐向导，避免遮罩拦截真实点击。
          source: `try {
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
          } catch (_) {}`,
        });
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}#thread=${THREAD_ID}`});
        await until(() => evaluate(`document.readyState === 'complete'`
          + ` && document.querySelectorAll('#chatStream .subagent-card').length === 4`), '四张子代理卡片首屏渲染');
        await evaluate('document.fonts.ready.then(() => true)');
        await pause(200);
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');

        const inlineStructure = await evaluate(`(() => {
          const root=document.querySelector('#chatStream');
          const cards=[...root.querySelectorAll('.subagent-card')];
          const logs=[...root.querySelectorAll('.codex-worklog')];
          const segments=[...root.querySelectorAll('.codex-worklog .worklog-step.is-subagent-seg')];
          return {
            cards: cards.length,
            segments: segments.length,
            logs: logs.length,
            open: logs.length > 0 && logs.every(node => node.open),
            inside: cards.length > 0 && cards.every(card => Boolean(card.closest('.codex-worklog .worklog-step.is-subagent-seg'))),
            live: logs.length > 0 && logs.every(node => node.classList.contains('is-live-viewport')),
            panelMaxHeight: logs.length > 0 ? getComputedStyle(logs[0].querySelector(':scope > .worklog-panel')).maxHeight : '',
            panelOverflow: logs.length > 0 ? getComputedStyle(logs[0].querySelector(':scope > .worklog-panel')).overflowY : '',
            innerScrollbars: [...root.querySelectorAll('.worklog-panel')].filter(node => {
              const style=getComputedStyle(node);return node.scrollHeight>node.clientHeight+1 && /(?:auto|scroll)/.test(style.overflowY);
            }).length,
            expandButtons: root.querySelectorAll('[data-expand-live-think]').length,
          };
        })()`);
        assert.equal(inlineStructure.cards, 4, label + '：四张子代理卡片未内联渲染');
        assert.equal(inlineStructure.logs, 1, label + '：运行中消息应合并为单个思考框');
        assert.ok(inlineStructure.segments >= 1, label + '：缺少思考框内联子代理段');
        assert.equal(inlineStructure.open, true, label + '：运行中子代理思考框未自动展开');
        assert.equal(inlineStructure.inside, true, label + '：子代理卡片必须位于思考框内联段');
        assert.equal(inlineStructure.live, false, label + '：含子代理流式轮次错误保留限高类');
        assert.equal(inlineStructure.panelMaxHeight, 'none');
        assert.equal(inlineStructure.panelOverflow, 'visible');
        assert.equal(inlineStructure.innerScrollbars, 0, label + '：自然高度面板存在内层滚动条');
        assert.equal(inlineStructure.expandButtons, 0, label + '：自然高度面板不应显示展开按钮');

        const scenario = await evaluate(`(${scenarioState})(${JSON.stringify({
          queueIds: [queueParent.id, queuePlain.id],
          activityId: activityRun.id,
          errorId: errorRun.id,
        })})`);
        assert.deepEqual(scenario.queued.map(item => item.status), ['queued', 'queued'], label + '：排队等锁状态错误');
        for (const item of scenario.queued) {
          assert.equal(item.title, `${MODEL_NAME} / ${MODEL_ID}`, label + '：长模型名缺失');
          assert.equal(item.preview, TASK_PREVIEW, label + '：长任务预览缺失');
          const structured = item.id === queueParent.id;
          assert.equal(item.hint, structured ? `等待 ${HOLDER_LABEL} 释放` : '等待 子代理 释放', label + '：等锁主文案未精简');
          assert.doesNotMatch(item.hint, /sa_|static\/|tests\//, label + '：等锁主文案泄露裸 ID 或路径');
          assert.match(item.hintTitle, structured ? new RegExp(HOLDER_TITLE) : /持锁方/, label + '：等锁悬停提示缺少持锁方');
          assert.match(item.hintTitle, /static\/src\/00_state_markdown\.js/, label + '：等锁悬停提示缺少完整路径');
          assert.match(item.hintTitle, /tests\/inbox_notify\.cjs/, label + '：等锁悬停提示缺少路径末尾');
          assert.equal(item.whiteSpace, 'nowrap', label + '：等锁提示未保持单行');
          assert.equal(item.textOverflow, 'ellipsis', label + '：等锁提示未启用省略号');
          assert.equal(item.overflow, 'hidden', label + '：等锁提示未裁剪');
        }
        assert.match(scenario.queued[0].foot, /含 2 个下属子代理/, label + '：下属子代理标签缺失');
        assert.doesNotMatch(scenario.queued[1].foot, /下属子代理/, label + '：无下属子代理卡片出现多余标签');
        assert.equal(scenario.activity, LONG_ACTIVITY, label + '：超长无空格活动文本缺失');
        assert.equal(scenario.error, LONG_ERROR, label + '：超长失败原因缺失');

        const layout = await evaluate(`(${layoutSnapshot})()`);
        assert.equal(layout.innerWidth, width, label + '：视口宽度漂移');
        assert.ok(layout.rootScrollWidth <= layout.innerWidth,
          `${label}：整页横向溢出 ${layout.rootScrollWidth - layout.innerWidth}px`);
        assert.ok(layout.chat.scrollWidth <= layout.chat.clientWidth,
          `${label}：.chat-scroll 横向溢出 ${layout.chat.scrollWidth}/${layout.chat.clientWidth}`);
        assert.equal(layout.chat.forcedScrollLeft, 0, label + '：.chat-scroll 仍可被程序横向滚偏');
        assert.ok(layout.stream.scrollWidth <= layout.stream.clientWidth, label + '：.chat-stream 横向溢出');
        assert.ok(layout.promptFontSize >= (touch ? 16 : 15), `${label}：输入框字号 ${layout.promptFontSize}px < ${touch ? 16 : 15}px`);
        assert.equal(layout.turns.length, 1, label + '：助手消息气泡数量异常');
        for (const turn of layout.turns) {
          assert.ok(turn.left >= 0 && turn.right <= layout.innerWidth + 1,
            `${label}：助手消息气泡越界（${turn.left}/${turn.right}）`);
          assert.ok(turn.scrollWidth <= turn.clientWidth, label + '：助手消息气泡内容横向溢出');
        }
        assert.equal(layout.cards.length, 4, label + '：主对话子代理卡片数量异常');
        for (const card of layout.cards) assertCardGeometry(card, label);

        await click(`.subagent-card[data-subagent-id="${queueParent.id}"]`);
        await until(() => evaluate(`!document.querySelector('#subagentPane').hidden`
          + ` && document.querySelectorAll('#subagentBody .subagent-card').length === 2`
          + ` && document.querySelector('#subagentNotice').hidden`), '子代理详情抽屉与嵌套卡片渲染');
        await pause(200);
        const drawerQueue = await evaluate(`(() => {
          const row=[...document.querySelectorAll('#subagentBody .subagent-meta > div')].find(node=>node.querySelector('dt')?.textContent==='排队等锁');
          const route=[...document.querySelectorAll('#subagentBody .subagent-meta > div')].find(node=>node.querySelector('dt')?.textContent==='路由策略');
          return {text:row?.querySelector('dd')?.textContent,title:row?.querySelector('dd')?.title,route:route?.querySelector('dd')?.textContent};
        })()`);
        assert.deepEqual(drawerQueue, {text: `等待 ${HOLDER_LABEL} 释放`, title: `持锁对话：${HOLDER_TITLE}\n重叠路径：${STRUCTURED_PATHS.join('、')}`, route: '显式指定模型参数'}, label + '：抽屉等锁元数据未拆分');
        assert.doesNotMatch(drawerQueue.text, /sa_|static\/|tests\//, label + '：抽屉等锁主文案泄露裸 ID 或路径');
        const drawer = await evaluate(`(${drawerSnapshot})()`);
        assert.equal(drawer.hidden, false, label + '：详情抽屉未打开');
        assert.equal(drawer.listCount, 1, label + '：详情抽屉嵌套子代理列表缺失');
        assert.deepEqual(drawer.cards.map(card => card.id), childRuns.map(run => run.id),
          label + '：详情抽屉嵌套子代理卡片缺失');
        assert.ok(drawer.pane.scrollWidth <= drawer.pane.clientWidth, label + '：详情抽屉横向溢出');
        assert.ok(drawer.body.scrollWidth <= drawer.body.clientWidth,
          `${label}：详情内容区横向溢出 ${drawer.body.scrollWidth}/${drawer.body.clientWidth}`);
        for (const card of drawer.cards) assertCardGeometry(card, label + ' / 详情抽屉', drawer.body.right);
        await click('#subagentClose');
        await until(() => evaluate(`document.querySelector('#subagentPane').hidden`
          + ` && document.querySelector('#subagentShade').hidden`), '详情抽屉关闭');

        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        console.log(`通过  ${label}｜主对话 4 卡｜详情抽屉 2 卡｜根节点/聊天流/卡片零横向溢出｜输入框 ${layout.promptFontSize}px｜控制台错误 ${errors.length} 条`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          theme: document.documentElement.dataset.theme,
          chatText: (document.querySelector('#chatStream')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 800),
          drawerHidden: document.querySelector('#subagentPane')?.hidden,
          drawerText: (document.querySelector('#subagentBody')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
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
  console.log('子代理移动端溢出六组视口/主题验收全部通过');
}

async function main() {
  for (const name of ['index.html', 'app.css']) {
    assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少静态资源 static/' + name);
  }
  assert.ok(FRONTEND_MODULES.length > 0 && FRONTEND_MODULES.every(name => fs.existsSync(path.join(srcDir, name))), '缺少 static/src 前端源码');
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'static/app.css 花括号不配对');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-mobile-overflow-ui-'));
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
