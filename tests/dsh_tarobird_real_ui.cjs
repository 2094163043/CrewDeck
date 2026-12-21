'use strict';
/**
 * tests/dsh_tarobird_real_ui.cjs
 * DeepSeek Harness 生产前端真机验收：用真实 Chromium 逐组校验
 * 4 视口（1440×900 / 1024×768 / 820×1180 / 390×844）× 浅/深主题。
 * 覆盖顶栏溢出、选模面板、PTY 登录菜单、并排看板与 Diff 行内批注。
 */
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const shots = '/tmp/dsh-tarobird-verify';
const wsDir = '/data/apps/tail-ai-hub';
const viewports = [[1440, 900], [1024, 768], [820, 1180], [390, 844]];
const themes = ['light', 'dark'];

// 11 个核心引擎；deepseek 的名称与真实后端 cli_discovery 保持一致。
const engines = [
  ['agy', 'AGY (Gemini)'], ['codex', 'Codex'], ['claude', 'Claude Code'], ['droid', 'Factory Droid'],
  ['kimi', 'Kimi Code'], ['glm', 'GLM Coding'], ['workbuddy', 'WorkBuddy'], ['muse', 'Meta Muse'],
  ['pi', 'Pi Coding Agent'], ['openclaw', 'OpenClaw'], ['deepseek', 'DeepSeek Harness']
].map(([id, name]) => ({
  id, name, vendor: name, binary: id === 'deepseek' ? 'dsh' : id, installed: true, logged_in: true,
  default_model: id === 'deepseek' ? 'deepseek-v4-pro' : id + '-default',
  preset_models: [
    {id: '', label: '默认模型', tag: '自动'},
    {id: id === 'deepseek' ? 'deepseek-v4-pro' : id + '-default', label: name + ' 主力', tag: '主力'},
    {id: id === 'deepseek' ? 'deepseek-v4-flash' : id + '-fast', label: name + ' 极速', tag: '极速'}
  ],
  efforts: ['', 'low', 'medium', 'high']
}));
const threads = [
  {id: 't1', title: '前端批注验收', engine: 'deepseek', workspace_dir: wsDir, running: true, pinned: false, queued_count: 0, unread_done: 0, total_tokens: 0, parent_thread_id: null, created_at: 1765000000, updated_at: 1765000900},
  {id: 't2', title: '并排看板联调', engine: 'claude', workspace_dir: wsDir, running: false, pinned: false, queued_count: 0, unread_done: 0, total_tokens: 0, parent_thread_id: null, created_at: 1765000100, updated_at: 1765000800},
  {id: 't3', title: '移动端布局复核', engine: 'codex', workspace_dir: wsDir, running: false, pinned: false, queued_count: 0, unread_done: 0, total_tokens: 0, parent_thread_id: null, created_at: 1765000200, updated_at: 1765000700}
];
const bootstrap = {
  engines, threads, builtin_agent: null, discovered_engines: [],
  workspaces: [{path: wsDir, name: 'tail-ai-hub'}],
  exits: [{id: 'auto', name: '自动分流', short_name: '自动分流', description: '按模型自动分流'}],
  engine_accounts: {}, gateway_bindings: {}, context_windows: {}, thread_history_enabled: true,
  threads_version: 'dsh-fixture-1', dots_enabled: false, dots_summary: {enabled: 0},
  slash_capabilities: {diff: true, discovery: true, compact: true},
  auth: {has_password: false, access_mode: 'open'}, has_passcode: false, pty_exit_id: 'auto',
  ui_prefs: {
    last_engine: 'deepseek', last_model: 'deepseek-v4-pro', last_effort: 'high',
    show_unauth_engines: true, drawer_open: false, drawer_pinned: false
  }
};
// 真实 @@ hunk：第一段新增两行，供行内批注点击。
const diffText = [
  'diff --git a/static/src/86_multi_chat_board.js b/static/src/86_multi_chat_board.js',
  'index 3d1c2ab..9f4e1cd 100644',
  '--- a/static/src/86_multi_chat_board.js',
  '+++ b/static/src/86_multi_chat_board.js',
  '@@ -1,6 +1,8 @@',
  ' /**',
  '  * 86_multi_chat_board.js',
  '  * 多对话并排看板：在一个浮层内同时观察 / 操作最多 6 个会话。',
  '+ * 验收补充：390px 单列标签条与 16px 输入字号。',
  '+ * 验收补充：Diff 行内批注写入对话引用。',
  '  * 设计要点：',
  '  *  - 只依赖宿主已注入的全局（state / apiFetch / renderMarkdown 等），全部做 typeof 防御；',
  '  */'
].join('\n');
const diffResult = {
  is_git: true, branch: 'main', repo_root: wsDir,
  summary: {changed: 1, insertions: 2, deletions: 0},
  files: [{path: 'static/src/86_multi_chat_board.js', status: 'M', insertions: 2, deletions: 0}],
  diff: diffText
};

function fixtureServer() {
  const sockets = new Set();
  const types = {'.js': 'text/javascript', '.html': 'text/html; charset=utf-8', '.css': 'text/css',
    '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.webmanifest': 'application/manifest+json'};
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const json = data => res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'}).end(JSON.stringify(data));
    if (p === '/api/bootstrap') return json(bootstrap);
    if (p === '/api/auth/status') return json({access_mode: 'open', has_password: false, has_passcode: false});
    if (p === '/api/threads') return json({threads});
    if (p.startsWith('/api/threads/')) {
      const id = decodeURIComponent(p.split('/')[3] || '');
      const thread = threads.find(row => row.id === id) || {id, title: id, engine: 'deepseek'};
      return json({thread, messages: [
        {role: 'user', content: '请检查 ' + id + ' 的并排布局。'},
        {role: 'assistant', content: '已复核 ' + id + '：列宽与输入框字号正常。', reasoning: '先量列数，再核对字号。'}
      ]});
    }
    if (p === '/api/workspaces/git-diff') return json(diffResult);
    if (p === '/api/slash-commands') return json({commands: []});
    if (p === '/api/ui-prefs') return json({ui_prefs: {}});
    if (p === '/api/usage/summary') return json({quotas: [], analytics: {days: 7, daily: [], totals: {}}});
    if (p === '/api/inbox') return json({counts: {all: 0, unread: 0}, items: []});
    if (p === '/api/dots') return json({tasks: [], summary: {enabled: 0}});
    if (p.startsWith('/api/')) return json({});
    const asset = p === '/' ? 'index.html' : p.replace(/^\/(static\/)?/, '');
    const file = path.resolve(staticRoot, asset);
    if (!file.startsWith(staticRoot + path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(file);
      res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'}).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  // 事件订阅与 PTY 都保持空闲长连接，避免浏览器控制台出现连接失败噪声。
  server.on('upgrade', (req, socket) => {
    if (!['/ws/events', '/ws/pty'].includes(req.url.split('?')[0])) return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.on('data', bytes => { if ((bytes[0] & 15) === 8) socket.end(Buffer.from([136, 0])); });
  });
  return {server, close() { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); server.close(); }};
}

async function verify(browser, origin) {
  let next = 0, partial = '';
  const pending = new Map(), errors = [];
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const messages = (partial + chunk).split('\0');
    partial = messages.pop();
    for (const raw of messages) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map(a => a.value ?? a.description).join(' '));
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(msg.params.entry.text + ' ' + (msg.params.entry.url || ''));
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  async function call(method, params = {}, sessionId) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error('浏览器响应超时 ' + method)); }, 9000);
      pending.set(id, msg => { clearTimeout(timer); if (msg.error) reject(Error(msg.error.message)); else resolve(msg.result); });
      browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
    });
  }
  const {targetId} = await call('Target.createTarget', {url: 'about:blank'});
  const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
  const dev = (method, params) => call(method, params, sessionId);
  await dev('Page.enable');
  await dev('Runtime.enable');
  await dev('Log.enable');
  async function evaluate(expression) {
    const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  const one = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  async function waitFor(expression, label, timeout = 6000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (errors.length) throw Error(errors.join('\n'));
      if (await evaluate(expression)) return;
      await pause(40);
    }
    throw Error('等待超时 ' + label + ' ' + expression);
  }
  let touch = false;
  async function position(selector) {
    return evaluate(`(()=>{const e=${one(selector)};if(!e)return null;e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  }
  async function click(selector) {
    const pos = await position(selector);
    assert.ok(pos, '找不到可点击元素 ' + selector);
    if (touch) {
      await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [pos]});
      await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
    } else {
      for (const type of ['mousePressed', 'mouseReleased']) await dev('Input.dispatchMouseEvent', {type, ...pos, button: 'left', clickCount: 1});
    }
  }
  async function clickDom(selector) {
    return evaluate(`(()=>{const e=${one(selector)};if(!e)return false;e.click();return true;})()`);
  }
  async function capture(name) {
    const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
    await fs.writeFile(path.join(shots, name + '.png'), Buffer.from(data, 'base64'));
  }
  // 单组视口 + 主题的完整验收。
  async function combo(width, height, theme) {
    touch = width <= 1024;
    await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: touch});
    await dev('Emulation.setTouchEmulationEnabled', touch ? {enabled: true, maxTouchPoints: 5} : {enabled: false});
    await dev('Storage.clearDataForOrigin', {origin, storageTypes: 'all'});
    await dev('Page.navigate', {url: origin + '/'});
    await waitFor(`document.readyState==='complete' && !!${one('#topMultiChatBtn')} && !!${one('#modelChipIcon svg')}`, '首页就绪');
    await waitFor(`document.documentElement.dataset.theme===${JSON.stringify(theme)} || ${one('#themeBtn')}`, '主题按钮');
    if (await evaluate('document.documentElement.dataset.theme') !== theme) {
      await clickDom('#themeBtn');
      await waitFor(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`, '切换主题 ' + theme);
    }
    await evaluate('document.fonts.ready.then(()=>true)');

    // 顶栏：按钮完整可见、不与同排按钮重叠、页面零横向溢出。
    const top = await evaluate(`(()=>{const b=${one('#topMultiChatBtn')},r=b.getBoundingClientRect(),h=b.closest('header').getBoundingClientRect();
      const sib=[...b.parentElement.children].filter(e=>e!==b && e.getBoundingClientRect().width>0 && !e.hidden);
      const overlaps=sib.filter(e=>{const q=e.getBoundingClientRect();
        return Math.min(r.right,q.right)-Math.max(r.left,q.left)>1 && Math.min(r.bottom,q.bottom)-Math.max(r.top,q.top)>1;}).map(e=>e.id||e.className);
      return {w:r.width,h:r.height,left:r.left,right:r.right,bottom:r.bottom,headerBottom:h.bottom,display:getComputedStyle(b).display,overlaps,
        scrollW:document.documentElement.scrollWidth,bodyW:document.body.scrollWidth,innerW:innerWidth};})()`);
    assert.ok(top.w > 0 && top.h > 0 && top.display !== 'none', width + ' ' + theme + ' 顶栏并排按钮不可见');
    assert.ok(top.left >= -0.5 && top.right <= top.innerW + 0.5 && top.bottom <= top.headerBottom + 1, width + ' ' + theme + ' 顶栏并排按钮被裁切');
    assert.deepEqual(top.overlaps, [], width + ' ' + theme + ' 顶栏按钮重叠 ' + top.overlaps.join(','));
    assert.ok(top.scrollW <= top.innerW + 1 && top.bodyW <= top.innerW + 1, width + ' ' + theme + ' 页面横向溢出 ' + top.scrollW + '/' + top.innerW);

    // 选模面板：DeepSeek Harness 引擎页签 + 状态图标。
    await click('#modelChipBtn');
    await waitFor(`!${one('#modelPopover')}.hidden`, '选模面板');
    const model = await evaluate(`(()=>{const p=${one('#modelPopover')},t=p.querySelector('[data-model-tab="deepseek"]'),d=t&&t.querySelector('i.live-dot'),r=p.getBoundingClientRect();
      return {tabs:p.querySelectorAll('[data-model-tab]').length,tabText:t?t.textContent:'',icon:!!d,iconW:d?d.getBoundingClientRect().width:0,
        left:r.left,right:r.right,innerW:innerWidth};})()`);
    assert.ok(model.tabs >= 11, width + ' ' + theme + ' 引擎页签不足 11 个：' + model.tabs);
    assert.ok(model.tabText.includes('DeepSeek Harness'), width + ' ' + theme + ' 选模面板缺少 DeepSeek Harness');
    assert.ok(model.icon && model.iconW > 0, width + ' ' + theme + ' DeepSeek Harness 页签图标缺失');
    assert.ok(model.left >= -1 && model.right <= model.innerW + 1, width + ' ' + theme + ' 选模面板横向越界');
    await clickDom('#modelChipBtn');
    await waitFor(`${one('#modelPopover')}.hidden`, '关闭选模面板');

    // PTY 登录菜单：真实 DOM 中必须存在「配 DeepSeek」。
    const pty = await evaluate(`(()=>{const m=${one('#ptyLoginMenu')},b=m&&m.querySelector('[data-pty-login="deepseek"]');
      return {found:!!b,text:b?b.textContent.trim():'',role:b?b.getAttribute('role'):''};})()`);
    assert.ok(pty.found && pty.text === '配 DeepSeek' && pty.role === 'menuitem', width + ' ' + theme + ' PTY 菜单缺少配 DeepSeek');

    // 并排看板：用真实「添加对话」菜单补足 3 个会话。
    await click('#topMultiChatBtn');
    await waitFor(`!${one('#multiChatBoard')}.hidden`, '并排看板');
    for (let i = 0; i < 6; i += 1) {
      const ids = await evaluate('window.MultiChatBoard.getState().threadIds');
      if (ids.length >= 3) break;
      await click('#mcbAddBtn');
      await waitFor(`!${one('#mcbAddMenu')}.hidden`, '添加会话菜单');
      await click('#mcbSearchList [data-add]');
      await pause(140);
    }
    await waitFor(`document.querySelectorAll('#multiChatBoard .mcb-card').length===3 && document.querySelectorAll('#multiChatBoard .mcb-msg').length>=3`, '三路会话载入');
    const board = await evaluate(`(()=>{const b=${one('#multiChatBoard')},g=${one('#mcbGrid')},tabs=${one('#mcbTabs')};
      const cards=[...document.querySelectorAll('#multiChatBoard .mcb-card')],visible=cards.filter(c=>!c.hidden);
      const inputs=[...document.querySelectorAll('#multiChatBoard .mcb-input')];
      const right=Math.max(...visible.map(c=>c.getBoundingClientRect().right));
      const clipped=visible.filter(c=>{const cr=c.getBoundingClientRect(),input=c.querySelector('.mcb-input');
        if(!input)return true;const ir=input.getBoundingClientRect();
        return ir.height<30 || ir.bottom>cr.bottom+0.5 || ir.top<cr.top;}).map(c=>c.dataset.threadId);
      return {count:cards.length,dataCols:g.dataset.cols,cols:getComputedStyle(g).gridTemplateColumns.split(' ').length,
        visible:visible.length,right,gridRight:g.getBoundingClientRect().right,tabsHidden:tabs.hidden,tabCount:tabs.querySelectorAll('[data-tab]').length,
        minFont:Math.min(...inputs.map(i=>parseFloat(getComputedStyle(i).fontSize))),clipped,minCardH:Math.min(...visible.map(c=>c.getBoundingClientRect().height)),
        boardBottom:b.getBoundingClientRect().bottom,gridBottom:g.getBoundingClientRect().bottom,
        inputBottom:Math.max(...inputs.map(i=>i.getBoundingClientRect().bottom)),innerH:innerHeight,
        scrollW:document.documentElement.scrollWidth,innerW:innerWidth};})()`);
    assert.equal(board.count, 3, width + ' ' + theme + ' 并排会话数量错误');
    const expectCols = width >= 1180 ? '3' : width >= 768 ? '2' : '1';
    assert.equal(board.dataCols, expectCols, width + ' ' + theme + ' 并排列数错误');
    assert.equal(board.cols, Number(expectCols), width + ' ' + theme + ' 实际网格列数错误');
    assert.ok(board.right <= board.innerW + 0.5, width + ' ' + theme + ' 并排卡片横向越界');
    assert.ok(board.scrollW <= board.innerW + 1, width + ' ' + theme + ' 并排页面横向溢出 ' + board.scrollW + '/' + board.innerW);
    if (width === 390) {
      assert.equal(board.tabsHidden, false, width + ' 手机标签条未显示');
      assert.equal(board.tabCount, 3, width + ' 手机标签数量错误');
      assert.equal(board.visible, 1, width + ' 手机应只显示单列会话');
    }
    assert.ok(board.minFont >= 16, width + ' ' + theme + ' 并排输入框字号不足：' + board.minFont);
    assert.deepEqual(board.clipped, [], width + ' ' + theme + ' 并排输入框被卡片裁切：' + board.clipped.join(','));
    assert.ok(board.minCardH >= 259, width + ' ' + theme + ' 并排卡片高度不足：' + board.minCardH);
    assert.ok(board.boardBottom <= board.innerH + 0.5 && board.inputBottom <= board.innerH + 0.5,
      width + ' ' + theme + ' 并排看板纵向溢出 board=' + board.boardBottom + ' input=' + board.inputBottom + ' viewport=' + board.innerH);
    await capture(`${width}x${height}-${theme}-board`);
    await click('#mcbExitBtn');
    await waitFor(`${one('#multiChatBoard')}.hidden`, '退出并排看板');
    assert.ok(await evaluate(`${one('#promptInput')}.getBoundingClientRect().width>0`), width + ' ' + theme + ' 退出后主视图未恢复');

    // Diff 审查：代码行内批注 → 保存 → 加入对话引用。
    await click('#toggleDrawerBtn');
    await waitFor(`!${one('#overviewDrawer')}.hidden`, '概览抽屉');
    await pause(250);
    await clickDom('[data-drawer-tool="diff"]');
    await waitFor(`!${one('#sheetOverlay')}.hidden`, 'Diff 弹窗');
    await pause(200);
    const diffReady = await evaluate(`(()=>{const c=${one('#diffPane .diff-file-card')};return {ok:!!c,text:${one('#diffPane')}.textContent.slice(0,160)};})()`);
    assert.ok(diffReady.ok, width + ' ' + theme + ' Diff 内容未渲染：' + diffReady.text);
    await waitFor(`!!${one('#diffPane .da-row[data-da-kind="add"] .da-code')}`, '可批注的差异行');
    await click('#diffPane .da-row[data-da-kind="add"] .da-code');
    await waitFor(`!!${one('#diffPane .da-editor .da-input')}`, '行内批注编辑器');
    const editor = await evaluate(`(()=>{const i=${one('#diffPane .da-input')},r=i.getBoundingClientRect();
      return {font:parseFloat(getComputedStyle(i).fontSize),left:r.left,right:r.right,innerW:innerWidth};})()`);
    assert.ok(editor.font >= 16, width + ' ' + theme + ' 批注输入框字号不足：' + editor.font);
    assert.ok(editor.left >= -1 && editor.right <= editor.innerW + 1, width + ' ' + theme + ' 批注框横向越界');
    await evaluate(`(()=>{const i=${one('#diffPane .da-input')};i.value='这一行需要补充中文注释，说明并排看板的列数降级。';i.dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
    await click('#diffPane .da-editor [data-da-act="save"]');
    await waitFor(`(()=>{const n=${one('#diffPane .da-summary-count')};return !!n && n.textContent.includes('1 条代码批注');})()`, '批注计数变为 1');
    await waitFor(`!!${one('#diffPane .da-bubble')}`, '行内批注气泡');
    await capture(`${width}x${height}-${theme}-diff`);
    await click('#diffPane .da-summary [data-da-act="attach"]');
    await waitFor(`${one('#sheetOverlay')}.hidden`, '引用后关闭 Diff 弹窗');
    await waitFor(`!${one('#quoteTray')}.hidden && ${one('#quoteTray')}.textContent.includes('代码批注')`, '引用写入输入区');
    assert.ok(await evaluate(`${one('#quoteTray')}.textContent.includes('并排看板的列数降级')`), width + ' ' + theme + ' 引用内容缺失');
    if (!(await evaluate(`${one('#overviewDrawer')}.hidden`))) await clickDom('#drawerClose');
    // 交互结束后仍需保持零横向溢出。
    const finalScroll = await evaluate('document.documentElement.scrollWidth');
    assert.ok(finalScroll <= width + 1, width + ' ' + theme + ' 交互后横向溢出 ' + finalScroll);
    assert.deepEqual(errors, [], width + ' ' + theme + ' 浏览器错误：\n' + errors.join('\n'));
    console.log(width + '×' + height + ' ' + theme + ' 通过');
  }
  for (const [width, height] of viewports) for (const theme of themes) await combo(width, height, theme);
}

async function main() {
  const {server, close} = fixtureServer();
  await fs.mkdir(shots, {recursive: true});
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-tarobird-chromium-'));
  let browser;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(process.env.CHROMIUM_BIN || '/tmp/chromium', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + server.address().port);
  } finally {
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser, 'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    close();
    await fs.rm(profile, {recursive: true, force: true, maxRetries: 3});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
