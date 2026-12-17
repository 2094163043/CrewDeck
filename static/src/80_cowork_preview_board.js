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
      // 列表重绘前记住弹窗滚动位置，重建后同步恢复，避免搜索/切层/详情时跳顶。
      const scrollContainer = host.closest('#sheetBody') || host.parentElement;
      const prevScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;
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
        (assistants.length > 0 ? '<div class="assistant-caps is-preset-strip"><span class="assistant-strip-label">助手预设</span>' + assistants.map(a =>
          '<button type="button" class="caps' + (a.id === ui.assistantId ? ' is-active' : '') + '" data-asst="' + esc(a.id) + '">' + esc(a.name || a.id) + '</button>').join('') + '</div>' : '') +
        '<div class="skill-filter">' + SKILL_LAYERS.map(l => {
          const count = l[0] === 'all' ? skills.length : skills.filter(s => s.layer === l[0]).length;
          return '<button type="button" class="caps' + (ui.layer === l[0] ? ' is-active' : '') + '" data-layer="' + l[0] + '">' + l[1] + ' ' + count + '</button>';
        }).join('') +
          '<span class="ext-search-wrap"><span class="ext-search-icon" aria-hidden="true">' +
          '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="4"/><path d="m9.2 9.2 3.3 3.3"/></svg></span>' +
          '<input type="search" class="skill-kw" placeholder="搜索技能…" value="' + esc(ui.keyword) + '" style="font-size:16px"></span>' +
          '<button type="button" id="skillNewBtn" class="soft-btn is-sm is-accent">新建自定义</button></div>' +
        editorHtml() + '<div class="skill-list">' + (rows || '<div class="empty">暂无匹配技能</div>') + '</div>';
      if (scrollContainer) scrollContainer.scrollTop = prevScrollTop;

      host.querySelectorAll('[data-asst]').forEach(b => b.onclick = () => {
        ui.assistantId = coworkState.assistantId = b.dataset.asst;
        saveCoworkState().then(syncCoworkChip); render();
      });
      host.querySelectorAll('[data-layer]').forEach(b => b.onclick = () => { ui.layer = b.dataset.layer; render(); });
      const kw = host.querySelector('.skill-kw');
      if (typeof ui.caret === 'number' && kw) {
        // 搜索框重聚焦不拉动弹窗滚动，并保留用户原来的光标位置。
        kw.focus({ preventScroll: true });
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
      if (nameInput) {
        nameInput.focus({ preventScroll: true });
        // 编辑器位于列表下方时才温和定位到可见区域，不裸 focus 把弹窗拉回顶部。
        const form = document.getElementById('skillEditorForm') || nameInput;
        const body = document.getElementById('sheetBody');
        if (body) {
          const editorRect = form.getBoundingClientRect();
          const bodyRect = body.getBoundingClientRect();
          if (editorRect.top < bodyRect.top || editorRect.bottom > bodyRect.bottom)
            form.scrollIntoView({ block: 'nearest' });
        }
      }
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

  const preview = { tabs: [], active: 0, tree: [], tools: { office_cli: false, libreoffice: false }, timer: null, autoSync: false, treeFilter: '', workspace: '' };
  const esc = s => escapeHtml(s == null ? '' : String(s));
  function stopPreviewTimer() { if (preview.timer) { clearInterval(preview.timer); preview.timer = null; } }

  // 常见二进制扩展名集合：后端 kind 缺失时兜底拦截包体/媒体/字体/数据库等二进制文件
  const BINARY_EXTS = ['apk', 'ipa', 'aab', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'exe', 'msi', 'dmg', 'pkg',
    'deb', 'rpm', 'bin', 'so', 'dylib', 'dll', 'wasm', 'jar', 'aar', 'class', 'pyc', 'mp4', 'mkv', 'mov', 'avi', 'webm',
    'mp3', 'wav', 'flac', 'aac', 'ogg', 'ttf', 'otf', 'woff', 'woff2', 'sqlite', 'db', 'ico'];

  // 根据后端 kind 与扩展名推断文件类型：优先采纳后端结论，'text' 归入 'code'
  function fileKind(rel, backendKind) {
    const backendMap = { binary: 'binary', image: 'image', pdf: 'pdf', office: 'office', csv: 'csv',
      markdown: 'markdown', html: 'html', diff: 'diff', text: 'code' };
    if (backendKind && backendMap[backendKind]) return backendMap[backendKind];
    const ext = (rel.split('.').pop() || '').toLowerCase();
    if (BINARY_EXTS.includes(ext)) return 'binary';
    if (ext === 'md' || ext === 'markdown') return 'markdown';
    if (ext === 'html' || ext === 'htm') return 'html';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return 'image';
    if (ext === 'pdf') return 'pdf';
    if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext)) return 'office';
    if (ext === 'csv') return 'csv';
    if (ext === 'diff' || ext === 'patch') return 'diff';
    return 'code';
  }

  // 目录树请求：无外部工作区覆盖时保持裸路径（兼容旧 mock 的精确 URL 匹配）
  function previewTreeUrl() {
    return preview.workspace ? '/api/preview/tree?workspace=' + encodeURIComponent(preview.workspace) : '/api/preview/tree';
  }
  // 带 path 的接口统一 path= 为第一个查询参数，workspace 追加在后
  function previewPathUrl(base, rel) {
    let url = base + '?path=' + encodeURIComponent(rel);
    if (preview.workspace) url += '&workspace=' + encodeURIComponent(preview.workspace);
    return url;
  }
  // raw 直链：path 在前，工作区优先取预览面板锚定值，兜底外部选中工作区
  function previewRawUrl(rel, extra) {
    const ws = preview.workspace || previewWorkspaceDir();
    let url = '/api/preview/raw?path=' + encodeURIComponent(rel);
    if (ws) url += '&workspace=' + encodeURIComponent(ws);
    return url + (extra || '');
  }

  // 打开实时预览弹窗：workspaceDir 为外部（消息胶囊/预览桥）解析出的允许工作区目录
  async function openPreviewSheet(initialRelPath, workspaceDir) {
    if(typeof activateRightDockMode==='function')activateRightDockMode('files');
    preview.tabs = []; preview.active = 0; preview.autoSync = false; preview.treeFilter = '';
    // 仅当传入有效 workspace_dir 时记录，保证后续预览请求锚定同一工作区
    preview.workspace = typeof workspaceDir === 'string' && workspaceDir ? workspaceDir : '';
    stopPreviewTimer(); renderPreviewShell();
    await Promise.all([
      // 兼容后端 { nodes } 与旧 mock 数组两种目录树结构
      apiFetch(previewTreeUrl()).then(t => { preview.tree = Array.isArray(t) ? t : (t && Array.isArray(t.nodes) ? t.nodes : []); }).catch(() => {}),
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
      const d = (await apiFetch(previewPathUrl('/api/preview/file', tab.rel))) || {};
      tab.body = d; tab.etag = d.etag || null; tab.mtime = d.mtime_ns || null;
      // 后端返回有效 kind 时纠正扩展名推断，二进制文件据此走专用信息卡
      if (d.kind) tab.kind = fileKind(tab.rel, d.kind);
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
        const st = await apiFetch(previewPathUrl('/api/preview/stat', tab.rel));
        if (tab.etag != null && st.etag !== tab.etag) reloadPreviewTab();
      } catch (e) { /* 单次失败忽略 */ }
    }, 3000);
  }

  // 右栏统一空态：单色线性文件图标 + 主文案 + 副提示，收口为单一舒展居中空态。
  function previewStandbyHtml() {
    return '<div class="preview-empty is-standby"><span class="preview-empty-icon" aria-hidden="true">' +
      '<svg width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M4.5 8.5A2.5 2.5 0 0 1 7 6h5l2.5 3h6.5A2.5 2.5 0 0 1 23.5 11.5v9A2.5 2.5 0 0 1 21 23H7a2.5 2.5 0 0 1-2.5-2.5Z"/></svg></span>' +
      '<span class="preview-empty-title">从左栏选择文件开始预览</span>' +
      '<span class="preview-empty-hint">支持代码、Markdown、图片与表格文件</span></div>';
  }

  // 判定二进制预览：显式 binary 类型，或文本类接口返回 content 为 null
  function isBinaryPreview(tab) {
    if (!tab) return false;
    if (tab.kind === 'binary') return true;
    if (!tab.body || tab.body.error) return false;
    if (['image', 'pdf', 'office', 'html'].includes(tab.kind)) return false;
    return tab.body.content === null;
  }

  // 仅文本类文件可编辑；二进制文件绝不出现「编辑」「保存」入口
  function isEditableTab(tab) {
    return !!tab && ['code', 'diff', 'markdown', 'html'].includes(tab.kind) && !isBinaryPreview(tab);
  }

  // 文件大小人性化（B/KB/MB/GB/TB），非法输入返回空串
  function formatPreviewSize(bytes) {
    const n = Number(bytes);
    if (!isFinite(n) || n < 0) return '';
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return v.toFixed(1) + ' ' + units[i];
  }

  // 单色线性 SVG 图标库（stroke=currentColor，16 网格基准），杜绝系统彩色 Emoji
  function pvIcon(name, size) {
    const s = size || 13;
    const bodies = {
      folder: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3.2l1.6 1.8h4.2A1.5 1.5 0 0 1 14 6.3v5.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5Z"/>',
      file: '<path d="M4 2h5.2L12 4.8V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M9.2 2v2.8H12"/>',
      binary: '<path d="M4 2h5.2L12 4.8V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M9.2 2v2.8H12"/><path d="m5.6 9.2 2.4 2.4 2.4-2.4"/>',
      refresh: '<path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7"/><path d="M13.4 2.4v2.8h-2.8"/>',
      sync: '<path d="M3 8a5 5 0 0 1 8.5-3.5L13 6"/><path d="M13 2.8V6h-3.2"/><path d="M13 8a5 5 0 0 1-8.5 3.5L3 10"/><path d="M3 13.2V10h3.2"/>',
      edit: '<path d="m3.4 10.7 6.3-6.3 1.9 1.9-6.3 6.3-2.2.3Z"/><path d="m9.7 4.4 1.9 1.9"/>',
      save: '<path d="M3 3h7.6L13 5.4V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"/><path d="M5.2 3v3h5.4V3"/><path d="M5.2 14v-4h5.6v4"/>',
      download: '<path d="M8 2.6v7.2"/><path d="m5.2 7 2.8 2.8L10.8 7"/><path d="M3 13h10"/>',
      draft: '<path d="M4 2h5.2L12 4.8V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M8 6.6v4.2"/><path d="M5.9 8.7h4.2"/>',
      history: '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.8V8l2.3 1.5"/>',
      close: '<path d="m4.5 4.5 7 7"/><path d="m11.5 4.5-7 7"/>'
    };
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (bodies[name] || bodies.file) + '</svg>';
  }

  function renderPreviewBody(tab) {
    if (!tab) return previewStandbyHtml();
    if (!tab.body) return '<div class="preview-empty">加载中…</div>';
    if (tab.body.error) return '<div class="preview-empty">' + esc(tab.body.error) + '</div>';
    // 二进制文件：居中信息卡替代空灰条，绝不渲染编辑器与代码块
    if (isBinaryPreview(tab)) {
      const ext = (tab.rel.split('.').pop() || '').toLowerCase();
      const size = formatPreviewSize(tab.body.size);
      const meta = '<em>' + esc(ext ? ext.toUpperCase() : '二进制') + '</em>' + (size ? '<em>' + esc(size) + '</em>' : '');
      return '<div class="preview-binary-card">' +
        '<span class="pv-bin-icon" aria-hidden="true">' + pvIcon('binary', 40) + '</span>' +
        '<span class="pv-bin-name" title="' + esc(tab.rel) + '">' + esc(tab.rel.split('/').pop() || tab.rel) + '</span>' +
        '<span class="pv-bin-path" title="' + esc(tab.rel) + '">' + esc(tab.rel) + '</span>' +
        '<span class="pv-bin-meta">' + meta + '</span>' +
        '<span class="pv-bin-hint">二进制文件暂不支持在线预览，可下载到本地查看</span>' +
        '<span class="pv-bin-actions">' +
        '<button type="button" class="pv-op-btn is-primary" data-pv-action="download">' + pvIcon('download') + '<span>下载到本地</span></button>' +
        '<button type="button" class="pv-op-btn" data-pv-action="draft">' + pvIcon('draft') + '<span>加入草稿</span></button>' +
        '</span></div>';
    }
    const raw = previewRawUrl(tab.rel, '&t=' + Date.now());
    const editable = isEditableTab(tab);
    if (editable && tab.mode === 'edit')
      return '<textarea class="preview-editor" id="previewEditor">' + esc(tab.body.content || '') + '</textarea>';
    // 空文本文件：柔和居中空态提示，仍可通过顶部「编辑」写入内容，避免一条扁空灰条
    if (editable && tab.body.content === '')
      return '<div class="preview-empty is-empty-file">空文件，点击顶部「编辑」填写内容</div>';
    switch (tab.kind) {
      case 'markdown': return '<div class="preview-md">' + (tab.body.rendered_html ||
        (typeof renderMarkdown === 'function' ? renderMarkdown(tab.body.content || '', 'preview-md') : '<pre class="preview-code"><code>' + esc(tab.body.content || '') + '</code></pre>')) + '</div>';
      case 'html': return '<iframe class="preview-frame" sandbox="allow-scripts" src="' + raw + '"></iframe>';
      case 'image': return '<img class="preview-img" src="' + raw + '" alt="' + esc(tab.rel) + '">';
      case 'pdf': return '<iframe class="preview-frame" src="' + raw + '"></iframe>';
      case 'office': return '<iframe class="preview-frame" src="' + previewPathUrl('/api/preview/office-pdf', tab.rel) + '"></iframe>';
      case 'csv': {
        // 兼容后端 { csv_header, csv_rows } 与旧 mock 仅 { csv_rows }（首行为表头）两种结构
        const rows = Array.isArray(tab.body.csv_rows) ? tab.body.csv_rows : [];
        const header = Array.isArray(tab.body.csv_header) ? tab.body.csv_header : (rows[0] || []);
        const bodyRows = Array.isArray(tab.body.csv_header) ? rows : rows.slice(1);
        return '<div class="preview-csv-wrap"><table class="preview-csv"><thead><tr>' +
          header.map(c => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' +
          bodyRows.map(rw => '<tr>' + (rw || []).map(c => '<td>' + esc(c) + '</td>').join('') + '</tr>').join('') +
          '</tbody></table></div>';
      }
      default: return '<pre class="preview-code"><code>' + esc(tab.body.content || '') + '</code></pre>';
    }
  }

  function renderHistory(tab) {
    // 兼容旧数组与后端 { commits } 两种版本历史结构
    const list = Array.isArray(tab.history) ? tab.history :
      (tab.history && Array.isArray(tab.history.commits) ? tab.history.commits : []);
    const items = (Array.isArray(list) ? list.filter(Boolean) : []).map(h => {
      const rev = h.commit || h.rev || h.hash || h.short_hash || '';
      const msg = h.message || h.subject || '';
      const time = h.time || h.date || '';
      const author = h.author || '';
      return '<div class="prev-item" data-rev="' + esc(rev) + '"><span class="prev-msg">' + esc(msg) +
        '</span><span class="prev-time">' + (author ? esc(author) + ' · ' : '') + esc(time) + '</span></div>';
    }).join('');
    const diff = tab.revision ? '<pre class="preview-code prev-diff">' + esc(tab.revision.diff || tab.revision.content || '') + '</pre>' : '';
    // 历史面板顶部标题栏 + 收起按钮
    return '<div class="prev-panel"><div class="prev-head"><span class="prev-title">版本历史</span>' +
      '<button type="button" id="pvHistoryClose" class="pv-op-btn" title="收起历史" aria-label="收起历史">' + pvIcon('close') + '</button></div>' +
      '<div class="prev-list">' + (items || '<div class="empty">无历史版本</div>') + '</div>' + diff + '</div>';
  }

  // 渲染目录树行（含过滤与空态）；独立成函数供搜索局部刷新复用
  function renderTreeHtml() {
    const kw = preview.treeFilter.toLowerCase();
    const treeRows = [];
    (function walk(nodes, depth) {
      (Array.isArray(nodes) ? nodes.filter(Boolean) : []).forEach(n => {
        // 兼容后端 rel_path/is_dir 与旧 mock rel/type 两种节点字段
        const nodeRel = n.rel_path || n.rel || '';
        const isDir = n.is_dir === true || n.type === 'dir';
        const match = !kw || nodeRel.toLowerCase().includes(kw) || String(n.name || '').toLowerCase().includes(kw);
        if (isDir) {
          if (match || depth < 6) {
            treeRows.push('<div class="ptree-dir" style="padding-left:' + depth * 12 + 'px">' +
              '<span class="ptree-ico" aria-hidden="true">' + pvIcon('folder') + '</span>' +
              '<span class="ptree-label" title="' + esc(nodeRel) + '">' + esc(n.name || nodeRel) + '</span></div>');
            walk(n.children, depth + 1);
          }
        } else if (match) {
          treeRows.push('<div class="ptree-file' + (activeTab() && activeTab().rel === nodeRel ? ' is-active' : '') +
            '" style="padding-left:' + depth * 12 + 'px" data-open="' + esc(nodeRel) + '">' +
            '<span class="ptree-ico" aria-hidden="true">' + pvIcon('file') + '</span>' +
            '<span class="ptree-label" title="' + esc(nodeRel) + '">' + esc(n.name || nodeRel) + '</span></div>');
        }
      });
    })(preview.tree, 0);
    return treeRows.join('') || '<div class="empty ptree-empty"><span class="ptree-empty-icon" aria-hidden="true">' +
      '<svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h6a2 2 0 0 1 2 2V16a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg></span>' +
      '<span class="ptree-empty-text">空目录</span><span class="ptree-empty-hint">工作区暂无可预览文件</span></div>';
  }

  // 仅为目录树行绑定打开事件（供整面板渲染与搜索局部刷新共用）
  function bindTreeEvents() {
    document.querySelectorAll('[data-open]').forEach(el => el.onclick = () => openPreviewTab(el.dataset.open));
  }

  // 元信息条：左侧完整相对路径，右侧扩展名/类型/大小/行数徽章
  function renderMetaBar(tab) {
    const ext = (tab.rel.split('.').pop() || '').toLowerCase();
    const kindLabels = { code: '代码', markdown: 'Markdown', html: 'HTML', image: '图片', pdf: 'PDF',
      office: 'Office', csv: 'CSV', diff: 'Diff', binary: '二进制' };
    const chips = [];
    if (ext) chips.push('<span class="pv-meta-chip">' + esc(ext) + '</span>');
    chips.push('<span class="pv-meta-chip">' + esc(kindLabels[tab.kind] || '文件') + '</span>');
    if (tab.body && tab.body.size != null) {
      const size = formatPreviewSize(tab.body.size);
      if (size) chips.push('<span class="pv-meta-chip">' + esc(size) + '</span>');
    }
    if (tab.body && typeof tab.body.line_count === 'number' && tab.body.line_count > 0)
      chips.push('<span class="pv-meta-chip">' + esc(String(tab.body.line_count)) + ' 行</span>');
    return '<div class="pv-meta-bar"><span class="pv-meta-path" title="' + esc(tab.rel) + '">' + esc(tab.rel) + '</span>' +
      '<span class="pv-meta-badges">' + chips.join('') + '</span></div>';
  }

  // 操作工具栏：按钮统一 pv-op-btn + 单色线性图标；主组常用操作，次组下载/草稿/历史
  function renderOpBar(tab) {
    const btn = (id, icon, label, cls) =>
      '<button type="button" id="' + id + '" class="pv-op-btn' + (cls ? ' ' + cls : '') + '" title="' + label + '">' +
      pvIcon(icon) + '<span>' + label + '</span></button>';
    const mainGroup = btn('pvRefresh', 'refresh', '刷新') +
      '<button type="button" id="pvAuto" class="pv-op-btn' + (preview.autoSync ? ' is-on' : '') + '" title="自动同步">' +
      pvIcon('sync') + '<span>自动同步</span><span class="pv-sync-dot" aria-hidden="true"></span></button>';
    const editGroup = (isEditableTab(tab) ? btn('pvToggle', 'edit', tab.mode === 'edit' ? '预览' : '编辑') : '') +
      (isEditableTab(tab) && tab.mode === 'edit' ? btn('pvSave', 'save', '保存', 'is-primary') : '');
    const endGroup = btn('pvDownload', 'download', '下载到本地') +
      btn('pvToDraft', 'draft', '加入草稿') +
      btn('pvHistory', 'history', '版本历史', tab.history ? 'is-on' : '');
    return '<span class="pops-group">' + mainGroup + editGroup + '</span>' +
      '<span class="pops-group is-end">' + endGroup + '</span>';
  }

  function renderPreviewShell() {
    const tab = activeTab();
    // 已打开的同页重绘不再调用 openSheet（它会无条件归零），改为原地更新正文。
    const sheet = document.getElementById('sheetOverlay');
    const body = document.getElementById('sheetBody');
    const previousRoot = sheet && !sheet.hidden && body ? body.querySelector('.preview-board') : null;
    const samePage = !!previousRoot;
    const prevScrollTop = samePage && body ? body.scrollTop : 0;
    // 切换不同文件标签也会重建左侧树，须一并保留文件树的阅读位置。
    const previousTree = samePage ? previousRoot.querySelector('.ptree') : null;
    const prevTreeScrollTop = previousTree ? previousTree.scrollTop : 0;
    const sameFile = samePage && previousRoot.dataset.previewRel === (tab ? tab.rel : '');
    // 同一文件的刷新、自动同步、编辑切换与版本切换保留内部滚动位置。
    const scrollSelectors = ['.pbody', '.preview-code', '.preview-md', '.preview-csv-wrap', '.preview-editor', '.prev-list', '.prev-diff'];
    const innerScrollTops = sameFile ? scrollSelectors.map(selector =>
      Array.from(previousRoot.querySelectorAll(selector), el => el.scrollTop)) : [];
    // 页签：图标 + 名称（title 完整相对路径）+ 独立关闭符，长文件名省略时 × 不被裁切
    const tabBar = preview.tabs.map((t, i) =>
      '<button type="button" class="ptab' + (i === preview.active ? ' is-active' : '') + '" data-tab="' + i + '">' +
      '<span class="ptab-ico" aria-hidden="true">' + pvIcon(t.kind === 'binary' ? 'binary' : 'file') + '</span>' +
      '<span class="ptab-name" title="' + esc(t.rel) + '">' + esc(t.rel.split('/').pop()) + '</span>' +
      '<span class="ptab-x" data-close="' + i + '" title="关闭标签" aria-label="关闭标签">×</span></button>').join('');
    // 引擎徽标：兼容后端 officecli/soffice 对象结构与旧 mock 布尔字段
    const tools = preview.tools || {};
    const officeCliOk = !!(tools.office_cli || (tools.officecli && tools.officecli.available));
    const libreOfficeOk = !!(tools.libreoffice || (tools.soffice && tools.soffice.available) || tools.pdf_ready);
    const toolsBadge = '<span class="tool-badge' + (officeCliOk ? ' ok' : '') + '"><span class="tool-dot" aria-hidden="true"></span>OfficeCLI</span>' +
      '<span class="tool-badge' + (libreOfficeOk ? ' ok' : '') + '"><span class="tool-dot" aria-hidden="true"></span>LibreOffice</span>';
    // 左栏：预览引擎条 + 带放大镜图标的树搜索框（soft-input 化，消灭浏览器原生黑边方框）。
    const html = '<div class="preview-board" data-preview-rel="' + esc(tab ? tab.rel : '') + '"><div class="preview-left">' +
      '<div class="preview-tools preview-tools-bar"><span class="preview-tools-label">预览引擎</span>' + toolsBadge + '</div>' +
      '<div class="pv-search-wrap"><span class="pv-search-icon" aria-hidden="true">' +
      '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="4"/><path d="m9.2 9.2 3.3 3.3"/></svg></span>' +
      '<input type="search" id="pvTreeSearch" class="soft-input pv-tree-search" placeholder="搜索文件…" value="' + esc(preview.treeFilter) + '"></div>' +
      '<div class="ptree">' + renderTreeHtml() + '</div></div>' +
      // 无标签时整体隐藏页签条，避免与右栏空态重复输出「从左栏选择文件」虚线框。
      '<div class="preview-right"><div class="ptabs"' + (preview.tabs.length ? '' : ' hidden') + '>' + tabBar + '</div>' +
      (tab ? renderMetaBar(tab) : '') +
      // 无标签时隐藏操作栏，避免留空边框。
      '<div class="pops"' + (tab ? '' : ' hidden') + '>' + (tab ? renderOpBar(tab) : '') + '</div>' +
      '<div class="pbody">' + renderPreviewBody(tab) + '</div>' +
      (tab && tab.history ? renderHistory(tab) : '') + '</div></div>';
    if (samePage) {
      body.innerHTML = html;
      body.scrollTop = prevScrollTop;
      const nextTree = body.querySelector('.ptree');
      if (nextTree) nextTree.scrollTop = prevTreeScrollTop;
      if (sameFile) {
        const root = body.querySelector('.preview-board');
        scrollSelectors.forEach((selector, index) => {
          root.querySelectorAll(selector).forEach((el, i) => {
            if (innerScrollTops[index][i] != null) el.scrollTop = innerScrollTops[index][i];
          });
        });
      }
    } else {
      // 首次打开仍走 openSheet，从顶部开始。
      openSheet('工作区实时预览', html, true);
    }
    bindTreeEvents();
    // 搜索仅局部刷新 .ptree 并重绑 [data-open]，绝不整面板重绘导致输入框丢焦点
    const search = document.getElementById('pvTreeSearch');
    if (search) search.oninput = () => {
      preview.treeFilter = search.value;
      const treeEl = document.querySelector('.ptree');
      if (treeEl) treeEl.innerHTML = renderTreeHtml();
      bindTreeEvents();
    };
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
    bind('pvToggle', () => { const t = activeTab(); if (t && isEditableTab(t)) { t.mode = t.mode === 'edit' ? 'render' : 'edit'; renderPreviewShell(); } });
    bind('pvSave', savePreviewTab);
    bind('pvHistory', loadPreviewHistory);
    bind('pvHistoryClose', loadPreviewHistory);
    bind('pvDownload', downloadActivePreviewFile);
    bind('pvToDraft', appendActivePreviewToDraft);
    document.querySelectorAll('[data-rev]').forEach(el => el.onclick = () => loadPreviewRevision(el.dataset.rev));
    // 二进制信息卡内的动作按钮
    document.querySelectorAll('[data-pv-action]').forEach(el => el.onclick = () => {
      if (el.dataset.pvAction === 'download') downloadActivePreviewFile();
      else if (el.dataset.pvAction === 'draft') appendActivePreviewToDraft();
    });
  }

  async function savePreviewTab() {
    const tab = activeTab(), editor = document.getElementById('previewEditor');
    if (!tab || !editor) return;
    try {
      await apiFetch('/api/preview/file', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tab.rel, content: editor.value, expected_mtime_ns: tab.mtime,
          workspace: preview.workspace || previewWorkspaceDir() || undefined }) });
      showToast('已保存'); tab.mode = 'render'; reloadPreviewTab();
    } catch (e) { showToast(e.status === 409 ? '文件已被修改，请刷新后再保存' : '保存失败'); }
  }

  async function loadPreviewHistory() {
    const tab = activeTab();
    if (!tab) return;
    // 已展开且未出错时再次点击即收起
    if (tab.history) { tab.history = null; tab.revision = null; renderPreviewShell(); return; }
    try {
      tab.history = await apiFetch(previewPathUrl('/api/preview/git-history', tab.rel));
      tab.revision = null; renderPreviewShell();
    } catch (e) { showToast('历史加载失败'); }
  }

  async function loadPreviewRevision(rev) {
    const tab = activeTab();
    if (!tab || !rev) return;
    try {
      tab.revision = await apiFetch(previewPathUrl('/api/preview/git-revision', tab.rel) + '&rev=' + encodeURIComponent(rev));
      renderPreviewShell();
    } catch (e) { showToast('版本加载失败'); }
  }

  // 当前预览对应的允许工作区目录（raw 下载与路径解析共用）
  function previewWorkspaceDir() {
    return (state.selectedWorkspace && state.selectedWorkspace.dir) || '';
  }

  // 「下载到本地」：走后端 download=1 的 attachment 响应头触发浏览器附件下载
  function downloadActivePreviewFile() {
    const tab = activeTab();
    if (!tab || !tab.rel) { showToast('当前没有可下载的文件'); return; }
    const a = document.createElement('a');
    // workspace 优先取预览面板锚定值，path 保持首参；download=1 触发浏览器附件下载
    a.href = previewRawUrl(tab.rel, '&download=1');
    a.download = tab.rel.split('/').pop() || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // 「加入草稿」：把当前预览文件以 @路径 简洁引用追加到对话输入框末尾并保存草稿
  function appendActivePreviewToDraft() {
    const tab = activeTab();
    if (!tab || !tab.rel) { showToast('当前没有可引用的文件'); return; }
    // 优先对话主输入框（index.html 中的 promptInput），找不到时回退到页面首个文本域
    const input = document.getElementById('promptInput') ||
      document.querySelector('.composer-textarea') || document.querySelector('textarea');
    if (!input) { showToast('未找到对话输入框'); return; }
    const ref = '@' + tab.rel;
    const cur = String(input.value || '');
    if (cur === ref || cur.endsWith(' ' + ref) || cur.endsWith('\n' + ref)) { input.focus(); return; }
    input.value = cur + (cur && !/\s$/.test(cur) ? ' ' : '') + ref;
    // 触发 input 事件让草稿自动保存逻辑生效，并聚焦方便续写
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    showToast('已将文件路径加入草稿');
  }

  // 供外部按原始路径直达预览：先经后端安全解析（工作区白名单 + 逃逸/敏感文件复核），合法时打开预览定位该文件
  async function openPreviewByPath(rawPath, workspaceDir) {
    const target = String(rawPath || '').trim();
    if (!target) return { ok: false, reason: '路径为空' };
    let data;
    try {
      data = await apiFetch('/api/preview/resolve?workspace_dir=' + encodeURIComponent(workspaceDir || '') +
        '&path=' + encodeURIComponent(target));
    } catch (e) {
      // 非 200（越界/不存在/敏感文件）：返回失败原因，调用方可优雅降级为复制路径
      return { ok: false, reason: (e && e.status === 404) ? '文件不存在' : (e && e.message) || '路径解析失败' };
    }
    if (!data || data.ok === false || !data.rel_path) return { ok: false, reason: '路径不在允许工作区内' };
    if (data.is_dir) return { ok: false, reason: '目标是目录，无法预览' };
    if(typeof activateRightDockMode==='function')activateRightDockMode('files');
    // 预览面板已打开时单标签复用直接定位；否则整体打开预览抽屉并加载该文件
    const sheet = document.getElementById('sheetOverlay');
    if (sheet && !sheet.hidden && document.querySelector('.preview-board')) openPreviewTab(data.rel_path);
    // 把解析出的有效工作区目录传给预览面板，后续 tree/file/stat 等请求锚定同一工作区
    else void openPreviewSheet(data.rel_path, data.workspace_dir || workspaceDir || '');
    return { ok: true, workspace_dir: data.workspace_dir || workspaceDir || '', rel_path: data.rel_path };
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

  // Dock 与页面事件绑定统一由主初始化完成后的微任务挂载；VM / SSR 环境没有 document 时不创建定时器。
  if (typeof document !== 'undefined' && typeof initRightDockController === 'function') {
    queueMicrotask(() => initRightDockController());
  }

  window.syncCoworkChip = syncCoworkChip;
  window.openCoworkSkillsSheet = openCoworkSkillsSheet;
  window.openPreviewSheet = openPreviewSheet;
  window.openSubagentBoardSheet = openSubagentBoardSheet;
  // 路径直达预览桥：外部（消息正文胶囊等）可按原始路径打开预览，失败时优雅降级
  window.TailAIPreviewBridge = { openPreviewByPath };
  window.CoworkPreviewBoard = { preview, coworkState, loadCoworkState, syncCoworkChip, openCoworkSkillsSheet, openPreviewSheet, openSubagentBoardSheet, stopPreviewTimer, openPreviewByPath };
})();
