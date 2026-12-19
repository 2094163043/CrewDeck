'use strict';
// 文件胶囊/子代理卡片闪烁与提问卡片定位跳动专项回归：
// 直接拼接 static/src/*.js 真源并替换 init() 注入场景，不依赖重建 static/app.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {FRONTEND_MODULES} = require('../scripts/build_app_js.mjs');

const root = path.resolve(__dirname, '../static');
const srcDir = path.join(root, 'src');
const source20 = fs.readFileSync(path.join(srcDir, '20_messages_modes.js'), 'utf8');
const source88 = fs.readFileSync(path.join(srcDir, '88_motion_craft.js'), 'utf8');
const source90 = fs.readFileSync(path.join(srcDir, '90_events_init.js'), 'utf8');
const appCss = fs.readFileSync(path.join(root, 'app.css'), 'utf8');

// 静态契约：文件胶囊单一动画 owner、CSS 互斥兜底、compact 原位隐藏、提问真实内容底边定位、抽屉计时槽位。
const cardInLine = source20.split('\n').find(line => line.includes('markMotionNodes(root,') && line.includes("'mc-card-in'"));
assert.ok(cardInLine, '未找到 mc-card-in 标记入口');
assert.ok(!cardInLine.includes('.md-file-chip'), 'mc-card-in 选择器不得再包含 .md-file-chip');
assert.ok(cardInLine.includes('.tool-step > summary') && cardInLine.includes('.history-source'), 'mc-card-in 应保留工具摘要与引用来源');
assert.ok(source20.includes('motionSeenSubagentKeys'), '缺少子代理卡片跨重绘去重集合');
assert.ok(source20.includes('compact.hidden = true'), 'compact feed 应改为隐藏复用而非 remove 销毁');
const markChipStart = source88.indexOf('const markChip = (el) => {');
const markChipBody = source88.slice(markChipStart, source88.indexOf('const mark = (node)', markChipStart));
assert.ok(markChipStart >= 0 && markChipBody.indexOf('seenChips.add(el)') >= 0, 'markChip 应先记录已见节点');
assert.ok(markChipBody.indexOf('seenChips.add(el)') < markChipBody.indexOf("classList.contains('mc-card-in')"), 'markChip 互斥守卫应位于动画写入前');
assert.ok(markChipBody.includes("classList.contains('mc-card-in')") && markChipBody.includes("classList.contains('mc-stream-in')") && markChipBody.includes("classList.contains('mc-step-check')"), 'markChip 缺少入场类互斥守卫');
assert.ok(appCss.includes('.mc-card-in:not(.mc-chip-pop)') && appCss.includes('.mc-chip-pop:not(.mc-card-in)'), 'CSS 缺少双动画互斥兜底');
assert.ok(source90.includes('data-subagent-live-duration') && source90.includes('subagentBodyStructuralSignature') && source90.includes('updateSubagentLiveDurationSlots'), '抽屉缺少稳定耗时槽位或结构签名');
assert.ok(source90.indexOf('updateSubagentLiveDurationSlots(body,html)') < source90.indexOf('const next=body.cloneNode(false)'), '纯耗时刷新快路径应在整面板 morph 之前');
assert.ok(source20.includes('effectiveChatMaxScrollTop(scroller)') && source20.includes('effectiveChatContentBottomGap(scroller)'), '提问定位缺少真实内容滚动边界或底边间隙计算');
assert.ok(!source20.includes('chat-turn-spacer') && !source20.includes('turnAnchorState') && !source20.includes('chatTurnSpacerPx'), '消息流不应再依赖新回合动态留白');
assert.ok(source20.includes('.inline-question-card.is-pending') && source20.includes('noteInlineQuestionInteraction'), '缺少待回答卡片交互滚动保护');

const frontendSource = "(() => {\n  'use strict';\n" + FRONTEND_MODULES
  .map(name => fs.readFileSync(path.join(srcDir, name), 'utf8')).join('') + '})();\n';

async function scenario() {
  const check = (test, label) => { if (!test) throw Error(label); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const chat = $('chatStream');

  // 1. 文件胶囊单一动画 owner + 子代理卡片按稳定逻辑键跨节点去重。
  initMotionCraft();
  await wait(140);
  check(window.TailMotion?.__motionCraftReady, '动效底座未初始化');
  chat.innerHTML = '';
  const article = document.createElement('article');
  article.className = 'turn-assistant';
  article.dataset.msgId = '900';
  article.innerHTML = '<button type="button" class="md-file-chip" data-copy-path="a.txt">a.txt</button>'
    + '<button type="button" class="subagent-card" data-subagent-id="sa-one">one</button>';
  chat.append(article);
  await wait(30);
  const chip = article.querySelector('.md-file-chip');
  markStreamingMotion(article);
  check(!chip.classList.contains('mc-card-in'), '文件胶囊不得再被 mc-card-in 标记');
  const cardOne = article.querySelector('.subagent-card[data-subagent-id="sa-one"]');
  check(cardOne.classList.contains('mc-card-in'), '新子代理卡片首次出现应播放 mc-card-in');
  // 模拟 worklog 重建替换成同逻辑键的新节点：绝不允许重复播放 mc-card-in。
  const replacement = cardOne.cloneNode(true);
  replacement.classList.remove('mc-card-in');
  cardOne.replaceWith(replacement);
  markStreamingMotion(article);
  check(!replacement.classList.contains('mc-card-in'), '同一子代理卡片节点替换后不得重复播放 mc-card-in');
  const cardTwo = document.createElement('button');
  cardTwo.type = 'button';
  cardTwo.className = 'subagent-card';
  cardTwo.dataset.subagentId = 'sa-two';
  article.append(cardTwo);
  markStreamingMotion(article);
  check(cardTwo.classList.contains('mc-card-in'), '同一消息新增子代理卡片应播放入场动画');
  // markChip 互斥守卫：已有任一入场类时直接跳过，普通胶囊仍只播一次 mc-chip-pop。
  const mutexHost = document.createElement('div');
  document.body.append(mutexHost);
  for (const cls of ['mc-card-in', 'mc-stream-in', 'mc-step-check']) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `md-file-chip ${cls}`;
    el.textContent = cls;
    mutexHost.append(el);
    await wait(30);
    check(!el.classList.contains('mc-chip-pop'), '已有入场类时 markChip 必须跳过：' + cls);
  }
  const plainChip = document.createElement('button');
  plainChip.type = 'button';
  plainChip.className = 'md-file-chip';
  plainChip.textContent = 'plain';
  mutexHost.append(plainChip);
  await wait(30);
  check(plainChip.classList.contains('mc-chip-pop'), '普通文件胶囊应由 markChip 添加 mc-chip-pop');
  check(!plainChip.classList.contains('mc-card-in'), '文件胶囊不得同时叠加 mc-card-in');
  await wait(450);
  check(!plainChip.classList.contains('mc-chip-pop'), 'mc-chip-pop 动画类应自动清理');

  // 2. 子代理运行/待回答期间 compact feed 原位隐藏复用，不销毁重建也不产生重复兄弟节点。
  state.uiPrefs.thinking_display = 'compact';
  state.activeThreadId = 'thread';
  state.exits = [];
  const compactMsg = {
    id: 701, role: 'assistant', engine: 'codex', status: 'streaming', content: '', thinking: '思考内容',
    tool_events: [], subagent_runs: [{id: 'sa-compact', status: 'running', harness: 'codex', harness_name: 'Codex',
      model: '测试模型', task: '检查接口', task_preview: '检查接口', tool_count: 1, duration_ms: 1000}],
  };
  state.messages = [compactMsg];
  cards.clear();
  chat.innerHTML = '';
  updateCard(compactMsg, 0);
  let feeds = [...chat.querySelectorAll('.worklog-compact-feed')];
  check(feeds.length === 1, '紧凑模式运行中应保留唯一 compact feed');
  const feedNode = feeds[0];
  check(feedNode.hidden === true, '子代理运行期间 compact feed 应隐藏而不是移除');
  compactMsg.thinking += '继续思考';
  updateCard(compactMsg, 0);
  feeds = [...chat.querySelectorAll('.worklog-compact-feed')];
  check(feeds.length === 1 && feeds[0] === feedNode, '思考增长后 compact feed 节点应原地复用');
  check(feedNode.hidden === true, '子代理仍运行时 compact feed 保持隐藏');
  compactMsg.subagent_runs[0].status = 'done';
  updateCard(compactMsg, 0);
  feeds = [...chat.querySelectorAll('.worklog-compact-feed')];
  check(feeds.length === 1 && feeds[0] === feedNode, '子代理结束后 compact feed 节点应原地复用');
  check(feedNode.hidden === false, '条件解除后 compact feed 应取消隐藏');

  // 3. 子代理抽屉轮询：纯耗时变化只原位更新计时槽位，不 morph、不重复 enhanceRichContent。
  const run = {
    id: 'sa-detail', parent_run_id: '', depth: 1, status: 'running', harness: 'codex', harness_name: 'Codex',
    model: '测试模型', effort: 'high', permission_mode: 'plan', exit_id: '测试出口', tool_count: 2,
    duration_ms: 1250, child_count: 0, task: '检查接口', task_preview: '检查接口',
  };
  subagentView = {id: 'sa-detail', indexes: new Map(), sectionPrefs: new Map()};
  const body = $('subagentBody');
  const originalEnhance = enhanceRichContent;
  let enhanceCount = 0;
  enhanceRichContent = node => { enhanceCount += 1; return originalEnhance(node); };
  try {
    paintSubagentBody(run, true);
    const slot = body.querySelector('[data-subagent-live-duration]');
    check(slot && slot.textContent.includes('1.3'), '抽屉耗时槽位缺失或初始值错误：' + slot?.textContent);
    const meta = body.querySelector('.subagent-meta');
    const taskSection = body.querySelector('[data-run-section="task"]');
    const enhanceAfterFirst = enhanceCount;
    slot.__marker = 'keep';
    const durationBefore = slot.textContent;
    paintSubagentBody({...run, duration_ms: 2250}, false);
    check(body.querySelector('.subagent-meta') === meta, '纯耗时刷新不得重建 .subagent-meta');
    check(body.querySelector('[data-run-section="task"]') === taskSection, '纯耗时刷新不得重建任务区');
    const slotAfter = body.querySelector('[data-subagent-live-duration]');
    check(slotAfter === slot && slotAfter.__marker === 'keep', '纯耗时刷新应原位复用计时槽位');
    check(slotAfter.textContent !== durationBefore && slotAfter.textContent.includes('2.3'), '纯耗时刷新未更新耗时文本：' + slotAfter.textContent);
    check(enhanceCount === enhanceAfterFirst, '纯耗时刷新不得重复调用 enhanceRichContent');
    paintSubagentBody({...run, duration_ms: 2250, tool_count: 3}, false);
    check(enhanceCount === enhanceAfterFirst + 1, '结构变化时才应重新增强富文本');
    check(body.querySelector('.subagent-meta') === meta, '结构变化应继续复用元信息节点');
  } finally {
    enhanceRichContent = originalEnhance;
  }

  // 4. 提问卡片按真实内容底边定位，远离底部时不误开 follow，交互期间视口不被流式增长拽走。
  const sc = $('chatScroll');
  sc.style.cssText = 'height:500px !important;max-height:500px !important;overflow-y:auto !important;display:block !important;position:relative !important;visibility:visible !important';
  chat.style.cssText = 'height:auto !important;display:block !important;position:relative !important';
  chat.innerHTML = '';
  const filler = document.createElement('div');
  filler.style.height = '1000px';
  chat.append(filler);
  const questionCard = document.createElement('section');
  questionCard.className = 'inline-question-card is-pending';
  questionCard.dataset.inlineQuestionId = 'q-scroll';
  questionCard.style.cssText = 'height:100px;box-sizing:border-box;padding:8px';
  questionCard.innerHTML = '<button type="button" class="iq-option">选项A</button><textarea class="iq-editor"></textarea>';
  chat.append(questionCard);
  const tail = document.createElement('div');
  tail.style.height = '1200px';
  chat.append(tail);
  bindReadingKeeper();
  sc.scrollTop = 0;
  inlineQuestionInteractionUntil = 0;
  follow = true;
  const rawMaxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
  check(rawMaxTop > 1000, '提问卡片滚动夹具未形成足够内容高度');
  const located = scrollInlineQuestionCardIntoView(questionCard, false, {instant: true});
  check(located === true, '提问卡片定位函数返回失败');
  check(sc.scrollTop >= 0 && sc.scrollTop <= rawMaxTop + 2, '提问卡片定位越出真实内容滚动边界：' + JSON.stringify({top: sc.scrollTop, rawMaxTop}));
  check(effectiveChatContentBottomGap(sc) > 24, '提问卡片未远离底部，夹具无效：' + effectiveChatContentBottomGap(sc));
  check(follow === false, '远离底部的提问卡片不应误开 follow');
  check($('backBottom').hidden === false, '远离底部时应显示 #backBottom');
  check(programmaticScrollUntil === 0, '同步定位残留程序滚动窗口');
  check(inlineQuestionInteractionActive(), '定位后应处于提问交互保护窗口');
  const locatedTop = sc.scrollTop;
  const locatedCardTop = questionCard.getBoundingClientRect().top;
  follow = true;
  const intentBefore = readingKeeperState().intentUntil;
  questionCard.querySelector('button.iq-option').dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));
  check(follow === false, '点击提问卡片控件应抑制 follow 拉回');
  check(readingKeeperState().intentUntil > intentBefore, '点击提问卡片控件应同步记录滚动意图');
  const belowGrowth = document.createElement('div');
  belowGrowth.style.height = '240px';
  chat.append(belowGrowth);
  await wait(360);
  check(follow === false, '提问交互期间流式增长误恢复 follow');
  check(Math.abs(sc.scrollTop - locatedTop) <= 2, '提问交互期间视口被流式增长拽走：' + JSON.stringify({before: locatedTop, after: sc.scrollTop}));
  check(Math.abs(questionCard.getBoundingClientRect().top - locatedCardTop) <= 2, '提问交互期间卡片偏离视口：' + JSON.stringify({before: locatedCardTop, after: questionCard.getBoundingClientRect().top}));
  check($('backBottom').hidden === false, '交互期间仍远离底部时应保留 #backBottom');
}

const script = frontendSource.replace('  init();',
  `(${scenario.toString()})().then(()=>report('通过'),error=>report(error.stack));`);
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
  .replace('<head>', '<head><script>function report(result){fetch("/result",{method:"POST",body:result})}window.onerror=m=>report(String(m));</script>')
  .replace('</head>', '<script src="/static/vendor/markdown-it.min.js"></script><script src="/static/vendor/purify.min.js"></script></head>');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'file-chip-flicker-'));
const types = {'.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2'};
let browser, timer, done = false;
function finish(result) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  console.log(result);
  process.exitCode = result === '通过' ? 0 : 1;
  browser?.kill();
  server.close(); server.closeAllConnections();
}
const server = http.createServer((req, res) => {
  if (req.url === '/result') {
    let body = ''; req.on('data', chunk => body += chunk); req.on('end', () => { res.end(); finish(body); });
    return;
  }
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(page);
  else if (url === '/api/auth/status') res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({unlocked: true, authenticated: true, auth_enabled: false}));
  else if (url === '/api/bootstrap') res.writeHead(200, {'content-type': 'application/json'}).end('{}');
  else if (url === '/static/app.js') res.writeHead(200, {'content-type': types['.js']}).end(script);
  else {
    const file = path.resolve(root, '.' + url.slice('/static'.length));
    if (!url.startsWith('/static/') || !file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end(); return;
    }
    res.writeHead(200, {'content-type': types[path.extname(file)] || 'application/octet-stream'}).end(fs.readFileSync(file));
  }
});
server.listen(0, '127.0.0.1', () => {
  const bin = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  browser = spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--window-size=1280,900', '--user-data-dir=' + profile, `http://127.0.0.1:${server.address().port}/`], {stdio: 'ignore'});
  browser.on('error', error => finish(error.message));
  browser.on('exit', () => finish('浏览器提前退出'));
  timer = setTimeout(() => finish('浏览器测试超时'), 30000);
});
process.on('exit', () => fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}));
