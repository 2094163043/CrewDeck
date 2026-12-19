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
const srcDir = path.join(staticDir, 'src');
const useSrc = process.env.SUBAGENT_USE_SRC !== '0';
const {FRONTEND_MODULES} = require('../scripts/build_app_js.mjs');
let bundledAppPromise = null;
function loadAppJs() {
  if (!useSrc) return fs.readFile(path.join(staticDir, 'app.js'));
  // 参考 side_branch.cjs 直接内存拼装 static/src 模块，不触发构建脚本写盘。
  bundledAppPromise ??= Promise.all(
    FRONTEND_MODULES.map(name => fs.readFile(path.join(srcDir, name), 'utf8')),
  ).then(parts => Buffer.from("(() => {\n  'use strict';\n" + parts.join('') + '})();\n'));
  return bundledAppPromise;
}
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const threadId = 'aabbccddeeff';
const messageId = 12;
const initialActivity = '正在读取 modules/subagent_activity.py';
const liveActivity = '正在运行测试：pytest -q tests/test_subagent_activity.py tests/test_subagent_drilldown.py';
const childActivity = '正在整理 modules/subagent_activity.py 的实现与回归断言';
const queueReason = '主力槽｜排队等锁：等待 sa_holder 释放（modules/db.py）';
const thread = {
  id: threadId, title: '子代理实时进展专项', running: true, last_status: 'running',
  preferred_engine: 'codex', preferred_model: 'test-model', workspace_dir: '/test/work',
  created_at: Date.now() / 1000, updated_at: Date.now() / 1000,
};
const childRun = {
  id: 'sa_live_child', parent_run_id: 'sa_live', depth: 2, status: 'running', harness: 'codex',
  harness_name: 'Codex', model: 'test-model', permission_mode: 'auto', task: '补齐实时进展回归断言',
  activity_kind: 'writing', activity_text: childActivity, duration_ms: 800, tool_count: 1, child_count: 0,
};
const liveRun = {
  id: 'sa_live', depth: 1, status: 'running', harness: 'codex', harness_name: 'Codex',
  model: 'test-model', permission_mode: 'auto', task: '核对子代理实时执行进展',
  activity_kind: 'tool', activity_text: initialActivity, duration_ms: 2400, tool_count: 3,
  child_count: 1, allowed_paths: ['modules/subagent_activity.py'],
};
const runs = [
  liveRun,
  {
    id: 'sa_queued', depth: 1, status: 'running', harness: 'codex', harness_name: 'Codex',
    model: 'test-model', permission_mode: 'auto', task: '等待工作区写锁后执行数据库核对',
    routing_reason: queueReason, activity_kind: 'queued', activity_text: '',
    duration_ms: 2400, tool_count: 0, child_count: 0,
  },
  {
    id: 'sa_done', depth: 1, status: 'done', harness: 'codex', harness_name: 'Codex',
    model: 'test-model', permission_mode: 'auto', task: '更新子代理活动状态实现',
    activity_kind: 'done', activity_text: '已变更 2 个文件：db.py、subagent_activity.py',
    duration_ms: 6400, tool_count: 4, child_count: 0,
    change_summary: '已变更 2 个文件：db.py、subagent_activity.py',
    changed_files: ['modules/db.py', 'modules/subagent_activity.py'],
  },
  {
    id: 'sa_timeout', depth: 1, status: 'error', harness: 'codex', harness_name: 'Codex',
    model: 'test-model', permission_mode: 'auto', task: '执行子代理活动界面回归测试',
    error_text: '子任务超时', activity_kind: 'stopped', activity_text: '中断前正在运行测试：pytest -q',
    duration_ms: 5000, tool_count: 2, child_count: 0,
  },
];
const messages = [{
  id: messageId, role: 'assistant', status: 'streaming', engine: 'codex', model: 'test-model',
  content: '正在执行子代理实时进展专项验证。', subagent_runs: runs, created_at: Date.now() / 1000 - 2,
}];
const bootstrap = {
  threads: [thread], thread_history_enabled: true,
  workspaces: [{path: '/test/work', name: '测试'}],
  engines: [{id: 'codex', name: 'Codex', models: ['test-model'], default_model: 'test-model'}],
  exits: [], context_windows: {},
};
const viewports = [
  [1440, 900, false],
  [1024, 768, false],
  [820, 1180, true],
  [390, 844, true],
  [320, 640, true],
];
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

function fixtureServer() {
  const sockets = new Set();
  const connections = [];
  const subagentRequests = [];
  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const {pathname, searchParams} = parsedUrl;
    const json = data => res.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    }).end(JSON.stringify(data));
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/api/auth/status') return json({unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === `/api/threads/${threadId}`) return json({thread, messages});
    if (pathname === `/api/subagents/runs/${liveRun.id}`) {
      const version = 'ver_' + liveRun.activity_text.length + '_' + liveRun.duration_ms;
      const knownVersion = searchParams.get('known_version') || '';
      subagentRequests.push({
        slim: searchParams.get('slim') || '',
        knownVersion,
        url: req.url,
      });
      if (knownVersion && knownVersion === version) {
        return json({unchanged: true, version});
      }
      return json({ok: true, version, run: {...liveRun, version, ancestors: [liveRun], children: [childRun]}});
    }
    if (pathname.startsWith('/api/')) return json({});
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    if (relative === 'app.js') {
      const bytes = await loadAppJs();
      return res.writeHead(200, {
        'Content-Type': contentTypes['.js'],
        'Cache-Control': 'no-store',
      }).end(bytes);
    }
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
    server, connections, subagentRequests,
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

// 主会话与抽屉中的每张卡片都按真实 DOM 顺序检查：不横向溢出、不重叠、不越界。
function auditLayout(drawerOpen) {
  const selectors = [
    'html', 'body', '#chatStream', '.subagent-card', '.subagent-card-head', '.subagent-preview',
    '.subagent-activity', '.subagent-activity-text', '.subagent-card-foot',
  ];
  if (drawerOpen) {
    selectors.push('#subagentPane', '#subagentBody', '.subagent-meta', '.subagent-meta > div');
  }
  for (const selector of selectors) {
    const nodes = document.querySelectorAll(selector);
    if (!nodes.length) throw new Error('缺少布局检查项：' + selector);
    for (const node of nodes) {
      // 现网 app.css 将 .subagent-activity-text 设为单行 nowrap + ellipsis 截断，允许其自身 scrollWidth 超出可视宽度；外层卡片与容器仍严格禁溢出。
      const computed = selector === '.subagent-activity-text' ? getComputedStyle(node) : null;
      const isEllipsis = Boolean(computed && computed.overflow === 'hidden' && computed.textOverflow === 'ellipsis' && computed.whiteSpace === 'nowrap');
      if (!node.clientWidth || (!isEllipsis && node.scrollWidth > node.clientWidth)) {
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
    for (const text of card.querySelectorAll('.subagent-activity-text')) {
      const style = getComputedStyle(text);
      const box = text.getBoundingClientRect();
      const singleLine = style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && box.height <= parseFloat(style.lineHeight) + 0.5;
      if (!singleLine && (style.webkitLineClamp !== '2' || box.height > 2 * parseFloat(style.lineHeight) + 0.5)) {
        throw new Error(card.dataset.subagentId + ' 进展文本超出允许行数');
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
          throw new Error('详情进展元信息越界');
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

function inspectCards(selector) {
  return [...document.querySelectorAll(selector)].map(card => {
    const activity = card.querySelector('.subagent-activity');
    return {
      id: card.dataset.subagentId,
      status: card.dataset.status,
      badge: card.querySelector('.run-status').textContent,
      activityCount: card.querySelectorAll('.subagent-activity').length,
      live: activity?.dataset.live || '',
      kind: activity?.dataset.activityKind || '',
      text: activity?.querySelector('.subagent-activity-text')?.textContent || '',
      queueHint: card.querySelector('.subagent-queue-hint')?.textContent || '',
    };
  });
}

async function verify(browser, origin, fixture) {
  let eventHandler = () => {};
  const call = connect(browser, message => eventHandler(message));
  for (const [width, height, touch] of viewports) {
    for (const theme of ['light', 'dark']) {
      const label = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'}`;
      fixture.connections.length = 0;
      fixture.subagentRequests.length = 0;
      liveRun.activity_text = initialActivity;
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
          + ` && document.querySelectorAll('#chatStream .subagent-card').length===4`), '四张子代理卡片');
        await evaluate('document.fonts.ready.then(()=>true)');
        await until(() => fixture.connections.length === 1, '会话 WebSocket');
        assert.deepEqual(await evaluate('[innerWidth,innerHeight,document.documentElement.dataset.theme,navigator.maxTouchPoints>0]'),
          [width, height, theme, touch]);
        assert.deepEqual(await evaluate(`(${inspectCards})('#chatStream .subagent-card')`), [
          {id: 'sa_live', status: 'running', badge: '运行中', activityCount: 1, live: '1', kind: 'tool',
            text: initialActivity, queueHint: ''},
          {id: 'sa_queued', status: 'queued', badge: '排队等锁', activityCount: 0, live: '', kind: '',
            text: '', queueHint: '等待 子代理 释放'},
          {id: 'sa_done', status: 'done', badge: '已完成', activityCount: 1, live: '', kind: 'done',
            text: '已变更 2 个文件：db.py、subagent_activity.py', queueHint: ''},
          {id: 'sa_timeout', status: 'error', badge: '失败 · 执行超时', activityCount: 1, live: '', kind: 'stopped',
            text: '中断前正在运行测试：pytest -q', queueHint: ''},
        ]);
        assert.equal(await evaluate(`getComputedStyle(document.querySelector(
          '#chatStream [data-subagent-id="sa_live"] .subagent-activity-dot')).animationName`),
        'subagent-activity-pulse');
        assert.equal(await evaluate(`getComputedStyle(document.querySelector(
          '#chatStream [data-subagent-id="sa_done"] .subagent-activity-dot')).animationName`), 'none');
        assert.equal(await evaluate(`getComputedStyle(document.querySelector(
          '#chatStream [data-subagent-id="sa_timeout"] .subagent-activity-dot')).animationName`), 'none');
        await evaluate(`(${auditLayout})(false)`);
        if (width <= 560) {
          const fontSize = await evaluate("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize)");
          assert.ok(fontSize >= 16, `移动端输入框字号不足：${fontSize}px`);
        }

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

        // 保持 tool_count 与 duration_ms 完全不变，只改活动文本，验证 runSig 不会漏刷新。
        const liveSelector = '#chatStream [data-subagent-id="sa_live"]';
        const token = `activity-${width}-${height}-${theme}`;
        await evaluate(`window.__subagentActivityPageToken=${JSON.stringify(token)}`);
        const before = await evaluate(`({href:location.href,
          navigations:performance.getEntriesByType('navigation').length,
          foot:document.querySelector(${JSON.stringify(liveSelector + ' .subagent-card-foot')}).textContent})`);
        const nextRuns = runs.map(run => run.id === liveRun.id ? {...run, activity_text: liveActivity} : run);
        const nextLive = nextRuns.find(run => run.id === liveRun.id);
        assert.equal(nextLive.tool_count, liveRun.tool_count);
        assert.equal(nextLive.duration_ms, liveRun.duration_ms);
        Object.assign(liveRun, {activity_text: liveActivity});
        send(fixture.connections[0].socket, {
          type: 'turn_heartbeat', thread_id: threadId, message_id: messageId, subagent_runs: nextRuns,
        });
        await until(() => evaluate(`document.querySelector(${JSON.stringify(liveSelector + ' .subagent-activity-text')})
          ?.textContent===${JSON.stringify(liveActivity)}`), '心跳实时更新进展文本');
        assert.deepEqual(await evaluate(`({token:window.__subagentActivityPageToken,href:location.href,
          navigations:performance.getEntriesByType('navigation').length,
          foot:document.querySelector(${JSON.stringify(liveSelector + ' .subagent-card-foot')}).textContent})`),
        {token, href: before.href, navigations: before.navigations, foot: before.foot});
        await evaluate(`(${auditLayout})(false)`);

        await click(liveSelector);
        await until(() => evaluate("document.querySelector('#subagentPane:not([hidden]) .subagent-meta')!==null"), '详情抽屉');
        await until(() => evaluate("document.querySelector('#subagentPane:not([hidden]) .subagent-meta')"
          + `?.textContent.includes(${JSON.stringify(liveActivity)})`), '详情当前进展');
        const progress = await evaluate(`(() => {
          const item=[...document.querySelectorAll('#subagentPane .subagent-meta > div')]
            .find(node=>node.querySelector('dt')?.textContent.trim()==='当前进展');
          if(!item)return null;
          const dd=item.querySelector('dd'),style=getComputedStyle(item),ddStyle=getComputedStyle(dd);
          return {label:item.querySelector('dt').textContent,text:dd.textContent,
            activityMeta:item.classList.contains('is-activity-meta'),border:style.borderTopWidth,
            weight:ddStyle.fontWeight,wrap:ddStyle.overflowWrap};
        })()`);
        assert.deepEqual(progress, {label: '当前进展', text: liveActivity, activityMeta: true,
          border: '1px', weight: '500', wrap: 'anywhere'});
        assert.deepEqual(await evaluate(`(${inspectCards})('#subagentBody .subagent-card')`), [
          {id: childRun.id, status: 'running', badge: '运行中', activityCount: 1, live: '1', kind: 'writing',
            text: childActivity, queueHint: ''},
        ]);
        await evaluate(`(${auditLayout})(true)`);
        if (useSrc) {
          assert.ok(fixture.subagentRequests.some(item => item.slim === '1'), '源码模式打开详情应携带 ?slim=1');
          const pollBefore = fixture.subagentRequests.length;
          await until(() => fixture.subagentRequests.length > pollBefore, '运行中 known_version 轮询', 4000);
          assert.ok(fixture.subagentRequests.some(item => item.slim === '1' && item.knownVersion.startsWith('ver_')), '轮询应携带 known_version');
        }
        await click('#subagentClose');
        await until(() => evaluate("document.querySelector('#subagentPane').hidden"
          + " && document.querySelector('#subagentShade').hidden"), '关闭详情抽屉');
        await pause(80);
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
  console.log(useSrc ? 'Chromium 子代理实时进展（源码模式）10/10 通过' : 'Chromium 子代理实时进展（构建产物）10/10 通过');
}

async function main() {
  const css = await fs.readFile(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'app.css 花括号不配对');
  const fixture = fixtureServer();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-activity-ui-'));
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
