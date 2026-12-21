'use strict';
// 「主审子做 -> 验收与升档」开关框与滑块防御专项：
// 1) 生产源码 + 真实 Chromium + 本地接口桩（参考 tests/ui_motion_polish_browser_ui.cjs 的启动方式），不访问或重启后端；
// 2) 客观断言：eco-box 开关组不做滑块接管、默认/开启态按钮框清晰一致、顾问引擎胶囊单行接管与折行回退、
//    双激活/折行时滑块自动退出、子代理 8 组超时滑块键唯一、inbox-filters 无滑块回退样式；
// 3) 输出桌面亮色/暗色与手机窄屏三张实景截图到指定 scratch 目录供主审目视核验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: pause} = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
// 截图只落在会话 scratch 目录，工作区内禁止残留临时截图文件。
const shotDir = process.env.SLIDER_SHOT_DIR || '/data/apps/tail-ai-hub/home/.engine-accounts/agy/79873c0ceec94a44b6cec621c5925d41/.gemini/antigravity-cli/brain/22096a21-5cb4-4636-9d9f-f9cc668d3ec5/scratch';  // privacy-audit: ignore
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge',
  '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board',
  '87_plugins_center', '88_motion_craft', '89_extensions_hub', '89_interactive_questions',
  '90_events_init',
];
const runtime = "(() => {\n'use strict';\n" + modules.map(name => {
  const source = fs.readFileSync(path.join(staticDir, 'src', name + '.js'), 'utf8');
  // 事件模块末尾的生产启动入口必须移除，夹具改为显式绑定事件并暴露本专项需要的闭包出口。
  if (name === '90_events_init') {
    assert.ok(source.includes('  init();'), '事件模块启动入口已变化，请重新核对夹具');
    return source.replace('  init();', `window.__motionTest = {state, showHistoryMenu, openSettingsSheet, renderErrorCard, moveSidebarThread,
  renderThreads, syncControlsUI, applyTheme, bindEvents, injectIcons, initMotionCraft, openModelSheet};`);
  }
  return source;
}).join('') + "\n})();";
// 三个验收视口：桌面亮色、桌面暗色、手机窄屏（375px），全部双倍缩放输出高清截图。
const viewports = [
  {w: 1440, h: 900, theme: 'light', touch: false, shot: 'verify_desktop_light.png'},
  {w: 1440, h: 900, theme: 'dark', touch: false, shot: 'verify_desktop_dark.png'},
  {w: 375, h: 812, theme: 'light', touch: true, shot: 'verify_mobile_light.png'},
];
const types = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json'};

function fixtureServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']}).end('');
    if (pathname === '/api/auth/status') return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end(JSON.stringify({unlocked: true, authenticated: true, auth_enabled: false}));
    if (pathname === '/runtime.js') return res.writeHead(200, {'Content-Type': types['.js'], 'Cache-Control': 'no-store'}).end(runtime);
    if (pathname.startsWith('/api/')) return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end('{}');
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      let bytes = fs.readFileSync(file);
      if (pathname === '/') {
        // 页面骨架保持生产形态，仅将构建包换为可注夹具入口的源码包，并播种最小会话状态。
        bytes = Buffer.from(bytes.toString('utf8').replace(/<script defer src="\/static\/app\.js[^"]*"><\/script>/,
          '<script defer src="/runtime.js"></script><script>window.addEventListener("load",()=>{const t=window.__motionTest;t.state.threadHistoryEnabled=true;t.state.hasPasscode=false;t.state.authInfo={username:"admin"};t.state.threads=[{id:"thread-a",title:"滑块验收会话",workspace_dir:"/fixture",pinned:0,running:0,updated_at:1700000002}];t.state.workspaces=[{path:"/fixture",name:"验收目录"}];t.state.engineAccounts={};t.state.customProviders=[];t.injectIcons();t.bindEvents();t.syncControlsUI();t.renderThreads();t.initMotionCraft();window.__motionReady=true;});</script>'));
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

// 边框/底色/阴影的「清晰可见」判定：非 transparent 且非全透明 rgba。
// 入参为 frameOf 产出的 {color,bg,shadow} 摘要；color(srgb .../alpha) 等新色彩语法均视为有效非透明色。
function solidFrame(frame) {
  const opaque = value => Boolean(value) && value !== 'transparent' && !/^rgba\(0, 0, 0, 0(\.0)?\)$/.test(value);
  return {border: opaque(frame.color), background: opaque(frame.bg), shadow: frame.shadow !== 'none'};
}

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少构建产物 ' + name);
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'slider-toggle-boxes-'));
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
          el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
          let parent=el.parentElement;while(parent&&parent!==document.body){const ps=getComputedStyle(parent);
            if(/(auto|scroll)/.test(ps.overflowY)&&parent.scrollHeight>parent.clientHeight){const pr=parent.getBoundingClientRect(),er=el.getBoundingClientRect();
              parent.scrollTop+=er.top-pr.top-(parent.clientHeight-er.height)/2;break;}parent=parent.parentElement;}
          const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          const hit=document.elementFromPoint(x,y);return hit&&el.contains(hit)?{x,y}:null;})()`), '点击无遮挡 ' + selector);
        if (vp.touch) {
          await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
          await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
        }
      };
      const screenshot = async name => {
        fs.mkdirSync(shotDir, {recursive: true});
        // 等待入场动画完成且合成器提交新画面，避免截到空白首帧或上一帧。
        await pause(420);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const {data} = await dev('Page.captureScreenshot', {format: 'png', fromSurface: true, captureBeyondViewport: false});
        const file = path.join(shotDir, name);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        assert.ok(fs.statSync(file).size > 1000, '截图为空：' + name);
        console.log('截图完成：' + file);
      };
      try {
        await dev('Page.enable'); await dev('Runtime.enable'); await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width: vp.w, height: vp.h, deviceScaleFactor: 2, mobile: vp.touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: vp.theme}, {name: 'prefers-reduced-motion', value: 'no-preference'}]});
        await dev('Page.navigate', {url: origin + '/'});
        await until(() => evaluate('document.readyState === "complete" && !!window.__motionReady'), '专项页面就绪');
        await evaluate(`window.__motionTest.applyTheme(${JSON.stringify(vp.theme)})`);

        // 打开「主审子做」子代理页签浮层。
        await evaluate(`(() => {const t=window.__motionTest;t.state.permissionMode='delegate';t.openModelSheet(t.state.selectedEngine,false,'subagent','mode');})()`);
        await until(() => evaluate('(() => {const p=document.querySelector("#modelPopover");return p&&!p.hidden&&p.querySelector(".mode-subagent-content")?true:null})()'), '主审子做浮层打开');
        // 展开「验收与升档」折叠区（.mode-eco-box）。
        await evaluate(`(() => {const eco=document.querySelector('#modelPopover .mode-eco-box');eco.open=true;const body=document.querySelector('#modelPopover .model-mode-body');const b=eco.getBoundingClientRect(),bb=body.getBoundingClientRect();body.scrollTop+=b.top-bb.top-16;})()`);
        await pause(200);

        // 一验收开关组不做滑块接管：data-mc-no-slider 生效，无宿主类、无胶囊。
        const group = await evaluate(`(() => {const g=document.querySelector('#modelPopover .mode-toggle-group');
          return {noSlider:g.hasAttribute('data-mc-no-slider'),host:g.classList.contains('mc-slider-host'),pill:!!g.querySelector('.mc-pill-slider')};})()`);
        assert.deepEqual(group, {noSlider: true, host: false, pill: false}, '开关组滑块接管防御失效：' + JSON.stringify(group));

        // 二默认两颗开启按钮（打回自动升档 + AGY 原生编排）均有非透明边框与清晰底/影，且视觉框完全一致。
        const toggles = `['subagent_escalate_effort','agy_native_orchestrator','advisor_enabled'].map(k=>document.querySelector('#modelPopover [data-toggle-pref="'+k+'"]'))`;
        const frameOf = `el=>{const s=getComputedStyle(el);return {pressed:el.getAttribute('aria-pressed'),width:s.borderTopWidth,style:s.borderTopStyle,color:s.borderTopColor,bg:s.backgroundColor,shadow:s.boxShadow,radius:s.borderRadius};}`;
        const defaultFrames = await evaluate(`(()=>{const [a,b]=${toggles};const f=${frameOf};return [f(a),f(b)];})()`);
        for (const frame of defaultFrames) {
          assert.equal(frame.pressed, 'true', '默认开启按钮状态异常：' + JSON.stringify(frame));
          assert.equal(frame.style, 'solid', '默认开启按钮缺少实线边框：' + JSON.stringify(frame));
          assert.ok(frame.width !== '0px', '默认开启按钮边框宽度为零：' + JSON.stringify(frame));
          assert.ok(solidFrame(frame).border && solidFrame(frame).background && solidFrame(frame).shadow,
            '默认开启按钮缺框（边框/底色/阴影不清晰）：' + JSON.stringify(frame));
        }
        for (const key of ['width', 'style', 'color', 'bg', 'shadow', 'radius']) {
          assert.equal(defaultFrames[0][key], defaultFrames[1][key], `两颗默认开启按钮视觉框不一致（${key}）`);
        }
        // 记录未选中轻框参考样式（供后文「关闭退回」比对）。
        const restFrame = await evaluate(`(()=>{const f=${frameOf};return f(${toggles}[2]);})()`);
        assert.equal(restFrame.pressed, 'false', '高门槛顾问位默认应为关闭态');

        // 三点击开启「高门槛顾问位」：三颗全开时每颗都有清晰非透明边框和背景，绝不缺框；下方渲染顾问位配置行。
        await click('#modelPopover [data-toggle-pref="advisor_enabled"]');
        await until(() => evaluate('!!document.querySelector("#modelPopover .mode-advisor-box")'), '顾问位配置行渲染');
        const tripleFrames = await evaluate(`(()=>{const f=${frameOf};return ${toggles}.map(f);})()`);
        for (const frame of tripleFrames) {
          assert.equal(frame.pressed, 'true', '三开关未全部开启：' + JSON.stringify(frame));
          assert.equal(frame.style, 'solid', '开启按钮边框非实线：' + JSON.stringify(frame));
          assert.ok(solidFrame(frame).border && solidFrame(frame).background && solidFrame(frame).shadow,
            '三开全开状态缺框：' + JSON.stringify(frame));
        }
        const advisorBox = await evaluate(`(()=>{const box=document.querySelector('#modelPopover .mode-advisor-box');
          const head=box.querySelector('.mode-advisor-head > .mode-efforts'),gate=box.querySelector('.mode-advisor-gate');
          const input=gate.querySelector('input[data-advisor-gate-input]'),label=gate.querySelector('label.mode-runtime-input');
          const unselected=head.querySelector('[data-advisor-harness][aria-pressed="false"]');
          const s=unselected?getComputedStyle(unselected):null;
          return {pills:head.querySelectorAll('[data-advisor-harness]').length,gateInput:!!input,runtimeLabel:!!label,
            restBorder:s?{style:s.borderTopStyle,color:s.borderTopColor,bg:s.backgroundColor}:null};})()`);
        assert.deepEqual({pills: advisorBox.pills, gateInput: advisorBox.gateInput, runtimeLabel: advisorBox.runtimeLabel},
          {pills: 7, gateInput: true, runtimeLabel: true}, '顾问位配置行结构异常：' + JSON.stringify(advisorBox));
        // 衔接核验：未选中的顾问引擎胶囊必须有白底细框（与 .mode-advisor-harnesses 同组胶囊样式）。
        assert.equal(advisorBox.restBorder.style, 'solid', '未选中顾问引擎胶囊缺少细框');
        assert.ok(solidFrame(advisorBox.restBorder).border && solidFrame(advisorBox.restBorder).background,
          '未选中顾问引擎胶囊白底细框缺失：' + JSON.stringify(advisorBox.restBorder));

        // 四切换顾问引擎到 AGY：单行时滑块接管清晰，折行时按钮自身边框保留，两者绝不缺框。
        await click('#modelPopover [data-advisor-harness="agy"]');
        await until(() => evaluate(`document.querySelector('#modelPopover [data-advisor-harness="agy"]')?.getAttribute('aria-pressed')==='true'`), '顾问引擎切换到 AGY');
        // 等滑块完成一次落位或退出接管，再读状态断言。
        await until(() => evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts'),pill=host.querySelector('.mc-pill-slider');
          if(!pill)return null;const o=pill.style.opacity;
          return (host.getAttribute('data-mc-slider-active')==='1'&&o==='1')||(host.getAttribute('data-mc-slider-active')===null&&o==='0')?true:null;})()`),
          '顾问引擎行滑块落位');
        const engineState = await evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts');
          const pill=host.querySelector('.mc-pill-slider'),btn=host.querySelector('[data-advisor-harness][aria-pressed="true"]');
          const rects=[...host.querySelectorAll('[data-advisor-harness]')].map(el=>el.getBoundingClientRect());
          const spread=Math.max(...rects.map(r=>r.top))-Math.min(...rects.map(r=>r.top));
          const s=getComputedStyle(btn);
          return {active:host.getAttribute('data-mc-slider-active'),pillOpacity:pill?pill.style.opacity:null,spread,
            width:s.borderTopWidth,style:s.borderTopStyle,color:s.borderTopColor};})()`);
        if (engineState.spread <= 4) {
          // 单行状态：滑块接管，胶囊标记点亮且按钮边框仍在。
          assert.equal(engineState.active, '1', '单行顾问引擎行滑块未接管：' + JSON.stringify(engineState));
          assert.equal(engineState.pillOpacity, '1', '单行顾问引擎行滑块不可见：' + JSON.stringify(engineState));
        } else {
          // 折行状态：滑块自动退出，按钮自身边框保留。
          assert.equal(engineState.active, null, '折行顾问引擎行滑块未退出接管：' + JSON.stringify(engineState));
          assert.equal(engineState.pillOpacity, '0', '折行顾问引擎行胶囊未压平：' + JSON.stringify(engineState));
        }
        assert.equal(engineState.style, 'solid', '选中顾问引擎按钮缺少实线边框：' + JSON.stringify(engineState));
        assert.ok(solidFrame(engineState).border, '选中顾问引擎按钮边框不清晰：' + JSON.stringify(engineState));

        // 机制级防御一：.mc-slider-host 单选容器被强制双激活时，88_motion_craft.js 自动摘除 data-mc-slider-active 并压平胶囊。
        const scopeBar = `document.querySelector('#modelPopover .mode-scope-bar')`;
        const scopeNormal = await evaluate(`(()=>{const bar=${scopeBar},pill=bar.querySelector('.mc-pill-slider');
          const rects=[...bar.querySelectorAll('button')].map(el=>el.getBoundingClientRect());
          return {active:bar.getAttribute('data-mc-slider-active'),pillOpacity:pill?pill.style.opacity:null,
            spread:Math.max(...rects.map(r=>r.top))-Math.min(...rects.map(r=>r.top))};})()`);
        if (scopeNormal.spread <= 4) {
          assert.equal(scopeNormal.active, '1', '作用域单选组滑块未正常接管：' + JSON.stringify(scopeNormal));
        }
        await evaluate(`(()=>{const bar=${scopeBar};bar.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed','true'));})()`);
        const doubleActive = await until(() => evaluate(`(()=>{const bar=${scopeBar},pill=bar.querySelector('.mc-pill-slider');
          return bar.getAttribute('data-mc-slider-active')===null&&pill.style.opacity==='0'?{cleared:true,pillOpacity:pill.style.opacity}:null;})()`),
          '双激活自动退出接管');
        assert.deepEqual(doubleActive, {cleared: true, pillOpacity: '0'}, '双激活防御未生效');
        // 恢复单选态：全局默认 true、仅本会话 false。
        await evaluate(`(()=>{const [g,t]=${scopeBar}.querySelectorAll('button');g.setAttribute('aria-pressed','true');t.setAttribute('aria-pressed','false');})()`);
        await until(() => evaluate(`${scopeBar}.getAttribute('data-mc-slider-active')==='1'`), '恢复单选后滑块重新接管');

        // 机制级防御二：.mc-slider-host 容器多行折行时自动退出接管，选中按钮自身非透明边框保留。
        // 先等引擎切换的 140ms 过渡彻底走完，避免读到半程过渡色。
        await pause(220);
        await evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts');host.style.width='150px';})()`);
        const wrapped = await until(() => evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts');
          return host.getAttribute('data-mc-slider-active')===null?true:null;})()`), '折行退出接管');
        assert.ok(wrapped, '折行未退出滑块接管');
        // 滑块摘标与 140ms 边框过渡并非同一帧，等待回退边框真正落定再读色值。
        await until(() => evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts');
          const btn=host.querySelector('[data-advisor-harness][aria-pressed="true"]'),s=getComputedStyle(btn);
          return s.borderTopStyle==='solid'&&s.borderTopColor!=='rgba(0, 0, 0, 0)'&&s.borderTopColor!=='transparent';})()`), '折行回退边框落定');
        const wrappedFrame = await evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts');
          const pill=host.querySelector('.mc-pill-slider'),btn=host.querySelector('[data-advisor-harness][aria-pressed="true"]');
          const s=getComputedStyle(btn);
          return {pillOpacity:pill.style.opacity,style:s.borderTopStyle,color:s.borderTopColor};})()`);
        assert.equal(wrappedFrame.pillOpacity, '0', '折行后胶囊未压平：' + JSON.stringify(wrappedFrame));
        assert.equal(wrappedFrame.style, 'solid', '折行后选中按钮缺少实线边框：' + JSON.stringify(wrappedFrame));
        assert.ok(solidFrame(wrappedFrame).border, '折行后选中按钮边框不清晰：' + JSON.stringify(wrappedFrame));
        // 恢复自然宽度：窄屏下顾问引擎行天然折行（保持回退态），宽屏单行则重新接管，两态都与折行判定一致。
        await evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts');host.style.width='';})()`);
        await until(() => evaluate(`(()=>{const host=document.querySelector('#modelPopover .mode-advisor-head > .mode-efforts'),pill=host.querySelector('.mc-pill-slider');
          const rects=[...host.querySelectorAll('[data-advisor-harness]')].map(el=>el.getBoundingClientRect());
          const spread=Math.max(...rects.map(r=>r.top))-Math.min(...rects.map(r=>r.top));
          const a=host.getAttribute('data-mc-slider-active'),o=pill.style.opacity;
          return (spread<=4&&a==='1'&&o==='1')||(spread>4&&a===null&&o==='0')?true:null;})()`), '恢复宽度后滑块状态与布局一致');

        // 五点击关闭「打回自动升档」：剩余开启项仍各有独立框，关闭项退回未选中轻框，且不出现单选滑块错觉。
        await click('#modelPopover [data-toggle-pref="subagent_escalate_effort"]');
        await until(() => evaluate(`${toggles}[0].getAttribute('aria-pressed')==='false'`), '打回自动升档关闭');
        // 移开指针并失焦，等 140ms 过渡走完：:hover 微高亮不应混入「未选中轻框」比对。
        await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', x: 2, y: 2});
        await evaluate(`document.activeElement&&document.activeElement.blur&&document.activeElement.blur()`);
        await pause(260);
        const afterClose = await evaluate(`(()=>{const f=${frameOf};return ${toggles}.map(f);})()`);
        assert.equal(afterClose[0].pressed, 'false', '打回自动升档未关闭');
        // 关闭项退回未选中轻框：与开启前的参考样式完全一致。
        for (const key of ['width', 'style', 'color', 'bg', 'shadow', 'radius']) {
          assert.equal(afterClose[0][key], restFrame[key], `关闭项未退回未选中轻框（${key}）`);
        }
        // 剩余开启项各自保持清晰高亮框。
        for (const frame of afterClose.slice(1)) {
          assert.equal(frame.pressed, 'true', '剩余开关被误关：' + JSON.stringify(frame));
          assert.equal(frame.style, 'solid', '剩余开启项缺少实线边框：' + JSON.stringify(frame));
          assert.ok(solidFrame(frame).border && solidFrame(frame).background && solidFrame(frame).shadow,
            '剩余开启项缺框：' + JSON.stringify(frame));
        }
        // 开关组仍无滑块胶囊：多选组绝不产生单选滑块错觉。
        const groupAfter = await evaluate(`(()=>{const g=document.querySelector('#modelPopover .mode-toggle-group');
          return {host:g.classList.contains('mc-slider-host'),pill:!!g.querySelector('.mc-pill-slider'),active:g.hasAttribute('data-mc-slider-active')};})()`);
        assert.deepEqual(groupAfter, {host: false, pill: false, active: false}, '多选开关组出现滑块错觉：' + JSON.stringify(groupAfter));
        // 重新打开打回自动升档，恢复三开全开截图状态。
        await click('#modelPopover [data-toggle-pref="subagent_escalate_effort"]');
        await until(() => evaluate(`${toggles}[0].getAttribute('aria-pressed')==='true'`), '打回自动升档重新开启');

        // 机制级防御三：子代理页签内 8 个 .mode-timeout-group 均具备互不相同的 data-mc-slider-key。
        const timeoutKeys = await evaluate(`(()=>{const groups=[...document.querySelectorAll('#modelPopover .mode-timeout-group[data-mc-slider-key]')];
          return {count:groups.length,keys:groups.map(g=>g.dataset.mcSliderKey)};})()`);
        assert.equal(timeoutKeys.count, 8, '超时滑块组数量应为 8：' + JSON.stringify(timeoutKeys));
        assert.equal(new Set(timeoutKeys.keys).size, 8, '超时滑块 data-mc-slider-key 存在撞键：' + JSON.stringify(timeoutKeys));

        // 并行拆分 5 档逐一点击，滑块必须准确覆盖当前按钮且五颗始终保持单行、无溢出。
        const parallelGeometry = `(()=>{const host=document.querySelector('#modelPopover [data-mc-slider-key="subagent-delegate-parallel"]');
          const buttons=[...host.querySelectorAll('[data-delegate-parallel]')],active=host.querySelector('[aria-pressed="true"]');
          if(!active)return null;const h=host.getBoundingClientRect(),a=active.getBoundingClientRect(),pill=host.querySelector('.mc-pill-slider');
          const matrix=pill?new DOMMatrixReadOnly(getComputedStyle(pill).transform):null;
          return {value:active.dataset.delegateParallel,pressed:active.getAttribute('aria-pressed'),count:buttons.length,
            labels:buttons.map(b=>b.textContent),topSpread:Math.max(...buttons.map(b=>b.getBoundingClientRect().top))-Math.min(...buttons.map(b=>b.getBoundingClientRect().top)),
            height:host.getBoundingClientRect().height,hostOverflow:host.scrollWidth-host.clientWidth,
            pageOverflow:document.documentElement.scrollWidth-innerWidth,
            dx:matrix?Math.abs(matrix.m41-(a.left-h.left+host.scrollLeft)):Infinity,
            dy:matrix?Math.abs(matrix.m42-(a.top-h.top+host.scrollTop)):Infinity,
            dw:matrix?Math.abs(parseFloat(pill.style.width)-a.width):Infinity,
            dh:matrix?Math.abs(parseFloat(pill.style.height)-a.height):Infinity,
            centerHit:buttons.every(b=>{const r=b.getBoundingClientRect();return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b;})};})()`;
        for (const value of [1, 2, 4, 6, 8]) {
          await click(`#modelPopover [data-mc-slider-key="subagent-delegate-parallel"] [data-delegate-parallel="${value}"]`);
          const geometry = await until(() => evaluate(`(()=>{const g=${parallelGeometry};return g&&g.dx<=1&&g.dy<=1&&g.dw<=1&&g.dh<=1?g:null;})()`), '并行拆分滑块落位 ' + value);
          assert.equal(geometry.value, String(value));
          assert.equal(geometry.pressed, 'true');
          assert.equal(geometry.count, 5);
          assert.deepEqual(geometry.labels, ['串行', '2 路', '4 路', '6 路', '8 路']);
          assert.ok(geometry.topSpread <= 2, '并行拆分按钮折行：' + JSON.stringify(geometry));
          assert.ok(geometry.height >= 28 && geometry.height <= 40, '并行拆分按钮组高度异常：' + JSON.stringify(geometry));
          assert.ok(geometry.hostOverflow <= 0 && geometry.pageOverflow <= 0, '并行拆分横向溢出：' + JSON.stringify(geometry));
          assert.ok(geometry.centerHit, '并行拆分按钮中心未命中：' + JSON.stringify(geometry));
        }

        // 机制级防御四：.inbox-filters 无 data-mc-slider-active 回退时，选中按钮具有非透明边框与着色底。
        // 按生产 inboxContent 的真实结构构造过滤条并压窄宽度强制折行，使滑块退出接管、走纯 CSS 回退样式。
        const inboxFallback = await evaluate(`(async () => {
          const bar=document.createElement('div');bar.id='mcInboxFixture';bar.className='inbox-bar';
          bar.style.cssText='position:fixed;top:0;left:0;width:200px;z-index:1;';
          bar.innerHTML='<div class="inbox-tools inbox-filters">'
            +'<button type="button" class="soft-btn" data-inbox-filter="all" aria-pressed="true">全部 3</button>'
            +'<button type="button" class="soft-btn" data-inbox-filter="interrupted" aria-pressed="false">中断 0</button>'
            +'<button type="button" class="soft-btn" data-inbox-filter="needs_confirm" aria-pressed="false">待确认 0</button>'
            +'<button type="button" class="soft-btn" data-inbox-filter="unread_done" aria-pressed="false">未读完成 0</button>'
            +'</div>';
          document.body.appendChild(bar);
          const sleep=ms=>new Promise(r=>setTimeout(r,ms));
          // 等滑块发现并完成首次落位判定（折行 -> 退出接管）。
          for(let i=0;i<40;i++){const host=bar.querySelector('.inbox-filters');const pill=host.querySelector('.mc-pill-slider');
            if(pill&&host.getAttribute('data-mc-slider-active')===null&&pill.style.opacity==='0')break;await sleep(50);}
          const host=bar.querySelector('.inbox-filters'),pill=host.querySelector('.mc-pill-slider');
          const pressed=host.querySelector('[aria-pressed="true"]'),rest=host.querySelector('[aria-pressed="false"]');
          const s=getComputedStyle(pressed),r=getComputedStyle(rest);
          const result={registered:!!pill,active:host.getAttribute('data-mc-slider-active'),pillOpacity:pill?pill.style.opacity:null,
            style:s.borderTopStyle,color:s.borderTopColor,bg:s.backgroundColor,
            tinted:s.backgroundColor!==r.backgroundColor,outlined:s.borderTopColor!==r.borderTopColor};
          bar.remove();return result;})()`);
        assert.equal(inboxFallback.registered, true, '.inbox-filters 未被滑块机制发现注册');
        assert.equal(inboxFallback.active, null, '折行回退场景不应存在 data-mc-slider-active 标记');
        assert.equal(inboxFallback.pillOpacity, '0', '回退场景胶囊未压平');
        assert.equal(inboxFallback.style, 'solid', '.inbox-filters 选中按钮缺少实线边框');
        assert.ok(solidFrame(inboxFallback).border && solidFrame(inboxFallback).background,
          '.inbox-filters 选中按钮边框或着色底缺失：' + JSON.stringify(inboxFallback));
        assert.ok(inboxFallback.tinted && inboxFallback.outlined,
          '.inbox-filters 选中按钮与未选中按钮无视觉区分：' + JSON.stringify(inboxFallback));

        // 六实景截图：eco-box 展开、三开关全开含顾问位，滚动到验收与升档区块并确保 5h 关口输入框可见。
        await evaluate(`(()=>{const pop=document.querySelector('#modelPopover'),eco=pop.querySelector('.mode-eco-box');
          const body=pop.querySelector('.model-mode-body');const b=eco.getBoundingClientRect(),bb=body.getBoundingClientRect();
          body.scrollTop+=b.top-bb.top-12;
          const input=pop.querySelector('[data-advisor-gate-input]');
          if(input){const ib=input.getBoundingClientRect();
            if(ib.bottom>bb.bottom-8)body.scrollTop+=ib.bottom-bb.bottom+12;}
          const pb=pop.getBoundingClientRect();
          if(pop.scrollHeight>pop.clientHeight)pop.scrollTop+=Math.min(eco.getBoundingClientRect().top-pb.top-48,0);})()`);
        await screenshot(vp.shot);
        // 收尾审计：零控制台错误、零横向溢出。
        const audit = await evaluate(`({overflow:document.documentElement.scrollWidth-innerWidth})`);
        assert.ok(audit.overflow <= 1, `${vp.w} ${vp.theme} 横向溢出 ${audit.overflow}`);
        assert.deepEqual(errors, [], `${vp.w} ${vp.theme} 控制台/页面错误：${errors.join(' | ')}`);
        console.log(`专项通过 ${vp.w}×${vp.h} ${vp.theme}：开关组无滑块/默认双开同框/三开全框/引擎单选与折行回退/双激活与折行防御/8 组滑块键唯一/inbox 回退样式`);
      } finally { await call('Target.disposeBrowserContext', {browserContextId}); }
    }
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) { const stopped = once(browser, 'close'); browser.kill('SIGKILL'); await stopped; }
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
