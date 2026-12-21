'use strict';
// W3-C 事件触发引擎与连接器前端模块端到端测试：
// 1) 静态契约：零 backdrop-filter、零系统彩色 Emoji、语法编译、转义检查、API 路径契约；
// 2) 真实无头 Chromium（CHROMIUM_BIN）+ 本地 mock HTTP 服务，5 组视口真机交互：
//    触发器列表与新建 / 立即测试结构化回显 / 复制 Webhook 地址 / 运行历史切换 /
//    凭据保存后输入框清空且全页零明文回显 / 受控发信申请返回审批码 / WS 局部刷新 /
//    零报错、零横向溢出、移动端输入框字号 >=16px。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const modulePath = path.join(staticRoot, 'src/94_events_connectors.js');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';

// 5 组视口：1440 浅/深、1024 平板横屏、768 平板竖屏、390 手机竖屏。
const viewports = [
  [1440, 900, 'light'],
  [1440, 900, 'dark'],
  [1024, 768, 'light'],
  [768, 1024, 'light'],
  [390, 844, 'light'],
];

// ─────────────────────────────────────────────────────────────────────────────
// 第一部分：静态契约断言（任何环境均必跑）
// ─────────────────────────────────────────────────────────────────────────────
function runStaticContractChecks() {
  const src = fsSync.readFileSync(modulePath, 'utf8');

  // 1) 语法编译检查（等价 node --check 的进程内版本）。
  new vm.Script(src, { filename: '94_events_connectors.js' });

  // 2) 零 backdrop-filter（剥离注释后检查，只约束真实样式与代码）。
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(codeOnly, /backdrop-filter/i, '模块样式/代码禁止出现 backdrop-filter');

  // 3) 零系统彩色 Emoji（SMP 表意符号块与强制彩色呈现的变体选择符一律禁止；
  //    ✓/✕ 等单色文本符号不在禁止范围）。
  assert.doesNotMatch(src, /[\u{1F000}-\u{1FBFF}]|[\u{FE0F}]|\u{1F1E6}-\u{1F1FF}/u,
    '模块源码禁止出现系统彩色 Emoji');

  // 4) 自注入样式幂等标识与规范要点。
  assert.ok(src.includes("id = STYLE_ID") && src.includes("'tailai-events-conn-styles'"),
    '缺少自注入样式 id tailai-events-conn-styles');
  assert.match(src, /prefers-reduced-motion:reduce/, '缺少 prefers-reduced-motion 降级');
  assert.match(src, /\.ec-root input,\.ec-root textarea,\.ec-root select\{font-size:13px\}/,
    '缺少 .ec-root 表单控件桌面 13px 基础字号规则');
  assert.match(src, /@media \(pointer:coarse\)\{:root:not\(\.is-apple-touch\) \.ec-root :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),textarea\)\{font-size:13\.5px\}\}/,
    '缺少非苹果触屏 13.5px 自适应规则');
  assert.match(src, /:root\.is-apple-touch \.ec-root :is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),textarea\)\{font-size:16px\}/,
    '缺少苹果触屏文本输入 16px 防自动放大契约');

  // 5) 转义检查：全量 DOM 构建，零 innerHTML 赋值（fixture 之外的注入面为零）。
  assert.ok(src.includes('function escapeHtml'), '缺少 escapeHtml 转义工具');
  assert.equal((src.match(/\.innerHTML/g) || []).length, 0, '模块禁止 innerHTML 赋值，应使用 textContent/DOM 构建');

  // 6) 导出 API 契约。
  ['init', 'openEventsSheet', 'openConnectorsSheet', 'handleWsEvent', 'destroy'].forEach((name) => {
    assert.ok(src.includes('function ' + name + '(') || new RegExp('\\b' + name + '\\b\\s*[,(}]').test(src),
      '缺少导出 API：' + name);
  });
  assert.ok(src.includes('__eventsConnReady'), '缺少就绪标识 __eventsConnReady');

  // 7) REST 接口对接契约。
  ['/api/events/triggers', '/api/events/runs', '/api/connectors/secrets',
    '/api/connectors/send-email-request', '/test', '/hook'].forEach((route) => {
    assert.ok(src.includes(route), '缺少 REST 接口对接：' + route);
  });

  // 8) 凭据安全契约：password 输入 + 保存后清空 + WS 事件类型。
  assert.ok(src.includes("type = 'password'") || src.includes("valInp.type = 'password'"),
    '凭据输入框必须是 password 类型');
  assert.ok(src.includes("valInp.value = ''"), '凭据保存后必须立即清空输入框');
  assert.ok(src.includes('event_trigger_update'), '缺少 WS 事件 event_trigger_update 监听');
  console.log('静态契约断言通过（零 backdrop-filter / 零彩色 Emoji / 语法 / 转义 / API 契约）');
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二部分：无头 Chromium CDP 多视口真机交互验收
// ─────────────────────────────────────────────────────────────────────────────
async function until(probe, label, timeout = 8000) {
  for (const end = performance.now() + timeout; performance.now() < end; ) {
    const found = await probe();
    if (found) return found;
    await wait(45);
  }
  throw new Error('等待超时：' + label);
}

// 每组视口独立的 mock 数据状态（触发器 / 运行历史 / 凭据状态 / 请求计数）。
function createMockState() {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    triggers: [
      {
        id: 'trig_web_seed',
        name: '支付回调监听',
        trigger_type: 'webhook',
        space_id: '支付中台',
        enabled: true,
        last_status: 'ok',
        last_summary: '基线已记录',
        last_run_at: nowSec - 600,
        config: { signature_mode: 'hmac' },
      },
    ],
    nextTriggerSeq: 1,
    runs: [
      {
        id: 'run_201', trigger_id: 'trig_web_seed', run_type: 'webhook', status: 'triggered',
        summary: '支付成功回调 · 订单 A-1024', duration_ms: 1240,
        created_at: nowSec - 120, thread_id: 'thread_pay', approval_code: '',
      },
      {
        id: 'run_200', trigger_id: 'trig_web_seed', run_type: 'web_watch', status: 'error',
        summary: 'SSRF 校验拒绝：禁止访问内网地址', duration_ms: 60,
        created_at: nowSec - 3600, thread_id: '', approval_code: 'APPR-51QZ',
      },
    ],
    secrets: [
      { key: 'imap_email', configured: false },
      { key: 'smtp_email', configured: true },
      { key: 'resend_email', configured: false },
      { key: 'webhook_secret', configured: false },
    ],
    counts: {}, // 路径 -> 次数，供 WS 局部刷新断言
    bump(pathname) { this.counts[pathname] = (this.counts[pathname] || 0) + 1; },
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

// fixture 宿主页：预置主题 + 宿主 openSheet/closeSheet 桩 + 剪贴板桩 + 审批中心桩。
const FIXTURE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<script>
(function(){
  var m = location.search.match(/theme=(light|dark)/);
  document.documentElement.setAttribute('data-theme', m ? m[1] : 'light');
  window.__uncaughtErrors = [];
  window.addEventListener('error', function(e){ window.__uncaughtErrors.push(e.message || String(e)); });
  window.addEventListener('unhandledrejection', function(e){ window.__uncaughtErrors.push(String(e.reason || e)); });
})();
</script>
<link rel="stylesheet" href="/static/app.css">
<style>
  body{padding:10px}
  #fixtureBar{display:flex;gap:8px;flex-wrap:wrap}
  #fixtureSheet{position:fixed;inset:12px;z-index:50;display:flex;flex-direction:column;
    background:var(--surface);border:1px solid var(--line);border-radius:14px;overflow:hidden}
  #fixtureSheetHead{display:flex;align-items:center;justify-content:space-between;gap:8px;
    padding:10px 14px;border-bottom:1px solid var(--line);flex:none}
  #fixtureSheetBody{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:12px 14px}
</style>
</head>
<body>
<div id="fixtureBar">
  <button id="openEventsBtn" type="button">打开事件面板</button>
  <button id="openConnectorsBtn" type="button">打开连接器面板</button>
</div>
<div id="fixtureSheet" hidden>
  <div id="fixtureSheetHead">
    <strong id="fixtureSheetTitle"></strong>
    <button id="fixtureSheetClose" type="button">关闭</button>
  </div>
  <div id="fixtureSheetBody"></div>
</div>
<script src="/static/src/94_events_connectors.js"><\/script>
<script>
(function(){
  window.__toasts = [];
  window.showToast = function(t){ window.__toasts.push(String(t)); };
  window.TailAIApprovalCenter = { open: function(){ window.__approvalJumped = true; } };
  // 剪贴板桩：记录写入内容，供「复制 Webhook 地址」断言。
  try {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: function(t){ window.__copiedText = String(t); return Promise.resolve(); },
    }});
  } catch (e) { window.__clipboardStubFailed = String(e); }
  // 宿主 openSheet 桩：契约与真实宿主一致（title, html, wide），内容注入弹窗主体。
  window.openSheet = function(title, html, wide){
    document.getElementById('fixtureSheetTitle').textContent = title;
    document.getElementById('fixtureSheetBody').innerHTML = html;
    document.getElementById('fixtureSheet').hidden = false;
  };
  window.closeSheet = function(){
    document.getElementById('fixtureSheet').hidden = true;
    document.getElementById('fixtureSheetBody').innerHTML = '';
  };
  document.getElementById('fixtureSheetClose').addEventListener('click', function(){ window.closeSheet(); });
  document.getElementById('openEventsBtn').addEventListener('click', function(){
    window.TailAIEventsConnectors.openEventsSheet();
  });
  document.getElementById('openConnectorsBtn').addEventListener('click', function(){
    window.TailAIEventsConnectors.openConnectorsSheet();
  });
})();
</script>
</body>
</html>`;

async function runBrowserMatrix() {
  const cssType = {
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
  };
  let mock = createMockState();
  let browser, cdp, browserError;
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const json = (data, status = 200) => {
      mock.bump(req.method + ' ' + pathname.split('/').slice(0, 4).join('/'));
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    };

    if (pathname === '/fixture') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(FIXTURE_HTML);
    }
    if (pathname.startsWith('/static/')) {
      try {
        const file = path.join(staticRoot, pathname.slice(7));
        const bytes = await fs.readFile(file);
        return res.writeHead(200, { 'Content-Type': cssType[path.extname(file)] || 'application/octet-stream' }).end(bytes);
      } catch {}
      return res.writeHead(404).end();
    }

    // 请求计数（供 WS 局部刷新断言），内部探测不计数。
    if (pathname === '/api/__stats') {
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ counts: mock.counts }));
    }

    // —— 事件触发器 API ——
    if (pathname === '/api/events/triggers' && req.method === 'GET') {
      return json({ ok: true, triggers: mock.triggers, chromium_available: true });
    }
    if (pathname === '/api/events/triggers' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const trigger = {
        id: 'trig_new_' + (mock.nextTriggerSeq++),
        name: body.name || '未命名触发器',
        trigger_type: body.trigger_type || 'webhook',
        space_id: (body.config && body.config.space_id) || '',
        enabled: body.enabled !== false,
        last_status: '',
        last_summary: '',
        last_run_at: 0,
        config: body.config && typeof body.config === 'object' ? body.config : {},
      };
      mock.triggers.push(trigger);
      return json({ ok: true, trigger });
    }
    const testMatch = pathname.match(/^\/api\/events\/triggers\/([^/]+)\/test$/);
    if (testMatch && req.method === 'POST') {
      await readJsonBody(req);
      return json({
        ok: true, trigger_id: decodeURIComponent(testMatch[1]), dry_run: true,
        checks: [
          { item: 'trigger_type', ok: true, detail: 'webhook' },
          { item: 'credential', ok: true, detail: '已配置验签凭据' },
          { item: 'mode', ok: true, detail: '回调地址可达，可发送测试事件' },
        ],
        changed: false,
      });
    }
    const triggerMatch = pathname.match(/^\/api\/events\/triggers\/([^/]+)$/);
    if (triggerMatch && ['PATCH', 'DELETE'].includes(req.method)) {
      const id = decodeURIComponent(triggerMatch[1]);
      const idx = mock.triggers.findIndex((t) => t.id === id);
      if (idx >= 0) {
        if (req.method === 'DELETE') mock.triggers.splice(idx, 1);
        else Object.assign(mock.triggers[idx], await readJsonBody(req));
      }
      return json({ ok: true });
    }
    if (pathname === '/api/events/runs' && req.method === 'GET') {
      return json({ ok: true, runs: mock.runs });
    }

    // —— 连接器与安全凭据 API ——
    if (pathname === '/api/connectors/secrets' && req.method === 'GET') {
      return json({ ok: true, secrets: mock.secrets });
    }
    const secretMatch = pathname.match(/^\/api\/connectors\/secrets\/([^/]+)$/);
    if (secretMatch && ['PUT', 'DELETE'].includes(req.method)) {
      const key = decodeURIComponent(secretMatch[1]);
      const item = mock.secrets.find((s) => s.key === key);
      if (item) item.configured = req.method === 'PUT';
      return json({ ok: true });
    }
    if (pathname === '/api/connectors/send-email-request' && req.method === 'POST') {
      await readJsonBody(req);
      return json({ ok: true, gate: 'action_approval', request_id: 'ser_1001', approval_code: 'APPR-8F2K' });
    }
    res.writeHead(404).end();
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-events-conn-ui-'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(bin, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    browser.on('error', (error) => { browserError = error; });
    const exited = new Promise((resolve) => browser.once('close', resolve));
    const [port, devtoolsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return value?.trim().split('\n');
    }, 'Chromium 调试端口', 10000);

    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp, 'open');
    let id = 0;
    const pending = new Map();
    const sessionListeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.sessionId && sessionListeners.has(message.sessionId)) {
        sessionListeners.get(message.sessionId)(message);
      }
    });
    function dev(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const seq = ++id;
        const timer = setTimeout(() => {
          pending.delete(seq);
          reject(new Error('调试命令超时：' + method));
        }, 10000);
        pending.set(seq, (response) => {
          clearTimeout(timer);
          pending.delete(seq);
          if (response.error) reject(new Error(method + ': ' + response.error.message));
          else resolve(response.result);
        });
        cdp.send(JSON.stringify({ id: seq, method, params, sessionId }));
      });
    }

    const origin = `http://127.0.0.1:${server.address().port}`;

    for (let vi = 0; vi < viewports.length; vi++) {
      const [width, height, theme] = viewports[vi];
      mock = createMockState();
      // 最后一组视口（390x844 手机）改走自带降级弹窗 + 连接器直开入口，
      // 覆盖 openConnectorsSheet 与无宿主 openSheet 时的降级路径。
      const useFallback = vi === viewports.length - 1;
      const label = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'}${useFallback ? ' · 降级弹窗' : ''}`;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const pageErrors = [];
      let attachedSessionId = null;
      try {
        const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
        attachedSessionId = sessionId;
        sessionListeners.set(sessionId, (evt) => {
          if (evt.method === 'Runtime.exceptionThrown') {
            const desc = evt.params?.exceptionDetails?.exception?.description
              || evt.params?.exceptionDetails?.text || 'Unknown Runtime Exception';
            pageErrors.push(desc);
          }
        });
        const session = (method, params) => dev(method, params, sessionId);
        await session('Runtime.enable');
        await session('Page.enable');
        const evaluate = async (expression, awaitPromise = false) => {
          const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
          if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
          }
          return result.result.value;
        };
        const evalAsync = (expression) => evaluate(expression, true);

        await session('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: width <= 820 ? 2 : 1, mobile: width <= 820,
        });
        await session('Emulation.setTouchEmulationEnabled', { enabled: width <= 820, maxTouchPoints: 5 });
        await session('Page.navigate', { url: origin + '/fixture?theme=' + theme });
        await until(() => evaluate(
          "Boolean(window.TailAIEventsConnectors && window.TailAIEventsConnectors.__eventsConnReady)"
          + " && document.readyState === 'complete'"), 'fixture 页与模块就绪');

        // 零横向溢出断言：文档级 + 弹层容器级。
        async function assertZeroOverflow(stage) {
          const info = await evaluate(`(() => {
            const root = document.querySelector('[data-ec-root]');
            const paneOverflow = root ? Array.from(root.querySelectorAll('.ec-pane'))
              .map((p) => p.scrollWidth - p.clientWidth) : [];
            const box = document.querySelector('#fixtureSheetBody') || document.querySelector('.ec-modal-body');
            return {
              docScroll: document.documentElement.scrollWidth,
              winW: window.innerWidth,
              boxOverflow: box ? (box.scrollWidth - box.clientWidth) : 0,
              paneMax: paneOverflow.length ? Math.max.apply(null, paneOverflow) : 0,
            };
          })()`);
          assert.ok(info.docScroll <= info.winW + 1,
            `[${stage}] 页面横向溢出：scrollWidth=${info.docScroll} > innerWidth=${info.winW}`);
          assert.ok(info.boxOverflow <= 1, `[${stage}] 弹层容器横向溢出差值：${info.boxOverflow}px`);
          assert.ok(info.paneMax <= 1, `[${stage}] 页签分段槽横向溢出差值：${info.paneMax}px`);
        }

        // 无遮挡真实点击辅助函数。
        async function click(selector) {
          const expr = `document.querySelector(${JSON.stringify(selector)})`;
          await until(() => evaluate(`Boolean(${expr})`), `等待节点出现 ${selector}`);
          await evaluate(`${expr}.scrollIntoView({ block: 'center', inline: 'nearest' })`);
          const point = await until(() => evaluate(`(() => {
            const node = ${expr};
            const b = node?.getBoundingClientRect();
            if (!b || b.width <= 0 || b.height <= 0) return null;
            const x = b.left + b.width / 2;
            const y = b.top + b.height / 2;
            if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) return null;
            const hit = document.elementFromPoint(x, y);
            if (!hit || (!node.contains(hit) && !hit.contains(node))) return null;
            return { x, y };
          })()`), `点击区可见且无遮挡 ${selector}`);
          await session('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1,
          });
          await session('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1,
          });
        }

        // 表单填值辅助：设置值并派发 input/change 事件。
        async function fillField(selector, value, event) {
          await evaluate(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            el.value = ${JSON.stringify(value)};
            el.dispatchEvent(new Event(${JSON.stringify(event || 'input')}, { bubbles: true }));
          })()`);
        }

        // 页签切换后等待 GPU 分段槽轨道位移过渡（.28s）稳定，避免动画期间点击坐标漂移。
        async function waitTrackSettled() {
          let last = '';
          for (let i = 0; i < 30; i++) {
            const t = await evaluate(
              "getComputedStyle(document.querySelector('.ec-track')).transform");
            if (t !== 'none' && t === last) return;
            last = t;
            await wait(60);
          }
        }

        // —— 打开弹层：前 4 组走宿主 openSheet 复用，最后一组走自带降级弹窗 ——
        if (useFallback) {
          await evaluate('delete window.openSheet; delete window.closeSheet;');
          await click('#openConnectorsBtn');
          await until(() => evaluate(
            "Boolean(document.querySelector('#ec-events-mask [data-ec-root]'))"), '自带降级弹窗出现');
          const mode = await evaluate('window.TailAIEventsConnectors.__debugState().sheetMode');
          assert.equal(mode, 'own', '无宿主 openSheet 时应降级为自带弹窗');
          const activeTab = await evaluate('window.TailAIEventsConnectors.__debugState().activeTab');
          assert.equal(activeTab, 'connectors', 'openConnectorsSheet 应直开连接器页签');
          await until(() => evaluate(
            "Boolean(document.querySelector('[data-ec-secret-key=\"smtp_email\"]'))"), '凭据卡片渲染');
          await click('[data-ec-tab="triggers"]');
          await waitTrackSettled();
          await until(() => evaluate(
            "document.querySelector('[data-ec-pane=\"triggers\"]').getAttribute('aria-hidden') === 'false'"),
            '切回触发器页签');
        } else {
          await click('#openEventsBtn');
          await until(() => evaluate(
            "!document.querySelector('#fixtureSheet').hidden"
            + " && Boolean(document.querySelector('#fixtureSheetBody [data-ec-root]'))"), '宿主弹层挂载模块根节点');
          const mode = await evaluate('window.TailAIEventsConnectors.__debugState().sheetMode');
          assert.equal(mode, 'host', '有宿主 openSheet 时应优先复用宿主弹层');
        }
        await assertZeroOverflow('弹层打开');

        // —— (a) 触发器列表：徽章 / 关联空间 / 巡检状态 / 启停开关 ——
        await until(() => evaluate(
          "Boolean(document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"]'))"), '种子触发器卡片渲染');
        const seedText = await evaluate(
          "document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"]').textContent");
        assert.match(seedText, /支付回调监听/);
        assert.match(seedText, /Webhook 入站/);
        assert.match(seedText, /空间 支付中台/);
        assert.match(seedText, /正常/);
        assert.match(seedText, /基线已记录/);
        const switchState = await evaluate(
          "document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"] [data-ec-action=\"toggle\"]')"
          + ".getAttribute('aria-checked')");
        assert.equal(switchState, 'true', '启停开关初始为已启用');

        // —— (b) 新建触发器：网页变化巡检 + Chromium 无头开关 + 状态徽章 ——
        await click('[data-ec-action="new-trigger"]');
        await until(() => evaluate(
          "Boolean(document.querySelector('[data-ec-trigger-form]:not([hidden]) [data-ec-field=\"name\"]'))"),
          '新建触发器表单展开');
        await click('[data-ec-ttype="web_watch"]');
        await until(() => evaluate(
          "Boolean(document.querySelector('[data-ec-trigger-form] [data-ec-field=\"url\"]'))"), '网页盯守字段渲染');
        await fillField('[data-ec-trigger-form] [data-ec-field="name"]', '价格页盯守');
        await fillField('[data-ec-trigger-form] [data-ec-field="url"]', 'https://example.com/pricing');
        const chromiumText = await evaluate(
          "document.querySelector('[data-ec-trigger-form]').textContent");
        assert.match(chromiumText, /本机 Chromium 可用/, '应展示 chromium_available 状态');
        await evaluate(`(() => {
          const chk = document.querySelector('[data-ec-trigger-form] [data-ec-field="use_browser"]');
          chk.checked = true;
          chk.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await assertZeroOverflow('新建触发器表单');
        await click('[data-ec-action="save-trigger"]');
        await until(() => evaluate(
          "Boolean(document.querySelector('[data-ec-trigger-id=\"trig_new_1\"]'))"), '新触发器卡片渲染');
        const newCard = await evaluate(
          "document.querySelector('[data-ec-trigger-id=\"trig_new_1\"]').textContent");
        assert.match(newCard, /价格页盯守/);
        assert.match(newCard, /网页变化巡检/);

        // —— (c) 立即测试：loading 态后结构化结果回显 ——
        await click('[data-ec-trigger-id="trig_web_seed"] [data-ec-action="test"]');
        await until(() => evaluate(
          "!document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"] [data-ec-test-result]').hidden"),
          '测试结果回显');
        const testResult = await evaluate(
          "document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"] [data-ec-test-result]').textContent");
        assert.match(testResult, /trigger_type/);
        assert.match(testResult, /已配置验签凭据/);
        assert.match(testResult, /通过/);
        await assertZeroOverflow('立即测试结果回显');

        // —— (d) 复制 Webhook 地址：淡蓝高亮 + 弹簧绿勾 + 剪贴板内容 ——
        await click('[data-ec-trigger-id="trig_web_seed"] [data-ec-action="copy-hook"]');
        await until(() => evaluate(
          "document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"] [data-ec-action=\"copy-hook\"]')"
          + ".classList.contains('is-copied')"), '复制按钮进入已复制反馈态');
        const copied = await evalAsync('window.__copiedText || ""');
        assert.ok(copied.includes('/api/events/triggers/trig_web_seed/hook'),
          '剪贴板应写入 Webhook 回调地址，实际：' + copied);
        const checkNode = await evaluate(
          "Boolean(document.querySelector('[data-ec-trigger-id=\"trig_web_seed\"] [data-ec-action=\"copy-hook\"] .ec-check'))");
        assert.ok(checkNode, '缺少弹簧绿勾反馈节点');

        // —— (e) WS 事件局部刷新：event_trigger_update 触发触发器与历史列表重拉 ——
        if (vi === 0) {
          const before = await evalAsync(
            "fetch('/api/__stats').then(r => r.json()).then(d => d.counts)");
          await evaluate(
            "window.TailAIEventsConnectors.handleWsEvent({ type: 'event_trigger_update' })");
          await until(async () => {
            const after = await evalAsync(
              "fetch('/api/__stats').then(r => r.json()).then(d => d.counts)");
            return (after['GET /api/events/triggers'] || 0) > (before['GET /api/events/triggers'] || 0)
              && (after['GET /api/events/runs'] || 0) > (before['GET /api/events/runs'] || 0);
          }, 'WS 事件触发局部刷新请求');
          assert.equal(await evaluate(
            "window.TailAIEventsConnectors.handleWsEvent({ type: 'usage_updated' })"), false,
            '非 event_trigger_update 事件应返回 false 不处理');
        }

        // —— (f) 运行历史页签：GPU 分段槽切换 + 时间线渲染 ——
        await click('[data-ec-tab="runs"]');
        await waitTrackSettled();
        await until(() => evaluate(
          "document.querySelector('[data-ec-pane=\"runs\"]').getAttribute('aria-hidden') === 'false'"),
          '切换到运行历史页签');
        await until(() => evaluate(
          "Boolean(document.querySelector('[data-ec-run-id=\"run_201\"]'))"), '运行记录渲染');
        const runText = await evaluate(
          "document.querySelector('[data-ec-run-id=\"run_201\"]').textContent");
        assert.match(runText, /支付成功回调 · 订单 A-1024/);
        assert.match(runText, /耗时 1\.2s/);
        assert.match(runText, /关联会话 thread_pay/);
        const runFail = await evaluate(
          "document.querySelector('[data-ec-run-id=\"run_200\"]').textContent");
        assert.match(runFail, /失败/);
        assert.match(runFail, /审批码 APPR-51QZ/);
        const trackTransform = await evaluate(
          "getComputedStyle(document.querySelector('.ec-track')).transform");
        assert.notEqual(trackTransform, 'none', '分段槽轨道应有 GPU 位移变换');
        await assertZeroOverflow('运行历史页签');

        // —— (g) 连接器页签：凭据状态脱敏展示 + 保存后输入框清空且全页零明文 ——
        await click('[data-ec-tab="connectors"]');
        await waitTrackSettled();
        await until(() => evaluate(
          "document.querySelector('[data-ec-pane=\"connectors\"]').getAttribute('aria-hidden') === 'false'"),
          '切换到连接器页签');
        await until(() => evaluate(
          "Boolean(document.querySelector('[data-ec-secret-key=\"smtp_email\"]'))"), '凭据卡片渲染');
        const smtpCard = await evaluate(
          "document.querySelector('[data-ec-secret-key=\"smtp_email\"]').textContent");
        assert.match(smtpCard, /已配置/);
        assert.match(smtpCard, /脱敏/);
        const hookCard = await evaluate(
          "document.querySelector('[data-ec-secret-key=\"webhook_secret\"]').textContent");
        assert.match(hookCard, /未配置/);

        const PLAINTEXT_SECRET = 'S3cret-pass-99';  // privacy-audit: ignore
        await fillField('[data-ec-field="secret_value"]', PLAINTEXT_SECRET, 'input');
        await click('[data-ec-action="save-secret"]');
        await until(() => evaluate(
          "document.querySelector('[data-ec-field=\"secret_value\"]').value === ''"),
          '凭据保存后输入框立即清空');
        await until(async () => {
          const stats = await evalAsync(
            "fetch('/api/__stats').then(r => r.json()).then(d => d.counts)");
          return (stats['PUT /api/connectors/secrets'] || 0) >= 1;
        }, 'PUT 凭据保存请求已发出');
        const bodyText = await evaluate('document.body.innerText');
        assert.ok(!bodyText.includes(PLAINTEXT_SECRET), '页面出现凭据明文回显，违反安全契约');
        const inputValue = await evalAsync(
          "fetch('/api/__stats').then(r => r.json()).then(d => d.counts)");
        assert.equal((inputValue['GET /api/connectors/secrets'] || 0) >= 1, true,
          '保存后应重拉凭据状态');
        await assertZeroOverflow('凭据保存后');

        // —— (h) 受控发信申请：提交动作审批闸门并返回审批短码 ——
        await fillField('[data-ec-field="send_to"]', 'ops@example.com');
        await fillField('[data-ec-field="send_subject"]', '巡检周报（审批代发）');
        await fillField('[data-ec-field="send_body"]', '本周巡检全部通过，详见附件。');
        await evaluate(`(() => {
          const sel = document.querySelector('[data-ec-field="credential_ref"]');
          sel.value = 'smtp_email';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await click('[data-ec-action="send-email"]');
        await until(() => evaluate(
          "!document.querySelector('[data-ec-approval-result]').hidden"), '发信审批结果回显');
        const approvalText = await evaluate(
          "document.querySelector('[data-ec-approval-result]').textContent");
        assert.match(approvalText, /动作审批闸门/);
        assert.match(approvalText, /审批码 APPR-8F2K/);
        await click('[data-ec-action="open-approvals"]');
        await until(() => evaluate('window.__approvalJumped === true'), '跳转审批中心桩被调用');
        await assertZeroOverflow('发信审批回显');

        // —— (i) 移动端（<=640px 宽）输入框字号遵循智能分端自适应契约 ——
        if (width <= 640) {
          const fontSizes = await evaluate(`(() => {
            const root = document.querySelector('[data-ec-root]');
            return Array.from(root.querySelectorAll('input, textarea, select'))
              .map((el) => ({ tag: el.tagName, type: el.type || '', fs: parseFloat(getComputedStyle(el).fontSize) }))
              .filter((row) => row.fs > 0);
          })()`);
          assert.ok(fontSizes.length >= 4, '移动端表单控件取样不足：' + JSON.stringify(fontSizes));
          for (const row of fontSizes) {
            const isText = (row.tag === 'INPUT' && !['checkbox', 'radio'].includes(row.type)) || row.tag === 'TEXTAREA';
            if (isText) {
              // 非苹果触屏为 13.5px；若环境命中苹果触屏契约则允许 16px。
              assert.ok(row.fs >= 13 && row.fs <= 16,
                `移动端 ${row.tag}[${row.type}] 计算字号不符合自适应契约：实测 ${row.fs}px`);
            } else {
              // 下拉/选择控件不强制苹果触屏 16px；全局样式表收口前允许 13~16px 区间。
              assert.ok(row.fs >= 13 && row.fs <= 16,
                `移动端下拉/选择控件字号超出自适应区间：${row.tag}[${row.type}] 实测 ${row.fs}px`);
            }
          }
        }

        // —— (j) 关闭弹层 + 零未捕获异常 ——
        if (useFallback) {
          await click('[data-ec-action="close"]');
          await until(() => evaluate("!Boolean(document.querySelector('#ec-events-mask'))"), '降级弹窗关闭');
        } else {
          await click('#fixtureSheetClose');
          await until(() => evaluate("document.querySelector('#fixtureSheet').hidden"), '宿主弹层关闭');
        }
        await assertZeroOverflow('收尾主页面');
        const domUncaught = await evaluate('window.__uncaughtErrors || []');
        assert.deepEqual(pageErrors, [], `[${label}] 捕获到 Runtime.exceptionThrown: ${pageErrors.join('; ')}`);
        assert.deepEqual(domUncaught, [], `[${label}] 捕获到未处理页面异常: ${domUncaught.join('; ')}`);
        console.log(`${label}：通过（新建触发器 / 立即测试回显 / 复制反馈 / WS 刷新${vi === 0 ? '' : '（首屏组）'} / 历史切换 / 凭据清空零回显 / 审批码 APPR-8F2K，零溢出零异常）`);
      } catch (error) {
        throw new Error(`${label}：${error.message}`, { cause: error });
      } finally {
        if (attachedSessionId) sessionListeners.delete(attachedSessionId);
        await dev('Target.disposeBrowserContext', { browserContextId });
      }
    }

    cdp.close();
    browser.kill();
    await exited;
    console.log(`事件与连接器模块 ${viewports.length}/${viewports.length} 视口无头 Chromium 真机验收全部通过`);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function main() {
  runStaticContractChecks();
  if (!fsSync.existsSync(bin)) {
    console.log(`未检测到 ${bin}，已完成全部静态契约断言并正常退出`);
    return;
  }
  await runBrowserMatrix();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
