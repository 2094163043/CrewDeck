'use strict';
// W3-A 跨会话长期记忆管理 + 类 Muse Sentinel 动作审批闸门的无头 Chromium 端到端测试。
// 仅使用 Node 内置模块：本地 mock HTTP 服务 + 真实 Chromium（remote-debugging-pipe）。
// 覆盖：静态契约（零 backdrop-filter / 零彩色 Emoji / IIFE 与导出）、
//       5 组视口（1440x900 浅/深、1024x768、768x1024、390x844）、
//       真实点击（角标、审批批准/拒绝防重、记忆搜索/新建/置顶/Undo 撤回删除、WS 实时刷新）、
//       零控制台错误 / 零页面异常 / 零横向溢出 / 移动端输入框字号 >=16px。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');

const staticDir = path.resolve(__dirname, '../static');
const moduleSrc = fs.readFileSync(path.join(staticDir, 'src/92_memory_approvals.js'), 'utf8');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const vm = require('node:vm');

// ─────────────────────────────────────────────────────────────────────────────
// 第一部分：静态契约断言（任何环境必跑）
// ─────────────────────────────────────────────────────────────────────────────
function runStaticContractChecks() {
  // 1) 语法有效（与 node --check 等价的 V8 编译检查）。
  new vm.Script(moduleSrc, { filename: '92_memory_approvals.js' });

  // 2) 零 backdrop-filter、零系统彩色 Emoji。
  assert.ok(!moduleSrc.includes('backdrop-filter'), '模块源码禁止出现 backdrop-filter');
  const emojiRe = /[\u{1F300}-\u{1FAFF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F1E6}-\u{1F1FF}]|\u{FE0F}|[\u{2B00}-\u{2BFF}]/u;
  assert.ok(!emojiRe.test(moduleSrc), '模块源码禁止出现系统彩色 Emoji');

  // 3) IIFE 与 window.TailAIMemoryApprovals 导出及核心 API。
  assert.ok(/(^|\n)\s*\(function \(\) \{/.test(moduleSrc), '必须是独立 IIFE 结构');
  assert.ok(moduleSrc.includes('window.TailAIMemoryApprovals'), '必须挂载 window.TailAIMemoryApprovals');
  for (const name of ['init', 'openMemorySheet', 'openApprovalsSheet', 'handleWsEvent',
    'refreshPendingBadge', 'destroy']) {
    assert.ok(moduleSrc.includes(name), '缺少导出 API：' + name);
  }

  // 4) 中文注释与宿主变量复用、reduced-motion 降级、样式幂等注入。
  const hanCount = (moduleSrc.match(/[\u4e00-\u9fa5]/g) || []).length;
  assert.ok(hanCount > 100, '代码注释必须为中文（当前中文字符 ' + hanCount + ' 个）');
  for (const token of ['var(--surface', 'var(--ink', 'var(--accent', 'var(--ok', 'var(--warn', 'var(--err',
    'prefers-reduced-motion', 'tailai-mem-app-styles']) {
    assert.ok(moduleSrc.includes(token), '缺少宿主约定：' + token);
  }
  // 5) REST 接口契约与 WS 事件入口。
  for (const token of ['/api/memories', '/api/approvals', '/api/approvals/pending-count',
    '/approve', '/reject', 'action_approval_update', 'memory_update']) {
    assert.ok(moduleSrc.includes(token), '缺少接口契约：' + token);
  }
  console.log('通过  静态契约｜语法/IIFE/导出/零backdrop-filter/零Emoji/中文注释/宿主变量/REST与WS契约');
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二部分：mock HTTP 服务（静态产物 + 记忆/审批 REST 契约）
// ─────────────────────────────────────────────────────────────────────────────
const nowSec = Math.floor(Date.now() / 1000);

function buildFixture() {
  // 记忆夹具：覆盖 置顶/未置顶、启用/停用、各作用域与分类。
  const memories = [
    { id: 'm1', scope: 'global', category: 'preference', title: '语言偏好', content: '始终用中文回复', pinned: true, enabled: true, updated_at: nowSec - 1000 },
    { id: 'm2', scope: 'workspace', category: 'project', title: '报表项目', content: '每周五同步进度', pinned: false, enabled: true, updated_at: nowSec - 200 },
    { id: 'm3', scope: 'global', category: 'rule', title: '命名规范', content: '模块文件用数字前缀', pinned: false, enabled: true, updated_at: nowSec - 300 },
    { id: 'm4', scope: 'space', category: 'fact', title: '部署信息', content: '生产环境蓝绿双槽', pinned: false, enabled: true, updated_at: nowSec - 400 },
  ];
  // 审批夹具：3 条待审（含脱敏 payload）+ 1 条历史拒绝记录。
  const approvals = [
    { id: 'A101', code: 'A101', status: 'pending', risk_level: 'medium', action_type: 'send_email', source_kind: 'chat', title: '发送季度报表邮件', summary: '将 Q4 报表发送给直属上级', payload: { to: 'boss@example.com', subject: 'Q4 报表', password: '***' }, created_at: nowSec - 300 },
    { id: 'A102', code: 'A102', status: 'pending', risk_level: 'high', action_type: 'webhook_write', source_kind: 'connector', title: '外部 Webhook 写入', summary: '向外部系统推送变更事件', payload: { url: 'https://example.com/hook', token: '***' }, created_at: nowSec - 200 },
    { id: 'A103', code: 'A103', status: 'pending', risk_level: 'critical', action_type: 'shell_high_risk', source_kind: 'chat', title: '高危清理命令', summary: '清理临时构建产物', payload: { cmd: 'rm -rf /tmp/old' }, created_at: nowSec - 100 },
    { id: 'A901', code: 'A901', status: 'rejected', risk_level: 'medium', action_type: 'external_im', source_kind: 'timer', title: '定时群发提醒', summary: '已过期历史记录', payload: {}, note: '非工作时间不打扰', created_at: nowSec - 900 },
  ];
  let memSeq = 100;
  const hits = {};    // 命中计数：'METHOD /path' -> n
  const bodies = {};  // 最后一次写请求体
  // 深拷贝夹具基线：每个视口开始前重置，保证断言计数互不污染。
  const pristineApprovals = JSON.parse(JSON.stringify(approvals));
  const pristineMemories = JSON.parse(JSON.stringify(memories));
  function reset() {
    approvals.length = 0;
    approvals.push(...JSON.parse(JSON.stringify(pristineApprovals)));
    memories.length = 0;
    memories.push(...JSON.parse(JSON.stringify(pristineMemories)));
    memSeq = 100;
    for (const key of Object.keys(hits)) delete hits[key];
    for (const key of Object.keys(bodies)) delete bodies[key];
  }

  function record(method, url, body) {
    const p = String(url || '').split('?')[0];
    const key = method + ' ' + p;
    hits[key] = (hits[key] || 0) + 1;
    if (body) bodies[key] = body;
  }

  async function handle(req, res, raw) {
    const url = req.url || '/';
    if (req.method !== 'GET' && url.startsWith('/api/')) {
      try { record(req.method, url, JSON.parse(raw || '{}')); }
      catch (_) { record(req.method, url, {}); }
    } else if (url.startsWith('/api/')) {
      record(req.method, url);
    }
    const json = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    // 宿主壳：真实 app.css + .fh-right + openSheet 桩 + 本模块。
    if (url === '/' || url.startsWith('/?')) {
      const html = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>记忆与审批宿主壳</title><link rel="stylesheet" href="/static/app.css"></head><body>
<header class="fh"><div class="fh-right"><button id="topInboxBtn" class="top-usage-btn" type="button">待办</button></div></header>
<main style="height:60vh"></main>
<script>
// 宿主 openSheet 桩：约定签名 openSheet(title, bodyHtml, onMounted)，同步挂载。
window.openSheet = function (title, bodyHtml, onMounted) {
  let ov = document.getElementById('sheetOverlay');
  if (!ov) {
    ov = document.createElement('div'); ov.id = 'sheetOverlay';
    ov.innerHTML = '<div id="sheetPanel" role="dialog" aria-modal="true" style="position:fixed;inset:8vh 12px 12px;display:flex;flex-direction:column;max-width:640px;margin:0 auto;background:var(--surface);border-radius:18px;overflow:hidden">'
      + '<div style="display:flex;align-items:center;gap:8px;padding:14px 16px 8px"><b style="flex:1" id="sheetTitle"></b>'
      + '<button id="sheetCloseBtn" type="button" style="border:0;background:transparent;cursor:pointer;padding:6px">关闭</button></div>'
      + '<div class="sheet-body" style="overflow:auto;padding:0 16px 16px"></div>';
    document.body.appendChild(ov);
  }
  ov.hidden = false;
  document.getElementById('sheetTitle').textContent = title;
  const body = ov.querySelector('.sheet-body');
  body.innerHTML = bodyHtml;
  if (typeof onMounted === 'function') onMounted(body);
  document.getElementById('sheetCloseBtn').onclick = function () { ov.hidden = true; };
  return true;
};
</script>
<script src="/static/src/92_memory_approvals.js"></script>
<script>
// 主题由 URL 参数决定（浅/深），随后初始化模块。
(function () {
  var theme = new URLSearchParams(location.search).get('theme') || 'light';
  document.documentElement.dataset.theme = theme;
  window.TailAIMemoryApprovals.init();
})();
</script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    // 静态产物（app.css / 模块 / 字体等）直接读盘。
    if (url.startsWith('/static/')) {
      const rel = path.normalize(url.replace(/^\/static\//, '').split('?')[0]);
      const file = path.join(staticDir, rel);
      if (file.startsWith(staticDir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const types = { '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.html': 'text/html; charset=utf-8' };
        res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(file));
        return;
      }
      res.writeHead(404).end();
      return;
    }
    // ── 记忆 REST ──
    if (url === '/api/memories' && req.method === 'GET') return json({ items: memories });
    if (url === '/api/memories' && req.method === 'POST') {
      const item = Object.assign({ id: 'm' + (++memSeq), pinned: false, enabled: true, updated_at: Math.floor(Date.now() / 1000) }, bodies['POST /api/memories'] || {});
      memories.push(item);
      return json({ item });
    }
    let m = url.match(/^\/api\/memories\/([^/]+)$/);
    if (m) {
      const idx = memories.findIndex((x) => x.id === decodeURIComponent(m[1]));
      if (req.method === 'PATCH') {
        if (idx < 0) return json({ error: '记忆不存在' }, 404);
        Object.assign(memories[idx], bodies['PATCH ' + url] || {});
        return json({ item: memories[idx] });
      }
      if (req.method === 'DELETE') {
        if (idx >= 0) memories.splice(idx, 1);
        return json({ ok: true });
      }
    }
    // ── 审批 REST ──
    if (url === '/api/approvals' && req.method === 'GET') return json({ items: approvals });
    if (url === '/api/approvals/pending-count' && req.method === 'GET') {
      return json({ count: approvals.filter((a) => a.status === 'pending').length });
    }
    m = url.match(/^\/api\/approvals\/([^/]+)\/(approve|reject)$/);
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]);
      const decision = m[2];
      const note = (bodies[req.method + ' ' + url] || {}).note || '';
      // 模拟真实后端延迟，便于验证 loading 态与防重复点击。
      await pause(120);
      const target = approvals.find((a) => a.id === id);
      if (!target) return json({ ok: false, error: '审批单不存在' }, 404);
      target.status = decision === 'approve' ? 'executed' : 'rejected';
      target.note = note;
      if (decision === 'approve') target.result_summary = '模拟执行器：动作已受控执行完成';
      return json({ ok: true, status: target.status, approval: target });
    }
    res.writeHead(404).end();
  }

  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')).catch(() => {
      try { res.writeHead(500).end(); } catch (_) { /* 忽略 */ }
    }));
  });
  server.on('clientError', () => {});
  return {
    server,
    hits,
    bodies,
    approvals,
    memories,
    reset,
    close() {
      for (const s of sockets) s.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 第三部分：CDP 管道客户端（remote-debugging-pipe，\0 分帧 JSON）
// ─────────────────────────────────────────────────────────────────────────────
function connectCdp(browser, onEvent) {
  let seq = 0;
  let partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      if (!text.trim()) continue;
      let message;
      try { message = JSON.parse(text); } catch (_) { continue; }
      onEvent && onEvent(message, message.sessionId);
      pending.get(message.id) && pending.get(message.id)(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('调试命令超时：' + method));
    }, 12000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify(Object.assign({ id, method, params }, sessionId ? { sessionId } : {})) + '\0');
  });
}

async function until(probe, label, timeout = 9000) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await pause(60);
  }
  throw new Error('等待超时：' + label + (lastErr ? '（' + lastErr.message + '）' : ''));
}

// 页面内辅助：取元素稳定点击点（滚动入视口 + 命中校验）。
// 底部浮条等悬浮层可能遮挡元素中心：在元素矩形内多点尝试（中心 + 上下左右偏移），
// 返回第一个落点命中元素自身的坐标——等价于真实用户点击"可见部分"。
function stableClickPointSrc() {
  return function stableClickPoint(selector, index = 0) {
    const node = document.querySelectorAll(selector)[index];
    if (!node || node.disabled || !node.getClientRects().length) return null;
    node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    const clampX = (x) => Math.min(innerWidth - 1, Math.max(0, x));
    const clampY = (y) => Math.min(innerHeight - 1, Math.max(0, y));
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const offsets = [
      [0, 0],
      [0, -box.height * 0.3], [0, box.height * 0.3],
      [-box.width * 0.3, 0], [box.width * 0.3, 0],
      [0, -box.height * 0.42], [0, box.height * 0.42],
      [-box.width * 0.42, 0], [box.width * 0.42, 0],
    ];
    for (const [dx, dy] of offsets) {
      const x = clampX(cx + dx);
      const y = clampY(cy + dy);
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === node || node.contains(hit))) return { x: Math.round(x), y: Math.round(y) };
    }
    return null;
  }.toString();
}

// ─────────────────────────────────────────────────────────────────────────────
// 第四部分：五视口端到端场景
// ─────────────────────────────────────────────────────────────────────────────
const VIEWPORTS = [
  { label: '桌面宽屏 1440x900 浅色', width: 1440, height: 900, theme: 'light', mobile: false },
  { label: '桌面宽屏 1440x900 深色', width: 1440, height: 900, theme: 'dark', mobile: false },
  { label: '桌面 1024x768', width: 1024, height: 768, theme: 'light', mobile: false },
  { label: '平板竖屏 768x1024', width: 768, height: 1024, theme: 'light', mobile: true },
  { label: '手机端 390x844', width: 390, height: 844, theme: 'light', mobile: true },
];

async function runViewportScenario(browser, origin, fixture, vp) {
  const { label, width, height, theme, mobile } = vp;
  let eventHandler = () => {};
  const call = connectCdp(browser, (message, eventSessionId) => eventHandler(message, eventSessionId));
  try {
    const { browserContextId } = await call('Target.createBrowserContext');
    const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const dev = (method, params = {}) => call(method, params, sessionId);
    const errors = [];
    eventHandler = (message, eventSessionId) => {
      if (eventSessionId && eventSessionId !== sessionId) return;
      if (message.method === 'Runtime.exceptionThrown') {
        const d = message.params.exceptionDetails;
        errors.push(d.exception && d.exception.description || d.text);
      } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        errors.push(message.params.args.map((a) => a.value != null ? a.value : (a.description || '')).join(' '));
      }
    };
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await dev('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception && exceptionDetails.exception.description || exceptionDetails.text);
      return result.value;
    };
    const click = async (selector, index = 0) => {
      const point = await until(
        () => evaluate('(' + stableClickPointSrc() + ')(' + JSON.stringify(selector) + ',' + index + ')'),
        '可点击 ' + selector, 8000,
      );
      await dispatchPoint(point);
    };
    const diagPoint = async (selector, index = 0) => evaluate(
      '(function(){var n=document.querySelectorAll(' + JSON.stringify(selector) + ')[' + index + '];'
      + 'if(!n)return {found:false};'
      + 'n.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});'
      + 'var b=n.getBoundingClientRect();var x=Math.min(innerWidth-1,Math.max(0,b.x+b.width/2));var y=Math.min(innerHeight-1,Math.max(0,b.y+b.height/2));'
      + 'var h=document.elementFromPoint(x,y);'
      + 'return {found:true,disabled:n.disabled,rect:{x:b.x,y:b.y,w:b.width,h:b.height},point:{x:x,y:y},'
      + 'hit:h?(h.tagName+"."+h.className+"#"+h.id):null,iw:innerWidth,ih:innerHeight};})()',
    );
    const dispatchPoint = async (point) => {
      await dev('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await dev('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await dev('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    };
    // 快速尝试点击（用于防重双击窗口）：元素不可点（禁用/消失）时立即返回 false，不等待。
    const tryClick = async (selector, index = 0) => {
      const point = await evaluate('(' + stableClickPointSrc() + ')(' + JSON.stringify(selector) + ',' + index + ')')
        .catch(() => null);
      if (!point) return false;
      await dispatchPoint(point);
      return true;
    };
    const setInput = (selector, value, index = 0) => evaluate(
      '(function(){var n=document.querySelectorAll(' + JSON.stringify(selector) + ')[' + index + '];'
      + 'if(!n)return false;n.value=' + JSON.stringify(value) + ';'
      + 'n.dispatchEvent(new Event("input",{bubbles:true}));return true;})()',
    );

    try {
      await dev('Page.enable');
      await dev('Runtime.enable');
      await dev('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await dev('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      await dev('Page.navigate', { url: origin + '/?theme=' + theme });
      await until(() => evaluate(
        'document.readyState === "complete" && !!(window.TailAIMemoryApprovals && window.TailAIMemoryApprovals.__memAppReady)',
      ), '模块初始化完成');
      await evaluate('document.fonts ? document.fonts.ready.then(() => true) : true');
      await pause(150);

      // ── 导出 API 与主题 ──
      assert.equal(await evaluate('document.documentElement.dataset.theme'), theme, label + '：主题未生效');
      const apiKeys = await evaluate('Object.keys(window.TailAIMemoryApprovals).sort()');
      for (const key of ['destroy', 'handleWsEvent', 'init', 'openApprovalsSheet', 'openMemorySheet', 'refreshPendingBadge']) {
        assert.ok(apiKeys.includes(key), label + '：缺少导出 API ' + key);
      }
      const backdrop = await evaluate('!!Array.from(document.querySelectorAll("style")).some(s => (s.textContent||"").includes("backdrop-filter"))');
      assert.equal(backdrop, false, label + '：注入样式出现 backdrop-filter');

      // ── 待审角标（初始 3 条 pending） ──
      await until(() => evaluate(
        '!document.getElementById("tmaApprovalsBadge").hidden && document.getElementById("tmaApprovalsBadge").textContent === "3"',
      ), '待审角标渲染为 3');
      assert.equal(await evaluate('document.getElementById("tmaApprovalsBtn").classList.contains("has-pending")'), true,
        label + '：有待审时按钮缺少提醒态');
      // 顶栏克制挂载：入口按钮在 .fh-right 内且不撑破顶栏。
      const topbar = await evaluate('(function(){var fh=document.querySelector(".fh-right");var r=fh.getBoundingClientRect();'
        + 'return {inRight: !!document.getElementById("tmaApprovalsBtn") && !!document.getElementById("tmaMemoryBtn"), right: r.right, width: innerWidth};})()');
      assert.equal(topbar.inRight, true, label + '：入口未挂载进 .fh-right');
      assert.ok(topbar.right <= topbar.width + 1, label + '：顶栏入口溢出');

      // ── 底部实时待审浮条：最新 1 条 = A103 ──
      await until(() => evaluate(
        '!document.getElementById("tmaFloatBar").hidden && document.getElementById("tmaFloatBar").textContent.includes("A103")',
      ), '待审浮条展示最新 A103');
      assert.ok(await evaluate('document.getElementById("tmaFloatBar").textContent.includes("严重")'), label + '：浮条缺风险徽章');
      assert.ok(await evaluate('document.getElementById("tmaFloatBar").textContent.includes("高危清理命令")'), label + '：浮条缺标题');

      // ── 打开审批中心（宿主 openSheet 桩路径） ──
      await click('#tmaApprovalsBtn');
      await until(() => evaluate(
        '!document.getElementById("sheetOverlay").hidden && document.querySelectorAll("#sheetOverlay .tma-appr").length === 3',
      ), '审批中心列出 3 条待审');
      assert.ok(await evaluate('document.querySelector("#sheetOverlay .tma-payload pre").textContent.includes("***")'),
        label + '：脱敏 payload 预览缺失');

      // ── 批准 A101：loading 态 + 防重复点击（双击仅一次 POST）+ 真实返回后才更新 ──
      await setInput('#sheetOverlay [data-tma-note="A101"]', '请在工作时段发送');
      const approveBtn = '#sheetOverlay [data-tma-action="approve"][data-tma-id="A101"]';
      await click(approveBtn);
      await pause(50);
      // 双击防重：第二次点击落在 loading/进行中窗口内，必须被忽略。
      await tryClick(approveBtn);
      await until(() => (fixture.hits['POST /api/approvals/A101/approve'] === 1), 'A101 批准请求恰好一次');
      await pause(250); // 等响应返回后的界面更新
      assert.equal(fixture.hits['POST /api/approvals/A101/approve'], 1, label + '：批准请求重复发送');
      const noteBody = fixture.bodies['POST /api/approvals/A101/approve'] || {};
      assert.equal(noteBody.note, '请在工作时段发送', label + '：批准备注未随请求提交');
      await until(() => evaluate(
        'document.querySelectorAll("#sheetOverlay .tma-appr").length === 2', ), '批准后待审列表剩 2 条');

      // ── 拒绝 A102 ──
      await click('#sheetOverlay [data-tma-action="reject"][data-tma-id="A102"]');
      await until(() => (fixture.hits['POST /api/approvals/A102/reject'] === 1), 'A102 拒绝请求');
      await pause(250);

      // ── 历史审计分段：滑块切换 + 执行结果摘要 ──
      await click('#sheetOverlay [data-tma-action="tab-history"]');
      await until(() => evaluate(
        'document.querySelectorAll("#sheetOverlay .tma-appr").length === 3', ), '历史审计 3 条（含新决策 2 条）');
      const historyText = await evaluate('document.querySelector("#sheetOverlay .tma-appr-list").textContent');
      assert.ok(historyText.includes('已执行') && historyText.includes('模拟执行器'), label + '：批准后执行结果摘要缺失');
      assert.ok(historyText.includes('已拒绝'), label + '：历史审计缺拒绝状态');

      // ── 零横向溢出（审批中心打开态） ──
      const overflowA = await evaluate('({sw: document.documentElement.scrollWidth, iw: innerWidth})');
      assert.ok(overflowA.sw <= overflowA.iw + 1, label + '：审批中心打开时横向溢出 ' + (overflowA.sw - overflowA.iw) + 'px');

      // ── 关闭宿主弹窗，打开长期记忆 ──
      await click('#sheetCloseBtn');
      await click('#tmaMemoryBtn');
      await until(() => evaluate(
        '!document.getElementById("sheetOverlay").hidden && document.querySelectorAll("#sheetOverlay .tma-mem").length === 4',
      ), '记忆列表 4 条');
      const memCountBefore = fixture.hits['GET /api/memories'] || 0;

      // ── 关键词实时搜索 ──
      await setInput('#sheetOverlay .tma-mem-search', '报表');
      await until(() => evaluate(
        'document.querySelectorAll("#sheetOverlay .tma-mem").length === 1', ), '搜索「报表」命中 1 条');
      assert.ok(await evaluate('document.querySelector("#sheetOverlay .tma-mem b").textContent') === '报表项目',
        label + '：搜索命中条目错误');
      await setInput('#sheetOverlay .tma-mem-search', '');

      // ── 新建记忆 ──
      await click('#sheetOverlay [data-tma-action="mem-new-open"]');
      await until(() => evaluate('!!document.querySelector("#sheetOverlay .tma-form[data-tma-form=\\"new\\"]")'), '新建表单出现');
      await setInput('#sheetOverlay .tma-form[data-tma-form="new"] input[name="title"]', 'Undo 验证记忆');
      await setInput('#sheetOverlay .tma-form[data-tma-form="new"] textarea[name="content"]', '五秒撤回验证');
      await click('#sheetOverlay .tma-form[data-tma-form="new"] [data-tma-action="mem-create"]');
      await until(() => (fixture.hits['POST /api/memories'] === 1), '新建记忆 POST 一次');
      await until(() => evaluate(
        'document.querySelectorAll("#sheetOverlay .tma-mem").length === 5', ), '新建后列表 5 条');

      // ── 置顶切换：PATCH pinned=true 后置顶行排在首位 ──
      await click('#sheetOverlay [data-tma-action="mem-pin"][data-tma-id="m2"]');
      await until(() => evaluate(
        'document.querySelector("#sheetOverlay .tma-mem b").textContent === "报表项目"', ), '置顶后报表项目排首位');
      assert.equal((fixture.bodies['PATCH /api/memories/m2'] || {}).pinned, true, label + '：置顶 PATCH 未提交 pinned=true');

      // ── 启停开关：PATCH enabled=false 且行进入停用态 ──
      await click('#sheetOverlay [data-tma-mem="m3"] .tma-switch');
      await until(() => evaluate(
        'document.querySelector("#sheetOverlay [data-tma-mem=\\"m3\\"]").classList.contains("is-off")', ), 'm3 停用态生效');
      assert.equal((fixture.bodies['PATCH /api/memories/m3'] || {}).enabled, false, label + '：启停 PATCH 未提交 enabled=false');

      // ── 就地编辑 ──
      await click('#sheetOverlay [data-tma-action="mem-edit"][data-tma-id="m4"]');
      await until(() => evaluate(
        '!!document.querySelector("#sheetOverlay [data-tma-form=\\"edit\\"][data-tma-id=\\"m4\\"]")', ), '就地编辑表单出现');
      await setInput('#sheetOverlay [data-tma-form="edit"][data-tma-id="m4"] input[name="title"]', '部署信息（已修订）');
      await click('#sheetOverlay [data-tma-form="edit"][data-tma-id="m4"] [data-tma-action="mem-save"]');
      await until(() => evaluate(
        'document.querySelector("#sheetOverlay [data-tma-mem=\\"m4\\"] b").textContent === "部署信息（已修订）"', ), '就地编辑保存生效');

      // ── Undo 撤回删除：先撤回，绝不发 DELETE ──
      const delBtnM1 = '#sheetOverlay [data-tma-action="mem-del"][data-tma-id="m1"]';
      await click(delBtnM1);
      await until(() => evaluate(
        '!document.getElementById("tmaUndoCapsule").hidden && !!document.getElementById("tmaUndoCapsule")', ), '撤回胶囊出现');
      await click('#tmaUndoCapsule [data-tma-action="mem-undo"]');
      await pause(200);
      assert.ok(!(fixture.hits['DELETE /api/memories/m1'] > 0), label + '：撤回后仍发送了 DELETE');
      await until(() => evaluate(
        '!document.querySelector("#tmaUndoCapsule") && document.querySelectorAll("#sheetOverlay .tma-mem").length === 5',
      ), '撤回后行恢复');

      // ── 真删除：5 秒倒计时后才调 DELETE ──
      await click(delBtnM1);
      await pause(300);
      assert.ok(!(fixture.hits['DELETE /api/memories/m1'] > 0), label + '：倒计时未结束就发送 DELETE');
      await until(() => (fixture.hits['DELETE /api/memories/m1'] === 1), '倒计时结束后 DELETE 一次', 9000);
      await until(() => evaluate(
        '!document.querySelector("#tmaUndoCapsule") && document.querySelectorAll("#sheetOverlay .tma-mem").length === 4',
      ), '真删除后列表 4 条');

      // ── WS 事件实时刷新（局部增量，无整页闪烁） ──
      // 审批 WS：服务端先落一条新 pending A104，再注入 WS 事件 → 角标 2、浮条切换为 A104。
      fixture.approvals.push({ id: 'A104', code: 'A104', status: 'pending', risk_level: 'high', action_type: 'webhook_write', source_kind: 'timer', title: 'WS 注入审批', payload: {}, created_at: nowSec });
      const wsInject = 'window.TailAIMemoryApprovals.handleWsEvent(' + JSON.stringify({
        type: 'action_approval_update',
        approval: { id: 'A104', code: 'A104', status: 'pending', risk_level: 'high', action_type: 'webhook_write', source_kind: 'timer', title: 'WS 注入审批', payload: {}, created_at: nowSec },
      }) + ')';
      assert.equal(await evaluate(wsInject), true, label + '：WS 审批事件未被处理');
      await until(() => evaluate(
        'document.getElementById("tmaApprovalsBadge").textContent === "2"', ), 'WS 后角标为 2');
      // W5 新行为：弹窗打开期间底部待审浮条自动隐藏（角标照常更新），关闭后若有待审再恢复。
      await until(() => evaluate(
        'document.getElementById("tmaFloatBar").hidden', ), '弹窗打开期间浮条自动隐藏');
      // 记忆 WS：面板打开时增量拉取一次。
      const memCountAfter = fixture.hits['GET /api/memories'] || 0;
      assert.equal(await evaluate('window.TailAIMemoryApprovals.handleWsEvent({type:"memory_update"})'), true,
        label + '：WS 记忆事件未被处理');
      await until(() => ((fixture.hits['GET /api/memories'] || 0) === memCountAfter + 1), 'memory_update 触发增量拉取');
      await until(() => evaluate(
        'document.querySelectorAll("#sheetOverlay .tma-mem").length === 4', ), 'WS 后记忆列表仍 4 条');
      assert.equal(await evaluate('window.TailAIMemoryApprovals.handleWsEvent({type:"unknown_event"})'), false,
        label + '：未知 WS 事件应返回 false');

      // ── 零横向溢出（记忆面板打开态） ──
      const overflowM = await evaluate('({sw: document.documentElement.scrollWidth, iw: innerWidth})');
      assert.ok(overflowM.sw <= overflowM.iw + 1, label + '：记忆面板打开时横向溢出 ' + (overflowM.sw - overflowM.iw) + 'px');

      // ── 移动端：模块内所有输入控件字号 >=16px ──
      if (mobile) {
        const fontSizes = await evaluate(
          'Array.from(document.querySelectorAll("#sheetOverlay input, #sheetOverlay textarea, #sheetOverlay select,'
          + ' .tma-mask input, .tma-mask textarea, .tma-mask select, .tma-float input, .tma-undo input"))'
          + '.map(function(n){return parseFloat(getComputedStyle(n).fontSize);})');
        assert.ok(fontSizes.length >= 3, label + '：移动端未找到可测输入控件');
        const bad = fontSizes.filter((s) => s < 16);
        assert.deepEqual(bad, [], label + '：输入控件字号低于 16px：' + JSON.stringify(fontSizes));
      }

      // ── 关闭宿主弹窗：浮条应在有待审时恢复并切到最新 A104 ──
      await click('#sheetCloseBtn');
      await until(() => evaluate(
        '!document.getElementById("tmaFloatBar").hidden && document.getElementById("tmaFloatBar").textContent.includes("A104")', ), '弹窗关闭后浮条恢复为 A104');

      // ── 零控制台错误 / 零页面异常 ──
      assert.deepEqual(errors, [], label + '：console.error / 页面异常必须为空：' + JSON.stringify(errors));
      console.log('通过  ' + label + '｜角标3→批准/拒绝防重→历史审计｜记忆搜索/新建/置顶/启停/编辑/Undo撤回+真删除｜WS角标2+弹窗期浮条隐藏+关闭恢复A104｜零溢出零报错'
        + (mobile ? '｜输入字号≥16px' : ''));

      await call('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    } catch (error) {
      const diag = await evaluate('(function(){return {'
        + 'url: location.href,'
        + 'sheetHidden: document.getElementById("sheetOverlay") ? document.getElementById("sheetOverlay").hidden : null,'
        + 'sheetText: (document.getElementById("sheetOverlay") || {}).textContent ? document.getElementById("sheetOverlay").textContent.replace(/\\s+/g, " ").trim().slice(0, 600) : "",'
        + 'badge: (document.getElementById("tmaApprovalsBadge") || {}).textContent,'
        + 'floatText: (document.getElementById("tmaFloatBar") || {textContent: ""}).textContent.slice(0, 120)'
        + '}})()').catch(() => ({}));
      throw new Error(label + '：' + error.message
        + '\n点击诊断 ' + JSON.stringify(await diagPoint('#sheetOverlay [data-tma-action="mem-edit"][data-tma-id="m4"]').catch(() => null))
        + '\n命中统计：' + JSON.stringify(fixture.hits)
        + '\n页面诊断：' + JSON.stringify(diag)
        + '\n控制台错误：' + JSON.stringify(errors), { cause: error });
    }
  } finally {
    eventHandler = () => {};
  }
}

async function main() {
  runStaticContractChecks();
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const fixture = buildFixture();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-os-memory-approvals-ui-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    browser = spawn(chromium, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    await once(browser, 'spawn');
    for (const vp of VIEWPORTS) {
      fixture.reset(); // 每个视口独立基线：待审 3 条、记忆 4 条、命中计数清零
      await runViewportScenario(browser, origin, fixture, vp);
    }
    console.log('记忆与审批五视口无头实测全部通过');
  } finally {
    fixture.close();
    if (browser && browser.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser, 'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
