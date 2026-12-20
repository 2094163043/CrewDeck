'use strict';
// 方案 A 单浮层双页签与历史附件清洗：真实 Chromium、八种视口、深层交互与实拍截图验收。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const shotDir = path.join(root, 'backups/model-mode-merge-20261209/screenshots');
const polishShotDir = path.join(root, 'backups/model-mode-polish-20261209/screenshots');
const rwShotDir = path.join(root, 'backups/rw-exec-mode-20261209/shots');
const expectedShots = ['desktop-light-main.png', 'desktop-light-subagent.png', 'desktop-dark-subagent.png',
  'ipad-portrait-subagent.png', 'mobile-390-main.png', 'mobile-390-subagent.png', 'desktop-user-bubble-clean.png'];
const expectedPolishShots = ['desktop-light-delegate-bar.png', 'desktop-light-delegate-main.png',
  'desktop-light-delegate-subagent.png', 'desktop-dark-delegate-subagent.png',
  'ipad-portrait-delegate-subagent.png', 'mobile-390-delegate-subagent.png'];
const expectedRwShots = ['desktop-light-rw-mode.png', 'desktop-dark-rw-mode.png',
  'ipad-landscape-rw-mode.png', 'ipad-portrait-rw-mode.png',
  'mobile-390-rw-mode.png', 'mobile-320-rw-mode.png'];
const mime = { '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, timeout = 8000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await sleep(35); }
  throw last || new Error('等待超时：' + label);
}
function wsSend(socket, data) {
  const b = Buffer.from(JSON.stringify(data)), n = b.length;
  const h = n < 126 ? Buffer.from([129, n]) : Buffer.from([129, 126, n >> 8, n & 255]);
  socket.write(Buffer.concat([h, b]));
}
function createFixture() {
  const agy = Array.from({ length: 10 }, (_, i) => ({ id: `gemini-4-${i + 1}`, label: `Gemini 模型 ${i + 1}` }));
  const codex = Array.from({ length: 10 }, (_, i) => ({ id: i === 0 ? 'gpt-5.4' : `codex-${i}`, label: i === 0 ? 'GPT-5.4' : `Codex ${i}`, efforts: ['', 'low', 'medium', 'high', 'xhigh'] }));
  const engines = [
    { id: 'agy', name: 'AGY', logged_in: true, installed: true, default_model: 'gemini-4-1', preset_models: agy, efforts: [''] },
    { id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5.4', preset_models: codex, efforts: ['', 'low', 'medium', 'high', 'xhigh'] },
    { id: 'droid', name: 'Droid', logged_in: true, installed: true, default_model: 'droid-1', preset_models: [{ id: 'droid-1', label: 'Droid 1' }], efforts: [''] },
    { id: 'workbuddy', name: 'WorkBuddy', logged_in: true, installed: true, default_model: 'wb-1', preset_models: [{ id: 'wb-1', label: 'WB 1' }], efforts: [''] },
    { id: 'pi', name: 'Pi', logged_in: true, installed: true, default_model: 'step-5', preset_models: [{ id: 'step-5', label: 'Step 5' }], efforts: ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
    ...['claude', 'kimi', 'glm', 'muse', 'qwen', 'deepseek'].map(id => ({ id, name: id, logged_in: false, installed: true, default_model: id + '-1', preset_models: [{ id: id + '-1', label: id + ' 1' }], efforts: [''] })),
  ];
  const engineAccounts = {
    agy: { active: 'official', items: [{ id: 'five', name: '5x' }, { id: 'official', name: '20X 官方' }] },
    codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }, { id: 'work', name: '工作账号' }] },
    pi: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  };
  const uiPrefs = { selected_engine: 'agy', selected_model: 'gemini-4-1', selected_effort: '', selected_exit: 'auto',
    default_subagent: 'codex', default_subagent_model: 'gpt-5.4', default_subagent_effort: 'high', default_subagent_account: '',
    delegate_review_rounds: 2, default_subagent_timeout: 360, subagent_lock_wait_sec: 180, delegate_max_parallel: 4,
    subagent_escalate_effort: true, agy_native_orchestrator: false,
    subagent_models: { pi: { model: 'step-5', effort: '' } }, engine_models: { pi: { model: 'step-5', effort: '' } },
    recent_models: [], sidebar_folders: ['/workspace/demo'], collapsed_folders: [] };
  const tid = 'a1b2c3d4e5f6', now = 1796525173;
  const thread = { id: tid, title: '方案 A 与附件验收', engine: 'agy', model: 'gemini-4-1', effort: '', exit_id: 'auto', status: 'idle', workspace_dir: '/workspace/demo', turn_count: 3, created_at: now - 120, updated_at: now - 10 };
  const clean = '这两个能不能结合起来';
  const paths = '\n\n本轮附件（相对于当前工作区）：\n.tailai_uploads/demo/1.png\n.tailai_uploads/demo/2.png';
  const detail = { thread, has_more_messages: false, oldest_message_id: 1, total_messages: 5, queued_prompts: [], messages: [
    { id: 1, thread_id: tid, turn_index: 1, role: 'user', content: clean + paths, status: 'done', created_at: now - 80,
      attachments: [{ name: '1.png', rel_path: 'demo/1.png', is_image: true }, { name: '2.png', rel_path: 'demo/2.png', is_image: true }] },
    { id: 2, thread_id: tid, turn_index: 1, role: 'assistant', engine: 'agy', model: 'gemini-4-1', content: '可以结合。', status: 'done', created_at: now - 70 },
    // 仅含路径块的历史消息也需带图片附件，避免清洗后渲染成空气泡；连同首条消息合计三张缩略图。
    { id: 3, thread_id: tid, turn_index: 2, role: 'user', content: paths, status: 'done', created_at: now - 60,
      attachments: [{ name: '1.png', rel_path: 'demo/1.png', is_image: true }] },
    { id: 4, thread_id: tid, turn_index: 2, role: 'assistant', engine: 'agy', model: 'gemini-4-1', content: '已读取附件。', status: 'done', created_at: now - 50 },
    { id: 5, thread_id: tid, turn_index: 3, role: 'user', content: '继续验证模型浮层', status: 'done', created_at: now - 40 },
    { id: 6, thread_id: tid, turn_index: 3, role: 'assistant', engine: 'agy', model: 'gemini-4-1', content: '浮层保持打开。', status: 'done', created_at: now - 30 },
  ] };
  return { engines, engineAccounts, uiPrefs, tid, thread, detail, clean };
}
async function run() {
  await fs.mkdir(shotDir, { recursive: true });
  await fs.mkdir(polishShotDir, { recursive: true });
  await fs.mkdir(rwShotDir, { recursive: true });
  const bin = ['/tmp/chromium', process.env.CHROMIUM_BIN, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(f => f && fsSync.existsSync(f));
  assert.ok(bin, '未找到 Chromium');
  const html = await fs.readFile(path.join(staticRoot, 'index.html'), 'utf8');
  const sockets = new Set(); let fixture = createFixture(); let browser, cdp, server;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z1l8AAAAASUVORK5CYII=', 'base64');
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    const read = () => new Promise(resolve => { let s = ''; req.on('data', c => s += c); req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } }); });
    if (req.method === 'POST' && u.pathname === '/api/ui-prefs') { const body = await read(); Object.assign(fixture.uiPrefs, body); return json({ ok: true, ui_prefs: fixture.uiPrefs }); }
    if (req.method === 'POST' && /^\/api\/engine-accounts\/[^/]+\/switch$/.test(u.pathname)) {
      const id = u.pathname.split('/')[3], body = await read();
      if (fixture.engineAccounts[id]) fixture.engineAccounts[id].active = body.account;
      return json(fixture.engineAccounts[id] || { active: 'default', items: [] });
    }
    if (u.pathname === '/api/auth/status') return json({
      unlocked: true, has_password: false, has_passcode: false, admin_node_bypass: false, username: '',
    });
    if (u.pathname === '/api/bootstrap') return json({ ok: true, app_title: 'TailAI', auth_required: false, authenticated: true, tailnet_only: true,
      default_workspace: '/workspace/demo', workspaces: [{ name: '默认远程 Agent', path: '/workspace/demo' }],
      exits: [{ id: 'auto', name: '智能分流', short_name: '智能分流', probe: { ok: true, ip: '127.0.0.1', loc: 'SG', latency_ms: 1 } }],
      engines: fixture.engines, engine_accounts: fixture.engineAccounts, custom_providers: [], native_orchestrator: { engine: 'agy', sub_models: ['gemini-4-9'] },
      threads: [fixture.thread], pc_hosts: [], pc_sessions_deferred: true, ui_prefs: fixture.uiPrefs, active_runs: [], context_windows: {} });
    if (u.pathname === `/api/threads/${fixture.tid}`) return json(fixture.detail);
    if (u.pathname === '/api/subagents/harnesses') return json({ harnesses: fixture.engines });
    if (/^\/api\/threads\/[^/]+\/uploads\//.test(u.pathname)) return res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
    if (u.pathname === '/api/inbox') return json({ ok: true, items: [], unread_count: 0 });
    if (u.pathname === '/api/dots/overview') return json({ ok: true, tasks: [], recent_runs: [] });
    if (u.pathname === '/api/usage') return json({ ok: true, quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [], recent_calls: [] } });
    if (u.pathname.startsWith('/api/')) return json({ ok: true });
    if (u.pathname === '/fixture-storage') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><title>fixture</title>');
    if (u.pathname === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    if (u.pathname.startsWith('/static/')) {
      const file = path.resolve(root, '.' + u.pathname);
      if (file.startsWith(staticRoot + path.sep)) try { return res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(await fs.readFile(file)); } catch {}
    }
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    const p = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${fixture.tid}`].includes(p)) return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket); socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', b => { if ((b[0] & 15) === 8 && !socket.writableEnded) socket.end(Buffer.from([136, 2, 3, 232])); });
    wsSend(socket, p === '/ws/events' ? { type: 'events_snapshot', threads: [fixture.thread], context_windows: {} } : { type: 'snapshot', ...fixture.detail });
  });
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-merge-ui-'));
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    browser = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    let browserError; browser.on('error', e => browserError = e);
    const [port, devtools] = await until(async () => {
      if (browserError) throw browserError;
      const v = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null); return v?.trim().split('\n');
    }, 'Chromium 启动', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtools}`); await once(cdp, 'open');
    let seq = 0; const pending = new Map(), listeners = new Map();
    cdp.addEventListener('message', ({ data }) => { const m = JSON.parse(data); if (m.id) pending.get(m.id)?.(m); else if (m.sessionId) listeners.get(m.sessionId)?.(m); });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时：' + method)); }, 10000);
      pending.set(id, r => { clearTimeout(timer); pending.delete(id); r.error ? reject(new Error(method + ': ' + r.error.message)) : resolve(r.result); });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const viewports = [
      { w: 1440, h: 900, theme: 'light', name: 'desktop-light' },
      { w: 1440, h: 900, theme: 'dark', name: 'desktop-dark' },
      { w: 1180, h: 820, theme: 'light', name: 'ipad-landscape' },
      { w: 820, h: 1180, theme: 'light', name: 'ipad-portrait' },
      { w: 390, h: 844, theme: 'light', name: 'mobile-390' },
      { w: 360, h: 660, theme: 'light', name: 'mobile-360' },
      { w: 320, h: 640, theme: 'light', name: 'mobile-320' },
      { w: 390, h: 420, theme: 'light', name: 'keyboard-390' },
    ];
    const done = new Set();
    for (const vp of viewports) {
      fixture = createFixture(); const touch = vp.w <= 860, label = `${vp.name} ${vp.w}x${vp.h} ${vp.theme}`;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      let sessionId = null; const pageErrors = [];
      try {
        ({ sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true }));
        listeners.set(sessionId, e => { if (e.method === 'Runtime.exceptionThrown') pageErrors.push(e.params?.exceptionDetails?.exception?.description || e.params?.exceptionDetails?.text || 'RuntimeException'); });
        const s = (method, params) => dev(method, params, sessionId);
        await s('Runtime.enable'); await s('Page.enable');
        // 全部视口按 2 倍像素密度实拍，桌面与触屏均保留高清细节。
        await s('Emulation.setDeviceMetricsOverride', { width: vp.w, height: vp.h, deviceScaleFactor: 2, mobile: touch });
        await s('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: vp.theme }] });
        const ev = async expression => {
          const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
          return r.result.value;
        };
        await s('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => ev("document.readyState === 'complete'"), '预置页');
        await ev(`localStorage.setItem('tailai_theme',${JSON.stringify(vp.theme)});localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped'}));sessionStorage.clear()`);
        await s('Page.navigate', { url: origin + '/#thread=' + fixture.tid });
        await until(() => ev("(document.querySelector('#workspaceName')?.textContent||'').includes('默认远程 Agent') && document.querySelectorAll('.turn-user').length >= 2"), '工作台与历史消息就绪');
        const rectInfo = selector => ev(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); if(!e) return null; const r=e.getBoundingClientRect(),c=getComputedStyle(e); return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom,display:c.display,visibility:c.visibility,opacity:c.opacity,font:c.fontSize,text:e.innerText}; })()`);
        const click = async selector => {
          const info = await rectInfo(selector); assert.ok(info, `[${label}] 找不到元素 ${selector}`);
          assert.ok(info.display !== 'none' && info.visibility !== 'hidden' && Number(info.opacity) > 0 && info.w > 0 && info.h > 0, `[${label}] 元素不可点击 ${selector} ${JSON.stringify(info)}`);
          await ev(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'nearest',inline:'nearest'})`);
          const hit = await ev(`(() => { const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y); return {x,y,hit:!!h&&(e===h||e.contains(h)),tag:h?.tagName,id:h?.id,cls:h?.className}; })()`);
          assert.ok(hit.x >= 0 && hit.x <= vp.w && hit.y >= 0 && hit.y <= vp.h && hit.hit, `[${label}] 点击被遮挡 ${selector} 坐标=${JSON.stringify(hit)} rect=${JSON.stringify(info)}`);
          await s('Input.dispatchMouseEvent', { type: 'mousePressed', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
          await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
          await sleep(70);
        };
        const bottomSheet = vp.w <= 640 || (vp.w <= 900 && vp.h > vp.w);
        const mobileUi = vp.w <= 640;
        const modelTrigger = mobileUi ? '#mobileTopModelBtn' : '#modelChipBtn';
        // 手机/平板竖屏为贴底抽屉，会覆盖底栏入口；关闭改用真实 Esc 键，桌面/平板横屏仍严格点胶囊切换。
        const closePopover = async selector => {
          if (!bottomSheet) { await click(selector); return; }
          await s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
          await s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
          await sleep(70);
        };
        const popMetrics = async tab => ev(`(() => { const p=document.querySelector('#modelPopover'),r=p.getBoundingClientRect(),body=p.querySelector('.model-mode-body'),list=p.querySelector('.model-pop-list')||p.querySelector('.mode-models'); const all=[...p.querySelectorAll('*')]; return {open:!p.hidden,tab:p.dataset.popoverTab,x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom,inView:r.left>=-.5&&r.right<=innerWidth+.5&&r.top>=-.5&&r.bottom<=innerHeight+.5,overflow:document.documentElement.scrollWidth-innerWidth,popOverflow:p.scrollWidth-p.clientWidth,bodyH:body?.clientHeight||0,bodyScrollH:body?.scrollHeight||0,listH:list?.clientHeight||0,fonts:[...p.querySelectorAll('input')].map(i=>parseFloat(getComputedStyle(i).fontSize)),bad:all.filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>({tag:e.tagName,id:e.id,cls:String(e.className),sw:e.scrollWidth,cw:e.clientWidth})).slice(0,15)}; })()`);
        const checkPop = async tab => {
          const m = await popMetrics(tab); assert.equal(m.open, true, `[${label}] ${tab} 浮层关闭`); assert.equal(m.tab, tab, `[${label}] 页签错误`);
          assert.equal(m.inView, true, `[${label}] ${tab} 浮层超出视口 ${JSON.stringify(m)}`); assert.equal(m.overflow, 0, `[${label}] 页面横向溢出 ${JSON.stringify(m)}`);
          assert.equal(m.popOverflow, 0, `[${label}] 浮层横向溢出 ${JSON.stringify(m)}`); assert.ok(m.bodyH >= 100, `[${label}] 滚动区过矮 ${JSON.stringify(m)}`);
          if (touch) assert.ok(m.fonts.every(f => f >= 16), `[${label}] 触屏输入框字号不足 ${JSON.stringify(m.fonts)}`);
          return m;
        };
        const shot = async (name, dir = shotDir) => { const { data } = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); const b = Buffer.from(data, 'base64'); assert.ok(b.length > 10240, `${name} 截图不足10KB: ${b.length}`); await fs.writeFile(path.join(dir, name), b); done.add(name); console.log(`截图 ${path.relative(root, path.join(dir, name))} ${b.length}B`); };
        // 浮层关闭且鼠标移开后，底栏三件套必须完全透明、无边框，彻底排除绿黄双色底。
        const assertCleanClosedBar = async mode => {
          await until(() => ev("document.querySelector('#modelPopover').hidden && document.querySelector('#modelChipBtn').getAttribute('aria-expanded') === 'false' && document.querySelector('#modeChipBtn').getAttribute('aria-expanded') === 'false'"), `${mode} 浮层关闭且入口未展开`);
          await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
          // 按钮背景带 140ms 过渡，等待其完整收敛后再做强断言，避免把过渡中间态误判为底色。
          await until(() => ev("['modelModeCombo','modelChipBtn','modeChipBtn'].every(id=>getComputedStyle(document.getElementById(id)).backgroundColor==='rgba(0, 0, 0, 0)')"), `${mode} 底栏背景过渡到透明`, 2000);
          const styles = await ev(`(() => {
            const ids=['modelModeCombo','modelChipBtn','modeChipBtn'];
            const read=id=>{const e=document.getElementById(id),c=getComputedStyle(e);return {id,backgroundColor:c.backgroundColor,borderTopWidth:c.borderTopWidth,borderRightWidth:c.borderRightWidth,borderBottomWidth:c.borderBottomWidth,borderLeftWidth:c.borderLeftWidth,ariaExpanded:e.getAttribute('aria-expanded')};};
            const colored=style=>{const m=style.match(/^rgba?\\(([^)]+)\\)$/);if(!m)return true;const parts=m[1].split(',').map(Number),alpha=parts.length>3?parts[3]:1,rgb=parts.slice(0,3);return alpha>0&&Math.max(...rgb)-Math.min(...rgb)>2;};
            const rows=ids.map(read);return {rows,colored:rows.filter(row=>colored(row.backgroundColor)).map(row=>row.id)};
          })()`);
          for (const row of styles.rows) {
            assert.equal(row.backgroundColor, 'rgba(0, 0, 0, 0)', `[${label}] ${mode} ${row.id} 存在彩色或非透明底色 ${JSON.stringify(row)}`);
            for (const side of ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']) assert.equal(row[side], '0px', `[${label}] ${mode} ${row.id} ${side} 存在边框 ${JSON.stringify(row)}`);
          }
          assert.deepEqual(styles.colored, [], `[${label}] ${mode} 底栏出现绿/黄彩色底色 ${JSON.stringify(styles)}`);
          return styles;
        };

        // 旧「更多」入口已由左侧 + 工具按钮取代；桌面/平板保留外置胶囊严格断言，手机改为顶栏模型入口 + 底栏 + 入口。
        const more = await rectInfo('#composerMoreBtn');
        assert.equal(more.display, 'none', `[${label}] 旧更多按钮应保持隐藏 ${JSON.stringify(more)}`);
        if (mobileUi) {
          const topEntry = await rectInfo('#mobileTopModelBtn');
          assert.ok(topEntry && topEntry.display !== 'none' && topEntry.visibility !== 'hidden' && topEntry.w > 0 && topEntry.h > 0 && topEntry.x >= -.5 && topEntry.right <= vp.w + .5, `[${label}] 手机顶栏模型入口不可见 ${JSON.stringify(topEntry)}`);
          const plusEntry = await rectInfo('#mobileComposerPlusBtn');
          assert.ok(plusEntry && plusEntry.display !== 'none' && plusEntry.w > 0 && plusEntry.h > 0 && plusEntry.x >= -.5 && plusEntry.right <= vp.w + .5, `[${label}] 手机底栏 + 入口不可见 ${JSON.stringify(plusEntry)}`);
          const hiddenChips = await ev(`['modelModeCombo','modelChipBtn','modeChipBtn'].map(id=>{const r=document.getElementById(id).getBoundingClientRect();return r.width>0&&r.height>0;})`);
          assert.deepEqual(hiddenChips, [false, false, false], `[${label}] 手机旧外置模型/模式胶囊应隐藏`);
          assert.equal(await ev('document.documentElement.scrollWidth-innerWidth'), 0, `[${label}] 手机顶栏/底栏入口导致横向溢出`);
          assert.equal(await ev("document.querySelector('#modePopover').hidden"), true, `[${label}] 旧 modePopover 应始终 hidden`);
        } else {
          const combo = await ev(`(() => { const ids=['modelModeCombo','modelChipBtn','modeChipBtn']; const rs=ids.map(id=>document.getElementById(id).getBoundingClientRect()); return {rs:rs.map(r=>({x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom})),overflow:document.documentElement.scrollWidth-innerWidth,overlap:!(rs[1].right<=rs[2].left+.5||rs[2].right<=rs[1].left+.5||rs[1].bottom<=rs[2].top+.5||rs[2].bottom<=rs[1].top+.5),modeHidden:document.querySelector('#modePopover').hidden}; })()`);
          assert.equal(combo.overflow, 0, `[${label}] 合体胶囊页面横向溢出 ${JSON.stringify(combo)}`);
          assert.equal(combo.overlap, false, `[${label}] 两个胶囊按钮重叠 ${JSON.stringify(combo)}`);
          for (const r of combo.rs) assert.ok(r.x >= -.5 && r.right <= vp.w + .5 && r.y >= -.5 && r.bottom <= vp.h + .5 && r.w > 0 && r.h > 0, `[${label}] 入口未直接可见 ${JSON.stringify(r)}`);
          assert.equal(combo.modeHidden, true, `[${label}] 旧 modePopover 应始终 hidden`);
          assert.equal(await ev("document.querySelector('#modeChipText').textContent.trim()"), '读写执行', `[${label}] 默认模式文案应为读写执行`);
        }

        // 读写执行默认态：打开主模型浮层，不渲染双角色栏或子代理面板。
        await click(mobileUi ? modelTrigger : '#modeChipBtn'); await until(() => ev("!document.querySelector('#modelPopover').hidden"), 'mode 触发打开'); await checkPop('main');
        const rwOpen = await ev(`({roleTabs:!!document.querySelector('#modelPopover .model-role-tabs'),subBody:!!document.querySelector('#modelPopover .mode-subagent-content'),autoLabel:document.querySelector('[data-mode="auto"]')?.innerText?.trim(),modeExpanded:document.querySelector('#modeChipBtn').getAttribute('aria-expanded'),modelExpanded:document.querySelector('#modelChipBtn').getAttribute('aria-expanded')})`);
        assert.deepEqual(rwOpen, { roleTabs: false, subBody: false, autoLabel: '读写执行', modeExpanded: 'true', modelExpanded: 'false' }, `[${label}] 读写执行态不应展示子代理角色栏 ${JSON.stringify(rwOpen)}`);
        if (['desktop-light', 'desktop-dark', 'ipad-landscape', 'ipad-portrait', 'mobile-390', 'mobile-320'].includes(vp.name)) await shot(`${vp.name}-rw-mode.png`, rwShotDir);
        await closePopover('#modeChipBtn'); await assertCleanClosedBar('auto');

        await click(modelTrigger); await until(() => ev("!document.querySelector('#modelPopover').hidden"), 'main 打开'); await checkPop('main');

        // 只读规划同样不渲染双角色栏；切入主审子做后立即展开双角色栏与执行子代理页签，切回读写执行立即收起。
        await click('[data-mode="plan"]'); await checkPop('main');
        assert.deepEqual(await ev(`({pressed:document.querySelector('[data-mode="plan"]').getAttribute('aria-pressed'),chip:document.querySelector('#modeChipText').textContent.trim(),roleTabs:!!document.querySelector('#modelPopover .model-role-tabs')})`), { pressed: 'true', chip: '只读规划', roleTabs: false }, `[${label}] 只读规划状态异常`);
        await closePopover('#modelChipBtn'); await assertCleanClosedBar('plan');
        await click(modelTrigger); await checkPop('main');

        await click('[data-mode="delegate"]'); await checkPop('subagent');
        const delSt = await ev(`({pressed:document.querySelector('[data-mode="delegate"]').getAttribute('aria-pressed'),main:document.querySelector('.model-role-tabs [data-popover-tab="main"] span').innerText,sub:document.querySelector('.model-role-tabs [data-popover-tab="subagent"] span').innerText,open:!document.querySelector('#modelPopover').hidden})`);
        assert.equal(delSt.pressed, 'true'); assert.ok(delSt.main.includes('主审对话') && delSt.sub.includes('执行子代理') && delSt.open, `[${label}] 主审子做标题错误 ${JSON.stringify(delSt)}`);

        // 主审子做内原地切页签：浮层不关闭、左边与宽度不跳位。
        const subBefore = await popMetrics(); await click('[data-popover-tab="main"]'); await checkPop('main');
        const mainAfter = await popMetrics(); assert.ok(Math.abs(mainAfter.x - subBefore.x) <= 1 && Math.abs(mainAfter.w - subBefore.w) <= 1, `[${label}] 切页签跳位 ${JSON.stringify({ subBefore, mainAfter })}`);
        await closePopover('#modelChipBtn'); await assertCleanClosedBar('delegate');
        if (vp.name === 'desktop-light') await shot('desktop-light-delegate-bar.png', polishShotDir);
        await click(modelTrigger); await checkPop('main');

        await click('[data-mode="auto"]'); await checkPop('main');
        assert.deepEqual(await ev(`({pressed:document.querySelector('[data-mode="auto"]').getAttribute('aria-pressed'),chip:document.querySelector('#modeChipText').textContent.trim(),roleTabs:!!document.querySelector('#modelPopover .model-role-tabs')})`), { pressed: 'true', chip: '读写执行', roleTabs: false }, `[${label}] 切回读写执行未收起角色栏`);
        await closePopover('#modelChipBtn'); await assertCleanClosedBar('auto');
        await click(modelTrigger); await checkPop('main');

        // 回到主审子做状态，先留存干净的浮层实拍，再继续原有深层交互。
        await click('[data-mode="delegate"]'); await checkPop('subagent');
        if (['desktop-light', 'desktop-dark', 'ipad-portrait', 'mobile-390'].includes(vp.name)) await shot(`${vp.name}-delegate-subagent.png`, polishShotDir);
        await click('[data-popover-tab="main"]'); await checkPop('main');
        if (vp.name === 'desktop-light') await shot('desktop-light-delegate-main.png', polishShotDir);

        // 主模型深层交互：引擎、账号、深度、搜索 Enter、手动模型。
        await click('[data-model-tab="codex"]'); await until(() => ev("document.querySelector('[data-model-tab=codex]').getAttribute('aria-pressed')==='true'"), '切 Codex');
        await click('[data-account-picker-toggle="model-account"]'); await until(() => ev("!!document.querySelector('.cli-account-choices')"), '账号展开');
        await click('[data-account-picker-toggle="model-account"]'); await until(() => ev("!document.querySelector('.cli-account-choices')"), '账号收起');
        const depth = await ev(`[...document.querySelectorAll('.model-depth-pill')].findIndex(b=>b.textContent.trim()==='High')`); assert.ok(depth >= 0, `[${label}] 主模型缺少 High`);
        await click(`.model-depth-pill[data-level="${depth}"]`); assert.equal(await ev("document.querySelector('#modelChipDepth').textContent.trim()"), 'High');
        await ev(`(() => { const i=document.querySelector('#modelFilterInp'); i.value='GPT-5.4'; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
        assert.equal(await ev("[...document.querySelectorAll('.model-opt-row')].filter(r=>!r.hidden).length"), 1, `[${label}] 搜索筛选失败`);
        await ev(`document.querySelector('#modelFilterInp').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
        await until(() => ev("document.querySelector('#modelPopover').hidden"), '搜索 Enter 选中'); await click(modelTrigger); await checkPop('main');
        await ev(`(() => { const d=document.querySelector('.manual-model'); d.open=true; d.dispatchEvent(new Event('toggle')); })()`); await sleep(80); await checkPop('main');
        assert.equal(await ev("document.querySelector('#customModelInp')?.getBoundingClientRect().width>0"), true, `[${label}] 手动模型 ID 未展开`);
        if (vp.name === 'desktop-light') await shot('desktop-light-main.png');
        if (vp.name === 'mobile-390') await shot('mobile-390-main.png');

        // 子代理深层交互。
        await click('[data-popover-tab="subagent"]'); await checkPop('subagent');
        await click('[data-subagent-scope="thread"]'); assert.equal(await ev("document.querySelector('[data-subagent-scope=thread]').getAttribute('aria-pressed')"), 'true');
        await click('[data-subagent-scope="global"]'); assert.equal(await ev("document.querySelector('[data-subagent-scope=global]').getAttribute('aria-pressed')"), 'true');
        await click('[data-harness="pi"]'); await until(() => ev("document.querySelector('[data-harness=pi]')?.getAttribute('aria-pressed')==='true'"), '切 Pi');
        await click('[data-model="0"]');
        const efforts = await ev("[...document.querySelectorAll('.mode-efforts [data-level]')].map(b=>b.textContent.trim())");
        assert.deepEqual(efforts, ['默认', '关闭', 'Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max'], `[${label}] Pi 思考深度文本重复或缺失: ${JSON.stringify(efforts)}`);
        assert.equal(efforts.filter(t => t === '默认').length, 1); assert.equal(efforts.filter(t => t === '关闭').length, 1);
        for (let i = 0; i < efforts.length; i++) { await click(`.mode-efforts [data-level="${i}"]`); assert.equal(await ev(`document.querySelector('.mode-efforts [data-level="${i}"]').getAttribute('aria-pressed')`), 'true', `[${label}] Pi 深度 ${efforts[i]} 点击无效`); }
        for (const [attr, value] of [['timeout', '600'], ['review-rounds', '3'], ['lock-wait', '300'], ['delegate-parallel', '2']]) {
          const group = await ev(`(() => { const b=document.querySelector('[data-${attr}="${value}"]'),g=b.closest('.mode-timeout-group'),r=g.getBoundingClientRect(); return {overflow:g.scrollWidth-g.clientWidth,x:r.x,right:r.right,w:r.width,text:g.innerText}; })()`);
          assert.ok(group.overflow <= 1, `[${label}] ${attr} 按钮组横向溢出 ${JSON.stringify(group)}`); assert.ok(group.x >= 0 && group.right <= vp.w, `[${label}] ${attr} 按钮组超出视口 ${JSON.stringify(group)}`);
          await click(`[data-${attr}="${value}"]`); assert.equal(await ev(`document.querySelector('[data-${attr}="${value}"]').getAttribute('aria-pressed')`), 'true', `[${label}] ${attr} 点击无效`);
        }
        await click('.mode-eco-box > summary'); assert.equal(await ev("document.querySelector('.mode-eco-box').open"), true);
        assert.equal(await ev("!!document.querySelector('[data-toggle-pref=subagent_auto_route],[data-eco-harness]')"), false, `[${label}] 轻量槽入口应已删除`);
        await click('[data-toggle-pref="subagent_escalate_effort"]'); await click('[data-toggle-pref="subagent_escalate_effort"]');
        const inputs = await ev("[...document.querySelectorAll('[data-runtime-input]')].map(i=>{const r=i.getBoundingClientRect();return {k:i.dataset.runtimeInput,x:r.x,right:r.right,fs:parseFloat(getComputedStyle(i).fontSize)}})");
        assert.equal(inputs.length, 2, `[${label}] 续跑数值输入缺失`);
        for (const it of inputs) { assert.ok(it.x >= 0 && it.right <= vp.w, `[${label}] 数值输入超出视口 ${JSON.stringify(it)}`); assert.ok(it.fs >= 16, `[${label}] 数值输入字号小于 16px ${JSON.stringify(it)}`); }
        const allBtn = await ev("!!document.querySelector('[data-all]')"); assert.equal(allBtn, true, `[${label}] 缺少临时展开`);
        await click('[data-all]'); assert.equal(await ev("document.querySelectorAll('[data-harness]').length>=8"), true, `[${label}] 临时展开未显示隐藏引擎`);
        await checkPop('subagent');
        assert.equal(await ev("document.querySelector('#modePopover').hidden"), true, `[${label}] 旧 modePopover 被显示`);
        if (vp.name === 'desktop-light') await shot('desktop-light-subagent.png');
        if (vp.name === 'desktop-dark') await shot('desktop-dark-subagent.png');
        if (vp.name === 'ipad-portrait') await shot('ipad-portrait-subagent.png');
        if (vp.name === 'mobile-390') await shot('mobile-390-subagent.png');
        await click('[data-settings="auth"]'); await until(() => ev("!document.querySelector('#sheetOverlay').hidden"), '管理模型与账号打开');
        assert.ok((await ev("document.querySelector('#sheetTitle').textContent")).length > 0); assert.equal(await ev("document.querySelector('#modelPopover').hidden"), true);
        assert.equal(await ev("document.querySelector('#modePopover').hidden"), true);
        assert.deepEqual(pageErrors, [], `[${label}] CDP 页面异常 ${pageErrors.join('; ')}`);
        console.log(`PASS ${label} 浮层/入口/深层交互通过`);
      } catch (err) {
        // 任一真实断言失败时保存当前视口，便于主审定位，然后立即停止验收。
        if (sessionId) try { const { data } = await dev('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId); await fs.writeFile(path.join(shotDir, `FAIL-${vp.name}.png`), Buffer.from(data, 'base64')); console.error(`失败截图 ${path.join(shotDir, `FAIL-${vp.name}.png`)}`); } catch {}
        throw err;
      } finally {
        if (sessionId) listeners.delete(sessionId);
        await dev('Target.closeTarget', { targetId }).catch(() => {}); await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      }
    }
    // 独立桌面场景核验用户气泡、编辑重发与引用均不泄露附件路径块。
    const vp = { w: 1440, h: 900, theme: 'light', name: 'desktop-light' }, label = '用户气泡附件清洗';
    const { browserContextId } = await dev('Target.createBrowserContext'); const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
    let sessionId;
    try {
      ({ sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true })); const s = (method, params) => dev(method, params, sessionId);
      await s('Runtime.enable'); await s('Page.enable'); await s('Emulation.setDeviceMetricsOverride', { width: vp.w, height: vp.h, deviceScaleFactor: 1, mobile: false });
      const ev = async expression => { const r = await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result.value; };
      await s('Page.navigate', { url: origin + '/fixture-storage' }); await until(() => ev("document.readyState==='complete'"), '预置页'); await ev("localStorage.setItem('tailai_theme','light');sessionStorage.clear()");
      await s('Page.navigate', { url: origin + '/#thread=' + fixture.tid }); await until(() => ev("document.querySelectorAll('.turn-user').length>=2"), '历史加载');
      await until(() => ev("[...document.querySelectorAll('.turn-user .attach-grid .thumb img')].every(i=>i.complete&&i.naturalWidth>0)"), '两张附件图片加载');
      const bubbles = await ev("[...document.querySelectorAll('.turn-user .user-pill')].map(e=>e.innerText)");
      assert.equal(bubbles.length >= 2, true); for (const text of bubbles) { assert.ok(!text.includes('本轮附件') && !text.includes('.tailai_uploads/'), `[${label}] 气泡泄露路径块: ${JSON.stringify(text)}`); }
      assert.equal(await ev("document.querySelectorAll('.turn-user .attach-grid .thumb').length"), 3, `[${label}] 附件缩略图数量错误`);
      assert.equal(await ev("document.querySelector('#modePopover').hidden"), true);
      await ev("document.querySelector('.turn-user [data-edit]').click()"); await until(() => ev("!!document.querySelector('.inline-editor textarea')"), '编辑重发展开');
      const edited = await ev("document.querySelector('.inline-editor textarea').value"); assert.ok(!edited.includes('本轮附件') && !edited.includes('.tailai_uploads/'), `[${label}] 编辑框泄露路径块: ${JSON.stringify(edited)}`);
      assert.ok(edited.includes(fixture.clean)); await ev("document.querySelector('.inline-editor button[type=button]').click()");
      await ev("document.querySelector('.turn-user [data-quote-msg]').click()"); await until(() => ev("!document.querySelector('#inlineQuotePopover').hidden"), '引用打开');
      const quote = await ev("document.querySelector('#inlineQuotePreview').innerText"); assert.ok(!quote.includes('本轮附件') && !quote.includes('.tailai_uploads/'), `[${label}] 引用泄露路径块: ${JSON.stringify(quote)}`);
      const { data } = await s('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); const b = Buffer.from(data, 'base64'); assert.ok(b.length > 10240); await fs.writeFile(path.join(shotDir, 'desktop-user-bubble-clean.png'), b); done.add('desktop-user-bubble-clean.png'); console.log(`截图 desktop-user-bubble-clean.png ${b.length}B`);
      console.log('PASS 用户气泡、编辑重发与引用附件路径清洗');
    } finally { if (sessionId) listeners.delete(sessionId); await dev('Target.closeTarget', { targetId }).catch(() => {}); await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {}); }
    assert.deepEqual([...done].sort(), [...expectedShots, ...expectedPolishShots, ...expectedRwShots].sort(), '原有七张、主审子做六张与读写执行六张截图未全部生成');
  } finally {
    try { cdp?.close(); } catch {} if (browser && browser.exitCode === null) browser.kill('SIGKILL');
    for (const socket of sockets) socket.destroy(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}
run().then(() => console.log('方案 A 单浮层双页签与附件清洗八视口真机验收全部通过')).catch(err => { console.error(err); process.exitCode = 1; });
