'use strict';
// 多账号用量与配额：静态/VM 契约 + /tmp/chromium 六视口双主题真机验收（全中文输出）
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
const MIME = { '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };

// ── 共用测试账号数据 ──────────────────────────────────────────────────────────
const ck = (o = {}) => ({ auto_enabled: true, today_checked_in: true, daily_credit: 100, streak_days: 3, next_run_label: '今日 14:20', paused_reason: '', last_message: '', ...o });
const win = (label, kind, used) => ({ window: kind, label, used_pct: used });
const AGY_WINS = (a, b, c, d) => [win('Gemini · 5h', '5h', a), win('Gemini · weekly', 'weekly', b), win('Claude · 5h', '5h', c), win('Claude · weekly', 'weekly', d)];
const resetInHours = h => new Date(Date.now() + h * 3600 * 1000).toISOString();
const DROID_WINS = [
  {...win('Standard · 5 小时窗口', '5h', 0), reset_at_iso: resetInHours(2)},
  {...win('Standard · 7 天周限额', 'weekly', 0), reset_at_iso: resetInHours(48)},
  {...win('Standard · 月度限额', 'monthly', 7), reset_at_iso: resetInHours(120)},
  {...win('Core · 5 小时窗口', '5h', 0), reset_at_iso: resetInHours(3)},
  {...win('Core · 7 天周限额', 'weekly', 0), reset_at_iso: resetInHours(60)},
  {...win('Core · 月度限额', 'monthly', 0), reset_at_iso: resetInHours(144)},
];
const CODEX_WINS = [
  {...win('5 小时窗口', '5h', 5), reset_at_iso: resetInHours(2)},
  {...win('周限额', 'weekly', 12), reset_at_iso: resetInHours(48)},
];
const AGY = [
  { account_id: 'agy-main', account_label: 'Gemini 主号', is_active: true, logged_in: true, plan: 'Ultra', account: 'main@gmail.com', windows: AGY_WINS(42, 71, 24, 88),
    forecasts: [{ window: '5h', label: 'Gemini · 5 小时', est_limit_tokens: 1800000, est_remaining_tokens: 1044000 }, { window: 'weekly', label: 'Gemini · 周额度', est_limit_tokens: 24000000, est_remaining_tokens: 6960000 }] },
  { account_id: 'agy-heavy', account_label: 'Gemini 高占用号', is_active: false, logged_in: true, plan: 'Pro', account: 'heavy@gmail.com', windows: AGY_WINS(93, 96, 90, 99) },
  { account_id: 'agy-broken', account_label: 'Gemini 异常号', is_active: false, logged_in: true, plan: 'Pro', account: 'broken@gmail.com', windows: [], error: '额度查询超时' },
  { account_id: 'agy-idle', account_label: 'Gemini 备用号', is_active: false, logged_in: true, plan: 'Pro', account: 'idle@gmail.com', windows: AGY_WINS(12, 18, 25, 30) },
];
const WB_NAMES = ['中国站主号', '中国站小号', '中国站风控号', '中国站备用号', '中国站五号', '国际站 Pro 主号', '国际站团队号'];
const WB_IDS = ['wb-cn-1', 'wb-cn-2', 'wb-cn-3', 'wb-cn-4', 'wb-cn-5', 'wb-intl-1', 'wb-intl-2'];
const WB_CREDITS = [1200, 800, 300, 450, 260, 3000, 2600], WB_CAPS = [5000, 2000, 1000, 1000, 1000, 9000, 9000];
const WB = WB_NAMES.map((name, i) => ({
  account_id: WB_IDS[i], account_label: name, is_active: i === 5, logged_in: true, windows: [], display_mode: 'credits',
  plan: i < 5 ? '中国站' : '国际站 · Pro', site: i < 5 ? 'China' : 'International', account: `wb${i + 1}@example.com`,
  credits_total: WB_CREDITS[i], credits_capacity: WB_CAPS[i], credits_used_pct: Math.round((WB_CAPS[i] - WB_CREDITS[i]) / WB_CAPS[i] * 100),
  checkin: i < 5 ? ck({ today_checked_in: i === 0 || i === 3 || i === 4, auto_enabled: i !== 1, paused_reason: i === 2 ? '接口返回风控限制 (11140)' : '' }) : null,
}));
// 真机验收：首号与活跃号各带一笔未来有效积分到期，紧凑行应渲染到期胶囊。
WB[0].credit_expiries = [{ remain: 200, expires_at_iso: new Date(Date.now() + 120 * 3600 * 1000).toISOString() }];
WB[5].credit_expiries = [{ remain: 360, expires_at_iso: new Date(Date.now() + 480 * 3600 * 1000).toISOString() }];

// 通用积分制引擎（非 WorkBuddy）到期明细样例：48 小时内与 5 天内各一笔。
const isoInHours = h => new Date(Date.now() + h * 3600 * 1000).toISOString();
const QODER = [
  { account_id: 'qoder-48h', account_label: 'Qoder 48 小时号', is_active: true, logged_in: true, display_mode: 'credits', plan: 'Pro', account: 'q1@example.com', credits_total: 900, credits_capacity: 1000, credits_used_pct: 10, windows: [], credit_expiries: [{ remain: 120, expires_at_iso: isoInHours(48) }] },
  { account_id: 'qoder-5d', account_label: 'Qoder 5 天号', is_active: false, logged_in: true, display_mode: 'credits', plan: 'Pro', account: 'q2@example.com', credits_total: 620, credits_capacity: 1000, credits_used_pct: 38, windows: [], credit_expiries: [{ remain: 300, expires_at_iso: isoInHours(120) }] },
  { account_id: 'qoder-30d', account_label: 'Qoder 30 天号', is_active: false, logged_in: true, display_mode: 'credits', plan: 'Pro', account: 'q3@example.com', credits_total: 480, credits_capacity: 1000, credits_used_pct: 52, windows: [], nearest_expire_at_iso: isoInHours(720) },
];

// ── 第一部分：静态契约 + VM 运行态断言 ────────────────────────────────────────
function runStaticAndVm() {
  // 直接校验最新源码分片，避免依赖尚未统一构建的 static/app.js。
  const sourceModules = ['00_state_markdown.js', '10_shell_threads.js', '20_messages_modes.js', '30_usage_analytics.js', '40_settings_history.js'];
  const appSrc = sourceModules.map(name => fsSync.readFileSync(path.join(staticRoot, 'src', name), 'utf8')).join('');
  const cssSrc = fsSync.readFileSync(path.join(staticRoot, 'app.css'), 'utf8');
  for (const key of ['wb-multi-summary', 'multi-acct-grid', 'multi-acct-toggle', 'multi-acct-detail', 'multi-acct-more-btn', 'data-acct-expand-all', 'data-acct-show-more', 'data-wb-claim-acct', 'data-usage-switch-acct', 'multi-acct-issue-dot', 'prefer_expiring_credits', 'credit-expiry-row', 'quota-win-group', 'quota-win-grid', 'usage-cooldown-banner', 'usage-unauth-group', 'usage-unified-overview']) {
    assert.ok(appSrc.includes(key), `app.js 缺少 ${key} 契约`);
  }
  for (const re of [/\.wb-multi-summary\s*\{/, /\.multi-acct-grid\s*\{/, /\.multi-acct-grid\.is-cols-3\s*\{/, /\.multi-acct-grid\.is-cols-2\s*\{/, /\.multi-acct-inner\.is-expanded\s*\{/, /\.multi-acct-details\s*\{/, /\.multi-acct-details > \.multi-acct-detail\s*\{/, /\.quota-win-group\s*\{/, /\.quota-win-grid\s*\{/, /\.multi-acct-toggle\s*\{/, /\.multi-acct-detail\s*\{/, /\.multi-acct-detail\[hidden\]\s*\{[^}]*display:\s*none\s*!important/, /\.multi-acct-more-btn\s*\{/, /\.multi-acct-issue-dot\s*\{/, /\.usage-cooldown-banner\s*\{/, /\.usage-unauth-group\s*\{/, /\.usage-unified-overview\s*\{/]) {
    assert.match(cssSrc, re, 'app.css 缺少样式契约 ' + re);
  }
  assert.match(appSrc, /function selectMultiAccountVisibility\s*\(/, '缺少多账号默认折叠可见性选择');
  assert.match(appSrc, /function isPriorityMultiAccount\s*\(/, '缺少多账号优先级账号判定');

  // VM 沙箱：注入最小 DOM，直接渲染主卡
  const node = () => ({ hidden: true, style: {}, innerHTML: '', classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, removeAttribute() {}, querySelector: () => null, querySelectorAll: () => [], focus() {} });
  const nodes = Object.fromEntries(['sheetOverlay', 'sheetPanel', 'sheetBody', 'sheetTitle'].map(k => [k, node()]));
  const ctx = {
    navigator: {}, innerWidth: 920, innerHeight: 720, requestAnimationFrame() {},
    window: { addEventListener() {}, innerWidth: 920, innerHeight: 720 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { documentElement: { dataset: { theme: 'light' }, setAttribute() {} }, getElementById: k => nodes[k], querySelector: () => null, addEventListener() {} },
  };
  vm.runInNewContext("(() => {\n  'use strict';\n" + appSrc + "\n  Object.assign(globalThis,{state,renderQuotaCard,renderMultiAccountQuotaSublist,escapeHtml,renderUsageSheetContent});\n})();", ctx);
  ctx.state.usageCache = null;
  ctx.state.accountQuotas = {};
  ctx.state.usageCache = {
    analytics: {days: 7, totals: {}, daily: [], by_model: []}, quotas: [
      {...AGY[0], engine: 'agy'},
      {engine: 'kimi', name: 'Kimi', logged_in: false, windows: [], history_threads: 2},
    ], custom_providers: [], gateways: [],
    active_cooldowns: [
      {engine: 'agy', model: 'gemini-pro', account_id: 'agy-main', remaining_sec: 120, until_cn: '12:00', reason: '429'},
      {engine: 'agy', model: 'gemini-pro', account_id: 'agy-heavy', remaining_sec: 300, until_cn: '12:05', reason: '429'},
      {engine: 'workbuddy', model: 'deepseek', account_id: 'wb-cn-1', remaining_sec: 60, until_cn: '11:50', reason: '429'},
    ],
  };
  const groupOf = (engine, list) => ({ active: list.find(a => a.is_active)?.account_id || 'default', items: list.map(a => ({ id: a.account_id, name: a.account_label })) });

  // 单账号窗口：默认折叠为紧凑瓦片，完整进度条只出现在隐藏详情中。
  ctx.state.engineAccounts = { workbuddy: groupOf('workbuddy', [WB[0]]), agy: groupOf('agy', [AGY[0]]) };
  const singleWb = ctx.renderQuotaCard({ engine: 'workbuddy', is_custom: false, display_mode: 'credits', logged_in: true, plan: '中国站', account_count: 1, accounts_quotas: [WB[0]], credits_total: 1200, credits_capacity: 5000, windows: [], checkin: WB[0].checkin });
  assert.match(singleWb, /wb-credits-hero/, '单账号 WorkBuddy 应保留积分主卡');
  assert.match(singleWb, />1200</, '单账号 WorkBuddy 应展示剩余积分');
  assert.ok(!singleWb.includes('wb-multi-summary') && !singleWb.includes('multi-acct-item'), '单账号 WorkBuddy 不应生成多账号结构');
  const singleAgy = ctx.renderQuotaCard({ engine: 'agy', is_custom: false, logged_in: true, plan: 'Ultra', account_count: 1, windows: AGY[0].windows, accounts_quotas: [AGY[0]] });
  assert.match(singleAgy, /data-compact-window-groups="agy"/, '单账号 AGY 应使用紧凑窗口瓦片');
  assert.match(singleAgy, /multi-acct-grid is-cols-2/, '单账号 AGY 两个分组应使用两列瓦片');
  assert.equal((singleAgy.match(/multi-acct-item"/g) || []).length, 2, '单账号 AGY 应生成 Gemini/Claude 两枚瓦片');
  assert.equal((singleAgy.match(/class="multi-acct-detail"[^>]* hidden>/g) || []).length, 2, '单账号 AGY 分组详情默认隐藏');
  for (const pill of ['Gemini', 'Claude', '5h', '周']) assert.ok(singleAgy.includes(`>${pill}<`), `单账号瓦片缺少 ${pill}`);
  assert.equal((singleAgy.match(/quota-win-list is-grid/g) || []).length, 2, '隐藏详情应为每组保留独立窗口网格');
  assert.equal((singleAgy.match(/quota-win-grid"/g) || []).length, 0, '组内窗口不再重复嵌套分组网格');
  assert.match(singleAgy, />余 58%</, '隐藏详情保留剩余百分比');
  assert.equal((singleAgy.match(/quota-bar-fill/g) || []).length, 4, '单账号 AGY 隐藏详情应含 4 条额度条');

  const droid = ctx.renderQuotaCard({ engine: 'factory_droid', is_custom: false, logged_in: true, account_count: 1, windows: DROID_WINS });
  assert.match(droid, /data-compact-window-groups="factory_droid"/, 'Factory Droid 应使用紧凑窗口瓦片');
  assert.equal((droid.match(/multi-acct-item"/g) || []).length, 2, 'Factory Droid 六窗口应压缩为 Standard/Core 两枚瓦片');
  assert.equal((droid.match(/class="multi-acct-detail"[^>]* hidden>/g) || []).length, 2, 'Factory Droid 两组详情默认隐藏');
  assert.equal((droid.match(/>Std 5h</g) || []).length, 0, '分组瓦片内应去掉分组前缀');
  assert.equal((droid.match(/>5h</g) || []).length, 2, 'Factory Droid 两组各显示一条 5h 胶囊');
  assert.equal((droid.match(/>周</g) || []).length, 2, 'Factory Droid 两组各显示一条周胶囊');
  assert.equal((droid.match(/>月</g) || []).length, 2, 'Factory Droid 两组各显示一条月胶囊');
  assert.match(droid, />93%</, 'Standard 月度胶囊应显示剩余 93%');
  assert.equal((droid.match(/quota-bar-fill/g) || []).length, 6, 'Factory Droid 隐藏详情保留六条完整进度条');
  assert.match(droid, /后重置/, 'Factory Droid 隐藏详情保留刷新时间');

  const codex = ctx.renderQuotaCard({ engine: 'codex', is_custom: false, logged_in: true, account_count: 1, windows: CODEX_WINS });
  assert.match(codex, /multi-acct-grid is-cols-1/, '非分组单账号窗口应使用单列紧凑瓦片');
  assert.match(codex, />实时额度</, '非分组瓦片标题应为实时额度');
  assert.equal((codex.match(/multi-acct-item"/g) || []).length, 1, 'Codex 两窗口应压缩为一枚瓦片');
  assert.equal((codex.match(/class="multi-acct-detail"[^>]* hidden>/g) || []).length, 1, 'Codex 详情默认隐藏');
  assert.match(codex, />5h</, 'Codex 瓦片显示 5h 胶囊');
  assert.match(codex, />周</, 'Codex 瓦片显示周胶囊');
  assert.equal((codex.match(/quota-bar-fill/g) || []).length, 2, 'Codex 隐藏详情保留两条进度条');
  assert.ok(ctx.renderQuotaCard({ engine: 'codex', logged_in: false, windows: [] }).indexOf('data-compact-window-groups') < 0, '空窗口不应渲染空壳');

  // 7 账号 WorkBuddy：主卡去重 + 汇总 + 默认仅保留当前与待签/异常账号
  ctx.state.engineAccounts = { workbuddy: groupOf('workbuddy', WB), agy: groupOf('agy', AGY) };
  const wb = ctx.renderQuotaCard({ engine: 'workbuddy', is_custom: false, display_mode: 'credits', logged_in: true, account_count: 7, accounts_quotas: WB, credits_total: 8610, credits_capacity: 28000, windows: [], checkin: WB[0].checkin });
  assert.ok(!wb.includes('wb-credits-hero'), '多账号主卡不应重复渲染积分大数字');
  assert.ok(!wb.includes('class="wb-checkin-bar"'), '多账号主卡不应重复渲染签到条');
  assert.match(wb, /class="wb-multi-summary(?:\s[^"]*)?"/, '多账号主卡应渲染汇总条');
  assert.match(wb, /8,610/, '汇总应展示总可用积分 8,610');
  assert.match(wb, /7 号合计可用/, '汇总应说明合计口径');
  assert.match(wb, /今日 2 个待签/, '国内多账号汇总待签到数应为 2');
  assert.match(wb, /总额 28,000 · 7\/7 已登录/, '汇总应展示总额与登录数');
  const wbItems = wb.split('<div class="multi-acct-item">').slice(1);
  assert.equal(wbItems.length, 3, '折叠态仅应渲染当前活跃与待签到账号');
  assert.match(wbItems[0], /中国站小号/, '待签到账号应默认可见');
  assert.match(wbItems[1], /中国站风控号/, '风控/待签到账号应默认可见');
  assert.match(wbItems[2], /国际站 Pro 主号/, '当前活跃账号应保留在默认可见范围');
  assert.match(wbItems[2], /当前使用/, '活跃账号应带当前使用标记');
  assert.ok(!wb.includes('国际站团队号'), '正常非当前账号应收进展开其余');
  assert.ok(!wb.includes('中国站主号'), '正常满血非当前账号应收进展开其余');
  assert.equal((wb.match(/class="multi-acct-detail"[^>]* hidden>/g) || []).length, 3, '折叠态 3 个详情应全部隐藏');
  assert.match(wb, /class="multi-acct-grid is-cols-3"/, '积分制多账号应使用三列网格');
  assert.match(wb, /multi-acct-more-btn[^>]*data-acct-show-more="workbuddy"/, '折叠态应提供展开更多按钮');
  assert.match(wb, /展开其余 4 个账号（共 7 个） ▾/, '更多按钮文案应为展开其余 4 个账号');

  // 国际站独立逻辑引擎：主卡与多账号子卡均可签到，免费模型额度与签到并存。
  const intlAccounts = [
    {account_id: 'intl-main', account_label: '国际站主号', is_active: true, logged_in: true, site: 'International', plan: '国际站 · Pro', account: 'intl-main@example.com', windows: [], display_mode: 'credits', credits_total: 300, checkin: ck({today_checked_in: false, daily_credit: 25, cumulative_days: 6, milestones: [{days: 7, type: 'monthly', credit: 50, claimed: false}, {days: 14, type: 'monthly', credit: 100, claimed: false}]})},
    {account_id: 'intl-free', account_label: '国际站免费号', is_active: false, logged_in: true, site: 'International', plan: '国际站 · Free', account: 'intl-free@example.com', windows: [], display_mode: 'free_quota', checkin: ck({today_checked_in: true, daily_credit: 25, cumulative_days: 7, bonus_credit: 50, milestones: [{days: 7, type: 'monthly', credit: 50, claimed: true}, {days: 14, type: 'monthly', credit: 100, claimed: false}]})},
    {account_id: 'intl-off', account_label: '国际站停用号', is_active: false, logged_in: true, site: 'International', plan: '国际站 · Free', account: 'intl-off@example.com', windows: [], display_mode: 'free_quota', checkin: ck({active: false, daily_credit: 25})},
  ];
  ctx.state.engineAccounts = {...ctx.state.engineAccounts, workbuddy_intl: groupOf('workbuddy_intl', intlAccounts)};
  const intlWb = ctx.renderQuotaCard({engine: 'workbuddy_intl', is_custom: false, display_mode: 'free_quota', logged_in: true, plan: '国际站', account_count: 3, accounts_quotas: intlAccounts, checkin: intlAccounts[0].checkin});
  assert.ok(!intlWb.includes('quota-card > wb-checkin-bar'), '国际站多账号主卡不重复渲染签到条');
  assert.equal((intlWb.match(/class="wb-checkin-bar/g) || []).length, 2, '国际站有效签到子卡应渲染两条签到条');
  assert.match(intlWb, /data-wb-claim-acct="intl-main"[^>]*title="立即领取今日积分"[^>]*>\+25</, '国际站子卡应展示 +25 紧凑领取按钮与悬浮说明');
  assert.match(intlWb, /data-wb-claim-acct="intl-main" data-wb-engine="workbuddy_intl"/, '国际站领取按钮应透传逻辑引擎');
  assert.match(intlWb, /data-wb-toggle="0" data-wb-acct="intl-main" data-wb-engine="workbuddy_intl"/, '国际站开关按钮应透传逻辑引擎');
  assert.match(intlWb, /本月累计 6 天 · 再签 1 天 \+50/, '国际站子卡应展示月累计与下一档奖励');
  assert.match(intlWb, /今日 \+25 积分已领 \+50加赠/, '国际站已领取子卡应展示加赠');
  assert.match(intlWb, /今日 1 个待签/, '国际站汇总应排除停用签到账号');
  const intlSingleCard = ctx.renderQuotaCard({engine: 'workbuddy_intl', is_custom: false, display_mode: 'free_quota', logged_in: true, plan: '国际站', account_count: 1, accounts_quotas: [intlAccounts[0]], checkin: intlAccounts[0].checkin});
  assert.equal((intlSingleCard.match(/class="wb-checkin-bar/g) || []).length, 1, '国际站单账号主卡应渲染签到条');
  for (const checkin of [null, ck({active: false, daily_credit: 25})]) {
    const card = ctx.renderQuotaCard({engine: 'workbuddy_intl', is_custom: false, display_mode: 'free_quota', logged_in: true, plan: '国际站', account_count: 1, checkin});
    assert.ok(!card.includes('wb-checkin-bar'), '国际站无有效签到数据时主卡不渲染签到条');
  }

  // 4 账号 AGY：主卡去重 + 紧凑胶囊 + 空异常点 + 中文详情
  const agy = ctx.renderQuotaCard({ engine: 'agy', is_custom: false, logged_in: true, plan: 'Ultra', account_count: 4, windows: [], accounts_quotas: AGY });
  assert.ok(!agy.slice(0, agy.indexOf('multi-acct-quotas')).includes('quota-win-list'), 'AGY 多账号主卡不应重复画顶部大进度条');
  assert.equal((agy.match(/multi-acct-issue-dot/g) || []).length, 1, '应只给异常账号渲染一个提示点');
  assert.match(agy, /<span class="multi-acct-issue-dot"[^>]*><\/span>/, '异常提示点内容必须为空字符串');
  assert.match(agy, /class="multi-acct-grid is-cols-2"/, '窗口制多账号应使用两列网格');
  assert.ok(!agy.includes('multi-acct-head'), '多账号不再渲染孤立卡头刷新空行');
  const agyItems = agy.split('<div class="multi-acct-item">').slice(1);
  assert.equal(agyItems.length, 2, 'AGY 默认仅展示当前活跃与异常账号');
  assert.match(agyItems[0], /Gemini 主号/, 'AGY 当前活跃账号应默认可见');
  assert.match(agyItems[1], /Gemini 异常号/, 'AGY 异常账号应默认可见');
  assert.ok(!agy.includes('Gemini 高占用号') && !agy.includes('Gemini 备用号'), 'AGY 正常非当前账号应折叠');
  assert.match(agy, /展开其余 2 个账号（共 4 个）/, 'AGY 折叠按钮应提示其余账号数量');
  for (const pill of ['Gem 5h', 'Gem 周', 'Cld 5h', 'Cld 周']) assert.ok(agyItems[0].includes(`>${pill}<`), `首行缺少紧凑胶囊 ${pill}`);
  assert.match(agy, /· 5 小时/, '详情应使用中文 5 小时标签');
  assert.match(agy, /· 周额度/, '详情应使用中文周额度标签');
  assert.match(agy, /上限 ≈ 1\.80M/, '详情应包含预测上限');
  assert.match(agy, /余 1\.04M/, '详情应包含预测余量');
  const firstDetailStart = agy.indexOf('class="multi-acct-detail"');
  const nextDetailStart = agy.indexOf('class="multi-acct-detail"', firstDetailStart + 1);
  const firstDetail = agy.slice(firstDetailStart, nextDetailStart === -1 ? agy.length : nextDetailStart);
  assert.equal((firstDetail.match(/quota-bar-fill/g) || []).length, 4, '首个账号详情应含 4 条中文进度条');

  // 通用积分制引擎（qoder）：复用积分卡与多账号汇总，到期明细收纳进账号折叠详情
  ctx.state.engineAccounts = { workbuddy: groupOf('workbuddy', WB), agy: groupOf('agy', AGY), qoder: groupOf('qoder', QODER) };
  const qoder = ctx.renderQuotaCard({ engine: 'qoder', is_custom: false, display_mode: 'credits', logged_in: true, plan: 'Pro', account_count: QODER.length, credits_total: 2000, credits_capacity: 3000, windows: [], accounts_quotas: QODER });
  assert.match(qoder, /data-multi-acct-engine="qoder"/, '通用积分制引擎应渲染多账号列表');
  assert.match(qoder, /class="wb-multi-summary(?:\s[^"]*)?"/, '通用积分制多账号应复用汇总条');
  assert.match(qoder, /data-pty-usage="qoder"/, '通用积分制卡应使用当前引擎打开终端');
  assert.ok(!qoder.includes('data-pty-usage="workbuddy"'), '通用积分制卡不应硬编码 workbuddy');
  const qoderItems = qoder.split('<div class="multi-acct-item">').slice(1);
  const qoderDetails = qoder.split('<div class="multi-acct-detail"').slice(1);
  assert.equal(qoderItems.length, 1, 'qoder 默认仅展示当前活跃账号');
  assert.equal(qoderDetails.length, 1, 'qoder 默认仅渲染当前活跃账号详情');
  assert.match(qoder, /全部账号（3）/, 'qoder 正常非当前账号应折叠');
  assert.ok(!qoder.includes('multi-acct-expiry-pill'), '精简后紧凑行不再渲染到期胶囊');
  assert.match(qoderDetails[0], /[^>]* hidden>/, 'qoder 详情默认应折叠隐藏');
  assert.match(qoderDetails[0], /class="credit-expiries"/, '48 小时内到期应在折叠详情中渲染到期明细');
  assert.match(qoderDetails[0], /最近到期 · 120 积分/, '48 小时内到期应显示 120 积分');
  ctx.state.usageShowAllAccts.qoder = true;
  const qoderAll = ctx.renderQuotaCard({ engine: 'qoder', is_custom: false, display_mode: 'credits', logged_in: true, plan: 'Pro', account_count: QODER.length, credits_total: 2000, credits_capacity: 3000, windows: [], accounts_quotas: QODER });
  ctx.state.usageShowAllAccts.qoder = false;
  const qoderAllDetails = qoderAll.split('<div class="multi-acct-detail"').slice(1);
  assert.equal(qoderAllDetails.length, 3, '展开全部后 qoder 三个账号应各自渲染独立详情');
  assert.match(qoderAllDetails[1], /class="credit-expiries"/, '5 天内到期应在折叠详情中渲染到期明细');
  assert.match(qoderAllDetails[1], /最近到期 · 300 积分/, '5 天内到期应显示 300 积分');
  assert.ok(!qoderAllDetails[2].includes('class="credit-expiries"'), '无 credit_expiries 的账号不应伪造到期明细');

  // 429 预警按钮常驻顶部汇总栏；未登录历史引擎归回底部未登录折叠区。
  const cooldownSheet = ctx.renderUsageSheetContent();
  const alert = cooldownSheet.match(/<button[^>]*class="usage-status-pill is-err"[^>]*data-usage-alert-jump="([^"]+)"[^>]*>([^<]+)<\/button>/);
  assert.ok(alert, '存在 429 冷却时顶部汇总栏应渲染 429 预警按钮');
  assert.match(alert[2], /429/, '预警按钮应标注 429 限流');
  assert.equal(alert[1], 'workbuddy:wb-cn-1', '预警按钮应可跳转到最早恢复的限流账号');
  const officialAt = cooldownSheet.indexOf('data-engine="agy"'), unauthAt = cooldownSheet.indexOf('<details class="usage-unauth-nav">');
  assert.ok(officialAt >= 0 && unauthAt > officialAt, '未登录服务应位于官方账号之后');
  const unauth = cooldownSheet.slice(unauthAt);
  assert.match(unauth, /Kimi/, '历史对话未登录 Kimi 应归入未登录服务');
  assert.ok(!cooldownSheet.slice(officialAt, unauthAt).includes('Kimi'), '未登录 Kimi 不应进入官方账号主区');
}

// ── 第二部分：/tmp/chromium 六视口双主题真机验收 ──────────────────────────────
async function until(probe, label, timeout = 6000) {
  for (const end = performance.now() + timeout; performance.now() < end;) {
    const found = await probe();
    if (found) return found;
    await wait(40);
  }
  throw new Error('等待超时：' + label);
}
const frame = (opcode, payload) => Buffer.concat([Buffer.from(payload.length < 126 ? [128 | opcode, payload.length] : [128 | opcode, 126, payload.length >> 8, payload.length & 255]), payload]);
const sendWs = (socket, msg) => socket.write(frame(1, Buffer.from(JSON.stringify(msg))));
const readJson = req => new Promise(resolve => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve({}); } });
});

function createFixture() {
  return {
    usageHits: 0, claimBodies: [], switchBodies: [], toggleBodies: [],
    agy: AGY.map(a => ({ ...a, windows: a.windows.map(w => ({ ...w })), forecasts: (a.forecasts || []).map(f => ({ ...f })) })),
    droid: DROID_WINS.map(w => ({ ...w })),
    codex: CODEX_WINS.map(w => ({ ...w })),
    wb: WB.map(a => ({ ...a, checkin: a.checkin ? { ...a.checkin } : null })),
  };
}

async function runBrowserMatrix() {
  let stateRef = createFixture(), browser, cdp, browserError;
  let pageErrors = [];
  const sockets = new Set();
  const groups = () => ({
    workbuddy: { active: stateRef.wb.find(a => a.is_active)?.account_id || 'default', items: stateRef.wb.map(a => ({ id: a.account_id, name: a.account_label })) },
    agy: { active: stateRef.agy.find(a => a.is_active)?.account_id || 'default', items: stateRef.agy.map(a => ({ id: a.account_id, name: a.account_label })) },
    factory_droid: { active: 'droid-main', items: [{ id: 'droid-main', name: 'Factory Droid 主账号' }] },
    codex: { active: 'codex-main', items: [{ id: 'codex-main', name: 'Codex 主账号' }] },
  });
  const engines = () => [
    { id: 'workbuddy', name: 'WorkBuddy', site: 'China', logged_in: true, installed: true, default_model: 'wb-model', preset_models: [{ id: 'wb-model', label: 'WorkBuddy 模型' }], efforts: [''] },
    { id: 'agy', name: 'AGY', logged_in: true, installed: true, default_model: 'gemini-pro', preset_models: [{ id: 'gemini-pro', label: 'Gemini Pro' }], efforts: [''] },
    { id: 'factory_droid', name: 'Factory Droid', logged_in: true, installed: true, default_model: 'droid-model', preset_models: [{ id: 'droid-model', label: 'Factory Droid 模型' }], efforts: [''] },
    { id: 'codex', name: 'Codex', logged_in: true, installed: true, default_model: 'codex-model', preset_models: [{ id: 'codex-model', label: 'Codex 模型' }], efforts: [''] },
  ];
  const quotas = () => [
    { engine: 'agy', name: 'AGY', installed: true, logged_in: true, plan: 'Ultra', account_count: 4, windows: [], accounts_quotas: stateRef.agy },
    { engine: 'factory_droid', name: 'Factory Droid', installed: true, logged_in: true, plan: 'Pro', account_count: 1, account: 'droid@example.com', windows: stateRef.droid },
    { engine: 'codex', name: 'Codex', installed: true, logged_in: true, plan: 'Pro', account_count: 1, account: 'codex@example.com', windows: stateRef.codex },
    { engine: 'workbuddy', name: 'WorkBuddy', installed: true, logged_in: true, display_mode: 'credits', plan: '中国站', account: 'main@example.com', account_count: 7, credits_total: 8610, credits_capacity: 28000, credits_used: 19390, credits_used_pct: 69, windows: [], accounts_quotas: stateRef.wb, checkin: stateRef.wb[0].checkin },
  ];

  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    if (p === '/api/bootstrap') return json({
      threads: [], thread_history_enabled: true, workspaces: [{ path: '/data/apps/tail-ai-hub/workspaces/default', name: '默认工作区' }],
      engines: engines(), engine_accounts: groups(), default_account_meta: {},
      exits: [{ id: 'home_att', name: '美国 AT&T 家宽', short_name: 'AT&T 家宽', active: true, ok: true }], context_windows: {}, ui_prefs: {},
    });
    if (p === '/api/auth/status') return json({ ok: true, enabled: false, unlocked: true, has_password: false });
    if (p === '/api/usage/summary') {
      stateRef.usageHits += 1;
      return json({ analytics: { days: 7, totals: { tokens: 0, cost_usd: 0, messages: 0, threads: 0, today_tokens: 0, cache_hit_pct: 0, turns: 0 }, daily: [], by_engine: [], by_model: [] }, quotas: quotas(), custom_providers: [], gateways: [], exit_traffic: [] });
    }
    if (p === '/api/usage/agy-query') return json({ ok: true, queried_model: '', quota: quotas()[0] });
    if (p === '/api/engine-accounts/workbuddy/switch' && req.method === 'POST') {
      const body = await readJson(req);
      stateRef.switchBodies.push(body);
      stateRef.wb.forEach(a => { a.is_active = a.account_id === body.account; });
      return json({ ok: true, ...groups().workbuddy });
    }
    if (p === '/api/workbuddy/checkin/claim' && req.method === 'POST') {
      const body = await readJson(req);
      stateRef.claimBodies.push(body);
      const acct = stateRef.wb.find(a => a.account_id === body.account);
      if (acct?.checkin) acct.checkin.today_checked_in = true;
      return json({ ok: true, credit: 100, checkin: acct?.checkin });
    }
    if (p === '/api/workbuddy/checkin/toggle' && req.method === 'POST') {
      stateRef.toggleBodies.push(await readJson(req));
      return json({ ok: true, checkin: stateRef.wb[0].checkin });
    }
    if (p === '/api/engines/refresh' && req.method === 'POST') return json({ engines: engines(), engine_accounts: groups(), ui_prefs: {} });
    if (p === '/api/engine-accounts/workbuddy') return json(groups().workbuddy);
    if (p === '/api/engine-accounts/agy') return json(groups().agy);
    if (p === '/api/usage/quotas/refresh' && req.method === 'POST') {
      const body = await readJson(req);
      const card = quotas().find(q => q.engine === body.engine) || null;
      return json({ ok: Boolean(card), quota: card });
    }
    if (p.startsWith('/api/engine-accounts/') && p.endsWith('/quotas')) {
      const engine = p.split('/')[3];
      const source = engine === 'workbuddy' ? stateRef.wb : (engine === 'agy' ? stateRef.agy : stateRef[engine]);
      return json({ accounts: Array.isArray(source) ? source : (source ? [source] : []), default_account_meta: {} });
    }
    if (p === '/api/ui-prefs') return json({ ui_prefs: {} });
    if (p === '/api/inbox') return json({ items: [] });
    if (p.startsWith('/api/')) return json({ ok: true });
    const asset = p === '/' ? '/index.html' : p.startsWith('/static/') ? p.slice(7) : '';
    if (asset) {
      try {
        const file = path.join(staticRoot, asset);
        return res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }).end(await fs.readFile(file));
      } catch { /* 静态资源缺失时按 404 处理 */ }
    }
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p !== '/ws/events') return socket.destroy();
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => { if ((data[0] & 15) === 8 && !socket.writableEnded) socket.end(frame(8, Buffer.from([1000 >> 8, 1000 & 255]))); });
    sendWs(socket, { type: 'events_snapshot', threads: [], context_windows: {} });
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-multi-compact-'));
  const startedAt = performance.now();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    browser.on('error', error => { browserError = error; });
    const exited = new Promise(resolve => browser.once('close', resolve));
    const [port, wsPath] = await until(async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error('Chromium 提前退出：' + browser.exitCode);
      const value = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => null);
      return value?.trim().split('\n');
    }, 'Chromium 调试端口', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
    await once(cdp, 'open');
    let seq = 0;
    const pending = new Map(), listeners = new Map();
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) pending.get(msg.id)?.(msg);
      else if (msg.sessionId && listeners.has(msg.sessionId)) listeners.get(msg.sessionId)(msg);
    });
    const dev = (method, params = {}, sid) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('调试命令超时：' + method)); }, 10000);
      pending.set(id, response => {
        clearTimeout(timer);
        pending.delete(id);
        if (response.error) reject(new Error(method + ': ' + response.error.message));
        else resolve(response.result);
      });
      cdp.send(JSON.stringify({ id, method, params, sessionId: sid }));
    });

    const origin = `http://127.0.0.1:${server.address().port}`;
    const { browserContextId } = await dev('Target.createBrowserContext');
    const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
    listeners.set(sessionId, evt => {
      if (evt.method === 'Runtime.exceptionThrown') pageErrors.push(evt.params?.exceptionDetails?.exception?.description || evt.params?.exceptionDetails?.text || '未知运行时异常');
    });
    const session = (method, params) => dev(method, params, sessionId);
    const evaluate = async expression => {
      const result = await session('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    await session('Runtime.enable');
    await session('Page.enable');
    await session('Page.addScriptToEvaluateOnNewDocument', {
      source: "window.__uncaughtErrors=[];window.addEventListener('error',e=>window.__uncaughtErrors.push(e.message||String(e)));window.addEventListener('unhandledrejection',e=>window.__uncaughtErrors.push(String(e.reason||e)));try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'done',at:Date.now()}));}catch(_){}",
    });

    const viewports = [[1440, 900, 'light'], [1440, 900, 'dark'], [1024, 768, 'light'], [768, 1024, 'light'], [390, 844, 'light'], [360, 800, 'light']];
    for (const [idx, [width, height, theme]] of viewports.entries()) {
      stateRef = createFixture();
      pageErrors = [];
      const touch = width <= 1024, label = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'}`;
      const mobile = width <= 860;
      try {
        if (idx > 0) await evaluate(`localStorage.setItem('tailai_theme', ${JSON.stringify(theme)}); localStorage.removeItem('tailai:usage:v1')`);
        await session('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: touch ? 2 : 1, mobile: touch });
        await session('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 5 });
        await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
        await session('Page.navigate', { url: origin + '/?vp=' + idx });
        await until(() => evaluate("document.querySelector('#workspaceName')?.textContent === '默认工作区' && document.documentElement.dataset.theme === " + JSON.stringify(theme)), '工作台初始化');
        assert.equal(await evaluate("document.querySelector('#onboardingOverlay')?.hidden === true && !document.body.classList.contains('onboarding-open')"), true, `${label} 首次访问新手引导应跳过`);
        await evaluate("document.querySelector('#topUsageBtn').click()");
        await until(() => evaluate("Boolean(document.querySelector('[data-usage-workbench]'))"), '用量与配额工作台渲染');
        await until(() => evaluate("document.querySelectorAll('.usage-nav-item[data-usage-select^=\"account:\"]').length === 13"), '多账号目录渲染');
        const navState = await evaluate(`(() => {
          const items = [...document.querySelectorAll('.usage-nav-item[data-usage-select^="account:"]')];
          return {
            total: items.length,
            wb: items.filter(el => (el.getAttribute('data-usage-select') || '').startsWith('account:workbuddy:')).length,
            overview: Boolean(document.querySelector('[data-usage-select="overview"]')),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            bodyOverflow: (document.querySelector('#sheetBody')?.scrollWidth || 0) - (document.querySelector('#sheetBody')?.clientWidth || 0),
          };
        })()`);
        assert.equal(navState.total, 13, `${label} 主目录应展示全部 13 个账号`);
        assert.equal(navState.wb, 7, `${label} WorkBuddy 7 个账号应全部进入主目录`);
        assert.equal(navState.overview, true, `${label} 主目录应包含焦点总览入口`);
        assert.ok(navState.overflow <= 0 && navState.bodyOverflow <= 1, `${label} 工作台初始态不应横向溢出`);

        // 点击账号：桌面在右侧详情原地切换，手机滑出底部抽屉。
        await evaluate("document.querySelector('[data-usage-select=\"account:workbuddy:wb-cn-1\"]').click()");
        if (mobile) {
          await until(() => evaluate("document.querySelector('[data-usage-mobile-drawer]')?.classList.contains('is-open')"), '手机端账号抽屉展开');
        }
        await until(() => evaluate(`(() => {
          const host = ${mobile ? "document.querySelector('.usage-mobile-sheet-body')" : "document.querySelector('[data-usage-detail]')"};
          return Boolean(host && host.textContent.includes('中国站主号') && host.textContent.includes('今日消耗'));
        })()`), '账号详情渲染');
        const detailState = await evaluate(`(() => {
          const host = ${mobile ? "document.querySelector('.usage-mobile-sheet-body')" : "document.querySelector('[data-usage-detail]')"};
          return {
            text: host.textContent.replace(/\\s+/g, ' ').trim(),
            title: ${mobile ? "document.querySelector('.usage-mobile-title')?.textContent || ''" : "''"},
            selected: document.querySelector('[data-usage-select="account:workbuddy:wb-cn-1"]')?.classList.contains('is-selected'),
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            bodyOverflow: (document.querySelector('#sheetBody')?.scrollWidth || 0) - (document.querySelector('#sheetBody')?.clientWidth || 0),
          };
        })()`);
        assert.match(detailState.text, /中国站主号/, `${label} 账号详情应展示账号名`);
        assert.match(detailState.text, /今日消耗/, `${label} 账号详情应展示今日消耗卡`);
        assert.match(detailState.text, /1,200/, `${label} 账号详情应展示积分余额`);
        assert.equal(detailState.selected, true, `${label} 选中账号应高亮`);
        if (mobile) assert.match(detailState.title, /中国站主号/, `${label} 手机抽屉标题应含账号名`);
        assert.ok(detailState.overflow <= 0 && detailState.bodyOverflow <= 1, `${label} 账号详情态不应横向溢出`);

        // 刷新用量：请求计数递增且当前选择保持。
        const hits = stateRef.usageHits;
        await evaluate("document.querySelector('#refreshUsageBtn').click()");
        await until(() => stateRef.usageHits > hits, '刷新用量请求');
        await until(() => evaluate("document.querySelector('[data-usage-select=\"account:workbuddy:wb-cn-1\"]')?.classList.contains('is-selected')"), '刷新后保持账号选择');

        // 返回总览：详情区/抽屉回到焦点总览。
        await evaluate("document.querySelector('[data-usage-select=\"overview\"]').click()");
        await until(() => evaluate(`(() => {
          const host = ${mobile ? "document.querySelector('.usage-mobile-sheet-body')" : "document.querySelector('[data-usage-detail]')"};
          return Boolean(host && host.textContent.includes('焦点总览与趋势'));
        })()`), '返回焦点总览');

        const uncaught = await evaluate('window.__uncaughtErrors || []');
        assert.deepEqual(pageErrors, [], `${label} 捕获运行时异常：${pageErrors.join('; ')}`);
        assert.deepEqual(uncaught, [], `${label} 捕获未处理异常：${uncaught.join('; ')}`);
        console.log(`${label}：13 账号目录（WorkBuddy 7）渲染、账号详情/抽屉、刷新保持与返回总览通过，零溢出零异常`);
      } catch (error) {
        throw new Error(`${label}：${error.message}`, { cause: error });
      }
    }
    await dev('Target.disposeBrowserContext', { browserContextId });
    cdp.close();
    browser.kill();
    await exited;
    console.log(`多账号紧凑用量 UI ${viewports.length}/${viewports.length} 视口真机验收通过（耗时 ${((performance.now() - startedAt) / 1000).toFixed(1)}s）`);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const stopped = once(browser, 'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    try {
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error; // 忽略浏览器退出竞态导致的临时目录非空
    }
  }
}

async function main() {
  runStaticAndVm();
  console.log('多账号紧凑卡片静态与 VM 契约通过（单账号原样 / 7 号默认 3 条 / 4 号 AGY 默认 2 条分组胶囊与异常点 / 429 聚合与未登录归位）');
  if (!fsSync.existsSync(bin)) {
    console.log(`未检测到 ${bin}，已完成静态与 VM 契约并正常退出`);
    return;
  }
  await runBrowserMatrix();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
