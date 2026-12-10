/**
 * 83_im_channels.js
 * IM 聊天通道设置模块。由构建脚本并入顶层 IIFE，不向 window 暴露业务入口。
 */

  const imChannelOrder = ['wechat', 'feishu', 'telegram'];
  const imChannelNames = { wechat: '个人微信', feishu: '飞书', telegram: 'Telegram', all: '已启用通道' };
  const imChannelMeta = {
    wechat: { title: '个人微信', subtitle: 'iLink 扫码登录' },
    feishu: { title: '飞书', subtitle: 'WebSocket 长连接' },
    telegram: { title: 'Telegram', subtitle: 'Bot API 长轮询' }
  };
  // 三通道图标保持内联，避免额外资源请求。
  const imChannelIcons = {
    wechat: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 4.5C5.9 4.5 3 7 3 10.1c0 1.8 1 3.4 2.5 4.4L4.8 17l2.6-1.3c.7.2 1.4.3 2.1.3"/><path d="M15.2 9.5c-3.2 0-5.8 2.2-5.8 4.9 0 2.7 2.6 4.9 5.8 4.9.7 0 1.4-.1 2-.3l2.3 1.1-.6-2.1c1.3-.9 2.1-2.2 2.1-3.6 0-2.7-2.6-4.9-5.8-4.9Z"/></svg>',
    feishu: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5 19.5 11 11 14.2 4 5.5Z"/><path d="M11 14.2 19.5 11 13.8 19.5 11 14.2Z"/><path d="M4 13.5 9.2 15.8 7 19.5 4 13.5Z"/></svg>',
    telegram: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 4.5 3.5 11.4l6.2 2.2L19 7l-6.7 8.4-.3 4.1 3.1-2.8 3.9 2.8L21 4.5Z"/></svg>'
  };
  const imQrIntervalMs = 2500;
  const imQrMaxWaitMs = 10 * 60 * 1000;
  let imChannelsData = null;
  let imChannelsRequest = null;
  let imChannelsLoading = false;
  let imChannelsLoaded = false;
  let imActionNotice = { text: '', isError: false };
  let imBusyKey = '';
  let imQrState = null;
  let imQrTimer = null;
  let imQrGeneration = 0;
  let imQrInFlight = false;
  let imPairTimer = null;
  let imLifecycleBound = false;
  // 通道页签、草稿与折叠态在重绘间保持，避免切换时丢失输入。
  let imActiveChannel = 'wechat';
  const imDraftStore = new Map();
  const imClearFlags = { feishuSecret: false, telegramToken: false };
  const imOpenFolds = new Set();
  const imDirtyFields = new Set();
  // 各表单参与脏状态比对的字段，顺序与保存请求体保持一致。
  const imFormFields = {
    wechat: ['allow_users', 'push_target', 'base_url'],
    feishu: ['domain', 'app_id', 'app_secret', 'allow_users', 'push_target', 'push_target_type'],
    telegram: ['bot_token', 'allow_users', 'push_target', 'proxy_url'],
    defaults: ['engine', 'workspace_dir', 'permission_mode']
  };
  const imFormKinds = ['wechat', 'feishu', 'telegram', 'defaults'];
  // 未保存拦截与批量保存展示用的表单名称。
  const imFormLabels = { wechat: '个人微信通道', feishu: '飞书通道', telegram: 'Telegram 通道', defaults: 'IM 默认对话路由' };

  function imEscape(value) {
    const text = String(value == null ? '' : value);
    if (typeof escapeHtml === 'function') return escapeHtml(text);
    return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function imQuery(selector, root) {
    if (typeof document === 'undefined' || !document) return null;
    return (root || document).querySelector(selector);
  }

  function imToast(message) {
    if (typeof showToast === 'function') showToast(message);
  }

  function imErrorMessage(error, fallback) {
    return String(error && error.message ? error.message : error || fallback || '操作失败，请重试');
  }

  async function imFetch(url, options) {
    if (typeof apiFetch !== 'function') throw new Error('接口请求功能尚未就绪');
    // apiFetch 已返回解析后的 JSON，失败会直接抛出 Error。
    return apiFetch(url, options || {});
  }

  function imPost(url, payload) {
    return imFetch(url, { method: 'POST', body: JSON.stringify(payload || {}) });
  }

  function imConfig() {
    const value = imChannelsData && typeof imChannelsData === 'object' ? imChannelsData : {};
    return {
      ...value,
      defaults: value.defaults && typeof value.defaults === 'object' ? value.defaults : {},
      pairing: value.pairing && typeof value.pairing === 'object' ? value.pairing : {},
      channels: value.channels && typeof value.channels === 'object' ? value.channels : {}
    };
  }

  function imChannel(channel) {
    const value = imConfig().channels[channel];
    return {
      enabled: false, push_enabled: true, chat_enabled: true, configured: false,
      allow_users: [], runtime: {}, ...(value && typeof value === 'object' ? value : {})
    };
  }

  function imRuntime(channel) {
    const value = imChannel(channel).runtime;
    return value && typeof value === 'object' ? value : {};
  }

  function imAllowUsers(channel) {
    const users = imChannel(channel).allow_users;
    return (Array.isArray(users) ? users : []).join('\n');
  }

  function imParseUsers(value) {
    return [...new Set(String(value || '').split(/[\s,，]+/).map(item => item.trim()).filter(Boolean))];
  }

  function imFormValue(form, name) {
    return String(form.elements[name]?.value ?? '').trim();
  }

  function imCurrentForm(channel) {
    return imQuery(`#imChannelsBlock form[data-im-form="${channel}"]`);
  }

  function imTitleId(channel) {
    return `im${channel[0].toUpperCase() + channel.slice(1)}Title`;
  }

  function imFormatTime(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '暂无';
    const date = new Date(number * 1000);
    if (Number.isNaN(date.getTime())) return '暂无';
    const now = new Date();
    const pad = item => String(item).padStart(2, '0');
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
      return `今天 ${clock}`;
    }
    return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
  }

  function imStatus(channel) {
    const config = imChannel(channel), runtime = imRuntime(channel);
    const status = String(runtime.status || '').toLowerCase();
    let label = '未连接', className = '';
    if (channel === 'wechat') {
      if (!config.configured) { label = '未登录'; className = ''; }
      else if (config.context_token_expired) { label = '上下文令牌已过期'; className = 'is-warn'; }
      else if (!config.enabled) { label = '已登录 · 未启用'; className = ''; }
      else if (runtime.connected) { label = '已连接'; className = 'is-ok'; }
      else if (status === 'error' || runtime.last_error) { label = '运行异常'; className = 'is-warn'; }
      else { label = '待连接'; className = 'is-warn'; }
    } else {
      if (runtime.connected) { label = '已连接'; className = 'is-ok'; }
      else if (status === 'error' || runtime.last_error) { label = '运行异常'; className = 'is-warn'; }
    }
    return `<span class="push-status-pill ${className}" data-im-status="${channel}">${label}</span>`;
  }

  function imTabState(channel) {
    const config = imChannel(channel), runtime = imRuntime(channel);
    const status = String(runtime.status || '').toLowerCase();
    if (status === 'error' || runtime.last_error) return { label: '运行异常', dot: 'is-warn' };
    if (channel === 'wechat') {
      if (!config.configured) return { label: '未登录', dot: '' };
      if (config.context_token_expired) return { label: '令牌过期', dot: 'is-warn' };
      if (runtime.connected) return { label: config.enabled ? '已连接' : '已登录', dot: config.enabled ? 'is-ok' : '' };
      if (!config.enabled) return { label: '已停用', dot: '' };
      return { label: '待连接', dot: 'is-warn' };
    }
    const configured = channel === 'feishu'
      ? Boolean(config.app_id && config.app_secret_configured)
      : Boolean(config.bot_token_configured);
    if (runtime.connected) return { label: '已连接', dot: 'is-ok' };
    if (!config.enabled) return { label: '未启用', dot: '' };
    return { label: configured ? '待连接' : '未配置', dot: configured ? 'is-warn' : '' };
  }

  function imRuntimeNote(channel) {
    const runtime = imRuntime(channel);
    if (runtime.last_error) {
      const at = imFormatTime(runtime.last_error_at);
      const suffix = at === '暂无' ? '' : `（${at}）`;
      return `<p class="im-channel-note is-error" data-im-runtime-note="${channel}">最近错误：${imEscape(runtime.last_error)}${suffix}</p>`;
    }
    if (!runtime.last_ok_at) return '';
    return `<p class="im-channel-note" data-im-runtime-note="${channel}">最近成功：${imFormatTime(runtime.last_ok_at)}</p>`;
  }

  function imTabButton(channel) {
    const active = channel === imActiveChannel;
    const state = imTabState(channel);
    return `<button type="button" role="tab" class="im-channel-tab${active ? ' is-active' : ''}" data-im-tab="${channel}" aria-selected="${active ? 'true' : 'false'}"><span class="im-tab-icon is-${channel}">${imChannelIcons[channel]}</span><span class="im-tab-copy"><span class="im-tab-name">${imEscape(imChannelNames[channel])}</span><span class="im-tab-state"><i class="im-dot ${state.dot}"></i>${imEscape(state.label)}</span></span></button>`;
  }

  function imPanelHead(channel) {
    const config = imChannel(channel), meta = imChannelMeta[channel];
    return `<div class="im-panel-head">
      <div class="im-panel-brand"><span class="im-channel-icon is-${channel}">${imChannelIcons[channel]}</span><div class="im-panel-copy"><h5 id="${imTitleId(channel)}">${imEscape(meta.title)}</h5><p>${imEscape(meta.subtitle)}</p></div></div>
      <div class="im-panel-head-actions">${imStatus(channel)}<button type="button" class="setting-switch" role="switch" aria-checked="${config.enabled ? 'true' : 'false'}" aria-label="启用${imEscape(meta.title)}" data-im-toggle="${channel}" data-im-field="enabled" data-im-value="${!config.enabled}"><span class="switch-thumb"></span></button></div>
    </div>`;
  }

  function imCapItem(channel, field, label, checked) {
    return `<div class="im-cap-item"><span class="im-cap-label">${imEscape(label)}</span><button type="button" class="setting-switch" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-label="${imEscape(label)}" data-im-toggle="${channel}" data-im-field="${field}" data-im-value="${!checked}"><span class="switch-thumb"></span></button></div>`;
  }

  function imCapRow(channel) {
    const config = imChannel(channel);
    return `<div class="im-cap-row">${imCapItem(channel, 'push_enabled', '接收任务推送', config.push_enabled !== false)}${imCapItem(channel, 'chat_enabled', '允许双向对话', config.chat_enabled !== false)}</div>`;
  }

  function imQrImage() {
    if (!imQrState) return '';
    // 仅接受内联 SVG 数据，避免后端返回外部地址时产生外链请求。
    if (!/^data:image\/svg\+xml;base64,[A-Za-z0-9+\/=\r\n]+$/.test(String(imQrState.svg || ''))) {
      return `<div class="im-qr-box"><p class="im-channel-note is-error">二维码内容无效，请重新扫码。</p><button type="button" class="soft-btn is-sm" data-im-action="qr-cancel">取消扫码</button></div>`;
    }
    return `<div class="im-qr-box"><img class="im-qr-image" src="${imEscape(imQrState.svg)}" alt="个人微信登录二维码" width="220" height="220" /><p class="im-channel-note" data-im-qr-hint>${imEscape(imQrState.message || '请使用个人微信扫码，并在手机上确认登录。')}</p><button type="button" class="soft-btn is-sm" data-im-action="qr-cancel">取消扫码</button></div>`;
  }

  function renderImWechatLogin() {
    const config = imChannel('wechat');
    if (imQrState) {
      return `<div class="im-login-card" data-im-qr-panel>${imQrImage()}</div>`;
    }
    if (config.configured) {
      const expired = Boolean(config.context_token_expired);
      const ready = Boolean(config.context_token_ready);
      const noteText = expired
        ? '上下文令牌已过期，请在微信向机器人发任意消息刷新'
        : ready ? '上下文令牌正常' : '上下文令牌尚未就绪，向微信机器人发任意消息可刷新';
      const noteClass = expired ? ' is-error' : ready ? ' is-ok' : '';
      return `<div class="im-login-card im-account-card" data-im-login-info>
        <div class="im-kv-list">
          <div class="im-kv-row"><span>绑定账号</span><code class="mono">${imEscape(config.ilink_user_id || '未提供')}</code></div>
          <div class="im-kv-row"><span>Bot ID</span><code class="mono">${imEscape(config.ilink_bot_id || '未提供')}</code></div>
        </div>
        <p class="im-token-note${noteClass}" data-im-token-warning>${imEscape(noteText)}</p>
        <div class="im-form-actions"><button type="button" class="soft-btn is-sm is-accent" data-im-action="qr-start">重新扫码</button><button type="button" class="soft-btn is-sm" data-im-action="test" data-im-channel="wechat" data-im-test-channel="wechat">发送测试</button><button type="button" class="soft-btn is-sm is-danger" data-im-action="logout">退出登录</button></div>
      </div>`;
    }
    return `<div class="im-login-card im-login-empty" data-im-login-info><p>扫码绑定个人微信，即可接收任务提醒并远程发指令。</p><div class="im-form-actions"><button type="button" class="soft-btn is-sm is-accent" data-im-action="qr-start">扫码登录</button></div></div>`;
  }

  function renderImWechatForm() {
    const channel = 'wechat', config = imChannel(channel);
    const count = imParseUsers(imAllowUsers(channel)).length;
    return `<form class="im-form" data-im-form="wechat"><details id="imWechatAdvancedFold" class="setting-fold im-sub-fold"><summary><span>白名单与高级设置</span><span class="im-fold-meta">${count ? `白名单 ${count} 人` : '默认配置'}</span></summary><div class="im-sub-fold-body"><div class="im-form-grid">
      <label class="im-field im-field-wide"><span class="im-field-label">白名单账号</span><textarea class="clean-input" id="imWechatAllowUsers" name="allow_users" rows="2" placeholder="填写允许使用机器人的微信账号 ID，逗号或换行分隔" data-im-input="allow_users">${imEscape(imAllowUsers(channel))}</textarea></label>
      <label class="im-field"><span class="im-field-label">默认推送目标</span><input class="clean-input" id="imWechatPushTarget" name="push_target" value="${imEscape(config.push_target || '')}" autocomplete="off" data-im-input="push_target" /></label>
      <label class="im-field"><span class="im-field-label">iLink 服务地址</span><input class="clean-input" id="imWechatBase_url" name="base_url" type="url" inputmode="url" autocomplete="off" value="${imEscape(config.base_url || 'https://ilinkai.weixin.qq.com')}" placeholder="https://ilinkai.weixin.qq.com" data-im-input="base_url" /></label>
    </div><div class="im-form-actions"><button type="submit" class="soft-btn is-sm is-accent" data-im-submit="wechat">保存配置</button></div></div></details></form>`;
  }

  function renderImFeishuBody() {
    const channel = 'feishu', config = imChannel(channel);
    const domain = config.domain === 'lark' ? 'lark' : 'feishu';
    const targetType = config.push_target_type === 'chat_id' ? 'chat_id' : 'open_id';
    const secretConfigured = Boolean(config.app_secret_configured);
    const secretPlaceholder = imClearFlags.feishuSecret
      ? '保存后清除已配置密钥'
      : secretConfigured ? (config.app_secret_masked || '已配置，留空保持不变') : '填写飞书应用密钥';
    const count = imParseUsers(imAllowUsers(channel)).length;
    return `<form class="im-form" data-im-form="feishu">
      <div class="im-form-grid">
        <div class="im-field"><span class="im-field-label">服务区域</span><input type="hidden" id="imFeishuDomain" name="domain" value="${domain}" data-im-input="domain" /><div class="setting-seg im-domain-seg" role="group" aria-label="飞书服务区域"><button type="button" data-im-domain="feishu" aria-pressed="${domain === 'feishu'}">飞书中国版</button><button type="button" data-im-domain="lark" aria-pressed="${domain === 'lark'}">Lark 国际版</button></div></div>
        <label class="im-field"><span class="im-field-label">App ID</span><input class="clean-input" id="imFeishuAppId" name="app_id" autocomplete="off" value="${imEscape(config.app_id || '')}" data-im-input="app_id" /></label>
        <div class="im-field im-field-wide"><span class="im-field-label">App Secret</span><div class="im-secret-wrap"><input class="clean-input" id="imFeishuAppSecret" name="app_secret" type="password" autocomplete="new-password" value="" placeholder="${imEscape(secretPlaceholder)}" data-im-input="app_secret" /><button type="button" class="im-clear-btn" data-im-action="clear-secret" data-im-channel="feishu"${secretConfigured && !imClearFlags.feishuSecret ? '' : ' disabled'}>清除</button></div></div>
      </div>
      <div class="im-form-actions"><button type="submit" class="soft-btn is-sm is-accent" data-im-submit="feishu">保存配置</button><button type="button" class="soft-btn is-sm" data-im-action="verify" data-im-channel="feishu">验证凭据</button><button type="button" class="soft-btn is-sm" data-im-action="test" data-im-channel="feishu" data-im-test-channel="feishu">发送测试</button></div>
      <details id="imFeishuAdvancedFold" class="setting-fold im-sub-fold"><summary><span>白名单与推送目标</span><span class="im-fold-meta">${count ? `白名单 ${count} 人` : '配对后自动写入'}</span></summary><div class="im-sub-fold-body"><div class="im-form-grid">
        <label class="im-field im-field-wide"><span class="im-field-label">白名单</span><textarea class="clean-input" id="imFeishuAllowUsers" name="allow_users" rows="2" placeholder="填写允许与机器人对话的 open_id 或 chat_id，逗号或换行分隔" data-im-input="allow_users">${imEscape(imAllowUsers(channel))}</textarea></label>
        <label class="im-field"><span class="im-field-label">默认推送目标 ID</span><input class="clean-input" id="imFeishuPushTarget" name="push_target" value="${imEscape(config.push_target || '')}" autocomplete="off" data-im-input="push_target" /></label>
        <label class="im-field"><span class="im-field-label">目标类型</span><select class="clean-input" id="imFeishuPushTargetType" name="push_target_type" data-im-input="push_target_type"><option value="open_id"${targetType === 'open_id' ? ' selected' : ''}>open_id（用户）</option><option value="chat_id"${targetType === 'chat_id' ? ' selected' : ''}>chat_id（群组）</option></select></label>
      </div><p class="im-field-tip">使用下方配对码向机器人发送 /pair 可自动写入白名单与默认推送目标。</p></div></details>
    </form>`;
  }

  function renderImTelegramBody() {
    const channel = 'telegram', config = imChannel(channel);
    const tokenConfigured = Boolean(config.bot_token_configured);
    const tokenPlaceholder = imClearFlags.telegramToken
      ? '保存后清除已配置 Token'
      : tokenConfigured ? (config.bot_token_masked || '已配置，留空保持不变') : '填写 Telegram Bot Token';
    const count = imParseUsers(imAllowUsers(channel)).length;
    return `<form class="im-form" data-im-form="telegram">
      <div class="im-form-grid">
        <div class="im-field im-field-wide"><span class="im-field-label">Bot Token</span><div class="im-secret-wrap"><input class="clean-input" id="imTelegramBotToken" name="bot_token" type="password" autocomplete="new-password" value="" placeholder="${imEscape(tokenPlaceholder)}" data-im-input="bot_token" /><button type="button" class="im-clear-btn" data-im-action="clear-secret" data-im-channel="telegram"${tokenConfigured && !imClearFlags.telegramToken ? '' : ' disabled'}>清除</button></div></div>
      </div>
      <div class="im-form-actions"><button type="submit" class="soft-btn is-sm is-accent" data-im-submit="telegram">保存配置</button><button type="button" class="soft-btn is-sm" data-im-action="verify" data-im-channel="telegram">验证 Token</button><button type="button" class="soft-btn is-sm" data-im-action="test" data-im-channel="telegram" data-im-test-channel="telegram">发送测试</button></div>
      <details id="imTelegramAdvancedFold" class="setting-fold im-sub-fold"><summary><span>白名单、推送目标与代理</span><span class="im-fold-meta">${count ? `白名单 ${count} 人` : '配对后自动写入'}</span></summary><div class="im-sub-fold-body"><div class="im-form-grid">
        <label class="im-field im-field-wide"><span class="im-field-label">白名单</span><textarea class="clean-input" id="imTelegramAllowUsers" name="allow_users" rows="2" placeholder="填写允许与机器人对话的 chat_id 或 user_id，逗号或换行分隔" data-im-input="allow_users">${imEscape(imAllowUsers(channel))}</textarea></label>
        <label class="im-field"><span class="im-field-label">默认推送 chat_id</span><input class="clean-input" id="imTelegramPushTarget" name="push_target" value="${imEscape(config.push_target || '')}" autocomplete="off" data-im-input="push_target" /></label>
        <label class="im-field"><span class="im-field-label">代理地址</span><input class="clean-input" id="imTelegramProxyUrl" name="proxy_url" type="url" inputmode="url" autocomplete="off" value="${imEscape(config.proxy_url || '')}" placeholder="例如 http://127.0.0.1:7890" data-im-input="proxy_url" /></label>
      </div><p class="im-field-tip">使用下方配对码向机器人发送 /pair 可自动写入白名单与默认推送目标。</p></div></details>
    </form>`;
  }

  function renderImChannelPanel() {
    const channel = imActiveChannel;
    const body = channel === 'wechat'
      ? `${renderImWechatLogin()}${renderImWechatForm()}`
      : channel === 'feishu' ? renderImFeishuBody() : renderImTelegramBody();
    return `<div class="im-channel-panel" role="tabpanel" data-im-panel="${channel}" aria-labelledby="${imTitleId(channel)}">${imPanelHead(channel)}${imCapRow(channel)}${body}${imRuntimeNote(channel)}</div>`;
  }

  function imLoggedInEngines() {
    try {
      const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : null;
      const engines = store && Array.isArray(store.engines) ? store.engines : [];
      const seen = new Set();
      return engines.filter(engine => {
        const id = String(engine?.id || '').trim();
        if (!id || engine?.logged_in !== true || seen.has(id)) return false;
        seen.add(id);
        return true;
      }).map(engine => {
        const id = String(engine.id);
        const label = typeof shortTabTitle === 'function' ? shortTabTitle(id) : id;
        return [id, label];
      });
    } catch (_) {
      return [];
    }
  }

  function imDefaultsData() {
    const defaults = imConfig().defaults;
    const engine = String(defaults.engine || 'auto');
    const engines = imLoggedInEngines();
    const engineOptions = [['auto', '自动选择'], ...engines];
    if (engine !== 'auto' && !engines.some(([id]) => id === engine)) engineOptions.push([engine, `${engine}（当前不可用）`]);
    const workspaces = (() => {
      try {
        const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : null;
        return store && Array.isArray(store.workspaces) ? store.workspaces.filter(item => item && item.path).map(item => ({ path: String(item.path), name: String(item.name || item.title || '') })) : [];
      } catch (_) { return []; }
    })();
    const workspace = String(defaults.workspace_dir || '');
    if (workspace && !workspaces.some(item => item.path === workspace)) workspaces.push({ path: workspace, name: workspace });
    const permission = defaults.permission_mode === 'plan' ? 'plan' : 'auto';
    const engineLabel = (engineOptions.find(([id]) => id === engine) || [engine, engine])[1];
    return {
      engine, engineOptions, workspaces, workspace, permission, engineLabel,
      permissionLabel: permission === 'plan' ? '计划模式' : '自动确认权限'
    };
  }

  function renderImDefaultsForm(data) {
    const engineHtml = data.engineOptions.map(([id, label]) => `<option value="${imEscape(id)}"${data.engine === id ? ' selected' : ''}>${imEscape(label)}</option>`).join('');
    const workspaceHtml = data.workspaces.length
      ? data.workspaces.map(item => `<option value="${imEscape(item.path)}"${data.workspace === item.path ? ' selected' : ''}>${imEscape(item.name || item.path)} · ${imEscape(item.path)}</option>`).join('')
      : '<option value="">暂无可用工作区</option>';
    return `<form class="im-form im-defaults-form" data-im-form="defaults"><div class="im-defaults-grid">
      <label class="im-field"><span class="im-field-label">默认对话引擎</span><select class="clean-input" id="imDefaultEngine" name="engine" data-im-input="engine">${engineHtml}</select></label>
      <label class="im-field"><span class="im-field-label">默认工作区</span><select class="clean-input" id="imDefaultWorkspace" name="workspace_dir" data-im-input="workspace_dir">${workspaceHtml}</select></label>
      <label class="im-field"><span class="im-field-label">默认权限模式</span><select class="clean-input" id="imDefaultPermissionMode" name="permission_mode" data-im-input="permission_mode"><option value="auto"${data.permission === 'auto' ? ' selected' : ''}>自动确认权限</option><option value="plan"${data.permission === 'plan' ? ' selected' : ''}>计划模式</option></select></label>
    </div><div class="im-form-actions"><button type="submit" class="soft-btn is-sm is-accent" data-im-submit="defaults">保存默认路由</button></div></form>`;
  }

  function renderImDefaultsFold() {
    const data = imDefaultsData();
    return `<details id="imDefaultsFold" class="setting-fold im-sub-fold im-defaults-fold"><summary><span>默认对话路由</span><span class="im-fold-meta">${imEscape(`${data.engineLabel} · ${data.permissionLabel}`)}</span></summary><div class="im-sub-fold-body">${renderImDefaultsForm(data)}</div></details>`;
  }

  function imPairRemaining() {
    const pairing = imConfig().pairing;
    if (!pairing.active || !pairing.code || !Number(pairing.expires_at)) return '';
    const seconds = Math.max(0, Math.ceil(Number(pairing.expires_at) - Date.now() / 1000));
    return seconds > 0 ? `剩余 ${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒` : '配对码已过期';
  }

  function renderImPairing() {
    const pairing = imConfig().pairing;
    const active = Boolean(pairing.active && pairing.code && Number(pairing.expires_at) * 1000 > Date.now());
    const result = active
      ? `<div class="im-pair-result" data-im-pair-result><strong class="im-pair-code mono">${imEscape(pairing.code)}</strong><button type="button" class="soft-btn is-sm" data-im-action="copy-pair" data-im-code="${imEscape(pairing.code)}">复制命令</button><small data-im-pair-remaining>${imEscape(imPairRemaining())}</small></div>`
      : '';
    return `<div class="im-pairing-bar" aria-labelledby="imPairingTitle"><div class="im-pairing-head"><div class="im-pairing-copy"><h5 id="imPairingTitle">安全配对</h5><p>向机器人发 <code class="mono">/pair &lt;配对码&gt;</code> 自动加入白名单</p></div><button type="button" class="soft-btn is-sm is-accent" data-im-action="generate-pair">生成配对码</button></div>${result}</div>`;
  }

  function renderImChannelsBlock() {
    const config = imConfig();
    const enabledCount = imChannelOrder.filter(channel => imChannel(channel).enabled).length;
    const badge = enabledCount ? `已启用 ${enabledCount}/3` : '未启用';
    const leaderNote = config.leader === false ? '<p class="im-leader-banner" role="alert">当前实例处于备槽排空阶段，配置变更将在切回主服务后生效。</p>' : '';
    const statusText = imActionNotice.text || (imChannelsLoading ? '正在读取通道配置…' : '');
    return `<section class="setting-card im-channels-card" aria-labelledby="imChannelsHeading">
      <div class="im-card-head">
        <div class="im-card-title-wrap">
          <div class="im-card-title-row"><h4 id="imChannelsHeading">IM 聊天通道</h4><span class="push-status-pill${enabledCount ? ' is-ok' : ''}" data-im-enabled-count>${badge}</span></div>
          <p class="im-card-sub">扫码或配置机器人后，可接收任务提醒并远程发指令</p>
        </div>
        <div class="im-card-head-actions"><button type="button" class="soft-btn is-sm" data-im-action="test" data-im-channel="all" data-im-test-channel="all">测试已启用</button><button type="button" class="soft-btn is-sm" data-im-action="refresh">刷新</button></div>
      </div>
      ${leaderNote}
      <p id="imActionStatus" class="push-action-status${imActionNotice.isError ? ' is-error' : ''}" role="status" aria-live="polite" data-im-status-text>${imEscape(statusText)}</p>
      <div class="im-channel-tabs" role="tablist" aria-label="选择聊天通道">${imChannelOrder.map(imTabButton).join('')}</div>
      ${renderImChannelPanel()}
      <div class="im-footer-tools">${renderImPairing()}${renderImDefaultsFold()}</div>
    </section>`;
  }

  // 重绘前记录展开的折叠区与脏字段草稿，重绘后按原样恢复。
  function imCaptureTransientState() {
    const root = imQuery('#imChannelsBlock');
    if (!root) return;
    for (const fold of root.querySelectorAll('details[id]')) {
      if (fold.open) imOpenFolds.add(fold.id);
      else imOpenFolds.delete(fold.id);
    }
    for (const form of root.querySelectorAll('form[data-im-form]')) {
      const name = form.dataset.imForm;
      const stored = imDraftStore.get(name) || new Map();
      for (const field of form.querySelectorAll('[data-im-input]')) {
        if (imDirtyFields.has(`${name}:${field.name}`)) stored.set(field.name, field.value);
        else stored.delete(field.name);
      }
      if (stored.size) imDraftStore.set(name, stored);
      else imDraftStore.delete(name);
    }
  }

  function imSyncDomainSeg(form) {
    const domain = form.elements.domain?.value === 'lark' ? 'lark' : 'feishu';
    for (const button of form.querySelectorAll('[data-im-domain]')) {
      button.setAttribute('aria-pressed', String(button.dataset.imDomain === domain));
    }
  }

  // 清除态：密钥输入框占位提示与清除按钮禁用状态由 imClearFlags 决定。
  function imApplyClearState(form) {
    if (!form) return;
    const kind = form.dataset.imForm;
    const isFeishu = kind === 'feishu', isTelegram = kind === 'telegram';
    if (!isFeishu && !isTelegram) return;
    const field = form.elements[isFeishu ? 'app_secret' : 'bot_token'];
    const button = form.querySelector('[data-im-action="clear-secret"]');
    if (!field || !button) return;
    const flagged = isFeishu ? imClearFlags.feishuSecret : imClearFlags.telegramToken;
    const config = imChannel(kind);
    if (flagged) {
      field.placeholder = isFeishu ? '保存后清除已配置密钥' : '保存后清除已配置 Token';
      button.disabled = true;
      return;
    }
    const masked = isFeishu ? config.app_secret_masked : config.bot_token_masked;
    const hasSecret = isFeishu ? Boolean(config.app_secret_configured) : Boolean(config.bot_token_configured);
    if (!String(field.value || '').trim()) field.placeholder = masked || (isFeishu ? '填写飞书应用密钥' : '填写 Telegram Bot Token');
    button.disabled = !hasSecret;
  }

  function imRestoreTransientState(root) {
    if (!root) return;
    for (const fold of root.querySelectorAll('details[id]')) {
      if (imOpenFolds.has(fold.id)) fold.open = true;
    }
    for (const form of root.querySelectorAll('form[data-im-form]')) {
      const draft = imDraftStore.get(form.dataset.imForm);
      if (draft) {
        for (const [name, value] of draft) {
          const field = form.elements[name];
          if (field) field.value = value;
        }
      }
      if (form.dataset.imForm === 'feishu') imSyncDomainSeg(form);
      imApplyClearState(form);
    }
  }

  // 保存成功或强制刷新后丢弃该表单的脏字段、草稿与清除标记。
  function imResetTransient(formName) {
    const names = formName ? [formName] : ['defaults', ...imChannelOrder];
    for (const name of names) {
      const prefix = `${name}:`;
      for (const key of imDirtyFields) if (key.startsWith(prefix)) imDirtyFields.delete(key);
      imDraftStore.delete(name);
    }
    if (!formName || formName === 'feishu') imClearFlags.feishuSecret = false;
    if (!formName || formName === 'telegram') imClearFlags.telegramToken = false;
  }

  function refreshImChannelsBlock() {
    const block = imQuery('#imChannelsBlock');
    if (!block) return false;
    imCaptureTransientState();
    block.innerHTML = renderImChannelsBlock();
    imRestoreTransientState(block);
    imSyncPairTimer();
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    return true;
  }

  function setImActionNotice(text, isError = false) {
    imActionNotice = { text: String(text || ''), isError: Boolean(isError) };
    const status = imQuery('#imActionStatus');
    if (status) {
      status.textContent = imActionNotice.text;
      status.classList.toggle('is-error', imActionNotice.isError);
    }
  }

  function imSyncPairTimer() {
    const active = imConfig().pairing.active && imConfig().pairing.code;
    if (!active || typeof setInterval !== 'function') {
      stopImPairTimer();
      return;
    }
    if (imPairTimer !== null) return;
    imPairTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) { stopImQrPolling(); return; }
      const remaining = imQuery('[data-im-pair-remaining]');
      if (remaining) remaining.textContent = imPairRemaining();
      if (imPairRemaining() === '配对码已过期') {
        stopImPairTimer();
        const result = imQuery('[data-im-pair-result]');
        if (result) result.hidden = true;
      }
    }, 1000);
  }

  async function loadImChannelsData(force = false) {
    if (imChannelsRequest) return imChannelsRequest;
    if (!force && imChannelsLoaded && imChannelsData) return imConfig();
    imChannelsLoading = true;
    refreshImChannelsBlock();
    imChannelsRequest = (async () => {
      try {
        const data = await imFetch('/api/im/config', { silent: true });
        if (!data || typeof data !== 'object') throw new Error('通道配置格式不正确');
        imChannelsData = data;
        imChannelsLoaded = true;
        if (force) imResetTransient();
        setImActionNotice('');
        return imConfig();
      } catch (error) {
        setImActionNotice(imErrorMessage(error), true);
        throw error;
      } finally {
        imChannelsLoading = false;
        imChannelsRequest = null;
        refreshImChannelsBlock();
      }
    })();
    return imChannelsRequest;
  }

  async function runImChannelAction(button, pendingText, action, successText) {
    if (!button || button.disabled) return;
    const original = button.textContent;
    const originalDisabled = button.disabled;
    button.disabled = true;
    button.textContent = pendingText;
    button.setAttribute('aria-busy', 'true');
    setImActionNotice(pendingText);
    try {
      const result = await action();
      if (result && result.ok === false) throw new Error(result.error || result.message || '操作失败');
      const message = typeof successText === 'function' ? successText(result) : successText;
      if (message !== false) {
        setImActionNotice(message || '操作完成');
        imToast(message || '操作完成');
      }
      return result;
    } catch (error) {
      const message = imErrorMessage(error);
      setImActionNotice(message, true);
      imToast(message);
      return null;
    } finally {
      if (button.isConnected) {
        button.disabled = originalDisabled;
        button.textContent = original;
        button.removeAttribute('aria-busy');
      }
    }
  }

  function imCheckResponse(result, fallback) {
    if (!result || result.ok === false) throw new Error(result?.error || result?.message || fallback || '操作失败');
    return result;
  }

  function imApplyConfig(config) {
    if (!config || typeof config !== 'object') return;
    imChannelsData = config;
    imChannelsLoaded = true;
    refreshImChannelsBlock();
  }

  async function handleImChannelsToggle(button) {
    const channel = button.dataset.imToggle;
    const field = button.dataset.imField;
    if (!imChannelOrder.includes(channel) || !['enabled', 'push_enabled', 'chat_enabled'].includes(field)) return;
    const enabled = button.dataset.imValue === 'true';
    button.setAttribute('aria-checked', String(enabled));
    button.disabled = true;
    try {
      const config = imCheckResponse(await imPost('/api/im/config', { [channel]: { [field]: enabled } }), '开关保存失败');
      imApplyConfig(config);
      setImActionNotice(`${imChannelNames[channel]}${field === 'enabled' ? (enabled ? '已启用' : '已停用') : field === 'push_enabled' ? (enabled ? '将接收任务推送' : '不再接收任务推送') : (enabled ? '允许双向对话' : '已关闭双向对话')}`);
      if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
    } catch (error) {
      if (button.isConnected) button.setAttribute('aria-checked', String(!enabled));
      const message = imErrorMessage(error);
      setImActionNotice(message, true);
      imToast(message);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  }

  async function handleImPairCode(button) {
    return runImChannelAction(button, '生成中…', async () => {
      const result = imCheckResponse(await imPost('/api/im/pair-code', { channel: 'any' }), '配对码生成失败');
      imChannelsData = imConfig();
      imChannelsData.pairing = { active: true, code: result.code || '', channel: result.channel || 'any', expires_at: result.expires_at || 0 };
      refreshImChannelsBlock();
      return result;
    }, '一次性配对码已生成，请在有效期内使用。');
  }

  async function copyImPairCode(button) {
    const code = String(button.dataset.imCode || '').trim();
    if (!code) return;
    const text = `/pair ${code}`;
    let copied = false;
    try {
      if (typeof copyTextSafe === 'function') copied = await copyTextSafe(text);
    } catch (_) {}
    if (!copied) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch (_) {}
    }
    setImActionNotice(copied ? '配对命令已复制。' : '复制失败，请选中配对码手动复制。', !copied);
    if (!copied) imToast('复制失败，请检查剪贴板权限');
  }

  async function handleImTest(button) {
    const channel = String(button.dataset.imTestChannel || button.dataset.imChannel || 'all');
    if (!['all', ...imChannelOrder].includes(channel)) return;
    return runImChannelAction(button, '测试中…', async () => {
      const result = imCheckResponse(await imPost('/api/im/test', { channel }), '测试发送失败');
      const results = Array.isArray(result.results) ? result.results : [];
      const failed = results.filter(item => item && item.ok !== true);
      if (result.ok === false || failed.length) {
        const detail = failed.map(item => `${imChannelNames[item.channel] || item.channel || '通道'}：${item.error || item.detail || item.message || '发送失败'}`).join('；');
        throw new Error(detail || '测试发送失败');
      }
      return result;
    }, result => {
      const list = Array.isArray(result?.results) ? result.results : [];
      return list.length ? `测试已发送：${list.map(item => imChannelNames[item.channel] || item.channel).filter(Boolean).join('、')}。` : '测试已发送。';
    });
  }

  async function handleImVerify(button) {
    const channel = button.dataset.imChannel;
    if (!['feishu', 'telegram'].includes(channel)) return;
    const form = imCurrentForm(channel);
    if (!form) return;
    const payload = { channel };
    if (channel === 'feishu') {
      payload.domain = imFormValue(form, 'domain');
      payload.app_id = imFormValue(form, 'app_id');
      const secret = imFormValue(form, 'app_secret');
      if (secret) payload.app_secret = secret;
    } else {
      const token = imFormValue(form, 'bot_token');
      if (token) payload.bot_token = token;
      payload.proxy_url = imFormValue(form, 'proxy_url');
    }
    return runImChannelAction(button, '验证中…', async () => {
      const result = imCheckResponse(await imPost('/api/im/verify', payload), '凭据验证失败');
      return result;
    }, result => result.message || '凭据验证通过。');
  }

  async function handleImClearSecret(button) {
    const channel = button.dataset.imChannel;
    const form = imCurrentForm(channel);
    if (!form) return;
    if (channel === 'feishu') {
      imClearFlags.feishuSecret = true;
      if (form.elements.app_secret) form.elements.app_secret.value = '';
    } else if (channel === 'telegram') {
      imClearFlags.telegramToken = true;
      if (form.elements.bot_token) form.elements.bot_token.value = '';
    } else return;
    imApplyClearState(form);
    setImActionNotice('保存后将清除已配置密钥，留空不会立即清除。');
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }

  function imDefaultPatch(form) {
    return { defaults: {
      engine: imFormValue(form, 'engine'),
      workspace_dir: imFormValue(form, 'workspace_dir'),
      permission_mode: imFormValue(form, 'permission_mode')
    } };
  }

  // 读取已保存配置中某字段的规范值，作为脏状态比对基线。
  function imSavedFieldValue(kind, fieldName) {
    if (kind === 'defaults') {
      const defaults = imConfig().defaults;
      if (fieldName === 'engine') return String(defaults.engine || 'auto').trim();
      if (fieldName === 'permission_mode') return defaults.permission_mode === 'plan' ? 'plan' : 'auto';
      const savedWorkspace = String(defaults.workspace_dir || '').trim();
      if (savedWorkspace) return savedWorkspace;
      // 尚未显式保存默认工作区时，基线与下拉框首项保持一致，避免打开通道页即误判脏。
      const firstWorkspace = imDefaultsData().workspaces[0]?.path || '';
      return String(firstWorkspace).trim();
    }
    const channel = imChannel(kind);
    // 密钥只通过“新填写”或“清除标记”体现差异，基线固定为空串。
    if (fieldName === 'app_secret' || fieldName === 'bot_token') return '';
    if (fieldName === 'allow_users') return imAllowUsers(kind).trim();
    if (fieldName === 'domain') return channel.domain === 'lark' ? 'lark' : 'feishu';
    if (fieldName === 'push_target_type') return channel.push_target_type === 'chat_id' ? 'chat_id' : 'open_id';
    if (fieldName === 'base_url') return String(channel.base_url || 'https://ilinkai.weixin.qq.com').trim();
    return String(channel[fieldName] == null ? '' : channel[fieldName]).trim();
  }

  // 读取表单当前值；面板未渲染时以已保存配置叠加草稿值兜底。
  function imCollectValues(kind) {
    const fields = imFormFields[kind] || [];
    const values = {};
    const form = imQuery(`form[data-im-form="${kind}"]`);
    if (form) {
      for (const fieldName of fields) values[fieldName] = imFormValue(form, fieldName);
      return values;
    }
    for (const fieldName of fields) values[fieldName] = imSavedFieldValue(kind, fieldName);
    const draft = imDraftStore.get(kind);
    if (draft) {
      for (const [fieldName, value] of draft) {
        if (fieldName in values) values[fieldName] = String(value == null ? '' : value).trim();
      }
    }
    return values;
  }

  // 判断单个表单是否存在未保存改动，并顺手清理已回到基线的脏字段残留。
  function imIsFormDirty(kind) {
    if (kind === 'feishu' && imClearFlags.feishuSecret) return true;
    if (kind === 'telegram' && imClearFlags.telegramToken) return true;
    const values = imCollectValues(kind);
    let dirty = false;
    for (const fieldName of imFormFields[kind] || []) {
      const current = String(values[fieldName] == null ? '' : values[fieldName]).trim();
      // 仅比对用户实际触碰过的字段（或已填写的新密钥），避免后端空默认值被表单默认项顶替后误报脏。
      const touched = imDirtyFields.has(`${kind}:${fieldName}`)
        || ((fieldName === 'app_secret' || fieldName === 'bot_token') && Boolean(current));
      if (!touched) continue;
      if (current !== imSavedFieldValue(kind, fieldName)) dirty = true;
      else imDirtyFields.delete(`${kind}:${fieldName}`);
    }
    return dirty;
  }

  // 收集所有存在未保存改动的表单，供保存栏与批量保存使用。
  function getImDirtyItems() {
    const items = [];
    for (const kind of imFormKinds) {
      if (!imIsFormDirty(kind)) continue;
      items.push({ kind, label: imFormLabels[kind], form: imQuery(`form[data-im-form="${kind}"]`) });
    }
    return items;
  }

  // 由字段值拼装保存请求体，单表单保存与批量保存共用同一套口径。
  function imPayloadFromValues(kind, values) {
    if (kind === 'defaults') {
      return { defaults: {
        engine: values.engine || '',
        workspace_dir: values.workspace_dir || '',
        permission_mode: values.permission_mode || ''
      } };
    }
    const channel = imChannel(kind);
    const patch = {
      push_enabled: channel.push_enabled !== false,
      chat_enabled: channel.chat_enabled !== false,
      allow_users: imParseUsers(values.allow_users),
      push_target: values.push_target || ''
    };
    if (kind === 'wechat') {
      patch.base_url = values.base_url || '';
    } else if (kind === 'feishu') {
      patch.domain = values.domain === 'lark' ? 'lark' : 'feishu';
      patch.app_id = values.app_id || '';
      patch.push_target_type = values.push_target_type === 'chat_id' ? 'chat_id' : 'open_id';
      const secret = values.app_secret || '';
      if (secret) patch.app_secret = secret;
      else if (imClearFlags.feishuSecret) patch.clear_secret = true;
    } else if (kind === 'telegram') {
      patch.proxy_url = values.proxy_url || '';
      const token = values.bot_token || '';
      if (token) patch.bot_token = token;
      else if (imClearFlags.telegramToken) patch.clear_token = true;
    }
    return { [kind]: patch };
  }

  function imChannelPatch(form, channel) {
    const values = {};
    for (const fieldName of imFormFields[channel] || []) values[fieldName] = imFormValue(form, fieldName);
    // 只取内层对象，提交处统一包装为 { [channel]: patch }，避免双层嵌套。
    return imPayloadFromValues(channel, values)[channel];
  }

  // 批量保存全部脏表单；任一失败立即停止并保留其余草稿。
  async function saveAllDirtyImForms({ skipRefresh = false } = {}) {
    // 先落盘当前输入，保证非活动通道也能读到最新草稿。
    imCaptureTransientState();
    const items = getImDirtyItems();
    if (!items.length) {
      if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
      return true;
    }
    for (const item of items) {
      try {
        const patch = imPayloadFromValues(item.kind, imCollectValues(item.kind));
        const config = imCheckResponse(await imPost('/api/im/config', patch), '保存失败');
        imResetTransient(item.kind);
        imChannelsData = config;
        imChannelsLoaded = true;
      } catch (error) {
        const message = imErrorMessage(error);
        setImActionNotice(message, true);
        imToast(message);
        return false;
      }
    }
    setImActionNotice(`已保存 ${items.length} 项改动。`);
    if (!skipRefresh) refreshImChannelsBlock();
    else if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    return true;
  }

  // 放弃全部未保存改动，按已保存配置重新渲染并同步保存栏。
  function discardImChanges() {
    imResetTransient();
    refreshImChannelsBlock();
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }

  async function handleImChannelsSubmit(form) {
    if (!form || !form.matches?.('form[data-im-form]')) return false;
    const kind = form.dataset.imForm;
    if (!['defaults', ...imChannelOrder].includes(kind)) return false;
    const button = form.querySelector('[data-im-submit]') || form.querySelector('[type="submit"]');
    const patch = kind === 'defaults' ? imDefaultPatch(form) : { [kind]: imChannelPatch(form, kind) };
    const result = await runImChannelAction(button, '保存中…', async () => {
      const config = imCheckResponse(await imPost('/api/im/config', patch), '保存失败');
      imResetTransient(kind);
      imApplyConfig(config);
      return config;
    }, kind === 'defaults' ? '默认路由已保存。' : `${imChannelNames[kind]}配置已保存。`);
    if (!result) return false;
    if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已保存');
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    return true;
  }

  async function handleImQrStart(button) {
    if (imBusyKey === 'qr-start') return;
    stopImQrTimer();
    imBusyKey = 'qr-start';
    const form = imCurrentForm('wechat');
    const baseUrl = form ? imFormValue(form, 'base_url') : imChannel('wechat').base_url;
    return runImChannelAction(button, '正在获取二维码…', async () => {
      const result = imCheckResponse(await imPost('/api/im/wechat/qr/start', baseUrl ? { base_url: baseUrl } : {}), '二维码获取失败');
      const generation = ++imQrGeneration;
      imQrState = { id: String(result.qr_id || ''), svg: String(result.qrcode_svg || ''), status: result.status || 'wait', message: result.message || '', startedAt: Date.now() };
      if (!imQrState.id) throw new Error('二维码标识缺失，请重试');
      refreshImChannelsBlock();
      setImActionNotice('请使用个人微信扫码，并在手机上确认登录。');
      if (imQrState.status === 'confirmed') handleImQrConfirmed(null);
      else scheduleImQrPoll(generation);
      return result;
    }, false).finally(() => { imBusyKey = ''; });
  }

  function stopImPairTimer() {
    if (imPairTimer !== null) clearInterval(imPairTimer);
    imPairTimer = null;
  }

  function stopImQrTimer() {
    imQrGeneration++;
    if (imQrTimer !== null) clearTimeout(imQrTimer);
    imQrTimer = null;
  }

  function stopImQrPolling() {
    stopImQrTimer();
    stopImPairTimer();
    imQrState = null;
  }

  function scheduleImQrPoll(generation) {
    if (generation !== imQrGeneration || !imQrState) return;
    if (imQrTimer !== null) clearTimeout(imQrTimer);
    imQrTimer = setTimeout(() => { void pollImQrStatus(generation); }, imQrIntervalMs);
  }

  function handleImQrConfirmed(config) {
    const message = imQrState?.message || '微信登录已确认。';
    imQrState = null;
    stopImQrTimer();
    if (config && config.channels) {
      imResetTransient('wechat');
      imApplyConfig(config);
    }
    else refreshImChannelsBlock();
    setImActionNotice(message || '微信登录已确认。');
    imToast(message || '微信登录已确认。');
  }

  async function pollImQrStatus(generation) {
    if (generation !== imQrGeneration || !imQrState || imQrInFlight) return;
    if (typeof document !== 'undefined' && document.hidden) { stopImQrPolling(); return; }
    const block = imQuery('#imChannelsBlock');
    if (!block) { stopImQrPolling(); return; }
    const overlay = imQuery('#sheetOverlay');
    if (overlay && overlay.hidden) { stopImQrPolling(); return; }
    if (Date.now() - imQrState.startedAt > imQrMaxWaitMs) {
      imQrState.message = '二维码已超时，请重新扫码。';
      imQrState = null;
      stopImQrTimer();
      refreshImChannelsBlock();
      setImActionNotice('二维码已超时，请重新扫码。', true);
      return;
    }
    const qrId = imQrState.id;
    imQrInFlight = true;
    try {
      const result = imCheckResponse(await imFetch(`/api/im/wechat/qr/status?qr_id=${encodeURIComponent(qrId)}`, { silent: true }), '登录状态读取失败');
      if (generation !== imQrGeneration || !imQrState || imQrState.id !== qrId) return;
      if (result.qr_id && String(result.qr_id) !== qrId) return;
      imQrState.status = String(result.status || 'wait');
      imQrState.message = String(result.message || '');
      if (result.config && result.config.channels) imChannelsData = result.config;
      if (imQrState.status === 'confirmed') {
        handleImQrConfirmed(result.config);
        return;
      }
      if (imQrState.status === 'expired') {
        imQrState = null;
        stopImQrTimer();
        refreshImChannelsBlock();
        setImActionNotice(result.message || '二维码已过期，请重新扫码。', true);
        return;
      }
      const hint = imQuery('[data-im-qr-hint]');
      if (hint) hint.textContent = result.message || (imQrState.status === 'scaned' ? '已扫码，请在手机上确认登录。' : '请使用个人微信扫码，并在手机上确认登录。');
      scheduleImQrPoll(generation);
    } catch (error) {
      if (generation !== imQrGeneration || !imQrState) return;
      setImActionNotice(imErrorMessage(error), true);
      scheduleImQrPoll(generation);
    } finally {
      imQrInFlight = false;
    }
  }

  async function handleImLogout(button) {
    stopImQrTimer();
    imQrState = null;
    return runImChannelAction(button, '退出中…', async () => {
      const config = imCheckResponse(await imPost('/api/im/wechat/logout', {}), '退出登录失败');
      imResetTransient('wechat');
      imApplyConfig(config);
      return config;
    }, '个人微信已退出登录。');
  }

  function handleImChannelTab(button) {
    const channel = String(button.dataset.imTab || '');
    if (!imChannelOrder.includes(channel) || channel === imActiveChannel) return;
    // 切换前先落盘当前草稿与折叠态，再重绘目标通道。
    imCaptureTransientState();
    imActiveChannel = channel;
    refreshImChannelsBlock();
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }

  function handleImDomainPick(button) {
    const form = button.closest?.('form[data-im-form="feishu"]');
    if (!form) return;
    const domain = button.dataset.imDomain === 'lark' ? 'lark' : 'feishu';
    const field = form.elements.domain;
    if (field) field.value = domain;
    imDirtyFields.add('feishu:domain');
    const draft = imDraftStore.get('feishu') || new Map();
    draft.set('domain', domain);
    imDraftStore.set('feishu', draft);
    imSyncDomainSeg(form);
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }

  async function handleImChannelsClick(button) {
    if (!button || button.disabled || !button.closest?.('#imChannelsBlock')) return;
    if (button.dataset.imTab !== undefined) return handleImChannelTab(button);
    if (button.dataset.imDomain !== undefined) return handleImDomainPick(button);
    if (button.dataset.imToggle) return handleImChannelsToggle(button);
    const action = button.dataset.imAction;
    if (!action) return;
    if (action === 'generate-pair') return handleImPairCode(button);
    if (action === 'copy-pair') return copyImPairCode(button);
    if (action === 'test') return handleImTest(button);
    if (action === 'verify') return handleImVerify(button);
    if (action === 'clear-secret') return handleImClearSecret(button);
    if (action === 'qr-start') return handleImQrStart(button);
    if (action === 'qr-cancel') {
      stopImQrTimer();
      imQrState = null;
      refreshImChannelsBlock();
      setImActionNotice('已取消扫码。');
      return;
    }
    if (action === 'logout') return handleImLogout(button);
    if (action === 'refresh') {
      return runImChannelAction(button, '刷新中…', async () => {
        const config = await loadImChannelsData(true);
        return config;
      }, '通道状态已刷新。');
    }
  }

  // 记录脏字段；输入新密钥后取消“保存即清除”标记。事件层可委托调用此函数。
  function handleImChannelsChange(field) {
    const form = field?.form;
    const name = field?.name;
    if (!form || !form.dataset?.imForm || !name) return;
    const kind = form.dataset.imForm;
    imDirtyFields.add(`${kind}:${name}`);
    if (name === 'app_secret' || name === 'bot_token') {
      const hasValue = Boolean(String(field.value || '').trim());
      if (hasValue) {
        if (kind === 'feishu') imClearFlags.feishuSecret = false;
        else if (kind === 'telegram') imClearFlags.telegramToken = false;
      }
      imApplyClearState(form);
      if (hasValue) field.placeholder = '';
    }
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }

  // 只监听一次可见性变化；切到后台即停轮询，回前台由用户手动重新扫码。
  function bindImChannelsLifecycle() {
    if (imLifecycleBound || typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return;
    imLifecycleBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopImQrPolling();
    });
  }

  bindImChannelsLifecycle();
