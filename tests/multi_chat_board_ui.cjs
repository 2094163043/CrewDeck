'use strict';
/**
 * tests/multi_chat_board_ui.cjs
 * 用 Node vm + 极简 DOM 桩加载 86_multi_chat_board.js，验证多对话并排看板的核心行为。
 * 不依赖浏览器 / 外部包，直接 node tests/multi_chat_board_ui.cjs 即可。
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.resolve(__dirname, '../static/src/86_multi_chat_board.js'), 'utf8');
const TICK = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
function ok(cond, msg) {
  if (!cond) throw new Error('断言失败：' + msg);
  passed += 1;
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error('断言失败：' + msg + '\n  实际=' + a + '\n  期望=' + b);
  passed += 1;
}

/* ---------------- 极简 DOM 桩 ---------------- */

const ALL = []; // 所有创建过的元素，便于按 class 查找
let CURRENT_OWNER = null; // 当前 vm 实例的归属标记，避免跨用例串元素

function makeHtmlCollection(getItems) {
  // 使用代理按需暴露数字索引，集合增长后新节点同样可访问。
  return new Proxy({}, {
    get(_target, prop) {
      const items = getItems();
      if (prop === 'length') return items.length;
      if (prop === 'item') return (index) => items[index] || null;
      if (prop === Symbol.iterator) return function* () { yield* items; };
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return items[Number(prop)];
      return undefined;
    }
  });
}

function makeEl(tag) {
  const listeners = new Map();
  let openValue = false;
  let toggleQueued = false;
  const el = {
    tagName: String(tag).toUpperCase(),
    __owner: CURRENT_OWNER,
    id: '',
    className: '',
    hidden: false,
    disabled: false,
    // 真实浏览器修改 open 后异步派发 toggle，且连续修改会合并为一次任务。
    get open() { return openValue; },
    set open(value) {
      const next = Boolean(value);
      if (next === openValue) return;
      openValue = next;
      if (!toggleQueued) {
        toggleQueued = true;
        setTimeout(() => {
          toggleQueued = false;
          el.dispatchEvent({ type: 'toggle' });
        }, 0);
      }
    },
    value: '',
    textContent: '',
    nodeType: 1,
    dataset: {},
    __children: [],
    // 模拟真实 HTMLCollection：实时视图、支持索引与迭代，但不提供数组的 slice / filter / find。
    get children() { return makeHtmlCollection(() => el.__children); },
    get childNodes() { return makeHtmlCollection(() => el.__children); },
    get firstChild() { return el.__children[0] || null; },
    get lastChild() { return el.__children[el.__children.length - 1] || null; },
    get content() {
      if (el.tagName !== 'TEMPLATE') return null;
      if (!el.__content) el.__content = makeEl('fragment');
      return el.__content;
    },
    set children(value) { el.__children = Array.from(value || []); },
    parentNode: null,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    __q: new Map(),
    __html: '',
    style: { setProperty(k, v) { el.style[k] = v; } },
    classList: {
      add(c) { el.className = (el.className + ' ' + c).trim(); },
      remove(c) { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      toggle(c, on) { if (on) el.classList.add(c); else el.classList.remove(c); },
      contains(c) { return el.className.split(/\s+/).includes(c); }
    },
    get innerHTML() {
      // 动态子节点序列化，供既有 innerHTML 断言覆盖局部更新后的真实结构。
      if (el.__children.length) {
        return el.__children.map((child) => child.outerHTML).join('');
      }
      return el.__html;
    },
    set innerHTML(v) {
      el.__html = String(v);
      for (const child of el.__children) child.parentNode = null;
      el.__children = [];
      if (el.tagName === 'TEMPLATE') {
        el.__content = makeEl('fragment');
        parseSimpleHtml(el.__html, el.__content);
      } else if (el.classList.contains('mcb-thought-body')) {
        // 仅为思考/过程正文解析子节点，其他容器保持原有轻量桩行为。
        parseSimpleHtml(el.__html, el);
      }
    },
    get outerHTML() {
      if (el.nodeType === 3) return escapeText(el.textContent);
      const tag = el.tagName.toLowerCase();
      const attrs = [];
      if (el.id) attrs.push(' id="' + el.id + '"');
      if (el.className) attrs.push(' class="' + el.className + '"');
      for (const [key, value] of Object.entries(el.dataset)) {
        attrs.push(' data-' + key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) + '="' + value + '"');
      }
      if (el.open) attrs.push(' open');
      const content = el.__children.length
        ? el.__children.map((child) => child.outerHTML).join('')
        : (el.textContent ? escapeText(el.textContent) : el.__html);
      return '<' + tag + attrs.join('') + '>' + content + '</' + tag + '>';
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== el) {
        child.parentNode.__children = child.parentNode.__children.filter((x) => x !== child);
      }
      child.parentNode = el;
      if (!el.__children.includes(child)) el.__children.push(child);
      return child;
    },
    remove() {
      const parent = el.parentNode;
      if (parent) parent.__children = parent.__children.filter((x) => x !== el);
      el.parentNode = null;
    },
    replaceWith(next) {
      const parent = el.parentNode;
      if (!parent) return;
      const index = parent.__children.indexOf(el);
      if (index >= 0) parent.__children[index] = next;
      next.parentNode = parent;
      el.parentNode = null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev.type) || [];
      for (const fn of list) fn(ev);
      return !ev.defaultPrevented;
    },
    click() {
      el.dispatchEvent({
        type: 'click', target: el,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {}
      });
    },
    // 懒创建子节点：模块只做 querySelector 取固定控件，足够支撑断言
    querySelector(sel) {
      if (!el.__q.has(sel)) el.__q.set(sel, makeEl('div'));
      return el.__q.get(sel);
    },
    querySelectorAll() { return []; },
    closest(sel) {
      const m = /\[data-([\w-]+)\]/.exec(sel);
      let node = el;
      while (node) {
        if (m) {
          const key = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          if (node.dataset && node.dataset[key] != null) return node;
        }
        node = node.parentNode;
      }
      return null;
    },
    setAttribute(k, v) { el[k] = v; },
    removeAttribute(k) { delete el[k]; },
    focus() {},
    blur() {},
    getBoundingClientRect() { return { width: 320, height: 240, left: 0, top: 0, right: 320, bottom: 240 }; }
  };
  ALL.push(el);
  return el;
}

function decodeText(text) {
  return String(text).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// template 桩解析嵌套行内节点，用于验证段落/code/strong 在增量更新中的身份复用。
function parseSimpleHtml(html, parent) {
  const source = String(html || '');
  const stack = [parent];
  const pattern = /<\/?([a-z][\w-]*)([^>]*)>|([^<]+)/gi;
  const voidTags = new Set(['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR']);
  let match;
  while ((match = pattern.exec(source))) {
    if (match[3] != null) {
      const text = makeEl('#text');
      text.nodeType = 3;
      text.textContent = decodeText(match[3]);
      stack[stack.length - 1].appendChild(text);
      continue;
    }
    const tag = match[1].toUpperCase();
    if (match[0].startsWith('</')) {
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index].tagName === tag) { stack.length = index; break; }
      }
      continue;
    }
    const node = makeEl(tag);
    const className = /\bclass="([^"]*)"/i.exec(match[2]);
    const id = /\bid="([^"]*)"/i.exec(match[2]);
    if (className) node.className = decodeText(className[1]);
    if (id) node.id = decodeText(id);
    stack[stack.length - 1].appendChild(node);
    if (!voidTags.has(tag) && !match[0].endsWith('/>')) stack.push(node);
  }
}

function escapeText(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function makeDocument() {
  const stage = makeEl('main');
  stage.id = 'mainStage';
  const doc = {
    hidden: false,
    body: makeEl('body'),
    documentElement: makeEl('html'),
    __board: null,
    getElementById(id) {
      if (id === 'multiChatBoard') return doc.__board;
      if (id === 'mainStage') return stage;
      return null;
    },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; }
  };
  // appendChild 时登记看板根节点，模拟真实 DOM 的 id 查询
  const originAppend = stage.appendChild.bind(stage);
  stage.appendChild = (child) => {
    if (child && child.id === 'multiChatBoard') doc.__board = child;
    return originAppend(child);
  };
  return doc;
}

function makeStorage(backing) {
  const map = backing || new Map();
  return {
    __map: map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

const DEFAULT_THREADS = [
  { id: 't1', title: '会话一', engine: 'claude', running: true },
  { id: 't2', title: '会话二', engine: 'gpt', status: 'streaming' },
  { id: 't3', title: '会话三', engine: 'gemini' },
  { id: 't4', title: '会话四', engine: 'claude' },
  { id: 't5', title: '会话五', engine: 'gpt' },
  { id: 't6', title: '会话六', engine: 'gemini' },
  { id: 't7', title: '会话七', engine: 'claude' }
];

// 创建一个独立 vm 环境；同一 storage 传入可验证持久化恢复
function bootstrap(options = {}) {
  const owner = {};
  CURRENT_OWNER = owner;
  const doc = makeDocument();
  const storage = options.storage || makeStorage();
  const calls = [];
  const toasts = [];
  const jumps = [];
  const iconFeedbackCalls = [];
  let seq = 0;

  const messagesFor = options.messagesFor || ((id) => [
    { role: 'user', content: '来自' + id + '的提问' },
    { role: 'assistant', content: '来自' + id + '的答复', reasoning: '先分析' + id }
  ]);

  const sandbox = {
    document: doc,
    localStorage: storage,
    console,
    setTimeout,
    clearTimeout,
    innerWidth: options.width || 1440,
    addEventListener() {},
    removeEventListener() {},
    state: {
      activeThreadId: options.activeThreadId === undefined ? 't1' : options.activeThreadId,
      threads: (options.threads || DEFAULT_THREADS).map((t) => Object.assign({}, t))
    },
    async apiFetch(url, opts = {}) {
      const method = opts.method || 'GET';
      let body = null;
      try { body = opts.body ? JSON.parse(opts.body) : null; } catch (err) {}
      calls.push({ url, method, body });
      if (method === 'GET') {
        const m = /^\/api\/threads\/([^/?]+)\?page=1$/.exec(url);
        const id = m ? decodeURIComponent(m[1]) : '';
        return {
          thread: { id, title: '会话' + id.slice(1), engine: 'claude', running: false },
          messages: messagesFor(id)
        };
      }
      if (/\/send$/.test(url)) return { ok: true, seq: (seq += 1) };
      if (/\/stop$/.test(url)) return { ok: true };
      return {};
    },
    renderMarkdown: options.renderMarkdown || ((text) => '<p class="md">' + String(text) + '</p>'),
    escapeHtml: (text) => String(text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    iconForEngine: (engine) => '◆' + (engine || 'na'),
    selectThread: (id) => jumps.push(id),
    showToast: (msg) => toasts.push(msg)
  };
  if (options.extractInlineThink) sandbox.extractInlineThink = options.extractInlineThink;
  if (options.streamProjection) sandbox.TailAIStreamProjection = options.streamProjection;
  if (options.streamParts) sandbox.streamParts = options.streamParts;
  if (options.trimStreamTail) sandbox.trimStreamTail = options.trimStreamTail;
  if (options.cleanSessionTitle) sandbox.cleanSessionTitle = options.cleanSessionTitle;
  if (options.TailAIPreviewBridge) sandbox.TailAIPreviewBridge = options.TailAIPreviewBridge;
  if (options.copyTextSafe) sandbox.copyTextSafe = options.copyTextSafe;
  if (options.open) sandbox.open = options.open;
  sandbox.IconButtonFeedback = options.iconButtonFeedback || {
    setBusy(btn, opts = {}) {
      iconFeedbackCalls.push({ action: 'setBusy', btn, options: opts });
      btn.classList.remove('is-refresh-done', 'is-refresh-restoring', 'is-feedback-error');
      btn.classList.add('is-busy', 'is-spinning');
    },
    setDone(btn, opts = {}) {
      iconFeedbackCalls.push({ action: 'setDone', btn, options: opts });
      btn.classList.remove('is-busy', 'is-spinning');
      btn.classList.add('is-refresh-done');
    },
    setError(btn, opts = {}) {
      iconFeedbackCalls.push({ action: 'setError', btn, options: opts });
      btn.classList.remove('is-busy', 'is-spinning', 'is-refresh-done');
      btn.classList.add('is-feedback-error');
    },
    restore(btn, opts = {}) {
      iconFeedbackCalls.push({ action: 'restore', btn, options: opts });
      btn.classList.remove('is-busy', 'is-spinning', 'is-refresh-done', 'is-feedback-error');
      btn.classList.toggle('is-refresh-restoring', opts.restoring !== false);
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: '86_multi_chat_board.js' });

  const MB = sandbox.window.MultiChatBoard;
  if (!MB) throw new Error('脚本未导出 window.MultiChatBoard');

  const boardEl = () => doc.__board;
  const grid = () => boardEl().querySelector('#mcbGrid');
  const gridChildren = () => Array.from(grid().children);
  const ghostSlots = () => gridChildren().filter((e) => String(e.className).split(/\s+/).includes('mcb-ghost-slot'));
  const emptyStates = () => gridChildren().filter((e) => String(e.className).split(/\s+/).includes('mcb-empty'));
  const countText = () => boardEl().querySelector('#mcbCount').textContent;
  const badge = () => boardEl().querySelector('#mcbRunningBadge');
  const cards = () => ALL.filter((e) => e.__owner === owner && String(e.className).split(/\s+/).includes('mcb-card'));
  const cardOf = (id) => cards().find((c) => c.dataset.threadId === id);
  const inputOf = (id) => cardOf(id).querySelector('.mcb-input');
  const sendCount = (id) => calls.filter((c) => c.method === 'POST' && c.url === '/api/threads/' + id + '/send').length;
  const stopCount = (id) => calls.filter((c) => c.method === 'POST' && c.url === '/api/threads/' + id + '/stop').length;
  const getCount = (id) => calls.filter((c) => c.method === 'GET' && c.url === '/api/threads/' + id + '?page=1').length;
  const sendBody = (id) => {
    const hit = calls.find((c) => c.method === 'POST' && c.url === '/api/threads/' + id + '/send');
    return hit ? hit.body : null;
  };

  return {
    MB, sandbox, doc, storage, calls, toasts, jumps, iconFeedbackCalls,
    boardEl, grid, gridChildren, ghostSlots, emptyStates, countText, badge,
    cards, cardOf, inputOf, sendCount, stopCount, getCount, sendBody
  };
}

function key(el, props) {
  const ev = Object.assign({
    type: 'keydown', target: el, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }
  }, props);
  el.dispatchEvent(ev);
  return ev;
}

// 构造一个只带 dataset 的点击目标，模拟事件委托里 closest 命中的元素
function fakeHit(dataset) {
  return { dataset, closest() { return this; } };
}

const PENDING_OUTCOME = {
  outcome: 'pending', reason: 'running', isEffectiveDone: false,
  isInterrupted: false, isFailed: false, isAwaitingInput: false
};

// 与 TailAIStreamProjection 契约一致的测试替身：晋升状态按消息对象粘滞保留。
function makeTestProjection(calls, outcomeFor) {
  const promoted = new WeakMap();
  return {
    projectStreamMessage(msg, options = {}) {
      calls.push({ msg, index: options.index, thread: options.thread });
      let content = String(msg.content || '');
      let thinking = String(msg.thinking || msg.reasoning || '');
      const inline = /<think>([\s\S]*?)<\/think>/.exec(content);
      if (inline) {
        content = content.replace(inline[0], '').trim();
        thinking = thinking ? thinking + '\n' + inline[1] : inline[1];
      }
      const isStreaming = msg.status === 'streaming';
      if (isStreaming && content.replace(/\s+/g, '').length >= 480) promoted.set(msg, true);
      const isPromoted = !isStreaming || promoted.get(msg) === true;
      const body = isPromoted ? content : '';
      const provisionalBody = isPromoted ? '' : content;
      const completed = { outcome: 'completed', reason: 'completed', isEffectiveDone: true, isInterrupted: false, isFailed: false, isAwaitingInput: false };
      return {
        parsed: { content, thinking }, sm: {},
        bodyState: { body, provisionalBody, promoted: isPromoted, segmentKey: null },
        body, provisionalBody, isPromoted, thinking,
        outcome: outcomeFor ? outcomeFor(msg, options.thread) : (isStreaming ? PENDING_OUTCOME : completed),
        isStreaming, hasThinking: Boolean(thinking || provisionalBody)
      };
    }
  };
}

function testEffectiveOutcome(msg, thread) {
  const source = msg || {}, ctx = thread || {};
  const result = (outcome, reason) => ({
    outcome, reason, isEffectiveDone: outcome === 'completed',
    isInterrupted: outcome === 'interrupted', isFailed: outcome === 'failed', isAwaitingInput: outcome === 'awaiting_input'
  });
  const status = String(source.status || ctx.status || '').toLowerCase();
  if (['error', 'failed'].includes(status)) return result('failed', 'status_failed');
  if (['interrupted', 'stopped', 'cancelled', 'canceled'].includes(status)) return result('interrupted', 'status_interrupted');
  if (String(ctx.inbox_kind || source.inbox_kind || '').toLowerCase() === 'interrupted') return result('interrupted', 'inbox_kind');
  const watchdog = source.stage_metrics?.silence_watchdog?.state || ctx.stage_metrics?.silence_watchdog?.state;
  if (status === 'done' && watchdog === 'auto_ended') return result('interrupted', 'watchdog_auto_ended');
  const tools = source.stored_plans || source.tool_events || ctx.stored_plans || ctx.tool_events || [];
  const steps = tools.map((tool) => tool.detail?.steps || tool.detail?.todos || tool.output?.steps || tool.output?.todos || []).find(Array.isArray);
  if (status === 'done' && steps) {
    if (steps.some((step) => step.status === 'failed')) return result('interrupted', 'plan_failed');
    if (steps.some((step) => ['pending', 'in_progress'].includes(step.status))) return result('interrupted', 'plan_unfinished');
  }
  return status === 'done' ? result('completed', 'completed') : PENDING_OUTCOME;
}

function makeTestStreamParts(calls) {
  const render = (text) => text ? '<p class="md">' + text + '</p>' : '';
  return (body, key, previous) => {
    const start = previous?.end || 0;
    const boundary = body.lastIndexOf('\n\n');
    const end = boundary >= start ? boundary + 2 : start;
    const parts = {
      end, stable: render(body.slice(0, end)),
      added: previous ? render(body.slice(start, end)) : '', tail: render(body.slice(end)),
      codeIndex: 0, imgIndex: 0, seenImages: new Map()
    };
    calls.push({ body, key, previous, end });
    return parts;
  };
}

/* ---------------- 用例 ---------------- */

async function main() {
  // 1. 列数降级：三端视口 + 手动上限
  {
    const { MB } = bootstrap({ width: 390 });
    // 先放 6 个会话便于验证自动列数
    ['t1', 't2', 't3', 't4', 't5', 't6'].forEach((id) => MB.addThread(id));
    eq(MB.computeEffectiveColumns('auto', 1440), 3, '桌面 auto 最多 3 列');
    eq(MB.computeEffectiveColumns(4, 1440), 4, '桌面手动 4 列');
    eq(MB.computeEffectiveColumns('auto', 820), 2, '平板 auto 降为 2 列');
    eq(MB.computeEffectiveColumns(4, 820), 2, '平板手动 4 列也压到 2 列');
    eq(MB.computeEffectiveColumns(3, 390), 1, '手机强制单列');
    eq(MB.computeEffectiveColumns('auto', 390), 1, '手机 auto 单列');
    eq(MB.computeEffectiveColumns(2, 1440), 2, '桌面手动 2 列');
    eq(MB.computeEffectiveColumns(4, 1180), 4, '1180 起允许 4 列');
  }

  // 2. 上限 6 与去重 + 持久化内容
  {
    const { MB, storage } = bootstrap();
    ['t1', 't2', 't3', 't4', 't5', 't6', 't7'].forEach((id) => MB.addThread(id));
    eq(MB.getState().threadIds, ['t1', 't2', 't3', 't4', 't5', 't6'], '最多 6 个，t7 被拒');
    ok(MB.addThread('t3') === false, '重复 ID 不允许再次加入');
    ok(MB.addThread('') === false, '空 ID 被忽略');
    MB.setColumns(3);
    const saved = JSON.parse(storage.getItem('tailai_multichat_v1'));
    eq(saved.threadIds.length, 6, 'localStorage 持久化 6 个 ID');
    eq(saved.columns, 3, 'localStorage 持久化列数');
  }

  // 3. localStorage 持久化恢复（新 vm 实例 + 同一存储）
  {
    const shared = makeStorage();
    const first = bootstrap({ storage: shared });
    ['t1', 't2', 't3'].forEach((id) => first.MB.addThread(id));
    first.MB.setColumns(2);

    const second = bootstrap({ storage: shared });
    second.MB.open();
    await TICK();
    eq(second.MB.getState().threadIds, ['t1', 't2', 't3'], '重载后恢复会话列表');
    eq(second.MB.getState().columns, 2, '重载后恢复列数偏好');
    eq(second.getCount('t1'), 1, '恢复后按已选列表拉取消息');
  }

  // 4. open / addThread 拉取消息并渲染（且绝不注入内联 <style>）
  {
    const { MB, doc, boardEl, grid, cardOf, getCount } = bootstrap();
    MB.open();
    await TICK();
    ok(doc.__board && !doc.__board.hidden, 'open 后看板显示');
    eq(MB.getState().threadIds, ['t1'], '首次打开默认载入当前会话');
    ok(cardOf('t1'), '生成 t1 面板');
    ok(cardOf('t1').querySelector('.mcb-body').innerHTML.includes('来自t1的答复'), '渲染消息正文');
    ok(cardOf('t1').querySelector('.mcb-body').innerHTML.includes('先分析t1'), '渲染思考块');
    ok(cardOf('t1').querySelector('.mcb-input').tagName === 'DIV', '每个面板有独立输入框');
    ok(!String(boardEl().innerHTML).toLowerCase().includes('<style'), '脚本不向 DOM 注入内联 <style>');
    ok(boardEl().innerHTML.includes('mcb-bar-left') && boardEl().innerHTML.includes('mcb-count'), '顶栏结构与 app.css 对齐');

    MB.addThread('t2');
    await TICK();
    eq(getCount('t2'), 1, 'addThread 时拉取该会话消息');
    eq(grid().dataset.cols, '2', '桌面 2 个会话 auto 取 2 列');
    eq(grid().dataset.rows, '1', '两张卡一行铺满');
  }

  // 5. 手机视口：标签条 + 单列
  {
    const { MB, boardEl, ghostSlots } = bootstrap({ width: 390 });
    MB.addThread('t1');
    MB.addThread('t2');
    MB.open();
    await TICK();
    eq(MB.getState().threadIds, ['t1', 't2'], '手机端两个会话可同时选中');
    eq(boardEl().querySelector('#mcbGrid').dataset.cols, '1', '手机网格降为 1 列');
    ok(boardEl().querySelector('#mcbTabs').hidden === false, '手机显示顶部标签条');
    ok(boardEl().querySelector('#mcbCols').hidden === true, '手机隐藏列数切换');
    ok(boardEl().querySelector('#mcbTabs').innerHTML.includes('data-tab="t1"'), '标签条渲染已选会话');
    ok(boardEl().querySelector('#mcbTabs').innerHTML.includes('data-tab="t2"'), '两个标签都在');
    ok(boardEl().querySelector('#mcbTabs').innerHTML.includes('mcb-tab-dot'), '标签带状态圆点');
    eq(ghostSlots().length, 0, '手机端不挂快捷空槽位');
  }

  // 6. 独立发送 + 停止接口（body 字段必须与后端 text/mode 契约一致）
  {
    const { MB, cardOf, inputOf, sendCount, stopCount, sendBody, toasts } = bootstrap();
    MB.open();
    MB.addThread('t2');
    MB.addThread('t3');
    await TICK();

    const input1 = inputOf('t1');
    input1.value = '继续 t1';
    key(input1, { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 });
    await TICK();
    eq(sendCount('t1'), 1, 't1 面板 Enter 发送一次');
    eq(sendBody('t1'), { text: '继续 t1', engine: 'claude', mode: 'queue' }, '运行中会话发送 text + 引擎 + 排队模式');
    ok(toasts.includes('已加入队列，当前轮结束后自动执行'), '排队发送给出轻提示');
    eq(input1.value, '', '发送后清空输入框');

    const input2 = inputOf('t2');
    input2.value = '继续 t2';
    key(input2, { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 });
    await TICK();
    eq(sendCount('t2'), 1, 't2 面板独立发送');
    eq(sendBody('t2'), { text: '继续 t2', engine: 'gpt', mode: 'queue' }, 'streaming 会话同样走排队');
    eq(sendCount('t1'), 1, 't1 未被 t2 的发送影响');

    const input3 = inputOf('t3');
    input3.value = '继续 t3';
    key(input3, { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 });
    await TICK();
    eq(sendBody('t3'), { text: '继续 t3', engine: 'gemini' }, '非运行中会话不带 mode');

    // Shift+Enter 只换行不发送
    const before = sendCount('t1');
    key(input1, { key: 'Enter', shiftKey: true, isComposing: false, keyCode: 13 });
    await TICK();
    eq(sendCount('t1'), before, 'Shift+Enter 不发送');

    cardOf('t1').querySelector('.mcb-stop').click();
    await TICK();
    eq(stopCount('t1'), 1, '停止按钮调用 /stop');
  }

  // 7. IME 组合态保护
  {
    const { MB, inputOf, sendCount } = bootstrap();
    MB.open();
    await TICK();
    const input = inputOf('t1');
    input.value = '中文候选';
    input.dispatchEvent({ type: 'compositionstart', target: input });
    key(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    key(input, { key: 'Enter', isComposing: false, keyCode: 229 });
    await TICK();
    eq(sendCount('t1'), 0, 'composition 期间 Enter 不误发');

    input.dispatchEvent({ type: 'compositionend', target: input });
    key(input, { key: 'Enter', isComposing: false, keyCode: 13 });
    await TICK();
    eq(sendCount('t1'), 1, 'compositionend 后正常 Enter 发送');
  }

  // 8. handleWsEvent 定向刷新 + 页面隐藏抑制
  {
    const { MB, doc, getCount } = bootstrap();
    MB.open();
    MB.addThread('t2');
    await TICK();
    const base1 = getCount('t1'), base2 = getCount('t2');

    ok(MB.handleWsEvent({ thread_id: 't1' }) === true, '命中已打开面板返回 true');
    MB.handleWsEvent({ thread_id: 't1' });
    MB.handleWsEvent({ type: 'message', data: { thread_id: 't1' } });
    await TICK(260);
    eq(getCount('t1'), base1 + 1, '180ms 防抖后只刷新一次');
    eq(getCount('t2'), base2, '未命中的 t2 不刷新');

    ok(MB.handleWsEvent({ thread_id: 't9' }) === false, '未打开会话直接忽略');
    doc.hidden = true;
    ok(MB.handleWsEvent({ thread_id: 't1' }) === false, '页面隐藏时不刷新');
    await TICK(220);
    eq(getCount('t1'), base1 + 1, '隐藏期间无额外请求');
    doc.hidden = false;
  }

  // 9. close 清理状态与定时器
  {
    const { MB, doc, getCount, storage } = bootstrap();
    MB.open();
    await TICK();
    const base = getCount('t1');
    MB.handleWsEvent({ thread_id: 't1' }); // 已挂起一个 180ms 定时器
    ok(MB.isOpen() === true, 'close 前处于打开态');
    MB.close();
    ok(MB.isOpen() === false, 'close 后 isOpen 为 false');
    ok(doc.__board.hidden === true, 'close 后看板隐藏');
    await TICK(240);
    eq(getCount('t1'), base, 'close 已清除防抖定时器，不再请求');
    eq(JSON.parse(storage.getItem('tailai_multichat_v1')).threadIds, ['t1'], 'close 保留持久化选择');

    // 重新打开仍可恢复
    MB.open();
    await TICK();
    ok(doc.__board.hidden === false && MB.isOpen() === true, '可重新打开');
  }

  // 10. 单卡 + 快捷空槽位：铺满高度，且不污染 .mcb-card 数量
  {
    const { MB, grid, ghostSlots, cards, countText } = bootstrap();
    MB.open();
    await TICK();
    eq(MB.getState().threadIds, ['t1'], '单卡场景已选 1 个会话');
    eq(grid().dataset.count, '1', 'dataset.count 反映真实卡片数');
    eq(grid().dataset.rows, '1', '单卡 + 空槽位仍为一行');
    eq(cards().length, 1, '.mcb-card 数量仍为 1');
    eq(ghostSlots().length, 1, '挂载一个快捷空槽位');
    const ghost = ghostSlots()[0];
    ok(ghost.dataset.mcbGhost === '1', '空槽位带 data-mcb-ghost');
    ok(!String(ghost.className).split(/\s+/).includes('mcb-card'), '空槽位绝不带 mcb-card 类名');
    ok(ghost.innerHTML.includes('添加并排对话'), '空槽位标题正确');
    ok(ghost.innerHTML.includes('mcb-ghost-ic'), '空槽位使用 app.css 的 mcb-ghost-ic');
    ok(ghost.innerHTML.includes('mcb-ghost-tag is-running'), '运行中会话优先并带状态标签');
    ok(ghost.innerHTML.indexOf('data-ghost-add="t2"') >= 0 &&
      ghost.innerHTML.indexOf('data-ghost-add="t2"') < ghost.innerHTML.indexOf('data-ghost-add="t3"'),
    '运行中会话排在快捷列表最前');
    eq(countText(), '1 / 6', '计数胶囊显示 1 / 6');

    ghost.dispatchEvent({ type: 'click', target: fakeHit({ ghostAdd: 't2' }) });
    await TICK();
    eq(MB.getState().threadIds, ['t1', 't2'], '点击快捷会话直接加入');
    eq(grid().dataset.count, '2', '加入后 dataset.count 同步');
    eq(ghostSlots().length, 0, '列数已满后不再挂空槽位');
  }

  // 11. 0 会话空状态
  {
    const { MB, grid, emptyStates, cards } = bootstrap({ threads: [], activeThreadId: '' });
    MB.open();
    await TICK();
    eq(MB.getState().threadIds, [], '没有可自动载入的当前会话');
    eq(grid().dataset.count, '0', '零会话时 dataset.count 为 0');
    eq(emptyStates().length, 1, '挂载居中空状态');
    eq(cards().length, 0, '空状态不生成卡片');
    const empty = emptyStates()[0];
    ok(empty.dataset.mcbEmpty === '1', '空状态带 data-mcb-empty');
    ok(empty.innerHTML.includes('尚未加入并排对话'), '空状态标题正确');
    ok(empty.innerHTML.includes('data-ghost-running') && empty.innerHTML.includes('data-ghost-search'), '空状态复用快捷操作');
  }

  // 12. 行数计算：4 张卡 3 列时排两行
  {
    const { MB, grid } = bootstrap();
    ['t1', 't2', 't3', 't4'].forEach((id) => MB.addThread(id));
    MB.open();
    await TICK();
    eq(grid().dataset.count, '4', '4 张卡');
    eq(grid().dataset.cols, '3', '桌面 auto 3 列');
    eq(grid().dataset.rows, '2', '4 张卡按 3 列排两行');
    eq(MB.getState().threadIds.length, 4, '四路会话全部保留');
  }

  // 13. 思考块：renderMarkdown 渲染 + 运行中始终展开、整轮结束收起、用户手动收起优先
  {
    const t1Messages = [{ role: 'assistant', content: '', reasoning: '边想边说', status: 'streaming' }];
    const t2Messages = [{ role: 'assistant', content: '结论如下', reasoning: '先推理', status: 'streaming' }];
    const { MB, cardOf } = bootstrap({
      messagesFor: (id) => (id === 't1' ? t1Messages : t2Messages)
    });
    MB.open();
    await TICK();
    MB.addThread('t2');
    await TICK();

    const bodyOf = (id) => cardOf(id).querySelector('.mcb-body');
    const thoughtOf = (id) => {
      const rows = Array.from(bodyOf(id).children).filter((node) => node.dataset.mcbMsgId);
      const row = rows[rows.length - 1];
      return Array.from(row.children).find((node) => node.tagName === 'DETAILS');
    };
    const refresh = (id) => cardOf(id).querySelector('.mcb-refresh').click();

    const b1 = bodyOf('t1').innerHTML;
    ok(b1.includes('<p class="md">边想边说</p>'), '思考内容经 renderMarkdown 渲染');
    ok(b1.includes('<details class="mcb-thought" open>'), '流式且正文为空时自动展开');
    ok(b1.includes('mcb-typing'), '运行中显示生成中指示');

    const b2 = bodyOf('t2').innerHTML;
    ok(b2.includes('<p class="md">先推理</p>'), '正文消息同样渲染思考块');
    ok(b2.includes('<details class="mcb-thought" open>'), '运行中正文出现后思考块仍保持展开');
    ok(b2.includes('<p class="md">结论如下</p>'), '正文照常渲染');

    // 整轮结束后一次性收起，正文仍完整保留。
    t2Messages[0].status = 'done';
    refresh('t2');
    await TICK();
    ok(thoughtOf('t2').open === false, '整轮结束后思考块自动收起');
    ok(bodyOf('t2').innerHTML.includes('<p class="md">结论如下</p>'), '结束后正文照常渲染');

    // 用户手动收起后，运行中后续更新不得强制重新展开。
    const t1Thought = thoughtOf('t1');
    ok(t1Thought.open === true, '流式初始展开');
    Array.from(t1Thought.children).find((node) => node.tagName === 'SUMMARY').click();
    t1Thought.open = false;
    await TICK();
    t1Messages[0].reasoning = '边想边说，继续推理';
    t1Messages[0].content = '过程正文';
    refresh('t1');
    await TICK();
    ok(thoughtOf('t1') === t1Thought, '运行中更新复用思考节点');
    ok(t1Thought.open === false, '用户手动收起后运行中不被强制展开');
    ok(bodyOf('t1').innerHTML.includes('边想边说，继续推理'), '运行中思考内容仍实时更新');
  }

  // 14. 工具进度摘要
  {
    const { MB, cardOf } = bootstrap({
      messagesFor: (id) => (id === 't1'
        ? [{ role: 'assistant', content: '', reasoning: '规划', tool_events: [{ title: '读取配置', status: 'running' }] }]
        : [{ role: 'assistant', content: '完成', tool_events: [{ title: '读取', status: 'done' }, { title: '写入', status: 'done' }] }])
    });
    MB.open();
    await TICK();
    MB.addThread('t2');
    await TICK();

    const b1 = cardOf('t1').querySelector('.mcb-body').innerHTML;
    ok(b1.includes('mcb-tool-chip'), '工具进度渲染为 chip');
    ok(b1.includes('正在运行 读取配置'), '运行中的工具显示具体名称');
    const chip = Array.from(Array.from(cardOf('t1').querySelector('.mcb-body').children)
      .find((node) => node.dataset.mcbMsgId).children)
      .find((node) => node.classList.contains('mcb-tool-chip'));
    ok(chip && !chip.innerHTML.includes('mcb-tool-chip'), '工具芯片保持单层结构，不重复嵌套同类容器');

    const b2 = cardOf('t2').querySelector('.mcb-body').innerHTML;
    ok(b2.includes('已执行 2 步工具'), '空闲时显示累计工具步数');
  }

  // 15. 优先使用宿主 extractInlineThink 拆分内联思考
  {
    const { MB, cardOf } = bootstrap({
      extractInlineThink: (content, thinking) => {
        const src = String(content || '');
        const m = /<think>([\s\S]*?)<\/think>/.exec(src);
        if (!m) return { content: src, thinking: String(thinking || '') };
        return { content: src.replace(m[0], '').trim(), thinking: m[1] };
      },
      messagesFor: () => [{ role: 'assistant', content: '<think>内部推演</think>最终答案' }]
    });
    MB.open();
    await TICK();
    const html = cardOf('t1').querySelector('.mcb-body').innerHTML;
    ok(html.includes('内部推演') && html.includes('最终答案'), '宿主解析器拆分正文与思考');
    ok(!html.includes('<think>'), '正文不残留 think 标签');
  }

  // 16. 计数胶囊与运行中徽标随增删同步
  {
    const { MB, countText, badge } = bootstrap();
    MB.open();
    await TICK();
    eq(countText(), '1 / 6', '初始计数 1 / 6');
    eq(badge().textContent, '1', '未加入的运行中会话数为 1');
    eq(badge().hidden, false, '有运行中会话时显示徽标');

    MB.addThread('t2');
    await TICK();
    eq(countText(), '2 / 6', '加入后计数同步');
    eq(badge().textContent, '0', '运行中会话已加入，徽标归零');
    eq(badge().hidden, true, '计数为 0 时隐藏徽标');

    MB.removeThread('t2');
    await TICK();
    eq(countText(), '1 / 6', '移除后计数回退');
    eq(badge().textContent, '1', '移除后徽标恢复');
    eq(badge().hidden, false, '徽标重新显示');
  }

  // 17. 输入框自适应高度（1~4 行，32~112px）
  {
    const { MB, inputOf } = bootstrap();
    MB.open();
    await TICK();
    const input = inputOf('t1');
    input.value = '多行草稿';
    input.scrollHeight = 300;
    input.dispatchEvent({ type: 'input', target: input });
    eq(input.style.height, '112px', '多行内容封顶 112px');
    eq(input.style.overflowY, 'auto', '封顶后可滚动');

    input.value = '';
    input.scrollHeight = 0;
    input.dispatchEvent({ type: 'input', target: input });
    eq(input.style.height, '32px', '清空后缩回单行 32px');
    eq(input.style.overflowY, 'hidden', '单行时隐藏滚动条');
  }

  // 18. 智能贴底滚动
  {
    const { MB, cardOf } = bootstrap();
    MB.open();
    await TICK();
    const body = cardOf('t1').querySelector('.mcb-body');
    body.scrollHeight = 600;
    body.clientHeight = 200;
    body.scrollTop = 380;
    MB.addThread('t2');
    await TICK();
    eq(body.scrollTop, 600, '原本贴底时更新后自动滚到最新');

    body.scrollTop = 0;
    MB.addThread('t3');
    await TICK();
    eq(body.scrollTop, 0, '用户上翻查看时不打断阅读位置');
  }

  // 19. Esc 逐级退出：先收菜单，再退出看板
  {
    const { MB, boardEl } = bootstrap();
    MB.open();
    await TICK();
    boardEl().querySelector('#mcbAddBtn').click();
    ok(boardEl().querySelector('#mcbAddMenu').hidden === false, '点击添加按钮展开菜单');
    key(boardEl(), { key: 'Escape', isComposing: false, keyCode: 27 });
    ok(boardEl().querySelector('#mcbAddMenu').hidden === true, 'Esc 先收起添加菜单');
    ok(MB.isOpen() === true, '菜单收起时看板仍打开');
    key(boardEl(), { key: 'Escape', isComposing: false, keyCode: 27 });
    ok(MB.isOpen() === false, '再按 Esc 退出并排看板');
  }

  // 20. 平板 2 列对称补槽：3 卡补 1 个空槽位，2 卡整除不补
  {
    const three = bootstrap({ width: 820 });
    ['t1', 't2', 't3'].forEach((id) => three.MB.addThread(id));
    three.MB.open();
    await TICK();
    eq(three.grid().dataset.cols, '2', '平板 820px 为 2 列');
    eq(three.cards().length, 3, '.mcb-card 为 3 张');
    eq(three.ghostSlots().length, 1, '3 % 2 !== 0 时补 1 个空槽位');
    ok(three.ghostSlots()[0].dataset.mcbGhost === '1', '补槽带 data-mcb-ghost');

    const two = bootstrap({ width: 820 });
    ['t1', 't2'].forEach((id) => two.MB.addThread(id));
    two.MB.open();
    await TICK();
    eq(two.grid().dataset.cols, '2', '平板 820px 为 2 列');
    eq(two.cards().length, 2, '.mcb-card 为 2 张');
    eq(two.ghostSlots().length, 0, '2 % 2 === 0 时不补空槽位');
  }

  // 21. 流式思考防跳动：消息与 details 原地复用，手动开合偏好跨刷新保留
  {
    let messages = [
      { id: 'u1', role: 'user', content: '原始问题' },
      { id: 'a1', role: 'assistant', content: '', reasoning: '先看第一点', status: 'streaming' }
    ];
    const { MB, cardOf, sandbox, grid } = bootstrap({ messagesFor: () => messages });
    MB.open();
    await TICK();

    const body = cardOf('t1').querySelector('.mcb-body');
    ok(typeof body.children.slice === 'undefined' && typeof body.children.length === 'number',
      '消息容器 children 暴露为无 slice 的类 HTMLCollection');
    const refresh = () => cardOf('t1').querySelector('.mcb-refresh').click();
    const rows = () => Array.from(body.children).filter((node) => node.dataset.mcbMsgId);
    const assistant = () => rows().find((node) => node.dataset.mcbMsgId === 'a1:0');
    const thought = () => Array.from(assistant().children).find((node) => node.tagName === 'DETAILS');
    const thoughtBody = () => Array.from(thought().children).find((node) => node.classList.contains('mcb-thought-body'));
    const toggleThought = async (open) => {
      // 按真实浏览器顺序模拟：摘要 click 先登记意图，默认动作切换 open，再异步触发 toggle。
      Array.from(thought().children).find((node) => node.tagName === 'SUMMARY').click();
      thought().open = open;
      await TICK();
    };

    eq(rows().length, 2, '初始渲染用户与助手两条消息');
    eq(rows()[0].dataset.mcbMsgId, 'u1:0', '稳定消息键写入 data-mcb-msg-id');
    eq(rows()[1].dataset.mcbMsgId, 'a1:0', '助手消息键写入 data-mcb-msg-id');
    const userNode = rows()[0];
    const assistantNode = assistant();
    const thoughtNode = thought();
    const thoughtBodyNode = thoughtBody();
    const thoughtParagraph = thoughtBody().children[0];
    ok(thoughtNode.open === true, '无正文的流式思考默认展开');

    // 用户手动收起后，后续多次增字不能把 details 或消息行换掉。
    await toggleThought(false);
    messages[1].reasoning = '先看第一点，再看第二点';
    refresh();
    await TICK();
    ok(rows()[0] === userNode, '用户消息节点跨刷新复用');
    ok(assistant() === assistantNode, '助手消息节点跨增字刷新复用');
    ok(thought() === thoughtNode, '思考 details 节点跨增字刷新复用');
    ok(thoughtBody() === thoughtBodyNode, '思考正文容器跨增字刷新复用');
    ok(thoughtBody().children[0] === thoughtParagraph, '思考内部段落跨增字刷新复用');
    ok(thoughtNode.open === false, '用户手动收起态跨刷新保留');
    ok(body.innerHTML.includes('先看第一点，再看第二点'), '第一次思考增字实时更新');

    messages[1].reasoning = '先看第一点，再看第二点，最后核对';
    refresh();
    await TICK();
    ok(assistant() === assistantNode && thought() === thoughtNode, '第二次增字仍复用原消息与思考节点');
    ok(thoughtBody().children[0] === thoughtParagraph, '多次增字后思考段落仍保持原节点');
    ok(thoughtNode.open === false, '多次增字后仍保持手动收起');
    ok(body.innerHTML.includes('最后核对'), '第二次思考增字实时更新');

    // 手动展开后，即使正文到达使默认开合变为收起，也尊重用户偏好。
    await toggleThought(true);
    messages[1].content = '最终答案';
    messages[1].status = 'done';
    refresh();
    await TICK();
    ok(assistant() === assistantNode && thought() === thoughtNode, '正文到达仍不销毁思考节点');
    ok(thoughtNode.open === true, '用户手动展开态跨刷新及默认开合变化保留');
    ok(body.innerHTML.includes('最终答案'), '正文局部更新正常');

    // 消息清空后只保留空占位，不能遗留旧节点。
    messages = [];
    sandbox.state.threads[0].running = false;
    refresh();
    await TICK();
    eq(rows().length, 0, '空消息清空全部旧消息节点');
    eq(body.children.length, 1, '空状态只保留一个占位节点');
    ok(body.children[0].classList.contains('mcb-wait'), '清空后显示暂无消息占位');
    ok(body.innerHTML.includes('暂无消息'), '空占位文案正确');

    // 重新加入会话属于新会话生命周期，旧的展开偏好不得串入。
    messages = [{ id: 'a1', role: 'assistant', content: '', reasoning: '新会话思考', status: 'streaming' }];
    MB.removeThread('t1');
    MB.addThread('t1');
    await TICK();
    const newBody = Array.from(grid().children).find((node) => node.dataset.threadId === 't1').querySelector('.mcb-body');
    const newThought = Array.from(Array.from(newBody.children).find((node) => node.dataset.mcbMsgId === 'a1:0').children)
      .find((node) => node.tagName === 'DETAILS');
    ok(newThought.open === true, '会话切换后按流式默认展开，不继承旧偏好');
  }

  // 21b. 思考与 provisional 的段落及行内 code/strong 子节点均原地复用
  {
    const messages = [{ id: 'a1', role: 'assistant', status: 'streaming', content: '过程一', thinking: '思路一' }];
    const { MB, cardOf } = bootstrap({
      messagesFor: () => messages,
      streamProjection: makeTestProjection([]),
      renderMarkdown: (text) => '<p class="md">' + String(text) + '<code>live</code><strong>end</strong></p>'
    });
    MB.open();
    await TICK();
    const assistant = () => Array.from(cardOf('t1').querySelector('.mcb-body').children)
      .find((node) => node.dataset.mcbMsgId === 'a1:0');
    const part = (predicate) => Array.from(assistant().children).find(predicate);
    const thought = () => part((node) => node.tagName === 'DETAILS');
    const provisional = () => part((node) => node.dataset.mcbProvisionalBody === '1');
    const richBody = (node) => Array.from(node.children).find((child) => child.classList.contains('mcb-thought-body'));
    const snapshot = (node) => {
      const paragraph = richBody(node).children[0];
      return { paragraph, code: paragraph.children[1], strong: paragraph.children[2] };
    };
    const thoughtNodes = snapshot(thought());
    const provisionalNodes = snapshot(provisional());
    ok(thoughtNodes.paragraph && thoughtNodes.code && thoughtNodes.strong, '初始思考包含段落与行内节点');
    ok(provisionalNodes.paragraph && provisionalNodes.code && provisionalNodes.strong, '初始过程区包含段落与行内节点');

    messages[0].thinking = '思路一 plus';
    messages[0].content = '过程一 plus';
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    const nextThought = snapshot(thought());
    const nextProvisional = snapshot(provisional());
    ok(nextThought.paragraph === thoughtNodes.paragraph && nextThought.code === thoughtNodes.code
      && nextThought.strong === thoughtNodes.strong, '思考增量更新复用段落/code/strong 子节点');
    ok(nextProvisional.paragraph === provisionalNodes.paragraph && nextProvisional.code === provisionalNodes.code
      && nextProvisional.strong === provisionalNodes.strong, 'provisional 增量更新复用段落/code/strong 子节点');
    ok(richBody(thought()).innerHTML.includes('思路一 plus'), '思考差量更新后的正文正确');
    ok(richBody(provisional()).innerHTML.includes('过程一 plus'), 'provisional 差量更新后的正文正确');
  }

  // 22. 程序设置 open 的异步 toggle 不算用户操作，仅状态变化也重算默认开合
  {
    const messages = [{ id: 'a1', role: 'assistant', content: '', reasoning: '内容保持不变', status: 'streaming' }];
    const { MB, cardOf, sandbox } = bootstrap({ messagesFor: () => messages });
    sandbox.state.threads[0].running = false;
    MB.open();
    await TICK();

    const body = cardOf('t1').querySelector('.mcb-body');
    const assistant = () => Array.from(body.children).find((node) => node.dataset.mcbMsgId === 'a1:0');
    const thought = () => Array.from(assistant().children).find((node) => node.tagName === 'DETAILS');
    const thoughtNode = thought();
    ok(thoughtNode.open === true, '流式初始默认展开');
    // 初始 open 的程序设置已异步触发过 toggle，但不应被记为手动偏好。
    messages[0].status = 'done';
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    ok(thought() === thoughtNode, '仅状态变化时思考节点仍复用');
    ok(thoughtNode.open === false, '内容不变、仅状态结束也会自动收起');

    messages[0].status = 'streaming';
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    ok(thought() === thoughtNode, '状态恢复流式时思考节点仍复用');
    ok(thoughtNode.open === true, '内容不变、仅状态恢复流式也会自动展开');
  }

  // 23. 共享投影：未晋升过程文本不进入正式正文，晋升 / 终态后完整展示
  {
    const projectionCalls = [];
    const messages = [{ id: 'a1', role: 'assistant', status: 'streaming', content: '正在整理思路', thinking: '先看条件' }];
    const { MB, cardOf } = bootstrap({
      messagesFor: () => messages,
      streamProjection: makeTestProjection(projectionCalls)
    });
    MB.open();
    await TICK();

    const body = cardOf('t1').querySelector('.mcb-body');
    const assistant = () => Array.from(body.children).find((node) => node.dataset.mcbMsgId === 'a1:0');
    const directParts = () => Array.from(assistant().children);
    const thought = () => directParts().find((node) => node.tagName === 'DETAILS');
    const provisional = () => directParts().find((node) => node.dataset.mcbProvisionalBody === '1');
    const formal = () => directParts().find((node) => node.classList.contains('mcb-md'));
    const assistantNode = assistant();
    const thoughtNode = thought();

    ok(projectionCalls.some((call) => call.msg.id === 'a1' && call.index === 0 && call.thread.id === 't1'),
      'projectStreamMessage 收到消息 index 与当前 thread');
    ok(provisional() && provisional().innerHTML.includes('正在整理思路'), '短过程文本进入 provisional 过程区');
    ok(!formal(), '未晋升短过程文本不生成正式 .mcb-md 正文块');
    ok(thoughtNode.open === true, '未晋升过程期间思考块仍按流式默认展开');

    // 用户手动收起思考后，晋升与终态更新都不能重置展开偏好。
    Array.from(thoughtNode.children).find((node) => node.tagName === 'SUMMARY').click();
    thoughtNode.open = false;
    await TICK();
    messages[0].content = '正式回复开始。' + '内容'.repeat(240);
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    ok(!provisional(), '晋升后 provisional 过程块移除');
    ok(formal() && formal().innerHTML.includes(messages[0].content), '晋升后正式正文完整呈现');
    ok(assistant() === assistantNode && thought() === thoughtNode, '晋升时消息与思考节点继续复用');
    ok(thoughtNode.open === false, '晋升不覆盖用户手动收起态');

    const formalNode = formal();
    messages[0].status = 'done';
    messages[0].content = '最终简短答复';
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    ok(formal() === formalNode && formal().innerHTML.includes('最终简短答复'), '终态后复用正文节点并完整展示最终 body');
    ok(!formal().innerHTML.includes('正式回复开始'), '终态正文不被旧流式过程残留污染');
  }

  // 24. 流式 Markdown 追加时复用 streamParts 稳定前缀节点
  {
    const projectionCalls = [], streamCalls = [];
    const messages = [{ id: 'a1', role: 'assistant', status: 'streaming', content: '第一段稳定内容。\n\n' + '甲'.repeat(480) }];
    const { MB, cardOf } = bootstrap({
      messagesFor: () => messages,
      streamProjection: makeTestProjection(projectionCalls),
      streamParts: makeTestStreamParts(streamCalls)
    });
    MB.open();
    await TICK();
    const body = cardOf('t1').querySelector('.mcb-body');
    const assistant = () => Array.from(body.children).find((node) => node.dataset.mcbMsgId === 'a1:0');
    const formal = () => Array.from(assistant().children).find((node) => node.classList.contains('mcb-md'));
    const assistantNode = assistant();
    const firstStableNode = formal().children[0];
    ok(firstStableNode && formal().children.length === 2, '初始稳定前缀与未封口尾部均已渲染');

    messages[0].content += '\n\n第二段新增内容。';
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    ok(streamCalls.length >= 2 && streamCalls[1].previous, '追加正文把上一轮 streamParts 状态传入共享助手');
    ok(assistant() === assistantNode, '稳定前缀更新不销毁消息节点');
    ok(formal().children[0] === firstStableNode, '旧稳定前缀 DOM 节点原样复用');
    ok(formal().children.length === 3 && formal().innerHTML.includes('第二段新增内容'), '仅追加新增稳定段并保留完整尾部');
  }

  // 25. canonical interrupted 必须覆盖 status=done，并保留后端 reason
  {
    const cases = [
      ['watchdog', { stage_metrics: { silence_watchdog: { state: 'auto_ended' } } }, 'watchdog_auto_ended', '看门狗自动结束'],
      ['plan_failed', { tool_events: [{ detail: { todos: [{ status: 'completed' }, { status: 'failed' }] } }] }, 'plan_failed', '执行计划失败'],
      ['plan_unfinished', { tool_events: [{ detail: { todos: [{ status: 'completed' }, { status: 'pending' }] } }] }, 'plan_unfinished', '执行计划未完成'],
      ['inbox_interrupted', { inbox_kind: 'interrupted' }, 'inbox_kind', '已中断']
    ];
    for (const [label, threadExtra, reason, text] of cases) {
      const projectionCalls = [];
      const thread = {
        id: 't1', title: '异常会话', engine: 'gpt', status: 'done', ...threadExtra,
        turn_outcome: { outcome: 'interrupted', reason, is_effective_done: false, plan_tail_exempt: false, inbox_kind: 'interrupted' }
      };
      const messages = [{ id: 'a1', role: 'assistant', status: 'done', content: '执行完毕' }];
      const { MB, cardOf } = bootstrap({
        threads: [thread], messagesFor: () => messages,
        streamProjection: makeTestProjection(projectionCalls, testEffectiveOutcome)
      });
      MB.open();
      await TICK();
      const card = cardOf('t1');
      const pill = card.querySelector('.mcb-live-pill');
      eq(pill.dataset.mcbOutcome, 'interrupted', label + ' 卡片 outcome 为 interrupted');
      eq(pill.dataset.mcbOutcomeReason, reason, label + ' 卡片保留派生中断 reason');
      ok(!pill.hidden && pill.textContent === '已中断', label + ' 卡片显示已中断而非运行中');
      ok(card.classList.contains('is-interrupted'), label + ' 卡片带中断态类名');
      const assistant = Array.from(card.querySelector('.mcb-body').children).find((node) => node.dataset.mcbMsgId === 'a1:0');
      const status = Array.from(assistant.children).find((node) => node.dataset.mcbOutcome === 'interrupted');
      ok(status && status.textContent.includes(text), label + ' 消息区显示具体中断原因');
      ok(!card.querySelector('.mcb-body').innerHTML.includes('已完成'), label + ' 派生中断不误标完成');
      ok(projectionCalls.some((call) => call.msg.id === 'a1' && call.index === 0 && call.thread.id === 't1'),
        label + ' 消息仍复用共享投影，终态由 canonical 覆盖');
    }
  }

  // 26. 未加载共享模块时，缺失 turn_outcome 只做基础 status 兜底
  {
    const { MB, cardOf } = bootstrap({
      threads: [{ id: 't1', title: '回退会话', engine: 'gpt', status: 'interrupted' }],
      messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'interrupted', content: '执行完毕' }]
    });
    MB.open();
    await TICK();
    const card = cardOf('t1');
    eq(card.querySelector('.mcb-live-pill').dataset.mcbOutcomeReason, 'status_interrupted', '无共享投影时回退识别基础中断 status');
    ok(card.querySelector('.mcb-body').innerHTML.includes('已中断'), '无共享投影时消息区仍展示中断态');

    const fallback = MB.__test.fallbackTurnOutcome({
      status: 'done', content: '短',
      stored_plans: [{ detail: { steps: [{ status: 'done' }, { status: 'in_progress' }] } }]
    }, { inbox_kind: 'interrupted', pending_question_count: 1 });
    eq(fallback.canonicalOutcome, 'done', '缺失 canonical 时不再复制规划、问句或 inbox 启发式');
    eq(fallback.isEffectiveDone, true, '基础 done 状态兜底为有效完成');
  }

  // 27. canonical turn_outcome 字符串直接驱动状态徽章
  {
    const cases = [
      ['done', '完成', true],
      ['interrupted', '已中断', true],
      ['error', '异常', true],
      ['waiting', '待回答', true],
      ['running', '运行中', true]
    ];
    for (const [canonical, label, visible] of cases) {
      const { MB, cardOf } = bootstrap({
        threads: [{
          id: 't1', title: 'canonical 会话', engine: 'gpt',
          status: canonical === 'running' ? 'done' : 'streaming',
          running: canonical === 'done', turn_outcome: canonical
        }],
        messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'done', content: '答复' }]
      });
      MB.open();
      await TICK();
      const card = cardOf('t1');
      const pill = card.querySelector('.mcb-live-pill');
      eq(pill.dataset.mcbOutcome, canonical, canonical + ' 徽章使用后端 canonical 值');
      eq(pill.textContent, label, canonical + ' 徽章文案正确');
      eq(pill.hidden, !visible, canonical + ' 徽章可见性正确');
      eq(card.classList.contains('is-running'), canonical === 'running', canonical + ' 运行态只由 canonical 决定');
      eq(card.querySelector('.mcb-stop').hidden, canonical !== 'running', canonical + ' 停止按钮可见性正确');
    }
  }

  // 28. plan_tail_exempt=true 的后端完成态覆盖旧投影与 40 字前端启发式
  {
    const plans = [{ detail: { steps: [{ status: 'done' }, { status: 'in_progress' }] } }];
    const thread = {
      id: 't1', title: '计划豁免会话', engine: 'gpt', status: 'done', running: true,
      stored_plans: plans,
      turn_outcome: {
        outcome: 'done', reason: 'completed', is_effective_done: true,
        plan_tail_exempt: true, inbox_kind: 'unread_done'
      }
    };
    const messages = [{ id: 'a1', role: 'assistant', status: 'done', content: '短', stored_plans: plans }];
    const { MB, cardOf } = bootstrap({
      threads: [thread], messagesFor: () => messages,
      streamProjection: makeTestProjection([], testEffectiveOutcome)
    });
    MB.open();
    await TICK();
    const card = cardOf('t1');
    const pill = card.querySelector('.mcb-live-pill');
    eq(MB.__test.threadOutcome({ messages }, thread).canonicalOutcome, 'done', 'thread.turn_outcome 为终态唯一真源');
    eq(pill.dataset.mcbOutcome, 'done', 'plan_tail_exempt 完成态直接显示 done');
    eq(pill.dataset.mcbTurnOutcomePlanTailExempt, '1', '看板保留后端 plan_tail_exempt 元数据');
    eq(pill.textContent, '完成', '即使正文短于 40 字也按后端豁免结果显示完成');
    ok(!card.classList.contains('is-running'), '完成态覆盖线程残留 running 标志');
    ok(!card.querySelector('.mcb-body').innerHTML.includes('执行计划未完成'), '旧消息投影不得覆盖 canonical 完成态');

    const waiting = bootstrap({
      threads: [{
        id: 't1', title: '待确认会话', engine: 'gpt', status: 'done',
        turn_outcome: { outcome: 'waiting', is_effective_done: false, inbox_kind: 'needs_confirm' }
      }],
      messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'done', content: '请确认' }]
    });
    waiting.MB.open();
    await TICK();
    eq(waiting.cardOf('t1').querySelector('.mcb-live-pill').textContent, '待确认', 'waiting + needs_confirm 显示待确认');

    // 刷新接口仅在 panel.thread 带回 canonical 时，同样覆盖宿主旧状态与消息投影。
    const panelPlans = [{ detail: { steps: [{ status: 'done' }, { status: 'in_progress' }] } }];
    const panel = bootstrap({
      threads: [{ id: 't1', title: '刷新会话', engine: 'gpt', status: 'streaming', running: true }],
      messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'streaming', content: '生成中' }],
      streamProjection: makeTestProjection([], testEffectiveOutcome)
    });
    panel.MB.open();
    await TICK();
    panel.sandbox.apiFetch = async () => ({
      thread: { id: 't1', title: '刷新会话', engine: 'gpt', status: 'done', turn_outcome: 'done' },
      messages: [{ id: 'a1', role: 'assistant', status: 'done', content: '短', stored_plans: panelPlans }]
    });
    panel.cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    const refreshedCard = panel.cardOf('t1');
    eq(refreshedCard.querySelector('.mcb-live-pill').dataset.mcbOutcome, 'done', 'panel.thread.turn_outcome 驱动刷新后的徽章');
    ok(!refreshedCard.classList.contains('is-running'), '面板 canonical 完成态覆盖宿主残留 running');
    ok(!refreshedCard.querySelector('.mcb-body').innerHTML.includes('执行计划未完成'), '面板 canonical 完成态同步覆盖消息投影');
  }

  // 29. 缺失 turn_outcome 的基础 status 映射
  {
    const { MB } = bootstrap({ threads: [] });
    const cases = [
      ['done', 'done'], ['interrupted', 'interrupted'], ['error', 'error'],
      ['waiting', 'waiting'], ['running', 'running'], ['idle', 'idle']
    ];
    for (const [status, canonical] of cases) {
      eq(MB.__test.fallbackTurnOutcome({ status }, {}).canonicalOutcome, canonical, status + ' 基础兜底映射正确');
    }
  }

  // 30. 纯图标刷新反馈统一委托共享 IconButtonFeedback
  {
    const { MB, cardOf, iconFeedbackCalls, toasts, sandbox } = bootstrap();
    ok(!SRC.includes('panelRefreshDoneTimers') && !SRC.includes('refreshDoneIconSvg'), '看板不再维护重复绿勾 SVG 与计时器');
    ok(SRC.includes('globalThis.IconButtonFeedback'), '看板从 globalThis 读取共享反馈工具');
    MB.open();
    await TICK();
    iconFeedbackCalls.length = 0;
    const btn = cardOf('t1').querySelector('.mcb-refresh');
    btn.click();
    eq(iconFeedbackCalls[0] && iconFeedbackCalls[0].action, 'setBusy', '刷新开始委托 setBusy');
    await TICK();
    eq(iconFeedbackCalls[1] && iconFeedbackCalls[1].action, 'setDone', '刷新成功委托 setDone');
    eq(iconFeedbackCalls[1].options.duration, 1200, '绿勾反馈保持 1200ms 窗口');
    eq(iconFeedbackCalls[1].options.key, 'mcb-refresh:t1', '绿勾反馈按面板 key 保活');
    eq(btn.textContent, '', '刷新按钮反馈保持零文字写入');
    MB.removeThread('t1');
    eq(iconFeedbackCalls[2] && iconFeedbackCalls[2].action, 'restore', '面板销毁委托 restore 清理反馈');

    const failed = bootstrap();
    failed.MB.open();
    await TICK();
    failed.iconFeedbackCalls.length = 0;
    failed.sandbox.apiFetch = async () => { throw new Error('boom'); };
    failed.cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    eq(failed.iconFeedbackCalls[1] && failed.iconFeedbackCalls[1].action, 'setError', '刷新失败委托 setError');
    ok(failed.toasts.some((text) => text.includes('boom')), '刷新失败仍保留错误提示');
  }

  // 31. 流式正文/思考尾部接入 trimStreamTail，终态整篇渲染不经过
  {
    const trimCalls = [], rendered = [];
    const messages = [{
      id: 'a1', role: 'assistant', status: 'streaming',
      content: '说明 [文档](file:///tmp/a', thinking: '先分析\n- '
    }];
    const { MB, cardOf } = bootstrap({
      trimStreamTail: (text) => {
        trimCalls.push(text);
        return String(text)
          .replace(/(!?)\[([^[\]\n]*)\]\([^)\n]*$/, (_, bang, label) => (bang ? '' : label))
          .replace(/\n?[ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*[-*+=_#>~\x60|: \t]*$/, '');
      },
      messagesFor: () => messages,
      renderMarkdown: (text) => { rendered.push(String(text)); return '<p class="md">' + String(text) + '</p>'; }
    });
    MB.open();
    await TICK();

    ok(trimCalls.includes('说明 [文档](file:///tmp/a'), '流式正文尾段先交给 trimStreamTail');
    ok(trimCalls.includes('先分析\n- '), '流式思考尾段先交给 trimStreamTail');
    ok(rendered.some((text) => text.includes('说明 文档')), '半截链接清洗后再交给 renderMarkdown');
    ok(!rendered.some((text) => text.includes('file:///tmp/a')), '流式渲染结果不保留半截文件地址');
    ok(rendered.some((text) => text.includes('先分析')) && !rendered.some((text) => /-\s*$/.test(text)), '孤立列表标记清洗后再渲染');

    const trimCountBeforeDone = trimCalls.length;
    messages[0].status = 'done';
    messages[0].content = '终态 [文档](file:///tmp/a';
    cardOf('t1').querySelector('.mcb-refresh').click();
    await TICK();
    eq(trimCalls.length, trimCountBeforeDone, '终态不经过 trimStreamTail');
    ok(rendered.includes('终态 [文档](file:///tmp/a'), '终态正文按原样完整渲染');

    const streamBodies = [];
    const streamTrimCalls = [];
    const streamed = bootstrap({
      trimStreamTail: (text) => {
        streamTrimCalls.push(text);
        return String(text).replace(/(!?)\[([^[\]\n]*)\]\([^)\n]*$/, (_, bang, label) => (bang ? '' : label));
      },
      streamParts: (body, key, previous) => {
        streamBodies.push(body);
        return { end: body.length, stable: '<p class="md">' + body + '</p>', added: '', tail: '', codeIndex: 0, imgIndex: 0, seenImages: new Map() };
      },
      messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'streaming', content: '正文 [文件](file:///tmp/x' }]
    });
    streamed.MB.open();
    await TICK();
    ok(streamTrimCalls.includes('正文 [文件](file:///tmp/x'), 'streamParts 路径同样先经 trimStreamTail');
    ok(streamBodies.some((body) => body.includes('正文 文件') && !body.includes('file:///tmp/x')), 'streamParts 收到清洗后的流式正文');
  }

  // 32. 看板卡片、快捷下拉与搜索结果标题统一接入 cleanSessionTitle
  {
    const cleanCalls = [];
    const cleanStub = (title, fallback = '未命名会话', options = null) => {
      cleanCalls.push({ title, fallback, options });
      const raw = String(title ?? '').replace(/^(?:\s*@\[Quote\])+\s*/i, '').trim();
      if (!raw) return fallback;
      if (options && options.titleSource === 'manual') return raw;
      if (/^(?:CrewDeck|TailAI)(?:\s+Hub)?$/i.test(raw)) return raw;
      return raw.replace(/^(?:CrewDeck|TailAI)(?:\s+Hub)?[\s:：-]+/i, '').trim() || raw;
    };
    const threads = [
      { id: 't1', title: 'CrewDeck Hub 修复登录', engine: 'claude', title_source: 'auto' },
      { id: 't2', title: 'TailAI Hub：整理文档', engine: 'gpt', title_source: 'auto' },
      { id: 't3', title: 'CrewDeck Hub', engine: 'gemini', title_source: 'auto' },
      { id: 't4', title: 'CrewDeck 手动标题', engine: 'claude', title_source: 'manual' },
      { id: 't5', title: '@[Quote]', engine: 'claude', title_source: 'auto' }
    ];
    const { MB, cardOf, boardEl, ghostSlots } = bootstrap({ threads, cleanSessionTitle: cleanStub });
    MB.open();
    await TICK();

    const titleEl = cardOf('t1').querySelector('.mcb-title');
    eq(titleEl.textContent, '修复登录', '卡片标题剥离 CrewDeck 冗余前缀');
    eq(titleEl.title, '修复登录', '卡片标题 title 属性同步清洗');
    ok(cleanCalls.some((call) => call.title === 'CrewDeck Hub 修复登录' && call.options && call.options.titleSource === 'auto'),
      'cleanSessionTitle 收到原始标题与 title_source');
    ok(cleanCalls.length > 0 && cleanCalls.every((call) => typeof call.fallback === 'string' && call.fallback === '未命名会话'),
      'cleanSessionTitle 第二参为字符串兜底文案而非 thread 对象');
    ok(cleanCalls.every((call) => call.options && typeof call.options === 'object' && 'titleSource' in call.options),
      'cleanSessionTitle 第三参为含 titleSource 的选项对象');
    const quoteBoard = bootstrap({ threads, cleanSessionTitle: cleanStub });
    quoteBoard.MB.open();
    quoteBoard.MB.addThread('t5');
    await TICK();
    const quoteTitleEl = quoteBoard.cardOf('t5').querySelector('.mcb-title');
    eq(quoteTitleEl.textContent, '未命名会话', '纯 @[Quote] 标题回退到未命名会话');
    ok(!quoteTitleEl.textContent.includes('[object Object]'), '标题清洗兜底不出现 [object Object]');

    const ghostHtml = ghostSlots()[0].innerHTML;
    ok(ghostHtml.includes('整理文档'), '快捷下拉选项标题清洗');
    ok(ghostHtml.includes('CrewDeck Hub'), '纯品牌标题完整保留');
    ok(!ghostHtml.includes('TailAI Hub：整理文档'), '快捷下拉不展示冗余前缀原文');

    boardEl().querySelector('#mcbAddBtn').click();
    const searchHtml = boardEl().querySelector('#mcbSearchList').innerHTML;
    ok(searchHtml.includes('整理文档') && searchHtml.includes('CrewDeck Hub') && searchHtml.includes('CrewDeck 手动标题'),
      '搜索结果标题统一清洗并保留纯品牌名与手动标题');
    ok(!searchHtml.includes('TailAI Hub：整理文档'), '搜索结果不展示冗余前缀原文');

    const mobile = bootstrap({ width: 390, threads, cleanSessionTitle: cleanStub });
    mobile.MB.addThread('t1');
    mobile.MB.addThread('t2');
    mobile.MB.open();
    await TICK();
    const tabsHtml = mobile.boardEl().querySelector('#mcbTabs').innerHTML;
    ok(tabsHtml.includes('修复登录') && tabsHtml.includes('整理文档'), '手机标签条标题同样经过清洗');
    ok(!tabsHtml.includes('CrewDeck Hub 修复登录') && !tabsHtml.includes('TailAI Hub：整理文档'), '标签条不展示冗余前缀原文');
  }

  // 33. 看板文件胶囊单击直达预览、修饰键/中键新标签页与失败降级复制
  {
    const previewCalls = [], newTabCalls = [], copyCalls = [], opened = [], toasts = [];
    let previewResult = { ok: true };
    const { MB, cardOf, toasts: boardToasts } = bootstrap({
      threads: [{ id: 't1', title: '会话一', engine: 'claude', workspace_dir: '/ws/t1' }],
      messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'done', content: '查看文件' }],
      TailAIPreviewBridge: {
        async openPreviewByPath(path, workspaceDir) {
          previewCalls.push({ path, workspaceDir });
          if (path.includes('throw')) throw new Error('bridge boom');
          return previewResult;
        },
        openPreviewInNewTab(path, workspaceDir) { newTabCalls.push({ path, workspaceDir }); }
      },
      copyTextSafe: async (text) => { copyCalls.push(text); return true; },
      open: (...args) => { opened.push(args); }
    });
    MB.open();
    await TICK();
    const body = cardOf('t1').querySelector('.mcb-body');
    const makeChip = (dataset = {}, classes = []) => ({
      dataset,
      classList: { contains: (name) => classes.includes(name) },
      closest(selector) { return selector.includes('.md-file-chip') || selector.includes('.file-badge') ? this : null; }
    });
    const fire = (target, props = {}) => {
      const ev = Object.assign({
        type: 'click', target, button: 0,
        ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }
      }, props);
      body.dispatchEvent(ev);
      return ev;
    };

    let ev = fire(makeChip({ copyPath: 'src/a.js:12' }));
    await TICK();
    eq(previewCalls[0], { path: 'src/a.js:12', workspaceDir: '/ws/t1' }, '普通左键直达预览并传面板 workspace_dir 与路径行号');
    ok(ev.defaultPrevented, '文件胶囊点击被看板消息容器委托拦截');
    ok(ev.propagationStopped, '普通左键预览后阻断冒泡，避免主对话全局委托重复处理');
    eq(copyCalls.length, 0, '预览成功不触发复制降级');
    eq(boardToasts.length, 0, '预览成功不弹提示');

    previewResult = { ok: false, reason: '文件不存在' };
    ev = fire(makeChip({ copyPath: 'src/missing.js' }));
    await TICK();
    eq(copyCalls[0], 'src/missing.js', '预览失败降级复制路径');
    ok(boardToasts.some((text) => text.includes('文件不存在') && text.includes('已复制路径')), '预览失败弹出带原因的复制提示');
    ok(ev.propagationStopped, '预览失败降级分支同样阻断冒泡');

    previewResult = { ok: true };
    newTabCalls.length = 0;
    ev = fire(makeChip({ copyPath: 'src/b.js:3' }), { ctrlKey: true });
    await TICK();
    eq(newTabCalls[0], { path: 'src/b.js:3', workspaceDir: '/ws/t1' }, 'Ctrl+点击在新标签页打开预览');
    ok(ev.defaultPrevented, 'Ctrl+点击被拦截避免默认跳转');
    ok(ev.propagationStopped, 'Ctrl+点击阻断冒泡避免新标签页双开');

    newTabCalls.length = 0;
    ev = fire(makeChip({ copyPath: 'src/c.js' }), { metaKey: true });
    await TICK();
    eq(newTabCalls[0], { path: 'src/c.js', workspaceDir: '/ws/t1' }, 'Cmd+点击在新标签页打开预览');
    ok(ev.propagationStopped, 'Cmd+点击阻断冒泡');

    newTabCalls.length = 0;
    ev = fire(makeChip({ copyPath: 'src/d.js' }), { type: 'auxclick', button: 1 });
    await TICK();
    eq(newTabCalls[0], { path: 'src/d.js', workspaceDir: '/ws/t1' }, '中键 auxclick 在新标签页打开预览');
    ok(ev.propagationStopped, '中键 auxclick 阻断冒泡');

    const previewCountBeforeCopy = previewCalls.length;
    copyCalls.length = 0;
    boardToasts.length = 0;
    ev = fire(makeChip({ copyPath: 'src/e.js' }), { shiftKey: true });
    await TICK();
    eq(copyCalls[0], 'src/e.js', 'Shift+点击直接复制文件路径');
    eq(boardToasts[0], '已复制文件路径', 'Shift+点击提示已复制文件路径');
    eq(previewCalls.length, previewCountBeforeCopy, 'Shift+点击不触发预览');
    ok(ev.propagationStopped, 'Shift+点击复制分支阻断冒泡避免重复复制');

    copyCalls.length = 0;
    boardToasts.length = 0;
    ev = fire(makeChip({ copyPath: 'src/dir', fileKind: 'dir' }, ['is-dir']));
    await TICK();
    eq(copyCalls[0], 'src/dir', '目录胶囊直接复制路径');
    eq(boardToasts[0], '已复制目录路径', '目录胶囊提示已复制目录路径');
    eq(previewCalls.length, previewCountBeforeCopy, '目录胶囊不进入预览');
    ok(ev.propagationStopped, '目录胶囊复制分支阻断冒泡');

    copyCalls.length = 0;
    boardToasts.length = 0;
    ev = fire(makeChip({ copyPath: 'src/throw.js' }));
    await TICK();
    eq(copyCalls[0], 'src/throw.js', '预览桥异常时降级复制路径');
    ok(boardToasts.some((text) => text.includes('无法预览') && text.includes('已复制文件路径')), '预览桥异常时提示无法预览并已复制');
    ok(ev.propagationStopped, '预览桥异常降级分支同样阻断冒泡');

    // 无预览桥时 Ctrl/Cmd+点击仍直开 /file-preview?raw=...；普通点击降级复制路径。
    const fallbackOpened = [], fallbackCopies = [], fallbackToasts = [];
    const fallback = bootstrap({
      threads: [{ id: 't1', title: '会话一', engine: 'claude', workspace_dir: '/ws/t1' }],
      messagesFor: () => [{ id: 'a1', role: 'assistant', status: 'done', content: '查看文件' }],
      copyTextSafe: async (text) => { fallbackCopies.push(text); return true; },
      open: (...args) => { fallbackOpened.push(args); }
    });
    fallback.MB.open();
    await TICK();
    const fallbackBody = fallback.cardOf('t1').querySelector('.mcb-body');
    const fallbackEv = (props = {}) => Object.assign({
      type: 'click', target: makeChip({ copyPath: 'src/f.js:7' }), button: 0,
      ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
      defaultPrevented: false, propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; }
    }, props);
    const fallbackCtrlEv = fallbackEv();
    fallbackBody.dispatchEvent(fallbackCtrlEv);
    await TICK();
    ok(fallbackOpened[0] && String(fallbackOpened[0][0]).startsWith('/file-preview?raw=src%2Ff.js%3A7'),
      '无预览桥时修饰键直开 /file-preview?raw= 新标签页');
    ok(String(fallbackOpened[0][0]).includes('workspace=%2Fws%2Ft1'), '新标签页预览地址携带面板 workspace_dir');
    ok(fallbackCtrlEv.propagationStopped, '无预览桥时修饰键分支同样阻断冒泡');
    const fallbackCopyEv = fallbackEv({ target: makeChip({ copyPath: 'src/g.js' }), ctrlKey: false });
    fallbackBody.dispatchEvent(fallbackCopyEv);
    await TICK();
    eq(fallbackCopies[0], 'src/g.js', '无预览桥时普通点击降级复制路径');
    ok(fallbackToasts.length === 0 && fallback.toasts.includes('已复制文件路径'), '无预览桥时普通点击提示已复制');
    ok(fallbackCopyEv.propagationStopped, '无预览桥时普通点击降级分支阻断冒泡');
  }

  console.log('multi_chat_board_ui: 全部通过，共 ' + passed + ' 条断言');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
