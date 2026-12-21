'use strict';
// 推送设置专项：无需构建 app.js，直接拼接 static/src 契约；构建后仍可重复运行。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const shell = read('static/src/10_shell_threads.js');
const settings = read('static/src/40_settings_history.js');
const css = read('static/app.css');
const source = [shell, settings].join('\n');

// 1. 源码契约与 CSS 配平：未构建时也能独立执行。
assert.match(shell, /function detectPushEnv\s*\(/, 'B1 应提供 detectPushEnv');
assert.match(shell, /function loadPushConfig\s*\(/, 'B1 应提供 loadPushConfig');
for (const name of ['subscribeWebPush', 'unsubscribeWebPush', 'removePushSubscription', 'savePushSettings', 'sendPushTest']) {
  assert.match(shell, new RegExp(`function ${name}\\s*\\(`), `B1 缺少 ${name}`);
  assert.match(settings, new RegExp(`typeof ${name}\\s*(?:!==|===)\\s*'function'`), `UI 应安全访问 ${name}`);
}
const general = settings.slice(settings.indexOf("default:return `"), settings.indexOf('<div class="setting-group-label">CLI 监控与辅助'));
const inputSection = general.indexOf('输入方式');
assert.ok(inputSection > 0, '通用设置缺少输入方式分区');
assert.ok(general.indexOf('按 Enter 发送消息', inputSection) > inputSection, '通用设置缺少按 Enter 发送消息');
assert.match(general, /settingToggle\('按 Enter 发送消息'[\s\S]*?settingChoice\('待办发送后切换对话'[\s\S]*?\)}<\/div>/, '输入方式分区应在待办切换选择后结束');
assert.doesNotMatch(general, /页面内完成提醒|系统桌面通知/, '通用页不得再包含站内/桌面提醒开关');
assert.doesNotMatch(general, /pushSettingsBlock|imChannelsBlock/, '通用页不得再包含推送或 IM 聊天通道区块');
const channelsStart = settings.indexOf("case 'channels':");
assert.ok(channelsStart > 0, '设置内容缺少 channels 页签分支');
const channels = settings.slice(channelsStart, settings.indexOf("case 'auth':", channelsStart));
assert.match(channels, /站内与桌面提醒/, 'channels 页必须包含站内与桌面提醒分区');
assert.match(channels, /页面内完成提醒/, 'channels 页必须包含页面内完成提醒开关');
assert.match(channels, /系统桌面通知/, 'channels 页必须包含系统桌面通知开关');
assert.match(channels, /id="pushSettingsBlock"[\s\S]*?renderPushSettingsBlock\(\)/, 'channels 页必须包含本设备推送块');
assert.match(channels, /id="imChannelsBlock"[\s\S]*?renderImChannelsBlock/, 'channels 页必须包含 IM 聊天通道块');
assert.match(settings, /if\(tab==='channels'\)\{[\s\S]*?void refreshPushSettingsBlock\(false\);/, '设置页打开后应异步局部刷新推送块');
assert.doesNotMatch(settings, /build_app_js|globalThis\[invoke\]/);

// 待办发送后切换对话：通用页「输入方式」组紧跟按 Enter 开关，分段选择默认 Enter。
const sendModeChoice = settings.indexOf("settingChoice('待办发送后切换对话','send_next_mode',getSendNextMode(),[['enter','Enter'],['ctrl_enter','Ctrl+Enter'],['off','关闭']]");
const enterTogglePos = general.indexOf("settingToggle('按 Enter 发送消息'");
assert.match(settings, /function getSendNextMode\s*\(/, '缺少 getSendNextMode 读取函数');
assert.ok(sendModeChoice > 0, '通用设置缺少待办发送后切换对话分段选择');
assert.ok(enterTogglePos > 0 && sendModeChoice > enterTogglePos, '待办切换选择应紧跟按 Enter 开关之后');
assert.ok(general.indexOf('输入方式') > 0 && general.indexOf('输入方式') < enterTogglePos, '待办切换选择应位于输入方式分组内');
assert.doesNotMatch(settings, /function normalizeSendNextMode\b/, 'normalizeSendNextMode 归 B 路模块，本文件不得重复定义');
assert.match(settings, /key==='send_next_mode'[\s\S]{0,300}localStorage\.setItem\('tailai:send_next_mode'/, '点击分支应持久化 tailai:send_next_mode');
assert.match(settings, /key==='send_next_mode'[\s\S]{0,300}typeof syncComposerActions==='function'\)\s*syncComposerActions\(\)/, '点击后应安全同步输入框文案提示');


let depth = 0;
const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
for (const char of cssWithoutComments) {
  if (char === '{') depth++;
  if (char === '}') depth--;
  assert.ok(depth >= 0, 'CSS 花括号顺序错误');
}
assert.equal(depth, 0, 'CSS 花括号未配平');
assert.equal((cssWithoutComments.match(/\{/g) || []).length, (cssWithoutComments.match(/\}/g) || []).length);
assert.match(cssWithoutComments, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.push-settings-block\s+:is\(input,\s*select\)\s*\{[^}]*font-size:\s*13px\s*!important/, '移动端输入框桌面基线应为 13px');
assert.match(cssWithoutComments, /\.push-settings-block\s+:is\(input,\s*select\)\s*\{[^}]*font-size:\s*13px;/, '基础输入规则桌面基线应为 13px');
assert.match(cssWithoutComments, /@media\s*\(pointer:\s*coarse\)[\s\S]*?:root:not\(\.is-apple-touch\)[\s\S]*?font-size:\s*13\.5px\s*!important/, '非苹果触屏输入应自适应为 13.5px');
assert.match(cssWithoutComments, /:root\.is-apple-touch[\s\S]*?font-size:\s*16px\s*!important/, '苹果触屏文本输入应固定 16px 防放大');
assert.match(cssWithoutComments, /@media\s*\(max-width:\s*1180px\)/, '缺少 iPad / 窄屏适配');
assert.match(cssWithoutComments, /@media\s*\(max-width:\s*380px\)/, '缺少 320px 窄屏适配');
assert.match(cssWithoutComments, /:root\[data-theme="dark"\]\s+\.push-settings-block/, '缺少暗色主题变量');
assert.match(cssWithoutComments, /\.push-settings-block\s+\{[\s\S]*?min-width:\s*0;[\s\S]*?max-width:\s*100%;/, '推送块缺少防溢出约束');
for (const id of ['pushSettingsBlock', 'pushExternalChannels', 'pushEventPills', 'pushPwaGuide', 'pushSubscribeBtn', 'pushTestBtn']) {
  assert.ok(settings.includes(`id="${id}"`) || (id === 'pushPwaGuide' && settings.includes('id=\\"pushPwaGuide\\"')), `缺少 DOM ID：${id}`);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
}
function createVm({ua, platform = 'MacIntel', touches = 5, standalone = false, secure = true, storedSubId = '', storedNextMode = '', notificationPermission = 'default'} = {}) {
  const NotificationCtor = function Notification() {};
  NotificationCtor.permission = notificationPermission;
  NotificationCtor.requestPermission = function () { return Promise.resolve(this.permission); };
  const sandbox = {
    state: {uiPrefs: {}, localPushEndpoint: ''},
    navigator: {platform, userAgent: ua || '', maxTouchPoints: touches, standalone},
    window: {isSecureContext: secure, navigator: {platform, userAgent: ua || '', maxTouchPoints: touches}, matchMedia: () => ({matches: standalone})},
    isSecureContext: secure,
    Notification: NotificationCtor,
    PushManager: function PushManager() {},
    serviceWorker: {},
    location: {origin: 'https://ai.example.com'},
    localStorage: {getItem: key => key === 'tailai_push_sub_id' ? storedSubId : key === 'tailai:send_next_mode' ? storedNextMode : null},
    document: {readyState: 'loading', addEventListener() {}, documentElement: {dataset: {}}, activeElement: null, getElementById: () => null, querySelector: () => null},
    $: id => sandbox.document.getElementById(id),
    showToast() {},
    escapeHtml,
    console,
  };
  sandbox.navigator.serviceWorker = sandbox.serviceWorker;
  vm.createContext(sandbox);
  // 与 build_app_js.mjs 一致：所有源码位于 strict IIFE，桥接函数绝不是 globalThis 属性。
  const wrapped = `(() => {'use strict';\n${source}\n;globalThis.pushTestApi={state,detectPushEnv,renderPushSettingsBlock,getSendNextMode,refreshPushSettingsBlock,handlePushSettingsClick,handlePushSettingsForm,pushSettingsPatch,pushLocalSubscription,subscribeWebPush,toggleInboxNotify,requestNotificationPermission,notificationPermissionErrorText,__setHooks(hooks){if(Object.hasOwn(hooks,'detectPushEnv'))detectPushEnv=hooks.detectPushEnv;if(Object.hasOwn(hooks,'loadPushConfig'))loadPushConfig=hooks.loadPushConfig;if(Object.hasOwn(hooks,'subscribeWebPush'))subscribeWebPush=hooks.subscribeWebPush;if(Object.hasOwn(hooks,'unsubscribeWebPush'))unsubscribeWebPush=hooks.unsubscribeWebPush;if(Object.hasOwn(hooks,'sendPushTest'))sendPushTest=hooks.sendPushTest;if(Object.hasOwn(hooks,'removePushSubscription'))removePushSubscription=hooks.removePushSubscription;if(Object.hasOwn(hooks,'savePushSettings'))savePushSettings=hooks.savePushSettings;if(Object.hasOwn(hooks,'saveUiPrefs'))saveUiPrefs=hooks.saveUiPrefs;if(Object.hasOwn(hooks,'paintInbox'))paintInbox=hooks.paintInbox;if(Object.hasOwn(hooks,'refreshPushSettingsBlock'))refreshPushSettingsBlock=hooks.refreshPushSettingsBlock;}};})()`;
  new vm.Script(wrapped, {filename: 'push-src-iife.js'}).runInContext(sandbox);
  assert.equal(sandbox.subscribeWebPush, undefined, 'IIFE 内桥接函数不得泄漏到 globalThis');
  return {sandbox, api: sandbox.pushTestApi};
}

// 为权限与订阅专项构造可控的 Service Worker 和网络回执。
function configurePushVm(vmInstance, {existingSubscription = null, config = null} = {}) {
  const {sandbox, api} = vmInstance;
  const calls = {permission: 0, config: 0, subscribe: 0, unsubscribe: 0, register: 0, posts: []};
  const toasts = [];
  sandbox.showToast = text => toasts.push(text);
  let currentPermission = sandbox.Notification.permission;
  Object.defineProperty(sandbox.Notification, 'permission', {get: () => currentPermission, configurable: true});
  sandbox.Notification.requestPermission = function () {
    calls.permission++;
    currentPermission = 'granted';
    return Promise.resolve('granted');
  };
  const subscription = existingSubscription || {
    endpoint: 'https://push.example.test/new-subscription',
    toJSON: () => ({keys: {p256dh: 'new-p256dh', auth: 'new-auth'}}),
    getKey: () => null,
  };
  const registration = {
    active: {},
    pushManager: {
      async getSubscription() { return existingSubscription; },
      async subscribe(options) {
        calls.subscribe++;
        sandbox.lastSubscribeOptions = options;
        return subscription;
      },
    },
  };
  const serviceWorker = {
    async getRegistration() { return registration; },
    async register(url) { calls.register++; sandbox.lastRegisterUrl = url; return registration; },
    ready: Promise.resolve(registration),
  };
  sandbox.serviceWorker = serviceWorker;
  sandbox.navigator.serviceWorker = serviceWorker;
  sandbox.window.PushManager = sandbox.PushManager;
  const pushConfig = config || {vapid_public_key: 'key', web_push_enabled: true, subscriptions: []};
  sandbox.fetch = async (url, options = {}) => {
    if (url === '/api/push/config') {
      calls.config++;
      return {ok: true, headers: {get: () => null}, json: async () => pushConfig};
    }
    if (url === '/api/push/subscriptions' && options.method === 'POST') {
      calls.posts.push(JSON.parse(options.body));
      return {ok: true, headers: {get: () => null}, json: async () => ({subscription: {id: 'sub-ipad'}})};
    }
    throw new Error('未预期的网络请求：' + url);
  };
  api.__setHooks({
    saveUiPrefs: patch => Object.assign(api.state.uiPrefs, patch),
    paintInbox() {},
  });
  return {calls, toasts, registration, serviceWorker, subscription, pushConfig};
}

// 等待用户点击后自动增强的异步订阅完成，不依赖固定延时。
async function waitForPushPost(calls) {
  for (let attempt = 0; attempt < 100 && !calls.posts.length; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.posts.length, '自动增强调用应完成订阅并上报服务端');
}

(async () => {
  // 2. iPadOS 桌面 UA 识别与 standalone HTTPS 推送能力。
  const ipadUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
  const tablet = createVm({ua: ipadUa});
  const ipadEnv = tablet.api.detectPushEnv();
  assert.equal(ipadEnv.isAppleTouch, true);
  assert.equal(ipadEnv.isStandalone, false);
  assert.equal(ipadEnv.reasonCode, 'ios_need_pwa');
  const pwa = createVm({ua: ipadUa, standalone: true, secure: true});
  const pwaEnv = pwa.api.detectPushEnv();
  assert.equal(pwaEnv.isStandalone, true);
  assert.equal(pwaEnv.isSecureContext, true);
  assert.equal(pwaEnv.canWebPush, true);
  assert.equal(pwaEnv.reasonCode, 'ok');

  // 3.5 待办发送后切换对话偏好：默认 Enter，仅白名单合法，其余回退。
  assert.equal(createVm().api.getSendNextMode(), 'enter', '未存储时应回退默认 Enter');
  assert.equal(createVm({storedNextMode: 'enter'}).api.getSendNextMode(), 'enter');
  assert.equal(createVm({storedNextMode: 'ctrl_enter'}).api.getSendNextMode(), 'ctrl_enter');
  assert.equal(createVm({storedNextMode: 'off'}).api.getSendNextMode(), 'off');
  assert.equal(createVm({storedNextMode: 'weird'}).api.getSendNextMode(), 'enter', '非法值应回退默认 Enter');
  const brokenStoreVm = createVm();
  Object.defineProperty(brokenStoreVm.sandbox, 'localStorage', {get() { throw new Error('存储被禁用'); }});
  assert.equal(brokenStoreVm.api.getSendNextMode(), 'enter', 'localStorage 异常时不得抛出并回退默认 Enter');


  // 3. 各状态渲染：无配置骨架、PWA 引导、设备列表、外部渠道折叠与默认网址。
  tablet.sandbox.document.getElementById = id => id === 'pushSettingsBlock' ? {innerHTML: '', querySelector: () => null, contains: () => false, getBoundingClientRect: () => ({top: 0}), scrollIntoView() {}} : null;
  const empty = tablet.api.renderPushSettingsBlock();
  assert.match(empty, /id="pushPwaGuide"/);
  assert.match(empty, /使用 Safari 打开本站 HTTPS 入口/);
  assert.match(empty, /添加到主屏幕/);
  assert.match(empty, /从桌面图标打开本页/);
  assert.match(empty, /id="pushExternalChannels" class="setting-fold push-external-fold"(?! open)/);
  // iPad 非 PWA 仍保留开启入口，点击后由 B1 展示主屏引导，不因空配置锁死。
  assert.match(empty, /id="pushSubscribeBtn"(?![^>]* disabled)/);
  assert.match(empty, /value="https:\/\/ai\.npu365\.com"/);  // privacy-audit: ignore
  assert.doesNotMatch(empty, /id="pushDeviceTitle"/, '无设备时不显示空列表');

  const attack = '\"><img src=x onerror=alert(1)><script>alert(2)</script>';
  const config = {
    ok: true, web_push_ready: true, vapid_public_key: 'key', web_push_enabled: true,
    public_base_url: attack,
    events: {done: false, needs_confirm: true, error: true, dots: true, pc_done: true},
    bark: {enabled: true, configured: true, url_masked: attack, group: attack, sound: attack, level: 'passive'},
    webhook: {enabled: false, configured: true, url_masked: attack, secret_configured: true, format: 'feishu'},
    subscriptions: [{id: 'sub-1', label: attack, platform: attack, endpoint_host: attack, endpoint_masked: attack, last_error: attack}],
  };
  tablet.api.state.pushConfig = config;
  tablet.api.state.localPushEndpoint = 'https://push.example.test/' + attack;
  const loaded = tablet.api.renderPushSettingsBlock();
  assert.match(loaded, /id="pushExternalChannels"[^>]*class="setting-fold push-external-fold"(?! open)/);
  assert.match(loaded, /id="pushDeviceTitle"/);
  assert.match(loaded, /当前设备/);
  assert.match(loaded, /最近错误：/);
  assert.match(loaded, /data-push-event="done" aria-pressed="false"/);
  assert.match(loaded, /data-push-event="needs_confirm" aria-pressed="true"/);
  assert.match(loaded, /已开启本设备推送/);
  assert.match(loaded, /关闭本设备推送/);
  assert.doesNotMatch(loaded, /<img\b|<script\b/, '渲染字段必须转防 XSS');
  const loadedWithoutAttributeValues = loaded.replace(/="[^"]*"/g, '');
  assert.doesNotMatch(loadedWithoutAttributeValues, /<[^>]*\son\w+\s*=/i, '不得出现真实标签中的事件处理属性');
  assert.match(loaded, /&lt;img src=x onerror=alert\(1\)&gt;/);
  for (const field of ['pushBarkUrl', 'pushBarkGroup', 'pushBarkLevel', 'pushBarkSound', 'pushWebhookUrl', 'pushWebhookFormat', 'pushWebhookSecret', 'pushPublicBaseUrl']) {
    assert.ok(loaded.includes(`id="${field}"`), `外部渠道字段缺失：${field}`);
  }
  assert.match(loaded, /placeholder="&quot;&gt;&lt;img/, '脱敏地址仅可放在转义后的 placeholder');
  assert.match(loaded, /data-push-clear="bark"/);
  assert.match(loaded, /data-push-clear="webhook"/);
  assert.match(loaded, /data-push-remove="sub-1"/);
  assert.match(loaded, /timeSensitive[\s\S]*?可穿透专注模式[\s\S]*?默认[\s\S]*?静默/);
  // 首次加载 / 无订阅时，只要环境支持且已有 VAPID 公钥就不能禁用开启按钮。
  pwa.api.state.pushConfig = {events: {}, subscriptions: []};
  const pwaHtml = pwa.api.renderPushSettingsBlock();
  assert.doesNotMatch(pwaHtml, /id="pushPwaGuide"/);
  assert.match(pwaHtml, /id="pushSubscribeBtn"(?![^>]* disabled)/);
  pwa.api.state.pushConfig = {web_push_ready: true, vapid_public_key: 'key', events: {}, subscriptions: []};
  assert.match(pwa.api.renderPushSettingsBlock(), /id="pushSubscribeBtn"(?![^>]* disabled)/);

  // 桥接缺失时不得抛错，独立容错。
  const standaloneVm = createVm({ua: 'Mozilla/5.0', platform: 'Linux x86_64', touches: 0, secure: false});
  standaloneVm.api.__setHooks({loadPushConfig: undefined});
  assert.doesNotThrow(() => standaloneVm.api.renderPushSettingsBlock());
  assert.match(standaloneVm.api.renderPushSettingsBlock(), /需 HTTPS/);
  await standaloneVm.api.refreshPushSettingsBlock(false);

  // 多台 Apple 设备同 host：订阅 ID 必须优先于域名兜底，禁止误认第一条。
  const appleDevices = {subscriptions: [
    {id: 'ipad-id', label: 'iPad', endpoint_host: 'web.push.apple.com'},
    {id: 'iphone-id', label: 'iPhone', endpoint_host: 'web.push.apple.com'},
  ]};
  pwa.api.state.localPushSubId = 'iphone-id';
  pwa.api.state.localPushEndpoint = 'https://web.push.apple.com/shared';
  assert.equal(pwa.api.pushLocalSubscription(appleDevices).id, 'iphone-id');
  pwa.api.state.localPushSubId = '';
  assert.equal(pwa.api.pushLocalSubscription(appleDevices), null, '同 host 多设备且无 ID 时不得模糊匹配');
  pwa.api.state.localPushEndpoint = 'https://web.push.apple.com/ipad-only';
  assert.equal(pwa.api.pushLocalSubscription({subscriptions: [appleDevices.subscriptions[0]]}).id, 'ipad-id');
  pwa.api.state.localPushSubId = 'ipad-id';
  assert.equal(pwa.api.pushLocalSubscription(appleDevices).id, 'ipad-id');
  pwa.api.state.localPushSubId = '';

  // 4. 异步刷新不改变其它设置节点，并保留折叠状态。
  let resolveConfig, requested = false, block = null;
  const settingsPane = {dataset: {tab: 'channels'}};
  const fold = {open: true};
  tablet.sandbox.document.getElementById = id => ({pushSettingsBlock: block, settingsPane, pushExternalChannels: fold}[id] || null);
  block = {innerHTML: '', querySelector: () => ({open: true}), contains: () => false, getBoundingClientRect: () => ({top: 20}), scrollIntoView() {}};
  tablet.api.__setHooks({loadPushConfig: force => {
    tablet.sandbox.requestedForce = force;
    return new Promise(resolve => {tablet.sandbox.resolvePush = resolve;});
  }});
  const pending = tablet.api.refreshPushSettingsBlock(false);
  requested = tablet.sandbox.requestedForce === false;
  assert.equal(requested, true);
  assert.equal(block.innerHTML, '', '等待配置时不应提前重绘');
  tablet.sandbox.resolvePush({...config, bark: {...config.bark, enabled: false}, webhook: {...config.webhook, enabled: true}});
  await pending;
  assert.ok(block.innerHTML.includes('已开启本设备推送'));
  assert.equal(fold.open, true, '局部刷新必须保留折叠状态');
  assert.equal(tablet.api.state.pushConfig.webhook.enabled, true);

  // 5. 表单契约：已配置地址留空保持不变，Secret 留空不覆盖；事件开关即时保存。
  const makeForm = elements => ({dataset: {pushForm: 'bark'}, elements});
  const barkPatch = tablet.api.pushSettingsPatch(makeForm({url: {value: ''}, group: {value: ' CrewDeck '}, level: {value: 'active'}, sound: {value: 'bell'}}), 'bark');
  assert.deepEqual(JSON.parse(JSON.stringify(barkPatch)), {bark: {enabled: false, group: 'CrewDeck', level: 'active', sound: 'bell'}});
  tablet.api.state.pushConfig = {...tablet.api.state.pushConfig, bark: {...tablet.api.state.pushConfig.bark, configured: false}};
  const clearedBark = tablet.api.pushSettingsPatch(makeForm({url: {value: ''}, group: {value: ''}, level: {value: 'active'}, sound: {value: ''}}), 'bark');
  assert.equal(clearedBark.bark.url, '', '未配置时空地址应提交');
  // 清空按钮只标记意图；输入新地址后由 input 监听移除标记。
  for (const channel of ['bark', 'webhook']) {
    const form = makeForm({url: {value: 'https://old.example/push'}, group: {value: ''}, level: {value: 'active'}, sound: {value: ''}, format: {value: 'generic'}, secret: {value: ''}});
    form.dataset.pushForm = channel;
    const input = form.elements.url;
    const clearButton = {dataset: {pushClear: channel}, disabled: false, closest: () => form};
    await tablet.api.handlePushSettingsClick(clearButton);
    assert.equal(input.value, '');
    assert.equal(form.dataset.clearUrl, '1');
    const patch = tablet.api.pushSettingsPatch(form, channel);
    assert.equal(patch[channel].clear_url, true);
    assert.equal(Object.hasOwn(patch[channel], 'url'), false, '清空不得提交空 url 覆盖');
    input.value = 'https://new.example/push';
    delete form.dataset.clearUrl;
    assert.equal(Object.hasOwn(tablet.api.pushSettingsPatch(form, channel)[channel], 'clear_url'), false);
  }
  assert.match(settings, /field\.name==='url' && field\.value\.trim\(\).*delete field\.form\.dataset\.clearUrl/, '输入新地址应取消清空标记');
  tablet.api.__setHooks({
    loadPushConfig: async () => tablet.api.state.pushConfig,
    savePushSettings: async patch => {tablet.sandbox.lastPatch = patch;return tablet.api.state.pushConfig;},
  });
  const eventButton = {dataset: {pushEvent: 'dots'}, disabled: false, getAttribute: () => 'true', setAttribute(name, value) {this[name] = value;}, classList: {toggle() {}}, closest: () => null};
  await tablet.api.handlePushSettingsClick(eventButton);
  assert.equal(tablet.sandbox.lastPatch.events.dots, false);
  assert.equal(tablet.api.state.pushConfig.events.dots, false);
  tablet.sandbox.__actions = [];
  tablet.sandbox.__subscribeResult = {ok: true};
  tablet.api.__setHooks({
    subscribeWebPush: async () => {tablet.sandbox.__actions.push(['subscribe']);return tablet.sandbox.__subscribeResult;},
    unsubscribeWebPush: async () => {tablet.sandbox.__actions.push(['unsubscribe']);},
    sendPushTest: async (channel, id) => {tablet.sandbox.__actions.push(['test', channel, id]);return {ok: true, results: []};},
    removePushSubscription: async id => {tablet.sandbox.__actions.push(['remove', id]);},
  });
  const button = dataset => ({dataset, disabled: false, isConnected: false, textContent: '', closest: () => null});
  tablet.sandbox.toasts = [];
  tablet.sandbox.showToast = text => tablet.sandbox.toasts.push(text);
  tablet.api.state.pushConfig = {web_push_ready: true, events: {}, subscriptions: []};
  tablet.api.state.localPushEndpoint = '';
  tablet.sandbox.__subscribeResult = {endpoint: 'https://push.example.test/valid-subscription'};
  // IIFE 内直接调用 subscribe / test / remove，绝不依赖 globalThis 桥接。
  await tablet.api.handlePushSettingsClick(button({pushAction: 'subscribe'}));
  assert.ok(tablet.sandbox.__actions.some(item => item[0] === 'subscribe'));
  assert.match(tablet.api.renderPushSettingsBlock(), /本设备推送已开启/);
  assert.match(tablet.api.renderPushSettingsBlock(), /class="push-action-status"/);
  assert.ok(tablet.sandbox.toasts.includes('本设备推送已开启'));
  tablet.api.state.pushConfig = {...tablet.api.state.pushConfig, subscriptions: [{id: 'sub-1', label: '当前测试设备', is_current: true}]};
  tablet.api.state.localPushSubId = 'sub-1';
  tablet.api.state.localPushEndpoint = 'https://push.example.test/valid-subscription';
  await tablet.api.handlePushSettingsClick(button({pushAction: 'test'}));
  assert.ok(tablet.sandbox.__actions.some(item => item[0] === 'test' && item[1] === 'web_push' && item[2] === 'sub-1'));
  await tablet.api.handlePushSettingsClick(button({pushAction: 'test', channel: 'bark'}));
  assert.ok(tablet.sandbox.__actions.some(item => item[0] === 'test' && item[1] === 'bark' && item[2] === ''));
  await tablet.api.handlePushSettingsClick(button({pushAction: 'test', channel: 'webhook'}));
  assert.ok(tablet.sandbox.__actions.some(item => item[0] === 'test' && item[1] === 'webhook' && item[2] === ''));
  await tablet.api.handlePushSettingsClick(button({pushRemove: 'sub-1'}));
  assert.ok(tablet.sandbox.__actions.some(item => item[0] === 'remove' && item[1] === 'sub-1'));

  // 权限拒绝返回 null 不得误报成功；结果列表中的失败项须如实展示并跨重绘保留。
  tablet.api.state.pushConfig = {web_push_ready: true, events: {}, subscriptions: []};
  tablet.api.state.localPushSubId = '';
  tablet.api.state.localPushEndpoint = '';
  tablet.sandbox.__subscribeResult = null;
  await tablet.api.handlePushSettingsClick(button({pushAction: 'subscribe'}));
  assert.doesNotMatch(tablet.api.renderPushSettingsBlock(), /本设备推送已开启/);
  assert.match(tablet.api.renderPushSettingsBlock(), /本设备推送未开启/);
  assert.match(tablet.api.renderPushSettingsBlock(), /class="push-action-status is-error"/);
  tablet.sandbox.toasts = [];
  tablet.sandbox.showToast = text => tablet.sandbox.toasts.push(text);
  tablet.api.__setHooks({sendPushTest: async () => ({ok: true, results: [{ok: false, error: 'Bark 密钥无效'}]})});
  await tablet.api.handlePushSettingsClick(button({pushAction: 'test', channel: 'bark'}));
  assert.match(tablet.api.renderPushSettingsBlock(), /Bark 密钥无效/);
  assert.ok(tablet.sandbox.toasts.includes('Bark 密钥无效'));

  // 6. 专项 A：iPad 主屏首次授权只请求一次，自动增强不再申请权限。
  const firstGrant = createVm({ua: ipadUa, standalone: true});
  const firstPush = configurePushVm(firstGrant);
  await firstGrant.api.toggleInboxNotify();
  assert.equal(firstPush.calls.permission, 1, '首次点击只允许同步申请一次通知权限');
  await waitForPushPost(firstPush.calls);
  assert.equal(firstPush.calls.permission, 1, '自动增强不得再次调用 requestPermission');
  assert.equal(firstPush.calls.subscribe, 1);
  assert.equal(firstGrant.api.state.uiPrefs.browser_notify, true);
  assert.equal(firstPush.calls.posts[0].endpoint, firstPush.subscription.endpoint);
  assert.equal(firstGrant.api.state.lastPushPermissionError, '');
  assert.ok(firstPush.toasts.every(text => !text.includes('检查浏览器设置')));

  // 专项 B：已授权直接订阅；空配置对象仍须拉取 VAPID 公钥。
  const grantedVm = createVm({ua: ipadUa, standalone: true, notificationPermission: 'granted'});
  const grantedPush = configurePushVm(grantedVm);
  grantedVm.api.state.pushConfig = {};
  const grantedSub = await grantedVm.api.subscribeWebPush();
  assert.equal(grantedSub.endpoint, grantedPush.subscription.endpoint);
  assert.equal(grantedPush.calls.permission, 0, '已授权时严禁重复申请权限');
  assert.ok(grantedPush.calls.config >= 1, '空配置对象应触发 /api/push/config');
  assert.equal(grantedPush.calls.posts.length, 1);

  // 专项 C：系统拒绝时提供 iPad 系统设置与重新添加到主屏幕的精准指引。
  const deniedVm = createVm({ua: ipadUa, standalone: true, notificationPermission: 'denied'});
  const deniedPush = configurePushVm(deniedVm);
  assert.equal(deniedVm.api.detectPushEnv().notificationPermission, 'denied');
  assert.equal(await deniedVm.api.subscribeWebPush(), null);
  const deniedSubscribeText = deniedVm.api.state.lastPushPermissionError;
  await deniedVm.api.toggleInboxNotify();
  const deniedToggleText = deniedVm.api.state.lastPushPermissionError;
  for (const text of [deniedSubscribeText, deniedToggleText]) {
    assert.match(text, /设置 → 通知 → CrewDeck/);
    assert.match(text, /添加到主屏幕/);
    assert.doesNotMatch(text, /检查浏览器设置/);
  }
  assert.equal(deniedPush.calls.permission, 0);
  assert.equal(deniedPush.calls.posts.length, 0);
  assert.equal(deniedVm.api.state.uiPrefs.browser_notify, undefined);

  // 专项 D：已有完整本地订阅时直接复用，只上报而不二次 subscribe。
  const reuseVm = createVm({ua: ipadUa, standalone: true, notificationPermission: 'granted'});
  const existingSubscription = {
    endpoint: 'https://web.push.apple.com/existing-subscription',
    toJSON: () => ({keys: {p256dh: 'existing-p256dh', auth: 'existing-auth'}}),
    getKey: () => null,
    async unsubscribe() { throw new Error('有效订阅不得退订'); },
  };
  const reusePush = configurePushVm(reuseVm, {existingSubscription});
  const reused = await reuseVm.api.subscribeWebPush();
  assert.equal(reused, existingSubscription);
  assert.equal(reusePush.calls.subscribe, 0, '已有订阅不得二次 subscribe');
  assert.equal(reusePush.calls.posts.length, 1);
  assert.equal(reusePush.calls.posts[0].endpoint, existingSubscription.endpoint);
  assert.deepEqual(reusePush.calls.posts[0].keys, {p256dh: 'existing-p256dh', auth: 'existing-auth'});

  // 真实浏览器只读属性回归：授权结果不回写，自动增强也不依赖 permission 变为 granted。
  const readonlyVm = createVm({ua: ipadUa, standalone: true});
  let currentPerm = 'default';
  Object.defineProperty(readonlyVm.sandbox.Notification, 'permission', {get: () => currentPerm, configurable: true});
  assert.throws(() => { readonlyVm.sandbox.Notification.permission = 'denied'; }, TypeError, '只读 getter 必须拒绝赋值');
  const readonlyPush = configurePushVm(readonlyVm);
  readonlyVm.sandbox.Notification.requestPermission = function () {
    readonlyPush.calls.permission++;
    return Promise.resolve('granted');
  };
  const readonlyResult = await readonlyVm.api.requestNotificationPermission(readonlyVm.sandbox.Notification);
  assert.deepEqual(JSON.parse(JSON.stringify(readonlyResult)), {permission: 'granted', error: ''});
  assert.equal(readonlyVm.sandbox.Notification.permission, 'default');
  await readonlyVm.api.toggleInboxNotify();
  await waitForPushPost(readonlyPush.calls);
  assert.equal(readonlyPush.calls.permission, 2, '辅助函数与开关各申请一次，增强订阅不得再次申请');
  assert.equal(readonlyVm.sandbox.Notification.permission, 'default', '不得试图回写只读权限属性');
  assert.equal(readonlyVm.api.state.uiPrefs.browser_notify, true);

  // 权限辅助函数：兼容对象型 Notification、Promise 与旧版回调，且不吞掉异常。
  const objectVm = createVm({ua: ipadUa, standalone: true});
  objectVm.sandbox.Notification = {permission: 'default', requestPermission: callback => { callback('granted'); }};
  assert.equal(objectVm.api.detectPushEnv().notificationPermission, 'default');
  assert.deepEqual(JSON.parse(JSON.stringify(await objectVm.api.requestNotificationPermission(objectVm.sandbox.Notification))), {permission: 'granted', error: ''});
  const errorVm = createVm({ua: ipadUa, standalone: true});
  errorVm.sandbox.Notification = {permission: 'default', requestPermission() { throw new Error('用户手势已失效'); }};
  const permissionError = await errorVm.api.requestNotificationPermission(errorVm.sandbox.Notification);
  assert.equal(permissionError.permission, 'default', '异常时如实返回当前权限状态，不擅自改写为拒绝');
  assert.match(errorVm.api.notificationPermissionErrorText(errorVm.api.detectPushEnv(), permissionError), /用户手势已失效[\s\S]*直接点击重试/);

  // 构建产物存在时额外确认已包含设置块，避免误用陈旧构建（不生成/修改产物）。
  const builtPath = path.join(root, 'static/app.js');
  if (fs.existsSync(builtPath)) {
    const built = fs.readFileSync(builtPath, 'utf8');
    if (/function renderPushSettingsBlock\b/.test(built)) {
      assert.match(built, /id="pushSettingsBlock"/, '构建产物缺少推送设置块');
    } else {
      console.log('提示：static/app.js 尚未合入推送设置，按约定留待统一构建。');
    }
  }
  console.log('push_notify_ui: IIFE 词法调用、Apple 多设备识别、清空契约、XSS、异步状态、表单保存与 iPad 权限/订阅复用测试通过');
})().catch(error => {console.error(error);process.exitCode = 1;});
