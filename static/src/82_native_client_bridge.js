/**
 * 82_native_client_bridge.js
 * 原生壳探测、主题与通知桥接、静默更新检查、多端客户端设置卡片。
 * 本模块不挂载页面，只提供函数，由后续薄挂载调用。
 */
'use strict';

  // 无全局 state 的独立测试环境使用模块内存储，正式环境仍写入全局 state。
  const localStore = {};
  const nativePlatformIds = ['windows', 'macos', 'linux', 'android', 'ios', 'harmony'];
  const releasePlatformIds = ['windows', 'macos', 'linux', 'android', 'ios', 'harmony'];
  // 按桌面端 / 移动端分组排列的六端定义，渲染时依据 group 归入对应分栏。
  const clientPlatforms = [
    { id: 'macos', name: 'macOS', format: '(.dmg)', group: 'desktop' },
    { id: 'windows', name: 'Windows', format: '(Edge / Chrome)', group: 'desktop' },
    { id: 'linux', name: 'Linux', format: '(.AppImage / .deb)', group: 'desktop' },
    { id: 'ios', name: 'iOS', format: '(.ipa / PWA)', group: 'mobile' },
    { id: 'android', name: 'Android', format: '(.apk)', group: 'mobile' },
    { id: 'harmony', name: '鸿蒙', format: '(.hap / APK)', group: 'mobile' }
  ];
  const clientPlatformGroups = [
    { id: 'desktop', label: '桌面端' },
    { id: 'mobile', label: '移动端' }
  ];
  const defaultClientConfig = {
    github_repo: '',
    mirror_mode: 'github_mirror',
    auto_sync_assets: true,
    ios_testflight_url: '',
    harmony_store_url: ''
  };
  let clientDataRequest = null;
  let clientMetadataRequest = null;
  const CLIENT_UPDATE_CHECK_INTERVAL = 4 * 60 * 60 * 1000;
  const CLIENT_UPDATE_DISMISSED_KEY = 'tailai_client_update_dismissed_v1';
  const CLIENT_UPDATE_DISMISSED_V2_PREFIX = 'tailai_client_update_dismissed_v2:';
  const CLIENT_UPDATE_CHANNEL_KEY = 'tailai_client_update_channel_v1';
  const CLIENT_SELECTED_PLATFORM_KEY = 'tailai_client_selected_platform_v1';

  function clientStore() {
    try {
      if (typeof state !== 'undefined' && state && typeof state === 'object') return state;
    } catch (_) {}
    return localStore;
  }

  // 原生桥可能以纯字符串拒绝 Promise，统一提取可读原因，避免真实错误被兜底文案吞掉。
  function clientErrorMessage(error, fallback) {
    if (typeof error === 'string') return error.trim() || fallback;
    if (error && typeof error === 'object') {
      for (const key of ['message', 'error']) {
        if (typeof error[key] === 'string' && error[key].trim()) return error[key].trim();
      }
    }
    return fallback;
  }

  function clientEscape(value) {
    const text = String(value == null ? '' : value);
    try {
      if (typeof escapeHtml === 'function') return escapeHtml(text);
    } catch (_) {}
    return text.replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  function clientQuery(selector, root) {
    try {
      if (typeof document === 'undefined' || !document) return null;
      return (root || document).querySelector(selector);
    } catch (_) {
      return null;
    }
  }

  // 老壳或不支持 FocusOptions 的浏览器仍可安全聚焦，不触发滚动。
  function clientFocusWithoutScroll(node) {
    if (!node || typeof node.focus !== 'function') return;
    try { node.focus({ preventScroll: true }); } catch (_) {
      try { node.focus(); } catch (_) {}
    }
  }

  // 用按钮动作/平台/产物、表单字段名与折叠头构造稳定焦点标识，不依赖节点引用。
  function clientFocusKey(node) {
    const data = ['clientAction', 'clientPlatform', 'clientArtifact', 'clientChannel']
      .filter(key => node.dataset && node.dataset[key] != null)
      .map(key => [key, node.dataset[key]]);
    return JSON.stringify([node.tagName, node.id || '', node.name || '', data, node.tagName === 'SUMMARY' ? node.textContent.trim() : '']);
  }

  function clientCaptureFocus(root) {
    if (!root || typeof document === 'undefined') return null;
    const active = document.activeElement;
    if (!active || !root.contains(active)) return null;
    const candidates = Array.from(root.querySelectorAll('[data-client-action], form[data-client-config-form] [name], .client-sync-fold > summary'));
    const key = clientFocusKey(active);
    const matches = candidates.filter(node => clientFocusKey(node) === key);
    return { key, index: Math.max(0, matches.indexOf(active)) };
  }

  function clientRestoreFocus(root, descriptor) {
    if (!root || !descriptor) return;
    const matches = Array.from(root.querySelectorAll('[data-client-action], form[data-client-config-form] [name], .client-sync-fold > summary'))
      .filter(node => clientFocusKey(node) === descriptor.key);
    clientFocusWithoutScroll(matches[descriptor.index]);
  }

  function clientToast(message, duration) {
    try {
      if (typeof showToast === 'function') showToast(message, duration);
    } catch (_) {}
  }

  async function clientFetch(url, options) {
    if (typeof apiFetch !== 'function') throw new Error('当前环境没有接口请求能力');
    return apiFetch(url, options || {});
  }

  function normalizeNativePlatform(value) {
    const platform = String(value || '').trim().toLowerCase();
    if (platform === 'harmonyos') return 'harmony';
    if (platform === 'darwin' || platform === 'mac') return 'macos';
    return platform;
  }

  // 只识别协议版本为 1 且属于六端之一的原生壳，网页垫片保持 inactive。
  function getNativeShell() {
    const empty = { active: false, platform: 'web', arch: 'unknown', protocolVersion: 0, version: 0, capabilities: {
      updater: false, pcBridge: false, serverSwitcher: false, notify: false, themeSync: false,
      directoryPicker: false, localTools: false, keychain: false, tray: false
    } };
    try {
      if (typeof window === 'undefined' || !window || !window.TailAINative) return empty;
      const bridge = window.TailAINative;
      if (!bridge) return empty;
      const protocolVersion = Number(bridge.protocolVersion ?? bridge.protocol_version ?? (Number(bridge.version) === 1 ? 1 : 0));
      if (protocolVersion !== 1) return empty;
      const platform = normalizeNativePlatform(bridge.platform);
      if (!nativePlatformIds.includes(platform)) return empty;
      const version = typeof bridge.version === 'string' && bridge.version !== '1'
        ? bridge.version
        : String(bridge.appVersion || bridge.shellVersion || String(bridge.version || ''));
      const caps = bridge.capabilities && typeof bridge.capabilities === 'object' ? bridge.capabilities : {};
      const desktopPlatform = ['windows', 'macos', 'linux'].includes(platform);
      const localAllowed = desktopPlatform && isLoopbackHubHost();
      return {
        active: true,
        platform,
        arch: String(bridge.arch || 'unknown'),
        protocolVersion: 1,
        version,
        capabilities: {
          updater: caps.updater === true,
          pcBridge: caps.pcBridge === true && desktopPlatform,
          serverSwitcher: caps.serverSwitcher === true,
          notify: caps.notify === true,
          themeSync: caps.themeSync === true,
          // 本机能力仅在桌面三平台且页面来自本机回环地址时生效，远程页面一律关闭。
          directoryPicker: caps.directoryPicker === true && localAllowed,
          localTools: caps.localTools === true && localAllowed,
          keychain: caps.keychain === true && localAllowed,
          tray: caps.tray === true
        }
      };
    } catch (_) {
      return empty;
    }
  }

  // 仅回环地址可把页面目录选择委托给本机原生壳，远程页面不触发本机能力。
  function isLoopbackHubHost() {
    try {
      return typeof window !== 'undefined' && Boolean(window.location)
        && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(window.location.hostname);
    } catch (_) {
      return false;
    }
  }

  function canPickNativeLocalDirectory() {
    if (!isLoopbackHubHost()) return false;
    const shell = getNativeShell();
    if (shell.active !== true || !['windows', 'macos', 'linux'].includes(shell.platform)) return false;
    try {
      return Boolean(window.TailAINative)
        && ['pickDirectory', 'selectDirectory', 'openDirectoryPicker', 'pickFolder']
          .some(name => typeof window.TailAINative[name] === 'function');
    } catch (_) {
      return false;
    }
  }

  // 原生选目录返回字符串或常见路径对象，取消与空结果统一折叠为空串。
  async function pickNativeLocalDirectory(defaultPath = '') {
    if (!canPickNativeLocalDirectory()) return '';
    const method = ['pickDirectory', 'selectDirectory', 'openDirectoryPicker', 'pickFolder']
      .find(name => typeof window.TailAINative[name] === 'function');
    try {
      const result = await window.TailAINative[method]({ defaultPath: String(defaultPath || '') });
      const path = typeof result === 'string' ? result : String(result?.path ?? result?.directory ?? '');
      return path.trim();
    } catch (_) {
      return '';
    }
  }

  // 页面主题变化时同步原生壳，浏览器或弱环境直接返回 false；第二个参数为当前有效底色。
  function syncThemeToNativeShell(theme, backgroundColor = '') {
    const shell = getNativeShell();
    if (!shell.active || !shell.capabilities.themeSync) return false;
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.setTheme !== 'function') return false;
      const nextTheme = theme === 'dark' ? 'dark' : 'light';
      const backgrounds = {light: '#f6f7fa', dark: '#181818'};
      let background = String(backgroundColor || '').trim().toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(background) && typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
        background = String(getComputedStyle(document.documentElement).getPropertyValue('--bg') || '').trim().toLowerCase();
      }
      if (!/^#[0-9a-f]{6}$/.test(background)) background = backgrounds[nextTheme];
      const result = window.TailAINative.setTheme(nextTheme, background);
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    } catch (_) {
      return false;
    }
  }

  // 原生壳通知共享去重表：记录最近成功发出的 (scope, id) 及时间戳，供工作事件通知避免双弹。
  const NATIVE_SHELL_NOTIFY_DEDUPE_MS = 5000;
  const nativeShellNotifySeen = new Map();
  const nativeShellNotifyKey = (scope, id) => `${String(scope || 'default').slice(0, 120)}:${String(id || '').slice(0, 160)}`;

  // 返回 true 只表示已交由原生通知能力处理，不把 Promise 完成当成最终送达。
  function sendNativeShellNotify(message) {
    const item = message && typeof message === 'object' ? message : {};
    const shell = getNativeShell();
    const title = String(item.title || '').trim();
    if (!shell.active || !shell.capabilities.notify || !title) return false;
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.notify !== 'function') return false;
      const payload = {
        title: title.slice(0, 120),
        body: String(item.body || '').slice(0, 1000),
        scope: String(item.scope || 'default').slice(0, 120),
        id: String(item.id || title).slice(0, 160)
      };
      // 仅在调用方显式给出事件类型时透传，保持既有普通通知的载荷契约不变。
      const kind = String(item.kind || '').trim();
      if (kind) {
        payload.kind = kind.slice(0, 80);
        payload.event = kind.slice(0, 80);
      }
      const threadId = String(item.threadId || '').trim();
      if (threadId) payload.threadId = threadId.slice(0, 160);
      const result = window.TailAINative.notify(payload);
      if (result && typeof result.catch === 'function') result.catch(() => {});
      // 成功交由原生壳发出后登记共享去重时间戳，供 5 秒内同类工作事件判断是否已提醒。
      const now = Date.now();
      nativeShellNotifySeen.set(nativeShellNotifyKey(payload.scope, payload.id), now);
      if (nativeShellNotifySeen.size > 128) {
        for (const [key, at] of nativeShellNotifySeen) {
          if (now - at >= NATIVE_SHELL_NOTIFY_DEDUPE_MS) nativeShellNotifySeen.delete(key);
        }
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  // 判断 5 秒内是否刚通过原生壳为同一 (scope, id) 发出过通知。
  function hasRecentNativeShellNotify(scope, id) {
    if (!id) return false;
    const lastAt = nativeShellNotifySeen.get(nativeShellNotifyKey(scope, id)) || 0;
    return Boolean(lastAt && Date.now() - lastAt < NATIVE_SHELL_NOTIFY_DEDUPE_MS);
  }

  // 语义化版本比较：剥离 v 前缀与 +build，主版本逐位整数比较，正式版高于预发布版。
  function parseClientVersion(value) {
    let raw = String(value == null ? '' : value).trim();
    if (!raw) return null;
    raw = raw.replace(/^v/i, '').replace(/\+.*$/, '');
    const dash = raw.indexOf('-');
    const core = dash >= 0 ? raw.slice(0, dash) : raw;
    const pre = dash >= 0 ? raw.slice(dash + 1) : '';
    const main = core.split('.').map(part => {
      const num = parseInt(part, 10);
      return Number.isFinite(num) ? num : 0;
    });
    return { main, pre };
  }

  function compareClientVersions(vA, vB) {
    const a = parseClientVersion(vA);
    const b = parseClientVersion(vB);
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    const len = Math.max(a.main.length, b.main.length);
    for (let i = 0; i < len; i++) {
      const x = a.main[i] || 0;
      const y = b.main[i] || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    // 主版本相同：无预发布标记的正式版高于带 -beta/-rc/-alpha 等后缀的预发布版。
    if (!a.pre && !b.pre) return 0;
    if (!a.pre) return 1;
    if (!b.pre) return -1;
    const pa = a.pre.split('.');
    const pb = b.pre.split('.');
    const plen = Math.max(pa.length, pb.length);
    for (let i = 0; i < plen; i++) {
      const x = pa[i] || '';
      const y = pb[i] || '';
      if (x === y) continue;
      const xn = /^\d+$/.test(x) ? Number(x) : NaN;
      const yn = /^\d+$/.test(y) ? Number(y) : NaN;
      if (Number.isFinite(xn) && Number.isFinite(yn)) return xn > yn ? 1 : -1;
      return x > y ? 1 : -1;
    }
    return 0;
  }

  // 目标版本是否严格高于本机壳版本；任一侧版本为空时无法确认已更新，保持原有判定。
  function isTargetVersionNewer(shell, targetVersion) {
    const current = String(shell && shell.version || '').trim();
    const target = String(targetVersion == null ? '' : targetVersion).trim();
    if (!current || !target) return true;
    return compareClientVersions(target, current) > 0;
  }

  // 本机壳版本已追平或超过目标版本时视为没有可用更新。
  function isClientUpdateTargetStale(shell, targetVersion) {
    const target = String(targetVersion == null ? '' : targetVersion).trim();
    if (!target) return false;
    return !isTargetVersionNewer(shell, target);
  }

  // 自动提醒 Toast 去重：同一会话同一服务器同一新版本号只弹一次，内存与 sessionStorage 双重记录。
  const clientUpdateToastSeen = new Set();
  const CLIENT_UPDATE_TOAST_SEEN_KEY = 'tailai_client_update_toast_seen_v1';
  function claimAutoClientUpdateToast(update) {
    const version = String(update && update.version || '').trim().replace(/^v/i, '');
    if (!version) return true;
    const key = `${currentServerOrigin()}:${version}`;
    if (clientUpdateToastSeen.has(key)) return false;
    clientUpdateToastSeen.add(key);
    try {
      if (typeof sessionStorage !== 'undefined') {
        const raw = sessionStorage.getItem(CLIENT_UPDATE_TOAST_SEEN_KEY);
        const list = raw ? JSON.parse(raw) : [];
        if (Array.isArray(list) && list.includes(key)) return false;
        const next = Array.isArray(list) ? list.concat(key).slice(-50) : [key];
        sessionStorage.setItem(CLIENT_UPDATE_TOAST_SEEN_KEY, JSON.stringify(next));
      }
    } catch (_) {}
    return true;
  }

  // 工作事件防抖去重窗口：同一会话同一类事件在短时间内的重复推送只提醒一次。
  const NATIVE_WORK_NOTIFY_DEBOUNCE_MS = 3000;
  const nativeWorkNotifySeen = new Map();
  const nativeWorkEventKinds = {
    approval: { shellKind: 'action_gate', trayStatus: 'pending_approval', title: '待审批', body: '有一个操作等待你的审批，点击查看对应会话。' },
    question: { shellKind: 'question', trayStatus: 'pending_approval', title: '待回答', body: '有一个问题等待你的回答，点击查看对应会话。' },
    turn_done: { shellKind: 'long_task_done', trayStatus: 'idle', title: '长任务完成', body: '长任务已完成，点击查看结果。' }
  };

  function isNativeDesktopPlatform(shell) {
    return Boolean(shell && shell.active === true && ['windows', 'macos', 'linux'].includes(shell.platform));
  }

  // 本地工具与钥匙串统一要求：桌面三平台 + 本机回环 + 壳能力白名单。
  function canOpenNativeLocalTools() {
    if (!isLoopbackHubHost()) return false;
    const shell = getNativeShell();
    if (!isNativeDesktopPlatform(shell) || !shell.capabilities.localTools) return false;
    try {
      return typeof window !== 'undefined' && Boolean(window.TailAINative)
        && (typeof window.TailAINative.openInFileManager === 'function'
          || typeof window.TailAINative.openInEditor === 'function');
    } catch (_) {
      return false;
    }
  }

  // 在系统文件管理器中打开工作区/Worktree；浏览器与远程环境安全降级为 unavailable。
  async function openNativeFileManager(targetPath) {
    if (!canOpenNativeLocalTools()) return { ok: false, error: 'unavailable' };
    const path = String(targetPath == null ? '' : targetPath).trim();
    if (!path) return { ok: false, error: 'invalid-path' };
    try {
      if (typeof window === 'undefined' || !window.TailAINative || typeof window.TailAINative.openInFileManager !== 'function') {
        return { ok: false, error: 'unavailable' };
      }
      const result = await window.TailAINative.openInFileManager(path);
      if (result && typeof result === 'object' && (result.ok === false || result.error)) {
        return { ok: false, error: clientErrorMessage(result.error || result.message, 'failed') };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: clientErrorMessage(error, 'failed') };
    }
  }

  // 在本地编辑器（仅支持 VS Code / Cursor）中打开工作区或 Worktree。
  async function openNativeEditor(targetPath, editor = 'vscode') {
    const choice = String(editor == null ? 'vscode' : editor).trim().toLowerCase();
    if (!['vscode', 'cursor'].includes(choice)) return { ok: false, error: 'unsupported-editor' };
    if (!canOpenNativeLocalTools()) return { ok: false, error: 'unavailable' };
    const path = String(targetPath == null ? '' : targetPath).trim();
    if (!path) return { ok: false, error: 'invalid-path' };
    try {
      if (typeof window === 'undefined' || !window.TailAINative || typeof window.TailAINative.openInEditor !== 'function') {
        return { ok: false, error: 'unavailable' };
      }
      const result = await window.TailAINative.openInEditor(path, choice);
      if (result && typeof result === 'object' && (result.ok === false || result.error)) {
        return { ok: false, error: clientErrorMessage(result.error || result.message, 'failed') };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: clientErrorMessage(error, 'failed') };
    }
  }

  // 系统钥匙串仅在具备完整 CRUD 桥接能力的桌面回环环境可用。
  function canUseNativeKeychain() {
    if (!isLoopbackHubHost()) return false;
    const shell = getNativeShell();
    if (!isNativeDesktopPlatform(shell) || !shell.capabilities.keychain) return false;
    try {
      return typeof window !== 'undefined' && Boolean(window.TailAINative)
        && typeof window.TailAINative.keychainGet === 'function'
        && typeof window.TailAINative.keychainSet === 'function'
        && typeof window.TailAINative.keychainDelete === 'function';
    } catch (_) {
      return false;
    }
  }

  // 钥匙串读取失败或不可用时绝不回退到 localStorage 明文，直接返回 unavailable/error。
  async function nativeKeychainGet(key) {
    if (!canUseNativeKeychain()) return { ok: false, error: 'unavailable' };
    const normalizedKey = String(key == null ? '' : key).trim();
    if (!normalizedKey) return { ok: false, error: 'invalid-key' };
    try {
      const result = await window.TailAINative.keychainGet(normalizedKey);
      if (result && typeof result === 'object') {
        if (result.ok === false || result.error) {
          return { ok: false, error: clientErrorMessage(result.error || result.message, 'failed') };
        }
        if (result.found === false || result.value == null) return { ok: true, value: null };
        return { ok: true, value: String(result.value) };
      }
      if (typeof result === 'string') return { ok: true, value: result };
      return { ok: true, value: null };
    } catch (error) {
      return { ok: false, error: clientErrorMessage(error, 'failed') };
    }
  }

  async function nativeKeychainSet(key, value) {
    if (!canUseNativeKeychain()) return { ok: false, error: 'unavailable' };
    const normalizedKey = String(key == null ? '' : key).trim();
    if (!normalizedKey) return { ok: false, error: 'invalid-key' };
    try {
      const result = await window.TailAINative.keychainSet(normalizedKey, String(value == null ? '' : value));
      if (result && typeof result === 'object' && (result.ok === false || result.error)) {
        return { ok: false, error: clientErrorMessage(result.error || result.message, 'failed') };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: clientErrorMessage(error, 'failed') };
    }
  }

  async function nativeKeychainDelete(key) {
    if (!canUseNativeKeychain()) return { ok: false, error: 'unavailable' };
    const normalizedKey = String(key == null ? '' : key).trim();
    if (!normalizedKey) return { ok: false, error: 'invalid-key' };
    try {
      const result = await window.TailAINative.keychainDelete(normalizedKey);
      if (result && typeof result === 'object' && (result.ok === false || result.error)) {
        return { ok: false, error: clientErrorMessage(result.error || result.message, 'failed') };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: clientErrorMessage(error, 'failed') };
    }
  }

  // 同步系统托盘状态与待审批角标；仅托盘能力可用时生效。
  function syncNativeTrayStatus(status, badgeCount = 0) {
    const raw = String(status == null ? '' : status).trim().toLowerCase();
    const normalized = raw === 'pending' || raw === 'pending-approval' || raw === 'approval' ? 'pending_approval' : raw;
    if (!['idle', 'running', 'pending_approval'].includes(normalized)) return false;
    const shell = getNativeShell();
    if (!shell.active || !shell.capabilities.tray) return false;
    try {
      if (typeof window === 'undefined' || !window.TailAINative || typeof window.TailAINative.setTrayStatus !== 'function') return false;
      const badge = Math.max(0, Math.floor(Number(badgeCount) || 0));
      const result = window.TailAINative.setTrayStatus({ status: normalized, badgeCount: badge });
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    } catch (_) {
      return false;
    }
  }

  // 推送待审批 / 待回答 / 长任务完成三类工作事件：防抖去重后发系统通知并联动托盘状态。
  function notifyNativeWorkEvent(event) {
    const item = event && typeof event === 'object' ? event : {};
    const kind = String(item.kind || '').trim().toLowerCase();
    const preset = nativeWorkEventKinds[kind];
    if (!preset) return false;
    const shell = getNativeShell();
    if (!shell.active) return false;
    const canNotify = shell.capabilities.notify && typeof window !== 'undefined'
      && window.TailAINative && typeof window.TailAINative.notify === 'function';
    const canTray = shell.capabilities.tray && typeof window !== 'undefined'
      && window.TailAINative && typeof window.TailAINative.setTrayStatus === 'function';
    if (!canNotify && !canTray) return false;
    const threadId = String(item.threadId || item.thread_id || '').trim();
    const eventId = String(item.id || threadId || '').trim();
    const title = String(item.title || preset.title).trim().slice(0, 120) || preset.title;
    const body = String(item.body || preset.body).trim().slice(0, 1000) || preset.body;
    const dedupeKey = [kind, threadId, eventId || title].join(':');
    // 识别 turn-done:pc: 前缀为 PC 作用域，其余沿用 cloud，用于与原生通知共享去重。
    const scope = String(item.scope || '').trim() === 'pc' || /^turn-done:pc:/i.test(eventId) ? 'pc' : 'cloud';
    // 若 5 秒内 sendNativeShellNotify 已为同一会话/事件发过原生通知，直接跳过避免桌面壳双弹。
    if (hasRecentNativeShellNotify(scope, threadId) || hasRecentNativeShellNotify(scope, eventId)) return false;
    const now = Date.now();
    const lastAt = nativeWorkNotifySeen.get(dedupeKey) || 0;
    if (lastAt && now - lastAt < NATIVE_WORK_NOTIFY_DEBOUNCE_MS) return false;
    nativeWorkNotifySeen.set(dedupeKey, now);
    if (nativeWorkNotifySeen.size > 128) {
      for (const [key, at] of nativeWorkNotifySeen) {
        if (now - at >= NATIVE_WORK_NOTIFY_DEBOUNCE_MS) nativeWorkNotifySeen.delete(key);
      }
    }
    const notified = sendNativeShellNotify({
      kind: preset.shellKind,
      title,
      body,
      scope,
      id: eventId || title,
      threadId
    });
    const traySynced = syncNativeTrayStatus(preset.trayStatus, preset.trayStatus === 'pending_approval' ? 1 : 0);
    return Boolean(notified || traySynced);
  }

  // 原生通知/托盘点击后拉起对应会话：优先走既有 __tailaiOpenTask，再回退全局会话切换函数。
  function openNativeThreadTarget(payload) {
    const item = payload && typeof payload === 'object' ? payload : {};
    const data = item.payload && typeof item.payload === 'object' ? item.payload : item;
    const threadId = String(data.threadId || data.thread_id || data.id || data.targetId || data.conversationId || '').trim();
    if (!threadId) return false;
    const scope = String(data.scope || '').trim() === 'pc' ? 'pc' : 'cloud';
    try {
      if (typeof window !== 'undefined' && window && typeof window.__tailaiOpenTask === 'function') {
        window.__tailaiOpenTask(scope, threadId);
        return true;
      }
    } catch (_) {}
    try {
      if (typeof openTaskTarget === 'function') {
        void openTaskTarget(scope, threadId);
        return true;
      }
    } catch (_) {}
    try {
      if (typeof window !== 'undefined' && window && typeof window.__tailaiOpenThread === 'function') {
        window.__tailaiOpenThread(threadId, scope);
        return true;
      }
    } catch (_) {}
    // 最后兜底：仅更新当前激活会话标识，避免缺失挂载函数时抛错。
    try {
      const store = clientStore();
      if (scope === 'pc') store.activePcSessionId = threadId;
      else store.activeThreadId = threadId;
    } catch (_) {}
    return false;
  }

  function releasePlatformFor(shell) {
    return shell ? shell.platform : '';
  }

  // 自动识别当前设备所属平台：原生壳优先，浏览器再按 UA 特征推断，兜底 Windows。
  function detectCurrentPlatform() {
    const shell = getNativeShell();
    if (shell.active && nativePlatformIds.includes(shell.platform)) return shell.platform;
    let nav = null;
    try {
      nav = typeof navigator !== 'undefined' && navigator ? navigator : null;
    } catch (_) {
      nav = null;
    }
    const uaData = nav && nav.userAgentData && typeof nav.userAgentData === 'object' ? nav.userAgentData : null;
    // ua 只取完整 userAgent，避免 UA-CH 的粗粒度 platform 遮蔽鸿蒙等特征串。
    const ua = String(nav && nav.userAgent || '');
    const plat = String((uaData && uaData.platform) || (nav && nav.platform) || '');
    const touch = Number(nav && nav.maxTouchPoints) || 0;
    if (/harmonyos|openharmony|hmscore|arkweb/i.test(ua)) return 'harmony';
    if (/android/i.test(ua)) return 'android';
    if (/iphone|ipad|ipod/i.test(ua) || (/mac/i.test(plat) && touch > 1)) return 'ios';
    if (/win/i.test(plat) || /windows/i.test(ua)) return 'windows';
    if (/mac|darwin/i.test(plat) || /mac os x|macintosh/i.test(ua)) return 'macos';
    if (/linux|x11|cros/i.test(plat) || /linux/i.test(ua)) return 'linux';
    return 'windows';
  }

  // 当前选中平台：用户显式选择优先，未选择或已失效时回落到设备识别结果。
  function currentSelectedPlatform() {
    const store = clientStore();
    const prefs = store.uiPrefs && typeof store.uiPrefs === 'object' ? store.uiPrefs : {};
    const selected = String(store.clientSelectedPlatform || prefs.client_selected_platform || '');
    if (releasePlatformIds.includes(selected)) return selected;
    try {
      const saved = typeof localStorage !== 'undefined' && localStorage.getItem(CLIENT_SELECTED_PLATFORM_KEY);
      if (releasePlatformIds.includes(saved)) return saved;
    } catch (_) {}
    return detectCurrentPlatform();
  }

  // 平台单色品牌图标，统一 24x24 视窗并继承 currentColor。
  function clientPlatformIcon(platformId) {
    if (platformId === 'macos' || platformId === 'ios') {
      return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>';
    }
    if (platformId === 'windows') {
      return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2.2 5.25 10.55 4.1v7.35H2.2V5.25zm9.3-1.28L21.8 2.5v8.95H11.5V3.97zM2.2 12.55h8.35v7.35L2.2 18.75v-6.2zm9.3 0h10.3v8.95l-10.3-1.47v-7.48z"/></svg>';
    }
    if (platformId === 'linux') {
      return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M12 1.8c-2.55 0-4.25 1.95-4.25 4.55 0 1.25.25 2.25.1 3.15-.25 1.45-2.05 3.1-2.85 5.15-.48 1.24-.22 2.42.58 2.95.46.3.95.24 1.35.02.18.42.42.82.72 1.16-.95.25-1.95.62-2.25 1.28-.35.78.32 1.74 1.85 1.74 1.25 0 2.35-.45 3.15-1.1.52.14 1.06.2 1.6.2s1.08-.06 1.6-.2c.8.65 1.9 1.1 3.15 1.1 1.53 0 2.2-.96 1.85-1.74-.3-.66-1.3-1.03-2.25-1.28.3-.34.54-.74.72-1.16.4.22.89.28 1.35-.02.8-.53 1.06-1.71.58-2.95-.8-2.05-2.6-3.7-2.85-5.15-.15-.9.1-1.9.1-3.15C16.25 3.75 14.55 1.8 12 1.8zm-1.48 3.65a.92.92 0 1 1 0 1.84.92.92 0 0 1 0-1.84zm2.96 0a.92.92 0 1 1 0 1.84.92.92 0 0 1 0-1.84zM12 7.55c1.1 0 1.92.48 1.92.96 0 .52-.85 1.1-1.92 1.1s-1.92-.58-1.92-1.1c0-.48.82-.96 1.92-.96zm0 2.95c2.25 0 3.75 1.95 3.75 4.45 0 2.15-1.35 3.7-3.75 3.7s-3.75-1.55-3.75-3.7c0-2.5 1.5-4.45 3.75-4.45z"/><circle cx="10.6" cy="6.35" r=".42"/><circle cx="13.4" cy="6.35" r=".42"/><path d="M10.45 8.35c.55.58 1.1.82 1.55.82s1-.24 1.55-.82c-.48-.32-1-.48-1.55-.48s-1.07.16-1.55.48z"/></svg>';
    }
    if (platformId === 'android') {
      return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.12 4.92 17.56 2.5a.42.42 0 0 0-.15-.57.42.42 0 0 0-.57.15l-1.47 2.48a7.45 7.45 0 0 0-6.74 0L7.16 2.08a.42.42 0 0 0-.57-.15.42.42 0 0 0-.15.57l1.44 2.42C6.02 5.95 4.78 7.77 4.65 9.95h14.7c-.13-2.18-1.37-4-3.23-5.03zM8.95 8.1a.82.82 0 1 1 0-1.64.82.82 0 0 1 0 1.64zm6.1 0a.82.82 0 1 1 0-1.64.82.82 0 0 1 0 1.64zM4.75 10.95h14.5v6.85c0 .95-.77 1.72-1.72 1.72h-1.15v2.75a1.33 1.33 0 1 1-2.66 0v-2.75h-3.44v2.75a1.33 1.33 0 1 1-2.66 0v-2.75H6.47c-.95 0-1.72-.77-1.72-1.72v-6.85zm-2.38.12c.73 0 1.33.6 1.33 1.33v4.75a1.33 1.33 0 1 1-2.66 0V12.4c0-.73.6-1.33 1.33-1.33zm19.26 0c.73 0 1.33.6 1.33 1.33v4.75a1.33 1.33 0 1 1-2.66 0V12.4c0-.73.6-1.33 1.33-1.33z"/></svg>';
    }
    if (platformId === 'harmony') {
      return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.35 15.15c-.15-2.6-1.2-6.8-2.95-9.85-.4-.7-.15-1.55.55-1.95.9-.52 2.1-.22 2.55.78.95 2.15 1.15 6.85.55 11.02h-.7zm1.3 0c-.6-4.17-.4-8.87.55-11.02.45-1 1.65-1.3 2.55-.78.7.4.95 1.25.55 1.95-1.75 3.05-2.8 7.25-2.95 9.85h-.7zm-3.05.55c-1.55-2.35-4.35-5.35-6.95-7.05-.65-.42-.85-1.28-.4-1.95.58-.88 1.8-1.08 2.7-.42 1.85 1.35 3.95 4.85 5.15 9.02l-.5.4zm4.8 0-.5-.4c1.2-4.17 3.3-7.67 5.15-9.02.9-.66 2.12-.46 2.7.42.45.67.25 1.53-.4 1.95-2.6 1.7-5.4 4.7-6.95 7.05zm-5.7 1.35c-2.55-1-5.8-1.85-7.95-1.75-.75.04-1.32-.6-1.22-1.35.15-1.05 1.15-1.75 2.25-1.55 2.15.4 4.95 2.1 7.12 4.12l-.2.53zm6.6 0-.2-.53c2.17-2.02 4.97-3.72 7.12-4.12 1.1-.2 2.1.5 2.25 1.55.1.75-.47 1.39-1.22 1.35-2.15-.1-5.4.75-7.95 1.75zm-6.15 1.45c-2.45.55-5.2.6-6.95.15-.65-.17-.95-.88-.62-1.48.42-.75 1.38-1.02 2.28-.75 1.7.5 3.65 1.1 5.35 1.62l-.06.46zm5.7 0-.06-.46c1.7-.52 3.65-1.12 5.35-1.62.9-.27 1.86 0 2.28.75.33.6.03 1.31-.62 1.48-1.75.45-4.5.4-6.95-.15z"/></svg>';
    }
    return '';
  }

  // 版本号统一带 v 前缀，避免重复叠加出 vv。
  function formatClientVersion(version) {
    const raw = String(version == null ? '' : version).trim();
    if (!raw) return '';
    return /^v/i.test(raw) ? `v${raw.slice(1)}` : `v${raw}`;
  }

  // 与 Android ServerStore 一致：HTTPS、回环 HTTP 与 Tailscale CGNAT HTTP 可信。
  function isTailscaleIpv4(value) {
    const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(String(value || ''));
    if (!match) return false;
    const [a, b, c, d] = match.slice(1).map(Number);
    return a === 100 && b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255;
  }

  // Tailscale 主机统一识别：CGNAT IPv4、MagicDNS 域名与 ULA IPv6 均视为可信组网内主机。
  function isTailscaleHost(value) {
    const host = String(value || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return false;
    if (isTailscaleIpv4(host)) return true;
    if (host.endsWith('.ts.net') && host.length > 7) return true;
    return /^fd7a:115c:a1e0:/i.test(host);
  }

  function safeClientUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
      const url = new URL(raw, typeof window !== 'undefined' && window.location ? window.location.href : 'https://example.com');
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
      const https = url.protocol === 'https:';
      const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
      const tailscale = url.protocol === 'http:' && isTailscaleHost(url.hostname);
      // 与页面同源（含自建反代等非标准端口 http 站点）的直链同样可信。
      const sameOrigin = url.protocol === 'http:'
        && typeof window !== 'undefined' && window.location
        && (window.location.protocol === 'http:' || window.location.protocol === 'https:')
        && url.origin === window.location.origin;
      return https || loopback || tailscale || sameOrigin ? url.href : '';
    } catch (_) {
      return '';
    }
  }

  // 逐候选依次校验并取第一个安全地址，避免 || 短路在前一个真值无效时丢弃后续兜底。
  function firstSafeClientUrl(...values) {
    for (const value of values) {
      const url = safeClientUrl(value);
      if (url) return url;
    }
    return '';
  }

  function normalizeClientChannel(value) {
    return String(value || '').trim().toLowerCase() === 'beta' ? 'beta' : 'stable';
  }

  function clientUpdateChannel() {
    const prefs = clientStore().uiPrefs;
    if (prefs && typeof prefs === 'object') return normalizeClientChannel(prefs.client_update_channel);
    try {
      return normalizeClientChannel(typeof localStorage !== 'undefined' && localStorage.getItem(CLIENT_UPDATE_CHANNEL_KEY));
    } catch (_) { return 'stable'; }
  }

  function setClientUpdateChannel(channel) {
    const next = normalizeClientChannel(channel);
    const store = clientStore();
    if (!store.uiPrefs || typeof store.uiPrefs !== 'object') store.uiPrefs = {};
    store.uiPrefs.client_update_channel = next;
    try { localStorage.setItem(CLIENT_UPDATE_CHANNEL_KEY, next); } catch (_) {}
    // 复用全局偏好保存链路，让推荐设置与下载区保持同一份服务端偏好。
    if (typeof saveUiPrefs === 'function') saveUiPrefs({ client_update_channel: next });
    return next;
  }

  function currentServerOrigin() {
    try {
      if (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null') return window.location.origin;
    } catch (_) {}
    return 'unknown';
  }

  // 清洗单条更新说明：保护行首粗体、去除列表前缀与 Markdown 标记，并把 ### 标题转成中文小标题。
  function clientCleanNoteLine(raw) {
    let text = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').trim();
    if (!text) return '';
    // 仅在 * 后不是另一颗星号时才当作项目符号，避免吃掉 **粗体** 的首星。
    text = text.replace(/^\s*(?:[-•·]\s*|\*(?!\*)\s*|\d+[.、)）]\s*)/, '').trim();
    text = text.replace(/\x60+/g, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*\*/g, '');
    const heading = text.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      const title = heading[1].replace(/\s+#+\s*$/, '').trim();
      return title ? `【${title}】` : '';
    }
    return text.trim();
  }

  // 更新说明优先后端结构化条目；只按换行与中文全角分号拆条，避免截断英文括号内句子。
  function clientNotesLines(value) {
    const item = value && typeof value === 'object' ? value : {};
    let raw = '';
    if (Array.isArray(item.notes_lines)) {
      const supplied = item.notes_lines.map(line => String(line == null ? '' : line).replace(/\r\n?/g, '\n').trim()).filter(Boolean);
      if (supplied.length) raw = supplied.join('\n');
    }
    if (!raw) raw = String(item.notes || '').replace(/\r\n?/g, '\n');
    return raw.split(/[\n；]/).map(clientCleanNoteLine).filter(Boolean);
  }

  function clientUpdateNotesText(update) {
    return clientNotesLines(update).join('\n');
  }

  function clientUpdateChannelBadge(update) {
    return normalizeClientChannel(update && update.channel) === 'beta' ? '测试版' : '正式版';
  }

  // 自动提醒只允许正式版且服务端允许；测试版与 auto_notify=false 永不自动弹。
  function canAutoNotifyClientUpdate(update) {
    return Boolean(update && update.has_update === true && update.channel !== 'beta' && update.auto_notify !== false);
  }

  function clientUpdateDismissedKey(update) {
    const version = String(update && update.version || '').trim().replace(/^v/i, '');
    if (!version) return '';
    return CLIENT_UPDATE_DISMISSED_V2_PREFIX + encodeURIComponent(currentServerOrigin()) + ':'
      + normalizeClientChannel(update && update.channel) + ':' + encodeURIComponent(version);
  }

  // 本机回环环境兼容旧版忽略键，便于既有回归脚本与本地调试复现忽略行为。
  function clientUpdateLoopbackOrigin() {
    try {
      const host = new URL(currentServerOrigin()).hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    } catch (_) { return false; }
  }

  function isClientUpdateDismissed(update) {
    const key = clientUpdateDismissedKey(update);
    if (!key) return false;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(key) === '1') return true;
    } catch (_) {}
    // 仅兼容旧正式版记录；旧版本号无法区分服务器，绝不套用到测试版或其他来源。
    const legacy = String(update && update.version || '').trim().replace(/^v/i, '');
    try {
      return normalizeClientChannel(update && update.channel) === 'stable'
        && (currentServerOrigin() === 'https://example.com' || clientUpdateLoopbackOrigin())
        && legacy && typeof localStorage !== 'undefined' && localStorage.getItem(CLIENT_UPDATE_DISMISSED_KEY) === legacy;
    } catch (_) { return false; }
  }

  function rememberDismissedClientVersion(version, update) {
    const item = update || { version, channel: clientUpdateChannel() };
    if (item.force_update === true) return;
    const key = clientUpdateDismissedKey(item);
    const legacy = String(item.version || version || '').trim().replace(/^v/i, '');
    try {
      if (!key || typeof localStorage === 'undefined') return;
      if (clientUpdateLoopbackOrigin() && normalizeClientChannel(item.channel) === 'stable' && legacy) {
        localStorage.setItem(CLIENT_UPDATE_DISMISSED_KEY, legacy);
        return;
      }
      localStorage.setItem(key, '1');
    } catch (_) {}
  }

  // 静默固定 stable；手动且开启 beta 时才携带 channel=beta&include_beta=1。
  function clientReleaseQueryUrl(options) {
    const opts = options || {};
    const channel = opts.manual === true ? normalizeClientChannel(opts.channel) : 'stable';
    const params = new URLSearchParams();
    if (opts.platform) params.set('platform', String(opts.platform));
    if (opts.currentVersion) params.set('current_version', String(opts.currentVersion));
    if (opts.arch) params.set('arch', String(opts.arch));
    if (opts.manual === true) {
      params.set('channel', channel);
      if (channel === 'beta') params.set('include_beta', '1');
    }
    const query = params.toString();
    return '/api/client/releases' + (query ? '?' + query : '');
  }

  function normalizeClientArch(value) {
    const arch = String(value || '').trim().toLowerCase();
    if (['arm64', 'aarch64', 'arm64-v8a'].includes(arch)) return 'arm64';
    if (['x64', 'x86_64', 'amd64'].includes(arch)) return 'x64';
    if (['x86', 'i386', 'i686'].includes(arch)) return 'x86';
    if (['universal', 'all', 'any'].includes(arch)) return 'universal';
    return '';
  }

  function clientArchFromNavigator(nav) {
    const source = nav || (typeof navigator !== 'undefined' ? navigator : null);
    if (!source) return '';
    const hints = [source.architecture, source.arch, source.userAgentData && source.userAgentData.architecture,
      source.platform, source.userAgent || ''];
    const text = hints.filter(Boolean).join(' ');
    if (/arm64|aarch64|arm64-v8a/i.test(text)) return 'arm64';
    if (/x86_64|amd64|x64|win32|intel/i.test(text)) return 'x64';
    if (/\bx86\b|i386|i686/i.test(text)) return 'x86';
    return '';
  }

  let clientHighEntropyArchPromise = null;
  // UA-CH 高熵架构异步获取一次，失败时仍可使用 UA / navigator.platform 推断。
  function detectClientArch() {
    const immediate = normalizeClientArch(getNativeShell().arch) || clientArchFromNavigator();
    if (immediate) return Promise.resolve(immediate);
    if (clientHighEntropyArchPromise) return clientHighEntropyArchPromise;
    clientHighEntropyArchPromise = (async () => {
      try {
        const nav = typeof navigator !== 'undefined' ? navigator : null;
        if (nav && nav.userAgentData && typeof nav.userAgentData.getHighEntropyValues === 'function') {
          const hints = await nav.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model']);
          return normalizeClientArch(hints && hints.architecture) || (String(hints && hints.bitness) === '64' ? 'x64' : '');
        }
      } catch (_) {}
      return '';
    })();
    return clientHighEntropyArchPromise;
  }

  function preferredClientArch() {
    return clientStore().clientDetectedArch || normalizeClientArch(getNativeShell().arch) || clientArchFromNavigator();
  }

  function sortClientArtifacts(artifacts, preferredArch) {
    const list = Array.isArray(artifacts) ? artifacts.filter(item => item && typeof item === 'object') : [];
    const wanted = normalizeClientArch(preferredArch);
    const rank = item => {
      const arch = normalizeClientArch(item.arch);
      if (wanted && arch === wanted) return 0;
      if (wanted && arch === 'universal') return 1;
      if (wanted && !arch) return 2;
      return 3;
    };
    return list.map((item, index) => ({ item, index, rank: rank(item) })).sort((a, b) => a.rank - b.rank || a.index - b.index).map(row => row.item);
  }

  function clientArtifactRecommendation(artifact, preferredArch) {
    const wanted = normalizeClientArch(preferredArch);
    const arch = normalizeClientArch(artifact && artifact.arch);
    return wanted && (arch === wanted || arch === 'universal') ? '推荐' : '其他架构';
  }

  function formatClientPubDate(value) {
    const raw = String(value || '').trim();
    if (!raw) return '发布时间待同步';
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return raw;
    try { return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); }
    catch (_) { return raw; }
  }

  function updatePayload(shell, update) {
    const item = update && typeof update === 'object' ? update : {};
    const artifact = item.artifact && typeof item.artifact === 'object' ? item.artifact : {};
    const download = firstSafeClientUrl(item.download_url, artifact.download_url, artifact.remote_url, artifact.url, item.url);
    return {
      version: String(item.latest_version || item.version || artifact.version || ''),
      notes: String(item.notes || artifact.notes || ''),
      notes_lines: Array.isArray(item.notes_lines) ? item.notes_lines.slice() : clientNotesLines(item.notes || artifact.notes),
      pub_date: String(item.pub_date || artifact.pub_date || ''),
      channel: normalizeClientChannel(item.channel || artifact.channel),
      auto_notify: item.auto_notify !== false,
      force_update: item.force_update === true,
      size: Number(item.size || artifact.size) || 0,
      url: download,
      artifact: { ...artifact },
      signature: String(artifact.signature || item.signature || ''),
      sha256: String(artifact.sha256 || item.sha256 || ''),
      store_url: safeClientUrl(item.store_url || artifact.store_url || ''),
      platform: releasePlatformFor(shell),
      arch: shell ? shell.arch : ''
    };
  }

  function currentClientUpdate() {
    const store = clientStore();
    const update = store.clientShellUpdate;
    if (!update || update.has_update !== true) return null;
    // 本机版本已等于或高于目标版本时强制视为无更新，并立即清理阶段、横幅与红点。
    if (isClientUpdateTargetStale(getNativeShell(), update.version)) {
      update.has_update = false;
      delete store.clientShellUpdatePhase;
      const banner = clientQuery('#clientUpdateBanner');
      if (banner) banner.hidden = true;
      const button = clientQuery('#sideSettingsBtn');
      if (button) {
        button.classList.remove('is-update-available');
        button.dataset.updateVersion = '';
        button.removeAttribute('data-update-version');
      }
      return null;
    }
    return update;
  }

  function clientUpdatePhase() {
    const phase = clientStore().clientShellUpdatePhase;
    return phase && typeof phase === 'object' ? phase : null;
  }

  function clientUpdateStatusText() {
    const store = clientStore();
    const phase = clientUpdatePhase();
    if (phase && phase.text) return phase.text;
    const update = currentClientUpdate();
    if (update) return `可更新至 ${formatClientVersion(update.version)}`;
    if (store.clientShellUpdateError) return `检查失败：${store.clientShellUpdateError}`;
    if (store.clientShellCheckedAt) return '已是最新版本';
    return '尚未检查更新';
  }

  // 主横幅与侧栏红点共用同一份状态，忽略横幅不会清除仍有更新的事实。
  function refreshClientUpdateIndicators() {
    const shell = getNativeShell();
    const update = shell.active ? currentClientUpdate() : null;
    const store = clientStore();
    const button = clientQuery('#sideSettingsBtn');
    if (button) {
      button.classList.toggle('is-update-available', Boolean(update));
      button.dataset.updateVersion = update && update.version ? String(update.version) : '';
      if (!update) button.removeAttribute('data-update-version');
      button.title = update ? `客户端可更新至 ${formatClientVersion(update.version)}` : '设置';
    }
    const banner = clientQuery('#clientUpdateBanner');
    if (!banner) return;
    const phase = clientUpdatePhase();
    // 手动发现可展示；静默发现必须同时满足正式版与服务端 auto_notify。
    const show = Boolean(shell.active && update && (update.force_update === true || update.manual === true || canAutoNotifyClientUpdate(update)));
    const force = Boolean(show && update.force_update === true);
    const ignored = Boolean(update && isClientUpdateDismissed(update));
    const visible = show && (force || !ignored);
    banner.hidden = !visible;
    if (!visible) {
      closeClientUpdateModal();
      return;
    }
    banner.classList.toggle('is-force', force);
    banner.dataset.updateVersion = update.version || '';
    banner.dataset.updateChannel = normalizeClientChannel(update.channel);
    const busy = Boolean(phase && phase.busy);
    const manual = Boolean(phase && phase.manual);
    const text = clientQuery('#clientUpdateText', banner);
    if (text) {
      text.textContent = phase && phase.text
        ? phase.text
        : `发现客户端新版本 ${formatClientVersion(update.version)}（当前 ${formatClientVersion(shell.version)}）`;
      // 通道胶囊与正文节点平级，保证 #clientUpdateText 文本纯净且仍展示通道标识。
      const holder = text.parentElement || banner;
      let badge = holder.querySelector('.client-update-channel-badge');
      if (!badge && typeof document !== 'undefined') {
        badge = document.createElement('span');
        badge.className = 'client-update-channel-badge';
        holder.insertBefore(badge, text);
      }
      if (badge) {
        badge.textContent = clientUpdateChannelBadge(update);
        badge.dataset.channel = normalizeClientChannel(update.channel);
      }
    }
    const notes = clientQuery('#clientUpdateNotes', banner);
    if (notes) {
      // 横幅只展示首条摘要，保留完整多行说明到详情弹窗。
      notes.textContent = clientNotesLines(update)[0] || '';
      notes.hidden = !notes.textContent;
    }
    const install = clientQuery('#clientUpdateInstallBtn', banner);
    if (install) {
      install.hidden = false;
      install.disabled = busy || (!shell.capabilities.updater && !(update.url || update.store_url));
      install.textContent = !shell.capabilities.updater && (update.url || update.store_url)
        ? '前往下载'
        : busy ? (phase.label || '处理中…') : (phase && phase.failed ? '重试更新' : '立即更新');
    }
    const manualBtn = clientQuery('#clientUpdateManualBtn', banner);
    if (manualBtn) manualBtn.hidden = !manual;
    const close = clientQuery('#clientUpdateDismissBtn', banner);
    if (close) close.hidden = force;
  }

  function setClientUpdatePhase(phase, text, extra) {
    clientStore().clientShellUpdatePhase = {
      phase: String(phase || 'ready'), label: String(text || ''), text: String(text || ''),
      busy: false, manual: false, failed: false, ...(extra || {})
    };
    refreshClientAppsBody();
    refreshClientUpdateIndicators();
  }

  function clearClientUpdatePhase() {
    delete clientStore().clientShellUpdatePhase;
    refreshClientAppsBody();
    refreshClientUpdateIndicators();
  }

  function normalizeClientUpdatePercent(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : null;
  }

  function updatePercentFrom(result) {
    const direct = normalizeClientUpdatePercent(result.progress ?? result.percent);
    if (direct !== null) return direct;
    const downloaded = Number(result.downloaded ?? result.bytes_downloaded ?? result.current);
    const total = Number(result.total ?? result.total_bytes ?? result.content_length);
    if (Number.isFinite(downloaded) && Number.isFinite(total) && total > 0) return normalizeClientUpdatePercent(downloaded / total * 100);
    return null;
  }

  // 原生进度事件统一变成可读状态；下载只展示百分比，不假设所有壳都提供总字节数。
  function applyClientUpdatePhase(result) {
    const status = String(result.status || result.phase || '').trim().toLowerCase();
    const percent = updatePercentFrom(result);
    const message = String(result.message || result.error || '').trim();
    const manual = () => ({ manual: true, failed: true });
    if (status === 'downloading') {
      setClientUpdatePhase('downloading', percent === null ? '正在下载更新…' : `正在下载更新 ${percent}%`, { busy: true, percent });
    } else if (status === 'verifying') {
      setClientUpdatePhase('verifying', '正在校验更新包…', { busy: true });
    } else if (status === 'installing') {
      setClientUpdatePhase('installing', '正在安装更新…', { busy: true });
    } else if (status === 'installer-opened') {
      setClientUpdatePhase('installer-opened', '安装程序已打开，请按提示完成安装', { manual: true });
    } else if (status === 'verification-failed' || status === 'invalid-metadata') {
      setClientUpdatePhase(status, status === 'verification-failed' ? '更新包校验失败，请手动下载安装' : '更新信息无效，请手动下载安装', manual());
    } else if (status === 'not-ready') {
      setClientUpdatePhase('not-ready', '当前客户端暂不支持直接安装，正在准备更新…', { busy: true });
    } else if (status === 'error') {
      setClientUpdatePhase('error', message ? `更新失败：${message}，可手动下载安装` : '更新失败，可手动下载安装', manual());
    }
    return status;
  }

  // 设置页同步展示最近检查结果与当前安装进度，保留原 data-client-action。
  function renderClientUpdateBar(shell) {
    const store = clientStore();
    const phase = clientUpdatePhase();
    const update = currentClientUpdate();
    const text = clientUpdateStatusText();
    const busy = Boolean(phase && phase.busy) || store.clientShellChecking === true;
    const manual = Boolean(phase && phase.manual);
    const canDownload = Boolean(update && (update.url || update.store_url));
    const canInstall = shell.capabilities.updater || canDownload;
    const installLabel = !shell.capabilities.updater && canDownload
      ? '前往下载'
      : phase && phase.failed ? '重试更新' : '安装更新';
    const actions = [];
    if (update) actions.push(clientActionButton('update-details', '更新详情'));
    actions.push(clientActionButton('install-shell', installLabel, {}, busy || !canInstall));
    if (manual) actions.push(clientActionButton('manual-download', '手动下载'));
    const notes = update ? clientNotesLines(update) : [];
    const notesHtml = notes.length ? `<div class="client-release-notes"><strong>更新说明 · ${clientEscape(clientUpdateChannelBadge(update))}</strong><ul>${notes.map(line => `<li>${clientEscape(line)}</li>`).join('')}</ul></div>` : '';
    return `<div class="client-update-bar" data-client-update-phase="${clientEscape(phase ? phase.phase : update ? 'ready' : 'latest')}"><div><strong>${clientEscape(text)}</strong><small>${clientEscape(manual ? '可下载对应平台的安装包，按提示手动安装。' : '更新前请保存当前工作。')}</small>${notesHtml}</div><div class="client-apps-actions">${actions.join('')}</div></div>`;
  }

  // 原生更新事件与页面检查结果统一成设置卡片可消费的结构。
  function applyNativeUpdate(update, quiet) {
    const shell = getNativeShell();
    if (!shell.active || !update || typeof update !== 'object') return;
    const latest = String(update.latest_version || update.version || '');
    let hasUpdate = update.has_update === true || update.available === true ||
      (update.has_update == null && update.available == null && Boolean(latest));
    // 本机版本已追平或超过目标版本时强制判定无更新，并清理阶段状态避免残留横幅与红点。
    if (hasUpdate && isClientUpdateTargetStale(shell, latest)) {
      hasUpdate = false;
      delete clientStore().clientShellUpdatePhase;
    }
    const store = clientStore();
    store.clientShellUpdate = { has_update: hasUpdate, force_update: update.force_update === true, ...updatePayload(shell, update) };
    if (!hasUpdate) store.clientShellUpdate.has_update = false;
    // 服务端发布新版本后，允许旧壳兼容流程再执行一次。
    const nextVersion = String(store.clientShellUpdate.version || '').replace(/^v/i, '');
    if (nextVersion !== String(store.clientShellLegacyVersion || '').replace(/^v/i, '')) {
      store.clientShellLegacyRetried = false;
      store.clientShellLegacyReady = false;
      store.clientShellAwaitingLegacyReady = false;
      store.clientShellLegacyVersion = nextVersion;
    }
    if (!quiet && hasUpdate && claimAutoClientUpdateToast(store.clientShellUpdate)) {
      clientToast(latest ? `发现客户端新版本 ${latest}，可在设置中更新` : '发现客户端更新，可在设置中查看', 3200);
    }
    refreshClientAppsBody();
    refreshClientUpdateIndicators();
  }

  function handleNativeBridgeStatus(payload) {
    const item = payload && typeof payload === 'object' ? payload : {};
    const store = clientStore();
    if (item.error) {
      store.clientShellPcBridgeError = String(item.error);
      clientToast(`本机服务连接：${item.error}`);
    } else {
      store.clientShellPcBridgeError = '';
      store.clientShellPcBridge = {
        running: item.running === true,
        pid: item.pid ? Number(item.pid) : null
      };
      if (item.running === true) clientToast('本机服务连接已启动');
      else if (item.running === false) clientToast('本机服务连接已停止');
    }
    refreshClientAppsBody();
  }

  function handleNativeEvent(type, payload) {
    // 兼容对象式事件对象与既有 (type, payload) 双参数调用。
    let rawType = type;
    let rawPayload = payload;
    if (type && typeof type === 'object' && payload === undefined) {
      const evt = type;
      rawType = evt.type || evt.event || evt.kind || '';
      rawPayload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt;
    }
    const eventType = String(rawType || '').trim();
    const item = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    const store = clientStore();
    // 系统通知或托盘提醒点击：拉起主窗后跳转到对应会话。
    if (eventType === 'open-thread' || eventType === 'notification-click' || item.source === 'notification-click') {
      openNativeThreadTarget(item);
      return;
    }
    // 托盘菜单暂停通知状态变化：仅记录本地状态，不触发系统通知。
    if (eventType === 'tray-pause-changed' || eventType === 'notifications-paused') {
      const paused = item.paused === true || item.notificationsPaused === true || item.notifications_paused === true;
      store.nativeTrayPaused = paused;
      store.nativeNotificationsPaused = paused;
      return;
    }
    if (eventType === 'native-ready') {
      // 兼容 Android onPageFinished 才注入桥：晚注入时补齐主题与首次静默检查。
      void activateNativeShell();
      return;
    }
    if (eventType === 'theme') {
      const theme = item.theme === 'dark' ? 'dark' : item.theme === 'light' ? 'light' : '';
      if (!theme) return;
      try {
        if (typeof applyTheme === 'function') {
          let current = '';
          if (typeof document !== 'undefined' && document.documentElement) current = document.documentElement.dataset.theme || '';
          if (current !== theme) applyTheme(theme);
        }
      } catch (_) {}
      return;
    }
    if (eventType === 'server') {
      store.clientShellServer = item;
      store.clientShellUpdate = null;
      clientToast('服务器已切换，正在检查当前服务器的客户端版本', 2600);
      refreshClientAppsBody();
      checkNativeShellUpdate(true);
      return;
    }
    if (eventType === 'pc-bridge') {
      handleNativeBridgeStatus(item);
      return;
    }
    if (eventType === 'updater' || eventType === 'shell-update') {
      const result = item.result && typeof item.result === 'object' ? item.result : item;
      if (result.status === 'checking') {
        store.clientShellChecking = true;
        refreshClientAppsBody();
        refreshClientUpdateIndicators();
        return;
      }
      store.clientShellChecking = false;
      if (result.status === 'up-to-date') {
        store.clientShellUpdate = { has_update: false, version: String(result.version || '') };
        store.clientShellCheckedAt = Date.now();
        clearClientUpdatePhase();
        if (!quietNativeEvents()) clientToast('当前已是最新客户端版本');
      } else if (result.status === 'error' || result.error) {
        const message = String(result.message || result.error || '检查失败');
        store.clientShellUpdateError = message;
        applyClientUpdatePhase({ status: 'error', message });
        if (!quietNativeEvents()) clientToast(`检查更新失败：${message}`);
      } else if (result.status === 'ready' || result.available === true || result.has_update === true) {
        const targetVersion = String(result.latest_version || result.version || '');
        if (isClientUpdateTargetStale(getNativeShell(), targetVersion)) {
          // 本机已更新到目标版本或更高：清除更新态与阶段，绝不弹新版本 Toast。
          store.clientShellUpdate = { has_update: false, version: targetVersion || String(getNativeShell().version || '') };
          store.clientShellCheckedAt = Date.now();
          delete store.clientShellUpdatePhase;
        } else {
          applyNativeUpdate({ ...result, has_update: true }, quietNativeEvents());
          if (store.clientShellAwaitingLegacyReady) {
            store.clientShellAwaitingLegacyReady = false;
            store.clientShellLegacyReady = true;
            void resumeLegacyInstall();
          }
        }
      } else if (result.available === false) {
        store.clientShellUpdate = { has_update: false, version: String(result.version || '') };
        store.clientShellCheckedAt = Date.now();
        clearClientUpdatePhase();
      } else {
        applyClientUpdatePhase(result);
        if (result.status === 'not-ready' && getNativeShell().platform === 'android' && !store.clientShellLegacyRetried) {
          store.clientShellLegacyRetried = true;
          store.clientShellLegacyReady = false;
          void prepareLegacyShellUpdate();
        }
      }
      refreshClientAppsBody();
      refreshClientUpdateIndicators();
    }
  }

  // 启动检查不弹错误打扰用户，只记录原因供设置页展示。
  function quietNativeEvents() {
    return clientStore().clientShellStartupCheck === true;
  }

  function registerNativeCallbacks() {
    try {
      if (typeof window === 'undefined' || !window) return;
      window.__tailaiOpenTask = function (scope, id) {
        if (!['cloud', 'pc'].includes(scope) || !id) return;
        try {
          if (typeof openTaskTarget === 'function') openTaskTarget(scope, id);
        } catch (_) {}
      };
      window.__tailaiNativeEvent = handleNativeEvent;
    } catch (_) {}
  }

  async function requestShellUpdate(quiet) {
    const shell = getNativeShell();
    if (!shell.active || !shell.platform || !shell.version) return false;
    // 自动检查只读 stable 元数据，绝不对旧版 Android 调用可能触发大包静默下载的原生命令。
    if (clientMetadataRequest) return clientMetadataRequest;
    const store = clientStore();
    const manual = quiet !== true;
    const arch = normalizeClientArch(shell.arch) || clientArchFromNavigator();
    const url = clientReleaseQueryUrl({ manual, channel: clientUpdateChannel(),
      platform: releasePlatformFor(shell), currentVersion: shell.version, arch });
    store.clientShellChecking = true;
    refreshClientAppsBody();
    refreshClientUpdateIndicators();
    clientMetadataRequest = (async () => {
      try {
        const result = await clientFetch(url, { silent: true });
        const update = result && result.update && typeof result.update === 'object' ? result.update : null;
        const selectedChannel = normalizeClientChannel((result && result.channel) || (update && update.channel));
        store.clientShellCheckedAt = Date.now();
        store.clientShellUpdateError = '';
        if (update) {
          const targetVersion = String(update.latest_version || update.version || '');
          const hasUpdate = update.has_update === true && !isClientUpdateTargetStale(shell, targetVersion);
          store.clientShellUpdate = { has_update: hasUpdate, manual, channel: selectedChannel,
            auto_notify: result.auto_notify !== false, ...updatePayload(shell, update) };
          if (!hasUpdate) {
            clearClientUpdatePhase();
            if (manual) clientToast('当前已是最新客户端版本');
          }
        } else if (result && result.latest_version && result.current_version &&
          compareClientVersions(result.latest_version, result.current_version) > 0 &&
          isTargetVersionNewer(shell, result.latest_version)) {
          store.clientShellUpdate = { has_update: true, manual, channel: selectedChannel, ...updatePayload(shell, result) };
        } else if (result && (result.has_update === false || result.available === false ||
          (result.latest_version && result.current_version))) {
          // 服务端给出 latest/current 但语义版本不高于本机时同样判定已是最新，清除阶段状态。
          store.clientShellUpdate = { has_update: false, version: String(shell.version) };
          clearClientUpdatePhase();
        }
        if (store.clientShellUpdate && store.clientShellUpdate.has_update && manual) {
          const latest = store.clientShellUpdate.version ? ` ${formatClientVersion(store.clientShellUpdate.version)}` : '';
          clientToast(`发现客户端新版本${latest}`, 3200);
        } else if (store.clientShellUpdate && store.clientShellUpdate.has_update && !manual &&
          canAutoNotifyClientUpdate(store.clientShellUpdate) && claimAutoClientUpdateToast(store.clientShellUpdate)) {
          // 自动检查发现真实新版本：同一会话同一版本只提醒一次，手动检查不受此去重影响。
          const latest = store.clientShellUpdate.version ? ` ${formatClientVersion(store.clientShellUpdate.version)}` : '';
          clientToast(`发现客户端新版本${latest}`, 3200);
        }
        return true;
      } catch (error) {
        store.clientShellUpdateError = clientErrorMessage(error, '暂时无法检查更新');
        if (manual) clientToast(`检查更新失败：${store.clientShellUpdateError}`);
        return false;
      } finally {
        store.clientShellChecking = false;
        refreshClientAppsBody();
        refreshClientUpdateIndicators();
      }
    })().finally(() => { clientMetadataRequest = null; });
    return clientMetadataRequest;
  }

  async function checkNativeShellUpdate(quiet) {
    const shell = getNativeShell();
    if (!shell.active) {
      if (quiet !== true) clientToast('当前不在原生客户端中');
      return false;
    }
    // 静默与手动都走 Hub 元数据契约，确保 channel/auto_notify/notes_lines 精确对接且 beta 只由手动触发。
    return requestShellUpdate(quiet === true);
  }

  function markClientInstallFailed(message) {
    setClientUpdatePhase('error', `更新失败：${message || '请稍后重试'}，可手动下载安装`, { manual: true, failed: true });
  }

  async function prepareLegacyShellUpdate() {
    const store = clientStore();
    if (store.clientShellLegacyPreparing) return;
    // 进入旧壳兼容流程前先校验目标版本：本机已更新则直接收口，不重复拉包。
    const pendingTarget = String(store.clientShellUpdate && store.clientShellUpdate.version || '');
    if (isClientUpdateTargetStale(getNativeShell(), pendingTarget)) {
      store.clientShellAwaitingLegacyReady = false;
      store.clientShellLegacyReady = false;
      store.clientShellUpdate = { has_update: false, version: pendingTarget };
      delete store.clientShellUpdatePhase;
      refreshClientAppsBody();
      refreshClientUpdateIndicators();
      return;
    }
    store.clientShellLegacyPreparing = true;
    store.clientShellAwaitingLegacyReady = true;
    setClientUpdatePhase('not-ready', '当前客户端暂不支持直接安装，正在准备更新…', { busy: true });
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.checkShellUpdate !== 'function') throw new Error('当前客户端不支持准备更新');
      const result = await window.TailAINative.checkShellUpdate();
      const item = result && typeof result === 'object' ? result : {};
      if (item.status === 'error' || item.error) throw new Error(item.message || item.error || '准备更新失败');
      if (item.status === 'ready' || item.available === true || item.has_update === true) {
        const targetVersion = String(item.latest_version || item.version || pendingTarget || '');
        if (isClientUpdateTargetStale(getNativeShell(), targetVersion)) {
          // 原生准备结果指向的版本不高于本机：清理更新态并退出兼容续装。
          store.clientShellAwaitingLegacyReady = false;
          store.clientShellLegacyReady = false;
          store.clientShellUpdate = { has_update: false, version: targetVersion || String(getNativeShell().version || '') };
          delete store.clientShellUpdatePhase;
          refreshClientAppsBody();
          refreshClientUpdateIndicators();
          return;
        }
        if (item.latest_version || item.version) applyNativeUpdate({ ...item, has_update: true }, true);
        store.clientShellAwaitingLegacyReady = false;
        store.clientShellLegacyReady = true;
        await resumeLegacyInstall();
      }
      // 未返回 ready 时等待原生 updater/ready 事件自动续调，不重复拉包。
    } catch (error) {
      store.clientShellAwaitingLegacyReady = false;
      markClientInstallFailed(clientErrorMessage(error, '准备更新失败'));
    } finally {
      store.clientShellLegacyPreparing = false;
    }
  }

  async function resumeLegacyInstall() {
    const store = clientStore();
    if (!store.clientShellLegacyReady || store.clientShellLegacyInstalling) return;
    store.clientShellLegacyInstalling = true;
    try {
      await installNativeShellUpdate({ fromLegacyResume: true });
    } finally {
      store.clientShellLegacyInstalling = false;
    }
  }

  async function installNativeShellUpdate(options) {
    const shell = getNativeShell();
    const update = clientStore().clientShellUpdate;
    if (!shell.active) return clientToast('当前不在原生客户端中');
    if (!update || !update.has_update) return clientToast('当前没有可安装的客户端更新');
    const payload = updatePayload(shell, update);
    if (!payload.version) return clientToast('更新信息不完整，请重新检查');
    const store = clientStore();
    // 仅用户主动点击才重置重试标记；旧壳续装不能重置，避免 not-ready 死循环。
    if (!(options && options.fromLegacyResume)) store.clientShellLegacyRetried = false;
    store.clientShellLegacyReady = false;
    store.clientShellAwaitingLegacyReady = false;
    setClientUpdatePhase('installing', '正在启动安装…', { busy: true });
    try {
      if ((shell.capabilities.updater || shell.platform === 'android') && typeof window !== 'undefined' && typeof window.TailAINative.installShellUpdate === 'function') {
        const result = await window.TailAINative.installShellUpdate(payload);
        const item = result && typeof result === 'object' ? result : {};
        if (item.status === 'not-ready' || item.code === 'not-ready') {
          if (shell.platform === 'android' && !store.clientShellLegacyRetried) {
            store.clientShellLegacyRetried = true;
            store.clientShellLegacyReady = false;
            await prepareLegacyShellUpdate();
            return;
          }
          markClientInstallFailed('当前客户端版本不支持直接安装');
          return;
        }
        if (item.status === 'error' || item.error) {
          markClientInstallFailed(item.message || item.error);
          return;
        }
        const status = applyClientUpdatePhase(item);
        if (status === 'installer-opened') return;
        // 下载、校验等阶段由原生事件接管；仅确认已受理时保持处理中。
        if (!status) setClientUpdatePhase('installing', '已启动更新，等待客户端完成…', { busy: true });
        return;
      }
      const destination = payload.store_url || payload.url;
      if (destination) {
        await openClientUrl(destination);
        setClientUpdatePhase('installer-opened', '已打开下载页面，请按提示完成安装', { manual: true });
        return;
      }
      markClientInstallFailed('当前客户端没有可用的安装入口');
    } catch (error) {
      markClientInstallFailed(clientErrorMessage(error, '请稍后重试'));
    }
  }

  async function openClientUrl(value) {
    const url = safeClientUrl(value);
    if (!url) return clientToast('下载地址不可用');
    try {
      const shell = getNativeShell();
      if (shell.active && typeof window !== 'undefined' && typeof window.TailAINative.openExternal === 'function') {
        await window.TailAINative.openExternal(url);
      } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
      } else {
        clientToast('当前环境无法打开下载地址，请复制直链');
      }
    } catch (error) {
      clientToast(`打开地址失败：${clientErrorMessage(error, '请复制直链')}`);
    }
  }

  async function copyClientUrl(value, button) {
    const url = safeClientUrl(value);
    if (!url) return clientToast('没有可复制的直链');
    let copied = false;
    try {
      if (typeof copyTextSafe === 'function') copied = await copyTextSafe(url);
    } catch (_) {}
    if (!copied) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(url);
          copied = true;
        }
      } catch (_) {}
    }
    if (copied) window.TailMotion?.markCopySuccess?.(button);
    clientToast(copied ? '直链已复制' : '复制失败，请检查剪贴板权限');
  }

  async function loadPcBridgeStatus() {
    const shell = getNativeShell();
    if (!shell.active || !shell.capabilities.pcBridge) return null;
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.pcBridgeStatus !== 'function') return null;
      const result = await window.TailAINative.pcBridgeStatus();
      const item = result && typeof result === 'object' ? result : {};
      clientStore().clientShellPcBridge = { running: item.running === true, pid: item.pid ? Number(item.pid) : null };
      clientStore().clientShellPcBridgeError = '';
      refreshClientAppsBody();
      return item;
    } catch (error) {
      clientStore().clientShellPcBridgeError = clientErrorMessage(error, '状态不可用');
      refreshClientAppsBody();
      return null;
    }
  }

  async function togglePcBridge() {
    const shell = getNativeShell();
    if (!shell.active || !shell.capabilities.pcBridge) return clientToast('当前客户端不支持本机服务连接');
    if (typeof window === 'undefined') return;
    const store = clientStore();
    store.clientShellBridgeBusy = true;
    refreshClientAppsBody();
    try {
      const status = await window.TailAINative.pcBridgeStatus();
      const running = status && status.running === true;
      if (running) {
        if (typeof window.TailAINative.pcBridgeStop !== 'function') throw new Error('当前客户端不支持停止本机服务连接');
        await window.TailAINative.pcBridgeStop();
        handleNativeBridgeStatus({ running: false });
      } else {
        if (typeof window.TailAINative.pcBridgeStart !== 'function') throw new Error('当前客户端不支持启动本机服务连接');
        const cfg = store.clientPcBridgeConfig && typeof store.clientPcBridgeConfig === 'object' ? store.clientPcBridgeConfig : {};
        // 令牌只从既有内存配置读取，不写入页面存储；缺失时由原生壳返回明确错误。
        const payload = {
          server_url: cfg.server_url || (typeof window !== 'undefined' && window.location ? window.location.origin : ''),
          token: cfg.token || store.pcSyncToken || '',
          workspace_root: cfg.workspace_root || store.workspaceDir || '',
          heartbeat_interval: cfg.heartbeat_interval
        };
        const result = await window.TailAINative.pcBridgeStart(payload);
        handleNativeBridgeStatus(result || { running: true });
      }
    } catch (error) {
      const message = clientErrorMessage(error, '操作失败');
      store.clientShellPcBridgeError = message;
      clientToast(`本机服务连接操作失败：${message}`);
    } finally {
      store.clientShellBridgeBusy = false;
      refreshClientAppsBody();
    }
  }

  function clientConfigFrom(value) {
    const source = value && value.config && typeof value.config === 'object' ? value.config : value;
    const item = source && typeof source === 'object' ? source : {};
    return {
      github_repo: String(item.github_repo || ''),
      mirror_mode: ['local', 'github_mirror', 'github_redirect'].includes(item.mirror_mode) ? item.mirror_mode : 'github_mirror',
      auto_sync_assets: item.auto_sync_assets !== false,
      ios_testflight_url: String(item.ios_testflight_url || ''),
      harmony_store_url: String(item.harmony_store_url || '')
    };
  }

  function normalizeClientReleases(value) {
    const data = value && value.releases && typeof value.releases === 'object' ? value.releases : value;
    const item = data && typeof data === 'object' ? data : {};
    const platforms = item.platforms && typeof item.platforms === 'object' ? item.platforms : {};
    return { ...item, platforms };
  }

  // 两个接口独立失败，设置页始终可以打开；仅替换卡片正文。
  async function loadClientAppsData(force) {
    if (clientDataRequest) return clientDataRequest;
    const store = clientStore();
    store.clientAppsLoading = true;
    store.clientAppsErrors = {};
    refreshClientAppsBody();
    clientDataRequest = (async () => {
      const suffix = force ? '&force=1' : '';
      // 双通道都加载，切换分段即可查看对应最新包，无需等待第二次请求。
      const [stableResult, betaResult, configResult] = await Promise.allSettled([
        clientFetch('/api/client/releases?channel=stable' + suffix, { silent: true }),
        clientFetch('/api/client/releases?channel=beta&include_beta=1' + suffix, { silent: true }),
        clientFetch('/api/client/config' + (force ? '?force=1' : ''), { silent: true })
      ]);
      const errors = {};
      const byChannel = {};
      for (const [channel, result] of [['stable', stableResult], ['beta', betaResult]]) {
        if (result.status === 'fulfilled') {
          const normalized = normalizeClientReleases(result.value);
          byChannel[channel] = { ...normalized, channel };
          if (result.value && result.value.config) store.clientConfig = clientConfigFrom(result.value.config);
        } else if (channel === 'stable') {
          errors.releases = clientErrorMessage(result.reason, '版本加载失败');
        } else {
          errors.beta = clientErrorMessage(result.reason, '测试版加载失败');
        }
      }
      store.clientReleasesByChannel = byChannel;
      if (byChannel[clientUpdateChannel()]) store.clientReleases = byChannel[clientUpdateChannel()];
      if (configResult.status === 'fulfilled') store.clientConfig = clientConfigFrom(configResult.value);
      else errors.config = clientErrorMessage(configResult.reason, '配置加载失败');
      store.clientAppsErrors = errors;
      store.clientAppsLoading = false;
      store.clientAppsLoadedAt = Date.now();
      refreshClientAppsBody();
      void detectClientArch().then(arch => {
        if (!arch || store.clientDetectedArch === arch) return;
        store.clientDetectedArch = arch;
        refreshClientAppsBody();
      });
      return !errors.releases && !errors.config;
    })().finally(() => {
      clientDataRequest = null;
      store.clientAppsLoading = false;
    });
    return clientDataRequest;
  }

  function formatClientSize(value) {
    const size = Number(value);
    if (!Number.isFinite(size) || size <= 0) return '大小待同步';
    if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
    return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  }

  function releaseEntry(platformId, requestedChannel) {
    const store = clientStore();
    const byChannel = store.clientReleasesByChannel;
    const channel = requestedChannel ? normalizeClientChannel(requestedChannel) : clientUpdateChannel();
    const releases = (byChannel && byChannel[channel]) || store.clientReleases || {};
    const entry = releases.platforms && releases.platforms[platformId];
    return entry && typeof entry === 'object' ? { ...entry, channel } : {};
  }

  function releaseDownload(entry) {
    const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts.filter(item => item && typeof item === 'object') : [];
    const remoteFallback = artifacts
      .map(item => firstSafeClientUrl(item.download_url, item.remote_url, item.url))
      .find(url => url) || '';
    return firstSafeClientUrl(entry.download_url, remoteFallback);
  }

  const clientUpdaterFormats = ['app.tar.gz', 'appimage.tar.gz', 'nsis.zip'];

  // 纯 Tauri 更新归档只服务自动更新，不能出现在面向用户的安装包选择里。
  function isClientUpdaterArtifact(artifact) {
    const item = artifact && typeof artifact === 'object' ? artifact : {};
    if (String(item.kind || '').trim().toLowerCase() === 'updater') return true;
    const format = String(item.format || '').trim().toLowerCase();
    if (clientUpdaterFormats.includes(format)) return true;
    const filename = String(item.filename || '').trim().toLowerCase();
    return clientUpdaterFormats.some(suffix => filename.endsWith('.' + suffix));
  }

  // 某平台全部产物都是更新归档时回退原数组，避免选择区凭空消失。
  function clientArtifactList(entry) {
    const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts.filter(item => item && typeof item === 'object') : [];
    const installable = artifacts.filter(item => !isClientUpdaterArtifact(item));
    return installable.length ? installable : artifacts;
  }

  function clientArtifactFormat(artifact) {
    const item = artifact && typeof artifact === 'object' ? artifact : {};
    const declared = String(item.format || '').trim().toLowerCase();
    if (declared) return declared;
    const match = String(item.filename || '').trim().toLowerCase().match(/\.([a-z0-9]+)$/);
    return match ? match[1] : '';
  }

  function clientArtifactArchLabel(arch) {
    const value = String(arch || '').trim().toLowerCase();
    if (value === 'aarch64' || value === 'arm64') return 'ARM64';
    if (value === 'x86_64' || value === 'amd64' || value === 'x64') return 'x64';
    if (value === 'i386' || value === 'i686' || value === 'x86') return 'x86';
    return value ? value.toUpperCase() : '';
  }

  // 胶囊标签保持短而可读：macOS 用芯片称呼，Linux 用架构 + 格式，其余按架构与大写格式拼接。
  function clientArtifactLabel(platformId, artifact) {
    const item = artifact && typeof artifact === 'object' ? artifact : {};
    const arch = String(item.arch || '').trim().toLowerCase();
    const format = clientArtifactFormat(item);
    if (platformId === 'macos') {
      const chip = /^(aarch64|arm64)$/.test(arch) ? 'Apple Silicon'
        : /^(x86_64|amd64|x64|intel)$/.test(arch) ? 'Intel'
          : clientArtifactArchLabel(arch);
      return [chip, format ? format.toUpperCase() : ''].filter(Boolean).join(' · ') || '安装包';
    }
    if (platformId === 'linux') {
      const fmt = format === 'appimage' ? 'AppImage' : format ? format.toUpperCase() : '';
      return [clientArtifactArchLabel(arch), fmt].filter(Boolean).join(' · ') || '安装包';
    }
    return [clientArtifactArchLabel(arch), format ? format.toUpperCase() : ''].filter(Boolean).join(' · ') || '安装包';
  }

  // 下载地址优先级：产物自身直链 > 本地镜像 > 远端地址 > 平台默认直链。
  function clientArtifactUrl(artifact, entry, platformId) {
    const item = artifact && typeof artifact === 'object' ? artifact : {};
    // 新后端尚未回填 download_url 时，本地已缓存产物直接走服务端相对镜像地址。
    const mirror = item.local_cached === true && platformId && item.filename
      ? `/api/client/download/${encodeURIComponent(platformId)}/${encodeURIComponent(String(item.filename))}`
      : '';
    return firstSafeClientUrl(item.download_url, mirror, item.remote_url, entry && entry.download_url);
  }

  // 平台内当前选中的产物：记录用户选择，失效时回落到后端默认直链对应的产物。
  function clientArtifactSelection(platformId) {
    const entry = releaseEntry(platformId);
    const artifacts = sortClientArtifacts(clientArtifactList(entry), preferredClientArch());
    const store = clientStore();
    if (!store.clientSelectedArtifact || typeof store.clientSelectedArtifact !== 'object') store.clientSelectedArtifact = {};
    const selectedMap = store.clientSelectedArtifact;
    const selectionKey = `${platformId}:${clientUpdateChannel()}`;
    const savedName = String(selectedMap[selectionKey] || '');
    let selected = artifacts.find(item => String(item.filename || '') === savedName) || null;
    if (!selected) {
      const defaultUrl = safeClientUrl(entry.download_url);
      selected = (defaultUrl && artifacts.find(item => clientArtifactUrl(item, entry, platformId) === defaultUrl))
        || (defaultUrl && artifacts.find(item => {
          const name = String(item.filename || '');
          return name && defaultUrl.includes(encodeURIComponent(name));
        }))
        || artifacts[0] || null;
      selectedMap[selectionKey] = selected ? String(selected.filename || '') : '';
    }
    return { entry, artifacts, selected };
  }

  // 鸿蒙未同步原生包时复用安卓 APK；两种包都没有时保留桌面直达入口。
  function harmonyCompatInfo(rawHarmonyEntry) {
    const nativeList = clientArtifactList(rawHarmonyEntry);
    if (nativeList.length > 0) {
      return { mode: 'native', artifacts: nativeList, version: String(rawHarmonyEntry.version || nativeList[0].version || '') };
    }
    const androidEntry = releaseEntry('android');
    const apkList = clientArtifactList(androidEntry).filter(item => clientArtifactFormat(item) === 'apk');
    const androidSelection = clientArtifactSelection('android').selected;
    const apk = androidSelection && clientArtifactFormat(androidSelection) === 'apk' ? androidSelection : apkList[0];
    if (apk) {
      const apkUrl = clientArtifactUrl(apk, androidEntry, 'android');
      return { mode: 'apk-compat', apk, apkUrl, version: String(rawHarmonyEntry.version || apk.version || androidEntry.version || '') };
    }
    return { mode: 'pwa-only', apk: null, apkUrl: '', version: String(rawHarmonyEntry.version || '') };
  }

  function releaseMeta(entry, platformId) {
    // 兼容模式只暴露一条 APK，避免鸿蒙卡片出现多余架构胶囊。
    if (platformId === 'harmony' && clientArtifactList(entry).length === 0) {
      const compat = harmonyCompatInfo(entry);
      if (compat.mode === 'apk-compat') {
        return {
          artifacts: [compat.apk],
          latest: compat.apk,
          selected: compat.apk,
          mirror: compat.apk.local_cached === true ? '服务端本地镜像' : compat.apkUrl ? 'GitHub 直链' : '待同步',
          url: compat.apkUrl,
          compatApk: true,
          compatVersion: compat.version
        };
      }
      if (compat.mode === 'pwa-only') {
        return { artifacts: [], latest: {}, selected: null, mirror: '免安装直达', url: '', compatApk: false, pwaOnly: true, compatVersion: compat.version };
      }
    }
    const selection = platformId ? clientArtifactSelection(platformId) : null;
    const artifacts = selection ? selection.artifacts : sortClientArtifacts(clientArtifactList(entry), preferredClientArch());
    const selected = selection ? selection.selected : null;
    const latest = selected
      || artifacts.find(item => !entry.version || !item.version || String(item.version) === String(entry.version))
      || artifacts[0] || {};
    const cached = selected ? selected.local_cached === true : artifacts.some(item => item.local_cached === true);
    const url = selected ? clientArtifactUrl(selected, entry, platformId) : releaseDownload(entry);
    const mirror = cached ? '服务端本地镜像' : url ? 'GitHub 直链' : '待同步';
    return { artifacts, latest, selected, mirror, url, compatApk: false };
  }

  // 前四个参数保持原签名兼容，第五个参数用于追加额外按钮样式类。
  function clientActionButton(action, label, extra, disabled, extraClass) {
    const attrs = Object.entries(extra || {}).map(([key, value]) => ` data-client-${key}="${clientEscape(value)}"`).join('');
    const extraCls = String(extraClass || '').trim();
    const cls = `soft-btn is-sm${extraCls ? ' ' + extraCls : ''}`;
    return `<button type="button" class="${clientEscape(cls)}" data-client-action="${action}"${attrs}${disabled ? ' disabled' : ''}><span data-client-button-label>${clientEscape(label)}</span></button>`;
  }

  // 仅支持服务器切换的原生壳展示当前工作台连接，浏览器保持原有设置页结构。
  function renderNetworkWorkbenchCard() {
    const shell = getNativeShell();
    if (!shell.active || !shell.capabilities.serverSwitcher || typeof window === 'undefined' || !window.location) return '';
    const local = isLoopbackHubHost();
    const location = window.location;
    const status = local ? '本机内置工作台' : '远程工作台';
    const description = local
      ? '当前使用本机内置工作台'
      : `当前连接：<span class="workbench-connection-address">${clientEscape(location.origin)}</span>`;
    return `<section id="workbenchConnectionCard" class="setting-card workbench-connection-card" aria-labelledby="workbenchConnectionTitle">
      <div class="setting-card-head"><h4 id="workbenchConnectionTitle">当前工作台连接</h4><div class="setting-card-actions">${clientActionButton('switch-server', '切换工作台（本机 / 远程服务器）', {}, false, 'workbench-connection-switch')}</div></div>
      <div class="workbench-connection-copy"><div class="workbench-connection-status"><span class="workbench-connection-dot" aria-hidden="true"></span><strong>${status}</strong></div><p>${description}</p></div>
    </section>`;
  }

  function renderNativeEnvironment() {
    const shell = getNativeShell();
    // 浏览器模式下不再展示任何原生环境提示，保持下载区纯净。
    if (!shell.active) return '';
    const store = clientStore();
    const platformName = { windows: 'Windows', macos: 'macOS', linux: 'Linux', android: 'Android', ios: 'iOS', harmony: '鸿蒙' }[shell.platform] || shell.platform;
    const actions = [
      shell.capabilities.serverSwitcher ? clientActionButton('switch-server', '切换服务器') : '',
      clientActionButton('check-shell', store.clientShellChecking ? '检查中…' : '检查更新', {}, store.clientShellChecking)
    ];
    let bridge = '';
    if (shell.capabilities.pcBridge) {
      const status = store.clientShellPcBridge || {};
      const running = status.running === true;
      const error = store.clientShellPcBridgeError || '尚未获取状态';
      const statusText = store.clientShellBridgeBusy ? '处理中…' : error && !store.clientShellPcBridge ? error : running ? '运行中' : '已停止';
      bridge = `<div class="client-apps-bridge"><div><strong>本机服务连接</strong><small class="${running ? 'is-ok' : ''}">${clientEscape(statusText)}</small></div>${clientActionButton('bridge-toggle', running ? '停止本机服务连接' : '启动本机服务连接', {}, store.clientShellBridgeBusy)}</div>`;
    }
    const update = store.clientShellUpdate;
    const updateText = shell.capabilities.updater
      ? renderClientUpdateBar(shell)
      : `<div class="client-update-bar"><div><strong>${clientEscape(clientUpdateStatusText())}</strong><small>当前客户端不支持自动安装，可在下方选择安装包。</small></div></div>`;
    return `<div class="client-shell-banner"><div class="client-apps-env-main"><div><strong>${clientEscape(platformName)} 原生客户端</strong><small>客户端版本 ${clientEscape(shell.version)} · ${clientEscape(shell.arch)}</small></div><div class="client-apps-actions">${actions.join('')}</div></div>${bridge}${updateText}</div>`;
  }

  function renderClientChannelPicker() {
    const store = clientStore();
    const channel = clientUpdateChannel();
    const byChannel = store.clientReleasesByChannel || {};
    const tabs = ['stable', 'beta'].map(id => {
      const release = byChannel[id] || {};
      const version = String(release.version || '');
      const active = channel === id;
      const label = id === 'beta' ? '测试版' : '正式版';
      return `<button type="button" class="client-channel-tab${active ? ' is-active' : ''}" data-client-action="select-channel" data-client-channel="${id}" aria-pressed="${active ? 'true' : 'false'}"><span>${label}</span><small>${version ? clientEscape(formatClientVersion(version)) : '暂无版本'}</small></button>`;
    }).join('');
    const errors = store.clientAppsErrors || {};
    return `<div class="client-channel-picker" data-client-channel-picker><div class="client-channel-tabs" role="group" aria-label="客户端更新通道">${tabs}</div><p class="client-channel-hint">${channel === 'beta' ? '需手动检查，不自动提醒。' : '默认通道，自动检查正式版更新。'}</p>${errors.beta ? `<p class="client-apps-error" role="status">测试版加载失败：${clientEscape(errors.beta)}</p>` : ''}</div>`;
  }

  // 按桌面端 / 移动端分栏渲染图标方卡，并在下方固定展示当前选中平台的下载操作条。
  function renderClientGrid() {
    const currentPlatform = detectCurrentPlatform();
    const selectedId = currentSelectedPlatform();
    const groupsHtml = clientPlatformGroups.map(group => {
      const tiles = clientPlatforms.filter(platform => platform.group === group.id).map(platform => {
        const entry = releaseEntry(platform.id);
        const meta = releaseMeta(entry, platform.id);
        const version = String(entry.version || meta.latest.version || meta.compatVersion || '');
        const storeUrl = safeClientUrl(entry.store_url);
        const isCurrent = currentPlatform === platform.id;
        const isSelected = selectedId === platform.id;
        const hasAction = ['windows', 'ios', 'harmony'].includes(platform.id) || Boolean(meta.url || (['windows', 'ios', 'harmony'].includes(platform.id) && storeUrl));
        let statusText = '待同步';
        if (version) statusText = formatClientVersion(version);
        else if (storeUrl && ['ios', 'harmony'].includes(platform.id)) statusText = platform.id === 'ios' ? 'TestFlight' : '应用商店';
        else if (['windows', 'ios', 'harmony'].includes(platform.id)) statusText = '桌面直达';
        const cls = `client-platform-item${isCurrent ? ' is-current' : ''}${isSelected ? ' is-selected' : ''}${hasAction ? ' is-ready' : ' is-unavailable'}`;
        const badge = isCurrent ? '<span class="client-current-badge">当前设备</span>' : '';
        return `<button type="button" class="${cls}" data-client-action="select-platform" data-client-platform="${platform.id}" aria-pressed="${isSelected ? 'true' : 'false'}" title="${clientEscape(platform.name + ' ' + platform.format)}">${badge}<span class="client-tile-icon">${clientPlatformIcon(platform.id)}</span><strong class="client-tile-name">${clientEscape(platform.name)}</strong><span class="client-tile-status${hasAction ? ' is-ready' : ''}">${clientEscape(statusText)}</span></button>`;
      }).join('');
      return `<div class="client-platform-group" data-client-group="${group.id}"><div class="client-group-label">${clientEscape(group.label)}</div><div class="client-platform-grid">${tiles}</div></div>`;
    }).join('');

    const selected = clientPlatforms.find(platform => platform.id === selectedId) || clientPlatforms[0] || { id: 'windows', name: 'Windows', format: '(.exe)' };
    const selEntry = releaseEntry(selected.id);
    const selMeta = releaseMeta(selEntry, selected.id);
    const selVersion = String(selEntry.version || selMeta.latest.version || selMeta.compatVersion || '');
    const selNotes = String(selEntry.notes || selMeta.latest.notes || '');
    const selNotesLines = clientNotesLines(selEntry.notes_lines ? selEntry : { notes: selNotes });
    const selStoreUrl = safeClientUrl(selEntry.store_url);
    // 同平台存在多个架构/格式时给一行紧凑胶囊，单包平台保持原有干净布局。
    const selPills = selMeta.artifacts.length > 1
      ? `<div class="client-artifact-pills" role="group" aria-label="安装包选择">${selMeta.artifacts.map(item => {
        const filename = String(item.filename || '');
        const active = item === selMeta.selected;
        const recommendation = clientArtifactRecommendation(item, preferredClientArch());
        return `<button type="button" class="client-artifact-pill${active ? ' is-active' : ''}" data-client-action="select-artifact" data-client-platform="${clientEscape(selected.id)}" data-client-artifact="${clientEscape(filename)}" aria-pressed="${active ? 'true' : 'false'}"><span>${clientEscape(clientArtifactLabel(selected.id, item))}</span><small class="client-artifact-recommendation${recommendation === '推荐' ? ' is-recommended' : ''}">${recommendation}</small></button>`;
      }).join('')}</div>`
      : '';
    // 未同步时只留一条提示，避免大小、镜像来源与版本三处同时重复「待同步」。
    let selMetaHtml;
    if (selected.id === 'harmony' && selMeta.compatApk) {
      selMetaHtml = `<span>${clientEscape(formatClientSize(selMeta.latest.size))}</span><span class="client-app-mirror${selMeta.mirror === '待同步' ? ' is-muted' : ''}">${clientEscape(selMeta.mirror)}</span><span class="client-app-notes">鸿蒙 4.x / 卓易通直装 APK · 纯血鸿蒙 5.0+ 点「添加至桌面」</span>`;
    } else if (selected.id === 'harmony' && !selMeta.url && !selVersion) {
      const guideNote = selStoreUrl ? '支持应用商店安装，或点「添加至桌面」免审核使用' : '纯血鸿蒙点右侧「添加至桌面」生成独立图标，即点即用';
      selMetaHtml = `<span class="client-app-notes">${clientEscape(guideNote)}</span>`;
    } else if (selected.id === 'ios' && !selMeta.url && !selVersion) {
      const guideNote = selStoreUrl ? '支持 TestFlight 安装，或点「添加至桌面」免签名使用' : 'iPhone / iPad 用 Safari 点分享「添加到主屏幕」即享独立桌面图标';
      selMetaHtml = `<span class="client-app-notes">${clientEscape(guideNote)}</span>`;
    } else if (selected.id === 'windows' && !selMeta.url && !selVersion) {
      selMetaHtml = '<span class="client-app-notes">安装为桌面应用即可独立窗口运行</span>';
    } else {
      selMetaHtml = selMeta.url || selVersion
        ? `<span>${clientEscape(formatClientSize(selMeta.latest.size))}</span><span class="client-app-mirror${selMeta.mirror === '待同步' ? ' is-muted' : ''}">${clientEscape(selMeta.mirror)}</span>`
        : `<span class="client-app-notes">${clientEscape(selStoreUrl ? '支持通过商店安装' : '暂未同步该端安装包')}</span>`;
    }
    const selActions = selected.id === 'windows' && !selMeta.url && !selVersion
      ? []
      : [
        clientActionButton('download', selected.id === 'harmony' && selMeta.compatApk ? '下载 APK' : '下载', { platform: selected.id, url: selMeta.url }, !selMeta.url, selMeta.url ? 'is-accent' : ''),
        clientActionButton('copy-url', '复制直链', { platform: selected.id, url: selMeta.url }, !selMeta.url)
      ];
    if (selected.id === 'windows' && !selMeta.url && !selVersion) {
      // Windows 无安装包时只保留桌面安装指引与复制地址两个入口。
      const guideOpen = clientStore().clientWindowsGuideOpen === true;
      const guideButton = clientActionButton('pwa-guide', guideOpen ? '收起指引' : '添加至桌面', { platform: 'windows' }, false, 'is-accent');
      selActions.push(guideButton.replace('<button type="button"', '<button type="button" aria-expanded="' + (guideOpen ? 'true' : 'false') + '"'));
      selActions.push(clientActionButton('copy-site-url', '复制本站地址', { platform: 'windows' }, false));
    }
    if (['ios', 'harmony'].includes(selected.id) && selStoreUrl) {
      selActions.push(clientActionButton('download', selected.id === 'ios' ? 'TestFlight' : '商店直达', { platform: selected.id, url: selStoreUrl }));
    }
    if (['ios', 'harmony'].includes(selected.id)) {
      // iOS 与鸿蒙分别记住展开状态，避免切换平台时互相干扰。
      const guideKey = selected.id === 'ios' ? 'clientIosGuideOpen' : 'clientHarmonyGuideOpen';
      const guideOpen = clientStore()[guideKey] === true;
      const guideLabel = guideOpen ? '收起指引' : '添加至桌面';
      const guideAccent = !selMeta.url && !selStoreUrl;
      const guideButton = clientActionButton('pwa-guide', guideLabel, { platform: selected.id }, false, guideAccent ? 'is-accent' : '');
      selActions.push(guideButton.replace('<button type="button"', `<button type="button" aria-expanded="${guideOpen ? 'true' : 'false'}"`));
    }
    const selectedVersionText = selVersion ? formatClientVersion(selVersion) : (['windows', 'ios', 'harmony'].includes(selected.id) ? '桌面直达' : '待同步');
    // 更新说明作为操作条第三层子块横跨整卡；超过 3 条默认折叠，记录平台展开态避免重绘闪烁。
    const notesExpandedMap = clientStore().clientNotesExpandedPlatforms;
    const notesExpanded = selNotesLines.length > 3 && Boolean(notesExpandedMap && notesExpandedMap[selected.id]);
    const notesHtml = selNotesLines.length
      ? `<div class="client-release-notes client-release-notes-full" data-release-channel="${clientUpdateChannel()}"><strong>更新说明</strong><ul>${selNotesLines.map((line, index) => `<li${index >= 3 && !notesExpanded ? ' hidden' : ''}>${clientEscape(line)}</li>`).join('')}</ul>${selNotesLines.length > 3 ? `<button type="button" class="client-notes-toggle" data-client-notes-toggle="1" aria-expanded="${notesExpanded ? 'true' : 'false'}">${notesExpanded ? '收起' : `展开全部（共 ${selNotesLines.length} 条）`}</button>` : ''}</div>`
      : '';
    const selectedBar = `<div class="client-selected-bar" data-selected-platform="${selected.id}" data-selected-channel="${clientUpdateChannel()}"><div class="client-selected-info"><div class="client-selected-head"><span class="client-selected-ic">${clientPlatformIcon(selected.id)}</span><strong>${clientEscape(selected.name)}</strong><small class="client-platform-format">${clientEscape(selected.format)}</small><span class="client-app-version">${clientEscape(selectedVersionText)}</span><span class="client-update-channel-badge${clientUpdateChannel() === 'beta' ? ' is-beta' : ''}">${clientUpdateChannel() === 'beta' ? '测试版' : '正式版'}</span></div>${selPills}<div class="client-app-meta">${selMetaHtml}</div></div><div class="client-app-actions">${selActions.join('')}</div>${notesHtml}</div>`;
    const harmonyGuide = selected.id === 'harmony' && clientStore().clientHarmonyGuideOpen === true
      ? `<div class="client-harmony-guide" data-harmony-guide="1" role="region" aria-label="鸿蒙安装指引"><div class="client-harmony-guide-body"><strong>鸿蒙免审核安装指引</strong><ol class="client-harmony-guide-steps"><li><b>纯血鸿蒙 5.0+（推荐 · 永久有效）</b>：用自带华为浏览器打开本站，点右下角菜单「添加至桌面」，生成独立桌面图标即点即用；桌面模式下可点顶栏右上角刷新按钮更新页面。</li><li><b>鸿蒙 4.x / 卓易通</b>：鸿蒙 4.x 点上方下载 APK 直接安装；纯血鸿蒙可将 APK 移入「文件管理 → 我的手机 → ShareData/ShareFile」由卓易通打开安装。</li>${!selMeta.compatApk && Boolean(selMeta.url) ? '<li><b>开发者侧载 HAP</b>：纯血鸿蒙不支持手机直点安装 HAP，可下载到电脑用 HAP Installer 或 hdc install 签名安装。</li>' : ''}</ol></div><div class="client-harmony-guide-actions">${clientActionButton('copy-site-url', '复制本站地址', { platform: 'harmony' }, false)}</div></div>`
      : '';
    const iosGuide = selected.id === 'ios' && clientStore().clientIosGuideOpen === true
      ? `<div class="client-harmony-guide" data-ios-guide="1" role="region" aria-label="iOS 安装指引"><div class="client-harmony-guide-body"><strong>iOS / iPadOS 免签名安装指引</strong><ol class="client-harmony-guide-steps"><li><b>Safari 添加到主屏幕（推荐 · 永久不过期）</b>：用自带 Safari 浏览器打开本站，点底部或右上角「分享」按钮，选择「添加到主屏幕」，即可生成全屏独立桌面应用。</li><li><b>应用内打开与桌面刷新</b>：若在微信等应用内打开，点右侧「复制本站地址」去 Safari 粘贴；添加到主屏幕后点顶栏右上角刷新图标即可更新页面。</li>${Boolean(selMeta.url) ? '<li><b>开发者侧载 IPA</b>：下载 IPA 后可通过 AltStore / SideStore 或电脑签名工具安装（个人证书需定期续签）。</li>' : ''}</ol></div><div class="client-harmony-guide-actions">${clientActionButton('copy-site-url', '复制本站地址', { platform: 'ios' }, false)}</div></div>`
      : '';

    const windowsGuide = selected.id === 'windows' && !selMeta.url && clientStore().clientWindowsGuideOpen === true
      ? '<div class="client-harmony-guide" data-windows-guide="1" role="region" aria-label="Windows 安装指引"><div class="client-harmony-guide-body"><strong>Windows 桌面安装（无需安装包）</strong><ol class="client-harmony-guide-steps"><li><b>Edge / Chrome 一键安装到桌面（推荐）</b>：用 Edge 或 Chrome 打开本站，点地址栏右侧的「安装应用」图标（或右上角菜单「应用 → 将此站点作为应用安装」），即可生成带高清星轨图标的独立桌面窗口并固定到任务栏。</li><li><b>即开即用</b>：电脑只需开启并登录 Tailscale 组网即可直接使用全部云端工作台功能；独立窗口右上角自带刷新按钮。</li></ol></div><div class="client-harmony-guide-actions">' + clientActionButton('copy-site-url', '复制本站地址', { platform: 'windows' }, false) + '</div></div>'
      : '';

    return `<div class="client-download-groups">${groupsHtml}</div>${selectedBar}${harmonyGuide}${iosGuide}${windowsGuide}`;
  }

  function renderClientConfigForm() {
    const config = clientConfigFrom(clientStore().clientConfig || defaultClientConfig);
    const errors = clientStore().clientAppsErrors || {};
    const options = [['github_mirror', '服务端镜像加速'], ['github_redirect', 'GitHub 重定向'], ['local', '仅本地']]
      .map(([value, label]) => `<option value="${value}"${config.mirror_mode === value ? ' selected' : ''}>${label}</option>`).join('');
    return `<details id="clientSyncFold" class="setting-fold client-sync-fold"${clientStore().clientAppsFoldOpen ? ' open' : ''}><summary>下载源与镜像（高级）</summary><div class="setting-fold-body"><form class="client-apps-form" data-client-config-form>
      <label class="client-apps-field is-wide"><span>GitHub 仓库</span><input class="soft-input mono" name="github_repo" value="${clientEscape(config.github_repo)}" placeholder="输入仓库（owner/repo）" pattern="[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+" autocomplete="off" /></label>
      <label class="client-apps-field"><span>镜像模式</span><select class="soft-input" name="mirror_mode">${options}</select></label>
      <label class="client-apps-check"><input type="checkbox" name="auto_sync_assets"${config.auto_sync_assets ? ' checked' : ''} /><span>检查更新时自动下载安装包</span></label>
      <label class="client-apps-field is-wide"><span>iOS TestFlight 地址</span><input class="soft-input mono" type="url" name="ios_testflight_url" value="${clientEscape(config.ios_testflight_url)}" placeholder="输入 iOS 下载链接" autocomplete="off" /></label>
      <label class="client-apps-field is-wide"><span>鸿蒙商店地址</span><input class="soft-input mono" type="url" name="harmony_store_url" value="${clientEscape(config.harmony_store_url)}" placeholder="输入鸿蒙下载链接" autocomplete="off" /></label>
      <div class="client-apps-form-actions"><button type="submit" class="soft-btn is-accent">保存配置</button><button type="button" class="soft-btn" data-client-action="sync-github">立即检查更新</button></div>
      ${errors.config ? `<p class="client-apps-error is-wide" role="status">配置加载失败：${clientEscape(errors.config)}</p>` : ''}
    </form></div></details>`;
  }

  function renderClientAppsBody() {
    const store = clientStore();
    const errors = store.clientAppsErrors || {};
    return `${renderNativeEnvironment()}${renderClientChannelPicker()}${errors.releases ? `<div class="client-apps-error" role="status">版本加载失败：${clientEscape(errors.releases)}</div>` : ''}${renderClientGrid()}${renderClientConfigForm()}`;
  }

  function renderClientAppsPanel() {
    return `<section id="clientAppsSection" class="setting-card client-apps-card"><div class="setting-card-head client-apps-head"><div class="client-apps-heading"><h4>多端客户端</h4></div><div class="setting-card-actions">${clientActionButton('refresh', '刷新版本', {}, false)}</div></div><div id="clientAppsBody">${renderClientAppsBody()}</div></section>`;
  }

  // 保留折叠状态，只更新卡片正文，避免整页闪烁或丢失设置导航。
  function refreshClientAppsBody() {
    const body = clientQuery('#clientAppsBody');
    if (!body) return;
    // 局部重绘会压缩滚动容器并丢失焦点，先保存真实滚动位置与语义焦点。
    const scroller = body.closest('#settingsPane') || body.closest('#sheetBody');
    const prevScrollTop = scroller ? scroller.scrollTop : 0;
    const focus = clientCaptureFocus(body);
    const fold = clientQuery('.client-sync-fold', body);
    const open = fold ? fold.open : false;
    const oldForm = clientQuery('form[data-client-config-form]', body);
    // 重绘前判断表单是否有未保存改动：脏则重绘后回填，避免吞掉用户输入。
    const dirty = Boolean(oldForm && typeof isSettingsFormDirty === 'function' && isSettingsFormDirty(oldForm));
    const draft = dirty ? {
      github_repo: String(oldForm.elements.github_repo ? oldForm.elements.github_repo.value : ''),
      mirror_mode: String(oldForm.elements.mirror_mode ? oldForm.elements.mirror_mode.value : 'github_mirror'),
      auto_sync_assets: Boolean(oldForm.elements.auto_sync_assets && oldForm.elements.auto_sync_assets.checked),
      ios_testflight_url: String(oldForm.elements.ios_testflight_url ? oldForm.elements.ios_testflight_url.value : ''),
      harmony_store_url: String(oldForm.elements.harmony_store_url ? oldForm.elements.harmony_store_url.value : '')
    } : null;
    body.innerHTML = renderClientAppsBody();
    const nextFold = clientQuery('.client-sync-fold', body);
    if (nextFold) nextFold.open = open;
    // 重绘后先登记新表单基线，再回填草稿，避免草稿被误判为基线。
    if (typeof captureSettingsBaselines === 'function') captureSettingsBaselines(body, { force: true });
    if (draft) {
      const nextForm = clientQuery('form[data-client-config-form]', body);
      if (nextForm) {
        if (nextForm.elements.github_repo) nextForm.elements.github_repo.value = draft.github_repo;
        if (nextForm.elements.mirror_mode) nextForm.elements.mirror_mode.value = draft.mirror_mode;
        if (nextForm.elements.auto_sync_assets) nextForm.elements.auto_sync_assets.checked = draft.auto_sync_assets;
        if (nextForm.elements.ios_testflight_url) nextForm.elements.ios_testflight_url.value = draft.ios_testflight_url;
        if (nextForm.elements.harmony_store_url) nextForm.elements.harmony_store_url.value = draft.harmony_store_url;
      }
    }
    if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
    // 客户端卡片重绘后重新发现分段滑块，避免新增平台胶囊丢失共享滑块。
    window.TailMotion?.syncSliders?.(true);
    // 所有折叠、草稿与保存栏同步完成后再恢复，避免高度变化再次触发跳顶。
    if (scroller) scroller.scrollTop = prevScrollTop;
    clientRestoreFocus(body, focus);
    if (scroller) scroller.scrollTop = prevScrollTop;
  }

  function setClientButtonBusy(button, busy, label) {
    if (!button) return;
    if (busy && !button.dataset.clientOriginalLabel) {
      button.dataset.clientOriginalLabel = button.textContent.trim();
      button.dataset.clientOriginalDisabled = button.disabled ? 'true' : 'false';
    }
    button.disabled = busy || (busy === false && button.dataset.clientOriginalDisabled === 'true');
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
    const text = button.querySelector('[data-client-button-label]');
    if (text) text.textContent = busy ? (label || '处理中…') : (button.dataset.clientOriginalLabel || button.textContent.trim());
  }

  async function saveClientConfig(form, opts = {}) {
    const button = form.querySelector('[type="submit"]');
    const fields = form.elements;
    const payload = {
      github_repo: String(fields.github_repo ? fields.github_repo.value : '').trim(),
      mirror_mode: String(fields.mirror_mode ? fields.mirror_mode.value : 'github_mirror'),
      auto_sync_assets: Boolean(fields.auto_sync_assets && fields.auto_sync_assets.checked),
      ios_testflight_url: String(fields.ios_testflight_url ? fields.ios_testflight_url.value : '').trim(),
      harmony_store_url: String(fields.harmony_store_url ? fields.harmony_store_url.value : '').trim()
    };
    setClientButtonBusy(button, true, '保存中…');
    try {
      const result = await clientFetch('/api/client/config', { method: 'POST', body: JSON.stringify(payload) });
      clientStore().clientConfig = clientConfigFrom(result);
      clientToast('配置已保存');
      // 保存成功即刷新基线，未保存拦截不会把刚保存的值再次判脏。
      if (typeof resetSettingsFormBaseline === 'function') resetSettingsFormBaseline(form);
      if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('配置已保存');
      if (!opts.skipReload) await loadClientAppsData(true);
      return true;
    } catch (error) {
      window.TailMotion?.shake?.(form);
      clientToast(`保存配置失败：${clientErrorMessage(error, '请检查配置')}`);
      return false;
    } finally {
      setClientButtonBusy(button, false);
    }
  }

  async function syncGithubRelease(form) {
    const button = clientQuery('[data-client-action="sync-github"]', form);
    const field = form.elements.github_repo;
    const repo = String(field ? field.value : '').trim();
    if (!repo) {
      window.TailMotion?.shake?.(form);
      clientToast('请先填写 GitHub 仓库，格式为 owner/repo');
      if (field && typeof field.focus === 'function') field.focus();
      return;
    }
    setClientButtonBusy(button, true, '同步中…');
    try {
      const result = await clientFetch('/api/client/sync-github', { method: 'POST', body: JSON.stringify({ github_repo: repo }) });
      const store = clientStore();
      if (result && result.github_repo) store.clientConfig = clientConfigFrom({ ...store.clientConfig, github_repo: result.github_repo });
      if (result && result.manifest) store.clientReleases = normalizeClientReleases(result.manifest);
      clientToast(`同步完成，更新 ${Number(result && result.synced_assets) || 0} 个安装包`);
      await loadClientAppsData(true);
    } catch (error) {
      window.TailMotion?.shake?.(form);
      clientToast(`同步 GitHub 失败：${clientErrorMessage(error, '请稍后重试')}`);
    } finally {
      setClientButtonBusy(button, false);
    }
  }

  async function handleClientAction(button) {
    const action = String(button.dataset.clientAction || '');
    if (button.disabled) return;
    if (action === 'refresh') {
      window.TailMotion?.spinIcon?.(button, 'once');
      setClientButtonBusy(button, true, '刷新中…');
      try { await loadClientAppsData(true); } finally { setClientButtonBusy(button, false); }
      return;
    }
    if (action === 'select-channel') {
      const channel = setClientUpdateChannel(button.dataset.clientChannel);
      const store = clientStore();
      store.clientReleases = (store.clientReleasesByChannel && store.clientReleasesByChannel[channel]) || store.clientReleases;
      refreshClientAppsBody();
      return;
    }
    if (action === 'download') {
      await openClientUrl(button.dataset.clientUrl);
      return;
    }
    if (action === 'copy-url') {
      await copyClientUrl(button.dataset.clientUrl, button);
      return;
    }
    if (action === 'pwa-guide') {
      const plat = button.dataset.clientPlatform === 'windows' ? 'windows' : button.dataset.clientPlatform === 'ios' ? 'ios' : 'harmony';
      const guideKey = plat === 'windows' ? 'clientWindowsGuideOpen' : plat === 'ios' ? 'clientIosGuideOpen' : 'clientHarmonyGuideOpen';
      clientStore()[guideKey] = clientStore()[guideKey] !== true;
      refreshClientAppsBody();
      return;
    }
    if (action === 'copy-site-url') {
      const url = typeof window !== 'undefined' && window.location ? window.location.origin + '/' : '';
      let copied = false;
      try {
        if (typeof copyTextSafe === 'function') copied = await copyTextSafe(url);
      } catch (_) {}
      if (!copied) {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(url);
            copied = true;
          }
        } catch (_) {}
      }
      const copiedMessage = button.dataset.clientPlatform === 'windows'
        ? '本站地址已复制，可在 Edge 或 Chrome 打开并安装到桌面'
        : button.dataset.clientPlatform === 'ios'
          ? '本站地址已复制，可在 Safari 打开并添加到主屏幕'
          : '本站地址已复制，可在华为浏览器打开并添加至桌面';
      if (copied) window.TailMotion?.markCopySuccess?.(button);
      clientToast(copied ? copiedMessage : '复制失败，请手动复制浏览器地址栏链接');
      return;
    }
    // 平台方卡：首次点击切换选中并重绘，再次点击已选中项直接触发主下载。
    if (action === 'select-platform') {
      const platformId = String(button.dataset.clientPlatform || '');
      if (!releasePlatformIds.includes(platformId)) return;
      const wasSelected = currentSelectedPlatform() === platformId;
      const store = clientStore();
      store.clientSelectedPlatform = platformId;
      if (!store.uiPrefs || typeof store.uiPrefs !== 'object') store.uiPrefs = {};
      store.uiPrefs.client_selected_platform = platformId;
      try { localStorage.setItem(CLIENT_SELECTED_PLATFORM_KEY, platformId); } catch (_) {}
      if (typeof saveUiPrefs === 'function') saveUiPrefs({ client_selected_platform: platformId });
      if (!wasSelected) {
        refreshClientAppsBody();
        return;
      }
      const platform = clientPlatforms.find(item => item.id === platformId) || { id: platformId, name: platformId };
      const meta = releaseMeta(releaseEntry(platformId), platformId);
      const storeUrl = safeClientUrl(releaseEntry(platformId).store_url);
      if (meta.url) {
        await openClientUrl(meta.url);
      } else if (platformId === 'windows' && !meta.url) {
        // Windows 无安装包时展开桌面直达指引，不再提示等待同步。
        clientStore().clientWindowsGuideOpen = true;
        refreshClientAppsBody();
      } else if (['ios', 'harmony'].includes(platformId) && !storeUrl) {
        // iOS 与鸿蒙无安装包时展开原地指引，不再提示等待同步。
        clientStore()[platformId === 'ios' ? 'clientIosGuideOpen' : 'clientHarmonyGuideOpen'] = true;
        refreshClientAppsBody();
      } else if (['ios', 'harmony'].includes(platformId) && storeUrl) {
        await openClientUrl(storeUrl);
      } else {
        clientToast(`${platform.name} 安装包待同步`);
      }
      return;
    }
    // 安装包胶囊：只改当前平台的选中产物，重绘后下载与元信息随之联动。
    if (action === 'select-artifact') {
      const platformId = String(button.dataset.clientPlatform || '');
      const filename = String(button.dataset.clientArtifact || '');
      if (!releasePlatformIds.includes(platformId) || !filename) return;
      const selection = clientArtifactSelection(platformId);
      if (!selection.artifacts.some(item => String(item.filename || '') === filename)) return;
      // 已选中的胶囊无需重建 DOM，避免无意义重绘造成滚动与焦点抖动。
      if (String(selection.selected?.filename || '') === filename) return;
      const store = clientStore();
      if (!store.clientSelectedArtifact || typeof store.clientSelectedArtifact !== 'object') store.clientSelectedArtifact = {};
      store.clientSelectedArtifact[`${platformId}:${clientUpdateChannel()}`] = filename;
      refreshClientAppsBody();
      return;
    }
    if (action === 'check-shell') {
      setClientButtonBusy(button, true, '检查中…');
      try { await checkNativeShellUpdate(false); } finally { setClientButtonBusy(button, false); }
      return;
    }
    if (action === 'update-details') {
      openClientUpdateModal(currentClientUpdate());
      return;
    }
    if (action === 'install-shell') {
      setClientButtonBusy(button, true, '安装中…');
      try { await installNativeShellUpdate(); } finally { setClientButtonBusy(button, false); }
      return;
    }
    if (action === 'manual-download') {
      const update = currentClientUpdate();
      if (!update) return clientToast('当前没有可下载的更新');
      const shell = getNativeShell();
      const destination = update.url || update.store_url || releaseDownload(releaseEntry(shell.platform));
      await openClientUrl(destination);
      return;
    }
    if (action === 'switch-server') {
      try {
        const shell = getNativeShell();
        if (shell.active && shell.capabilities.serverSwitcher && typeof window !== 'undefined' && typeof window.TailAINative.openServerPicker === 'function') {
          await window.TailAINative.openServerPicker();
        } else clientToast('当前客户端不支持切换服务器');
      } catch (error) {
        clientToast(`切换服务器失败：${clientErrorMessage(error, '请稍后重试')}`);
      }
      return;
    }
    if (action === 'bridge-toggle') {
      setClientButtonBusy(button, true, '处理中…');
      try { await togglePcBridge(); } finally { setClientButtonBusy(button, false); }
      return;
    }
    if (action === 'sync-github') {
      window.TailMotion?.spinIcon?.(button, 'once');
      const form = button.closest('[data-client-config-form]');
      if (form) await syncGithubRelease(form);
    }
  }

  // 原地切换更新说明折叠态，并记录当前平台选择避免局部重绘后闪烁。
  function toggleClientReleaseNotes(button) {
    const bar = button && button.closest ? button.closest('.client-selected-bar') : null;
    const notes = button && button.closest ? button.closest('.client-release-notes-full') : null;
    if (!notes) return;
    const platform = String(bar?.dataset?.selectedPlatform || '');
    const expanded = button.getAttribute('aria-expanded') !== 'true';
    const items = Array.from(notes.querySelectorAll('li'));
    items.forEach((item, index) => { if (index >= 3) item.hidden = !expanded; });
    button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    button.textContent = expanded ? '收起' : `展开全部（共 ${items.length} 条）`;
    const store = clientStore();
    if (!store.clientNotesExpandedPlatforms || typeof store.clientNotesExpandedPlatforms !== 'object') store.clientNotesExpandedPlatforms = {};
    if (platform) store.clientNotesExpandedPlatforms[platform] = expanded;
  }

  // 事件委托只绑定一次，局部刷新和重复初始化不会叠加监听器。
  function bindClientAppsEvents() {
    const root = clientQuery('#sheetBody');
    if (!root || root.dataset.clientAppsEventsBound === 'true') return;
    root.dataset.clientAppsEventsBound = 'true';
    root.addEventListener('click', event => {
      const notesToggle = event.target && event.target.closest ? event.target.closest('[data-client-notes-toggle]') : null;
      if (notesToggle && root.contains(notesToggle) && notesToggle.closest('#clientAppsSection')) {
        event.preventDefault();
        toggleClientReleaseNotes(notesToggle);
        return;
      }
      const target = event.target && event.target.closest ? event.target.closest('[data-client-action]') : null;
      if (!target || !root.contains(target) || !target.closest('#clientAppsSection, #workbenchConnectionCard')) return;
      event.preventDefault();
      void handleClientAction(target);
    });
    root.addEventListener('invalid', event => {
      const form = event.target && event.target.closest ? event.target.closest('[data-client-config-form]') : null;
      if (!form || !root.contains(form) || !form.closest('#clientAppsSection')) return;
      window.TailMotion?.shake?.(form);
    }, true);
    root.addEventListener('submit', event => {
      const form = event.target && event.target.closest ? event.target.closest('[data-client-config-form]') : null;
      if (!form || !root.contains(form) || !form.closest('#clientAppsSection')) return;
      event.preventDefault();
      void saveClientConfig(form);
    });
    root.addEventListener('toggle', event => {
      const fold = event.target && event.target.classList ? event.target : null;
      if (fold && fold.classList.contains('client-sync-fold')) clientStore().clientAppsFoldOpen = fold.open;
    }, true);
  }

  // 弹窗全部使用 createElement/textContent，更新说明与版本号绝不注入 HTML。
  function clientUpdateModalNode(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function clientUpdateDownloadUrl(update, shell, arch) {
    const entry = shell && shell.active ? releaseEntry(shell.platform, update.channel) : {};
    const list = sortClientArtifacts(clientArtifactList(entry), arch || (shell && shell.arch));
    const matching = list.find(item => !update.version || !item.version || String(item.version).replace(/^v/i, '') === String(update.version).replace(/^v/i, ''));
    const artifact = matching || list[0] || update.artifact || {};
    const url = firstSafeClientUrl(clientArtifactUrl(artifact, entry, shell && shell.platform), update.url, update.store_url);
    return { url, artifact, entry };
  }

  async function downloadClientUpdate(update, shell, button) {
    const arch = await detectClientArch();
    const picked = clientUpdateDownloadUrl(update, shell, arch);
    if (!picked.url) return clientToast('暂无可下载的安装包，请稍后重试');
    setClientButtonBusy(button, true, '准备下载…');
    try {
      if (shell.active) {
        await openClientUrl(picked.url);
      } else if (typeof document !== 'undefined') {
        const link = document.createElement('a');
        link.href = picked.url;
        link.download = String(picked.artifact.filename || '');
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
      } else {
        await openClientUrl(picked.url);
      }
      clientToast('已开始下载，请按提示完成安装');
    } catch (error) {
      clientToast(`下载失败：${clientErrorMessage(error, '请稍后重试')}`);
    } finally {
      setClientButtonBusy(button, false);
    }
  }

  function closeClientUpdateModal(force) {
    const modal = clientQuery('#clientUpdateModal');
    if (!modal) return;
    if (force !== true && modal.dataset.forceUpdate === 'true') return;
    const previous = modal.__previousFocus;
    modal.remove();
    document.documentElement.classList.remove('client-update-modal-open');
    clientFocusWithoutScroll(previous);
  }

  async function copyClientUpdateNotes(update, button) {
    const text = clientUpdateNotesText(update);
    if (!text) return clientToast('此版本暂无更新说明');
    let copied = false;
    try { if (typeof copyTextSafe === 'function') copied = await copyTextSafe(text); } catch (_) {}
    if (!copied) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch (_) {}
    }
    if (copied && button) window.TailMotion?.markCopySuccess?.(button);
    clientToast(copied ? '更新说明已复制' : '复制失败，请检查剪贴板权限');
  }

  function openClientUpdateModal(update) {
    if (typeof document === 'undefined' || !document.body) return;
    const item = update && typeof update === 'object' ? update : currentClientUpdate();
    if (!item || item.has_update !== true) return clientToast('当前没有可查看的客户端更新');
    closeClientUpdateModal(true);
    const shell = getNativeShell();
    const force = item.force_update === true;
    const channel = normalizeClientChannel(item.channel);
    const overlay = clientUpdateModalNode('div', 'client-update-modal-overlay');
    overlay.id = 'clientUpdateModal';
    overlay.dataset.forceUpdate = force ? 'true' : 'false';
    overlay.setAttribute('role', 'presentation');
    const dialog = clientUpdateModalNode('section', 'client-update-modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'clientUpdateModalTitle');
    dialog.tabIndex = -1;

    const header = clientUpdateModalNode('header', 'client-update-modal-head');
    const heading = clientUpdateModalNode('div', 'client-update-modal-heading');
    const eyebrow = clientUpdateModalNode('div', 'client-update-modal-eyebrow');
    eyebrow.append(clientUpdateModalNode('span', `client-update-channel-badge${channel === 'beta' ? ' is-beta' : ''}`, channel === 'beta' ? '测试版' : '正式版'));
    eyebrow.append(clientUpdateModalNode('span', '', force ? '强制更新' : '应用更新'));
    const title = clientUpdateModalNode('h2', '', 'CrewDeck 客户端');
    title.id = 'clientUpdateModalTitle';
    heading.append(eyebrow, title);
    header.append(heading);
    if (!force) {
      const close = clientUpdateModalNode('button', 'client-update-modal-close', '×');
      close.type = 'button';
      close.setAttribute('aria-label', '关闭更新详情');
      close.addEventListener('click', () => closeClientUpdateModal());
      header.append(close);
    }

    const body = clientUpdateModalNode('div', 'client-update-modal-body');
    const versionRow = clientUpdateModalNode('div', 'client-update-version-row');
    const current = clientUpdateModalNode('span', 'client-update-version-pill', formatClientVersion(shell.version || item.current_version || '未知'));
    const arrow = clientUpdateModalNode('span', 'client-update-version-arrow', '→');
    arrow.setAttribute('aria-hidden', 'true');
    const target = clientUpdateModalNode('span', 'client-update-version-pill is-target', formatClientVersion(item.version));
    versionRow.append(current, arrow, target);
    const facts = clientUpdateModalNode('div', 'client-update-facts');
    facts.append(clientUpdateModalNode('span', '', `发布时间：${formatClientPubDate(item.pub_date)}`),
      clientUpdateModalNode('span', '', `包大小：${formatClientSize(item.size || (item.artifact && item.artifact.size))}`));
    const notesHead = clientUpdateModalNode('div', 'client-update-notes-head');
    notesHead.append(clientUpdateModalNode('h3', '', '更新说明'));
    const copy = clientUpdateModalNode('button', 'soft-btn is-sm client-update-copy', '复制说明');
    copy.type = 'button';
    copy.addEventListener('click', () => void copyClientUpdateNotes(item, copy));
    notesHead.append(copy);
    const notes = clientUpdateModalNode('div', 'client-update-notes-list');
    notes.tabIndex = 0;
    notes.setAttribute('aria-label', '更新说明');
    const lines = clientNotesLines(item);
    if (lines.length) {
      const list = clientUpdateModalNode('ul');
      for (const line of lines) {
        const li = clientUpdateModalNode('li');
        li.append(clientUpdateModalNode('span', 'client-update-note-dot'));
        li.append(clientUpdateModalNode('span', 'client-update-note-text', line));
        list.append(li);
      }
      notes.append(list);
    } else {
      notes.append(clientUpdateModalNode('p', 'client-update-notes-empty', '此版本暂无更新说明'));
    }
    body.append(versionRow, facts, notesHead, notes);
    if (force) body.append(clientUpdateModalNode('p', 'client-update-force-note', '此版本必须更新后才能继续使用。更新过程中请勿关闭应用。'));

    const footer = clientUpdateModalNode('footer', 'client-update-modal-foot');
    const secondary = clientUpdateModalNode('div', 'client-update-modal-secondary');
    const later = clientUpdateModalNode('button', 'soft-btn', '稍后提醒');
    later.type = 'button';
    later.id = 'clientUpdateLaterBtn';
    later.hidden = force;
    later.addEventListener('click', () => closeClientUpdateModal());
    const skip = clientUpdateModalNode('button', 'soft-btn', '跳过此版');
    skip.type = 'button';
    skip.id = 'clientUpdateSkipBtn';
    skip.hidden = force;
    skip.addEventListener('click', () => {
      if (force || item.force_update === true) return;
      rememberDismissedClientVersion(item.version, item);
      closeClientUpdateModal();
      refreshClientUpdateIndicators();
    });
    secondary.append(later, skip);
    const install = clientUpdateModalNode('button', 'soft-btn is-accent client-update-primary',
      shell.active && shell.capabilities.updater ? '立即更新' : '立即下载');
    install.type = 'button';
    install.id = 'clientUpdateModalInstallBtn';
    install.addEventListener('click', async () => {
      if (shell.active && (shell.capabilities.updater || shell.platform === 'android') && window.TailAINative.installShellUpdate) {
        setClientButtonBusy(install, true, '正在启动…');
        try { await installNativeShellUpdate(); } finally { setClientButtonBusy(install, false); }
      } else {
        await downloadClientUpdate(item, shell, install);
      }
    });
    footer.append(secondary, install);
    dialog.append(header, body, footer);
    overlay.append(dialog);
    overlay.__previousFocus = document.activeElement;
    overlay.addEventListener('click', event => { if (event.target === overlay) closeClientUpdateModal(); });
    overlay.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeClientUpdateModal();
      }
      if (event.key === 'Tab') {
        const focusable = [...dialog.querySelectorAll('button:not([hidden]), [tabindex="0"]')].filter(node => !node.disabled);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    document.body.append(overlay);
    document.documentElement.classList.add('client-update-modal-open');
    clientFocusWithoutScroll(dialog);
  }

  // 主横幅按钮只绑定一次，设置页仍使用既有事件委托。
  function bindClientUpdateBannerEvents() {
    const banner = clientQuery('#clientUpdateBanner');
    if (!banner || banner.dataset.clientUpdateBound === 'true') return;
    banner.dataset.clientUpdateBound = 'true';
    banner.addEventListener('click', event => {
      const button = event.target && event.target.closest ? event.target.closest('button') : null;
      if (!button || !banner.contains(button)) return;
      if (button.id === 'clientUpdateInstallBtn') void installNativeShellUpdate();
      if (button.id === 'clientUpdateManualBtn') {
        const update = currentClientUpdate();
        if (update) void openClientUrl(update.url || update.store_url);
      }
      if (button.id === 'clientUpdateDismissBtn') {
        const update = currentClientUpdate();
        if (!update || update.force_update === true) return;
        rememberDismissedClientVersion(update.version, update);
        refreshClientUpdateIndicators();
      }
      if (button.id === 'clientUpdateDetailsBtn') {
        // 主横幅查看详情直接定位到系统页多端客户端卡片，卡片内「更新详情」再打开更新弹窗。
        if (typeof openSettingsSheet === 'function') openSettingsSheet('system');
        else openClientUpdateModal(currentClientUpdate());
      }
    });
  }

  /* ==================== Hub 服务端新版本提醒（开源/自建部署） ==================== */
  const HUB_UPDATE_PREFS_KEY = 'crewdeck_hub_update_prefs_v1';
  const HUB_UPDATE_DEFAULT_REPO = '2094163043/CrewDeck';
  const HUB_UPDATE_START_DELAY = 4000;
  const HUB_UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
  const HUB_UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000;
  const HUB_UPDATE_STATUSES = ['update_available', 'up_to_date', 'disabled', 'offline', 'rate_limited', 'not_found', 'error'];
  const HUB_UPDATE_DEFAULT_COMMANDS = {
    script: 'bash scripts/upgrade.sh',
    git: 'git pull --ff-only && .venv/bin/pip install -r requirements.txt',
    docker: 'docker compose pull && docker compose up -d'
  };
  const hubUpdateInternalState = { data: null, loading: false, error: '', lastCheckedAt: 0 };
  const hubUpdateMonitor = { started: false, startedAt: 0, lastCheckAt: 0, timer: null, interval: null };

  function hubUpdateFormatVersion(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    return /^v/i.test(raw) ? raw : `v${raw}`;
  }

  // 仅允许 https://github.com/ 开头的 Release 地址，其余一律视为不安全。
  function hubUpdateSafeReleaseUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw || !/^https:\/\/github\.com\//i.test(raw)) return '';
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return '';
      return url.href;
    } catch (_) {
      return '';
    }
  }

  function hubUpdateSafeRepo(value) {
    const raw = String(value == null ? '' : value).trim();
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) ? raw : '';
  }

  function hubUpdateDefaultCommands(source) {
    const input = source && typeof source === 'object' ? source : {};
    const result = {};
    ['script', 'git', 'docker'].forEach(key => {
      const raw = input[key];
      const text = typeof raw === 'string' ? raw.trim() : '';
      result[key] = text || HUB_UPDATE_DEFAULT_COMMANDS[key];
    });
    return result;
  }

  // 归一化后端响应：远端文案只作为纯文本保存，URL 经过白名单校验。
  function hubUpdateNormalize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const enabled = source.enabled !== false;
    const latest = String(source.latest_version == null ? '' : source.latest_version).trim();
    const current = String(source.current_version == null ? '' : source.current_version).trim();
    const rawStatus = String(source.status == null ? '' : source.status).trim();
    // 后端在禁用态收到 force=1 时仍返回真实检查结果，这里保留后端 status/has_update，不按 enabled 强行改写。
    const hasUpdate = source.has_update === true && Boolean(latest);
    const status = HUB_UPDATE_STATUSES.includes(rawStatus)
      ? rawStatus
      : (hasUpdate ? 'update_available' : (enabled ? 'error' : 'disabled'));
    const lines = Array.isArray(source.notes_lines)
      ? source.notes_lines.map(line => String(line == null ? '' : line).trim()).filter(Boolean)
      : String(source.notes == null ? '' : source.notes).split(/\r?\n/)
        .map(line => line.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);
    const notes = String(source.notes == null ? lines.join('\n') : source.notes);
    const deployMode = ['git', 'docker', 'archive'].includes(String(source.deploy_mode || '').trim())
      ? String(source.deploy_mode).trim() : 'archive';
    const checkedAt = Number(source.checked_at);
    return {
      ok: source.ok !== false,
      current_version: current,
      latest_version: latest,
      has_update: hasUpdate,
      status,
      error: String(source.error == null ? '' : source.error),
      github_repo: hubUpdateSafeRepo(source.github_repo) || HUB_UPDATE_DEFAULT_REPO,
      enabled,
      deploy_mode: deployMode,
      release_url: hubUpdateSafeReleaseUrl(source.release_url),
      release_name: String(source.release_name == null ? '' : source.release_name),
      published_at: String(source.published_at == null ? '' : source.published_at),
      notes,
      notes_lines: lines,
      checked_at: Number.isFinite(checkedAt) && checkedAt > 0 ? checkedAt : 0,
      cached: source.cached === true,
      upgrade_commands: hubUpdateDefaultCommands(source.upgrade_commands)
    };
  }

  function readHubUpdatePrefs() {
    const prefs = { dismissedVersion: '', snoozeUntil: 0 };
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return prefs;
      const raw = localStorage.getItem(HUB_UPDATE_PREFS_KEY);
      if (!raw) return prefs;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        prefs.dismissedVersion = String(parsed.dismissedVersion || '').trim();
        const until = Number(parsed.snoozeUntil);
        prefs.snoozeUntil = Number.isFinite(until) && until > 0 ? until : 0;
      }
    } catch (_) {}
    return prefs;
  }

  function writeHubUpdatePrefs(prefs) {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return;
      localStorage.setItem(HUB_UPDATE_PREFS_KEY, JSON.stringify({
        dismissedVersion: String(prefs && prefs.dismissedVersion || '').trim(),
        snoozeUntil: Number(prefs && prefs.snoozeUntil) > 0 ? Number(prefs.snoozeUntil) : 0
      }));
    } catch (_) {}
  }

  function getHubUpdateDismissedVersion() {
    return readHubUpdatePrefs().dismissedVersion;
  }

  function getHubUpdateSnoozeUntil() {
    return readHubUpdatePrefs().snoozeUntil;
  }

  function setHubUpdateDismissedVersion(version) {
    const prefs = readHubUpdatePrefs();
    prefs.dismissedVersion = String(version || '').trim();
    writeHubUpdatePrefs(prefs);
  }

  function dismissHubUpdateVersion(version) {
    const target = String(version || (hubUpdateInternalState.data && hubUpdateInternalState.data.latest_version) || '').trim();
    if (!target) return;
    setHubUpdateDismissedVersion(target);
    renderHubUpdateBanner();
    if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
  }

  function snoozeHubUpdate(hours) {
    const span = Number(hours) > 0 ? Number(hours) * 60 * 60 * 1000 : HUB_UPDATE_SNOOZE_MS;
    const prefs = readHubUpdatePrefs();
    prefs.snoozeUntil = Date.now() + span;
    writeHubUpdatePrefs(prefs);
    renderHubUpdateBanner();
    if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
  }

  function clearIgnoredHubVersion() {
    const prefs = readHubUpdatePrefs();
    prefs.dismissedVersion = '';
    writeHubUpdatePrefs(prefs);
    renderHubUpdateBanner();
    if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
  }

  function getHubUpdateState() {
    const prefs = readHubUpdatePrefs();
    return {
      data: hubUpdateInternalState.data,
      loading: hubUpdateInternalState.loading,
      error: hubUpdateInternalState.error,
      checkedAt: hubUpdateInternalState.lastCheckedAt,
      dismissedVersion: prefs.dismissedVersion,
      snoozeUntil: prefs.snoozeUntil
    };
  }

  // 展示条件：启用、确有新版、未忽略该版本、不在 24h 稍后窗口，且不叠加在客户端更新横幅上。
  function hubUpdateShouldShowBanner(data, now) {
    if (!data || typeof data !== 'object') return false;
    // 仅按后端 status 判断：禁用态未强制检查时后端返回 disabled，force=1 的真实结果照常处理。
    if (data.status === 'disabled' || data.status === 'offline') return false;
    if (data.has_update !== true) return false;
    const latest = String(data.latest_version || '').trim();
    if (!latest) return false;
    const prefs = readHubUpdatePrefs();
    if (prefs.dismissedVersion && prefs.dismissedVersion === latest) return false;
    const stamp = typeof now === 'number' ? now : Date.now();
    if (Number(prefs.snoozeUntil) > stamp) return false;
    const clientBanner = clientQuery('#clientUpdateBanner');
    if (clientBanner && clientBanner.hidden !== true) return false;
    return true;
  }

  function renderHubUpdateBanner() {
    const banner = clientQuery('#hubUpdateBanner');
    if (!banner) return false;
    const data = hubUpdateInternalState.data;
    const visible = hubUpdateShouldShowBanner(data);
    if (!visible) {
      banner.hidden = true;
      return false;
    }
    const latest = hubUpdateFormatVersion(data.latest_version);
    const current = hubUpdateFormatVersion(data.current_version) || '未知';
    const textEl = clientQuery('#hubUpdateText');
    if (textEl) textEl.textContent = `发现 Hub 新版本 ${latest}（当前 ${current}）`;
    const notesEl = clientQuery('#hubUpdateNotes');
    if (notesEl) {
      const lines = Array.isArray(data.notes_lines) ? data.notes_lines.filter(line => String(line || '').trim()) : [];
      const firstLine = lines[0] || String(data.notes || '').split(/\r?\n/).find(line => line.trim()) || '';
      const summary = String(firstLine).replace(/\s+/g, ' ').trim();
      notesEl.textContent = summary;
      notesEl.hidden = !summary;
      if (summary) notesEl.title = lines.length ? lines.join(' · ') : summary;
      else if (typeof notesEl.removeAttribute === 'function') notesEl.removeAttribute('title');
    }
    const link = clientQuery('#hubUpdateReleaseLink');
    if (link) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      const safeUrl = hubUpdateSafeReleaseUrl(data.release_url);
      if (safeUrl) {
        link.setAttribute('href', safeUrl);
        link.hidden = false;
        if (typeof link.removeAttribute === 'function') link.removeAttribute('aria-disabled');
      } else {
        if (typeof link.removeAttribute === 'function') link.removeAttribute('href');
        link.hidden = true;
        link.setAttribute('aria-disabled', 'true');
      }
    }
    banner.hidden = false;
    return true;
  }

  function openHubUpdateSettings() {
    const focusCard = () => {
      const card = clientQuery('#hubUpdateCard');
      if (!card) return;
      try {
        if (typeof scrollChildIntoContainer === 'function') scrollChildIntoContainer(null, card, { block: 'center' });
        else if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'center' });
      } catch (_) {}
      if (card.classList) {
        card.classList.add('is-v2-search-highlight');
        if (typeof setTimeout === 'function') {
          setTimeout(() => { try { card.classList.remove('is-v2-search-highlight'); } catch (_) {} }, 2600);
        }
      }
      try { if (typeof card.focus === 'function') card.focus({ preventScroll: true }); } catch (_) {}
    };
    try {
      if (typeof openSettingsV2Sheet === 'function') {
        openSettingsV2Sheet('security', { highlightAnchor: 'hub_update' });
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusCard);
        else if (typeof setTimeout === 'function') setTimeout(focusCard, 80);
      } else if (typeof openSettingsSheet === 'function') {
        openSettingsSheet('security', { highlightAnchor: 'hub_update' });
        if (typeof setTimeout === 'function') setTimeout(focusCard, 120);
      }
    } catch (_) {}
  }

  function bindHubUpdateBannerEvents() {
    const banner = clientQuery('#hubUpdateBanner');
    if (!banner) return;
    if (banner.dataset && banner.dataset.hubUpdateBound === 'true') return;
    if (banner.dataset) banner.dataset.hubUpdateBound = 'true';
    banner.addEventListener('click', event => {
      const target = event.target;
      const link = target && target.closest ? target.closest('#hubUpdateReleaseLink') : null;
      if (link && banner.contains && banner.contains(link)) {
        const href = typeof link.getAttribute === 'function' ? link.getAttribute('href') : '';
        if (!hubUpdateSafeReleaseUrl(href)) {
          event.preventDefault();
          return;
        }
        if (typeof link.setAttribute === 'function') {
          link.setAttribute('target', '_blank');
          link.setAttribute('rel', 'noopener noreferrer');
        }
        return;
      }
      const button = target && target.closest ? target.closest('button') : null;
      if (!button || !banner.contains || !banner.contains(button)) return;
      if (button.id === 'hubUpdateDetailsBtn') {
        openHubUpdateSettings();
      } else if (button.id === 'hubUpdateLaterBtn') {
        snoozeHubUpdate(24);
      } else if (button.id === 'hubUpdateDismissBtn') {
        dismissHubUpdateVersion();
      }
    });
    // 客户端更新横幅出现/消失时重新评估，避免顶部叠出双层横幅。
    try {
      if (typeof MutationObserver === 'function' && banner.dataset.hubUpdateClientWatch !== 'true') {
        const clientBanner = clientQuery('#clientUpdateBanner');
        if (clientBanner) {
          banner.dataset.hubUpdateClientWatch = 'true';
          const observer = new MutationObserver(() => renderHubUpdateBanner());
          observer.observe(clientBanner, { attributes: true, attributeFilter: ['hidden'] });
        }
      }
    } catch (_) {}
  }

  // 静默检查 Hub 服务端版本：自动检查失败不弹任何 toast，仅手动检查给轻提示。
  async function checkHubUpdate(force, options = {}) {
    const manual = options && options.manual === true;
    const useForce = force === true || manual;
    const startedAt = Date.now();
    hubUpdateMonitor.lastCheckAt = startedAt;
    hubUpdateInternalState.loading = true;
    try {
      const raw = await clientFetch(`/api/hub/update${useForce ? '?force=1' : ''}`, { cache: 'no-store' });
      const data = hubUpdateNormalize(raw && raw.data && typeof raw.data === 'object' ? raw.data : raw);
      hubUpdateInternalState.data = data;
      hubUpdateInternalState.error = '';
      hubUpdateInternalState.loading = false;
      hubUpdateInternalState.lastCheckedAt = startedAt;
      if (manual) {
        if (data.status === 'disabled') clientToast('Hub 服务端更新检查未启用');
        else if (data.has_update && data.latest_version) clientToast(`发现 Hub 新版本 ${hubUpdateFormatVersion(data.latest_version)}`);
        else if (data.status === 'up_to_date') clientToast('Hub 服务端已是最新版本');
        else if (data.status === 'offline') clientToast('暂时无法连接 GitHub，请稍后重试');
        else if (data.status === 'rate_limited') clientToast('GitHub 请求过于频繁，请稍后重试');
        else if (data.status === 'not_found') clientToast('未找到对应 GitHub 仓库或 Release');
        else if (data.error) clientToast(`检查更新失败：${data.error}`);
        else clientToast('已完成 Hub 服务端版本检查');
      }
      renderHubUpdateBanner();
      if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
      return data;
    } catch (error) {
      hubUpdateInternalState.loading = false;
      hubUpdateInternalState.lastCheckedAt = startedAt;
      hubUpdateInternalState.error = clientErrorMessage(error, '网络错误');
      if (!hubUpdateInternalState.data) {
        hubUpdateInternalState.data = hubUpdateNormalize({
          ok: true, status: 'offline', enabled: true, has_update: false, github_repo: HUB_UPDATE_DEFAULT_REPO
        });
      }
      if (manual) clientToast(`检查 Hub 更新失败：${hubUpdateInternalState.error}`);
      renderHubUpdateBanner();
      if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
      return hubUpdateInternalState.data;
    }
  }

  async function saveHubUpdateConfig(patch = {}) {
    const payload = {};
    if (typeof patch.enabled === 'boolean') payload.enabled = patch.enabled;
    if (patch.github_repo !== undefined && patch.github_repo !== null) {
      payload.github_repo = String(patch.github_repo).trim();
    }
    try {
      const result = await clientFetch('/api/hub/update/config', { method: 'PUT', body: JSON.stringify(payload) });
      const current = hubUpdateInternalState.data || hubUpdateNormalize({});
      let next = null;
      if (result && result.config && typeof result.config === 'object') {
        next = { ...current, ...result.config };
        if (next.github_repo == null) next.github_repo = payload.github_repo || current.github_repo;
      } else if (result && typeof result === 'object') {
        next = { ...current, ...result };
      } else if (payload.enabled !== undefined || payload.github_repo !== undefined) {
        next = { ...current, ...payload };
      }
      if (next) {
        // 保存配置后同步禁用/启用态：禁用时立即收敛为 disabled；重新启用时清掉陈旧的 disabled 状态。
        if (next.enabled === false) {
          next.status = 'disabled';
          next.has_update = false;
          next.error = '';
        } else if (next.status === 'disabled') {
          next.status = next.has_update === true && next.latest_version ? 'update_available' : 'up_to_date';
        }
        hubUpdateInternalState.data = hubUpdateNormalize(next);
      }
      hubUpdateInternalState.error = '';
      clientToast('Hub 更新设置已保存');
      renderHubUpdateBanner();
      if (typeof refreshHubUpdateCard === 'function') refreshHubUpdateCard();
      return hubUpdateInternalState.data;
    } catch (error) {
      const message = clientErrorMessage(error, '请稍后重试');
      clientToast(`保存 Hub 更新设置失败：${message}`);
      return null;
    }
  }

  // 登录进入工作台后延迟 4 秒静默检查；之后每 6 小时或切回前台且间隔已满再复检。
  function startHubUpdateMonitor() {
    if (hubUpdateMonitor.started) return;
    hubUpdateMonitor.started = true;
    hubUpdateMonitor.startedAt = Date.now();
    bindHubUpdateBannerEvents();
    try {
      if (typeof document !== 'undefined' && document && document.documentElement
        && document.documentElement.dataset && !document.documentElement.dataset.hubUpdateVisibilityBound) {
        document.documentElement.dataset.hubUpdateVisibilityBound = 'true';
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState !== 'visible') return;
          const last = hubUpdateMonitor.lastCheckAt || hubUpdateMonitor.startedAt || 0;
          if (Date.now() - last >= HUB_UPDATE_CHECK_INTERVAL) void checkHubUpdate(false, { manual: false });
        });
      }
    } catch (_) {}
    if (typeof setTimeout === 'function') {
      hubUpdateMonitor.timer = setTimeout(() => {
        hubUpdateMonitor.timer = null;
        void checkHubUpdate(false, { manual: false });
      }, HUB_UPDATE_START_DELAY);
    }
    if (typeof setInterval === 'function') {
      hubUpdateMonitor.interval = setInterval(() => {
        void checkHubUpdate(false, { manual: false });
      }, HUB_UPDATE_CHECK_INTERVAL);
    }
  }

  function mountHubUpdateExports() {
    try {
      if (typeof window === 'undefined' || !window) return;
      const previous = window.__crewdeckHubUpdate && typeof window.__crewdeckHubUpdate === 'object'
        ? window.__crewdeckHubUpdate : {};
      window.__crewdeckHubUpdate = Object.assign(previous, {
        getHubUpdateState,
        checkHubUpdate,
        renderHubUpdateBanner,
        saveHubUpdateConfig,
        clearIgnoredHubVersion,
        dismissHubUpdateVersion,
        snoozeHubUpdate,
        hubUpdateShouldShowBanner,
        hubUpdateSafeReleaseUrl,
        hubUpdateNormalize,
        hubUpdateFormatVersion,
        startHubUpdateMonitor,
        openHubUpdateSettings,
        bindHubUpdateBannerEvents,
        getHubUpdateDismissedVersion,
        getHubUpdateSnoozeUntil
      });
    } catch (_) {}
  }

  mountHubUpdateExports();

  // 原生桌面壳标记：检测到 window.TailAINative 时在根节点标记桌面外壳身份，供四端差异化样式识别。
  function syncNativeDesktopAttrs() {
    try {
      if (typeof document === 'undefined' || !document.documentElement) return;
      if (typeof window === 'undefined' || !window || !window.TailAINative) return;
      document.documentElement.classList.add('is-native-desktop');
      document.documentElement.setAttribute('data-client-shell', 'desktop');
    } catch (_) {}
  }

  // 原生壳身份变化才执行首次检查；重复 native-ready 不重复请求。
  async function activateNativeShell(forceCheck) {
    syncNativeDesktopAttrs();
    const shell = getNativeShell();
    const store = clientStore();
    if (!shell.active || !shell.platform || !shell.version) {
      refreshClientUpdateIndicators();
      return;
    }
    const identity = `${shell.platform}:${shell.version}:${shell.arch}`;
    if (store.clientShellInitializedFor === identity && !forceCheck) return;
    store.clientShellInitializedFor = identity;
    try {
      const theme = typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset
        ? (document.documentElement.dataset.theme || 'light') : 'light';
      syncThemeToNativeShell(theme);
    } catch (_) {}
    store.clientShellStartupCheck = true;
    await requestShellUpdate(true);
    store.clientShellStartupCheck = false;
    if (shell.capabilities.pcBridge && typeof window !== 'undefined' && typeof window.TailAINative.pcBridgeStatus === 'function') {
      void loadPcBridgeStatus();
    }
    if (clientQuery('#clientAppsSection')) void loadClientAppsData(false);
  }

  // 初始化只同步主题、注册回调和检查更新，不修改现有页面结构。
  async function initNativeClientBridge() {
    syncNativeDesktopAttrs();
    registerNativeCallbacks();
    bindClientAppsEvents();
    bindClientUpdateBannerEvents();
    if (typeof document !== 'undefined' && document && !document.documentElement.dataset.clientUpdateVisibilityBound) {
      document.documentElement.dataset.clientUpdateVisibilityBound = 'true';
      document.addEventListener('visibilitychange', () => {
        // 回到前台且超过四小时才复查；页面不可见时不注册任何轮询定时器。
        if (document.visibilityState !== 'visible') return;
        const store = clientStore();
        const last = Number(store.clientShellCheckedAt) || 0;
        if (Date.now() - last > CLIENT_UPDATE_CHECK_INTERVAL) void activateNativeShell(true);
      });
    }
    await activateNativeShell();
  }

  // 将阶段五原生桌面壳安全封装挂载到 window.TailAINativeBridge，供后续薄挂载调用。
  function mountNativeBridgeExports() {
    try {
      if (typeof window === 'undefined' || !window) return;
      syncNativeDesktopAttrs();
      const previous = window.TailAINativeBridge && typeof window.TailAINativeBridge === 'object'
        ? window.TailAINativeBridge : {};
      window.TailAINativeBridge = Object.assign(previous, {
        canOpenNativeLocalTools,
        openNativeFileManager,
        openNativeEditor,
        canUseNativeKeychain,
        nativeKeychainGet,
        nativeKeychainSet,
        nativeKeychainDelete,
        syncNativeTrayStatus,
        notifyNativeWorkEvent,
        handleNativeEvent
      });
    } catch (_) {}
  }

  // 桌面原生壳外链点击代理：仅拦截无修饰键的普通左键外链，浏览器/PWA 环境零干预。
  function bindNativeExternalLinkClicks() {
    try {
      if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return;
      if (document.documentElement && document.documentElement.dataset.nativeExternalLinkBound === 'true') return;
      if (document.documentElement) document.documentElement.dataset.nativeExternalLinkBound = 'true';
      document.addEventListener('click', event => {
        try {
          if (!event || event.defaultPrevented) return;
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          const shell = getNativeShell();
          if (!shell.active || typeof window === 'undefined' || typeof window.TailAINative?.openExternal !== 'function') return;
          const anchor = event.target && typeof event.target.closest === 'function' ? event.target.closest('a[href]') : null;
          if (!anchor) return;
          const href = String(anchor.getAttribute('href') || '').trim();
          if (!/^https?:\/\//i.test(href)) return;
          event.preventDefault();
          void openClientUrl(href);
        } catch (_) {}
      });
    } catch (_) {}
  }

  // 脚本加载即挂载导出，浏览器环境无 window.TailAINative 时所有方法安全降级。
  mountNativeBridgeExports();
  bindNativeExternalLinkClicks();

  // 后续薄挂载通过作用域内函数名调用，不向 window 暴露额外业务入口。
