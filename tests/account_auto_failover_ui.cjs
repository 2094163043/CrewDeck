'use strict';
// 说明：用真实 Chromium 在 6 组三端视口下，端到端验证额度用尽自动切号的界面行为。
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const STATIC_DIR = path.join(ROOT, 'static');
// 6 组视口：桌面明暗、窄桌面、平板、手机、极窄手机
const VIEWPORTS = [[1440, 900, 'light'], [1440, 900, 'dark'], [1024, 768, 'light'], [820, 1180, 'light'], [390, 844, 'light'], [320, 640, 'light']];
const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

// 模拟后端状态，切号刷新时原地修改活动账号
const mock = {
  engines: [{ id: 'agy', name: 'AGY (Gemini)', logged_in: true, default_exit: 'oracle_sg', preset_models: [{ id: '', label: 'AGY 默认模型' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }], discovered_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }], efforts: ['', 'low', 'medium', 'high', 'xhigh'] }],
  accounts: { agy: { active: 'default', items: [{ id: 'default', name: '5x' }, { id: 'acc2', name: '20X' }] } },
  threads: [{ id: 't1', title: '测试对话', workspace_dir: '/test/demo', preferred_engine: 'agy', preferred_model: 'gemini-4-neon', preferred_effort: 'xhigh', preferred_exit: 'oracle_sg', permission_mode: 'auto', last_status: 'running', running: true, updated_at: 1796620000 }],
  ui_prefs: { last_engine: 'agy', last_model: 'gemini-4-neon', last_effort: 'xhigh', auto_switch_account: true, prefer_expiring_credits: true }
};
const savedPrefs = [];
const eventSockets = new Set();
const threadSockets = new Set();
let viewport = VIEWPORTS[0];
let reportResolve = null;

// 读取原始请求体
function raw(req) { return new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); }); }
// 读取 JSON 请求体，解析失败按空对象处理
async function jsonBody(req) { try { return JSON.parse((await raw(req)) || '{}'); } catch (_) { return {}; } }
// 计算 WebSocket 握手校验值
function wsAccept(key) { return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'); }
// 按 RFC6455 发送文本帧，短帧与 16 位扩展长度两种头
function sendWsJson(socket, obj) {
  const data = Buffer.from(JSON.stringify(obj));
  const n = data.length;
  const head = n <= 125 ? Buffer.from([0x81, n]) : Buffer.from([0x81, 126, n >> 8, n & 255]);
  try { socket.write(Buffer.concat([head, data])); } catch (_) {}
}
function broadcast(set, obj) { for (const s of set) sendWsJson(s, obj); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  const send = (type, data) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(data); };
  const json = o => send('application/json; charset=utf-8', JSON.stringify(o));

  // 外层页面：按当前视口尺寸嵌入测试页
  if (p === '/') return send('text/html; charset=utf-8', `<body style="margin:0"><iframe src="/fixture/page" style="border:0;width:${viewport[0]}px;height:${viewport[1]}px"></iframe></body>`);

  // 测试页：注入主题、错误收集与结果上报
  if (p === '/fixture/page') {
    const html = fs.readFileSync(path.join(STATIC_DIR, 'index.html'), 'utf8');
    const boot = `<script>localStorage.setItem('theme','${viewport[2]}');window.__errs=[];window.testReport=t=>fetch('/fixture/result',{method:'POST',body:t});addEventListener('error',e=>e.message&&__errs.push(String(e.message)));addEventListener('unhandledrejection',e=>__errs.push(String(e.reason?.stack||e.reason)));</script>`;
    return send('text/html; charset=utf-8', html.replace('<head>', '<head>' + boot));
  }

  // 收集浏览器内场景的运行结果
  if (p === '/fixture/result') {
    const text = await raw(req);
    if (reportResolve) { const done = reportResolve; reportResolve = null; done(text); }
    return json({ ok: true });
  }

  if (p === '/fixture/saved-prefs') return json(savedPrefs);

  // 推送账号自动切换事件
  if (p === '/fixture/push-account-changed') {
    await jsonBody(req);
    mock.accounts.agy.active = 'acc2';
    broadcast(eventSockets, { type: 'engine_account_changed', engine: 'agy', auto_switched: true, preserve_model: true, from_account: 'default', from_label: '5x', to_account: 'acc2', to_label: '20X', model: 'gemini-4-neon', group: { active: 'acc2', items: [{ id: 'default', name: '5x' }, { id: 'acc2', name: '20X' }] } });
    return json({ ok: true });
  }

  // 推送积分即将到期触发的优先切号：引擎账号变更与轮次切号均带 expiring_credits 标记
  if (p === '/fixture/push-expiring-switch') {
    await jsonBody(req);
    mock.accounts.agy.active = 'default';
    broadcast(eventSockets, { type: 'engine_account_changed', engine: 'agy', auto_switched: true, preserve_model: true, trigger: 'expiring_credits', from_account: 'acc2', from_label: '20X', to_account: 'default', to_label: '5x', model: 'gemini-4-neon', group: { active: 'default', items: [{ id: 'default', name: '5x' }, { id: 'acc2', name: '20X' }] } });
    broadcast(threadSockets, { type: 'turn_account_switched', thread_id: 't1', message_id: 101, engine: 'agy', model: 'gemini-4-neon', from_account: 'acc2', from_label: '20X', to_account: 'default', to_label: '5x', trigger: 'expiring_credits', account_switches: [{ from_account: 'acc2', from_label: '20X', to_account: 'default', to_label: '5x', model: 'gemini-4-neon', trigger: 'expiring_credits' }] });
    return json({ ok: true });
  }

  // 依次推送轮次切号、心跳与回复，验证横条不被心跳冲掉
  if (p === '/fixture/push-turn-switched') {
    await jsonBody(req);
    broadcast(threadSockets, { type: 'turn_account_switched', thread_id: 't1', message_id: 101, engine: 'agy', model: 'gemini-4-neon', from_account: 'default', from_label: '5x', to_account: 'acc2', to_label: '20X', trigger: 'runtime', account_switches: [{ from_account: 'default', from_label: '5x', to_account: 'acc2', to_label: '20X', model: 'gemini-4-neon', trigger: 'runtime' }] });
    setTimeout(() => broadcast(threadSockets, { type: 'turn_heartbeat', thread_id: 't1', message_id: 101, telemetry: { elapsed_ms: 2100, stage_metrics: { current_phase: 'answer' } } }), 60);
    setTimeout(() => broadcast(threadSockets, { type: 'turn_update', thread_id: 't1', message_id: 101, content: '已按原模型继续完成', telemetry: { elapsed_ms: 2300, stage_metrics: { current_phase: 'answer' } } }), 120);
    return json({ ok: true });
  }

  // 基础数据
  if (p === '/api/auth/status') return json({ ok: true, access_mode: 'private', has_password: false, unlocked: true, username: 'admin' });
  if (p === '/api/bootstrap') return json({ engines: mock.engines, engine_accounts: mock.accounts, threads: mock.threads, workspaces: [{ id: 'demo', name: '测试项目', path: '/test/demo' }], exits: [{ id: 'oracle_sg', name: '新加坡直出', short_name: '新加坡直出', mode: 'direct' }], custom_providers: [], gateway_bindings: {}, default_account_meta: {}, context_windows: {}, ui_prefs: mock.ui_prefs });
  if (p === '/api/engine-accounts/agy') return json({ active: mock.accounts.agy.active, items: mock.accounts.agy.items, default_account_meta: {} });
  if (p === '/api/engine-accounts/agy/quotas') return json({ ok: true, engine: 'agy', active: mock.accounts.agy.active, items: mock.accounts.agy.items, accounts: [] });
  // 保存界面偏好
  if (p === '/api/ui-prefs') {
    const b = await jsonBody(req);
    savedPrefs.push(b);
    return json({ ok: true, ui_prefs: { ...mock.ui_prefs, ...b } });
  }
  // 刷新引擎时按当前活动账号返回
  if (p === '/api/engines/refresh') {
    // 返回当前活动账号，不在此处强行改写，避免覆盖切号事件后的状态

    return json({ engines: mock.engines, engine_accounts: mock.accounts, gateway_bindings: {}, default_account_meta: {}, custom_providers: [] });
  }
  if (p === '/api/threads/t1') return json({ thread: mock.threads[0], messages: [{ id: 100, role: 'user', content: '继续执行', engine: 'agy', model: 'gemini-4-neon', status: 'done', created_at: 1796620000 }, { id: 101, role: 'assistant', content: '', thinking: '', tool_events: [], engine: 'agy', model: 'gemini-4-neon', effort: 'xhigh', exit_id: 'oracle_sg', status: 'streaming', stage_metrics: {}, created_at: 1796620001 }], page: 1, has_more: false, total: 2 });

  // 静态资源，app.js 末尾挂载浏览器场景；缺失文件必须回 404，避免被当成脚本执行
  if (p.startsWith('/static/')) {
    const file = path.resolve(STATIC_DIR, p.slice('/static/'.length));
    if (!file.startsWith(STATIC_DIR + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    if (p === '/static/app.js') {
      let js = fs.readFileSync(file, 'utf8');
      const boot = `  init().then(() => (${scenario.toString()})(${JSON.stringify(viewport)})).then(() => window.testReport('通过'), e => window.testReport((e.stack || String(e)) + (__errs.length ? '\\n' + __errs.join(' | ') : '')));`;
      js = js.includes('  init();') ? js.replace('  init();', boot) : js.replace(/\binit\(\);/g, boot);
      return send(MIME['.js'], js);
    }
    return send(MIME[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file));
  }

  if (p.startsWith('/api/')) return json({});
  res.writeHead(404); res.end();
});

// WebSocket 握手并按通道登记连接
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
  const bucket = req.url.startsWith('/ws/events') ? eventSockets : threadSockets;
  bucket.add(socket);
  const drop = () => { eventSockets.delete(socket); threadSockets.delete(socket); };
  socket.on('close', drop);
  socket.on('error', drop);
  socket.on('data', () => {});
});

// 浏览器内执行的主场景：5 步检查，任何断言失败都会抛出中文原因
async function scenario(vp) {
  const $ = s => document.querySelector(s);
  const pause = ms => new Promise(r => setTimeout(r, ms));
  const ok = (c, m) => { if (!c) throw new Error(m); };
  const waitFor = async (fn, msg, ms = 4000) => {
    const t0 = Date.now();
    for (;;) {
      try { if (await fn()) return; } catch (_) {}
      if (Date.now() - t0 > ms) throw new Error('等待超时：' + msg);
      await pause(50);
    }
  };
  const noOverflow = el => el.scrollWidth <= el.clientWidth + 1;

  // 1. 设置面板：自动切号与积分优先到期开关可关可开，且不横向溢出
  await openSettingsSheet('auth');
  await waitFor(() => $('[data-pref-toggle="auto_switch_account"]'), '自动切号开关出现');
  ok($('[data-pref-toggle="auto_switch_account"]').getAttribute('aria-checked') === 'true', '开关初始应为开启');
  $('[data-pref-toggle="auto_switch_account"]').click();
  await waitFor(() => $('[data-pref-toggle="auto_switch_account"]').getAttribute('aria-checked') === 'false', '开关应变为关闭');
  ok($('#settingsPane').dataset.tab === 'auth', '设置页签应停在 auth');
  await waitFor(async () => { const r = await (await fetch('/fixture/saved-prefs')).json(); return r.some(o => o.auto_switch_account === false); }, '应持久化 auto_switch_account=false');
  $('[data-pref-toggle="auto_switch_account"]').click();
  await waitFor(() => $('[data-pref-toggle="auto_switch_account"]').getAttribute('aria-checked') === 'true', '开关应恢复开启');
  // 积分制优先消耗即将到期账号：初始开启，可切为关闭并持久化，再切回开启。
  await waitFor(() => $('[data-pref-toggle="prefer_expiring_credits"]'), '即将到期积分优先开关出现');
  ok($('[data-pref-toggle="prefer_expiring_credits"]').getAttribute('aria-checked') === 'true', '积分优先到期开关初始应为开启');
  $('[data-pref-toggle="prefer_expiring_credits"]').click();
  await waitFor(() => $('[data-pref-toggle="prefer_expiring_credits"]').getAttribute('aria-checked') === 'false', '积分优先到期开关应变为关闭');
  await waitFor(async () => { const r = await (await fetch('/fixture/saved-prefs')).json(); return r.some(o => o.prefer_expiring_credits === false); }, '应持久化 prefer_expiring_credits=false');
  $('[data-pref-toggle="prefer_expiring_credits"]').click();
  await waitFor(() => $('[data-pref-toggle="prefer_expiring_credits"]').getAttribute('aria-checked') === 'true', '积分优先到期开关应恢复开启');
  await waitFor(async () => { const r = await (await fetch('/fixture/saved-prefs')).json(); return r.some(o => o.prefer_expiring_credits === true); }, '应持久化 prefer_expiring_credits=true');
  ok(noOverflow($('#sheetBody')), '设置面板不应横向溢出');

  // 2. 账号管理面板：展示自动切号说明与两个账号，且不横向溢出
  $('[data-manage-accounts="agy"]').click();
  await waitFor(() => $('#accountPanel'), '账号面板出现');
  const panelText = $('#accountPanel').textContent;
  ok(panelText.includes('已开启额度用尽自动切号') && panelText.includes('5x') && panelText.includes('20X'), '账号面板文案缺失');
  ok(noOverflow($('#accountPanel')), '账号面板不应横向溢出');
  closeSheet();

  // 3. 自动切号事件：活动账号更新，但原模型与强度必须保留
  ok(state.selectedEngine === 'agy' && state.selectedModel === 'gemini-4-neon' && state.selectedEffort === 'xhigh', '切号前选择不正确：' + JSON.stringify({ engine: state.selectedEngine, model: state.selectedModel, effort: state.selectedEffort }));
  await fetch('/fixture/push-account-changed', { method: 'POST' });
  await waitFor(() => state.engineAccounts.agy.active === 'acc2', '活动账号应切到 acc2');
  await pause(200);
  ok(state.selectedModel === 'gemini-4-neon', '模型被切号重置');
  ok(state.selectedEffort === 'xhigh', '强度被切号重置');
  const toast = ($('#uxToast') || $('#toast'))?.textContent || '';
  ok(toast.includes('5x') && toast.includes('20X') && toast.includes('按原模型继续'), '提示文案缺失：' + toast);

  // 4. 会话轮次切号：横条出现，且心跳与回复不冲掉横条
  await selectThread('t1');
  await waitFor(() => state.activeThreadId === 't1', '会话应激活');
  await pause(150);
  await fetch('/fixture/push-turn-switched', { method: 'POST' });
  await waitFor(() => $('[data-account-switch-banner="1"]'), '切号横条出现');
  await waitFor(() => document.body.textContent.includes('已按原模型继续完成'), '回复正文出现');
  await pause(150);
  const banner = $('[data-account-switch-banner="1"]');
  const bannerText = banner.textContent;
  ok(bannerText.includes('5x') && bannerText.includes('20X') && bannerText.includes('按原模型继续'), '横条文案缺失：' + bannerText);

  // 5. 积分优先到期切号：toast 与横条均显示「优先消耗即将到期积分」，不得出现「额度已用完」
  await fetch('/fixture/push-expiring-switch', { method: 'POST' });
  const toastText = () => ($('#uxToast') || $('#toast'))?.textContent || '';
  await waitFor(() => toastText().includes('优先消耗即将到期积分'), '积分优先切号提示出现');
  ok(!toastText().includes('额度已用完'), '积分优先提示不应出现额度已用完：' + toastText());
  await waitFor(() => ($('[data-account-switch-banner="1"]')?.textContent || '').includes('优先消耗即将到期积分'), '横条应切换为积分优先文案');
  await pause(150);
  const expBannerText = $('[data-account-switch-banner="1"]').textContent;
  ok(!expBannerText.includes('额度已用完'), '积分优先横条不应出现额度已用完：' + expBannerText);
  ok(state.engineAccounts.agy.active === 'default', '积分优先切号后活动账号应为 default');

  // 6. 三端布局红线：无横向溢出、横条不压消息头、输入框不小于 16px、无脚本错误
  ok(document.documentElement.scrollWidth <= window.innerWidth + 1, '页面出现横向溢出');
  const expBanner = $('[data-account-switch-banner="1"]');
  ok(expBanner, '缺少切号横条');
  const br = expBanner.getBoundingClientRect();
  const head = $('.asst-head');
  ok(head, '缺少 .asst-head');
  const hr = head.getBoundingClientRect();
  ok(br.right <= window.innerWidth + 1, '横条右侧越界');
  ok(br.bottom <= hr.top + 2, '横条压住消息头');
  const ta = $('textarea');
  ok(ta, '缺少输入框');
  const taFont = parseFloat(getComputedStyle(ta).fontSize);
  ok(taFont >= (vp[0] <= 640 ? 16 : 15), '输入框字号异常：' + taFont + 'px');
  ok(window.__errs.length === 0, '浏览器出现脚本错误：' + window.__errs.join(' | '));
  return vp;
}

// 主流程：逐组启动浏览器，等待浏览器上报结果
async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const binary = process.env.CHROMIUM_BIN || ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync) || 'chromium';
  let passed = 0;

  for (const vp of VIEWPORTS) {
    viewport = vp;
    const profile = fs.mkdtempSync('/tmp/afu-' + vp[0] + 'x' + vp[1] + '-');
    let timer;
    const reported = new Promise(resolve => { reportResolve = resolve; });
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('30 秒内未收到浏览器结果')), 30000); });
    const child = spawn(binary, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--window-size=1500,1250', '--user-data-dir=' + profile, 'http://127.0.0.1:' + port], { stdio: 'ignore' });
    try {
      const text = await Promise.race([reported, timeout]);
      const good = text === '通过';
      console.log((good ? '通过' : '失败') + '  ' + vp[0] + 'x' + vp[1] + ' ' + vp[2]);
      if (good) passed++; else console.log(text);
    } catch (e) {
      console.log('失败  ' + vp[0] + 'x' + vp[1] + ' ' + vp[2] + '\n' + e.message);
    } finally {
      clearTimeout(timer);
      reportResolve = null;
      child.kill('SIGKILL');
      await sleep(300);
      fs.rmSync(profile, { recursive: true, force: true });
    }
  }

  server.close();
  console.log('\n结果：' + passed + '/' + VIEWPORTS.length + ' 组视口通过');
  process.exit(passed === VIEWPORTS.length ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
