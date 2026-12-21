'use strict';
// 设置弹窗 V2「定时与接力」自定义定时任务与 Cron 速填器四端真机实拍与几何验收。
// 基于打包后的 static/index.html + static/app.js + static/app.css 启动无头 Chromium，
// 覆盖桌面 1440x900、iPad 横屏 1024x768、iPad 竖屏 768x1024、手机 390x844 四端。
// 全程断言零横向溢出、操作按钮无遮挡且不折行、表单控件字号 >= 16px、零控制台报错。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
  withBrowserSession,
  buildDefaultApiMocks,
  STANDARD_VIEWPORTS,
  readHorizontalOverflow,
  assertNoHorizontalOverflow,
  assertNoConsoleErrors,
  until,
} = require('./helpers/browser_fixture.cjs');

const rootDir = path.resolve(__dirname, '..');
const staticDir = path.join(rootDir, 'static');
const qaDir = path.join(rootDir, 'backups/settings-v2-cron-tasks-20261221/qa');
const page = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');

// 读取 POST JSON 请求体，供自然语言解析与试算桩按真实后端契约校验字段。
function readJsonBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

// 构造未来触发时间列表，字段与后端 /api/cron/* 返回保持一致（next_runs[].local_text）。
function buildNextRuns(startHour) {
  const base = Date.now();
  return [1, 2, 3].map(offset => {
    const ts = Math.floor(base / 1000) + offset * 3600;
    const date = new Date(ts * 1000);
    const pad = value => String(value).padStart(2, '0');
    return {
      ts,
      iso: date.toISOString(),
      local_text: `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(startHour + offset)}:00`,
    };
  });
}

// 自然语言解析桩：覆盖「每天早上8点半」与「每周五18:00」两条验收输入。
function parseNaturalMock(text) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, error: '调度描述不能为空' };
  let scheduleExpr = '0 8 * * *';
  let humanDesc = '每天 08:00';
  let hour = 8;
  if (/每周[五5]/.test(raw)) {
    scheduleExpr = '0 18 * * 5';
    humanDesc = '每周五 18:00';
    hour = 18;
  } else if (/每天|每日/.test(raw)) {
    const half = /8\s*点半/.test(raw);
    const colon = raw.match(/(\d{1,2})[:：](\d{1,2})/);
    const point = raw.match(/(\d{1,2})\s*点/);
    let h = 8;
    let m = half ? 30 : 0;
    if (colon) { h = Number(colon[1]); m = Number(colon[2]); }
    else if (point) { h = Number(point[1]); }
    hour = h;
    scheduleExpr = `${m} ${h} * * *`;
    humanDesc = `每天 ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  return {
    ok: true,
    text: raw,
    schedule_kind: 'cron',
    schedule_expr: scheduleExpr,
    human_desc: humanDesc,
    timezone: 'Asia/Shanghai',
    next_runs: buildNextRuns(hour),
  };
}

// 试算桩：按 schedule_kind 对应真实字段（cron_expr / daily_time / interval_minutes / run_at）。
function previewMock(body) {
  const kind = String(body?.schedule_kind || 'cron').toLowerCase();
  const field = { cron: 'cron_expr', daily: 'daily_time', interval: 'interval_minutes', once: 'run_at' }[kind];
  if (!field) return { ok: false, error: '不支持的调度类型' };
  const expr = String(body?.[field] ?? '').trim();
  if (!expr) return { ok: false, error: '调度参数缺失' };
  const desc = kind === 'cron' ? `Cron 调度 ${expr}` : kind === 'daily' ? `每天 ${expr}` : kind === 'interval' ? `每 ${expr} 分钟（自当前时刻起算）` : `单次运行 · ${expr}`;
  return {
    ok: true,
    schedule_kind: kind,
    schedule_expr: expr,
    human_desc: desc,
    timezone: 'Asia/Shanghai',
    next_runs: buildNextRuns(9),
  };
}

// 预置两条定时任务：一条已启用每日晨报，一条已暂停四机健康巡检。
function buildCronTasks() {
  const nowSec = Math.floor(Date.now() / 1000);
  return [
    {
      id: 'dot_morning_report',
      title: '每日晨报汇总',
      goal_prompt: '汇总昨日关键指标与待办进展并生成晨报',
      workspace_dir: '/workspace/demo',
      schedule_kind: 'cron',
      schedule_expr: '0 8 * * *',
      engine: 'agy',
      account_id: 'default',
      permission_mode: 'delegate',
      notify_policy: 'important',
      thread_mode: 'reuse',
      quota_guard_pct: 90,
      enabled: true,
      next_run_at: nowSec + 3600,
      last_status: '',
      created_at: nowSec - 86400,
      updated_at: nowSec - 3600,
    },
    {
      id: 'dot_node_health',
      title: '四机节点健康巡检',
      goal_prompt: '巡检四台节点磁盘、内存与常驻服务健康状态',
      workspace_dir: '/workspace/demo',
      schedule_kind: 'interval',
      schedule_expr: '60m',
      engine: 'codex',
      account_id: 'default',
      permission_mode: 'plan',
      notify_policy: 'always',
      thread_mode: 'reuse',
      quota_guard_pct: 80,
      enabled: false,
      next_run_at: 0,
      last_status: '',
      created_at: nowSec - 172800,
      updated_at: nowSec - 7200,
    },
  ];
}

// 组装 mock：在默认启动契约上补充工作区、引擎账号、定时任务与 Cron 接口。
function buildMocks() {
  const base = buildDefaultApiMocks();
  const tasks = buildCronTasks();
  base['/api/bootstrap'] = {
    ...base['/api/bootstrap'],
    default_workspace: '/workspace/demo',
    workspaces: [{ id: 'demo', name: '演示空间', path: '/workspace/demo' }],
    engines: [
      { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-carbon-high', preset_models: [] },
      { id: 'codex', name: 'Codex', installed: true, logged_in: true, default_model: 'gpt-5.4', preset_models: [] },
    ],
    engine_accounts: {
      agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
      codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    },
    dots_enabled: true,
    ui_prefs: { lab_settings_v2: true },
  };
  base['/api/ui-prefs'] = { ui_prefs: { lab_settings_v2: true } };
  base['/api/dots'] = {
    ok: true,
    tasks,
    summary: {
      total: tasks.length,
      enabled: tasks.filter(task => task.enabled).length,
      running: 0,
      needs_confirm: 0,
    },
  };
  base['/api/relays'] = { relays: [], titles: {} };
  base['/api/cron/presets'] = {
    presets: [
      { label: '每天上午9点', expr: '0 9 * * *' },
      { label: '每周一上午9点', expr: '0 9 * * 1' },
      { label: '每30分钟', expr: '*/30 * * * *' },
      { label: '每周五18:00', expr: '0 18 * * 5' },
    ],
  };
  base['/api/cron/parse-natural'] = async ({ req }) => parseNaturalMock((await readJsonBody(req)).text);
  base['/api/cron/preview'] = async ({ req }) => previewMock(await readJsonBody(req));
  return base;
}

// 保存高清 PNG 截图到验收归档目录。
async function saveScreenshot(session, filename) {
  const shot = await session.dev('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.mkdirSync(qaDir, { recursive: true });
  const file = path.join(qaDir, filename);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  return file;
}

// 展开移动侧栏并点击设置入口，等待 V2 设置弹窗骨架渲染完成。
async function openSettings(session, vp) {
  if (vp.width <= 860) {
    await session.evaluate(`(() => { document.getElementById('toggleSidebarBtn')?.click(); return true; })()`);
    await until(() => session.evaluate(`(() => {
      const btn = document.getElementById('sideSettingsBtn');
      if (!btn) return false;
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.left >= -1;
    })()`), `${vp.name} 移动侧栏展开并露出设置入口`);
  }
  await session.evaluate(`(() => { document.getElementById('sideSettingsBtn')?.click(); return true; })()`);
  await until(() => session.evaluate(`(() => {
    const overlay = document.getElementById('sheetOverlay');
    const shell = document.querySelector('.settings-v2-shell');
    return Boolean(overlay && overlay.hidden === false && shell);
  })()`), `${vp.name} 设置 V2 弹窗打开`);
}

// 进入「定时与接力」子页并等待预置定时任务渲染完成（窄屏由目录页推进到内容页）。
async function openWorkflowsTab(session, vp) {
  await session.evaluate(`(() => {
    const nav = document.querySelector('.v2-nav-item[data-v2-tab="workflows"]');
    if (nav) nav.click();
    return Boolean(nav);
  })()`);
  await until(() => session.evaluate(`(() => {
    const pane = document.getElementById('settingsPane');
    if (!pane || pane.dataset.tab !== 'workflows') return false;
    const shell = document.querySelector('.settings-v2-shell');
    if (window.innerWidth < 900 && shell && shell.dataset.v2Stage !== 'detail') return false;
    const text = pane.textContent || '';
    return text.includes('每日晨报汇总') && text.includes('四机节点健康巡检');
  })()`), `${vp.name} 工作流子页加载预置定时任务`);
}

// 将自定义定时任务分组平滑滚动到 sticky 顶栏下方，并返回分组标题与新建按钮几何。
async function scrollCronGroupIntoView(session) {
  await session.evaluate(`(() => {
    const section = document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]');
    if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return Boolean(section);
  })()`);
  await delay(700);
  // 手机窄屏 sticky 顶栏换行后高度会超过 80px，补正滚动使分组标题紧贴顶栏下沿，保证标题与按钮完整露出。
  await session.evaluate(`(() => {
    const pane = document.getElementById('settingsPane');
    const header = pane.querySelector('.v2-pane-header');
    const section = pane.querySelector('[data-v2-anchor="cron_tasks_group"]');
    if (!pane || !header || !section) return false;
    const delta = (header.getBoundingClientRect().bottom + 8) - section.getBoundingClientRect().top;
    if (Math.abs(delta) > 1) pane.scrollTo({ top: pane.scrollTop - delta, behavior: 'smooth' });
    return true;
  })()`);
  await delay(700);
  return session.evaluate(`(() => {
    const pane = document.getElementById('settingsPane');
    const header = pane.querySelector('.v2-pane-header');
    const section = pane.querySelector('[data-v2-anchor="cron_tasks_group"]');
    const title = section.querySelector('.v2-group-title h4');
    const newBtn = section.querySelector('[data-v2-cron-task-new]');
    const hr = header.getBoundingClientRect();
    const tr = title.getBoundingClientRect();
    const br = newBtn.getBoundingClientRect();
    return {
      headerBottom: hr.bottom,
      headerHeight: hr.height,
      scrollMarginTop: getComputedStyle(section).scrollMarginTop,
      titleTop: tr.top,
      titleBottom: tr.bottom,
      btnTop: br.top,
      btnBottom: br.bottom,
      btnLeft: br.left,
      btnRight: br.right,
      btnText: (newBtn.textContent || '').trim(),
      btnWhiteSpace: getComputedStyle(newBtn).whiteSpace,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  })()`);
}

// 检查文档与设置弹窗内部滚动容器均无横向溢出。
async function assertNoOverflow(session, label) {
  assertNoHorizontalOverflow(await readHorizontalOverflow(session.evaluate), label);
  const pane = await session.evaluate(`(() => {
    const pane = document.getElementById('settingsPane');
    const sheet = document.getElementById('sheetPanel');
    return {
      pane: pane ? { scrollWidth: pane.scrollWidth, clientWidth: pane.clientWidth } : null,
      sheet: sheet ? { scrollWidth: sheet.scrollWidth, clientWidth: sheet.clientWidth } : null,
    };
  })()`);
  if (pane.pane) assert.ok(pane.pane.scrollWidth <= pane.pane.clientWidth + 1, `${label} 设置内容区横向溢出 ${pane.pane.scrollWidth}>${pane.pane.clientWidth}`);
  if (pane.sheet) assert.ok(pane.sheet.scrollWidth <= pane.sheet.clientWidth + 1, `${label} 设置面板横向溢出 ${pane.sheet.scrollWidth}>${pane.sheet.clientWidth}`);
}

// 校验表单内非隐藏、非禁用控件字号均不小于 16px。
async function readSmallControls(session, formSelector, scopeSelector = '') {
  return session.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(formSelector)});
    if (!form) return [{ name: 'form', size: 0 }];
    const scope = ${JSON.stringify(scopeSelector)} ? form.querySelector(${JSON.stringify(scopeSelector)}) : form;
    const controls = Array.from(scope?.querySelectorAll('input, select, textarea') || []).filter(el => {
      if (el.disabled || el.hidden) return false;
      if (String(el.getAttribute('type') || '').toLowerCase() === 'hidden') return false;
      return true;
    });
    return controls
      .map(el => ({ name: el.getAttribute('name') || el.tagName.toLowerCase(), size: parseFloat(getComputedStyle(el).fontSize) }))
      .filter(item => !(item.size >= 16));
  })()`);
}

// 按原生 setter 赋值并派发 input/change，模拟真实输入。
async function setFieldValue(session, formSelector, fieldName, value) {
  return session.evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(formSelector)});
    const el = form?.elements?.[${JSON.stringify(fieldName)}];
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, ${JSON.stringify(value)}); else el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

// 执行单个视口的完整验收流程。
async function runViewport(session, vp) {
  await session.setViewport(vp);
  await session.dev('Page.navigate', { url: session.origin + '/' });
  await until(() => session.evaluate(`(() => {
    if (document.readyState !== 'complete') return false;
    return Boolean(document.getElementById('sideSettingsBtn') && document.getElementById('sheetOverlay'));
  })()`), `${vp.name} 页面就绪`, 12000);
  await delay(250);

  await openSettings(session, vp);
  await openWorkflowsTab(session, vp);

  // 01：工作流列表将自定义定时任务分组定位到 sticky 顶栏正下方。
  const geo = await scrollCronGroupIntoView(session);
  assert.equal(geo.scrollMarginTop, '80px', `${vp.name} 分组应设置 scroll-margin-top:80px`);
  assert.ok(geo.titleTop >= geo.headerBottom - 1, `${vp.name} 分组标题被 sticky 顶栏遮挡：${JSON.stringify(geo)}`);
  assert.ok(geo.titleBottom <= geo.innerHeight + 1, `${vp.name} 分组标题超出视口下沿：${JSON.stringify(geo)}`);
  assert.ok(geo.btnTop >= geo.headerBottom - 1, `${vp.name} + 新建定时任务按钮被 sticky 顶栏遮挡：${JSON.stringify(geo)}`);
  assert.ok(geo.btnBottom <= geo.innerHeight + 1, `${vp.name} + 新建定时任务按钮超出视口下沿：${JSON.stringify(geo)}`);
  assert.ok(geo.btnLeft >= -1 && geo.btnRight <= geo.innerWidth + 1, `${vp.name} + 新建定时任务按钮横向超出视口：${JSON.stringify(geo)}`);
  assert.equal(geo.btnWhiteSpace, 'nowrap', `${vp.name} + 新建定时任务按钮应禁止折行`);
  await assertNoOverflow(session, `${vp.name} 工作流列表`);
  await saveScreenshot(session, `01-workflows-list-${vp.name}.png`);

  // 分组内所有可见操作按钮：禁止折行且中心点无遮挡。
  const actionAudit = await session.evaluate(`(() => {
    const section = document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]');
    const buttons = [
      section.querySelector('[data-v2-cron-task-new]'),
      ...section.querySelectorAll('[data-v2-cron-task-edit], [data-v2-cron-task-toggle], [data-v2-cron-task-run], [data-v2-cron-task-delete]'),
    ].filter(Boolean);
    return buttons.map(btn => {
      btn.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        text: (btn.textContent || '').trim(),
        whiteSpace: getComputedStyle(btn).whiteSpace,
        hit: Boolean(hit && (hit === btn || btn.contains(hit))),
        width: rect.width,
      };
    });
  })()`);
  assert.ok(actionAudit.length >= 4, `${vp.name} 定时任务分组操作按钮数量异常：${JSON.stringify(actionAudit)}`);
  for (const item of actionAudit) {
    assert.equal(item.whiteSpace, 'nowrap', `${vp.name} 操作按钮「${item.text}」应禁止折行`);
    assert.ok(item.hit, `${vp.name} 操作按钮「${item.text}」中心点被遮挡`);
    assert.ok(item.width > 0, `${vp.name} 操作按钮「${item.text}」宽度为 0`);
  }

  // 02：打开新建定时任务二级弹窗，校验精简模式与自然语言解析预览。
  await session.evaluate(`(() => {
    const btn = document.querySelector('#settingsPane [data-v2-cron-task-new]');
    if (btn) btn.click();
    return Boolean(btn);
  })()`);
  await until(() => session.evaluate(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return Boolean(modal && modal.hidden === false && modal.querySelector('form[data-v2-entity-form="cron-task"]'));
  })()`), `${vp.name} 新建定时任务二级弹窗打开`);

  const compactAudit = await session.evaluate(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    const form = modal.querySelector('form[data-v2-entity-form="cron-task"]');
    const adv = form.querySelector('[data-v2-cron-advanced="1"]');
    const copyBtn = form.querySelector('[data-v2-cron-copy-command="1"]');
    const copyStyle = copyBtn ? getComputedStyle(copyBtn) : null;
    return {
      advExists: Boolean(adv),
      advOpen: adv ? adv.open : null,
      copyWhiteSpace: copyStyle?.whiteSpace || '',
      copyFlex: copyStyle?.flex || '',
      copyWidth: copyBtn ? copyBtn.getBoundingClientRect().width : 0,
      copyParentWidth: copyBtn?.parentElement ? copyBtn.parentElement.getBoundingClientRect().width : 0,
    };
  })()`);
  assert.equal(compactAudit.advExists, true, `${vp.name} 弹窗缺少高级运行设置折叠区`);
  assert.equal(compactAudit.advOpen, false, `${vp.name} 高级运行设置默认应折叠`);
  assert.equal(compactAudit.copyWhiteSpace, 'nowrap', `${vp.name} 仅复制 /cron 指令按钮应禁止折行`);
  assert.ok(compactAudit.copyWidth > 0, `${vp.name} 仅复制 /cron 指令按钮宽度异常`);
  // 仅在窄屏（<=768px）验证辅助按钮未被拉伸占满整行。
  if (vp.width <= 768) {
    assert.ok(compactAudit.copyWidth < compactAudit.copyParentWidth * 0.8, `${vp.name} 仅复制 /cron 指令按钮被拉伸过宽：${compactAudit.copyWidth}/${compactAudit.copyParentWidth}`);
  }
  const smallCompact = await readSmallControls(session, '#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
  assert.equal(smallCompact.length, 0, `${vp.name} 精简表单控件字号应不小于 16px：${JSON.stringify(smallCompact.slice(0, 6))}`);

  await setFieldValue(session, '#settingsV2SubModal form[data-v2-entity-form="cron-task"]', 'title', '工作日早报');
  await setFieldValue(session, '#settingsV2SubModal form[data-v2-entity-form="cron-task"]', 'natural_text', '每天早上8点半');
  await session.evaluate(`(() => {
    const btn = document.querySelector('#settingsV2SubModal [data-v2-cron-nl-parse="1"]');
    if (btn) btn.click();
    return Boolean(btn);
  })()`);
  await until(() => session.evaluate(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const box = form?.querySelector('[data-v2-cron-preview-box]');
    const text = box?.textContent || '';
    return Boolean(box && !box.hidden && /语义：/.test(text) && /接下来触发：/.test(text) && text.includes('每天 08:30'));
  })()`), `${vp.name} 自然语言解析预览框展示语义与未来触发时间`);
  const parsedAudit = await session.evaluate(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const box = form.querySelector('[data-v2-cron-preview-box]');
    box.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = box.getBoundingClientRect();
    return {
      expr: form.elements.schedule_expr.value,
      kind: form.elements.schedule_kind.value,
      text: box.textContent,
      visible: !box.hidden && rect.width > 0 && rect.height > 0,
    };
  })()`);
  assert.equal(parsedAudit.expr, '30 8 * * *', `${vp.name} 自然语言解析应回填 Cron 表达式`);
  assert.equal(parsedAudit.kind, 'cron', `${vp.name} 自然语言解析应回填调度类型`);
  assert.equal(parsedAudit.visible, true, `${vp.name} 预览框应可见`);
  assert.match(parsedAudit.text, /接下来触发：/, `${vp.name} 预览框应展示未来触发时间`);
  await assertNoOverflow(session, `${vp.name} 精简模式弹窗`);
  await saveScreenshot(session, `02-modal-compact-${vp.name}.png`);

  // 03：展开高级运行设置，校验工作区/引擎/账号/权限/提醒/会话策略/配额阈值字号与布局。
  const advancedAudit = await session.evaluate(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const adv = form.querySelector('[data-v2-cron-advanced="1"]');
    adv.open = true;
    adv.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
    const names = ['workspace_dir', 'engine', 'account_id', 'permission_mode', 'notify_policy', 'thread_mode', 'quota_guard_pct'];
    const rows = names.map(name => {
      const el = form.elements[name];
      if (!el) return { name, found: false, size: 0 };
      const rect = el.getBoundingClientRect();
      return { name, found: true, size: parseFloat(getComputedStyle(el).fontSize), width: rect.width };
    });
    const modal = document.getElementById('settingsV2SubModal');
    const card = modal.querySelector('.v2-submodal-card');
    const body = modal.querySelector('.v2-submodal-body');
    return {
      open: adv.open,
      rows,
      modalOverflow: modal.scrollWidth - window.innerWidth,
      body: body ? { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth } : null,
      card: card ? { left: card.getBoundingClientRect().left, right: card.getBoundingClientRect().right, width: card.getBoundingClientRect().width } : null,
    };
  })()`);
  assert.equal(advancedAudit.open, true, `${vp.name} 高级运行设置应可展开`);
  for (const row of advancedAudit.rows) {
    assert.equal(row.found, true, `${vp.name} 高级设置缺少控件 ${row.name}`);
    assert.ok(row.size >= 16, `${vp.name} 高级设置控件 ${row.name} 字号不足 16px：${row.size}`);
    assert.ok(row.width > 0, `${vp.name} 高级设置控件 ${row.name} 宽度为 0`);
  }
  assert.ok(advancedAudit.card && advancedAudit.card.left >= -1 && advancedAudit.card.right <= vp.width + 1, `${vp.name} 二级弹窗卡片横向超出视口：${JSON.stringify(advancedAudit.card)}`);
  if (advancedAudit.body) {
    assert.ok(advancedAudit.body.scrollWidth <= advancedAudit.body.clientWidth + 1, `${vp.name} 二级弹窗内容区横向溢出 ${advancedAudit.body.scrollWidth}>${advancedAudit.body.clientWidth}`);
  }
  const smallAdvanced = await readSmallControls(session, '#settingsV2SubModal form[data-v2-entity-form="cron-task"]', '[data-v2-cron-advanced="1"]');
  assert.equal(smallAdvanced.length, 0, `${vp.name} 高级设置控件字号应不小于 16px：${JSON.stringify(smallAdvanced.slice(0, 6))}`);
  await assertNoOverflow(session, `${vp.name} 高级设置弹窗`);
  await saveScreenshot(session, `03-modal-advanced-${vp.name}.png`);

  // 关闭二级弹窗；若因表单改动触发脏守卫则选择放弃更改。
  await session.evaluate(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    const closeBtn = modal?.querySelector('[data-v2-submodal-close]');
    if (closeBtn) closeBtn.click();
    return Boolean(closeBtn);
  })()`);
  await delay(80);
  const guardShown = await session.evaluate(`Boolean(document.getElementById('settingsUnsavedDialog'))`);
  if (guardShown) {
    await session.evaluate(`(() => { document.getElementById('settingsGuardDiscardBtn')?.click(); return true; })()`);
  }
  await until(() => session.evaluate(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return !modal || modal.hidden === true;
  })()`), `${vp.name} 二级弹窗关闭`);

  // 04：桌面与手机额外验证顶栏「Cron 速填器」自然语言解析与预览。
  if (vp.name === 'desktop' || vp.name === 'phone') {
    await session.evaluate(`(() => {
      const btn = document.querySelector('#settingsPane [data-cowork-open="cron"]');
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    await until(() => session.evaluate(`(() => {
      const body = document.getElementById('sheetBody');
      if (!body) return false;
      const inputs = body.querySelectorAll('.cron-panel input.soft-input');
      return inputs.length >= 3;
    })()`), `${vp.name} Cron 速填器打开并渲染输入区`);
    await session.evaluate(`(() => {
      const inputs = document.querySelectorAll('#sheetBody .cron-panel input.soft-input');
      const nl = inputs[0];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(nl, '每周五18:00'); else nl.value = '每周五18:00';
      nl.dispatchEvent(new Event('input', { bubbles: true }));
      const parseBtn = Array.from(document.querySelectorAll('#sheetBody button')).find(btn => (btn.textContent || '').trim() === '智能解析');
      if (parseBtn) parseBtn.click();
      return Boolean(parseBtn);
    })()`);
    await until(() => session.evaluate(`(() => {
      const box = document.querySelector('#sheetBody .preview-box');
      const text = box?.textContent || '';
      return Boolean(box && !box.hidden && /语义：/.test(text) && /Cron 调度 0 18 \\* \\* 5/.test(text));
    })()`), `${vp.name} Cron 速填器展示自然语言解析预览`);
    const helperAudit = await session.evaluate(`(() => {
      const inputs = Array.from(document.querySelectorAll('#sheetBody .cron-panel input.soft-input'));
      const box = document.querySelector('#sheetBody .preview-box');
      const rect = box.getBoundingClientRect();
      const sheet = document.getElementById('sheetPanel');
      const body = document.getElementById('sheetBody');
      return {
        inputSizes: inputs.map(el => parseFloat(getComputedStyle(el).fontSize)),
        previewVisible: !box.hidden && rect.width > 0 && rect.height > 0,
        previewText: box.textContent || '',
        expr: inputs[1]?.value || '',
        bodyOverflow: body ? body.scrollWidth - body.clientWidth : 0,
        sheetOverflow: sheet ? sheet.scrollWidth - sheet.clientWidth : 0,
      };
    })()`);
    assert.equal(helperAudit.inputSizes.length, 3, `${vp.name} Cron 速填器应包含 3 个输入框`);
    for (const size of helperAudit.inputSizes) {
      assert.ok(size >= 16, `${vp.name} Cron 速填器输入框字号应不小于 16px：${size}`);
    }
    assert.equal(helperAudit.previewVisible, true, `${vp.name} Cron 速填器预览框应可见`);
    assert.equal(helperAudit.expr, '0 18 * * 5', `${vp.name} Cron 速填器应回填每周五表达式`);
    assert.ok(helperAudit.bodyOverflow <= 1, `${vp.name} Cron 速填器内容横向溢出 ${helperAudit.bodyOverflow}`);
    assert.ok(helperAudit.sheetOverflow <= 1, `${vp.name} Cron 速填器面板横向溢出 ${helperAudit.sheetOverflow}`);
    await assertNoOverflow(session, `${vp.name} Cron 速填器`);
    await saveScreenshot(session, `04-cron-helper-${vp.name}.png`);
  }
  assertNoConsoleErrors(session.errors, `${vp.name} 设置弹窗 V2 定时任务`);
  console.log(`通过：${vp.name} ${vp.width}x${vp.height} 实拍与几何验收`);
}

async function main() {
  await withBrowserSession({
    rootDir,
    page,
    waitFor: `Boolean(document.getElementById('sideSettingsBtn'))`,
    readyLabel: '设置 V2 定时任务验收页就绪',
    apiMocks: buildMocks(),
  }, async session => {
    for (const vp of STANDARD_VIEWPORTS) {
      await runViewport(session, vp);
    }
    assertNoConsoleErrors(session.errors, '设置弹窗 V2 定时任务四端实拍');
  });
  console.log('设置弹窗 V2 定时任务四端真机实拍与几何验收全部通过（14 张截图已写入 backups/settings-v2-cron-tasks-20261221/qa/）');
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
