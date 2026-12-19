'use strict';
// W6：前端事件/生命周期额度局部更新与按需统计刷新。
// 直接读取 static/src 源码在内存中拼接运行，不读取也不构建 static/app.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_FILES = [
  '00_state_markdown.js', '10_shell_threads.js', '15_pc_local_files.js', '20_messages_modes.js',
  '21_thinking_view.js', '30_usage_analytics.js', '40_settings_history.js', '50_live_sessions.js',
  '60_composer_commands.js', '70_pty_bootstrap.js', '80_cowork_preview_board.js',
  '81_cowork_mcp_cli_cron.js', '82_native_client_bridge.js', '83_im_channels.js',
  '84_ux_palette_undo.js', '85_diff_annotations.js', '86_multi_chat_board.js',
  '87_plugins_center.js', '88_motion_craft.js', '89_composer_enhancements.js',
  '89_extensions_hub.js', '89_interactive_questions.js', '90_events_init.js', '91_wait_relay.js',
  '92_memory_approvals.js', '93_spaces_workspace.js', '94_events_connectors.js', '95_branch_view.js',
];
const sourceDir = path.join(ROOT, 'static', 'src');
const sources = Object.fromEntries(SRC_FILES.map(name => [name, fs.readFileSync(path.join(sourceDir, name), 'utf8')]));
const SOURCE = "(() => {\n  'use strict';\n" + SRC_FILES.map(name => sources[name]).join('\n') + '\n})();\n';

const eventsSrc = sources['90_events_init.js'];
const liveSrc = sources['50_live_sessions.js'];
const settingsSrc = sources['40_settings_history.js'];
const ptySrc = sources['70_pty_bootstrap.js'];
const composerSrc = sources['60_composer_commands.js'];

// 静态检查：W7 跨文件函数调用必须带 typeof 保护。
assert.match(eventsSrc, /typeof applyQuotaCardUpdate === 'function'/, 'usage_quota_updated 缺少 applyQuotaCardUpdate typeof 保护');
assert.match(eventsSrc, /typeof refreshEngineQuotaCard === 'function'/, 'WB 单引擎刷新缺少 refreshEngineQuotaCard typeof 保护');
assert.match(settingsSrc, /typeof refreshEngineQuotaCard === 'function'/, '抽屉/账号刷新缺少 refreshEngineQuotaCard typeof 保护');
assert.match(ptySrc, /typeof refreshEngineQuotaCard === 'function'/, 'PTY 登录后缺少 refreshEngineQuotaCard typeof 保护');
assert.match(eventsSrc, /typeof refreshUsageAnalyticsOnly === 'function'/, '事件分支缺少 refreshUsageAnalyticsOnly typeof 保护');
assert.match(eventsSrc, /msg\.cooldowns_changed === true[^\n]*scheduleUsageCooldownRefresh\(msg\)/, 'usage_updated 冷却变更缺少定向轻刷新');
assert.match(eventsSrc, /IconButtonFeedback/, '事件按钮反馈须兼容共享 IconButtonFeedback');
assert.match(eventsSrc, /typeof queryAgyQuota === 'function'/, 'AGY 即时查额缺少 queryAgyQuota typeof 保护');
assert.match(settingsSrc, /typeof syncEngineAccountQuota === 'function'/, '账号配额回写缺少 syncEngineAccountQuota typeof 保护');
assert.match(eventsSrc, /refreshUsageAnalyticsOnly\(\{ force: true, manual: true \}\)/, '顶部刷新按钮在统计页应走 analytics_only 强刷');
assert.match(eventsSrc, /refreshUsageView\(true, true, true\)/, '顶部刷新按钮在配额页应显式强刷全部引擎');
assert.match(liveSrc, /state\.usageAnalyticsStale = true;[\s\S]*state\.usageTab === 'analytics'/, 'turn_done 未按统计页可见性按需刷新');
assert.doesNotMatch(liveSrc, /if \(usageVisible\(\)\) void refreshUsageView\(false\);/, 'turn_done 仍在拉取全量汇总');
assert.doesNotMatch(liveSrc, /if \(state\.uiPrefs\.drawer_open\) void loadDrawerUsage\(false\);/, 'turn_done 仍在刷新抽屉用量');
assert.doesNotMatch(composerSrc, /api\/usage\/summary\?days=7/, 'showSlashUsage 仍在请求全量汇总');
assert.match(composerSrc, /api\/usage\/summary\?quotas_only=1/, 'showSlashUsage 应只读 quotas_only=1 轻快照');
assert.doesNotMatch(composerSrc, /force_quota=/, 'showSlashUsage 不得触发 force_quota 强刷');
assert.match(composerSrc, /state\.usageCache\?\.quotas[\s\S]{0,240}quotas_only=1/, 'showSlashUsage 应优先复用 state.usageCache');

function makeNode(id) {
  const attrs = {};
  const classes = new Set();
  const node = {
    id,
    hidden: false,
    disabled: false,
    open: false,
    value: '',
    innerHTML: '',
    outerHTML: '',
    textContent: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, width: '' },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      toggle(name, force) { if (force === undefined ? !classes.has(name) : force) classes.add(name); else classes.delete(name); },
      contains: name => classes.has(name),
    },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    removeAttribute(name) { delete attrs[name]; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
    toggleAttribute(name, force) {
      const next = force === undefined ? !node.hasAttribute(name) : Boolean(force);
      if (next) attrs[name] = '';
      else delete attrs[name];
      return next;
    },
    matches() { return false; },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
    click() {},
    scrollIntoView() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    contains() { return false; },
    appendChild() {},
    replaceChildren() {},
    remove() {},
    cloneNode() { return makeNode(id); },
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  };
  return node;
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));

function createFixture({ withW7 = false, withAnalyticsHelper = false } = {}) {
  const nodes = new Map();
  const pending = [];
  const store = new Map();
  const bodyListeners = {};
  const documentListeners = {};
  const sockets = [];
  const calls = { quotaUpdates: [], engineRefreshes: [], engineQueries: [], accountQuotas: [], analyticsOnly: [], quotaRenders: [], quotaEvents: [] };
  const timers = new Map();
  let timerSeq = 0;

  const node = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  node('sheetTitle').textContent = 'Usage';
  const composerIsland = makeNode('composer-island');
  node('mainStage').querySelector = selector => selector === '.composer-island' ? composerIsland : null;

  const document = {
    hidden: false,
    visibilityState: 'visible',
    getElementById: node,
    createElement: id => makeNode(id || 'created'),
    querySelector: () => null,
    querySelectorAll: () => [],
    dispatchEvent(event) { calls.quotaEvents.push(event.detail); return true; },
    addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn); },
    removeEventListener() {},
    documentElement: Object.assign(makeNode('html'), { dataset: {}, getAttribute: () => null }),
  };
  document.body = makeNode('body');
  document.body.addEventListener = (type, fn) => { (bodyListeners[type] ||= []).push(fn); };

  class FakeWebSocket {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    close() { this.readyState = 3; }
    send(data) { this.sent.push(data); }
  }
  FakeWebSocket.OPEN = 1;

  const request = (url, opts = {}) => new Promise((resolve, reject) => {
    const entry = { url, opts };
    entry.resolve = value => { entry.settled = true; resolve(value); };
    entry.reject = error => { entry.settled = true; reject(error); };
    pending.push(entry);
  });

  const ctx = {
    console,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: {},
    queueMicrotask: fn => Promise.resolve().then(fn),
    request,
    __calls: calls,
    document,
    location: { protocol: 'http:', host: 'test.invalid', hash: '' },
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    },
    setTimeout(fn, delay = 0) { const id = ++timerSeq; timers.set(id, { fn, delay: Number(delay) || 0 }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    WebSocket: FakeWebSocket,
    XMLSerializer: class { serializeToString() { return ''; } },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    Event: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
    CustomEvent: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
    window: {
      addEventListener() {},
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {}, removeEventListener() {} }),
    },
  };
  ctx.window.document = document;

  const epilogue = `
    apiFetch = request;
    openSheet = (title, html) => { $('sheetBody').innerHTML = html; };
    state.uiPrefs.drawer_open = false;
    replaceEngines = () => {};
    syncControlsUI = () => {};
    syncDefaultAccountMeta = () => {};
    refreshOverview = () => {};
    refreshAuthAccounts = () => {};
    scheduleDiff = () => {};
    refreshSlashDirectory = () => {};
    scheduleTurn = () => {};
    notifyInbox = () => {};
    applyQueueThread = () => {};
    renderThreads = () => {};
    renderStream = () => {};
    selectThread = async () => {};
    showToast = () => {};
    globalThis.CrewDeckComposerQuota = { render: () => { __calls.quotaRenders.push('call'); } };
    applyGatewayResult = () => {};
    syncModeChip = () => {};
    renderModePopover = () => {};
    queryEngineQuota = async engine => { __calls.engineQueries.push(engine); return true; };
    loadEngineAccountQuotas = async (engine, force, notify) => {
      __calls.accountQuotas.push([engine, force, notify]);
      return true;
    };
    ${withW7 ? `
    applyQuotaCardUpdate = (engine, card) => { __calls.quotaUpdates.push([engine, card]); };
    refreshEngineQuotaCard = async (engine, opts) => {
      __calls.engineRefreshes.push(engine);
      return true;
    };` : `
    applyQuotaCardUpdate = undefined;
    refreshEngineQuotaCard = undefined;`}
    ${withAnalyticsHelper ? `
    refreshUsageAnalyticsOnly = async () => { __calls.analyticsOnly.push('call'); return true; };` : ''}
    bindEvents();
    Object.assign(globalThis, {
      state, handleUsageEvent, loadDrawerUsage, accountChanged, mutateAccount, closePtyDrawer,
      connectEventsWs, connectThreadWs, openUsageSheet, refreshUsageView, queryEngineQuota,
      IconButtonFeedback, setOperationBusy, setOperationResult, resetOperationButton
    });
  `;
  vm.runInNewContext(SOURCE.replace('  init();', epilogue), ctx);
  const runTimer = delay => {
    const match = [...timers.entries()].find(([, timer]) => timer.delay === delay);
    assert.ok(match, `未找到 ${delay}ms 防抖定时器`);
    timers.delete(match[0]);
    match[1].fn();
  };
  return { ctx, state: ctx.state, nodes, node, pending, store, calls, sockets, bodyListeners, documentListeners, timers, runTimer };
}

function card(engine, updated_at) {
  return { engine, logged_in: true, updated_at, plan: '快照' + updated_at, windows: [{ window: '5h', used_pct: 10 }] };
}

function summary() {
  const analytics = { days: 7, totals: { turns: 1, total_tokens: 100 }, daily: [] };
  return {
    cache_schema_version: 2,
    analytics,
    usage: analytics,
    analytics_by_days: { '7': analytics },
    quotas: [card('agy', 10), card('codex', 10)],
    custom_providers: [],
    gateways: [],
    exit_traffic: { proxy_bytes: 1 },
  };
}

function visibleUsageSheet(fixture) {
  fixture.node('sheetOverlay').hidden = false;
  fixture.node('sheetTitle').textContent = 'Usage';
}

(async () => {
  // 1. usage_quota_updated 只做局部卡片合并，不触发完整汇总请求。
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, calls, pending } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    ctx.connectEventsWs();
    assert.ok(state.eventsWs, '未建立事件 WebSocket');
    const updated = { engine: 'agy', logged_in: true, updated_at: 20, windows: [] };
    state.eventsWs.onmessage({ data: JSON.stringify({ type: 'usage_quota_updated', engine: 'agy', card: updated }) });
    assert.deepEqual(plain(calls.quotaUpdates), [['agy', updated]], 'usage_quota_updated 未调用 applyQuotaCardUpdate(engine, card)');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, 'usage_quota_updated 不应重拉完整汇总');
  }

  // 2. turn_done 只标记统计过期：配额页或弹窗关闭时不发请求，统计页可见时只请求 analytics_only=1。
  {
    const fixture = createFixture({ withW7: false });
    const { ctx, state, node, pending } = fixture;
    visibleUsageSheet(fixture);
    state.activeThreadId = 't1';
    state.activeThread = { id: 't1', running: true, active_turn_id: 42, messages: [] };
    state.threads = [{ id: 't1', title: 'T1' }];
    state.messages = [{ id: 42, role: 'assistant', status: 'streaming', content: '' }];
    state.usageCache = summary();
    state.usageDays = 7;
    state.usageTab = 'quotas';
    state.usageStale = false;
    state.usageAnalyticsStale = false;
    ctx.connectThreadWs('t1');
    const socket = state.threadWs;
    assert.ok(socket && typeof socket.onmessage === 'function', '未建立会话 WebSocket');
    const done = () => socket.onmessage({ data: JSON.stringify({ type: 'turn_done', thread_id: 't1', message_id: 42, status: 'done' }) });

    // 配额页可见：只标脏，不发任何请求。
    await done();
    assert.equal(state.usageAnalyticsStale, true, 'turn_done 未标记统计过期');
    assert.equal(pending.length, 0, '配额页 turn_done 不应发起请求');

    // 弹窗关闭（抽屉打开）也不应刷新抽屉或请求全量汇总。
    state.usageAnalyticsStale = false;
    node('sheetOverlay').hidden = true;
    state.uiPrefs.drawer_open = true;
    await done();
    assert.equal(state.usageAnalyticsStale, true);
    assert.equal(pending.length, 0, '弹窗关闭时 turn_done 不应发起请求');

    // 统计页可见：仅请求 analytics_only=1，绝不请求 force_quota / quotas_only。
    state.usageTab = 'analytics';
    state.usageAnalyticsStale = false;
    node('sheetOverlay').hidden = false;
    state.uiPrefs.drawer_open = false;
    await done();
    const requests = pending.filter(row => row.url.startsWith('/api/usage/summary'));
    assert.equal(requests.length, 1, '统计页 turn_done 应发起一次轻量统计请求');
    assert.equal(requests[0].url, '/api/usage/summary?days=7&analytics_only=1', '统计页 turn_done 请求必须为 analytics_only=1');
    assert.doesNotMatch(requests[0].url, /force_quota|quotas_only/, 'turn_done 绝不能触发全量配额刷新');
    assert.equal(pending.some(row => row.url.includes('/quota-query')), false, 'turn_done 不应发起配额查询');
    assert.equal(state.usageAnalyticsStale, false, '已触发统计刷新后应清除过期标记');
    requests[0].resolve({ days: 7, analytics: { days: 7, totals: { turns: 2 }, daily: [] } });
    await tick();
  }

  // 3. usage_updated：仅标脏，统计页可见才按需 analytics_only；切到统计页且过期时触发刷新。
  {
    const fixture = createFixture({ withW7: false });
    const { ctx, state, pending, timers } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.usageDays = 7;
    state.usageTab = 'quotas';
    state.usageStale = false;
    state.usageAnalyticsStale = false;
    ctx.handleUsageEvent({ type: 'usage_updated' });
    assert.equal(state.usageStale, true);
    assert.equal(state.usageAnalyticsStale, true);
    assert.equal(pending.length, 0, '配额页收到 usage_updated 不应拉取完整汇总');
    ctx.handleUsageEvent({ type: 'usage_updated' });
    assert.equal(pending.length, 0);
    assert.equal([...timers.values()].filter(timer => timer.delay === 250).length, 0, '普通 usage_updated 不应调度配额轻刷新');
  }

  // 3a. 冷却变更：突发事件防抖合并，只读 quotas_only，并在回填后通知输入框配额胶囊。
  {
    const fixture = createFixture({ withW7: false });
    const { ctx, state, node, pending, calls, runTimer, timers } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.usageTab = 'quotas';
    state.usageStale = false;
    for (const msg of [
      { type: 'usage_updated', cooldowns_changed: true, engine: 'codex', account: 'a', model: 'gpt-5' },
      { type: 'usage_updated', cooldowns_changed: true, engine: 'agy', account: 'b' },
      { type: 'usage_updated', cooldowns_changed: true, engine: 'codex', account: 'a', model: 'gpt-5' },
    ]) ctx.handleUsageEvent(msg);
    assert.equal(state.usageStale, true, '冷却变更仍应标记统计过期');
    assert.equal(state.usageAnalyticsStale, true);
    assert.equal(pending.length, 0, '冷却变更必须防抖，不能同步发起请求');
    assert.equal([...timers.values()].filter(timer => timer.delay === 250).length, 1, '连续冷却事件应合并为一个轻刷新');
    runTimer(250);
    const requests = pending.filter(row => row.url.startsWith('/api/usage/summary'));
    assert.equal(requests.length, 1, '冷却变更应只发起一次配额轻刷新');
    assert.equal(requests[0].url, '/api/usage/summary?days=7&force_quota=false&quotas_only=1');
    assert.doesNotMatch(requests[0].url, /analytics_only|force_quota=true/, '冷却变更不得触发统计或远端强刷');

    // 轻刷新在途时再次到达仍复用单飞，不新增请求。
    ctx.handleUsageEvent({ type: 'usage_updated', cooldowns_changed: true, engine: 'codex' });
    runTimer(250);
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 1, '轻刷新在途时不得重复请求');
    requests[0].resolve({ ...summary(), quotas_only: true, quotas: [card('codex', 20)] });
    await tick();
    assert.equal(state.usageCache.quotas[0].updated_at, 20, '冷却快照应合并进用量缓存');
    assert.deepEqual(plain(calls.quotaRenders), ['call'], '快照回填后应通知输入框配额胶囊重绘');
    assert.deepEqual(plain(calls.quotaEvents), [{ engine: 'codex', account: 'a', model: 'gpt-5' }], '配额通知应保留最后一次事件的引擎/账号/模型上下文');

    // 用量页关闭时（输入框仍可见）冷却落盘同样触发只读轻刷新。
    node('sheetOverlay').hidden = true;
    ctx.handleUsageEvent({ type: 'usage_updated', cooldowns_changed: true, engine: 'agy' });
    runTimer(250);
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 2, '关闭用量页时也应刷新输入框配额胶囊');
    assert.equal(pending[1].url, '/api/usage/summary?days=7&force_quota=false&quotas_only=1');
    pending[1].resolve({ ...summary(), quotas_only: true, quotas: [card('agy', 30)] });
    await tick();
    assert.equal(state.usageCache.quotas[0].updated_at, 30);
    assert.equal(calls.quotaRenders.length, 2);
    assert.deepEqual(plain(calls.quotaEvents), [
      { engine: 'codex', account: 'a', model: 'gpt-5' },
      { engine: 'agy', account: null, model: null },
    ], '每个实际快照请求只通知一次，并保留该次请求的引擎/账号/模型上下文');
  }
  {
    const fixture = createFixture({ withW7: false, withAnalyticsHelper: true });
    const { ctx, state, node, pending, calls, bodyListeners } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.usageTab = 'quotas';
    state.usageAnalyticsStale = true;
    state.usageTab = 'quotas';
    // 通过事件委托切到统计页：命中过期标记后触发一次 analytics_only 刷新并清除标记。
    const handler = bodyListeners.click?.at(-1);
    assert.equal(typeof handler, 'function', '未注册 body click 处理器');
    const tab = { dataset: { usageTab: 'analytics' }, getAttribute: name => name === 'data-usage-tab' ? 'analytics' : null };
    const target = { dataset: {}, form: null, open: false, matches: () => false, closest: selector => selector === '[data-usage-tab]' ? tab : null };
    node('sheetBody').scrollTop = 0;
    await handler({ target, preventDefault() {}, ctrlKey: false, metaKey: false, shiftKey: false });
    assert.equal(state.usageTab, 'analytics');
    assert.equal(calls.analyticsOnly.length, 1, '切换到统计页未触发按需统计刷新');
    assert.equal(state.usageAnalyticsStale, false, '切换统计页刷新后未清除过期标记');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, '统计页按需刷新不应回退为全量汇总');
  }

  // 4. 抽屉强刷只刷当前/指定引擎；普通打开抽屉只读缓存。
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, calls, pending } = fixture;
    state.activeThread = { id: 't1', preferred_engine: 'codex' };
    state.selectedEngine = 'agy';
    state.usageStale = true;
    await ctx.loadDrawerUsage(false);
    assert.equal(calls.engineRefreshes.length, 0, '普通打开抽屉不应强刷');
    assert.equal(pending.length, 0, '普通打开抽屉不应发起网络请求');
    await ctx.loadDrawerUsage(true);
    assert.deepEqual(plain(calls.engineRefreshes), ['codex'], '抽屉强刷应只刷当前会话引擎');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, '抽屉强刷不应触发全量汇总');
    await ctx.loadDrawerUsage(true, 'workbuddy');
    assert.deepEqual(plain(calls.engineRefreshes), ['codex', 'workbuddy'], '传入 engine 时应只刷指定引擎');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0);
  }

  // 5. 账号变更/登出只刷对应引擎并同步该引擎账号配额。
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, calls, pending } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.engines = [{ id: 'codex', logged_in: true }];
    state.engineAccounts = { codex: { active: 'a', items: [{ id: 'a', name: 'A' }] } };
    state.usageTab = 'quotas';
    const promise = ctx.accountChanged('codex', { active: 'b', items: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
    const refreshReq = pending.find(row => row.url === '/api/engines/refresh');
    assert.ok(refreshReq, 'accountChanged 缺少 engines/refresh 核对请求');
    refreshReq.resolve({ engines: state.engines });
    await promise;
    assert.deepEqual(plain(calls.engineRefreshes), ['codex'], 'accountChanged 应只刷新对应引擎');
    assert.deepEqual(plain(calls.accountQuotas), [['codex', true, false]], 'accountChanged 应同步对应引擎账号配额');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, 'accountChanged 不应全量刷新汇总');
  }
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, calls, pending } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.engines = [{ id: 'codex', logged_in: true }];
    state.engineAccounts = { codex: { active: 'a', items: [{ id: 'a', name: 'A' }] } };
    const promise = ctx.mutateAccount('codex', 'logout', 'a');
    const logoutReq = pending.find(row => row.url.endsWith('/logout'));
    assert.ok(logoutReq, 'mutateAccount logout 缺少登出请求');
    logoutReq.resolve({ active: 'a', items: [] });
    await tick();
    const refreshReq = pending.find(row => row.url === '/api/engines/refresh');
    if (refreshReq) refreshReq.resolve({});
    await promise;
    assert.deepEqual(plain(calls.engineRefreshes), ['codex'], 'logout 应只刷新对应引擎');
    assert.deepEqual(plain(calls.accountQuotas), [['codex', true, false]], 'logout 应同步对应引擎账号配额');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, 'logout 不应全量刷新汇总');
  }

  // 6. PTY 登录/身份核对完成后只刷新 loginEngine，不再触发全引擎强刷。
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, calls, pending } = fixture;
    state.usageCache = summary();
    state.engines = [{ id: 'agy', logged_in: true }];
    state.ptyNeedsRefresh = true;
    state.ptyAccountEngine = 'agy';
    state.returnAccountPanel = '';
    const promise = ctx.closePtyDrawer();
    const refreshReq = pending.find(row => row.url === '/api/engines/refresh');
    assert.ok(refreshReq, 'closePtyDrawer 缺少身份核对请求');
    refreshReq.resolve({ engines: state.engines });
    await promise;
    assert.deepEqual(plain(calls.engineRefreshes), ['agy'], 'PTY 登录后应只刷新 loginEngine');
    assert.deepEqual(plain(calls.accountQuotas), [['agy', true, false]], 'PTY 登录后应同步 loginEngine 账号配额');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, 'PTY 登录后不应全引擎强刷汇总');
  }

  // 7. W7 函数未定义时 typeof 保护不抛错。
  {
    const fixture = createFixture({ withW7: false });
    const { ctx, state, calls, pending } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.activeThread = { id: 't1', preferred_engine: 'codex' };
    state.selectedEngine = 'codex';
    assert.doesNotThrow(() => ctx.handleUsageEvent({
      type: 'usage_quota_updated', engine: 'agy', card: { engine: 'agy', updated_at: 30 },
    }), '未定义 applyQuotaCardUpdate 时不应抛错');
    await ctx.loadDrawerUsage(true);
    assert.deepEqual(plain(calls.engineQueries), ['codex'], '未定义 refreshEngineQuotaCard 时抽屉强刷应安全回退到单引擎查询');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, '未定义 W7 函数时不应回退为全量汇总');
  }

  // 8. 60_composer_commands.js 的 /usage 额度读取只读缓存：命中快照零请求，冷缓存只请求 quotas_only=1。
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, node, pending } = fixture;
    state.selectedEngine = 'agy';
    state.activeThreadId = null;
    state.activePcSessionId = null;
    state.usageCache = summary();
    await ctx.window.TailWorkbenchActions.showSlashUsage();
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, 'showSlashUsage 命中快照时不应发起汇总请求');
    assert.match(node('slashQuota').textContent, /agy/);
    assert.match(node('slashQuota').textContent, /剩余 90\.0%/);
    assert.doesNotMatch(node('slashQuota').textContent, /读取中|无法读取/);
  }
  {
    const fixture = createFixture({ withW7: true });
    const { ctx, state, node, pending } = fixture;
    state.selectedEngine = 'agy';
    state.activeThreadId = null;
    state.activePcSessionId = null;
    state.usageCache = null;
    const opening = ctx.window.TailWorkbenchActions.showSlashUsage();
    await tick();
    const requests = pending.filter(row => row.url.startsWith('/api/usage/summary'));
    assert.equal(requests.length, 1, 'showSlashUsage 冷缓存应只发一次轻量快照请求');
    assert.equal(requests[0].url, '/api/usage/summary?quotas_only=1');
    assert.doesNotMatch(requests[0].url, /force_quota/, 'showSlashUsage 冷缓存不得触发强刷');
    assert.equal(requests[0].opts.silent, true);
    requests[0].resolve({ days: 7, quotas_only: true, quotas: [
      { engine: 'agy', logged_in: true, updated_at: 20, plan: '快照20', windows: [{ label: '5h', used_pct: 40 }] },
    ] });
    await opening;
    assert.match(node('slashQuota').textContent, /5h：剩余 60\.0%/);
    assert.equal(pending.some(row => row.url.includes('/quota-query')), false, 'showSlashUsage 不应触发单引擎强查');
  }

  // 9. 顶部「刷新全部」按钮在统计页只走 analytics_only 强刷，不触发配额汇总。
  {
    const fixture = createFixture({ withW7: true, withAnalyticsHelper: true });
    const { ctx, state, pending, calls, bodyListeners } = fixture;
    visibleUsageSheet(fixture);
    state.usageCache = summary();
    state.usageTab = 'analytics';
    const handler = bodyListeners.click?.at(-1);
    assert.equal(typeof handler, 'function', '未注册 body click 处理器');
    const button = { disabled: false, dataset: {} };
    const target = { dataset: {}, form: null, open: false, matches: () => false,
      closest: selector => selector === '#refreshUsageBtn' ? button : null };
    await handler({ target, preventDefault() {}, stopPropagation() {}, ctrlKey: false, metaKey: false, shiftKey: false });
    assert.equal(calls.analyticsOnly.length, 1, '顶部刷新按钮在统计页应调用 refreshUsageAnalyticsOnly');
    assert.equal(pending.filter(row => row.url.startsWith('/api/usage/summary')).length, 0, '统计页顶部刷新不应拉取配额汇总');
  }

  // 10. 纯图标按钮委托共享 SVG 反馈；带文案按钮仍保持原文案反馈。
  {
    const fixture = createFixture({ withW7: false });
    const { ctx, node } = fixture;
    const icon = node('testIconRefresh');
    icon.dataset.iconOnly = '1';
    icon.setAttribute('title', '刷新额度');
    icon.innerHTML = '<span data-ic="refresh"></span>';
    ctx.setOperationBusy(icon, '刷新中…');
    assert.match(icon.innerHTML, /<svg[^>]*is-spinning/, '纯图标忙碌态应使用共享 SVG 反馈');
    assert.equal(icon.getAttribute('title'), '刷新中…');
    ctx.setOperationResult(icon, '已刷新 ✓', true, 1200);
    assert.match(icon.innerHTML, /usage-refresh-done-ico/, '纯图标完成态应使用共享绿勾 SVG');
    assert.doesNotMatch(icon.innerHTML, /已刷新/, '纯图标完成态禁止写入文字');
    assert.equal(ctx.IconButtonFeedback.isDoneActive(icon), true, '完成态应由共享反馈模块保活');
    ctx.resetOperationButton(icon);
    assert.match(icon.innerHTML, /data-ic="refresh"/, '复原应恢复原图标而不是保留共享状态');
    assert.equal(icon.getAttribute('title'), '刷新额度');

    const textButton = node('testTextRefresh');
    textButton.innerHTML = '刷新';
    ctx.setOperationBusy(textButton, '刷新中…', '刷新');
    assert.match(textButton.innerHTML, /刷新中…/);
    ctx.setOperationResult(textButton, '已刷新 ✓', true, 1200);
    assert.equal(textButton.innerHTML, '已刷新 ✓', '文字按钮完成态必须保留原有文案');
    ctx.resetOperationButton(textButton);
    assert.equal(textButton.innerHTML, '刷新');
  }

  console.log('用量事件局部更新、turn_done 按需统计、冷却定向配额刷新、抽屉/账号/PTY 单引擎刷新隔离、composer 只读缓存与共享图标反馈全部通过');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
