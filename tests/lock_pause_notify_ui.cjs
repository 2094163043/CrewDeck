'use strict';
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
const shotDir = path.resolve(__dirname, '../backups/nonblocking-main-lock-20261209/shots');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const tid = 'aabbccddeeff', mid = 12, otherId = '112233445566';
const holders = '前序写任务 <A>';
// 与构建脚本保持同样的模块顺序，直接拼接最新源码，绝不读取尚未更新的 app.js。
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge',
  '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board',
  '87_plugins_center', '90_events_init',
].map(name => `${name}.js`);
const thread = {
  id: tid, title: '等锁暂停专项', running: true, waiting_lock: true,
  waiting_lock_info: {holders, overlaps: 'src/main.py', started_at: 1},
  last_status: 'running', preferred_engine: 'codex', preferred_model: 'test-model',
  workspace_dir: '/test/work', created_at: Date.now() / 1000, updated_at: Date.now() / 1000,
};
const message = {
  id: mid, role: 'assistant', status: 'streaming', engine: 'codex', model: 'test-model',
  content: '', created_at: Date.now() / 1000 - 2,
};
const bootstrap = {
  threads: [thread], thread_history_enabled: true,
  workspaces: [{path: '/test/work', name: '测试'}],
  engines: [{id: 'codex', name: 'Codex', models: ['test-model'], default_model: 'test-model'}],
  exits: [], context_windows: {},
};
const contentTypes = {
  '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

async function until(probe, label, timeout = 8000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(40);
  }
  throw new Error('等待超时：' + label);
}
function frame(opcode, payload) {
  assert.ok(payload.length < 65536, '测试 WebSocket 帧过大');
  const header = payload.length < 126
    ? [128 | opcode, payload.length]
    : [128 | opcode, 126, payload.length >> 8, payload.length & 255];
  return Buffer.concat([Buffer.from(header), payload]);
}
const send = (socket, message) => socket.write(frame(1, Buffer.from(JSON.stringify(message))));
const closeFrame = code => frame(8, Buffer.from([code >> 8, code & 255]));

async function captureScreenshot(session, filename) {
  const {data} = await session('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  const target = path.join(shotDir, filename);
  await fs.writeFile(target, Buffer.from(data, 'base64'));
  assert.ok((await fs.stat(target)).size > 0, `截图为空：${filename}`);
}

async function main() {
  const sockets = new Set();
  const connections = [];
  const bypassRequests = [];
  let sourceScript = '';
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
      .end(JSON.stringify(data));
    if (url.pathname === '/test-app.js') {
      return res.writeHead(200, {'Content-Type': 'application/javascript', 'Cache-Control': 'no-store'})
        .end(sourceScript);
    }
    if (url.pathname === '/api/auth/status') return json({unlocked: true, has_password: false, has_passcode: false, admin_node_bypass: false, username: 'admin'});
    if (url.pathname === '/api/bootstrap') return json(bootstrap);
    if (url.pathname === `/api/threads/${tid}`) return json({thread, messages: [message]});
    if (url.pathname === `/api/threads/${tid}/bypass-lock`) {
      bypassRequests.push({method: req.method, pathname: url.pathname});
      return json({ok: true});
    }
    if (url.pathname.startsWith('/api/')) return json({});
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(staticRoot, relative);
    if (!file.startsWith(staticRoot + path.sep) || relative === 'app.js') {
      return res.writeHead(404).end();
    }
    try {
      let bytes = await fs.readFile(file);
      if (relative === 'index.html') {
        bytes = Buffer.from(bytes.toString('utf8').replace(/\/static\/app\.js\?[^"'\s>]+/g, '/test-app.js'));
      }
      return res.writeHead(200, {'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store'}).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${tid}`].includes(pathname)) return socket.destroy();
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    // 客户端关闭时回送关闭帧，避免测试进程遗留连接。
    socket.on('data', bytes => {
      if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000));
    });
    if (pathname === '/ws/events') {
      send(socket, {type: 'events_snapshot', threads: [thread], context_windows: {}});
    } else {
      connections.push(socket);
      send(socket, {type: 'snapshot', thread, messages: [message]});
    }
  });

  let browser, cdp, profile;
  try {
    sourceScript = "(() => {\n'use strict';\n" + (await Promise.all(modules.map(async name => {
      const text = await fs.readFile(path.join(staticRoot, 'src', name), 'utf8');
      new (require('node:vm').Script)(text, {filename: name});
      return text;
    }))).join('') + '\n})();\n';
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-lock-pause-ui-'));
    browser = spawn(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank'], {stdio: 'ignore'});
    let browserError;
    browser.on('error', error => { browserError = error; });
    const [port, devtools] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      return (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''))
        .trim().split('\n').filter(Boolean).length === 2
        ? (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n') : null;
    }, 'Chromium 调试端口', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtools}`);
    await once(cdp, 'open');
    let sequence = 0;
    const pending = new Map();
    cdp.addEventListener('message', ({data}) => {
      const message = JSON.parse(data);
      pending.get(message.id)?.(message);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
      pending.set(id, response => {
        clearTimeout(timer);
        pending.delete(id);
        if (response.error) reject(new Error(method + ': ' + response.error.message));
        else resolve(response.result);
      });
      cdp.send(JSON.stringify({id, method, params, sessionId}));
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const cases = [
      {name: '桌面端', width: 1440, height: 900, touch: false, theme: 'light', shot: 'desktop-1440x900'},
      {name: '平板横屏', width: 1180, height: 820, touch: true, theme: 'dark', shot: 'ipad-1180x820'},
      {name: '平板端', width: 820, height: 1180, touch: true, theme: 'dark', shot: 'ipad-820x1180'},
      {name: '手机端', width: 390, height: 844, touch: true, theme: 'light', shot: 'mobile-390x844'},
      {name: '手机端深色', width: 320, height: 640, touch: true, theme: 'dark', shot: 'mobile-320x640'},
    ];
    for (const testCase of cases) {
      connections.length = 0;
      bypassRequests.length = 0;
      const {browserContextId} = await dev('Target.createBrowserContext');
      const {targetId} = await dev('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await dev('Target.attachToTarget', {targetId, flatten: true});
      const session = (method, params) => dev(method, params, sessionId);
      const errors = [];
      const record = message => {
        if (message.method === 'Runtime.exceptionThrown') {
          errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
          errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        }
      };
      try {
        await session('Page.enable');
        await session('Runtime.enable');
        await session('Log.enable');
        await session('Network.enable');
        await session('Network.setBypassServiceWorker', {bypass: true});
        await session('Emulation.setDeviceMetricsOverride', {width: testCase.width, height: testCase.height,
          deviceScaleFactor: testCase.touch ? 2 : 1, mobile: testCase.touch});
        await session('Emulation.setTouchEmulationEnabled', {enabled: testCase.touch, maxTouchPoints: 5});
        await session('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: testCase.theme}]});
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `localStorage.setItem('tailai_theme',${JSON.stringify(testCase.theme)});`,
        });
        const evaluate = async expression => {
          const response = await session('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
          if (response.exceptionDetails) {
            throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
          }
          return response.result.value;
        };
        await session('Page.navigate', {url: `${origin}/#thread=${tid}`});
        await until(() => evaluate(`location.hash==='#thread=${tid}' && document.querySelectorAll('#chatStream .turn-assistant').length===1`),
          '直接源码加载会话');
        await until(() => connections.length === 1, '会话 WebSocket');
        assert.ok(await evaluate("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize) >= 16"), '输入框字号小于 16px');

        const waitingRow = `#threadList [data-tid="${tid}"] .thread-state-ic.is-waiting-lock`;
        assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(waitingRow)})?.querySelector('svg'))`), true);
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(waitingRow)})?.title`),
          /排队等锁（已暂停 · 零词元消耗）：等待 前序写任务 <A> 释放/);
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(waitingRow)})?.querySelector('.spin-ring') !== null`), false);
        assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(waitingRow)})).animationName`), 'none');
        assert.equal(await evaluate('document.documentElement.dataset.theme'), testCase.theme);

        send(connections[0], {type: 'turn_lock_waiting', thread_id: tid, message_id: mid,
          holders, overlaps: 'src/main.py', started_at: 1});
        const waitingSelector = '#chatStream [data-lock-queue-banner="waiting"]';
        await until(() => evaluate(`document.querySelector(${JSON.stringify(waitingSelector)})?.textContent.includes('已暂停避免词元消耗')`),
          '等锁暂停横条');
        assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(waitingSelector)})?.querySelector('.lock-queue-ic'))`), true);
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(waitingSelector)}).textContent`),
          /等待 前序写任务 <A> 完成后自动开始/);
        const bypassSelector = '#chatStream [data-bypass-lock]';
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(bypassSelector)})?.textContent`), '立即开始');
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(bypassSelector)})?.dataset.bypassLock`), tid);
        // 空消息不生成重复思考折叠块，底部等待球同样保持静态。
        const pulseSelector = '#chatStream .pulse-wait';
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(pulseSelector)})?.textContent`),
          /已暂停等锁（零词元消耗）/);
        const pulseStyles = await evaluate(`(()=>{const orb=document.querySelector('#chatStream .pulse-orb.is-queued');if(!orb)return null;const s=getComputedStyle(orb);return {animation:s.animationName,shadow:s.boxShadow,background:s.backgroundColor};})()`);
        assert.ok(pulseStyles, '缺少静态等锁指示球');
        assert.equal(pulseStyles.animation, 'none');
        assert.equal(pulseStyles.shadow, 'none');
        const styles = await evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(waitingSelector)}),p=document.querySelector(${JSON.stringify(bypassSelector)}),s=getComputedStyle(b);return {display:s.display,wrap:s.flexWrap,backdrop:s.backdropFilter,buttonHeight:p.getBoundingClientRect().height};})()`);
        assert.equal(styles.display, 'flex');
        assert.equal(styles.wrap, 'wrap');
        assert.equal(styles.backdrop, 'none');
        assert.ok(styles.buttonHeight >= 36, '跳过按钮触控高度不足');
        for (const selector of ['html', 'body', '#chatStream', waitingSelector, bypassSelector]) {
          const size = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return [el.scrollWidth,el.clientWidth]})()`);
          assert.ok(size[0] <= size[1], `${selector} 横向溢出：${size.join('/')}`);
        }
        await captureScreenshot(session, `${testCase.shot}-waiting.png`);

        // 有思考内容时检查摘要节点，等锁圆点同样零动画。
        send(connections[0], {type: 'turn_telemetry', thread_id: tid, message_id: mid, thinking: '初步检查',
          telemetry: {current_phase: 'connecting', lock_queue: {waiting: true, holders, overlaps: 'src/main.py', started_at: 1}}});
        const queuedThinking = '#chatStream .thinking-dot.is-queued';
        await until(() => evaluate(`document.querySelector(${JSON.stringify(queuedThinking)}) !== null`), '等锁思考摘要');
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(queuedThinking)}).closest('summary').textContent`),
          /排队等锁（已暂停 · 零词元消耗）· 等待 前序写任务 <A> 释放/);
        assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(queuedThinking)})).animationName`), 'none');

        // 不携带 lock_queue 的心跳同时更新正文，强制走完整卡片渲染，证明状态没有被 mergedSm 清空。
        send(connections[0], {type: 'turn_telemetry', thread_id: tid, message_id: mid, content: '心跳正文',
          telemetry: {current_phase: 'connecting'}});
        await until(() => evaluate(`document.querySelector('#chatStream [data-prose-idx]')?.textContent.includes('心跳正文')`), '心跳正文刷新');
        assert.ok(await evaluate(`document.querySelector(${JSON.stringify(waitingSelector)})?.textContent.includes('已暂停避免词元消耗')`),
          '无 lock_queue 的心跳冲掉了等待横条');

        const point = await until(() => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(bypassSelector)});el.scrollIntoView({block:'center',inline:'nearest'});const b=el.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;return b.width&&b.height&&el.contains(document.elementFromPoint(x,y))?{x,y}:null})()`),
          '跳过按钮点击区');
        if (testCase.touch) {
          await session('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
          await session('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        } else {
          for (const type of ['mousePressed', 'mouseReleased']) {
            await session('Input.dispatchMouseEvent', {type, ...point, button: 'left', clickCount: 1});
          }
        }
        await until(() => bypassRequests.length === 1, '跳过等锁请求');
        assert.deepEqual(bypassRequests[0], {method: 'POST', pathname: `/api/threads/${tid}/bypass-lock`});
        await until(() => evaluate(`document.querySelector(${JSON.stringify(bypassSelector)})?.disabled`), '请求期间禁用按钮');

        send(connections[0], {type: 'turn_lock_acquired', thread_id: tid, message_id: mid, waited_ms: 1800, bypassed: false});
        const acquiredSelector = '#chatStream [data-lock-queue-banner="acquired"]';
        await until(() => evaluate(`document.querySelector(${JSON.stringify(acquiredSelector)})?.textContent.includes('前序写锁已释放')`), '当前会话获锁横条');
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(acquiredSelector)}).textContent`), /零词元暂停等待 1.8 秒/);
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(waitingSelector)})`), null);
        assert.equal(await evaluate('document.querySelector("#uxToast")?.textContent'), '前序任务已结束释放写锁，开始执行改动');
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(waitingRow)})`), null);
        assert.equal(await evaluate(`document.querySelector('#threadList [data-tid="${tid}"] .thread-state-ic.is-running .spin-ring') !== null`), true);
        if (testCase === cases[0]) {
          await captureScreenshot(session, `${testCase.shot}-acquired.png`);
        }

        // 获锁后无 lock_queue 的心同样不得清掉已释放横条。
        send(connections[0], {type: 'turn_telemetry', thread_id: tid, message_id: mid, content: '获锁后正文',
          telemetry: {current_phase: 'thinking'}});
        await until(() => evaluate(`document.querySelector('#chatStream [data-prose-idx]')?.textContent.includes('获锁后正文')`), '获锁后心跳正文');
        assert.ok(await evaluate(`document.querySelector(${JSON.stringify(acquiredSelector)})?.textContent.includes('前序写锁已释放')`),
          '无 lock_queue 的心跳冲掉了获锁横条');

        const globalSocket = await until(async () => sockets.size >= 2
          ? [...sockets].find(socket => socket !== connections[0]) : null, '全局事件 WebSocket');
        send(globalSocket, {type: 'turn_lock_acquired', thread_id: otherId, message_id: 99,
          waited_ms: 2400, bypassed: false, thread: {id: otherId, title: '跨会话写锁任务', running: true, waiting_lock: false}});
        await until(() => evaluate('document.querySelector("#uxToast")?.textContent === "工作区写锁已释放，「跨会话写锁任务」已自动开始改动"'),
          '后台会话获锁轻提示');
        assert.ok(await evaluate(`document.querySelector(${JSON.stringify(acquiredSelector)})`), '后台通知不应破坏当前横条');

        // 验证专属项目目录主对话非阻塞并行轻提示：不拦截启动、无跳过按钮、侧栏保持正常旋转运行态、心跳不冲掉横条。
        send(connections[0], {type: 'turn_lock_concurrent', thread_id: tid, message_id: mid,
          holders: '会话「架构分析」', overlaps: '全工作区'});
        const concurrentSelector = '#chatStream [data-lock-queue-banner="concurrent"]';
        await until(() => evaluate(`document.querySelector(${JSON.stringify(concurrentSelector)})?.textContent.includes('并行运行')`),
          '非阻塞并行轻提示横条');
        assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(concurrentSelector)})?.querySelector('.lock-queue-ic'))`), true);
        assert.match(await evaluate(`document.querySelector(${JSON.stringify(concurrentSelector)}).textContent`),
          /同目录另有 会话「架构分析」 并行运行，留意避免同时改同一文件/);
        assert.equal(await evaluate(`document.querySelector(${JSON.stringify(bypassSelector)})`), null);
        assert.equal(await evaluate(`document.querySelector('#threadList [data-tid="${tid}"] .thread-state-ic.is-running .spin-ring') !== null`), true);
        for (const selector of ['html', 'body', '#chatStream', concurrentSelector]) {
          const size = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return [el.scrollWidth,el.clientWidth]})()`);
          assert.ok(size[0] <= size[1], `${selector} 并行横条横向溢出：${size.join('/')}`);
        }
        send(connections[0], {type: 'turn_telemetry', thread_id: tid, message_id: mid, content: '并行流式输出中',
          telemetry: {current_phase: 'thinking'}});
        await until(() => evaluate(`document.querySelector('#chatStream [data-prose-idx]')?.textContent.includes('并行流式输出中')`), '并行心跳正文');
        assert.ok(await evaluate(`document.querySelector(${JSON.stringify(concurrentSelector)})?.textContent.includes('会话「架构分析」')`),
          '无 lock_queue 的心跳冲掉了并行轻提示横条');
        await captureScreenshot(session, `${testCase.shot}-concurrent.png`);

        assert.deepEqual(errors, [], '浏览器运行错误');
        console.log(`${testCase.name} ${testCase.width}×${testCase.height} ${testCase.theme}：通过`);
      } finally {
        await dev('Target.disposeBrowserContext', {browserContextId});
      }
    }
    console.log('等锁暂停、跳过、心跳保留与双场景通知 5/5 通过');
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (profile) await fs.rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
