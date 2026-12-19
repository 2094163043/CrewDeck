'use strict';
// iPad 窄侧栏抖动修复回归：生产源码 + 真实页面与样式 + 本地接口桩，不访问或重启后端。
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
// 动态提取构建脚本中的固定模块清单，避免测试内再维护一份副本。
const buildSource = fs.readFileSync(path.join(root, 'scripts/build_app_js.mjs'), 'utf8');
const moduleMatch = buildSource.match(/const modules = \[([\s\S]*?)\]\.map/);
assert.ok(moduleMatch, '未能在 scripts/build_app_js.mjs 中定位 modules 数组');
const moduleNames = (moduleMatch[1].match(/'([^']+)'/g) || []).map(text => text.slice(1, -1));
assert.ok(moduleNames.includes('90_events_init') && moduleNames.includes('70_pty_bootstrap'), '模块清单不完整');

// 拼接源码包为 /runtime.js，并把 90_events_init 的生产启动入口替换为测试探针。
const runtime = "(() => {\n'use strict';\n" + moduleNames.map(name => {
  const source = fs.readFileSync(path.join(staticDir, 'src', name + '.js'), 'utf8');
  if (name === '90_events_init') {
    assert.ok(source.includes('  init();'), '事件模块启动入口已变化，请重新核对夹具');
    return source.replace('  init();', `window.__probe = {state, getRenderThreads: () => renderThreads, syncSelectedRow,
  selectThread, moveSidebarThread, bindEvents, injectIcons, initUxEnhancements, initMotionCraft, renderStream};`);
  }
  return source;
}).join('') + '\n})();';

// 静态断言：70_pty_bootstrap 的 focusout 守卫必须同时校验软键盘态与文本输入目标。
const ptySource = fs.readFileSync(path.join(staticDir, 'src', '70_pty_bootstrap.js'), 'utf8');
assert.match(ptySource, /isTextInputTarget/, '缺少 isTextInputTarget 判定');
assert.match(ptySource, /addEventListener\('focusout'[\s\S]{0,200}is-vk-open'\)\|\|isTextInputTarget/,
  'focusout 监听未同时校验 is-vk-open 与 isTextInputTarget');

// 12 条会话：t0-t4 运行中、t5-t11 已完成，默认激活 t6；另备 8 条历史消息。
// 时间戳取当前时刻（同日），使 fmtShortTime 输出短时分，贴近真实使用形态。
const nowSec = Math.floor(Date.now() / 1000);
const threads = Array.from({length: 12}, (_, i) => ({id: 't' + i, title: '回归验收会话序号' + i, workspace_dir: '/fixture', pinned: 0,
  running: i < 5, last_status: i < 5 ? 'running' : 'done', last_started_at: nowSec - 300,
  last_done_at: i < 5 ? 0 : nowSec - i * 60, updated_at: nowSec - i * 60, message_count: 8, unread_done: 0, preferred_engine: 'agy'}));
const messages = Array.from({length: 8}, (_, i) => ({id: 'm' + i, role: i % 2 ? 'assistant' : 'user', status: 'done', engine: 'agy',
  created_at: 1699990000 + i,
  content: i % 2 ? '第 ' + i + ' 条助手回复，用于撑起聊天流高度与首帧定位断言。' : '第 ' + i + ' 条用户提问，验证内容可见性。'}));
const detailVersion = id => createHash('sha256').update('jitter:' + id).digest('hex');
const types = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json'};

function fixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']}).end('');
    if (pathname === '/runtime.js') return res.writeHead(200, {'Content-Type': types['.js'], 'Cache-Control': 'no-store'}).end(runtime);
    // 会话详情桩：支持 known_version 命中 unchanged 短路，供空闲预热与点击切换全链路使用。
    const detail = pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (detail) {
      const thread = threads.find(item => item.id === decodeURIComponent(detail[1]));
      if (!thread) return res.writeHead(404, {'Content-Type': 'application/json'}).end('{}');
      const version = detailVersion(thread.id);
      const detailMessages = [{id: 'd1', role: 'user', status: 'done', created_at: 1700000099, content: 't8 详情消息一', engine: 'agy'},
        {id: 'd2', role: 'assistant', status: 'done', created_at: 1700000100, content: 't8 详情消息二', engine: 'agy'}];
      const payload = url.searchParams.get('known_version') === version
        ? {unchanged: true, version} : {thread, messages: detailMessages, before: null, compact_events: [], version};
      return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end(JSON.stringify(payload));
    }
    if (pathname.startsWith('/api/')) return res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}).end('{}');
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/static\//, '');
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      let bytes = fs.readFileSync(file);
      if (pathname === '/') {
        // 页面骨架保持生产形态，仅替换构建包并播种状态：12 条会话 + 8 条历史消息 + 平铺排序。
        bytes = Buffer.from(bytes.toString('utf8').replace(/<script defer src="\/static\/app\.js[^"]*"><\/script>/,
          `<script defer src="/runtime.js"></script><script>window.addEventListener("load",()=>{const t=window.__probe,s=t.state;
          s.threadHistoryEnabled=true;s.hasPasscode=false;s.authInfo={username:"admin"};s.engineAccounts={};s.customProviders=[];
          s.threads=${JSON.stringify(threads)};s.workspaces=[{path:"/fixture",name:"验收目录"}];s.messages=${JSON.stringify(messages)};
          s.uiPrefs.sidebar_sort_by="manual";s.uiPrefs.sidebar_group_by="none";s.uiPrefs.sidebar_mode="flat";
          s.uiPrefs.sidebar_manual_order=${JSON.stringify(threads.map(item => item.id))};
          s.activeThreadId="t6";s.activeThread=s.threads.find(item=>item.id==="t6");
          t.injectIcons();t.bindEvents();t.initUxEnhancements();t.initMotionCraft();t.getRenderThreads()();t.syncSelectedRow();t.renderStream();window.__probeReady=true;});</script>`));
      }
      return res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store'}).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  return {server, close() { server.close(); server.closeAllConnections(); }};
}

let eventHandler = null; function connect(browser) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0'); partial = frames.pop();
    for (const text of frames) { const message = JSON.parse(text); pending.get(message.id)?.(message); eventHandler?.(message, message.sessionId); }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error('调试超时：' + method)); }, 8000);
    pending.set(id, message => { clearTimeout(timer); pending.delete(id); message.error ? reject(new Error(method + ': ' + message.error.message)) : resolve(message.result); });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(evaluate, expression, label, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await evaluate(expression); if (value) return value; await pause(35); }
  const errors = evaluate.errors || [];
  throw new Error('等待超时：' + label + (errors.length ? '；页面错误：' + errors.join(' | ') : ''));
}

const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
// 视口 1/2：iPad 1024×768 两种 is-apple-touch 形态；视口 3：桌面 1440×900。
const viewports = [
  {label: 'iPad 纯触屏', w: 1024, h: 768, mobile: true, touch: true, mac: true, apple: true},
  {label: 'iPad 外接键鼠', w: 1024, h: 768, mobile: false, touch: false, mac: true, apple: true},
  {label: '桌面 1440x900', w: 1440, h: 900, mobile: false, touch: false, mac: false, apple: false},
];

async function main() {
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ipad-jitter-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1'); await once(fixture.server, 'listening');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    const call = connect(browser);
    for (const vp of viewports) {
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const pageErrors = [];
      // 只采集当前视口会话的页面异常与控制台错误，超时信息自动附带，便于定位夹具问题。
      eventHandler = (message, sid) => {
        if (sid && sid !== sessionId) return;
        if (message.method === 'Runtime.exceptionThrown') pageErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
        else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') pageErrors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      }; evaluate.errors = pageErrors;
      await dev('Page.enable'); await dev('Runtime.enable'); await dev('Network.enable');
      await dev('Network.setBypassServiceWorker', {bypass: true});
      await dev('Emulation.setDeviceMetricsOverride', {width: vp.w, height: vp.h, deviceScaleFactor: vp.mobile ? 2 : 1, mobile: vp.mobile});
      await dev('Emulation.setTouchEmulationEnabled', {enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1});
      if (vp.mac) await dev('Emulation.setUserAgentOverride', {userAgent: MAC_UA, platform: 'MacIntel'});
      await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: 'light'}, {name: 'prefers-reduced-motion', value: 'no-preference'}]});
      await dev('Page.navigate', {url: origin + '/'});
      await until(evaluate, 'document.readyState === "complete" && !!window.__probeReady', vp.label + ' 页面就绪');

      // a) 确保 is-apple-touch 形态与视口约定一致；b) 列表容器保留 overscroll-behavior:contain 但不得挂 contain:layout paint。
      const apple = await evaluate(`document.documentElement.classList.${vp.apple ? "add" : "remove"}('is-apple-touch'), document.documentElement.classList.contains('is-apple-touch')`);
      assert.equal(apple, vp.apple, vp.label + ' is-apple-touch 状态异常');
      const listStyle = await evaluate(`(() => {const s=getComputedStyle(document.getElementById('threadList'));return {contain:s.contain, overscroll:s.overscrollBehavior}})()`);
      assert.notEqual(listStyle.contain, 'layout paint', vp.label + ' threadList 仍带 contain:layout paint');
      assert.equal(listStyle.overscroll, 'contain', vp.label + ' threadList 缺少 overscroll-behavior:contain');
      // c) 首条历史消息卡内容可见性：iPad 两模式 visible，桌面 auto。
      const cardVisibility = await until(evaluate, `(() => {const card=[...document.querySelectorAll('#chatStream > *')]
        .find(el=>el.classList.contains('turn-user')||el.classList.contains('turn-assistant'));
        return card?getComputedStyle(card).contentVisibility:null})()`, vp.label + ' 首条历史消息卡渲染');
      assert.equal(cardVisibility, vp.apple ? 'visible' : 'auto', vp.label + ' 聊天流首卡 content-visibility 异常：' + cardVisibility);

      // d) 点击 t8 从 t6 切换：行几何零抖动（top/height 变化均 <=0.5px）且激活态正确。
      const rowRects = id => `(()=>{const r=document.querySelector('#threadList [data-tid="${id}"]').getBoundingClientRect();return [r.top,r.height]})()`;
      const geomExpr = `JSON.stringify({t6:${rowRects('t6')},t7:${rowRects('t7')},t8:${rowRects('t8')}})`;
      const before = JSON.parse(await evaluate(geomExpr));      const point = await evaluate(`(()=>{const el=document.querySelector('#threadList [data-tid="t8"]');const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      if (vp.touch) { await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]}); await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []}); }
      else { await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1}); await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1}); }
      await until(evaluate, 'window.__probe.state.activeThreadId === "t8"', vp.label + ' 激活 t8');
      await pause(450);
      const after = JSON.parse(await evaluate(geomExpr));
      for (const id of ['t6', 't7', 't8']) for (const [index, metric] of ['top', 'height'].entries())
        assert.ok(Math.abs(after[id][index] - before[id][index]) <= 0.5,
          vp.label + ' 切换会话后 ' + id + ' 行 ' + metric + ' 抖动超差：' + before[id] + ' -> ' + after[id]);

      // e) 运行中行 t0 的 runText 文案切换不得改变行高（三者行高差 <=0.5px）。
      const clockHeights = [];
      for (const text of ['思考中 · 9s', '工具执行中 · 1m 10s · ≈ 12.3k tok', '工具执行中 · 12m 59s · ≈ 123.4k tok'])
        clockHeights.push(await evaluate(`(()=>{document.querySelector('#threadList [data-tid="t0"] [data-run-clock]').textContent=${JSON.stringify(text)};
          return document.querySelector('#threadList [data-tid="t0"]').getBoundingClientRect().height})()`));
      assert.ok(Math.max(...clockHeights) - Math.min(...clockHeights) <= 0.5, vp.label + ' runText 切换行高抖动：' + clockHeights.join(','));
      // f) iPad 两模式窄侧栏行内细节：标题宽度、时间可见、仅显“更多”按钮。
      if (vp.apple) {
        const rowDetail = await evaluate(`(()=>{const row=document.querySelector('#threadList [data-tid="t7"]');
          const dels=[...row.querySelectorAll('.thread-del')].filter(el=>!el.classList.contains('history-more'));
          const style=el=>getComputedStyle(el);return {title:style(row.querySelector('.thread-row-title')).width.slice(0,-2)*1,
            time:style(row.querySelector('.thread-time')).display, more:style(row.querySelector('.history-more')).opacity,
            othersHidden:dels.length>0&&dels.every(el=>style(el).display==='none')}})()`);
        assert.ok(rowDetail.title >= 80, vp.label + ' 标题宽度不足 80px：' + rowDetail.title);
        assert.notEqual(rowDetail.time, 'none', vp.label + ' thread-time 不可见');
        assert.equal(rowDetail.more, '1', vp.label + ' history-more 透明度异常'); assert.ok(rowDetail.othersHidden, vp.label + ' 其余 thread-del 未隐藏');
      }

      // g) renderThreads 未被 84 劫持：探针函数无 __uxFlipWrapped 标记；高频重绘零残留行内 transform。
      assert.ok(!await evaluate('window.__probe.getRenderThreads().__uxFlipWrapped'), vp.label + ' renderThreads 被 FLIP 包装劫持');
      // 间隔 40ms 连调两次真实重绘，随后统一断言无行内 transform 残留。
      await evaluate(`(async()=>{const rt=window.__probe.getRenderThreads();rt();await new Promise(r=>setTimeout(r,40));rt();await new Promise(r=>setTimeout(r,40));})()`);      const transformResidue = await evaluate(`(()=>{const rows=document.querySelectorAll('#threadList .thread-row');
        return {count:rows.length, dirty:[...rows].filter(el=>el.style.transform).length}})()`);
      assert.equal(transformResidue.count, 12, vp.label + ' 重绘后会话行数量异常'); assert.equal(transformResidue.dirty, 0, vp.label + ' 高频重绘残留行内 transform');

      // h) 滑块：同激活项数字变化静默落位，保持 mc-no-anim 且不挂 mc-sl-animate。
      await evaluate(`(()=>{document.getElementById('cloudThreadCount').textContent='453';window.TailMotion?.syncSliders?.()})()`);
      await pause(120);
      const slider = await evaluate(`(()=>{const pill=document.querySelector('.side-scope-tabs .mc-pill-slider');
        return {noAnim:pill.classList.contains('mc-no-anim'), anim:pill.classList.contains('mc-sl-animate')}})()`);
      assert.deepEqual(slider, {noAnim: true, anim: false}, vp.label + ' 滑块未保持静默落位：' + JSON.stringify(slider));
      console.log('通过：' + vp.label);
    }
  } finally {
    // 先等浏览器进程真正退出再清理，避免子进程在删除过程中重建 profile 文件。
    if (browser) { browser.kill(); await once(browser, 'exit').catch(() => {}); }
    fixture.close();
    fs.rmSync(profile, {recursive: true, force: true}); // 结束时彻底清理临时 profile 目录。
  }
  console.log('iPad 窄侧栏抖动修复回归全部通过');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
