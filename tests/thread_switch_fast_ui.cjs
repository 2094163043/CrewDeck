'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const staticDir = path.resolve(__dirname, '../static');
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '90_events_init',
];
// 准备 2 个工作区避免单文件夹折叠隐藏行；前 6 个非运行中会话为 t-pin-1 与 t-norm-1..5，保证后两条保持冷态
const workspaces = [{path:'/test/w1', name:'工作区1'}, {path:'/test/w2', name:'工作区2'}];
const threads = [
  {id:'t-pin-1', pinned:1, running:false, updated_at:1700000100, workspace_dir:'/test/w1'},
  {id:'t-live-1', pinned:0, running:true, updated_at:1700000095, workspace_dir:'/test/w1'},
  {id:'t-norm-1', pinned:0, running:false, updated_at:1700000090, workspace_dir:'/test/w1'},
  {id:'t-norm-2', pinned:0, running:false, updated_at:1700000080, workspace_dir:'/test/w1'},
  {id:'t-norm-3', pinned:0, running:false, updated_at:1700000070, workspace_dir:'/test/w1'},
  {id:'t-norm-4', pinned:0, running:false, updated_at:1700000060, workspace_dir:'/test/w1'},
  {id:'t-norm-5', pinned:0, running:false, updated_at:1700000050, workspace_dir:'/test/w1'},
  {id:'t-fast-cold', pinned:0, running:false, updated_at:1700000020, workspace_dir:'/test/w2'},
  {id:'t-slow-cold', pinned:0, running:false, updated_at:1700000010, workspace_dir:'/test/w2'},
].map(item => ({
  ...item, title:item.id, message_count:2, compact:false, unread_done:0, preferred_engine:'agy',
}));

function buildMessages(id) {
  return [
    {id:1, role:'user', status:'done', created_at:1700000001, content:`会话 ${id} 的用户提问`, engine:'agy', model:'fixture-model'},
    {id:2, role:'assistant', status:'done', created_at:1700000002, content:`会话 ${id} 的回复内容`, engine:'agy', model:'fixture-model'},
  ];
}
function fixtureDetail(id) {
  const thread = threads.find(item => item.id === id);
  const payload = {thread, messages:buildMessages(id), before:null, compact_events:[]};
  if (id !== 't-live-1') payload.version = createHash('sha256').update('switch-fast:' + id).digest('hex');
  return payload;
}

async function scenario() {
  const one = selector => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const fetchStats = async () => (await fetch('/fixture/stats', {cache:'no-store'})).json();
  const hitCount = (stats, id) => stats.hits.filter(item => item.id === id).length;
  async function waitFor(probe, message, interval = 20) {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      if (await probe()) return;
      await sleep(interval);
    }
    throw Error('等待超时：' + message + '；' + JSON.stringify({
      active:state.activeThreadId, loading:loadingConversation, messages:state.messages.length,
      cacheKeys:[...detailCache.keys()],
    }));
  }
  function click(selector) {
    const node = typeof selector === 'string' ? one(selector) : selector;
    check(node && node.getClientRects().length && !node.disabled, '控件不可用：' + selector);
    node.click();
  }
  function openSidebar() {
    if (one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false') click('#toggleSidebarBtn');
    check(one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'true', '侧栏未展开');
  }

  await waitFor(() => typeof state !== 'undefined' && state.threads.length === 9 && one('#threadList [data-tid="t-pin-1"]'), '初始化与会话列表');

  // a) 空闲预热：置顶与普通前 6 条命中缓存，跳过运行中与冷态会话
  await waitFor(() => detailCache.has('/api/threads/t-pin-1') && detailCache.has('/api/threads/t-norm-1'), '空闲预热前排非运行中会话');
  check(!detailCache.has('/api/threads/t-live-1'), '运行中会话 t-live-1 不应写入 detailCache');
  check(!detailCache.has('/api/threads/t-fast-cold') && !detailCache.has('/api/threads/t-slow-cold'), '冷态会话不应被空闲预热');
  check(hitCount(await fetchStats(), 't-live-1') === 0, '空闲预热阶段不应请求 t-live-1');

  // b) 内存秒开 + SWR：同步零骨架屏渲染 2 条消息，后台校验命中 unchanged
  openSidebar();
  click('[data-tid="t-pin-1"]');
  check(!one('.chat-skeleton') && state.messages.length === 2, '内存秒开未同步呈现消息或误显骨架屏');
  await waitFor(async () => !loadingConversation && (await fetchStats()).unchangedHits >= 1, 'SWR 命中 unchangedHits');

  // c) 真实 IDB 持久化、并行回填抢跑与清理
  await sleep(80);
  await waitFor(async () => {
    const rows = await idbGetAllDetails();
    return rows.some(r => r.path === '/api/threads/t-pin-1') && rows.some(r => r.path === '/api/threads/t-norm-1');
  }, 'IDB 异步落盘');
  detailCache.clear();
  check(!detailCache.has('/api/threads/t-pin-1'), '清空内存 detailCache 失败');
  await hydrateDetailCache();
  check(detailCache.has('/api/threads/t-pin-1'), 'hydrateDetailCache 未恢复 t-pin-1');

  openSidebar();
  detailCache.delete('/api/threads/t-norm-1');
  const idbStart = performance.now();
  let normSkeleton = false;
  click('[data-tid="t-norm-1"]');
  await waitFor(() => {
    if (one('.chat-skeleton')) normSkeleton = true;
    return state.activeThreadId === 't-norm-1' && state.messages.length === 2 && Boolean(one('#chatStream [data-msg-id]'));
  }, '并行 IDB 回填 t-norm-1', 10);
  const idbElapsed = performance.now() - idbStart;
  check(idbElapsed <= 140, `并行 IDB 回填超时：${Math.round(idbElapsed)}ms`);
  while (loadingConversation) {
    if (one('.chat-skeleton')) normSkeleton = true;
    await sleep(15);
  }
  check(!normSkeleton && !one('.chat-skeleton'), '并行 IDB 回填过程不应出现骨架屏');
  check(state.activeThreadId === 't-norm-1' && state.messages.length === 2, 't-norm-1 加载完成后状态异常');

  evictDetailCache('/api/threads/t-pin-1');
  check(!detailCache.has('/api/threads/t-pin-1'), 'evictDetailCache 未移除内存缓存');
  await waitFor(async () => !(await idbGetAllDetails()).some(r => r.path === '/api/threads/t-pin-1'), 'evictDetailCache 未移除 IDB 记录');
  clearDetailCache();
  check(detailCache.size === 0, 'clearDetailCache 未清空内存缓存');
  await waitFor(async () => (await idbGetAllDetails()).length === 0, 'clearDetailCache 未清空 IDB');

  // d) 运行中交互预取复用与行内操作按钮防误触
  openSidebar();
  const liveRow = one('[data-tid="t-live-1"]');
  check(liveRow, '未找到运行中会话行 t-live-1');
  const actionBtn = liveRow.querySelector('[data-history-menu], [data-pin]');
  if (actionBtn) {
    actionBtn.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, cancelable:true, pointerType:'mouse'}));
    await sleep(60);
    check(hitCount(await fetchStats(), 't-live-1') === 0, '点击行内操作按钮误触发了 t-live-1 预取');
  }
  liveRow.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, cancelable:true, pointerType:'mouse'}));
  await sleep(80);
  click(liveRow);
  await waitFor(() => !loadingConversation && state.activeThreadId === 't-live-1' && state.messages.length === 2, '切换至 t-live-1');
  check(hitCount(await fetchStats(), 't-live-1') === 1, 't-live-1 全程应仅请求 1 次');
  check(!detailCache.has('/api/threads/t-live-1'), 't-live-1 不应写入长期 detailCache');

  // e) 冷加载 180ms 去闪烁：60ms 快冷无骨架屏，320ms 慢冷展示并在完成后移除骨架屏
  openSidebar();
  let fastSkeleton = false;
  click('[data-tid="t-fast-cold"]');
  await waitFor(() => {
    if (one('.chat-skeleton')) fastSkeleton = true;
    return !loadingConversation && state.activeThreadId === 't-fast-cold' && state.messages.length === 2 && Boolean(one('#chatStream [data-msg-id]'));
  }, '快速冷加载 t-fast-cold', 10);
  check(!fastSkeleton && !one('.chat-skeleton'), '60ms 冷加载不应出现骨架屏');

  openSidebar();
  click('[data-tid="t-slow-cold"]');
  await waitFor(() => Boolean(one('.chat-skeleton[role="status"]')), '慢速冷加载应出现带 status 角色的骨架屏', 15);
  await waitFor(() => !loadingConversation && state.activeThreadId === 't-slow-cold' && state.messages.length === 2 && Boolean(one('#chatStream [data-msg-id]')), '慢速冷加载 t-slow-cold 完成', 15);
  check(!one('.chat-skeleton'), '慢速冷加载完成后骨架屏未移除');

  // f) 三端健康检查：零横向溢出、390 宽输入框字号 >= 16px、历史搜索弹窗开关正常
  check(document.documentElement.scrollWidth <= window.innerWidth, `出现横向溢出：${document.documentElement.scrollWidth} > ${window.innerWidth}`);
  if (window.innerWidth <= 390) {
    const fontSize = parseFloat(getComputedStyle(one('#promptInput')).fontSize);
    check(fontSize >= 16, `390 宽下输入框字号小于 16px：${fontSize}`);
  }
  openSidebar();
  click('#historySearchBtn');
  check(!one('#sheetOverlay').hidden, '点击历史搜索按钮后弹窗未打开');
  click('#sheetCloseBtn');
  check(one('#sheetOverlay').hidden, '关闭历史搜索弹窗失败');
  return '通过';
}

async function verify(viewport) {
  const sockets = new Set(), prefs = {}, hits = [];
  let unchangedHits = 0;
  const result = Promise.withResolvers();
  const bundle = process.env.USE_SRC_BUNDLE === '1'
    ? "(() => {\n  'use strict';\n" + modules.map(name => read('src/' + name + '.js')).join('') + '})();\n'
    : read('app.js');
  assert.equal(bundle.split('  init();').length, 2, '前端源码的初始化入口应唯一');
  const script = bundle.replace('  init();', () =>
    `  init().then(() => (${scenario.toString()})())` +
    ".then(() => window.switchTestReport('通过'), e => window.switchTestReport(e.stack || String(e)));");
  const page = read('index.html').replace('<head>', `<head><script>
    window.switchTestReport = text => fetch('/fixture/result', {method:'POST', body:text});
    addEventListener('error', e => { if (e.message) switchTestReport(e.message); });
    addEventListener('unhandledrejection', e => switchTestReport(String(e.reason)));
  </script>`);
  const types = {'.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png',
    '.woff2':'font/woff2', '.html':'text/html; charset=utf-8'};
  const server = http.createServer(async (req, res) => {
    const {pathname, search} = new URL(req.url, 'http://localhost');
    const json = (data, headers = {}) => res.writeHead(200, {'Content-Type':'application/json', ...headers}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/fixture/stats') return json({hits, unchangedHits});
      if (pathname === '/api/bootstrap') return json({
        threads, pcSessions:[], workspaces, thread_history_enabled:true,
        exits:[], engine_accounts:{}, context_windows:{}, engines:[{id:'agy', name:'AGY', logged_in:true, preset_models:[]}],
      });
      if (pathname === '/api/ui-prefs') {
        Object.assign(prefs, JSON.parse(body || '{}'));
        return json({ui_prefs:prefs});
      }
      const match = pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        const params = new URLSearchParams(search);
        const peek = params.get('peek') === '1';
        const known = params.get('known_version') || '';
        hits.push({id, peek, known});
        const delay = id === 't-norm-1' && !peek ? 240 : id === 't-fast-cold' ? 60 : id === 't-slow-cold' ? 320 : 0;
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        const detail = fixtureDetail(id);
        if (id === 't-live-1') return json(detail, {'X-TailAI-Live-Stamp':'live-stamp-1'});
        if (known && known === detail.version) {
          unchangedHits++;
          return json({unchanged:true, version:detail.version});
        }
        return json(detail);
      }
      if (pathname.startsWith('/api/')) return json({});
      if (pathname === '/') return res.writeHead(200, {'Content-Type':'text/html'}).end(
        `<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:${viewport[0]}px;height:${viewport[1]}px"></iframe></body>`);
      if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type':types['.html']}).end(page);
      if (pathname === '/static/app.js') return res.writeHead(200, {'Content-Type':types['.js']}).end(script);
      const file = path.resolve(staticDir, '.' + pathname.slice('/static'.length));
      if (!pathname.startsWith('/static/') || !file.startsWith(staticDir + path.sep) || !fs.statSync(file, {throwIfNoEntry:false})?.isFile())
        return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type':types[path.extname(file)] || 'application/octet-stream'}).end(await fs.promises.readFile(file));
    } catch (err) {
      result.reject(err);
      res.destroy();
    }
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-switch-fast-ui-'));
  let browser, exited, timer;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium','/usr/bin/chromium','/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
    browser = spawn(binary, ['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--window-size=1500,1250','--user-data-dir=' + profile,
      'http://127.0.0.1:' + server.address().port], {stdio:'ignore'});
    exited = new Promise(resolve => browser.once('close', code => { result.reject(Error('浏览器提前退出：' + code)); resolve(); }));
    browser.once('error', result.reject);
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 45000);
    await result.promise;
    assert.ok(unchangedHits >= 1, '服务端未命中 unchanged 分支');
    assert.equal(hits.filter(h => h.id === 't-live-1').length, 1, 't-live-1 全程应仅请求 1 次');
    console.log(viewport.join('×') + ' 空闲预热、秒开SWR、IDB回填清理、运行中复用、去闪烁与三端健康检查通过');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    if (exited) await exited;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:3});
  }
}

(async () => {
  for (const viewport of [[1440,900], [1024,768], [820,1180], [390,844]]) await verify(viewport);
})().catch(err => { console.error(err); process.exitCode = 1; });
