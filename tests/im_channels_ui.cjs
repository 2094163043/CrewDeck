'use strict';
// IM 聊天通道：真实 headless Chromium、5 视口 / 双主题验收。
// 仅在本文件内运行：node /data/apps/tail-ai-hub/tests/im_channels_ui.cjs
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../static');

async function* scenario() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(test, label) {
    for (let i = 0; i < 200; i++) {
      if (test()) return;
      await sleep(20);
    }
    throw Error(typeof label === 'function' ? label() : label);
  }
  const one = (parent, sel) => { const el = parent.querySelector(sel); check(el, '找不到 ' + sel); return el; };
  const all = (parent, sel) => Array.from(parent.querySelectorAll(sel));
  const $ = id => document.getElementById(id);
  const block = () => one($('sheetBody'), '#imChannelsBlock');
  const panel = () => one(block(), '.im-channel-panel');
  const card = channel => one(block(), `.im-channel-panel[data-im-panel="${channel}"]`);
  const status = () => one(block(), '#imActionStatus').textContent.trim();
  const statusCalls = () => imUiCalls.filter(c => c.url.startsWith('/api/im/wechat/qr/status'));
  const configCalls = () => imUiCalls.filter(c => c.url === '/api/im/config' && c.method === 'POST');
  const lastConfigCall = () => configCalls().at(-1);
  function overflow(el, label) {
    check(el.scrollWidth <= el.clientWidth, `${label} 横向溢出 ${el.scrollWidth}>${el.clientWidth}`);
  }
  function visible(el) {
    const style = getComputedStyle(el);
    return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }
  async function tap(el, label, activate = true) {
    check(el && el.isConnected, label + ' 不存在');
    check(!el.disabled, label + ' 被禁用');
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await sleep(20);
    const r = el.getBoundingClientRect();
    check(r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1,
      `${label} 不在可视区域内 ${JSON.stringify({ left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:innerWidth, height:innerHeight })}`);
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    check(hit && (hit === el || el.contains(hit)), `${label} 点击被遮挡：${hit && hit.outerHTML.slice(0, 180)}`);
    if (activate) el.click();
    await sleep(activate ? 25 : 8);
  }
  async function tapSel(sel, label, parent = document) { await tap(one(parent, sel), label); }
  async function switchTab(channel, label) {
    await tapSel('[data-im-tab="' + channel + '"]', label + ' 切至 ' + channel, block());
    await until(() => panel().dataset.imPanel === channel, label + ' 面板未切换');
  }
  async function expandFold(selector, label) {
    const details = one(block(), selector);
    if (!details.open) await tapSel(selector + ' > summary', label);
    check(details.open, label + ' 未展开');
  }
  async function testToggles(channel, channelName, label) {
    for (const field of ['enabled', 'push_enabled', 'chat_enabled']) {
      const selector = `[data-im-toggle="${channel}"][data-im-field="${field}"]`;
      const before = one(block(), selector).getAttribute('aria-checked');
      const enabling = before === 'false';
      const expectedText = field === 'enabled' ? `${channelName}已${enabling ? '启用' : '停用'}`
        : field === 'push_enabled' ? (enabling ? '将接收任务推送' : '不再接收任务推送')
        : (enabling ? '允许双向对话' : '已关闭双向对话');
      const count = configCalls().length;
      await tapSel(selector, `${label} ${channel} ${field} 开关`);
      await until(() => configCalls().length === count + 1 && one(block(), selector).getAttribute('aria-checked') !== before && status().includes(expectedText), `${label} ${channel} ${field} 开关未更新：${status()}`);
      check(panel().dataset.imPanel === channel, `${label} ${channel} ${field} 开关导致面板切换`);
      check(lastConfigCall().body[channel][field] === enabling, `${label} ${channel} ${field} 请求体错误：` + JSON.stringify(lastConfigCall().body));
    }
  }
  async function openSettings(label) {
    if ((innerWidth <= 860 && !$('sidebar').classList.contains('is-mobile-open')) || $('sideSettingsBtn').getBoundingClientRect().left < 0) {
      await tapSel('#toggleSidebarBtn', label + ' 展开移动侧栏');
      await until(() => $('sideSettingsBtn').getBoundingClientRect().left >= 0, label + ' 移动侧栏未展开');
      await sleep(260);
      check($('sideSettingsBtn').getBoundingClientRect().left >= 0, label + ' 移动侧栏未展开');
    }
    await tapSel('#sideSettingsBtn', label + ' 打开设置');
    await until(() => !$('sheetOverlay').hidden && $('settingsPane')?.dataset.tab === 'general', label + ' 设置未打开');
    const navButtons = all($('sheetPanel'), '.settings-nav-list > button');
    check(navButtons.length === 6, label + ' 设置页签数量不是 6：' + navButtons.length);
    const generalPane = $('settingsPane');
    check(!generalPane.querySelector('#imChannelsBlock'), label + ' 通用与外观不应包含 IM 通道区块');
    check(generalPane.querySelector('.settings-pane-head h3')?.textContent === '通用与外观', label + ' 通用与外观标题错误');
    await tapSel('[data-settings-tab="channels"]', label + ' 切至推送与通道');
    await until(() => $('settingsPane')?.dataset.tab === 'channels' && Boolean($('imChannelsBlock')) && $('pushSettingsBlock')?.nextElementSibling === $('imChannelsBlock'), label + ' 推送与通道未打开');
    check($('settingsPane').querySelector('.settings-pane-head h3')?.textContent === '推送与通道', label + ' 推送与通道标题错误');
    check(!$('imChannelsFold'), label + ' 新版通道区块不应残留 #imChannelsFold');
  }
  async function closeSettings(label) {
    await tapSel('#sheetCloseBtn', label + ' 关闭设置');
    check($('sheetOverlay').hidden, label + ' 设置弹窗未关闭');
  }
  async function setValue(selector, value, label) {
    const input = one(block(), selector);
    input.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(20);
  }
  async function visualAudit(label) {
    const sheet = $('sheetPanel');
    overflow(sheet, label + ' 整个设置弹窗');
    overflow(block(), label + ' #imChannelsBlock');
    overflow(one(block(), '.im-channel-tabs'), label + ' 通道页签');
    overflow(panel(), label + ' 通道面板');
    overflow(one(block(), '.im-pairing-bar'), label + ' 配对栏');
    check(all(block(), '.im-channel-tab').length === 3, label + ' 通道页签数量不是 3');
    check(all(block(), '.im-channel-panel').length === 1, label + ' 通道面板数量不是 1');
    const switches = all(block(), '.setting-switch');
    check(switches.length === 3, label + ' 通道开关数量不是 3：' + switches.length);
    for (const [index, el] of switches.entries()) {
      const rect = el.getBoundingClientRect();
      check(Math.abs(rect.width - 40) <= 0.5, `${label} 通道开关 ${index + 1} 宽度错误：${rect.width}`);
      check(Math.abs(rect.height - 22) <= 0.5, `${label} 通道开关 ${index + 1} 高度错误：${rect.height}`);
    }
    const pairingHead = one(block(), '.im-pairing-head');
    const pairingHeight = pairingHead.getBoundingClientRect().height;
    check(pairingHeight < 180, `${label} .im-pairing-head 高度异常：${pairingHeight}`);
    for (const el of all(block(), 'input, select, textarea')) {
      if (!visible(el)) continue;
      check(parseFloat(getComputedStyle(el).fontSize) >= 16, `${label} 可见表单控件字号 <16px：${el.id || el.name} (${getComputedStyle(el).fontSize})`);
    }
    // 每个按钮单独滚到视口中央，以真实命中测试排除遮挡、裁切和 pointer-events 问题。
    const buttons = all(block(), 'button:not(:disabled), summary').filter(visible);
    check(buttons.length >= 10, label + ' 交互按钮数量异常：' + buttons.length);
    for (const [index, el] of buttons.entries()) await tap(el, `${label} 可点击性 ${index + 1}/${buttons.length} ${el.textContent.trim().slice(0, 18) || el.tagName}`, false);
    overflow(sheet, label + ' 交互后的整个设置弹窗');
    overflow(block(), label + ' 交互后的 #imChannelsBlock');
    overflow(one(block(), '.im-channel-tabs'), label + ' 交互后的通道页签');
    overflow(panel(), label + ' 交互后的通道面板');
    overflow(one(block(), '.im-pairing-bar'), label + ' 交互后的配对栏');
  }

  const initialConfig = () => ({
    ok: true,
    leader: true,
    defaults: { engine: 'auto', workspace_dir: '/tmp/im-ui', permission_mode: 'auto' },
    pairing: { active: false, code: '', expires_at: 0 },
    channels: {
      wechat: { enabled: false, configured: false, push_enabled: true, chat_enabled: true, allow_users: [], push_target: '', base_url: 'https://ilinkai.weixin.qq.com' },
      feishu: { enabled: false, configured: false, app_secret_configured: false, push_enabled: true, chat_enabled: true, allow_users: [], push_target: '', push_target_type: 'open_id' },
      telegram: { enabled: false, configured: true, bot_token_configured: true, bot_token_masked: '1234:••••5678', push_enabled: true, chat_enabled: true, allow_users: [], push_target: '' }
    }
  });
  imUiMock.config = initialConfig();
  let qrSequence = 0;
  const qrSvg = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 24 24"><rect width="24" height="24" fill="white"/><path d="M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z" fill="black"/></svg>');
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = String(input), method = opts.method || 'GET';
    let body = null;
    try { body = opts.body ? JSON.parse(opts.body) : null; } catch (_) {}
    if (!url.startsWith('/api/')) return realFetch(input, opts);
    imUiCalls.push({ url, method, body });
    const json = data => Response.json(data);
    if (url === '/api/assistants') return json([{ id: 'general', name: '通用助手' }]);
    if (url === '/api/push/config') return json({});
    if (url === '/api/im/config' && method === 'GET') return json(structuredClone(imUiMock.config));
    if (url === '/api/im/config' && method === 'POST') {
      check(body && typeof body === 'object', 'IM 配置保存请求体不是对象');
      for (const [key, value] of Object.entries(body)) {
        if (key === 'defaults') imUiMock.config.defaults = { ...imUiMock.config.defaults, ...value };
        else if (imUiMock.config.channels[key]) {
          const old = imUiMock.config.channels[key];
          imUiMock.config.channels[key] = { ...old, ...value };
          if (value.app_secret) { imUiMock.config.channels[key].app_secret_configured = true; imUiMock.config.channels[key].configured = true; }
          if (value.clear_secret) { imUiMock.config.channels[key].app_secret_configured = false; imUiMock.config.channels[key].configured = false; }
          if (value.bot_token) { imUiMock.config.channels[key].bot_token_configured = true; imUiMock.config.channels[key].configured = true; }
          if (value.clear_token) { imUiMock.config.channels[key].bot_token_configured = false; imUiMock.config.channels[key].configured = false; }
        }
      }
      return json(structuredClone(imUiMock.config));
    }
    if (url === '/api/im/pair-code') return json({ ok: true, code: '739184', channel: 'any', expires_at: Math.floor(Date.now() / 1000) + 300 });
    if (url === '/api/im/verify') return json({ ok: true, message: `${body.channel === 'feishu' ? '飞书' : 'Telegram'}凭据验证通过（mock）。` });
    if (url === '/api/im/test') return json(imUiMock.testResponse || { ok: true, results: [{ channel: body.channel, ok: true, message: 'mock 测试发送成功' }] });
    if (url === '/api/im/wechat/qr/start') return json({ ok: true, qr_id: 'qr-ui-' + (++qrSequence), qrcode_svg: qrSvg, status: 'wait', message: '等待扫码' });
    if (url.startsWith('/api/im/wechat/qr/status')) {
      const index = statusCalls().length;
      if (index === 1) return json({ ok: true, qr_id: 'qr-ui-' + qrSequence, status: 'wait', message: '等待扫码' });
      if (index === 2) return json({ ok: true, qr_id: 'qr-ui-' + qrSequence, status: 'scaned', message: '已扫码，请在手机上确认登录。' });
      const confirmed = structuredClone(imUiMock.config);
      Object.assign(confirmed.channels.wechat, { configured: true, enabled: true, context_token_ready: true, ilink_bot_id: 'bot-ui-2026', ilink_user_id: 'wechat-user-42' });
      imUiMock.config = confirmed;
      return json({ ok: true, qr_id: 'qr-ui-' + qrSequence, status: 'confirmed', message: '微信登录已确认。', config: confirmed });
    }
    if (url === '/api/im/wechat/logout') return json(structuredClone(imUiMock.config));
    return json({});
  };

  sessionStorage.clear();
  state.activeThreadId = 'im-ui-thread';
  state.threads = [];
  state.messages = [];
  state.engines = [{ id: 'claude', name: 'Claude', logged_in: true, installed: true, preset_models: [{ id: 'claude-4', label: 'Claude 4' }] }];
  state.selectedEngine = 'claude';
  state.selectedModel = 'claude-4';
  state.selectedWorkspace = { dir: '/tmp/im-ui', path: '/tmp/im-ui', name: 'IM UI' };
  state.workspaceDir = '/tmp/im-ui';
  state.workspaces = [state.selectedWorkspace];
  state.uiPrefs.drawer_open = false;
  state.uiPrefs.drawer_pinned = false;
  bindEvents();
  syncControlsUI();
  overflow(document.documentElement, '首页');

  for (const [width, height, theme] of [[1440, 900, 'light'], [1024, 768, 'dark'], [820, 1180, 'light'], [390, 844, 'light'], [360, 780, 'dark']]) {
    const label = `${width}×${height} ${theme}`;
    yield { width, height };
    await until(() => innerWidth === width && innerHeight === height, label + ' 视口未切换');
    await sleep(350);
    document.documentElement.dataset.theme = theme;
    // 上一视口已在活动二维码状态下关闭弹窗；关闭动作应自动清空二维码与配对码定时器。
    if (!$('sheetOverlay').hidden) await closeSettings(label + ' 清理');
    if ($('sidebar').classList.contains('is-mobile-open')) {
      $('sidebarBackdrop').click();
      await sleep(320);
    }
    imUiMock.config = initialConfig();
    imUiMock.testResponse = null;
    imUiCalls.length = 0;
    qrSequence = 0;
    await loadImChannelsData(true);
    check(document.documentElement.dataset.theme === theme, label + ' 主题未应用');
    check(imUiPageErrors.length === 0, label + ' 前置 pageerror：' + imUiPageErrors.join(' | '));
    check(imUiConsoleErrors.length === 0, label + ' 前置 console error：' + imUiConsoleErrors.join(' | '));

    await openSettings(label);
    await until(() => all(block(), '.im-channel-tab').length === 3 && panel().dataset.imPanel === 'wechat' && !one(block(), '#imActionStatus').textContent.includes('正在读取'), label + ' IM 配置未加载');
    check($('pushSettingsBlock')?.nextElementSibling === block(), label + ' IM 区块未渲染在推送设置块下方');
    check(panel().dataset.imPanel === 'wechat', label + ' 默认未落在个人微信面板');

    // 已登录个人微信：未启用且令牌未就绪/过期时，必须先开启再发消息刷新。
    Object.assign(imUiMock.config.channels.wechat, {
      configured: true, enabled: false, context_token_ready: false, context_token_expired: false,
      ilink_bot_id: 'bot-ui-2026', ilink_user_id: 'wechat-user-42'
    });
    await loadImChannelsData(true);
    const tokenNote = () => one(card('wechat'), '[data-im-token-warning]').textContent.trim();
    check(tokenNote() === '通道未启用，请先开启上方启用开关，再向微信机器人发任意消息刷新上下文令牌', label + ' 未启用且令牌未就绪提示错误：' + tokenNote());
    imUiMock.config.channels.wechat.context_token_expired = true;
    await loadImChannelsData(true);
    check(tokenNote() === '通道未启用且上下文令牌已过期，请先开启上方启用开关，再向微信机器人发任意消息刷新', label + ' 未启用且令牌过期提示错误：' + tokenNote());
    imUiMock.config.channels.wechat.context_token_expired = false;
    imUiMock.config.channels.wechat.context_token_ready = true;
    await loadImChannelsData(true);
    check(tokenNote() === '上下文令牌正常', label + ' 未启用但令牌正常提示错误：' + tokenNote());
    imUiMock.config.channels.wechat.enabled = true;
    imUiMock.config.channels.wechat.context_token_ready = false;
    imUiMock.config.channels.wechat.context_token_expired = true;
    await loadImChannelsData(true);
    check(tokenNote() === '上下文令牌已过期，请在微信向机器人发任意消息刷新', label + ' 已启用且令牌过期提示被改变：' + tokenNote());
    imUiMock.config.channels.wechat.context_token_expired = false;
    await loadImChannelsData(true);
    check(tokenNote() === '上下文令牌尚未就绪，向微信机器人发任意消息可刷新', label + ' 已启用且令牌未就绪提示被改变：' + tokenNote());
    imUiMock.config.channels.wechat.context_token_ready = true;
    await loadImChannelsData(true);
    check(tokenNote() === '上下文令牌正常', label + ' 已启用且令牌正常提示错误：' + tokenNote());
    imUiMock.config = initialConfig();
    await loadImChannelsData(true);

    // 一次性配对码：6 位数字与复制按钮。
    await tapSel('[data-im-action="generate-pair"]', label + ' 生成一次性配对码');
    await until(() => one(block(), '.im-pair-code')?.textContent.trim() === '739184', label + ' 配对码未显示');
    check(/^\d{6}$/.test(one(block(), '.im-pair-code').textContent.trim()), label + ' 配对码不是 6 位数字');
    check(Boolean(one(block(), '[data-im-action="copy-pair"][data-im-code="739184"]')), label + ' 配对码复制按钮缺失');
    check(configCalls().length === 0, label + ' 配对码不应提交配置');

    // 个人微信：内联 SVG 二维码 -> wait -> scaned -> confirmed。
    await tap(one(card('wechat'), '[data-im-action="qr-start"]'), label + ' 个人微信扫码登录');
    await until(() => block().querySelector('.im-qr-image')?.complete, label + ' 二维码图片未加载');
    const qr = one(block(), '.im-qr-image');
    check(qr.src.startsWith('data:image/svg+xml;base64,'), label + ' 二维码不是内联 SVG data URI');
    check(qr.getBoundingClientRect().width > 0 && qr.getBoundingClientRect().height > 0 && qr.naturalWidth > 0 && qr.naturalHeight > 0, label + ' 二维码宽高为 0');
    const qrBox = one(block(), '.im-qr-box');
    const bg = getComputedStyle(qrBox).backgroundColor;
    check(bg === 'rgb(255, 255, 255)', label + ' .im-qr-box 不是白底：' + bg);
    await until(() => statusCalls().length >= 1 && one(block(), '[data-im-qr-hint]').textContent === '等待扫码', label + ' 未经历 wait 状态');
    await until(() => statusCalls().length >= 2 && one(block(), '[data-im-qr-hint]').textContent.includes('已扫码'), label + ' 未经历 scaned 状态');
    await until(() => statusCalls().length >= 3 && block().textContent.includes('bot-ui-2026') && block().textContent.includes('wechat-user-42'), label + ' confirmed 后 Bot ID / 绑定账号未展示');
    check(statusCalls().length === 3, label + ' confirmed 后仍继续轮询');
    check(!block().querySelector('.im-qr-box'), label + ' confirmed 后二维码未移除');
    check(one(card('wechat'), '[data-im-action="qr-start"]').textContent.trim() === '重新扫码', label + ' 重新扫码按钮缺失');
    check(one(card('wechat'), '[data-im-action="logout"]').textContent.trim() === '退出登录', label + ' 退出登录按钮缺失');
    check(status().includes('微信登录已确认'), label + ' 微信确认状态回执缺失：' + status());
    await expandFold('#imWechatAdvancedFold', label + ' 展开个人微信高级设置');
    const wechatBaseUrl = one(block(), '#imWechatBase_url');
    check(visible(wechatBaseUrl), label + ' #imWechatBase_url 不可见');
    check(parseFloat(getComputedStyle(wechatBaseUrl).fontSize) >= 16, label + ' #imWechatBase_url 字号 <16px');
    await testToggles('wechat', '个人微信', label);

    // 飞书：区域分段切换、草稿保持、白名单/推送目标、保存、验证与测试。
    await switchTab('feishu', label);
    await tapSel('[data-im-domain="lark"]', label + ' 选择 Lark 国际版');
    check(one(block(), '[data-im-domain="lark"]').getAttribute('aria-pressed') === 'true', label + ' Lark 区域未选中');
    check(one(block(), '#imFeishuDomain').value === 'lark', label + ' 飞书区域隐藏字段未切换为 lark');
    await tapSel('[data-im-domain="feishu"]', label + ' 切回飞书中国版');
    check(one(block(), '[data-im-domain="feishu"]').getAttribute('aria-pressed') === 'true' && one(block(), '#imFeishuDomain').value === 'feishu', label + ' 未切回飞书中国版');
    await setValue('#imFeishuAppId', 'cli_im_ui_2026', label + ' 飞书 App ID');
    await setValue('#imFeishuAppSecret', 'feishu-secret-2026', label + ' 飞书 App Secret');
    await switchTab('wechat', label + ' 暂离飞书');
    await switchTab('feishu', label + ' 返回飞书');
    check(one(block(), '#imFeishuAppId').value === 'cli_im_ui_2026', label + ' 飞书 App ID 草稿丢失');
    await expandFold('#imFeishuAdvancedFold', label + ' 展开飞书高级设置');
    await setValue('#imFeishuAllowUsers', 'ou_user_1, ou_user_2\nou_user_3', label + ' 飞书白名单');
    await setValue('#imFeishuPushTarget', 'oc_push_target', label + ' 飞书推送目标');
    await setValue('#imFeishuPushTargetType', 'chat_id', label + ' 飞书目标类型');
    const beforeFeishu = configCalls().length;
    await tapSel('[data-im-form="feishu"] [data-im-submit]', label + ' 保存飞书表单');
    await until(() => configCalls().length === beforeFeishu + 1 && status().includes('飞书配置已保存'), label + ' 飞书保存回执缺失');
    check(JSON.stringify(lastConfigCall().body.feishu) === JSON.stringify({ push_enabled: true, chat_enabled: true, allow_users: ['ou_user_1', 'ou_user_2', 'ou_user_3'], push_target: 'oc_push_target', domain: 'feishu', app_id: 'cli_im_ui_2026', push_target_type: 'chat_id', app_secret: 'feishu-secret-2026' }), label + ' 飞书保存请求体错误：' + JSON.stringify(lastConfigCall().body));
    check(one(block(), '#imFeishuAppId').value === 'cli_im_ui_2026' && one(block(), '#imFeishuPushTarget').value === 'oc_push_target', label + ' 飞书保存后表单未回填');
    const beforeVerify = imUiCalls.length;
    await tapSel('[data-im-form="feishu"] [data-im-action="verify"]', label + ' 验证飞书凭据');
    await until(() => imUiCalls.length > beforeVerify && status().includes('飞书凭据验证通过'), () => label + ' 飞书验证回执缺失；status=' + status() + '；calls=' + JSON.stringify(imUiCalls.slice(-6)));
    const verifyCall = imUiCalls.filter(c => c.url === '/api/im/verify').at(-1);
    check(JSON.stringify(verifyCall.body) === JSON.stringify({ channel: 'feishu', domain: 'feishu', app_id: 'cli_im_ui_2026' }), label + ' 飞书验证请求体错误：' + JSON.stringify(verifyCall.body));
    const beforeTest = imUiCalls.length;
    await tapSel('[data-im-form="feishu"] [data-im-action="test"]', label + ' 发送飞书测试');
    await until(() => imUiCalls.length > beforeTest && status().includes('测试已发送：飞书'), label + ' 飞书测试回执缺失');
    check(JSON.stringify(imUiCalls.filter(c => c.url === '/api/im/test').at(-1).body) === JSON.stringify({ channel: 'feishu' }), label + ' 飞书测试请求体错误');

    // 失败响应无顶层 error 时也必须展示 results[].error，而非兜底文案。
    imUiMock.testResponse = { ok: false, results: [{ channel: 'wechat', ok: false, error: '个人微信尚未启用且上下文令牌缺失，请先开启上方启用开关，再在微信中向机器人发送任意消息刷新' }] };
    await switchTab('wechat', label + ' 微信失败详情');
    await tap(one(card('wechat'), '[data-im-action="test"]'), label + ' 微信测试失败');
    check(status() === '个人微信：个人微信尚未启用且上下文令牌缺失，请先开启上方启用开关，再在微信中向机器人发送任意消息刷新', label + ' 微信 results 失败详情被吞：' + status());
    imUiMock.testResponse = { ok: false, error: '顶层摘要不应覆盖明细', results: [
      { channel: 'wechat', ok: false, error: '微信具体失败原因' },
      { channel: 'feishu', ok: false, error: '飞书具体失败原因' }
    ] };
    await tapSel('[data-im-action="test"][data-im-test-channel="all"]', label + ' 全部测试失败', block());
    check(status() === '个人微信：微信具体失败原因；飞书：飞书具体失败原因', label + ' all 测试未展示具体原因：' + status());
    check(!/all/i.test(status()), label + ' all 测试出现裸英文 all：' + status());
    imUiMock.testResponse = { ok: false, error: '无失败明细时的顶层摘要' };
    await tapSel('[data-im-action="test"][data-im-test-channel="all"]', label + ' 测试顶层摘要回退', block());
    check(status() === '无失败明细时的顶层摘要', label + ' 无失败明细时未回退顶层摘要：' + status());
    imUiMock.testResponse = null;
    await switchTab('feishu', label + ' 返回飞书');
    await testToggles('feishu', '飞书', label);

    // Telegram：填写保存 -> 清除 -> placeholder 与 clear_token 提交。
    await switchTab('telegram', label);
    await setValue('#imTelegramBotToken', '987654:telegram-ui-token', label + ' Telegram Token');
    await expandFold('#imTelegramAdvancedFold', label + ' 展开 Telegram 高级设置');
    await setValue('#imTelegramProxyUrl', 'http://127.0.0.1:7890', label + ' Telegram 代理');
    await setValue('#imTelegramAllowUsers', '-1001234, 5588', label + ' Telegram 白名单');
    await setValue('#imTelegramPushTarget', '-1001234', label + ' Telegram 推送目标');
    const beforeTelegram = configCalls().length;
    await tapSel('[data-im-form="telegram"] [data-im-submit]', label + ' 保存 Telegram 表单');
    await until(() => configCalls().length === beforeTelegram + 1 && status().includes('Telegram配置已保存'), label + ' Telegram 保存回执缺失');
    check(lastConfigCall().body.telegram.bot_token === '987654:telegram-ui-token' && lastConfigCall().body.telegram.push_target === '-1001234' && lastConfigCall().body.telegram.proxy_url === 'http://127.0.0.1:7890' && lastConfigCall().body.telegram.allow_users.join('|') === '-1001234|5588', label + ' Telegram 保存请求体错误：' + JSON.stringify(lastConfigCall().body));
    await tapSel('[data-im-form="telegram"] [data-im-action="clear-secret"]', label + ' 清除 Telegram Token');
    check(one(block(), '#imTelegramBotToken').placeholder === '保存后清除已配置 Token', label + ' Telegram 清除后 placeholder 错误');
    check(one(block(), '#imTelegramBotToken').value === '', label + ' Telegram 清除后输入框未清空');
    const beforeClear = configCalls().length;
    await tapSel('[data-im-form="telegram"] [data-im-submit]', label + ' 保存 Telegram 清除');
    await until(() => configCalls().length === beforeClear + 1 && status().includes('Telegram配置已保存'), label + ' Telegram 清除未保存');
    check(lastConfigCall().body.telegram.clear_token === true && !('bot_token' in lastConfigCall().body.telegram), label + ' Telegram 未提交 clear_token：' + JSON.stringify(lastConfigCall().body));
    await testToggles('telegram', 'Telegram', label);

    // 默认路由：展开折叠区、三个下拉字号与保存回执。
    await expandFold('#imDefaultsFold', label + ' 展开默认路由');
    for (const selector of ['#imDefaultEngine', '#imDefaultWorkspace', '#imDefaultPermissionMode']) {
      check(parseFloat(getComputedStyle(one(block(), selector)).fontSize) >= 16, `${label} ${selector} 字号 <16px`);
    }
    const beforeDefaults = configCalls().length;
    await tapSel('[data-im-submit="defaults"]', label + ' 保存默认路由');
    await until(() => configCalls().length === beforeDefaults + 1 && status().includes('默认路由已保存'), label + ' 默认路由保存回执缺失');

    await switchTab('wechat', label + ' 回个人微信做视觉审计');
    await visualAudit(label);
    check(imUiPageErrors.length === 0, label + ' pageerror：' + imUiPageErrors.join(' | '));
    check(imUiConsoleErrors.length === 0, label + ' console error：' + imUiConsoleErrors.join(' | '));

    // 在活动二维码状态下关闭设置，等待超过 2.5s 轮询周期，确认零新增状态请求。
    await tap(one(card('wechat'), '[data-im-action="qr-start"]'), label + ' 重新扫码以验证关闭后停止轮询');
    await until(() => block().querySelector('.im-qr-image')?.complete, label + ' 关闭前二维码未显示');
    const beforeClose = statusCalls().length;
    await closeSettings(label + ' 关闭活动二维码');
    await sleep(2900);
    check(statusCalls().length === beforeClose, label + ' 关闭设置后微信二维码仍发请求：' + beforeClose + ' -> ' + statusCalls().length);
    // 关闭设置必须清空 imQrState；重开切到 channels 不得显示轮询已停止的僵死二维码。
    await openSettings(label + ' 关闭后重开检查');
    check(!$('sheetBody').querySelector('.im-qr-image'), label + ' 关闭设置重开后残留僵死二维码');
    check(!$('sheetBody').querySelector('[data-im-action="qr-cancel"]'), label + ' 关闭设置重开后残留扫码操作');
    await closeSettings(label + ' 残留检查后关闭');
    check(imUiPageErrors.length === 0, label + ' 结束 pageerror：' + imUiPageErrors.join(' | '));
    check(imUiConsoleErrors.length === 0, label + ' 结束 console error：' + imUiConsoleErrors.join(' | '));
    console.log(`PASS ${label}：设置 6 页签与 channels 归位/三通道分段/布局字号命中/42×24 开关/配对码/微信二维码 wait→scaned→confirmed/飞书区域与草稿/Telegram clear_token/9 个开关/默认路由/关闭停止轮询且重开无僵死二维码 全通过`);
  }
}

const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const initMarker = '  init();';
if (!app.includes(initMarker)) throw Error('找不到 app.js init 注入点');
const script = app.replace(initMarker, () => `window.imUiScenario=(${scenario.toString()})(); Object.assign(globalThis,{state,bindEvents,syncControlsUI,loadImChannelsData});`);
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<head>', `<head><script>
window.imUiConsoleErrors=[];window.imUiPageErrors=[];window.imUiCalls=[];window.imUiMock={config:{},testResponse:null};
window.addEventListener('error',e=>window.imUiPageErrors.push(e.message||String(e.error)));
window.addEventListener('unhandledrejection',e=>window.imUiPageErrors.push('unhandledrejection: '+(e.reason?.message||e.reason)));
const imConsoleError=console.error.bind(console);console.error=(...args)=>{window.imUiConsoleErrors.push(args.map(String).join(' '));imConsoleError(...args);};
</script>`);
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  else if (url === '/static/app.js') res.writeHead(200, { 'content-type': 'application/javascript' }).end(script);
  else if (url === '/static/app.css') res.writeHead(200, { 'content-type': 'text/css' }).end(fs.readFileSync(path.join(root, 'app.css')));
  else res.writeHead(404).end();
});

async function runBrowser(origin) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'im-channels-ui-'));
  const bin = process.env.CHROMIUM_BIN || ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/tmp/chromium'].find(fs.existsSync) || 'chromium';
  const browser = spawn(bin, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--remote-debugging-pipe', '--window-size=1440,900', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => browser.kill('SIGKILL'), 180000);
  try {
    await once(browser, 'spawn');
    async function* replies() {
      let partial = '';
      for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
        const parts = (partial + chunk).split('\0'); partial = parts.pop();
        for (const item of parts) yield JSON.parse(item);
      }
    }
    const messages = replies(); let id = 0;
    async function call(method, params = {}, sessionId) {
      browser.stdio[3].write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0');
      while (true) {
        const { value, done } = await messages.next();
        if (done) throw Error('浏览器管道关闭 ' + method);
        if (value.id !== id) continue;
        if (value.error) throw Error(method + ' ' + value.error.message);
        return value.result;
      }
    }
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const dev = (method, params) => call(method, params, sessionId);
    async function evaluate(expression) {
      const result = await dev('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    await dev('Page.navigate', { url: origin });
    const readyDeadline = Date.now() + 15000;
    while (!await evaluate('Boolean(window.imUiScenario)')) {
      if (Date.now() > readyDeadline) throw Error('页面 15 秒内未初始化');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    let viewport = '';
    while (true) {
      const { value, done } = await evaluate('window.imUiScenario.next()').catch(err => { throw Error(viewport + ' ' + err.message); });
      if (done) {
        const errors = await evaluate('window.imUiPageErrors');
        if (errors.length) throw Error(errors.join(' | '));
        break;
      }
      if (value?.width) {
        viewport = `${value.width}×${value.height}`;
        await dev('Emulation.setDeviceMetricsOverride', { width: value.width, height: value.height, deviceScaleFactor: 1, mobile: value.width <= 1024 });
        await dev('Emulation.setTouchEmulationEnabled', { enabled: value.width <= 1024 });
      }
    }
    console.log('IM 聊天通道 5/5 视口 100% 全绿；pageerror=0，console error=0');
  } finally {
    browser.kill(); browser.stdio[3].destroy(); browser.stdio[4].destroy();
    await closed; clearTimeout(timer);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

server.listen(0, '127.0.0.1', async () => {
  try { await runBrowser(`http://127.0.0.1:${server.address().port}/`); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.close(); server.closeAllConnections(); }
});
