'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(require.resolve('../static/' + name), 'utf8');
const html = read('index.html');
const css = read('app.css');
const app = read('app.js');

// 1. 静态 HTML 与 CSS 契约
assert.match(html, /app\.css\?v=20261202-opt2[^" ]+&amp;modalui=1&amp;inbox=1&amp;taskpop=1(?:&amp;|")/);
assert.match(html, /app\.js\?v=20261202-opt2[^" ]+&amp;modalui=1&amp;inbox=1&amp;taskpop=1(?:&amp;|")/);
for (const id of ['ptyCwdChip', 'ptyConnState', 'ptyQuickToggleBtn', 'ptyLoginMenuBtn', 'ptyLoginMenu', 'ptyClearBtn', 'ptyCloseBtn', 'ptyQuickBar', 'ptyQuickList', 'ptyCustomCmds', 'ptyAddCmdBtn', 'ptyQuickForm']) {
  assert.match(html, new RegExp(`id="${id}"`), `index.html 缺少 #${id}`);
}
assert.match(html, /class="pty-top-right"[\s\S]*id="ptyCloseBtn"/);

assert.match(html, /<button id="topPtyBtn"[^>]* data-open-pty="1"/);
assert.doesNotMatch(html, /id="sidePtyBtn"|settings-nav-foot/);
const grid = html.match(/class="pty-login-grid">([\s\S]*?)<\/div>/)[1];
const logins = [...grid.matchAll(/data-pty-login="([^"]+)"/g)].map(m => m[1]);
assert.equal(logins.length, 10);
assert.equal(logins[9], 'droid');
assert.match(html, /class="pty-login-foot">\s*<button[^>]*data-pty-login="factory-status"/);

let depth = 0;
for (const ch of css.match(/[{}]/g) || []) {
  depth += ch === '{' ? 1 : -1;
  assert.ok(depth >= 0, 'CSS 花括号嵌套异常');
}
assert.equal(depth, 0, 'CSS 花括号未配平');
for (const sel of ['.sheet-panel.is-settings', '.setting-seg button[aria-pressed="true"]', '.pty-quick-bar', '.pty-login-menu', '.matrix-head', '.usage-unauth-group', '.diff-tree-btn', '.wb-editor.clean-input']) {
  assert.ok(css.includes(sel), `app.css 缺少样式 ${sel}`);
}

// 2. 运行态渲染契约（设置双栏与滚动保持、用量矩阵 AGY 去重与折叠、Diff 文件树）
const nodes = {};
const mkNode = (id) => (nodes[id] ??= {
  hidden: true,
  style: {},
  dataset: {},
  innerHTML: '',
  scrollTop: 0,
  classes: new Set(),
  classList: {
    toggle(k, on) { if (on === undefined) { if (this._s.has(k)) this._s.delete(k); else this._s.add(k); } else if (on) this._s.add(k); else this._s.delete(k); },
    remove(...ks) { for (const k of ks) this._s.delete(k); },
    contains(k) { return this._s.has(k); },
    _s: null,
  },
  setAttribute() {},
  querySelector: () => null,
});
for (const k of ['sheetOverlay', 'sheetPanel', 'sheetBody', 'sheetTitle', 'modelPopover', 'modelChipBtn', 'settingsPane']) {
  const n = mkNode(k);
  n.classList._s = n.classes;
}

const ctx = {
  navigator: {},
  window: {},
  innerWidth: 1280,
  innerHeight: 800,
  localStorage: { getItem: () => null, setItem() {} },
  requestAnimationFrame() {},
  document: {
    documentElement: { dataset: { theme: 'light', chatWidth: 'full' } },
    getElementById: (id) => nodes[id] || null,
    querySelector: () => null,
  },
};
vm.runInNewContext(app.replace('  init();', `
  Object.assign(globalThis, { state, openSettingsSheet, renderQuotaForecastCard, renderUsageSheetContent, renderDiffView });
`), ctx);

// 设置双栏与滚动位置保留
ctx.state.engines = [{ id: 'agy', name: 'AGY', logged_in: true }, { id: 'codex', name: 'Codex', logged_in: false }];
nodes.settingsPane.dataset.tab = 'general';
nodes.settingsPane.scrollTop = 188;
ctx.openSettingsSheet('general');
assert.equal(nodes.sheetPanel.classes.has('is-settings'), true);
assert.equal(nodes.settingsPane.scrollTop, 188);
assert.match(nodes.sheetBody.innerHTML, /class="settings-nav"/);
assert.match(nodes.sheetBody.innerHTML, /class="setting-seg"/);
assert.doesNotMatch(nodes.sheetBody.innerHTML, /<select\b/i);

// 用量限额页：移除多引擎状态矩阵，展示 5h/周限额预测，并保留未登录卡片折叠
const agyQuota = {
  engine: 'agy',
  logged_in: true,
  queried_model: 'gemini-4-neon-xhigh',
  windows: [
    { label: 'Gemini Models weekly', window: 'weekly', used_pct: 16.2, reset_at_iso: '2026-12-08T06:58:23Z' },
    { label: 'Gemini Models 5h', window: '5h', used_pct: 6.2, reset_at_iso: '2026-12-02T18:12:47Z' },
    { label: 'Claude and GPT models weekly', window: 'weekly', used_pct: 0 },
    { label: 'Claude and GPT models 5h', window: '5h', used_pct: 0 },
  ],
};
const idleQuota = { engine: 'codex', logged_in: false, windows: [] };
ctx.state.usageTab = 'quotas';
ctx.state.usageCache = {
  quotas: [agyQuota, idleQuota],
  analytics: { days: 7, by_engine: [{ engine: 'agy', today_tokens: 62000000, today_cost_usd: 31, tokens: 162000000, cost_usd: 81, turns: 12 }], all_time_by_engine: {} },
};
const forecastHtml = ctx.renderQuotaForecastCard(ctx.state.usageCache);
assert.match(forecastHtml, /5h \/ 周 \/ 月限额容量预测/);
assert.match(forecastHtml, /1\.00B Tokens/);
assert.match(forecastHtml, /\$500\.00/);
assert.doesNotMatch(forecastHtml, /Claude and GPT/);

const usageHtml = ctx.renderUsageSheetContent();
assert.doesNotMatch(usageHtml, /多引擎状态矩阵|engine-matrix/);
assert.match(usageHtml, /class="usage-unauth-group"/);
assert.match(usageHtml, /1 个未授权/);

// Diff 文件树使用专属按钮类
const diffHtml = ctx.renderDiffView({
  branch: 'main',
  repo_root: '/repo',
  files: [{ path: 'src/a.js', status: 'M' }],
  diff: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n',
});
assert.match(diffHtml, /class="diff-tree-btn"/);
assert.doesNotMatch(diffHtml, /class="seg-tab" data-review=/);

console.log('设置双栏、用量矩阵去重、终端快捷命令与全站弹窗契约通过');
