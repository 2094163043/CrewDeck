'use strict';
// 设置保存守卫 UI 验收（第一步：骨架 + 基础检查）：真实 Chromium 验证保存底栏、脏标记与即时保存提示。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..'), staticRoot = path.join(root, 'static');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const bootstrap = {
  ok: true, authenticated: true, auth_required: false, default_workspace: '/workspace/demo', workspaces: [{ id: 'demo', name: '默认空间', path: '/workspace/demo' }],
  threads: [{ id: 'abcdef123456', title: '设置保存守卫', engine: 'agy', model: 'gemini-4-neon', status: 'idle', running: false, workspace_dir: '/workspace/demo', updated_at: 1796650000, created_at: 1796640000 }],
  engines: [{ id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] }],
  engine_accounts: { agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } },
  custom_providers: [], exits: [{ id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'direct' }],
  pc_hosts: [], pc_sessions_deferred: true, context_windows: {}, active_runs: [], local_gateways: [], gateway_plugin_config: {}, custom_exits: {},
  workbench_customization: { translate_mode: 'google', translate_provider: '', translate_model: '', translate_exit: '' }, ui_prefs: { browser_notify: false, task_popup_notify: false, show_unauth_engines: false, show_local_gateways: false },
};
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json; charset=utf-8' };

function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value)), head = body.length < 126 ? Buffer.from([129, body.length]) : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

async function startServer() {
  const posts = [], sockets = new Set();
  let wc = { ...bootstrap.workbench_customization };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (body, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    const readBody = () => new Promise(resolve => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } }); });
    if (req.method === 'POST') return void readBody().then(body => {
      posts.push({ path: url.pathname, body });
      try {
        assert.ok(!(url.pathname === '/api/im/config' && body.feishu && body.feishu.feishu), 'IM 配置不得双层嵌套 feishu');
        if (url.pathname === '/api/settings/workbench-customization') { wc = { ...wc, ...body }; return json({ ok: true, workbench_customization: wc }); }
        json(url.pathname === '/api/ui-prefs' ? { ok: true, ui_prefs: body } : { ok: true });
      } catch (error) { json({ ok: false, error: error.message }, 500); }
    });
    if (url.pathname === '/api/bootstrap') return json(bootstrap);
    if (url.pathname === '/api/auth/status') return json({ access_mode: 'private', has_password: false, username: 'admin', min_password_len: 8, can_disable_password: true, unlocked: true });
    if (url.pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: bootstrap.ui_prefs });
    if (url.pathname === '/api/push/config') return json({ ok: true });
    if (url.pathname === '/api/im/config') return json({ ok: true, config: { defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {} }, status: {} });
    if (url.pathname === '/api/client/releases') return json({ platforms: {} });
    if (url.pathname === '/api/client/config') return json({ github_repo: 'tailaihq/tail-ai', mirror_mode: 'github_mirror', auto_sync_assets: true, ios_testflight_url: '', harmony_store_url: '' });
    if (url.pathname === '/api/settings/workbench-customization') return json({ ok: true, workbench_customization: wc });
    if (url.pathname === '/api/settings/exits') return json({ ok: true, exits: bootstrap.exits, custom_exits: {} });
    if (url.pathname.startsWith('/api/threads/')) return json({ thread: bootstrap.threads[0], messages: [], has_more_messages: false, queued_prompts: [] });
    if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(200, { 'Content-Type': mime['.html'] }); return res.end(fs.readFileSync(path.join(staticRoot, 'index.html'))); }
    if (url.pathname.startsWith('/static/')) {
      const file = path.resolve(staticRoot, '.' + url.pathname.slice('/static'.length));
      if (file.startsWith(staticRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) { res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }); return res.end(fs.readFileSync(file)); }
    }
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found');
  });
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://127.0.0.1').pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket)); sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => { if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 2, 3, 232])); });
    sendWs(socket, { type: 'events_snapshot', threads: bootstrap.threads, context_windows: {} });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { port: server.address().port, posts, close() { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); } };
}

function findChromium() {
  return [process.env.CHROMIUM_BIN, process.env.TAILAI_CHROMIUM, '/tmp/chromium', '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(file => file && fs.existsSync(file));  // privacy-audit: ignore
}

async function launchChromium() {
  const binary = findChromium();
  assert.ok(binary, '未找到 Chromium 可执行文件');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-settings-guard-'));
  const child = spawn(binary, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-proxy-server', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 150 && !port; i++, await sleep(40)) {
    const file = path.join(profile, 'DevToolsActivePort');
    if (fs.existsSync(file)) port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
  }
  assert.ok(port, 'Chromium 调试端口启动超时');
  const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
  const ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  let serial = 0;
  const pending = new Map(), errors = [];
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'pageerror');
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
    if (message.id && pending.has(message.id)) { const callbacks = pending.get(message.id); pending.delete(message.id); if (message.error) callbacks.reject(new Error(message.error.message)); else callbacks.resolve(message.result); }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++serial; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
    return result.result.value;
  };
  const waitFor = async (expression, label, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await evalJs(expression)) return; await sleep(50); }
    throw new Error(`等待超时：${label}`);
  };
  const click = async selector => {
    const point = await evalJs(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('缺少元素 ${selector}'); element.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'}); const rect = element.getBoundingClientRect(); return {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2}; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
  return { send, evalJs, waitFor, click, errors, close() { try { ws.close(); } catch {} try { child.kill('SIGKILL'); } catch {} fs.rmSync(profile, { recursive: true, force: true }); } };
}

// 稳定的「打开设置」入口：侧栏在窄屏可能收起，直接触发按钮 click 并严格等待弹窗打开且停在默认 general 页。
async function openSettings(cdp) {
  await cdp.evalJs(`document.getElementById('sideSettingsBtn').click()`);
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === false && document.getElementById('settingsPane')?.dataset.tab === 'general'`, '设置弹窗打开且停在 general');
}

// 高级上下文折叠块默认收起，访问内部翻译与标题控件前模拟点击摘要展开。
async function expandAdvancedContext(cdp) {
  const open = await cdp.evalJs(`document.getElementById('advancedContextFold')?.open === true`);
  if (open) return;
  await cdp.evalJs(`(() => { const fold = document.getElementById('advancedContextFold'); if (fold && !fold.open) { const summary = fold.querySelector(':scope > summary'); if (summary) summary.click(); } })()`);
  await cdp.waitFor(`document.getElementById('advancedContextFold')?.open === true`, '高级上下文折叠展开');
}

async function runBasicChecks(cdp, posts) {
  assert.ok(Array.isArray(posts), 'posts 必须为数组');
  const snapshot = () => cdp.evalJs(`(() => {
    const pane = document.getElementById('settingsPane'), bar = document.getElementById('settingsSaveBar');
    const nav = pane && document.querySelector('[data-settings-tab="' + pane.dataset.tab + '"]');
    return { tab: pane?.dataset.tab, hasBar: Boolean(bar), dirty: bar?.dataset.dirty ?? null, savedFlash: bar?.dataset.savedFlash ?? null,
      hint: document.getElementById('settingsSaveHint')?.textContent || '', saveDisabled: document.getElementById('settingsSaveBtn')?.disabled ?? null,
      discardHidden: document.getElementById('settingsDiscardBtn')?.hidden ?? null, unsaved: Boolean(nav?.classList.contains('has-unsaved')), chatWidth: document.documentElement.dataset.chatWidth, translateMode: document.querySelector('#translateConfigFold select[name="translate_mode"]')?.value };
  })()`);
  const isDirty = value => value === '1' || value === 'true', isClean = value => value === '0' || value === 'false';
  const pick = (value) => `(() => { const select = document.querySelector('#translateConfigFold select[name="translate_mode"]'); select.value = '${value}'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`;
  await openSettings(cdp);
  for (const tab of ['general', 'channels', 'auth', 'network', 'system']) {
    await cdp.click(`[data-settings-tab="${tab}"]`);
    await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === '${tab}'`, `设置页 ${tab}`);
    const state = await snapshot();
    assert.ok(state.hasBar, `${tab} 页应存在 #settingsSaveBar`); assert.ok(isClean(state.dirty), `${tab} 初始 data-dirty 应为 false，实际 ${state.dirty}`);
    assert.equal(state.saveDisabled, true, `${tab} 保存按钮应禁用`); assert.equal(state.discardHidden, true, `${tab} 还原按钮应隐藏`);
  }
  await cdp.click('[data-settings-tab="cowork"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'cowork'`, 'cowork 页');
  assert.equal((await snapshot()).hasBar, false, 'cowork 页不应有 #settingsSaveBar');
  await cdp.click('[data-settings-tab="general"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'general'`, '回到 general 页');
  await expandAdvancedContext(cdp);
  await cdp.evalJs(`(() => { const fold = document.getElementById('translateConfigFold'); if (fold) fold.open = true; })()`);
  await cdp.evalJs(pick('provider'));
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.dataset.dirty === 'true'`, '翻译表单脏标记');
  const dirty = await snapshot();
  assert.ok(isDirty(dirty.dirty), '修改 translate_mode 后应标记未保存'); assert.match(dirty.hint, /思考翻译与出口/, '未保存提示应包含翻译表单名'); assert.equal(dirty.unsaved, true, 'general 页签应带 has-unsaved');
  await cdp.click('[data-setting="chat_width"][data-value="wide"]');
  await cdp.waitFor(`document.documentElement.dataset.chatWidth === 'wide'`, '对话宽度生效');
  const afterWidth = await snapshot();
  assert.equal(afterWidth.chatWidth, 'wide', '对话宽度应切换为 wide'); assert.equal(afterWidth.translateMode, 'provider', '即时设置重绘后应保留翻译草稿'); assert.ok(isDirty(afterWidth.dirty), '即时设置后仍应保持未保存');
  await cdp.evalJs(pick('google'));
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.dataset.dirty === 'false'`, '恢复干净状态');
  const restored = await snapshot();
  assert.ok(isClean(restored.dirty), '改回 google 后应恢复 data-dirty=false'); assert.equal(restored.unsaved, false, '改回 google 后 has-unsaved 应消失');
  await cdp.click('[data-setting="enter"]');
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.dataset.savedFlash === 'true'`, '即时保存提示');
  const flash = await snapshot();
  assert.ok(isDirty(flash.savedFlash), '应显示 data-saved-flash=true'); assert.match(flash.hint, /已即时保存/, '提示应包含「已即时保存」');
}

// TODO_STEP2_TESTS：此处追加切页拦截、批量保存、关闭三入口与 6 视口截图。
async function runGuardAndBatchChecks(cdp, posts) {
  const dirtyIs = value => `document.getElementById('settingsSaveBar')?.dataset.dirty === '${value}'`;
  const openFold = id => cdp.evalJs(`(() => { const fold = document.getElementById(${JSON.stringify(id)}); if (fold) fold.open = true; })()`);
  const setValue = (selector, value, eventName = 'input') => cdp.evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('缺少元素 ${selector}'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('${eventName}', { bubbles: true })); })()`);

  // 1. 切页拦截与单表单保存
  await cdp.click('[data-settings-tab="general"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'general'`, 'guard：切到 general');
  await expandAdvancedContext(cdp);
  await openFold('translateConfigFold');
  await cdp.evalJs(`(() => { const select = document.querySelector('#translateConfigFold select[name="translate_mode"]'); if (!select) throw new Error('缺少 translate_mode'); select.value = 'provider'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await cdp.waitFor(dirtyIs('true'), 'guard：general 脏标记');

  await cdp.click('[data-settings-tab="channels"]');
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog')) && document.getElementById('settingsPane')?.dataset.tab === 'general'`, 'guard：切页拦截弹窗');
  await cdp.click('#settingsGuardCancelBtn');
  await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog') && document.getElementById('settingsPane')?.dataset.tab === 'general'`, 'guard：取消后保留 general');

  await cdp.click('[data-settings-tab="channels"]');
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, 'guard：二次拦截弹窗');
  await cdp.click('#settingsGuardSaveBtn');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'channels'`, 'guard：单表单保存后切到 channels');
  assert.ok(posts.some(p => p.path === '/api/settings/workbench-customization'), 'guard：单表单保存应提交 workbench-customization');
  await cdp.waitFor(dirtyIs('false'), 'guard：单表单保存后脏标记清空');

  // 2. 多表单批量保存（含隐藏 IM 草稿）
  await cdp.waitFor(`Boolean(document.getElementById('pushExternalChannels')) && Boolean(document.querySelector('[data-im-tab="feishu"]'))`, 'guard：channels 控件就绪');
  await openFold('pushExternalChannels');
  await setValue('#pushBarkGroup', 'CrewDeck-Guard');
  await cdp.click('[data-im-tab="feishu"]');
  await cdp.waitFor(`Boolean(document.getElementById('imFeishuAppId'))`, 'guard：飞书表单出现');
  await setValue('#imFeishuAppId', 'cli_guard_2026');
  await cdp.click('[data-im-tab="wechat"]');
  await cdp.waitFor(`Boolean(document.querySelector('[data-im-panel="wechat"]'))`, 'guard：切到微信面板');
  await cdp.waitFor(`document.getElementById('settingsSaveHint')?.textContent.includes('2 项未保存更改')`, 'guard：两项未保存提示');
  await cdp.click('[data-settings-tab="system"]');
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, 'guard：批量保存拦截');
  await cdp.click('#settingsGuardSaveBtn');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'system'`, 'guard：批量保存后切到 system');
  assert.ok(posts.some(p => p.path === '/api/push/config'), 'guard：批量保存应提交 push/config');
  const imPosts = posts.filter(p => p.path === '/api/im/config');
  assert.ok(imPosts.length > 0, 'guard：批量保存应提交 im/config');
  const imBody = imPosts.at(-1).body;
  assert.equal(imBody.feishu?.app_id, 'cli_guard_2026', 'guard：隐藏的飞书草稿应随批量保存提交');
  assert.ok(!imBody.feishu?.feishu, 'guard：飞书配置不得双层嵌套');

  // 3. 还原 + 关闭三入口拦截（Esc / × / 遮罩）+ 放弃
  await cdp.waitFor(`Boolean(document.getElementById('clientSyncFold'))`, 'guard：system 页 clientSyncFold');
  await openFold('clientSyncFold');
  await setValue('form[data-client-config-form] input[name="github_repo"]', 'owner/guard');
  await cdp.waitFor(dirtyIs('true'), 'guard：github_repo 脏标记');
  await cdp.click('#settingsDiscardBtn');
  await cdp.waitFor(`${dirtyIs('false')} && document.querySelector('form[data-client-config-form] input[name="github_repo"]')?.value === 'tailaihq/tail-ai'`, 'guard：还原 github_repo');

  await openFold('workbenchCustomFold');
  await setValue('form[data-wb-custom-form] input[name="admin_panel_url"]', 'https://guard.test');
  await cdp.waitFor(dirtyIs('true'), 'guard：admin_panel_url 脏标记');
  await cdp.evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog')) && document.getElementById('sheetOverlay')?.hidden === false`, 'guard：Esc 打开拦截弹窗');
  await cdp.evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog') && document.getElementById('sheetOverlay')?.hidden === false`, 'guard：二次 Esc 关闭弹窗');

  await cdp.click('#sheetCloseBtn');
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, 'guard：关闭按钮触发拦截');
  await cdp.click('#settingsGuardCancelBtn');
  await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog')`, 'guard：取消关闭拦截');

  await cdp.evalJs(`document.getElementById('sheetOverlay').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, 'guard：遮罩触发拦截');
  await cdp.click('#settingsGuardDiscardBtn');
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === true`, 'guard：放弃后关闭遮罩');

  await openSettings(cdp);
  await cdp.click('[data-settings-tab="system"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'system'`, 'guard：重开后切到 system');
  assert.equal(await cdp.evalJs(`document.getElementById('settingsSaveBar')?.dataset.dirty ?? null`), 'false', 'guard：重开应为干净状态');
  assert.equal(await cdp.evalJs(`document.querySelector('form[data-wb-custom-form] input[name="admin_panel_url"]')?.value ?? null`), '', 'guard：admin_panel_url 应还原为空');

  // 同页放弃关闭不复活：general 页改脏后关闭弹窗并放弃，重开默认 general 页不得从隐藏旧 DOM 复活脏表单。
  await cdp.click('[data-settings-tab="general"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'general'`, 'guard：回到 general（复活用例）');
  await expandAdvancedContext(cdp);
  await openFold('translateConfigFold');
  // 前序用例已把 translate_mode 保存为 'provider'，故此处改写为偏离基线的 'google' 才能可靠触发脏态。
  await cdp.evalJs(`(() => { const select = document.querySelector('#translateConfigFold select[name="translate_mode"]'); if (!select) throw new Error('缺少 translate_mode'); select.value = 'google'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await cdp.waitFor(dirtyIs('true'), 'guard：general 脏标记（复活用例）');
  await cdp.click('#sheetCloseBtn');
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, 'guard：关闭触发拦截（复活用例）');
  await cdp.click('#settingsGuardDiscardBtn');
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === true`, 'guard：放弃后关闭遮罩（复活用例）');
  await openSettings(cdp);
  assert.equal(await cdp.evalJs(`document.getElementById('settingsSaveBar')?.dataset.dirty ?? null`), 'false', 'guard：同页重开不得复活已放弃的脏表单');
  assert.equal(await cdp.evalJs(`document.querySelector('#translateConfigFold select[name="translate_mode"]')?.value ?? null`), 'provider', 'guard：同页重开 translate_mode 应回到已保存值 provider，未复活未保存的 google');

  // 4. 保存校验失败阻断切页
  await cdp.click('[data-settings-tab="network"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'network'`, 'guard：切到 network');
  await openFold('customExitsFold');
  await setValue('form[data-custom-exit-form] input[name="id"]', 'bad_exit');
  await cdp.waitFor(dirtyIs('true'), 'guard：无效出口脏标记');
  await cdp.click('[data-settings-tab="general"]');
  await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, 'guard：校验失败拦截');
  await cdp.click('#settingsGuardSaveBtn');
  await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog')`, 'guard：校验失败后关闭弹窗');
  assert.equal(await cdp.evalJs(`document.getElementById('settingsPane')?.dataset.tab ?? null`), 'network', 'guard：校验失败应留在 network');
  assert.equal(await cdp.evalJs(`document.querySelector('form[data-custom-exit-form] input[name="id"]')?.value ?? null`), 'bad_exit', 'guard：校验失败应保留输入');
  await cdp.click('#settingsDiscardBtn');
  await cdp.waitFor(dirtyIs('false'), 'guard：清理 network 脏状态');
}

async function runViewportAudit(cdp, baseUrl) {
  const viewports = [[1440, 900, 'light'], [1440, 900, 'dark'], [1024, 768, 'light'], [820, 1180, 'light'], [390, 844, 'light'], [320, 640, 'light']];
  const tabs = ['general', 'channels', 'auth', 'network', 'system', 'cowork'];
  const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : '';
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
  const shoot = async name => {
    if (!shotDir) return;
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shotDir, name), Buffer.from(shot.data, 'base64'));
  };
  // 探针：滚动到元素后确认完整落在视口内，且中心点命中自身（避免被浮层或兄弟元素误触）。
  const probe = selector => cdp.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: '缺少元素 ${selector}' };
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const inView = r.width > 0 && r.height > 0 && r.top >= -1 && r.left >= -1 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const hit = Boolean(top && (top === el || el.contains(top)));
    return { ok: true, inView, hit };
  })()`);
  const assertProbe = async (selector, label) => {
    const result = await probe(selector);
    assert.ok(result.ok, `${label} ${result.reason || ''}`);
    assert.ok(result.inView, `${label} 应完整可见`);
    assert.ok(result.hit, `${label} 应可点且无误触`);
  };
  for (const [w, h, theme] of viewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w <= 430 });
    await cdp.evalJs(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)})`);
    await cdp.send('Page.navigate', { url: `${baseUrl}?v=${w}x${h}-${theme}` });
    await cdp.waitFor(`document.readyState === 'complete' && typeof document.getElementById('sideSettingsBtn')?.onclick === 'function'`, `视口 ${w}x${h} 首页就绪`);
    await openSettings(cdp);
    // 窄屏（390×844 / 320×640）下侧栏可能收起，确认设置页签仍可见可点。
    if (w <= 430) await assertProbe('[data-settings-tab="channels"]', `视口 ${w}x${h} channels 页签`);

    for (const tab of tabs) {
      await cdp.click(`[data-settings-tab="${tab}"]`);
      await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === '${tab}'`, `视口 ${w}x${h} ${tab}`);
      const overflow = await cdp.evalJs(`(() => { const pane = document.getElementById('settingsPane'); return { doc: document.documentElement.scrollWidth, win: window.innerWidth, paneScroll: pane.scrollWidth, paneClient: pane.clientWidth }; })()`);
      assert.ok(overflow.doc <= overflow.win + 1, `${w}x${h} ${tab} 页面横向溢出：${overflow.doc} > ${overflow.win}`);
      assert.ok(overflow.paneScroll <= overflow.paneClient + 2, `${w}x${h} ${tab} 设置面板横向溢出：${overflow.paneScroll} > ${overflow.paneClient}`);
    }

    await cdp.click('[data-settings-tab="general"]');
    await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'general'`, `视口 ${w}x${h} 回 general`);
    await expandAdvancedContext(cdp);
    await cdp.evalJs(`(() => { const fold = document.getElementById('translateConfigFold'); if (fold) fold.open = true; })()`);
    // 折叠面板可点区域是 <summary>，窄屏下确认它可见且未被遮挡误触。
    if (w <= 430) await assertProbe('#translateConfigFold > summary', `视口 ${w}x${h} translateConfigFold 摘要`);
    // 刷新后 translate_mode 会重新拉取为已保存值（此时为 'provider'），动态取反值确保每个视口都能触发脏态。
    await cdp.evalJs(`(() => { const select = document.querySelector('#translateConfigFold select[name="translate_mode"]'); if (!select) throw new Error('缺少 translate_mode'); const nextMode = select.value === 'provider' ? 'google' : 'provider'; select.value = nextMode; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await cdp.waitFor(`document.getElementById('settingsSaveBar')?.dataset.dirty === 'true'`, `视口 ${w}x${h} 脏标记`);
    const bar = await cdp.evalJs(`(() => {
      const bar = document.getElementById('settingsSaveBar'); if (!bar) return { ok: false, reason: '缺少保存底栏' };
      const r = bar.getBoundingClientRect();
      const visible = r.top >= -1 && r.left >= -1 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1 && r.width > 0 && r.height > 0;
      const a = document.getElementById('settingsSaveBtn')?.getBoundingClientRect();
      const b = document.getElementById('settingsDiscardBtn')?.getBoundingClientRect();
      const overlap = Boolean(a && b && !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
      const small = [...document.querySelectorAll('#settingsPane input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), #settingsPane select, #settingsPane textarea')]
        .filter(el => { const s = getComputedStyle(el), rect = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; })
        .map(el => parseFloat(getComputedStyle(el).fontSize)).filter(size => size < 16);
      return { ok: true, visible, overlap, small: small.length };
    })()`);
    assert.ok(bar.ok, `${w}x${h} ${bar.reason || ''}`);
    assert.ok(bar.visible, `${w}x${h} 保存底栏应完整可见`);
    assert.ok(!bar.overlap, `${w}x${h} 底栏两个按钮不应重叠`);
    // 16px 防放大规则仅在 <=768px 与 pointer:coarse 下生效，820px 桌面排版不参与此检查。
    if (w <= 768) assert.equal(bar.small, 0, `${w}x${h} 触屏/窄屏可见表单控件字号应不小于 16`);
    await sleep(220);
    await shoot(`${w}x${h}-${theme}-dirty.png`);

    await cdp.click('[data-settings-tab="channels"]');
    await cdp.waitFor(`Boolean(document.getElementById('settingsUnsavedDialog'))`, `视口 ${w}x${h} 拦截弹窗`);
    const guard = await cdp.evalJs(`(() => {
      const card = document.querySelector('.settings-guard-card'); if (!card) return { ok: false, reason: '缺少拦截卡片' };
      const overflow = card.scrollWidth > card.clientWidth + 2;
      const rects = ['settingsGuardSaveBtn', 'settingsGuardDiscardBtn', 'settingsGuardCancelBtn'].map(id => document.getElementById(id)?.getBoundingClientRect()).filter(Boolean);
      let overlap = false;
      for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) { const a = rects[i], b = rects[j]; if (!(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)) overlap = true; }
      return { ok: true, overflow, overlap, count: rects.length };
    })()`);
    assert.ok(guard.ok, `${w}x${h} ${guard.reason || ''}`);
    assert.equal(guard.count, 3, `${w}x${h} 拦截卡片应有 3 个按钮`);
    assert.ok(!guard.overflow, `${w}x${h} 拦截卡片横向溢出`);
    assert.ok(!guard.overlap, `${w}x${h} 拦截按钮两两不重叠`);
    if (w <= 430) await assertProbe('#settingsGuardDiscardBtn', `视口 ${w}x${h} 放弃按钮`);
    await shoot(`${w}x${h}-${theme}-guard.png`);
    await cdp.click('#settingsGuardDiscardBtn');
    await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog')`, `视口 ${w}x${h} 清理拦截`);
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
}

async function main() {
  const server = await startServer();
  const cdp = await launchChromium();
  try {
    // 预设跳过推荐设置引导，避免首屏引导层遮挡设置页签点击。
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() })); } catch (_) {}`,
    });
    // 桌面视口基线：避免侧栏收起导致设置入口不可点，后续视口审计会再覆写尺寸。
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/` });
    await cdp.waitFor(`document.readyState === 'complete' && typeof document.getElementById('sideSettingsBtn')?.onclick === 'function'`, '首页与设置入口就绪');
    await runBasicChecks(cdp, server.posts);
    await runGuardAndBatchChecks(cdp, server.posts);
    await runViewportAudit(cdp, `http://127.0.0.1:${server.port}/`);
    assert.equal(cdp.errors.length, 0, `页面运行期错误：${cdp.errors.join(' | ')}`);
    console.log('settings_save_guard_ui: 基础检查通过');
  } finally {
    cdp.close();
    await server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
