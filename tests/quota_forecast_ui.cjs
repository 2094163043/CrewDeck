'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const nodes = {
  sheetBody: { innerHTML: '', querySelector: () => null },
  sheetOverlay: { hidden: false },
  sheetTitle: { textContent: '用量与配额 (Usage)' },
};
const ctx = {
  navigator: {},
  queueMicrotask: () => {},
  window: {},
  localStorage: { getItem: () => null, setItem: () => {} },
  document: {
    documentElement: { dataset: { theme: 'light' } },
    getElementById: id => nodes[id] || null,
    querySelector: () => null,
  },
};
vm.runInNewContext(app.replace('  init();', `
  Object.assign(globalThis, { state, renderUsageSheetContent, renderCardForecastStrip, forecastsForQuota, renderQuotaCard, pricingFor });
`), ctx);

// 1. 新后端返回精确 forecasts（含增量校准与周期推算）
ctx.state.usageTab = 'quotas';
ctx.state.usageCache = {
  quotas: [
    {
      engine: 'agy',
      name: 'AGY (Gemini)',
      logged_in: true,
      windows: [
        { label: 'Gemini Models 5h', window: '5h', used_pct: 12.6, reset_at_iso: '2026-12-02T18:12:47Z' },
        { label: 'Gemini Models weekly', window: 'weekly', used_pct: 17.8, reset_at_iso: '2026-12-08T06:58:23Z' },
      ],
      forecasts: [
        {
          engine: 'agy',
          account: '20X',
          window: '5h',
          group: 'Gemini Models',
          used_pct: 12.6,
          remaining_pct: 87.4,
          window_tokens: 244624914,
          window_cost_usd: 101.9878,
          sample_tokens: 60000000,
          sample_cost_usd: 30,
          sample_pct: 5,
          cost_known: true,
          est_limit_tokens: 1200000000,
          est_remaining_tokens: 1048800000,
          est_limit_cost_usd: 600,
          est_remaining_cost_usd: 524.4,
          method: 'delta',
          note: '增量校准：本周期内额度 +5% 对应本机 12 轮消耗',
        },
        {
          engine: 'agy',
          account: '20X',
          window: 'weekly',
          group: 'Gemini Models',
          used_pct: 17.8,
          remaining_pct: 82.2,
          window_tokens: 284474507,
          window_cost_usd: 119.9091,
          sample_tokens: 284474507,
          sample_cost_usd: 119.9091,
          sample_pct: 17.8,
          cost_known: true,
          est_limit_tokens: 1598171388,
          est_remaining_tokens: 1313696881,
          est_limit_cost_usd: 673.65,
          est_remaining_cost_usd: 553.74,
          method: 'window',
          note: '按当前对齐窗口本机 151 轮累计消耗推算',
        },
      ],
    },
  ],
  quota_forecasts: [],
  analytics: { days: 7, by_engine: [], all_time_by_engine: {} },
};

const html = ctx.renderQuotaCard(ctx.state.usageCache.quotas[0]);
// 预测条已内嵌到各引擎配额卡，不再单独渲染 .quota-forecast-card。
assert.match(html, /class="quota-forecast-inline mono"/);
assert.doesNotMatch(html, /class="chart-card quota-forecast-card"/);
const empty = {...ctx.state.usageCache.quotas[0].forecasts[0], used_pct:0, window_tokens:0, est_limit_tokens:null, note:'尚未产生窗口消耗'};
const emptyHtml = ctx.renderCardForecastStrip({engine:'agy', logged_in:true, forecasts:[empty]}, {analytics:{days:7}});
assert.equal(emptyHtml.trim(), '', '无有效预测上限时不应渲染空预测条');
assert.doesNotMatch(html, /多引擎状态矩阵|engine-matrix/, '官方账号配额页不应再展示多引擎状态矩阵');
assert.match(html, /Gemini Models · 5h 限额：[\s\S]*Gemini Models · 周限额：/, '内嵌预测条应同时展示 5h 与周窗口');
// AGY 官方只返回 5h 与周窗口，没有月限额就不应渲染空的月槽
assert.doesNotMatch(html, /预计月总限额/, '无月限额的引擎不应出现月限额槽位');
assert.match(html, /校准段 \+5% 对应/);
assert.match(html, /预测上限 <strong>≈ 1\.20B<\/strong> \(\$600\.00\)/);
assert.match(html, /预测上限 <strong>≈ 1\.60B<\/strong> \(\$673\.65\)/);
assert.match(html, /5h 限额：校准段 \+5% 对应 <strong>60\.00M<\/strong> \(\$30\.00\)/);
assert.match(html, /周限额：已用 <strong>284\.47M<\/strong> \(\$119\.91\) \/ 消耗 <strong>17\.8%<\/strong>/);
assert.match(html, /class="quota-forecast-inline mono"/, '引擎配额卡内部应附带紧凑预测条');

// 2. 旧后端无 quota_forecasts / forecasts 字段时，前端自动降级估算
const legacyData = {
  quotas: [
    {
      engine: 'codex',
      name: 'Codex',
      logged_in: true,
      windows: [
        { label: '5 小时窗口', used_pct: 20 },
        { label: '7 天周限额', used_pct: 40 },
      ],
    },
  ],
  analytics: {
    days: 7,
    by_engine: [{ engine: 'codex', today_tokens: 20000000, today_cost_usd: 10, tokens: 80000000, cost_usd: 40, turns: 8 }],
  },
};
const legacyRows = ctx.forecastsForQuota(legacyData.quotas[0], legacyData);
assert.equal(legacyRows.length, 2);
assert.match(legacyRows[0].note, /近似估算/);
const fallbackHtml = ctx.renderCardForecastStrip(legacyData.quotas[0], legacyData);
assert.match(fallbackHtml, /预测上限 <strong>≈ 100\.00M<\/strong> \(\$50\.00\)/);
assert.match(fallbackHtml, /预测上限 <strong>≈ 200\.00M<\/strong> \(\$100\.00\)/);

// 3. 验证前端模型价格与后端一致，且多模型降级估算分别按各自单价算费与拆分展示
const carbonRate = ctx.pricingFor('gemini-4-carbon-high', 'agy');
assert.equal(carbonRate.in_per_1m, 4);
assert.equal(carbonRate.cache_per_1m, 0.20);
assert.equal(carbonRate.out_per_1m, 20);
const multiModelData = {
  quotas: [
    {
      engine: 'agy',
      name: 'AGY (Gemini)',
      logged_in: true,
      windows: [{ label: 'Gemini Models weekly', window: 'weekly', used_pct: 10 }],
    },
  ],
  analytics: {
    days: 7,
    by_engine: [{ engine: 'agy', today_tokens: 2000000, tokens: 2000000, cost_usd: 0, turns: 2 }],
    by_model: [
      { engine: 'agy', model: 'gemini-4-neon-xhigh', input_tokens: 1000000, cached_tokens: 0, output_tokens: 0, tokens: 1000000, cost_usd: 0, turns: 1 },
      { engine: 'agy', model: 'gemini-4-carbon-high', input_tokens: 1000000, cached_tokens: 0, output_tokens: 0, tokens: 1000000, cost_usd: 0, turns: 1 },
    ],
  },
};
const multiHtml = ctx.renderCardForecastStrip(multiModelData.quotas[0], multiModelData);
// neon $3 + carbon $4 = $7，按 10% 推算 $70；单模等效：neon 23.33M、carbon 17.50M
assert.match(multiHtml, /\$70\.00/);
// 阶段一将单价拆解移至消耗统计页，配额卡只保留聚合预测结论；模型拆分数据仍按各模型单价计算。
const multiRows = ctx.forecastsForQuota(multiModelData.quotas[0], multiModelData);
const multiBreakdown = multiRows[0]?.model_breakdown || [];
const neon = multiBreakdown.find(m => m.model === 'gemini-4-neon-xhigh');
const carbon = multiBreakdown.find(m => m.model === 'gemini-4-carbon-high');
assert.ok(neon && carbon, '按模型拆解应包含 neon 与 carbon');
assert.equal(neon.pricing.in_per_1m, 3);
assert.equal(neon.pricing.cache_per_1m, 0.15);
assert.equal(neon.pricing.out_per_1m, 15);
assert.equal(neon.est_limit_tokens, 23333333);
assert.equal(carbon.pricing.in_per_1m, 4);
assert.equal(carbon.pricing.cache_per_1m, 0.2);
assert.equal(carbon.pricing.out_per_1m, 20);
assert.equal(carbon.est_limit_tokens, 17500000);
assert.doesNotMatch(multiHtml, /quota-forecast-details|forecast-models|gemini-4-neon-xhigh|gemini-4-carbon-high/, '配额卡内不应再渲染单价明细');

// 4. Droid 月度限额：官方月度窗口参与预测并独立成格
const monthlyData = {
  quotas: [
    {
      engine: 'droid',
      name: 'Factory Droid',
      logged_in: true,
      windows: [
        { label: 'Standard · 5 小时窗口', used_pct: 5 },
        { label: 'Standard · 7 天周限额', used_pct: 1 },
        { label: 'Standard · 月度限额', used_pct: 10 },
      ],
    },
  ],
  analytics: {
    days: 7,
    by_engine: [{ engine: 'droid', today_tokens: 10000000, today_cost_usd: 5, tokens: 50000000, cost_usd: 25, turns: 5 }],
  },
};
const monthlyHtml = ctx.renderCardForecastStrip(monthlyData.quotas[0], monthlyData);
// 月窗口按 50M / 10% = 500M 推算，并保留 5h/周窗口预测
assert.match(monthlyHtml, /Standard · 5h 限额/);
assert.match(monthlyHtml, /Standard · 周限额/);
assert.match(monthlyHtml, /Standard · 月限额：已用 <strong>50\.00M<\/strong> \(\$25\.00\) \/ 消耗 <strong>10%<\/strong>/);
assert.match(monthlyHtml, /预测上限 <strong>≈ 500\.00M<\/strong> \(\$250\.00\)/);

console.log('5h/周/月限额预测前端契约、分模型定价与无矩阵回归通过');
