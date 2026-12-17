'use strict';
// 批次 2：Hub Web 客户端更新详情、双通道、忽略隔离、架构推荐与 URL 安全契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
// 使用 100.64.0.0/10 合成边界样例，避免把具体内网实例写入开源测试。
const tailscaleIp = suffix => '100.' + suffix;
const sourcePath = path.join(root, 'static/src/82_native_client_bridge.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const css = fs.readFileSync(path.join(root, 'static/app.css'), 'utf8');
execFileSync(process.execPath, ['--check', sourcePath], { stdio: 'pipe' });

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...items) { items.forEach(item => this.values.add(item)); }
  remove(...items) { items.forEach(item => this.values.delete(item)); }
  contains(item) { return this.values.has(item); }
  toggle(item, force) {
    const next = force === undefined ? !this.values.has(item) : Boolean(force);
    if (next) this.values.add(item); else this.values.delete(item);
    return next;
  }
}
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.classList = new FakeClassList();
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.className = '';
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  insertBefore(node, before) {
    node.parentNode = this;
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, node);
  }
  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  dispatch(type, event) {
    const item = { target: this, preventDefault() {}, stopPropagation() {}, ...(event || {}) };
    for (const handler of this.listeners[type] || []) handler(item);
  }
  click() { this.dispatch('click'); }
  focus() { this.ownerDocument.activeElement = this; }
  querySelectorAll(selector) {
    const result = [];
    const visit = node => {
      for (const child of node.children) {
        if (selector === 'button:not([hidden]), [tabindex="0"]') {
          if ((child.tagName === 'BUTTON' && child.hidden !== true) || child.attributes.tabindex === '0') result.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest() { return null; }
}

function makeContext(options = {}) {
  const storage = new Map(Object.entries(options.storage || {}));
  const calls = [];
  const toasts = [];
  const nodes = [];
  const document = {
    activeElement: null,
    documentElement: new FakeNode('html'),
    body: new FakeNode('body'),
    createElement(tag) {
      const node = new FakeNode(tag);
      node.ownerDocument = document;
      nodes.push(node);
      return node;
    },
    querySelector(selector) {
      const match = /^#([\w-]+)$/.exec(selector);
      if (!match) return null;
      const visit = node => {
        if (node.id === match[1]) return node;
        for (const child of node.children) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      };
      return visit(document.body);
    }
  };
  document.documentElement.classList = new FakeClassList();
  const state = { uiPrefs: { client_update_channel: options.channel || 'stable' }, ...(options.state || {}) };
  const window = {
    location: { origin: options.origin || 'https://hub.example.com', href: (options.origin || 'https://hub.example.com') + '/' },
    TailAINative: options.shell === null ? undefined : {
      protocolVersion: 1,
      platform: options.platform || 'windows',
      arch: options.arch || 'x86_64',
      version: options.version || '1.0.0',
      capabilities: { updater: options.updater !== false },
      ...(options.native || {})
    },
    TailMotion: { markCopySuccess() {} },
    open() {}
  };
  const navigator = options.navigator || { userAgent: 'Mozilla/5.0', platform: 'Win32' };
  const context = {
    window, document, navigator, state, URL, URLSearchParams, Promise, console,
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    apiFetch: async url => {
      calls.push(String(url));
      return options.response || {
        channel: 'stable', auto_notify: true,
        update: { has_update: true, latest_version: '1.1.0', notes: '第一行\n第二行', notes_lines: ['第一行', '第二行'], pub_date: '2026-12-12T10:00:00Z', artifact: { filename: 'TailAI-Setup-1.1.0-x86_64.exe', arch: 'x86_64', size: 1024 } }
      };
    },
    showToast: message => toasts.push(message),
    saveUiPrefs(patch) { Object.assign(state.uiPrefs, patch); }
  };
  vm.runInNewContext(source + `; globalThis.__api = {
    clientNotesLines, clientUpdateNotesText, canAutoNotifyClientUpdate, clientReleaseQueryUrl,
    clientUpdateDismissedKey, isClientUpdateDismissed, rememberDismissedClientVersion,
    safeClientUrl, isTailscaleIpv4, normalizeClientArch, clientArchFromNavigator, detectClientArch,
    sortClientArtifacts, clientArtifactRecommendation, requestShellUpdate, checkNativeShellUpdate,
    openClientUpdateModal, closeClientUpdateModal, clientUpdateChannel, setClientUpdateChannel
  };`, context, { filename: 'static/src/82_native_client_bridge.js' });
  return { api: context.__api, context, storage, calls, toasts, nodes, document };
}

async function main() {
  const pure = makeContext();
  const api = pure.api;
  assert.deepEqual(Array.from(api.clientNotesLines({ notes_lines: ['后端条目一', '后端条目二'], notes: '忽略我' })), ['后端条目一', '后端条目二'], 'notes_lines 优先');
  assert.deepEqual(Array.from(api.clientNotesLines({ notes: '• 修复换行\r\n- 兼容中文分号；优化安装\r2. 安全下载' })), ['修复换行', '兼容中文分号', '优化安装', '安全下载'], 'CRLF/中文分号/项目符号解析');
  assert.equal(api.clientUpdateNotesText({ notes: '第一行\n第二行' }), '第一行\n第二行', '复制说明保留多行');
  assert.equal(api.canAutoNotifyClientUpdate({ has_update: true, channel: 'stable', auto_notify: true }), true);
  assert.equal(api.canAutoNotifyClientUpdate({ has_update: true, channel: 'stable', auto_notify: false }), false, 'auto_notify=false 不自动提醒');
  assert.equal(api.canAutoNotifyClientUpdate({ has_update: true, channel: 'beta', auto_notify: true }), false, 'beta 永不自动提醒');

  const silent = makeContext({ channel: 'beta', shell: null });
  // 原生壳才能检查；另建稳定上下文确保静默请求不泄露 beta 偏好。
  const quiet = makeContext({ channel: 'beta' });
  await quiet.api.requestShellUpdate(true);
  assert.equal(quiet.calls.length, 1);
  const quietUrl = new URL(quiet.calls[0], 'https://hub.example.com');
  assert.equal(quietUrl.searchParams.get('channel'), null, '静默检查不主动携带 channel');
  assert.equal(quietUrl.searchParams.get('include_beta'), null, '静默检查不请求 beta');
  const manualBeta = makeContext({ channel: 'beta', response: { channel: 'beta', auto_notify: false, update: { has_update: true, channel: 'beta', latest_version: '1.2.0-beta.1' } } });
  await manualBeta.api.checkNativeShellUpdate(false);
  const betaUrl = new URL(manualBeta.calls[0], 'https://hub.example.com');
  assert.equal(betaUrl.searchParams.get('channel'), 'beta');
  assert.equal(betaUrl.searchParams.get('include_beta'), '1');
  assert.equal(manualBeta.context.state.clientShellUpdate.manual, true);
  assert.equal(manualBeta.context.state.clientShellUpdate.channel, 'beta');
  const manualStable = makeContext();
  await manualStable.api.requestShellUpdate(false);
  const stableUrl = new URL(manualStable.calls[0], 'https://hub.example.com');
  assert.equal(stableUrl.searchParams.get('channel'), 'stable');
  assert.equal(stableUrl.searchParams.get('include_beta'), null);

  const stable = { version: '1.1.0', channel: 'stable' };
  const beta = { version: '1.1.0', channel: 'beta' };
  const stableKey = api.clientUpdateDismissedKey(stable);
  const betaKey = api.clientUpdateDismissedKey(beta);
  assert.notEqual(stableKey, betaKey, '忽略键按通道隔离');
  assert.ok(stableKey.includes('https%3A%2F%2Fhub.example.com'));
  assert.notEqual(stableKey, api.clientUpdateDismissedKey({ ...stable, channel: 'stable', version: '1.2.0' }), '忽略键按版本隔离');
  const otherServer = makeContext({ origin: 'https://other.example' });
  assert.notEqual(stableKey, otherServer.api.clientUpdateDismissedKey(stable), '忽略键按服务器隔离');
  pure.storage.set(stableKey, '1');
  assert.equal(api.isClientUpdateDismissed(stable), true);
  assert.equal(api.isClientUpdateDismissed(beta), false);
  const legacy = makeContext({ storage: { tailai_client_update_dismissed_v1: '1.1.0' } });
  assert.equal(legacy.api.isClientUpdateDismissed(stable), true, '兼容正式版旧忽略记录');
  assert.equal(legacy.api.isClientUpdateDismissed(beta), false, '旧记录不污染 beta');
  pure.storage.delete(stableKey);
  api.rememberDismissedClientVersion('1.1.0', { version: '1.1.0', channel: 'stable', force_update: true });
  assert.equal(pure.storage.has(stableKey), false, '强制更新不可记录跳过');

  for (const ip of [tailscaleIp('64.0.1'), tailscaleIp('100.10.20'), tailscaleIp('127.255.254')]) assert.equal(api.isTailscaleIpv4(ip), true, `Tailscale ${ip}`);
  for (const ip of [tailscaleIp('63.255.255'), tailscaleIp('128.0.1'), tailscaleIp('64.0.256'), tailscaleIp('64.256.1'), '101.64.0.1', '192.168.1.2', tailscaleIp('064.0.1'), tailscaleIp('64.00.1')]) assert.equal(api.isTailscaleIpv4(ip), false, `拒绝 ${ip}`);  // privacy-audit: ignore
  const allowedTailscaleUrl = `http://${tailscaleIp('64.12.3')}:8080/api/client/download/android/a.apk`;
  assert.equal(api.safeClientUrl(allowedTailscaleUrl), allowedTailscaleUrl);
  assert.equal(api.safeClientUrl(`http://${tailscaleIp('128.0.1')}/a.apk`), '');
  assert.equal(api.safeClientUrl('http://127.0.0.1:8080/a.apk'), 'http://127.0.0.1:8080/a.apk');
  assert.equal(api.safeClientUrl('http://192.168.1.2/a.apk'), '');  // privacy-audit: ignore
  assert.equal(api.safeClientUrl('javascript:alert(1)'), '');
  assert.equal(api.safeClientUrl('https://github.com/a.apk'), 'https://github.com/a.apk');

  const highEntropy = makeContext({ arch: 'unknown', navigator: { userAgent: 'Mozilla/5.0', platform: '', userAgentData: { getHighEntropyValues: async () => ({ architecture: 'arm64', bitness: '64' }) } } });
  assert.equal(await highEntropy.api.detectClientArch(), 'arm64', 'UA-CH 高熵架构');
  assert.equal(api.clientArchFromNavigator({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'x64', 'UA 架构回退');
  const artifacts = [{ filename: 'x64.exe', arch: 'x86_64' }, { filename: 'arm64.exe', arch: 'aarch64' }, { filename: 'universal.dmg', arch: 'universal' }];
  const sorted = api.sortClientArtifacts(artifacts, 'arm64');
  assert.equal(sorted[0].filename, 'arm64.exe');
  assert.equal(api.clientArtifactRecommendation(sorted[0], 'arm64'), '推荐');
  assert.equal(api.clientArtifactRecommendation(sorted[2], 'arm64'), '其他架构');
  assert.equal(api.sortClientArtifacts(artifacts, 'x64')[0].filename, 'x64.exe');

  const forced = makeContext();
  forced.api.openClientUpdateModal({ has_update: true, force_update: true, channel: 'beta', version: '1.2.0-beta.1', pub_date: '2026-12-12T10:00:00Z', size: 2048, notes: '<img src=x onerror=alert(1)>\n安全第二行' });
  const forcedModal = forced.document.querySelector('#clientUpdateModal');
  assert.ok(forcedModal, '更新详情弹窗已挂载');
  assert.equal(forcedModal.dataset.forceUpdate, 'true');
  assert.equal(forced.document.querySelector('#clientUpdateLaterBtn').hidden, true, '强制更新隐藏稍后提醒');
  assert.equal(forced.document.querySelector('#clientUpdateSkipBtn').hidden, true, '强制更新隐藏跳过此版');
  assert.equal(forcedModal.children[0].querySelectorAll('button:not([hidden]), [tabindex="0"]').some(node => node.className === 'client-update-modal-close'), false, '强制更新无关闭按钮');
  assert.ok(forced.nodes.some(node => node.textContent === '<img src=x onerror=alert(1)>'), '更新说明按 textContent 安全渲染');
  forcedModal.dispatch('click');
  forcedModal.children[0].dispatch('keydown', { key: 'Escape' });
  assert.ok(forced.document.querySelector('#clientUpdateModal'), 'Esc/遮罩不可关闭强制更新');

  const optional = makeContext();
  optional.api.openClientUpdateModal({ has_update: true, force_update: false, channel: 'stable', version: '1.1.0', notes: '说明' });
  const optionalModal = optional.document.querySelector('#clientUpdateModal');
  assert.equal(optionalModal.dataset.forceUpdate, 'false');
  assert.equal(optional.document.querySelector('#clientUpdateLaterBtn').hidden, false);
  assert.equal(optional.document.querySelector('#clientUpdateSkipBtn').hidden, false);
  optional.document.querySelector('#clientUpdateSkipBtn').click();
  assert.equal(optional.document.querySelector('#clientUpdateModal'), null, '非强制更新可跳过');
  assert.equal(optional.api.isClientUpdateDismissed({ version: '1.1.0', channel: 'stable' }), true);

  assert.match(source, /clientReleaseQueryUrl\(\{ manual, channel: clientUpdateChannel\(\)/);
  assert.match(source, /立即下载/);
  assert.match(source, /client-update-modal-overlay/);
  assert.ok(!/\.innerHTML\s*=/.test(source.slice(source.indexOf('  function openClientUpdateModal('), source.indexOf('  // 主横幅按钮'))), '更新弹窗禁止 innerHTML');
  assert.match(css, /\.client-update-notes\s*\{[^}]*white-space: pre-wrap/s);
  assert.match(css, /\.client-release-notes li\s*\{[^}]*white-space: pre-wrap/s);
  assert.match(css, /\.client-update-notes-list\s*\{[^}]*overflow-y: auto/s);
  assert.match(css, /:root\[data-theme="dark"\] \.client-update-modal-overlay/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.client-update-modal \{ animation: none;/);
  assert.ok(!/backdrop-filter/.test(css.slice(css.indexOf('/* 应用更新详情'))), '更新弹窗不使用毛玻璃');
  assert.match(css, /\.onboarding-card \{/, '保留推荐设置弹窗样式');

  console.log('通过｜语法、更新说明分行、stable/beta 请求策略');
  console.log('通过｜server+channel+version 忽略隔离、Tailscale URL 白名单');
  console.log('通过｜UA-CH 架构推荐、强制更新不可关闭/跳过、安全 DOM 与明暗样式');
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
