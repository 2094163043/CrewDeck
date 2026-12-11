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
  return src40.slice(start);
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

// 通用 DOM 垫片：仅满足模块加载与纯函数调用，不模拟真实渲染
function makeDocumentStub() {
  return {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, click: () => {}, remove: () => {}, setAttribute: () => {} }),
  };
}

// 加载 80 预览面板片段；apiFetch 垫片按 URL 前缀分发响应并记录调用
function loadPreviewModule({ resolveResult, resolveThrow } = {}) {
  const calls = [];
  const openSheetCalls = [];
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
      return {};
    },
  };
  sandbox.document = makeDocumentStub();
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src80, sandbox, { filename: '80_cowork_preview_board.js' });
  return { sandbox, calls, openSheetCalls, bridge: sandbox.TailAIPreviewBridge };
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

/* ---------------- 汇总 ---------------- */

run().then(() => {
  console.log('');
  console.log('共 ' + total + ' 项，通过 ' + (total - failed) + ' 项，失败 ' + failed + ' 项');
  if (failed > 0) process.exit(1);
}).catch(e => { console.error(e); process.exit(1); });
