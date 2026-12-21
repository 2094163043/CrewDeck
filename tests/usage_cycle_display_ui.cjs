'use strict';

// 用量弹窗「今日消耗 + 限流周期消耗」3 档自适应展示的轻量 VM 单测。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '..', 'static', 'src', '30_usage_analytics.js');
const source = fs.readFileSync(sourcePath, 'utf8');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1e9) return `${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}k`;
  return String(Math.round(num));
}

function fmtUsd(n) {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

function createSandbox() {
  const state = {
    usageCache: null,
    usageDays: 7,
    usageAcctDay: '',
    usageAcctScope: 'range',
    engines: [],
    accountQuotas: {},
    timezone: null,
  };
  const sandbox = {
    console,
    Date,
    Intl,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    JSON,
    RegExp,
    Error,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    state,
    document: {
      documentElement: {style: {getPropertyValue: () => ''}},
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      hidden: false,
    },
    window: {
      matchMedia() { return {matches: false}; },
      addEventListener() {},
      TailMotion: {},
      innerWidth: 1440,
    },
    localStorage: {getItem() { return null; }, setItem() {}, removeItem() {}},
    escapeHtml,
    positive: value => {
      const num = Number(value);
      return Number.isFinite(num) && num > 0 ? num : 0;
    },
    fmtTokens,
    fmtUsd,
    fmtFocusCredit: n => String(Math.round(Number(n) || 0)),
    cleanEngineTitle: engine => String(engine || ''),
    engineGroup: () => null,
    quotaTimestamp: raw => {
      if (raw == null || raw === '') return null;
      if (typeof raw === 'number') return raw < 1e12 ? raw * 1000 : raw;
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : null;
    },
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${source}\n;globalThis.__usageTestApi = {
    renderUsageAccountDetail,
    renderUsageMasterPaneHtml,
    buildUsageWorkbenchModel,
    getTodayDateKeyCn,
    renderAccountConsumptionStrip,
    resolveAccountCycleUsage,
    formatCycleWindowRangeCn,
    applyUsageSummary,
    applyAccountCyclesToCache,
    collectModelCycleEntries
  };`, sandbox, {filename: '30_usage_analytics.js'});
  return sandbox;
}

const sandbox = createSandbox();
const api = sandbox.__usageTestApi;
const todayKey = api.getTodayDateKeyCn();

const SINCE_TS = Date.UTC(2026, 11, 20, 15, 42, 0) / 1000; // 东八区 12-20 23:42
const UNTIL_TS = SINCE_TS + 24 * 3600; // 东八区 12-21 23:42

const exactCycle = {
  mode: 'exact',
  window_label: '24h 限流周期',
  window_hours: 24,
  since_ts: SINCE_TS,
  until_ts: UNTIL_TS,
  source: 'cooldown',
  input_tokens: 10000000,
  cached_tokens: 20000000,
  output_tokens: 6800000,
  reasoning_tokens: 0,
  total_tokens: 36800000,
  calls: 42,
  cost_usd: 12.34,
};

const estimatedCycle = {
  mode: 'estimated',
  window_label: '近 24h（预估周期）',
  window_hours: 24,
  since_ts: SINCE_TS,
  until_ts: null,
  source: 'rolling_24h',
  input_tokens: 8000000,
  cached_tokens: 18000000,
  output_tokens: 6000000,
  reasoning_tokens: 0,
  total_tokens: 32000000,
  calls: 18,
  cost_usd: 9.87,
};

function buildData({engine = 'workbuddy', cycleUsage = null, rateLimited = false, todayTokens = 1234000, cooldowns = null} = {}) {
  const account = {
    account_id: 'acct1',
    logged_in: true,
    is_active: true,
    account_label: '主账号',
    display_mode: 'credits',
    credits_total: 100,
    credits_capacity: 200,
    cooldowns: cooldowns || (rateLimited
      ? [{scope: 'account', bucket: 'all', model: '', is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00'}]
      : []),
  };
  if (cycleUsage !== undefined) account.cycle_usage = cycleUsage;
  return {
    quotas: [{
      engine,
      logged_in: true,
      account_id: 'acct1',
      account_label: '主账号',
      accounts_quotas: [account],
    }],
    analytics: {
      days: 7,
      daily: [{
        date: todayKey.slice(5),
        by_account: [{
          engine,
          account_id: 'acct1',
          total_tokens: todayTokens,
          cost_usd: 1.23,
          calls: 12,
          models: [{
            model: 'deepseek-v4.1-flash',
            total_tokens: todayTokens,
            cost_usd: 1.23,
            calls: 12,
            input_tokens: 500000,
            cached_tokens: 600000,
            output_tokens: 134000,
          }],
        }],
        by_engine: [],
      }],
      totals: {total_tokens: todayTokens, today_tokens: todayTokens},
    },
    active_cooldowns: [],
  };
}

function resetState() {
  sandbox.state.usageAcctDay = '';
  sandbox.state.usageAcctScope = 'range';
  sandbox.state.usageDays = 7;
  sandbox.state.accountQuotas = {};
}

function renderDetail(data, engine = 'workbuddy') {
  const model = api.buildUsageWorkbenchModel(data);
  return api.renderUsageAccountDetail(data, engine, 'acct1', model);
}

function stripOf(html) {
  const start = html.indexOf('<div class="usage-acct-consumption-strip');
  assert.ok(start >= 0, '应渲染 usage-acct-consumption-strip');
  // 置顶双栏条之后紧跟配额区或趋势卡；截取到首个后续区块前即可覆盖整个摘要条。
  const boundaries = [
    html.indexOf('<div class="usage-quota-pair', start),
    html.indexOf('<div class="wb-checkin-bar', start),
    html.indexOf('<section class="chart-card usage-trend-card', start),
  ].filter(index => index > start);
  const end = boundaries.length ? Math.min(...boundaries) : html.length;
  assert.ok(end > start, '摘要条应位于后续区块之前');
  return html.slice(start, end);
}

// 校验首屏置顶顺序：详情标题 → 双栏消耗条 → 配额/积分区。
function assertStripPinnedAfterHead(html) {
  const headIndex = html.indexOf('class="usage-detail-head"');
  const stripIndex = html.indexOf('<div class="usage-acct-consumption-strip');
  const quotaIndex = html.indexOf('<div class="usage-quota-pair');
  assert.ok(headIndex >= 0 && stripIndex > headIndex, '双栏消耗条应位于账号标题下方');
  assert.ok(quotaIndex > stripIndex, '双栏消耗条应早于配额/积分区，首屏置顶展示');
}

const results = [];
function test(name, fn) {
  try {
    resetState();
    fn();
    results.push({name, ok: true});
    console.log(`ok - ${name}`);
  } catch (error) {
    results.push({name, ok: false, error});
    console.error(`not ok - ${name}`);
    console.error(error && error.stack ? error.stack : error);
  }
}

test('工具函数：周期窗口按东八区 UTC+8 精确到分', () => {
  assert.equal(api.formatCycleWindowRangeCn(SINCE_TS, null), '12-20 23:42 起');
  assert.equal(api.formatCycleWindowRangeCn(SINCE_TS, UNTIL_TS), '12-20 23:42 ~ 12-21 23:42');
  assert.equal(api.formatCycleWindowRangeCn(0, UNTIL_TS), '');
  assert.equal(api.formatCycleWindowRangeCn(null, null), '');
});

test('resolveAccountCycleUsage：账号优先、单账号回退、非法 mode 返回 null', () => {
  const fallback = {...exactCycle};
  assert.equal(api.resolveAccountCycleUsage({}, {cycle_usage: fallback}), fallback);
  assert.equal(api.resolveAccountCycleUsage({cycle_usage: exactCycle}, {cycle_usage: fallback}), exactCycle);
  assert.equal(api.resolveAccountCycleUsage({cycle_usage: {mode: 'none'}}, {}), null);
  assert.equal(api.resolveAccountCycleUsage({}, {}), null);
  assert.equal(api.resolveAccountCycleUsage(null, null), null);
});

test('档位 A（exact + 整号 429）：置顶双栏右卡融合限流标题、倒计时、周期已用与起止时间', () => {
  const data = buildData({cycleUsage: exactCycle, rateLimited: true});
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.ok(!html.includes('usage-detail-cooldowns'), '详情页不再渲染独立 429 黄/红框');
  assert.ok(!html.includes('usage-qm-partial'), '详情页配额/积分卡不再重复渲染 429 脚注');
  assertStripPinnedAfterHead(html);

  assert.ok(strip.includes('class="usage-acct-consumption-strip"'), '双卡容器不应带 is-single');
  assert.ok(!strip.includes('usage-acct-consumption-strip is-single'));
  assert.equal((strip.match(/class="usage-consume-card/g) || []).length, 2, '应有今日卡与限流周期卡两张卡');
  assert.ok(strip.includes('class="usage-consume-card is-cycle is-exact is-rate-limited is-err" role="status"'), '整号 429 右卡应带 is-err 状态类');
  assert.ok(strip.includes('今日消耗'));
  assert.ok(strip.includes('class="usage-consume-card is-today"'), '今日卡应为静态卡片');
  assert.ok(!strip.includes('data-usage-acct-day='), '今日卡不再带选日触发属性');
  assert.ok(strip.includes('1.23M'), '今日卡应展示今日 Token');
  assert.ok(strip.includes('12 次调用 · 约 $1.23'));
  assert.ok(!strip.includes('点击查看今日明细'), '今日卡不再提示点击聚焦明细');
  assert.ok(strip.includes('整号 429 · 本周期消耗'), '右卡标题应融合整号 429 与本周期消耗');
  assert.ok(strip.includes('usage-consume-tag is-cd'), '右卡徽标应优先展示剩余倒计时');
  assert.ok(strip.includes('title="24h 限流周期"'), '倒计时徽标 title 应标注窗口时长');
  assert.ok(strip.includes('剩 20m'), '右卡应展示剩余倒计时');
  assert.ok(strip.includes('24h 限流周期'));
  assert.ok(strip.includes('36.80M'), '右卡主数值应展示精确周期已消耗 Token');
  assert.ok(strip.includes('整号限流冷却中 · 42 次调用 · 约 $12.34'), '右卡明细应写明整号限流冷却与调用费用');
  assert.ok(strip.includes('title="429 消耗周期起止时间（UTC+8）"'), '底栏应标注 429 消耗周期起止时间口径');
  assert.ok(strip.includes('周期 12-20 23:42 ~ 12-21 23:42'), '底栏应展示东八区 429 消耗周期起止时间');
  assert.ok(strip.includes('重置 12-21 23:42'), '底栏应展示恢复时间');
});

test('档位 A：今日卡不再随聚焦态变化（聚焦交互已移除）', () => {
  sandbox.state.usageAcctDay = todayKey;
  sandbox.state.usageAcctScope = 'day';
  const data = buildData({cycleUsage: exactCycle, rateLimited: true});
  const html = renderDetail(data);
  const strip = stripOf(html);
  assert.ok(strip.includes('class="usage-consume-card is-today"'));
  assert.ok(!strip.includes('is-active'));
  assert.ok(!strip.includes('aria-pressed'));
  assert.ok(!strip.includes('已聚焦今日明细'));
  assert.ok(!strip.includes('已聚焦'));
});

test('档位 B（estimated，无 429）：展示近 24h 预估周期卡 + 今日卡', () => {
  const data = buildData({engine: 'workbuddy_intl', cycleUsage: estimatedCycle, rateLimited: false});
  const html = renderDetail(data, 'workbuddy_intl');
  const strip = stripOf(html);

  assert.ok(!html.includes('usage-detail-cooldowns'), '未限流不应渲染 429 横幅');
  assert.ok(!strip.includes('usage-acct-consumption-strip is-single'));
  assert.equal((strip.match(/class="usage-consume-card/g) || []).length, 2);
  assert.ok(strip.includes('近 24h 消耗'));
  assert.ok(strip.includes('预估周期'));
  assert.ok(strip.includes('title="当前未触发 429，按近 24 小时滚动窗口推算"'));
  assert.ok(strip.includes('32.00M'));
  assert.ok(strip.includes('18 次调用'));
  assert.ok(strip.includes('12-20 23:42 起'));
  assert.ok(!strip.includes('usage-cd-cycle'));
});

test('档位 C（无 cycle_usage）：单卡 is-single，仅今日卡且无周期占位文案', () => {
  const data = buildData({cycleUsage: null, rateLimited: false});
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.ok(strip.includes('class="usage-acct-consumption-strip is-single"'), '无周期概念应加 is-single');
  assert.equal((strip.match(/class="usage-consume-card/g) || []).length, 1, '仅渲染今日消耗单卡');
  assert.ok(strip.includes('今日消耗'));
  assert.ok(strip.includes('class="usage-consume-card is-today"'));
  assert.ok(!strip.includes('data-usage-acct-day='));
  assert.ok(strip.includes('1.23M'));
  assert.ok(!strip.includes('本周期消耗'), '不得出现本周期占位文案');
  assert.ok(!strip.includes('近 24h 消耗'), '不得出现近 24h 占位文案');
  assert.ok(!strip.includes('预估周期'), '不得出现预估周期占位文案');
  assert.ok(!strip.includes('usage-consume-tag'));
  assert.ok(!strip.includes('is-cycle'));
});

test('左栏账号列表保持“今日 XX M”展示口径', () => {
  const data = buildData({cycleUsage: exactCycle, rateLimited: true});
  const model = api.buildUsageWorkbenchModel(data);
  const html = api.renderUsageMasterPaneHtml(data, model, {kind: 'account', engine: 'workbuddy', accountId: 'acct1'});
  assert.ok(html.includes('usage-nav-today mono'), '左栏应保留 usage-nav-today');
  assert.ok(html.includes('今日 1.23M'), '左栏账号行应继续展示今日 XX M');
});

test('单模型 429：右卡以部分模型 429 融合模型名、倒计时、精确周期与起止时间', () => {
  const modelCycle = {
    ...exactCycle,
    scope: 'model',
    model: 'deepseek-v4.1-flash',
    bucket: 'deepseek-v4.1-flash:24h',
    window_label: '24h 限流周期',
    total_tokens: 36800000,
    calls: 42,
    cost_usd: 12.34,
  };
  const cdCycle = {
    scope: 'model',
    model: 'deepseek-v4.1-flash',
    bucket: 'deepseek-v4.1-flash:24h',
    window_label: '24h 限流周期',
    since_ts: SINCE_TS,
    until_ts: UNTIL_TS,
    total_tokens: 36800000,
    calls: 42,
    cost_usd: 12.34,
  };
  const data = buildData({
    cycleUsage: modelCycle,
    rateLimited: true,
    cooldowns: [{model: 'deepseek-v4.1-flash', is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00', cycle_usage: cdCycle}],
  });
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.ok(!html.includes('usage-detail-cooldowns'), '详情页不再渲染独立 429 横幅');
  assertStripPinnedAfterHead(html);
  assert.equal((strip.match(/class="usage-consume-card/g) || []).length, 2, '仍应为今日卡 + 限流周期卡两张卡');
  assert.ok(strip.includes('class="usage-consume-card is-cycle is-exact is-rate-limited is-partial" role="status"'), '部分模型 429 右卡应带 is-partial 状态类');
  assert.ok(strip.includes('部分模型 429 · 本周期消耗'), '右卡标题应融合部分模型 429 与本周期消耗');
  assert.ok(strip.includes('usage-consume-tag is-cd'), '右卡徽标应优先展示剩余倒计时');
  assert.ok(strip.includes('剩 20m'));
  assert.ok(strip.includes('24h 限流周期'));
  assert.ok(strip.includes('36.80M'));
  assert.ok(strip.includes('限流 DeepSeek V4.1 Flash（其余可用） · 42 次调用 · 约 $12.34'), '右卡明细应写明限流模型、其余可用与调用费用');
  assert.ok(strip.includes('title="模型 deepseek-v4.1-flash'), '右卡明细 title 应带完整原始模型 ID');
  assert.ok(strip.includes('周期 12-20 23:42 ~ 12-21 23:42'));
  assert.ok(!strip.includes('usage-consume-models'), '单模型不应渲染多模型分项条');

  // 冷却项未带 cycle_usage 时，回退 cycleUsage.by_model 仍可标出模型。
  resetState();
  const fallbackData = buildData({
    cycleUsage: {...modelCycle, by_model: [{...cdCycle}]},
    rateLimited: true,
    cooldowns: [{model: 'deepseek-v4.1-flash', bucket: 'deepseek-v4.1-flash:24h', is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00'}],
  });
  const fallbackHtml = renderDetail(fallbackData);
  const fallbackStrip = stripOf(fallbackHtml);
  assert.ok(fallbackStrip.includes('部分模型 429 · 本周期消耗'), 'by_model 回退仍应展示部分模型 429 标题');
  assert.ok(fallbackStrip.includes('限流 DeepSeek V4.1 Flash（其余可用）'), 'by_model 回退应展示模型名与其余可用');
  assert.ok(fallbackStrip.includes('36.80M'), 'by_model 回退应展示模型周期已用 Token');
});

test('多模型同时 429：右卡保留主模型摘要并列出各模型倒计时与周期 Token 胶囊', () => {
  const m1 = {
    model: 'deepseek-v4.1-flash',
    bucket: 'deepseek-v4.1-flash:24h',
    window_label: '24h 限流周期',
    since_ts: SINCE_TS,
    until_ts: UNTIL_TS,
    total_tokens: 34290000,
    calls: 25,
    cost_usd: 1.48,
  };
  const m2 = {
    model: 'hy3',
    bucket: 'hy3:24h',
    window_label: '24h 限流周期',
    since_ts: SINCE_TS,
    until_ts: UNTIL_TS,
    total_tokens: 12100000,
    calls: 9,
    cost_usd: 0.52,
  };
  const multiCycle = {
    mode: 'exact',
    scope: 'model',
    model: 'deepseek-v4.1-flash',
    bucket: 'deepseek-v4.1-flash:24h',
    window_label: '24h 限流周期',
    since_ts: SINCE_TS,
    until_ts: UNTIL_TS,
    total_tokens: 34290000,
    calls: 25,
    cost_usd: 1.48,
    by_model: [m1, m2],
  };
  const data = buildData({
    cycleUsage: multiCycle,
    rateLimited: true,
    cooldowns: [
      {model: m1.model, is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00', cycle_usage: {...m1, scope: 'model'}},
      {model: m2.model, is_429: true, remaining_sec: 900, until_iso: '2026-12-21T23:20:00+08:00', cycle_usage: {...m2, scope: 'model'}},
    ],
  });
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.equal((strip.match(/class="usage-consume-card/g) || []).length, 2, '多模型分项不画嵌套卡片');
  assert.ok(strip.includes('部分模型 429 · 本周期消耗'));
  assert.ok(strip.includes('34.29M'), '主区域应展示主限流模型周期消耗');
  assert.ok(strip.includes('限流 DeepSeek V4.1 Flash（其余可用） · 25 次调用 · 约 $1.48'));
  assert.ok(strip.includes('class="usage-consume-models mono"'), '卡片底部应渲染多模型分项条');
  assert.equal((strip.match(/class="usage-consume-model-item"/g) || []).length, 2, '分项条应含 2 个模型小项');
  assert.ok(strip.includes('DeepSeek V4.1 Flash <em class="usage-consume-model-cd mono">剩 20m</em> <b class="mono">34.29M</b>'));
  assert.ok(strip.includes('HY3 <em class="usage-consume-model-cd mono">剩 15m</em> <b class="mono">12.10M</b>'));
  assert.ok(strip.includes('title="hy3 · 12-20 23:42 ~ 12-21 23:42 · 剩 15m · 本周期已用 12.10M"'), '分项 title 应带完整起止时间、倒计时与周期 Token');
});

test('部分模型 429 且 cycle_usage 暂未返回：右卡不退化 is-single，展示模型、倒计时与推算 24h 周期', () => {
  const data = buildData({
    cycleUsage: null,
    rateLimited: true,
    cooldowns: [{model: 'deepseek-v4.1-flash', is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00'}],
  });
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.ok(!strip.includes('usage-acct-consumption-strip is-single'), '限流态不得退化为单卡');
  assert.equal((strip.match(/class="usage-consume-card/g) || []).length, 2, '仍应并排渲染今日卡与限流周期卡');
  assert.ok(strip.includes('class="usage-consume-card is-cycle is-exact is-rate-limited is-partial" role="status"'));
  assert.ok(strip.includes('部分模型 429 · 本周期消耗'));
  assert.ok(strip.includes('剩 20m'), '无周期数据时仍应展示冷却倒计时');
  assert.ok(strip.includes('<div class="usage-consume-value mono">—</div>'), '周期消耗未就绪时主数值应显示 — 而不伪造 0');
  assert.ok(strip.includes('限流 DeepSeek V4.1 Flash · 其余/付费模型仍可用'), '无周期数据时应写明限流模型与其余可用');
  assert.ok(strip.includes('周期 12-20 23:42 ~ 12-21 23:42'), 'WorkBuddy 家族应按 until 回推 24h 周期起止时间');
  assert.ok(strip.includes('24h 限流周期'));
  assert.ok(strip.includes('重置 12-21 23:42'));
});

test('all 桶（scope=account）与预估近 24h 保持账号级汇总文案，不误标仅某模型', () => {
  const accountCycle = {
    ...exactCycle,
    scope: 'account',
    by_model: [
      {model: 'deepseek-v4.1-flash', total_tokens: 20000000, calls: 20, cost_usd: 6.0, since_ts: SINCE_TS, until_ts: UNTIL_TS, window_label: '24h 限流周期'},
      {model: 'hy3', total_tokens: 16800000, calls: 22, cost_usd: 6.34, since_ts: SINCE_TS, until_ts: UNTIL_TS, window_label: '24h 限流周期'},
    ],
  };
  const data = buildData({cycleUsage: accountCycle, rateLimited: true});
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.ok(strip.includes('整号 429 · 本周期消耗'), 'all 桶保持账号级整号 429 标题');
  assert.ok(strip.includes('整号限流冷却中 · 42 次调用 · 约 $12.34'), 'all 桶保持账号级调用与费用汇总');
  assert.ok(strip.includes('36.80M'));
  assert.ok(strip.includes('周期 12-20 23:42 ~ 12-21 23:42'));
  assert.ok(!strip.includes('usage-consume-scope'), 'all 桶不得出现仅某模型作用域文案');
  assert.ok(!strip.includes('usage-consume-models'), 'all 桶不得出现多模型分项条');
  assert.ok(!strip.includes('仅 DeepSeek'), 'all 桶不得误标仅某模型');

  resetState();
  const estData = buildData({engine: 'workbuddy_intl', cycleUsage: estimatedCycle, rateLimited: false});
  const estHtml = renderDetail(estData, 'workbuddy_intl');
  const estStrip = stripOf(estHtml);
  assert.ok(estStrip.includes('近 24h 消耗'));
  assert.ok(estStrip.includes('预估周期'));
  assert.ok(estStrip.includes('18 次调用'));
  assert.ok(!estStrip.includes('usage-consume-scope'), '预估周期不得出现仅某模型作用域文案');
  assert.ok(!estStrip.includes('usage-consume-models'), '预估周期不得出现多模型分项条');
  assert.ok(!estStrip.includes('仅 '), '预估周期不得误标仅某模型');
});

test('quotas_only 刷新合并保留已有 cycle_usage、token_usage 与 cd.cycle_usage，解除 429 时丢弃过期冷却周期', () => {
  const cdCycle = {
    scope: 'model',
    model: 'deepseek-v4.1-flash',
    bucket: 'deepseek-v4.1-flash:24h',
    window_label: '24h 限流周期',
    since_ts: SINCE_TS,
    until_ts: UNTIL_TS,
    total_tokens: 36800000,
    calls: 42,
    cost_usd: 12.34,
  };
  const oldCycle = {...exactCycle, source: 'cooldown'};
  const oldToken = {total_tokens: 5000000, calls: 20, models: [{model: 'deepseek-v4.1-flash', total_tokens: 5000000}]};
  const makeOldCard = () => ({
    engine: 'workbuddy_intl', logged_in: true, active_account_id: 'acct1', account_id: 'acct1',
    cycle_usage: oldCycle, token_usage: oldToken,
    cooldowns: [{scope: 'model', model: 'deepseek-v4.1-flash', bucket: 'deepseek-v4.1-flash:24h', until_iso: '2026-12-21T23:42:00+08:00', remaining_sec: 1200, is_429: true, cycle_usage: cdCycle}],
    accounts_quotas: [{
      account_id: 'acct1', is_active: true, logged_in: true, cycle_usage: oldCycle, token_usage: oldToken,
      cooldowns: [{scope: 'model', model: 'deepseek-v4.1-flash', bucket: 'deepseek-v4.1-flash:24h', until_iso: '2026-12-21T23:42:00+08:00', remaining_sec: 1200, is_429: true, cycle_usage: cdCycle}],
    }],
  });
  const analytics = {days: 7, daily: [], totals: {}};
  const seedCache = card => ({cache_schema_version: 2, analytics, usage: analytics, quotas: [card], custom_providers: [], gateways: [], active_cooldowns: []});
  sandbox.state.usageCache = seedCache(makeOldCard());
  sandbox.state.accountQuotas = {workbuddy_intl: {accounts: [makeOldCard().accounts_quotas[0]]}};
  const newCd = {scope: 'model', model: 'deepseek-v4.1-flash', bucket: 'deepseek-v4.1-flash:24h', until_iso: '2026-12-21T23:42:00+08:00', remaining_sec: 1200, is_429: true};
  const newCard = {
    engine: 'workbuddy_intl', logged_in: true, active_account_id: 'acct1', account_id: 'acct1',
    partial_rate_limited: true, rate_limited: true, cooldowns: [{...newCd}],
    accounts_quotas: [{account_id: 'acct1', is_active: true, logged_in: true, partial_rate_limited: true, rate_limited: true, cooldowns: [{...newCd}]}],
  };
  api.applyUsageSummary({days: 7, quotas_only: true, analytics: null, usage: null, quotas: [newCard], custom_providers: [], gateways: [], active_cooldowns: []}, 0, 0);
  const savedCard = sandbox.state.usageCache.quotas[0];
  assert.equal(savedCard.cycle_usage, oldCycle, 'quotas_only 应原位保留顶层卡 cycle_usage');
  assert.equal(savedCard.token_usage, oldToken, 'quotas_only 应保留顶层卡 token_usage');
  assert.equal(savedCard.accounts_quotas[0].cycle_usage, oldCycle, 'quotas_only 应原位保留子卡 cycle_usage');
  assert.equal(savedCard.accounts_quotas[0].token_usage, oldToken, 'quotas_only 应保留子卡 token_usage');
  assert.equal(savedCard.accounts_quotas[0].cooldowns[0].cycle_usage, cdCycle, '同 bucket+until 冷却项应继承旧 cd.cycle_usage');
  assert.equal(savedCard.cooldowns[0].cycle_usage, cdCycle, '顶层卡冷却项应继承旧 cd.cycle_usage');

  // 429 已解除：旧 source=cooldown 周期不再保留，避免过期精确周期继续上屏。
  sandbox.state.usageCache = seedCache(makeOldCard());
  sandbox.state.accountQuotas = {};
  const clearedCard = {
    engine: 'workbuddy_intl', logged_in: true, active_account_id: 'acct1', account_id: 'acct1',
    rate_limited: false, partial_rate_limited: false, cooldowns: [],
    accounts_quotas: [{account_id: 'acct1', is_active: true, logged_in: true, rate_limited: false, partial_rate_limited: false, cooldowns: []}],
  };
  api.applyUsageSummary({days: 7, quotas_only: true, analytics: null, usage: null, quotas: [clearedCard], custom_providers: [], gateways: [], active_cooldowns: []}, 0, 0);
  assert.equal(sandbox.state.usageCache.quotas[0].accounts_quotas[0].cycle_usage, undefined, '429 解除后不得保留过期 cooldown 精确周期');
  assert.equal(sandbox.state.usageCache.quotas[0].accounts_quotas[0].token_usage, oldToken, 'token_usage 仍应保留');
});

test('applyAccountCyclesToCache：WorkBuddy 国际站 account_cycles 合并回填缓存并正确上屏', () => {
  const cdCycle = {
    scope: 'model',
    model: 'deepseek-v4.1-flash',
    bucket: 'deepseek-v4.1-flash:24h',
    window_label: '24h 限流周期',
    since_ts: SINCE_TS,
    until_ts: UNTIL_TS,
    total_tokens: 36800000,
    calls: 42,
    cost_usd: 12.34,
  };
  const cache = {
    quotas: [{
      engine: 'workbuddy_intl', logged_in: true, active_account_id: 'acct1', account_id: 'acct1',
      accounts_quotas: [{account_id: 'acct1', logged_in: true, is_active: true}],
    }],
  };
  sandbox.state.accountQuotas = {workbuddy_intl: {accounts: [{account_id: 'acct1', logged_in: true, is_active: true}]}};
  const changed = api.applyAccountCyclesToCache(cache, [{
    engine: 'workbuddy',
    account_id: 'acct1',
    site: 'International',
    cycle_usage: exactCycle,
    cooldowns: [{scope: 'model', model: 'deepseek-v4.1-flash', bucket: 'deepseek-v4.1-flash:24h', until_iso: '2026-12-21T23:42:00+08:00', remaining_sec: 1200, is_429: true, cycle_usage: cdCycle}],
  }]);
  assert.equal(changed, true);
  assert.equal(cache.quotas[0].cycle_usage, exactCycle, '跨 WorkBuddy 家族 engine 应回填顶层激活卡');
  assert.equal(cache.quotas[0].accounts_quotas[0].cycle_usage, exactCycle, '应回填 accounts_quotas 子卡');
  assert.equal(sandbox.state.accountQuotas.workbuddy_intl.accounts[0].cycle_usage, exactCycle, '应回填 accountQuotas 账号桶');
  assert.equal(cache.quotas[0].accounts_quotas[0].cooldowns[0].cycle_usage, cdCycle, '带 cycle_usage 的活跃冷却应回填');

  // 合并后直接渲染国际站单账号详情，周期消耗应上屏。
  sandbox.state.usageCache = cache;
  sandbox.state.usageDays = 7;
  const model = api.buildUsageWorkbenchModel(cache);
  const html = api.renderUsageAccountDetail(cache, 'workbuddy_intl', 'acct1', model);
  assert.ok(html.includes('本周期消耗'), '国际站账号详情应渲染周期消耗卡');
  assert.ok(html.includes('36.80M'), '国际站账号详情应展示回填后的周期已用 Token');
});

test('今日消耗卡片构成拆解与双栏比例：补齐输入/缓存/输出/思考拆分、缓存率、主力模型条及 429 态 45:55 比例，零消耗优雅降级', () => {
  const data = buildData({
    cycleUsage: exactCycle,
    rateLimited: true,
    todayTokens: 143380000,
    cooldowns: [{model: 'deepseek-v4.1-flash', is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00'}],
  });
  data.analytics.daily[0].by_account[0] = {
    engine: 'workbuddy',
    account_id: 'acct1',
    total_tokens: 143380000,
    cost_usd: 4.11,
    calls: 88,
    input_tokens: 138500000,
    cached_tokens: 126100000,
    output_tokens: 4880000,
    models: [
      {model: 'deepseek-v4.1-flash', total_tokens: 111836400, cost_usd: 3.10, calls: 68, input_tokens: 108000000, cached_tokens: 99000000, output_tokens: 3836400},
      {model: 'glm-5', total_tokens: 31543600, cost_usd: 1.01, calls: 20, input_tokens: 30500000, cached_tokens: 27100000, output_tokens: 1043600},
    ],
  };
  const html = renderDetail(data);
  const strip = stripOf(html);

  assert.ok(strip.includes('data-strip-layout="weighted"'), '429 限流态应启用 weighted 45:55 列宽布局');
  assert.ok(strip.includes('usage-today-pill is-high mono'), '高缓存命中应渲染柔和绿调缓存率胶囊');
  assert.ok(strip.includes('缓存 91.0%'), '应按缓存命中 / 输入词元计算缓存率');
  assert.ok(strip.includes('class="usage-today-io mono"'), '应渲染今日输入/缓存/输出拆分格');
  assert.ok(!strip.includes('usage-today-io mono has-reasoning'), '无思考消耗时不应附加 has-reasoning 状态类');
  assert.ok(strip.includes('<span class="usage-today-io-item is-in" title="输入 Token 138.50M（含缓存命中 126.10M）"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>输入</span><b class="usage-io-v mono">138.50M</b></span>'), '输入项应展示语义色点、完整双字标签与数值');
  assert.ok(strip.includes('<span class="usage-today-io-item is-cache" title="缓存命中 Token 126.10M（复用已有上下文前缀）"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>缓存</span><b class="usage-io-v mono">126.10M</b></span>'), '缓存项应展示语义色点、完整双字标签与数值');
  assert.ok(strip.includes('<span class="usage-today-io-item is-out" title="输出 Token 4.88M"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>输出</span><b class="usage-io-v mono">4.88M</b></span>'), '输出项应展示语义色点、完整双字标签与数值');
  assert.ok(!strip.includes('is-think') && !strip.includes('>思<'), '无思考消耗时不应渲染思考项');
  assert.ok(!/入 <b>|缓 <b>|出 <b>|思 <b>/.test(strip), '不应残留旧版单字词元标签');
  assert.ok(strip.includes('class="usage-today-bar"'), '应渲染今日模型消耗占比细条');
  assert.ok(strip.includes('DeepSeek V4.1 Flash') && strip.includes('78%') && strip.includes('>+1</span>') && strip.includes('GLM-5 22%（31.54M）'), '底栏应展示 Top1 主力模型与 +N，title 保留全部模型明细');
  assert.ok(strip.includes('<span class="usage-today-since">今日 00:00 起</span>'), '底栏右侧应保留今日 00:00 起');

  // 含思考推理上报时：思考项独立并列展示，不混入输出口径。
  resetState();
  const reasoningData = buildData({
    cycleUsage: exactCycle,
    rateLimited: true,
    todayTokens: 143380000,
    cooldowns: [{model: 'deepseek-v4.1-flash', is_429: true, remaining_sec: 1200, until_iso: '2026-12-21T23:42:00+08:00'}],
  });
  reasoningData.analytics.daily[0].by_account[0] = {
    engine: 'workbuddy',
    account_id: 'acct1',
    total_tokens: 143380000,
    cost_usd: 4.11,
    calls: 88,
    input_tokens: 138500000,
    cached_tokens: 126100000,
    output_tokens: 4880000,
    reasoning_tokens: 784400,
    models: [
      {model: 'deepseek-v4.1-flash', total_tokens: 111836400, cost_usd: 3.10, calls: 68, input_tokens: 108000000, cached_tokens: 99000000, output_tokens: 3836400, reasoning_tokens: 784400},
      {model: 'glm-5', total_tokens: 31543600, cost_usd: 1.01, calls: 20, input_tokens: 30500000, cached_tokens: 27100000, output_tokens: 1043600},
    ],
  };
  const reasoningStrip = stripOf(renderDetail(reasoningData));
  assert.ok(reasoningStrip.includes('class="usage-today-io mono has-reasoning"'), '存在思考推理时应附加 has-reasoning 状态类');
  assert.ok(reasoningStrip.includes('<span class="usage-today-io-item is-think" title="思考推理 Token 784.4k（模型思维链消耗）"><span class="usage-io-k"><i class="usage-io-dot" aria-hidden="true"></i>思考</span><b class="usage-io-v mono">784.4k</b></span>'), '思考推理应作为独立指标格展示完整标签与数值');
  assert.ok(reasoningStrip.includes('思考推理 784.4k'), '容器 title 应包含独立的思考推理口径说明');
  assert.ok(!reasoningStrip.includes('输出 4.88M（含思考'), '不得把思考误写为输出子集');
  assert.ok(reasoningStrip.includes('<span class="usage-today-io-item is-out" title="输出 Token 4.88M">'), '输出项 title 不应包含思考推理');

  // 非限流预估态不启用 weighted；今日 0 消耗时不渲染冗余 0 值拆分与空模型条。
  resetState();
  const idleData = buildData({engine: 'workbuddy_intl', cycleUsage: estimatedCycle, rateLimited: false, todayTokens: 0});
  idleData.analytics.daily[0].by_account[0] = {
    engine: 'workbuddy_intl',
    account_id: 'acct1',
    total_tokens: 0,
    cost_usd: 0,
    calls: 0,
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    models: [],
  };
  const idleStrip = stripOf(renderDetail(idleData, 'workbuddy_intl'));
  assert.ok(!idleStrip.includes('data-strip-layout="weighted"'), '非 429 预估态应保持默认 50:50 对称网格');
  assert.ok(!idleStrip.includes('usage-today-pill'), '零消耗不渲染空缓存率胶囊');
  assert.ok(!idleStrip.includes('usage-today-io'), '零消耗不渲染冗余 0 值拆分行');
  assert.ok(!idleStrip.includes('usage-today-bar'), '零消耗不渲染空模型占比条');
  assert.ok(idleStrip.includes('<span>今日 00:00 起</span>'), '零消耗仍保留起算时间');
});

const failed = results.filter(item => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} tests passed`);
if (failed.length) process.exit(1);
