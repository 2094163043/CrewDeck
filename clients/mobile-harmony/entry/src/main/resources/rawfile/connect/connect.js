/* 工作台切换面板：本机入口、远程连接、检测与原生客户端更新。 */
(function () {
  'use strict';
  var STORAGE_KEY = 'tailai.servers.v1';
  var ACTIVE_KEY = 'tailai.active-server.v1';
  var PRESETS = [
    { id: 'preset-local', name: '本机工作台', url: 'http://127.0.0.1:18880', recommended: true, desc: '使用内置本机引擎直接对话，或连接本机已启动的 18880 服务' }
  ];
  var VPS_URL = 'https://hub.example.com';
  var VPS_NAME = '远程 VPS 工作台';
  var LOCAL_URL = PRESETS[0].url;
  var MODE_HINTS = {
    vps: '填写你自己部署的 CrewDeck Hub 服务器地址，例如 https://hub.example.com 或 http://100.x.x.x:18880',
    local: '使用桌面客户端内置引擎，或连接本机 18880 服务。'
  };
  var servers = [];
  var activeId = '';
  var editingId = null;
  var editorIntent = 'add';
  var editorMode = 'vps';
  var connectingId = '';
  var probes = new Map();
  var nativeReadyPayload = window.__tailaiNativeReadyPayload || null;
  var hydratePromise = Promise.resolve();
  var list = document.getElementById('server-list');
  var savedServers = document.getElementById('saved-servers');
  var startupOptions = document.getElementById('startup-options');
  var quickLocal = document.getElementById('quick-local');
  var startLocalButton = document.getElementById('start-local');
  var startRemoteButton = document.getElementById('start-remote');
  var switchLocalButton = document.getElementById('switch-local');
  var addServerButton = document.getElementById('add-server');
  var editor = document.getElementById('editor');
  var form = document.getElementById('server-form');
  var nameInput = document.getElementById('server-name');
  var urlInput = document.getElementById('server-url');
  var deleteButton = document.getElementById('delete-server');
  var saveServerButton = document.getElementById('save-server');
  var modeHint = document.getElementById('mode-hint');
  var pageError = document.getElementById('page-error');
  var pageErrorText = document.getElementById('page-error-text');
  var nativeVersion = document.getElementById('native-version');
  var updateBanner = document.getElementById('update-banner');
  var updateTitle = document.getElementById('update-title');
  var updateNotes = document.getElementById('update-notes');
  var updateMeta = document.getElementById('update-meta');
  var updateError = document.getElementById('update-error');
  var updateManual = document.getElementById('update-manual');
  var updateInstall = document.getElementById('update-install');
  var updateProgress = document.getElementById('update-progress');
  var updateProgressBar = document.getElementById('update-progress-bar');
  var checkUpdateButton = document.getElementById('check-update');
  var BETA_KEY = 'tailai.beta-updates.v1';
  var updateState = { payload: null, checking: false, busy: false };
  var updateServer = '';
  var updateGeneration = 0;
  var autoCheckStarted = false;
  var betaPreference = readBetaPreference();

  window.addEventListener('tailai-native', function (event) {
    var detail = event.detail || {};
    if (detail.type === 'native-ready') nativeReadyPayload = detail.payload || null;
  });

  function getShell() {
    var shell = window.TailAINative;
    if (!shell || typeof shell !== 'object') return null;
    var capabilities = shell.capabilities || {};
    if (window.__TAURI_INTERNALS__ || shell.__tailaiInjected === true) return shell;
    return Object.keys(capabilities).some(function (key) { return capabilities[key] === true; }) ? shell : null;
  }
  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (_) { return fallback; }
  }
  function readActive() {
    try { return localStorage.getItem(ACTIVE_KEY) || ''; } catch (_) { return ''; }
  }
  function hasStoredServers() {
    try { return localStorage.getItem(STORAGE_KEY) !== null; } catch (_) { return false; }
  }
  function readBetaPreference() {
    try { return localStorage.getItem(BETA_KEY) === 'true'; } catch (_) { return false; }
  }
  function saveBetaPreference() {
    try { localStorage.setItem(BETA_KEY, String(betaPreference)); } catch (_) {}
  }
  function releaseChannel(payload) {
    var channel = String(payload && payload.channel || '').toLowerCase();
    if (channel === 'beta' || channel === 'stable') return channel;
    return /-(?:alpha|beta|rc)(?:\.|\+|$)/i.test(String(payload && (payload.version || payload.latest_version) || '')) ? 'beta' : 'stable';
  }
  function updateChannel() { return betaPreference ? 'beta' : 'stable'; }
  function nativeServer(server, channel) {
    if (!server) return '';
    if (!window.__TAURI_INTERNALS__ || channel === 'stable') return server.url;
    try {
      var url = new URL(server.url);
      url.searchParams.set('channel', channel);
      return url.toString();
    } catch (_) { return server.url; }
  }
  function formatError(error) { return typeof error === 'string' ? error : (error && error.message) || String(error || '未知错误，请稍后重试。'); }
  function showPageError(error) {
    pageErrorText.textContent = formatError(error);
    pageError.hidden = false;
  }
  function clearPageError() { pageError.hidden = true; pageErrorText.textContent = ''; }
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(servers));
      localStorage.setItem(ACTIVE_KEY, activeId);
    } catch (_) { showPageError('连接方式已更新，但当前浏览器无法保存设置。'); }
  }
  function clonePresets() { return PRESETS.map(function (item) { return Object.assign({}, item); }); }
  function isLocalUrl(value) {
    var host = String(value || '').replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0].toLowerCase();
    return /^(\[::1\]|::1|127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
  }
  function isTailnetHost(host) {
    var parts = String(host || '').split('.');
    return parts.length === 4 && parts.every(function (part) { return /^\d{1,3}$/.test(part) && Number(part) <= 255; }) &&
      parts[0] === '100' && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
  }
  function normalizeUrl(value) {
    var raw = String(value || '').trim();
    if (!raw) throw new Error('请填写连接地址');
    if (!raw.includes('://')) raw = (isLocalUrl(raw) || isTailnetHost(raw.split(/[/?#]/)[0].split(':')[0]) ? 'http://' : 'https://') + raw;
    var url;
    try { url = new URL(raw); } catch (_) { throw new Error('连接地址格式不正确，请检查后重试。'); }
    var local = ['127.0.0.1', 'localhost', '[::1]'].indexOf(url.hostname) !== -1;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || isTailnetHost(url.hostname)))) {
      throw new Error('地址须使用 https；本机或 Tailscale 内网地址可使用 http。');
    }
    if (url.username || url.password) throw new Error('连接地址不能包含用户名或密码。');
    return url.origin;
  }
  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }
  function createId() { return 'srv-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
  function nativeInvoke(name, args) {
    if (!window.__TAURI_INTERNALS__ || typeof window.__TAURI_INTERNALS__.invoke !== 'function') return Promise.reject(new Error('当前环境不支持该操作'));
    return Promise.resolve(window.__TAURI_INTERNALS__.invoke(name, args || {}));
  }
  function persistNative() {
    var shell = getShell();
    var clean = servers.map(function (s) { return { id: s.id, name: s.name, url: s.url }; });
    if (window.__TAURI_INTERNALS__) return nativeInvoke('tailai_save_servers', { servers: clean, activeServerId: activeId });
    if (shell && typeof shell.syncServers === 'function') return Promise.resolve(shell.syncServers(clean, activeId));
    return Promise.resolve();
  }
  function withFriendlyDetails(item) {
    var server = { id: item.id, name: String(item.name || '').trim().slice(0, 60), url: normalizeUrl(item.url) };
    if (server.url === LOCAL_URL) return Object.assign(server, { desc: PRESETS[0].desc, recommended: true });
    return Object.assign(server, { desc: '自定义连接地址', recommended: false });
  }
  function parseServers(rawList) {
    if (!Array.isArray(rawList)) return [];
    return rawList.filter(function (item) {
      return item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.url === 'string';
    }).map(function (item) {
      try { return withFriendlyDetails(item); } catch (_) { return null; }
    }).filter(Boolean);
  }
  function activeFrom(value) {
    return servers.some(function (item) { return item.id === value; }) ? value : '';
  }
  function isStartupMode() { return !activeId; }
  function replaceServers(rawList, rawActive) {
    servers = parseServers(rawList);
    activeId = activeFrom(rawActive);
    render();
    updateGeneration += 1;
    if (!isStartupMode()) servers.filter(function (server) { return server.id === activeId; }).forEach(probe);
  }
  /* 读取原生已保存配置；未保存的默认预设不属于已激活档案。 */
  function hydrateFromNative() {
    if (!window.__TAURI_INTERNALS__) return Promise.resolve();
    return nativeInvoke('tailai_get_state').then(function (state) {
      var config = state && state.config ? state.config : {};
      var nativeServers = parseServers(config.servers);
      var active = state && state.active_server && state.active_server.id;
      replaceServers(nativeServers, active || '');
      save();
    }).catch(function () { /* 读取失败时继续使用本地内容。 */ });
  }
  function applyTheme(theme, syncNative) {
    document.documentElement.dataset.theme = theme;
    var color = theme === 'dark' ? '#0b0e14' : '#f7f5f0';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', color);
    if (syncNative === false) return;
    try { localStorage.setItem('tailai_theme', theme); } catch (_) {}
    var shell = getShell();
    if (shell && shell.capabilities && shell.capabilities.themeSync && typeof shell.setTheme === 'function') shell.setTheme(theme, color).catch(function () {});
  }
  function isUnsupported(error) {
    return Boolean(error && (error.code === 'unsupported' || /unsupported|not supported|不支持|未实现/i.test(error.message || '')));
  }
  function versionLabel(value) {
    var version = String(value || '').trim();
    return version ? (version.charAt(0) === 'v' ? version : 'v' + version) : '';
  }
  function downloadUrl(payload) {
    var value = payload && (payload.url || payload.download_url);
    if (!value) return '';
    try {
      var url = new URL(String(value), window.location.href);
      if (url.username || url.password || ['https:', 'http:'].indexOf(url.protocol) === -1) return '';
      return url.href;
    } catch (_) { return ''; }
  }
  function formatBytes(value) {
    var bytes = Number(value) || 0;
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
  function showUpdateError(message, payload) {
    updateState.busy = false;
    updateState.payload = payload || updateState.payload;
    updateTitle.textContent = updateState.payload ? '更新未能完成' : '暂时无法检查更新';
    updateNotes.textContent = '';
    updateProgress.hidden = true;
    updateError.textContent = formatError(message);
    updateError.hidden = false;
    var href = downloadUrl(updateState.payload);
    updateManual.href = href || '#';
    updateManual.hidden = !href;
    updateInstall.hidden = true;
    updateBanner.hidden = false;
    checkUpdateButton.disabled = false;
    checkUpdateButton.textContent = '重新检查';
  }
  function showUpdate(payload) {
    var latest = payload.latest_version || payload.latestVersion || payload.version || '';
    var channel = releaseChannel(payload);
    var current = payload.current_version || (getShell() && getShell().version) || '';
    updateState.payload = Object.assign({}, payload, { has_update: true, available: true, latest_version: latest, channel: channel });
    updateTitle.textContent = '发现新版本' + (versionLabel(latest) ? ' ' + versionLabel(latest) : '');
    var lines = Array.isArray(payload.notes_lines) && payload.notes_lines.length ? payload.notes_lines.slice() :
      String(payload.notes || payload.release_notes || '包含功能改进与问题修复。').replace(/\r\n?/g, '\n').split('\n');
    updateNotes.innerHTML = lines.map(function (line, index) {
      return '<span class="update-note-line">' + escapeHTML(line.trim()) + '</span>';
    }).join('');
    updateNotes.scrollTop = 0;
    var badges = '<span class="badge update-channel ' + (channel === 'beta' ? 'beta' : 'stable') + '">' +
      (channel === 'beta' ? '测试版' : '正式版') + '</span>';
    var comparison = current ? '<span>当前 ' + escapeHTML(versionLabel(current)) + ' → ' + escapeHTML(versionLabel(latest)) + '</span>' : '';
    var size = Number(payload.size) > 0 ? '<span>包大小 ' + escapeHTML(formatBytes(payload.size)) + '</span>' : '';
    updateMeta.innerHTML = badges + comparison + size;
    updateMeta.hidden = false;
    document.getElementById('update-dismiss').hidden = payload.force_update === true;
    updateError.hidden = true;
    updateProgress.hidden = true;
    updateProgressBar.style.width = '0%';
    updateInstall.hidden = false;
    updateInstall.disabled = false;
    updateInstall.textContent = payload.force_update === true ? '立即更新（必须）' : '立即更新';
    var href = downloadUrl(updateState.payload);
    updateManual.href = href || '#';
    updateManual.hidden = true;
    updateBanner.hidden = false;
  }
  function setUpdating(value, label) {
    updateState.checking = value;
    checkUpdateButton.disabled = value;
    checkUpdateButton.textContent = value ? '检查中…' : '检查更新';
    if (updateState.payload && !updateState.busy) updateInstall.disabled = value;
    if (value && updateState.payload) updateInstall.textContent = label || '检查中…';
  }
  function setUpToDate(payload) {
    if (updateState.busy) return;
    updateState.payload = null;
    updateBanner.hidden = true;
    updateError.hidden = true;
    updateInstall.hidden = false;
    updateInstall.disabled = false;
    checkUpdateButton.disabled = false;
    checkUpdateButton.textContent = payload && payload.version ? '已是最新' : '检查更新';
  }
  function handleUpdateEvent(payload) {
    var item = payload && payload.result && typeof payload.result === 'object' ? payload.result : (payload || {});
    if (item.status === 'checking') { setUpdating(true); return; }
    if (['downloading', 'installing', 'verifying'].indexOf(item.status) !== -1) {
      if (!updateState.payload) return;
      updateState.busy = true;
      updateBanner.hidden = false;
      var latest = versionLabel(updateState.payload.latest_version || updateState.payload.version);
      updateTitle.textContent = item.status === 'downloading' ? '正在下载' + (latest ? ' ' + latest : '') :
        item.status === 'installing' ? '正在安装更新' : '正在校验更新';
      if (item.status === 'downloading') {
        var percent = Math.max(0, Math.min(100, Number(item.percent) || 0));
        updateNotes.textContent = '已下载 ' + formatBytes(item.downloaded) + (Number(item.total) > 0 ? ' / ' + formatBytes(item.total) : '') + '（' + percent + '%）';
        updateProgress.hidden = false;
        updateProgressBar.style.width = percent + '%';
        updateInstall.textContent = '下载中…';
      } else {
        updateNotes.textContent = item.status === 'installing' ? '下载完成，正在准备安装。安装后客户端将重新启动。' : '正在验证安装包，请稍候。';
        updateProgress.hidden = true;
        updateInstall.textContent = item.status === 'installing' ? '正在安装…' : '校验中…';
      }
      updateInstall.disabled = true;
      checkUpdateButton.disabled = true;
      updateError.hidden = true;
      updateManual.hidden = true;
      return;
    }
    if (item.status === 'installer-opened') {
      updateState.busy = false;
      updateBanner.hidden = false;
      updateTitle.textContent = '更新安装包已打开';
      updateNotes.textContent = '请按系统提示完成安装。';
      updateProgress.hidden = true;
      updateInstall.disabled = false;
      updateInstall.textContent = '重新打开';
      checkUpdateButton.disabled = false;
      checkUpdateButton.textContent = '检查更新';
      updateError.hidden = true;
      var href = downloadUrl(updateState.payload);
      updateManual.href = href || '#';
      updateManual.hidden = !href;
      return;
    }
    if (item.status === 'error' || item.error) { showUpdateError(item.message || item.error, updateState.payload); return; }
    if (item.available === true || item.has_update === true || (item.status === 'ready' && item.available !== false)) {
      setUpdating(false);
      showUpdate(Object.assign({}, item, { server: (item && item.server) || updateServer || '' }));
      return;
    }
    if (item.available === false || item.has_update === false || item.status === 'up-to-date') setUpToDate(item);
  }
  function openDownload(payload) {
    var href = downloadUrl(payload);
    if (!href) return Promise.reject(new Error('更新响应没有有效下载地址'));
    var shell = getShell();
    if (shell && typeof shell.openExternal === 'function') return Promise.resolve(shell.openExternal(href));
    window.open(href, '_blank', 'noopener,noreferrer');
    return Promise.resolve();
  }
  async function requestReleaseFallback(server, channel, generation) {
    var shell = getShell();
    if (!server || !shell) throw new Error('没有可用的服务器连接');
    setUpdating(true);
    try {
      var params = new URLSearchParams({ platform: shell.platform, current_version: shell.version, arch: shell.arch || '', channel: channel });
      var response = await fetch(server.url + '/api/client/releases?' + params.toString(), { cache: 'no-store', credentials: 'omit' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      var result = await response.json();
      var update = result && result.update && typeof result.update === 'object' ? result.update : null;
      if (generation !== updateGeneration) return;
      if (update && update.has_update === true) {
        var artifact = update.artifact || {};
        var href = update.download_url || artifact.download_url || artifact.url || update.store_url || '';
        handleUpdateEvent(Object.assign({}, update, artifact, { status: 'ready', available: true, has_update: true, url: href }));
      } else handleUpdateEvent({ status: 'up-to-date', available: false, has_update: false, version: shell.version });
    } finally { if (generation === updateGeneration) setUpdating(false); }
  }
  async function checkUpdate(server, manual) {
    var shell = getShell();
    if (!shell || updateState.checking || updateState.busy) return;
    var generation = ++updateGeneration;
    // 自动检查永远只查正式版；测试版仅在用户手动检查且打开偏好时请求。
    var channel = manual === true && betaPreference ? 'beta' : 'stable';
    updateServer = server ? server.url : '';
    setUpdating(true);
    try {
      if (typeof shell.checkShellUpdate !== 'function') throw Object.assign(new Error('当前平台不支持检查更新'), { code: 'unsupported' });
      var payload;
      try { payload = await shell.checkShellUpdate(nativeServer(server, channel), channel); }
      catch (error) { if (!isUnsupported(error)) throw error; return await requestReleaseFallback(server, channel, generation); }
      if (generation !== updateGeneration) return;
      handleUpdateEvent(payload);
    } catch (error) {
      if (generation !== updateGeneration) return;
      if (updateState.payload) showUpdateError(error);
      else {
        setUpdating(false);
        checkUpdateButton.textContent = '检查失败，重试';
        checkUpdateButton.title = formatError(error);
      }
    } finally { if (generation === updateGeneration) setUpdating(false); }
  }
  function maybeAutoCheck(server) {
    if (!getShell() || autoCheckStarted || !server || server.id !== activeId) return;
    autoCheckStarted = true;
    checkUpdate(server, false);
  }
  async function installUpdate() {
    var shell = getShell();
    var payload = updateState.payload;
    if (!payload || updateState.busy) return;
    updateState.busy = true;
    updateState.checking = false;
    updateError.hidden = true;
    updateManual.hidden = true;
    updateProgress.hidden = true;
    updateTitle.textContent = '正在准备更新…';
    updateNotes.textContent = '请保持客户端开启，更新完成后将自动安装。';
    updateInstall.disabled = true;
    updateInstall.textContent = '准备中…';
    checkUpdateButton.disabled = true;
    try {
      try {
        if (!shell || typeof shell.installShellUpdate !== 'function') throw Object.assign(new Error('当前平台不支持自动安装'), { code: 'unsupported' });
        var res = await shell.installShellUpdate(payload);
        if (res && res.status === 'requested') {
          updateTitle.textContent = '更新已请求';
          updateNotes.textContent = '正在等待客户端下载，请保持应用开启。';
          updateInstall.textContent = '等待下载…';
          return;
        }
        updateState.busy = false;
        updateInstall.disabled = false;
        updateInstall.textContent = '立即更新';
        checkUpdateButton.disabled = false;
      } catch (error) {
        if (!isUnsupported(error) || !downloadUrl(payload)) throw error;
        updateState.busy = false;
        updateInstall.disabled = false;
        updateInstall.textContent = '立即更新';
        checkUpdateButton.disabled = false;
        showUpdate(payload);
        await openDownload(payload);
      }
    } catch (error) { showUpdateError(error, payload); }
  }
  function updateNativeStatus() {
    var shell = getShell();
    var mobile = shell && ['android', 'ios', 'harmony'].indexOf(shell.platform) !== -1;
    nativeVersion.textContent = shell ? 'CrewDeck ' + (mobile ? '客户端 ' : '桌面版 ') + versionLabel(shell.version) : '网页预览';
    checkUpdateButton.hidden = !shell;
  }
  function setProbe(server, state) {
    probes.set(server.id, Object.assign({}, probes.get(server.id), state));
    render();
  }
  function probe(server) {
    var previous = probes.get(server.id) || {};
    if (previous.controller) previous.controller.abort();
    var controller = new AbortController();
    setProbe(server, { state: 'checking', latency: null, controller: controller });
    var started = performance.now();
    var timer = setTimeout(function () { controller.abort(); }, 6000);
    fetch(server.url + '/api/health', { cache: 'no-store', signal: controller.signal, credentials: 'omit' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        setProbe(server, { state: 'ok', latency: Math.max(1, Math.round(performance.now() - started)) });
        maybeAutoCheck(server);
      })
      .catch(function (error) {
        if (error.name === 'AbortError' && previous.controller) return;
        setProbe(server, { state: 'fail', latency: null });
      })
      .finally(function () { clearTimeout(timer); });
  }
  function probeMeta(server) {
    var state = probes.get(server.id);
    if (!state || state.state === 'idle') return '<span class="status">等待检测</span>';
    if (state.state === 'checking') return '<span class="status checking">正在检测…</span>';
    if (state.state === 'ok') return '<span class="status ok">可连接 · ' + state.latency + ' ms</span>';
    return isLocalUrl(server.url) ? '<span class="status fail">本机服务暂未就绪</span>' :
      '<span class="status fail">暂未连通（请确认服务器已启动并填写正确地址）</span>';
  }
  function render() {
    var firstRun = isStartupMode();
    document.title = firstRun ? '选择 CrewDeck 工作台' : '切换 CrewDeck 工作台';
    document.querySelector('h1').textContent = firstRun ? '选择工作台' : '切换工作台';
    document.querySelector('.subtitle').textContent = firstRun ?
      '使用本机内置引擎运行本地 CLI，或连接已部署的远程 VPS' : '在本机与远程 VPS 之间切换。';
    document.getElementById('servers-title').textContent = firstRun ? '选择入口' : '已保存工作台';
    startupOptions.hidden = !firstRun;
    savedServers.hidden = firstRun;
    addServerButton.hidden = firstRun;
    quickLocal.hidden = firstRun || servers.some(function (server) { return isLocalUrl(server.url); });
    document.getElementById('empty').hidden = servers.length !== 0;
    list.innerHTML = servers.map(function (server) {
      var active = server.id === activeId;
      return '<article class="server' + (active ? ' active' : '') + '" data-id="' + escapeHTML(server.id) + '">' +
        '<div class="server-main" role="button" tabindex="0" aria-label="进入 ' + escapeHTML(server.name) + '">' +
        '<div class="server-name">' + escapeHTML(server.name) + (active ? '<span class="badge current">当前</span>' : '') +
        (server.recommended ? '<span class="badge">推荐</span>' : '') + '</div>' +
        '<p class="server-description">' + escapeHTML(server.desc || '自定义连接地址') + '</p>' +
        '<div class="server-url" title="' + escapeHTML(server.url) + '">' + escapeHTML(server.url) + '</div>' +
        '<div class="server-meta">' + probeMeta(server) + '</div></div>' +
        '<div class="server-actions"><button class="button primary action-enter" data-action="switch" type="button">' +
        (connectingId === server.id ? '连接中…' : '进入') + '</button>' +
        '<button class="button" data-action="probe" type="button">重测</button>' +
        '<button class="button ghost" data-action="edit" type="button" aria-label="编辑 ' + escapeHTML(server.name) + '">编辑</button></div></article>';
    }).join('');
  }
  function setMode(mode, applyValues) {
    editorMode = mode === 'local' ? 'local' : 'vps';
    document.querySelectorAll('.mode-button[data-mode]').forEach(function (button) {
      var selected = button.dataset.mode === editorMode;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    if (applyValues === false) { modeHint.textContent = MODE_HINTS[editorMode]; return; }
    var name = nameInput.value.trim();
    var url = urlInput.value.trim();
    if (editorMode === 'local') {
      if (!url || url === VPS_URL) urlInput.value = LOCAL_URL;
      if (!name || name === VPS_NAME) nameInput.value = PRESETS[0].name;
    } else {
      if (!editingId && url === LOCAL_URL) { urlInput.value = ''; urlInput.placeholder = VPS_URL; }
      if (!name || name === PRESETS[0].name) nameInput.value = VPS_NAME;
    }
    modeHint.textContent = MODE_HINTS[editorMode];
  }
  function openEditor(server, intent) {
    clearPageError();
    editingId = server ? server.id : null;
    editorIntent = intent || 'add';
    editor.hidden = false;
    document.getElementById('editor-title').textContent = server ? '编辑连接方式' : (editorIntent === 'connect' ? '连接远程 VPS' : '添加连接方式');
    nameInput.value = server ? server.name : (editorIntent === 'connect' ? VPS_NAME : '');
    urlInput.value = server ? server.url : '';
    urlInput.placeholder = VPS_URL;
    deleteButton.hidden = !server;
    saveServerButton.textContent = editorIntent === 'connect' ? '保存并连接' : '保存';
    var mode = server ? (isLocalUrl(server.url) ? 'local' : 'vps') : 'vps';
    setMode(mode, false);
    nameInput.focus();
  }
  function closeEditor() { editor.hidden = true; editingId = null; editorIntent = 'add'; form.reset(); }
  function localWorkbench() {
    return { id: 'preset-local', name: '本机工作台', url: LOCAL_URL, desc: PRESETS[0].desc, recommended: true };
  }
  async function startLocalWorkbench(button) {
    if (connectingId) return;
    var server = localWorkbench();
    servers = servers.filter(function (item) { return item.id !== server.id; });
    servers.unshift(server);
    button.disabled = true;
    button.textContent = '正在启动本机工作台…';
    try { await enter(server); }
    finally {
      button.disabled = false;
      button.textContent = '使用本机工作台';
    }
  }
  function connectRemoteWorkbench(server) {
    servers.push(server);
    activeId = server.id;
    closeEditor();
    render();
    return enter(server);
  }
  async function enter(server) {
    clearPageError();
    connectingId = server.id;
    activeId = server.id;
    save();
    render();
    try {
      await hydratePromise;
      await persistNative();
      if (window.__TAURI_INTERNALS__) return await nativeInvoke('tailai_connect_server', { serverId: server.id });
      window.location.assign(server.url + '/');
    } catch (error) {
      connectingId = '';
      render();
      showPageError('连接失败：' + formatError(error));
    }
  }
  function commitAndProbe() {
    save();
    closeEditor();
    render();
    persistNative().catch(function (error) { showPageError('保存失败：' + formatError(error)); });
    if (!isStartupMode()) servers.filter(function (server) { return server.id === activeId; }).forEach(probe);
  }
  function bind() {
    checkUpdateButton.addEventListener('click', function () {
      checkUpdate(servers.find(function (item) { return item.id === activeId; }) || servers[0], true);
    });
    var betaToggle = document.getElementById('beta-updates');
    betaToggle.checked = betaPreference;
    betaToggle.addEventListener('change', function () {
      betaPreference = betaToggle.checked;
      saveBetaPreference();
    });
    updateInstall.addEventListener('click', function () { installUpdate(); });
    document.getElementById('update-dismiss').addEventListener('click', function () {
      if (updateState.payload && updateState.payload.force_update === true) return;
      updateBanner.hidden = true;
    });
    updateManual.addEventListener('click', function (event) {
      event.preventDefault();
      openDownload(updateState.payload).catch(function (error) { showUpdateError(error, updateState.payload); });
    });
    document.getElementById('close-page-error').addEventListener('click', clearPageError);
    addServerButton.addEventListener('click', function () { openEditor(null); });
    startLocalButton.addEventListener('click', function () { startLocalWorkbench(startLocalButton); });
    startRemoteButton.addEventListener('click', function () { openEditor(null, 'connect'); });
    switchLocalButton.addEventListener('click', function () { startLocalWorkbench(switchLocalButton); });
    document.getElementById('close-editor').addEventListener('click', closeEditor);
    document.getElementById('cancel-edit').addEventListener('click', closeEditor);
    document.querySelectorAll('.mode-button[data-mode]').forEach(function (button) {
      button.addEventListener('click', function () { setMode(button.dataset.mode); });
    });
    document.getElementById('restore-defaults').addEventListener('click', function () {
      servers = clonePresets();
      activeId = PRESETS[0].id;
      commitAndProbe();
    });
    deleteButton.addEventListener('click', function () {
      if (!editingId) return;
      servers = servers.filter(function (item) { return item.id !== editingId; });
      activeId = activeFrom(activeId);
      commitAndProbe();
    });
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      try {
        var name = nameInput.value.trim();
        if (!name) throw new Error('请填写显示名称');
        var url = normalizeUrl(urlInput.value);
        var server = { id: editingId || createId(), name: name, url: url, desc: url === LOCAL_URL ? PRESETS[0].desc : '自定义连接地址', recommended: false };
        if (editingId) servers = servers.map(function (item) { return item.id === editingId ? server : item; });
        if (editorIntent === 'connect' && !editingId) connectRemoteWorkbench(server);
        else {
          if (!editingId) servers.push(server);
          if (!activeId) activeId = server.id;
          commitAndProbe();
        }
      } catch (error) { showPageError(error); }
    });
    list.addEventListener('click', function (event) {
      var button = event.target.closest('button[data-action]');
      var article = event.target.closest('article[data-id]');
      if (!article) return;
      var server = servers.find(function (item) { return item.id === article.dataset.id; });
      if (!server) return;
      if (!button) { enter(server); return; }
      if (button.dataset.action === 'probe') { clearPageError(); probe(server); }
      if (button.dataset.action === 'switch') enter(server);
      if (button.dataset.action === 'edit') openEditor(server);
    });
    list.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      var main = event.target.closest('.server-main');
      if (!main) return;
      event.preventDefault();
      var article = main.closest('article[data-id]');
      var server = servers.find(function (item) { return item.id === article.dataset.id; });
      if (server) enter(server);
    });
    window.addEventListener('online', function () {
      var active = servers.find(function (server) { return server.id === activeId; });
      if (active) probe(active);
    });
    window.addEventListener('storage', function (event) {
      if (window.__TAURI_INTERNALS__) return;
      if (event.key !== STORAGE_KEY && event.key !== ACTIVE_KEY) return;
      var stored = hasStoredServers() ? readJSON(STORAGE_KEY, []) : [];
      replaceServers(stored, readActive());
      persistNative().catch(function (error) { showPageError(error); });
    });
    var darkPreference = window.matchMedia('(prefers-color-scheme: dark)');
    if (darkPreference.addEventListener) darkPreference.addEventListener('change', function (event) {
      var preference = 'system';
      try { preference = localStorage.getItem('tailai_theme') || 'system'; } catch (_) {}
      if (preference === 'system') applyTheme(event.matches ? 'dark' : 'light', false);
    });
    window.__tailaiNativeEvent = function (type, payload) {
      if (type === 'native-ready') {
        nativeReadyPayload = payload || null;
        if (payload && (payload.theme === 'dark' || payload.theme === 'light')) {
          try { localStorage.setItem('tailai_theme', payload.theme); } catch (_) {}
          applyTheme(payload.theme, false);
        }
        updateNativeStatus();
        var healthy = servers.find(function (server) { return server.id === activeId && probes.get(server.id) && probes.get(server.id).state === 'ok'; });
        maybeAutoCheck(healthy);
        return;
      }
      if (type === 'updater' || type === 'shell-update') handleUpdateEvent(payload);
    };
  }

  try {
    var stored = window.__TAURI_INTERNALS__ ? null : readJSON(STORAGE_KEY, null);
    if (Array.isArray(stored)) servers = parseServers(stored);
  } catch (_) { servers = []; }
  activeId = window.__TAURI_INTERNALS__ ? '' : activeFrom(readActive());
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', false);
  bind();
  render();
  if (!window.__TAURI_INTERNALS__ && !isStartupMode()) servers.filter(function (server) { return server.id === activeId; }).forEach(probe);
  updateNativeStatus();
  hydratePromise = hydrateFromNative();
  window.TailAIConnect = {
    reload: function () {
      if (window.__TAURI_INTERNALS__) return hydrateFromNative();
      servers = hasStoredServers() ? parseServers(readJSON(STORAGE_KEY, [])) : [];
      activeId = activeFrom(readActive());
      render();
      updateGeneration += 1;
      if (!isStartupMode()) servers.filter(function (server) { return server.id === activeId; }).forEach(probe);
    }
  };
})();
