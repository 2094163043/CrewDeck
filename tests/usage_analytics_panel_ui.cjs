'use strict';
// W7-r2 + W8 统计页改版：直接校验 static/src/30_usage_analytics.js 与 static/app.css。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const staticRoot = path.resolve(__dirname, '../static');
const sourceModules = ['00_state_markdown.js', '10_shell_threads.js', '20_messages_modes.js', '30_usage_analytics.js', '40_settings_history.js'];
const appSrc = sourceModules.map(name => fs.readFileSync(path.join(staticRoot, 'src', name), 'utf8')).join('\n');
const usageSrc = fs.readFileSync(path.join(staticRoot, 'src', '30_usage_analytics.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(staticRoot, 'app.css'), 'utf8');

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
    toggleAttribute(name, force) {
      const next = force === undefined ? !Object.hasOwn(attrs, name) : Boolean(force);
      if (next) attrs[name] = ''; else delete attrs[name];
      return next;
    },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, replaceChildren() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }, contains() { return false; },
    matches() { return false; }, focus() {}, blur() {}, click() {}, scrollIntoView() {},
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  };
}

function createFixture() {
  const nodes = {};
  const ids = ['sheetBody', 'sheetOverlay', 'sheetTitle', 'refreshUsageBtn', 'toggleDrawerBtn', 'drawerDiff',
    'overviewDrawer', 'drawerShade', 'appShell', 'drawerPin', 'taskCount', 'drawerTasks', 'drawerProgress',
    'quotaCount', 'drawerRefresh', 'drawerQuotas'];
  for (const id of ids) nodes[id] = makeNode(id);
  nodes.sheetTitle.textContent = '用量与配额';
  nodes.sheetOverlay.hidden = true;
  const pending = [];
  const store = new Map();
  const quotaCalls = [];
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
    console, innerWidth: 1440, innerHeight: 900, navigator: {}, queueMicrotask: () => {},
    window: windowObj, document, location: { protocol: 'http:', host: 'test.invalid', hash: '' },
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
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
    queryEngineQuota = async engine => { __quotaCalls.push(['engine', engine]); return true; };
    queryAgyQuota = async () => { __quotaCalls.push(['agy']); return true; };
    loadEngineAccountQuotas = async engine => { __quotaCalls.push(['accounts', engine]); return true; };
    Object.assign(globalThis, {
      state, renderUsageAnalyticsPane, renderUsageRankingCard, renderUsageRankingContent,
      renderTrendPanel, modelBill, formatFriendlyModelName, renderCreditsBadge, renderUsageCreditsSummary,
      setUsageRankTab, toggleUsageRankMore, updateUsageRankingDom, refreshUsageView, refreshUsageAnalyticsOnly,
      openUsageSheet, changeUsageDays, applyUsageSummary, escapeHtml, __quotaCalls,
      renderUsageAccountDetail, renderAccountModelSectionHtml, resolveUsageModelBilling,
      normalizeUsageModels, getAccountRangeUsage, getAccountDailySeries
    });
  `;
  vm.runInNewContext("(() => {\n  'use strict';\n" + appSrc + '\n' + epilogue + '\n})();', Object.assign(ctx, { __quotaCalls: quotaCalls }));
  return { ctx, nodes, pending, store, quotaCalls, window: windowObj };
}

function baseAnalytics() {
  const daily = Array.from({ length: 7 }, (_, i) => ({
    date: `2026-12-${String(11 + i).padStart(2, '0')}`,
    tokens: 1700, input_tokens: 1000, cached_tokens: 300, output_tokens: 400, cost_usd: 0.17, turns: 1,
  }));
  const analytics = {
    days: 7,
    totals: { tokens: 11900, total_tokens: 11900, input_tokens: 7000, cached_tokens: 2100, output_tokens: 2800, cost_usd: 1.23, turns: 8, cache_hit_pct: 30 },
    daily,
    by_model: [
      { engine: 'claude', model: 'claude-sonnet-4-5-20250929', tokens: 6000, input_tokens: 4000, cached_tokens: 1000, output_tokens: 2000, cost_usd: 0.9, cost_known: true, turns: 4, pricing: { pricing_known: true, in_per_1m: 3, cache_per_1m: 0.3, out_per_1m: 15 } },
      { engine: 'workbuddy', model: 'gpt-5.4', tokens: 5900, input_tokens: 3000, cached_tokens: 1100, output_tokens: 800, cost_usd: 0.33, cost_known: true, turns: 4, workbuddy_credits: 12, pricing: { pricing_known: true, in_per_1m: 1, cache_per_1m: 0.1, out_per_1m: 2 } },
    ],
    by_engine: [
      { engine: 'claude', tokens: 6000, cost_usd: 0.9, turns: 4, cost_known: true },
      { engine: 'workbuddy', tokens: 5900, cost_usd: 0.33, turns: 4, workbuddy_credits: 12, cost_known: true },
    ],
    by_account: [
      { engine: 'claude', account_id: 'acct-1', account_name: 'Main', total_tokens: 6000, calls: 4, models: [
        { model: 'gemini-2.5-pro', input_tokens: 4000, cached_tokens: 1000, output_tokens: 2000, total_tokens: 6000 },
      ] },
    ],
    all_time_by_engine: [],
  };
  return analytics;
}

function baseCache({ credits = true } = {}) {
  const analytics = baseAnalytics();
  const quotas = [
    { engine: 'claude', name: 'Claude', logged_in: true, windows: [] },
    credits
      ? { engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits', credits_used: 120, credits_total: 880, credits_capacity: 1000, credits_used_pct: 12, windows: [] }
      : { engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, windows: [] },
  ];
  return { cache_schema_version: 2, analytics, usage: analytics, quotas, custom_providers: [], gateways: [], exit_traffic: { proxy_bytes: 1 } };
}

// ===== 静态契约 =====
// 1. 15 秒过期逻辑移除。
assert.ok(!usageSrc.includes('usageSummaryCheckedAt'), '源码不应再保留 usageSummaryCheckedAt 过期时间戳');
const openSheetBody = usageSrc.slice(usageSrc.indexOf('async function openUsageSheet'), usageSrc.indexOf('async function refreshUsageAnalyticsOnly'));
assert.ok(openSheetBody.length > 0, '缺少 openUsageSheet 函数');
assert.ok(!/15000|usageSummaryCheckedAt|Date\.now\(\)/.test(openSheetBody), 'openUsageSheet 不应再按 15 秒时间差判断过期');
assert.match(openSheetBody, /analytics_only|refreshUsageAnalyticsOnly/, '统计页打开弹窗应走独立统计请求');
assert.match(openSheetBody, /state\.usageAnalyticsStale/, '统计页打开弹窗应按显式过期标记判断');

// 2. 等效费用免责文案。
assert.match(usageSrc, /等效费用按官方单价折算，非实际支出/, '缺少等效费用免责文案');

// 3. 积分展示辅助。
assert.match(usageSrc, /function renderUsageCreditsSummary\s*\(/, '缺少积分汇总渲染');
assert.match(usageSrc, /function renderCreditsBadge\s*\(/, '缺少积分徽章渲染');
assert.match(usageSrc, /function quotaCreditsInfo\s*\(/, '缺少配额卡积分读取');

// 4. 按服务维度。
assert.match(usageSrc, /function usageRankTab\s*\(\)\s*\{[\s\S]*?'engine'/, 'usageRankTab 应支持 engine');
assert.match(usageSrc, /data-usage-rank-tab="\$\{id\}"/, '排行维度页签应使用数据驱动渲染');
assert.match(usageSrc, /\[\['model', '按模型'\], \['engine', '按服务'\], \['account', '按账号'\]\]/, '排行维度应包含按服务');
assert.match(usageSrc, /data-usage-engine-row=/, '按服务排行行缺少标识属性');
// 用户可见文案与 aria-label 不再出现「引擎」字样（积分引擎→积分服务、未知引擎→未知服务等）。
const usageCodeNoComments = usageSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
assert.ok(!/['"`][^'"`\n]*引擎[^'"`\n]*['"`]/.test(usageCodeNoComments), '用量面板源码字符串字面量不应再包含「引擎」');
assert.ok(!/>[^<]*引擎[^<]*</.test(usageCodeNoComments), '用量面板模板文案不应再包含「引擎」');
const updateRankBody = usageSrc.slice(usageSrc.indexOf('function updateUsageRankingDom'), usageSrc.indexOf('function redrawUsageRanking'));
assert.match(updateRankBody, /body\.innerHTML = bodyHtml/, '切换排行维度应只替换列表主体避免闪烁');

// 5. 友好模型名 + title + 转义。
assert.match(usageSrc, /function formatFriendlyModelName\s*\(/, '缺少 formatFriendlyModelName');
assert.match(usageSrc, /function modelMetadataDisplayName\s*\(/, '友好模型名应优先读取元数据展示名');
assert.match(usageSrc, /function modelBill\s*\([\s\S]*?title="\$\{escapeHtml\(rawId\)\}"/, '单价表模型名应带原始模型 ID title 并转义');
assert.match(usageSrc, /function renderUsageRankingContent\s*\([\s\S]*?title="\$\{escapeHtml\(rawModel\)\}"/, '排行模型名应带原始模型 ID title 并转义');

// 6. 独立 analytics_only 请求。
const analyticsOnlyBody = usageSrc.slice(usageSrc.indexOf('async function refreshUsageAnalyticsOnly'), usageSrc.indexOf('async function refreshUsageView'));
assert.ok(analyticsOnlyBody.length > 0, '缺少 refreshUsageAnalyticsOnly 函数');
assert.match(analyticsOnlyBody, /\/api\/usage\/summary\?days=\$\{days\}&analytics_only=1/, '统计刷新必须只请求 analytics_only=1');
assert.ok(!/startAgy|queryEngineQuota|queryAgyQuota|loadEngineAccountQuotas|force_quota|quotas_only/.test(analyticsOnlyBody), '统计刷新不得触发任何配额或账号查询');
assert.match(usageSrc, /window\.refreshUsageAnalyticsOnly\s*=\s*refreshUsageAnalyticsOnly/, '应向 window 暴露 refreshUsageAnalyticsOnly');
assert.match(usageSrc, /globalThis\.refreshUsageAnalyticsOnly\s*=\s*refreshUsageAnalyticsOnly/, '应向 globalThis 暴露 refreshUsageAnalyticsOnly');
assert.match(usageSrc, /window\.formatFriendlyModelName\s*=\s*formatFriendlyModelName/, '应向 window 暴露 formatFriendlyModelName');

// CSS 契约。
for (const key of ['usage-cost-disclaimer', 'usage-credits-summary', 'usage-credits-title', 'usage-credits-item', 'usage-credits-badge', 'usage-rank-engines']) {
  assert.ok(cssSrc.includes(key), `app.css 缺少 ${key}`);
}
assert.ok(!/transition:\s*all\b/.test(cssSrc), 'app.css 禁止 transition: all');
// app.css 经构建瘦身后会剥离注释，优先按 W8 注释定位，缺失时回退到 W8 统计页样式段起始选择器。
const w8Start = cssSrc.indexOf('/* ===== W8 统计页改版');
const w8FallbackStart = cssSrc.indexOf('.usage-cost-disclaimer {');
const w8From = w8Start >= 0 ? w8Start : w8FallbackStart;
const w8To = cssSrc.indexOf('.usage-workbench {', w8From);
const w8Css = cssSrc.slice(w8From, w8To > w8From ? w8To : undefined);
assert.ok(w8Css.length > 0, '缺少 W8 样式段');
assert.ok(!w8Css.includes('backdrop-filter'), 'W8 样式禁止毛玻璃');
assert.match(w8Css, /@media \(hover: hover\) and \(pointer: fine\)/, 'W8 新增 hover 应包裹在 hover 媒体查询内');
assert.match(w8Css, /@media \(max-width: 640px\)/, 'W8 缺少窄屏响应式规则');
const hoverMediaAt = w8Css.indexOf('@media (hover: hover) and (pointer: fine)');
const mobileMediaAt = w8Css.indexOf('@media (max-width: 640px)');
assert.ok(!w8Css.slice(0, hoverMediaAt).includes(':hover'), 'hover 规则不得出现在 hover 媒体查询之前');
assert.ok(!w8Css.slice(mobileMediaAt).includes(':hover'), 'hover 规则不得脱离 hover 媒体查询');
assert.ok(!/transition:\s*all\b/.test(w8Css), 'W8 样式禁止 transition: all');

(async () => {
  // 1. 打开统计页先展示缓存，不按时间自动过期；仅显式标记过期才补拉。
  {
    const { ctx, nodes, pending, quotaCalls } = createFixture();
    ctx.state.usageCache = baseCache();
    ctx.state.usageDays = 7;
    ctx.state.usageTab = 'analytics';
    ctx.state.usageStale = true;
    ctx.state.usageAnalyticsStale = false;
    await ctx.openUsageSheet(false, 'analytics');
    assert.equal(pending.length, 0, '缓存新鲜且统计未标脏时打开统计页不应发起网络请求');
    assert.match(nodes.sheetBody.innerHTML, /Claude Sonnet 4\.5/, '打开统计页应立即展示缓存中的友好模型名');
    ctx.state.usageAnalyticsStale = true;
    const refresh = ctx.openUsageSheet(false, 'analytics');
    assert.equal(pending.length, 1, '统计页被明确标脏后打开应补拉一次');
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1');
    assert.equal(pending[0].opts.silent, true);
    pending[0].resolve({ days: 7, analytics: { ...baseAnalytics(), totals: { ...baseAnalytics().totals, turns: 99 } } });
    assert.equal(await refresh, true);
    assert.equal(ctx.state.usageAnalyticsStale, false, '统计补拉成功后应清除过期标记');
    assert.equal(ctx.state.usageStale, true, '统计补拉不应清除配额过期标记');
    assert.equal(quotaCalls.length, 0, '统计页打开不应触发任何配额查询');
  }

  // 2. 等效费用免责文案渲染。
  {
    const { ctx } = createFixture();
    const cache = baseCache();
    ctx.state.usageCache = cache;
    ctx.state.usageDays = 7;
    const html = ctx.renderUsageAnalyticsPane(cache);
    assert.ok(html.includes('等效费用按官方单价折算，非实际支出'), '统计页应渲染等效费用免责文案');
    assert.match(html, /class="usage-cost-disclaimer"[^>]*>等效费用按官方单价折算，非实际支出/, '免责文案应带专用样式类');
    assert.match(ctx.renderTrendPanel(cache.analytics.daily, cache.analytics.totals, 7), /等效费用按官方单价折算，非实际支出/);
  }

  // 3. 积分徽章仍保留在排行行内，但默认消耗排行不再渲染顶部冗余积分汇总横条。
  {
    const { ctx } = createFixture();
    const cache = baseCache({ credits: true });
    ctx.state.usageCache = cache;
    ctx.state.usageDays = 7;
    ctx.state.usageRankTab = 'model';
    const html = ctx.renderUsageAnalyticsPane(cache);
    assert.doesNotMatch(html, /class="usage-credits-summary"/, '消耗排行默认不再渲染冗余积分汇总横条');
    assert.match(html, /class="usage-credits-badge/, '排行行内积分徽章应保持现状');
    assert.match(html, /WorkBuddy/, '排行仍应标明积分服务');
    assert.match(html, /(消耗 12 积分|已用 120 \/ 剩余 880 积分)/, '行内积分徽章应展示积分消耗或已用/剩余');
    assert.match(ctx.renderUsageCreditsSummary(cache.analytics, cache), /class="usage-credits-summary"/, '积分汇总函数保留供外部引用');
    const noCreditCache = baseCache({ credits: false });
    noCreditCache.analytics.by_model = noCreditCache.analytics.by_model.filter(row => row.engine !== 'workbuddy');
    noCreditCache.analytics.by_engine = noCreditCache.analytics.by_engine.filter(row => row.engine !== 'workbuddy');
    noCreditCache.usage = noCreditCache.analytics;
    ctx.state.usageCache = noCreditCache;
    const plainHtml = ctx.renderUsageAnalyticsPane(noCreditCache);
    assert.ok(!plainHtml.includes('usage-credits-summary'), '无积分数据时不应留下空的积分汇总框');
    assert.ok(!plainHtml.includes('usage-credits-badge'), '无积分数据时不应渲染空积分徽章');
    assert.ok(!/usage-credits-summary[^>]*>\s*<\/div>/.test(plainHtml), '积分汇总不得出现空容器');
  }

  // 4. 按引擎维度排行与切换。
  {
    const { ctx } = createFixture();
    const cache = baseCache();
    ctx.state.usageCache = cache;
    ctx.state.usageDays = 7;
    ctx.state.usageRankTab = 'model';
    const card = ctx.renderUsageRankingCard(cache.analytics, cache.analytics.by_model, cache.analytics);
    assert.match(card, /data-usage-rank-tab="model"[^>]*>按模型/, '排行应包含按模型页签');
    assert.match(card, /data-usage-rank-tab="engine"[^>]*>按服务/, '排行应包含按服务页签');
    assert.ok(!card.includes('按引擎'), '排行页签不应再出现「按引擎」');
    assert.match(card, /data-usage-rank-tab="account"[^>]*>按账号/, '排行应包含按账号页签');
    ctx.setUsageRankTab('engine');
    assert.equal(ctx.state.usageRankTab, 'engine');
    const engineHtml = ctx.renderUsageRankingContent(cache.analytics, cache.analytics.by_model, cache.analytics).bodyHtml;
    assert.match(engineHtml, /data-usage-engine-row="claude"/, '按引擎排行应列出 Claude');
    assert.match(engineHtml, /data-usage-engine-row="workbuddy"/, '按引擎排行应列出 WorkBuddy');
    assert.match(engineHtml, /6000 Tokens|6\.0k Tokens|6,000 Tokens/, '按引擎排行应展示 Token 数');
    assert.match(engineHtml, /\$0\.90|\$0\.9/, '按引擎排行应展示等效费用');
    assert.match(engineHtml, /4 轮/, '按引擎排行应展示调用轮次');
    assert.match(engineHtml, /usage-credits-badge/, '按引擎排行应展示积分');
    ctx.toggleUsageRankMore('engine');
    assert.equal(ctx.state.usageRankShowAll.engine, true, '按引擎维度应支持展开/收起');
  }

  // 5. 友好模型名、原始 ID title 与 XSS 转义。
  {
    const { ctx } = createFixture();
    assert.equal(ctx.formatFriendlyModelName('claude-sonnet-4-5-20250929'), 'Claude Sonnet 4.5');
    assert.equal(ctx.formatFriendlyModelName('gpt-5.4'), 'GPT-5.4');
    assert.equal(ctx.formatFriendlyModelName('gemini-2.5-pro'), 'Gemini 2.5 Pro');
    assert.equal(ctx.formatFriendlyModelName('deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash');
    assert.equal(ctx.formatFriendlyModelName('models/gemini-2.5-pro'), 'Gemini 2.5 Pro');
    assert.equal(ctx.formatFriendlyModelName('gpt-5.4', '官方展示名'), '官方展示名');
    ctx.state.modelMetadataOverrides = { 'gpt-5.4': { display_name: 'GPT 5.4 元数据名' } };
    assert.equal(ctx.formatFriendlyModelName('gpt-5.4'), 'GPT 5.4 元数据名', '应优先使用元数据展示名');
    ctx.state.modelMetadataOverrides = {};
    const cache = baseCache();
    ctx.state.usageCache = cache;
    const bill = ctx.modelBill(cache.analytics.by_model);
    assert.match(bill, /Claude Sonnet 4\.5/, '单价表应展示友好模型名');
    assert.match(bill, /GPT-5\.4/, '单价表应展示 GPT-5.4');
    assert.match(bill, /<td class="bill-model" title="claude-sonnet-4-5-20250929">/, '单价表应带原始模型 ID title');
    assert.match(bill, /<td class="bill-model" title="gpt-5\.4">/, '单价表 GPT 应带原始模型 ID title');
    const ranking = ctx.renderUsageRankingContent(cache.analytics, cache.analytics.by_model, cache.analytics).bodyHtml;
    assert.match(ranking, /<span class="rank-name" title="claude-sonnet-4-5-20250929">/, '排行应带原始模型 ID title');
    assert.match(ranking, /Claude Sonnet 4\.5/, '排行应展示友好模型名');
    const malicious = 'evil"><img src=x onerror=alert(1)>';
    const evilAnalytics = {
      ...cache.analytics,
      by_model: [{ ...cache.analytics.by_model[0], model: malicious, engine: 'claude' }],
    };
    const evilBill = ctx.modelBill(evilAnalytics.by_model);
    assert.ok(!evilBill.includes('<img'), '单价表 title 必须转义 XSS 载荷');
    assert.match(evilBill, /&lt;img/, '单价表应转义恶意模型 ID');
    const evilRanking = ctx.renderUsageRankingContent(evilAnalytics, evilAnalytics.by_model, evilAnalytics).bodyHtml;
    assert.ok(!evilRanking.includes('<img'), '排行 title 必须转义 XSS 载荷');
    assert.match(evilRanking, /&lt;img/, '排行应转义恶意模型 ID');
  }

  // 6. 统计刷新/切换天数统一走 analytics_only，绝不顺带拉配额。
  {
    const { ctx, nodes, pending, quotaCalls, window: win } = createFixture();
    nodes.sheetOverlay.hidden = false;
    ctx.state.usageCache = baseCache();
    ctx.state.usageDays = 7;
    ctx.state.usageTab = 'analytics';
    ctx.state.usageStale = true;
    ctx.state.usageAnalyticsStale = false;
    assert.equal(typeof win.refreshUsageAnalyticsOnly, 'function', 'window 应暴露 refreshUsageAnalyticsOnly');
    assert.equal(typeof ctx.refreshUsageAnalyticsOnly, 'function', 'globalThis 应暴露 refreshUsageAnalyticsOnly');

    const direct = ctx.refreshUsageAnalyticsOnly();
    assert.equal(pending.length, 1, 'refreshUsageAnalyticsOnly 应发起一次独立统计请求');
    assert.equal(pending[0].url, '/api/usage/summary?days=7&analytics_only=1');
    assert.equal(pending[0].opts.silent, true);
    assert.doesNotMatch(pending[0].url, /force_quota|quotas_only/);
    const before = ctx.state.usageCache;
    const nextAnalytics = { ...baseAnalytics(), totals: { ...baseAnalytics().totals, turns: 21 } };
    pending[0].resolve({
      days: 7, analytics: nextAnalytics, usage: nextAnalytics, analytics_only: true,
      quotas: [{ engine: 'agy', logged_in: true, updated_at: 99 }],
      custom_providers: [{ id: 'ignored' }], gateways: [{ id: 'ignored' }], exit_traffic: { proxy_bytes: 999 },
    });
    assert.equal(await direct, true);
    assert.equal(ctx.state.usageCache.analytics.totals.turns, 21, '应合并新统计数据');
    assert.equal(ctx.state.usageCache.usage, ctx.state.usageCache.analytics, 'usage 别名应指向同一统计对象');
    assert.equal(ctx.state.usageCache.quotas, before.quotas, '统计刷新不得覆盖配额快照');
    assert.equal(ctx.state.usageCache.custom_providers, before.custom_providers, '统计刷新不得覆盖渠道快照');
    assert.equal(ctx.state.usageCache.gateways, before.gateways, '统计刷新不得覆盖网关快照');
    assert.deepEqual(ctx.state.usageCache.exit_traffic, before.exit_traffic, '统计刷新不得覆盖出口快照');
    assert.equal(quotaCalls.length, 0, '统计刷新不应触发任何配额查询');
    assert.equal(pending.length, 1, '统计刷新不应发起额外请求');

    const manual = ctx.refreshUsageView(true, false, false);
    assert.equal(pending.length, 2, '手动刷新统计页应发一次 analytics_only');
    assert.equal(pending[1].url, '/api/usage/summary?days=7&analytics_only=1');
    pending[1].resolve({ days: 7, analytics: { ...nextAnalytics, totals: { ...nextAnalytics.totals, turns: 22 } } });
    assert.equal(await manual, true);
    assert.equal(ctx.state.usageCache.analytics.totals.turns, 22);
    assert.equal(quotaCalls.length, 0, '手动刷新统计页不应触发配额查询');

    const switchDays = ctx.changeUsageDays(30);
    assert.equal(pending.length, 3, '切换天数应发一次 analytics_only');
    assert.equal(pending[2].url, '/api/usage/summary?days=30&analytics_only=1&include_cycles=0', '切换天数应携带 include_cycles=0 跳过周期冗余扫描');
    const analytics30 = { ...baseAnalytics(), days: 30 };
    pending[2].resolve({ days: 30, analytics: analytics30, usage: analytics30, analytics_only: true });
    assert.equal(await switchDays, true);
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
    assert.equal(ctx.state.usageCache.quotas, before.quotas, '切换天数不得改动配额快照');
    assert.equal(quotaCalls.length, 0, '切换天数不应触发配额查询');
    assert.equal(pending.length, 3, '统计刷新与天数切换均不得顺带拉取全量配额');
  }

  // 7. WorkBuddy 原始模型 ID + 免费/付费计费徽标（含 site_models 回退与费用保留）。
  {
    const makeWbIntlCache = ({withBilling = true} = {}) => {
      const analytics = baseAnalytics();
      const models = [
        {
          model: 'deepseek-v4.1-flash', input_tokens: 2000, cached_tokens: 0, output_tokens: 1000,
          total_tokens: 3000, calls: 2, cost_usd: 0.12,
          ...(withBilling ? {billing: 'free', rate: 0, limited_free: true, rate_tag: '0× 限免'} : {}),
        },
        {
          model: 'deepseek-v4.1-flash-sg', input_tokens: 1200, cached_tokens: 0, output_tokens: 800,
          total_tokens: 2000, calls: 2, cost_usd: 0.56,
          ...(withBilling ? {billing: 'paid', rate: 0.03, limited_free: false, rate_tag: '0.03×'} : {}),
        },
      ];
      analytics.daily = analytics.daily.map((day, i) => (i === analytics.daily.length - 1
        ? {...day, by_account: [{engine: 'workbuddy_intl', account_id: 'intl-1', account_name: 'Intl', total_tokens: 5000, calls: 4, cost_usd: 0.68, models}]}
        : {...day, by_account: []}));
      analytics.by_account = [{engine: 'workbuddy_intl', account_id: 'intl-1', account_name: 'Intl', total_tokens: 5000, calls: 4, models}];
      analytics.totals = {...analytics.totals, total_tokens: 5000, tokens: 5000, input_tokens: 3200, cached_tokens: 0, output_tokens: 1800, cost_usd: 0.68, turns: 4};
      const quotas = [
        {engine: 'claude', name: 'Claude', logged_in: true, windows: []},
        {
          engine: 'workbuddy_intl', name: 'WorkBuddy Intl', logged_in: true, account_id: 'intl-1',
          site: 'International', display_mode: 'credits', credits_used: 1, credits_total: 99,
          credits_capacity: 100, credits_used_pct: 1, windows: [],
        },
      ];
      return {cache_schema_version: 2, analytics, usage: analytics, quotas, custom_providers: [], gateways: [], exit_traffic: {proxy_bytes: 1}};
    };
    const engines = [{
      id: 'workbuddy_intl',
      preset_models: [{id: 'deepseek-v4.1-flash-sg', label: 'Deepseek-V4.1-Flash', name: 'Deepseek-V4.1-Flash'}],
      site_models: {
        International: [
          {id: 'deepseek-v4.1-flash', label: 'Deepseek-V4.1-Flash', rate: 0, limited_free: true, billing: 'free', tag: '0× 限免'},
          {id: 'deepseek-v4.1-flash-sg', label: 'Deepseek-V4.1-Flash-SG', rate: 0.03, limited_free: false, billing: 'paid', tag: '0.03×'},
        ],
      },
    }];

    // 7a. 元数据 label 不得吞掉原始 ID 的变体后缀。
    {
      const {ctx} = createFixture();
      ctx.state.engines = engines;
      assert.notEqual(ctx.formatFriendlyModelName('deepseek-v4.1-flash-sg'), 'Deepseek-V4.1-Flash', '带后缀的原始模型 ID 不得被丢后缀的目录 label 覆盖');
      assert.match(ctx.formatFriendlyModelName('deepseek-v4.1-flash-sg'), /sg|Sg|SG/, '带后缀原始模型 ID 的变体后缀应保留');
      assert.equal(ctx.formatFriendlyModelName('deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash', '无引擎上下文基础模型名仍保持既有契约');
    }

    // 7b. 后端下发 billing 元数据时直接渲染原始 ID + 免费/付费徽标 + 等效费用。
    {
      const {ctx} = createFixture();
      ctx.state.engines = engines;
      ctx.state.usageDays = 7;
      ctx.state.usageCache = makeWbIntlCache({withBilling: true});
      const html = ctx.renderUsageAccountDetail(ctx.state.usageCache, 'workbuddy_intl', 'intl-1', null);
      assert.match(html, /<span class="usage-mt-name"[^>]*>deepseek-v4\.1-flash<\/span><span class="usage-mt-billing is-free">免费 0×<\/span>/, '免费模型应展示原始 ID 与免费 0× 徽标');
      assert.match(html, /<span class="usage-mt-name"[^>]*>deepseek-v4\.1-flash-sg<\/span><span class="usage-mt-billing is-paid">付费 0\.03×<\/span>/, '付费模型应展示原始 ID 与付费 0.03× 徽标');
      assert.ok(!html.includes('DeepSeek V4.1 Flash<'), 'WorkBuddy 模型明细不得改用空格美化名');
      assert.match(html, /\$0\.12/, '等效费用应正常显示');
      assert.match(html, /\$0\.56/, '等效费用应正常显示');
      assert.match(html, /title="deepseek-v4\.1-flash 免费 0× \d+(?:\.\d+)?%"/, '占比分段条 hover 应包含展示名与免费文案');
      assert.match(html, /title="deepseek-v4\.1-flash-sg 付费 0\.03× \d+(?:\.\d+)?%"/, '占比分段条 hover 应包含展示名与付费文案');
    }

    // 7c. 后端未传 billing 时从 state.engines 的 site_models.International 回退解析。
    {
      const {ctx} = createFixture();
      ctx.state.engines = engines;
      ctx.state.usageDays = 7;
      ctx.state.usageCache = makeWbIntlCache({withBilling: false});
      const html = ctx.renderUsageAccountDetail(ctx.state.usageCache, 'workbuddy_intl', 'intl-1', null);
      assert.match(html, /<span class="usage-mt-name"[^>]*>deepseek-v4\.1-flash<\/span><span class="usage-mt-billing is-free">免费 0×<\/span>/, '回退解析应得到免费 0× 徽标');
      assert.match(html, /<span class="usage-mt-name"[^>]*>deepseek-v4\.1-flash-sg<\/span><span class="usage-mt-billing is-paid">付费 0\.03×<\/span>/, '回退解析应得到付费 0.03× 徽标');
      const resolved = ctx.resolveUsageModelBilling('deepseek-v4.1-flash-sg', {engine: 'workbuddy_intl', accountId: 'intl-1'});
      assert.equal(resolved?.kind, 'paid', 'resolveUsageModelBilling 应返回付费类型');
      assert.equal(resolved?.text, '付费 0.03×', 'resolveUsageModelBilling 应返回付费 0.03×');
    }

    // 7d. 聚合复制模型行时保留计费元数据，跨天合并保留首个有效元数据。
    {
      const {ctx} = createFixture();
      ctx.state.engines = engines;
      const models = ctx.normalizeUsageModels([
        {model: 'deepseek-v4.1-flash', input_tokens: 10, output_tokens: 5, total_tokens: 15, cost_usd: 0.1, billing: 'free', rate: 0, limited_free: true, rate_tag: '0× 限免'},
        {model: 'deepseek-v4.1-flash', input_tokens: 20, output_tokens: 10, total_tokens: 30, cost_usd: 0.2, billing: 'paid', rate: 0.03, limited_free: false, rate_tag: '0.03×'},
      ]);
      assert.equal(models.length, 1);
      assert.equal(models[0].billing, 'free', '跨条合并应保留首个有效 billing');
      assert.equal(models[0].rate, 0, '跨条合并应保留首个有效 rate');
      assert.equal(models[0].limited_free, true, '跨条合并应保留首个有效 limited_free');
      assert.equal(models[0].rate_tag, '0× 限免', '跨条合并应保留首个有效 rate_tag');
      assert.equal(models[0].total_tokens, 45);
    }
  }

  console.log('W7-r2 + W8 统计页改版契约通过（15 秒逻辑移除 / 等效费用提示 / 积分展示 / 按引擎维度 / 友好模型名与转义 / analytics_only 独立请求）');
})().catch(err => { console.error(err); process.exitCode = 1; });
