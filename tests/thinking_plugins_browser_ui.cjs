'use strict';
// 思考时序、四档显示与原生插件中心：纯 Node + CDP 真机视口验收。
// 仅读取 static/index.html、static/app.js、static/app.css；所有业务接口由本地桩服务提供。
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
const WORKSPACE = '/data/apps/tail-ai-hub/workspaces/default';
const THREAD_ID = 't_demo';
const PREFS_KEY = 'tailai_ui_prefs_v1';
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};

const thread = {
  id: THREAD_ID, title: '思考与插件真机验收', workspace_dir: WORKSPACE,
  pinned: 0, running: 1, compacting: false, queued_count: 0, unread_done: 0,
  last_status: 'running', last_started_at: 1796774400, last_done_at: null,
  created_at: 1796774000, updated_at: 1796774400,
  preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
  preferred_exit: 'auto', permission_mode: 'auto',
};

function buildMessages() {
  return [
    {
      id: 1, thread_id: THREAD_ID, role: 'user', engine: 'codex', model: 'gpt-5-codex',
      content: '请检查项目并给出结论。', thinking: '', tool_events: [], status: 'done',
      created_at: 1796774390, done_at: 1796774391,
    },
    {
      id: 2, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'done', content: '检查完成，构建产物正常。',
      thinking: '**Inspect the build**\nI need to inspect the final build output carefully.',
      tool_events: [
        {id: 'tool_done', name: 'shell', title: 'Shell', status: 'done', detail: 'pwd', output: WORKSPACE, duration_ms: 120},
      ],
      stage_metrics: {
        current_phase: 'answer', thinking_ms: 2500, thinking_headline: '检查最终构建',
        phases: {
          thinking: {duration_ms: 2500}, tools: {duration_ms: 120, step_count: 1},
          answer: {duration_ms: 400, chars: 12},
        },
        trace_stream: [
          {kind: 'thinking', text: '**Inspect the build**\nI need to inspect the final build output carefully.', ts_ms: 10},
          {kind: 'commentary', text: '正在读取最终构建产物', ts_ms: 500},
          {kind: 'tool', tool_id: 'tool_done', ts_ms: 700},
          {kind: 'thinking', text: '**Verify the result**\nThe output is complete and consistent.', ts_ms: 900},
          {kind: 'answer', text: '检查完成，构建产物正常。', ts_ms: 1200},
        ],
      },
      created_at: 1796774391, done_at: 1796774395, duration_ms: 4000,
      input_tokens: 1000, output_tokens: 120, total_tokens: 1120,
    },
    {
      id: 3, thread_id: THREAD_ID, role: 'assistant', engine: 'codex', model: 'gpt-5-codex',
      status: 'streaming', content: '', thinking: '',
      tool_events: [
        {id: 'tool_running', name: 'shell', title: 'Shell', status: 'running', detail: 'npm run build', output: '', duration_ms: 0},
      ],
      stage_metrics: {
        current_phase: 'tools', thinking_ms: 1800, thinking_headline: '执行最终构建',
        phases: {thinking: {duration_ms: 1800}, tools: {duration_ms: 0, step_count: 1}},
        trace_stream: [
          {kind: 'thinking', text: '**Run the build**\nI will run the final build now.', ts_ms: 10},
          {kind: 'tool', tool_id: 'tool_running', ts_ms: 300},
        ],
      },
      created_at: 1796774399, input_tokens: 900, output_tokens: 0,
    },
  ];
}

function buildPlugins() {
  return {
    engines: {
      agy: {available: true, count: 2}, codex: {available: true, count: 1}, pi: {available: true, count: 1},
    },
    plugins: [
      {
        engine: 'agy', plugin_id: 'swarm', name: 'swarm', source: 'builtin', builtin: true,
        installed: true, enabled: true, version: '1.0.0', description: 'AGY 内置多代理协作插件',
        components: {
          skills: [{name: 'swarm-plan', description: '拆解并分派任务'}],
          hooks: ['SessionStart'], agents: [{name: 'reviewer', description: '独立审查'}],
        },
        suggested_prompts: ['用 swarm 审查当前改动'],
      },
      {
        engine: 'agy', plugin_id: 'agy-global', name: 'AGY 全局工作流', source: 'global',
        installed: true, enabled: true, description: 'AGY 全局插件', components: {skills: ['workflow']},
      },
      {
        engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers', source: 'market',
        installed: false, enabled: false, description: 'Codex 精选市场插件',
        install_target: 'superpowers@openai-api-curated', components: {skills: ['test-driven-development']},
      },
      {
        engine: 'pi', plugin_id: 'pi-extension', name: 'Pi 扩展', source: 'workspace',
        installed: true, enabled: true, description: 'Pi 工作区扩展', components: {skills: ['pi-review']},
      },
    ],
    curated: [
      {
        engine: 'codex', plugin_id: 'curated-extra', name: '精选推荐插件', source: 'market',
        install_target: 'extra@openai-api-curated', description: '精选推荐', components: {skills: ['curated-skill']},
      },
    ],
    sync_status: {agy_accounts: 3, in_sync: false, missing_map: {gamma: '/missing/gamma'}},
  };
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

function fixtureServer() {
  const sockets = new Set();
  const hits = {};
  const prefWrites = [];
  const messages = buildMessages();
  const threads = [thread];
  const plugins = buildPlugins();
  const bootstrap = {
    threads, workspaces: [{path: WORKSPACE, name: 'default'}],
    engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
    exits: [], context_windows: {}, engine_accounts: {}, gateway_bindings: {},
    thread_history_enabled: false, slash_capabilities: {},
    pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
    ui_prefs: {}, auth: {unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false},
    custom_providers: [], native_orchestrator: {}, model_pricing: {},
  };
  const hit = key => { hits[key] = (hits[key] || 0) + 1; };
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    const json = (data, status = 200) => res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/auth/status') {
      hit('authStatus');
      return json({unlocked: true, authenticated: true, auth_enabled: false, access_mode: 'open', has_password: false});
    }
    if (pathname === '/api/bootstrap') { hit('bootstrap'); return json(bootstrap); }
    if (pathname === '/api/threads' && req.method === 'GET') { hit('threads'); return json({threads}); }
    if (/^\/api\/threads\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').pop());
      if (id === THREAD_ID) {
        hit('threadDetail');
        return json({thread, messages, has_more_messages: false, queued_prompts: [], version: 'fixture-v1'});
      }
      return json({thread: null, messages: []}, 404);
    }
    if (pathname === '/api/ui-prefs') {
      if (req.method === 'PUT' || req.method === 'POST') {
        hit('uiPrefsPut');
        const body = await readBody(req);
        prefWrites.push(body);
        return json({ok: true, ui_prefs: {}});
      }
      return json({ui_prefs: {}});
    }
    if (pathname === '/api/cli-powertools/translate-thinking' && req.method === 'POST') {
      hit('translate'); await readBody(req);
      return json({ok: true, translated: '这是中文对照译文'});
    }
    if (pathname === '/api/plugins' && req.method === 'GET') { hit('pluginsGet'); return json(plugins); }
    if (pathname === '/api/plugins/toggle' && req.method === 'POST') {
      hit('pluginsToggle'); const body = await readBody(req);
      const plugin = plugins.plugins.find(item => item.engine === body?.engine && item.plugin_id === body?.plugin_id);
      if (plugin) plugin.enabled = Boolean(body.enabled);
      return json({ok: true});
    }
    if (pathname === '/api/plugins/validate' && req.method === 'POST') {
      hit('pluginsValidate'); await readBody(req);
      return json({ok: true, errors: [], warnings: ['示例警告'], notes: ['校验通过']});
    }
    if (pathname === '/api/plugins/sync-accounts' && req.method === 'POST') {
      hit('pluginsSync'); await readBody(req);
      plugins.sync_status.in_sync = true; plugins.sync_status.missing_map = {};
      return json({ok: true, message: '已同步 3 个账号'});
    }
    if (pathname === '/api/workspaces') return json({workspaces: bootstrap.workspaces});
    if (pathname === '/api/engines') return json({engines: bootstrap.engines});
    if (pathname === '/api/inbox') return json({counts: {all: 0}, items: []});
    if (pathname === '/api/pc/sessions') return json({hosts: [], sessions: [], session_count: 0});
    if (pathname.endsWith('/cowork')) return json({assistant_id: null, enabled_skills: [], disabled_skills: []});
    if (pathname.endsWith('/read')) return json({ok: true});
    if (pathname.startsWith('/api/')) return json({});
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
    server, hits, prefWrites,
    resetHits() {
      for (const key of Object.keys(hits)) delete hits[key];
      prefWrites.length = 0;
      Object.assign(plugins, buildPlugins());
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close(); server.closeAllConnections();
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0, partial = '';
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
      clearTimeout(timer); pending.delete(id);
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

function stablePoint(selector) {
  const node = document.querySelector(selector);
  if (!node || node.disabled || !node.getClientRects().length) return null;
  const style = getComputedStyle(node);
  if (style.visibility === 'hidden' || style.display === 'none') return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const sample = () => {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
    const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? {x, y} : null;
  };
  return sample();
}

async function stableClickPoint(selector) {
  const node = document.querySelector(selector);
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
      if (!node.getClientRects().length) continue;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      rows.push({
        selector, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
        overflow: node.scrollWidth - node.clientWidth,
      });
    }
  }
  return rows;
}

function readButtonOverlap(selectors) {
  const problems = [];
  for (const selector of selectors) {
    for (const group of document.querySelectorAll(selector)) {
      const buttons = [...group.querySelectorAll('button')].filter(node => {
        if (!node.getClientRects().length || node.disabled === false && node.hidden) return false;
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
      });
      for (let i = 0; i < buttons.length; i += 1) {
        for (let j = i + 1; j < buttons.length; j += 1) {
          const a = buttons[i].getBoundingClientRect(), b = buttons[j].getBoundingClientRect();
          const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (width > 0.5 && height > 0.5) {
            problems.push(`${selector}: 「${buttons[i].textContent.trim()}」与「${buttons[j].textContent.trim()}」重叠 ${width.toFixed(1)}×${height.toFixed(1)}px`);
          }
        }
      }
    }
  }
  return problems;
}

function readFontSizes() {
  return ['.plugin-search', '.plugin-target-input'].map(selector => {
    const node = document.querySelector(selector);
    return {selector, fontSize: node ? Number.parseFloat(getComputedStyle(node).fontSize) : 0};
  });
}

function readPluginCards() {
  return [...document.querySelectorAll('.plugin-grid:not(.plugin-curated-grid) .plugin-card')].map(card => ({
    key: card.dataset.pluginKey, engine: card.dataset.pluginKey.split(':')[0],
    text: card.textContent.replace(/\s+/g, ' ').trim(),
    uninstall: Boolean(card.querySelector('[data-action="uninstall"]')),
    install: Boolean(card.querySelector('[data-action="install-plugin"]')),
    details: Boolean(card.querySelector('.plugin-details')),
  }));
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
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
      const summary = {maxOverflow: 0, minFontSize: Infinity, overlapCount: 0, auditCount: 0};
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
      const dispatchClick = async point => {
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const click = async selector => {
        const point = await until(() => evaluate(`(${stableClickPoint})(${JSON.stringify(selector)})`), '可点击 ' + selector, 6000);
        await dispatchClick(point);
      };
      const typeText = async (selector, text) => {
        await click(selector);
        for (const type of ['keyDown', 'keyUp']) {
          await dev('Input.dispatchKeyEvent', {type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2});
        }
        await dev('Input.insertText', {text});
      };
      const visible = selector => evaluate(`(() => {
        const node=document.querySelector(${JSON.stringify(selector)});
        return Boolean(node?.getClientRects().length && node.getBoundingClientRect().width && node.getBoundingClientRect().height
          && getComputedStyle(node).visibility!=='hidden' && getComputedStyle(node).display!=='none');
      })()`);
      const attr = (selector, name) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute(${JSON.stringify(name)}) ?? null`);
      const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent?.replace(/\\s+/g,' ').trim() || ''`);
      const audit = async (phase, selectors) => {
        const result = await evaluate(`(() => ({
          width: innerWidth, height: innerHeight,
          overflow: (${readOverflow})(${JSON.stringify(selectors)}),
          overlap: (${readButtonOverlap})(['.plugin-card-actions','.plugin-tabs']),
          fonts: (${readFontSizes})(),
        }))()`);
        assert.equal(result.width, width, label + '：视口宽度漂移');
        assert.equal(result.height, height, label + '：视口高度漂移');
        for (const row of result.overflow) {
          summary.maxOverflow = Math.max(summary.maxOverflow, row.overflow);
          assert.ok(row.overflow <= 1,
            `${label} / ${phase}：${row.selector} 横向溢出 scrollWidth=${row.scrollWidth}, clientWidth=${row.clientWidth}`);
        }
        summary.overlapCount += result.overlap.length;
        summary.auditCount += 1;
        for (const row of result.fonts) {
          if (row.fontSize > 0) summary.minFontSize = Math.min(summary.minFontSize, row.fontSize);
        }
        assert.deepEqual(result.overlap, [], label + ' / ' + phase + '：可见按钮矩形重叠');
        return result;
      };
      const ensureSidebar = async () => {
        if (await evaluate("document.querySelector('#sidebar').getBoundingClientRect().right > 0")) return;
        await click('#toggleSidebarBtn');
        await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"), '侧栏抽屉打开');
      };
      const waitBoot = () => until(() => evaluate("document.readyState==='complete' && document.querySelector('[data-tid=\"t_demo\"]')!==null"), '首屏与演示会话渲染');
      const closeSheet = async () => {
        if (!(await visible('#sheetOverlay'))) return;
        await click('#sheetCloseBtn');
        await until(() => visible('#sheetOverlay').then(value => !value), '设置弹窗关闭');
      };

      try {
        fixture.resetHits();
        await dev('Page.enable'); await dev('Runtime.enable'); await dev('Log.enable'); await dev('Network.enable');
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
            localStorage.setItem(${JSON.stringify(PREFS_KEY)}, JSON.stringify({thinking_display:'auto',auto_translate_thinking:false}));
          } catch (_) {}
        })();`});
        await dev('Page.navigate', {url: `${origin}/?viewport=${width}x${height}-${theme}`});
        await waitBoot();
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');
        await ensureSidebar();
        await click('[data-tid="t_demo"]');
        await until(() => visible('[data-msg-id="2"] .codex-worklog'), '完成消息渲染');
        await until(() => visible('[data-msg-id="3"] .codex-worklog'), '流式工具消息渲染');
        if (width <= 860) {
          await until(() => evaluate("document.querySelector('#sidebar').getBoundingClientRect().right <= 0.5"), '选择会话后侧栏收起');
        }
        await audit('会话首屏', ['#sheetBody']);

        // 1. 流式工具摘要、真实展开、轨迹顺序与中文对照译文。
        const liveSummary = await text('[data-msg-id="3"] .codex-worklog > summary');
        assert.match(liveSummary, /正在执行工具/, label + '：流式工具摘要应显示正在执行工具');
        assert.doesNotMatch(liveSummary, /正在思考/, label + '：流式工具摘要不得误报正在思考');
        const doneDetails = '[data-msg-id="2"] .codex-worklog';
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(doneDetails)}).open`), false, label + '：auto 模式完成消息应默认收起');
        await click(doneDetails + ' > summary');
        await until(() => evaluate(`document.querySelector(${JSON.stringify(doneDetails)}).open`), '完成消息思考块展开');
        const worklog = await evaluate(`(() => {
          const root=document.querySelector(${JSON.stringify(doneDetails)});
          const steps=[...root.querySelectorAll('.worklog-step')];
          return {
            thinking:root.querySelectorAll('.worklog-step.is-thinking-seg').length,
            commentary:root.querySelectorAll('.worklog-step.is-commentary').length,
            tool:root.querySelectorAll('.worklog-step.is-tool-seg').length,
            order:steps.map(node=>node.dataset.worklogKind),
          };
        })()`);
        assert.ok(worklog.thinking >= 2 && worklog.commentary >= 1 && worklog.tool >= 1, label + '：工作流三类节点缺失');
        assert.deepEqual(worklog.order.slice(0, 4), ['thinking', 'commentary', 'tool', 'thinking'], label + '：工作流 DOM 顺序错误');
        await click(doneDetails + ' [data-translate-think]');
        await until(() => visible(doneDetails + ' .think-translation-box'), '中文对照译文渲染');
        assert.match(await text(doneDetails + ' .think-translation-box'), /这是中文对照译文/, label + '：译文内容不正确');
        await audit('思考工作流', ['#sheetBody', doneDetails]);

        // 2. 设置 → 通用与外观：真实点选四档并检查消息 DOM。
        await ensureSidebar();
        await click('#sideSettingsBtn');
        await until(() => visible('#settingsPane'), '设置页打开');
        await click('[data-settings-tab="general"]');
        await until(() => attr('#settingsPane', 'data-tab').then(value => value === 'general'), '通用与外观页签');
        for (const mode of ['expanded', 'compact', 'hidden', 'auto']) {
          await click(`[data-setting="thinking_display"][data-value="${mode}"]`);
          await until(() => attr(`[data-setting="thinking_display"][data-value="${mode}"]`, 'aria-pressed').then(value => value === 'true'), mode + ' 档位选中');
          await until(() => fixture.prefWrites.some(body => body?.thinking_display === mode), mode + ' 档位远端持久化');
          assert.equal(await evaluate('document.querySelector("#chatStream").dataset.thinkingDisplay'), mode, label + '：消息流显示模式未切换');
          if (mode === 'expanded') {
            await until(() => evaluate(`document.querySelector(${JSON.stringify(doneDetails)}).open`), 'expanded 默认展开');
          }
          if (mode === 'compact' || mode === 'hidden') {
            await until(() => visible('[data-msg-id="2"] .worklog-compact-feed'), mode + ' 紧凑阶段汇报');
          }
          if (mode === 'hidden') {
            const hidden = await evaluate(`(() => {
              const nodes=[...document.querySelectorAll('.trace-item.is-thinking')];
              return nodes.length>0 && nodes.every(node=>getComputedStyle(node).display==='none');
            })()`);
            assert.equal(hidden, true, label + '：hidden 必须隐藏全部思考 trace-item');
            assert.equal(await visible('[data-msg-id="2"] .worklog-compact-feed'), true, label + '：hidden 必须保留紧凑阶段汇报');
          }
          await audit('设置四档 ' + mode, ['#sheetBody']);
        }

        // 3. 设置 → 扩展与自动化 → 原生插件中心。
        await click('[data-settings-tab="cowork"]');
        await until(() => attr('#settingsPane', 'data-tab').then(value => value === 'cowork'), '扩展与自动化页签');
        await click('[data-open-ext-hub="skills"]');
        await until(() => visible('[data-ext-tab="plugins"]'), '扩展中心页签渲染');
        await click('[data-ext-tab="plugins"]');
        await until(() => visible('.plugins-center'), '原生插件中心加载');
        let cards = await evaluate(`(${readPluginCards})()`);
        assert.equal(cards.length, 4, label + '：插件列表数量不正确');
        assert.ok(cards.some(card => card.key === 'agy:swarm'), label + '：缺少 AGY 内置 swarm');
        const codexMarket = cards.find(card => card.key === 'codex:superpowers');
        assert.ok(codexMarket, label + '：缺少 Codex superpowers 市场插件');
        assert.match(codexMarket.text, /Superpowers/, label + '：Codex 市场插件显示名称不正确');
        assert.match(codexMarket.text, /未安装/, label + '：Codex 市场插件缺少未安装状态徽标');
        assert.equal(codexMarket.install, true, label + '：Codex 未安装市场插件缺少安装按钮');
        assert.ok(cards.some(card => card.key === 'pi:pi-extension'), label + '：缺少 Pi 扩展');
        assert.match(await text('.plugin-curated'), /精选推荐插件/, label + '：缺少 curated 推荐');
        assert.match(await text('.plugin-sync-bar'), /3 个账号.*待同步|缺少映射 1 项/, label + '：sync_status 未渲染');
        await audit('插件中心全部页签', ['#sheetBody', '.plugins-center']);

        for (const engine of ['all', 'agy', 'codex', 'pi']) {
          await click(`.plugin-tab[data-engine="${engine}"]`);
          await until(() => attr(`.plugin-tab[data-engine="${engine}"]`, 'aria-selected').then(value => value === 'true'), engine + ' 页签选中');
          cards = await evaluate(`(${readPluginCards})()`);
          assert.ok(cards.every(card => engine === 'all' || card.engine === engine), label + '：' + engine + ' 页签过滤不正确');
          if (engine === 'all') assert.equal(cards.length, 4, label + '：全部页签应显示 4 个插件');
          if (engine === 'agy') assert.equal(cards.length, 2, label + '：AGY 页签应显示 2 个插件');
          if (engine === 'codex') assert.equal(cards.length, 1, label + '：Codex 页签应显示 1 个插件');
          if (engine === 'pi') assert.equal(cards.length, 1, label + '：Pi 页签应显示 1 个插件');
          await audit('插件页签 ' + engine, ['#sheetBody', '.plugins-center']);
        }

        // 展开安装面板，真实输入目标并请求校验。
        await click('[data-action="toggle-install"]');
        await until(() => visible('.plugin-install-panel'), '安装 / 导入面板展开');
        await typeText('.plugin-target-input', '/tmp/swarm-plugin.zip');
        assert.equal(await evaluate("document.querySelector('.plugin-target-input').value"), '/tmp/swarm-plugin.zip', label + '：安装目标未输入');
        await click('[data-action="validate"]');
        await until(() => visible('.plugin-validate-box'), '插件校验结果渲染');
        const validationText = await text('.plugin-validate-box');
        assert.match(validationText, /校验通过/, label + '：校验通过状态缺失');
        assert.match(validationText, /示例警告/, label + '：校验警告缺失');
        assert.match(validationText, /校验通过/, label + '：校验说明缺失');
        const fonts = await evaluate(`(${readFontSizes})()`);
        for (const row of fonts) assert.ok(row.fontSize >= 16, `${label}：${row.selector} 字号 ${row.fontSize}px < 16px`);
        await audit('安装校验', ['#sheetBody', '.plugins-center']);

        // 内置 swarm 详情保护与 AGY 启停、多账号同步真实请求。
        await click('.plugin-tab[data-engine="agy"]');
        await click('[data-plugin-key="agy:swarm"] [data-action="details"]');
        await until(() => visible('[data-plugin-key="agy:swarm"] .plugin-details'), 'swarm 详情展开');
        cards = await evaluate(`(${readPluginCards})()`);
        const swarm = cards.find(card => card.key === 'agy:swarm');
        assert.equal(swarm.details, true, label + '：swarm 详情未展开');
        assert.equal(swarm.uninstall, false, label + '：内置 swarm 不得出现卸载按钮');
        await audit('内置插件详情', ['#sheetBody', '.plugins-center']);
        await click('[data-plugin-key="agy:agy-global"] [data-action="toggle"]');
        await until(() => (fixture.hits.pluginsToggle || 0) >= 1, 'AGY 插件启停请求');
        await until(() => evaluate(`document.querySelector('[data-plugin-key="agy:agy-global"] [data-action="toggle"]')?.textContent.trim()==='启用'`), '插件启停后刷新');
        await click('[data-action="sync-accounts"]');
        await until(() => (fixture.hits.pluginsSync || 0) >= 1, 'AGY 多账号同步请求');
        await until(() => text('.plugin-sync-bar').then(value => value.includes('已同步 3 个账号')), '多账号同步结果');
        await audit('插件启停与同步', ['#sheetBody', '.plugins-center']);

        // 4. 最终红线与接口命中收尾。
        await closeSheet();
        await audit('最终版面', ['#sheetBody', doneDetails]);
        assert.ok((fixture.hits.translate || 0) >= 1, label + '：未调用翻译接口');
        const savedModes = new Set(fixture.prefWrites.map(body => body?.thinking_display).filter(Boolean));
        for (const mode of ['auto', 'expanded', 'compact', 'hidden']) {
          assert.ok(savedModes.has(mode), label + '：四档偏好未完整持久化，缺少 ' + mode);
        }
        assert.ok((fixture.hits.pluginsGet || 0) >= 1, label + '：未调用插件列表接口');
        assert.ok((fixture.hits.pluginsValidate || 0) >= 1, label + '：未调用插件校验接口');
        await pause(250);
        assert.deepEqual(errors, [], label + '：console.error / pageerror 必须为空');
        console.log(`通过  ${label}｜最大横向溢出 ${summary.maxOverflow}px｜最小输入字号 ${summary.minFontSize}px｜按钮重叠 ${summary.overlapCount} 处｜console/pageerror ${errors.length} 条｜版面审计 ${summary.auditCount} 次`);
      } catch (error) {
        const overflow = await evaluate(`(${readOverflow})(['#sheetBody','.plugins-center','.codex-worklog'])`).catch(() => []);
        const diagnostic = await evaluate(`(() => ({
          href: location.href,
          readyState: document.readyState,
          theme: document.documentElement.dataset.theme,
          selectedRows: [...document.querySelectorAll('[data-tid="t_demo"]')].map(node => ({class: node.className, selected: node.getAttribute('aria-selected')})),
          chatText: (document.querySelector('#chatStream')?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
          chatHtml: (document.querySelector('#chatStream')?.innerHTML || '').slice(0, 1200),
          overlayHidden: document.querySelector('#sheetOverlay')?.hidden,
          sidebarClass: document.querySelector('#sidebar')?.className,
        }))()`).catch(() => ({}));
        throw new Error(`${label}：${error.message}\n请求命中：${JSON.stringify(fixture.hits)}\n页面诊断：${JSON.stringify(diagnostic)}\n控制台错误：${JSON.stringify(errors)}${overflow.length ? '\n当前溢出测量：' + JSON.stringify(overflow) : ''}`, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  console.log('思考时序、四档显示与原生插件中心 5/5 组视口全部通过');
}

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少最终构建产物 static/' + name);
  }
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'static/app.css 花括号不配对');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'thinking-plugins-browser-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'],
    {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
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

main().catch(error => { console.error(error); process.exitCode = 1; });
