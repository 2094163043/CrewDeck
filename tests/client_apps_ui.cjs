'use strict';
// 多端客户端与自动更新专项：真实 Chromium 四视口、浅深色、原生壳与接口交互验收。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const shotDir = process.env.CLIENT_APPS_SHOT_DIR ? path.resolve(process.env.CLIENT_APPS_SHOT_DIR) : '';
const shotKeys = new Set([
  '1440x900:light:web',
  '1440x900:dark:web',
  '1024x768:light:web',
  '820x1180:light:web',
  '390x844:light:web',
  '1440x900:dark:windows',
]);
const clientFormatByPlatform = {
  windows: '(Edge / Chrome)',
  macos: '(.dmg)',
  linux: '(.AppImage / .deb)',
  android: '(.apk)',
  ios: '(.ipa / PWA)',
  harmony: '(.hap / APK)',
};
// 多安装包平台才渲染选包胶囊，单包平台保持零胶囊。
const clientPillCount = { macos: 2, linux: 4 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const viewports = [
  { width: 1440, height: 900, name: '桌面' },
  { width: 1024, height: 768, name: 'iPad 横' },
  { width: 820, height: 1180, name: 'iPad 竖' },
  { width: 390, height: 844, name: '手机' },
];
const themes = ['light', 'dark'];
const threadId = 'abcdef123456';
const config = {
  github_repo: 'tailaihq/tail-ai',
  mirror_mode: 'github_mirror',
  auto_sync_assets: true,
  ios_testflight_url: 'https://testflight.apple.com/tailai',
  harmony_store_url: 'https://appgallery.huawei.com/app/tailai',
};
const assetUrl = file => `https://github.com/tailaihq/tail-ai/releases/download/v1.1.0/${file}`;
// 同平台多安装包：macOS 双架构 + 纯更新归档，Linux 双架构双格式，单包平台保持单产物。
const artifactSpecs = {
  windows: [
    { filename: 'TailAI-Setup-1.1.0.exe', arch: 'x86_64', format: 'exe', size: 32 * 1024 * 1024 },
  ],
  macos: [
    { filename: 'TailAI-1.1.0-aarch64.dmg', arch: 'aarch64', format: 'dmg', size: 34 * 1024 * 1024 },
    { filename: 'TailAI-1.1.0-x86_64.dmg', arch: 'x86_64', format: 'dmg', size: 33 * 1024 * 1024, local_cached: true, local_only: true },
    { filename: 'TailAI-1.1.0-aarch64.app.tar.gz', arch: 'aarch64', format: 'app.tar.gz', size: 8 * 1024 * 1024, kind: 'updater' },
  ],
  linux: [
    { filename: 'TailAI-1.1.0-x86_64.AppImage', arch: 'x86_64', format: 'appimage', size: 38 * 1024 * 1024 },
    { filename: 'TailAI-1.1.0-x86_64.deb', arch: 'x86_64', format: 'deb', size: 30 * 1024 * 1024 },
    { filename: 'TailAI-1.1.0-aarch64.AppImage', arch: 'aarch64', format: 'appimage', size: 36 * 1024 * 1024 },
    { filename: 'TailAI-1.1.0-aarch64.deb', arch: 'aarch64', format: 'deb', size: 29 * 1024 * 1024 },
  ],
  android: [
    { filename: 'TailAI-1.1.0.apk', arch: 'aarch64', format: 'apk', size: 32 * 1024 * 1024 },
  ],
  ios: [
    { filename: 'TailAI-1.1.0.ipa', arch: '', format: 'ipa', size: 18 * 1024 * 1024 },
  ],
  harmony: [
    { filename: 'TailAI-1.1.0.hap', arch: '', format: 'hap', size: 20 * 1024 * 1024 },
  ],
};
const releases = {
  platforms: Object.fromEntries(Object.entries(artifactSpecs).map(([platform, specs]) => [platform, {
    version: '1.1.0',
    download_url: assetUrl(specs[0].filename),
    store_url: platform === 'ios' ? config.ios_testflight_url : platform === 'harmony' ? config.harmony_store_url : '',
    notes: `${platform} 稳定版安装包`,
    artifacts: specs.map(spec => ({
      version: '1.1.0',
      arch: spec.arch,
      format: spec.format,
      filename: spec.filename,
      size: spec.size,
      kind: spec.kind || 'installer',
      remote_url: assetUrl(spec.filename),
      // 模拟新后端尚未回填直链、仅本地已缓存的产物，用于校验镜像兜底。
      download_url: spec.local_only ? '' : assetUrl(spec.filename),
      local_cached: spec.local_cached === true || platform === 'android',
    })),
  }])),
};
const bootstrap = {
  ok: true,
  app_title: 'TailAI',
  auth_required: false,
  authenticated: true,
  tailnet_only: true,
  default_workspace: '/workspace/demo',
  workspaces: [{ id: 'demo', name: '默认空间', path: '/workspace/demo' }],
  threads: [{ id: threadId, title: '原生通知回跳验收', engine: 'agy', model: 'gemini-4-neon', status: 'running', running: true, workspace_dir: '/workspace/demo', updated_at: 1796650000, created_at: 1796640000 }],
  engines: [
    { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] },
    { id: 'codex', name: 'Codex', installed: true, logged_in: true, default_model: 'gpt-5.4', preset_models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }] },
  ],
  engine_accounts: {
    agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  },
  custom_providers: [],
  exits: [{ id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'direct' }],
  pc_hosts: [],
  pc_sessions_deferred: true,
  context_windows: {},
  active_runs: [],
  local_gateways: [],
  gateway_plugin_config: {},
  custom_exits: {},
  workbench_customization: {},
  ui_prefs: { browser_notify: false, task_popup_notify: false, show_unauth_engines: false, show_local_gateways: false },
};
const threadDetail = {
  thread: { ...bootstrap.threads[0], running: false, status: 'idle' },
  messages: [],
  has_more_messages: false,
  oldest_message_id: null,
  total_messages: 0,
  queued_prompts: [],
};

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

async function startServer() {
  const calls = [];
  const sockets = new Set();
  let currentConfig = { ...config };
  let latestClientVersion = '1.2.0';
  // 可控模拟线上尚未发布 Windows EXE、鸿蒙 HAP、iOS IPA 与 TestFlight，且未填写商店链接的真实场景。
  let harmonyFallbackMode = false;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    calls.push({ method: req.method, path: url.pathname, search: url.search });
    if (req.method === 'POST' && ['/api/client/config', '/api/client/sync-github', '/api/ui-prefs'].includes(url.pathname)) {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {}
        if (url.pathname === '/api/client/config') currentConfig = { ...currentConfig, ...body };
        if (url.pathname === '/api/client/sync-github') return json({ ok: true, github_repo: body.github_repo, synced_assets: 6, manifest: releases });
        return json(url.pathname === '/api/ui-prefs' ? { ok: true, ui_prefs: body } : currentConfig);
      });
      return;
    }
    if (url.pathname === '/api/bootstrap') return json(bootstrap);
    if (url.pathname === `/api/threads/${threadId}`) return json(threadDetail);
    if (url.pathname === '/api/client/config') {
      return json(harmonyFallbackMode ? { ...currentConfig, ios_testflight_url: '', harmony_store_url: '' } : currentConfig);
    }
    if (url.pathname === '/api/client/releases') {
      if (url.searchParams.get('platform')) {
        return json({ update: { has_update: true, latest_version: latestClientVersion, notes: '修复原生通知与主题同步', download_url: `https://github.com/tailaihq/tail-ai/releases/download/v${latestClientVersion}/TailAI-${latestClientVersion}.apk` } });
      }
      if (harmonyFallbackMode) {
        // 克隆夹具数据，清空 Windows、鸿蒙与 iOS 原生产物和商店入口，Android 签名 APK 保持可用。
        const fallbackReleases = JSON.parse(JSON.stringify(releases));
        fallbackReleases.platforms.windows = { version: '', download_url: '', store_url: '', notes: '', artifacts: [] };
        fallbackReleases.platforms.harmony = { version: '', download_url: '', store_url: '', notes: '', artifacts: [] };
        fallbackReleases.platforms.ios = { version: '', download_url: '', store_url: '', notes: '', artifacts: [] };
        return json(fallbackReleases);
      }
      return json(releases);
    }
    if (url.pathname === '/api/inbox') return json({ items: [], pending_count: 0, counts: { all: 0 } });
    if (url.pathname === '/api/usage/summary') return json({ quotas: [], analytics: { days: 7, totals: {}, daily: [], by_engine: [], by_model: [] } });
    if (url.pathname === '/api/dots/overview') return json({ tasks: [], recent_runs: [] });
    if (url.pathname === '/api/im/config') {
      return json({ ok: true, defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {}, pairing: {}, status: {} });
    }
    if (url.pathname === '/api/auth/status') return json({ access_mode: 'private', has_password: false, username: 'admin' });
    if (url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': mime['.js'] });
      return res.end('/* 专项测试不启用真实缓存 */');
    }
    if (url.pathname.startsWith('/api/')) return json({ ok: true });
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': mime['.html'] });
      return res.end(fs.readFileSync(path.join(staticRoot, 'index.html')));
    }
    if (url.pathname.startsWith('/static/')) {
      const file = path.resolve(staticRoot, '.' + url.pathname.slice('/static'.length));
      if (file.startsWith(staticRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
        return res.end(fs.readFileSync(file));
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => {
      if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 2, 3, 232]));
    });
    sendWs(socket, { type: 'events_snapshot', threads: bootstrap.threads, context_windows: {} });
  });
  // 同时监听回环网段，便于用 127.0.0.2 验证远程工作台展示逻辑。
  server.listen(0);
  await once(server, 'listening');
  return {
    port: server.address().port,
    calls,
    setLatestClientVersion(version) { latestClientVersion = version; },
    setHarmonyFallbackMode(flag) { harmonyFallbackMode = Boolean(flag); },
    broadcast(value) { for (const socket of sockets) sendWs(socket, value); },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

async function verifyNativeStringRejection() {
  const source = fs.readFileSync(path.join(staticRoot, 'src/82_native_client_bridge.js'), 'utf8');
  const toasts = [];
  const pickerError = 'Command tailai_open_server_picker not allowed by ACL';
  const bridgeError = 'Command tailai_pc_bridge_status not allowed by ACL';
  const context = {
    window: {
      location: { href: 'http://127.0.0.1:18880/', origin: 'http://127.0.0.1:18880', hostname: '127.0.0.1', protocol: 'http:', port: '18880' },
      TailAINative: {
        protocolVersion: 1, platform: 'windows', arch: 'x86_64', version: '1.0.5',
        capabilities: { serverSwitcher: true, pcBridge: true, updater: true, notify: true, themeSync: true },
        openServerPicker: () => Promise.reject(pickerError),
        pcBridgeStatus: () => Promise.reject(bridgeError),
      },
    },
    state: {},
    showToast: message => toasts.push(message),
    document: { querySelector: () => null, documentElement: { dataset: {} } },
    URL, URLSearchParams, Promise, console,
  };
  vm.runInNewContext(source + '; globalThis.__nativeBridgeTest = { clientErrorMessage, handleClientAction, loadPcBridgeStatus };', context, { filename: '82_native_client_bridge.js' });
  const bridge = context.__nativeBridgeTest;
  await bridge.handleClientAction({ dataset: { clientAction: 'switch-server' }, disabled: false });
  await bridge.loadPcBridgeStatus();
  assert.ok(toasts.some(message => message.includes(pickerError)), 'openServerPicker 字符串 rejection 原样透出');
  assert.equal(context.state.clientShellPcBridgeError, bridgeError, 'pcBridgeStatus 字符串 rejection 原样保存');
  assert.equal(bridge.clientErrorMessage('  ACL 原因  ', '兜底'), 'ACL 原因', '字符串错误去除首尾空白');
  assert.equal(bridge.clientErrorMessage({ message: '对象原因' }, '兜底'), '对象原因', '对象 message 优先');
  assert.equal(bridge.clientErrorMessage({ message: ' ', error: '备用原因' }, '兜底'), '备用原因', '空 message 回退 error');
  assert.equal(bridge.clientErrorMessage(null, '兜底'), '兜底', '无错误原因时使用兜底');
  console.log('通过｜原生桥错误透传｜字符串 rejection 与对象错误原因');
}

// 提取六端方卡的 class 与状态文案，用于断言待同步/可用状态。
function clientTileInfo(html, platformId) {
  const match = new RegExp(
    '<button type="button" class="([^"]*)" data-client-action="select-platform" data-client-platform="' + platformId + '"[\\s\\S]*?<span class="client-tile-status[^"]*">([^<]*)</span>'
  ).exec(html);
  return match ? { cls: match[1], status: match[2].trim() } : { cls: '', status: '' };
}

// 在指定页面来源下加载桥接模块，供 Tailscale 主机名 / MagicDNS / IPv6 同源回归复用。
function loadBridgeForOrigin(origin) {
  const source = fs.readFileSync(path.join(staticRoot, 'src/82_native_client_bridge.js'), 'utf8');
  const parsed = new URL(origin);
  const toasts = [];
  const opens = [];
  const context = {
    window: {
      location: { href: parsed.href, origin: parsed.origin, hostname: parsed.hostname, protocol: parsed.protocol, port: parsed.port },
      open: url => { opens.push(String(url)); return null; },
    },
    state: {},
    showToast: message => toasts.push(String(message)),
    document: { querySelector: () => null, documentElement: { dataset: {} } },
    URL, URLSearchParams, Promise, console,
  };
  vm.runInNewContext(source + '; globalThis.__bridgeUrlTest = { safeClientUrl, firstSafeClientUrl, clientArtifactUrl, releaseMeta, releaseDownload, updatePayload, renderClientAppsBody, handleClientAction };', context, { filename: '82_native_client_bridge.js' });
  return { ...context.__bridgeUrlTest, toasts, opens, state: context.state };
}

async function verifyTailscaleAndSameOriginUrls() {
  const apkName = 'CrewDeck_1.2.1_android.apk';
  const origins = [
    'http://jiaguwen:18880',
    'http://jiaguwen.taila474a6.ts.net:18880',
    'http://[fd7a:115c:a1e0::283a:2f50]:18880',
  ];
  for (const origin of origins) {
    const bridge = loadBridgeForOrigin(origin);
    const apkUrl = `${origin}/api/client/download/android/${apkName}`;
    const releases = { platforms: {
      android: {
        version: '1.2.1', download_url: apkUrl, store_url: '', notes: '安卓 APK 已同步',
        artifacts: [{ version: '1.2.1', arch: 'arm64', format: 'apk', filename: apkName, size: 48 * 1024 * 1024, kind: 'installer', remote_url: '', download_url: apkUrl, local_cached: true }],
      },
      harmony: { version: '', download_url: '', store_url: '', notes: '', artifacts: [] },
    } };
    bridge.state.clientReleasesByChannel = { stable: releases };
    bridge.state.clientReleases = { ...releases, channel: 'stable' };

    const html = bridge.renderClientAppsBody();
    for (const platformId of ['android', 'harmony']) {
      const tile = clientTileInfo(html, platformId);
      assert.ok(tile.cls.includes('is-ready') && !tile.cls.includes('is-unavailable'), `${origin} ${platformId} 方卡不处于待同步状态`);
      assert.equal(tile.status, 'v1.2.1', `${origin} ${platformId} 方卡版本号 v1.2.1`);
    }
    const compat = bridge.releaseMeta(releases.platforms.harmony, 'harmony');
    assert.equal(compat.compatApk, true, `${origin} 鸿蒙兼容 APK 模式`);
    assert.equal(compat.url, apkUrl, `${origin} 鸿蒙兼容 APK 指向同源下载直链`);
    assert.equal(bridge.releaseDownload(releases.platforms.android), apkUrl, `${origin} 平台默认直链可信`);

    // 二次点击已选中方卡直接触发下载，不再弹「安装包待同步」。
    bridge.state.clientSelectedPlatform = 'android';
    await bridge.handleClientAction({ dataset: { clientAction: 'select-platform', clientPlatform: 'android' }, disabled: false });
    await bridge.handleClientAction({ dataset: { clientAction: 'select-platform', clientPlatform: 'android' }, disabled: false });
    assert.ok(!bridge.toasts.some(message => message.includes('安装包待同步')), `${origin} 二次点击不弹待同步`);
    assert.ok(bridge.opens.includes(apkUrl), `${origin} 二次点击打开同源 APK 直链`);
    console.log(`通过｜${origin}｜Android 与鸿蒙兼容 APK 方卡点亮且二次点击直接下载`);
  }

  // 外部明文 http 直链被拦截，本地缓存产物自动回退同源相对镜像。
  const bridge = loadBridgeForOrigin('http://jiaguwen:18880');
  const mirrorPath = `/api/client/download/android/${apkName}`;
  const evilUrl = 'http://evil.example.com/CrewDeck.apk';
  const entry = {
    version: '1.2.1', download_url: '', store_url: '', notes: '',
    artifacts: [{ version: '1.2.1', arch: 'arm64', format: 'apk', filename: apkName, size: 48 * 1024 * 1024, kind: 'installer', remote_url: evilUrl, download_url: evilUrl, local_cached: true }],
  };
  const fallbackUrl = bridge.clientArtifactUrl(entry.artifacts[0], entry, 'android');
  assert.ok(fallbackUrl.startsWith('http://jiaguwen:18880' + mirrorPath), `异常直链回退同源镜像 ${fallbackUrl}`);
  assert.equal(bridge.safeClientUrl(evilUrl), '', '外部明文 http 直链被拦截');
  assert.equal(bridge.safeClientUrl('javascript:alert(1)'), '', 'javascript: 协议被拦截');
  assert.equal(bridge.safeClientUrl('data:text/html;base64,AAA'), '', 'data: 协议被拦截');
  assert.equal(bridge.releaseDownload(entry), '', 'releaseDownload 全部候选不可信时返回空串');
  const trustedEntry = {
    version: '1.2.1', download_url: evilUrl, store_url: '', notes: '',
    artifacts: [{ version: '1.2.1', arch: 'arm64', format: 'apk', filename: apkName, size: 48 * 1024 * 1024, kind: 'installer', remote_url: mirrorPath, download_url: evilUrl, local_cached: true }],
  };
  assert.equal(bridge.releaseDownload(trustedEntry), 'http://jiaguwen:18880' + mirrorPath, 'releaseDownload 跳过异常直链回退可信候选');
  const payload = bridge.updatePayload(null, { download_url: evilUrl, artifact: { remote_url: mirrorPath } });
  assert.ok(payload.url.startsWith('http://jiaguwen:18880' + mirrorPath), `updatePayload 回退相对镜像 ${payload.url}`);
  console.log('通过｜外部明文 http 拦截｜异常直链自动回退同源镜像（clientArtifactUrl/releaseDownload/updatePayload）');
}

function findChromium() {
  return [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(file => file && fs.existsSync(file));
}

async function launchChromium() {
  const binary = findChromium();
  assert.ok(binary, '未找到 Chromium 可执行文件');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tailai-client-apps-'));
  const child = spawn(binary, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--no-proxy-server', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore' });
  let port;
  for (let i = 0; i < 150; i++) {
    const file = path.join(profile, 'DevToolsActivePort');
    if (fs.existsSync(file)) {
      port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
      if (port) break;
    }
    await sleep(40);
  }
  assert.ok(port, 'Chromium 调试端口启动超时');
  const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
  const ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let serial = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'pageerror');
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
    return result.result.value;
  };
  const waitFor = async (expression, label, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evalJs(expression)) return;
      await sleep(50);
    }
    throw new Error(`等待超时：${label}`);
  };
  const click = async selector => {
    const point = await evalJs(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) throw new Error('缺少元素 ${selector}');
      element.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
      const rect = element.getBoundingClientRect();
      return {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2};
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  // 新档案首访时应用会自动弹出全屏推荐设置引导层并拦截 CDP 真实鼠标点击；
  // 预置「已跳过引导」记录模拟回访用户，保证设置页交互可测。
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() })); } catch (_) {}`,
  });
  return {
    send, evalJs, waitFor, click, errors,
    close() {
      try { ws.close(); } catch {}
      try { child.kill('SIGKILL'); } catch {}
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

function nativeScript(platform, theme, options = {}) {
  return `(() => {
    localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});
    localStorage.removeItem('tailai_ui_prefs_v1');
    if (${Boolean(options.delayed)}) localStorage.removeItem('tailai_client_update_dismissed_v1');
    window.__nativeCalls = [];
    window.__lastNativeNotify = null;
    window.__nativeEvents = [];
    window.__nativeEventsSocket = null;
    window.__nativeInstallCalls = 0;
    window.__nativeNotReady = false;
    window.__nativeInstallError = '';
    window.__nativeCheckResult = null;
    const nativeNow = Date.now.bind(Date);
    window.__nativeNowOffset = 0;
    Date.now = () => nativeNow() + window.__nativeNowOffset;
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        if (String(url).includes('/ws/events')) {
          window.__nativeEventsSocket = this;
          this.addEventListener('message', event => {
            try { window.__nativeEvents.push(JSON.parse(event.data)); } catch {}
          });
        }
      }
    };
    let bridgeRunning = false;
    window.__injectNativeBridge = (version = ${JSON.stringify(options.shellVersion || '1.0.0')}, ready = true) => {
    window.TailAINative = {
      version, protocolVersion: 1, platform: ${JSON.stringify(platform)}, arch: ${JSON.stringify(platform === 'android' ? 'arm64' : 'x64')},
      capabilities: {updater:true, pcBridge:${JSON.stringify(platform === 'windows')}, serverSwitcher:true, notify:true, themeSync:true},
      setTheme(theme, background) { window.__nativeCalls.push({type:'setTheme', theme, background}); return true; },
      notify(payload) { window.__nativeCalls.push({type:'notify', payload}); window.__lastNativeNotify = payload; return true; },
      checkShellUpdate() { window.__nativeCalls.push({type:'checkShellUpdate'}); return Promise.resolve(window.__nativeCheckResult || {available:true, latest_version:'1.2.0', notes:'修复原生通知与主题同步'}); },
      installShellUpdate(payload) {
        window.__nativeCalls.push({type:'installShellUpdate', payload});
        window.__nativeInstallCalls += 1;
        if (window.__nativeInstallError) return Promise.reject(new Error(window.__nativeInstallError));
        if (window.__nativeNotReady && window.__nativeInstallCalls === 1) return Promise.resolve({status:'not-ready'});
        return Promise.resolve({status:'installing'});
      },
      openExternal(url) { window.__nativeCalls.push({type:'openExternal', url}); return Promise.resolve(true); },
      openServerPicker() { window.__nativeCalls.push({type:'openServerPicker'}); return Promise.resolve(true); },
      pcBridgeStatus() { window.__nativeCalls.push({type:'pcBridgeStatus'}); return Promise.resolve({running:bridgeRunning}); },
      pcBridgeStart(payload) { window.__nativeCalls.push({type:'pcBridgeStart', payload}); bridgeRunning = true; return Promise.resolve({running:true, pid:1234}); },
      pcBridgeStop() { window.__nativeCalls.push({type:'pcBridgeStop'}); bridgeRunning = false; return Promise.resolve({running:false}); }
    };
    if (ready) window.__tailaiNativeEvent?.('native-ready');
    };
    if (!${Boolean(options.delayed)}) window.__injectNativeBridge(undefined, false);
  })();`;
}

async function openClientSettings(cdp, nativePlatform) {
  await cdp.evalJs(`document.getElementById('sideSettingsBtn').click()`);
  await cdp.waitFor(`Boolean(document.querySelector('[data-settings-tab="system"]'))`, '设置导航');
  if (nativePlatform) {
    await cdp.click('[data-settings-tab="channels"]');
    await cdp.waitFor(`document.querySelector('[data-setting="browser_notify"]')?.getAttribute('aria-checked') === 'false'`, `${nativePlatform} 系统桌面通知初始关闭`);
    await cdp.click('[data-setting="browser_notify"]');
    await cdp.waitFor(`document.querySelector('[data-setting="browser_notify"]')?.getAttribute('aria-checked') === 'true'`, `${nativePlatform} 原生壳开启系统桌面通知`);
    await cdp.evalJs(`window.__browserNotifyEnabled = true`);
  }
  await cdp.click('[data-settings-tab="system"]');
  await cdp.waitFor(`Boolean(document.getElementById('clientAppsSection'))`, '多端客户端卡片');
  await cdp.waitFor(`document.querySelectorAll('.client-platform-item').length === 6`, '六端卡片');
}

async function verifyBrowserWorkbenchHidden(cdp, label) {
  await cdp.click('[data-settings-tab="network"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'network' && Boolean(document.querySelector('.settings-pane-body > .setting-card'))`, `${label} 网络与本机页`);
  assert.equal(await cdp.evalJs(`Boolean(document.getElementById('workbenchConnectionCard'))`), false, `${label} 浏览器不渲染工作台连接卡`);
  await cdp.click('[data-settings-tab="system"]');
  await cdp.waitFor(`Boolean(document.getElementById('clientAppsSection'))`, `${label} 返回系统页`);
}

async function verifyNativeWorkbenchConnection(cdp, fixture, viewport, theme, remote = false) {
  const label = `${viewport.width} ${theme} ${remote ? '远程' : '本机'}工作台`;
  cdp.errors.length = 0;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.width <= 430 });
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: nativeScript('android', theme) });
  try {
    const origin = `http://${remote ? '127.0.0.2' : '127.0.0.1'}:${fixture.port}`;
    await cdp.send('Page.navigate', { url: `${origin}/?viewport=${viewport.width}&theme=${theme}&native=android` });
    await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('sideSettingsBtn'))`, `${label} 页面初始化`);
    await cdp.evalJs(`document.getElementById('sideSettingsBtn').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-settings-tab="network"]'))`, `${label} 设置导航`);
    await cdp.click('[data-settings-tab="network"]');
    await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'network' && Boolean(document.getElementById('workbenchConnectionCard'))`, `${label} 工作台连接卡`);
    const metrics = await cdp.evalJs(`(() => {
      const card = document.getElementById('workbenchConnectionCard');
      const button = card.querySelector('[data-client-action="switch-server"]');
      const heading = card.querySelector('h4');
      const status = card.querySelector('.workbench-connection-status');
      const description = card.querySelector('.workbench-connection-copy p');
      const pane = document.getElementById('settingsPane');
      const body = pane.querySelector('.settings-pane-body');
      const routeCard = body.querySelector('.setting-card:not(#workbenchConnectionCard)');
      const sheet = document.getElementById('sheetBody');
      const box = element => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height, scroll: element.scrollWidth, client: element.clientWidth };
      };
      const elements = [heading, button, status, description];
      const boxes = elements.map(box);
      const overlaps = [];
      for (let first = 0; first < boxes.length; first += 1) {
        for (let second = first + 1; second < boxes.length; second += 1) {
          const a = boxes[first];
          const b = boxes[second];
          if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0) overlaps.push(first + ':' + second);
        }
      }
      return {
        title: heading.textContent.trim(),
        status: status.textContent.trim(),
        description: description.textContent.trim(),
        buttonLabel: button.textContent.trim(),
        buttonFont: parseFloat(getComputedStyle(button).fontSize),
        firstCard: body.firstElementChild?.id,
        buttonInsideCard: boxes[1].left >= boxes[0].left - 1 && boxes[1].right <= box(card).right + 1 && boxes[1].top >= box(card).top - 1 && boxes[1].bottom <= box(card).bottom + 1,
        cardAboveRoute: box(card).bottom <= box(routeCard).top + 1,
        routeText: routeCard.querySelector('h4')?.textContent.trim() || '',
        overlaps,
        overflow: [document.documentElement, pane, sheet, card, button].filter(element => element.scrollWidth > element.clientWidth + 1).length,
      };
    })()`);
    assert.equal(metrics.title, '当前工作台连接', `${label} 卡片标题`);
    assert.equal(metrics.status, remote ? '远程工作台' : '本机内置工作台', `${label} 连接状态`);
    assert.equal(metrics.description, remote ? `当前连接：${origin}` : '当前使用本机内置工作台', `${label} 地址说明`);
    if (remote) assert.equal(metrics.description, `当前连接：${origin}`, `${label} 展示远程服务器地址`);
    else {
      assert.ok(metrics.description.includes('本机内置工作台'), `${label} 本机工作台文案`);
      assert.ok(!metrics.description.includes('80:'), `${label} 不包含错误端口前缀`);
    }
    assert.equal(metrics.buttonLabel, '切换工作台（本机 / 远程服务器）', `${label} 切换按钮文案`);
    assert.equal(metrics.firstCard, 'workbenchConnectionCard', `${label} 位于网络页顶部`);
    assert.equal(metrics.routeText, 'AI 出口路由', `${label} 位于出口路由之前`);
    assert.equal(metrics.buttonInsideCard, true, `${label} 按钮未溢出卡片`);
    assert.equal(metrics.cardAboveRoute, true, `${label} 卡片未遮挡下方内容`);
    assert.deepEqual(metrics.overlaps, [], `${label} 标题、按钮与状态文字无重叠`);
    assert.equal(metrics.overflow, 0, `${label} 页面、弹窗与卡片无横向溢出`);
    assert.ok(metrics.buttonFont >= 16, `${label} 按钮字号 ${metrics.buttonFont}px`);
    const callsBefore = await cdp.evalJs(`window.__nativeCalls.filter(call => call.type === 'openServerPicker').length`);
    await cdp.click('#workbenchConnectionCard [data-client-action="switch-server"]');
    await cdp.waitFor(`window.__nativeCalls.filter(call => call.type === 'openServerPicker').length > ${callsBefore}`, `${label} 调用原生服务器选择器`);
    if (!remote) {
      await cdp.click('[data-settings-tab="system"]');
      await cdp.waitFor(`Boolean(document.querySelector('#clientAppsSection [data-client-action="switch-server"]'))`, `${label} 原有多端客户端切换按钮`);
      const originalCalls = await cdp.evalJs(`window.__nativeCalls.filter(call => call.type === 'openServerPicker').length`);
      await cdp.click('#clientAppsSection [data-client-action="switch-server"]');
      await cdp.waitFor(`window.__nativeCalls.filter(call => call.type === 'openServerPicker').length > ${originalCalls}`, `${label} 原有切换按钮行为不变`);
    }
    assert.deepEqual(cdp.errors, [], `${label} console/pageerror`);
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
}

async function verifyWorkbenchRefreshButtons(cdp, label, testStandaloneRefresh = false) {
  const closeMobileSidebar = async message => {
    const sidebarOpen = await cdp.evalJs(`document.getElementById('sidebar')?.classList.contains('is-mobile-open') === true`);
    if (!sidebarOpen) return;
    const point = await cdp.evalJs(`(() => {
      const rect = document.getElementById('sidebarBackdrop').getBoundingClientRect();
      return { x: Math.max(rect.left + 4, rect.right - 12), y: rect.top + rect.height / 2 };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    await cdp.waitFor(`!document.getElementById('sidebar')?.classList.contains('is-mobile-open')`, message);
    // 类名移除早于抽屉滑出过渡结束，等待顶栏刷新按钮不再被抽屉/遮罩命中，避免收尾点击被拦截。
    await cdp.waitFor(`(() => {
      const button = document.getElementById('topRefreshBtn');
      if (!button) return false;
      const rect = button.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(hit && (hit === button || button.contains(hit)));
    })()`, `${message} 顶栏刷新按钮不再被抽屉遮挡`);
  };
  // 四个视口都在设置弹窗外实测，窄屏先展开侧栏，确保两个刷新按钮均可见。
  const originalState = await cdp.evalJs(`(() => {
    const sidebar = document.getElementById('sidebar');
    const input = document.getElementById('promptInput');
    return {
      narrow: window.innerWidth <= 860,
      sidebarOpen: document.getElementById('toggleSidebarBtn')?.getAttribute('aria-expanded') === 'true' && (window.innerWidth > 860 || sidebar?.classList.contains('is-mobile-open') === true),
      standalone: document.documentElement.classList.contains('is-standalone'),
      draft: sessionStorage.getItem('tailai_reload_draft_v1'),
      input: input?.value || '',
    };
  })()`);
  if (originalState.narrow && !originalState.sidebarOpen) {
    await cdp.click('#toggleSidebarBtn');
    await cdp.waitFor(`document.getElementById('toggleSidebarBtn')?.getAttribute('aria-expanded') === 'true' && document.getElementById('sidebar')?.classList.contains('is-mobile-open')`, `${label} 展开侧栏检查刷新按钮`);
    // 等待抽屉位移动画结束后再量取按钮，避免类名已更新但矩形仍在视口外。
    await cdp.waitFor(`(() => {
      const button = document.getElementById('sideRefreshBtn');
      if (!button) return false;
      const rect = button.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.top >= -1 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
    })()`, `${label} 侧栏刷新按钮动画完成后进入视口`);
  }
  if (testStandaloneRefresh) {
    await cdp.evalJs(`document.documentElement.classList.add('is-standalone')`);
  }
  try {
    const metrics = await cdp.evalJs(`(() => {
      const visible = element => {
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return !element.hidden && element.getAttribute('aria-hidden') !== 'true' && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const insideViewport = element => {
        if (!visible(element)) return false;
        const rect = element.getBoundingClientRect();
        return rect.left >= -1 && rect.top >= -1 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
      };
      const top = document.getElementById('topRefreshBtn');
      const side = document.getElementById('sideRefreshBtn');
      const header = document.querySelector('.floating-header');
      const drawer = document.getElementById('toggleDrawerBtn');
      const workspace = document.getElementById('workspaceName');
      const sidebar = document.getElementById('sidebar');
      const buttons = [...(document.querySelector('.fh-right')?.querySelectorAll('button') || [])].filter(visible);
      const boxes = buttons.map(button => ({ label: button.id || button.textContent.trim(), rect: button.getBoundingClientRect() }));
      const overlaps = [];
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const a = boxes[i].rect;
          const b = boxes[j].rect;
          const overlapWidth = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
          const overlapHeight = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
          if (overlapWidth * overlapHeight > 0) overlaps.push(boxes[i].label + ' / ' + boxes[j].label);
        }
      }
      return {
        topPresent: Boolean(top), sidePresent: Boolean(side),
        topIcon: Boolean(top?.querySelector('svg')), sideIcon: Boolean(side?.querySelector('svg')),
        topVisible: insideViewport(top), sideVisible: insideViewport(side),
        headerOverflow: Boolean(header) && header.scrollWidth <= header.clientWidth + 1,
        sidebarOverflow: Boolean(sidebar) && sidebar.scrollWidth <= sidebar.clientWidth + 1,
        drawerRight: drawer?.getBoundingClientRect().right ?? -1,
        workspaceWidth: workspace?.getBoundingClientRect().width ?? 0,
        innerWidth: window.innerWidth,
        visibleHeaderButtons: boxes.length,
        overlaps,
      };
    })()`);
    assert.equal(metrics.topPresent, true, `${label} 顶栏刷新按钮存在`);
    assert.equal(metrics.sidePresent, true, `${label} 侧栏刷新按钮存在`);
    assert.equal(metrics.topIcon, true, `${label} 顶栏刷新按钮已渲染 SVG`);
    assert.equal(metrics.sideIcon, true, `${label} 侧栏刷新按钮已渲染 SVG`);
    assert.equal(metrics.topVisible, true, `${label} 顶栏刷新按钮在视口内可见`);
    assert.equal(metrics.sideVisible, true, `${label} 侧栏刷新按钮在视口内可见`);
    assert.equal(metrics.headerOverflow, true, `${label} 顶栏无横向溢出`);
    assert.equal(metrics.sidebarOverflow, true, `${label} 侧栏无横向溢出`);
    assert.ok(metrics.drawerRight <= metrics.innerWidth + 1, `${label} 概览按钮未溢出视口`);
    assert.ok(metrics.workspaceWidth >= 24, `${label} 工作台名称保留最小宽度`);
    assert.ok(metrics.visibleHeaderButtons > 0, `${label} 顶栏右侧存在可见按钮`);
    assert.deepEqual(metrics.overlaps, [], `${label} 顶栏右侧可见按钮无重叠 ${metrics.overlaps.join('|')}`);
    if (!testStandaloneRefresh) return;

    // 模拟 PWA 桌面独立窗口：两个刷新按钮均走统一钩子，草稿跨真实重载恢复。
    const draft = '桌面模式刷新草稿保留测试';
    await cdp.evalJs(`(() => {
      const input = document.getElementById('promptInput');
      input.value = ${JSON.stringify(draft)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      window.__reloadHookFired = 0;
      window.__tailaiReloadHook = () => { window.__reloadHookFired = (window.__reloadHookFired || 0) + 1; };
    })()`);
    // 移动侧栏抽屉滑入动画末尾矩形仍可能微移，等待过渡稳定后再真实点按刷新按钮。
    await sleep(220);
    await cdp.click('#sideRefreshBtn');
    await cdp.waitFor(`window.__reloadHookFired === 1`, `${label} 侧栏刷新触发统一刷新钩子`);
    assert.equal(await cdp.evalJs(`JSON.parse(sessionStorage.getItem('tailai_reload_draft_v1') || '{}').text`), draft, `${label} 侧栏刷新保存未发送草稿`);
    // 窄屏先关闭侧栏遮罩，避免其拦截顶栏刷新按钮的真实坐标点击。
    if (originalState.narrow) {
      await closeMobileSidebar(`${label} 顶栏刷新前关闭移动侧栏`);
    }
    await cdp.click('#topRefreshBtn');
    await cdp.waitFor(`window.__reloadHookFired === 2`, `${label} 顶栏刷新触发统一刷新钩子`);
    assert.equal(await cdp.evalJs(`JSON.parse(sessionStorage.getItem('tailai_reload_draft_v1') || '{}').text`), draft, `${label} 顶栏刷新保存未发送草稿`);
    await cdp.evalJs(`delete window.__tailaiReloadHook`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('promptInput')) && document.getElementById('promptInput').value === ${JSON.stringify(draft)}`, `${label} 真实重载后恢复未发送草稿`);
    assert.equal(await cdp.evalJs(`typeof window.__tailaiReloadHook`), 'undefined', `${label} 真实重载后测试钩子已清空`);
    assert.equal(await cdp.evalJs(`sessionStorage.getItem('tailai_reload_draft_v1')`), null, `${label} 一次性草稿恢复后自动清理缓存`);
    await cdp.evalJs(`(() => {
      const input = document.getElementById('promptInput');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      sessionStorage.removeItem('tailai_reload_draft_v1');
    })()`);
  } finally {
    // 无论断言或重载是否成功，都恢复进入用例前的界面状态，避免污染既有场景。
    await cdp.evalJs(`(() => {
      delete window.__tailaiReloadHook;
      delete window.__reloadHookFired;
      document.documentElement.classList.toggle('is-standalone', ${JSON.stringify(originalState.standalone)});
      const input = document.getElementById('promptInput');
      if (input) {
        input.value = ${JSON.stringify(originalState.input)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (${JSON.stringify(originalState.draft)} === null) sessionStorage.removeItem('tailai_reload_draft_v1');
      else sessionStorage.setItem('tailai_reload_draft_v1', ${JSON.stringify(originalState.draft)});
    })()`);
    if (originalState.narrow && !originalState.sidebarOpen) {
      await closeMobileSidebar(`${label} 恢复移动侧栏收起状态`);
    }
  }
}

async function verifyChannelsToSystemSwitch(cdp, fixture, label) {
  const imCalls = () => fixture.calls.filter(call => call.method === 'GET' && call.path === '/api/im/config').length;
  const before = imCalls();
  await cdp.click('[data-settings-tab="channels"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'channels' && Boolean(document.querySelector('#imChannelsBlock form[data-im-form="defaults"]'))`, `${label} 通道页默认路由表单`);
  for (let i = 0; i < 200; i++) {
    if (imCalls() > before) break;
    await sleep(30);
  }
  assert.ok(imCalls() > before, `${label} 通道配置接口未调用`);
  await cdp.waitFor(`document.querySelector('[data-im-status-text]')?.textContent === ''`, `${label} 通道配置加载完成`, 5000);
  await sleep(150);
  const channels = await cdp.evalJs(`(() => {
    const form = document.querySelector('#imChannelsBlock form[data-im-form="defaults"]');
    const bar = document.getElementById('settingsSaveBar');
    return {
      engine: form?.querySelector('[name="engine"]')?.value || '',
      workspace: form?.querySelector('[name="workspace_dir"]')?.value || '',
      permission: form?.querySelector('[name="permission_mode"]')?.value || '',
      dirty: bar?.dataset.dirty || '',
      hint: document.getElementById('settingsSaveHint')?.textContent || '',
      dialog: Boolean(document.getElementById('settingsUnsavedDialog')),
    };
  })()`);
  assert.equal(channels.engine, 'auto', `${label} IM 默认引擎顶层 defaults`);
  assert.equal(channels.workspace, '/workspace/demo', `${label} IM 默认工作区顶层 defaults`);
  assert.equal(channels.permission, 'auto', `${label} IM 默认权限顶层 defaults`);
  assert.equal(channels.dialog, false, `${label} 通道页无未保存确认层`);
  assert.equal(channels.dirty, 'false', `${label} 通道页未被误判未保存 ${channels.hint}`);

  await cdp.click('[data-settings-tab="system"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'system' && Boolean(document.getElementById('clientAppsSection'))`, `${label} 从通道切回系统页`, 4000);
  const after = await cdp.evalJs(`({
    dialog: Boolean(document.getElementById('settingsUnsavedDialog')),
    dirty: document.getElementById('settingsSaveBar')?.dataset.dirty || '',
  })`);
  assert.equal(after.dialog, false, `${label} 通道切系统无未保存误拦`);
  assert.equal(after.dirty, 'false', `${label} 通道切系统无脏标记`);
  await cdp.waitFor(`document.querySelectorAll('.client-platform-item').length === 6`, `${label} 回系统六端卡片`, 5000);
}

async function inspectLayout(cdp, label) {
  const metrics = await cdp.evalJs(`(() => {
    const card = document.getElementById('clientAppsSection');
    const fold = card.querySelector('.client-sync-fold');
    const groups = card.querySelector('.client-download-groups');
    const selectedBar = card.querySelector('.client-selected-bar');
    const grids = [...card.querySelectorAll('.client-platform-grid')];
    const pane = document.getElementById('settingsPane');
    const sheet = document.getElementById('sheetBody');
    const panel = document.querySelector('.sheet-panel.is-settings') || document.getElementById('sheetPanel');
    const fields = [...card.querySelectorAll('.client-apps-form input, .client-apps-form select')];
    const items = [...card.querySelectorAll('.client-platform-item')];
    const pills = card.querySelector('.client-artifact-pills');
    const pillItems = [...card.querySelectorAll('.client-artifact-pill')];
    const box = element => element
      ? { scroll: element.scrollWidth, client: element.clientWidth, overflow: element.scrollWidth > element.clientWidth + 1 }
      : { scroll: 0, client: 0, overflow: true, missing: true };
    const columns = element => element ? getComputedStyle(element).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
    return {
      innerWidth: window.innerWidth,
      groupCount: card.querySelectorAll('.client-platform-group').length,
      groupLabels: [...card.querySelectorAll('.client-platform-group .client-group-label')].map(element => element.textContent.trim()),
      cards: items.length,
      platforms: items.map(element => element.dataset.clientPlatform || ''),
      icons: items.filter(element => element.querySelector('svg')).length,
      currentCount: card.querySelectorAll('.client-platform-item.is-current').length,
      currentBadge: card.querySelector('.client-platform-item.is-current .client-current-badge')?.textContent.trim() || '',
      selectedCount: card.querySelectorAll('.client-platform-item.is-selected').length,
      selectedPressed: items.filter(element => element.classList.contains('is-selected') && element.getAttribute('aria-pressed') === 'true').length,
      selectedBarPresent: Boolean(selectedBar),
      selectedPlatform: selectedBar?.dataset.selectedPlatform || '',
      barFormat: selectedBar?.querySelector('.client-platform-format')?.textContent.trim() || '',
      barActions: selectedBar ? ['download', 'copy-url'].filter(action => selectedBar.querySelector('[data-client-action="' + action + '"]')).length : 0,
      pillCount: pillItems.length,
      pillLabels: pillItems.map(element => element.textContent.trim()),
      pillActive: pillItems.filter(element => element.classList.contains('is-active')).length,
      pillPressed: pillItems.filter(element => element.classList.contains('is-active') && element.getAttribute('aria-pressed') === 'true').length,
      pillPlacement: pills
        ? pills.previousElementSibling?.classList.contains('client-selected-head') === true
          && pills.nextElementSibling?.classList.contains('client-app-meta') === true
        : true,
      pills: pills ? box(pills) : null,
      groupColumns: columns(groups),
      gridColumns: grids.map(columns),
      gridOverflow: grids.filter(element => element.scrollWidth > element.clientWidth + 1).length,
      minFont: fields.length ? Math.min(...fields.map(element => parseFloat(getComputedStyle(element).fontSize))) : 0,
      doc: box(document.documentElement), card: box(card), fold: box(fold), groups: box(groups), selectedBar: box(selectedBar), pane: box(pane), sheet: box(sheet),
      sheetRect: panel ? (() => {
        const rect = panel.getBoundingClientRect();
        return { width: rect.width, height: rect.height, left: rect.left, right: rect.right };
      })() : { width: 0, height: 0, left: 0, right: 0 },
      closeFocused: document.activeElement?.id === 'sheetCloseBtn',
    };
  })()`);
  assert.equal(metrics.groupCount, 2, `${label} 分栏数量`);
  assert.deepEqual(metrics.groupLabels, ['桌面端', '移动端'], `${label} 分栏标签`);
  assert.equal(metrics.cards, 6, `${label} 六端卡片数量`);
  assert.deepEqual(metrics.platforms, ['macos', 'windows', 'linux', 'ios', 'android', 'harmony'], `${label} 平台顺序`);
  assert.equal(metrics.icons, 6, `${label} 单色品牌 SVG 图标`);
  assert.equal(metrics.currentCount, 1, `${label} 当前设备卡数量`);
  assert.equal(metrics.currentBadge, '当前设备', `${label} 当前设备徽标`);
  assert.equal(metrics.selectedCount, 1, `${label} 选中卡数量`);
  assert.equal(metrics.selectedPressed, 1, `${label} 选中卡 aria-pressed`);
  assert.equal(metrics.selectedBarPresent, true, `${label} 选中平台操作条`);
  assert.equal(metrics.barActions, 2, `${label} 操作条下载/复制直链`);
  assert.ok(clientFormatByPlatform[metrics.selectedPlatform], `${label} 操作条平台 ${metrics.selectedPlatform}`);
  assert.equal(metrics.barFormat, clientFormatByPlatform[metrics.selectedPlatform], `${label} 操作条包格式`);
  const expectedPills = clientPillCount;
  assert.equal(metrics.pillCount, expectedPills[metrics.selectedPlatform] || 0, `${label} 选包胶囊数量 ${metrics.pillLabels.join('|')}`);
  assert.equal(metrics.pillPlacement, true, `${label} 选包胶囊位于标题与元信息之间`);
  if (metrics.pillCount) {
    assert.equal(metrics.pills.overflow, false, `${label} 选包胶囊横向溢出 ${metrics.pills.scroll}>${metrics.pills.client}`);
    assert.equal(metrics.pillActive, 1, `${label} 选包胶囊选中态`);
    assert.equal(metrics.pillPressed, 1, `${label} 选包胶囊 aria-pressed`);
    assert.ok(metrics.pillLabels.every(text => text && !/tar\.gz/i.test(text)), `${label} 更新归档未出现在胶囊中 ${metrics.pillLabels.join('|')}`);
  }
  assert.equal(metrics.gridColumns.length, 2, `${label} 分栏网格数量`);
  assert.ok(metrics.gridColumns.every(count => count === 3), `${label} 每栏 3 列 ${metrics.gridColumns.join('+')}`);
  assert.equal(metrics.gridOverflow, 0, `${label} 平台网格横向溢出`);
  assert.equal(metrics.groupColumns, metrics.innerWidth >= 760 ? 2 : 1, `${label} 分栏列数`);
  assert.ok(metrics.minFont >= 16, `${label} 输入框字号 ${metrics.minFont}`);
  if (metrics.innerWidth === 820) {
    assert.ok(metrics.sheetRect.width <= 800, `${label} 竖屏设置弹窗左右留白 width=${metrics.sheetRect.width}`);
    assert.ok(metrics.sheetRect.height >= 740, `${label} 竖屏设置弹窗高度 height=${metrics.sheetRect.height}`);
  }
  assert.equal(metrics.closeFocused, false, `${label} 关闭按钮未被强制聚焦`);
  for (const key of ['doc', 'card', 'fold', 'groups', 'selectedBar', 'pane', 'sheet']) {
    assert.equal(metrics[key].overflow, false, `${label} ${key} 横向溢出 ${metrics[key].scroll}>${metrics[key].client}`);
  }
  return metrics;
}

const clickPlatform = (cdp, platform) => cdp.click(`.client-platform-item[data-client-platform="${platform}"]`);

// 与 cdp.click 同口径：先滚动到视口中心，再等待元素中心不被浮层（如 uxToast）命中。
async function waitForClickTarget(cdp, selector, label) {
  try {
    await cdp.waitFor(`(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      if (!target) return false;
      target.scrollIntoView({block:'center', inline:'nearest', behavior:'instant'});
      const rect = target.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(hit && (hit === target || target.contains(hit)));
    })()`, label);
  } catch (error) {
    const probe = await cdp.evalJs(`(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      const rect = target?.getBoundingClientRect();
      const hit = rect ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) : null;
      const chain = [];
      let node = hit;
      while (node && chain.length < 6) { chain.push(node.tagName + '#' + (node.id || '') + '.' + String(node.className).split(' ').slice(0, 2).join('.')); node = node.parentElement; }
      const toast = document.getElementById('uxToast');
      return JSON.stringify({ rect: rect ? [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)] : null, hit: chain, toast: toast ? [toast.hidden, toast.textContent.slice(0, 30), getComputedStyle(toast).opacity] : null });
    })()`);
    console.error('CLICK_TARGET ' + label + ' ' + probe);
    throw error;
  }
}

async function expectSelection(cdp, platform, label) {
  await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === ${JSON.stringify(platform)}`, `${label} 操作条同步`);
  const state = await cdp.evalJs(`(() => {
    const bar = document.querySelector('.client-selected-bar');
    const card = document.querySelector('.client-platform-item[data-client-platform="${platform}"]');
    return {
      format: bar?.querySelector('.client-platform-format')?.textContent.trim() || '',
      pressed: card?.getAttribute('aria-pressed') === 'true',
      selected: card?.classList.contains('is-selected') === true,
      download: Boolean(bar?.querySelector('[data-client-action="download"]')),
      copy: Boolean(bar?.querySelector('[data-client-action="copy-url"]')),
      pills: bar ? bar.querySelectorAll('.client-artifact-pill').length : 0,
    };
  })()`);
  assert.equal(state.format, clientFormatByPlatform[platform], `${label} 包格式`);
  assert.equal(state.pressed, true, `${label} aria-pressed`);
  assert.equal(state.selected, true, `${label} is-selected`);
  assert.equal(state.download, true, `${label} 下载按钮`);
  assert.equal(state.copy, true, `${label} 复制直链按钮`);
  assert.equal(state.pills, clientPillCount[platform] || 0, `${label} 选包胶囊数量`);
}

async function readSelectedBar(cdp) {
  return cdp.evalJs(`(() => {
    const bar = document.querySelector('.client-selected-bar');
    if (!bar) return null;
    const download = bar.querySelector('[data-client-action="download"]');
    const copy = bar.querySelector('[data-client-action="copy-url"]');
    const pills = [...bar.querySelectorAll('.client-artifact-pill')];
    return {
      platform: bar.dataset.selectedPlatform || '',
      pillCount: pills.length,
      labels: pills.map(element => element.textContent.trim()),
      active: pills.filter(element => element.classList.contains('is-active')).map(element => element.textContent.trim()),
      pressed: pills.filter(element => element.getAttribute('aria-pressed') === 'true').length,
      downloadUrl: download?.dataset.clientUrl || '',
      copyUrl: copy?.dataset.clientUrl || '',
      size: bar.querySelector('.client-app-meta span')?.textContent.trim() || '',
      mirror: bar.querySelector('.client-app-mirror')?.textContent.trim() || '',
    };
  })()`);
}

// 与 82_native_client_bridge 的 preferredClientArch 同口径：UA-CH 缓存优先，其次原生壳架构，最后 navigator 推断。
async function readPreferredClientArch(cdp) {
  return cdp.evalJs(`(() => {
    const normalize = value => {
      const key = String(value || '').toLowerCase();
      if (['arm64', 'aarch64', 'arm64-v8a'].includes(key)) return 'arm64';
      if (['x64', 'x86_64', 'amd64'].includes(key)) return 'x64';
      if (['x86', 'i386', 'i686'].includes(key)) return 'x86';
      return '';
    };
    const stored = typeof state !== 'undefined' ? normalize(state.clientDetectedArch) : '';
    if (stored) return stored;
    const shell = normalize(window.TailAINative && window.TailAINative.arch);
    if (shell) return shell;
    const text = [navigator.platform, navigator.userAgent].filter(Boolean).join(' ');
    if (/arm64|aarch64/i.test(text)) return 'arm64';
    if (/x86_64|amd64|x64|win32|intel/i.test(text)) return 'x64';
    if (/\\bx86\\b|i386|i686/i.test(text)) return 'x86';
    return '';
  })()`);
}

// 与 sortClientArtifacts / clientArtifactRecommendation 同口径，推导胶囊顺序与推荐徽标。
function expectedPillPlan(items, wanted) {
  const normalize = arch => ({
    aarch64: 'arm64', arm64: 'arm64', 'arm64-v8a': 'arm64',
    x86_64: 'x64', x64: 'x64', amd64: 'x64', x86: 'x86', universal: 'universal',
  }[String(arch).toLowerCase()] || '');
  const rank = item => wanted && normalize(item.arch) === wanted ? 0
    : wanted && normalize(item.arch) === 'universal' ? 1
      : wanted && !normalize(item.arch) ? 2 : 3;
  return items
    .map((item, index) => ({ ...item, index, rank: rank(item) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(item => ({ ...item, pill: `${item.label}${wanted && (normalize(item.arch) === wanted || normalize(item.arch) === 'universal') ? '推荐' : '其他架构'}` }));
}

async function verifyArtifactPills(cdp, label) {
  const wanted = await readPreferredClientArch(cdp);
  const macPlan = expectedPillPlan([
    { label: 'Apple Silicon · DMG', file: 'TailAI-1.1.0-aarch64.dmg', arch: 'aarch64', size: '34 MB' },
    { label: 'Intel · DMG', file: 'TailAI-1.1.0-x86_64.dmg', arch: 'x86_64', size: '33 MB' },
  ], wanted);
  await clickPlatform(cdp, 'macos');
  await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === 'macos'`, `${label} macOS 操作条`);
  const mac = await readSelectedBar(cdp);
  assert.deepEqual(mac.labels, macPlan.map(item => item.pill), `${label} macOS 双架构胶囊 ${mac.labels.join('|')}`);
  assert.equal(mac.pillCount, 2, `${label} macOS 胶囊数量`);
  // 默认选中跟随后端默认直链对应的 Apple Silicon 产物，与胶囊排序解耦。
  const macDefault = macPlan.find(item => item.file === 'TailAI-1.1.0-aarch64.dmg');
  assert.deepEqual(mac.active, [macDefault.pill], `${label} macOS 默认 Apple Silicon ${mac.active.join('|')}`);
  assert.ok(mac.downloadUrl.endsWith(macDefault.file), `${label} macOS 默认下载直链 ${mac.downloadUrl}`);
  assert.equal(mac.copyUrl, mac.downloadUrl, `${label} macOS 复制直链联动`);
  assert.equal(mac.size, macDefault.size, `${label} macOS 默认大小 ${mac.size}`);

  const macIntel = macPlan.find(item => item.file === 'TailAI-1.1.0-x86_64.dmg');
  await cdp.click(`.client-artifact-pill[data-client-artifact="${macIntel.file}"]`);
  await cdp.waitFor(`document.querySelector('.client-artifact-pill.is-active')?.textContent.trim() === ${JSON.stringify(macIntel.pill)}`, `${label} 切换 Intel 胶囊`);
  const intel = await readSelectedBar(cdp);
  assert.deepEqual(intel.active, [macIntel.pill], `${label} macOS Intel 选中态`);
  assert.equal(intel.pressed, 1, `${label} macOS Intel aria-pressed`);
  assert.ok(intel.downloadUrl.endsWith(macIntel.file), `${label} Intel 下载直链 ${intel.downloadUrl}`);
  assert.ok(intel.downloadUrl.includes(`/api/client/download/macos/${macIntel.file}`), `${label} Intel 本地镜像兜底 ${intel.downloadUrl}`);
  assert.ok(!/github\.com/i.test(intel.downloadUrl), `${label} Intel 未回退 GitHub 远端 ${intel.downloadUrl}`);
  assert.equal(intel.copyUrl, intel.downloadUrl, `${label} Intel 复制直链联动`);
  assert.equal(intel.size, macIntel.size, `${label} Intel 包大小 ${intel.size}`);

  // 再点已选平台方卡：默认下载应使用当前胶囊选中的产物。
  await cdp.evalJs(`(() => {
    window.__artifactOpenCalls = [];
    window.__artifactOpenOriginal = window.open;
    window.open = (url, ...rest) => { window.__artifactOpenCalls.push(String(url)); return null; };
  })()`);
  try {
    await clickPlatform(cdp, 'macos');
    await cdp.waitFor(`window.__artifactOpenCalls.some(url => url.includes('${macIntel.file}')) || (window.__nativeCalls || []).some(call => call.type === 'openExternal' && String(call.url || '').includes('${macIntel.file}'))`, `${label} 已选平台方卡默认下载 Intel`, 5000);
    const triggered = await cdp.evalJs(`({
      open: window.__artifactOpenCalls.filter(url => url.includes('${macIntel.file}')).length,
      external: (window.__nativeCalls || []).filter(call => call.type === 'openExternal' && String(call.url || '').includes('${macIntel.file}')).length,
    })`);
    assert.ok(triggered.open > 0 || triggered.external > 0, `${label} 方卡默认下载使用选中产物`);
  } finally {
    await cdp.evalJs(`(() => {
      if (window.__artifactOpenOriginal) window.open = window.__artifactOpenOriginal;
      delete window.__artifactOpenOriginal;
      delete window.__artifactOpenCalls;
    })()`);
  }

  await clickPlatform(cdp, 'linux');
  await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === 'linux'`, `${label} Linux 操作条`);
  const linuxPlan = expectedPillPlan([
    { label: 'x64 · AppImage', file: 'TailAI-1.1.0-x86_64.AppImage', arch: 'x86_64', size: '38 MB' },
    { label: 'x64 · DEB', file: 'TailAI-1.1.0-x86_64.deb', arch: 'x86_64', size: '30 MB' },
    { label: 'ARM64 · AppImage', file: 'TailAI-1.1.0-aarch64.AppImage', arch: 'aarch64', size: '36 MB' },
    { label: 'ARM64 · DEB', file: 'TailAI-1.1.0-aarch64.deb', arch: 'aarch64', size: '29 MB' },
  ], wanted);
  const linux = await readSelectedBar(cdp);
  assert.deepEqual(linux.labels, linuxPlan.map(item => item.pill), `${label} Linux 胶囊标签 ${linux.labels.join('|')}`);
  const linuxDefault = linuxPlan.find(item => item.file === 'TailAI-1.1.0-x86_64.AppImage');
  assert.deepEqual(linux.active, [linuxDefault.pill], `${label} Linux 默认 x64 AppImage ${linux.active.join('|')}`);
  assert.equal(linux.size, linuxDefault.size, `${label} Linux 默认大小 ${linux.size}`);

  const debPlan = linuxPlan.find(item => item.file === 'TailAI-1.1.0-x86_64.deb');
  await cdp.click(`.client-artifact-pill[data-client-artifact="${debPlan.file}"]`);
  await cdp.waitFor(`document.querySelector('.client-artifact-pill.is-active')?.textContent.trim() === ${JSON.stringify(debPlan.pill)}`, `${label} 切换 x64 DEB`);
  const deb = await readSelectedBar(cdp);
  assert.ok(deb.downloadUrl.endsWith(debPlan.file), `${label} DEB 下载直链 ${deb.downloadUrl}`);
  assert.equal(deb.size, debPlan.size, `${label} DEB 包大小 ${deb.size}`);

  const armPlan = linuxPlan.find(item => item.file === 'TailAI-1.1.0-aarch64.AppImage');
  await cdp.click(`.client-artifact-pill[data-client-artifact="${armPlan.file}"]`);
  await cdp.waitFor(`document.querySelector('.client-artifact-pill.is-active')?.textContent.trim() === ${JSON.stringify(armPlan.pill)}`, `${label} 切换 ARM64 AppImage`);
  const arm = await readSelectedBar(cdp);
  assert.ok(arm.downloadUrl.endsWith(armPlan.file), `${label} ARM64 AppImage 下载直链 ${arm.downloadUrl}`);
  assert.equal(arm.size, armPlan.size, `${label} ARM64 AppImage 包大小 ${arm.size}`);

  await clickPlatform(cdp, 'windows');
  await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === 'windows'`, `${label} 回到 Windows 操作条`);
  const windows = await readSelectedBar(cdp);
  assert.equal(windows.pillCount, 0, `${label} 单包平台不渲染胶囊`);
  assert.ok(windows.downloadUrl.endsWith('TailAI-Setup-1.1.0.exe'), `${label} Windows 单包直链 ${windows.downloadUrl}`);

  await clickPlatform(cdp, 'linux');
  await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === 'linux'`, `${label} 回到 Linux 操作条`);
}

async function verifyPlatformSelection(cdp, label, nativePlatform) {
  const expectedCurrent = nativePlatform || 'linux';
  const current = await cdp.evalJs(`document.querySelector('.client-platform-item.is-current')?.dataset.clientPlatform || ''`);
  assert.equal(current, expectedCurrent, `${label} 当前设备卡 ${expectedCurrent}`);

  const selected = await cdp.evalJs(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform || ''`);
  if (selected === 'windows') {
    await clickPlatform(cdp, 'macos');
    await expectSelection(cdp, 'macos', `${label} 切到 macOS`);
    await clickPlatform(cdp, 'windows');
    await expectSelection(cdp, 'windows', `${label} 切回 Windows`);
  } else {
    await clickPlatform(cdp, 'macos');
    await expectSelection(cdp, 'macos', `${label} 切到 macOS`);
  }

  await clickPlatform(cdp, 'ios');
  await expectSelection(cdp, 'ios', `${label} 切到 iOS`);
  assert.equal(await cdp.evalJs(`[...document.querySelectorAll('.client-selected-bar button')].some(button => button.textContent.includes('TestFlight'))`), true, `${label} iOS TestFlight 按钮`);

  await clickPlatform(cdp, 'windows');
  await expectSelection(cdp, 'windows', `${label} 切回 Windows`);

  await cdp.evalJs(`(() => {
    window.__clientOpenCalls = [];
    window.__clientOpenOriginal = window.open;
    window.open = (url, ...rest) => { window.__clientOpenCalls.push(String(url)); return null; };
  })()`);
  try {
    await clickPlatform(cdp, 'windows');
    await cdp.waitFor(`window.__clientOpenCalls.some(url => url.includes('TailAI-Setup-1.1.0.exe')) || (window.__nativeCalls || []).some(call => call.type === 'openExternal' && String(call.url || '').includes('TailAI-Setup-1.1.0.exe'))`, `${label} 选中卡一键下载`, 5000);
    const triggered = await cdp.evalJs(`({
      open: window.__clientOpenCalls.filter(url => url.includes('TailAI-Setup-1.1.0.exe')),
      external: (window.__nativeCalls || []).filter(call => call.type === 'openExternal' && String(call.url || '').includes('TailAI-Setup-1.1.0.exe')).map(call => call.url),
    })`);
    assert.ok(triggered.open.length > 0 || triggered.external.length > 0, `${label} 一键下载 URL`);
    if (nativePlatform === 'windows') assert.ok(triggered.external.length > 0, `${label} Windows openExternal 下载`);
  } finally {
    await cdp.evalJs(`(() => {
      if (window.__clientOpenOriginal) window.open = window.__clientOpenOriginal;
      delete window.__clientOpenOriginal;
      delete window.__clientOpenCalls;
    })()`);
  }
}

async function verifyIosCard(cdp, fixture, label) {
  // 常规夹具必须同时提供 IPA 与 TestFlight，并验证 Safari 指引、布局及复制地址。
  await clickPlatform(cdp, 'ios');
  await expectSelection(cdp, 'ios', `${label} 切到 iOS`);
  const collapsed = await cdp.evalJs(`(() => {
    const bar = document.querySelector('.client-selected-bar');
    const guideButton = bar?.querySelector('[data-client-action="pwa-guide"][data-client-platform="ios"]');
    return {
      guideText: guideButton?.textContent.trim() || '',
      guideExpanded: guideButton?.getAttribute('aria-expanded') || '',
      testflight: [...(bar?.querySelectorAll('[data-client-action="download"]') || [])].some(button => button.textContent.includes('TestFlight')),
    };
  })()`);
  assert.equal(collapsed.guideText, '添加至桌面', `${label} iOS 添加至桌面按钮`);
  assert.equal(collapsed.guideExpanded, 'false', `${label} iOS 添加至桌面按钮初始收起`);
  assert.equal(collapsed.testflight, true, `${label} iOS TestFlight 按钮存在`);

  await cdp.click('.client-selected-bar [data-client-action="pwa-guide"][data-client-platform="ios"]');
  await cdp.waitFor(`Boolean(document.querySelector('.client-harmony-guide[data-ios-guide="1"]'))`, `${label} iOS Safari 指引原地展开`);
  const expanded = await cdp.evalJs(`(() => {
    const section = document.getElementById('clientAppsSection');
    const bar = section?.querySelector('.client-selected-bar');
    const guideButton = bar?.querySelector('[data-client-action="pwa-guide"][data-client-platform="ios"]');
    const guide = section?.querySelector('.client-harmony-guide[data-ios-guide="1"]');
    const copyButton = guide?.querySelector('[data-client-action="copy-site-url"][data-client-platform="ios"]');
    const boxes = [...(section?.querySelectorAll('.client-app-actions button') || [])]
      .filter(button => {
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        return !button.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      })
      .map(button => ({ label: button.textContent.trim(), rect: button.getBoundingClientRect() }));
    const overlaps = [];
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i].rect;
        const b = boxes[j].rect;
        const overlapWidth = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const overlapHeight = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        if (overlapWidth * overlapHeight > 0) overlaps.push(boxes[i].label + ' / ' + boxes[j].label);
      }
    }
    const noOverflow = element => Boolean(element) && element.scrollWidth <= element.clientWidth + 1;
    return {
      guideText: guideButton?.textContent.trim() || '',
      guideExpanded: guideButton?.getAttribute('aria-expanded') || '',
      guideBodyText: guide?.textContent || '',
      copyText: copyButton?.textContent.trim() || '',
      overflow: {
        document: noOverflow(document.documentElement),
        section: noOverflow(section),
        selectedBar: noOverflow(bar),
        guide: noOverflow(guide),
      },
      visibleButtonCount: boxes.length,
      overlaps,
    };
  })()`);
  assert.equal(expanded.guideText, '收起指引', `${label} iOS 指引按钮展开文案`);
  assert.equal(expanded.guideExpanded, 'true', `${label} iOS 指引按钮 aria-expanded`);
  for (const text of ['Safari', '添加到主屏幕', '刷新', 'IPA']) {
    assert.ok(expanded.guideBodyText.includes(text), `${label} iOS 指引包含 ${text}`);
  }
  assert.equal(expanded.copyText, '复制本站地址', `${label} iOS 指引复制本站地址按钮`);
  for (const [name, noOverflow] of Object.entries(expanded.overflow)) {
    assert.equal(noOverflow, true, `${label} iOS 指引展开 ${name} 无横向溢出`);
  }
  assert.ok(expanded.visibleButtonCount > 0, `${label} iOS 操作条存在可见按钮`);
  assert.deepEqual(expanded.overlaps, [], `${label} iOS 操作条可见按钮无重叠 ${expanded.overlaps.join('|')}`);

  // 预置剪贴板桩，验证点击复制的是本站根地址，并检查成功 toast。
  await cdp.evalJs(`(() => {
    window.__iosClipboardOriginal = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    window.__iosCopiedSiteUrl = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__iosCopiedSiteUrl = String(text); } },
    });
  })()`);
  try {
    await cdp.click('.client-harmony-guide[data-ios-guide="1"] [data-client-action="copy-site-url"][data-client-platform="ios"]');
    await cdp.waitFor(`window.__iosCopiedSiteUrl === location.origin + '/' && document.getElementById('uxToast')?.textContent.includes('本站地址已复制')`, `${label} iOS 复制本站地址成功提示`);
    assert.equal(await cdp.evalJs(`window.__iosCopiedSiteUrl`), await cdp.evalJs(`location.origin + '/'`), `${label} iOS 复制文本为本站根地址`);
  } finally {
    await cdp.evalJs(`(() => {
      if (window.__iosClipboardOriginal) Object.defineProperty(navigator, 'clipboard', window.__iosClipboardOriginal);
      else delete navigator.clipboard;
      delete window.__iosClipboardOriginal;
      delete window.__iosCopiedSiteUrl;
    })()`);
  }
  await cdp.click('.client-selected-bar [data-client-action="pwa-guide"][data-client-platform="ios"]');
  await cdp.waitFor(`!document.querySelector('.client-harmony-guide[data-ios-guide="1"]')`, `${label} iOS 原地指引正常收起`);
}

async function verifyHarmonyCard(cdp, fixture, label, testFallback) {
  // 第一阶段：所有四视口浅深色均验证纯血鸿蒙桌面指引、复制地址与展开布局。
  await clickPlatform(cdp, 'harmony');
  await expectSelection(cdp, 'harmony', `${label} 切到鸿蒙`);
  const collapsed = await cdp.evalJs(`(() => {
    const bar = document.querySelector('.client-selected-bar');
    const guideButton = [...bar.querySelectorAll('[data-client-action="pwa-guide"]')];
    return {
      guideText: guideButton.map(button => button.textContent.trim()),
      guideExpanded: guideButton.map(button => button.getAttribute('aria-expanded')),
      storeText: [...bar.querySelectorAll('[data-client-action="download"]')].map(button => button.textContent.trim()),
    };
  })()`);
  assert.equal(collapsed.guideText.length, 1, `${label} 鸿蒙添加至桌面按钮唯一`);
  assert.equal(collapsed.guideText[0], '添加至桌面', `${label} 鸿蒙添加至桌面按钮`);
  assert.deepEqual(collapsed.guideExpanded, ['false'], `${label} 添加至桌面按钮初始收起`);
  assert.ok(collapsed.storeText.includes('商店直达'), `${label} 鸿蒙商店直达按钮`);

  await cdp.click('.client-selected-bar [data-client-action="pwa-guide"]');
  await cdp.waitFor(`Boolean(document.querySelector('.client-harmony-guide[data-harmony-guide="1"]'))`, `${label} 鸿蒙原地指引展开`);
  const expanded = await cdp.evalJs(`(() => {
    const section = document.getElementById('clientAppsSection');
    const bar = section.querySelector('.client-selected-bar');
    const guideButton = bar.querySelector('[data-client-action="pwa-guide"]');
    const guide = section.querySelector('.client-harmony-guide[data-harmony-guide="1"]');
    const copyButton = guide?.querySelector('[data-client-action="copy-site-url"]');
    const boxes = [...section.querySelectorAll('.client-app-actions button')]
      .filter(button => {
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        return !button.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      })
      .map(button => ({ label: button.textContent.trim(), rect: button.getBoundingClientRect() }));
    const overlaps = [];
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i].rect;
        const b = boxes[j].rect;
        const overlapWidth = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const overlapHeight = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        if (overlapWidth * overlapHeight > 0) {
          overlaps.push(boxes[i].label + ' / ' + boxes[j].label);
        }
      }
    }
    const overflow = element => Boolean(element) && element.scrollWidth <= element.clientWidth + 1;
    return {
      guideText: guideButton?.textContent.trim() || '',
      guideExpanded: guideButton?.getAttribute('aria-expanded') || '',
      guideBodyText: guide?.textContent || '',
      copyText: copyButton?.textContent.trim() || '',
      overflow: {
        document: overflow(document.documentElement),
        section: overflow(section),
        selectedBar: overflow(bar),
        guide: overflow(guide),
      },
      overlaps,
      visibleButtonCount: boxes.length,
    };
  })()`);
  assert.equal(expanded.guideText, '收起指引', `${label} 鸿蒙指引按钮展开文案`);
  assert.equal(expanded.guideExpanded, 'true', `${label} 鸿蒙指引按钮 aria-expanded`);
  for (const text of ['添加至桌面', '卓易通', 'HAP Installer']) {
    assert.ok(expanded.guideBodyText.includes(text), `${label} 鸿蒙指引包含 ${text}`);
  }
  assert.equal(expanded.copyText, '复制本站地址', `${label} 鸿蒙指引复制本站地址按钮`);
  for (const [name, noOverflow] of Object.entries(expanded.overflow)) {
    assert.equal(noOverflow, true, `${label} 指引展开 ${name} 无横向溢出`);
  }
  assert.ok(expanded.visibleButtonCount > 0, `${label} 操作条存在可见按钮`);
  assert.deepEqual(expanded.overlaps, [], `${label} 操作条可见按钮无重叠 ${expanded.overlaps.join('|')}`);

  // 预置剪贴板桩，避免 headless 权限差异导致复制断言不稳定。
  await cdp.evalJs(`(() => {
    window.__harmonyClipboardOriginal = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    window.__harmonyCopiedSiteUrl = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__harmonyCopiedSiteUrl = String(text); } },
    });
  })()`);
  try {
    await cdp.click('.client-harmony-guide[data-harmony-guide="1"] [data-client-action="copy-site-url"]');
    await cdp.waitFor(`window.__harmonyCopiedSiteUrl === location.origin + '/' && document.getElementById('uxToast').textContent.includes('本站地址已复制')`, `${label} 复制本站地址成功提示`);
    assert.equal(await cdp.evalJs(`window.__harmonyCopiedSiteUrl`), await cdp.evalJs(`location.origin + '/'`), `${label} 复制文本为本站根地址`);
  } finally {
    await cdp.evalJs(`(() => {
      if (window.__harmonyClipboardOriginal) Object.defineProperty(navigator, 'clipboard', window.__harmonyClipboardOriginal);
      else delete navigator.clipboard;
      delete window.__harmonyClipboardOriginal;
      delete window.__harmonyCopiedSiteUrl;
    })()`);
  }
  await cdp.click('.client-selected-bar [data-client-action="pwa-guide"]');
  await cdp.waitFor(`!document.querySelector('.client-harmony-guide')`, `${label} 鸿蒙原地指引顺利收起`);

  // 第二阶段：浅色主题的四个 Web 视口验证无 HAP 时自动回退 Android APK。
  if (testFallback) {
    try {
      fixture.setHarmonyFallbackMode(true);
      await cdp.click('#clientAppsSection [data-client-action="refresh"]');
      await cdp.waitFor(`document.querySelector('.client-selected-bar [data-client-action="download"]')?.textContent.trim() === '下载 APK'`, `${label} 无 HAP 自动回退 APK`);
      const fallback = await cdp.evalJs(`(() => {
        const section = document.getElementById('clientAppsSection');
        const card = section.querySelector('.client-platform-item[data-client-platform="harmony"]');
        const bar = section.querySelector('.client-selected-bar');
        const download = bar?.querySelector('[data-client-action="download"]');
        return {
          platform: bar?.dataset.selectedPlatform || '',
          ready: card?.classList.contains('is-ready') === true,
          unavailable: card?.classList.contains('is-unavailable') === true,
          cardStatus: card?.querySelector('.client-tile-status')?.textContent.trim() || '',
          version: bar?.querySelector('.client-app-version')?.textContent.trim() || '',
          pillCount: bar?.querySelectorAll('.client-artifact-pill').length ?? -1,
          downloadDisabled: download?.disabled ?? true,
          downloadText: download?.textContent.trim() || '',
          downloadUrl: download?.dataset.clientUrl || '',
          notes: bar?.querySelector('.client-app-notes')?.textContent || '',
          guidePresent: Boolean(section.querySelector('.client-harmony-guide')),
        };
      })()`);
      assert.equal(fallback.platform, 'harmony', `${label} 回退后仍选中鸿蒙`);
      assert.equal(fallback.ready, true, `${label} 回退后方卡为可用状态`);
      assert.equal(fallback.unavailable, false, `${label} 回退后方卡无待同步状态`);
      assert.equal(fallback.cardStatus, 'v1.1.0', `${label} 回退后方卡展示 Android 版本`);
      assert.equal(fallback.version, 'v1.1.0', `${label} 回退后操作条展示 Android 版本`);
      assert.equal(fallback.pillCount, 0, `${label} 回退后不渲染选包胶囊`);
      assert.equal(fallback.downloadDisabled, false, `${label} 回退 APK 下载按钮可用`);
      assert.equal(fallback.downloadText, '下载 APK', `${label} 回退按钮文案`);
      assert.ok(fallback.downloadUrl.endsWith('TailAI-1.1.0.apk'), `${label} 回退下载地址指向签名 APK ${fallback.downloadUrl}`);
      assert.ok(fallback.notes.includes('鸿蒙 4.x'), `${label} 回退说明包含鸿蒙 4.x`);
      assert.ok(fallback.notes.includes('添加至桌面'), `${label} 回退说明包含添加至桌面`);
      assert.equal(fallback.guidePresent, false, `${label} 回退刷新前指引保持收起`);

      await cdp.evalJs(`(() => {
        window.__harmonyFallbackOpenCalls = [];
        window.__harmonyFallbackOpenOriginal = window.open;
        window.open = (url, ...rest) => { window.__harmonyFallbackOpenCalls.push(String(url)); return null; };
      })()`);
      try {
        await clickPlatform(cdp, 'harmony');
        await cdp.waitFor(`window.__harmonyFallbackOpenCalls.some(url => url.endsWith('TailAI-1.1.0.apk'))`, `${label} 已选鸿蒙方卡一键下载回退 APK`);
        const opened = await cdp.evalJs(`window.__harmonyFallbackOpenCalls`);
        assert.ok(opened.includes(fallback.downloadUrl), `${label} 方卡打开当前 APK 下载地址`);
      } finally {
        await cdp.evalJs(`(() => {
          if (window.__harmonyFallbackOpenOriginal) window.open = window.__harmonyFallbackOpenOriginal;
          delete window.__harmonyFallbackOpenOriginal;
          delete window.__harmonyFallbackOpenCalls;
        })()`);
      }

      // 同一次回退刷新顺带验证无 IPA、无 TestFlight 时 iOS 保持桌面直达。
      await clickPlatform(cdp, 'ios');
      await expectSelection(cdp, 'ios', `${label} 回退切到 iOS`);
      const iosFallback = await cdp.evalJs(`(() => {
        const section = document.getElementById('clientAppsSection');
        const card = section?.querySelector('.client-platform-item[data-client-platform="ios"]');
        const bar = section?.querySelector('.client-selected-bar');
        const guideButton = bar?.querySelector('[data-client-action="pwa-guide"]');
        return {
          ready: card?.classList.contains('is-ready') === true,
          unavailable: card?.classList.contains('is-unavailable') === true,
          cardStatus: card?.querySelector('.client-tile-status')?.textContent.trim() || '',
          version: bar?.querySelector('.client-app-version')?.textContent.trim() || '',
          notes: bar?.querySelector('.client-app-notes')?.textContent || '',
          guideAccent: guideButton?.classList.contains('is-accent') === true,
          testflight: [...(bar?.querySelectorAll('[data-client-action="download"]') || [])].some(button => button.textContent.includes('TestFlight')),
        };
      })()`);
      assert.equal(iosFallback.ready, true, `${label} 回退后 iOS 方卡为可用状态`);
      assert.equal(iosFallback.unavailable, false, `${label} 回退后 iOS 方卡无待同步状态`);
      assert.equal(iosFallback.cardStatus, '桌面直达', `${label} 回退后 iOS 方卡状态为桌面直达`);
      assert.equal(iosFallback.version, '桌面直达', `${label} 回退后 iOS 操作条版本为桌面直达`);
      assert.ok(iosFallback.notes.includes('添加到主屏幕'), `${label} 回退后 iOS 说明包含添加到主屏幕`);
      assert.equal(iosFallback.guideAccent, true, `${label} 回退后 iOS 添加至桌面按钮为主操作`);
      assert.equal(iosFallback.testflight, false, `${label} 回退后 iOS 无 TestFlight 按钮`);
      await clickPlatform(cdp, 'ios');
      await cdp.waitFor(`Boolean(document.querySelector('.client-harmony-guide[data-ios-guide="1"]'))`, `${label} 回退后已选 iOS 方卡自动展开桌面指引`);
      await cdp.click('.client-selected-bar [data-client-action="pwa-guide"][data-client-platform="ios"]');
      await cdp.waitFor(`!document.querySelector('.client-harmony-guide[data-ios-guide="1"]')`, `${label} 回退后 iOS 桌面指引正常收起`);

      // 同一次回退刷新顺带验证 Windows 无 EXE 时桌面直达，且不展示灰色下载按钮。
      await clickPlatform(cdp, 'windows');
      await cdp.waitFor(`document.querySelector('.client-selected-bar')?.dataset.selectedPlatform === 'windows'`, `${label} 回退切到 Windows`);
      const windowsFallback = await cdp.evalJs(`(() => {
        const section = document.getElementById('clientAppsSection');
        const card = section?.querySelector('.client-platform-item[data-client-platform="windows"]');
        const bar = section?.querySelector('.client-selected-bar');
        const guideButton = bar?.querySelector('[data-client-action="pwa-guide"][data-client-platform="windows"]');
        return {
          ready: card?.classList.contains('is-ready') === true,
          unavailable: card?.classList.contains('is-unavailable') === true,
          cardStatus: card?.querySelector('.client-tile-status')?.textContent.trim() || '',
          version: bar?.querySelector('.client-app-version')?.textContent.trim() || '',
          format: bar?.querySelector('.client-platform-format')?.textContent.trim() || '',
          notes: bar?.querySelector('.client-app-notes')?.textContent || '',
          downloadCount: bar?.querySelectorAll('[data-client-action="download"]').length ?? -1,
          guideAccent: guideButton?.classList.contains('is-accent') === true,
          guideText: guideButton?.textContent.trim() || '',
          guideExpanded: guideButton?.getAttribute('aria-expanded') || '',
        };
      })()`);
      assert.equal(windowsFallback.ready, true, `${label} 回退后 Windows 方卡为可用状态`);
      assert.equal(windowsFallback.unavailable, false, `${label} 回退后 Windows 方卡无待同步状态`);
      assert.equal(windowsFallback.cardStatus, '桌面直达', `${label} 回退后 Windows 方卡状态为桌面直达`);
      assert.equal(windowsFallback.version, '桌面直达', `${label} 回退后 Windows 操作条版本为桌面直达`);
      assert.equal(windowsFallback.format, clientFormatByPlatform.windows, `${label} 回退后 Windows 包格式为桌面直达`);
      assert.equal(windowsFallback.downloadCount, 0, `${label} 回退后 Windows 不渲染下载按钮`);
      assert.equal(windowsFallback.guideAccent, true, `${label} 回退后 Windows 添加至桌面按钮为主操作`);
      assert.equal(windowsFallback.guideText, '添加至桌面', `${label} 回退后 Windows 添加至桌面按钮文案`);
      assert.equal(windowsFallback.guideExpanded, 'false', `${label} 回退后 Windows 指引初始收起`);
      await cdp.click('.client-selected-bar [data-client-action="pwa-guide"][data-client-platform="windows"]');
      await cdp.waitFor(`Boolean(document.querySelector('.client-harmony-guide[data-windows-guide="1"]'))`, `${label} 回退后 Windows 桌面指引展开`);
      const windowsGuide = await cdp.evalJs(`(() => {
        const section = document.getElementById('clientAppsSection');
        const guide = section?.querySelector('.client-harmony-guide[data-windows-guide="1"]');
        const guideButton = section?.querySelector('.client-selected-bar [data-client-action="pwa-guide"][data-client-platform="windows"]');
        return {
          bodyText: guide?.textContent || '',
          guideText: guideButton?.textContent.trim() || '',
          guideExpanded: guideButton?.getAttribute('aria-expanded') || '',
        };
      })()`);
      assert.ok(windowsGuide.bodyText.includes('Edge'), `${label} 回退后 Windows 指引包含 Edge`);
      assert.ok(windowsGuide.bodyText.includes('Tailscale'), `${label} 回退后 Windows 指引包含 Tailscale`);
      assert.equal(windowsGuide.guideText, '收起指引', `${label} 回退后 Windows 指引按钮展开文案`);
      assert.equal(windowsGuide.guideExpanded, 'true', `${label} 回退后 Windows 指引按钮 aria-expanded`);
      await cdp.click('.client-selected-bar [data-client-action="pwa-guide"][data-client-platform="windows"]');
      await cdp.waitFor(`!document.querySelector('.client-harmony-guide[data-windows-guide="1"]')`, `${label} 回退后 Windows 桌面指引正常收起`);
    } finally {
      // 无论中途断言是否失败，都恢复常规 HAP 夹具与 Linux 选中平台。
      fixture.setHarmonyFallbackMode(false);
      await cdp.click('#clientAppsSection [data-client-action="refresh"]');
      await clickPlatform(cdp, 'harmony');
      await cdp.waitFor(`document.querySelector('.client-selected-bar [data-client-action="download"]')?.textContent.trim() === '下载' && document.querySelector('.client-selected-bar [data-client-action="download"]')?.dataset.clientUrl.endsWith('TailAI-1.1.0.hap')`, `${label} 恢复常规 HAP 下载状态`);
      await clickPlatform(cdp, 'linux');
      await expectSelection(cdp, 'linux', `${label} 回退测试后恢复 Linux`);
    }
  }
}

async function captureShot(cdp, viewport, theme, nativePlatform) {
  if (!shotDir) return;
  const key = `${viewport.width}x${viewport.height}:${theme}:${nativePlatform || 'web'}`;
  if (!shotKeys.has(key)) return;
  await cdp.evalJs(`(() => {
    const section = document.getElementById('clientAppsSection');
    if (!section) return;
    const fold = section.querySelector('.client-sync-fold');
    if (fold) fold.open = false;
    section.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
    if (window.innerWidth <= 430) {
      const bar = section.querySelector('.client-selected-bar');
      if (bar) bar.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
  })()`);
  await sleep(180);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const file = path.join(shotDir, `client-apps-${viewport.width}x${viewport.height}-${theme}-${nativePlatform || 'web'}.png`);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  console.log(`截图｜${file}`);
}

async function exerciseForm(cdp, fixture, label) {
  const beforeSave = fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/client/config').length;
  await cdp.evalJs(`(() => {
    const form = document.querySelector('[data-client-config-form]');
    form.elements.github_repo.value = 'tailaihq/tail-ai';
    form.elements.github_repo.dispatchEvent(new Event('input', {bubbles:true}));
    form.elements.mirror_mode.value = 'github_redirect';
    form.elements.mirror_mode.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await cdp.click('[data-client-config-form] [type="submit"]');
  await cdp.waitFor(`document.getElementById('uxToast').textContent.includes('配置已保存')`, `${label} 保存配置`);
  assert.ok(fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/client/config').length > beforeSave, `${label} 保存配置接口未调用`);

  const beforeSync = fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/client/sync-github').length;
  await waitForClickTarget(cdp, '[data-client-action="sync-github"]', `${label} 保存提示不再遮挡同步按钮`);
  await cdp.click('[data-client-action="sync-github"]');
  await cdp.waitFor(`document.getElementById('uxToast').textContent.includes('同步完成')`, `${label} 立即同步`);
  assert.ok(fixture.calls.filter(call => call.method === 'POST' && call.path === '/api/client/sync-github').length > beforeSync, `${label} 同步接口未调用`);

  const beforeRefresh = fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('force=1')).length;
  await waitForClickTarget(cdp, '#clientAppsSection [data-client-action="refresh"]', `${label} 同步提示不再遮挡刷新按钮`);
  await cdp.click('#clientAppsSection [data-client-action="refresh"]');
  await cdp.waitFor(`document.getElementById('uxToast').textContent.includes('配置已保存') || document.getElementById('uxToast').textContent.includes('同步完成')`, `${label} 刷新等待`);
  for (let i = 0; i < 100; i++) {
    if (fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('force=1')).length > beforeRefresh) break;
    await sleep(30);
  }
  assert.ok(fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('force=1')).length > beforeRefresh, `${label} 刷新接口未调用`);
}

async function inspectClientUpdateBanner(cdp, label, expectedVisible = true) {
  const metrics = await cdp.evalJs(`(() => {
    const banner = document.getElementById('clientUpdateBanner');
    const header = document.querySelector('.floating-header');
    const island = document.querySelector('.composer-island');
    const rect = element => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {left:box.left, top:box.top, right:box.right, bottom:box.bottom, width:box.width, height:box.height};
    };
    const buttons = [...banner.querySelectorAll('button')].filter(button => !button.hidden);
    const note = banner.querySelector('#clientUpdateNotes');
    return {
      innerWidth: window.innerWidth,
      hidden: banner.hidden,
      role: banner.getAttribute('role'),
      live: banner.getAttribute('aria-live'),
      text: banner.querySelector('#clientUpdateText')?.textContent || '',
      notes: note?.textContent || '',
      // 更新说明现为最多两行截断展示（-webkit-line-clamp:2 + overflow hidden）。
      noteEllipsis: note ? getComputedStyle(note).webkitLineClamp === '2' && getComputedStyle(note).overflow === 'hidden' && note.scrollWidth <= note.clientWidth + 1 : true,
      banner: rect(banner), header: rect(header), island: rect(island),
      docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      bannerOverflow: banner.scrollWidth > banner.clientWidth + 1,
      buttonsInside: buttons.every(button => {
        const box = button.getBoundingClientRect();
        const outer = banner.getBoundingClientRect();
        return box.left >= outer.left - 1 && box.right <= outer.right + 1 && box.top >= outer.top - 1 && box.bottom <= outer.bottom + 1;
      }),
      settingsDot: document.getElementById('sideSettingsBtn')?.classList.contains('is-update-available') === true,
      settingsVersion: document.getElementById('sideSettingsBtn')?.dataset.updateVersion || '',
    };
  })()`);
  assert.equal(metrics.hidden, !expectedVisible, `${label} 横幅显隐`);
  if (!expectedVisible) {
    assert.equal(metrics.settingsDot, false, `${label} 浏览器无原生更新红点`);
    assert.equal(metrics.docOverflow, false, `${label} 页面无横向溢出`);
    return metrics;
  }
  assert.equal(metrics.role, 'status', `${label} status 语义`);
  assert.equal(metrics.live, 'polite', `${label} 礼貌播报`);
  assert.match(metrics.text, /发现客户端新版本 v1\.2\.0（当前 v1\.0\.0）/, `${label} 版本文案`);
  assert.equal(metrics.notes, '修复原生通知与主题同步', `${label} 更新说明`);
  if (!metrics.noteEllipsis) {
    const noteProbe = await cdp.evalJs(`(() => {
      const note = document.getElementById('clientUpdateNotes');
      const style = note ? getComputedStyle(note) : null;
      return JSON.stringify({
        scroll: note?.scrollWidth, client: note?.clientWidth,
        overflow: style && [style.overflow, style.textOverflow, style.whiteSpace, style.display, style.webkitLineClamp, style.webkitBoxOrient],
      });
    })()`);
    console.error('NOTE_ELLIPSIS ' + label + ' ' + noteProbe);
  }
  assert.equal(metrics.noteEllipsis, true, `${label} 更新说明两行截断`);
  assert.equal(metrics.docOverflow, false, `${label} 页面零横向溢出`);
  assert.equal(metrics.bannerOverflow, false, `${label} 横幅零横向溢出`);
  assert.equal(metrics.buttonsInside, true, `${label} 按钮未溢出横幅`);
  assert.equal(metrics.settingsDot, true, `${label} 设置按钮更新红点`);
  assert.equal(metrics.settingsVersion, '1.2.0', `${label} 红点版本号`);
  assert.ok(metrics.banner.top >= metrics.header.bottom - 1, `${label} 横幅不遮挡顶栏`);
  assert.ok(metrics.banner.bottom <= metrics.island.top + 1, `${label} 横幅不遮挡输入框`);
  assert.ok(metrics.banner.left >= 0 && metrics.banner.right <= metrics.innerWidth + 1, `${label} 横幅位于视口内`);
  return metrics;
}

async function verifyUpdateViewports(cdp, fixture) {
  const results = [];
  for (const viewport of viewports) {
    for (const theme of themes) {
      const label = `${viewport.width}x${viewport.height} ${theme} 更新横幅`;
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.width <= 430 });
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: nativeScript('android', theme) });
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${fixture.port}/?update=${viewport.width}&theme=${theme}` });
      await cdp.waitFor(`document.readyState === 'complete' && !document.getElementById('clientUpdateBanner')?.hidden`, `${label} 自动展示`, 5000);
      const metrics = await inspectClientUpdateBanner(cdp, label);
      await captureShot(cdp, viewport, theme, 'android');
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      assert.deepEqual(cdp.errors, [], `${label} console/pageerror`);
      results.push({ viewport: label, overflow: metrics.docOverflow });
      console.log(`通过｜${label}｜无遮挡/无横向溢出/红点`);
    }
  }
  return results;
}

async function verifyUpdateLifecycle(cdp, fixture) {
  const navigate = async (query = '') => {
    const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: nativeScript('android', 'light') });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${fixture.port}/${query}` });
    await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('sideSettingsBtn'))`, '更新生命周期页面初始化');
    return identifier;
  };
  let identifier = await navigate();
  await cdp.waitFor(`!document.getElementById('clientUpdateBanner').hidden`, '启动自动检查展示横幅');
  await inspectClientUpdateBanner(cdp, '启动自动更新');
  assert.equal(await cdp.evalJs(`window.__nativeCalls.filter(call => call.type === 'checkShellUpdate').length`), 0, '启动仅请求元数据，不触发旧壳下载');
  const firstRequests = fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('platform=android')).length;
  await cdp.evalJs(`window.__tailaiNativeEvent('native-ready', {})`);
  await sleep(200);
  assert.equal(fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('platform=android')).length, firstRequests, '重复 native-ready 不重复检查');
  await cdp.evalJs(`document.getElementById('clientUpdateDetailsBtn').click()`);
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'system' && Boolean(document.getElementById('clientAppsSection'))`, '查看详情定位系统页');
  assert.ok(await cdp.evalJs(`document.querySelector('.client-update-bar').textContent.includes('可更新至 v1.2.0')`), '设置页显示最近检查状态');
  await cdp.evalJs(`document.getElementById('sheetCloseBtn').click()`);
  await cdp.click('#clientUpdateDismissBtn');
  assert.equal(await cdp.evalJs(`localStorage.getItem('tailai_client_update_dismissed_v1')`), '1.2.0', '忽略版本持久化');
  assert.equal(await cdp.evalJs(`document.getElementById('clientUpdateBanner').hidden`), true, '关闭主横幅');
  assert.equal(await cdp.evalJs(`document.getElementById('sideSettingsBtn').classList.contains('is-update-available')`), true, '忽略后保留设置红点');
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  identifier = await navigate();
  await cdp.waitFor(`window.__nativeCalls.length > 0 && document.getElementById('sideSettingsBtn').classList.contains('is-update-available')`, '刷新后恢复更新状态');
  assert.equal(await cdp.evalJs(`document.getElementById('clientUpdateBanner').hidden`), true, '刷新后同版本不再弹横幅');
  await openClientSettings(cdp, 'android');
  assert.ok(await cdp.evalJs(`document.querySelector('.client-update-bar').textContent.includes('可更新至 v1.2.0')`), '忽略后设置页更新条仍在');
  await cdp.evalJs(`document.getElementById('sheetCloseBtn').click()`);
  fixture.setLatestClientVersion('1.3.0');
  await cdp.evalJs(`window.__nativeNowOffset = 4 * 60 * 60 * 1000 + 1000; document.dispatchEvent(new Event('visibilitychange'))`);
  await cdp.waitFor(`!document.getElementById('clientUpdateBanner').hidden && document.getElementById('clientUpdateText').textContent.includes('v1.3.0')`, '新版本自动恢复横幅');
  assert.equal(await cdp.evalJs(`document.getElementById('sideSettingsBtn').dataset.updateVersion`), '1.3.0', '新版本更新红点');
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  fixture.setLatestClientVersion('1.2.0');
  console.log('通过｜更新生命周期｜启动检查/native-ready 去重/忽略持久化/新版本恢复/详情定位/四小时前台复查');

  await cdp.evalJs(`localStorage.removeItem('tailai_client_update_dismissed_v1')`);
  identifier = await navigate();
  await cdp.waitFor(`!document.getElementById('clientUpdateBanner').hidden`, '进度测试横幅');
  await cdp.evalJs(`window.__tailaiNativeEvent('updater', {status:'downloading', progress:37})`);
  assert.equal(await cdp.evalJs(`document.getElementById('clientUpdateText').textContent`), '正在下载更新 37%', '下载百分比实时更新');
  assert.equal(await cdp.evalJs(`document.getElementById('clientUpdateInstallBtn').disabled`), true, '下载时禁止重复安装');
  await openClientSettings(cdp, 'android');
  assert.ok(await cdp.evalJs(`document.querySelector('.client-update-bar').textContent.includes('正在下载更新 37%')`), '设置页同步下载进度');
  await cdp.evalJs(`document.getElementById('sheetCloseBtn').click()`);
  await cdp.click('#clientUpdateInstallBtn');
  await cdp.evalJs(`window.__nativeInstallError = '安装器异常'; window.__tailaiNativeEvent('updater', {status:'installing'})`);
  // 上面的安装请求已受理，再用失败事件验证两条提示同步与手动下载兜底。
  await cdp.evalJs(`window.__tailaiNativeEvent('updater', {status:'error', message:'安装器异常'})`);
  await cdp.waitFor(`!document.getElementById('clientUpdateManualBtn').hidden`, '安装失败显示手动下载');
  assert.ok(await cdp.evalJs(`document.getElementById('clientUpdateText').textContent.includes('安装器异常')`), '主横幅安装失败文案');
  await openClientSettings(cdp);
  assert.ok(await cdp.evalJs(`Boolean(document.querySelector('[data-client-action="manual-download"]'))`), '设置页手动下载兜底');
  await cdp.evalJs(`document.getElementById('sheetCloseBtn').click()`);
  await cdp.click('#clientUpdateManualBtn');
  await cdp.waitFor(`window.__nativeCalls.some(call => call.type === 'openExternal' && call.url.includes('TailAI-1.2.0.apk'))`, '手动下载调用原生打开直链');
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  console.log('通过｜下载进度/安装失败｜主横幅与设置页同步/手动下载 openExternal');

  // 延迟注入：首屏完全没有桥，注入后 native-ready 应补做主题同步与首次检查。
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const delayed = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: nativeScript('android', 'dark', { delayed: true, shellVersion: '1.0.1' }) });
  const delayedIdentifier = delayed.identifier;
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${fixture.port}/?delayed=1` });
  await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('sideSettingsBtn'))`, '延迟注入页面初始化');
  assert.equal(await cdp.evalJs(`document.getElementById('clientUpdateBanner').hidden`), true, '未注入桥时保持隐藏');
  const beforeDelayed = fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('platform=android')).length;
  await cdp.evalJs(`window.__injectNativeBridge()`);
  await cdp.waitFor(`!document.getElementById('clientUpdateBanner').hidden`, '晚注入自动检查并展示横幅');
  assert.ok(fixture.calls.filter(call => call.path === '/api/client/releases' && call.search.includes('platform=android')).length > beforeDelayed, '晚注入触发元数据检查');
  assert.equal(await cdp.evalJs(`window.__nativeCalls.filter(call => call.type === 'setTheme').length`), 1, '晚注入自动同步主题');
  await cdp.evalJs(`window.__nativeNotReady = true; window.__nativeCheckResult = {status:'ready', latest_version:'1.2.0', notes:'修复原生通知与主题同步'}; window.__tailaiNativeEvent('updater', {status:'ready', latest_version:'1.2.0'})`);
  await cdp.click('#clientUpdateInstallBtn');
  await cdp.waitFor(`window.__nativeCalls.filter(call => call.type === 'checkShellUpdate').length === 1 && window.__nativeCalls.filter(call => call.type === 'installShellUpdate').length === 2`, '旧 Android not-ready 自动拉包并续调安装');
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: delayedIdentifier });
  console.log('通过｜延迟 native-ready｜晚注入检查/主题同步/Android v1.0.1 not-ready 自动续装');
}

async function runCase(cdp, fixture, viewport, theme, nativePlatform) {
  cdp.errors.length = 0;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.width <= 430 });
  const source = nativePlatform ? nativeScript(nativePlatform, theme) : `localStorage.setItem('tailai_theme', ${JSON.stringify(theme)});`;
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${fixture.port}/?viewport=${viewport.width}&theme=${theme}${nativePlatform ? '&native=' + nativePlatform : ''}` });
  await cdp.waitFor(`document.readyState === 'complete' && Boolean(document.getElementById('sideSettingsBtn'))`, `${viewport.name} 页面初始化`);
  await sleep(250);
  await inspectClientUpdateBanner(cdp, `${viewport.width} ${theme} 启动提示`, Boolean(nativePlatform));
  await verifyWorkbenchRefreshButtons(cdp, `${viewport.width} ${theme}${nativePlatform ? ' ' + nativePlatform : ''} 工作台刷新`, !nativePlatform && theme === 'light' && viewport.width === 390);
  await openClientSettings(cdp, nativePlatform);
  await sleep(120);
  assert.notEqual(await cdp.evalJs(`document.activeElement?.id || ''`), 'sheetCloseBtn', `${viewport.width} ${theme} 打开设置未强制聚焦关闭按钮`);
  if (!nativePlatform) {
    await verifyBrowserWorkbenchHidden(cdp, `${viewport.width} ${theme}`);
    await verifyChannelsToSystemSwitch(cdp, fixture, `${viewport.width} ${theme}`);
  }
  if (nativePlatform) await cdp.waitFor(`Boolean(document.querySelector('.client-update-bar'))`, `${nativePlatform} 壳更新提示`, 5000);
  await captureShot(cdp, viewport, theme, nativePlatform);
  const before = await inspectLayout(cdp, `${viewport.width} ${theme} 收起`);
  await verifyPlatformSelection(cdp, `${viewport.width} ${theme}`, nativePlatform);
  await verifyIosCard(cdp, fixture, `${viewport.width} ${theme}${nativePlatform ? ' ' + nativePlatform : ''}`);
  await verifyHarmonyCard(cdp, fixture, `${viewport.width} ${theme}${nativePlatform ? ' ' + nativePlatform : ''}`, !nativePlatform && theme === 'light');
  await verifyArtifactPills(cdp, `${viewport.width} ${theme}`);
  await cdp.click('.client-sync-fold > summary');
  await cdp.waitFor(`document.querySelector('.client-sync-fold').open === true`, '展开更新源配置');
  const expanded = await inspectLayout(cdp, `${viewport.width} ${theme} 展开`);
  await exerciseForm(cdp, fixture, `${viewport.width} ${theme}`);
  const after = await inspectLayout(cdp, `${viewport.width} ${theme} 交互后`);

  if (nativePlatform) {
    const expectedName = nativePlatform === 'android' ? 'Android 原生客户端' : 'Windows 原生客户端';
    assert.ok(await cdp.evalJs(`document.querySelector('.client-shell-banner').textContent.includes(${JSON.stringify(expectedName)})`), `${nativePlatform} 原生状态条`);
    assert.ok(await cdp.evalJs(`document.querySelector('.client-shell-banner').textContent.includes('客户端版本 1.0.0')`), `${nativePlatform} 客户端版本展示`);
    assert.ok(fixture.calls.some(call => call.path === '/api/client/releases' && call.search.includes('current_version=1.0.0')), `${nativePlatform} 客户端版本传入更新检查`);
    assert.ok(await cdp.evalJs(`document.querySelector('.client-update-bar').textContent.includes('1.2.0')`), `${nativePlatform} 更新提示`);
    await waitForClickTarget(cdp, '[data-client-action="check-shell"]', `${nativePlatform} 前序提示不再遮挡检查更新按钮`);
    await cdp.click('[data-client-action="check-shell"]');
    await cdp.waitFor(`document.getElementById('uxToast').textContent.includes('发现客户端新版本 v1.2.0')`, `${nativePlatform} 新壳版本弹提示`);
    assert.ok(fixture.calls.some(call => call.path === '/api/client/releases' && call.search.includes('channel=stable') && call.search.includes('current_version=1.0.0')), `${nativePlatform} 手动元数据检查更新请求`);

    if (nativePlatform === 'windows') {
      await cdp.waitFor(`document.querySelector('.client-apps-bridge small')?.textContent === '已停止'`, 'Windows 本机桥接初始状态');
      await cdp.click('[data-client-action="bridge-toggle"]');
      await cdp.waitFor(`document.querySelector('.client-apps-bridge small')?.textContent === '运行中'`, 'Windows 启动本机桥接');
      await cdp.click('[data-client-action="bridge-toggle"]');
      await cdp.waitFor(`document.querySelector('.client-apps-bridge small')?.textContent === '已停止'`, 'Windows 停止本机桥接');
      const bridgeCalls = await cdp.evalJs(`window.__nativeCalls.filter(call => ['pcBridgeStatus', 'pcBridgeStart', 'pcBridgeStop'].includes(call.type))`);
      assert.ok(bridgeCalls.some(call => call.type === 'pcBridgeStatus'), 'Windows pcBridgeStatus 交互');
      const startCall = bridgeCalls.find(call => call.type === 'pcBridgeStart');
      assert.ok(startCall, 'Windows pcBridgeStart 交互');
      assert.equal(startCall.payload.server_url, `http://127.0.0.1:${fixture.port}`, 'Windows 本机桥接服务地址');
      assert.equal(typeof startCall.payload.token, 'string', 'Windows 本机桥接令牌字段');
      assert.ok(bridgeCalls.some(call => call.type === 'pcBridgeStop'), 'Windows pcBridgeStop 交互');
    }

    await cdp.evalJs(`document.getElementById('sheetCloseBtn').click()`);
    const themeBefore = await cdp.evalJs(`document.documentElement.dataset.theme`);
    const callsBefore = await cdp.evalJs(`window.__nativeCalls.filter(call => call.type === 'setTheme').length`);
    await cdp.evalJs(`document.getElementById('themeBtn').click()`);
    await cdp.waitFor(`window.__nativeCalls.filter(call => call.type === 'setTheme').length > ${callsBefore}`, `${nativePlatform} 主题同步`);
    const themeCall = await cdp.evalJs(`window.__nativeCalls.filter(call => call.type === 'setTheme').at(-1)`);
    assert.equal(themeCall.theme, themeBefore === 'dark' ? 'light' : 'dark', `${nativePlatform} setTheme 主题值`);
    assert.match(themeCall.background, /^#[0-9a-f]{6}$/, `${nativePlatform} setTheme 背景色`);

    const notifyState = await cdp.evalJs(`({
      wsOpen: window.__nativeEventsSocket?.readyState === WebSocket.OPEN,
      browserNotify: window.__browserNotifyEnabled === true,
      running: Boolean(document.querySelector('[data-tid="${threadId}"] .thread-state-ic.is-running')),
      focusedThread: document.querySelector('[data-tid="${threadId}"]')?.getAttribute('aria-current') === 'true'
    })`);
    assert.deepEqual(notifyState, { wsOpen: true, browserNotify: true, running: true, focusedThread: false }, `${nativePlatform} 原生通知前置状态`);
    fixture.broadcast({ type: 'thread_state', thread: { ...bootstrap.threads[0], running: false, status: 'idle' }, finished_status: 'done' });
    await cdp.waitFor(`window.__nativeEvents.some(event => event.type === 'thread_state' && event.thread?.id === '${threadId}' && event.thread.running === false)`, `${nativePlatform} 完成事件送达`);
    await cdp.waitFor(`Boolean(window.__lastNativeNotify)`, `${nativePlatform} 原生通知钩子`);
    const notification = await cdp.evalJs(`window.__lastNativeNotify`);
    assert.equal(notification.scope, 'cloud');
    assert.equal(notification.id, threadId);
    const opensBefore = fixture.calls.filter(call => call.path === `/api/threads/${threadId}`).length;
    await cdp.evalJs(`window.__tailaiOpenTask(${JSON.stringify(notification.scope)}, ${JSON.stringify(notification.id)})`);
    for (let i = 0; i < 100; i++) {
      if (fixture.calls.filter(call => call.path === `/api/threads/${threadId}`).length > opensBefore) break;
      await sleep(30);
    }
    assert.ok(fixture.calls.filter(call => call.path === `/api/threads/${threadId}`).length > opensBefore, `${nativePlatform} 通知回跳未打开任务`);
  }

  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  assert.deepEqual(cdp.errors, [], `${viewport.width} ${theme} ${nativePlatform || 'web'} console/pageerror`);
  return { viewport: `${viewport.width}x${viewport.height}`, theme, native: nativePlatform || 'web', groupColumns: expanded.groupColumns, gridColumns: expanded.gridColumns.join('+'), minFont: expanded.minFont, docOverflow: after.doc.overflow ? after.doc.scroll - after.doc.client : 0, cardOverflow: after.card.overflow ? after.card.scroll - after.card.client : 0 };
}

async function main() {
  await verifyNativeStringRejection();
  await verifyTailscaleAndSameOriginUrls();
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
  const fixture = await startServer();
  const cdp = await launchChromium();
  const results = [];
  try {
    for (const viewport of viewports) {
      for (const theme of themes) {
        const result = await runCase(cdp, fixture, viewport, theme, null);
        results.push(result);
        console.log(`通过｜${result.viewport} ${result.theme} web｜分栏=${result.groupColumns} 网格=${result.gridColumns} 最小字号=${result.minFont}px 页面溢出=${result.docOverflow} 卡片溢出=${result.cardOverflow}`);
      }
    }
    for (const [platform, viewport, theme] of [['android', viewports[3], 'light'], ['windows', viewports[0], 'dark']]) {
      const result = await runCase(cdp, fixture, viewport, theme, platform);
      results.push(result);
      console.log(`通过｜${result.viewport} ${result.theme} ${platform}｜状态条/更新/主题/通知回跳${platform === 'windows' ? '/本机桥接启停' : ''}｜分栏=${result.groupColumns} 网格=${result.gridColumns} 最小字号=${result.minFont}px 页面溢出=${result.docOverflow}`);
    }
    for (const viewport of viewports) {
      for (const theme of themes) {
        await verifyNativeWorkbenchConnection(cdp, fixture, viewport, theme);
        console.log(`通过｜${viewport.width}x${viewport.height} ${theme} 本机工作台连接卡｜顶部展示/真实切换/无横向溢出/无点击区重叠`);
      }
    }
    await verifyNativeWorkbenchConnection(cdp, fixture, viewports[0], 'light', true);
    console.log('通过｜远程工作台连接卡｜远程地址与标识正确/无横向溢出/无点击区重叠');
    await verifyUpdateViewports(cdp, fixture);
    await verifyUpdateLifecycle(cdp, fixture);
    console.log(`多端客户端 UI 验收通过：${results.length} 个既有场景 + 8 个原生工作台视口 + 1 个远程工作台场景 + 8 个更新横幅视口 + 更新生命周期，4 视口浅深色 + Android/Windows 原生壳，console/pageerror=0${shotDir ? `，截图目录 ${shotDir}` : ''}`);
  } finally {
    cdp.close();
    await fixture.close();
  }
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
