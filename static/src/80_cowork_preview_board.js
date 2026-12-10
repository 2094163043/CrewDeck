/**
 * 80_cowork_preview_board.js
 * 协作助手 Skills 管理 + 工作区实时文件预览 + 并行子代理任务看板
 */
(() => {
  'use strict';

  /* ==================== 协作助手 Skills ==================== */

  const coworkState = { assistantId: null, enabledSkills: [], disabledSkills: [], loaded: false };

  // 从后端同步当前会话的协作助手配置
  async function loadCoworkState() {
    if (!state.activeThreadId) return;
    try {
      const threadId = state.activeThreadId;
      const d = (await apiFetch('/api/threads/' + encodeURIComponent(threadId) + '/cowork')) || {};
      if (threadId !== state.activeThreadId) return;
      coworkState.assistantId = d.assistant_id || null;
      coworkState.enabledSkills = d.enabled_skills || [];
      coworkState.disabledSkills = d.disabled_skills || [];
      coworkState.loaded = true;
    } catch (e) { /* 网络抖动时保留本地态 */ }
  }

  // 保存协作助手配置（无会话时暂存草稿）
  async function saveCoworkState() {
    const payload = { assistant_id: coworkState.assistantId, enabled_skills: coworkState.enabledSkills, disabled_skills: coworkState.disabledSkills };
    if (!state.activeThreadId) {
      state.draftCowork = payload;
      showToast('已暂存助手配置（会话保存后生效）');
      return;
    }
    try {
      await apiFetch('/api/threads/' + encodeURIComponent(state.activeThreadId) + '/cowork',
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      showToast('助手配置已保存');
    } catch (e) { showToast('助手配置保存失败'); }
  }

  // 更新顶栏协作助手胶囊按钮
  function syncCoworkChip() {
    const btn = document.getElementById('coworkChipBtn');
    if (!btn) return;
    const active = coworkState.assistantId && coworkState.enabledSkills.length;
    const text = document.getElementById('coworkChipText');
    if (text) text.textContent = active ? (coworkState.assistantId || '助手') + ' · ' + coworkState.enabledSkills.length + ' 技能' : '技能';
    btn.title = active ? '当前会话助手：' + (coworkState.assistantId || '助手') + ' · 已启用 ' + coworkState.enabledSkills.length + ' 个技能' : '当前会话助手预设与三层 Skills';
    btn.classList.toggle('is-active', !!active);
  }

  const SKILL_LAYERS = [['all', '全部'], ['local', '本机发现'], ['builtin', '内置'], ['custom', '自定义'], ['workspace', '工作区']];
  // 技能图层的中文展示映射
  const SKILL_LAYER_LABELS = { local: '本机发现', builtin: '内置', custom: '自定义', workspace: '工作区' };
  // 统一兼容后端 slug 与旧 mock 的 id 字段。
  const skillId = item => item?.slug || item?.id || '';

  // 名称转为合法 slug；纯中文等无 ASCII 内容时使用带时间戳的兜底标识。
  function makeSkillSlug(name) {
    const slug = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
    return slug || ('custom-' + Date.now().toString(36));
  }

  // 打开助手与 Skills 管理弹窗
  async function openCoworkSkillsSheet() {
    openSheet('助手与技能', '<div class="cowork-skills-loading">加载中…</div>', true);
    let assistants = [], skills = [], skillTargets = [];
    const wsDir = (state.selectedWorkspace && state.selectedWorkspace.dir) || '';
    try {
      const [a, s, targets] = await Promise.all([
        apiFetch('/api/assistants'),
        apiFetch('/api/skills?workspace_dir=' + encodeURIComponent(wsDir)),
        apiFetch('/api/skills/targets').catch(() => ({ targets: [] }))
      ]);
      assistants = Array.isArray(a) ? a : (Array.isArray(a?.assistants) ? a.assistants : []);
      skills = Array.isArray(s) ? s : (Array.isArray(s?.skills) ? s.skills : []);
      const targetList = Array.isArray(targets) ? targets : (Array.isArray(targets?.targets) ? targets.targets : []);
      skillTargets = targetList.filter(t => t && t.id).map(t => ({
        ...t, id: String(t.id).toLowerCase(), label: t.label || t.id, installed: t.installed !== false
      }));
      assistants = assistants.filter(Boolean);
      skills = skills.filter(Boolean);
    } catch (e) { showToast('助手或技能加载失败'); return; }

    const body = document.getElementById('sheetBody');
    const host = document.createElement('div');
    host.className = 'cowork-skills';
    body.innerHTML = '';
    body.appendChild(host);
    if (typeof window.renderExtensionsHubNav === 'function') {
      body.insertBefore(window.renderExtensionsHubNav('skills', '管理助手预设、本机发现与多端同步 Skills', 'coworkSkillsBackBtn'), host);
    } else {
      const fallback = document.createElement('div');
      fallback.className = 'cowork-subhead';
      fallback.innerHTML = '<button type="button" class="cowork-back-btn" id="coworkSkillsBackBtn">← 返回扩展与自动化</button><span class="cowork-subhead-hint">管理助手预设、本机发现与三层 Skills</span>';
      body.insertBefore(fallback, host);
      const back = document.getElementById('coworkSkillsBackBtn');
      if (back) back.onclick = () => { if (typeof openSettingsSheet === 'function') openSettingsSheet('cowork'); };
    }

    const ui = {
      assistantId: coworkState.assistantId || (assistants[0] && assistants[0].id) || null,
      layer: 'all', keyword: '', detailId: null, detailLoading: false,
      editor: null, syncId: null
    };
    const byId = id => skills.find(s => skillId(s) === id);
    const detailBody = s => s?._detailBody ?? s?.body ?? s?.content ?? '';
    const detailFiles = s => s?._detailFiles ?? s?.files ?? null;
    const visible = () => {
      const kw = ui.keyword.trim().toLowerCase();
      return skills.filter(s => {
        if (ui.layer !== 'all' && s.layer !== ui.layer) return false;
        if (!kw) return true;
        const tags = Array.isArray(s.tags) ? s.tags.join(' ') : s.tags;
        return [s.name, skillId(s), s.description, s.summary, s.source, tags]
          .filter(v => v != null).join(' ').toLowerCase().includes(kw);
      });
    };

    // 列表没有完整正文时再按需拉取详情，并缓存附件清单。
    async function loadDetail(s) {
      if (ui.detailLoading || (detailBody(s) && Array.isArray(detailFiles(s)))) return;
      ui.detailLoading = true; render();
      try {
        const id = skillId(s);
        const detail = await apiFetch('/api/skills/' + encodeURIComponent(id) +
          '?layer=' + encodeURIComponent(s.layer || '') + '&workspace_dir=' + encodeURIComponent(wsDir)) || {};
        s._detailBody = detailBody(detail) || detail.description || detail.summary || '';
        s._detailFiles = Array.isArray(detail.files) ? detail.files : [];
      } catch (e) {
        s._detailBody = s.description || s.summary || '正文加载失败，请稍后重试。';
        s._detailFiles = [];
      } finally {
        ui.detailLoading = false;
        render();
      }
    }

    function targetChooser(selectedIds, scope) {
      const installed = skillTargets.filter(t => t.installed);
      const missing = skillTargets.filter(t => !t.installed);
      const selected = new Set(Array.isArray(selectedIds) ? selectedIds.map(String) : []);
      const input = t => '<label class="chip-label"><input type="checkbox" data-skill-target="' + esc(t.id) + '" data-target-scope="' + esc(scope) + '"' +
        (selected.has(t.id) ? ' checked' : '') + ' style="font-size:16px"> ' + esc(t.label || t.id) + '</label>';
      return '<div class="checkbox-group">' + installed.map(input).join('') + '</div>' +
        (missing.length ? '<details class="cli-missing-fold mcp-missing-targets"><summary>未安装 CLI（' + missing.length + '）</summary><div class="checkbox-group">' +
          missing.map(input).join('') + '</div></details>' : '');
    }

    function selectedTargets(scope) {
      return Array.from(host.querySelectorAll('input[data-skill-target][data-target-scope="' + scope + '"]'))
        .filter(input => input.checked).map(input => input.dataset.skillTarget);
    }

    function marketBadge(s) {
      const from = s.installed_from;
      const market = from && typeof from === 'object' ? (from.market || from.source || from.source_label) : '';
      if (!market) return '';
      const label = from && typeof from === 'object' && from.source_label ? from.source_label : market;
      return '<span class="skill-source is-market">市场 · ' + esc(label) + '</span>';
    }

    function syncedBadge(s) {
      if (s.layer !== 'custom') return '';
      const targets = Array.isArray(s.synced_targets) ? s.synced_targets : [];
      if (!targets.length) return '';
      return '<span class="skill-source" title="已同步到 ' + esc(targets.join('、')) + '">已同步 ' + esc(targets.join(' / ')) + '</span>';
    }

    function filesBlock(s) {
      const files = detailFiles(s);
      if (!Array.isArray(files) || files.length <= 1) return '';
      const names = files.map(file => typeof file === 'string' ? file : (file.path || file.name || file.rel || '')).filter(Boolean);
      if (!names.length) return '';
      return '<div class="skill-files"><span class="field-label">附件文件（' + names.length + '）</span><div class="ext-file-list">' +
        names.map(name => '<code>' + esc(name) + '</code>').join('') + '</div></div>';
    }

    function editorHtml() {
      const editor = ui.editor;
      if (!editor) return '';
      const editing = editor.mode === 'edit';
      const tags = Array.isArray(editor.tags) ? editor.tags.join(', ') : (editor.tags || '');
      return '<form id="skillEditorForm" class="form-wrap skill-editor-form">' +
        '<h4>' + (editing ? '编辑自定义技能' : '新建自定义技能') + '</h4>' +
        '<label>名称<input id="skillEdName" class="soft-input" type="text" required value="' + esc(editor.name || '') + '" placeholder="技能名称" style="font-size:16px"></label>' +
        '<label>标识 Slug<input id="skillEdSlug" class="soft-input" type="text" required value="' + esc(editor.slug || '') + '" placeholder="小写字母、数字或短横线"' +
        (editing ? ' readonly' : '') + ' style="font-size:16px"></label>' +
        '<label>简介<input id="skillEdDesc" class="soft-input" type="text" value="' + esc(editor.description || '') + '" placeholder="一句话说明技能用途" style="font-size:16px"></label>' +
        '<label>标签<input id="skillEdTags" class="soft-input" type="text" value="' + esc(tags) + '" placeholder="逗号分隔，如 写作, 效率" style="font-size:16px"></label>' +
        '<label>正文 Markdown<textarea id="skillEdBody" class="soft-input" rows="8" placeholder="填写技能说明与执行指令…" style="font-size:16px">' + esc(editor.body || '') + '</textarea></label>' +
        '<div class="mcp-block"><span class="field-label">同步到 CLI 目标</span>' + targetChooser(editor.syncTargets, 'editor') + '</div>' +
        '<div class="card-actions"><button type="submit" id="skillEdSaveBtn" class="solid-btn">保存</button>' +
        '<button type="button" id="skillEdCancelBtn" class="soft-btn">取消</button></div></form>';
    }

    function syncHtml(s) {
      if (ui.syncId !== skillId(s)) return '';
      return '<div class="skill-sync-panel ext-inline-panel"><span class="field-label">选择要同步的 CLI</span>' +
        targetChooser(s.synced_targets || [], 'sync-' + skillId(s)) +
        '<div class="card-actions"><button type="button" class="soft-btn is-sm" data-confirm-skill-sync="' + esc(skillId(s)) + '">确认同步</button>' +
        '<button type="button" class="soft-btn is-sm" data-cancel-skill-sync>取消</button></div></div>';
    }

    function render() {
      const rows = visible().map(s => {
        const id = skillId(s);
        const on = coworkState.enabledSkills.includes(id) && !coworkState.disabledSkills.includes(id);
        const layerLabel = SKILL_LAYER_LABELS[s.layer] || s.layer || '';
        const desc = s.description || s.summary || '';
        const source = s.source && s.source !== layerLabel ? '<span class="skill-source">' + esc(s.source) + '</span>' : '';
        const expanded = ui.detailId === id;
        const loading = expanded && ui.detailLoading;
        const detailMeta = s.path ? s.path : (s.source ? '来源：' + s.source : '技能说明');
        const detail = '<div class="skill-detail-wrap"><div class="skill-detail-head"><span class="mono" title="' + esc(detailMeta) + '">' + esc(detailMeta) +
          '</span><button type="button" class="soft-btn is-sm" data-detail-close>收起</button></div><pre class="skill-detail">' +
          esc(loading ? '正文加载中…' : (detailBody(s) || '暂无正文')) + '</pre>' + filesBlock(s) + '</div>';
        return '<div class="skill-row' + (expanded ? ' is-detail' : '') + '">' +
          '<div class="skill-main"><label class="skill-check"><input type="checkbox" data-toggle="' + esc(id) + '"' + (on ? ' checked' : '') + ' style="font-size:16px"> ' +
          '<span class="skill-name">' + esc(s.name || id) + '</span><span class="skill-layer">' + esc(layerLabel) + '</span>' + source + marketBadge(s) + syncedBadge(s) + '</label>' +
          (desc ? '<div class="skill-desc">' + esc(desc) + '</div>' : '') + '</div>' +
          '<div class="skill-row-actions"><button type="button" class="soft-btn is-sm' + (expanded ? ' is-active' : '') + '" data-detail="' + esc(id) + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">详情</button>' +
          (s.layer === 'custom' ? '<button type="button" class="soft-btn is-sm" data-edit="' + esc(id) + '">编辑</button>' +
            '<button type="button" class="soft-btn is-sm" data-sync-skill="' + esc(id) + '">同步</button>' +
            '<button type="button" class="soft-btn is-sm is-danger" data-del="' + esc(id) + '">删除</button>' : '') + '</div>' +
          (expanded ? detail : '') + (ui.syncId === id ? syncHtml(s) : '') + '</div>';
      }).join('');
      host.innerHTML =
        (assistants.length > 0 ? '<div class="assistant-caps">' + assistants.map(a =>
          '<button type="button" class="caps' + (a.id === ui.assistantId ? ' is-active' : '') + '" data-asst="' + esc(a.id) + '">' + esc(a.name || a.id) + '</button>').join('') + '</div>' : '') +
        '<div class="skill-filter">' + SKILL_LAYERS.map(l => {
          const count = l[0] === 'all' ? skills.length : skills.filter(s => s.layer === l[0]).length;
          return '<button type="button" class="caps' + (ui.layer === l[0] ? ' is-active' : '') + '" data-layer="' + l[0] + '">' + l[1] + ' ' + count + '</button>';
        }).join('') +
          '<input type="search" class="skill-kw" placeholder="搜索技能…" value="' + esc(ui.keyword) + '" style="font-size:16px">' +
          '<button type="button" id="skillNewBtn" class="soft-btn is-sm is-accent">新建自定义</button>' +
          '<button type="button" id="goSkillMarketBtn" class="soft-btn is-sm">去技能市场</button></div>' +
        editorHtml() + '<div class="skill-list">' + (rows || '<div class="empty">暂无匹配技能</div>') + '</div>';

      host.querySelectorAll('[data-asst]').forEach(b => b.onclick = () => {
        ui.assistantId = coworkState.assistantId = b.dataset.asst;
        saveCoworkState().then(syncCoworkChip); render();
      });
      host.querySelectorAll('[data-layer]').forEach(b => b.onclick = () => { ui.layer = b.dataset.layer; render(); });
      const kw = host.querySelector('.skill-kw');
      if (typeof ui.caret === 'number' && kw) {
        kw.focus();
        kw.setSelectionRange(ui.caret, ui.caret);
        ui.caret = null;
      }
      if (kw) kw.oninput = () => { ui.keyword = kw.value; ui.caret = kw.selectionStart; render(); };
      host.querySelectorAll('[data-toggle]').forEach(cb => cb.onchange = () => {
        const id = cb.dataset.toggle;
        if (cb.checked) {
          if (!coworkState.enabledSkills.includes(id)) coworkState.enabledSkills.push(id);
          coworkState.disabledSkills = coworkState.disabledSkills.filter(x => x !== id);
        } else {
          coworkState.enabledSkills = coworkState.enabledSkills.filter(x => x !== id);
          if (!coworkState.disabledSkills.includes(id)) coworkState.disabledSkills.push(id);
        }
        saveCoworkState().then(syncCoworkChip);
      });
      host.querySelectorAll('[data-detail]').forEach(b => b.onclick = () => {
        const s = byId(b.dataset.detail);
        if (!s) return;
        if (ui.detailId === skillId(s)) { ui.detailId = null; render(); return; }
        ui.detailId = skillId(s); render();
        if (!detailBody(s) || !Array.isArray(detailFiles(s))) void loadDetail(s);
      });
      host.querySelectorAll('[data-detail-close]').forEach(b => b.onclick = () => { ui.detailId = null; render(); });
      host.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
        const id = b.dataset.del;
        if (!confirm('确认删除该自定义技能？')) return;
        try {
          await apiFetch('/api/skills/custom/' + encodeURIComponent(id), { method: 'DELETE' });
          skills = skills.filter(s => skillId(s) !== id);
          if (ui.detailId === id) ui.detailId = null;
          if (ui.syncId === id) ui.syncId = null;
          if (ui.editor && ui.editor.slug === id) ui.editor = null;
          showToast('技能已删除'); render();
        } catch (e) { showToast('删除失败'); }
      });
      host.querySelectorAll('[data-sync-skill]').forEach(b => b.onclick = () => {
        const id = b.dataset.syncSkill;
        ui.syncId = ui.syncId === id ? null : id;
        render();
      });
      host.querySelectorAll('[data-cancel-skill-sync]').forEach(b => b.onclick = () => { ui.syncId = null; render(); });
      host.querySelectorAll('[data-confirm-skill-sync]').forEach(b => b.onclick = async () => {
        const s = byId(b.dataset.confirmSkillSync);
        if (!s) return;
        setButtonBusy(b, true, '同步中…');
        try {
          const result = await apiFetch('/api/skills/custom/' + encodeURIComponent(skillId(s)) + '/sync', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targets: selectedTargets('sync-' + skillId(s)) })
          }) || {};
          s.synced_targets = Array.isArray(result.targets) ? result.targets : selectedTargets('sync-' + skillId(s));
          s.links = result.links || s.links;
          ui.syncId = null;
          showToast('技能同步完成' + (s.synced_targets.length ? '：' + s.synced_targets.join('、') : ''));
          render();
        } catch (e) { showToast('技能同步失败'); }
        finally { setButtonBusy(b, false); }
      });

      const newBtn = document.getElementById('skillNewBtn');
      if (newBtn) newBtn.onclick = () => openEditor(null);
      const marketBtn = document.getElementById('goSkillMarketBtn');
      if (marketBtn) marketBtn.onclick = () => {
        if (typeof window.openExtensionsHubSheet === 'function') window.openExtensionsHubSheet('skill-market');
      };
      host.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
        const s = byId(b.dataset.edit);
        if (s) void openEditor(s);
      });

      const form = document.getElementById('skillEditorForm');
      if (form) {
        const nameInput = document.getElementById('skillEdName');
        const slugInput = document.getElementById('skillEdSlug');
        if (nameInput && ui.editor.mode === 'new') nameInput.oninput = () => {
          if (!slugInput.dataset.touched) slugInput.value = makeSkillSlug(nameInput.value);
        };
        if (slugInput) slugInput.oninput = () => { slugInput.dataset.touched = '1'; };
        form.onsubmit = event => { event.preventDefault(); void saveEditor(); };
        const cancel = document.getElementById('skillEdCancelBtn');
        if (cancel) cancel.onclick = () => { ui.editor = null; render(); };
      }
    }

    function setButtonBusy(button, busy, pendingText) {
      if (!button) return;
      if (busy) {
        if (!button.dataset.skillIdleText) button.dataset.skillIdleText = button.textContent;
        button.disabled = true; button.textContent = pendingText || '处理中…';
      } else {
        button.disabled = false; button.textContent = button.dataset.skillIdleText || button.textContent;
        delete button.dataset.skillIdleText;
      }
    }

    async function openEditor(s) {
      const editing = Boolean(s);
      let detail = s;
      if (editing && (!detailBody(s) || !Array.isArray(s.files))) {
        ui.editor = { mode: 'edit', slug: skillId(s), loading: true };
        render();
        try {
          detail = await apiFetch('/api/skills/' + encodeURIComponent(skillId(s)) + '?layer=' +
            encodeURIComponent(s.layer || 'custom') + '&workspace_dir=' + encodeURIComponent(wsDir)) || s;
        } catch (e) { showToast('技能详情加载失败，将使用列表内容编辑'); }
      }
      const current = detail || {};
      const defaultTargets = Array.isArray(current.synced_targets) ? current.synced_targets : skillTargets.filter(t => t.installed).map(t => t.id);
      ui.editor = {
        mode: editing ? 'edit' : 'new', slug: editing ? skillId(s) : '', name: current.name || '',
        description: current.description || current.summary || '', tags: current.tags || [],
        body: detailBody(current), syncTargets: defaultTargets
      };
      ui.syncId = null;
      render();
      const nameInput = document.getElementById('skillEdName');
      if (nameInput) nameInput.focus();
    }

    async function saveEditor() {
      const editor = ui.editor;
      const saveBtn = document.getElementById('skillEdSaveBtn');
      if (!editor || !saveBtn || saveBtn.disabled) return;
      const name = document.getElementById('skillEdName').value.trim();
      const slug = document.getElementById('skillEdSlug').value.trim();
      const description = document.getElementById('skillEdDesc').value.trim();
      const rawTags = document.getElementById('skillEdTags').value.trim();
      const markdown = document.getElementById('skillEdBody').value;
      const tags = rawTags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean);
      const targets = selectedTargets('editor');
      if (!name || !slug) { showToast('请填写名称与标识 Slug'); return; }
      setButtonBusy(saveBtn, true, '保存中…');
      try {
        const result = await apiFetch('/api/skills/custom', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug, name, description, body: markdown, content: markdown, tags,
            sync_cli_links: true, sync_targets: targets })
        }) || {};
        const linkedTargets = Array.isArray(result.synced_targets) ? result.synced_targets :
          (result.links && typeof result.links === 'object' ? Object.keys(result.links).filter(key => result.links[key]) : targets);
        const existing = byId(slug);
        const saved = {
          ...(existing || {}), ...result, slug, name, description, tags, body: markdown, content: markdown,
          layer: 'custom', readonly: false, synced_targets: linkedTargets
        };
        if (existing) Object.assign(existing, saved);
        else skills.push(saved);
        ui.editor = null;
        showToast(editor.mode === 'edit' ? '技能已更新' : '技能已创建');
        if (linkedTargets.length) showToast('已同步到 CLI：' + linkedTargets.join('、'));
        render();
      } catch (e) { showToast('保存失败：' + (e.message || '请稍后重试')); }
      finally { setButtonBusy(saveBtn, false); }
    }

    render();
  }

  /* ==================== 多标签实时文件预览 ==================== */

  const preview = { tabs: [], active: 0, tree: [], tools: { office_cli: false, libreoffice: false }, timer: null, autoSync: false, treeFilter: '' };
  const esc = s => escapeHtml(s == null ? '' : String(s));
  function stopPreviewTimer() { if (preview.timer) { clearInterval(preview.timer); preview.timer = null; } }

  // 根据扩展名推断文件类型
  function fileKind(rel) {
    const ext = (rel.split('.').pop() || '').toLowerCase();
    if (ext === 'md' || ext === 'markdown') return 'markdown';
    if (ext === 'html' || ext === 'htm') return 'html';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return 'image';
    if (ext === 'pdf') return 'pdf';
    if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)) return 'office';
    if (ext === 'csv') return 'csv';
    if (ext === 'diff' || ext === 'patch') return 'diff';
    return 'code';
  }

  // 打开实时预览弹窗
  async function openPreviewSheet(initialRelPath) {
    preview.tabs = []; preview.active = 0; preview.autoSync = false;
    stopPreviewTimer(); renderPreviewShell();
    await Promise.all([
      apiFetch('/api/preview/tree').then(t => { preview.tree = Array.isArray(t) ? t : []; }).catch(() => {}),
      apiFetch('/api/preview/tools').then(t => { preview.tools = t || preview.tools; }).catch(() => {})
    ]);
    renderPreviewShell();
    if (initialRelPath) openPreviewTab(initialRelPath);
  }

  function openPreviewTab(rel) {
    const i = preview.tabs.findIndex(t => t.rel === rel);
    if (i >= 0) { preview.active = i; renderPreviewShell(); return; }
    preview.tabs.push({ rel, kind: fileKind(rel), etag: null, mtime: null, body: null, mode: 'render', history: null, revision: null });
    preview.active = preview.tabs.length - 1;
    renderPreviewShell(); reloadPreviewTab();
  }
  const activeTab = () => preview.tabs[preview.active] || null;

  // 重载当前标签内容
  async function reloadPreviewTab() {
    const tab = activeTab();
    if (!tab) return;
    try {
      const d = (await apiFetch('/api/preview/file?path=' + encodeURIComponent(tab.rel))) || {};
      tab.body = d; tab.etag = d.etag || null; tab.mtime = d.mtime_ns || null;
    } catch (e) { tab.body = { error: '加载失败' }; }
    renderPreviewShell();
  }

  // 自动同步：仅激活标签，etag 变化才重载；弹窗隐藏或页面切后台即停
  function ensurePreviewTimer() {
    stopPreviewTimer();
    if (!preview.autoSync) return;
    preview.timer = setInterval(async () => {
      const ov = document.getElementById('sheetOverlay');
      if ((ov && ov.hidden) || document.hidden) { stopPreviewTimer(); return; }
      const tab = activeTab();
      if (!tab || tab.mode === 'edit') return;
      try {
        const st = await apiFetch('/api/preview/stat?path=' + encodeURIComponent(tab.rel));
        if (tab.etag != null && st.etag !== tab.etag) reloadPreviewTab();
      } catch (e) { /* 单次失败忽略 */ }
    }, 3000);
  }

  function renderPreviewBody(tab) {
    if (!tab) return '<div class="preview-empty">从左栏选择文件开始预览</div>';
    if (!tab.body) return '<div class="preview-empty">加载中…</div>';
    if (tab.body.error) return '<div class="preview-empty">' + esc(tab.body.error) + '</div>';
    const raw = '/api/preview/raw?path=' + encodeURIComponent(tab.rel) + '&t=' + Date.now();
    const editable = ['code', 'diff', 'markdown', 'html'].includes(tab.kind);
    if (editable && tab.mode === 'edit')
      return '<textarea class="preview-editor" id="previewEditor">' + esc(tab.body.content || '') + '</textarea>';
    switch (tab.kind) {
      case 'markdown': return '<div class="preview-md">' + (tab.body.rendered_html || renderMarkdown(tab.body.content || '', 'preview-md')) + '</div>';
      case 'html': return '<iframe class="preview-frame" sandbox="allow-scripts" src="' + raw + '"></iframe>';
      case 'image': return '<img class="preview-img" src="' + raw + '" alt="' + esc(tab.rel) + '">';
      case 'pdf': return '<iframe class="preview-frame" src="' + raw + '"></iframe>';
      case 'office': return '<iframe class="preview-frame" src="/api/preview/office-pdf?path=' + encodeURIComponent(tab.rel) + '"></iframe>';
      case 'csv': {
        const rows = tab.body.csv_rows || [];
        return '<div class="preview-csv-wrap"><table class="preview-csv"><thead><tr>' +
          (rows[0] || []).map(c => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' +
          rows.slice(1).map(rw => '<tr>' + rw.map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('') +
          '</tbody></table></div>';
      }
      default: return '<pre class="preview-code"><code>' + esc(tab.body.content || '') + '</code></pre>';
    }
  }

  function renderHistory(tab) {
    const items = (Array.isArray(tab.history) ? tab.history.filter(Boolean) : []).map(h =>
      '<div class="prev-item" data-rev="' + esc(h.commit || h.rev || '') + '"><span class="prev-msg">' + esc(h.message || '') +
      '</span><span class="prev-time">' + esc(h.time || '') + '</span></div>').join('');
    const diff = tab.revision ? '<pre class="preview-code prev-diff">' + esc(tab.revision.diff || tab.revision.content || '') + '</pre>' : '';
    return '<div class="prev-panel"><div class="prev-list">' + (items || '<div class="empty">无历史版本</div>') + '</div>' + diff + '</div>';
  }

  function renderPreviewShell() {
    const kw = preview.treeFilter.toLowerCase();
    const treeRows = [];
    (function walk(nodes, depth) {
      (Array.isArray(nodes) ? nodes.filter(Boolean) : []).forEach(n => {
        const match = !kw || (n.rel || '').toLowerCase().includes(kw);
        if (n.type === 'dir') {
          if (match || depth < 6) {
            treeRows.push('<div class="ptree-dir" style="padding-left:' + depth * 12 + 'px">' + esc(n.name) + '</div>');
            walk(n.children, depth + 1);
          }
        } else if (match) {
          treeRows.push('<div class="ptree-file' + (activeTab() && activeTab().rel === n.rel ? ' is-active' : '') +
            '" style="padding-left:' + depth * 12 + 'px" data-open="' + esc(n.rel) + '">' + esc(n.name) + '</div>');
        }
      });
    })(preview.tree, 0);
    const tab = activeTab();
    const tabBar = preview.tabs.map((t, i) =>
      '<button type="button" class="ptab' + (i === preview.active ? ' is-active' : '') + '" data-tab="' + i + '">' +
      esc(t.rel.split('/').pop()) + '<span class="ptab-x" data-close="' + i + '">×</span></button>').join('');
    const editable = tab && ['code', 'diff', 'markdown', 'html'].includes(tab.kind);
    const opBar = tab ?
      '<button type="button" id="pvRefresh">刷新</button>' +
      '<button type="button" id="pvAuto" class="' + (preview.autoSync ? 'is-on' : '') + '">自动同步</button>' +
      (editable ? '<button type="button" id="pvToggle">' + (tab.mode === 'edit' ? '预览' : '编辑') + '</button>' : '') +
      (tab.mode === 'edit' ? '<button type="button" id="pvSave">保存</button>' : '') +
      '<button type="button" id="pvHistory">版本历史</button>' : '';
    const toolsBadge = '<span class="tool-badge' + (preview.tools.office_cli ? ' ok' : '') + '">OfficeCLI</span>' +
      '<span class="tool-badge' + (preview.tools.libreoffice ? ' ok' : '') + '">LibreOffice</span>';
    const html = '<div class="preview-board"><div class="preview-left">' +
      '<div class="preview-tools">' + toolsBadge + '</div>' +
      '<input type="search" id="pvTreeSearch" placeholder="搜索文件…" value="' + esc(preview.treeFilter) + '">' +
      '<div class="ptree">' + (treeRows.join('') || '<div class="empty">空目录</div>') + '</div></div>' +
      '<div class="preview-right"><div class="ptabs">' + (tabBar || '<span class="empty">从左栏选择文件</span>') + '</div>' +
      '<div class="pops">' + opBar + '</div><div class="pbody">' + renderPreviewBody(tab) + '</div>' +
      (tab && tab.history ? renderHistory(tab) : '') + '</div></div>';
    openSheet('工作区实时预览', html, true);
    document.querySelectorAll('[data-open]').forEach(el => el.onclick = () => openPreviewTab(el.dataset.open));
    const search = document.getElementById('pvTreeSearch');
    if (search) search.oninput = () => { preview.treeFilter = search.value; renderPreviewShell(); };
    document.querySelectorAll('[data-tab]').forEach(el => el.onclick = e => {
      if (e.target.dataset.close !== undefined) return;
      preview.active = +el.dataset.tab; renderPreviewShell();
    });
    document.querySelectorAll('[data-close]').forEach(el => el.onclick = e => {
      e.stopPropagation();
      preview.tabs.splice(+el.dataset.close, 1);
      preview.active = Math.min(preview.active, Math.max(0, preview.tabs.length - 1));
      renderPreviewShell();
    });
    const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
    bind('pvRefresh', reloadPreviewTab);
    bind('pvAuto', () => { preview.autoSync = !preview.autoSync; ensurePreviewTimer(); renderPreviewShell(); });
    bind('pvToggle', () => { const t = activeTab(); if (t) { t.mode = t.mode === 'edit' ? 'render' : 'edit'; renderPreviewShell(); } });
    bind('pvSave', savePreviewTab);
    bind('pvHistory', loadPreviewHistory);
    document.querySelectorAll('[data-rev]').forEach(el => el.onclick = () => loadPreviewRevision(el.dataset.rev));
  }

  async function savePreviewTab() {
    const tab = activeTab(), editor = document.getElementById('previewEditor');
    if (!tab || !editor) return;
    try {
      await apiFetch('/api/preview/file', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tab.rel, content: editor.value, expected_mtime_ns: tab.mtime }) });
      showToast('已保存'); tab.mode = 'render'; reloadPreviewTab();
    } catch (e) { showToast(e.status === 409 ? '文件已被修改，请刷新后再保存' : '保存失败'); }
  }

  async function loadPreviewHistory() {
    const tab = activeTab();
    if (!tab) return;
    try {
      tab.history = await apiFetch('/api/preview/git-history?path=' + encodeURIComponent(tab.rel)); tab.revision = null; renderPreviewShell();
    } catch (e) { showToast('历史加载失败'); }
  }

  async function loadPreviewRevision(rev) {
    const tab = activeTab();
    if (!tab || !rev) return;
    try {
      tab.revision = await apiFetch('/api/preview/git-revision?path=' + encodeURIComponent(tab.rel) + '&rev=' + encodeURIComponent(rev)); renderPreviewShell();
    } catch (e) { showToast('版本加载失败'); }
  }

  /* ==================== 并行子代理任务看板 ==================== */

  // 打开子代理任务看板
  async function openSubagentBoardSheet() {
    if (!state.activeThreadId) { showToast('请先打开一个云端会话'); return; }
    openSheet('子代理任务看板', '<div class="board-loading">加载中…</div>', true);
    let data;
    try {
      data = (await apiFetch('/api/threads/' + encodeURIComponent(state.activeThreadId) + '/subagent-board')) || {};
    } catch (e) { showToast('看板加载失败'); return; }
    const stats = data.stats || {};
    const lanes = [['running', '运行中'], ['review', '回交主审'], ['done', '已完成'], ['failed', '失败']];
    const cards = Array.isArray(data.tasks) ? data.tasks.filter(Boolean) : [];
    const statCard = (l, v) => '<span class="bstat"><em>' + l + '</em>' + esc(v == null ? 0 : v) + '</span>';
    const renderCard = (t, depth) => {
      const kids = (Array.isArray(t.children) ? t.children.filter(Boolean) : []).map(c => renderCard(c, depth + 1)).join('');
      return '<div class="bcard" data-run="' + esc(t.run_id || '') + '" style="margin-left:' + depth * 14 + 'px">' +
        '<div class="btitle">' + esc(t.title || t.run_id || '') + '</div><div class="bmeta">' +
        '<span class="badge st-' + esc(t.status || '') + '">' + esc(t.status || '') + '</span>' +
        (t.files_changed ? '<span>变更 ' + esc(t.files_changed) + '</span>' : '') +
        (t.duration_ms != null ? '<span>' + Math.round(t.duration_ms / 1000) + 's</span>' : '') +
        (t.cost != null ? '<span>' + esc(t.cost) + '</span>' : '') + '</div>' + kids + '</div>';
    };
    const laneHtml = lanes.map(l => {
      const items = cards.filter(t => t.lane === l[0] || (l[0] === 'review' && t.status === 'awaiting_review'));
      return '<div class="blane"><div class="blane-title">' + l[1] + '（' + items.length + '）</div>' +
        (items.map(t => renderCard(t, 0)).join('') || '<div class="empty">暂无任务</div>') + '</div>';
    }).join('');
    const html = '<div class="board"><div class="bstats">' +
      statCard('总计', stats.total) + statCard('运行中', stats.running) + statCard('回交主审', stats.review) +
      statCard('已完成', stats.done) + statCard('失败', stats.failed) + statCard('变更文件', stats.files_changed) +
      statCard('耗时(s)', stats.duration_ms != null ? Math.round(stats.duration_ms / 1000) : 0) +
      statCard('费用', stats.cost != null ? stats.cost : 0) + '</div>' +
      '<div class="blanes">' + laneHtml + '</div></div>';
    openSheet('子代理任务看板', html, true);
    document.querySelectorAll('[data-run]').forEach(el => el.onclick = () => {
      const runId = el.dataset.run;
      closeSheet();
      if (runId && typeof openSubagent === 'function') openSubagent(runId);
    });
  }

  /* ==================== 导出 ==================== */

  window.syncCoworkChip = syncCoworkChip;
  window.openCoworkSkillsSheet = openCoworkSkillsSheet;
  window.openPreviewSheet = openPreviewSheet;
  window.openSubagentBoardSheet = openSubagentBoardSheet;
  window.CoworkPreviewBoard = { preview, coworkState, loadCoworkState, syncCoworkChip, openCoworkSkillsSheet, openPreviewSheet, openSubagentBoardSheet, stopPreviewTimer };
})();
