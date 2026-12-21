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

// 静态源码契约：移除蓝绿部署展示文案，保留 slot_redirect 静默重连兼容。
const source20 = read('src/20_messages_modes.js');
assert.ok(!source20.includes('bluegreen_deploy.sh'), '20_messages_modes.js 不应再出现 bluegreen_deploy.sh');
assert.ok(!source20.includes('蓝绿发布'), '20_messages_modes.js 不应再出现蓝绿发布文案');
const source50 = read('src/50_live_sessions.js');
assert.ok(source50.includes("msg.type==='slot_redirect'"), '50_live_sessions.js 应保留 slot_redirect 兼容');
const source95 = read('src/95_branch_view.js');
assert.ok(source95.includes("event.type === 'slot_redirect'"), '95_branch_view.js 应保留 slot_redirect 兼容');
const bundleSource = read('app.js');
assert.ok(!bundleSource.includes('bluegreen_deploy.sh'), '构建产物不应暴露 bluegreen_deploy.sh');
assert.ok(bundleSource.includes('slot_redirect'), '构建产物应保留 slot_redirect 兼容');

const localRuntime = {
  profile: 'local',
  capabilities: {
    profile: 'local',
    show_exits: false,
    show_pc_bridge: false,
    show_admin_panel: false,
    local_fs_picker: true,
    local_preview_annotate: true,
    allow_local_no_auth: true,
  },
};
const vpsRuntime = {
  profile: 'vps',
  capabilities: {
    profile: 'vps',
    show_exits: true,
    show_pc_bridge: true,
    show_admin_panel: true,
    local_fs_picker: true,
    local_preview_annotate: true,
    allow_local_no_auth: false,
  },
};

function makeBootstrap(runtime) {
  return {
    runtime,
    threads: [], engine_accounts: {}, context_windows: {}, engines: [],
    workspaces: [{id: 'demo', name: '测试项目', path: '/test/demo'}],
    exits: [
      {id: 'oracle_sg', name: 'Oracle SG', short_name: '新加坡直出', mode: 'direct'},
      {id: 'vmrack_us', name: 'VMRACK L2 美国', short_name: 'VMRACK L2', mode: 'socks5'},
    ],
    custom_providers: [], remote_quota_presets: [], provider_presets: [],
    local_title_models: [], model_metadata_overrides: {}, local_gateways: [],
    gateway_plugin_config: {}, custom_exits: {}, admin_panel_url: 'https://panel.example.test/',
    workbench_customization: {
      admin_panel_url: 'https://panel.example.test/', custom_pty_logins: [], extra_skill_dirs: {},
      extra_auth_dirs: {}, extra_auth_domains: [], subagent_aliases: {}, translate_mode: 'google',
    },
    ui_prefs: {},
  };
}

const viewports = [[1440, 900], [390, 844]];

async function scenario(config) {
  const {profile, width} = config;
  const one = selector => document.querySelector(selector);
  const many = selector => Array.from(document.querySelectorAll(selector));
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
    node.scrollIntoView({block: 'nearest'});
    node.click();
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
  function openSettings() {
    if (one('#toggleSidebarBtn').getAttribute('aria-expanded') === 'false') click('#toggleSidebarBtn');
    click('#sideSettingsBtn');
    return waitFor(() => one('#settingsPane') && one('#settingsPane').dataset.tab === 'general', '设置未打开常规分组');
  }
  function openTab(tab) {
    click('[data-settings-tab="' + tab + '"]');
    return waitFor(() => one('#settingsPane')?.dataset.tab === tab, '设置分组未切换：' + tab);
  }

  await waitFor(() => Boolean(window.__tailaiHasCap), '运行时能力函数未挂载');
  check(document.documentElement.dataset.runtimeProfile === profile, '<html data-runtime-profile> 不是 ' + profile);

  if (profile === 'local') {
    check(window.__tailaiHasCap('show_exits') === false, 'local 模式 show_exits 应为 false');
    check(window.__tailaiHasCap('show_pc_bridge') === false, 'local 模式 show_pc_bridge 应为 false');
    check(window.__tailaiHasCap('show_admin_panel') === false, 'local 模式 show_admin_panel 应为 false');
    check(window.__tailaiHasCap('local_fs_picker') === true, 'local 模式 local_fs_picker 应为 true');
    check(window.__tailaiHasCap('allow_local_no_auth') === true, 'local 模式 allow_local_no_auth 应为 true');
  } else {
    check(window.__tailaiHasCap('show_exits') === true, 'vps 模式 show_exits 应为 true');
    check(window.__tailaiHasCap('show_pc_bridge') === true, 'vps 模式 show_pc_bridge 应为 true');
    check(window.__tailaiHasCap('show_admin_panel') === true, 'vps 模式 show_admin_panel 应为 true');
    check(window.__tailaiHasCap('allow_local_no_auth') === false, 'vps 模式 allow_local_no_auth 默认为 false');
  }

  await openSettings();

  if (profile === 'local') {
    check(!one('[data-settings-tab="network"]'), 'local 模式默认不应显示网络与本机页签');
    check(Boolean(one('[data-settings-tab="auth"]')), 'local 模式应保留模型与账号页签');
    check(Boolean(one('[data-settings-tab="general"]')), 'local 模式应保留通用与外观页签');
    const toggle = one('[data-local-server-toggle]');
    check(toggle && toggle.textContent.includes('显示高级/服务器选项'), 'local 模式底部缺少高级/服务器选项开关');
    check(document.body.innerText.includes('本地模式已隐藏服务器选项'), 'local 模式缺少明确收起提示');
    noOverflow('local 设置默认页');

    await openTab('system');
    check(!one('#settingsPane .setting-link-card'), 'local 模式默认不应显示管理工作台外链卡片');
    check(!one('#settingsPane').innerText.includes('管理工作台'), 'local 模式默认不应露出管理工作台文案');
    check(!many('#settingsPane label').some(label => label.textContent.includes('管理台外链 URL')), 'local 模式默认不应显示管理台外链 URL 输入项');
    check(!many('#settingsPane label').some(label => label.textContent.trim() === '出口'), 'local 模式默认不应显示终端登录出口选择器');

    click('[data-local-server-toggle]');
    await waitFor(() => one('[data-local-server-toggle]')?.getAttribute('aria-expanded') === 'true', '高级选项开关未展开');
    check(Boolean(one('[data-settings-tab="network"]')), '展开高级选项后应显示网络与本机页签');
    check(Boolean(one('#settingsPane .setting-link-card')), '展开高级选项后应显示管理工作台外链');
    check(many('#settingsPane label').some(label => label.textContent.includes('管理台外链 URL')), '展开高级选项后应显示管理台外链 URL 输入项');

    await openTab('network');
    check(Boolean(one('#exitNetworkCard')), '展开高级选项后应显示出口线路卡片');
    check(Boolean(one('#customExitsFold')), '展开高级选项后应显示自定义出口管理');
    check(one('#settingsPane').innerText.includes('本机连接'), '展开高级选项后应显示本机连接');
    noOverflow('local 设置展开页');

    // 从被隐藏页签收起高级选项时自动回退到首个可见页签，避免空白面板。
    click('[data-local-server-toggle]');
    await waitFor(() => one('#settingsPane')?.dataset.tab === 'general' && one('[data-local-server-toggle]')?.getAttribute('aria-expanded') === 'false', '收起高级选项后未回退到可见页签');
    check(!one('[data-settings-tab="network"]'), '收起高级选项后网络与本机页签应再次隐藏');

    // 直接验证能力函数：缺省按 vps 兜底，并可切回 local。
    window.__tailaiApplyRuntimeProfile({});
    check(document.documentElement.dataset.runtimeProfile === 'vps', '缺省 runtime 应回退 vps 画像');
    check(window.__tailaiHasCap('show_exits') === true, '缺省 runtime 应按 vps 能力兜底');
    window.__tailaiApplyRuntimeProfile({profile: 'local', capabilities: {profile: 'local', show_exits: false, show_pc_bridge: false, show_admin_panel: false}});
    check(document.documentElement.dataset.runtimeProfile === 'local', 'applyRuntimeProfile 未同步 html 标记为 local');
    check(window.__tailaiHasCap('show_exits') === false, 'applyRuntimeProfile 切回 local 后 show_exits 应为 false');
  } else {
    check(Boolean(one('[data-settings-tab="network"]')), 'vps 模式应显示网络与本机页签');
    check(!one('[data-local-server-toggle]'), 'vps 模式不应渲染本地高级选项开关');
    await openTab('network');
    check(Boolean(one('#exitNetworkCard')), 'vps 模式应显示出口线路卡片');
    check(Boolean(one('#customExitsFold')), 'vps 模式应显示自定义出口管理');
    check(one('#settingsPane').innerText.includes('本机连接'), 'vps 模式应显示本机连接');
    noOverflow('vps 设置网络页');
    await openTab('system');
    check(Boolean(one('#settingsPane .setting-link-card')), 'vps 模式应显示管理工作台外链卡片');
    check(many('#settingsPane label').some(label => label.textContent.includes('管理台外链 URL')), 'vps 模式应显示管理台外链 URL 输入项');
    noOverflow('vps 设置系统页');
  }
  check((window.__runtimeProfileErrors || []).length === 0, '全局错误：' + (window.__runtimeProfileErrors || []).join(' | '));
}

async function verify(profile, viewport) {
  const [width, height] = viewport;
  const runtime = profile === 'local' ? localRuntime : vpsRuntime;
  const sockets = new Set();
  const st = makeBootstrap(runtime);
  const result = Promise.withResolvers();
  const bundle = read('app.js');
  const entryPattern = /^  init\(\);$/m;
  assert.equal((bundle.match(/^  init\(\);$/gm) || []).length, 1, '前端初始化入口应唯一');
  const script = bundle.replace(entryPattern, () =>
    `  init().then(() => (${scenario.toString()})(${JSON.stringify({profile, width})}))` +
    ".then(() => window.runtimeProfileTestReport('通过'), e => window.runtimeProfileTestReport((e.stack || String(e)) + " +
    "(window.__runtimeProfileErrors?.length ? '\\n全局错误：' + window.__runtimeProfileErrors.join(' | ') : '')));");
  const page = read('index.html').replace('<head>', `<head><script>
    localStorage.setItem('tailai_theme', 'light');
    window.__runtimeProfileErrors = [];
    window.runtimeProfileTestReport = text => fetch('/fixture/result', {method:'POST', body:text});
    addEventListener('error', e => { if (e.message || e.error) __runtimeProfileErrors.push(String(e.message || e.error)); });
    addEventListener('unhandledrejection', e => __runtimeProfileErrors.push(String(e.reason?.stack || e.reason)));
  </script>`);
  const types = {'.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json'};
  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const method = req.method || 'GET';
    const json = data => res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/api/auth/status') return json({unlocked: true});
      if (pathname === '/api/bootstrap') return json(st);
      if (pathname === '/api/ui-prefs') return json({ui_prefs: {}});
      if (pathname.startsWith('/api/')) return json({});
      if (pathname === '/') return res.writeHead(200, {'Content-Type': 'text/html'}).end(
        `<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:${width}px;height:${height}px"></iframe></body>`);
      if (pathname === '/fixture/page') return res.writeHead(200, {'Content-Type': types['.html']}).end(page);
      if (pathname === '/static/app.js') return res.writeHead(200, {'Content-Type': types['.js']}).end(script);
      const file = path.resolve(staticDir, '.' + pathname.slice('/static'.length));
      if (!pathname.startsWith('/static/') || !file.startsWith(staticDir + path.sep) || !fs.statSync(file, {throwIfNoEntry: false})?.isFile())
        return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream'}).end(await fs.promises.readFile(file));
    } catch (err) {
      result.reject(err);
      res.destroy();
    }
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  });

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-runtime-profile-ui-'));
  let browser, exited, timer;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
    browser = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--window-size=1500,1250', '--user-data-dir=' + profileDir,
      'http://127.0.0.1:' + server.address().port], {stdio: 'ignore'});
    exited = new Promise(resolve => browser.once('close', code => {result.reject(Error('浏览器提前退出：' + code)); resolve();}));
    browser.once('error', result.reject);
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 30000);
    await result.promise;
    console.log(profile + ' ' + viewport.join('×') + ' 运行时画像显隐通过');
  } finally {
    clearTimeout(timer);
    browser?.kill();
    if (exited) await exited;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profileDir, {recursive: true, force: true, maxRetries: 3});
  }
}

(async () => {
  for (const viewport of viewports) await verify('local', viewport);
  for (const viewport of viewports) await verify('vps', viewport);
  console.log('运行时画像前端显隐与文案中性化测试全部通过');
})().catch(err => { console.error(err); process.exitCode = 1; });
