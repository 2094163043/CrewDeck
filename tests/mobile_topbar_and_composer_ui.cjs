'use strict';
// 手机端顶栏 5 图标收折 + 输入框底栏芯片反竖折 专项回归测试。
// 生产源码 + 真实页面与样式 + 本地接口桩：按 scripts/build_app_js.mjs 清单内存拼接
// static/src/*.js 作为 /runtime.js 提供给 Chromium（无需预跑构建），当前磁盘最新
// static/app.css 直接生效；不访问、不重启后端。
const assert = require('node:assert/strict');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const shotDir = '/tmp/mobile-topbar-composer-verify';
// Chromium 自动探测：优先环境变量，其次仓库内 bin，最后 /tmp。
const chromium = process.env.CHROMIUM_BIN
  || ['/data/apps/tail-ai-hub/bin/chromium', '/tmp/chromium'].find(p => fs.existsSync(p))
  || '/tmp/chromium';

// 与 scripts/build_app_js.mjs 完全一致的模块清单与拼接顺序。
const modules = [
  '00_state_markdown', '10_shell_threads', '15_pc_local_files', '20_messages_modes', '21_thinking_view', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge',
  '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board',
  '87_plugins_center', '88_motion_craft', '89_composer_enhancements', '89_composer_quota',
  '89_extensions_hub', '89_interactive_questions', '90_events_init', '91_wait_relay',
  '92_memory_approvals', '93_spaces_workspace', '94_events_connectors',
  '95_branch_view', '96_jump_probe', '97_browser_preview_panel',
];
const runtime = "(() => {\n'use strict';\n" + modules.map(name => {
  const source = fs.readFileSync(path.join(staticDir, 'src', name + '.js'), 'utf8');
  if (name === '90_events_init') {
    // 事件模块末尾的生产启动入口必须移除（init 会发起真实导航与轮询），
    // 夹具改为 load 后显式播种状态并绑定事件；92/93/94 的微任务幂等初始化保留，
    // 使 tmaApprovalsBtn / tmaMemoryBtn / spwsTopBtn 与生产一致自动挂载。
    assert.ok(source.includes('  init();'), '事件模块启动入口已变化，请重新核对夹具');
    return source.replace('  init();',
      'window.__mobileUiTest = {state, applyTheme, injectIcons, bindEvents, syncControlsUI, renderThreads, initMotionCraft};');
  }
  return source;
}).join('') + "\n})();";

// 覆盖视口 × 主题矩阵：手机端 5 组 + 平板/窄桌面 2 组 + 宽桌面 1 组。
const viewports = [
  {w: 360, h: 800, theme: 'light', touch: true, mobile: true, phone: true, label: '360x800 浅色手机'},
  {w: 375, h: 812, theme: 'dark', touch: true, mobile: true, phone: true, label: '375x812 深色手机'},
  {w: 390, h: 844, theme: 'light', touch: true, mobile: true, phone: true, label: '390x844 浅色手机',
    shots: ['1_mobile_390_light_running_composer.png', '2_mobile_390_light_more_drawer.png']},
  {w: 390, h: 844, theme: 'dark', touch: true, mobile: true, phone: true, label: '390x844 深色手机',
    shots: ['3_mobile_390_dark_running_composer.png']},
  {w: 430, h: 932, theme: 'light', touch: true, mobile: true, phone: true, combo: true, label: '430x932 浅色手机(本机同步+角标+标题)'},
  {w: 768, h: 1024, theme: 'light', touch: true, mobile: true, tablet: true, label: '768x1024 浅色平板'},
  {w: 1024, h: 768, theme: 'dark', touch: false, tablet: true, label: '1024x768 深色窄桌面'},
  {w: 1280, h: 800, theme: 'light', touch: false, desktop: true, label: '1280x800 浅色桌面',
    shots: ['4_desktop_1280_light_normal.png']},
];
const types = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json'};

function fixtureServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']}).end('');
    if (pathname === '/runtime.js') return res.writeHead(200, {'Content-Type': types['.js'], 'Cache-Control': 'no-store'}).end(runtime);
    if (pathname === '/api/auth/status') {
      return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
        .end(JSON.stringify({ok: true, enabled: false, unlocked: true, has_password: false}));
    }
    if (pathname.startsWith('/api/')) {
      // 轻量接口桩：页面完整初始化所需的空载荷；写入接口按成功空响应处理。
      return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end('{}');
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      let bytes = fs.readFileSync(file);
      if (pathname === '/') {
        // 页面骨架、样式引用与脚本位置保持生产形态，仅把构建包换为内存拼接的最新源码包。
        bytes = Buffer.from(bytes.toString('utf8').replace(/<script defer src="\/static\/app\.js[^"]*"><\/script>/,
          '<script defer src="/runtime.js"></script><script>window.addEventListener("load",()=>{const t=window.__mobileUiTest;'
          + 't.state.threadHistoryEnabled=true;t.state.hasPasscode=false;t.state.authInfo={username:"admin"};'
          + 't.state.threads=[{id:"thread-a",title:"移动验收会话甲",workspace_dir:"/fixture",pinned:0,running:0,updated_at:1700000002},'
          + '{id:"thread-b",title:"移动验收会话乙",workspace_dir:"/fixture",pinned:0,running:0,updated_at:1700000001}];'
          + 't.state.workspaces=[{path:"/fixture",name:"验收工作区 Alpha-12"}];t.state.uiPrefs.sidebar_sort_by="manual";'
          + 't.state.uiPrefs.sidebar_manual_order=["thread-a","thread-b"];t.state.engineAccounts={};t.state.customProviders=[];'
          + 't.injectIcons();t.bindEvents();window.TailAIMemoryApprovals?.init?.();t.syncControlsUI();t.renderThreads();t.initMotionCraft();window.__mobileUiReady=true;});</script>'));
      }
      return res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store'}).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  return {server, close() { server.close(); server.closeAllConnections(); }};
}

function connect(browser, onEvent) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0'); partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text); onEvent?.(message, message.sessionId);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error('调试超时：' + method)); }, 8000);
    pending.set(id, message => { clearTimeout(timer); pending.delete(id);
      message.error ? reject(new Error(method + ': ' + message.error.message)) : resolve(message.result); });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}
async function until(probe, label, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await probe(); if (value) return value; await pause(35); }
  throw new Error('等待超时：' + label);
}

// ===== 页内表达式片段（单次求值返回 JSON 可序列化结果） =====

// 顶栏几何：可见按钮清单、两两重叠、单行、溢出与关键按钮几何。
const HEADER_GEO = `(() => {
  const header = document.querySelector('.floating-header');
  const vis = [...header.querySelectorAll('button')].filter(el => el.getClientRects().length);
  const rightIds = [...header.querySelectorAll('.fh-right button')].filter(el => el.getClientRects().length).map(el => el.id);
  const rects = vis.map(el => { const r = el.getBoundingClientRect(); return {id: el.id, x: r.x, y: r.y, w: r.width, h: r.height}; });
  const overlap = [];
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i], b = rects[j];
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (ox > 0.5 && oy > 0.5) overlap.push([a.id, b.id]);
  }
  const centers = rects.map(r => r.y + r.h / 2);
  const ws = document.getElementById('workspaceBtn');
  const folder = document.querySelector('#workspaceBtn .ws-folder-ic');
  const spws = document.getElementById('spwsTopBtn');
  const spwsRect = spws && spws.getClientRects().length ? spws.getBoundingClientRect() : null;
  const cs = getComputedStyle(header);
  return {ids: rightIds, allIds: rects.map(r => r.id), overlap,
    singleRow: Math.max(...centers) - Math.min(...centers) < 2,
    overflow: document.documentElement.scrollWidth - innerWidth,
    wsWidth: ws ? ws.getBoundingClientRect().width : 0,
    folderVisible: folder ? !!folder.getClientRects().length : false,
    headerPadL: cs.paddingLeft, headerPadR: cs.paddingRight,
    refreshAfterSpws: !spwsRect || document.getElementById('topRefreshBtn').getBoundingClientRect().x > spwsRect.x,
    drawerAfterSpws: !spwsRect || document.getElementById('toggleDrawerBtn').getBoundingClientRect().x > spwsRect.x,
    inboxBg: getComputedStyle(document.getElementById('topInboxBtn')).backgroundColor};
})()`;

// 运行态输入区指标：顶部状态细条、三枚芯片单行、输入行 [+][input][send]、溢出。
const COMPOSER_METRICS = `(() => {
  const bar = document.querySelector('.composer-bar');
  const island = document.querySelector('.composer-island');
  const pills = document.querySelector('.composer-pills');
  const speed = document.getElementById('speedChip');
  const ctx = document.getElementById('contextChipBtn');
  const quota = document.getElementById('quotaChipBtn');
  const s = speed.getBoundingClientRect(), c = ctx.getBoundingClientRect(), q = quota.getBoundingClientRect();
  const pr = pills.getBoundingClientRect();
  const chipInfo = el => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return {visible: el.getClientRects().length > 0, hidden: el.hidden, x: r.x, y: r.y, w: r.width, h: r.height,
      cy: r.y + r.height / 2, whiteSpace: getComputedStyle(el).whiteSpace,
      hit: !!(hit && (hit === el || el.contains(hit)))};
  };
  const row = [document.getElementById('mobileComposerPlusBtn'), document.getElementById('promptInput'), document.getElementById('sendBtn')].map(el => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return {id: el.id, x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2,
      visible: el.getClientRects().length > 0, hit: !!(hit && (hit === el || el.contains(hit)))};
  });
  return {barH: bar.getBoundingClientRect().height, islandH: island.getBoundingClientRect().height,
    speedH: s.height, speedW: s.width, ctxH: c.height, ctxW: c.width, quotaH: q.height, quotaW: q.width,
    pillsH: pr.height, pillsW: pr.width, pillsLeft: pr.left, pillsRight: pr.right, pillsTop: pr.top, pillsBottom: pr.bottom,
    pillsDisplay: getComputedStyle(pills).display, pillsRects: pills.getClientRects().length,
    pillsScrollW: pills.scrollWidth, pillsClientW: pills.clientWidth,
    ctx: chipInfo(ctx), quota: chipInfo(quota), speed: chipInfo(speed), row,
    overflow: document.documentElement.scrollWidth - innerWidth};
})()`;

// 运行态 DOM 播种：非空会话 + 上下文/配额/速度芯片 + 停止按钮。
const SEED_RUNNING = `(() => {
  document.getElementById('mainStage').classList.remove('is-empty');
  const hint = document.getElementById('turnHint');
  hint.hidden = false; hint.textContent = 'Enter 追加到当前轮 · Tab 排队发送';
  document.getElementById('modelChipLabel').textContent = 'Gemini 4 Neon';
  document.getElementById('modeChipText').textContent = 'WorkBuddy · 小号';
  document.getElementById('contextChipBtn').hidden = false;
  document.getElementById('contextChipText').textContent = '128k / 1M (13%)';
  const quota = document.getElementById('quotaChipBtn');
  quota.hidden = false;
  document.getElementById('quotaChipText').textContent = '78%';
  // 同步播种新电池电芯宽度与百分比标记，保证目视检查看到真实电量。
  const batteryFill = document.getElementById('quotaBatteryFill');
  if (batteryFill) batteryFill.setAttribute('width', '8.5');
  quota.setAttribute('data-battery-pct', '78');
  const speed = document.getElementById('speedChip');
  speed.hidden = false;
  speed.querySelector('span').textContent = '首字 14.8 秒 · ≈1.8 tok/s · 工具 21 次';
  document.getElementById('stopBtn').hidden = false;
  return true;
})()`;

// 430 视口播种：本机同步显示 + 待办角标 9 + 待审角标 2 + 运行中会话标题。
const SEED_COMBO = `(() => {
  document.getElementById('topPcCombo').hidden = false;
  const ib = document.getElementById('topInboxBadge'); ib.hidden = false; ib.textContent = '9';
  const ab = document.getElementById('tmaApprovalsBadge');
  if (ab) { ab.hidden = false; ab.textContent = '2'; }
  const left = document.querySelector('.floating-header .fh-left');
  let label = document.getElementById('activeThreadTitle');
  if (!label) { label = document.createElement('span'); label.id = 'activeThreadTitle'; left.appendChild(label); }
  label.hidden = false; label.textContent = '运行中会话标题 · 验收';
  return true;
})()`;

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少构建产物 ' + name);
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 花括号不配对');
  assert.doesNotMatch(htmlSource, /ctx-ring|ctxRingArc/, '上下文胶囊不应再保留横向容量条 SVG 痕迹');
  assert.match(css, /\.send-orb:not\(\.is-interrupt\):not\(\.is-queue\):not\(\.is-stop\)/, '自定义强调色规则必须排除停止按钮');
  // 毒规则必须已被移除：手机端不再允许速度芯片竖折或压扁。
  assert.ok(!/\(max-width:\s*430px\)[\s\S]{0,400}?#speedChip[^}]*white-space:\s*normal/.test(css), '<=430px 速度芯片竖折毒规则仍存在');
  assert.ok(!css.match(/\(max-width:\s*640px\)\s*\{[^@]*\.composer-pills > :is\(#contextChipBtn, #speedChip\)\s*\{\s*flex:\s*0 1 auto/), '<=640px 芯片压缩规则仍存在');
  // 顶栏旧 hack 必须已撤销（<=640px 内边距压缩 / 文件夹图标隐藏）。
  assert.ok(!css.includes(':has(#topPcCombo:not([hidden])) #workspaceBtn :is(.ws-folder-ic'), '顶栏文件夹图标隐藏旧 hack 仍存在');
  assert.ok(!css.includes('padding-inline:max(4px'), '顶栏 4px 内边距压缩旧 hack 仍存在');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-topbar-composer-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1'); await once(fixture.server, 'listening');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    let handler = () => {};
    const call = connect(browser, (message, sessionId) => handler(message, sessionId));
    fs.mkdirSync(shotDir, {recursive: true});
    for (const vp of viewports) {
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      handler = (message, sid) => {
        if (sid && sid !== sessionId) return;
        if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
        if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      };
      const click = async selector => {
        const point = await until(() => evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el||el.disabled||!el.getClientRects().length)return null;
          el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          const hit=document.elementFromPoint(x,y);return hit&&el.contains(hit)?{x,y}:null;})()`), '点击无遮挡 ' + selector);
        if (vp.touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const screenshot = async (name, settle = 320) => {
        await pause(settle);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const {data} = await dev('Page.captureScreenshot', {format: 'png', fromSurface: true, captureBeyondViewport: false});
        const file = path.join(shotDir, name);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        assert.ok(fs.statSync(file).size > 1000, '截图为空：' + name);
        console.log('  截图留证：' + file);
      };
      const metrics = {};
      try {
        await dev('Page.enable'); await dev('Runtime.enable'); await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width: vp.w, height: vp.h, deviceScaleFactor: vp.touch ? 2 : 1, mobile: vp.touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: vp.theme}, {name: 'prefers-reduced-motion', value: 'no-preference'}]});
        await dev('Page.navigate', {url: origin + '/'});
        await until(() => evaluate('document.readyState === "complete" && !!window.__mobileUiReady'), '页面就绪 ' + vp.label);
        await evaluate(`window.__mobileUiTest.applyTheme(${JSON.stringify(vp.theme)})`);
        await pause(120);
        assert.deepEqual(errors, [], vp.label + ' 初始化页面错误：' + errors.join(' | '));

        // ===== 本机同步开/关一致性（旧 hack 还原验证：先测隐藏态，再测显示态） =====
        const syncOff = await evaluate(HEADER_GEO);
        if (vp.combo) {
          await evaluate(SEED_COMBO);
          await pause(150); // 等待 MutationObserver 把待审角标透传到 #topMoreBadge
        }
        const geo = await evaluate(HEADER_GEO);

        if (vp.phone) {
          // a) 新四端手机顶栏极简：右侧仅保留「新建对话」与「更多」两枚图标，其余入口全部收进更多抽屉。
          assert.deepEqual([...geo.ids].sort(), ['newChatTopBtn', 'topMoreBtn'],
            vp.label + ' 顶栏可见按钮异常：' + geo.ids.join(','));
          assert.deepEqual(geo.overlap, [], vp.label + ' 顶栏按钮重叠：' + JSON.stringify(geo.overlap));
          assert.ok(geo.singleRow, vp.label + ' 顶栏按钮未单行排列');
          assert.ok(geo.overflow <= 1, vp.label + ' 顶栏横向溢出 ' + geo.overflow);
          // b) 窄屏工作目录按钮收为图标按钮（文件夹图标可见）；顶栏内边距在本机同步开启时不跳动（旧 hack 已撤销）。
          assert.ok(geo.wsWidth >= 28, vp.label + ' #workspaceBtn 宽度不足：' + geo.wsWidth);
          assert.ok(geo.folderVisible && syncOff.folderVisible, vp.label + ' 工作目录文件夹图标被隐藏');
          assert.equal(geo.headerPadL, syncOff.headerPadL, vp.label + ' 本机同步开启后顶栏左内边距跳动：' + syncOff.headerPadL + ' → ' + geo.headerPadL);
          assert.equal(geo.headerPadR, syncOff.headerPadR, vp.label + ' 本机同步开启后顶栏右内边距跳动');
          // c) 统一线性风格：待办按钮背景透明；「更多」角标透传待审数（430 视口播种待审 2）。
          assert.equal(geo.inboxBg, 'rgba(0, 0, 0, 0)', vp.label + ' #topInboxBtn 背景不透明：' + geo.inboxBg);
          if (vp.combo) {
            const badge = await until(() => evaluate(`(() => {const b=document.getElementById('topMoreBadge');
              return b&&!b.hidden&&b.textContent==='2'&&b.classList.contains('has-badge')?b.textContent:null})()`), '「更多」角标透传待审数');
            assert.equal(badge, '2');
          }

          // ===== g) 手机输入框：空态零占位 + 数据态 26px 状态细条 + 单行输入 =====
          // 空会话三项指标均无数据：显式保持三枚胶囊 hidden，校验状态细条彻底零占位。
          await evaluate(`(() => { for (const id of ['contextChipBtn', 'quotaChipBtn', 'speedChip']) document.getElementById(id).hidden = true; return true; })()`);
          await pause(30);
          const emptyMetrics = await evaluate(COMPOSER_METRICS);
          assert.equal(emptyMetrics.pillsDisplay, 'none', vp.label + ' 空态状态细条应隐藏（零占位） chips=' + JSON.stringify({ctx: emptyMetrics.ctx, quota: emptyMetrics.quota, speed: emptyMetrics.speed}));
          assert.equal(emptyMetrics.pillsRects, 0, vp.label + ' 空态状态细条不应有可见矩形');
          assert.equal(emptyMetrics.pillsH, 0, vp.label + ' 空态状态细条高度应为 0');
          assert.ok(emptyMetrics.islandH <= 54, vp.label + ' 空态输入胶囊高度异常：' + emptyMetrics.islandH);
          assert.ok(emptyMetrics.overflow <= 1, vp.label + ' 空态横向溢出 ' + emptyMetrics.overflow);
          await evaluate(SEED_RUNNING);
          await pause(120);
          metrics.composer = await evaluate(COMPOSER_METRICS);
          const promptFont = await evaluate("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize)");
          assert.ok(promptFont >= 16, vp.label + ' 手机输入框字号不足 16px：' + promptFont);
          const mc = metrics.composer;
          assert.ok(mc.islandH <= 84, vp.label + ' 手机单行输入胶囊高度超标：' + mc.islandH);
          assert.equal(mc.pillsDisplay, 'flex', vp.label + ' 状态细条未显示');
          assert.ok(mc.pillsRects > 0 && mc.pillsW > 0, vp.label + ' 状态细条无可见矩形');
          assert.ok(Math.abs(mc.pillsH - 26) <= 1.5, vp.label + ' 状态细条高度应约 26px，实际 ' + mc.pillsH);
          assert.ok(mc.pillsScrollW <= mc.pillsClientW + 1, vp.label + ' 状态细条横向溢出 ' + mc.pillsScrollW + '>' + mc.pillsClientW);
          const chips = [mc.ctx, mc.quota, mc.speed];
          for (const [idx, chip] of chips.entries()) {
            assert.ok(chip.visible && !chip.hidden, vp.label + ' 状态细条芯片不可见：' + idx);
            assert.ok(chip.h > 0 && chip.h <= 26.5, vp.label + ' 状态细条芯片高度异常：' + idx + ' ' + chip.h);
            assert.equal(chip.whiteSpace, 'nowrap', vp.label + ' 状态细条芯片换行：' + idx);
            assert.ok(chip.hit, vp.label + ' 状态细条芯片不可点击：' + idx);
            assert.ok(chip.x >= mc.pillsLeft - 0.5 && chip.x + chip.w <= mc.pillsRight + 0.5, vp.label + ' 状态细条芯片越界：' + idx);
          }
          assert.ok(Math.max(...chips.map(c => c.cy)) - Math.min(...chips.map(c => c.cy)) < 2, vp.label + ' 状态细条芯片未单行排列');
          const [plusRow, inputRow, sendRow] = mc.row;
          assert.ok(plusRow.visible && inputRow.visible && sendRow.visible, vp.label + ' 输入行按钮不完整：' + JSON.stringify(mc.row.map(r => [r.id, r.visible])));
          assert.ok(plusRow.cx < inputRow.cx && inputRow.cx < sendRow.cx, vp.label + ' 输入行顺序异常');
          assert.ok(Math.max(plusRow.cy, inputRow.cy, sendRow.cy) - Math.min(plusRow.cy, inputRow.cy, sendRow.cy) < 3, vp.label + ' 输入行未单行排列');
          assert.ok(plusRow.hit && inputRow.hit && sendRow.hit, vp.label + ' 输入行关键控件被遮挡');
          assert.ok(Math.min(plusRow.y, inputRow.y, sendRow.y) >= mc.pillsBottom - 1, vp.label + ' 输入行未位于状态细条下方');
          assert.ok(mc.overflow <= 1, vp.label + ' 运行态横向溢出 ' + mc.overflow);
          if (vp.shots?.[0]) {
            // 把芯片行滚到最右，让 #speedChip 单行横排完整入镜（目视核验反竖折修复效果）。
            await evaluate(`(() => { const p = document.querySelector('.composer-pills'); p.scrollLeft = p.scrollWidth; return p.scrollLeft >= 0; })()`);
            await pause(80);
            await screenshot(vp.shots[0]);
          }

          // ===== d) 「更多」底部抽屉：宫格 + 本机同步卡片 + 审批角标 =====
          await click('#topMoreBtn');
          await until(() => evaluate(`!!document.querySelector('#sheetBody .top-more-sheet')`), '「更多」抽屉打开');
          const sheet = await evaluate(`(() => {
            const body = document.getElementById('sheetBody');
            const items = [...body.querySelectorAll('.top-more-item')].map(el => el.getAttribute('data-more-proxy'));
            const pc = body.querySelector('.top-more-pc');
            const appr = body.querySelector('[data-more-proxy="tmaApprovalsBtn"] .top-more-item-badge');
            return {title: document.getElementById('sheetTitle').textContent, items,
              pcShown: !!(pc && !pc.hidden), pcBtns: !!body.querySelector('[data-more-proxy="topPcModeBtn"]') && !!body.querySelector('[data-more-proxy="topPcPullBtn"]'),
              pcLabel: body.querySelector('#topMorePcLabel')?.textContent || '',
              apprBadge: appr && !appr.hidden ? appr.textContent : ''};
          })()`);
          assert.equal(sheet.title, '更多功能', vp.label + ' 抽屉标题异常：' + sheet.title);
          // 副屏监工入口由「更多」抽屉承载；顶栏精简后隐藏入口按实际宫格顺序收录。
          assert.deepEqual(sheet.items, ['topMultiChatBtn', 'spwsTopBtn', 'tmaApprovalsBtn', 'tmaMemoryBtn', 'topRefreshBtn', 'topInboxBtn', 'coworkChipBtn', 'topUsageBtn', 'topPtyBtn', 'topExitBtn', 'piDockPinBtn', 'toggleDrawerBtn', 'topMonitorBtn'],
            vp.label + ' 抽屉宫格异常：' + sheet.items.join(','));
          assert.equal(sheet.pcShown, true, vp.label + ' 本机同步卡片应始终在「更多」抽屉展示');
          assert.equal(sheet.pcBtns, true, vp.label + ' 本机同步卡片按钮缺失');
          assert.equal(sheet.pcLabel, '本机 A', vp.label + ' 同步卡片文案异常：' + sheet.pcLabel);
          assert.equal(sheet.apprBadge, vp.combo ? '2' : '', vp.label + ' 抽屉审批角标异常：' + sheet.apprBadge);
          if (vp.shots?.[1]) await screenshot(vp.shots[1]);

          // ===== e) 动态兜底：未来新增按钮自动隐藏并收录进抽屉，点击可触发回调 =====
          await evaluate(`(() => {
            const dock = document.querySelector('.floating-header .fh-right');
            const b = document.createElement('button');
            b.id = 'testFutureBtn'; b.type = 'button'; b.setAttribute('aria-label', '未来工具'); b.textContent = '未来工具';
            window.__futureClicks = 0;
            b.addEventListener('click', () => { window.__futureClicks++; });
            dock.appendChild(b);
            return true;
          })()`);
          const futureHidden = await evaluate(`document.getElementById('testFutureBtn').getClientRects().length`);
          assert.equal(futureHidden, 0, vp.label + ' 动态按钮未被手机端自动隐藏，仍挤占顶栏');
          // 抽屉开着时 #topMoreBtn 被遮罩挡住，关闭抽屉统一走面板关闭按钮。
          await evaluate(`document.getElementById('sheetCloseBtn').click()`);
          await until(() => evaluate(`document.getElementById('sheetOverlay').hidden`), '抽屉关闭');
          await click('#topMoreBtn'); // 重新打开（宫格重建，动态按钮应被收录）
          await until(() => evaluate(`!!document.querySelector('#sheetBody .top-more-sheet')`), '抽屉重开');
          await until(() => evaluate(`(() => {const el=document.querySelector('#sheetBody [data-more-proxy="testFutureBtn"]');
            return el&&el.getClientRects().length&&el.textContent.includes('未来工具')?true:null})()`), '动态按钮收录进抽屉');
          await click('[data-more-proxy="testFutureBtn"]');
          await until(() => evaluate(`window.__futureClicks === 1 && document.getElementById('sheetOverlay').hidden`), '动态按钮点击回调');

          // ===== f) 点击代理防误关：复用 openSheet 的用量入口 + 独立浮层的项目空间入口 =====
          await click('#topMoreBtn');
          await until(() => evaluate(`!!document.querySelector('#sheetBody .top-more-sheet')`), '抽屉再开(用量)');
          await click('[data-more-proxy="topUsageBtn"]');
          await until(() => evaluate(`!document.getElementById('sheetOverlay').hidden && document.getElementById('sheetTitle').textContent === '用量与配额'`), '用量面板打开');
          await pause(700); // 越过任何潜在关闭定时器
          assert.ok(await evaluate(`!document.getElementById('sheetOverlay').hidden`), vp.label + ' 用量面板被关闭定时器误关');
          await evaluate(`document.getElementById('sheetCloseBtn').click()`);
          await until(() => evaluate(`document.getElementById('sheetOverlay').hidden`), '用量面板关闭');
          await click('#topMoreBtn');
          await until(() => evaluate(`!!document.querySelector('#sheetBody .top-more-sheet')`), '抽屉再开(空间)');
          await click('[data-more-proxy="spwsTopBtn"]');
          await until(() => evaluate(`(() => {const v=document.getElementById('tailaiSpacesView');return v&&!v.hidden&&v.classList.contains('is-open')&&v.getClientRects().length?true:null})()`), '项目空间面板打开');
          await pause(700);
          assert.ok(await evaluate(`(() => {const v=document.getElementById('tailaiSpacesView');return v&&!v.hidden&&v.classList.contains('is-open')?true:false})()`), vp.label + ' 项目空间面板被误关');
          await evaluate(`window.TailAISpacesWorkspace && window.TailAISpacesWorkspace.close()`);
        } else {
          // ===== 平板/窄桌面/宽桌面断言 =====
          const moreVisible = await evaluate(`(() => {const b=document.getElementById('topMoreBtn');return !!(b&&b.getClientRects().length);})()`);
          assert.ok(moreVisible, vp.label + ' #topMoreBtn 应在桌面显示');
          const spwsHidden = await evaluate(`(() => {const b=document.getElementById('spwsTopBtn');return !b||!b.getClientRects().length;})()`);
          assert.ok(spwsHidden, vp.label + ' #spwsTopBtn 应隐藏并移入「…」更多菜单');
          assert.deepEqual(geo.overlap, [], vp.label + ' 顶栏按钮重叠：' + JSON.stringify(geo.overlap));
          assert.ok(geo.singleRow, vp.label + ' 顶栏按钮未单行排列');
          assert.ok(geo.overflow <= 1, vp.label + ' 顶栏横向溢出 ' + geo.overflow);
          assert.ok(geo.refreshAfterSpws && geo.drawerAfterSpws, vp.label + ' 刷新/概览按钮未位于项目空间按钮右侧');
          // 运行态输入区同样不得被芯片撑爆。
          await evaluate(SEED_RUNNING);
          await pause(120);
          metrics.composer = await evaluate(COMPOSER_METRICS);
          assert.ok(metrics.composer.barH <= 48, vp.label + ' .composer-bar 高度超标：' + metrics.composer.barH);
          assert.ok(metrics.composer.islandH <= 170, vp.label + ' .composer-island 高度超标：' + metrics.composer.islandH);
          assert.ok(metrics.composer.speedH <= 40, vp.label + ' #speedChip 高度超标：' + metrics.composer.speedH);
          assert.ok(metrics.composer.ctxH <= 40, vp.label + ' #contextChipBtn 高度超标：' + metrics.composer.ctxH);
          assert.ok(metrics.composer.quotaH <= 40, vp.label + ' #quotaChipBtn 高度超标：' + metrics.composer.quotaH);
          assert.ok(metrics.composer.overflow <= 1, vp.label + ' 运行态横向溢出 ' + metrics.composer.overflow);
          if (vp.desktop) await screenshot(vp.shots[0]);
        }
        assert.deepEqual(errors, [], vp.label + ' 控制台/页面错误：' + errors.join(' | '));
        console.log(`专项通过 ${vp.label}：顶栏[${geo.ids.join(',')}] wsBtn=${Math.round(geo.wsWidth)}px`
          + ` composer-bar=${metrics.composer.barH}px island=${metrics.composer.islandH}px`
          + ` pills=${metrics.composer.pillsW}x${metrics.composer.pillsH}`
          + ` speedChip=${metrics.composer.speedW}x${metrics.composer.speedH} 0重叠0溢出0报错`);
      } finally { await call('Target.disposeBrowserContext', {browserContextId}); }
    }
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) { const stopped = once(browser, 'close'); browser.kill('SIGKILL'); await stopped; }
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
