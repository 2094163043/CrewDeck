'use strict';

// 全站按钮尺寸对齐回归测试：
// 第一部分读取真实源码与样式表，校验全局尺寸类、待办新建按钮与设置 V2 顶栏模板的静态契约；
// 第二部分启动真实无头 Chromium，注入真实 static/app.css，
// 在桌面 1440x900 与手机 390x844 双视口下逐组测量并排按钮的 getBoundingClientRect().height。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const STATIC_ROOT = path.join(ROOT, 'static');
const APP_CSS_PATH = path.join(STATIC_ROOT, 'app.css');
const SETTINGS_V2_PATH = path.join(STATIC_ROOT, 'src', '41_settings_v2.js');
const SHELL_THREADS_PATH = path.join(STATIC_ROOT, 'src', '10_shell_threads.js');

const VIEWPORTS = [
  { name: '桌面', width: 1440, height: 900, isMobile: false, hasTouch: false, expectedPluginHeight: 34 },
  { name: '手机', width: 390, height: 844, isMobile: true, hasTouch: true, expectedPluginHeight: 36 },
];

const TOPBAR_TABS = ['agents', 'roles', 'model_api', 'extensions', 'workflows', 'bots', 'network_local'];

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 校验样式表中存在独立的指定选择器规则，且其高度为指定像素值。
function assertIndependentHeightRule(cssSrc, selector, heightPx, message) {
  const pattern = new RegExp(
    `(?:^|[}{\\n])\\s*${escapeRegExp(selector)}\\s*\\{[^{}]*\\bheight\\s*:\\s*${heightPx}px\\b[^{}]*\\}`
  );
  assert.match(cssSrc, pattern, message);
}

// 从设置 V2 源码的顶栏操作函数中提取指定页签的返回模板。
function extractPaneActionsTemplate(source, tab) {
  const start = source.indexOf('function renderV2PaneActions');
  const end = source.indexOf('function renderV2TabContent', start);
  assert.ok(start >= 0 && end > start, '未找到 renderV2PaneActions 函数范围');
  const body = source.slice(start, end);
  const pattern = new RegExp(
    `case\\s+['"]${escapeRegExp(tab)}['"]\\s*:\\s*return\\s+([\\s\\S]*?);\\s*(?=case\\s+['"]|default\\s*:)`
  );
  const match = body.match(pattern);
  return match ? match[1] : '';
}

// ===== 第一部分：源码与样式表静态契约检查 =====
function runStaticContracts() {
  const cssSrc = fs.readFileSync(APP_CSS_PATH, 'utf8');
  const settingsSrc = fs.readFileSync(SETTINGS_V2_PATH, 'utf8');
  const shellSrc = fs.readFileSync(SHELL_THREADS_PATH, 'utf8');

  // 全局小号与迷你主次按钮必须各自拥有独立的 28px 与 22px 高度规则。
  assertIndependentHeightRule(cssSrc, '.soft-btn.is-sm', 28, '缺少独立的 .soft-btn.is-sm 28px 规则');
  assertIndependentHeightRule(cssSrc, '.solid-btn.is-sm', 28, '缺少独立的 .solid-btn.is-sm 28px 规则');
  assertIndependentHeightRule(cssSrc, '.soft-btn.is-xs', 22, '缺少独立的 .soft-btn.is-xs 22px 规则');
  assertIndependentHeightRule(cssSrc, '.solid-btn.is-xs', 22, '缺少独立的 .solid-btn.is-xs 22px 规则');

  // 待办概览栏的新建常驻任务按钮须改为小号主按钮，且不得保留硬编码内联高度。
  const newActionMatch = shellSrc.match(/<button\b[^>]*\bdata-dots-action=["']new["'][^>]*>/);
  assert.ok(newActionMatch, '未找到 data-dots-action="new" 按钮模板');
  const newActionTag = newActionMatch[0];
  const classMatch = newActionTag.match(/\bclass=["']([^"']*)["']/);
  const classTokens = classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [];
  assert.ok(
    classTokens.includes('solid-btn') && classTokens.includes('is-sm'),
    'data-dots-action="new" 按钮须同时包含 solid-btn 与 is-sm 类'
  );
  assert.doesNotMatch(
    newActionTag,
    /height\s*:\s*30px/i,
    'data-dots-action="new" 按钮不得保留硬编码内联 height:30px'
  );

  // 设置 V2 六个主次并排页签的顶栏模板须同时包含小号主次按钮类。
  const requiredTabs = ['roles', 'model_api', 'extensions', 'workflows', 'bots', 'network_local'];
  for (const tab of requiredTabs) {
    const template = extractPaneActionsTemplate(settingsSrc, tab);
    assert.ok(template, `设置 V2 页签 ${tab} 缺少顶栏操作模板`);
    assert.match(
      template,
      /class=["'][^"']*\bsoft-btn\b[^"']*\bis-sm\b[^"']*["']/,
      `设置 V2 页签 ${tab} 顶栏缺少 soft-btn is-sm`
    );
    assert.match(
      template,
      /class=["'][^"']*\bsolid-btn\b[^"']*\bis-sm\b[^"']*["']/,
      `设置 V2 页签 ${tab} 顶栏缺少 solid-btn is-sm`
    );
  }

  console.log(
    '静态契约检查通过：全局 .is-sm/.is-xs 四条独立高度规则、待办新建按钮类与内联高度约束、6 个设置 V2 主次并排顶栏页签'
  );
}

// ===== 第二部分：真实无头 Chromium 双视口几何尺寸测量 =====

// 生成设置 V2 顶栏页签夹具。
function buildTopbarPanel(tab, title, buttonsHtml) {
  return `<div class="sheet-panel is-settings is-settings-v2" data-fixture-tab="${tab}">
    <header class="settings-pane-head v2-pane-header">
      <div class="v2-pane-header-main">
        <div class="v2-pane-title-wrap"><h3>${title}</h3><p>设置 V2 顶栏按钮尺寸夹具</p></div>
      </div>
      <div class="v2-pane-actions">${buttonsHtml}</div>
    </header>
  </div>`;
}

// 构造包含真实父容器类名与子按钮类名的完整测试页面。
function buildFixtureHtml() {
  const topbarFixtures = [
    buildTopbarPanel(
      'agents',
      '引擎与账号',
      '<button type="button" class="soft-btn is-sm" data-cowork-open="cli">CLI 发现</button>' +
        '<button type="button" class="soft-btn is-sm" id="refreshAuthBtn">刷新状态</button>'
    ),
    buildTopbarPanel(
      'roles',
      '角色',
      '<a class="soft-btn is-sm" href="#" target="_blank" rel="noopener">查看目录</a>' +
        '<button type="button" class="solid-btn is-sm" data-v2-role-new="1">+ 新建角色</button>'
    ),
    buildTopbarPanel(
      'model_api',
      'API 与网关',
      '<button type="button" class="soft-btn is-sm" data-v2-open-sub="model-meta">模型单价覆盖</button>' +
        '<button type="button" class="solid-btn is-sm" data-v2-provider-new="1">+ 新增 API 渠道</button>'
    ),
    buildTopbarPanel(
      'extensions',
      '技能与 MCP',
      '<a class="soft-btn is-sm" href="#" target="_blank" rel="noopener">查看目录</a>' +
        '<button type="button" class="solid-btn is-sm" data-open-ext-hub="skills">打开扩展中心</button>'
    ),
    buildTopbarPanel(
      'workflows',
      '定时与接力',
      '<button type="button" class="soft-btn is-sm" data-cowork-open="cron">Cron 速填器</button>' +
        '<button type="button" class="solid-btn is-sm" data-v2-relay-new="1">+ 新建接力</button>'
    ),
    buildTopbarPanel(
      'bots',
      'IM 机器人',
      '<button type="button" class="soft-btn is-sm" data-im-action="refresh" data-v2-bots-action="refresh">刷新状态</button>' +
        '<button type="button" class="solid-btn is-sm" data-im-action="test" data-im-channel="all" data-v2-bots-action="test-all">全部连通测试</button>'
    ),
    buildTopbarPanel(
      'network_local',
      '连接与代理',
      '<button type="button" class="soft-btn is-sm" id="reprobeBtn">检测连通性</button>' +
        '<button type="button" class="solid-btn is-sm" data-v2-exit-new="1">+ 新增自定义出口</button>'
    ),
  ].join('\n');

  const botsFixture = `<div class="sheet-panel is-settings is-settings-v2" data-case="settings-v2-bots">
    <div class="v2-pane-body">
      <div class="v2-pane-normal-content">
        <section class="v2-group" data-v2-anchor="bots_overview">
          <div id="v2ImOverview">
            <article class="v2-entity-card" data-v2-card-id="im-wechat" data-v2-anchor="im-wechat">
              <div class="v2-card-icon"></div>
              <div class="v2-card-body">
                <div class="v2-card-title-row"><strong class="v2-card-name">个人微信</strong><code class="v2-slug-badge mono">wechat</code></div>
                <p class="v2-card-desc">独立扫码登录与上下文令牌</p>
              </div>
              <div class="v2-card-actions">
                <button type="button" class="soft-btn is-sm v2-card-edit-btn" style="white-space:nowrap;flex-shrink:0" data-v2-im-focus="wechat">配置</button>
              </div>
            </article>
          </div>
        </section>
        <div data-v2-anchor="im_channels">
          <div id="imChannelsBlock" class="push-settings-block im-channels-block">
            <section class="setting-card im-channels-card">
              <div class="im-card-head">
                <div class="im-card-title-wrap">
                  <div class="im-card-title-row"><h4 id="imChannelsHeading">IM 聊天通道</h4><span class="push-status-pill is-ok">已启用 1 个实例</span></div>
                  <p class="im-card-sub">每个实例独立登录、配对，默认跟随网页当前模型与执行模式</p>
                </div>
                <div class="im-card-head-actions">
                  <button type="button" class="soft-btn is-sm" data-im-action="test" data-im-channel="all">测试已启用</button>
                  <button type="button" class="soft-btn is-sm" data-im-action="refresh">刷新</button>
                </div>
              </div>
              <div class="im-channel-panel">
                <form class="im-form" data-im-form="wechat">
                  <div class="im-login-card im-account-card">
                    <div class="im-form-actions">
                      <button type="button" class="soft-btn is-sm is-accent" data-im-action="qr-start">重新扫码登录</button>
                      <button type="button" class="soft-btn is-sm" data-im-action="test">发送测试</button>
                      <button type="button" class="solid-btn is-sm" data-im-action="test-all">全部连通测试</button>
                    </div>
                  </div>
                  <div class="im-form-actions">
                    <button type="submit" class="soft-btn is-sm is-accent" data-im-submit="wechat">保存此实例</button>
                    <button type="button" class="soft-btn is-sm" data-im-action="verify">验证</button>
                    <button type="button" class="solid-btn is-sm" data-im-action="sync">同步配置</button>
                  </div>
                </form>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  </div>`;

  const sheetFixtures = `<div id="sheetBody" class="sheet-body">
    <article class="ext-market-card" data-case="ext-market-card">
      <div class="ext-market-card-head"><strong>示例技能</strong><button type="button" class="soft-btn is-sm">预览</button></div>
      <div class="ext-market-card-actions">
        <button type="button" class="solid-btn is-sm" data-action="confirm-install">确认安装</button>
        <button type="button" class="soft-btn is-sm" data-action="to-skills">前往我的技能</button>
      </div>
    </article>

    <form id="customProviderForm" class="custom-form-box" data-case="channel-form-head">
      <div class="channel-form-head">
        <strong>新增 API 渠道</strong>
        <div class="quota-actions">
          <button type="button" class="soft-btn is-sm" id="resetCustomDraftBtn">切换新建</button>
          <button type="button" class="soft-btn is-sm" id="closeCustomFormBtn">收起</button>
        </div>
      </div>
    </form>

    <form id="accountKeyForm" class="custom-form-box" data-case="account-key-form">
      <strong>默认账号 · 专属 API Key</strong>
      <div class="quota-actions">
        <button type="submit" class="solid-btn">保存密钥</button>
        <button type="button" class="soft-btn is-danger" data-account-action="clear-key" data-account-id="default">清除密钥</button>
      </div>
    </form>

    <form id="ptyPasteForm" class="custom-form-box" data-case="pty-paste-form">
      <textarea id="ptyPasteInp" class="clean-input mono" rows="4" style="height:auto;padding:10px 12px;" placeholder="在此粘贴内容…"></textarea>
      <div class="quota-actions">
        <button type="button" class="soft-btn" id="ptyPasteCancelBtn">取消</button>
        <button type="submit" class="solid-btn">发送到终端</button>
      </div>
    </form>

    <form class="gw-block gw-bind-form" data-gw-form="bind" data-case="gw-chips">
      <div class="gw-chips">
        <button class="solid-btn">确认挂载</button>
        <button type="button" class="soft-btn" data-gw-action="cancel-bind">取消</button>
      </div>
    </form>

    <form id="glmKeyForm" style="display:flex;flex-direction:column;gap:10px;" data-case="glm-key-form">
      <input id="glmKeyInp" type="password" class="clean-input mono" placeholder="粘贴智谱 Coding Plan API Key">
      <div style="display:flex;justify-content:space-between;gap:8px;">
        <button type="button" class="soft-btn is-danger" id="clearGlmKeyBtn">清除已存密钥</button>
        <button type="submit" class="solid-btn">保存并同步配额</button>
      </div>
    </form>

    <form id="kimiKeyForm" style="display:flex;flex-direction:column;gap:10px;padding-top:6px;border-top:1px solid var(--line);" data-case="kimi-key-form">
      <input id="kimiKeyInp" type="password" class="clean-input mono" placeholder="粘贴专属 API Key">
      <div style="display:flex;justify-content:space-between;gap:8px;">
        <button type="button" class="soft-btn is-danger" id="clearKimiKeyBtn">清除密钥</button>
        <button type="submit" class="solid-btn">保存密钥</button>
      </div>
    </form>

    <div class="mcp-toolbar">
      <div class="section-toolbar" data-case="section-toolbar">
        <button type="button" class="solid-btn">探测并导入本机 MCP</button>
        <button type="button" class="soft-btn">新建 MCP</button>
        <button type="button" class="soft-btn">刷新发现</button>
      </div>
    </div>

    <div class="mcp-action-row" data-case="mcp-action-row">
      <div class="form-actions"></div>
      <button type="button" class="soft-btn">试跑预览</button>
      <button type="button" class="solid-btn">保存</button>
      <button type="button" class="soft-btn">取消</button>
      <button type="button" class="solid-btn">同步到各 CLI</button>
    </div>

    <div class="cron-panel">
      <div class="cron-card">
        <div class="cron-section-title">常用周期预设</div>
        <div class="chip-group" data-case="chip-group">
          <button type="button" class="soft-btn chip">每日晨报</button>
          <button type="button" class="solid-btn chip">每周复盘</button>
          <button type="button" class="soft-btn chip">定时巡检</button>
        </div>
      </div>
      <div class="cron-card">
        <div class="cron-field-block">
          <label class="field-label">任务目标</label>
          <div class="cron-inline-row" data-case="cron-inline-row">
            <input class="soft-input" placeholder="输入任务目标">
            <button type="button" class="solid-btn">创建定时任务</button>
            <button type="button" class="soft-btn">管理全部定时任务</button>
          </div>
        </div>
      </div>
    </div>

    <div class="cli-custom-actions" data-case="cli-custom-actions">
      <button type="button" class="solid-btn">登记</button>
      <button type="button" class="soft-btn">取消</button>
    </div>

    <main class="plugins-center">
      <section class="plugin-install-panel">
        <div class="plugin-install-form">
          <div class="plugin-install-actions" data-case="plugin-install-actions">
            <button type="button" class="soft-btn" data-action="validate">校验</button>
            <button type="button" class="solid-btn" data-action="install">安装</button>
          </div>
        </div>
      </section>
    </main>

    <form id="skillEditorForm" class="form-wrap skill-editor-form" data-case="card-actions">
      <div class="card-actions">
        <button type="submit" id="skillEdSaveBtn" class="solid-btn">保存</button>
        <button type="button" id="skillEdCancelBtn" class="soft-btn">取消</button>
      </div>
    </form>

    <form id="renameForm" class="title-rename-form" data-case="title-actions">
      <input class="clean-input" id="renameTitle" aria-label="会话标题">
      <div class="title-actions">
        <button type="button" class="soft-btn" id="renameAiSuggestBtn">AI 生成标题</button>
        <button type="submit" class="solid-btn">保存</button>
      </div>
    </form>

    <div class="history-actions" data-case="history-actions">
      <button class="soft-btn" id="refOlder">更早消息</button>
      <button class="solid-btn" id="refUse">插入引用</button>
    </div>

    <div class="inbox-bar dots-overview-bar" style="margin-bottom:8px;">
      <div class="dots-summary-text" style="font-size:12.6px;color:var(--ink-2);font-weight:530;">启用中 1 · 运行中 0</div>
      <div class="inbox-tools">
        <button type="button" class="soft-btn is-sm" data-cowork-open="cron">Cron 自然语言速填</button>
        <button type="button" class="soft-btn is-sm" data-dots-action="refresh"><span data-ic>↻</span><span>刷新</span></button>
        <button type="button" class="solid-btn is-sm" data-dots-action="new">+ 新建常驻任务</button>
      </div>
    </div>

    <div class="rec-restore-confirm">
      <div><strong>还原到上次应用前的设置？</strong><p>将恢复上次应用前的运行偏好与提醒阈值，不影响其他未涉及的配置。</p></div>
      <div class="rec-restore-actions" data-case="rec-restore-actions">
        <button type="button" class="soft-btn is-sm" data-rec-restore-cancel>取消</button>
        <button type="button" class="solid-btn is-sm" data-rec-restore-confirm-btn>确认还原</button>
      </div>
    </div>
  </div>`;

  const outsideFixtures = `<div class="mode-project-actions" data-case="mode-project-plain">
      <button type="button" class="solid-btn" data-project-save>保存本项目规则</button>
      <button type="button" class="soft-btn" data-project-reset>恢复继承全局</button>
    </div>

    <section id="modelPopover" role="dialog" aria-label="模型与执行模式">
      <div class="mode-project-actions" data-case="mode-project-popover">
        <button type="button" class="solid-btn" data-project-save>保存本项目规则</button>
        <button type="button" class="soft-btn" data-project-reset>恢复继承全局</button>
      </div>
    </section>

    <div id="settingsV2SubModal" class="v2-submodal-overlay" data-case="v2-submodal">
      <div class="v2-submodal-card" role="dialog" aria-modal="true" aria-labelledby="v2SubModalTitle">
        <header class="v2-submodal-head">
          <h4 id="v2SubModalTitle">编辑</h4>
          <button type="button" class="soft-btn is-sm v2-card-icon-btn" data-v2-submodal-close="1" aria-label="关闭编辑框">×</button>
        </header>
        <div class="v2-submodal-body"><p>编辑内容</p></div>
        <footer class="v2-submodal-foot">
          <button type="button" class="soft-btn" data-v2-submodal-close="1">取消</button>
          <button type="button" class="solid-btn btn-mono-primary" id="v2SubModalSaveBtn">保存</button>
        </footer>
      </div>
    </div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>按钮尺寸对齐夹具</title></head>
<body>
  <div id="globalSizeFixtures" data-case="global-size">
    <button type="button" class="soft-btn is-sm" data-global-size="soft-sm">全局小按钮</button>
    <button type="button" class="solid-btn is-sm" data-global-size="solid-sm">全局小主按钮</button>
    <button type="button" class="soft-btn is-xs" data-global-size="soft-xs">全局迷你按钮</button>
    <button type="button" class="solid-btn is-xs" data-global-size="solid-xs">全局迷你主按钮</button>
  </div>
  ${topbarFixtures}
  ${botsFixture}
  ${sheetFixtures}
  ${outsideFixtures}
</body>
</html>`;
}

// 在页面内采集全部夹具的可见按钮几何信息。
async function collectMetrics(page) {
  return page.evaluate(() => {
    const qsa = (selector, root = document) => Array.from(root.querySelectorAll(selector));
    const isVisible = element => {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const toRow = element => {
      const rect = element.getBoundingClientRect();
      return {
        text: String(element.textContent || '').trim().replace(/\s+/g, ' '),
        tag: element.tagName.toLowerCase(),
        className: String(element.className || ''),
        height: rect.height,
        width: rect.width,
        top: rect.top,
        left: rect.left,
      };
    };
    const readElements = (selector, root = document) => qsa(selector, root).filter(isVisible).map(toRow);
    const readButtons = (root, selector = 'button, a.soft-btn') => readElements(selector, root);
    const readContainers = selector => qsa(selector).map(container => ({
      tab: container.closest('[data-fixture-tab]')?.getAttribute('data-fixture-tab') || '',
      inPopover: Boolean(container.closest('#modelPopover')),
      buttons: readButtons(container),
    }));

    const botsRoot = document.querySelector('.sheet-panel.is-settings.is-settings-v2 .im-channels-block');
    const botsPanel = botsRoot ? botsRoot.closest('.sheet-panel') : null;

    return {
      globalButtons: qsa('#globalSizeFixtures [data-global-size]').filter(isVisible).map(element => {
        const rect = element.getBoundingClientRect();
        return {
          key: element.getAttribute('data-global-size') || '',
          text: String(element.textContent || '').trim(),
          tag: element.tagName.toLowerCase(),
          className: String(element.className || ''),
          height: rect.height,
        };
      }),
      topbar: readContainers('.sheet-panel.is-settings.is-settings-v2 .v2-pane-actions'),
      botsSoft: botsRoot ? readElements('.soft-btn.is-sm', botsRoot) : [],
      botsSolid: botsRoot ? readElements('.solid-btn.is-sm', botsRoot) : [],
      botsAll: botsRoot ? readElements('.soft-btn.is-sm, .solid-btn.is-sm', botsRoot) : [],
      botsCardEdit: botsPanel ? readElements('.v2-card-edit-btn', botsPanel) : [],
      containers: {
        extMarketActions: readContainers('#sheetBody .ext-market-card-actions'),
        channelFormQuotaActions: readContainers('#sheetBody .channel-form-head .quota-actions'),
        v2SubmodalFoot: readContainers('.v2-submodal-foot'),
        accountKeyForm: readContainers('#accountKeyForm .quota-actions'),
        ptyPasteForm: readContainers('#ptyPasteForm .quota-actions'),
        gwChips: readContainers('.gw-chips'),
        glmKeyForm: readContainers('#glmKeyForm > div'),
        kimiKeyForm: readContainers('#kimiKeyForm > div'),
        sectionToolbar: readContainers('#sheetBody .section-toolbar'),
        mcpActionRow: readContainers('#sheetBody .mcp-action-row'),
        chipGroup: readContainers('#sheetBody .chip-group'),
        cliCustomActions: readContainers('#sheetBody .cli-custom-actions'),
        cronInlineRow: readContainers('#sheetBody .cron-inline-row'),
        pluginInstallActions: readContainers('.plugin-install-actions'),
        cardActions: readContainers('#sheetBody .card-actions'),
        titleActions: readContainers('.title-actions'),
        modeProjectActions: readContainers('.mode-project-actions'),
        historyActions: readContainers('.history-actions'),
        dotsOverviewTools: readContainers('.dots-overview-bar .inbox-tools'),
        recRestoreActions: readContainers('.rec-restore-actions'),
      },
    };
  });
}

function formatButtons(buttons) {
  return buttons
    .map(button => `${button.text || '(无文字)'}[${button.tag}.${button.className}]=${button.height.toFixed(2)}px`)
    .join('、');
}

// 校验一组可见按钮等高，并在提供预期高度时校验每个按钮的绝对高度。
function assertHeights(label, buttons, options = {}) {
  const { expected, minCount = 2, requireDiff = true } = options;
  assert.ok(buttons.length >= minCount, `${label}：可见按钮数量 ${buttons.length} 少于预期 ${minCount}`);
  const heights = buttons.map(button => button.height);
  const min = Math.min(...heights);
  const max = Math.max(...heights);
  if (requireDiff) {
    assert.ok(
      max - min <= 0.5,
      `${label}：同组按钮高度差 ${(max - min).toFixed(2)}px 超过 0.5px（${formatButtons(buttons)}）`
    );
  }
  if (expected !== undefined) {
    for (const button of buttons) {
      assert.ok(
        Math.abs(button.height - expected) <= 0.5,
        `${label}：按钮「${button.text}」高度 ${button.height.toFixed(2)}px 与预期 ${expected}px 相差超过 0.5px`
      );
    }
  }
}

// 校验容器列表内每个操作栏的按钮高度。
function assertContainerHeights(label, containers, options = {}) {
  const { containerCount = 1, minCount = 2, expected, requireDiff = true } = options;
  assert.ok(
    containers.length >= containerCount,
    `${label}：匹配到的容器数量 ${containers.length} 少于预期 ${containerCount}`
  );
  containers.forEach((container, index) => {
    const suffix = container.tab
      ? `（${container.tab}）`
      : containers.length > 1
        ? `（第 ${index + 1} 个容器）`
        : '';
    assertHeights(label + suffix, container.buttons, { expected, minCount, requireDiff });
  });
}

// 三组光学材质验证主题：默认亮色、纸感暖白 + 青色自定义强调色、暗色。
const MATERIAL_THEMES = [
  { id: 'light', label: '默认亮色', preset: '', customAccent: false },
  {
    id: 'light',
    label: '纸感青色自定义',
    preset: 'paper',
    customAccent: true,
    accent: '#469b99',
    accentInk: '#171410',
  },
  { id: 'dark', label: '暗色', preset: '', customAccent: false },
];

// 将 rgb()/rgba() 或 color(srgb ...) 计算色解析为 0-255 通道数组，用于比较与 WCAG 相对亮度计算。
function parseRgbColor(text) {
  const raw = String(text || '').trim();
  const rgbMatch = raw.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (rgbMatch) return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
  const srgbMatch = raw.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
  if (srgbMatch) return [1, 2, 3].map(index => Number(srgbMatch[index]) * 255);
  assert.ok(false, `无法解析计算色值：${text}`);
}

// 按 WCAG 2.x 计算相对亮度与对比度。
function relativeLuminance(rgb) {
  const linear = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrastRatio(foreground, background) {
  const a = relativeLuminance(parseRgbColor(foreground));
  const b = relativeLuminance(parseRgbColor(background));
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// 在页面内切换主题并读取三组并排主次按钮的计算材质。
async function collectMaterialMetrics(page, theme) {
  return page.evaluate(async current => {
    const root = document.documentElement;
    root.removeAttribute('data-theme-preset');
    root.removeAttribute('data-custom-accent');
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-ink');
    root.setAttribute('data-theme', current.id);
    if (current.preset) root.setAttribute('data-theme-preset', current.preset);
    if (current.customAccent) {
      root.setAttribute('data-custom-accent', '1');
      root.style.setProperty('--accent', current.accent);
      root.style.setProperty('--accent-ink', current.accentInk);
    }
    // 等待两帧让主题属性与过渡结束，避免读到上一主题的过渡中间色。
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const pickByText = (selector, text) => {
      const nodes = Array.from(document.querySelectorAll(selector));
      return (
        nodes.find(node => String(node.textContent || '').trim().replace(/\s+/g, ' ') === text) || null
      );
    };
    // 将 color-mix 计算色（可能序列化为 color(srgb ...) 或 oklab(...)）经画布统一转为 rgb()。
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    const normalizeColor = value => {
      ctx.fillStyle = '#000';
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    };
    const read = element => {
      const style = getComputedStyle(element);
      return {
        text: String(element.textContent || '').trim().replace(/\s+/g, ' '),
        className: String(element.className || ''),
        background: normalizeColor(style.backgroundColor),
        color: normalizeColor(style.color),
        borderTopWidth: style.borderTopWidth,
        borderBottomWidth: style.borderBottomWidth,
        borderTopColor: normalizeColor(style.borderTopColor),
        fontWeight: style.fontWeight,
      };
    };
    const pairs = [
      {
        label: '工作流顶栏（Cron 速填器 / + 新建接力）',
        soft: pickByText('[data-fixture-tab="workflows"] .v2-pane-actions .soft-btn', 'Cron 速填器'),
        solid: pickByText('[data-fixture-tab="workflows"] .v2-pane-actions .solid-btn', '+ 新建接力'),
      },
      {
        label: 'Bots 顶栏（刷新状态 / 全部连通测试）',
        soft: pickByText('[data-fixture-tab="bots"] .v2-pane-actions .soft-btn', '刷新状态'),
        solid: pickByText('[data-fixture-tab="bots"] .v2-pane-actions .solid-btn', '全部连通测试'),
      },
      {
        label: '设置子弹窗底部（取消 / 保存）',
        soft: pickByText('.v2-submodal-foot .soft-btn', '取消'),
        solid: document.getElementById('v2SubModalSaveBtn'),
      },
    ];
    return pairs.map(pair => ({
      label: pair.label,
      soft: pair.soft ? read(pair.soft) : null,
      solid: pair.solid ? read(pair.solid) : null,
    }));
  }, theme);
}

// 校验三主题下的淡彩描边材质、非满铺实心与 WCAG 文字对比度。
async function verifyMaterialThemes(page, viewport) {
  const summaries = [];
  for (const theme of MATERIAL_THEMES) {
    const pairs = await collectMaterialMetrics(page, theme);
    const failures = [];
    const measured = [];
    for (const pair of pairs) {
      try {
        assert.ok(pair.soft && pair.solid, `${pair.label} 缺少并排主次按钮夹具`);
        for (const button of [pair.soft, pair.solid]) {
          assert.equal(button.borderTopWidth, '1px', `${pair.label}「${button.text}」上边框应为 1px`);
          assert.equal(button.borderBottomWidth, '1px', `${pair.label}「${button.text}」下边框应为 1px`);
          assert.equal(button.fontWeight, '500', `${pair.label}「${button.text}」字重应为 500`);
          assert.notEqual(button.borderTopColor, 'rgba(0, 0, 0, 0)', `${pair.label}「${button.text}」描边不可透明`);
        }
        const solidBg = parseRgbColor(pair.solid.background);
        const softBg = parseRgbColor(pair.soft.background);
        const roundedSolidBg = solidBg.map(Math.round);
        assert.notDeepEqual(roundedSolidBg, [70, 155, 153], `${pair.label} .solid-btn 不得回退为青色满铺实心 rgb(70, 155, 153)`);
        assert.notDeepEqual(roundedSolidBg, [20, 24, 36], `${pair.label} .solid-btn 不得回退为深色满铺实心 rgb(20, 24, 36)`);
        const maxChannelDelta = Math.max(...solidBg.map((value, index) => Math.abs(value - softBg[index])));
        assert.ok(
          maxChannelDelta >= 4,
          `${pair.label} .solid-btn 背景 ${pair.solid.background} 与相邻 .soft-btn 背景 ${pair.soft.background} 区分不足（最大通道差 ${maxChannelDelta}）`
        );
        const ratio = contrastRatio(pair.solid.color, pair.solid.background);
        assert.ok(
          ratio >= 4.5,
          `${pair.label} .solid-btn 文字 ${pair.solid.color} 对背景 ${pair.solid.background} 对比度 ${ratio.toFixed(2)} 低于 4.5`
        );
        measured.push({
          label: pair.label,
          background: pair.solid.background,
          borderColor: pair.solid.borderTopColor,
          color: pair.solid.color,
          ratio,
        });
      } catch (error) {
        failures.push(`${pair.label}：${error.message || error}`);
      }
    }
    assert.deepEqual(
      failures,
      [],
      `视口 ${viewport.name} ${viewport.width}x${viewport.height} 主题「${theme.label}」光学材质校验失败（${failures.length} 项）：\n${failures.join('\n')}`
    );
    const detail = measured
      .map(
        item =>
          `${item.label} 背景=${item.background} 边框=${item.borderColor} 字色=${item.color} 对比度=${item.ratio.toFixed(2)}`
      )
      .join('｜');
    summaries.push(`${theme.label}：${detail}`);
  }
  return summaries;
}

// 校验单个视口下的全部几何断言，并聚合该视口所有失败项。
function verifyViewport(viewport, metrics) {
  const failures = [];
  const check = (label, fn) => {
    try {
      fn();
    } catch (error) {
      failures.push(`${label}：${error.message || error}`);
    }
  };

  check('全局尺寸类', () => {
    const pick = key => metrics.globalButtons.filter(button => button.key === key);
    const softSm = pick('soft-sm');
    const solidSm = pick('solid-sm');
    const softXs = pick('soft-xs');
    const solidXs = pick('solid-xs');
    assert.ok(softSm.length >= 1 && solidSm.length >= 1, '缺少全局 .is-sm 主次按钮夹具');
    assert.ok(softXs.length >= 1 && solidXs.length >= 1, '缺少全局 .is-xs 主次按钮夹具');
    assertHeights('全局 .soft-btn.is-sm 与 .solid-btn.is-sm', [...softSm, ...solidSm], {
      expected: 28,
      minCount: 2,
    });
    assertHeights('全局 .soft-btn.is-xs 与 .solid-btn.is-xs', [...softXs, ...solidXs], {
      expected: 22,
      minCount: 2,
    });
  });

  check('设置 V2 顶栏七页签', () => {
    const tabs = metrics.topbar.map(container => container.tab).filter(Boolean);
    for (const tab of TOPBAR_TABS) {
      assert.ok(tabs.includes(tab), `设置 V2 顶栏缺少页签夹具：${tab}`);
    }
    assertContainerHeights('设置 V2 顶栏 .v2-pane-actions', metrics.topbar, {
      containerCount: TOPBAR_TABS.length,
      minCount: 2,
      expected: 32,
    });
  });

  check('设置 V2 Bots 内容区', () => {
    assert.ok(metrics.botsSoft.length >= 1, 'Bots 内容区缺少 .soft-btn.is-sm 夹具');
    assert.ok(metrics.botsSolid.length >= 1, 'Bots 内容区缺少 .solid-btn.is-sm 夹具');
    assert.ok(metrics.botsCardEdit.length >= 1, 'Bots 同页缺少 .v2-card-edit-btn 夹具');
    assertHeights('Bots 内容区 .soft-btn.is-sm', metrics.botsSoft, { expected: 30, minCount: 1 });
    assertHeights('Bots 内容区 .solid-btn.is-sm', metrics.botsSolid, { expected: 30, minCount: 1 });
    assertHeights('Bots 内容区全部小号按钮', metrics.botsAll, { expected: 30, minCount: 2 });
    assertHeights('Bots 同页 .v2-card-edit-btn', metrics.botsCardEdit, { expected: 30, minCount: 1 });
  });

  check('扩展中心市场卡片', () => {
    assertContainerHeights('扩展中心市场卡片 .ext-market-card-actions', metrics.containers.extMarketActions, {
      expected: 28,
      minCount: 2,
    });
  });

  check('渠道表单头小按钮', () => {
    const containers = metrics.containers.channelFormQuotaActions;
    assert.ok(containers.length >= 1, '缺少 .channel-form-head .quota-actions 夹具');
    containers.forEach(container => {
      assert.ok(container.buttons.length >= 2, '渠道表单头 .quota-actions 可见按钮少于 2 个');
      for (const button of container.buttons) {
        assert.match(button.className, /\bsoft-btn\b/, '渠道表单头小按钮须保持 soft-btn 类');
        assert.match(button.className, /\bis-sm\b/, '渠道表单头小按钮须保持 is-sm 类');
      }
      assertHeights('渠道表单头 .quota-actions .soft-btn.is-sm', container.buttons, {
        expected: 28,
        minCount: 2,
      });
    });
  });

  const sameRowCases = [
    { label: '.v2-submodal-foot（取消 + 保存）', key: 'v2SubmodalFoot', minCount: 2 },
    { label: '#accountKeyForm .quota-actions（保存密钥 + 清除密钥）', key: 'accountKeyForm', minCount: 2 },
    { label: '#ptyPasteForm .quota-actions（取消 + 发送到终端）', key: 'ptyPasteForm', minCount: 2 },
    { label: '.gw-chips（确认挂载 + 取消）', key: 'gwChips', minCount: 2 },
    { label: '#glmKeyForm 操作行（清除已存密钥 + 保存并同步配额）', key: 'glmKeyForm', minCount: 2 },
    { label: '#kimiKeyForm 操作行（清除密钥 + 保存密钥）', key: 'kimiKeyForm', minCount: 2 },
    { label: '#sheetBody .section-toolbar（探测并导入本机 MCP + 新建 MCP + 刷新发现）', key: 'sectionToolbar', minCount: 3 },
    {
      label: '#sheetBody .mcp-action-row（试跑预览 + 保存 + 取消 + 同步到各 CLI）',
      key: 'mcpActionRow',
      minCount: 4,
    },
    { label: '#sheetBody .chip-group（未选中 soft-btn chip + 选中 solid-btn chip）', key: 'chipGroup', expected: 32, minCount: 2 },
    { label: '#sheetBody .cli-custom-actions（登记 + 取消）', key: 'cliCustomActions', minCount: 2 },
    { label: 'Cron 速填器动作栏 .cron-inline-row（创建定时任务 + 管理全部定时任务）', key: 'cronInlineRow', minCount: 2 },
    {
      label: '.plugin-install-actions（校验 + 安装）',
      key: 'pluginInstallActions',
      expected: viewport.expectedPluginHeight,
      minCount: 2,
    },
    { label: '#sheetBody .card-actions（保存 + 取消）', key: 'cardActions', minCount: 2 },
    { label: '.title-actions（AI 生成标题 + 保存）', key: 'titleActions', minCount: 2 },
    { label: '.mode-project-actions（普通容器与 #modelPopover）', key: 'modeProjectActions', expected: 32, minCount: 2, containerCount: 2 },
    { label: '.history-actions（更早消息 + 插入引用）', key: 'historyActions', expected: 34, minCount: 2 },
    {
      label: '.dots-overview-bar .inbox-tools（Cron 自然语言速填 + 刷新 + 新建常驻任务）',
      key: 'dotsOverviewTools',
      expected: 30,
      minCount: 3,
    },
    { label: '.rec-restore-actions（取消 + 确认还原）', key: 'recRestoreActions', expected: 28, minCount: 2 },
  ];

  for (const item of sameRowCases) {
    check(item.label, () => {
      if (item.key === 'chipGroup') {
        const buttons = metrics.containers.chipGroup.flatMap(container => container.buttons);
        assert.ok(
          buttons.some(button => /\bsoft-btn\b/.test(button.className) && /\bchip\b/.test(button.className)),
          '预设胶囊组缺少未选中的 soft-btn chip'
        );
        assert.ok(
          buttons.some(button => /\bsolid-btn\b/.test(button.className) && /\bchip\b/.test(button.className)),
          '预设胶囊组缺少选中的 solid-btn chip'
        );
      }
      if (item.key === 'modeProjectActions') {
        const containers = metrics.containers.modeProjectActions;
        assert.ok(containers.some(container => !container.inPopover), '缺少普通 .mode-project-actions 容器');
        assert.ok(containers.some(container => container.inPopover), '缺少 #modelPopover .mode-project-actions 容器');
      }
      assertContainerHeights(item.label, metrics.containers[item.key], {
        containerCount: item.containerCount || 1,
        minCount: item.minCount,
        expected: item.expected,
      });
    });
  }

  assert.deepEqual(
    failures,
    [],
    `视口 ${viewport.name} ${viewport.width}x${viewport.height} 按钮尺寸校验失败（${failures.length} 项）：\n${failures.join('\n')}`
  );
}

function loadPlaywright() {
  const candidates = [
    process.env.BUTTON_SIZES_PLAYWRIGHT_MODULE,
    'playwright',
    path.join(ROOT, 'home', '.local', 'mcp-tools', 'node_modules', 'playwright'),
    '/data/apps/crewdeck-hub/home/.local/mcp-tools/node_modules/playwright',  // privacy-audit: ignore
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (_) {
      // 当前候选路径不可用时继续尝试下一个
    }
  }
  throw new Error('未找到 Playwright 模块，请检查本机 Playwright 安装路径');
}

function resolveChromium() {
  const candidates = [
    process.env.CHROMIUM_BIN,
    path.join(ROOT, 'bin', 'chromium'),
    '/data/apps/crewdeck-hub/bin/chromium',
    '/tmp/chromium',
  ].filter(Boolean);
  return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

// 启动真实无头 Chromium，在两个视口下依次注入真实样式并测量。
async function runBrowserMeasurements() {
  const { chromium } = loadPlaywright();
  const chromiumPath = resolveChromium();
  const cssSrc = fs.readFileSync(APP_CSS_PATH, 'utf8');
  const fixtureHtml = buildFixtureHtml();
  const passedSummary = [];
  let browser = null;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: chromiumPath || undefined,
      args: [
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-proxy-server',
        '--disable-background-networking',
      ],
      timeout: 20000,
    });

    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        await page.setContent(fixtureHtml, { waitUntil: 'load' });
        await page.addStyleTag({ content: cssSrc });
        await page.evaluate(() => {
          for (const animation of document.getAnimations()) {
            try {
              animation.finish();
            } catch (_) {
              // 无限循环动画无法结束，忽略即可
            }
          }
        });
        await page.evaluate(() => new Promise(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        }));
        const metrics = await collectMetrics(page);
        verifyViewport(viewport, metrics);
        const materialSummaries = await verifyMaterialThemes(page, viewport);
        for (const summary of materialSummaries) {
          console.log(`光学材质通过｜${viewport.name} ${viewport.width}x${viewport.height}｜${summary}`);
        }
        passedSummary.push(`${viewport.name} ${viewport.width}x${viewport.height}`);
        console.log(
          `几何测量通过｜${viewport.name} ${viewport.width}x${viewport.height}` +
            `｜设置 V2 顶栏 ${metrics.topbar.length} 个页签` +
            `｜Bots 小按钮 ${metrics.botsAll.length} 个` +
            `｜扩展卡片与渠道表单头保持 28px` +
            `｜18 组同排主次容器全部等高`
        );
      } finally {
        try {
          await context.close();
        } catch (_) {
          // 上下文关闭失败不覆盖主流程结果
        }
      }
    }

    console.log(`全部通过｜双视口（${passedSummary.join('、')}）按钮尺寸对齐回归校验完成`);
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
  }
}

async function main() {
  runStaticContracts();
  await runBrowserMeasurements();
}

main().catch(error => {
  console.error('失败｜' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
