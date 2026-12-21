'use strict';
// 锁屏/登录门禁解锁后斜杠命令与 @ 提及菜单回归与四端目视验收。
// 1) 静态与 VM 契约：校验 clearLockedSensitiveDom() 不删除 #slashMenu、清空候选项、双层隐藏并调用 hideSlashMenu()；
// 2) 真实无头 Chromium（CDP）：模拟冷启动锁屏 -> 登录 -> 展开 / 与 @ -> 会话中 401 锁屏（触发 openLockScreen() -> clearLockedSensitiveDom()）
//    -> 断言节点保留且清空隐藏 -> 重新登录进入首页 -> 断言 / 与 @ 弹出、可点击回填 -> 四端视口几何断言与实拍截图。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticRoot = fs.realpathSync(path.join(root, 'static'));
const workspace = path.join(root, 'workspaces/default');
const shotDir = '/data/apps/crewdeck-hub/home/.engine-accounts/agy/c2696b3085554f1db894e08956e654fc/.gemini/antigravity-cli/brain/def2736c-32ee-40d7-80ab-73d3548f52a4/scratch';  // privacy-audit: ignore

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

const agyCommands = [
  { name: '/goal', source: 'native', execution: 'native_passthrough', description: '长时目标模式，持续推进直至全部完成', aliases: [] },
  { name: '/compact', source: 'native', execution: 'native_compact', description: '压缩当前对话上下文以释放空间', aliases: ['/compress'] },
  { name: '/schedule', source: 'native', execution: 'native_passthrough', description: '设置一次性定时或周期执行任务', aliases: [] },
  { name: '/browser', source: 'native', execution: 'native_passthrough', description: '启动浏览器检索与页面交互工作流', aliases: [] },
  { name: '/plan', source: 'native', execution: 'native_passthrough', description: '先输出分步执行计划，确认后再改动', aliases: [] },
  { name: '/grill-me', source: 'native', execution: 'native_passthrough', description: '通过连续追问对齐关键设计与边界', aliases: [] },
  { name: '/teamwork', source: 'native', execution: 'native_passthrough', description: '拆分多代理并行协作完成复杂任务', aliases: [] },
  { name: '/learn', source: 'native', execution: 'native_passthrough', description: '将本次经验固化为可复用规则或技能', aliases: [] },
  { name: '/boost', source: 'native', execution: 'native_passthrough', description: '深度思考与多角度严格核验模式', aliases: [] },
];

const mockHarnesses = [
  { id: 'agy', name: 'Antigravity', title: 'Antigravity', installed: true, logged_in: true, source: 'native', aliases: ['gemini'] },
  { id: 'codex', name: 'Codex', title: 'Codex', installed: true, logged_in: true, source: 'native', aliases: [] },
  { id: 'claude', name: 'Claude Code', title: 'Claude Code', installed: true, logged_in: true, source: 'native', aliases: [] },
];

const mockWorkspaceFiles = [
  { path: 'README.txt', name: 'README.txt' },
  { path: 'static/index.html', name: 'index.html' },
  { path: 'static/src/10_shell_threads.js', name: '10_shell_threads.js' },
];

function verifyClearLockedSensitiveDomUnit() {
  const src = fs.readFileSync(path.join(root, 'static/src/10_shell_threads.js'), 'utf8');
  const start = src.indexOf('  function clearLockedSensitiveDom() {');
  const end = src.indexOf('\n  function applyAuthStatus(', start);
  assert.ok(start >= 0 && end > start, '应能定位 clearLockedSensitiveDom() 函数定义');
  const fnSource = src.slice(start, end);

  const runCase = (withHideFn) => {
    const nodes = new Map();
    let hideCalls = 0;
    const makeNode = (id) => {
      const attrs = new Map();
      return {
        id,
        hidden: false,
        value: id === 'promptInput' ? '/goal' : '',
        dataset: {},
        textContent: '',
        children: id === 'slashMenu' ? ['opt-0'] : (id === 'composerSuggest' ? ['slashMenu'] : []),
        replaceChildren() { this.children = []; },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        removeAttribute(k) { attrs.delete(k); },
        matches() { return false; },
        remove() {},
      };
    };
    const getNode = (id) => {
      if (!nodes.has(id)) nodes.set(id, makeNode(id));
      return nodes.get(id);
    };
    const suggest = getNode('composerSuggest');
    const menu = getNode('slashMenu');
    const prompt = getNode('promptInput');
    prompt.setAttribute('aria-activedescendant', 'slash-opt-0');
    const ctx = {
      document: {
        getElementById: id => nodes.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      $: id => nodes.get(id) || null,
      state: { quotes: [], activeThreadId: null, currentThreadId: null, activePcSessionId: '', pendingSelection: null },
      syncShellOverlayStateClasses: () => {},
      clearTimeout: () => {},
    };
    if (withHideFn) {
      ctx.hideSlashMenu = () => {
        hideCalls += 1;
        suggest.hidden = true;
        menu.hidden = true;
        prompt.removeAttribute('aria-activedescendant');
      };
    }
    vm.createContext(ctx);
    vm.runInContext(`${fnSource}\nclearLockedSensitiveDom();`, ctx, { filename: 'clearLockedSensitiveDom.unit' });
    assert.deepEqual(suggest.children, ['slashMenu'], 'clearLockedSensitiveDom() 不得移除 #composerSuggest 内的 #slashMenu 子容器');
    assert.deepEqual(menu.children, [], 'clearLockedSensitiveDom() 应清空 #slashMenu 内候选项');
    assert.equal(suggest.hidden, true, '锁屏时 #composerSuggest 必须 hidden=true');
    assert.equal(menu.hidden, true, '锁屏时 #slashMenu 必须 hidden=true');
    assert.equal(prompt.value, '', '锁屏时 #promptInput 应被清空');
    assert.equal(hideCalls, withHideFn ? 1 : 0, 'hideSlashMenu 可用时应被调用');
    if (withHideFn) {
      assert.equal(prompt.getAttribute('aria-activedescendant'), null, 'hideSlashMenu 应清空 aria-activedescendant');
    }
  };

  runCase(true);
  runCase(false);
  console.log('Unit OK: clearLockedSensitiveDom() 保留 #slashMenu 并清空/隐藏两层容器（含无 hideSlashMenu 兜底）');
}

function sendJson(res, value, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function makeServer() {
  const state = {
    unlocked: false,
    force401: false,
  };
  const authPayload = () => ({
    access_mode: 'password',
    auth_required: true,
    has_password: true,
    unlocked: state.unlocked,
    username: state.unlocked ? 'admin' : '',
    admin_node_bypass: false,
    can_disable_password: false,
    min_password_len: 8,
    retry_after: 0,
  });
  const bootstrapPayload = () => ({
    engines: [
      {
        id: 'agy',
        name: 'Antigravity',
        title: 'Antigravity',
        installed: true,
        logged_in: true,
        source: 'native',
        capabilities: { slash: true, effort: true },
        models: [
          { id: 'gemini-neon-high', label: 'Gemini Neon High', effort: 'high' },
          { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
        ],
        default_model: 'gemini-neon-high',
      },
      {
        id: 'codex',
        name: 'Codex',
        title: 'Codex',
        installed: true,
        logged_in: true,
        source: 'native',
        capabilities: { slash: true },
        models: [{ id: 'gpt-5', label: 'GPT-5' }],
        default_model: 'gpt-5',
      },
    ],
    workspaces: [{ id: 'default', name: '默认工作区', path: workspace }],
    exits: [],
    threads: [],
    discovered_engines: [],
    engine_accounts: {},
    gateway_bindings: {},
    context_windows: {},
    custom_providers: [],
    ui_prefs: {
      last_engine: 'agy',
      last_model_by_engine: { agy: 'gemini-neon-high' },
      last_workspace_dir: workspace,
    },
    slash_capabilities: { discovery: true, compact: true },
    builtin_agent: null,
    thread_history_enabled: false,
    turn_controls: false,
    dots_enabled: false,
    dots_summary: { total: 0, running: 0 },
    default_account_meta: {},
    local_gateways: [],
    model_metadata_overrides: {},
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (url.pathname === '/') {
        res.setHeader('Content-Type', mime['.html']);
        return res.end(fs.readFileSync(path.join(staticRoot, 'index.html')));
      }
      if (url.pathname === '/sw.js') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        return res.end('/* mock sw */');
      }
      if (url.pathname === '/favicon.ico') {
        res.statusCode = 204;
        return res.end();
      }
      if (url.pathname === '/api/auth/status') {
        return sendJson(res, authPayload());
      }
      if (url.pathname === '/api/auth/login' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        if (body.username !== 'admin' || body.password !== 'Pass123456') {
          return sendJson(res, { detail: '用户名或密码不正确' }, 403);
        }
        state.unlocked = true;
        state.force401 = false;
        return sendJson(res, { ok: true, auth: authPayload() });
      }
      if (url.pathname.startsWith('/api/')) {
        if (!state.unlocked || state.force401) {
          return sendJson(res, { detail: '需要登录验证' }, 401);
        }
        if (url.pathname === '/api/bootstrap') return sendJson(res, bootstrapPayload());
        if (url.pathname === '/api/threads') return sendJson(res, { threads: [], threads_version: '0', total: 0 });
        if (url.pathname === '/api/ui-prefs') return sendJson(res, { ui_prefs: bootstrapPayload().ui_prefs });
        if (url.pathname === '/api/slash-commands') {
          return sendJson(res, {
            engine: url.searchParams.get('engine') || 'agy',
            driver: 'agy',
            cli_label: 'Antigravity CLI',
            discovery: { runtime: true },
            commands: agyCommands,
          });
        }
        if (url.pathname === '/api/subagents/harnesses') {
          return sendJson(res, { harnesses: mockHarnesses });
        }
        if (url.pathname === '/api/workspaces/files') {
          const q = (url.searchParams.get('q') || '').toLowerCase();
          const files = mockWorkspaceFiles.filter(item => !q || item.path.toLowerCase().includes(q));
          return sendJson(res, { files });
        }
        if (url.pathname === '/api/workspaces/git-diff') {
          return sendJson(res, { is_git: true, files: [], diff: '', summary: { changed: 0, insertions: 0, deletions: 0 }, truncated: false });
        }
        if (url.pathname === '/api/workspaces/rules' || url.pathname === '/api/rules') {
          return sendJson(res, {
            workspace: { mode: 'dedicated', path: 'AGENTS.md', content: '# 规则\n', updated_at: 0, local_supplement: '', local_supplement_path: 'AGENTS.local.md' },
            global_rules: { path: 'AGENTS.md', content: '# 全局规则\n', updated_at: 0 },
            backup_path: null,
          });
        }
        if (url.pathname === '/api/dots') return sendJson(res, { tasks: [], items: [], total: 0, summary: { total: 0, running: 0 } });
        if (url.pathname === '/api/usage/summary') return sendJson(res, { engines: {}, gateways: {}, totals: {} });
        if (url.pathname === '/api/approvals/pending-count') return sendJson(res, { count: 0 });
        if (url.pathname === '/api/spaces') return sendJson(res, { spaces: [] });
        if (url.pathname === '/api/events/connectors') return sendJson(res, { connectors: [] });
        return sendJson(res, {});
      }
      if (url.pathname.startsWith('/static/')) {
        const file = fs.realpathSync(path.resolve(staticRoot, decodeURIComponent(url.pathname.slice(8))));
        const rel = path.relative(staticRoot, file);
        if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || !fs.statSync(file).isFile()) {
          res.statusCode = 404;
          return res.end();
        }
        res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
        return res.end(fs.readFileSync(file));
      }
      res.statusCode = 404;
      res.end();
    } catch (error) {
      sendJson(res, { error: error.message }, 500);
    }
  });
  const wsSockets = new Set();
  server.on('upgrade', (req, sock) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/ws/events') {
      sock.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      sock.destroy();
      return;
    }
    const accept = crypto.createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    wsSockets.add(sock);
    sock.on('close', () => wsSockets.delete(sock));
    sock.on('error', () => wsSockets.delete(sock));
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
  });
  return { server, state, wsSockets };
}

async function until(check, label, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    const val = await check();
    if (val) return val;
    await delay(40);
  }
  throw new Error('等待超时：' + label);
}

async function runBrowser() {
  fs.mkdirSync(shotDir, { recursive: true });
  const { server, state, wsSockets } = makeServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-after-lock-ui-'));
  const chromiumBin = process.env.CHROMIUM_BIN || (fs.existsSync('/data/apps/crewdeck-hub/bin/chromium') ? '/data/apps/crewdeck-hub/bin/chromium' : '/tmp/chromium');
  const browser = spawn(
    chromiumBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-proxy-server',
      '--disable-background-networking',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let socket;
  let phase = 'cold-start';
  const consoleErrors = [];
  const expectedLock401Logs = [];
  const expectedColdStartQuota401Logs = [];
  const pageErrors = [];
  const isExpectedLock401Log = (text) => (
    phase === 'lock-401' && /status of 401|Failed to load resource.*401/i.test(String(text || ''))
  );
  // 89_composer_quota.js 在冷启动锁屏期间会预取一次 quotas_only=1；单独计数避免掩盖其他报错。
  const isKnownColdStartQuota401 = (text) => (
    phase === 'cold-start' && /status of 401/i.test(String(text || '')) && /\/api\/usage\/summary\?quotas_only=1/.test(String(text || ''))
  );
  try {
    const port = await until(
      () => {
        const file = path.join(profile, 'DevToolsActivePort');
        if (!fs.existsSync(file)) return null;
        return fs.readFileSync(file, 'utf8').split('\n')[0].trim() || null;
      },
      'Chromium 启动'
    );
    const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
    const page = tabs.find(t => t.type === 'page');
    assert.ok(page, '应找到浏览器页面目标');

    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });

    let serial = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const cb = pending.get(msg.id);
        pending.delete(msg.id);
        cb(msg);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        pageErrors.push(d.exception?.description || d.text || 'Runtime.exceptionThrown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = msg.params.args.map(a => a.value ?? a.description ?? '').join(' ');
        if (isExpectedLock401Log(text)) expectedLock401Logs.push(text);
        else if (isKnownColdStartQuota401(text)) expectedColdStartQuota401Logs.push(text);
        else consoleErrors.push(`[${phase}] ${text}`);
      }
      if (msg.method === 'Log.entryAdded' && msg.params.entry?.level === 'error') {
        const entry = msg.params.entry;
        const text = `${entry.source || 'log'}: ${entry.text || ''}${entry.url ? ' (' + entry.url + ')' : ''}`;
        if (isExpectedLock401Log(text)) expectedLock401Logs.push(text);
        else if (isKnownColdStartQuota401(text)) expectedColdStartQuota401Logs.push(text);
        else consoleErrors.push(`[${phase}] ${text}`);
      }
    };

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('CDP 超时：' + method));
      }, 15000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });

    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
      }
      return res.result.value;
    };

    const setViewport = async ({ w, h, mobile }) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width: w,
        height: h,
        deviceScaleFactor: 2,
        mobile: Boolean(mobile),
      });
      await delay(220);
    };

    const shot = async (filename) => {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, fromSurface: true });
      const file = path.join(shotDir, filename);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      const size = fs.statSync(file).size;
      assert.ok(size > 5000, `截图过小或无效: ${filename} (${size}B)`);
      return file;
    };

    const setPrompt = async (value) => {
      await evaluate(`(() => {
        const el = document.getElementById('promptInput');
        el.focus();
        el.value = ${JSON.stringify(value)};
        el.setSelectionRange(el.value.length, el.value.length);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
        return true;
      })()`);
    };

    const mouseClick = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };

    const submitLogin = async () => {
      await evaluate(`(() => {
        const user = document.getElementById('unlockUser');
        const pwd = document.getElementById('unlockInput');
        const form = document.getElementById('unlockForm');
        user.value = 'admin';
        pwd.value = 'Pass123456';
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        return true;
      })()`);
      await until(
        () => evaluate(`document.documentElement.getAttribute('data-auth-locked') === null && document.getElementById('lockOverlay')?.hidden === true && !!document.querySelector('.main-stage.is-empty')`),
        '解锁并进入首页'
      );
      await delay(250);
    };

    const assertLockedClean = async (phase) => {
      const snap = await evaluate(`(() => {
        const suggest = document.getElementById('composerSuggest');
        const menu = document.getElementById('slashMenu');
        const prompt = document.getElementById('promptInput');
        return {
          lockedAttr: document.documentElement.getAttribute('data-auth-locked'),
          lockHidden: document.getElementById('lockOverlay')?.hidden,
          hasSuggest: !!suggest,
          hasMenu: !!menu,
          menuInsideSuggest: !!(suggest && menu && suggest.contains(menu)),
          suggestHidden: suggest?.hidden,
          menuHidden: menu?.hidden,
          menuChildCount: menu ? menu.childElementCount : -1,
          menuText: menu ? menu.textContent.trim() : null,
          promptVal: prompt?.value,
          ariaActive: prompt?.getAttribute('aria-activedescendant'),
        };
      })()`);
      assert.equal(snap.lockedAttr, '1', `${phase} 应处于锁屏属性状态`);
      assert.equal(snap.lockHidden, false, `${phase} 应显示登录遮罩`);
      assert.equal(snap.hasSuggest, true, `${phase} #composerSuggest 节点应存在`);
      assert.equal(snap.hasMenu, true, `${phase} #slashMenu 节点不得被删除`);
      assert.equal(snap.menuInsideSuggest, true, `${phase} #slashMenu 应保持为 #composerSuggest 子节点`);
      assert.equal(snap.suggestHidden, true, `${phase} #composerSuggest 必须 hidden=true`);
      assert.equal(snap.menuHidden, true, `${phase} #slashMenu 必须 hidden=true`);
      assert.equal(snap.menuChildCount, 0, `${phase} #slashMenu 内容应为空`);
      assert.equal(snap.menuText, '', `${phase} #slashMenu 文本应为空`);
      assert.equal(snap.promptVal, '', `${phase} #promptInput 应为空`);
      assert.equal(snap.ariaActive, null, `${phase} aria-activedescendant 应已清空`);
    };

    const assertSlashMenuGeometry = async (vp) => {
      await setViewport(vp);
      await setPrompt('/');
      await until(
        () => evaluate(`(() => {
          const suggest = document.getElementById('composerSuggest');
          const menu = document.getElementById('slashMenu');
          return !!(suggest && menu && !suggest.hidden && !menu.hidden && menu.querySelectorAll('[data-slash]').length >= 5);
        })()`),
        `${vp.label} 斜杠命令菜单展开`
      );
      await delay(180);
      const report = await evaluate(`(() => {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const suggest = document.getElementById('composerSuggest');
        const menu = document.getElementById('slashMenu');
        const prompt = document.getElementById('promptInput');
        const firstBtn = menu.querySelector('[data-slash]');
        const sr = suggest.getBoundingClientRect();
        const mr = menu.getBoundingClientRect();
        const br = firstBtn.getBoundingClientRect();
        const pr = prompt.getBoundingClientRect();
        const cx = Math.min(Math.max(br.left + br.width / 2, 1), vw - 1);
        const cy = Math.min(Math.max(br.top + br.height / 2, 1), vh - 1);
        const hit = document.elementFromPoint(cx, cy);
        const clips = [];
        for (let el = suggest.parentElement; el && el !== document.documentElement; el = el.parentElement) {
          const cs = getComputedStyle(el);
          if (/(hidden|clip|auto|scroll)/.test(cs.overflowY + ' ' + cs.overflowX)) {
            const er = el.getBoundingClientRect();
            if (sr.top < er.top - 1 || sr.bottom > er.bottom + 1 || sr.left < er.left - 1 || sr.right > er.right + 1) {
              clips.push({ tag: el.tagName, id: el.id, cls: el.className, overflowX: cs.overflowX, overflowY: cs.overflowY, er: { t: er.top, b: er.bottom, l: er.left, r: er.right }, sr: { t: sr.top, b: sr.bottom, l: sr.left, r: sr.right } });
            }
          }
        }
        return {
          vw,
          vh,
          scrollWidth: document.documentElement.scrollWidth,
          onboardingHidden: document.getElementById('onboardingOverlay')?.hidden !== false,
          lockHidden: document.getElementById('lockOverlay')?.hidden !== false,
          suggestRect: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height },
          menuRect: { left: mr.left, top: mr.top, right: mr.right, bottom: mr.bottom, width: mr.width, height: mr.height },
          firstBtnRect: { left: br.left, top: br.top, right: br.right, bottom: br.bottom, width: br.width, height: br.height, cx, cy },
          promptRect: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom },
          promptFontSize: parseFloat(getComputedStyle(prompt).fontSize),
          suggestOverflowY: getComputedStyle(suggest).overflowY,
          suggestScrollHeight: suggest.scrollHeight,
          suggestClientHeight: suggest.clientHeight,
          menuOverflowY: getComputedStyle(menu).overflowY,
          menuScrollHeight: menu.scrollHeight,
          menuClientHeight: menu.clientHeight,
          itemCount: menu.querySelectorAll('[data-slash]').length,
          firstSlash: firstBtn.dataset.slash,
          hitOk: Boolean(hit && (hit === firstBtn || firstBtn.contains(hit))),
          hitTag: hit ? hit.tagName + (hit.id ? '#' + hit.id : '') + (hit.className ? '.' + String(hit.className).trim().replace(/\\s+/g, '.') : '') : null,
          overlapsPrompt: Math.min(sr.right, pr.right) - Math.max(sr.left, pr.left) > 0.5 && Math.min(sr.bottom, pr.bottom) - Math.max(sr.top, pr.top) > 0.5,
          clips,
          homeHeroText: document.querySelector('.empty-title, .home-title, .main-stage.is-empty h1, .main-stage.is-empty h2')?.textContent?.trim() || '',
          chipLabel: document.getElementById('modelChipLabel')?.textContent?.trim() || '',
        };
      })()`);
      assert.equal(report.onboardingHidden, true, `${vp.label} 引导遮罩应隐藏`);
      assert.equal(report.lockHidden, true, `${vp.label} 登录遮罩应隐藏`);
      assert.ok(report.scrollWidth <= report.vw, `${vp.label} 存在横向溢出：${report.scrollWidth} > ${report.vw}`);
      assert.ok(report.menuRect.height > 0 && report.suggestRect.height > 0, `${vp.label} 菜单高度应大于 0`);
      assert.ok(
        report.suggestRect.left >= -0.5 && report.suggestRect.top >= -0.5 &&
        report.suggestRect.right <= report.vw + 0.5 && report.suggestRect.bottom <= report.vh + 0.5,
        `${vp.label} 菜单超出可视区域：${JSON.stringify(report.suggestRect)} vs ${report.vw}x${report.vh}`
      );
      assert.equal(report.overlapsPrompt, false, `${vp.label} 菜单遮挡输入框`);
      assert.equal(report.suggestOverflowY, 'hidden', `${vp.label} 外层 #composerSuggest overflowY 应为 hidden，实际 ${report.suggestOverflowY}`);
      assert.ok(
        report.suggestScrollHeight <= report.suggestClientHeight + 1,
        `${vp.label} 外层 #composerSuggest 不应出现滚动条：scrollHeight=${report.suggestScrollHeight} > clientHeight=${report.suggestClientHeight}`
      );
      assert.deepEqual(report.clips, [], `${vp.label} 菜单被祖先容器裁切：${JSON.stringify(report.clips)}`);
      assert.equal(report.hitOk, true, `${vp.label} elementFromPoint 未命中首项按钮，实际命中：${report.hitTag}`);
      if (vp.mobile) {
        assert.ok(report.promptFontSize >= 16, `手机端输入框计算字号应 >= 16px，实际 ${report.promptFontSize}px`);
      }
      const savedPath = await shot(vp.file);
      return { ...vp, report, savedPath };
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        try {
          localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', ts: Date.now() }));
          localStorage.setItem('tailai_theme', 'light');
        } catch (_) {}
      `,
    });

    await setViewport({ w: 1440, h: 900, mobile: false, label: 'desktop', file: 'slash-desktop-1440x900.png' });
    await send('Page.navigate', { url: origin });
    await until(
      () => evaluate(`document.readyState === 'complete' && !!document.getElementById('lockOverlay') && document.documentElement.getAttribute('data-auth-locked') === '1'`),
      '冷启动锁屏页就绪'
    );
    await assertLockedClean('冷启动锁屏');

    // 1) 首次解锁进入首页，确认 / 与 @ 正常展开。
    await submitLogin();
    await setPrompt('/');
    await until(
      () => evaluate(`!document.getElementById('composerSuggest').hidden && !document.getElementById('slashMenu').hidden && document.querySelectorAll('#slashMenu [data-slash]').length >= 5`),
      '首次登录后 / 菜单展开'
    );
    assert.equal(await evaluate(`document.getElementById('promptInput').getAttribute('aria-activedescendant')`), 'slash-opt-0');

    // 2) 菜单展开状态下模拟会话过期 401，触发真实 openLockScreen() -> clearLockedSensitiveDom()。
    phase = 'lock-401';
    state.unlocked = false;
    state.force401 = true;
    await setPrompt('@');
    await until(
      () => evaluate(`document.documentElement.getAttribute('data-auth-locked') === '1'`),
      '会话中 401 触发锁屏'
    );
    await assertLockedClean('菜单展开后触发 openLockScreen()');
    await delay(80);
    phase = 'unlocked-interactive';

    // 3) 重新登录解锁，验证 / 菜单仍完整保留且事件监听有效、可点击回填并关闭菜单。
    await submitLogin();
    await setPrompt('/');
    await until(
      () => evaluate(`!document.getElementById('composerSuggest').hidden && !document.getElementById('slashMenu').hidden && document.querySelectorAll('#slashMenu [data-slash]').length >= 5`),
      '再次解锁后 / 菜单展开'
    );
    const clickTarget = await evaluate(`(() => {
      const btn = document.querySelector('#slashMenu [data-slash="/goal"]') || document.querySelector('#slashMenu [data-slash]');
      const r = btn.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        slash: btn.dataset.slash,
        x,
        y,
        hitOk: Boolean(hit && (hit === btn || btn.contains(hit))),
        hitTag: hit?.tagName || null,
      };
    })()`);
    assert.equal(clickTarget.hitOk, true, `解锁后首项应可命中，实际命中：${clickTarget.hitTag}`);
    await mouseClick(clickTarget.x, clickTarget.y);
    await until(
      () => evaluate(`document.getElementById('promptInput').value.startsWith(${JSON.stringify(clickTarget.slash)}) && document.getElementById('slashMenu').hidden && document.getElementById('composerSuggest').hidden`),
      '点击命令回填并关闭菜单'
    );

    // 4) 清空后输入 @，验证子代理与工作区文件提及菜单正常弹出。
    await setPrompt('@');
    await until(
      () => evaluate(`(() => {
        const suggest = document.getElementById('composerSuggest');
        const menu = document.getElementById('slashMenu');
        const items = [...menu.querySelectorAll('[data-slash]')].map(b => b.dataset.slash);
        return !suggest.hidden && !menu.hidden && items.some(x => x.startsWith('@sub:')) && items.some(x => x === '@README.txt');
      })()`),
      '解锁后 @ 提及菜单展开（含子代理与文件）'
    );
    const mentionItems = await evaluate(`[...document.querySelectorAll('#slashMenu [data-slash]')].map(b => b.dataset.slash)`);

    // 5) 清空后在四个视口逐一实测 / 斜杠命令菜单并实拍截图。
    const viewports = [
      { label: 'desktop-1440x900', w: 1440, h: 900, mobile: false, file: 'slash-desktop-1440x900.png' },
      { label: 'ipad-land-1024x768', w: 1024, h: 768, mobile: false, file: 'slash-ipad-land-1024x768.png' },
      { label: 'ipad-port-768x1024', w: 768, h: 1024, mobile: false, file: 'slash-ipad-port-768x1024.png' },
      { label: 'mobile-390x844', w: 390, h: 844, mobile: true, file: 'slash-mobile-390x844.png' },
    ];
    const results = [];
    for (const vp of viewports) {
      phase = `viewport:${vp.label}`;
      results.push(await assertSlashMenuGeometry(vp));
    }
    phase = 'done';

    assert.deepEqual(consoleErrors, [], `存在非预期 console.error：${consoleErrors.join(' | ')}`);
    assert.deepEqual(pageErrors, [], `存在 pageerror：${pageErrors.join(' | ')}`);

    console.log(JSON.stringify({
      ok: true,
      clickBackfill: clickTarget.slash,
      mentionCount: mentionItems.length,
      mentionSample: mentionItems.slice(0, 6),
      expectedLock401Logs: expectedLock401Logs.length,
      expectedColdStartQuota401Logs: expectedColdStartQuota401Logs.length,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      viewports: results.map(r => ({
        label: r.label,
        file: r.savedPath,
        scrollWidth: r.report.scrollWidth,
        vw: r.report.vw,
        menuHeight: Math.round(r.report.menuRect.height),
        suggestOverflowY: r.report.suggestOverflowY,
        suggestScrollHeight: r.report.suggestScrollHeight,
        suggestClientHeight: r.report.suggestClientHeight,
        promptFontSize: r.report.promptFontSize,
        itemCount: r.report.itemCount,
        hitOk: r.report.hitOk,
      })),
    }, null, 2));
  } finally {
    try { socket?.close(); } catch (_) {}
    try { browser.kill('SIGTERM'); } catch (_) {}
    await Promise.race([
      new Promise(resolve => browser.once('exit', resolve)),
      delay(2000),
    ]);
    if (browser.exitCode === null) {
      try { browser.kill('SIGKILL'); } catch (_) {}
    }
    for (const sock of [...wsSockets]) {
      try { sock.destroy(); } catch (_) {}
    }
    try { server.closeAllConnections?.(); } catch (_) {}
    await new Promise(resolve => server.close(() => resolve()));
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
  }
}

async function main() {
  verifyClearLockedSensitiveDomUnit();
  await runBrowser();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
