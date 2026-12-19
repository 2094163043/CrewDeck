'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const settingsPath = path.join(root, 'static/src/40_settings_history.js');
const source = fs.readFileSync(settingsPath, 'utf8');

execFileSync(process.execPath, ['--check', settingsPath], { stdio: 'pipe' });

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

const onboardingAndQr = sliceBetween('  // 首次访问不自动弹出', '  function recommendedRow(');
const lanCardSource = sliceBetween('  // ── local 模式：局域网 / Tailscale 手机扫码接力设置卡片 ──', '  function openSettingsSheet(');
assert.ok(onboardingAndQr.includes('function maybeOpenOnboardingGuide('), 'missing maybeOpenOnboardingGuide');
assert.ok(onboardingAndQr.includes('function lanQrBuildMatrix('), 'missing built-in QR encoder');
assert.ok(lanCardSource.includes('/api/lan-pairing/enable'), 'missing lan pairing enable');
assert.ok(!/transition\s*:\s*all/i.test(source), 'transition:all is forbidden');
assert.ok(!/api\.qrserver|chart\.googleapis|quickchart|qr-code-generator/i.test(source), 'external QR service is forbidden');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeHarness() {
  const storage = new Map();
  const toasts = [];
  const apiCalls = [];
  const savedPrefs = [];
  const authLaunches = [];
  const overlay = {
    hidden: true,
    dataset: {},
    innerHTML: '',
    attrs: {},
    setAttribute(key, value) { this.attrs[key] = String(value); },
    querySelector(selector) { return selector === '.onboarding-card' ? { focus() {} } : null; },
  };
  const card = { innerHTML: '', remove() { this.removed = true; } };
  const bodyClasses = new Set();
  const state = {
    runtimeProfile: 'vps',
    uiPrefs: {},
    workspaces: [],
    engines: [],
    discoveredEngines: [],
    installedDiscoveredClis: [],
    workspaceDir: '',
    permissionMode: 'auto',
  };
  let nativePickPath = '/tmp/picked-project';
  let apiHandler = async (url, opts = {}) => {
    apiCalls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url === '/api/lan-pairing/status') return { ok: true, enabled: false, active_sessions: 0, ips: { lan_ips: [], tailscale_ips: [], preferred_ip: '' } };
    return { ok: true };
  };
  const context = {
    state,
    ONBOARDING_KEY: 'tailai:onboarding:v1',
    escapeHtml,
    ICONS: { folder: '<svg class="folder-icon"></svg>' },
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    document: {
      activeElement: null,
      body: { classList: { add(name) { bodyClasses.add(name); }, remove(name) { bodyClasses.delete(name); } } },
    },
    navigator: {},
    $: id => id === 'onboardingOverlay' ? overlay : id === 'lanPairingCard' ? card : null,
    normWsPath: value => String(value || '').replace(/[\\/]+$/, ''),
    workspaceDisplayName: value => String(value || ''),
    cleanEngineTitle: id => ({ agy: 'Antigravity', codex: 'Codex', claude: 'Claude', pi: 'Pi' })[id] || id,
    iconForEngine: () => '',
    canPickNativeLocalDirectory: () => true,
    pickNativeLocalDirectory: async () => nativePickPath,
    triggerAuthForEngine: id => { authLaunches.push(id); },
    loginEngineInPty: id => { authLaunches.push(id); },
    replaceEngines: engines => { state.engines = engines; },
    saveUiPrefsNow: async patch => { savedPrefs.push(patch); return { ok: true, prefs: patch }; },
    saveUiPrefs: (patch) => { Object.assign(state.uiPrefs, patch); },
    syncControlsUI: () => {},
    showToast: message => { toasts.push(String(message)); },
    apiFetch: (url, opts) => apiHandler(url, opts),
  };
  vm.createContext(context);
  vm.runInContext(`${onboardingAndQr}\n${lanCardSource}\nthis.testApi={maybeOpenOnboardingGuide,openFirstRunGuide,handleFirstRunGuideClick,finishFirstRunGuide,renderLanPairingCard,applyLanPairingStatus,handleLanPairingAction,loadLanPairingStatus,lanQrBuildMatrix,lanQrSvg,lanQrMaskBit,lanQrBuildDataCodewords,lanQrInterleave,lanQrUtf8Bytes};`, context);
  return {
    ctx: context,
    api: context.testApi,
    overlay,
    card,
    state,
    storage,
    toasts,
    apiCalls,
    savedPrefs,
    authLaunches,
    bodyClasses,
    setApiHandler(handler) { apiHandler = handler; },
    setNativePickPath(value) { nativePickPath = value; },
  };
}

function fakeButton(attrs = {}, dataset = {}) {
  return {
    dataset,
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
  };
}

function parseQrSvg(svg) {
  const version = Number((svg.match(/data-qr-version="(\d+)"/) || [])[1]);
  const ecl = (svg.match(/data-qr-ec="([LMQH])"/) || [])[1];
  const mask = Number((svg.match(/data-qr-mask="(\d+)"/) || [])[1]);
  const viewBox = (svg.match(/viewBox="0 0 (\d+) \1"/) || []);
  const dimension = Number(viewBox[1]);
  const size = version * 4 + 17;
  const quiet = (dimension - size) / 2;
  const dark = new Set();
  for (const match of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    dark.add(`${Number(match[1]) - quiet},${Number(match[2]) - quiet}`);
  }
  return { version, ecl, mask, dimension, size, quiet, dark, isDark: (x, y) => dark.has(`${x},${y}`) };
}

async function testVpsNeverOpensOnboarding() {
  const h = makeHarness();
  h.state.runtimeProfile = 'vps';
  assert.equal(h.api.maybeOpenOnboardingGuide(), false, 'vps mode must not open onboarding');
  assert.equal(h.api.openFirstRunGuide(), false, 'vps mode must not open first-run guide');
  assert.equal(h.overlay.hidden, true, 'vps overlay must stay hidden');
  assert.equal(h.overlay.innerHTML, '', 'vps must not render onboarding markup');
  assert.equal(h.storage.has('tailai:onboarding:v1'), false);
  assert.equal(h.api.renderLanPairingCard(), '', 'vps mode must not render local LAN pairing card');
}

async function testLocalOnboardingThreeSteps() {
  const h = makeHarness();
  h.state.runtimeProfile = 'local';
  h.state.workspaces = [{ name: 'Demo', path: '/tmp/demo' }];
  h.state.engines = [
    { id: 'agy', name: 'Antigravity', logged_in: true },
    { id: 'codex', name: 'Codex', logged_in: false },
    { id: 'claude', name: 'Claude', logged_in: true },
    { id: 'pi', name: 'Pi', logged_in: false },
  ];
  h.state.discoveredEngines = [{ engine_id: 'ext:customcli', name: 'Custom CLI', installed: true, logged_in: false }];

  assert.equal(h.api.maybeOpenOnboardingGuide(), true, 'local uninitialized must open guide');
  assert.equal(h.overlay.hidden, false);
  assert.equal(h.overlay.dataset.mode, 'first-run');
  assert.match(h.overlay.innerHTML, /3 步开干引导/);
  assert.match(h.overlay.innerHTML, /选择本机项目工作区/);
  assert.match(h.overlay.innerHTML, /\/tmp\/demo/);
  assert.match(h.overlay.innerHTML, /data-firstrun-ws-input/);
  assert.match(h.overlay.innerHTML, /选择文件夹/);
  assert.match(h.overlay.innerHTML, /添加并选用此目录/);

  // Step 1：选择已有工作区，并通过原生选择器新增一个工作区。
  h.api.handleFirstRunGuideClick(fakeButton({}, { firstrunWs: '/tmp/demo' }));
  assert.match(h.overlay.innerHTML, /data-firstrun-ws="\/tmp\/demo"[^>]*aria-pressed="true"/);
  h.setApiHandler(async (url, opts = {}) => {
    h.apiCalls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url === '/api/workspaces') return { ok: true, added: { path: '/tmp/picked-project', name: 'picked-project' }, workspaces: [{ name: 'picked-project', path: '/tmp/picked-project' }] };
    if (url === '/api/engines/refresh') return { engines: h.state.engines };
    return { ok: true };
  });
  await vm.runInContext('pickFirstRunWorkspace()', h.ctx);
  assert.equal(h.state.workspaces[0].path, '/tmp/picked-project');
  assert.match(h.overlay.innerHTML, /\/tmp\/picked-project/);

  // Step 2：CLI 列表、已就绪/未登录状态、一键授权与重新扫描。
  h.api.handleFirstRunGuideClick(fakeButton({ 'data-firstrun-next': true }));
  const step2 = h.overlay.innerHTML;
  assert.match(step2, /扫描本机 CLI/);
  assert.match(step2, /重新扫描/);
  assert.match(step2, /Antigravity/);
  assert.match(step2, /Codex/);
  assert.match(step2, /Claude/);
  assert.match(step2, /Pi/);
  assert.match(step2, /Custom CLI/);
  assert.match(step2, /已就绪/);
  assert.match(step2, /未登录/);
  assert.match(step2, /data-firstrun-login="codex"[^>]*>一键登录授权/);
  assert.match(step2, /data-firstrun-login="pi"[^>]*>一键登录授权/);
  assert.ok(!/data-firstrun-login="agy"/.test(step2), 'ready CLI should not show login button');
  h.api.handleFirstRunGuideClick(fakeButton({}, { firstrunLogin: 'codex' }));
  assert.deepEqual(Array.from(h.authLaunches), ['codex']);
  h.api.handleFirstRunGuideClick(fakeButton({ 'data-firstrun-rescan': true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.apiCalls.some(call => call.url === '/api/engines/refresh' && call.method === 'POST'), 'rescan must POST /api/engines/refresh');

  // Step 3：默认选中托管自动 managed_auto，可切换，开始使用后持久化并关闭。
  h.api.handleFirstRunGuideClick(fakeButton({ 'data-firstrun-next': true }));
  const step3 = h.overlay.innerHTML;
  assert.match(step3, /选择默认权限档/);
  assert.match(step3, /托管自动（推荐）/);
  assert.match(step3, /仅规划/);
  assert.match(step3, /全自动/);
  assert.match(step3, /data-firstrun-perm="managed_auto"[^>]*aria-pressed="true"/);
  assert.match(step3, /data-firstrun-finish/);
  assert.match(step3, /开始使用/);
  h.api.handleFirstRunGuideClick(fakeButton({ 'data-firstrun-perm': true }, { firstrunPerm: 'plan' }));
  assert.match(h.overlay.innerHTML, /data-firstrun-perm="plan"[^>]*aria-pressed="true"/);
  h.api.handleFirstRunGuideClick(fakeButton({ 'data-firstrun-perm': true }, { firstrunPerm: 'managed_auto' }));
  h.api.handleFirstRunGuideClick(fakeButton({ 'data-firstrun-finish': true }));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(h.savedPrefs.length >= 1, 'finish must save ui prefs');
  const saved = h.savedPrefs.at(-1);
  assert.equal(saved.default_permission_mode, 'managed_auto');
  assert.equal(saved.local_onboarding_done, true);
  assert.equal(saved.last_permission_mode, 'managed_auto');
  assert.equal(saved.last_workspace_dir, '/tmp/picked-project');
  assert.equal(h.state.uiPrefs.default_permission_mode, 'managed_auto');
  assert.equal(h.state.uiPrefs.local_onboarding_done, true);
  assert.equal(h.state.permissionMode, 'managed_auto');
  const stored = JSON.parse(h.storage.get('tailai:onboarding:v1'));
  assert.equal(stored.status, 'done');
  assert.equal(stored.local_onboarding_done, true);
  assert.equal(h.overlay.hidden, true, 'overlay must close after finish');
  assert.equal(h.api.maybeOpenOnboardingGuide(), false, 'completed onboarding must not open again');
  assert.equal(h.overlay.hidden, true);

  // 仅 localStorage 或仅 uiPrefs 任一标记完成都不再打扰。
  h.storage.delete('tailai:onboarding:v1');
  assert.equal(h.api.maybeOpenOnboardingGuide(), false, 'ui_prefs.local_onboarding_done must suppress guide');
  h.state.uiPrefs.local_onboarding_done = false;
  h.storage.set('tailai:onboarding:v1', JSON.stringify({ status: 'done' }));
  assert.equal(h.api.maybeOpenOnboardingGuide(), false, 'localStorage onboarding marker must suppress guide');
}

function expectedFormatBits(ecl, mask) {
  const eclBits = { L: 1, M: 0, Q: 3, H: 2 }[ecl];
  const data = (eclBits << 3) | mask;
  let remainder = data << 10;
  for (let i = 14; i >= 10; i--) if ((remainder >>> i) & 1) remainder ^= 0x537 << (i - 10);
  return (((data << 10) | remainder) ^ 0x5412) >>> 0;
}

function testQrSvgGenerator() {
  const h = makeHarness();
  const urls = [
    'http://192.168.1.10:18880/api/lan-pairing/pair?token=' + 'abc123'.padEnd(43, 'x'),  // privacy-audit: ignore
    'http://192.168.1.10:18880/api/lan-pairing/pair?token=abc123',  // privacy-audit: ignore
    'http://100.64.0.103:18880/api/lan-pairing/pair?token=' + 'T'.repeat(43),  // privacy-audit: ignore
  ];
  for (const url of urls) {
    const svg = h.api.lanQrSvg(url);
    assert.match(svg, /^<svg\b/);
    assert.match(svg, /<\/svg>$/);
    assert.match(svg, /viewBox="0 0 \d+ \d+"/);
    assert.match(svg, /<path d="M\d+ \d+h1v1h-1z/);
    assert.match(svg, /<rect width="\d+" height="\d+" fill="#ffffff"\/>/);
    assert.ok(!/https?:\/\//i.test(svg), 'SVG must not contain or request external URLs');
    assert.ok(!/fetch\s*\(|XMLHttpRequest|\.src\s*=|url\(/i.test(svg), 'SVG must be offline');

    const qr = parseQrSvg(svg);
    assert.ok(qr.version >= 1 && qr.version <= 6, `QR version out of range: ${qr.version}`);
    assert.ok(['L', 'M', 'Q', 'H'].includes(qr.ecl));
    assert.ok(qr.mask >= 0 && qr.mask <= 7);
    assert.equal(qr.dimension, qr.size + 8, 'must include 4-module quiet zone');

    // 三个定位探测图形（Finder Pattern）必须严格符合标准 7x7 形状。
    for (const [cx, cy] of [[0, 0], [qr.size - 7, 0], [0, qr.size - 7]]) {
      for (let dy = 0; dy < 7; dy++) {
        for (let dx = 0; dx < 7; dx++) {
          const expected = Math.max(Math.abs(dx - 3), Math.abs(dy - 3)) !== 2;
          assert.equal(qr.isDark(cx + dx, cy + dy), expected, `finder mismatch at ${cx + dx},${cy + dy}`);
        }
      }
    }
    // 定时图形与固定暗模块。
    for (let i = 8; i < qr.size - 8; i++) {
      assert.equal(qr.isDark(i, 6), i % 2 === 0, `horizontal timing mismatch at ${i}`);
      assert.equal(qr.isDark(6, i), i % 2 === 0, `vertical timing mismatch at ${i}`);
    }
    assert.equal(qr.isDark(8, qr.size - 8), true, 'dark module missing');

    // 格式信息 BCH 编码必须与 EC 级别 / 掩码一致。
    const coords = [];
    for (let i = 0; i <= 5; i++) coords.push([8, i]);
    coords.push([8, 7], [8, 8], [7, 8]);
    for (let i = 9; i < 15; i++) coords.push([14 - i, 8]);
    let bits = 0;
    for (let i = 0; i < 15; i++) if (qr.isDark(coords[i][0], coords[i][1])) bits |= 1 << i;
    assert.equal(bits >>> 0, expectedFormatBits(qr.ecl, qr.mask), 'format bits mismatch');
  }
}

async function testLanPairingCardAndActions() {
  const h = makeHarness();
  h.state.runtimeProfile = 'local';
  const url1 = 'http://192.168.1.10:18880/api/lan-pairing/pair?token=first-token-abc123';  // privacy-audit: ignore
  const url2 = 'http://192.168.1.10:18880/api/lan-pairing/pair?token=second-token-def456';  // privacy-audit: ignore
  const ips = { lan_ips: ['192.168.1.10'], tailscale_ips: ['100.64.0.2'], preferred_ip: '192.168.1.10' };  // privacy-audit: ignore
  h.api.applyLanPairingStatus({ enabled: false, active_sessions: 0, ips });
  let initial = h.api.renderLanPairingCard();
  assert.match(initial, /手机扫码接力（局域网 \/ Tailscale）/);
  assert.match(initial, /允许局域网 \/ Tailscale 手机访问/);
  assert.match(initial, /aria-checked="false"/);
  assert.match(initial, /当前未开启/);
  assert.ok(!/<svg/.test(initial), 'disabled card must not show QR');

  h.setApiHandler(async (url, opts = {}) => {
    h.apiCalls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url === '/api/lan-pairing/enable') {
      return { ok: true, enabled: true, pairing_url: url1, qr_payload: url1, expires_at: 1799999999, ips, token_preview: 'firs…c123' };
    }
    if (url === '/api/lan-pairing/refresh') {
      return { ok: true, enabled: true, pairing_url: url2, qr_payload: url2, expires_at: 1800000000, ips, token_preview: 'seco…f456' };
    }
    if (url === '/api/lan-pairing/disable') {
      return { ok: true, enabled: false, revoked_tokens: 1, revoked_sessions: 2 };
    }
    if (url === '/api/lan-pairing/status') {
      return { ok: true, enabled: false, active_sessions: 0, ips, pairing_url: '', expires_at: 0, token_preview: '' };
    }
    throw new Error('unexpected ' + url);
  });

  // 开启：POST /api/lan-pairing/enable
  await h.api.handleLanPairingAction('toggle');
  assert.equal(h.apiCalls[0].url, '/api/lan-pairing/enable');
  assert.equal(h.apiCalls[0].method, 'POST');
  let active = h.api.renderLanPairingCard();
  assert.match(active, /aria-checked="true"/);
  assert.match(active, /data-lan-pairing-active/);
  assert.match(active, /局域网 · 192\.168\.1\.10/);
  assert.match(active, /Tailscale · 100\.64\.1\.2/);
  assert.match(active, /data-lan-pairing-url/);
  assert.ok(active.includes(escapeHtml(url1)), 'pairing URL must be displayed escaped');
  assert.match(active, /<svg\b[^>]*class="lan-pairing-qr-svg"|class="lan-pairing-qr-svg"/);
  assert.match(active, /刷新令牌/);
  assert.match(active, /关闭并吊销临时令牌/);
  assert.match(active, /复制配对链接/);
  assert.match(active, /overflow-wrap:anywhere/);
  assert.match(active, /white-space:nowrap/);
  assert.match(active, /令牌预览 firs…c123/);

  // 刷新：POST /api/lan-pairing/refresh
  await h.api.handleLanPairingAction('refresh');
  const refreshCall = h.apiCalls.at(-1);
  assert.equal(refreshCall.url, '/api/lan-pairing/refresh');
  assert.equal(refreshCall.method, 'POST');
  active = h.api.renderLanPairingCard();
  assert.ok(active.includes(escapeHtml(url2)), 'refreshed URL must replace old URL');
  assert.ok(!active.includes(escapeHtml(url1)), 'old URL should be replaced');
  assert.match(active, /令牌预览 seco…f456/);

  // 关闭并吊销：POST /api/lan-pairing/disable
  await h.api.handleLanPairingAction('toggle');
  const disableCall = h.apiCalls.at(-1);
  assert.equal(disableCall.url, '/api/lan-pairing/disable');
  assert.equal(disableCall.method, 'POST');
  const disabled = h.api.renderLanPairingCard();
  assert.match(disabled, /aria-checked="false"/);
  assert.match(disabled, /当前未开启/);
  assert.ok(!/data-lan-pairing-active/.test(disabled), 'disabled card must hide QR area');
  assert.ok(!/<svg/.test(disabled), 'disabled card must remove QR svg');
  assert.ok(h.toasts.some(message => /已关闭并吊销临时令牌（令牌 1 · 会话 2）/.test(message)), 'disable toast should report revoked counts');

  // 读取状态：GET /api/lan-pairing/status
  const statusBefore = h.apiCalls.length;
  await h.api.loadLanPairingStatus();
  assert.equal(h.apiCalls[statusBefore].url, '/api/lan-pairing/status');
  assert.equal(h.apiCalls[statusBefore].method, 'GET');

  // 动态 IP / URL 必须严格转义，禁止 XSS。
  const xss = {
    lan_ips: ['192.168.1.10"><img src=x onerror=alert(1)>'],  // privacy-audit: ignore
    tailscale_ips: ['<script>alert(2)</script>'],
    preferred_ip: '"><svg onload=alert(3)>',
  };
  const xssUrl = 'http://192.168.1.10:18880/api/lan-pairing/pair?token="><script>alert(4)</script>';  // privacy-audit: ignore
  h.api.applyLanPairingStatus({
    enabled: true,
    pairing_url: xssUrl,
    qr_payload: xssUrl,
    expires_at: 1799999999,
    ips: xss,
    token_preview: '<img src=x onerror=alert(5)>',
    active_sessions: 1,
  });
  const xssHtml = h.api.renderLanPairingCard();
  assert.ok(!xssHtml.includes('<img'), 'raw img tag must never be injected');
  assert.ok(!xssHtml.includes('<script'), 'raw script tag must never be injected');
  assert.ok(!xssHtml.includes('"><svg onload'), 'raw attribute breakout must never be injected');
  assert.ok(xssHtml.includes('&lt;script&gt;alert(2)&lt;/script&gt;'), 'tailscale IP must be escaped');
  assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'), 'LAN IP must be escaped');
  assert.ok(xssHtml.includes('&quot;&gt;&lt;svg onload=alert(3)&gt;'), 'preferred IP must be escaped');
  assert.ok(xssHtml.includes('&lt;script&gt;alert(4)&lt;/script&gt;'), 'pairing URL must be escaped');
  assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(5)&gt;'), 'token preview must be escaped');

  // 错误信息同样必须转义。
  h.setApiHandler(async () => { throw new Error('<img src=x onerror=alert(6)>'); });
  h.api.applyLanPairingStatus({ enabled: false, ips: { lan_ips: [], tailscale_ips: [], preferred_ip: '' } });
  await h.api.handleLanPairingAction('toggle');
  const errorHtml = h.api.renderLanPairingCard();
  assert.ok(!errorHtml.includes('<img src=x'), 'error message must be escaped');
  assert.ok(errorHtml.includes('&lt;img src=x onerror=alert(6)&gt;'));
}

(async () => {
  await testVpsNeverOpensOnboarding();
  await testLocalOnboardingThreeSteps();
  testQrSvgGenerator();
  await testLanPairingCardAndActions();
  console.log('PASS test_local_onboarding_and_qr_ui');
  console.log('  vps guard: PASS');
  console.log('  local 3-step onboarding + persistence: PASS');
  console.log('  offline QR SVG (finder/timing/format bits): PASS');
  console.log('  lan pairing enable/refresh/disable + XSS escaping: PASS');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
