'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const staticDir = path.resolve(__dirname, '../static');
const activeId = 'a00000000001';
const official = 'custom_openai_official';
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');

// 直接读取最终构建产物，保证浏览器验收与发布文件完全一致。
async function scenario(activeId, official) {
  const one = selector => document.querySelector(selector);
  function check(ok, message) {
    if (!ok) throw Error(message);
  }
  async function waitFor(probe, message) {
    for (const end = Date.now() + 5000; Date.now() < end;) {
      if (await probe()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error('等待超时：' + message);
  }
  function click(selector) {
    const node = one(selector);
    check(node && node.getClientRects().length && !node.disabled, '控件不可用：' + selector);
    node.scrollIntoView({block:'nearest'});
    node.click();
  }
  function select(selector, value) {
    const node = one(selector);
    node.value = value;
    check(node.value === value, '下拉框缺少选项：' + value);
    node.dispatchEvent(new Event('change', {bubbles:true}));
  }
  function openSidebar() {
    if (one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false') click('#toggleSidebarBtn');
  }
  function openSettings() {
    openSidebar();
    click('#sideSettingsBtn');
    check(one('#settingsPane').dataset.tab === 'general', '设置未打开常规分组');
    const advancedFold = one('#advancedContextFold');
    if (advancedFold && !advancedFold.open) click('#advancedContextFold > summary');
    check(one('#advancedContextFold').open, '高级上下文折叠未展开');
    check(one('.title-settings').previousElementSibling.textContent === '对话标题总结', '标题分组缺失');
    check(document.documentElement.scrollWidth <= innerWidth, '设置页横向溢出');
  }
  const records = async () => (await fetch('/fixture/records')).json();
  const toggle = '[data-pref-toggle="auto_title_enabled"]';
  const engineSelect = '#autoTitleEngineSel', modelSelect = '#autoTitleModelSel';
  openSettings();
  check(one(toggle).getAttribute('aria-checked') === 'true', '自动标题默认未开启');
  check(one(toggle).getAttribute('aria-label') === '自动同步 / 总结对话标题' &&
    one(toggle).parentElement.textContent.includes('首轮回复后后台异步提炼标题，不覆盖手动重命名'), '自动标题说明不完整');
  check(one(engineSelect).value === '' && one(engineSelect).selectedOptions[0].textContent.includes('自动优先 · 按已配置渠道回退') &&
    one(modelSelect).value === 'gpt-6-luna', '默认渠道或模型错误');
  check(one('#openBatchRegenTitlesBtn').textContent === '批量重新生成', '批量入口缺失');
  click(toggle);
  await waitFor(async () => (await records()).prefs.auto_title_enabled === false, '关闭开关未保存');
  click(toggle);
  await waitFor(async () => (await records()).prefs.auto_title_enabled === true, '开启开关未保存');
  for (const [engine, recommended, extra, excluded] of [
    ['workbuddy', 'hy4flash-free', 'hy4flash', 'gemini-2.5-flash'],
    ['agy', 'gemini-helium-low', 'gemini-4-hydrogen-low', 'hy4flash-free'],
    ['local', 'lfm25-q8_0', 'qwen35-q4_0', 'gpt-6-luna'],
    [official, 'gpt-6-luna', 'gpt-4o-mini', 'gemini-2.5-flash'],
  ]) {
    select(engineSelect, engine);
    const models = Array.from(one(modelSelect).options, option => option.value);
    check(one(modelSelect).value === recommended && models.includes(extra) && !models.includes(excluded),
      '渠道切换后模型列表错误：' + engine);
    if (engine === 'local') {
      check(models[0] === '' && models.length === 3, '本机模型推荐项或列表范围错误');
      check(one(engineSelect).selectedOptions[0].textContent === '本机模型 · 免费离线', '本机渠道文案错误');
      check(one(modelSelect).selectedOptions[0].textContent === 'LFM2.5-350M · 极速档' &&
        Array.from(one(modelSelect).options).some(option => option.value === 'qwen35-q4_0' &&
          option.textContent === 'Qwen3.5-0.8B · 稳准档'), '本机模型可读名称缺失');
    }
    await waitFor(async () => {
      const {prefs} = await records();
      return prefs.auto_title_engine === engine && prefs.auto_title_model === recommended;
    }, '渠道和默认模型未持久化：' + engine);
  }
  select(modelSelect, 'gpt-4o-mini');
  await waitFor(async () => (await records()).prefs.auto_title_model === 'gpt-4o-mini', '单独选模未保存');
  select(engineSelect, 'local');
  await waitFor(async () => {
    const {prefs} = await records();
    return prefs.auto_title_engine === 'local' && prefs.auto_title_model === 'lfm25-q8_0';
  }, '本机渠道和默认模型未持久化');
  click('#openBatchRegenTitlesBtn');
  check(one('[data-batch-config]').textContent === '本机模型 · 免费离线 · LFM2.5-350M · 极速档', '批量弹窗本机配置文案错误');
  click('#sheetCloseBtn');
  openSettings();
  select(engineSelect, official);
  select(modelSelect, 'gpt-4o-mini');
  click('#sheetCloseBtn');

  const rowSelector = '[data-tid="' + activeId + '"]';
  openSidebar();
  click(rowSelector);
  await waitFor(() => state.activeThread?.id === activeId && one('#activeThreadTitle'), '切换到已有对话');
  openSidebar();
  const row = one(rowSelector), titleNode = row.querySelector('[data-thread-title-text]');
  const header = one('#activeThreadTitle');
  const sameTitle = title => one(rowSelector) === row && row.querySelector('[data-thread-title-text]') === titleNode &&
    titleNode.textContent === title && one('#activeThreadTitle') === header && header.textContent === title;
  click('[data-history-menu="' + activeId + '"]');
  check(one('#historyRegenTitle').textContent === 'AI 总结标题', '侧栏菜单缺少总结按钮');
  // 失败路径：加载态锁定宽度，结束后完整恢复内联双星 SVG 与文字。
  const regenBtn = one('#historyRegenTitle');
  const regenWidth = Math.ceil(regenBtn.getBoundingClientRect().width);
  await fetch('/fixture/fail-title', {method:'POST'});
  click('#historyRegenTitle');
  check(one('#historyRegenTitle') === regenBtn && regenBtn.querySelector('.spin-ring') &&
    !regenBtn.querySelector('svg') && regenBtn.disabled && regenBtn.getAttribute('aria-busy') === 'true',
    '标题生成加载态结构错误');
  check(Math.abs(Math.ceil(regenBtn.getBoundingClientRect().width) - regenWidth) <= 1, '标题生成加载态按钮宽度抖动');
  await waitFor(() => !regenBtn.disabled && regenBtn.getAttribute('aria-busy') !== 'true' &&
    regenBtn.querySelectorAll('svg').length === 1 && regenBtn.textContent === 'AI 总结标题', '标题生成失败后按钮图标未恢复');
  click('#historyRegenTitle');
  await waitFor(() => sameTitle('菜单生成标题') && one('#sheetTitle').textContent === '菜单生成标题', '侧栏菜单增量更新');
  if (one('#historyRename').getClientRects().length) {
    click('#historyRename');
  } else {
    click('#sheetCloseBtn');
    click('[data-name="' + activeId + '"]');
  }
  check(one('#renameTitle').value === '菜单生成标题' && one('#renameAiSuggestBtn').textContent === 'AI 生成标题',
    '重命名弹窗未显示当前标题和生成入口');
  click('#renameAiSuggestBtn');
  await waitFor(() => sameTitle('弹窗生成标题') && one('#renameTitle').value === '弹窗生成标题', '重命名输入框增量更新');
  click('#sheetCloseBtn');

  // 使用真实事件连接发送含未读、完成状态的标题广播，覆盖活动会话及无标题子节点的侧栏行。
  const background = state.threads[1];
  const backgroundRow = one('[data-tid="' + background.id + '"]');
  const backgroundNode = backgroundRow.querySelector('[data-thread-title-text]');
  const originalState = {running:background.running, unread:background.unread_done, status:background.last_status};
  backgroundNode.remove();
  await fetch('/fixture/broadcast', {method:'POST'});
  await waitFor(() => sameTitle('广播更新标题') && backgroundRow.title === '后台广播更新', '标题广播或空节点处理');
  check(state.activeThread.title_source === 'ai' && background.title_source === 'ai', '广播未更新标题来源');
  check(background.running === originalState.running && background.unread_done === originalState.unread &&
    background.last_status === originalState.status && !state.activeThread.unread_done && !state.activeThread.running,
    '标题广播改写了运行状态或未读标记');
  check(!one('#taskPopupStack .task-popup, .thread-row .is-done-unread, .folder-unread-badge'), '广播触发完成或未读提醒');

  openSettings();
  click('#openBatchRegenTitlesBtn');
  const count = scope => one('[data-count="' + scope + '"]').textContent;
  check(count('heuristic') === '9 条' && count('non_manual') === '12 条', '候选范围或空对话计数错误');
  click('[name="batchTitleScope"][value="non_manual"]');
  click('[data-batch-start]');
  await waitFor(async () => (await records()).batches === 2, '未发出第二片');
  const progress = one('#batchTitlePanel progress'), status = one('[data-progress-label]');
  check(progress.max === 12 && progress.value === 5 && status.textContent === '生成中 · 5 / 12', '第一片进度错误');
  click('[data-batch-stop]');
  check(one('[data-batch-stop]').disabled && status.textContent.startsWith('正在停止'), '停止按钮无即时反馈');
  await fetch('/fixture/release', {method:'POST'});
  await waitFor(() => status.textContent === '已停止 · 10 / 12', '停止后未收取在途结果');
  check(progress.value === 10 && one('.batch-title-counts').textContent.includes('已更新 10') &&
    one('[data-batch-stop]').hidden && !one('[data-batch-start]').disabled, '停止后进度或按钮状态错误');
  check(sameTitle('批量标题 1'), '批量结果未增量更新侧栏与顶栏');
}

function sampleThreads() {
  return Array.from({length:14}, (_, i) => ({
    id:'a' + String(i + 1).padStart(11, '0'), title:'样本对话 ' + (i + 1),
    title_source:i === 12 ? 'manual' : i === 2 ? 'ai' : 'heuristic',
    message_count:i === 13 ? 0 : 2, running:i === 1, unread_done:0,
    workspace_dir:'/test/titles', preferred_engine:'agy', updated_at:1700000000 - i,
  }));
}

async function verify(viewport) {
  const threads = sampleThreads(), prefs = {}, singles = [], batches = [];
  const sockets = new Set(), eventSockets = new Set();
  let releaseBatch, failTitleOnce = false;
  const result = Promise.withResolvers();
  const bundle = read('app.js');
  assert.equal((bundle.match(/\n  init\(\);\n/g) || []).length, 1, '前端源码的初始化入口应唯一');
  const script = bundle.replace('  init();', () =>
    `  init().then(() => (${scenario.toString()})(${JSON.stringify(activeId)},${JSON.stringify(official)}))` +
    ".then(() => window.titleTestReport('通过'), e => window.titleTestReport(e.stack));");
  const page = read('index.html').replace('<head>', `<head><script>
    window.titleTestReport = text => fetch('/fixture/result',{method:'POST',body:text});
    addEventListener('error', e => { if(e.message) titleTestReport(e.message); });
    addEventListener('unhandledrejection', e => titleTestReport(String(e.reason)));
  </script>`);
  const types = {'.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png',
    '.woff2':'font/woff2', '.html':'text/html; charset=utf-8'};
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/fixture/records') return json({prefs, batches:batches.length});
      if (pathname === '/fixture/release') { releaseBatch(); return json({}); }
      if (pathname === '/fixture/fail-title') { failTitleOnce = true; return json({}); }
      if (pathname === '/fixture/broadcast') {
        assert.equal(eventSockets.size, 1, '缺少全局事件连接');
        for (const [i, title] of ['广播更新标题', '后台广播更新'].entries()) {
          const payload = Buffer.from(JSON.stringify({type:'thread_state', title_updated:true, thread:{
            id:threads[i].id, title, title_source:'ai', running:false, unread_done:1, last_status:'done',
          }}));
          const header = Buffer.from([0x81, 126, 0, 0]);
          header.writeUInt16BE(payload.length, 2);
          for (const socket of eventSockets) socket.write(Buffer.concat([header, payload]));
        }
        return json({});
      }
      if (pathname === '/api/auth/status') return json({ok:true, unlocked:true, has_password:false, username:'admin'});
      if (pathname === '/api/bootstrap') return json({
        threads, workspaces:[{path:'/test/titles', name:'测试'}], exits:[], engine_accounts:{}, context_windows:{},
        engines:[
          {id:'workbuddy', name:'workbuddy', logged_in:true, preset_models:[]},
          {id:'agy', name:'agy', logged_in:true, preset_models:[
            {id:'gemini-helium-low'}, {id:'gemini-4-hydrogen-low'}, {id:'gemini-4-carbon-low'},
          ]},
        ],
        custom_providers:[{id:official, name:'OpenAI 官方', has_key:true, models:['gpt-6-luna','gpt-4o-mini']}],
      });
      if (pathname === '/api/ui-prefs') {
        assert.equal(req.method, 'POST');
        Object.assign(prefs, JSON.parse(body));
        return json({ui_prefs:prefs});
      }
      if (pathname === '/api/threads/' + activeId) return json({thread:threads[0], messages:[]});
      if (pathname === '/api/threads/' + activeId + '/regenerate-title') {
        assert.equal(req.method, 'POST');
        if (failTitleOnce) { failTitleOnce = false; return json({ok:false, error:'模拟标题生成失败'}); }
        singles.push(JSON.parse(body));
        return json({ok:true, thread:{id:activeId, title:singles.length === 1 ? '菜单生成标题' : '弹窗生成标题', title_source:'ai'}});
      }
      if (pathname === '/api/threads/regenerate-titles-batch') {
        assert.equal(req.method, 'POST');
        const request = JSON.parse(body);
        batches.push(request);
        if (batches.length === 2) await new Promise(resolve => { releaseBatch = resolve; });
        const items = request.thread_ids.map(id => ({id, status:'updated', new_title:'批量标题 ' + Number(id.slice(1))}));
        return json({ok:true, items, updated:items.length, failed:0, skipped:0});
      }
      if (pathname.startsWith('/api/')) return json({});
      if (pathname === '/') return res.writeHead(200, {'Content-Type':'text/html'}).end(
        `<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:${viewport[0]}px;height:${viewport[1]}px"></iframe></body>`);
      if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type':types['.html']}).end(page);
      if (pathname === '/static/app.js') return res.writeHead(200, {'Content-Type':types['.js']}).end(script);
      const file = path.resolve(staticDir, '.' + pathname.slice('/static'.length));
      if (!pathname.startsWith('/static/') || !file.startsWith(staticDir + path.sep) || !fs.statSync(file, {throwIfNoEntry:false})?.isFile())
        return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type':types[path.extname(file)] || 'application/octet-stream'}).end(await fs.promises.readFile(file));
    } catch (err) {
      result.reject(err);
      res.destroy();
    }
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    if (req.url.split('?')[0] === '/ws/events') eventSockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => {sockets.delete(socket); eventSockets.delete(socket);});
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-title-ui-'));
  let browser, exited, timer;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium','/usr/bin/chromium','/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
    browser = spawn(binary, ['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--window-size=1500,1250','--user-data-dir=' + profile,
      'http://127.0.0.1:' + server.address().port], {stdio:'ignore'});
    exited = new Promise(resolve => browser.once('close', code => {result.reject(Error('浏览器提前退出：' + code)); resolve();}));
    browser.once('error', result.reject);
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 25000);
    await result.promise;
    const model = 'gpt-4o-mini';
    assert.deepEqual(singles, Array(2).fill({engine:official, model, force:true}));
    const ids = threads.slice(0, 10).map(thread => thread.id);
    assert.deepEqual(batches, [ids.slice(0, 5), ids.slice(5)].map(thread_ids =>
      ({thread_ids, scope:'non_manual', limit:5, engine:official, model})));
    console.log(viewport.join('×') + ' 设置、单条生成、标题广播和批量停止通过');
  } finally {
    clearTimeout(timer);
    releaseBatch?.();
    browser?.kill();
    if (exited) await exited;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:3});
  }
}

// 标题清洗单测：直接从源码提取纯函数，校验冗余品牌前缀剥离与手动标题保护。
function verifyCleanSessionTitleUnit() {
  const source = fs.readFileSync(path.join(staticDir, 'src/50_live_sessions.js'), 'utf8');
  const take = name => {
    const lines = source.split('\n');
    const start = lines.findIndex(line => line.startsWith(`  function ${name}(`));
    assert.notEqual(start, -1, '缺少函数：' + name);
    const end = lines.findIndex((line, index) => index > start && line === '  }');
    assert.notEqual(end, -1, '函数体未闭合：' + name);
    return lines.slice(start, end + 1).join('\n');
  };
  const cleanSessionTitle = new Function(
    `${take('stripRedundantTitlePrefix')}\n${take('cleanSessionTitle')}\nreturn cleanSessionTitle;`,
  )();
  const cases = [
    ['CrewDeck Hub 429 限流排查', '429 限流排查'],
    ['Crewdeck Hub 额度统计排查', '额度统计排查'],
    ['CrewDeck Hub：双槽发布', '双槽发布'],
    ['CrewDeck Hub 的蓝绿发布', '蓝绿发布'],
    ['CrewDeck Hub', 'CrewDeck Hub'],
    ['更新 CrewDeck Hub 图标', '更新 CrewDeck Hub 图标'],
    ['CrewDeck Hub 专属备注', 'CrewDeck Hub 专属备注', {titleSource: 'manual'}],
    ['CrewDeck Hub 专属备注', 'CrewDeck Hub 专属备注', {preserveBrand: true}],
  ];
  for (const [input, expected, options] of cases) {
    assert.equal(cleanSessionTitle(input, '未命名会话', options || null), expected, '标题清洗错误：' + input);
  }
}

(async () => {
  verifyCleanSessionTitleUnit();
  for (const viewport of [[1440,900], [1024,768], [820,1180], [390,844]]) await verify(viewport);
})().catch(err => { console.error(err); process.exitCode = 1; });
