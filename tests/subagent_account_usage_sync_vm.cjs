'use strict';
// 子代理账号与用量页联动：VM 契约（全局作用域切换 / 同引擎分号 / 去重 / 折叠保留 / 非 delegate / 反向切号闭环）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LIMIT = 6;
const appSrc = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');

function makeNode() {
  return {
    hidden: true, style: {}, dataset: {}, innerHTML: '', textContent: '',
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {}, focus() {}, blur() {},
    querySelector: () => null, querySelectorAll: () => [],
  };
}

function boot() {
  const nodes = new Map();
  const getNode = (id) => { if (!nodes.has(id)) nodes.set(id, makeNode()); return nodes.get(id); };
  const ctx = {
    navigator: {}, innerWidth: 1280, innerHeight: 800, requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout, clearTimeout,
    window: { addEventListener() {}, innerWidth: 1280, innerHeight: 800 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      documentElement: { dataset: { theme: 'light' }, getAttribute: () => 'light', setAttribute() {} },
      getElementById: getNode, querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
    },
    __calls: [], __switchItems: [],
  };
  // apiFetch 桩：/switch 回填账号组；其余请求保持挂起，避免引导期副作用干扰断言。
  const inject = `
  apiFetch = (url, opts = {}) => {
    globalThis.__calls.push({ url, opts });
    if (url.endsWith('/switch')) {
      const body = JSON.parse(opts.body || '{}');
      return Promise.resolve({ group: { active: body.account, items: globalThis.__switchItems } });
    }
    return new Promise(() => {});
  };
  Object.assign(globalThis, { state, commitSubagent, syncGlobalAccountForSubagent, syncSubagentAccountForGlobalSwitch,
    resolveUsageSubagentAccount, renderQuotaCard, renderMultiAccountQuotaSublist, bindModePopover, renderModePopover,
    accountChanged, applyRemoteUiPrefs, subagentOptions, setThreadSubagentOverride, clearThreadSubagentOverride, modeMenu });
  `;
  assert.ok(appSrc.includes('  init();'), 'app.js 应保留可替换的 init(); 引导');
  vm.runInNewContext(appSrc.replace('  init();', inject), ctx);
  return ctx;
}

const acct = (id, label, active) => ({ account_id: id, account_label: label, is_active: !!active, logged_in: true, windows: [] });
const group = (items, active) => ({ active, items: items.map((a) => ({ id: a.account_id, name: a.account_label })) });
const card = (engine, extra) => ({ engine, is_custom: false, logged_in: true, windows: [], ...extra });
const flush = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
  const ctx = boot();
  const { state } = ctx;

  // 1. 全局默认作用域：非主引擎子代理账号 -> 切换对应引擎全局账号并回填
  state.selectedEngine = 'agy';
  state.permissionMode = 'delegate';
  state.defaultSubagent = 'workbuddy';
  const wbTwo = [acct('default', 'htw', true), acct('wb_small', '小号', false)];
  state.engineAccounts = { workbuddy: group(wbTwo, 'default') };
  state.accountQuotas = { workbuddy: { accounts: wbTwo } };
  ctx.__switchItems = state.engineAccounts.workbuddy.items;
  ctx.commitSubagent('workbuddy', 'deepseek-v4.1-flash', 'max', 'wb_small', { syncGlobalAccount: true });
  await flush();
  const switches = ctx.__calls.filter((c) => c.url === '/api/engine-accounts/workbuddy/switch');
  assert.equal(switches.length, 1, '应发出一次 WorkBuddy 全局账号切换');
  assert.equal(switches[0].opts.method, 'POST');
  assert.equal(JSON.parse(switches[0].opts.body).account, 'wb_small', '切换 body.account 应为 wb_small');
  assert.equal(state.engineAccounts.workbuddy.active, 'wb_small', '响应回填后全局 active 应更新');
  assert.deepEqual(state.accountQuotas.workbuddy.accounts.filter((a) => a.is_active).map((a) => a.account_id), ['wb_small'], '用量账号仅 wb_small 保持激活');

  // 2. 同引擎主审与子代理分号：不切全局账号，卡头与列表分别标注
  state.selectedEngine = 'agy';
  const agyTwo = [acct('main', '5x', true), acct('other', '20X', false)];
  state.engineAccounts.agy = group(agyTwo, 'main');
  state.accountQuotas.agy = { accounts: agyTwo };
  const before = ctx.__calls.length;
  // 新契约：同引擎分号必须显式锁定，才会写入子代理锁与默认账号。
  ctx.commitSubagent('agy', 'gemini-4-hydrogen', '', 'other', { locked: true });
  await flush();
  assert.ok(!ctx.__calls.slice(before).some((c) => c.url === '/api/engine-accounts/agy/switch'), '同引擎主审/子代理不应切换全局账号');
  assert.equal(state.engineAccounts.agy.active, 'main', 'AGY 全局账号应保持 main');
  const agyCard = ctx.renderQuotaCard(card('agy', { account_count: 2 }));
  const agyHead = agyCard.slice(0, agyCard.indexOf('multi-acct-quotas'));
  assert.ok(agyHead.includes('5x · 子代理：20X'), '卡头应同时展示主审与子代理账号');
  const agyRows = agyCard.split('<div class="multi-acct-item">').slice(1);
  assert.equal(agyRows.length, 2);
  assert.match(agyRows[0], /当前使用/, 'main 应标当前使用');
  assert.match(agyRows[1], /data-subagent-active-badge="1"/, 'other 应带子代理在用徽标');
  assert.match(agyRows[1], /子代理在用/, 'other 应显示子代理在用文案');
  assert.ok(!agyRows[0].includes('data-subagent-active-badge'), '当前使用账号不得重复挂子代理徽标');

  // 3. 全局与子代理同号去重：卡头只保留一个账号名
  const wbSame = [acct('default', 'htw', false), acct('wb_small', '小号', true)];
  state.engineAccounts.workbuddy = group(wbSame, 'wb_small');
  state.accountQuotas.workbuddy = { accounts: wbSame };
  ctx.commitSubagent('workbuddy', 'deepseek-v4.1-flash', 'max', 'wb_small');
  const sameCard = ctx.renderQuotaCard(card('workbuddy', { display_mode: 'credits', account_count: 2 }));
  const sameHead = sameCard.slice(0, sameCard.indexOf('multi-acct-quotas'));
  assert.ok(sameHead.includes('小号'), '卡头应展示当前全局账号小号');
  assert.ok(!sameHead.includes('子代理：'), '同号时卡头不应重复标注子代理');
  assert.match(sameCard, /当前使用/);
  assert.ok(!sameCard.includes('data-subagent-active-badge'), '同号时列表不应出现子代理徽标');

  // 4. 7 账号折叠：前 6 条内保留当前使用与第 6 位子代理账号
  const wbSeven = Array.from({ length: 7 }, (_, i) => acct(i ? `wb_${i + 1}` : 'default', i === 0 ? 'htw' : i === 5 ? '小号' : `账号${i + 1}`, i === 0));
  state.engineAccounts.workbuddy = group(wbSeven, 'default');
  state.accountQuotas.workbuddy = { accounts: wbSeven };
  // 新契约：第 6 位账号需显式锁定时才会进入折叠保留逻辑；同引擎避免额外全局切号。
  state.selectedEngine = 'workbuddy';
  ctx.commitSubagent('workbuddy', 'deepseek-v4.1-flash', 'max', 'wb_6', { locked: true });
  const sevenCard = ctx.renderQuotaCard(card('workbuddy', { display_mode: 'credits', account_count: 7 }));
  assert.equal(sevenCard.split('<div class="multi-acct-item">').length - 1, LIMIT, '默认折叠态只渲染 6 条账号');
  assert.match(sevenCard, /htw/, '折叠态应保留当前使用账号 htw');
  assert.match(sevenCard, /当前使用/);
  assert.match(sevenCard, /小号/, '折叠态应保留第 6 位子代理账号');
  assert.match(sevenCard, /子代理在用/);
  assert.match(sevenCard, /展开其余 1 个账号/, '折叠态应提示还有 1 个账号');

  // 5. 非 delegate 模式：不输出任何子代理标注
  state.permissionMode = 'auto';
  const autoCard = ctx.renderQuotaCard(card('agy', { account_count: 2 }));
  assert.ok(!autoCard.includes('子代理：'), 'auto 模式卡头不应含子代理前缀');
  assert.ok(!autoCard.includes('子代理在用'), 'auto 模式列表不应含子代理标签');

  // 以下用例使用独立 VM 上下文，避免 accountRefresh 去重短路干扰切号路径。
  const wbTrio = (active) => [acct('default', 'htw', active === 'default'), acct('wb_small', '小号', active === 'wb_small'), acct('wb_ghx', 'ghx', active === 'wb_ghx')];
  const agyTrio = (active) => [acct('main', '5x', active === 'main'), acct('other', '20X', active === 'other'), acct('third', 'third', active === 'third')];
  // 统一预热：指定主审引擎、子代理引擎、账号组与当前子代理偏好。
  const primeCase = (vmCtx, engine, accounts, active, extra = {}) => {
    const s = vmCtx.state;
    s.selectedEngine = extra.mainEngine || (engine === 'workbuddy' ? 'agy' : engine);
    s.permissionMode = 'delegate';
    s.defaultSubagent = extra.subagent || engine;
    s.engineAccounts = { [engine]: group(accounts, active) };
    s.accountQuotas = { [engine]: { accounts } };
    s.gatewayBindings = {};
    Object.assign(s.uiPrefs, {
      default_subagent: extra.subagent || engine,
      default_subagent_model: extra.model || '',
      default_subagent_effort: extra.effort || '',
      // 新契约：只有显式锁定时才落 default_subagent_account 与 subagent_account_locks；
      // 自动态保持空账号、空锁表，验证默认自动选号。
      default_subagent_account: extra.locked ? (extra.account || '') : '',
      subagent_account_locks: extra.locked ? { [engine]: extra.account || '' } : {},
      subagent_models: { [engine]: { model: extra.model || '', effort: extra.effort || '', account: extra.account || '' } },
    });
  };
  // 反向同步统一断言：全局账号、默认子代理账号与引擎子代理条目全部指向新账号，模型/深度保留。
  const assertReverseSynced = (vmCtx, label) => {
    const s = vmCtx.state;
    assert.equal(s.engineAccounts.workbuddy.active, 'wb_ghx', label + ' 全局 active 应为 wb_ghx');
    assert.equal(s.uiPrefs.default_subagent_account, 'wb_ghx', label + ' default_subagent_account 应同步为 wb_ghx');
    assert.equal(s.uiPrefs.subagent_models.workbuddy.account, 'wb_ghx', label + ' subagent_models.workbuddy.account 应同步为 wb_ghx');
    assert.equal(s.uiPrefs.subagent_models.workbuddy.model, 'deepseek-v4.1-flash', label + ' 模型应保留 deepseek-v4.1-flash');
    assert.equal(s.uiPrefs.subagent_models.workbuddy.effort, 'max', label + ' 深度应保留 max');
    const opt = vmCtx.subagentOptions();
    assert.equal(opt.default_subagent, 'workbuddy', label + ' 子代理引擎应保持 workbuddy');
    assert.equal(opt.default_subagent_account, 'wb_ghx', label + ' 生效子代理账号应为 wb_ghx');
    assert.equal(opt.default_subagent_model, 'deepseek-v4.1-flash', label + ' 生效模型应保留');
    assert.equal(opt.default_subagent_effort, 'max', label + ' 生效深度应保留');
    const out = vmCtx.renderQuotaCard(card('workbuddy', { display_mode: 'credits', account_count: 3 }));
    const head = out.slice(0, out.indexOf('multi-acct-quotas'));
    assert.ok(head.includes('ghx'), label + ' 卡头应展示 ghx：' + head);
    assert.ok(!head.includes('子代理：'), label + ' 卡头不应再出现「子代理：」：' + head);
    assert.ok(!out.includes('data-subagent-active-badge'), label + ' 列表不应出现子代理在用徽标');
    const rows = out.split('<div class="multi-acct-item">').slice(1);
    const ghxRow = rows.find((row) => row.includes('ghx'));
    assert.ok(ghxRow && ghxRow.includes('当前使用'), label + ' ghx 行应标当前使用');
  };

  // 6. 跨引擎反向切号：主审 agy、子代理 workbuddy 小号 -> 切到 ghx；响应带 ui_prefs 与本地兜底两条路径。
  const ctxA = boot();
  primeCase(ctxA, 'workbuddy', wbTrio('wb_small'), 'wb_small', { subagent: 'workbuddy', model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_small', locked: true });
  ctxA.accountChanged('workbuddy', {
    ...group(wbTrio('wb_ghx'), 'wb_ghx'),
    ui_prefs: {
      default_subagent: 'workbuddy', default_subagent_account: 'wb_ghx',
      default_subagent_model: 'deepseek-v4.1-flash', default_subagent_effort: 'max',
      // 新契约：后端反向同步显式锁定态时，锁表随默认账号一起回传到 ghx。
      subagent_account_locks: { workbuddy: 'wb_ghx' },
      subagent_models: { workbuddy: { model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_ghx' } },
    },
  }, { syncSubagentFromSwitch: true });
  await flush();
  assertReverseSynced(ctxA, '响应带 ui_prefs');

  const ctxB = boot();
  primeCase(ctxB, 'workbuddy', wbTrio('wb_small'), 'wb_small', { subagent: 'workbuddy', model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_small', locked: true });
  ctxB.accountChanged('workbuddy', { active: 'wb_ghx', items: group(wbTrio('wb_ghx'), 'wb_ghx').items }, { syncSubagentFromSwitch: true });
  await flush();
  assertReverseSynced(ctxB, '响应不带 ui_prefs 本地兜底');

  // 7. 同引擎刻意分号：主审 agy main、子代理 agy other -> agy 全局切到 third，子代理保持 other。
  const ctx7 = boot();
  primeCase(ctx7, 'agy', agyTrio('main'), 'main', { subagent: 'agy', model: 'gemini-4-hydrogen', effort: '', account: 'other', locked: true });
  ctx7.accountChanged('agy', group(agyTrio('third'), 'third'), { syncSubagentFromSwitch: true });
  await flush();
  assert.equal(ctx7.state.engineAccounts.agy.active, 'third', '同引擎分号：全局 active 应切到 third');
  assert.equal(ctx7.state.uiPrefs.default_subagent_account, 'other', '同引擎分号：子代理账号应保持 other');
  assert.equal(ctx7.state.uiPrefs.subagent_models.agy.account, 'other', '同引擎分号：子代理条目应保持 other');
  assert.equal(ctx7.subagentOptions().default_subagent_account, 'other', '同引擎分号：生效子代理账号应为 other');

  // 8. 同引擎未分号（新契约默认自动态）：主审 agy main、子代理未锁定 -> agy 全局切到 other，
  // 子代理保持自动（不写 default_subagent_account、不上锁），仅模型条目跟随引擎账号。
  const ctx8 = boot();
  primeCase(ctx8, 'agy', agyTrio('main'), 'main', { subagent: 'agy', model: 'gemini-4-hydrogen', effort: 'max', account: 'main' });
  assert.equal(ctx8.state.uiPrefs.default_subagent_account, '', '自动态初始不应写入默认子代理账号');
  ctx8.accountChanged('agy', group(agyTrio('other'), 'other'), { syncSubagentFromSwitch: true });
  await flush();
  assert.equal(ctx8.state.engineAccounts.agy.active, 'other', '同引擎未分号：全局 active 应切到 other');
  assert.equal(ctx8.state.uiPrefs.default_subagent_account, '', '自动态切号后仍应保持自动（不写默认账号）');
  assert.ok(!ctx8.state.uiPrefs.subagent_account_locks?.agy, '自动态切号后不应写入子代理锁');
  assert.equal(ctx8.state.uiPrefs.subagent_models.agy.account, 'other', '自动态切号后模型条目应跟随新账号 other');
  assert.equal(ctx8.state.uiPrefs.subagent_models.agy.model, 'gemini-4-hydrogen', '同引擎未分号：模型应保留');
  assert.equal(ctx8.state.uiPrefs.subagent_models.agy.effort, 'max', '同引擎未分号：深度应保留');
  const autoOpt8 = ctx8.subagentOptions();
  assert.equal(autoOpt8.default_subagent_account, '', '自动态生效子代理账号应为空（按引擎当前账号自动选号）');
  assert.equal(autoOpt8.default_subagent_account_locked, false, '自动态不应标记为锁定');

  // 9. 已设本会话覆盖时，全局切号只改全局默认，不冲掉本会话临时覆盖。
  const ctx9 = boot();
  primeCase(ctx9, 'workbuddy', wbTrio('wb_small'), 'wb_small', { subagent: 'workbuddy', model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_small', locked: true });
  // 新契约：本会话覆盖同样只在显式锁定时保留账号。
  ctx9.setThreadSubagentOverride(null, { harness: 'workbuddy', model: 'deepseek-v4.1-flash', effort: 'max', account: 'wb_small', account_locked: true });
  assert.equal(ctx9.subagentOptions().default_subagent_account, 'wb_small', '覆盖生效后子代理账号应为 wb_small');
  ctx9.accountChanged('workbuddy', { active: 'wb_ghx', items: group(wbTrio('wb_ghx'), 'wb_ghx').items }, { syncSubagentFromSwitch: true });
  await flush();
  assert.equal(ctx9.state.uiPrefs.default_subagent_account, 'wb_ghx', '全局切号后全局默认应为 wb_ghx');
  assert.equal(ctx9.state.uiPrefs.subagent_models.workbuddy.account, 'wb_ghx', '全局切号后引擎子代理条目应为 wb_ghx');
  const threadOpt = ctx9.subagentOptions();
  assert.equal(threadOpt.default_subagent_account, 'wb_small', '本会话覆盖应保持 wb_small');
  assert.equal(threadOpt.default_subagent_model, 'deepseek-v4.1-flash', '本会话覆盖模型应保持不变');
  assert.equal(threadOpt.default_subagent_effort, 'max', '本会话覆盖深度应保持不变');
  const globalOpt = ctx9.subagentOptions({ ignoreThreadOverride: true });
  assert.equal(globalOpt.default_subagent_account, 'wb_ghx', '忽略本会话覆盖后应返回新全局账号 wb_ghx');
  assert.equal(globalOpt.default_subagent_model, 'deepseek-v4.1-flash', '忽略覆盖后模型应保留');
  assert.equal(globalOpt.default_subagent_effort, 'max', '忽略覆盖后深度应保留');
  assert.equal(ctx9.state.threadSubagentOverrides.__draft__.account, 'wb_small', '本会话覆盖记录不应被清除');

  console.log('子代理账号与用量联动 VM 契约通过：全局切换回填 / 同引擎分号 / 同号去重 / 6 号折叠保留 / auto 模式静默 / 跨引擎反向切号双路径 / 同引擎分号与未分号 / 本会话覆盖保护');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
