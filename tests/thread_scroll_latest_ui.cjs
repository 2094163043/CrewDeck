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
const threads = [
  {id:'scroll-02', count:2},
  {id:'scroll-04', count:4},
  {id:'scroll-16', count:16},
  {id:'scroll-compact', count:16, compact:true},
  // 过期缓存用例：侧栏元数据必须与 fixtureDetail 的 id:1..16 完全一致，才能证明旧快照被新鲜度校验拦下。
  {id:'scroll-stale', count:16},
].map((item, index) => ({
  id:item.id, title:item.id, message_count:item.count, compact:Boolean(item.compact), running:false, unread_done:0,
  workspace_dir:'/test/scroll', preferred_engine:'agy', updated_at:1700000000 - index,
  last_msg_id:item.count,
}));
const pcSessions = [{id:'pc-scroll-04', title:'本机长回复', engine:'agy', message_count:4,
  running:false, unread_done:0, workspace_dir:'/test/scroll', synced_at:1700000000}];

function longContent(index, image = false) {
  const paragraphs = Array.from({length:14}, (_, i) =>
    `## 第 ${index + 1} 条消息 · 段落 ${i + 1}\n\n这是一段用于真实浏览器滚动回归的长回复，包含足够的文字来撑高消息卡片，并验证切换会话、分批渲染和异步内容更新之后仍然精确停在最新一条消息的底部。\n\n- 保留完整内容，避免屏外卡片被虚拟化高度误导。\n- 用户手动上滑阅读历史时，不得被任何保底动画拉回底部。`);
  return paragraphs.join('\n\n') + (image ? '\n\n![异步图片](/api/fixture/tall-image)' : '');
}
function messages(count, image = false) {
  return Array.from({length:count}, (_, i) => ({
    id:i + 1, role:i % 2 ? 'assistant' : 'user', status:'done', created_at:1700000000 + i,
    content:longContent(i, image && i === count - 1), engine:'agy', model:'fixture-model',
  }));
}
function fixtureDetail(id, pc) {
  const thread = pc ? pcSessions[0] : threads.find(item => item.id === id);
  const count = pc ? 4 : thread.message_count;
  const image = !pc && id === 'scroll-16';
  const version = createHash('sha256').update((pc ? 'pc:' : 't:') + id).digest('hex');
  return {
    thread:pc ? undefined : thread, session:pc ? thread : undefined,
    messages:messages(count, image), version, before:'older-cursor',
    compact_events:!pc && thread.compact ? [{id:'compact-1', mode:'web', after_msg_id:7,
      created_at:1700000008, summary:'已压缩前半段上下文', reason:'回归测试', engine:'agy', duration_ms:10}] : [],
  };
}

async function scenario() {
  const one = selector => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function waitFor(probe, message) {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      if (await probe()) return;
      await sleep(25);
    }
    throw Error('等待超时：' + message + '；' + JSON.stringify({active:state.activeThreadId, pc:state.activePcSessionId, loading:loadingConversation, view:snapshot(), messages:state.messages.length}));
  }
  // 「可见帧零顶部闪现」采样守卫：点击切会话前启动，assertLatest 完成后停止；
  // 只要某一帧消息流可见、卡片已显影且内容可滚动，却离底部超过 90px，就记录为顶部闪现。
  let flashGuard = null;
  function beginFlashGuard(label) {
    const violations = [];
    let running = true;
    const inspect = () => {
      if (!running) return;
      const sc = one('#chatScroll');
      if (!sc || getComputedStyle(sc).display === 'none') return;
      const cards = [...one('#chatStream').querySelectorAll('[data-msg-id]')];
      const visible = cards.some(card => getComputedStyle(card).visibility === 'visible');
      // 隐藏护盾期（is-positioning）与短内容不参与判定，避免把正常隐藏态算成闪现。
      if (!visible || sc.scrollHeight <= sc.clientHeight + 120) return;
      const bottomGap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      if (bottomGap > 90 && violations.length < 50) {
        violations.push({scrollTop:sc.scrollTop, bottomGap, visibleCards:cards.length});
      }
    };
    let raf = requestAnimationFrame(function loop() {
      if (!running) return;
      inspect();
      raf = requestAnimationFrame(loop);
    });
    const observer = new MutationObserver(inspect);
    observer.observe(one('#chatStream'), {childList:true, subtree:true, attributes:true, attributeFilter:['class','style']});
    observer.observe(one('#chatScroll'), {attributes:true, attributeFilter:['class','style']});
    flashGuard = {label, stop() {
      running = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      flashGuard = null;
      return violations.slice();
    }};
  }
  function endFlashGuard() {
    if (!flashGuard) return;
    const {label} = flashGuard;
    const violations = flashGuard.stop();
    check(!violations.length, label + ' 可见帧出现顶部闪现：' + JSON.stringify(violations.slice(0, 3)));
  }
  // 过期快照守卫：scroll-stale 打开期间只要渲染出仅 2 张卡片的旧开头快照就判失败。
  function beginStaleGuard() {
    const samples = [];
    let running = true;
    const inspect = () => {
      if (!running || state.activeThreadId !== 'scroll-stale') return;
      const cards = [...one('#chatStream').querySelectorAll('[data-msg-id]')];
      if (cards.length === 2 && samples.length < 20) {
        samples.push({count:cards.length, text:one('#chatStream').textContent.slice(0, 80)});
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(one('#chatStream'), {childList:true, subtree:true, characterData:true});
    let raf = requestAnimationFrame(function loop() {
      if (!running) return;
      inspect();
      raf = requestAnimationFrame(loop);
    });
    return {stop() {
      running = false;
      cancelAnimationFrame(raf);
      observer.disconnect();
      return samples;
    }};
  }
  function click(selector) {
    const node = one(selector);
    check(node && node.getClientRects().length && !node.disabled, '控件不可用：' + selector);
    node.click();
  }
  function openSidebar() {
    if (one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false') click('#toggleSidebarBtn');
    check(one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'true', '侧栏未展开');
  }
  async function selectRow(selector) {
    openSidebar();
    click(selector);
    if (innerWidth <= 860) {
      check(one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false', '窄屏选择会话后侧栏未自动收起');
    }
  }
  function snapshot() {
    const sc = one('#chatScroll'), cards = [...one('#chatStream').querySelectorAll('[data-msg-id]')];
    const last = cards.at(-1), rect = last?.getBoundingClientRect(), scrollRect = sc.getBoundingClientRect();
    return {
      count:cards.length, bottomGap:sc.scrollHeight - sc.scrollTop - sc.clientHeight,
      lastBottom:rect?.bottom, viewportBottom:scrollRect.bottom, hidden:one('#backBottom').hidden,
      scrollTop:sc.scrollTop, lastIndex:last?.dataset.msgIdx, empty:one('#mainStage').classList.contains('is-empty'),
    };
  }
  async function assertLatest(count, label) {
    await waitFor(() => !loadingConversation && snapshot().count === count, label + '渲染');
    // 等待 requestIdleCallback 分批 prepend、两帧 UI 修正及异步图片加载完成。
    await waitFor(async () => {
      await frame();
      const value = snapshot();
      return value.bottomGap <= 4 && value.lastBottom <= value.viewportBottom + 1 &&
        value.lastIndex === String(count - 1) && value.hidden;
    }, label + '贴底');
    await sleep(180);
    await frame();
    const value = snapshot();
    check(value.bottomGap <= 4, label + '未贴底：' + JSON.stringify(value));
    check(value.lastBottom <= value.viewportBottom + 1, label + '最后一条卡片底部不在视口内：' + JSON.stringify(value));
    check(value.hidden, label + '回到底部按钮未隐藏');
    check(value.lastIndex === String(count - 1), label + '最新消息序号错误');
    // 稳定后定位护盾必须已经解除，否则消息流会一直停留在隐藏态。
    check(!one('#chatScroll').classList.contains('is-positioning'), label + '定位护盾未解除');
  }
  async function selectConversation(id, pc, count, label) {
    const selector = pc ? `[data-pcsid="${id}"]` : `[data-tid="${id}"]`;
    beginFlashGuard(label);
    try {
      await selectRow(selector);
      await waitFor(() => pc ? state.activePcSessionId === id : state.activeThreadId === id, label + '选中');
      await assertLatest(count, label);
    } catch (error) {
      // 主流程失败时静默关闭采样，避免守卫异常覆盖真实原因。
      if (flashGuard) flashGuard.stop();
      throw error;
    }
    endFlashGuard();
  }
  async function manualTop(label) {
    await waitFor(() => !loadingConversation, label + '加载结束');
    one('#chatScroll').scrollTop = 180;
    one('#chatScroll').dispatchEvent(new Event('scroll'));
    await waitFor(() => !one('#backBottom').hidden, label + '显示回到底部按钮');
    await sleep(200);
    await frame();
    const value = snapshot();
    check(value.scrollTop < 260, label + '被保底 RAF 拉回底部：' + JSON.stringify(value));
    check(value.bottomGap > 1000, label + '未远离底部：' + JSON.stringify(value));
    check(!value.hidden, label + '手动上滑后回到底部按钮被隐藏');
    check(follow === false, label + '手动上滑后 follow 未解除');
  }
  // 「异步布局撑高不误杀 follow」：scrollTop 未减小、只有 scrollHeight 增大时必须继续贴底。
  async function layoutGrowthKeepsFollow(label) {
    await waitFor(() => !loadingConversation, label + '加载结束');
    const sc = one('#chatScroll');
    const lastCard = [...one('#chatStream').querySelectorAll('[data-msg-id]')].at(-1);
    check(lastCard, label + '缺少最后一张消息卡片');
    const filler = document.createElement('div');
    filler.dataset.layoutProbe = '1';
    filler.style.cssText = 'height:400px;flex:none;';
    lastCard.append(filler);
    // 模拟图片/字体/公式异步撑高：只派发 scroll，不改变 scrollTop。
    sc.dispatchEvent(new Event('scroll'));
    await frame();
    await sleep(80);
    await frame();
    const value = snapshot();
    check(follow === true, label + '异步撑高误杀 follow：' + JSON.stringify(value));
    check(value.bottomGap <= 4, label + '异步撑高后未贴回底部：' + JSON.stringify(value));
    check(one('#backBottom').hidden === true, label + '异步撑高后误显示回到底部按钮');
    filler.remove();
    await frame();
    const restored = snapshot();
    check(follow === true && restored.bottomGap <= 4, label + '移除占位后未保持贴底：' + JSON.stringify(restored));
  }

  await waitFor(() => typeof state !== 'undefined' && state.threads.length === 5 && one('#threadList [data-tid]'), '初始化与会话列表');
  await frame();

  // 提前占住过期快照的内存缓存，阻止空闲预取把 scroll-stale 换成最新内容，保证点击瞬间仍命中旧快照。
  const stalePath = '/api/threads/scroll-stale';
  const staleRow = state.threads.find(item => item.id === 'scroll-stale');
  check(staleRow && staleRow.message_count === 16 && staleRow.last_msg_id === 16, '过期缓存用例缺少侧栏最新元数据');
  // 使用合法的 64 位版本号形态，让内存与 IDB 两道缓存都接受这条过期快照。
  const staleMessages = [1, 2].map(index => ({
    id:index, role:index % 2 ? 'assistant' : 'user', status:'done', created_at:1700000000 + index,
    content:'过期快照旧开头消息 ' + index + '\n\n' + Array.from({length:14}, (_, i) =>
      `## 第 ${index} 条旧消息 · 段落 ${i + 1}\n\n这是一段用于验证过期缓存不得提前渲染的旧开头内容，长度足以撑高消息卡片。`).join('\n\n'),
    engine:'agy', model:'fixture-model',
  }));
  const staleSnapshot = {
    thread:{...staleRow, message_count:2, last_msg_id:2, updated_at:1699999990},
    messages:staleMessages,
    version:'a'.repeat(64), before:'older-cursor', compact_events:[],
  };
  detailCache.set(stalePath, staleSnapshot);

  await selectConversation('scroll-02', false, 2, '两条消息同步分支');
  await selectConversation('scroll-04', false, 4, '四条消息同步分支');
  await selectConversation('scroll-16', false, 16, '十六条消息分批 prepend');
  await waitFor(async () => {
    const image = one('#chatStream img[src="/api/fixture/tall-image"]');
    return image?.complete && image.naturalWidth > 0;
  }, '异步图片加载');
  await assertLatest(16, '异步图片撑高后');
  check(one('#olderMessages').hidden === false, '十六条消息会话缺少 before 分页游标');

  await selectConversation('scroll-compact', false, 16, 'compact_events 压缩分割线');
  check(one('#chatStream .compact-divider')?.dataset.compactId === 'compact-1', '压缩分割线未渲染');

  await layoutGrowthKeepsFollow('压缩会话异步撑高');
  await manualTop('当前压缩会话手动上滑');
  await selectConversation('scroll-16', false, 16, '缓存十六条消息会话');

  // 过期缓存不闪现旧开头：点击前同时写入内存与 IDB 的 2 条旧快照，服务端延迟 120ms 才返回真实 16 条。
  detailCache.set(stalePath, staleSnapshot);
  await idbPutDetail(stalePath, staleSnapshot, detailCacheGen);
  const staleGuard = beginStaleGuard();
  let staleSamples = [];
  try {
    await selectConversation('scroll-stale', false, 16, '过期缓存不闪现旧开头');
  } finally {
    staleSamples = staleGuard.stop();
  }
  check(!staleSamples.length, '过期缓存先渲染了 2 条旧开头：' + JSON.stringify(staleSamples.slice(0, 3)));

  openSidebar();
  click('#newChatSideBtn');
  await waitFor(() => one('#mainStage').classList.contains('is-empty') && getComputedStyle(one('#chatScroll')).display === 'none', '新建空白画布');
  await selectConversation('scroll-04', false, 4, '空白画布后切回会话');

  openSidebar();
  click('#scopePcTab');
  await waitFor(() => one('#threadList [data-pcsid="pc-scroll-04"]'), '本机会话列表');
  await selectConversation('pc-scroll-04', true, 4, '本机 PC 长消息会话');

  await manualTop('本机会话手动上滑');
  click('#backBottom');
  await assertLatest(4, '点击回到底部按钮');

  // 四视口三端验收红线：零横向溢出、手机输入框字号不小于 16px、全程无控制台错误。
  const viewWidth = innerWidth;
  check(document.documentElement.scrollWidth <= viewWidth, viewWidth + '×' + innerHeight + ' 视口出现横向溢出：' + document.documentElement.scrollWidth);
  if (viewWidth <= 390) {
    const inputSize = parseFloat(getComputedStyle(one('#promptInput')).fontSize);
    check(inputSize >= 16, '手机窄屏输入框字号不足 16px：' + inputSize);
  }
  check(!(window.__consoleErrors || []).length, '控制台出现错误：' + JSON.stringify((window.__consoleErrors || []).slice(0, 3)));

  check((await (await fetch('/fixture/older-hits')).json()).olderHits === 0, '切换会话误触发 before 历史分页请求');
  return '通过';
}

async function verify(viewport) {
  const sockets = new Set(), prefs = {};
  let olderHits = 0, imageRequests = 0, unchangedHits = 0;
  const result = Promise.withResolvers();
  const bundle = process.env.USE_SRC_BUNDLE === '1'
    ? "(() => {\n  'use strict';\n" + modules.map(name => read('src/' + name + '.js')).join('') + '})();\n'
    : read('app.js');
  assert.equal(bundle.split('  init();').length, 2, '前端源码的初始化入口应唯一');
  const script = bundle.replace('  init();', () =>
    `  init().then(() => (${scenario.toString()})())` +
    ".then(() => window.scrollTestReport('通过'), e => window.scrollTestReport(e.stack));");
  const page = read('index.html').replace('<head>', `<head><script>
    window.scrollTestReport = text => fetch('/fixture/result',{method:'POST',body:text});
    addEventListener('error', e => { if(e.message) scrollTestReport(e.message); });
    addEventListener('unhandledrejection', e => scrollTestReport(String(e.reason)));
    // 记录全程 console.error，场景结束时统一断言为零，避免控制台错误被静默吞掉。
    window.__consoleErrors = [];
    const __consoleError = console.error.bind(console);
    console.error = (...args) => { window.__consoleErrors.push(args.map(item => String(item)).join(' ')); __consoleError(...args); };
  </script>`);
  const types = {'.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png',
    '.woff2':'font/woff2', '.html':'text/html; charset=utf-8'};
  const server = http.createServer(async (req, res) => {
    const {pathname, search} = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/fixture/older-hits') return json({olderHits});
      if (pathname === '/api/fixture/tall-image') {
        imageRequests++;
        await new Promise(resolve => setTimeout(resolve, 250));
        return res.writeHead(200, {'Content-Type':'image/svg+xml', 'Cache-Control':'public, max-age=3600'}).end(
          '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#234"/></svg>');
      }
      if (pathname === '/api/bootstrap') return json({threads, pcSessions, workspaces:[{path:'/test/scroll', name:'滚动测试'}],
        exits:[], engine_accounts:{}, context_windows:{}, engines:[{id:'agy', name:'AGY', logged_in:true, preset_models:[]}]});
      if (pathname === '/api/ui-prefs') {
        Object.assign(prefs, JSON.parse(body));
        return json({ui_prefs:prefs});
      }
      if (pathname === '/api/pc/sessions') return json({sessions:pcSessions, hosts:[]});
      const older = new URLSearchParams(search).has('before');
      if (older) olderHits++;
      const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
      const pcMatch = pathname.match(/^\/api\/pc\/sessions\/([^/]+)$/);
      if (threadMatch || pcMatch) {
        const id = (threadMatch || pcMatch)[1];
        const params = new URLSearchParams(search);
        // 过期缓存用例：真实 16 条消息延迟 120ms 返回，留出旧快照可能闪现的观察窗口。
        if (threadMatch && id === 'scroll-stale' && !older) await new Promise(resolve => setTimeout(resolve, 120));
        const ver = fixtureDetail(id, Boolean(pcMatch)).version;
        const cached = !older && params.get('known_version') === ver;
        if (cached) unchangedHits++;
        return json(cached ? {unchanged:true, version:ver} : fixtureDetail(id, Boolean(pcMatch)));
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

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-scroll-ui-'));
  let browser, exited, timer;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium','/usr/bin/chromium','/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
    browser = spawn(binary, ['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--window-size=1500,1250','--user-data-dir=' + profile,
      'http://127.0.0.1:' + server.address().port], {stdio:'ignore'});
    exited = new Promise(resolve => browser.once('close', code => {result.reject(Error('浏览器提前退出：' + code)); resolve();}));
    browser.once('error', result.reject);
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 45000);
    await result.promise;
    assert.equal(olderHits, 0, '不应请求 before 历史分页');
    assert.equal(imageRequests, 1, '异步图片用例未执行');
    assert.ok(unchangedHits >= 1, '未真实命中会话缓存 unchanged 分支');
    console.log(viewport.join('×') + ' 切换会话、分批渲染、缓存、压缩、空白画布、PC 会话及回到底部通过');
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
