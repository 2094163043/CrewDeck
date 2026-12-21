'use strict';

// 侧边对话 Enter 四端真实浏览器验收：直接服务正式 static 产物，接口仅作夹具。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
const CHROMIUM = process.env.CHROMIUM_BIN || '/data/apps/crewdeck-hub/bin/chromium';
const SHOT_DIR = (process.env.SCREENSHOT_DIR || '').trim() || path.join(ROOT, 'backups/branch-view-refactor-20261218/qa/branch-enter');
const THREAD_ID = 'a1b2c3d4e5f6';
const BRANCH_ID = 'b2c3d4e5f6a1';
const MESSAGE_ID = 7;
const FIRST_LINE = '侧边对话第一行';
const SECOND_LINE = '普通 Enter 发送第二行';
const EXPECTED_TEXT = `${FIRST_LINE}\n${SECOND_LINE}`;
const IME_TEXT = '输入法组合态草稿';
const VIEWPORTS = [
  {name: 'desktop-1440x900', width: 1440, height: 900, hasTouch: false, pointer: 'fine', deviceScaleFactor: 1},
  {name: 'ipad-landscape-1024x768', width: 1024, height: 768, hasTouch: true, pointer: 'coarse', deviceScaleFactor: 2},
  {name: 'ipad-portrait-768x1024', width: 768, height: 1024, hasTouch: true, pointer: 'coarse', deviceScaleFactor: 2},
  {name: 'mobile-390x844', width: 390, height: 844, hasTouch: true, pointer: 'coarse', deviceScaleFactor: 2},
];
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8',
};
const clone = value => JSON.parse(JSON.stringify(value));
const makeThread = (id, parent_thread_id) => ({
  id, parent_thread_id, title: parent_thread_id ? '侧边对话验收' : '主对话验收',
  workspace_dir: path.join(ROOT, 'workspaces/default'), pinned: 0, running: 0,
  compacting: false, queued_count: 0, unread_done: 0, last_status: 'done',
  last_msg_id: parent_thread_id ? MESSAGE_ID : 8, created_at: 1796801900, updated_at: 1796803000,
  preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'medium',
  preferred_exit: 'auto', permission_mode: 'plan',
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch { resolve(raw); }
    });
    req.on('error', reject);
  });
}

function websocketFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  assert.ok(body.length < 65536, 'WebSocket 夹具消息过长');
  const header = Buffer.alloc(body.length < 126 ? 2 : 4);
  header[0] = 0x81;
  if (body.length < 126) header[1] = body.length;
  else { header[1] = 126; header.writeUInt16BE(body.length, 2); }
  return Buffer.concat([header, body]);
}

function fixtureServer() {
  const sockets = new Set();
  const requests = [];
  const httpRequests = [];
  const hits = {forks: 0, sends: 0, snapshots: 0};
  const branch = makeThread(BRANCH_ID, THREAD_ID);
  const mainMessages = [
    {id: MESSAGE_ID, thread_id: THREAD_ID, role: 'user', content: '主对话原始问题', status: 'done', created_at: 1796801910},
    {id: 8, thread_id: THREAD_ID, role: 'assistant', content: '主对话原始回答', status: 'done', thinking: '', tool_events: [], created_at: 1796801920},
  ];
  let branchMessages = [{id: MESSAGE_ID, thread_id: BRANCH_ID, role: 'user', inherited: 1, content: '继承的主对话原文', status: 'done'}];
  let nextMessageId = 20;
  const json = (res, data, status = 200) => res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  }).end(JSON.stringify(data));
  const detail = (thread, messages) => ({
    thread: clone(thread), messages: clone(messages), has_more_messages: false,
    queued_prompts: [], version: 'branch-enter-browser-ui-v1',
  });
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://127.0.0.1');
    httpRequests.push({method: req.method, path: pathname});
    if (pathname === '/api/auth/status') return json(res, {unlocked: true, authenticated: true, auth_enabled: false});
    if (pathname === '/api/bootstrap') return json(res, {
      threads: [makeThread(THREAD_ID, null)], workspaces: [{path: path.join(ROOT, 'workspaces/default'), name: 'default'}],
      engines: [{id: 'codex', name: 'Codex', logged_in: true, models: ['gpt-5-codex'], default_model: 'gpt-5-codex'}],
      exits: [], context_windows: {}, engine_accounts: {codex: {active: 'default', items: [{id: 'default', name: '默认账号'}]}},
      gateway_bindings: {}, thread_history_enabled: true, turn_controls: 1, slash_capabilities: {},
      pc_status: {hosts: [], sessions: [], session_count: 0, sessions_deferred: false},
      ui_prefs: {thinking_display: 'auto', auto_translate_thinking: false}, custom_providers: [],
      native_orchestrator: {}, model_pricing: {},
    });
    if (pathname === '/api/threads' && req.method === 'GET') return json(res, {threads: [makeThread(THREAD_ID, null)]});
    if (pathname === `/api/threads/${THREAD_ID}` && req.method === 'GET') return json(res, detail(makeThread(THREAD_ID, null), mainMessages));
    const forkMatch = pathname.match(/^\/api\/threads\/([^/]+)\/messages\/(\d+)\/fork$/);
    if (forkMatch && req.method === 'POST') {
      assert.equal(forkMatch[1], THREAD_ID);
      assert.equal(Number(forkMatch[2]), MESSAGE_ID);
      hits.forks++;
      requests.push({kind: 'fork', method: req.method, path: pathname});
      return json(res, {thread: clone(branch)});
    }
    if (pathname === `/api/threads/${BRANCH_ID}/send` && req.method === 'POST') {
      const body = await readBody(req);
      assert.ok(body && typeof body.text === 'string', '侧边发送请求缺少 text');
      hits.sends++;
      requests.push({kind: 'send', method: req.method, path: pathname, body});
      const user = {id: nextMessageId++, thread_id: BRANCH_ID, role: 'user', content: body.text, status: 'done'};
      const assistant = {id: nextMessageId++, thread_id: BRANCH_ID, role: 'assistant', content: '侧边回复已收到', status: 'done', thinking: '', tool_events: []};
      branchMessages.push(user, assistant);
      return json(res, {user_message: user, assistant_message: assistant});
    }
    if (pathname === `/api/threads/${BRANCH_ID}` && req.method === 'GET') return json(res, detail(branch, branchMessages));
    if (pathname.startsWith('/api/')) return json(res, {});
    if (pathname === '/sw.js') return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store'}).end('');
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/(?:static\/)?/, '');
    const file = path.resolve(STATIC_DIR, relative);
    if (!file.startsWith(STATIC_DIR + path.sep)) return res.writeHead(404).end();
    fs.readFile(file, (error, bytes) => {
      if (error) return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': CONTENT_TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store'}).end(bytes);
    });
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const match = new URL(req.url, 'http://127.0.0.1').pathname.match(/^\/ws\/threads\/([^/]+)$/);
    socket.threadId = match ? decodeURIComponent(match[1]) : '';
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    if (socket.threadId === BRANCH_ID) {
      hits.snapshots++;
      socket.write(websocketFrame({type: 'snapshot', thread: clone(branch), messages: clone(branchMessages)}));
    }
  });
  return {
    server, requests, httpRequests, hits,
    openSocketCount() { return sockets.size; },
    reset() {
      requests.length = 0;
      httpRequests.length = 0;
      branchMessages = [{id: MESSAGE_ID, thread_id: BRANCH_ID, role: 'user', inherited: 1, content: '继承的主对话原文', status: 'done'}];
      nextMessageId = 20;
      for (const key of Object.keys(hits)) hits[key] = 0;
    },
    close() {
      return new Promise(resolve => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

function connect(browser, onEvent) {
  let sequence = 0;
  let partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text);
      onEvent?.(message, message.sessionId);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}

async function until(probe, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await pause(50);
  }
  throw new Error('等待超时：' + label);
}

function stableClickPoint(selector, index = 0) {
  const node = document.querySelectorAll(selector)[index];
  if (!node || node.disabled || !node.getClientRects().length) return null;
  node.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
  const box = node.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  const x = Math.min(innerWidth - 1, Math.max(0, box.x + box.width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, box.y + box.height / 2));
  const hit = document.elementFromPoint(x, y);
  return hit && node.contains(hit) ? {x, y} : null;
}

function branchSnapshot() {
  const input = document.querySelector('#branchInput');
  const send = document.querySelector('#branchSend');
  const measure = node => {
    if (!node) return null;
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const hit = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight ? document.elementFromPoint(x, y) : null;
    return {
      fontSizePx: Number.parseFloat(style.fontSize), enterKeyHint: input?.getAttribute('enterkeyhint') || '',
      rect: {left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height},
      center: {x, y}, hitSelfOrChild: Boolean(hit && node.contains(hit)), hitTag: hit?.tagName || null,
      hitId: hit?.id || null,
    };
  };
  return {
    paneVisible: !document.querySelector('#branchPane')?.hidden,
    sendEnabled: Boolean(send && !send.disabled), inputValue: input?.value || '',
    branchStatus: document.querySelector('#branchStatus')?.textContent || '',
    branchLogText: document.querySelector('#branchLog')?.textContent || '',
    hasSentMessage: Boolean(document.querySelector('#branchLog [data-branch-msg="20"]')),
    input: measure(input), send: measure(send),
    rootScrollWidth: document.documentElement.scrollWidth, innerWidth,
    noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth,
    pointerMedia: matchMedia('(pointer: fine)').matches ? 'fine' : matchMedia('(pointer: coarse)').matches ? 'coarse' : 'none',
  };
}

async function stopBrowser(browser) {
  if (!browser?.pid) return;
  const waiting = browser.exitCode === null && !browser.signalCode ? once(browser, 'close') : null;
  try { process.kill(-browser.pid, 'SIGKILL'); }
  catch { try { browser.kill('SIGKILL'); } catch (_) {} }
  if (waiting) await Promise.race([waiting, pause(3000)]);
}

async function verify(browser, origin, fixture, report) {
  let eventHandler = () => {};
  const call = connect(browser, (message, sessionId) => eventHandler(message, sessionId));
  try {
    for (const viewport of VIEWPORTS) {
      fixture.reset();
      const {name, width, height, hasTouch, deviceScaleFactor, pointer} = viewport;
      const errors = [];
      const consoleErrors = [];
      const pageErrors = [];
      const item = {...viewport, status: 'running', consoleErrors: 0, pageErrors: 0, errors: [], screenshot: `${name}.png`};
      report.viewports.push(item);
      let browserContextId;
      let sessionId;
      let contextDisposed = false;
      try {
        ({browserContextId} = await call('Target.createBrowserContext'));
        const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
        const {sessionId: attachedSessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
        sessionId = attachedSessionId;
        const dev = (method, params = {}) => call(method, params, sessionId);
        eventHandler = (message, eventSessionId) => {
          if (eventSessionId && eventSessionId !== sessionId) return;
          if (message.method === 'Runtime.exceptionThrown') {
            const detail = message.params.exceptionDetails;
            errors.push(detail.exception?.description || detail.text || '未知页面异常');
            pageErrors.push(detail.exception?.description || detail.text || '未知页面异常');
          } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
            const error = message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' ');
            errors.push(error);
            consoleErrors.push(error);
          }
        };
        const evaluate = async expression => {
          const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
          return result.value;
        };
        const key = async (keyName, code, modifiers = 0, text) => {
          const base = {key: keyName, code, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers};
          await dev('Input.dispatchKeyEvent', {type: 'keyDown', ...base, ...(text ? {text} : {})});
          await dev('Input.dispatchKeyEvent', {type: 'keyUp', ...base});
        };
        const click = async selector => {
          const point = await until(async () => {
            const current = await evaluate(`(${stableClickPoint})(${JSON.stringify(selector)})`);
            if (!current) return null;
            const prev = click[selector];
            click[selector] = current;
            return prev && Math.abs(prev.x - current.x) < 1 && Math.abs(prev.y - current.y) < 1 ? current : null;
          }, `稳定可点击 ${selector}`);
          if (hasTouch) {
            await dev('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]});
            await pause(40);
            await dev('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
          } else {
            await dev('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
            await dev('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button: 'left', clickCount: 1});
            await dev('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button: 'left', clickCount: 1});
          }
        };
        const state = () => evaluate(`(${branchSnapshot})()`);
        const assertLayout = (snapshot, phase) => {
          assert.equal(snapshot.noHorizontalOverflow, true, `${phase}：横向溢出 ${snapshot.rootScrollWidth}/${snapshot.innerWidth}`);
          for (const part of ['input', 'send']) {
            assert.equal(snapshot[part]?.hitSelfOrChild, true, `${phase}：${part} 中心点被遮挡`);
            assert.ok(snapshot[part].rect.width > 0 && snapshot[part].rect.height > 0, `${phase}：${part} 无可见尺寸`);
          }
        };

        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor, mobile: hasTouch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: hasTouch, maxTouchPoints: hasTouch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source: `try {
          localStorage.setItem('tailai:onboarding:v1', JSON.stringify({status: 'skipped', at: Date.now()}));
        } catch (_) {}`});
        await dev('Page.navigate', {url: `${origin}/?thread=${THREAD_ID}&viewport=${name}`});
        await until(() => evaluate(`document.readyState === 'complete' && document.querySelector('[data-fork="${MESSAGE_ID}"]') !== null`
          + ` && document.querySelector('#lockOverlay')?.hidden === true`), '主对话与开侧边按钮就绪');
        await evaluate('document.fonts.ready.then(() => true)');
        await pause(150);
        await click(`[data-fork="${MESSAGE_ID}"]`);
        await until(async () => {
          const snapshot = await state();
          return snapshot.paneVisible && snapshot.sendEnabled;
        }, '侧边对话打开且 WebSocket snapshot 已就绪');
        await pause(120);
        const opened = await state();
        assert.equal(opened.paneVisible, true, '侧边对话未打开');
        assert.equal(opened.sendEnabled, true, 'WebSocket snapshot 后发送按钮未就绪');
        assert.equal(opened.input.enterKeyHint, 'send', 'enterkeyhint 必须为 send');
        assert.ok(opened.input.fontSizePx >= 16, `输入框字号不得小于 16px：${opened.input.fontSizePx}`);
        assert.equal(opened.branchStatus, 'Codex', 'snapshot 后状态未就绪');
        assert.equal(fixture.hits.forks, 1);
        assert.equal(fixture.hits.snapshots, 1);
        assertLayout(opened, '打开侧边对话');

        // 真实聚焦与输入：Shift+Enter 换行，不发送；普通 Enter 拦截并发送两行 payload。
        await click('#branchInput');
        await until(() => evaluate("document.activeElement?.id === 'branchInput'"), '侧边输入框获得焦点');
        await dev('Input.insertText', {text: FIRST_LINE});
        await key('Enter', 'Enter', 8, '\r'); // Shift=8
        await pause(150);
        const shifted = await state();
        assert.equal(shifted.inputValue, `${FIRST_LINE}\n`, 'Shift+Enter 应保留换行');
        assert.equal(fixture.hits.sends, 0, 'Shift+Enter 不得发送');
        await dev('Input.insertText', {text: SECOND_LINE});
        assert.equal((await state()).inputValue, EXPECTED_TEXT);
        await key('Enter', 'Enter', 0, '\r');
        await until(async () => (await state()).inputValue === '' && (await state()).hasSentMessage, '普通 Enter 发送并渲染');
        const sent = await state();
        assert.equal(fixture.hits.sends, 1, '普通 Enter 应且仅应发送一次');
        assert.equal(fixture.requests.filter(request => request.kind === 'send').length, 1);
        const sendRequest = fixture.requests.find(request => request.kind === 'send');
        assert.equal(sendRequest.method, 'POST');
        assert.equal(sendRequest.path, `/api/threads/${BRANCH_ID}/send`);
        assert.equal(sendRequest.body.text, EXPECTED_TEXT, '发送 payload 必须包含两行文本');
        assert.ok(sent.branchLogText.includes(EXPECTED_TEXT.replace('\n', ' ')) || sent.branchLogText.includes(FIRST_LINE) && sent.branchLogText.includes(SECOND_LINE),
          '消息未渲染进 branchLog');
        assertLayout(sent, '普通 Enter 发送后');

        // IME 组合态 Enter 不发送；真实 blur 复位后普通 Enter 恢复发送。
        await dev('Input.insertText', {text: IME_TEXT});
        await evaluate("document.querySelector('#branchInput').dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true, data: ''}))");
        await key('Enter', 'Enter');
        await pause(150);
        assert.equal(fixture.hits.sends, 1, 'IME 组合态 Enter 不得发送');
        assert.equal((await state()).inputValue, IME_TEXT, 'IME 组合态不得清空草稿');
        await evaluate("document.querySelector('#branchInput').blur()");
        await until(() => evaluate("document.activeElement?.id !== 'branchInput'"), '输入框失焦');
        await click('#branchInput');
        await key('Enter', 'Enter', 0, '\r');
        await until(async () => fixture.hits.sends === 2 && (await state()).inputValue === '', 'blur 复位后 Enter 恢复发送');
        assert.equal(fixture.requests.filter(request => request.kind === 'send').at(-1).body.text, IME_TEXT);
        await pause(150);
        const finalState = await state();
        assertLayout(finalState, 'IME 复位发送后');
        assert.deepEqual(errors, [], 'console.error / pageerror 必须为空');

        const {data} = await dev('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
        fs.writeFileSync(path.join(SHOT_DIR, item.screenshot), Buffer.from(data, 'base64'));
        Object.assign(item, {
          status: 'passed', enterKeyHint: finalState.input.enterKeyHint,
          pointerMediaObserved: finalState.pointerMedia,
          inputFontSizePx: finalState.input.fontSizePx, inputCenterHit: finalState.input.hitSelfOrChild,
          sendCenterHit: finalState.send.hitSelfOrChild, rootScrollWidth: finalState.rootScrollWidth,
          innerWidth: finalState.innerWidth, noHorizontalOverflow: finalState.noHorizontalOverflow,
          shiftEnterNewline: shifted.inputValue, shiftEnterRequests: 0, enterRequestCount: 1,
          sentPayload: sendRequest.body.text, inputClearedAfterSend: sent.inputValue === '',
          messageRendered: sent.hasSentMessage, imeCompositionEnterBlocked: true,
          blurRestoredEnter: true, sendRequests: fixture.hits.sends, snapshots: fixture.hits.snapshots,
          consoleErrors: consoleErrors.length, pageErrors: pageErrors.length,
          contextDisposed: true,
        });
        console.log(`通过  ${name}｜Shift+Enter 换行／Enter 两行发送／IME blur 复位／字号 ${item.inputFontSizePx}px／无遮挡无溢出／0 错误`);
      } catch (error) {
        item.status = 'failed';
        item.consoleErrors = consoleErrors.length;
        item.pageErrors = pageErrors.length;
        item.errors = errors;
        item.contextDisposed = contextDisposed;
        const diagnostic = sessionId ? await call('Runtime.evaluate', {expression: `(() => ({href: location.href, readyState: document.readyState,
          lockHidden: document.querySelector('#lockOverlay')?.hidden, forkCount: document.querySelectorAll('[data-fork]').length,
          bodyText: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1200)}))()`, returnByValue: true}, sessionId)
          .then(result => result.result.value).catch(() => ({})) : {};
        const shot = sessionId ? await call('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false}, sessionId).catch(() => null) : null;
        if (shot) fs.writeFileSync(path.join(SHOT_DIR, item.screenshot), Buffer.from(shot.data, 'base64'));
        throw new Error(`${name}：${error.message}\n请求：${JSON.stringify(fixture.requests)}\nHTTP：${JSON.stringify(fixture.httpRequests)}\n页面：${JSON.stringify(diagnostic)}\n控制台：${JSON.stringify(errors)}`, {cause: error});
      } finally {
        eventHandler = () => {};
        if (browserContextId) {
          try { await call('Target.disposeBrowserContext', {browserContextId}); contextDisposed = true; } catch (_) {}
        }
      }
    }
  } finally {
    eventHandler = () => {};
  }
}

function artifact(name) {
  const bytes = fs.readFileSync(path.join(STATIC_DIR, name));
  return {bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), short: createHash('sha256').update(bytes).digest('hex').slice(0, 10)};
}

async function main() {
  assert.ok(fs.existsSync(CHROMIUM), 'Chromium 不存在：' + CHROMIUM);
  assert.ok(SHOT_DIR, '必须通过 SCREENSHOT_DIR 指定截图目录');
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(STATIC_DIR, name)), '缺少 static/' + name);
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-enter-browser-ui-'));
  const fixture = fixtureServer();
  const report = {
    status: 'running', generatedAt: new Date().toISOString(), target: 'static/index.html + static/app.js + static/app.css',
    artifacts: Object.fromEntries(['index.html', 'app.js', 'app.css'].map(name => [name, artifact(name)])),
    viewports: [], cleanup: {},
  };
  let browser = null;
  let serverClosed = false, profileRemoved = false;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    browser = spawn(CHROMIUM, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
    ], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true});
    await once(browser, 'spawn');
    await verify(browser, 'http://127.0.0.1:' + fixture.server.address().port, fixture, report);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack || error.message;
    throw error;
  } finally {
    try { await stopBrowser(browser); } catch (error) { report.cleanup.browserError = String(error); }
    try { await fixture.close(); serverClosed = !fixture.server.listening; } catch (error) { report.cleanup.serverError = String(error); }
    try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}); profileRemoved = !fs.existsSync(profile); }
    catch (error) { report.cleanup.profileError = String(error); }
    let orphanBrowserPids = [];
    try {
      const ps = execFileSync('ps', ['-eo', 'pid=,args='], {encoding: 'utf8'});
      orphanBrowserPids = ps.split('\n').filter(line => line.includes('--user-data-dir=' + profile)).map(line => Number(line.trim().split(/\s+/)[0])).filter(Boolean);
    } catch (_) {}
    Object.assign(report.cleanup, {
      browserExited: !browser || browser.exitCode !== null || browser.signalCode !== null,
      httpClosed: serverClosed, profileRemoved, profile, orphanBrowserPids,
      browserContextsDisposed: report.viewports.every(item => item.contextDisposed === true), temporarySocketsClosed: fixture.openSocketCount() === 0,
    });
    report.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(SHOT_DIR, 'qa-report.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(`侧边对话四端真实浏览器验收全部通过；报告：${path.join(SHOT_DIR, 'qa-report.json')}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
