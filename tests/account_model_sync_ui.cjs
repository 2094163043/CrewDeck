'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadBundleSource() {
  const staticDir = path.resolve(__dirname, '../static');
  const buildScript = fs.readFileSync(path.resolve(__dirname, '../scripts/build_app_js.mjs'), 'utf8');
  const match = buildScript.match(/const modules\s*=\s*\[([\s\S]*?)\]\.map/);
  if (!match) return fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
  const names = [...match[1].matchAll(/'([^']+)'/g)].map(m => `${m[1]}.js`);
  const parts = names.map(name => fs.readFileSync(path.join(staticDir, 'src', name), 'utf8'));
  return `(() => {\n${parts.join('\n')}\n})();\n`;
}

(async () => {
  const calls = [];
  const toasts = [];
  const counters = { controlsSynced: 0 };

  const doc = {
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: (id) => (id === 'sheetOverlay' ? { hidden: true } : null),
    addEventListener() {},
    documentElement: { dataset: {}, getAttribute: () => null },
    body: { addEventListener() {} },
  };
  const win = { addEventListener() {}, matchMedia: () => ({ matches: true }), document: doc };
  const ctx = {
    console,
    navigator: {},
    window: win,
    queueMicrotask: () => {},
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: doc,
  };

  const src = loadBundleSource();
  vm.runInNewContext(
    src.replace('  init();', `
      apiFetch = (url, opts) => new Promise((resolve, reject) => {
        calls.push({ url, opts, resolve, reject });
      });
      showToast = (msg) => { toasts.push(String(msg)); };
      syncControlsUI = () => { counters.controlsSynced++; };
      Object.assign(globalThis, {
        state,
        authContent,
        renderAccountRows,
        renderSavedGatewayProviders,
        accountModelSyncHeaderButton,
        accountSupportsModelSync,
        refreshAccountModels,
        applyThreadEvent,
      });
    `),
    Object.assign(ctx, { calls, toasts, counters })
  );

  // 1. 「模型与账号」页默认开启「账号每日首次使用自动拉取新模型」开关
  ctx.state.engines = [
    { id: 'codex', name: 'Codex', logged_in: true, installed: true, preset_models: [{ id: '', label: '默认' }] },
    { id: 'claude', name: 'Claude', logged_in: true, installed: true, preset_models: [{ id: '', label: '默认' }] },
  ];
  ctx.state.engineAccounts = {
    codex: {
      active: 'default',
      items: [
        { id: 'default', name: '默认号', logged_in: true, model_sync: { supported: true, synced_today: false } },
        { id: 'gw1', name: '中转号', logged_in: true, model_sync: { supported: true, synced_today: true, model_count: 8, last_synced_at: 1797656400 } },
      ],
    },
    claude: {
      active: 'default',
      items: [
        { id: 'default', name: '原生 Claude', logged_in: true, model_sync: { supported: false, synced_today: false } },
        { id: 'gw_claude', name: '挂载 Claude', logged_in: true, model_sync: { supported: true, synced_today: false } },
      ],
    },
  };
  ctx.state.gatewayBindings = {
    claude: { gw_claude: { provider_id: 'custom_1', provider_name: '中转', protocol: 'anthropic', model: 'claude-sonnet' } },
  };
  ctx.state.uiPrefs = {};

  const authHtmlDefault = ctx.authContent(false);
  assert.match(authHtmlDefault, /账号每日首次使用自动拉取新模型/);
  assert.match(authHtmlDefault, /aria-checked="true"[^>]*data-pref-toggle="auto_refresh_models_daily"/);

  ctx.state.uiPrefs.auto_refresh_models_daily = false;
  const authHtmlOff = ctx.authContent(false);
  assert.match(authHtmlOff, /aria-checked="false"[^>]*data-pref-toggle="auto_refresh_models_daily"/);

  // 2. 账号行按能力展示「拉取模型」按钮，并带今日同步提示
  const codexRows = ctx.renderAccountRows('codex', ctx.state.engineAccounts.codex, 'official');
  assert.equal((codexRows.match(/data-account-action="refresh-models"/g) || []).length, 2);
  assert.match(codexRows, /今日.+已同步模型（共 8 个），点击重新拉取/);

  const claudeRows = ctx.renderAccountRows('claude', ctx.state.engineAccounts.claude, 'official');
  // 原生未绑定 claude 不展示拉取模型按钮，仅网关挂载号 gw_claude 展示
  assert.equal((claudeRows.match(/data-account-action="refresh-models"/g) || []).length, 1);
  assert.match(claudeRows, /data-account-action="refresh-models" data-account-id="gw_claude"/);

  // 未知新引擎只按后端能力展示；旧快照缺失字段或显式 false 时，即使有渠道绑定也不展示。
  ctx.state.engineAccounts.future_engine = {
    active: 'future_on',
    items: [
      { id: 'future_on', name: '新引擎原生号', logged_in: true, model_sync: { supported: true, synced_today: false } },
      { id: 'future_off', name: '新引擎禁用号', logged_in: true, model_sync: { supported: false, synced_today: false } },
      { id: 'future_legacy', name: '新引擎旧快照', logged_in: true },
    ],
  };
  ctx.state.gatewayBindings.future_engine = {
    future_off: { provider_id: 'custom_1', provider_name: '中转', protocol: 'openai', model: 'future-model' },
    future_legacy: { provider_id: 'custom_1', provider_name: '中转', protocol: 'openai', model: 'future-model' },
  };
  const futureRows = ctx.renderAccountRows('future_engine', ctx.state.engineAccounts.future_engine, 'official');
  assert.equal((futureRows.match(/data-account-action="refresh-models"/g) || []).length, 1);
  assert.match(futureRows, /data-account-action="refresh-models" data-account-id="future_on"/);
  assert.doesNotMatch(futureRows, /data-account-action="refresh-models" data-account-id="future_off"/);
  assert.doesNotMatch(futureRows, /data-account-action="refresh-models" data-account-id="future_legacy"/);
  assert.equal(ctx.accountSupportsModelSync(null), false);
  assert.equal(ctx.accountSupportsModelSync({}), false);
  assert.equal(ctx.accountSupportsModelSync({ model_sync: { supported: false } }), false);
  assert.equal(ctx.accountSupportsModelSync({ model_sync: { supported: true } }), true);

  // 3. 顶部「↻ 拉取模型」按钮与单飞手动拉取
  const headerBtn = ctx.accountModelSyncHeaderButton('codex', 'default', ctx.state.engineAccounts.codex.items[0]);
  assert.match(headerBtn, /data-header-model-sync="1"/);
  assert.match(headerBtn, /↻ 拉取模型/);

  const p1 = ctx.refreshAccountModels('codex', 'default', null);
  const p2 = ctx.refreshAccountModels('codex', 'default', null);
  assert.equal(p1, p2, '同一账号并发拉取应单飞合并');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/engine-accounts/codex/refresh-models');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { account: 'default', force: true });
  calls[0].resolve({
    ok: true,
    count: 6,
    added_count: 2,
    engines: [
      { id: 'codex', name: 'Codex', logged_in: true, installed: true, preset_models: [{ id: '', label: '默认' }, { id: 'gpt-6.2', label: 'gpt-6.2' }] },
      { id: 'claude', name: 'Claude', logged_in: true, installed: true, preset_models: [{ id: '', label: '默认' }] },
    ],
    group: {
      active: 'default',
      items: [
        { id: 'default', name: '默认号', logged_in: true, model_sync: { supported: true, synced_today: true, model_count: 6 } },
      ],
    },
  });
  await p1;
  assert.match(toasts.pop(), /已拉取 6 个模型（新增 2 个）/);
  assert.equal(ctx.state.engineAccounts.codex.items[0].model_sync.synced_today, true);
  assert.ok(counters.controlsSynced >= 1);

  // 4. WebSocket 广播 engine_models_updated 自动更新模型列表与提示（仅每日首用有新增才轻提示）
  const beforeToastCount = toasts.length;
  ctx.applyThreadEvent({
    type: 'engine_models_updated',
    engine: 'codex',
    account_id: 'default',
    account_label: '默认号',
    trigger: 'daily_first_use',
    added_count: 0,
    count: 6,
    synced_date: '2026-12-19',
    synced_at: 1797657000,
    engines: ctx.state.engines,
  });
  assert.equal(toasts.length, beforeToastCount, '每日首用无新增模型时不打扰用户');

  ctx.applyThreadEvent({
    type: 'engine_models_updated',
    engine: 'codex',
    account_id: 'default',
    account_label: '默认号',
    trigger: 'daily_first_use',
    added_count: 1,
    count: 7,
    synced_date: '2026-12-19',
    synced_at: 1797657005,
    engines: ctx.state.engines,
  });
  assert.match(toasts.pop(), /已自动发现 1 个新模型/);

  // 5. OpenAI 官方渠道卡片带一键「↻ 拉取模型」按钮
  ctx.state.customProviders = [
    { id: 'custom_openai_official', name: 'OpenAI 官方 API', base_url: 'https://api.openai.com/v1', protocol: 'openai', models: ['gpt-4.1-mini'] },
  ];
  const officialCardHtml = ctx.renderSavedGatewayProviders();
  assert.match(officialCardHtml, /data-fetch-official="1">↻ 拉取模型/);

  console.log('account_model_sync_ui OK');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
