'use strict';
// 会话打开、内联提问归属与滚动跟随的无头浏览器回归。
// 默认测试 static/app.js；USE_SRC_BUNDLE=1 时按真实构建清单加载全部源码模块。
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const staticDir = path.resolve(__dirname, '../static');
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');
// 与 scripts/build_app_js.mjs 一致：读取并校验真实清单，绝不硬编码易漏模块的子集。
const buildSource = fs.readFileSync(path.resolve(__dirname, '../scripts/build_app_js.mjs'), 'utf8');
const moduleBlock = /const modules = \[([\s\S]*?)\]\.map\(name => `\$\{name\}\.js`\);/.exec(buildSource);
assert.ok(moduleBlock, '无法从构建脚本读取真实模块清单');
const modules = [...moduleBlock[1].matchAll(/'([^']+)'/g)].map(match => match[1] + '.js');
assert.ok(modules.includes('89_interactive_questions.js'), '真实模块清单缺少交互式问题模块');
assert.deepEqual(modules, fs.readdirSync(path.join(staticDir, 'src')).filter(name => name.endsWith('.js')).sort(),
  '源码模块清单与构建脚本不一致');

const QUESTIONS = [{
  id: 'q-first', question: '第一轮历史问题：请选择继续方式',
  options: [{value: 'continue', label: '继续执行'}],
}];
const NEXT_QUESTIONS = [{
  id: 'q-second', question: '第二轮新问题：请确认本轮方案',
  options: [{value: 'approve', label: '确认方案'}, {value: 'revise', label: '需要修改'}],
}];
// 场景 4 使用独立问题标识，避免页面自动定位去重集合吞掉再次打开时的定位机会。
const REOPEN_QUESTIONS = [{
  id: 'q-reopen', question: '再次打开会话：请确认第二轮待回答方案',
  options: [{value: 'approve', label: '确认方案'}],
}];
const longText = (label, paragraphs = 10) => Array.from({length: paragraphs}, (_, index) =>
  `## ${label} · 段落 ${index + 1}\n\n这是用于撑高真实消息卡片的回归内容。切换会话、问题定位与流式更新都不能把用户强行拽回底部，历史提问也不能误挂到上一轮 assistant。\n\n- 保留完整正文与思考轨迹。\n- 观察首帧、滚动和缓存三条链路。`).join('\n\n');

function questionTool(id, questionId, questions, resolution) {
  return {id, question_id: questionId, tool: 'ask_question', name: 'ask_question', kind: 'question', status: resolution ? 'done' : 'running',
    input: JSON.stringify({questions}), detail: JSON.stringify({questions}),
    ...(resolution ? {question_resolution: resolution} : {})};
}
function assistant(id, content, extra = {}) {
  return {id, role: 'assistant', status: 'done', content, thinking: `消息 ${id} 的完整思考过程\n\n` + longText(`思考 ${id}`, 3),
    tool_events: [], engine: 'agy', model: 'fixture-model', created_at: 1700000000 + id, ...extra};
}
function firstRound(answered = true) {
  return [
    {id: 1, role: 'user', status: 'done', content: longText('第一轮用户问题'), created_at: 1700000001, engine: 'agy'},
    assistant(2, longText('第一轮助手回复'), {tool_events: answered ? [questionTool('tool-first', 'q-first', QUESTIONS, {
      question_id: 'q-first', action: 'answer', questions: QUESTIONS,
      answers: {'q-first': {selected: ['continue'], other_text: ''}}, answered_at: 1700000002,
    })] : []}),
  ];
}
function pending(id = 'q-second', messageId = 4, questions = NEXT_QUESTIONS) {
  return {id, question_id: id, tool_id: id === 'q-reopen' ? 'tool-reopen' : 'tool-second', message_id: messageId, title: '第二轮交互提问',
    mode: 'live', questions};
}
function fourMessages(options = {}) {
  const question = options.pendingQuestion || pending();
  return [...firstRound(options.answered !== false),
    {id: 3, role: 'user', status: 'done', content: longText('第二轮用户问题'), created_at: 1700000003, engine: 'agy'},
    assistant(4, options.body || longText('第二轮助手回复', 8), {status: options.streaming === false ? 'done' : 'streaming',
      tool_events: [questionTool(question.tool_id, question.id, question.questions)]}),
  ];
}
// 场景 1 专用短尾部夹具：问题卡片贴近末尾，用于验证贴底时跟随不会被误关。
function scenarioOneMessages() {
  const messages = fourMessages({body: '本轮回复完成。'});
  messages[3].thinking = '';
  return messages;
}
function threadRow(id, count, extra = {}) {
  return {id, title: id, message_count: count, running: false, unread_done: 0,
    workspace_dir: '/test/thread-open', preferred_engine: 'agy', updated_at: 1700000000,
    last_msg_id: count, ...extra};
}
function makeStore() {
  const details = new Map();
  const add = (row, messages, extra = {}) => details.set(row.id, {thread: {...row, ...extra.thread}, messages, compact_events: []});
  add(threadRow('race-2', 2), firstRound());
  add(threadRow('open-pending-2', 4, {awaiting_input: true, pending_question: pending(), pending_question_count: 1}),
    fourMessages({streaming: false}), {thread: {awaiting_input: true, pending_question: pending(), pending_question_count: 1}});
  add(threadRow('reopen-pending-2', 4, {awaiting_input: true, pending_question: pending('q-reopen', 4, REOPEN_QUESTIONS), pending_question_count: 1}),
    fourMessages({streaming: false, pendingQuestion: pending('q-reopen', 4, REOPEN_QUESTIONS)}),
    {thread: {awaiting_input: true, pending_question: pending('q-reopen', 4, REOPEN_QUESTIONS), pending_question_count: 1}});
  add(threadRow('send-away-2', 2), firstRound());
  add(threadRow('send-wait-2', 2), firstRound());
  add(threadRow('skip-2', 4, {awaiting_input: true, pending_question: pending(), pending_question_count: 1}),
    fourMessages({streaming: false}), {thread: {awaiting_input: true, pending_question: pending(), pending_question_count: 1}});
  add(threadRow('long-16', 16), Array.from({length: 16}, (_, index) => index % 2
    ? assistant(index + 1, longText(`长对话助手 ${index + 1}`, 5))
    : {id: index + 1, role: 'user', status: 'done', content: longText(`长对话用户 ${index + 1}`, 2), created_at: 1700000000 + index}));
  add(threadRow('tiny-1', 1), [{id: 1, role: 'user', status: 'done', content: '这是一轮不足一屏的极短对话。', created_at: 1700000001}]);
  add(threadRow('away-1', 2), firstRound());
  return {details, sendWaiters: [], questionWaiters: [], sendRequests: 0, questionRequests: 0};
}
// 页面内 scenario 只接收纯 JSON 夹具，避免字符串化后引用 Node 侧函数或变量。
const fixtures = {
  pending: {
    'q-second': pending(),
    'q-reopen': pending('q-reopen', 4, REOPEN_QUESTIONS),
  },
  scenarioOneMessages: scenarioOneMessages(),
};
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function detailResponse(store, id) {
  const detail = store.details.get(id);
  assert.ok(detail, 'mock 缺少会话详情：' + id);
  const version = createHash('sha256').update(id + JSON.stringify(detail.messages)).digest('hex');
  return {...clone(detail), version};
}
function storeThreads(store) {
  return [...store.details.values()].map(detail => clone(detail.thread));
}
function sendResponse(store, id) {
  const detail = store.details.get(id);
  detail.thread = {...detail.thread, running: true, message_count: 4, last_msg_id: 4};
  detail.messages = fourMessages();
  return {thread: clone(detail.thread), user_message: clone(detail.messages[2]), assistant_message: clone(detail.messages[3])};
}
function releaseWaiters(waiters) {
  for (const waiter of waiters.splice(0)) waiter();
}

// 场景运行在页面闭包内，可直接读取应用词法变量（state、follow、detailCache 等）。
async function scenario(fixtures) {
  const one = selector => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pending = (id = 'q-second') => fixtures.pending[id];
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  async function waitFor(probe, label) {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      if (await probe()) return;
      await sleep(20);
    }
    throw Error('等待超时：' + label + '；' + JSON.stringify({active: state.activeThreadId, loading: loadingConversation,
      count: state.messages.length, follow, view: view()}));
  }
  function view() {
    const sc = one('#chatScroll');
    const cards = [...one('#chatStream').children].filter(node => node.matches('[data-msg-id]'));
    const rect = cards.at(-1)?.getBoundingClientRect();
    const sr = sc.getBoundingClientRect();
    return {count: cards.length, scrollTop: sc.scrollTop, bottomGap: sc.scrollHeight - sc.scrollTop - sc.clientHeight,
      lastBottom: rect?.bottom, viewportBottom: sr.bottom, shield: sc.classList.contains('is-positioning'),
      hidden: one('#backBottom').hidden};
  }
  function ownerCard(id) { return one(`#chatStream [data-msg-id="${id}"]`); }
  function pendingCard(id, questionId = 'q-second') {
    return one(`#chatStream [data-msg-id="${id}"] .inline-question-card.is-pending[data-inline-question-id="${questionId}"]`);
  }
  // 已答卡片按渲染器输出的稳定属性归档；.is-answered 是多题步骤条类名，不能代表整张卡片。
  function answeredCard(id, questionId = 'q-second', status = 'answered') {
    return one(`#chatStream [data-msg-id="${id}"] [data-inline-question-kind="answered"][data-inline-question-id="${questionId}"][data-question-status="${status}"]`);
  }
  async function assertAnsweredArchived(label, status = 'answered') {
    const message = state.messages.find(msg => msg.role === 'assistant' && String(msg.id) === '4');
    check(message, label + '缺少第二轮 assistant');
    const tool = (message.tool_events || []).find(item => String(item.id) === 'tool-second');
    check(tool, label + '缺少提问工具 tool-second');
    const resolution = tool.question_resolution;
    check(resolution && String(resolution.question_id) === 'q-second', label + '归档提问标识不正确');
    check(resolution.action === (status === 'skipped' ? 'skip' : 'answer'), label + '归档动作不正确');
    check(tool.status === (status === 'skipped' ? 'cancelled' : 'done'), label + '归档工具终态不正确');
    const answer = resolution.answers?.['q-second'];
    if (status === 'skipped') check(!answer?.selected?.length, label + '跳过归档意外包含选项答案');
    else check(JSON.stringify(answer?.selected) === JSON.stringify(['approve']), label + '提交归档丢失选项答案');
    // 思考框关闭时业务按设计不挂载正文；必须通过真实点击展开后才能验证原位归档 DOM。
    const worklog = ownerCard(4).querySelector('details.codex-worklog');
    check(worklog, label + '缺少第二轮思考框');
    check(!worklog.open, label + '归档后思考框未恢复默认收起');
    const summary = worklog.querySelector('summary');
    check(summary, label + '缺少思考框展开控件');
    try {
      summary.click();
      await waitFor(() => answeredCard(4, 'q-second', status), label + '归档卡片渲染');
      const archived = answeredCard(4, 'q-second', status);
      check(archived.closest('.worklog-step.is-question-tool'), label + '归档卡片未位于提问工具步骤内');
      if (status === 'skipped') check(archived.textContent.includes('已跳过'), label + '跳过归档状态文案不正确');
      else check(archived.textContent.includes('确认方案') && archived.textContent.includes('已选'), label + '提交归档未显示已选答案');
    } finally {
      if (worklog.open) summary.click();
      await frame();
      check(!worklog.open, label + '验证后思考框未重新收起');
    }
  }
  function assertOldThinkingClosed(label) {
    const card = ownerCard(2);
    check(card, label + '缺少第一轮 assistant');
    check(![...card.querySelectorAll('details.codex-worklog')].some(node => node.open), label + '错误展开了第一轮旧思考框');
    check(![...state.traceOpenOverrides.keys()].some(key => key.startsWith(state.activeThreadId + '_2:')), label + '写入了第一轮旧思考覆盖状态');
  }
  async function control(action) {
    const res = await fetch('/fixture/control', {method: 'POST', body: JSON.stringify({action})});
    check(res.ok, 'mock 控制请求失败：' + action);
  }
  async function emit(event) {
    const res = await fetch('/fixture/emit', {method: 'POST', body: JSON.stringify(event)});
    check(res.ok, 'mock WebSocket 事件发送失败：' + event.type);
    await frame();
  }
  async function selectRow(id) {
    if (innerWidth <= 860 && one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false') one('#toggleSidebarBtn').click();
    const row = one(`#threadList [data-tid="${id}"]`);
    check(row && row.getClientRects().length, '侧栏会话不可用：' + id);
    row.click();
    await waitFor(() => state.activeThreadId === id, '选中会话 ' + id);
  }
  async function selectConversation(id, count, label) {
    await selectRow(id);
    await waitFor(() => !loadingConversation && view().count === count && !view().shield, label + '加载');
    await frame();
  }
  async function manualTop(id, label) {
    const sc = one('#chatScroll');
    const card = ownerCard(id);
    check(card, label + '找不到目标消息');
    sc.scrollTop = Math.max(0, sc.scrollTop + card.getBoundingClientRect().top - sc.getBoundingClientRect().top - 12);
    sc.dispatchEvent(new Event('scroll'));
    await sleep(180);
    await frame();
    check(follow === false, label + '手动上滑后 follow 未解除');
    check(view().bottomGap > 100, label + '没有远离底部：' + JSON.stringify(view()));
  }
  async function assertPendingLocated(label, questionId = 'q-second', requireFollow = false) {
    await waitFor(() => {
      const card = pendingCard(4, questionId), sc = one('#chatScroll');
      if (!card || view().shield) return false;
      const rect = card.getBoundingClientRect(), sr = sc.getBoundingClientRect();
      return rect.top >= sr.top - 1 && rect.bottom <= sr.bottom + 1;
    }, label + '待回答卡片精准落位');
    // 精准居中问题卡片本身可能故意远离底部；只有调用方明确要求贴底时才检查跟随。
    if (requireFollow) await waitFor(() => follow === true, label + '底部附近保持跟随');
    assertOldThinkingClosed(label);
    check(pendingCard(2, questionId) === null, label + '新问题误挂到第一轮 assistant id=2');
    check(pendingCard(4, questionId), label + '第二轮缺少待回答卡片');
  }
  async function assertBottom(count, label) {
    await waitFor(async () => {
      await frame();
      const value = view();
      return value.count === count && value.bottomGap <= 4 && value.lastBottom <= value.viewportBottom + 1 && !value.shield;
    }, label + '精准贴底');
  }
  // 可见帧守卫：只在卡片真正显影时采样，定位护盾期和不足一屏内容不参与判定。
  function visibleGuard(label) {
    const violations = [];
    let running = true;
    const inspect = () => {
      if (!running || state.activeThreadId !== label.id) return;
      const sc = one('#chatScroll'), card = ownerCard(1);
      if (!sc || !card || sc.classList.contains('is-positioning') || sc.scrollHeight <= sc.clientHeight + 100) return;
      const style = getComputedStyle(card);
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return;
      if (card.getBoundingClientRect().bottom > sc.getBoundingClientRect().top + 2) {
        violations.push({scrollTop: sc.scrollTop, count: view().count});
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(one('#chatStream'), {childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style']});
    let raf = requestAnimationFrame(function loop() { if (!running) return; inspect(); raf = requestAnimationFrame(loop); });
    return {stop() { running = false; cancelAnimationFrame(raf); observer.disconnect(); return violations; }};
  }
  function staleGuard(id) {
    const samples = [];
    let running = true;
    const inspect = () => {
      if (!running || state.activeThreadId !== id) return;
      const cards = [...one('#chatStream').querySelectorAll('[data-msg-id]')];
      if (cards.length === 2) samples.push({count: cards.length, first: cards[0].textContent.slice(0, 40)});
    };
    const observer = new MutationObserver(inspect);
    observer.observe(one('#chatStream'), {childList: true, subtree: true, characterData: true});
    let raf = requestAnimationFrame(function loop() { if (!running) return; inspect(); raf = requestAnimationFrame(loop); });
    return {stop() { running = false; cancelAnimationFrame(raf); observer.disconnect(); return samples; }};
  }
  async function sendNewQuestion(id, text) {
    const input = one('#promptInput');
    input.value = text;
    input.dispatchEvent(new Event('input', {bubbles: true}));
    check(!one('#sendBtn').disabled && !one('#sendBtn').hidden, '发送按钮不可用：' + id);
    one('#sendBtn').click();
    await waitFor(() => state.messages.some(msg => msg.role === 'user' && String(msg.content).includes(text)), '乐观用户消息上屏');
  }

  await waitFor(() => typeof state !== 'undefined' && state.threads.length === 9 && one('#threadList [data-tid="race-2"]')
    && state.eventsWs?.readyState === WebSocket.OPEN, '初始化完整会话列表与事件连接');

  // 场景 1：新轮问题先于新消息到达，显式 message_id=4 不得回退挂到旧 assistant id=2。
  await selectConversation('race-2', 2, '场景 1 第一轮');
  await manualTop(1, '场景 1 阅读第一问');
  const beforeQuestion = view().scrollTop;
  await emit({type: 'turn_question', thread_id: 'race-2', awaiting_input: true, pending_question: pending(),
    message_id: 4, thread: {...state.threads.find(row => row.id === 'race-2'), awaiting_input: true, pending_question: pending()}});
  check(pendingCard(2) === null && !one('#chatStream [data-msg-id="2"] .inline-question-card.is-pending'), '场景 1 新问题错挂旧第一问');
  check(Math.abs(view().scrollTop - beforeQuestion) <= 3, '场景 1 问题事件把视口拉回第一轮：' + JSON.stringify(view()));
  assertOldThinkingClosed('场景 1 新消息到达前');
  check(!detailCache.has('/api/threads/race-2'), '场景 1 提问事件未淘汰旧详情缓存');
  // 提问归属尚未到达时应用会静默回补详情；先等该请求收尾，再发送新轮快照，避免旧响应覆盖新状态。
  await waitFor(() => selection === null, '场景 1 提问后的详情回补完成');
  scrollBottom(true);
  await sleep(80);
  check(follow === true, '场景 1 主动回底后跟随未恢复');
  await emit({type: 'snapshot', thread_id: 'race-2', thread: {...state.activeThread, running: true,
    awaiting_input: true, pending_question: pending(), pending_question_count: 1},
    messages: fixtures.scenarioOneMessages, compact_events: [], version: 'b'.repeat(64)});
  await waitFor(() => view().count === 4 && pendingCard(4), '场景 1 新消息与问题卡片到达');
  await assertPendingLocated('场景 1 新消息到达后');
  // 短尾部夹具贴底后问题卡片仍在视口内；随后流式更新必须继续保持跟随。
  scrollBottom(true);
  await sleep(80);
  await assertPendingLocated('场景 1 贴底后精准可见', 'q-second', true);
  check(view().bottomGap < 180, '场景 1 卡片未在底部附近保持跟随：' + JSON.stringify(view()));
  const nearBottomCard = pendingCard(4).getBoundingClientRect(), nearBottomViewport = one('#chatScroll').getBoundingClientRect();
  check(nearBottomCard.top >= nearBottomViewport.top - 1 && nearBottomCard.bottom <= nearBottomViewport.bottom + 1,
    '场景 1 贴底后问题卡片不在视口内');
  await emit({type: 'turn_update', thread_id: 'race-2', message_id: 4, content: '本轮回复完成。'});
  await sleep(100);
  check(follow === true && view().bottomGap < 180, '场景 1 后续流式更新误关跟随：' + JSON.stringify(view()));

  // 场景 2：打开已有历史提问的两轮对话，首次显影必须直接落在第二轮待回答卡片。
  await control('reset');
  await selectRow('away-1');
  await waitFor(() => !loadingConversation, '场景 2 离开目标会话');
  const openGuard = visibleGuard({id: 'open-pending-2'});
  let openFrames = [];
  try { await selectConversation('open-pending-2', 4, '场景 2 打开两轮待回答'); await assertPendingLocated('场景 2 首帧'); }
  finally { openFrames = openGuard.stop(); }
  check(!openFrames.length, '场景 2 可见帧停在第一问：' + JSON.stringify(openFrames.slice(0, 3)));
  // 同步 instant 定位不得留下冻结窗口：紧随其后的键盘/脚本上滑必须立即释放 follow。
  check(programmaticScrollUntil === 0, '场景 2 同步问题定位残留程序滚动窗口');
  const instantSc = one('#chatScroll'), instantTop = instantSc.scrollTop;
  one('#promptInput').blur();
  window.dispatchEvent(new KeyboardEvent('keydown', {key: 'PageUp', bubbles: true}));
  instantSc.scrollTop = Math.max(0, instantTop - 700);
  instantSc.dispatchEvent(new Event('scroll'));
  await frame();
  check(programmaticScrollUntil === 0 && follow === false, '场景 2 同步定位后键盘上滑被程序滚动窗口吞掉');
  // 提交回答：HTTP 未返回时就应淘汰缓存，返回后恢复 follow。
  await manualTop(1, '场景 2 提交前阅读历史');
  const card = pendingCard(4);
  check(card, '场景 2 待回答卡片消失');
  card.querySelector('button.iq-option')?.click();
  card.querySelector('[data-action="submit"]')?.click();
  await waitFor(() => !detailCache.has('/api/threads/open-pending-2'), '场景 2 提交立即淘汰缓存');
  check(state.activeThread.pending_question, '场景 2 HTTP 返回前不应提前清除待回答状态');
  await control('release-question');
  await waitFor(() => state.activeThread.pending_question === null, '场景 2 HTTP 返回后清除待回答状态');
  await waitFor(() => follow === true && state.messages.find(msg => String(msg.id) === '4')?.tool_events?.[0]?.question_resolution,
    '场景 2 提交后归档并恢复跟随');
  await assertAnsweredArchived('场景 2 提交归档');
  await assertBottom(4, '场景 2 提交回执贴底');

  // 补充验证本单 onSkip 修正：跳过也必须在请求前失效缓存，并在返回后恢复跟随。
  await control('reset');
  await selectConversation('skip-2', 4, '补充 跳过问题');
  await assertPendingLocated('补充 跳过问题首帧');
  await manualTop(1, '补充 跳过前上滑');
  pendingCard(4).querySelector('[data-action="skip"]').click();
  await waitFor(() => !detailCache.has('/api/threads/skip-2'), '补充 跳过立即淘汰缓存');
  await control('release-question');
  await waitFor(() => follow === true && state.messages.find(msg => String(msg.id) === '4')?.tool_events?.[0]?.question_resolution,
    '补充 跳过恢复跟随');
  await assertAnsweredArchived('补充 跳过归档', 'skipped');
  await assertBottom(4, '补充 跳过回执贴底');

  // 场景 3：乐观发送后立即失效旧一轮详情，切走再点回不得先画两条旧消息。
  await control('reset');
  await selectConversation('send-away-2', 2, '场景 3 旧一轮');
  check(detailCache.has('/api/threads/send-away-2'), '场景 3 未建立旧一轮缓存');
  await sendNewQuestion('send-away-2', '场景三发送的新问题');
  check(!detailCache.has('/api/threads/send-away-2'), '场景 3 发送后旧缓存未立即淘汰');
  await selectRow('away-1');
  await waitFor(() => !loadingConversation, '场景 3 切走');
  const oldGuard = staleGuard('send-away-2');
  let oldFrames = [];
  try {
    await selectRow('send-away-2');
    await control('release-send');
    await waitFor(() => !loadingConversation && view().count === 4, '场景 3 网络四条消息返回');
    await assertBottom(4, '场景 3 一次精准贴底');
  } finally { oldFrames = oldGuard.stop(); }
  check(!oldFrames.length, '场景 3 先渲染了两条消息旧快照：' + JSON.stringify(oldFrames.slice(0, 3)));

  // 场景 4：当前已打开会话再次点击、任务完成弹窗查看，都应主动定位问题而非无反应。
  await control('reset');
  await selectConversation('reopen-pending-2', 4, '场景 4 待回答会话');
  await assertPendingLocated('场景 4 初次打开', 'q-reopen');
  await manualTop(1, '场景 4 阅读第一问');
  await selectRow('reopen-pending-2');
  await assertPendingLocated('场景 4 点击当前会话', 'q-reopen');
  await manualTop(1, '场景 4 再次阅读第一问');
  check(showTaskCard({scope: 'cloud', id: 'reopen-pending-2', title: '任务完成', kind: 'done', label: '任务已完成', summary: '点击查看', duration: 100}), '场景 4 任务弹窗未创建');
  const popup = [...document.querySelectorAll('#taskPopupStack .task-popup')].find(node => node.textContent.includes('任务完成'));
  check(popup, '场景 4 找不到任务完成弹窗');
  popup.querySelector('.task-popup-view').click();
  await assertPendingLocated('场景 4 任务弹窗查看', 'q-reopen');

  // 场景 5：先触发真实异步 smooth 回底，等待回执期间 wheel 与手动上滑必须清程序滚动窗口，回执不得拉回用户。
  await control('reset');
  await selectConversation('send-wait-2', 2, '场景 5 等待回执');
  await sendNewQuestion('send-wait-2', '场景五等待回执的新问题');
  // 乐观发送会先触发 smooth 回底；待其结束再手动上滑，避免测试自身与程序滚动竞争。
  await waitFor(() => performance.now() >= programmaticScrollUntil && view().bottomGap <= 4, '场景 5 乐观发送回底稳定');
  const sc = one('#chatScroll');
  sc.scrollTop = Math.max(0, sc.scrollTop - 700);
  sc.dispatchEvent(new Event('scroll'));
  await waitFor(() => follow === false && !one('#backBottom').hidden, '场景 5 上滑后显示回底按钮');
  one('#backBottom').click();
  await waitFor(() => follow === true && programmaticScrollUntil > (typeof performance !== 'undefined' ? performance.now() : Date.now()), '场景 5 存在真实 smooth 程序滚动窗口');
  sc.dispatchEvent(new WheelEvent('wheel', {deltaY: -320, bubbles: true, cancelable: true}));
  const targetUp = 180;
  sc.scrollTop = targetUp;
  sc.dispatchEvent(new Event('scroll'));
  await sleep(60);
  check(programmaticScrollUntil === 0, '场景 5 wheel 后程序滚动窗口未立即清除');
  check(follow === false, '场景 5 手动上滑后 follow 未变为 false');
  await sleep(160);
  const userPosition = view().scrollTop;
  check(view().bottomGap >= 500 && Math.abs(userPosition - targetUp) <= 4,
    '场景 5 未真正停留在用户上滑位置：' + JSON.stringify({...view(), targetUp}));
  await control('release-send');
  await waitFor(() => !sending && state.messages.some(msg => msg.id === 4), '场景 5 发送回执与第四条消息');
  await sleep(450);
  check(follow === false, '场景 5 HTTP 回执强行恢复 follow');
  check(Math.abs(view().scrollTop - userPosition) <= 3, '场景 5 HTTP 回执把用户拽回底部：' + JSON.stringify(view()));

  // 场景 6：十六条同步渲染零顶部闪现；极短对话正常显影、护盾解除。
  await control('reset');
  const longGuard = visibleGuard({id: 'long-16'});
  let longFrames = [];
  try { await selectConversation('long-16', 16, '场景 6 十六条同步渲染'); await assertBottom(16, '场景 6 十六条贴底'); }
  finally { longFrames = longGuard.stop(); }
  check(!longFrames.length, '场景 6 十六条消息出现顶部闪现：' + JSON.stringify(longFrames.slice(0, 3)));
  await selectConversation('tiny-1', 1, '场景 6 极短对话');
  await waitFor(() => !view().shield && !one('#mainStage').classList.contains('is-empty'), '场景 6 极短对话护盾解除');
  check(one('#chatStream [data-msg-id="1"]')?.getClientRects().length, '场景 6 极短对话未正常显示');
  check(view().bottomGap <= 4, '场景 6 极短对话异常滚动：' + JSON.stringify(view()));

  // 场景 7：子代理心跳期间用户上滑阅读，具名历史消息锚点与 follow=false 均须保持。
  await control('reset');
  await selectConversation('send-wait-2', 2, '场景 7 子代理心跳阅读态');
  await sendNewQuestion('send-wait-2', '场景七子代理心跳的新问题');
  await control('release-send');
  await waitFor(() => !sending && state.messages.some(msg => msg.id === 4), '场景 7 流式消息到达');
  await manualTop(1, '场景 7 上滑阅读历史');
  const heartbeatAnchor = () => {
    const sc = one('#chatScroll'), card = ownerCard(1);
    return {scrollTop: sc.scrollTop, anchorTop: card.getBoundingClientRect().top, bottomGap: sc.scrollHeight - sc.scrollTop - sc.clientHeight};
  };
  const beforeSubagentHeartbeat = heartbeatAnchor();
  const subagentHeartbeatSamples = [];
  for (let i = 1; i <= 3; i++) {
    await emit({type: 'turn_heartbeat', thread_id: 'send-wait-2', message_id: 4,
      subagent_runs: [{id: 'sa-read-anchor', status: 'running', harness: 'codex', harness_name: 'Codex', model: 'fixture-model',
        task: '心跳期间保持阅读锚点', task_preview: '心跳期间保持阅读锚点', tool_count: i, duration_ms: 2000 + i * 500,
        activity_kind: 'tool', activity_text: '正在执行心跳 ' + i}]});
    await waitFor(() => ownerCard(4).querySelector('.subagent-activity-text')?.textContent.includes('心跳 ' + i),
      '场景 7 子代理心跳 ' + i);
    await sleep(60);
    subagentHeartbeatSamples.push(heartbeatAnchor());
  }
  check(subagentHeartbeatSamples.every(sample => sample.scrollTop >= beforeSubagentHeartbeat.scrollTop - 1),
    '场景 7 子代理心跳导致 scrollTop 自动递减：' + JSON.stringify({beforeSubagentHeartbeat, subagentHeartbeatSamples}));
  check(subagentHeartbeatSamples.every(sample => Math.abs(sample.anchorTop - beforeSubagentHeartbeat.anchorTop) <= 1),
    '场景 7 子代理心跳导致历史锚点跳动：' + JSON.stringify({beforeSubagentHeartbeat, subagentHeartbeatSamples}));
  check(follow === false && subagentHeartbeatSamples.every(sample => sample.bottomGap > 100),
    '场景 7 子代理心跳把用户拉回底部：' + JSON.stringify(subagentHeartbeatSamples));

  // 四个视口共用的红线：无控制台错误、无横向溢出；手机输入字号不得触发自动放大。
  const errors = window.__threadOpenConsoleErrors || [];
  check(!errors.length, '控制台错误：' + JSON.stringify(errors.slice(0, 5)));
  check(document.documentElement.scrollWidth <= innerWidth, '横向溢出：' + document.documentElement.scrollWidth + ' > ' + innerWidth);
  if (innerWidth <= 390) check(parseFloat(getComputedStyle(one('#promptInput')).fontSize) >= 16, '手机输入框字号小于 16px');
  return '通过';
}

function instrumentBundle(bundle, fixtures) {
  // 只替换最后一次顶层初始化调用；不用易碎的 split 数量假设，也不误伤模块内部 init。
  const anchor = '\n  init();';
  const index = bundle.lastIndexOf(anchor);
  assert.ok(index >= 0, '前端 bundle 未找到顶层 init(); 入口');
  const tail = bundle.slice(index + anchor.length);
  const replacement = '\n  init().then(() => (' + scenario.toString() + ')(' + JSON.stringify(fixtures) + '))' +
    ".then(() => window.__threadOpenUiReport('通过'), error => window.__threadOpenUiReport(error.stack || String(error)));";
  return bundle.slice(0, index) + replacement + tail;
}

// 向真实 WebSocket 客户端发送一个未屏蔽文本帧，保持与后端事件广播相同的入口。
function wsText(socket, text) {
  const payload = Buffer.from(text);
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length <= 65535) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  socket.write(Buffer.concat([header, payload]));
}

async function verify(viewport) {
  const store = makeStore();
  const sockets = new Set();
  const eventsSockets = new Set();
  const threadSockets = new Map();
  const result = Promise.withResolvers();
  let detailDelay = 0;
  const bundle = process.env.USE_SRC_BUNDLE === '1'
    ? "(() => {\n  'use strict';\n" + modules.map(name => read('src/' + name)).join('') + '})();\n'
    : read('app.js');
  const script = instrumentBundle(bundle, fixtures);
  const page = read('index.html').replace('<head>', `<head><script>
    window.__threadOpenUiReport = text => fetch('/fixture/result', {method:'POST', body:text});
    window.__threadOpenConsoleErrors = [];
    const originalError = console.error.bind(console);
    console.error = (...args) => { window.__threadOpenConsoleErrors.push(args.map(value => String(value)).join(' ')); originalError(...args); };
    addEventListener('error', event => { if (event.message) window.__threadOpenUiReport(event.message); });
    addEventListener('unhandledrejection', event => window.__threadOpenUiReport(String(event.reason && event.reason.stack || event.reason)));
  </script>`);
  const types = {'.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8'};
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        if (body === '通过') result.resolve();
        else result.reject(Error(body));
        return;
      }
      if (pathname === '/fixture/control') {
        const {action} = JSON.parse(body);
        if (action === 'reset') Object.assign(store, makeStore(), {
          sendRequests: store.sendRequests, questionRequests: store.questionRequests,
        });
        else if (action === 'release-send') releaseWaiters(store.sendWaiters);
        else if (action === 'release-question') releaseWaiters(store.questionWaiters);
        else throw Error('未知 mock 控制动作：' + action);
        return json({ok: true});
      }
      if (pathname === '/fixture/emit') {
        const event = JSON.parse(body);
        // 提问、快照及流式更新均走会话专属连接；其他通用事件才走全局连接。
        const targets = ['turn_question', 'snapshot', 'turn_update', 'turn_heartbeat'].includes(event.type)
          ? [threadSockets.get(event.thread_id)].filter(Boolean)
          : [...eventsSockets];
        if (!targets.length) throw Error('事件无可用的 WebSocket 连接：' + event.type + '/' + event.thread_id);
        for (const socket of targets) wsText(socket, JSON.stringify(event));
        return json({ok: true, sockets: targets.length});
      }
      if (pathname === '/api/auth/status') return json({unlocked: true, authenticated: true, auth_enabled: false});
      if (pathname === '/api/bootstrap') return json({threads: storeThreads(store), pcSessions: [], workspaces: [{path: '/test/thread-open', name: '滚动回归'}],
        exits: [], engine_accounts: {}, context_windows: {}, engines: [{id: 'agy', name: 'AGY', logged_in: true, preset_models: []}]});
      if (pathname === '/api/ui-prefs') return json({ui_prefs: {}});
      if (pathname === '/api/pc/sessions') return json({sessions: [], hosts: []});
      const sendMatch = pathname.match(/^\/api\/threads\/([^/]+)\/send$/);
      if (sendMatch && req.method === 'POST') {
        store.sendRequests++;
        const id = sendMatch[1];
        JSON.parse(body);
        await new Promise(resolve => store.sendWaiters.push(resolve));
        return json(sendResponse(store, id));
      }
      const questionMatch = pathname.match(/^\/api\/threads\/([^/]+)\/question-response$/);
      if (questionMatch && req.method === 'POST') {
        store.questionRequests++;
        const id = questionMatch[1];
        const payload = JSON.parse(body);
        await new Promise(resolve => store.questionWaiters.push(resolve));
        const detail = store.details.get(id);
        const tool = detail.messages[3].tool_events[0];
        detail.thread = {...detail.thread, awaiting_input: false, pending_question: null, pending_question_count: 0, running: true};
        tool.question_resolution = {question_id: payload.question_id || 'q-second', action: payload.action || 'submit',
          questions: JSON.parse(tool.input).questions, answers: payload.answers || {}, answered_at: Date.now() / 1000};
        tool.status = payload.action === 'skip' ? 'cancelled' : 'done';
        return json({summary: payload.action === 'skip' ? '已跳过提问' : '已提交回答', mode: 'continue'});
      }
      const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
      if (threadMatch) {
        if (detailDelay) await new Promise(resolve => setTimeout(resolve, detailDelay));
        return json(detailResponse(store, threadMatch[1]));
      }
      if (pathname === '/favicon.ico') return res.writeHead(204).end();
      if (pathname.startsWith('/api/')) return json({});
      if (pathname === '/') return res.writeHead(200, {'Content-Type': 'text/html'}).end(
        `<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:${viewport[0]}px;height:${viewport[1]}px"></iframe></body>`);
      if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type': types['.html']}).end(page);
      if (pathname === '/static/app.js') return res.writeHead(200, {'Content-Type': types['.js']}).end(script);
      const file = path.resolve(staticDir, '.' + pathname.slice('/static'.length));
      if (!pathname.startsWith('/static/') || !file.startsWith(staticDir + path.sep) || !fs.statSync(file, {throwIfNoEntry: false})?.isFile())
        return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'}).end(await fs.promises.readFile(file));
    } catch (error) {
      result.reject(error);
      res.destroy();
    }
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    if (req.url.startsWith('/ws/events')) eventsSockets.add(socket);
    const threadMatch = req.url.match(/^\/ws\/threads\/([^/?]+)/);
    const threadId = threadMatch ? decodeURIComponent(threadMatch[1]) : null;
    if (threadId) threadSockets.set(threadId, socket);
    socket.on('error', () => socket.destroy()).on('close', () => {
      sockets.delete(socket);
      eventsSockets.delete(socket);
      if (threadId && threadSockets.get(threadId) === socket) threadSockets.delete(threadId);
    });
  });

  let profile, browser, exited, timer;
  try {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-thread-open-ui-'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
    browser = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--window-size=1500,1250', '--user-data-dir=' + profile,
      'http://127.0.0.1:' + server.address().port], {stdio: 'ignore', detached: process.platform !== 'win32'});
    exited = new Promise(resolve => browser.once('close', code => { result.reject(Error('浏览器提前退出：' + code)); resolve(); }));
    browser.once('error', result.reject);
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 90000);
    // 模拟慢网络，给“不得先渲染旧快照”的逐帧守卫留出完整观察窗口。
    detailDelay = 120;
    await result.promise;
    assert.ok(store.sendRequests >= 2, '发送 HTTP 回执场景未执行');
    assert.ok(store.questionRequests >= 2, '提交与跳过 HTTP 回执场景未执行');
    console.log(viewport.join('×') + ' 七场景、提交/跳过缓存失效及滚动跟随通过');
  } finally {
    const cleanupErrors = [];
    const cleanup = async (label, action) => {
      try { await action(); } catch (error) { cleanupErrors.push(new Error(label + '：' + (error.stack || error), {cause: error})); }
    };
    await cleanup('清除测试超时定时器', () => { clearTimeout(timer); });
    await cleanup('释放发送等待器', () => releaseWaiters(store.sendWaiters));
    await cleanup('释放提问等待器', () => releaseWaiters(store.questionWaiters));
    await cleanup('关闭 Chromium 进程组', async () => {
      if (!browser || browser.exitCode !== null || browser.signalCode !== null) return;
      const signal = process.platform === 'win32' ? browser.pid : -browser.pid;
      try { process.kill(signal, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await Promise.race([exited, sleep(3000)]);
      if (browser.exitCode === null && browser.signalCode === null) {
        try { process.kill(signal, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        await Promise.race([exited, sleep(1000)]);
      }
      await exited;
    });
    await cleanup('关闭 WebSocket 连接', () => { for (const socket of sockets) socket.destroy(); });
    await cleanup('关闭 HTTP server', async () => {
      server.closeAllConnections();
      if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    });
    await cleanup('删除临时目录', () => fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}));
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, '测试资源清理失败');
  }
}

(async () => {
  for (const viewport of [[1440, 900], [1024, 768], [820, 1180], [390, 844]]) await verify(viewport);
})().catch(error => { console.error(error); process.exitCode = 1; });
