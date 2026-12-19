'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../static/src/30_usage_analytics.js'), 'utf8');
const css = fs.readFileSync(require.resolve('../static/app.css'), 'utf8');
new vm.Script(source);

// 直接加载额度卡片渲染函数，避免依赖尚未收口的公共构建产物。
const start = source.indexOf('  const budgetFields =');
const end = source.indexOf('  function renderProviderBudgets(', start);
assert.ok(start >= 0 && end > start, '应能定位远端额度与渠道卡片渲染函数');
const ctx = {
  state: {budgetEditingId: ''},
  positive: value => Number(value) > 0 ? Number(value) : 0,
  parseQuotaNum: value => {
    if (value == null || String(value).trim() === '') return null;
    const n = Number(String(value).replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  },
  iconForEngine: () => 'API',
  fmtTokens: value => String(value || 0),
  budgetCost: value => '$' + Number(value).toFixed(2),
  budgetLimit: value => '$' + Number(value).toFixed(2),
  usageMoney: (value, format = value => '$' + Number(value || 0).toFixed(2)) => format(value),
  formatQuotaUpdatedAt: value => value ? `更新 ${value}` : '',
  escapeHtml: value => String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
};
// 仅加载字段声明与预设匹配之后的函数，跳过真实金额格式化声明，继续使用原有轻量金额桩。
const fieldsEnd = source.indexOf('\n', start);
// 费用卡渲染依赖生效余额监控与预设判定，需一并截取这些辅助函数，避免运行时缺引用。
const presetsStart = source.indexOf('  const remoteQuotaBuiltinPresets');
const presetsEnd = source.indexOf('  function availableExitOptions(', presetsStart);
const effStart = source.indexOf('  function usageProviderSnapshot(');
const effEnd = source.indexOf('  // 设置页渠道卡片内的紧凑额度条', effStart);
assert.ok(presetsStart >= 0 && presetsEnd > presetsStart && effStart >= 0 && effEnd > effStart, '应能定位余额监控辅助函数');
const toneStart = source.indexOf('  function quotaRemainingTone(');
const toneEnd = source.indexOf('  // 远端渠道额度按月重置', toneStart);
assert.ok(toneStart >= 0 && toneEnd > toneStart, '应能定位剩余比例配色函数');
const longStart = source.indexOf('  function remoteQuotaIsLongCycle(');
const longEnd = source.indexOf('  function quotaWindowTone(', longStart);
assert.ok(longStart >= 0 && longEnd > longStart, '应能定位远端长周期判定函数');
const budgetSource = source.slice(start, fieldsEnd) + '\n' + source.slice(source.indexOf('  function presetMatches(', start), end)
  + '\n' + source.slice(presetsStart, presetsEnd) + '\n' + source.slice(effStart, effEnd)
  + '\n' + source.slice(toneStart, toneEnd) + '\n' + source.slice(longStart, longEnd);
vm.runInNewContext(budgetSource + '\nObject.assign(globalThis,{formatBudgetSinceShort,formatBudgetSinceFull,formatBudgetSinceInput,renderBudgetInputs,readBudgetInputs,syncBudgetSinceUi,renderProviderRemoteQuota,renderProviderBudgetCard,resolveLowBalanceThreshold,resolveLowCreditThreshold,balanceHealth});', ctx);
const provider = {
  id: 'custom_remote', name: '远端<测试>&渠道', has_key: true,
  budget: {today_cost_usd: 1.25, total_cost_usd: 8.5, today_tokens: 120, total_tokens: 850,
    daily_limit_usd: 5, total_limit_usd: 50, daily_remaining_usd: 3.75, total_remaining_usd: 41.5,
    daily_used_pct: 25, total_used_pct: 17}
};
const quota = {
  ok: true, provider_kind: 'custom', unlimited: false, total: 100, used: 12.3, remaining: 87.7,
  used_pct: 12.3, remaining_pct: 87.7, currency: 'USD', period_key: '2026-12',
  total_text: '$100.00', used_text: '$12.30', remaining_text: '$87.70', updated_at: '2026-12-06T00:00:00Z', error: ''
};
const render = remote_quota => ctx.renderProviderBudgetCard({...provider, remote_quota});

// 累计限额起算时间：固定东八区展示，不改变卡片上方的历史累计消耗口径。
const currentYear = new Date().getUTCFullYear();
const since = Date.UTC(currentYear, 11, 6, 15, 5, 37) / 1000;
const sinceFull = `${currentYear}-12-06 23:05:37`;
assert.equal(ctx.formatBudgetSinceShort(since), '12-06 23:05');
assert.equal(ctx.formatBudgetSinceFull(since), sinceFull);
assert.equal(ctx.formatBudgetSinceInput(since), `${currentYear}-12-06T23:05`);
assert.equal(ctx.formatBudgetSinceShort(Date.UTC(currentYear - 1, 11, 6, 15, 5) / 1000), `${currentYear - 1}-12-06 23:05`);
const withSince = ctx.renderProviderBudgetCard({...provider, budget:{...provider.budget, total_limit_since:since, total_budget_cost_usd:12.34}});
assert.match(withSince, /<div class="budget-stats">[\s\S]*累计消耗<\/span><strong class="mono">\$8\.50<\/strong>/);
assert.match(withSince, new RegExp(`<span class="budget-meter-title">累计限额 \\$50\\.00<span class="budget-since-tag" title="累计限额起算时间（东八区）：${sinceFull}">自 12-06 23:05 起<\/span><\/span><span class="mono">已用 \\$12\\.34 · 剩余 \\$41\\.50 · 83%<\/span>`));
assert.match(ctx.renderProviderBudgetCard({...provider, budget:{...provider.budget, total_limit_since:since}}), /已用 \$8\.50 · 剩余 \$41\.50 · 83%/);
for (const absent of [undefined, null, 0, -1]) {
  const html = ctx.renderProviderBudgetCard({...provider, budget:{...provider.budget, total_limit_since:absent}});
  assert.match(html, /<div class="budget-meter-caption"><span>累计限额 \$50\.00<\/span><span class="mono">剩余 \$41\.50 · 83%<\/span>/);
  assert.doesNotMatch(html, /budget-since-tag/);
}

function budgetForm(values, overrides = {}) {
  const elements = {};
  for (const [tag] of ctx.renderBudgetInputs(values).matchAll(/<input\b[^>]*>/g)) {
    const name = tag.match(/name="([^"]+)"/)?.[1];
    if (name) elements[name] = {value:tag.match(/value="([^"]*)"/)?.[1] || ''};
  }
  Object.assign(elements, overrides);
  return {elements, querySelector:()=>null, querySelectorAll:()=>[]};
}
const firstBudget = budgetForm({});
assert.match(ctx.renderBudgetInputs({}), /data-budget-since-group hidden>/);
assert.equal(firstBudget.elements.total_limit_since_mode.value, 'now');
assert.equal(ctx.readBudgetInputs(firstBudget).total_limit_usd, null);
assert.deepEqual({...ctx.readBudgetInputs({...firstBudget, elements:{daily_limit_usd:{value:' 5 '}, total_limit_usd:{value:' '}}})}, {daily_limit_usd:'5', total_limit_usd:null});
const zeroBudget = budgetForm({total_limit_usd:'50',total_limit_since:since});
zeroBudget.elements.total_limit_usd.value = '0';
zeroBudget.elements.total_limit_since_at.value = '';
assert.deepEqual({...ctx.readBudgetInputs(zeroBudget)}, {daily_limit_usd:null,total_limit_usd:'0'});
const historicalBudget = budgetForm({total_limit_usd:50});
assert.match(ctx.renderBudgetInputs({total_limit_usd:50}), /data-budget-since-group>/);
assert.equal(historicalBudget.elements.total_limit_since_mode.value, 'all');
assert.equal(ctx.readBudgetInputs(historicalBudget).total_limit_since, null);
const existingBudget = budgetForm({total_limit_usd:'50', total_limit_since:since});
const existingHtml = ctx.renderBudgetInputs({total_limit_usd:'50', total_limit_since:since});
assert.match(existingHtml, /class="mini-seg is-active" aria-pressed="true" data-budget-since-mode="custom"/);
assert.ok(existingHtml.includes(`保留当前起算点（东八区 ${sinceFull}）`));
assert.equal(existingBudget.elements.total_limit_since_at.value, `${currentYear}-12-06T23:05`);
assert.deepEqual({...ctx.readBudgetInputs(existingBudget)}, {daily_limit_usd:null, total_limit_usd:'50', total_limit_since:since});
existingBudget.elements.total_limit_since_at.value = `${currentYear}-12-07T01:02`;
assert.equal(ctx.readBudgetInputs(existingBudget).total_limit_since, `${currentYear}-12-07T01:02:00+08:00`);
existingBudget.elements.total_limit_since_at.value = `${currentYear}-12-07T01:02:03`;
assert.equal(ctx.readBudgetInputs(existingBudget).total_limit_since, `${currentYear}-12-07T01:02:03+08:00`);
existingBudget.elements.total_limit_since_mode.value = 'now';
assert.equal(ctx.readBudgetInputs(existingBudget).total_limit_since, 'now');
existingBudget.elements.total_limit_since_mode.value = 'all';
assert.equal(ctx.readBudgetInputs(existingBudget).total_limit_since, null);
existingBudget.elements.total_limit_since_mode.value = 'custom';
existingBudget.elements.total_limit_since_at.value = '';
assert.throws(()=>ctx.readBudgetInputs(existingBudget), /请选择累计限额起算时间/);

// 有限额：正常、低余额警告、耗尽三种状态，以及本地统计和限额条的位置关系。
for (const [remaining, pct, stateClass, summary] of [[87.7, 87.7, ' is-ok', '剩余 87.7%'], [8, 8, ' is-warn', '余额偏低 · 剩余 8%'], [0, 0, ' is-err is-exhausted', '已用完']]) {
  const remainingText = `$${remaining.toFixed(2)}`;
  const html = render({...quota, remaining, remaining_pct: pct, remaining_text: remainingText});
  for (const label of ['远端实时额度', '周期 2026-12', '已用', '总额', '剩余', '$12.30', '$100.00', remainingText]) assert.ok(html.includes(label), label);
  assert.ok(html.includes(summary), summary);
  assert.match(html, /class="remote-quota-grid">/);
  assert.match(html, new RegExp('class="remote-quota-box' + stateClass + '"'));
  assert.match(html, new RegExp('class="quota-bar-track' + (pct === 0 ? ' is-exhausted' : '') + '" role="progressbar" aria-label="远端实时额度剩余比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"' + (pct === 0 ? ' aria-valuetext="已耗尽"' : '')));
  assert.match(html, new RegExp('class="quota-bar-fill' + stateClass + '" style="width:' + pct + '%;"'));
  assert.equal((html.match(/role="progressbar"/g) || []).length, 3, '远端进度条不应替换本地限额条');
  // 统一费用卡先展示远端额度面板，再展示本地统计，限额条位于两者之后。
  assert.ok(html.indexOf('class="budget-remote-panel"') < html.indexOf('class="budget-stats"'));
  assert.ok(html.indexOf('class="remote-quota-box') < html.indexOf('每日限额 $5.00'));
  assert.match(html, /data-budget-toggle="custom_remote" aria-expanded="false">/);
}
assert.doesNotMatch(render(quota), /remote-quota-box is-warn|remote-quota-box is-exhausted/);
// 优先使用后端中文标签，旧快照缺少该字段时按周期键友好转换。
for (const [period_key, label] of [['total', '累计'], ['all', '累计'], ['daily', '每日'], ['day', '每日'], ['weekly', '每周'], ['week', '每周'], ['monthly', '每月'], ['month', '每月'], ['yearly', '每年'], ['year', '每年']]) {
  const html = render({...quota, period_key, period_label: undefined});
  assert.ok(html.includes(`<span class="remote-quota-tag">${label}</span>`));
  assert.doesNotMatch(html, /周期 total|周期 all|周期 daily|周期 day|周期 weekly|周期 week|周期 monthly|周期 month|周期 yearly|周期 year/);
}
const preferred = render({...quota, period_key: 'total', period_label: '累计'});
assert.match(preferred, /<span class="remote-quota-tag">累计<\/span>/);
assert.doesNotMatch(preferred, /周期 total/);
assert.match(render({...quota, period_key: '2026-12', period_label: '周期 2026-12'}), /<span class="remote-quota-tag">周期 2026-12<\/span>/);
assert.ok(render({...quota, period_key: '', period_label: undefined}).includes('<span>远端实时额度'), '无周期标签时仍应显示远端实时额度');
assert.match(render({...quota, period_key: '', period_label: undefined}), /remote-quota-tag mono">USD</, '完整余额卡应展示币种');
assert.match(render(quota), /remote-quota-updated[^>]*>更新 /, '完整余额卡应展示最近更新时间');
assert.doesNotMatch(render({...quota, period_key: '', period_label: undefined}), /周期 /);
// 空百分比不能被 Number(null) 误判为耗尽；无百分比时降级为仅余额展示，仅在明确剩余为零时显示耗尽。
for (const pct of [null, undefined, '']) {
  const html = render({...quota, remaining_pct: pct, used_pct: null, remaining: null, total: null});
  assert.match(html, /class="remote-quota-box is-balance(?: [^"]*)?"/);
  assert.doesNotMatch(html, /aria-label="远端实时额度剩余比例"|remote-quota-box is-exhausted|aria-valuetext="已耗尽"/);
}
assert.match(render({...quota, remaining_pct: 0, remaining: 0, remaining_text: '$0.00'}), /aria-valuenow="0"[^>]*aria-valuetext="已耗尽"/);
// STEP 金额余额：7.3% 但仍有 ¥365.05 时健康；¥35 偏低；归零才算用完。
const stepHealthy = render({...quota, total: 5000, used: 4634.95, remaining: 365.05, used_pct: 92.699, remaining_pct: 7.301,
  currency: 'CNY', total_text: '¥5,000', used_text: '¥4,634.95', remaining_text: '¥365.05', period_key: 'total', period_label: '累计'});
assert.match(stepHealthy, /class="remote-quota-box is-ok"/);
assert.doesNotMatch(stepHealthy, /余额偏低|已用完|is-exhausted/);
assert.match(render({...quota, total: 5000, remaining: 35, remaining_pct: 0.7, currency: 'CNY', remaining_text: '¥35'}), /class="remote-quota-box is-warn"/);
assert.match(render({...quota, total: 5000, remaining: 35, remaining_pct: 0.7, currency: 'CNY', remaining_text: '¥35'}), /余额偏低/);
assert.match(render({...quota, total: 5000, remaining: 0, remaining_pct: 0, currency: 'CNY', remaining_text: '¥0'}), /class="remote-quota-box is-err is-exhausted"/);

// 自定义阈值：单渠道卡/实时额度 > 渠道偏好 > 全局币种/占比 > 默认值；归零口径不变。
assert.deepEqual({...ctx.resolveLowBalanceThreshold(provider, 'USD')}, {amount: 10, pct: 5});
assert.deepEqual({...ctx.resolveLowBalanceThreshold(provider, 'CNY')}, {amount: 50, pct: 5});
assert.equal(ctx.resolveLowCreditThreshold(), 50);
ctx.state.uiPrefs = {low_balance_thresholds: {other: 100, pct: 90, providers: {custom_remote: {low_balance_threshold: 80, low_balance_pct: 80}}}};
assert.deepEqual({...ctx.resolveLowBalanceThreshold(provider, 'USD')}, {amount: 80, pct: 80}, '渠道偏好应优先于全局阈值');
assert.deepEqual({...ctx.resolveLowBalanceThreshold({id: 'another'}, 'USD')}, {amount: 100, pct: 90}, '无渠道偏好时应读取全局其他币种与占比阈值');
assert.match(render({...quota, low_balance_threshold: 95, low_balance_pct: 95}), /class="remote-quota-box is-warn"/, '实时额度自带阈值应优先于渠道偏好');
assert.match(ctx.renderProviderBudgetCard({...provider, low_balance_threshold: 95, remote_quota: quota}), /class="remote-quota-box is-warn"/, '渠道卡自带阈值应传入远端余额卡');
assert.match(render({...quota, remaining: 0, remaining_pct: 0, remaining_text: '$0.00', low_balance_threshold: 1000, low_balance_pct: 100}), /class="remote-quota-box is-err is-exhausted"/, '自定义高阈值不得把零余额改成偏低');
ctx.state.uiPrefs = {low_balance_thresholds: {other: 5, pct: 1}};
assert.match(render(quota), /class="remote-quota-box is-ok"/, '自定义其他币种金额与占比均高于余量时应保持健康');
assert.equal(ctx.balanceHealth(8, 8, {currency: 'USD', total: 100}).lowBalance, false);
ctx.state.uiPrefs = {};

// 无限额：只展示已用，不展示进度条。
const unlimited = render({...quota, unlimited: true});
assert.match(unlimited, /class="remote-quota-box"><div class="remote-quota-head"><span>远端实时额度<\/span><span class="remote-quota-tag">不限额<\/span>/);
assert.match(unlimited, /渠道已用 <strong class="mono">\$12\.30<\/strong>/);
assert.doesNotMatch(unlimited, /role="progressbar"[\s\S]*?aria-label="远端实时额度/);
assert.match(unlimited, /每日限额 \$5\.00/, '无限额远端渠道仍应保留本地限额');

// 查询失败：错误文本安全转义，本地统计、限额条和设置按钮保持可用。
const error = '<img src=x onerror="alert(\'x\')"> & 上游异常';
const failed = render({...quota, ok: false, error});
assert.equal((failed.match(/class="remote-quota-box is-error"/g) || []).length, 1);
assert.ok(failed.includes('远端实时额度暂不可用（&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; 上游异常）'));
assert.doesNotMatch(failed, /<img src=x|onerror="alert/);
for (const label of ['今日消耗', '$1.25', '累计消耗', '$8.50', '每日限额 $5.00', '累计限额 $50.00', '日 $5.00 · 调整</button>']) assert.ok(failed.includes(label), label);
assert.doesNotMatch(failed, /role="progressbar" aria-label="远端实时额度/);
assert.equal(ctx.renderProviderRemoteQuota(null), '');
assert.equal(ctx.renderProviderRemoteQuota(undefined), '');

// 起算方式联动：金额控制显隐，模式控制选中态、时间框与提示。
const group = {hidden:true}, custom = {hidden:true}, hint = {textContent:''};
const buttons = ['now','custom','all'].map(mode=>({dataset:{budgetSinceMode:mode}, attributes:{}, classList:{toggle(name,on){this.active=on;}}, setAttribute(name,value){this.attributes[name]=value;}}));
const syncForm = budgetForm({total_limit_usd:50, total_limit_since:since}, {total_limit_usd:{value:''}});
syncForm.querySelector = selector => ({'[data-budget-since-group]':group,'[data-budget-since-custom]':custom,'[data-budget-since-hint]':hint}[selector]);
syncForm.querySelectorAll = () => buttons;
ctx.syncBudgetSinceUi(syncForm);
assert.equal(group.hidden, true);
assert.deepEqual(buttons.map(button=>button.classList.active), [false,true,false]);
assert.deepEqual(buttons.map(button=>button.attributes['aria-pressed']), ['false','true','false']);
assert.equal(custom.hidden, false);
assert.equal(hint.textContent, `保留当前起算点（东八区 ${sinceFull}）`);
syncForm.elements.total_limit_usd.value = '50';
syncForm.elements.total_limit_since_mode.value = 'now';
ctx.syncBudgetSinceUi(syncForm);
assert.equal(group.hidden, false);
assert.equal(custom.hidden, true);
assert.equal(hint.textContent, '保存后从当前时刻起累计，不扣历史已用');
syncForm.elements.total_limit_since_mode.value = 'all';
ctx.syncBudgetSinceUi(syncForm);
assert.equal(hint.textContent, '包含该渠道全部历史消费');
syncForm.elements.total_limit_since_mode.value = 'custom';
syncForm.elements.total_limit_since_at.value = `${currentYear}-12-07T01:02`;
ctx.syncBudgetSinceUi(syncForm);
assert.equal(custom.hidden, false);
assert.equal(hint.textContent, '按所选东八区时间起算');

// 无远端额度：不渲染远端额度块，仅保留统一的费用卡结构与空态提示。
const ordinary = render(undefined);
assert.doesNotMatch(ordinary, /remote-quota/);
assert.match(ordinary, /^<article class="quota-card budget-card" data-budget-card="custom_remote"><div class="quota-head budget-card-head">/);
assert.match(ordinary, /远端&lt;测试&gt;&amp;渠道/);
assert.match(ordinary, /<div class="budget-stats"><div><span>今日消耗<\/span><strong class="mono">\$1\.25<\/strong><small class="mono">120 Tokens<\/small><\/div><div><span>累计消耗<\/span><strong class="mono">\$8\.50<\/strong><small class="mono">850 Tokens<\/small><\/div><\/div>/);
assert.match(ordinary, /<div class="budget-meter">/);
assert.equal((ordinary.match(/quota-bar-track/g) || []).length, 2);
assert.match(ordinary, /data-budget-toggle="custom_remote" aria-expanded="false">日 \$5\.00 · 调整<\/button>/);
ctx.state.budgetEditingId = provider.id;
const editing = render(quota);
assert.match(editing, /class="quota-card budget-card is-editing"/);
assert.match(editing, /data-budget-toggle="custom_remote" aria-expanded="true">收起<\/button>/);
assert.match(editing, /远端实时额度/);

// 样式契约：三列均允许收缩，长数值可换行，极窄屏只缩小字号不裁切。
assert.match(css, /\.remote-quota-grid\s*\{[^}]*grid-template-columns:repeat\(3,minmax\(0,1fr\)\)[^}]*min-width:0/);
assert.match(css, /\.remote-quota-grid > div\s*\{[^}]*min-width:0[^}]*overflow-wrap:anywhere/);
assert.match(css, /\.remote-quota-grid strong\s*\{[^}]*font-variant-numeric:tabular-nums[^}]*overflow-wrap:anywhere/);
assert.match(css, /\.remote-quota-head > span:first-child\s*\{[^}]*display:inline-flex[^}]*align-items:center[^}]*flex-wrap:wrap[^}]*gap:6px/);
assert.match(css, /\.remote-quota-box\s*\{[^}]*box-sizing:border-box[^}]*max-width:100%/);
assert.match(css, /@media \(max-width:480px\)\s*\{\s*\.remote-quota-box\s*\{[^}]*\}\s*\.remote-quota-grid\s*\{[^}]*\}\s*\.remote-quota-grid strong\s*\{[^}]*font-size:12px/);
assert.equal(css.split('{').length, css.split('}').length, '样式括号应成对');
// 本地限额保存后，响应中省略的远端额度应在写入缓存与重绘前按编号合并。
async function testSaveKeepsRemoteQuota() {
  const saveStart = source.indexOf('  async function saveProviderBudgetForm(form) {');
  const saveEnd = source.indexOf('  let providerBudgetRevision', saveStart);
  assert.ok(saveStart >= 0 && saveEnd > saveStart, '应能定位本地限额保存函数');
  const previous = {...provider, remote_quota: quota};
  const incoming = {...provider, budget: {...provider.budget, daily_limit_usd: 8}};
  const explicit = {id: 'custom_explicit', name: '新额度', has_key: true, remote_quota: {...quota, remaining_pct: 50}};
  const added = {id: 'custom_added', name: '无旧额度', has_key: true};
  const section = {isConnected: true, outerHTML: ''};
  const redrawn = [];
  const saveCtx = {
    providerBudgetRevision: 0,
    state: {usageCache: {custom_providers: [previous, {id: 'custom_explicit', remote_quota: quota}]}, customProviders: [previous]},
    apiFetch: async (path, options) => {
      assert.equal(path, '/api/custom-providers/custom_remote/budget');
      assert.equal(options.method, 'POST');
      return {custom_providers: [incoming, explicit, added]};
    },
    readBudgetInputs: () => ({daily_limit_usd: '8'}),
    persistUsageSnapshot() {},
    renderProviderBudgets(providers, saved) {
      // 重绘时必须已经看到合并后的远端额度，且保存响应本身不被修改。
      assert.equal(providers[0].remote_quota, quota);
      assert.equal(saveCtx.state.usageCache.custom_providers[0].remote_quota, quota);
      assert.equal(Object.hasOwn(incoming, 'remote_quota'), false);
      redrawn.push(saved);
      return '<section class="budget-section"><div class="remote-quota-box">远端实时额度</div></section>';
    },
    redrawUsageView() { throw new Error('已连接表单不应走整页重绘'); },
    refreshOverview() {},
    captureUsageDetailsState: () => null,
    restoreUsageDetailsState() {},
    usageBody: () => ({querySelector: selector => selector === '[data-usage-workbench]' ? null : ({focus() {}})}),
    document: {activeElement: null}
  };
  vm.runInNewContext(source.slice(saveStart, saveEnd) + '\nglobalThis.saveProviderBudgetForm=saveProviderBudgetForm;', saveCtx);
  const form = {dataset: {budgetSave: provider.id}, querySelector: selector => selector === 'button[type=submit]' ? {disabled: false} : {textContent: ''},
    closest: () => section, contains: () => false};
  await saveCtx.saveProviderBudgetForm(form);
  assert.equal(saveCtx.state.usageCache.custom_providers[0].remote_quota, quota);
  assert.equal(saveCtx.state.customProviders[0].remote_quota, quota);
  assert.equal(saveCtx.state.customProviders[1].remote_quota.remaining_pct, 50, '响应自带的远端额度不应被旧值覆盖');
  assert.equal(Object.hasOwn(saveCtx.state.customProviders[2], 'remote_quota'), false);
  assert.match(section.outerHTML, /remote-quota-box/);
  assert.deepEqual(redrawn, ['限额已保存']);
}

// 渠道费用卡布局契约：统一为 .budget-card-body 容器，窄屏单列、宽屏远端与本地双栏。
assert.ok(css.indexOf('.budget-card-body') > css.indexOf('@media (max-width:480px)'), '费用卡新布局应位于原有远端额度窄屏规则之后');
function topLevelCssRule(selector, sourceCss = css) {
  const rules = sourceCss.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1].trim() === selector) return match[2].trim();
  }
  assert.fail(`缺少 CSS 规则：${selector}`);
}
function balancedCssBlock(header, sourceCss = css) {
  const start = sourceCss.indexOf(header);
  assert.ok(start >= 0, `缺少 CSS 块：${header}`);
  const open = sourceCss.indexOf('{', start + header.length);
  assert.ok(open >= 0, `CSS 块缺少左括号：${header}`);
  let depth = 0;
  for (let i = open; i < sourceCss.length; i += 1) {
    if (sourceCss[i] === '{') depth += 1;
    if (sourceCss[i] === '}') depth -= 1;
    assert.ok(depth >= 0, `CSS 块括号顺序异常：${header}`);
    if (depth === 0) return sourceCss.slice(start, i + 1);
  }
  assert.fail(`CSS 块括号未配平：${header}`);
}
assert.equal(topLevelCssRule('.budget-cards').replace(/\s+/g, ''), 'display:grid;grid-template-columns:minmax(0,1fr);align-items:start;gap:10px;min-width:0');
assert.equal(topLevelCssRule('.gw-usage-grid'), 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;align-items:start', '引擎配额网格须保持原有两列与样式');
assert.doesNotMatch(css, /\.budget-cards\s*,\s*\.gw-usage-grid\s*\{[^}]*display\s*:\s*grid/, '渠道卡与引擎配额网格不得继续共用容器规则');
assert.match(topLevelCssRule('.budget-card'), /display:\s*grid;\s*grid-template-columns:\s*minmax\(0, 1fr\);\s*gap:\s*10px/);

const bodyRule = topLevelCssRule('.budget-card-body');
assert.match(bodyRule, /display:\s*grid/);
assert.match(bodyRule, /grid-template-columns:\s*minmax\(0, 1fr\)/);
assert.match(bodyRule, /gap:\s*8px/);
assert.match(bodyRule, /min-width:\s*0/);
assert.match(css, /\.budget-remote-panel,\s*\.budget-local-panel\s*\{[^}]*display:\s*grid[^}]*grid-template-rows:\s*minmax\(0, 1fr\)[^}]*align-content:\s*stretch/, '远端与本地费用面板应拉伸行轨确保左右等高');
assert.match(balancedCssBlock('.budget-local-panel .budget-stats'), /padding:\s*10px 12px[^}]*border:\s*1px solid var\(--line\)[^}]*background:\s*var\(--surface-soft\)/);
assert.match(balancedCssBlock('.budget-remote-panel .remote-quota-box'), /height:\s*100%[^}]*align-content:\s*center/);
assert.match(balancedCssBlock('.budget-remote-empty'), /border:\s*1px dashed var\(--line-strong\)/, '无远端额度时使用虚线空态');

const wideBody = balancedCssBlock('@media (min-width: 680px)');
assert.match(wideBody, /\.budget-card-body\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1\.18fr\) minmax\(0, 0\.82fr\)[^}]*gap:\s*10px[^}]*align-items:\s*stretch/);
assert.match(wideBody, /\.budget-card-body > \.budget-remote-panel\s*\{\s*grid-column:\s*1;?\s*\}/);
assert.match(wideBody, /\.budget-card-body > \.budget-local-panel\s*\{\s*grid-column:\s*2;?\s*\}/);

const narrowBody = balancedCssBlock('@media (max-width: 679px)');
assert.match(narrowBody, /\.budget-card-body\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)[^}]*gap:\s*8px/);
assert.match(narrowBody, /> :is\(\.budget-remote-panel, \.budget-local-panel\)\s*\{[^}]*grid-column:\s*auto/);
assert.doesNotMatch(wideBody + narrowBody, /#[0-9a-f]{3,8}\b/i, '新布局颜色须使用既有主题变量');
let layoutDepth = 0;
for (const ch of css.match(/[{}]/g) || []) {
  layoutDepth += ch === '{' ? 1 : -1;
  assert.ok(layoutDepth >= 0, '新布局 CSS 花括号嵌套异常');
}
assert.equal(layoutDepth, 0, '新布局 CSS 花括号应配平');

// 静态资源缓存版本由构建内容哈希刷新，避免旧样式与脚本残留。
const layoutHtml = fs.readFileSync(require.resolve('../static/index.html'), 'utf8');
const cssHref = layoutHtml.match(/<link rel="stylesheet" href="(\/static\/app\.css[^" ]*)"/)[1];
const jsHref = layoutHtml.match(/<script defer src="(\/static\/app\.js[^" ]*)"/)[1];
assert.match(cssHref, /\?v=[0-9a-f]{10}$/, 'CSS 缓存版本应使用内容哈希');
assert.match(jsHref, /\?v=[0-9a-f]{10}$/, 'JS 缓存版本应使用内容哈希');
assert.doesNotMatch(layoutHtml, /app\.js[^" ]*budgetui=1/);

testSaveKeepsRemoteQuota().then(() => {
  console.log('远端额度状态与保存、无远端兼容、统一费用卡、窄屏单列及宽屏双栏布局契约通过');
}).catch(err => { console.error(err); process.exitCode = 1; });
