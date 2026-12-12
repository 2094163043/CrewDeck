const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../../..');
const script = fs.readFileSync(path.join(root, 'clients/shared/connect-ui/connect.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'clients/shared/connect-ui/index.html'), 'utf8');

class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.placeholder = '';
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.classList = {
      toggle() {},
      add() {},
      contains() { return false; }
    };
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  async dispatch(type, extra = {}) {
    const event = Object.assign({ target: this, preventDefault() {} }, extra);
    for (const listener of this.listeners.get(type) || []) await listener(event);
  }

  focus() {}
  setAttribute(name, value) { this[name] = value; }
  reset() {
    this.value = '';
    this.placeholder = '';
  }
}

const elementIds = [
  'server-list', 'saved-servers', 'startup-options', 'quick-local', 'start-local',
  'start-remote', 'switch-local', 'add-server', 'editor', 'server-form', 'server-name',
  'server-url', 'delete-server', 'save-server', 'mode-hint', 'page-error',
  'page-error-text', 'native-version', 'update-banner', 'update-title', 'update-notes',
  'update-error', 'update-manual', 'update-install', 'update-progress',
  'update-progress-bar', 'check-update', 'empty', 'restore-defaults', 'editor-title',
  'close-editor', 'cancel-edit', 'servers-title', 'update-dismiss', 'close-page-error',
  'beta-updates', 'update-meta'
];

function createHarness(options = {}) {
  const elements = Object.fromEntries(elementIds.map((id) => [id, new FakeElement(id)]));
  const modeButtons = ['vps', 'local'].map((mode) => {
    const button = new FakeElement();
    button.dataset.mode = mode;
    return button;
  });
  const heading = new FakeElement();
  const subtitle = new FakeElement();
  const meta = new FakeElement();
  const calls = [];
  const healthRequests = [];
  const storage = new Map(Object.entries(options.storage || {}));
  const config = options.config || { servers: [], activeServerId: '', theme: 'system' };
  const activeServer = options.activeServer === undefined ?
    config.servers.find((server) => server.id === config.activeServerId) || null : options.activeServer;
  const document = {
    title: '',
    documentElement: { dataset: { theme: 'light' } },
    getElementById(id) { return elements[id]; },
    querySelector(selector) {
      if (selector === 'h1') return heading;
      if (selector === '.subtitle') return subtitle;
      if (selector === 'meta[name="theme-color"]') return meta;
      return null;
    },
    querySelectorAll(selector) { return selector === '.mode-button[data-mode]' ? modeButtons : []; }
  };
  const localStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); }
  };
  const native = options.native !== false;
  const window = {
    document,
    localStorage,
    location: { href: 'tauri://localhost/index.html', assign() {} },
    matchMedia() { return { matches: false, addEventListener() {} }; },
    addEventListener() {},
    __TAURI_INTERNALS__: native ? {
      invoke(name, args) {
        calls.push({ name, args: JSON.parse(JSON.stringify(args || {})) });
        if (name === 'tailai_get_state') return Promise.resolve({ config, active_server: activeServer });
        return Promise.resolve(name === 'tailai_connect_server' ? 'http://127.0.0.1:18880/' : null);
      }
    } : undefined
  };
  window.window = window;
  const context = vm.createContext({
    window,
    document,
    localStorage,
    URL,
    URLSearchParams,
    AbortController,
    performance: { now: Date.now },
    fetch(input) {
      const value = typeof input === 'string' ? input : (input && input.url) || '';
      if (/\/api\/health(?:[?#]|$)/.test(value)) healthRequests.push(value);
      return Promise.resolve({ ok: options.healthOk === true, status: options.healthOk === true ? 200 : 503 });
    },
    setTimeout,
    clearTimeout,
    console
  });
  vm.runInContext(script, context, { filename: 'connect.js' });

  return { elements, heading, subtitle, calls, healthRequests, storage, window };
}

test('更新说明保留全部多行内容且强制更新隐藏关闭按钮', async () => {
  const harness = createHarness({ native: false });
  await flush();
  const notes = Array.from({ length: 30 }, (_, index) => '第 ' + (index + 1) + ' 条完整更新说明').join('\n');
  harness.window.__tailaiNativeEvent('shell-update', {
    status: 'ready', available: true, version: '1.2.0-beta.2', channel: 'beta',
    notes, notes_lines: notes.split('\n'), size: 12345678, force_update: true
  });
  assert.equal(harness.elements['update-notes'].innerHTML.includes('第 30 条完整更新说明'), true);
  assert.equal((harness.elements['update-notes'].innerHTML.match(/update-note-line/g) || []).length, 30);
  assert.equal(harness.elements['update-meta'].innerHTML.includes('测试版'), true);
  assert.equal(harness.elements['update-meta'].innerHTML.includes('11.8 MB'), true);
  assert.equal(harness.elements['update-dismiss'].hidden, true);
});

test('自动检查固定正式版，手动检查才遵循测试版开关', async () => {
  const server = { id: 'srv-1', name: '测试服', url: 'https://hub.example.com' };
  const harness = createHarness({
    healthOk: true,
    config: { servers: [server], activeServerId: server.id, theme: 'system' }
  });
  const checks = [];
  harness.window.TailAINative = {
    platform: 'android', version: '1.1.1', capabilities: { updater: true },
    checkShellUpdate(url, channel) {
      checks.push({ url, channel });
      return Promise.resolve({ status: 'up-to-date', available: false, version: '1.1.1' });
    }
  };
  await flush();
  assert.deepEqual(checks.map((item) => item.channel), ['stable']);
  harness.elements['beta-updates'].checked = true;
  await harness.elements['beta-updates'].dispatch('change');
  await harness.elements['check-update'].dispatch('click');
  assert.deepEqual(checks.map((item) => item.channel), ['stable', 'beta']);
  assert.equal(harness.storage.get('tailai.beta-updates.v1'), 'true');
});

async function flush() {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

test('首次无激活档案展示两张引导入口且不自动保存或连接', async () => {
  const harness = createHarness();
  await flush();
  assert.equal(harness.heading.textContent, '选择工作台');
  assert.equal(harness.subtitle.textContent, '使用本机内置引擎运行本地 CLI，或连接已部署的远程 VPS');
  assert.equal(harness.window.document.title, '选择 CrewDeck 工作台');
  assert.equal(harness.elements['startup-options'].hidden, false);
  assert.equal(harness.elements['saved-servers'].hidden, true);
  assert.match(html, /<h3>使用本机工作台<\/h3>/);
  assert.match(html, /<h3>连接远程 VPS 工作台<\/h3>/);
  assert.deepEqual(harness.calls.map((call) => call.name), ['tailai_get_state']);
  assert.deepEqual(harness.healthRequests, []);
});

test('Tauri 首次引导忽略旧缓存且不发起健康检查', async () => {
  const local = { id: 'preset-local', name: '本机工作台', url: 'http://127.0.0.1:18880' };
  const harness = createHarness({
    storage: {
      'tailai.servers.v1': JSON.stringify([local]),
      'tailai.active-server.v1': local.id
    }
  });
  await flush();
  assert.equal(harness.heading.textContent, '选择工作台');
  assert.deepEqual(harness.healthRequests, []);
  assert.equal(harness.storage.get('tailai.servers.v1'), '[]');
  assert.equal(harness.storage.get('tailai.active-server.v1'), '');
});

test('点击本机入口先保存本机档案再连接', async () => {
  const harness = createHarness();
  await flush();
  await harness.elements['start-local'].dispatch('click');
  await flush();
  assert.deepEqual(harness.calls.slice(1).map((call) => call.name), ['tailai_save_servers', 'tailai_connect_server']);
  const saved = harness.calls.find((call) => call.name === 'tailai_save_servers').args;
  assert.deepEqual(saved.servers, [{ id: 'preset-local', name: '本机工作台', url: 'http://127.0.0.1:18880' }]);
  assert.equal(saved.activeServerId, 'preset-local');
  assert.deepEqual(harness.calls.at(-1).args, { serverId: 'preset-local' });
});

test('首次远程入口填写地址后保存并直接连接', async () => {
  const harness = createHarness();
  await flush();
  await harness.elements['start-remote'].dispatch('click');
  assert.equal(harness.elements.editor.hidden, false);
  assert.equal(harness.elements['server-name'].value, '远程 VPS 工作台');
  assert.equal(harness.elements['server-url'].placeholder, 'https://hub.example.com');
  assert.equal(harness.elements['save-server'].textContent, '保存并连接');
  assert.equal(harness.elements['editor-title'].textContent, '连接远程 VPS');
  harness.elements['server-url'].value = 'https://example.com';
  await harness.elements['server-form'].dispatch('submit');
  await flush();
  assert.deepEqual(harness.calls.slice(1).map((call) => call.name), ['tailai_save_servers', 'tailai_connect_server']);
  const saved = harness.calls.find((call) => call.name === 'tailai_save_servers').args;
  assert.equal(saved.servers.length, 1);
  assert.equal(saved.servers[0].name, '远程 VPS 工作台');
  assert.equal(saved.servers[0].url, 'https://example.com');
  assert.equal(saved.activeServerId, saved.servers[0].id);
  assert.deepEqual(harness.calls.at(-1).args, { serverId: saved.activeServerId });
});

test('已有激活档案展示切换态、当前标签与本机快捷入口', async () => {
  const remote = { id: 'remote', name: '远程工作台', url: 'https://example.com' };
  const harness = createHarness({ config: { servers: [remote], activeServerId: 'remote', theme: 'system' } });
  await flush();
  assert.equal(harness.heading.textContent, '切换工作台');
  assert.equal(harness.subtitle.textContent, '在本机与远程 VPS 之间切换。');
  assert.equal(harness.window.document.title, '切换 CrewDeck 工作台');
  assert.equal(harness.elements['startup-options'].hidden, true);
  assert.equal(harness.elements['saved-servers'].hidden, false);
  assert.equal(harness.elements['quick-local'].hidden, false);
  assert.match(harness.elements['server-list'].innerHTML, /当前/);
  assert.match(harness.elements['server-list'].innerHTML, /远程工作台/);
});

test('原生激活标识未命中时仍进入首次引导态', async () => {
  const local = { id: 'preset-local', name: '本机工作台', url: 'http://127.0.0.1:18880' };
  const harness = createHarness({
    config: { servers: [local], activeServerId: 'missing', theme: 'system' },
    activeServer: null
  });
  await flush();
  assert.equal(harness.heading.textContent, '选择工作台');
  assert.equal(harness.elements['startup-options'].hidden, false);
});

test('原生激活档案为空时不回退配置中的标识', async () => {
  const local = { id: 'preset-local', name: '本机工作台', url: 'http://127.0.0.1:18880' };
  const harness = createHarness({
    config: { servers: [local], activeServerId: local.id, theme: 'system' },
    activeServer: null
  });
  await flush();
  assert.equal(harness.heading.textContent, '选择工作台');
  assert.deepEqual(harness.healthRequests, []);
});

test('非 Tauri 环境未保存激活档案时进入首次引导态', async () => {
  const harness = createHarness({ native: false });
  await flush();
  assert.equal(harness.heading.textContent, '选择工作台');
  assert.equal(harness.elements['startup-options'].hidden, false);
});
