'use strict';
// 外部 CLI（ext:*）账号与设置页归并轻量单测：
// 1) 经典设置页与 V2 双栏设置页都将已启用外部 CLI 并入上方「模型服务」；
// 2) 已登录项进入主列表并标注已就绪，未登录项进入「待授权 / 未配置服务」折叠区；
// 3) 已停用外部 CLI 只出现在底部区块并保留启用开关；
// 4) engineGroup('ext:*') 读取多账号组，loginEngineInPty('ext:*', account) 使用对应 login_cmd。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const ctx = {
  navigator: {},
  window: {},
  location: { search: '' },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: {
    readyState: 'loading',
    addEventListener() {},
    documentElement: { dataset: {} },
    querySelector: () => null,
    getElementById: () => null,
  },
};
vm.runInNewContext(source.replace('  init();', `
  openPtyDrawer = (...args) => { globalThis.pty = args; };
  Object.assign(globalThis, {
    state, authContent, renderV2AgentsContent, renderAccountRows,
    engineGroup, loginEngineInPty
  });
`), ctx);

const state = ctx.state;
state.engines = [
  { id: 'codex', name: 'Codex', installed: true, logged_in: true, default_model: 'gpt-5.4',
    preset_models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] },
  { id: 'claude', name: 'Claude Code', installed: false, logged_in: false, preset_models: [] },
];
// 已安装外部 CLI 全量摘要：已登录启用、未登录启用、已停用三种状态。
state.installedDiscoveredClis = [
  { id: 'gemini', engine_id: 'ext:gemini', name: 'Gemini CLI', installed: true, enabled: true,
    logged_in: true, auth_detail: 'Google 已授权', login_cmd: 'gemini --acp-login', protocol: 'acp', version: '0.8.0' },
  { id: 'qwen', engine_id: 'ext:qwen', name: 'Qwen Code', installed: true, enabled: true,
    logged_in: false, auth_detail: '尚未登录 Qwen Code', login_cmd: 'qwen auth login', protocol: 'acp' },
  { id: 'opencode', engine_id: 'ext:opencode', name: 'OpenCode', installed: true, enabled: false,
    logged_in: true, login_cmd: 'opencode login', protocol: 'headless', version: '1.0.0' },
];
state.discoveredEngines = [
  { id: 'gemini', engine_id: 'ext:gemini', name: 'Gemini CLI', enabled: true, logged_in: true,
    login_cmd: 'gemini --acp-login', default_model: 'gemini-2.5-pro',
    models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }] },
  { id: 'qwen', engine_id: 'ext:qwen', name: 'Qwen Code', enabled: true, logged_in: false,
    login_cmd: 'qwen auth login', models: [], default_model: '' },
];
state.engineAccounts = {
  codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  'ext:gemini': { active: 'work', items: [{ id: 'default', name: '默认账号' }, { id: 'work', name: '工作号' }] },
  'ext:qwen': { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
};
state.uiPrefs = {
  show_unauth_engines: false, show_local_gateways: false,
  auto_switch_account: true, prefer_expiring_credits: true, auto_refresh_models_daily: true,
};
state.customProviders = [];
state.gatewayBindings = {};
state.exits = [];

const sliceClassicRow = (html, id) => {
  const marker = `data-service-id="${id}"`;
  const at = html.indexOf(marker);
  if (at < 0) return '';
  const start = html.lastIndexOf('<div', at);
  const next = html.indexOf('data-service-id=', at + marker.length);
  return html.slice(start, next > 0 ? next : html.length);
};
const sliceV2Card = (html, id) => {
  const marker = `data-v2-card-id="${id}"`;
  const at = html.indexOf(marker);
  if (at < 0) return '';
  const start = html.lastIndexOf('<article', at);
  const end = html.indexOf('</article>', at);
  return end > 0 ? html.slice(start, end + '</article>'.length) : '';
};

// ---------- 经典设置页 authContent ----------
const classic = ctx.authContent(true);
const classicMainStart = classic.indexOf('<div class="option-list">');
const classicFoldStart = classic.indexOf('<details class="setting-fold auth-unauth-fold"');
const classicDisabledAt = classic.indexOf('本机已发现外部 CLI');
assert.ok(classicMainStart >= 0 && classicFoldStart > classicMainStart && classicDisabledAt > classicFoldStart,
  '经典设置页缺少主列表、待授权折叠区或已停用底部区块');
const classicMain = classic.slice(classicMainStart, classicFoldStart);
const classicFold = classic.slice(classicFoldStart, classicDisabledAt);
const classicDisabled = classic.slice(classicDisabledAt);

const classicGemini = sliceClassicRow(classicMain, 'ext:gemini');
assert.match(classicGemini, /Gemini CLI/, '经典设置页主列表缺少已登录外部 CLI');
assert.match(classicGemini, /已就绪/, '经典设置页已登录外部 CLI 缺少已就绪标签');
assert.match(classicGemini, /data-manage-accounts="ext:gemini"/, '经典设置页外部 CLI 缺少账号管理入口');
assert.match(classicGemini, /data-discovered-cli-toggle="gemini"[^>]*data-value="false"/, '经典设置页启用项缺少停用开关');
assert.match(classicMain, /data-service-id="codex"/, '经典设置页主列表缺少已登录内置 CLI');
assert.doesNotMatch(classicMain, /data-service-id="ext:qwen"/, '经典设置页未登录外部 CLI 不应平铺在主列表');

assert.match(classicFold, /待授权 \/ 未配置服务/, '经典设置页缺少待授权折叠区');
const classicQwen = sliceClassicRow(classicFold, 'ext:qwen');
assert.match(classicQwen, /Qwen Code/, '经典设置页待授权折叠区缺少未登录外部 CLI');
assert.match(classicQwen, /待授权/, '经典设置页未登录外部 CLI 缺少待授权标签');
assert.doesNotMatch(classicQwen, /已就绪/, '经典设置页未登录外部 CLI 不应假标已就绪');
assert.match(classicQwen, /data-manage-accounts="ext:qwen"/, '经典设置页未登录外部 CLI 缺少账号管理入口');
assert.doesNotMatch(classicFold, /data-service-id="ext:gemini"/, '经典设置页已登录外部 CLI 不应落入折叠区');

assert.match(classicDisabled, /OpenCode/, '经典设置页底部缺少已停用外部 CLI');
assert.match(classicDisabled, /已停用/, '经典设置页底部缺少已停用标签');
assert.match(classicDisabled, /data-discovered-cli-toggle="opencode"[^>]*data-value="true"/, '经典设置页底部已停用项缺少启用开关');
assert.doesNotMatch(classicMain + classicFold, /data-service-id="ext:opencode"|OpenCode/,
  '经典设置页已停用外部 CLI 不应出现在上方模型服务');

// ---------- 新版双栏 V2 设置页 41_settings_v2 ----------
const v2 = ctx.renderV2AgentsContent();
const v2MainAt = v2.indexOf('id="authServices"');
const v2DisabledAt = v2.indexOf('data-v2-anchor="engines_disabled_cli"');
assert.ok(v2MainAt >= 0 && v2DisabledAt > v2MainAt, 'V2 设置页缺少模型服务或已停用外部 CLI 区块');
const v2Main = v2.slice(v2MainAt, v2DisabledAt);
const v2Disabled = v2.slice(v2DisabledAt);
const v2FoldAt = v2Main.indexOf('<details class="setting-fold auth-unauth-fold"');
assert.ok(v2FoldAt > 0, 'V2 设置页缺少待授权折叠区');
const v2Fold = v2Main.slice(v2FoldAt);

const v2Gemini = sliceV2Card(v2Main, 'engine-ext:gemini');
assert.match(v2Gemini, /Gemini CLI/, 'V2 设置页主列表缺少已登录外部 CLI');
assert.match(v2Gemini, /已就绪/, 'V2 设置页已登录外部 CLI 缺少已就绪标签');
assert.match(v2Gemini, /data-manage-accounts="ext:gemini"/, 'V2 设置页外部 CLI 缺少账号管理入口');
assert.match(v2Gemini, /data-discovered-cli-toggle="gemini"[^>]*data-value="false"/, 'V2 设置页启用项缺少停用开关');
assert.match(v2Main, /data-v2-card-id="engine-codex"/, 'V2 设置页主列表缺少已登录内置 CLI');
assert.doesNotMatch(v2Main.slice(0, v2FoldAt), /engine-ext:qwen/, 'V2 设置页未登录外部 CLI 不应平铺在主列表');

const v2Qwen = sliceV2Card(v2Fold, 'engine-ext:qwen');
assert.match(v2Qwen, /Qwen Code/, 'V2 设置页待授权折叠区缺少未登录外部 CLI');
assert.match(v2Qwen, /待授权/, 'V2 设置页未登录外部 CLI 缺少待授权标签');
assert.doesNotMatch(v2Qwen, /已就绪/, 'V2 设置页未登录外部 CLI 不应假标已就绪');
assert.match(v2Qwen, /data-manage-accounts="ext:qwen"/, 'V2 设置页未登录外部 CLI 缺少账号管理入口');
assert.doesNotMatch(v2Fold, /engine-ext:gemini/, 'V2 设置页已登录外部 CLI 不应落入折叠区');

const v2OpenCode = sliceV2Card(v2Disabled, 'cli-opencode');
assert.match(v2OpenCode, /OpenCode/, 'V2 设置页底部缺少已停用外部 CLI');
assert.match(v2OpenCode, /已停用/, 'V2 设置页底部缺少已停用标签');
assert.match(v2OpenCode, /data-discovered-cli-toggle="opencode"[^>]*data-value="true"/, 'V2 设置页底部已停用项缺少启用开关');
assert.doesNotMatch(v2Main, /engine-ext:opencode|cli-opencode|OpenCode/, 'V2 设置页已停用外部 CLI 不应出现在上方模型服务');

// 账号管理面板为一键登录入口：外部 CLI 官方登录页签保留登录按钮。
const geminiPanel = ctx.renderAccountRows('ext:gemini', state.engineAccounts['ext:gemini'], 'official');
assert.match(geminiPanel, /data-account-action="login" data-account-id="work"/, '外部 CLI 账号面板缺少一键登录入口');
const qwenPanel = ctx.renderAccountRows('ext:qwen', state.engineAccounts['ext:qwen'], 'official');
assert.match(qwenPanel, /data-account-action="login" data-account-id="default"[^>]*>登录</, '未登录外部 CLI 账号面板缺少登录入口');
const qwenEmptyPanel = ctx.renderAccountRows('ext:qwen', { active: '', items: [] }, 'official');
assert.match(qwenEmptyPanel, /data-account-action="login" data-account-id="default"[^>]*>一键登录</, '未登录外部 CLI 空账号态缺少一键登录入口');

// ---------- engineGroup / loginEngineInPty ----------
assert.deepEqual(JSON.parse(JSON.stringify(ctx.engineGroup('ext:gemini'))), state.engineAccounts['ext:gemini'],
  'engineGroup(ext:*) 未读取后端下发的多账号组');
assert.deepEqual(JSON.parse(JSON.stringify(ctx.engineGroup('ext:missing'))), { active: '', items: [] },
  'engineGroup(ext:*) 缺记录时不应伪造默认账号');

ctx.loginEngineInPty('ext:gemini', 'work');
assert.equal(ctx.pty[0], 'gemini --acp-login', 'ext:* 登录未使用后端下发的 login_cmd');
assert.equal(ctx.pty[3], 'ext:gemini', 'ext:* 登录 PTY 缺少引擎标识');
assert.equal(ctx.pty[4], 'work', 'ext:* 登录 PTY 未透传账号');
ctx.loginEngineInPty('ext:qwen', 'default');
assert.equal(ctx.pty[0], 'qwen auth login', '第二个外部 CLI 未使用对应 login_cmd');
assert.equal(ctx.pty[4], 'default', '外部 CLI 默认账号未透传');

console.log('外部 CLI 经典/V2 设置页归并、待授权折叠、停用区块、账号组与 login_cmd 唤起 PTY 通过');
