/**
 * 83_im_channels.js
 * IM 多实例聊天通道设置；并入顶层 IIFE，不向 window 暴露业务对象。
 */
  const imChannelOrder = ['wechat', 'feishu', 'telegram'];
  const imChannelNames = { wechat: '个人微信', feishu: '飞书', telegram: 'Telegram', all: '已启用通道' };
  const imChannelMeta = {
    wechat: { title: '个人微信', subtitle: '独立扫码登录与上下文令牌' },
    feishu: { title: '飞书', subtitle: '独立机器人凭据与配对' },
    telegram: { title: 'Telegram', subtitle: '独立机器人令牌与配对' }
  };
  const imChannelIcons = {
    wechat: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 4.5C5.9 4.5 3 7 3 10.1c0 1.8 1 3.4 2.5 4.4L4.8 17l2.6-1.3c.7.2 1.4.3 2.1.3"/><path d="M15.2 9.5c-3.2 0-5.8 2.2-5.8 4.9 0 2.7 2.6 4.9 5.8 4.9.7 0 1.4-.1 2-.3l2.3 1.1-.6-2.1c1.3-.9 2.1-2.2 2.1-3.6 0-2.7-2.6-4.9-5.8-4.9Z"/></svg>',
    feishu: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5 19.5 11 11 14.2 4 5.5Z"/><path d="M11 14.2 19.5 11 13.8 19.5 11 14.2Z"/><path d="M4 13.5 9.2 15.8 7 19.5 4 13.5Z"/></svg>',
    telegram: '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 4.5 3.5 11.4l6.2 2.2L19 7l-6.7 8.4-.3 4.1 3.1-2.8 3.9 2.8L21 4.5Z"/></svg>'
  };
  const imQrIntervalMs = 2500;
  const imQrMaxWaitMs = 10 * 60 * 1000;
  const imStatusRefreshMs = 15000;
  const imRouteFields = ['route_engine', 'route_model', 'route_effort', 'route_permission_mode', 'route_workspace_dir', 'route_account_mode', 'route_account'];
  const imInstanceFields = {
    wechat: ['name', 'allow_users', 'push_target', 'base_url', 'push_scope', ...imRouteFields],
    feishu: ['name', 'domain', 'app_id', 'app_secret', 'allow_users', 'push_target', 'push_target_type', 'push_scope', ...imRouteFields],
    telegram: ['name', 'bot_token', 'allow_users', 'push_target', 'proxy_url', 'push_scope', ...imRouteFields],
    defaults: ['engine', 'model', 'effort', 'workspace_dir', 'permission_mode', 'account_mode', 'account']
  };
  let imChannelsData = null;
  let imChannelsRequest = null;
  let imChannelsLoading = false;
  let imChannelsLoaded = false;
  let imActionNotice = { text: '', isError: false };
  let imBusyKey = '';
  let imActiveInstance = '';
  let imQrState = null;
  let imQrTimer = null;
  let imQrGeneration = 0;
  let imQrInFlight = false;
  let imPairTimer = null;
  let imStatusTimer = null;
  let imStatusInFlight = false;
  let imLifecycleBound = false;
  const imDraftStore = new Map();
  const imClearFlags = new Map();
  const imDirtyFields = new Set();
  const imCustomRouteState = new Map();
  const imPermissionLabels = { delegate: '主审子做', auto: '读写执行', plan: '只读规划' };
  const imFormLabels = { wechat: '个人微信', feishu: '飞书', telegram: 'Telegram', defaults: 'IM 默认对话路由' };

  function imEscape(value) {
    const text = String(value == null ? '' : value);
    if (typeof escapeHtml === 'function') return escapeHtml(text);
    return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }
  function imQuery(selector, root) {
    if (typeof document === 'undefined' || !document) return null;
    return (root || document).querySelector(selector);
  }
  function imFocusWithoutScroll(node) {
    if (!node || typeof node.focus !== 'function') return;
    try { node.focus({ preventScroll: true }); } catch (_) { try { node.focus(); } catch (_) {} }
  }
  function imToast(message) { if (typeof showToast === 'function') showToast(message); }
  function imErrorMessage(error, fallback) { return String(error && error.message ? error.message : error || fallback || '操作失败，请重试'); }
  async function imFetch(url, options) {
    if (typeof apiFetch !== 'function') throw new Error('接口请求功能尚未就绪');
    return apiFetch(url, options || {});
  }
  function imPost(url, payload) { return imFetch(url, { method: 'POST', body: JSON.stringify(payload || {}) }); }
  function imPatch(url, payload) { return imFetch(url, { method: 'PATCH', body: JSON.stringify(payload || {}) }); }
  function imDelete(url) { return imFetch(url, { method: 'DELETE' }); }

  // 旧版 channels 响应映射为三个虚拟实例；蓝绿切换期间界面和动作均保持可用。
  function imNormalizeData(raw) {
    const data = raw && typeof raw === 'object' ? raw : {};
    const defaults = data.defaults && typeof data.defaults === 'object' ? data.defaults : {};
    const legacyChannels = data.channels && typeof data.channels === 'object' ? data.channels : {};
    const hasInstances = data.multi_instance === false ? false : Array.isArray(data.instances);
    const instances = hasInstances ? data.instances.filter(item => item && item.id && imChannelOrder.includes(item.type)).map(item => {
      const old = legacyChannels[item.type] && typeof legacyChannels[item.type] === 'object' ? legacyChannels[item.type] : {};
      const route = item.route_defaults && typeof item.route_defaults === 'object' ? item.route_defaults : {};
      return {
        push_enabled: true, chat_enabled: true, push_scope: 'bound_only', configured: false, allow_users: [], runtime: {},
        ...old, ...item, route_defaults: { ...defaults, ...route },
        runtime: item.runtime && typeof item.runtime === 'object' ? item.runtime : (old.runtime || {}),
        pairing: item.pairing && typeof item.pairing === 'object' ? item.pairing : {}
      };
    }) : imChannelOrder.map(type => {
      const old = legacyChannels[type] && typeof legacyChannels[type] === 'object' ? legacyChannels[type] : {};
      return {
        id: type, type, name: imChannelNames[type], enabled: false, push_enabled: true, chat_enabled: true,
        push_scope: 'bound_only', configured: false, allow_users: [], runtime: {}, ...old,
        route_defaults: { ...defaults, ...(old.route_defaults || {}) },
        pairing: old.pairing && typeof old.pairing === 'object' ? old.pairing : {}
      };
    });
    return { ...data, ok: data.ok !== false, defaults, channels: legacyChannels, instances, multi_instance: hasInstances };
  }
  function imConfig() { return imNormalizeData(imChannelsData); }
  function imInstances() { return imConfig().instances; }
  function imFindInstance(id) { return imInstances().find(item => String(item.id) === String(id || '')) || null; }
  function imActive() { return imFindInstance(imActiveInstance) || imInstances()[0] || null; }
  function imChannel(channel) {
    const instance = imInstances().find(item => item.type === channel) || null;
    return instance || imNormalizeData({}).instances.find(item => item.type === channel);
  }
  function imRuntime(channel) { return imChannel(channel)?.runtime || {}; }
  function imAllowUsers(instance) {
    const users = (typeof instance === 'string' ? imFindInstance(instance) : instance)?.allow_users;
    return (Array.isArray(users) ? users : []).join('\n');
  }
  function imParseUsers(value) { return [...new Set(String(value || '').split(/[\s,，]+/).map(item => item.trim()).filter(Boolean))]; }
  function imFormValue(form, name) { return String(form.elements[name]?.value ?? '').trim(); }
  function imCurrentForm(id) { return imQuery(`#imChannelsBlock form[data-im-form="${imEscape(id)}"]`); }
  function imTitleId(id) { return `imTitle${imEscape(id)}`; }
  function imSelectorValue(value) { return String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
  function imFormatTime(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '暂无';
    const date = new Date(number * 1000);
    if (Number.isNaN(date.getTime())) return '暂无';
    const now = new Date(), pad = item => String(item).padStart(2, '0');
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return `今天 ${clock}`;
    return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
  }
  function imRuntimeState(instance) {
    const runtime = instance.runtime || {}, status = String(runtime.status || '').toLowerCase();
    if (status === 'error' || runtime.last_error) return { label: '运行异常', dot: 'is-warn' };
    if (instance.type === 'wechat') {
      if (!instance.configured) return { label: '未登录', dot: '' };
      if (instance.context_token_expired) return { label: '令牌过期', dot: 'is-warn' };
      if (runtime.connected) return { label: instance.enabled ? '已连接' : '已登录', dot: instance.enabled ? 'is-ok' : '' };
      return { label: instance.enabled ? '待连接' : '已停用', dot: instance.enabled ? 'is-warn' : '' };
    }
    if (runtime.connected) return { label: '已连接', dot: 'is-ok' };
    if (!instance.enabled) return { label: '未启用', dot: '' };
    return { label: instance.configured ? '待连接' : '未配置', dot: instance.configured ? 'is-warn' : '' };
  }
  function imRuntimeNote(instance) {
    const runtime = instance.runtime || {};
    if (runtime.last_error) {
      const at = imFormatTime(runtime.last_error_at), suffix = at === '暂无' ? '' : `（${at}）`;
      return `<p class="im-channel-note is-error" data-im-runtime-note>最近错误：${imEscape(runtime.last_error)}${suffix}</p>`;
    }
    if (!runtime.last_ok_at) return '';
    return `<p class="im-channel-note" data-im-runtime-note>最近成功：${imFormatTime(runtime.last_ok_at)}</p>`;
  }
  function imScopeLabel(instance) {
    const scope = instance.push_scope === 'all' ? 'all' : instance.push_scope === 'off' ? 'off' : 'bound_only';
    return ({ bound_only: '仅本通道对话', all: '全站网页通知', off: '关闭主动推送' })[scope];
  }
  function imPermissionLabel(value) {
    return imPermissionLabels[String(value || '')] || imPermissionLabels.auto;
  }
  // 判断实例是否保存过显式单独指定；与顶层默认值相同的字段视为继承，避免误判为自定义。
  function imHasSavedCustomRoute(instance) {
    const route = instance?.route_defaults || {};
    const defaults = imConfig().defaults || {};
    const engine = String(route.engine || 'auto');
    if (engine && engine !== 'auto' && engine !== String(defaults.engine || 'auto')) return true;
    if (route.model && String(route.model) !== String(defaults.model || '')) return true;
    if (route.effort && String(route.effort) !== String(defaults.effort || '')) return true;
    if (route.workspace_dir && String(route.workspace_dir) !== String(defaults.workspace_dir || '')) return true;
    const permission = String(route.permission_mode || 'auto');
    if (permission && permission !== 'auto' && permission !== String(defaults.permission_mode || 'auto')) return true;
    if (route.account_mode === 'fixed' && String(defaults.account_mode || 'auto') !== 'fixed') return true;
    return false;
  }
  function imCustomRouteOpen(instance) {
    const id = String(instance?.id || '');
    if (imCustomRouteState.has(id)) return Boolean(imCustomRouteState.get(id));
    return imHasSavedCustomRoute(instance);
  }
  // 将模型 ID 解析为服务声明中的可读名称，找不到时保留原值。
  function imModelLabel(spec, modelId) {
    const id = String(modelId || '').trim();
    if (!id) return '';
    const rows = [...(spec?.preset_models || []), ...(spec?.models || []), ...(spec?.available_models || [])];
    const found = rows.find(row => String(typeof row === 'string' ? row : row?.id || row?.model || '').trim() === id);
    if (found && typeof found !== 'string') return String(found.label || found.name || id);
    return id;
  }
  // 读取网页对话当前选择，生成不含内部字段名的人类可读摘要。
  function imCurrentWebSummary() {
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    const engineId = String(store.selectedEngine || '').trim();
    const engines = Array.isArray(store.engines) ? store.engines : [];
    const engineRow = engineId ? (engines.find(item => item && String(item.id) === engineId) || imEngineSpec(engineId) || {}) : {};
    const engineName = String(engineRow.name || engineRow.title || '').trim();
    const modelLabel = imModelLabel(engineRow, store.selectedModel);
    const parts = [];
    if (engineName) parts.push(engineName);
    if (modelLabel) parts.push(modelLabel);
    const modeLabel = imPermissionLabels[String(store.permissionMode || '')];
    if (modeLabel) parts.push(modeLabel);
    if (!parts.length) return '与网页对话保持一致';
    return `当前：${parts.join(' · ')}`;
  }
  function imRouteSummary(instance) {
    if (!imCustomRouteOpen(instance)) return '跟随网页当前设置';
    const route = instance.route_defaults || {};
    const engine = String(route.engine || 'auto');
    const engineOptions = imEngineOptions();
    let engineLabel = engineOptions.find(([id]) => id === engine)?.[1] || '';
    if (!engineLabel) engineLabel = engine === 'auto' ? '跟随网页当前服务' : engine;
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    const specEngine = engine === 'auto' ? String(store.selectedEngine || '') : engine;
    const modelLabel = imModelLabel(imEngineSpec(specEngine), route.model) || '默认模型';
    const modeLabel = imPermissionLabel(route.permission_mode);
    return `${engineLabel} · ${modelLabel} · ${modeLabel}`;
  }
  function imRouteTagSummary(instance) {
    return imCustomRouteOpen(instance) ? imRouteSummary(instance) : '跟随网页设置';
  }
  function renderImInstanceBar() {
    return `<div class="im-instance-bar" role="tablist" aria-label="IM 实例">${imInstances().map(instance => {
      const state = imRuntimeState(instance), active = instance.id === imActive()?.id;
      return `<button type="button" role="tab" class="im-instance-tab${active ? ' is-active' : ''}" data-im-tab="${imEscape(instance.id)}" aria-selected="${active}"><span class="im-tab-icon is-${instance.type}">${imChannelIcons[instance.type]}</span><span class="im-tab-copy"><span class="im-tab-name">${imEscape(instance.name || imChannelNames[instance.type])}</span><span class="im-tab-state"><i class="im-dot ${state.dot}"></i>${imEscape(state.label)}</span><span class="im-route-tag">${imEscape(imRouteTagSummary(instance))}</span></span></button>`;
    }).join('')}</div><div class="im-add-row">${imChannelOrder.map(type => `<button type="button" class="soft-btn is-sm" data-im-action="add" data-im-channel="${type}">+ 新增${imChannelNames[type]}</button>`).join('')}</div>`;
  }
  function imSwitch(instance, field, label) {
    const checked = field === 'enabled' ? Boolean(instance.enabled) : instance[field] !== false;
    return `<div class="im-cap-item"><span class="im-cap-label">${imEscape(label)}</span><button type="button" class="setting-switch" role="switch" aria-checked="${checked}" aria-label="${imEscape(label)}" data-im-toggle="${imEscape(instance.id)}" data-im-field="${field}" data-im-value="${!checked}"><span class="switch-thumb"></span></button></div>`;
  }
  function renderImScope(instance) {
    const scope = instance.push_scope === 'all' ? 'all' : instance.push_scope === 'off' ? 'off' : 'bound_only';
    return `<div class="im-field im-field-wide"><span class="im-field-label">推送范围</span><input type="hidden" name="push_scope" value="${scope}" data-im-input="push_scope" /><div class="setting-seg im-scope-seg" role="group" aria-label="推送范围">${[['bound_only', '仅本通道对话'], ['all', '接收全站网页通知'], ['off', '关闭主动推送']].map(([value, label]) => `<button type="button" data-im-action="scope" data-im-scope="${value}" aria-pressed="${scope === value}">${label}</button>`).join('')}</div><p class="im-field-tip">仅本通道对话：只推送该实例已绑定会话；全站通知会转发网页端任务提醒。</p></div>`;
  }
  function imEngineSpec(id) {
    try {
      if (typeof getEngineSpec === 'function') return getEngineSpec(id) || {};
    } catch (_) {}
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    return (Array.isArray(store.engines) ? store.engines : []).find(item => item.id === id) || {};
  }
  function imEngineOptions() {
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    const engines = Array.isArray(store.engines) ? store.engines : [];
    return [['auto', '跟随网页当前服务'], ...engines.filter(item => item && item.id).map(item => [String(item.id), item.name || item.title || String(item.id)])];
  }
  function imModelOptions(engine) {
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    // 选择跟随网页服务时，回退到网页当前已选服务读取模型列表。
    const target = engine === 'auto' ? String(store.selectedEngine || '') : String(engine || '');
    const spec = imEngineSpec(target), values = [];
    const append = row => {
      const id = String(typeof row === 'string' ? row : row?.id || row?.model || '').trim();
      if (!id || values.some(item => item[0] === id)) return;
      values.push([id, String(typeof row === 'string' ? row : row.label || row.name || id)]);
    };
    for (const row of spec.preset_models || spec.models || []) append(row);
    for (const row of spec.available_models || []) append(row);
    return values;
  }
  function imAccountOptions(engine) {
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    const target = engine === 'auto' ? String(store.selectedEngine || '') : String(engine || '');
    const spec = imEngineSpec(target), values = [];
    const append = row => {
      const id = String(row?.id || row?.account_id || row?.account || '').trim();
      if (!id || values.some(item => item[0] === id)) return;
      values.push([id, String(row.label || row.name || row.account_label || id)]);
    };
    for (const row of spec.accounts || []) append(row);
    const group = store.engineAccounts?.[target];
    for (const row of group?.items || group?.accounts || []) append(row);
    return values;
  }
  function imOptions(options, value, emptyLabel) {
    const selected = String(value || '');
    const has = options.some(([id]) => id === selected);
    return (emptyLabel ? `<option value=""${!selected ? ' selected' : ''}>${imEscape(emptyLabel)}</option>` : '')
      + options.map(([id, label]) => `<option value="${imEscape(id)}"${id === selected ? ' selected' : ''}>${imEscape(label)}</option>`).join('')
      + (selected && !has ? `<option value="${imEscape(selected)}" selected>${imEscape(selected)}（当前值）</option>` : '');
  }
  function renderImRoute(instance) {
    const route = instance.route_defaults || {}, engine = String(route.engine || 'auto');
    const customOpen = imCustomRouteOpen(instance);
    const models = imModelOptions(engine), accounts = imAccountOptions(engine);
    const engineOptions = imEngineOptions();
    if (engine !== 'auto' && !engineOptions.some(([id]) => id === engine)) engineOptions.push([engine, `${engine}（当前不可用）`]);
    const store = typeof state !== 'undefined' && state && typeof state === 'object' ? state : {};
    const workspaces = (Array.isArray(store.workspaces) ? store.workspaces : []).filter(item => item && (item.path || item.dir)).map(item => [String(item.path || item.dir), String(item.name || item.title || item.path || item.dir)]);
    const workspace = String(route.workspace_dir || '');
    if (workspace && !workspaces.some(([id]) => id === workspace)) workspaces.push([workspace, workspace]);
    const permission = ['auto', 'plan', 'delegate'].includes(route.permission_mode) ? route.permission_mode : 'auto';
    const accountMode = route.account_mode === 'fixed' ? 'fixed' : 'auto';
    const summary = customOpen ? imRouteSummary(instance) : `跟随网页当前设置（${imCurrentWebSummary()}）`;
    const effortOptions = [['', '默认'], ['low', '低 (low)'], ['medium', '中 (medium)'], ['high', '高 (high)'], ['xhigh', '极高 (xhigh)']];
    return `<section class="im-route-section" aria-labelledby="${imTitleId(instance.id)}Route"><div class="im-section-head"><div class="im-route-head-copy"><h6 id="${imTitleId(instance.id)}Route">模型与执行模式</h6><span class="im-route-summary">${imEscape(summary)}</span></div><div class="im-cap-item im-route-switch"><span class="im-cap-label">单独指定模型与模式</span><button type="button" class="setting-switch" role="switch" aria-checked="${customOpen}" aria-label="单独指定模型与模式" data-im-action="toggle-custom-route"><span class="switch-thumb"></span></button></div></div><div class="im-route-body" data-im-route-body${customOpen ? '' : ' hidden'}><div class="im-route-grid">
      <label class="im-field"><span class="im-field-label">模型服务</span><select class="clean-input" name="route_engine" data-im-input="route_engine">${imOptions(engineOptions, engine)}</select></label>
      <label class="im-field"><span class="im-field-label">模型</span><select class="clean-input" name="route_model" data-im-input="route_model" data-im-model-select>${imOptions(models, route.model, '默认模型')}</select><input class="clean-input im-custom-model" name="route_model_custom" value="" placeholder="或手工输入模型 ID" autocomplete="off" data-im-input="route_model_custom" /></label>
      <label class="im-field"><span class="im-field-label">思考深度</span><select class="clean-input" name="route_effort" data-im-input="route_effort">${imOptions(effortOptions, route.effort)}</select></label>
      <label class="im-field"><span class="im-field-label">执行模式</span><select class="clean-input" name="route_permission_mode" data-im-input="route_permission_mode">${imOptions([['delegate', '主审子做'], ['auto', '读写执行'], ['plan', '只读规划']], permission)}</select></label>
      <label class="im-field im-field-wide"><span class="im-field-label">工作区</span><select class="clean-input" name="route_workspace_dir" data-im-input="route_workspace_dir">${imOptions(workspaces, workspace, workspaces.length ? '跟随网页当前工作区' : '暂无可用工作区')}</select></label>
      <label class="im-field"><span class="im-field-label">账号策略</span><select class="clean-input" name="route_account_mode" data-im-input="route_account_mode">${imOptions([['auto', '自动选号'], ['fixed', '固定账号']], accountMode)}</select></label>
      <label class="im-field"><span class="im-field-label">固定账号</span><select class="clean-input" name="route_account" data-im-input="route_account" data-im-account-select${accountMode === 'fixed' ? '' : ' disabled'}>${imOptions(accounts, route.account, '自动选择')}</select></label>
    </div><p class="im-danger-tip" data-im-permission-tip${customOpen && permission === 'auto' ? '' : ' hidden'}>高权限提示：「读写执行」会直接读写文件并运行命令；请仅用于可信聊天，不确定时建议选「只读规划」或「主审子做」。</p></div></section>`;
  }
  function renderImWechatLogin(instance) {
    if (imQrState && imQrState.instanceId === instance.id) return `<div class="im-login-card" data-im-qr-panel>${renderImQrImage()}</div>`;
    if (!instance.configured) return `<div class="im-login-card im-login-empty"><p>此实例尚未绑定微信。扫码后即可独立接收提醒和对话。</p><button type="button" class="soft-btn is-sm is-accent" data-im-action="qr-start">扫码登录</button></div>`;
    const expired = Boolean(instance.context_token_expired), ready = Boolean(instance.context_token_ready);
    let note = '上下文令牌尚未就绪，向此微信机器人发任意消息可刷新';
    if (!instance.enabled && expired) note = '实例未启用且令牌已过期：请先开启，再向此微信机器人发消息刷新';
    else if (!instance.enabled && !ready) note = '实例未启用：请先开启，再向此微信机器人发消息刷新令牌';
    else if (expired) note = '上下文令牌已过期，请在微信向此机器人发任意消息刷新';
    else if (ready) note = '上下文令牌正常';
    return `<div class="im-login-card im-account-card"><div class="im-kv-list"><div class="im-kv-row"><span>备注名</span><strong>${imEscape(instance.name || '未命名')}</strong></div><div class="im-kv-row"><span>绑定账号</span><code class="mono">${imEscape(instance.ilink_user_id || instance.account || '未提供')}</code></div><div class="im-kv-row"><span>Bot ID</span><code class="mono">${imEscape(instance.ilink_bot_id || '未提供')}</code></div></div><p class="im-token-note${expired ? ' is-error' : ready ? ' is-ok' : ''}" data-im-token-warning>${imEscape(note)}</p><div class="im-form-actions"><button type="button" class="soft-btn is-sm is-accent" data-im-action="qr-start">${expired ? '重新扫码' : '重新扫码登录'}</button><button type="button" class="soft-btn is-sm" data-im-action="test">发送测试</button><button type="button" class="soft-btn is-sm is-danger" data-im-action="logout">退出登录</button></div></div>`;
  }
  function renderImQrImage() {
    if (!imQrState) return '';
    if (!/^data:image\/svg\+xml;base64,[A-Za-z0-9+\/=\r\n]+$/.test(String(imQrState.svg || ''))) return `<div class="im-qr-box"><p class="im-channel-note is-error">二维码内容无效，请重新扫码。</p><button type="button" class="soft-btn is-sm" data-im-action="qr-cancel">取消扫码</button></div>`;
    return `<div class="im-qr-box"><img class="im-qr-image" src="${imEscape(imQrState.svg)}" alt="个人微信登录二维码" width="220" height="220" /><p class="im-channel-note" data-im-qr-hint>${imEscape(imQrState.message || '请使用个人微信扫码，并在手机上确认登录。')}</p><button type="button" class="soft-btn is-sm" data-im-action="qr-cancel">取消扫码</button></div>`;
  }
  function renderImPairing(instance) {
    const pairing = instance.pairing || {};
    const active = Boolean(pairing.active && pairing.code && Number(pairing.expires_at) * 1000 > Date.now());
    const result = active ? `<div class="im-pair-result" data-im-pair-result><strong class="im-pair-code mono">${imEscape(pairing.code)}</strong><button type="button" class="soft-btn is-sm" data-im-action="copy-pair" data-im-code="${imEscape(pairing.code)}">复制命令</button><small data-im-pair-remaining>${imEscape(imPairRemaining(instance))}</small></div>` : '';
    const empty = instance.type !== 'wechat' && !imParseUsers(imAllowUsers(instance)).length;
    return `<div class="im-pairing-bar${empty ? ' is-unpaired' : ''}"><div class="im-pairing-copy"><h6>${empty ? '白名单为空 · 尚未配对' : '本实例安全配对'}</h6><p>${empty ? '目前没有允许对话的账号，请生成此实例专属配对码，在聊天中发送 /pair + 配对码。' : '在对应聊天中发送 /pair + 配对码，仅加入此实例白名单。'}</p></div><div class="im-form-actions"><button type="button" class="soft-btn is-sm is-accent" data-im-action="generate-pair">${empty ? '一键生成本实例配对码' : '生成配对码'}</button>${result}</div></div>`;
  }
  function renderImCredentials(instance) {
    const id = instance.id;
    if (instance.type === 'wechat') return renderImWechatLogin(instance) + `<div class="im-form-grid"><label class="im-field im-field-wide"><span class="im-field-label">白名单账号</span><textarea class="clean-input" name="allow_users" rows="2" placeholder="微信账号 ID，逗号或换行分隔" data-im-input="allow_users">${imEscape(imAllowUsers(instance))}</textarea></label><label class="im-field"><span class="im-field-label">默认推送目标</span><input class="clean-input" name="push_target" value="${imEscape(instance.push_target || '')}" data-im-input="push_target" /></label><label class="im-field"><span class="im-field-label">iLink 服务地址</span><input class="clean-input" name="base_url" type="url" inputmode="url" value="${imEscape(instance.base_url || 'https://ilinkai.weixin.qq.com')}" data-im-input="base_url" /></label></div>`;
    const clearKey = `${id}:${instance.type === 'feishu' ? 'app_secret' : 'bot_token'}`;
    const flagged = imClearFlags.get(clearKey);
    if (instance.type === 'feishu') {
      const domain = instance.domain === 'lark' ? 'lark' : 'feishu', secret = Boolean(instance.app_secret_configured);
      return `<div class="im-form-grid"><div class="im-field"><span class="im-field-label">服务区域</span><input type="hidden" name="domain" value="${domain}" data-im-input="domain" /><div class="setting-seg im-domain-seg">${[['feishu', '飞书中国版'], ['lark', 'Lark 国际版']].map(([value, label]) => `<button type="button" data-im-domain="${value}" aria-pressed="${domain === value}">${label}</button>`).join('')}</div></div><label class="im-field"><span class="im-field-label">App ID</span><input class="clean-input" name="app_id"${!imConfig().multi_instance && instance.type === 'feishu' ? ' id="imFeishuAppId"' : ''} value="${imEscape(instance.app_id || '')}" autocomplete="off" data-im-input="app_id" /></label><label class="im-field im-field-wide"><span class="im-field-label">App Secret</span><input class="clean-input" name="app_secret" type="password" autocomplete="new-password" placeholder="${imEscape(flagged ? '保存后清除' : secret ? '已配置，留空保持不变' : '填写应用密钥')}" data-im-input="app_secret" /></label><label class="im-field im-field-wide"><span class="im-field-label">白名单</span><textarea class="clean-input" name="allow_users" rows="2" placeholder="open_id 或 chat_id，逗号或换行分隔" data-im-input="allow_users">${imEscape(imAllowUsers(instance))}</textarea></label><label class="im-field"><span class="im-field-label">推送目标 ID</span><input class="clean-input" name="push_target" value="${imEscape(instance.push_target || '')}" data-im-input="push_target" /></label><label class="im-field"><span class="im-field-label">目标类型</span><select class="clean-input" name="push_target_type" data-im-input="push_target_type">${imOptions([['open_id', 'open_id（用户）'], ['chat_id', 'chat_id（群组）']], instance.push_target_type)}</select></label></div><div class="im-form-actions"><button type="button" class="soft-btn is-sm" data-im-action="verify">验证凭据</button>${secret ? `<button type="button" class="soft-btn is-sm" data-im-action="clear-secret">清除密钥</button>` : ''}</div>`;
    }
    const token = Boolean(instance.bot_token_configured);
    return `<div class="im-form-grid"><label class="im-field im-field-wide"><span class="im-field-label">Bot Token</span><input class="clean-input" name="bot_token" type="password" autocomplete="new-password" placeholder="${imEscape(flagged ? '保存后清除' : token ? '已配置，留空保持不变' : '填写 Bot Token')}" data-im-input="bot_token" /></label><label class="im-field im-field-wide"><span class="im-field-label">白名单</span><textarea class="clean-input" name="allow_users" rows="2" placeholder="chat_id 或 user_id，逗号或换行分隔" data-im-input="allow_users">${imEscape(imAllowUsers(instance))}</textarea></label><label class="im-field"><span class="im-field-label">默认推送 chat_id</span><input class="clean-input" name="push_target" value="${imEscape(instance.push_target || '')}" data-im-input="push_target" /></label><label class="im-field"><span class="im-field-label">代理地址</span><input class="clean-input" name="proxy_url" type="url" inputmode="url" value="${imEscape(instance.proxy_url || '')}" placeholder="输入代理地址（可选）" data-im-input="proxy_url" /></label></div><div class="im-form-actions"><button type="button" class="soft-btn is-sm" data-im-action="verify">验证 Token</button>${token ? `<button type="button" class="soft-btn is-sm" data-im-action="clear-secret">清除 Token</button>` : ''}</div>`;
  }
  function renderImInstancePanel(instance) {
    return `<div class="im-channel-panel" role="tabpanel" data-im-panel="${imEscape(instance.id)}" aria-labelledby="${imTitleId(instance.id)}"><div class="im-panel-head"><div class="im-panel-brand"><span class="im-channel-icon is-${instance.type}">${imChannelIcons[instance.type]}</span><div><h5 id="${imTitleId(instance.id)}">${imEscape(instance.name || imChannelNames[instance.type])}</h5><p>${imEscape(imChannelMeta[instance.type].subtitle)}</p></div></div><div class="im-panel-head-actions">${imSwitch(instance, 'enabled', '启用此实例')}</div></div><form class="im-form" data-im-form="${imEscape(instance.id)}"><div class="im-form-grid"><label class="im-field im-field-wide"><span class="im-field-label">实例备注名</span><input class="clean-input" name="name" value="${imEscape(instance.name || '')}" placeholder="输入通道名称" autocomplete="off" data-im-input="name" /></label></div><div class="im-cap-row">${imSwitch(instance, 'chat_enabled', '允许双向对话')}</div>${renderImScope(instance)}${renderImCredentials(instance)}${renderImRoute(instance)}<div class="im-form-actions"><button type="submit" class="soft-btn is-sm is-accent" data-im-submit="${imEscape(instance.id)}">保存此实例</button><button type="button" class="soft-btn is-sm" data-im-action="test">发送测试</button>${instance.type !== 'wechat' ? '<button type="button" class="soft-btn is-sm" data-im-action="verify">验证</button>' : ''}<button type="button" class="soft-btn is-sm is-danger" data-im-action="delete">删除实例</button></div></form>${renderImPairing(instance)}${imRuntimeNote(instance)}</div>`;
  }
  function renderImChannelsBlock() {
    const config = imConfig(), instances = config.instances;
    const enabledCount = instances.filter(item => item.enabled).length;
    const statusText = imActionNotice.text || (imChannelsLoading ? '正在读取通道配置…' : '');
    return `<section class="setting-card im-channels-card" aria-labelledby="imChannelsHeading"><div class="im-card-head"><div class="im-card-title-wrap"><div class="im-card-title-row"><h4 id="imChannelsHeading">IM 聊天通道</h4><span class="push-status-pill${enabledCount ? ' is-ok' : ''}" data-im-enabled-count>${enabledCount ? `已启用 ${enabledCount} 个实例` : '未启用'}</span></div><p class="im-card-sub">每个实例独立登录、配对，默认跟随网页当前模型与执行模式</p></div><div class="im-card-head-actions"><button type="button" class="soft-btn is-sm" data-im-action="test" data-im-channel="all">测试已启用</button><button type="button" class="soft-btn is-sm" data-im-action="refresh">刷新</button></div></div>${config.leader === false ? '<p class="im-leader-banner" role="alert">正在平滑更新服务，通道配置将在主服务就绪后生效。</p>' : ''}<p id="imActionStatus" class="push-action-status${imActionNotice.isError ? ' is-error' : ''}" role="status" aria-live="polite" data-im-status-text>${imEscape(statusText)}</p>${renderImInstanceBar()}${imActive() ? renderImInstancePanel(imActive()) : '<p class="im-channel-note">暂无实例，请先新增一个聊天通道。</p>'}</section>`;
  }

  function imCaptureTransientState() {
    const root = imQuery('#imChannelsBlock');
    if (!root) return;
    for (const form of root.querySelectorAll('form[data-im-form]')) {
      const key = form.dataset.imForm, stored = imDraftStore.get(key) || new Map();
      for (const field of form.querySelectorAll('[data-im-input]')) {
        if (imDirtyFields.has(`${key}:${field.name}`)) stored.set(field.name, field.value);
        else stored.delete(field.name);
      }
      if (stored.size) imDraftStore.set(key, stored); else imDraftStore.delete(key);
    }
  }
  function imRestoreTransientState(root) {
    if (!root) return;
    for (const form of root.querySelectorAll('form[data-im-form]')) {
      const draft = imDraftStore.get(form.dataset.imForm);
      if (draft) for (const [name, value] of draft) { const field = form.elements[name]; if (field) field.value = value; }
      const instance = imFindInstance(form.dataset.imForm);
      if (instance) {
        imSyncRouteControls(form, instance);
        const scope = form.elements.push_scope?.value;
        for (const button of form.querySelectorAll('[data-im-scope]')) button.setAttribute('aria-pressed', String(button.dataset.imScope === scope));
        const domain = form.elements.domain?.value;
        for (const button of form.querySelectorAll('[data-im-domain]')) button.setAttribute('aria-pressed', String(button.dataset.imDomain === domain));
      }
    }
  }
  function imResetTransient(key) {
    const names = key ? [key] : [...imInstances().map(item => String(item.id)), 'defaults'];
    for (const name of names) {
      for (const field of imDirtyFields) if (field.startsWith(`${name}:`)) imDirtyFields.delete(field);
      imDraftStore.delete(name);
      imCustomRouteState.delete(name);
      for (const flag of imClearFlags.keys()) if (flag.startsWith(`${name}:`)) imClearFlags.delete(flag);
    }
  }
  function refreshImChannelsBlock() {
    const block = imQuery('#imChannelsBlock');
    if (!block) return false;
    const scroller = block.closest('#settingsPane') || block.closest('#sheetBody');
    const scrollTop = scroller ? scroller.scrollTop : 0;
    imCaptureTransientState();
    block.innerHTML = renderImChannelsBlock();
    imRestoreTransientState(block);
    imSyncPairTimer();
    imSyncStatusTimer();
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    if (scroller) scroller.scrollTop = scrollTop;
    return true;
  }
  function setImActionNotice(text, isError = false) {
    imActionNotice = { text: String(text || ''), isError: Boolean(isError) };
    const status = imQuery('#imActionStatus');
    if (status) { status.textContent = imActionNotice.text; status.classList.toggle('is-error', imActionNotice.isError); }
  }
  function imPairRemaining(instance) {
    const pairing = instance?.pairing || imConfig().pairing || {};
    if (!pairing.active || !pairing.code || !Number(pairing.expires_at)) return '';
    const seconds = Math.max(0, Math.ceil(Number(pairing.expires_at) - Date.now() / 1000));
    return seconds > 0 ? `剩余 ${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒` : '配对码已过期';
  }
  function imSyncPairTimer() {
    const active = imInstances().some(item => item.pairing?.active && item.pairing?.code);
    if (!active || imPageHidden() || typeof setInterval !== 'function') { stopImPairTimer(); return; }
    if (imPairTimer !== null) return;
    imPairTimer = setInterval(() => {
      if (imPageHidden()) { stopImPairTimer(); return; }
      const instance = imActive();
      const remaining = imQuery('[data-im-pair-remaining]');
      if (remaining && instance) remaining.textContent = imPairRemaining(instance);
    }, 1000);
  }
  function stopImPairTimer() { if (imPairTimer !== null) clearInterval(imPairTimer); imPairTimer = null; }
  function imPageHidden() {
    if (typeof document !== 'undefined' && document.hidden) return true;
    const overlay = imQuery('#sheetOverlay');
    return Boolean(overlay && overlay.hidden);
  }
  function imSettingsVisible() {
    const block = imQuery('#imChannelsBlock'), overlay = imQuery('#sheetOverlay');
    return Boolean(block && (!overlay || !overlay.hidden) && !imPageHidden());
  }
  function stopImStatusTimer() { if (imStatusTimer !== null) clearInterval(imStatusTimer); imStatusTimer = null; }
  // 宿主设置页通过这些顶层入口切换通道状态轮询，保持原有调用契约。
  function startImStatusPolling() { imSyncStatusTimer(); }
  function stopImStatusPolling() { stopImStatusTimer(); }
  function imSyncStatusTimer() {
    if (!imSettingsVisible() || typeof setInterval !== 'function') { stopImStatusTimer(); return; }
    if (imStatusTimer !== null) return;
    imStatusTimer = setInterval(() => {
      if (!imSettingsVisible()) { stopImStatusTimer(); return; }
      void refreshImRuntimeSilently();
    }, imStatusRefreshMs);
  }
  // 合并服务端配置与本地未过期配对码；兼容实例无 pairing、仅顶层返回的真实响应。
  function imMergeServerConfig(raw) {
    const data = imNormalizeData(raw);
    const previous = imChannelsData ? imConfig() : null;
    const rawInstances = new Map((Array.isArray(raw?.instances) ? raw.instances : []).map(item => [String(item?.id || ''), item]));
    const now = Date.now() / 1000;
    for (const instance of data.instances) {
      const own = rawInstances.get(String(instance.id))?.pairing;
      if (own && typeof own === 'object') { instance.pairing = own; continue; }
      const top = data.pairing;
      if (top?.active && top.code && String(top.instance_id || '') === String(instance.id)) { instance.pairing = top; continue; }
      if (!data.multi_instance && top?.active && top.code && !top.instance_id) { instance.pairing = top; continue; }
      const old = previous?.instances.find(item => String(item.id) === String(instance.id))?.pairing;
      instance.pairing = old?.active && old.code && Number(old.expires_at) > now ? old : { active: false, code: '', expires_at: 0 };
    }
    return data;
  }
  async function refreshImRuntimeSilently() {
    if (imStatusInFlight || imPageHidden() || !imSettingsVisible()) return;
    imStatusInFlight = true;
    try {
      const data = imMergeServerConfig(await imFetch('/api/im/config', { silent: true }));
      imChannelsData = data; imChannelsLoaded = true;
      refreshImChannelsBlock();
    } catch (_) { /* 静默刷新失败不打扰草稿，也不覆盖最近一次运行状态。 */ }
    finally { imStatusInFlight = false; }
  }
  function imApplyConfig(config) {
    if (!config || typeof config !== 'object') return;
    imChannelsData = imMergeServerConfig(config);
    imChannelsLoaded = true;
    refreshImChannelsBlock();
  }
  function imIsConflict(error) {
    const status = Number(error?.status || error?.statusCode || error?.response?.status);
    return status === 409 || /409|version|版本|冲突/i.test(String(error?.message || error));
  }
  async function imConflictRefresh(error) {
    const message = imIsConflict(error) ? '配置已在其他页面更新，已刷新最新状态，请核对后重试。' : imErrorMessage(error);
    setImActionNotice(message, true); imToast(message);
    try { await loadImChannelsData(true, { preserveDrafts: true, silent: true }); } catch (_) {}
  }
  async function loadImChannelsData(force = false, options = {}) {
    if (imChannelsRequest) return imChannelsRequest;
    if (!force && imChannelsLoaded && imChannelsData) return imConfig();
    const preserve = Boolean(options.preserveDrafts);
    const silent = Boolean(options.silent);
    imChannelsLoading = !silent;
    if (!silent) refreshImChannelsBlock();
    imChannelsRequest = (async () => {
      try {
        const data = imMergeServerConfig(await imFetch('/api/im/config', { silent: true }));
        if (force && !preserve) imResetTransient();
        imChannelsData = data; imChannelsLoaded = true;
        if (!imFindInstance(imActiveInstance)) imActiveInstance = imInstances()[0]?.id || '';
        if (!silent) setImActionNotice('');
        return imConfig();
      } catch (error) {
        if (!silent) setImActionNotice(imErrorMessage(error), true);
        throw error;
      } finally {
        imChannelsLoading = false; imChannelsRequest = null;
        if (!silent || imSettingsVisible()) refreshImChannelsBlock();
      }
    })();
    return imChannelsRequest;
  }
  async function runImChannelAction(button, pendingText, action, successText) {
    if (!button || button.disabled) return;
    const original = button.textContent, originalDisabled = button.disabled;
    button.disabled = true; button.textContent = pendingText; button.setAttribute('aria-busy', 'true');
    setImActionNotice(pendingText);
    try {
      const result = await action();
      if (result && result.ok === false) throw new Error(result.error || result.message || '操作失败');
      const message = typeof successText === 'function' ? successText(result) : successText;
      if (message !== false) { setImActionNotice(message || '操作完成'); imToast(message || '操作完成'); }
      return result;
    } catch (error) {
      const message = imErrorMessage(error); setImActionNotice(message, true); imToast(message); return null;
    } finally {
      if (button.isConnected) { button.disabled = originalDisabled; button.textContent = original; button.removeAttribute('aria-busy'); }
    }
  }
  function imCheckResponse(result, fallback) {
    if (!result || result.ok === false) throw new Error(result?.error || result?.message || fallback || '操作失败');
    return result;
  }
  function imInstancePath(id, suffix = '') { return `/api/im/instances/${encodeURIComponent(id)}${suffix}`; }
  function imVersioned(payload) { return { expected_version: imConfig().config_version, ...payload }; }
  async function handleImChannelsToggle(button) {
    const instance = imFindInstance(button.dataset.imToggle), field = button.dataset.imField;
    if (!instance || !['enabled', 'chat_enabled'].includes(field)) return;
    const value = button.dataset.imValue === 'true';
    button.setAttribute('aria-checked', String(value)); button.disabled = true;
    try {
      const payload = { [field]: value };
      const result = imCheckResponse(imConfig().multi_instance ? await imPatch(imInstancePath(instance.id), imVersioned(payload)) : await imPost('/api/im/config', { [instance.type]: payload }), '开关保存失败');
      imApplyConfig(result.config || result);
      setImActionNotice(`${instance.name || imChannelNames[instance.type]}${field === 'enabled' ? (value ? '已启用' : '已停用') : (value ? '允许双向对话' : '已关闭双向对话')}`);
      if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
    } catch (error) { await imConflictRefresh(error); }
    finally { if (button.isConnected) button.disabled = false; }
  }
  async function handleImPairCode(button) {
    const instance = imActive(); if (!instance) return;
    return runImChannelAction(button, '生成中…', async () => {
      const result = imCheckResponse(imConfig().multi_instance ? await imPost(imInstancePath(instance.id, '/pair-code'), { ttl_sec: 600 }) : await imPost('/api/im/pair-code', { channel: instance.type, ttl_sec: 600 }), '配对码生成失败');
      if (result.config) imChannelsData = imMergeServerConfig(result.config);
      const next = imFindInstance(instance.id) || imActive();
      next.pairing = { active: true, code: result.code || '', expires_at: result.expires_at || 0 };
      imChannelsData.instances = imInstances().map(item => item.id === next.id ? next : item);
      refreshImChannelsBlock();
      return result;
    }, '本实例配对码已生成，请在有效期内使用。');
  }
  async function copyImPairCode(button) {
    const text = `/pair ${String(button.dataset.imCode || '').trim()}`; let copied = false;
    try { if (typeof copyTextSafe === 'function') copied = await copyTextSafe(text); } catch (_) {}
    if (!copied) try { if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); copied = true; } } catch (_) {}
    setImActionNotice(copied ? '配对命令已复制。' : '复制失败，请手动复制配对码。', !copied);
  }
  async function handleImTest(button) {
    const instance = imFindInstance(button.dataset.imChannel) || imActive();
    const channel = button.dataset.imChannel === 'all' ? 'all' : instance?.type;
    if (!channel) return;
    return runImChannelAction(button, '测试中…', async () => {
      const payload = channel === 'all' ? { channel: 'all' } : imConfig().multi_instance ? { channel, instance_id: instance.id } : { channel };
      const result = imCheckResponse(imConfig().multi_instance && channel !== 'all' ? await imPost(imInstancePath(instance.id, '/test'), {}) : await imPost('/api/im/test', payload), '测试发送失败');
      const failed = (Array.isArray(result.results) ? result.results : []).filter(item => item && item.ok === false);
      if (failed.length) throw new Error(failed.map(item => item.error || item.message || '发送失败').join('；'));
      return result;
    }, '测试已发送。');
  }
  async function handleImVerify(button) {
    const instance = imActive(); if (!instance || instance.type === 'wechat') return;
    const form = imCurrentForm(instance.id), payload = {};
    if (instance.type === 'feishu') {
      payload.domain = imFormValue(form, 'domain'); payload.app_id = imFormValue(form, 'app_id');
      const secret = imFormValue(form, 'app_secret'); if (secret) payload.app_secret = secret;
    } else {
      const token = imFormValue(form, 'bot_token'); if (token) payload.bot_token = token;
      payload.proxy_url = imFormValue(form, 'proxy_url');
    }
    return runImChannelAction(button, '验证中…', async () => imCheckResponse(imConfig().multi_instance ? await imPost(imInstancePath(instance.id, '/verify'), payload) : await imPost('/api/im/verify', { channel: instance.type, ...payload }), '凭据验证失败'), result => result.message || '凭据验证通过。');
  }
  async function handleImClearSecret(button) {
    const instance = imActive(); if (!instance) return;
    const key = `${instance.id}:${instance.type === 'feishu' ? 'app_secret' : 'bot_token'}`;
    imClearFlags.set(key, true); imDirtyFields.add(`${instance.id}:${key.split(':').pop()}`);
    refreshImChannelsBlock(); setImActionNotice('保存此实例后将清除已配置密钥。');
  }

  function imSavedFieldValue(key, fieldName) {
    if (key === 'defaults') {
      const defaults = imConfig().defaults;
      if (fieldName === 'engine') return String(defaults.engine || 'auto');
      if (fieldName === 'permission_mode') return ['auto', 'plan', 'delegate'].includes(defaults.permission_mode) ? defaults.permission_mode : 'auto';
      if (fieldName === 'account_mode') return defaults.account_mode === 'fixed' ? 'fixed' : 'auto';
      return String(defaults[fieldName] == null ? '' : defaults[fieldName]).trim();
    }
    const instance = imFindInstance(key); if (!instance) return '';
    if (fieldName.startsWith('route_')) {
      const routeField = fieldName.slice(6), route = instance.route_defaults || {};
      if (routeField === 'engine') return String(route.engine || 'auto');
      if (routeField === 'permission_mode') return ['auto', 'plan', 'delegate'].includes(route.permission_mode) ? route.permission_mode : 'auto';
      if (routeField === 'account_mode') return route.account_mode === 'fixed' ? 'fixed' : 'auto';
      return String(route[routeField] == null ? '' : route[routeField]).trim();
    }
    if (fieldName === 'app_secret' || fieldName === 'bot_token') return '';
    if (fieldName === 'allow_users') return imAllowUsers(instance).trim();
    if (fieldName === 'name') return String(instance.name || '').trim();
    if (fieldName === 'push_scope') return ['all', 'off'].includes(instance.push_scope) ? instance.push_scope : 'bound_only';
    if (fieldName === 'domain') return instance.domain === 'lark' ? 'lark' : 'feishu';
    if (fieldName === 'push_target_type') return instance.push_target_type === 'chat_id' ? 'chat_id' : 'open_id';
    if (fieldName === 'base_url') return String(instance.base_url || 'https://ilinkai.weixin.qq.com').trim();
    return String(instance[fieldName] == null ? '' : instance[fieldName]).trim();
  }
  function imCollectValues(key) {
    const values = {}, form = key === 'defaults' ? imQuery('form[data-im-form="defaults"]') : imCurrentForm(key);
    for (const fieldName of imInstanceFields[imFindInstance(key)?.type] || imInstanceFields.defaults) values[fieldName] = form ? imFormValue(form, fieldName) : imSavedFieldValue(key, fieldName);
    if (!form && imDraftStore.has(key)) for (const [name, value] of imDraftStore.get(key)) values[name] = String(value == null ? '' : value).trim();
    const custom = key === 'defaults' ? null : form ? form.elements.route_model_custom : null;
    const customValue = String(custom?.value || (form ? '' : imDraftStore.get(key)?.get('route_model_custom')) || '').trim();
    if (key !== 'defaults' && customValue) values.route_model = customValue;
    return values;
  }
  function imIsFormDirty(key) {
    const values = imCollectValues(key);
    const fields = imInstanceFields[imFindInstance(key)?.type] || imInstanceFields.defaults;
    for (const fieldName of fields) {
      if (!imDirtyFields.has(`${key}:${fieldName}`) && !(fieldName === 'app_secret' || fieldName === 'bot_token') && !(fieldName === 'route_model_custom')) continue;
      const current = fieldName === 'route_model_custom' ? '' : String(values[fieldName] == null ? '' : values[fieldName]).trim();
      const saved = fieldName === 'route_model_custom' ? '' : imSavedFieldValue(key, fieldName);
      if (current !== saved) return true;
    }
    return [...imClearFlags.keys()].some(flag => flag.startsWith(`${key}:`));
  }
  function getImDirtyItems() {
    const keys = imInstances().map(item => String(item.id));
    // 仅当页面确实存在旧的全局默认表单时才纳入扫描，避免已移除区块误报脏状态。
    if (imQuery('form[data-im-form="defaults"]')) keys.push('defaults');
    return keys.filter(key => imIsFormDirty(key)).map(key => ({ kind: key, key, label: key === 'defaults' ? imFormLabels.defaults : `${imFindInstance(key)?.name || imChannelNames[imFindInstance(key)?.type]} · ${imFindInstance(key)?.type === 'wechat' ? '微信' : imChannelNames[imFindInstance(key)?.type]}`, form: key === 'defaults' ? imQuery('form[data-im-form="defaults"]') : imCurrentForm(key) }));
  }
  function imBuildPatch(key, values) {
    const patch = {};
    if (key === 'defaults') {
      for (const field of imInstanceFields.defaults) if (imDirtyFields.has(`defaults:${field}`) && values[field] !== imSavedFieldValue(key, field)) patch[field] = values[field];
      return patch;
    }
    const instance = imFindInstance(key), route = {};
    for (const field of imInstanceFields[instance.type]) {
      if (field === 'app_secret' || field === 'bot_token') {
        if (values[field]) patch[field] = values[field];
        else if (imClearFlags.has(`${key}:${field}`)) patch[instance.type === 'feishu' ? 'clear_secret' : 'clear_token'] = true;
        continue;
      }
      if (!imDirtyFields.has(`${key}:${field}`) || values[field] === imSavedFieldValue(key, field)) continue;
      if (field.startsWith('route_')) route[field.slice(6)] = values[field];
      else patch[field] = field === 'allow_users' ? imParseUsers(values[field]) : values[field];
    }
    if (imDirtyFields.has(`${key}:route_model_custom`) && !imDirtyFields.has(`${key}:route_model`)) route.model = String(values.route_model || '').trim();
    if (Object.keys(route).length) patch.route_defaults = route;
    return patch;
  }
  async function imSaveInstance(key, values) {
    const patch = imBuildPatch(key, values);
    if (!Object.keys(patch).length) return true;
    // 全局默认路由始终走配置接口，与实例更新接口严格分离。
    if (key === 'defaults') {
      const result = imCheckResponse(await imPost('/api/im/config', { defaults: patch }), '保存失败');
      imApplyConfig(result.config || result);
      imResetTransient(key);
      return true;
    }
    const instance = imFindInstance(key);
    if (!imConfig().multi_instance) {
      const legacy = { ...patch }; delete legacy.route_defaults;
      const result = imCheckResponse(await imPost('/api/im/config', { [instance.type]: legacy, ...(patch.route_defaults ? { defaults: patch.route_defaults } : {}) }), '保存失败');
      imChannelsData = imMergeServerConfig(result.config || result);
    } else {
      const result = imCheckResponse(await imPatch(imInstancePath(key), imVersioned(patch)), '保存失败');
      imApplyConfig(result.config || result);
    }
    imResetTransient(key);
    return true;
  }
  async function saveAllDirtyImForms({ skipRefresh = false } = {}) {
    imCaptureTransientState();
    const items = getImDirtyItems();
    for (const item of items) {
      try { await imSaveInstance(item.kind, imCollectValues(item.kind)); }
      catch (error) { await imConflictRefresh(error); return false; }
    }
    if (items.length) setImActionNotice(`已保存 ${items.length} 项改动。`);
    if (!skipRefresh) refreshImChannelsBlock();
    else if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    return true;
  }
  function discardImChanges() { imResetTransient(); refreshImChannelsBlock(); if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar(); }
  // 保留调用方按布尔语义查询未保存状态的兼容入口。
  function hasUnsavedImChanges() { return getImDirtyItems().length > 0; }
  async function handleImChannelsSubmit(form) {
    if (!form || !form.matches?.('form[data-im-form]')) return false;
    const key = form.dataset.imForm, button = form.querySelector('[data-im-submit]') || form.querySelector('[type="submit"]');
    const result = await runImChannelAction(button, '保存中…', async () => { await imSaveInstance(key, imCollectValues(key)); return { ok: true }; }, '此实例配置已保存。');
    if (!result) return false;
    if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已保存');
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    return true;
  }

  function imSyncRouteControls(form, instance) {
    if (!form) return;
    const engine = form.elements.route_engine?.value || 'auto';
    const model = form.elements.route_model, custom = form.elements.route_model_custom;
    const models = imModelOptions(engine), route = instance?.route_defaults || {};
    if (model) {
      const current = custom && String(custom.value || '').trim() ? String(custom.value).trim() : String(model.value || route.model || '');
      model.innerHTML = imOptions(models, current, '默认模型');
    }
    const account = form.elements.route_account;
    if (account) {
      account.innerHTML = imOptions(imAccountOptions(engine), account.value || route.account, '自动选择');
      account.disabled = form.elements.route_account_mode?.value !== 'fixed';
    }
    const permission = form.elements.route_permission_mode?.value, tip = form.querySelector('[data-im-permission-tip]');
    if (tip) tip.hidden = !imCustomRouteOpen(instance) || permission !== 'auto';
  }
  // 切换实例是否单独指定路由；关闭时把表单路由字段恢复为跟随默认并标记待保存。
  function handleImCustomRouteToggle(button) {
    const form = button.closest?.('form[data-im-form]') || imCurrentForm(imActive()?.id);
    const instance = imFindInstance(form?.dataset.imForm) || imActive();
    if (!instance) return;
    const id = String(instance.id);
    const nextOpen = !imCustomRouteOpen(instance);
    imCustomRouteState.set(id, nextOpen);
    if (!nextOpen && form) {
      const resetFields = {
        route_engine: 'auto', route_model: '', route_model_custom: '', route_effort: '',
        route_workspace_dir: '', route_permission_mode: 'auto', route_account_mode: 'auto', route_account: ''
      };
      for (const [name, value] of Object.entries(resetFields)) {
        const field = form.elements[name];
        if (field) field.value = value;
      }
      for (const [name, value] of Object.entries(resetFields)) {
        if (name === 'route_model_custom') { imDirtyFields.delete(`${id}:${name}`); continue; }
        if (value !== imSavedFieldValue(id, name)) imDirtyFields.add(`${id}:${name}`);
        else imDirtyFields.delete(`${id}:${name}`);
      }
    }
    refreshImChannelsBlock();
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }
  async function handleImQrStart(button) {
    if (imBusyKey === 'qr-start') return;
    const instance = imActive(); if (!instance || instance.type !== 'wechat') return;
    imBusyKey = 'qr-start'; stopImQrTimer();
    return runImChannelAction(button, '正在获取二维码…', async () => {
      const form = imCurrentForm(instance.id), baseUrl = form ? imFormValue(form, 'base_url') : instance.base_url;
      const result = imCheckResponse(imConfig().multi_instance ? await imPost(imInstancePath(instance.id, '/wechat/qr/start'), baseUrl ? { base_url: baseUrl } : {}) : await imPost('/api/im/wechat/qr/start', baseUrl ? { base_url: baseUrl } : {}), '二维码获取失败');
      const generation = ++imQrGeneration;
      imQrState = { id: String(result.qr_id || ''), instanceId: instance.id, svg: String(result.qrcode_svg || ''), status: result.status || 'wait', message: result.message || '', startedAt: Date.now() };
      if (!imQrState.id) throw new Error('二维码标识缺失，请重试');
      refreshImChannelsBlock();
      if (imQrState.status === 'confirmed') handleImQrConfirmed(result.config); else scheduleImQrPoll(generation);
      return result;
    }, false).finally(() => { imBusyKey = ''; });
  }
  function stopImQrTimer() { imQrGeneration++; if (imQrTimer !== null) clearTimeout(imQrTimer); imQrTimer = null; }
  // 主动取消、退出或超时才销毁二维码；切后台只暂停定时器并保留 qr_id。
  function stopImQrPolling() { stopImQrTimer(); stopImPairTimer(); imQrState = null; imQrInFlight = false; }
  function pauseImQrPolling() { stopImQrTimer(); stopImPairTimer(); stopImStatusTimer(); }
  function scheduleImQrPoll(generation) {
    if (generation !== imQrGeneration || !imQrState || imPageHidden()) return;
    if (imQrTimer !== null) clearTimeout(imQrTimer);
    imQrTimer = setTimeout(() => { void pollImQrStatus(generation); }, imQrIntervalMs);
  }
  function handleImQrConfirmed(config) {
    const message = imQrState?.message || '微信登录已确认。', instanceId = imQrState?.instanceId;
    imQrState = null; stopImQrTimer();
    if (config) { imResetTransient(instanceId); imApplyConfig(config); }
    else refreshImChannelsBlock();
    setImActionNotice(message || '微信登录已确认。'); imToast(message || '微信登录已确认。');
  }
  async function pollImQrStatus(generation) {
    if (generation !== imQrGeneration || !imQrState || imQrInFlight) return;
    if (imPageHidden() || !imSettingsVisible()) { pauseImQrPolling(); return; }
    if (Date.now() - imQrState.startedAt > imQrMaxWaitMs) {
      const message = '二维码已超时，请重新扫码。'; imQrState = null; stopImQrTimer(); refreshImChannelsBlock(); setImActionNotice(message, true); return;
    }
    const qrId = imQrState.id, instanceId = imQrState.instanceId; imQrInFlight = true;
    try {
      const result = imCheckResponse(await imFetch(imConfig().multi_instance ? `${imInstancePath(instanceId, '/wechat/qr/status')}?qr_id=${encodeURIComponent(qrId)}` : `/api/im/wechat/qr/status?qr_id=${encodeURIComponent(qrId)}`, { silent: true }), '登录状态读取失败');
      if (generation !== imQrGeneration || !imQrState || imQrState.id !== qrId) return;
      if (result.qr_id && String(result.qr_id) !== qrId) return;
      imQrState.status = String(result.status || 'wait'); imQrState.message = String(result.message || '');
      if (result.config) imChannelsData = imMergeServerConfig(result.config);
      if (imQrState.status === 'confirmed') { handleImQrConfirmed(result.config); return; }
      if (imQrState.status === 'expired') { imQrState = null; stopImQrTimer(); refreshImChannelsBlock(); setImActionNotice(result.message || '二维码已过期，请重新扫码。', true); return; }
      const hint = imQuery('[data-im-qr-hint]'); if (hint) hint.textContent = result.message || '请使用个人微信扫码，并在手机上确认登录。';
      scheduleImQrPoll(generation);
    } catch (error) {
      if (generation !== imQrGeneration || !imQrState) return;
      setImActionNotice(imErrorMessage(error), true); scheduleImQrPoll(generation);
    } finally { imQrInFlight = false; }
  }
  async function handleImLogout(button) {
    const instance = imActive(); if (!instance || instance.type !== 'wechat') return;
    stopImQrTimer(); imQrState = null;
    return runImChannelAction(button, '退出中…', async () => {
      const result = imCheckResponse(imConfig().multi_instance ? await imPost(imInstancePath(instance.id, '/wechat/logout'), { clear_bindings: true }) : await imPost('/api/im/wechat/logout', {}), '退出登录失败');
      imResetTransient(instance.id); imApplyConfig(result.config || result); return result;
    }, '此微信实例已退出登录。');
  }
  async function handleImAddInstance(button) {
    const type = button.dataset.imChannel; if (!imChannelOrder.includes(type) || imBusyKey === 'add') return;
    imBusyKey = 'add';
    return runImChannelAction(button, '新增中…', async () => {
      const defaults = imConfig().defaults;
      const result = imCheckResponse(await imPost('/api/im/instances', { type, name: `${imChannelNames[type]} ${imInstances().filter(item => item.type === type).length + 1}`, push_scope: 'bound_only', route_defaults: { ...defaults } }), '新增实例失败');
      imApplyConfig(result.config || { ...imConfig(), instances: [...imInstances(), result.instance] });
      imActiveInstance = String(result.instance?.id || imInstances().at(-1)?.id || '');
      refreshImChannelsBlock(); return result;
    }, '实例已新增，请完成独立配置。').finally(() => { imBusyKey = ''; });
  }
  async function handleImDeleteInstance(button) {
    const instance = imActive(); if (!instance) return;
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(`确定删除“${instance.name || imChannelNames[instance.type]}”？此操作不可撤销。`)) return;
    return runImChannelAction(button, '删除中…', async () => {
      const result = imCheckResponse(imConfig().multi_instance ? await imDelete(imInstancePath(instance.id)) : await imPost('/api/im/config', { [instance.type]: { enabled: false } }), '删除实例失败');
      imResetTransient(instance.id); imApplyConfig(result.config || result); imActiveInstance = imInstances()[0]?.id || ''; refreshImChannelsBlock(); return result;
    }, '实例已删除。');
  }
  function handleImChannelTab(button) {
    const id = String(button.dataset.imTab || '');
    if (!imFindInstance(id) || id === imActive()?.id) return;
    imCaptureTransientState(); imActiveInstance = id; refreshImChannelsBlock();
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }
  function handleImDomainPick(button) {
    const form = button.closest?.('form[data-im-form]'), instance = imFindInstance(form?.dataset.imForm);
    if (!instance || instance.type !== 'feishu') return;
    const domain = button.dataset.imDomain === 'lark' ? 'lark' : 'feishu';
    if (form.elements.domain) form.elements.domain.value = domain;
    imDirtyFields.add(`${instance.id}:domain`);
    for (const node of form.querySelectorAll('[data-im-domain]')) node.setAttribute('aria-pressed', String(node.dataset.imDomain === domain));
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }
  function handleImScopePick(button) {
    const form = button.closest?.('form[data-im-form]'), instance = imFindInstance(form?.dataset.imForm);
    if (!instance || !['bound_only', 'all', 'off'].includes(button.dataset.imScope)) return;
    if (form.elements.push_scope) form.elements.push_scope.value = button.dataset.imScope;
    imDirtyFields.add(`${instance.id}:push_scope`);
    for (const node of form.querySelectorAll('[data-im-scope]')) node.setAttribute('aria-pressed', String(node.dataset.imScope === button.dataset.imScope));
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }
  async function handleImChannelsClick(button) {
    if (!button || button.disabled || !button.closest?.('#imChannelsBlock')) return;
    if (button.dataset.imTab !== undefined) return handleImChannelTab(button);
    if (button.dataset.imDomain !== undefined) return handleImDomainPick(button);
    if (button.dataset.imScope !== undefined) return handleImScopePick(button);
    if (button.dataset.imToggle) return handleImChannelsToggle(button);
    const action = button.dataset.imAction; if (!action) return;
    if (action === 'add') return handleImAddInstance(button);
    if (action === 'scope') return handleImScopePick(button);
    if (action === 'delete') return handleImDeleteInstance(button);
    if (action === 'generate-pair') return handleImPairCode(button);
    if (action === 'copy-pair') return copyImPairCode(button);
    if (action === 'test') return handleImTest(button);
    if (action === 'verify') return handleImVerify(button);
    if (action === 'clear-secret') return handleImClearSecret(button);
    if (action === 'toggle-custom-route') return handleImCustomRouteToggle(button);
    if (action === 'qr-start') return handleImQrStart(button);
    if (action === 'qr-cancel') { stopImQrPolling(); refreshImChannelsBlock(); setImActionNotice('已取消扫码。'); return; }
    if (action === 'logout') return handleImLogout(button);
    if (action === 'refresh') {
      if (getImDirtyItems().length && typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('刷新会丢弃未保存草稿，确定继续吗？')) { setImActionNotice('已取消刷新，未保存草稿已保留。'); return; }
      return runImChannelAction(button, '刷新中…', async () => loadImChannelsData(true), '通道状态已刷新。');
    }
  }
  function handleImChannelsChange(field) {
    const form = field?.form, name = field?.name, key = form?.dataset?.imForm;
    if (!key || !name) return;
    imDirtyFields.add(`${key}:${name}`);
    const instance = imFindInstance(key);
    if (name === 'route_model_custom' && String(field.value || '').trim()) {
      const select = form.elements.route_model; if (select) select.value = '';
      imDirtyFields.add(`${key}:route_model`);
    }
    if (name === 'route_model') {
      const custom = form.elements.route_model_custom;
      if (custom) custom.value = '';
      imDirtyFields.delete(`${key}:route_model_custom`);
      const stored = imDraftStore.get(key);
      if (stored) {
        stored.delete('route_model_custom');
        if (!stored.size) imDraftStore.delete(key);
      }
    }
    if (name === 'app_secret' || name === 'bot_token') imClearFlags.delete(`${key}:${name}`);
    if (instance && ['route_engine', 'route_model', 'route_account_mode', 'route_permission_mode'].includes(name)) imSyncRouteControls(form, instance);
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
  }
  // 兼容事件层旧入口名，输入与变更共用同一套草稿记录逻辑。
  function handleImChannelsInput(field) { handleImChannelsChange(field); }
  function resumeImPolling() {
    if (imPageHidden()) return;
    imSyncPairTimer(); imSyncStatusTimer();
    if (imQrState) scheduleImQrPoll(imQrGeneration);
  }
  // 页面可见性统一驱动状态轮询与二维码暂停/恢复，不销毁 qr_id。
  function bindImChannelsLifecycle() {
    if (imLifecycleBound || typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return;
    imLifecycleBound = true;
    document.addEventListener('visibilitychange', () => { if (imPageHidden()) pauseImQrPolling(); else resumeImPolling(); });
    // 关闭设置不会触发 visibilitychange，补一次轻量检查以立即停止空闲定时器。
    document.addEventListener('click', () => { setTimeout(() => { if (imPageHidden()) pauseImQrPolling(); }, 0); }, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('focus', resumeImPolling);
  }
  bindImChannelsLifecycle();
