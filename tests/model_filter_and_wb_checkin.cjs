'use strict';
// 选模浮层筛选与 WorkBuddy 多账号签到：静态契约 + /tmp/chromium 多视口真机验收
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';

const cssType = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

// ─────────────────────────────────────────────────────────────────────────────
// 第一部分：静态契约与运行态断言（无需浏览器）
// ─────────────────────────────────────────────────────────────────────────────
function runStaticContracts() {
  const htmlSrc = fsSync.readFileSync(path.join(staticRoot, 'index.html'), 'utf8');
  const cssSrc = fsSync.readFileSync(path.join(staticRoot, 'app.css'), 'utf8');
  // 直接加载前端源码分片进行沙箱校验，不依赖尚未重新打包的 static/app.js。
  const sourceModules = ['00_state_markdown.js', '10_shell_threads.js', '20_messages_modes.js', '30_usage_analytics.js', '40_settings_history.js'];
  const sourceParts = sourceModules.map(name => fsSync.readFileSync(path.join(staticRoot, 'src', name), 'utf8')).join('');
  const exposeNames = 'state,openModelSheet,groupEngineModels,renderMultiAccountQuotaSublist,renderQuotaCard,renderCardForecastStrip,renderCompactAccountMetrics,renderAccountRows,renderCliAccountChoices,authContent,handleAccountAction,stageDetail,computeStageMetrics,ensureStageMetrics,titleSummaryModelOptions,escapeHtml,workbuddyLoginHintFor,isWorkbuddyIntlMessage,freeQuotaNumbers,subagentSelection,wbCheckinFallbackCredit,formatWbCheckinProgress';
  const source = "(() => {\n  'use strict';\n" + sourceParts + `\n  Object.assign(globalThis,{${exposeNames}});\n})();\n`;

  // 入口资源参数：统一使用纯内容哈希版本号，避免旧缓存参数干扰。
  assert.match(htmlSrc, /app\.css\?v=[0-9a-f]{8,}/, 'CSS 链接应使用纯哈希版本号');
  assert.match(htmlSrc, /app\.js\?v=[0-9a-f]{8,}/, 'JS 链接应使用纯哈希版本号');
  // 选模浮层弹性布局与空提示
  assert.match(cssSrc, /\.model-pop-list\s*\{[^}]*flex:\s*1 1 auto/, '缺少 .model-pop-list 弹性伸展');
  assert.match(cssSrc, /\.model-pop-list\s*\{[^}]*min-height:\s*120px/, '缺少 .model-pop-list 小高度视口保底');
  assert.match(cssSrc, /\.model-empty-hint\s*\{/, '缺少空结果提示样式');
  assert.match(cssSrc, /\.model-opt-row\[hidden\]\s*\{\s*display:\s*none\s*!important/, '隐藏行必须彻底移出布局');
  assert.ok(source.includes('model-empty-hint') && source.includes('data-mod-search'), '缺少选模筛选契约');
  assert.ok(source.includes('data-wb-claim-acct') && source.includes('data-wb-acct') && source.includes('data-wb-engine'), '缺少 WorkBuddy 分账号签到与逻辑引擎契约');
  // 事件层不得再写死国内引擎，领取与开关都需透传 engine 并按引擎刷新。
  const eventsSource = fsSync.readFileSync(path.join(staticRoot, 'src', '90_events_init.js'), 'utf8');
  assert.match(eventsSource, /btn\.dataset\.wbEngine \|\| btn\.closest\('\[data-engine\]'\)\?\.dataset\.engine \|\| 'workbuddy'/, '领取按钮未按 data 属性解析逻辑引擎');
  assert.match(eventsSource, /wbTog\.dataset\.wbEngine \|\| wbTog\.closest\('\[data-engine\]'\)\?\.dataset\.engine \|\| 'workbuddy'/, '开关按钮未按 data 属性解析逻辑引擎');
  assert.match(eventsSource, /account: acct, engine/, '领取请求未同时携带 account 与 engine');
  assert.match(eventsSource, /account: acct, engine/, '开关请求未同时携带 account 与 engine');
  assert.match(eventsSource, /state\.accountQuotas\?\.\[engine\][\s\S]*loadEngineAccountQuotas\(engine, true\)/, '签到后未按逻辑引擎刷新账号配额');
  assert.match(eventsSource, /state\.usageCache\.quotas\.find\(\(x\) => x\.engine === engine\)/, '签到后未按逻辑引擎刷新主卡');

  // 运行态：渲染模型列表并验证筛选输入、空提示与 WorkBuddy 子账号签到 HTML
  const element = () => ({
    hidden: true, dataset:{}, style: {}, offsetWidth: 320, innerHTML: '',
    classList: { toggle() {}, remove() {}, add() {} }, setAttribute() {}, removeAttribute() {},
    querySelector: () => null, querySelectorAll: () => [], scrollIntoView() {}, focus() {},
    getBoundingClientRect() { return { left: 90, bottom: 614, top: 560, right: 410 }; },
  });
  const nodes = Object.fromEntries(['sheetOverlay', 'sheetPanel', 'sheetBody', 'sheetTitle', 'modelPopover', 'modelChipBtn'].map((key) => [key, element()]));
  const ctx = {
    navigator: {},
    window: { addEventListener() {}, innerWidth: 920, innerHeight: 720 },
    innerWidth: 920, innerHeight: 720,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame() {},
    document: {
      documentElement: { dataset: { theme: 'light', chatWidth: 'full' }, setAttribute() {} },
      getElementById: (key) => nodes[key],
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
  vm.runInNewContext(source, ctx);

  const models = Array.from({ length: 12 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return {
      id: `wb-model-${n}`,
      label: `旗舰模型 ${n}`,
      tag: i === 0 ? '参考倍率 1.5×' : (i === 1 ? '目录倍率 2×' : '标准模型'),
    };
  });
  ctx.state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', logged_in: true, default_model: 'wb-model-01', preset_models: models, efforts: [''] }];
  ctx.state.selectedEngine = 'workbuddy';
  ctx.state.selectedModel = 'wb-model-01';
  ctx.state.engineAccounts = {
    workbuddy: { active: 'default', items: [{ id: 'default', name: '默认账号' }, { id: 'wb-ext-1', name: 'WorkBuddy 二号' }] },
  };
  ctx.state.accountQuotas = {};
  ctx.openModelSheet('workbuddy');
  const popHtml = nodes.modelPopover.innerHTML;
  assert.match(popHtml, /id="modelFilterInp"/, '模型超过 6 组时应渲染搜索框');
  assert.match(popHtml, /id="modelFilterInp"[^>]*type="search"/, '搜索框应为 search 类型');
  assert.match(popHtml, /id="modelFilterInp"[^>]*autocomplete="off"/, '搜索框应关闭自动补全');
  assert.match(popHtml, /id="modelFilterInp"[^>]*spellcheck="false"/, '搜索框应关闭拼写检查');
  assert.match(popHtml, /class="model-empty-hint" hidden>无匹配模型<\/div>/, '缺少默认隐藏的空结果提示');
  assert.match(popHtml, /data-mod-search="[^"]*参考倍率 1\.5×[^"]*wb-model-01/, '标签与倍率应拼入 data-mod-search');
  assert.match(popHtml, /data-mod-search="[^"]*标准模型/, '标签应拼入 data-mod-search');

  // 标题总结推荐模型：国际站优先使用站点标识，并过滤目录中的国内专属模型。
  const titleIds = () => Array.from(ctx.titleSummaryModelOptions('workbuddy', ''), ([id]) => id);
  const intlRecommended = ['', 'deepseek-v4.1-flash', 'hy3', 'glm-5.3-flash', 'gpt-5.6-luna'];
  ctx.state.engines = [{
    id: 'workbuddy', site: 'International', preset_models: [
      { id: 'hy4flash-free' }, { id: 'hy4flash' }, { id: 'gpt-6-astra' }, { id: 'gpt-5.6-luna' },
    ],
  }];
  assert.deepEqual(titleIds().slice(0, 5), intlRecommended, '国际站应优先推荐 deepseek-v4.1-flash / hy3');
  assert.ok(!titleIds().includes('hy4flash-free') && !titleIds().includes('hy4flash'), '国际站不应包含国内专属 hy4flash 模型');
  for (const marker of ['gpt-6-astra', 'gpt-5.6-luna']) {
    ctx.state.engines = [{ id: 'workbuddy', preset_models: [{ id: 'gpt-5.4-nano' }, { id: marker }] }];
    assert.deepEqual(titleIds().slice(0, 5), intlRecommended, `缺少站点标识时应按 ${marker} 识别国际站`);
  }
  ctx.state.engines = [{ id: 'workbuddy', site: 'China', preset_models: [{ id: 'gpt-5.6-luna' }] }];
  assert.deepEqual(titleIds().slice(0, 5), ['', 'hy4flash-free', 'hy4flash', 'glm-5.3-flash', 'deepseek-v4.1-flash'], '中国站应保持国内推荐顺序');
  ctx.state.engines = [{ id: 'workbuddy', preset_models: [] }];
  assert.equal(titleIds()[1], 'hy4flash-free', '未知站点应保持原国内推荐');

  // WorkBuddy 多账号签到子列表 HTML 与事件目标
  const q = {
    engine: 'workbuddy', is_custom: false, display_mode: 'credits', logged_in: true, account_count: 2,
    accounts_quotas: [
      {
        account_id: 'default', account_label: '默认账号', is_active: true, logged_in: true, plan: '中国站', account: 'main@qq.com',
        windows: [], display_mode: 'credits',
        checkin: { auto_enabled: true, today_checked_in: true, daily_credit: 100, streak_days: 3, next_run_label: '今日 14:20', paused_reason: '' },
      },
      {
        account_id: 'wb-ext-1', account_label: 'WorkBuddy 二号', is_active: false, logged_in: true, plan: '中国站', account: 'two@qq.com',
        windows: [], display_mode: 'credits',
        checkin: { auto_enabled: false, today_checked_in: false, daily_credit: 100, streak_days: 1, next_run_label: '', paused_reason: '接口返回风控限制 (11140)' },
      },
    ],
  };
  const sub = ctx.renderMultiAccountQuotaSublist(q);
  assert.match(sub, /✓ 今日 \+100 积分已领（连签 3 天）/, '已领取账号应展示连签状态');
  assert.match(sub, /今日 \+100 待领/, '未领取账号应展示待领状态');
  assert.match(sub, /data-wb-claim-acct="wb-ext-1" data-wb-engine="workbuddy"/, '子账号领取按钮应携带账号与国内逻辑引擎');
  assert.match(sub, /data-wb-toggle="1" data-wb-acct="wb-ext-1" data-wb-engine="workbuddy"/, '关闭状态应生成开启按钮并携带账号与国内逻辑引擎');
  assert.match(sub, /data-wb-toggle="0" data-wb-acct="default" data-wb-engine="workbuddy"/, '开启状态应生成关闭按钮并携带账号与国内逻辑引擎');
  assert.match(sub, /自动领: 开启 \/ 未用随机 今日 14:20/, '应展示未使用时随机兜底时间');
  assert.match(sub, /风控保护: 接口返回风控限制 \(11140\)/, '应展示风控暂停原因');

  // 自动领按钮说明 title、使用中将签文案与 last_message 悬浮提示（子列表）。
  // 测试环境的 workbuddy 实有 2 个账号，必须同样保留 2 个，否则会命中「查看全部」懒加载分支。
  const inUseQ = {
    ...q,
    account_count: 2,
    accounts_quotas: [
      q.accounts_quotas[0],
      {
        account_id: 'wb-use', account_label: '使用中账号', is_active: true, logged_in: true, plan: '中国站', account: 'use@qq.com',
        windows: [], display_mode: 'credits',
        checkin: { auto_enabled: true, today_checked_in: false, in_use_pending: true, daily_credit: 100, streak_days: 0, next_run_label: '今日 14:20', last_message: '正在使用中，使用过程中自动签到', paused_reason: '' },
      },
    ],
  };
  const inUseSub = ctx.renderMultiAccountQuotaSublist(inUseQ);
  assert.match(inUseSub, /title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底"/, '子列表自动领按钮应包含说明 title');
  assert.match(inUseSub, /自动领: 开启 \/ 使用中将签/, '使用中使用将签文案应正确渲染（子列表）');
  assert.match(inUseSub, /<span class="subtle-tag"[^>]*title="正在使用中，使用过程中自动签到"/, '子列表状态标签应携带 last_message title');

  // 同样的契约在主卡片渲染路径下保持一致。
  const inUseMainQ = {
    engine: 'workbuddy', is_custom: false, display_mode: 'credits', logged_in: true,
    plan: '中国站', account: 'use@qq.com', account_count: 1, credits_total: 100, windows: [],
    checkin: { auto_enabled: true, today_checked_in: false, in_use_pending: true, daily_credit: 100, streak_days: 0, next_run_label: '今日 14:20', last_message: '正在使用中，使用过程中自动签到', paused_reason: '' },
  };
  const inUseMain = ctx.renderQuotaCard(inUseMainQ);
  assert.match(inUseMain, /title="当天使用该账号时在使用过程中自动签到，未使用时按随机时间兜底"/, '主卡自动领按钮应包含说明 title');
  assert.match(inUseMain, /自动领: 开启 \/ 使用中将签/, '使用中使用将签文案应正确渲染（主卡）');
  assert.match(inUseMain, /<span class="subtle-tag"[^>]*title="正在使用中，使用过程中自动签到"/, '主卡状态标签应携带 last_message title');

  // 双站积分回退：合法 0 不能被 || 吞掉，国际站缺字段时回退 25，国内站回退 100。
  assert.equal(ctx.wbCheckinFallbackCredit({daily_credit: 0}, 'workbuddy'), 0, '国内站合法 0 积分应保留');
  assert.equal(ctx.wbCheckinFallbackCredit({daily_credit: 25}, 'workbuddy_intl'), 25, '国际站 25 积分应保留');
  assert.equal(ctx.wbCheckinFallbackCredit({daily_credit: null}, 'workbuddy_intl'), 25, '国际站缺字段应回退 25');
  assert.equal(ctx.wbCheckinFallbackCredit({daily_credit: '非法'}, 'workbuddy'), 100, '国内站非法字段应回退 100');
  assert.equal(ctx.wbCheckinFallbackCredit({site: 'International'}, 'workbuddy'), 25, '国际站站点应回退 25');
  const zeroMain = ctx.renderQuotaCard({...inUseMainQ, checkin: {...inUseMainQ.checkin, daily_credit: 0}});
  assert.match(zeroMain, /领 \+0</, '主卡领取按钮应展示合法 0 积分');
  assert.doesNotMatch(zeroMain, /领 \+100</, '合法 0 积分不得回退为 100');

  // 国际站有效签到：主卡与子卡均展示 25 积分、月累计阶梯和自动开关。
  const intlCheckin = {
    active: true, auto_enabled: false, today_checked_in: false, daily_credit: 25,
    cumulative_days: 2, streak_days: 9, bonus_credit: 50, next_run_label: '', paused_reason: '', last_message: '',
    milestones: [
      {days: 3, type: 'monthly', credit: 50, claimed: false},
      {days: 7, type: 'monthly', credit: 50, claimed: false},
      {days: 14, type: 'monthly', credit: 100, claimed: false},
    ],
  };
  const intlSingleQ = {
    engine: 'workbuddy_intl', site: 'International', display_mode: 'credits', logged_in: true,
    plan: '国际站 · Pro', account: 'intl-main@example.com', account_id: 'intl-main', account_count: 1,
    credits_total: 325, windows: [], checkin: intlCheckin,
  };
  const intlSingle = ctx.renderQuotaCard(intlSingleQ);
  assert.match(intlSingle, /class="wb-checkin-bar"/, '国际站主卡应渲染签到条');
  assert.match(intlSingle, /今日 \+25 积分待领（本月累计 2 天 · 再签 1 天 \+50）/, '国际站主卡应展示月累计与下一档加赠');
  assert.match(intlSingle, /id="wbClaimNowBtn" data-wb-claim-acct="intl-main" data-wb-engine="workbuddy_intl"/, '国际站主卡领取按钮应透传账号与逻辑引擎');
  assert.match(intlSingle, /data-wb-toggle="1" data-wb-acct="intl-main" data-wb-engine="workbuddy_intl"/, '国际站主卡自动开关应透传账号与逻辑引擎');
  const intlClaimed = ctx.renderQuotaCard({...intlSingleQ, checkin: {...intlCheckin, today_checked_in: true}});
  assert.match(intlClaimed, /今日 \+25 积分已领 \+50加赠/, '国际站已领取时应紧凑展示加赠');
  const intlFull = ctx.renderQuotaCard({...intlSingleQ, checkin: {...intlCheckin, cumulative_days: 14, milestones: intlCheckin.milestones.map(ms => ({...ms, claimed: true}))}});
  assert.match(intlFull, /本月累计 14 天 · 阶梯已满/, '阶梯全部达成时应提示阶梯已满');

  const intlMultiQ = {
    engine: 'workbuddy_intl', is_custom: false, display_mode: 'credits', logged_in: true, account_count: 2,
    accounts_quotas: [
      {account_id: 'intl-main', account_label: '国际站主号', is_active: true, logged_in: true, site: 'International', plan: '国际站 · Pro', account: 'intl-main@example.com', windows: [], display_mode: 'credits', checkin: intlCheckin},
      {account_id: 'intl-off', account_label: '国际站停用号', is_active: false, logged_in: true, site: 'International', plan: '国际站 · Free', account: 'intl-off@example.com', windows: [], display_mode: 'free_quota', checkin: {...intlCheckin, active: false}},
    ],
  };
  const intlMulti = ctx.renderQuotaCard(intlMultiQ);
  assert.equal((intlMulti.match(/class="wb-checkin-bar/g) || []).length, 1, '国际站多账号应仅在有效签到子卡渲染签到条');
  assert.match(intlMulti, /立即领 \+25/, '国际站子卡应展示 25 积分领取按钮');
  assert.match(intlMulti, /data-wb-claim-acct="intl-main" data-wb-engine="workbuddy_intl"/, '国际站子卡领取按钮应透传逻辑引擎');
  assert.match(intlMulti, /data-wb-toggle="1" data-wb-acct="intl-main" data-wb-engine="workbuddy_intl"/, '国际站子卡开关应透传逻辑引擎');
  assert.match(intlMulti, /本月累计 2 天 · 再签 1 天 \+50/, '国际站子卡应展示阶梯进度');
  assert.match(intlMulti, /今日 1 个待签/, '国际站多账号应汇总有效签到账号');
  for (const boundary of [null, {...intlCheckin, active: false}]) {
    const noCheckinMain = ctx.renderQuotaCard({...intlSingle, checkin: boundary});
    const noCheckinSub = ctx.renderMultiAccountQuotaSublist({...intlMultiQ, accounts_quotas: [{...intlMultiQ.accounts_quotas[0], checkin: boundary}, intlMultiQ.accounts_quotas[1]]});
    assert.ok(!noCheckinMain.includes('wb-checkin-bar') && !noCheckinMain.includes('风控保护'), '国际站主卡无有效签到数据时不渲染签到条');
    assert.ok(!noCheckinSub.includes('wb-checkin-bar') && !noCheckinSub.includes('风控保护'), '国际站子卡无有效签到数据时不渲染签到条');
  }

  // 混合账号：中国站与国际站有效签到各保留一条，空签到数据不渲染。
  const mixedQuotas = {
    ...q,
    accounts_quotas: [
      q.accounts_quotas[0],
      { ...q.accounts_quotas[1], account_id: 'wb-intl-1', account_label: '国际站账号', plan: '国际站 · Pro', site: 'International', checkin: intlCheckin },
      { ...q.accounts_quotas[1], account_id: 'wb-intl-off', account_label: '国际站停用账号', plan: '国际站 · Free', site: 'International', checkin: {...intlCheckin, active: false} },
    ],
  };
  const mixedSub = ctx.renderMultiAccountQuotaSublist(mixedQuotas);
  assert.equal((mixedSub.match(/class="wb-checkin-bar/g) || []).length, 2, '混合账号应渲染中国站与国际站有效签到条');
  assert.match(mixedSub, /国际站 · Pro/, '国际站账号应展示套餐标签');
  assert.match(mixedSub, /立即领 \+25/, '混合账号国际站应展示 25 积分领取按钮');
  const intlItem = mixedSub.split('<div class="multi-acct-item">')[2];
  assert.ok(intlItem && intlItem.includes('wb-checkin-bar') && intlItem.includes('本月累计 2 天'), '国际站子账号应渲染签到条与阶梯进度');
  const intlOffItem = mixedSub.split('<div class="multi-acct-item">')[3];
  assert.ok(intlOffItem && !intlOffItem.includes('wb-checkin-bar') && !intlOffItem.includes('风控保护'), '国际站停用子账号不应渲染签到条或风控提示');

  // 国际站主卡片：空签到数据同样不渲染签到条与风控提示，套餐标签保持可见。
  const intlMain = ctx.renderQuotaCard({
    engine: 'workbuddy', is_custom: false, display_mode: 'credits', logged_in: true,
    plan: '国际站 · Pro', account: 'intl@example.com', account_count: 1,
    credits_total: 100, windows: [], checkin: null,
  });
  assert.match(intlMain, /国际站 · Pro/, '国际站主卡片应展示套餐标签');
  assert.ok(!intlMain.includes('wb-checkin-bar') && !intlMain.includes('风控保护'), '国际站主卡片不应渲染签到条或风控提示');

  // 国际站免费限额：卡片与紧凑胶囊有数据展示已用/总量/剩余/重置，未知降级绝不伪造 0%。
  // 均不得出现积分、费用、签到或加量包字样。
  ctx.state.engineAccounts = {
    workbuddy: {
      active: 'wb-intl', active_site: 'International',
      site_active_ids: { China: '', International: 'wb-intl' },
      items: [{ id: 'wb-intl', name: '国际号', site: 'International' }],
    },
  };
  ctx.state.accountQuotas = { workbuddy: { accounts: [] } };
  ctx.state.gatewayBindings = {};
  ctx.state.uiPrefs = {};
  const intlBase = {
    engine: 'workbuddy', site: 'International', display_mode: 'free_quota', billing_mode: 'free_quota',
    logged_in: true, plan: '国际站 · Pro', account: 'intl@example.com', account_id: 'wb-intl', account_count: 1, checkin: null,
  };
  const intlKnown = {
    ...intlBase, quota_known: true, limit_total: '1,000', limit_used: '250', limit_remaining: '750',
    limit_used_pct: 25, reset_at_iso: '2026-12-20T08:00:00Z',
    windows: [{
      label: '免费限额', kind: 'free_quota', used_pct: 25, remaining_pct: 75,
      reset_at_iso: '2026-12-20T08:00:00Z', total: '1000', used: '250', remaining: '750',
      value_text: '已用 250 / 总量 1,000 / 剩余 750', is_primary: true,
    }],
    forecasts: [{
      engine: 'workbuddy', site: 'International', display_mode: 'free_quota', window: 'free_quota', kind: 'free_quota',
      label: '免费限额', account_id: 'wb-intl', account: '国际号', quota_known: true, used_pct: 25, remaining_pct: 75,
      reset_at_iso: '2026-12-20T08:00:00Z', reset_at: 0, status: 'available', method: 'free_quota',
      note: '国际站免费限额周期预测：按当前用量与重置时间跟踪周期耗尽与恢复',
    }],
  };
  const intlUnknown = {
    ...intlBase, quota_known: false, limit_total: null, limit_used: null, limit_remaining: null, limit_used_pct: null,
    windows: [], note: '限额未知 / 待刷新',
    forecasts: [{
      engine: 'workbuddy', site: 'International', display_mode: 'free_quota', window: 'free_quota', kind: 'free_quota',
      label: '免费限额', account_id: 'wb-intl', account: '国际号', quota_known: false, used_pct: null, remaining_pct: null,
      status: 'unknown', method: 'unknown', note: '限额未知 / 待刷新',
    }],
  };
  const intlForbidden = /积分|费用|签到|加量包|\$\d|美元/;
  const intlKnownCard = ctx.renderQuotaCard(intlKnown);
  assert.match(intlKnownCard, /免费限额/, '国际站卡片应展示免费限额');
  assert.match(intlKnownCard, /750/, '国际站卡片应展示剩余额度');
  assert.match(intlKnownCard, /25%/, '国际站卡片应展示已用占比');
  assert.match(intlKnownCard, /下次刷新/, '国际站卡片应展示重置时间');
  assert.match(intlKnownCard, /已用 25% · 剩余 75%/, '国际站卡片预测条应展示已用与剩余');
  assert.doesNotMatch(intlKnownCard, intlForbidden, '国际站卡片不得展示积分/费用/签到/加量包');
  const intlUnknownCard = ctx.renderQuotaCard(intlUnknown);
  assert.match(intlUnknownCard, /限额未知 \/ 待刷新/, '国际站未知卡片应展示待刷新');
  assert.doesNotMatch(intlUnknownCard, /用量免费/, '国际站未知卡片不得回退旧免费口径');
  assert.doesNotMatch(intlUnknownCard, /0%/, '国际站未知卡片不得显示 0% 假象');
  assert.doesNotMatch(intlUnknownCard, intlForbidden, '国际站未知卡片不得展示积分/费用/签到/加量包');
  const intlKnownCompact = ctx.renderCompactAccountMetrics('workbuddy', intlKnown);
  assert.match(intlKnownCompact, /周期额度/, '国际站紧凑胶囊应展示周期额度');
  assert.match(intlKnownCompact, /750/, '国际站紧凑胶囊应展示剩余额度');
  assert.match(intlKnownCompact, /已用 250/, '国际站紧凑胶囊应展示已用量');
  assert.match(intlKnownCompact, /下次刷新/, '国际站紧凑胶囊应携带重置时间');
  assert.doesNotMatch(intlKnownCompact, intlForbidden, '国际站紧凑胶囊不得展示积分/费用/签到/加量包');
  const intlUnknownCompact = ctx.renderCompactAccountMetrics('workbuddy', intlUnknown);
  assert.match(intlUnknownCompact, /限额未知 \/ 待刷新/, '国际站未知紧凑胶囊应展示待刷新');
  assert.doesNotMatch(intlUnknownCompact, /0%/, '国际站未知紧凑胶囊不得显示 0%');
  assert.doesNotMatch(intlUnknownCompact, intlForbidden, '国际站未知紧凑胶囊不得展示积分/费用/签到/加量包');
  // 孤立 limit_used（未传 quota_known）无法确认总容量，必须按未知降级且绝不出现 0%。
  const isolatedUsed = { engine: 'workbuddy', site: 'International', display_mode: 'free_quota', logged_in: true, limit_used: 12 };
  assert.equal(ctx.freeQuotaNumbers(isolatedUsed).pct, null, '仅含孤立 limit_used 时 pct 必须为 null');
  const isolatedCard = ctx.renderQuotaCard(isolatedUsed);
  assert.match(isolatedCard, /限额未知 \/ 待刷新/, '孤立 limit_used 卡片应降级为限额未知');
  assert.doesNotMatch(isolatedCard, /0%/, '孤立 limit_used 卡片不得出现 0%');
  assert.doesNotMatch(isolatedCard, intlForbidden, '孤立 limit_used 卡片不得展示积分/费用/签到/加量包');
  const isolatedCompact = ctx.renderCompactAccountMetrics('workbuddy', isolatedUsed);
  assert.match(isolatedCompact, /限额未知 \/ 待刷新/, '孤立 limit_used 紧凑胶囊应降级为限额未知');
  assert.doesNotMatch(isolatedCompact, /0%/, '孤立 limit_used 紧凑胶囊不得出现 0%');
  assert.doesNotMatch(isolatedCompact, intlForbidden, '孤立 limit_used 紧凑胶囊不得展示积分/费用/签到/加量包');
  const isolatedForecast = ctx.renderCardForecastStrip(isolatedUsed, {quota_forecasts: []});
  assert.match(isolatedForecast, /限额未知 \/ 待刷新/, '孤立 limit_used 行内预测应降级为限额未知');
  assert.doesNotMatch(isolatedForecast, /0%/, '孤立 limit_used 预测不得出现 0%');
  const usedAndRemain = ctx.freeQuotaNumbers({ site: 'International', display_mode: 'free_quota', limit_used: 12, limit_remaining: 88 });
  assert.equal(usedAndRemain.total, 100, '仅 used+remain 时应补算总容量');
  assert.equal(usedAndRemain.pct, 12, '仅 used+remain 时应按总容量计算百分比');

  // 配额预测已收敛为卡片内行内条：国际站 free_quota 放行，中国站 credits 继续排除。
  const chinaCreditsQuota = {
    ...intlBase, site: 'China', display_mode: 'credits', account: 'cn@example.com', account_id: 'wb-cn',
    windows: [{ label: '套餐积分', window: 'weekly', used_pct: 88 }],
    forecasts: [{ engine: 'workbuddy', site: 'China', display_mode: 'credits', window: 'weekly', used_pct: 88, est_limit_tokens: 123456, method: 'window', account: '中国站预测' }],
  };
  const forecastHtml = [intlKnown, intlUnknown, chinaCreditsQuota].map(q => ctx.renderCardForecastStrip(q, {quota_forecasts: []})).join('');
  assert.match(forecastHtml, /data-forecast-free-quota="1"/, '国际站免费限额应渲染行内预测条');
  assert.match(forecastHtml, /周期额度/, '国际站免费限额预测应展示周期额度口径');
  assert.match(forecastHtml, /已用 25%/, '国际站已知预测应展示已用占比');
  assert.match(forecastHtml, /剩余 75%/, '国际站已知预测应展示剩余比例');
  assert.match(forecastHtml, /耗尽预测/, '国际站已知预测应展示耗尽预测');
  assert.match(forecastHtml, /下次刷新/, '国际站已知预测应展示重置时间');
  assert.match(forecastHtml, /限额未知 \/ 待刷新/, '国际站未知预测应展示未知降级文案');
  assert.doesNotMatch(forecastHtml, /中国站预测|88%|123456/, '中国站 credits 配额预测必须排除');
  assert.doesNotMatch(forecastHtml, /积分|费用|\$\d/, '国际站预测不得出现积分或美元费用');
  const onlyUnknownForecast = ctx.renderCardForecastStrip(intlUnknown, {quota_forecasts: []});
  assert.match(onlyUnknownForecast, /限额未知 \/ 待刷新/, '仅国际站卡片时应渲染未知降级而非空态');
  assert.doesNotMatch(onlyUnknownForecast, /等待配额与本机消耗数据/, '仅国际站卡片时不应误显示 5h/周/月空状态');
  assert.doesNotMatch(onlyUnknownForecast, /0%/, '未知预测不得显示 0%');
  const chinaOnlyForecast = ctx.renderCardForecastStrip(chinaCreditsQuota, {quota_forecasts: []});
  assert.equal(chinaOnlyForecast, '', '中国站 credits 行内预测必须排除');

  // 双站分组：全局主激活显示“当前使用”，另一站默认激活显示“本站点默认”，分组头展示各自默认状态。
  const wbEngine = {
    id: 'workbuddy', name: 'WorkBuddy', logged_in: true, site: 'China', active_site: 'China',
    default_model: 'deepseek-v4.1-flash',
    preset_models: [
      { id: 'hy4flash-free', label: '免费' }, { id: 'hy4flash', label: '国内' },
      { id: 'deepseek-v4.1-flash', label: 'DS' }, { id: 'gpt-5.6-luna', label: 'Luna' },
    ],
    login_hint: '通用登录提示',
    login_hints: {
      China: '中国站专属登录提示：Chinese Site',
      International: '国际站专属登录提示：选择 International Site + www.workbuddy.ai',
    },
  };
  ctx.state.engines = [wbEngine];
  const dualGroup = {
    active: 'cn', active_site: 'China',
    site_active: { China: 'cn', International: 'intl' },
    site_active_ids: { China: 'cn', International: 'intl' },
    items: [
      { id: 'cn', name: '中国号', site: 'China', active: true, site_active: true },
      { id: 'intl', name: '国际号', site: 'International', active: false, site_active: true },
    ],
  };
  ctx.state.engineAccounts = { workbuddy: dualGroup };
  const dualRows = ctx.renderAccountRows('workbuddy', dualGroup, 'official');
  assert.match(dualRows, /中国站（1）[^<]*当前使用：中国号/, '中国站分组头应展示当前使用账号');
  assert.match(dualRows, /国际站（1）[^<]*本站点默认：国际号/, '国际站分组头应展示本站点默认账号');
  assert.equal((dualRows.match(/当前使用<\/span>/g) || []).length, 1, '仅全局主激活账号显示当前使用');
  assert.match(dualRows, /data-site-default-badge="1">本站点默认<\/span>/, '另一站点默认激活账号应显示本站点默认徽标');
  assert.match(dualRows, /data-account-action="switch" data-account-id="intl"/, '国际站槽位应提供一键切换按钮');
  const fallbackRows = ctx.renderAccountRows('workbuddy', {
    ...dualGroup,
    items: [{ id: 'cn', name: '中国号', site: 'China' }, { id: 'intl', name: '国际号', site: 'International' }],
  }, 'official');
  assert.match(fallbackRows, /本站点默认：国际号/, '缺少 site_active 布尔时应通过 site_active_ids 识别本站点默认');
  assert.match(ctx.workbuddyLoginHintFor('workbuddy', 'intl'), /选择 International Site/, '目标国际站槽位应命中 International 登录提示');
  ctx.state.workbuddyLoginTarget = { engine: 'workbuddy', account: 'intl', site: 'International' };
  const intlAuthHtml = ctx.authContent();
  assert.match(intlAuthHtml, /选择 International Site/, '中国站激活时为国际站槽位应显示国际站登录提示');
  assert.doesNotMatch(intlAuthHtml, /Chinese Site/, '国际站目标槽位不应回退显示中国站提示');
  ctx.state.workbuddyLoginTarget = null;
  ctx.state.workbuddyNewAccountSite = 'International';
  assert.match(ctx.authContent(), /选择 International Site/, '新建登录表单选中站点应命中对应站点提示');
  ctx.state.workbuddyNewAccountSite = '';
  assert.match(ctx.authContent(), /Chinese Site/, '无目标覆盖时应回退当前中国站激活账号提示');

  // 账号与模型同站保护：国际站槽位优先站点模型目录，剔除中国站专属模型并回退兼容默认模型。
  ctx.state.engines = [{
    ...wbEngine,
    site_models: {
      International: [{ id: 'gpt-5.6-luna', label: 'Luna' }, { id: 'deepseek-v4.1-flash', label: 'DS' }],
      China: [{ id: 'hy4flash-free', label: '免费' }, { id: 'hy4flash', label: '国内' }],
    },
  }];
  ctx.state.engineAccounts = {
    workbuddy: {
      active: 'intl', active_site: 'International', site_active_ids: { China: 'cn', International: 'intl' },
      items: [
        { id: 'cn', name: '中国号', site: 'China' },
        { id: 'intl', name: '国际号', site: 'International' },
      ],
    },
  };
  ctx.state.selectedEngine = 'workbuddy';
  ctx.state.selectedModel = 'hy4flash-free';
  ctx.state.selectedEffort = '';
  ctx.state.selectedAccountMode = 'auto';
  ctx.state.selectedAccount = '';
  ctx.openModelSheet('workbuddy');
  const intlModelPop = nodes.modelPopover.innerHTML;
  assert.match(intlModelPop, /国际站/, 'WorkBuddy 账号选择应展示站点标识');
  assert.ok(!intlModelPop.includes('hy4flash'), '国际站模型列表不得包含中国站专属模型');
  assert.ok(['gpt-5.6-luna', 'deepseek-v4.1-flash'].includes(ctx.state.selectedModel), '当前选中中国站专属模型时应回退到兼容默认模型');
  // 子代理模型保护仅作用于国际站账号：中国站子代理选中 hy4flash-free 时不得被误重置。
  ctx.state.engineAccounts = {
    workbuddy: {
      active: 'cn', active_site: 'China', site_active_ids: { China: 'cn', International: 'intl' },
      items: [
        { id: 'cn', name: '中国号', site: 'China' },
        { id: 'intl', name: '国际号', site: 'International' },
      ],
    },
  };
  ctx.state.uiPrefs = {
    ...ctx.state.uiPrefs,
    default_subagent: 'workbuddy', default_subagent_model: 'hy4flash-free', default_subagent_account: 'cn',
    subagent_models: { workbuddy: { model: 'hy4flash-free', effort: '', account: 'cn' } },
  };
  const cnSubagentChoice = ctx.subagentSelection('workbuddy', 'cn');
  assert.equal(cnSubagentChoice.model, 'hy4flash-free', '中国站子代理账号选中 hy4flash-free 时应保持原模型不被重置');
  assert.equal(cnSubagentChoice.effectiveAccount, 'cn', '中国站子代理应继续绑定中国站账号');
  const intlSubagentChoice = ctx.subagentSelection('workbuddy', 'intl');
  assert.notEqual(intlSubagentChoice.model, 'hy4flash-free', '国际站子代理账号才应回退中国站专属模型');
  assert.ok(source.includes('data-workbuddy-login-hint="1"'), '账号管理面板应常驻 WorkBuddy 站点登录提示条');
  assert.ok(source.includes('showToast(hint,6500)'), '点击槽位登录进入终端前应弹出站点专属提示 Toast');

  // 历史消息缺少 workbuddy_site 时，按消息账号反查国际站槽位，统一按免费口径展示。
  ctx.state.engineAccounts = {
    workbuddy: {
      active: 'cn', active_site: 'China', site_active_ids: { China: 'cn', International: 'intl-acct' },
      items: [
        { id: 'cn', name: '中国号', site: 'China' },
        { id: 'intl-acct', name: '国际号', site: 'International' },
      ],
    },
  };
  ctx.state.engines = [{ id: 'workbuddy', name: 'WorkBuddy', site: 'China' }];
  const histMsg = {
    id: 9001, role: 'assistant', engine: 'workbuddy', model: 'gpt-5.6-luna', status: 'done', content: '完成',
    account_id: 'intl-acct', account_name: '国际号',
    stage_metrics: { input_tokens: 1200, output_tokens: 600, cost_usd: 0.12, cost_known: true, workbuddy_credits: 7 },
  };
  const histHtml = ctx.stageDetail(ctx.ensureStageMetrics(histMsg), histMsg);
  assert.match(histHtml, /国际站用量免费/, '历史国际站消息应按免费口径展示');
  assert.doesNotMatch(histHtml, /本轮消耗|积分|\$\d|参考费率估算|费用未知/, '历史国际站消息不得显示积分消耗或美元费用');
  const histByName = { ...histMsg, id: 9002, account_id: '', account_name: '国际号' };
  assert.match(ctx.stageDetail(ctx.ensureStageMetrics(histByName), histByName), /国际站用量免费/, '仅账号名也应能反查国际站槽位');
}

// ─────────────────────────────────────────────────────────────────────────────
// 第二部分：/tmp/chromium 无头多视口真机验收
// ─────────────────────────────────────────────────────────────────────────────
async function until(probe, label, timeout = 8000) {
  for (const end = performance.now() + timeout; performance.now() < end;) {
    const found = await probe();
    if (found) return found;
    await wait(45);
  }
  throw new Error('等待超时：' + label);
}

function frame(opcode, payload) {
  const len = payload.length;
  assert.ok(len < 65536);
  return Buffer.concat([
    Buffer.from(len < 126 ? [128 | opcode, len] : [128 | opcode, 126, len >> 8, len & 255]),
    payload,
  ]);
}
const sendWs = (socket, msg) => socket.write(frame(1, Buffer.from(JSON.stringify(msg))));
const closeFrame = (code) => frame(8, Buffer.from([code >> 8, code & 255]));

function createFixture() {
  const nowSec = Math.floor(Date.now() / 1000);
  const tid = 'thread_wb_filter';
  const thread = {
    id: tid, title: 'WorkBuddy 选模与签到验收', running: false, last_status: 'done',
    preferred_engine: 'workbuddy', preferred_model: 'wb-model-01',
    workspace_dir: '/data/apps/tail-ai-hub/workspaces/default', created_at: nowSec - 120, updated_at: nowSec - 30,
  };
  const messages = [
    { id: 1, role: 'user', content: '检查选模浮层与多账号签到。', created_at: nowSec - 60 },
    { id: 2, role: 'assistant', status: 'done', engine: 'workbuddy', model: 'wb-model-01', content: '已展示模型列表与签到状态。', created_at: nowSec - 55 },
  ];
  const models = Array.from({ length: 12 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return { id: `wb-model-${n}`, label: `旗舰模型 ${n}`, tag: i === 0 ? '参考倍率 1.5×' : (i === 1 ? '目录倍率 2×' : '标准模型') };
  });
  const wbGroup = {
    active: 'default',
    items: [{ id: 'default', name: '默认账号' }, { id: 'wb-ext-1', name: 'WorkBuddy 二号' }, { id: 'wb-intl-1', name: 'WorkBuddy 国际站' }],
  };
  const checkinDefault = { auto_enabled: true, today_checked_in: true, daily_credit: 100, streak_days: 3, next_run_label: '今日 14:20', paused_reason: '', last_message: '' };
  const checkinExt = { auto_enabled: false, today_checked_in: false, daily_credit: 100, streak_days: 1, next_run_label: '', paused_reason: '', last_message: '' };
  const acctCards = [
    { account_id: 'default', account_label: '默认账号', is_active: true, logged_in: true, plan: '中国站', account: 'main@qq.com', windows: [], display_mode: 'credits', checkin: checkinDefault },
    { account_id: 'wb-ext-1', account_label: 'WorkBuddy 二号', is_active: false, logged_in: true, plan: '中国站', account: 'two@qq.com', windows: [], display_mode: 'credits', checkin: checkinExt },
    { account_id: 'wb-intl-1', account_label: 'WorkBuddy 国际站', is_active: false, logged_in: true, site: 'International', plan: '国际站 · Pro', account: 'intl@example.com', windows: [], display_mode: 'credits', checkin: null },
  ];
  const engines = [
    { id: 'workbuddy', name: 'WorkBuddy', site: 'China', logged_in: true, installed: true, default_model: 'wb-model-01', preset_models: models, models: models.map((m) => m.id), efforts: [''] },
    { id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'gpt-5-codex', preset_models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }], efforts: [''] },
  ];
  return {
    tid, thread, detail: { thread, messages }, engines, wbGroup, acctCards,
    claimBodies: [], toggleBodies: [], claimFailure: false, toggleFailure: false,
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

async function runBrowserMatrix() {
  let stateRef = createFixture();
  let browser, cdp, browserError;
  const sockets = new Set();
  let scenario = 'blank';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));

    if (pathname === '/fixture-storage') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<title>主题预置</title>');
    }
    if (pathname === '/api/bootstrap') {
      return json({
        threads: scenario === 'thread' ? [stateRef.thread] : [],
        thread_history_enabled: true,
        workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
        engines: stateRef.engines,
        engine_accounts: {
          workbuddy: stateRef.wbGroup,
          codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
        },
        exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }],
        context_windows: {},
        ui_prefs: {},
      });
    }
    if (pathname === `/api/threads/${stateRef.tid}`) return json(stateRef.detail);
    if (pathname === '/api/inbox') return json({ items: [] });
    if (pathname === '/api/ui-prefs' && req.method === 'POST') return json({ ui_prefs: {} });
    if (pathname === '/api/engine-accounts/workbuddy' && req.method === 'GET') return json(stateRef.wbGroup);
    if (pathname === '/api/engine-accounts/workbuddy/quotas') {
      return json({ ok: true, engine: 'workbuddy', active: 'default', items: stateRef.wbGroup.items, accounts: stateRef.acctCards });
    }
    if (pathname === '/api/workbuddy/checkin/claim' && req.method === 'POST') {
      const body = await readJsonBody(req);
      stateRef.claimBodies.push(body);
      if (stateRef.claimFailure) return json({ ok: false, message: '领取失败：该账号暂不支持签到' });
      return json({ ok: true, credit: 100, message: '手动签到成功 +100 积分', checkin: stateRef.acctCards[0].checkin });
    }
    if (pathname === '/api/workbuddy/checkin/toggle' && req.method === 'POST') {
      const body = await readJsonBody(req);
      stateRef.toggleBodies.push(body);
      if (stateRef.toggleFailure) return json({ ok: false, message: '自动领设置失败：账号状态异常' });
      return json({ ok: true, checkin: stateRef.acctCards[0].checkin });
    }
    if (pathname === '/api/engines/refresh' && req.method === 'POST') {
      return json({ engines: stateRef.engines, engine_accounts: { workbuddy: stateRef.wbGroup }, ui_prefs: {} });
    }
    if (pathname === '/api/usage/summary') {
      return json({
        analytics: { days: 7, totals: { tokens: 1200, cost_usd: 0.02, messages: 2, threads: 1 }, daily: [], by_engine: [], by_model: [] },
        quotas: [{
          engine: 'workbuddy', name: 'WorkBuddy', logged_in: true, display_mode: 'credits', plan: '中国站', account: 'main@qq.com',
          account_count: 3, credits_total: 3200, credits_capacity: 5000, credits_used: 1800, credits_used_pct: 36,
          windows: [], accounts_quotas: stateRef.acctCards, checkin: stateRef.acctCards[0].checkin,
        }],
      });
    }
    if (pathname.startsWith('/api/')) return json({ ok: true });

    const asset = pathname === '/' ? '/index.html' : pathname.startsWith('/static/') ? pathname.slice(7) : '';
    if (asset) {
      try {
        const file = path.join(staticRoot, asset);
        const bytes = await fs.readFile(file);
        return res.writeHead(200, { 'Content-Type': cssType[path.extname(file)] || 'application/octet-stream' }).end(bytes);
      } catch {}
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['/ws/events', `/ws/threads/${stateRef.tid}`].includes(pathname)) return socket.destroy();
    const key = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', (data) => {
      if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000));
    });
    if (pathname === '/ws/events') {
      return sendWs(socket, { type: 'events_snapshot', threads: scenario === 'thread' ? [stateRef.thread] : [], context_windows: {} });
    }
    sendWs(socket, { type: 'snapshot', ...stateRef.detail });
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-model-filter-'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(bin, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0',
      `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' });
    browser.on('error', (error) => { browserError = error; });
    const exited = new Promise((resolve) => browser.once('close', resolve));
    const [port, devtoolsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return value?.trim().split('\n');
    }, 'Chromium 调试端口', 10000);

    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp, 'open');
    let id = 0;
    const pending = new Map();
    const sessionListeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message);
      else if (message.sessionId && sessionListeners.has(message.sessionId)) sessionListeners.get(message.sessionId)(message);
    });
    function dev(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const seq = ++id;
        const timer = setTimeout(() => { pending.delete(seq); reject(new Error('调试命令超时：' + method)); }, 10000);
        pending.set(seq, (response) => {
          clearTimeout(timer);
          pending.delete(seq);
          if (response.error) reject(new Error(method + ': ' + response.error.message));
          else resolve(response.result);
        });
        cdp.send(JSON.stringify({ id: seq, method, params, sessionId }));
      });
    }

    const origin = `http://127.0.0.1:${server.address().port}`;
    // 视口场景：桌面浅/深空白页与对话页、iPad 横/竖、手机窄屏，及手机软键盘弹起超矮视口
    const viewports = [
      [1440, 900, 'light', 'blank'],
      [1440, 900, 'dark', 'blank'],
      [1440, 900, 'light', 'thread'],
      [1440, 900, 'dark', 'thread'],
      [1024, 768, 'light', 'thread'],
      [820, 1180, 'light', 'thread'],
      [390, 844, 'light', 'thread'],
      [390, 420, 'light', 'thread'],
    ];

    for (const [width, height, theme, kind] of viewports) {
      scenario = kind;
      stateRef = createFixture();
      const touch = width <= 820;
      const label = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'} ${kind === 'blank' ? '空白页' : '对话页'}`;
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const pageErrors = [];
      let sessionId = null;
      try {
        ({ sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true }));
        sessionListeners.set(sessionId, (evt) => {
          if (evt.method === 'Runtime.exceptionThrown') {
            const desc = evt.params?.exceptionDetails?.exception?.description || evt.params?.exceptionDetails?.text || 'Unknown Runtime Exception';
            pageErrors.push(desc);
          }
        });
        const session = (method, params) => dev(method, params, sessionId);
        await session('Runtime.enable');
        await session('Page.enable');
        await session('Page.addScriptToEvaluateOnNewDocument', {
          source: `window.__uncaughtErrors=[];window.addEventListener('error',e=>window.__uncaughtErrors.push(e.message||String(e)));window.addEventListener('unhandledrejection',e=>window.__uncaughtErrors.push(String(e.reason||e)));`,
        });
        const evaluate = async (expression) => {
          const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false });
          if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
          return result.result.value;
        };
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch });
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });

        await session('Page.navigate', { url: origin + '/fixture-storage' });
        await until(() => evaluate("location.pathname === '/fixture-storage' && document.readyState === 'complete'"), '主题预置页');
        await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)})`);
        await session('Page.navigate', { url: origin + (kind === 'thread' ? '/#thread=' + stateRef.tid : '/') });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区' && document.documentElement.dataset.theme === " + JSON.stringify(theme)), '工作台初始化完成');

        // 打开选模浮层并切到 WorkBuddy
        await evaluate("document.querySelector('#modelChipBtn').click()");
        await until(() => evaluate("!document.querySelector('#modelPopover').hidden"), '选模浮层打开');
        if (!(await evaluate("Boolean(document.querySelector('#modelFilterInp'))"))) {
          await evaluate("document.querySelector('[data-model-tab=\"workbuddy\"]')?.click()");
          await until(() => evaluate("Boolean(document.querySelector('#modelFilterInp'))"), 'WorkBuddy 模型筛选框');
        }

        const layout = await evaluate(`(() => {
          const list=document.querySelector('#modelPopover .model-pop-list');
          const pop=document.querySelector('#modelPopover');
          const inp=document.querySelector('#modelFilterInp');
          const r=pop.getBoundingClientRect();
          return { height:list?list.clientHeight:0, font:inp?parseFloat(getComputedStyle(inp).fontSize):0,
            overflow:document.documentElement.scrollWidth-window.innerWidth,
            popLeft:r.left, popRight:r.right, innerW:window.innerWidth };
        })()`);
        assert.ok(layout.height >= 104, `[${label}] .model-pop-list 高度不足：${layout.height}`);
        assert.ok(layout.popLeft >= -0.5 && layout.popRight <= layout.innerW + 0.5, `[${label}] 浮层横向溢出`);
        assert.equal(layout.overflow, 0, `[${label}] 页面存在横向溢出 ${layout.overflow}px`);
        if (width <= 640) assert.ok(layout.font >= 16, `[${label}] 移动端搜索框字号 ${layout.font}px < 16px`);

        const setFilter = (value) => evaluate(`(() => { const i=document.querySelector('#modelFilterInp'); i.value=${JSON.stringify(value)}; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
        const visibleCount = () => evaluate("[...document.querySelectorAll('#modelPopover .model-opt-row')].filter(r=>!r.hidden).length");
        const hintHidden = () => evaluate("document.querySelector('#modelPopover .model-empty-hint').hidden");

        await setFilter('参考倍率');
        assert.equal(await visibleCount(), 1, `[${label}] 标签/倍率分词筛选应只剩 1 条`);
        await setFilter('wb-model-05');
        assert.equal(await visibleCount(), 1, `[${label}] 模型 ID 精确筛选应只剩 1 条`);
        await setFilter('zzz-无此模型');
        assert.equal(await visibleCount(), 0, `[${label}] 无匹配时应为 0 条`);
        assert.equal(await hintHidden(), false, `[${label}] 无匹配应显示空结果提示`);
        await setFilter('');
        assert.equal(await visibleCount(), 12, `[${label}] 清空后应恢复全部模型`);
        assert.equal(await hintHidden(), true, `[${label}] 有结果时应隐藏空提示`);

        // 手机软键盘弹起超矮视口：展开手动模型输入后，外层应可纵向滚动触达底部
        if (width === 390 && height === 420) {
          await evaluate("(() => { const d=document.querySelector('#modelPopover .manual-model'); d.open=true; })()");
          const scrollTop = 0;
          const before = await evaluate(`(() => {
            const pop=document.querySelector('#modelPopover');
            return { sh:pop.scrollHeight, ch:pop.clientHeight, top:pop.scrollTop,
              overflow:document.documentElement.scrollWidth-window.innerWidth,
              hasInput:Boolean(document.querySelector('#customModelInp')) };
          })()`);
          assert.ok(before.sh >= before.ch, `[${label}] 展开手动输入后应产生纵向滚动空间（scrollHeight=${before.sh}, clientHeight=${before.ch}）`);
          assert.equal(before.hasInput, true, `[${label}] 应存在模型 ID 输入框`);
          assert.equal(before.overflow, 0, `[${label}] 超矮视口不应横向溢出`);
          await evaluate("(() => { const p=document.querySelector('#modelPopover'); p.scrollTop=p.scrollHeight; })()");
          const after = await evaluate(`(() => {
            const pop=document.querySelector('#modelPopover');
            const foot=pop.querySelector('footer');
            const inp=pop.querySelector('#customModelInp');
            const pr=pop.getBoundingClientRect(), fr=foot.getBoundingClientRect(), ir=inp.getBoundingClientRect();
            return { scrolled:pop.scrollTop>${scrollTop}, footVisible:fr.bottom<=pr.bottom+1 && fr.top>=pr.top-1,
              inputVisible:ir.bottom<=pr.bottom+1 && ir.top>=pr.top-1,
              overflow:document.documentElement.scrollWidth-window.innerWidth };
          })()`);
          assert.ok(after.scrolled, `[${label}] 外层应可纵向滚动`);
          assert.ok(after.inputVisible, `[${label}] 滚到底部后应看到模型 ID 输入框`);
          assert.ok(after.footVisible, `[${label}] 滚到底部后应看到 footer`);
          assert.equal(after.overflow, 0, `[${label}] 滚动后仍不应横向溢出`);
        }

        // Enter 快捷选中第一条可见模型
        await setFilter('wb-model-07');
        await evaluate("(() => { const i=document.querySelector('#modelFilterInp'); i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); })()");
        await until(() => evaluate("document.querySelector('#modelPopover').hidden"), 'Enter 快捷选中并关闭浮层');
        const chipText = await evaluate("document.querySelector('#modelChipBtn').textContent");
        assert.match(chipText, /旗舰模型 07/, `[${label}] 选中后底栏应显示模型 07`);

        // 桌面浅色空白页额外验证混合账号、按账号事件、失败提示与国际站主卡片。
        if (width === 1440 && theme === 'light' && kind === 'blank') {
          await evaluate("document.querySelector('#topUsageBtn').click()");
          await until(() => evaluate("Boolean(document.querySelector('.multi-acct-quotas [data-wb-claim-acct]'))"), '用量面板渲染子账号签到按钮');
          // 多账号去重后主卡片只保留聚合汇总条，签到条仅存在于有效签名的子账号详情区。
          assert.equal(await evaluate("document.querySelectorAll('.wb-checkin-bar').length"), 2, '两个有效签到子账号应显示签到条，空签到数据不显示');
          assert.equal(await evaluate("document.querySelectorAll('.quota-card > .wb-checkin-bar').length"), 0, '多账号主卡片不应重复渲染当前账号签到条');
          assert.equal(await evaluate("[...document.querySelectorAll('.multi-acct-item')].find(item => item.textContent.includes('国际站 · Pro'))?.querySelectorAll('.wb-checkin-bar').length || 0"), 0, '国际站子账号不应渲染签到条');
          const claimAcct = await evaluate("document.querySelector('[data-wb-claim-acct]').getAttribute('data-wb-claim-acct')");
          assert.equal(claimAcct, 'wb-ext-1', '应立即领取按钮绑定对应子账号');
          await evaluate("document.querySelector('[data-wb-claim-acct]').click()");
          await until(() => stateRef.claimBodies.length > 0, '按账号领取请求');
          assert.equal(stateRef.claimBodies[0].account, 'wb-ext-1', '领取请求应携带子账号');
          assert.equal(stateRef.claimBodies[0].engine, 'workbuddy', '领取请求应携带国内逻辑引擎');
          await until(() => evaluate("!document.querySelector('[data-wb-claim-acct]')?.disabled"), '领取按钮恢复');
          // 签到条已下沉到子账号详情区，先展开 wb-ext-1 再点击自动领开关，完成真机闭环验证。
          await evaluate("document.querySelector('[data-acct-toggle=\"workbuddy:wb-ext-1\"]')?.click()");
          await until(() => evaluate("(() => { const d=document.querySelector('[data-acct-card=\"workbuddy:wb-ext-1\"] .multi-acct-detail'); return Boolean(d) && !d.hidden && d.offsetHeight > 0; })()"), 'wb-ext-1 详情面板展开可见');
          await evaluate("document.querySelector('[data-wb-toggle][data-wb-acct=\"wb-ext-1\"]').click()");
          await until(() => stateRef.toggleBodies.length > 0, '按账号自动领切换请求');
          assert.equal(stateRef.toggleBodies[0].account, 'wb-ext-1', '切换请求应携带子账号');
          assert.equal(stateRef.toggleBodies[0].engine, 'workbuddy', '切换请求应携带国内逻辑引擎');
          await until(() => evaluate("!document.querySelector('[data-wb-toggle][data-wb-acct=\"wb-ext-1\"]')?.disabled"), '切换按钮恢复');

          // 后端返回 ok:false 与 message 时，领取和切换均应显示后端原因。
          stateRef.claimFailure = true;
          await evaluate("document.querySelector('[data-wb-claim-acct]').click()");
          await until(() => evaluate("!document.querySelector('#uxToast').hidden && document.querySelector('#uxToast').textContent === '领取失败：该账号暂不支持签到'"), '领取失败原因提示');
          stateRef.toggleFailure = true;
          await evaluate("document.querySelector('[data-wb-toggle][data-wb-acct=\"wb-ext-1\"]').click()");
          await until(() => evaluate("!document.querySelector('#uxToast').hidden && document.querySelector('#uxToast').textContent === '自动领设置失败：账号状态异常'"), '自动领失败原因提示');

          // 切换到无签到数据的国际站主账号后，主卡片不得残留签到条或风控提示。
          stateRef.acctCards[0] = { ...stateRef.acctCards[0], site: 'International', plan: '国际站 · Pro', checkin: null };
          await until(() => evaluate("Boolean(document.querySelector('#refreshUsageBtn')) && !document.querySelector('#refreshUsageBtn').disabled"), '用量刷新按钮可用');
          await evaluate("document.querySelector('#refreshUsageBtn').click()");
          await until(() => evaluate("document.querySelector('.quota-card')?.textContent.includes('国际站 · Pro') && !document.querySelector('.quota-card > .wb-checkin-bar')"), '国际站主卡片刷新');
          assert.equal(await evaluate("document.querySelectorAll('.quota-card > .wb-checkin-bar').length"), 0, '国际站主卡片不应渲染签到条');
          assert.equal(await evaluate("document.querySelector('.quota-card')?.textContent.includes('风控保护')"), false, '国际站主卡片不应渲染风控提示');
          await evaluate("document.querySelector('#sheetCloseBtn')?.click()");
        }

        const domUncaught = await evaluate('window.__uncaughtErrors || []');
        assert.deepEqual(pageErrors, [], `[${label}] 捕获运行时异常：${pageErrors.join('; ')}`);
        assert.deepEqual(domUncaught, [], `[${label}] 捕获未处理异常：${domUncaught.join('; ')}`);
        console.log(`${label}：列表高 ${layout.height}px，搜索框 ${layout.font}px，零溢出，零异常`);
      } catch (error) {
        throw new Error(`${label}：${error.message}`, { cause: error });
      } finally {
        if (sessionId) sessionListeners.delete(sessionId);
        await dev('Target.disposeBrowserContext', { browserContextId });
      }
    }
    cdp.close();
    browser.kill();
    await exited;
    console.log(`选模浮层与 WorkBuddy 多账号签到 ${viewports.length}/${viewports.length} 视口真机验收通过`);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function main() {
  runStaticContracts();
  console.log('选模筛选与签到静态契约通过');
  if (!fsSync.existsSync(bin)) {
    console.log(`未检测到 ${bin}，已完成静态契约并正常退出`);
    return;
  }
  await runBrowserMatrix();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
