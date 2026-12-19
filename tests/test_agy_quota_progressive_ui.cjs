'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const shellSource = fs.readFileSync(path.join(root, 'static/src/10_shell_threads.js'), 'utf8');
const usageSource = fs.readFileSync(path.join(root, 'static/src/30_usage_analytics.js'), 'utf8');

// 按稳定注释边界截取真实源码，避免依赖已构建的 static/app.js。
function block(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `无法截取源码块：${start}`);
  return source.slice(from, to);
}

const apiFetchCode = block(shellSource, '  async function apiFetch(', '\n  // 推送环境检测');
const queryCode = block(usageSource, '  function queryEngineQuota(', '\n  // 兼容旧调用与旧测试：AGY 入口');
const syncCode = block(usageSource, '  function syncEngineAccountQuota(', '\n  // 兼容旧调用与旧测试：AGY 专属入口');
const refreshCode = block(usageSource, '  async function refreshUsageView(', '\n  // 首屏空闲静默预热');
const flightCode = block(usageSource, '  function engineQuotaQueryKey(', '\n  let agyRevision');
const applyCode = block(usageSource, '  function applyUsageSummary(', '\n  function redrawEngineQuota');
const mergeCardCode = block(usageSource, '  function mergeAccountQuotaCard(', '\n  // 多账号列表');
const mergeAnalyticsCode = block(usageSource, '  function mergeUsageAnalyticsByDays(', '\n  // 汇总每日明细');
const selectedModelCode = block(usageSource, '  function selectedAgyQueryModel()', '\n  function queriedModelBadge');
const redrawCode = block(usageSource, '  function redrawEngineQuota()', '\n  // 只提交符合后端契约');

function response(data) {
  return {status: 200, ok: true, headers: {get: () => null}, json: async () => data};
}

function apiHarness(fetchImpl) {
  const timers = new Map();
  const cleared = [];
  const toasts = [];
  let timerId = 0;
  const context = {
    AbortController,
    setTimeout(fn, ms) {
      const id = ++timerId;
      timers.set(id, {fn, ms});
      return id;
    },
    clearTimeout(id) {
      cleared.push(id);
      timers.delete(id);
    },
    fetch: fetchImpl,
    requestFeedback: () => () => {},
    openLockScreen: () => {},
    showToast: message => toasts.push(message),
    state: {},
  };
  vm.runInNewContext(`${apiFetchCode}\nglobalThis.apiFetch = apiFetch;`, context);
  return {context, timers, cleared, toasts};
}

function testApiFetchTimeout() {
  return (async () => {
    let requestSignal;
    const harness = apiHarness((url, opts) => {
      requestSignal = opts.signal;
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, {once: true});
      });
    });
    const pending = harness.context.apiFetch('/api/usage/agy/quota-query', {
      method: 'POST',
      silent: true,
      timeoutMs: 22000,
      timeoutMessage: 'Antigravity 配额查询超时，请稍后重试',
    }).catch(error => error);
    assert.equal(requestSignal.aborted, false);
    assert.equal(harness.timers.size, 1);
    assert.equal([...harness.timers.values()][0].ms, 22000);
    [...harness.timers.values()][0].fn();
    const error = await pending;
    assert.equal(error.message, 'Antigravity 配额查询超时，请稍后重试');
    assert.equal(error.code, 'TIMEOUT');
    assert.equal(requestSignal.aborted, true);
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.cleared.length, 1);
    assert.deepEqual(harness.toasts, []);

    const loud = apiHarness((url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const abortError = new Error('aborted');
        abortError.name = 'AbortError';
        reject(abortError);
      }, {once: true});
    }));
    const loudPending = loud.context.apiFetch('/api/test', {timeoutMs: 5}).catch(error => error);
    [...loud.timers.values()][0].fn();
    assert.equal((await loudPending).code, 'TIMEOUT');
    assert.deepEqual(loud.toasts, ['请求超时，请稍后重试']);
  })();
}

function testApiFetchCleanupAndExternalSignal() {
  return (async () => {
    const listeners = new Set();
    const external = {
      aborted: false,
      addEventListener(type, listener) { if (type === 'abort') listeners.add(listener); },
      removeEventListener(type, listener) { if (type === 'abort') listeners.delete(listener); },
    };
    let receivedSignal;
    const normal = apiHarness((url, opts) => {
      receivedSignal = opts.signal;
      return Promise.resolve(response({ok: true}));
    });
    assert.deepEqual(await normal.context.apiFetch('/api/test', {
      timeoutMs: 1000,
      signal: external,
    }), {ok: true});
    assert.equal(normal.timers.size, 0);
    assert.equal(normal.cleared.length, 1);
    assert.equal(listeners.size, 0);
    assert.equal(receivedSignal.aborted, false);

    const cancelled = apiHarness((url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, {once: true});
    }));
    const cancelPending = cancelled.context.apiFetch('/api/test', {timeoutMs: 1000, signal: external})
      .catch(error => error);
    external.aborted = true;
    for (const listener of [...listeners]) listener();
    const cancelError = await cancelPending;
    assert.equal(cancelError.name, 'AbortError');
    assert.equal(cancelError.code, undefined);
    assert.equal(cancelled.timers.size, 0);
    assert.equal(listeners.size, 0);

    let added = 0;
    const alreadyAborted = {
      aborted: true,
      addEventListener() { added++; },
      removeEventListener() {},
    };
    const early = apiHarness((url, opts) => {
      assert.equal(opts.signal.aborted, true);
      const error = new Error('aborted');
      error.name = 'AbortError';
      return Promise.reject(error);
    });
    const earlyError = await early.context.apiFetch('/api/test', {
      timeoutMs: 1000,
      signal: alreadyAborted,
    }).catch(error => error);
    assert.equal(earlyError.name, 'AbortError');
    assert.equal(earlyError.code, undefined);
    assert.equal(added, 0);
    assert.equal(early.timers.size, 0);

    const legacySignal = new AbortController();
    const legacy = apiHarness((url, opts) => {
      assert.equal(opts.signal, legacySignal.signal);
      return Promise.resolve(response({ok: true}));
    });
    assert.deepEqual(await legacy.context.apiFetch('/api/stream', {signal: legacySignal.signal}), {ok: true});
    assert.equal(legacy.timers.size, 0);
    assert.equal(legacy.cleared.length, 0);
  })();
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

function row(account_id, is_active, plan) {
  return {
    account_id,
    account_label: account_id,
    is_active,
    logged_in: true,
    plan,
    windows: [{window: '5h', used_pct: account_id === 'fast' ? 20 : 40}],
  };
}

function usageHarness({apiFetch, fallback} = {}) {
  const calls = [];
  const saved = [];
  const draws = [];
  const state = {
    usageDays: 7,
    usageTab: 'quotas',
    usageStale: true,
    usageReqSeq: 1,
    selectedEngine: 'agy',
    selectedModel: '',
    uiPrefs: {},
    engineAccounts: {agy: {active: 'fast', items: [
      {id: 'fast', logged_in: true},
      {id: 'slow', logged_in: true},
    ]}},
    accountQuotas: {agy: {accounts: [row('fast', true, '快号缓存旧'), row('slow', false, '慢号缓存旧')]}},
    usageCache: {
      cache_schema_version: 2,
      analytics: {days: 7},
      quotas: [{
        engine: 'agy',
        logged_in: true,
        account_count: 2,
        active_account_id: 'fast',
        accounts_quotas: [row('fast', true, '快号卡片旧'), row('slow', false, '慢号卡片旧')],
      }],
    },
  };
  const context = {
    state,
    console,
    engineGroup: engine => context.state.engineAccounts?.[engine] || {active: '', items: []},
    apiFetch: apiFetch || ((url, opts) => {
      calls.push({url, opts});
      return Promise.resolve({ok: true, quota: row('fast', true, '默认新')});
    }),
    loadEngineAccountQuotas: fallback || (() => Promise.resolve(true)),
    cleanEngineTitle: engine => engine,
    showToast: () => {},
    refreshOverview: () => {},
    syncProviderQuotaLive: () => {},
    isCurrentUsageCacheSnapshot: cache => cache?.cache_schema_version === 2,
    usageVisible: () => false,
    usageBody: () => null,
    escapeHtml: value => String(value),
    beginUsageFeedback: seq => ({seq, phase: 'busy'}),
    finishUsageFeedback: () => {},
    redrawUsageView: () => {
      const api = context.__api;
      draws.push({
        fastQuerying: api?.isEngineQuotaQuerying('agy', 'fast'),
        slowQuerying: api?.isEngineQuotaQuerying('agy', 'slow'),
        rows: JSON.parse(JSON.stringify(context.state.accountQuotas.agy.accounts)),
      });
    },
  };
  const declarations = `
    const USAGE_CACHE_SCHEMA_VERSION = 2;
    const engineQuotaQueryFlights = new Map();
    let agyQuery = null;
    let agyRevision = 0;
    let usageIdentity = 1;
    let usageAnalyticsSeq = 0;
    let accountQuotaRevision = 0;
    let usageLoad = null;
    let usageSummaryCheckedAt = 0;
    let usageFeedback = null;
    let providerBudgetRevision = 0;
    const agyCard = data => data?.quotas?.find(q => q.engine === 'agy');
    function persistUsageSnapshot() {
      globalThis.__saved.push(JSON.parse(JSON.stringify(state.usageCache)));
    }
  `;
  vm.runInNewContext(declarations + [
    flightCode,
    selectedModelCode,
    syncCode,
    queryCode,
    mergeCardCode,
    mergeAnalyticsCode,
    applyCode,
    redrawCode,
    refreshCode,
    'globalThis.__api = {queryEngineQuota, refreshUsageView, isEngineQuotaQuerying, engineQuotaQueryFlights};',
  ].join('\n'), context);
  context.__saved = saved;
  // 首次执行 persist 前就需要可写数组，因此提前挂载后再暴露查询入口。
  context.__saved = saved;
  return {context, api: context.__api, calls, saved, draws};
}

async function testProgressiveAccounts() {
  const summary = deferred();
  const accountRequests = new Map();
  const calls = [];
  const harness = usageHarness({
    apiFetch(url, opts) {
      calls.push({url, opts});
      if (url.startsWith('/api/usage/summary')) return summary.promise;
      const account = JSON.parse(opts.body).account;
      const pending = deferred();
      accountRequests.set(account, pending);
      return pending.promise;
    },
  });
  const refresh = harness.api.refreshUsageView(true, true, true);
  assert.deepEqual(calls.map(call => call.url), [
    '/api/usage/agy/quota-query',
    '/api/usage/agy/quota-query',
    '/api/usage/summary?days=7&force_quota=true&quotas_only=1&stream_multi=1',
  ]);
  assert.deepEqual(calls.slice(0, 2).map(call => JSON.parse(call.opts.body).account), ['fast', 'slow']);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.timeoutMs, 22000);
  assert.equal(calls[0].opts.timeoutMessage, 'Antigravity 配额查询超时，请稍后重试');
  assert.equal(harness.api.isEngineQuotaQuerying('agy', 'fast'), true);
  assert.equal(harness.api.isEngineQuotaQuerying('agy', 'slow'), true);

  // 同一账号重复触发仍复用单飞，不额外发请求。
  const sameFlight = harness.api.queryEngineQuota('agy', {account: 'fast'});
  assert.equal(calls.length, 3);

  accountRequests.get('fast').resolve({ok: true, quota: {
    account_id: 'fast',
    plan: '快号最新',
    windows: [{window: '5h', used_pct: 7}],
  }});
  await sameFlight;
  await Promise.resolve();
  assert.equal(harness.context.state.usageCache.quotas[0].accounts_quotas[0].plan, '快号最新');
  assert.equal(harness.context.state.accountQuotas.agy.accounts[0].plan, '快号最新');
  assert.equal(harness.context.state.accountQuotas.agy.accounts[1].plan, '慢号缓存旧');
  assert.equal(harness.saved.at(-1).quotas[0].accounts_quotas[0].plan, '快号最新');
  assert.equal(harness.draws.at(-1).fastQuerying, false);
  assert.equal(harness.draws.at(-1).slowQuerying, true);
  assert.equal(harness.draws.at(-1).rows[0].plan, '快号最新');

  // 汇总稍后返回旧额度时，不得覆盖已经先完成的快号。
  summary.resolve({
    cache_schema_version: 2,
    analytics: {days: 7},
    quotas: [{
      engine: 'agy',
      logged_in: true,
      account_count: 2,
      active_account_id: 'fast',
      accounts_quotas: [row('fast', true, '快号汇总旧'), row('slow', false, '慢号汇总旧')],
    }],
  });
  assert.equal(await refresh, true);
  assert.equal(harness.context.state.usageCache.quotas[0].accounts_quotas[0].plan, '快号最新');

  const timeoutError = new Error('Antigravity 配额查询超时，请稍后重试');
  timeoutError.code = 'TIMEOUT';
  accountRequests.get('slow').reject(timeoutError);
  await new Promise(resolve => setImmediate(resolve));
  const accounts = harness.context.state.accountQuotas.agy.accounts;
  assert.equal(accounts[0].plan, '快号最新');
  assert.equal(accounts[0].error, undefined);
  assert.equal(accounts[1].error, 'Antigravity 配额查询超时，请稍后重试');
  assert.equal(accounts[1].stale, true);
  assert.equal(harness.context.state.usageCache.quotas[0].accounts_quotas[0].plan, '快号最新');
  assert.equal(harness.api.engineQuotaQueryFlights.size, 0);
  assert.equal(harness.api.isEngineQuotaQuerying('agy', 'fast'), false);
  assert.equal(harness.api.isEngineQuotaQuerying('agy', 'slow'), false);
  assert.equal(harness.draws.at(-1).fastQuerying, false);
  assert.equal(harness.draws.at(-1).slowQuerying, false);
}

async function testFallbackWithoutAccountIds() {
  const calls = [];
  const fallbackCalls = [];
  const harness = usageHarness({
    apiFetch(url, opts) {
      calls.push({url, opts});
      return Promise.resolve({cache_schema_version: 2, analytics: {days: 7}, quotas: []});
    },
    fallback(...args) {
      fallbackCalls.push(args);
      return Promise.resolve(true);
    },
  });
  // 多账号但账号行没有可确认的已登录身份，必须走原批量接口兜底。
  harness.context.state.usageCache.quotas[0].accounts_quotas = [
    {account_id: 'fast', logged_in: false},
    {account_id: 'slow', logged_in: false},
  ];
  harness.context.state.accountQuotas.agy.accounts = [
    {account_id: 'fast', logged_in: false},
    {account_id: 'slow', logged_in: false},
  ];
  harness.context.state.engineAccounts.agy.items = [{id: 'fast'}, {id: 'slow'}];
  assert.equal(await harness.api.refreshUsageView(true, true, true), true);
  assert.deepEqual(fallbackCalls, [['agy', true, false]]);
  assert.equal(calls.some(call => call.url === '/api/usage/agy/quota-query'), false);
}

async function testOtherEngineTimeout() {
  const calls = [];
  const harness = usageHarness({
    apiFetch(url, opts) {
      calls.push({url, opts});
      return Promise.resolve({ok: true, quota: {plan: '默认新'}});
    },
  });
  assert.equal(await harness.api.queryEngineQuota('claude', {account: 'fast'}), true);
  assert.equal(calls[0].opts.timeoutMs, 25000);
  assert.equal(calls[0].opts.timeoutMessage, '配额查询超时，请稍后重试');
}

(async () => {
  await testApiFetchTimeout();
  await testApiFetchCleanupAndExternalSignal();
  await testProgressiveAccounts();
  await testFallbackWithoutAccountIds();
  await testOtherEngineTimeout();
  console.log('Antigravity 渐进刷新与请求超时测试通过');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
