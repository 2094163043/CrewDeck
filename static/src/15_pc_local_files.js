  // 本机导入会话的随行文档与按需读取单文件界面。
  const threadLocalFilesCache = new Map();
  const threadLocalFilesView = new Map();
  const threadLocalFilesInflight = new Map();
  const threadLocalFilesBoundMounts = new WeakSet();
  let threadLocalFilesActiveId = '';
  let threadLocalFilesRequestSeq = 0;
  let threadLocalFilesModalKeyBound = false;
  let threadLocalFilesBrowserState = null;
  let threadLocalFilesArtifactText = '';
  let threadLocalFilesModalKind = '';

  // 读取全局应用状态，兼容独立沙箱加载。
  function tlfAppState() {
    return typeof state !== 'undefined' && state ? state : null;
  }

  // 读取全局提示函数，缺失时静默降级。
  function tlfToast(message) {
    try {
      if (typeof showToast === 'function') showToast(String(message || ''));
    } catch (_) {}
  }

  // 统一请求封装，优先走应用统一 apiFetch。
  function tlfApi(path, options = {}) {
    if (typeof apiFetch === 'function') return apiFetch(path, options);
    const init = Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {});
    return fetch(path, init).then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail || data.error || `请求失败（${response.status}）`);
      }
      return data;
    });
  }

  // HTML 转义，避免文件名与文档内容破坏结构。
  function tlfEscape(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 统一相对路径分隔符，便于比较与提交。
  function tlfNormalizeRelPath(value) {
    return String(value == null ? '' : value)
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+/g, '/')
      .replace(/^\/+/, '');
  }

  // 将字节数格式化为紧凑易读文本。
  function tlfFormatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  // 获取当前站点源地址，用于生成电脑端升级命令。
  function tlfCurrentOrigin() {
    try {
      if (typeof location !== 'undefined' && location) {
        if (location.origin) return String(location.origin);
        if (location.protocol && location.host) return `${location.protocol}//${location.host}`;
      }
    } catch (_) {}
    return '';
  }

  // 生成 Windows 本机升级命令：令牌从同目录 config.json 动态读取，零明文密钥。
  function buildThreadLocalUpgradeCommand() {
    const origin = tlfCurrentOrigin();
    const addonUrl = `${origin}/api/pc/agent/file-addon.py`;
    return `$cfg = Get-Content .\\config.json -Raw | ConvertFrom-Json; $token = if ($cfg.token) { $cfg.token } elseif ($cfg.pc_token) { $cfg.pc_token } else { $cfg.sync_token }; Invoke-WebRequest -Uri "${addonUrl}" -Headers @{ 'X-TailAI-PC-Token' = $token } -OutFile .\\pc_agent_file_addon.py; python .\\pc_agent_file_addon.py --install .\\tailai_pc_agent.py`;
  }

  // 复制文本，兼容安全上下文与旧浏览器降级。
  async function tlfCopyText(text) {
    const content = String(text == null ? '' : text);
    if (!content) return false;
    try {
      if (typeof copyTextSafe === 'function') {
        const ok = await copyTextSafe(content);
        if (ok) return true;
      }
    } catch (_) {}
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(content);
        return true;
      }
    } catch (_) {}
    try {
      if (typeof document === 'undefined' || !document.body) return false;
      const area = document.createElement('textarea');
      area.value = content;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.top = '-9999px';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      if (typeof area.focus === 'function') area.focus();
      if (typeof area.select === 'function') area.select();
      if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, content.length);
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      if (area.remove) area.remove();
      else if (area.parentNode && area.parentNode.removeChild) area.parentNode.removeChild(area);
      if (ok) return true;
    } catch (_) {}
    return false;
  }

  // 复制按钮绿勾微反馈。
  function tlfFlashCopied(button, fallbackLabel = '') {
    if (!button) return;
    const label = button.getAttribute('data-tlf-label') || fallbackLabel || button.textContent || '';
    button.textContent = '✓ 已复制';
    if (button.classList) button.classList.add('is-copied');
    setTimeout(() => {
      try {
        button.textContent = label;
        if (button.classList) button.classList.remove('is-copied');
      } catch (_) {}
    }, 1400);
  }

  // 提取事件中的最近可点击动作节点，兼容极简 DOM 桩环境。
  function tlfFindActionNode(node, boundary) {
    let current = node;
    while (current) {
      if (current.getAttribute && current.getAttribute('data-tlf-action')) return current;
      if (current === boundary) break;
      current = current.parentNode || current.parentElement || null;
    }
    return null;
  }

  // 在本机接力会话的输入区动态挂载容器，不复用附件列表以免被重绘清空。
  function ensureThreadLocalFilesMount() {
    if (typeof document === 'undefined' || !document) return null;
    let el = null;
    if (typeof $ === 'function') el = $('threadLocalFiles');
    if (!el && typeof document.getElementById === 'function') el = document.getElementById('threadLocalFiles');
    if (!el) {
      const host = typeof document.querySelector === 'function' ? document.querySelector('.composer-island') : null;
      if (!host) return null;
      el = document.createElement('div');
      el.id = 'threadLocalFiles';
      el.className = 'thread-local-files';
      el.hidden = true;
      const hint = typeof document.getElementById === 'function' ? document.getElementById('pcHandoffFileHint') : null;
      if (hint && hint.parentNode && typeof hint.parentNode.insertBefore === 'function') {
        hint.parentNode.insertBefore(el, hint);
      } else if (typeof host.prepend === 'function') {
        host.prepend(el);
      } else if (typeof host.insertBefore === 'function' && host.firstChild) {
        host.insertBefore(el, host.firstChild);
      } else if (typeof host.appendChild === 'function') {
        host.appendChild(el);
      }
    }
    if (el && !threadLocalFilesBoundMounts.has(el)) {
      if (typeof el.addEventListener === 'function') el.addEventListener('click', onThreadLocalFilesClick);
      threadLocalFilesBoundMounts.add(el);
    }
    return el;
  }

  // 将接口返回整理为稳定的前端状态对象。
  function normalizeThreadLocalCapsule(threadId, data) {
    if (!data || data.has_capsule !== true) {
      return { ok: true, has_capsule: false, thread_id: String(threadId || '') };
    }
    const artifacts = Array.isArray(data.artifacts_meta)
      ? data.artifacts_meta.filter((item) => item && typeof item === 'object').map((item) => ({
          name: String(item.name || ''),
          bytes: Number(item.bytes) || 0,
          mtime: Number(item.mtime) || 0,
        }))
      : [];
    const referenced = Array.isArray(data.referenced_files)
      ? data.referenced_files.filter((item) => item && typeof item === 'object').map((item) => ({
          path: String(item.path || ''),
          kind: String(item.kind || ''),
          reason: String(item.reason || ''),
        }))
      : [];
    const pulled = Array.isArray(data.pulled_files)
      ? data.pulled_files.filter((item) => item && typeof item === 'object').map((item) => {
          const uploadRel = String(item.upload_rel_path || '');
          return {
            name: String(item.name || ''),
            source_rel_path: String(item.source_rel_path || ''),
            upload_rel_path: uploadRel,
            preview_url: String(item.preview_url || (uploadRel ? `/api/threads/${encodeURIComponent(threadId)}/uploads/${uploadRel}` : '')),
            size: Number(item.size) || 0,
            mtime: Number(item.mtime) || 0,
            fetched_at: Number(item.fetched_at) || 0,
            cached_on_cloud: item.cached_on_cloud === true,
          };
        })
      : [];
    const quotaRaw = data.quota && typeof data.quota === 'object' ? data.quota : {};
    return {
      ok: true,
      has_capsule: true,
      thread_id: String(data.thread_id || threadId || ''),
      host_label: String(data.host_label || ''),
      source_workspace_name: String(data.source_workspace_name || ''),
      host_online: Boolean(data.host_online),
      ws_connected: Boolean(data.ws_connected),
      can_fetch_files: Boolean(data.can_fetch_files),
      agent_upgrade_needed: Boolean(data.agent_upgrade_needed),
      artifacts_meta: artifacts,
      artifacts_omitted: Number(data.artifacts_omitted) || 0,
      referenced_files: referenced,
      pulled_files: pulled,
      quota: {
        max_total_bytes: Number(quotaRaw.max_total_bytes) || 512 * 1024 * 1024,
        max_file_bytes: Number(quotaRaw.max_file_bytes) || 20 * 1024 * 1024,
        ttl_days: Number(quotaRaw.ttl_days) || 7,
      },
    };
  }

  // 取出已被云端拉取路径，避免引用区重复展示。
  function tlfPendingReferencedFiles(snapshot) {
    const pulledPaths = new Set(
      (Array.isArray(snapshot.pulled_files) ? snapshot.pulled_files : [])
        .map((item) => tlfNormalizeRelPath(item.source_rel_path || ''))
        .filter(Boolean),
    );
    return (Array.isArray(snapshot.referenced_files) ? snapshot.referenced_files : []).filter((item) => {
      const rel = tlfNormalizeRelPath(item && item.path ? item.path : '');
      return rel && !pulledPaths.has(rel);
    });
  }

  // 计算顶栏状态点样式与文案。
  function tlfStatusInfo(snapshot) {
    if (snapshot.can_fetch_files) return { cls: 'is-ok', text: '本机在线 · 可按需取件' };
    if (snapshot.agent_upgrade_needed) return { cls: 'is-warn', text: '本机在线 · 待更新取件插件' };
    return { cls: 'is-offline', text: '本机离线 · 可看已同步文档' };
  }

  // 不可拉取时的统一中文原因。
  function tlfDisabledReason(snapshot) {
    if (snapshot.agent_upgrade_needed) return '请先按下方指引更新电脑端取件插件';
    if (!snapshot.can_fetch_files) return '本机当前离线，连上电脑后可拉取文件';
    return '';
  }

  // 获取或初始化单个会话的展开状态，首次发现可操作文件时自动展开。
  function tlfViewFor(threadId, snapshot) {
    let view = threadLocalFilesView.get(threadId);
    if (!view) {
      const hasActionable = Boolean(
        snapshot.agent_upgrade_needed
        || (Array.isArray(snapshot.referenced_files) && snapshot.referenced_files.length)
        || (Array.isArray(snapshot.pulled_files) && snapshot.pulled_files.length),
      );
      view = { expanded: hasActionable, userToggled: false };
      threadLocalFilesView.set(threadId, view);
    }
    return view;
  }

  // 渲染随行文档、云端文件、本机引用文件与升级指引。
  function renderThreadLocalFiles(el, threadId, snapshot) {
    if (!el) return;
    if (!snapshot || snapshot.has_capsule !== true) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const view = tlfViewFor(threadId, snapshot);
    const status = tlfStatusInfo(snapshot);
    const artifacts = Array.isArray(snapshot.artifacts_meta) ? snapshot.artifacts_meta : [];
    const pulled = Array.isArray(snapshot.pulled_files) ? snapshot.pulled_files : [];
    const pendingRefs = tlfPendingReferencedFiles(snapshot);
    const canFetch = Boolean(snapshot.can_fetch_files);
    const disabledReason = tlfDisabledReason(snapshot);
    const workspace = snapshot.source_workspace_name || snapshot.host_label || '本机目录';
    const omitted = Number(snapshot.artifacts_omitted) || 0;
    const quota = snapshot.quota || {};
    const ttlDays = Number(quota.ttl_days) || 7;
    const maxTotalMb = Math.round((Number(quota.max_total_bytes) || 512 * 1024 * 1024) / 1048576);
    const maxFileMb = Math.max(1, Math.round((Number(quota.max_file_bytes) || 20 * 1024 * 1024) / 1048576));

    const docSection = artifacts.length ? `
      <section class="tlf-section">
        <div class="tlf-section-head">
          <span>随行文档</span>
          ${omitted > 0 ? `<small>另有 ${omitted} 份未随行</small>` : ''}
        </div>
        <div class="tlf-chip-row">
          ${artifacts.map((item) => {
            const name = String(item.name || '');
            const extRaw = name.includes('.') ? name.split('.').pop() : 'md';
            const ext = String(extRaw || 'md').slice(0, 4).toUpperCase();
            return `<button type="button" class="tlf-chip tlf-doc-chip" data-tlf-action="open-doc" data-name="${tlfEscape(name)}" title="${tlfEscape(name)}">
              <span class="tlf-chip-ext">${tlfEscape(ext)}</span>
              <span class="tlf-chip-label">${tlfEscape(name)}</span>
              <span class="tlf-chip-meta">${tlfEscape(tlfFormatBytes(item.bytes))}</span>
            </button>`;
          }).join('')}
        </div>
      </section>` : '';

    const pulledSection = pulled.length ? `
      <section class="tlf-section">
        <div class="tlf-section-head">
          <span>已在云端文件</span>
          <small>云端临时区保留 ${ttlDays} 天</small>
        </div>
        <div class="tlf-chip-row">
          ${pulled.map((item) => {
            const cached = item.cached_on_cloud === true;
            const name = String(item.name || item.source_rel_path || '未命名文件');
            const rel = tlfNormalizeRelPath(item.source_rel_path || '');
            const title = String(item.source_rel_path || name);
            if (cached) {
              return `<div class="tlf-file-chip is-cached">
                <button type="button" class="tlf-file-open" data-tlf-action="open-cloud-file" data-url="${tlfEscape(item.preview_url || '')}" title="${tlfEscape(title)}">
                  <span class="tlf-badge is-ok">已在云端</span>
                  <span class="tlf-file-name">${tlfEscape(name)}</span>
                  <span class="tlf-file-size">${tlfEscape(tlfFormatBytes(item.size))}</span>
                </button>
                ${canFetch ? `<button type="button" class="tlf-icon-btn tlf-refresh-btn" data-tlf-action="fetch-file" data-rel-path="${tlfEscape(rel)}" data-force="1" data-tlf-label="↻" title="重新拉取最新版本" aria-label="重新拉取最新版本">↻</button>` : ''}
              </div>`;
            }
            return `<div class="tlf-file-chip is-expired">
              <span class="tlf-badge is-warn">缓存已过期</span>
              <span class="tlf-file-name" title="${tlfEscape(title)}">${tlfEscape(name)}</span>
              <span class="tlf-file-size">${tlfEscape(tlfFormatBytes(item.size))}</span>
              <button type="button" class="tlf-btn tlf-btn-sm" data-tlf-action="fetch-file" data-rel-path="${tlfEscape(rel)}" data-tlf-label="重新拉取" ${canFetch ? '' : `disabled title="${tlfEscape(disabledReason)}"`}>重新拉取</button>
            </div>`;
          }).join('')}
        </div>
        ${!canFetch && disabledReason ? `<div class="tlf-note">${tlfEscape(disabledReason)}</div>` : ''}
      </section>` : '';

    const refSection = pendingRefs.length ? `
      <section class="tlf-section">
        <div class="tlf-section-head">
          <span>本机引用文件</span>
          <small>按需拉取后云端对话可直接读取</small>
        </div>
        <div class="tlf-chip-row">
          ${pendingRefs.map((item) => {
            const original = String(item.path || '');
            const rel = tlfNormalizeRelPath(original);
            return `<div class="tlf-ref-item">
              <span class="tlf-ref-path" title="${tlfEscape(original)}">${tlfEscape(original)}</span>
              <button type="button" class="tlf-btn tlf-btn-sm" data-tlf-action="fetch-file" data-rel-path="${tlfEscape(rel)}" data-tlf-label="拉取" ${canFetch ? '' : `disabled title="${tlfEscape(disabledReason)}"`}>拉取</button>
            </div>`;
          }).join('')}
        </div>
        ${!canFetch && disabledReason ? `<div class="tlf-note">${tlfEscape(disabledReason)}</div>` : ''}
      </section>` : '';

    const upgradeBanner = snapshot.agent_upgrade_needed ? `
      <div class="tlf-upgrade-banner">
        <div class="tlf-upgrade-copy">
          <strong>电脑端取件插件需要更新</strong>
          <span>更新后即可按需拉取本机文件，无需把整盘同步到云端。</span>
        </div>
        <div class="tlf-upgrade-actions">
          <button type="button" class="tlf-btn tlf-btn-primary" data-tlf-action="copy-upgrade" data-tlf-label="复制升级命令">复制升级命令</button>
          <button type="button" class="tlf-btn" data-tlf-action="upgrade-help">查看升级说明</button>
        </div>
      </div>` : '';

    const hasBodyContent = Boolean(artifacts.length || pulled.length || pendingRefs.length || snapshot.agent_upgrade_needed);
    const bodyHtml = hasBodyContent
      ? `${upgradeBanner}${docSection}${pulledSection}${refSection}`
      : `<div class="tlf-empty">暂无可查看的随行文档或引用文件</div>`;

    el.innerHTML = `<div class="tlf-shell">
      <div class="tlf-summary">
        <div class="tlf-summary-main">
          <span class="tlf-source" title="${tlfEscape(workspace)}">本机接力 · ${tlfEscape(workspace)}</span>
          <span class="tlf-status"><span class="tlf-dot ${status.cls}" aria-hidden="true"></span>${tlfEscape(status.text)}</span>
          <span class="tlf-counts">随行文档 <b>${artifacts.length}</b> · 已拉取 <b>${pulled.length}</b> · 引用 <b>${pendingRefs.length}</b></span>
        </div>
        <div class="tlf-summary-actions">
          ${canFetch ? '<button type="button" class="tlf-btn tlf-btn-sm tlf-browse-btn" data-tlf-action="browse-local">浏览本机目录</button>' : ''}
          <button type="button" class="tlf-icon-btn tlf-toggle-btn" data-tlf-action="toggle-expand" aria-expanded="${view.expanded ? 'true' : 'false'}" aria-label="${view.expanded ? '收起文件列表' : '展开文件列表'}" title="${view.expanded ? '收起文件列表' : '展开文件列表'}">
            <span class="tlf-chevron${view.expanded ? ' is-open' : ''}" aria-hidden="true">▾</span>
          </button>
        </div>
      </div>
      <div class="tlf-body"${view.expanded ? '' : ' hidden'}>
        ${bodyHtml}
        <div class="tlf-footnote">本机文件按需只读取到云端临时区，总量上限 ${maxTotalMb} MB，${ttlDays} 天未用自动清理。</div>
      </div>
    </div>`;
    el.hidden = false;
  }

  // 将刚拉取成功的文件合并进当前会话缓存。
  function applyThreadLocalFetchedRecord(threadId, result, fallbackRelPath) {
    const cached = threadLocalFilesCache.get(threadId);
    if (!cached || cached.has_capsule !== true) return;
    const sourcePath = tlfNormalizeRelPath(result.source_rel_path || fallbackRelPath || '');
    const uploadRel = String(result.upload_rel_path || '');
    const record = {
      name: String(result.name || sourcePath.split('/').pop() || '未命名文件'),
      source_rel_path: sourcePath,
      upload_rel_path: uploadRel,
      preview_url: String(result.preview_url || `/api/threads/${encodeURIComponent(threadId)}/uploads/${uploadRel}`),
      size: Number(result.size) || 0,
      mtime: Number(result.mtime) || 0,
      fetched_at: Number(result.fetched_at) || Date.now() / 1000,
      cached_on_cloud: result.cached_on_cloud !== false,
    };
    const list = Array.isArray(cached.pulled_files) ? cached.pulled_files.slice() : [];
    const index = list.findIndex((item) => tlfNormalizeRelPath(item.source_rel_path || '') === sourcePath);
    if (index >= 0) list[index] = record;
    else list.push(record);
    cached.pulled_files = list;
    threadLocalFilesCache.set(threadId, cached);
  }

  // 后台静默刷新随行资料，按请求序号防止切换会话时竞态串台。
  async function refreshThreadLocalCapsule(threadId, options = {}) {
    const tid = String(threadId || '');
    if (!tid) return null;
    const existing = threadLocalFilesInflight.get(tid);
    if (existing && !options.force) return existing;
    if (existing && options.force) {
      try { await existing; } catch (_) {}
    }
    const seq = ++threadLocalFilesRequestSeq;
    let task;
    task = (async () => {
      try {
        const data = await tlfApi(`/api/threads/${encodeURIComponent(tid)}/pc-capsule`, { silent: true });
        if (!data || typeof data !== 'object') return null;
        const normalized = normalizeThreadLocalCapsule(tid, data);
        threadLocalFilesCache.set(tid, normalized);
        if (seq === threadLocalFilesRequestSeq && threadLocalFilesActiveId === tid) {
          const el = ensureThreadLocalFilesMount();
          if (el) {
            if (normalized.has_capsule === false) {
              el.hidden = true;
              el.innerHTML = '';
            } else {
              renderThreadLocalFiles(el, tid, normalized);
            }
          }
        }
        if (threadLocalFilesBrowserState && threadLocalFilesBrowserState.tid === tid) {
          renderThreadLocalBrowserModal();
        }
        return normalized;
      } catch (_) {
        return null;
      } finally {
        if (threadLocalFilesInflight.get(tid) === task) threadLocalFilesInflight.delete(tid);
      }
    })();
    threadLocalFilesInflight.set(tid, task);
    return task;
  }

  // 会话激活或切换时同步界面：有缓存先渲染，再后台刷新。
  function syncThreadLocalFilesUI(threadId) {
    const el = ensureThreadLocalFilesMount();
    if (!el) return;
    const appState = tlfAppState();
    const isPcMode = Boolean(appState && appState.activePcSessionId);
    const explicitId = typeof threadId === 'string' ? threadId : '';
    const tid = isPcMode ? '' : String(
      explicitId || (appState && (appState.currentThreadId || appState.activeThreadId)) || '',
    );
    const previousActive = threadLocalFilesActiveId;
    if (!tid) {
      threadLocalFilesActiveId = '';
      threadLocalFilesRequestSeq += 1;
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const cached = threadLocalFilesCache.get(tid);
    if (cached && cached.has_capsule === false) {
      threadLocalFilesActiveId = tid;
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    threadLocalFilesActiveId = tid;
    if (cached) renderThreadLocalFiles(el, tid, cached);
    else {
      el.hidden = true;
      el.innerHTML = '';
    }
    const switching = previousActive !== tid;
    if ((switching || !cached) && !threadLocalFilesInflight.has(tid)) {
      refreshThreadLocalCapsule(tid, { force: false });
    }
  }

  // 标记拉取按钮进入加载态。
  function tlfSetButtonLoading(button, label) {
    if (!button) return;
    button.disabled = true;
    if (button.classList) button.classList.add('is-loading');
    button.setAttribute('aria-busy', 'true');
    button.textContent = label;
  }

  // 请求按需拉取单个文件并更新云端临时区视图。
  async function fetchThreadLocalFile(threadId, relPath, options = {}) {
    const tid = String(threadId || '');
    const rel = tlfNormalizeRelPath(relPath || '');
    if (!tid || !rel) return null;
    const button = options.button || null;
    const force = Boolean(options.force);
    const restoreLabel = options.restoreLabel || button?.getAttribute?.('data-tlf-label') || (force ? '↻' : '拉取');
    tlfSetButtonLoading(button, force ? '刷新中…' : '拉取中…');
    try {
      const result = await tlfApi(`/api/threads/${encodeURIComponent(tid)}/pc-files/fetch`, {
        method: 'POST',
        silent: true,
        body: JSON.stringify({ rel_path: rel, force }),
      });
      if (!result || result.ok === false) {
        const message = result && result.error ? String(result.error) : '拉取失败，请稍后重试';
        if (result && result.code === 'agent_upgrade_required') {
          void refreshThreadLocalCapsule(tid, { force: true });
        }
        throw new Error(message);
      }
      applyThreadLocalFetchedRecord(tid, result, rel);
      tlfToast('已拉取至云端临时区（AI 可直接读取，7 天未用自动清理）');
      if (threadLocalFilesActiveId === tid) {
        const cached = threadLocalFilesCache.get(tid);
        const el = ensureThreadLocalFilesMount();
        if (el && cached && cached.has_capsule !== false) renderThreadLocalFiles(el, tid, cached);
      }
      if (threadLocalFilesBrowserState && threadLocalFilesBrowserState.tid === tid) {
        renderThreadLocalBrowserModal();
      }
      return result;
    } catch (error) {
      tlfToast(error && error.message ? error.message : '拉取失败，请稍后重试');
      if (button) {
        button.disabled = false;
        if (button.classList) button.classList.remove('is-loading');
        button.removeAttribute('aria-busy');
        button.textContent = restoreLabel;
      }
      if (threadLocalFilesActiveId === tid) {
        const cached = threadLocalFilesCache.get(tid);
        const el = ensureThreadLocalFilesMount();
        if (el && cached && cached.has_capsule !== false) renderThreadLocalFiles(el, tid, cached);
      }
      return null;
    }
  }

  // 打开云端已缓存文件的预览或下载地址。
  function openThreadLocalPreview(url) {
    const target = String(url || '');
    if (!target) return;
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(target, '_blank', 'noopener,noreferrer');
        return;
      }
    } catch (_) {}
    try {
      if (typeof document === 'undefined' || !document.body) return;
      const link = document.createElement('a');
      link.href = target;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      if (typeof link.click === 'function') link.click();
      if (link.remove) link.remove();
    } catch (_) {}
  }

  // 轻量阅读与操作浮层基础节点，仅创建一次并复用。
  function ensureThreadLocalModal() {
    if (typeof document === 'undefined' || !document) return null;
    let overlay = typeof document.getElementById === 'function' ? document.getElementById('tlfModalOverlay') : null;
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'tlfModalOverlay';
    overlay.className = 'tlf-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.hidden = true;
    overlay.innerHTML = `<div class="tlf-modal" role="document">
      <div class="tlf-modal-head">
        <strong class="tlf-modal-title" id="tlfModalTitle"></strong>
        <button type="button" class="tlf-icon-btn tlf-modal-close" data-tlf-action="close-modal" aria-label="关闭" title="关闭">×</button>
      </div>
      <div class="tlf-modal-body" id="tlfModalBody"></div>
    </div>`;
    if (typeof overlay.addEventListener === 'function') overlay.addEventListener('click', onThreadLocalModalClick);
    if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(overlay);
    if (!threadLocalFilesModalKeyBound && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', (event) => {
        if (!event || event.key !== 'Escape') return;
        const current = typeof document.getElementById === 'function' ? document.getElementById('tlfModalOverlay') : null;
        if (current && !current.hidden) closeThreadLocalModal();
      });
      threadLocalFilesModalKeyBound = true;
    }
    return overlay;
  }

  // 展示浮层并更新标题与正文。
  function showThreadLocalModal(title, bodyHtml) {
    const overlay = ensureThreadLocalModal();
    if (!overlay) return null;
    const doc = document;
    overlay.hidden = false;
    const titleEl = typeof doc.getElementById === 'function' ? doc.getElementById('tlfModalTitle') : null;
    if (titleEl) titleEl.textContent = String(title || '');
    const bodyEl = typeof doc.getElementById === 'function' ? doc.getElementById('tlfModalBody') : null;
    if (bodyEl) {
      bodyEl.innerHTML = String(bodyHtml || '');
      bodyEl.scrollTop = 0;
    }
    return bodyEl;
  }

  // 关闭浮层并清理临时状态。
  function closeThreadLocalModal() {
    if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
      const overlay = document.getElementById('tlfModalOverlay');
      if (overlay) overlay.hidden = true;
    }
    threadLocalFilesBrowserState = null;
    threadLocalFilesArtifactText = '';
    threadLocalFilesModalKind = '';
  }

  // 渲染 Markdown 正文，复用项目统一排版；缺失时降级为安全纯文本段落。
  function renderThreadLocalMarkdown(text) {
    const source = String(text == null ? '' : text);
    try {
      if (typeof renderMarkdown === 'function') {
        const html = renderMarkdown(source, 'tlf-doc');
        if (typeof html === 'string') return html;
      }
    } catch (_) {}
    return source.split(/\r?\n/).map((line) => (line ? `<p>${tlfEscape(line)}</p>` : '')).join('');
  }

  // 打开随行文档阅读浮层，离线也可直接读取云端随行文本。
  async function openThreadLocalDocModal(threadId, name) {
    const tid = String(threadId || '');
    const docName = String(name || '');
    if (!tid || !docName) return;
    threadLocalFilesModalKind = 'doc';
    threadLocalFilesBrowserState = null;
    threadLocalFilesArtifactText = '';
    showThreadLocalModal(`随行文档 · ${docName}`, '<div class="tlf-modal-loading">正在读取文档…</div>');
    try {
      const data = await tlfApi(
        `/api/threads/${encodeURIComponent(tid)}/pc-capsule/artifacts/${encodeURIComponent(docName)}`,
        { silent: true },
      );
      if (threadLocalFilesModalKind !== 'doc') return;
      const text = data && typeof data.text === 'string'
        ? data.text
        : (data && typeof data.content === 'string' ? data.content : '');
      threadLocalFilesArtifactText = text;
      const sizeMeta = data && data.bytes ? ` · ${tlfFormatBytes(data.bytes)}` : '';
      showThreadLocalModal(`随行文档 · ${docName}`, `<div class="tlf-doc-toolbar">
        <span class="tlf-doc-meta">${tlfEscape(docName)}${tlfEscape(sizeMeta)}</span>
        <button type="button" class="tlf-btn tlf-btn-sm" data-tlf-action="copy-doc" data-tlf-label="复制全文">复制全文</button>
      </div>
      <div class="tlf-doc-body md-prose">${renderThreadLocalMarkdown(text)}</div>`);
    } catch (error) {
      if (threadLocalFilesModalKind !== 'doc') return;
      const message = error && error.message ? error.message : '请稍后重试';
      showThreadLocalModal(`随行文档 · ${docName}`, `<div class="tlf-modal-error">读取文档失败：${tlfEscape(message)}</div>`);
      tlfToast(`读取文档失败：${message}`);
    }
  }

  // 打开电脑端升级说明浮层。
  function openThreadLocalUpgradeHelp() {
    threadLocalFilesModalKind = 'upgrade';
    threadLocalFilesBrowserState = null;
    const command = buildThreadLocalUpgradeCommand();
    showThreadLocalModal('电脑端取件插件升级说明', `<div class="tlf-upgrade-help">
      <p>在 Windows 电脑打开 <code>tailai-pc-bridge</code> 目录，在该目录打开 PowerShell，然后按下面步骤操作：</p>
      <ol>
        <li>复制下方命令并运行，命令会自动读取同目录 <code>config.json</code> 中的令牌，无需手动填写密钥。</li>
        <li>看到安装成功后，重新启动本机守护程序。</li>
        <li>回到当前页面刷新会话，即可按需拉取本机文件。</li>
      </ol>
      <pre class="tlf-command-block"><code id="tlfUpgradeCommand">${tlfEscape(command)}</code></pre>
      <div class="tlf-modal-actions">
        <button type="button" class="tlf-btn tlf-btn-primary" data-tlf-action="copy-upgrade" data-tlf-label="复制升级命令">复制升级命令</button>
      </div>
    </div>`);
  }

  // 渲染本机目录单层浏览器浮层。
  function renderThreadLocalBrowserModal() {
    const browser = threadLocalFilesBrowserState;
    if (!browser) return;
    if (threadLocalFilesModalKind !== 'dir') return;
    const snapshot = threadLocalFilesCache.get(browser.tid) || null;
    const canFetch = Boolean(snapshot && snapshot.can_fetch_files);
    const disabledReason = snapshot ? tlfDisabledReason(snapshot) : '本机当前离线，连上电脑后可拉取文件';
    const quota = (snapshot && snapshot.quota) || {};
    const maxFileBytes = Number(quota.max_file_bytes) || 20 * 1024 * 1024;
    const maxFileMb = Math.max(1, Math.round(maxFileBytes / 1048576));
    const maxTotalMb = Math.round((Number(quota.max_total_bytes) || 512 * 1024 * 1024) / 1048576);
    const ttlDays = Number(quota.ttl_days) || 7;
    const pulled = snapshot && Array.isArray(snapshot.pulled_files) ? snapshot.pulled_files : [];
    const cachedPaths = new Set(
      pulled.filter((item) => item && item.cached_on_cloud === true)
        .map((item) => tlfNormalizeRelPath(item.source_rel_path || ''))
        .filter(Boolean),
    );

    const subpath = tlfNormalizeRelPath(browser.subpath || '');
    const segments = subpath ? subpath.split('/').filter(Boolean) : [];
    const crumbs = [`<button type="button" class="tlf-crumb-link" data-tlf-action="dir-open" data-subpath="">根目录</button>`];
    let acc = '';
    segments.forEach((segment) => {
      acc = acc ? `${acc}/${segment}` : segment;
      crumbs.push(`<span class="tlf-crumb-sep" aria-hidden="true">/</span>`);
      crumbs.push(`<button type="button" class="tlf-crumb-link" data-tlf-action="dir-open" data-subpath="${tlfEscape(acc)}">${tlfEscape(segment)}</button>`);
    });

    let listHtml = '';
    if (browser.loading) {
      listHtml = '<div class="tlf-modal-loading">正在读取本机目录…</div>';
    } else if (browser.upgradeRequired) {
      listHtml = `<div class="tlf-modal-error">${tlfEscape(browser.error || '电脑端取件插件需要更新')}</div>
        <div class="tlf-modal-actions">
          <button type="button" class="tlf-btn tlf-btn-primary" data-tlf-action="copy-upgrade" data-tlf-label="复制升级命令">复制升级命令</button>
        </div>`;
    } else if (browser.error) {
      listHtml = `<div class="tlf-modal-error">读取目录失败：${tlfEscape(browser.error)}</div>
        <div class="tlf-modal-actions">
          <button type="button" class="tlf-btn" data-tlf-action="dir-refresh">重试</button>
        </div>`;
    } else if (!browser.entries.length) {
      listHtml = '<div class="tlf-empty">这个目录里没有可展示的文件</div>';
    } else {
      listHtml = `<div class="tlf-dir-list">
        ${browser.entries.map((entry) => {
          const name = String(entry.name || (entry.rel_path || '').split('/').pop() || '');
          const rel = tlfNormalizeRelPath(entry.rel_path || entry.path || name);
          const isDir = Boolean(entry.is_dir || entry.type === 'dir' || entry.type === 'directory');
          if (isDir) {
            return `<button type="button" class="tlf-dir-row" data-tlf-action="dir-open" data-subpath="${tlfEscape(rel)}">
              <span class="tlf-dir-arrow" aria-hidden="true">▸</span>
              <span class="tlf-dir-name">${tlfEscape(name)}</span>
              <span class="tlf-dir-meta">文件夹</span>
            </button>`;
          }
          const size = Number(entry.size) || 0;
          const cached = cachedPaths.has(rel);
          let actionHtml = '';
          if (cached) {
            actionHtml = '<span class="tlf-badge is-ok">已在云端</span>';
          } else if (size > maxFileBytes) {
            actionHtml = `<span class="tlf-badge is-muted">超 ${maxFileMb} MB 上限</span>`;
          } else {
            actionHtml = `<button type="button" class="tlf-btn tlf-btn-sm" data-tlf-action="browser-fetch" data-rel-path="${tlfEscape(rel)}" data-tlf-label="拉取到云端" ${canFetch ? '' : `disabled title="${tlfEscape(disabledReason)}"`}>拉取到云端</button>`;
          }
          return `<div class="tlf-file-row">
            <span class="tlf-file-name" title="${tlfEscape(rel)}">${tlfEscape(name)}</span>
            <span class="tlf-file-size">${tlfEscape(tlfFormatBytes(size))}</span>
            ${actionHtml}
          </div>`;
        }).join('')}
      </div>`;
    }

    showThreadLocalModal('浏览本机目录', `<div class="tlf-browser">
      <div class="tlf-browser-bar">
        <div class="tlf-breadcrumb">${crumbs.join('')}</div>
        <button type="button" class="tlf-icon-btn" data-tlf-action="dir-refresh" title="刷新当前目录" aria-label="刷新当前目录">↻</button>
      </div>
      ${!canFetch && disabledReason ? `<div class="tlf-note">${tlfEscape(disabledReason)}</div>` : ''}
      ${listHtml}
      <div class="tlf-footnote">只显示当前一层目录；单文件不超过 ${maxFileMb} MB，云端临时区总量上限 ${maxTotalMb} MB，${ttlDays} 天未用自动清理。</div>
    </div>`);
  }

  // 读取本机目录指定层级并刷新浮层。
  async function loadThreadLocalDirectory(threadId, subpath) {
    const tid = String(threadId || '');
    if (!tid) return;
    const current = threadLocalFilesBrowserState;
    if (!current || current.tid !== tid) {
      threadLocalFilesBrowserState = {
        tid,
        subpath: tlfNormalizeRelPath(subpath || ''),
        entries: [],
        loading: true,
        error: '',
        upgradeRequired: false,
      };
    } else {
      current.subpath = tlfNormalizeRelPath(subpath || '');
      current.loading = true;
      current.error = '';
      current.upgradeRequired = false;
    }
    renderThreadLocalBrowserModal();
    try {
      const data = await tlfApi(
        `/api/threads/${encodeURIComponent(tid)}/pc-files/list?subpath=${encodeURIComponent(current ? current.subpath : tlfNormalizeRelPath(subpath || ''))}`,
        { silent: true },
      );
      if (!threadLocalFilesBrowserState || threadLocalFilesBrowserState.tid !== tid) return;
      if (data && data.code === 'agent_upgrade_required') {
        threadLocalFilesBrowserState.loading = false;
        threadLocalFilesBrowserState.upgradeRequired = true;
        threadLocalFilesBrowserState.error = String(data.error || '电脑端取件插件需要更新');
        renderThreadLocalBrowserModal();
        return;
      }
      if (!data || data.ok === false) {
        throw new Error((data && (data.error || data.detail)) || '读取本机目录失败');
      }
      threadLocalFilesBrowserState.entries = Array.isArray(data.entries) ? data.entries : [];
      threadLocalFilesBrowserState.subpath = typeof data.subpath === 'string'
        ? tlfNormalizeRelPath(data.subpath)
        : threadLocalFilesBrowserState.subpath;
      threadLocalFilesBrowserState.loading = false;
      renderThreadLocalBrowserModal();
    } catch (error) {
      if (!threadLocalFilesBrowserState || threadLocalFilesBrowserState.tid !== tid) return;
      threadLocalFilesBrowserState.loading = false;
      threadLocalFilesBrowserState.error = error && error.message ? error.message : '读取本机目录失败';
      renderThreadLocalBrowserModal();
    }
  }

  // 打开本机目录浏览器。
  function openThreadLocalBrowser(threadId) {
    threadLocalFilesModalKind = 'dir';
    threadLocalFilesBrowserState = {
      tid: String(threadId || ''),
      subpath: '',
      entries: [],
      loading: true,
      error: '',
      upgradeRequired: false,
    };
    renderThreadLocalBrowserModal();
    void loadThreadLocalDirectory(threadId, '');
  }

  // 主界面事件委托：只读动作属性，不重复绑定监听。
  async function onThreadLocalFilesClick(event) {
    const target = event ? event.target : null;
    const mount = ensureThreadLocalFilesMount() || (event ? event.currentTarget : null);
    const actionNode = tlfFindActionNode(target, mount);
    if (!actionNode) return;
    const action = actionNode.getAttribute('data-tlf-action');
    const tid = threadLocalFilesActiveId;
    if (!action || !tid) return;

    if (action === 'toggle-expand') {
      const snapshot = threadLocalFilesCache.get(tid);
      if (!snapshot || snapshot.has_capsule !== true) return;
      const view = tlfViewFor(tid, snapshot);
      view.expanded = !view.expanded;
      view.userToggled = true;
      const el = ensureThreadLocalFilesMount();
      if (el) renderThreadLocalFiles(el, tid, snapshot);
      return;
    }
    if (action === 'open-doc') {
      const name = actionNode.getAttribute('data-name') || '';
      if (name) await openThreadLocalDocModal(tid, name);
      return;
    }
    if (action === 'open-cloud-file') {
      openThreadLocalPreview(actionNode.getAttribute('data-url') || '');
      return;
    }
    if (action === 'fetch-file') {
      const rel = actionNode.getAttribute('data-rel-path') || '';
      const force = actionNode.getAttribute('data-force') === '1';
      if (rel) await fetchThreadLocalFile(tid, rel, { force, button: actionNode });
      return;
    }
    if (action === 'browse-local') {
      openThreadLocalBrowser(tid);
      return;
    }
    if (action === 'copy-upgrade') {
      const ok = await tlfCopyText(buildThreadLocalUpgradeCommand());
      if (ok) tlfFlashCopied(actionNode, '复制升级命令');
      else tlfToast('复制失败，请手动选择命令复制');
      return;
    }
    if (action === 'upgrade-help') {
      openThreadLocalUpgradeHelp();
    }
  }

  // 浮层内事件委托：统一处理关闭、复制、目录进入与文件拉取。
  async function onThreadLocalModalClick(event) {
    const overlay = event ? event.currentTarget : null;
    if (event && overlay && event.target === overlay) {
      closeThreadLocalModal();
      return;
    }
    const actionNode = tlfFindActionNode(event ? event.target : null, overlay);
    if (!actionNode) return;
    const action = actionNode.getAttribute('data-tlf-action');
    if (!action) return;
    if (action === 'close-modal') {
      closeThreadLocalModal();
      return;
    }
    if (action === 'copy-upgrade') {
      const ok = await tlfCopyText(buildThreadLocalUpgradeCommand());
      if (ok) tlfFlashCopied(actionNode, '复制升级命令');
      else tlfToast('复制失败，请手动选择命令复制');
      return;
    }
    if (action === 'copy-doc') {
      const ok = await tlfCopyText(threadLocalFilesArtifactText);
      if (ok) tlfFlashCopied(actionNode, '复制全文');
      else tlfToast('复制失败，请长按选择正文复制');
      return;
    }
    if (action === 'dir-open') {
      const browser = threadLocalFilesBrowserState;
      if (!browser) return;
      const subpath = actionNode.getAttribute('data-subpath') || '';
      await loadThreadLocalDirectory(browser.tid, subpath);
      return;
    }
    if (action === 'dir-refresh') {
      const browser = threadLocalFilesBrowserState;
      if (!browser) return;
      await loadThreadLocalDirectory(browser.tid, browser.subpath);
      return;
    }
    if (action === 'browser-fetch') {
      const browser = threadLocalFilesBrowserState;
      if (!browser) return;
      const rel = actionNode.getAttribute('data-rel-path') || '';
      if (rel) await fetchThreadLocalFile(browser.tid, rel, { button: actionNode, restoreLabel: '拉取到云端' });
    }
  }
