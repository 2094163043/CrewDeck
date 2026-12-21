'use strict';
// 用量统计跨天/同日漂移缓存新鲜度前端单测：直接拼接 static/src 源码，不依赖构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const sourceModules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge',
  '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board',
  '87_plugins_center', '90_events_init',
].map(name => `${name}.js`);
const source = "(() => {\n  'use strict';\n" + sourceModules.map(name =>
  fs.readFileSync(path.join(root, 'static/src', name), 'utf8')).join('') + '})();\n';
const key = 'tailai:usage:v1';

function makeNode(id = '') {
  const attrs = {};
  return {
    id, hidden: false, disabled: false, open: false, value: '', innerHTML: '', outerHTML: '', textContent: '',
    dataset: {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } },
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return attrs[name]; },
    removeAttribute(name) { delete attrs[name]; },
    hasAttribute(name) { return Object.hasOwn(attrs, name); },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, replaceChildren() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, contains() { return false; },
    matches() { return false; }, focus() {}, blur() {}, click() {}, scrollIntoView() {},
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  };
}

function createFixture({preloadStorage = null} = {}) {
  const nodes = {};
  const ids = ['sheetBody', 'sheetOverlay', 'sheetTitle', 'refreshUsageBtn', 'toggleDrawerBtn', 'drawerDiff',
    'overviewDrawer', 'drawerShade', 'appShell', 'drawerPin', 'taskCount', 'drawerTasks', 'drawerProgress',
    'quotaCount', 'drawerRefresh', 'drawerQuotas'];
  for (const id of ids) nodes[id] = makeNode(id);
  nodes.sheetTitle.textContent = '用量与配额';
  nodes.sheetOverlay.hidden = true;
  const pending = [];
  const store = new Map(preloadStorage ? Object.entries(preloadStorage) : []);
  const request = (url, opts = {}) => new Promise((resolve, reject) => {
    const entry = { url, opts };
    entry.resolve = value => { entry.settled = true; resolve(value); };
    entry.reject = error => { entry.settled = true; reject(error); };
    pending.push(entry);
  });
  const document = {
    hidden: false, visibilityState: 'visible',
    getElementById: id => nodes[id] || (nodes[id] = makeNode(id)),
    createElement: id => makeNode(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    documentElement: Object.assign(makeNode('html'), { dataset: {} }),
    body: makeNode('body'),
  };
  const windowObj = {
    innerWidth: 1440, innerHeight: 900,
    addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {}, removeEventListener() {} }),
  };
  const ctx = {
    console, innerWidth: 1440, innerHeight: 900, navigator: {}, queueMicrotask: fn => fn(),
    window: windowObj, document, location: { protocol: 'http:', host: 'test.invalid', hash: '' },
    localStorage: {
      getItem: name => store.get(name) ?? null,
      setItem: (name, value) => store.set(name, String(value)),
      removeItem: name => store.delete(name),
    },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    WebSocket: class {}, XMLSerializer: class { serializeToString() { return ''; } },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    request,
  };
  const epilogue = `
    apiFetch = request;
    openSheet = (title, html) => { $('sheetTitle').textContent = title; $('sheetBody').innerHTML = html; $('sheetOverlay').hidden = false; };
    queryEngineQuota = async () => true;
    queryAgyQuota = async () => true;
    loadEngineAccountQuotas = async () => true;
    Object.assign(globalThis, {
      state, mergeUsageAnalyticsByDays, resolveCachedUsageAnalytics, isUsageAnalyticsStaleDay,
      isUsageAnalyticsCompatible, usageAnalyticsDateKey, parseUsageRevision, compareUsageRevision,
      resolveUsageTodayTokens, resolveUsageEngineTodayTokens, usageAnalyticsSignature,
      openUsageSheet, changeUsageDays, applyUsageSummary, persistUsageSnapshot,
      getTodayDateKeyCn, shiftUsageDateKeyCn, normalizeUsageDayKey, prefetchUsageAnalyticsDays,
      scheduleUsageDaysPrefetch, invalidateUsageSnapshot, clearUsageSnapshot,
      refreshUsageAnalyticsOnly, refreshUsageView, applyQuotaCardUpdate
    });
  `;
  vm.runInNewContext(source.replace('  init();', epilogue), ctx);
  return { ctx, nodes, pending, store };
}

function shiftDateKey(todayKey, delta) {
  const [y, m, d] = todayKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function makeDay(dateKey, { tokens, turns, cost, agyTokens, agyTurns, agyCost, accounts }) {
  return {
    date: dateKey,
    tokens,
    total_tokens: tokens,
    input_tokens: Math.round(tokens * 0.7),
    cached_tokens: Math.round(tokens * 0.2),
    output_tokens: Math.round(tokens * 0.3),
    cost_usd: cost,
    turns,
    by_engine: [{ engine: 'agy', tokens: agyTokens, total_tokens: agyTokens, turns: agyTurns, cost_usd: agyCost, avg_ms: 100 }],
    by_model: [{ engine: 'agy', model: 'gemini-2.5-pro', tokens: agyTokens, total_tokens: agyTokens, turns: agyTurns, cost_usd: agyCost }],
    by_account: accounts,
  };
}

// 构造新鲜窗口：仅最近 7 天有消耗，前 23 天为 0，保证 30 天与派生 7 天的周期总计完全一致。
function buildFreshAnalytics(ctx, days, todayKey, revision, dateKey = todayKey) {
  const daily = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = shiftDateKey(todayKey, -offset);
    const isToday = offset === 0;
    const recent = offset < 7;
    if (!recent) {
      daily.push(makeDay(date, { tokens: 0, turns: 0, cost: 0, agyTokens: 0, agyTurns: 0, agyCost: 0, accounts: [] }));
      continue;
    }
    const tokens = isToday ? 5000 : 1000 + (7 - offset) * 100;
    const turns = isToday ? 12 : 3;
    const cost = isToday ? 1.25 : 0.25;
    const agyTokens = isToday ? 3200 : 600;
    const agyTurns = isToday ? 8 : 2;
    const agyCost = isToday ? 0.8 : 0.15;
    const accounts = isToday
      ? [
          { engine: 'agy', account_id: 'agy-1', total_tokens: agyTokens, turns: agyTurns, cost_usd: agyCost },
          { engine: 'workbuddy', account_id: 'wb-1', total_tokens: tokens - agyTokens, turns: turns - agyTurns, cost_usd: cost - agyCost },
        ]
      : [{ engine: 'agy', account_id: 'agy-1', total_tokens: agyTokens, turns: agyTurns, cost_usd: agyCost }];
    daily.push(makeDay(date, { tokens, turns, cost, agyTokens, agyTurns, agyCost, accounts }));
  }
  const sum = field => daily.reduce((total, day) => total + Number(day[field] || 0), 0);
  const sumAgy = field => daily.reduce((total, day) => total + Number(day.by_engine[0]?.[field] || 0), 0);
  const last = daily.at(-1);
  const lastAgy = last.by_engine[0];
  return {
    days,
    daily,
    totals: {
      tokens: sum('tokens'),
      total_tokens: sum('tokens'),
      today_tokens: last.tokens,
      input_tokens: sum('input_tokens'),
      cached_tokens: sum('cached_tokens'),
      output_tokens: sum('output_tokens'),
      cost_usd: Number(sum('cost_usd').toFixed(6)),
      turns: sum('turns'),
      cache_hit_pct: 28.6,
    },
    by_engine: [{
      engine: 'agy',
      tokens: sumAgy('tokens'),
      turns: sumAgy('turns'),
      cost_usd: Number(sumAgy('cost_usd').toFixed(6)),
      today_tokens: lastAgy.tokens,
      today_turns: lastAgy.turns,
      today_cost_usd: lastAgy.cost_usd,
    }],
    by_model: [],
    all_time_by_engine: {},
    date_key: dateKey,
    revision,
  };
}

// 旧格式跨天快照：无 date_key/revision，daily 末日为 3 天前，今日口径是 799960000。
function buildOldCrossDay7(todayKey, endOffset = 3) {
  const end = shiftDateKey(todayKey, -endOffset);
  const daily = Array.from({ length: 7 }, (_, i) => {
    const dateKey = shiftDateKey(end, i - 6);
    const tokens = i === 6 ? 799960000 : 10;
    return {
      date: dateKey.slice(5),
      tokens,
      total_tokens: tokens,
      input_tokens: Math.round(tokens * 0.7),
      cached_tokens: Math.round(tokens * 0.2),
      output_tokens: Math.round(tokens * 0.3),
      cost_usd: 0.1,
      turns: 1,
      by_engine: [{ engine: 'agy', tokens, turns: 1, cost_usd: 0.1 }],
      by_model: [],
      by_account: [],
    };
  });
  return {
    days: 7,
    totals: { today_tokens: 799960000, total_tokens: 799960060, cost_usd: 0.7, turns: 7 },
    daily,
    by_engine: [{ engine: 'agy', tokens: 799960060, today_tokens: 799960000, turns: 7, cost_usd: 0.7 }],
    by_model: [],
    all_time_by_engine: {},
  };
}

function assertTodayConsistent(ctx, derived, fresh30, todayKey) {
  const agyDay = fresh30.daily.at(-1).by_engine.find(row => row.engine === 'agy');
  const agyRow = derived.by_engine.find(row => row.engine === 'agy');
  assert.equal(derived.days, 7);
  assert.equal(derived.totals.today_tokens, fresh30.totals.today_tokens, '派生 7 天今日总消耗必须与 30 天一致');
  assert.equal(derived.totals.cost_usd, fresh30.totals.cost_usd, '派生 7 天估算费用必须与 30 天一致');
  assert.equal(derived.totals.turns, fresh30.totals.turns, '派生 7 天轮数必须与 30 天一致');
  assert.equal(derived.daily.length, 7);
  assert.equal(derived.daily.at(-1).by_account.length, 2, '派生必须保留末日 by_account 活跃账号');
  assert.equal(derived.date_key, todayKey, '派生结果必须继承 date_key');
  assert.equal(derived.revision, fresh30.revision, '派生结果必须继承 revision');
  assert.ok(agyRow, '派生结果必须包含 agy 汇总');
  assert.equal(agyRow.today_tokens, agyDay.tokens, '派生 agy today_tokens 必须精确等于末日桶');
  assert.equal(agyRow.today_turns, agyDay.turns, '派生 agy today_turns 必须精确等于末日桶');
  assert.equal(agyRow.today_cost_usd, agyDay.cost_usd, '派生 agy today_cost_usd 必须精确等于末日桶');
  assert.equal(ctx.resolveUsageTodayTokens({ analytics: derived }, todayKey),
    ctx.resolveUsageTodayTokens({ analytics: fresh30 }, todayKey), '派生视图今日总消耗口径一致');
  assert.equal(ctx.resolveUsageEngineTodayTokens({ analytics: derived }, 'agy', [], todayKey),
    ctx.resolveUsageEngineTodayTokens({ analytics: fresh30 }, 'agy', [], todayKey), '派生视图 agy 今日消耗口径一致');
}

(async () => {
  // 场景 1：旧格式跨天 7 天快照收到新鲜 30 天快照后自动淘汰，切 7 天从新鲜 30 天无损派生。
  {
    const { ctx, pending, store } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const old7 = buildOldCrossDay7(todayKey, 3);
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '3:7');
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '3:7');
    assert.equal(ctx.isUsageAnalyticsStaleDay(old7, todayKey), true, '旧格式跨天快照必须判为过期');
    assert.equal(ctx.isUsageAnalyticsStaleDay({ days: 7 }, todayKey), false, '精简占位不得误判过期');
    ctx.state.usageCache = {
      cache_schema_version: 2, analytics: old7, usage: old7,
      analytics_by_days: { 7: old7 }, quotas: [], custom_providers: [],
    };
    ctx.state.usageDays = 7;
    ctx.applyUsageSummary({ analytics: fresh30, usage: fresh30, quotas: [], cache_schema_version: 2 }, 0, 0);
    ctx.state.usageDays = 30;
    assert.ok(!ctx.state.usageCache.analytics_by_days['7'], '旧格式跨天 7 天档必须被自动淘汰');
    assert.ok(!JSON.stringify(store.get(key) || '').includes('799960000'), '过期旧档不得写入 localStorage');
    const switching = ctx.changeUsageDays(7);
    assert.equal(pending.length, 1, '切换 7 天仍必须发出轻量统计请求');
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1&include_cycles=0');
    const derived = ctx.state.usageCache.analytics;
    assert.notEqual(derived, old7, '不得复用已淘汰的旧 7 天档');
    assertTodayConsistent(ctx, derived, fresh30, todayKey);
    pending[0].resolve({ days: 7, analytics: fresh7, usage: fresh7, analytics_only: true });
    assert.equal(await switching, true);
  }

  // 场景 2：同日漂移（revision 递增与无 revision 末日桶漂移）旧 7 天档均不命中 exact，切窗从最新 30 天派生并刷新。
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '5:9');
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '5:9');
    const oldRev7 = { ...fresh7, revision: '5:8' };
    assert.equal(ctx.isUsageAnalyticsCompatible(oldRev7, fresh30, todayKey), false, 'revision 更旧必须不兼容');
    const cache = {
      cache_schema_version: 2, analytics: fresh30, usage: fresh30,
      analytics_by_days: { 7: oldRev7, 30: fresh30 }, quotas: [], custom_providers: [],
    };
    const resolved = ctx.resolveCachedUsageAnalytics(cache, 7);
    assert.equal(resolved.exact, false, 'revision 递增的旧 7 天档不得命中 exact');
    assert.notEqual(resolved.hit, oldRev7, '不得返回旧 revision 归档');
    assert.equal(resolved.hit.revision, '5:9', '必须从最新 30 天派生并继承新 revision');
    ctx.state.usageCache = cache;
    ctx.state.usageDays = 30;
    const switching = ctx.changeUsageDays(7);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1&include_cycles=0');
    assert.notEqual(ctx.state.usageCache.analytics, oldRev7, '切窗不得采用 revision 漂移旧档');
    assert.equal(ctx.state.usageCache.analytics.revision, '5:9');
    pending[0].resolve({ days: 7, analytics: fresh7, usage: fresh7, analytics_only: true });
    assert.equal(await switching, true);
  }
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '');
    delete fresh30.revision;
    for (const field of ['tokens', 'turns', 'cost_usd']) {
      const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '');
      delete fresh7.revision;
      const drifted = JSON.parse(JSON.stringify(fresh7));
      drifted.daily.at(-1)[field] = field === 'tokens' ? 999999 : field === 'turns' ? 999 : 99.99;
      assert.equal(ctx.isUsageAnalyticsCompatible(drifted, fresh30, todayKey), false, `无 revision 同日 ${field} 漂移必须不兼容`);
      const cache = {
        cache_schema_version: 2, analytics: fresh30, usage: fresh30,
        analytics_by_days: { 7: drifted, 30: fresh30 }, quotas: [], custom_providers: [],
      };
      const resolved = ctx.resolveCachedUsageAnalytics(cache, 7);
      assert.equal(resolved.exact, false, `无 revision 同日 ${field} 漂移旧档不得命中 exact`);
      assert.notEqual(resolved.hit, drifted);
      assert.equal(resolved.hit.daily.at(-1)[field], fresh30.daily.at(-1)[field], `派生末日桶 ${field} 必须来自最新 30 天`);
    }
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '');
    delete fresh7.revision;
    const drifted = JSON.parse(JSON.stringify(fresh7));
    drifted.daily.at(-1).tokens = 999999;
    ctx.state.usageCache = {
      cache_schema_version: 2, analytics: fresh30, usage: fresh30,
      analytics_by_days: { 7: drifted, 30: fresh30 }, quotas: [], custom_providers: [],
    };
    ctx.state.usageDays = 30;
    const switching = ctx.changeUsageDays(7);
    assert.equal(pending.length, 1, '无 revision 漂移切窗必须刷新');
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1&include_cycles=0');
    assert.notEqual(ctx.state.usageCache.analytics, drifted);
    assert.equal(ctx.state.usageCache.analytics.daily.at(-1).tokens, fresh30.daily.at(-1).tokens);
    pending[0].resolve({ days: 7, analytics: fresh7, usage: fresh7, analytics_only: true });
    assert.equal(await switching, true);
  }

  // 场景 3：纯旧格式跨天快照今日口径归零，openUsageSheet 主动触发刷新。
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const oldYesterday = buildOldCrossDay7(todayKey, 1);
    oldYesterday.by_engine[0].today_tokens = 444444;
    assert.equal(ctx.isUsageAnalyticsStaleDay(oldYesterday, todayKey), true, '无 date_key/revision 但 daily 末日为昨天必须判过期');
    ctx.state.usageCache = {
      cache_schema_version: 2, analytics: oldYesterday, usage: oldYesterday,
      analytics_by_days: { 7: oldYesterday }, quotas: [], custom_providers: [],
    };
    ctx.state.usageDays = 7;
    ctx.state.usageTab = 'analytics';
    ctx.state.usageStale = false;
    ctx.state.usageAnalyticsStale = false;
    assert.equal(ctx.resolveUsageTodayTokens(ctx.state.usageCache, todayKey), 0, '跨天旧档有 daily 缺今日桶时今日总消耗必须为 0');
    assert.equal(ctx.resolveUsageEngineTodayTokens(ctx.state.usageCache, 'agy', [], todayKey), 0, '跨天旧档缺今日桶时引擎今日消耗必须为 0');
    assert.equal(ctx.resolveUsageTodayTokens({ analytics: { days: 7, totals: { today_tokens: 77 }, daily: [] } }, todayKey), 77,
      'daily 为空时仍允许 totals 兜底');
    const opening = ctx.openUsageSheet(false, 'analytics');
    assert.equal(pending.length, 1, '打开弹窗发现跨天缓存必须主动触发刷新');
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1');
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '9:1');
    pending[0].resolve({ days: 7, analytics: fresh7, usage: fresh7, analytics_only: true });
    await opening;
    await new Promise(resolve => setImmediate(resolve));
  }

  // 场景 4：同日同 revision 新鲜缓存正常命中 exact: true，切换不退化。
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '8:12');
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '8:12');
    const cache = {
      cache_schema_version: 2, analytics: fresh30, usage: fresh30,
      analytics_by_days: { 7: fresh7, 30: fresh30 }, quotas: [], custom_providers: [],
    };
    assert.equal(ctx.parseUsageRevision('8:12').join(','), '8,12');
    assert.equal(ctx.parseUsageRevision('bad'), null);
    assert.equal(ctx.compareUsageRevision('8:12', '8:11'), 1);
    const resolved = ctx.resolveCachedUsageAnalytics(cache, 7);
    assert.equal(resolved.exact, true, '同日同 revision 新鲜归档应命中 exact');
    assert.equal(resolved.hit, fresh7, '应直接返回归档对象，不重新派生');
    const currentResolved = ctx.resolveCachedUsageAnalytics({
      cache_schema_version: 2, analytics: fresh7, usage: fresh7, quotas: [],
    }, 7);
    assert.equal(currentResolved.exact, true, '当前主窗口同档应命中 exact');
    assert.equal(currentResolved.hit, fresh7);
    ctx.state.usageCache = cache;
    ctx.state.usageDays = 30;
    const switching = ctx.changeUsageDays(7);
    assert.equal(ctx.state.usageCache.analytics, fresh7, '0ms 切换必须直接采用命中的新鲜归档');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1&include_cycles=0');
    pending[0].resolve({ days: 7, analytics: fresh7, usage: fresh7, analytics_only: true });
    assert.equal(await switching, true);
  }

  // 场景 4b：无更宽窗口时，同日另一档旧 revision 归档仅作乐观首帧兜底，exact:false 且仍触发刷新。
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '18:2');
    const oldRev30 = {...buildFreshAnalytics(ctx, 30, todayKey, '18:1')};
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '18:2');
    const cache = {
      cache_schema_version: 2, analytics: fresh7, usage: fresh7,
      analytics_by_days: { 7: fresh7, 30: oldRev30 }, quotas: [], custom_providers: [],
    };
    const resolved = ctx.resolveCachedUsageAnalytics(cache, 30);
    assert.equal(resolved.exact, false, '无更宽窗口时旧 revision 归档不得命中 exact');
    assert.equal(resolved.hit, oldRev30, '同日旧 revision 归档应作为乐观首帧兜底');
    ctx.state.usageCache = cache;
    ctx.state.usageDays = 7;
    const switching = ctx.changeUsageDays(30);
    assert.equal(pending.length, 1, '乐观兜底后仍必须发后台刷新请求');
    assert.equal(pending[0].url, '/api/usage/summary?days=30&analytics_only=1&include_cycles=0');
    assert.equal(ctx.state.usageCache.analytics, oldRev30, '0ms 首帧应采用同日旧归档兜底');
    pending[0].resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    assert.equal(await switching, true);
    assert.equal(ctx.state.usageCache.analytics.revision, '18:2', '后台新 revision 响应必须覆盖旧归档');
  }

  // 场景 5：切换 30 天在途时全局序号自增、软失效与硬清空均不得静默丢弃 30 天结果。
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '12:1');
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '12:1');
    ctx.state.usageTab = 'analytics';
    ctx.state.usageDays = 7;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: fresh7, usage: fresh7, quotas: [], custom_providers: [] };
    const switching = ctx.changeUsageDays(30);
    assert.equal(pending.length, 1);
    ++ctx.state.usageReqSeq;
    pending[0].resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    assert.equal(await switching, true, '全局 usageReqSeq 自增不得丢弃在途 30 天切换');
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
    assert.equal(ctx.state.usageCache.analytics.totals.total_tokens, fresh30.totals.total_tokens);
  }
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '12:2');
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '12:2');
    ctx.state.usageTab = 'analytics';
    ctx.state.usageDays = 7;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: fresh7, usage: fresh7, quotas: [], custom_providers: [] };
    const switching = ctx.changeUsageDays(30);
    ctx.invalidateUsageSnapshot({ refresh: false });
    pending[0].resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    assert.equal(await switching, true, '软失效不得丢弃在途 30 天切换');
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
  }
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '12:3');
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '12:3');
    ctx.state.usageTab = 'analytics';
    ctx.state.usageDays = 7;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: fresh7, usage: fresh7, quotas: [], custom_providers: [] };
    const switching = ctx.changeUsageDays(30);
    ctx.clearUsageSnapshot();
    assert.equal(ctx.state.usageCache, null, '硬失效应清空缓存');
    pending[0].resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 2, '缓存被清空后应自动补拉目标窗口统计');
    assert.equal(pending[1].url, '/api/usage/summary?days=30&analytics_only=1');
    pending[1].resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    assert.equal(await switching, true, '缓存清空自愈后 30 天切换应成功');
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
  }

  // 场景 6：快速连续点击两次 30 天且最新请求失败时，回滚基准必须是 7 天。
  {
    const { ctx, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '13:1');
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '13:1');
    ctx.state.usageDays = 7;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: fresh7, usage: fresh7, quotas: [], custom_providers: [] };
    const first = ctx.changeUsageDays(30);
    const firstRequest = pending[0];
    const second = ctx.changeUsageDays(30);
    const secondRequest = pending[1];
    secondRequest.reject(new Error('模拟网络失败'));
    assert.equal(await second, false);
    assert.equal(ctx.state.usageDays, 7, '连续点击 30 天失败后必须回滚到 7 天');
    assert.equal(ctx.state.usageCache.analytics.days, 7);
    assert.equal(ctx.state.usageCache.analytics.totals.total_tokens, fresh7.totals.total_tokens);
    firstRequest.resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    assert.equal(await first, false, '被取代的旧切换结果应被忽略');
    assert.equal(ctx.state.usageDays, 7);
    assert.equal(ctx.state.usageCache.analytics.days, 7);
  }

  // 场景 7：analytics_by_days 错档对象不得命中，localStorage 恢复 selected_days 与归档一致。
  {
    const { ctx } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '14:1');
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '14:1');
    const wrong30 = ctx.resolveCachedUsageAnalytics({
      cache_schema_version: 2, analytics: fresh7, usage: fresh7,
      analytics_by_days: { 30: fresh7 }, quotas: [], custom_providers: [],
    }, 30);
    assert.equal(wrong30.exact, false, 'days=7 对象错放在 30 档不得命中 exact');
    assert.equal(wrong30.hit, null, '错档对象不得被当作 30 天统计');
    const wrong7 = ctx.resolveCachedUsageAnalytics({
      cache_schema_version: 2, analytics: fresh30, usage: fresh30,
      analytics_by_days: { 7: fresh30 }, quotas: [], custom_providers: [],
    }, 7);
    assert.equal(wrong7.exact, false, 'days=30 对象错放在 7 档不得命中 exact');
    assert.equal(wrong7.hit.days, 7, '错档时必须从宽窗口派生正确 7 天统计');
    assert.notEqual(wrong7.hit, fresh30);
  }
  {
    const todayKey = (() => {
      const { ctx } = createFixture();
      return ctx.getTodayDateKeyCn();
    })();
    const fresh7 = buildFreshAnalytics({}, 7, todayKey, '15:1');
    const fresh30 = buildFreshAnalytics({}, 30, todayKey, '15:1');
    const saved = {
      cache_schema_version: 2, analytics: fresh7, usage: fresh7,
      analytics_by_days: { 7: fresh7, 30: fresh30 },
      quotas: [], custom_providers: [], selected_days: 30,
    };
    const { ctx, store } = createFixture({ preloadStorage: { [key]: JSON.stringify(saved) } });
    assert.equal(ctx.state.usageDays, 30, '恢复时应采用 selected_days=30');
    assert.equal(ctx.state.usageCache.analytics, ctx.state.usageCache.usage, '恢复后 analytics 与 usage 应同源');
    assert.equal(ctx.state.usageCache.analytics.days, 30, '恢复后主统计应对齐 analytics_by_days[30]');
    assert.equal(ctx.state.usageCache.analytics.totals.total_tokens, fresh30.totals.total_tokens);
    ctx.persistUsageSnapshot();
    const persisted = JSON.parse(store.get(key));
    assert.equal(persisted.selected_days, 30, '持久化必须写入 selected_days');
    assert.ok(persisted.analytics_by_days['30']);
    assert.equal(Object.prototype.hasOwnProperty.call(persisted, 'usage'), false, '落盘 JSON 应省略重复的顶层 usage 副本');
    const restored = createFixture({ preloadStorage: { [key]: JSON.stringify(persisted) } });
    assert.equal(restored.ctx.state.usageCache.usage, restored.ctx.state.usageCache.analytics, '恢复后 usage 与 analytics 必须保持同引用');
  }

  // 场景 8：quotas_only 继承统计的新鲜度判定与可见弹窗跨窗自动补拉对齐。
  {
    const { ctx } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '16:1');
    ctx.state.usageDays = 30;
    ctx.state.usageAnalyticsStale = false;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: fresh30, usage: fresh30, quotas: [], custom_providers: [] };
    ctx.applyUsageSummary({ cache_schema_version: 2, quotas_only: true, analytics: null, usage: null, quotas: [], custom_providers: [] }, 0, 0);
    assert.equal(ctx.state.usageAnalyticsStale, false, '同日同档且原本新鲜的统计被 quotas_only 继承后应保持新鲜');
  }
  {
    const { ctx } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const old7 = buildOldCrossDay7(todayKey, 2);
    ctx.state.usageDays = 7;
    ctx.state.usageAnalyticsStale = false;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: old7, usage: old7, quotas: [], custom_providers: [] };
    ctx.applyUsageSummary({ cache_schema_version: 2, quotas_only: true, analytics: null, usage: null, quotas: [], custom_providers: [] }, 0, 0);
    assert.equal(ctx.state.usageAnalyticsStale, true, '跨天旧统计被 quotas_only 继承后必须标脏');
  }
  {
    const { ctx, nodes, pending } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const fresh7 = buildFreshAnalytics(ctx, 7, todayKey, '17:1');
    const fresh30 = buildFreshAnalytics(ctx, 30, todayKey, '17:1');
    nodes.sheetTitle.textContent = '用量与配额';
    nodes.sheetOverlay.hidden = false;
    ctx.state.usageTab = 'analytics';
    ctx.state.usageDays = 30;
    ctx.state.usageAnalyticsStale = false;
    ctx.state.usageCache = { cache_schema_version: 2, analytics: fresh7, usage: fresh7, quotas: [], custom_providers: [] };
    ctx.applyUsageSummary({ cache_schema_version: 2, quotas_only: true, analytics: null, usage: null, quotas: [], custom_providers: [] }, 0, 0);
    assert.equal(ctx.state.usageCache.analytics, ctx.state.usageCache.usage, 'quotas_only 不得破坏统计别名');
    assert.equal(ctx.state.usageCache.analytics.days, 7, 'quotas_only 不得伪造 30 天统计');
    assert.equal(pending.length, 1, '弹窗可见且缓存窗口不一致时应自动补拉 analytics_only');
    assert.equal(pending[0].url, '/api/usage/summary?days=30&analytics_only=1');
    pending[0].resolve({ days: 30, analytics: fresh30, usage: fresh30, analytics_only: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.state.usageCache.analytics.days, 30);
    assert.equal(ctx.state.usageAnalyticsStale, false);
  }

  console.log('用量天数切换与重开弹窗缓存新鲜度通过：跨天旧档淘汰、同日漂移拦截、无损派生今日口径一致、旧快照今日归零并强刷');
})().catch(error => { console.error(error); process.exitCode = 1; });
