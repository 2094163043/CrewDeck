'use strict';
// 用量与限额「红黄绿焦点层级 + 主从双栏 + 单账号模型堆叠趋势图」专项前端契约测试。
// 直接拼接 static/src 源码在 VM 中运行，独立可执行，不依赖外部浏览器。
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
  const classes = new Set();
  return {
    id, hidden: false, disabled: false, open: false, value: '', innerHTML: '', outerHTML: '', textContent: '',
    dataset: {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } },
    classList: {
      toggle(name, force) { const on = force === undefined ? !classes.has(name) : Boolean(force); if (on) classes.add(name); else classes.delete(name); return on; },
      add(name) { classes.add(name); },
      remove(...names) { for (const name of names) classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return Object.hasOwn(attrs, name) ? attrs[name] : null; },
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
  nodes.sheetOverlay.hidden = false;
  const pending = [];
  const store = new Map();
  const request = (url, opts = {}) => new Promise((resolve, reject) => {
    const entry = { url, opts };
    entry.resolve = value => { entry.settled = true; resolve(value); };
    entry.reject = error => { entry.settled = true; reject(error); };
    pending.push(entry);
  });

  // 模拟真实工作台的局部 DOM 骨架，验证主从切换只更新 .usage-detail-pane 而不重建外层。
  const detailEl = { innerHTML: '', scrollTop: 0 };
  const mobileBodyEl = { innerHTML: '', scrollTop: 0 };
  const navButtons = ['overview', 'account:agy:agy-main', 'account:agy:agy-2', 'account:codex:codex-main'].map(value => {
    const btn = makeNode();
    btn.dataset.usageSelect = value;
    return btn;
  });
  const masterEl = { scrollTop: 0, querySelectorAll: () => navButtons };
  const drawerTitleEl = { textContent: '' };
  const drawerEl = {
    attrs: {},
    classList: {
      _set: new Set(),
      toggle(name, on) { if (on) this._set.add(name); else this._set.delete(name); },
      remove(name) { this._set.delete(name); },
      contains(name) { return this._set.has(name); },
    },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    querySelector(selector) { return selector === '.usage-mobile-title' ? drawerTitleEl : null; },
  };
  const rootEl = {
    querySelector(selector) {
      if (selector === '[data-usage-master]') return masterEl;
      if (selector === '[data-usage-detail]') return detailEl;
      if (selector === '.usage-mobile-sheet-body') return mobileBodyEl;
      if (selector === '[data-usage-mobile-drawer]') return drawerEl;
      return null;
    },
  };
  nodes.sheetBody.querySelector = selector => selector === '[data-usage-workbench]' ? rootEl : null;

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
    addEventListener() {},
    matchMedia: q => ({
      matches: /max-width:\s*860px/.test(String(q)) ? windowObj.innerWidth <= 860 : false,
      addEventListener() {}, addListener() {}, removeEventListener() {},
    }),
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
    Object.assign(globalThis, {
      state, renderUsageSheetContent, renderUsageWorkbenchHtml, handleUsageChoice, applyUsageSummary,
      openUsageSheet, selectUsageWorkbenchItem, closeUsageMobileDrawer, fmtTokens, fmtUsd, fmtCompactCredit, fmtFocusCredit,
      getTodayDateKeyCn, getAccountDayUsage, buildUsageWorkbenchModel, renderUsageAccountDetail,
      renderUsageHeroGrid, syncUsageBreakpointLayout, updateUsageDetailDom,
      renderUsageRankingContent, renderUsageFocusAlert, renderUsageMasterPaneHtml, isUsageMobileLayout,
      renderUsageGlobalBar, renderUsageProviderDetail, renderAccountWindowMetric, refreshUsageView,
      accountQuotaSnapshot, resolveUsageSelection, renderUsageDetailHtml, editProviderBudget,
      resolveLowBalanceThreshold, resolveLowCreditThreshold, balanceHealth, editLowBalanceThresholds,
      saveLowBalanceThresholdForm, syncUsageRefreshFeedback, markQuotaCardRefreshDone,
      markProviderQuotaRefreshDone, clearProviderQuotaRefreshDone, applyQuotaRefreshButtonContent,
      formatQuotaResetSummary, formatQuotaResetShortSummary, formatFriendlyModelName,
      workbenchAccountDisplayName, buildAccountTrendContext, renderTrendPanel,
      renderTrendSvg, updateTrendSelection, handleTrendEvent, selectedUsageIndex
    });
  `;
  vm.runInNewContext("(() => {\n  'use strict';\n" + appSrc + '\n' + epilogue + '\n})();', ctx);
  return { ctx, nodes, pending, store, window: windowObj, detailEl, mobileBodyEl, drawerEl, rootEl };
}

function clickDataset(dataset) {
  const button = { dataset };
  const target = { closest: () => button };
  return target;
}

function accountBlock(html, value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<button[^>]*data-usage-select="${escaped}"[\\s\\S]*?</button>`));
  return match ? match[0] : '';
}

function buildUsageData() {
  const todayKey = (() => {
    const shifted = new Date(Date.now() + 8 * 3600 * 1000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  })();
  const shift = delta => {
    const [y, m, d] = todayKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  };
  const keys = Array.from({ length: 7 }, (_, i) => shift(i - 6));
  const oldDay = keys[2];
  const modelToday = 'gemini-4-neon';
  const modelOld = 'claude-sonnet-4-5-20250929';
  const modelOld2 = 'gpt-5.4';
  const daily = keys.map((dateKey) => {
    const isToday = dateKey === todayKey;
    const isOld = dateKey === oldDay;
    const agyModels = isOld
      ? [
          { model: modelOld, input_tokens: 600, cached_tokens: 100, output_tokens: 200, reasoning_tokens: 0, total_tokens: 800, calls: 2, cost_usd: 0.8 },
          { model: modelOld2, input_tokens: 100, cached_tokens: 0, output_tokens: 100, reasoning_tokens: 0, total_tokens: 200, calls: 1, cost_usd: 0.2 },
        ]
      : [{ model: modelToday, input_tokens: 500, cached_tokens: 100, output_tokens: 200, reasoning_tokens: 0, total_tokens: isToday ? 1500 : 700, calls: 2, cost_usd: 0.5 }];
    const agyTokens = agyModels.reduce((sum, m) => sum + m.total_tokens, 0);
    const wbTokens = isToday ? 1000 : 300;
    const tokens = agyTokens + wbTokens;
    return {
      date: dateKey,
      tokens,
      input_tokens: Math.round(tokens * 0.7),
      cached_tokens: Math.round(tokens * 0.2),
      output_tokens: Math.round(tokens * 0.3),
      cost_usd: Number((tokens / 10000).toFixed(4)),
      turns: 3,
      by_account: [
        {
          engine: 'agy', account_id: 'agy-main', account_name: 'Antigravity 主号',
          total_tokens: agyTokens, input_tokens: Math.round(agyTokens * 0.7), cached_tokens: Math.round(agyTokens * 0.2),
          output_tokens: Math.round(agyTokens * 0.3), cost_usd: 0.5, turns: 2, calls: 2, models: agyModels,
        },
        {
          engine: 'workbuddy', account_id: 'wb-main', account_name: 'WB 主号',
          total_tokens: wbTokens, input_tokens: Math.round(wbTokens * 0.7), cached_tokens: Math.round(wbTokens * 0.2),
          output_tokens: Math.round(wbTokens * 0.3), cost_usd: 0.1, turns: 1, calls: 1,
          models: [{ model: 'deepseek-v4.1-flash', input_tokens: wbTokens, cached_tokens: 0, output_tokens: 0, total_tokens: wbTokens, calls: 1, cost_usd: 0.1 }],
        },
        {
          engine: 'agy', account_id: 'agy-2', account_name: 'Antigravity 备用号',
          total_tokens: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, cost_usd: 0, turns: 0, calls: 0, models: [],
        },
      ],
      by_engine: [], by_model: [],
    };
  });
  const totalTokens = daily.reduce((sum, day) => sum + day.tokens, 0);
  const todayTokens = daily.at(-1).tokens;
  const costUsd = Number(daily.reduce((sum, day) => sum + day.cost_usd, 0).toFixed(4));
  const analytics = {
    days: 7,
    totals: { total_tokens: totalTokens, today_tokens: todayTokens, input_tokens: Math.round(totalTokens * 0.7), cached_tokens: Math.round(totalTokens * 0.2), output_tokens: Math.round(totalTokens * 0.3), cost_usd: costUsd, turns: daily.length * 3, cache_hit_pct: 22.2 },
    daily,
    by_model: [
      { engine: 'agy', model: modelToday, tokens: 2200, total_tokens: 2200, input_tokens: 1500, cached_tokens: 300, output_tokens: 600, cost_usd: 1.5, cost_known: true, turns: 6 },
    ],
    by_engine: [
      { engine: 'agy', tokens: 3000, cost_usd: 2.0, turns: 8 },
      { engine: 'workbuddy', tokens: 2400, cost_usd: 0.6, turns: 6, workbuddy_credits: 12 },
    ],
    by_account: [
      { engine: 'agy', account_id: 'agy-main', account_name: 'Antigravity 主号', total_tokens: 3000, calls: 8, models: [] },
    ],
  };
  const quotas = [
    {
      engine: 'agy', name: 'Antigravity', logged_in: true, plan: 'Ultra', account: 'main@example.com', account_count: 2,
      active_account_id: 'agy-main', updated_at: Date.now() - 60000,
      windows: [
        { label: 'Gemini · 5h', window: '5h', used_pct: 20 },
        { label: 'Gemini · weekly', window: 'weekly', used_pct: 40 },
      ],
      accounts_quotas: [
        { account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true, plan: 'Ultra', rate_limited: true, windows: [
          { label: 'Gemini · 5h', window: '5h', used_pct: 20 },
          { label: 'Gemini · weekly', window: 'weekly', used_pct: 40 },
        ], updated_at: Date.now() - 60000 },
        { account_id: 'agy-2', account_label: 'Antigravity 备用号', is_active: false, logged_in: true, plan: 'Pro', windows: [
          { label: 'Gemini · 5h', window: '5h', used_pct: 50 },
          { label: 'Gemini · weekly', window: 'weekly', used_pct: 60 },
        ], updated_at: Date.now() - 120000 },
      ],
    },
    {
      engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits', plan: '中国站', account: 'wb@example.com', account_count: 1,
      credits_total: 6904.11, credits_capacity: 10000, credits_used_pct: 31,
      windows: [], updated_at: Date.now() - 90000,
      accounts_quotas: [
        { account_id: 'wb-main', account_label: 'WB 主号', is_active: true, logged_in: true, display_mode: 'credits', credits_total: 6904.11, credits_capacity: 10000, credits_used_pct: 31, windows: [], updated_at: Date.now() - 90000 },
      ],
    },
    {
      engine: 'codex', name: 'Codex', logged_in: true, plan: 'Pro', account: 'codex@example.com', account_count: 1,
      active_account_id: 'codex-main', updated_at: Date.now() - 120000,
      windows: [
        { label: '5 小时窗口', window: '5h', used_pct: 100 },
        { label: '7 天周限额', window: 'weekly', used_pct: 50 },
      ],
      accounts_quotas: [
        { account_id: 'codex-main', account_label: 'Codex 主号', is_active: false, logged_in: true, plan: 'Pro', windows: [
          { label: '5 小时窗口', window: '5h', used_pct: 100 },
          { label: '7 天周限额', window: 'weekly', used_pct: 50 },
        ], updated_at: Date.now() - 120000 },
      ],
    },
  ];
  const activeCooldowns = [
    { engine: 'agy', scope: 'account', bucket: 'all', model: '', account_id: 'agy-main', remaining_sec: 120, until_cn: '12:00', until_iso: new Date(Date.now() + 120000).toISOString(), reason: '429' },
  ];
  return { analytics, quotas, activeCooldowns, todayKey, oldDay, modelToday, modelOld, modelOld2 };
}

(async () => {
  const data = buildUsageData();
  const { ctx, nodes, detailEl, mobileBodyEl, drawerEl, window: win } = createFixture();

  // 1. 顶栏状态胶囊 + 刷新按钮，且无旧顶部双 Tab 割裂。
  ctx.state.engineAccounts = {
    agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }, { id: 'agy-2', name: 'Antigravity 备用号' }] },
    workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WB 主号' }] },
    codex: { active: 'codex-main', items: [{ id: 'codex-main', name: 'Codex 主号' }] },
  };
  ctx.state.accountQuotas = {};
  ctx.state.usageDays = 7;
  ctx.state.usageCache = {
    cache_schema_version: 2,
    analytics: data.analytics,
    usage: data.analytics,
    quotas: data.quotas,
    custom_providers: [],
    gateways: [],
    active_cooldowns: data.activeCooldowns,
  };
  const html = ctx.renderUsageSheetContent();
  assert.match(html, /class="usage-topbar"/, '缺少顶部状态栏 .usage-topbar');
  assert.match(html, /class="usage-status-pill is-err"/, '存在 429/耗尽时状态胶囊应标红');
  assert.match(html, /class="usage-status-pill[^"]*"[^>]*>● 1 个(?:整号 )?429 · 1 个已用完/, '状态胶囊应汇总 429 与已用完账号');
  assert.doesNotMatch(html, /class="usage-top-row"|data-usage-tab=|class="usage-global-bar"/, '新工作台不应再出现旧顶部双 Tab 或旧汇总条');

  // 2. 右侧默认总览：异常置顶告警卡 + 3 张 Hero 卡 + 下半趋势排行。
  assert.match(html, /class="usage-focus-alert is-err is-multiline"/, '默认总览缺少异常置顶告警卡');
  const alertHtml = (html.match(/<div class="usage-focus-alert[\s\S]*?<\/div>\s*<\/div>/) || [''])[0];
  assert.match(html, /class="usage-ab-badge is-err">429 限流</, '告警卡应分行展示 429 限流徽标');
  assert.match(html, /class="usage-ab-badge is-err">已用完</, '告警卡应分行展示已用完徽标');
  assert.equal((html.match(/class="usage-ab-row"/g) || []).length, 2, '429 与已用完应拆为两行独立展示');
  assert.match(html, /<span class="usage-ab-strong">Antigravity 主号<\/span> 429/, '告警卡应列出 429 账号');
  assert.match(html, /<span class="usage-ab-strong">Codex 主号<\/span>[^<]*(?:<span class="usage-ab-nowrap">)?已用完/, '告警卡应列出耗尽账号');
  assert.doesNotMatch(html, /class="usage-ab-actions"|data-usage-switch-acct|查看该号|查看 [^<]*<\/button>|切至/, '告警卡不得渲染右侧查看/切至按钮区');
  assert.doesNotMatch(html, /等\s*\d+\s*个账号|最早剩/, '告警卡不得折叠为等 N 个账号或使用最早剩');
  assert.ok(alertHtml.length > 0);
  assert.match(html, /class="usage-hero-grid"/, '总览缺少 Hero 卡组');
  assert.equal((html.match(/class="usage-hero-card"/g) || []).length, 3, 'Hero 卡组应固定 3 张卡');
  const heroHtml = (html.match(/<div class="usage-hero-grid">[\s\S]*?<div class="usage-lower-panel"/) || [''])[0];
  assert.match(heroHtml, /6,904/, 'Hero 积分应取整显示 6,904');
  assert.doesNotMatch(heroHtml, /6,?904\.\d+/, 'Hero 积分不得出现 .11 等碎小数');
  assert.match(html, /class="usage-lower-panel"/, '总览缺少下半趋势与排行容器');
  assert.match(html, /data-usage-detail-overview/, '默认右侧应渲染全局总览');
  assert.match(html, /class="usage-nav-overview is-selected"[^>]*data-usage-select="overview"[^>]*aria-pressed="true"/, '左侧默认应选中总览');

  // 3. 左侧吸顶容器与红黄绿三档账号视觉。
  assert.match(html, /class="usage-master-sticky"/, '左侧缺少总览吸顶容器');
  const criticalAgy = accountBlock(html, 'account:agy:agy-main');
  assert.match(criticalAgy, /class="usage-nav-item is-critical[^"]*"/, '429 账号应归入 is-critical');
  assert.match(criticalAgy, /usage-tag is-err">(?:整号 )?429</, '429 账号应带 429 标签');
  assert.match(criticalAgy, /class="usage-mini-bar"[^>]*><i class="is-err"/, 'critical 账号进度条应使用 is-err');
  assert.doesNotMatch(criticalAgy, /class="is-ok"/, 'critical 账号不得出现翠绿进度条');
  const criticalCodex = accountBlock(html, 'account:codex:codex-main');
  assert.match(criticalCodex, /class="usage-nav-item is-critical[^"]*"/, '0% 耗尽账号应归入 is-critical');
  assert.match(criticalCodex, /usage-tag is-err">已用完</, '耗尽账号应带已用完标签');
  assert.match(criticalCodex, /class="usage-mini-bar"[^>]*><i class="is-err"/, '耗尽账号进度条应使用 is-err');
  assert.doesNotMatch(criticalCodex, /class="is-ok"/, '耗尽账号不得画绿进度条');
  const activeWb = accountBlock(html, 'account:workbuddy:wb-main');
  assert.match(activeWb, /class="usage-nav-item is-active[^"]*"/, '活跃积分账号应归入 is-active');
  assert.ok(activeWb.includes('6,904 积分'), 'is-active 账号应突显取整后的可用积分');
  assert.ok(activeWb.includes(`今日 ${ctx.fmtTokens(1000)}`), 'is-active 账号应突显今日 Token 消耗');
  const idleAgy2 = accountBlock(html, 'account:agy:agy-2');
  assert.match(idleAgy2, /class="usage-nav-item is-idle[^"]*"/, '无消耗非当前账号应归入 is-idle');
  assert.match(idleAgy2, /待命/, 'is-idle 账号应降噪显示待命');
  assert.ok(!idleAgy2.includes('usage-mini-bar'), 'is-idle 账号不应绘制进度条');

  // 3.1 按账号排行展开的模型明细行：完整中文标签 + 语义色点 + 口径 title，且思考项仅在有值时独立并列。
  {
    const { ctx } = createFixture();
    const an = {
      days: 7, totals: {}, daily: [],
      by_account: [{
        engine: 'agy', account_id: 'acct-split', account_name: '拆分验收号', total_tokens: 2500, calls: 2,
        models: [
          { model: 'gemini-4-neon', input_tokens: 1500, cached_tokens: 300, output_tokens: 600, reasoning_tokens: 0, total_tokens: 2100, calls: 1, cost_usd: 0.5 },
          { model: 'deepseek-v4.1-flash', input_tokens: 200, cached_tokens: 50, output_tokens: 200, reasoning_tokens: 320, total_tokens: 400, calls: 1, cost_usd: 0.1 },
        ],
      }],
    };
    ctx.state.usageRankTab = 'account';
    ctx.state.usageCache = { cache_schema_version: 2, analytics: an, usage: an, quotas: [], custom_providers: [], gateways: [], active_cooldowns: [] };
    const body = ctx.renderUsageRankingContent(an, [], an).bodyHtml;
    const modelRows = body.match(/<div class="usage-by-account-model-row">[\s\S]*?<\/div>/g) || [];
    assert.equal(modelRows.length, 2, '按账号排行展开后应渲染 2 条模型明细行');
    const [plainRow, reasoningRow] = modelRows;

    // 无思考分支：四项指标均为完整中文标签 + 语义色点 + 口径 title，不出现思考项。
    assert.ok(plainRow.includes('<span class="usage-by-account-model-fig is-in" title="输入 Token 1.5k（含缓存命中 300）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输入</span> <b class="mono">1.5k</b></span>'), '输入项应带 is-in 语义类、色点、完整标签与含缓存命中口径 title');
    assert.ok(plainRow.includes('<span class="usage-by-account-model-fig is-cache" title="缓存命中 Token 300（复用已有上下文前缀）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">缓存</span> <b class="mono">300</b></span>'), '缓存项应带 is-cache 语义类、色点、完整标签与复用前缀口径 title');
    assert.ok(plainRow.includes('<span class="usage-by-account-model-fig is-out" title="输出 Token 600"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输出</span> <b class="mono">600</b></span>'), '输出项应带 is-out 语义类、色点、完整标签与独立输出口径 title');
    assert.ok(plainRow.includes('<span class="usage-by-account-model-fig is-total" title="总 Token 2.1k（输入 + 输出，缓存命中包含在输入内）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">总计</span> <b class="mono">2.1k</b></span>'), '总计项应带 is-total 语义类、色点、完整标签与总 Token 口径 title');
    assert.ok(!plainRow.includes('is-think') && !plainRow.includes('>思考<'), '无 reasoning_tokens 时不应渲染思考项');
    assert.equal((plainRow.match(/<i class="usage-io-dot" aria-hidden="true"><\/i>/g) || []).length, 4, '无思考分支应恰好渲染 4 个语义色点');
    assert.doesNotMatch(plainRow, /<span class="usage-by-account-model-fig">(输入|缓存|输出|思考|总计) <b/, '不应残留旧版无类名、无色点、无 title 的模型明细指标项');

    // 含思考分支：思考项独立并列展示，输出数值与口径不被并入思考。
    assert.ok(reasoningRow.includes('<span class="usage-by-account-model-fig is-in" title="输入 Token 200（含缓存命中 50）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输入</span> <b class="mono">200</b></span>'), '含思考行输入项应带含缓存命中口径 title');
    assert.ok(reasoningRow.includes('<span class="usage-by-account-model-fig is-cache" title="缓存命中 Token 50（复用已有上下文前缀）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">缓存</span> <b class="mono">50</b></span>'), '含思考行缓存项应带复用前缀口径 title');
    assert.ok(reasoningRow.includes('<span class="usage-by-account-model-fig is-out" title="输出 Token 200"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">输出</span> <b class="mono">200</b></span>'), '含思考行输出项数值与口径应保持独立');
    assert.ok(reasoningRow.includes('<span class="usage-by-account-model-fig is-think" title="思考推理 Token 320（独立上报字段，模型思维链消耗，非输出子集）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">思考</span> <b class="mono">320</b></span>'), '有 reasoning_tokens 时应渲染带独立上报与非输出子集口径的思考项');
    assert.ok(reasoningRow.includes('<span class="usage-by-account-model-fig is-total" title="总 Token 400（输入 + 输出，缓存命中包含在输入内）"><i class="usage-io-dot" aria-hidden="true"></i><span class="usage-io-k">总计</span> <b class="mono">400</b></span>'), '含思考行总计项应保持总 Token 口径');
    assert.ok(reasoningRow.indexOf('is-think') < reasoningRow.indexOf('is-total'), '思考项应位于输出之后、总计之前独立并列');
    assert.equal((reasoningRow.match(/<i class="usage-io-dot" aria-hidden="true"><\/i>/g) || []).length, 5, '含思考分支应恰好渲染 5 个语义色点');
    assert.ok(!reasoningRow.includes('输出 200（含思考') && !reasoningRow.includes('输出 Token 200（含思考'), '不得把思考误写成输出子集');
  }

  // 3.2 独立积分池：WorkBuddy 国内/国际与 Qoder 各自独立成卡，绝不跨池相加；真实倍率折算次数。
  {
    const { ctx } = createFixture();
    ctx.state.engines = [
      { id: 'agy', name: 'Antigravity' },
      { id: 'workbuddy', name: 'WorkBuddy 国内' },
      { id: 'workbuddy_intl', name: 'WorkBuddy 国际' },
      { id: 'qoder', name: 'Qoder' },
    ];
    ctx.state.engineAccounts = {
      agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }] },
      workbuddy: { active: 'wb-cn', items: [{ id: 'wb-cn', name: '国内主号' }] },
      workbuddy_intl: { active: 'wb-intl', items: [{ id: 'wb-intl', name: '国际主号' }] },
      qoder: { active: 'qd-1', items: [{ id: 'qd-1', name: 'Qoder 主号' }] },
    };
    ctx.state.accountQuotas = {};
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = { kind: 'overview' };
    const cnHint = { model: 'deepseek-v4.1-flash', rate: 0.11, rate_tag: '0.11×' };
    const intlHint = { model: 'deepseek-v4.1-flash-sg', rate: 0.03, rate_tag: '0.03×' };
    const poolQuotas = [
      {
        engine: 'agy', name: 'Antigravity', logged_in: true, plan: 'Ultra', active_account_id: 'agy-main',
        windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }], updated_at: Date.now(),
        accounts_quotas: [{ account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true,
          windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }] }],
      },
      {
        engine: 'workbuddy', name: 'WorkBuddy 国内', logged_in: true, display_mode: 'credits', active_account_id: 'wb-cn',
        credits_total: 6015, credits_capacity: 10000, windows: [], updated_at: Date.now(), credit_rate_hint: cnHint,
        accounts_quotas: [{ account_id: 'wb-cn', account_label: '国内主号', is_active: true, logged_in: true,
          display_mode: 'credits', credits_total: 6015, credits_capacity: 10000, windows: [], credit_rate_hint: cnHint }],
      },
      {
        engine: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, display_mode: 'credits', active_account_id: 'wb-intl',
        credits_total: 640, credits_capacity: 2000, windows: [], updated_at: Date.now(), credit_rate_hint: intlHint,
        accounts_quotas: [{ account_id: 'wb-intl', account_label: '国际主号', is_active: true, logged_in: true,
          display_mode: 'credits', credits_total: 640, credits_capacity: 2000, windows: [], credit_rate_hint: intlHint }],
      },
      {
        engine: 'qoder', name: 'Qoder', logged_in: true, display_mode: 'credits', active_account_id: 'qd-1',
        credits_total: 500, credits_capacity: 2000, windows: [], updated_at: Date.now(),
        accounts_quotas: [{ account_id: 'qd-1', account_label: 'Qoder 主号', is_active: true, logged_in: true,
          display_mode: 'credits', credits_total: 500, credits_capacity: 2000, windows: [] }],
      },
    ];
    const poolAnalytics = {...data.analytics, days: 7, by_account: []};
    const poolCache = {
      cache_schema_version: 2, analytics: poolAnalytics, usage: poolAnalytics,
      quotas: poolQuotas, custom_providers: [], gateways: [], active_cooldowns: [],
    };
    ctx.state.usageCache = poolCache;
    const page = ctx.renderUsageSheetContent();
    const hero = (page.match(/<div class="usage-hero-grid[^"]*">[\s\S]*?<div class="usage-lower-panel"/) || [''])[0];
    assert.ok(hero.length > 0, '总览应渲染 Hero 卡组');
    const poolCards = [...hero.matchAll(/data-credit-pool="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(poolCards, ['workbuddy', 'workbuddy_intl', 'qoder'], '三个积分引擎应各自独立成池且顺序稳定');
    assert.equal((hero.match(/class="usage-hero-card"/g) || []).length, 5, '3 个积分池 + 订阅余量 + 今日消耗应共 5 张 Hero 卡');
    assert.match(hero, /class="usage-hero-grid is-cols-many"/, '5 张及以上 Hero 卡应使用多列换行栅格修饰类');
    const poolCard = key => {
      const at = hero.indexOf(`data-credit-pool="${key}"`);
      if (at < 0) return '';
      const start = hero.lastIndexOf('<div class="usage-hero-card"', at);
      const next = hero.indexOf('<div class="usage-hero-card"', at + 1);
      return hero.slice(start, next < 0 ? undefined : next);
    };
    const cnCard = poolCard('workbuddy');
    assert.match(cnCard, /title="WorkBuddy 国内剩余积分">WorkBuddy 国内 · 积分</, '国内积分池标题应写明站点');
    assert.ok(cnCard.includes('6,015'), '国内池应只展示本池 6,015 积分');
    assert.ok(cnCard.includes('<span class="usage-hc-rate-core">约可调 54.7k 次 · 0.11×</span>'), '国内池核心折算次数与 0.11× 倍率应前置锁定且完整展示');
    assert.ok(cnCard.includes('<span class="usage-hc-rate-model">· DS V4.1 Flash</span>'), '国内池模型名应紧凑简写后置展示');
    assert.ok(cnCard.includes('title="按 DeepSeek V4.1 Flash (0.11×) 折算约可调用 54,681 次"'), '国内池折算行 title 应给出完整精确次数与未缩写模型名');
    const intlCard = poolCard('workbuddy_intl');
    assert.match(intlCard, /title="WorkBuddy 国际剩余积分">WorkBuddy 国际 · 积分</, '国际积分池标题应写明站点');
    assert.ok(intlCard.includes('640'), '国际池应只展示本池 640 积分');
    assert.ok(intlCard.includes('<span class="usage-hc-rate-core">约可调 21.3k 次 · 0.03×</span>'), '国际池核心折算次数与 0.03× 倍率应前置锁定且完整展示');
    assert.ok(intlCard.includes('<span class="usage-hc-rate-model">· DS V4.1 Flash SG</span>'), '国际池模型名应紧凑简写后置展示');
    assert.ok(intlCard.includes('title="按 DeepSeek V4.1 Flash SG (0.03×) 折算约可调用 21,333 次"'), '国际池折算行 title 应给出完整精确次数');
    const qoderCard = poolCard('qoder');
    assert.match(qoderCard, /title="Qoder 剩余积分">Qoder · 积分</, 'Qoder 应自动识别为独立积分池');
    assert.ok(qoderCard.includes('500') && qoderCard.includes('/ 2,000'), 'Qoder 池应展示 500 / 2,000 原始积分');
    assert.ok(!qoderCard.includes('usage-hc-rate'), '无真实倍率元数据的积分池不得渲染折算行或臆造倍率');
    assert.ok(hero.includes('Antigravity · 余量'), '订阅余量卡应保留 Antigravity');
    assert.ok(!hero.slice(hero.indexOf('Antigravity · 余量')).includes('Qoder'), 'Qoder 积分号不得被误归入订阅余量卡');
    assert.doesNotMatch(page, /6,655|7,155/, '桌面 Hero 与手机摘要条均不得出现跨池混加积分');
    assert.ok(page.includes('<span class="usage-mob-kpi-label">分池积分</span>'), '三个及以上积分池手机摘要条标签应为分池积分');
    assert.ok(page.includes('>6k / 640 / 500</span>'), '手机摘要条应紧凑分列展示各池独立数值且绝不相加');
    assert.ok(page.includes('title="WorkBuddy 国内 6,015 · WorkBuddy 国际 640 · Qoder 500"'), '手机摘要条 title 应完整列出各池全名与精确积分');

    // 仅国内 + 国际两个积分池时共 4 张卡，使用 2×2 双列栅格修饰类。
    const twoPoolCache = {...poolCache, quotas: poolQuotas.filter(q => q.engine !== 'qoder')};
    ctx.state.usageCache = twoPoolCache;
    const twoPoolPage = ctx.renderUsageSheetContent();
    const twoPoolHero = (twoPoolPage.match(/<div class="usage-hero-grid[^"]*">[\s\S]*?<div class="usage-lower-panel"/) || [''])[0];
    assert.equal((twoPoolHero.match(/class="usage-hero-card"/g) || []).length, 4, '两个积分池 + 订阅余量 + 今日消耗应共 4 张 Hero 卡');
    assert.match(twoPoolHero, /class="usage-hero-grid is-cols-2"/, '4 张 Hero 卡应启用 2×2 双列栅格修饰类');
    assert.doesNotMatch(twoPoolPage, /6,655|7,155/, '双积分池场景同样不得跨池相加');
    assert.ok(twoPoolPage.includes('>国 6k · 际 640</span>'), '双 WB 积分池手机摘要条应按国/际简称展示紧凑分池数值');
  }

  // 3.3 新工作台挂载时手动刷新必须携带 stream_multi=1。
  {
    const { ctx, pending } = createFixture();
    ctx.state.engineAccounts = {
      agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }, { id: 'agy-2', name: 'Antigravity 备用号' }] },
      workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WB 主号' }] },
    };
    ctx.state.accountQuotas = {};
    ctx.state.usageDays = 7;
    ctx.state.usageTab = 'analytics';
    const streamAnalytics = {...data.analytics, days: 7};
    ctx.state.usageCache = {
      cache_schema_version: 2, analytics: streamAnalytics, usage: streamAnalytics,
      quotas: data.quotas, custom_providers: [], gateways: [], active_cooldowns: data.activeCooldowns,
    };
    const refreshPromise = ctx.refreshUsageView(true, true, true);
    const summaryReq = pending.find(row => String(row.url).startsWith('/api/usage/summary'));
    assert.ok(summaryReq, '手动刷新应发起 /api/usage/summary 请求');
    assert.match(summaryReq.url, /[?&]stream_multi=1(?:&|$)/, '新工作台挂载时手动刷新必须携带 stream_multi=1');
    summaryReq.resolve({
      days: 7, analytics: streamAnalytics, usage: streamAnalytics,
      quotas: data.quotas, custom_providers: [], gateways: [], active_cooldowns: [],
    });
    assert.equal(await refreshPromise, true, '携带 stream_multi=1 的手动刷新应正常完成');
  }

  // 4. 点击左侧账号原地切换右侧详情，绝不叠罗汉多开。
  await ctx.openUsageSheet(false, 'analytics');
  nodes.sheetBody.innerHTML = html;
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageSelect: 'account:agy:agy-main' })), true, '点击左侧账号应被处理');
  assert.equal(ctx.state.usageSelection.kind, 'account');
  assert.equal(ctx.state.usageSelection.engine, 'agy');
  assert.equal(ctx.state.usageSelection.accountId, 'agy-main');
  assert.match(detailEl.innerHTML, /data-usage-acct-detail="agy:agy-main"/, '右侧详情应原地切换为所选账号');
  assert.equal((detailEl.innerHTML.match(/data-usage-acct-detail="/g) || []).length, 1, '右侧同时只能展开一个账号详情');
  assert.ok(!detailEl.innerHTML.includes('data-usage-acct-detail="agy:agy-2"'), '不得同时渲染其他账号详情');
  assert.ok(!detailEl.innerHTML.includes('data-usage-acct-detail="codex:codex-main"'), '不得同时渲染耗尽账号详情');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageSelect: 'account:agy:agy-2' })), true);
  assert.equal(ctx.state.usageSelection.accountId, 'agy-2');
  assert.match(detailEl.innerHTML, /data-usage-acct-detail="agy:agy-2"/, '点击另一账号应原地切换详情');
  assert.equal((detailEl.innerHTML.match(/data-usage-acct-detail="/g) || []).length, 1, '切换账号不得叠罗汉');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageSelect: 'account:agy:agy-main' })), true);

  // 5. 单账号右侧：同款双轴趋势卡（堆叠柱 + 等效费用折线 + 统一概览卡）与 5 列两行防叠字模型明细（含费用）。
  const detailHtml = detailEl.innerHTML;
  assert.match(detailHtml, /class="usage-quota-pair/, '单账号详情缺少 .usage-quota-pair');
  // 单账号详情首屏置顶双栏合并：标题下方直接并排今日消耗与 429 周期卡，不再渲染独立黄/红框。
  assert.doesNotMatch(detailHtml, /usage-detail-cooldowns/, '单账号详情不再渲染独立 429 冷却框');
  const detailHeadIdx = detailHtml.indexOf('class="usage-detail-head"');
  const detailStripIdx = detailHtml.indexOf('<div class="usage-acct-consumption-strip');
  const detailQuotaIdx = detailHtml.indexOf('<div class="usage-quota-pair');
  assert.ok(detailHeadIdx >= 0 && detailStripIdx > detailHeadIdx && detailQuotaIdx > detailStripIdx, '双栏消耗条应置顶在账号标题下方、配额/积分区上方');
  assert.match(detailHtml, /class="usage-consume-card is-cycle is-exact is-rate-limited is-err" role="status"/, '整号 429 右卡应始终渲染并带 is-err 状态类');
  assert.match(detailHtml, /整号 429 · 本周期消耗/, '右卡标题应融合整号 429 与本周期消耗');
  assert.match(detailHtml, /usage-consume-tag is-cd"[^>]*>剩 2m</, '右卡应展示剩余倒计时');
  assert.match(detailHtml, /整号限流冷却中/, '右卡应展示整号限流说明');
  assert.match(detailHtml, /<section class="chart-card usage-trend-card usage-acct-chart" data-usage-trend-scope="account" data-usage-acct-engine="agy" data-usage-acct-id="agy-main" aria-label="每日用量趋势">/, '单账号详情应使用与总览同款的 .usage-trend-card.usage-acct-chart 结构');
  assert.match(detailHtml, /<div class="chart-head">[\s\S]*?<div class="chart-head-left"><strong>每日用量趋势<\/strong><\/div>[\s\S]*?<div class="usage-range-pills"/, '单账号趋势卡头部应统一为 .chart-head 且保留 .usage-range-pills');
  assert.match(detailHtml, /class="usage-trend-body"/, '单账号趋势卡缺少 .usage-trend-body');
  assert.match(detailHtml, /class="usage-unified-overview" data-trend-panel/, '单账号趋势卡应复用 .usage-unified-overview[data-trend-panel]');
  assert.doesNotMatch(detailHtml, /id="chartHoverLabel"/, '单账号趋势卡不得使用 id="chartHoverLabel" 避免与总览 DOM ID 冲突');
  assert.equal((detailHtml.match(/id="usage-acct-bar-clip-\d+"/g) || []).length, 7, '单账号 7 天趋势图应使用独立的 usage-acct-bar-clip-*');
  assert.doesNotMatch(detailHtml, /id="usage-bar-clip-/, '单账号趋势图不得使用总览的 usage-bar-clip-*');
  assert.match(detailHtml, /等效费用按官方单价折算，非实际支出/, '单账号趋势卡应包含等效费用免责声明');
  assert.equal((detailHtml.match(/class="trend-stat trend-stat-/g) || []).length, 3, '单账号趋势卡应包含 3 列指标概览');
  assert.match(detailHtml, /class="usage-legend"><span class="layer-1">缓存命中<\/span><span class="layer-0">新增输入<\/span><span class="layer-2">输出<\/span><span class="layer-3">等效费用<\/span><\/div>/, '单账号趋势卡应包含同款图例');
  assert.match(detailHtml, /class="trend-peak-meta">峰值 /, '单账号趋势卡应包含峰值元信息');
  assert.match(detailHtml, /<svg class="chart-svg usage-chart"/, '单账号趋势卡应复用双轴 SVG 趋势图');
  assert.match(detailHtml, /class="trend-line/, '单账号趋势卡应包含等效费用折线');
  assert.equal((detailHtml.match(/class="chart-pt[^"]*"/g) || []).length, 7, '7 天窗口应渲染 7 个可交互日期列');
  assert.equal((detailHtml.match(/data-usage-acct-day="/g) || []).length, 7, '7 天窗口应渲染 7 个 data-usage-acct-day');
  assert.match(detailHtml, new RegExp(`data-usage-acct-day="${data.todayKey}"`), '日期列应带 data-usage-acct-day');
  assert.match(detailHtml, /class="trend-selected is-summary" aria-live="polite">7天汇总<\/span>/, '单账号趋势卡默认汇总态应显示 7天汇总');
  assert.match(detailHtml, /<button type="button" class="trend-today" data-usage-clear-day hidden>返回汇总<\/button>/, '单账号趋势卡默认汇总态应隐藏返回汇总按钮');
  assert.match(detailHtml, /class="usage-model-sec"/, '单账号详情缺少 .usage-model-sec');
  assert.match(detailHtml, /class="usage-mt-head"><span>模型与拆分<\/span><span class="is-right">占比<\/span><span class="is-right">总 Token<\/span><span class="is-right">调用<\/span><span class="is-right" title="按官方单价折算的等效费用">费用<\/span><\/div>/, '模型明细表应为 5 列且含费用表头提示');
  const modelRows = detailHtml.match(/<div class="usage-mt-row">[\s\S]*?<\/div>\s*<\/div>/g) || [];
  assert.ok(modelRows.length >= 1, '今日模型明细应至少有一行');
  for (const row of modelRows) {
    assert.match(row, /<div class="usage-mt-model-cell">\s*<div class="usage-mt-model-main">[\s\S]*?<\/div>\s*<div class="usage-mt-io mono">/, '模型明细行应为 .usage-mt-model-cell 两行防叠字结构');
  }
  const mtIoBlocks = detailHtml.match(/<div class="usage-mt-io mono">[\s\S]*?<\/div>/g) || [];
  assert.equal(mtIoBlocks.length, 3, '近 7 天 3 个模型行均应渲染 .usage-mt-io 拆分容器');
  for (const ioHtml of mtIoBlocks) {
    assert.match(ioHtml, /<span class="usage-mt-io-item is-in"[^>]*><i class="usage-io-dot" aria-hidden="true"><\/i><span class="usage-io-k">输入<\/span> <em>[\d.,]+[kMB]?<\/em><\/span>/, '模型明细输入项应带语义色点与完整中文标签');
    assert.match(ioHtml, /<span class="usage-mt-io-item is-cache"[^>]*><i class="usage-io-dot" aria-hidden="true"><\/i><span class="usage-io-k">缓存<\/span> <em>[\d.,]+[kMB]?<\/em><\/span>/, '模型明细缓存项应带语义色点与完整中文标签');
    assert.match(ioHtml, /<span class="usage-mt-io-item is-out"[^>]*><i class="usage-io-dot" aria-hidden="true"><\/i><span class="usage-io-k">输出<\/span> <em>[\d.,]+[kMB]?<\/em><\/span>/, '模型明细输出项应带语义色点与完整中文标签');
    assert.doesNotMatch(ioHtml, /入 <em>|缓 <em>|出 <em>|思 <em>/, '模型明细不应残留旧版单字词元标签');
    assert.ok(!ioHtml.includes('is-think'), '无思考推理时不应渲染思考项');
  }
  // 含思考推理上报的模型行：思考作为独立胶囊并列展示。
  {
    const reasoningCache = JSON.parse(JSON.stringify(ctx.state.usageCache));
    const todayRow = reasoningCache.analytics.daily.at(-1).by_account.find(row => row.engine === 'agy' && row.account_id === 'agy-main');
    todayRow.models[0].reasoning_tokens = 320;
    const reasoningModel = ctx.buildUsageWorkbenchModel(reasoningCache);
    const reasoningHtml = ctx.renderUsageAccountDetail(reasoningCache, 'agy', 'agy-main', reasoningModel);
    const reasoningIoBlocks = reasoningHtml.match(/<div class="usage-mt-io mono">[\s\S]*?<\/div>/g) || [];
    assert.ok(reasoningIoBlocks.some(ioHtml => ioHtml.includes('<span class="usage-mt-io-item is-think"') && ioHtml.includes('<span class="usage-io-k">思考</span> <em>320</em>') && ioHtml.includes('<span class="usage-io-k">输出</span> <em>200</em>')), '存在思考推理时应渲染独立思考项，且输出数值保持独立不混入思考');
  }
  const modelCostSpans = detailHtml.match(/<span class="usage-mt-cost mono">[^<]+<\/span>/g) || [];
  assert.equal(modelCostSpans.length, 3, '近 7 天 3 个模型行均应渲染 .usage-mt-cost');
  assert.deepEqual(modelCostSpans.map(s => s.replace(/<[^>]+>/g, '')), ['$3.00', '$0.80', '$0.20'], '近 7 天各模型费用应与聚合 cost_usd 一致');
  assert.ok(detailHtml.includes(ctx.fmtTokens(1500)) || detailHtml.includes('1.5'), '默认汇总应包含今日模型消耗');
  assert.ok(detailHtml.includes('Gemini 4 Neon') || detailHtml.includes(data.modelToday), '默认汇总应包含今日模型');
  assert.ok(detailHtml.includes('Claude Sonnet 4.5') && detailHtml.includes('GPT-5.4'), '默认汇总应聚合周期内全部模型');
  assert.equal(ctx.state.usageAcctScope, 'range', '默认进入账号详情应为 range 汇总态');
  assert.equal(ctx.state.usageAcctDay, '', '默认进入账号详情不应锁定日期');
  assert.equal((detailHtml.match(/class="chart-pt[^"]*is-locked/g) || []).length, 0, '默认汇总态不得有任何日期列锁定');
  assert.equal((detailHtml.match(/data-usage-acct-day="[^"]+"[^>]*aria-pressed="true"/g) || []).length, 0, '默认汇总态不得有日期列处于 aria-pressed=true');
  assert.match(detailHtml, /class="usage-ms-pill trend-selected is-summary"[^>]*>近 7 天汇总<\/span>/, '默认汇总态模型明细应显示近 7 天汇总徽章');
  assert.doesNotMatch(detailHtml, /data-usage-acct-scope="day"/, '不再显示多余的单日/近 7 天双开关');
  assert.doesNotMatch(detailHtml, /class="usage-ms-reset trend-today"/, '默认汇总态不应显示返回汇总按钮');

  // 无重复 DOM ID 校验：同时存在总览与单账号 HTML 时，id 值全局唯一。
  {
    const combinedIds = [...`${html}\n${detailHtml}`.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
    assert.ok(combinedIds.includes('chartHoverLabel'), '总览仍应保留 #chartHoverLabel');
    assert.equal(combinedIds.length, new Set(combinedIds).size, `总览与单账号同时存在时不得产生重复 DOM ID: ${combinedIds.filter((id, idx) => combinedIds.indexOf(id) !== idx)}`);
  }

  // buildAccountTrendContext 字段映射与 cache_hit_pct 口径校验。
  {
    const ctxBuilt = ctx.buildAccountTrendContext(ctx.state.usageCache, 'agy', 'agy-main', 7, null, null);
    assert.equal(ctxBuilt.daily.length, 7);
    assert.equal(ctxBuilt.daily.at(-1).dateKey, data.todayKey);
    assert.equal(ctxBuilt.daily.at(-1).date, data.todayKey.slice(5));
    assert.equal(ctxBuilt.daily.at(-1).tokens, ctxBuilt.daily.at(-1).total_tokens);
    assert.equal(ctxBuilt.daily.at(-1).turns, ctxBuilt.daily.at(-1).calls);
    assert.equal(ctxBuilt.totals.tokens, ctxBuilt.totals.total_tokens);
    assert.equal(ctxBuilt.totals.today_tokens, 1500);
    assert.equal(ctxBuilt.totals.turns, ctxBuilt.rangeUsage.calls);
    const denom = Math.max(ctxBuilt.totals.input_tokens, ctxBuilt.totals.cached_tokens);
    assert.equal(ctxBuilt.totals.cache_hit_pct, Number((ctxBuilt.totals.cached_tokens / denom * 100).toFixed(1)));
  }

  // 点击旧日期柱子：原地切换为该日模型明细且仅该列锁定。
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctDay: data.oldDay })), true, '点击日期柱应被处理');
  assert.equal(ctx.state.usageAcctDay, data.oldDay);
  assert.equal(ctx.state.usageAcctScope, 'day');
  const dayHtml = detailEl.innerHTML;
  assert.equal((dayHtml.match(/class="chart-pt[^"]*is-locked/g) || []).length, 1, '单日态只能有一个锁定列');
  assert.match(dayHtml, new RegExp(`data-usage-acct-day="${data.oldDay}"[^>]*aria-pressed="true"`), '点击的日期列应标记为选中');
  assert.match(dayHtml, new RegExp(`class="trend-selected" aria-live="polite">已选 ${data.oldDay.slice(5)}<\\/span>`), '趋势面板应显示已选日期徽章');
  assert.match(dayHtml, /<button type="button" class="trend-today" data-usage-clear-day >返回汇总<\/button>/, '单日态趋势面板应显示返回汇总按钮');
  assert.match(dayHtml, new RegExp(`class="usage-ms-pill trend-selected"[^>]*>已选 ${data.oldDay.slice(5)}<\\/span>`), '单日态模型明细应显示已选日期徽章');
  assert.match(dayHtml, /class="usage-ms-reset trend-today" data-usage-acct-scope="range">返回汇总<\/button>/, '单日态模型明细应显示返回汇总按钮');
  assert.ok(dayHtml.includes('Claude Sonnet 4.5'), '单日明细应展示该日 Claude 模型');
  assert.ok(dayHtml.includes('GPT-5.4'), '单日明细应展示该日 GPT 模型');
  assert.ok(!dayHtml.includes('Gemini 4 Neon'), '单日明细不应混入其他日期的模型');
  assert.deepEqual((dayHtml.match(/<span class="usage-mt-cost mono">[^<]+<\/span>/g) || []).map(s => s.replace(/<[^>]+>/g, '')), ['$0.80', '$0.20'], '切换单日后模型费用应同步更新');

  // 再次点击同一日期柱：toggle 取消选中并恢复周期汇总。
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctDay: data.oldDay })), true, '再次点击同一日期柱应被处理');
  assert.equal(ctx.state.usageAcctDay, '', '再次点击同一日期柱应清空日期');
  assert.equal(ctx.state.usageAcctScope, 'range', '再次点击同一日期柱应回到汇总态');
  const toggledOffHtml = detailEl.innerHTML;
  assert.equal((toggledOffHtml.match(/class="chart-pt[^"]*is-locked/g) || []).length, 0, '取消选中后不得有锁定列');
  assert.equal((toggledOffHtml.match(/data-usage-acct-day="[^"]+"[^>]*aria-pressed="true"/g) || []).length, 0, '取消选中后不得有 aria-pressed=true 列');
  assert.match(toggledOffHtml, /class="trend-selected is-summary" aria-live="polite">7天汇总<\/span>/, '取消选中后趋势面板应恢复 7天汇总');
  assert.match(toggledOffHtml, /class="usage-ms-pill trend-selected is-summary"[^>]*>近 7 天汇总<\/span>/, '取消选中后模型明细应恢复近 7 天汇总徽章');
  assert.doesNotMatch(toggledOffHtml, /class="usage-ms-reset trend-today"/, '取消选中后应隐藏返回汇总按钮');
  assert.ok(toggledOffHtml.includes('Claude Sonnet 4.5') && toggledOffHtml.includes('Gemini 4 Neon'), '恢复汇总后应聚合全部模型');

  // 点击今日柱子 -> 模型明细显示「今日 · MM-DD」，再点击「返回汇总」恢复周期汇总。
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctDay: data.todayKey })), true, '点击今日柱应被处理');
  assert.equal(ctx.state.usageAcctDay, data.todayKey);
  assert.equal(ctx.state.usageAcctScope, 'day');
  const todayHtml = detailEl.innerHTML;
  assert.match(todayHtml, new RegExp(`class="usage-ms-pill trend-selected"[^>]*>今日 · ${data.todayKey.slice(5)}<\\/span>`), '选中今日应显示今日 · MM-DD');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctScope: 'range' })), true, '点击返回汇总应被处理');
  assert.equal(ctx.state.usageAcctScope, 'range');
  assert.equal(ctx.state.usageAcctDay, '', '点击返回汇总应同时清空 usageAcctDay');
  const rangeHtml = detailEl.innerHTML;
  assert.equal((rangeHtml.match(/class="chart-pt[^"]*is-locked/g) || []).length, 0, '返回汇总后不得有任何锁定列');
  assert.match(rangeHtml, /class="usage-ms-pill trend-selected is-summary"[^>]*>近 7 天汇总<\/span>/, '返回汇总后应显示近 7 天汇总徽章');
  assert.ok(rangeHtml.includes('Claude Sonnet 4.5') && rangeHtml.includes('Gemini 4 Neon'), '近 7 天合计应聚合全部模型');

  // handleTrendEvent 单账号悬停预览、点击锁定联动模型明细、返回汇总、Escape 与总览隔离。
  {
    ctx.state.usageSelectedDate = '2026-12-01';
    ctx.state.usageAcctDay = '';
    ctx.state.usageAcctScope = 'range';
    ctx.state.usageMobileDetailOpen = false;
    const panelNodes = {
      '.trend-selected': makeNode(),
      '.trend-preview': Object.assign(makeNode(), { hidden: true }),
      '[data-usage-clear-day]': Object.assign(makeNode(), { hidden: true }),
      '.trend-totals': makeNode(),
      '.trend-metrics': makeNode(),
    };
    const panelEl = { querySelector: sel => panelNodes[sel] || null };
    const svgEl = makeNode();
    const points = Array.from({ length: 7 }, (_, i) => {
      const pt = makeNode();
      pt.dataset = { trendIndex: String(i), dayIdx: String(i) };
      pt.classList.add('chart-pt');
      return pt;
    });
    const modelSecEl = { outerHTML: '' };
    const scrollerEl = { scrollTop: 128 };
    const detailRootEl = { querySelector: sel => sel === '.usage-model-sec' ? modelSecEl : null };
    const cardEl = {
      dataset: { usageTrendScope: 'account', usageAcctEngine: 'agy', usageAcctId: 'agy-main' },
      querySelector: sel => sel === '[data-trend-panel]' ? panelEl : (sel === '.usage-chart' ? svgEl : null),
      querySelectorAll: sel => sel === '[data-trend-index]' ? points : [],
      closest: sel => sel === '.usage-acct-detail' ? detailRootEl : (sel.includes('usage-detail-pane') ? scrollerEl : null),
    };
    const mkTarget = (pt, clearBtn = null) => ({
      closest: sel => sel === '.usage-trend-card' ? cardEl
        : sel === '.chart-pt' ? pt
        : sel === '.usage-chart' ? svgEl
        : sel === '[data-usage-clear-day]' ? clearBtn
        : null,
    });
    // 1) mouseover 第 3 列（oldDay）预览，不改总览选中态或账号锁定态。
    ctx.handleTrendEvent({ type: 'mouseover', target: mkTarget(points[2]), relatedTarget: null, preventDefault() {} });
    assert.equal(ctx.state.usageSelectedDate, '2026-12-01', '单账号悬停不得影响总览 usageSelectedDate');
    assert.equal(ctx.state.usageAcctDay, '', '悬停不得锁定 usageAcctDay');
    assert.equal(svgEl.classList.contains('is-hovering'), true);
    assert.equal(panelNodes['.trend-preview'].hidden, false);
    assert.equal(panelNodes['.trend-preview'].textContent, `预览 ${data.oldDay.slice(5)}`);
    assert.match(panelNodes['.trend-metrics'].innerHTML, /占7天 /);
    assert.match(panelNodes['.trend-metrics'].innerHTML, /较前日|前日 0/);
    assert.match(panelNodes['.trend-metrics'].innerHTML, /缓存命中率/);
    assert.match(panelNodes['.trend-metrics'].innerHTML, /等效费用/);
    assert.match(panelNodes['.trend-metrics'].innerHTML, /对话轮次/);
    // 2) mouseout 离开柱区恢复汇总态。
    ctx.handleTrendEvent({ type: 'mouseout', target: mkTarget(points[2]), relatedTarget: { closest: () => null }, preventDefault() {} });
    assert.equal(svgEl.classList.contains('is-hovering'), false);
    assert.equal(panelNodes['.trend-preview'].hidden, true);
    assert.match(panelNodes['.trend-metrics'].innerHTML, /今日 /);
    // 3) click 第 3 列锁定，原地替换 .usage-model-sec 并保持滚动位置，且 stopPropagation 防双切换。
    let stopped = false;
    ctx.handleTrendEvent({ type: 'click', target: mkTarget(points[2]), preventDefault() {}, stopPropagation() { stopped = true; } });
    assert.equal(stopped, true, '单账号趋势图点击应阻止冒泡防 handleUsageChoice 双重切换');
    assert.equal(ctx.state.usageAcctDay, data.oldDay);
    assert.equal(ctx.state.usageAcctScope, 'day');
    assert.equal(ctx.state.usageSelectedDate, '2026-12-01', '单账号点击不得影响总览 usageSelectedDate');
    assert.equal(panelNodes['.trend-selected'].textContent, `已选 ${data.oldDay.slice(5)}`);
    assert.equal(panelNodes['[data-usage-clear-day]'].hidden, false);
    assert.match(modelSecEl.outerHTML, /Claude Sonnet 4\.5/);
    assert.doesNotMatch(modelSecEl.outerHTML, /Gemini 4 Neon/);
    assert.deepEqual((modelSecEl.outerHTML.match(/<span class="usage-mt-cost mono">[^<]+<\/span>/g) || []).map(s => s.replace(/<[^>]+>/g, '')), ['$0.80', '$0.20'], '趋势图点击单日原地刷新后模型费用应同步更新');
    assert.equal(scrollerEl.scrollTop, 128, '联动刷新模型明细应保持滚动位置');
    // 4) handleUsageChoice 忽略位于 .usage-trend-card 内的 data-usage-acct-day，彻底杜绝双切换。
    const trendChildBtn = { dataset: { usageAcctDay: data.oldDay }, closest: sel => sel === '.usage-trend-card' ? cardEl : null };
    assert.equal(ctx.handleUsageChoice({ closest: () => trendChildBtn }), false, 'handleUsageChoice 不应重复处理趋势卡内日期节点');
    // 5) 手机抽屉打开时 Escape 不应抢先清除日期（交由外层抽屉关闭）。
    ctx.state.usageMobileDetailOpen = true;
    ctx.handleTrendEvent({ type: 'keydown', key: 'Escape', target: mkTarget(points[2]), preventDefault() {}, stopPropagation() {} });
    assert.equal(ctx.state.usageAcctDay, data.oldDay, '手机抽屉打开时 Escape 不应与抽屉关闭冲突');
    // 6) 桌面锁定态按 Escape 清除单日并恢复汇总。
    ctx.state.usageMobileDetailOpen = false;
    let escStopped = false;
    ctx.handleTrendEvent({ type: 'keydown', key: 'Escape', target: mkTarget(points[2]), preventDefault() {}, stopPropagation() { escStopped = true; } });
    assert.equal(escStopped, true);
    assert.equal(ctx.state.usageAcctDay, '');
    assert.equal(ctx.state.usageAcctScope, 'range');
    assert.match(modelSecEl.outerHTML, /近 7 天汇总/);
    assert.match(modelSecEl.outerHTML, /Gemini 4 Neon/);
    // 7) 键盘 Enter 锁定 + 点击图内 [data-usage-clear-day] 返回汇总。
    ctx.handleTrendEvent({ type: 'keydown', key: 'Enter', target: mkTarget(points[2]), preventDefault() {} });
    assert.equal(ctx.state.usageAcctDay, data.oldDay);
    assert.equal(ctx.state.usageAcctScope, 'day');
    let clearStopped = false;
    ctx.handleTrendEvent({ type: 'click', target: mkTarget(null, panelNodes['[data-usage-clear-day]']), preventDefault() {}, stopPropagation() { clearStopped = true; } });
    assert.equal(clearStopped, true);
    assert.equal(ctx.state.usageAcctDay, '');
    assert.equal(ctx.state.usageAcctScope, 'range');
    assert.equal(ctx.state.usageSelectedDate, '2026-12-01');
    ctx.state.usageSelectedDate = '';
  }

  // 切账号时重置回周期汇总且取消高亮；外部显式传入 day 时回退到今日/最后一天。
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctDay: data.oldDay })), true);
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageSelect: 'account:agy:agy-2' })), true);
  assert.equal(ctx.state.usageAcctScope, 'range', '切换账号应重置为汇总态');
  assert.equal(ctx.state.usageAcctDay, '', '切换账号应清空已选日期');
  assert.equal((detailEl.innerHTML.match(/class="chart-pt[^"]*is-locked/g) || []).length, 0, '切换账号后不得残留锁定列');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageSelect: 'account:agy:agy-main' })), true);
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctScope: 'day' })), true, '外部显式传入 day 应兼容');
  assert.equal(ctx.state.usageAcctScope, 'day');
  assert.equal(ctx.state.usageAcctDay, data.todayKey, '外部显式传入 day 且无日期时应回退到今日');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageAcctScope: 'range' })), true);

  // 6. quotas_only 快速刷新保留已有 analytics 与账号今日消耗。
  const beforeAnalytics = ctx.state.usageCache.analytics;
  const beforeToday = data.analytics.totals.today_tokens;
  const beforeAgyToday = ctx.getAccountDayUsage(ctx.state.usageCache, 'agy', 'agy-main', data.todayKey).total_tokens;
  const updatedQuota = {
    ...data.quotas[0],
    updated_at: Date.now(),
    windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 35 }, { label: 'Gemini · weekly', window: 'weekly', used_pct: 45 }],
    accounts_quotas: data.quotas[0].accounts_quotas.map(acct => ({ ...acct, windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 35 }, { label: 'Gemini · weekly', window: 'weekly', used_pct: 45 }] })),
  };
  ctx.applyUsageSummary({ days: 7, quotas_only: true, analytics: null, usage: null, quotas: [updatedQuota], custom_providers: [], gateways: [], active_cooldowns: [] }, 0, 0);
  assert.equal(ctx.state.usageCache.analytics, beforeAnalytics, 'quotas_only 不得替换已有 analytics 对象');
  assert.equal(ctx.state.usageCache.usage, ctx.state.usageCache.analytics, 'usage 别名应继续指向同一统计对象');
  assert.equal(ctx.state.usageCache.analytics.totals.today_tokens, beforeToday, 'quotas_only 不得清空今日总 Token');
  assert.equal(ctx.getAccountDayUsage(ctx.state.usageCache, 'agy', 'agy-main', data.todayKey).total_tokens, beforeAgyToday, 'quotas_only 不得清空账号今日 Token 消耗');
  assert.equal(ctx.state.usageCache.quotas[0].windows[0].used_pct, 35, 'quotas_only 仍应更新配额卡片');
  // 即使响应携带仅含 days 的空 analytics 壳，也必须保留旧统计。
  ctx.applyUsageSummary({ days: 7, quotas_only: true, analytics: { days: 7 }, usage: { days: 7 }, quotas: [updatedQuota], custom_providers: [], gateways: [], active_cooldowns: [] }, 0, 0);
  assert.equal(ctx.state.usageCache.analytics.totals.today_tokens, beforeToday, 'quotas_only 空壳统计不得覆盖已有今日消耗');
  const afterHtml = ctx.renderUsageSheetContent();
  assert.ok(afterHtml.includes(ctx.fmtTokens(beforeToday)), '总览仍应显示今日 Token');
  assert.ok(afterHtml.includes(ctx.fmtTokens(beforeAgyToday)), '左侧目录仍应显示账号今日 Token 消耗');

  // 6.1 quotas_only 刷新合并保留已有 cycle_usage、token_usage 与 cd.cycle_usage。
  {
    const { ctx } = createFixture();
    const cdCycle = {
      scope: 'model', model: 'gemini-4-neon', bucket: 'gemini-4-neon:24h', window_label: '24h 限流周期',
      since_ts: 1766235720, until_ts: 1766322120, total_tokens: 36800000, calls: 42, cost_usd: 12.34,
    };
    const oldCycle = {mode: 'exact', scope: 'model', model: 'gemini-4-neon', source: 'cooldown', since_ts: 1766235720, until_ts: 1766322120, total_tokens: 36800000, calls: 42, cost_usd: 12.34};
    const oldToken = {total_tokens: 8888, calls: 2, models: []};
    const oldCd = {scope: 'model', model: 'gemini-4-neon', bucket: 'gemini-4-neon:24h', until_iso: '2026-12-21T23:42:00+08:00', remaining_sec: 1200, is_429: true, cycle_usage: cdCycle};
    const analytics = {...data.analytics};
    ctx.state.usageCache = {
      cache_schema_version: 2, analytics, usage: analytics,
      quotas: [{
        engine: 'agy', logged_in: true, active_account_id: 'agy-main', account_id: 'agy-main',
        cycle_usage: oldCycle, token_usage: oldToken, cooldowns: [{...oldCd}],
        accounts_quotas: [{account_id: 'agy-main', is_active: true, logged_in: true, partial_rate_limited: true, rate_limited: true, cycle_usage: oldCycle, token_usage: oldToken, cooldowns: [{...oldCd}]}],
      }],
      custom_providers: [], gateways: [], active_cooldowns: [],
    };
    const newCd = {scope: 'model', model: 'gemini-4-neon', bucket: 'gemini-4-neon:24h', until_iso: '2026-12-21T23:42:00+08:00', remaining_sec: 1200, is_429: true};
    const newCard = {
      engine: 'agy', logged_in: true, active_account_id: 'agy-main', account_id: 'agy-main',
      partial_rate_limited: true, rate_limited: true, cooldowns: [{...newCd}],
      accounts_quotas: [{account_id: 'agy-main', is_active: true, logged_in: true, partial_rate_limited: true, rate_limited: true, cooldowns: [{...newCd}]}],
    };
    ctx.applyUsageSummary({days: 7, quotas_only: true, analytics: null, usage: null, quotas: [newCard], custom_providers: [], gateways: [], active_cooldowns: []}, 0, 0);
    const savedCard = ctx.state.usageCache.quotas[0];
    const savedAcct = savedCard.accounts_quotas[0];
    assert.equal(savedAcct.cycle_usage, oldCycle, 'quotas_only 应原位保留子卡 cycle_usage');
    assert.equal(savedAcct.token_usage, oldToken, 'quotas_only 应保留子卡 token_usage');
    assert.equal(savedAcct.cooldowns[0].cycle_usage, cdCycle, '同 bucket+until 冷却项应继承 cd.cycle_usage');
    assert.equal(savedCard.cycle_usage, oldCycle, 'quotas_only 应原位保留顶层卡 cycle_usage');
    assert.equal(savedCard.cooldowns[0].cycle_usage, cdCycle, '顶层卡冷却项应继承 cd.cycle_usage');
  }

  // 7. 手机窄屏（window.innerWidth = 390）：点击目录项打开 .usage-mobile-drawer.is-open，关闭恢复。
  win.innerWidth = 390;
  ctx.innerWidth = 390;
  ctx.state.usageSelection = { kind: 'overview' };
  ctx.state.usageMobileDetailOpen = false;
  drawerEl.classList.remove('is-open');
  const mobileHtml = ctx.renderUsageSheetContent();
  assert.match(mobileHtml, /class="usage-mobile-drawer[^"]*" data-usage-mobile-drawer aria-hidden="true"/, '手机模式应渲染底部抽屉容器且初始关闭');
  assert.match(mobileHtml, /<main class="usage-detail-pane" data-usage-detail><\/main>/, '手机模式右侧主详情应清空，由抽屉承载');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageSelect: 'account:agy:agy-main' })), true);
  assert.equal(ctx.state.usageMobileDetailOpen, true, '手机点击目录项应打开抽屉');
  assert.equal(drawerEl.classList.contains('is-open'), true, '手机抽屉应切换为 .is-open');
  assert.equal(drawerEl.attrs['aria-hidden'], 'false', '抽屉打开时 aria-hidden 应为 false');
  assert.match(mobileBodyEl.innerHTML, /data-usage-acct-detail="agy:agy-main"/, '抽屉内应渲染所选账号详情');
  assert.equal(ctx.handleUsageChoice(clickDataset({ usageMobileClose: '' })), true, '点击关闭应被处理');
  assert.equal(ctx.state.usageMobileDetailOpen, false, '点击关闭应恢复关闭态');
  assert.equal(drawerEl.classList.contains('is-open'), false, '关闭后应移除 .is-open');
  assert.equal(drawerEl.attrs['aria-hidden'], 'true', '关闭后 aria-hidden 应为 true');

  // 8. 单账号 30 天同款趋势图：.is-dense、6 个稀疏日期刻度、独立 clipPath 与跨周期范围回退。
  {
    const { ctx } = createFixture();
    const cache30 = {
      cache_schema_version: 2,
      analytics: {...data.analytics, days: 30},
      usage: {...data.analytics, days: 30},
      quotas: data.quotas,
      custom_providers: [],
      gateways: [],
      active_cooldowns: data.activeCooldowns,
    };
    ctx.state.usageDays = 30;
    ctx.state.usageCache = cache30;
    const built = ctx.buildUsageWorkbenchModel(cache30);
    const html30 = ctx.renderUsageAccountDetail(cache30, 'agy', 'agy-main', built);
    assert.match(html30, /<svg class="chart-svg usage-chart is-dense"/, '30 天单账号趋势图应启用 .is-dense');
    assert.equal((html30.match(/class="trend-bar[^"]*"/g) || []).length, 30, '30 天窗口应渲染 30 根柱容器');
    assert.equal((html30.match(/id="usage-acct-bar-clip-\d+"/g) || []).length, 7, '30 天窗口中 7 个有消耗日应生成独立 clipPath');
    assert.doesNotMatch(html30, /id="usage-bar-clip-/, '30 天单账号趋势图不得使用总览的 usage-bar-clip-*');
    assert.equal((html30.match(/data-usage-acct-day="/g) || []).length, 30, '30 天窗口应渲染 30 个日期列');
    assert.equal((html30.match(/class="trend-x-label"/g) || []).length, 6, '30 天趋势图应渲染 6 个稀疏日期刻度');
    assert.equal((html30.match(/class="chart-pt[^"]*is-locked/g) || []).length, 0, '30 天默认汇总态不得有任何日期列锁定');
    assert.match(html30, /class="trend-selected is-summary" aria-live="polite">30天汇总<\/span>/, '30 天默认汇总态应显示 30天汇总');
    assert.match(html30, /class="usage-ms-pill trend-selected is-summary"[^>]*>近 30 天汇总<\/span>/, '30 天默认汇总态模型明细应显示近 30 天汇总徽章');
    // 30 天选中超 7 天前的日期后切回 7 天周期：超出范围自动退回汇总态且无高亮。
    const [ty, tm, td] = ctx.getTodayDateKeyCn().split('-').map(Number);
    const outDt = new Date(Date.UTC(ty, tm - 1, td - 15));
    const outOfRangeDay = `${outDt.getUTCFullYear()}-${String(outDt.getUTCMonth() + 1).padStart(2, '0')}-${String(outDt.getUTCDate()).padStart(2, '0')}`;
    ctx.state.usageAcctScope = 'day';
    ctx.state.usageAcctDay = outOfRangeDay;
    const html30Selected = ctx.renderUsageAccountDetail(cache30, 'agy', 'agy-main', built);
    assert.match(html30Selected, new RegExp(`class="chart-pt is-current is-locked"[^>]*data-usage-acct-day="${outOfRangeDay}"`), '30 天选中列应带锁定类与日期属性');
    ctx.state.usageDays = 7;
    const html7Fallback = ctx.renderUsageAccountDetail({...cache30, analytics: {...data.analytics, days: 7}, usage: {...data.analytics, days: 7}}, 'agy', 'agy-main', built);
    assert.equal((html7Fallback.match(/class="chart-pt[^"]*is-locked/g) || []).length, 0, '切回 7 天超出选中日期范围时应退回汇总且无锁定');
    assert.match(html7Fallback, /class="trend-selected is-summary" aria-live="polite">7天汇总<\/span>/, '超出范围退回后趋势面板应显示 7天汇总');
    assert.match(html7Fallback, /class="usage-ms-pill trend-selected is-summary"[^>]*>近 7 天汇总<\/span>/, '超出范围退回后模型明细应显示近 7 天汇总徽章');
    assert.doesNotMatch(html7Fallback, /class="usage-ms-reset trend-today"/, '超出范围退回后不应显示返回汇总按钮');
    assert.match(cssSrc, /\.usage-acct-detail \.chart-card\.usage-trend-card\.usage-acct-chart\s*\{/, '缺少单账号统一趋势卡样式');
    assert.match(cssSrc, /:is\(#chartHoverLabel,\s*\[data-trend-panel\]\)\.usage-unified-overview\s*\{/, '统一概览样式应同时覆盖 #chartHoverLabel 与 [data-trend-panel]');
    assert.match(cssSrc, /\.usage-acct-detail \.usage-trend-card\.usage-acct-chart \.chart-head\s*\{[^}]*flex-wrap:\s*nowrap;/, '单账号趋势卡头部应禁止折行');
  }

  // 9. WorkBuddy 剩余积分 Hero 卡：429 限流号从可用号数中扣减并在脚注标明。
  {
    const { ctx } = createFixture();
    const d = JSON.parse(JSON.stringify(data));
    const wbQuota = d.quotas.find(q => q.engine === 'workbuddy');
    const baseAcct = wbQuota.accounts_quotas[0];
    wbQuota.account_count = 3;
    wbQuota.accounts_quotas = [
      {...baseAcct, account_id: 'wb-main', is_active: true, rate_limited: false},
      {...baseAcct, account_id: 'wb-2', account_label: 'WB 备用号', is_active: false, rate_limited: true, credits_total: 1000, credits_capacity: 10000, cooldowns: []},
      {account_id: 'wb-free', account_label: 'WB 免费号', is_active: false, logged_in: true, display_mode: 'free_quota', credits_total: undefined, credits: undefined, credits_capacity: undefined, limit_total: 100, limit_used: 0, windows: [], cooldowns: []},
    ];
    ctx.state.engineAccounts = {
      agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }, { id: 'agy-2', name: 'Antigravity 备用号' }] },
      workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WB 主号' }, { id: 'wb-2', name: 'WB 备用号' }] },
    };
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = { kind: 'overview' };
    ctx.state.usageCache = {cache_schema_version: 2, analytics: d.analytics, usage: d.analytics, quotas: d.quotas, custom_providers: [], gateways: [], active_cooldowns: []};
    const heroHtml = ctx.renderUsageSheetContent();
    assert.match(heroHtml, /可用 1 \/ 共 2 号 · 1 限流/, 'Hero 脚注应扣减 429 限流号并标明限流数量，且分母不含免费/无积分号');
    assert.match(heroHtml, /class="usage-hc-label" title="WorkBuddy 国内剩余积分">WorkBuddy 国内 · 积分</, 'Hero 卡片标题应写明站点并补 title');
    assert.match(heroHtml, /class="usage-dq-label" title="[^"]+"/, '订阅子项标题应补 title 防截断');
  }

  // 10. 告警卡推荐备用号不得指向当前已激活账号。
  {
    const { ctx } = createFixture();
    const d = JSON.parse(JSON.stringify(data));
    const agy = d.quotas.find(q => q.engine === 'agy');
    agy.active_account_id = 'agy-2';
    agy.accounts_quotas = [
      {...agy.accounts_quotas[0], is_active: false, rate_limited: true},
      {...agy.accounts_quotas[1], is_active: true, rate_limited: false, cooldowns: []},
    ];
    d.activeCooldowns = [{ engine: 'agy', scope: 'account', bucket: 'all', model: '', account_id: 'agy-main', remaining_sec: 120, until_cn: '12:00', reason: '429' }];
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = { kind: 'overview' };
    ctx.state.usageCache = {cache_schema_version: 2, analytics: d.analytics, usage: d.analytics, quotas: d.quotas, custom_providers: [], gateways: [], active_cooldowns: d.activeCooldowns};
    const alertPage = ctx.renderUsageSheetContent();
    assert.match(alertPage, /class="usage-focus-alert is-err"/, '应渲染异常告警卡');
    assert.doesNotMatch(alertPage, /data-usage-switch-acct/, '告警卡不再提供切至备用号按钮');
    assert.doesNotMatch(alertPage, /class="usage-ab-actions"|data-usage-select="account:[^"]*"[^>]*>查看|切至/, '告警卡不得渲染查看/切至按钮');
  }

  // 11. 窗口标签不得出现双中点（如 Claude Opus · · 5 小时）。
  {
    const { ctx } = createFixture();
    const d = JSON.parse(JSON.stringify(data));
    const agy = d.quotas.find(q => q.engine === 'agy');
    const wins = [
      { label: 'Claude Opus · 5h', window: '5h', used_pct: 20 },
      { label: 'Claude Opus · weekly', window: 'weekly', used_pct: 40 },
    ];
    agy.windows = wins;
    agy.accounts_quotas.forEach(acct => { acct.windows = JSON.parse(JSON.stringify(wins)); });
    ctx.state.usageDays = 7;
    ctx.state.usageCache = {cache_schema_version: 2, analytics: d.analytics, usage: d.analytics, quotas: d.quotas, custom_providers: [], gateways: [], active_cooldowns: []};
    const built = ctx.buildUsageWorkbenchModel(ctx.state.usageCache);
    const detailPage = ctx.renderUsageAccountDetail(ctx.state.usageCache, 'agy', 'agy-main', built);
    const heroPage = ctx.renderUsageHeroGrid(ctx.state.usageCache, built);
    assert.doesNotMatch(detailPage, /·\s*·/, '单账号窗口标题不得出现双中点');
    assert.doesNotMatch(heroPage, /·\s*·/, 'Hero 窗口标题不得出现双中点');
    assert.match(detailPage, /Claude Opus · 5 小时/, '窗口标题应保留单中点与短周期');
    assert.match(detailPage, /Claude Opus · 周额度/, '周窗口标题应保留单中点');
  }

  // 12. 窄屏跨 860px 断点切回宽屏：收起移动抽屉并自动回填主详情区，杜绝白屏。
  {
    const { ctx, detailEl, drawerEl, window: win } = createFixture();
    win.innerWidth = 390;
    ctx.innerWidth = 390;
    ctx.state.engineAccounts = {
      agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }, { id: 'agy-2', name: 'Antigravity 备用号' }] },
      workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WB 主号' }] },
    };
    ctx.state.accountQuotas = {};
    ctx.state.usageDays = 7;
    ctx.state.usageCache = {cache_schema_version: 2, analytics: data.analytics, usage: data.analytics, quotas: data.quotas, custom_providers: [], gateways: [], active_cooldowns: data.activeCooldowns};
    await ctx.openUsageSheet(false, 'analytics');
    assert.match(usageSrc, /matchMedia\('\(max-width: 860px\)'\)/, '应注册 860px 断点媒体查询监听');
    win.innerWidth = 1440;
    ctx.innerWidth = 1440;
    ctx.state.usageMobileDetailOpen = true;
    ctx.syncUsageBreakpointLayout();
    assert.equal(ctx.state.usageMobileDetailOpen, false, '切回宽屏应自动收起移动抽屉状态');
    assert.match(detailEl.innerHTML, /data-usage-detail-overview/, '切回宽屏应回填主详情区，杜绝白屏');
    assert.equal(drawerEl.classList.contains('is-open'), false, '切回宽屏后抽屉应保持关闭');
    assert.equal(drawerEl.attrs['aria-hidden'], 'true', '切回宽屏后抽屉 aria-hidden 应为 true');
  }

  // 13. 30 天选中非刻度列：锁定态引导线、胶囊、aria-pressed 与零消耗日摘要。
  {
    const { ctx } = createFixture();
    const todayKey = ctx.getTodayDateKeyCn();
    const shift = delta => {
      const [y, m, d] = todayKey.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d + delta));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    };
    const targetKey = shift(-17);
    const cache30 = {
      cache_schema_version: 2,
      analytics: {...data.analytics, days: 30},
      usage: {...data.analytics, days: 30},
      quotas: data.quotas, custom_providers: [], gateways: [], active_cooldowns: [],
    };
    ctx.state.usageDays = 30;
    ctx.state.usageCache = cache30;
    ctx.state.usageAcctDay = targetKey;
    ctx.state.usageAcctScope = 'day';
    const built = ctx.buildUsageWorkbenchModel(cache30);
    const html30 = ctx.renderUsageAccountDetail(cache30, 'agy', 'agy-main', built);
    const ptMatch = html30.match(new RegExp(`<g class="chart-pt[^"]*"[^>]*data-usage-acct-day="${targetKey}"[\\s\\S]*?</g></g>`));
    assert.ok(ptMatch, '应渲染目标日期交互列');
    assert.match(ptMatch[0], /class="chart-pt is-current is-locked"/, '选中非刻度列应带锁定高亮类');
    assert.match(ptMatch[0], /aria-pressed="true"/, '选中非刻度列应标记 aria-pressed=true');
    assert.match(ptMatch[0], new RegExp(`aria-label="${targetKey.slice(5)}：0 Tokens`), '选中 0 消耗日 aria-label 应显示 0 Tokens');
    assert.match(ptMatch[0], new RegExp(`<g class="trend-date-mark"><rect [^>]+/><text>${targetKey.slice(5)}</text></g>`), '选中非刻度列应渲染日期胶囊');
    assert.match(ptMatch[0], /<path class="trend-date-leader" d="[^"]*"/, '选中非刻度列应保留引导线节点');
    assert.match(html30, new RegExp(`class="trend-selected" aria-live="polite">已选 ${targetKey.slice(5)}<\\/span>`), '趋势面板应显示已选非刻度日期');
    assert.match(cssSrc, /\.chart-pt\.is-locked \.trend-date-leader\s*\{[^}]*opacity:\s*\.75/, '锁定列应显示引导线样式');
    assert.match(cssSrc, /\.chart-pt\.is-locked \.trend-date-mark\s*\{[^}]*visibility:\s*visible/, '锁定列应显示日期胶囊样式');
  }

  // 14. 按账号排行：32 位 hex 优先实时目录名、兼容 workbuddy/workbuddy_intl、default 与历史名回落。
  {
    const { ctx } = createFixture();
    const hex = 'a'.repeat(32);
    const an = {
      days: 7, totals: {}, daily: [],
      by_account: [
        {engine: 'workbuddy', account_id: 'live-1', account_name: hex, total_tokens: 300, calls: 1, models: []},
        {engine: 'workbuddy_intl', account_id: 'live-2', account_name: '', total_tokens: 200, calls: 1, models: []},
        {engine: 'agy', account_id: 'default', account_name: 'default', total_tokens: 100, calls: 1, models: []},
        {engine: 'agy', account_id: hex, account_name: hex, historical_account_name: '旧号', total_tokens: 50, calls: 1, models: []},
        {engine: 'codex', account_id: hex, account_name: hex, total_tokens: 40, calls: 1, models: []},
      ],
    };
    ctx.state.usageRankTab = 'account';
    ctx.state.engineAccounts = {
      workbuddy: {active: 'live-1', items: [{id: 'live-1', name: '实时主号'}]},
      workbuddy_intl: {active: 'live-2', items: [{id: 'live-2', name: '国际号'}]},
    };
    ctx.state.usageCache = {cache_schema_version: 2, analytics: an, usage: an, quotas: [], custom_providers: [], gateways: [], active_cooldowns: []};
    const body = ctx.renderUsageRankingContent(an, [], an).bodyHtml;
    assert.match(body, /实时主号/, 'hex 账号名应从前端账号目录解析实时名称');
    assert.match(body, /国际号/, 'workbuddy 与 workbuddy_intl 应兼容匹配目录名称');
    assert.match(body, /默认账号/, 'default 且无目录名应显示默认账号');
    assert.match(body, /旧号（已删除）/, '无目录名时应回落历史名并标注已删除');
    assert.match(body, /已删除账号/, '无目录名且无历史名才显示已删除账号');
  }

  // 15. 告警卡去重与排序、详情副标题去重、429 限流无尾随分隔符。
  {
    const { ctx } = createFixture();
    const d = JSON.parse(JSON.stringify(data));
    d.quotas = [
      {
        engine: 'agy', name: 'Antigravity', logged_in: true, account_count: 2, active_account_id: 'agy-main',
        updated_at: Date.now(), windows: [],
        accounts_quotas: [
          {account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true, rate_limited: true, cooldowns: [{remaining_sec: 45 * 60, is_429: true, model: 'm'}], windows: []},
          {account_id: 'agy-2', account_label: 'Antigravity 备用号', is_active: false, logged_in: true, rate_limited: true, cooldowns: [{remaining_sec: 2 * 3600, is_429: true, model: 'm'}], windows: []},
        ],
      },
      {
        engine: 'pi', name: 'Pi Coding Agent', logged_in: true, account_count: 1, active_account_id: 'step',
        account: 'STEP', plan: 'STEP', updated_at: Date.now(),
        windows: [{label: 'STEP · 5h', window: '5h', used_pct: 100}],
        accounts_quotas: [{account_id: 'step', account_label: 'STEP', is_active: true, logged_in: true, plan: 'STEP', account: 'STEP', windows: [{label: 'STEP · 5h', window: '5h', used_pct: 100}], updated_at: Date.now()}],
      },
    ];
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = {kind: 'overview'};
    ctx.state.usageCache = {cache_schema_version: 2, analytics: d.analytics, usage: d.analytics, quotas: d.quotas, custom_providers: [], gateways: [], active_cooldowns: []};
    const built = ctx.buildUsageWorkbenchModel(ctx.state.usageCache);
    const alertHtml = ctx.renderUsageFocusAlert(ctx.state.usageCache, built);
    assert.doesNotMatch(alertHtml, /剩\s*剩/, '告警卡剩余时间不得出现重复「剩」');
    assert.doesNotMatch(alertHtml, /最早剩/, '告警卡不得使用模糊的最早剩');
    assert.match(alertHtml, /<span class="usage-ab-strong">Antigravity 主号<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 45m<\/span>）<\/span>、<span class="usage-ab-strong">备用号<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 2h<\/span>）<\/span> 429/, '告警卡应逐个账号展示各自剩余时长');
    assert.doesNotMatch(alertHtml, /STEP STEP/, '耗尽项标题不得重复账号名前缀');
    assert.match(alertHtml, /STEP 5h 已用完/, '耗尽项应去掉重复 STEP 前缀后展示标签');
    const detailHtml = ctx.renderUsageAccountDetail(ctx.state.usageCache, 'pi', 'step', built);
    assert.doesNotMatch(detailHtml, /STEP\s*·\s*STEP/, '详情副标题不得重复主标题或已有项');
    // 仅 rate_limited 无剩余时间：左侧焦点值应显示「429 限流」而不是尾随分隔符。
    const d2 = JSON.parse(JSON.stringify(data));
    d2.quotas = [{
      engine: 'agy', name: 'Antigravity', logged_in: true, account_count: 1, active_account_id: 'agy-main',
      updated_at: Date.now(), windows: [{label: 'Gemini · 5h', window: '5h', used_pct: 20}],
      accounts_quotas: [{account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true, rate_limited: true, cooldowns: [], windows: [{label: 'Gemini · 5h', window: '5h', used_pct: 20}], updated_at: Date.now()}],
    }];
    const cache2 = {cache_schema_version: 2, analytics: d2.analytics, usage: d2.analytics, quotas: d2.quotas, custom_providers: [], gateways: [], active_cooldowns: []};
    const built2 = ctx.buildUsageWorkbenchModel(cache2);
    const paneHtml = ctx.renderUsageMasterPaneHtml(cache2, built2, {kind: 'overview'});
    assert.match(paneHtml, /429 限流/, '无剩余时间时限流账号应显示 429 限流');
    assert.doesNotMatch(paneHtml, /429 · (?=<|\s)/, '429 限流不得留下尾随分隔符');
  }

  // 16. 860px 断点双向同步 DOM 与状态，closeSheet 清理 is-usage-split。
  {
    const { ctx, detailEl, mobileBodyEl, drawerEl, window: win } = createFixture();
    const modesSrc = fs.readFileSync(path.join(staticRoot, 'src', '20_messages_modes.js'), 'utf8');
    assert.match(modesSrc, /function closeSheet\(\)[\s\S]*?classList\.remove\('is-usage-split'\)/, 'closeSheet 应清理 is-usage-split');
    assert.match(usageSrc, /function isUsageMobileLayout\(\)[\s\S]*?matchMedia\('\(max-width: 860px\)'\)/, 'isUsageMobileLayout 应唯一依赖 860px matchMedia');
    win.innerWidth = 1440; ctx.innerWidth = 1440;
    ctx.state.engineAccounts = {
      agy: {active: 'agy-main', items: [{id: 'agy-main', name: 'Antigravity 主号'}, {id: 'agy-2', name: 'Antigravity 备用号'}]},
    };
    ctx.state.accountQuotas = {};
    ctx.state.usageDays = 7;
    ctx.state.usageCache = {cache_schema_version: 2, analytics: data.analytics, usage: data.analytics, quotas: data.quotas, custom_providers: [], gateways: [], active_cooldowns: data.activeCooldowns};
    await ctx.openUsageSheet(false, 'analytics');
    assert.equal(ctx.handleUsageChoice(clickDataset({usageSelect: 'account:agy:agy-main'})), true);
    assert.match(detailEl.innerHTML, /data-usage-acct-detail="agy:agy-main"/, '宽屏应在主详情区渲染账号详情');
    // 宽 → 窄
    win.innerWidth = 390; ctx.innerWidth = 390;
    ctx.syncUsageBreakpointLayout();
    assert.equal(detailEl.innerHTML, '', '切到窄屏应清空主详情区');
    assert.match(mobileBodyEl.innerHTML, /data-usage-acct-detail="agy:agy-main"/, '切到窄屏应把详情迁入移动抽屉');
    assert.equal(ctx.state.usageMobileDetailOpen, false, '切到窄屏抽屉保持关闭');
    assert.equal(drawerEl.classList.contains('is-open'), false);
    // 窄 → 宽
    win.innerWidth = 1440; ctx.innerWidth = 1440;
    ctx.state.usageMobileDetailOpen = true;
    drawerEl.classList.toggle('is-open', true);
    ctx.syncUsageBreakpointLayout();
    assert.match(detailEl.innerHTML, /data-usage-acct-detail="agy:agy-main"/, '切回宽屏应回填主详情区');
    assert.equal(mobileBodyEl.innerHTML, '', '切回宽屏应清空移动抽屉内容');
    assert.equal(ctx.state.usageMobileDetailOpen, false, '切回宽屏应关闭移动抽屉状态');
    assert.equal(drawerEl.classList.contains('is-open'), false);
    assert.equal(drawerEl.attrs['aria-hidden'], 'true');
  }

  // 17. 工作台账号名不被 hex 覆盖、Hero 卡 2 标题不硬截断。
  {
    const { ctx } = createFixture();
    const hex = 'b'.repeat(32);
    ctx.state.engineAccounts = {
      agy: { active: 'agy-hex', items: [{ id: 'agy-hex', name: hex }] },
      codex: { active: 'codex-1', items: [{ id: 'codex-1', name: 'Codex 实时名' }] },
    };
    assert.equal(
      ctx.workbenchAccountDisplayName('agy', { account_id: 'agy-hex', account_label: '真实标签' }),
      '真实标签',
      'accountName 返回 32 位 hex 时不得覆盖真实 account_label',
    );
    assert.equal(
      ctx.workbenchAccountDisplayName('agy', { account_id: 'agy-hex', account_label: '', account_name: '历史名称' }),
      '历史名称',
      'hex live 名无效时应回退 direct 的 account_name',
    );
    assert.equal(
      ctx.workbenchAccountDisplayName('codex', { account_id: 'codex-1', account_label: 'Codex 标签' }),
      'Codex 实时名',
      '有效 live 名且不同于 rawId、非 hex 时应优先采用 live',
    );
    assert.equal(
      ctx.workbenchAccountDisplayName('codex', { account_id: 'codex-missing', account_label: '回退标签' }),
      '回退标签',
      'accountName 回退为 rawId 时应采用 direct 标签',
    );
    assert.equal(
      ctx.workbenchAccountDisplayName('agy', { account_id: 'default', account_label: '' }),
      '默认账号',
      '无任何可用名称时 default 账号回退默认账号',
    );

    ctx.state.engines = [{ id: 'gemini-long', name: 'Gemini Long Engine' }];
    ctx.state.engineAccounts = {
      'gemini-long': { active: 'gl-main', items: [{ id: 'gl-main', name: 'GL 主号' }] },
      workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WB 主号' }] },
    };
    ctx.state.accountQuotas = {};
    ctx.state.usageDays = 7;
    const longData = {
      cache_schema_version: 2,
      analytics: {...data.analytics, by_account: [], daily: [], totals: {}},
      usage: {...data.analytics, by_account: [], daily: [], totals: {}},
      quotas: [
        { engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits', credits_total: 100, credits_capacity: 200, windows: [], updated_at: Date.now(),
          accounts_quotas: [{ account_id: 'wb-main', account_label: 'WB 主号', is_active: true, logged_in: true, credits_total: 100, credits_capacity: 200, windows: [] }] },
        { engine: 'gemini-long', name: 'Gemini Long Engine', logged_in: true, plan: 'Pro', account: 'gl@example.com', account_count: 1, updated_at: Date.now(),
          windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }],
          accounts_quotas: [{ account_id: 'gl-main', account_label: 'GL 主号', is_active: true, logged_in: true, windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }] }] },
      ],
      custom_providers: [], gateways: [], active_cooldowns: [],
    };
    const built = ctx.buildUsageWorkbenchModel(longData);
    const hero = ctx.renderUsageHeroGrid(longData, built);
    assert.match(hero, /title="Gemini Long Engine · 订阅余量">Gemini Long Engine · 余量</, 'Hero 卡 2 标题应完整渲染并保留 title，不得硬截断为省略号');
    assert.ok(!/Gemini Lo… · 余量/.test(hero), 'Hero 卡 2 标题不应再按 9 字硬截断');
    assert.ok(!/\.slice\(0,\s*8\)\s*\+\s*'…'/.test(usageSrc.slice(usageSrc.indexOf('function renderUsageHeroGrid'), usageSrc.indexOf('function renderUsageOverviewDetail'))), 'Hero 标题源码不应残留硬截断逻辑');
  }

  // 18. 绑定渠道原位余额、极简主目录、金额/积分分层与重置时刻。
  {
    const { ctx, detailEl, pending } = createFixture();
    const pid = 'custom_step';
    const healthyLive = {
      ok: true, unlimited: false, total: 5000, used: 4634.95, remaining: 365.05,
      used_pct: 92.699, remaining_pct: 7.301, currency: 'CNY', period_key: 'total', period_label: '累计',
      used_text: '¥4,634.95', total_text: '¥5,000', remaining_text: '¥365.05', updated_at: Date.now() - 60000,
    };
    const provider = {id: pid, name: 'STEP', has_key: true, default_model: 'step-5',
      remote_quota_effective: {enabled: true, auto: false, preset: 'step', label: 'STEP'},
      remote_quota: healthyLive,
      budget: {total_limit_usd: 5000, total_remaining_usd: 365.05, total_used_pct: 92.699}};
    const quotas = [{engine: 'pi', name: 'Pi Coding Agent', logged_in: true, is_gateway_binding: true,
      provider_id: pid, plan: 'STEP', account: 'STEP', active_account_id: 'step', updated_at: Date.now(),
      windows: [{label: 'STEP 额度（累计）', window: 'total', used_pct: 92.7, value_text: '¥365.05 (7.3%)'}],
      accounts_quotas: [{account_id: 'step', account_label: 'STEP', is_active: true, logged_in: true, plan: 'STEP',
        windows: [{label: 'STEP 额度（累计）', window: 'total', used_pct: 92.7, value_text: '¥365.05 (7.3%)'}]}]}];
    const analytics = {...data.analytics, daily: [], by_account: [], by_engine: [], by_model: [], totals: {}};
    const cache = {cache_schema_version: 2, analytics, usage: analytics, quotas, custom_providers: [provider], gateways: [], active_cooldowns: []};
    ctx.state.usageCache = cache;
    ctx.state.customProviders = [provider];
    ctx.state.providerQuotaLive = {[pid]: healthyLive};
    ctx.state.engineAccounts = {pi: {active: 'step', items: [{id: 'step', name: 'STEP'}]}};
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = {kind: 'account', engine: 'pi', accountId: 'step'};
    const built = ctx.buildUsageWorkbenchModel(cache);
    const snap = ctx.accountQuotaSnapshot('pi', quotas[0], built.engineEntries[0].accounts[0], built.providers);
    assert.equal(snap.exhausted, false, 'STEP 剩余 ¥365.05（7.3%）不得判定用完');
    assert.equal(snap.lowBalance, false, 'STEP 剩余 ¥365.05 高于 ¥50 且占比高于 5%，不得判定偏低');
    assert.equal(snap.tone, 'is-ok');
    assert.deepEqual({...ctx.resolveLowBalanceThreshold(provider, 'CNY')}, {amount: 50, pct: 5}, '未配置时应保持 CNY 50 / 5% 默认阈值');
    assert.deepEqual({...ctx.resolveLowBalanceThreshold(provider, 'USD')}, {amount: 10, pct: 5}, '未配置时应保持其他币种 10 / 5% 默认阈值');
    assert.equal(ctx.resolveLowCreditThreshold(), 50, '未配置时应保持积分 50 默认阈值');

    ctx.state.uiPrefs = {low_balance_thresholds: {cny: 400, other: 12, pct: 6, credits: 30,
      providers: {[pid]: {low_balance_threshold: 400, low_balance_pct: 4}}}};
    assert.equal(ctx.accountQuotaSnapshot('pi', quotas[0], built.engineEntries[0].accounts[0], built.providers).lowBalance, true, '渠道偏好金额阈值应优先于全局 CNY 阈值');
    provider.low_balance_threshold = 100;
    provider.low_balance_pct = 1;
    assert.equal(ctx.accountQuotaSnapshot('pi', quotas[0], built.engineEntries[0].accounts[0], built.providers).lowBalance, false, '渠道卡自带阈值应优先于渠道偏好与全局偏好');
    delete provider.low_balance_threshold;
    delete provider.low_balance_pct;
    ctx.state.uiPrefs = {low_balance_thresholds: {cny: 400, other: 5, pct: 1, credits: 30, providers: {}}};
    assert.equal(ctx.accountQuotaSnapshot('pi', quotas[0], built.engineEntries[0].accounts[0], built.providers).lowBalance, true, '全局 CNY 阈值与占比阈值应生效');
    assert.equal(ctx.balanceHealth(8, 8, {currency: 'USD', total: 100, card: {id: 'other'}}).lowBalance, false, '其他币种自定义金额与占比均高于余量时不应偏低');
    ctx.state.uiPrefs = {};

    const pane = ctx.renderUsageMasterPaneHtml(cache, built, {kind: 'overview'});
    assert.doesNotMatch(pane, /API 渠道与网关|data-usage-nav-group="providers"|data-usage-select="provider:|data-usage-select="gateway:|本机网关与中转/, '左侧主目录不得再渲染渠道与网关分组或条目');
    const row = accountBlock(pane, 'account:pi:step');
    assert.match(row, /余 ¥365\.05/, 'Pi · STEP 左栏应原位显示具体剩余余额');
    assert.match(row, /累计 · 剩余 7\.3%/, '限额模式副文应显示周期与剩余百分比');
    assert.match(row, /title="[^"]*剩余 ¥365\.05[^"]*总额 ¥5,000[^"]*已用 ¥4,634\.95[^"]*币种 CNY/, '左栏悬停应给出完整剩余、总额、已用与币种');
    assert.doesNotMatch(row, /is-critical|is-err|已用完|余额偏低/, '健康 STEP 余额左栏不得标红或误报偏低');
    const piGroup = pane.slice(pane.indexOf('data-engine="pi"'));
    assert.match(piGroup, /data-check-provider-quota="custom_step"/, '支持远端余额的服务组应保留可用刷新入口');
    const topbar = ctx.renderUsageGlobalBar(cache, built);
    assert.doesNotMatch(topbar, /已用完|用完/, '健康 STEP 余额不得计入顶栏用完告警');
    assert.equal(ctx.renderUsageFocusAlert(cache, built), '', '健康 STEP 余额不得生成红条告警');

    const detail = ctx.renderUsageAccountDetail(cache, 'pi', 'step', built);
    for (const text of ['绑定渠道余额', '¥365.05', '¥4,634.95', '¥5,000', 'CNY']) assert.ok(detail.includes(text), `账号详情应完整展示绑定渠道余额：${text}`);
    assert.match(detail, /data-check-provider-quota="custom_step"/, '账号详情头部应提供查余额入口');
    assert.match(detail, /data-budget-toggle="custom_step"/, '账号详情应提供原位预算编辑入口');
    assert.match(detail, /data-low-balance-toggle="custom_step"/, '账号详情应提供轻量预警阈值入口');
    assert.match(detail, /data-manage-accounts="pi"/, '账号详情应保留账号管理');
    assert.doesNotMatch(detail, /查看渠道|data-usage-select="provider:/, '账号详情不得跳转已移除的渠道目录项');
    assert.match(detail, /remote-quota-updated/, '绑定渠道余额应显示最近更新时间');
    assert.equal((detail.match(/class="remote-quota-box/g) || []).length, 1, '绑定渠道详情只渲染一张完整余额卡');
    assert.doesNotMatch(detail, /usage-quota-metric|STEP 额度（累计）/, '绑定渠道详情不再重复渲染仅百分比窗口卡');
    assert.equal((detail.match(/role="progressbar"/g) || []).length, 2, 'fixture 只有一条本地预算时应为远端 1 条加本地 1 条');
    ctx.state.budgetEditingId = '';
    ctx.editProviderBudget(pid);
    assert.match(detailEl.innerHTML, /data-budget-save="custom_step"/, '调整预算应在账号详情原位展开编辑表单');
    assert.match(detailEl.innerHTML, /name="total_limit_usd"/, '原位预算表单应包含限额输入');
    ctx.editProviderBudget('');

    ctx.state.uiPrefs = {low_balance_thresholds: {cny: 50, pct: 5, credits: 50, providers: {other_provider: {low_balance_threshold: 7}}}};
    ctx.editLowBalanceThresholds(pid);
    assert.match(detailEl.innerHTML, /data-low-balance-save="custom_step"/, '预警阈值应在绑定渠道余额卡原位展开');
    assert.match(detailEl.innerHTML, /name="low_balance_threshold"/, '预警阈值表单应包含金额输入');
    assert.match(detailEl.innerHTML, /name="low_balance_pct"/, '预警阈值表单应包含占比输入');
    assert.match(detailEl.innerHTML, /name="credits"/, '预警阈值表单应包含积分输入');
    const thresholdSubmit = {disabled: false};
    const thresholdStatus = {textContent: ''};
    const thresholdForm = {
      dataset: {lowBalanceSave: pid},
      elements: {low_balance_threshold: {value: '420'}, low_balance_pct: {value: '8'}, credits: {value: '60'}},
      querySelector: selector => selector === '[data-low-balance-save]' ? thresholdSubmit : (thresholdStatus),
    };
    const thresholdSaving = ctx.saveLowBalanceThresholdForm(thresholdForm);
    const thresholdRequest = pending.shift();
    assert.equal(thresholdRequest.url, '/api/ui-prefs', '预警阈值应调用既有偏好保存接口');
    assert.equal(thresholdRequest.opts.method, 'POST');
    const thresholdPayload = JSON.parse(thresholdRequest.opts.body);
    assert.deepEqual(thresholdPayload.low_balance_thresholds.providers[pid], {low_balance_threshold: 420, low_balance_pct: 8});
    assert.equal(thresholdPayload.low_balance_thresholds.credits, 60);
    assert.equal(thresholdPayload.low_balance_thresholds.providers.other_provider.low_balance_threshold, 7, '保存当前渠道时不得覆盖其他渠道阈值');
    thresholdRequest.resolve({ok: true, ui_prefs: {low_balance_thresholds: thresholdPayload.low_balance_thresholds}});
    assert.equal(await thresholdSaving, true, '偏好接口确认后预警阈值保存应成功');
    assert.equal(ctx.state.uiPrefs.low_balance_thresholds.providers[pid].low_balance_threshold, 420);
    assert.equal(ctx.state.lowBalanceEditingId, '');
    ctx.state.uiPrefs = {};

    const lowLive = {...healthyLive, total: 5000, used: 4965, remaining: 35, used_pct: 99.3, remaining_pct: 0.7,
      used_text: '¥4,965', remaining_text: '¥35'};
    ctx.state.providerQuotaLive = {[pid]: lowLive};
    const lowSnap = ctx.accountQuotaSnapshot('pi', quotas[0], built.engineEntries[0].accounts[0], built.providers);
    assert.equal(lowSnap.exhausted, false, 'STEP 剩余 ¥35 不得判定用完');
    assert.equal(lowSnap.lowBalance, true, 'STEP 剩余 ¥35 应判定余额偏低');
    assert.equal(lowSnap.tone, 'is-warn');
    const lowPane = ctx.renderUsageMasterPaneHtml(cache, built, {kind: 'overview'});
    assert.match(accountBlock(lowPane, 'account:pi:step'), /余额偏低/);
    assert.doesNotMatch(accountBlock(lowPane, 'account:pi:step'), /is-critical|is-err|已用完/);
    assert.doesNotMatch(ctx.renderUsageGlobalBar(cache, built), /已用完|用完/, '低余额不得计入用完告警');

    const zeroLive = {...lowLive, used: 5000, remaining: 0, used_pct: 100, remaining_pct: 0, used_text: '¥5,000', remaining_text: '¥0'};
    ctx.state.providerQuotaLive = {[pid]: zeroLive};
    const zeroSnap = ctx.accountQuotaSnapshot('pi', quotas[0], built.engineEntries[0].accounts[0], built.providers);
    assert.equal(zeroSnap.exhausted, true, 'STEP 余额归零才判定用完');
    assert.equal(zeroSnap.lowBalance, false);
    assert.equal(zeroSnap.tone, 'is-err');
    const zeroPane = ctx.renderUsageMasterPaneHtml(cache, built, {kind: 'overview'});
    assert.match(accountBlock(zeroPane, 'account:pi:step'), /已用完/);
    assert.match(ctx.renderUsageGlobalBar(cache, built), /1 个已用完/, '归零余额应计入顶栏用完计数');

    const creditsCache = avail => {
      const creditQuotas = [{engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits', active_account_id: 'wb-main',
        credits_total: avail, credits_capacity: 1000, credits_used_pct: 100 - avail / 10, windows: [],
        accounts_quotas: [{account_id: 'wb-main', account_label: 'WB 主号', is_active: true, logged_in: true, display_mode: 'credits',
          credits_total: avail, credits_capacity: 1000, credits_used_pct: 100 - avail / 10, windows: [],
          checkin: {active: true, today_checked_in: false, daily_credit: 25}}]}];
      const value = {...cache, quotas: creditQuotas, custom_providers: [], active_cooldowns: []};
      ctx.state.usageCache = value;
      ctx.state.providerQuotaLive = {};
      return {value, built: ctx.buildUsageWorkbenchModel(value)};
    };
    const lowCredits = creditsCache(35);
    const lowCreditSnap = ctx.accountQuotaSnapshot('workbuddy', lowCredits.value.quotas[0], lowCredits.built.engineEntries[0].accounts[0]);
    assert.equal(lowCreditSnap.exhausted, false, '可用积分 35 不得判定用完');
    assert.equal(lowCreditSnap.lowBalance, true, '可用积分 35 应判定积分偏低');
    assert.equal(lowCreditSnap.tone, 'is-warn');
    const lowCreditPane = ctx.renderUsageMasterPaneHtml(lowCredits.value, lowCredits.built, {kind: 'overview'});
    assert.match(lowCreditPane, /积分偏低/);
    assert.match(lowCreditPane, /可签到 \+25/);
    assert.doesNotMatch(lowCreditPane, /is-critical|已用完/);
    assert.match(ctx.renderUsageAccountDetail(lowCredits.value, 'workbuddy', 'wb-main', lowCredits.built), /积分偏低/);
    const zeroCredits = creditsCache(0);
    assert.equal(ctx.accountQuotaSnapshot('workbuddy', zeroCredits.value.quotas[0], zeroCredits.built.engineEntries[0].accounts[0]).exhausted, true, '可用积分为零才判定用完');
    assert.match(ctx.renderUsageGlobalBar(zeroCredits.value, zeroCredits.built), /1 个已用完/);
    const normalCredits = creditsCache(353);
    const normalCreditSnap = ctx.accountQuotaSnapshot('workbuddy', normalCredits.value.quotas[0], normalCredits.built.engineEntries[0].accounts[0]);
    assert.equal(normalCreditSnap.exhausted, false);
    assert.equal(normalCreditSnap.lowBalance, false);
    assert.equal(normalCreditSnap.text, '积分 353/1,000', '积分 >50 时保持原有展示文案');
    assert.doesNotMatch(ctx.renderUsageMasterPaneHtml(normalCredits.value, normalCredits.built, {kind: 'overview'}), /积分偏低|已用完/);
    ctx.state.uiPrefs = {low_balance_thresholds: {credits: 400}};
    assert.equal(ctx.accountQuotaSnapshot('workbuddy', normalCredits.value.quotas[0], normalCredits.built.engineEntries[0].accounts[0]).lowBalance, true, '自定义积分阈值应影响积分偏低展示');
    const normalAccount = normalCredits.built.engineEntries[0].accounts[0];
    normalAccount.low_balance_threshold = 30;
    assert.equal(ctx.accountQuotaSnapshot('workbuddy', normalCredits.value.quotas[0], normalAccount).lowBalance, false, '账号卡自带积分阈值应优先于全局积分偏好');
    delete normalAccount.low_balance_threshold;
    ctx.state.uiPrefs = {low_balance_thresholds: {credits: 30}};
    assert.equal(ctx.accountQuotaSnapshot('workbuddy', lowCredits.value.quotas[0], lowCredits.built.engineEntries[0].accounts[0]).lowBalance, false, '提高积分阈值后 35 积分可恢复常规展示');
    assert.equal(ctx.accountQuotaSnapshot('workbuddy', zeroCredits.value.quotas[0], zeroCredits.built.engineEntries[0].accounts[0]).exhausted, true, '自定义积分阈值不得改变零积分已用完口径');
    ctx.state.uiPrefs = {};

    const resetWin = {label: 'Gem 周', window: 'weekly', used_pct: 28, resets_at: Date.UTC(2030, 11, 24, 0, 25)};
    assert.match(ctx.formatQuotaResetSummary(resetWin, false), /后重置 · 12-24 08:25$/, '重置摘要应显示东八区具体时刻');
    assert.equal(ctx.formatQuotaResetShortSummary(resetWin, false), '12-24 08:25 重置');
    assert.equal(ctx.formatQuotaResetSummary({label: '累计', window: 'total', used_pct: 7.3}, false), '', '无真实重置时间时不得显示重置摘要');
    const metric = ctx.renderAccountWindowMetric(cache, 'agy', {}, {}, resetWin, []);
    assert.match(metric, /后重置 · 12-24 08:25/, '账号详情窗口脚部应显示重置摘要');
    assert.match(metric, /东八区 2030-12-24 08:25/, '重置摘要悬停应给出完整东八区时刻');
    const noResetMetric = ctx.renderAccountWindowMetric(cache, 'agy', {}, {}, {label: '累计', window: 'total', value_text: '¥365.05（已用 92.7%）'}, []);
    assert.match(noResetMetric, /¥365\.05（已用 92\.7%）/, '非渠道窗口也应清晰展示 value_text');
    assert.match(noResetMetric, /usage-qm-pct mono[^>]*>—</, '已用百分比不能被误认为剩余百分比');
    assert.doesNotMatch(noResetMetric, /重置时间未知/, '无重置时间窗口不得出现未知噪点');

    const longQuotas = [{engine: 'pi', name: 'Pi Coding Agent', logged_in: true, plan: 'STEP', active_account_id: 'step',
      windows: [{label: 'STEP · 累计', window: 'total', used_pct: 95}],
      accounts_quotas: [{account_id: 'step', account_label: 'STEP', is_active: true, logged_in: true,
        windows: [{label: 'STEP · 累计', window: 'total', used_pct: 95}]}]}];
    const longCache = {...cache, quotas: longQuotas, custom_providers: [], active_cooldowns: []};
    ctx.state.usageCache = longCache;
    ctx.state.providerQuotaLive = {};
    const longBuilt = ctx.buildUsageWorkbenchModel(longCache);
    const longPane = ctx.renderUsageMasterPaneHtml(longCache, longBuilt, {kind: 'overview'});
    assert.doesNotMatch(longPane, /已用完|用完|is-critical/, '长周期累计额度剩余 5% 只提示低余量，不得误判用完');
    assert.match(longPane, /is-warn/, '长周期累计额度低余量应标黄');
    const plainGroup = longPane.slice(longPane.indexOf('data-engine="pi"'));
    assert.doesNotMatch(plainGroup, /data-quota-card-refresh|data-check-provider-quota/, '不支持实时刷新且未绑定可查渠道的服务组应隐藏刷新按钮');

    ctx.state.usageSelection = {kind: 'provider', id: pid};
    assert.deepEqual({...ctx.resolveUsageSelection(cache, built)}, {kind: 'overview'}, '旧 provider 选择应自动回退总览');
    assert.equal(ctx.state.usageSelection.kind, 'overview');
    ctx.state.usageSelection = {kind: 'gateway'};
    assert.match(ctx.renderUsageDetailHtml(cache, null, built), /data-usage-detail-overview/, '旧 gateway 选择应回退总览而非空白详情');

    const exhaustedCache = {...longCache, quotas: [{engine: 'codex', name: 'Codex', logged_in: true, plan: 'Pro', active_account_id: 'codex-main',
      windows: [{label: '5h', window: '5h', used_pct: 100}],
      accounts_quotas: [{account_id: 'codex-main', account_label: 'Codex 主号', is_active: true, logged_in: true,
        windows: [{label: '5h', window: '5h', used_pct: 100}]}]}]};
    ctx.state.usageCache = exhaustedCache;
    const exhaustedBuilt = ctx.buildUsageWorkbenchModel(exhaustedCache);
    const exhaustedTopbar = ctx.renderUsageGlobalBar(exhaustedCache, exhaustedBuilt);
    assert.match(exhaustedTopbar, /data-usage-alert-jump="codex:codex-main"/, '仅有用完告警时顶栏胶囊应回退跳转首个耗尽账号');
  }

  // 19. 纯图标刷新反馈委托共享组件：14×14、1200ms、重绘保活、失败不打绿勾。
  {
    const { ctx } = createFixture();
    const delays = [];
    ctx.setTimeout = (fn, ms) => { delays.push(ms); return 0; };
    const btn = makeNode();
    btn.dataset.iconOnly = '1';
    btn.dataset.quotaCardRefresh = 'pi';
    btn.dataset.iconIdleTitle = '刷新 Pi 额度';
    btn.setAttribute('title', '刷新 Pi 额度');
    btn.innerHTML = '<svg data-idle="refresh"></svg>';
    ctx.document.querySelectorAll = selector => selector === '[data-quota-card-refresh]' ? [btn] : [];
    ctx.markQuotaCardRefreshDone('pi');
    assert.match(btn.innerHTML, /usage-refresh-done-ico/, '成功刷新应显示共享组件生成的绿勾');
    assert.match(btn.innerHTML, /width="14" height="14"/, '纯图标完成态应固定为 14×14');
    assert.doesNotMatch(btn.innerHTML, /刷新中|已刷新/, '纯图标按钮不得写入文字');
    assert.ok(delays.includes(1200), '共享完成态应保持 1200ms 恢复窗口');
    assert.equal(ctx.IconButtonFeedback.isDoneActive('quota-card:pi'), true);

    const replacement = makeNode();
    replacement.dataset.iconOnly = '1';
    replacement.dataset.quotaCardRefresh = 'pi';
    replacement.dataset.iconIdleTitle = '刷新 Pi 额度';
    replacement.setAttribute('title', '刷新 Pi 额度');
    replacement.innerHTML = '<svg data-idle="refresh"></svg>';
    ctx.syncUsageRefreshFeedback({querySelectorAll: () => [replacement]});
    assert.match(replacement.innerHTML, /usage-refresh-done-ico/, '重绘后的新按钮应同步保活绿勾');
    assert.equal(ctx.IconButtonFeedback.isDoneActive('quota-card:pi'), true, '重绘不得延长或清空共享完成态');
    ctx.IconButtonFeedback.setError(replacement, {key: 'quota-card:pi', errorTitle: '刷新失败，请重试'});
    assert.doesNotMatch(replacement.innerHTML, /usage-refresh-done-ico/, '失败反馈不得显示绿勾');
    assert.equal(replacement.getAttribute('title'), '刷新失败，请重试');
    assert.equal(ctx.IconButtonFeedback.isDoneActive('quota-card:pi'), false);
  }

  // 20. 绑定渠道本地预算空态收敛、预警阈值防误触保存与两表单互斥。
  {
    const { ctx, detailEl, pending } = createFixture();
    const pid = 'custom_step';
    const live = {
      ok: true, unlimited: false, total: 5000, used: 4634.95, remaining: 365.05,
      used_pct: 92.699, remaining_pct: 7.301, currency: 'CNY', period_key: 'total', period_label: '累计',
      used_text: '¥4,634.95', total_text: '¥5,000', remaining_text: '¥365.05', updated_at: Date.now() - 60000,
    };
    const makeCache = budget => {
      const provider = {
        id: pid, name: 'STEP', has_key: true, default_model: 'step-5',
        remote_quota_effective: {enabled: true, auto: false, preset: 'step', label: 'STEP'},
        remote_quota: live,
        budget,
      };
      const quotas = [{
        engine: 'pi', name: 'Pi Coding Agent', logged_in: true, is_gateway_binding: true,
        provider_id: pid, plan: 'STEP', account: 'STEP', active_account_id: 'step', updated_at: Date.now(),
        windows: [{label: 'STEP 额度（累计）', window: 'total', used_pct: 92.7, value_text: '¥365.05 (7.3%)'}],
        accounts_quotas: [{account_id: 'step', account_label: 'STEP', is_active: true, logged_in: true, plan: 'STEP',
          windows: [{label: 'STEP 额度（累计）', window: 'total', used_pct: 92.7, value_text: '¥365.05 (7.3%)'}]}],
      }];
      const analytics = {...data.analytics, daily: [], by_account: [], by_engine: [], by_model: [], totals: {}};
      return {
        provider,
        cache: {cache_schema_version: 2, analytics, usage: analytics, quotas, custom_providers: [provider], gateways: [], active_cooldowns: []},
      };
    };

    ctx.state.providerQuotaLive = {[pid]: live};
    ctx.state.engineAccounts = {pi: {active: 'step', items: [{id: 'step', name: 'STEP'}]}};
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = {kind: 'account', engine: 'pi', accountId: 'step'};

    // 存在 budget 统计对象但未设 daily_limit_usd / total_limit_usd 时，不渲染空「本地预算」标题块。
    for (const emptyBudget of [
      {today_cost_usd: 12.3, total_cost_usd: 45.6},
      {daily_limit_usd: 0, total_limit_usd: 0, today_cost_usd: 0},
      null,
    ]) {
      const { provider, cache } = makeCache(emptyBudget);
      ctx.state.usageCache = cache;
      ctx.state.customProviders = [provider];
      const built = ctx.buildUsageWorkbenchModel(cache);
      const html = ctx.renderUsageAccountDetail(cache, 'pi', 'step', built);
      assert.doesNotMatch(html, /usage-bound-budget|本地预算/, '未配置本地限额时不得渲染空的本地预算区块');
      assert.equal((html.match(/role="progressbar"/g) || []).length, 1, '未配置本地限额时应仅渲染远端额度进度条');
    }

    // 配置了本地限额时，正常渲染 .usage-bound-budget、小标题与进度条。
    const { provider, cache } = makeCache({total_limit_usd: 5000, total_remaining_usd: 365.05, total_used_pct: 92.699});
    ctx.state.usageCache = cache;
    ctx.state.customProviders = [provider];
    const built = ctx.buildUsageWorkbenchModel(cache);
    const withBudgetHtml = ctx.renderUsageAccountDetail(cache, 'pi', 'step', built);
    assert.match(withBudgetHtml, /class="usage-bound-budget"><div class="usage-bound-budget-head"><strong>本地预算<\/strong><\/div>/, '配置本地限额时应渲染本地预算标题结构');
    assert.match(withBudgetHtml, /class="budget-meter"/, '配置本地限额时应渲染预算进度项');
    assert.equal((withBudgetHtml.match(/role="progressbar"/g) || []).length, 2, '配置单条本地限额时应渲染远端与本地共 2 条进度条');

    // 点击预警阈值表单内的输入框或表单空白区，不会误触发保存。
    const statusEl = {textContent: ''};
    const submitBtn = {tagName: 'BUTTON', disabled: false, dataset: {lowBalanceSave: ''}};
    const formEl = {
      tagName: 'FORM',
      dataset: {lowBalanceSave: pid},
      elements: {low_balance_threshold: {value: '300'}, low_balance_pct: {value: '6'}, credits: {value: '40'}},
      querySelector: selector => selector === '[data-low-balance-save]' ? submitBtn : statusEl,
      closest: selector => /\[data-low-balance-save\]/.test(selector) && !/button/i.test(selector) ? formEl : null,
    };
    submitBtn.closest = selector => {
      if (selector === 'form[data-low-balance-save]') return formEl;
      if (/button\[data-low-balance-save\]|\[data-low-balance-save\]/.test(selector)) return submitBtn;
      return null;
    };
    const inputEl = {
      tagName: 'INPUT',
      dataset: {},
      closest: selector => /button\[data-low-balance-save\]/.test(selector) ? null : (/\[data-low-balance-save\]/.test(selector) ? formEl : null),
    };
    ctx.state.uiPrefs = {low_balance_thresholds: {cny: 50, pct: 5, credits: 50, providers: {}}};
    ctx.state.lowBalanceEditingId = pid;
    assert.equal(ctx.handleUsageChoice(inputEl), false, '点击预警阈值表单内输入框不得命中保存分发');
    assert.equal(ctx.handleUsageChoice(formEl), false, '点击预警阈值表单空白区不得命中保存分发');
    assert.equal(ctx.handleUsageChoice({closest: () => formEl}), false, '即使 closest 忽略选择器返回 FORM 也不得触发保存');
    assert.equal(pending.length, 0, '点击输入框或表单空白区不得发起 /api/ui-prefs 请求');

    // 点击保存按钮才会触发保存，且能正确读取外层 form 的渠道 id。
    assert.equal(ctx.handleUsageChoice({closest: selector => /button\[data-low-balance-save\]/.test(selector) ? submitBtn : formEl}), true, '点击保存按钮应触发预警阈值保存');
    assert.equal(pending.length, 1, '点击保存按钮后应发起一次 /api/ui-prefs 请求');
    const req = pending.shift();
    assert.equal(req.url, '/api/ui-prefs');
    const savedPayload = JSON.parse(req.opts.body);
    assert.deepEqual(savedPayload.low_balance_thresholds.providers[pid], {low_balance_threshold: 300, low_balance_pct: 6});
    req.resolve({ok: true, ui_prefs: {low_balance_thresholds: savedPayload.low_balance_thresholds}});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.state.lowBalanceEditingId, '', '保存成功后应自动收起预警阈值面板');

    // 互锁对称性：打开预警阈值会收起调整预算，打开调整预算会收起预警阈值。
    ctx.state.budgetEditingId = '';
    ctx.state.lowBalanceEditingId = '';
    ctx.editLowBalanceThresholds(pid);
    assert.equal(ctx.state.lowBalanceEditingId, pid);
    assert.equal(ctx.state.budgetEditingId, '');
    assert.match(detailEl.innerHTML, /data-low-balance-save="custom_step"/);
    assert.doesNotMatch(detailEl.innerHTML, /data-budget-save="custom_step"/);

    ctx.editProviderBudget(pid);
    assert.equal(ctx.state.budgetEditingId, pid);
    assert.equal(ctx.state.lowBalanceEditingId, '', '打开调整预算时应同步清除 lowBalanceEditingId');
    assert.match(detailEl.innerHTML, /data-budget-save="custom_step"/);
    assert.doesNotMatch(detailEl.innerHTML, /data-low-balance-save="custom_step"/, '打开调整预算后应自动收起预警阈值面板');

    ctx.editLowBalanceThresholds(pid);
    assert.equal(ctx.state.lowBalanceEditingId, pid);
    assert.equal(ctx.state.budgetEditingId, '', '再次打开预警阈值时应自动收起调整预算面板');
    assert.match(detailEl.innerHTML, /data-low-balance-save="custom_step"/);
    assert.doesNotMatch(detailEl.innerHTML, /data-budget-save="custom_step"/);

    // 样式契约：存在绑定渠道卡片扁平去嵌套规则，避免双框套叠。
    assert.match(cssSrc, /\.usage-bound-provider-card\s*\{/, '缺少 .usage-bound-provider-card 样式');
    assert.match(cssSrc, /\.usage-bound-provider-body\s*\{/, '缺少 .usage-bound-provider-body 样式');
    assert.match(cssSrc, /\.usage-bound-budget\s*\{/, '缺少 .usage-bound-budget 样式');
    assert.match(cssSrc, /\.usage-bound-budget-head\s*>\s*strong/, '缺少 .usage-bound-budget-head > strong 小标题样式');
    assert.match(cssSrc, /\.usage-bound-provider-card\s+:is\(\.remote-quota-box,\s*\.budget-remote-empty\)\s*\{[^}]*border:\s*0;[^}]*border-top:\s*1px solid var\(--line\);[^}]*background:\s*transparent;/, '绑定渠道卡片内应去除 .remote-quota-box / .budget-remote-empty 嵌套边框与底色');
  }

  // 21. 焦点总览提示栏显示具体账户与快捷直达 + 模型明细费用列（含 0 费用、小额费用与响应式 CSS）。
  {
    const { ctx, detailEl } = createFixture();
    const soonIso = new Date(Date.now() + 36 * 3600 * 1000).toISOString();
    ctx.state.engineAccounts = {
      workbuddy_intl: { active: 'wb-7', items: [{ id: 'wb-7', name: '7' }, { id: 'wb-1', name: '1' }, { id: 'wb-3', name: '3' }, { id: 'wb-5', name: '5' }] },
      workbuddy: { active: 'wb-hym', items: [{ id: 'wb-hym', name: 'hym' }] },
      agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }] },
    };
    ctx.state.usageDays = 7;

    // 21a. 健康态单个待签积分：显示服务名与账户名、.usage-ab-main 左对齐结构、单按钮「查看该号」且点击切换。
    const singlePendingCache = {
      cache_schema_version: 2,
      analytics: data.analytics,
      usage: data.analytics,
      quotas: [{
        engine: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, display_mode: 'credits', active_account_id: 'wb-7',
        credits_total: 1200, credits_capacity: 2000, windows: [], updated_at: Date.now(),
        accounts_quotas: [{
          account_id: 'wb-7', account_label: '7', is_active: true, logged_in: true, display_mode: 'credits',
          credits_total: 1200, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 },
        }],
      }],
      custom_providers: [], gateways: [], active_cooldowns: [],
    };
    ctx.state.usageCache = singlePendingCache;
    const singleHtml = ctx.renderUsageFocusAlert(singlePendingCache, ctx.buildUsageWorkbenchModel(singlePendingCache));
    assert.match(singleHtml, /class="usage-focus-alert is-ok"/);
    assert.match(singleHtml, /class="usage-ab-main"/, '健康提示栏应使用 .usage-ab-main 左对齐包裹徽章与文案');
    assert.match(singleHtml, /class="usage-ab-badge is-ok">提示</, '健康提示栏徽章应带 .is-ok 类');
    assert.match(singleHtml, /待签积分：WorkBuddy 国际 7/, '单个待签积分应显示具体服务名与账户名');
    assert.doesNotMatch(singleHtml, /class="usage-ab-actions"|data-usage-select|查看该号|查看 [^<]*<\/button>|切至/, '健康提示栏不得渲染查看/切至按钮');
    assert.doesNotMatch(singleHtml, /<div class="usage-ab-actions">/, '健康提示栏不得包含按钮操作区');

    // 21b. 健康态多账号分组完整列出全部账号、临期积分提示，不再截断或提供快捷跳转按钮。
    const multiPendingCache = {
      cache_schema_version: 2,
      analytics: data.analytics,
      usage: data.analytics,
      quotas: [
        {
          engine: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, display_mode: 'credits', active_account_id: 'wb-1',
          credits_total: 2000, credits_capacity: 4000, windows: [], updated_at: Date.now(),
          accounts_quotas: [
            { account_id: 'wb-1', account_label: '1', is_active: true, logged_in: true, display_mode: 'credits', credits_total: 1000, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 } },
            { account_id: 'wb-3', account_label: '3', is_active: false, logged_in: true, display_mode: 'credits', credits_total: 1000, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 }, nearest_expire_at_iso: soonIso },
            { account_id: 'wb-5', account_label: '5', is_active: false, logged_in: true, display_mode: 'credits', credits_total: 500, credits_capacity: 1000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 } },
          ],
        },
        {
          engine: 'workbuddy', name: 'WorkBuddy 国内', logged_in: true, display_mode: 'credits', active_account_id: 'wb-hym',
          credits_total: 800, credits_capacity: 1000, windows: [], updated_at: Date.now(),
          accounts_quotas: [
            { account_id: 'wb-hym', account_label: 'hym', is_active: true, logged_in: true, display_mode: 'credits', credits_total: 800, credits_capacity: 1000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 } },
          ],
        },
      ],
      custom_providers: [], gateways: [], active_cooldowns: [],
    };
    const multiHtml = ctx.renderUsageFocusAlert(multiPendingCache, ctx.buildUsageWorkbenchModel(multiPendingCache));
    assert.match(multiHtml, /4 个待签积分：WorkBuddy 国际 1、3、5、WorkBuddy 国内 hym/, '超过 3 个待签账号应完整列出全部具体账号');
    assert.doesNotMatch(multiHtml, /等\s*\d+\s*个/, '待签账号不得折叠为等 N 个');
    assert.match(multiHtml, /积分临期：WorkBuddy 国际 3/, '临期积分应显示具体服务名与账户名');
    assert.match(multiHtml, /title="4 个待签积分：WorkBuddy 国际 1、3、5、WorkBuddy 国内 hym · 积分临期：WorkBuddy 国际 3"/, 'title 属性应包含完整待签与临期账户列表');
    assert.doesNotMatch(multiHtml, /class="usage-ab-actions"|data-usage-select|查看 [^<]*<\/button>|切至/, '健康提示栏多账号时也不得渲染查看/切至按钮');

    // 21c. 存在 429 告警时，副文案 .usage-ab-sub 也应带具体待签与临期账户名单。
    const errWithCreditsCache = {
      ...multiPendingCache,
      quotas: [
        {
          engine: 'agy', name: 'Antigravity', logged_in: true, active_account_id: 'agy-main', updated_at: Date.now(),
          windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }],
          accounts_quotas: [{ account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true, rate_limited: true, cooldowns: [{ remaining_sec: 300, is_429: true, model: 'm' }], windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }] }],
        },
        {
          engine: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, display_mode: 'credits', active_account_id: 'wb-7',
          credits_total: 1200, credits_capacity: 2000, windows: [], updated_at: Date.now(),
          accounts_quotas: [{
            account_id: 'wb-7', account_label: '7', is_active: true, logged_in: true, display_mode: 'credits',
            credits_total: 1200, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 },
            nearest_expire_at_iso: soonIso,
          }],
        },
      ],
    };
    const errHtml = ctx.renderUsageFocusAlert(errWithCreditsCache, ctx.buildUsageWorkbenchModel(errWithCreditsCache));
    assert.match(errHtml, /class="usage-focus-alert is-err is-multiline"/);
    assert.match(errHtml, /class="usage-ab-sub" title="待签积分：WorkBuddy 国际 7 · 积分临期：WorkBuddy 国际 7">待签积分：WorkBuddy 国际 7 · 积分临期：WorkBuddy 国际 7<\/span>/, '存在 429 时副文案也应列出具体待签与临期账户');

    // 21d. 模型明细 0 费用与小额费用（4 位小数）渲染校验。
    const todayKey = ctx.getTodayDateKeyCn();
    const zeroCostCache = {
      cache_schema_version: 2,
      analytics: {
        days: 7,
        totals: { total_tokens: 1200, today_tokens: 1200, cost_usd: 0.0042, turns: 2 },
        daily: [{
          date: todayKey, tokens: 1200, input_tokens: 900, cached_tokens: 0, output_tokens: 300, cost_usd: 0.0042, turns: 2,
          by_account: [{
            engine: 'workbuddy_intl', account_id: 'wb-7', account_name: '7',
            total_tokens: 1200, input_tokens: 900, cached_tokens: 0, output_tokens: 300, cost_usd: 0.0042, turns: 2, calls: 2,
            models: [
              { model: 'free-model', input_tokens: 800, cached_tokens: 0, output_tokens: 200, total_tokens: 1000, calls: 1, cost_usd: 0 },
              { model: 'tiny-model', input_tokens: 100, cached_tokens: 0, output_tokens: 100, total_tokens: 200, calls: 1, cost_usd: 0.0042 },
            ],
          }],
          by_engine: [], by_model: [],
        }],
        by_account: [], by_engine: [], by_model: [],
      },
      quotas: singlePendingCache.quotas,
      custom_providers: [], gateways: [], active_cooldowns: [],
    };
    zeroCostCache.usage = zeroCostCache.analytics;
    ctx.state.usageAcctScope = 'range';
    ctx.state.usageAcctDay = '';
    const zeroDetailHtml = ctx.renderUsageAccountDetail(zeroCostCache, 'workbuddy_intl', 'wb-7', ctx.buildUsageWorkbenchModel(zeroCostCache));
    assert.deepEqual((zeroDetailHtml.match(/<span class="usage-mt-cost mono">[^<]+<\/span>/g) || []).map(s => s.replace(/<[^>]+>/g, '')), ['$0.00', '$0.0042'], '应正确渲染 0 费用 ($0.00) 与小额费用 ($0.0042)');

    // 21e. CSS 契约：健康提示徽章不用红底，模型表格 5 列对齐且移动端不隐藏费用列。
    assert.match(cssSrc, /\.usage-ab-badge\.is-ok\s*\{[^}]*background:\s*var\(--usage-ok-soft/, '健康提示徽章应使用柔和 --usage-ok-soft 底色');
    assert.doesNotMatch(cssSrc, /\.usage-ab-badge\.is-ok\s*\{[^}]*var\(--err\)/, '健康提示徽章不得使用刺眼红底');
    assert.match(cssSrc, /\.usage-focus-alert\.is-ok\s+\.usage-ab-main\s*\{[^}]*align-items:\s*center;/, '健康提示栏应垂直居中左对齐');
    assert.match(cssSrc, /\.usage-mt-head,\s*\.usage-mt-row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+46px\s+72px\s+52px\s+72px;/, '桌面与平板端模型明细应为 5 列布局');
    assert.match(cssSrc, /\.usage-mt-row\s*>\s*\.usage-mt-cost/, '费用列应复用右对齐等宽不折行规则');
    const mobileBlocks = cssSrc.match(/@media \(max-width: 520px\) \{[\s\S]*?\n\}/g) || [];
    const mobileMtBlock = mobileBlocks.find(block => block.includes('.usage-mt-head')) || '';
    assert.ok(mobileMtBlock, '应存在覆盖 .usage-mt-head 的 @media (max-width: 520px) 规则');
    assert.doesNotMatch(mobileMtBlock, /\.usage-mt-cost\s*\{[^}]*display:\s*none/, '手机窄屏严禁隐藏费用列');
    assert.match(mobileMtBlock, /\.usage-mt-head\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+60px\s+66px;/, '手机窄屏表头应展示 模型与拆分 / 总 Token / 费用 三列');
  }

  // 22. 左侧栏引擎分组与组内账号严格对齐设置页固定顺序，不受最近使用/活跃/限流/未签到影响。
  {
    const { ctx } = createFixture();
    ctx.state.engines = [
      { id: 'agy', name: 'Antigravity' },
      { id: 'codex', name: 'Codex' },
      { id: 'workbuddy', name: 'WorkBuddy 国内' },
      { id: 'workbuddy_intl', name: 'WorkBuddy 国际' },
    ];
    ctx.state.engineAccounts = {
      agy: { active: 'agy-main', items: [{ id: 'agy-main', name: 'Antigravity 主号' }] },
      codex: { active: 'codex-main', items: [{ id: 'codex-main', name: 'Codex 主号' }] },
      workbuddy: { active: 'wb-main', items: [{ id: 'wb-main', name: 'WB 主号' }] },
      workbuddy_intl: { active: 'id2', items: [
        { id: 'id8', name: '国际 8', logged_in: true },
        { id: 'id1', name: '国际 1', logged_in: true },
        { id: 'id2', name: '国际 2', logged_in: true },
        { id: 'id3', name: '国际 3', logged_in: true },
      ] },
    };
    ctx.state.accountQuotas = {};
    ctx.state.usageDays = 7;
    ctx.state.usageSelection = {kind: 'overview'};
    const quotaBase = { logged_in: true, windows: [], updated_at: Date.now() };
    const quotas = [
      {
        ...quotaBase, engine: 'workbuddy_intl', name: 'WorkBuddy 国际', display_mode: 'credits', active_account_id: 'id2',
        last_used_at: Date.now(), credits_total: 2000, credits_capacity: 4000,
        accounts_quotas: [
          { account_id: 'id2', account_label: '国际 2', is_active: true, logged_in: true, display_mode: 'credits', credits_total: 1000, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: true, daily_credit: 25 } },
          { account_id: 'id3', account_label: '国际 3', is_active: false, logged_in: true, display_mode: 'credits', credits_total: 1000, credits_capacity: 2000, rate_limited: true, cooldowns: [{ remaining_sec: 600, is_429: true, model: 'm' }], windows: [], checkin: { active: true, today_checked_in: true, daily_credit: 25 } },
          { account_id: 'id1', account_label: '国际 1', is_active: false, logged_in: true, display_mode: 'credits', credits_total: 1000, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: false, daily_credit: 25 } },
          { account_id: 'id8', account_label: '国际 8', is_active: false, logged_in: true, display_mode: 'credits', credits_total: 1000, credits_capacity: 2000, windows: [], checkin: { active: true, today_checked_in: true, daily_credit: 25 } },
        ],
      },
      {
        ...quotaBase, engine: 'workbuddy', name: 'WorkBuddy 国内', display_mode: 'credits', active_account_id: 'wb-main',
        last_used_at: Date.now() - 1000, credits_total: 800, credits_capacity: 1000,
        accounts_quotas: [{ account_id: 'wb-main', account_label: 'WB 主号', is_active: true, logged_in: true, display_mode: 'credits', credits_total: 800, credits_capacity: 1000, windows: [] }],
      },
      {
        ...quotaBase, engine: 'codex', name: 'Codex', plan: 'Pro', active_account_id: 'codex-main',
        last_used_at: Date.now() - 2000, windows: [{ label: '5h', window: '5h', used_pct: 20 }],
        accounts_quotas: [{ account_id: 'codex-main', account_label: 'Codex 主号', is_active: true, logged_in: true, plan: 'Pro', windows: [{ label: '5h', window: '5h', used_pct: 20 }] }],
      },
      {
        ...quotaBase, engine: 'agy', name: 'Antigravity', plan: 'Ultra', active_account_id: 'agy-main',
        last_used_at: Date.now() - 3000, windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }],
        accounts_quotas: [{ account_id: 'agy-main', account_label: 'Antigravity 主号', is_active: true, logged_in: true, plan: 'Ultra', windows: [{ label: 'Gemini · 5h', window: '5h', used_pct: 20 }] }],
      },
    ];
    const cache = {cache_schema_version: 2, analytics: data.analytics, usage: data.analytics, quotas, custom_providers: [], gateways: [], active_cooldowns: []};
    ctx.state.usageCache = cache;
    const built = ctx.buildUsageWorkbenchModel(cache);
    const expectedEngines = ['agy', 'codex', 'workbuddy', 'workbuddy_intl'];
    assert.deepEqual(Array.from(built.engineEntries.map(entry => entry.engine)), expectedEngines, '引擎分组应按设置页固定顺序排列，不按 last_used_at 倒序重排');
    const pane = ctx.renderUsageMasterPaneHtml(cache, built, {kind: 'overview'});
    assert.deepEqual(Array.from([...pane.matchAll(/class="usage-nav-group" data-engine="([^"]+)"/g)].map(m => m[1])), expectedEngines, '左侧栏引擎分组 DOM 顺序应严格对齐设置页固定顺序');
    assert.deepEqual(
      Array.from(built.loggedInAccounts.filter(row => row.engine === 'workbuddy_intl').map(row => row.acct.account_id)),
      ['id8', 'id1', 'id2', 'id3'],
      'model.loggedInAccounts 组内账号顺序应与账号管理固定顺序一致',
    );
    const intlGroup = pane.slice(pane.indexOf('data-engine="workbuddy_intl"'));
    assert.deepEqual(
      Array.from([...intlGroup.matchAll(/data-usage-select="account:workbuddy_intl:([^"]+)"/g)].map(m => m[1])),
      ['id8', 'id1', 'id2', 'id3'],
      '左侧栏账号顺序应严格对齐 engineGroup(engine).items，不因当前/429/未签到跳位',
    );
    assert.match(accountBlock(pane, 'account:workbuddy_intl:id2'), /usage-tag is-ok">当前</, '活跃账号应保留「当前」标签');
    assert.match(accountBlock(pane, 'account:workbuddy_intl:id3'), /usage-tag is-err">429</, '限流账号应保留「429」标签');
  }

  console.log('用量与限额焦点层级主从双栏专项通过：状态顶栏 / 异常告警+账户直达+Hero / 三档账号 / 单账号堆叠点柱与周期联动+模型费用列 / quotas_only 保留统计 / 手机底部抽屉 / 30天稀疏刻度 / 429口径 / 双中点 / 跨断点回填 / 极简目录与绑定渠道余额分层 / 可配置预警阈值 / 共享图标反馈');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
