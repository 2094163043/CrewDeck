'use strict';
// 阶段二前端交互验收（Node 源码 + 沙箱测试）：
// 1) 20_messages_modes.js 新增 managed_auto（托管自动）标签与说明，保持原有模式顺序；
// 2) 92_memory_approvals.js 审批卡展示路径 / +N -M / 风险色条 / 三按钮与快捷键提示；
// 3) critical / destructive / parse_uncertain / allow_session_grant=false 严格隐藏「本会话允许」；
// 4) 恶意路径与命令严格 HTML 转义防 XSS；
// 5) 点击「本会话允许」POST approve 时附带 grant_session:true。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const modesPath = path.join(rootDir, 'static/src/20_messages_modes.js');
const approvalsPath = path.join(rootDir, 'static/src/92_memory_approvals.js');
const modesSrc = fs.readFileSync(modesPath, 'utf8');
const approvalsSrc = fs.readFileSync(approvalsPath, 'utf8');

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------- 1) 模式选择器静态契约 ----------
function testModesSource() {
  assert.ok(modesSrc.includes("managed_auto:'托管自动'"), '20_messages_modes.js 缺少 managed_auto 标签「托管自动」');
  assert.ok(
    modesSrc.includes('managed_auto:\'常规读写放行，删改越界与高危命令弹卡审批\''),
    '20_messages_modes.js 缺少托管自动说明文案'
  );
  // 原有 auto / plan / delegate 顺序与文案必须保持不变。
  const labelsMatch = modesSrc.match(/const modeLabels = \{([^}]*)\};/);
  assert.ok(labelsMatch, '缺少 modeLabels 定义');
  const labelsBody = labelsMatch[1];
  const autoAt = labelsBody.indexOf("auto:'读写执行'");
  const planAt = labelsBody.indexOf("plan:'只读规划'");
  const delegateAt = labelsBody.indexOf("delegate:'主审子做'");
  const managedAt = labelsBody.indexOf("managed_auto:'托管自动'");
  assert.ok(autoAt >= 0 && planAt > autoAt && delegateAt > planAt, '原有 auto/plan/delegate 顺序或文案被破坏');
  assert.ok(managedAt > delegateAt, 'managed_auto 应追加在既有模式之后且不扰动原顺序');
  assert.ok(modesSrc.includes("VALID_PERMISSION_MODES = Object.freeze(['auto','plan','delegate','managed_auto'])"),
    '缺失模式校验白名单');
  assert.ok(modesSrc.includes("mode==='managed_auto'?'托管自动'"), 'syncModeChip 未输出托管自动胶囊文案');
  assert.ok(modesSrc.includes("applyModeButtonHints"), '缺少模式悬停提示注入');
  assert.ok(modesSrc.includes("data.mode"), 'bindModePopover 模式点击链路缺失');
}

// ---------- 2) 审批模块沙箱渲染 ----------
function buildSandbox() {
  const makeBox = () => ({
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    disabled: false,
    className: '',
    id: '',
    dataset: {},
    style: {},
    children: [],
    isConnected: true,
    firstElementChild: null,
    appendChild(child) { this.children.push(child); return child; },
    setAttribute() {},
    getAttribute() { return ''; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    classList: { toggle() {}, add() {}, remove() {} },
  });

  const approvals = [
    {
      id: 'A1', code: 'A1', status: 'pending', risk_level: 'medium',
      action_type: 'file_write', source_kind: 'chat', title: '写入工作区文件',
      summary: '托管自动放行失败后转入审批', created_at: 1766100000,
      payload: {
        file_path: '/workspace/src/app.js',
        diff_summary: { added: 12, removed: 3 },
        command: 'curl https://example.com',
        safety_reason: '命令不在安全白名单，需一次确认',
        allow_session_grant: true,
      },
    },
    {
      id: 'A2', code: 'A2', status: 'pending', risk_level: 'critical',
      action_type: 'shell_exec', source_kind: 'chat', title: '高危删除命令',
      created_at: 1766100001,
      payload: {
        path: '/etc/passwd', diff_summary: { added: 1, removed: 0 },
        command: 'rm -rf /tmp/x', allow_session_grant: true, destructive: true,
      },
    },
    {
      id: 'A3', code: 'A3', status: 'pending', risk_level: 'high',
      action_type: 'file_write', source_kind: 'chat', title: '敏感文件写入',
      created_at: 1766100002,
      payload: { file_path: '.env', allow_session_grant: false, safety_reason: '敏感文件禁止会话授权' },
    },
    {
      id: 'A4', code: 'A4', status: 'pending', risk_level: 'high',
      action_type: 'shell_exec', source_kind: 'chat', title: '破坏性标记动作',
      created_at: 1766100003,
      payload: { command: 'mv a /etc/b', allow_session_grant: true, destructive: true },
    },
    {
      id: 'A5', code: 'A5', status: 'pending', risk_level: 'high',
      action_type: 'shell_exec', source_kind: 'chat', title: '解析不确定命令',
      created_at: 1766100004,
      payload: { command: 'echo $(id)', allow_session_grant: true, parse_uncertain: true },
    },
    {
      id: 'A6', code: 'A6', status: 'pending', risk_level: 'high',
      action_type: 'shell_exec', source_kind: 'chat', title: '高风险可授权',
      created_at: 1766100005,
      payload: { command: 'npm install pkg', allow_session_grant: true, safety_reason: '可授权一次或本会话' },
    },
    {
      id: 'A7', code: 'A7', status: 'pending', risk_level: 'medium',
      action_type: 'file_write', source_kind: 'chat', title: 'XSS 注入探测',
      created_at: 1766100006,
      payload: {
        file_path: '/tmp/<img src=x onerror=alert(1)>&"',
        added_lines: 7, removed_lines: 2,
        command: 'echo "<script>alert(1)</script>" && \'x\'',
        safety_reason: '<svg/onload=alert(1)>',
        allow_session_grant: true,
      },
    },
  ];

  const listBox = makeBox();
  const root = makeBox();
  root.isConnected = true;
  root.firstElementChild = {};
  root.querySelector = (selector) => (selector === '#tmaApprList' ? listBox : null);

  const listeners = {};
  let activeElement = null;
  const document = {
    head: makeBox(),
    documentElement: makeBox(),
    body: makeBox(),
    createElement() { return makeBox(); },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener() {},
    get activeElement() { return activeElement; },
    _listeners: listeners,
  };

  const fetchCalls = [];
  async function fetchMock(url, init) {
    const method = (init && init.method) || 'GET';
    fetchCalls.push({ url: String(url), method, body: init && init.body ? init.body : undefined });
    if (String(url) === '/api/approvals/pending-count') {
      return { ok: true, json: async () => ({ count: 0 }) };
    }
    if (String(url) === '/api/approvals' && method === 'GET') {
      return { ok: true, json: async () => ({ items: approvals }) };
    }
    if (/^\/api\/approvals\/[^/]+\/(approve|reject)$/.test(String(url)) && method === 'POST') {
      return {
        ok: true,
        json: async () => ({ ok: true, status: 'approved', approval: { id: 'A1', code: 'A1', status: 'approved' } }),
      };
    }
    return { ok: true, json: async () => ({}) };
  }

  const window = {
    openSheet(title, bodyHtml, onMounted) {
      if (typeof onMounted === 'function') onMounted(root);
      return true;
    },
  };

  const sandbox = {
    window,
    document,
    fetch: fetchMock,
    console,
    MutationObserver: undefined,
    setTimeout: () => 0,
    clearTimeout: () => {},
    encodeURIComponent,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Date,
    Error,
    Promise,
    isFinite,
  };
  vm.createContext(sandbox);
  new vm.Script(approvalsSrc, { filename: '92_memory_approvals.js' }).runInContext(sandbox);
  return { sandbox, window, document, root, listBox, fetchCalls, listeners };
}

function cardOf(html, id) {
  const start = html.indexOf('data-tma-appr="' + id + '"');
  assert.ok(start >= 0, '未找到审批卡 ' + id);
  const from = html.lastIndexOf('<article', start);
  const to = html.indexOf('</article>', start);
  assert.ok(from >= 0 && to > from, '审批卡 ' + id + ' 结构不完整');
  return html.slice(from, to + '</article>'.length);
}

async function testApprovalsSandbox() {
  const { window, document, listBox, fetchCalls, listeners } = buildSandbox();
  const api = window.TailAIMemoryApprovals;
  assert.ok(api && api.__memAppReady, '审批模块未挂载');
  api.init();
  await flush();
  api.openApprovalsSheet();
  await flush();
  await flush();

  const html = listBox.innerHTML;
  assert.ok(html.includes('data-tma-appr="A1"'), '审批列表未渲染');

  // 普通风险 + allow_session_grant=true：路径 / +N -M / 风险色条 / 三按钮 / 快捷键提示。
  const a1 = cardOf(html, 'A1');
  assert.ok(a1.includes('tma-appr risk-medium'), 'A1 缺少 medium 风险色条类');
  assert.ok(a1.includes('data-risk-level="medium"'), 'A1 缺少风险等级数据属性');
  assert.ok(a1.includes('中危'), 'A1 缺少中危标签');
  assert.ok(a1.includes('/workspace/src/app.js'), 'A1 未展示变更文件路径');
  assert.ok(a1.includes('title="/workspace/src/app.js"'), 'A1 路径缺少 title 提示');
  assert.ok(a1.includes('+12'), 'A1 未展示新增行数 +12');
  assert.ok(a1.includes('-3'), 'A1 未展示删除行数 -3');
  assert.ok(a1.includes('tma-diff'), 'A1 缺少增删行数胶囊');
  assert.ok(a1.includes('tma-appr-info') && a1.includes('tma-appr-cmd'), 'A1 缺少命令/摘要展示');
  assert.ok(a1.includes('curl https://example.com'), 'A1 未展示命令内容');
  assert.ok(a1.includes('命令不在安全白名单，需一次确认'), 'A1 未展示安全解析摘要');
  assert.ok(a1.includes('允许一次') && a1.includes('本会话允许') && a1.includes('拒绝'), 'A1 缺少三按钮');
  assert.ok(a1.includes('data-tma-action="approve"') && a1.includes('data-tma-action="approve-session"')
    && a1.includes('data-tma-action="reject"'), 'A1 按钮动作契约缺失');
  assert.ok(a1.includes('>A<') && a1.includes('>S<') && a1.includes('>R<'), 'A1 缺少 A/S/R 快捷键提示');

  // critical / destructive / parse_uncertain / allow_session_grant=false 绝不渲染本会话允许。
  const a2 = cardOf(html, 'A2');
  assert.ok(a2.includes('tma-appr risk-critical') && a2.includes('data-risk-level="critical"'), 'A2 缺少极高危色条');
  assert.ok(a2.includes('极高危'), 'A2 缺少极高危文案');
  for (const [id, reason] of [
    ['A2', 'critical'],
    ['A3', 'allow_session_grant=false'],
    ['A4', 'destructive'],
    ['A5', 'parse_uncertain'],
  ]) {
    const card = cardOf(html, id);
    assert.ok(!card.includes('本会话允许'), id + '（' + reason + '）绝不能渲染本会话允许按钮');
    assert.ok(!card.includes('data-tma-action="approve-session"'), id + '（' + reason + '）绝不能渲染 approve-session 动作');
    assert.ok(card.includes('允许一次') && card.includes('拒绝'), id + ' 仍应保留允许一次/拒绝');
  }
  // 高风险但 allow_session_grant=true 且安全解析通过：可显示本会话允许。
  const a6 = cardOf(html, 'A6');
  assert.ok(a6.includes('tma-appr risk-high') && a6.includes('高危'), 'A6 缺少高危色条');
  assert.ok(a6.includes('本会话允许') && a6.includes('data-tma-action="approve-session"'), 'A6 应显示本会话允许');

  // XSS：恶意路径/命令/安全原因必须严格转义。
  const a7 = cardOf(html, 'A7');
  assert.ok(!a7.includes('<img'), '恶意路径 img 标签未转义');
  assert.ok(!a7.includes('<script'), '恶意命令 script 标签未转义');
  assert.ok(!a7.includes('<svg'), '恶意安全原因 svg 标签未转义');
  assert.ok(a7.includes('&lt;img src=x onerror=alert(1)&gt;&amp;&quot;'), '恶意路径转义结果不符合预期');
  assert.ok(a7.includes('echo &quot;&lt;script&gt;alert(1)&lt;/script&gt;&quot; &amp;&amp; &#39;x&#39;'),
    '恶意命令转义结果不符合预期');
  assert.ok(a7.includes('&lt;svg/onload=alert(1)&gt;'), '恶意安全原因转义结果不符合预期');
  assert.ok(a7.includes('+7') && a7.includes('-2'), 'A7 未展示 added_lines/removed_lines');

  // 点击「本会话允许」：POST /approve 且 body 附带 grant_session:true。
  const clickHandler = (listeners.click || [])[0];
  assert.equal(typeof clickHandler, 'function', '缺少审批点击委托');
  const sessionBtn = {
    disabled: false,
    dataset: { tmaAction: 'approve-session', tmaId: 'A1' },
    closest(selector) { return selector === '[data-tma-action]' ? sessionBtn : null; },
  };
  clickHandler({ target: sessionBtn });
  await flush();
  await flush();
  const sessionCall = fetchCalls.find((call) => call.method === 'POST' && call.url === '/api/approvals/A1/approve');
  assert.ok(sessionCall, '本会话允许未发起 POST /api/approvals/A1/approve');
  const sessionBody = JSON.parse(sessionCall.body || '{}');
  assert.equal(sessionBody.grant_session, true, '本会话允许请求体缺少 grant_session:true');

  // 快捷键输入框聚焦与 IME 组合态必须严格忽略。
  const beforeCalls = fetchCalls.length;
  const keyHandler = (listeners.keydown || [])[0];
  assert.equal(typeof keyHandler, 'function', '缺少 keydown 监听');
  const eventInput = {
    key: 's', ctrlKey: false, metaKey: false, altKey: false, repeat: false,
    isComposing: false, keyCode: 83, target: { tagName: 'INPUT' },
    preventDefault() {},
  };
  keyHandler(eventInput);
  const eventIme = {
    key: 'a', ctrlKey: false, metaKey: false, altKey: false, repeat: false,
    isComposing: true, keyCode: 229, target: { tagName: 'DIV' },
    preventDefault() {},
  };
  keyHandler(eventIme);
  await flush();
  assert.equal(fetchCalls.length, beforeCalls, '输入框聚焦 / IME 组合态仍触发了审批快捷键');
}

// ---------- 3) 样式安全静态契约 ----------
function testStyleGuards() {
  assert.ok(!/transition\s*:\s*all/i.test(approvalsSrc), '禁止使用 transition: all');
  assert.ok(!/backdrop-filter/i.test(approvalsSrc), '禁止使用 backdrop-filter');
  assert.ok(approvalsSrc.includes('overflow-wrap:anywhere'), '路径/命令缺少 overflow-wrap:anywhere 防横向溢出');
  assert.ok(approvalsSrc.includes('tabular-nums'), '增删行数缺少 tabular-nums 等宽数字');
  assert.ok(approvalsSrc.includes('flex-shrink:0') && approvalsSrc.includes('white-space:nowrap'),
    '按钮区缺少防抖动样式');
  assert.ok(approvalsSrc.includes('grant_session'), '缺少 grant_session 请求契约');
  assert.ok(/@media \(hover:hover\) and \(pointer:fine\)/.test(approvalsSrc), '新增 hover 必须包裹精确指针媒体查询');
}

(async () => {
  testModesSource();
  await testApprovalsSandbox();
  testStyleGuards();
  console.log('通过  托管自动模式标签/说明 + 审批卡路径/增删行/风险色条/三按钮门控/快捷键/XSS转义/grant_session 契约');
})().catch((err) => {
  console.error('失败  ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
