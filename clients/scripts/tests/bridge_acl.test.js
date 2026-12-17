const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../../..');
const desktopRoot = path.join(root, 'clients/desktop/src-tauri');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(desktopRoot, relativePath), 'utf8'));
}

// 验收环境可能未暴露全局 URL 规则 API；这里按 capability 规则做等价匹配。
function matchesRemotePattern(pattern, value) {
  const parsed = new URL(value);
  if (pattern === 'https://*' || pattern === 'https://*:*') {
    return parsed.protocol === 'https:';
  }
  if (!pattern.startsWith('http://') || !pattern.endsWith(':*')) {
    return false;
  }
  const hostPattern = pattern.slice('http://'.length, -':*'.length);
  const escaped = hostPattern.includes('(')
    ? hostPattern
    : hostPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return parsed.protocol === 'http:' && new RegExp('^' + escaped + '$').test(parsed.hostname);
}

const permissionFile = readJson('permissions/tailai-commands.json');
const defaultCapability = readJson('capabilities/default.json');
const localCapability = readJson('capabilities/local-connect.json');
const tauriConfig = readJson('tauri.conf.json');

const workbenchCommands = [
  'tailai_set_theme',
  'tailai_notify',
  'tailai_open_server_picker',
  'tailai_open_external',
  'tailai_check_shell_update',
  'tailai_install_shell_update',
  'tailai_pc_bridge_status',
  'tailai_pc_bridge_start',
  'tailai_pc_bridge_stop'
];
const localCommands = ['tailai_get_state', 'tailai_save_servers', 'tailai_connect_server'];

function loadBridge(invoke) {
  const source = fs.readFileSync(path.join(root, 'clients/shared/bridge-contract/bridge-shim.js'), 'utf8');
  const sandbox = {
    Error,
    Promise,
    URL,
    navigator: { userAgent: 'Windows' },
    __TAURI_INTERNALS__: { invoke }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'bridge-shim.js' });
  return sandbox.TailAINative;
}

test('default capability URL patterns allow local and Tailscale workbenches only', () => {
  const patterns = defaultCapability.remote.urls;
  const matches = url => patterns.some(pattern => matchesRemotePattern(pattern, url));

  for (const url of [
    'http://127.0.0.1:54321/',
    'http://127.0.0.1/',
    'http://localhost:18880/',
    'http://100.64.0.0:18880/',
    'http://100.64.0.0/',
    'http://100.127.255.255/',
    'https://hub.example.com/',
    'https://hub.ts.net:8443/'
  ]) {
    assert.equal(matches(url), true, `应匹配工作台地址：${url}`);
  }

  for (const url of [
    'http://100.63.255.254:18880/',
    'http://100.63.255.255/',
    'http://100.128.0.0:18880/',
    'http://100.128.0.1:18880/',
    'http://100.64.0.0.evil.com/'
  ]) {
    assert.equal(matches(url), false, `不应匹配工作台地址：${url}`);
  }
});

test('native command permissions stay isolated between remote workbench and local connect page', () => {
  const permissions = new Map(permissionFile.permission.map(permission => [
    permission.identifier,
    permission.commands.allow
  ]));

  assert.deepEqual([...permissions.keys()].sort(), [
    'allow-tailai-local-connect',
    'allow-tailai-workbench-bridge'
  ]);
  assert.deepEqual(permissions.get('allow-tailai-workbench-bridge'), workbenchCommands);
  assert.deepEqual(permissions.get('allow-tailai-local-connect'), localCommands);
  assert.deepEqual(
    defaultCapability.permissions.filter(name => name.startsWith('allow-tailai-')),
    ['allow-tailai-workbench-bridge']
  );
  assert.deepEqual(localCapability.permissions, ['allow-tailai-local-connect']);
  assert.equal(localCapability.local, true);
  assert.equal(Object.hasOwn(localCapability, 'remote'), false);
  assert.deepEqual(tauriConfig.app.security.capabilities, ['default', 'local-connect']);

  const allCommands = [...permissions.get('allow-tailai-workbench-bridge'), ...permissions.get('allow-tailai-local-connect')];
  assert.equal(allCommands.length, 12);
  assert.equal(new Set(allCommands).size, 12);

  const libSource = fs.readFileSync(path.join(desktopRoot, 'src/lib.rs'), 'utf8');
  const handler = libSource.match(/\.invoke_handler\(tauri::generate_handler!\[([\s\S]*?)\]\)/);
  assert.ok(handler, 'lib.rs 必须注册 tauri::generate_handler!');
  const registeredCommands = [...handler[1].matchAll(/bridge::(tailai_[a-z_]+)/g)]
    .map(match => match[1])
    .sort();
  assert.deepEqual(registeredCommands, [...allCommands].sort(), '权限必须与 lib.rs 注册命令完全一致');
});

test('bridge shim normalizes synchronous string throws from native invoke', async () => {
  const message = '同步原生命令失败';
  const bridge = loadBridge(() => { throw message; });
  await assert.rejects(
    bridge.openServerPicker(),
    error => error instanceof Error && error.message === message
  );
});

test('bridge shim normalizes string rejections from native invoke', async () => {
  const message = '原生命令被 ACL 拦截';
  const bridge = loadBridge(() => Promise.reject(message));

  for (const method of ['openServerPicker', 'pcBridgeStatus']) {
    await assert.rejects(
      bridge[method](),
      error => error instanceof Error && error.message === message
    );
  }
});

test('bridge shim preserves object rejection codes while normalizing errors', async () => {
  const bridge = loadBridge(() => Promise.reject({ message: '权限不足', code: 'denied' }));
  await assert.rejects(
    bridge.openServerPicker(),
    error => error instanceof Error && error.message === '权限不足' && error.code === 'denied'
  );
});

test('bridge shim returns existing Error instances unchanged', async () => {
  const original = new Error('已有原生错误');
  original.code = 'existing';
  const bridge = loadBridge(() => Promise.reject(original));
  await assert.rejects(
    bridge.openServerPicker(),
    error => error === original && error.message === '已有原生错误' && error.code === 'existing'
  );
});
