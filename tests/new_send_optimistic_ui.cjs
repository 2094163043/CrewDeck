'use strict';
// 新对话乐观侧栏契约测试：直接拼接 static/src，不依赖公共构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge', '83_im_channels',
  '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board', '87_plugins_center', '90_events_init'];
const source = "(() => {\n'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'static/src', name + '.js'), 'utf8')).join('') +
  `\nreturn {state, submitComposer, selectThread, loadThread, prefetchDetail, scheduleIdleDetail, stopIdleDetail,
    applyThreadEvent, optimisticFirstTurnTitle, queueFiles, currentFiles:()=>files,
    setEncoder:(fn)=>{encodeFile=fn;}, setRequestId:(fn)=>{newRequestId=fn;},
    sending:()=>sending, draft:(key=draftKey())=>drafts.get(key), remember:()=>rememberModelChoice(false)};})();`;
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class TestFormData {
  constructor() { this.entries = []; }
  append(name, value, filename) { this.entries.push({name, value, filename}); }
  get(name) { return this.entries.find(item => item.name === name)?.value ?? null; }
  getAll(name) { return this.entries.filter(item => item.name === name).map(item => item.value); }
}

function element() {
  return {
    value: '', style: {}, hidden: false, innerHTML: '', textContent: '', dataset: {}, children: [],
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {}, append() {}, prepend() {}, replaceChildren() {},
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
  };
}

function boot() {
  const nodes = new Map(), requests = [], toasts = [], renderCalls = [], rowNodes = new Map();
  const getElement = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const ctx = {
    __apiFetch: async () => { throw new Error('未配置测试响应'); },
    __requests: requests, __toasts: toasts, __renderCalls: renderCalls, __rowNodes: rowNodes,
    crypto: require('node:crypto'), console, setTimeout, clearTimeout, queueMicrotask: () => {},
    FormData: TestFormData,
    FileReader: class { readAsDataURL() { throw new Error('附件发送不得调用 FileReader 进行 Base64 编码'); } },
    performance: { now: () => 123 }, innerWidth: 1280, innerHeight: 800,
    navigator: { connection: { saveData: false } },
    window: { getSelection: () => null }, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    location: { protocol: 'https:', host: 'example.test' },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    URL: { createObjectURL: () => 'blob:preview', revokeObjectURL() {} },
    AbortController, requestAnimationFrame: fn => setTimeout(fn, 0),
    WebSocket: class { constructor(url) { this.url = url; this.readyState = 1; } close() { this.readyState = 3; } },
    document: { hidden: false, visibilityState: 'visible', getElementById: getElement, querySelector: () => null, querySelectorAll: () => [], createElement: () => element(), documentElement: { getAttribute: () => null, setAttribute() {}, removeAttribute() {} } },
  };
  const apiFetch = (url, options = {}) => {
    const form = options.body instanceof TestFormData ? options.body : null;
    requests.push({ url, options, form, files: form?.getAll('files') || [],
      body: form ? JSON.parse(form.get('payload')) : options.body ? JSON.parse(options.body) : null });
    // 偏好定时器可能跨用例收尾，统一消费，避免污染下一个用例的发送模拟。
    if (url === '/api/ui-prefs') return Promise.resolve({ ui_prefs: {} });
    return ctx.__apiFetch(url, options);
  };
  const setup = `
    apiFetch=__wrapApiFetch;
    renderThreads=(changed)=>{
      __renderCalls.push(changed);
      const box=$('threadList'), ids=new Set(state.threads.map(t=>t.id));
      for(const [id,row] of __rowNodes)if(!ids.has(id))__rowNodes.delete(id);
      box.innerHTML=state.threads.map(t=>{
        const active=t.id===state.activeThreadId?' is-active':'';
        let row=__rowNodes.get(t.id);
        if(!row){row={id:t.id,classList:{add(){},remove(){},toggle(){},contains:()=>false}};__rowNodes.set(t.id,row);}
        row.optimistic=Boolean(t.optimistic);row.running=Boolean(t.running);row.innerHTML='<span>'+t.title+'</span>';
        return '<div class="thread-row'+active+(t.running?' is-running':'')+'" data-tid="'+t.id+'">'+row.innerHTML+'</div>';
      }).join('');
    };
    syncControlsUI=updateHistoryLocation=scrollBottom=showToast=(text)=>__toasts.push(text);
    renderFiles=renderQuoteTray=renderStream=syncComposerActions=renderQueueTray=()=>{};
    hideSlashMenu=renderContextAlertBanner=scheduleTurn=()=>{};renderMarkdown=(text)=>text;enhanceRichContent=()=>{};
    connectThreadWs=(id)=>{};
    closeQuoteEditor=closeSideFilter=closeSubagent=dismissTaskPopups=closeMeter=closeBranch=()=>{};
    syncThreadHeaderTitle=clearScrollPositioning=beginScrollPositioning=()=>{};
    beginSelection=(id,pc)=>{navigation++;loadingConversation=false;state.activeThreadId=pc?null:id;state.activePcSessionId=pc?id:null;return navigation;};
    finishConversationView=()=>{};
  `;
  ctx.__wrapApiFetch = apiFetch;
  const runtime = vm.runInNewContext(source.replace('  init();', setup), ctx);
  Object.assign(ctx, runtime);
  getElement('lockOverlay').hidden = true;
  ctx.nodes = nodes; ctx.getElement = getElement; ctx.requests = requests;
  return ctx;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function prepare(ctx, text = '测试消息') {
  ctx.state.activeThreadId = null; ctx.state.activeThread = null; ctx.state.messages = [];
  ctx.state.threads = [{ id: 'old-thread', title: '旧会话', running: false }];
  ctx.state.workspaceDir = '/workspace/demo'; ctx.state.selectedEngine = 'agy';
  ctx.state.selectedModel = 'test-model'; ctx.state.selectedEffort = 'high'; ctx.state.selectedExit = 'auto';
  ctx.state.permissionMode = 'auto'; ctx.state.threadSubagentOverrides = {};
  ctx.getElement('promptInput').value = text;
}

function sendResponse(id, title = '服务端标题') {
  return { thread: { id, title, running: true }, user_message: { id: 'u1', role: 'user', content: '正式用户消息' },
    assistant_message: { id: 'a1', role: 'assistant', status: 'streaming', content: '' } };
}

function optimisticRow(ctx, id) {
  const html = ctx.getElement('threadList').innerHTML;
  const row = html.match(new RegExp('<div class="([^"]*)" data-tid="' + id + '">'));
  assert.ok(row, '侧栏 DOM 必须同步出现预分配会话行');
  return row[1];
}

async function testInstantSidebarAndHighPriority() {
  const ctx = boot(), response = deferred(); prepare(ctx, '# 修复登录问题\n> 忽略这段引用\n```js\n忽略代码```\n补充背景');
  ctx.state.threadSubagentOverrides.__draft__ = { agent: 'reviewer' };
  const image = new File(['hello'], '截图.png', {type: 'image/png'});
  ctx.setEncoder(() => { throw new Error('附件不得进行 Base64 预编码'); });
  ctx.queueFiles([image]);
  ctx.__apiFetch = (url, options) => {
    assert.equal(url, '/api/threads/new/send-with-files');
    // 真正跨 2500ms 的慢链路：调用 submitComposer 后无需等待即可断言首帧。
    return new Promise(resolve => setTimeout(resolve, 2500)).then(() => response.promise);
  };
  const sending = ctx.submitComposer();
  await tick();
  assert.equal(ctx.sending(), true);
  const thread = ctx.state.threads[0];
  assert.match(thread.id, /^[0-9a-f]{12}$/);
  assert.equal(thread.title, '修复登录问题');
  assert.equal(thread.running, true); assert.equal(thread.optimistic, true); assert.equal(thread.message_count, 2);
  assert.equal(ctx.state.activeThreadId, thread.id); assert.equal(ctx.state.activeThread, thread);
  assert.equal(ctx.state.threadSubagentOverrides[thread.id].agent, 'reviewer');
  assert.equal(ctx.state.threadSubagentOverrides.__draft__, undefined);
  const classes = optimisticRow(ctx, thread.id);
  assert.match(classes, /is-active/); assert.match(classes, /is-running/);
  assert.equal(ctx.requests.length, 1);
  assert.equal(ctx.requests[0].body.client_thread_id, thread.id);
  assert.equal(ctx.requests[0].options.priority, 'high');
  assert.ok(ctx.requests[0].form instanceof TestFormData, '新会话附件必须使用 FormData multipart');
  assert.equal(ctx.requests[0].body.text, '# 修复登录问题\n> 忽略这段引用\n```js\n忽略代码```\n补充背景');
  assert.deepEqual(ctx.requests[0].files, [image], '新会话附件必须以原始 File 提交');
  assert.equal(ctx.requests[0].body.attachments, undefined, 'payload 不得携带 Base64 附件');
  assert.equal(ctx.draft('new').text, ''); assert.equal(ctx.draft('new').attachments.length, 0);
  assert.equal(ctx.__renderCalls[0].has(thread.id), true, '首帧必须按新编号局部刷新侧栏');
  response.resolve(sendResponse(thread.id));
  await sending;
  assert.equal(ctx.state.threads.length, 2);
  assert.equal(ctx.state.threads[0].optimistic, undefined);
  assert.equal(ctx.state.threads[0].title, '服务端标题');
  assert.equal(ctx.state.messages[0].id, 'u1'); assert.equal(ctx.state.messages[1].id, 'a1');
}

async function testSendYieldsConnections() {
  const ctx = boot(), response = deferred(); prepare(ctx);
  // 先安排一个真实在途低优先级详情预取，并安排发送前尚未执行的空闲预热。
  let peekSignal;
  ctx.__apiFetch = (url, options) => {
    if (url.includes('peek=1')) { peekSignal = options.signal; return new Promise(() => {}); }
    return response.promise;
  };
  const peek = ctx.prefetchDetail('old-thread', false, { interactive: true });
  assert.ok(peekSignal && !peekSignal.aborted);
  ctx.scheduleIdleDetail();
  // 让 rememberModelChoice 先产生一个 320ms 定时器，发送必须撤掉它而不是留到半途抢道。
  ctx.remember();
  const sending = ctx.submitComposer();
  await tick();
  assert.equal(peekSignal.aborted, true, '发送启动必须立即中止在途 peek 预取');
  assert.equal(ctx.sending(), true);
  await sleep(420);
  assert.equal(ctx.requests.filter(r => r.url === '/api/ui-prefs').length, 0, '发送期间不得抢发模型偏好');
  assert.equal(ctx.requests.filter(r => r.url.includes('peek=1')).length, 1, 'sending 期间不得派发新的空闲预热');
  response.resolve(sendResponse(ctx.state.activeThreadId));
  await sending;
  await sleep(420);
  assert.equal(ctx.requests.filter(r => r.url === '/api/ui-prefs').length, 1, '发送收尾后应重新同步模型偏好');
  assert.equal(ctx.requests.filter(r => r.url === '/api/ui-prefs')[0].options.method, 'POST');
}

async function testWsFirstUpgradesInPlace() {
  const ctx = boot(), response = deferred(); prepare(ctx);
  ctx.__apiFetch = () => response.promise;
  const sending = ctx.submitComposer();
  const id = ctx.state.activeThreadId, row = ctx.__rowNodes.get(id), active = ctx.state.activeThread;
  // 模拟全局 /ws/events 早于 HTTP 数毫秒返回。
  ctx.applyThreadEvent({ type: 'thread_state', thread: { id, title: '推送标题', running: true } });
  assert.equal(ctx.state.threads.filter(t => t.id === id).length, 1);
  assert.equal(ctx.__rowNodes.get(id), row, '升级必须保留原 DOM 行节点');
  assert.equal(row.optimistic, false); assert.equal(row.running, true);
  assert.equal(ctx.state.activeThread.id, active.id); assert.equal(ctx.state.activeThread.optimistic, undefined);
  assert.equal(ctx.state.activeThread.title, '推送标题');
  assert.equal(optimisticRow(ctx, id).includes('is-active'), true);
  // 模拟实时正文已进入临时卡，HTTP 绑定正式标识时不得丢失增量。
  ctx.state.messages[1].content = '实时正文';
  response.resolve(sendResponse(id));
  await sending;
  assert.equal(ctx.state.threads.length, 2);
  assert.equal(ctx.state.messages[1].id, 'a1'); assert.equal(ctx.state.messages[1].content, '实时正文');
  assert.equal(ctx.state.activeThread.running, true);
  assert.match(ctx.getElement('threadList').innerHTML, /服务端标题/);
}

async function testNavigationWhilePending() {
  const ctx = boot(), response = deferred(); prepare(ctx);
  ctx.__apiFetch = () => response.promise;
  const sending = ctx.submitComposer(); await tick();
  const id = ctx.state.activeThreadId;
  // 重复点击在途乐观行应直接短路，不触发 404 详情请求。
  await ctx.selectThread(id);
  assert.equal(ctx.requests.length, 1);
  // 模拟用户切去旧会话，再点回在途新会话。
  ctx.state.activeThreadId = 'old-thread'; ctx.state.activeThread = { id: 'old-thread', running: false };
  await ctx.selectThread(id);
  assert.equal(ctx.requests.length, 1, '切回在途新会话不得请求服务端详情');
  assert.equal(ctx.state.activeThreadId, id); assert.equal(ctx.state.messages.length, 2);
  // 用户最终留在旧会话时，HTTP 返回只升级侧栏，不抢走当前画布。
  ctx.state.activeThreadId = 'old-thread'; ctx.state.activeThread = { id: 'old-thread', running: false };
  ctx.state.messages = [{ id: 'old-msg', role: 'user', content: '旧消息' }];
  response.resolve(sendResponse(id)); await sending;
  assert.equal(ctx.state.activeThreadId, 'old-thread');
  assert.equal(ctx.state.activeThread.id, 'old-thread');
  assert.equal(ctx.state.messages[0].id, 'old-msg');
  assert.equal(ctx.state.threads[0].id, id); assert.equal(ctx.state.threads[0].running, true);
  assert.equal(ctx.state.threads[0].optimistic, undefined);
  assert.equal(ctx.state.pendingNewThreads.size, 0);
}

async function testFailureRollback(kind) {
  const ctx = boot(), response = deferred(); prepare(ctx, '请保留我的原文');
  const file = { name: '附件.txt', type: 'text/plain', size: 3 };
  ctx.state.quotes = [{ text: '引用内容', threadId: '', messageId: 'q1' }];
  ctx.setEncoder(f => Promise.resolve({ name: f.name, data: 'YQ==' }));
  ctx.queueFiles([file]); ctx.state.threadSubagentOverrides.__draft__ = { agent: 'reviewer' };
  ctx.__apiFetch = () => response.promise;
  const sending = ctx.submitComposer(); await tick();
  const id = ctx.state.activeThreadId;
  response.reject(kind === 'http' ? new Error('HTTP 500') : new TypeError('网络连接中断'));
  await sending;
  assert.equal(ctx.state.threads.some(t => t.id === id), false, '失败后不得残留乐观行');
  assert.equal(ctx.state.activeThreadId, null); assert.equal(ctx.state.activeThread, null);
  assert.equal(ctx.state.pendingNewThreads.size, 0);
  assert.equal(ctx.getElement('promptInput').value, '请保留我的原文');
  assert.equal(ctx.currentFiles().length, 1); assert.equal(ctx.currentFiles()[0], file);
  assert.equal(ctx.state.quotes[0].text, '引用内容');
  assert.equal(ctx.state.threadSubagentOverrides[id], undefined);
  assert.equal(ctx.state.threadSubagentOverrides.__draft__.agent, 'reviewer');
  assert.equal(ctx.draft().text, '请保留我的原文');
}

async function testIdCollisionAndTitles() {
  const ctx = boot(), response = deferred(); prepare(ctx, '> 只有引用\n```\n代码```');
  ctx.state.threads.push({ id: 'deadbeef1234', title: '已有会话', running: false });
  let seq = 0;
  ctx.setRequestId(() => (++seq === 1 ? 'deadbeef1234' : 'abcdef012345') + '0'.repeat(20));
  ctx.__apiFetch = () => response.promise;
  const sending = ctx.submitComposer();
  const id = ctx.state.activeThreadId;
  assert.equal(id, 'abcdef012345', '与现有编号碰撞时必须重抽');
  assert.equal(ctx.state.threads.filter(t => t.id === 'deadbeef1234').length, 1);
  assert.equal(ctx.state.threads[0].title, '新对话');
  // 服务端碰撞回退另一编号时，覆盖配置应随真实编号迁移。
  ctx.state.threadSubagentOverrides[id] = { agent: 'reviewer' };
  response.resolve(sendResponse('feedface4321'));
  await sending;
  assert.equal(ctx.state.threads.some(t => t.id === id), false);
  assert.equal(ctx.state.threads[0].id, 'feedface4321');
  assert.equal(ctx.state.threadSubagentOverrides[id], undefined);
  assert.equal(ctx.state.threadSubagentOverrides.feedface4321.agent, 'reviewer');
  assert.equal(ctx.state.activeThreadId, 'feedface4321');
  const file = { name: '很长的附件文件名用于验证裁剪长度是否生效.txt' };
  assert.equal(ctx.optimisticFirstTurnTitle('> 引用\n```js\n代码```', [file]), '查看附件：' + file.name.slice(0, 20));
  assert.equal(ctx.optimisticFirstTurnTitle('你好，请问如何修复登录失败？', []), '如何修复登录失败');
  assert.equal(ctx.optimisticFirstTurnTitle('修复问题，同时还要补充测试', []), '修复问题');
}

async function main() {
  await testInstantSidebarAndHighPriority();
  await testSendYieldsConnections();
  await testWsFirstUpgradesInPlace();
  await testNavigationWhilePending();
  await testFailureRollback('http');
  await testFailureRollback('network');
  await testIdCollisionAndTitles();
  console.log('新对话乐观 UI 通过：0ms 侧栏上屏、高优先级发送、预热中止与偏好让路、WS 原地升级、在途切换、失败完整回滚、编号碰撞与中文标题');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
