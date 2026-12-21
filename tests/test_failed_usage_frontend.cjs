'use strict';
// 直接拼接源码分片，验证失败会话不计账单及 usageCache 口径版本迁移；不依赖/修改构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge',
  '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board',
  '87_plugins_center', '90_events_init',
].map(name => `${name}.js`);
const source = "(() => {\n  'use strict';\n" + modules.map(name =>
  fs.readFileSync(path.join(root, 'static/src', name), 'utf8')).join('') + '})();\n';
const key = 'tailai:usage:v1';
const analytics = (days = 7) => ({days, totals: {total_tokens: 123, cost_usd: 0.66, turns: 3}, daily: []});
const snapshot = version => ({analytics: analytics(), quotas: [], cache_schema_version: version,
  analytics_by_days: {7: analytics(), 30: analytics(30)}});

function fixture(saved = null) {
  const store = new Map(saved == null ? [] : [[key, JSON.stringify(saved)]]);
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {id, hidden: true, style: {}, dataset: {}, innerHTML: '', textContent: '',
      classList: {toggle() {}, add() {}, remove() {}, contains() { return false; }},
      setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelector() { return null; },
      querySelectorAll() { return []; }, contains() { return false; }, focus() {}, appendChild() {}, insertBefore() {}, removeChild() {}, prepend() {}, append() {}, isConnected: true});
    return nodes.get(id);
  };
  const document = {hidden: false, visibilityState: 'visible', readyState: 'loading', documentElement: {dataset: {}},
    getElementById: node, createElement: () => node('created-' + nodes.size),
    querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {},
    head: {appendChild() {}}, body: node('body')};
  const ctx = {navigator: {}, window: {addEventListener() {}}, document, queueMicrotask: fn => fn(),
    localStorage: {getItem: name => store.get(name) ?? null, setItem: (name, value) => store.set(name, value),
      removeItem: name => store.delete(name)},
    sessionStorage: {getItem: () => null, setItem() {}}, setTimeout: () => 0, clearTimeout() {},
    requestAnimationFrame() {}, location: {protocol: 'http:', host: 'test.invalid'}, console};
  vm.runInNewContext(source.replace('  init();', `Object.assign(globalThis, {state, isFailedUsageStatus, isExcludedFailedUsage,
    persistUsageSnapshot, applyUsageSummary, resolveCachedUsageAnalytics, openContextBreakdownSheet,
    renderUsageAnalyticsPane, getTodayDateKeyCn, usageTimezoneOffsetLabel, findUsageAccountRowInDay,
    deriveUsageBreakdown, setOpenedSheet: fn => { openSheet = fn; }});`), ctx);
  return {ctx, store, node};
}

// 状态判断大小写不敏感，且只排除 error / failed；仅 0 消耗纯启动失败不计入用量。
{
  const {ctx} = fixture();
  for (const status of ['error', 'ERROR', ' Error ', 'failed', 'FAILED', ' Failed '])
    assert.equal(ctx.isFailedUsageStatus(status), true, status);
  for (const status of ['done', 'cancelled', 'interrupted', 'streaming', '', null, undefined])
    assert.equal(ctx.isFailedUsageStatus(status), false, String(status));
  assert.equal(ctx.isExcludedFailedUsage({status: 'error', input_tokens: 100}), false, '有 Token 的失败轮次照实计入');
  assert.equal(ctx.isExcludedFailedUsage({status: 'failed', output_tokens: 1}), false);
  assert.equal(ctx.isExcludedFailedUsage({status: 'ERROR', cost_usd: 0.01}), false, '有费用的失败轮次照实计入');
  assert.equal(ctx.isExcludedFailedUsage({status: 'failed', input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: 0}), true, '0 Token 且 0 费用纯启动失败排除');
  assert.equal(ctx.isExcludedFailedUsage({status: 'done', input_tokens: 0, output_tokens: 0, cost_usd: 0}), false, '非失败轮次保留');
}

// 无版本、低版本、错误版本均在模块加载时被丢弃，并清除持久化旧快照。
for (const version of [undefined, 0, 1, 3, '2']) {
  const saved = snapshot(2);
  if (version === undefined) delete saved.cache_schema_version;
  else saved.cache_schema_version = version;
  const {ctx, store} = fixture(saved);
  assert.equal(ctx.state.usageCache, null, '旧口径不得恢复：' + String(version));
  assert.equal(ctx.state.usageStale, true);
  assert.equal(store.has(key), false, '旧快照应被删除：' + String(version));
}

// 当前版本命中（含 analytics_by_days），写入时强制升级版本。
{
  const {ctx, store} = fixture(snapshot(2));
  assert.equal(ctx.state.usageCache.cache_schema_version, 2);
  assert.equal(ctx.state.usageAnalyticsStale, true, '恢复本地快照后统计脏标记必须保持为真');
  assert.equal(ctx.state.usageCache.analytics_by_days['30'].days, 30);
  const resolved = ctx.resolveCachedUsageAnalytics(ctx.state.usageCache, 30);
  assert.equal(resolved.exact, true);
  assert.equal(resolved.hit.days, 30);
  assert.match(ctx.renderUsageAnalyticsPane(ctx.state.usageCache), /7天汇总/);

  const fresh = {analytics: analytics(), quotas: []};
  ctx.applyUsageSummary(fresh, 0, 0);
  assert.equal(ctx.state.usageCache.cache_schema_version, 2);
  assert.equal(JSON.parse(store.get(key)).cache_schema_version, 2);
  assert.equal(ctx.state.usageStale, false);
  ctx.state.usageCache = {analytics: analytics(), quotas: []};
  ctx.persistUsageSnapshot();
  assert.equal(JSON.parse(store.get(key)).cache_schema_version, 2);
}

// 汇总合并不得把内存中残留的旧口径归档带入新快照。
{
  const {ctx} = fixture();
  ctx.state.usageCache = {...snapshot(1), analytics: analytics()};
  const next = {analytics: analytics(), quotas: []};
  ctx.applyUsageSummary(next, 0, 0);
  assert.equal(next.cache_schema_version, 2);
  assert.deepEqual(Object.keys(next.analytics_by_days), ['7']);
  assert.equal(ctx.resolveCachedUsageAnalytics(ctx.state.usageCache, 7).exact, true);
}

// quotas_only 预热只刷新配额，不得清除统计脏标记；首次打开面板仍会补拉 analytics。
{
  const {ctx} = fixture(snapshot(2));
  ctx.state.usageAnalyticsStale = false;
  ctx.state.usageStale = true;
  const quotaOnly = {quotas_only: true, quotas: [], cache_schema_version: 2};
  ctx.applyUsageSummary(quotaOnly, 0, 0);
  assert.equal(ctx.state.usageAnalyticsStale, true, 'quotas_only 响应不得清掉统计脏标记');
  assert.equal(ctx.state.usageStale, false);
  assert.equal(ctx.state.usageCache.analytics.days, 7, 'quotas_only 应保留已有统计快照');
  const fresh = {analytics: analytics(), quotas: []};
  ctx.applyUsageSummary(fresh, 0, 0);
  assert.equal(ctx.state.usageAnalyticsStale, false, '真正带回统计的响应应清除统计脏标记');
}

// 多账号日用量匹配：严禁 pool.length===1 把其他账号用量串号给当前账号。
{
  const {ctx} = fixture();
  ctx.state.accountQuotas = {};
  ctx.state.usageCache = {quotas: [{engine: 'agy', account_count: 2,
    accounts_quotas: [{account_id: 'acct-a'}, {account_id: 'acct-b'}]}], analytics: {days: 7, daily: [], totals: {}}};
  const multiDay = {by_account: [{engine: 'agy', account_id: 'acct-a', total_tokens: 99}]};
  assert.equal(ctx.findUsageAccountRowInDay(multiDay, 'agy', 'acct-b'), null, '多账号引擎不得把 A 的用量回退给 B');
  assert.equal(ctx.findUsageAccountRowInDay(multiDay, 'agy', 'acct-a').total_tokens, 99);
  assert.equal(ctx.findUsageAccountRowInDay(multiDay, 'agy', 'default'), null, '多账号引擎 default 不得串用具体账号记录');
  // 单账号引擎的未归属/默认记录允许 default 容错匹配。
  ctx.state.usageCache = {quotas: [], analytics: {days: 7, daily: [], totals: {}}};
  const untrackedDay = {by_account: [{engine: 'pi', account_id: '__untracked__', total_tokens: 12}]};
  assert.equal(ctx.findUsageAccountRowInDay(untrackedDay, 'pi', 'default').total_tokens, 12);
  const blankDay = {by_account: [{engine: 'pi', account_id: '', total_tokens: 8}]};
  assert.equal(ctx.findUsageAccountRowInDay(blankDay, 'pi', 'default').total_tokens, 8);
  const concreteDay = {by_account: [{engine: 'pi', account_id: 'acct-x', total_tokens: 7}]};
  assert.equal(ctx.findUsageAccountRowInDay(concreteDay, 'pi', 'default'), null, '单账号但已归属具体账号时 default 不得误匹配');
  assert.equal(ctx.findUsageAccountRowInDay(concreteDay, 'pi', 'acct-y'), null, '明确属于其他具体账号时严禁串号');
  assert.equal(ctx.findUsageAccountRowInDay(concreteDay, 'pi', 'acct-x').total_tokens, 7);
}

// 30 天快照派生 7 天：保留 reasoning_tokens 与 cost_known，且仅末日等于今日才计入 today_tokens。
{
  const {ctx} = fixture();
  const derived = ctx.deriveUsageBreakdown([
    {by_engine: [{engine: 'agy', tokens: 10, reasoning_tokens: 3, cost_usd: 0, cost_known: false, turns: 1, avg_ms: 0}]},
    {by_engine: [{engine: 'agy', tokens: 5, reasoning_tokens: 2, cost_usd: 0.1, cost_known: true, turns: 1, avg_ms: 0}]},
  ], 'by_engine', 'engine');
  assert.equal(derived[0].reasoning_tokens, 5, '派生汇总必须累计 reasoning_tokens');
  assert.equal(derived[0].cost_known, true, '存在已知费用项时必须保留 cost_known=true');
  const todayKey = ctx.getTodayDateKeyCn();
  const yesterdayKey = ctx.getTodayDateKeyCn(Date.now() - 86400000);
  const makeCache = lastDate => ({
    analytics: {days: 30, daily: Array.from({length: 7}, (_, i) => ({date: lastDate, tokens: i === 6 ? 42 : 0}))},
    quotas: [],
  });
  assert.equal(ctx.resolveCachedUsageAnalytics(makeCache(todayKey.slice(5)), 7).hit.totals.today_tokens, 42);
  assert.equal(ctx.resolveCachedUsageAnalytics(makeCache(yesterdayKey.slice(5)), 7).hit.totals.today_tokens, 0);
}

// 日期键与 UTC 偏移标签跟随 state.timezone，非法时安全回退东八区 UTC+8。
{
  const {ctx} = fixture();
  const fixed = Date.UTC(2026, 11, 21, 3, 0, 0);
  ctx.state.timezone = {name: 'Asia/Shanghai', offset_minutes: 480, label: '东八区'};
  assert.equal(ctx.getTodayDateKeyCn(fixed), '2026-12-21');
  assert.equal(ctx.usageTimezoneOffsetLabel(fixed), 'UTC+8');
  ctx.state.timezone = {name: 'America/New_York', offset_minutes: -300, label: '美东'};
  assert.equal(ctx.getTodayDateKeyCn(fixed), '2026-12-20');
  assert.equal(ctx.usageTimezoneOffsetLabel(fixed), 'UTC-5');
  ctx.state.timezone = {name: 'Invalid/Zone', offset_minutes: 123, label: '非法时区'};
  assert.equal(ctx.getTodayDateKeyCn(fixed), '2026-12-21');
  assert.equal(ctx.usageTimezoneOffsetLabel(fixed), 'UTC+8');
}

(async () => {
// 当前会话账单：done / cancelled / interrupted 与有有效消耗的 error / failed 照实计入，仅 0 消耗纯失败排除。
{
  const {ctx, node} = fixture();
  let opened = '';
  ctx.setOpenedSheet((_title, html) => { opened = html; });
  const message = (id, status, model, input, cached, output, cost) => ({id, role: 'assistant', status,
    engine: 'pi', model, content: '', input_tokens: input, cached_tokens: cached, output_tokens: output,
    cost_usd: cost, created_at: 1796600000 + id, duration_ms: 1000,
    stage_metrics: {input_tokens: input, cached_tokens: cached, output_tokens: output, cost_usd: cost,
      cost_known: true, exact_usage: true, pricing: {pricing_known: true, multiplier: 1,
        in_per_1m: 1, cache_per_1m: 0.1, out_per_1m: 2}}});
  ctx.state.messages = [
    {id: 1, role: 'user', content: '账单测试'},
    message(2, 'done', 'bill-done', 100, 10, 20, 0.11),
    message(3, 'cancelled', 'bill-cancelled', 200, 20, 40, 0.22),
    message(4, 'interrupted', 'bill-interrupted', 300, 30, 60, 0.33),
    message(5, 'error', 'bill-error', 900, 90, 900, 9.99),
    message(6, 'FAILED', 'bill-failed', 800, 80, 800, 8.88),
    message(7, 'Error', 'bill-error-upper', 700, 70, 700, 7.77),
    message(8, 'failed', 'bill-zero-failed', 0, 0, 0, 0),
    message(9, 'error', 'bill-zero-error', 0, 0, 0, 0),
  ];
  ctx.state.activeThreadId = 'thread';
  ctx.state.activeThread = null;
  ctx.state.modelPricing = {};
  ctx.state.modelMetadataOverrides = {};
  await ctx.openContextBreakdownSheet();
    assert.match(opened, /本会话费用（参考费率估算）[\s\S]*?≈ \$27\.30/);
    assert.match(opened, /bill-done/);
    assert.match(opened, /bill-cancelled/);
    assert.match(opened, /bill-interrupted/);
    assert.match(opened, /bill-error/);
    assert.match(opened, /bill-failed/);
    assert.match(opened, /bill-error-upper/);
    for (const zero of ['bill-zero-failed', 'bill-zero-error'])
      assert.equal(opened.includes(zero), false, '0 消耗纯失败混入账单：' + zero);
    const turns = opened.split('逐轮阶段明细')[1];
    assert.equal((turns.match(/class="bill-no"/g) || []).length, 6, '逐轮明细保留六轮有效消耗');
    assert.match(turns, /#1[\s\S]*bill-done/);
    assert.match(turns, /#2[\s\S]*bill-cancelled/);
    assert.match(turns, /#3[\s\S]*bill-interrupted/);
    assert.match(turns, /#4[\s\S]*bill-error/);
    assert.match(turns, /#5[\s\S]*bill-failed/);
    assert.match(turns, /#6[\s\S]*bill-error-upper/);
    assert.equal(turns.includes('#7'), false);
  }

// 当前会话账单：有有效消耗的子代理（含失败态）进入主/子拆分与子代理模型账单，仅 0 消耗纯失败排除。
{
  const {ctx, node} = fixture();
  let opened = '';
  ctx.setOpenedSheet((_title, html) => { opened = html; });
  const message = (id, status, model, input, cached, output, cost, subagent_runs) => ({id, role: 'assistant', status,
    engine: 'pi', model, content: '', input_tokens: input, cached_tokens: cached, output_tokens: output,
    cost_usd: cost, created_at: 1796600000 + id, duration_ms: 1000,
    stage_metrics: {input_tokens: input, cached_tokens: cached, output_tokens: output, cost_usd: cost,
      cost_known: true, exact_usage: true, pricing: {pricing_known: true, multiplier: 1,
        in_per_1m: 1, cache_per_1m: 0.1, out_per_1m: 2}},
    subagent_runs});
  ctx.state.messages = [
    {id: 11, role: 'user', content: '子代理账单测试'},
    message(12, 'done', 'bill-main', 100, 10, 20, 0.11, [
      {status: 'done', harness: 'pi', model: 'bill-sub-ok', input_tokens: 200, cached_tokens: 20, output_tokens: 40, cost_usd: 0.05},
      {status: 'failed', harness: 'pi', model: 'bill-sub-failed', input_tokens: 900, cached_tokens: 90, output_tokens: 900, cost_usd: 9.99},
      {status: 'ERROR', harness: 'pi', model: 'bill-sub-error', input_tokens: 800, cached_tokens: 80, output_tokens: 800, cost_usd: 8.88},
      {status: 'failed', harness: 'pi', model: 'bill-sub-zero-failed', input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: 0},
      {status: 'error', harness: 'pi', model: 'bill-sub-zero-error', input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: 0},
    ]),
  ];
  ctx.state.activeThreadId = 'thread';
  ctx.state.activeThread = null;
  ctx.state.modelPricing = {};
  ctx.state.modelMetadataOverrides = {};
  await ctx.openContextBreakdownSheet();
  assert.match(opened, /class="session-token-split-bar/);
  assert.match(opened, /class="tok-badge is-main"><b>主模型<\/b> 120 tok<\/span>/);
  assert.match(opened, /class="tok-badge is-sub"><b>子代理<\/b> 3\.6k tok · 3 次<\/span>/);
  assert.match(opened, /合计 3\.8k tok/);
  assert.match(opened, /按模型分类计费账单（主模型）/);
  assert.match(opened, /子代理按模型计费账单/);
  assert.match(opened, /bill-sub-ok/);
  assert.match(opened, /bill-sub-failed/);
  assert.match(opened, /bill-sub-error/);
  assert.match(opened, /≈ \$19\.03/);
  assert.match(opened, /<small class="bill-turn-sub">子代理\(3\) \+3\.6k<\/small>/);
  for (const zero of ['bill-sub-zero-failed', 'bill-sub-zero-error'])
    assert.equal(opened.includes(zero), false, '0 消耗失败子代理混入账单：' + zero);
  assert.equal((opened.match(/class="bill-no"/g) || []).length, 1, '逐轮明细仅保留一轮');
  const turns = opened.split('逐轮阶段明细')[1];
  assert.match(turns, /<td class="bill-model"><strong data-no="#1">bill-main<\/strong>[^]*?<small class="bill-turn-sub">子代理\(3\) \+3\.6k<\/small><\/td>/);
}
})().then(() => {
  console.log('失败用量前端单测通过：状态过滤、当前会话账单、usageCache v2 迁移与命中');
}).catch(error => { console.error(error); process.exitCode = 1; });
