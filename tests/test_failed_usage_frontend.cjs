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
  vm.runInNewContext(source.replace('  init();', `Object.assign(globalThis, {state, isFailedUsageStatus,
    persistUsageSnapshot, applyUsageSummary, resolveCachedUsageAnalytics, openContextBreakdownSheet,
    renderUsageAnalyticsPane, setOpenedSheet: fn => { openSheet = fn; }});`), ctx);
  return {ctx, store, node};
}

// 状态判断大小写不敏感，且只排除 error / failed。
{
  const {ctx} = fixture();
  for (const status of ['error', 'ERROR', ' Error ', 'failed', 'FAILED', ' Failed '])
    assert.equal(ctx.isFailedUsageStatus(status), true, status);
  for (const status of ['done', 'cancelled', 'interrupted', 'streaming', '', null, undefined])
    assert.equal(ctx.isFailedUsageStatus(status), false, String(status));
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

(async () => {
// 当前会话账单：done / cancelled / interrupted 计入，error / failed（含大小写）全部排除。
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
  ];
  ctx.state.activeThreadId = 'thread';
  ctx.state.activeThread = null;
  ctx.state.modelPricing = {};
  ctx.state.modelMetadataOverrides = {};
  await ctx.openContextBreakdownSheet();
    assert.match(opened, /本会话费用（参考费率估算）[\s\S]*?≈ \$0\.66/);
    assert.match(opened, /bill-done/);
    assert.match(opened, /bill-cancelled/);
    assert.match(opened, /bill-interrupted/);
    for (const failed of ['bill-error', 'bill-failed', 'bill-error-upper', '$9.99', '$8.88', '$7.77'])
      assert.equal(opened.includes(failed), false, '失败记录混入账单：' + failed);
    const turns = opened.split('逐轮阶段明细')[1];
    assert.equal((turns.match(/class="bill-no"/g) || []).length, 3, '逐轮明细仅保留三轮');
    assert.match(turns, /#1[\s\S]*bill-done/);
    assert.match(turns, /#2[\s\S]*bill-cancelled/);
    assert.match(turns, /#3[\s\S]*bill-interrupted/);
    assert.equal(turns.includes('#4'), false);
  }

// 当前会话账单：有效子代理进入主/子拆分与子代理模型账单，失败子代理（含大小写）全部排除。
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
    ]),
  ];
  ctx.state.activeThreadId = 'thread';
  ctx.state.activeThread = null;
  ctx.state.modelPricing = {};
  ctx.state.modelMetadataOverrides = {};
  await ctx.openContextBreakdownSheet();
  assert.match(opened, /class="session-token-split-bar/);
  assert.match(opened, /class="tok-badge is-main"><b>主模型<\/b> 120 tok<\/span>/);
  assert.match(opened, /class="tok-badge is-sub"><b>子代理<\/b> 240 tok · 1 次<\/span>/);
  assert.match(opened, /合计 360 tok/);
  assert.match(opened, /按模型分类计费账单（主模型）/);
  assert.match(opened, /子代理按模型计费账单/);
  assert.match(opened, /bill-sub-ok/);
  assert.match(opened, /≈ \$0\.16/);
  assert.match(opened, /<small class="bill-turn-sub">子代理\(1\) \+240<\/small>/);
  for (const failed of ['bill-sub-failed', 'bill-sub-error', '$9.99', '$8.88'])
    assert.equal(opened.includes(failed), false, '失败子代理混入账单：' + failed);
  assert.equal((opened.match(/class="bill-no"/g) || []).length, 1, '逐轮明细仅保留一轮');
  const turns = opened.split('逐轮阶段明细')[1];
  assert.match(turns, /<td class="bill-model"><strong data-no="#1">bill-main<\/strong>[^]*?<small class="bill-turn-sub">子代理\(1\) \+240<\/small><\/td>/);
}
})().then(() => {
  console.log('失败用量前端单测通过：状态过滤、当前会话账单、usageCache v2 迁移与命中');
}).catch(error => { console.error(error); process.exitCode = 1; });
