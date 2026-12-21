'use strict';
// 侧栏文件夹「收起其余 N 条」吸底常驻的无头 Chromium 真机验收。
// 本脚本只读磁盘上的 static/index.html、static/app.js、static/app.css，
// 用最小 mock HTTP 服务提供接口，所有交互都通过 CDP 真实点击完成。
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
const DEFAULT_WS = '/data/apps/tail-ai-hub/workspaces/default';
const THESIS_WS = '/data/apps/tail-ai-hub/workspaces/thesis';
const FOLDER_LIMIT = 10;
const TOTAL_ROWS = 40;
const EXPAND_TEXT = `还有 ${TOTAL_ROWS - FOLDER_LIMIT} 条 · 展开`;
const COLLAPSE_TEXT = `收起其余 ${TOTAL_ROWS - FOLDER_LIMIT} 条`;
const contentTypes = {
  '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};
// USE_SRC_BUNDLE=1 时按文件名排序动态拼接 static/src 下全部 .js，便于在 static/app.js
// 尚未重建时提前验证前端改动（也兼容同期新增的 85_*.js 等模块），默认仍读取磁盘产物。
function readAppJs() {
  if (process.env.USE_SRC_BUNDLE !== '1') return fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
  const srcDir = path.join(staticDir, 'src');
  const modules = fs.readdirSync(srcDir).filter(name => name.endsWith('.js')).sort();
  const parts = modules.map(name => fs.readFileSync(path.join(srcDir, name), 'utf8'));
  return "(() => {\n  'use strict';\n" + parts.join('') + '})();\n';
}

// —— 固定夹具：40 条默认工作区会话（第 1 条置顶、第 2 条运行中、其余按 updated_at 倒序）+ thesis 2 条 ——
const BASE_TS = 1796774400; // 固定基准秒级时间戳，避免数据随运行时间漂移
function buildThreads() {
  const rows = [];
  for (let i = 0; i < TOTAL_ROWS; i += 1) {
    const pinned = i === 0, running = i === 1;
    rows.push({
      id: 'cloud' + String(i).padStart(7, '0'),
      title: '默认工作区会话 ' + String(i + 1).padStart(2, '0'),
      workspace_dir: DEFAULT_WS,
      pinned: pinned ? 1 : 0,
      running,
      compacting: false,
      queued_count: 0,
      unread_done: 0,
      last_status: running ? 'running' : pinned ? 'done' : 'idle',
      last_started_at: running ? BASE_TS - 50 : null,
      last_done_at: pinned ? BASE_TS - 5 : null,
      created_at: BASE_TS - i * 60 - 300,
      updated_at: BASE_TS - i * 60,
      preferred_engine: 'codex',
      preferred_model: 'gpt-5-codex',
    });
  }
  rows.push({
    id: 'thesis0000001', title: '论文工作区会话 01', workspace_dir: THESIS_WS,
    pinned: 0, running: false, queued_count: 0, unread_done: 0, last_status: 'idle',
    created_at: BASE_TS - 7200, updated_at: BASE_TS - 3600, preferred_engine: 'codex', preferred_model: 'gpt-5-codex',
  });
  rows.push({
    id: 'thesis0000002', title: '论文工作区会话 02', workspace_dir: THESIS_WS,
    pinned: 0, running: false, queued_count: 0, unread_done: 0, last_status: 'idle',
    created_at: BASE_TS - 7260, updated_at: BASE_TS - 3660, preferred_engine: 'codex', preferred_model: 'gpt-5-codex',
  });
  return rows;
}
const threads = buildThreads();
const workspaces = [{path: DEFAULT_WS, name: 'default'}, {path: THESIS_WS, name: 'thesis'}];
const engines = [{id: 'codex', name: 'Codex', models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}];
const bootstrap = {
  threads, workspaces, engines, exits: [], context_windows: {}, engine_accounts: {},
  gateway_bindings: {}, thread_history_enabled: false, slash_capabilities: {},
  pc_status: {hosts: [], sessions: [], session_count: 0},
  ui_prefs: {},
};

// —— 最小只读 mock 服务：静态文件直接取磁盘，接口只回夹具数据 ——
function fixtureServer(appSource) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    const json = data => res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/threads') return json({threads});
    if (pathname === '/api/workspaces') return json({workspaces});
    if (pathname === '/api/engines') return json({engines});
    if (pathname === '/api/ui-prefs') return json({ui_prefs: {}});
    if (pathname === '/api/inbox') return json({counts: {all: 0}, items: []});
    if (pathname === '/api/pc/sessions') return json({hosts: [], sessions: [], session_count: 0});
    if (/^\/api\/threads\/[^/]+$/.test(pathname)) {
      const id = decodeURIComponent(pathname.split('/').pop());
      return json({thread: threads.find(row => row.id === id) || null, messages: []});
    }
    if (pathname.startsWith('/api/')) return json({});
    // app.js 可能是磁盘产物，也可能是 USE_SRC_BUNDLE=1 拼接的源码。
    if (pathname === '/static/app.js') {
      return res.writeHead(200, {
        'Content-Type': contentTypes['.js'], 'Cache-Control': 'no-store',
      }).end(appSource);
    }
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
  // 事件通道只需完成握手，避免 WebSocket 连接失败污染 console error 断言。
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
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
}

// —— CDP over pipe：复用本机 /tmp/chromium，不引入任何新依赖 ——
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

// —— 页面内取值：默认分组行数、按钮文案/类名/几何位置、localStorage 残留 ——
function readSidebar(arg) {
  const list = document.querySelector('#threadList');
  const groups = [...list.querySelectorAll(':scope > .folder-group')];
  const find = key => groups.find(group => group.querySelector(':scope > .folder-head')?.dataset.toggleFolder === key);
  const def = find(arg.defaultWs);
  const thesis = find(arg.thesisWs);
  const button = def?.querySelector('.folder-more-row') || null;
  const head = def?.querySelector(':scope > .folder-head') || null;
  const listBox = list.getBoundingClientRect();
  const buttonBox = button ? button.getBoundingClientRect() : null;
  const headBox = head ? head.getBoundingClientRect() : null;
  const style = button ? getComputedStyle(button) : null;
  let prefs = {};
  try { prefs = JSON.parse(localStorage.getItem('tailai_ui_prefs_v1') || '{}'); } catch (_) {}
  const expanded = Array.isArray(prefs.sidebar_expanded_folders) ? prefs.sidebar_expanded_folders : [];
  return {
    groups: groups.length,
    rows: def ? def.querySelectorAll('.thread-row').length : -1,
    thesisRows: thesis ? thesis.querySelectorAll('.thread-row').length : -1,
    buttonText: button ? button.textContent.replace(/\s+/g, ' ').trim() : '',
    buttonClass: button ? button.className : '',
    ariaExpanded: button ? button.getAttribute('aria-expanded') : null,
    position: style ? style.position : '',
    background: style ? style.backgroundColor : '',
    sidebarBackground: getComputedStyle(document.querySelector('#sidebar')).backgroundColor,
    buttonTop: buttonBox ? buttonBox.top : null,
    buttonBottom: buttonBox ? buttonBox.bottom : null,
    headTop: headBox ? headBox.top : null,
    listTop: listBox.top,
    listBottom: listBox.bottom,
    scrollTop: list.scrollTop,
    expandedFolders: expanded,
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    listScrollWidth: list.scrollWidth,
    listClientWidth: list.clientWidth,
    promptFontSize: Number.parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize),
  };
}

// —— 页面内取点：返回按钮中心坐标；被遮挡或不可见时返回 null ——
function buttonPoint(arg) {
  const groups = [...document.querySelectorAll('#threadList .folder-group')];
  const group = groups.find(node => node.querySelector(':scope > .folder-head')?.dataset.toggleFolder === arg.key);
  const node = group?.querySelector('.folder-more-row');
  if (!node) return null;
  if (arg.scroll) node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

// —— 页面内取点：60ms 两次采样坐标稳定（|dx|<1 && |dy|<1）且命中按钮本身才返回坐标 ——
// 收起瞬间 84_ux_palette_undo.js 的 220ms FLIP 位移动画可能让按钮在取点后被遮挡或移位，
// 稳定性与命中双重校验可避免动画未落定时发出触控事件导致偶发漏击。
async function stableButtonPoint(arg) {
  // FLIP 动画（220ms）期间 .thread-row 仍带行内 transform/transition，行动画可能滑过按钮
  // 截走 click；此时直接返回 null，由外层 until 等待动画结束后再取点点击。
  const flipBusy = [...document.querySelectorAll('#threadList .thread-row')]
    .some(row => row.style.transform || row.style.transition);
  if (flipBusy) return null;
  const findButton = () => {
    const groups = [...document.querySelectorAll('#threadList .folder-group')];
    const group = groups.find(node => node.querySelector(':scope > .folder-head')?.dataset.toggleFolder === arg.key);
    return group?.querySelector('.folder-more-row') || null;
  };
  const sample = () => {
    const node = findButton();
    if (!node) return null;
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && node.contains(hit) ? {x, y} : null;
  };
  const target = findButton();
  if (!target) return null;
  if (arg.scroll) target.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const first = sample();
  if (!first) return null;
  await new Promise(resolve => setTimeout(resolve, 60));
  const second = sample();
  if (!second) return null;
  return Math.abs(second.x - first.x) < 1 && Math.abs(second.y - first.y) < 1 ? second : null;
}

function pointOf(selector) {
  const node = document.querySelector(selector);
  if (!node) return null;
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function backdropPoint() {
  const node = document.querySelector('#sidebarBackdrop');
  if (!node || node.hidden) return null;
  const box = node.getBoundingClientRect();
  const x = box.right - 24, y = box.top + box.height / 2;
  const hit = document.elementFromPoint(x, y);
  return hit === node ? {x, y} : null;
}

async function verify(browser, origin) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
  const viewports = [
    {label: '桌面宽屏 1440×900 浅色', width: 1440, height: 900, theme: 'light', touch: false, drawer: false},
    {label: '桌面宽屏 1440×900 深色', width: 1440, height: 900, theme: 'dark', touch: false, drawer: false},
    {label: 'iPad 横屏 1024×768 浅色', width: 1024, height: 768, theme: 'light', touch: true, drawer: false},
    {label: 'iPad 竖屏 820×1180 浅色', width: 820, height: 1180, theme: 'light', touch: true, drawer: true},
    {label: '手机窄屏 390×844 浅色', width: 390, height: 844, theme: 'light', touch: true, drawer: true},
  ];
  try {
    for (const viewport of viewports) {
      const {label, width, height, theme, touch, drawer} = viewport;
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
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
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: true,
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      };
      const dispatchClick = async point => {
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          for (const type of ['mousePressed', 'mouseReleased']) {
            await dev('Input.dispatchMouseEvent', {type, ...point, button: 'left', clickCount: 1});
          }
        }
      };
      const clickFolderButton = async ({scroll = true} = {}) => {
        const point = await until(() => evaluate(`(${stableButtonPoint})(${JSON.stringify({key: DEFAULT_WS, scroll})})`),
          '文件夹按钮坐标稳定且可点击' + (scroll ? '' : '（不滚动）'), 5000);
        await dispatchClick(point);
      };
      const clickToggleSidebar = async () => {
        const point = await until(() => evaluate(`(${pointOf})(${JSON.stringify('#toggleSidebarBtn')})`),
          '侧栏开关可点击', 5000);
        await dispatchClick(point);
      };
      const clickBackdrop = async () => {
        const point = await until(() => evaluate(`(${backdropPoint})()`), '侧栏遮罩可点击', 5000);
        await dispatchClick(point);
      };
      const read = () => evaluate(`(${readSidebar})(${JSON.stringify({defaultWs: DEFAULT_WS, thesisWs: THESIS_WS})})`);
      // 窄屏侧栏是抽屉，需要先点按钮打开；刷新后抽屉会关闭，需要重新拉起。
      const ensureSidebar = async () => {
        if (await evaluate("document.querySelector('#sidebar').getBoundingClientRect().right > 0")) return;
        await clickToggleSidebar();
        await until(() => evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')"), '侧栏抽屉打开');
      };
      const waitBoot = () => until(async () => {
        try {
          return await evaluate("document.readyState==='complete'"
            + " && document.querySelectorAll('#threadList .folder-group').length===2"
            + " && document.querySelector('#threadList .folder-more-row')!==null");
        } catch { return false; }
      }, '侧栏首屏渲染');

      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Log.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', touch
          ? {enabled: true, maxTouchPoints: 5}
          : {enabled: false});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'no-preference'},
        ]});
        // 首次导航前预置旧脏数据：历史展开残留 + 项目分组 + 指定主题。
        // 用 sessionStorage 标记，reload 时不再重复注入，才能真实检验刷新后恢复默认 10 条。
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          source: `(() => {
            try {
              localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
              if (!sessionStorage.getItem('__tailai_dirty_seeded')) {
                sessionStorage.setItem('__tailai_dirty_seeded', '1');
                localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify({
                  sidebar_expanded_folders: [${JSON.stringify(DEFAULT_WS)}],
                  sidebar_group_by: 'project'
                }));
              }
            } catch (_) {}
          })();`,
        });
        await dev('Page.navigate', {url: `${origin}/?vw=${width}x${height}-${theme}`});
        await waitBoot();
        await ensureSidebar();

        // a) 首屏忽略旧展开残留：10 条 + 「还有 30 条 · 展开」，残留字段被清空。
        let state = await read();
        assert.equal(state.groups, 2, label + '：应渲染 default 与 thesis 两个分组');
        assert.equal(state.rows, FOLDER_LIMIT, label + '：首屏 default 分组应只渲染 10 条');
        assert.equal(state.buttonText, EXPAND_TEXT, label + '：首屏展开按钮文案不正确');
        assert.equal(state.ariaExpanded, 'false', label + '：展开按钮 aria-expanded 应为 false');
        assert.ok(!state.buttonClass.includes('is-collapse'), label + '：首屏展开按钮不应带 is-collapse');
        assert.equal(state.thesisRows, 2, label + '：thesis 分组应渲染 2 条');
        assert.deepEqual(state.expandedFolders, [], label + '：旧 sidebar_expanded_folders 应被清空');

        // b) 点击展开：40 条 + 「收起其余 30 条」+ is-collapse + aria-expanded=true。
        await clickFolderButton();
        await until(async () => (await read()).rows === TOTAL_ROWS, '展开后渲染 40 条');
        state = await read();
        assert.equal(state.buttonText, COLLAPSE_TEXT, label + '：展开后按钮文案不正确');
        assert.ok(state.buttonClass.includes('is-collapse'), label + '：展开后按钮应带 is-collapse');
        assert.equal(state.ariaExpanded, 'true', label + '：展开后 aria-expanded 应为 true');
        assert.equal(state.position, 'sticky', label + '：收起按钮应为 sticky 吸底');
        assert.notEqual(state.background, 'rgba(0, 0, 0, 0)', label + '：收起按钮应有实底背景');
        assert.equal(state.background, state.sidebarBackground, label + '：收起按钮底色应与侧栏一致（适配深浅主题）');

        // c) 滚到列表中部：吸底按钮仍在 #threadList 可视底部，无需拉到底即可点击。
        await evaluate("document.querySelector('#threadList').scrollTop=320");
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        state = await read();
        assert.ok(state.scrollTop >= 300 && state.scrollTop <= 340, label + '：列表应停在中部滚动位置，实际 ' + state.scrollTop);
        assert.ok(state.buttonBottom !== null, label + '：中部滚动时收起按钮应仍可见');
        assert.ok(state.buttonBottom <= state.listBottom + 2,
          label + `：吸底按钮下沿越界 ${state.buttonBottom} > ${state.listBottom}`);
        assert.ok(state.buttonTop >= state.listTop,
          label + `：吸底按钮上沿越界 ${state.buttonTop} < ${state.listTop}`);
        await until(() => evaluate(`(${buttonPoint})(${JSON.stringify({key: DEFAULT_WS, scroll: false})})`),
          '中部滚动时收起按钮无遮挡可点击', 4000);

        // d) 中部位置直接点击收起：回到 10 条，分组头回到可视区。
        await clickFolderButton({scroll: false});
        await until(async () => (await read()).rows === FOLDER_LIMIT, '收起后回到 10 条');
        state = await read();
        assert.equal(state.buttonText, EXPAND_TEXT, label + '：收起后按钮文案应恢复');
        assert.equal(state.ariaExpanded, 'false', label + '：收起后 aria-expanded 应为 false');
        assert.ok(!state.buttonClass.includes('is-collapse'), label + '：收起后不应再带 is-collapse');
        assert.ok(state.headTop >= state.listTop - 2,
          label + `：收起后分组头应回到可视区 ${state.headTop} < ${state.listTop - 2}`);
        assert.ok(state.headTop < state.listBottom, label + '：收起后分组头不应落在可视区下方');

        // e) 再次展开后刷新：旧残留不会生效，仍自动恢复默认 10 条。
        await clickFolderButton();
        await until(async () => (await read()).rows === TOTAL_ROWS, '刷新前再次展开到 40 条');
        await dev('Page.reload', {ignoreCache: true});
        await waitBoot();
        await ensureSidebar();
        await until(async () => {
          try {
            const current = await read();
            return current.rows === FOLDER_LIMIT && current.buttonText === EXPAND_TEXT;
          } catch { return false; }
        }, '刷新后恢复默认 10 条');
        state = await read();
        assert.deepEqual(state.expandedFolders, [], label + '：刷新后 sidebar_expanded_folders 仍应为空');

        // f) 横向溢出、手机输入框字号与 console/pageerror 收尾检查。
        if (drawer) {
          if (await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")) {
            await clickBackdrop();
            await until(() => evaluate("!document.querySelector('#sidebar').classList.contains('is-mobile-open')"), '侧栏抽屉关闭');
          }
        }
        state = await read();
        assert.ok(state.docScrollWidth <= state.docClientWidth + 1,
          label + `：页面横向溢出 ${state.docScrollWidth}/${state.docClientWidth}`);
        assert.ok(state.listScrollWidth <= state.listClientWidth + 1,
          label + `：#threadList 横向溢出 ${state.listScrollWidth}/${state.listClientWidth}`);
        if (width <= 860) {
          assert.ok(state.promptFontSize >= 16, label + `：#promptInput 字号不足 ${state.promptFontSize}px`);
        }
        assert.deepEqual(errors, [], label + '：console/pageerror 必须为空');
        console.log('通过  ' + label);
      } catch (error) {
        throw new Error(label + '：' + error.message, {cause: error});
      } finally {
        eventHandler = () => {};
        try { await call('Target.disposeBrowserContext', {browserContextId}); } catch (_) {}
      }
    }
  } finally {
    eventHandler = () => {};
  }
  console.log(`Chromium 侧栏文件夹折叠吸底 ${viewports.length}/${viewports.length} 通过`);
}

async function main() {
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'app.css 花括号不配对');
  assert.ok(/\.folder-more-row\.is-collapse\s*\{[^}]*position:\s*sticky/s.test(css), 'app.css 缺少 .folder-more-row.is-collapse 吸底样式');
  const appSource = readAppJs();
  const fixture = fixtureServer(appSource);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-folder-limit-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-pipe',
      '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port);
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
