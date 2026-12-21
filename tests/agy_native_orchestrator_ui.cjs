'use strict';
// AGY 同账号原生编排直通：三端五视口无头 Chromium 验收。
// 直接拼接 static/src，避免依赖主审统一构建的 static/app.js。
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../static');
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '90_events_init',
];

async function* scenario() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const one = (parent, sel) => { const el = parent.querySelector(sel); check(el, '找不到 ' + sel); return el; };
  async function until(test, label) {
    for (let i = 0; i < 100; i++) {
      if (test()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw Error(label);
  }
  // 先滚入可视区，再检查元素中心没有被浮层或其它控件遮挡。
  function clickVisible(el) {
    el.scrollIntoView({block:'center', inline:'nearest'});
    const rect = el.getBoundingClientRect();
    check(rect.width > 0 && rect.height > 0, '点击区不可见：' + (el.dataset.disableNativeOrch !== undefined ? '改用子进程' : el.textContent));
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    check(hit && (hit === el || el.contains(hit)), '点击区被遮挡：' + (el.textContent || el.id) + ' 命中=' + (hit ? (hit.id || hit.className || hit.tagName) + ':' + (hit.textContent || '').slice(0, 30) : 'null') + ' rect=' + JSON.stringify(rect) + ' ih=' + innerHeight + ' vh=' + visualViewport?.height + ' pop=' + JSON.stringify(document.getElementById('modelPopover').getBoundingClientRect()) + ' anchor=' + JSON.stringify(document.querySelector('.composer-island')?.getBoundingClientRect()) + ' style=' + JSON.stringify({top:document.getElementById('modelPopover').style.top,bottom:document.getElementById('modelPopover').style.bottom,mh:document.getElementById('modelPopover').style.maxHeight,cls:document.getElementById('modelPopover').className}) + ' chip=' + JSON.stringify(document.getElementById('modelChipBtn').getBoundingClientRect()));
    el.click();
  }
  // 新契约：账号按钮排默认收起，点击状态条「锁定 / 更换」展开后才能点具体账号。
  function openAccountChoices(pop) {
    if (pop.querySelector('[data-subagent-account]')) return;
    const toggle = pop.querySelector('[data-account-picker-toggle="subagent-account"]');
    check(toggle, '缺少子代理账号状态条锁定按钮');
    clickVisible(toggle);
  }
  const agyModels = [
    {id:'gemini-4-neon-high', label:'Gemini 4 Neon (High)'},
    {id:'gemini-4-neon-xhigh', label:'Gemini 4 Neon (Extra)'},
    {id:'gemini-4-carbon-high', label:'Gemini 4 Carbon (High)'},
    {id:'gemini-4-argon-high', label:'Gemini 4 Argon (High)'},
    {id:'gemini-4-hydrogen-high', label:'Gemini 4 Hydrogen (High)'},
    {id:'gemini-4-hydrogen-xhigh', label:'Gemini 4 Hydrogen (Extra)'},
  ];
  const engines = [{id:'agy', name:'Antigravity', logged_in:true, installed:true, default_model:'gemini-4-neon-high', preset_models:agyModels}];
  const prefs = [], unexpected = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    if (!String(input).startsWith('/api/')) return realFetch(input, opts);
    const method = opts.method || 'GET', body = opts.body && JSON.parse(opts.body);
    if (input === '/api/subagents/harnesses' && method === 'GET') return Response.json({harnesses:engines});
    if (input === '/api/ui-prefs' && method === 'POST') { prefs.push(body); return Response.json({ok:true, ui_prefs:state.uiPrefs}); }
    if (/^\/api\/threads\/[^/]+$/.test(String(input)) && method === 'PATCH') return Response.json({ok:true});
    if (method === 'GET' && /^\/api\/(?:pty\/sessions|usage\/summary|inbox|dots\/overview|im\/config)(?:\?|$)/.test(String(input))) return Response.json({ok:true});
    unexpected.push(method + ' ' + input);
    return Response.json({}, {status:404});
  };

  sessionStorage.clear();
  state.threadSubagentOverrides = {};
  state.engines = engines;
  state.engineAccounts = {agy:{active:'main', items:[{id:'main', name:'主账号'}, {id:'other', name:'其它账号'}]}};
  state.gatewayBindings = {};
  state.activeThreadId = 'agy-native-thread';
  state.defaultSubagent = 'agy';
  Object.assign(state.uiPrefs, {
    default_subagent:'agy', default_subagent_model:'gemini-4-hydrogen-high', default_subagent_effort:'high',
    default_subagent_account:'main', agy_native_orchestrator:true,
    subagent_models:{agy:{model:'gemini-4-hydrogen-high', effort:'high', account:'main'}},
  });
  syncControlsUI();

  function resetNative(mainModel='gemini-4-neon-high') {
    closeModelMenu(); closeModePopover();
    state.engineAccounts.agy.active = 'main';
    state.selectedEngine = 'agy'; state.selectedModel = mainModel; state.selectedEffort = 'high';
    state.permissionMode = 'delegate'; state.defaultSubagent = 'agy';
    Object.assign(state.uiPrefs, {
      default_subagent:'agy', default_subagent_model:'gemini-4-hydrogen-high', default_subagent_effort:'high',
      default_subagent_account:'main', agy_native_orchestrator:true,
      subagent_models:{agy:{model:'gemini-4-hydrogen-high', effort:'high', account:'main'}},
    });
    syncControlsUI(); syncModeChip();
  }
  async function assertNative(short, label) {
    const target = agyNativeOrchestratorTarget();
    check(target?.short === short && target?.label === label, '原生目标判定错误：' + JSON.stringify(target));
    check($('modeChipText').textContent === '原生编排 · ' + short, '模式胶囊文案错误：' + $('modeChipText').textContent);
    check($('modeChipBtn').title.includes('Antigravity 原生 ' + label + ' · 同上下文热切'), '模式胶囊提示缺少原生编排说明');
    $('modelChipBtn').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const modelPop = $('modelPopover');
    check(!modelPop.hidden, '模型弹窗未打开');
    const subagentTab = one(modelPop, '[data-popover-tab="subagent"]');
    check(one(subagentTab, 'small').textContent === 'Antigravity 原生编排 · ' + short, '模型弹窗委派摘要错误');
    subagentTab.click();
    check(!modelPop.hidden && modelPop.dataset.popoverTab === 'subagent', '调配入口未打开子代理页签');
    const modePop = modelPop;
    const banner = one(modePop, '.mode-native-orch-banner');
    check(banner.textContent.includes('已直通 Antigravity 原生 ' + label + ' · 同上下文热切'), '原生命中提示文案错误');
    check(Boolean(one(banner, '[data-disable-native-orch]')), '缺少改用子进程按钮');
    check(modePop.scrollWidth <= modePop.clientWidth + 1, '模式浮层横向溢出');
    return {modelPop, modePop};
  }

  // 1. 五视口逐一验证命中、回退提交、恢复、跨账号回退与布局基线。
  for (const [width, height, theme] of [[1440,900,'light'], [1024,768,'dark'], [820,1180,'light'], [390,844,'light'], [360,780,'dark']]) {
    yield {width, height};
    await until(() => innerWidth === width && innerHeight === height, '视口未切换');
    document.documentElement.dataset.theme = theme;
    await new Promise(resolve => setTimeout(resolve, 50));
    resetNative();
    const {modePop} = await assertNative('Neon', 'Orchestrator (Neon)');

    const beforeDisable = prefs.length;
    clickVisible(one(modePop, '[data-disable-native-orch]'));
    check(state.uiPrefs.agy_native_orchestrator === false && !agyNativeOrchestratorTarget(), '改用子进程后仍命中原生直通');
    check(!$('modeChipText').textContent.startsWith('原生编排'), '回退后模式胶囊未恢复子进程摘要');
    check(!modePop.querySelector('.mode-native-orch-banner'), '回退后命中提示未消失');
    await until(() => prefs.length > beforeDisable && prefs.slice(beforeDisable).some(item => item.agy_native_orchestrator === false), '未提交 agy_native_orchestrator:false');
    check($('uxToast').textContent === '已改为子进程主审子做', '回退提示文案错误');
    $('modelChipBtn').click();
    check(!one($('modelPopover'), '[data-popover-tab="subagent"] small').textContent.startsWith('Antigravity 原生编排'), '回退后模型摘要仍显示原生直通');
    one($('modelPopover'), '[data-popover-tab="subagent"]').click();

    const eco = one(modePop, '.mode-eco-box');
    eco.open = true; renderModePopover();
    check(modePop.textContent.includes('Antigravity 同账号 Neon/Carbon + Hydrogen 自动直通原生 Orchestrator。'), '原生编排说明缺失');
    const beforeEnable = prefs.length;
    clickVisible(one(modePop, '[data-toggle-pref="agy_native_orchestrator"]'));
    check(state.uiPrefs.agy_native_orchestrator === true && agyNativeOrchestratorTarget()?.short === 'Neon', '开关未恢复原生直通');
    check($('modeChipText').textContent === '原生编排 · Neon', '恢复后模式胶囊未同步');
    check(Boolean(modePop.querySelector('.mode-native-orch-banner')), '恢复后命中提示未重绘');
    await until(() => prefs.length > beforeEnable && prefs.slice(beforeEnable).some(item => item.agy_native_orchestrator === true), '未提交 agy_native_orchestrator:true');

    openAccountChoices(modePop);
    clickVisible(one(modePop, '[data-subagent-account="other"]'));
    check(agyNativeOrchestratorTarget() === null, '跨账号仍命中原生直通');
    check(!$('modeChipText').textContent.startsWith('原生编排'), '跨账号模式胶囊未回退');
    check(!modePop.querySelector('.mode-native-orch-banner'), '跨账号命中提示未消失');
    $('modelChipBtn').click();
    check(!one($('modelPopover'), '[data-popover-tab="subagent"] small').textContent.startsWith('Antigravity 原生编排'), '跨账号模型摘要未回退');
    closeModelMenu();
    // 模型胶囊会按既有交互关闭模式浮层，检查摘要后经「调配」重新打开。
    $('modelChipBtn').click();
    one($('modelPopover'), '[data-popover-tab="subagent"]').click();
    check(!$('modelPopover').hidden, '跨账号检查后模式浮层未重新打开');
    // 只恢复子代理账号选择，主账号始终是 main，不得反向覆写用户的显式子账号。
    openAccountChoices(modePop);
    clickVisible(one(modePop, '[data-subagent-account="main"]'));
    check(state.engineAccounts.agy.active === 'main', '恢复子代理账号时不应切换主账号');
    // 账号切换按既有语义回落该账号默认模型，需显式选回 Hydrogen 才满足直通条件。
    const hydrogen = [...modePop.querySelectorAll('[data-model]')]
      .find(button => button.textContent.includes('Gemini 4 Hydrogen'));
    check(Boolean(hydrogen), '模式浮层缺少 Gemini 4 Hydrogen 模型按钮');
    clickVisible(hydrogen);
    check(agyNativeOrchestratorTarget()?.short === 'Neon', '恢复同账号 Hydrogen 后未重新命中');
    check($('modeChipText').textContent === '原生编排 · Neon', '选回 Hydrogen 后模式胶囊未恢复');
    check(one(modePop, '.mode-native-orch-banner').textContent.includes('已直通 Antigravity 原生 Orchestrator (Neon) · 同上下文热切'), '选回 Hydrogen 后命中提示未恢复');
    closeModePopover();

    $('modelChipBtn').click();
    const freshModelPop = $('modelPopover');
    check(freshModelPop.scrollWidth <= freshModelPop.clientWidth + 1, width + ' 模型弹窗横向溢出');
    check(one(freshModelPop, '.model-pop-list').clientHeight >= 128, width + ' 模型列表高度低于 128px');
    const promptFontSize = parseFloat(getComputedStyle(one(document, '#promptInput')).fontSize);
    check(promptFontSize >= (width <= 760 ? 16 : 15), width + ' 输入框字号异常：' + promptFontSize + 'px');
    check(document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, width + ' 页面横向溢出');
    closeModelMenu();
    console.log('视口通过 ' + width + '×' + height + ' ' + theme);
  }

  // 2. 桌面补充 Carbon/Argon 映射、模型深度归一化及非命中边界。
  yield {width:1440, height:900};
  await until(() => innerWidth === 1440 && innerHeight === 900, '未恢复桌面视口');
  document.documentElement.dataset.theme = 'light';
  for (const [model, short, label] of [
    ['gemini-4-carbon-xhigh','Carbon','Orchestrator (Carbon)'],
    ['gemini-4-argon-high','Argon','Orchestrator (Argon)'],
    ['gemini-pro-orchestrator','Carbon','Orchestrator (Carbon)'],
  ]) {
    resetNative(model);
    const {modePop} = await assertNative(short, label);
    closeModePopover();
  }
  resetNative();
  check(agyNativeOrchestratorTarget()?.model === 'gemini-pro-orchestrator-neon', 'Neon 目标模型映射错误');
  state.uiPrefs.default_subagent_model = 'gemini-4-hydrogen-xhigh';
  state.uiPrefs.default_subagent_effort = '';
  check(agyNativeOrchestratorTarget()?.short === 'Neon', 'Hydrogen 深度后缀未正确归一化');
  state.uiPrefs.default_subagent_model = 'gemini-4-neon-high';
  state.uiPrefs.subagent_models.agy.model = 'gemini-4-neon-high';
  check(agyNativeOrchestratorTarget() === null, '非 Hydrogen 子模型被误放行');
  state.uiPrefs.default_subagent_model = 'gemini-4-hydrogen-high';
  state.uiPrefs.subagent_models.agy.model = 'gemini-4-hydrogen-high';
  state.gatewayBindings.agy = {main:{account_id:'main', provider_id:'gateway'}};
  check(agyNativeOrchestratorTarget() === null, '外部网关绑定未阻断原生直通');
  state.gatewayBindings.agy = {};
  check(agyNativeOrchestratorTarget() !== null, '清空网关绑定后未恢复原生直通');
  state.selectedEngine = 'codex'; state.engines.push({id:'codex', name:'Codex', logged_in:true, installed:true, default_model:'gpt-5.4', preset_models:[]});
  check(agyNativeOrchestratorTarget() === null, '非 Antigravity 主审被误放行');
  resetNative();
  state.permissionMode = 'auto'; syncModeChip();
  check(agyNativeOrchestratorTarget() === null && $('modeChipText').textContent === '读写执行', '非 delegate 模式未阻断原生直通');
  state.permissionMode = 'delegate';
  state.uiPrefs.agy_native_orchestrator = false; syncModeChip();
  check(subagentOptions().agy_native_orchestrator === false, '关闭开关未传递到子代理选项');
  check(agyNativeOrchestratorTarget() === null && $('modeChipText').textContent === '主审 · Antigravity' && $('modeChipBtn').title.includes('gemini-4-hydrogen-high'), '关闭开关后未保留短标签或完整模型 ID 提示');
  // 本会话覆盖只改变有效子代理：跨账号时回退，清除后按全局开关恢复或保持关闭。
  setThreadSubagentOverride(activeThreadOverrideKey(), {harness:'agy', model:'gemini-4-neon-high', effort:'high', account:'main'});
  syncModeChip();
  check(agyNativeOrchestratorTarget() === null && !$('modeChipText').textContent.startsWith('原生编排'), '本会话非 Hydrogen 覆盖未回退');
  clearThreadSubagentOverride(); syncModeChip();
  check(agyNativeOrchestratorTarget() === null && $('modeChipText').textContent === '主审 · Antigravity' && $('modeChipBtn').title.includes('gemini-4-hydrogen-high'), '清除本会话覆盖后未遵循全局关闭状态');
  state.uiPrefs.agy_native_orchestrator = true; syncModeChip();
  check(subagentOptions().agy_native_orchestrator === true && agyNativeOrchestratorTarget()?.short === 'Neon', '重新开启后未恢复原生直通');
  // 新契约：本会话显式跨账号必须带 account_locked，只有锁定态才写入有效子代理账号。
  setThreadSubagentOverride(activeThreadOverrideKey(), {harness:'agy', model:'gemini-4-hydrogen-high', effort:'high', account:'other', account_locked:true});
  syncModeChip();
  check(agyNativeOrchestratorTarget() === null && !$('modeChipText').textContent.startsWith('原生编排'), '本会话跨账号覆盖未回退');
  clearThreadSubagentOverride(); syncModeChip();
  check(agyNativeOrchestratorTarget()?.short === 'Neon' && $('modeChipText').textContent === '原生编排 · Neon', '清除跨账号覆盖后未恢复原生直通');

  // 3. 后端下发的自定义映射优先，主模型、子模型与 native_model 均动态命中。
  state.nativeOrchestrator = {
    engine:'agy', sub_models:['custom-hydrogen'],
    models:{'custom-neon':{model:'custom-native-neon',short:'Nova',label:'Orchestrator (Nova)'}},
  };
  resetNative('custom-neon-high');
  state.uiPrefs.default_subagent_model = 'custom-hydrogen-high';
  state.uiPrefs.subagent_models.agy.model = 'custom-hydrogen-high';
  syncModeChip();
  await assertNative('Nova', 'Orchestrator (Nova)');
  closeModePopover();
  resetNative('custom-native-neon-max');
  state.uiPrefs.default_subagent_model = 'custom-hydrogen-xhigh';
  state.uiPrefs.subagent_models.agy.model = 'custom-hydrogen-xhigh';
  syncModeChip();
  await assertNative('Nova', 'Orchestrator (Nova)');
  closeModePopover();
  state.nativeOrchestrator.engine = 'codex';
  check(agyNativeOrchestratorTarget() === null, '自定义 engine 不匹配时仍命中原生直通');
  state.nativeOrchestrator.engine = 'agy';
  state.uiPrefs.default_subagent_model = 'gemini-4-hydrogen-high';
  state.uiPrefs.subagent_models.agy.model = 'gemini-4-hydrogen-high';
  syncModeChip();
  check(agyNativeOrchestratorTarget() === null, '自定义 sub_models 不匹配时仍命中原生直通');

  // 旧后端未下发规格时，继续使用原有默认 AGY 映射。
  state.nativeOrchestrator = null;
  resetNative();
  await assertNative('Neon', 'Orchestrator (Neon)');
  closeModePopover();
  check(!unexpected.length, '出现意外请求：' + unexpected.join(', '));
}

// 使用与构建脚本一致的模块顺序，仅替换初始化入口，不改写公共构建产物。
const source = "(() => {\n  'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'src/' + name + '.js'), 'utf8')).join('') + '})();\n';
// 等异步 bootstrap 收尾后再启动场景，避免初始化覆盖测试构造的账号与模型状态。
const script = source.replace('  init();', () => `init().finally(()=>{window.orchScenario=(${scenario.toString()})();});`);
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<head>', '<head><script>window.onerror=m=>{window.orchError=String(m);};</script>');
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, {'content-type':'text/html; charset=utf-8'}).end(page);
  else if (url === '/api/auth/status') res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({ok:true, unlocked:true, has_password:false, username:'admin'}));
  else if (url === '/api/bootstrap') res.writeHead(200, {'content-type':'application/json'}).end('{}');
  else if (url === '/static/app.js') res.writeHead(200, {'content-type':'application/javascript'}).end(script);
  else if (url === '/static/app.css') res.writeHead(200, {'content-type':'text/css'}).end(fs.readFileSync(path.join(root, 'app.css')));
  else res.writeHead(404).end();
});

async function runBrowser(origin) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-orch-'));
  const bin = process.env.CHROMIUM_BIN || ['/usr/bin/chromium','/usr/bin/chromium-browser','/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome'].find(fs.existsSync) || 'chromium';  // privacy-audit: ignore
  const browser = spawn(bin, ['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
    '--remote-debugging-pipe','--window-size=1440,900','--user-data-dir=' + profile,'about:blank'], {stdio:['ignore','ignore','ignore','pipe','pipe']});
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => browser.kill('SIGKILL'), 60000);
  try {
    await require('node:events').once(browser, 'spawn');
    async function* replies() {
      let partial = '';
      for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
        const parts = (partial + chunk).split('\0'); partial = parts.pop();
        for (const item of parts) yield JSON.parse(item);
      }
    }
    const messages = replies(); let id = 0;
    async function call(method, params = {}, sessionId) {
      browser.stdio[3].write(JSON.stringify({id:++id, method, params, sessionId}) + '\0');
      while (true) {
        const {value, done} = await messages.next();
        if (done) throw Error('浏览器管道关闭 ' + method);
        if (value.id !== id) continue;
        if (value.error) throw Error(method + ' ' + value.error.message);
        return value.result;
      }
    }
    const {targetId} = await call('Target.createTarget', {url:'about:blank'});
    const {sessionId} = await call('Target.attachToTarget', {targetId, flatten:true});
    const dev = (method, params) => call(method, params, sessionId);
    async function evaluate(expression) {
      const result = await dev('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true});
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    await dev('Page.navigate', {url:origin});
    const deadline = Date.now() + 15000;
    while (!await evaluate('if(window.orchError)throw Error(window.orchError); Boolean(window.orchScenario)')) {
      if (Date.now() > deadline) throw Error('页面初始化超时');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    let viewport = '';
    while (true) {
      const {value, done} = await evaluate('window.orchScenario.next()').catch(err => { throw Error(viewport + ' ' + err.message); });
      if (done) {
        const pageError = await evaluate('window.orchError');
        if (pageError) throw Error(pageError);
        break;
      }
      if (value?.width) {
        viewport = value.width + '×' + value.height;
        await dev('Emulation.setDeviceMetricsOverride', {width:value.width, height:value.height, deviceScaleFactor:1, mobile:value.width <= 1024});
        await dev('Emulation.setTouchEmulationEnabled', {enabled:value.width <= 1024});
      }
    }
    console.log('Antigravity 同账号原生编排三端 5/5 视口实测通过（命中展示、回退提交与恢复、跨账号回退、布局与点击区）');
  } finally {
    browser.kill(); browser.stdio[3].destroy(); browser.stdio[4].destroy();
    await closed; clearTimeout(timer);
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:3});
  }
}

server.listen(0, '127.0.0.1', async () => {
  try { await runBrowser(`http://127.0.0.1:${server.address().port}/`); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.close(); server.closeAllConnections(); }
});
