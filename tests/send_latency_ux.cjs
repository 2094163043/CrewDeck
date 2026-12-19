'use strict';
// 发送延迟专项契约测试：内存拼接固定模块顺序，不读取或改写磁盘 static/app.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge', '83_im_channels',
  '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board', '87_plugins_center', '90_events_init'];
const source = "(() => {\n'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'static/src', name + '.js'), 'utf8')).join('') +
  `\nreturn {state, cards, thinkingSummary, extractInlineThink, streamCardMeta, renderCard,
    submitComposer, queueFiles, currentFiles:()=>files, connectThreadWs,
    setEncoder:(fn)=>{encodeFile=fn;}, setRequestId:(fn)=>{newRequestId=fn;}};})();`;
const tick = () => new Promise(resolve => setImmediate(resolve));

class TestFormData {
  constructor() { this.entries = []; }
  append(name, value, filename) { this.entries.push({name, value, filename}); }
  get(name) { return this.entries.find(item => item.name === name)?.value ?? null; }
  getAll(name) { return this.entries.filter(item => item.name === name).map(item => item.value); }
}

function element() {
  return {
    value: '', style: {}, hidden: false, innerHTML: '', textContent: '', dataset: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {}, append() {}, prepend() {}, replaceChildren() {},
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
  };
}

function boot(realWs = false, realRenderStream = false) {
  const nodes = new Map(), connections = [], toasts = [], requests = [], renders = [];
  const getElement = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const apiFetch = (url, options = {}) => {
    const form = options.body instanceof TestFormData ? options.body : null;
    requests.push({ url, form, files: form?.getAll('files') || [],
      body: form ? JSON.parse(form.get('payload')) : options.body ? JSON.parse(options.body) : null });
    return ctx.__apiFetch(url, options);
  };
  const ctx = {
    __apiFetch: async () => { throw new Error('未配置测试响应'); },
    __wrapApiFetch: apiFetch,
    __connections: connections, __toasts: toasts, __requests: requests, __renders: renders,
    crypto: require('node:crypto'), console, setTimeout, clearTimeout, queueMicrotask: () => {},
    FormData: TestFormData,
    FileReader: class { readAsDataURL() { throw new Error('附件发送不得调用 FileReader 进行 Base64 编码'); } },
    performance: { now: () => 123 }, innerWidth: 1280, innerHeight: 800,
    navigator: {}, window: {getSelection:()=>null}, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    location: { protocol: 'https:', host: 'example.test' },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    URL: { createObjectURL: () => 'blob:preview', revokeObjectURL() {} },
    WebSocket: class { constructor(url) { this.url = url; this.readyState = 1; } close() { this.readyState = 3; } },
    document: { hidden: false, getElementById: getElement, querySelector: () => null, querySelectorAll: () => [], createElement: () => templateElement(ctx) },
  };
  const setup = `
    apiFetch=__wrapApiFetch;
    rememberModelChoice=storeDraft=hideSlashMenu=renderContextAlertBanner=syncControlsUI=updateHistoryLocation=migrateDraftSubagentOverride=()=>{};
    renderFiles=renderThreads=renderQuoteTray=scrollBottom=showToast=(text)=>__toasts.push(text);
    ${realRenderStream ? 'syncComposerActions=renderQueueTray=()=>{};' : 'renderStream=()=>__renders.push(state.messages.length);'}
    scheduleTurn=()=>{};renderMarkdown=(text)=>text;enhanceRichContent=()=>{};
    ${realWs ? '' : 'connectThreadWs=(id)=>__connections.push(id);'}
  `;
  const runtime = vm.runInNewContext(source.replace('  init();', setup), ctx);
  Object.assign(ctx, runtime);
  ctx.nodes = nodes; ctx.getElement = getElement; ctx.requests = requests;
  ctx.toasts = toasts; ctx.connections = connections; ctx.renders = renders;
  ctx.cardHtml = '';
  return ctx;
}

function templateElement(ctx) {
  const node = Object.assign(element(), {nodeName:'ARTICLE', nodeType:1, childNodes:[]});
  return {
    content: {firstElementChild:node, childNodes:[node]},
    get innerHTML() { return ''; },
    set innerHTML(value) { if (value) ctx.cardHtml = value; }
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function prepareComposer(ctx, draft = '测试消息') {
  ctx.state.activeThreadId = 't1';
  ctx.state.activeThread = { id: 't1', running: true, active_turn_id: 7, queued_turns: [], queued_count: 0 };
  ctx.state.turnControls = true;
  ctx.state.messages = [{ id: 7, role: 'assistant', status: 'streaming', content: '', instructions: [] }];
  ctx.getElement('promptInput').value = draft;
}

async function testReuseOpenWs() {
  const ctx = boot(true), pending = deferred();
  ctx.state.activeThreadId = 't1';
  ctx.state.activeThread = { id: 't1', running: false };
  ctx.state.messages = [];
  ctx.state.selectedEngine = 'codex'; ctx.state.selectedModel = 'test';
  ctx.getElement('promptInput').value = '复用连接发送';
  // 使用真实连接函数建立 OPEN 态连接，通过关闭与实例数量验证发送不会重连。
  ctx.connectThreadWs('t1');
  const ws = ctx.state.threadWs;
  let closed = 0;
  ws.close = () => { closed++; throw new Error('不应关闭已连接 WS'); };
  ctx.__apiFetch = () => pending.promise;
  const sending = ctx.submitComposer();
  assert.equal(ctx.requests.length, 1, '无附件时 HTTP 请求必须同步发起');
  assert.equal(closed, 0); assert.deepEqual(ctx.connections, []);
  const assistant = ctx.state.messages.find(msg => msg.role === 'assistant');
  assert.ok(String(assistant.id).startsWith('tmp'));
  await ws.onmessage({ data: JSON.stringify({ type: 'turn_started', thread_id: 't1', message_id: 70 }) });
  await ws.onmessage({ data: JSON.stringify({ type: 'turn_update', thread_id: 't1', message_id: 70, content: '实时正文', thinking: '实时思考', telemetry: { prompt_dispatched: true, agy_usage_scope: 'prompt' } }) });
  assert.equal(assistant._promptDispatched, true);
  pending.resolve({ thread: { id: 't1', running: true }, user_message: { id: 69, role: 'user', content: '复用连接发送' },
    assistant_message: { id: 70, role: 'assistant', status: 'streaming', content: '', thinking: '' } });
  await sending;
  assert.equal(closed, 0); assert.deepEqual(ctx.connections, [], '同一会话 OPEN 连接不得重连');
  assert.equal(assistant.id, 70); assert.equal(assistant.content, '实时正文');
  assert.equal(assistant.thinking, '实时思考'); assert.equal(assistant._promptDispatched, true);
  assert.equal(ctx.state.threadWs, ws);
}

async function testAttachmentRawFormData() {
  const ctx = boot();
  ctx.state.activeThreadId = 't1'; ctx.state.activeThread = { id: 't1', running: false };
  ctx.state.messages = []; ctx.getElement('promptInput').value = '带图发送';
  const file = new File(['hello'], 'note.txt', {type: 'text/plain'});
  let encodeCalls = 0;
  ctx.setEncoder(() => { encodeCalls++; throw new Error('附件不得进行 Base64 预编码'); });
  ctx.queueFiles([file]);
  await tick();
  assert.equal(encodeCalls, 0, '添加附件不得立即后台预编码');
  const response = deferred(); ctx.__apiFetch = () => response.promise;
  const sending = ctx.submitComposer();
  await tick();
  assert.equal(ctx.requests[0].url, '/api/threads/t1/send-with-files');
  assert.ok(ctx.requests[0].form instanceof TestFormData, '附件发送必须使用 FormData multipart');
  assert.equal(ctx.requests[0].body.text, '带图发送');
  assert.deepEqual(ctx.requests[0].files, [file], 'FormData 必须提交原始 File');
  assert.equal(ctx.requests[0].body.attachments, undefined, 'payload 不得携带 Base64 附件');
  assert.equal(encodeCalls, 0, '发送不得调用 Base64 编码');
  response.resolve({ thread: { id: 't1' }, user_message: { id: 1 }, assistant_message: { id: 2, status: 'streaming' } });
  await sending;
}

async function testOptimisticQueue(outcome) {
  const ctx = boot(), response = deferred(); prepareComposer(ctx);
  ctx.state.messages[0].role = 'assistant';
  ctx.setEncoder(file => Promise.resolve({ name: file.name, data: 'YQ==' }));
  ctx.queueFiles([{ name: '说明.txt', type: 'text/plain', size: 3 }]);
  ctx.__apiFetch = () => response.promise;
  const sending = ctx.submitComposer('queue');
  await tick();
  assert.equal(ctx.requests.length, 1); assert.equal(ctx.requests[0].body.mode, 'queue');
  assert.equal(ctx.state.activeThread.queued_turns.length, 1);
  assert.equal(ctx.state.activeThread.queued_turns[0].optimistic, true);
  assert.equal(ctx.state.activeThread.queued_turns[0].text, '测试消息');
  assert.equal(ctx.state.activeThread.queued_turns[0].attachments[0].name, '说明.txt');
  assert.equal(ctx.state.activeThread.queued_count, 1);
  assert.match(ctx.getElement('queueTray').innerHTML, /测试消息/);
  const queued = [{ id: 'q1', text: '测试消息', status: 'queued' }];
  if (outcome === 'reject') response.reject(new Error('离线'));
  else response.resolve({ thread: { id: 't1', running: true, queued_turns: queued, queued_count: 1 } });
  await sending;
  if (outcome === 'reject') {
    assert.equal(ctx.state.activeThread.queued_turns.length, 0);
    assert.equal(ctx.state.activeThread.queued_count, 0);
    assert.equal(ctx.getElement('promptInput').value, '测试消息');
    assert.equal(ctx.currentFiles().length, 1);
  } else {
    assert.equal(ctx.state.activeThread.queued_turns[0], queued[0]);
    assert.equal(ctx.state.activeThread.queued_turns.some(item => item.optimistic), false);
  }
}

async function testOptimisticSteer(outcome, missReceipt = false, serverFirst = false) {
  const ctx = boot(serverFirst), response = deferred(); prepareComposer(ctx, '补充指令');
  if (serverFirst) ctx.connectThreadWs('t1');
  const image = { name: '截图.png', type: 'image/png', size: 3 };
  ctx.setEncoder(file => Promise.resolve({ name: file.name, data: 'YQ==' }));
  ctx.queueFiles([image]);
  const requestId = 'request-1';
  ctx.setRequestId(() => requestId);
  ctx.__apiFetch = (url) => {
    if (url.includes('/instructions/')) return Promise.resolve({});
    return response.promise;
  };
  const sending = ctx.submitComposer('steer');
  await tick();
  assert.equal(ctx.requests.length, 1);
  assert.equal(ctx.state.messages.length, 1, '乐观追加不得增加消息条数');
  const msg = ctx.state.messages[0], optimistic = msg.instructions[0];
  assert.equal(optimistic.id, requestId); assert.equal(optimistic.optimistic, true);
  assert.equal(optimistic.status, 'sending'); assert.equal(optimistic.text, '补充指令');
  assert.equal(optimistic.attachments[0].is_image, true); assert.equal(optimistic.attachments[0].preview, 'blob:preview');
  const formal = { id: requestId, text: '补充指令', status: 'accepted' };
  if (serverFirst) {
    // 正式回执先经 WebSocket 到达时，HTTP 响应不得重复插入同一指令。
    await ctx.state.threadWs.onmessage({ data: JSON.stringify({ type: 'turn_instructions', message_id: 7, instructions: [formal] }) });
    assert.equal(msg.instructions.length, 1);
    assert.equal(msg.instructions[0].id, formal.id);
    assert.equal(msg.instructions[0].status, formal.status);
  }
  if (outcome === 'reject') response.reject(missReceipt ? new TypeError('网络中断') : new Error('离线'));
  else response.resolve({ instruction: formal });
  await sending;
  if (outcome === 'reject') {
    assert.equal(msg.instructions.length, 0);
    assert.equal(ctx.getElement('promptInput').value, '补充指令');
    assert.equal(ctx.currentFiles()[0], image);
  } else {
    assert.equal(msg.instructions.length, 1);
    assert.equal(msg.instructions[0].id, formal.id);
    assert.equal(msg.instructions[0].status, formal.status);
    assert.equal(msg.instructions[0].text, formal.text);
    assert.equal(msg.instructions.some(item => item.optimistic), false);
  }
}

async function testPromptDispatchedCopy() {
  const ctx = boot(), msg = { id: 7, role: 'assistant', status: 'streaming', content: '', thinking: '', tool_events: [] };
  const sm = { current_phase: 'connecting' }, parsed = ctx.extractInlineThink('', '');
  const connecting = '<i class="thinking-dot"></i><span class="worklog-sum-text">思考中，已 0 秒</span>';
  const dispatched = connecting;
  assert.equal(ctx.thinkingSummary(msg, sm, parsed), connecting);
  assert.equal(ctx.thinkingSummary(msg, { ...sm, prompt_dispatched: true }, parsed), dispatched);
  msg._promptDispatched = true;
  assert.equal(ctx.thinkingSummary(msg, sm, parsed), dispatched);
  msg._promptDispatched = false;
  const before = ctx.streamCardMeta(msg, parsed, true, 0).thinkSig;
  msg._promptDispatched = true;
  assert.notEqual(ctx.streamCardMeta(msg, parsed, true, 0).thinkSig, before, '分发标记必须进入局部更新签名');
}

async function testEmptyStreamWaitCopy() {
  const ctx = boot();
  ctx.state.activeThreadId = 't1';
  const msg = {id:7, role:'assistant', engine:'codex', status:'streaming', content:'', thinking:'', tool_events:[]};
  ctx.state.messages = [msg];
  const waitCopy = /<div class="pulse-wait" role="status" aria-live="polite" data-thinking-wait="1"><i class="pulse-orb"><\/i><span class="pulse-wait-label">思考中，已 <time class="pulse-wait-sec" data-pulse-wait-sec="1">\d+<\/time> 秒<\/span><\/div>/;
  let html = ctx.renderCard(msg, 0);
  assert.match(html, waitCopy, '无思考正文的流式卡片应显示连接中');
  assert.doesNotMatch(html, /思考\/连接中/, '首字前不得再显示模糊的思考/连接中');
  msg._promptDispatched = true;
  html = ctx.renderCard(msg, 0);
  assert.match(html, waitCopy, '分发后无思考正文的流式卡片应切换为等待模型首字');
  assert.match(html, /<time class="pulse-wait-sec"[^>]*>[^<]+<\/time>/, '等待提示必须保留 time 节点供秒表刷新');
}

async function main() {
  await testReuseOpenWs();
  await testAttachmentRawFormData();
  await testOptimisticQueue('resolve');
  await testOptimisticQueue('reject');
  await testOptimisticSteer('resolve');
  await testOptimisticSteer('reject');
  await testOptimisticSteer('reject', true);
  await testOptimisticSteer('resolve', false, true);
  await testPromptDispatchedCopy();
  await testEmptyStreamWaitCopy();
  console.log('发送延迟专项通过：OPEN 连接复用与实时字段保留、附件 FormData 原始文件且零 Base64 编码、排队/追加乐观上屏与回滚、等待首字提示及签名刷新、无文本流式卡片连接/已分发切换');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
