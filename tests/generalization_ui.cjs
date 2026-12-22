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
const read = file => fs.readFileSync(path.join(staticDir, file), 'utf8');
const viewports = [[1440,900,'light'],[1440,900,'dark'],[1024,768,'light'],[820,1180,'light'],[390,844,'light'],[320,640,'light']];

// 通用化面板：mock 的 bootstrap 覆盖 9 项新字段与出口、工作区、渠道，用量页覆盖余额、通用网关和多用户。
const bootstrap = {
  threads:[], engine_accounts:{}, context_windows:{}, engines:[],
  workspaces:[{id:'demo', name:'测试项目', path:'/test/demo'}],
  exits:[
    {id:'oracle_sg', name:'Oracle SG', short_name:'新加坡直出', mode:'direct'},
    {id:'vmrack_us', name:'VMRACK L2 美国', short_name:'VMRACK L2', mode:'socks5', upstream_host:'127.0.0.1', upstream_port:1080},
  ],
  custom_providers:[{id:'custom_deepseek', name:'DeepSeek 官方', has_key:true, base_url:'https://api.deepseek.com/v1', models:['deepseek-chat']}],
  remote_quota_presets:[
    {id:'air_outer', name:'Air Outer', default_method:'GET', default_auth_type:'bearer'},
    {id:'openai_billing', name:'OpenAI Billing', default_method:'GET', default_auth_type:'bearer'},
    {id:'deepseek', name:'DeepSeek', default_method:'GET', default_auth_type:'bearer'},
    {id:'custom', name:'自定义 JSON 字段映射', default_method:'GET', default_auth_type:'bearer'},
  ],
  provider_presets:[{id:'deepseek', name:'DeepSeek', base_url:'https://api.deepseek.com/v1', default_model:'deepseek-chat'}],
  local_title_models:[{id:'lfm25-q8_0', name:'LFM2.5-350M · 极速档'},{id:'qwen35-q4_0', name:'Qwen3.5-0.8B · 稳准档'}],
  model_metadata_overrides:{}, local_gateways:[], gateway_plugin_config:{}, custom_exits:{}, admin_panel_url:'',
  workbench_customization:{admin_panel_url:'', custom_pty_logins:[], extra_skill_dirs:{}, extra_auth_domains:[],
    translate_mode:'google', translate_provider:'', translate_model:'', translate_exit:'', subagent_aliases:{}},
  ui_prefs:{show_local_gateways:true},
};
const usage = {
  quotas:[], exit_traffic:[], analytics:{days:7, totals:{total_tokens:1200,today_tokens:20,cache_hit_pct:50,cached_tokens:10,cost_usd:1.2,turns:3}, daily:[], by_engine:[], by_model:[], all_time_by_engine:{}},
  custom_providers:[{id:'custom_remote', name:'远端余额渠道', has_key:true, base_url:'https://api.example.com/v1', masked_key:'已保存',
    models:['demo'], remote_quota:{ok:true, balance_only:true, remaining:42.5, remaining_text:'$42.50', currency:'USD', period_key:'monthly'}}],
  gateways:{
    sub2api:{imported_count:2, groups:[], health:{normal:2}, today:{requests:3, cost:0.2, tokens:100},
      users:[{name:'htw', balance:12.5, subscriptions:[{name:'Pro', windows:[{period:'daily', used:1, limit:10}]}]},
        {name:'alice', balance:8.25, subscriptions:[]}]},
    generic:[{id:'ollama', name:'本机 Ollama', protocol:'openai', url:'http://127.0.0.1:11434/v1', ok:true, model_count:3, imported_count:1}],
  },
};

async function scenario(viewport) {
  const [width, , theme] = viewport;
  const deep = (width === 1440 && theme === 'light') || width === 390;
  const one = selector => document.querySelector(selector);
  function check(ok, message) { if (!ok) throw Error(message); }
  async function waitFor(probe, message) {
    for (const end = Date.now() + 7000; Date.now() < end;) {
      if (await probe()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error('等待超时：' + (typeof message === 'function' ? message() : message));
  }
  function click(selector) {
    const node = one(selector);
    check(node && node.getClientRects().length && !node.disabled, '控件不可用：' + selector);
    node.scrollIntoView({block:'nearest'});
    node.click();
  }
  function expand(selector) {
    const node = one(selector);
    check(node, '折叠区不存在：' + selector);
    if (node.tagName === 'DETAILS') node.open = true;
    check(node.open !== false, '折叠区无法展开：' + selector);
    return node;
  }
  function setField(form, name, value) {
    const field = form.elements[name];
    check(field, '表单字段缺失：' + name);
    field.value = value;
  }
  function fontAudit(root) {
    const bad = [];
    for (const node of root.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea')) {
      if (!node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') continue;
      const size = parseFloat(getComputedStyle(node).fontSize);
      if (size < 16) bad.push((node.name || node.id || node.tagName) + ':' + size);
    }
    check(!bad.length, '窄屏折叠区字号不足 16px：' + bad.slice(0, 5).join('，'));
  }
  function noOverflow(label) {
    const doc = document.documentElement.scrollWidth - (innerWidth + 1);
    check(doc <= 0, label + ' 页面横向溢出 ' + doc + 'px');
    const pane = one('#settingsPane');
    if (pane) {
      const px = pane.scrollWidth - (pane.clientWidth + 2);
      check(px <= 0, label + ' 设置面板横向溢出 ' + px + 'px');
    }
  }

  check(document.documentElement.dataset.theme === theme, '主题未按预期生效：' + theme);
  function openSettings() {
    if (one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false') click('#toggleSidebarBtn');
    click('#sideSettingsBtn');
    return waitFor(() => one('#settingsPane') && one('#settingsPane').dataset.tab === 'general', '设置未打开常规分组');
  }
  function openTab(tab) {
    click('[data-settings-tab="' + tab + '"]');
    return waitFor(() => one('#settingsPane').dataset.tab === tab, '设置分组未切换：' + tab);
  }

  async function deepSettings(tab) {
    if (tab === 'general') {
      const form = one('form[data-wb-translate-form]');
      check(form, '翻译设置表单缺失');
      const mode = form.querySelector('select[name="translate_mode"]');
      check(mode, '翻译模式选择器缺失');
      mode.value = 'provider';
      form.requestSubmit();
      await waitFor(() => {
        const cur = one('form[data-wb-translate-form]');
        return Boolean(cur) && cur !== form && Boolean(one('#translateConfigFold')?.open) &&
          one('#translateConfigFold select[name="translate_mode"]')?.value === 'provider';
      }, '翻译设置未保存为 provider');
      return;
    }
    if (tab === 'auth') {
      await waitFor(() => {
        const btn = one('[data-gw-action="discover"]');
        return Boolean(btn) && !btn.disabled;
      }, '网关发现按钮未就绪');
      click('[data-gw-action="discover"]');
      await waitFor(() => one('[data-gw-tab="generic"]'), '通用网关页签未出现');
      click('[data-gw-tab="generic"]');
      await waitFor(() => {
        const btn = one('[data-gw-import-local="ollama"]');
        return Boolean(btn) && btn.getClientRects().length > 0;
      }, '通用网关一键导入按钮未显示');
      click('[data-gw-import-local="ollama"]');
      await waitFor(() => {
        const btn = one('[data-gw-import-local="ollama"]');
        return Boolean(btn) && !btn.disabled;
      }, '本机网关导入未完成');

      click('[data-provider-preset="deepseek"]');
      await waitFor(() => one('#cpNameInp')?.value === 'DeepSeek', '供应商预设未填充渠道名称');

      expand('#remoteQuotaDetails');
      const presetSel = one('#cpRqPresetSel');
      check(presetSel, '远端额度预设选择器缺失');
      presetSel.value = 'custom';
      presetSel.dispatchEvent(new Event('change', {bubbles: true}));
      await waitFor(() => Boolean(one('#cpRqTotalPathInp')) && one('#remoteQuotaDetails')?.open === true, '自定义额度字段未展开');

      click('#testRemoteQuotaBtn');
      await waitFor(() => (one('#cpRqTestResult')?.textContent || '').includes('$88.50'), '远端余额测试未返回 $88.50');

      // 余额测试改动了自定义额度草稿；这里收起渠道预设表单让页面回到干净态，
      // 否则随后切到 network 页会被设置未保存离开拦截弹窗挡住。
      click('#closeCustomFormBtn');
      await waitFor(() => !one('#customProviderForm'), '渠道预设表单未收起');

      const metaForm = one('form[data-model-meta-form]');
      check(metaForm, '模型元数据表单缺失');
      setField(metaForm, 'model_id', 'demo-x');
      setField(metaForm, 'context_window', '64000');
      metaForm.elements.reasoning.checked = true;
      metaForm.elements.image.checked = true;
      metaForm.requestSubmit();
      await waitFor(() => one('[data-del-model-meta="demo-x"]'), '模型覆盖未出现在列表');
      click('[data-del-model-meta="demo-x"]');
      await waitFor(() => !one('[data-del-model-meta="demo-x"]'), '模型覆盖未删除');

      const gwForm = one('form[data-local-gw-form]');
      check(gwForm, '本机网关表单缺失');
      setField(gwForm, 'name', 'Ollama');
      setField(gwForm, 'url', 'http://127.0.0.1:11434/v1');
      gwForm.requestSubmit();
      expand('#localGatewaysFold');
      await waitFor(() => one('[data-del-local-gw]'), '本机网关未出现在列表');
      click('[data-del-local-gw]');
      await waitFor(() => !one('[data-del-local-gw]'), '本机网关未删除');

      const pluginForm = one('form[data-gw-plugin-form]');
      check(pluginForm, '网关插件配置表单缺失');
      setField(pluginForm, 'panel_url', 'http://127.0.0.1:18788');
      pluginForm.requestSubmit();
      await waitFor(() => {
        const cur = one('form[data-gw-plugin-form]');
        return Boolean(cur) && cur !== pluginForm &&
          cur.querySelector('input[name="panel_url"]')?.value === 'http://127.0.0.1:18788';
      }, '网关插件配置未保存');
      return;
    }
    if (tab === 'network') {
      check(!one('[data-del-exit="oracle_sg"]'), '默认直连出口不应出现隐藏/删除按钮');
      const form = one('form[data-custom-exit-form]');
      check(form, '自定义出口表单缺失');
      setField(form, 'id', 'corp_http');
      setField(form, 'mode', 'http');
      setField(form, 'upstream_host', '127.0.0.1');
      setField(form, 'upstream_port', '8080');
      form.requestSubmit();
      await waitFor(() => one('[data-del-exit="corp_http"]'), '自定义出口未出现在列表');
      click('[data-del-exit="corp_http"]');
      await waitFor(() => !one('[data-del-exit="corp_http"]'), '自定义出口未删除');
      return;
    }
    if (tab === 'system') {
      const form = one('form[data-wb-custom-form]');
      check(form, '高级通用化配置表单缺失');
      setField(form, 'admin_panel_url', 'https://panel.demo.test/');
      setField(form, 'extra_skill_dirs', 'demo=skills/demo');
      setField(form, 'extra_auth_domains', 'auth.demo.test');
      setField(form, 'subagent_aliases', 'fast=codex');
      form.requestSubmit();
      await waitFor(() => one('#settingsPane .setting-link-card'), '管理台外链卡片未出现');

      const ptyForm = one('form[data-pty-login-form]');
      check(ptyForm, '终端快捷登录表单缺失');
      setField(ptyForm, 'id', 'ops');
      setField(ptyForm, 'label', '登运维');
      setField(ptyForm, 'cmd', 'bash -l');
      ptyForm.requestSubmit();
      await waitFor(() => one('#ptyLoginGrid [data-pty-login="custom:ops"]'), '终端快捷登录按钮未生成');
      check(!one('#ptyLoginGrid [data-pty-login="wps"]'), 'PTY 网格不应出现 wps');
      await waitFor(() => one('[data-del-pty-login="ops"]'), '快捷登录删除按钮未出现');
      click('[data-del-pty-login="ops"]');
      await waitFor(() => !one('#ptyLoginGrid [data-pty-login="custom:ops"]'), '终端快捷登录未删除');
    }
  }

  const folds = {
    general:['#translateConfigFold'],
    auth:['#independentApiSection', '#remoteQuotaDetails', '#modelMetadataFold', '#localGatewaysFold'],
    network:['#customExitsFold'],
    system:['#workbenchCustomFold'],
  };
  await openSettings();
  for (const [tab, selectors] of Object.entries(folds)) {
    await openTab(tab);
    if (tab === 'auth') {
      // 已有渠道时新建渠道表单默认收起，先展开 API 区再点「新增 API 渠道」露出表单内的额度折叠区。
      expand('#independentApiSection');
      if (!one('#remoteQuotaDetails') && one('#openNewChannelFormBtn')) click('#openNewChannelFormBtn');
      await waitFor(() => one('#remoteQuotaDetails'), '新建渠道表单未展开');
    }
    const nodes = selectors.map(expand);
    if (tab === 'auth') {
      const preset = one('[data-provider-preset="deepseek"]');
      check(preset && preset.textContent.includes('DeepSeek'), 'DeepSeek 供应商预设缺失');
    }
    if (tab === 'general') {
      check(one('#autoTitleEngineSel')?.textContent.includes('自动优先 · 按已配置渠道回退'), '标题总结默认渠道文案缺失');
    }
    if (tab === 'system') {
      check(!one('.setting-link-card'), '管理台外链卡片不应出现');
      check(!one('#ptyLoginGrid [data-pty-login="wps"]'), 'PTY 网格不应出现 wps');
    }
    noOverflow(tab);
    if (width <= 768) nodes.forEach(fontAudit);
    if (deep) await deepSettings(tab);
  }

  click('#sheetCloseBtn');
  await waitFor(() => one('#sheetOverlay').hidden, '设置未关闭');
  // 窄屏顶栏只保留「新建对话」与「更多」，用量入口收进更多菜单。
  if (width <= 640) {
    click('#topMoreBtn');
    await waitFor(() => one('#sheetBody .top-more-item[data-more-proxy="topUsageBtn"]'), '更多菜单用量入口未出现');
    click('#sheetBody .top-more-item[data-more-proxy="topUsageBtn"]');
  } else {
    click('#topUsageBtn');
  }
  await waitFor(() => one('#sheetTitle')?.textContent === '用量与配额', '用量页未打开');
  await waitFor(() => document.body.innerText.includes('$42.50') && document.body.innerText.includes('alice'), '用量页数据未渲染');
  const text = document.body.innerText;
  for (const label of ['远端实时余额', '$42.50', '本机 Ollama', 'alice']) check(text.includes(label), '用量页缺少：' + label);
  check(document.querySelectorAll('.remote-quota-box.is-balance .quota-bar-track').length === 0, '余额模式不应绘制进度条');
  noOverflow('用量页');
  check(window.__generalizationErrors.length === 0, '全局错误：' + window.__generalizationErrors.join(' | '));
}

async function verify(viewport) {
  const [width, height, theme] = viewport;
  const sockets = new Set(), eventSockets = new Set();
  const result = Promise.withResolvers();
  const st = structuredClone(bootstrap);
  const bundle = read('app.js');
  assert.equal((bundle.match(/^  init\(\);$/gm) || []).length, 1, '前端初始化入口应唯一');
  const script = bundle.replace(/^  init\(\);$/m, () =>
    `  init().then(() => (${scenario.toString()})(${JSON.stringify(viewport)}))` +
    ".then(() => window.generalizationTestReport('通过'), e => window.generalizationTestReport((e.stack || String(e)) + " +
    "(window.__generalizationErrors.length ? '\\n全局错误：' + window.__generalizationErrors.join(' | ') : '')));");
  const page = read('index.html').replace('<head>', `<head><script>
    localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
    window.__generalizationErrors = [];
    window.generalizationTestReport = text => fetch('/fixture/result', {method:'POST', body:text});
    addEventListener('error', e => { if (e.message || e.error) __generalizationErrors.push(String(e.message || e.error)); });
    addEventListener('unhandledrejection', e => __generalizationErrors.push(String(e.reason?.stack || e.reason)));
  </script>`);
  const types = {'.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png',
    '.woff2':'font/woff2', '.html':'text/html; charset=utf-8', '.webmanifest':'application/manifest+json'};
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const method = req.method || 'GET';
    const json = data => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      const reqBody = () => { try { return body ? JSON.parse(body) : {}; } catch { return {}; } };
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/api/auth/status') return json({unlocked:true, has_password:false});
      if (pathname === '/api/bootstrap') return json(st);
      if (pathname === '/api/usage/summary') return json(usage);
      if (pathname === '/api/ui-prefs') return json({ui_prefs:{}});
      if (pathname === '/api/gateways/discover') return json({ok:true, magpie:{ok:false}, sub2api:{ok:false},
        generic:[{id:'ollama', name:'本机 Ollama', url:'http://127.0.0.1:11434/v1', protocol:'openai', ok:true, model_count:3, imported_count:0}],
        plugin_config:{}});
      if (pathname === '/api/gateways/import' && method === 'POST') {
        const payload = reqBody();
        assert.equal(payload.source, 'local_gateway', '本机网关导入来源不正确');
        assert.equal(payload.gateway_id, 'ollama', '本机网关导入目标不正确');
        return json({ok:true, custom_providers:st.custom_providers, gateway_bindings:{}, engine_accounts:{}, engines:[]});
      }
      if (pathname === '/api/custom-providers/test-remote-quota' && method === 'POST')
        return json({ok:true, remote_quota:{ok:true, balance_only:true, remaining:88.5, remaining_text:'$88.50',
          period_key:'total', period_label:'累计'}});
      if (pathname === '/api/settings/exits' && method === 'POST') {
        const payload = reqBody();
        const exit = {id:payload.id, name:payload.name || payload.id, mode:payload.mode || 'socks5'};
        if (payload.upstream_host) exit.upstream_host = payload.upstream_host;
        if (payload.upstream_port) exit.upstream_port = payload.upstream_port;
        st.exits = st.exits.filter(item => item.id !== exit.id).concat(exit);
        st.custom_exits[exit.id] = {mode:exit.mode, upstream_host:exit.upstream_host || '',
          upstream_port:exit.upstream_port || ''};
        return json({ok:true, exits:st.exits, custom_exits:st.custom_exits});
      }
      if (pathname.startsWith('/api/settings/exits/') && method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/settings/exits/'.length));
        st.exits = st.exits.filter(item => item.id !== id);
        delete st.custom_exits[id];
        return json({ok:true, exits:st.exits, custom_exits:st.custom_exits});
      }
      if (pathname === '/api/settings/model-metadata' && method === 'POST') {
        const payload = reqBody();
        assert.ok(!Object.hasOwn(payload, 'image'), '模型元数据不应提交 image 布尔字段');
        assert.ok(Array.isArray(payload.input), '模型元数据 input 应为数组');
        st.model_metadata_overrides[payload.model_id] = {context_window:payload.context_window,
          max_tokens:payload.max_tokens, reasoning:payload.reasoning === true, input:payload.input};
        return json({ok:true, overrides:st.model_metadata_overrides});
      }
      if (pathname.startsWith('/api/settings/model-metadata/') && method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/settings/model-metadata/'.length));
        delete st.model_metadata_overrides[id];
        return json({ok:true, overrides:st.model_metadata_overrides});
      }
      if (pathname === '/api/settings/local-gateways' && method === 'POST') {
        const payload = reqBody();
        if (Array.isArray(payload.local_gateways)) st.local_gateways = payload.local_gateways;
        if (payload.gateway_plugin_config && typeof payload.gateway_plugin_config === 'object')
          st.gateway_plugin_config = {...st.gateway_plugin_config, ...payload.gateway_plugin_config};
        return json({ok:true, local_gateways:st.local_gateways, gateway_plugin_config:st.gateway_plugin_config});
      }
      if (pathname === '/api/settings/workbench-customization' && method === 'POST') {
        const payload = reqBody();
        st.workbench_customization = {...st.workbench_customization, ...payload};
        st.admin_panel_url = st.workbench_customization.admin_panel_url || '';
        return json({ok:true, workbench_customization:st.workbench_customization,
          admin_panel_url:st.admin_panel_url, local_title_models:st.local_title_models});
      }
      if (pathname.startsWith('/api/')) return json({});
      if (pathname === '/') return res.writeHead(200, {'Content-Type':'text/html'}).end(
        `<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:${width}px;height:${height}px"></iframe></body>`);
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

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-generalization-ui-'));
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
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 30000);
    await result.promise;
    console.log(viewport.join('×') + ' 通用化设置折叠区与用量页通过');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    if (exited) await exited;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:3});
  }
}

(async () => {
  for (const viewport of viewports) await verify(viewport);
})().catch(err => { console.error(err); process.exitCode = 1; });
