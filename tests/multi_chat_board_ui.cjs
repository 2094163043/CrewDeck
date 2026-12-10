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

function makeEl(tag) {
  const listeners = new Map();
  const el = {
    tagName: String(tag).toUpperCase(),
    __owner: CURRENT_OWNER,
    id: '',
    className: '',
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    dataset: {},
    children: [],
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
    get innerHTML() { return el.__html; },
    set innerHTML(v) { el.__html = String(v); },
    appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
    remove() {
      const parent = el.parentNode;
      if (parent) parent.children = parent.children.filter((x) => x !== el);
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
    removeAttribute() {},
    focus() {},
    blur() {},
    getBoundingClientRect() { return { width: 320, height: 240, left: 0, top: 0, right: 320, bottom: 240 }; }
  };
  ALL.push(el);
  return el;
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
    renderMarkdown: (text) => '<p class="md">' + String(text) + '</p>',
    escapeHtml: (text) => String(text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    iconForEngine: (engine) => '◆' + (engine || 'na'),
    selectThread: (id) => jumps.push(id),
    showToast: (msg) => toasts.push(msg)
  };
  if (options.extractInlineThink) sandbox.extractInlineThink = options.extractInlineThink;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: '86_multi_chat_board.js' });

  const MB = sandbox.window.MultiChatBoard;
  if (!MB) throw new Error('脚本未导出 window.MultiChatBoard');

  const boardEl = () => doc.__board;
  const grid = () => boardEl().querySelector('#mcbGrid');
  const gridChildren = () => grid().children;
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
    MB, sandbox, doc, storage, calls, toasts, jumps,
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

  // 13. 思考块：renderMarkdown 渲染 + 流式展开 / 正文出现后折叠
  {
    const { MB, cardOf } = bootstrap({
      messagesFor: (id) => (id === 't1'
        ? [{ role: 'assistant', content: '', reasoning: '边想边说', status: 'streaming' }]
        : [{ role: 'assistant', content: '结论如下', reasoning: '先推理', status: 'streaming' }])
    });
    MB.open();
    await TICK();
    MB.addThread('t2');
    await TICK();

    const b1 = cardOf('t1').querySelector('.mcb-body').innerHTML;
    ok(b1.includes('<p class="md">边想边说</p>'), '思考内容经 renderMarkdown 渲染');
    ok(b1.includes('<details class="mcb-thought" open>'), '流式且正文为空时自动展开');
    ok(b1.includes('mcb-typing'), '运行中显示生成中指示');

    const b2 = cardOf('t2').querySelector('.mcb-body').innerHTML;
    ok(b2.includes('<p class="md">先推理</p>'), '正文消息同样渲染思考块');
    ok(!b2.includes('<details class="mcb-thought" open>'), '正文出现后思考块折叠');
    ok(b2.includes('<p class="md">结论如下</p>'), '正文照常渲染');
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

  console.log('multi_chat_board_ui: 全部通过，共 ' + passed + ' 条断言');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
