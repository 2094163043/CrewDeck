/**
 * 本机前端开发预览 + 元素点选批注 单元测试（node 环境，无浏览器依赖）
 * 运行：node tests/test_local_preview_annotate.cjs
 * 覆盖：normalizeLocalDevUrl 安全校验、buildUniqueCssSelector 选择器生成、
 *       extractElementSummary 文本摘要截断、formatElementAnnotationPrompt 批注组装、
 *       local / vps 下 isLocalAnnotateEligible 开关与降级逻辑。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC_80 = path.join(__dirname, '..', 'static', 'src', '80_cowork_preview_board.js');
const src80 = fs.readFileSync(SRC_80, 'utf8');

let failed = 0;
let total = 0;
const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

async function run() {
  for (const { name, fn } of cases) {
    total++;
    try {
      await fn();
      console.log('  通过  ' + name);
    } catch (e) {
      failed++;
      console.log('  失败  ' + name);
      console.log('        ' + String(e && e.message ? e.message : e).split('\n').join('\n        '));
    }
  }
  console.log('\n合计 ' + total + ' 项，通过 ' + (total - failed) + ' 项，失败 ' + failed + ' 项');
  if (failed) process.exit(1);
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

// 以最小沙箱加载预览面板模块，可按用例注入 hasCap 与 runtimeProfile
function loadAnnotateModule({ hasCap, profile } = {}) {
  const elements = {};
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Event: class { constructor(type) { this.type = type; } },
    state: {
      selectedWorkspace: { dir: '/ws' },
      activeThreadId: 't1',
      ...(profile ? { runtimeProfile: profile } : {})
    },
    escapeHtml,
    renderMarkdown: () => '',
    showToast: () => {},
    openSheet: () => {},
    apiFetch: async () => ({}),
  };
  if (typeof hasCap === 'function') sandbox.hasCap = hasCap;
  sandbox.document = {
    getElementById: id => elements[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => ({ style: {}, click: () => {}, remove: () => {}, setAttribute: () => {} }),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src80, sandbox, { filename: '80_cowork_preview_board.js' });
  const api = sandbox.TailAIPreviewAnnotate;
  assert.ok(api && typeof api === 'object', 'window.TailAIPreviewAnnotate 未导出');
  ['buildUniqueCssSelector', 'normalizeLocalDevUrl', 'formatElementAnnotationPrompt', 'isLocalAnnotateEligible']
    .forEach(fn => assert.strictEqual(typeof api[fn], 'function', '缺少导出函数 ' + fn));
  return { api, sandbox };
}

test('静态：源文件含点选批注入口与关键守卫标记', function () {
  ['TailAIPreviewAnnotate', 'local_preview_annotate', '点选元素批注', '本机开发预览',
   'normalizeLocalDevUrl', 'isLocalAnnotateEligible', 'buildUniqueCssSelector',
   'extractElementSummary', 'formatElementAnnotationPrompt', 'isComposing',
   'pvDevUrl', 'data-pv-annotate-toggle']
    .forEach(marker => assert.ok(src80.includes(marker), '80_cowork_preview_board.js 缺少标记 ' + marker));
});

/* ---------------- normalizeLocalDevUrl ---------------- */

test('地址校验：放行 localhost / 127.0.0.1 / [::1] / 同源相对路径', function () {
  const { api } = loadAnnotateModule();
  assert.strictEqual(api.normalizeLocalDevUrl('http://localhost:5173'), 'http://localhost:5173');
  assert.strictEqual(api.normalizeLocalDevUrl(' http://localhost:5173/app?x=1 '), 'http://localhost:5173/app?x=1');
  assert.strictEqual(api.normalizeLocalDevUrl('http://127.0.0.1:5173'), 'http://127.0.0.1:5173');
  assert.strictEqual(api.normalizeLocalDevUrl('http://[::1]:5173/demo.html'), 'http://[::1]:5173/demo.html');
  assert.strictEqual(api.normalizeLocalDevUrl('/preview/index.html'), '/preview/index.html');
  assert.strictEqual(api.normalizeLocalDevUrl('/api/preview/raw?path=index.html&workspace=/ws'), '/api/preview/raw?path=index.html&workspace=/ws');
  assert.strictEqual(api.normalizeLocalDevUrl('./index.html'), './index.html');
  assert.strictEqual(api.normalizeLocalDevUrl('localhost:5173'), 'http://localhost:5173');
  assert.strictEqual(api.normalizeLocalDevUrl('5173'), 'http://127.0.0.1:5173');
});

test('地址校验：拦截外网、危险协议、协议相对与非法端口', function () {
  const { api } = loadAnnotateModule();
  [
    'https://example.com', 'http://example.com/app', 'http://192.168.1.20:5173',  // privacy-audit: ignore
    'http://localhost.evil.com:5173', 'http://127.0.0.1.evil.com:5173',
    'http://localhost@evil.com', 'https://localhost:5173',
    'javascript:alert(1)', 'JavaScript:alert(1)', 'file:///etc/passwd',
    'data:text/html,<h1>x</h1>', 'vbscript:msgbox(1)', '//evil.com/x',
    'http://127.0.0.1:99999', 'http://localhost:0', '/\\evil.com', ''
  ].forEach(input => {
    assert.strictEqual(api.normalizeLocalDevUrl(input), '', '应拒绝非法地址：' + input);
  });
});

/* ---------------- buildUniqueCssSelector / extractElementSummary ---------------- */

test('选择器：优先返回唯一 id', function () {
  const { api } = loadAnnotateModule();
  const el = { nodeType: 1, tagName: 'DIV', id: 'hero-banner', className: 'banner big' };
  assert.strictEqual(api.buildUniqueCssSelector(el), '#hero-banner');
});

test('选择器：class 与 nth-of-type 祖先路径生成', function () {
  const { api } = loadAnnotateModule();
  const ul = { nodeType: 1, tagName: 'UL', className: 'nav', parentElement: null, children: [] };
  const li1 = { nodeType: 1, tagName: 'LI', className: 'item active', parentElement: ul, children: [] };
  const li2 = { nodeType: 1, tagName: 'LI', className: 'item', parentElement: ul, children: [] };
  const span = { nodeType: 1, tagName: 'SPAN', className: 'label', parentElement: li2, children: [] };
  ul.children = [li1, li2];
  li1.parentNode = ul; li2.parentNode = ul; span.parentNode = li2;
  li2.children = [span];

  const liSel = api.buildUniqueCssSelector(li2);
  assert.ok(liSel.includes('ul.nav'), '应包含父级 class 路径：' + liSel);
  assert.ok(liSel.includes('li.item'), '应包含目标 class：' + liSel);
  assert.ok(liSel.includes(':nth-of-type(2)'), '同级重复标签应生成 nth-of-type(2)：' + liSel);

  const spanSel = api.buildUniqueCssSelector(span);
  assert.ok(spanSel.includes('span.label'), '应包含子元素 class：' + spanSel);
  assert.ok(spanSel.includes('>'), '应使用后代路径组合：' + spanSel);
});

test('摘要：文本空白归一、超长截断并回退到属性', function () {
  const { api } = loadAnnotateModule();
  assert.strictEqual(api.extractElementSummary({ textContent: '  立即\n  提交   订单  ' }), '立即 提交 订单');
  const longText = '这是一段非常长的按钮说明文字'.repeat(12);
  const cut = api.extractElementSummary({ textContent: longText }, 20);
  assert.ok(cut.endsWith('…'), '超长文本应以省略号结尾：' + cut);
  assert.ok(cut.length <= 20, '截断后长度不应超过上限：' + cut.length);
  assert.strictEqual(api.extractElementSummary({ getAttribute: name => name === 'aria-label' ? '关闭弹窗' : '' }), '关闭弹窗');
});

/* ---------------- formatElementAnnotationPrompt ---------------- */

test('批注格式：包含页面路径、选择器、文本摘要、视口与用户批注', function () {
  const { api } = loadAnnotateModule();
  const out = api.formatElementAnnotationPrompt({
    url: 'http://127.0.0.1:5173/pricing',
    selector: 'section.pricing > button.primary:nth-of-type(2)',
    summary: '立即升级',
    viewport: { width: 1440, height: 900 },
    rect: { x: 120, y: 480, width: 168, height: 44 },
    snapshot: '源 http://127.0.0.1:5173/pricing | 视口 1440x900 | DOM快照 <button>立即升级</button>',
    note: '按钮圆角改为 8px，间距加大'
  });
  assert.ok(out.includes('【前端元素批注】'), '缺少批注标题');
  assert.ok(out.includes('http://127.0.0.1:5173/pricing'), '缺少页面 URL');
  assert.ok(out.includes('section.pricing > button.primary:nth-of-type(2)'), '缺少 CSS 选择器');
  assert.ok(out.includes('立即升级'), '缺少元素文本摘要');
  assert.ok(out.includes('1440x900'), '缺少视口宽x高');
  assert.ok(out.includes('120,480 168x44'), '缺少元素边界');
  assert.ok(out.includes('预览快照/引用'), '缺少预览快照/引用');
  assert.ok(out.includes('按钮圆角改为 8px，间距加大'), '缺少用户批注');
});

test('批注格式：兼容文件路径与旧字段别名', function () {
  const { api } = loadAnnotateModule();
  const out = api.formatElementAnnotationPrompt({
    path: 'src/pages/home.html',
    cssSelector: '#loginBtn',
    textSummary: '登录',
    viewportWidth: 390,
    viewportHeight: 844,
    comment: '移动端按钮宽度占满'
  });
  assert.ok(out.includes('src/pages/home.html'), '缺少文件路径');
  assert.ok(out.includes('#loginBtn'), '缺少选择器');
  assert.ok(out.includes('登录'), '缺少文本摘要');
  assert.ok(out.includes('390x844'), '缺少视口信息');
  assert.ok(out.includes('移动端按钮宽度占满'), '缺少批注说明');
});

/* ---------------- isLocalAnnotateEligible ---------------- */

test('开关：local 能力开启时允许任意页面开启批注', function () {
  const { api } = loadAnnotateModule({
    profile: 'local',
    hasCap: name => name === 'local_preview_annotate'
  });
  assert.strictEqual(api.isLocalAnnotateEligible('https://docs.example.com/page'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('http://127.0.0.1:5173'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('/api/preview/raw?path=index.html'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('javascript:alert(1)'), false);
});

test('开关：vps 且非同源/非 localhost 外链自动降级关闭', function () {
  const { api } = loadAnnotateModule({
    profile: 'vps',
    hasCap: () => false
  });
  assert.strictEqual(api.isLocalAnnotateEligible('https://docs.example.com/page'), false);
  assert.strictEqual(api.isLocalAnnotateEligible('http://example.com:5173'), false);
  assert.strictEqual(api.isLocalAnnotateEligible(''), false);
  assert.strictEqual(api.isLocalAnnotateEligible('http://localhost:5173'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('http://127.0.0.1:3000'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('http://[::1]:5173'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('/api/preview/raw?path=index.html'), true);
  assert.strictEqual(api.isLocalAnnotateEligible('javascript:alert(1)'), false);
});

test('开关：vps 即使旧默认能力为 true，也不对非本机外链开启', function () {
  const { api } = loadAnnotateModule({
    profile: 'vps',
    hasCap: name => name === 'local_preview_annotate'
  });
  assert.strictEqual(api.isLocalAnnotateEligible('https://external.example.com/app'), false);
  assert.strictEqual(api.isLocalAnnotateEligible('http://127.0.0.1:5173'), true);
});

test('开关：local 画像下显式关闭能力时，仅保留本机/同源地址', function () {
  const { api } = loadAnnotateModule({
    profile: 'local',
    hasCap: () => false
  });
  assert.strictEqual(api.isLocalAnnotateEligible('https://external.example.com/app'), false);
  assert.strictEqual(api.isLocalAnnotateEligible('http://localhost:5173'), true);
});

run();
