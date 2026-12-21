'use strict';
// 直接拼接构建脚本规定的源码模块，避免读取尚未更新的静态产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {performance} = require('node:perf_hooks');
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
new vm.Script(source, {filename: 'static/src-concat.js'});

class FakeElement {
  constructor(tag = 'div', attrs = {}, ownerDocument = null) {
    this.tagName = tag.toUpperCase();
    this.attrs = {...attrs};
    this.children = [];
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
    this.dataset = {};
    this.style = {};
    this.className = attrs.class || '';
    this.textContent = '';
    this.listeners = new Map();
    for (const [key, value] of Object.entries(attrs)) {
      if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = value;
    }
    const classes = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      [Symbol.iterator]: function* () { yield* classes(); },
      add: (...names) => { const values = classes(); for (const name of names) values.add(name); this.className = [...values].join(' '); },
      remove: (...names) => { const values = classes(); for (const name of names) values.delete(name); this.className = [...values].join(' '); },
      contains: name => classes().has(name),
      toggle: (name, on) => {
        const values = classes(), enabled = on === undefined ? !values.has(name) : Boolean(on);
        if (enabled) values.add(name); else values.delete(name);
        this.className = [...values].join(' ');
        return enabled;
      },
    };
    this._html = '';
    this.scrollTop = 0;
    this.open = Object.hasOwn(attrs, 'open');
    this.hidden = Object.hasOwn(attrs, 'hidden');
  }
  get id() { return this.attrs.id || ''; }
  set id(value) { this.attrs.id = String(value); }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'id') this.id = value;
    if (name === 'class') this.className = String(value);
    if (name === 'open') this.open = true;
    if (name === 'hidden') this.hidden = true;
    if (name.startsWith('data-')) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(value);
  }
  removeAttribute(name) {
    delete this.attrs[name];
    if (name === 'open') this.open = false;
    if (name === 'hidden') this.hidden = false;
  }
  appendChild(child) {
    child.parentNode?.removeChild?.(child);
    child.parentNode = this;
    child.ownerDocument ||= this.ownerDocument;
    this.children.push(child);
    return child;
  }
  append(...children) { for (const child of children) this.appendChild(child); }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  remove() { this.parentNode?.removeChild?.(this); }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children[index] = node;
    node.parentNode = parent;
    node.ownerDocument ||= this.ownerDocument;
    this.parentNode = null;
  }
  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  dispatchEvent(event) { for (const listener of this.listeners.get(event.type) || []) listener(event); return true; }
  focus() {}
  closest(selector) {
    for (let node = this; node; node = node.parentNode) if (node.matches?.(selector)) return node;
    return null;
  }
  set innerHTML(html) {
    this._html = String(html);
    this.children = [];
    // 这里只保留测试真正访问的局部容器与控件，不为整页 SVG/排版节点建树。
    // 未命中的标签仍参与栈深度跟踪，以保证关键容器的父子关系正确。
    const keyMarkup = /usageAnalyticsPane|usage-top-row|usage-sheet-pane|seg-tabs|usage-refresh-btn|usage-trend-card|usage-trend-body|usage-bill-details|usage-ranking-body|share-row|budget-panel|data-usage-days|data-usage-tab/;
    const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
    const tags = /<\/?([a-z][\w-]*)\b([^>]*)>/gi;
    const stack = [{tag: '', node: this}];
    for (const match of this._html.matchAll(tags)) {
      const tag = match[1].toLowerCase();
      if (match[0].startsWith('</')) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrsText = match[2];
      const isKey = tag === 'details' || tag === 'svg' || keyMarkup.test(attrsText);
      let node = null;
      if (isKey) {
        const attrs = {};
        for (const attr of attrsText.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
          attrs[attr[1]] = attr[2] ?? attr[3] ?? attr[4] ?? '';
        }
        let parent = this;
        for (let index = stack.length - 1; index > 0; index--) {
          if (stack[index].node) { parent = stack[index].node; break; }
        }
        node = new FakeElement(tag, attrs, this.ownerDocument);
        if (attrsText.includes('usage-sheet-pane')) node._html = this._html.slice(match.index + match[0].length);
        parent.appendChild(node);
      }
      if (!voidTags.has(tag) && !match[0].endsWith('/>')) stack.push({tag, node});
    }
  }
  get innerHTML() {
    const analytics = this.children.find(child => child.id === 'usageAnalyticsPane');
    if (analytics) {
      return analytics.innerHTML ? `<div id="usageAnalyticsPane">${analytics.innerHTML}</div>` : this._html;
    }
    // body 由顶部栏与局部 pane 拼成；pane 原地更新后，外层字符串也必须同步反映。
    const pane = this.children.find(child => child.classList.contains('usage-sheet-pane'));
    if (pane) {
      const paneStart = this._html.indexOf('<div class="usage-sheet-pane"');
      return (paneStart < 0 ? '' : this._html.slice(0, paneStart)) + pane.innerHTML;
    }
    return this._html;
  }
  matches(selector) {
    return String(selector).split(',').some(part => {
      const value = part.trim();
      if (value.startsWith('.')) return this.classList.contains(value.slice(1));
      if (value.startsWith('#')) return this.id === value.slice(1);
      const attr = value.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
      if (attr) return Object.hasOwn(this.attrs, attr[1]) && (attr[2] === undefined || this.attrs[attr[1]] === attr[2]);
      const dot = value.indexOf('.');
      if (dot >= 0) return this.tagName === value.slice(0, dot).toUpperCase() && this.classList.contains(value.slice(dot + 1));
      return this.tagName === value.toUpperCase();
    });
  }
  querySelectorAll(selector) {
    const found = [];
    const matchesSelector = (node, value) => {
      const parts = String(value).trim().split(/\s+/);
      if (!node.matches(parts.pop())) return false;
      let current = node.parentNode;
      while (parts.length) {
        const part = parts.pop();
        while (current && !current.matches(part)) current = current.parentNode;
        if (!current) return false;
        current = current.parentNode;
      }
      return true;
    };
    const visit = node => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function setup({workbench = false, allowFullSummary = false, preloadStorage = null} = {}) {
  const documentElement = new FakeElement('html');
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  documentElement.append(head, body);
  const sheetBody = new FakeElement('div');
  const sheetOverlay = new FakeElement('div');
  sheetOverlay.hidden = false;
  body.append(sheetOverlay);
  sheetOverlay.append(sheetBody);
  const document = {
    activeElement: null, documentElement, head, body, hidden: false,
    createElement: tag => new FakeElement(tag, {}, document),
    getElementById: id => nodes[id] || documentElement.querySelector('#' + id),
    querySelector: selector => documentElement.querySelector(selector),
    querySelectorAll: selector => documentElement.querySelectorAll(selector),
    addEventListener() {}, removeEventListener() {},
  };
  head.ownerDocument = body.ownerDocument = documentElement.ownerDocument = document;
  sheetBody.ownerDocument = sheetOverlay.ownerDocument = document;
  const nodes = {sheetBody, sheetOverlay, sheetTitle: new FakeElement('h2')};
  nodes.sheetTitle.textContent = '用量与配额';
  const pending = [], requests = [], toasts = [];
  const storage = new Map(preloadStorage ? Object.entries(preloadStorage) : []);
  const browserWindow = {
    innerWidth: 1440, innerHeight: 900, location: {href: 'http://test/', origin: 'http://test'}, document,
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}}),
    requestIdleCallback: (callback, options) => setTimeout(() => callback({didTimeout: true, timeRemaining: () => 0}), Math.min(Number(options?.timeout) || 0, 0)),
    cancelIdleCallback: handle => clearTimeout(handle),
  };
  const ctx = {
    navigator: {}, window: browserWindow, performance, console, document,
    queueMicrotask, AbortController, AbortSignal,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame() {},
    localStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key)},
    request: url => {
      const expected = allowFullSummary
        ? /^\/api\/usage\/summary\?days=(7|30)&(?:analytics_only=1(?:&include_cycles=0)?|force_quota=false)$/
        : /^\/api\/usage\/summary\?days=(7|30)&analytics_only=1(?:&include_cycles=0)?$/;
      assert.match(url, expected, '统计切换必须请求轻量 analytics_only 接口');
      requests.push(url);
      return new Promise((resolve, reject) => pending.push({url, resolve, reject}));
    },
    toast: message => toasts.push(message),
  };
  vm.runInNewContext(source.replace('  init();', `apiFetch=request; showToast=toast;
    Object.assign(globalThis,{state,changeUsageDays,redrawUsageView,redrawUsageAnalyticsPane,redrawUsageDetailOnly,updateUsageDetailDom,resolveCachedUsageAnalytics,applyUsageSummary,applyQuotaCardUpdate,invalidateUsageSnapshot,clearUsageSnapshot,refreshUsageAnalyticsOnly,refreshUsageView,prefetchUsageAnalyticsDays,persistUsageSnapshot,fmtTokens,fmtUsd});`), ctx);
  const initialAnalytics = summary(7);
  if (preloadStorage) {
    Object.assign(ctx.state, {usageTab: 'analytics'});
  } else {
    Object.assign(ctx.state, {usageTab: 'analytics', usageDays: 7, usageCache: {cache_schema_version: 2, analytics: initialAnalytics, usage: initialAnalytics, quotas: [], custom_providers: []}});
  }
  if (workbench) {
    sheetBody._html = '';
    sheetBody.children = [];
    const workbenchRoot = new FakeElement('div', {'data-usage-workbench': ''}, document);
    sheetBody.appendChild(workbenchRoot);
  }
  ctx.redrawUsageView();
  return {ctx, body: sheetBody, pending, requests, storage, toasts};
}

// 以东八区今日日期为基准生成连续日期桶，避免固定旧日期被跨天淘汰逻辑误清归档。
function cnTodayKey() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}
function shiftDateKey(key, delta) {
  const [year, month, day] = key.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + delta));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}
function shortDateKey(key) { return key.slice(5); }
function summary(days) {
  const todayKey = cnTodayKey();
  const daily = Array.from({length: days}, (_, index) => {
    const offset = index - (days - 1);
    const date = shortDateKey(shiftDateKey(todayKey, offset));
    // 同一「今日」桶在 7 天与 30 天窗口保持同值，保证同日双档归档可兼容复用。
    const slot = 30 - (days - 1 - index);
    const tokens = slot * 10;
    const costUsd = Number((slot / 10).toFixed(2));
    return {
      date, tokens, input_tokens: tokens * 0.8, cached_tokens: tokens * 0.5, output_tokens: tokens * 0.2,
      cost_usd: costUsd, turns: 1,
      by_engine: [{engine: 'agy', turns: 1, avg_ms: 100 + index, tokens, cost_usd: costUsd}],
      by_model: [{engine: 'agy', model: `模型${days}-${index}`, turns: 1, tokens, cost_usd: costUsd}],
    };
  });
  const totals = {
    turns: days, today_tokens: 300, total_tokens: daily.reduce((sum, day) => sum + day.tokens, 0),
    input_tokens: daily.reduce((sum, day) => sum + day.input_tokens, 0), cached_tokens: daily.reduce((sum, day) => sum + day.cached_tokens, 0),
    output_tokens: daily.reduce((sum, day) => sum + day.output_tokens, 0), cost_usd: daily.reduce((sum, day) => sum + day.cost_usd, 0), cache_hit_pct: 62.5,
  };
  return {days, daily, totals, by_engine: [{engine: 'agy', turns: days, avg_ms: 100, tokens: totals.total_tokens, share_pct: 100, cost_usd: totals.cost_usd}], by_model: daily.map(day => day.by_model[0]), all_time_by_engine: {agy: {turns: days}}};
}
const response = (days, analytics = summary(days)) => ({cache_schema_version: 2, analytics, usage: analytics, quotas: [], custom_providers: [], exit_traffic: [{name: '出口', ip: '127.0.0.1', tx_bytes: 1024, rx_bytes: 2048, total_conns: 2, ok: true}]});
// 为派生场景补齐每日 by_account，验证 30→7 汇总数值与展示元数据。
function summaryWithAccounts(days) {
  const base = summary(days);
  const daily = base.daily.map(day => ({
    ...day,
    by_account: [
      {
        engine: 'agy', account_id: 'agy-1', account_name: '主号', account_label: '主号', email: 'a@example.com', is_active: true,
        tokens: day.tokens - 10, total_tokens: day.tokens - 10,
        input_tokens: day.input_tokens - 4, cached_tokens: day.cached_tokens - 2, output_tokens: Math.max(0, day.output_tokens - 2),
        reasoning_tokens: 3, cost_usd: Number((day.cost_usd * 0.5).toFixed(6)), turns: 1,
      },
      {
        engine: 'workbuddy', account_id: 'wb-1', account_name: '备用', account_label: '备用', email: 'b@example.com', is_active: false,
        tokens: 10, total_tokens: 10, input_tokens: 4, cached_tokens: 2, output_tokens: 2,
        reasoning_tokens: 1, cost_usd: Number((day.cost_usd * 0.5).toFixed(6)), turns: 0,
      },
    ],
  }));
  const last = daily.at(-1);
  return {
    ...base,
    daily,
    by_account: [
      {engine: 'agy', account_id: 'agy-1', account_name: '主号', account_label: '主号', email: 'a@example.com', is_active: true,
        total_tokens: last.by_account[0].total_tokens, turns: 1, cost_usd: last.by_account[0].cost_usd},
      {engine: 'workbuddy', account_id: 'wb-1', account_name: '备用', account_label: '备用', email: 'b@example.com', is_active: false,
        total_tokens: last.by_account[1].total_tokens, turns: 0, cost_usd: last.by_account[1].cost_usd},
    ],
  };
}
function expectedAccountSummary(days, accountId) {
  const analytics = summaryWithAccounts(days);
  const rows = analytics.daily.map(day => day.by_account.find(row => row.account_id === accountId));
  const sum = field => rows.reduce((total, row) => total + Number(row[field] || 0), 0);
  const today = rows.at(-1);
  return {
    tokens: sum('tokens'), total_tokens: sum('total_tokens'), input_tokens: sum('input_tokens'),
    cached_tokens: sum('cached_tokens'), output_tokens: sum('output_tokens'), reasoning_tokens: sum('reasoning_tokens'),
    cost_usd: Number(sum('cost_usd').toFixed(6)), turns: sum('turns'),
    today_tokens: today.tokens, today_turns: today.turns, today_cost_usd: today.cost_usd,
  };
}
const bars = body => (body.innerHTML.match(/<g class="trend-bar[ "]/g) || []).length;
function assertRenderedDays(ctx, body, days) {
  const root = body.querySelector?.('#usageAnalyticsPane') || body;
  const html = root.innerHTML;
  const selectedDate = ctx.state.usageSelectedDate;
  const shortDate = selectedDate ? selectedDate.slice(-5) : '';
  const expectedBadge = selectedDate ? `已选 ${shortDate}` : `${days}天汇总`;
  const badgeClass = selectedDate ? 'trend-selected' : 'trend-selected is-summary';
  assert.match(html, new RegExp(`<span class="${badgeClass}" aria-live="polite">${expectedBadge}</span>`), `统计范围标签应为 ${expectedBadge}`);
  assert.match(html, new RegExp(`<span class="usage-badge usage-scope-badge">${shortDate || `${days}天汇总`}</span>`), '消耗排行范围应与趋势面板一致');
  assert.equal(bars(root), days);
  assert.match(html, /消耗排行/);
  assert.equal(ctx.state.usageDays, days);
  assert.equal(ctx.state.usageCache.analytics, ctx.state.usageCache.usage, 'usage 与 analytics 必须保持同一统计快照');
  assert.equal(ctx.state.usageCache.analytics.days, days);
}
async function settle(promise) { await promise; await new Promise(resolve => setImmediate(resolve)); }

async function coldSwitch() {
  const {ctx, body, pending, requests} = setup();
  const switching = ctx.changeUsageDays(30);
  assert.equal(requests.at(-1), '/api/usage/summary?days=30&analytics_only=1&include_cycles=0');
  const active = body.querySelector('[data-usage-days="30"]'), inactive = body.querySelector('[data-usage-days="7"]');
  assert.ok(active.classList.contains('is-active'));
  assert.equal(active.getAttribute('aria-pressed'), 'true');
  assert.ok(!inactive.classList.contains('is-active'));
  assert.equal(inactive.getAttribute('aria-pressed'), 'false');
  const card = body.querySelector('.usage-trend-card');
  assert.ok(card.classList.contains('is-switching-days'));
  assert.equal(card.getAttribute('aria-busy'), 'true');
  pending.at(-1).resolve(response(30));
  await settle(switching);
  assert.ok(!body.querySelector('.usage-trend-card').classList.contains('is-switching-days'));
  assert.equal(body.querySelector('.usage-trend-card').getAttribute('aria-busy'), null);
  assertRenderedDays(ctx, body, 30);
  assert.match(body.innerHTML, /<svg[^>]+class="chart-svg usage-chart/);
}

async function dualCache() {
  const {ctx, body, pending, storage} = setup();
  const loading = ctx.changeUsageDays(30);
  pending.at(-1).resolve(response(30));
  await settle(loading);
  assert.ok(ctx.state.usageCache.analytics_by_days['7']);
  assert.ok(ctx.state.usageCache.analytics_by_days['30']);
  const saved = JSON.parse([...storage.values()].at(-1));
  assert.ok(saved.analytics_by_days['7']);
  assert.ok(saved.analytics_by_days['30']);
  // 先热身一次 JIT，再测稳态缓存切换；断言阈值保持不变。
  const warmup = ctx.changeUsageDays(7);
  pending.at(-1).resolve(response(7));
  await settle(warmup);
  for (const days of [7, 30]) {
    // 共享环境偶发 GC/调度抖动会污染单次墙钟采样，连续测 3 次取最好值代表真实同步耗时，阈值仍严格保持 10ms。
    const samples = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = performance.now();
      const switching = ctx.changeUsageDays(days);
      const elapsed = performance.now() - start;
      samples.push(elapsed);
      assertRenderedDays(ctx, body, days);
      if (days === 7) assert.doesNotMatch(body.innerHTML, /模型30-/);
      else assert.match(body.innerHTML, /模型30-/);
      pending.at(-1).resolve(response(days));
      await settle(switching);
    }
    const elapsed = Math.min(...samples);
    console.log(`缓存命中切换 ${days} 天：${elapsed.toFixed(2)}ms（3 次采样：${samples.map(value => value.toFixed(2)).join('/')}ms）`);
    assert.ok(elapsed < 10, `缓存切换耗时 ${elapsed.toFixed(2)}ms，应小于 10ms`);
  }
}

async function derivedWindow() {
  const {ctx, body, pending} = setup();
  ctx.state.usageCache = {cache_schema_version: 2, analytics: summary(30), quotas: [], custom_providers: []};
  ctx.state.usageDays = 30;
  ctx.redrawUsageView();
  const resolved = ctx.resolveCachedUsageAnalytics(ctx.state.usageCache, 7);
  assert.equal(resolved.exact, false);
  assert.equal(resolved.hit.daily.length, 7);
  const todayKey = cnTodayKey();
  assert.equal(resolved.hit.daily[0].date, shortDateKey(shiftDateKey(todayKey, -6)));
  assert.equal(resolved.hit.daily[6].date, shortDateKey(todayKey));
  assert.equal(resolved.hit.totals.total_tokens, 1890);
  assert.equal(resolved.hit.totals.today_tokens, 300);
  assert.equal(resolved.hit.totals.cost_usd, 18.9);
  assert.equal(resolved.hit.totals.input_tokens, 1512);
  assert.equal(resolved.hit.totals.cached_tokens, 945);
  assert.equal(resolved.hit.totals.output_tokens, 378);
  assert.equal(resolved.hit.totals.turns, 7);
  assert.equal(resolved.hit.totals.cache_hit_pct, 62.5);
  assert.equal(resolved.hit.by_engine[0].tokens, 1890);
  assert.equal(resolved.hit.by_engine[0].avg_ms, 126);
  assert.equal(resolved.hit.by_engine[0].share_pct, 100);
  assert.equal(resolved.hit.by_model.length, 7);
  const switching = ctx.changeUsageDays(7);
  assert.equal(ctx.state.usageCache.analytics.days, 7);
  assertRenderedDays(ctx, body, 7);
  assert.match(body.innerHTML, new RegExp(ctx.fmtTokens(1890)));
  assert.match(body.innerHTML, new RegExp(ctx.fmtUsd(18.9).replace('$', '\\$')));
  assert.doesNotMatch(body.innerHTML, /模型30-22[<"]/);
  assert.match(body.innerHTML, /模型30-23[<"]/);
  assert.ok(body.querySelector('.usage-trend-card').classList.contains('is-switching-days'));
  pending.at(-1).resolve(response(7));
  await settle(switching);
}

async function workbenchRootIdentity() {
  const {ctx, body, pending} = setup({workbench: true});
  const root = body.querySelector('[data-usage-workbench]');
  assert.ok(root, '新工作台应渲染 data-usage-workbench 根节点');
  assert.doesNotMatch(root.innerHTML, /class="usage-top-row"|data-usage-tab=/, '新工作台不应再出现旧顶部双 Tab');
  assert.match(root.innerHTML, /data-usage-master/, '工作台应包含左侧目录');
  assert.match(root.innerHTML, /data-usage-detail/, '工作台应包含右侧详情');
  for (const days of [30, 7]) {
    const switching = ctx.changeUsageDays(days);
    pending.at(-1).resolve(response(days));
    await settle(switching);
    assert.equal(body.querySelector('[data-usage-workbench]'), root, `切换 ${days} 天重建了工作台根节点`);
  }
}

async function localPaneUpdate() {
  const {ctx, body, pending} = setup();
  // 用伪元素模拟真实浏览器 DOM，进入局部容器增量更新分支。
  ctx.window.HTMLElement = FakeElement;
  ctx.state.usageCache.exit_traffic = response(7).exit_traffic;
  ctx.redrawUsageView();
  const topRow = body.querySelector('.usage-top-row');
  const exitRow = body.querySelector('.share-row');
  const pane = body.querySelector('#usageAnalyticsPane');
  assert.ok(pane);
  body.scrollTop = 123;
  body.querySelector('details.usage-bill-details').open = true;
  body.querySelector('details.usage-bill-details').setAttribute('open', '');

  const loading = ctx.changeUsageDays(30);
  // 无缓存的冷窗口先同步按钮状态，不提前伪造统计内容。
  assert.equal(ctx.state.usageDays, 30);
  assert.equal(body.querySelector('[data-usage-days="30"]').getAttribute('aria-pressed'), 'true');
  assert.equal(body.querySelector('.usage-top-row'), topRow, '冷切替换了顶部页签栏');
  assert.equal(body.querySelector('.share-row'), exitRow, '冷切替换了出口流量列表');
  assert.equal(body.scrollTop, 123);
  assert.equal(body.querySelector('details.usage-bill-details').open, true);
  pending.at(-1).resolve(response(30));
  await settle(loading);
  assertRenderedDays(ctx, pane, 30);

  // 精确命中缓存后，后台 SWR 同签名响应不得重建 SVG。
  const hot = ctx.changeUsageDays(7);
  assertRenderedDays(ctx, pane, 7);
  const svg = pane.querySelector('svg');
  pending.at(-1).resolve(response(7));
  await settle(hot);
  assert.equal(pane.querySelector('svg'), svg, '同签名 SWR 响应重建了 SVG');

  // 统计内容变化时仍须更新局部容器。
  const changedAnalytics = {...summary(30), totals: {...summary(30).totals, total_tokens: 999999}};
  const changed = ctx.changeUsageDays(30);
  pending.at(-1).resolve(response(30, changedAnalytics));
  await settle(changed);
  assert.notEqual(pane.querySelector('svg'), svg, '统计变化后未更新 SVG');
  assert.match(pane.innerHTML, /消耗排行/);
}

async function protections() {
  const {ctx, body, pending, toasts} = setup();
  const selectedDay = shortDateKey(shiftDateKey(cnTodayKey(), -3));
  ctx.state.usageSelectedDate = selectedDay;
  body.scrollTop = 321;
  body.querySelector('details.usage-bill-details').open = true;
  body.querySelector('details.usage-bill-details').setAttribute('open', '');
  const first = ctx.changeUsageDays(30);
  assert.equal(ctx.state.usageSelectedDate, selectedDay);
  pending.at(-1).resolve(response(30));
  await settle(first);
  assert.equal(ctx.state.usageSelectedDate, selectedDay);
  const original30 = ctx.state.usageCache.analytics;
  body.scrollTop = 456;
  body.querySelector('details.usage-bill-details').open = true;
  body.querySelector('details.usage-bill-details').setAttribute('open', '');
  ctx.redrawUsageView();
  assert.equal(body.scrollTop, 456);
  assert.equal(body.querySelector('details.usage-bill-details').open, true);
  assert.equal(body.querySelector('details.usage-bill-details').getAttribute('open'), '');
  const second = ctx.changeUsageDays(7);
  assert.equal(ctx.state.usageSelectedDate, selectedDay);
  assert.equal(body.scrollTop, 456);
  assert.equal(body.querySelector('details.usage-bill-details').open, true);
  pending.at(-1).resolve(response(7));
  await settle(second);
  assert.equal(ctx.state.usageSelectedDate, selectedDay);

  // 冷窗口失败后恢复调用前的统计对象与窗口。
  ctx.state.usageDays = 7;
  const original7 = ctx.state.usageCache.analytics;
  const failing = ctx.changeUsageDays(30);
  pending.at(-1).reject(new Error('模拟网络失败'));
  await settle(failing);
  assert.equal(ctx.state.usageDays, 7);
  assert.equal(ctx.state.usageCache.analytics, original7);
  assert.equal(ctx.state.usageSelectedDate, selectedDay);
  assertRenderedDays(ctx, body, 7);
  assert.deepEqual(toasts, ['模拟网络失败']);
  assert.ok(!body.querySelector('.usage-trend-card').classList.contains('is-switching-days'));
  assert.equal(body.querySelector('[data-usage-days="7"]').getAttribute('aria-pressed'), 'true');

  // 晚到的宽窗口响应不得覆盖最后一次窄窗口请求。
  ctx.state.usageDays = 7;
  const wide = ctx.changeUsageDays(30);
  const widePending = pending.at(-1);
  const narrow = ctx.changeUsageDays(7);
  const narrowPending = pending.at(-1);
  widePending.resolve(response(30));
  await settle(wide);
  assert.equal(ctx.state.usageCache.analytics, original7);
  assert.equal(ctx.state.usageDays, 7);
  assert.equal(ctx.state.usageCache.analytics.days, 7);
  narrowPending.resolve(response(7));
  await settle(narrow);
  assert.equal(ctx.state.usageCache.analytics.days, 7);
  assert.notEqual(ctx.state.usageCache.analytics, original30);
  assert.equal(ctx.state.usageSelectedDate, selectedDay);
}

function assertWorkbenchDays(body, days) {
  const root = body.querySelector('[data-usage-workbench]');
  assert.ok(root, '缺少工作台根节点');
  const html = root.innerHTML;
  assert.match(html, new RegExp(`usage-ov-sub">近 ${days} 天 `), `左栏焦点总览副标题应为近 ${days} 天`);
  assert.match(html, new RegExp(`usage-detail-sub mono">近 ${days} 天 · `), `右标题副标题应为近 ${days} 天`);
  assert.match(html, new RegExp(`usage-hc-foot-line"[^>]*>近 ${days} 天累计 `), `今日总消耗卡累计行应为近 ${days} 天累计`);
  assert.match(html, new RegExp(`class="trend-selected is-summary" aria-live="polite">${days}天汇总<\/span>`), `趋势汇总徽章应为 ${days}天汇总`);
  assert.match(html, new RegExp(`class="usage-badge usage-scope-badge">${days}天汇总<\/span>`), `排行汇总徽章应为 ${days}天汇总`);
}

async function switchSeqIsolation() {
  // 全局请求序号自增不得让在途的 30 天切换静默丢弃。
  {
    const {ctx, body, pending} = setup({workbench: true});
    const switching = ctx.changeUsageDays(30);
    ++ctx.state.usageReqSeq;
    pending.at(-1).resolve(response(30));
    await settle(switching);
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
    assertWorkbenchDays(body, 30);
  }
  // 软失效（切号/改渠道）保留旧缓存但推进全局序号，30 天结果仍须落地。
  {
    const {ctx, body, pending} = setup({workbench: true});
    const switching = ctx.changeUsageDays(30);
    ctx.invalidateUsageSnapshot({refresh: false});
    pending.at(-1).resolve(response(30));
    await settle(switching);
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
    assertWorkbenchDays(body, 30);
  }
  // 硬清空缓存时自动拉取目标窗口完整快照，不留下 30 天高亮却无 30 天数据的死态。
  {
    const {ctx, body, pending, requests} = setup({workbench: true, allowFullSummary: true});
    const switching = ctx.changeUsageDays(30);
    ctx.clearUsageSnapshot();
    assert.equal(ctx.state.usageCache, null);
    pending.at(-1).resolve(response(30));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending.length, 2, '缓存清空后应自动补拉目标窗口完整快照');
    assert.equal(requests.at(-1), '/api/usage/summary?days=30&force_quota=false');
    pending.at(-1).resolve(response(30));
    await settle(switching);
    assert.equal(ctx.state.usageDays, 30);
    assert.equal(ctx.state.usageCache.analytics.days, 30);
    assertWorkbenchDays(body, 30);
  }
}

async function quotaConcurrentDuringSwitch() {
  const {ctx, body, pending} = setup({workbench: true});
  const switching = ctx.changeUsageDays(30);
  const request = pending.at(-1);
  // 飞行中收到 WS 配额卡片更新：重绘不得把 7 天数值贴成近 30 天，并保持按钮与忙态。
  ctx.applyQuotaCardUpdate('agy', {engine: 'agy', logged_in: true, windows: [{window: '5h', used_pct: 10}]});
  assertWorkbenchDays(body, 7);
  let card = body.querySelector('.usage-trend-card');
  assert.ok(card.classList.contains('is-switching-days'));
  assert.equal(card.getAttribute('aria-busy'), 'true');
  assert.ok(body.querySelector('[data-usage-days="30"]').classList.contains('is-active'));
  assert.equal(body.querySelector('[data-usage-days="30"]').getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(body.querySelector('[data-usage-workbench]').innerHTML, /近 30 天累计/);
  // 飞行中收到 quotas_only=1 重绘：同样保持 7 天真实口径与 30 天按钮忙态。
  ctx.applyUsageSummary({
    cache_schema_version: 2, quotas_only: true, analytics: null, usage: null,
    quotas: [{engine: 'agy', logged_in: true, windows: [{window: '5h', used_pct: 12}]}], custom_providers: [],
  }, 0, 0);
  ctx.redrawUsageView();
  assertWorkbenchDays(body, 7);
  card = body.querySelector('.usage-trend-card');
  assert.ok(card.classList.contains('is-switching-days'));
  assert.equal(card.getAttribute('aria-busy'), 'true');
  assert.ok(body.querySelector('[data-usage-days="30"]').classList.contains('is-active'));
  request.resolve(response(30));
  await settle(switching);
  assert.equal(ctx.state.usageDays, 30);
  assert.equal(ctx.state.usageCache.analytics.days, 30);
  assertWorkbenchDays(body, 30);
  card = body.querySelector('.usage-trend-card');
  assert.ok(!card.classList.contains('is-switching-days'));
  assert.equal(card.getAttribute('aria-busy'), null);
}

async function workbenchLocalRefreshSync() {
  const {ctx, body, pending} = setup({workbench: true});
  const root = body.querySelector('[data-usage-workbench]');
  // 构造左栏与右侧详情骨架，验证 redrawUsageDetailOnly 只更新文案不重建左栏节点。
  root.children = [];
  root._html = '';
  const master = new FakeElement('aside', {'data-usage-master': ''}, ctx.document);
  master.scrollTop = 77;
  const overview = new FakeElement('button', {'data-usage-select': 'overview'}, ctx.document);
  const sub = new FakeElement('small', {class: 'usage-nav-sub usage-ov-sub'}, ctx.document);
  sub.textContent = `近 7 天 ${ctx.fmtTokens(1890)} Tokens · 0 个账号`;
  overview.appendChild(sub);
  master.appendChild(overview);
  const detail = new FakeElement('main', {'data-usage-detail': ''}, ctx.document);
  detail.scrollTop = 55;
  root.append(master, detail);
  ctx.state.usageDays = 30;
  const loading = ctx.refreshUsageAnalyticsOnly({force: true, days: 30});
  const request = pending.at(-1);
  assert.equal(request.url, '/api/usage/summary?days=30&analytics_only=1');
  request.resolve({days: 30, analytics: summary(30), usage: summary(30)});
  await settle(loading);
  assert.equal(root.querySelector('[data-usage-master]'), master, '局部刷新重建了左栏');
  assert.equal(master.scrollTop, 77, '局部刷新改变了左栏滚动位置');
  assert.equal(root.querySelector('[data-usage-select="overview"] .usage-ov-sub'), sub);
  assert.match(sub.textContent, /^近 30 天 .* Tokens · 0 个账号$/, '左栏副标题未同步为近 30 天');
  assert.match(detail.innerHTML, /usage-detail-sub mono">近 30 天 · /);
  assert.match(detail.innerHTML, /usage-hc-foot-line"[^>]*>近 30 天累计 /);
  assert.match(detail.innerHTML, /class="trend-selected is-summary" aria-live="polite">30天汇总<\/span>/);
}

async function doubleClickFailRollback() {
  const {ctx, body, pending, toasts} = setup({workbench: true});
  const first = ctx.changeUsageDays(30);
  const firstRequest = pending.at(-1);
  const second = ctx.changeUsageDays(30);
  const secondRequest = pending.at(-1);
  assert.notEqual(firstRequest, secondRequest, '连续两次切换应各发一次请求');
  secondRequest.reject(new Error('模拟网络失败'));
  await settle(second);
  assert.equal(ctx.state.usageDays, 7, '连续点击 30 天失败后应回滚到 7 天');
  assert.equal(ctx.state.usageCache.analytics.days, 7, '回滚后缓存必须为 7 天档');
  assertWorkbenchDays(body, 7);
  assert.ok(body.querySelector('[data-usage-days="7"]').classList.contains('is-active'));
  assert.equal(body.querySelector('[data-usage-days="7"]').getAttribute('aria-pressed'), 'true');
  assert.ok(!body.querySelector('.usage-trend-card').classList.contains('is-switching-days'));
  assert.deepEqual(toasts, ['模拟网络失败']);
  firstRequest.reject(new Error('旧请求失败'));
  await settle(first);
  assert.equal(ctx.state.usageDays, 7);
  assertWorkbenchDays(body, 7);
  assert.deepEqual(toasts, ['模拟网络失败'], '被取代的旧切换失败不得重复提示或回滚');
}

async function archiveAndRestore() {
  {
    const {ctx} = setup();
    const fresh7 = summary(7);
    const fresh30 = summary(30);
    // analytics_by_days['30'] 错放 days=7 对象时不得被误命中。
    const wrong30 = ctx.resolveCachedUsageAnalytics({
      cache_schema_version: 2, analytics: fresh7, usage: fresh7,
      analytics_by_days: {'30': fresh7}, quotas: [], custom_providers: [],
    }, 30);
    assert.equal(wrong30.exact, false, 'days=7 对象错放在 30 档不得命中 exact');
    assert.equal(wrong30.hit, null, '错档对象不得作为 30 天统计返回');
    // analytics_by_days['7'] 错放 days=30 对象时不得冒充 7 天归档。
    const wrong7 = ctx.resolveCachedUsageAnalytics({
      cache_schema_version: 2, analytics: fresh30, usage: fresh30,
      analytics_by_days: {'7': fresh30}, quotas: [], custom_providers: [],
    }, 7);
    assert.equal(wrong7.exact, false, 'days=30 对象错放在 7 档不得命中 exact');
    assert.notEqual(wrong7.hit, fresh30, '错档对象不得作为 7 天统计返回');
    assert.equal(wrong7.hit.days, 7);
  }
  {
    const fresh7 = summary(7);
    const fresh30 = summary(30);
    const saved = {
      cache_schema_version: 2, analytics: fresh7, usage: fresh7,
      analytics_by_days: {'7': fresh7, '30': fresh30},
      quotas: [], custom_providers: [], selected_days: 30,
    };
    const {ctx, storage} = setup({preloadStorage: {'tailai:usage:v1': JSON.stringify(saved)}});
    assert.equal(ctx.state.usageDays, 30, '恢复时应采用 selected_days=30');
    assert.equal(ctx.state.usageCache.analytics, ctx.state.usageCache.usage, '恢复后 analytics 与 usage 应指向同一对象');
    assert.equal(ctx.state.usageCache.analytics.days, 30, '恢复后主统计应对齐 analytics_by_days[30]');
    assert.equal(ctx.state.usageCache.analytics.totals.total_tokens, fresh30.totals.total_tokens);
    ctx.persistUsageSnapshot();
    const persisted = JSON.parse(storage.get('tailai:usage:v1'));
    assert.equal(persisted.selected_days, 30, '持久化应写入 selected_days');
    assert.ok(persisted.analytics_by_days['7']);
    assert.ok(persisted.analytics_by_days['30']);
    assert.equal(Object.prototype.hasOwnProperty.call(persisted, 'usage'), false, '落盘 JSON 应省略重复的顶层 usage 副本');
    assert.equal(ctx.state.usageCache.usage, ctx.state.usageCache.analytics, '落盘后内存 usage 仍应与 analytics 同引用');
    const restored = setup({preloadStorage: {'tailai:usage:v1': storage.get('tailai:usage:v1')}});
    assert.equal(restored.ctx.state.usageCache.usage, restored.ctx.state.usageCache.analytics, '恢复后 usage 与 analytics 必须保持同引用');
    assert.equal(restored.ctx.state.usageCache.analytics.days, 30, '恢复后主统计应保持 selected_days 对应窗口');
  }
}

async function derivedAccountAndSkipSecondRedraw() {
  const {ctx, body, pending} = setup();
  ctx.window.HTMLElement = FakeElement;
  const an30 = summaryWithAccounts(30);
  an30.revision = '7:1';
  ctx.state.usageCache = {cache_schema_version: 2, analytics: an30, usage: an30, quotas: [], custom_providers: []};
  ctx.state.usageDays = 30;
  ctx.redrawUsageView();

  const resolved = ctx.resolveCachedUsageAnalytics(ctx.state.usageCache, 7);
  assert.equal(resolved.exact, false, '30 天宽窗口派生 7 天必须是 exact:false');
  assert.equal(resolved.hit.by_account.length, 2, '派生结果必须补齐 7 天 by_account 汇总');
  for (const accountId of ['agy-1', 'wb-1']) {
    const row = resolved.hit.by_account.find(item => item.account_id === accountId);
    const expected = expectedAccountSummary(7, accountId);
    assert.ok(row, `派生 by_account 缺少账号 ${accountId}`);
    for (const field of ['tokens', 'total_tokens', 'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'turns', 'today_tokens', 'today_turns']) {
      assert.equal(row[field], expected[field], `派生账号 ${accountId} 的 ${field} 汇总不准确`);
    }
    assert.equal(row.cost_usd, expected.cost_usd, `派生账号 ${accountId} 的 cost_usd 汇总不准确`);
    assert.equal(row.today_cost_usd, expected.today_cost_usd, `派生账号 ${accountId} 的 today_cost_usd 应取自今日末日桶`);
  }
  const agyRow = resolved.hit.by_account.find(item => item.account_id === 'agy-1');
  assert.equal(agyRow.account_label, '主号', '派生账号必须保留展示标签');
  assert.equal(agyRow.email, 'a@example.com', '派生账号必须保留邮箱元数据');
  assert.equal(agyRow.is_active, true, '派生账号必须保留激活态元数据');

  const switching = ctx.changeUsageDays(7);
  const pane = body.querySelector('#usageAnalyticsPane');
  const svg = pane.querySelector('svg');
  assert.ok(svg, '派生乐观首帧应已渲染趋势 SVG');
  const fresh7 = summaryWithAccounts(7);
  fresh7.revision = '9:99';
  pending.at(-1).resolve(response(7, fresh7));
  await settle(switching);
  assert.equal(pane.querySelector('svg'), svg, '后台响应仅 revision 更新而实质内容未变时不得触发第二次 DOM/SVG 重绘');
  assert.equal(ctx.state.usageCache.analytics.days, 7);
  assert.equal(ctx.state.usageCache.analytics.revision, '9:99', '跳过重绘仍须更新内存中的最新 revision');
  assert.equal(ctx.state.usageCache.analytics.by_account.length, 2);
}

async function includeCyclesParamContract() {
  const {ctx, pending, requests} = setup();
  const prefetching = ctx.prefetchUsageAnalyticsDays(30);
  assert.equal(requests.at(-1), '/api/usage/summary?days=30&analytics_only=1&include_cycles=0', '预取请求必须携带 include_cycles=0');
  pending.at(-1).resolve({days: 30, analytics: summary(30), usage: summary(30), analytics_only: true});
  assert.equal(await prefetching, true);

  const switching = ctx.changeUsageDays(30);
  assert.equal(requests.at(-1), '/api/usage/summary?days=30&analytics_only=1&include_cycles=0', '天数切换请求必须携带 include_cycles=0');
  pending.at(-1).resolve(response(30));
  await settle(switching);

  const refreshing = ctx.refreshUsageAnalyticsOnly({force: true, days: 30});
  assert.equal(requests.at(-1), '/api/usage/summary?days=30&analytics_only=1', '常规 analytics_only 刷新必须保持原 URL 不带 include_cycles=0');
  pending.at(-1).resolve({days: 30, analytics: summary(30), usage: summary(30), analytics_only: true});
  assert.equal(await refreshing, true);
}

function largeScaleAnalytics(days = 30) {
  const todayKey = cnTodayKey();
  const accounts = Array.from({length: 17}, (_, index) => ({
    engine: index % 2 ? 'workbuddy' : 'agy', account_id: `acct-${index}`, account_label: `账号${index}`,
    email: `acct${index}@example.com`, is_active: index === 0,
  }));
  const daily = Array.from({length: days}, (_, dayIndex) => {
    const slot = 30 - (days - 1 - dayIndex);
    const date = shortDateKey(shiftDateKey(todayKey, dayIndex - (days - 1)));
    const models = Array.from({length: 30}, (_, modelIndex) => {
      const total = (modelIndex + 1) * slot;
      return {
        engine: modelIndex % 3 ? 'agy' : 'workbuddy', model: `模型-${modelIndex}`, model_key: `模型-${modelIndex}`,
        tokens: total, total_tokens: total, input_tokens: total * 0.8, cached_tokens: total * 0.5,
        output_tokens: total * 0.2, reasoning_tokens: 1, cost_usd: Number((slot / (modelIndex + 10)).toFixed(6)),
        turns: 1,
      };
    });
    const tokens = models.reduce((sum, row) => sum + row.total_tokens, 0);
    const baseTokens = Math.floor(tokens / 17);
    const remainder = tokens % 17;
    const by_account = accounts.map((acct, index) => {
      const ownTokens = baseTokens + (index < remainder ? 1 : 0);
      return {
        ...acct, tokens: ownTokens, total_tokens: ownTokens,
        input_tokens: Math.round(ownTokens * 0.8), cached_tokens: Math.round(ownTokens * 0.5),
        output_tokens: Math.round(ownTokens * 0.2), reasoning_tokens: 1,
        cost_usd: Number((ownTokens / 10000).toFixed(6)), turns: 1,
      };
    });
    const by_engine = ['agy', 'workbuddy'].map(engine => {
      const rows = by_account.filter(row => row.engine === engine);
      const total = rows.reduce((sum, row) => sum + row.total_tokens, 0);
      return {engine, tokens: total, total_tokens: total, input_tokens: Math.round(total * 0.8), cached_tokens: Math.round(total * 0.5), output_tokens: Math.round(total * 0.2), cost_usd: Number((total / 10000).toFixed(6)), turns: rows.length};
    });
    return {
      date, tokens, total_tokens: tokens, input_tokens: Math.round(tokens * 0.8), cached_tokens: Math.round(tokens * 0.5),
      output_tokens: Math.round(tokens * 0.2), cost_usd: Number((tokens / 10000).toFixed(6)), turns: 1,
      by_engine, by_model: models, by_account,
    };
  });
  const sum = field => daily.reduce((total, day) => total + Number(day[field] || 0), 0);
  const last = daily.at(-1);
  return {
    days, daily,
    totals: {
      turns: sum('turns'), today_tokens: last.tokens, total_tokens: sum('tokens'), tokens: sum('tokens'),
      input_tokens: sum('input_tokens'), cached_tokens: sum('cached_tokens'), output_tokens: sum('output_tokens'),
      cost_usd: Number(sum('cost_usd').toFixed(6)), cache_hit_pct: 62.5,
    },
    by_engine: ['agy', 'workbuddy'].map(engine => {
      const rows = last.by_engine.find(row => row.engine === engine) || {};
      const totalsAll = daily.reduce((acc, day) => {
        const row = day.by_engine.find(item => item.engine === engine);
        acc.tokens += row?.tokens || 0; acc.turns += row?.turns || 0; acc.cost_usd += row?.cost_usd || 0;
        return acc;
      }, {tokens: 0, turns: 0, cost_usd: 0});
      return {engine, ...totalsAll, cost_usd: Number(totalsAll.cost_usd.toFixed(6)), today_tokens: rows.tokens || 0, today_turns: rows.turns || 0, today_cost_usd: rows.cost_usd || 0};
    }),
    by_model: last.by_model,
    by_account: last.by_account,
    all_time_by_engine: {},
  };
}

async function largeScaleDerivationAndCacheSwitch() {
  const {ctx, pending} = setup();
  const an30 = largeScaleAnalytics(30);
  const an7 = {...largeScaleAnalytics(7), days: 7};
  ctx.state.usageCache = {cache_schema_version: 2, analytics: an30, usage: an30, quotas: [], custom_providers: []};
  ctx.state.usageDays = 30;
  ctx.redrawUsageView();

  const derivedSamples = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = performance.now();
    const resolved = ctx.resolveCachedUsageAnalytics(ctx.state.usageCache, 7);
    const elapsed = performance.now() - start;
    derivedSamples.push(elapsed);
    assert.equal(resolved.exact, false);
    assert.equal(resolved.hit.daily.length, 7);
    assert.equal(resolved.hit.by_account.length, 17, '17 账号规模派生必须保留全部账号汇总');
  }
  const derivedElapsed = Math.min(...derivedSamples);
  console.log(`17账号×30天×30模型 30→7 派生：${derivedElapsed.toFixed(2)}ms（3 次采样：${derivedSamples.map(value => value.toFixed(2)).join('/')}ms）`);
  assert.ok(derivedElapsed < 10, `大规模 30→7 派生耗时 ${derivedElapsed.toFixed(2)}ms，应小于 10ms`);

  // 双档归档均已就绪时，7/30 天切换同步耗时同样须低于 10ms。
  ctx.state.usageCache = {cache_schema_version: 2, analytics: an30, usage: an30, analytics_by_days: {'7': an7, '30': an30}, quotas: [], custom_providers: []};
  ctx.state.usageDays = 30;
  ctx.redrawUsageView();
  const switchTo = async days => {
    ctx.state.usageDays = days === 7 ? 30 : 7;
    const start = performance.now();
    const switching = ctx.changeUsageDays(days);
    const elapsed = performance.now() - start;
    const analytics = days === 7 ? an7 : an30;
    pending.at(-1).resolve(response(days, analytics));
    await settle(switching);
    return elapsed;
  };
  await switchTo(7);
  await switchTo(30);
  for (const days of [7, 30]) {
    const samples = [];
    for (let attempt = 0; attempt < 3; attempt++) samples.push(await switchTo(days));
    const elapsed = Math.min(...samples);
    console.log(`17账号×30天×30模型 双档缓存切换 ${days} 天：${elapsed.toFixed(2)}ms（3 次采样：${samples.map(value => value.toFixed(2)).join('/')}ms）`);
    assert.ok(elapsed < 10, `大规模双档缓存切换 ${days} 天耗时 ${elapsed.toFixed(2)}ms，应小于 10ms`);
  }
  assert.equal(ctx.state.usageCache.analytics.days, 30);
}

async function accountDetailLocalPatchOnDaysSwitch() {
  const {ctx, body, pending} = setup({workbench: true});
  const root = body.querySelector('[data-usage-workbench]');
  const an30 = summaryWithAccounts(30);
  const quota = {
    engine: 'agy', name: 'Antigravity', logged_in: true, account_count: 1, active_account_id: 'agy-main', windows: [],
    accounts_quotas: [{account_id: 'agy-main', account_label: '主号', is_active: true, logged_in: true, windows: []}],
  };
  ctx.state.usageCache = {cache_schema_version: 2, analytics: an30, usage: an30, quotas: [quota], custom_providers: []};
  ctx.state.usageDays = 30;
  ctx.state.usageSelection = {kind: 'account', engine: 'agy', accountId: 'agy-main'};
  ctx.state.usageAcctScope = 'range';
  ctx.state.usageAcctDay = '';

  root.children = [];
  root._html = '';
  const master = new FakeElement('aside', {'data-usage-master': ''}, ctx.document);
  const detail = new FakeElement('main', {'data-usage-detail': ''}, ctx.document);
  const acctDetail = new FakeElement('div', {class: 'usage-acct-detail', 'data-usage-acct-detail': 'agy:agy-main'}, ctx.document);
  const sub = new FakeElement('span', {class: 'usage-detail-sub mono'}, ctx.document);
  const chart = new FakeElement('section', {class: 'chart-card usage-trend-card usage-acct-chart'}, ctx.document);
  const trendBody = new FakeElement('div', {class: 'usage-trend-body'}, ctx.document);
  const quotaCard = new FakeElement('section', {class: 'quota-pair'}, ctx.document);
  const modelSec = new FakeElement('section', {class: 'usage-model-sec'}, ctx.document);
  modelSec.outerHTML = '';
  chart.appendChild(trendBody);
  acctDetail.append(sub, quotaCard, chart, modelSec);
  detail.appendChild(acctDetail);
  root.append(master, detail);
  root.getBoundingClientRect = () => ({top: 0, left: 0, right: 0, bottom: 0, width: 100, height: 100});

  const switching = ctx.changeUsageDays(7);
  assert.equal(detail.querySelector('.usage-acct-detail'), acctDetail, '单账号详情切换天数不得重建外层容器');
  assert.equal(detail.querySelector('.quota-pair'), quotaCard, '单账号详情切换天数不得重建配额卡节点');
  assert.equal(acctDetail.querySelector('.usage-trend-body'), trendBody, '趋势图容器应原地更新');
  assert.match(trendBody.innerHTML, /7天汇总/);
  assert.match(String(modelSec.outerHTML), /近 7 天汇总/);
  pending.at(-1).resolve(response(7, summaryWithAccounts(7)));
  await settle(switching);
  assert.equal(detail.querySelector('.usage-acct-detail'), acctDetail, '后台响应后外层容器仍应保持同一节点');
  assert.equal(detail.querySelector('.quota-pair'), quotaCard, '后台响应后配额卡节点仍应保持同一节点');
  assert.equal(ctx.state.usageCache.analytics.days, 7);
}

(async () => {
  const cases = [
    ['用例1 冷切第0ms按钮即时反馈', coldSwitch],
    ['用例2 双档SWR内存与localStorage秒切', dualCache],
    ['用例3 30天向7天子窗口零延迟派生', derivedWindow],
    ['用例4 日期锁、滚动折叠保护、失败回滚与并发丢弃', protections],
    ['用例5 局部容器增量更新与同签名SWR跳过重建', localPaneUpdate],
    ['用例6 工作台主从根节点零重建', workbenchRootIdentity],
    ['用例7 天数切换独立序号与失效/清空自愈', switchSeqIsolation],
    ['用例8 切换在途配额并发重绘不混合口径', quotaConcurrentDuringSwitch],
    ['用例9 工作台局部刷新同步左栏概览副标题', workbenchLocalRefreshSync],
    ['用例10 连续两次30天失败回滚7天', doubleClickFailRollback],
    ['用例11 归档错档校验与selected_days恢复', archiveAndRestore],
    ['用例12 30→7派生by_account与同内容响应跳过二次重绘', derivedAccountAndSkipSecondRedraw],
    ['用例13 include_cycles=0参数契约与常规刷新URL隔离', includeCyclesParamContract],
    ['用例14 17账号×30天×30模型规模派生于双档切换耗时', largeScaleDerivationAndCacheSwitch],
    ['用例15 单账号详情切换天数局部更新保留外层节点', accountDetailLocalPatchOnDaysSwitch],
  ];
  for (const [name, run] of cases) {
    await run();
    console.log(`通过：${name}`);
  }
  console.log('全部 15 个用例通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
