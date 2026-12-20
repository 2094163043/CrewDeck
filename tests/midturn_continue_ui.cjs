'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const nodes = new Map(), sockets = [], requests = [], notices = [], listeners = new Map();
function node(id) {
  if (!nodes.has(id)) {
    const classes = new Set();
    let className = '';
    const matches = selector => String(selector || '').split(',').some(part => {
      const simple = part.trim();
      if (!simple || /[\s>+~]/.test(simple)) return false;
      const tag = simple.match(/^[a-zA-Z][\w-]*/)?.[0];
      if (tag && tag.toLowerCase() !== String(id).toLowerCase()) return false;
      for (const match of simple.matchAll(/#([\w-]+)/g)) if (element.id !== match[1]) return false;
      for (const match of simple.matchAll(/\.([\w-]+)/g)) if (!classes.has(match[1])) return false;
      for (const match of simple.matchAll(/\[([\w:-]+)(?:=["']?([^\]"']*)["']?)?\]/g)) {
        const value = element.getAttribute(match[1]);
        if (value === null || (match[2] !== undefined && value !== match[2])) return false;
      }
      return true;
    });
    const element = {
      id, value: '', style: {}, dataset: {}, children: [], parentElement: null, isConnected: false, hidden: false,
      get className() { return className; },
      set className(value) { className = String(value || ''); classes.clear(); className.split(/\s+/).filter(Boolean).forEach(name => classes.add(name)); },
      classList: {
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); element.className = [...classes].join(' '); },
        add(name) { classes.add(name); element.className = [...classes].join(' '); },
        remove(name) { classes.delete(name); element.className = [...classes].join(' '); },
        contains: name => classes.has(name),
      },
      getAttribute(name) { return this[name] == null ? null : String(this[name]); },
      setAttribute(name, value) { this[name] = value; },
      removeAttribute(name) { delete this[name]; },
      append(...children) { for (const child of children) this.appendChild(child); },
      appendChild(child) {
        if (child.parentElement && typeof child.parentElement.removeChild === 'function') child.parentElement.removeChild(child);
        this.children.push(child); child.parentElement = this; child.isConnected = true; return child;
      },
      insertBefore(child, before) {
        if (child === before) return child;
        if (!before) return this.appendChild(child);
        const index = this.children.indexOf(before);
        if (index < 0) return this.appendChild(child);
        if (child.parentElement && typeof child.parentElement.removeChild === 'function') child.parentElement.removeChild(child);
        this.children.splice(index, 0, child); child.parentElement = this; child.isConnected = true; return child;
      },
      removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        if (child.parentElement === this) child.parentElement = null;
        child.isConnected = false;
        return child;
      },
      remove() { if (typeof this.parentElement?.removeChild === 'function') this.parentElement.removeChild(this); },
      contains(child) { return child === this || this.children.some(item => item.contains(child)); },
      matches: selector => matches.call(element, selector),
      closest(selector) {
        for (let current = element; current; current = current.parentElement) if (current.matches(selector)) return current;
        return null;
      },
      addEventListener(name, handler) { if (handler) listeners.set(id + ':' + name, handler); },
      removeEventListener(name) { listeners.delete(id + ':' + name); },
      dispatchEvent(event) {
        if (!event.target) event.target = element;
        listeners.get(id + ':' + event.type)?.(event);
        return true;
      },
      replaceChildren(...children) {
        for (const child of [...this.children]) this.removeChild(child);
        this.innerHTML = '';
        for (const child of children) this.appendChild(child);
      },
      querySelectorAll(selector) {
        if (/[\s>+~]/.test(String(selector || ''))) return [];
        const found = [];
        const visit = current => { for (const child of current.children) { if (child.matches(selector)) found.push(child); visit(child); } };
        visit(element);
        return found;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      focus() {}, blur() {},
    };
    nodes.set(id, element);
  }
  return nodes.get(id);
}

// 在加载应用前注入假时钟，避免应用初始化遗留真实定时器干扰后续对账。
const timers = new Map();
let timerSeq = 0, now = Date.now();
const NativeDate = Date;
const FakeDate = class extends NativeDate { static now() { return now; } };
const fakeSetTimeout = (callback, delay = 0) => {
  const id = ++timerSeq, delayMs = Number(delay) || 0;
  // 固定注册时的绝对到期时间，避免分段推进时钟后重复叠加相对延迟。
  timers.set(id, { callback, delay: delayMs, dueAt: now + delayMs });
  return id;
};
const fakeClearTimeout = id => timers.delete(id);

let reply, receiptReply;
const receipts = [];
const ctx = {
  navigator: {}, window: {addEventListener() {}, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout}, localStorage: { getItem: () => null, setItem() {} }, crypto: webcrypto, CSS: { escape: value => String(value) }, AbortController, queueMicrotask,
  CustomEvent: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
  document: {
    getElementById: node, addEventListener(name, handler) {
      // 同一文档事件可有多个监听器，按注册顺序全部保留，避免后注册者覆盖前者。
      const key = 'document:' + name, previous = listeners.get(key);
      listeners.set(key, [...(Array.isArray(previous) ? previous : previous ? [previous] : []), handler]);
    }, querySelector() { return null; }, querySelectorAll() { return []; },
    documentElement: node('html'), head: node('head'), body: node('body'), hidden: false,
    createElement(tag) { return node(tag); },
  }, location: { protocol: 'https:', host: 'localhost' },
  clearTimeout: fakeClearTimeout, setTimeout: fakeSetTimeout, Date: FakeDate, notices,
  WebSocket: class {
    constructor(url) { this.url = url; sockets.push(this); }
    close() {}
    emit(event) { return this.onmessage({ data: JSON.stringify(event) }); }
  },
  async request(path, options = {}) {
    if ((!options.method || options.method === 'GET') && /\/instructions\/[^/]+$/.test(path)) {
      receipts.push({ path });
      if (receiptReply instanceof Error) throw receiptReply;
      return receiptReply;
    }
    const payload = JSON.parse(options.body || '{}');
    requests.push({ path, ...payload });
    if (reply instanceof Error) throw reply;
    // 服务端回执标识与提交请求标识一致，测试不依赖随机请求编号。
    if (payload.mode === 'steer' && reply?.instruction) {
      return { ...reply, instruction: { ...reply.instruction, id: payload.request_id } };
    }
    return reply;
  },
};
function dispatchDocumentEvent(type) {
  for (const handler of listeners.get('document:' + type) || []) handler({ type });
}
const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
vm.runInNewContext(source.replace('  init();', `
  renderThreads=renderStream=syncControlsUI=scrollBottom=resetHistory=scheduleTurn=notifyInbox=()=>{};
  selectThread=async()=>{};
  rememberModelChoice=()=>{};
  refreshInbox=()=>{};
  showToast=value=>notices.push(value);apiFetch=request;
  Object.assign(globalThis,{state,bindBranch,openBranch,connectThreadWs,connectEventsWs,mergeTurn,renderCard,mergeThreadKeepingTurnControl,submitComposer,clearSteerReceiptPolls,reconcileWaitingSteerInstructions});
`), ctx);

const parent = { id: 'main', preferred_engine: 'droid' };
const child = { id: 'child', title: '侧边对话', parent_thread_id: 'main', preferred_engine: 'droid' };
const row = (thread, mode, id) => ({
  ...thread, running: id != null, active_turn_id: id, running_input_mode: mode,
  supports_steer: mode === 'steer', supports_interrupt: mode === 'interrupt',
});
const message = (id, status = 'streaming') => ({ id, role: 'assistant', status, engine: 'droid', content: '旧轮正文' });

async function testSteerReceipts(mainWs) {
  const { state } = ctx;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  async function advance(ms) {
    const target = now + ms;
    while (true) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort((a, b) => a[1].dueAt - b[1].dueAt)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].dueAt;
      due[1].callback();
      await flush();
    }
    now = target;
    await flush();
  }
  function resetReceiptState() {
    // 失败发送会触发生产代码重连，后续场景必须使用当前活动连接。
    if (state.threadWs) mainWs = state.threadWs;
    ctx.clearSteerReceiptPolls();
    timers.clear();
    receipts.length = 0;
    receiptReply = { instruction: null };
    ctx.document.hidden = false;
    Object.assign(state, {
      activePcSessionId: null, activeThreadId: parent.id,
      activeThread: row(parent, 'steer', 20),
    });
    state.messages = [message(20)];
    state.threads = [state.activeThread, ...state.threads.filter(item => item.id !== parent.id)];
  }
  async function submitSteer(text, instruction) {
    node('promptInput').value = text;
    reply = { instruction };
    return ctx.submitComposer('steer');
  }
  const currentInstruction = id => state.messages[0].instructions.find(item => item.id === id);
  const waitingReceipt = (status, error) => ({ instruction: {
    id: requests.at(-1).request_id, text: '插话', status, ...(error ? { error } : {}),
  } });

  // HTTP 200 中的失败回执必须立即落到卡片并提示后端原因。
  resetReceiptState();
  await submitSteer('立即失败', { text: '立即失败', status: 'failed', error: '引擎拒绝追加' });
  const failedId = requests.at(-1).request_id;
  assert.equal(currentInstruction(failedId).status, 'failed');
  assert.ok(notices.includes('插话发送失败：引擎拒绝追加'));
  assert.equal(timers.size, 0);

  // 409 保留原始草稿，并直接展示服务端错误信息。
  resetReceiptState();
  reply = Object.assign(new Error('提问等待期禁止 steer'), { status: 409 });
  node('promptInput').value = '  需要保留的草稿  ';
  assert.equal(await ctx.submitComposer('steer'), false);
  assert.equal(node('promptInput').value, '  需要保留的草稿  ');
  assert.ok(notices.includes('发送失败：提问等待期禁止 steer'));
  assert.equal(timers.size, 0);

  // waiting 按 2 秒首次对账，accepted 后立即清除定时器。
  resetReceiptState();
  await submitSteer('等待接收', { text: '等待接收', status: 'waiting' });
  const acceptedId = requests.at(-1).request_id;
  receiptReply = waitingReceipt('accepted');
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 2000);
  await advance(1999);
  assert.equal(receipts.length, 0);
  await advance(1);
  assert.equal(receipts[0].path, `/api/threads/main/messages/20/instructions/${acceptedId}`);
  assert.equal(currentInstruction(acceptedId).status, 'accepted');
  assert.equal(timers.size, 0);

  // 轮询发现 failed 时同样立即收敛并给出明确中文错误。
  resetReceiptState();
  await submitSteer('异步失败', { text: '异步失败', status: 'waiting' });
  const asyncFailedId = requests.at(-1).request_id;
  receiptReply = waitingReceipt('failed', '服务重启，未收到引擎确认');
  await advance(2000);
  assert.equal(currentInstruction(asyncFailedId).status, 'failed');
  assert.ok(notices.includes('插话发送失败：服务重启，未收到引擎确认'));
  assert.equal(timers.size, 0);

  // 持续 waiting 时按 2s → 4s → 6s 退避，WS 终态事件立即清理。
  resetReceiptState();
  await submitSteer('继续等待', { text: '继续等待', status: 'waiting' });
  const eventClearedId = requests.at(-1).request_id;
  receiptReply = waitingReceipt('waiting');
  await advance(2000);
  assert.equal(receipts.length, 1);
  assert.equal([...timers.values()][0].delay, 4000);
  await advance(4000);
  assert.equal(receipts.length, 2);
  assert.equal([...timers.values()][0].delay, 6000);
  await mainWs.emit({ type: 'turn_instructions', thread_id: parent.id, message_id: 20,
    instructions: [{ id: eventClearedId, text: '继续等待', status: 'accepted' }] });
  assert.equal(currentInstruction(eventClearedId).status, 'accepted');
  assert.equal(timers.size, 0);

  // turn_done 没有单独指令事件时，也必须在早退路径前清理该轮定时器。
  resetReceiptState();
  await submitSteer('回合结束', { text: '回合结束', status: 'waiting' });
  const doneClearedId = requests.at(-1).request_id;
  const doneEvent = mainWs.emit({ type: 'turn_done', thread_id: parent.id, message_id: 20,
    status: 'done', thread: row(parent, null, null) });
  assert.equal(timers.size, 0);
  await doneEvent;
  assert.equal(currentInstruction(doneClearedId).status, 'waiting');

  // 页面隐藏立即清理；恢复可见只补一次对账，不恢复常驻轮询。
  resetReceiptState();
  await submitSteer('后台恢复', { text: '后台恢复', status: 'waiting' });
  const visibilityId = requests.at(-1).request_id;
  ctx.document.hidden = true;
  dispatchDocumentEvent('visibilitychange');
  assert.equal(timers.size, 0);
  assert.equal(receipts.length, 0);
  receiptReply = waitingReceipt('waiting');
  ctx.document.hidden = false;
  dispatchDocumentEvent('visibilitychange');
  await flush();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].path, `/api/threads/main/messages/20/instructions/${visibilityId}`);
  assert.equal(timers.size, 0);

  // 重连快照保留 waiting 卡片时，主动补查一次真实回执。
  resetReceiptState();
  state.messages[0].instructions = [{ id: 'reconnect-wait', text: '重连等待', status: 'waiting' }];
  receiptReply = { instruction: { id: 'reconnect-wait', text: '重连等待', status: 'accepted' } };
  ctx.connectThreadWs(parent.id);
  const reconnectedWs = sockets.at(-1);
  await reconnectedWs.emit({ type: 'snapshot', thread: row(parent, 'steer', 20),
    messages: [{...message(20), instructions: [{id: 'reconnect-wait', text: '重连等待', status: 'waiting'}]}] });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].path, '/api/threads/main/messages/20/instructions/reconnect-wait');
  assert.equal(currentInstruction('reconnect-wait').status, 'accepted');
  assert.equal(timers.size, 0);

  ctx.clearSteerReceiptPolls();
  timers.clear();
}

async function main() {
  const { state, mergeThreadKeepingTurnControl } = ctx;
  Object.assign(state, { turnControls: true, activeThreadId: parent.id, activeThread: parent });
  node('promptInput').value = '主线草稿';
  ctx.connectThreadWs(parent.id);
  const mainWs = sockets.at(-1);
  ctx.connectEventsWs();
  const globalWs = sockets.at(-1);

  ctx.bindBranch();
  ctx.openBranch(child);
  const branchWs = sockets.at(-1);
  for (const [mode, label, hint, placeholder] of [
    ['steer', '追加到当前轮', 'Enter 追加到当前轮 · Tab 排队发送', '补充或修正指令…'],
    ['interrupt', '打断并续聊', 'Enter 打断当前轮并续聊 · Tab 排队发送', '输入新指令打断并继续…'],
    ['queue', '排队发送', '当前对话暂不支持同轮追加，将排队发送', '补充或修正指令…'],
  ]) {
    if (mode === 'steer') {
      await mainWs.emit({ type: 'snapshot', thread: row(parent, mode, 1), messages: [message(1)] });
      branchWs.emit({ type: 'snapshot', thread: row(child, mode, 10), messages: [message(10)] });
    } else {
      globalWs.emit({ type: 'thread_state', thread: row(parent, mode, 1) });
      globalWs.emit({ type: 'thread_state', thread: row(child, mode, 10) });
    }
    assert.equal(node('sendBtn')['aria-label'], label);
    assert.equal(node('turnHint').textContent, hint);
    assert.equal(node('promptInput').placeholder, placeholder);
    assert.equal(node('sendBtn').classList.contains('is-interrupt'), mode === 'interrupt');
    assert.equal(node('sendBtn').classList.contains('is-queue'), mode === 'queue');
    assert.equal(node('branchSend').textContent, label);
    assert.equal(node('branchStatus').textContent, hint);
    assert.equal(node('branchInput').placeholder, placeholder);
    assert.equal(node('branchSend').classList.contains('is-interrupt'), mode === 'interrupt');
    assert.equal(node('branchStop').hidden, false);
    assert.equal(node('branchQueue').hidden, false);
  }

  // 跨槽快照与标题刷新不得清空主会话和分支抽屉已知的同轮追加控制态。
  globalWs.emit({ type: 'thread_state', thread: row(parent, 'steer', 1) });
  globalWs.emit({ type: 'thread_state', thread: row(child, 'steer', 10) });
  const assertCrossSlotSteer = () => {
    assert.equal(node('turnHint').textContent, 'Enter 追加到当前轮 · Tab 排队发送');
    assert.equal(state.activeThread.active_turn_id, 1);
    assert.equal(node('branchSend').textContent, '追加到当前轮');
  };
  globalWs.emit({ type: 'events_snapshot', version: 1, threads: [
    { ...row(parent, 'steer', 1), running: true, active_turn_id: null, supports_steer: false, supports_interrupt: false, running_input_mode: null },
    { ...row(child, 'steer', 10), running: true, active_turn_id: null, supports_steer: false, supports_interrupt: false, running_input_mode: null },
  ] });
  assertCrossSlotSteer();
  globalWs.emit({ type: 'events_snapshot', version: 2, threads: [
    { id: parent.id, running: true },
    { id: child.id, running: true },
  ] });
  assertCrossSlotSteer();
  globalWs.emit({ type: 'thread_state', title_updated: true, thread: {
    id: parent.id, title_updated: true, title: '新标题', running: false, active_turn_id: null,
  } });
  assertCrossSlotSteer();
  assert.equal(state.activeThread.title, '新标题');

  // 跨槽缺字段保留待回答卡片，显式解除与同槽/结束快照仍正常清空。
  const pending = {id: 'pq-cross-slot', mode: 'live', questions: [{id: 'q1', title: '是否继续？'}]};
  const waitingThread = {...row(parent, 'steer', 1), awaiting_input: true, pending_question: pending, pending_question_count: 1, pending_question_mode: 'live'};
  Object.assign(state.activeThread, waitingThread);
  Object.assign(state.threads.find(item => item.id === parent.id), waitingThread);
  globalWs.emit({ type: 'events_snapshot', version: 3, threads: [{id: parent.id, running: true}] });
  const questionFields = thread => [thread.awaiting_input, thread.pending_question, thread.pending_question_count, thread.pending_question_mode];
  assert.deepEqual(questionFields(state.activeThread), [true, pending, 1, 'live']);
  assert.deepEqual(questionFields(state.threads.find(item => item.id === parent.id)), [true, pending, 1, 'live']);
  globalWs.emit({ type: 'thread_progress', thread_id: parent.id, phase: 'awaiting', awaiting_input: true, pending_question_count: 2, pending_question_mode: 'followup' });
  assert.deepEqual(questionFields(state.activeThread), [true, pending, 2, 'followup'], '跨槽进度标量不得覆写完整提问载荷');
  const explicitClear = mergeThreadKeepingTurnControl(state.activeThread, {id: parent.id, running: true, awaiting_input: false});
  assert.deepEqual(questionFields(explicitClear), [false, null, 0, null]);
  const sameSlotClear = mergeThreadKeepingTurnControl(waitingThread, {id: parent.id, running: true, active_turn_id: 1});
  assert.deepEqual(questionFields(sameSlotClear), [false, null, 0, null]);
  const endedClear = mergeThreadKeepingTurnControl(waitingThread, {id: parent.id, running: false, active_turn_id: null});
  assert.deepEqual(questionFields(endedClear), [false, null, 0, null]);

  await mainWs.emit({ type: 'turn_started', thread_id: parent.id, thread: row(parent, 'interrupt', 1), message_id: 1 });
  assert.equal(node('sendBtn')['aria-label'], '打断并续聊');
  const next = row(parent, 'steer', 3);
  await mainWs.emit({ type: 'thread_state', thread: next });
  ctx.mergeTurn({ assistant_message: message(3), interrupted: true, interrupted_turn_id: 1 });
  assert.equal(state.messages[0].status, 'cancelled');
  assert.match(ctx.renderCard(state.messages[0], 0), /msg-interrupted">中断/);
  await mainWs.emit({ type: 'turn_done', thread_id: parent.id, message_id: 1, status: 'cancelled', thread: row(parent, null, null) });
  globalWs.emit({ type: 'thread_state', thread: { ...row(parent, null, null), last_msg_id: 1 } });
  await mainWs.emit({ type: 'turn_update', thread_id: parent.id, message_id: 1, content: '迟到的进度' });
  assert.equal(state.activeThread.active_turn_id, 3);
  assert.equal(node('sendBtn')['aria-label'], '追加到当前轮');
  assert.equal(state.messages[0].status, 'cancelled');
  await mainWs.emit({ type: 'turn_done', thread_id: parent.id, message_id: 3, status: 'done', thread: row(parent, null, null) });
  assert.equal(node('sendBtn')['aria-label'], '发送');
  assert.equal(node('turnHint').hidden, true);

  const branchInput = node('branchInput');
  const submit = () => node('branchForm').onsubmit({ preventDefault() {} });
  branchWs.emit({ type: 'thread_state', thread: row(child, 'steer', 10) });
  branchInput.value = '补充';
  reply = { instruction: { id: 'a', status: 'accepted', text: '补充' } };
  await submit();
  assert.equal(requests.at(-1).mode, 'steer');
  assert.equal(requests.at(-1).turn_id, 10);
  assert.ok(requests.at(-1).request_id);
  assert.match(node('branchLog').innerHTML, /已插入本轮|已追加到当前轮/);

  branchWs.emit({ type: 'thread_state', thread: row(child, 'queue', 10) });
  branchInput.value = '稍后发';
  reply = { queued: true, thread: row(child, 'queue', 10) };
  await submit();
  assert.equal(requests.at(-1).mode, 'queue');

  branchWs.emit({ type: 'thread_state', thread: row(child, 'interrupt', 10) });
  branchInput.value = '  分支草稿  ';
  const count = requests.length;
  listeners.get('branchInput:compositionstart')();
  listeners.get('branchInput:keydown')({ key: 'Enter', preventDefault() { assert.fail('选词回车被拦截'); } });
  listeners.get('branchInput:compositionend')();
  assert.equal(requests.length, count);

  reply = new Error('目标轮次已结束');
  await submit();
  assert.equal(branchInput.value, '  分支草稿  ');
  assert.equal(requests.at(-1).path, '/api/threads/child/send');
  assert.equal(requests.at(-1).mode, 'interrupt');
  assert.equal(requests.at(-1).turn_id, 10);
  assert.equal(requests.at(-1).request_id, undefined);

  reply = { interrupted: true, interrupted_turn_id: 10, thread: row(child, 'interrupt', 12),
    user_message: { id: 11, role: 'user', content: '分支草稿' }, assistant_message: message(12) };
  await submit();
  assert.equal(branchInput.value, '');
  assert.match(node('branchLog').innerHTML, /msg-interrupted/);
  assert.match(node('branchLog').innerHTML, /data-msg-id="12"/);
  assert.match(node('branchLog').innerHTML, /class="msg-interrupted">中断/);
  globalWs.emit({ type: 'thread_state', thread: { ...row(child, null, null), last_msg_id: 10 } });
  assert.equal(node('branchSend').textContent, '打断并续聊');
  assert.equal(node('promptInput').value, '主线草稿');
  assert.ok(notices.includes('已打断当前轮，正在续聊'));
  await testSteerReceipts(mainWs);
}

main().then(() => console.log('主输入区与分支三档、跨连接同步、中断收敛、分支草稿恢复和插话回执对账通过'))
  .catch(error => { console.error(error); process.exitCode = 1; });
