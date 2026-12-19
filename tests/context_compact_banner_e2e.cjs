'use strict';
// 精准上下文高占用提示条的浏览器真机验收。
// 通过临时 SQLite + 真实 http_routes + 无头 Chromium CDP，逐视口检查提示条渲染、
// 几何布局、上下文弹窗与「关闭 / 执行 compact」两个交互，不触碰线上服务与真实引擎。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const shotDir = process.env.CTX_BANNER_SHOT_DIR ? path.resolve(process.env.CTX_BANNER_SHOT_DIR) : '';

// ─────────────────────────────────────────────────────────────────────────────
// 后端夹具：临时 SQLite + 真实 build_api_app，屏蔽引擎、出口、Whois 与 compact 外呼。
// ─────────────────────────────────────────────────────────────────────────────
const fixture = String.raw`
import json, socket, time
import uvicorn
from modules import http_routes, slash_commands
from modules.cli_runners import ThreadRunManager
from modules.config import APP_ROOT, DB_PATH, WORKSPACES_ROOT
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.pc_bridge import PCBridgeManager

ENGINE = 'codex'
MODEL = 'gpt-5.4'
WINDOW = 272000

APP_ROOT.mkdir(parents=True, exist_ok=True)
DB_PATH.parent.mkdir(parents=True, exist_ok=True)
db = HubDatabase(DB_PATH)
exits = LocalExitProxyRouter(host='127.0.0.1', port=0)
runner = ThreadRunManager(db=db, exit_router=exits)
bridge = PCBridgeManager(db=db, runner=runner)

# 固定引擎与出口状态，避免真实扫描、探测与外网请求。
async def engines(**kwargs):
    return [{'id': ENGINE, 'name': 'Codex', 'logged_in': True, 'models': [MODEL],
             'default_model': MODEL, 'auth_detail': '已登录'}]

async def exits_status(**kwargs):
    return [{'id': 'residential', 'name': '美国 AT&T 家宽', 'short_name': 'AT&T 家宽',
             'active': True, 'ok': True, 'probe': {'ok': True}}]

async def whois(*args, **kwargs):
    return {}

runner.inspect_engines_status = engines
exits.list_exits_with_status = exits_status
http_routes.TailscaleWhoisCache.lookup = whois

# 固定 272,000 token 窗口，让 78.0% / 88.5% / 96.2% 三个水位可被前端精确计算。
_original_catalog = http_routes.context_catalog
def catalog(db_):
    data = _original_catalog(db_)
    data.setdefault('models', {}).setdefault(ENGINE, {})[MODEL] = {'tokens': WINDOW, 'source': 'reported'}
    return data
http_routes.context_catalog = catalog

# compact 桩同时兼容同步返回与 await 两种调用方式，避免依赖真实 CLI 模型压缩。
class _CompactResult(dict):
    def __await__(self):
        async def _same():
            return self
        return _same().__await__()

def fake_compact(*args, **kwargs):
    return _CompactResult({
        'ok': True,
        'mode': 'native',
        'message': '上下文压缩已完成',
        'compaction_status': {
            'source': 'native_transcript',
            'mode': 'native',
            'engine': ENGINE,
            'compact_count': 1,
            'compacted_turns': 1,
            'refreshed_after_compact': False,
        },
    })

slash_commands.compact = fake_compact

workspace = WORKSPACES_ROOT / 'ctx-banner'
workspace.mkdir(parents=True, exist_ok=True)
db.set_setting('custom_workspaces', [{'name': '上下文提示条验收', 'path': str(workspace)}])

def add_message(tid, role, content='', **kw):
    cols = ['thread_id', 'role', 'content', 'engine', 'model', 'thinking', 'tool_events_json',
            'status', 'error_text', 'duration_ms', 'input_tokens', 'cached_tokens', 'output_tokens',
            'context_window', 'stage_metrics_json', 'created_at']
    vals = [
        tid, role, content, kw.get('engine', ENGINE), kw.get('model', MODEL),
        kw.get('thinking', ''), json.dumps(kw.get('tool_events', []), ensure_ascii=False),
        kw.get('status', 'done'), kw.get('error_text', ''), int(kw.get('duration_ms', 0)),
        int(kw.get('input_tokens', 0)), int(kw.get('cached_tokens', 0)), int(kw.get('output_tokens', 0)),
        int(kw.get('context_window', 0)), json.dumps(kw.get('stage_metrics', {}), ensure_ascii=False),
        time.time() + float(kw.get('offset', 0)),
    ]
    with db._connect() as con:
        cur = con.execute('INSERT INTO messages (' + ','.join(cols) + ') VALUES (' + ','.join('?' * len(cols)) + ')', vals)
        return cur.lastrowid

def seed_thread(title, user_text, reply_text, tokens, cached, output):
    thread = db.create_thread(title=title, workspace_dir=str(workspace),
                              preferred_engine=ENGINE, preferred_model=MODEL)
    tid = thread['id']
    add_message(tid, 'user', user_text, offset=0)
    step = {
        'input_tokens': tokens,
        'cached_tokens': cached,
        'output_tokens': output,
        'duration_ms': 2200,
        'ttft_ms': 700,
        'exact_usage': True,
        'usage_source': 'reported',
    }
    stage = {
        'api_steps': [step],
        'input_tokens': tokens,
        'cached_tokens': cached,
        'output_tokens': output,
        'context_window': WINDOW,
        'exact_usage': True,
        'usage_source': 'reported',
        'last_api_step': step,
        'ttft_ms': 700,
    }
    add_message(tid, 'assistant', reply_text,
                stage_metrics=stage,
                input_tokens=tokens, cached_tokens=cached, output_tokens=output,
                context_window=WINDOW, duration_ms=2200, offset=0.02)
    return tid

# 三个云端会话分别覆盖安全、危险、临界三个精确用量水位。
# 前端 verifiedUsed = step.input_tokens + step.output_tokens，入参需让两者之和严格等于目标值。
t_low = seed_thread('低占用验收', '请确认当前会话上下文占用。',
                    '低占用会话已就绪，提示条保持隐藏。', 211360, 180000, 800)
t_danger = seed_thread('高占用验收', '请检查接近上限时的提示条。',
                       '接近上下文上限，请留意压缩提示。', 239520, 200000, 1200)
t_critical = seed_thread('临界占用验收', '请检查临界占用时的提示条。',
                         '上下文即将占满，请立即执行压缩。', 260064, 220000, 1600)

app = http_routes.build_api_app(db, exits, runner, pc_bridge=bridge)

listener = socket.socket()
listener.bind(('127.0.0.1', 0))
(APP_ROOT / 'address.json').write_text(json.dumps({
    'port': listener.getsockname()[1],
    'ids': {'low': t_low, 'danger': t_danger, 'critical': t_critical},
}, ensure_ascii=False))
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

// 两个矩形是否真实交叠（留 2px 贴边容差，避免亚像素误判）。
function overlaps(a, b) {
  const gap = 2;
  return a.left < b.right - gap && b.left < a.right - gap && a.top < b.bottom - gap && b.top < a.bottom - gap;
}

// ─────────────────────────────────────────────────────────────────────────────
// 单视口真机点按与断言
// ─────────────────────────────────────────────────────────────────────────────
async function checkViewport(dev, config, address) {
  const { width, height, theme, touch, critical } = config;
  const { port, ids } = address;
  const origin = `http://127.0.0.1:${port}`;
  const compactEndpoint = `${origin}/api/threads/${ids.danger}/compact`;
  const label = `${width}×${height} ${theme === 'dark' ? '深色' : '浅色'}`;

  const { browserContextId } = await dev.send('Target.createBrowserContext');
  try {
    const { targetId } = await dev.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await dev.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, payload = {}) => dev.send(method, payload, sessionId);

    const consoleErrors = [];
    const pageErrors = [];
    const compactPosts = [];
    const compactResponses = [];
    dev.on('Runtime.consoleAPICalled', (event, session) => {
      if (session !== sessionId || event.type !== 'error') return;
      consoleErrors.push(event.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(' '));
    });
    dev.on('Runtime.exceptionThrown', (event, session) => {
      if (session !== sessionId) return;
      pageErrors.push(event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || '未知页面异常');
    });
    dev.on('Network.requestWillBeSent', (event, session) => {
      if (session !== sessionId) return;
      if (event.request.method === 'POST' && event.request.url.split('?')[0] === compactEndpoint) {
        compactPosts.push(event.request.url);
      }
    });
    dev.on('Network.responseReceived', (event, session) => {
      if (session !== sessionId) return;
      if (event.response.url.split('?')[0] === compactEndpoint) compactResponses.push(event.response.status);
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: touch });
    await send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: touch ? 5 : 1 });
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});`,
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
    const visible = (selector) => query(selector, 'Boolean(el?.getClientRects().length && el.getBoundingClientRect().width && el.getBoundingClientRect().height)');
    const waitVisible = (selector) => until(() => visible(selector), selector);
    const bannerHidden = () => ev(() => document.querySelector('#contextAlertBanner')?.hidden === true);

    // 窄屏侧栏是滑出抽屉，等过渡完成后再点击或审计，避免瞬态遮挡误判。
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

    async function setSidebar(open) {
      if (width > 860) return;
      const expanded = await attr('#toggleSidebarBtn', 'aria-expanded');
      if ((expanded === 'true') !== open) await click('#toggleSidebarBtn');
      await waitSidebarSettled(open);
    }

    async function selectThread(tid, marker) {
      await setSidebar(true);
      await waitVisible(`[data-tid="${tid}"]`);
      await click(`[data-tid="${tid}"]`);
      await setSidebar(false);
      await until(async () => (await text('#chatStream') || '').includes(marker), `会话渲染 ${marker}`, 15000);
    }

    async function bannerText() {
      return (await text('#contextAlertBanner') || '').replace(/\s+/g, ' ').trim();
    }

    async function screenshot(name) {
      if (!shotDir) return;
      fs.mkdirSync(shotDir, { recursive: true });
      const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.writeFileSync(path.join(shotDir, name), Buffer.from(shot.data, 'base64'));
    }

    // 提示条几何审计：0 横向溢出、与输入岛不重叠、两个按钮视口内且不互叠、输入字号 >=16px。
    async function auditLayout(stepLabel) {
      await delay(180);
      const data = await ev(() => {
        const rect = (selector) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          const box = el.getBoundingClientRect();
          return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
        };
        const input = document.querySelector('#promptInput');
        return {
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          scrollWidth: document.documentElement.scrollWidth,
          banner: rect('#contextAlertBanner'),
          island: rect('.composer-island'),
          compactBtn: rect('#contextAlertCompactBtn'),
          dismissBtn: rect('#contextAlertDismissBtn'),
          inputFontSize: input ? parseFloat(getComputedStyle(input).fontSize) || 0 : 0,
        };
      });
      assert.equal(data.viewportWidth, width, `${stepLabel}：视口宽度异常`);
      assert.equal(data.viewportHeight, height, `${stepLabel}：视口高度异常`);
      assert.ok(data.scrollWidth <= data.viewportWidth + 1,
        `${stepLabel}：页面横向溢出 ${data.scrollWidth}>${data.viewportWidth}`);
      assert.ok(data.banner, `${stepLabel}：缺少 #contextAlertBanner`);
      assert.ok(data.island, `${stepLabel}：缺少 .composer-island`);
      assert.ok(data.banner.bottom <= data.island.top + 2,
        `${stepLabel}：提示条与输入岛重叠 banner.bottom=${data.banner.bottom} island.top=${data.island.top}`);
      for (const [name, rect] of [['执行 compact 按钮', data.compactBtn], ['关闭按钮', data.dismissBtn]]) {
        assert.ok(rect && rect.width > 0 && rect.height > 0, `${stepLabel}：${name}不可见`);
        assert.ok(rect.left >= -1 && rect.top >= -1
          && rect.right <= data.viewportWidth + 1 && rect.bottom <= data.viewportHeight + 1,
          `${stepLabel}：${name}超出视口 ${JSON.stringify(rect)}`);
      }
      assert.equal(overlaps(data.compactBtn, data.dismissBtn), false, `${stepLabel}：两个提示条按钮互相重叠`);
      assert.ok(data.inputFontSize >= 16, `${stepLabel}：#promptInput 字号不足 16px（${data.inputFontSize}px）`);
    }

    // 底栏上下文弹窗：必须完整落在视口内，且中心与四角都不被其他元素遮挡。
    async function checkPopover(stepLabel) {
      await click('#contextChipBtn');
      await waitVisible('#contextPopover');
      await delay(160);
      const result = await ev(() => {
        const el = document.querySelector('#contextPopover');
        const r = el.getBoundingClientRect();
        const points = [
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + 6, r.top + 6],
          [r.right - 6, r.top + 6],
          [r.left + 6, r.bottom - 6],
          [r.right - 6, r.bottom - 6],
        ];
        let blocked = 0;
        for (const [x, y] of points) {
          if (x < 0 || y < 0 || x > innerWidth - 1 || y > innerHeight - 1) { blocked += 1; continue; }
          const hit = document.elementFromPoint(x, y);
          if (!hit || !(el === hit || el.contains(hit))) blocked += 1;
        }
        return {
          left: r.left, top: r.top, right: r.right, bottom: r.bottom,
          width: r.width, height: r.height,
          viewportWidth: innerWidth, viewportHeight: innerHeight, blocked,
        };
      });
      assert.ok(result.width > 0 && result.height > 0, `${stepLabel}：上下文弹窗尺寸异常`);
      assert.ok(result.left >= -1 && result.top >= -1
        && result.right <= result.viewportWidth + 1 && result.bottom <= result.viewportHeight + 1,
        `${stepLabel}：上下文弹窗超出视口 ${JSON.stringify(result)}`);
      assert.equal(result.blocked, 0, `${stepLabel}：上下文弹窗被遮挡`);
      // 再次点击胶囊收起弹窗；个别实现拦截了点击切换时用 Escape 兜底。
      await click('#contextChipBtn');
      try {
        await until(async () => !(await visible('#contextPopover')), '关闭上下文弹窗', 1500);
        return;
      } catch {}
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
      await until(async () => !(await visible('#contextPopover')), '关闭上下文弹窗', 1500);
    }

    // 打开页面并确认主题、触屏指针已按视口生效。
    await send('Page.navigate', { url: origin + '/' });
    await until(() => ev(() => Boolean(document.documentElement?.dataset?.theme)), '主题初始化');
    assert.equal(await ev(() => document.documentElement.dataset.theme), theme, '主题未生效');
    if (touch) assert.equal(await ev(() => matchMedia('(pointer:coarse)').matches), true, '触屏视口未启用 coarse 指针');
    await waitVisible('#promptInput');

    // 1）78.0% 安全水位：提示条必须存在但保持 hidden。
    await selectThread(ids.low, '低占用');
    await until(() => ev(() => Boolean(document.querySelector('#contextAlertBanner'))), '提示条节点挂载');
    await delay(700);
    assert.equal(await bannerHidden(), true, `${label}：78.0% 不应显示上下文提示条`);

    // 2）88.5% 危险水位：提示条可见、is-danger、百分比与精确 token 文案正确。
    await selectThread(ids.danger, '接近上下文上限');
    await waitVisible('#contextAlertBanner');
    assert.equal(await bannerHidden(), false, `${label}：88.5% 应显示上下文提示条`);
    assert.equal(await query('#contextAlertBanner', "el.classList.contains('is-danger') || Boolean(el.querySelector('.is-danger'))"), true,
      `${label}：88.5% 提示条缺少 is-danger`);
    const dangerText = await bannerText();
    assert.ok(dangerText.includes('88.5%'), `${label}：提示条缺少 88.5% 文案，实际「${dangerText}」`);
    assert.ok(dangerText.includes('240.7k / 272k'), `${label}：提示条缺少 240.7k / 272k 文案，实际「${dangerText}」`);
    await auditLayout(`${label} t_danger`);
    await screenshot(`context-banner-${width}x${height}-${theme}.png`);

    // 3）底栏上下文胶囊与弹窗：弹窗可见、完整在视口内且无遮挡，随后关闭。
    await checkPopover(`${label} t_danger`);

    // 4）关键视口追加 96.2% 临界水位：布局审计、关闭按钮、切回危险水位执行 compact。
    if (critical) {
      await selectThread(ids.critical, '上下文即将占满');
      await waitVisible('#contextAlertBanner');
      assert.equal(await query('#contextAlertBanner', "el.classList.contains('is-critical') || Boolean(el.querySelector('.is-critical'))"), true,
        `${label}：临界提示条缺少 is-critical`);
      const criticalText = await bannerText();
      assert.ok(criticalText.includes('96.2%'), `${label}：临界提示条缺少 96.2% 文案，实际「${criticalText}」`);
      assert.ok(criticalText.includes('上下文已达临界'), `${label}：临界提示条缺少「上下文已达临界」文案，实际「${criticalText}」`);
      assert.ok(criticalText.includes('建议立即执行 /compact'), `${label}：临界提示条缺少「建议立即执行 /compact」文案，实际「${criticalText}」`);
      await auditLayout(`${label} t_critical`);

      await click('#contextAlertDismissBtn');
      await until(bannerHidden, '关闭临界提示条', 1500);
      assert.equal(await bannerHidden(), true, `${label}：点击关闭后提示条应立即隐藏`);

      await selectThread(ids.danger, '接近上下文上限');
      await waitVisible('#contextAlertBanner');
      const postMark = compactPosts.length;
      const replyMark = compactResponses.length;
      await click('#contextAlertCompactBtn');
      await until(() => compactPosts.length > postMark, 'compact POST 发出', 10000);
      await until(() => compactResponses.length > replyMark, 'compact POST 完成', 10000);
      assert.equal(compactResponses[replyMark], 200, `${label}：compact 接口应返回 200`);
      await until(bannerHidden, '压缩完成后提示条隐藏', 5000);
      assert.equal(await bannerHidden(), true, `${label}：执行 compact 后提示条应立即隐藏`);
    }

    // 全程 console.error 与页面未捕获异常都必须为 0。
    assert.deepEqual(consoleErrors, [], `${label}：存在 console.error`);
    assert.deepEqual(pageErrors, [], `${label}：存在页面未捕获异常`);
    console.log(`${label}：提示条三水位、上下文弹窗、布局与交互全部通过`);
  } finally {
    await dev.send('Target.disposeBrowserContext', { browserContextId });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 启动 Chromium，逐视口拉起独立后端实例
// ─────────────────────────────────────────────────────────────────────────────
async function runBrowserMatrix() {
  assert.ok(fs.existsSync(chromium), `缺少可执行的 Chromium：${chromium}`);
  assert.ok(fs.existsSync(path.join(root, '.venv/bin/python')), '缺少 .venv/bin/python');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-ctx-banner-'));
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

    // 桌面浅色 / 深色、iPad 横屏 / 竖屏、手机窄屏；深色桌面与手机追加临界水位交互。
    const viewports = [
      { width: 1440, height: 900, theme: 'light', touch: false, critical: false },
      { width: 1440, height: 900, theme: 'dark', touch: false, critical: true },
      { width: 1024, height: 768, theme: 'light', touch: true, critical: false },
      { width: 820, height: 1180, theme: 'light', touch: true, critical: false },
      { width: 390, height: 844, theme: 'light', touch: true, critical: true },
    ];

    for (const viewport of viewports) {
      const { width, height, theme } = viewport;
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
        await checkViewport(dev, viewport, address);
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

runBrowserMatrix().catch((error) => { console.error(error); process.exitCode = 1; });
