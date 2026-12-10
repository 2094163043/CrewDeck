/* TailAI Native v1 跨端桥接垫片；页面只使用本文件公开的白名单方法。 */
(function (global) {
  'use strict';
  if (global.TailAINative && global.TailAINative.protocolVersion === 1) return;

  var ua = global.navigator ? global.navigator.userAgent : '';
  var platforms = ['windows', 'macos', 'linux', 'android', 'ios', 'harmony'];
  var architectures = ['x86_64', 'aarch64', 'x86', 'x64', 'arm64', 'unknown'];
  /* 原生注入值优先，避免 macOS Apple Silicon 的 WKWebView UA 误判为 Intel。 */
  var shellPlatform = global.__TAILAI_SHELL_PLATFORM;
  var shellArch = global.__TAILAI_SHELL_ARCH;
  var platform = typeof shellPlatform === 'string' && platforms.indexOf(shellPlatform) !== -1 ? shellPlatform :
    /Windows/i.test(ua) ? 'windows' : /Android/i.test(ua) ? 'android' :
    /iPhone|iPad|iPod/i.test(ua) ? 'ios' : /HarmonyOS|OpenHarmony/i.test(ua) ? 'harmony' :
    /Mac OS X/i.test(ua) ? 'macos' : /Linux/i.test(ua) ? 'linux' : 'linux';
  var version = String(global.__TAILAI_SHELL_VERSION || '1.0.0');
  var arch = typeof shellArch === 'string' && architectures.indexOf(shellArch) !== -1 ? shellArch :
    /arm64|aarch64/i.test(ua) ? 'arm64' : /x86_64|Win64|x64/i.test(ua) ? 'x64' :
    /i[3-6]86|x86/i.test(ua) ? 'x86' : 'unknown';
  var native = global.__TAURI_INTERNALS__;
  var capabilities = {
    updater: Boolean(native && (global.__TAURI__ || typeof native.invoke === 'function')),
    pcBridge: Boolean(native && (platform === 'windows' || platform === 'macos' || platform === 'linux')),
    serverSwitcher: Boolean(native),
    notify: Boolean(native),
    themeSync: Boolean(native)
  };

  function unsupported(name) {
    var error = new Error('当前平台不支持 ' + name);
    error.code = 'unsupported';
    return Promise.reject(error);
  }
  function normalizeError(error) {
    if (error instanceof Error) return error;
    var message = '';
    if (typeof error === 'string') message = error.trim();
    else if (error && typeof error === 'object' && typeof error.message === 'string') message = error.message.trim();
    var normalized = new Error(message || '原生命令调用失败');
    if (error && typeof error === 'object' && Object.prototype.hasOwnProperty.call(error, 'code')) {
      normalized.code = error.code;
    }
    return normalized;
  }
  function invoke(name, args) {
    if (!native || typeof native.invoke !== 'function') return unsupported(name);
    try {
      return Promise.resolve(native.invoke('tailai_' + name, args || {})).catch(function (error) {
        throw normalizeError(error);
      });
    } catch (error) { return Promise.reject(normalizeError(error)); }
  }
  /* Tailscale 100.64.0.0/10 内网地址，与桌面端 config.rs 的校验口径保持一致。 */
  function isTailnetHost(host) {
    var parts = String(host).split('.');
    if (parts.length !== 4) return false;
    for (var index = 0; index < parts.length; index += 1) {
      if (!/^\d{1,3}$/.test(parts[index]) || Number(parts[index]) > 255) return false;
    }
    return parts[0] === '100' && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
  }
  function safeUrl(value) {
    var url = new URL(String(value), global.location ? global.location.href : 'https://hub.example.com');
    var loopbackHttp = /^http:$/.test(url.protocol) &&
      ['127.0.0.1', 'localhost', '[::1]'].indexOf(url.hostname) !== -1;
    var tailnetHttp = /^http:$/.test(url.protocol) && isTailnetHost(url.hostname);
    if (!/^https:$/.test(url.protocol) && !loopbackHttp && !tailnetHttp) throw new Error('不允许打开该地址');
    return url.href;
  }
  function emit(type, payload) {
    if (typeof global.__tailaiNativeEvent === 'function') global.__tailaiNativeEvent(type, payload);
  }

  global.TailAINative = Object.freeze({
    version: version,
    protocolVersion: 1,
    platform: platform,
    arch: arch,
    capabilities: Object.freeze(capabilities),
    setTheme: function (theme, bgHex) {
      var allowed = ['light', 'dark', 'system'].indexOf(theme) !== -1 ? theme : 'system';
      try { global.localStorage.setItem('tailai_theme', allowed); } catch (_) {}
      return capabilities.themeSync ? invoke('set_theme', { theme: allowed, bgHex: bgHex || null }) : Promise.resolve({ theme: allowed });
    },
    notify: function (message) {
      var item = message || {};
      if (typeof item.title !== 'string' || !item.title.trim()) return Promise.reject(new Error('通知标题不能为空'));
      return capabilities.notify ? invoke('notify', {
        title: item.title.slice(0, 120), body: String(item.body || '').slice(0, 1000),
        scope: String(item.scope || 'default').slice(0, 120), id: String(item.id || item.title).slice(0, 160)
      }) : Promise.resolve({ delivered: false });
    },
    openServerPicker: function () {
      return capabilities.serverSwitcher ? invoke('open_server_picker') : unsupported('openServerPicker');
    },
    checkShellUpdate: function (serverUrl) { return capabilities.updater ? invoke('check_shell_update', serverUrl ? { serverUrl: String(serverUrl) } : {}) : unsupported('checkShellUpdate'); },
    installShellUpdate: function (payload) { return capabilities.updater ? invoke('install_shell_update', { payload: payload }) : unsupported('installShellUpdate'); },
    openExternal: function (url) {
      try {
        var href = safeUrl(url);
        return native ? invoke('open_external', { url: href }) :
          Promise.resolve(global.open(href, '_blank', 'noopener,noreferrer'));
      } catch (error) { return Promise.reject(error); }
    },
    pcBridgeStatus: function () { return capabilities.pcBridge ? invoke('pc_bridge_status') : unsupported('pcBridgeStatus'); },
    pcBridgeStart: function (cfg) { return capabilities.pcBridge ? invoke('pc_bridge_start', { cfg: cfg || {} }) : unsupported('pcBridgeStart'); },
    pcBridgeStop: function () { return capabilities.pcBridge ? invoke('pc_bridge_stop') : unsupported('pcBridgeStop'); }
  });

  global.__tailaiOpenTask = global.__tailaiOpenTask || function () {};
  emit('native-ready', { version: version, protocolVersion: 1, platform: platform, capabilities: capabilities });
})(typeof window !== 'undefined' ? window : globalThis);
