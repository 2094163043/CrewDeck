'use strict';
// 性能改造四视口真机验收：真实 Chromium CDP、长对话、单键水合与截图。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

let server;
const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const shots = path.join(root, 'backups/perf-100x-20261209/fe/shots');
const threadId = 'abcdef123456';
const version = createHash('sha256').update('perf-100x-session').digest('hex');
const messages = Array.from({ length: 20 }, (_, i) => ({
  id: i + 1, role: i % 2 ? 'assistant' : 'user', status: 'done', engine: 'agy', model: 'fixture-model',
  created_at: 1700000000 + i,
  content: (i % 2 ? '助手回复' : '用户提问') + ` 第 ${i + 1} 条：` + '长对话性能验收内容。'.repeat(i % 3 + 1),
}));
const thread = { id: threadId, title: '性能验收长对话', running: false, status: 'idle', message_count: 20, engine: 'agy', model: 'fixture-model' };
const detail = { thread, messages, has_more_messages: false, before: null, compact_events: [], version };
const viewports = [
  { width: 1440, height: 900, name: 'desktop-1440x900' },
  { width: 1024, height: 768, name: 'ipad-1024x768' },
  { width: 820, height: 1180, name: 'ipad-820x1180' },
  { width: 390, height: 844, name: 'mobile-390x844' },
];

// 页面内完成交互与渲染断言，并通过 CDP 回传明确失败位置。
async function scenario() {
  const $ = selector => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && (!state.messages.length || $('.chat-scroll.is-positioning'))) await sleep(20);
  check(state.activeThreadId === 'abcdef123456' && state.messages.length === 20, '20 条长对话未加载完成');
  await sleep(150);
  check(!$('.chat-scroll').classList.contains('is-positioning'), '定位状态未结束');
  const cards = [...document.querySelectorAll('.chat-stream > :is(.turn-user, .turn-assistant)')];
  check(cards.length === 20, `消息卡片数量异常：${cards.length}`);
  check(getComputedStyle(cards[0]).contentVisibility === 'auto', '首条历史消息未启用 content-visibility');
  check(getComputedStyle(cards.at(-1)).contentVisibility === 'visible', '末尾消息不应跳过渲染');
  check(parseFloat(getComputedStyle($('#promptInput')).fontSize) >= 16, '输入框字号小于 16px');
  check(document.documentElement.scrollWidth <= innerWidth + 1, `横向溢出 ${document.documentElement.scrollWidth}/${innerWidth}`);
  const boxes = [...document.querySelectorAll('.composer-bar button')].filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').map(el => el.getBoundingClientRect());
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    check(!(Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1), `输入区按钮重叠 ${i}/${j}`);
  }
  $('#modelChipBtn').click();
  check(!$('#modelPopover').hidden, '模型浮层未打开');
  $('#modelChipBtn').click();
  $('#sideSettingsBtn').click();
  check(!$('#sheetOverlay').hidden && $('#settingsPane'), '设置二级弹窗未打开');
  $('#sheetCloseBtn')?.click();
  await sleep(80);

  // 清空内存并写入目标单键，验证无需 getAll 全量扫描即可恢复。
  const targetPath = '/api/threads/abcdef123456';
  const snapshot = detailCache.get(targetPath) || { thread: state.threads.find(t => t.id === state.activeThreadId), messages: state.messages, version: 'a'.repeat(64) };
  await idbDeleteDetail(targetPath);
  detailCache.delete(targetPath);
  // 直接构造单条持久记录，排除业务缓存容量与淘汰策略对水合验收的干扰。
  const db = await openDetailDb();
  check(db, 'IndexedDB 数据库打开失败');
  await new Promise((resolve, reject) => {
    const tx = db.transaction(DETAIL_IDB_STORE, 'readwrite');
    tx.objectStore(DETAIL_IDB_STORE).put({ path: targetPath, version: snapshot.version, data: snapshot, savedAt: Date.now() });
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
  });
  await sleep(100);
  const stored = await idbGetDetail(targetPath);
  const hit = await hydratePriorityOpenDetail();
  check(hit === true && detailCache.get(targetPath)?.version === snapshot.version && detailCache.get(targetPath)?.messages?.length === 20, 'IndexedDB 单键水合未进入 detailCache：' + JSON.stringify({ hash: location.hash, last: localStorage.getItem(lastOpenKey), unlocked: isDetailUnlocked(), stored: Boolean(stored && stored.data), version: stored?.version === stored?.data?.version, snapshotVersion: snapshot.version, cached: detailCache.has(targetPath) }));
  return { cards: cards.length, buttons: boxes.length, hydration: hit };
}

async function main() {
  fs.mkdirSync(shots, { recursive: true });
  const bundle = fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
  const script = bundle.replace('  init();', () => `  init().then(() => (${scenario.toString()})()).then(r => window.__perfReport = {ok:true, ...r}, e => window.__perfReport = {ok:false, error:e.stack || String(e)});`);
  const page = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    let raw = ''; for await (const part of req) raw += part;
    try {
      if (url.pathname === '/api/bootstrap') return json({ threads: [thread], pcSessions: [], workspaces: [], thread_history_enabled: true, exits: [], engine_accounts: {}, context_windows: {}, engines: [{ id: 'agy', name: 'AGY', logged_in: true, preset_models: [{ id: 'fixture-model', label: 'Fixture' }] }] });
      if (url.pathname === '/api/threads/' + threadId) return json(detail);
      if (url.pathname === '/api/ui-prefs') return json({ ui_prefs: JSON.parse(raw || '{}') });
      if (url.pathname === '/') return res.writeHead(200, { 'Content-Type': types['.html'] }).end(page);
      if (url.pathname === '/static/app.js') return res.writeHead(200, { 'Content-Type': types['.js'] }).end(script);
      if (url.pathname.startsWith('/api/')) return json({});
      const file = path.resolve(staticDir, '.' + url.pathname.slice('/static'.length));
      if (!url.pathname.startsWith('/static/') || !file.startsWith(staticDir + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(fs.readFileSync(file));
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('error', () => socket.destroy());
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  const results = [];
  for (const vp of viewports) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-perf-100x-'));
    const browser = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
    let ws;
    try {
      // 从 DevTools 监听端口读取实际端口，并直连页面 CDP。
      let port;
      for (let i = 0; i < 100; i++) {
        try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; if (port) break; } catch (_) {}
        await new Promise(r => setTimeout(r, 50));
      }
      assert.ok(port, 'Chromium CDP 端口启动失败');
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
      await once(ws, 'open');
      let seq = 0; const pending = new Map();
      ws.onmessage = event => { const msg = JSON.parse(event.data); if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(Error(JSON.stringify(msg.error))) : p.resolve(msg.result); } };
      const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
      await send('Page.enable');
      await send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.width === 390 });
      await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#thread=${threadId}` });
      let report;
      for (let i = 0; i < 400; i++) {
        const value = await send('Runtime.evaluate', { expression: 'window.__perfReport || null', returnByValue: true });
        if (value.result.value) { report = value.result.value; break; }
        await new Promise(r => setTimeout(r, 50));
      }
      assert.ok(report, '页面验收超时');
      assert.equal(report.ok, true, report.error || '页面断言失败');
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = path.join(shots, vp.name + '.png');
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      assert.ok(fs.statSync(file).size > 5000, '截图文件过小：' + file);
      results.push(`${vp.width}x${vp.height}: 通过（${report.cards} 消息 / ${report.buttons} 按钮 / 单键水合 ${report.hydration}）`);
    } finally {
      const closed = once(browser, 'close');
      try { if (ws?.readyState === WebSocket.OPEN) await send('Browser.close'); } catch (_) {}
      ws?.close(); browser.kill('SIGKILL');
      await Promise.race([closed, new Promise(r => setTimeout(r, 3000))]);
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  console.log(results.join('\n'));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { try { server?.closeAllConnections?.(); server?.close?.(); } catch (_) {} });
