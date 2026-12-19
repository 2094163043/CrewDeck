'use strict';
// 三端无头 Chromium 验收：标准「用户名 + 密码」登录弹窗、密码显示切换、防爆破错误提示、设置页账号管理与退出登录。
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
const modules = [
  '00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '90_events_init',
];

async function scenario(theme) {
  const one = selector => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function waitFor(probe, message) {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      if (await probe()) return;
      await sleep(25);
    }
    throw Error('等待超时：' + message);
  }
  function checkNoOverflow(label) {
    const doc = document.documentElement;
    check(doc.scrollWidth <= doc.clientWidth + 1, `${label} 出现横向溢出：${doc.scrollWidth} > ${doc.clientWidth}`);
  }
  function checkInputFont16(selector, label) {
    const el = one(selector);
    if (!el || el.hidden || !el.getClientRects().length) return;
    const size = parseFloat(getComputedStyle(el).fontSize || '0');
    check(size >= 16, `${label} (${selector}) 计算字号过小：${size}px`);
  }

  applyTheme(theme);

  // 1. 首屏未登录（/api/bootstrap 401）应立即弹出标准「用户名 + 密码」登录弹窗。
  await waitFor(() => one('#lockOverlay') && !one('#lockOverlay').hidden, '登录弹窗未弹出');
  check(one('#unlockTitle').textContent.includes('登录'), '登录弹窗标题异常');
  check(one('#unlockUser') && one('#unlockUser').value === '', '公网未登录态不应预填管理员用户名');
  check(one('#unlockInput') && one('#unlockInput').type === 'password', '密码输入框初始应为密文');
  checkNoOverflow('登录弹窗');
  if (innerWidth <= 480) {
    checkInputFont16('#unlockUser', '手机端用户名输入');
    checkInputFont16('#unlockInput', '手机端密码输入');
  }

  // 2. 切换明文/密文按钮。
  one('#unlockTogglePwd').click();
  check(one('#unlockInput').type === 'text' && one('#unlockTogglePwd').textContent === '隐藏', '明文切换失败');
  one('#unlockTogglePwd').click();
  check(one('#unlockInput').type === 'password' && one('#unlockTogglePwd').textContent === '显示', '密文切换失败');

  // 3. 提交错误密码校验 403 与连续失败 429 提示。
  one('#unlockUser').value = 'admin';
  one('#unlockInput').value = 'wrong-pass-1';
  one('#unlockSubmitBtn').click();
  await waitFor(() => !one('#unlockErr').hidden && one('#unlockErr').textContent.includes('不正确'), '未展示错误密码提示');

  one('#unlockInput').value = 'trigger-rate-limit';
  one('#unlockSubmitBtn').click();
  await waitFor(() => !one('#unlockErr').hidden && one('#unlockErr').textContent.includes('尝试次数过多'), '未展示 429 防爆破提示');
  await waitFor(() => !one('#unlockSubmitBtn').disabled, '限流倒计时结束后未恢复登录按钮');

  // 4. 输入正确用户名与初始密码登录成功。
  one('#unlockUser').value = 'admin';
  one('#unlockInput').value = 'InitPass2026';
  one('#unlockSubmitBtn').click();
  await waitFor(() => one('#lockOverlay').hidden === true, '正确登录后锁屏弹窗未关闭');
  await waitFor(() => state.authInfo && state.authInfo.username === 'admin', '登录后认证状态未同步');
  checkNoOverflow('主界面');

  // 5. 打开设置 → 安全与管理（登录与访问控制），校验模式徽标、表单与按钮布局。
  openSettingsSheet('system');
  await waitFor(() => one('#passForm') && one('#authUserInp') && one('#curPassInp') && one('#passInp'), '设置页安全表单未渲染');
  check(one('#securityPaneBody').textContent.includes('公网密码模式'), '未展示 password 模式标签');
  check(one('#authLogoutBtn') && one('#authLogoutAllBtn'), '缺少退出登录 / 注销全部设备按钮');
  check(!one('#authDisableBtn'), 'password 模式不应显示关闭密码保护按钮');
  checkNoOverflow('设置页安全卡片');
  if (innerWidth <= 480) {
    checkInputFont16('#authUserInp', '设置页用户名');
    checkInputFont16('#curPassInp', '设置页当前密码');
    checkInputFont16('#passInp', '设置页新密码');
  }

  // 6. 不填当前密码直接点更新应给出前端明确提示；填完整后成功更新用户名和密码。
  one('#authUserInp').value = 'ops_admin';
  one('#passInp').value = 'NewStrongPass99';
  one('#authSaveBtn').click();
  await waitFor(() => !one('#authFormErr').hidden && one('#authFormErr').textContent.includes('当前密码'), '缺少当前密码校验提示');

  one('#curPassInp').value = 'InitPass2026';
  one('#authSaveBtn').click();
  await waitFor(() => one('#securityPaneBody').textContent.includes('ops_admin'), '用户名更新后未原地刷新');

  // 7. 点击「退出登录」应立即关闭设置抽屉并重新锁屏。
  one('#authLogoutBtn').click();
  await waitFor(() => !one('#lockOverlay').hidden, '退出登录后未弹出登录框');
  check(one('#unlockHint').textContent.includes('已退出当前设备') && one('#unlockHint').textContent.includes('重新登录'), '退出提示文案未更新');

  // 8. 用新用户名和新密码重新登录，然后切换模拟为 private 模式校验「关闭密码保护」。
  one('#unlockUser').value = 'ops_admin';
  one('#unlockInput').value = 'NewStrongPass99';
  one('#unlockSubmitBtn').click();
  await waitFor(() => one('#lockOverlay').hidden === true, '新账号密码登录失败');

  await fetch('/fixture/switch-private', {method: 'POST'});
  await loadBootstrap();
  openSettingsSheet('system');
  await waitFor(() => one('#authDisableBtn'), 'private 模式未展示关闭密码保护按钮');
  one('#curPassInp').value = 'NewStrongPass99';
  one('#authDisableBtn').click();
  await waitFor(() => one('#securityPaneBody').textContent.includes('内网模式') && one('#securityPaneBody').textContent.includes('未设密码'), '关闭密码保护后状态未刷新');
  checkNoOverflow('关闭密码保护后');
}

async function verify(viewport, theme) {
  const sockets = new Set();
  const result = Promise.withResolvers();
  let mode = 'password';
  let username = 'admin';
  let password = 'InitPass2026';
  let hasPassword = true;
  let unlocked = false;

  const authStatus = () => ({
    access_mode: mode,
    auth_required: mode === 'password' || hasPassword,
    has_password: hasPassword,
    has_passcode: hasPassword,
    unlocked: hasPassword ? unlocked : true,
    username: (hasPassword ? unlocked : true) ? username : '',
    can_disable_password: mode !== 'password',
    min_password_len: 8,
    retry_after: 0,
  });

  const bundle = process.env.USE_SRC_BUNDLE === '1'
    ? "(() => {\n  'use strict';\n" + modules.map(name => read('src/' + name + '.js')).join('') + '})();\n'
    : read('app.js');
  assert.equal(bundle.split('\n  init();').length, 2, '前端源码初始化入口应唯一');
  const script = bundle.replace('  init();', () =>
    `  init().catch(() => {}).then(() => (${scenario.toString()})(${JSON.stringify(theme)}))` +
    ".then(() => window.authTestReport('通过'), e => window.authTestReport(e.stack || String(e)));");
  const page = read('index.html').replace('<head>', `<head><script>
    window.authTestReport = text => fetch('/fixture/result',{method:'POST',body:text});
    addEventListener('error', e => { if(e.message) authTestReport('PAGE_ERROR: ' + e.message); });
    addEventListener('unhandledrejection', e => {
      const msg = String(e.reason && e.reason.message || e.reason || '');
      if (msg.includes('需要登录验证')) return;
      authTestReport('UNHANDLED: ' + msg);
    });
  </script>`);
  const types = {'.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png',
    '.woff2':'font/woff2', '.html':'text/html; charset=utf-8'};

  const server = http.createServer(async (req, res) => {
    const {pathname} = new URL(req.url, 'http://localhost');
    const json = (data, status = 200, extraHeaders = {}) =>
      res.writeHead(status, Object.assign({'Content-Type':'application/json'}, extraHeaders)).end(JSON.stringify(data));
    try {
      let body = '';
      for await (const part of req) body += part;
      if (pathname === '/fixture/result') {
        res.end();
        return body === '通过' ? result.resolve() : result.reject(Error(body));
      }
      if (pathname === '/fixture/switch-private') {
        mode = 'private';
        return json({ok: true});
      }
      if (pathname === '/api/auth/status') return json(authStatus());
      if (pathname === '/api/auth/login') {
        const payload = JSON.parse(body || '{}');
        if (payload.password === 'trigger-rate-limit') {
          return json({detail: '尝试次数过多，请 1 秒后再试'}, 429, {'Retry-After': '1'});
        }
        if (payload.username !== username || payload.password !== password) {
          return json({detail: '用户名或密码不正确'}, 403);
        }
        unlocked = true;
        return json({ok: true, username, auth: authStatus()});
      }
      if (pathname === '/api/auth/logout') {
        unlocked = false;
        return json({ok: true, auth: authStatus()});
      }
      if (pathname === '/api/auth/credentials') {
        if (hasPassword && !unlocked) return json({error: 'Locked', locked: true}, 401);
        const payload = JSON.parse(body || '{}');
        if (hasPassword && payload.current_password !== password) {
          return json({detail: '当前密码不正确'}, 403);
        }
        if (payload.disable_password) {
          if (mode === 'password') return json({detail: '公网密码模式禁止关闭'}, 400);
          hasPassword = false;
          unlocked = true;
          return json({ok: true, has_password: false, has_passcode: false, username, auth: authStatus()});
        }
        if (payload.username) username = String(payload.username).trim();
        if (payload.password) password = String(payload.password);
        hasPassword = true;
        unlocked = true;
        return json({ok: true, has_password: true, has_passcode: true, username, auth: authStatus()});
      }
      if (pathname.startsWith('/api/') && hasPassword && !unlocked) {
        return json({error: 'Locked', locked: true}, 401);
      }
      if (pathname === '/api/bootstrap') {
        return json({
          threads: [], workspaces: [{path: '/test/auth', name: '认证测试'}],
          exits: [], engine_accounts: {}, context_windows: {},
          engines: [{id: 'agy', name: 'AGY', logged_in: true, preset_models: []}],
          has_passcode: hasPassword,
          auth: authStatus(),
        });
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
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-auth-ui-'));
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
    timer = setTimeout(() => result.reject(Error('浏览器测试超时')), 45000);
    await result.promise;
    console.log(`${viewport.join('×')} [${theme}] 标准登录弹窗、防爆破提示、设置页改密与登出全流程通过`);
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
  const cases = [
    [[1440, 900], 'light'],
    [[1440, 900], 'dark'],
    [[1024, 768], 'light'],
    [[820, 1180], 'dark'],
    [[390, 844], 'light'],
    [[320, 640], 'dark'],
  ];
  for (const [vp, theme] of cases) await verify(vp, theme);
})().catch(err => { console.error(err); process.exitCode = 1; });
