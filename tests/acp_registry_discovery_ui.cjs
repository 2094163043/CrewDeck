'use strict';
// 官方 ACP Registry 目录与 ext:* 冷启动恢复：真实无头 Chromium 四端专项验收。
// 仅注入测试 fetch 夹具并暴露只读状态钩子；页面、样式与业务逻辑均使用真实静态构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const root = path.resolve(__dirname, '../static');
const shotDir = '/tmp/acp-registry-verify';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const engines = [
  { id: 'codex', name: 'Codex', installed: true, logged_in: true, default_model: 'gpt-5.4', preset_models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] },
  { id: 'agy', name: 'AGY', installed: false, logged_in: false, default_model: '', preset_models: [] },
];
const extension = {
  engine_id: 'ext:gemini', id: 'gemini', name: 'Gemini CLI', vendor: 'Google',
  binary: '/usr/local/bin/gemini', protocol: 'acp', enabled: true,
  default_model: 'gemini-2.5-pro', models: ['gemini-2.5-pro'], efforts: [],
};
const syncedAt = Math.floor(Date.parse('2026-12-11T10:30:00Z') / 1000);

// 启动前由 CDN 无关的本地静态服务下发同一份 bootstrap；目录同步与启停均留在浏览器夹具内。
function pageHead() {
  return `<script>
  (() => {
    window.acpConsoleErrors=[]; window.acpPageErrors=[];
    window.addEventListener('error', e => window.acpPageErrors.push(e.message || String(e.error)));
    window.addEventListener('unhandledrejection', e => window.acpPageErrors.push('unhandledrejection: ' + (e.reason?.message || e.reason)));
    const originalError=console.error.bind(console);
    console.error=(...args)=>{ window.acpConsoleErrors.push(args.map(String).join(' ')); originalError(...args); };
    // 目录已安装但尚未启用：installed_acp_count 统计安装量，不随启停状态变化。
    const mock={synced:false, geminiEnabled:false, calls:[]};
    window.acpMock=mock;
    const ext={engine_id:'ext:gemini',id:'gemini',name:'Gemini CLI',vendor:'Google',binary:'/usr/local/bin/gemini',protocol:'acp',enabled:true,default_model:'gemini-2.5-pro',models:['gemini-2.5-pro'],efforts:[]};
    const disabled=()=>localStorage.getItem('acp-test-disabled')==='1';
    const discovered=()=>disabled()?[]:[ext];
    const bootstrap=()=>({
      threads:[], threads_version:'acp-ui-v1', thread_history_enabled:true,
      context_windows:{}, turn_controls:1, slash_capabilities:{compact:true,diff:true,native:true,discovery:true},
      workspaces:[{id:'demo',name:'验收空间',path:'/tmp/acp-registry'}],
      engines:${JSON.stringify(engines)}, exits:[{id:'direct',name:'直连',short_name:'直连',mode:'direct'}],
      engine_accounts:{codex:{active:'default',items:[{id:'default',name:'默认账号'}]},agy:{active:'',items:[]}},
      discovered_engines:discovered(), custom_providers:[], gateway_bindings:{}, gateway_model_efforts:{}, default_account_meta:{},
      glm_config:{}, kimi_config:{}, muse_config:{}, native_orchestrator:{},
      subagent_runtime_defaults:{}, subagent_runtime_limits:{}, timezone:{},
      dots_enabled:false, dots_summary:{total:0,enabled:0,running:0,needs_confirm:0,notified_today:0,silent_today:0},
      pc_status:{hosts:[],sessions:[],session_count:0,sessions_deferred:false,sessions_loaded:true}, pty_exit_id:'direct',
      peer:{ip:'127.0.0.1',node:'本机',user:'admin'}, has_passcode:false, auth:{access_mode:'private',has_password:false,unlocked:true,username:'admin'},
      remote_quota_presets:[], provider_presets:[], local_title_models:[], model_metadata_overrides:{}, model_pricing:{},
      local_gateways:[], gateway_plugin_config:{}, custom_exits:{}, admin_panel_url:'', workbench_customization:{},
      ui_prefs:{show_unauth_engines:false,show_local_gateways:false,drawer_open:false,drawer_pinned:false},
      builtin_agent:{enabled:false,configured:false,model:''},
    });
    const discovery=()=>({
      core_count:2,discovered_count:49,installed_count:3,
      items:[
        {id:'codex',name:'Codex',tier:'core',installed:true,enabled:true,binary_path:'/usr/local/bin/codex',protocol:'headless',version:'1.0'},
        {id:'agy',name:'AGY',tier:'core',installed:false,enabled:true,binary_path:'',protocol:'headless'},
        {id:'gemini',name:'Gemini CLI',tier:'discovered',source:'acp_registry',installed:true,enabled:mock.geminiEnabled,binary_path:'/usr/local/bin/gemini',version:'0.8.0',registry_version:'0.9.0',protocol:'acp',arm64_compatible:true,host_compatible:true,vendor:'Google',description:'Google ACP agent'},
        {id:'vtcode',name:'vtcode',tier:'discovered',source:'acp_registry',installed:false,enabled:false,binary_path:'',registry_version:'0.2.0',protocol:'acp',arm64_compatible:false,host_compatible:false,vendor:'VT',install_hint:'npm install -g vtcode',description:'ARM64 incompatible ACP agent'},
      ],
      custom_clis:[{id:'local-headless',name:'本地 Headless',tier:'custom',source:'custom',custom:true,installed:true,enabled:false,binary_path:'/usr/local/bin/local-headless',protocol:'headless'}],
      acp_registry:{total_count:49,installed_acp_count:1,host_arch:'linux-aarch64',using_snapshot:!mock.synced,synced_at:mock.synced?${syncedAt}:null},
    });
    const realFetch=window.fetch.bind(window);
    window.fetch=async(input,opts={})=>{
      const url=String(input), method=opts.method||'GET';
      if(!url.startsWith('/api/')) return realFetch(input,opts);
      mock.calls.push({url,method});
      const json=value=>Response.json(value);
      if(url==='/api/bootstrap') return json(bootstrap());
      if(url==='/api/cli-discovery/sync-registry'&&method==='POST') { mock.synced=true; return json({ok:true,scan:discovery()}); }
      if(url.startsWith('/api/cli-discovery/toggle')&&method==='POST') {
        mock.geminiEnabled=!mock.geminiEnabled;
        return json({ok:true});
      }
      if(url.startsWith('/api/cli-discovery')) return json(discovery());
      if(url==='/api/builtin-agent') return json({enabled:false,configured:false,model:'',presets:[]});
      if(url==='/api/usage/summary') return json({quotas:[],exit_traffic:[],analytics:{days:7,totals:{},daily:[],by_engine:[],by_model:[],all_time_by_engine:[]}});
      if(url==='/api/subagents/harnesses') return json({harnesses:${JSON.stringify(engines)}});
      if(url==='/api/ui-prefs') return json({ui_prefs:{}});
      if(url==='/api/auth/status') return json({access_mode:'private',has_password:false,unlocked:true,username:'admin'});
      if(url==='/api/inbox') return json({items:[],pending_count:0});
      if(url==='/api/pc/sessions') return json({sessions:[]});
      return json({ok:true});
    };
  })();
  </script>`;
}

function startServer() {
  const mime = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png', '.woff2':'font/woff2', '.json':'application/json' };
  let app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  // 与既有 Chromium 回归一致，只在内存中暴露状态，绝不改写磁盘业务源码。
  app = app.replace('  init();', () => `  Object.assign(globalThis,{state,openCliDiscoverySheet,closeSheet,restoreCliChoice});\n  init();`);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<head>', '<head>' + pageHead());
      res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store' }).end(html);
      return;
    }
    if (url.pathname === '/static/app.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'], 'Cache-Control': 'no-store' }).end(app);
      return;
    }
    if (url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'] }).end('/* ACP 验收不使用 Service Worker 缓存。 */');
      return;
    }
    if (url.pathname.startsWith('/static/')) {
      const target = path.resolve(root, '.' + url.pathname.slice('/static'.length));
      if (target.startsWith(root + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile()) {
        res.writeHead(200, { 'Content-Type': mime[path.extname(target)] || 'application/octet-stream' }).end(fs.readFileSync(target));
        return;
      }
    }
    res.writeHead(404).end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function runBrowser(origin) {
  fs.mkdirSync(shotDir, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-registry-ui-'));
  const requestedBin = process.env.CHROMIUM_BIN || 'chromium';
  // 验收环境可能保留不可访问的 PATH 项；裸命令名优先复用仓库内 Chromium。
  const repoChromium = path.resolve(__dirname, '../bin/chromium');
  const bin = requestedBin === 'chromium' && fs.existsSync(repoChromium) ? repoChromium : requestedBin;
  const browser = spawn(bin, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--remote-debugging-pipe', '--window-size=1440,900', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => browser.kill('SIGKILL'), 110000);
  let ws;
  try {
    await once(browser, 'spawn');
    async function* replies() {
      let partial = '';
      for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
        const parts = (partial + chunk).split('\0'); partial = parts.pop();
        for (const item of parts) yield JSON.parse(item);
      }
    }
    const messages = replies();
    let id = 0;
    const runtimeErrors = [];
    async function call(method, params = {}, sessionId) {
      const callId = ++id;
      browser.stdio[3].write(JSON.stringify({ id: callId, method, params, sessionId }) + '\0');
      while (true) {
        const { value, done } = await messages.next();
        if (done) throw Error('浏览器管道关闭：' + method);
        if (value.method === 'Runtime.exceptionThrown') runtimeErrors.push(value.params.exceptionDetails?.exception?.description || value.params.exceptionDetails?.text || 'pageerror');
        if (value.method === 'Runtime.consoleAPICalled' && value.params.type === 'error') runtimeErrors.push(value.params.args.map(a => a.value ?? a.description ?? '').join(' '));
        if (value.id !== callId) continue;
        if (value.error) throw Error(method + ': ' + value.error.message);
        return value.result;
      }
    }
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const dev = (method, params = {}) => call(method, params, sessionId);
    async function evaluate(expression) {
      const result = await dev('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    async function until(test, label) {
      for (let i = 0; i < 200; i++) {
        if (await test()) return;
        await sleep(25);
      }
      throw Error(label);
    }
    async function navigate() {
      runtimeErrors.length = 0;
      await dev('Page.navigate', { url: origin });
      await until(() => evaluate('Boolean(window.acpMock && window.state && window.state.engines.length && window.state.engineAccounts?.codex)'), '页面或 bootstrap 未就绪');
    }
    async function coldStart(disabled) {
      await evaluate(`(() => {
        const ext={engine_id:'ext:gemini',id:'gemini',name:'Gemini CLI',vendor:'Google',binary:'/usr/local/bin/gemini',protocol:'acp',enabled:true,default_model:'gemini-2.5-pro',models:[{id:'gemini-2.5-pro',label:'Gemini 2.5 Pro'}],efforts:[]};
        localStorage.setItem('tailai_ui_prefs_v1',JSON.stringify({last_engine:'ext:gemini',last_model:'gemini-2.5-pro',last_effort:'',drawer_open:false,drawer_pinned:false,show_unauth_engines:false,show_local_gateways:false}));
        localStorage.setItem('tailai:shell:v17',JSON.stringify({engines:${JSON.stringify(engines)},workspaces:[{id:'demo',name:'验收空间',path:'/tmp/acp-registry'}],exits:[{id:'direct',name:'直连',short_name:'直连',mode:'direct'}],threads:[],builtinAgent:{enabled:false,configured:false,model:''},discoveredEngines:${disabled ? '[]' : '[ext]'}}));
        localStorage.setItem('acp-test-disabled',${disabled ? "'1'" : "'0'"});
      })()`);
      runtimeErrors.length = 0;
      await dev('Page.reload', { ignoreCache: true });
      await until(() => evaluate('Boolean(window.acpMock && window.state && window.state.engines.length && window.state.engineAccounts?.codex)'), '冷启动 bootstrap 未就绪');
      await sleep(120);
    }
    async function assertClean(label) {
      const errors = await evaluate('({console:window.acpConsoleErrors||[],page:window.acpPageErrors||[]})');
      assert.deepEqual(errors.console, [], label + ' console.error：' + errors.console.join(' | '));
      assert.deepEqual(errors.page, [], label + ' pageerror：' + errors.page.join(' | '));
      assert.deepEqual(runtimeErrors, [], label + ' Chromium Runtime 错误：' + runtimeErrors.join(' | '));
      const size = await evaluate('({scroll:document.documentElement.scrollWidth,inner:innerWidth})');
      assert.ok(size.scroll <= size.inner, label + ' 横向溢出 ' + size.scroll + '>' + size.inner);
    }
    async function openDiscovery(label) {
      await evaluate('window.openCliDiscoverySheet()');
      await until(() => evaluate("Boolean(document.querySelector('#cliRegistryStatus')&&document.querySelector('#cliDiscoveryList'))"), label + ' CLI 发现面板未加载');
    }
    async function filter(key, label) {
      await evaluate(`[...document.querySelectorAll('.cli-filter-pill')].find(b=>b.dataset.filter===${JSON.stringify(key)}).click()`);
      await until(() => evaluate(`document.querySelector('.cli-filter-pill[data-filter="${key}"]')?.getAttribute('aria-pressed')==='true'`), label + ' 筛选未激活');
    }
    async function search(text, label) {
      await evaluate(`(() => { const el=document.getElementById('cliDiscoverySearch'); el.value=${JSON.stringify(text)}; el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
      await sleep(40);
      assert.ok(await evaluate("Boolean(document.getElementById('cliDiscoveryList'))"), label + ' 搜索列表缺失');
    }
    await dev('Page.enable');
    await dev('Runtime.enable');
    await call('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    const viewports = [
      { name:'desktop_light', width:1440, height:900, theme:'light', shot:'desktop_light.png' },
      { name:'desktop_dark', width:1440, height:900, theme:'dark', shot:'desktop_dark.png' },
      { name:'ipad_light', width:768, height:1024, theme:'light', shot:'ipad_light.png' },
      { name:'mobile_dark', width:390, height:844, theme:'dark', shot:'mobile_dark.png' },
    ];
    for (const view of viewports) {
      await dev('Emulation.setDeviceMetricsOverride', { width:view.width, height:view.height, deviceScaleFactor:2, mobile:view.width <= 1024 });
      await dev('Emulation.setTouchEmulationEnabled', { enabled:view.width <= 1024 });
      await navigate();
      await coldStart(false);
      await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(view.theme)}`);
      assert.equal(await evaluate('window.state.selectedEngine'), 'ext:gemini', view.name + ' 已启用 ext:* 冷启动未恢复');
      assert.equal(await evaluate("window.state.discoveredEngines.some(e=>e.engine_id==='ext:gemini')"), true, view.name + ' 扩展执行器缓存未恢复');
      await openDiscovery(view.name);
      const initial = await evaluate("document.getElementById('cliRegistryStatus').innerText");
      assert.match(initial, /总扩展数\s*49/, view.name + ' 状态条缺少官方目录总数');
      assert.match(initial, /本机已装\s*1/, view.name + ' 状态条缺少本机已装数');
      assert.match(initial, /linux-aarch64/, view.name + ' 状态条缺少宿主架构');
      assert.match(initial, /内置快照/, view.name + ' 状态条缺少内置快照标记');

      // 同步按钮必须真实发出 POST，刷新状态条后显示东八区时间。
      await evaluate("document.getElementById('cliSyncRegistry').click()");
      await until(() => evaluate("document.getElementById('cliRegistryStatus')?.innerText.includes('同步(UTC+8)') && document.getElementById('cliRegistryStatus')?.innerText.includes('12-11 18:30')"), view.name + ' 同步后 UTC+8 状态条未更新');
      assert.equal(await evaluate("window.acpMock.calls.some(c=>c.url==='/api/cli-discovery/sync-registry'&&c.method==='POST')"), true, view.name + ' 未发出目录同步 POST');
      assert.doesNotMatch(await evaluate("document.getElementById('cliRegistryStatus').innerText"), /内置快照/, view.name + ' 同步后仍标记内置快照');

      // 搜索同时覆盖已安装与折叠目录项，并验证四档筛选及无匹配空态。
      await search('gemini', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 1, view.name + ' gemini 搜索过滤失败');
      assert.match(await evaluate("document.querySelector('#cliDiscoveryList').innerText"), /Gemini CLI/, view.name + ' gemini 搜索结果缺失');
      await search('vtcode', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 1, view.name + ' vtcode 搜索过滤失败');
      await search('', view.name);
      await filter('all', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 3, view.name + ' 全部筛选已安装直展数量错误');
      assert.equal(await evaluate("document.querySelectorAll('.cli-missing-fold .cli-row').length"), 2, view.name + ' 全部筛选未安装折叠数量错误（agy 与 vtcode）');
      await filter('installed', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 3, view.name + ' 已安装筛选失败');
      assert.equal(await evaluate("document.querySelectorAll('.cli-missing-fold').length"), 0, view.name + ' 已安装筛选仍保留未安装折叠组');
      await filter('acp', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 2, view.name + ' 官方 ACP 筛选失败');
      await filter('custom', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 1, view.name + ' 自定义筛选失败');
      assert.match(await evaluate("document.querySelector('#cliDiscoveryList').innerText"), /Headless/, view.name + ' Headless 徽标缺失');
      await search('definitely-no-such-agent', view.name);
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-row').length"), 0, view.name + ' 无匹配空态仍有结果');
      assert.match(await evaluate("document.querySelector('#cliDiscoveryList').innerText"), /没有匹配的 CLI/, view.name + ' 无匹配空态缺失');

      // ACP / ARM64 徽标、手动终端命令、复制绿勾，且绝不提供自动安装按钮。
      await search('', view.name);
      await filter('acp', view.name);
      const badges = await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-row')].map(r=>r.innerText)");
      assert.ok(badges.some(t => t.includes('Gemini CLI') && t.includes('ACP') && t.includes('ARM64 兼容')), view.name + ' ACP/ARM64 兼容徽标缺失');
      assert.ok(badges.some(t => t.includes('vtcode') && t.includes('ACP') && t.includes('不支持 ARM64') && t.includes('当前架构不兼容')), view.name + ' vtcode ARM64 警示徽标缺失');
      const vtcode = await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-row')].find(r=>r.dataset.cliId==='vtcode').innerText");
      assert.match(vtcode, /终端手动安装/, view.name + ' 手动安装提示缺失');
      assert.match(vtcode, /npm install -g vtcode/, view.name + ' 安装命令缺失');
      assert.equal(await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-row')].flatMap(r=>[...r.querySelectorAll('button')]).some(b=>/自动安装|一键安装|立即安装/.test(b.textContent))"), false, view.name + ' 存在禁止的自动安装按钮');
      await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-row')].find(r=>r.dataset.cliId==='vtcode').querySelector('.cli-copy-hint').click()");
      await until(() => evaluate("[...document.querySelectorAll('.cli-copy-hint')].some(b=>b.textContent.includes('✓'))"), view.name + ' 一键复制未出现 ✓ 反馈');
      assert.equal(await evaluate('navigator.clipboard.readText()'), 'npm install -g vtcode', view.name + ' 剪贴板安装命令不正确');

      // 已安装项启用后，目录刷新与 state.discoveredEngines 必须同步。
      await filter('installed', view.name);
      await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-row')].find(r=>r.dataset.cliId==='gemini').querySelector('.cli-actions button').click()");
      await until(() => evaluate("window.state.discoveredEngines.some(e=>e.engine_id==='ext:gemini')"), view.name + ' 启用后 discoveredEngines 未同步');
      await until(() => evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-row')].find(r=>r.dataset.cliId==='gemini')?.querySelector('.cli-actions button')?.textContent.includes('已启用')"), view.name + ' 启用按钮状态未刷新');
      assert.equal(await evaluate("window.acpMock.calls.some(c=>c.url==='/api/cli-discovery/toggle'&&c.method==='POST')"), true, view.name + ' 未发出启停 POST');

      await filter('acp', view.name);

      // 元素级防裁切：目录行、操作按钮和终端命令条必须完整落在弹窗内容宽度内。
      const clipping = await evaluate(`(() => {
        const sheet = document.getElementById('sheetBody').getBoundingClientRect();
        const selectors = ['.cli-discovery-row', '.cli-discovery-row .cli-actions', '.cli-install-hint'];
        const violations = [];
        for (const el of document.querySelectorAll('#sheetBody .cli-discovery-row, #sheetBody .cli-discovery-row .cli-actions, #sheetBody .cli-install-hint')) {
          const style = getComputedStyle(el);
          if (!el.getClientRects().length || style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = el.getBoundingClientRect();
          const selector = selectors.find(s => el.matches(s));
          if (rect.width <= 0 || rect.left < sheet.left - 1 || rect.right > sheet.right + 1) {
            violations.push({cliId: el.closest('.cli-discovery-row')?.dataset.cliId || '', selector, left: rect.left, right: rect.right, width: rect.width, sheetLeft: sheet.left, sheetRight: sheet.right});
          }
        }
        return violations;
      })()`);
      assert.deepEqual(clipping, [], view.name + ' CLI 目录元素横向裁切：' + JSON.stringify(clipping));
      assert.equal(await evaluate("document.querySelectorAll('#cliDiscoveryList .cli-discovery-row').length"), 2, view.name + ' 防裁切检查缺少 ACP 目录行');
      assert.equal(await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-discovery-row .cli-actions')].filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').length"), 2, view.name + ' 防裁切检查缺少可见操作按钮');
      assert.equal(await evaluate("[...document.querySelectorAll('#cliDiscoveryList .cli-install-hint')].filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden').length"), 1, view.name + ' 防裁切检查缺少可见终端命令条');

      // 同步时间必须完整显示，不能由 CSS 文本省略号隐藏。
      const syncText = await evaluate(`(() => {
        const strong = [...document.querySelectorAll('#cliRegistryStatus .cli-registry-stat strong')].find(el => el.closest('.cli-registry-stat')?.querySelector('.cli-registry-label')?.textContent === '同步(UTC+8)');
        return strong ? {text: strong.textContent, scrollWidth: strong.scrollWidth, clientWidth: strong.clientWidth} : null;
      })()`);
      assert.equal(syncText?.text, '12-11 18:30', view.name + ' 东八区同步时间文案不完整');
      assert.ok(syncText.scrollWidth <= syncText.clientWidth + 1, view.name + ' 同步时间文本被截断：' + JSON.stringify(syncText));

      // 等复制提示消失，避免 toast 遮挡终端安装命令条。
      await until(() => evaluate("document.getElementById('uxToast')?.hidden === true"), view.name + ' 复制提示未消失');
      if (view.width <= 640) {
        await evaluate("document.querySelector('#cliDiscoveryList .cli-install-hint').scrollIntoView({block:'center'})");
      } else {
        await evaluate("document.getElementById('cliSyncRegistry').scrollIntoView({block:'start'})");
      }
      await sleep(120);
      await assertClean(view.name + ' ACP 面板');
      const screenshot = await dev('Page.captureScreenshot', { format:'png', fromSurface:true, captureBeyondViewport:false });
      fs.writeFileSync(path.join(shotDir, view.shot), Buffer.from(screenshot.data, 'base64'));

      // 扩展停用后再次冷启动：缓存中无 ext:gemini，必须安全回退到原生核心引擎。
      await coldStart(true);
      const fallback = await evaluate('window.state.selectedEngine');
      assert.ok(['codex', 'agy'].includes(fallback) && !fallback.startsWith('ext:'), view.name + ' 停用扩展回退错误：' + fallback);
      assert.equal(await evaluate("window.state.discoveredEngines.some(e=>e.engine_id==='ext:gemini')"), false, view.name + ' 停用扩展仍出现在 discoveredEngines');
      await assertClean(view.name + ' 停用冷启动');
      console.log('PASS ' + view.name + ' ' + view.width + '×' + view.height + ' ' + view.theme + '：同步/搜索/筛选/徽标/复制/启停/冷启动恢复与停用回退');
    }
    console.log('ACP Registry Chromium 四端 4/4 全绿；截图目录 ' + shotDir);
  } finally {
    clearTimeout(timer);
    try { ws?.close(); } catch (_) {}
    try { browser.kill('SIGKILL'); } catch (_) {}
    try { browser.stdio[3].destroy(); browser.stdio[4].destroy(); } catch (_) {}
    try { await closed; } catch (_) {}
    fs.rmSync(profile, { recursive:true, force:true, maxRetries:3 });
  }
}

(async () => {
  let server;
  try {
    server = await startServer();
    await runBrowser('http://127.0.0.1:' + server.address().port + '/');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (server) { server.close(); server.closeAllConnections(); }
  }
})();
