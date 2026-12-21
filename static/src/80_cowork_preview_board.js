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
        (selected.has(t.id) ? ' checked' : '') + '> ' + esc(t.label || t.id) + '</label>';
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
        '<label>名称<input id="skillEdName" class="soft-input" type="text" required value="' + esc(editor.name || '') + '" placeholder="技能名称"></label>' +
        '<label>标识 Slug<input id="skillEdSlug" class="soft-input" type="text" required value="' + esc(editor.slug || '') + '" placeholder="小写字母、数字或短横线"' +
        (editing ? ' readonly' : '') + '></label>' +
        '<label>简介<input id="skillEdDesc" class="soft-input" type="text" value="' + esc(editor.description || '') + '" placeholder="一句话说明技能用途"></label>' +
        '<label>标签<input id="skillEdTags" class="soft-input" type="text" value="' + esc(tags) + '" placeholder="输入标签，逗号分隔"></label>' +
        '<label>正文 Markdown<textarea id="skillEdBody" class="soft-input" rows="8" placeholder="填写技能说明与执行指令…">' + esc(editor.body || '') + '</textarea></label>' +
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
          '<div class="skill-main"><label class="skill-check"><input type="checkbox" data-toggle="' + esc(id) + '"' + (on ? ' checked' : '') + '> ' +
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
          '<input type="search" class="skill-kw" placeholder="搜索技能…" value="' + esc(ui.keyword) + '"></span>' +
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
          if (editorRect.top < bodyRect.top || editorRect.bottom > bodyRect.bottom) {
            if (typeof scrollChildIntoContainer === 'function') scrollChildIntoContainer(body, form, { block: 'nearest' });
            else body.scrollTop = Math.max(0, (Number(body.scrollTop) || 0) + Math.min(0, editorRect.top - bodyRect.top) + Math.max(0, editorRect.bottom - bodyRect.bottom));
          }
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

  const preview = { tabs: [], active: 0, tree: [], tools: { office_cli: false, libreoffice: false }, timer: null, autoSync: false, treeFilter: '', workspace: '',
    dev: { url: '', annotate: false }, annotGlobalCleanup: null, annotFrameCleanup: null, annotTimers: [] };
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
  // 带 path 的接口统一 path= 为第一个查询参数，workspace 追加在后；缺省回退预览面板锚定工作区
  function previewPathUrl(base, rel, extraWorkspace) {
    const ws = extraWorkspace !== undefined && extraWorkspace !== null ? extraWorkspace : preview.workspace;
    let url = base + '?path=' + encodeURIComponent(rel);
    if (ws) url += '&workspace=' + encodeURIComponent(ws);
    return url;
  }
  // raw 直链：path 在前，优先取标签自身工作区，缺省回退预览面板锚定值/外部选中工作区
  function previewRawUrl(rel, extra, extraWorkspace) {
    const ws = extraWorkspace !== undefined && extraWorkspace !== null
      ? extraWorkspace : (preview.workspace || previewWorkspaceDir());
    let url = '/api/preview/raw?path=' + encodeURIComponent(rel);
    if (ws) url += '&workspace=' + encodeURIComponent(ws);
    return url + (extra || '');
  }

  /* ==================== 本机开发预览与元素点选批注 ==================== */

  // 读取运行时能力开关（兼容打包作用域与测试沙箱）
  function previewReadCap(name) {
    try {
      if (typeof hasCap === 'function') return !!hasCap(name);
      if (typeof window !== 'undefined' && typeof window.__tailaiHasCap === 'function') return !!window.__tailaiHasCap(name);
    } catch (_) { /* 能力读取失败按未开启处理 */ }
    return false;
  }

  // 读取当前运行时画像（local / vps），用于避免 vps 默认能力误开跨域注入
  function previewRuntimeProfile() {
    try {
      if (typeof state !== 'undefined' && state && state.runtimeProfile) return String(state.runtimeProfile);
      if (typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset)
        return String(document.documentElement.dataset.runtimeProfile || '');
    } catch (_) {}
    return '';
  }

  // local 模式能力判定：既要求能力开启，也排除显式 vps 画像
  function isLocalModeActive() {
    const profile = previewRuntimeProfile();
    let cap;
    try {
      if (typeof hasCap === 'function') cap = !!hasCap('local_preview_annotate');
      else if (typeof window !== 'undefined' && typeof window.__tailaiHasCap === 'function')
        cap = !!window.__tailaiHasCap('local_preview_annotate');
      else cap = profile === 'local';
    } catch (_) { cap = false; }
    if (!cap) return false;
    if (profile === 'vps') return false;
    return true;
  }

  // 本机开发地址安全校验：仅放行 loopback http 地址与同源相对路径
  function normalizeLocalDevUrl(input) {
    let raw = String(input == null ? '' : input).trim();
    if (!raw) return '';
    if (/[\u0000-\u001f\u007f\s]/.test(raw)) return '';
    if (raw.includes('\\')) return '';
    if (/^(?:javascript|file|data|vbscript|blob|about|ftp):/i.test(raw)) return '';
    // 纯端口输入按 127.0.0.1 归一化，方便填写本地 Vite/Webpack 端口
    if (/^\d{2,5}$/.test(raw)) {
      const port = Number(raw);
      return port >= 1 && port <= 65535 ? 'http://127.0.0.1:' + port : '';
    }
    // 无协议 loopback 地址补齐 http://
    if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#].*)?$/i.test(raw)) raw = 'http://' + raw;
    if (raw.startsWith('//')) return '';
    const m = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d+))?(?:[/?#].*)?$/i.exec(raw);
    if (m) {
      if (m[2] != null) {
        const port = Number(m[2]);
        if (!(port >= 1 && port <= 65535)) return '';
      }
      return raw;
    }
    // 同源相对路径（/xxx、./xxx、../xxx），拒绝协议相对外链与任意外网地址
    if (/^\/(?!\/)/.test(raw) || /^\.\.?\//.test(raw)) return raw;
    return '';
  }

  // 判定当前预览是否可开启元素点选批注：loopback/同源预览始终可用，外链仅 local 能力开启时可用
  function isLocalAnnotateEligible(url) {
    const raw = String(url == null ? '' : url).trim();
    if (raw && /^(?:javascript|file|data|vbscript|blob):/i.test(raw)) return false;
    if (raw && normalizeLocalDevUrl(raw)) return true;
    return isLocalModeActive();
  }

  // CSS 标识符转义（无浏览器 CSS.escape 时使用保守转义）
  function cssEscapeIdent(value) {
    const text = String(value == null ? '' : value);
    try {
      if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') return CSS.escape(text);
    } catch (_) {}
    return text.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  // 生成稳定且尽量唯一的 CSS 选择器：优先 id，其次 class + nth-of-type 祖先路径
  function buildUniqueCssSelector(el) {
    if (!el) return '';
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const tagOf = node => String(node && (node.tagName || node.nodeName) || '').toLowerCase();
    if (el.id) {
      const idSel = '#' + cssEscapeIdent(el.id);
      try {
        if (!doc || typeof doc.querySelectorAll !== 'function') return idSel;
        const matches = doc.querySelectorAll(idSel);
        if (!matches || matches.length <= 1 || matches[0] === el) return idSel;
      } catch (_) { return idSel; }
    }
    const parts = [];
    let cur = el;
    let guard = 0;
    while (cur && cur.nodeType !== 9 && guard++ < 64) {
      const tag = tagOf(cur);
      if (!tag || tag === '#document' || tag === 'html') break;
      if (cur.id && parts.length > 0) {
        parts.unshift('#' + cssEscapeIdent(cur.id));
        break;
      }
      let seg = tag;
      const classes = [];
      try {
        if (cur.classList && typeof cur.classList.length === 'number') {
          for (let i = 0; i < cur.classList.length; i++) classes.push(cur.classList[i]);
        } else if (typeof cur.className === 'string') {
          classes.push.apply(classes, cur.className.trim().split(/\s+/).filter(Boolean));
        } else if (cur.className && typeof cur.className.baseVal === 'string') {
          classes.push.apply(classes, cur.className.baseVal.trim().split(/\s+/).filter(Boolean));
        }
      } catch (_) {}
      const usableClasses = classes.slice(0, 2);
      if (usableClasses.length) seg += '.' + usableClasses.map(cssEscapeIdent).join('.');
      const parent = cur.parentElement || cur.parentNode;
      if (parent && parent.children) {
        try {
          const siblings = Array.prototype.slice.call(parent.children).filter(s => tagOf(s) === tag);
          if (siblings.length > 1) {
            const idx = siblings.indexOf(cur);
            if (idx >= 0) seg += ':nth-of-type(' + (idx + 1) + ')';
          }
        } catch (_) {}
      }
      parts.unshift(seg);
      if (tag === 'body') break;
      cur = parent;
    }
    return parts.join(' > ');
  }

  // 提取元素文本摘要并做空白归一与截断，缺文本时回退到可读属性
  function extractElementSummary(el, maxLen) {
    const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 80;
    if (!el) return '';
    let raw = '';
    if (typeof el.innerText === 'string' && el.innerText.trim()) raw = el.innerText;
    else if (typeof el.textContent === 'string' && el.textContent.trim()) raw = el.textContent;
    if (!raw) {
      const attrs = ['aria-label', 'title', 'alt', 'placeholder'];
      if (typeof el.getAttribute === 'function') {
        for (const name of attrs) {
          try {
            const value = el.getAttribute(name);
            if (value && String(value).trim()) { raw = String(value); break; }
          } catch (_) {}
        }
      }
      if (!raw) raw = el.ariaLabel || el.title || el.alt || el.placeholder || '';
    }
    if (!raw) {
      const tag = String(el.tagName || el.nodeName || '元素').toLowerCase();
      raw = '<' + tag + '>';
    }
    const text = String(raw).replace(/\s+/g, ' ').trim();
    if (text.length <= limit) return text;
    return text.slice(0, Math.max(1, limit - 1)) + '…';
  }

  // 组装结构化元素批注提示词（包含页面/路径、选择器、文本摘要、视口、快照引用与批注）
  function formatElementAnnotationPrompt(info) {
    const data = info && typeof info === 'object' ? info : {};
    const url = data.url || data.pageUrl || data.page_url || data.path || data.filePath || data.file_path || data.rel || '';
    const selector = data.selector || data.cssSelector || data.css_selector || '';
    const summaryRaw = data.summary != null ? data.summary : (data.textSummary != null ? data.textSummary : (data.text != null ? data.text : ''));
    let viewport = data.viewport || data.viewportSize || null;
    let vw = '', vh = '';
    if (viewport && typeof viewport === 'object') {
      vw = viewport.width != null ? viewport.width : (viewport.w != null ? viewport.w : '');
      vh = viewport.height != null ? viewport.height : (viewport.h != null ? viewport.h : '');
    } else if (typeof viewport === 'string') {
      const vm = /(\d+)\s*[x×X]\s*(\d+)/.exec(viewport);
      if (vm) { vw = vm[1]; vh = vm[2]; }
    }
    if (vw === '') vw = data.viewportWidth != null ? data.viewportWidth : (data.width != null ? data.width : (data.vw != null ? data.vw : ''));
    if (vh === '') vh = data.viewportHeight != null ? data.viewportHeight : (data.height != null ? data.height : (data.vh != null ? data.vh : ''));
    const viewportText = (vw !== '' || vh !== '') ? String(vw === '' ? '?' : vw) + 'x' + String(vh === '' ? '?' : vh) : '未知';
    const note = data.note != null ? data.note : (data.comment != null ? data.comment : (data.annotation != null ? data.annotation : ''));
    const snapshot = data.snapshot || data.snapshotRef || data.snapshot_ref || data.previewRef || '';
    const rect = data.rect || data.bounds || null;
    const lines = ['【前端元素批注】'];
    lines.push('页面：' + (url ? String(url) : '（未提供）'));
    lines.push('CSS 选择器：' + (selector ? String(selector) : '（未提供）'));
    lines.push('元素文本摘要：' + (summaryRaw ? String(summaryRaw) : '（无文本）'));
    lines.push('视口信息：' + viewportText);
    if (rect && typeof rect === 'object') {
      const rx = Math.round(Number(rect.x != null ? rect.x : (rect.left || 0)) || 0);
      const ry = Math.round(Number(rect.y != null ? rect.y : (rect.top || 0)) || 0);
      const rw = Math.round(Number(rect.width || 0) || 0);
      const rh = Math.round(Number(rect.height || 0) || 0);
      lines.push('元素边界：' + rx + ',' + ry + ' ' + rw + 'x' + rh);
    }
    if (snapshot) lines.push('预览快照/引用：' + String(snapshot));
    lines.push('用户批注：' + (String(note == null ? '' : note).trim() || '（未填写）'));
    lines.push('请定位上述选择器对应的元素并按批注调整样式/交互。');
    return lines.join('\n');
  }

  // 生成同源页面的轻量快照引用（页面 URL/源 + 视口 + 元素 DOM 片段）
  function capturePreviewSnapshot(iframe, el, meta) {
    const data = meta && typeof meta === 'object' ? meta : {};
    let outer = '';
    try {
      if (el && el.outerHTML) outer = String(el.outerHTML).replace(/\s+/g, ' ').slice(0, 240);
    } catch (_) {}
    const vp = data.viewport && data.viewport.width != null
      ? String(data.viewport.width) + 'x' + String(data.viewport.height) : '';
    const parts = [];
    if (data.url) parts.push('源 ' + data.url);
    if (vp) parts.push('视口 ' + vp);
    if (data.selector) parts.push('元素 ' + data.selector);
    if (outer) parts.push('DOM快照 ' + outer);
    return parts.join(' | ') || '当前预览快照引用';
  }

  // 注入点选批注所需的轻量样式（不改动其他样式文件）
  function ensurePreviewAnnotStyles() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    try {
      if (typeof document.getElementById === 'function' && document.getElementById('pvAnnotStyles')) return;
      const style = document.createElement('style');
      style.id = 'pvAnnotStyles';
      style.textContent = [
        '.pv-dev-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid rgba(128,138,160,.22);font-size:12px;line-height:1.4}',
        '.pv-dev-label{color:#8b93a1;white-space:nowrap}',
        '.pv-dev-input{flex:1;min-width:160px;height:28px;padding:0 8px;border-radius:6px;border:1px solid rgba(128,138,160,.35);background:transparent;color:inherit;font-size:12px}',
        '.pv-stage{position:relative;display:flex;flex-direction:column;flex:1;min-height:0;height:100%}',
        '.pv-stage .preview-frame{flex:1;min-height:0}',
        '.pv-dev-frame.is-annotating{cursor:crosshair}',
        '.pv-annot-hint{align-self:flex-start;margin:6px 8px;padding:4px 10px;border-radius:999px;background:rgba(77,141,255,.16);color:#6ea2ff;font-size:12px;pointer-events:none}',
        '.pv-annot-pop{position:absolute;z-index:40;width:280px;max-width:calc(100% - 16px);box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid rgba(128,138,160,.35);background:#1c212b;color:#e8edf5;box-shadow:0 10px 28px rgba(0,0,0,.35);font-size:12px}',
        '.pv-annot-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}',
        '.pv-annot-pop-head code{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:#8fb7ff}',
        '.pv-annot-close{border:0;background:transparent;color:#9aa4b2;cursor:pointer;font-size:16px;line-height:1;padding:0 4px}',
        '.pv-annot-sum{color:#9aa4b2;margin-bottom:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.pv-annot-input{width:100%;box-sizing:border-box;height:30px;padding:0 8px;border-radius:6px;border:1px solid rgba(128,138,160,.35);background:rgba(255,255,255,.04);color:#e8edf5;font-size:12px}',
        '.pv-annot-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}',
        '.pv-annot-tip{color:#7f8896;font-size:11px}',
        '.pv-annot-fallback{position:absolute;z-index:35;left:12px;right:12px;bottom:12px;max-width:520px;margin:0 auto;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid rgba(128,138,160,.35);background:#1c212b;color:#e8edf5;box-shadow:0 10px 28px rgba(0,0,0,.35);font-size:12px}',
        '.pv-annot-fallback-title{font-weight:600;margin-bottom:4px}',
        '.pv-annot-fallback-hint{color:#9aa4b2;margin-bottom:8px;line-height:1.5}',
        '.pv-annot-fallback-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px}',
        '.pv-annot-fallback-grid .pv-annot-input{min-width:0}',
        '.pv-annot-fallback-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px}'
      ].join('');
      const host = document.head || document.documentElement;
      if (host && typeof host.appendChild === 'function') host.appendChild(style);
    } catch (_) { /* 样式注入失败不影响功能 */ }
  }

  // 当前预览页面的批注目标地址（优先本机开发预览，其次同源 HTML 工作区文件）
  function currentPreviewTarget(tab) {
    if (preview.dev && preview.dev.url) return preview.dev.url;
    if (tab && tab.kind === 'html' && tab.body && !tab.body.error)
      return previewRawUrl(tab.rel, '', previewTabWorkspace(tab));
    return '';
  }

  // 是否展示本机开发预览工具条：local 模式全量展示，其余仅在可批注 HTML 预览时展示
  function shouldShowDevPreview(tab) {
    if (isLocalModeActive()) return true;
    const target = currentPreviewTarget(tab);
    return !!target && isLocalAnnotateEligible(target);
  }

  // 点选批注开关按钮（data 属性绑定，允许工具栏与开发预览条复用同一动作）
  function renderAnnotateToggleButton(tab) {
    const target = currentPreviewTarget(tab);
    const hasFrame = !!(preview.dev && preview.dev.url) || !!(tab && tab.kind === 'html' && tab.body && !tab.body.error);
    const canAnnotate = !!target && hasFrame && isLocalAnnotateEligible(target);
    const on = !!(preview.dev && preview.dev.annotate) && canAnnotate;
    const title = canAnnotate ? '点选页面元素添加样式批注' : '当前预览不支持元素批注';
    return '<button type="button" id="pvAnnotate" class="pv-op-btn pv-op-annotate' + (on ? ' is-on' : '') + '" data-pv-annotate-toggle="1"' +
      (canAnnotate ? '' : ' disabled') + ' title="' + title + '">' + pvIcon('edit') +
      '<span>点选元素批注</span></button>';
  }

  // 本机开发预览工具条：地址输入、加载/返回与批注开关（不占用普通文件预览简洁度）
  function renderDevPreviewBar(tab) {
    if (!shouldShowDevPreview(tab)) return '';
    const devUrl = (preview.dev && preview.dev.url) || '';
    const toggle = tab ? '' : renderAnnotateToggleButton(tab);
    return '<div class="pv-dev-bar" id="pvDevBar">' +
      '<span class="pv-dev-label">本机开发预览</span>' +
      '<input type="text" id="pvDevUrl" class="soft-input pv-dev-input" placeholder="输入本地预览地址" value="' + esc(devUrl) + '" aria-label="本机开发预览地址">' +
      '<button type="button" id="pvDevLoad" class="pv-op-btn" title="加载本机开发服务">加载</button>' +
      (devUrl ? '<button type="button" id="pvDevExit" class="pv-op-btn" title="关闭本机预览并回到文件预览">返回文件</button>' : '') +
      toggle + '</div>';
  }

  // 点选批注中的等待提示条
  function renderAnnotateHintHtml(text) {
    return '<div class="pv-annot-hint" id="pvAnnotHint">' + esc(text) + '</div>';
  }

  // 本机开发预览 iframe 正文（跨端口时后续由 setupPreviewAnnotation 优雅降级）
  function renderDevPreviewBody() {
    const url = (preview.dev && preview.dev.url) || '';
    const annotating = !!(preview.dev && preview.dev.annotate);
    return '<div class="pv-stage" id="pvStage" style="position:relative;display:flex;flex-direction:column;flex:1;min-height:0;height:100%">' +
      '<iframe class="preview-frame pv-dev-frame' + (annotating ? ' is-annotating' : '') + '" id="pvPreviewFrame" data-pv-src="' + esc(url) + '" sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups" src="' + esc(url) + '"></iframe>' +
      (annotating ? renderAnnotateHintHtml('点选元素批注已开启：点击页面元素添加批注，Esc 取消选择') : '') +
      '</div>';
  }

  // 安全的 iframe 同源文档读取：跨域/沙箱访问被拒绝时返回 null，绝不抛出 SecurityError
  function safeIframeDocument(iframe) {
    if (!iframe) return null;
    try {
      const win = iframe.contentWindow;
      if (win) void win.location.href;
      const doc = iframe.contentDocument || (win && win.document);
      if (!doc) return null;
      void doc.documentElement;
      return doc;
    } catch (_) { return null; }
  }

  // 读取预览视口尺寸，同源不可读时退回 iframe 盒尺寸
  function readIframeViewport(iframe, doc) {
    try {
      const win = doc && (doc.defaultView || iframe && iframe.contentWindow);
      if (win && win.innerWidth && win.innerHeight)
        return { width: Math.round(win.innerWidth), height: Math.round(win.innerHeight) };
    } catch (_) {}
    try {
      if (iframe && typeof iframe.getBoundingClientRect === 'function') {
        const rect = iframe.getBoundingClientRect();
        if (rect && rect.width && rect.height) return { width: Math.round(rect.width), height: Math.round(rect.height) };
      }
    } catch (_) {}
    return { width: 0, height: 0 };
  }

  // 当前预览页面对外展示的引用（URL 或工作区文件路径）
  function currentPreviewPageRef(iframe) {
    if (preview.dev && preview.dev.url) return preview.dev.url;
    const tab = activeTab();
    if (tab && tab.rel) return tab.rel;
    try {
      if (iframe) {
        const src = iframe.getAttribute ? iframe.getAttribute('src') : '';
        if (src) return src;
      }
    } catch (_) {}
    return '';
  }

  // 定位对话输入框（复用 index.html 的 promptInput 与草稿自动保存逻辑）
  function getComposerInput() {
    if (typeof document === 'undefined') return null;
    return document.getElementById('promptInput') ||
      document.querySelector('.composer-textarea') || document.querySelector('textarea');
  }

  // 将元素批注写入对话输入区并触发草稿保存与聚焦
  function appendAnnotationToDraft(promptText) {
    const text = String(promptText == null ? '' : promptText).trim();
    if (!text) return false;
    const input = getComposerInput();
    if (!input) { showToast('未找到对话输入框'); return false; }
    const cur = String(input.value || '');
    input.value = (cur ? cur + (/\s$/.test(cur) ? '' : '\n\n') : '') + text;
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    try { input.focus(); } catch (_) {}
    try {
      if (typeof input.setSelectionRange === 'function') {
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
    } catch (_) {}
    showToast('已将元素批注写入对话输入框');
    return true;
  }

  // 清理上一次点选批注的监听与临时浮层
  function cleanupPreviewAnnotation() {
    if (preview.annotDocCleanup) {
      try { preview.annotDocCleanup(); } catch (_) {}
      preview.annotDocCleanup = null;
    }
    if (preview.annotGlobalCleanup) {
      try { preview.annotGlobalCleanup(); } catch (_) {}
      preview.annotGlobalCleanup = null;
    }
    if (preview.annotFrameCleanup) {
      try { preview.annotFrameCleanup(); } catch (_) {}
      preview.annotFrameCleanup = null;
    }
    if (Array.isArray(preview.annotTimers)) {
      preview.annotTimers.forEach(timer => { try { clearTimeout(timer); } catch (_) {} });
      preview.annotTimers = [];
    }
  }

  // 极简批注浮层：Enter 提交（不拦截 IME 选词），Esc 取消
  function openAnnotationPopup(el, ctx) {
    const data = ctx || {};
    const stage = data.stage;
    const iframe = data.iframe;
    if (!stage || typeof document === 'undefined' || typeof document.createElement !== 'function') return { close: () => {} };
    ensurePreviewAnnotStyles();
    const old = stage.querySelector('.pv-annot-pop');
    if (old) old.remove();
    const selector = buildUniqueCssSelector(el);
    const summary = extractElementSummary(el);
    const viewport = readIframeViewport(iframe, data.doc);
    const frameHref = (() => {
      try { if (data.doc && data.doc.defaultView && data.doc.defaultView.location) return data.doc.defaultView.location.href; } catch (_) {}
      try { if (iframe && iframe.getAttribute) return iframe.getAttribute('src') || ''; } catch (_) {}
      return '';
    })();
    const pageRef = currentPreviewPageRef(iframe);
    const pop = document.createElement('div');
    pop.className = 'pv-annot-pop';
    pop.id = 'pvAnnotPop';
    pop.innerHTML = '<div class="pv-annot-pop-head"><code title="' + esc(selector) + '">' + esc(selector || '未生成选择器') + '</code>' +
      '<button type="button" class="pv-annot-close" id="pvAnnotCancel" title="取消 (Esc)" aria-label="取消">×</button></div>' +
      '<div class="pv-annot-sum" title="' + esc(summary) + '">' + esc(summary) + ' · ' + viewport.width + 'x' + viewport.height + '</div>' +
      '<input type="text" id="pvAnnotNote" class="pv-annot-input" placeholder="描述要修改的样式/交互，Enter 提交" autocomplete="off">' +
      '<div class="pv-annot-actions"><span class="pv-annot-tip">Esc 取消 · Enter 提交</span>' +
      '<button type="button" id="pvAnnotSubmit" class="pv-op-btn is-primary">写入对话</button></div>';
    stage.appendChild(pop);
    // 定位到元素下方，越界时翻到元素上方
    try {
      const stageRect = stage.getBoundingClientRect ? stage.getBoundingClientRect() : { left: 0, top: 0, width: 400, height: 600 };
      const frameRect = iframe && iframe.getBoundingClientRect ? iframe.getBoundingClientRect() : stageRect;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, bottom: 0, width: 0, height: 0 };
      let left = (frameRect.left - stageRect.left) + rect.left;
      let top = (frameRect.top - stageRect.top) + rect.bottom + 8;
      left = Math.max(8, Math.min(left, Math.max(8, (stageRect.width || 400) - 288)));
      if (top + 140 > (stageRect.height || 600) - 8)
        top = Math.max(8, (frameRect.top - stageRect.top) + rect.top - 148);
      pop.style.left = Math.round(left) + 'px';
      pop.style.top = Math.round(top) + 'px';
    } catch (_) {}
    const input = pop.querySelector('#pvAnnotNote');
    let composing = false;
    let closed = false;
    const clearSelection = typeof data.clearSelection === 'function' ? data.clearSelection : () => {};
    const onGlobalKey = ev => {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); clearSelection(); }
    };
    const close = () => {
      if (closed) return;
      closed = true;
      try { document.removeEventListener('keydown', onGlobalKey, true); } catch (_) {}
      if (preview.annotGlobalCleanup === onGlobalKey) preview.annotGlobalCleanup = null;
      try { pop.remove(); } catch (_) {}
    };
    const submit = () => {
      const note = String(input ? input.value : '').trim();
      const rect = (() => {
        try {
          if (el && typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect();
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }
        } catch (_) {}
        return null;
      })();
      const snapshot = capturePreviewSnapshot(iframe, el, {
        url: frameHref || pageRef, viewport, selector
      });
      const prompt = formatElementAnnotationPrompt({
        url: pageRef || frameHref, selector, summary, viewport, rect,
        snapshot, note: note || '请优化该元素的样式与布局'
      });
      appendAnnotationToDraft(prompt);
      close();
      clearSelection();
    };
    try { document.addEventListener('keydown', onGlobalKey, true); preview.annotGlobalCleanup = onGlobalKey; } catch (_) {}
    if (input) {
      input.addEventListener('compositionstart', () => { composing = true; });
      input.addEventListener('compositionend', () => { composing = false; });
      input.addEventListener('keydown', ev => {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); clearSelection(); return; }
        if (ev.key === 'Enter') {
          if (ev.isComposing || composing || ev.keyCode === 229 || ev.key === 'Process') return;
          ev.preventDefault();
          submit();
        }
      });
      try { input.focus({ preventScroll: true }); } catch (_) { try { input.focus(); } catch (_) {} }
    }
    const cancelBtn = pop.querySelector('#pvAnnotCancel');
    if (cancelBtn) cancelBtn.onclick = () => { close(); clearSelection(); };
    const submitBtn = pop.querySelector('#pvAnnotSubmit');
    if (submitBtn) submitBtn.onclick = submit;
    return { close };
  }

  // 同源 iframe 注入：轻量高亮框 + hover/click 监听 + 父级批注浮层
  function attachIframeAnnotate(iframe, doc, stage) {
    if (!doc || !doc.documentElement) return;
    try {
      const oldStyle = doc.getElementById && doc.getElementById('__tailai_annot_style');
      if (oldStyle) oldStyle.remove();
      const oldBox = doc.getElementById && doc.getElementById('__tailai_annot_highlight');
      if (oldBox) oldBox.remove();
    } catch (_) {}
    const host = doc.body || doc.documentElement;
    if (!host || typeof doc.createElement !== 'function') return;
    const hl = doc.createElement('div');
    hl.id = '__tailai_annot_highlight';
    hl.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #4d8dff;background:rgba(77,141,255,.14);border-radius:3px;box-sizing:border-box;display:none;';
    host.appendChild(hl);
    let locked = null;
    let activePopup = null;
    const prevCursor = doc.documentElement.style && doc.documentElement.style.cursor || '';
    try { if (doc.documentElement.style) doc.documentElement.style.cursor = 'crosshair'; } catch (_) {}
    const positionHighlight = target => {
      try {
        if (!target || typeof target.getBoundingClientRect !== 'function') { hl.style.display = 'none'; return; }
        const r = target.getBoundingClientRect();
        hl.style.display = 'block';
        hl.style.left = r.left + 'px';
        hl.style.top = r.top + 'px';
        hl.style.width = Math.max(0, r.width) + 'px';
        hl.style.height = Math.max(0, r.height) + 'px';
      } catch (_) { hl.style.display = 'none'; }
    };
    const clearSelection = () => {
      locked = null;
      hl.style.display = 'none';
      if (activePopup) { try { activePopup.close(); } catch (_) {} activePopup = null; }
    };
    const onMove = ev => {
      if (locked) return;
      const target = ev && ev.target;
      if (!target || target === hl) return;
      positionHighlight(target);
    };
    const onClick = ev => {
      const target = ev && ev.target;
      if (!target || target === hl) return;
      if (ev.preventDefault) ev.preventDefault();
      if (ev.stopPropagation) ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      locked = target;
      positionHighlight(target);
      if (activePopup) { try { activePopup.close(); } catch (_) {} }
      activePopup = openAnnotationPopup(target, { doc, iframe, stage, clearSelection });
    };
    const onKey = ev => {
      if (ev && ev.key === 'Escape') {
        if (ev.preventDefault) ev.preventDefault();
        clearSelection();
      }
    };
    const onViewport = () => { if (locked) positionHighlight(locked); };
    try {
      doc.addEventListener('mousemove', onMove, true);
      doc.addEventListener('click', onClick, true);
      doc.addEventListener('keydown', onKey, true);
      doc.addEventListener('scroll', onViewport, true);
      doc.addEventListener('resize', onViewport, true);
    } catch (_) {}
    const cleanup = () => {
      clearSelection();
      try {
        doc.removeEventListener('mousemove', onMove, true);
        doc.removeEventListener('click', onClick, true);
        doc.removeEventListener('keydown', onKey, true);
        doc.removeEventListener('scroll', onViewport, true);
        doc.removeEventListener('resize', onViewport, true);
      } catch (_) {}
      try { if (doc.documentElement.style) doc.documentElement.style.cursor = prevCursor; } catch (_) {}
      try { if (hl && hl.parentNode) hl.parentNode.removeChild(hl); } catch (_) {}
    };
    preview.annotDocCleanup = cleanup;
  }

  // 跨域/跨端口的优雅降级面板：手动粘贴选择器或填写坐标 + 批注，绝不抛 SecurityError
  function showAnnotateFallback(stage, reason) {
    if (!stage || typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    if (stage.querySelector('.pv-annot-fallback')) return;
    ensurePreviewAnnotStyles();
    const iframe = document.getElementById('pvPreviewFrame');
    const viewport = readIframeViewport(iframe, null);
    const pageRef = currentPreviewPageRef(iframe);
    let frameSrc = pageRef;
    try { if (iframe && iframe.getAttribute) frameSrc = iframe.getAttribute('src') || pageRef; } catch (_) {}
    const panel = document.createElement('div');
    panel.className = 'pv-annot-fallback';
    panel.id = 'pvAnnotFallback';
    panel.innerHTML = '<div class="pv-annot-fallback-title">该预览受同源策略限制，已切换为手动批注</div>' +
      '<div class="pv-annot-fallback-hint">' + esc(reason || '跨端口 / 跨域 iframe 无法直接注入点选脚本') +
      '。请在开发者工具复制 CSS 选择器后粘贴到下方，或填写元素坐标与批注（视口 ' + viewport.width + 'x' + viewport.height + '）。</div>' +
      '<div class="pv-annot-fallback-grid">' +
      '<input type="text" id="pvFallbackSelector" class="pv-annot-input" placeholder="输入 CSS 选择器" autocomplete="off">' +
      '<input type="text" id="pvFallbackText" class="pv-annot-input" placeholder="元素文本摘要（可选）" autocomplete="off">' +
      '<input type="text" id="pvFallbackRect" class="pv-annot-input" placeholder="坐标 x,y,w,h（可选）" autocomplete="off">' +
      '<input type="text" id="pvFallbackNote" class="pv-annot-input" placeholder="批注说明，Enter 提交" autocomplete="off">' +
      '</div><div class="pv-annot-fallback-foot"><span class="pv-annot-tip">Esc 退出批注 · Enter 提交</span>' +
      '<span><button type="button" id="pvFallbackClose" class="pv-op-btn">退出批注</button> ' +
      '<button type="button" id="pvFallbackSubmit" class="pv-op-btn is-primary">写入对话</button></span></div>';
    stage.appendChild(panel);
    const selectorInput = panel.querySelector('#pvFallbackSelector');
    const textInput = panel.querySelector('#pvFallbackText');
    const rectInput = panel.querySelector('#pvFallbackRect');
    const noteInput = panel.querySelector('#pvFallbackNote');
    let composing = false;
    const closePanel = () => {
      try { panel.remove(); } catch (_) {}
      if (preview.annotGlobalCleanup === onGlobalKey) preview.annotGlobalCleanup = null;
      try { document.removeEventListener('keydown', onGlobalKey, true); } catch (_) {}
    };
    const onGlobalKey = ev => {
      if (ev.key === 'Escape') { ev.preventDefault(); preview.dev.annotate = false; closePanel(); renderPreviewShell(); }
    };
    const submit = () => {
      const selector = String(selectorInput ? selectorInput.value : '').trim();
      const summary = String(textInput ? textInput.value : '').trim();
      const note = String(noteInput ? noteInput.value : '').trim();
      const rectRaw = String(rectInput ? rectInput.value : '').trim();
      if (!selector && !rectRaw && !note) { showToast('请填写 CSS 选择器、坐标或批注说明'); return; }
      let rect = null;
      const rm = /(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)(?:\s*[,，\s]\s*(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?))?/.exec(rectRaw);
      if (rm) rect = { x: Number(rm[1]), y: Number(rm[2]), width: Number(rm[3] || 0), height: Number(rm[4] || 0) };
      const snapshot = capturePreviewSnapshot(iframe, null, { url: frameSrc, viewport, selector });
      const prompt = formatElementAnnotationPrompt({
        url: pageRef || frameSrc, selector, summary,
        viewport, rect, snapshot, note: note || '请优化该元素的样式与布局'
      });
      appendAnnotationToDraft(prompt);
      closePanel();
    };
    try { document.addEventListener('keydown', onGlobalKey, true); preview.annotGlobalCleanup = onGlobalKey; } catch (_) {}
    [selectorInput, textInput, rectInput, noteInput].forEach(input => {
      if (!input) return;
      input.addEventListener('compositionstart', () => { composing = true; });
      input.addEventListener('compositionend', () => { composing = false; });
      input.addEventListener('keydown', ev => {
        if (ev.key === 'Escape') { ev.preventDefault(); preview.dev.annotate = false; closePanel(); renderPreviewShell(); return; }
        if (ev.key === 'Enter') {
          if (ev.isComposing || composing || ev.keyCode === 229 || ev.key === 'Process') return;
          ev.preventDefault();
          submit();
        }
      });
    });
    const submitBtn = panel.querySelector('#pvFallbackSubmit');
    if (submitBtn) submitBtn.onclick = submit;
    const closeBtn = panel.querySelector('#pvFallbackClose');
    if (closeBtn) closeBtn.onclick = () => { preview.dev.annotate = false; closePanel(); renderPreviewShell(); };
  }

  // 渲染后按需绑定同源 iframe 点选批注或拉起跨域降级面板
  function setupPreviewAnnotation() {
    cleanupPreviewAnnotation();
    if (!preview.dev || !preview.dev.annotate) return;
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const iframe = document.getElementById('pvPreviewFrame');
    const stage = document.getElementById('pvStage');
    if (!iframe || !stage) return;
    ensurePreviewAnnotStyles();
    let attached = false;
    const fallback = () => showAnnotateFallback(stage, '跨端口 / 跨域 iframe 无法读取页面内容，已自动降级为手动选择器或坐标批注');
    const tryAttach = () => {
      if (attached || !preview.dev || !preview.dev.annotate) return;
      const doc = safeIframeDocument(iframe);
      if (!doc || !doc.documentElement) { fallback(); return; }
      const src = (() => { try { return String(iframe.getAttribute ? iframe.getAttribute('src') || '' : ''); } catch (_) { return ''; } })();
      let currentHref = '';
      try { currentHref = doc.defaultView && doc.defaultView.location ? String(doc.defaultView.location.href || '') : ''; } catch (_) {}
      // iframe 仍停在 about:blank 时等待 load，避免注入被导航清空
      if (src && src !== 'about:blank' && currentHref === 'about:blank') return;
      if ((!doc.body || doc.readyState === 'loading') && src && src !== 'about:blank') return;
      attached = true;
      attachIframeAnnotate(iframe, doc, stage);
    };
    const onLoad = () => { tryAttach(); };
    try { iframe.addEventListener('load', onLoad); } catch (_) {}
    preview.annotFrameCleanup = () => { try { iframe.removeEventListener('load', onLoad); } catch (_) {} };
    tryAttach();
    if (!attached) {
      const timer = setTimeout(() => {
        if (!preview.dev || !preview.dev.annotate || attached) return;
        if (stage.querySelector('.pv-annot-fallback')) return;
        if (!safeIframeDocument(iframe)) fallback();
      }, 180);
      preview.annotTimers.push(timer);
    }
  }

  // 行号参数归一：仅接受正整数
  function normalizePreviewLine(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  }

  // 虚拟只读工作区哨兵：只读产物与全局只读预览均不落真实工作区目录
  const PREVIEW_ARTIFACT_WORKSPACE = '__artifact__';
  const PREVIEW_GLOBAL_READONLY_WORKSPACE = '__global_readonly__';

  // 判定工作区哨兵是否为虚拟只读作用域
  function isVirtualReadonlyWorkspace(workspace) {
    return workspace === PREVIEW_ARTIFACT_WORKSPACE || workspace === PREVIEW_GLOBAL_READONLY_WORKSPACE;
  }

  // 统一归一虚拟只读作用域：兼容 scope 与 workspace 哨兵两种写法
  function normalizePreviewScope(scope, workspace) {
    if (scope === 'global_readonly' || scope === PREVIEW_GLOBAL_READONLY_WORKSPACE || workspace === PREVIEW_GLOBAL_READONLY_WORKSPACE)
      return 'global_readonly';
    if (scope === 'artifact' || scope === PREVIEW_ARTIFACT_WORKSPACE || workspace === PREVIEW_ARTIFACT_WORKSPACE)
      return 'artifact';
    return scope || 'workspace';
  }

  // 按作用域返回固定虚拟工作区哨兵，真实作用域返回空串
  function virtualWorkspaceForScope(scope) {
    if (scope === 'global_readonly') return PREVIEW_GLOBAL_READONLY_WORKSPACE;
    if (scope === 'artifact') return PREVIEW_ARTIFACT_WORKSPACE;
    return '';
  }

  // 仅折叠绝对路径重复前导斜杠，避免绝对 rel_path 被拼出 //data/...
  function normalizePreviewPathText(value) {
    const text = String(value == null ? '' : value);
    if (text.charAt(0) === '/') return '/' + text.replace(/^\/+/, '');
    return text;
  }

  // 产物只读标签判定（scope=artifact 或工作区锚定为 __artifact__）
  function isArtifactTab(tab) {
    return !!tab && (tab.scope === 'artifact' || tab.workspace === PREVIEW_ARTIFACT_WORKSPACE);
  }

  // 全局只读预览标签判定（scope=global_readonly 或工作区锚定为 __global_readonly__）
  function isGlobalReadonlyTab(tab) {
    return !!tab && (tab.scope === 'global_readonly' || tab.workspace === PREVIEW_GLOBAL_READONLY_WORKSPACE);
  }

  // 任一虚拟只读标签判定：产物只读与全局只读共用只读保护
  function isReadonlyPreviewTab(tab) {
    return isArtifactTab(tab) || isGlobalReadonlyTab(tab);
  }

  // 标签请求工作区：虚拟只读标签固定使用自身哨兵，绝不回落到当前会话工作区
  function previewTabWorkspace(tab) {
    if (isGlobalReadonlyTab(tab)) return PREVIEW_GLOBAL_READONLY_WORKSPACE;
    if (isArtifactTab(tab)) return PREVIEW_ARTIFACT_WORKSPACE;
    return tab && tab.workspace !== undefined && tab.workspace !== null ? tab.workspace : preview.workspace;
  }

  // 打开实时预览弹窗：workspaceDir 为当前会话工作区，tabOpts 描述初始标签（含产物/跨工作区文件）
  async function openPreviewSheet(initialRelPath, workspaceDir, tabOpts) {
    if(typeof activateRightDockMode==='function')activateRightDockMode('files');
    const opts = tabOpts && typeof tabOpts === 'object' ? tabOpts : {};
    const incomingWs = typeof workspaceDir === 'string' ? workspaceDir : '';
    // 产物与全局只读均为虚拟只读作用域：不请求其目录树，左侧继续展示当前会话工作区
    const readonlyRequest = isVirtualReadonlyWorkspace(incomingWs) ||
      normalizePreviewScope(opts.scope, opts.workspace) === 'global_readonly' ||
      normalizePreviewScope(opts.scope, opts.workspace) === 'artifact';
    let anchorWs = isVirtualReadonlyWorkspace(incomingWs) ? '' : incomingWs;
    if (readonlyRequest && !anchorWs)
      anchorWs = (typeof state !== 'undefined' && state && state.workspaceDir) || preview.workspace || '';
    // 已打开且同会话：保留已有标签页与目录树，直接新增/切换标签
    const sheet = typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('sheetOverlay') : null;
    const existingBoard = typeof document !== 'undefined' && typeof document.querySelector === 'function'
      ? document.querySelector('.preview-board') : null;
    const panelOpen = !!(sheet && !sheet.hidden && existingBoard);
    const sameSession = !!(panelOpen && Array.isArray(preview.tabs) && (preview.workspace || '') === incomingWs
      && !isVirtualReadonlyWorkspace(incomingWs));
    if (sameSession) {
      if (initialRelPath) openPreviewTab(initialRelPath, opts);
      else renderPreviewShell();
      return;
    }
    preview.tabs = []; preview.active = 0; preview.autoSync = false; preview.treeFilter = '';
    preview.dev = { url: '', annotate: false };
    cleanupPreviewAnnotation();
    // 仅当传入有效 workspace_dir 时记录，保证后续预览请求锚定同一工作区
    preview.workspace = anchorWs;
    stopPreviewTimer(); renderPreviewShell();
    await Promise.all([
      // 兼容后端 { nodes } 与旧 mock 数组两种目录树结构
      apiFetch(previewTreeUrl()).then(t => { preview.tree = Array.isArray(t) ? t : (t && Array.isArray(t.nodes) ? t.nodes : []); }).catch(() => {}),
      apiFetch('/api/preview/tools').then(t => { preview.tools = t || preview.tools; }).catch(() => {})
    ]);
    renderPreviewShell();
    if (initialRelPath) openPreviewTab(initialRelPath, opts);
  }

  function openPreviewTab(rel, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const relPath = normalizePreviewPathText(typeof rel === 'string' ? rel : (rel && (rel.rel_path || rel.rel) || ''));
    if (!relPath) return null;
    const scope = normalizePreviewScope(options.scope || '', options.workspace || '');
    const virtualWs = virtualWorkspaceForScope(scope);
    let workspace;
    // 虚拟只读标签固定锚定自身哨兵，绝不被当前会话 preview.workspace 覆盖
    if (virtualWs) workspace = virtualWs;
    else if (options.workspace) workspace = options.workspace;
    else workspace = preview.workspace || '';
    const key = (workspace || '') + '::' + relPath;
    const fullPath = normalizePreviewPathText(options.fullPath || options.full_path || relPath);
    const lineStart = normalizePreviewLine(options.lineStart != null ? options.lineStart : options.line_start);
    const lineEnd = normalizePreviewLine(options.lineEnd != null ? options.lineEnd : options.line_end);
    const readonly = options.readonly === true || options.editable === false || !!virtualWs;
    const i = preview.tabs.findIndex(t => t.key === key || ((t.workspace || '') + '::' + t.rel) === key);
    if (i >= 0) {
      const existing = preview.tabs[i];
      const rangeChanged = existing.lineStart !== lineStart || existing.lineEnd !== lineEnd;
      existing.workspace = workspace;
      existing.scope = scope;
      existing.readonly = readonly || existing.readonly === true || scope === 'artifact' || scope === 'global_readonly';
      existing.fullPath = fullPath;
      existing.lineStart = lineStart;
      existing.lineEnd = lineEnd;
      if (rangeChanged) existing._lineScrollKey = '';
      preview.active = i;
      if (!existing.body) { renderPreviewShell(); reloadPreviewTab(existing); }
      else renderPreviewShell();
      return existing;
    }
    const tab = {
      key, rel: relPath, workspace, scope, readonly, fullPath, lineStart, lineEnd,
      kind: fileKind(relPath, options.kind), etag: null, mtime: null, body: null,
      mode: 'render', history: null, revision: null, _lineScrollKey: ''
    };
    preview.tabs.push(tab);
    preview.active = preview.tabs.length - 1;
    renderPreviewShell(); reloadPreviewTab(tab);
    return tab;
  }
  const activeTab = () => preview.tabs[preview.active] || null;

  // 重载指定或当前标签内容（按标签自身 workspace 请求）
  async function reloadPreviewTab(tabArg) {
    const tab = tabArg && tabArg.rel ? tabArg : activeTab();
    if (!tab) return;
    try {
      const d = (await apiFetch(previewPathUrl('/api/preview/file', tab.rel, previewTabWorkspace(tab)))) || {};
      tab.body = d; tab.etag = d.etag || null; tab.mtime = d.mtime_ns || null;
      // 后端返回作用域/只读结论时同步归一，虚拟只读标签固定保留哨兵与强制只读
      const responseScope = normalizePreviewScope(d.scope || '', d.workspace_dir || previewTabWorkspace(tab) || '');
      if (responseScope === 'global_readonly' || responseScope === 'artifact') {
        tab.scope = responseScope;
        tab.workspace = virtualWorkspaceForScope(responseScope);
        tab.readonly = true;
      } else if (d.scope) {
        tab.scope = responseScope;
      }
      if (d.readonly === true || d.editable === false) tab.readonly = true;
      if (d.full_path) tab.fullPath = normalizePreviewPathText(d.full_path);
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
        const st = await apiFetch(previewPathUrl('/api/preview/stat', tab.rel, previewTabWorkspace(tab)));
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

  // 仅文本类文件可编辑；产物只读、全局只读、显式 readonly 与二进制文件绝不出现「编辑」「保存」入口
  function isEditableTab(tab) {
    if (!tab || tab.readonly === true || isReadonlyPreviewTab(tab)) return false;
    if (tab.body && (tab.body.editable === false || tab.body.readonly === true)) return false;
    return ['code', 'diff', 'markdown', 'html'].includes(tab.kind) && !isBinaryPreview(tab);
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
      copy: '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M10.5 5.5V4.2A1.2 1.2 0 0 0 9.3 3H4.2A1.2 1.2 0 0 0 3 4.2v5.1a1.2 1.2 0 0 0 1.2 1.2h1.3"/>',
      external: '<path d="M9.5 3H13v3.5"/><path d="M13 3 7.5 8.5"/><path d="M11.5 9.2V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.8"/>',
      close: '<path d="m4.5 4.5 7 7"/><path d="m11.5 4.5-7 7"/>'
    };
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (bodies[name] || bodies.file) + '</svg>';
  }

  // 带行号的代码/纯文本渲染：保持 .preview-code 兼容，按行输出 .pv-code-line 并高亮 lineStart..lineEnd
  function renderCodeLinesHtml(tab, content) {
    const text = String(content == null ? '' : content).replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    if (!lines.length) lines.push('');
    const start = normalizePreviewLine(tab && tab.lineStart);
    const end = start ? Math.max(start, normalizePreviewLine(tab && tab.lineEnd) || start) : 0;
    const rows = lines.map((line, index) => {
      const no = index + 1;
      const hl = start > 0 && no >= start && no <= end;
      return '<div class="pv-code-line' + (hl ? ' is-line-highlight' : '') + '" data-line="' + no + '">' +
        '<span class="pv-line-no" aria-hidden="true">' + no + '</span>' +
        '<span class="pv-line-text">' + esc(line) + '</span></div>';
    }).join('');
    return '<div class="preview-code pv-code-lines">' + rows + '</div>';
  }

  // 高亮行一次性居中滚动：同一行号区间只滚一次，切换行号后重新触发
  function scrollPreviewHighlightIntoView(tab) {
    if (!tab) return false;
    const start = normalizePreviewLine(tab.lineStart);
    if (!start) return false;
    const end = Math.max(start, normalizePreviewLine(tab.lineEnd) || start);
    const key = start + ':' + end;
    if (tab._lineScrollKey === key) return false;
    if (typeof document === 'undefined') return false;
    const root = typeof document.getElementById === 'function' ? document.getElementById('sheetBody') : null;
    const scopeRoot = root || document;
    if (!scopeRoot || typeof scopeRoot.querySelector !== 'function') return false;
    const line = scopeRoot.querySelector('.pv-code-line[data-line="' + start + '"]') ||
      scopeRoot.querySelector('.pv-code-line.is-line-highlight');
    if (!line) return false;
    try {
      const localScroller = (line.closest && line.closest('.preview-code, .pv-code-wrap')) ||
        (line.closest && line.closest('.pbody')) || line.parentElement || line.parentNode;
      if (typeof scrollChildIntoContainer === 'function') {
        scrollChildIntoContainer(localScroller, line, { block: 'center', inline: 'nearest' });
      } else if (localScroller && typeof line.offsetTop === 'number') {
        const viewport = Number(localScroller.clientHeight) || 0;
        const lineHeight = Number(line.offsetHeight) || 0;
        localScroller.scrollTop = Math.max(0, Number(line.offsetTop || 0) - Math.max(0, (viewport - lineHeight) / 2));
      }
      tab._lineScrollKey = key;
      return true;
    } catch (_) { return false; }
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
    const raw = previewRawUrl(tab.rel, '&t=' + Date.now(), previewTabWorkspace(tab));
    const editable = isEditableTab(tab);
    if (editable && tab.mode === 'edit')
      return '<textarea class="preview-editor" id="previewEditor">' + esc(tab.body.content || '') + '</textarea>';
    // 空文本文件：柔和居中空态提示，仍可通过顶部「编辑」写入内容，避免一条扁空灰条
    if (editable && tab.body.content === '')
      return '<div class="preview-empty is-empty-file">空文件，点击顶部「编辑」填写内容</div>';
    switch (tab.kind) {
      case 'markdown': {
        // 源码态（含无 rendered_html 且无 markdown 引擎时的降级）采用带行号结构；带行号锚点打开时也以源码行定位
        if (tab.mode === 'source' || tab.mode === 'raw' || (normalizePreviewLine(tab.lineStart) && tab.mode !== 'edit'))
          return '<div class="preview-md is-source">' + renderCodeLinesHtml(tab, tab.body.content || '') + '</div>';
        return '<div class="preview-md">' + (tab.body.rendered_html ||
          (typeof renderMarkdown === 'function' ? renderMarkdown(tab.body.content || '', 'preview-md') : renderCodeLinesHtml(tab, tab.body.content || ''))) + '</div>';
      }
      case 'html': {
        const annotating = !!(preview.dev && preview.dev.annotate);
        const sandbox = annotating ? 'allow-scripts allow-same-origin' : 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
        return '<div class="pv-stage" id="pvStage" style="position:relative;display:flex;flex-direction:column;flex:1;min-height:0;height:100%">' +
          '<iframe class="preview-frame' + (annotating ? ' is-annotating' : '') + '" id="pvPreviewFrame" data-pv-src="' + esc(raw) + '" sandbox="' + sandbox + '" src="' + esc(raw) + '"></iframe>' +
          (annotating ? renderAnnotateHintHtml('点选元素批注已开启：点击预览页面元素添加批注，Esc 取消选择') : '') + '</div>';
      }
      case 'image': return '<img class="preview-img" src="' + raw + '" alt="' + esc(tab.rel) + '">';
      case 'pdf': return '<iframe class="preview-frame" src="' + raw + '"></iframe>';
      case 'office': return '<iframe class="preview-frame" src="' + previewPathUrl('/api/preview/office-pdf', tab.rel, previewTabWorkspace(tab)) + '"></iframe>';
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
      default: return renderCodeLinesHtml(tab, tab.body.content || '');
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
    // 虚拟只读文件不在当前工作区目录树中按相对路径高亮或展开
    const activeTreeRel = activeTab() && !isReadonlyPreviewTab(activeTab()) ? activeTab().rel : '';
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
          treeRows.push('<div class="ptree-file' + (activeTreeRel && activeTreeRel === nodeRel ? ' is-active' : '') +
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

  // 元信息条：左侧易读路径（悬停完整路径），右侧扩展名/类型/产物只读/行号区间/大小/行数徽章
  function renderMetaBar(tab) {
    const ext = (tab.rel.split('.').pop() || '').toLowerCase();
    const kindLabels = { code: '代码', markdown: 'Markdown', html: 'HTML', image: '图片', pdf: 'PDF',
      office: 'Office', csv: 'CSV', diff: 'Diff', binary: '二进制' };
    const chips = [];
    // 只读徽标复用现有 is-artifact 样式，并显式禁止折行与挤压
    const readonlyChipStyle = ' style="white-space:nowrap;flex-shrink:0"';
    if (isArtifactTab(tab)) chips.push('<span class="pv-meta-chip is-artifact"' + readonlyChipStyle + ' title="只读产物">产物 · 只读</span>');
    else if (isGlobalReadonlyTab(tab)) chips.push('<span class="pv-meta-chip is-artifact is-global-readonly"' + readonlyChipStyle + ' title="只读预览">只读预览</span>');
    if (ext) chips.push('<span class="pv-meta-chip">' + esc(ext) + '</span>');
    chips.push('<span class="pv-meta-chip">' + esc(kindLabels[tab.kind] || '文件') + '</span>');
    const lineStart = normalizePreviewLine(tab.lineStart);
    const lineEnd = normalizePreviewLine(tab.lineEnd);
    if (lineStart) {
      const rangeEnd = lineEnd ? Math.max(lineStart, lineEnd) : lineStart;
      const range = rangeEnd !== lineStart ? 'L' + lineStart + '\u2013L' + rangeEnd : 'L' + lineStart;
      chips.push('<span class="pv-meta-chip is-line-range">' + range + '</span>');
    }
    if (tab.body && tab.body.size != null) {
      const size = formatPreviewSize(tab.body.size);
      if (size) chips.push('<span class="pv-meta-chip">' + esc(size) + '</span>');
    }
    if (tab.body && typeof tab.body.line_count === 'number' && tab.body.line_count > 0)
      chips.push('<span class="pv-meta-chip">' + esc(String(tab.body.line_count)) + ' 行</span>');
    // 全局只读的 rel_path 已是规范化绝对路径，优先展示绝对路径且折叠重复前导斜杠
    const displayPath = isGlobalReadonlyTab(tab)
      ? normalizePreviewPathText(tab.fullPath || tab.rel || '')
      : (tab.rel || tab.fullPath || '');
    const titlePath = normalizePreviewPathText(tab.fullPath || tab.rel || '');
    return '<div class="pv-meta-bar"><span class="pv-meta-path" title="' + esc(titlePath) + '">' + esc(displayPath) + '</span>' +
      '<span class="pv-meta-badges">' + chips.join('') + '</span></div>';
  }

  // 操作工具栏：按钮统一 pv-op-btn + 单色线性图标；主组常用操作，次组下载/草稿/历史
  function renderOpBar(tab) {
    const btn = (id, icon, label, cls, title) =>
      '<button type="button" id="' + id + '" class="pv-op-btn' + (cls ? ' ' + cls : '') + '" title="' + (title || label) + '">' +
      pvIcon(icon) + '<span>' + label + '</span></button>';
    const annotateBtn = shouldShowDevPreview(tab) ? renderAnnotateToggleButton(tab) : '';
    const mainGroup = btn('pvRefresh', 'refresh', '刷新') +
      btn('pvCopyPath', 'copy', '复制路径', '', '复制完整路径') +
      btn('pvOpenNewTab', 'external', '新标签页打开', '', '浏览器新标签页打开') +
      '<button type="button" id="pvAuto" class="pv-op-btn' + (preview.autoSync ? ' is-on' : '') + '" title="自动同步">' +
      pvIcon('sync') + '<span>自动同步</span><span class="pv-sync-dot" aria-hidden="true"></span></button>' + annotateBtn;
    const editable = isEditableTab(tab);
    const editGroup = (editable ? btn('pvToggle', 'edit', tab.mode === 'edit' ? '预览' : '编辑') : '') +
      (editable && tab.mode === 'edit' ? btn('pvSave', 'save', '保存', 'is-primary') : '');
    // 只读产物与全局只读标签均不提供版本历史与编辑/保存入口
    const hideHistory = isReadonlyPreviewTab(tab) || tab.readonly === true;
    const endGroup = btn('pvDownload', 'download', '下载到本地') +
      btn('pvToDraft', 'draft', '加入草稿') +
      (hideHistory ? '' : btn('pvHistory', 'history', '版本历史', tab.history ? 'is-on' : ''));
    return '<span class="pops-group">' + mainGroup + editGroup + '</span>' +
      '<span class="pops-group is-end">' + endGroup + '</span>';
  }

  function renderPreviewShell() {
    ensurePreviewAnnotStyles();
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
      '<button type="button" class="ptab' + (i === preview.active ? ' is-active' : '') + (isReadonlyPreviewTab(t) ? ' is-artifact' : '') + (isGlobalReadonlyTab(t) ? ' is-global-readonly' : '') + '" data-tab="' + i + '">' +
      '<span class="ptab-ico" aria-hidden="true">' + pvIcon(t.kind === 'binary' ? 'binary' : 'file') + '</span>' +
      '<span class="ptab-name" title="' + esc(t.fullPath || t.rel) + '">' + esc(t.rel.split('/').pop()) + '</span>' +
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
      renderDevPreviewBar(tab) +
      '<div class="pbody">' + ((preview.dev && preview.dev.url) ? renderDevPreviewBody() : renderPreviewBody(tab)) + '</div>' +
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
    if (tab) scrollPreviewHighlightIntoView(tab);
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
    bind('pvCopyPath', copyActivePreviewPath);
    bind('pvOpenNewTab', () => openPreviewInNewTab(activeTab()));
    bind('pvAuto', () => { preview.autoSync = !preview.autoSync; ensurePreviewTimer(); renderPreviewShell(); });
    bind('pvToggle', () => { const t = activeTab(); if (t && isEditableTab(t)) { t.mode = t.mode === 'edit' ? 'render' : 'edit'; renderPreviewShell(); } });
    bind('pvSave', savePreviewTab);
    bind('pvHistory', loadPreviewHistory);
    bind('pvHistoryClose', loadPreviewHistory);
    bind('pvDownload', downloadActivePreviewFile);
    bind('pvToDraft', appendActivePreviewToDraft);
    // 本机开发预览：安全校验后加载本机端口服务，或返回原文件预览
    bind('pvDevLoad', () => {
      const input = document.getElementById('pvDevUrl');
      const normalized = normalizeLocalDevUrl(input ? input.value : '');
      if (!normalized) { showToast('仅支持 localhost / 127.0.0.1 / [::1] 本机开发地址'); return; }
      preview.dev.url = normalized;
      preview.dev.annotate = false;
      renderPreviewShell();
      showToast('已加载本机开发预览：' + normalized);
    });
    bind('pvDevExit', () => {
      preview.dev.url = '';
      preview.dev.annotate = false;
      renderPreviewShell();
    });
    const devInput = document.getElementById('pvDevUrl');
    if (devInput) devInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        if (ev.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        const loadBtn = document.getElementById('pvDevLoad');
        if (loadBtn) loadBtn.click();
      }
    });
    document.querySelectorAll('[data-pv-annotate-toggle]').forEach(el => el.onclick = () => {
      const activeTabNow = activeTab();
      const target = currentPreviewTarget(activeTabNow);
      const hasFrame = !!(preview.dev && preview.dev.url) || !!(activeTabNow && activeTabNow.kind === 'html' && activeTabNow.body && !activeTabNow.body.error);
      if (!hasFrame || !isLocalAnnotateEligible(target)) {
        showToast('当前预览不支持元素点选批注');
        return;
      }
      preview.dev.annotate = !preview.dev.annotate;
      renderPreviewShell();
      if (preview.dev.annotate) showToast('点选元素批注已开启，点击预览页面元素添加批注');
    });
    setupPreviewAnnotation();
    document.querySelectorAll('[data-rev]').forEach(el => el.onclick = () => loadPreviewRevision(el.dataset.rev));
    // 二进制信息卡内的动作按钮
    document.querySelectorAll('[data-pv-action]').forEach(el => el.onclick = () => {
      if (el.dataset.pvAction === 'download') downloadActivePreviewFile();
      else if (el.dataset.pvAction === 'draft') appendActivePreviewToDraft();
    });
  }

  // 顶栏「复制路径」：复制完整路径，短暂切换为已复制反馈（1400ms 后恢复，避免挤压旁邻按钮）
  async function copyActivePreviewPath() {
    const tab = activeTab();
    if (!tab) return;
    // 复制完整路径：全局只读保留规范化绝对路径，避免 //data/... 重复拼接
    const text = normalizePreviewPathText(tab.fullPath || tab.rel || '');
    const ok = typeof copyTextSafe === 'function' ? await copyTextSafe(text) : false;
    if (!ok) { showToast('复制失败'); return; }
    const btn = document.getElementById('pvCopyPath');
    if (btn) {
      const original = btn.innerHTML || '';
      btn.textContent = '\u2713 已复制';
      if (btn._copyTimer) clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => {
        btn._copyTimer = null;
        if (original) btn.innerHTML = original;
        else btn.textContent = '复制路径';
      }, 1400);
    }
    showToast('已复制文件路径');
  }

  async function savePreviewTab() {
    const tab = activeTab(), editor = document.getElementById('previewEditor');
    // 虚拟只读标签绝不发起 PUT /api/preview/file
    if (!tab || !editor || !isEditableTab(tab) || isReadonlyPreviewTab(tab)) return;
    try {
      await apiFetch('/api/preview/file', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tab.rel, content: editor.value, expected_mtime_ns: tab.mtime,
          workspace: previewTabWorkspace(tab) || preview.workspace || previewWorkspaceDir() || undefined }) });
      showToast('已保存'); tab.mode = 'render'; reloadPreviewTab(tab);
    } catch (e) { showToast(e.status === 409 ? '文件已被修改，请刷新后再保存' : '保存失败'); }
  }

  async function loadPreviewHistory() {
    const tab = activeTab();
    // 只读标签安静跳过版本历史请求
    if (!tab || isReadonlyPreviewTab(tab) || tab.readonly === true) return;
    // 已展开且未出错时再次点击即收起
    if (tab.history) { tab.history = null; tab.revision = null; renderPreviewShell(); return; }
    try {
      tab.history = await apiFetch(previewPathUrl('/api/preview/git-history', tab.rel, previewTabWorkspace(tab)));
      tab.revision = null; renderPreviewShell();
    } catch (e) { showToast('历史加载失败'); }
  }

  async function loadPreviewRevision(rev) {
    const tab = activeTab();
    if (!tab || !rev || isReadonlyPreviewTab(tab) || tab.readonly === true) return;
    try {
      tab.revision = await apiFetch(previewPathUrl('/api/preview/git-revision', tab.rel, previewTabWorkspace(tab)) + '&rev=' + encodeURIComponent(rev));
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
    // workspace 优先取标签自身工作区（虚拟只读固定哨兵），path 保持首参；download=1 触发浏览器附件下载
    a.href = previewRawUrl(tab.rel, '&download=1', previewTabWorkspace(tab));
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

  // 生成独立浏览器新标签页预览地址：标签页走结构化参数，原始路径走 raw 参数
  function buildStandalonePreviewUrl(targetOrTab, workspaceDir) {
    const fallbackWs = workspaceDir !== undefined && workspaceDir !== null && workspaceDir !== ''
      ? String(workspaceDir) : (preview.workspace || '');
    if (targetOrTab && typeof targetOrTab === 'object') {
      const rel = normalizePreviewPathText(targetOrTab.rel || targetOrTab.rel_path || '');
      if (rel) {
        const scope = normalizePreviewScope(targetOrTab.scope || '', targetOrTab.workspace || '');
        // 虚拟只读作用域固定携带自身哨兵，避免被当前会话工作区覆盖
        const ws = virtualWorkspaceForScope(scope) || targetOrTab.workspace || fallbackWs || '';
        let url = '/file-preview?workspace=' + encodeURIComponent(ws) +
          '&path=' + encodeURIComponent(rel) +
          '&scope=' + encodeURIComponent(scope);
        const lineStart = normalizePreviewLine(targetOrTab.lineStart != null ? targetOrTab.lineStart : targetOrTab.line_start);
        if (lineStart) {
          const lineEnd = Math.max(lineStart, normalizePreviewLine(targetOrTab.lineEnd != null ? targetOrTab.lineEnd : targetOrTab.line_end) || lineStart);
          url += '&line_start=' + lineStart + '&line_end=' + lineEnd;
        }
        const fullPath = normalizePreviewPathText(targetOrTab.fullPath || targetOrTab.full_path || '');
        if (fullPath) url += '&full_path=' + encodeURIComponent(fullPath);
        return url;
      }
      const rawTarget = targetOrTab.rawPath || targetOrTab.raw || targetOrTab.raw_path || targetOrTab.path || '';
      const rawWs = isVirtualReadonlyWorkspace(targetOrTab.workspace)
        ? targetOrTab.workspace : (targetOrTab.workspace || fallbackWs || '');
      return '/file-preview?raw=' + encodeURIComponent(rawTarget) + '&workspace=' + encodeURIComponent(rawWs);
    }
    const raw = String(targetOrTab == null ? '' : targetOrTab);
    return '/file-preview?raw=' + encodeURIComponent(raw) + '&workspace=' + encodeURIComponent(fallbackWs || '');
  }

  // 在浏览器新标签页打开独立文件预览（中键/Ctrl+点击/顶栏外开按钮共用）
  function openPreviewInNewTab(targetOrTab, workspaceDir) {
    const url = buildStandalonePreviewUrl(targetOrTab, workspaceDir);
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function')
        window.open(url, '_blank', 'noopener,noreferrer');
    } catch (_) { /* 弹窗被拦截时仍返回目标地址 */ }
    return url;
  }

  // 解析失败时提取可读中文原因
  function previewResolveFailureReason(e) {
    const detail = e && (e.detail || (e.data && (e.data.detail || e.data.error)) || e.error);
    if (typeof detail === 'string' && detail.trim()) return detail.trim();
    const status = Number(e && e.status) || 0;
    const message = e && e.message ? String(e.message).trim() : '';
    const readable = message && !/^HTTP\s+\d+$/i.test(message) && /[\u4e00-\u9fff]/.test(message);
    if (readable) return message;
    if (status === 404) return '文件不存在';
    if (status === 403) return '不在可预览范围';
    if (status === 400) return '目标是目录';
    return message || '路径解析失败';
  }

  // 供外部按原始路径直达预览：先经后端安全解析（工作区白名单 + 逃逸/敏感文件复核），合法时打开预览定位该文件
  async function openPreviewByPath(rawPath, workspaceDir) {
    const target = String(rawPath || '').trim();
    if (!target) return { ok: false, reason: '路径为空', status: 0 };
    let data;
    try {
      data = await apiFetch('/api/preview/resolve?workspace_dir=' + encodeURIComponent(workspaceDir || '') +
        '&path=' + encodeURIComponent(target));
    } catch (e) {
      // 非 200（越界/不存在/敏感文件）：返回失败原因，调用方可优雅降级为复制路径
      return { ok: false, reason: previewResolveFailureReason(e), status: Number(e && e.status) || 0 };
    }
    if (!data || data.ok === false || !data.rel_path) {
      return { ok: false, reason: (data && (data.detail || data.message || data.error)) || '路径不在允许工作区内', status: Number(data && data.status) || 403 };
    }
    if (data.is_dir) return { ok: false, reason: (data.detail || '目标是目录，无法预览'), status: 400 };
    if(typeof activateRightDockMode==='function')activateRightDockMode('files');
    const scope = normalizePreviewScope(data.scope || '', data.workspace_dir || '');
    const readonly = data.readonly === true || data.editable === false ||
      scope === 'artifact' || scope === 'global_readonly';
    const relPath = scope === 'global_readonly'
      ? normalizePreviewPathText(data.rel_path) : data.rel_path;
    const fullPath = normalizePreviewPathText(data.full_path || data.fullPath || relPath);
    const lineStart = data.line_start != null ? data.line_start : data.lineStart;
    const lineEnd = data.line_end != null ? data.line_end : data.lineEnd;
    // 虚拟只读作用域固定使用哨兵工作区；普通作用域沿用后端返回工作区
    const tabWorkspace = virtualWorkspaceForScope(scope) || data.workspace_dir || (workspaceDir || '');
    const tabOpts = {
      workspace: tabWorkspace, scope, readonly, fullPath, lineStart, lineEnd,
      name: data.name || '', editable: readonly ? false : data.editable
    };
    // openPreviewSheet 在面板已打开且同会话时保留既有标签页，仅新增/切换当前标签
    void openPreviewSheet(relPath, workspaceDir || '', tabOpts);
    return {
      ok: true, workspace_dir: tabWorkspace, rel_path: relPath,
      scope, readonly, full_path: fullPath, line_start: normalizePreviewLine(lineStart), line_end: normalizePreviewLine(lineEnd)
    };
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
  window.TailAIPreviewBridge = { openPreviewByPath, openPreviewInNewTab, buildStandalonePreviewUrl };
  // 本机开发预览与元素点选批注纯函数导出（便于单测与后续联动）
  window.TailAIPreviewAnnotate = {
    buildUniqueCssSelector,
    normalizeLocalDevUrl,
    formatElementAnnotationPrompt,
    isLocalAnnotateEligible,
    extractElementSummary,
    capturePreviewSnapshot
  };
  window.CoworkPreviewBoard = { preview, coworkState, loadCoworkState, syncCoworkChip, openCoworkSkillsSheet, openPreviewSheet, openSubagentBoardSheet, stopPreviewTimer, openPreviewByPath, openPreviewInNewTab, buildStandalonePreviewUrl };
})();
