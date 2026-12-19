'use strict';
// 阶段五原生桥接纯 Node VM 沙箱测试：不依赖浏览器与真实 Tauri 壳。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'static', 'src', '82_native_client_bridge.js'), 'utf8');
const TEST_EXPORTS = '; globalThis.__stage5Test = { getNativeShell, canPickNativeLocalDirectory, pickNativeLocalDirectory };';
// 跨 VM realm 的对象原型不同，断言前统一转为当前 realm 的普通对象。
const plain = value => JSON.parse(JSON.stringify(value));

function loadBridge({ hostname = '127.0.0.1', protocol = 'http:', native = null, extraWindow = {} } = {}) {
  const href = `${protocol}//${hostname}/`;
  const storageCalls = [];
  const context = {
    window: {
      location: { href, origin: href.slice(0, -1), hostname, protocol, port: '' },
      ...extraWindow
    },
    state: {},
    document: { querySelector: () => null, documentElement: { dataset: {} } },
    localStorage: {
      getItem: key => { storageCalls.push(['get', key]); return null; },
      setItem: (key, value) => { storageCalls.push(['set', key, value]); },
      removeItem: key => { storageCalls.push(['remove', key]); }
    },
    URL, URLSearchParams, Promise, console, Date, Map, Object, Math, Number, String, Boolean, JSON
  };
  if (native) context.window.TailAINative = native;
  vm.runInNewContext(source + TEST_EXPORTS, context, { filename: '82_native_client_bridge.js' });
  const bridge = context.window.TailAINativeBridge;
  assert.ok(bridge && typeof bridge === 'object', '脚本加载后必须挂载 window.TailAINativeBridge');
  return { context, bridge, internals: context.__stage5Test, storageCalls };
}

function assertBridgeMethods(bridge) {
  for (const name of [
    'canOpenNativeLocalTools', 'openNativeFileManager', 'openNativeEditor',
    'canUseNativeKeychain', 'nativeKeychainGet', 'nativeKeychainSet', 'nativeKeychainDelete',
    'syncNativeTrayStatus', 'notifyNativeWorkEvent', 'handleNativeEvent'
  ]) {
    assert.equal(typeof bridge[name], 'function', `window.TailAINativeBridge.${name} 应为函数`);
  }
}

async function testBrowserFallback() {
  const { bridge, internals, storageCalls } = loadBridge({ hostname: '127.0.0.1' });
  assertBridgeMethods(bridge);
  assert.equal(internals.getNativeShell().active, false, '普通浏览器环境无原生壳');
  const emptyCaps = internals.getNativeShell().capabilities;
  for (const key of ['updater', 'pcBridge', 'serverSwitcher', 'notify', 'themeSync', 'directoryPicker', 'localTools', 'keychain', 'tray']) {
    assert.equal(emptyCaps[key], false, `浏览器环境 capability.${key} 应为 false`);
  }
  assert.equal(bridge.canOpenNativeLocalTools(), false);
  assert.deepEqual(plain(await bridge.openNativeFileManager('/tmp/workspace')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.openNativeEditor('/tmp/workspace')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.openNativeEditor('/tmp/workspace', 'cursor')), { ok: false, error: 'unavailable' });
  assert.equal(bridge.canUseNativeKeychain(), false);
  assert.deepEqual(plain(await bridge.nativeKeychainGet('master-key')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.nativeKeychainSet('master-key', 'secret')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.nativeKeychainDelete('master-key')), { ok: false, error: 'unavailable' });
  assert.equal(bridge.syncNativeTrayStatus('idle'), false);
  assert.equal(bridge.syncNativeTrayStatus('pending_approval', 2), false);
  assert.equal(bridge.notifyNativeWorkEvent({ kind: 'approval', threadId: 't1', title: '待审批', body: '等待处理' }), false);
  assert.equal(bridge.notifyNativeWorkEvent({ kind: 'question', threadId: 't1' }), false);
  assert.equal(bridge.notifyNativeWorkEvent({ kind: 'turn_done', threadId: 't1' }), false);
  // 浏览器降级时事件回调也不得抛错。
  bridge.handleNativeEvent('notification-click', { threadId: 't1' });
  bridge.handleNativeEvent('open-thread', { threadId: 't1' });
  bridge.handleNativeEvent('tray-pause-changed', { paused: true });
  assert.equal(storageCalls.length, 0, '钥匙串不可用时禁止写入 localStorage 明文');
  console.log('通过｜场景 1｜普通浏览器无 TailAINative 全部安全降级');
}

async function testRemoteOriginRejection() {
  const calls = [];
  const native = {
    protocolVersion: 1,
    platform: 'macos',
    arch: 'arm64',
    version: '1.0.0',
    capabilities: {
      updater: true, pcBridge: true, serverSwitcher: true, notify: true, themeSync: true,
      directoryPicker: true, localTools: true, keychain: true, tray: true
    },
    pickDirectory: options => { calls.push(['pickDirectory', options]); return Promise.resolve('/tmp/leak'); },
    openInFileManager: target => { calls.push(['openInFileManager', target]); return Promise.resolve({ ok: true }); },
    openInEditor: (target, editor) => { calls.push(['openInEditor', target, editor]); return Promise.resolve({ ok: true }); },
    keychainGet: key => { calls.push(['keychainGet', key]); return Promise.resolve({ ok: true, value: 'leak' }); },
    keychainSet: (key, value) => { calls.push(['keychainSet', key, value]); return Promise.resolve({ ok: true }); },
    keychainDelete: key => { calls.push(['keychainDelete', key]); return Promise.resolve({ ok: true }); }
  };
  const { bridge, internals } = loadBridge({ hostname: 'remote.example.com', protocol: 'https:', native });
  const shell = internals.getNativeShell();
  assert.equal(shell.active, true, '远程页面仍识别原生壳身份');
  assert.equal(shell.capabilities.directoryPicker, false, '非回环禁止 directoryPicker');
  assert.equal(shell.capabilities.localTools, false, '非回环禁止 localTools');
  assert.equal(shell.capabilities.keychain, false, '非回环禁止 keychain');
  assert.equal(shell.capabilities.tray, true, 'tray 能力不额外受回环限制');
  assert.equal(internals.canPickNativeLocalDirectory(), false, '非回环禁止目录选择器');
  assert.equal(await internals.pickNativeLocalDirectory('/tmp'), '', '非回环选目录直接返回空串');
  assert.equal(bridge.canOpenNativeLocalTools(), false);
  assert.equal(bridge.canUseNativeKeychain(), false);
  assert.deepEqual(plain(await bridge.openNativeFileManager('/tmp/workspace')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.openNativeEditor('/tmp/workspace', 'vscode')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.nativeKeychainGet('master-key')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.nativeKeychainSet('master-key', 'secret')), { ok: false, error: 'unavailable' });
  assert.deepEqual(plain(await bridge.nativeKeychainDelete('master-key')), { ok: false, error: 'unavailable' });
  assert.equal(calls.length, 0, '远程页面伪造原生壳时不得调用任何本机敏感能力');
  console.log('通过｜场景 2｜非回环远端域名拒绝目录选择/本地工具/钥匙串');
}

async function testTauriDesktopForwarding() {
  const calls = [];
  const secrets = new Map();
  const notifyPayloads = [];
  const trayStatuses = [];
  const openedTasks = [];
  const native = {
    protocolVersion: 1,
    platform: 'macos',
    arch: 'arm64',
    version: '1.2.0',
    capabilities: {
      updater: true, pcBridge: true, serverSwitcher: true, notify: true, themeSync: true,
      directoryPicker: true, localTools: true, keychain: true, tray: true
    },
    pickDirectory: options => { calls.push(['pickDirectory', options]); return Promise.resolve('/workspace/picked'); },
    openInFileManager: target => { calls.push(['openInFileManager', target]); return Promise.resolve({ ok: true, target: 'file_manager' }); },
    openInEditor: (target, editor) => { calls.push(['openInEditor', target, editor]); return Promise.resolve({ ok: true, editor }); },
    keychainGet: key => {
      calls.push(['keychainGet', key]);
      if (!secrets.has(key)) return Promise.resolve({ ok: true, found: false, key, value: null });
      return Promise.resolve({ ok: true, found: true, key, value: secrets.get(key) });
    },
    keychainSet: (key, value) => {
      calls.push(['keychainSet', key, value]);
      secrets.set(key, value);
      return Promise.resolve({ ok: true, key, stored: true });
    },
    keychainDelete: key => {
      calls.push(['keychainDelete', key]);
      const deleted = secrets.delete(key);
      return Promise.resolve({ ok: true, key, deleted });
    },
    setTrayStatus: payload => {
      calls.push(['setTrayStatus', payload]);
      trayStatuses.push(payload);
      return Promise.resolve({ ok: true });
    },
    notify: payload => {
      calls.push(['notify', payload]);
      notifyPayloads.push(payload);
      return Promise.resolve({ ok: true });
    }
  };
  const { bridge, internals, context } = loadBridge({
    hostname: '127.0.0.1',
    protocol: 'http:',
    native,
    extraWindow: { __tailaiOpenTask: (scope, id) => { openedTasks.push([scope, id]); } }
  });
  assertBridgeMethods(bridge);
  const shell = internals.getNativeShell();
  assert.equal(shell.active, true);
  assert.equal(shell.capabilities.directoryPicker, true);
  assert.equal(shell.capabilities.localTools, true);
  assert.equal(shell.capabilities.keychain, true);
  assert.equal(shell.capabilities.tray, true);
  assert.equal(bridge.canOpenNativeLocalTools(), true);
  assert.equal(bridge.canUseNativeKeychain(), true);
  assert.equal(await internals.pickNativeLocalDirectory('/workspace'), '/workspace/picked', '既有目录选择器契约保持');

  // 文件管理器与本地编辑器转发。
  assert.deepEqual(plain(await bridge.openNativeFileManager('/workspace/demo')), { ok: true });
  assert.deepEqual(plain(await bridge.openNativeEditor('/workspace/demo')), { ok: true });
  assert.deepEqual(plain(await bridge.openNativeEditor('/workspace/demo', 'cursor')), { ok: true });
  assert.deepEqual(plain(await bridge.openNativeEditor('/workspace/demo', 'vim')), { ok: false, error: 'unsupported-editor' });
  const fileCall = calls.find(item => item[0] === 'openInFileManager');
  assert.deepEqual(plain(fileCall), ['openInFileManager', '/workspace/demo']);
  const editorCalls = calls.filter(item => item[0] === 'openInEditor');
  assert.deepEqual(plain(editorCalls), [
    ['openInEditor', '/workspace/demo', 'vscode'],
    ['openInEditor', '/workspace/demo', 'cursor']
  ]);

  // 钥匙串完整 CRUD。
  assert.deepEqual(plain(await bridge.nativeKeychainGet('master-pass')), { ok: true, value: null });
  assert.deepEqual(plain(await bridge.nativeKeychainSet('master-pass', 'top-secret')), { ok: true });
  assert.deepEqual(plain(await bridge.nativeKeychainGet('master-pass')), { ok: true, value: 'top-secret' });
  assert.deepEqual(plain(await bridge.nativeKeychainDelete('master-pass')), { ok: true });
  assert.deepEqual(plain(await bridge.nativeKeychainGet('master-pass')), { ok: true, value: null });
  assert.deepEqual(plain(calls.filter(item => item[0] === 'keychainSet')), [['keychainSet', 'master-pass', 'top-secret']]);

  // 托盘状态转发。
  assert.equal(bridge.syncNativeTrayStatus('pending_approval', 2), true);
  assert.equal(bridge.syncNativeTrayStatus('running'), true);
  assert.equal(bridge.syncNativeTrayStatus('idle', 0), true);
  assert.equal(bridge.syncNativeTrayStatus('bogus'), false);
  assert.deepEqual(plain(trayStatuses.slice(0, 3)), [
    { status: 'pending_approval', badgeCount: 2 },
    { status: 'running', badgeCount: 0 },
    { status: 'idle', badgeCount: 0 }
  ]);

  // 工作事件通知：三类事件、防抖去重、托盘联动。
  assert.equal(bridge.notifyNativeWorkEvent({
    kind: 'approval', threadId: 'thread-approval', title: '待审批：执行命令', body: '请审批终端操作', id: 'evt-approval-1'
  }), true);
  assert.equal(bridge.notifyNativeWorkEvent({
    kind: 'approval', threadId: 'thread-approval', title: '待审批：执行命令', body: '请审批终端操作', id: 'evt-approval-1'
  }), false, '相同工作事件防抖窗口内应去重');
  assert.equal(notifyPayloads.length, 1);
  assert.equal(notifyPayloads[0].kind, 'action_gate');
  assert.equal(notifyPayloads[0].title, '待审批：执行命令');
  assert.equal(notifyPayloads[0].body, '请审批终端操作');
  assert.equal(notifyPayloads[0].id, 'evt-approval-1');
  assert.equal(notifyPayloads[0].scope, 'cloud');
  assert.equal(notifyPayloads[0].threadId, 'thread-approval');
  assert.equal(trayStatuses[trayStatuses.length - 1].status, 'pending_approval');
  assert.equal(trayStatuses[trayStatuses.length - 1].badgeCount, 1);

  assert.equal(bridge.notifyNativeWorkEvent({ kind: 'question', threadId: 'thread-question', title: '待回答', body: '请选择方案', id: 'evt-question-1' }), true);
  assert.equal(notifyPayloads[1].kind, 'question');
  assert.equal(trayStatuses[trayStatuses.length - 1].status, 'pending_approval');

  assert.equal(bridge.notifyNativeWorkEvent({ kind: 'turn_done', threadId: 'thread-done', title: '长任务完成', body: '构建已完成', id: 'evt-done-1' }), true);
  assert.equal(notifyPayloads[2].kind, 'long_task_done');
  assert.equal(trayStatuses[trayStatuses.length - 1].status, 'idle');
  assert.equal(trayStatuses[trayStatuses.length - 1].badgeCount, 0);
  assert.equal(bridge.notifyNativeWorkEvent({ kind: 'unknown', threadId: 'thread-x' }), false);

  // 通知点击与 open-thread 跳转会话。
  bridge.handleNativeEvent('notification-click', { threadId: 'thread-approval', scope: 'cloud', source: 'notification-click' });
  bridge.handleNativeEvent('open-thread', { threadId: 'thread-question' });
  bridge.handleNativeEvent({ type: 'open-thread', payload: { threadId: 'thread-pc', scope: 'pc' } });
  assert.deepEqual(plain(openedTasks), [
    ['cloud', 'thread-approval'],
    ['cloud', 'thread-question'],
    ['pc', 'thread-pc']
  ]);

  // 托盘暂停通知状态事件。
  bridge.handleNativeEvent('tray-pause-changed', { paused: true });
  assert.equal(context.state.nativeTrayPaused, true);
  bridge.handleNativeEvent('tray-pause-changed', { paused: false });
  assert.equal(context.state.nativeTrayPaused, false);
  console.log('通过｜场景 3｜Tauri 桌面壳能力转发与通知点击跳转');
}

(async () => {
  await testBrowserFallback();
  await testRemoteOriginRejection();
  await testTauriDesktopForwarding();
  console.log('全部通过｜阶段五原生桥接测试（3 个场景）');
})().catch(error => {
  console.error(error && error.stack || error);
  process.exit(1);
});
