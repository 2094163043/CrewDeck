const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
class TestFormData {
  constructor(){this.entries=[];}
  append(name,value,filename){this.entries.push({name,value,filename});}
  get(name){return this.entries.find(item=>item.name===name)?.value ?? null;}
  getAll(name){return this.entries.filter(item=>item.name===name).map(item=>item.value);}
}
const html = read('static/index.html');
const css = read('static/app.css');
const shellSource = read('static/src/10_shell_threads.js');
const composerSource = read('static/src/60_composer_commands.js');

// 1. HTML 标签闭合、挂载顺序与 CSS 双主题/动效红线静态校验
function assertBalancedHtml(source) {
  const cleaned = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const voidTags = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);
  const stack = [];
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(cleaned))) {
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    const rest = match[3] || '';
    if (!closing && (rest.trim().endsWith('/') || voidTags.has(tag))) continue;
    if (closing) {
      const top = stack.pop();
      assert.equal(top, tag, `HTML 标签未正确闭合：期望 </${top}> 实得 </${tag}>`);
    } else {
      stack.push(tag);
    }
  }
  assert.deepEqual(stack, [], 'HTML 存在未闭合标签：' + stack.join(','));
}

assertBalancedHtml(html);
const hintMarkup = '<div id="pcHandoffFileHint" class="pc-handoff-file-hint" hidden aria-live="polite"></div>';
assert.equal((html.match(/id="pcHandoffFileHint"/g) || []).length, 1, 'HTML 中应只出现一个 #pcHandoffFileHint');
assert.ok(html.includes(hintMarkup), '缺少 #pcHandoffFileHint 标准隐藏节点');
const quotePos = html.indexOf('id="quoteTray"');
const hintPos = html.indexOf('id="pcHandoffFileHint"');
const textRowPos = html.indexOf('class="composer-text-row"');
assert.ok(quotePos > -1 && textRowPos > -1, '引用条或输入行锚点缺失');
assert.ok(quotePos < hintPos && hintPos < textRowPos, '#pcHandoffFileHint 必须位于引用条之后、.composer-text-row 之前');
assert.match(shellSource, /function syncControlsUI\(\) \{[\s\S]*?syncPcHandoffAttachUI\(\);/, 'syncControlsUI 未调用附件/提示条同步入口');
assert.ok(!shellSource.includes("$('attachBtn').hidden = Boolean(state.activePcSessionId);"), '旧的附件按钮显隐逻辑未替换');

assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 花括号未配对');
assert.match(css, /:root\[data-theme="light"\]\s*\{[\s\S]*?--surface-soft:/);
assert.match(css, /:root\[data-theme="dark"\]\s*\{[\s\S]*?--surface-soft:/);
const hintRule = css.match(/\.pc-handoff-file-hint\s*\{[\s\S]*?\}/);
assert.ok(hintRule, '缺少 .pc-handoff-file-hint 样式');
assert.ok(!/backdrop-filter/.test(hintRule[0]), '提示条不得使用毛玻璃 backdrop-filter');
assert.match(hintRule[0], /var\(--surface-soft\)/);
assert.match(hintRule[0], /var\(--ink-3\)/);
assert.match(hintRule[0], /var\(--line\)/);
assert.match(hintRule[0], /transition:\s*opacity[^;]*transform/);
assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.pc-handoff-file-hint/);
assert.match(css, /@media \(max-width: 640px\)\s*\{[\s\S]*?\.pc-handoff-file-hint/);

// 2. Node vm 桩环境加载真实前端源码片段并实测新增交互
const ids = [...new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))];

function makeNode(id) {
  const classes = new Set();
  const attrs = {};
  const handlers = {};
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    placeholder: '',
    hidden: false,
    disabled: false,
    style: { height: '', setProperty() {}, removeProperty() {} },
    dataset: {},
    children: [],
    classList: {
      add: (...list) => list.forEach((item) => classes.add(item)),
      remove: (...list) => list.forEach((item) => classes.delete(item)),
      toggle(item, force) {
        if (force === undefined) {
          if (classes.has(item)) classes.delete(item);
          else classes.add(item);
          return classes.has(item);
        }
        if (force) classes.add(item);
        else classes.delete(item);
        return Boolean(force);
      },
      contains: (item) => classes.has(item),
    },
    setAttribute(key, value) { attrs[key] = String(value); },
    getAttribute(key) { return attrs[key]; },
    removeAttribute(key) { delete attrs[key]; },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    async fire(type, event = {}) { for (const fn of handlers[type] || []) await fn(event); },
    focus() { this._focused = true; },
    replaceChildren() { this.children = []; },
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); return item; },
    prepend(...items) { this.children.unshift(...items); },
    remove() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };
}

function bootEnv(apiHandler) {
  const nodes = Object.fromEntries(ids.map((id) => [id, makeNode(id)]));
  nodes.pcHandoffFileHint.hidden = true;
  const toasts = [];
  const calls = [];
  const released = [];
  const storedDrafts = new Map();
  const fakeLocal = new Map();
  const fakeSession = new Map();

  const preamble = `
    const $ = (id) => globalThis.__nodes[id] || null;
    const ICONS = { arrowUp: '↑' };
    const escapeHtml = (value) => String(value ?? '');
    const state = globalThis.__state;
    let navigation = 0;
    let loadingConversation = false;
    let pendingQuoteSlots = null;
    let stopQueued = false;
    let prefsSaveTimer = null;
    const pendingRemotePrefs = {};
    const detailCache = new Map();
    const cards = new Map();
    const drafts = new Map();
    const __releasedList = [];
    function releasePreview(file) { __releasedList.push(file); }
    function previewUrl(file) { return 'blob:' + encodeURIComponent(String(file?.name || 'x')); }
    function cloneQuotes(quotes) { return JSON.parse(JSON.stringify(quotes || [])); }
    function draftKey() { return state.activePcSessionId ? 'pc:' + state.activePcSessionId : (state.activeThreadId || 'new'); }
    function storeDraft(key = draftKey(), text = $('promptInput').value, attachments = [], quotes = state.quotes) {
      globalThis.__storedDrafts.set(key, { text, attachments: [...attachments], quotes: cloneQuotes(quotes) });
    }
    function showToast(message) { globalThis.__toasts.push(String(message)); }
    function formatQuotePayload(_snippets, draft) { return draft || ''; }
    function rememberModelChoice() {}
    function mainAccountOptions() { return {}; }
    function subagentOptions() { return {}; }
    function waitingPair() { return []; }
    function bindPair() {}
    function resetHistory() {}
    function updateHistoryLocation() {}
    function rememberOpen() {}
    function connectThreadWs() {}
    function connectPcSessionWs() {}
    function closePcSessionWs() {}
    function renderStream() {}
    function renderQuoteTray() {}
    function scrollBottom() {}
    function openPcControlSheet() {}
    function flushRemotePrefs() {}
    function evictDetailCache(cacheKey) { detailCache.delete(cacheKey); }
    function stopIdleDetail() {}
    function openDotsSheet() {}
    function openContextBreakdownSheet() {}
  `;

  const suffix = `
    syncControlsUI = () => {};
    renderThreads = () => {};
    renderFiles = () => {};
    apiFetch = async (url, opts = {}) => {
      const isFormData = opts.body instanceof FormData;
      const body = opts.body ? (isFormData
        ? {...JSON.parse(opts.body.get('payload') || '{}'),files:opts.body.getAll('files')}
        : JSON.parse(opts.body)) : null;
      const record = { url, method: opts.method || 'GET', body, form: isFormData ? opts.body : null };
      globalThis.__calls.push(record);
      return await globalThis.__apiHandler(url, opts, body);
    };
    encodeFile = async () => { throw new Error('附件不得 Base64 编码'); };
    globalThis.__test = {
      state, draftKey, detailCache, drafts, toasts: globalThis.__toasts, calls: globalThis.__calls,
      released: __releasedList,
      syncPcHandoffAttachUI, updatePcHandoffFileHint,
      syncComposerActions, queueFiles, submitComposer, handoffActivePcSession,
      getFiles: () => files,
      setFiles: (next) => { files = next.slice(); },
      getSending: () => sending,
    };
  `;

  const ctx = vm.createContext({
    console,
    FormData: TestFormData,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    TypeError,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    performance: { now: () => 1000 },
    crypto: { getRandomValues: (arr) => arr.fill(7) },
    CSS: { escape: (value) => String(value) },
    matchMedia: () => ({ matches: false }),
    location: { protocol: 'https:', host: 'ai.local', pathname: '/', search: '', href: 'https://ai.local/' },
    history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'node', platform: 'Linux', maxTouchPoints: 0 },
    localStorage: {
      getItem: (key) => (fakeLocal.has(key) ? fakeLocal.get(key) : null),
      setItem: (key, value) => fakeLocal.set(key, String(value)),
      removeItem: (key) => fakeLocal.delete(key),
    },
    sessionStorage: {
      getItem: (key) => (fakeSession.has(key) ? fakeSession.get(key) : null),
      setItem: (key, value) => fakeSession.set(key, String(value)),
      removeItem: (key) => fakeSession.delete(key),
    },
    MutationObserver: class { observe() {} },
    WebSocket: class { constructor(url) { this.url = url; this.readyState = 1; } close() {} },
    innerWidth: 1440,
    innerHeight: 900,
    document: {
      documentElement: makeNode('html'),
      head: makeNode('head'),
      body: makeNode('body'),
      visibilityState: 'visible',
      activeElement: null,
      readyState: 'complete',
      getElementById: (id) => nodes[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeNode(tag),
      addEventListener() {},
    },
    window: {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
      visualViewport: null,
    },
  });
  ctx.window.document = ctx.document;
  ctx.window.location = ctx.location;
  ctx.window.history = ctx.history;
  ctx.window.matchMedia = ctx.matchMedia;
  ctx.window.localStorage = ctx.localStorage;
  ctx.window.sessionStorage = ctx.sessionStorage;
  ctx.window.crypto = ctx.crypto;
  ctx.window.navigator = ctx.navigator;
  ctx.globalThis = ctx;
  ctx.__nodes = nodes;
  ctx.__state = {
    activePcSessionId: null,
    activePcSession: null,
    pcTargetMode: 'A',
    pcSessions: [],
    pcHosts: [],
    pcHandoffInFlight: false,
    activeThreadId: null,
    activeThread: null,
    threads: [],
    messages: [],
    quotes: [],
    workspaceDir: '/workspace/demo',
    selectedEngine: 'agy',
    selectedModel: 'gemini-x',
    selectedEffort: 'high',
    selectedExit: 'auto',
    permissionMode: 'auto',
    sideScope: 'cloud',
    threadHistoryEnabled: true,
    compactEvents: [],
    compactionStatus: null,
    compactingThreads: new Map(),
    pendingNewThreads: new Map(),
    threadSubagentOverrides: {},
    pcUnreadDone: new Map(),
    turnControls: true,
    uiPrefs: {},
  };
  ctx.__toasts = toasts;
  ctx.__calls = calls;
  ctx.__storedDrafts = storedDrafts;
  ctx.__apiHandler = apiHandler;

  const script = "(() => {\n  'use strict';\n"
    + preamble
    + '\n' + shellSource
    + '\n' + composerSource
    + '\n' + suffix
    + '\n})();\n';
  vm.runInContext(script, ctx, { filename: 'pc-handoff-capsule-ui-bundle.js' });
  return { nodes, toasts, calls, released: ctx.__test.released, storedDrafts, api: ctx.__test };
}

function fakeFile(name = 'note.txt') {
  return { name, type: 'text/plain', size: 12 };
}

async function run() {
  // 场景 A：Mode A / Mode B / 普通云端会话的 attachBtn 与提示条显隐及文案
  {
    const env = bootEnv(async () => ({}));
    const { state } = env.api;
    const pc = { id: 'pc:1:agy:s1', engine: 'agy', workspace_dir: '/workspace/demo', running: false };
    state.pcSessions = [pc];
    state.activePcSessionId = pc.id;
    state.activePcSession = pc;
    state.pcTargetMode = 'A';
    env.api.syncPcHandoffAttachUI();
    assert.equal(env.nodes.attachBtn.hidden, false, 'Mode A 应显示附件按钮');
    assert.equal(env.nodes.attachBtn.title, '按需附带转云端所需文件（≤200 MiB）');
    assert.equal(env.nodes.pcHandoffFileHint.hidden, false);
    assert.equal(
      env.nodes.pcHandoffFileHint.textContent,
      '转云端继续时不会自动上传本机工作区文件，如需核对原文可点左下角附件按需添加'
    );

    // 已随行文本产物 + 未上云引用原文件：必须区分，且不得写成已上传
    pc.artifact_count = 2;
    pc.artifacts_meta = [
      { name: 'plan.md', bytes: 10, mtime: 1 },
      { name: 'handbook.md', bytes: 20, mtime: 2 },
    ];
    pc.referenced_files = [
      { path: 'docs/a.pdf', kind: 'pdf', reason: 'text' },
      { path: 'C:\\repo\\b.doc', kind: 'doc', reason: 'tool' },
    ];
    env.api.updatePcHandoffFileHint();
    const detailed = env.nodes.pcHandoffFileHint.textContent;
    assert.match(detailed, /已随行 2 份会话文本产物/);
    assert.match(detailed, /本机原文件未上云（曾引用：a\.pdf、b\.doc 等）/);
    assert.match(detailed, /如需核对原文可点附件手动添加/);
    assert.ok(!/已上传|已上云/.test(detailed), '引用原文件未上云，不得误写为已上传');

    // 仅 artifacts_meta 时按真实条目数统计
    state.activePcSession = {
      id: pc.id,
      engine: 'agy',
      artifacts_meta: [{ name: 'only.md', bytes: 3, mtime: 1 }],
      referenced_files: [],
    };
    env.api.updatePcHandoffFileHint();
    assert.match(env.nodes.pcHandoffFileHint.textContent, /已随行 1 份会话文本产物；本机原文件未上云，如需核对原文可点附件手动添加/);

    // 仅 referenced_files 时不得出现“已随行文本产物”
    state.activePcSession = {
      id: pc.id,
      engine: 'agy',
      artifact_count: 0,
      referenced_files: [{ path: 'only.pdf', kind: 'pdf', reason: 'text' }],
    };
    env.api.updatePcHandoffFileHint();
    const refsOnly = env.nodes.pcHandoffFileHint.textContent;
    assert.match(refsOnly, /^未随行会话文本产物；本机原文件未上云（曾引用：only\.pdf）/);
    assert.ok(!/已随行/.test(refsOnly));

    // 切至 Mode B：隐藏附件按钮与提示条；清空内容
    state.pcTargetMode = 'B';
    env.api.syncPcHandoffAttachUI();
    assert.equal(env.nodes.attachBtn.hidden, true, 'Mode B 必须隐藏附件按钮');
    assert.equal(env.nodes.pcHandoffFileHint.hidden, true, 'Mode B 必须隐藏提示条');
    assert.equal(env.nodes.pcHandoffFileHint.textContent, '');

    // 切离本机会话回到普通云端会话：恢复原附件入口并隐藏提示条
    state.activePcSessionId = null;
    state.activePcSession = null;
    state.pcTargetMode = 'A';
    env.api.syncPcHandoffAttachUI();
    assert.equal(env.nodes.attachBtn.hidden, false, '普通云端会话应显示附件按钮');
    assert.equal(env.nodes.attachBtn.title, '添加附件或粘贴图片');
    assert.equal(env.nodes.pcHandoffFileHint.hidden, true);
  }

  // 场景 B：Mode A 纯附件提交随 handoff 发送，成功后清空 files 并释放预览
  {
    const file = fakeFile('note.txt');
    const env = bootEnv(async (url) => {
      if (url.endsWith('/handoff')) {
        return {
          ok: true,
          handoff_handled_takeover: true,
          handoff_action: 'sent',
          thread: { id: 'cloud-cap-1', title: '附件接力', running: true },
          messages: [],
          started: { assistant_message: { id: 1, role: 'assistant', status: 'streaming' } },
        };
      }
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    const pc = { id: 'pc:1:agy:s2', engine: 'agy', workspace_dir: '/workspace/demo', running: false };
    state.pcSessions = [pc];
    state.activePcSessionId = pc.id;
    state.activePcSession = pc;
    state.pcTargetMode = 'A';
    env.api.queueFiles([file]);
    assert.equal(env.api.getFiles().length, 1, 'Mode A 应允许选择附件');
    assert.equal(env.nodes.promptInput.value, '');

    const ok = await env.api.submitComposer();
    assert.equal(ok, true, JSON.stringify(env.toasts));
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].url, '/api/pc/sessions/pc%3A1%3Aagy%3As2/handoff');
    assert.equal(env.calls[0].body.text, '');
    assert.ok(env.calls[0].form instanceof TestFormData, 'Mode A 附件接力必须使用 FormData');
    assert.deepEqual(plain(env.calls[0].body.files), [{ name: 'note.txt', type: 'text/plain', size: 12 }]);
    assert.equal(env.calls[0].form.getAll('files')[0], file, 'FormData 必须携带原始 File');
    assert.equal(env.calls[0].body.attachments, undefined, '不得再发送 Base64 attachments 字段');
    assert.equal(env.api.getFiles().length, 0, '成功后应清空待发附件');
    assert.equal(env.released.includes(file), true, '成功后应释放附件预览 URL');
    assert.equal(state.activePcSessionId, null);
    assert.equal(state.activeThreadId, 'cloud-cap-1');
  }

  // 场景 C：Mode A handoff 失败时完整恢复草稿文本与 files，且不释放预览
  {
    const file = fakeFile('keep.txt');
    const env = bootEnv(async (url) => {
      if (url.endsWith('/handoff')) throw new Error('network down');
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    const pc = { id: 'pc:1:agy:s3', engine: 'agy', workspace_dir: '/workspace/demo', running: false };
    state.pcSessions = [pc];
    state.activePcSessionId = pc.id;
    state.activePcSession = pc;
    state.pcTargetMode = 'A';
    state.quotes = [{ id: 'q1', text: '引用的上下文' }];
    env.nodes.promptInput.value = '保留草稿';
    env.api.setFiles([file]);

    const ok = await env.api.submitComposer();
    assert.equal(ok, false);
    assert.equal(env.nodes.promptInput.value, '保留草稿');
    assert.equal(env.api.getFiles().length, 1);
    assert.equal(env.api.getFiles()[0], file);
    assert.deepEqual(plain(state.quotes), [{ id: 'q1', text: '引用的上下文' }]);
    assert.equal(env.released.includes(file), false, '失败时不得提前释放预览');
    assert.ok(env.toasts.some((text) => text.includes('发送失败')));
    assert.equal(state.activePcSessionId, pc.id);
  }

  // 场景 D：纯立即接力按钮存在待发附件时中止并提示，绝不偷传或误清空
  {
    const file = fakeFile('pending.pdf');
    const env = bootEnv(async (url) => {
      throw new Error('不应发出请求: ' + url);
    });
    const { state } = env.api;
    const pc = { id: 'pc:1:agy:s4', engine: 'agy', workspace_dir: '/workspace/demo', running: false };
    state.pcSessions = [pc];
    state.activePcSessionId = pc.id;
    state.activePcSession = pc;
    state.pcTargetMode = 'A';
    env.api.setFiles([file]);
    env.nodes.promptInput.value = '草稿仍保留';

    await env.api.handoffActivePcSession();
    assert.equal(env.calls.length, 0, '有待发附件时纯立即接力不得发出 handoff');
    assert.equal(state.pcHandoffInFlight, false);
    assert.equal(env.api.getFiles()[0], file);
    assert.equal(env.nodes.promptInput.value, '草稿仍保留');
    assert.equal(
      env.toasts.at(-1),
      '输入框中有待发附件，请直接点击发送按钮连同附件接力上云，或先移除附件'
    );
  }

  // 场景 E：Mode B 下阻止新增/提交附件，并在切换至 Mode B 时给出轻提示
  {
    const file = fakeFile('blocked.txt');
    const env = bootEnv(async (url) => {
      throw new Error('不应发出请求: ' + url);
    });
    const { state } = env.api;
    const pc = { id: 'pc:1:agy:s5', engine: 'agy', workspace_dir: '/workspace/demo', running: false };
    state.pcSessions = [pc];
    state.activePcSessionId = pc.id;
    state.activePcSession = pc;
    state.pcTargetMode = 'B';
    state.pcHosts = [{ host_id: 'h1', mode: 'B', ws_connected: true, online: true }];

    env.api.queueFiles([file]);
    assert.equal(env.api.getFiles().length, 0, 'Mode B 不允许新增附件');
    assert.ok(env.toasts.at(-1).includes('本机模式 B 暂不支持附带文件'));

    // 在 Mode A 选好附件后切到 Mode B：提醒一次且阻止带附件误发
    state.pcTargetMode = 'A';
    env.api.queueFiles([file]);
    assert.equal(env.api.getFiles().length, 1);
    state.pcTargetMode = 'B';
    env.api.syncPcHandoffAttachUI();
    assert.ok(env.toasts.at(-1).includes('本机模式 B') && env.toasts.at(-1).includes('附件'));
    env.nodes.promptInput.value = '不要误发';
    const ok = await env.api.submitComposer();
    assert.equal(ok, false);
    assert.equal(env.calls.length, 0);
    assert.equal(env.api.getFiles().length, 1, 'Mode B 阻止误发时不得静默吞掉附件');
    assert.equal(env.nodes.promptInput.value, '不要误发');
    assert.ok(env.toasts.at(-1).includes('本机模式 B 不支持随消息发送附件'));
  }

  console.log('PC 转云端附件胶囊前端契约通过（5 组场景）');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
