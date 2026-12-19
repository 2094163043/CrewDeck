'use strict';
// 主审子做浮层「高门槛顾问位」契约测试：
// 1) 正则契约：校验 static/src/20_messages_modes.js 的偏好透传、eco-box 开关、
//    顾问引擎胶囊、5h 关口数字项、事件分发与恢复默认逻辑均落在约定位置；
// 2) 真实沙盒执行：按公共构建 build_app_js.mjs 的模块顺序拼接 static/src 源码
//    （不执行构建、不产出 app.js），在 vm 沙盒中以桩 DOM 真实运行，
//    行为级验证 subagentOptions 透传、浮层渲染与点击/输入事件链路。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const srcDir = path.join(__dirname, '../static/src');
const src20 = fs.readFileSync(path.join(srcDir, '20_messages_modes.js'), 'utf8');

// ========== 第一部分：正则契约校验（静态源码层） ==========
// 1. subagentOptions() 完整透传 3 项顾问位偏好，且原有字段原样保留。
assert.ok(/advisor_enabled:prefs\.advisor_enabled===true/.test(src20), '缺少 advisor_enabled 透传（缺省视为关闭）');
assert.ok(/advisor_harness:String\(prefs\.advisor_harness\|\|''\)/.test(src20), '缺少 advisor_harness 透传（空串表示随推荐）');
assert.ok(/advisor_gate_limit:advisorGateLimit\(prefs\.advisor_gate_limit\)/.test(src20), '缺少 advisor_gate_limit 透传');
assert.ok(/delegate_max_parallel:delegateMaxParallel\(prefs\.delegate_max_parallel\)/.test(src20), '原有 delegate_max_parallel 透传被破坏');

// 2. 5h 关口上限归一化：缺省 3，收敛回 1~10。
assert.ok(/function advisorGateLimit\(value\)\{return Math\.max\(1,Math\.min\(10,runtimeInteger\(value,3\)\)\);\}/.test(src20), 'advisorGateLimit 归一化缺失或语义不符');

// 3. eco-box 内保留高门槛顾问位开关（默认关），复用既有 toggle/mode-efforts。
assert.ok(src20.includes(`toggle('advisor_enabled','高门槛顾问位','仅视觉定调/架构分叉/2轮打回仲裁，<=3KB纯文本',false)`), '缺少高门槛顾问位开关（需带默认关闭语义）');
assert.ok(/<details class="mode-manual mode-eco-box"\$\{ecoOpen\?' open':''\}><summary>验收与升档<\/summary>/.test(src20), 'eco-box 折叠容器结构被破坏');
assert.ok(/\$\{advisorRow\}/.test(src20), '顾问位配置行未挂载到 eco-box');
assert.ok(/const advisorRow=advisorEnabled\?`<div class="mode-efforts">\$\{advisorHarnessOptions/.test(src20), '顾问引擎胶囊未复用 mode-efforts 按钮组样式');
assert.ok(/data-advisor-gate-input/.test(src20), '缺少 5h 关口上限数字项');
assert.ok(/toggle\('subagent_escalate_effort','打回自动升档'\)/.test(src20), '原有 eco-box 开关被破坏');

// 4. 事件分发沿用 data-toggle-pref / saveUiPrefs 既有机制，并保留胶囊与数字项分支。
assert.ok(/'agy_native_orchestrator','advisor_enabled'\]\.includes\(data\.togglePref\)/.test(src20), '顾问位开关未纳入 data-toggle-pref 分发');
assert.ok(/data\.advisorHarness!==undefined/.test(src20), '缺少顾问引擎胶囊点击分支');
assert.ok(/advisorGateInput!==undefined/.test(src20), '缺少 5h 关口数字项 change 分支');
assert.ok(/advisor_enabled:false,advisor_harness:null,advisor_gate_limit:null/.test(src20), '恢复默认未同步重置顾问位 3 项偏好');

// 5. 零新增原生 select；开关按钮 title 说明复用既有 btn 输出。
assert.ok(!/<select[\s>]/i.test(src20), '禁止新增原生 select');
assert.ok(/const btn=\(key,value,text,on,title\)=>/.test(src20), 'btn 未支持可选 title 说明');

// ========== 第二部分：真实沙盒执行（与公共构建同序拼接 src，不产出 app.js） ==========
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge', '83_im_channels',
  '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board', '87_plugins_center',
  '88_motion_craft', '89_extensions_hub', '89_interactive_questions', '90_events_init',
];
const raw = modules.map(name => fs.readFileSync(path.join(srcDir, name + '.js'), 'utf8')).join('');
assert.equal((raw.match(/ {2}init\(\);/g) || []).length, 1, '启动标记 init(); 应恰有一处');
// 注线：跳过整页 init 的副作用，仅暴露本契约需要的闭包出口；被测函数体保持源码原样。
const injected = `
  apiFetch=async()=>({});renderMarkdown=text=>'<p>'+escapeHtml(text)+'</p>';enhanceRichContent=()=>{};
  renderUnifiedModelPopover=(tab,bodyHtml,footerHtml)=>{globalThis.__modeBody=bodyHtml;globalThis.__modeFooter=footerHtml;};
  globalThis.modeApi={subagentOptions,renderModePopover,bindModePopover,syncModeChip,saveUiPrefs,
    setModeMenu:v=>{modeMenu=v;}};
  globalThis.stateRef=state;`;
const bundle = "(() => {\n  'use strict';\n" + raw.replace('  init();', injected) + '})();\n';

// 桩 DOM：按 id 记忆化节点，记录 addEventListener 以便直接分发浮层点击/输入事件。
const nodes = new Map();
function node(id) {
  if (!nodes.has(id)) nodes.set(id, {
    id, hidden: false, value: '', textContent: '', innerHTML: '', title: '', dataset: {},
    style: {setProperty() {}}, children: [], childNodes: [], _listeners: {},
    classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
    addEventListener(type, fn) {(this._listeners[type] || (this._listeners[type] = [])).push(fn);},
    dispatch(type, event) {for (const fn of this._listeners[type] || []) fn(event);},
    setAttribute(key, value) {this[key] = value;}, removeAttribute(key) {delete this[key];},
    getAttribute() {return null;}, hasAttribute() {return false;}, matches: () => false, closest() {return null;},
    querySelector() {return null;}, querySelectorAll() {return [];},
    append() {}, appendChild(child) {this.children.push(child); this.lastElementChild = child;},
    replaceWith() {}, remove() {}, focus() {}, blur() {}, scrollTo() {}, scrollIntoView() {},
    getBoundingClientRect() {return {top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0};},
  });
  return nodes.get(id);
}
const documentStub = Object.assign(node('document'), {
  readyState: 'complete', hidden: false, body: node('body'),
  documentElement: {dataset: {}, style: {setProperty() {}}, getAttribute: () => null},
  getElementById: node, querySelector: () => null, querySelectorAll: () => [],
  createElement: () => node('el' + nodes.size),
});
const storage = new Map();
const ctx = {
  window: node('window'), navigator: {}, document: documentStub, Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
  localStorage: {getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k)},
  sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}, clear() {}},
  innerWidth: 1280, innerHeight: 800, console,
  // 桩定时器：防抖/提示定时器不落事件循环，测试即时断言本地状态。
  setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  performance: {now: () => 0}, requestAnimationFrame() {}, cancelAnimationFrame() {},
  location: {href: 'http://127.0.0.1/', pathname: '/', search: '', reload() {}},
  history: {replaceState() {}, pushState() {}},
  getComputedStyle: () => ({getPropertyValue: () => ''}),
  matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
};
vm.runInNewContext(bundle, ctx, {filename: 'static/src-bundle.js'});
const api = ctx.modeApi;
assert.ok(api, '沙盒注线出口未挂载');
const state = ctx.stateRef;

// 场景准备：codex 主审子做、全局作用域，清空 3 项顾问位偏好回到出厂默认。
state.engines = [{id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5.4', preset_models: []}];
state.engineAccounts = {codex: {active: 'main', items: [{id: 'main', name: '主账号'}]}};
state.gatewayBindings = {}; state.customProviders = []; state.exits = [];
state.nativeOrchestrator = null; state.threadSubagentOverrides = {};
state.activeThreadId = 'advisor-contract'; state.activeThread = null;
state.defaultSubagent = 'codex'; state.selectedEngine = 'codex';
state.selectedModel = 'gpt-5.4'; state.selectedEffort = 'high';
state.selectedAccountMode = 'auto'; state.selectedAccount = '';
state.permissionMode = 'delegate';
for (const key of ['advisor_enabled', 'advisor_harness', 'advisor_gate_limit']) delete state.uiPrefs[key];
Object.assign(state.uiPrefs, {default_subagent: 'codex', subagent_models: {codex: {model: 'gpt-5.4', effort: 'high', account: 'main'}}});
api.setModeMenu({tab: 'subagent', scope: 'global', rows: [], all: false, accountPickerOpen: false, openedBy: 'mode'});
api.bindModePopover();

const pop = node('modelPopover');
const click = dataset => {
  const fakeBtn = {dataset, closest: sel => (sel === 'button' ? fakeBtn : null)};
  pop.dispatch('click', {target: {closest: () => fakeBtn}});
};
const changeGate = value => pop.dispatch('change', {target: {dataset: {advisorGateInput: ''}, value}});
const ecoSlice = body => {
  const match = String(body).match(/<details class="mode-manual mode-eco-box"[\s\S]*?<\/details>/);
  assert.ok(match, 'eco-box 折叠区未渲染');
  return match[0];
};

// 1. 出厂默认：顾问位关、引擎随推荐、关口上限 3。
let opts = api.subagentOptions();
assert.equal(opts.advisor_enabled, false, 'advisor_enabled 默认应为 false');
assert.equal(opts.advisor_harness, '', 'advisor_harness 默认应为空串（随推荐）');
assert.equal(opts.advisor_gate_limit, 3, 'advisor_gate_limit 默认应为 3');

// 2. 默认渲染：顾问位开关在默认折叠的 eco-box 内且带说明，顾问位关闭时配置行不渲染。
api.renderModePopover();
let body = ctx.__modeBody;
assert.ok(!body.includes('mode-eco-box" open'), 'eco-box 应保持默认折叠态');
let eco = ecoSlice(body);
assert.ok(eco.includes('data-toggle-pref="advisor_enabled"') && eco.includes('高门槛顾问位'), 'eco-box 缺少顾问位开关');
assert.ok(eco.includes('3KB'), '开关缺少简报上限说明文案');
assert.ok(!body.includes('data-advisor-harness') && !body.includes('data-advisor-gate-input'), '顾问位关闭时不应渲染配置行');

// 3. 偏好生效与越界收敛：透传值与 clamp 语义（1~10、缺省 3）。
Object.assign(state.uiPrefs, {advisor_enabled: true, advisor_harness: 'codex', advisor_gate_limit: 99});
opts = api.subagentOptions();
assert.equal(opts.advisor_enabled, true, 'advisor_enabled 未透传开启态');
assert.equal(opts.advisor_gate_limit, 10, 'advisor_gate_limit 越界未收敛到 10');
state.uiPrefs.advisor_gate_limit = '7';
assert.equal(api.subagentOptions().advisor_gate_limit, 7, '字符串数字未归一化');
state.uiPrefs.advisor_gate_limit = 0;
assert.equal(api.subagentOptions().advisor_gate_limit, 1, '下溢未收敛到 1');
state.uiPrefs.advisor_gate_limit = null;
assert.equal(api.subagentOptions().advisor_gate_limit, 3, '空值未回落默认 3');
state.uiPrefs.advisor_gate_limit = 5;

// 4. 顾问位开启渲染：7 个引擎胶囊（含随推荐）+ 5h 关口数字项，全部落在 eco-box 内。
api.renderModePopover();
body = ctx.__modeBody;
eco = ecoSlice(body);
assert.equal((body.match(/data-advisor-harness=/g) || []).length, 7, '顾问引擎胶囊数量应为 7（含随推荐）');
for (const engine of ['claude', 'agy', 'codex', 'droid', 'pi', 'custom']) {
  assert.ok(eco.includes(`data-advisor-harness="${engine}"`), '缺少引擎胶囊 ' + engine);
}
assert.ok(eco.includes('data-advisor-harness="codex" aria-pressed="true"'), '当前顾问引擎未选中');
assert.ok(eco.includes('data-advisor-harness="" aria-pressed="false"'), '缺少「随推荐」空档胶囊');
assert.ok(eco.includes('data-advisor-gate-input value="5"'), '5h 关口数字项未回显当前值');
assert.ok(eco.includes('5h 关口上限'), '5h 关口数字项缺少标签');

// 5. 顾问位开关点击（真实 bindModePopover 处理器）：默认关闭语义翻转，配置行随开关显隐。
click({togglePref: 'advisor_enabled'});
assert.equal(state.uiPrefs.advisor_enabled, false, '顾问位开→点应关闭');
assert.ok(!ctx.__modeBody.includes('data-advisor-harness'), '顾问位关闭后配置行未隐藏');
click({togglePref: 'advisor_enabled'});
assert.equal(state.uiPrefs.advisor_enabled, true, '顾问位关→点应开启');
assert.ok(ctx.__modeBody.includes('data-advisor-harness'), '顾问位开启后配置行未重绘');

// 6. 顾问引擎胶囊点击：切换目标引擎；点「随推荐」清空为未指定。
click({advisorHarness: 'agy'});
assert.equal(state.uiPrefs.advisor_harness, 'agy', '胶囊点击未写入 advisor_harness');
assert.ok(ctx.__modeBody.includes('data-advisor-harness="agy" aria-pressed="true"'), '胶囊切换后选中态未重绘');
click({advisorHarness: ''});
assert.equal(state.uiPrefs.advisor_harness, '', '「随推荐」未清空引擎选择');

// 7. 5h 关口数字项输入：1~10 收敛，空值置 null 回落默认。
changeGate('7');
assert.equal(state.uiPrefs.advisor_gate_limit, 7, '关口输入 7 未保存');
changeGate('99');
assert.equal(state.uiPrefs.advisor_gate_limit, 10, '关口输入越界未收敛到 10');
changeGate('0');
assert.equal(state.uiPrefs.advisor_gate_limit, 1, '关口输入下溢未收敛到 1');
changeGate('');
assert.equal(state.uiPrefs.advisor_gate_limit, null, '关口空值未置 null 交后端删键');
assert.equal(api.subagentOptions().advisor_gate_limit, 3, '置 null 后未回落默认 3');

// 8. 恢复默认：3 项顾问位偏好同步重置，恢复后「恢复默认」按钮回到禁用态。
click({advisorHarness: 'codex'});
changeGate('8');
click({togglePref: 'advisor_enabled'});
click({runtimeReset: ''});
assert.equal(state.uiPrefs.advisor_enabled, false, '恢复默认未重置 advisor_enabled');
assert.equal(state.uiPrefs.advisor_harness, null, '恢复默认未清空 advisor_harness');
assert.equal(state.uiPrefs.advisor_gate_limit, null, '恢复默认未清空 advisor_gate_limit');
opts = api.subagentOptions();
assert.equal(opts.advisor_harness, '', '恢复默认后引擎应随推荐');
assert.equal(opts.advisor_gate_limit, 3, '恢复默认后关口上限应为 3');
assert.equal(opts.advisor_enabled, false, '恢复默认后顾问位应关闭');
assert.ok(node('uxToast').textContent.includes('恢复默认'), '恢复默认缺少轻提示');
assert.ok(ctx.__modeBody.includes('data-runtime-reset disabled'), '恢复默认按钮未回到禁用态');

// 9. 既有开关回归：原 toggle 分发与翻转语义不受影响。
click({togglePref: 'subagent_escalate_effort'});
assert.equal(state.uiPrefs.subagent_escalate_effort, false, '打回升档开关翻转语义被破坏');
click({togglePref: 'agy_native_orchestrator'});
assert.equal(state.uiPrefs.agy_native_orchestrator, false, 'AGY 原生编排开关翻转语义被破坏');
click({togglePref: 'agy_native_orchestrator'});
assert.equal(state.uiPrefs.agy_native_orchestrator, true, 'AGY 原生编排开关二次翻转失败');

console.log('高门槛顾问位契约通过：3 项偏好透传与默认值、eco-box 折叠收纳、'
  + '顾问引擎胶囊/5h 关口数字项点击与输入链路、恢复默认重置与既有开关回归');
