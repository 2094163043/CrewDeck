'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = name => fs.readFileSync(require.resolve('../static/' + name), 'utf8');
// 直接按构建清单从源码装配运行脚本，确保单测覆盖最新源码而不依赖尚未统一重建的 app.js。
const app = (() => {
  const build = fs.readFileSync(require.resolve('../scripts/build_app_js.mjs'), 'utf8');
  const block = /const modules\s*=\s*\[([\s\S]*?)\]\.map/.exec(build);
  if (!block) throw new Error('无法从 scripts/build_app_js.mjs 解析模块顺序');
  const modules = [...block[1].matchAll(/'([^']+)'/g)].map(match => match[1] + '.js');
  return "(() => {\n  'use strict';\n" + modules.map(file => read('src/' + file)).join('\n') + '\n})();\n';
})();
const index = read('index.html'), css = read('app.css');
const plain = v => JSON.parse(JSON.stringify(v));
// 远端额度折叠区与已由 88_motion_craft 增强为自定义下拉框的 gw-select 允许保留原生 select。
const withoutAllowedSelects = html => html
  .replace(/<details class="remote-quota-config" id="remoteQuotaDetails"[^>]*>[\s\S]*?<\/details>/g, '')
  .replace(/<select\b[^>]*class="[^"]*\bgw-select\b[^"]*"[\s\S]*?<\/select>/g, '');
new vm.Script(app);
const ids = Array.from(index.matchAll(/\sid\s*=\s*["']([^"']+)["']/gi), m => m[1]);
assert.equal(new Set(ids).size, ids.length);
assert.equal(css.split('{').length, css.split('}').length);
assert.doesNotMatch(index, /<select\b/i);
for (const file of ['css', 'js']) assert.match(index, new RegExp('/static/app\\.' + file + '\\?v=[0-9a-f]{10}'));

const nodes = {sheetOverlay:{hidden:false}, sheetTitle:{textContent:'用量与配额'}, sheetBody:{}, independentApiSection:{open:false}};
const copied = [];
const ctx = {navigator: {clipboard: {writeText: async text => { copied.push(text); }}}, window: {isSecureContext: true}, setTimeout() { return 0; }, clearTimeout() {}, document: {readyState: 'loading', documentElement: {getAttribute() { return null; }}, addEventListener() {}, getElementById(id) { return nodes[id]; }}, localStorage: {getItem() { return null; }}};
const calls = [], notices = [];
const p = {id: 'custom_gw', name: '测试<&>', models: ['m1'], default_model: 'm1', source: 'magpie', has_key: true};
const ordinary = {id: 'custom_other', name: '普通渠道', models: [], has_key: true};
const bindings = {pi: {acc: {provider_id: p.id, provider_name: p.name, name: '独立账号'}}};
const group = {active: 'acc', items: [{id: 'default', name: '默认账号'}, {id: 'acc', name: '独立账号'}, {id: 'native', name: '扩展账号'}]};
const user = {name: 'htw', balance: .002501, subscriptions: [{name: '套餐', windows: ['daily', 'weekly', 'monthly'].map(period => ({period, used: 6, limit: 5}))}]};
const gateways = {
  magpie: {ok: true, caller_keys: [{id: 'k', name: '业务', masked: '••••', off: true}], disabled: 1, enabled: 0, group_count: 2,
    model_count: 5, today: {cost:.002501, errors: 0, cache_tokens: 10, reasoning_tokens: 7}, imported_count: 1},
  sub2api: {ok: true, health: {normal: 3, ratelimit: 1, overload: 2, error: 0, rpm: 13}, groups: [
    {id: 'g', name: '分组一', platform: 'anthropic', status: 'active', rate_multiplier: 1.5},
    {id: 'o', name: '分组二', platform: 'openai'}], users: [user, {...user, name:'thirteenthhelen'}, {...user, name:'55ss'}], today: {cost:.002501, requests: 0}, imported_count: 2}
};
ctx.mockApi = async (path, opts) => {
  // 网关变更会触发用量快照后台刷新；本用例只校验网关请求序列，隔离该异步副作用。
  if (path.startsWith('/api/usage/summary')) return new Promise(() => {});
  calls.push({path, method: opts.method, body: opts.body && JSON.parse(opts.body)});
  if (path.startsWith('/api/gateways/discover')) return {...gateways, gateway_bindings: bindings};
  return {gateway_bindings: bindings, engine_accounts: {pi: group}, custom_providers: [p, ordinary], engines: [],
    warning: calls.at(-1).body?.source === 'magpie' ? '调用 Key 已停用' : ''};
};
ctx.notice = s => notices.push(s);
vm.runInNewContext(app.replace('  init();', [
  'apiFetch = mockApi; showToast = notice; syncControlsUI = () => {}; replaceEngines = rows => state.engines = rows;',
  'openSheet = (title,html) => globalThis.sheet = html;',
  'Object.assign(globalThis,{state,loadGatewayDiscover,revealIndependentApi,gatewayAction,submitGatewayForm,updateGatewayDraft,renderCustomProvidersPane,renderAccountRows,renderUsageSheetContent,setGatewayDetailOpen,redrawUsageView,loadCustomDraftFromId,resolveEffectiveExitInfo,exitDisplayName,exitDisplayShortName,defaultDirectExitId,renderExitNetworkCard,exitContent,renderCustomExitsPanel,renderGatewayDiscover,renderGatewayUsageCards,renderV2ModelApiContent,setGatewayDiscoverTab,copyGatewayEndpoint});'
].join('\n')), ctx);

const input = value => ({value});
const button = (gwAction, extra = {}) => ({dataset: {gwAction, ...extra}});
const form = (kind, elements) => ({dataset: {gwForm: kind}, elements, querySelector: () => elements.reuse_provider_id});
async function run() {
  // 默认关闭且没有已导入网关时，用量页与发现面板都必须彻底隐藏。
  assert.equal(ctx.state.uiPrefs.show_local_gateways, false);
  ctx.state.customProviders = [ordinary];
  ctx.state.usageTab = 'quotas';
  ctx.state.usageCache = {gateways: {...gateways,
    sub2api: {...gateways.sub2api, imported_count: 0}, magpie: {...gateways.magpie, imported_count: 0}}};
  let html = ctx.renderCustomProvidersPane();
  assert.doesNotMatch(html, /id="gatewayDiscoverCard"|本机网关对接|一键导入 Magpie|一键导入 Sub2API/);
  assert.match(html, /保存的 API Key 须挂载到 Codex、Claude Code、Factory Droid 或 Pi 后使用。/);
  assert.doesNotMatch(ctx.renderUsageSheetContent(), /本机网关与中转额度|Sub2API|Magpie/);

  // 关闭时展开凭据池不得触发后台网关探测。
  ctx.revealIndependentApi(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 0);
  assert.equal(nodes.independentApiSection.open, true);

  // 关闭发现入口但仅导入 Magpie 时，只渲染 Magpie 单卡并切换为单列布局。
  ctx.state.customProviders = [p];
  html = ctx.renderUsageSheetContent();
  assert.match(html, /<div class="gw-usage-grid is-single"><article class="gw-usage-card">/);
  assert.match(html, /<h5>Magpie<\/h5>/);
  assert.doesNotMatch(html, /<h5>Sub2API<\/h5>/);
  assert.equal((html.match(/class="gw-usage-card"/g) || []).length, 1);

  // 开启后继续执行原有网关发现、导入、挂载与双卡明细断言。
  ctx.state.uiPrefs.show_local_gateways = true;
  ctx.revealIndependentApi(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/gateways/discover');
  ctx.state.customProviders = [p, ordinary];
  await Promise.all([ctx.loadGatewayDiscover(), ctx.loadGatewayDiscover()]);
  await ctx.loadGatewayDiscover();
  assert.equal(calls.length, 1);
  await ctx.gatewayAction(button('discover'));
  assert.equal(calls.at(-1).path, '/api/gateways/discover?force=true');
  html = ctx.renderCustomProvidersPane();
  for (const label of ['本机网关对接', '一键导入 Magpie', '一键导入 Sub2API', '业务 · •••• · 已停用',
    '分组一 · anthropic · 1.5×', '127.0.0.1:8080/v1', 'api.example.com/v1', '复用已有渠道', '↻ 同步', '解绑']) assert.ok(html.includes(label), label);
  assert.match(html, /name="protocol" value="anthropic" checked/);
  assert.equal((html.match(/>挂给 CLI</g) || []).length, 2);
  // XSS 防护仍覆盖整页；远端额度折叠区按新交互允许原生下拉，其余区域继续禁止 select。
  assert.doesNotMatch(html, /测试<&>/);
  assert.doesNotMatch(withoutAllowedSelects(html), /<select\b/i);

  // Sub2API 健康摘要：限流/过载/异常为 0 时不渲染告警与页签徽标；大于 0 时高亮并汇总数量。
  assert.match(html, /class="gw-health-alert is-warn">限流 1</);
  assert.match(html, /class="gw-health-alert is-warn">过载 2</);
  assert.match(html, /class="gw-tab-badge"[^>]*>3</);
  const savedHealth = gateways.sub2api.health;
  gateways.sub2api.health = {normal: 0, ratelimit: 0, overload: 0, error: 0, rpm: 0};
  const cleanDiscover = ctx.renderGatewayDiscover();
  assert.doesNotMatch(cleanDiscover, /gw-health-alert|gw-tab-badge/);
  gateways.sub2api.health = {normal: 0, ratelimit: 0, overload: 0, error: 1, rpm: 0};
  const alertedDiscover = ctx.renderGatewayDiscover();
  assert.match(alertedDiscover, /class="gw-health-alert is-err">异常 1</);
  assert.match(alertedDiscover, /class="gw-tab-badge"[^>]*>1</);
  gateways.sub2api.health = savedHealth;

  // 页签切换只更新 aria-selected 与面板 hidden，不触发额外网络请求。
  const makeTab = tab => ({dataset: {gwTab: tab}, attrs: {}, tabIndex: 0,
    classList: {set: new Set(), toggle(name, on) { on ? this.set.add(name) : this.set.delete(name); }, remove(name) { this.set.delete(name); }},
    setAttribute(name, value) { this.attrs[name] = value; }});
  const tabButtons = {magpie: makeTab('magpie'), sub2api: makeTab('sub2api'), generic: makeTab('generic')};
  const tabPanels = Object.fromEntries(['magpie', 'sub2api', 'generic'].map(tab => [tab, {dataset: {gwPanel: tab}, hidden: tab !== 'magpie'}]));
  const discoverCard = {querySelector(sel) {
    const m = /^\[data-gw-panel="([^"]+)"\]$/.exec(sel);
    return m ? tabPanels[m[1]] || null : null;
  }, querySelectorAll(sel) {
    if (sel === '[data-gw-tab]') return Object.values(tabButtons);
    if (sel === '[data-gw-panel]') return Object.values(tabPanels);
    return [];
  }};
  nodes.gatewayDiscoverCard = discoverCard;
  const callsBeforeTabs = calls.length;
  for (const target of ['sub2api', 'generic', 'magpie']) {
    ctx.setGatewayDiscoverTab(target);
    for (const [key, btn] of Object.entries(tabButtons)) {
      assert.equal(btn.attrs['aria-selected'], String(key === target), '页签 aria-selected：' + key);
      assert.equal(btn.tabIndex, key === target ? 0 : -1);
      assert.equal(btn.classList.set.has('is-active'), key === target);
    }
    for (const [key, panel] of Object.entries(tabPanels)) assert.equal(panel.hidden, key !== target, '面板 hidden：' + key);
  }
  assert.equal(calls.length, callsBeforeTabs);
  delete nodes.gatewayDiscoverCard;

  // Magpie 切换公网入口：预览条与复制目标更新为公网地址，复制成功后切换按钮文案。
  const endpointUrl = {textContent: 'http://127.0.0.1:3425/v1', title: 'http://127.0.0.1:3425/v1', offsetWidth: 0,
    classList: {set: new Set(), add(name) { this.set.add(name); }, remove(name) { this.set.delete(name); }}};
  const copyBtn = {textContent: '复制', dataset: {gwCopyUrl: 'http://127.0.0.1:3425/v1'}, _gwCopyTimer: 0,
    classList: {set: new Set(), add(name) { this.set.add(name); }, remove(name) { this.set.delete(name); }}};
  const endpointBar = {dataset: {gwLocalUrl: 'http://127.0.0.1:3425/v1', gwPublicUrl: 'https://magpie.example.com/v1'},
    querySelector(sel) { return sel === '.gw-endpoint-url' ? endpointUrl : sel === '.gw-copy-btn' ? copyBtn : null; }};
  copyBtn.closest = sel => sel === '.gw-endpoint-bar' ? endpointBar : null;
  const magShareHint = {hidden: true};
  const magDraftForm = {dataset: {gwForm: 'magpie'}, elements: {endpoint_mode: input('public'), key_id: input('k'), protocol: input('openai')},
    querySelector: sel => sel === '[data-gw-endpoint-bar]' ? endpointBar : sel === '[data-gw-public-share-hint="magpie"]' ? magShareHint : null};
  ctx.updateGatewayDraft({form: magDraftForm, name: 'endpoint_mode'});
  assert.equal(ctx.state.gatewayMagpieDraft.endpoint_mode, 'public');
  assert.equal(magShareHint.hidden, false);
  assert.equal(endpointUrl.textContent, 'https://magpie.example.com/v1');
  assert.equal(endpointUrl.title, 'https://magpie.example.com/v1');
  assert.equal(copyBtn.dataset.gwCopyUrl, 'https://magpie.example.com/v1');
  assert.equal(copyBtn.textContent, '复制');
  await ctx.copyGatewayEndpoint(copyBtn);
  assert.deepEqual(copied, ['https://magpie.example.com/v1']);
  assert.equal(copyBtn.textContent, '已复制 ✓');
  assert.ok(copyBtn.classList.set.has('mc-copy-ok'));
  assert.match(ctx.renderGatewayDiscover(), /data-gw-public-url="https:\/\/magpie\.example\.com\/v1"/);
  magDraftForm.elements.endpoint_mode.value = 'local';
  ctx.updateGatewayDraft({form: magDraftForm, name: 'endpoint_mode'});
  assert.equal(magShareHint.hidden, true);
  magDraftForm.elements.endpoint_mode.value = 'public';
  ctx.updateGatewayDraft({form: magDraftForm, name: 'endpoint_mode'});

  // Magpie 本机地址优先展示后端发现的 local_url（含动态漂移端口），缺省回落 3425。
  const savedMagpie = ctx.state.gatewayDiscover.magpie;
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: {...savedMagpie, local_url: 'http://127.0.0.1:3499/v1'}};
  const dynamicHtml = ctx.renderGatewayDiscover();
  assert.match(dynamicHtml, /data-gw-local-url="http:\/\/127\.0\.0\.1:3499\/v1"/);
  assert.match(dynamicHtml, /http:\/\/127\.0\.0\.1:3499\/v1/);
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: {...savedMagpie, local_url: ''}};
  assert.match(ctx.renderGatewayDiscover(), /data-gw-local-url="http:\/\/127\.0\.0\.1:3425\/v1"/);
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: savedMagpie};

  // Magpie 未开启共享或隧道时：公网入口显示 403 提示，本机直连隐藏；两者均开启时不渲染提示。
  ctx.state.gatewayMagpieDraft.endpoint_mode = 'public';
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: {...savedMagpie, ok: true, lan: false, tunnels: true}};
  const lanOffPublic = ctx.renderGatewayDiscover();
  assert.match(lanOffPublic, /<p class="gw-notice" data-gw-public-share-hint="magpie">/);
  assert.match(lanOffPublic, /公网地址可能返回 403/);
  ctx.state.gatewayMagpieDraft.endpoint_mode = 'local';
  const lanOffLocal = ctx.renderGatewayDiscover();
  assert.match(lanOffLocal, /data-gw-public-share-hint="magpie"[^>]*hidden/);
  ctx.state.gatewayMagpieDraft.endpoint_mode = 'public';
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: {...savedMagpie, ok: true, lan: true, tunnels: false}};
  assert.match(ctx.renderGatewayDiscover(), /<p class="gw-notice" data-gw-public-share-hint="magpie">/);
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: {...savedMagpie, ok: true, lan: true, tunnels: true}};
  assert.doesNotMatch(ctx.renderGatewayDiscover(), /data-gw-public-share-hint/);
  ctx.state.gatewayDiscover = {...ctx.state.gatewayDiscover, magpie: savedMagpie};

  // 设置 V2 下本机网关发现区使用 v2-group 分组卡，不再嵌套 quota-card 外框。
  const v2Html = ctx.renderV2ModelApiContent();
  assert.match(v2Html, /<section id="gatewayDiscoverCard" class="v2-group gw-card gw-v2-section"/);
  assert.doesNotMatch(v2Html, /id="gatewayDiscoverCard"[^>]*quota-card/);

  const mag = form('magpie', {key_id: input('k'), protocol: input('openai-responses'), endpoint_mode: input('public')});
  await ctx.submitGatewayForm(mag);
  assert.deepEqual(plain(calls.at(-1)), {path: '/api/gateways/import', method: 'POST', body: {source: 'magpie', key_id: 'k', protocol: 'openai-responses', endpoint_mode: 'public'}});
  assert.match(ctx.renderCustomProvidersPane(), /role="status">调用 Key 已停用/);
  const fields = {group_id: input('o'), endpoint_mode: input('public'), protocol: input('anthropic'), key_source: input('reuse'),
    reuse_provider_id: input(p.id), api_key: input('仅供模拟')};
  const sub = form('sub2api', fields);
  ctx.updateGatewayDraft({form: sub, name: 'group_id'});
  assert.equal(fields.protocol.value, 'openai');
  await ctx.submitGatewayForm(sub);
  assert.deepEqual(plain(calls.at(-1).body), {source: 'sub2api', protocol: 'openai', group_id: 'o', endpoint_mode: 'public', reuse_provider_id: p.id});
  fields.key_source.value = 'new';
  await ctx.submitGatewayForm(sub);
  assert.equal(calls.at(-1).body.api_key, '仅供模拟');
  assert.ok(!Object.hasOwn(calls.at(-1).body, 'reuse_provider_id'));
  assert.doesNotMatch(JSON.stringify(ctx.state), /仅供模拟/);
  await ctx.gatewayAction(button('sync', {provider: p.id}));
  assert.equal(calls.at(-1).path, '/api/gateways/sync/' + p.id);
  await ctx.gatewayAction(button('bind', {provider: p.id}));
  html = ctx.renderCustomProvidersPane();
  for (const label of ['挂载目标', 'Codex', 'Factory Droid', 'Pi', '挂载后立即切换到此账号', '确认挂载']) assert.ok(html.includes(label), label);
  assert.equal(ctx.state.gatewayBindModal.activate, true);
  assert.match(html, /name="model" value="m1" checked/);
  assert.match(html, /name="activate" type="checkbox" checked/);
  assert.doesNotMatch(html, /<input name="model"/);
  assert.doesNotMatch(withoutAllowedSelects(html), /<select\b/i);
  await ctx.submitGatewayForm(form('bind', {engine: input('pi'), model: input('m1'), namedItem: () => input('独立账号'), activate: {checked: true}}));
  assert.deepEqual(plain(calls.at(-1).body), {provider_id: p.id, engine: 'pi', model: 'm1', name: '独立账号', activate: true});
  assert.ok(ctx.state.engineAccounts.pi && !ctx.state.gatewayBindModal);
  ctx.sheet=ctx.renderAccountRows('pi',group,'official');
  assert.match(ctx.sheet, /网关 · 测试&lt;&amp;&gt;/);
  assert.equal((ctx.sheet.match(/网关 · /g) || []).length, 1);
  assert.match(ctx.sheet, /data-gw-action="rebind"[^>]*data-engine="pi"[^>]*data-account="acc">换绑/);
  assert.match(ctx.sheet, /data-gw-action="unbind"[^>]*data-engine="pi"[^>]*data-account="acc">解绑/);
  assert.doesNotMatch(ctx.sheet, /data-account-action="remove"[^>]*data-account-id="acc"/);
  assert.match(ctx.sheet, /data-account-action="remove"[^>]*data-account-id="native"/);
  await ctx.gatewayAction(button('rebind', {provider: p.id, engine: 'pi', account: 'acc'}));
  assert.deepEqual(plain(ctx.state.gatewayBindModal), {mode: 'rebind', provider_id: p.id, from_engine: 'pi', from_account: 'acc',
    engine: 'codex', model: 'm1', name: '独立账号', activate: true});
  html = ctx.renderCustomProvidersPane();
  assert.match(html, /换绑目标 CLI/);
  assert.match(html, /name="engine" value="codex" checked/);
  assert.match(html, /name="model" value="m1" checked/);
  assert.match(html, /<input type="hidden" name="name" value="独立账号">/);
  assert.match(html, /name="activate" type="checkbox" checked/);
  assert.doesNotMatch(html, /<input name="model"/);
  nodes.accountPanel = {dataset: {engine: 'pi', mode: 'official'}, querySelector: () => ({innerHTML: ''})};
  await ctx.gatewayAction(button('rebind', {provider: p.id, engine: 'pi', account: 'acc'}));
  assert.match(ctx.renderAccountRows('pi', group, 'official'), /data-gw-form="bind"[\s\S]*确认换绑/);
  const rebindFields = {engine: input('codex'), model: input('m1'), activate: {checked: true},
    namedItem: name => name === 'name' ? input('独立账号') : null};
  await ctx.submitGatewayForm(form('bind', rebindFields));
  assert.equal(calls.at(-1).path, '/api/gateways/rebind-cli');
  assert.equal(calls.at(-1).method, 'POST');
  assert.deepEqual(plain(calls.at(-1).body), {from_engine: 'pi', from_account: 'acc', to_engine: 'codex', model: 'm1', name: '独立账号', activate: true});
  assert.equal(ctx.state.gatewayBindModal, null);
  delete nodes.accountPanel;
  await ctx.gatewayAction(button('unbind', {engine: 'pi', account: 'acc'}));
  assert.equal(calls.at(-1).path, '/api/gateways/bind-cli/pi/acc');
  assert.equal(calls.at(-1).method, 'DELETE');

  const official = {id: 'custom_openai_official', name: 'OpenAI 官方 API', has_key: true, models: ['gpt'], default_exit: 'home_att'};
  ctx.state.customProviders.push(official);
  ctx.loadCustomDraftFromId(official.id);
  html = ctx.renderCustomProvidersPane();
  assert.doesNotMatch(html, /id="officialKeyForm"/);
  assert.match(html, /data-gw-action="bind" data-provider="custom_openai_official">挂给 CLI/);
  assert.match(html, /data-del-custom="custom_openai_official">移除官方 Key/);
  assert.doesNotMatch(html, /data-use-custom|选模使用|data-draft-proto="codex"/);
  // 官方预设改为统一渠道表单：标题展示「编辑渠道：OpenAI 官方 API」，出口与模型数由独立控件承载。
  assert.match(html, /id="customProviderForm"[^>]*data-official="true"[\s\S]*编辑渠道：OpenAI 官方 API[\s\S]*data-provider-preset="openai_official"[\s\S]*value="https:\/\/api\.openai\.com\/v1" readonly/);
  assert.match(html, /class="mini-seg is-active" data-draft-exit="home_att"/);
  assert.match(html, /class="subtle-tag is-ok mono">1 模型/);
  assert.match(html, /name="bind_engine" value="codex" checked/);
  ctx.state.usageTab = 'quotas';
  ctx.state.usageCache = {};
  assert.doesNotMatch(ctx.renderUsageSheetContent(), /本机网关与中转额度/);
  ctx.state.usageCache.gateways = gateways;
  html = ctx.renderUsageSheetContent();
  for (const label of ['本机网关与中转额度', '网关与渠道配置', 'htw', '日额度', '周额度', '月额度', '实时 13 RPM', '已导入 2 个渠道', '已启用 0']) assert.ok(html.includes(label), label);
  assert.match(html, /<section class="gw-usage-section" aria-label="本机网关与中转额度">/);
  assert.equal((html.match(/class="gw-usage-card"/g) || []).length, 2);
  // 网关区与新增的「API 渠道余额与预算」区各自保留一个设置入口。
  assert.equal((html.match(/data-gw-action="settings">网关与渠道配置/g) || []).length, 1);
  assert.equal((html.match(/data-gw-action="settings">管理渠道/g) || []).length, 1);
  const section = {}, focus = [];
  nodes.sheetBody.querySelector = selector => {
    if (selector === '.gw-usage-section') return section;
    if (['[data-gw-detail-close]','[data-gw-detail-toggle]'].includes(selector))
      return {focus:()=>focus.push(selector), closest:()=>({scrollIntoView(){}})};
    return null;
  };
  assert.doesNotMatch(html, /gw-detail-fold|class="gw-detail-panel"/);
  assert.match(html, /data-gw-detail-toggle="magpie" aria-expanded="false">明细与密钥/);
  assert.equal((html.match(/title="精确金额：\$0\.002501">\$0\.0025</g) || []).length, 2 + gateways.sub2api.users.length);
  ctx.setGatewayDetailOpen(true);
  const checkOpen = markup => {
    assert.match(markup, /class="gw-usage-card is-editing"/);
    assert.match(markup, /aria-expanded="true">收起明细/);
    assert.match(markup, /<\/article><\/div><section class="gw-detail-panel"/);
    assert.match(markup, /<li><b>业务<\/b><code>••••<\/code><span>已停用/);
    for (const label of ['输入 Token','输出 Token','缓存 Token','推理 Token','错误数','调用密钥']) assert.ok(markup.includes(label));
    assert.doesNotMatch(markup, /<details[^>]*class="gw-|<article class="gw-usage-card[^]*?<details[^]*?<\/article>/);
  };
  assert.equal(ctx.state.gwDetailOpen, true);
  checkOpen(section.outerHTML);
  ctx.redrawUsageView();
  checkOpen(nodes.sheetBody.innerHTML);
  ctx.setGatewayDetailOpen(false);
  assert.equal(ctx.state.gwDetailOpen, false);
  assert.doesNotMatch(section.outerHTML, /<details|class="gw-detail-panel"|is-editing/);
  assert.deepEqual(focus, ['[data-gw-detail-close]','[data-gw-detail-toggle]']);
  assert.match(html, /<dt>Tokens<\/dt><dd>17<\/dd>/);
  assert.match(html, /class="gw-alert">限流 1/);
  assert.match(html, /class="gw-alert">过载 2/);
  assert.match(html, /<progress max="5" value="5"/);
  // 前端不再写死过滤 htw，后端返回的用户须全部正常渲染。
  assert.doesNotMatch(html, /NaN|undefined|127\.0\.0\.1|去导入|class="gw-block"|异常 0/);
  for (const label of ['htw', 'thirteenthhelen', '55ss']) assert.ok(html.includes(label), '用户未渲染：' + label);
  gateways.sub2api.health = {normal:0, ratelimit:0, overload:0, error:0, rpm:0};
  assert.doesNotMatch(ctx.renderUsageSheetContent(), /class="gw-alert"/);
  gateways.sub2api.health.error = 1;
  gateways.magpie.today.errors = 2;
  html = ctx.renderUsageSheetContent();
  assert.match(html, /class="gw-alert">异常 1/);
  assert.match(html, /class="gw-alert">错误 2/);
  // 显式配置或已导入的离线/部分可用网关仍保留告警语义。
  ctx.state.usageCache.gateways = {sub2api: {partial: true, configured: true}, magpie: {ok: false, configured: true}};
  html = ctx.renderUsageSheetContent();
  for (const label of ['离线', '部分可用', '实时 RPM —']) assert.ok(html.includes(label), label);
  ctx.setGatewayDetailOpen(true);
  assert.match(section.outerHTML, /暂无调用密钥/);
  ctx.setGatewayDetailOpen(false);
  ctx.state.usageCache.quotas = [{engine: 'codex', logged_in: true}, {engine: 'claude', logged_in: false}];
  html = ctx.renderUsageSheetContent();
  // 新工作台以主从骨架替代旧顶部双 Tab；未登录引擎收进左侧可折叠的「未登录服务」分组。
  assert.match(html, /data-usage-workbench/);
  assert.match(html, /data-usage-select="overview"/);
  assert.match(html, /class="usage-unauth-nav"/);
  assert.match(html, /未登录服务/);
  ctx.state.usageTab = 'analytics';
  assert.match(ctx.renderUsageSheetContent(), /usage-ranking-card/);

  // 开源默认场景：未部署或已移走的内置网关（ok=false 且未配置/未导入）自动隐藏，不再挂离线红点。
  ctx.state.customProviders = [ordinary];
  ctx.state.usageTab = 'quotas';
  const offlineBuiltins = {
    magpie: {ok: false, error: '面板请求失败或响应无效', imported_count: 0, configured: false},
    sub2api: {ok: false, error: '面板请求失败或响应无效', imported_count: 0, configured: false},
    generic: [],
  };
  ctx.state.gatewayDiscover = {...offlineBuiltins};
  ctx.state.gatewayDiscoverTab = 'magpie';
  const hiddenDiscover = ctx.renderGatewayDiscover();
  assert.doesNotMatch(hiddenDiscover, /gwTabMagpie|gwTabSub2api|data-gw-panel="magpie"|data-gw-panel="sub2api"/);
  assert.doesNotMatch(hiddenDiscover, /面板请求失败或响应无效|gw-dot is-warn|gw-status is-warn/);
  assert.match(hiddenDiscover, /<span class="gw-status is-idle">未发现<\/span>/);
  assert.match(hiddenDiscover, /未检测到本机网关/);
  assert.match(hiddenDiscover, /通用本机网关配置/);
  assert.match(hiddenDiscover, /插件配置/);
  assert.equal(ctx.renderGatewayUsageCards(offlineBuiltins), '');

  // 仅存在通用网关时只渲染并默认激活通用面板，整体状态仅按可见网关聚合为在线。
  const genericOnly = {...offlineBuiltins, generic: [
    {id: 'ollama', name: 'Ollama', url: 'http://127.0.0.1:11434/v1', protocol: 'openai', ok: true, model_count: 2, imported_count: 0}]};
  ctx.state.gatewayDiscover = genericOnly;
  ctx.state.gatewayDiscoverTab = 'magpie';
  const genericDiscover = ctx.renderGatewayDiscover();
  assert.equal(ctx.state.gatewayDiscoverTab, 'generic');
  assert.match(genericDiscover, /gwTabGeneric/);
  assert.match(genericDiscover, /class="gw-tab is-active"[^>]*id="gwTabGeneric"/);
  assert.doesNotMatch(genericDiscover, /gwTabMagpie|gwTabSub2api|data-gw-panel="magpie"|data-gw-panel="sub2api"/);
  assert.doesNotMatch(genericDiscover, /面板请求失败或响应无效|gw-dot is-warn|gw-status is-warn/);
  assert.match(genericDiscover, /<span class="gw-status is-online">在线<\/span>/);
  const genericPanelTag = /<div[^>]*data-gw-panel="generic"[^>]*>/.exec(genericDiscover)?.[0] || '';
  assert.ok(genericPanelTag && !/\bhidden\b/.test(genericPanelTag), '通用网关面板应默认激活');
  const genericUsage = ctx.renderGatewayUsageCards(genericOnly);
  assert.match(genericUsage, /<h5>Ollama<\/h5>/);
  assert.doesNotMatch(genericUsage, /<h5>Magpie<\/h5>|<h5>Sub2API<\/h5>/);

  // 已导入渠道或显式配置的离线 Magpie 在设置页与用量页都保留真实离线告警。
  const magImported = {...offlineBuiltins, magpie: {...offlineBuiltins.magpie, imported_count: 1}};
  ctx.state.gatewayDiscover = magImported;
  ctx.state.gatewayDiscoverTab = 'magpie';
  const magImportedDiscover = ctx.renderGatewayDiscover();
  assert.match(magImportedDiscover, /gwTabMagpie/);
  assert.match(magImportedDiscover, /面板请求失败或响应无效/);
  assert.match(magImportedDiscover, /gw-status is-warn">离线/);
  assert.doesNotMatch(magImportedDiscover, /gwTabSub2api/);
  assert.match(ctx.renderGatewayUsageCards(magImported), /<h5>Magpie<\/h5>[\s\S]*离线/);
  const magConfigured = {...offlineBuiltins, magpie: {...offlineBuiltins.magpie, configured: true}};
  ctx.state.gatewayDiscover = magConfigured;
  ctx.state.gatewayDiscoverTab = 'magpie';
  const magConfiguredDiscover = ctx.renderGatewayDiscover();
  assert.match(magConfiguredDiscover, /gwTabMagpie/);
  assert.match(magConfiguredDiscover, /gw-status is-warn">离线/);
  assert.match(ctx.renderGatewayUsageCards(magConfigured), /<h5>Magpie<\/h5>[\s\S]*离线/);

  // 页签切换找不到目标面板时回落到卡片中首个可见面板，不再硬编码 Magpie。
  const makeFallbackCard = panelNames => {
    const tabs = Object.fromEntries(panelNames.map(name => [name, makeTab(name)]));
    const panels = Object.fromEntries(panelNames.map(name => [name, {dataset: {gwPanel: name}, hidden: true}]));
    return {
      querySelector(sel) {
        const m = /^\[data-gw-panel="([^"]+)"\]$/.exec(sel);
        return m ? panels[m[1]] || null : null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-gw-tab]') return Object.values(tabs);
        if (sel === '[data-gw-panel]') return Object.values(panels);
        return [];
      },
    };
  };
  nodes.gatewayDiscoverCard = makeFallbackCard(['generic']);
  ctx.state.gatewayDiscoverTab = 'magpie';
  ctx.setGatewayDiscoverTab('magpie');
  assert.equal(ctx.state.gatewayDiscoverTab, 'generic');
  nodes.gatewayDiscoverCard = makeFallbackCard(['sub2api', 'generic']);
  ctx.state.gatewayDiscoverTab = 'magpie';
  ctx.setGatewayDiscoverTab('magpie');
  assert.equal(ctx.state.gatewayDiscoverTab, 'sub2api');
  delete nodes.gatewayDiscoverCard;
  ctx.state.gatewayDiscover = {...gateways};
  ctx.state.gatewayDiscoverTab = 'magpie';
  ctx.state.customProviders = [p, ordinary];

  console.log('网关发现与刷新、导入与凭据边界、同步及 CLI 挂载解绑、账号徽标、双网关配额及静态结构通过');
}
run().catch(err => { console.error(err); process.exitCode = 1; });
async function runExitChecks() {
  const exits = [
    { id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'auto', description: '默认走甲骨文新加坡直出，自建与国内渠道自动直连。' },
    { id: 'oracle_sg', name: '甲骨文新加坡直出', short_name: '新加坡直出', mode: 'direct',
      probe: { ok: true, ip: '203.0.113.10', loc: 'SG', latency_ms: 18 } },
    { id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', mode: 'socks5',
      probe: { ok: true, ip: '203.0.113.20', loc: 'US', latency_ms: 160 } },
    { id: 'vmrack_us', name: 'VMRACK L2 美国', short_name: 'VMRACK L2', mode: 'socks5',
      probe: { ok: false, error: '不可达' } },
    { id: 'jiaren_us', name: '家人云美国出口', short_name: '家人云出口', mode: 'socks5',
      probe: { ok: true, ip: '203.0.113.30', loc: 'US', latency_ms: 150 } },
  ];
  const npu = { id: 'custom_selfhost', name: '自建渠道', base_url: 'https://api.example.com/v1', default_exit: 'oracle_sg', models: ['m1'] };
  const external = { id: 'custom_ext', name: '外部渠道', base_url: 'https://api.example.com/v1', default_exit: 'home_att', models: ['m2'] };
  const official = { id: 'custom_openai_official', name: 'OpenAI 官方 API', base_url: 'https://api.openai.com/v1', default_exit: 'vmrack_us', models: ['gpt'] };
  ctx.state.exits = exits;
  ctx.state.customProviders = [npu, external, official];
  ctx.state.engines = [
    { id: 'agy', name: 'Antigravity', default_exit: 'oracle_sg', logged_in: true },
    { id: 'claude', name: 'Claude', default_exit: 'home_att', logged_in: true },
    { id: 'codex', name: 'Codex', default_exit: 'oracle_sg', logged_in: true },
    { id: 'custom_openai_official', name: 'OpenAI 官方 API', default_exit: 'vmrack_us', logged_in: true },
  ];
  ctx.state.engineAccounts = { codex: { active: 'acc', items: [
    { id: 'default', name: '默认账号' }, { id: 'acc', name: '自建账号' }, { id: 'ext', name: '外部账号' },
  ] } };
  ctx.state.gatewayBindings = { codex: {
    acc: { provider_id: 'custom_selfhost', base_url: 'https://api.example.com/v1', default_exit: 'oracle_sg', name: '自建账号' },
    ext: { provider_id: 'custom_ext', base_url: 'https://api.example.com/v1', default_exit: 'home_att', name: '外部账号' },
  } };
  ctx.state.localGateways = [];
  ctx.state.selectedEngine = 'codex';
  ctx.state.selectedExit = 'auto';
  ctx.state.selectedAccountMode = 'auto';
  ctx.state.selectedAccount = '';

  assert.equal(ctx.defaultDirectExitId(), 'oracle_sg');
  assert.equal(ctx.exitDisplayShortName(exits[3]), 'VMRACK L2');
  assert.equal(ctx.exitDisplayName(exits[0]), '智能分流');

  // auto 默认分流：普通工具跟随自身默认出口，OpenAI 官方 API 默认走 VMRACK L2。
  const agyAuto = ctx.resolveEffectiveExitInfo('agy', 'auto');
  assert.equal(agyAuto.id, 'oracle_sg');
  assert.equal(agyAuto.reason, '智能分流');
  assert.equal(agyAuto.isDirect, true);
  const claudeAuto = ctx.resolveEffectiveExitInfo('claude', 'auto');
  assert.equal(claudeAuto.id, 'home_att');
  assert.equal(claudeAuto.shortName, 'AT&T 家宽');
  assert.equal(claudeAuto.isDirect, false);
  const officialAuto = ctx.resolveEffectiveExitInfo('custom_openai_official', 'auto');
  assert.equal(officialAuto.id, 'vmrack_us');
  assert.equal(officialAuto.name, 'VMRACK L2 美国');

  // 渠道绑定：自建域名 api.example.com 在 auto 下自动直连，普通外部渠道跟随渠道默认出口。
  const selfHosted = ctx.resolveEffectiveExitInfo('codex', 'auto', 'acc');
  assert.equal(selfHosted.id, 'oracle_sg');
  assert.equal(selfHosted.reason, '跟随渠道默认');
  assert.equal(selfHosted.name, '甲骨文新加坡直出');
  assert.equal(selfHosted.isDirect, true);
  const externalBound = ctx.resolveEffectiveExitInfo('codex', 'auto', 'ext');
  assert.equal(externalBound.id, 'home_att');
  assert.equal(externalBound.reason, '跟随渠道默认');

  // 本对话临时指定具体出口时优先于自动分流。
  const specified = ctx.resolveEffectiveExitInfo('claude', 'vmrack_us');
  assert.equal(specified.id, 'vmrack_us');
  assert.equal(specified.reason, '本对话临时指定');
  assert.equal(specified.shortName, 'VMRACK L2');

  // 设置 -> 网络线路实况卡片：展示物理线路、探针状态与默认分流规则，不再重复临时出口按钮。
  const card = ctx.renderExitNetworkCard();
  for (const label of ['exitNetworkCard', '出口线路实况与默认分流规则', '物理线路', '默认分流规则',
    'network-route-stack', 'network-line-row', 'network-rule-row',
    '甲骨文新加坡直出', '新加坡直出', '203.0.113.10 · SG · 18 ms', '探测异常（不可达）',
    'Claude 官方', 'OpenAI 官方 API', 'Antigravity / WorkBuddy / 自建与国内渠道 / 思考翻译',
    '美国 AT&amp;T 家宽', 'VMRACK L2 美国', '自建渠道', '外部渠道']) {
    assert.ok(card.includes(label), '网络线路卡片缺少：' + label);
  }
  // 结构化分流规则：左侧源对象与右侧带状态点的目标出口胶囊逐行对应。
  assert.match(card, /<span class="network-rule-source">Claude 官方<\/span>[\s\S]*?<span class="network-exit-pill"[^>]*><span class="live-dot[^"]*" aria-hidden="true"><\/span><span>美国 AT&amp;T 家宽<\/span><\/span>/);
  assert.match(card, /<span class="network-rule-source">OpenAI 官方 API<\/span>[\s\S]*?<span class="network-exit-pill"[^>]*><span class="live-dot[^"]*" aria-hidden="true"><\/span><span>VMRACK L2 美国<\/span><\/span>/);
  assert.match(card, /<span class="network-rule-source">Antigravity \/ WorkBuddy \/ 自建与国内渠道 \/ 思考翻译<\/span>[\s\S]*?<span class="network-exit-pill"[^>]*><span class="live-dot[^"]*" aria-hidden="true"><\/span><span>甲骨文新加坡直出<\/span><\/span>/);
  assert.match(card, /<span class="network-rule-source">自建渠道<\/span>[\s\S]*?<span class="network-exit-pill"[^>]*><span class="live-dot[^"]*" aria-hidden="true"><\/span><span>甲骨文新加坡直出<\/span><\/span>/);
  assert.match(card, /<span class="network-rule-source">外部渠道<\/span>[\s\S]*?<span class="network-exit-pill"[^>]*><span class="live-dot[^"]*" aria-hidden="true"><\/span><span>美国 AT&amp;T 家宽<\/span><\/span>/);
  assert.match(card, /data-probe-state="err"/);
  assert.match(card, /data-probe-state="ok"/);
  assert.doesNotMatch(card, /data-set-exit|智能跟随引擎|引擎/);
  // 输入框旁的临时出口面板仍保留 data-set-exit 切换按钮，并按真实生效出口展示直连保护提示。
  const sheet = ctx.exitContent(false);
  assert.match(sheet, /data-set-exit="auto"/);
  assert.match(sheet, /data-set-exit="vmrack_us"/);
  assert.match(sheet, /当前为本机直连出网/);
  assert.doesNotMatch(sheet, /智能跟随引擎/);
  // 后端自动发现的 Magpie 动态本机端口也视为本机网关直连，避免误走出口代理。
  const savedDiscover = ctx.state.gatewayDiscover;
  const savedAccBinding = ctx.state.gatewayBindings.codex.acc;
  ctx.state.gatewayDiscover = {magpie: {local_url: 'http://127.0.0.1:3499/v1'}};
  ctx.state.gatewayBindings.codex.acc = {...savedAccBinding, source: 'magpie',
    base_url: 'http://127.0.0.1:3499/v1', default_exit: 'home_att'};
  const magpieDynamic = ctx.resolveEffectiveExitInfo('codex', 'auto', 'acc');
  assert.equal(magpieDynamic.id, 'oracle_sg');
  assert.equal(magpieDynamic.reason, '本机网关直连');
  ctx.state.gatewayDiscover = savedDiscover;
  ctx.state.gatewayBindings.codex.acc = savedAccBinding;
  console.log('出口解析（auto/渠道绑定/本对话指定）与设置网络线路实况卡片测试通过');
}
runExitChecks().catch(err => { console.error(err); process.exitCode = 1; });

