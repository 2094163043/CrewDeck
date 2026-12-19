'use strict';
// 默认贴底跟随 + 零死区上滑即停 + 一键回底专项浏览器回归：
// 直接拼接 static/src/*.js 启本地 HTTP 服务，不依赖重建 static/app.js。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const staticDir = path.resolve(__dirname, '../static');
const srcDir = path.join(staticDir, 'src');
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');
const modules = fs.readdirSync(srcDir).filter(name => name.endsWith('.js')).sort();

const oldThread = {
  id: 'follow-old', title: '贴底跟随老会话', message_count: 4, running: false, unread_done: 0,
  workspace_dir: '/test/follow', preferred_engine: 'agy', updated_at: 1700000000, last_msg_id: 4,
};

function longContent(index) {
  return Array.from({length: 8}, (_, i) =>
    `## 历史消息 ${index + 1} · 段落 ${i + 1}\n\n这是一段用于真实浏览器贴底跟随与滚动锁回归的历史内容，需要足够长以撑起可滚动高度，确保发送新消息后视口默认贴底并持续跟随流式增长。`
  ).join('\n\n');
}
function historyMessages() {
  return Array.from({length: 4}, (_, i) => ({
    id: i + 1, role: i % 2 ? 'assistant' : 'user', status: 'done', created_at: 1700000000 + i,
    content: longContent(i), engine: 'agy', model: 'fixture-model',
  }));
}
function fixtureDetail(id) {
  if (id === oldThread.id) {
    return {
      thread: oldThread,
      messages: historyMessages(),
      version: createHash('sha256').update('follow-old').digest('hex'),
      before: 'older-cursor',
      compact_events: [],
    };
  }
  return {
    thread: {id, title: id, workspace_dir: '/test/follow', running: true, message_count: 2},
    messages: [], version: '', before: null, compact_events: [],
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
    throw Error('等待超时：' + message + '；' + JSON.stringify({
      active: state.activeThreadId, loading: loadingConversation, follow, messages: state.messages.length,
      view: snapshot(), errs: (window.__consoleErrors || []).slice(0, 5), threads: state.threads?.length,
    }));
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
  function snapshot() {
    const sc = one('#chatScroll');
    const stream = one('#chatStream');
    return {
      scrollTop: sc.scrollTop,
      scrollHeight: sc.scrollHeight,
      clientHeight: sc.clientHeight,
      bottomGap: sc.scrollHeight - sc.scrollTop - sc.clientHeight,
      contentGap: typeof effectiveChatContentBottomGap === 'function' ? effectiveChatContentBottomGap(sc) : 0,
      spacerCount: document.querySelectorAll('.chat-turn-spacer').length,
      backHidden: one('#backBottom').hidden,
      cards: stream.querySelectorAll('[data-msg-id]').length,
      users: stream.querySelectorAll('.turn-user[data-msg-id]').length,
      messages: state.messages.length,
    };
  }
  function checkNoSpacer(label) {
    check(snapshot().spacerCount === 0, label + ' 不应插入或残留 .chat-turn-spacer');
  }
  async function settleFollowing(label) {
    await waitFor(() => {
      const s = snapshot();
      return follow === true && s.bottomGap <= 4 && s.spacerCount === 0 && one('#backBottom').hidden;
    }, label);
  }
  async function growFollowing(assistant, chunks, label) {
    let sawOverflow = false, last = snapshot();
    for (let i = 0; i < chunks; i++) {
      const before = snapshot();
      check(follow === true, label + ' 增长前应保持跟随');
      assistant.content += '\n\n' + `## 流式增长片段 ${i + 1}\n\n` + Array.from({length: 2}, (_, j) =>
        `流式输出持续增长内容 ${i + 1}-${j + 1}，用于验证默认贴底跟随期间视口自然贴着底部走。`).join('\n\n');
      scheduleTurn(assistant, true);
      await settleFollowing(`${label} 第 ${i + 1} 段贴底`);
      const after = snapshot();
      checkNoSpacer(label);
      check(after.scrollHeight >= before.scrollHeight, label + ' 内容高度异常减少');
      if (after.scrollHeight > after.clientHeight + 100) sawOverflow = true;
      if (before.scrollHeight > before.clientHeight + 100) {
        check(after.scrollTop + 1 >= before.scrollTop, label + ' 跟随态 scrollTop 不应上退：' + JSON.stringify({before, after}));
      }
      last = after;
    }
    check(sawOverflow, label + ' 夹具未超过一屏');
    return last;
  }
  async function appendStream(assistant, text) {
    assistant.content += '\n\n' + text;
    scheduleTurn(assistant, true);
    await frame();
  }
  async function restoreWithBackBottom(label) {
    click('#backBottom');
    check(follow === true, label + ' 点击后应立即恢复 follow');
    check(one('#backBottom').hidden, label + ' 点击后应立即隐藏按钮');
    check(snapshot().bottomGap <= 4, label + ' 点击后应立即直达最底：' + JSON.stringify(snapshot()));
    await settleFollowing(label + ' 回底稳定');
  }

  await waitFor(() => typeof state !== 'undefined' && state.threads.length === 1 && one('#threadList [data-tid]'), '初始化与会话列表');
  await frame();

  // 1) 老会话发新消息：立即默认贴底跟随，不插入留白；流式持续增长全程自动跟底。
  openSidebar();
  click('[data-tid="follow-old"]');
  await waitFor(() => !loadingConversation && state.activeThreadId === 'follow-old' && snapshot().cards === 4, '老会话加载');
  await settleFollowing('老会话初始贴底');
  one('#promptInput').value = '请继续排查滚动跟随问题';
  const oldSend = submitComposer();
  await frame();
  check(follow === true, '老会话发送后应立即恢复贴底跟随：' + JSON.stringify(snapshot()));
  check(snapshot().bottomGap <= 4, '老会话发送后未立即贴底：' + JSON.stringify(snapshot()));
  checkNoSpacer('老会话发送');
  await oldSend;
  await frame();
  await settleFollowing('老会话回包贴底');
  const oldAssistant = state.messages.at(-1);
  check(oldAssistant?.role === 'assistant' && oldAssistant.status === 'streaming', '缺少流式助手消息');
  const oldFollowing = await growFollowing(oldAssistant, 10, '老会话流式增长');
  check(oldFollowing.bottomGap <= 4 && oldFollowing.scrollTop > 0, '老会话超过一屏后应持续贴底：' + JSON.stringify(oldFollowing));

  // 2) 新会话首轮发消息：同样默认贴底跟随，超过一屏后继续自动跟底。
  openSidebar();
  click('#newChatSideBtn');
  await waitFor(() => one('#mainStage').classList.contains('is-empty'), '新建空白画布');
  one('#promptInput').value = '新会话第一轮消息';
  const newSend = submitComposer();
  await frame();
  check(follow === true, '新会话首轮发送后应立即贴底跟随');
  check(snapshot().bottomGap <= 4, '新会话首轮发送后未贴底：' + JSON.stringify(snapshot()));
  checkNoSpacer('新会话首轮发送');
  await newSend;
  await frame();
  await settleFollowing('新会话首轮回包贴底');
  const freshAssistant = state.messages.at(-1);
  check(freshAssistant?.role === 'assistant', '新会话缺少助手消息');
  const freshFollowing = await growFollowing(freshAssistant, 12, '新会话流式增长');
  check(freshFollowing.bottomGap <= 4 && freshFollowing.scrollTop > 0, '新会话超过一屏后应持续贴底：' + JSON.stringify(freshFollowing));

  const sc = one('#chatScroll');

  // 3) 流式期间轻滚轮上滑：零死区同步脱锁，后续内容只在下方生长，点击按钮一键回底并持续跟随。
  await appendStream(freshAssistant, '滚轮测试前刷新贴底提交');
  await settleFollowing('滚轮测试前贴底');
  const beforeWheelTop = sc.scrollTop;
  sc.dispatchEvent(new WheelEvent('wheel', {deltaY: -25, bubbles: true, cancelable: true}));
  check(follow === false, 'follow=true 时轻滚轮上滑未同步解除 follow');
  sc.scrollTop = Math.max(0, sc.scrollTop - 25);
  sc.dispatchEvent(new Event('scroll'));
  await frame();
  await frame();
  check(follow === false, '滚轮上滑后 follow 被回弹恢复');
  check(Math.abs((beforeWheelTop - sc.scrollTop) - 25) <= 3, '滚轮 25px 上滑被回弹吞掉：' + JSON.stringify({beforeWheelTop, top: sc.scrollTop}));
  check(one('#backBottom').hidden === false, '滚轮上滑离底超过 24px 时应显示 #backBottom');
  const wheelTop = sc.scrollTop;
  await appendStream(freshAssistant, '滚轮上滑后的流式推送：继续推送新内容时，已解除跟随的视图不得被拉回底部。');
  await frame();
  check(follow === false, '滚轮上滑后流式推送误恢复 follow');
  check(Math.abs(sc.scrollTop - wheelTop) <= 3, '滚轮上滑后流式推送把视图拽回底部：' + JSON.stringify({wheelTop, top: sc.scrollTop}));
  await restoreWithBackBottom('滚轮用例回底');
  await growFollowing(freshAssistant, 3, '滚轮用例回底后流式增长');

  // 4) 流式期间触控轻拖：手指下移超过 4px 即同步脱锁，稳停原位并显示回底按钮。
  await appendStream(freshAssistant, '触控测试前刷新贴底提交');
  await settleFollowing('触控测试前贴底');
  const beforeTouchTop = sc.scrollTop;
  const touchEvent = (type, y) => {
    const ev = new Event(type, {bubbles: true, cancelable: true});
    Object.defineProperty(ev, 'touches', {value: type === 'touchend' ? [] : [{clientY: y}]});
    sc.dispatchEvent(ev);
  };
  touchEvent('touchstart', 300);
  touchEvent('touchmove', 335);
  check(follow === false, 'follow=true 时触控轻拖未同步解除 follow');
  sc.scrollTop = Math.max(0, sc.scrollTop - 30);
  sc.dispatchEvent(new Event('scroll'));
  touchEvent('touchend', 0);
  await frame();
  await frame();
  check(follow === false, '触控轻拖后 follow 被回弹恢复');
  check(Math.abs((beforeTouchTop - sc.scrollTop) - 30) <= 3, '触控轻拖 30px 上滑被回弹吞掉：' + JSON.stringify({beforeTouchTop, top: sc.scrollTop}));
  check(one('#backBottom').hidden === false, '触控上滑离底超过 24px 时应显示 #backBottom');
  const touchTop = sc.scrollTop;
  await appendStream(freshAssistant, '触控上滑后的流式推送：继续推送内容不得把阅读位置拉回底部。');
  await frame();
  check(follow === false, '触控上滑后流式推送误恢复 follow');
  check(Math.abs(sc.scrollTop - touchTop) <= 3, '触控上滑后流式推送把视图拽回底部：' + JSON.stringify({touchTop, top: sc.scrollTop}));
  await restoreWithBackBottom('触控用例回底');

  // 5) 键盘上翻：PageUp/ArrowUp/Home 均零死区脱锁；真实 scrollTop 减小超过 2px 也能即刻脱锁。
  for (const key of ['PageUp', 'ArrowUp', 'Home']) {
    await appendStream(freshAssistant, `键盘 ${key} 测试前刷新贴底`);
    await settleFollowing(`键盘 ${key} 测试前贴底`);
    window.dispatchEvent(new KeyboardEvent('keydown', {key, code: key, bubbles: true, cancelable: true}));
    check(follow === false, `键盘 ${key} 未同步解除 follow`);
    sc.scrollTop = Math.max(0, sc.scrollTop - 30);
    sc.dispatchEvent(new Event('scroll'));
    await frame();
    check(follow === false, `键盘 ${key} 后 follow 被回弹恢复`);
    check(one('#backBottom').hidden === false, `键盘 ${key} 上滑后应显示 #backBottom`);
    await restoreWithBackBottom(`键盘 ${key} 回底`);
  }
  await appendStream(freshAssistant, '真实滚动减小测试前刷新贴底');
  await settleFollowing('真实滚动测试前贴底');
  await sleep(220);
  const beforeRealTop = sc.scrollTop;
  sc.scrollTop = Math.max(0, sc.scrollTop - 3);
  sc.dispatchEvent(new Event('scroll'));
  check(follow === false, '真实 scrollTop 减小超过 2px 未即刻解除 follow');
  await frame();
  check(Math.abs((beforeRealTop - sc.scrollTop) - 3) <= 3, '真实 3px 上滑被回弹吞掉');
  sc.scrollTop = Math.max(0, sc.scrollTop - 50);
  sc.dispatchEvent(new Event('scroll'));
  await frame();
  await frame();
  check(one('#backBottom').hidden === false, '真实上滑离底超过 24px 时应显示 #backBottom：' + JSON.stringify(snapshot()));

  // 6) 主动下滑：离底 50px 不恢复；间隔 >=350ms 且到距底 <=16px 才恢复跟随并隐藏按钮。
  await sleep(400);
  sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 50);
  sc.dispatchEvent(new Event('scroll'));
  await frame();
  await frame();
  check(follow === false, '离底 50px 不应恢复 follow：' + JSON.stringify(snapshot()));
  check(Math.abs(snapshot().bottomGap - 50) <= 3, '离底 50px 位置异常：' + JSON.stringify(snapshot()));
  check(one('#backBottom').hidden === false, '离底 50px 应显示 #backBottom');
  sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 10);
  sc.dispatchEvent(new Event('scroll'));
  await frame();
  await frame();
  check(follow === true, '主动下滚至离底 <=16px 未恢复 follow');
  check(one('#backBottom').hidden === true, '恢复跟底后 #backBottom 未隐藏');
  await settleFollowing('手动下滑恢复贴底');
  await growFollowing(freshAssistant, 3, '手动恢复后的流式增长');

  // 7) 内容变矮触发的浏览器钳位不能误判为用户上滑。
  const shrinkFixture = document.createElement('div');
  shrinkFixture.style.height = '600px';
  one('#chatStream').append(shrinkFixture);
  await settleFollowing('内容增高后贴底');
  shrinkFixture.remove();
  sc.dispatchEvent(new Event('scroll'));
  await settleFollowing('内容变矮钳位后贴底');
  check(follow === true, '内容变矮钳位误解除跟随');
  checkNoSpacer('全程');

  check(!(window.__consoleErrors || []).length, '控制台出现错误：' + JSON.stringify((window.__consoleErrors || []).slice(0, 3)));
  return '通过';
}

async function verify() {
  const sockets = new Set(), prefs = {};
  const result = Promise.withResolvers();
  const bundle = "(() => {\n  'use strict';\n" +
    modules.map(name => read('src/' + name)).join('') + '})();\n';
  const marker = '\n  init();\n';
  assert.equal(bundle.split(marker).length, 2, '前端源码的初始化入口应唯一');
  const script = bundle.replace(marker,
    `\n  init().then(() => (${scenario.toString()})())` +
    ".then(() => window.scrollTestReport('通过'), e => window.scrollTestReport(e.stack));\n");
  const page = read('index.html').replace('<head>', `<head><script>
    window.scrollTestReport = text => fetch('/fixture/result',{method:'POST',body:text});
    addEventListener('error', e => { if(e.message) scrollTestReport(e.message); });
    addEventListener('unhandledrejection', e => scrollTestReport(String(e.reason)));
    window.__consoleErrors = [];
    const __consoleError = console.error.bind(console);
    console.error = (...args) => { window.__consoleErrors.push(args.map(item => String(item)).join(' ')); __consoleError(...args); };
  </script>`);
  const types = {'.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8'};
  const server = http.createServer(async (req, res) => {
    const {pathname, search} = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': types['.js']}).end('');
      if (pathname === '/api/auth/status') return json({
        access_mode: 'private', auth_required: false, has_password: false, has_passcode: false,
        unlocked: true, admin_node_bypass: false, username: '', can_disable_password: true,
        min_password_len: 8, retry_after: 0,
      });
      if (pathname === '/api/bootstrap') return json({
        threads: [oldThread],
        pcSessions: [],
        workspaces: [{path: '/test/follow', name: '跟随测试'}],
        exits: [],
        engine_accounts: {},
        context_windows: {},
        turn_controls: 1,
        engines: [{id: 'agy', name: 'AGY', logged_in: true, preset_models: []}],
        ui_prefs: prefs,
        auth: {unlocked: true, has_password: false, has_passcode: false},
        thread_history_enabled: true,
        discovered_engines: [],
        installed_discovered_clis: [],
        custom_providers: [],
        local_title_models: [],
        model_metadata_overrides: {},
        model_pricing: {},
        remote_quota_presets: [],
        provider_presets: [],
        pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
        workbench_customization: {},
      });
      if (pathname === '/api/ui-prefs') {
        if (body) {
          try { Object.assign(prefs, JSON.parse(body)); } catch (_) {}
        }
        return json({ui_prefs: prefs});
      }
      if (pathname === '/api/pc/sessions') return json({sessions: [], hosts: []});
      const sendMatch = pathname.match(/^\/api\/threads\/([^/]+)\/send$/);
      if (sendMatch && req.method === 'POST') {
        const tid = decodeURIComponent(sendMatch[1]);
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch (_) {}
        await new Promise(resolve => setTimeout(resolve, 40));
        if (tid === 'new') {
          const row = {
            id: 'follow-new', title: '新会话', workspace_dir: '/test/follow', running: true,
            message_count: 2, unread_done: 0, preferred_engine: 'agy', updated_at: 1700000100,
            last_msg_id: 2, last_status: 'running',
          };
          return json({
            thread: row,
            user_message: {id: 1, thread_id: row.id, role: 'user', status: 'done', content: payload.text || '', created_at: 1700000100},
            assistant_message: {id: 2, thread_id: row.id, role: 'assistant', status: 'streaming', content: '', thinking: '', engine: 'agy', model: 'fixture-model', created_at: 1700000100},
          });
        }
        return json({
          thread: {...oldThread, running: true, message_count: 6, last_msg_id: 1002, active_turn_id: 1002},
          user_message: {id: 1001, thread_id: tid, role: 'user', status: 'done', content: payload.text || '', created_at: 1700000005},
          assistant_message: {id: 1002, thread_id: tid, role: 'assistant', status: 'streaming', content: '', thinking: '', engine: 'agy', model: 'fixture-model', created_at: 1700000005},
        });
      }
      const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch && req.method === 'GET') return json(fixtureDetail(decodeURIComponent(threadMatch[1])));
      if (pathname.startsWith('/api/')) return json({});
      if (pathname === '/') return res.writeHead(200, {'Content-Type': 'text/html'}).end(
        '<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:1440px;height:900px"></iframe></body>');
      if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type': types['.html']}).end(page);
      if (pathname === '/static/app.js') return res.writeHead(200, {'Content-Type': types['.js']}).end(script);
      const file = path.resolve(staticDir, '.' + pathname.slice('/static'.length));
      if (!pathname.startsWith('/static/') || !file.startsWith(staticDir + path.sep) || !fs.statSync(file, {throwIfNoEntry: false})?.isFile())
        return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'}).end(await fs.promises.readFile(file));
    } catch (err) {
      result.reject(err);
      res.destroy();
    }
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-follow-scroll-ui-'));
  let browser, exited, timer;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
    browser = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--window-size=1500,1250', '--user-data-dir=' + profile,
      'http://127.0.0.1:' + server.address().port], {stdio: 'ignore'});
    exited = new Promise(resolve => browser.once('close', code => {result.reject(Error('浏览器提前退出：' + code)); resolve();}));
    browser.once('error', result.reject);
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 60000);
    await result.promise;
    console.log('默认贴底跟随、无动态留白、零死区上滑即停、一键回底与主动下滑恢复跟随通过');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    if (exited) await exited;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3});
  }
}

verify().catch(err => { console.error(err); process.exitCode = 1; });
