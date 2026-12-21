'use strict';
// 配额胶囊契约测试：纯逻辑 / DOM 沙箱 + 真实 Chromium 390px 布局，无后端依赖。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const rootDir = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(rootDir, 'static/src/89_composer_quota.js'), 'utf8');
const html = fs.readFileSync(path.join(rootDir, 'static/index.html'), 'utf8');
const css = fs.readFileSync(path.join(rootDir, 'static/app.css'), 'utf8');
const build = fs.readFileSync(path.join(rootDir, 'scripts/build_app_js.mjs'), 'utf8');
const hours = n => Date.now() + n * 3600000;
const win = (label, window, used_pct, hoursLeft) => ({ label, window, used_pct, reset_at_iso: new Date(hours(hoursLeft)).toISOString() });

function harness(state = {}, options = {}) {
  const nodes = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let tid = 0;
  function node(id) {
    if (nodes.has(id)) return nodes.get(id);
    const classes = new Set();
    const el = {
      id, hidden: true, style: {}, dataset: {}, events: {}, innerHTML: '', textContent: '', title: '',
      childElementCount: 0, offsetWidth: id === 'quotaPopover' ? (options.popWidth ?? 340) : 340, offsetHeight: 300,
      classList: { add: (...xs) => xs.forEach(x => classes.add(x)), remove: (...xs) => xs.forEach(x => classes.delete(x)), contains: x => classes.has(x) },
      addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
      removeEventListener(type, fn) { this.events[type] = (this.events[type] || []).filter(x => x !== fn); },
      setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; },
      getBoundingClientRect() { return options.rect || { left: 280, right: 390, top: 740, bottom: 774, width: 110, height: 34 }; },
      contains() { return false; }, focus() { this.focused = true; }, dispatchEvent() {},
    };
    nodes.set(id, el);
    return el;
  }
  for (const id of ['quotaChipBtn', 'quotaPopover', 'quotaChipText', 'quotaChipReset', 'quotaBatteryFill']) node(id).hidden = false;
  const document = {
    readyState: 'complete', hidden: false, body: node('body'), events: {},
    getElementById: node,
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
    removeEventListener(type, fn) { this.events[type] = (this.events[type] || []).filter(x => x !== fn); },
    dispatchEvent() {},
  };
  const sandbox = {
    state, document, navigator: {}, innerWidth: options.innerWidth ?? 390, innerHeight: options.innerHeight ?? 844, console,
    setTimeout(fn) { const id = ++tid; timeouts.set(id, fn); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn) { const id = ++tid; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    matchMedia: () => ({ matches: options.mobile ?? true }),
    fetch: async () => ({ ok: false }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: '89_composer_quota.js' });
  return { api: sandbox.CrewDeckComposerQuota, sandbox, nodes, intervals, timeouts, document };
}

async function run() {
  // 静态契约：正式名称、内部 id、模块注册、设计红线。
  assert.match(html, /data-pc-eng="agy">Antigravity<\/button>/);
  assert.match(html, /data-pty-login="agy">登 Antigravity<\/button>/);
  assert.match(html, /id="modelChipLabel">Antigravity<\/span>/);
  assert.match(html, /id="quotaChipBtn"[\s\S]*?class="quota-battery"[\s\S]*?id="quotaBatteryFill"/);
  assert.match(html, /id="quotaPopover" role="dialog"[^>]*hidden/);
  assert.match(build, /'89_composer_enhancements', '89_composer_quota', '89_extensions_hub'/);
  assert.doesNotMatch(css.slice(css.indexOf('/* 输入框配额胶囊')), /backdrop-filter|transition\s*:\s*all/);
  assert.match(css, /tabular-nums/);
  assert.match(css, /#quotaPopover \{[^}]*max-width: calc\(100vw - 24px\)/);
  assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?#quotaChipBtn \.quota-chip-win \{ display: none/);
  assert.match(css, /@media \(hover: hover\) and \(pointer: fine\)/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /#quotaPopover\.is-closing \{ pointer-events: none/);
  assert.doesNotMatch(source, /const ENGINES\s*=|ENGINES\.includes/);
  assert.doesNotMatch(source, /engine\s*===\s*['"]agy['"]|startsWith\(['"]workbuddy['"]\)/);
  for (const field of ['composer_quota_supported', 'quota_display_mode', 'quota_model_group_mode', 'supports_remote_balance']) assert.match(source, new RegExp(field));
  console.log('通过：静态结构 / 正式名称 / 样式红线 / 能力驱动契约');

  const engines = ['codex', 'agy', 'claude', 'droid', 'kimi', 'glm', 'workbuddy', 'workbuddy_intl', 'muse'];
  const quotas = engines.map(engine => ({ engine, logged_in: true, windows: [win('5 小时窗口', '5h', 22, 2.25), win('7 天周限额', 'weekly', 40, 48)] }));
  const h = harness({ selectedEngine: 'codex', selectedModel: 'gpt-5', usageCache: { quotas } });
  assert.equal(h.api.installed, true);
  assert.equal(h.nodes.get('quotaChipBtn').hidden, false);
  for (const engine of engines) {
    h.sandbox.state.selectedEngine = engine;
    h.sandbox.state.selectedModel = engine === 'agy' ? 'gemini-3-pro' : 'gpt-5';
    h.api.render();
    assert.equal(h.nodes.get('quotaChipBtn').hidden, false, engine);
    assert.equal(h.api.current.engine, engine);
    assert.match(h.nodes.get('quotaChipText').textContent, /^78%$/);
    assert.equal(h.nodes.get('quotaChipReset').textContent, '');
    assert.match(h.nodes.get('quotaChipBtn').title, /5 小时窗口/);
    assert.match(h.nodes.get('quotaChipBtn').title, /2h ?15m/);
  }
  for (const engine of ['openclaw', 'pi', 'deepseek', 'custom_my_provider']) {
    h.sandbox.state.selectedEngine = engine;
    h.api.render();
    assert.equal(h.nodes.get('quotaChipBtn').hidden, true, engine);
    assert.equal(h.nodes.get('quotaPopover').hidden, true);
  }
  h.sandbox.state.selectedEngine = 'codex';
  for (const session of [
    { id: 1, provider_id: 'my-channel' },
    { id: 1, gateway_provider_id: 'my-channel' },
    { id: 1, provider: { id: 'my-channel' } },
    { engine: 'codex', provider_id: 'my-channel' },
  ]) {
    h.sandbox.state.activeThread = session;
    h.api.render();
    assert.equal(h.nodes.get('quotaChipBtn').hidden, false, '原生引擎 + provider_id 网关绑定必须保留胶囊');
    assert.equal(h.api.current.custom, false);
  }
  for (const session of [
    { id: 1, engine: 'custom_my_provider', provider_id: 'my-channel' },
    { id: 1, is_custom: true },
    { id: 1, provider: { type: 'custom' } },
  ]) {
    h.sandbox.state.activeThread = session;
    h.api.open();
    h.api.render();
    assert.equal(h.nodes.get('quotaChipBtn').hidden, true, '显式自定义渠道会话必须隐藏');
    assert.equal(h.nodes.get('quotaPopover').hidden, true, '自定义渠道会话必须立即关闭浮层');
  }
  h.sandbox.state.activeThread = null;
  h.api.render();
  h.api.open();
  assert.equal(h.nodes.get('quotaPopover').hidden, false);
  h.sandbox.state.selectedProviderId = 'my-channel';
  h.api.render();
  assert.equal(h.nodes.get('quotaChipBtn').hidden, false, '原生引擎的全局渠道绑定不应被当成自定义引擎');
  h.sandbox.state.selectedCustomProviderId = 'my-channel';
  h.api.render();
  assert.equal(h.nodes.get('quotaChipBtn').hidden, true, '显式全局自定义渠道必须隐藏');
  assert.equal(h.nodes.get('quotaPopover').hidden, true, '全局自定义渠道必须立即关闭浮层');
  delete h.sandbox.state.selectedProviderId;
  delete h.sandbox.state.selectedCustomProviderId;
  h.api.render();
  assert.equal(h.nodes.get('quotaChipBtn').hidden, false);
  console.log('通过：旧引擎兜底 / 无余额隐藏 / 原生网关绑定与纯自定义渠道区分');

  // 能力元数据优先于兜底表，新引擎无需修改前端白名单。
  const futureWindows = [win('Gemini · 5h', '5h', 20, 2), win('Claude · 5h', '5h', 40, 2)];
  const future = harness({ selectedEngine: 'future_engine', selectedModel: 'gemini-3-pro',
    engineMeta: { future_engine: { display_label: 'Future Engine', composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'agy_family', supports_remote_balance: true } },
    usageCache: { quotas: [{ engine: 'future_engine', windows: futureWindows }] } });
  assert.equal(future.api.current.visible, true);
  assert.equal(future.api.current.capabilities.display_label, 'Future Engine');
  assert.equal(future.api.current.capabilities.supports_remote_balance, true);
  assert.equal(future.api.current.windows.length, 1, 'agy_family 能力应按元数据应用于任意引擎');
  future.api.open();
  assert.match(future.nodes.get('quotaPopover').innerHTML, /Future Engine/);
  future.sandbox.state.engineMeta.future_engine.composer_quota_supported = false;
  future.sandbox.state.bootstrap = { engine_ui_meta: { future_engine: { composer_quota_supported: true, quota_display_mode: 'windows' } } };
  future.api.render();
  assert.equal(future.api.current.visible, false, 'engineMeta 的显式 false 应覆盖 bootstrap 与兜底');
  delete future.sandbox.state.engineMeta;
  future.api.render();
  assert.equal(future.api.current.visible, true, 'bootstrap.engine_ui_meta 应能启用新引擎');
  const objectMeta = harness({ selectedEngine: 'object_engine', engines: [{ id: 'object_engine', ui_capabilities: { composer_quota_supported: true, quota_display_mode: 'windows', quota_model_group_mode: 'none', supports_remote_balance: false } }],
    usageCache: { quotas: [{ engine: 'object_engine', windows: [win('5h', '5h', 10, 1)] }] } });
  assert.equal(objectMeta.api.current.visible, true, 'engine 对象能力应作为元数据来源');
  assert.equal(objectMeta.api.current.capabilities.supports_remote_balance, false);
  const creditEngine = harness({ selectedEngine: 'future_credits', engineMeta: { future_credits: { composer_quota_supported: true, quota_display_mode: 'credits' } },
    usageCache: { quotas: [{ engine: 'future_credits', credits_total: 750, credits_capacity: 1000 }] } });
  assert.equal(creditEngine.api.current.windows[0].kind, 'credits');
  assert.equal(creditEngine.nodes.get('quotaChipText').textContent, '75%');
  assert.match(creditEngine.api.popoverHtml(creditEngine.api.current), /750 积分/);
  console.log('通过：engineMeta / bootstrap / engine 对象能力优先级 / 新引擎积分与模型组');

  // 正常态只保留精简整数百分比短胶囊（如「78%」），周期前缀与重置倒计时留在 title / popover。
  const desktop = harness({ selectedEngine: 'codex', selectedModel: 'gpt-5', usageCache: { quotas } }, { mobile: false, innerWidth: 1440 });
  desktop.api.render();
  assert.equal(desktop.nodes.get('quotaChipText').textContent, '78%');
  // 新增电池电芯：78% 余量对应电芯宽度大于 8，并在胶囊上标记 data-battery-pct。
  assert.ok(Number(desktop.nodes.get('quotaBatteryFill').width) > 8, `78% 电芯宽度应大于 8：${desktop.nodes.get('quotaBatteryFill').width}`);
  assert.equal(desktop.nodes.get('quotaChipBtn')['data-battery-pct'], '78');
  assert.equal(desktop.nodes.get('quotaChipReset').textContent, '');
  const chipCases = [
    ['Gemini 3 Pro · 5 小时窗口', '5h'], ['Gemini 3 Pro · 5h', '5h'],
    ['Gemini 3 Pro · 7 天周限额', 'weekly'], ['Gemini 3 Pro · 7d', 'weekly'],
    ['Gemini 3 Pro · 月限额', 'month'], ['Gemini 3 Pro · 日限额', 'daily'],
    ['Gemini 3 Pro', 'custom'],
  ];
  for (const [label, window] of chipCases) {
    const copy = desktop.api.chipCopy({ ...desktop.api.current, primary: { label, window, used_pct: 24, remaining_pct: 76, reset_at_iso: new Date(hours(2.25)).toISOString() } });
    assert.equal(copy.period, '', label);
    assert.equal(copy.reset, '', label);
    assert.equal(copy.text, '76%', label);
    assert.doesNotMatch(copy.text, /Gemini|Claude|GPT|5\s*小时|7\s*天|5h|2h15m/, label);
    assert.match(copy.title, /Gemini 3 Pro/, `${label} 的完整信息应留在 title`);
    assert.match(copy.title, /2h ?15m|重置/, `${label} 的倒计时应留在 title`);
  }
  assert.equal(desktop.api.chipText(desktop.api.chipCopy(desktop.api.current)), '78%');
  desktop.api.open();
  const desktopPopover = desktop.nodes.get('quotaPopover').innerHTML;
  assert.ok(desktopPopover.includes('5 小时窗口') && desktopPopover.includes('7 天周限额'));
  assert.match(desktopPopover, /2h ?15m/);
  // 0% 余量时电芯收起为 0，data-battery-pct 标记为 0。
  const zeroPct = harness({ selectedEngine: 'codex', usageCache: { quotas: [{ engine: 'codex', windows: [win('5 小时窗口', '5h', 100, 2)] }] } });
  zeroPct.api.render();
  assert.equal(zeroPct.nodes.get('quotaChipText').textContent, '0%');
  assert.equal(zeroPct.nodes.get('quotaBatteryFill').width, '0');
  assert.equal(zeroPct.nodes.get('quotaChipBtn')['data-battery-pct'], '0');
  console.log('通过：胶囊精简百分比短文案 / 电池电芯宽度 / 无周期前缀与重置尾巴 / 完整 title 与 popover');

  // 浮层定位：手机居中，桌面与平板夹紧，所有视口保留至少 12px 安全边距。
  for (const vw of [320, 390, 640, 641, 768, 1440]) {
    const positioned = harness({ selectedEngine: 'codex', usageCache: { quotas } }, {
      mobile: vw <= 640, innerWidth: vw, popWidth: 340,
      rect: { left: vw - 110, right: vw, top: 0, bottom: 34, width: 110, height: 34 },
    });
    positioned.api.render();
    positioned.api.open();
    const style = positioned.nodes.get('quotaPopover').style;
    const left = Number.parseFloat(style.left), top = Number.parseFloat(style.top), width = Number.parseFloat(style.width);
    assert.ok(left >= 12 && left + width <= vw - 12 && top >= 12, `${vw}px: ${JSON.stringify(style)}`);
    assert.equal(style.maxWidth, 'calc(100vw - 24px)');
    if (vw <= 640) assert.ok(Math.abs(left - Math.max(12, Math.round((vw - width) / 2))) <= 1, `${vw}px 应水平居中`);
    else assert.equal(left, vw - width - 12, `${vw}px 应夹紧到右侧安全边距`);
  }
  console.log('通过：浮层 12px 安全边距 / <=640px 水平居中 / 桌面平板夹紧');

  // AGY 按当前模型匹配模型组；未知模型保留全窗口，固定账号命中对应卡片。
  const agy = { engine: 'agy', active_account_id: 'main', accounts_quotas: [
    { account_id: 'main', account_label: '主号', windows: [win('Gemini 3 Pro · 5 小时窗口', '5h', 22, 2), win('Gemini 3 Pro · 7 天周限额', 'weekly', 10, 72), win('Claude · 5 小时窗口', '5h', 60, 3), win('GPT · 5 小时窗口', '5h', 70, 4)] },
    { account_id: 'second', account_label: '副号', windows: [win('Gemini · 5 小时窗口', '5h', 50, 1)] },
  ] };
  const mixed = harness({ selectedEngine: 'agy', selectedModel: 'gemini-3-pro-high', usageCache: { quotas: [agy] } });
  assert.equal(mixed.api.current.windows.length, 2, '主账号首次渲染应过滤为 Gemini 模型组');
  assert.ok(mixed.api.current.windows.every(win => /Gemini/.test(win.label)));
  mixed.api.open();
  assert.equal(mixed.api.current.windows[0].label, 'Gemini 3 Pro · 5 小时窗口');
  assert.equal(mixed.api.current.windows[1].label, 'Gemini 3 Pro · 7 天周限额');
  const titledHtml = mixed.nodes.get('quotaPopover').innerHTML;
  assert.ok(titledHtml.includes('Gemini 3 Pro · 5 小时窗口'));
  assert.ok(titledHtml.includes('Gemini 3 Pro · 7 天周限额'));
  assert.doesNotMatch(titledHtml, /5\s*小时窗口\s*[·•]\s*5\s*小时/);
  assert.doesNotMatch(titledHtml, /7\s*天周限额\s*[·•]\s*周额度/);
  const rawNormalized = mixed.api.normalizeWindows([
    { label: 'Gemini 3 Pro · 5h', window: '5h' }, { label: 'Gemini 3 Pro · weekly', window: 'weekly' },
  ], 'agy_family');
  assert.deepEqual(rawNormalized.map(row => row.label), ['Gemini 3 Pro · 5 小时', 'Gemini 3 Pro · 周额度']);
  assert.match(mixed.nodes.get('quotaPopover').innerHTML, /Gemini/);
  assert.doesNotMatch(mixed.nodes.get('quotaPopover').innerHTML, /Claude|GPT/);
  mixed.sandbox.state.selectedModel = 'claude-opus-4';
  mixed.api.render();
  assert.equal(mixed.api.current.windows.length, 2, '切换 Claude 应立即过滤为 Claude/GPT 模型组');
  assert.ok(mixed.api.current.windows.every(win => /Claude|GPT/.test(win.label)));
  assert.doesNotMatch(mixed.nodes.get('quotaPopover').innerHTML, /Gemini/);
  assert.equal(mixed.api.current.group, 'claude');
  mixed.sandbox.state.selectedModel = 'unknown-model';
  mixed.api.render();
  assert.equal(mixed.api.current.windows.length, 4, '未知模型应保留全部窗口');

  const a = harness({ selectedEngine: 'agy', selectedModel: 'gemini-3-pro-high', selectedAccountMode: 'fixed', selectedAccount: 'second', usageCache: { quotas: [agy] } });
  assert.equal(a.api.current.account, 'second');
  assert.equal(a.api.current.windows.length, 1);
  assert.match(a.api.current.windows[0].label, /Gemini/);
  assert.match(a.api.chipCopy(a.api.current).text, /^50%$/);
  a.api.open();
  assert.match(a.nodes.get('quotaPopover').innerHTML, /Antigravity/);
  assert.match(a.nodes.get('quotaPopover').innerHTML, /副号/);
  assert.doesNotMatch(a.nodes.get('quotaPopover').innerHTML, /Claude · 5/);
  a.sandbox.state.selectedModel = 'claude-opus-4';
  a.api.render();
  assert.equal(a.api.current.windows.length, 0, '副号无 Claude 模型组快照时应保留空窗口');
  a.sandbox.state.selectedAccountMode = '';
  a.sandbox.state.selectedAccount = '';
  a.sandbox.state.selectedModel = 'gemini-3-pro';
  a.api.render();
  assert.equal(a.api.current.accountName, '主号');
  a.sandbox.state.usageCache.quotas = [];
  a.api.render();
  assert.equal(a.api.chipCopy(a.api.current).text, '查配额');
  // 空态查配额时电芯宽度归零且不携带有效电量标记。
  assert.equal(a.nodes.get('quotaBatteryFill').width, '0');
  assert.equal(a.nodes.get('quotaChipBtn')['data-battery-pct'], '');
  a.api.open();
  assert.match(a.nodes.get('quotaPopover').innerHTML, /查询配额/);
  console.log('通过：Antigravity 模型组 / 多账号匹配 / 无快照探测引导');

  // WorkBuddy 积分余额与到期、国际站周期额度。
  const wb = { engine: 'workbuddy', credits_total: 750, credits_capacity: 1000, credit_expiries: [{ remain: 100, expires_at_iso: new Date(hours(12)).toISOString() }] };
  const w = harness({ selectedEngine: 'workbuddy', usageCache: { quotas: [wb] } });
  assert.equal(w.api.current.windows[0].kind, 'credits');
  assert.equal(w.api.current.primary.remaining_pct, 75);
  assert.match(w.api.popoverHtml(w.api.current), /750 积分/);
  assert.match(w.api.popoverHtml(w.api.current), /最近到期：东八区/);
  const intl = { engine: 'workbuddy_intl', display_mode: 'free_quota', limit_total: 100, limit_used: 85, reset_at_iso: new Date(hours(10)).toISOString() };
  w.sandbox.state.selectedEngine = 'workbuddy_intl';
  w.sandbox.state.usageCache.quotas = [intl];
  w.api.render();
  assert.equal(w.api.current.windows[0].kind, 'free_quota');
  assert.match(w.api.chipCopy(w.api.current).text, /^15%$/);
  assert.equal(w.api.chipCopy(w.api.current).tone, 'is-warn');
  console.log('通过：WorkBuddy 积分 + 到期 / free_quota 周期重置');

  // 原生引擎绑定渠道：Pi · STEP / DeepSeek 余额胶囊、详情与手动刷新。
  const updatedAt = Math.floor((Date.now() - 60000) / 1000);
  const stepLive = { ok: true, total: 5000, used: 4634.95, remaining: 365.05, used_pct: 92.699, remaining_pct: 7.301,
    currency: 'CNY', used_text: '¥4,634.95', total_text: '¥5,000', remaining_text: '¥365.05', updated_at: updatedAt };
  const piState = { selectedEngine: 'pi', activeThread: { id: 1, preferred_engine: 'pi', provider_id: 'custom_step' },
    bootstrap: { engine_ui_meta: { pi: { display_label: 'Pi', composer_quota_supported: true, quota_display_mode: 'remote_balance', quota_model_group_mode: 'none', supports_remote_balance: true } } },
    engineAccounts: { pi: { active: 'step' } },
    usageCache: { quotas: [{ engine: 'pi', provider_id: 'custom_step', accounts_quotas: [{ account_id: 'step', account_label: 'STEP', is_active: true,
      gateway_binding: { provider_id: 'custom_step', provider_name: 'STEP' }, remote_quota: stepLive }] }],
      custom_providers: [{ id: 'custom_step', name: 'STEP' }] } };
  const pi = harness(piState);
  assert.equal(pi.api.current.visible, true);
  assert.equal(pi.api.current.custom, false, 'Pi + provider_id 不是纯自定义渠道');
  assert.equal(pi.nodes.get('quotaChipText').textContent, '余 ¥365.05');
  assert.match(pi.nodes.get('quotaChipBtn').title, /STEP[\s\S]*总额：¥5,000[\s\S]*已用：¥4,634.95/);
  pi.api.open();
  const stepHtml = pi.nodes.get('quotaPopover').innerHTML;
  assert.match(stepHtml, /渠道余额/);
  assert.match(stepHtml, /总额 ¥5,000/);
  assert.match(stepHtml, /已用 ¥4,634\.95/);
  assert.match(stepHtml, /剩余 ¥365\.05/);
  assert.match(stepHtml, /更新时间 东八区 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.match(stepHtml, /刷新余额/);
  let remoteRefresh = null;
  pi.sandbox.fetch = async (url, opts) => {
    remoteRefresh = { url, opts };
    return { ok: true, json: async () => ({ remote_quota: { ...stepLive, remaining: 400, remaining_text: '¥400', updated_at: updatedAt + 60 } }) };
  };
  await pi.api.refresh();
  assert.equal(remoteRefresh.url, '/api/custom-providers/test-remote-quota');
  assert.deepEqual(JSON.parse(remoteRefresh.opts.body), { provider_id: 'custom_step' });
  assert.equal(pi.nodes.get('quotaChipText').textContent, '余 ¥400');
  assert.equal(pi.sandbox.state.providerQuotaLive.custom_step.remaining, 400);

  const deepseek = harness({ selectedEngine: 'deepseek', bootstrap: { engine_ui_meta: { deepseek: { composer_quota_supported: true, quota_display_mode: 'remote_balance', supports_remote_balance: true } } },
    engineAccounts: { deepseek: { active: 'main' } }, gatewayBindings: { deepseek: { main: { provider_id: 'custom_ds' } } },
    providerQuotaLive: { custom_ds: { ok: true, remaining: 12.5, currency: 'USD', updated_at: updatedAt } },
    usageCache: { quotas: [{ engine: 'deepseek', accounts_quotas: [{ account_id: 'main', account_label: 'DeepSeek 主号', is_active: true,
      gateway_binding: { provider_id: 'custom_ds' } }] }] } });
  assert.equal(deepseek.api.current.visible, true);
  assert.equal(deepseek.nodes.get('quotaChipText').textContent, '余 $12.5');
  deepseek.api.open();
  assert.match(deepseek.nodes.get('quotaPopover').innerHTML, /USD[\s\S]*剩余 \$12\.5/);

  for (const remote_quota of [undefined, {}, { ok: false, error: 'offline' }]) {
    const hidden = harness({ selectedEngine: 'pi', bootstrap: { engine_ui_meta: { pi: { composer_quota_supported: true, quota_display_mode: 'remote_balance', supports_remote_balance: true } } },
      usageCache: { quotas: [{ engine: 'pi', windows: [win('旧窗口', '5h', 10, 1)], ...(remote_quota === undefined ? {} : { remote_quota }) }] } });
    hidden.api.render();
    assert.equal(hidden.nodes.get('quotaChipBtn').hidden, true, '未绑定渠道或余额不可用时不显示空胶囊');
    assert.equal(hidden.nodes.get('quotaPopover').hidden, true);
  }
  const nativeBalance = harness({ selectedEngine: 'codex', selectedModel: 'gpt-5', activeThread: { id: 1, provider_id: 'custom_step' },
    usageCache: { quotas: [{ engine: 'codex', windows: [win('5h', '5h', 22, 2)], remote_quota: stepLive }] } });
  assert.equal(nativeBalance.nodes.get('quotaChipText').textContent, '余 ¥365.05', '账号卡携带远端余额时优先于窗口百分比');
  const unlimited = harness({ selectedEngine: 'pi', usageCache: { quotas: [{ engine: 'pi', remote_quota: { ok: true, unlimited: true, used_text: '¥20', currency: 'CNY' } }] } });
  assert.equal(unlimited.nodes.get('quotaChipText').textContent, '不限额');
  console.log('通过：Pi · STEP / DeepSeek 绑定余额 / 详情与刷新 / 未绑定隐藏 / 不限额');

  // 429 优先；东八区时间、倒计时、title 完整信息。
  const c = harness({ selectedEngine: 'codex', usageCache: { quotas: [{ engine: 'codex', windows: [win('5h', '5h', 22, 2)] }], active_cooldowns: [{ engine: 'codex', is_429: true, cooldown_until: hours(0.2) }] } });
  const copy = c.api.chipCopy(c.api.current);
  assert.equal(copy.tone, 'is-cooldown');
  assert.match(copy.text, /^冷却 12m$/);
  assert.match(c.api.formatReset({ reset_at_iso: new Date(hours(2)).toISOString() }).text, /后重置 · (今日|\d{2}\/\d{2}) \d{2}:\d{2}/);
  assert.equal(c.api.countdown(hours(2)), '2h 0m');
  assert.equal(c.api.remaining({ used_pct: 105 }), 0);
  assert.match(c.api.eastEightClock(Date.UTC(2026, 11, 21, 1)).full, /^2026-12-21 09:00$/);
  console.log('通过：429 冷却优先 / 倒计时 / 东八区 / 余量口径');

  // 点击开关、刷新与探测接口、用量面板、Escape、切后台定时器。
  const clicks = [];
  let openedPanel = null;
  h.sandbox.queryEngineQuota = async (engine, opts) => { clicks.push(['query', engine, opts]); return true; };
  h.sandbox.refreshEngineQuotaCard = async (engine, opts) => { clicks.push(['refresh', engine, opts]); return true; };
  h.sandbox.openUsageSheet = (...args) => { openedPanel = args; };
  h.sandbox.state.activeThread = null;
  h.sandbox.state.selectedEngine = 'codex';
  h.sandbox.state.selectedModel = 'gpt-5';
  h.api.render();
  h.nodes.get('quotaChipBtn').events.click[0]();
  assert.equal(h.nodes.get('quotaPopover').hidden, false);
  const refreshTarget = { closest: sel => sel === '[data-quota-refresh]' ? refreshTarget : null };
  h.nodes.get('quotaPopover').events.click[0]({ target: refreshTarget, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(clicks[0].slice(0, 2), ['refresh', 'codex']);
  assert.equal(clicks[0][2].model, 'gpt-5');
  const panelTarget = { closest: sel => sel === '[data-quota-open-panel]' ? panelTarget : null };
  h.nodes.get('quotaPopover').events.click[0]({ target: panelTarget, preventDefault() {} });
  assert.deepEqual(openedPanel, [false, 'quotas']);
  assert.equal(h.nodes.get('quotaPopover').hidden, true);
  h.api.open();
  h.document.events.keydown[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(h.nodes.get('quotaPopover').classList.contains('is-closing'), true);
  assert.equal(h.nodes.get('quotaPopover').style.pointerEvents, 'none');
  h.document.hidden = true;
  h.document.events.visibilitychange[0]();
  assert.equal(h.api.timerRunning, false);
  assert.equal(h.intervals.size, 0);
  h.document.hidden = false;
  h.document.events.visibilitychange[0]();
  assert.equal(h.api.timerRunning, true);
  h.api.unmount();
  assert.equal(h.intervals.size, 0);
  assert.equal(h.api.installed, false);

  // 空缓存静默拉取，失败不抛出；不覆盖已有本地卡片。
  const empty = harness({ selectedEngine: 'agy', usageCache: { quotas: [] } });
  empty.sandbox.fetch = async url => {
    assert.equal(url, '/api/usage/summary?quotas_only=1');
    return { ok: true, json: async () => ({ quotas: [{ engine: 'agy', windows: [win('5h', '5h', 10, 1)] }] }) };
  };
  empty.sandbox.state.usageCache.quotas = [];
  await empty.api.ensureSummary();
  assert.equal(empty.sandbox.state.usageCache.quotas.length, 1);
  assert.match(empty.nodes.get('quotaChipText').textContent, /^90%$/);
  const fail = harness({ selectedEngine: 'agy', usageCache: { quotas: [] } });
  fail.sandbox.fetch = async () => { throw new Error('offline'); };
  await fail.api.ensureSummary();
  assert.equal(fail.nodes.get('quotaChipBtn').hidden, false);
  console.log('通过：浮层交互 / 刷新探测 / 面板入口 / 定时器 / 静默取数');

  // 真实浏览器：390px 页面不横向溢出，胶囊与浮层边界正确，手机文案精简。
  const chipMarkup = html.match(/<button id="quotaChipBtn"[\s\S]*?<\/button>/)[0];
  const popoverMarkup = html.match(/<section id="quotaPopover"[^>]*><\/section>/)[0];
  const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/static/app.css"><style>body{margin:0;padding:12px;font:14px sans-serif}.composer-bar{display:flex;align-items:center;position:fixed;bottom:12px;left:8px;right:8px}.composer-pills{display:flex;flex:1;min-width:0;gap:2px}.composer-actions{flex:0 0 auto}.composer-actions button{width:52px;height:38px}</style></head><body><div id="appShell"><div class="composer-bar"><div class="composer-pills"><button id="attachBtn" class="pill-trigger" type="button" aria-label="添加附件">+</button><div id="modelModeCombo" class="model-mode-combo"><button id="modelChipBtn" class="pill-trigger is-model" type="button"><span id="modelChipLabel">Antigravity</span></button><button id="modeChipBtn" class="pill-trigger is-subtle" type="button"><span id="modeChipText">读写执行</span></button></div>${chipMarkup}</div><div class="composer-actions"><button id="sendBtn">发送</button></div></div></div>${popoverMarkup}<script src="/runtime.js"></script></body></html>`;
  const runtime = `'use strict';\nvar state=${JSON.stringify({ selectedEngine: 'codex', selectedModel: 'gpt-5', usageCache: { quotas: [{ engine: 'codex', windows: [win('5 小时窗口', '5h', 22, 2.25), win('7 天周限额', 'weekly', 40, 48)] }] } })};\nfunction win(label,window,used_pct,h){return {label,window,used_pct,reset_at_iso:new Date(Date.now()+h*3600000).toISOString()};}\n${source}`;
  const { withBrowserSession, STANDARD_VIEWPORTS, readHorizontalOverflow, until } = require('./helpers/browser_fixture.cjs');
  await withBrowserSession({ rootDir, page, runtime, modules: [], waitFor: 'window.CrewDeckComposerQuota?.installed', readyLabel: '配额胶囊挂载' }, async cdp => {
    for (const viewport of STANDARD_VIEWPORTS) {
      await cdp.setViewport(viewport);
      await until(() => cdp.evaluate('innerWidth'), `切换到 ${viewport.name}`);
      await cdp.evaluate(`CrewDeckComposerQuota.render();CrewDeckComposerQuota.open()`);
      const metrics = await cdp.evaluate(`(()=>{const c=document.getElementById('quotaChipBtn'),p=document.getElementById('quotaPopover'),pills=document.querySelector('.composer-pills'),s=document.getElementById('sendBtn'),cr=c.getBoundingClientRect(),pr=p.getBoundingClientRect(),sr=s.getBoundingClientRect(),pl=pills.getBoundingClientRect(),w=c.querySelector('.quota-chip-win');const visibleLeft=Math.max(cr.left,pl.left),visibleRight=Math.min(cr.right,pl.right),visibleTop=Math.max(cr.top,pl.top),visibleBottom=Math.min(cr.bottom,pl.bottom);const visible=visibleRight>visibleLeft&&visibleBottom>visibleTop;const hitId=el=>el?.closest('button')?.id||el?.id||null;const sendHit=document.elementFromPoint(sr.left+sr.width/2,sr.top+sr.height/2);const quotaHit=visible?document.elementFromPoint((visibleLeft+visibleRight)/2,(visibleTop+visibleBottom)/2):null;return {text:c.innerText.replace(/\\s+/g,' ').trim(),rawText:c.textContent.replace(/\\s+/g,' ').trim(),periodDisplay:w?getComputedStyle(w).display:'missing',scrollWidth:document.documentElement.scrollWidth,innerWidth:innerWidth,chipWidth:cr.width,chipRight:cr.right,sendLeft:sr.left,sendRight:sr.right,chipHeight:cr.height,popLeft:pr.left,popRight:pr.right,popTop:pr.top,popWidth:pr.width,pointer:getComputedStyle(p).pointerEvents,pillsOverflowX:getComputedStyle(pills).overflowX,pillsOverflowY:getComputedStyle(pills).overflowY,pillsFlex:getComputedStyle(pills).flex,pillsMinWidth:getComputedStyle(pills).minWidth,pillsLeft:pl.left,pillsRight:pl.right,pillsClientWidth:pills.clientWidth,pillsScrollWidth:pills.scrollWidth,sendCenterHit:hitId(sendHit),quotaVisible:visible,quotaVisibleLeft:visibleLeft,quotaVisibleRight:visibleRight,quotaVisibleWidth:Math.max(0,visibleRight-visibleLeft),quotaCenterHit:hitId(quotaHit),batteryW:document.getElementById('quotaBatteryFill')?.getAttribute('width')||'',batteryPct:c.getAttribute('data-battery-pct')||''};})()`);
      assert.deepEqual(await readHorizontalOverflow(cdp.evaluate), { scrollWidth: metrics.scrollWidth, innerWidth: metrics.innerWidth });
      assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1, JSON.stringify(metrics));
      assert.ok(metrics.popLeft >= 12 && metrics.popRight <= metrics.innerWidth - 12 && metrics.popTop >= 12, `${viewport.name} 浮层缺少安全边距: ${JSON.stringify(metrics)}`);
      assert.ok(metrics.popWidth <= metrics.innerWidth - 24, JSON.stringify(metrics));
      if (viewport.width <= 640) {
        // 新四端设计：手机底栏收敛为单行输入胶囊，旧外置芯片条隐藏；配额改由 [+] 抽屉入口承载。
        assert.equal(metrics.chipWidth, 0, `${viewport.name} 手机端旧外置配额胶囊应隐藏: ${JSON.stringify(metrics)}`);
        assert.equal(metrics.chipHeight, 0, `${viewport.name} 手机端旧外置配额胶囊应隐藏: ${JSON.stringify(metrics)}`);
        assert.equal(metrics.quotaVisible, false, `${viewport.name} 手机端外置配额胶囊不应可见: ${JSON.stringify(metrics)}`);
        assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('.composer-pills')).display"), 'none', `${viewport.name} 手机端旧芯片条应隐藏`);
        assert.equal(metrics.sendCenterHit, 'sendBtn', `${viewport.name} 发送按钮中心点被遮挡: ${JSON.stringify(metrics)}`);
        assert.ok(Math.abs(metrics.popLeft - (metrics.innerWidth - metrics.popRight)) <= 1, `${viewport.name} 浮层未水平居中: ${JSON.stringify(metrics)}`);
      } else {
        assert.ok(metrics.chipHeight >= 34, JSON.stringify(metrics));
        assert.ok(metrics.chipWidth >= 36 && metrics.chipWidth <= 135, `${viewport.name} 胶囊宽度不紧凑: ${JSON.stringify(metrics)}`);
        assert.ok(metrics.chipRight <= metrics.sendLeft, `${viewport.name} 胶囊被发送按钮遮挡: ${JSON.stringify(metrics)}`);
      }
      assert.equal(metrics.text, '78%');
      assert.doesNotMatch(metrics.text, /5h|5\s*小时|2h15m|Gemini|·/);
      assert.doesNotMatch(metrics.rawText, /Gemini|5\s*小时|5h\s*[·•]\s*5\s*小时/);
      // 真实 DOM 上电芯宽度与胶囊百分比标记应随 78% 同步更新。
      assert.ok(Number(metrics.batteryW) > 8, `${viewport.name} 78% 电芯宽度应大于 8: ${JSON.stringify(metrics)}`);
      assert.equal(metrics.batteryPct, '78', `${viewport.name} 胶囊应标记 78% 电量`);
      assert.equal(metrics.pointer, 'auto');
      const detail = await cdp.evaluate(`document.getElementById('quotaPopover').innerHTML`);
      assert.ok(detail.includes('5 小时窗口') && detail.includes('7 天周限额'));
      assert.doesNotMatch(detail, /5\s*小时窗口\s*[·•]\s*5\s*小时/);
      assert.doesNotMatch(detail, /7\s*天周限额\s*[·•]\s*周额度/);
      assert.deepEqual(cdp.errors, []);
    }
  });
  console.log('通过：Chromium 四端胶囊紧凑无遮挡 / 标题不重复 / 浮层 12px 居中与安全边距');
  console.log('\n配额胶囊 UI 测试全部通过。');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
