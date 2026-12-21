'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');

const staticDir = path.resolve(__dirname, '../static');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const threadId = 'a1b2c3d4e5f6';
const messageId = 31;
const deletedAccountId = '0123456789abcdef0123456789abcdef';
const thread = {
  id: threadId, title: '子代理账户胶囊专项', running: true, last_status: 'running',
  preferred_engine: 'codex', preferred_model: 'codex-model', workspace_dir: '/test/work',
  created_at: Date.now() / 1000, updated_at: Date.now() / 1000,
};
// 各场景共用同一批根级子代理，卡片顺序即数组顺序。
const namedRun = {
  id: 'sa_wb_named', depth: 1, status: 'running', harness: 'workbuddy', harness_name: 'WorkBuddy',
  model: 'wb-model', permission_mode: 'auto', task: '核对 WorkBuddy 具名子号账户胶囊',
  account_id: 'wb_xiaohao', account_label: '小号',
  stage_metrics: {account_id: 'wb_xiaohao', account_label: '小号'},
  duration_ms: 2400, tool_count: 3, child_count: 1,
};
const runs = [
  namedRun,
  {
    id: 'sa_wb_default', depth: 1, status: 'done', harness: 'workbuddy', harness_name: 'WorkBuddy',
    model: 'wb-model', permission_mode: 'auto', task: '核对 WorkBuddy 默认槽位反查 htw',
    account_id: 'default', stage_metrics: {account_id: 'default'},
    duration_ms: 3200, tool_count: 2, child_count: 0,
  },
  {
    id: 'sa_agy_5x', depth: 1, status: 'done', harness: 'agy', harness_name: 'AGY',
    model: 'agy-model', permission_mode: 'auto', task: '核对 AGY 具名账号 5x',
    account_id: 'agy_5x', account_label: '5x', stage_metrics: {account_id: 'agy_5x', account_label: '5x'},
    duration_ms: 4100, tool_count: 4, child_count: 0,
  },
  {
    id: 'sa_agy_20x', depth: 1, status: 'done', harness: 'agy', harness_name: 'AGY',
    model: 'agy-model', permission_mode: 'auto', task: '核对 AGY 具名账号 20X',
    account_id: 'agy_20x', account_label: '20X', stage_metrics: {account_id: 'agy_20x', account_label: '20X'},
    duration_ms: 3800, tool_count: 3, child_count: 0,
  },
  {
    id: 'sa_agy_plain', depth: 1, status: 'done', harness: 'agy', harness_name: 'AGY (Gemini)',
    model: 'agy-model', permission_mode: 'auto', task: '核对 AGY 英文括注不被误判为渠道名',
    duration_ms: 2800, tool_count: 2, child_count: 0,
  },
  {
    id: 'sa_codex_default', depth: 1, status: 'done', harness: 'codex', harness_name: 'Codex',
    model: 'codex-model', permission_mode: 'auto', task: '核对 Codex 默认账号',
    account_id: 'default', stage_metrics: {account_id: 'default'},
    duration_ms: 5100, tool_count: 5, child_count: 0,
  },
  {
    // 历史记录仅落库 stage_metrics.account_id，需要实时反查 ghx。
    id: 'sa_wb_hist', depth: 1, status: 'done', harness: 'workbuddy', harness_name: 'WorkBuddy',
    model: 'wb-model', permission_mode: 'auto', task: '核对历史记录仅存账号 ID 的反查展示',
    stage_metrics: {account_id: 'wb_ghx'},
    duration_ms: 2200, tool_count: 1, child_count: 0,
  },
  {
    // 账号已删除且没有历史文案，32 位十六进制 ID 应降级为「已删账号」。
    id: 'sa_wb_deleted', depth: 1, status: 'done', harness: 'workbuddy', harness_name: 'WorkBuddy',
    model: 'wb-model', permission_mode: 'auto', task: '核对已删账号的降级文案',
    stage_metrics: {account_id: deletedAccountId},
    duration_ms: 1900, tool_count: 1, child_count: 0,
  },
  {
    // 网关渠道名由后端以全角括号拼接，卡片不再重复展示账户胶囊。
    id: 'sa_codex_gw', depth: 1, status: 'done', harness: 'codex', harness_name: 'Codex（NPU365）',
    model: 'codex-model', permission_mode: 'auto', task: '核对带网关括号名的 Codex 卡片',
    account_id: 'default', stage_metrics: {account_id: 'default'},
    duration_ms: 4400, tool_count: 3, child_count: 0,
  },
];
const childRun = {
  id: 'sa_wb_child', parent_run_id: 'sa_wb_named', depth: 2, status: 'running',
  harness: 'workbuddy', harness_name: 'WorkBuddy', model: 'wb-model', permission_mode: 'auto',
  task: '补齐账户胶囊回归断言', account_id: 'wb_xiaohao', account_label: '小号',
  stage_metrics: {account_id: 'wb_xiaohao', account_label: '小号'},
  duration_ms: 800, tool_count: 1, child_count: 0,
};
const messages = [{
  id: messageId, role: 'assistant', status: 'streaming', engine: 'codex', model: 'codex-model',
  content: '正在执行子代理账户胶囊专项验证。', subagent_runs: runs, created_at: Date.now() / 1000 - 2,
}];
const engineAccounts = {
  codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]},
  workbuddy: {
    active: 'default',
    items: [
      {id: 'default', name: 'htw'},
      {id: 'wb_xiaohao', name: '小号'},
      {id: 'wb_ghx', name: 'ghx'},
    ],
  },
  agy: {
    active: 'agy_5x',
    items: [{id: 'agy_5x', name: '5x'}, {id: 'agy_20x', name: '20X'}],
  },
};
const bootstrap = {
  threads: [thread], thread_history_enabled: true,
  workspaces: [{path: '/test/work', name: '测试'}],
  engines: [
    {id: 'codex', name: 'Codex', models: ['codex-model'], default_model: 'codex-model'},
    {id: 'workbuddy', name: 'WorkBuddy', models: ['wb-model'], default_model: 'wb-model'},
    {id: 'agy', name: 'AGY', models: ['agy-model'], default_model: 'agy-model'},
  ],
  exits: [], context_windows: {},
  engine_accounts: engineAccounts,
  gateway_bindings: {
    codex: {default: {name: 'NPU365', provider_name: 'NPU365', provider_id: 'provider-npu365'}},  // privacy-audit: ignore
  },
};
const viewports = [
  [1440, 900, false],
  [1024, 768, false],
  [820, 1180, true],
  [390, 844, true],
  [320, 640, true],
];
const badgeExpectations = {
  sa_wb_named: {text: '小号', kind: 'named'},
  sa_wb_default: {text: 'htw', kind: 'named'},
  sa_agy_5x: {text: '5x', kind: 'named'},
  sa_agy_20x: {text: '20X', kind: 'named'},
  sa_agy_plain: {text: '默认', kind: 'default'},
  sa_codex_default: {text: '默认', kind: 'default'},
  sa_wb_hist: {text: 'ghx', kind: 'named'},
  sa_wb_deleted: {text: '已删账号', kind: 'default'},
  sa_codex_gw: null,
};
const contentTypes = {
  '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

async function until(probe, label, timeout = 6000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(40);
  }
  throw new Error('等待超时：' + label);
}

function frame(opcode, payload) {
  const length = payload.length;
  assert.ok(length < 65536, '测试 WebSocket 帧过大');
  const header = length < 126
    ? Buffer.from([128 | opcode, length])
    : Buffer.from([128 | opcode, 126, length >> 8, length & 255]);
  return Buffer.concat([header, payload]);
}
const send = (socket, message) => socket.write(frame(1, Buffer.from(JSON.stringify(message))));
const closeFrame = code => frame(8, Buffer.from([code >> 8, code & 255]));

function resetAccount() {
  // 每个视口重新从「小号」开始，保证自动切号断言可重复。
  Object.assign(namedRun, {
    account_id: 'wb_xiaohao', account_label: '小号',
    stage_metrics: {account_id: 'wb_xiaohao', account_label: '小号'},
  });
}

function fixtureServer() {
  const sockets = new Set();
  const connections = [];
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === `/api/threads/${threadId}`) return json({thread, messages});
    const detail = pathname.match(/^\/api\/subagents\/runs\/([^/]+)$/);
    if (detail) {
      const run = runs.find(row => row.id === decodeURIComponent(detail[1]));
      if (!run) return res.writeHead(404).end();
      return json({run: {...run, ancestors: [run], children: run.id === namedRun.id ? [childRun] : []}});
    }
    if (pathname.startsWith('/api/')) return json({});
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(file);
      return res.writeHead(200, {
        'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      }).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.on('upgrade', (req, socket) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    if (!['/ws/events', `/ws/threads/${threadId}`].includes(pathname)) return socket.destroy();
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    // 测试服务只发文本/关闭帧；客户端关闭时回送关闭帧。
    socket.on('data', bytes => {
      if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000));
    });
    if (pathname === '/ws/events') {
      send(socket, {type: 'events_snapshot', threads: [thread], context_windows: {}});
    } else {
      connections.push({socket, at: performance.now()});
      send(socket, {type: 'snapshot', thread, messages});
    }
  });
  return {
    server, connections,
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
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('调试命令超时：' + method));
    }, 8000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

// 主会话与抽屉中的卡片都按真实 DOM 顺序检查：不横向溢出、不重叠、不越界。
function auditLayout(drawerOpen) {
  const selectors = [
    'html', 'body', '#chatStream', '.subagent-card', '.subagent-card-head', '.subagent-card-title',
    '.subagent-preview', '.subagent-card-foot',
  ];
  if (drawerOpen) {
    selectors.push('#subagentPane', '#subagentBody', '.subagent-meta', '.subagent-meta > div', '.subagent-meta dd');
  }
  for (const selector of selectors) {
    const nodes = document.querySelectorAll(selector);
    if (!nodes.length) throw new Error('缺少布局检查项：' + selector);
    for (const node of nodes) {
      if (!node.clientWidth || node.scrollWidth > node.clientWidth) {
        throw new Error(selector + ' 横向溢出或不可见：' + node.scrollWidth + '/' + node.clientWidth);
      }
    }
  }
  for (const card of document.querySelectorAll('.subagent-card')) {
    const outer = card.getBoundingClientRect();
    if (outer.left < -0.5 || outer.right > innerWidth + 0.5) {
      throw new Error('卡片超出视口：' + card.dataset.subagentId);
    }
    let bottom = outer.top;
    for (const selector of ['.subagent-card-head', '.subagent-preview', '.subagent-activity',
      '.subagent-error-hint', '.subagent-card-foot']) {
      const node = card.querySelector(selector);
      if (!node && selector === '.subagent-error-hint') continue;
      if (!node && selector === '.subagent-activity') continue;
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height || box.top < bottom - 0.5 || box.bottom > outer.bottom + 0.5
          || box.left < outer.left - 0.5 || box.right > outer.right + 0.5) {
        throw new Error(card.dataset.subagentId + ' 区块重叠或越界：' + selector);
      }
      bottom = box.bottom;
    }
    // 头部内的标题、账户胶囊与状态徽标不得互相覆盖。
    const head = card.querySelector('.subagent-card-head');
    const items = [...head.children];
    for (const [index, item] of items.entries()) {
      const box = item.getBoundingClientRect();
      if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5) {
        throw new Error(card.dataset.subagentId + ' 头部元素越界');
      }
      for (const other of items.slice(index + 1)) {
        const next = other.getBoundingClientRect();
        if (Math.min(box.right, next.right) - Math.max(box.left, next.left) > 0.5
            && Math.min(box.bottom, next.bottom) - Math.max(box.top, next.top) > 0.5) {
          throw new Error(card.dataset.subagentId + ' 头部元素重叠');
        }
      }
    }
  }
  if (drawerOpen) {
    for (const meta of document.querySelectorAll('.subagent-meta')) {
      const outer = meta.getBoundingClientRect();
      const items = [...meta.children];
      for (const [index, item] of items.entries()) {
        const box = item.getBoundingClientRect();
        if (box.left < outer.left - 0.5 || box.right > outer.right + 0.5
            || box.top < outer.top - 0.5 || box.bottom > outer.bottom + 0.5) {
          throw new Error('详情元信息越界');
        }
        for (const other of items.slice(index + 1)) {
          const next = other.getBoundingClientRect();
          if (Math.min(box.right, next.right) - Math.max(box.left, next.left) > 0.5
              && Math.min(box.bottom, next.bottom) - Math.max(box.top, next.top) > 0.5) {
            throw new Error('详情元信息区块重叠');
          }
        }
      }
    }
    const pane = document.querySelector('#subagentPane');
    const header = pane.querySelector('header').getBoundingClientRect();
    const body = document.querySelector('#subagentBody').getBoundingClientRect();
    const outer = pane.getBoundingClientRect();
    if (header.bottom > body.top + 0.5 || body.bottom > outer.bottom + 0.5) {
      throw new Error('详情抽屉头部与内容区重叠或越界');
    }
  }
}

// 读取卡片标题旁账户胶囊的文案、类型与几何位置，用于判定是否紧跟标题。
function inspectBadges(selector) {
  return [...document.querySelectorAll(selector)].map(card => {
    const title = card.querySelector('.subagent-card-title');
    const b = title?.querySelector('b');
    const badge = title?.querySelector('.subagent-account-tag');
    const titleBox = title?.getBoundingClientRect();
    const bBox = b?.getBoundingClientRect();
    const badgeBox = badge?.getBoundingClientRect();
    const style = title ? getComputedStyle(title) : null;
    return {
      id: card.dataset.subagentId,
      text: badge?.textContent || '',
      kind: badge?.dataset.accountKind || '',
      inTitle: Boolean(badge && badge.closest('.subagent-card-title')),
      afterTitle: Boolean(badge && badge.previousElementSibling === b),
      sameLine: Boolean(badgeBox && bBox && badgeBox.top < bBox.bottom - 0.5),
      gap: badgeBox && bBox ? Math.round((badgeBox.left - bBox.right) * 10) / 10 : null,
      rightSpace: badgeBox && titleBox ? Math.round((titleBox.right - badgeBox.right) * 10) / 10 : null,
      titleDisplay: style?.display || '',
      titleGrow: style?.flexGrow || '',
    };
  });
}

// 抽屉快照：元信息行顺序、引擎/账户文案与下属子代理卡片胶囊。
function inspectDrawer() {
  const pane = document.querySelector('#subagentPane');
  const rows = [...pane.querySelectorAll('.subagent-meta > div')].map(node => ({
    label: node.querySelector('dt')?.textContent.trim() || '',
    value: node.querySelector('dd')?.textContent.trim() || '',
  }));
  const children = [...document.querySelectorAll('#subagentBody .subagent-card')].map(card => {
    const badge = card.querySelector('.subagent-card-title .subagent-account-tag');
    const b = card.querySelector('.subagent-card-title > b');
    return {
      id: card.dataset.subagentId,
      text: badge?.textContent || '',
      kind: badge?.dataset.accountKind || '',
      inTitle: Boolean(badge && badge.closest('.subagent-card-title')),
      afterTitle: Boolean(badge && badge.previousElementSibling === b),
    };
  });
  return {
    labels: rows.map(row => row.label),
    engine: rows.find(row => row.label === '引擎')?.value || '',
    account: rows.find(row => row.label === '账户')?.value || '',
    children,
  };
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
  for (const [width, height, touch] of viewports) {
    for (const theme of ['light', 'dark']) {
      const label = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'}`;
      fixture.connections.length = 0;
      resetAccount();
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      const record = message => {
        if (message.method === 'Runtime.exceptionThrown') {
          const detail = message.params.exceptionDetails;
          errors.push(detail.exception?.description || detail.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
          errors.push(message.params.entry.text);
        }
      };
      eventHandler = record;
      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Log.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch,
        });
        await dev('Emulation.setTouchEmulationEnabled', {enabled: touch, maxTouchPoints: 5});
        await dev('Emulation.setEmulatedMedia', {features: [
          {name: 'prefers-color-scheme', value: theme},
          {name: 'prefers-reduced-motion', value: 'no-preference'},
        ]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {
          source: `const theme=new URLSearchParams(location.search).get('theme');if(theme)localStorage.setItem('tailai_theme',theme);`,
        });
        const evaluate = async expression => {
          const {result, exceptionDetails} = await dev('Runtime.evaluate', {
            expression, returnByValue: true, awaitPromise: true,
          });
          if (exceptionDetails) {
            throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
          }
          return result.value;
        };
        const search = `?view=${width}&theme=${theme}`;
        await dev('Page.navigate', {url: `${origin}/${search}#thread=${threadId}`});
        await until(() => evaluate(`location.search===${JSON.stringify(search)}`
          + ` && document.querySelectorAll('#chatStream .subagent-card').length===${runs.length}`), '全部子代理卡片');
        // 账号分组随 bootstrap 异步写入，等默认槽位反查出 htw 后再断言，避免读到首屏缓存。
        await until(() => evaluate('document.querySelector(\'#chatStream [data-subagent-id="sa_wb_default"] '
          + '.subagent-account-tag\')?.textContent===\'htw\''), '账号分组加载');
        await evaluate('document.fonts.ready.then(()=>true)');
        await until(() => fixture.connections.length === 1, '会话 WebSocket');
        assert.deepEqual(await evaluate('[innerWidth,innerHeight,document.documentElement.dataset.theme,navigator.maxTouchPoints>0]'),
          [width, height, theme, touch]);

        // 基础文案与容器归属：具名账户、默认账户、已删账号与网关去重场景逐一核对。
        const badges = await evaluate(`(${inspectBadges})('#chatStream .subagent-card')`);
        assert.equal(badges.length, runs.length, '根级卡片数量与夹具不一致');
        for (const badge of badges) {
          const expected = badgeExpectations[badge.id];
          if (expected === null) {
            assert.equal(badge.text, '', badge.id + ' 不应重复展示账户胶囊');
            assert.equal(badge.inTitle, false, badge.id + ' 不应存在标题内胶囊');
            continue;
          }
          assert.equal(badge.text, expected.text, badge.id + ' 账户文案不正确');
          assert.equal(badge.kind, expected.kind, badge.id + ' 账户类型不正确');
          assert.equal(badge.inTitle, true, badge.id + ' 账户胶囊必须位于标题容器内');
          assert.equal(badge.afterTitle, true, badge.id + ' 账户胶囊必须紧跟引擎/模型标题');
          if (width >= 1024) {
            // 桌面端不得换行，也不得被 flex:1 推到标题容器最右端。
            assert.equal(badge.sameLine, true, badge.id + ' 桌面端账户胶囊不应换行');
            assert.ok(badge.gap >= 0 && badge.gap <= 12, badge.id + ' 标题与胶囊间距异常：' + badge.gap);
            assert.ok(badge.rightSpace >= 20, badge.id + ' 账户胶囊被推至右端：' + badge.rightSpace);
            assert.match(badge.titleDisplay, /flex/, badge.id + ' 标题容器未使用弹性布局');
            assert.equal(badge.titleGrow, '1', badge.id + ' 标题容器应占据剩余宽度');
          }
        }
        await evaluate(`(${auditLayout})(false)`);
        const fontSize = await evaluate("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize)");
        assert.ok(fontSize >= 16, `输入框字号不足：${fontSize}px`);

        async function click(selector) {
          const point = await until(() => evaluate(`(() => {
            const node=document.querySelector(${JSON.stringify(selector)});
            if(!node)return null;
            node.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
            const box=node.getBoundingClientRect(),x=box.x+box.width/2,y=box.y+box.height/2;
            return box.width && box.height && node.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
          })()`), '点击区无遮挡：' + selector);
          if (touch) {
            await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
            await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
          } else {
            for (const type of ['mousePressed', 'mouseReleased']) {
              await dev('Input.dispatchMouseEvent', {type, ...point, button: 'left', clickCount: 1});
            }
          }
        }

        // 逐张滚动到视口内确认卡片可点击，覆盖窄屏下标题换行后的点击区遮挡问题。
        for (const run of runs) {
          const selector = `#chatStream [data-subagent-id="${run.id}"]`;
          await until(() => evaluate(`(() => {
            const node=document.querySelector(${JSON.stringify(selector)});
            if(!node)return false;
            node.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
            const box=node.getBoundingClientRect(),x=box.x+box.width/2,y=box.y+box.height/2;
            return Boolean(box.width && box.height && node.contains(document.elementFromPoint(x,y)));
          })()`), '卡片点击区无遮挡：' + run.id);
        }

        // 保持其余字段不变，仅通过 WebSocket 推送切号，验证 runSig 能增量刷新标题胶囊。
        const namedSelector = `#chatStream [data-subagent-id="${namedRun.id}"]`;
        const token = `badge-${width}-${height}-${theme}`;
        await evaluate(`window.__subagentBadgePageToken=${JSON.stringify(token)}`);
        const before = await evaluate(`({href:location.href,
          navigations:performance.getEntriesByType('navigation').length,
          text:document.querySelector(${JSON.stringify(namedSelector + ' .subagent-account-tag')})?.textContent||''})`);
        assert.equal(before.text, '小号');
        Object.assign(namedRun, {
          account_id: 'wb_ghx', account_label: 'ghx',
          stage_metrics: {account_id: 'wb_ghx', account_label: 'ghx'},
        });
        send(fixture.connections[0].socket, {
          type: 'turn_heartbeat', thread_id: threadId, message_id: messageId, subagent_runs: runs,
        });
        await until(() => evaluate(`document.querySelector(${JSON.stringify(namedSelector + ' .subagent-account-tag')})`
          + `?.textContent==='ghx'`), 'WebSocket 切号后账户胶囊更新');
        assert.deepEqual(await evaluate(`({token:window.__subagentBadgePageToken,href:location.href,
          navigations:performance.getEntriesByType('navigation').length})`),
        {token, href: before.href, navigations: before.navigations});
        // 其余卡片的账户胶囊必须保持原样，避免一次切号误刷整排卡片。
        const afterSwitch = await evaluate(`(${inspectBadges})('#chatStream .subagent-card')`);
        for (const badge of afterSwitch) {
          if (badge.id === namedRun.id) {
            assert.equal(badge.text, 'ghx');
            assert.equal(badge.kind, 'named');
          } else {
            const expected = badgeExpectations[badge.id];
            assert.equal(badge.text, expected ? expected.text : '');
          }
        }
        await evaluate(`(${auditLayout})(false)`);

        async function openDrawer(id) {
          await click(`#chatStream [data-subagent-id="${id}"]`);
          await until(() => evaluate("document.querySelector('#subagentPane:not([hidden]) .subagent-meta')!==null"), '详情抽屉');
          return evaluate(`(${inspectDrawer})()`);
        }
        async function closeDrawer() {
          await click('#subagentClose');
          await until(() => evaluate("document.querySelector('#subagentPane').hidden"
            + " && document.querySelector('#subagentShade').hidden"), '关闭详情抽屉');
          await pause(60);
        }

        // 具名子号切号后的抽屉：账户行同步为 ghx，下属子代理仍展示自己的「小号」胶囊。
        const namedDrawer = await openDrawer(namedRun.id);
        assert.equal(namedDrawer.engine, 'WorkBuddy');
        assert.equal(namedDrawer.account, 'ghx');
        assert.equal(namedDrawer.labels[namedDrawer.labels.indexOf('引擎') + 1], '账户', '账户行必须紧跟引擎行');
        assert.deepEqual(namedDrawer.children,
          [{id: childRun.id, text: '小号', kind: 'named', inTitle: true, afterTitle: true}]);
        await evaluate(`(${auditLayout})(true)`);
        await closeDrawer();

        // AGY 的英文括注不是网关渠道，卡片与抽屉都必须回退「默认」。
        const agyDrawer = await openDrawer('sa_agy_plain');
        assert.equal(agyDrawer.engine, 'AGY (Gemini)');
        assert.equal(agyDrawer.account, '默认');
        assert.notEqual(agyDrawer.account, 'Gemini');
        await evaluate(`(${auditLayout})(true)`);
        await closeDrawer();

        // 全角括号网关名只保留在引擎行，抽屉账户行展示渠道 NPU365。
        const gatewayDrawer = await openDrawer('sa_codex_gw');
        assert.equal(gatewayDrawer.engine, 'Codex（NPU365）');
        assert.equal(gatewayDrawer.account, 'NPU365');
        await evaluate(`(${auditLayout})(true)`);
        await closeDrawer();

        // 已删除账号在抽屉中同样降级展示，不再暴露长十六进制 ID。
        const deletedDrawer = await openDrawer('sa_wb_deleted');
        assert.equal(deletedDrawer.account, '已删账号');
        assert.deepEqual(deletedDrawer.children, []);
        await evaluate(`(${auditLayout})(true)`);
        await closeDrawer();

        assert.deepEqual(errors, [], '浏览器 console/pageerror 必须为空');
        console.log(label + '：通过');
      } catch (error) {
        throw new Error(label + '：' + error.message, {cause: error});
      } finally {
        eventHandler = () => {};
        await call('Target.disposeBrowserContext', {browserContextId});
      }
    }
  }
  console.log('Chromium 子代理账户胶囊 10/10 通过');
}

async function main() {
  const css = await fs.readFile(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'app.css 花括号不配对');
  const fixture = fixtureServer();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-account-badge-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-pipe',
      '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port, fixture);
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser, 'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    await fs.rm(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
