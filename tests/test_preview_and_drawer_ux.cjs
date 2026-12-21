/**
 * TailAI 预览面板与概览抽屉扩展 单元测试（node 环境，无浏览器依赖）
 * 运行：node tests/test_preview_and_drawer_ux.cjs
 * 覆盖：W2-F4B 预览动作增强（下载/加入草稿/TailAIPreviewBridge）与右侧概览抽屉
 *       宿主机负载条（#drawerHostMetrics）、子代理谱系树（#drawerSubagentTree）的
 *       静态约束与纯格式化逻辑。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC_80 = path.join(__dirname, '..', 'static', 'src', '80_cowork_preview_board.js');
const SRC_40 = path.join(__dirname, '..', 'static', 'src', '40_settings_history.js');

let failed = 0;
let total = 0;
const cases = [];
// 顺序登记用例；fn 可为同步或返回 Promise 的异步函数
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
}

const src80 = fs.readFileSync(SRC_80, 'utf8');
const src40 = fs.readFileSync(SRC_40, 'utf8');

/* ---------------- 静态断言 ---------------- */

test('静态：两个源文件语法合法（vm 编译即 node --check 等价校验）', function () {
  assert.doesNotThrow(() => new vm.Script(src80, { filename: '80_cowork_preview_board.js' }), '80_cowork_preview_board.js 语法错误');
  assert.doesNotThrow(() => new vm.Script(src40, { filename: '40_settings_history.js' }), '40_settings_history.js 语法错误');
});

// 40 文件中本次新增区块：从扩展模块头注释起至文件末尾导出为止（历史设置页代码不参与本校验）
function newBlock40() {
  const start = src40.indexOf('/* ==================== 概览抽屉扩展');
  assert.ok(start >= 0, '未找到 40 新增区块起始标记「概览抽屉扩展」');
  // 扩展区块止于 stopDrawerSubagentTimer 之后的既有抽屉代码，避免把后续账号设置等存量 select 误算进本区块。
  const tail = src40.slice(start);
  const end = tail.search(/\n\s*function drawerRefreshEngine\b/);
  return end > 0 ? tail.slice(0, end) : tail;
}

test('静态：80 全文件不含 backdrop-filter 与原生 <select> 控件', function () {
  assert.ok(!src80.includes('backdrop-filter'), '80_cowork_preview_board.js 禁止使用 backdrop-filter');
  assert.ok(!src80.includes('<select'), '80_cowork_preview_board.js 禁止使用原生 select');
});

test('静态：40 本次新增区块与接入点行不含 backdrop-filter 与原生 <select>', function () {
  const block = newBlock40();
  assert.ok(!block.includes('backdrop-filter'), '40 新增区块禁止使用 backdrop-filter');
  assert.ok(!block.includes('<select'), '40 新增区块禁止使用原生 select');
  // refreshOverview 钩子、抽屉停表与可见性监听等零散接入点逐行复核
  const hookLines = src40.split('\n').filter(l =>
    /stopDrawerHostMetricsTimer|stopDrawerSubagentTimer|ensureDrawerHostMetricsFlow|refreshDrawerSubagentTree|scheduleDrawerSubagentTick|visibilitychange/.test(l));
  assert.ok(hookLines.length >= 5, '应能定位到本次新增的接入点行');
  hookLines.forEach(l => assert.ok(!l.includes('backdrop-filter') && !l.includes('<select'),
    '新增接入点行含禁用模式：' + l.trim().slice(0, 60)));
});

test('静态：预览面板含下载/加入草稿动作与路径直达桥标记', function () {
  ['TailAIPreviewBridge', 'openPreviewByPath', '/api/preview/resolve', 'download=1',
   '加入草稿', '下载到本地', 'pvDownload', 'pvToDraft', '已将文件路径加入草稿']
    .forEach(marker => assert.ok(src80.includes(marker), '80_cowork_preview_board.js 缺少标记 ' + marker));
});

test('静态：概览抽屉扩展含宿主机指标与子代理谱系树标记', function () {
  ['/api/host-metrics', '/api/threads/', '/subagents/tree', '#drawerHostMetrics', '#drawerSubagentTree',
   'force=1', 'TailAIOverviewExtras', 'formatHostMetricsSummary', 'renderSubagentTreeHtml', '待回答']
    .forEach(marker => assert.ok(src40.includes(marker), '40_settings_history.js 缺少标记 ' + marker));
});

test('静态：负载条与谱系树仅抽屉打开且页面可见时拉取（可见性守卫）', function () {
  assert.ok(src40.includes("document.visibilityState === 'hidden'"), '缺少 visibilityState 可见性守卫');
  assert.ok(src40.includes('stopDrawerHostMetricsTimer') && src40.includes('stopDrawerSubagentTimer'), '缺少关抽屉停表逻辑');
});

/* ---------------- vm 沙箱环境 ---------------- */

// 与打包产物一致的 escapeHtml 实现（00_state_markdown.js 同款语义）
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

// 通用 DOM 垫片：仅满足模块加载与纯函数调用，不模拟真实渲染；
// elements 注册表允许用例预置元素桩，捕获 renderPreviewShell 的 onclick 绑定
function makeDocumentStub(elements) {
  const registry = elements || {};
  return {
    registry,
    getElementById: id => registry[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, click: () => {}, remove: () => {}, setAttribute: () => {} }),
  };
}

// 加载 80 预览面板片段；apiFetch 垫片按 URL 前缀分发响应并记录调用，
// respond 为可选的自定义分发器（按 URL 返回数据或 undefined 走默认空对象）
function loadPreviewModule({ resolveResult, resolveThrow, respond } = {}) {
  const calls = [];
  const openSheetCalls = [];
  const elements = {};
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Event: class { constructor(type) { this.type = type; } },
    state: { selectedWorkspace: { dir: '/ws' }, activeThreadId: 't1' },
    escapeHtml,
    renderMarkdown: () => '',
    showToast: () => {},
    openSheet: (title, html) => openSheetCalls.push({ title, html }),
    apiFetch: async (url) => {
      calls.push(String(url));
      if (String(url).includes('/api/preview/resolve')) {
        if (resolveThrow) throw resolveThrow;
        return resolveResult;
      }
      if (respond) {
        const r = respond(String(url));
        if (r !== undefined) return r;
      }
      return {};
    },
  };
  sandbox.document = makeDocumentStub(elements);
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src80, sandbox, { filename: '80_cowork_preview_board.js' });
  return { sandbox, calls, openSheetCalls, elements, bridge: sandbox.TailAIPreviewBridge };
}

// 加载 40 设置与历史片段（仅取 window.TailAIOverviewExtras 纯格式化函数）
function loadOverviewExtras() {
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout, clearTimeout,
    // 谱系树渲染依赖打包作用域里的 escapeHtml，沙箱内提供同语义实现
    escapeHtml,
  };
  sandbox.document = makeDocumentStub();
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src40, sandbox, { filename: '40_settings_history.js' });
  const extras = sandbox.TailAIOverviewExtras;
  assert.ok(extras && typeof extras === 'object', 'window.TailAIOverviewExtras 未导出');
  assert.strictEqual(typeof extras.formatHostMetricsSummary, 'function', '缺少 formatHostMetricsSummary');
  assert.strictEqual(typeof extras.renderSubagentTreeHtml, 'function', '缺少 renderSubagentTreeHtml');
  return extras;
}

/* ---------------- 预览桥 openPreviewByPath ---------------- */

test('预览桥：合法路径经 resolve 解析后返回 ok 并打开预览', async function () {
  const m = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'docs/a.md', is_dir: false },
  });
  const result = await m.bridge.openPreviewByPath('/ws/docs/a.md', '/ws');
  assert.strictEqual(result.ok, true, '合法路径应返回 ok:true');
  assert.strictEqual(result.rel_path, 'docs/a.md', '应回传相对路径');
  const resolveCall = m.calls.find(u => u.includes('/api/preview/resolve'));
  assert.ok(resolveCall, '应调用 /api/preview/resolve');
  assert.ok(resolveCall.includes('workspace_dir=%2Fws') && resolveCall.includes(encodeURIComponent('/ws/docs/a.md')), '参数需 encodeURIComponent');
  // openPreviewSheet 为异步触发，稍等微任务与定时器空转后核对
  await new Promise(r => setTimeout(r, 30));
  assert.ok(m.openSheetCalls.some(c => c.title === '工作区实时预览'), '应打开预览抽屉');
});

test('预览桥：resolve 非 200 时优雅降级返回 { ok:false, reason }', async function () {
  const m = loadPreviewModule({
    resolveThrow: Object.assign(new Error('HTTP 404'), { status: 404 }),
  });
  const result = await m.bridge.openPreviewByPath('/etc/passwd', '/ws');
  assert.strictEqual(result.ok, false, '越界路径应返回 ok:false');
  assert.ok(result.reason, '失败时应给出 reason');
});

test('预览桥：resolve 返回 ok:false 或目录时拒绝打开', async function () {
  const m1 = loadPreviewModule({ resolveResult: { ok: false } });
  const r1 = await m1.bridge.openPreviewByPath('x.txt', '/ws');
  assert.strictEqual(r1.ok, false, 'resolve ok:false 应拒绝');
  const m2 = loadPreviewModule({ resolveResult: { ok: true, rel_path: 'dir', is_dir: true } });
  const r2 = await m2.bridge.openPreviewByPath('dir', '/ws');
  assert.strictEqual(r2.ok, false, '目录目标应拒绝');
  const m3 = loadPreviewModule();
  const r3 = await m3.bridge.openPreviewByPath('', '/ws');
  assert.strictEqual(r3.ok, false, '空路径应直接拒绝且不发起请求');
  assert.ok(!m3.calls.some(u => u.includes('/api/preview/resolve')), '空路径不应发起 resolve 请求');
});

/* ---------------- 宿主机负载纯格式化 ---------------- */

test('负载条格式化：ok 状态给出三段摘要且不附告警', function () {
  const { formatHostMetricsSummary } = loadOverviewExtras();
  const info = formatHostMetricsSummary({
    load_1m: 0.8, cpu_count: 4, mem_used_pct: 62.3, mem_avail_mb: 5324.8,
    disk_free_gb: 48, status: 'ok', warnings: [],
  });
  assert.strictEqual(info.level, 'ok');
  assert.strictEqual(info.warning, '');
  assert.ok(info.summary.includes('CPU 0.80/4'), '摘要应含 CPU 负载与核数：' + info.summary);
  assert.ok(info.summary.includes('内存 62%'), '摘要应含内存占用：' + info.summary);
  assert.ok(info.summary.includes('余 5.2 GiB'), '摘要应含内存余量：' + info.summary);
  assert.ok(info.summary.includes('磁盘余 48.0 GiB'), '摘要应含磁盘余量：' + info.summary);
});

test('负载条格式化：warn/critical 高亮级别并取首条 warnings 摘要', function () {
  const { formatHostMetricsSummary } = loadOverviewExtras();
  const warn = formatHostMetricsSummary({
    load_1m: 8, cpu_count: 4, mem_used_pct: 90, mem_avail_mb: 1024,
    disk_free_gb: 3, status: 'warn', warnings: ['内存已用 90%，超过预警阈值', '第二条'],
  });
  assert.strictEqual(warn.level, 'warn');
  assert.strictEqual(warn.warning, '内存已用 90%，超过预警阈值', '应只取首条 warning');
  const crit = formatHostMetricsSummary({ load_1m: 9.9, cpu_count: 2, status: 'critical', warnings: ['已达危急阈值'] });
  assert.strictEqual(crit.level, 'critical');
  assert.strictEqual(crit.warning, '已达危急阈值');
});

test('负载条格式化：空/异常数据安全降级', function () {
  const { formatHostMetricsSummary } = loadOverviewExtras();
  // 返回对象产自 vm realm，逐字段断言以避开跨 realm 原型比较
  const empty = formatHostMetricsSummary(null);
  assert.strictEqual(empty.level, 'ok');
  assert.strictEqual(empty.summary, '指标暂缺');
  assert.strictEqual(empty.warning, '');
  const info = formatHostMetricsSummary({ status: 'weird', load_1m: 'NaN' });
  assert.strictEqual(info.level, 'ok', '未知 status 归一为 ok');
  assert.strictEqual(info.summary, '指标暂缺');
});

/* ---------------- 子代理谱系树纯渲染 ---------------- */

function threeLevelTree() {
  return {
    stats: { total: 3, running: 1, done: 1, error: 0, cancelled: 0 },
    roots: [{
      id: 'sa1', status: 'running', task_preview: '主任务调研', harness_name: '调度器',
      account_label: '主账号A', duration_ms: 65000,
      children: [{
        id: 'sa2', status: 'done', task_preview: '子任务实现', account_label: '子账号B',
        duration_ms: 9500, children: [{
          id: 'sa3', status: 'error', task_preview: '孙任务回归', account_label: '孙账号C', duration_ms: 1500,
        }],
      }],
    }],
    pending_questions: [{ source_run_id: 'sa2', title: '[子代理] 补充信息请求' }],
  };
}

test('谱系树：stats.total 为 0 或数据缺失时返回空串（空态隐藏）', function () {
  const { renderSubagentTreeHtml } = loadOverviewExtras();
  assert.strictEqual(renderSubagentTreeHtml({ stats: { total: 0, running: 0 }, roots: [], pending_questions: [] }), '');
  assert.strictEqual(renderSubagentTreeHtml(null), '');
  assert.strictEqual(renderSubagentTreeHtml({ stats: {} }), '');
});

test('谱系树：主→子→孙三层递归缩进与行内容', function () {
  const { renderSubagentTreeHtml } = loadOverviewExtras();
  const html = renderSubagentTreeHtml(threeLevelTree());
  assert.ok(html.includes('padding-left:8px'), '主层缩进 8px');
  assert.ok(html.includes('padding-left:22px'), '子层缩进 22px（8+14）');
  assert.ok(html.includes('padding-left:36px'), '孙层缩进 36px（8+28）');
  assert.strictEqual(html.split('sa-tree-row').length - 1, 3, '应渲染三行');
  assert.ok(html.indexOf('sa1') < html.indexOf('sa2') && html.indexOf('sa2') < html.indexOf('sa3'), '按主→子→孙顺序输出');
  assert.ok(html.includes('data-sa-open="sa2"'), '行需带 data-sa-open 供点击跳详情');
  assert.ok(html.includes('主任务调研') && html.includes('子任务实现') && html.includes('孙任务回归'), '展示任务短标题');
  assert.ok(html.includes('1分05秒'), '耗时格式化（65s → 1分05秒）');
  assert.ok(html.includes('9.5s'), '耗时格式化（9.5s）');
  assert.ok(html.includes('主账号A') && html.includes('子账号B') && html.includes('孙账号C'), '展示执行账号短标');
  assert.ok(html.includes('待回答'), '未决子代理提问显示待回答胶囊');
  assert.ok(html.includes('st-running') && html.includes('st-done') && html.includes('st-error'), '状态圆点分级');
});

test('谱系树：任务标题与 id 做 XSS 转义', function () {
  const { renderSubagentTreeHtml } = loadOverviewExtras();
  const html = renderSubagentTreeHtml({
    stats: { total: 1, running: 0 },
    roots: [{
      id: 'sa" onload="alert(1)', status: 'running',
      task_preview: '<script>alert(1)</script>', harness_name: '', children: [],
    }],
    pending_questions: [],
  });
  assert.ok(!html.includes('<script'), '不得出现裸 script 标签');
  assert.ok(html.includes('&lt;script&gt;'), '任务标题需转义');
  assert.ok(!html.includes('onload="alert'), 'id 属性中的引号需转义，防止属性逃逸');
  assert.ok(html.includes('&quot;'), '引号应转为 &quot;');
});

test('谱系树：无任务标题时回退角色/模型短标', function () {
  const { renderSubagentTreeHtml } = loadOverviewExtras();
  const html = renderSubagentTreeHtml({
    stats: { total: 1, running: 1 },
    roots: [{ id: 'sa9', status: 'running', task_preview: '', harness_name: '实现者', children: [] }],
    pending_questions: [],
  });
  assert.ok(html.includes('实现者'), '缺任务描述时展示角色名');
  assert.ok(html.includes('运行中'), '运行中且无耗时时显示运行中字样');
});

/* ---------------- 预览面板重构：后端数据兼容与 DOM 结构 ---------------- */

// 取最后一次 openSheet 渲染的 HTML（反映最终面板状态）
const lastHtml = arr => arr.length ? arr[arr.length - 1].html : '';

test('预览面板：目录树兼容后端 { nodes } 与旧数组两种结构', async function () {
  const backend = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'app.apk', is_dir: false },
    respond: url => url.startsWith('/api/preview/tree') ? { nodes: [
      { name: 'docs', rel_path: 'docs', is_dir: true, children: [] },
      { name: 'app.apk', rel_path: 'app.apk', is_dir: false, size: 35861299 },
    ] } : undefined,
  });
  await backend.bridge.openPreviewByPath('/ws/app.apk', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const html1 = backend.openSheetCalls.map(c => c.html).join('');
  assert.ok(html1.includes('data-open="app.apk"'), '后端 { nodes, rel_path } 结构应渲染可打开文件行');
  assert.ok(html1.includes('ptree-dir'), '后端 { nodes, is_dir } 结构应渲染目录行');
  const legacy = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'src/main.js', is_dir: false },
    respond: url => url.startsWith('/api/preview/tree') ? [
      { name: 'src', rel: 'src', type: 'dir', children: [{ name: 'main.js', rel: 'src/main.js', type: 'file' }] },
    ] : undefined,
  });
  await legacy.bridge.openPreviewByPath('/ws/src/main.js', '/ws');
  await new Promise(r => setTimeout(r, 30));
  assert.ok(legacy.openSheetCalls.map(c => c.html).join('').includes('data-open="src/main.js"'),
    '旧数组 rel/type 结构应渲染可打开文件行');
});

test('预览面板：引擎徽标兼容后端 officecli/soffice 对象结构', async function () {
  const m = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'a.md', is_dir: false },
    respond: url => {
      if (url.startsWith('/api/preview/tree')) return [];
      if (url === '/api/preview/tools') return { officecli: { available: true }, soffice: { available: true }, pdf_ready: true };
      return undefined;
    },
  });
  await m.bridge.openPreviewByPath('/ws/a.md', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const html = lastHtml(m.openSheetCalls);
  assert.strictEqual(html.split('tool-badge ok').length - 1, 2, 'officecli/soffice 对象结构应点亮两枚徽标');
  assert.ok(html.includes('OfficeCLI') && html.includes('LibreOffice'), '徽标文案保持不变');
  assert.ok(html.includes('tool-dot'), '徽标内应含状态圆点');
});

test('预览面板：二进制文件不渲染编辑入口与空代码块，改渲染居中信息卡', async function () {
  // 场景一：扩展名 apk 且后端返回 content:null（无 kind）
  const extBased = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'YunYingVideo-v1.0.apk', is_dir: false },
    respond: url => url.startsWith('/api/preview/file?path=') ? { content: null, size: 35861299 } : undefined,
  });
  await extBased.sandbox.openPreviewSheet('YunYingVideo-v1.0.apk', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const html = lastHtml(extBased.openSheetCalls);
  assert.ok(html.includes('preview-binary-card'), 'apk 应渲染居中信息卡');
  assert.ok(!html.includes('id="pvToggle"') && !html.includes('id="pvSave"'), '二进制文件禁止显示编辑/保存按钮');
  assert.ok(!html.includes('preview-code'), '二进制文件不得渲染空代码块');
  assert.ok(html.includes('data-pv-action="download"') && html.includes('data-pv-action="draft"'),
    '信息卡应含「下载到本地」与「加入草稿」按钮');
  assert.ok(html.includes('34.2 MB'), '应展示格式化文件大小 34.2 MB');
  // 场景二：后端显式 kind:'binary'
  const kindBased = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'blob.dat', is_dir: false },
    respond: url => url.startsWith('/api/preview/file?path=') ? { kind: 'binary', content: null, size: 8 } : undefined,
  });
  await kindBased.sandbox.openPreviewSheet('blob.dat', '/ws');
  await new Promise(r => setTimeout(r, 30));
  assert.ok(lastHtml(kindBased.openSheetCalls).includes('preview-binary-card'), '后端 kind=binary 应渲染居中信息卡');
});

test('预览面板：工具栏统一 pv-op-btn，空态隐藏 .pops，页签拆分名称与关闭符', async function () {
  // 无标签空态：.pops 带 hidden，无编辑按钮
  const empty = loadPreviewModule({
    respond: url => url.startsWith('/api/preview/tree') ? [] : undefined,
  });
  await empty.sandbox.openPreviewSheet();
  await new Promise(r => setTimeout(r, 30));
  const emptyHtml = lastHtml(empty.openSheetCalls);
  assert.ok(emptyHtml.includes('<div class="pops" hidden>'), '无标签时 .pops 应带 hidden 属性');
  assert.ok(!emptyHtml.includes('id="pvToggle"'), '无标签时不应出现编辑按钮');
  // 有标签：全部工具栏按钮具备 pv-op-btn 与 SVG 图标，页签拆分
  const m = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'src/main.js', is_dir: false },
    respond: url => {
      if (url.startsWith('/api/preview/tree')) return [];
      if (url.startsWith('/api/preview/file?path=')) return { content: 'console.log(1)\n', etag: 'v1', size: 16, line_count: 1 };
      return undefined;
    },
  });
  await m.sandbox.openPreviewSheet('src/main.js', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const html = lastHtml(m.openSheetCalls);
  ['pvRefresh', 'pvAuto', 'pvToggle', 'pvDownload', 'pvToDraft', 'pvHistory'].forEach(id =>
    assert.ok(new RegExp('id="' + id + '" class="pv-op-btn').test(html), id + ' 应具备 pv-op-btn 类'));
  assert.ok(html.includes('pv-sync-dot'), '自动同步按钮应带状态圆点');
  assert.ok(html.includes('pops-group'), '工具栏应分主组与次组');
  assert.ok(html.includes('ptab-ico') && html.includes('ptab-name') && html.includes('ptab-x'),
    '页签应拆分为图标/名称/关闭符三段');
  assert.ok(html.includes('pv-meta-bar') && html.includes('pv-meta-path'), '应渲染元信息条与完整相对路径');
  assert.ok(html.includes('stroke="currentColor"'), '工具栏图标应为单色线性 SVG');
});

test('预览面板：workspace 锚定时 tree 带 workspace 参数且 path 恒为第一参数', async function () {
  const m = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws2', rel_path: 'docs/a.md', is_dir: false },
    respond: url => {
      if (url.startsWith('/api/preview/tree')) return [];
      if (url.startsWith('/api/preview/file?path=')) return { content: '# A', etag: 'v1' };
      return undefined;
    },
  });
  await m.bridge.openPreviewByPath('/ws2/docs/a.md', '/ws2');
  await new Promise(r => setTimeout(r, 30));
  const treeCall = m.calls.find(u => u.startsWith('/api/preview/tree'));
  assert.ok(treeCall.startsWith('/api/preview/tree?workspace='), '有工作区覆盖时目录树应带 workspace 查询参数');
  const fileCall = m.calls.find(u => u.startsWith('/api/preview/file?path='));
  assert.ok(fileCall.startsWith('/api/preview/file?path=docs%2Fa.md'), 'path 必须是第一个查询参数');
  assert.ok(fileCall.includes('&workspace=%2Fws2'), 'workspace 应追加在 path 之后');
});

test('预览面板：版本历史兼容后端 { commits: [{ hash, subject, date }] } 且可收起', async function () {
  const m = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'app.py', is_dir: false },
    respond: url => {
      if (url.startsWith('/api/preview/tree')) return [];
      if (url.startsWith('/api/preview/file?path=')) return { content: 'print(1)\n', etag: 'v1' };
      if (url.startsWith('/api/preview/git-history?path=')) return { commits: [
        { hash: 'a1b2c3', subject: '初始化应用', date: '2026-12-10', author: '运维' },
      ] };
      return undefined;
    },
  });
  // 预置 pvHistory 元素桩，捕获 renderPreviewShell 的 onclick 绑定
  m.elements.pvHistory = { onclick: null };
  await m.sandbox.openPreviewSheet('app.py', '/ws');
  await new Promise(r => setTimeout(r, 30));
  assert.strictEqual(typeof m.elements.pvHistory.onclick, 'function', 'pvHistory 应绑定点击处理');
  await m.elements.pvHistory.onclick();
  await new Promise(r => setTimeout(r, 30));
  const html = lastHtml(m.openSheetCalls);
  assert.ok(html.includes('data-rev="a1b2c3"'), 'hash 字段应映射为 data-rev');
  assert.ok(html.includes('初始化应用') && html.includes('2026-12-10'), 'subject/date 应渲染');
  assert.ok(html.includes('运维'), 'author 应渲染');
  assert.ok(html.includes('pvHistoryClose'), '历史面板顶部应有收起按钮');
  // 已展开时再次点击应收起历史面板
  await m.elements.pvHistory.onclick();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(!lastHtml(m.openSheetCalls).includes('prev-panel'), '再次点击版本历史应收起面板');
});

test('预览面板：CSV 兼容 csv_header+csv_rows 与旧 mock 首行表头两种结构', async function () {
  const make = fileResp => loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'data.csv', is_dir: false },
    respond: url => url.startsWith('/api/preview/file?path=') ? fileResp : undefined,
  });
  const m1 = make({ kind: 'csv', content: '名称,状态\nMCP,通过\n', csv_header: ['名称', '状态'], csv_rows: [['MCP', '通过']], etag: 'v1' });
  await m1.sandbox.openPreviewSheet('data.csv', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const h1 = lastHtml(m1.openSheetCalls);
  assert.ok(h1.includes('<th>名称</th>') && h1.includes('<td>MCP</td>'), 'csv_header+csv_rows 应渲染表头与数据行');
  assert.strictEqual(h1.split('<th>').length - 1, 2, 'csv_header 提供时表头不应重复渲染');
  const m2 = make({ csv_rows: [['名称', '状态'], ['MCP', '通过']], etag: 'v1' });
  await m2.sandbox.openPreviewSheet('data.csv', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const h2 = lastHtml(m2.openSheetCalls);
  assert.ok(h2.includes('<th>名称</th>') && h2.includes('<td>MCP</td>'), '旧 mock 首行表头结构应兼容渲染');
  assert.strictEqual(h2.split('<th>').length - 1, 2, '旧结构表头不应重复渲染');
});

test('预览面板：空文本文件渲染柔和空态而非扁灰条', async function () {
  const m = loadPreviewModule({
    resolveResult: { ok: true, workspace_dir: '/ws', rel_path: 'empty.txt', is_dir: false },
    respond: url => {
      if (url.startsWith('/api/preview/tree')) return [];
      if (url.startsWith('/api/preview/file?path=')) return { kind: 'text', content: '', etag: 'v1' };
      return undefined;
    },
  });
  await m.sandbox.openPreviewSheet('empty.txt', '/ws');
  await new Promise(r => setTimeout(r, 30));
  const html = lastHtml(m.openSheetCalls);
  assert.ok(html.includes('is-empty-file'), '空文本文件应渲染专用空态提示');
  assert.ok(html.includes('id="pvToggle"'), '空文本文件仍应保留编辑入口');
  assert.ok(!html.includes('preview-binary-card'), '空文本文件不是二进制');
});

test('预览面板：搜索输入仅局部刷新 .ptree 不丢焦点（静态断言）', function () {
  assert.ok(src80.includes('function renderTreeHtml'), '应抽离 renderTreeHtml');
  assert.ok(src80.includes('function bindTreeEvents'), '应抽离 bindTreeEvents');
  // 精确截取 oninput 回调体（至其闭合「};」），避免误吞后续 data-tab 处理器
  const start = src80.indexOf('search.oninput');
  const block = src80.slice(start, src80.indexOf('\n    };', start));
  assert.ok(block.includes('treeEl.innerHTML = renderTreeHtml()'), 'oninput 应局部更新 .ptree 的 innerHTML');
  assert.ok(block.includes('bindTreeEvents()'), '局部刷新后应重绑 [data-open]');
  assert.ok(!block.includes('renderPreviewShell()'), '搜索回调禁止整面板重绘丢焦点');
});

test('静态：80 文件零系统彩色 Emoji（预览图标全部单色线性 SVG）', function () {
  const emojiRe = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/u;
  assert.ok(!emojiRe.test(src80), '80_cowork_preview_board.js 不得出现系统彩色 Emoji 字符');
  assert.ok(src80.includes('stroke="currentColor"'), '预览 SVG 图标应使用 currentColor 单色描边');
});

/* ---------------- 汇总 ---------------- */

run().then(() => {
  console.log('');
  console.log('共 ' + total + ' 项，通过 ' + (total - failed) + ' 项，失败 ' + failed + ' 项');
  if (failed > 0) process.exit(1);
}).catch(e => { console.error(e); process.exit(1); });
