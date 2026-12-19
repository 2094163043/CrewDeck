'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// 构建清单按文件名前缀排序，此处只在内存中拼接与校验源码。
const dir = path.join(__dirname, '../static/src');
const parts = fs.readdirSync(dir).filter(file => file.endsWith('.js')).sort().map(file => {
  const source = fs.readFileSync(path.join(dir, file), 'utf8');
  new vm.Script(source, {filename: file});
  return source;
});
const app = "(() => {\n  'use strict';\n" + parts.join('') + '})();\n';
new vm.Script(app);
const script = new vm.Script(app.replace('  init();', `
  apiFetch = (url, opts) => globalThis.respond(url, opts);
  syncControlsUI = syncModeChip;
  connectEventsWs = renderThreads = renderStream = scheduleIdleDetail = refreshInbox = refreshOverview = () => {};
  showToast = () => {};
  Object.assign(globalThis, {state, accountName, renderCliAccountChoices, renderAccountRows, handleAccountAction,
    subagentSelection, syncModeChip, toggleModePopover, formatDotsEngineAccount, modelMenuSnapshot,
    loadBootstrap, closePtyDrawer, mutateAccount, applyGatewayResult});
`));

function fixture() {
  const nodes = {
    modeChipBtn: {classList: {toggle() {}}, setAttribute() {}, getBoundingClientRect: () => ({left: 8, top: 600, bottom: 640})},
    modeChipText: {}, modePopover: {style: {}, querySelector: () => null},
    sheetOverlay: {hidden: true}, ptyOverlay: {}
  };
  const ui = {window: {requestIdleCallback() {}}, navigator: {}, document: {getElementById: id => nodes[id]},
    innerWidth: 1024, innerHeight: 768, localStorage: {getItem: () => null, removeItem() {}},
    respond: async url => {
      assert.equal(url, '/api/subagents/harnesses');
      return {harnesses: []};
    }};
  script.runInNewContext(ui);
  const group = {active: 'acct_npu', items: [
    {id: 'default', name: '默认账号'}, {id: 'acct_npu', name: 'example'}, {id: 'acct_openai', name: 'OpenAI 官方 API'}
  ]};
  const local = {native_logged_in: false, provider_id: 'custom_npu', provider_name: 'example',
    base_url: 'https://example.test/v1', duplicate_of: 'acct_npu', duplicate_name: 'example', display_label: 'example · 本地'};
  const bindings = {codex: {
    acct_npu: {provider_id: 'custom_npu', provider_name: 'example', models: ['npu-model', 'npu-other']},
    acct_openai: {provider_id: 'custom_openai', provider_name: 'OpenAI 官方 API', models: ['openai-model']}
  }};
  Object.assign(ui.state, {
    selectedEngine: 'codex', permissionMode: 'delegate', engineAccounts: {codex: group}, gatewayBindings: bindings,
    engines: [{id: 'codex', name: 'Codex', logged_in: true, default_model: 'native-model',
      preset_models: [{id: 'native-model', label: 'native-model'}]}]
  });
  assert.equal(Object.keys(ui.state.defaultAccountMeta).length, 0);
  ui.applyGatewayResult({default_account_meta: {codex: local}});
  return {ui, nodes, group, local, bindings};
}

test('选模仅列出两个独立桥接账号，显式选中默认项时仍可见', () => {
  const {ui} = fixture();
  assert.equal(ui.accountName('codex', 'default'), 'example · 本地');
  const buttons = ui.renderCliAccountChoices('codex', 'acct_npu', 'model-account');
  assert.equal((buttons.match(/<button /g) || []).length, 2);
  assert.doesNotMatch(buttons, /data-model-account="default"/);
  assert.match(buttons, /data-model-account="acct_npu" aria-pressed="true">example · Key</);
  assert.match(buttons, /data-model-account="acct_openai" aria-pressed="false">OpenAI 官方 API · Key</);
  assert.match(ui.renderCliAccountChoices('codex', 'default', 'model-account'),
    /data-model-account="default" aria-pressed="true">example · 本地</);
});

test('自定义备注优先，常驻任务展示实际账号并保留历史账号标识', () => {
  const {ui, local} = fixture();
  for (const [engine, name] of [['agy', '5x'], ['workbuddy', 'htw']]) {
    ui.state.engineAccounts[engine] = {active: 'default', items: [{id: 'default', name}]};
    ui.state.defaultAccountMeta[engine] = {...local, duplicate_of: ''};
    assert.equal(ui.accountName(engine, 'default'), name);
  }
  assert.equal(ui.formatDotsEngineAccount('codex', 'default'), 'Codex · example · 本地');
  assert.equal(ui.formatDotsEngineAccount('workbuddy'), 'WorkBuddy · htw');
  assert.equal(ui.formatDotsEngineAccount('codex', 'removed'), 'Codex · removed');
});

test('官方已登录或桥接目标不存在时保留默认账号', () => {
  const {ui, group, local} = fixture();
  group.active = 'default';
  ui.state.uiPrefs.default_subagent_account = 'default';
  const snapshot = ui.modelMenuSnapshot('codex');
  local.duplicate_of = '';
  assert.notEqual(ui.modelMenuSnapshot('codex'), snapshot);
  const unbound = ui.modelMenuSnapshot('codex');
  Object.assign(local, {native_logged_in: true, display_label: '', provider_name: ''});
  assert.notEqual(ui.modelMenuSnapshot('codex'), unbound);
  assert.match(ui.renderCliAccountChoices('codex', 'acct_npu', 'model-account'), /data-model-account="default"[^>]*>默认账号</);
  assert.equal(ui.subagentSelection('codex').account, 'default');
  assert.equal(ui.subagentSelection('codex').model, 'native-model');
  Object.assign(local, {native_logged_in: false, duplicate_of: 'removed', display_label: '官方账号 · 未登录'});
  assert.equal(ui.subagentSelection('codex').account, 'default');
  assert.match(ui.renderCliAccountChoices('codex', 'acct_npu', 'model-account'), />官方账号 · 未登录</);
});

test('主审子做的历史偏好和活动默认账号收口至桥接模型目录', () => {
  const {ui, nodes, group} = fixture();
  ui.state.uiPrefs.subagent_models = {codex: {account: 'default', model: 'native-model', effort: 'high'}};
  const selected = ui.subagentSelection('codex');
  assert.equal(selected.account, 'acct_npu');
  assert.equal(selected.model, 'npu-model');
  assert.equal(selected.effort, '');
  assert.deepEqual(Array.from(selected.spec.preset_models, row => row.id), ['npu-model', 'npu-other']);
  assert.equal(ui.subagentSelection('codex', 'default').account, 'default');
  ui.syncModeChip();
  assert.match(nodes.modeChipText.textContent, /Codex · example · npu-model/);
  ui.toggleModePopover();
  assert.match(nodes.modePopover.innerHTML, /Codex · example · npu-model/);
  assert.match(nodes.modePopover.innerHTML, /data-subagent-account="acct_npu" aria-pressed="true">example · Key</);
  assert.doesNotMatch(nodes.modePopover.innerHTML, /data-subagent-account="default"|native-model/);
  ui.state.uiPrefs.subagent_models.codex.model = 'npu-other';
  const compatible = ui.subagentSelection('codex');
  assert.equal(compatible.model, 'npu-other');
  assert.equal(compatible.effort, 'high');
  group.active = 'default';
  ui.state.uiPrefs.subagent_models = {};
  assert.equal(ui.subagentSelection('codex').account, 'acct_npu');
});

test('账号管理保留默认行与登录入口，改名输入框使用原备注', async () => {
  const {ui, group, local} = fixture();
  const html = ui.renderAccountRows('codex', group, 'official');
  assert.match(html, /<strong>example · 本地<\/strong>\s*<span class="subtle-tag">已收口至 example<\/span>/);
  assert.match(html, /data-account-action="login" data-account-id="default"/);
  assert.match(html, /data-account-action="rename" data-account-id="default"/);
  const slot = {querySelector: () => ({focus() {}})};
  await ui.handleAccountAction({dataset: {engine: 'codex'}, querySelector: () => slot},
    {dataset: {accountId: 'default', accountAction: 'rename'}});
  assert.match(slot.innerHTML, /name="account_label"[^>]*value="默认账号"/);
  local.duplicate_name = '';
  assert.match(ui.renderAccountRows('codex', group, 'official'), /已收口至 example</);
  Object.assign(local, {duplicate_of: '', display_label: ''});
  assert.equal(ui.accountName('codex', 'default'), 'example · 本地');
  assert.match(ui.renderAccountRows('codex', group, 'official'), />本地配置</);
});

test('启动、刷新及账号变更同步元数据，缺失或无效字段保留前值', async () => {
  const {ui, group, bindings} = fixture();
  const official = {codex: {native_logged_in: true, display_label: '', duplicate_of: ''}};
  const localOnly = {codex: {native_logged_in: false, display_label: '本地测试'}};
  ui.respond = async url => {
    assert.equal(url, '/api/bootstrap');
    return {engines: ui.state.engines, engine_accounts: {codex: group}, default_account_meta: official};
  };
  await ui.loadBootstrap();
  assert.equal(ui.state.defaultAccountMeta, official);
  ui.respond = async url => {
    assert.equal(url, '/api/engines/refresh');
    return {engines: ui.state.engines, default_account_meta: localOnly};
  };
  ui.state.ptyNeedsRefresh = true;
  await ui.closePtyDrawer();
  assert.equal(ui.state.defaultAccountMeta, localOnly);
  ui.respond = async url => {
    assert.equal(url, '/api/engine-accounts/codex/rename');
    return {...group, default_account_meta: official, gateway_bindings: bindings};
  };
  await ui.mutateAccount('codex', 'rename', 'default', '默认账号');
  assert.equal(ui.state.defaultAccountMeta, official);
  assert.equal(ui.state.gatewayBindings, bindings);
  assert.deepEqual(Object.keys(ui.state.engineAccounts.codex).sort(), ['active', 'items']);
  for (const invalid of [undefined, null, [], false, '旧响应']) {
    ui.applyGatewayResult(invalid === undefined ? {} : {default_account_meta: invalid});
    assert.equal(ui.state.defaultAccountMeta, official);
  }
  ui.applyGatewayResult({default_account_meta: {}});
  assert.equal(Object.keys(ui.state.defaultAccountMeta).length, 0);
});
