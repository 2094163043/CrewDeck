'use strict';
// 全站微交互四视口专项：生产源码 + 真实页面与样式 + 本地接口桩，不访问或重启后端。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const shotDir = path.join(root, 'backups/ui-motion-polish-20261210/preview');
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
  // 事件模块末尾的生产启动入口必须移除，夹具改为显式绑定事件并播种状态。
  if (name === '90_events_init') {
    assert.ok(source.includes('  init();'), '事件模块启动入口已变化，请重新核对夹具');
    return source.replace('  init();', `window.__motionTest = {state, showHistoryMenu, openSettingsSheet, renderErrorCard, moveSidebarThread,
  renderThreads, syncControlsUI, applyTheme, bindEvents, injectIcons, initMotionCraft};`);
  }
  return source;
}).join('') + "\n})();";
const errorText = 'AGY 上游请求异常，已保留本轮进度：PERMISSION_DENIED (code 403): The caller does not have permission';
const viewports = [
  {w: 1440, h: 900, theme: 'light', touch: false},
  {w: 1440, h: 900, theme: 'dark', touch: false},
  {w: 1024, h: 768, theme: 'light', touch: true},
  {w: 768, h: 1024, theme: 'light', touch: true},
  {w: 390, h: 844, theme: 'light', touch: true},
  {w: 390, h: 844, theme: 'dark', touch: true},
];
const types = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json'};

function fixtureServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']}).end('');
    if (pathname === '/runtime.js') return res.writeHead(200, {'Content-Type': types['.js'], 'Cache-Control': 'no-store'}).end(runtime);
    if (pathname === '/api/auth/credentials') {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch (_) {}
        if (String(body.password || '').length < 8) return res.writeHead(400, {'Content-Type': 'application/json'}).end(JSON.stringify({detail: '密码至少需要 8 位'}));
        return res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({ok: true, has_password: true}));
      });
      return;
    }
    if (pathname === '/api/client/config' || pathname === '/api/client/apps') {
      return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end(JSON.stringify({
        config: {github_repo: 'fixture/tailai-hub', mirror_mode: 'github_mirror', auto_sync_assets: true,
          ios_testflight_url: '', harmony_store_url: ''}, platforms: {},
      }));
    }
    if (pathname.startsWith('/api/client/releases')) {
      return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end(JSON.stringify({platforms: {}}));
    }
    if (pathname.startsWith('/api/')) return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end('{}');
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      let bytes = fs.readFileSync(file);
      if (pathname === '/') {
        // 页面骨架、样式引用与脚本位置保持生产形态，仅将构建包换为可注夹具入口的源码包。
        bytes = Buffer.from(bytes.toString('utf8').replace(/<script defer src="\/static\/app\.js[^"]*"><\/script>/,
          '<script defer src="/runtime.js"></script><script>window.addEventListener("load",()=>{const t=window.__motionTest;t.state.threadHistoryEnabled=true;t.state.hasPasscode=false;t.state.authInfo={username:"admin"};t.state.threads=[{id:"thread-a",title:"视口验收会话甲",workspace_dir:"/fixture",pinned:0,running:0,updated_at:1700000002},{id:"thread-b",title:"视口验收会话乙",workspace_dir:"/fixture",pinned:0,running:0,updated_at:1700000001}];t.state.workspaces=[{path:"/fixture",name:"验收目录"}];t.state.uiPrefs.sidebar_sort_by="manual";t.state.uiPrefs.sidebar_manual_order=["thread-a","thread-b"];t.state.engineAccounts={};t.state.customProviders=[];t.injectIcons();t.bindEvents();t.syncControlsUI();t.renderThreads();t.initMotionCraft();window.__motionReady=true;});</script>'));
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

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少构建产物 ' + name);
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 花括号不配对');
  assert.ok((css.match(/backdrop-filter\s*:/g) || []).length <= 3, 'backdrop-filter 超过三处');
  assert.match(css, /#historyIdBar,\s*\.history-id-bar/, '会话 ID 条未对齐生产 ID');
  assert.match(css, /\.history-id-actions,\s*\.history-id-btns/, '会话操作按钮未对齐生产类名');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-motion-polish-'));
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
      const audit = async label => {
        const data = await evaluate(`(() => {
          const visible = el => !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
          const fields = [...document.querySelectorAll('input,select,textarea')].filter(visible)
            .filter(el => !['checkbox','radio','hidden'].includes(el.type));
          const fontRequired = innerWidth <= 768 || ${vp.touch ? 'true' : 'false'};
          return {overflow: document.documentElement.scrollWidth - innerWidth,
            fonts: fontRequired ? fields.filter(el => parseFloat(getComputedStyle(el).fontSize) < 16).map(el => el.name || el.id || el.tagName) : []};
        })()`);
        assert.ok(data.overflow <= 1, `${vp.w} ${vp.theme} ${label} 横向溢出 ${data.overflow}`);
        assert.deepEqual(data.fonts, [], `${vp.w} ${vp.theme} ${label} 输入字号不足：${data.fonts.join(',')}`);
        assert.deepEqual(errors, [], `${vp.w} ${vp.theme} ${label} 控制台/页面错误`);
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
        fs.mkdirSync(shotDir, {recursive: true});
        // 等待入场动画完成且合成器提交新画面，避免截到空白首帧或上一帧。
        await pause(settle);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const {data} = await dev('Page.captureScreenshot', {format: 'png', fromSurface: true, captureBeyondViewport: false});
        const file = path.join(shotDir, name);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        assert.ok(fs.statSync(file).size > 1000, '截图为空：' + name);
      };
      try {
        await dev('Page.enable'); await dev('Runtime.enable'); await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        // 无头浏览器不弹剪贴板授权，夹具仅替换写剪贴板能力，仍走生产复制成功回调。
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: "Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{}}});"});
        await dev('Emulation.setDeviceMetricsOverride', {width: vp.w, height: vp.h, deviceScaleFactor: vp.touch ? 2 : 1, mobile: vp.touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: vp.theme}, {name: 'prefers-reduced-motion', value: 'no-preference'}]});
        await dev('Page.navigate', {url: origin + '/'});
        await until(() => evaluate('document.readyState === "complete" && !!window.__motionReady'), '专项页面就绪');
        await evaluate(`window.__motionTest.applyTheme(${JSON.stringify(vp.theme)})`);
        await audit('初始页面');

        // 顶栏刷新仍走生产重载入口，测试钩子仅拦截真实导航并核验图标微旋。
        await evaluate(`window.__motionRefreshHookCalled=false;window.__tailaiReloadHook=()=>{window.__motionRefreshHookCalled=true};document.getElementById('topRefreshBtn').click();`);
        const refresh = await until(() => evaluate(`(() => {const icon=document.querySelector('#topRefreshBtn svg,#topRefreshBtn [data-ic]');return window.__motionRefreshHookCalled&&icon?.classList.contains('mc-spin-once')?{hook:true,spin:true}:null})()`), '顶栏刷新微旋');
        assert.deepEqual(refresh, {hook: true, spin: true}, '顶栏刷新未触发表单重载入口或图标微旋');

        // 一会话操作弹窗：首次播放、关闭立即清理、第二次可靠重播与复制反馈。
        const history = await evaluate(`(() => {
          const t=window.__motionTest,open=document.getElementById('sheetOverlay'),panel=document.getElementById('sheetPanel');
          t.showHistoryMenu('thread-a');
          const first={backdrop:open.classList.contains('mc-backdrop-in'),panel:panel.classList.contains('mc-overlay-in'),
            id:!!document.getElementById('historyIdBar'),copyId:!!document.getElementById('copyHistoryId'),
            copyRef:!!document.getElementById('copyHistoryRef'),groups:document.querySelectorAll('.history-action-group').length,
            btns:document.querySelectorAll('.history-id-btns').length,barDisplay:getComputedStyle(document.getElementById('historyIdBar')).display,
            metaBefore:getComputedStyle(document.querySelector('#historyIdBar > .history-id-meta'),'::before').content,
            copyBorder:(()=>{const s=getComputedStyle(document.getElementById('copyHistoryId'));return [s.borderTopStyle,s.borderTopWidth]})()};
          document.getElementById('sheetCloseBtn').click();
          const closed={hidden:open.hidden,backdrop:open.classList.contains('mc-backdrop-in'),panel:panel.classList.contains('mc-overlay-in')};
          t.showHistoryMenu('thread-a');
          const replay={backdrop:open.classList.contains('mc-backdrop-in'),panel:panel.classList.contains('mc-overlay-in')};
          return {first,closed,replay};
        })()`);
        assert.deepEqual(history.first, {backdrop: true, panel: true, id: true, copyId: true, copyRef: true, groups: 3, btns: 1, barDisplay: 'flex', metaBefore: 'none', copyBorder: ['solid', '1px']}, '会话操作弹窗结构、重复蓝点或复制按钮边框异常');
        assert.deepEqual(history.closed, {hidden: true, backdrop: false, panel: false}, '关闭后动画类未立即移除');
        assert.deepEqual(history.replay, {backdrop: true, panel: true}, '第二次打开未可靠重播');
        // 在 360ms 自动关闭前截取完整弹窗，再立即断言复制反馈。
        if (vp.w === 1440 && vp.theme === 'light') await screenshot('1_history_menu_desktop.png');
        await click('#copyHistoryId');
        const copied = await evaluate(`({done:document.getElementById('copyHistoryId').classList.contains('mc-copy-done'),flash:document.getElementById('historyIdBar').classList.contains('mc-copy-flash')})`);
        assert.deepEqual(copied, {done: true, flash: true}, '复制反馈或标识条扫光缺失');
        await evaluate('document.getElementById("sheetOverlay").hidden=true');
        await audit('会话操作弹窗');

        // 二设置导航与分段滑块、安全页签、短密码错误与摇动。
        await evaluate(`(() => {const toast=document.getElementById('uxToast');if(toast)toast.hidden=true;window.__motionTest.openSettingsSheet("general");})()`);
        await pause(160);
        await evaluate(`(() => {const fold=document.getElementById('advancedContextFold');if(fold&&!fold.open){const summary=fold.querySelector(':scope > summary');if(summary)summary.click();}})()`);
        await until(() => evaluate(`document.getElementById('advancedContextFold')?.open === true`), '高级上下文折叠展开');
        const sliders = await evaluate(`({nav:!!document.querySelector('.settings-nav-list > .mc-pill-slider'),seg:!!document.querySelector('.setting-seg > .mc-pill-slider'),
          navOpacity:document.querySelector('.settings-nav-list > .mc-pill-slider')?.style.opacity,segOpacity:document.querySelector('.setting-seg > .mc-pill-slider')?.style.opacity,
          navSize:(()=>{const r=document.querySelector('.settings-nav-list > .mc-pill-slider')?.getBoundingClientRect();return r?[r.width,r.height]:[0,0]})(),
          segSize:(()=>{const r=document.querySelector('.setting-seg > .mc-pill-slider')?.getBoundingClientRect();return r?[r.width,r.height]:[0,0]})()})`);
        assert.ok(sliders.nav && sliders.seg && sliders.navOpacity === '1' && sliders.segOpacity === '1' && sliders.navSize.every(n => n > 0) && sliders.segSize.every(n => n > 0), '共享滑块缺失、隐藏或尺寸为零：' + JSON.stringify(sliders));
        if (vp.w === 1440 && vp.theme === 'light') {
          const general = await evaluate(`(() => {const pane=document.getElementById('settingsPane');return {tab:pane.dataset.tab,
            segments:pane.querySelectorAll('.setting-seg').length,switches:pane.querySelectorAll('.setting-switch').length,
            capsules:pane.querySelectorAll('.hud-capsule-picks button').length,selects:pane.querySelectorAll('.setting-select').length,
            sliders:[...pane.querySelectorAll('.setting-seg > .mc-pill-slider')].every(el=>el.style.opacity==='1')}})()`);
          assert.deepEqual(general, {tab: 'general', segments: 5, switches: 3, capsules: 5, selects: 2, sliders: true}, '通用与外观截图控件不完整：' + JSON.stringify(general));
          const framing = await evaluate(`(() => {const pane=document.getElementById('settingsPane'),r=pane.getBoundingClientRect(),max=pane.scrollHeight-pane.clientHeight;
            const visible=el=>{const b=el.getBoundingClientRect();return b.width>0&&b.height>0&&b.bottom>r.top&&b.top<r.bottom};
            let best=null;for(let top=0;top<=max;top+=10){pane.scrollTop=top;const row={segments:[...pane.querySelectorAll('.setting-seg')].filter(visible).length,
              switches:[...pane.querySelectorAll('.setting-switch')].filter(visible).length,capsules:[...pane.querySelectorAll('.hud-capsule-picks button')].filter(visible).length,
              selects:[...pane.querySelectorAll('.setting-select')].filter(visible).length,scrollTop:top};
              const score=Math.min(row.segments,2)*100+Math.min(row.switches,2)*20+Math.min(row.capsules,4)*10+Math.min(row.selects,1)*50;
              if(!best||score>best.score)best={...row,score};if(row.segments>=2&&row.switches>=2&&row.capsules>=4&&row.selects>=1){best={...row,score};break;}}
            pane.scrollTop=best.scrollTop;return best})()`);
          await pause(60);
          assert.ok(framing.segments >= 2 && framing.switches >= 2 && framing.capsules >= 4, '通用设置截图取景未同时覆盖分段、开关与胶囊：' + JSON.stringify(framing));
          await screenshot('6_general_settings_desktop.png');
          const selectVisible = await evaluate(`(() => {const pane=document.getElementById('settingsPane'),select=document.getElementById('autoTitleEngineSel');if(!select)return false;select.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const b=select.getBoundingClientRect(),p=pane.getBoundingClientRect();return b.width>0&&b.height>0&&b.top>=p.top&&b.bottom<=p.bottom;})()`);
          assert.equal(selectVisible, true, '展开高级上下文后总结渠道下拉框应可见可操作');
          await evaluate(`document.getElementById('settingsPane').scrollTop=0`);
          // 待办发送后切换对话：默认选中 Enter，点击切换持久化 localStorage 并触发即时保存反馈。
          assert.equal(await evaluate(`document.querySelector('[data-setting="send_next_mode"][data-value="enter"]')?.getAttribute('aria-pressed')`), 'true', '待办切换默认应选中 Enter');
          await click('[data-setting="send_next_mode"][data-value="ctrl_enter"]');
          const nextCtrl = await evaluate(`({stored:localStorage.getItem('tailai:send_next_mode'),pressed:document.querySelector('[data-setting="send_next_mode"][data-value="ctrl_enter"]')?.getAttribute('aria-pressed'),flash:document.getElementById('settingsSaveBar')?.dataset.savedFlash??null})`);
          assert.equal(nextCtrl.stored, 'ctrl_enter', '切换 Ctrl+Enter 应写入 tailai:send_next_mode');
          assert.equal(nextCtrl.pressed, 'true', 'Ctrl+Enter 分段应变为激活态');
          assert.equal(nextCtrl.flash, 'true', '切换后应触发即时保存反馈');
          await click('[data-setting="send_next_mode"][data-value="off"]');
          const nextOff = await evaluate(`({stored:localStorage.getItem('tailai:send_next_mode'),pressed:document.querySelector('[data-setting="send_next_mode"][data-value="off"]')?.getAttribute('aria-pressed')})`);
          assert.equal(nextOff.stored, 'off', '切换关闭应写入 tailai:send_next_mode');
          assert.equal(nextOff.pressed, 'true', '关闭分段应变为激活态');
          await click('[data-setting="send_next_mode"][data-value="enter"]');
          assert.equal(await evaluate(`localStorage.getItem('tailai:send_next_mode')`), 'enter', '还原默认 Enter');
        }
        const before = await evaluate(`(() => {const r=document.querySelector('.settings-nav-list > .mc-pill-slider').getBoundingClientRect();return [r.x,r.y]})()`);
        const beforeTransform = await evaluate(`document.querySelector('.settings-nav-list > .mc-pill-slider').style.transform`);
        await click('[data-settings-tab="system"]');
        await pause(60);
        const security = await evaluate(`(() => {const p=document.querySelector('.mc-pill-slider')?.getBoundingClientRect();const nav=document.querySelector('.settings-nav-list > .mc-pill-slider').getBoundingClientRect();
          return {tab:document.getElementById('settingsPane').dataset.tab,heading:document.querySelector('#settingsPane h3').textContent,
            x:nav.x,y:nav.y,pane:document.querySelector('.settings-pane-body').classList.contains('mc-pane-in'),form:!!document.getElementById('passForm')};})()`);
        assert.equal(security.tab, 'system'); assert.equal(security.heading, '安全与管理'); assert.ok(security.form && security.pane, '安全与管理登录表单或面板入场缺失');
        // 横向导航滚动会抵消屏幕位移，因此同时核验本地 transform 与激活项几何。
        await pause(420);
        const moved = await evaluate(`(() => {const host=document.querySelector('.settings-nav-list'),pill=host.querySelector('.mc-pill-slider'),r=pill.getBoundingClientRect(),a=host.querySelector('[aria-pressed="true"]').getBoundingClientRect(),h=host.getBoundingClientRect();
          return {rect:[r.x,r.y],local:[a.x-h.x+host.scrollLeft,a.y-h.y+host.scrollTop],transform:pill.style.transform,opacity:pill.style.opacity,scrollLeft:host.scrollLeft};})()`);
        assert.ok(moved.opacity === '1' && moved.transform && (moved.transform !== beforeTransform || Math.abs(moved.rect[0] - before[0]) > 1 || Math.abs(moved.rect[1] - before[1]) > 1),
          '设置导航滑块坐标未变化或不可见：' + JSON.stringify({before, beforeTransform, moved}));
        await evaluate(`(() => {const p=document.getElementById('passInp');p.value='123';document.getElementById('passForm').requestSubmit();})()`);
        const auth = await until(() => evaluate(`(() => {const e=document.getElementById('authFormErr'),f=document.getElementById('passForm');return !e.hidden&&e.textContent.trim()&&f.classList.contains('mc-shake')?{visible:!e.hidden,text:e.textContent,shake:true}:null})()`), '短密码错误与摇动');
        assert.ok(auth.visible && auth.shake && auth.text, '短密码未显示错误或触发动效');
        if (vp.w === 1440 && vp.theme === 'light') await screenshot('2_settings_security_desktop.png', 440);
        await audit('设置安全与管理');

        // 三更新源折叠与表单控件。
        await click('#clientSyncFold > summary');
        await pause(70);
        const controls = await evaluate(`({open:document.getElementById('clientSyncFold').open,
          fold:document.querySelector('#clientSyncFold > .setting-fold-body').classList.contains('mc-fold-open'),
          arrowZ:(()=>{const s=getComputedStyle(document.querySelector('#clientSyncFold > summary'),'::before');const a=getComputedStyle(document.querySelector('#clientSyncFold > summary'),'::after');return [Number(s.zIndex),Number(a.zIndex)]})(),
          selectAppearance:getComputedStyle(document.querySelector('select[name="mirror_mode"]')).appearance,
          selectFont:parseFloat(getComputedStyle(document.querySelector('select[name="mirror_mode"]')).fontSize),
          checkAppearance:getComputedStyle(document.querySelector('input[name="auto_sync_assets"]')).appearance,
          ptyCheckAppearance:getComputedStyle(document.getElementById('ptyCmdFillOnly')).appearance,
          before:document.querySelector('input[name="auto_sync_assets"]').checked})`);
        assert.ok(controls.open && controls.fold, '更新源折叠内容未触发展开动效');
        assert.ok(controls.arrowZ[0] > controls.arrowZ[1], '折叠箭头被实色底盒遮盖：' + JSON.stringify(controls.arrowZ));
        assert.equal(controls.selectAppearance, 'none'); assert.ok(controls.selectFont >= 16, '镜像模式下拉框字号不足');
        assert.equal(controls.checkAppearance, 'none'); assert.equal(controls.ptyCheckAppearance, 'none', '终端仅填入复选框未统一外观');
        await click('input[name="auto_sync_assets"]');
        assert.equal(await evaluate('document.querySelector(\'input[name="auto_sync_assets"]\').checked'), !controls.before, '自动同步勾选点击未切换');
        if (vp.w === 1440 && vp.theme === 'light') await screenshot('3_settings_client_fold_desktop.png');
        await audit('更新源与控件');

        // 四报错横幅：六组视口均逐项严格核验垂直中心与零横向溢出。
        await evaluate(`document.getElementById('sheetOverlay').hidden=true`);
        const banner = await evaluate(`(() => {
          const host=document.createElement('div');host.className='turn-assistant';host.innerHTML='<div class="turn-body">'+window.__motionTest.renderErrorCard({error_text:${JSON.stringify(errorText)},engine:'agy'},true,()=>'↻ 重试')+'</div>';
          document.getElementById('mainStage').classList.remove('is-empty');
          document.getElementById('chatStream').replaceChildren(host);host.scrollIntoView({block:'center',behavior:'instant'});
          const main=host.querySelector('.err-main'),r=main.getBoundingClientRect(),center=r.y+r.height/2;
          const offsets={};for(const sel of ['.err-main','.err-mark','.err-copy','.err-actions']){const b=host.querySelector(sel).getBoundingClientRect();offsets[sel]=Math.abs((b.y+b.height/2)-center);}
          return {offsets,text:host.querySelector('.err-copy').textContent,retry:host.querySelector('.err-actions').textContent,overflow:document.documentElement.scrollWidth-innerWidth,
            visible:r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight+1};
        })()`);
        assert.ok(banner.visible, '报错横幅未实际渲染或不在视口内');
        for (const [selector, offset] of Object.entries(banner.offsets)) assert.ok(offset <= 3, `${vp.w} ${selector} 垂直中心偏差 ${offset}px`);
        assert.match(banner.text, /PERMISSION_DENIED \(code 403\)/); assert.match(banner.retry, /↻ 重试/); assert.ok(banner.overflow <= 1, '报错横幅横向溢出');
        if (vp.w === 1440 && vp.theme === 'light') await screenshot('4_error_banner_center_desktop.png');
        const errorFold = await evaluate(`(async () => {const host=document.querySelector('#chatStream .turn-assistant .turn-body'),details=document.createElement('details');
          details.className='err-details';details.innerHTML='<summary>查看技术详情</summary><pre>fixture detail</pre>';host.appendChild(details);details.querySelector('summary').click();
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const result={open:details.open,animated:details.querySelector('pre').classList.contains('mc-fold-open')};details.remove();return result})()`);
        assert.deepEqual(errorFold, {open: true, animated: true}, '报错技术详情展开未触发折叠动效');
        await audit('报错横幅');

        // 五显式上移/下移 FLIP：真实生产排序与渲染路径，并断言最终顺序。
        const flip = await evaluate(`(async () => {
          const t=window.__motionTest,ids=()=>[...document.querySelectorAll('#threadList [data-tid]')].map(el=>el.dataset.tid);
          const sleep=ms=>new Promise(r=>setTimeout(r,ms));const before=ids();
          t.moveSidebarThread('thread-a',1);await sleep(360);const down=ids();
          t.moveSidebarThread('thread-a',-1);await sleep(360);const up=ids();
          return {before,down,up,styles:[...document.querySelectorAll('#threadList [data-tid]')].every(el=>!el.style.transform)};
        })()`);
        assert.deepEqual(flip.before, ['thread-a', 'thread-b']); assert.deepEqual(flip.down, ['thread-b', 'thread-a']); assert.deepEqual(flip.up, ['thread-a', 'thread-b']);
        assert.ok(flip.styles, 'FLIP 结束后仍残留行内 transform');

        // 六处新增浮层/抽屉：正常播放，暂停与减弱动态效果时动画归零但内容仍可见。
        const overlayMotion = async () => evaluate(`(async () => {const ids=['overviewDrawer','selectionPopover','ptyLoginMenu','lockOverlay'];
          document.getElementById('ptyOverlay').hidden=false;for(const id of ids)document.getElementById(id).hidden=false;
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          const rows=ids.map(id=>{const el=document.getElementById(id),s=getComputedStyle(el),content=id==='lockOverlay'?el.querySelector('.lock-dialog'):id==='overviewDrawer'?el.querySelector('header'):id==='selectionPopover'?el.querySelector('#selCopyBtn'):el.querySelector('#ptyLoginGrid');
            return {id,animation:s.animationName,visible:!!el.getClientRects().length&&s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity)>0,
              contentVisible:!!content?.getClientRects().length&&getComputedStyle(content).display!=='none'&&getComputedStyle(content).visibility!=='hidden'};});
          for(const id of ids)document.getElementById(id).hidden=true;document.getElementById('ptyOverlay').hidden=true;return rows})()`);
        const assertOverlayMotion = (rows, animated, label) => {
          for (const row of rows) {
            assert.equal(row.animation !== 'none', animated, `${label} ${row.id} 动画状态异常：${JSON.stringify(row)}`);
            if (!animated) assert.ok(row.visible && row.contentVisible, `${label} ${row.id} 内容被隐藏：${JSON.stringify(row)}`);
          }
        };
        assertOverlayMotion(await overlayMotion(), true, '正常动效');
        await evaluate(`document.documentElement.classList.add('mc-paused')`);
        assertOverlayMotion(await overlayMotion(), false, 'mc-paused');
        await evaluate(`document.documentElement.classList.remove('mc-paused')`);

        // 七主线程响应与减弱动画降级。
        const responsive = await evaluate(`new Promise(resolve=>{const start=performance.now();let frames=0;const tick=()=>{frames++;if(frames===8)resolve(performance.now()-start);else requestAnimationFrame(tick)};requestAnimationFrame(tick);setTimeout(()=>resolve(9999),1500)})`);
        assert.ok(responsive < 1200, '主线程响应异常：' + responsive + 'ms');
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: vp.theme}, {name: 'prefers-reduced-motion', value: 'reduce'}]});
        await pause(60);
        assertOverlayMotion(await overlayMotion(), false, 'prefers-reduced-motion');
        await evaluate('window.__motionTest.showHistoryMenu("thread-a")');
        const reduced = await evaluate(`({matches:matchMedia('(prefers-reduced-motion: reduce)').matches,
          backdrop:document.getElementById('sheetOverlay').classList.contains('mc-backdrop-in'),
          panel:document.getElementById('sheetPanel').classList.contains('mc-overlay-in'),
          residual:document.querySelectorAll('.mc-backdrop-in,.mc-overlay-in,.mc-pane-in,.mc-fold-open,.mc-copy-done,.mc-copy-flash').length,
          transition:getComputedStyle(document.querySelector('.mc-pill-slider')).transitionDuration})`);
        assert.deepEqual(reduced, {matches: true, backdrop: false, panel: false, residual: 0, transition: '0s'}, '减弱动画模式未正确降级或残留动画类');
        await audit('减弱动画与主线程');

        // 手机深色设置页截图须在减弱动画恢复后重开，确保显示真实完整设置内容。
        if (vp.w === 390 && vp.theme === 'dark') {
          await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: vp.theme}, {name: 'prefers-reduced-motion', value: 'no-preference'}]});
          // 最终设置页截图清理上一场景的消息与提示，避免无关内容穿透到背景。
          await evaluate(`document.getElementById('chatStream').replaceChildren();document.getElementById('mainStage').classList.add('is-empty');
            const toast=document.getElementById('uxToast');if(toast)toast.hidden=true;`);
          await pause(50); await evaluate('window.__motionTest.openSettingsSheet("system")'); await pause(100);
          const mobileSlider = await evaluate(`(() => {const el=document.querySelector('.settings-nav-list > .mc-pill-slider');return {shadow:getComputedStyle(el).boxShadow,opacity:el.style.opacity}})()`);
          assert.equal(mobileSlider.opacity, '1'); assert.ok(!mobileSlider.shadow.includes('3px 0px'), '手机设置滑块仍存在左侧竖线：' + mobileSlider.shadow);
          await screenshot('5_mobile_390_dark_settings.png');
          await audit('手机深色设置截图');
        }
        console.log(`专项通过 ${vp.w}×${vp.h} ${vp.theme}：弹窗重播/复制/滑块/安全/折叠控件/浮层降级/刷新微旋/居中偏差${JSON.stringify(banner.offsets)}/FLIP/减弱动画/0错误0溢出`);
      } finally { await call('Target.disposeBrowserContext', {browserContextId}); }
    }
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) { const stopped = once(browser, 'close'); browser.kill('SIGKILL'); await stopped; }
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
