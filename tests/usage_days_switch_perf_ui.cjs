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

function setup() {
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
  const pending = [], requests = [], storage = new Map(), toasts = [];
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
      assert.match(url, /^\/api\/usage\/summary\?days=(7|30)&analytics_only=1$/, '统计切换必须请求轻量 analytics_only 接口');
      requests.push(url);
      return new Promise((resolve, reject) => pending.push({url, resolve, reject}));
    },
    toast: message => toasts.push(message),
  };
  vm.runInNewContext(source.replace('  init();', `apiFetch=request; showToast=toast;
    Object.assign(globalThis,{state,changeUsageDays,redrawUsageView,redrawUsageAnalyticsPane,resolveCachedUsageAnalytics,applyUsageSummary,fmtTokens,fmtUsd});`), ctx);
  const initialAnalytics = summary(7);
  Object.assign(ctx.state, {usageTab: 'analytics', usageDays: 7, usageCache: {cache_schema_version: 2, analytics: initialAnalytics, usage: initialAnalytics, quotas: [], custom_providers: []}});
  ctx.redrawUsageView();
  return {ctx, body: sheetBody, pending, requests, storage, toasts};
}

function summary(days) {
  const daily = Array.from({length: days}, (_, index) => {
    const offset = index - (days - 1);
    const date = new Date(Date.UTC(2026, 11, 1 + offset)).toISOString().slice(5, 10);
    const tokens = (index + 1) * 10;
    return {
      date, tokens, input_tokens: tokens * 0.8, cached_tokens: tokens * 0.5, output_tokens: tokens * 0.2,
      cost_usd: Number(((index + 1) / 10).toFixed(2)), turns: 1,
      by_engine: [{engine: 'agy', turns: 1, avg_ms: 100 + index, tokens, cost_usd: Number(((index + 1) / 10).toFixed(2))}],
      by_model: [{engine: 'agy', model: `模型${days}-${index}`, turns: 1, tokens, cost_usd: Number(((index + 1) / 10).toFixed(2))}],
    };
  });
  const totals = {
    turns: days, today_tokens: days * 10, total_tokens: daily.reduce((sum, day) => sum + day.tokens, 0),
    input_tokens: daily.reduce((sum, day) => sum + day.input_tokens, 0), cached_tokens: daily.reduce((sum, day) => sum + day.cached_tokens, 0),
    output_tokens: daily.reduce((sum, day) => sum + day.output_tokens, 0), cost_usd: daily.reduce((sum, day) => sum + day.cost_usd, 0), cache_hit_pct: 62.5,
  };
  return {days, daily, totals, by_engine: [{engine: 'agy', turns: days, avg_ms: 100, tokens: totals.total_tokens, share_pct: 100, cost_usd: totals.cost_usd}], by_model: daily.map(day => day.by_model[0]), all_time_by_engine: {agy: {turns: days}}};
}
const response = (days, analytics = summary(days)) => ({cache_schema_version: 2, analytics, usage: analytics, quotas: [], custom_providers: [], exit_traffic: [{name: '出口', ip: '127.0.0.1', tx_bytes: 1024, rx_bytes: 2048, total_conns: 2, ok: true}]});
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
  assert.equal(requests.at(-1), '/api/usage/summary?days=30&analytics_only=1');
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
    const start = performance.now();
    const switching = ctx.changeUsageDays(days);
    const elapsed = performance.now() - start;
    console.log(`缓存命中切换 ${days} 天：${elapsed.toFixed(2)}ms`);
    assert.ok(elapsed < 10, `缓存切换耗时 ${elapsed.toFixed(2)}ms，应小于 10ms`);
    assertRenderedDays(ctx, body, days);
    if (days === 7) assert.doesNotMatch(body.innerHTML, /模型30-/);
    else assert.match(body.innerHTML, /模型30-/);
    pending.at(-1).resolve(response(days));
    await settle(switching);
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
  assert.equal(resolved.hit.daily[0].date, '11-25');
  assert.equal(resolved.hit.daily[6].date, '12-01');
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

async function topTabDomIdentity() {
  const {ctx, body} = setup();
  const tabs = body.querySelector('.usage-top-row .seg-tabs');
  const quotas = tabs.querySelector('[data-usage-tab="quotas"]');
  const analytics = tabs.querySelector('[data-usage-tab="analytics"]');
  for (const tab of ['quotas', 'analytics', 'quotas', 'analytics']) {
    ctx.state.usageTab = tab;
    ctx.redrawUsageView();
    assert.equal(body.querySelector('.usage-top-row .seg-tabs'), tabs, `切到 ${tab} 重建了顶部页签容器`);
    assert.equal(tabs.querySelector('[data-usage-tab="quotas"]'), quotas, `切到 ${tab} 重建了额度按钮`);
    assert.equal(tabs.querySelector('[data-usage-tab="analytics"]'), analytics, `切到 ${tab} 重建了统计按钮`);
    assert.equal(quotas.classList.contains('is-active'), tab === 'quotas');
    assert.equal(analytics.classList.contains('is-active'), tab === 'analytics');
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
  ctx.state.usageSelectedDate = '12-01';
  body.scrollTop = 321;
  body.querySelector('details.usage-bill-details').open = true;
  body.querySelector('details.usage-bill-details').setAttribute('open', '');
  const first = ctx.changeUsageDays(30);
  assert.equal(ctx.state.usageSelectedDate, '12-01');
  pending.at(-1).resolve(response(30));
  await settle(first);
  assert.equal(ctx.state.usageSelectedDate, '12-01');
  const original30 = ctx.state.usageCache.analytics;
  body.scrollTop = 456;
  body.querySelector('details.usage-bill-details').open = true;
  body.querySelector('details.usage-bill-details').setAttribute('open', '');
  ctx.redrawUsageView();
  assert.equal(body.scrollTop, 456);
  assert.equal(body.querySelector('details.usage-bill-details').open, true);
  assert.equal(body.querySelector('details.usage-bill-details').getAttribute('open'), '');
  const second = ctx.changeUsageDays(7);
  assert.equal(ctx.state.usageSelectedDate, '12-01');
  assert.equal(body.scrollTop, 456);
  assert.equal(body.querySelector('details.usage-bill-details').open, true);
  pending.at(-1).resolve(response(7));
  await settle(second);
  assert.equal(ctx.state.usageSelectedDate, '12-01');

  // 冷窗口失败后恢复调用前的统计对象与窗口。
  ctx.state.usageDays = 7;
  const original7 = ctx.state.usageCache.analytics;
  const failing = ctx.changeUsageDays(30);
  pending.at(-1).reject(new Error('模拟网络失败'));
  await settle(failing);
  assert.equal(ctx.state.usageDays, 7);
  assert.equal(ctx.state.usageCache.analytics, original7);
  assert.equal(ctx.state.usageSelectedDate, '12-01');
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
  assert.equal(ctx.state.usageSelectedDate, '12-01');
}

(async () => {
  const cases = [
    ['用例1 冷切第0ms按钮即时反馈', coldSwitch],
    ['用例2 双档SWR内存与localStorage秒切', dualCache],
    ['用例3 30天向7天子窗口零延迟派生', derivedWindow],
    ['用例4 日期锁、滚动折叠保护、失败回滚与并发丢弃', protections],
    ['用例5 局部容器增量更新与同签名SWR跳过重建', localPaneUpdate],
    ['用例6 顶部额度/统计页签DOM节点零重建', topTabDomIdentity],
  ];
  for (const [name, run] of cases) {
    await run();
    console.log(`通过：${name}`);
  }
  console.log('全部 6 个用例通过');
})().catch(error => { console.error(error); process.exitCode = 1; });
