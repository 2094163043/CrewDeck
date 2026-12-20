'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');

const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
// 仅定位主应用启动调用；app.js 其他插件/对话框内部也存在 init()，不能按全文计数。
const initCall = '\n  init();\n\nfunction initWaitRelay() {';
assert.equal(source.split(initCall).length, 2, 'static/app.js 应存在唯一主应用 init() 启动调用');
const exported = source.replace(initCall, `Object.assign(globalThis, {
  state,
  applyTheme,
  openSettingsSheet,
  connectThreadWs,
  submitComposer,
  queueFiles,
  renderStream,
  renderThreads,
  syncControlsUI,
  syncComposerActions,
  bindEvents,
  bindMeters,
  bindOverview,
  injectIcons,
  setApiFetch(fn) { apiFetch = fn; }
});
injectIcons();
bindEvents();
globalThis.__uiReady = true;
function initWaitRelay() {`);
const index = fs.readFileSync(require.resolve('../static/index.html'), 'utf8');
const css = fs.readFileSync(require.resolve('../static/app.css'), 'utf8');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const viewports = [
  [1440, 900, 'light'],
  [1440, 900, 'dark'],
  [1024, 768, 'light'],
  [820, 1180, 'light'],
  [390, 844, 'light']
];
const staticRoot = fs.realpathSync(path.join(__dirname, '..', 'static'));
const mimeTypes = {
  '.css':'text/css; charset=utf-8', '.js':'application/javascript; charset=utf-8',
  '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png',
  '.webp':'image/webp', '.woff':'font/woff', '.woff2':'font/woff2', '.ttf':'font/ttf', '.webmanifest':'application/manifest+json; charset=utf-8'
};

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  if (pathname === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(index);
  } else if (pathname === '/static/app.js') {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.end(exported);
  } else if (pathname === '/static/app.css') {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.end(css);
  } else if (pathname === '/api/auth/status') {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"unlocked":true,"has_password":false,"has_passcode":false,"admin_node_bypass":false,"username":""}');
  } else if (pathname === '/api/ui-prefs') {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ui_prefs":{}}');
  } else if (pathname.startsWith('/static/')) {
    try {
      const relative = decodeURIComponent(pathname.slice('/static/'.length));
      const filePath = fs.realpathSync(path.resolve(staticRoot, relative));
      const rel = path.relative(staticRoot, filePath);
      if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel) || !fs.statSync(filePath).isFile()) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Type', mimeTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
      res.end(fs.readFileSync(filePath));
    } catch {
      res.statusCode = 404;
      res.end();
    }
  } else {
    res.statusCode = 404;
    res.end();
  }
});

async function until(check, label, attempts = 150) {
  for (let i = 0; i < attempts; i++) {
    const value = await check();
    if (value) return value;
    await delay(40);
  }
  throw new Error('等待超时：' + label);
}

function assertNoOverlap(items, label) {
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(overlapX <= 0.01 || overlapY <= 0.01, label + ' 按钮矩形重叠：' + JSON.stringify({a, b, overlapX, overlapY}));
    }
  }
}

server.listen(0, '127.0.0.1', async () => {
  assert.ok(fs.existsSync(chromium), 'Chromium 启动器不存在：' + chromium);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'send-latency-browser-ui-'));
  const browser = spawn(chromium, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-proxy-server',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank'
  ], {stdio: 'ignore'});
  let socket;
  try {
    const activePort = path.join(profile, 'DevToolsActivePort');
    const port = await until(() => {
      if (!fs.existsSync(activePort)) return null;
      const value = fs.readFileSync(activePort, 'utf8').split('\n')[0];
      return value || null;
    }, 'Chromium DevToolsActivePort');
    const tabs = await fetch('http://127.0.0.1:' + port + '/json/list', {signal: AbortSignal.timeout(3000)}).then(r => r.json());
    const page = tabs.find(tab => tab.type === 'page');
    assert.ok(page, '未找到 Chromium 页面目标');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });

    let serial = 0;
    const pending = new Map();
    const browserErrors = [];
    socket.onmessage = event => {
      const msg = JSON.parse(event.data);
      const callback = pending.get(msg.id);
      if (callback) {
        pending.delete(msg.id);
        callback(msg);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params.exceptionDetails;
        browserErrors.push('Runtime.exceptionThrown: ' + (details.exception?.description || details.text || JSON.stringify(details)));
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = msg.params.args.map(arg => arg.value ?? arg.description ?? arg.unserializableValue ?? JSON.stringify(arg)).join(' ');
        const line = 'console.' + msg.params.type + ': ' + text;
        console.log(line);
        if (msg.params.type === 'error') browserErrors.push(line);
      }
    };

    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('CDP 命令超时：' + method));
        }, 10000);
        pending.set(id, msg => {
          clearTimeout(timer);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        });
        socket.send(JSON.stringify({id, method, params}));
      });
    }

    async function evalPage(expression) {
      const result = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true, userGesture: true});
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
      }
      return result.result.value;
    }

    async function click(selector) {
      const point = await evalPage(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error(${JSON.stringify('缺少元素 ' + selector)});
        el.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (!r.width || !r.height || style.visibility === 'hidden' || style.display === 'none' || el.disabled) {
          throw new Error(${JSON.stringify('元素不可点击 ' + selector)} + ' ' + JSON.stringify({width:r.width, height:r.height, display:style.display, visibility:style.visibility, disabled:el.disabled}));
        }
        return {x:r.left + r.width / 2, y:r.top + r.height / 2};
      })()`);
      await send('Input.dispatchMouseEvent', {type:'mousePressed', button:'left', ...point, clickCount:1});
      await send('Input.dispatchMouseEvent', {type:'mouseReleased', button:'left', ...point, clickCount:1});
    }

    async function escape() {
      await send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
      await send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
    }

    async function visibleRects(selector) {
      return evalPage(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), el => {
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        return !el.hidden && s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0
          ? {id:el.id, left:r.left, right:r.right, top:r.top, bottom:r.bottom}
          : null;
      }).filter(Boolean)`);
    }

    async function assertNoOverflow(selector, label) {
      const data = await evalPage(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error(${JSON.stringify('缺少溢出检查元素 ' + selector)});
        const r = el.getBoundingClientRect();
        return {scrollWidth:el.scrollWidth, clientWidth:el.clientWidth, left:r.left, right:r.right,
          viewport:innerWidth, documentScrollWidth:document.documentElement.scrollWidth};
      })()`);
      assert.ok(data.scrollWidth <= data.clientWidth + 1, label + ' 自身横向溢出：' + JSON.stringify(data));
      assert.ok(data.left >= -1 && data.right <= data.viewport + 1, label + ' 横向越界：' + JSON.stringify(data));
      assert.ok(data.documentScrollWidth <= data.viewport + 1, label + ' 导致页面横向溢出：' + JSON.stringify(data));
    }

    async function fillPrompt(text) {
      await evalPage(`(() => {
        const el = document.querySelector('#promptInput');
        el.value = ${JSON.stringify(text)};
        el.dispatchEvent(new Event('input', {bubbles:true}));
      })()`);
    }

    async function installControlledFetch() {
      await evalPage(`(() => {
        window.__apiCalls = [];
        setApiFetch((url, options = {}) => {
          if (url === '/api/threads/t1/send' || url === '/api/threads/t1/send-with-files') {
            const call = {url, options};
            window.__apiCalls.push(call);
            return new Promise(resolve => { call.resolve = resolve; });
          }
          // 其他后台请求（如 pc-capsule 能力探测）立即返回，不计入发送请求序列。
          return Promise.resolve({});
        });
      })()`);
    }

    async function installWebSocketStub() {
      await evalPage(`(() => {
        window.__wsList = [];
        window.__wsClosedCount = 0;
        window.WebSocket = class {
          static CONNECTING = 0;
          static OPEN = 1;
          static CLOSING = 2;
          static CLOSED = 3;
          constructor(url) {
            this.url = url;
            this.readyState = 1;
            this.sent = [];
            window.__wsList.push(this);
          }
          send(data) { this.sent.push(data); }
          close() {
            if (this.readyState === 3) return;
            this.readyState = 3;
            window.__wsClosedCount++;
            if (this.onclose) this.onclose({code:1000});
          }
        };
      })()`);
    }

    async function wsMessage(message) {
      await evalPage(`__wsList[0].onmessage({data:${JSON.stringify(JSON.stringify(message))}})`);
    }

    await send('Page.enable');
    await send('Runtime.enable');
    const baseUrl = 'http://127.0.0.1:' + server.address().port;

    for (const [width, height, theme] of viewports) {
      const label = width + '×' + height + '｜' + theme;
      await send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor:1, mobile:false});
      await send('Page.navigate', {url:baseUrl + '/?w=' + width + '&t=' + theme});
      await until(() => evalPage('globalThis.__uiReady === true && document.readyState === "complete"'), label + ' 页面初始化');

      await evalPage('applyTheme(' + JSON.stringify(theme) + ')');
      assert.equal(await evalPage('document.documentElement.dataset.theme'), theme, label + ' 主题数据集');
      assert.equal(await evalPage("localStorage.getItem('tailai_theme')"), theme, label + ' 主题记忆');
      assert.ok(await evalPage("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize) >= 16"), label + ' 输入框字号不得小于 16px');
      assert.ok(await evalPage('document.documentElement.scrollWidth <= innerWidth + 1'), label + ' 基础页面横向溢出');

      await installWebSocketStub();
      await installControlledFetch();

      // 场景 A：空闲会话复用已有连接，并验证首字前提示与晚到 HTTP 响应合并。
      await evalPage(`(() => {
        Object.assign(state, {
          activeThreadId:'t1',
          activeThread:{id:'t1', title:'实测会话', running:false},
          activePcSessionId:null,
          activePcSession:null,
          messages:[],
          threads:[{id:'t1', title:'实测会话', running:false}],
          selectedEngine:'agy',
          selectedModel:'gemini-4-carbon-high',
          turnControls:true
        });
        connectThreadWs('t1');
        renderThreads();
        renderStream();
        syncControlsUI();
      })()`);
      assert.equal(await evalPage('__wsList.length'), 1, label + ' 场景 A 初始连接数');
      await fillPrompt('测试发送不重连');
      await click('#sendBtn');
      await until(() => evalPage('__apiCalls.length === 1'), label + ' 场景 A 发送请求');
      assert.equal(await evalPage("document.querySelector('#promptInput').value"), '', label + ' 场景 A 发送后清空输入');
      assert.equal(await evalPage('__wsList.length'), 1, label + ' 场景 A HTTP 未返回时不得新建连接');
      assert.equal(await evalPage('__wsClosedCount'), 0, label + ' 场景 A HTTP 未返回时不得关闭连接');
      assert.ok(await evalPage("document.querySelector('#chatStream').textContent.includes('测试发送不重连')"), label + ' 场景 A 乐观用户气泡');
      assert.ok(await evalPage("document.querySelector('#chatStream').textContent.includes('思考中，已')"), label + ' 场景 A 乐观助手卡片');

      await wsMessage({type:'turn_started', thread_id:'t1', message_id:102});
      await wsMessage({type:'turn_update', thread_id:'t1', message_id:102, telemetry:{current_phase:'connecting', prompt_dispatched:true, agy_usage_scope:'prompt'}});
      await until(() => evalPage("document.querySelector('#chatStream').textContent.includes('思考中，已')"), label + ' 场景 A 首字提示');
      await wsMessage({type:'turn_update', thread_id:'t1', message_id:102, thinking:'先做只读检查', content:'首字已到达'});
      await until(() => evalPage("document.querySelector('#chatStream').textContent.includes('首字已到达')"), label + ' 场景 A 流式首字');
      await evalPage(`__apiCalls[0].resolve(${JSON.stringify({
        thread:{id:'t1', title:'实测会话', running:true, active_turn_id:102, supports_steer:true, queued_turns:[], queued_count:0},
        user_message:{id:101, role:'user', content:'测试发送不重连'},
        assistant_message:{id:102, role:'assistant', status:'streaming', content:'', thinking:''}
      })})`);
      await until(() => evalPage("state.messages.some(m => m.id === 102 && m.content === '首字已到达')"), label + ' 场景 A 晚到响应合并');
      assert.ok(await evalPage("document.querySelector('#chatStream').textContent.includes('首字已到达')"), label + ' 场景 A 首字未被清空');
      assert.equal(await evalPage('__wsList.length'), 1, label + ' 场景 A 完成后连接数');
      assert.equal(await evalPage('__wsClosedCount'), 0, label + ' 场景 A 完成后关闭计数');
      console.log('通过 场景 A｜' + label);

      // 场景 A2：附件入队即预览，发送无需等待编码或 HTTP 回执。
      await evalPage(`(() => {
        Object.assign(state, {
          activeThread:{id:'t1', title:'实测会话', running:false},
          messages:[], quotes:[]
        });
        state.threads = [state.activeThread];
        window.__apiCalls = [];
        renderStream();
        syncComposerActions();
      })()`);
      const queuedMs = await evalPage(`(() => {
        const start = performance.now();
        window.__attachmentFile = new File(['hello'], 'note.txt', {type:'text/plain'});
        queueFiles([window.__attachmentFile]);
        return performance.now() - start;
      })()`);
      assert.ok(queuedMs < 50, label + ' 附件入队预览阻塞过久：' + queuedMs.toFixed(2) + 'ms');
      assert.ok(await evalPage("document.querySelector('#attachmentList').textContent.includes('note.txt')"), label + ' 附件入队即时预览');
      assert.equal(await evalPage('__apiCalls.length'), 0, label + ' 附件入队不得自动发送');
      await fillPrompt('附件发送零阻塞');
      await click('#sendBtn');
      await until(() => evalPage("__apiCalls.some(call => call.url === '/api/threads/t1/send-with-files')"), label + ' 附件发送请求');
      assert.equal(await evalPage('__apiCalls.length'), 1, label + ' 附件只发起一次发送请求');
      const sentAttachment = await evalPage(`(async () => {
        const body = __apiCalls[0].options.body;
        if (!(body instanceof FormData)) throw new Error('附件请求不是 FormData');
        const files = body.getAll('files');
        return {
          payload: JSON.parse(body.get('payload')),
          isFormData: true,
          fileCount: files.length,
          fileName: files[0]?.name,
          fileSize: files[0]?.size,
          fileText: files[0] ? await files[0].text() : null,
          sameFile: files[0] === window.__attachmentFile
        };
      })()`);
      assert.equal(sentAttachment.isFormData, true, label + ' 附件请求必须使用 FormData multipart');
      assert.equal(sentAttachment.payload.text, '附件发送零阻塞', label + ' FormData payload 文本');
      assert.equal(sentAttachment.payload.attachments, undefined, label + ' payload 不得携带 Base64 附件');
      assert.equal(sentAttachment.fileCount, 1, label + ' FormData 附件数量');
      assert.equal(sentAttachment.fileName, 'note.txt', label + ' FormData 附件文件名');
      assert.equal(sentAttachment.fileSize, 5, label + ' FormData 附件大小');
      assert.equal(sentAttachment.fileText, 'hello', label + ' FormData 附件原始内容');
      assert.equal(sentAttachment.sameFile, true, label + ' FormData 必须提交原始 File');
      assert.equal(await evalPage("document.querySelector('#attachmentList').textContent.includes('note.txt')"), false, label + ' 发送后附件队列清空');
      assert.ok(await evalPage("document.querySelector('#chatStream').textContent.includes('note.txt')"), label + ' 发送乐观气泡立即显示附件');
      assert.ok(await evalPage("document.querySelector('#chatStream').textContent.includes('思考中，已')"), label + ' 发送后立即显示首字前占位');
      await wsMessage({type:'turn_update', thread_id:'t1', message_id:104, telemetry:{current_phase:'connecting', prompt_dispatched:true, agy_usage_scope:'prompt'}});
      await until(() => evalPage("document.querySelector('#chatStream').textContent.includes('思考中，已')"), label + ' 附件发送分发后等待首字');
      await evalPage(`__apiCalls[0].resolve(${JSON.stringify({
        thread:{id:'t1', title:'实测会话', running:true, active_turn_id:103},
        user_message:{id:103, role:'user', content:'附件发送零阻塞'},
        assistant_message:{id:104, role:'assistant', engine:'agy', status:'streaming', content:'', thinking:''}
      })})`);
      await until(() => evalPage('state.messages.some(m => m.id === 104)'), label + ' 附件发送回执收敛');
      console.log('通过 场景 A2｜' + label + '｜附件入队 ' + queuedMs.toFixed(2) + 'ms');

      // 场景 B：运行中排队与同轮追加均先乐观上屏，再收敛到服务端回执。
      await evalPage(`(() => {
        Object.assign(state, {
          turnControls:true,
          activeThread:{id:'t1', running:true, active_turn_id:102, supports_steer:true, queued_turns:[], queued_count:0},
          messages:[{id:102, role:'assistant', engine:'agy', status:'streaming', content:'', thinking:'思考中', instructions:[]}]
        });
        state.threads = [state.activeThread];
        window.__apiCalls = [];
        renderThreads();
        renderStream();
        syncComposerActions();
      })()`);
      await fillPrompt('排队任务一');
      const queueTrigger = width <= 640 ? '#queueBtnMobile' : '#queueBtn';
      await until(() => evalPage(`!document.querySelector(${JSON.stringify(queueTrigger)}).hidden`), label + ' 场景 B 排队按钮出现');
      await click(queueTrigger);
      await until(() => evalPage('__apiCalls.length === 1'), label + ' 场景 B 排队请求');
      assert.equal(await evalPage("document.querySelector('#queueTray').hidden"), false, label + ' 场景 B 排队托盘立即显示');
      assert.ok(await evalPage("document.querySelector('#queueTray').textContent.includes('排队任务一')"), label + ' 场景 B 排队乐观上屏');
      await evalPage(`__apiCalls[0].resolve(${JSON.stringify({
        queued:true,
        thread:{id:'t1', running:true, active_turn_id:102, supports_steer:true, queued_count:1, queued_turns:[{id:'q1', text:'排队任务一'}]}
      })})`);
      await until(() => evalPage("state.activeThread.queued_count === 1 && state.activeThread.queued_turns[0].id === 'q1'"), label + ' 场景 B 排队回执收敛');
      assert.ok(await evalPage("document.querySelector('#queueTray').textContent.includes('排队任务一')"), label + ' 场景 B 排队收敛后仍显示');

      await fillPrompt('同轮补充要求');
      await until(() => evalPage("!document.querySelector('#sendBtn').hidden"), label + ' 场景 B 追加按钮出现');
      await click('#sendBtn');
      await until(() => evalPage('__apiCalls.length === 2'), label + ' 场景 B 追加请求');
      assert.ok(await evalPage("document.querySelector('#chatStream').textContent.includes('同轮补充要求')"), label + ' 场景 B 追加乐观上屏');
      await evalPage(`__apiCalls[1].resolve(${JSON.stringify({
        turn_id:102,
        instruction:{id:'inst1', text:'同轮补充要求', status:'accepted'}
      })})`);
      await until(() => evalPage("state.messages[0].instructions.length === 1 && state.messages[0].instructions[0].id === 'inst1'"), label + ' 场景 B 追加回执收敛');
      assert.equal(await evalPage("document.querySelector('#chatStream').textContent.split('同轮补充要求').length - 1"), 1, label + ' 场景 B 追加不得重复');
      assert.ok(await evalPage('document.documentElement.scrollWidth <= innerWidth + 1'), label + ' 场景 B 横向溢出');
      console.log('通过 场景 B｜' + label);

      // 场景 C：真实点击选模、上下文与设置深层弹层，并检查移动端防误触布局。
      const toolbarSelector = width <= 640
        ? '#mobileComposerPlusBtn,#mobileTopModelBtn,#sendBtn,#stopBtn'
        : '#attachBtn,#modelChipBtn,#contextChipBtn,#composerMoreBtn,#queueBtn,#sendBtn,#stopBtn';
      const buttons = await visibleRects(toolbarSelector);
      assert.ok(buttons.length >= 2, label + ' 底部可见按钮不足：' + JSON.stringify(buttons));
      assertNoOverlap(buttons, label + ' 底部操作区');

      await click(width <= 640 ? '#mobileTopModelBtn' : '#modelChipBtn');
      await until(() => evalPage("!document.querySelector('#modelPopover').hidden"), label + ' 选模弹层打开');
      await assertNoOverflow('#modelPopover', label + ' 选模弹层');
      await escape();
      await until(() => evalPage("document.querySelector('#modelPopover').hidden"), label + ' 选模弹层关闭');

      await evalPage(`(() => {
        const message = {
          id:202, role:'assistant', engine:'agy', model:'gemini-4-carbon-high', status:'done',
          content:'上下文验收', thinking:'', input_tokens:1000, output_tokens:100, cached_tokens:500,
          context_window:1048576,
          stage_metrics:{
            input_tokens:1000, output_tokens:100, cached_tokens:500, context_window:1048576,
            agy_usage_scope:'prompt',
            context_snapshot:{source:'agy_native_step', used:1000, size:1048576, session_id:'ui-test', model:'gemini-4-carbon-high', observed_at:1}
          }
        };
        Object.assign(state, {
          activeThreadId:'t1',
          activeThread:{id:'t1', title:'实测会话', running:false},
          messages:[message],
          threads:[{id:'t1', title:'实测会话', running:false}]
        });
        renderThreads();
        renderStream();
        syncControlsUI();
        document.querySelector('#contextChipBtn').hidden = false;
      })()`);
      if (width <= 640) {
        await click('#mobileComposerPlusBtn');
        await until(() => evalPage("!!document.querySelector('[data-mcs-action=\"context\"]')"), label + ' 手机工具抽屉打开');
        await click('[data-mcs-action="context"]');
      } else {
        await click('#contextChipBtn');
      }
      await until(() => evalPage("!document.querySelector('#contextPopover').hidden"), label + ' 上下文弹层打开');
      await assertNoOverflow('#contextPopover', label + ' 上下文弹层');
      await escape();
      await until(() => evalPage("document.querySelector('#contextPopover').hidden"), label + ' 上下文弹层关闭');

      await evalPage("openSettingsSheet('general')");
      await until(() => evalPage("!document.querySelector('#sheetOverlay').hidden && document.querySelector('#settingsPane')?.dataset.tab === 'general'"), label + ' 设置弹层打开');
      for (const tab of ['channels', 'auth', 'cowork']) {
        await click('[data-settings-tab="' + tab + '"]');
        await until(() => evalPage("document.querySelector('#settingsPane')?.dataset.tab === " + JSON.stringify(tab)), label + ' 设置页签 ' + tab);
        const textLength = await evalPage("document.querySelector('#settingsPane').textContent.trim().length");
        assert.ok(textLength > 20, label + ' 设置页签渲染为空：' + tab);
        await assertNoOverflow('#settingsPane', label + ' 设置页签 ' + tab);
      }
      await click('#sheetCloseBtn');
      await until(() => evalPage("document.querySelector('#sheetOverlay').hidden"), label + ' 设置弹层关闭');

      assert.ok(await evalPage('document.documentElement.scrollWidth <= innerWidth + 1'), label + ' 最终页面横向溢出');
      assert.deepEqual(browserErrors, [], label + ' 浏览器运行时错误');
      console.log('通过 场景 C｜' + label);
    }
    console.log('Chromium 五视口发送延迟 UI 验收通过｜5/5');
  } catch (error) {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  } finally {
    socket?.close();
    browser.kill();
    server.close();
    server.closeAllConnections?.();
    await Promise.race([
      new Promise(resolve => browser.once('exit', resolve)),
      delay(1500)
    ]);
    fs.rmSync(profile, {recursive:true, force:true});
  }
});
