'use strict';
// 前端多手机子代理偏好同步专项测试。
// 直接按 scripts/build_app_js.mjs 的固定模块顺序拼接 static/src/*.js，
// 在 vm 沙箱中运行，避免依赖尚未重建的 static/app.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULES = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap', '90_events_init',
];
const SOURCE = "(() => {\n  'use strict';\n" + MODULES
  .map(name => fs.readFileSync(path.join(__dirname, '../static/src/' + name + '.js'), 'utf8'))
  .join('') + '})();\n';
const PREFS_KEY = 'tailai_ui_prefs_v1';
const tick = () => new Promise(resolve => setImmediate(resolve));
// vm 沙箱对象与宿主对象原型不同，统一按 JSON 结构比较。
const sameJson = (actual, expected, message) => assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  };
}

function makeTimers() {
  const timers = new Map();
  let seq = 0;
  return {
    timers,
    setTimeout(fn, delay) { const id = ++seq; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    async flush() {
      const pending = [...timers.values()];
      timers.clear();
      for (const timer of pending) timer.fn();
      await tick();
    },
  };
}

// 通用元素桩：容纳任意的属性访问与 DOM 方法，供无浏览器环境使用。
function makeEl(overrides = {}) {
  return Object.assign({
    hidden: false,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, cssText: '' },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
    toggleAttribute() {}, hasAttribute() { return false; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, contains() { return false; },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; },
    getClientRects() { return []; },
    focus() {}, blur() {}, append() {}, remove() {}, scrollTo() {},
    dispatchEvent() {}, setPointerCapture() {},
    offsetWidth: 0, offsetHeight: 0, offsetParent: null,
    scrollTop: 0, scrollLeft: 0, scrollHeight: 0, clientHeight: 0,
  }, overrides);
}

function makeDom(elements = {}) {
  const listeners = {};
  const document = {
    visibilityState: 'visible',
    hidden: false,
    documentElement: { style: { setProperty() {} }, getAttribute() { return null; }, setAttribute() {}, hasAttribute() { return false; } },
    getElementById(id) { return elements[id] || (elements[id] = makeEl()); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    createElement() { return makeEl(); },
  };
  return { document, listeners };
}

function boot(inject, sandbox) {
  vm.runInNewContext(SOURCE.replace('  init();', inject), sandbox);
  return sandbox;
}

// ---------------------------------------------------------------------------
// (1) 旧手机本地缓存子代理偏好时，发消息或改其它设置只提交本次增量的键
// ---------------------------------------------------------------------------
async function testIncrementalPayload() {
  const calls = [];
  const storage = makeStorage({
    [PREFS_KEY]: JSON.stringify({
      default_subagent: 'droid', default_subagent_model: 'droid-old', default_subagent_effort: '',
      default_subagent_account: 'default', delegate_review_rounds: 2, last_engine: 'droid',
      last_model: 'old', last_effort: '', engine_models: { agy: { model: 'gemini', effort: '' } },
    }),
  });
  const timers = makeTimers();
  const sandbox = {
    window: {}, navigator: {}, localStorage: storage,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    __apiFetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true };
    },
  };
  boot(`
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, saveUiPrefs, rememberModelChoice, pendingRemotePrefs});
  `, sandbox);
  const state = sandbox.state;

  assert.equal(state.uiPrefs.default_subagent, 'droid');
  assert.equal(state.uiPrefs.delegate_review_rounds, 2);

  // 发消息记住模型：只提交引擎级单条记录，不携带任何子代理偏好。
  Object.assign(state, { selectedEngine: 'workbuddy', selectedModel: 'deepseek-v4.1-flash', selectedEffort: 'xhigh' });
  state.selectedExit = 'oracle_sg';
  sandbox.rememberModelChoice(false);
  await timers.flush();
  assert.equal(calls.length, 1);
  const remember = calls[0];
  assert.equal(remember.url, '/api/ui-prefs');
  assert.equal(remember.method, 'POST');
  sameJson(remember.body.engine_models, { workbuddy: { model: 'deepseek-v4.1-flash', effort: 'xhigh' } });
  assert.equal(remember.body.last_permission_mode, 'auto', '空白新对话画布仍同步 last_permission_mode');
  // 本地按键浅合并，保留旧引擎记录。
  sameJson(state.uiPrefs.engine_models.agy, { model: 'gemini', effort: '' });
  sameJson(state.uiPrefs.engine_models.workbuddy, { model: 'deepseek-v4.1-flash', effort: 'xhigh' });
  for (const key of ['default_subagent', 'default_subagent_model', 'default_subagent_effort',
    'default_subagent_account', 'delegate_review_rounds', 'subagent_models', 'delegate_max_parallel',
    'subagent_lock_wait_sec']) {
    assert.ok(!(key in remember.body), `发消息增量不得包含 ${key}`);
  }
  sameJson(Object.keys(sandbox.pendingRemotePrefs), []);

  // 修改 hide_thinking：payload 仅含该键。
  sandbox.saveUiPrefs({ hide_thinking: true });
  await timers.flush();
  sameJson(calls.at(-1).body, { hide_thinking: true });
  for (const key of ['default_subagent', 'default_subagent_model', 'delegate_review_rounds']) {
    assert.ok(!(key in calls.at(-1).body), `改设置增量不得包含 ${key}`);
  }

  // 修改 collapsed_folders：payload 仅含该键。
  sandbox.saveUiPrefs({ collapsed_folders: ['/data/apps/demo'] });
  await timers.flush();
  sameJson(calls.at(-1).body, { collapsed_folders: ['/data/apps/demo'] });

  // 打开历史 auto 会话后选模或发消息，不得把全局 delegate 偏好覆盖回 auto。
  sandbox.saveUiPrefs({ last_permission_mode: 'delegate' });
  await timers.flush();
  assert.equal(state.uiPrefs.last_permission_mode, 'delegate');
  state.activeThreadId = 'hist-auto-thread';
  state.permissionMode = 'auto';
  Object.assign(state, { selectedEngine: 'agy', selectedModel: 'gemini-4-carbon-high', selectedEffort: '' });
  sandbox.rememberModelChoice(false);
  await timers.flush();
  assert.ok(!('last_permission_mode' in calls.at(-1).body), '历史会话选模/发消息不得覆盖全局 last_permission_mode');
  assert.equal(state.uiPrefs.last_permission_mode, 'delegate');
  sandbox.rememberModelChoice(false, true);
  await timers.flush();
  assert.equal(calls.at(-1).body.last_permission_mode, 'auto', '显式切换模式仍正常同步 last_permission_mode');
  state.activeThreadId = null;

  console.log('(1) 旧手机增量提交、引擎按键合并与子代理偏好零外泄通过');
}

// ---------------------------------------------------------------------------
// (2) 冷启动旧缓存不回写；bootstrap 后全量对齐服务端 workbuddy
// ---------------------------------------------------------------------------
async function testColdStartNoWriteBack() {
  const calls = [];
  const storage = makeStorage({
    [PREFS_KEY]: JSON.stringify({
      last_engine: 'custom_fb4a4a20', last_model: 'legacy-model', last_effort: '',
      default_subagent: 'droid', default_subagent_model: 'droid-old', delegate_review_rounds: 2,
    }),
  });
  const timers = makeTimers();
  const remote = {
    default_subagent: 'workbuddy', default_subagent_model: 'deepseek-v4.1-flash',
    default_subagent_effort: 'xhigh', default_subagent_account: 'zyd',
    subagent_models: { workbuddy: { model: 'deepseek-v4.1-flash', effort: 'xhigh', account: 'zyd' } },
  };
  const sandbox = {
    window: { requestIdleCallback() {}, innerWidth: 390, innerHeight: 800 },
    navigator: {}, localStorage: storage, innerWidth: 390, innerHeight: 800,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    __apiFetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url === '/api/bootstrap') {
        return {
          ui_prefs: remote,
          engines: [{ id: 'workbuddy', name: 'WorkBuddy', default_model: 'deepseek-v4.1-flash', preset_models: [], installed: true, logged_in: true }],
          workspaces: [], exits: [], threads: [], custom_providers: [], gateway_bindings: {}, context_windows: {},
        };
      }
      return { ui_prefs: remote };
    },
  };
  boot(`
    connectEventsWs = syncControlsUI = renderThreads = renderStream = scheduleIdleDetail =
      refreshInbox = refreshOverview = loadDrawerUsage = () => {};
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, applyLastUsedModelPrefs, loadBootstrap});
  `, sandbox);
  const state = sandbox.state;
  state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', default_model: 'deepseek-v4.1-flash', preset_models: [], installed: true, logged_in: true }];

  sandbox.applyLastUsedModelPrefs(false);
  await tick();
  assert.equal(calls.filter(call => call.method === 'POST').length, 0, '冷启动预渲染禁止 POST');
  assert.equal(state.uiPrefs.last_engine, 'workbuddy');

  await sandbox.loadBootstrap();
  await tick();
  assert.equal(state.defaultSubagent, 'workbuddy');
  assert.equal(state.uiPrefs.default_subagent, 'workbuddy');
  assert.equal(state.uiPrefs.default_subagent_model, 'deepseek-v4.1-flash');
  assert.equal(state.uiPrefs.default_subagent_effort, 'xhigh');
  const stored = JSON.parse(storage.getItem(PREFS_KEY));
  assert.equal(stored.default_subagent, 'workbuddy');
  assert.equal(stored.default_subagent_model, 'deepseek-v4.1-flash');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);

  console.log('(2) 冷启动旧缓存零回写、bootstrap 后对齐 workbuddy 通过');
}

// ---------------------------------------------------------------------------
// (3) 在线实时同步：WS 广播立即更新状态、胶囊与浮层，且零反向 POST
// ---------------------------------------------------------------------------
async function testLiveUpdate() {
  const calls = [];
  const chip = makeEl({ classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } } });
  const label = makeEl();
  const pop = makeEl();
  const { document } = makeDom({ modeChipBtn: chip, modeChipText: label, modelPopover: pop });
  const sandbox = {
    window: { innerWidth: 390, innerHeight: 800 }, navigator: {}, innerWidth: 390, innerHeight: 800,
    localStorage: makeStorage(), document,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    __apiFetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET' });
      return {};
    },
  };
  boot(`
    closeModelMenu = () => {};
    syncControlsUI = () => {};
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, applyThreadEvent, toggleModePopover, subagentOptions});
  `, sandbox);
  const state = sandbox.state;
  Object.assign(state, { permissionMode: 'delegate', selectedEngine: 'codex', selectedModel: 'gpt-6.2-astra', selectedEffort: 'high' });
  state.engines = [
    { id: 'workbuddy', name: 'WorkBuddy', default_model: 'deepseek-v4.1-flash', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: ['', 'low', 'xhigh'] }] },
    { id: 'codex', name: 'Codex', default_model: 'gpt-6.2-astra', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'gpt-6.2-astra', label: '6.2 Astra' }] },
  ];
  state.engineAccounts = { workbuddy: { active: 'zyd', items: [{ id: 'zyd', name: 'ZYD' }] }, codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } };
  state.exits = [{ id: 'oracle_sg', name: '甲骨文新加坡直出' }];
  state.uiPrefs.default_subagent = 'workbuddy';
  state.uiPrefs.default_subagent_account = 'zyd';

  // 打开模式浮层，模拟手机 B 正在查看子代理面板。
  sandbox.toggleModePopover();
  assert.notEqual(pop.innerHTML, '');

  sandbox.applyThreadEvent({
    type: 'ui_prefs_updated',
    ui_prefs: {
      default_subagent: 'workbuddy', default_subagent_model: 'deepseek-v4.1-flash', default_subagent_effort: 'xhigh',
      default_subagent_account: 'zyd', subagent_models: { workbuddy: { model: 'deepseek-v4.1-flash', effort: 'xhigh', account: 'zyd' } },
    },
  });
  await tick();

  assert.equal(state.defaultSubagent, 'workbuddy');
  const opts = sandbox.subagentOptions();
  assert.equal(opts.default_subagent, 'workbuddy');
  assert.equal(opts.default_subagent_model, 'deepseek-v4.1-flash');
  assert.equal(opts.default_subagent_effort, 'xhigh');
  assert.equal(opts.default_subagent_account, 'zyd');
  assert.match(label.textContent, /WorkBuddy/);
  assert.match(label.textContent, /deepseek-v4\.1-flash/);
  assert.match(label.textContent, /XHigh/);
  assert.match(pop.innerHTML, /deepseek-v4\.1-flash/);
  const stored = JSON.parse(sandbox.localStorage.getItem(PREFS_KEY));
  assert.equal(stored.default_subagent, 'workbuddy');
  assert.equal(stored.default_subagent_model, 'deepseek-v4.1-flash');
  // 不篡改当前活跃对话的主模型选择。
  assert.equal(state.selectedEngine, 'codex');
  assert.equal(state.selectedModel, 'gpt-6.2-astra');
  assert.equal(state.selectedEffort, 'high');
  assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 0, '实时同步不得产生 ui-prefs 请求');

  console.log('(3) 在线实时同步状态/胶囊/浮层且零反向请求通过');
}

// ---------------------------------------------------------------------------
// (4) 防抖保护：刚提交的 codex 不被陈旧 droid 快照覆盖，仅发送单条增量
// ---------------------------------------------------------------------------
async function testDebounceProtection() {
  const calls = [];
  const timers = makeTimers();
  const chip = makeEl();
  const label = makeEl();
  const { document } = makeDom({ modeChipBtn: chip, modeChipText: label });
  const sandbox = {
    window: { innerWidth: 390, innerHeight: 800 }, navigator: {}, innerWidth: 390, innerHeight: 800,
    localStorage: makeStorage(), document,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    __apiFetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true };
    },
  };
  boot(`
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, commitSubagent, applyThreadEvent, pendingRemotePrefs});
  `, sandbox);
  const state = sandbox.state;
  Object.assign(state, { permissionMode: 'delegate' });
  state.engines = [
    { id: 'codex', name: 'Codex', default_model: 'gpt-6.2-astra', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'gpt-6.2-astra', label: '6.2 Astra', efforts: ['', 'high', 'xhigh'] }] },
    { id: 'droid', name: 'Droid', default_model: 'droid-model', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'droid-model', label: 'Droid' }] },
  ];
  state.engineAccounts = { codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] }, droid: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } };
  state.exits = [{ id: 'oracle_sg', name: '甲骨文新加坡直出' }];
  state.uiPrefs.subagent_models = { agy: { model: 'gemini', effort: '' } };

  sandbox.commitSubagent('codex', 'gpt-6.2-astra', 'high', 'default');
  assert.equal(state.defaultSubagent, 'codex');

  // 防抖未到期时到达陈旧的 droid 快照。
  sandbox.applyThreadEvent({
    type: 'ui_prefs_updated',
    ui_prefs: {
      default_subagent: 'droid', default_subagent_model: 'droid-model', default_subagent_effort: '',
      default_subagent_account: 'default', subagent_models: { droid: { model: 'droid-model', effort: '', account: 'default' } },
    },
  });
  await tick();
  assert.equal(state.defaultSubagent, 'codex', '待发 codex 不得被 droid 覆盖');
  assert.equal(state.uiPrefs.default_subagent, 'codex');
  assert.equal(state.uiPrefs.default_subagent_model, 'gpt-6.2-astra');
  // 本地保留已有引擎记录，同时接受服务端新增的 droid 记录。
  sameJson(state.uiPrefs.subagent_models.agy, { model: 'gemini', effort: '' });
  sameJson(state.uiPrefs.subagent_models.codex, { model: 'gpt-6.2-astra', effort: 'high', account: 'default' });

  assert.equal(calls.length, 0, '防抖期内不得提前发送');
  await timers.flush();
  assert.equal(calls.length, 1);
  const body = calls[0].body;
  assert.equal(body.default_subagent, 'codex');
  assert.equal(body.default_subagent_model, 'gpt-6.2-astra');
  sameJson(Object.keys(body.subagent_models), ['codex']);
  sameJson(body.subagent_models.codex, { model: 'gpt-6.2-astra', effort: 'high', account: 'default' });

  console.log('(4) 防抖保护与单条引擎增量提交通过');
}

// ---------------------------------------------------------------------------
// (5) 切回前台与 WS 断线重连触发 GET /api/ui-prefs；2 秒内节流去重
// ---------------------------------------------------------------------------
async function testVisibilityAndReconnect() {
  // 5a. visibilitychange
  {
    const calls = [];
    const chip = makeEl();
    const label = makeEl();
    const { document, listeners } = makeDom({
      modeChipBtn: chip, modeChipText: label,
      mainStage: makeEl({ querySelector: () => makeEl() }),
    });
    const clock = { now: 5e12 };
    const sandbox = {
      window: { innerWidth: 390, innerHeight: 800, addEventListener() {} },
      navigator: {}, innerWidth: 390, innerHeight: 800, document,
      localStorage: makeStorage(),
      setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
      requestAnimationFrame: fn => { fn(); return 0; },
      MutationObserver: class { observe() {} disconnect() {} },
      matchMedia: () => ({ matches: false }),
      Date: new Proxy(Date, { get(target, prop) { return prop === 'now' ? () => clock.now : Reflect.get(target, prop); } }),
      __apiFetch: async (url, opts = {}) => {
        calls.push({ url, method: opts.method || 'GET' });
        if (url === '/api/ui-prefs') {
          return { ui_prefs: { default_subagent: 'workbuddy', default_subagent_model: 'deepseek-v4.1-flash', default_subagent_effort: 'xhigh', default_subagent_account: 'zyd' } };
        }
        return {};
      },
    };
    boot(`
      apiFetch = __apiFetch;
      Object.assign(globalThis, {state, bindWaveEvents});
    `, sandbox);
    const state = sandbox.state;
    state.permissionMode = 'delegate';
    state.defaultSubagent = 'droid';
    state.uiPrefs.default_subagent = 'droid';
    state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', default_model: 'deepseek-v4.1-flash', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: ['', 'low', 'xhigh'] }] }];
    state.engineAccounts = { workbuddy: { active: 'zyd', items: [{ id: 'zyd', name: 'ZYD' }] } };
    state.exits = [{ id: 'oracle_sg', name: '甲骨文新加坡直出' }];
    state.activeThreadId = null;
    state.activePcSessionId = null;

    sandbox.bindWaveEvents();
    assert.ok((listeners.visibilitychange || []).length >= 1, '应注册 visibilitychange 监听');

    const fireVisibility = () => { for (const fn of listeners.visibilitychange || []) fn(); };

    fireVisibility();
    await tick();
    assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 1);
    assert.equal(state.defaultSubagent, 'workbuddy');
    assert.match(label.textContent, /WorkBuddy/);

    // 2 秒内连续触发：节流 + 进行中去重，不新增请求。
    fireVisibility();
    fireVisibility();
    await tick();
    assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 1, '节流期内不得重复请求');

    // 越过 2000ms 节流窗口后允许再次请求。
    clock.now += 2001;
    fireVisibility();
    await tick();
    assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 2);
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);
    console.log('(5a) 切回前台触发 GET 与 2 秒节流去重通过');
  }

  // 5b. WS 断线重连
  {
    const calls = [];
    const chip = makeEl();
    const label = makeEl();
    const { document } = makeDom({ modeChipBtn: chip, modeChipText: label });
    const sockets = [];
    class FakeWebSocket {
      constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); }
      send() {}
      close() {}
    }
    FakeWebSocket.OPEN = 1;
    const sandbox = {
      window: { innerWidth: 390, innerHeight: 800 }, navigator: {}, innerWidth: 390, innerHeight: 800,
      document, localStorage: makeStorage(),
      WebSocket: FakeWebSocket,
      location: { protocol: 'https:', host: 'localhost' },
      setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
      __apiFetch: async (url, opts = {}) => {
        calls.push({ url, method: opts.method || 'GET' });
        if (url === '/api/ui-prefs') {
          return { ui_prefs: { default_subagent: 'workbuddy', default_subagent_model: 'deepseek-v4.1-flash', default_subagent_effort: 'xhigh', default_subagent_account: 'zyd' } };
        }
        return {};
      },
    };
    boot(`
      apiFetch = __apiFetch;
      Object.assign(globalThis, {state, connectEventsWs});
    `, sandbox);
    const state = sandbox.state;
    state.permissionMode = 'delegate';
    state.defaultSubagent = 'droid';
    state.uiPrefs.default_subagent = 'droid';
    state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', default_model: 'deepseek-v4.1-flash', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: ['', 'low', 'xhigh'] }] }];
    state.engineAccounts = { workbuddy: { active: 'zyd', items: [{ id: 'zyd', name: 'ZYD' }] } };
    state.exits = [{ id: 'oracle_sg', name: '甲骨文新加坡直出' }];

    sandbox.connectEventsWs();
    assert.equal(sockets.length, 1);
    sockets[0].onopen();
    await tick();
    assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 0, '首次连接不重复拉取');

    sockets[0].onclose();
    assert.equal(state.eventsWs, null);
    sandbox.connectEventsWs();
    assert.equal(sockets.length, 2);
    sockets[1].onopen();
    await tick();
    assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 1, '重连后补拉偏好');
    assert.equal(state.defaultSubagent, 'workbuddy');
    assert.match(label.textContent, /WorkBuddy/);
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);
    console.log('(5b) WS 断线重连补拉偏好通过');
  }
}

// ---------------------------------------------------------------------------
// (7) POST 在途期间收到旧快照不被闪回，POST 完成后收敛服务端归一化值
// ---------------------------------------------------------------------------
async function testInflightProtection() {
  const calls = [];
  let resolvePost = null;
  const timers = makeTimers();
  const chip = makeEl();
  const label = makeEl();
  const { document } = makeDom({ modeChipBtn: chip, modeChipText: label });
  const sandbox = {
    window: { innerWidth: 390, innerHeight: 800 }, navigator: {}, innerWidth: 390, innerHeight: 800,
    localStorage: makeStorage(), document,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    __apiFetch: (url, opts = {}) => {
      const call = { url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null };
      calls.push(call);
      if (url === '/api/ui-prefs' && call.method === 'POST') {
        return new Promise(resolve => { resolvePost = resolve; });
      }
      return Promise.resolve({});
    },
  };
  boot(`
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, commitSubagent, applyThreadEvent, pendingRemotePrefs, inFlightRemotePrefs});
  `, sandbox);
  const state = sandbox.state;
  state.permissionMode = 'delegate';
  state.engines = [
    { id: 'codex', name: 'Codex', default_model: 'gpt-6.2-astra', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'gpt-6.2-astra', label: '6.2 Astra', efforts: ['', 'high', 'xhigh'] }] },
    { id: 'droid', name: 'Droid', default_model: 'droid-model', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'droid-model', label: 'Droid' }] },
  ];
  state.engineAccounts = { codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] }, droid: { active: 'default', items: [{ id: 'default', name: '默认账号' }] } };
  state.exits = [{ id: 'oracle_sg', name: '甲骨文新加坡直出' }];

  sandbox.commitSubagent('codex', 'gpt-6.2-astra', 'high', 'default');
  await timers.flush();
  const post = calls.find(call => call.url === '/api/ui-prefs' && call.method === 'POST');
  assert.ok(post, '应已发出 POST');
  assert.equal(post.body.default_subagent, 'codex');
  // 在途表应记录 { seq, value }，对象型偏好保留本次在途合并对象。
  assert.equal(typeof sandbox.inFlightRemotePrefs.default_subagent, 'object');
  assert.equal(sandbox.inFlightRemotePrefs.default_subagent.value, 'codex');
  assert.ok(Number.isInteger(sandbox.inFlightRemotePrefs.default_subagent.seq));
  sameJson(sandbox.inFlightRemotePrefs.subagent_models.value, { codex: { model: 'gpt-6.2-astra', effort: 'high', account: 'default' } });

  // POST 传输途中到达一条早发晚到的旧快照：不得闪回 droid。
  sandbox.applyThreadEvent({
    type: 'ui_prefs_updated',
    ui_prefs: {
      default_subagent: 'droid', default_subagent_model: 'droid-model', default_subagent_effort: '',
      default_subagent_account: 'default', subagent_models: { droid: { model: 'droid-model', effort: '', account: 'default' } },
    },
  });
  await tick();
  assert.equal(state.defaultSubagent, 'codex', '在途期间不得被旧快照闪回');
  assert.equal(state.uiPrefs.default_subagent, 'codex');
  assert.equal(state.uiPrefs.default_subagent_model, 'gpt-6.2-astra');
  assert.equal(state.uiPrefs.default_subagent_effort, 'high');
  assert.ok(Object.hasOwn(sandbox.inFlightRemotePrefs, 'default_subagent'), '在途记录应仍在');

  // POST 完成：先清理在途记录，再按服务端归一化值收敛。
  resolvePost({
    ok: true,
    ui_prefs: {
      default_subagent: 'codex', default_subagent_model: 'gpt-6.2-astra', default_subagent_effort: 'high',
      default_subagent_account: 'default', subagent_models: { codex: { model: 'gpt-6.2-astra', effort: 'high', account: 'default' } },
    },
  });
  await tick();
  assert.equal(state.defaultSubagent, 'codex');
  assert.equal(state.uiPrefs.default_subagent_model, 'gpt-6.2-astra');
  assert.ok(!Object.hasOwn(sandbox.inFlightRemotePrefs, 'default_subagent'), '完成后应清理在途记录');
  sameJson(state.uiPrefs.subagent_models.codex, { model: 'gpt-6.2-astra', effort: 'high', account: 'default' });

  console.log('(7) POST 在途保护与完成后收敛通过');
}

// ---------------------------------------------------------------------------
// (8) 首屏 2 秒节流窗口内重连仍强制补拉 GET /api/ui-prefs
// ---------------------------------------------------------------------------
async function testReconnectWithinThrottle() {
  const calls = [];
  const chip = makeEl();
  const label = makeEl();
  const { document } = makeDom({ modeChipBtn: chip, modeChipText: label });
  const sockets = [];
  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); }
    send() {}
    close() {}
  }
  FakeWebSocket.OPEN = 1;
  const timers = makeTimers();
  const sandbox = {
    window: { requestIdleCallback() {}, innerWidth: 390, innerHeight: 800 },
    navigator: {}, innerWidth: 390, innerHeight: 800, document, localStorage: makeStorage(),
    WebSocket: FakeWebSocket, location: { protocol: 'https:', host: 'localhost' },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: () => 0, clearInterval() {},
    __apiFetch: async (url) => {
      calls.push({ url, method: 'GET' });
      if (url === '/api/bootstrap') {
        return {
          ui_prefs: { default_subagent: 'droid' },
          engines: [], workspaces: [], exits: [], threads: [], custom_providers: [], gateway_bindings: {}, context_windows: {},
        };
      }
      if (url === '/api/ui-prefs') {
        return { ui_prefs: { default_subagent: 'workbuddy', default_subagent_model: 'deepseek-v4.1-flash', default_subagent_effort: 'xhigh', default_subagent_account: 'zyd' } };
      }
      return {};
    },
  };
  boot(`
    syncControlsUI = renderThreads = renderStream = scheduleIdleDetail =
      refreshInbox = refreshOverview = loadDrawerUsage = () => {};
    const __originalConnectEventsWs = connectEventsWs;
    connectEventsWs = () => {};
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, loadBootstrap, __originalConnectEventsWs, getLastPrefsRefreshAt: () => lastPrefsRefreshAt});
  `, sandbox);
  const state = sandbox.state;
  state.permissionMode = 'delegate';
  state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', default_model: 'deepseek-v4.1-flash', default_exit: 'oracle_sg', installed: true, logged_in: true, preset_models: [{ id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', efforts: ['', 'low', 'xhigh'] }] }];
  state.engineAccounts = { workbuddy: { active: 'zyd', items: [{ id: 'zyd', name: 'ZYD' }] } };
  state.exits = [{ id: 'oracle_sg', name: '甲骨文新加坡直出' }];

  await sandbox.loadBootstrap();
  await tick();
  assert.equal(state.defaultSubagent, 'droid');
  // bootstrap 末尾会按 last_permission_mode 恢复执行模式，胶囊文案需要委托模式才展示子代理。
  state.permissionMode = 'delegate';
  const refreshedAt = sandbox.getLastPrefsRefreshAt();
  assert.ok(refreshedAt > 0, '首屏应记录对齐时间');
  assert.ok(Date.now() - refreshedAt < 2000, '应处于 2 秒节流窗口内');
  assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 0);

  sandbox.__originalConnectEventsWs();
  assert.equal(sockets.length, 1);
  sockets[0].onopen();
  await tick();
  assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 0, '首次连接不重复拉取');

  sockets[0].onclose();
  sandbox.__originalConnectEventsWs();
  assert.equal(sockets.length, 2);
  sockets[1].onopen();
  await tick();
  assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 1, '节流窗口内重连仍强制补拉');
  assert.equal(state.defaultSubagent, 'workbuddy');
  assert.match(label.textContent, /WorkBuddy/);

  console.log('(8) 首屏节流窗口内断线重连强制补拉通过');
}

// ---------------------------------------------------------------------------
// (6) 兼容 wave2_frontend.cjs：loadBootstrap 越界/非法值归一化
// ---------------------------------------------------------------------------
async function testBootstrapNormalization() {
  const storage = makeStorage({
    [PREFS_KEY]: JSON.stringify({ delegate_max_parallel: '2', subagent_lock_wait_sec: 9 }),
  });
  const sandbox = {
    window: { requestIdleCallback() {}, innerWidth: 390, innerHeight: 800 },
    navigator: {}, localStorage: storage, innerWidth: 390, innerHeight: 800,
    setTimeout: () => 0, clearTimeout() {},
    remote: null,
    __apiFetch: async url => { if (url !== '/api/bootstrap') throw Error(url); return { ui_prefs: sandbox.remote }; },
  };
  boot(`
    connectEventsWs = syncControlsUI = renderThreads = renderStream = scheduleIdleDetail =
      refreshInbox = refreshOverview = loadDrawerUsage = () => {};
    state.activeThreadId = 'thread';
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, loadBootstrap});
  `, sandbox);
  const values = prefs => [prefs.delegate_max_parallel, prefs.subagent_lock_wait_sec];
  sameJson(values(sandbox.state.uiPrefs), [2, 30]);
  for (const [remote, expected] of [
    [{},[2,30]], [{ delegate_max_parallel: 0, subagent_lock_wait_sec: '350' }, [1, 300]],
    [{ delegate_max_parallel: '3', subagent_lock_wait_sec: 95 }, [4, 95]],
    [{ delegate_max_parallel: '2', subagent_lock_wait_sec: '60' }, [2, 60]],
    ...[5, 6, 7, 8, 99].map(value => [{ delegate_max_parallel: value, subagent_lock_wait_sec: 120 }, [value <= 4 ? 4 : value <= 6 ? 6 : 8, 120]]),
    ...[null, '', false, [1], '1s', 1.5].map(value => [{ delegate_max_parallel: value, subagent_lock_wait_sec: value }, [4, 180]]),
  ]) {
    sandbox.remote = remote;
    await sandbox.loadBootstrap();
    sameJson(values(sandbox.state.uiPrefs), expected);
    sameJson(values(JSON.parse(storage.getItem(PREFS_KEY))), expected);
  }
  console.log('(6) loadBootstrap 越界/非法值归一化兼容通过');
}

// ---------------------------------------------------------------------------
// (9) 单账号并发保底：默认 4 路、范围归一化与跨端实时同步
// ---------------------------------------------------------------------------
async function testAccountConcurrencyFloorSync() {
  const calls = [];
  const timers = makeTimers();
  const chip = makeEl();
  const label = makeEl();
  const { document } = makeDom({ modeChipBtn: chip, modeChipText: label });
  const sandbox = {
    window: { innerWidth: 390, innerHeight: 800 }, navigator: {}, innerWidth: 390, innerHeight: 800,
    localStorage: makeStorage(), document,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    __apiFetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true };
    },
  };
  boot(`
    closeModelMenu = () => {};
    syncControlsUI = () => {};
    apiFetch = __apiFetch;
    Object.assign(globalThis, {state, applyThreadEvent, saveUiPrefs, subagentAccountConcurrencyFloor});
  `, sandbox);
  const state = sandbox.state;
  // 缺省与非法值归一化：默认 4 路，合法整数夹取到 1~8 路。
  assert.equal(state.uiPrefs.subagent_account_concurrency_floor, 4, '单账号并发保底默认应为 4 路');
  assert.equal(sandbox.subagentAccountConcurrencyFloor(undefined), 4);
  assert.equal(sandbox.subagentAccountConcurrencyFloor('bad'), 4);
  assert.equal(sandbox.subagentAccountConcurrencyFloor(1.5), 4);
  assert.equal(sandbox.subagentAccountConcurrencyFloor(0), 1);
  assert.equal(sandbox.subagentAccountConcurrencyFloor(99), 8);

  // 另一端修改后经 WS 推送同步：本地状态与缓存立即更新且零反向 POST。
  sandbox.applyThreadEvent({ type: 'ui_prefs_updated', ui_prefs: { subagent_account_concurrency_floor: 6 } });
  await tick();
  assert.equal(state.uiPrefs.subagent_account_concurrency_floor, 6);
  assert.equal(JSON.parse(sandbox.localStorage.getItem(PREFS_KEY)).subagent_account_concurrency_floor, 6);
  assert.equal(calls.filter(call => call.url === '/api/ui-prefs').length, 0, '实时同步不得产生 ui-prefs 请求');

  // 越界与非法远端值同样按 1~8 归一化。
  sandbox.applyThreadEvent({ type: 'ui_prefs_updated', ui_prefs: { subagent_account_concurrency_floor: 99 } });
  await tick();
  assert.equal(state.uiPrefs.subagent_account_concurrency_floor, 8);
  sandbox.applyThreadEvent({ type: 'ui_prefs_updated', ui_prefs: { subagent_account_concurrency_floor: 'bad' } });
  await tick();
  assert.equal(state.uiPrefs.subagent_account_concurrency_floor, 4);

  // 本端设置变更只提交单键增量。
  sandbox.saveUiPrefs({ subagent_account_concurrency_floor: 2 });
  await timers.flush();
  const post = calls.find(call => call.url === '/api/ui-prefs' && call.method === 'POST');
  assert.ok(post, '应已发出 ui-prefs POST');
  sameJson(post.body, { subagent_account_concurrency_floor: 2 });
  assert.equal(state.uiPrefs.subagent_account_concurrency_floor, 2);

  console.log('(9) 单账号并发保底默认 4 路与跨端同步通过');
}

(async () => {
  await testIncrementalPayload();
  await testColdStartNoWriteBack();
  await testLiveUpdate();
  await testDebounceProtection();
  await testVisibilityAndReconnect();
  await testInflightProtection();
  await testReconnectWithinThrottle();
  await testBootstrapNormalization();
  await testAccountConcurrencyFloorSync();
  console.log('多手机子代理偏好同步专项测试全部通过');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
