'use strict';
// CLI 逐跳监控 / 思考双语翻译 / 429 切备用号 / 底栏 HUD 胶囊 三端真机验收。
// 第 1 部分：静态与 DOM 契约；第 2 部分：真实 uvicorn + 临时 SQLite + /tmp/chromium CDP 点按实测。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';

// ─────────────────────────────────────────────────────────────────────────────
// 第 1 部分：静态 / DOM 契约校验（无需浏览器，任何环境均先跑）
// ─────────────────────────────────────────────────────────────────────────────
function staticContracts() {
  const html = fs.readFileSync(path.join(staticRoot, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(staticRoot, 'app.js'), 'utf8');

  // 静态资源版本支持 build_app_js.mjs 生成的 10 位内容哈希，也兼容旧 clipt=1 标记。
  // index.html 中是 HTML 实体 &amp;，先解码再断言，避免误判。
  const decoded = html.replace(/&amp;/g, '&');
  assert.match(decoded, /\/static\/app\.css\?v=(?:[0-9a-f]{10}|clipt=1)(?:&|")/, 'index.html 的 app.css 版本参数必须为 10 位内容哈希或 clipt=1');
  assert.match(decoded, /\/static\/app\.js\?v=(?:[0-9a-f]{10}|clipt=1)(?:&|")/, 'index.html 的 app.js 版本参数必须为 10 位内容哈希或 clipt=1');

  // 概览抽屉中的 CLI 诊断入口。
  assert.match(html, /data-drawer-tool="cli-diag"/, 'index.html 缺少 data-drawer-tool="cli-diag"');

  // 编译产物必须能通过语法解析（不执行，只做编译期检查）。
  assert.doesNotThrow(() => new vm.Script(appSrc, { filename: 'static/app.js' }), 'static/app.js 存在语法错误');

  // 前端编译产物必须包含本次新增的 DOM 契约标记。
  for (const marker of [
    'data-cli-diag',
    'data-diag-filter',
    'data-translate-think',
    'data-switch-next-acct',
    'data-hud-capsule',
    'auto_translate_thinking',
    'turn_heartbeat',
    'cli-diag',
  ]) {
    assert.ok(appSrc.includes(marker), `static/app.js 缺少 ${marker} 渲染/事件契约`);
  }
  console.log('静态契约：内容哈希版本、cli-diag 入口、编译产物语法与新增标记全部通过');
}

// ─────────────────────────────────────────────────────────────────────────────
// 第 2 部分所需的真实后端夹具：真实路由 + 临时 SQLite，禁用引擎探测与出口探测。
// ─────────────────────────────────────────────────────────────────────────────
const fixture = String.raw`
import json, socket, time
import uvicorn
from modules import http_routes, cli_powertools
from modules.cli_runners import ThreadRunManager
from modules.config import APP_ROOT, DB_PATH, WORKSPACES_ROOT
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.pc_bridge import PCBridgeManager

ENGINE = 'codex'
MODEL = 'gpt-5.4'
WINDOW = 2000000

DB_PATH.parent.mkdir(parents=True, exist_ok=True)
db = HubDatabase(DB_PATH)
exits = LocalExitProxyRouter(host='127.0.0.1', port=0)
runner = ThreadRunManager(db=db, exit_router=exits)
bridge = PCBridgeManager(db=db, runner=runner)

# 不启动真实引擎扫描、出口探测或网络查询。
async def engines(**kwargs):
    return [{'id': 'codex', 'name': 'Codex', 'logged_in': True, 'models': ['gpt-5.4'],
             'default_model': 'gpt-5.4', 'auth_detail': '已登录'}]
async def exits_status(**kwargs):
    return [{'id': 'residential', 'name': '美国 AT&T 家宽', 'short_name': 'AT&T 家宽',
             'active': True, 'ok': True, 'probe': {'ok': True}}]
async def whois(*args, **kwargs):
    return {}
runner.inspect_engines_status = engines
exits.list_exits_with_status = exits_status
http_routes.TailscaleWhoisCache.lookup = whois

# 固定 2,000,000 token 窗口，验证底栏百分比保留一位小数的精度。
_original_catalog = http_routes.context_catalog
def catalog(db_):
    data = _original_catalog(db_)
    data.setdefault('models', {}).setdefault(ENGINE, {})[MODEL] = {'tokens': WINDOW, 'source': 'reported'}
    return data
http_routes.context_catalog = catalog

# 翻译外呼桩：只验证前端交互，不真正访问外部翻译服务。
async def translate(text, **kwargs):
    return {'ok': True, 'translated': '这是与英文思考对照的中文译文。', 'already_zh': False, 'cached': False}
cli_powertools.translate_thinking_text = translate

workspace = WORKSPACES_ROOT / 'cli-hud'
workspace.mkdir(parents=True, exist_ok=True)
db.set_setting('custom_workspaces', [{'name': 'CLI 监控验收', 'path': str(workspace)}])

thread = db.create_thread(title='CLI 逐跳监控验收会话', workspace_dir=str(workspace),
                          preferred_engine=ENGINE, preferred_model=MODEL)
tid = thread['id']

def add_message(role, content='', **kw):
    cols = ['thread_id', 'role', 'content', 'engine', 'model', 'thinking', 'tool_events_json',
            'status', 'error_text', 'duration_ms', 'input_tokens', 'cached_tokens', 'output_tokens',
            'context_window', 'stage_metrics_json', 'created_at']
    vals = [
        tid, role, content, kw.get('engine', ENGINE), kw.get('model', MODEL),
        kw.get('thinking', ''), json.dumps(kw.get('tool_events', []), ensure_ascii=False),
        kw.get('status', 'done'), kw.get('error_text', ''), int(kw.get('duration_ms', 0)),
        int(kw.get('input_tokens', 0)), int(kw.get('cached_tokens', 0)), int(kw.get('output_tokens', 0)),
        int(kw.get('context_window', 0)), json.dumps(kw.get('stage_metrics', {}), ensure_ascii=False),
        time.time(),
    ]
    with db._connect() as con:
        cur = con.execute('INSERT INTO messages (' + ','.join(cols) + ') VALUES (' + ','.join('?' * len(cols)) + ')', vals)
        return cur.lastrowid

# 第 1 轮：单步超大输入，命中「窗口高水位」异常，并为后续轮次提供较小的对比基线。
add_message('user', '请汇总本轮多步逐跳调用、缓存与异常情况。')
m2 = add_message(
    'assistant', content='第一轮完成，已生成基线用量。',
    stage_metrics={'api_steps': [
        {'input_tokens': 1600000, 'cached_tokens': 1450000, 'output_tokens': 800, 'duration_ms': 4000, 'ttft_ms': 900},
    ], 'ttft_ms': 900},
    input_tokens=1600000, cached_tokens=1450000, output_tokens=800,
    context_window=WINDOW, duration_ms=4000,
)

# 第 2 轮：多步 api_steps 覆盖缓存骤降、上下文暴涨、慢首字、低吞吐、慢工具与工具报错。
add_message('user', '继续排查缓存骤降、慢首字与 429 限流。')
m4 = add_message(
    'assistant', content='第二轮完成：定位到缓存骤降与慢首字。',
    thinking=('I need to inspect the cache behaviour across multiple API steps. The previous request reported '
              'a high cache hit ratio, but this new step dropped sharply, which suggests the cache key changed. '
              'I will also check the tool execution time because the log tail command was slow and failed.'),
    tool_events=[{'name': 'shell', 'title': 'Shell: tail -n 40 api.log', 'detail': 'tail -n 40 api.log',
                  'output': '[exit=1] log tail failed', 'duration_ms': 20000, 'status': 'error'}],
    stage_metrics={'api_steps': [
        {'input_tokens': 120000, 'cached_tokens': 95000, 'output_tokens': 900, 'duration_ms': 3500, 'ttft_ms': 900},
        {'input_tokens': 180000, 'cached_tokens': 30000, 'output_tokens': 400, 'duration_ms': 40000, 'ttft_ms': 800},
        {'input_tokens': 246000, 'cached_tokens': 200000, 'output_tokens': 1500, 'duration_ms': 5200, 'ttft_ms': 23000},
    ], 'ttft_ms': 23000},
    input_tokens=246000, cached_tokens=200000, output_tokens=1500,
    context_window=WINDOW, duration_ms=51700,
)

# 第 3 轮：429 错误消息，触发「配额或接口异常」与切备用号按钮。
add_message('user', '请切换到备用账号再试一次。')
m6 = add_message(
    'assistant', content='', status='error',
    error_text=('HTTP 429 Too Many Requests: RESOURCE_EXHAUSTED. The current account quota is exhausted; '
                'please retry later or switch account.'),
    stage_metrics={'api_steps': [
        {'input_tokens': 250000, 'cached_tokens': 240000, 'output_tokens': 0, 'duration_ms': 1200},
    ], 'usage_source': 'reported'},
    input_tokens=250000, cached_tokens=240000, output_tokens=0,
    context_window=WINDOW, duration_ms=1200,
)

app = http_routes.build_api_app(db, exits, runner, pc_bridge=bridge)

# 仅测试使用：把逐跳事件广播到该线程的 WebSocket 订阅者，模拟流式心跳/更新。
@app.post('/__fixture/broadcast')
async def fixture_broadcast(body: dict):
    runner._broadcast(str(body.get('thread_id') or ''), body.get('event') or {})
    return {'ok': True}

listener = socket.socket()
listener.bind(('127.0.0.1', 0))
(APP_ROOT / 'address.json').write_text(json.dumps({
    'port': listener.getsockname()[1], 'tid': tid,
    'ids': {'thread': tid, 'm2': m2, 'm4': m4, 'm6': m6},
}))
try:
    uvicorn.Server(uvicorn.Config(app, log_level='warning', lifespan='off', proxy_headers=False)).run(sockets=[listener])
finally:
    listener.close()
    db.close()
`;

// ─────────────────────────────────────────────────────────────────────────────
// 进程与 CDP 基础工具
// ─────────────────────────────────────────────────────────────────────────────
async function until(probe, label, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const ok = await probe();
    if (ok) return ok;
    await delay(45);
  } while (Date.now() < end);
  throw new Error(`等待超时：${label}`);
}

function start(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, ...options });
  child.diag = '';
  child.stderr?.on('data', (buffer) => { child.diag = (child.diag + buffer).slice(-16000); });
  child.on('error', (error) => { child.diag += error.message; });
  child.done = new Promise((resolve) => child.once('close', resolve));
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const group = child.isBrowser ? -child.pid : child.pid;
  const signal = (name) => { try { process.kill(group, name); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
  signal('SIGTERM');
  await Promise.race([child.done, delay(2500, null, { ref: false })]);
  if (child.isBrowser || (child.exitCode === null && child.signalCode === null)) signal('SIGKILL');
  await child.done;
}

function cdp(socketUrl) {
  let seq = 0;
  const pending = new Map();
  const events = new Map();
  const ws = new WebSocket(socketUrl);
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    const task = pending.get(msg.id);
    if (task) {
      pending.delete(msg.id);
      clearTimeout(task.timer);
      if (msg.error) task.reject(Error(msg.error.message));
      else task.resolve(msg.result);
    } else {
      for (const handler of events.get(msg.method) || []) handler(msg.params, msg.sessionId);
    }
  });
  ws.addEventListener('close', () => {
    for (const task of pending.values()) { clearTimeout(task.timer); task.reject(Error('DevTools 已断开')); }
    pending.clear();
  });
  return {
    ready,
    close: () => ws.close(),
    on(method, handler) { events.set(method, [...(events.get(method) || []), handler]); },
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`DevTools 超时：${method}`)); }, 10000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 单视口真机点按
// ─────────────────────────────────────────────────────────────────────────────
async function checkViewport(dev, config, address) {
  const { width, height, theme, touch } = config;
  const { port, tid, ids } = address;
  const origin = `http://127.0.0.1:${port}`;
  const label = `${width}×${height} ${theme === 'dark' ? '深色' : '浅色'}`;

  const { browserContextId } = await dev.send('Target.createBrowserContext');
  try {
    const { targetId } = await dev.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await dev.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, payload = {}) => dev.send(method, payload, sessionId);

    const errors = [];          // 未捕获异常（pageerror）
    const serverErrors = [];    // 5xx 响应
    const switchCalls = [];     // 切备用号请求状态
    dev.on('Runtime.exceptionThrown', (e, s) => {
      if (s !== sessionId) return;
      errors.push(e.exceptionDetails.exception?.description || e.exceptionDetails.text);
    });
    dev.on('Network.responseReceived', (e, s) => {
      if (s !== sessionId) return;
      if (e.response.url.startsWith(origin + '/api/') && e.response.status >= 500) {
        serverErrors.push([e.response.status, e.response.url]);
      }
      if (/\/api\/engine-accounts\/[^/]+\/switch-next$/.test(e.response.url)) {
        switchCalls.push(e.response.status);
      }
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch });
    await send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('tailai_theme', ${JSON.stringify(theme)}); try { localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() })); } catch (_) {}`,
    });

    const ev = async (fn, ...args) => {
      const expression = typeof fn === 'function'
        ? `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(',')})`
        : fn;
      const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (out.exceptionDetails) throw Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
      return out.result.value;
    };
    const query = (selector, body) => ev(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return ${body};})()`);
    const text = (selector) => query(selector, 'el?.textContent.trim()');
    const attr = (selector, key) => query(selector, `el?.getAttribute(${JSON.stringify(key)})`);
    const count = (selector) => ev((s) => document.querySelectorAll(s).length, selector);
    const visible = (selector) => query(selector, 'Boolean(el?.getClientRects().length && el.getBoundingClientRect().width && el.getBoundingClientRect().height)');
    const waitVisible = (selector) => until(() => visible(selector), selector);
    // 窄屏侧栏是滑出抽屉，必须等过渡结束再做命中与溢出审计，避免瞬态遮挡误判。
    async function waitSidebarSettled(open) {
      if (width > 860) return;
      await until(() => query('#sidebar', `(()=>{const r=el.getBoundingClientRect();
        return ${open ? 'r.left >= -0.5 && r.right <= innerWidth + 0.5' : 'r.right <= 0.5'};})()`),
        open ? '侧栏展开完成' : '侧栏收起完成');
    }

    async function click(selector) {
      const hit = () => query(selector, `(()=>{if(!el||el.disabled||!el.getClientRects().length)return null;
        const measure=()=>{const r=el.getBoundingClientRect();
          const x=Math.min(innerWidth-1,Math.max(0,r.x+r.width/2));
          const y=Math.min(innerHeight-1,Math.max(0,r.y+r.height/2));
          return {x,y};};
        el.scrollIntoView({block:'nearest',inline:'nearest'});
        let point=measure();
        // 底部固定输入区可能遮住紧贴视口底边的按钮，改滚到视口中央再命中。
        if(!el.contains(document.elementFromPoint(point.x,point.y))){
          el.scrollIntoView({block:'center',inline:'nearest'});
          point=measure();
        }
        return el.contains(document.elementFromPoint(point.x,point.y))?point:null;})()`);
      const point = await until(async () => {
        const first = await hit();
        if (!first) return null;
        await delay(40);
        const stable = await hit();
        return stable && Math.abs(stable.x - first.x) < 0.2 && Math.abs(stable.y - first.y) < 0.2 ? stable : null;
      }, `可点击 ${selector}`);
      const { x, y } = point;
      if (touch) {
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      }
    }

    // 0px 横向溢出、输入字号 >=16px、关键按钮中心点无遮挡。
    async function audit(label, selectors) {
      const result = await ev(async (sels) => {
        const problems = [];
        const w = innerWidth, h = innerHeight;
        const rootEl = document.documentElement;
        if (rootEl.scrollWidth > rootEl.clientWidth) {
          problems.push(`根页面横向溢出 ${rootEl.scrollWidth}>${rootEl.clientWidth}`);
        }
        // 主对话输入框必须 >=16px，避免 iOS 聚焦自动放大；仅检查 textarea，
        // 不误判既有的桌面端自定义渠道表单（其 13.5px 字号为历史设计值）。
        for (const input of document.querySelectorAll('textarea')) {
          const rect = input.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          const size = parseFloat(getComputedStyle(input).fontSize) || 0;
          if (size < 16) problems.push(`输入字号不足 16px：${input.id || input.className || input.tagName} ${size}px`);
        }
        const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        for (const selector of sels) {
          for (const el of document.querySelectorAll(selector)) {
            if (!el.getClientRects().length) continue;
            el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            await nextFrame();
            const rect = el.getBoundingClientRect();
            if (!rect.width || !rect.height) continue;
            if (rect.bottom < 1 || rect.top > h - 1) continue;
            const cx = Math.min(w - 1, Math.max(0, rect.left + rect.width / 2));
            const cy = Math.min(h - 1, Math.max(0, rect.top + rect.height / 2));
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || !(el === hit || el.contains(hit))) {
              problems.push(`按钮被遮挡 ${selector} → ${hit ? (hit.id || hit.className || hit.tagName) : '视口外'}`);
            }
          }
        }
        return { w, h, problems };
      }, selectors);
      assert.equal(result.w, width, label);
      assert.equal(result.h, height, label);
      assert.deepEqual(result.problems, [], label);
    }

    const sendStream = (event) => ev(
      `fetch('/__fixture/broadcast',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify({ thread_id: tid, event })})}).then(r=>r.json())`
    );
    async function closeSheetIfOpen() {
      if (await visible('#sheetOverlay')) {
        await click('#sheetCloseBtn');
        await until(async () => !(await visible('#sheetOverlay')), '关闭弹窗');
      }
    }

    // 打开页面并选中预置会话。
    await send('Page.navigate', { url: origin + '/' });
    if (width <= 860) {
      const expanded = await attr('#toggleSidebarBtn', 'aria-expanded');
      if (expanded !== 'true') await click('#toggleSidebarBtn');
      await waitSidebarSettled(true);
    }
    await waitVisible(`[data-tid="${tid}"]`);
    await click(`[data-tid="${tid}"]`);
    await waitSidebarSettled(false);
    await until(async () => (await text('#chatStream') || '').includes('缓存骤降'), '会话消息渲染', 13000);
    assert.equal(await ev(() => document.documentElement.dataset.theme), theme, '主题未生效');
    if (touch) assert.equal(await ev(() => matchMedia('(pointer:coarse)').matches), true, '触屏视口未启用 coarse 指针');

    // 底栏上下文胶囊：一位小数百分比 + 增量 + 缓存率。
    await until(() => visible('#contextChipBtn'), '上下文胶囊可见');
    await until(async () => /\d+\.\d%/.test(await text('#contextChipText') || ''), '上下文百分比一位小数');
    await until(async () => {
      const extra = await text('#contextChipExtra') || '';
      return extra.includes('+') && extra.includes('缓');
    }, '底栏增量与缓存率');
    assert.equal(await visible('#speedChip'), false, '无流式时不应显示速度胶囊');
    await audit('初始会话', ['#contextChipBtn', '#promptInput']);

    // 流式 turn_update / turn_heartbeat：上下文胶囊与速度胶囊实时刷新。
    const beforeChip = await text('#contextChipText');
    const updateEvent = {
      type: 'turn_update', thread_id: tid, message_id: ids.m6,
      telemetry: {
        last_api_step: { input_tokens: 260000, cached_tokens: 250000, output_tokens: 600, duration_ms: 900, exact_usage: true },
        prev_api_step_input: 250000,
        estimated_body_tps: 48.6,
        elapsed_ms: 1800,
        current_phase: 'answer',
        stage_metrics: { input_tokens: 260000, cached_tokens: 250000, output_tokens: 600, estimated_body_tps: 48.6, current_phase: 'answer' },
      },
    };
    for (let i = 0; i < 24; i += 1) {
      await sendStream(updateEvent);
      await delay(120);
      if ((await text('#contextChipText')) !== beforeChip) break;
    }
    await until(async () => (await text('#contextChipText')) !== beforeChip, '上下文胶囊随 turn_update 刷新', 6000);
    await until(() => visible('#speedChip'), '速度胶囊显示实时阶段秒表', 5000);
    const speedBefore = await text('#speedChip');
    assert.match(speedBefore || '', /tok\/s/, '速度胶囊应显示生成速率');
    assert.match(speedBefore || '', /\d+s/, '速度胶囊应显示实时阶段秒数');

    const heartbeatEvent = {
      type: 'turn_heartbeat', thread_id: tid, message_id: ids.m6,
      telemetry: {
        last_api_step: { input_tokens: 262000, cached_tokens: 251000, output_tokens: 900, duration_ms: 1100, exact_usage: true },
        prev_api_step_input: 260000,
        estimated_body_tps: 52.4,
        elapsed_ms: 3200,
        current_phase: 'answer',
        stage_metrics: { input_tokens: 262000, cached_tokens: 251000, output_tokens: 900, estimated_body_tps: 52.4, current_phase: 'answer' },
      },
    };
    for (let i = 0; i < 24; i += 1) {
      await sendStream(heartbeatEvent);
      await delay(120);
      if ((await text('#speedChip')) !== speedBefore) break;
    }
    await until(async () => (await text('#speedChip')) !== speedBefore, '速度胶囊随心跳刷新', 6000);
    assert.match(await text('#speedChip') || '', /52\.4/, '心跳后应显示新的实时速率');
    await audit('流式更新后', ['#contextChipBtn', '#speedChip', '#promptInput']);

    // 上下文气泡不再承载操作按钮，CLI 诊断统一从速度统计浮层进入。
    await click('#contextChipBtn');
    await waitVisible('#contextPopover');
    assert.equal(await visible('#contextPopover [data-cli-diag]'), false, '上下文气泡不应包含 CLI 诊断入口');
    assert.equal(await visible('#contextPopover [data-ctx-compact]'), false, '上下文气泡不应包含压缩按钮');
    await audit('上下文气泡', ['#contextChipBtn']);

    await click('#speedChip');
    await waitVisible('#statsPopover');
    assert.ok(await visible('#statsPopover [data-cli-diag]'), '速度统计气泡缺少 CLI 诊断入口');
    await click('#statsPopover [data-cli-diag]');
    await waitVisible('#sheetOverlay');
    await until(() => visible('[data-diag-filter="all"]'), '逐跳筛选胶囊', 9000);
    await until(async () => (await count('#cliDiagStepsBody tr')) > 0, '逐跳明细行');
    const allRows = await count('#cliDiagStepsBody tr');
    assert.ok(allRows >= 5, `逐跳明细应包含多步记录，实际 ${allRows}`);
    assert.match(await text('[data-diag-filter="cache_drop"]') || '', /缓存骤降/, '筛选胶囊缺少缓存骤降项');
    await click('[data-diag-filter="cache_drop"]');
    await until(async () => (await attr('[data-diag-filter="cache_drop"]', 'aria-pressed')) === 'true', '筛选胶囊激活');
    await until(async () => (await count('#cliDiagStepsBody tr')) < allRows, '筛选后行数下降');
    assert.match(await text('#cliDiagVisibleCount') || '', /^1 \/ \d+ 步$/, '筛选后可见步数应为 1');
    assert.match(await text('#cliDiagStepsBody') || '', /缓存骤降/, '筛选后仍应展示命中异常');
    await audit('CLI 诊断弹窗', ['[data-diag-filter]', '[data-diag-refresh]', '#sheetCloseBtn']);
    await click('[data-diag-filter="all"]');
    await until(async () => (await count('#cliDiagStepsBody tr')) === allRows, '恢复全部步骤');
    await closeSheetIfOpen();

    // 展开思考折叠块 -> 译文按钮存在且点击不会误关 details。
    const thinkItem = '.trace-item.is-thinking';
    await waitVisible(thinkItem);
    assert.equal(await query(thinkItem, 'Boolean(el.open)'), false, '思考折叠块默认应收起');
    await click(`${thinkItem} > summary`);
    await until(() => query(thinkItem, 'Boolean(el.open)'), '展开思考折叠块');
    await waitVisible('[data-translate-think]');
    await click('[data-translate-think]');
    await until(() => query(thinkItem, 'Boolean(el.open)'), '译文按钮不应关闭思考折叠块', 5000);
    await until(async () => (await count('.think-translation-box')) > 0 || /收起译文|显示中文译文/.test(await text('[data-translate-think]') || ''), '思考译文已渲染', 6000);
    assert.equal(await query(thinkItem, 'Boolean(el.open)'), true, '点击译文后思考折叠块必须保持展开');
    await audit('思考译文', ['.trace-item.is-thinking [data-translate-think]']);

    // 429 错误卡片 -> 切备用号按钮。
    await waitVisible('[data-switch-next-acct]');
    await click('[data-switch-next-acct]');
    await until(() => switchCalls.length > 0, '切备用号请求', 7000);
    assert.equal(switchCalls[0], 200, '切备用号接口应返回 200');
    await waitVisible('#sheetOverlay');
    await until(async () => (await attr('#settingsPane', 'data-tab')) === 'auth', '切号后打开账号设置', 7000);
    await audit('切号提示与账号设置', ['#sheetCloseBtn', '[data-settings-tab="auth"]']);
    await closeSheetIfOpen();

    // 设置 -> 通用与外观：底栏胶囊多选与思考自动翻译开关。
    // 窄屏侧栏是滑出式，必须依据 aria-expanded 真正展开后再点设置入口。
    if ((await attr('#toggleSidebarBtn', 'aria-expanded')) !== 'true') {
      await click('#toggleSidebarBtn');
      await until(async () => (await attr('#toggleSidebarBtn', 'aria-expanded')) === 'true', '展开侧栏设置入口');
    }
    await waitSidebarSettled(true);
    await click('#sideSettingsBtn');
    await waitVisible('#settingsPane');
    await click('[data-settings-tab="general"]');
    await until(async () => (await attr('#settingsPane', 'data-tab')) === 'general', '通用与外观页签');
    if (!(await query('#advancedContextFold', 'el?.open === true'))) {
      await click('#advancedContextFold > summary');
      await until(() => query('#advancedContextFold', 'el?.open === true'), '展开高级上下文与翻译配置');
    }
    const capsules = await ev(() => [...document.querySelectorAll('[data-hud-capsule]')].map((el) => el.dataset.hudCapsule));
    assert.deepEqual(capsules, ['context', 'delta', 'cache', 'speed', 'phase'], '底栏监控胶囊按钮不全');
    assert.equal(await attr('[data-hud-capsule="cache"]', 'aria-pressed'), 'true', '缓存胶囊默认应启用');
    await click('[data-hud-capsule="cache"]');
    await until(async () => (await attr('[data-hud-capsule="cache"]', 'aria-pressed')) === 'false', '关闭缓存胶囊');
    assert.equal(await attr('[data-pref-toggle="auto_translate_thinking"]', 'aria-checked'), 'false', '自动翻译默认应关闭');
    await click('[data-pref-toggle="auto_translate_thinking"]');
    await until(async () => (await attr('[data-pref-toggle="auto_translate_thinking"]', 'aria-checked')) === 'true', '开启自动翻译');
    await click('[data-pref-toggle="auto_translate_thinking"]');
    await until(async () => (await attr('[data-pref-toggle="auto_translate_thinking"]', 'aria-checked')) === 'false', '关闭自动翻译');
    await audit('设置通用与外观', ['[data-hud-capsule]', '[data-pref-toggle="auto_translate_thinking"]']);
    await closeSheetIfOpen();

    assert.deepEqual(errors, [], `${label}: 页面未捕获异常`);
    assert.deepEqual(serverErrors, [], `${label}: 不应出现 5xx 响应`);
    console.log(`${width}×${height} ${theme === 'dark' ? '深色' : '浅色'}：底栏 HUD、CLI 诊断筛选、思考译文、429 切号与设置切换全部通过`);
  } finally {
    await dev.send('Target.disposeBrowserContext', { browserContextId });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 启动 Chromium，并逐视口拉起独立后端实例
// ─────────────────────────────────────────────────────────────────────────────
async function runBrowserMatrix() {
  assert.ok(fs.existsSync(chromium), '/tmp/chromium 是该专项的必检项');
  assert.ok(fs.existsSync(path.join(root, '.venv/bin/python')), '缺少 .venv/bin/python');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-cli-hud-ui-'));
  let chrome = null;
  let dev = null;
  try {
    const profile = path.join(tempRoot, 'chrome');
    fs.mkdirSync(profile);
    chrome = start(chromium, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    chrome.isBrowser = true;

    const debugFile = path.join(profile, 'DevToolsActivePort');
    const [debugPort, debugSocket] = (await until(
      () => fs.existsSync(debugFile) && fs.readFileSync(debugFile, 'utf8'),
      'Chromium DevTools 端口'
    )).trim().split('\n');
    dev = cdp(`ws://127.0.0.1:${debugPort}${debugSocket}`);
    await dev.ready;

    // 5 组三端视口：桌面浅/深、iPad 横/竖屏、手机与 320 小屏。
    const viewports = [
      [1440, 900, 'light', false],
      [1440, 900, 'dark', false],
      [1024, 768, 'light', true],
      [820, 1180, 'light', true],
      [390, 844, 'light', true],
      [320, 640, 'light', true],
    ];

    for (const [width, height, theme, touch] of viewports) {
      const isolated = fs.mkdtempSync(path.join(tempRoot, 'service-'));
      fs.symlinkSync(path.join(root, 'static'), path.join(isolated, 'static'), 'dir');
      fs.mkdirSync(path.join(isolated, 'home'), { recursive: true });
      const env = {
        ...process.env,
        HUB_APP_ROOT: isolated,
        HUB_RUNTIME_DIR: path.join(isolated, 'runtime'),
        HUB_SLOT: 'single',
        PYTHONDONTWRITEBYTECODE: '1',
      };
      delete env.TAILAI_ENGINE_ACCOUNTS;
      delete env.HUB_INSTANCE_ID;

      const service = start(path.join(root, '.venv/bin/python'), ['-c', fixture], {
        env, stdio: ['ignore', 'ignore', 'pipe'],
      });
      try {
        const addressFile = path.join(isolated, 'address.json');
        const address = JSON.parse(await until(
          () => fs.existsSync(addressFile) && fs.readFileSync(addressFile, 'utf8'),
          '隔离服务地址文件'
        ));
        await until(async () => {
          try { return (await fetch(`http://127.0.0.1:${address.port}/api/health`)).ok; } catch { return false; }
        }, '隔离服务健康检查', 12000);
        await checkViewport(dev, { width, height, theme, touch }, address);
      } catch (error) {
        throw new Error(`${width}×${height} ${theme}：${error.stack}\n--- 服务日志 ---\n${service.diag}`, { cause: error });
      } finally {
        await stop(service);
        fs.rmSync(isolated, { recursive: true, force: true });
      }
    }
  } finally {
    dev?.close();
    await stop(chrome);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

staticContracts();
runBrowserMatrix().catch((error) => { console.error(error); process.exitCode = 1; });
