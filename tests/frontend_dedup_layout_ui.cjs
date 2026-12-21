'use strict';
// 设置与用量弹窗前端去重合并及多端客户端卡片分层改版：
// 真实 Chromium 四视口 × 明暗双主题验收客户端卡片、安全设置页与用量趋势提示。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const shotDir = '/tmp/crewdeck-typography-verify';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const viewports = [
  { width: 1440, height: 900, name: '桌面' },
  { width: 1180, height: 820, name: '小桌面' },
  { width: 820, height: 1180, name: '平板竖' },
  { width: 390, height: 844, name: '手机' },
];
const themes = ['light', 'dark'];
const threadId = 'abcdef123456';

// 多行更新说明：包含 Markdown 标题、行首粗体与括号内英文分号，验证清洗与不断句。
const clientNotesLines = [
  '### 用量统计优化',
  '**逐轮账目**：按轮展示实际耗时与阶段拆分 (queue wait; first token; tool phase; finalize)，长内容完整不截断',
  '**设置布局**：安全与管理卡片合并为紧凑行内操作',
  '**客户端更新说明**：较长说明默认折叠为三行可见',
  '**用量趋势面板**：未选择单日时不重复展示汇总指标',
  '**双主题一致性**：明暗主题保持相同间距与对比度',
  '**舒适动效**：开启减少动态效果后关闭装饰性过渡',
];
const notesText = clientNotesLines.join('\n');
const artifactUrl = 'https://github.com/tailaihq/CrewDeck/releases/download/v1.2.0/CrewDeck-1.2.0.exe';
const releases = {
  platforms: {
    windows: {
      version: '1.2.0',
      download_url: artifactUrl,
      store_url: '',
      notes: notesText,
      notes_lines: clientNotesLines,
      artifacts: [{ version: '1.2.0', arch: 'x86_64', format: 'exe', filename: 'CrewDeck-1.2.0.exe', size: 32 * 1024 * 1024, kind: 'installer', remote_url: artifactUrl, download_url: artifactUrl, local_cached: true }],
    },
    macos: { version: '1.2.0', download_url: '', store_url: '', notes: 'macOS 稳定版', artifacts: [] },
    linux: { version: '1.2.0', download_url: '', store_url: '', notes: 'Linux 稳定版', artifacts: [] },
    android: { version: '1.2.0', download_url: '', store_url: '', notes: 'Android 稳定版', artifacts: [] },
    ios: { version: '1.2.0', download_url: '', store_url: '', notes: 'iOS 稳定版', artifacts: [] },
    harmony: { version: '1.2.0', download_url: '', store_url: '', notes: '鸿蒙稳定版', artifacts: [] },
  },
};
const config = {
  github_repo: 'tailaihq/tail-ai',
  mirror_mode: 'github_mirror',
  auto_sync_assets: true,
  ios_testflight_url: '',
  harmony_store_url: '',
};
const bootstrap = {
  ok: true,
  app_title: 'CrewDeck',
  auth_required: false,
  authenticated: true,
  tailnet_only: true,
  default_workspace: '/workspace/demo',
  workspaces: [{ id: 'demo', name: '默认空间', path: '/workspace/demo' }],
  threads: [{ id: threadId, title: '去重合并验收', engine: 'agy', model: 'gemini-4-neon', status: 'idle', running: false, workspace_dir: '/workspace/demo', updated_at: 1796650000, created_at: 1796640000 }],
  engines: [
    { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] },
  ],
  engine_accounts: { agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } },
  custom_providers: [],
  exits: [
    { id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'direct' },
    { id: 'oracle_sg', name: '新加坡直连', short_name: '新加坡直连', mode: 'direct' },
  ],
  pc_hosts: [],
  pc_sessions_deferred: true,
  context_windows: {},
  active_runs: [],
  local_gateways: [],
  gateway_plugin_config: {},
  custom_exits: {},
  workbench_customization: { translate_mode: 'google', translate_provider: '', translate_model: '', translate_exit: '' },
  admin_panel_url: 'https://admin.example.test/',
  auth: { access_mode: 'private', has_password: false, username: 'admin', min_password_len: 8, can_disable_password: true },
  ui_prefs: { browser_notify: false, task_popup_notify: false, show_unauth_engines: false, show_local_gateways: false },
};
const threadDetail = {
  thread: { ...bootstrap.threads[0] },
  messages: [],
  has_more_messages: false,
  oldest_message_id: null,
  total_messages: 0,
  queued_prompts: [],
};
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

function buildUsageSummary() {
  const daily = Array.from({ length: 7 }, (_, index) => {
    const date = `12-${String(9 + index).padStart(2, '0')}`;
    const input = 120000 + index * 15000;
    const cached = Math.round(input * 0.8);
    const output = 18000 + index * 1200;
    return {
      date,
      input_tokens: input,
      cached_tokens: cached,
      output_tokens: output,
      tokens: input + output,
      cost_usd: 12.5 + index * 1.4,
      turns: 45 + index * 3,
      by_engine: [],
      by_model: [],
    };
  });
  const sum = key => daily.reduce((total, day) => total + day[key], 0);
  const totals = {
    total_tokens: sum('tokens'),
    today_tokens: daily.at(-1).tokens,
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    cached_tokens: sum('cached_tokens'),
    cache_hit_pct: 80.0,
    cost_usd: Number(sum('cost_usd').toFixed(2)),
    turns: sum('turns'),
  };
  return { quotas: [], analytics: { days: 7, daily, totals, by_engine: [], by_model: [] } };
}

async function startServer() {
  const sockets = new Set();
  let currentConfig = { ...config };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        if (url.pathname === '/api/client/config') currentConfig = { ...currentConfig, ...body };
        if (url.pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: body });
        if (url.pathname === '/api/settings/workbench-customization') return json({ ok: true, workbench_customization: body });
        return json(url.pathname === '/api/client/config' ? currentConfig : { ok: true });
      });
      return;
    }
    if (url.pathname === '/api/bootstrap') return json(bootstrap);
    if (url.pathname === `/api/threads/${threadId}`) return json(threadDetail);
    if (url.pathname === '/api/client/config') return json(currentConfig);
    if (url.pathname === '/api/client/releases') return json(releases);
    if (url.pathname === '/api/inbox') return json({ items: [], pending_count: 0, counts: { all: 0 } });
    if (url.pathname === '/api/usage/summary') return json(buildUsageSummary());
    if (url.pathname === '/api/dots/overview') return json({ tasks: [], recent_runs: [] });
    if (url.pathname === '/api/im/config') return json({ ok: true, defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {}, pairing: {}, status: {} });
    if (url.pathname === '/api/auth/status') return json({ access_mode: 'private', has_password: false, username: 'admin', min_password_len: 8, can_disable_password: true, unlocked: true });
    if (url.pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: bootstrap.ui_prefs });
    if (url.pathname === '/api/push/config') return json({ ok: true });
    if (url.pathname === '/api/settings/workbench-customization') return json({ ok: true, workbench_customization: bootstrap.workbench_customization });
    if (url.pathname === '/api/settings/exits') return json({ ok: true, exits: bootstrap.exits, custom_exits: {} });
    if (url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'] });
      return res.end('/* 专项测试不启用真实缓存 */');
    }
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': mime['.html'] });
      return res.end(fs.readFileSync(path.join(staticRoot, 'index.html')));
    }
    if (url.pathname.startsWith('/static/')) {
      const file = path.resolve(staticRoot, '.' + url.pathname.slice('/static'.length));
      if (file.startsWith(staticRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
        return res.end(fs.readFileSync(file));
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => {
      if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 2, 3, 232]));
    });
    sendWs(socket, { type: 'events_snapshot', threads: bootstrap.threads, context_windows: {} });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    close() {
      for (const socket of sockets) socket.destroy();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

function findChromium() {
  return [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(file => file && fs.existsSync(file));
}

async function launchChromium() {
  const binary = findChromium();
  assert.ok(binary, '未找到 Chromium 可执行文件');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crewdeck-dedup-'));
  let child = null;
  let ws = null;
  try {
    child = spawn(binary, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-proxy-server', '--remote-debugging-port=0',
      '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: 'ignore' });
    let port;
    for (let i = 0; i < 150; i++) {
      const file = path.join(profile, 'DevToolsActivePort');
      if (fs.existsSync(file)) {
        port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
        if (port) break;
      }
      await sleep(40);
    }
    assert.ok(port, 'Chromium 调试端口启动超时');
    const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
    ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let serial = 0;
    const pending = new Map();
    const errors = [];
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'pageerror');
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
      }
      if (message.id && pending.has(message.id)) {
        const { resolve, reject } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
      return result.result.value;
    };
    const waitFor = async (expression, label, timeout = 10000) => {
      const deadline = Date.now() + timeout;
      let lastError = null;
      while (Date.now() < deadline) {
        try {
          if (await evalJs(expression)) return;
        } catch (error) { lastError = error; }
        await sleep(50);
      }
      throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}${errors.length ? `；页面错误：${errors.join(' | ')}` : ''}`);
    };
    const click = async selector => {
      const point = await evalJs(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) throw new Error('缺少元素 ${selector}');
        element.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
        const rect = element.getBoundingClientRect();
        return {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2};
      })()`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    };
    const screenshot = async name => {
      fs.mkdirSync(shotDir, { recursive: true });
      const result = await send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(shotDir, name);
      fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
      return file;
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    // 新档案首访时应用会弹出推荐设置引导层，预置「已跳过」记录模拟回访用户。
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() })); } catch (_) {}`,
    });
    return {
      send, evalJs, waitFor, click, screenshot, errors,
      close() {
        try { if (ws) ws.close(); } catch {}
        try { if (child) child.kill('SIGKILL'); } catch {}
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
      },
    };
  } catch (error) {
    try { if (ws) ws.close(); } catch {}
    try { if (child) child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

async function assertNoOverflow(cdp, label) {
  const overflow = await cdp.evalJs(`(() => {
    const targets = [document.documentElement, document.body];
    for (const selector of ['#sheetBody', '#sheetPanel', '#settingsPane']) {
      const el = document.querySelector(selector);
      if (el && !el.hidden && getComputedStyle(el).display !== 'none') targets.push(el);
    }
    return targets.filter(el => el && el.scrollWidth > el.clientWidth + 1)
      .map(el => (el === document.documentElement ? 'html' : el === document.body ? 'body' : (el.id || el.tagName)) + ':' + el.scrollWidth + '>' + el.clientWidth);
  })()`);
  assert.deepEqual(overflow, [], `${label} 横向溢出 ${overflow.join('|')}`);
}

async function openSettings(cdp) {
  await cdp.evalJs(`document.getElementById('sideSettingsBtn').click()`);
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === false && document.getElementById('settingsPane')?.dataset.tab === 'general'`, '设置弹窗打开');
}

async function verifyClientCard(cdp, viewport, theme, label) {
  await cdp.click('[data-settings-tab="system"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'system' && Boolean(document.getElementById('clientAppsSection'))`, `${label} 安全与管理页`);
  if (viewport.width === 820) {
    const securityPanel = await cdp.evalJs(`(() => { const rect = document.querySelector('.sheet-panel.is-settings').getBoundingClientRect(); return { height: rect.height, width: rect.width }; })()`);
    assert.ok(securityPanel.height >= 740, `${label} 平板竖屏安全与管理页高度契约 ${securityPanel.height}`);
  }
  await cdp.waitFor(`document.querySelectorAll('.client-platform-item').length === 6 && Boolean(document.querySelector('.client-selected-bar'))`, `${label} 客户端卡片数据`);

  const current = await cdp.evalJs(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform || ''`);
  if (current !== 'windows') {
    await cdp.click('.client-platform-item[data-client-platform="windows"]');
  }
  await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === 'windows' && Boolean(document.querySelector('.client-release-notes-full'))`, `${label} Windows 卡片与多行更新说明`);
  await cdp.waitFor(`document.querySelectorAll('.client-release-notes-full li').length >= 6`, `${label} 更新说明条目加载`);

  const snapshot = await cdp.evalJs(`(() => {
    const bar = document.querySelector('.client-selected-bar');
    const info = bar.querySelector('.client-selected-info');
    const actions = bar.querySelector('.client-app-actions');
    const notes = bar.querySelector('.client-release-notes-full');
    const items = Array.from(notes.querySelectorAll('li'));
    const visibleItems = items.filter(li => !li.hidden && getComputedStyle(li).display !== 'none' && li.getClientRects().length > 0);
    const rect = el => el.getBoundingClientRect();
    const text = bar.textContent || '';
    const listText = items.map(li => li.textContent).join(String.fromCharCode(10));
    return {
      barText: text,
      listText,
      totalItems: items.length,
      visibleCount: visibleItems.length,
      hasMarkdownHeading: text.includes('###'),
      hasBoldMarkers: text.includes('**'),
      hasIntactSemicolonSentence: listText.includes('(queue wait; first token; tool phase; finalize)'),
      hasToggle: Boolean(notes.querySelector('.client-notes-toggle')),
      toggleText: notes.querySelector('.client-notes-toggle')?.textContent.trim() || '',
      toggleExpanded: notes.querySelector('.client-notes-toggle')?.getAttribute('aria-expanded') || '',
      infoTop: rect(info).top,
      actionsTop: rect(actions).top,
      barWidth: rect(bar).width,
      notesWidth: rect(notes).width,
      infoBottom: rect(info).bottom,
      actionsLeft: rect(actions).left,
      hasLead: Boolean(document.querySelector('#clientAppsSection .client-apps-lead')),
      headingFontSize: parseFloat(getComputedStyle(document.querySelector('#clientAppsSection .client-apps-heading h4')).fontSize),
      cardText: document.getElementById('clientAppsSection')?.textContent || '',
    };
  })()`);
  assert.equal(snapshot.hasLead, false, `${label} 多端客户端无 .client-apps-lead 口号`);
  assert.ok(snapshot.headingFontSize >= 15, `${label} 多端客户端标题字号 >= 15px，实际 ${snapshot.headingFontSize}`);
  console.log(`实测｜${label}｜客户端标题字号=${snapshot.headingFontSize}px｜hasLead=${snapshot.hasLead}`);
  assert.ok(!snapshot.cardText.includes('高效工作'), `${label} 多端客户端不含旧口号「高效工作」`);
  assert.equal(snapshot.hasMarkdownHeading, false, `${label} 展示文本不含裸 ###`);
  assert.equal(snapshot.hasBoldMarkers, false, `${label} 展示文本不含裸 **`);
  assert.equal(snapshot.hasIntactSemicolonSentence, true, `${label} 括号内英文分号句子完整未断裂`);
  assert.equal(snapshot.totalItems, clientNotesLines.length, `${label} 更新说明条目数量为 ${clientNotesLines.length}`);
  assert.equal(snapshot.visibleCount, 3, `${label} 默认可见更新说明为 3 条`);
  assert.equal(snapshot.hasToggle, true, `${label} 超过 3 条显示展开按钮`);
  assert.equal(snapshot.toggleExpanded, 'false', `${label} 折叠按钮初始 aria-expanded=false`);
  assert.ok(snapshot.toggleText.includes('展开全部'), `${label} 折叠按钮初始文案 ${snapshot.toggleText}`);
  if (viewport.width >= 820) {
    assert.ok(Math.abs(snapshot.actionsTop - snapshot.infoTop) < 32, `${label} 操作按钮与首行信息顶部对齐差 ${Math.abs(snapshot.actionsTop - snapshot.infoTop).toFixed(1)}`);
    assert.ok(snapshot.notesWidth > snapshot.barWidth * 0.85, `${label} 更新说明宽度覆盖整卡 ${snapshot.notesWidth.toFixed(1)}/${snapshot.barWidth.toFixed(1)}`);
  } else {
    assert.ok(snapshot.actionsLeft >= 0, `${label} 手机端按钮组不溢出`);
  }
  await cdp.screenshot(`client-${viewport.width}x${viewport.height}-${theme}.png`);

  await cdp.click('.client-release-notes-full .client-notes-toggle');
  await cdp.waitFor(`document.querySelector('.client-notes-toggle')?.getAttribute('aria-expanded') === 'true'`, `${label} 更新说明展开`);
  const expanded = await cdp.evalJs(`(() => {
    const notes = document.querySelector('.client-release-notes-full');
    const items = Array.from(notes.querySelectorAll('li'));
    const visible = items.filter(li => !li.hidden && getComputedStyle(li).display !== 'none' && li.getClientRects().length > 0).length;
    return { visible, text: notes.querySelector('.client-notes-toggle')?.textContent.trim() || '' };
  })()`);
  assert.equal(expanded.visible, clientNotesLines.length, `${label} 展开后显示全部条目`);
  assert.equal(expanded.text, '收起', `${label} 展开后按钮文案为收起`);

  await cdp.click('.client-release-notes-full .client-notes-toggle');
  await cdp.waitFor(`document.querySelector('.client-notes-toggle')?.getAttribute('aria-expanded') === 'false'`, `${label} 更新说明收起`);
  const collapsed = await cdp.evalJs(`(() => {
    const notes = document.querySelector('.client-release-notes-full');
    const items = Array.from(notes.querySelectorAll('li'));
    return items.filter(li => !li.hidden && getComputedStyle(li).display !== 'none' && li.getClientRects().length > 0).length;
  })()`);
  assert.equal(collapsed, 3, `${label} 收起后恢复 3 条可见`);
  await assertNoOverflow(cdp, `${label} 客户端卡片`);
}

async function verifySecurityAndAdmin(cdp, viewport, label) {
  const security = await cdp.evalJs(`(() => {
    const bar = document.getElementById('settingsSaveBar');
    const pane = document.getElementById('settingsPane');
    const cards = Array.from(pane.querySelectorAll('#securityPaneBody'));
    const body = cards[0] || pane;
    const tags = Array.from(body.querySelectorAll('.auth-status-row .subtle-tag'));
    const inline = pane.querySelector('.setting-link-inline');
    const linkCard = inline ? inline.querySelector('.setting-link-card') : null;
    const adminLink = inline ? inline.querySelector('a') : null;
    const head = pane.querySelector('.setting-card-head');
    const cardStyle = linkCard ? getComputedStyle(linkCard) : null;
    const userInput = document.getElementById('authUserInp');
    const submit = document.querySelector('.auth-submit-btn');
    const grid = document.querySelector('.auth-form-grid.is-inline-submit');
    const inlineRect = inline ? inline.getBoundingClientRect() : null;
    return {
      hasBar: Boolean(bar),
      barHidden: bar ? bar.hidden : null,
      barDisplay: bar ? getComputedStyle(bar).display : '',
      tagCount: tags.length,
      tagText: tags.map(tag => tag.textContent.trim()).join(' | '),
      bodyText: body.textContent || '',
      adminInlineParentInHead: Boolean(inline && head && head.contains(inline)),
      adminLinkText: adminLink ? adminLink.textContent.trim() : '',
      adminLinkHref: adminLink ? adminLink.getAttribute('href') : '',
      adminNodeInTree: Boolean(linkCard && linkCard.isConnected),
      adminCardBorder: cardStyle ? cardStyle.borderTopWidth : '',
      adminCardBg: cardStyle ? cardStyle.backgroundColor : '',
      adminCardShadow: cardStyle ? cardStyle.boxShadow : '',
      adminCardPadding: cardStyle ? cardStyle.paddingTop : '',
      inlineHeight: inlineRect ? inlineRect.height : 0,
      gridCols: grid ? getComputedStyle(grid).gridTemplateColumns : '',
      hasInput: Boolean(userInput),
      inputBottom: userInput ? userInput.getBoundingClientRect().bottom : 0,
      submitBottom: submit ? submit.getBoundingClientRect().bottom : 0,
      submitHeight: submit ? submit.getBoundingClientRect().height : 0,
      inputHeight: userInput ? userInput.getBoundingClientRect().height : 0,
    };
  })()`);
  assert.equal(security.hasBar, true, `${label} 存在设置保存底栏`);
  assert.equal(security.barHidden, true, `${label} 未编辑时保存底栏 hidden=true`);
  assert.equal(security.barDisplay, 'none', `${label} 未编辑时保存底栏 display=none`);
  assert.equal(security.tagCount, 1, `${label} 登录控制区仅 1 枚合并状态胶囊`);
  assert.ok(!/private|HUB_ALLOWED_CIDRS/.test(security.tagText), `${label} 状态胶囊不含 private/HUB_ALLOWED_CIDRS`);
  assert.ok(!/private|HUB_ALLOWED_CIDRS/.test(security.bodyText), `${label} 安全区域不含内部枚举与变量名`);
  assert.equal(security.adminInlineParentInHead, true, `${label} 管理工作台入口内嵌在安全卡头部`);
  assert.equal(security.adminLinkText, '打开管理工作台 ↗', `${label} 管理工作台入口文案`);
  assert.ok(security.adminLinkHref.startsWith('https://admin.example.test'), `${label} 管理工作台链接地址`);
  assert.equal(security.adminNodeInTree, true, `${label} 管理工作台原始卡片 DOM 保留在树中`);
  assert.equal(security.adminCardBorder, '0px', `${label} 内嵌管理工作台无外框`);
  assert.equal(security.adminCardBg, 'rgba(0, 0, 0, 0)', `${label} 内嵌管理工作台无独立背景`);
  assert.equal(security.adminCardShadow, 'none', `${label} 内嵌管理工作台无阴影`);
  assert.equal(security.adminCardPadding, '0px', `${label} 内嵌管理工作台无额外内边距`);
  assert.ok(security.inlineHeight <= 36, `${label} 管理工作台入口不占高大卡片 ${security.inlineHeight}`);
  if (viewport.width === 1440) {
    assert.ok(Math.abs(security.submitBottom - security.inputBottom) <= 6, `${label} 提交按钮与输入框底边齐平 ${Math.abs(security.submitBottom - security.inputBottom).toFixed(1)}`);
    assert.equal(Math.round(security.submitHeight), Math.round(security.inputHeight), `${label} 提交按钮与输入框等高`);
  }
  await assertNoOverflow(cdp, `${label} 安全设置页`);
  await cdp.screenshot(`security-${viewport.width}x${viewport.height}-${theme_label(cdp)}.png`);

  // 修改受追踪表单后，保存底栏应自动显现且 data-dirty=true。
  await cdp.evalJs(`(() => {
    const fold = document.getElementById('clientSyncFold');
    if (fold && !fold.open) fold.open = true;
    const input = document.querySelector('form[data-client-config-form] input[name="github_repo"]');
    if (!input) throw new Error('缺少更新源配置输入框');
    input.value = 'owner/dedup-layout';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.hidden === false && document.getElementById('settingsSaveBar')?.dataset.dirty === 'true'`, `${label} 修改受追踪表单后保存底栏显现`);
  const dirty = await cdp.evalJs(`(() => {
    const bar = document.getElementById('settingsSaveBar');
    return { hidden: bar.hidden, display: getComputedStyle(bar).display };
  })()`);
  assert.equal(dirty.hidden, false, `${label} 脏状态下保存底栏移除 hidden`);
  assert.notEqual(dirty.display, 'none', `${label} 脏状态下保存底栏可见`);

  // 还原输入，避免脏状态干扰后续切换用量弹窗。
  await cdp.evalJs(`(() => {
    const input = document.querySelector('form[data-client-config-form] input[name="github_repo"]');
    input.value = 'tailaihq/tail-ai';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.hidden === true`, `${label} 还原后保存底栏隐藏`);
}

let activeTheme = 'light';
function theme_label() { return activeTheme; }

async function verifyGeneralTypography(cdp, viewport, theme, label) {
  const metrics = await cdp.evalJs(`(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const fontSans = rootStyle.getPropertyValue('--font-sans').trim();
    const fold = document.getElementById('advancedContextFold');
    const select = document.querySelector('#settingsPane select');
    return {
      paneTab: document.getElementById('settingsPane')?.dataset.tab || '',
      fontSans,
      foldOpen: fold ? fold.open : null,
      selectFont: select ? getComputedStyle(select).fontFamily : '',
    };
  })()`);
  assert.equal(metrics.paneTab, 'general', `${label} 首屏停在通用与外观页`);
  assert.equal(metrics.foldOpen, false, `${label} 通用与外观首屏高级上下文折叠默认收起`);
  const segoe = metrics.fontSans.indexOf('Segoe UI');
  const yahei = metrics.fontSans.indexOf('Microsoft YaHei');
  assert.ok(segoe >= 0 && yahei >= 0 && segoe < yahei, `${label} --font-sans 中 Segoe UI 排在 Microsoft YaHei 前：${metrics.fontSans}`);
  assert.ok(metrics.selectFont.includes('InterVar'), `${label} 原生 select 字体含 InterVar：${metrics.selectFont}`);
  console.log(`实测｜${label}｜SegoeUI@${segoe}<YaHei@${yahei}｜selectFont=${metrics.selectFont.split(',')[0].trim()}｜advancedContextFold.open=${metrics.foldOpen}`);
  await cdp.screenshot(`general-${viewport.width}x${viewport.height}-${theme}.png`);
}

async function verifyShortTabHeight(cdp, viewport, theme, label) {
  await cdp.click('[data-settings-tab="cowork"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'cowork' && Boolean(document.querySelector('.cowork-entry-card'))`, `${label} 扩展与自动化页`);
  const metrics = await cdp.evalJs(`(() => {
    const panel = document.querySelector('.sheet-panel.is-settings');
    const pane = document.getElementById('settingsPane');
    const body = pane?.querySelector('.settings-pane-body');
    const panelRect = panel.getBoundingClientRect();
    const bodyRect = body ? body.getBoundingClientRect() : panelRect;
    const paneRect = pane.getBoundingClientRect();
    return {
      height: panelRect.height,
      width: panelRect.width,
      paneClientHeight: pane.clientHeight,
      paneScrollHeight: pane.scrollHeight,
      bodyBottomGap: panelRect.bottom - bodyRect.bottom,
      paneBottomGap: panelRect.bottom - paneRect.bottom,
    };
  })()`);
  if (viewport.width === 1440) {
    assert.ok(metrics.height < 660, `${label} 桌面短页签高度自适应收紧，实际 ${metrics.height}`);
    assert.ok(metrics.bodyBottomGap + metrics.paneBottomGap < 160, `${label} 桌面短页签底部无大块留白，gap=${metrics.bodyBottomGap}+${metrics.paneBottomGap}`);
  }
  console.log(`实测｜${label}｜短页签高度=${metrics.height.toFixed(1)}px｜底部余量=${(metrics.bodyBottomGap + metrics.paneBottomGap).toFixed(1)}px`);
  await cdp.screenshot(`cowork-${viewport.width}x${viewport.height}-${theme}.png`);
}

async function verifyUsageModal(cdp, viewport, theme, label) {
  // 关闭设置弹窗后打开用量与配额弹窗，切到消耗统计查看趋势面板。
  await cdp.click('#sheetCloseBtn');
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === true`, `${label} 关闭设置弹窗`);
  await cdp.evalJs(`document.getElementById('topUsageBtn').click()`);
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === false && Boolean(document.querySelector('[data-usage-tab="analytics"]'))`, `${label} 用量弹窗打开`);
  await cdp.click('[data-usage-tab="analytics"]');
  await cdp.waitFor(`Boolean(document.querySelector('#usageAnalyticsPane .usage-trend-card .trend-metrics'))`, `${label} 趋势面板渲染`);
  // 将 CDP 鼠标移出趋势图，避免切页滚动复位后指针恰好悬停在日期柱上触发预览态。
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await cdp.waitFor(`document.querySelector('#usageAnalyticsPane .usage-trend-card .trend-metrics')?.hidden === false`, `${label} 趋势面板回到未选日期汇总态`);
  const usage = await cdp.evalJs(`(() => {
    const metrics = document.querySelector('#usageAnalyticsPane .trend-metrics');
    const style = getComputedStyle(metrics);
    const metricsRect = metrics.getBoundingClientRect();
    return {
      metricsHidden: metrics.hidden,
      metricsDisplay: style.display,
      metricsAttribute: metrics.hasAttribute('hidden'),
      metricsHeight: metricsRect.height,
      metricsText: metrics.textContent.trim(),
      hintExists: Boolean(document.querySelector('#usageAnalyticsPane .usage-trend-hint')),
      hasServiceTab: Boolean(document.querySelector('[data-usage-rank-tab="service"]')),
      defaultModelTab: document.querySelector('[data-usage-rank-tab="model"]')?.classList.contains('is-active') === true,
      hasHeadScope: Boolean(document.querySelector('.usage-head-scope')),
      selected: Boolean(document.querySelector('#usageAnalyticsPane .chart-pt.is-locked')),
    };
  })()`);
  assert.equal(usage.metricsAttribute, false, `${label} 未选日期时 .trend-metrics 不带 hidden 属性 ${JSON.stringify(usage)}`);
  assert.equal(usage.metricsHidden, false, `${label} 未选日期时 .trend-metrics hidden=false`);
  assert.notEqual(usage.metricsDisplay, 'none', `${label} 未选日期时 .trend-metrics 可见`);
  assert.ok(usage.metricsHeight > 0, `${label} .trend-metrics 有实际高度 ${usage.metricsHeight}`);
  assert.ok(usage.metricsText.includes('Tokens') && usage.metricsText.includes('等效费用') && usage.metricsText.includes('对话轮次'), `${label} 未选日期展示周期汇总指标`);
  assert.equal(usage.hintExists, false, `${label} 不再渲染 .usage-trend-hint 占位提示`);
  assert.equal(usage.hasServiceTab, false, `${label} 已移除按服务页签`);
  assert.equal(usage.defaultModelTab, true, `${label} 消耗排行默认选中按模型`);
  assert.equal(usage.hasHeadScope, false, `${label} 已移除全部服务标签`);
  await assertNoOverflow(cdp, `${label} 用量弹窗`);
  await cdp.screenshot(`usage-${viewport.width}x${viewport.height}-${theme}.png`);
}

async function runScenario(cdp, server, viewport, theme) {
  activeTheme = theme;
  const label = `${viewport.width}x${viewport.height} ${theme}`;
  cdp.errors.length = 0;
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: viewport.width <= 430,
  });
  await cdp.evalJs(`(() => {
    localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
    localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() }));
  })()`);
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('sideSettingsBtn')) && document.documentElement.dataset.theme === ${JSON.stringify(theme)}`, `${label} 页面加载与主题生效`);
  await cdp.waitFor(`typeof document.getElementById('sideSettingsBtn')?.onclick === 'function'`, `${label} 应用脚本就绪`);
  await assertNoOverflow(cdp, `${label} 首屏`);

  await openSettings(cdp);
  await verifyGeneralTypography(cdp, viewport, theme, label);
  await verifyShortTabHeight(cdp, viewport, theme, label);
  await verifyClientCard(cdp, viewport, theme, label);
  await verifySecurityAndAdmin(cdp, viewport, label);
  await verifyUsageModal(cdp, viewport, theme, label);

  assert.deepEqual(cdp.errors, [], `${label} 控制台与页面错误：${cdp.errors.join(' | ')}`);
}

async function main() {
  let server = null;
  let cdp = null;
  try {
    fs.mkdirSync(shotDir, { recursive: true });
    server = await startServer();
    cdp = await launchChromium();
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/` });
    await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('sideSettingsBtn')) && typeof document.getElementById('sideSettingsBtn')?.onclick === 'function'`, '首次加载应用');
    for (const viewport of viewports) {
      for (const theme of themes) {
        await runScenario(cdp, server, viewport, theme);
        console.log(`通过｜${viewport.width}x${viewport.height} ${theme}｜字体体系、折叠态、短页签高度、客户端卡片分层、安全页紧凑布局与用量趋势提示`);
      }
    }
    const shots = fs.readdirSync(shotDir).filter(name => name.endsWith('.png')).sort();
    console.log(`四视口双主题验收通过：${viewports.length * themes.length} 组，3 类截图 ${shots.length} 张，目录 ${shotDir}，console/pageerror=0`);
  } finally {
    if (cdp) await cdp.close();
    if (server) await server.close();
  }
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
