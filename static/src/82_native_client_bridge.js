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
      updater: false, pcBridge: false, serverSwitcher: false, notify: false, themeSync: false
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
      return {
        active: true,
        platform,
        arch: String(bridge.arch || 'unknown'),
        protocolVersion: 1,
        version,
        capabilities: {
          updater: caps.updater === true,
          pcBridge: caps.pcBridge === true && ['windows', 'macos', 'linux'].includes(platform),
          serverSwitcher: caps.serverSwitcher === true,
          notify: caps.notify === true,
          themeSync: caps.themeSync === true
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

  // 页面主题变化时同步原生壳，浏览器或弱环境直接返回 false。
  function syncThemeToNativeShell(theme) {
    const shell = getNativeShell();
    if (!shell.active || !shell.capabilities.themeSync) return false;
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.setTheme !== 'function') return false;
      const nextTheme = theme === 'dark' ? 'dark' : 'light';
      const result = window.TailAINative.setTheme(nextTheme, nextTheme === 'dark' ? '#0b0e14' : '#f6f7fa');
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    } catch (_) {
      return false;
    }
  }

  // 返回 true 只表示已交由原生通知能力处理，不把 Promise 完成当成最终送达。
  function sendNativeShellNotify(message) {
    const item = message && typeof message === 'object' ? message : {};
    const shell = getNativeShell();
    const title = String(item.title || '').trim();
    if (!shell.active || !shell.capabilities.notify || !title) return false;
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.notify !== 'function') return false;
      const result = window.TailAINative.notify({
        title: title.slice(0, 120),
        body: String(item.body || '').slice(0, 1000),
        scope: String(item.scope || 'default').slice(0, 120),
        id: String(item.id || title).slice(0, 160)
      });
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    } catch (_) {
      return false;
    }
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
    const selected = String(clientStore().clientSelectedPlatform || '');
    if (releasePlatformIds.includes(selected)) return selected;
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

  function safeClientUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
      const url = new URL(raw, typeof window !== 'undefined' && window.location ? window.location.href : 'https://hub.example.com');
      const https = url.protocol === 'https:';
      const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      return https || loopback ? url.href : '';
    } catch (_) {
      return '';
    }
  }

  function updatePayload(shell, update) {
    const item = update && typeof update === 'object' ? update : {};
    const artifact = item.artifact && typeof item.artifact === 'object' ? item.artifact : {};
    const download = safeClientUrl(item.download_url || artifact.download_url || artifact.remote_url || artifact.url || item.url);
    return {
      version: String(item.latest_version || item.version || artifact.version || ''),
      notes: String(item.notes || artifact.notes || ''),
      url: download,
      signature: String(artifact.signature || item.signature || ''),
      sha256: String(artifact.sha256 || item.sha256 || ''),
      store_url: safeClientUrl(item.store_url || artifact.store_url || ''),
      platform: releasePlatformFor(shell),
      arch: shell ? shell.arch : ''
    };
  }

  // 读取本地忽略版本，只保存一个版本号，服务端发布新版本后自然恢复提示。
  function dismissedClientVersion() {
    try {
      if (typeof localStorage === 'undefined') return '';
      return String(localStorage.getItem(CLIENT_UPDATE_DISMISSED_KEY) || '').trim().replace(/^v/i, '');
    } catch (_) { return ''; }
  }

  function rememberDismissedClientVersion(version) {
    try {
      if (typeof localStorage !== 'undefined' && version) localStorage.setItem(CLIENT_UPDATE_DISMISSED_KEY, String(version).replace(/^v/i, ''));
    } catch (_) {}
  }

  function currentClientUpdate() {
    const update = clientStore().clientShellUpdate;
    return update && update.has_update === true ? update : null;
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
    const show = Boolean(shell.active && update);
    const force = Boolean(show && update.force_update === true);
    const ignored = Boolean(update && dismissedClientVersion() === String(update.version || '').replace(/^v/i, ''));
    const visible = show && (force || !ignored);
    banner.hidden = !visible;
    if (!visible) return;
    banner.classList.toggle('is-force', force);
    banner.dataset.updateVersion = update.version || '';
    const busy = Boolean(phase && phase.busy);
    const manual = Boolean(phase && phase.manual);
    const text = clientQuery('#clientUpdateText', banner);
    if (text) text.textContent = phase && phase.text
      ? phase.text
      : `发现客户端新版本 ${formatClientVersion(update.version)}（当前 ${formatClientVersion(shell.version)}）`;
    const notes = clientQuery('#clientUpdateNotes', banner);
    if (notes) {
      notes.textContent = String(update.notes || '').trim();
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
      setClientUpdatePhase('not-ready', '当前壳暂不支持直接安装，正在准备更新…', { busy: true });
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
    const actions = [
      clientActionButton('install-shell', installLabel, {}, busy || !canInstall)
    ];
    if (manual) actions.push(clientActionButton('manual-download', '手动下载'));
    return `<div class="client-update-bar" data-client-update-phase="${clientEscape(phase ? phase.phase : update ? 'ready' : 'latest')}"><div><strong>${clientEscape(text)}</strong><small>${clientEscape(manual ? '可下载对应平台的安装包，按提示手动安装。' : '更新前请保存当前工作。')}</small></div><div class="client-apps-actions">${actions.join('')}</div></div>`;
  }

  // 原生更新事件与页面检查结果统一成设置卡片可消费的结构。
  function applyNativeUpdate(update, quiet) {
    const shell = getNativeShell();
    if (!shell.active || !update || typeof update !== 'object') return;
    const latest = String(update.latest_version || update.version || '');
    const hasUpdate = update.has_update === true || update.available === true ||
      (update.has_update == null && update.available == null && Boolean(latest));
    const store = clientStore();
    store.clientShellUpdate = { has_update: hasUpdate, force_update: update.force_update === true, ...updatePayload(shell, update) };
    // 服务端发布新版本后，允许旧壳兼容流程再执行一次。
    const nextVersion = String(store.clientShellUpdate.version || '').replace(/^v/i, '');
    if (nextVersion !== String(store.clientShellLegacyVersion || '').replace(/^v/i, '')) {
      store.clientShellLegacyRetried = false;
      store.clientShellLegacyReady = false;
      store.clientShellAwaitingLegacyReady = false;
      store.clientShellLegacyVersion = nextVersion;
    }
    if (!quiet && hasUpdate) {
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
      clientToast(`本机桥接：${item.error}`);
    } else {
      store.clientShellPcBridgeError = '';
      store.clientShellPcBridge = {
        running: item.running === true,
        pid: item.pid ? Number(item.pid) : null
      };
      if (item.running === true) clientToast('本机桥接已启动');
      else if (item.running === false) clientToast('本机桥接已停止');
    }
    refreshClientAppsBody();
  }

  function handleNativeEvent(type, payload) {
    const eventType = String(type || '').trim();
    const item = payload && typeof payload === 'object' ? payload : {};
    const store = clientStore();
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
        if (!quietNativeEvents()) clientToast(`检查壳更新失败：${message}`);
      } else if (result.status === 'ready' || result.available === true || result.has_update === true) {
        applyNativeUpdate({ ...result, has_update: true }, quietNativeEvents());
        if (store.clientShellAwaitingLegacyReady) {
          store.clientShellAwaitingLegacyReady = false;
          store.clientShellLegacyReady = true;
          void resumeLegacyInstall();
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
    // 自动检查只读服务端元数据，绝不对旧版 Android 调用可能触发大包静默下载的原生命令。
    if (clientMetadataRequest) return clientMetadataRequest;
    const store = clientStore();
    const params = new URLSearchParams({
      platform: releasePlatformFor(shell),
      current_version: String(shell.version),
      arch: shell.arch || ''
    });
    store.clientShellChecking = true;
    refreshClientAppsBody();
    refreshClientUpdateIndicators();
    clientMetadataRequest = (async () => {
      try {
        const result = await clientFetch('/api/client/releases?' + params.toString(), { silent: true });
        const update = result && result.update && typeof result.update === 'object' ? result.update : null;
        store.clientShellCheckedAt = Date.now();
        store.clientShellUpdateError = '';
        if (update) {
          const hasUpdate = update.has_update === true;
          store.clientShellUpdate = { has_update: hasUpdate, force_update: update.force_update === true, ...updatePayload(shell, update) };
          if (!hasUpdate) clearClientUpdatePhase();
        } else if (result && result.latest_version && result.current_version &&
          String(result.latest_version).replace(/^v/i, '') !== String(result.current_version).replace(/^v/i, '')) {
          store.clientShellUpdate = { has_update: true, ...updatePayload(shell, result) };
        } else if (result && (result.has_update === false || result.available === false)) {
          store.clientShellUpdate = { has_update: false, version: String(shell.version) };
          clearClientUpdatePhase();
        }
        if (store.clientShellUpdate && store.clientShellUpdate.has_update && !quiet) {
          const latest = store.clientShellUpdate.version ? ` ${store.clientShellUpdate.version}` : '';
          clientToast(`发现客户端新版本${latest}，可在设置中更新`, 3200);
        }
        return true;
      } catch (error) {
        store.clientShellUpdateError = clientErrorMessage(error, '暂时无法检查更新');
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
      clientToast('当前不在原生客户端中');
      return false;
    }
    const store = clientStore();
    // 手动检查优先交给原生壳；启动与定时复查仍只读取元数据，不触发旧版 Android 静默拉包。
    if (shell.capabilities.updater && typeof window !== 'undefined' &&
      typeof window.TailAINative.checkShellUpdate === 'function') {
      store.clientShellChecking = true;
      refreshClientAppsBody();
      refreshClientUpdateIndicators();
      try {
        const result = await window.TailAINative.checkShellUpdate();
        const item = result && typeof result === 'object' ? result : {};
        if (item.status === 'checking') return true;
        store.clientShellChecking = false;
        if (item.available === true || item.has_update === true || item.status === 'ready') {
          store.clientShellUpdateError = '';
          applyNativeUpdate({ ...item, has_update: true }, quiet === true);
          store.clientShellCheckedAt = Date.now();
        } else if (item.available === false || item.has_update === false || item.status === 'up-to-date') {
          store.clientShellUpdateError = '';
          store.clientShellUpdate = { has_update: false, version: String(item.version || item.latest_version || '') };
          store.clientShellCheckedAt = Date.now();
          clearClientUpdatePhase();
          if (quiet !== true) clientToast('当前已是最新客户端版本');
        } else {
          return requestShellUpdate(quiet === true);
        }
        refreshClientAppsBody();
        refreshClientUpdateIndicators();
        return true;
      } catch (error) {
        store.clientShellChecking = false;
        if (error && error.code === 'unsupported') return requestShellUpdate(quiet === true);
        store.clientShellUpdateError = clientErrorMessage(error, '暂时无法检查更新');
        if (quiet !== true) clientToast(`检查壳更新失败：${store.clientShellUpdateError}`);
        refreshClientAppsBody();
        refreshClientUpdateIndicators();
        return false;
      }
    }
    return requestShellUpdate(quiet !== false);
  }

  function markClientInstallFailed(message) {
    setClientUpdatePhase('error', `更新失败：${message || '请稍后重试'}，可手动下载安装`, { manual: true, failed: true });
  }

  async function prepareLegacyShellUpdate() {
    const store = clientStore();
    if (store.clientShellLegacyPreparing) return;
    store.clientShellLegacyPreparing = true;
    store.clientShellAwaitingLegacyReady = true;
    setClientUpdatePhase('not-ready', '当前壳暂不支持直接安装，正在准备更新…', { busy: true });
    try {
      if (typeof window === 'undefined' || typeof window.TailAINative.checkShellUpdate !== 'function') throw new Error('当前壳不支持准备更新');
      const result = await window.TailAINative.checkShellUpdate();
      const item = result && typeof result === 'object' ? result : {};
      if (item.status === 'error' || item.error) throw new Error(item.message || item.error || '准备更新失败');
      if (item.status === 'ready' || item.available === true || item.has_update === true) {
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
    if (!update || !update.has_update) return clientToast('当前没有可安装的壳更新');
    const payload = updatePayload(shell, update);
    if (!payload.version) return clientToast('更新信息不完整，请重新检查');
    const store = clientStore();
    // 仅用户主动点击才重置重试标记；旧壳续装不能重置，避免 not-ready 死循环。
    if (!(options && options.fromLegacyResume)) store.clientShellLegacyRetried = false;
    store.clientShellLegacyReady = false;
    store.clientShellAwaitingLegacyReady = false;
    setClientUpdatePhase('installing', '正在启动安装…', { busy: true });
    try {
      if (shell.capabilities.updater && typeof window !== 'undefined' && typeof window.TailAINative.installShellUpdate === 'function') {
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
    if (!shell.active || !shell.capabilities.pcBridge) return clientToast('当前客户端不支持本机桥接');
    if (typeof window === 'undefined') return;
    const store = clientStore();
    store.clientShellBridgeBusy = true;
    refreshClientAppsBody();
    try {
      const status = await window.TailAINative.pcBridgeStatus();
      const running = status && status.running === true;
      if (running) {
        if (typeof window.TailAINative.pcBridgeStop !== 'function') throw new Error('当前客户端不支持停止本机桥接');
        await window.TailAINative.pcBridgeStop();
        handleNativeBridgeStatus({ running: false });
      } else {
        if (typeof window.TailAINative.pcBridgeStart !== 'function') throw new Error('当前客户端不支持启动本机桥接');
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
      clientToast(`本机桥接操作失败：${message}`);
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
      const suffix = force ? '?force=1' : '';
      const [releaseResult, configResult] = await Promise.allSettled([
        clientFetch('/api/client/releases' + suffix, { silent: true }),
        clientFetch('/api/client/config' + suffix, { silent: true })
      ]);
      const errors = {};
      if (releaseResult.status === 'fulfilled') {
        store.clientReleases = normalizeClientReleases(releaseResult.value);
        if (releaseResult.value && releaseResult.value.config) store.clientConfig = clientConfigFrom(releaseResult.value.config);
      } else {
        errors.releases = clientErrorMessage(releaseResult.reason, '版本加载失败');
      }
      if (configResult.status === 'fulfilled') {
        store.clientConfig = clientConfigFrom(configResult.value);
      } else {
        errors.config = clientErrorMessage(configResult.reason, '配置加载失败');
      }
      store.clientAppsErrors = errors;
      store.clientAppsLoading = false;
      store.clientAppsLoadedAt = Date.now();
      refreshClientAppsBody();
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

  function releaseEntry(platformId) {
    const releases = clientStore().clientReleases || {};
    const entry = releases.platforms && releases.platforms[platformId];
    return entry && typeof entry === 'object' ? entry : {};
  }

  function releaseDownload(entry) {
    const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts.filter(item => item && typeof item === 'object') : [];
    const remote = artifacts.find(item => safeClientUrl(item.remote_url || item.url));
    return safeClientUrl(entry.download_url || (remote && (remote.remote_url || remote.url)) || '');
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
    return safeClientUrl(item.download_url || mirror || item.remote_url || (entry && entry.download_url) || '');
  }

  // 平台内当前选中的产物：记录用户选择，失效时回落到后端默认直链对应的产物。
  function clientArtifactSelection(platformId) {
    const entry = releaseEntry(platformId);
    const artifacts = clientArtifactList(entry);
    const store = clientStore();
    if (!store.clientSelectedArtifact || typeof store.clientSelectedArtifact !== 'object') store.clientSelectedArtifact = {};
    const selectedMap = store.clientSelectedArtifact;
    const savedName = String(selectedMap[platformId] || '');
    let selected = artifacts.find(item => String(item.filename || '') === savedName) || null;
    if (!selected) {
      const defaultUrl = safeClientUrl(entry.download_url);
      selected = (defaultUrl && artifacts.find(item => clientArtifactUrl(item, entry, platformId) === defaultUrl))
        || (defaultUrl && artifacts.find(item => {
          const name = String(item.filename || '');
          return name && defaultUrl.includes(encodeURIComponent(name));
        }))
        || artifacts[0] || null;
      selectedMap[platformId] = selected ? String(selected.filename || '') : '';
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
    const artifacts = selection ? selection.artifacts : clientArtifactList(entry);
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
    const port = location.port || (location.protocol === 'https:' ? '443' : '80');
    const status = local ? '本机内置工作台' : '远程工作台';
    const description = local
      ? `当前通过本机内置引擎运行 · 端口 ${clientEscape(port)}`
      : `当前连接：<span class="workbench-connection-address">${clientEscape(location.origin)}</span>`;
    return `<section id="workbenchConnectionCard" class="setting-card workbench-connection-card" aria-labelledby="workbenchConnectionTitle">
      <div class="setting-card-head"><h4 id="workbenchConnectionTitle">当前工作台连接</h4><div class="setting-card-actions">${clientActionButton('switch-server', '切换工作台（本机 / 远程 VPS）', {}, false, 'workbench-connection-switch')}</div></div>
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
      clientActionButton('check-shell', store.clientShellChecking ? '检查中…' : '检查壳更新', {}, store.clientShellChecking)
    ];
    let bridge = '';
    if (shell.capabilities.pcBridge) {
      const status = store.clientShellPcBridge || {};
      const running = status.running === true;
      const error = store.clientShellPcBridgeError || '尚未获取状态';
      const statusText = store.clientShellBridgeBusy ? '处理中…' : error && !store.clientShellPcBridge ? error : running ? `运行中${status.pid ? ` · PID ${status.pid}` : ''}` : '已停止';
      bridge = `<div class="client-apps-bridge"><div><strong>本机桥接</strong><small class="${running ? 'is-ok' : ''}">${clientEscape(statusText)}</small></div>${clientActionButton('bridge-toggle', running ? '停止本机桥接' : '启动本机桥接', {}, store.clientShellBridgeBusy)}</div>`;
    }
    const update = store.clientShellUpdate;
    const updateText = shell.capabilities.updater
      ? renderClientUpdateBar(shell)
      : `<div class="client-update-bar"><div><strong>${clientEscape(clientUpdateStatusText())}</strong><small>当前客户端不支持自动安装，可在下方选择安装包。</small></div></div>`;
    return `<div class="client-shell-banner"><div class="client-apps-env-main"><div><strong>${clientEscape(platformName)} 原生客户端</strong><small>壳版本 ${clientEscape(shell.version)} · ${clientEscape(shell.arch)}</small></div><div class="client-apps-actions">${actions.join('')}</div></div>${bridge}${updateText}</div>`;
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
    const selStoreUrl = safeClientUrl(selEntry.store_url);
    // 同平台存在多个架构/格式时给一行紧凑胶囊，单包平台保持原有干净布局。
    const selPills = selMeta.artifacts.length > 1
      ? `<div class="client-artifact-pills" role="group" aria-label="安装包选择">${selMeta.artifacts.map(item => {
        const filename = String(item.filename || '');
        const active = item === selMeta.selected;
        return `<button type="button" class="client-artifact-pill${active ? ' is-active' : ''}" data-client-action="select-artifact" data-client-platform="${clientEscape(selected.id)}" data-client-artifact="${clientEscape(filename)}" aria-pressed="${active ? 'true' : 'false'}">${clientEscape(clientArtifactLabel(selected.id, item))}</button>`;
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
      selMetaHtml = '<span class="client-app-notes">无需下载安装程序，用 Edge 或 Chrome 一键安装到桌面即可独立窗口运行（零系统拦截）</span>';
    } else {
      selMetaHtml = selMeta.url || selVersion
        ? `<span>${clientEscape(formatClientSize(selMeta.latest.size))}</span><span class="client-app-mirror${selMeta.mirror === '待同步' ? ' is-muted' : ''}">${clientEscape(selMeta.mirror)}</span>${selNotes ? `<span class="client-app-notes">${clientEscape(selNotes)}</span>` : ''}`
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
    const selectedBar = `<div class="client-selected-bar" data-selected-platform="${selected.id}"><div class="client-selected-info"><div class="client-selected-head"><span class="client-selected-ic">${clientPlatformIcon(selected.id)}</span><strong>${clientEscape(selected.name)}</strong><small class="client-platform-format">${clientEscape(selected.format)}</small><span class="client-app-version">${clientEscape(selectedVersionText)}</span></div>${selPills}<div class="client-app-meta">${selMetaHtml}</div></div><div class="client-app-actions">${selActions.join('')}</div></div>`;
    const harmonyGuide = selected.id === 'harmony' && clientStore().clientHarmonyGuideOpen === true
      ? `<div class="client-harmony-guide" data-harmony-guide="1" role="region" aria-label="鸿蒙安装指引"><div class="client-harmony-guide-body"><strong>鸿蒙免审核安装指引</strong><ol class="client-harmony-guide-steps"><li><b>纯血鸿蒙 5.0+（推荐 · 永久有效）</b>：用自带华为浏览器打开本站，点右下角菜单「添加至桌面」，生成独立桌面图标即点即用；桌面模式下可点顶栏右上角刷新按钮更新页面。</li><li><b>鸿蒙 4.x / 卓易通</b>：鸿蒙 4.x 点上方下载 APK 直接安装；纯血鸿蒙可将 APK 移入「文件管理 → 我的手机 → ShareData/ShareFile」由卓易通打开安装。</li>${!selMeta.compatApk && Boolean(selMeta.url) ? '<li><b>开发者侧载 HAP</b>：纯血鸿蒙不支持手机直点安装 HAP，可下载到电脑用 HAP Installer 或 hdc install 签名安装。</li>' : ''}</ol></div><div class="client-harmony-guide-actions">${clientActionButton('copy-site-url', '复制本站地址', { platform: 'harmony' }, false)}</div></div>`
      : '';
    const iosGuide = selected.id === 'ios' && clientStore().clientIosGuideOpen === true
      ? `<div class="client-harmony-guide" data-ios-guide="1" role="region" aria-label="iOS 安装指引"><div class="client-harmony-guide-body"><strong>iOS / iPadOS 免签名安装指引</strong><ol class="client-harmony-guide-steps"><li><b>Safari 添加到主屏幕（推荐 · 永久不过期）</b>：用自带 Safari 浏览器打开本站，点底部或右上角「分享」按钮，选择「添加到主屏幕」，即可生成全屏独立桌面应用。</li><li><b>应用内打开与桌面刷新</b>：若在微信等应用内打开，点右侧「复制本站地址」去 Safari 粘贴；添加到主屏幕后点顶栏右上角刷新图标即可更新页面。</li>${Boolean(selMeta.url) ? '<li><b>开发者侧载 IPA</b>：下载 IPA 后可通过 AltStore / SideStore 或电脑签名工具安装（个人证书需定期续签）。</li>' : ''}</ol></div><div class="client-harmony-guide-actions">${clientActionButton('copy-site-url', '复制本站地址', { platform: 'ios' }, false)}</div></div>`
      : '';

    const windowsGuide = selected.id === 'windows' && !selMeta.url && clientStore().clientWindowsGuideOpen === true
      ? '<div class="client-harmony-guide" data-windows-guide="1" role="region" aria-label="Windows 安装指引"><div class="client-harmony-guide-body"><strong>Windows 桌面直达安装指引（免安装包 · 零拦截）</strong><ol class="client-harmony-guide-steps"><li><b>Edge / Chrome 一键安装到桌面（推荐）</b>：用 Edge 或 Chrome 打开本站，点地址栏右侧的「安装应用」图标（或右上角菜单「应用 → 将此站点作为应用安装」），即可生成带高清星轨图标的独立桌面窗口并固定到任务栏。</li><li><b>即开即用</b>：电脑只需开启并登录 Tailscale 组网即可直接使用全部云端工作台功能，不弹 Windows SmartScreen 拦截；独立窗口右上角自带刷新按钮。</li></ol></div><div class="client-harmony-guide-actions">' + clientActionButton('copy-site-url', '复制本站地址', { platform: 'windows' }, false) + '</div></div>'
      : '';

    return `<div class="client-download-groups">${groupsHtml}</div>${selectedBar}${harmonyGuide}${iosGuide}${windowsGuide}`;
  }

  function renderClientConfigForm() {
    const config = clientConfigFrom(clientStore().clientConfig || defaultClientConfig);
    const errors = clientStore().clientAppsErrors || {};
    const options = [['github_mirror', '服务端镜像加速'], ['github_redirect', 'GitHub 重定向'], ['local', '仅本地']]
      .map(([value, label]) => `<option value="${value}"${config.mirror_mode === value ? ' selected' : ''}>${label}</option>`).join('');
    return `<details id="clientSyncFold" class="setting-fold client-sync-fold"${clientStore().clientAppsFoldOpen ? ' open' : ''}><summary>更新源与镜像加速配置</summary><div class="setting-fold-body"><form class="client-apps-form" data-client-config-form>
      <label class="client-apps-field is-wide"><span>GitHub 仓库</span><input class="soft-input mono" name="github_repo" value="${clientEscape(config.github_repo)}" placeholder="owner/repo" pattern="[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+" autocomplete="off" /></label>
      <label class="client-apps-field"><span>镜像模式</span><select class="soft-input" name="mirror_mode">${options}</select></label>
      <label class="client-apps-check"><input type="checkbox" name="auto_sync_assets"${config.auto_sync_assets ? ' checked' : ''} /><span>同步 Release 时自动下载安装包</span></label>
      <label class="client-apps-field is-wide"><span>iOS TestFlight 地址</span><input class="soft-input mono" type="url" name="ios_testflight_url" value="${clientEscape(config.ios_testflight_url)}" placeholder="https://testflight.apple.com/..." autocomplete="off" /></label>
      <label class="client-apps-field is-wide"><span>鸿蒙商店地址</span><input class="soft-input mono" type="url" name="harmony_store_url" value="${clientEscape(config.harmony_store_url)}" placeholder="https://appgallery.huawei.com/..." autocomplete="off" /></label>
      <div class="client-apps-form-actions"><button type="submit" class="soft-btn is-accent">保存配置</button><button type="button" class="soft-btn" data-client-action="sync-github">立即同步 GitHub Release</button></div>
      ${errors.config ? `<p class="client-apps-error is-wide" role="status">配置加载失败：${clientEscape(errors.config)}</p>` : ''}
    </form></div></details>`;
  }

  function renderClientAppsBody() {
    const store = clientStore();
    const errors = store.clientAppsErrors || {};
    return `${renderNativeEnvironment()}${errors.releases ? `<div class="client-apps-error" role="status">版本加载失败：${clientEscape(errors.releases)}</div>` : ''}${renderClientGrid()}${renderClientConfigForm()}`;
  }

  function renderClientAppsPanel() {
    return `<section id="clientAppsSection" class="setting-card client-apps-card"><div class="setting-card-head client-apps-head"><div class="client-apps-heading"><h4>多端客户端</h4><p class="client-apps-lead">立即下载 高效工作</p></div><div class="setting-card-actions">${clientActionButton('refresh', '刷新版本', {}, false)}</div></div><div id="clientAppsBody">${renderClientAppsBody()}</div></section>`;
  }

  // 保留折叠状态，只更新卡片正文，避免整页闪烁或丢失设置导航。
  function refreshClientAppsBody() {
    const body = clientQuery('#clientAppsBody');
    if (!body) return;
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
      clientStore().clientSelectedPlatform = platformId;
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
      const store = clientStore();
      if (!store.clientSelectedArtifact || typeof store.clientSelectedArtifact !== 'object') store.clientSelectedArtifact = {};
      store.clientSelectedArtifact[platformId] = filename;
      refreshClientAppsBody();
      return;
    }
    if (action === 'check-shell') {
      setClientButtonBusy(button, true, '检查中…');
      try { await checkNativeShellUpdate(false); } finally { setClientButtonBusy(button, false); }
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

  // 事件委托只绑定一次，局部刷新和重复初始化不会叠加监听器。
  function bindClientAppsEvents() {
    const root = clientQuery('#sheetBody');
    if (!root || root.dataset.clientAppsEventsBound === 'true') return;
    root.dataset.clientAppsEventsBound = 'true';
    root.addEventListener('click', event => {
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
        rememberDismissedClientVersion(update.version);
        refreshClientUpdateIndicators();
      }
      if (button.id === 'clientUpdateDetailsBtn') {
        try {
          if (typeof openSettingsSheet === 'function') openSettingsSheet('system');
          requestAnimationFrame(() => {
            const section = clientQuery('#clientAppsSection');
            if (section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
        } catch (_) { clientToast('请在设置的系统页面查看客户端更新'); }
      }
    });
  }

  // 原生壳身份变化才执行首次检查；重复 native-ready 不重复请求。
  async function activateNativeShell(forceCheck) {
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

  // 后续薄挂载通过作用域内函数名调用，不向 window 暴露额外业务入口。
