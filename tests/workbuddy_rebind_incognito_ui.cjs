'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '../static', file), 'utf8');
const html = read('index.html');
const js = read('app.js');

// 1) 静态结构：唯一无痕提示节点，且「打开官方授权页」与「复制链接」按钮紧邻。
const tipIds = [...html.matchAll(/\sid="ptyAuthIncognitoTip"/g)];
assert.equal(tipIds.length, 1, '应存在唯一的 #ptyAuthIncognitoTip');
assert.match(
  html,
  /id="ptyOpenUrlBtn"[^>]*>[^<]*<\/a>\s*<button[^>]+id="ptyCopyUrlBtn"[^>]+hidden>复制链接<\/button>/,
  '#ptyOpenUrlBtn 与 #ptyCopyUrlBtn 应保持紧邻结构'
);

// 2) PTY 授权片段：国际站无痕提示、复制微交互与状态复位。
async function runPtySlice() {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  const classList = () => {
    const set = new Set();
    return {
      add: (...names) => names.forEach(name => set.add(name)),
      remove: (...names) => names.forEach(name => set.delete(name)),
      toggle: (name, force) => {
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name);
        else set.delete(name);
        return next;
      },
      contains: name => set.has(name)
    };
  };
  const nodes = Object.fromEntries(ids.map(id => [id, {
    id,
    dataset: {},
    classList: classList(),
    hidden: false,
    textContent: '',
    querySelector: () => null,
    getAttribute(key) { return this[key]; },
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, handler) { this[type] = handler; }
  }]));
  nodes.ptyAuthIncognitoTip.hidden = true;
  const state = {};
  const timers = new Map();
  const copied = [];
  const markCopyCalls = [];
  const toasts = [];
  let timerId = 0;
  const context = vm.createContext({
    $: id => nodes[id],
    state,
    closeSheet() {},
    toggleMobileSidebar() {},
    requestFeedback: () => () => {},
    loadTerminalAssets() {},
    defaultDirectExitId: () => 'exit-direct',
    window: {
      TailMotion: {
        markCopySuccess(button, bar) { markCopyCalls.push([button.id, bar.id]); }
      }
    },
    URLSearchParams,
    WebSocket: class { static OPEN = 1; close() {} },
    location: { protocol: 'https:', host: 'local.invalid' },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout: id => timers.delete(id),
    refitPty() {},
    copyTextSafe: async url => { copied.push(url); return true; },
    showToast: text => toasts.push(text)
  });
  const binding = js.match(/^\s*\$\('ptyCopyUrlBtn'\).*addEventListener\('click'.*;$/m);
  assert.ok(binding, '应存在 #ptyCopyUrlBtn 复制点击绑定');
  vm.runInContext(
    js.slice(js.indexOf('  let ptyCopyUrlTimer;'), js.indexOf('  async function closePtyDrawer(')) + binding[0],
    context
  );

  const tip = nodes.ptyAuthIncognitoTip;
  const button = nodes.ptyCopyUrlBtn;
  const intlUrl = 'https://www.workbuddy.ai/login?platform=CLI&state=s1';
  await context.openPtyDrawer();
  state.ptyWs.onmessage({ data: JSON.stringify({ type: 'auth_helper', url: intlUrl }) });
  assert.equal(tip.hidden, false, '国际站授权链接应显示无痕提示');
  assert.match(tip.textContent, /无痕\/隐私窗口/, '提示应明确引导使用无痕/隐私窗口');
  assert.equal(button.dataset.url, intlUrl);

  await button.click();
  assert.deepEqual(copied, [intlUrl]);
  assert.deepEqual(markCopyCalls, [['ptyCopyUrlBtn', 'ptyAuthBar']]);
  assert.equal(button.textContent, '已复制');
  const restoreTimer = [...timers.entries()].find(([, timer]) => timer.ms === 1400);
  assert.ok(restoreTimer, '复制成功应设置 1400ms 文案恢复定时器');
  restoreTimer[1].fn();
  assert.equal(button.textContent, '复制链接');

  state.ptyWs.onmessage({
    data: JSON.stringify({ type: 'auth_helper', url: 'https://accounts.google.com/o/oauth2/v2/auth?state=x' })
  });
  assert.equal(tip.hidden, true, '非国际站链接应隐藏无痕提示');
  assert.equal(tip.textContent, '');

  state.ptyWs.onmessage({ data: JSON.stringify({ type: 'auth_helper', url: intlUrl }) });
  assert.equal(tip.hidden, false);
  await context.openPtyDrawer();
  assert.equal(tip.hidden, true, '重新打开终端抽屉应复位无痕提示');
  assert.equal(tip.textContent, '');
}

// 3) 设置页账号行与一步换绑：在完整 app.js 沙箱中执行真实渲染与点击处理逻辑。
async function runSettingsSlice() {
  const calls = { api: [], login: [], clearUsage: 0, toasts: [], refreshAuth: [] };
  const context = {
    navigator: {},
    window: {},
    document: { readyState: 'loading', addEventListener() {}, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    __stubApiFetch: async (...args) => {
      calls.api.push(args);
      return {
        active: 'slot_b',
        items: [
          { id: 'default', name: '默认账号', logged_in: false, site: '' },
          { id: 'slot_a', name: '国际一号', logged_in: false, site: 'International' },
          { id: 'slot_b', name: '国际二号', logged_in: true, site: 'International' }
        ]
      };
    },
    __stubLogin: (...args) => calls.login.push(args),
    __stubClearUsage: () => { calls.clearUsage += 1; },
    __stubToast: (...args) => calls.toasts.push(args),
    __stubRefreshAuth: (...args) => calls.refreshAuth.push(args)
  };
  context.setTimeout = () => {};
  const injected = `  apiFetch=(...args)=>globalThis.__stubApiFetch(...args);
  loginEngineInPty=(...args)=>globalThis.__stubLogin(...args);
  clearUsageSnapshot=()=>globalThis.__stubClearUsage();
  showToast=(...args)=>globalThis.__stubToast(...args);
  refreshAuthAccounts=(...args)=>globalThis.__stubRefreshAuth(...args);
  syncControlsUI=()=>{};
  refreshAccountRows=()=>{};
  redrawUsageView=()=>{};
  refreshOverview=()=>{};
  Object.assign(globalThis,{state,renderAccountRows,handleAccountAction});`;
  assert.ok(js.includes('  init();'));
  vm.runInNewContext(js.replace('  init();', injected), context);

  context.state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', logged_in: true, active_site: 'International',
    rebind: { enabled: true, allow_default: false } }];
  context.state.customProviders = [];
  context.state.uiPrefs = {};
  context.state.gatewayBindings = {};
  const group = {
    active: 'slot_b',
    items: [
      { id: 'default', name: '默认账号', logged_in: false, site: '' },
      { id: 'slot_a', name: '国际一号', logged_in: true, site: 'International', duplicate_binding: true, duplicate_peers: ['国际二号'] },
      { id: 'slot_b', name: '国际二号', logged_in: true, site: 'International' },
      { id: 'slot_c', name: '未登录号', logged_in: false, site: 'International' }
    ]
  };
  const rows = context.renderAccountRows('workbuddy', group, 'official');
  assert.match(
    rows,
    /<span class="subtle-tag is-warn" data-account-duplicate="1">与「国际二号」重复绑定<\/span>/,
    '重复绑定槽位应显示 .subtle-tag.is-warn 重复绑定提醒'
  );
  assert.match(
    rows,
    /data-account-action="rebind" data-account-id="slot_a"[^>]*>换绑<\/button>/,
    '已登录的非 default 槽位应提供一步「换绑」按钮'
  );
  assert.match(rows, /data-account-action="rebind" data-account-id="slot_b"[^>]*>换绑<\/button>/);
  assert.doesNotMatch(rows, /data-account-action="rebind" data-account-id="slot_c"/, '未登录槽位不应显示换绑');
  assert.doesNotMatch(rows, /data-account-action="rebind" data-account-id="default"/, '默认槽位不应显示换绑');

  context.state.engineAccounts = {
    workbuddy: {
      active: 'slot_b',
      items: [
        { id: 'default', name: '默认账号', logged_in: false, site: '' },
        { id: 'slot_a', name: '国际一号', logged_in: true, site: 'International' },
        { id: 'slot_b', name: '国际二号', logged_in: true, site: 'International' }
      ]
    }
  };
  context.state.accountQuotas = {
    workbuddy: { accounts: [{ account_id: 'slot_a', logged_in: true }, { account_id: 'slot_b', logged_in: true }] }
  };
  context.state.selectedEngine = 'workbuddy';
  const button = { dataset: { accountId: 'slot_a', accountAction: 'rebind' }, disabled: false };
  const panel = { dataset: { engine: 'workbuddy' }, isConnected: false, querySelector: () => null };
  await context.handleAccountAction(panel, button);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(calls.api.length, 2);
  assert.equal(calls.api[0][0], '/api/engine-accounts/workbuddy/rebind');
  assert.equal(calls.api[0][1].method, 'POST');
  assert.deepEqual(JSON.parse(calls.api[0][1].body), { account: 'slot_a' });
  assert.equal(calls.api.filter(([url]) => url === '/api/engine-accounts/workbuddy/rebind').length, 1,
    '换绑接口只能调用一次');
  assert.equal(calls.api[1][0], '/api/usage/summary?days=7&force_quota=true');
  assert.deepEqual(Object.keys(calls.api[1][1]), ['silent']);
  assert.equal(calls.api[1][1].silent, true, '换绑后应后台强刷最新用量摘要');
  assert.equal(calls.clearUsage, 1, '换绑应清理用量与配额缓存');
  assert.ok(
    calls.toasts.some(args => /已清理旧登录态/.test(String(args[0])) && /终端中重新扫码登录/.test(String(args[0]))),
    '国内站换绑应提示清理旧登录态并在终端重新扫码登录（国际站无痕提示由上方 PTY 契约覆盖）'
  );
  assert.deepEqual(calls.login, [['workbuddy', 'slot_a']], '换绑后应直接打开该槽位登录终端');
  assert.equal(context.state.returnAccountPanel, 'workbuddy');
  const accounts = context.state.accountQuotas.workbuddy.accounts;
  assert.equal(accounts.some(item => item.account_id === 'slot_a'), false, '应移除旧槽位配额缓存');
  assert.equal(accounts.some(item => item.account_id === 'slot_b'), true);
  assert.equal(button.disabled, false);
}

Promise.resolve()
  .then(runPtySlice)
  .then(runSettingsSlice)
  .then(() => console.log('WorkBuddy 国际站无痕防串号、重复绑定提醒与一步换绑契约通过'))
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
