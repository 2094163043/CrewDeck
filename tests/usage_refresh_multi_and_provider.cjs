'use strict';
// 用量页刷新回归：多账号 AGY 顶部刷新 / 单卡查询写回、单账号契约、自定义渠道余额覆盖与按钮委托。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
// 与 scripts/build_app_js.mjs 的固定模块清单保持一致。
const SRC_FILES = [
  '00_state_markdown.js', '10_shell_threads.js', '20_messages_modes.js', '30_usage_analytics.js',
  '40_settings_history.js', '50_live_sessions.js', '60_composer_commands.js', '70_pty_bootstrap.js',
  '80_cowork_preview_board.js', '81_cowork_mcp_cli_cron.js', '82_native_client_bridge.js',
  '83_im_channels.js', '84_ux_palette_undo.js', '85_diff_annotations.js', '86_multi_chat_board.js',
  '90_events_init.js',
];

function loadSource() {
  if (!process.argv.includes('--from-src')) {
    return fs.readFileSync(path.join(ROOT, 'static', 'app.js'), 'utf8');
  }
  // 未构建产物时按构建脚本顺序在内存拼接，保证验证的是源码最新改动。
  const parts = SRC_FILES.map(name => fs.readFileSync(path.join(ROOT, 'static', 'src', name), 'utf8'));
  return "(() => {\n  'use strict';\n" + parts.join('') + '})();\n';
}

const SOURCE = loadSource();
const NOW = Date.UTC(2026, 11, 9, 4, 0, 0) / 1000;
const OLD_TS = NOW;
const NEW_TS = NOW + 60;

function makeNode(id) {
  const attrs = {};
  return {
    id,
    hidden: false,
    disabled: false,
    open: false,
    value: '',
    innerHTML: '',
    outerHTML: '',
    textContent: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return attrs[name]; },
    removeAttribute(name) { delete attrs[name]; },
    hasAttribute(name) { return Object.hasOwn(attrs, name); },
    toggleAttribute(name, force) {
      const next = force === undefined ? !Object.hasOwn(attrs, name) : Boolean(force);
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
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  };
}

function createFixture({ withEvents = false } = {}) {
  const nodes = new Map();
  const pending = [];
  const store = new Map();
  const bodyListeners = {};
  const documentListeners = {};
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  node('sheetTitle').textContent = 'Usage';
  // bindEvents 初始化响应式选模浮层时会取输入岛，补一个可测量节点避免空引用。
  const composerIsland = makeNode('composer-island');
  node('mainStage').querySelector = selector => selector === '.composer-island' ? composerIsland : null;

  const document = {
    hidden: false,
    visibilityState: 'visible',
    getElementById: node,
    createElement: id => makeNode(id || 'created'),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn); },
    removeEventListener() {},
    documentElement: Object.assign(makeNode('html'), { dataset: {} }),
  };
  document.body = makeNode('body');
  document.body.addEventListener = (type, fn) => { (bodyListeners[type] ||= []).push(fn); };

  const ctx = {
    console,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: {},
    queueMicrotask: () => {},
    window: {
      addEventListener() {},
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {}, removeEventListener() {} }),
    },
    document,
    location: { protocol: 'http:', host: 'test.invalid', hash: '' },
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    WebSocket: class {},
    XMLSerializer: class { serializeToString() { return ''; } },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  };
  ctx.request = (url, opts = {}) => new Promise((resolve, reject) => {
    const entry = { url, opts };
    entry.resolve = value => { entry.settled = true; resolve(value); };
    entry.reject = error => { entry.settled = true; reject(error); };
    pending.push(entry);
  });

  const epilogue = `
    apiFetch = request;
    openSheet = (title, html) => { $('sheetBody').innerHTML = html; };
    state.uiPrefs.drawer_open = false;
    ${withEvents ? 'bindEvents();' : ''}
    Object.assign(globalThis, {state, openUsageSheet, queryAgyQuota, refreshUsageView, clearUsageSnapshot,
      applyUsageSummary, renderQuotaCard, renderMultiAccountQuotaSublist, usageProviderSnapshot});
  `;
  vm.runInNewContext(SOURCE.replace('  init();', epilogue), ctx);
  return { ctx, state: ctx.state, nodes, node, pending, store, bodyListeners, documentListeners };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

function agyAccount(id, label, active, usedPct, updatedAt = OLD_TS) {
  return {
    engine: 'agy',
    account_id: id,
    account_label: label,
    is_active: active,
    logged_in: true,
    plan: active ? 'Ultra' : 'Pro',
    display_mode: 'windows',
    windows: [{ window: '5h', label: 'Gemini · 5 小时', used_pct: usedPct, reset_at: NOW + 3600 }],
    forecasts: [{ window: '5h', est_limit_tokens: 100000, est_remaining_tokens: 50000 }],
    updated_at: updatedAt,
  };
}

function summaryWithAgy(card, extra = {}) {
  return { cache_schema_version: 2, analytics: { days: 7 }, quotas: [card], custom_providers: [], ...extra };
}

function prepareMultiAgy(fixture) {
  const { state } = fixture;
  const cardAccounts = [
    agyAccount('agy-main', '主号', true, 10, OLD_TS),
    agyAccount('agy-5x', '5x', false, 20, OLD_TS),
  ];
  state.engineAccounts = {
    agy: { active: 'agy-main', items: [{ id: 'agy-main', name: '主号' }, { id: 'agy-5x', name: '5x' }] },
  };
  state.accountQuotas = {
    agy: { accounts: cardAccounts.map(item => ({ ...item, windows: item.windows.map(win => ({ ...win })) })), ts: 1, revision: 0 },
  };
  const card = {
    engine: 'agy',
    logged_in: true,
    account_count: 2,
    active_account_id: 'agy-main',
    accounts_quotas: cardAccounts,
    windows: [],
    plan: 'Ultra',
    updated_at: OLD_TS,
  };
  state.usageCache = summaryWithAgy(card);
  state.usageTab = 'quotas';
  state.usageStale = false;
  return { card, cardAccounts };
}

(async () => {
  // 场景 1：多账号 AGY 顶部刷新并发拉起汇总与逐账号 POST 查询，且汇总不被账号刷新阻塞。
  {
    const fixture = createFixture();
    const { ctx, state, node, pending } = fixture;
    const { cardAccounts } = prepareMultiAgy(fixture);

    const refresh = ctx.refreshUsageView(true, true, true);
    assert.equal(pending.length, 3, '多账号刷新应同时触发汇总与两个账号的独立查询');
    const agyReqs = pending.filter(row => row.url === '/api/usage/agy/quota-query');
    const summaryReq = pending.find(row => row.url.startsWith('/api/usage/summary'));
    assert.equal(agyReqs.length, 2, '每个已登录 AGY 账号应各发起一次查询');
    assert.ok(summaryReq && /days=7&force_quota=true/.test(summaryReq.url), '缺少强制额度汇总请求');
    assert.deepEqual(agyReqs.map(row => JSON.parse(row.opts.body).account), ['agy-main', 'agy-5x']);
    for (const row of agyReqs) {
      assert.equal(row.opts.method, 'POST', 'AGY 账号查询应使用 POST');
      assert.equal(row.opts.silent, true, '账号强刷应静默执行');
      assert.equal(row.opts.timeoutMs, 22000, 'AGY 查询应使用 22 秒超时');
    }
    assert.equal(pending.some(row => row.url.startsWith('/api/engine-accounts/agy/quotas')), false,
      '账号身份完整时不应再调用 AGY 批量刷新接口');

    const summaryAccounts = [
      agyAccount('agy-main', '主号', true, 33, OLD_TS + 10),
      agyAccount('agy-5x', '5x', false, 44, OLD_TS + 10),
    ];
    summaryReq.resolve(summaryWithAgy({
      ...state.usageCache.quotas[0],
      accounts_quotas: summaryAccounts,
      updated_at: OLD_TS + 10,
    }));
    assert.equal(await refresh, true, '汇总应正常完成');
    assert.ok(agyReqs.every(row => row.settled === undefined), '账号强刷未完成时顶部刷新不得被阻塞');
    assert.match(node('refreshUsageBtn').outerHTML, /✓ 刷新完成/);
    assert.doesNotMatch(node('refreshUsageBtn').outerHTML, /disabled|aria-busy/);

    // 非活跃账号先返回时只更新自己，活跃账号仍在途且保留旧值。
    const inactiveResult = agyAccount('agy-5x', '5x', false, 66, NEW_TS);
    agyReqs[1].resolve({ok: true, quota: inactiveResult});
    await tick();
    assert.equal(state.accountQuotas.agy.accounts[0].windows[0].used_pct, 33, '慢号在途时活跃号应保留汇总值');
    assert.equal(state.accountQuotas.agy.accounts[1].windows[0].used_pct, 66, '先返回的非活跃号未更新');
    assert.match(node('sheetBody').innerHTML, /67%/, '活跃账号汇总后的剩余额度应保留');
    assert.match(node('sheetBody').innerHTML, /34%/, '先返回账号的新剩余额度应立即显示');

    const refreshedAccounts = [
      agyAccount('agy-main', '主号', true, 78, NEW_TS),
      inactiveResult,
    ];
    agyReqs[0].resolve({ok: true, quota: refreshedAccounts[0]});
    await tick();
    const card = state.usageCache.quotas[0];
    assert.equal(card.accounts_quotas.length, 2, '卡头应保留两个账号');
    assert.equal(card.accounts_quotas[0].windows[0].used_pct, 78, '活跃账号额度未更新');
    assert.equal(card.accounts_quotas[1].windows[0].used_pct, 66, '非活跃账号额度未更新');
    assert.equal(state.accountQuotas.agy.accounts[0].windows[0].used_pct, 78, '账号缓存活跃号未更新');
    assert.equal(state.accountQuotas.agy.accounts[1].windows[0].used_pct, 66, '账号缓存非活跃号未更新');
    const html = node('sheetBody').innerHTML;
    assert.match(html, /主号/, '多账号列表缺少主号');
    assert.match(html, /5x/, '多账号列表缺少 5x');
    assert.match(html, /22%/, '主号剩余额度未刷新（78% 已用）');
    assert.match(html, /34%/, '5x 剩余额度未刷新（66% 已用）');
    assert.equal(cardAccounts.length, 2);
  }

  // 场景 2：多账号 AGY 单独点「查询配额」，活跃账号立即更新，非活跃账号保留原值。
  {
    const fixture = createFixture();
    const { ctx, state, node, pending } = fixture;
    prepareMultiAgy(fixture);
    const revisionBefore = state.accountQuotas.agy.revision;

    const query = ctx.queryAgyQuota();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].url, '/api/usage/agy/quota-query');
    assert.equal(pending[0].opts.method, 'POST');
    pending[0].resolve({
      ok: true,
      queried_model: 'gemini-3-pro',
      quota: {
        engine: 'agy',
        logged_in: true,
        plan: 'Ultra',
        windows: [{ window: '5h', label: 'Gemini · 5 小时', used_pct: 72, reset_at: NOW + 3600 }],
        updated_at: NEW_TS,
        forecasts: [{ window: '5h', est_limit_tokens: 120000, est_remaining_tokens: 60000 }],
      },
    });
    assert.equal(await query, true);

    const card = state.usageCache.quotas[0];
    assert.equal(card.windows[0].used_pct, 72, '卡头窗口未更新');
    assert.equal(card.queried_model, 'gemini-3-pro', '卡头查询模型未更新');
    const active = card.accounts_quotas.find(item => item.account_id === 'agy-main');
    assert.equal(active.windows[0].used_pct, 72, '多账号缓存活跃号未更新');
    assert.equal(active.updated_at, NEW_TS, '活跃号更新时间未同步');
    assert.equal(active.queried_model, 'gemini-3-pro', '活跃号查询模型未同步');
    assert.equal(active.account_id, 'agy-main', '活跃号 account_id 被覆盖');
    assert.equal(active.account_label, '主号', '活跃号 account_label 被覆盖');
    assert.equal(active.is_active, true, '活跃号 is_active 被覆盖');
    const inactive = card.accounts_quotas.find(item => item.account_id === 'agy-5x');
    assert.equal(inactive.windows[0].used_pct, 20, '非活跃号不应被单卡结果覆盖');
    assert.equal(state.accountQuotas.agy.accounts.find(item => item.account_id === 'agy-main').windows[0].used_pct, 72);
    assert.equal(state.accountQuotas.agy.accounts.find(item => item.account_id === 'agy-5x').windows[0].used_pct, 20);
    assert.ok(state.accountQuotas.agy.revision > revisionBefore, '账号缓存版本号未递增');
    assert.match(node('sheetBody').innerHTML, /28%/, '活跃号剩余额度未立即重绘');
    assert.match(node('sheetBody').innerHTML, /80%/, '非活跃号原额度应保留');
  }

  // 场景 3：单账号 AGY 顶部刷新保持原契约，仍走单卡 POST 查询。
  {
    const fixture = createFixture();
    const { ctx, state, pending } = fixture;
    state.usageCache = summaryWithAgy({
      engine: 'agy',
      logged_in: true,
      account_count: 1,
      windows: [],
      plan: 'Ultra',
      updated_at: OLD_TS,
    });
    state.usageTab = 'quotas';
    state.usageStale = false;

    const refresh = ctx.refreshUsageView(true, true, true);
    const post = pending.find(row => row.url === '/api/usage/agy/quota-query');
    const summary = pending.find(row => row.url.startsWith('/api/usage/summary'));
    assert.ok(post && post.opts.method === 'POST', '单账号 AGY 应走单卡查询');
    assert.ok(summary && /force_quota=true/.test(summary.url), '单账号也应请求汇总');
    assert.equal(pending.some(row => row.url.startsWith('/api/engine-accounts/agy/quotas')), false, '单账号不应触发全部账号强刷');
    post.resolve({ ok: true, quota: { engine: 'agy', logged_in: true, windows: [{ window: '5h', used_pct: 42 }], updated_at: NEW_TS } });
    summary.resolve(summaryWithAgy({
      engine: 'agy', logged_in: true, account_count: 1,
      windows: [{ window: '5h', used_pct: 42 }], updated_at: NEW_TS,
    }));
    assert.equal(await refresh, true);
    assert.equal(state.usageCache.quotas[0].windows[0].used_pct, 42);
  }

  // 场景 4：自定义渠道旧实时余额被汇总新余额覆盖，DOM 展示新值。
  {
    const fixture = createFixture();
    const { ctx, state, node, pending } = fixture;
    const provider = {
      id: 'custom_demo',
      name: '演示渠道',
      has_key: true,
      budget: { today_cost_usd: 0, total_cost_usd: 0, today_tokens: 0, total_tokens: 0 },
      remote_quota: {
        ok: true, total: 5000, remaining: 4800, total_text: '$5,000.00',
        remaining_text: '$4,800.00', used_text: '$200.00', remaining_pct: 96, updated_at: OLD_TS,
      },
    };
    state.customProviders = [provider];
    state.usageCache = { cache_schema_version: 2, analytics: { days: 7 }, quotas: [], custom_providers: [provider] };
    state.providerQuotaLive = {
      custom_demo: {
        ok: true, total: 5000, remaining: 4800, total_text: '$5,000.00',
        remaining_text: '$4,800.00', used_text: '$200.00', remaining_pct: 96, updated_at: OLD_TS,
      },
    };
    state.usageTab = 'quotas';
    state.usageStale = false;

    const refresh = ctx.refreshUsageView(true, true, true);
    const summary = pending.find(row => row.url.startsWith('/api/usage/summary'));
    assert.ok(summary, '缺少汇总请求');
    const freshProvider = {
      ...provider,
      remote_quota: {
        ok: true, total: 5000, remaining: 4737.13, total_text: '$5,000.00',
        remaining_text: '$4,737.13', used_text: '$262.87', remaining_pct: 94.74, updated_at: NEW_TS,
      },
    };
    summary.resolve({ analytics: { days: 7 }, quotas: [], custom_providers: [freshProvider] });
    assert.equal(await refresh, true);
    assert.equal(state.providerQuotaLive.custom_demo.remaining, 4737.13, '实时余额缓存未同步为新值');
    assert.equal(state.providerQuotaLive.custom_demo.updated_at, NEW_TS);
    assert.match(node('sheetBody').innerHTML, /\$4,737\.13/, 'DOM 未展示服务端最新余额');
    assert.doesNotMatch(node('sheetBody').innerHTML, /\$4,800\.00/, 'DOM 不应停留在旧余额');

    // 服务端时间戳更旧时不得回退本地更新的余额。
    ctx.applyUsageSummary({
      analytics: { days: 7 }, quotas: [],
      custom_providers: [{ ...provider, remote_quota: { ...provider.remote_quota, remaining: 4800, updated_at: OLD_TS } }],
    }, 0, 0);
    assert.equal(state.providerQuotaLive.custom_demo.remaining, 4737.13, '旧时间戳不应覆盖本地新余额');
  }

  // 场景 5：点击 #refreshUsageBtn 内部子节点仍通过 closest 命中并触发强刷。
  {
    const fixture = createFixture({ withEvents: true });
    const { state, pending, bodyListeners } = fixture;
    state.usageTab = 'quotas';
    state.usageCache = summaryWithAgy({
      engine: 'agy', logged_in: false, account_count: 1, windows: [], updated_at: OLD_TS,
    });
    state.usageStale = false;
    const handler = bodyListeners.click?.at(-1);
    assert.equal(typeof handler, 'function', '未注册 body click 处理器');
    const button = { id: 'refreshUsageBtn', disabled: false };
    const target = {
      id: 'refreshUsageBtn-icon',
      dataset: {},
      form: null,
      open: false,
      matches: () => false,
      closest: selector => selector === '#refreshUsageBtn' ? button : null,
    };
    const click = handler({ target, preventDefault() {}, ctrlKey: false, metaKey: false, shiftKey: false });
    const summary = pending.find(row => row.url.startsWith('/api/usage/summary'));
    assert.ok(summary && /days=7&force_quota=true/.test(summary.url), '点击按钮内部节点未触发强刷');
    summary.resolve(summaryWithAgy({
      engine: 'agy', logged_in: false, account_count: 1, windows: [], updated_at: NEW_TS,
    }));
    await click;
  }

  console.log('多账号 AGY 顶部刷新、单卡写回、单账号契约、渠道余额覆盖与按钮内部点击委托全部通过');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
