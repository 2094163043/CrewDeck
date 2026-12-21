'use strict';
// 双层冷却 UI 专项测试：整号 429 vs 仅部分模型 429（用量 Hero / 全局条 / 置顶告警 / 左侧列表 / 详情 / 配额胶囊 / 账号选择器）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'static/src');
const MODEL_ID = 'claude-sonnet-4-5';
const hours = n => Date.now() + n * 3600000;

function makeNode() {
  return {
    hidden: true, style: {}, dataset: {}, innerHTML: '', textContent: '', title: '', className: '',
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {},
    appendChild() {}, removeChild() {}, insertBefore() {}, focus() {}, contains() { return false; },
    querySelector: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
  };
}

function buildUsageHarness() {
  const parts = fs.readdirSync(srcDir).filter(file => file.endsWith('.js')).sort()
    .map(file => fs.readFileSync(path.join(srcDir, file), 'utf8'));
  const app = "(() => {\n  'use strict';\n" + parts.join('') + "\n})();\n";
  const script = new vm.Script(app.replace('  init();', `
  apiFetch = async () => ({});
  connectEventsWs = renderThreads = renderStream = scheduleIdleDetail = refreshInbox = refreshOverview = () => {};
  showToast = () => {};
  Object.assign(globalThis, {
    state, renderUsageHeroGrid, renderUsageGlobalBar, renderUsageFocusAlert,
    renderUsageMasterPaneHtml, renderUsageAccountDetail, buildUsageWorkbenchModel,
    renderCliAccountChoices, formatFriendlyModelName, getAccountCooldownState,
  });
`));
  const nodes = new Map();
  const ui = {
    window: { requestIdleCallback() {}, addEventListener() {}, matchMedia: () => ({ matches: false }) },
    navigator: {},
    document: {
      readyState: 'loading',
      documentElement: { dataset: { theme: 'light' }, setAttribute() {}, getAttribute: () => null },
      getElementById: id => { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); },
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => makeNode(), body: makeNode(),
    },
    innerWidth: 1280, innerHeight: 800,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { search: '', hash: '' },
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    queueMicrotask() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    console,
  };
  script.runInNewContext(ui);
  return { ui, nodes };
}

function workbenchData(ui, { intlCooldown = null, intlAvail = 2000 } = {}) {
  const modelCooldown = {
    scope: 'model', model: MODEL_ID, bucket: MODEL_ID,
    until_iso: new Date(hours(1)).toISOString(), remaining_sec: 600, reason: '429 Too Many Requests', is_429: true,
  };
  const intl = Array.from({ length: 8 }, (_, i) => ({
    account_id: `intl-${i + 1}`, account_label: `国际站积分号${i + 1}`, is_active: i === 0, logged_in: true,
    display_mode: 'credits', credits_total: intlAvail, credits_capacity: 9000, credits_used_pct: 78,
    ...(intlCooldown ? { cooldowns: [{ ...intlCooldown }], rate_limited: true, partial_rate_limited: intlCooldown.scope === 'model' } : {}),
  }));
  const cn = Array.from({ length: 6 }, (_, i) => ({
    account_id: `cn-${i + 1}`, account_label: `国内积分号${i + 1}`, is_active: i === 0, logged_in: true,
    display_mode: 'credits', credits_total: 3000, credits_capacity: 9000, credits_used_pct: 67,
  }));
  const data = {
    analytics: { days: 7, totals: { total_tokens: 0, cost_usd: 0, turns: 0 }, daily: [], by_model: [] },
    quotas: [
      { engine: 'workbuddy', logged_in: true, display_mode: 'credits', accounts_quotas: cn },
      { engine: 'workbuddy_intl', logged_in: true, display_mode: 'credits', accounts_quotas: intl },
    ],
    active_cooldowns: [], custom_providers: [], gateways: [],
  };
  Object.assign(ui.state, {
    usageCache: data,
    engineAccounts: {
      workbuddy: { active: 'cn-1', items: cn.map(a => ({ id: a.account_id, name: a.account_label })) },
      workbuddy_intl: { active: 'intl-1', items: intl.map(a => ({ id: a.account_id, name: a.account_label })) },
    },
    engines: [], usageDays: 7, usageSelection: { kind: 'overview' },
  });
  return data;
}

function navRow(masterHtml, name) {
  const chunks = masterHtml.split('<button type="button" class="usage-nav-item');
  const found = chunks.find(chunk => chunk.includes(name));
  assert.ok(found, `左侧列表应包含账号 ${name}`);
  return found.slice(0, found.indexOf('</button>'));
}

function composerHarness(state) {
  const source = fs.readFileSync(path.join(srcDir, '89_composer_quota.js'), 'utf8');
  const nodes = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let tid = 0;
  function node(id) {
    if (nodes.has(id)) return nodes.get(id);
    const classes = new Set();
    const el = {
      id, hidden: true, style: {}, dataset: {}, events: {}, innerHTML: '', textContent: '', title: '',
      childElementCount: 0, offsetWidth: 340, offsetHeight: 300,
      classList: { add: (...xs) => xs.forEach(x => classes.add(x)), remove: (...xs) => xs.forEach(x => classes.delete(x)), contains: x => classes.has(x) },
      addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
      removeEventListener() {}, setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k]; },
      getBoundingClientRect: () => ({ left: 280, right: 390, top: 740, bottom: 774, width: 110, height: 34 }),
      contains: () => false, focus() {}, dispatchEvent() {},
    };
    nodes.set(id, el);
    return el;
  }
  for (const id of ['quotaChipBtn', 'quotaPopover', 'quotaChipText', 'quotaChipReset', 'quotaBatteryFill']) node(id).hidden = false;
  const document = {
    readyState: 'complete', hidden: false, body: node('body'), events: {},
    getElementById: node,
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); },
    removeEventListener() {}, dispatchEvent() {},
  };
  const sandbox = {
    state, document, navigator: {}, innerWidth: 390, innerHeight: 844, console,
    setTimeout(fn) { const id = ++tid; timeouts.set(id, fn); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn) { const id = ++tid; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    matchMedia: () => ({ matches: true }),
    fetch: async () => ({ ok: false }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: '89_composer_quota.js' });
  return { api: sandbox.CrewDeckComposerQuota, sandbox, nodes, intervals };
}

async function run() {
  const { ui } = buildUsageHarness();
  const friendly = ui.formatFriendlyModelName(MODEL_ID);
  assert.ok(friendly && /Claude/i.test(friendly), `模型展示名异常：${friendly}`);

  // ===== 场景 A：8 个国际积分号仅单模型 429 + 6 个国内正常号 =====
  const modelCooldown = {
    scope: 'model', model: MODEL_ID, bucket: MODEL_ID,
    until_iso: new Date(hours(1)).toISOString(), remaining_sec: 600, reason: '429 Too Many Requests', is_429: true,
  };
  const dataA = workbenchData(ui, { intlCooldown: modelCooldown, intlAvail: 2000 });
  const modelA = ui.buildUsageWorkbenchModel(dataA);
  assert.equal(modelA.loggedInAccounts.length, 14, '场景 A 应有 14 个已登录积分账号');

  // A1 Hero 卡：不扣减可用账号数，副文案标注部分模型 429 与其余可用。
  const heroA = ui.renderUsageHeroGrid(dataA, modelA);
  assert.match(heroA, /class="usage-hc-foot is-partial"[^>]*>可用 8 \/ 共 8 号 · 8 号部分模型 429（其余可用）</, 'Hero 副文案应保留 8/8 并标注 8 号部分模型 429');
  assert.match(heroA, /title="可用 8 \/ 共 8 号 · 8 号部分模型 429（其余可用） · 受限模型：[^"]*Claude/, 'Hero 副文案 title 应列出受限模型');
  assert.match(heroA, /usage-hc-big is-ok mono">16,000</, 'Hero 积分大数字不应标红');

  // A2 顶部全局条：单模型 429 不计入整号红标，只显示部分模型 429。
  const barA = ui.renderUsageGlobalBar(dataA, modelA);
  assert.doesNotMatch(barA, /usage-status-pill is-err/, '单模型 429 不应触发顶部整号红标');
  assert.doesNotMatch(barA, /个整号 429/, '单模型 429 不应计入整号 429 数量');
  assert.match(barA, /class="usage-status-pill is-partial"[^>]*title="受限模型：[^"]*Claude[^"]*其余模型与付费模型仍可用"[^>]*>● 8 个部分模型 429</, '顶部全局条应显示 8 个部分模型 429 琥珀提示');

  // A3 置顶告警卡：is-partial，标题包含具体模型名与其余可用。
  const alertA = ui.renderUsageFocusAlert(dataA, modelA);
  assert.match(alertA, /class="usage-focus-alert is-partial"/, '部分模型 429 告警卡应为 is-partial');
  assert.doesNotMatch(alertA, /is-err/, '部分模型 429 告警卡不应出现红色错误态');
  assert.match(alertA, /class="usage-ab-badge is-partial">部分模型 429</, '告警卡徽标应为部分模型 429');
  assert.ok(alertA.includes(friendly), `告警卡标题应包含具体模型名 ${friendly}`);
  assert.match(alertA, /其余可用/, '告警卡标题应注明其余可用');

  // A4 左侧列表：进入 is-partial 而非 is-critical，积分行显示其余可用而非限流。
  const masterA = ui.renderUsageMasterPaneHtml(dataA, modelA, { kind: 'overview' });
  assert.ok(masterA.includes('usage-nav-item is-partial'), '左侧列表应存在 is-partial 账号行');
  assert.ok(!masterA.includes('usage-nav-item is-critical'), '单模型 429 不应出现 is-critical 账号行');
  assert.match(masterA, /usage-nav-group-sum is-partial">8 部分限流</, '引擎组头应显示 8 部分限流');
  const rowA = navRow(masterA, '国际站积分号1');
  assert.match(rowA, /^ is-partial/, '账号行应带 is-partial');
  assert.doesNotMatch(rowA, /is-critical/, '账号行不应为 is-critical');
  assert.match(rowA, /usage-nav-quota mono is-warn">2,000 积分 · 其余可用</, '积分行应显示其余可用');
  assert.doesNotMatch(rowA, /限流|整号 429/, '部分模型 429 积分行不应显示限流或整号 429');

  // A5 账号详情：不再渲染独立冷却框，置顶双栏右卡融合部分模型 429；积分大数字与进度条不标红。
  const detailA = ui.renderUsageAccountDetail(dataA, 'workbuddy_intl', 'intl-1', modelA);
  assert.doesNotMatch(detailA, /usage-detail-cooldowns/, '详情页不再渲染独立 429 冷却框');
  assert.match(detailA, /class="usage-consume-card is-cycle is-exact is-rate-limited is-partial" role="status"/, '置顶双栏右卡应为部分模型 429 琥珀态');
  assert.match(detailA, /部分模型 429 · 本周期消耗/, '右卡标题应融合部分模型 429 与本周期消耗');
  assert.ok(detailA.includes(friendly), `右卡应展示限流模型名 ${friendly}`);
  assert.match(detailA, /usage-consume-tag is-cd"[^>]*>剩 10m</, '右卡应展示剩余倒计时');
  assert.match(detailA, /限流 [^<]*Claude[^<]* · 其余\/付费模型仍可用/, '右卡应说明限流模型与其余/付费模型仍可用');
  assert.match(detailA, /429 消耗周期起止时间（UTC\+8）/, '右卡底栏应展示 429 消耗周期起止时间');
  const headIdxA = detailA.indexOf('class="usage-detail-head"');
  const stripIdxA = detailA.indexOf('<div class="usage-acct-consumption-strip');
  const quotaIdxA = detailA.indexOf('<div class="usage-quota-pair');
  assert.ok(headIdxA >= 0 && stripIdxA > headIdxA && quotaIdxA > stripIdxA, '双栏消耗区应置顶在标题下方、配额/积分区上方');
  assert.doesNotMatch(detailA, /usage-qm-partial/, '详情页积分卡不再重复渲染部分 429 脚注');
  assert.doesNotMatch(detailA, /usage-detail-cooldowns is-err/, '详情冷却框不应为 is-err');
  assert.match(detailA, /usage-qm-pct mono is-ok">2,000</, '积分大数字不应标红');
  assert.match(detailA, /usage-qm-fill is-ok"/, '积分进度条不应标红');
  assert.doesNotMatch(detailA, /is-err/, '部分模型 429 详情页不应出现红色错误态');
  console.log('通过：场景 A 单模型 429（Hero 14/14 / 全局条 / 告警卡 / 左侧列表 / 详情）');

  // ===== 场景 B1：整号冷却（scope='account'）=====
  const accountCooldown = {
    scope: 'account', bucket: 'all', model: '',
    until_iso: new Date(hours(2)).toISOString(), remaining_sec: 1200, reason: '429 Too Many Requests', is_429: true,
  };
  const dataB1 = workbenchData(ui, { intlCooldown: accountCooldown, intlAvail: 2000 });
  const modelB1 = ui.buildUsageWorkbenchModel(dataB1);
  const heroB1 = ui.renderUsageHeroGrid(dataB1, modelB1);
  assert.match(heroB1, /class="usage-hc-foot"[^>]*>可用 0 \/ 共 8 号 · 8 不可用</, '整号 429 应扣减国际池可用账号数至 0/8');
  const barB1 = ui.renderUsageGlobalBar(dataB1, modelB1);
  assert.match(barB1, /class="usage-status-pill is-err"[^>]*>● 8 个整号 429</, '整号 429 顶部全局条应显示红色 8 个整号 429');
  const alertB1 = ui.renderUsageFocusAlert(dataB1, modelB1);
  assert.match(alertB1, /class="usage-focus-alert is-err"/, '整号 429 告警卡应为 is-err');
  assert.match(alertB1, /usage-ab-badge is-err">429 限流</, '整号 429 告警卡徽标应为 429 限流');
  const masterB1 = ui.renderUsageMasterPaneHtml(dataB1, modelB1, { kind: 'overview' });
  const rowB1 = navRow(masterB1, '国际站积分号1');
  assert.match(rowB1, /^ is-critical/, '整号 429 左侧账号行应为 is-critical');
  assert.match(rowB1, /usage-nav-hero-val mono is-err">整号 429/, '整号 429 焦点值应标红并显示整号 429');
  assert.match(rowB1, /usage-nav-quota mono is-err">2,000 积分 · 整号 429</, '整号 429 积分行应显示整号 429');
  const detailB1 = ui.renderUsageAccountDetail(dataB1, 'workbuddy_intl', 'intl-1', modelB1);
  assert.doesNotMatch(detailB1, /usage-detail-cooldowns/, '整号 429 详情不再渲染独立冷却框');
  assert.match(detailB1, /class="usage-consume-card is-cycle is-exact is-rate-limited is-err" role="status"/, '整号 429 置顶右卡应为停用红态');
  assert.match(detailB1, /整号 429 · 本周期消耗/, '整号 429 右卡标题应融合本周期消耗');
  assert.match(detailB1, /整号限流冷却中/, '整号 429 右卡应说明整号冷却中');
  assert.match(detailB1, /usage-consume-tag is-cd"[^>]*>剩 20m</, '整号 429 右卡应展示剩余倒计时');
  assert.match(detailB1, /429 消耗周期起止时间（UTC\+8）/, '整号 429 右卡底栏应展示周期起止时间');
  assert.match(detailB1, /usage-qm-pct mono is-err">2,000</, '整号 429 积分大数字应标红');
  assert.match(detailB1, /usage-qm-fill is-err"/, '整号 429 积分进度条应标红');

  // ===== 场景 B2：积分归零（avail=0）=====
  const dataB2 = workbenchData(ui, { intlCooldown: null, intlAvail: 0 });
  const modelB2 = ui.buildUsageWorkbenchModel(dataB2);
  const heroB2 = ui.renderUsageHeroGrid(dataB2, modelB2);
  assert.match(heroB2, /class="usage-hc-foot"[^>]*>可用 0 \/ 共 8 号 · 8 不可用</, '积分归零应扣减国际池可用账号数至 0/8');
  const barB2 = ui.renderUsageGlobalBar(dataB2, modelB2);
  assert.match(barB2, /class="usage-status-pill is-err"[^>]*>● 8 个已用完</, '积分归零顶部全局条应显示红色 8 个已用完');
  const alertB2 = ui.renderUsageFocusAlert(dataB2, modelB2);
  assert.match(alertB2, /class="usage-focus-alert is-err"/, '积分归零告警卡应为 is-err');
  assert.match(alertB2, /积分已用完/, '积分归零告警卡应提示积分已用完');
  const masterB2 = ui.renderUsageMasterPaneHtml(dataB2, modelB2, { kind: 'overview' });
  const rowB2 = navRow(masterB2, '国际站积分号1');
  assert.match(rowB2, /^ is-critical/, '积分归零左侧账号行应为 is-critical');
  assert.match(rowB2, /usage-tag is-err">积分已用完</, '积分归零应标注积分已用完标签');
  assert.match(rowB2, /usage-nav-hero-val mono is-err">已用完</, '积分归零焦点值应标红显示已用完');
  assert.match(rowB2, /usage-nav-quota mono is-err">0 积分 · 限免可用</, '积分归零无 429 时左栏应提示限免可用');
  const detailB2 = ui.renderUsageAccountDetail(dataB2, 'workbuddy_intl', 'intl-1', modelB2);
  assert.match(detailB2, /usage-tag is-err">积分已用完</, '详情页标题旁应显示积分已用完标签');
  assert.match(detailB2, /usage-qm-pct mono is-err">0</, '积分归零大数字应标红');
  assert.match(detailB2, /usage-qm-fill is-err"/, '积分归零进度条应标红');
  assert.match(detailB2, /积分已用完 · 0× 限免仍可用/, '详情页积分脚注应提示 0× 限免仍可用');
  assert.doesNotMatch(detailB2, /整号 429/, '积分归零不得误标整号 429');
  assert.doesNotMatch(detailB2, /usage-detail-cooldowns/, '无冷却的积分归零不应伪造冷却框');

  // ===== 场景 B3：积分归零 + 限免模型部分 429 叠加 + scope='credits' 防误判 =====
  const dataB3 = workbenchData(ui, {
    intlCooldown: modelCooldown,
    intlAvail: 0,
  });
  dataB3.active_cooldowns.push({ engine: 'workbuddy_intl', account_id: 'intl-1', scope: 'credits', bucket: 'all', model: 'deepseek-v4.1-flash-sg', until_iso: new Date(hours(1)).toISOString(), remaining_sec: 300, reason: '积分已用尽', kind: 'exhausted' });
  // 兼容 '__credits__' 桶与缺省 scope 的积分耗尽短冷却，均不得误判为整号 429。
  dataB3.active_cooldowns.push({ engine: 'workbuddy_intl', account_id: 'intl-2', bucket: '__credits__', model: '', until_iso: new Date(hours(1)).toISOString(), remaining_sec: 300, reason: 'credits exhausted', kind: 'exhausted' });
  dataB3.active_cooldowns.push({ engine: 'workbuddy_intl', account_id: 'intl-3', model: '', until_iso: new Date(hours(1)).toISOString(), remaining_sec: 300, reason: '积分已用尽', kind: 'exhausted' });
  const modelB3 = ui.buildUsageWorkbenchModel(dataB3);
  const barB3 = ui.renderUsageGlobalBar(dataB3, modelB3);
  assert.doesNotMatch(barB3, /整号 429/, '积分耗尽不得计入顶栏整号 429');
  assert.match(barB3, /● 8 个已用完/, '积分归零应计入顶栏已用完');
  assert.match(barB3, /● 8 个部分模型 429/, '同号限免模型 429 应叠加显示部分模型 429');
  const alertB3 = ui.renderUsageFocusAlert(dataB3, modelB3);
  assert.match(alertB3, /class="usage-focus-alert is-err is-multiline"/, '积分已用完与部分模型 429 应分行展示为多行告警卡');
  assert.match(alertB3, /class="usage-ab-badge is-partial">部分模型 429</, '部分模型 429 应使用独立徽章行');
  assert.match(alertB3, /class="usage-ab-badge is-err">积分已用完</, '积分已用完应使用独立徽章行');
  assert.equal((alertB3.match(/class="usage-ab-row"/g) || []).length, 2, '积分已用完与部分模型 429 应拆为两行独立展示');
  const masterB3 = ui.renderUsageMasterPaneHtml(dataB3, modelB3, { kind: 'overview' });
  const rowB3 = navRow(masterB3, '国际站积分号1');
  assert.match(rowB3, /usage-tag is-warn">部分 429</, '限免模型 429 应叠加部分 429 标签');
  assert.match(rowB3, /usage-tag is-err">积分已用完</, '积分归零应同时保留积分已用完标签');
  assert.match(rowB3, /0 积分 · 剩 10m/, '叠加态第二行应保留部分 429 剩余恢复倒计时');
  assert.doesNotMatch(rowB3, /整号 429/, '叠加态不得出现整号 429');
  // 整号 429 与积分归零叠加时，顶部红胶囊应同时准确统计两项，不得因 else 互斥漏算已用完。
  const dataB4 = workbenchData(ui, { intlCooldown: accountCooldown, intlAvail: 0 });
  const modelB4 = ui.buildUsageWorkbenchModel(dataB4);
  const barB4 = ui.renderUsageGlobalBar(dataB4, modelB4);
  assert.match(barB4, /class="usage-status-pill is-err"[^>]*>● 8 个整号 429 · 8 个已用完</, '整号 429 与积分归零叠加时顶部应同时统计整号 429 与已用完');
  console.log('通过：场景 B 整号冷却 / 积分归零（扣减可用数 / is-critical 红色态）');

  // ===== 场景 B5：截图回归 — 7 个国际号部分模型 429 + 6 个国际号（8、1、2、3、4、5）积分已用完 =====
  {
    const flashModel = 'deepseek-v4.1-flash';
    const flashCooldown = {
      scope: 'model', model: flashModel, bucket: flashModel,
      until_iso: new Date(hours(1)).toISOString(), remaining_sec: 600, reason: '429 Too Many Requests', is_429: true,
    };
    const partialAccounts = Array.from({ length: 7 }, (_, i) => ({
      account_id: `shot-p${i + 1}`, account_label: `国际站积分号${i + 1}`, is_active: i === 2, logged_in: true,
      display_mode: 'credits', credits_total: 2000, credits_capacity: 9000, credits_used_pct: 78,
      cooldowns: [{ ...flashCooldown }], rate_limited: true, partial_rate_limited: true,
    }));
    const exhaustedLabels = ['8', '1', '2', '3', '4', '5'];
    const exhaustedAccounts = exhaustedLabels.map(label => ({
      account_id: `shot-e${label}`, account_label: label, is_active: false, logged_in: true,
      display_mode: 'credits', credits_total: 0, credits_capacity: 9000, credits_used_pct: 100,
    }));
    const shotAccounts = [...partialAccounts, ...exhaustedAccounts];
    const shotData = {
      analytics: { days: 7, totals: { total_tokens: 0, cost_usd: 0, turns: 0 }, daily: [], by_model: [] },
      quotas: [{ engine: 'workbuddy_intl', logged_in: true, display_mode: 'credits', accounts_quotas: shotAccounts }],
      active_cooldowns: [], custom_providers: [], gateways: [],
    };
    ui.state.usageCache = shotData;
    ui.state.engineAccounts = {
      workbuddy_intl: { active: 'shot-p3', items: shotAccounts.map(a => ({ id: a.account_id, name: a.account_label })) },
    };
    ui.state.usageDays = 7;
    ui.state.usageSelection = { kind: 'overview' };
    const shotModel = ui.buildUsageWorkbenchModel(shotData);
    const shotAlert = ui.renderUsageFocusAlert(shotData, shotModel);
    assert.match(shotAlert, /class="usage-focus-alert is-err is-multiline"/, '截图场景应渲染为多行告警卡');
    assert.equal((shotAlert.match(/class="usage-ab-row"/g) || []).length, 2, '截图场景应拆为部分模型 429 与积分已用完两行');
    assert.match(shotAlert, /class="usage-ab-badge is-partial">部分模型 429</, '应渲染部分模型 429 独立徽章行');
    assert.match(shotAlert, /class="usage-ab-badge is-err">积分已用完</, '应渲染积分已用完独立徽章行');
    assert.match(shotAlert, /<span class="usage-ab-strong">WorkBuddy 国际 国际站积分号1、国际站积分号2、国际站积分号3、国际站积分号4、国际站积分号5、国际站积分号6、国际站积分号7<\/span> <span class="usage-ab-model">「DeepSeek V4\.1 Flash」<\/span>429<span class="usage-ab-note">（其余可用 · <span class="usage-ab-nowrap">剩 10m<\/span>）<\/span>/, '部分模型 429 行应完整列出 7 个具体账号、受限模型与剩余时长');
    assert.match(shotAlert, /<span class="usage-ab-strong">WorkBuddy 国际 8、1、2、3、4、5<\/span><span class="usage-ab-nowrap">积分已用完<\/span>/, '6 个耗尽账号应完整列出且中文账号头与积分已用完之间无多余空格');
    assert.match(shotAlert, /<span class="usage-ab-nowrap">积分已用完<\/span>/, '积分已用完应由 usage-ab-nowrap 包裹防止跨行劈裂');
    assert.doesNotMatch(shotAlert, /<\/span> 积分已用完/, '中文账号头与积分已用完之间不应保留多余空格');
    assert.doesNotMatch(shotAlert, /等\s*\d+\s*个|最早剩/, '告警卡不得折叠为等 N 个或使用模糊的最早剩');
    assert.doesNotMatch(shotAlert, /class="usage-ab-actions"|data-usage-select|data-usage-switch-acct|查看该号|查看 [^<]*<\/button>|切至/, '告警卡不得渲染查看/切至按钮区');
    assert.equal((shotAlert.replace(/\stitle="[^"]*"/g, '').match(/积分已用完/g) || []).length, 2, '积分已用完不应按账号重复 6 次（仅徽章与聚合正文各一次）');
    assert.match(shotAlert, /title="WorkBuddy 国际 8、1、2、3、4、5 积分已用完"/, '耗尽行 title 应包含全部 6 个账号');
    assert.doesNotMatch(shotAlert, /<strong>/, '告警卡不得再用 <strong> 包裹整段文案');
    console.log('通过：场景 B5 截图回归（分行聚合卡片 / 完整账号与模型明细 / 无按钮 / 无全段粗体）');
  }

  // ===== 场景 B6：>3 个整号 429 账号与多受限模型均完整展示全部账号/模型/剩余时长 =====
  {
    const makeIntlData = accounts => ({
      analytics: { days: 7, totals: { total_tokens: 0, cost_usd: 0, turns: 0 }, daily: [], by_model: [] },
      quotas: [{ engine: 'workbuddy_intl', logged_in: true, display_mode: 'credits', accounts_quotas: accounts }],
      active_cooldowns: [], custom_providers: [], gateways: [],
    });
    const setIntlData = (accounts, data) => {
      ui.state.usageCache = data;
      ui.state.engineAccounts = {
        workbuddy_intl: { active: accounts[0].account_id, items: accounts.map(a => ({ id: a.account_id, name: a.account_label })) },
      };
      ui.state.usageDays = 7;
      ui.state.usageSelection = { kind: 'overview' };
      return ui.renderUsageFocusAlert(data, ui.buildUsageWorkbenchModel(data));
    };
    const baseAccount = (i, extra = {}) => ({
      account_id: `raid-${i}`, account_label: `账号${i}`, is_active: i === 1, logged_in: true,
      display_mode: 'credits', credits_total: 2000, credits_capacity: 9000, credits_used_pct: 78, ...extra,
    });
    const raidAccounts = Array.from({ length: 5 }, (_, idx) => {
      const i = idx + 1;
      const remain = 600 * i;
      return baseAccount(i, {
        rate_limited: true,
        cooldowns: [{ scope: 'account', bucket: 'all', model: '', until_iso: new Date(hours(2)).toISOString(), remaining_sec: remain, reason: '429 Too Many Requests', is_429: true }],
      });
    });
    const raidAlert = setIntlData(raidAccounts, makeIntlData(raidAccounts));
    assert.match(raidAlert, /<span class="usage-ab-strong">WorkBuddy 国际 账号1<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 10m<\/span>）<\/span>、<span class="usage-ab-strong">账号2<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 20m<\/span>）<\/span>、<span class="usage-ab-strong">账号3<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 30m<\/span>）<\/span>、<span class="usage-ab-strong">账号4<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 40m<\/span>）<\/span>、<span class="usage-ab-strong">账号5<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 50m<\/span>）<\/span> 429/, '5 个整号 429 且剩余时长不同时逐个列出全部账号与各自时长');
    assert.doesNotMatch(raidAlert, /等\s*\d+\s*个|最早剩|usage-ab-actions|data-usage-select|data-usage-switch-acct|查看|切至/, '整号 429 告警不得折叠或带操作按钮');

    const sameRemainAccounts = raidAccounts.map(acct => ({
      ...acct,
      cooldowns: [{ ...acct.cooldowns[0], remaining_sec: 600 }],
    }));
    const sameAlert = setIntlData(sameRemainAccounts, makeIntlData(sameRemainAccounts));
    assert.match(sameAlert, /<span class="usage-ab-strong">WorkBuddy 国际 账号1、账号2、账号3、账号4、账号5<\/span> 429<span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 10m<\/span>）<\/span>/, '5 个整号 429 剩余时长一致时完整列出账号并共享一个剩余时长');
    assert.doesNotMatch(sameAlert, /等\s*\d+\s*个|最早剩/, '整号 429 告警不得折叠');

    const multiModelAccounts = Array.from({ length: 4 }, (_, idx) => {
      const i = idx + 1;
      const slow = i > 2;
      return baseAccount(i, {
        rate_limited: true, partial_rate_limited: true,
        cooldowns: [
          { scope: 'model', model: MODEL_ID, bucket: MODEL_ID, until_iso: new Date(hours(2)).toISOString(), remaining_sec: slow ? 1200 : 600, reason: '429 Too Many Requests', is_429: true },
          { scope: 'model', model: 'deepseek-v4.1-flash', bucket: 'deepseek-v4.1-flash', until_iso: new Date(hours(2)).toISOString(), remaining_sec: slow ? 1500 : 900, reason: '429 Too Many Requests', is_429: true },
        ],
      });
    });
    const deepFriendly = ui.formatFriendlyModelName('deepseek-v4.1-flash');
    const multiModelAlert = setIntlData(multiModelAccounts, makeIntlData(multiModelAccounts));
    assert.ok(multiModelAlert.includes(friendly) && multiModelAlert.includes(deepFriendly), '多模型部分 429 应完整列出全部受限模型名');
    assert.match(multiModelAlert, new RegExp(`<span class="usage-ab-model">「${friendly}」<\\/span>、<span class="usage-ab-model">「${deepFriendly}」<\\/span>`), '多模型应以 usage-ab-model 完整列出而非折叠为等 N 个模型');
    assert.match(multiModelAlert, /<span class="usage-ab-strong">WorkBuddy 国际 账号1<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 10m \/ 剩 15m<\/span>）<\/span>、<span class="usage-ab-strong">账号2<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 10m \/ 剩 15m<\/span>）<\/span>、<span class="usage-ab-strong">账号3<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 20m \/ 剩 25m<\/span>）<\/span>、<span class="usage-ab-strong">账号4<\/span><span class="usage-ab-note">（<span class="usage-ab-nowrap">剩 20m \/ 剩 25m<\/span>）<\/span>/, '多模型且各账号时长不同时逐个列出全部账号与各自时长');
    assert.match(multiModelAlert, /429<span class="usage-ab-note">（其余可用）<\/span>/, '逐账号时长模式末尾应保留其余可用备注');
    assert.doesNotMatch(multiModelAlert, /等\s*\d+\s*个|最早剩|usage-ab-actions|data-usage-select|data-usage-switch-acct|查看|切至/, '多模型部分 429 告警不得折叠或带操作按钮');
    console.log('通过：场景 B6 完整明细（>3 整号 429 / 多受限模型 / 各自剩余时长 / 无按钮）');
  }

  // ===== 场景 C：输入区配额胶囊（89_composer_quota.js）=====
  const freeModel = 'free-model';
  const composerState = {
    selectedEngine: 'workbuddy_intl', selectedModel: 'paid-pro',
    usageCache: {
      quotas: [{
        engine: 'workbuddy_intl', logged_in: true, display_mode: 'credits',
        accounts_quotas: [{
          account_id: 'intl-1', account_label: '国际站积分号1', is_active: true, logged_in: true,
          display_mode: 'credits', credits_total: 2000, credits_capacity: 9000, credits_used_pct: 78,
          rate_limited: true, partial_rate_limited: true,
          cooldowns: [{ scope: 'model', model: freeModel, bucket: freeModel, until: hours(1), reason: '429 Too Many Requests', is_429: true }],
        }],
      }],
    },
  };
  const composer = composerHarness(composerState);
  try {
    composer.api.render();
    assert.equal(composer.nodes.get('quotaChipBtn').hidden, false, '付费模型下配额胶囊应可见');
    const paidCopy = composer.api.chipCopy(composer.api.current);
    assert.notEqual(paidCopy.tone, 'is-cooldown', '当前付费模型未被限流，胶囊不应进入冷却态');
    assert.equal(paidCopy.tone, 'is-ok');
    assert.match(paidCopy.text, /^22%$/);
    assert.match(paidCopy.title, /其他模型 429 冷却中，当前模型仍可用/);
    composer.api.open();
    const paidPop = composer.nodes.get('quotaPopover').innerHTML;
    assert.match(paidPop, /class="quota-detail-alert is-partial"/, '当前模型可用时浮层应带 is-partial 温和提示');
    assert.match(paidPop, /其他模型 429 冷却中/);
    assert.doesNotMatch(paidPop, /quota-detail-alert is-cooldown/);

    composer.sandbox.state.selectedModel = freeModel;
    composer.api.render();
    const freeCopy = composer.api.chipCopy(composer.api.current);
    assert.equal(freeCopy.tone, 'is-cooldown', '切回被限流模型后胶囊应进入 is-cooldown');
    assert.match(freeCopy.text, /^冷却/);
    assert.match(freeCopy.title, /当前模型 free-model 429 冷却/);
    composer.api.open();
    const freePop = composer.nodes.get('quotaPopover').innerHTML;
    assert.match(freePop, /class="quota-detail-alert is-cooldown"/, '命中冷却模型时浮层应为 is-cooldown');
    assert.match(freePop, /当前模型 free-model 429 冷却中/);
  } finally {
    composer.api.unmount();
    assert.equal(composer.intervals.size, 0, '配额胶囊卸载后应清理定时器');
  }
  console.log('通过：场景 C 配额胶囊（付费模型正常余量 + is-partial 浮层 / 受限模型 is-cooldown）');

  // ===== 场景 D：账号选择器（renderCliAccountChoices）=====
  const pickerCooldown = {
    scope: 'model', model: MODEL_ID, bucket: MODEL_ID,
    until_iso: new Date(hours(1)).toISOString(), reason: '429 Too Many Requests',
  };
  const pickerGroup = cooldowns => ({
    workbuddy: {
      active: 'cn-1',
      items: [
        { id: 'cn-1', name: '国内一号', rate_limited: Boolean(cooldowns), cooldowns },
        { id: 'cn-2', name: '国内二号' },
      ],
    },
  });
  // 未命中冷却模型：柔和 is-partial「部分 429」，而非整号「429 冷却」。
  ui.state.engineAccounts = pickerGroup([{ ...pickerCooldown }]);
  const partialChoices = ui.renderCliAccountChoices('workbuddy', 'cn-1', 'model-account', { expanded: true, model: 'gpt-5' });
  assert.match(partialChoices, /class="acct-429-tag is-partial"[^>]*>部分 429</, '未命中冷却模型应显示柔和 is-partial 部分 429');
  assert.doesNotMatch(partialChoices, />429 冷却</, '未命中冷却模型不应显示整号 429 冷却');
  assert.doesNotMatch(partialChoices, />整号 429</, '未命中冷却模型不应显示整号 429');
  assert.match(partialChoices, /title="仅 claude-sonnet-4-5 受限 · 其余模型仍可用/, '部分 429 title 应说明其余模型可用');
  // 命中冷却模型：「429 冷却」。
  ui.state.engineAccounts = pickerGroup([{ ...pickerCooldown }]);
  const hitChoices = ui.renderCliAccountChoices('workbuddy', 'cn-1', 'model-account', { expanded: true, model: MODEL_ID });
  assert.match(hitChoices, /class="acct-429-tag"[^>]*>429 冷却</, '命中冷却模型应显示 429 冷却');
  assert.doesNotMatch(hitChoices, /is-partial/, '命中冷却模型不应是柔和部分 429');
  assert.match(hitChoices, new RegExp(`${MODEL_ID} 命中 429 冷却`), '命中冷却 title 应写明当前模型');
  // 整号冷却：「整号 429」。
  ui.state.engineAccounts = pickerGroup([{ scope: 'account', bucket: 'all', model: '', until_iso: new Date(hours(1)).toISOString(), reason: '429 Too Many Requests' }]);
  const accountChoices = ui.renderCliAccountChoices('workbuddy', 'cn-1', 'model-account', { expanded: true, model: 'gpt-5' });
  assert.match(accountChoices, /class="acct-429-tag is-account"[^>]*>整号 429</, '整号冷却应显示整号 429');
  assert.doesNotMatch(accountChoices, /is-partial/, '整号冷却不应显示为柔和部分 429');
  assert.match(accountChoices, /title="整号冷却/, '整号冷却 title 应注明整号冷却');
  console.log('通过：场景 D 账号选择器（部分 429 / 429 冷却 / 整号 429 三档标签）');

  console.log('\n双层冷却 UI 专项测试全部通过。');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
