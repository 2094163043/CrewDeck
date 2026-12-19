'use strict';
// W7 额度页改版：直接校验 static/src 与 static/app.css，覆盖 8 项改版要点。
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
  const refreshButtons = [];
  const store = new Map();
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
    querySelectorAll: selector => selector === '[data-quota-card-refresh]' ? refreshButtons : [],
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
    Object.assign(globalThis, {
      state, renderQuotaCard, renderMultiAccountQuotaSublist, renderUsageSheetContent, renderUsageAnalyticsPane,
      renderProviderBudgetCard, escapeHtml, applyQuotaCardUpdate, refreshEngineQuotaCard, isQuotaCardRefreshing,
      quotaWindowTone, quotaRemainingTone, formatRelativeMinutes, usageRefreshButton, prewarmUsageSnapshot,
      quotaCardRefreshing
    });
  `;
  vm.runInNewContext("(() => {\n  'use strict';\n" + appSrc + '\n' + epilogue + '\n})();', ctx);
  return { ctx, nodes, pending, refreshButtons, store, window: windowObj, document };
}

const win = (label, kind, used, extra = {}) => ({ label, window: kind, used_pct: used, ...extra });
const isoIn = h => new Date(Date.now() + h * 3600000).toISOString();
const groupOf = list => ({ active: list.find(a => a.is_active)?.account_id || 'default', items: list.map(a => ({ id: a.account_id, name: a.account_label })) });

function baseCache(quotas) {
  const daily = Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${String(11 + i).padStart(2, '0')}`, tokens: 1000, cost_usd: 0.1, turns: 2 }));
  const analytics = { days: 7, totals: { tokens: 7000, cost_usd: 0.7, turns: 14 }, daily, by_model: [], by_engine: [], by_account: [] };
  return { cache_schema_version: 2, analytics, usage: analytics, quotas, custom_providers: [], gateways: [], active_cooldowns: [] };
}

// 静态契约：配色双口径、文案、刷新动效、折叠与响应式、预热只读缓存。
assert.match(usageSrc, /function quotaRemainingTone\s*\(/, '缺少统一剩余比例配色函数');
assert.match(usageSrc, /rem\s*<=\s*0[\s\S]{0,80}is-err/, '用完应为红色 is-err');
assert.match(usageSrc, /!longCycle\s*&&\s*rem\s*<\s*20[\s\S]{0,80}is-warn/, '短周期剩余 < 20% 应为黄色 is-warn');
assert.match(usageSrc, /longCycle:\s*true/, '按月积分/累计余额应使用长周期口径');
assert.match(usageSrc, /剩余 \$\{rem\}%/, '窗口百分比应显示「剩余 x%」');
assert.match(usageSrc, /function renderUsageOverviewBar\s*\(/, '缺少顶部总览条渲染');
assert.match(usageSrc, /usage-overview-row/, '顶部总览缺少每引擎一行结构');
assert.match(usageSrc, /formatRelativeMinutes/, '缺少相对更新时间');
assert.match(usageSrc, /usage-other-engines/, '缺少其它引擎折叠区');
assert.match(usageSrc, /<span>其它服务<\/span>/, '其它引擎折叠区用户可见文案应改为「其它服务」');
assert.ok(!/>[^<]*引擎[^<]*</.test(usageSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), '用量面板模板文案不应再出现「引擎」');
assert.match(usageSrc, /quotaEngineLastUsedMs/, '缺少最近使用排序');
assert.match(usageSrc, /data-quota-card-refresh/, '缺少单卡刷新按钮标记');
assert.match(usageSrc, /const quotaCardRefreshing = new Set\(\)/, '缺少卡片级 loading Set');
assert.match(usageSrc, /function applyQuotaCardUpdate\s*\(engine, card\)/, '缺少 applyQuotaCardUpdate(engine, card)');
assert.match(usageSrc, /function refreshEngineQuotaCard\s*\(engine, opts = \{\}\)/, '缺少 refreshEngineQuotaCard(engine, opts = {})');
assert.match(usageSrc, /\/api\/usage\/quotas\/refresh/, '单引擎刷新应调用 POST /api/usage/quotas/refresh');
assert.match(usageSrc, /JSON\.stringify\(\{\s*engine:\s*eng,\s*account,\s*model\s*\}\)/, '单引擎刷新 payload 应含 engine/account/model');
assert.match(usageSrc, /window\.applyQuotaCardUpdate\s*=\s*applyQuotaCardUpdate/, '对外暴露 applyQuotaCardUpdate');
assert.match(usageSrc, /window\.refreshEngineQuotaCard\s*=\s*refreshEngineQuotaCard/, '对外暴露 refreshEngineQuotaCard');
assert.match(usageSrc, /全部账号（\$\{list\.length\}）/, '多账号折叠区应显示「全部账号（N）」');
assert.match(usageSrc, /function isPriorityMultiAccount\s*\(/, '缺少多账号默认优先级过滤');
assert.match(usageSrc, /用量预测/, '「更多明细」应改名为「用量预测」');
assert.match(usageSrc, /按近 7 天速度，本周约还能用/, '用量预测应使用直白文案');
assert.ok(!usageSrc.includes('更多明细'), '源码不应再出现「更多明细」');
assert.ok(!usageSrc.includes('单价拆解'), '配额卡源码不应再展示「单价拆解」');
assert.ok(!usageSrc.includes('费用不限'), '源码不应再出现「费用不限」');
assert.match(usageSrc, /未设预算 · 设置/, '预算卡文案应为「未设预算 · 设置」');
assert.match(usageSrc, /查看单价明细表|单价 \$\/M/, '统计页应保留单价明细');
const prewarmBody = usageSrc.slice(usageSrc.indexOf('function prewarmUsageSnapshot()'), usageSrc.indexOf('let usagePrewarmScheduled'));
assert.match(prewarmBody, /quotas_only=1/, '预热应请求 quotas_only=1');
assert.ok(!/force_quota/.test(prewarmBody), '预热不得传 force_quota');
assert.match(usageSrc, /function scheduleUsagePrewarm[\s\S]*prewarmUsageSnapshot\(\)/, 'scheduleUsagePrewarm 应复用只读预热');

for (const key of ['usage-overview-bar', 'usage-overview-row', 'usage-other-engines', 'quota-card-refresh-btn', 'usage-refresh-ico.is-spinning', 'multi-acct-all-accounts', 'usage-overview-remain.is-warn', 'usage-overview-remain.is-err']) {
  assert.ok(cssSrc.includes(key), `app.css 缺少 ${key}`);
}
assert.ok(!/transition:\s*all\b/.test(cssSrc), 'app.css 禁止 transition: all');
assert.match(cssSrc, /@keyframes quota-refresh-spin/, '缺少单卡刷新转圈动画');
assert.match(cssSrc, /\.quota-card-refresh-btn\s*\{[^}]*width:\s*82px[^}]*flex:\s*0 0 auto/s, '刷新按钮应固定宽高防抖动');
assert.match(cssSrc, /\.usage-refresh-ico\s*\{[^}]*flex:\s*0 0 13px/s, '刷新图标应固定尺寸且不收缩');
assert.match(cssSrc, /@media \(hover: hover\) and \(pointer: fine\)[\s\S]*usage-overview-row:hover/, '新增 hover 应包裹在 hover 媒体查询内');
assert.match(cssSrc, /@media \(max-width: 640px\)[\s\S]*usage-overview-row/, '缺少四端响应式总览条布局');
assert.match(cssSrc, /\.multi-acct-win-pill b::before\s*\{[^}]*剩余/, '胶囊应以 CSS 呈现「剩余」前缀');
const w7Css = cssSrc.slice(cssSrc.indexOf('/* ===== W7 额度页改版'));
assert.ok(w7Css.length > 0, '缺少 W7 样式段');
assert.ok(!w7Css.includes('backdrop-filter'), 'W7 新增样式禁止毛玻璃');
// 860px 断点：宽屏严格双栏隐藏抽屉，窄屏抽屉满宽贴底且不出现双重拖拽条。
assert.match(cssSrc, /@media \(min-width: 861px\)\s*\{\s*\.usage-mobile-drawer,\s*\.sheet-panel\.is-usage-split \.usage-mobile-drawer\s*\{\s*display:\s*none;/, '≥861px 应强制隐藏移动抽屉');
assert.match(cssSrc, /@media \(max-width: 860px\)\s*\{[\s\S]*?\.sheet-panel\.is-usage-split > \.sheet-drag-handle\s*\{\s*display:\s*none;/, '≤860px 应隐藏面板自带拖拽条避免双重拖拽条');
assert.match(cssSrc, /@media \(max-width: 860px\)\s*\{[\s\S]*?\.sheet-panel\.is-usage-split \.usage-mobile-drawer\s*\{[^}]*width:\s*100%;[^}]*margin:\s*0 auto;/s, '≤860px 抽屉应满宽居中');
assert.match(cssSrc, /@media \(max-width: 860px\)\s*\{[\s\S]*?\.sheet-panel\.is-usage-split \.usage-mobile-sheet\s*\{[^}]*width:\s*100%;[^}]*left:\s*0;[^}]*right:\s*0;/s, '≤860px 移动抽屉面板应满宽贴底');
// 30 天柱状图：单柱聚焦轨道 + 自适应日期胶囊，不再使用罩住邻居柱的 46px 宽背板。
assert.match(cssSrc, /\.usage-stack-bars\.is-30d \.usage-bar-col\.is-selected::before[\s\S]*?width:\s*calc\(100% \+ 4px\);/, '30 天选中列应使用单柱聚焦轨道');
assert.match(cssSrc, /\.usage-stack-bars\.is-30d \.usage-bar-col\.is-selected \.usage-bar-day[\s\S]*?width:\s*max-content;/, '选中日期应使用完整自适应胶囊');
assert.match(cssSrc, /\.usage-stack-bars\.is-30d \.usage-bar-col\.is-tick-dim \.usage-bar-day\s*\{[^}]*opacity:/, '选中列邻近刻度应柔和淡出');

(async () => {
  // 1. 双口径配色阈值。
  {
    const { ctx } = createFixture();
    assert.equal(ctx.quotaWindowTone(win('5h', '5h', 80)), 'is-ok', '短周期剩余 20% 不应标黄');
    assert.equal(ctx.quotaWindowTone(win('5h', '5h', 81)), 'is-warn', '短周期剩余 19% 应标黄');
    assert.equal(ctx.quotaWindowTone(win('周', 'weekly', 100)), 'is-err', '短周期用完应标红');
    assert.equal(ctx.quotaWindowTone(win('月', 'monthly', 90)), 'is-warn', '长周期剩余 10% 应提示低余量而非用完');
    assert.equal(ctx.quotaWindowTone(win('月', 'monthly', 100)), 'is-err', '按月积分用完应标红');
    assert.equal(ctx.quotaWindowTone(win('累计', 'total', 95)), 'is-warn', '累计额度剩余 5% 应提示低余量而非用完');
    assert.equal(ctx.quotaWindowTone(win('累计', 'all', 95)), 'is-warn', 'all 累计额度应统一按长周期判定');
    assert.equal(ctx.quotaWindowTone(win('STEP · 累计', 'total', 100)), 'is-err', '累计额度真正耗尽仍应标红');
    assert.equal(ctx.quotaWindowTone(win('周', 'weekly', 95)), 'is-warn', '长周期周额度剩余 5% 应提示低余量而非用完');
    assert.equal(ctx.quotaWindowTone(win('积分', '5h', 90), true), 'is-ok', '累计余额剩余 10% 不应标黄');
    assert.equal(ctx.quotaWindowTone(win('积分', '5h', 100), true), 'is-err', '累计余额用完应标红');
    assert.equal(ctx.quotaRemainingTone(19.9), 'is-warn');
    assert.equal(ctx.quotaRemainingTone(0), 'is-err');
  }

  // 2/3/4. 顶部每引擎一行、剩余 x%、重置与相对更新时间、最近使用置顶与其它引擎。
  {
    const { ctx } = createFixture();
    const now = Date.now();
    const agy = {
      engine: 'agy', name: 'AGY', logged_in: true, plan: 'Ultra', account: 'main@example.com', account_count: 1,
      windows: [win('Gemini · 5 小时', '5h', 85, { reset_at_iso: isoIn(1) })],
      updated_at: now - 5 * 60000, last_used_at: now,
    };
    const wb = {
      engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits', plan: '中国站',
      account: 'wb@example.com', account_count: 1, credits_total: 100, credits_capacity: 1000, credits_used_pct: 90,
      windows: [], updated_at: now - 12 * 60000, last_used_at: now - 1000,
    };
    const codex = {
      engine: 'codex', name: 'Codex', logged_in: true, plan: 'Pro', account: 'codex@example.com', account_count: 1,
      windows: [win('5 小时窗口', '5h', 10, { reset_at_iso: isoIn(2) }), win('周限额', 'weekly', 20, { reset_at_iso: isoIn(48) })],
      updated_at: now - 120 * 60000, last_used_at: 0,
    };
    ctx.state.usageCache = baseCache([agy, wb, codex]);
    ctx.state.engineAccounts = { agy: groupOf([{ account_id: 'default', account_label: 'main@example.com', is_active: true }]), workbuddy: groupOf([{ account_id: 'default', account_label: 'wb@example.com', is_active: true }]), codex: groupOf([{ account_id: 'default', account_label: 'codex@example.com', is_active: true }]) };
    ctx.state.accountQuotas = {};
    ctx.state.usageTab = 'quotas';
    const html = ctx.renderUsageSheetContent();
    assert.match(html, /class="usage-topbar"/, '顶部状态栏应渲染');
    assert.match(html, /class="usage-status-pill/, '顶部状态胶囊应渲染');
    assert.match(html, /class="usage-master-pane"/, '左侧目录应渲染');
    assert.doesNotMatch(html, /class="usage-top-row"|data-usage-tab=/, '旧顶部双 Tab 应已移除');
    assert.match(html, /data-usage-select="overview" aria-pressed="true" aria-current="true"/, '左侧目录默认选中全局趋势与排行');
    const navAccounts = html.match(/class="usage-nav-item[^"]*" data-usage-select="account:/g) || [];
    assert.equal(navAccounts.length, 3, '左侧目录应列出每个引擎账号');
    assert.match(html, /data-usage-select="account:agy:default"[\s\S]*?>main@example\.com</, '账号行应展示当前账号');
    assert.match(html, /usage-nav-quota mono">Gem 5h · (?:\d{2}:\d{2} 重置|\d{2}-\d{2} \d{2}:\d{2})/, '账号行应追加简洁的东八区重置时刻');
    assert.doesNotMatch(html, /重置时间未知/, '没有真实重置时间时不应渲染未知噪点');
    assert.match(html, /<i class="is-warn" style="width:15\.0%"><\/i>/, '短周期低剩余应标黄');
    assert.match(html, /class="usage-nav-item is-active[^"]*" data-usage-select="account:workbuddy:default"/, '可用积分 100（>50）的账号应保持正常活跃展示');
    assert.match(html, /usage-nav-quota mono">积分 100\/1,000</, '积分账号应展示可用积分与总额');
    assert.match(html, /<i class="" style="width:10\.0%"><\/i>/, '积分 >50 时保持原有比例展示，不标红');
    const agyPos = html.indexOf('data-engine="agy"');
    const wbPos = html.indexOf('data-engine="workbuddy"');
    const codexPos = html.indexOf('data-engine="codex"');
    assert.ok(agyPos >= 0 && wbPos > agyPos && codexPos > wbPos, '左侧目录应按引擎顺序列出全部已登录账号');
    assert.ok(!html.includes('usage-other-engines'), '新工作台不再折叠其它引擎');
    assert.ok(!html.includes('引擎'), '工作台用户可见文案不应再出现「引擎」');
  }

  // 5. 单卡刷新图标、loading Set、refreshEngineQuotaCard 与 applyQuotaCardUpdate 局部合并。
  {
    const { ctx, nodes, pending, refreshButtons } = createFixture();
    const card = {
      engine: 'agy', name: 'AGY', logged_in: true, plan: 'Ultra', account: 'main@example.com', account_count: 1,
      windows: [win('Gemini · 5 小时', '5h', 42, { reset_at_iso: isoIn(1) })],
      updated_at: Date.now() - 60000,
    };
    ctx.state.usageCache = baseCache([card]);
    ctx.state.engineAccounts = { agy: groupOf([{ account_id: 'agy-main', account_label: '主号', is_active: true }]) };
    ctx.state.accountQuotas = {};
    ctx.state.selectedEngine = 'agy';
    ctx.state.selectedModel = 'gemini-pro';
    ctx.state.usageTab = 'quotas';
    const cardHtml = ctx.renderQuotaCard(card);
    assert.match(cardHtml, /data-quota-card-refresh="agy"/, '卡片标题栏应有单卡刷新图标按钮');
    assert.match(cardHtml, /<svg class="usage-refresh-ico"/, '单卡刷新按钮应含 SVG 图标');
    assert.match(cardHtml, /剩余 58%/, '隐藏详情百分比应写「剩余 x%」');
    assert.match(cardHtml, /quota-rem-compat[^>]*>余 58%</, '保留兼容隐藏节点不影响可见文案');

    const btn = makeNode('quotaRefresh');
    btn.dataset.quotaCardRefresh = 'agy';
    btn.dataset.quotaLabel = '↻ 刷新';
    const toggles = [];
    btn.classList = { toggle(name, on) { toggles.push([name, on]); }, add() {}, remove() {}, contains: () => false };
    refreshButtons.push(btn);
    const flight = ctx.refreshEngineQuotaCard('agy', { account: 'agy-main', model: 'gemini-pro' });
    assert.equal(pending.length, 1, '单卡刷新应只发一次请求');
    assert.equal(pending[0].url, '/api/usage/quotas/refresh');
    assert.equal(pending[0].opts.method, 'POST');
    assert.deepEqual(JSON.parse(pending[0].opts.body), { engine: 'agy', account: 'agy-main', model: 'gemini-pro' });
    assert.equal(ctx.isQuotaCardRefreshing('agy'), true, '刷新中应加入 loading Set');
    assert.equal(btn.disabled, true, '刷新中应禁用按钮防重复点击');
    assert.match(btn.innerHTML, /usage-refresh-ico is-spinning/, '刷新中图标应带旋转类');
    assert.equal(ctx.refreshEngineQuotaCard('agy', { account: 'agy-main' }), flight, '同引擎刷新应单飞复用');
    assert.equal(pending.length, 1, '单飞期间不得重复请求');
    pending[0].resolve({
      ok: true,
      quota: { engine: 'agy', logged_in: true, windows: [win('Gemini · 5 小时', '5h', 60, { reset_at_iso: isoIn(1) })], updated_at: Date.now() },
    });
    assert.equal(await flight, true);
    assert.equal(ctx.isQuotaCardRefreshing('agy'), false, '完成后应移出 loading Set');
    assert.equal(ctx.state.usageCache.quotas[0].windows[0].used_pct, 60, '返回后应局部合并卡片');
    assert.equal(btn.disabled, false, '完成后按钮应恢复可点');
    assert.equal(btn.innerHTML.includes('is-spinning'), false, '完成后应移除旋转类');

    // applyQuotaCardUpdate 原位更新并局部刷新弹窗 DOM。
    nodes.sheetOverlay.hidden = false;
    nodes.sheetTitle.textContent = '用量与配额';
    ctx.state.usageCache.quotas[0].windows[0].used_pct = 42;
    ctx.applyQuotaCardUpdate('agy', { windows: [win('Gemini · 5 小时', '5h', 70, { reset_at_iso: isoIn(1) })], updated_at: Date.now() });
    assert.equal(ctx.state.usageCache.quotas[0].windows[0].used_pct, 70, 'applyQuotaCardUpdate 应原位合并');
    assert.match(nodes.sheetBody.innerHTML, /余 30%/, 'applyQuotaCardUpdate 应局部刷新目录额度');
    assert.match(nodes.sheetBody.innerHTML, /data-usage-select="account:agy:agy-main"[\s\S]*?余 30%/, '目录账号行应同步刷新');
  }

  // 6. 多账号默认优先当前/异常/待签，其余收进「全部账号（N）」折叠区。
  {
    const { ctx } = createFixture();
    const accounts = Array.from({ length: 8 }, (_, i) => ({
      account_id: `acc-${i}`, account_label: `账号 ${i}`, is_active: false, logged_in: true, display_mode: 'credits',
      credits_total: 500, credits_capacity: 1000, credits_used_pct: 50, windows: [],
    }));
    accounts[6].is_active = true;
    accounts[7].error = '额度查询超时';
    ctx.state.engineAccounts = { workbuddy: groupOf(accounts) };
    ctx.state.accountQuotas = {};
    const html = ctx.renderMultiAccountQuotaSublist({
      engine: 'workbuddy', display_mode: 'credits', logged_in: true, plan: '中国站', account_count: 8,
      credits_total: 4000, credits_capacity: 8000, accounts_quotas: accounts, windows: [],
    });
    const items = html.split('<div class="multi-acct-item').slice(1);
    assert.equal(items.length, 2, '默认仅展示当前活跃与异常账号，其余正常账号应折叠');
    assert.match(html, /账号 6/, '当前活跃账号必须默认可见');
    assert.match(html, /账号 7/, '异常账号必须默认可见');
    for (const idx of [0, 1, 2, 3, 4, 5]) {
      assert.ok(!html.includes(`账号 ${idx}`), `正常非当前账号 ${idx} 应收进折叠区`);
    }
    assert.match(html, /全部账号（8）/, '折叠区应显示「全部账号（N）」');
    assert.match(html, /展开其余 6 个账号（共 8 个）/, '折叠按钮应提示其余账号数量');
    assert.match(html, /multi-acct-issue-dot/, '异常账号应带异常提示点');
  }

  // 7. 用量预测直白文案、移除配额卡单价明细、统计页保留单价明细、未设预算。
  {
    const { ctx } = createFixture();
    const card = {
      engine: 'agy', name: 'AGY', logged_in: true, plan: 'Ultra', account: 'main@example.com', account_count: 1,
      windows: [win('Gemini · 5 小时', '5h', 30, { reset_at_iso: isoIn(1) })],
      forecasts: [{ window: '5h', label: 'Gemini · 5 小时', est_limit_tokens: 10000, est_remaining_tokens: 3500,
        model_breakdown: [{ model: 'gemini-4-carbon-high', tokens: 5000, cost_usd: 1.2, cost_known: true, pricing: { pricing_known: true, in_per_1m: 4, cache_per_1m: 0.2, out_per_1m: 20 } }] }],
      updated_at: Date.now(),
    };
    ctx.state.usageCache = baseCache([card]);
    ctx.state.engineAccounts = { agy: groupOf([{ account_id: 'default', account_label: 'main@example.com', is_active: true }]) };
    ctx.state.accountQuotas = {};
    const html = ctx.renderQuotaCard(card);
    assert.match(html, />用量预测</, '折叠区标题应为「用量预测」');
    assert.match(html, /按近 7 天速度，本周约还能用 3\.5 天/, '用量预测应使用直白天数文案');
    assert.ok(!html.includes('更多明细'), '不应再显示「更多明细」');
    assert.ok(!html.includes('单价拆解'), '配额卡内不应展示单价拆解');
    assert.ok(!html.includes('quota-forecast-details'), '配额卡内不应渲染单价明细折叠');
    const analyticsHtml = ctx.renderUsageAnalyticsPane(ctx.state.usageCache);
    assert.match(analyticsHtml, /查看单价明细表/, '统计页应承接单价明细');
  }

  console.log('W7 额度页改版静态与 VM 契约通过（双口径配色 / 顶部总览 / 排序折叠 / 单卡刷新 / 多账号 / 用量预测 / 未设预算 / quotas_only 预热）');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
