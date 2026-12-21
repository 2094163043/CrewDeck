'use strict';
// IM 多实例界面契约测试：轻量 DOM 桩 + Node VM，不依赖浏览器或后端。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../static/src/83_im_channels.js'), 'utf8');
const eventSource = fs.readFileSync(path.resolve(__dirname, '../static/src/90_events_init.js'), 'utf8');
const delegatedImSelector = eventSource.match(/closest\?\.\('([^']*#imChannelsBlock[^']*)'\)/)[1];
const clone = value => JSON.parse(JSON.stringify(value));
const unescape = text => String(text || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const match = tag.match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'));
  return match ? unescape(match[1]) : undefined;
};

class Field {
  constructor(name, value = '') { this.name = name; this.value = value; this.disabled = false; this.innerHTML = ''; this.placeholder = ''; }
  matches(selector) { return selector.includes(`[name="${this.name}"]`) || selector.includes(`[data-im-input="${this.name}"]`); }
  setAttribute() {}
  closest() { return null; }
}
class Form {
  constructor(key, html) {
    this.dataset = { imForm: key };
    this.elements = {};
    this.fields = [];
    this.isConnected = true;
    const tags = html.match(/<(?:input|select|textarea)\b[^>]*>/g) || [];
    for (const tag of tags) {
      const name = attr(tag, 'name');
      if (!name) continue;
      const value = attr(tag, 'value') || '';
      const field = new Field(name, value);
      this.elements[name] = field;
      this.fields.push(field);
    }
    // 补齐真实浏览器对 select 选中项与 textarea 文本的初始值语义。
    for (const match of html.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
      const selected = [...match[2].matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>/g)].find(item => /\bselected\b/.test(item[0]));
      if (this.elements[match[1]]) {
        this.elements[match[1]].value = selected ? unescape(selected[1]) : '';
        this.elements[match[1]].innerHTML = match[2];
      }
    }
    for (const match of html.matchAll(/<textarea\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
      if (this.elements[match[1]]) this.elements[match[1]].value = unescape(match[2]);
    }
    this.button = { disabled: false, textContent: '保存', setAttribute() {}, removeAttribute() {}, isConnected: true };
    this.buttons = (html.match(/<button\b[^>]*>/g) || []).map(tag => ({
      dataset: { imScope: attr(tag, 'data-im-scope'), imDomain: attr(tag, 'data-im-domain'), imAction: attr(tag, 'data-im-action') },
      attributes: { 'aria-pressed': attr(tag, 'aria-pressed') },
      setAttribute(name, value) { this.attributes[name] = value; },
    }));
  }
  matches(selector) { return selector === 'form[data-im-form]' || selector.includes(`"${this.dataset.imForm}"`); }
  querySelector(selector) {
    if (selector.includes('data-im-submit') || selector.includes('type="submit"')) return this.button;
    if (selector.includes('permission-tip')) return this.tip || (this.tip = { hidden: false });
    return null;
  }
  querySelectorAll(selector) {
    if (selector.includes('data-im-input')) return this.fields;
    if (selector.includes('data-im-scope')) return this.buttons.filter(button => button.dataset.imScope !== undefined);
    if (selector.includes('data-im-domain')) return this.buttons.filter(button => button.dataset.imDomain !== undefined);
    return [];
  }
}
class Block {
  constructor() { this._html = ''; this._forms = []; this.hidden = false; this.scrollTop = 0; }
  get innerHTML() { return this._html; }
  set innerHTML(value) { this._html = value; this._forms = []; }
  get forms() {
    if (!this._forms.length) this._forms = (this.innerHTML.match(/<form\b[\s\S]*?<\/form>/g) || []).map(html => new Form(attr(html.match(/<form\b[^>]*>/)[0], 'data-im-form'), html));
    return this._forms;
  }
  querySelectorAll(selector) { return selector.includes('form[data-im-form]') ? this.forms : []; }
  querySelector(selector) {
    if (selector.startsWith('form[data-im-form="')) {
      const key = selector.match(/"([^"]+)"/)[1];
      return this.forms.find(form => form.dataset.imForm === key) || null;
    }
    return null;
  }
  closest(selector) { return selector === '#settingsPane' ? { scrollTop: 0 } : null; }
}

function createHarness(initial) {
  const block = new Block();
  const overlay = { hidden: false };
  const calls = [];
  const config = clone(initial);
  let confirmResult = true;
  const listeners = {};
  const document = {
    hidden: false,
    activeElement: null,
    addEventListener(name, fn) { (listeners[name] ||= []).push(fn); },
    querySelector(selector) {
      if (selector === '#imChannelsBlock') return block;
      if (selector === '#sheetOverlay') return overlay;
      if (selector.includes('form[data-im-form="')) return block.querySelector(selector.slice(selector.indexOf('form[data-im-form')));
      if (selector === 'input[name="route_model_custom"]') return block.querySelector('form[data-im-form="' + (vmContext?.imTest?.imActiveInstance?.() || '') + '"]')?.elements.route_model_custom || null;
      return null;
    },
  };
  const timers = new Map();
  let timerId = 0;
  const setTimer = (fn, ms, repeat) => { const id = ++timerId; timers.set(id, { fn, ms, repeat }); return id; };
  const clearTimer = id => timers.delete(id);
  const engineSpec = {
    claude: { id: 'claude', name: 'Claude', preset_models: [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }] },
    codex: { id: 'codex', name: 'Codex', preset_models: [{ id: 'gpt', label: 'GPT' }] },
  };
  const state = {
    engines: Object.values(engineSpec),
    selectedEngine: 'claude',
    selectedModel: 'sonnet',
    permissionMode: 'delegate',
    workspaces: [{ path: '/work/a', name: '工作区 A' }, { path: '/work/b', name: '工作区 B' }],
    engineAccounts: { claude: { items: [{ id: 'acc-a', label: '账号 A' }, { id: 'acc-b', label: '账号 B' }] }, codex: { items: [{ id: 'acc-a', label: '账号 A' }] } },
  };
  let vmContext;
  vmContext = vm.createContext({
    console, state, document, Map, Set, Date, JSON, Math, Number, String, Boolean, Object, Array, RegExp, Error, encodeURIComponent,
    window: { confirm: () => confirmResult, addEventListener() {} },
    setInterval: (fn, ms) => setTimer(fn, ms, true), clearInterval: clearTimer,
    setTimeout: (fn, ms) => setTimer(fn, ms, false), clearTimeout: clearTimer,
    showToast() {}, syncSettingsSaveBar() {}, markSettingsSavedFlash() {},
    getEngineSpec: id => engineSpec[id] || {},
    apiFetch: async (url, options = {}) => {
      const method = options.method || 'GET';
      const body = options.body ? JSON.parse(options.body) : {};
      calls.push({ url, method, body });
      if (url === '/api/im/config' && method === 'GET') return clone(config);
      if (url === '/api/im/instances' && method === 'POST') {
        config.instances.push({ id: 'new-' + config.instances.length, name: body.name, type: body.type, enabled: false, push_scope: body.push_scope, push_enabled: true, chat_enabled: true, allow_users: [], configured: false, runtime: {}, route_defaults: body.route_defaults, pairing: { active: false } });
        config.config_version++;
        return { ok: true, instance: clone(config.instances.at(-1)), config: clone(config) };
      }
      const match = url.match(/^\/api\/im\/instances\/([^/]+)(.*)$/);
      if (match) {
        const id = decodeURIComponent(match[1]), suffix = match[2];
        const instance = config.instances.find(item => item.id === id);
        if (suffix === '/pair-code' && method === 'POST') {
          instance.pairing = { active: true, code: 'PAIR-' + id, expires_at: Math.floor(Date.now() / 1000) + 600 };
          return { ok: true, code: instance.pairing.code, expires_at: instance.pairing.expires_at };
        }
        if (suffix === '/wechat/qr/start') return { ok: true, qr_id: 'qr-' + id, qrcode_svg: 'data:image/svg+xml;base64,PHN2Zy8+', status: 'wait' };
        if (suffix === '/wechat/qr/status') return { ok: true, qr_id: 'qr-' + id, status: 'wait' };
        if (method === 'DELETE') {
          config.instances = config.instances.filter(item => item.id !== id); config.config_version++;
          return { ok: true, config: clone(config) };
        }
        if (method === 'PATCH') {
          assert.equal(body.expected_version, config.config_version, 'PATCH 必须携带当前版本');
          for (const [key, value] of Object.entries(body)) {
            if (key === 'expected_version') continue;
            if (key === 'route_defaults') Object.assign(instance.route_defaults, value);
            else instance[key] = value;
          }
          config.config_version++;
          return { ok: true, config: clone(config) };
        }
        return { ok: true };
      }
      if (url === '/api/im/config' && method === 'POST') {
        if (body.wechat) Object.assign(config.channels.wechat, body.wechat);
        if (body.defaults) Object.assign(config.defaults, body.defaults);
        return clone(config);
      }
      throw new Error('未模拟接口: ' + method + ' ' + url);
    },
  });
  vm.runInContext(source + '\n;globalThis.imTest = { imInstances, imActiveInstance: () => imActiveInstance, imQrState: () => imQrState, imQrGeneration: () => imQrGeneration, renderImChannelsBlock, handleImChannelsChange, handleImChannelsSubmit, handleImChannelsClick, handleImChannelsToggle, loadImChannelsData, refreshImRuntimeSilently, saveAllDirtyImForms, startImStatusPolling, stopImStatusPolling, imSyncStatusTimer, imStatusTimer: () => imStatusTimer, hasUnsavedImChanges, imCollectValues, imBuildPatch, imDirtyFields };', vmContext);
  const test = vmContext.imTest;
  function setField(key, name, value) {
    const form = block.querySelector(`form[data-im-form="${key}"]`);
    assert.ok(form, '找不到表单 ' + key);
    const field = form.elements[name] || (form.elements[name] = new Field(name));
    if (!form.fields.includes(field)) form.fields.push(field);
    field.form = form;
    field.value = value;
    test.handleImChannelsChange(field);
    return form;
  }
  function click(data) {
    const button = { dataset: data, disabled: false, textContent: '', setAttribute() {}, removeAttribute() {}, isConnected: true };
    button.closest = selector => selector.includes('form[data-im-form]')
      ? block.querySelector(`form[data-im-form="${vmContext.imTest.imActiveInstance()}"]`)
      : block;
    return test.handleImChannelsClick(button);
  }
  // 按事件层真实委托选择器匹配后再触发，避免直接调用处理函数掩盖接线缺陷。
  function clickViaDelegation(data) {
    const matched = delegatedImSelector.split(',').some(raw => {
      const selector = raw.trim().replace(/^#imChannelsBlock\s+/, '');
      if (!selector.startsWith('button')) return false;
      return [...selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)].every(([, name, value]) => {
        const key = name.replace(/^data-/, '').replace(/-([a-z])/g, (_, char) => char.toUpperCase());
        return data[key] !== undefined && (value === undefined || String(data[key]) === value);
      });
    });
    assert.ok(matched, '按钮未匹配真实事件委托选择器: ' + JSON.stringify(data));
    return click(data);
  }
  async function tickFirst(ms) {
    const entry = [...timers.entries()].find(([, timer]) => timer.ms === ms);
    assert.ok(entry, '找不到 ' + ms + 'ms 定时器');
    timers.delete(entry[0]); entry[1].fn();
    await new Promise(resolve => setImmediate(resolve));
  }
  return { context: vmContext, test, block, overlay, calls, config, state, setField, click, clickViaDelegation, tickFirst, timers, setConfirm: value => { confirmResult = value; }, document, visibility: () => { for (const fn of listeners.visibilitychange || []) fn(); } };
}

const multiConfig = () => ({
  ok: true, leader: true, config_version: 7,
  defaults: { engine: 'auto', model: '', effort: '', workspace_dir: '/work/a', permission_mode: 'auto', account_mode: 'auto', account: '' },
  instances: [
    { id: 'wx-work', type: 'wechat', name: '工作微信', enabled: true, push_enabled: true, chat_enabled: true, push_scope: 'bound_only', configured: true, allow_users: ['user-1'], runtime: { status: 'connected', connected: true, last_error: '', last_ok_at: 1 }, route_defaults: { engine: 'claude', model: 'sonnet', effort: 'low', permission_mode: 'auto', workspace_dir: '/work/a', account_mode: 'auto', account: '' }, pairing: { active: false } },
    { id: 'wx-life', type: 'wechat', name: '生活微信', enabled: false, push_enabled: true, chat_enabled: true, push_scope: 'off', configured: true, allow_users: [], runtime: { status: 'error', connected: false, last_error: '令牌失效', last_error_at: 1760000000 }, route_defaults: { engine: 'codex', model: 'gpt', effort: 'high', permission_mode: 'plan', workspace_dir: '/work/b', account_mode: 'fixed', account: 'acc-a' }, pairing: { active: false } },
    { id: 'fs-1', type: 'feishu', name: '飞书工作', enabled: true, configured: true, allow_users: [], runtime: {}, route_defaults: { engine: 'claude', model: 'opus' }, pairing: { active: false } },
    { id: 'tg-1', type: 'telegram', name: 'Telegram 通知', enabled: true, configured: true, allow_users: [], runtime: {}, route_defaults: { engine: 'auto', model: '' }, pairing: { active: false } },
  ], channels: {},
});

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('多微信渲染、新增微信、切换实例与二次确认删除', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  let html = h.block.innerHTML;
  assert.match(html, /data-im-tab="wx-work"/);
  assert.match(html, /data-im-tab="wx-life"/);
  assert.match(html, /工作微信/);
  assert.match(html, /生活微信/);
  assert.match(html, /data-im-panel="wx-work"/);
  await h.click({ imTab: 'wx-life' });
  html = h.block.innerHTML;
  assert.match(html, /最近错误：令牌失效（/);
  await h.click({ imAction: 'add', imChannel: 'wechat' });
  assert.equal(h.config.instances.length, 5);
  const added = h.config.instances.at(-1);
  assert.equal(added.type, 'wechat');
  assert.equal(added.push_scope, 'bound_only');
  assert.match(h.block.innerHTML, new RegExp('data-im-panel="' + added.id + '"'));
  await h.click({ imTab: 'wx-life' });
  assert.equal(h.test.imActiveInstance(), 'wx-life');
  assert.match(h.block.innerHTML, /data-im-panel="wx-life"/);
  h.setConfirm(false);
  const before = h.calls.length;
  await h.click({ imAction: 'delete' });
  assert.equal(h.calls.length, before, '取消确认不得发起删除');
  assert.equal(h.config.instances.length, 5);
  h.setConfirm(true);
  await h.click({ imAction: 'delete' });
  assert.equal(h.config.instances.length, 4);
  assert.ok(!h.config.instances.some(item => item.id === 'wx-life'));
});

test('实例独立路由/深度/干活方式/工作区/推送范围，保存仅夹带改动字段', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imTab: 'wx-life' });
  const form = h.block.querySelector('form[data-im-form="wx-life"]');
  assert.equal(form.elements.route_engine.value, 'codex');
  assert.equal(form.elements.route_model.innerHTML.includes('GPT'), true);
  assert.equal(form.elements.route_effort.value, 'high');
  assert.equal(form.elements.route_permission_mode.value, 'plan');
  assert.equal(form.elements.route_workspace_dir.value, '/work/b');
  assert.equal(form.elements.route_account_mode.value, 'fixed');
  assert.equal(form.elements.route_account.innerHTML.includes('账号 A'), true);
  assert.equal(form.elements.push_scope.value, 'off');
  const start = h.calls.length;
  h.setField('wx-life', 'route_engine', 'claude');
  assert.match(form.elements.route_model.innerHTML, /Sonnet/);
  h.setField('wx-life', 'route_model', 'opus');
  h.setField('wx-life', 'route_effort', 'xhigh');
  h.setField('wx-life', 'route_permission_mode', 'delegate');
  h.setField('wx-life', 'route_workspace_dir', '/work/a');
  h.setField('wx-life', 'route_account_mode', 'auto');
  h.setField('wx-life', 'push_scope', 'bound_only');
  h.setField('wx-life', 'name', '生活微信（新）');
  const probeValues = h.test.imCollectValues('wx-life');
  const probe = h.test.imBuildPatch('wx-life', probeValues);
  assert.equal(probe.name, '生活微信（新）', JSON.stringify(probeValues));
  assert.equal(await h.test.handleImChannelsSubmit(form), true);
  const request = h.calls.slice(start).find(call => call.method === 'PATCH');
  assert.ok(request, h.block.innerHTML.match(/id="imActionStatus"[^>]*>([^<]*)/)?.[1]);
  assert.equal(request.url, '/api/im/instances/wx-life');
  assert.equal(request.body.expected_version, 7);
  assert.deepEqual(Object.keys(request.body.route_defaults).sort(), ['account_mode', 'effort', 'engine', 'model', 'permission_mode', 'workspace_dir'].sort());
  assert.equal(request.body.route_defaults.effort, 'xhigh');
  assert.equal(request.body.route_defaults.permission_mode, 'delegate');
  assert.equal(request.body.push_scope, 'bound_only');
  assert.equal('enabled' in request.body, false);
  assert.equal('chat_enabled' in request.body, false);
  assert.equal('push_enabled' in request.body, false);
  assert.equal(h.config.instances.find(item => item.id === 'wx-work').route_defaults.engine, 'claude');
  assert.equal(h.config.instances.find(item => item.id === 'wx-life').route_defaults.engine, 'claude');
});

test('手工模型输入与即时开关分离，开关只提交对应布尔字段', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imTab: 'wx-life' });
  const form = h.block.querySelector('form[data-im-form="wx-life"]');
  h.setField('wx-life', 'route_model_custom', 'custom-model-42');
  h.setField('wx-life', 'route_effort', 'medium');
  await h.test.handleImChannelsSubmit(form);
  let request = h.calls.find(call => call.method === 'PATCH');
  assert.deepEqual(request.body.route_defaults, { model: 'custom-model-42', effort: 'medium' });
  assert.equal('enabled' in request.body, false);
  request = null;
  await h.click({ imToggle: 'wx-life', imField: 'chat_enabled', imValue: 'true' });
  request = h.calls.filter(call => call.method === 'PATCH').at(-1);
  assert.deepEqual(Object.keys(request.body).sort(), ['chat_enabled', 'expected_version']);
  assert.equal(request.body.chat_enabled, true);
});

test('先输入手工模型，再选择目录模型并保持最新选择', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  h.setField('wx-work', 'route_model_custom', 'stale-custom-model');
  assert.equal(h.test.imCollectValues('wx-work').route_model, 'stale-custom-model');
  h.setField('wx-work', 'route_model', 'opus');
  let form = h.block.querySelector('form[data-im-form="wx-work"]');
  assert.equal(form.elements.route_model.value, 'opus', '下拉框不得弹回手工模型');
  assert.equal(form.elements.route_model_custom.value, '', '目录模型选择应立即清空手工输入');
  assert.equal(h.test.imDirtyFields.has('wx-work:route_model_custom'), false, '手工模型脏标记应清除');
  assert.equal(h.test.imCollectValues('wx-work').route_model, 'opus');
  assert.equal(h.test.hasUnsavedImChanges(), true);
  await h.click({ imTab: 'wx-life' });
  await h.click({ imTab: 'wx-work' });
  form = h.block.querySelector('form[data-im-form="wx-work"]');
  assert.equal(form.elements.route_model.value, 'opus', '草稿恢复不得弹回手工模型');
  assert.equal(form.elements.route_model_custom.value, '', '草稿不得恢复已清空的手工输入');
  assert.equal(await h.test.handleImChannelsSubmit(form), true);
  let request = h.calls.find(call => call.method === 'PATCH');
  assert.deepEqual(request.body.route_defaults, { model: 'opus' });

  h.setField('wx-work', 'route_model_custom', 'another-stale-custom-model');
  h.setField('wx-work', 'route_model', '');
  form = h.block.querySelector('form[data-im-form="wx-work"]');
  assert.equal(form.elements.route_model.value, '', '跟随默认选项应保持选中');
  assert.equal(form.elements.route_model_custom.value, '');
  assert.equal(h.test.imDirtyFields.has('wx-work:route_model_custom'), false);
  assert.equal(await h.test.handleImChannelsSubmit(form), true);
  request = h.calls.filter(call => call.method === 'PATCH').at(-1);
  assert.deepEqual(request.body.route_defaults, { model: '' });
});

test('旧版仅含 channels 响应兼容渲染与旧保存接口', async () => {
  const legacy = { ok: true, defaults: { engine: 'auto', permission_mode: 'plan' }, channels: {
    wechat: { enabled: false, configured: false, allow_users: [], runtime: {} },
    feishu: { enabled: true, configured: true, allow_users: [], runtime: {} },
    telegram: { enabled: false, configured: false, allow_users: [], runtime: {} },
  } };
  const h = createHarness(legacy);
  await h.test.loadImChannelsData(true);
  assert.match(h.block.innerHTML, /data-im-tab="wechat"/);
  assert.match(h.block.innerHTML, /data-im-tab="feishu"/);
  await h.click({ imTab: 'feishu' });
  assert.match(h.block.innerHTML, /data-im-form="feishu"/);
  await h.click({ imToggle: 'wechat', imField: 'enabled', imValue: 'true' });
  const request = h.calls.find(call => call.url === '/api/im/config' && call.method === 'POST');
  assert.ok(request, JSON.stringify(h.calls));
  assert.deepEqual(request.body, { wechat: { enabled: true } });
});

test('未保存草稿点击刷新会确认，取消后草稿仍在且不发强刷请求', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  h.setField('wx-work', 'name', '不要丢');
  assert.equal(h.test.hasUnsavedImChanges(), true);
  h.setConfirm(false);
  const before = h.calls.filter(call => call.method === 'GET').length;
  await h.click({ imAction: 'refresh' });
  assert.equal(h.calls.filter(call => call.method === 'GET').length, before);
  assert.equal(h.block.querySelector('form[data-im-form="wx-work"]').elements.name.value, '不要丢');
  h.setConfirm(true);
  await h.click({ imAction: 'refresh' });
  assert.equal(h.calls.filter(call => call.method === 'GET').length, before + 1);
  assert.equal(h.block.querySelector('form[data-im-form="wx-work"]').elements.name.value, '工作微信');
});

test('切后台暂停二维码不丢 qr_id，切回自动继续本实例轮询', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imAction: 'qr-start' });
  const qr = h.test.imQrState();
  assert.equal(qr.id, 'qr-wx-work');
  assert.equal(qr.instanceId, 'wx-work');
  h.document.hidden = true;
  h.visibility();
  assert.equal(h.test.imQrState().id, 'qr-wx-work');
  assert.equal(h.timers.size, 0);
  h.document.hidden = false;
  h.visibility();
  assert.equal(h.test.imQrState().id, 'qr-wx-work');
  assert.ok([...h.timers.values()].some(timer => timer.ms === 2500));
  await h.tickFirst(2500);
  assert.ok(h.calls.some(call => call.url === '/api/im/instances/wx-work/wechat/qr/status?qr_id=qr-wx-work'));
});

test('空白名单醒目提醒与每实例专属配对码', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imTab: 'fs-1' });
  assert.match(h.block.innerHTML, /白名单为空 · 尚未配对/);
  assert.match(h.block.innerHTML, /一键生成本实例配对码/);
  await h.click({ imAction: 'generate-pair' });
  assert.equal(h.config.instances.find(item => item.id === 'fs-1').pairing.code, 'PAIR-fs-1');
  assert.equal(h.config.instances.find(item => item.id === 'tg-1').pairing.active, false);
  await h.click({ imTab: 'tg-1' });
  await h.click({ imAction: 'generate-pair' });
  assert.equal(h.config.instances.find(item => item.id === 'tg-1').pairing.code, 'PAIR-tg-1');
  assert.ok(h.calls.some(call => call.url === '/api/im/instances/tg-1/pair-code'));
});

test('设置可见时每 15 秒静默刷新，后台/关闭立即停止且保留草稿', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  h.setField('wx-work', 'name', '静默草稿');
  h.setField('wx-work', 'route_model', 'opus');
  assert.ok([...h.timers.values()].some(timer => timer.ms === 15000));
  await h.tickFirst(15000);
  assert.equal(h.block.querySelector('form[data-im-form="wx-work"]').elements.name.value, '静默草稿');
  assert.equal(h.block.querySelector('form[data-im-form="wx-work"]').elements.route_model.value, 'opus');
  const gets = h.calls.filter(call => call.method === 'GET').length;
  assert.ok(gets >= 2);
  h.overlay.hidden = true;
  h.visibility();
  assert.equal(h.test.imStatusTimer(), null);
  assert.equal(h.calls.filter(call => call.method === 'GET').length, gets);
});

test('版本冲突轻提示、静默刷新并保留草稿', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  h.setField('wx-work', 'name', '冲突后保留');
  h.config.config_version++;
  await h.click({ imToggle: 'wx-work', imField: 'enabled', imValue: 'false' });
  assert.match(h.block.innerHTML, /配置已在其他页面更新/);
  assert.equal(h.block.querySelector('form[data-im-form="wx-work"]').elements.name.value, '冲突后保留');
  assert.equal(h.config.instances.find(item => item.id === 'wx-work').enabled, true);
});

test('推送范围按钮匹配真实事件委托并在静默刷新后恢复选中态', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.clickViaDelegation({ imAction: 'scope', imScope: 'all' });
  let form = h.block.querySelector('form[data-im-form="wx-work"]');
  assert.equal(form.elements.push_scope.value, 'all');
  assert.equal(form.buttons.find(button => button.dataset.imScope === 'all').attributes['aria-pressed'], 'true');
  await h.test.refreshImRuntimeSilently();
  form = h.block.querySelector('form[data-im-form="wx-work"]');
  assert.equal(form.elements.push_scope.value, 'all');
  assert.equal(form.buttons.find(button => button.dataset.imScope === 'all').attributes['aria-pressed'], 'true');
  assert.equal(form.buttons.find(button => button.dataset.imScope === 'bound_only').attributes['aria-pressed'], 'false');
});

test('飞书区域草稿在静默刷新后同步按钮选中态', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imTab: 'fs-1' });
  await h.clickViaDelegation({ imDomain: 'lark' });
  await h.test.refreshImRuntimeSilently();
  const form = h.block.querySelector('form[data-im-form="fs-1"]');
  assert.equal(form.elements.domain.value, 'lark');
  assert.equal(form.buttons.find(button => button.dataset.imDomain === 'lark').attributes['aria-pressed'], 'true');
  assert.equal(form.buttons.find(button => button.dataset.imDomain === 'feishu').attributes['aria-pressed'], 'false');
});

test('界面文案去引擎化、移除重复全局默认区且页签不裸露 auto', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  const html = h.block.innerHTML;
  assert.doesNotMatch(html, /引擎/);
  assert.doesNotMatch(html, /im-defaults-form/);
  assert.doesNotMatch(html, /全局默认对话路由/);
  assert.doesNotMatch(html, /auto ·/);
  assert.match(html, /默认跟随网页当前模型与执行模式/);
  const tags = [...html.matchAll(/<span class="im-route-tag">([^<]*)<\/span>/g)].map(item => item[1]);
  assert.ok(tags.length >= 4);
  for (const tag of tags) assert.doesNotMatch(tag, /auto/i);
  assert.ok(tags.includes('跟随网页设置'));
  assert.ok(tags.includes('Claude · Sonnet · 读写执行'));
  assert.equal(h.test.hasUnsavedImChanges(), false, '移除全局默认表单后不应误报脏状态');
  // 旧版仅含 channels 的响应仍可渲染并保持跟随态。
  const legacy = createHarness({ ok: true, defaults: { engine: 'auto', permission_mode: 'plan' }, channels: {
    wechat: { enabled: false, allow_users: [], runtime: {} },
    feishu: { enabled: false, allow_users: [], runtime: {} },
    telegram: { enabled: false, allow_users: [], runtime: {} },
  } });
  await legacy.test.loadImChannelsData(true);
  assert.doesNotMatch(legacy.block.innerHTML, /引擎/);
  assert.doesNotMatch(legacy.block.innerHTML, /全局默认对话路由/);
  assert.match(legacy.block.innerHTML, /data-im-route-body hidden/);
});

test('路由区默认折叠跟随网页设置，已单独指定实例自动展开', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  // 当前实例 wx-work 已单独指定，应自动展开并显示可读摘要。
  let html = h.block.innerHTML;
  assert.match(html, /class="im-route-body" data-im-route-body>/);
  assert.match(html, /Claude · Sonnet · 读写执行/);
  assert.match(html, /模型与执行模式/);
  assert.match(html, /单独指定模型与模式/);
  assert.match(html, /data-im-action="toggle-custom-route"/);
  // tg-1 未单独指定，路由区默认折叠并显示跟随网页当前设置。
  await h.click({ imTab: 'tg-1' });
  html = h.block.innerHTML;
  assert.match(html, /class="im-route-body" data-im-route-body hidden/);
  assert.match(html, /跟随网页当前设置（当前：Claude · Sonnet · 主审子做）/);
  assert.match(html, /aria-checked="false" aria-label="单独指定模型与模式" data-im-action="toggle-custom-route"/);
  // 选择跟随网页服务时，模型下拉框回退读取网页当前已选服务的模型列表。
  const tgForm = h.block.querySelector('form[data-im-form="tg-1"]');
  assert.equal(tgForm.elements.route_engine.value, 'auto');
  assert.match(tgForm.elements.route_engine.innerHTML, /跟随网页当前服务/);
  assert.match(tgForm.elements.route_model.innerHTML, /Sonnet/);
  assert.match(tgForm.elements.route_model.innerHTML, /默认模型/);
  assert.match(tgForm.elements.route_permission_mode.innerHTML, /主审子做/);
  assert.match(tgForm.elements.route_permission_mode.innerHTML, /读写执行/);
  assert.match(tgForm.elements.route_permission_mode.innerHTML, /只读规划/);
  assert.doesNotMatch(tgForm.elements.route_permission_mode.innerHTML, /delegate ·|auto ·|plan ·/);
  // wx-life 配置独立路由，自动展开。
  await h.click({ imTab: 'wx-life' });
  html = h.block.innerHTML;
  assert.match(html, /class="im-route-body" data-im-route-body>/);
  assert.match(html, /Codex · GPT · 只读规划/);
  assert.match(html, /<span class="im-route-tag">Codex · GPT · 只读规划<\/span>/);
});

test('单独指定开关通过真实事件委托展开收起，关闭后保存恢复跟随态', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imTab: 'wx-life' });
  assert.match(h.block.innerHTML, /class="im-route-body" data-im-route-body>/);
  await h.clickViaDelegation({ imAction: 'toggle-custom-route' });
  assert.match(h.block.innerHTML, /class="im-route-body" data-im-route-body hidden/);
  assert.match(h.block.innerHTML, /aria-checked="false" aria-label="单独指定模型与模式" data-im-action="toggle-custom-route"/);
  let form = h.block.querySelector('form[data-im-form="wx-life"]');
  assert.equal(form.elements.route_engine.value, 'auto');
  assert.equal(form.elements.route_model.value, '');
  assert.equal(form.elements.route_model_custom.value, '');
  assert.equal(form.elements.route_effort.value, '');
  assert.equal(form.elements.route_permission_mode.value, 'auto');
  assert.equal(form.elements.route_workspace_dir.value, '');
  assert.equal(form.elements.route_account_mode.value, 'auto');
  assert.equal(form.elements.route_account.value, '');
  assert.equal(h.test.imDirtyFields.has('wx-life:route_model_custom'), false);
  assert.equal(h.test.imDirtyFields.has('wx-life:route_engine'), true);
  assert.equal(h.test.hasUnsavedImChanges(), true);
  assert.equal(await h.test.handleImChannelsSubmit(form), true);
  const request = h.calls.filter(call => call.method === 'PATCH').at(-1);
  assert.deepEqual(request.body.route_defaults, {
    engine: 'auto', model: '', effort: '', permission_mode: 'auto',
    workspace_dir: '', account_mode: 'auto', account: '',
  });
  const saved = h.config.instances.find(item => item.id === 'wx-life').route_defaults;
  assert.equal(saved.engine, 'auto');
  assert.equal(saved.permission_mode, 'auto');
  assert.equal(saved.account_mode, 'auto');
  assert.equal(saved.model, '');
  assert.match(h.block.innerHTML, /class="im-route-body" data-im-route-body hidden/);
  assert.match(h.block.innerHTML, /跟随网页当前设置/);
  // 默认折叠的实例可以点开，再点一次收起。
  await h.click({ imTab: 'tg-1' });
  await h.clickViaDelegation({ imAction: 'toggle-custom-route' });
  assert.match(h.block.innerHTML, /class="im-route-body" data-im-route-body>/);
  assert.match(h.block.innerHTML, /aria-checked="true" aria-label="单独指定模型与模式" data-im-action="toggle-custom-route"/);
  await h.clickViaDelegation({ imAction: 'toggle-custom-route' });
  assert.match(h.block.innerHTML, /class="im-route-body" data-im-route-body hidden/);
});

test('两个实例手工模型草稿批量保存时互不串写', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  h.setField('wx-work', 'route_model_custom', 'custom-work-only');
  await h.click({ imTab: 'wx-life' });
  h.setField('wx-life', 'route_model_custom', 'custom-life-only');
  assert.equal(await h.test.saveAllDirtyImForms(), true);
  const requests = h.calls.filter(call => call.method === 'PATCH');
  assert.equal(requests.length, 2, JSON.stringify(h.calls));
  assert.equal(requests.find(call => call.url === '/api/im/instances/wx-work').body.route_defaults.model, 'custom-work-only');
  assert.equal(requests.find(call => call.url === '/api/im/instances/wx-life').body.route_defaults.model, 'custom-life-only');
  assert.equal(h.config.instances.find(item => item.id === 'wx-work').route_defaults.model, 'custom-work-only');
  assert.equal(h.config.instances.find(item => item.id === 'wx-life').route_defaults.model, 'custom-life-only');
});

test('真实后端顶层 pairing 响应形态在静默刷新后仍显示本实例配对码', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  await h.click({ imTab: 'fs-1' });
  await h.click({ imAction: 'generate-pair' });
  const instance = h.config.instances.find(item => item.id === 'fs-1');
  const code = instance.pairing.code;
  // 实际后端仅在顶层返回 pairing，实例条目不携带该字段。
  delete instance.pairing;
  h.config.pairing = { active: true, code, instance_id: 'fs-1', expires_at: Math.floor(Date.now() / 1000) + 600 };
  await h.test.refreshImRuntimeSilently();
  assert.match(h.block.innerHTML, new RegExp(code));
  assert.match(h.block.innerHTML, /data-im-pair-result/);
});

test('宿主状态轮询兼容入口存在并能立即启动和停止 15 秒定时器', async () => {
  const h = createHarness(multiConfig());
  await h.test.loadImChannelsData(true);
  assert.equal(typeof h.test.startImStatusPolling, 'function');
  assert.equal(typeof h.test.stopImStatusPolling, 'function');
  h.test.stopImStatusPolling();
  assert.equal(h.test.imStatusTimer(), null);
  assert.equal([...h.timers.values()].some(timer => timer.ms === 15000), false);
  h.test.startImStatusPolling();
  assert.ok(h.test.imStatusTimer() !== null);
  assert.equal([...h.timers.values()].filter(timer => timer.ms === 15000).length, 1);
  h.test.startImStatusPolling();
  assert.equal([...h.timers.values()].filter(timer => timer.ms === 15000).length, 1);
  h.test.stopImStatusPolling();
  assert.equal(h.test.imStatusTimer(), null);
  assert.equal([...h.timers.values()].some(timer => timer.ms === 15000), false);
});

(async () => {
  let passed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('✓ ' + name); passed++; }
    catch (error) { console.error('✗ ' + name); throw error; }
  }
  console.log(`\n${passed}/${tests.length} 项 IM 通道界面测试通过`);
})().catch(error => { console.error(error); process.exitCode = 1; });
