'use strict';
// 思考点击卡顿五视口真机验收：纯 Node 驱动无头 Chromium，业务请求全部由本地桩服务承接。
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
const shotDir = process.env.SHOT_DIR || '';
const threadId = 't_lag';
const prefsKey = 'tailai_ui_prefs_v1';
const workspace = '/data/apps/tail-ai-hub/workspaces/default';
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function makeThread() {
  return {
    id: threadId, title: '思考点击零延迟验收', workspace_dir: workspace,
    pinned: 0, running: true, compacting: false, queued_count: 0, unread_done: 0,
    last_status: 'running', last_started_at: 1796774400, last_done_at: null,
    created_at: 1796774000, updated_at: 1796774400, active_turn_id: 4,
    preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
    preferred_exit: 'auto', permission_mode: 'auto',
  };
}

function makeMessages() {
  return [
    {
      id: 1, thread_id: threadId, role: 'user', engine: 'codex', model: 'gpt-5-codex',
      content: '请检查历史思考明细。', thinking: '', tool_events: [], status: 'done',
      created_at: 1796774390, done_at: 1796774391,
    },
    {
      id: 2, thread_id: threadId, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', content: '历史检查完成。', thinking: '', tool_events: [], trace_deferred: true,
      has_thinking: true, thinking_chars: 680, tool_count: 1, duration_ms: 3200,
      stage_metrics: {thinking_ms: 2100, first_body_ms: 2300, total_tokens: 520},
      created_at: 1796774391, done_at: 1796774395,
    },
    {
      id: 4, thread_id: threadId, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'streaming', content: '', thinking: '', tool_events: [],
      stage_metrics: {thinking_ms: 0}, created_at: Math.floor(Date.now() / 1000) - 4,
    },
  ];
}

function makeTrace() {
  return {
    thinking: '历史思考：先检查接口，再核对产物，最后确认结果。',
    tool_events: [{
      id: 'history_tool', name: 'shell', title: 'Shell', status: 'done',
      detail: 'pwd && printf checked', output: workspace, duration_ms: 120,
    }],
    stage_metrics: {
      thinking_ms: 2100, first_body_ms: 2300, total_tokens: 520,
      phases: {
        thinking: {duration_ms: 2100, chars: 680},
        tools: {duration_ms: 120, step_count: 1},
        answer: {duration_ms: 400, chars: 7},
      },
      trace_stream: [
        {kind: 'thinking', text: '历史思考：先检查接口。', ts_ms: 10},
        {kind: 'commentary', text: '正在核对历史产物。', ts_ms: 500},
        {kind: 'tool', tool_id: 'history_tool', ts_ms: 700},
        {kind: 'thinking', text: '历史检查结论已确认。', ts_ms: 900},
      ],
    },
  };
}

function longContent() {
  const lines = Array.from({length: 36}, (_, index) => `const check_${index + 1} = () => ({ index: ${index + 1}, ok: true });`).join('\n');
  return ['流式长正文已经开始渲染。', '', '```js', lines, '```', '', '第二段代码与结论：', '', '```js',
    'export const verify = () => checks.every(check => check.ok);', '```', '', '全部检查完成。'].join('\n');
}

function fixtureServer() {
  const sockets = new Set();
  const threadSockets = new Set();
  const hits = {};
  let thread = makeThread();
  let messages = makeMessages();
  let doneArmed = false;
  let completed = false;
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const bootstrap = {
    threads: [thread], workspaces: [{path: workspace, name: 'default'}],
    engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
    exits: [], context_windows: {}, engine_accounts: {}, gateway_bindings: {},
    thread_history_enabled: false, slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {}, auth: {unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false},
    custom_providers: [], native_orchestrator: {}, model_pricing: {},
  };

  function websocketFrame(value) {
    const payload = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.from([0x81, length]);
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    // 服务端文本帧按 RFC6455 发送，不设置掩码位。
    return Buffer.concat([header, payload]);
  }

  function broadcast(value) {
    const frame = websocketFrame(value);
    for (const socket of threadSockets) socket.write(frame);
  }

  function finishMessage() {
    messages = messages.map(message => message.id === 4 ? {
      ...message, status: 'done', thinking: '', tool_events: [], trace_deferred: true,
      has_thinking: true, thinking_chars: 1800, tool_count: 5, duration_ms: 6400,
      stage_metrics: {thinking_ms: 4200, total_tokens: 1600}, done_at: 1796774410,
    } : message);
    thread = {...thread, running: false, active_turn_id: null, last_status: 'done', last_msg_id: 4, last_done_at: 1796774410};
    bootstrap.threads = [thread];
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const {pathname, searchParams} = url;
    const json = (data, status = 200) => res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/auth/status') {
      hit('authStatus');
      return json({unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false});
    }
    if (pathname === '/api/bootstrap') { hit('bootstrap'); return json(bootstrap); }
    if (pathname === '/api/threads' && req.method === 'GET') { hit('threads'); return json({threads: [thread]}); }
    if (/^\/api\/threads\/[^/]+$/.test(pathname)) {
      if (decodeURIComponent(pathname.split('/').pop()) !== threadId) return json({thread: null, messages: []}, 404);
      if (searchParams.get('page') === '1' && searchParams.get('slim') === '1') {
        hit('slim');
        if (doneArmed) {
          finishMessage();
          doneArmed = false;
          if (!completed) {
            completed = true;
            // 先返回 slim 完成态，再推完成事件，确保自动刷新命中真实完成响应。
            res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'})
              .end(JSON.stringify({thread, messages, has_more_messages: false, queued_prompts: [], version: 'fixture-v2'}));
            broadcast({type: 'turn_done', thread_id: threadId, message_id: 4, status: 'done', thread});
            return;
          }
        }
      }
      hit('detail');
      return json({thread, messages, has_more_messages: false, queued_prompts: [], version: completed ? 'fixture-v2' : 'fixture-v1'});
    }
    if (pathname === `/api/threads/${threadId}/messages/2/trace`) {
      hit('trace2'); return json(makeTrace());
    }
    if (pathname === `/api/threads/${threadId}/messages/4/trace`) {
      hit('trace4'); return json(makeTrace());
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') { hit('prefs'); return json({ok: true, ui_prefs: {}}); }
      return json({ui_prefs: {}});
    }
    if (pathname.endsWith('/read')) return json({ok: true});
    if (pathname.endsWith('/cowork')) return json({assistant_id: null, enabled_skills: [], disabled_skills: []});
    if (pathname === '/api/workspaces') return json({workspaces: bootstrap.workspaces});
    if (pathname === '/api/engines') return json({engines: bootstrap.engines});
    if (pathname === '/api/inbox') return json({counts: {all: 0}, items: []});
    if (pathname === '/api/pc/sessions') return json({hosts: [], sessions: [], session_count: 0});
    if (pathname.startsWith('/api/')) return json({});
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    fs.promises.readFile(file).then(bytes => res.writeHead(200, {
      'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store',
    }).end(bytes)).catch(() => res.writeHead(404).end());
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === `/ws/threads/${threadId}`) threadSockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => {
      sockets.delete(socket);
      threadSockets.delete(socket);
    });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });

  return {
    server, hits, broadcast, threadSockets,
    reset() {
      for (const key of Object.keys(hits)) delete hits[key];
      thread = makeThread();
      messages = makeMessages();
      doneArmed = false;
      completed = false;
      bootstrap.threads = [thread];
      for (const socket of sockets) socket.destroy();
      threadSockets.clear();
      sockets.clear();
    },
    armDone() { doneArmed = true; },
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
      onEvent?.(message);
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
    await pause(40);
  }
  throw new Error('等待超时：' + label);
}

function stableClickPoint(selector) {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.visibility === 'hidden' || style.display === 'none') return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function readOverflow(selectors) {
  const rows = [];
  for (const selector of selectors) {
    for (const node of document.querySelectorAll(selector)) {
      if (!node.getClientRects().length) continue;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      rows.push({selector, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
        overflow: node.scrollWidth - node.clientWidth});
    }
  }
  return rows;
}

function readButtonOverlap() {
  const problems = [];
  // 横向滚动容器会裁剪胶囊按钮，必须按祖先 overflow 计算真实可见矩形。
  const visibleRect = node => {
    const initial = node.getBoundingClientRect();
    const rect = {left: initial.left, top: initial.top, right: initial.right, bottom: initial.bottom};
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const clip = parent.getBoundingClientRect();
      rect.left = Math.max(rect.left, clip.left);
      rect.top = Math.max(rect.top, clip.top);
      rect.right = Math.min(rect.right, clip.right);
      rect.bottom = Math.min(rect.bottom, clip.bottom);
    }
    rect.width = rect.right - rect.left;
    rect.height = rect.bottom - rect.top;
    return rect;
  };
  const groups = ['.composer-bar', '.turn-actions', '.asst-head', '.worklog-body', '.turn-report', '#modelPopover', '.floating-header'];
  for (const selector of groups) {
    for (const group of document.querySelectorAll(selector)) {
      const buttons = [...group.querySelectorAll('button')].filter(node => {
        if (!node.getClientRects().length || node.disabled || node.hidden) return false;
        const style = getComputedStyle(node);
        const box = visibleRect(node);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
          && box.width > 0.5 && box.height > 0.5 && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight;
      });
      for (let i = 0; i < buttons.length; i += 1) {
        for (let j = i + 1; j < buttons.length; j += 1) {
          const a = visibleRect(buttons[i]);
          const b = visibleRect(buttons[j]);
          const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (width > 0.5 && height > 0.5) problems.push(`${selector}：「${buttons[i].textContent.trim()}」与「${buttons[j].textContent.trim()}」重叠 ${width.toFixed(1)}×${height.toFixed(1)}px`);
        }
      }
    }
  }
  return problems;
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
  const viewports = [
    {label: 'desktop-light', width: 1440, height: 900, theme: 'light', touch: false},
    {label: 'desktop-dark', width: 1440, height: 900, theme: 'dark', touch: false},
    {label: 'ipad-landscape', width: 1024, height: 768, theme: 'light', touch: true},
    {label: 'ipad-portrait', width: 820, height: 1180, theme: 'light', touch: true},
    {label: 'mobile-390', width: 390, height: 844, theme: 'light', touch: true},
  ];
  const results = [];
  try {
    for (const viewport of viewports) {
      const {label, width, height, theme, touch} = viewport;
      fixture.reset();
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      let maxOverflow = 0;
      let minFontSize = Infinity;
      eventHandler = message => {
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
          errors.push(message.params.entry.text);
        }
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      };
      const visible = selector => evaluate(`(() => {
        const node=document.querySelector(${JSON.stringify(selector)});
        return Boolean(node?.getClientRects().length && node.getBoundingClientRect().width && node.getBoundingClientRect().height
          && getComputedStyle(node).visibility!=='hidden' && getComputedStyle(node).display!=='none');
      })()`);
      const click = async selector => {
        const point = await until(() => evaluate(`(${stableClickPoint})(${JSON.stringify(selector)})`), '可点击 ' + selector, 6000);
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
        await pause(80);
      };
      const audit = async phase => {
        const result = await evaluate(`(() => ({
          width: innerWidth, height: innerHeight,
          rootOverflow: document.documentElement.scrollWidth-innerWidth,
          overflow: (${readOverflow})(['article.turn-assistant','details.codex-worklog']),
          overlap: (${readButtonOverlap})(),
          font: Number.parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize),
        }))()`);
        assert.equal(result.width, width, label + ' / ' + phase + '：视口宽度漂移');
        assert.equal(result.height, height, label + ' / ' + phase + '：视口高度漂移');
        maxOverflow = Math.max(maxOverflow, result.rootOverflow, 0);
        for (const row of result.overflow) {
          maxOverflow = Math.max(maxOverflow, row.overflow);
          assert.ok(row.overflow <= 1, `${label} / ${phase}：${row.selector} 横向溢出 ${row.overflow}px`);
        }
        assert.ok(result.rootOverflow <= 1, `${label} / ${phase}：页面横向溢出 ${result.rootOverflow}px`);
        assert.deepEqual(result.overlap, [], label + ' / ' + phase + '：可见操作按钮矩形重叠');
        // 桌面精细指针下 Pi 输入岛字号为 15px；触屏/窄屏保持 16px 防止聚焦缩放。
        const minFont = touch ? 16 : 15;
        assert.ok(result.font >= minFont, `${label} / ${phase}：输入框字号 ${result.font}px < ${minFont}px`);
        minFontSize = Math.min(minFontSize, result.font);
      };
      const assertFoldClear = async selector => {
        const clear = await evaluate(`(() => {
          const node=document.querySelector(${JSON.stringify(selector)});
          if(!node?.open)return false;
          const box=node.getBoundingClientRect();
          let next=node.nextElementSibling;
          while(next){const style=getComputedStyle(next);if(style.display!=='none'&&style.visibility!=='hidden'&&next.getBoundingClientRect().height)break;next=next.nextElementSibling;}
          if(next){const below=next.getBoundingClientRect();if(box.bottom>below.top+1)return false;}
          const content=[...node.children].find(child=>child.tagName!=='SUMMARY');
          if(!content)return false;
          const rect=content.getBoundingClientRect();
          if(!(rect.height>0&&rect.width>0))return false;
          return true;
        })()`);
        assert.equal(clear, true, label + '：深层折叠区展开后遮挡下方内容：' + selector);
      };

      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Log.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme}, {name: 'prefers-reduced-motion', value: 'no-preference'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `(() => {
          try {
            localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status:'skipped', at: Date.now()}));
            localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
            localStorage.setItem(${JSON.stringify(prefsKey)}, JSON.stringify({thinking_display:'auto',auto_translate_thinking:false,drawer_open:false}));
          } catch (_) {}
        })();`});
        await dev('Page.navigate', {url: `${origin}/?viewport=${label}`});
        await until(() => evaluate("document.readyState==='complete' && document.querySelector('[data-tid=\"t_lag\"]')!==null"), '首屏与验收会话渲染');
        if (theme === 'dark') assert.equal(await evaluate("localStorage.getItem('tailai_theme')"), 'dark', label + '：深色主题未写入 localStorage');
        if (width <= 860) {
          await click('#toggleSidebarBtn');
          await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"), '窄屏侧栏抽屉打开');
        }
        await click('[data-tid="t_lag"]');
        await until(() => visible('article[data-msg-id="2"] details.codex-worklog'), '历史完成消息渲染');
        await until(() => fixture.threadSockets.size === 1, '会话 WebSocket 已连接');
        if (width <= 860) await until(() => evaluate("document.querySelector('#sidebar').getBoundingClientRect().right <= 0.5"), '选择会话后侧栏收起');

        // 一、历史纯 slim：首次展开必须请求一次明细，深层折叠均可打开且不遮挡。
        const historyDetails = 'article[data-msg-id="2"] details.codex-worklog';
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(historyDetails)}).open`), false, label + '：历史思考条初始必须收起');
        await click(historyDetails + ' > summary');
        await until(() => visible(historyDetails + ' .worklog-body'), '历史思考明细渲染');
        await until(() => (fixture.hits.trace2 || 0) === 1, '历史明细仅请求一次');
        assert.ok(await evaluate(`document.querySelectorAll(${JSON.stringify(historyDetails + ' details.tool-step')}).length >= 1`), label + '：历史工具步骤缺失');
        assert.doesNotMatch(await evaluate(`document.querySelector(${JSON.stringify(historyDetails)}).textContent`), /正在读取明细…/, label + '：历史明细残留加载态');
        const article2 = 'article[data-msg-id="2"]';
        const deepFolds = [
          historyDetails + ' details.tool-step > summary',
          article2 + ' details.turn-report > summary',
          article2 + ' details.is-stages > summary',
          article2 + ' details.is-exec-timeline > summary',
        ];
        for (const selector of deepFolds) {
          await click(selector);
          await until(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).parentElement.open`), '深层折叠展开 ' + selector);
          await assertFoldClear(selector.replace(' > summary', ''));
        }
        await audit('历史深层展开');

        // 二、流式消息先进入内存，再以 slim 完成态刷新；点击不得再次请求轨迹。
        await fixture.broadcast({type: 'turn_started', thread_id: threadId, message_id: 4});
        const tools = Array.from({length: 5}, (_, index) => ({
          id: `live_tool_${index + 1}`, name: 'shell', title: 'Shell', status: 'done',
          detail: `printf step-${index + 1}`, output: `step-${index + 1} ok`, duration_ms: 80 + index * 10,
        }));
        const traceStream = [];
        for (let index = 0; index < 16; index += 1) {
          const toolIndex = index % 5;
          if (index % 3 === 2) traceStream.push({kind: 'tool', tool_id: tools[toolIndex].id, ts_ms: 100 + index * 100});
          else if (index % 3 === 1) traceStream.push({kind: 'commentary', text: `流式进展 ${index + 1}：正在核对第 ${toolIndex + 1} 项检查。`, ts_ms: 100 + index * 100});
          else traceStream.push({kind: 'thinking', text: `流式思考段落 ${index + 1}：逐项验证输入、边界与输出，确保结论可复现。`, ts_ms: 100 + index * 100});
          const partial = index < 15 ? ['流式长正文已经开始渲染。', '', '```js', ...linesForPartial(index), '```'].join('\n') : longContent();
          await fixture.broadcast({
            type: 'turn_update', thread_id: threadId, message_id: 4, status: 'streaming',
            content: partial, thinking: traceStream.filter(item => item.kind === 'thinking').map(item => item.text).join('\n'),
            tool_events: index >= 14 ? tools : tools.slice(0, Math.min(5, index + 1)),
            telemetry: {stage_metrics: {
              thinking_ms: 300 + index * 240, first_body_ms: 600 + index * 180,
              current_phase: index < 14 ? 'thinking' : 'answer', total_tokens: 300 + index * 80,
              phases: {thinking: {duration_ms: 300 + index * 240}, tools: {duration_ms: 400, step_count: Math.min(5, index + 1)}},
              trace_stream: traceStream.slice(),
            }},
          });
        }
        function linesForPartial(count) {
          return Array.from({length: Math.min(36, count + 1)}, (_, index) => `const partial_${index} = ${index};`);
        }
        await until(() => visible('article[data-msg-id="4"]'), '流式消息 DOM 已渲染');
        await until(() => evaluate("document.querySelector('article[data-msg-id=\"4\"]')?.textContent.includes('全部检查完成。')"), '流式长正文已渲染');
        fixture.armDone();
        const slimBeforeDone = fixture.hits.slim || 0;
        await fixture.broadcast({type: 'turn_done', thread_id: threadId, message_id: 4, status: 'done', thread: {
          ...makeThread(), running: false, active_turn_id: null, last_status: 'done', last_msg_id: 4, last_done_at: 1796774410,
        }});
        await until(() => (fixture.hits.slim || 0) > slimBeforeDone, '完成后自动 slim 刷新');
        await until(() => evaluate("(() => { const d=document.querySelector('article[data-msg-id=\"4\"] details.codex-worklog'); return d && !d.open; })()"), '完成后思考条自动收起');
        const beforeTrace4 = fixture.hits.trace4 || 0;
        const clickMeasurement = await evaluate(`(() => {
          const details=document.querySelector('article[data-msg-id="4"] details.codex-worklog');
          const summary=details.querySelector(':scope > summary');
          const start=performance.now();summary.click();
          const firstMs=performance.now()-start;
          const body=details.querySelector('.worklog-body');
          const immediate={firstMs,open:details.open,hasBody:Boolean(body),text:body?.textContent||'',
            loading:(body?.textContent||'').includes('正在读取明细…'),streamText:(body?.textContent||'').includes('流式思考段落 16')};
          summary.click();
          const closed={open:details.open,retained:Boolean(details.querySelector('.worklog-body')),sameBody:details.querySelector('.worklog-body')===body};
          const secondStart=performance.now();summary.click();
          const secondMs=performance.now()-secondStart;
          return {firstMs,secondMs,immediate,closed,reopened:details.open,sameBodyAfter:details.querySelector('.worklog-body')===body};
        })()`);
        assert.equal(clickMeasurement.immediate.open, true, label + '：完成后首次点击未同步展开');
        assert.equal(clickMeasurement.immediate.hasBody, true, label + '：完成后首次点击未同步生成工作日志');
        assert.equal(clickMeasurement.immediate.loading, false, label + '：内存轨迹点击后出现加载态');
        assert.equal(clickMeasurement.immediate.streamText, true, label + '：内存流式思考文本未保留');
        assert.equal(clickMeasurement.closed.open, false, label + '：点击后未收起');
        assert.equal(clickMeasurement.closed.retained, true, label + '：收起销毁了工作日志节点');
        assert.equal(clickMeasurement.closed.sameBody, true, label + '：收起替换了工作日志节点');
        assert.equal(clickMeasurement.reopened, true, label + '：第二次点击未展开');
        assert.equal(clickMeasurement.sameBodyAfter, true, label + '：第二次展开未复用原工作日志节点');
        assert.ok(clickMeasurement.firstMs < 50, `${label}：首次同步展开 ${clickMeasurement.firstMs.toFixed(3)}ms >= 50ms`);
        assert.ok(clickMeasurement.secondMs < 15, `${label}：二次同步展开 ${clickMeasurement.secondMs.toFixed(3)}ms >= 15ms`);
        await pause(250);
        assert.equal(fixture.hits.trace4 || 0, beforeTrace4, label + '：内存轨迹点击触发了 /messages/4/trace');
        await audit('完成思考展开');

        // 三、手机端真实点开并关闭选模浮层，确认不误触、不遮挡输入框。
        if (label === 'mobile-390') {
          const articleBefore = await evaluate("document.querySelector('article[data-msg-id=\"4\"]').innerText");
          const beforeOverlap = await evaluate(`(() => {
            const target=document.querySelector('#modelChipBtn').getBoundingClientRect();
            const others=[document.querySelector('#promptInput'),...document.querySelectorAll('.composer-bar button')]
              .filter(node=>node&&node.id!=='modelChipBtn'&&node.getClientRects().length&&getComputedStyle(node).visibility!=='hidden'&&getComputedStyle(node).display!=='none');
            return others.some(node=>{const box=node.getBoundingClientRect();
              return Math.min(target.right,box.right)-Math.max(target.left,box.left)>0.5
                &&Math.min(target.bottom,box.bottom)-Math.max(target.top,box.top)>0.5;});
          })()`);
          assert.equal(beforeOverlap, false, label + '：选模按钮与输入框或同栏按钮重叠');
          await click('#modelChipBtn');
          await until(() => visible('#modelPopover'), '手机选模浮层打开');
          const placement = await evaluate(`(() => {
            const pop=document.querySelector('#modelPopover').getBoundingClientRect();
            return {inside:pop.left>=-1&&pop.top>=-1&&pop.right<=innerWidth+1&&pop.bottom<=innerHeight+1};
          })()`);
          assert.equal(placement.inside, true, label + '：选模浮层超出视口');
          await click('#modelChipBtn');
          await until(() => evaluate("document.querySelector('#modelPopover').hidden"), '手机选模浮层关闭');
          const promptHit = await evaluate(`(() => {
            const prompt=document.querySelector('#promptInput');
            const box=prompt.getBoundingClientRect();
            const hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
            return hit===prompt||prompt.contains(hit);
          })()`);
          assert.equal(promptHit, true, label + '：选模浮层关闭后仍遮挡输入框');
          assert.equal(await evaluate("document.querySelector('article[data-msg-id=\"4\"]').innerText"), articleBefore, label + '：选模操作误触修改了消息');
          await audit('选模浮层开闭');
        }

        await evaluate("document.querySelector('article[data-msg-id=\"4\"] details.codex-worklog > summary').scrollIntoView({block:'start',behavior:'instant'})");
        await pause(150);
        await audit('截图前最终版面');
        await pause(250);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为 0 条');
        let screenshot = '';
        if (shotDir) {
          fs.mkdirSync(shotDir, {recursive: true});
          screenshot = path.join(shotDir, label + '.png');
          const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false, fromSurface: true});
          const bytes = Buffer.from(data, 'base64');
          assert.ok(bytes.length > 1000, label + '：截图内容为空');
          assert.equal(bytes.subarray(1, 4).toString(), 'PNG', label + '：截图不是 PNG');
          fs.writeFileSync(screenshot, bytes);
        }
        results.push({label, firstMs: clickMeasurement.firstMs, secondMs: clickMeasurement.secondMs,
          maxOverflow, minFontSize, screenshot, errors: errors.length});
        console.log(`通过  ${label}｜首次展开 ${clickMeasurement.firstMs.toFixed(3)}ms｜二次展开 ${clickMeasurement.secondMs.toFixed(3)}ms｜最大横向溢出 ${maxOverflow}px｜输入框最小字号 ${minFontSize}px｜console/pageerror ${errors.length} 条${screenshot ? '｜截图 ' + screenshot : ''}`);
      } catch (error) {
        const diagnostic = await evaluate(`(() => ({
          href:location.href, theme:document.documentElement.dataset.theme,
          sidebar:document.querySelector('#sidebar')?.className,
          messages:[...document.querySelectorAll('article[data-msg-id]')].map(node=>node.dataset.msgId),
          worklogs:[...document.querySelectorAll('details.codex-worklog')].map(node=>({open:node.open,key:node.dataset.traceKey,text:node.textContent.replace(/\\s+/g,' ').trim().slice(0,180)})),
          chatText:(document.querySelector('#chatStream')?.textContent||'').replace(/\\s+/g,' ').trim().slice(0,500),
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
    return results;
  } finally {
    eventHandler = () => {};
  }
}

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少真实静态产物 static/' + name);
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  if (shotDir) fs.mkdirSync(shotDir, {recursive: true});
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'thinking-click-lag-e2e-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'],
    {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true});
    await once(browser, 'spawn');
    const results = await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port, fixture);
    assert.equal(results.length, 5, '验收视口数量不是 5');
    if (shotDir) {
      for (const result of results) {
        const stat = fs.statSync(result.screenshot);
        assert.ok(stat.size > 1000, '截图文件为空：' + result.screenshot);
      }
    }
    console.log('思考点击零延迟五视口真机验收 5/5 全部通过');
  } finally {
    fixture.close();
    if (browser?.pid) {
      try { process.kill(-browser.pid, 'SIGKILL'); } catch (_) {}
      if (browser.exitCode === null && !browser.signalCode) {
        const closed = once(browser, 'close');
        browser.kill('SIGKILL');
        await closed;
      }
    }
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
