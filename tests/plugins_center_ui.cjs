'use strict';

// 原生插件中心轻量契约测试：用最小 DOM 沙箱验证渲染、筛选和全部插件接口交互。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/87_plugins_center.js'), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.names = new Set();
  }
  add(...items) { items.filter(Boolean).forEach((item) => this.names.add(item)); this.sync(); }
  remove(...items) { items.forEach((item) => this.names.delete(item)); this.sync(); }
  contains(item) { return this.names.has(item); }
  toggle(item, force) {
    const on = force === undefined ? !this.names.has(item) : Boolean(force);
    if (on) this.names.add(item); else this.names.delete(item);
    this.sync();
    return on;
  }
  sync() { this.owner._className = Array.from(this.names).join(' '); }
}

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.bubbles = Boolean(options.bubbles);
    this.defaultPrevented = false;
    this.cancelBubble = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
  stopImmediatePropagation() { this.cancelBubble = true; }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = new Map();
    this._className = '';
    this._text = '';
    this.id = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.classList = new FakeClassList(this);
  }
  get className() { return this._className; }
  set className(value) {
    this._className = String(value || '');
    this.classList.names = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    this._text = String(value == null ? '' : value);
  }
  set innerHTML(value) {
    this.textContent = '';
    this._html = String(value || '');
  }
  get innerHTML() { return this._html || ''; }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  append(...nodes) {
    nodes.forEach((node) => {
      if (node == null) return;
      this.appendChild(typeof node === 'object' ? node : new FakeText(node));
    });
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    event.currentTarget = this;
    const listeners = this.listeners.get(event.type) || [];
    listeners.slice().forEach((listener) => listener.call(this, event));
    return !event.defaultPrevented;
  }
  click() { return this.dispatchEvent(new FakeEvent('click')); }
  focus() { this.focused = true; }
  matches(selector) {
    return String(selector).split(',').some((part) => this.matchesSimple(part.trim()));
  }
  matchesSimple(selector) {
    if (!selector) return false;
    const attrs = Array.from(selector.matchAll(/\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]/g));
    for (const match of attrs) {
      const name = match[1].trim();
      const camelName = name.replace(/^data-/, '').replace(/-([a-z])/g, (_, char) => char.toUpperCase());
      const kebabName = camelName.replace(/[A-Z]/g, (char) => '-' + char.toLowerCase());
      const actual = this.attributes[name] ?? this.attributes[camelName] ?? this.attributes[kebabName]
        ?? this.dataset[camelName] ?? this.dataset[kebabName] ?? this.dataset[name];
      if (actual == null) return false;
      if (match[2] != null && String(actual) !== match[2]) return false;
    }
    let rest = selector.replace(/\[[^\]]+\]/g, '');
    const id = rest.match(/#([\w-]+)/);
    if (id && this.id !== id[1]) return false;
    rest = rest.replace(/#[\w-]+/g, '');
    const classes = Array.from(rest.matchAll(/\.([\w-]+)/g)).map((match) => match[1]);
    if (classes.some((name) => !this.classList.contains(name))) return false;
    rest = rest.replace(/\.[\w-]+/g, '');
    const tag = rest.trim().toUpperCase();
    return !tag || this.tagName === tag;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      node.children.forEach((child) => {
        if (child.nodeType !== 1) return;
        if (child.matches(selector)) found.push(child);
        walk(child);
      });
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.children = []; }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html');
    this.body = new FakeElement('body');
    this.documentElement.appendChild(this.body);
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(tag); }
  getElementById(id) { return this.documentElement.querySelector('#' + id); }
  querySelector(selector) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function fixture() {
  return {
    engines: {
      agy: { available: true, count: 2 },
      codex: { available: true, count: 2 },
      pi: { available: false, count: 1 }
    },
    plugins: [
      {
        engine: 'agy', plugin_id: 'agy-builtin', name: '内置脑暴', source: 'builtin', installed: true, enabled: true,
        description: '内置结构化脑暴插件', repository: 'https://example.com/repo', homepage: 'javascript:alert(1)',
        components: {
          skills: [{ name: 'brainstorming', path: 'skills/brainstorming/SKILL.md' }],
          rules: ['输出先结论'],
          mcp: [{ name: 'memory', command: 'memory-server' }],
          hooks: ['SessionStart'],
          subagents: [{ name: 'reviewer', description: '独立审查' }]
        },
        suggested_prompts: ['帮我审查这个插件的安全性']
      },
      {
        engine: 'agy', plugin_id: 'agy-global', name: '全局工作流', source: 'global', installed: true, enabled: false,
        description: '全局安装的工作流', components: { skills: ['workflow'], hooks: ['Stop'] }
      },
      {
        engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers 市场包', source: 'market', installed: true, enabled: false,
        description: 'Codex 精选技能包', install_target: 'superpowers@openai-api-curated',
        components: { skills: ['test-driven-development'], agents: ['planner'] }
      },
      {
        engine: 'codex', plugin_id: 'codex-global', name: 'Codex 全局工具', source: 'global', installed: true, enabled: true,
        description: '已安装的 Codex 工具', components: { mcp: ['filesystem'] }
      },
      {
        engine: 'pi', plugin_id: 'pi-workspace', name: 'Pi 工作区工具', source: 'workspace', installed: true, enabled: true,
        description: 'Pi 工作区插件', components: { skills: ['pi-skill'] }
      }
    ],
    curated: [
      { engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers 市场包', source: 'market', install_target: 'superpowers@openai-api-curated', description: 'Codex 精选技能包' },
      { engine: 'codex', plugin_id: 'curated-extra', name: '精选额外包', source: 'market', install_target: 'extra@openai-api-curated', description: '一键安装的推荐包' }
    ],
    sync_status: { agy_accounts: 3, in_sync: false, missing_map: { gamma: '/missing/gamma' } }
  };
}

function boot(overrides = {}) {
  const document = new FakeDocument();
  const sheetBody = document.createElement('div');
  sheetBody.id = 'sheetBody';
  const prompt = document.createElement('textarea');
  prompt.id = 'promptInput';
  document.body.append(sheetBody, prompt);

  const data = Object.assign(fixture(), clone(overrides));
  const calls = [];
  const toasts = [];
  const sheets = [];
  const settingsCalls = [];
  let closeCount = 0;
  const state = { workspaceDir: '/tmp/work space', selectedWorkspace: { path: '/ignored' } };
  const window = { document, state, Event: FakeEvent, console };
  document.defaultView = window;

  const apiFetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body });
    if (method === 'GET' && url.startsWith('/api/plugins?')) return clone(data);
    if (method === 'POST' && url === '/api/plugins/toggle') {
      await sleep(15);
      const plugin = data.plugins.find((item) => item.engine === body.engine && (item.plugin_id || item.id) === body.plugin_id);
      if (plugin) plugin.enabled = body.enabled;
      return { ok: true };
    }
    if (method === 'POST' && url === '/api/plugins/install') {
      await sleep(10);
      const existing = data.plugins.find((item) => item.engine === body.engine && (item.install_target || item.target) === body.target);
      if (existing) existing.installed = true;
      else data.plugins.push({ engine: body.engine, plugin_id: body.target, name: body.target, source: 'market', installed: true, enabled: true, components: {} });
      return { ok: true };
    }
    if (method === 'POST' && url === '/api/plugins/import') {
      data.plugins.push({ engine: 'agy', plugin_id: 'imported-' + body.source, name: '来自 ' + body.source, source: 'global', installed: true, enabled: true, components: {} });
      return { ok: true };
    }
    if (method === 'POST' && url === '/api/plugins/uninstall') {
      const plugin = data.plugins.find((item) => item.engine === body.engine && (item.plugin_id || item.id) === body.plugin_id);
      if (plugin) plugin.installed = false;
      return { ok: true };
    }
    if (method === 'POST' && url === '/api/plugins/validate') {
      await sleep(10);
      return { valid: true, errors: [], warnings: ['建议补充版本号'], notes: ['已识别 3 个组件'] };
    }
    if (method === 'POST' && url === '/api/plugins/sync-accounts') {
      await sleep(10);
      data.sync_status.in_sync = true;
      data.sync_status.missing_map = {};
      return { ok: true, message: '已同步 3 个账号' };
    }
    throw new Error('未模拟接口：' + method + ' ' + url);
  };

  const openSheet = (title, html, wide) => {
    sheets.push({ title, html, wide });
    sheetBody.innerHTML = html;
  };
  const sandbox = {
    window,
    document,
    state,
    navigator: { clipboard: { writeText: async () => {} } },
    console,
    setTimeout,
    clearTimeout,
    apiFetch,
    openSheet,
    closeSheet: () => { closeCount += 1; },
    openSettingsSheet: (tab) => settingsCalls.push(tab),
    showToast: (message) => toasts.push(String(message))
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: '87_plugins_center.js' });
  return { window, document, sheetBody, prompt, data, calls, toasts, sheets, settingsCalls, get closeCount() { return closeCount; } };
}

function action(root, name) {
  return root.querySelectorAll('[data-action="' + name + '"]')[0] || null;
}
function tab(root, engine) {
  return root.querySelectorAll('.plugin-tab').find((node) => node.dataset.engine === engine) || null;
}
function listCards(root) {
  const section = root.querySelector('.plugin-list-section');
  return section ? section.querySelectorAll('.plugin-card') : [];
}
function pluginCard(root, key) {
  return root.querySelectorAll('.plugin-card').find((node) => node.dataset.pluginKey === key) || null;
}
function buttonByText(root, text) {
  return root.querySelectorAll('button').find((node) => node.textContent === text) || null;
}
async function waitFor(check, label) {
  for (let i = 0; i < 100; i += 1) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('等待超时：' + label);
}

async function backendContractRegression() {
  const app = boot({
    plugins: [
      { engine: 'agy', plugin_id: 'swarm', scope: 'builtin', display_name: 'Swarm', installed: true, enabled: true, components: { hooks: true } },
      {
        engine: 'codex', plugin_id: 'game-studio', scope: 'marketplace', display_name: 'Game Studio',
        source: '/data/apps/tail-ai-hub/home/.codex/.tmp/plugins/plugins/game-studio',  // privacy-audit: ignore
        install_target: 'game-studio@curated', installed: false
      },
      { engine: 'agy', plugin_id: 'workspace-tools', scope: 'workspace', display_name: 'Workspace Tools', installed: true, enabled: false, hooks: true }
    ],
    curated: [
      { engine: 'pi', plugin_id: 'curated-pi', name: 'Pi 精选包', source: '@factory/pi-pick' }
    ]
  });
  await app.window.openPluginsCenterSheet();

  // AGY 真实返回：scope 决定内置徽标，display_name 决定标题，布尔 hooks 补录组件。
  const swarm = pluginCard(app.sheetBody, 'agy:swarm');
  assert.ok(swarm);
  assert.equal(swarm.querySelector('.plugin-name').textContent, 'Swarm');
  assert.equal(swarm.querySelector('.plugin-badge-source').textContent, '内置');
  assert.ok(swarm.querySelector('[data-component="hooks"]'));
  assert.match(swarm.querySelector('[data-component="hooks"]').textContent, /hooks\.json/);
  action(swarm, 'toggle').click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/toggle'), 'Antigravity 启停请求');
  assert.deepEqual(app.calls.find((call) => call.url === '/api/plugins/toggle').body, {
    engine: 'agy', plugin_id: 'swarm', enabled: false, workspace: '/tmp/work space', sync_accounts: true
  });
  await waitFor(() => app.calls.filter((call) => call.method === 'GET').length >= 2, 'Antigravity 启停后刷新');

  // Codex 真实返回：本机 source 路径不得成为徽标，marketplace 仍需展示安装按钮。
  const codex = pluginCard(app.sheetBody, 'codex:game-studio');
  assert.ok(codex);
  assert.doesNotMatch(app.sheetBody.textContent, /\/data\/apps\//);
  assert.equal(codex.querySelector('.plugin-badge-source').textContent, '市场');
  const codexInstall = action(codex, 'install-plugin');
  assert.ok(codexInstall);
  assert.equal(codexInstall.textContent, '安装');
  codexInstall.click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/install' && call.body.target === 'game-studio@curated'), 'Codex 市场安装请求');

  // 工作区插件启停与卸载都必须显式携带当前工作区。
  const workspace = pluginCard(app.sheetBody, 'agy:workspace-tools');
  assert.ok(workspace.querySelector('[data-component="hooks"]'));
  action(workspace, 'toggle').click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/toggle' && call.body.plugin_id === 'workspace-tools'), '工作区启停请求');
  assert.deepEqual(app.calls.find((call) => call.url === '/api/plugins/toggle' && call.body.plugin_id === 'workspace-tools').body, {
    engine: 'agy', plugin_id: 'workspace-tools', enabled: true, workspace: '/tmp/work space', sync_accounts: true
  });
  await waitFor(() => app.calls.filter((call) => call.method === 'GET').length >= 3, '工作区启停后刷新');
  action(pluginCard(app.sheetBody, 'agy:workspace-tools'), 'uninstall').click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/uninstall'), '工作区卸载请求');
  assert.deepEqual(app.calls.find((call) => call.url === '/api/plugins/uninstall').body, {
    engine: 'agy', plugin_id: 'workspace-tools', workspace: '/tmp/work space', sync_accounts: true
  });

  // 精选推荐仅有 source 时既可作为安装目标，也不能把包名 slug 渲染成徽标。
  const curated = app.sheetBody.querySelector('.plugin-curated-card');
  assert.ok(curated);
  assert.equal(curated.querySelector('.plugin-badge-source').textContent, '精选');
  assert.doesNotMatch(curated.querySelector('.plugin-badge-source').textContent, /@factory\/pi-pick/);
  action(curated, 'install-curated').click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/install' && call.body.target === '@factory/pi-pick'), '精选推荐安装请求');
  assert.deepEqual(app.calls.find((call) => call.url === '/api/plugins/install' && call.body.target === '@factory/pi-pick').body, {
    engine: 'pi', target: '@factory/pi-pick', sync_accounts: true
  });
}

async function presentationContractRegression() {
  const app = boot({
    engines: {
      agy: { available: true, count: 2 },
      codex: { available: true, count: 0 },
      pi: { available: false, count: 1 }
    },
    plugins: [
      { engine: 'agy', plugin_id: 'empty-builtin', name: '空内置插件', builtin: true, installed: true, enabled: false, version: '1.2.3' },
      {
        engine: 'pi', plugin_id: 'many-components', name: '多组件插件', installed: true, enabled: true,
        components: {
          skills: ['技能一', '技能二'], rules: ['规则一'], mcp: [{ name: '服务一' }],
          hooks: [{ name: '钩子一' }], agents: ['代理一', '代理二']
        }
      },
      { engine: 'codex', plugin_id: 'superpowers', name: '市场未安装插件', source: 'market', installed: false, install_target: 'superpowers@curated' }
    ],
    curated: [{ engine: 'codex', plugin_id: 'avatar-curated', name: '引擎图标推荐', source: 'market', install_target: 'avatar@curated' }]
  });
  await app.window.openPluginsCenterSheet();
  assert.ok(tab(app.sheetBody, 'codex').querySelector('.plugin-tab-count').classList.contains('is-zero'), '零计数页签必须带 is-zero 类');

  // 无组件封面完全隐藏组件区，只有展开详情后才展示空状态。
  const emptyCard = pluginCard(app.sheetBody, 'agy:empty-builtin');
  assert.ok(emptyCard);
  assert.equal(emptyCard.querySelector('.plugin-components').hidden, true);
  assert.doesNotMatch(emptyCard.textContent, /暂无组件明细/);
  assert.equal(emptyCard.querySelector('.plugin-badge-source').textContent, '内置', '内置标识须兜底缺失的来源');
  assert.ok(emptyCard.querySelector('.plugin-badge-status').classList.contains('is-disabled'));
  assert.equal(emptyCard.querySelector('.plugin-badge-status').textContent, '已停用');
  assert.equal(emptyCard.querySelector('.plugin-version').textContent, 'v1.2.3');
  action(emptyCard, 'details').click();
  const expandedEmpty = pluginCard(app.sheetBody, 'agy:empty-builtin');
  assert.equal(expandedEmpty.querySelector('.plugin-components').hidden, true);
  assert.equal(expandedEmpty.querySelector('.plugin-details').querySelector('.plugin-details-empty').textContent, '暂无组件明细');

  // 封面最多展示三个组件，其余折叠为 +N 项并可一键展开完整详情。
  const manyCard = pluginCard(app.sheetBody, 'pi:many-components');
  assert.ok(manyCard);
  assert.ok(manyCard.querySelector('.plugin-badge-status').classList.contains('is-enabled'));
  const chips = manyCard.querySelectorAll('.plugin-comp-chip');
  assert.equal(chips.length, 3);
  assert.equal(chips[0].dataset.component, 'skills');
  assert.equal(chips[0].getAttribute('data-skill'), '技能一');
  const more = action(manyCard, 'more-components');
  assert.equal(more.tagName, 'BUTTON');
  assert.equal(more.type, 'button');
  assert.equal(more.textContent, '+4 项');
  assert.equal(more.className, 'plugin-comp-more');
  more.click();
  const expandedMany = pluginCard(app.sheetBody, 'pi:many-components');
  assert.ok(expandedMany.classList.contains('is-expanded'));
  assert.ok(expandedMany.querySelector('.plugin-details'));
  assert.match(expandedMany.querySelector('.plugin-details').textContent, /代理二/);
  assert.equal(action(expandedMany, 'details').textContent, '收起详情');

  // 来源为空的普通插件不渲染未知来源胶囊，三种引擎图标均不污染文本。
  assert.equal(manyCard.querySelector('.plugin-badge-source'), null);
  ['agy', 'pi', 'codex'].forEach((engine) => {
    const avatar = app.sheetBody.querySelector('.plugin-avatar.is-' + engine);
    assert.ok(avatar, '缺少引擎图标 ' + engine);
    assert.equal(avatar.getAttribute('aria-hidden'), 'true');
    assert.equal(avatar.textContent, '');
    assert.match(avatar.innerHTML, /<svg/);
    assert.doesNotMatch(avatar.innerHTML, /<text/);
  });

  // 未安装 Codex 市场插件安装为主按钮，并排在详情之前。
  const marketCard = pluginCard(app.sheetBody, 'codex:superpowers');
  assert.ok(marketCard);
  assert.ok(marketCard.querySelector('.plugin-badge-status').classList.contains('is-uninstalled'));
  const actions = marketCard.querySelector('.plugin-card-actions').querySelectorAll('button');
  assert.deepEqual(actions.map((node) => node.dataset.action), ['install-plugin', 'details']);
  assert.equal(actions[0].className, 'solid-btn');
  assert.equal(actions[1].className, 'soft-btn');
}

// 精选推荐去重回归：已安装精选不再重复成卡，全部精选安装后展示完结空态。
async function curatedDedupRegression() {
  // 部分已安装：superpowers 已装、curated-extra 未装，精选区仅剩 1 项且不含已装项。
  const partial = boot({
    plugins: [
      { engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers 市场包', source: 'market', installed: true, enabled: true, components: {} },
      { engine: 'codex', plugin_id: 'curated-extra', name: '精选额外包', source: 'market', installed: false, install_target: 'extra@openai-api-curated' }
    ],
    curated: [
      { engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers 市场包', source: 'market', install_target: 'superpowers@openai-api-curated' },
      { engine: 'codex', plugin_id: 'curated-extra', name: '精选额外包', source: 'market', install_target: 'extra@openai-api-curated' }
    ]
  });
  await partial.window.openPluginsCenterSheet();
  assert.equal(partial.sheetBody.querySelectorAll('.plugin-curated-card').length, 1);
  assert.doesNotMatch(partial.sheetBody.querySelector('.plugin-curated-grid').textContent, /Superpowers/);
  assert.ok(partial.sheetBody.querySelectorAll('.plugin-card').find((node) => node.dataset.pluginKey === 'codex:superpowers'), '已安装精选仍应在已发现列表成卡');
  assert.equal(partial.sheetBody.querySelector('.plugin-curated-empty').hidden, true);
  assert.equal(partial.sheetBody.querySelector('.plugin-curated').querySelector('.plugin-section-count').textContent, '1 项');

  // 全部精选已安装：精选区清空隐藏并显示「全部精选插件均已安装」。
  const allInstalled = boot({
    plugins: [
      { engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers 市场包', source: 'market', installed: true, enabled: true, components: {} },
      { engine: 'codex', plugin_id: 'curated-extra', name: '精选额外包', source: 'market', installed: true, enabled: true, components: {} }
    ],
    curated: [
      { engine: 'codex', plugin_id: 'superpowers', name: 'Superpowers 市场包', source: 'market', install_target: 'superpowers@openai-api-curated' },
      { engine: 'codex', plugin_id: 'curated-extra', name: '精选额外包', source: 'market', install_target: 'extra@openai-api-curated' }
    ]
  });
  await allInstalled.window.openPluginsCenterSheet();
  assert.equal(allInstalled.sheetBody.querySelectorAll('.plugin-curated-card').length, 0);
  assert.equal(allInstalled.sheetBody.querySelector('.plugin-curated-grid').hidden, true);
  assert.equal(allInstalled.sheetBody.querySelector('.plugin-curated-empty').hidden, false);
  assert.equal(allInstalled.sheetBody.querySelector('.plugin-curated-empty').textContent, '全部精选插件均已安装');
  assert.equal(allInstalled.sheetBody.querySelector('.plugin-curated').querySelector('.plugin-section-count').textContent, '0 项');
  // 已装精选的推荐项即使保留在精选数据中，也不得在精选区渲染出第二张卡。
  assert.doesNotMatch(allInstalled.sheetBody.querySelector('.plugin-curated').textContent, /Superpowers|精选额外包/);
}

async function run() {
  const app = boot();
  assert.equal(typeof app.window.openPluginsCenterSheet, 'function', '必须导出 window.openPluginsCenterSheet');
  await app.window.openPluginsCenterSheet();

  assert.equal(app.sheets[0].title, '原生插件中心');
  assert.equal(app.sheets[0].wide, true);
  assert.match(app.sheets[0].html, /正在加载插件/);
  assert.equal(app.calls[0].url, '/api/plugins?engine=all&workspace=%2Ftmp%2Fwork%20space&refresh=0');
  assert.equal(app.calls[0].method, 'GET');
  assert.equal(app.sheetBody.querySelectorAll('.plugin-tab').length, 4);
  assert.equal(listCards(app.sheetBody).length, 5);
  assert.match(app.sheetBody.textContent, /管理 Antigravity \/ Codex \/ Pi 原生插件/);
  assert.match(tab(app.sheetBody, 'pi').textContent, /不可用/);
  ['agy', 'codex'].forEach((engine) => {
    assert.doesNotMatch(tab(app.sheetBody, engine).textContent, /可用/, '可用引擎页签不得冗余展示状态文案');
    assert.ok(tab(app.sheetBody, engine).classList.contains('is-available'));
  });
  assert.ok(tab(app.sheetBody, 'pi').classList.contains('is-unavailable'));
  assert.match(tab(app.sheetBody, 'all').textContent, /全部.*5/);
  assert.equal(app.sheetBody.querySelector('.plugin-list-section').querySelector('.plugin-section-count').textContent, '5 项');
  assert.equal(app.sheetBody.querySelector('.plugin-curated').querySelector('.plugin-section-count').textContent, '1 项');
  // 精选推荐过滤已安装插件：superpowers 已安装后不再与已发现列表同屏重复成卡。
  assert.equal(app.sheetBody.querySelectorAll('.plugin-curated-card').length, 1);
  assert.doesNotMatch(app.sheetBody.querySelector('.plugin-curated-grid').textContent, /Superpowers/);
  assert.ok(listCards(app.sheetBody).find((node) => node.dataset.pluginKey === 'codex:superpowers'), '已安装插件仍应保留在已发现列表成卡');
  assert.equal(app.sheetBody.querySelector('.plugin-curated-empty').hidden, true);

  const search = app.sheetBody.querySelector('.plugin-search');
  assert.equal(search.style.fontSize, '16px');
  assert.equal(search.placeholder, '搜索插件或组件');
  assert.equal(search.getAttribute('aria-label'), '搜索插件');
  const searchWrap = app.sheetBody.querySelector('.plugin-search-wrap');
  assert.ok(searchWrap);
  assert.equal(searchWrap.children[0].className, 'plugin-search-icon');
  assert.equal(searchWrap.children[0].getAttribute('aria-hidden'), 'true');
  assert.match(searchWrap.children[0].innerHTML, /<svg[^>]*width="15"[^>]*height="15"/);
  assert.equal(searchWrap.children[0].textContent, '');
  assert.equal(searchWrap.children[1], search);
  const clearSearch = searchWrap.querySelector('.plugin-search-clear');
  assert.equal(clearSearch.tagName, 'BUTTON');
  assert.equal(clearSearch.type, 'button');
  assert.equal(clearSearch.getAttribute('aria-label'), '清空搜索');
  assert.equal(clearSearch.dataset.action, 'clear-search');
  assert.equal(clearSearch.textContent, '×');
  assert.equal(clearSearch.hidden, true);
  const fontSizeInputs = app.sheetBody.querySelectorAll('input').concat(app.sheetBody.querySelectorAll('select'));
  fontSizeInputs.forEach((node) => assert.equal(node.style.fontSize, '16px', '输入控件字号必须为 16px'));

  // 引擎页签与搜索只过滤主列表，不破坏推荐区。
  tab(app.sheetBody, 'codex').click();
  assert.equal(listCards(app.sheetBody).length, 2);
  search.value = 'superpowers';
  search.dispatchEvent(new FakeEvent('input'));
  assert.equal(clearSearch.hidden, false);
  assert.equal(listCards(app.sheetBody).length, 1);
  assert.equal(app.sheetBody.querySelector('.plugin-list-section').querySelector('.plugin-section-count').textContent, '1 项');
  assert.match(listCards(app.sheetBody)[0].textContent, /Superpowers/);
  clearSearch.click();
  assert.equal(search.value, '');
  assert.equal(clearSearch.hidden, true);
  assert.equal(search.focused, true);
  assert.equal(listCards(app.sheetBody).length, 2, '清空搜索后仍应保留 Codex 页签筛选');
  assert.equal(app.sheetBody.querySelector('.plugin-list-section').querySelector('.plugin-section-count').textContent, '2 项');
  search.value = 'superpowers';
  search.dispatchEvent(new FakeEvent('input'));
  search.value = '';
  search.dispatchEvent(new FakeEvent('input'));
  assert.equal(clearSearch.hidden, true, '手动清空输入也应隐藏清空按钮');
  tab(app.sheetBody, 'all').click();
  assert.equal(listCards(app.sheetBody).length, 5);

  // 内置插件只能停用或查看详情，不能卸载；外链仅保留 HTTPS。
  const builtin = pluginCard(app.sheetBody, 'agy:agy-builtin');
  assert.ok(builtin);
  assert.equal(action(builtin, 'uninstall'), null);
  const builtinProtection = action(builtin, 'builtin');
  assert.equal(builtinProtection.disabled, true);
  assert.equal(builtinProtection.textContent, '内置');
  assert.equal(builtinProtection.className, 'soft-btn plugin-builtin-tag');
  const builtinActionList = builtin.querySelector('.plugin-card-actions').querySelectorAll('button');
  assert.deepEqual(builtinActionList.map((node) => node.dataset.action), ['toggle', 'details', 'builtin']);
  assert.ok(builtin.querySelector('.plugin-card-ident').querySelector('.plugin-avatar.is-agy'));
  assert.equal(builtin.querySelector('.plugin-avatar').textContent, '');
  assert.match(builtin.querySelector('.plugin-avatar').innerHTML, /<svg/);
  action(builtin, 'details').click();
  const expandedBuiltin = pluginCard(app.sheetBody, 'agy:agy-builtin');
  const builtinDetails = expandedBuiltin.querySelector('.plugin-details');
  assert.ok(builtinDetails);
  assert.ok(expandedBuiltin.classList.contains('is-expanded'));
  assert.equal(action(expandedBuiltin, 'details').textContent, '收起详情');
  assert.match(builtinDetails.textContent, /brainstorming/);
  assert.match(builtinDetails.textContent, /独立审查/);
  const links = builtinDetails.querySelectorAll('a');
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute('href'), 'https://example.com/repo');
  assert.equal(links[0].getAttribute('target'), '_blank');
  assert.equal(links[0].getAttribute('rel'), 'noopener noreferrer');

  // 技能胶囊把斜杠命令回填主输入框并关闭弹窗。
  app.prompt.value = '旧内容';
  expandedBuiltin.querySelector('[data-component="skills"]').click();
  await waitFor(() => app.prompt.value === '/brainstorming', '技能胶囊回填');
  assert.ok(app.closeCount >= 1);
  assert.ok(app.toasts.includes('提示词已填入输入框'));

  // AGY 启停提交完整契约，并在请求期间展示禁用加载态。
  const agyGlobal = pluginCard(app.sheetBody, 'agy:agy-global');
  const toggle = action(agyGlobal, 'toggle');
  assert.equal(toggle.textContent, '启用');
  toggle.click();
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.textContent, '启用中…');
  assert.ok(app.toasts.includes('正在启用插件…'));
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/toggle'), '启停请求');
  const toggleCall = app.calls.find((call) => call.url === '/api/plugins/toggle');
  assert.deepEqual(toggleCall.body, { engine: 'agy', plugin_id: 'agy-global', enabled: true, workspace: '/tmp/work space', sync_accounts: true });
  await waitFor(() => app.calls.filter((call) => call.method === 'GET').length >= 2, '启停后刷新');
  assert.ok(app.toasts.includes('插件已启用'));

  // 安装面板默认折叠，可展开；引擎切换更新占位提示与校验可用态。
  const installToggle = action(app.sheetBody, 'toggle-install');
  assert.equal(app.sheetBody.querySelector('.plugin-install-panel').hidden, true);
  assert.equal(installToggle.className, 'solid-btn plugin-install-toggle');
  assert.equal(installToggle.textContent, '安装 / 导入插件');
  const toolbar = app.sheetBody.querySelector('.plugin-toolbar');
  assert.equal(toolbar.children[0].className, 'plugin-sync-bar');
  assert.equal(toolbar.children[1].className, 'plugin-toolbar-actions');
  assert.deepEqual(toolbar.querySelector('.plugin-toolbar-actions').querySelectorAll('button').map((node) => node.dataset.action), ['refresh', 'toggle-install']);
  assert.equal(app.sheetBody.querySelector('.plugin-sync-title').textContent, 'Antigravity 多账号');
  assert.equal(app.sheetBody.querySelector('.plugin-sync-dot').getAttribute('aria-hidden'), 'true');
  assert.ok(app.sheetBody.querySelector('.plugin-sync-dot').classList.contains('is-warn'));
  installToggle.click();
  assert.equal(app.sheetBody.querySelector('.plugin-install-panel').hidden, false);
  assert.equal(installToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(installToggle.className, 'soft-btn is-active plugin-install-toggle');
  assert.equal(installToggle.textContent, '收起安装 / 导入');
  let engineSelect = app.sheetBody.querySelector('.plugin-engine-select');
  let targetInput = app.sheetBody.querySelector('.plugin-target-input');
  let validateButton = action(app.sheetBody, 'validate');
  engineSelect.value = 'codex';
  engineSelect.dispatchEvent(new FakeEvent('change'));
  assert.match(targetInput.placeholder, /superpowers@openai-api-curated/);
  assert.equal(validateButton.disabled, true);
  targetInput.value = 'new-codex@openai-api-curated';
  targetInput.dispatchEvent(new FakeEvent('input'));
  const installButton = action(app.sheetBody, 'install');
  installButton.click();
  assert.equal(installButton.disabled, true);
  assert.equal(installButton.textContent, '安装中…');
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/install' && call.body.target === 'new-codex@openai-api-curated'), '安装请求');
  const installCall = app.calls.find((call) => call.url === '/api/plugins/install' && call.body.target === 'new-codex@openai-api-curated');
  assert.deepEqual(installCall.body, { engine: 'codex', target: 'new-codex@openai-api-curated', sync_accounts: true });
  await waitFor(() => app.sheetBody.querySelector('.plugin-target-input').value === '', '安装后清空目标');

  // AGY 校验原地展示通过状态、警告和说明。
  engineSelect = app.sheetBody.querySelector('.plugin-engine-select');
  engineSelect.value = 'agy';
  engineSelect.dispatchEvent(new FakeEvent('change'));
  targetInput = app.sheetBody.querySelector('.plugin-target-input');
  targetInput.value = '/tmp/plugin.zip';
  targetInput.dispatchEvent(new FakeEvent('input'));
  validateButton = action(app.sheetBody, 'validate');
  assert.equal(validateButton.disabled, false);
  validateButton.click();
  assert.equal(validateButton.disabled, true);
  await waitFor(() => !app.sheetBody.querySelector('.plugin-validate-box').hidden, '校验结果渲染');
  const validationBox = app.sheetBody.querySelector('.plugin-validate-box');
  assert.match(validationBox.textContent, /校验通过/);
  assert.match(validationBox.textContent, /建议补充版本号/);
  assert.match(validationBox.textContent, /已识别 3 个组件/);
  const validateCall = app.calls.find((call) => call.url === '/api/plugins/validate');
  assert.deepEqual(validateCall.body, { target: '/tmp/plugin.zip', strict: false });

  // AGY 快捷导入。
  const importButton = app.sheetBody.querySelector('[data-source="claude"]');
  importButton.click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/import'), '导入请求');
  const importCall = app.calls.find((call) => call.url === '/api/plugins/import');
  assert.deepEqual(importCall.body, { engine: 'agy', source: 'claude', sync_accounts: true });

  // 已装 Codex 插件可卸载。
  const codexCard = pluginCard(app.sheetBody, 'codex:codex-global');
  action(codexCard, 'uninstall').click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/uninstall'), '卸载请求');
  const uninstallCall = app.calls.find((call) => call.url === '/api/plugins/uninstall');
  assert.deepEqual(uninstallCall.body, { engine: 'codex', plugin_id: 'codex-global', workspace: '/tmp/work space', sync_accounts: true });

  // AGY 多账号同步展示账号数、缺失映射与同步结果。
  const syncButton = action(app.sheetBody, 'sync-accounts');
  assert.equal(syncButton.textContent, '同步账号');
  assert.equal(syncButton.className, 'soft-btn is-sm is-accent');
  assert.match(app.sheetBody.querySelector('.plugin-sync-bar').textContent, /3 个账号/);
  assert.match(app.sheetBody.querySelector('.plugin-sync-bar').textContent, /缺少映射 1 项/);
  syncButton.click();
  assert.equal(syncButton.disabled, true);
  assert.equal(syncButton.textContent, '同步中…');
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/sync-accounts'), '同步请求');
  const syncCall = app.calls.find((call) => call.url === '/api/plugins/sync-accounts');
  assert.deepEqual(syncCall.body, { engine: 'agy' });
  await waitFor(() => app.sheetBody.querySelector('.plugin-sync-bar').textContent.includes('已同步 3 个账号'), '同步结果展示');
  assert.match(app.sheetBody.querySelector('.plugin-sync-bar').textContent, /已同步/);
  assert.equal(app.sheetBody.querySelector('[data-action="sync-accounts"]').className, 'soft-btn is-sm');
  assert.ok(app.sheetBody.querySelector('.plugin-sync-dot').classList.contains('is-ok'));
  assert.ok(app.toasts.includes('已同步 3 个账号'), '首次同步提示必须优先使用后端 message');

  // 精选推荐未装插件可一键安装。
  const curatedCard = app.sheetBody.querySelectorAll('.plugin-curated-card').find((node) => node.textContent.includes('精选额外包'));
  assert.ok(curatedCard);
  action(curatedCard, 'install-curated').click();
  await waitFor(() => app.calls.some((call) => call.url === '/api/plugins/install' && call.body.target === 'extra@openai-api-curated'), '推荐安装请求');
  const curatedCall = app.calls.find((call) => call.url === '/api/plugins/install' && call.body.target === 'extra@openai-api-curated');
  assert.deepEqual(curatedCall.body, { engine: 'codex', target: 'extra@openai-api-curated', sync_accounts: true });

  // suggested_prompts 直接回填并关闭弹窗。
  const refreshedBuiltin = pluginCard(app.sheetBody, 'agy:agy-builtin');
  const promptButton = refreshedBuiltin.querySelector('[data-prompt="帮我审查这个插件的安全性"]');
  assert.ok(promptButton, 'suggested_prompts 按钮必须存在');
  app.prompt.value = '再次重置';
  const closeBefore = app.closeCount;
  promptButton.click();
  await waitFor(() => app.prompt.value === '帮我审查这个插件的安全性', '快捷提示词回填');
  assert.equal(app.closeCount, closeBefore + 1);

  // 返回条沿用设置页 cowork 导航。
  app.sheetBody.querySelector('.cowork-back-btn').click();
  assert.deepEqual(app.settingsCalls, ['cowork']);

  // 关键语义类必须存在，供样式模块对齐。
  [
    'plugins-center', 'plugin-tabs', 'plugin-tab', 'plugin-toolbar', 'plugin-sync-bar', 'plugin-search',
    'plugin-install-panel', 'plugin-validate-box', 'plugin-grid', 'plugin-card', 'plugin-card-head',
    'plugin-badges', 'plugin-badge', 'plugin-components', 'plugin-comp-chip', 'plugin-card-actions',
    'plugin-details', 'plugin-prompts', 'plugin-curated', 'plugin-search-wrap', 'plugin-search-icon',
    'plugin-search-clear', 'plugin-toolbar-actions', 'plugin-sync-dot', 'plugin-sync-title', 'plugin-section-head',
    'plugin-section-count', 'plugin-card-ident', 'plugin-avatar', 'plugin-badge-status', 'plugin-comp-more'
  ].forEach((className) => assert.ok(SOURCE.includes(className), '缺少语义类 ' + className));

  await presentationContractRegression();
  await backendContractRegression();
  await curatedDedupRegression();
  console.log('插件中心加载渲染、真实接口结构回归、信息层级与卡片折叠、页签搜索清空、启停、安装导入校验、同步、内置保护、详情与提示词回填、精选去重与全安装空态全部通过');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
