'use strict';
// 公网密码锁屏与登录恢复：在完整前端产物的 VM 沙箱中跑真实认证启动/表单链路，
// 仅替换与认证无关的渲染宿主，确保锁屏期间不会提前请求业务接口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const app = read('static/app.js');
const events = read('static/src/90_events_init.js');
const html = read('static/index.html');
const extensionNames = ['TailAIMemoryApprovals', 'TailAISpacesWorkspace', 'TailAIEventsConnectors'];
const extensionUrls = {
  TailAIMemoryApprovals: '/api/approvals/pending-count',
  TailAISpacesWorkspace: '/api/spaces',
  TailAIEventsConnectors: '/api/events/connectors',
};

const initMarker = '\n  init();';
assert.equal(app.split(initMarker).length, 2, '前端初始化入口应唯一');
assert.match(events, /function initUnlockedExtensions\(\)/, '应定义认证后扩展补初始化入口');
assert.doesNotMatch(
  events,
  /Promise\.resolve\(\)\.then\([\s\S]*?TailAIMemoryApprovals\?\.init/,
  '92/93/94 不得再通过无条件微任务初始化'
);
const loginStart = events.indexOf("    $('unlockForm').addEventListener('submit', async (e) => {");
const loginEnd = events.indexOf("\n    $('ptyCloseBtn')", loginStart);
assert.ok(loginStart >= 0 && loginEnd > loginStart, '应能定位真实登录表单处理器');
const loginBinding = events.slice(loginStart, loginEnd).trim();

function response(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => data,
  };
}

function makeNode(id = '') {
  const attributes = new Map();
  const listeners = new Map();
  const classes = new Set();
  return {
    id,
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    innerHTML: '',
    children: [],
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
    },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: name => attributes.has(name) ? attributes.get(name) : null,
    removeAttribute: name => attributes.delete(name),
    addEventListener: (type, handler) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener: () => {},
    dispatchEvent: event => {
      for (const handler of listeners.get(event.type) || []) handler(event);
      return true;
    },
    submit: event => Promise.all((listeners.get('submit') || []).map(handler => handler(event))),
    click: event => (listeners.get('click') || []).map(handler => handler(event)),
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => false,
    contains: () => false,
    appendChild: child => children.push(child),
    replaceChildren: () => { children.length = 0; },
    focus: () => {},
    remove: () => {},
    scrollIntoView: () => {},
  };
}

async function fixture(initialAuth) {
  const requests = [];
  const errors = [];
  const initCalls = Object.fromEntries(extensionNames.map(name => [name, 0]));
  const storage = new Map();
  const cachedShell = {
    engines: [], workspaces: [{ path: '/cached', name: '缓存工作区' }], exits: [],
    threads: [{ id: 'aabbccddeeff', title: '锁屏前缓存的会话', workspace_dir: '/cached' }],
  };
  storage.set('tailai:shell:v17', JSON.stringify(cachedShell));
  const storageReads = [];
  const nodes = new Map();
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) nodes.set(match[1], makeNode(match[1]));
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  node('unlockUser').value = 'admin';
  node('lockOverlay').hidden = true;
  node('sheetOverlay').hidden = true;
  const rootNode = makeNode('html');
  nodes.set('html', rootNode);
  const document = {
    documentElement: rootNode,
    head: makeNode('head'),
    body: makeNode('body'),
    readyState: 'complete',
    hidden: false,
    getElementById: node,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => makeNode(),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  let auth = { ...initialAuth };
  let renderThreadsCalls = 0;
  const localStorage = {
    getItem: key => { storageReads.push(key); return storage.has(key) ? storage.get(key) : null; },
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  };
  const sandbox = {
    console: { log() {}, warn() {}, error: (...args) => errors.push(args.map(String).join(' ')) },
    document,
    navigator: {},
    location: { hash: '', search: '', protocol: 'https:', host: 'hub.test' },
    localStorage,
    sessionStorage: localStorage,
    URL,
    URLSearchParams,
    WebSocket: class { static OPEN = 1; close() {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    }),
    getComputedStyle: () => ({ fontSize: '16px', display: 'block' }),
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    fetch: async (url, options = {}) => {
      requests.push({ url: String(url), options });
      if (url === '/api/auth/status') return response(auth);
      if (url === '/api/auth/login') {
        const body = JSON.parse(options.body || '{}');
        if (body.username !== 'htw' || body.password !== 'StrongPass123') {
          return response({ detail: '用户名或密码不正确' }, 403);
        }
        auth = {
          access_mode: 'password', auth_required: true, has_password: true,
          unlocked: true, username: 'htw', admin_node_bypass: false,
          can_disable_password: false, min_password_len: 8, retry_after: 0,
        };
        return response({ ok: true, auth });
      }
      if (url === '/api/bootstrap') {
        return response({
          threads: [{ id: '112233445566', title: '登录后会话', workspace_dir: '/live' }],
          workspaces: [{ path: '/live', name: '在线工作区' }], engines: [], exits: [],
        });
      }
      if (Object.values(extensionUrls).includes(url)) return response({ ok: true });
      throw new Error('非预期请求：' + url);
    },
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const injected = `
    const noop = () => {};
    bindEvents = () => { ${loginBinding} };
    bindBranch = noop;
    ensureMarkdownEngine = noop;
    injectIcons = noop;
    applyTheme = noop;
    applyChatWidth = noop;
    initMotionCraft = noop;
    initUxEnhancements = noop;
    restoreDraft = noop;
    restoreReloadDraft = noop;
    scheduleUsagePrewarm = noop;
    installSafeWebUpdater = noop;
    initNativeClientBridge = noop;
    clearLockedSensitiveDom = noop;
    stopIdleDetail = noop;
    clearDetailCache = noop;
    closeSheet = noop;
    focusWithoutKeyboard = noop;
    requestFeedback = () => noop;
    renderThreads = () => { globalThis.__renderThreadsCalls += 1; };
    loadBootstrap = async () => {
      const data = await (await fetch('/api/bootstrap')).json();
      state.threads = Array.isArray(data.threads) ? data.threads : [];
      renderThreads();
      return data;
    };
    Object.assign(globalThis, { init, initUnlockedExtensions, securityContent, state });
  `;
  vm.runInContext(app.replace(initMarker, '\n' + injected), context, { filename: 'static/app.js' });
  for (const name of extensionNames) {
    sandbox[name].init = () => {
      initCalls[name] += 1;
      return sandbox.fetch(extensionUrls[name]);
    };
  }
  sandbox.__renderThreadsCalls = 0;
  return {
    context,
    requests,
    errors,
    initCalls,
    nodes,
    storage,
    storageReads,
    get renderThreadsCalls() { return sandbox.__renderThreadsCalls; },
  };
}

async function run() {
  // a. 密码模式锁屏冷启动：只允许认证状态请求，缓存会话不得渲染。
  {
    const f = await fixture({
      access_mode: 'password', auth_required: true, has_password: true,
      unlocked: false, username: '', admin_node_bypass: false,
      can_disable_password: false, min_password_len: 8, retry_after: 0,
    });
    await f.context.init();
    assert.deepEqual(f.requests.map(row => row.url), ['/api/auth/status'], '锁屏启动只应请求 /api/auth/status');
    assert.equal(f.nodes.get('html').getAttribute('data-auth-locked'), '1');
    assert.equal(f.nodes.get('lockOverlay').hidden, false);
    assert.equal(f.context.state.threads.length, 0, 'localStorage 预置会话不得渲染');
    assert.equal(f.renderThreadsCalls, 0);
    assert.ok(!f.storageReads.includes('tailai:shell:v17'), '锁屏时不得读取会话快照缓存');
    assert.deepEqual(f.initCalls, Object.fromEntries(extensionNames.map(name => [name, 0])));
    assert.deepEqual(f.errors, [], '预期锁屏不得输出 console.error');
  }

  // b. 登录成功进入主界面：补加载 bootstrap，三个扩展各初始化一次。
  {
    const f = await fixture({
      access_mode: 'password', auth_required: true, has_password: true,
      unlocked: false, username: '', admin_node_bypass: false,
      can_disable_password: false, min_password_len: 8, retry_after: 0,
    });
    await f.context.init();
    f.nodes.get('unlockUser').value = 'htw';
    f.nodes.get('unlockInput').value = 'StrongPass123';
    await f.nodes.get('unlockForm').submit({ preventDefault() {} });
    assert.equal(f.nodes.get('html').getAttribute('data-auth-locked'), null);
    assert.equal(f.nodes.get('lockOverlay').hidden, true);
    assert.ok(f.requests.some(row => row.url === '/api/bootstrap'), '登录后必须调用 /api/bootstrap');
    assert.deepEqual(f.initCalls, Object.fromEntries(extensionNames.map(name => [name, 1])));
    f.context.initUnlockedExtensions();
    f.context.initUnlockedExtensions();
    assert.deepEqual(f.initCalls, Object.fromEntries(extensionNames.map(name => [name, 1])), '重复认证恢复不得重复初始化');
    assert.equal(f.context.state.threads[0].id, '112233445566');
    assert.deepEqual(f.errors, []);
  }

  // c. 管理员节点免登：启动即解锁，安全设置显示免登且隐藏当前设备退出按钮。
  {
    const f = await fixture({
      access_mode: 'password', auth_required: true, has_password: true,
      unlocked: true, username: 'admin', admin_node_bypass: true,
      can_disable_password: false, min_password_len: 8, retry_after: 0,
    });
    await f.context.init();
    assert.equal(f.nodes.get('html').getAttribute('data-auth-locked'), null);
    assert.deepEqual(f.initCalls, Object.fromEntries(extensionNames.map(name => [name, 1])));
    const security = f.context.securityContent();
    assert.match(security, /管理员专属节点免登 · 公网已启用密码保护/);
    assert.match(security, /此节点通过管理员专属连接访问，无需登录；公网访问已启用密码保护。/);
    assert.doesNotMatch(security, /id="authLogoutBtn"/, '管理员免登节点不应显示失效的当前节点退出按钮');
    assert.match(security, /id="authLogoutAllBtn"/, '仍应保留注销全部公网设备入口');
    assert.deepEqual(f.errors, []);
  }

  console.log('public_login_lock_ui: 锁屏零业务请求、登录补初始化及管理员节点免登设置态通过');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
