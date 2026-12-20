  // 附件、队列、斜杠命令、差异审查与提交。
  let files = [];
  let sending = false;
  let interruptingTurnId=null;
  let interactiveQuestionDockConfigured=false;
  // 在途新会话按预分配编号索引，侧栏升级与再次点开都复用同一份乐观消息。
  state.pendingNewThreads = state.pendingNewThreads || new Map();
  // 附件上限与 10_shell_threads.js 共享；单独加载本分片时使用同一组兜底值。
  const COMPOSER_ATTACHMENT_MAX_COUNT = typeof ATTACHMENT_MAX_COUNT === 'number' ? ATTACHMENT_MAX_COUNT : 8;
  const COMPOSER_ATTACHMENT_MAX_BYTES = typeof ATTACHMENT_MAX_BYTES === 'number' ? ATTACHMENT_MAX_BYTES : 200 * 1024 * 1024;
  const COMPOSER_ATTACHMENT_MAX_LABEL = typeof ATTACHMENT_MAX_LABEL === 'string' ? ATTACHMENT_MAX_LABEL : '200 MiB';
  const optimisticVideoPreviews = new Map();
  const videoPreviewFiles = new WeakMap();
  let attachmentUploadInFlight = false;
  let attachmentUploadLabel = '';

  function isImageAttachment(file) {
    return /^image\//i.test(String(file?.type || ''));
  }
  // 完整应用优先委托 10_shell_threads.js 的共享识别器；独立加载时兼容后端附件元数据。
  function isComposerVideoAttachment(file) {
    if (typeof isVideoAttachment === 'function') return Boolean(isVideoAttachment(file));
    if (!file) return false;
    if (file.is_video === true || file.is_video === 1 || file.is_video === '1' || file.is_video === 'true') return true;
    if ([file.mime, file.type].some(value => String(value || '').trim().toLowerCase().startsWith('video/'))) return true;
    return [file.name, file.rel_path].some(value => /\.(?:mp4|mov|webm|m4v|mkv|3gp|avi|ogv)(?:[?#].*)?$/i.test(String(value || '').trim()));
  }
  function formatComposerAttachmentSize(bytes) {
    if (typeof formatAttachmentSize === 'function') return formatAttachmentSize(bytes);
    const size = Number(bytes) || 0;
    if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
    if (size >= 1024) return `${(size / 1024).toFixed(1)} KiB`;
    return `${size} B`;
  }
  // 预览地址统一复用 previewUrl 的对象 URL 缓存；视频元数据仅用于本地乐观气泡增强。
  function attachmentMetadata(file, preview = '') {
    const isVideo = isComposerVideoAttachment(file), isImage = !isVideo && isImageAttachment(file);
    let nextPreview = preview || '';
    if ((isImage || isVideo) && !nextPreview && typeof previewUrl === 'function') nextPreview = previewUrl(file);
    if (isVideo && nextPreview) {
      optimisticVideoPreviews.set(nextPreview, { name: String(file.name || '视频附件'), size: Number(file.size) || 0, preview: nextPreview });
      videoPreviewFiles.set(file, nextPreview);
    }
    return { name: String(file.name || '附件'), size: Number(file.size) || 0, is_image: isImage, is_video: isVideo, preview: nextPreview };
  }
  function releaseAttachmentPreview(file) {
    const preview = videoPreviewFiles.get(file);
    if (preview) { optimisticVideoPreviews.delete(preview); videoPreviewFiles.delete(file); }
    if (typeof releasePreview === 'function') releasePreview(file);
  }
  // waitingPair 由 50_live_sessions.js 提供；在此补齐视频标识、体积与缓存预览，避免改动共享渲染分片。
  function waitingPairWithAttachments(text, batch = []) {
    // 部分手机视频的 MIME 为空；共享 waitingPair 会读取 type.startsWith，先为它补安全字符串。
    const pairBatch = batch.map(file => typeof file?.type === 'string' ? file : { name: file?.name || '附件', type: '' });
    const pair = typeof waitingPair === 'function' ? waitingPair(text, pairBatch) : [];
    if (pair[0] && Array.isArray(pair[0].attachments)) {
      pair[0].attachments = batch.map((file, idx) => attachmentMetadata(file, pair[0].attachments[idx]?.preview || ''));
    }
    return pair;
  }
  function attachmentRequestBody(payload, batch = []) {
    if (!batch.length) return JSON.stringify(payload);
    if (typeof FormData === 'undefined') throw new Error('当前浏览器不支持附件上传');
    const body = new FormData();
    body.append('payload', JSON.stringify(payload));
    for (const file of batch) {
      // 传入第三个参数会让浏览器克隆出新的 File 对象；原始 File 直接 append 以保留对象身份与元数据。
      if (typeof File !== 'undefined' && file instanceof File && file.name) body.append('files', file);
      else body.append('files', file, file.name || 'attachment');
    }
    return body;
  }
  function setAttachmentUploadStatus(active, batch = []) {
    const send = $('sendBtn');
    if (active) {
      const total = batch.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
      attachmentUploadLabel = `正在上传 ${batch.length} 个附件（${formatComposerAttachmentSize(total)}），请稍候…`;
      attachmentUploadInFlight = true;
      if (send) {
        if (send.dataset && send.dataset.attachmentUploadBusy !== '1') send.dataset.attachmentUploadWasDisabled = send.disabled ? '1' : '0';
        if (send.dataset) send.dataset.attachmentUploadBusy = '1';
        send.disabled = true;
        send.classList?.add?.('is-uploading');
        send.setAttribute?.('aria-busy', 'true');
        send.title = attachmentUploadLabel;
        send.setAttribute?.('aria-label', attachmentUploadLabel);
      }
      showToast(attachmentUploadLabel, 600000);
      return;
    }
    attachmentUploadInFlight = false;
    if (send?.dataset?.attachmentUploadBusy === '1') {
      delete send.dataset.attachmentUploadBusy;
      send.disabled = send.dataset.attachmentUploadWasDisabled === '1';
      delete send.dataset.attachmentUploadWasDisabled;
      send.classList?.remove?.('is-uploading');
      send.removeAttribute?.('aria-busy');
    }
    const toast = $('uxToast');
    if (toast && attachmentUploadLabel && toast.textContent === attachmentUploadLabel) toast.hidden = true;
    attachmentUploadLabel = '';
  }
  // 20_messages_modes.js 对非图片附件只渲染文件名；仅在本地的 tmp/发送中气泡里补视频缩略与体积。
  function enhanceOptimisticVideoAttachments(root) {
    if (!root?.querySelectorAll || !optimisticVideoPreviews.size) return;
    const usedPreviews = new Set([...root.querySelectorAll('.file-chip[data-tailai-video-preview]')].map(chip => chip.dataset.tailaiVideoPreview));
    for (const chip of root.querySelectorAll('.file-chip')) {
      if (chip.dataset.tailaiVideoPreview) continue;
      const messageId = chip.closest('[data-msg-id]')?.dataset.msgId || '';
      const steerSending = chip.closest('.turn-steer-user')?.dataset.steerStatus === 'sending';
      if (!String(messageId).startsWith('tmp') && !steerSending) continue;
      const meta = [...optimisticVideoPreviews.values()].find(item => item.name === chip.textContent.trim() && !usedPreviews.has(item.preview));
      if (!meta) continue;
      usedPreviews.add(meta.preview);
      const video = document.createElement('video');
      video.src = meta.preview; video.muted = true; video.playsInline = true; video.preload = 'metadata';
      video.className = 'tailai-optimistic-video'; video.setAttribute('aria-hidden', 'true');
      const info = document.createElement('span'); info.className = 'tailai-video-meta';
      const name = document.createElement('span'); name.className = 'tailai-video-name'; name.textContent = meta.name; name.title = meta.name;
      const size = document.createElement('span'); size.className = 'tailai-video-size'; size.textContent = `视频 · ${formatComposerAttachmentSize(meta.size)}`;
      info.append(name, size); chip.replaceChildren(video, info);
      chip.classList.add('tailai-video-attachment'); chip.title = meta.name;
      chip.dataset.tailaiVideoPreview = meta.preview;
    }
  }
  function renderFiles() {
    syncComposerActions();
    const box = $('attachmentList');
    box.replaceChildren();
    files.forEach((f, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'soft-btn attachment-file';
      btn.title = `移除 ${f.name} · ${formatComposerAttachmentSize(f.size)}`;
      btn.setAttribute('aria-label', `移除附件 ${f.name}`);
      const isVideo = isComposerVideoAttachment(f), isImage = !isVideo && isImageAttachment(f);
      if (isImage || isVideo) {
        const thumbWrap = document.createElement('span'); thumbWrap.className = 'attachment-thumb';
        if (isImage) {
          const img = new Image(); img.src = previewUrl(f); img.className = 'file-preview'; img.alt = ''; thumbWrap.append(img);
        } else {
          const video = document.createElement('video');
          video.src = previewUrl(f); video.className = 'file-preview attachment-video-preview';
          video.muted = true; video.playsInline = true; video.preload = 'metadata'; video.setAttribute('aria-hidden', 'true');
          const badge = document.createElement('span'); badge.className = 'attachment-video-badge'; badge.textContent = '▶ 视频';
          thumbWrap.append(video, badge);
        }
        btn.append(thumbWrap);
      } else {
        const icon = document.createElement('span'); icon.className = 'attachment-file-icon'; icon.textContent = '📎'; icon.setAttribute('aria-hidden', 'true'); btn.append(icon);
      }
      const info = document.createElement('span'); info.className = 'attachment-info';
      const name = document.createElement('span'); name.className = 'attachment-name'; name.textContent = f.name; name.title = f.name;
      const size = document.createElement('span'); size.className = 'attachment-size'; size.textContent = formatComposerAttachmentSize(f.size);
      info.append(name, size);
      const remove = document.createElement('span'); remove.className = 'attachment-remove'; remove.textContent = '×'; remove.setAttribute('aria-hidden', 'true');
      btn.append(info, remove);
      btn.onclick = () => { if (!sending) { releaseAttachmentPreview(f); encodedFiles.delete(f); files = files.filter(x => x !== f); renderFiles(); } };
      box.append(btn);
      // 图片附件追加「标注」入口：保存后原位替换文件，不打乱队列顺序。
      if(isImageAttachment(f) && typeof window!=='undefined' && window.TailAIComposerEnhancements?.openImageAnnotator){
        const mark=document.createElement('button');
        mark.type='button';mark.className='soft-btn';mark.textContent='标注';
        mark.title='打开图片原位圈画标注';mark.setAttribute('data-annotate-file',String(idx));
        mark.onclick=()=>annotateAttachedImage(idx);
        box.append(mark);
      }
      // 大文本折叠附件追加「展开」入口：一键还原回输入框并移除胶囊。
      if(typeof f.__tailaiLargePasteText==='string' && typeof window!=='undefined' && window.TailAIComposerEnhancements?.expandPastedAttachment){
        const expand=document.createElement('button');
        expand.type='button';expand.className='soft-btn';expand.textContent='展开';
        expand.title='把折叠的大文本还原回输入框';expand.setAttribute('data-expand-paste',String(idx));
        expand.onclick=()=>expandLargePasteFile(idx);
        box.append(expand);
      }
    });
    syncComposerStashControls();
  }

  // 图片标注保存回调：原位替换附件、释放旧预览并丢弃旧编码缓存。
  function annotateAttachedImage(idx){
    if(sending) return;
    const old=files[idx];
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    if(!old || !enh?.openImageAnnotator) return;
    enh.openImageAnnotator(old, nextFile => {
      const pos=files.indexOf(old);
      if(pos<0 || !nextFile) return;
      files[pos]=nextFile;
      if(typeof releasePreview==='function') releaseAttachmentPreview(old);
      encodedFiles.delete(old);
      renderFiles();
      showToast('图片标注已应用');
    });
  }

  // 大文本折叠附件一键展开：还原到输入框光标处并移除该附件。
  function expandLargePasteFile(idx){
    if(sending) return;
    const file=files[idx];
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    const ta=$('promptInput');
    if(!file || typeof file.__tailaiLargePasteText!=='string' || !enh?.expandPastedAttachment || !ta) return;
    enh.expandPastedAttachment(file, ta, ()=>{
      encodedFiles.delete(file);
      files=files.filter(x=>x!==file);
      renderFiles();
      syncComposerActions();
    });
  }

  // 大文本粘贴拦截转发：供 90_events_init.js 或粘贴链路一行调用。
  function handleComposerPasteEnhancement(ev){
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    if(!enh || typeof enh.handleLargePaste!=='function') return false;
    return enh.handleLargePaste(ev, { queueFiles, showToast: text=>showToast(text) });
  }

  // 暂存作用域：按工作区目录隔离，同目录下跨会话可无损交换恢复。
  function stashScopeKey(){
    return 'ws:' + (state.workspaceDir || 'default');
  }

  // 幂等挂载「暂存 / 草稿栈」内联微图标簇：挂到输入行右上角靠近 #clearDraftText，
  // 呈现、显隐与角标计数全部由增强模块 mountStashInlineBar 统一管理；附件变化经 renderFiles 间接触发同步。
  function syncComposerStashControls(){
    if(typeof document==='undefined') return;
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    if(!enh?.stashDraft || !enh.renderStashPopover || typeof enh.mountStashInlineBar!=='function') return;
    enh.mountStashInlineBar({
      getTextarea: ()=>$('promptInput'),
      hasContent: ()=>hasComposerDraft(),
      getCount: ()=>enh.listStashes ? enh.listStashes(stashScopeKey()).length : 0,
      onStash: ()=>stashCurrentDraft(),
      onOpenStack: anchor=>openStashPopover(anchor),
    });
  }

  // 暂存当前草稿：文本与引用落入草稿栈，附件转入内存仓，随后清空输入区。
  function stashCurrentDraft(){
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    const ta=$('promptInput');
    if(!enh?.stashDraft || !ta) return;
    if(!hasComposerDraft()) return showToast('暂无内容可暂存');
    enh.stashDraft({ scopeKey: stashScopeKey(), text: ta.value, quotes: cloneQuotes(state.quotes), files: files.slice() });
    ta.value='';ta.style.height='auto';
    for(const f of files){ releaseAttachmentPreview(f); encodedFiles.delete(f); }
    files=[];state.quotes=[];
    storeDraft();renderFiles();renderQuoteTray();syncComposerActions();
    showToast('草稿已暂存，可点「草稿栈」恢复');
    ta.focus?.();
  }

  // 把暂存条目无损回填到输入区：附件、引用与文本一起恢复。
  function applyStashEntry(entry){
    if(!entry) return;
    const ta=$('promptInput');
    for(const f of files){ releaseAttachmentPreview(f); encodedFiles.delete(f); }
    files=Array.isArray(entry.files)?entry.files.slice():[];
    state.quotes=Array.isArray(entry.quotes)?cloneQuotes(entry.quotes):[];
    if(ta){ ta.value=typeof entry.text==='string'?entry.text:''; ta.style.height='auto'; }
    storeDraft();renderFiles();renderQuoteTray();syncComposerActions();
    showToast('草稿已恢复');
    ta?.focus?.();
  }

  // 打开草稿栈浮层：当前非空草稿由 popStash 无损压回栈顶，再回填所选条目。
  function openStashPopover(anchor){
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    const ta=$('promptInput');
    if(!enh?.renderStashPopover || !anchor) return;
    enh.renderStashPopover(anchor, {
      scopeKey: stashScopeKey(),
      getCurrentDraft: ()=> (ta?.value || ''),
      onRestore: entry => applyStashEntry(entry),
    });
  }

  // 手机输入框「+」底部抽屉：聚合附件、斜杠、暂存、模型/模式、AI 出口与实时用量入口。
  function openMobileComposerSheet(opts = null){
    if(typeof document==='undefined' || typeof openSheet!=='function') return;
    if(typeof window!=='undefined') window.openMobileComposerSheet=openMobileComposerSheet;
    // 抽屉打开前收起可能残留的配额浮层，避免两层浮层叠放。
    if(typeof window!=='undefined') window.CrewDeckComposerQuota?.close?.(true);
    const esc=typeof escapeHtml==='function'
      ? escapeHtml
      : value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    const modelLabel=String($('modelChipLabel')?.textContent||'').trim()||'当前模型';
    const modeLabel=String($('modeChipText')?.textContent||'').trim()
      ||({auto:'读写执行',plan:'只读规划',delegate:'主审子做'}[state.permissionMode]||'读写执行');
    const exitInfo=typeof resolveEffectiveExitInfo==='function'?resolveEffectiveExitInfo():null;
    const exitState=typeof exitEffectiveLockState==='function'
      ? exitEffectiveLockState(exitInfo)
      : {locked:Boolean(exitInfo?.locked),lockHint:exitInfo?.lockHint||''};
    const exitLocked=Boolean(exitState?.locked);
    const exitName=exitInfo?.shortName||exitInfo?.short_name||'智能';
    const exitReason=exitInfo?.reason||'';
    const exitDotClass=String($('exitChipDot')?.className||'').trim()
      ||(typeof exitProbeDotClass==='function'?exitProbeDotClass(exitInfo?.exit):'live-dot');
    const ctxText=String($('contextChipText')?.textContent||'').trim()||'暂无数据';
    const quotaText=String($('quotaChipText')?.textContent||'').trim()||'查配额';
    const speedText=String($('speedChip')?.querySelector?.('span')?.textContent||$('speedChip')?.textContent||'').trim()||'暂无速率';
    const pcModeB=Boolean(state.activePcSessionId && state.pcTargetMode==='B');
    const enh=typeof window!=='undefined'?window.TailAIComposerEnhancements:null;
    const stashList=enh?.listStashes?enh.listStashes(stashScopeKey()):[];
    const stashCount=Array.isArray(stashList)?stashList.length:0;
    const hasDraft=typeof hasComposerDraft==='function'?hasComposerDraft():false;
    const attachSub=pcModeB?'本机模式 B 暂不支持附件':'图片、文件与大文本附件';
    const stashSub=hasDraft?'保存当前草稿到草稿栈':'当前输入区暂无可暂存内容';
    const exitBadge=exitLocked
      ? '<span class="mcs-badge is-locked">已接管</span>'
      : `<span class="mcs-badge">${esc(exitReason||'可用')}</span>`;
    const html=`
      <div class="mobile-composer-sheet" data-mobile-composer-sheet="1">
        <section class="mcs-section">
          <div class="mcs-grid">
            <button type="button" class="mcs-card" data-mcs-action="attach"${pcModeB?' aria-disabled="true"':''}>
              <span data-ic="paperclip" aria-hidden="true"></span>
              <span class="mcs-card-title">添加附件</span>
              <span class="mcs-card-sub">${esc(attachSub)}</span>
            </button>
            <button type="button" class="mcs-card" data-mcs-action="slash">
              <span data-ic="terminal" aria-hidden="true"></span>
              <span class="mcs-card-title">斜杠命令</span>
              <span class="mcs-card-sub">输入 / 调起命令与技能</span>
            </button>
            <button type="button" class="mcs-card" data-mcs-action="stash">
              <span data-ic="archive" aria-hidden="true"></span>
              <span class="mcs-card-title">暂存草稿</span>
              <span class="mcs-card-sub">${esc(stashSub)}</span>
            </button>
            <button type="button" class="mcs-card" data-mcs-action="stash-restore"${stashCount?'':' aria-disabled="true"'}>
              <span data-ic="layers" aria-hidden="true"></span>
              <span class="mcs-card-title">恢复草稿${stashCount?` · ${stashCount}`:''}</span>
              <span class="mcs-card-sub">${stashCount?`恢复最近暂存（共 ${stashCount} 条）`:'草稿栈为空'}</span>
            </button>
          </div>
        </section>
        <section class="mcs-section">
          <div class="mcs-action-list">
            <button type="button" class="mcs-action-row" data-mcs-action="model">
              <span data-ic="layers" aria-hidden="true"></span>
              <span>模型与执行模式 · ${esc(modelLabel)} · ${esc(modeLabel)}</span>
            </button>
            <button type="button" class="mcs-action-row" data-mcs-action="exit">
              <span data-ic="swap" aria-hidden="true"></span>
              <span><i class="${esc(exitDotClass)}" aria-hidden="true"></i> AI 出口线路 · ${esc(exitName)}${exitReason?` · ${esc(exitReason)}`:''}</span>
              ${exitBadge}
            </button>
          </div>
        </section>
        <section class="mcs-section">
          <div class="mcs-metrics-row">
            <button type="button" class="mcs-metric-pill" data-mcs-action="context"><span>上下文</span><strong>${esc(ctxText)}</strong></button>
            <button type="button" class="mcs-metric-pill" data-mcs-action="quota"><span>配额</span><strong>${esc(quotaText)}</strong></button>
            <button type="button" class="mcs-metric-pill" data-mcs-action="stats"><span>速率</span><strong>${esc(speedText)}</strong></button>
          </div>
        </section>
      </div>`;
    openSheet('输入与工具', html, false, { overlayId: 'mobile-composer' });
    window.CrewDeckOverlayNav?.push?.('mobile-composer', () => { closeSheet({ fromPop: true }); });
    const body=$('sheetBody');
    if(!body) return;
    if(typeof injectIcons==='function') injectIcons(body);
    const root=body.querySelector('.mobile-composer-sheet');
    if(!root) return;
    root.addEventListener('click', event=>{
      const btn=event.target.closest?.('[data-mcs-action]');
      if(!btn) return;
      const action=btn.getAttribute('data-mcs-action');
      if(action==='attach'){
        if(pcModeB){ showToast('本机模式 B 暂不支持附件，请切回模式 A 或先移除附件'); return; }
        closeSheet();
        $('attachmentPicker')?.click();
        return;
      }
      if(action==='slash'){
        closeSheet();
        const ta=$('promptInput');
        if(ta){
          const val=String(ta.value||'');
          if(!val.startsWith('/')) ta.value='/'+val;
          ta.focus?.();
          try{ ta.setSelectionRange?.(ta.value.length, ta.value.length); }catch(_){}
          try{ ta.dispatchEvent(new Event('input',{bubbles:true})); }catch(_){}
          if(typeof showSlashMenu==='function') showSlashMenu(true);
        }
        return;
      }
      if(action==='stash'){
        closeSheet();
        stashCurrentDraft();
        return;
      }
      if(action==='stash-restore'){
        if(!stashCount){ showToast('草稿栈为空'); return; }
        const latest=stashList[stashList.length-1];
        const ta=$('promptInput');
        const entry=enh?.popStash?enh.popStash(latest.id, ta?.value||''):null;
        closeSheet();
        if(entry) applyStashEntry(entry);
        return;
      }
      if(action==='model'){
        closeSheet({ keepOverlayStack: true });
        if(typeof openModelSheet==='function') openModelSheet(undefined,false,'main','mobileComposerSheet');
        return;
      }
      if(action==='exit'){
        // 复用同一底部抽屉容器重绘出口列表，不先关闭以避免闪烁。
        if(typeof openExitSheet==='function'){
          openExitSheet(false, {
            overlayId: 'mobile-exit',
            onBack: () => {
              window.CrewDeckOverlayNav?.removeTopIf?.('mobile-exit');
              openMobileComposerSheet({ fromBack: true });
            }
          });
          window.CrewDeckOverlayNav?.push?.('mobile-exit', () => {
            openMobileComposerSheet({ fromPop: true });
          });
        }
        return;
      }
      if(action==='context' || action==='stats'){
        closeSheet({ keepOverlayStack: true });
        if(typeof toggleMeter==='function') toggleMeter(action==='context'?'context':'stats', { returnToMobileComposer: true });
        return;
      }
      if(action==='quota'){
        closeSheet({ keepOverlayStack: true });
        const quota=typeof window!=='undefined'?window.CrewDeckComposerQuota:null;
        if(quota?.open) quota.open({ returnToMobileComposer: true });
        else showToast('当前引擎暂不支持配额展示');
        return;
      }
    });
  }
  function queueFiles(added) {
    if (sending) return;
    if (state.activePcSessionId && state.pcTargetMode === 'B') return showToast('本机模式 B 暂不支持附带文件，请切回模式 A 转云端发送或先移除附件');
    const next = files.concat(Array.from(added));
    if (next.length > COMPOSER_ATTACHMENT_MAX_COUNT || next.reduce((n, f) => n + f.size, 0) > COMPOSER_ATTACHMENT_MAX_BYTES) return showToast(`每条消息最多 ${COMPOSER_ATTACHMENT_MAX_COUNT} 个附件，合计不超过 ${COMPOSER_ATTACHMENT_MAX_LABEL}`);
    files = next; renderFiles();
    // 不在选文件时预编码 Base64：大视频直接以原始 File 进入 FormData，避免手机内存峰值。
  }
  function encodeFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('无法读取附件：' + file.name));
      reader.onload = () => resolve({name: file.name, data: reader.result.split(',')[1]});
      reader.readAsDataURL(file);
    });
  }
  const encodedFiles = new WeakMap();
  function getEncodedFile(file) {
    // 动态调用 encodeFile，保证测试及运行时替换编码实现后仍能命中缓存逻辑。
    if (!file || typeof file !== 'object') return encodeFile(file);
    if (encodedFiles.has(file)) return encodedFiles.get(file);
    const pending = Promise.resolve().then(() => encodeFile(file));
    pending.catch(() => { if (encodedFiles.get(file) === pending) encodedFiles.delete(file); });
    encodedFiles.set(file, pending);
    return pending;
  }
  function isConversationRunning() {
    return Boolean(state.compactingThreads.has(state.activeThreadId)||state.activeThread?.compacting||state.activeThread?.running || state.activePcSession?.running || state.messages.some(message=>message.status==='streaming'));
  }

  function hasComposerDraft() {
    return Boolean($('promptInput')?.value?.trim() || files.length || state.quotes.length);
  }

  function newRequestId(){
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  }
  // 插话回执对账：仅等待态存在定时器，终态、切对话或后台均立即释放。
  const steerReceiptPolls=new Map();
  const steerReceiptPollDelays=[2000,4000,6000,6000,6000,6000,6000,6000];
  const steerReceiptPollBudgetMs=45000;
  const steerReceiptKey=(threadId,messageId,requestId)=>[threadId,messageId,requestId].map(String).join('\0');
  function steerReceiptMessage(threadId,messageId,fallback=null){
    if(state.activeThreadId===threadId && !state.activePcSessionId){
      const current=state.messages.find(item=>String(item.id)===String(messageId));
      if(current)return current;
    }
    return fallback;
  }
  function steerReceiptIsWaiting(job){
    if(state.activeThreadId!==job.threadId || state.activePcSessionId)return false;
    const thread=state.activeThread;
    if(!thread || thread.running===false)return false;
    if(thread.active_turn_id!=null && String(thread.active_turn_id)!==String(job.messageId))return false;
    const message=steerReceiptMessage(job.threadId,job.messageId);
    return Boolean(message?.instructions?.some(item=>String(item?.id)===String(job.requestId) && item.status==='waiting'));
  }
  function stopSteerReceiptPoll(job){
    if(!job || job.stopped)return;
    job.stopped=true;
    if(job.timer!=null)clearTimeout(job.timer);
    job.timer=null;
    if(job.controller)job.controller.abort();
    job.controller=null;
    if(steerReceiptPolls.get(job.key)===job)steerReceiptPolls.delete(job.key);
  }
  function clearSteerReceiptPoll(threadId,messageId,requestId){
    if(threadId==null){clearSteerReceiptPolls();return;}
    if(requestId!=null){stopSteerReceiptPoll(steerReceiptPolls.get(steerReceiptKey(threadId,messageId,requestId)));return;}
    for(const job of [...steerReceiptPolls.values()]){
      if(String(job.threadId)===String(threadId) && (messageId==null || String(job.messageId)===String(messageId)))stopSteerReceiptPoll(job);
    }
  }
  function clearSteerReceiptPolls(threadId){
    for(const job of [...steerReceiptPolls.values()]){
      if(threadId==null || String(job.threadId)===String(threadId))stopSteerReceiptPoll(job);
    }
  }
  // 统一合并 HTTP、轮询与 WS 回执，避免后到的 waiting 覆盖已确认终态。
  function applySteerInstructionReceipt(threadId,messageId,instruction,fallbackMessage=null,notify=true){
    if(!instruction)return '';
    const status=String(instruction.status||'');
    const current=state.activeThreadId===threadId && !state.activePcSessionId;
    const message=steerReceiptMessage(threadId,messageId,fallbackMessage);
    let changed=false;
    if(message){
      const list=Array.isArray(message.instructions)?message.instructions:[];
      const index=list.findIndex(item=>String(item?.id)===String(instruction.id));
      const previous=index>=0?list[index]:null;
      // 迟到的 waiting 快照不能把已确认的 accepted/failed 回退成等待态。
      const keepTerminal=previous && ['accepted','failed'].includes(previous.status) && status==='waiting';
      const merged=keepTerminal?{...instruction,...previous,optimistic:false}:{...(previous||{}),...instruction,optimistic:false};
      changed=!previous || previous.status!==merged.status || previous.error!==merged.error;
      const next=merged;
      if(index>=0)list[index]=next;else list.push(next);
      message.instructions=list;
      if(current && changed){
        if(cards.has(message.id))cards.get(message.id).sig=null;
        renderStream();
      }
    }
    const effectiveStatus=String(message?.instructions?.find(item=>String(item?.id)===String(instruction.id))?.status||status);
    if(effectiveStatus==='accepted' || effectiveStatus==='failed')clearSteerReceiptPoll(threadId,messageId,instruction.id);
    if(notify && changed && effectiveStatus==='failed'){
      showToast('插话发送失败：'+(instruction.error || instruction.error_text || '后端未确认接收，请查看本轮记录'));
    }else if(notify && changed && effectiveStatus==='accepted')showToast('插话已追加到当前轮');
    return effectiveStatus;
  }
  function scheduleSteerReceiptPoll(job){
    if(!job || job.stopped || steerReceiptPolls.get(job.key)!==job){if(job)stopSteerReceiptPoll(job);return;}
    if(document.hidden || !steerReceiptIsWaiting(job)){stopSteerReceiptPoll(job);return;}
    const remaining=steerReceiptPollBudgetMs-(Date.now()-job.startedAt);
    const delay=steerReceiptPollDelays[job.attempts];
    if(delay==null || remaining<=0){
      stopSteerReceiptPoll(job);
      showToast('插话仍在等待接收，请先查看本轮记录，勿重复发送');
      return;
    }
    job.timer=setTimeout(()=>{
      job.timer=null;
      void checkSteerReceiptPoll(job);
    },Math.min(delay,remaining));
  }
  async function checkSteerReceiptPoll(job,reschedule=true,notify=true){
    if(!job || job.stopped || steerReceiptPolls.get(job.key)!==job || job.inFlight)return;
    if(document.hidden || !steerReceiptIsWaiting(job)){stopSteerReceiptPoll(job);return;}
    if(job.attempts>=steerReceiptPollDelays.length){
      stopSteerReceiptPoll(job);
      if(reschedule)showToast('插话接收状态核对失败，请先查看本轮记录，勿重复发送');
      return;
    }
    job.inFlight=true;job.attempts++;
    job.controller=new AbortController();
    try{
      const path=`/api/threads/${encodeURIComponent(job.threadId)}/messages/${encodeURIComponent(job.messageId)}/instructions/${encodeURIComponent(job.requestId)}`;
      const receipt=await apiFetch(path,{method:'GET',silent:true,timeoutMs:8000,signal:job.controller.signal});
      if(job.stopped || steerReceiptPolls.get(job.key)!==job)return;
      if(!receipt?.instruction){
        if(reschedule){
          stopSteerReceiptPoll(job);
          showToast('未查到插话接收回执，请先查看本轮记录，勿重复发送');
        }
        return;
      }
      applySteerInstructionReceipt(job.threadId,job.messageId,receipt.instruction,null,notify);
    }catch(_){
      if(job.stopped || steerReceiptPolls.get(job.key)!==job)return;
      if(reschedule && job.attempts>=steerReceiptPollDelays.length){
        stopSteerReceiptPoll(job);
        showToast('插话接收状态核对失败，请先查看本轮记录，勿重复发送');
      }
    }finally{
      job.inFlight=false;job.controller=null;
      if(reschedule && !job.stopped && steerReceiptPolls.get(job.key)===job)scheduleSteerReceiptPoll(job);
    }
  }
  function startSteerReceiptPolling(threadId,messageId,instruction,fallbackMessage=null){
    if(!threadId || messageId==null || !instruction?.id || instruction.status!=='waiting')return;
    if(state.activeThreadId!==threadId || state.activePcSessionId || document.hidden)return;
    const key=steerReceiptKey(threadId,messageId,instruction.id);
    if(steerReceiptPolls.has(key))return;
    const job={key,threadId,messageId,requestId:instruction.id,attempts:0,startedAt:Date.now(),timer:null,controller:null,inFlight:false,stopped:false};
    steerReceiptPolls.set(key,job);
    scheduleSteerReceiptPoll(job);
  }
  // 重连或页面恢复只补一次请求，不为空闲会话留下轮询定时器。
  async function reconcileWaitingSteerInstructions(threadId=state.activeThreadId){
    if(!threadId || state.activeThreadId!==threadId || state.activePcSessionId || document.hidden)return;
    const waiting=[];
    for(const message of state.messages){
      for(const instruction of message.instructions||[]){
        if(instruction?.status==='waiting' && instruction.id!=null)waiting.push({message,instruction});
      }
    }
    for(const {message,instruction} of waiting){
      const key=steerReceiptKey(threadId,message.id,instruction.id);
      if(steerReceiptPolls.has(key))continue;
      const job={key,threadId,messageId:message.id,requestId:instruction.id,attempts:0,startedAt:Date.now(),timer:null,controller:null,inFlight:false,stopped:false};
      steerReceiptPolls.set(key,job);
      await checkSteerReceiptPoll(job,false);
      if(steerReceiptPolls.get(key)===job)stopSteerReceiptPoll(job);
    }
  }
  if(typeof document!=='undefined' && typeof document.addEventListener==='function'){
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden)clearSteerReceiptPolls();
      else void reconcileWaitingSteerInstructions();
    });
  }
  // 与服务端首句标题保持同一提炼顺序：忽略引用和代码块，优先保留有效任务短语。
  function optimisticFirstTurnTitle(rawText, batch) {
    const raw = String(rawText || '').slice(0, 8192).split(/\n本轮附件(?:（相对于当前工作区）)?[：:]/, 1)[0];
    const plain = raw.replace(/```[\s\S]*?(?:```|$)/g, ' ').split(/\r?\n/)
      .filter(line => !line.trimStart().startsWith('>')).join('\n');
    const lead = /^(?:你好[呀啊]?|您好|麻烦你?|能不能|可不可以|可以帮我|请问|请你?|帮我|我想要?|我希望|我需要|最好(?:能)?|(?:现在)?你(?:先)?(?:仔细)?看一下|(?:然后|还有|以及|另外)|(?:could you|can you|please|i would like to)\b)[ ，,：:]*/i;
    const filler = /^(?:你|我)?(?:先|再|仔细)?(?:看|查|检查|了解|讨论|改)(?:一下|一看)(?:吧)?$|^(?:是这样的|新功能|查看附件|看看|谢谢|你能理解吗|能懂吗|还需要改动的一点是)$/;
    let title = '';
    for (const chunk of plain.split(/[\n。！？!?；;，]|,\s+|\.\s+|(?:并且|同时还要)/)) {
      let phrase = chunk.trim().replace(/^[\s#>*-`：:]+|[\s#>*-`：:]+$/g, '');
      while (phrase) {
        const shorter = phrase.replace(lead, '').trim();
        if (shorter === phrase) break;
        phrase = shorter;
      }
      phrase = phrase.replace(/(?:可以吗|好吗|谢谢你?|一下吧|改一下|是什么|的问题)[.。？?！! ]*$/, '').trim().replace(/^[ .：:、]+|[ .：:、]+$/g, '');
      if (!phrase || filler.test(phrase)) continue;
      title = phrase;
      break;
    }
    if (!title) {
      const name = String(batch?.[0]?.name || '').split('/').pop();
      return name ? '查看附件：' + name.slice(0, 20) : '新对话';
    }
    return title.length > 32 ? title.slice(0, 31).trimEnd() + '…' : title;
  }
  function isCompactMobileComposer() {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches;
  }
  function runningAction(thread=state.activePcSessionId?null:state.activeThread){
    if(!state.turnControls || !thread?.active_turn_id) return 'queue';
    if(thread.running_input_mode==='steer' || thread.supports_steer) return 'steer';
    if(thread.running_input_mode==='interrupt' || thread.supports_interrupt) return 'interrupt';
    return 'queue';
  }
  // 乐观发送后立即废掉旧详情，并同步侧栏运行态，避免切回时先画上一轮快照。
  function invalidateThreadDetailAfterSend(threadId) {
    if (!threadId) return;
    const path = '/api/threads/' + encodeURIComponent(threadId);
    if (typeof evictDetailCache === 'function') evictDetailCache(path);
    else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.delete === 'function') detailCache.delete(path);
    const row = state.threads.find(item => String(item.id) === String(threadId));
    if (row) {
      row.running = true;
      if (!state.activePcSessionId && String(state.activeThreadId) === String(threadId)) {
        row.message_count = Math.max(Number(row.message_count || 0), state.messages.length);
      }
      row.updated_at = Math.floor(Date.now() / 1000);
    }
  }
  function interactiveBranchView() {
    return typeof window !== 'undefined' ? window.TailAIBranchView || null : null;
  }
  function isInteractiveBranchThread(threadId) {
    const api = interactiveBranchView();
    return Boolean(threadId && api && String(api.getOpenThreadId?.() || '') === String(threadId));
  }
  function interactiveQuestionThread(threadId) {
    if (isInteractiveBranchThread(threadId)) return interactiveBranchView()?.getThread?.(threadId) || null;
    if (!state.activePcSessionId && String(state.activeThreadId) === String(threadId)) return state.activeThread;
    return state.threads.find(item => String(item.id) === String(threadId)) || null;
  }
  function questionRefreshResult(thread, pendingId) {
    const pending = thread?.pending_question || null;
    const same = pending && String(pending.id ?? pending.question_id ?? '') === String(pendingId ?? '');
    return {thread, pending, expired: pendingId != null && String(pendingId) !== '' ? !same : !pending};
  }
  async function refreshInteractiveQuestionThread(threadId, pendingId) {
    if (isInteractiveBranchThread(threadId)) return interactiveBranchView().refresh(threadId, pendingId);
    const path = '/api/threads/' + encodeURIComponent(threadId);
    if (typeof evictDetailCache === 'function') evictDetailCache(path);
    else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.delete === 'function') detailCache.delete(path);
    const data = await apiFetch(path, {silent: true});
    const thread = data.thread || {id: threadId};
    let refreshedThread = thread;
    if (!state.activePcSessionId && String(state.activeThreadId) === String(threadId)) {
      refreshedThread = state.activeThread = mergeThreadKeepingTurnControl(state.activeThread || {}, thread);
      state.messages = mergeLiveMessages(data.messages || [], state.messages, true);
      const row = state.threads.find(item => String(item.id) === String(threadId));
      if (row) Object.assign(row, mergeThreadKeepingTurnControl(row, refreshedThread));
      renderStream();
      syncComposerActions();
    } else {
      const row = state.threads.find(item => String(item.id) === String(threadId));
      if (row) {
        Object.assign(row, mergeThreadKeepingTurnControl(row, thread));
        refreshedThread = row;
      }
    }
    renderThreads(new Set([threadId]));
    return questionRefreshResult(refreshedThread, pendingId);
  }
  // 回答提交成功后恢复新回复的自动跟随；用户已切走时不触碰当前视图。
  function followQuestionAnswer(threadId) {
    if (isInteractiveBranchThread(threadId)) {
      interactiveBranchView().scrollToBottom?.(threadId);
      return;
    }
    if (state.activePcSessionId || state.activeThreadId !== threadId) return;
    follow = true;
    if (typeof scrollBottom === 'function') scrollBottom(true);
  }
  const runningInputCopy={
    steer:{label:'追加到当前轮',hint:'Enter 追加到当前轮 · Tab 排队发送',mobileHint:'运行中 · 点发送追加到当前轮',placeholder:'补充或修正指令…'},
    interrupt:{label:'打断并续聊',hint:'Enter 打断当前轮并续聊 · Tab 排队发送',mobileHint:'运行中 · 点发送打断并续聊',placeholder:'输入新指令打断并继续…'},
    queue:{label:'排队发送',hint:'当前对话暂不支持同轮追加，将排队发送',mobileHint:'当前对话暂不支持同轮追加，将排队发送',placeholder:'补充或修正指令…'}
  };
  // 选择栏回调只注册一次；所有后续动作先按 threadId 分流到主线、侧边分支或后台线程。
  function syncInteractiveQuestionDock() {
    const iq = typeof window !== 'undefined' ? window.TailAIInteractiveQuestions : null;
    if (!iq || typeof iq.configure !== 'function' || typeof iq.sync !== 'function') return;

    function clearQuestionState(threadId) {
      const path = '/api/threads/' + encodeURIComponent(threadId);
      if (typeof evictDetailCache === 'function') evictDetailCache(path);
      else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.delete === 'function') detailCache.delete(path);
      const cleared = questionStateFromThread({awaiting_input: false, pending_question: null});
      if (!state.activePcSessionId && state.activeThread && String(state.activeThread.id) === String(threadId)) Object.assign(state.activeThread, cleared);
      if (state.branch?.thread && String(state.branch.thread.id) === String(threadId)) Object.assign(state.branch.thread, cleared);
      if (isInteractiveBranchThread(threadId)) interactiveBranchView().syncThread?.(threadId, cleared);
      const row = state.threads.find(item => String(item.id) === String(threadId));
      if (row) Object.assign(row, cleared);
    }

    if (!interactiveQuestionDockConfigured) {
      iq.configure({
        getActiveThreadId: () => state.activeThreadId,
        onToast: (text, kind) => showToast(text, kind),
        onSubmit: async (threadId, payload) => {
          // 请求尚未返回也立即失效，防止提交后切走再点回读到旧问题快照。
          invalidateThreadDetailAfterSend(threadId);
          const res = await apiFetch('/api/threads/' + encodeURIComponent(threadId) + '/question-response', {method: 'POST', body: JSON.stringify(payload)});
          const branchTarget = isInteractiveBranchThread(threadId);
          const mainTarget = !state.activePcSessionId && String(state.activeThreadId) === String(threadId);
          clearQuestionState(threadId);
          if (res.mode === 'followup' && res.started) {
            // 现有后端 started 为布尔值；兼容携带 started.thread 的扩展响应。
            const started = typeof res.started === 'object' ? res.started : null;
            const current = interactiveQuestionThread(threadId);
            const sourceThread = (started && started.thread) || res.thread || current || {id: threadId};
            const nextThread = !started && sourceThread === current
              ? {...sourceThread, id: threadId, running: true}
              : (branchTarget && String(sourceThread.id) !== String(threadId) ? {...sourceThread, id: threadId} : sourceThread);
            applyQueueThread(nextThread);
            if (started && (branchTarget || mainTarget)) mergeTurn({...started, thread: nextThread});
            if (branchTarget) interactiveBranchView().reconnect?.(threadId);
            else if (mainTarget) connectThreadWs(threadId);
            renderThreads(new Set([threadId]));
          } else {
            renderThreads(new Set([threadId]));
            if (mainTarget) syncComposerActions();
            showToast(res.summary || '已提交回答，继续执行中…', 2600);
          }
          followQuestionAnswer(threadId);
        },
        onSkip: async (threadId, payload) => {
          // 与提交保持一致：请求前淘汰旧快照，返回后恢复自动跟随，切走后不触碰当前视图。
          invalidateThreadDetailAfterSend(threadId);
          const res = await apiFetch('/api/threads/' + encodeURIComponent(threadId) + '/question-response', {method: 'POST', body: JSON.stringify({...payload, action: 'skip'})});
          const mainTarget = !state.activePcSessionId && String(state.activeThreadId) === String(threadId);
          clearQuestionState(threadId);
          renderThreads(new Set([threadId]));
          if (mainTarget) syncComposerActions();
          showToast(res.summary || '已跳过提问', 2400);
          followQuestionAnswer(threadId);
        },
        onExpired: (threadId, pendingId) => refreshInteractiveQuestionThread(threadId, pendingId),
      });
      interactiveQuestionDockConfigured = true;
    }

    if (state.activePcSessionId || !state.activeThread || !(state.activeThread.awaiting_input || state.activeThread.pending_question)) iq.sync(null);
    else iq.sync(state.activeThread);
  }

  // 模式 B 存有待发附件时给出明确轻提示，避免用户误以为附件会随本机执行发送。
  let pcModeBFileWarnedKey = '';
  function syncPcModeBFileWarning() {
    if (!(state.activePcSessionId && state.pcTargetMode === 'B')) { pcModeBFileWarnedKey = ''; return; }
    if (!files.length) { pcModeBFileWarnedKey = ''; return; }
    const key = String(state.activePcSessionId) + ':' + files.map(f => String(f?.name || '')).join('\u0000');
    if (pcModeBFileWarnedKey === key) return;
    pcModeBFileWarnedKey = key;
    showToast('已切换至本机模式 B：输入框中的附件不会随本机执行发送，请切回模式 A 转云端或先移除附件', 3600);
  }

  // 底部输入岛与上下文环的轻量视觉状态：只补 class 与 SVG 合约，不改附件、斜杠、队列逻辑。
  function ensurePiComposerIsland() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
    const island = document.querySelector('.composer-island');
    island?.classList.add('is-pi-composer-island');
    if (document.getElementById('tailai-pi-composer-style')) return;
    const style = document.createElement('style');
    style.id = 'tailai-pi-composer-style';
    style.textContent = [
      // 手机端极致单行胶囊由 app.css 统一接管；这里的紧凑内边距/最小高度只作用于平板与桌面，避免压垮手机单行样式。
      '@media(min-width:641px){',
      '.composer-island.is-pi-composer-island{gap:6px;padding:8px 9px 7px 12px;border-radius:18px}',
      '.is-pi-composer-island .composer-textarea{min-height:34px;padding:2px 2px 4px;line-height:1.35}',
      '.is-pi-composer-island .composer-textarea:placeholder-shown{min-height:36px}',
      '.is-pi-composer-island .composer-bar{min-height:32px}',
      '.is-pi-composer-island #contextChipBtn{gap:4px;padding-inline:6px}',
      '}',
      '#attachmentList .attachment-file{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:min(100%,280px);padding:4px 7px;white-space:normal;text-overflow:clip;text-align:left}',
      '#attachmentList .attachment-thumb{position:relative;display:inline-flex;flex:none;min-width:0}',
      '#attachmentList .attachment-info{display:flex;flex-direction:column;align-items:flex-start;min-width:0;line-height:1.25}',
      '#attachmentList .attachment-name{display:block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#attachmentList .attachment-size{color:var(--ink-3);font-size:10px}',
      '#attachmentList .attachment-remove{flex:none;margin-left:2px;color:var(--ink-3);font-size:15px}',
      '#attachmentList .attachment-file-icon{flex:none;font-size:13px}',
      '#attachmentList .attachment-video-preview{width:48px;height:36px;background:#000}',
      '#attachmentList .attachment-video-badge{position:absolute;left:2px;bottom:2px;padding:0 3px;border-radius:3px;background:rgba(0,0,0,.72);color:#fff;font-size:8px;line-height:13px;pointer-events:none}',
      '#sendBtn.is-uploading{opacity:.65;cursor:progress}',
      '#chatStream .file-chip.tailai-video-attachment{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0}',
      '#chatStream .tailai-optimistic-video{width:72px;height:44px;flex:none;object-fit:cover;border-radius:6px;background:#000}',
      '#chatStream .tailai-video-meta{display:flex;flex-direction:column;min-width:0;line-height:1.3}',
      '#chatStream .tailai-video-name{max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#chatStream .tailai-video-size{color:var(--ink-3);font-size:10px}',
      '@media(max-width:420px){#attachmentList .attachment-file{max-width:100%}#attachmentList .attachment-name{max-width:150px}#chatStream .tailai-video-name{max-width:130px}}',
      '@media(max-width:420px){.is-pi-composer-island .ctx-extra{display:none}.is-pi-composer-island #contextChipBtn{font-size:10.5px}}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function syncComposerActions() {
    ensurePiComposerIsland();
    if(slashItems.length && !mentionKey) showSlashMenu(false);
    const running=isConversationRunning(), draft=hasComposerDraft();
    const pcCloudMode=Boolean(state.activePcSessionId && state.pcTargetMode!=='B');
    const awaiting=!state.activePcSessionId && Boolean(state.activeThread && (state.activeThread.awaiting_input || state.activeThread.pending_question));
    // 空闲态云端待处理会话（待回答 / 待提问 / 手动待确认 / 推断待确认）：按 Send & Next 模式显示快捷键提示。
    const pendingCloudIdle=!running && !pcCloudMode && !state.activePcSessionId && Boolean(state.activeThreadId && state.activeThread && (state.activeThread.awaiting_input || state.activeThread.pending_question || state.activeThread.inbox_manual || state.activeThread.inbox_kind==='needs_confirm'));
    const sendNextMode=pendingCloudIdle?readSendNextMode():'off';
    const send=$('sendBtn'), queue=$('queueBtn'), stop=$('stopBtn'), input=$('promptInput'), hint=$('turnHint');
    const runningRow=$('composerRunningRow'), mobileQueue=$('queueBtnMobile');
    const compactMobile=isCompactMobileComposer();
    const uploadBusy=attachmentUploadInFlight || send?.dataset?.attachmentUploadBusy==='1';
    const action=runningAction(), copy=runningInputCopy[action], label=pcCloudMode?'转至云端发送':copy.label;
    if(stop) stop.hidden=!running;
    if(queue) queue.hidden=!running || !draft || pcCloudMode;
    const canQueueSecondary=running && draft && !pcCloudMode && !awaiting && action!=='queue';
    if(mobileQueue) mobileQueue.hidden=!canQueueSecondary || uploadBusy;
    if(hint){hint.hidden=!running&&!awaiting;hint.textContent=awaiting?(running
      ?'待回答 · 请在上方选择栏作答并点击「提交并继续」，提交后原轮自动继续'
      :'待回答 · 请在上方选择栏选择或填写自定义回复，提交后自动继续')
      :pcCloudMode?'本机正在运行 · 发送消息或点「立即转云端继续 (A)」将直接接管到云端':!state.turnControls?'运行中发送需要服务升级，草稿会保留':(running && compactMobile?(copy.mobileHint || copy.hint):copy.hint);}
    // 手机端极致单行：运行中且无草稿时收起运行提示行，把轻量状态放进输入框 placeholder；
    // 仅运行中已有草稿（需选择追加/排队）或待回答需显式提示时才展示紧凑运行行。
    const hideMobileRunningRow=compactMobile && running && !draft && !awaiting;
    if(runningRow) runningRow.hidden=hideMobileRunningRow?true:Boolean((!hint || hint.hidden) && (!mobileQueue || mobileQueue.hidden));
    if(send){
      send.hidden=running && (!draft || awaiting);
      send.classList?.toggle('is-queue',running && !pcCloudMode && action==='queue');
      send.classList?.toggle('is-interrupt',running && !pcCloudMode && action==='interrupt');
      // 空闲态云端待处理会话按 Send & Next 模式提示快捷键；其余场景保持原样。
      send.title=attachmentUploadInFlight?attachmentUploadLabel:running?label+' (Enter)':sendNextMode==='enter'?'发送并切至下一条 (Enter)':sendNextMode==='ctrl_enter'?'发送消息 (Enter · Ctrl+Enter 切下一条)':'发送消息 (Enter)';
      send.setAttribute?.('aria-label',attachmentUploadInFlight?attachmentUploadLabel:running?label:'发送');
    }
    const icon=$('sendBtnIcon'); if(icon && icon.innerHTML!==ICONS.arrowUp) icon.innerHTML=ICONS.arrowUp;
    if(input){
      const mobileRunningPlaceholder=pcCloudMode?'运行中，输入补充指令…'
        :action==='interrupt'?'运行中，输入可打断并续聊…'
          :action==='queue'?'运行中，输入可排队发送…'
            :'运行中，输入可追加到当前轮…';
      input.placeholder=running?(compactMobile?mobileRunningPlaceholder:(pcCloudMode?'输入补充指令…':copy.placeholder)):state.activePcSession ?
        (state.pcTargetMode==='B'?'输入指令在本机运行…':'输入问题发送…'):(sendNextMode==='enter'||sendNextMode==='ctrl_enter')?'输入回复…':'输入任务或提问…';
    }
    // 运行结束或压缩状态变化时立即重算提示条，让按钮在「结束后可压缩」与可点击之间即时切换。
    if (typeof renderContextAlertBanner === 'function') renderContextAlertBanner();
    syncPcModeBFileWarning();
    syncInteractiveQuestionDock();
  }

  function currentQueue(){
    return (state.activePcSessionId ? state.activePcSession : state.activeThread)?.queued_turns || [];
  }
  function renderQueueTray(){
    const tray=$('queueTray'); if(!tray?.classList) return;
    const items=currentQueue(), running=isConversationRunning();
    const paused=!running || (state.activePcSessionId?state.activePcSession?.queue_paused:state.activeThread?.queue_paused);
    tray.hidden=!items.length;
    tray.innerHTML=!items.length?'':`<div class="queue-header"><strong>⏳ 待发队列 (${items.length})</strong><span class="${paused?'queue-paused':''}">${paused?'已暂停自动续发 · 可点「立即发送」或「编辑」':'已排队 · 本轮完成后逐条发送'}</span>${items.length>=2?'<button type="button" data-clear-queue="1">清空队列</button>':''}</div>`+items.map((item,index)=>{
      const id=escapeHtml(String(item.id));
      return `<div class="queue-row"><span>${index+1}</span><span class="queue-summary">${escapeHtml(item.text || '附件')}</span>${item.attachments?.length?`<span>📎 ${item.attachments.length}</span>`:''}<div class="queue-tools">${running?'':`<button type="button" data-promote-queue="${id}">立即发送</button>`}<button type="button" data-edit-queue="${id}">✎ 编辑</button><button type="button" data-del-queue="${id}" aria-label="删除待发项">✕</button></div></div>`;
    }).join('');
  }

  // 跨槽快照保留运行轮控制态：applyThreadQuestionState 在无提问字段时会再次展开 update，此处兜底保留。
  if (typeof mergeThreadKeepingTurnControl === 'function') {
    const mergeTurnControlBase = mergeThreadKeepingTurnControl;
    mergeThreadKeepingTurnControl = function(prev, update) {
      const keepTurnControl = prev && update && update.running && !update.compacting
        && prev.active_turn_id != null && update.active_turn_id == null;
      const merged = mergeTurnControlBase(prev, update);
      if (keepTurnControl) Object.assign(merged, {
        active_turn_id: prev.active_turn_id,
        running_input_mode: prev.running_input_mode,
        supports_steer: Boolean(prev.supports_steer),
        supports_interrupt: Boolean(prev.supports_interrupt),
      });
      return merged;
    };
  }
  function applyQueueThread(thread){
    if(!thread) return;
    if(isInteractiveBranchThread(thread.id)){
      interactiveBranchView().syncThread?.(thread.id,thread);
      renderThreads(new Set([thread.id]));
      return;
    }
    const index=state.threads.findIndex(item=>item.id===thread.id);
    const previous=index>=0?state.threads[index]:(thread.id===state.activeThreadId?state.activeThread:null);
    // 精简快照未下发的接力字段沿用本地状态，显式 null/false 仍按新值清除。
    const merge=typeof mergeThreadKeepingTurnControl==='function'
      ? (prev,next)=>mergeThreadKeepingTurnControl(prev,next) : (prev,next)=>({...prev,...next});
    const incoming={...thread};
    for(const key of ['waiting_relay','push_when_done']){
      if(!Object.hasOwn(thread,key) && previous && Object.hasOwn(previous,key)) incoming[key]=previous[key];
    }
    const next=previous?merge(previous,incoming):incoming;
    if(index<0) state.threads.unshift(next); else state.threads[index]=next;
    const mainTarget=!state.activePcSessionId&&thread.id===state.activeThreadId;
    if(mainTarget) state.activeThread=next;
    renderThreads(new Set([thread.id]));
    if(mainTarget){renderQueueTray();syncComposerActions();}
  }
  function settlePreviousTurn(messages,result){
    if(!result.assistant_message) return;
    for(const item of messages){
      if(item.id===result.assistant_message.id) continue;
      if(result.interrupted && (item.status==='streaming' || item.id===result.interrupted_turn_id)) item.status='cancelled';
      else if(item.status==='streaming') item.status='done';
    }
  }
  function mergeTurn(result,force=true){
    if(isInteractiveBranchThread(result?.thread?.id)){interactiveBranchView().mergeTurn?.(result.thread.id,result);return;}
    settlePreviousTurn(state.messages,result);
    for(const message of [result.user_message,result.assistant_message]){
      if(!message) continue;
      const existing=state.messages.find(item=>item.id===message.id);
      if(!existing) state.messages.push(message);
      else if(existing.status!=='streaming' || !existing.content) {Object.assign(existing,message);if(cards.has(existing.id))cards.get(existing.id).sig=null;}
    }
    renderStream(); scrollBottom(force);
  }

  async function queueAction(button){
    const data=button.dataset, id=data.promoteQueue ?? data.editQueue ?? data.delQueue;
    const item=currentQueue().find(entry=>String(entry.id)===id), epoch=navigation, origin=draftKey();
    if(!item && !data.clearQueue) return;
    if(state.activePcSessionId){
      const path=`/api/pc/sessions/${encodeURIComponent(state.activePcSessionId)}/queue`+(item?'/'+encodeURIComponent(id):'');
      const result=await apiFetch(path+(data.promoteQueue?'/promote':''),{method:data.promoteQueue?'POST':'DELETE'});
      if(epoch===navigation){Object.assign(state.activePcSession,result.session||result);if(data.promoteQueue)mergeTurn(result);}
    } else {
      const tid=state.activeThreadId, path=`/api/threads/${encodeURIComponent(tid)}/queue`+(item?'/'+encodeURIComponent(id):'');
      const result=data.promoteQueue ? await apiFetch(path+'/promote',{method:'POST'}) : await apiFetch(path,{method:'DELETE'});
      applyQueueThread(result.thread);
      if(epoch===navigation && data.promoteQueue){mergeTurn(result);connectThreadWs(tid);}
      if(data.editQueue && result.removed===false) return;
    }
    if(data.editQueue){
      if(epoch!==navigation){const draft=drafts.get(origin);storeDraft(origin,[draft?.text,item.text].filter(Boolean).join('\n'),draft?.attachments||[],draft?.quotes||[]);return;}
      const input=$('promptInput'); input.value=[input.value,item.text].filter(Boolean).join('\n');
      input.dispatchEvent(new Event('input')); input.focus?.();
      if(item.attachments?.length) showToast('文本已恢复，附件需重新选择');
    }
    renderQueueTray(); syncComposerActions();
  }

  async function stopActiveRun(){
    if(loadingConversation || !isConversationRunning()) return;
    if(sending && !(state.activeThread?.active_turn_id || state.activePcSession?.active_turn_id)){stopQueued=true;return;}
    const sid=state.activePcSessionId, id=sid || state.activeThreadId; if(!id) return;

    await apiFetch(`${sid?'/api/pc/sessions':'/api/threads'}/${encodeURIComponent(id)}/stop`,{method:'POST',body:JSON.stringify({turn_id:(sid?state.activePcSession:state.activeThread)?.active_turn_id})});
    renderQueueTray();
  }

  function sendOrStop() {
    const pcCloudMode = Boolean(state.activePcSessionId && state.pcTargetMode !== 'B');
    return submitComposer(!pcCloudMode && isConversationRunning() ? runningAction() : undefined);
  }

  function applyPcHandoffResult(pcsid, hoRes, opts = {}) {
    const pcRow = state.pcSessions.find((item) => item.id === pcsid);
    if (pcRow) {
      pcRow.imported_thread_id = hoRes.thread.id;
      pcRow.running = false;
    }
    // 云端接力成功后同步清理内存与持久化详情缓存
    const pcPath = '/api/pc/sessions/' + encodeURIComponent(pcsid);
    const threadPath = '/api/threads/' + encodeURIComponent(hoRes.thread.id);
    (typeof evictDetailCache === 'function' ? evictDetailCache(pcPath) : detailCache.delete(pcPath));
    (typeof evictDetailCache === 'function' ? evictDetailCache(threadPath) : detailCache.delete(threadPath));
    const cloudThread = Object.assign({}, hoRes.thread, { running: Boolean(hoRes.started || hoRes.thread.running) });
    state.threads = [cloudThread, ...state.threads.filter((x) => x.id !== cloudThread.id)];
    if (opts.epoch !== undefined && opts.epoch !== navigation) {
      renderThreads();
      if (opts.notify) showToast('云端接力已完成，可在云端会话列表查看');
      return;
    }
    closePcSessionWs();
    state.activePcSessionId = null;
    state.activePcSession = null;
    state.sideScope = 'cloud';
    state.activeThreadId = cloudThread.id;
    updateHistoryLocation(cloudThread.id);
    rememberOpen(cloudThread.id, false);
    state.activeThread = cloudThread;
    resetHistory();
    state.messages = hoRes.messages || [];
    state.compactEvents=hoRes.compact_events||[];state.compactionStatus=hoRes.compaction_status??null;
    if (opts.carryDraft) {
      storeDraft(opts.origin, '', [], []);
      const ta = $('promptInput');
      if (ta) { ta.value = opts.rawDraft || ''; ta.style.height = 'auto'; }
      state.quotes = opts.activeQuotes || [];
      storeDraft(cloudThread.id, opts.rawDraft || '', [], state.quotes);
      renderQuoteTray();
    }
    connectThreadWs(state.activeThreadId);
    renderThreads();
    renderStream();
    syncControlsUI();
    // 接力回执只尊重等待期间用户是否已主动上滑。
    scrollBottom(false);
    if (opts.focusComposer && !cloudThread.running) {
      if (typeof matchMedia !== 'function' || !matchMedia('(pointer: coarse)').matches) $('promptInput')?.focus?.();
    }
    if (opts.notify) {
      if (opts.resumeError) showToast('已导入云端会话，但自动续跑失败：' + opts.resumeError, 4500);
      else if (opts.stopWarning) showToast(opts.stopWarning, 4200);
      else if (opts.action === 'took_over_running') showToast('已停止本机运行并转至云端继续执行');
      else if (opts.action === 'resumed_pending') showToast('已导入本机会话并在云端继续回复');
      else if (opts.action === 'imported') showToast('已导入并跳转至云端会话');
    }
  }

  async function handoffActivePcSession() {
    if (loadingConversation || sending || state.pcHandoffInFlight) return;
    if (!state.activePcSessionId || !state.activePcSession) return;
    // 纯立即接力不消费输入框附件：存在待发文件时中止裸接力，防止误以为附件已随行或意外上传。
    if (files.length) {
      showToast('输入框中有待发附件，请直接点击发送按钮连同附件接力上云，或先移除附件');
      return;
    }
    const pcsid = state.activePcSessionId;
    const sess = state.activePcSession;
    const epoch = navigation;
    const origin = draftKey();
    const ta = $('promptInput');
    const rawDraft = ta ? ta.value : '';
    const activeQuotes = cloneQuotes(state.quotes);
    const wasRunning = Boolean(sess.running || state.messages.some((m) => m.status === 'streaming'));
    const activeTurnId = sess.active_turn_id;

    state.pcTargetMode = 'A';
    state.pcHandoffInFlight = true;
    rememberModelChoice(false);
    syncControlsUI();

    try {
      const hoRes = await apiFetch(`/api/pc/sessions/${encodeURIComponent(pcsid)}/handoff`, {
        method: 'POST',
        body: JSON.stringify({
          text: '',
          resume_pending: true,
          takeover_running: true,
          engine: state.selectedEngine,
          model: state.selectedModel,
          effort: state.selectedEffort,
          exit_id: state.selectedExit,
          permission_mode: state.permissionMode,
          ...mainAccountOptions(), ...subagentOptions(),
          workspace_dir: state.workspaceDir
        })
      });

      let action = hoRes.handoff_action || 'imported';
      let stopWarning = hoRes.stop_warning || '';
      let resumeError = '';

      // 兼容尚未重启加载新版 handoff 的旧后端：由前端补齐停止本机 + 末尾未回复/运行中续跑
      if (!hoRes.handoff_handled_takeover) {
        if (wasRunning) {
          try {
            await apiFetch(`/api/pc/sessions/${encodeURIComponent(pcsid)}/stop`, {
              method: 'POST',
              silent: true,
              body: JSON.stringify(activeTurnId != null ? { turn_id: activeTurnId } : {})
            });
          } catch (_) {
            stopWarning = '本机未确认停止，已直接转至云端继续';
          }
        }
        if (!hoRes.started) {
          const importedMsgs = Array.isArray(hoRes.messages) ? hoRes.messages : [];
          let effectiveTail = null;
          let skippedEmptyAsst = false;
          for (let i = importedMsgs.length - 1; i >= 0; i--) {
            const m = importedMsgs[i];
            if (m.role !== 'assistant') { effectiveTail = m; break; }
            const hasBody = Boolean((m.content || '').trim());
            const hasTools = Boolean(Array.isArray(m.tool_events) && m.tool_events.length);
            const hasErr = Boolean((m.error_text || '').trim());
            if (!hasBody && !hasTools && !hasErr) {
              skippedEmptyAsst = true;
              continue;
            }
            effectiveTail = m;
            break;
          }
          const hasAnyUser = importedMsgs.some((m) => m.role === 'user' && (m.content || '').trim());
          try {
            if (effectiveTail && effectiveTail.role === 'user' && (effectiveTail.content || '').trim()) {
              const started = await apiFetch(
                `/api/threads/${encodeURIComponent(hoRes.thread.id)}/messages/${encodeURIComponent(effectiveTail.id)}/regenerate`,
                {
                  method: 'POST',
                  body: JSON.stringify({
                    engine: state.selectedEngine,
                    model: state.selectedModel,
                    effort: state.selectedEffort,
                    permission_mode: state.permissionMode,
                    ...mainAccountOptions(), ...subagentOptions()
                  })
                }
              );
              hoRes.started = started;
              if (started.thread) hoRes.thread = started.thread;
              const kept = importedMsgs.filter((m) => m.id <= effectiveTail.id);
              if (started.assistant_message) kept.push(started.assistant_message);
              hoRes.messages = kept;
              action = wasRunning ? 'took_over_running' : 'resumed_pending';
            } else if (
              effectiveTail && effectiveTail.role === 'assistant' && hasAnyUser && (
                wasRunning
                || skippedEmptyAsst
                || ['streaming', 'cancelled', 'interrupted'].includes(effectiveTail.status)
                || (!(effectiveTail.content || '').trim() && Array.isArray(effectiveTail.tool_events) && effectiveTail.tool_events.length)
              )
            ) {
              const started = await apiFetch(`/api/threads/${encodeURIComponent(hoRes.thread.id)}/send`, {
                method: 'POST',
                body: JSON.stringify({
                  text: '已从本机转至云端接力，请结合以上前序对话与已完成进展，直接继续完成用户的上一条未完任务。',
                  engine: state.selectedEngine,
                  model: state.selectedModel,
                  effort: state.selectedEffort,
                  exit_id: state.selectedExit,
                  permission_mode: state.permissionMode,
                  ...mainAccountOptions(), ...subagentOptions(),
                  workspace_dir: state.workspaceDir
                })
              });
              hoRes.started = started;
              if (started.thread) hoRes.thread = started.thread;
              const nextMsgs = importedMsgs.slice();
              if (started.user_message) nextMsgs.push(started.user_message);
              if (started.assistant_message) nextMsgs.push(started.assistant_message);
              hoRes.messages = nextMsgs;
              action = wasRunning ? 'took_over_running' : 'resumed_pending';
            }
          } catch (err) {
            resumeError = err.message || '请检查连接';
          }
        }
      }

      applyPcHandoffResult(pcsid, hoRes, {
        epoch,
        origin,
        rawDraft,
        activeQuotes,
        carryDraft: true,
        focusComposer: true,
        action,
        stopWarning,
        resumeError,
        notify: true
      });
    } catch (err) {
      showToast('云端接力失败：' + (err.message || '请检查连接'));
    } finally {
      state.pcHandoffInFlight = false;
      syncControlsUI();
    }
  }

  function openResumeList(){
    if(window.innerWidth<=860) toggleMobileSidebar(true);
    else $('appShell').classList.remove('sidebar-collapsed');
    const tab=$(state.sideScope==='pc'?'scopePcTab':'scopeCloudTab');
    tab?.focus();
  }

  async function updateThreadMeta(tid,patch){
    try {
      const result=await apiFetch(`/api/threads/${encodeURIComponent(tid)}`,{method:'PATCH',body:JSON.stringify(patch)});
      if (Object.hasOwn(patch,'title')) {applyUpdatedThreadTitle(result.thread);return true;}
      const row=state.threads.find(item=>item.id===tid);
      if(row) Object.assign(row,result.thread);
      renderThreads();
      if(state.activeThreadId===tid && state.activeThread){Object.assign(state.activeThread,result.thread);syncControlsUI();}
      return true;
    } catch(err){showToast(err.message);return false;}
  }

  function openRenameSheet(thread){
    if(!thread) return showToast('请在已有云端会话中使用 /rename');
    openSheet('重命名会话','<form id="renameForm" class="title-rename-form"><input class="clean-input" id="renameTitle" required maxlength="180" aria-label="会话标题"><div class="title-actions"><button type="button" class="soft-btn" id="renameAiSuggestBtn">AI 生成标题</button><button type="submit" class="solid-btn">保存</button></div></form>');
    const form=$('renameForm'), input=$('renameTitle');
    const suggest=$('renameAiSuggestBtn'), save=form.querySelector('[type="submit"]');
    input.value=thread.title; input.focus(); input.select();
    suggest.onclick=async ()=>{
      if (pendingTitleRequests.has(thread.id)) return;
      input.readOnly=true; save.disabled=true;
      try {
        const updated=await regenerateThreadTitle(thread.id,suggest);
        if(updated) input.value=updated.title;
      } finally {input.readOnly=false; save.disabled=false;}
    };
    form.onsubmit=async event=>{
      event.preventDefault();
      if(save.disabled || pendingTitleRequests.has(thread.id)) return;
      const title=input.value.trim();
      if(!title) return;
      save.disabled=suggest.disabled=true;
      try {if(await updateThreadMeta(thread.id,{title}) && $('renameForm')===form) closeSheet();}
      finally {save.disabled=suggest.disabled=false;}
    };
  }

  // 本机版本的命令参考快照，不包含用户技能；安装包条目也可能受账号、平台和功能开关限制。
  const slashCatalog = {
    "kimi": [
        "Kimi Code CLI 2.10.0",
        "yolo auto permission settings plan swarm tower model secondary-model effort provider btw help find new sessions worktree tasks mcp plugins add-dir lab reload reload-tui compact goal init fork title usage status workspace feedback undo editor theme logout login export-md export-debug-zip import-sessions copy web desktop remote-control exit version yes config providers thinking task experiments experimental clear rename disconnect export install-desktop rc quit q h ?"
    ],
    "codex": [
        "Codex CLI 0.128.0",
        "model fast approvals permissions keymap experimental autoreview memories skills review rename new resume fork init compact plan goal collab agent side copy diff mention status debug-config title statusline theme mcp apps plugins logout quit exit feedback ps stop clean clear personality realtime settings subagents"
    ],
    "claude": [
        "Claude Code 2.1.333",
        "access add-dir advisor agents artifacts auto-mode-setup autocompact autofix-pr background branch brief btw bug cd clear cloud-plugins color compact config context copy daemon design-consent design-login design-revoke desktop diff effort exit export extra-usage fast feedback focus fork goal help hooks ide import init insights install install-github-app install-slack-app list-agents login logout mcp memory mobile model output-style passes pause-memory permissions plan plugin powerup privacy-settings pro-trial-expired project rate-limit-options recap reload-plugins reload-skills remote-control remote-env rename restart resume scroll-speed session setup-bedrock setup-vertex skill-doctor skills status stop subtask tasks team-onboarding teleport terminal-setup theme tui ultraplan ultrareview upgrade usage usage-credits use-case version voice web-setup wellbeing workflows"
    ],
    "droid": [
        "Factory Droid 1.24.0",
        "account agent-effectiveness-report answer archive automations billing btw bug cd clear commands compact compress connectors context copy cost create-skill cwd diagnostics droids exit fast favorite fork handoff help hooks ide install-slack-app language limits link-work login logout loop mcp missions model new pin plugins quit readiness-fix readiness-report rename resume review rewind-conversation sessions settings settings-debug setup-incident-response share side skills stats status statusline terminal-setup themes tree tui vim workstreams"
    ],
    "workbuddy": [
        "WorkBuddy / CodeBuddy 2.188.0",
        "help clear new login logout doctor status add-dir agents multitask branch btw compact config context cost init mcp memory model model:lite model:reasoning agent-mode model:image-gen model:video-gen permissions plan goal upgrade bashes terminal-setup todos statusline security-review theme export feedback fork resume rewind sandbox stats ide plugin plugin-validate reload-plugins skills insights simplify code-review verify copy debug"
    ],
    "agy": [
        "Antigravity 1.5.20",
        "agents artifact btw changelog clear config context copy credits dictate diff effort exit feedback fork help hooks keybindings logout mcp model open permissions plugin projects rename resume rewind search skills statusline tasks thinking title usage"
    ],
    "pi": ["Pi Coding Agent", "login logout settings model new resume"],
    "openclaw": ["OpenClaw 嵌入式", "model config"],
    "muse": [
        "Muse 1.4.25-R9361.1",
        "clear compact copy effort exit export feedback login logout model new permissions plan quit resume skills usage"
    ]
};
  // 网页级斜杠命令（等待接力/提醒）：不发给上游 CLI，由 submitComposer 本地分发打开面板。
  const wrWebCommands = [
    { name: '/relay', source: 'web', execution: 'wr_relay', description: '跨会话零耗接力：等待其他会话结束后自动继续（支持多路汇合）', aliases: [] },
    { name: '/remind', source: 'web', execution: 'wr_remind', description: '长任务提醒设置；/remind on|off 切换当前会话跑完推我', aliases: [] },
  ];
  function slashDriver(){
    const id=state.selectedEngine;
    return id==='glm' ? 'claude' : id;
  }
  function nativeNames(){return (slashCatalog[slashDriver()]?.[1] || '').split(' ').filter(Boolean);}
  function lastSlashReply(){return state.messages.findLast(m=>m.role==='assistant' && m.content && m.status!=='streaming');}
  async function copySlashReply(){showToast(await copyTextSafe(lastSlashReply()?.content) ? '已复制最近一条回复' : '未能复制回复');}
  function safeMarkdownFilename(title) {
    let name=String(title||'').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g,' ')
      .replace(/\s+/g,' ').replace(/^[. ]+|[. ]+$/g,'').slice(0,80).replace(/[. ]+$/g,'');
    if(!name) return 'CrewDeck-.md';
    // Windows 保留名即使带扩展名也不能作为文件名。
    if(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name='CrewDeck-'+name;
    return name+'.md';
  }
  async function exportSlashChat(){
    const tid=state.activeThreadId, epoch=navigation;
    const data=await apiFetch(`/api/threads/${encodeURIComponent(tid)}?peek=1`);
    if(navigation!==epoch) return;
    const rawTitle=data.thread?.title || state.activeThread?.title || '未命名会话';
    const title=String(rawTitle).replace(/\s*\r?\n\s*/g,' ').trim() || '未命名会话';
    const body=(data.messages||[]).filter(m=>['assistant','user'].includes(m.role)).map(m=>`## ${m.role==='user'?'用户':'助手'}\n\n${m.content||''}`).join('\n\n');
    const text='# '+title+'\n\n'+body;
    const url=URL.createObjectURL(new Blob([text],{type:'text/markdown;charset=utf-8'}));
    const link=document.createElement('a');link.href=url;link.download=safeMarkdownFilename(title);
    document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
    showToast('已导出对话 Markdown');
  }
  const workspaceApi=(path,dir)=>path+'?workspace_dir='+encodeURIComponent(dir||'');
  const postWorkbench=(path,data)=>apiFetch(path,{method:'POST',body:JSON.stringify(data)});
  function learnFromTurn(index){
    const input=$('promptInput');if(!input || !savedCloud()) return;
    const source=Number.isInteger(index)?`第 ${index+1} 条消息`:'刚才的讨论';
    input.value=`请从${source}提炼已确认的约束、适用范围和验证方法，去重后更新本目录 AGENTS.local.md；如需修改 AGENTS.md，请先列出改动并等我确认。`;
    storeDraft();syncComposerActions();input.focus?.();
  }
  // 弹窗结构样式自注入（幂等）：分层规则头部/底栏与 Worktree 说明卡/前缀胶囊。
  // app.css 属禁改范围，故沿用 89_composer_enhancements.js 的 injectStyle 模式在 JS 侧补样式；
  // 颜色全部走站点 CSS 变量并带兜底值适配明暗主题，过渡只含颜色属性并尊重 prefers-reduced-motion。
  function ensureComposerCmdStyles(){
    if(typeof document==='undefined') return;
    const STYLE_ID='tailai-composer-commands-style';
    let el=document.getElementById(STYLE_ID);
    if(el) return;
    el=document.createElement('style');
    el.id=STYLE_ID;
    el.textContent=[
      // —— 分层规则编辑器：头部工具条（左路径胶囊 + 右操作组）与底栏（左 meta + 右主按钮） ——
      '.wb-editor-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:2px 0 8px}',
      '.wb-path-pill{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:3px 10px;border:1px solid var(--border,var(--line,#d8dde6));border-radius:999px;background:var(--surface,#fff);color:var(--ink-3,#6b7280);font-size:12px}',
      '.wb-path-pill svg{flex:none;opacity:.75;color:var(--accent,#4c7dff)}',
      '.wb-path-pill code{font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.wb-head-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.wb-lock-hint{font-size:11px;color:var(--accent,#4c7dff);opacity:.85}',
      '.wb-editor-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px}',
      '.wb-foot-meta{font-size:11px;color:var(--ink-3,#6b7280);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // —— Worktree 弹窗：说明卡 + 内嵌前缀标识的输入容器 + 前缀快捷胶囊 ——
      '.wt-intro-card{display:flex;align-items:flex-start;gap:9px;padding:9px 12px;margin:0 0 4px;border:1px solid var(--border,var(--line,#d8dde6));border-radius:10px;background:var(--surface,#fff);color:var(--ink-2,#4a5060)}',
      '.wt-intro-card svg{flex:none;margin-top:1px;color:var(--accent,#4c7dff);opacity:.8}',
      '.wt-intro-card p{margin:0;font-size:12px;line-height:1.55}',
      '.wt-input-wrap{position:relative;display:block;margin-top:2px}',
      '.wt-input-wrap .clean-input{padding-left:54px}',
      '.wt-input-prefix{position:absolute;left:12px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;font-size:11px;color:var(--ink-3,#6b7280);pointer-events:none}',
      '.wt-input-prefix::after{content:"";width:1px;height:14px;background:var(--border,var(--line,#d8dde6));margin-left:6px}',
      '.wt-prefix-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:2px}',
      '.wt-chip{font-size:11px;padding:3px 11px;border:1px solid var(--border,var(--line,#d8dde6));border-radius:999px;background:transparent;color:var(--ink-3,#6b7280);cursor:pointer;transition:border-color .15s ease,color .15s ease,background-color .15s ease}',
      '.wt-chip:hover{border-color:var(--accent,#4c7dff);color:var(--accent,#4c7dff);background:var(--accent-soft,rgba(76,125,255,.08))}',
      // 无障碍：偏好减少动效时关闭胶囊过渡
      '@media (prefers-reduced-motion:reduce){.wt-chip,.wb-path-pill{transition:none!important}}'
    ].join('\n');
    document.head.appendChild(el);
  }
  // 24 小时制本地时间格式：YYYY-MM-DD HH:mm:ss（补零，绝无 AM/PM 英文时段）
  function formatDateTime24(ms){
    const d=new Date(ms), p=n=>String(n).padStart(2,'0');
    return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
  }
  // 分层规则编辑器的路径胶囊微图标（单色线性文件图标）
  const RULES_PATH_ICON='<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5Z"/><path d="M14 3v5h5"/></svg>';
  async function openRulesSheet(initialTab='workspace'){
    ensureComposerCmdStyles();
    if(state.activePcSessionId) return showToast('请选择云端工作区');
    const dir=state.workspaceDir;
    openSheet('分层规则','<section id="rulesPane">正在读取规则…</section>',true);
    const pane=$('rulesPane');if(!pane) return;
    let bundle, tab=initialTab, armedKey='', armedTimer=null;
    const clearArm=()=>{armedKey='';clearTimeout(armedTimer);};
    const draw=()=>{
      clearArm();
      const ws=bundle.workspace, global=tab==='global', local=!global && ws.mode!=='dedicated';
      // 规则锁兼容新字段 rule_locked 与旧字段 is_protected_thesis。
      const locked=Boolean(ws.rule_locked ?? ws.is_protected_thesis);
      const doc=global?bundle.global_rules:ws, content=local?ws.local_supplement:doc.content;
      const stamp=local?ws.local_supplement_updated_at:doc.updated_at;
      const lockTools=global?'':
        `<button type="button" class="soft-btn is-sm" data-rule-lock-toggle aria-pressed="${locked}">${locked?'已锁定独立规则':'锁定独立规则'}</button>${locked?'<span class="wb-lock-hint">不受全局规则覆盖</span>':''}`;
      const convertTools=global?'':local?'<button type="button" class="soft-btn is-sm" data-convert="dedicated">转为独立 AGENTS.md</button>':locked?'':'<button type="button" class="soft-btn is-sm" data-convert="inherit_global">恢复继承全局规则</button>';
      pane.innerHTML=`<div class="seg-tabs is-two"><button type="button" class="seg-tab ${global?'':'is-active'}" data-scope="workspace">当前工作区规则</button><button type="button" class="seg-tab ${global?'is-active':''}" data-scope="global">全局总规则</button></div>
        <p class="quota-note">${global?'修改将同步作用于 Gemini / Codex / Claude / GLM / Kimi（含 .kimi-code/AGENTS.md）/ WorkBuddy 及所有继承目录，保存自动留存历史备份。':ws.mode==='inherited'?'当前目录继承全局 AGENTS.md 真源；以下仅编辑本目录附加补充规则。':local?'本目录尚无主规则，可先添加补充规则。':'当前目录使用独立 AGENTS.md。'}</p>
        <div class="wb-editor-head"><span class="wb-path-pill">${RULES_PATH_ICON}<code class="mono">${escapeHtml(local?ws.local_supplement_path:doc.path)}</code></span><span class="wb-head-actions">${lockTools}${convertTools}</span></div>
        <textarea class="wb-editor clean-input" maxlength="128000" aria-label="规则正文"></textarea>
        <div class="wb-editor-foot"><output class="wb-foot-meta"></output><button type="button" class="solid-btn" data-save>保存规则</button></div>`;
      const editor=pane.querySelector('textarea'), status=pane.querySelector('output');editor.value=content||'';
      const report=()=>{status.textContent=`${editor.value.length} 字符 · ${stamp?'更新于 '+formatDateTime24(stamp*1000):'尚未修改'}${bundle.backup_path?' · 备份：'+bundle.backup_path.split('/').pop():''}`;};report();editor.oninput=report;
      pane.onclick=async event=>{
        const button=event.target.closest('button');if(!button || pane.dataset.busy) return;
        if(button.dataset.scope){
          if(button.dataset.scope===tab) return;
          if(editor.value!==content && armedKey!=='scope:'+button.dataset.scope){
            armedKey='scope:'+button.dataset.scope;clearTimeout(armedTimer);armedTimer=setTimeout(clearArm,4000);
            showToast('有未保存修改，再次点击标签将放弃修改并切换');return;
          }
          clearArm();tab=button.dataset.scope;draw();return;
        }
        // 锁定/解除锁定独立规则：直接提交，成功后用返回的 bundle 重绘面板。
        if(button.hasAttribute('data-rule-lock-toggle')){
          clearArm();pane.dataset.busy='1';button.disabled=true;editor.readOnly=true;
          try{bundle=await postWorkbench('/api/workspaces/rule-lock',{workspace_dir:dir,locked:!locked});draw();showToast(locked?'已解除独立规则锁定':'已锁定独立规则');}
          catch(error){showToast(error.message);}finally{delete pane.dataset.busy;button.disabled=false;editor.readOnly=false;}
          return;
        }
        const convert=button.dataset.convert;
        if(convert && armedKey!=='convert:'+convert){
          armedKey='convert:'+convert;clearTimeout(armedTimer);armedTimer=setTimeout(clearArm,4000);
          showToast(convert==='dedicated'?'再次点击确认：复制全局规则为本目录独立文件':'再次点击确认：恢复继承全局规则（当前文件将自动备份）');return;
        }
        clearArm();
        pane.dataset.busy='1';button.disabled=true;editor.readOnly=true;
        try{bundle=await postWorkbench('/api/rules',{scope:tab,workspace_dir:dir,workspace_mode:convert||(local?'supplement':'dedicated'),content:convert==='dedicated'?bundle.global_rules.content:editor.value});draw();showToast('规则已保存');}
        catch(error){showToast(error.message);}finally{delete pane.dataset.busy;button.disabled=false;editor.readOnly=false;}
      };
    };
    try{bundle=await apiFetch(workspaceApi('/api/rules',dir));draw();}catch(error){pane.textContent=error.message;}
  }
  const diffResults=new Map(),diffRequests=new Map();
  let diffTimer;
  function scheduleDiff(force=false){
    clearTimeout(diffTimer);
    if(!state.uiPrefs.drawer_open)return;
    const badge=$('drawerDiff'),dir=state.workspaceDir;if(!badge)return;
    const btn=badge.closest?.('button');
    const paint=result=>{if(!state.uiPrefs.drawer_open||state.activePcSessionId||state.workspaceDir!==dir)return;
      if(btn)btn.disabled=!result.is_git;badge.classList?.toggle('is-changed',Boolean(result.summary.changed));badge.textContent=result.is_git?String(result.summary.changed):'非 Git';};
    const cached=diffResults.get(dir);
    if(dir&&!state.activePcSessionId&&!force&&cached&&Date.now()-cached.time<15000){paint(cached.result);return;}
    if(btn)btn.disabled=true;badge.textContent='—';badge.classList?.remove?.('is-changed');
    if(!dir||state.activePcSessionId)return;
    diffTimer=setTimeout(()=>{
      if(!state.uiPrefs.drawer_open)return;
      if(!diffRequests.has(dir))diffRequests.set(dir,apiFetch(workspaceApi('/api/workspaces/git-diff',dir),{silent:true}).then(result=>{
        diffResults.set(dir,{result,time:Date.now()});paint(result);refreshOverview();
      }).catch(()=>{}).finally(()=>diffRequests.delete(dir)));
    },180);
  }
  function renderUnifiedDiff(text){return `<pre class="wb-diff">${text.split('\n').map(line=>`<code class="${line.startsWith('@@')?'wb-hunk':line.startsWith('+')?'wb-add':line.startsWith('-')?'wb-del':''}">${escapeHtml(line)||' '}</code>`).join('')}</pre>`;}
  // 跟踪文件带 Git 头，未跟踪文件只有统一差异头；块内的加减号始终是正文。
  function diffPath(raw){
    let path=(raw||'').split('\t')[0];
    if(path.startsWith('"')){
      try{path=JSON.parse(path.replace(/(?:\\[0-7]{3})+/g,oct=>decodeURIComponent(oct.replace(/\\([0-7]{3})/g,(_,n)=>'%'+parseInt(n,8).toString(16).padStart(2,'0')))));}catch{}
    }
    return path==='/dev/null'?'':path.replace(/^[ab]\//,'');
  }
  function parseDiffSections(diffText,files=[],targetFile=''){
    if(!diffText)return [];
    const lines=diffText.replace(/\n$/,'').split('\n'), sections=new Map();
    let current=null,oldLeft=0,newLeft=0,gitHeader=false;
    const start=path=>{
      path=path||targetFile||(files.length===1&&files[0].path)||'当前差异';
      if(!sections.has(path))sections.set(path,{path,lines:[],add:0,del:0});
      current=sections.get(path);oldLeft=newLeft=0;
    };
    for(let index=0;index<lines.length;index++){
      const line=lines[index];
      if(line.startsWith('diff --git ')){
        const match=line.match(/^diff --git (?:"(?:\\.|[^"\\])*"|.*?) ("b\/.*"|b\/.*)$/);
        start(diffPath(match?.[1]));gitHeader=true;
      }else if(!oldLeft&&!newLeft&&line.startsWith('--- ')&&lines[index+1]?.startsWith('+++ ')){
        const path=diffPath(lines[index+1].slice(4))||diffPath(line.slice(4));
        if(!gitHeader||current.path!==path)start(path);
        current.lines.push(line,lines[++index]);gitHeader=false;continue;
      }else{
        if(!current)start('');
        const hunk=line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
        if(hunk){oldLeft=Number(hunk[1]??1);newLeft=Number(hunk[2]??1);gitHeader=false;}
        else if(line.startsWith('+')){current.add++;newLeft=Math.max(0,newLeft-1);}
        else if(line.startsWith('-')){current.del++;oldLeft=Math.max(0,oldLeft-1);}
        else if(line.startsWith(' ')){oldLeft=Math.max(0,oldLeft-1);newLeft=Math.max(0,newLeft-1);}
      }
      current.lines.push(line);
    }
    return [...sections.values()];
  }
  function diffTree(files){
    const group=()=>({dirs:new Map(),rows:[]}),root=group();
    for(const file of files){
      let parent=root;const parts=file.path.split('/'),name=parts.pop();
      for(const dir of parts){if(!parent.dirs.has(dir))parent.dirs.set(dir,group());parent=parent.dirs.get(dir);}
      parent.rows.push(`<button type="button" class="diff-tree-btn" data-review="${escapeHtml(file.path)}"><span class="diff-st mono">${escapeHtml((file.status||'').trim()||'M')}</span><span class="diff-tree-name mono">${escapeHtml(name)}</span><span class="diff-stat mono"><i class="is-add">+${file.add}</i> / <i class="is-del">-${file.del}</i></span></button>`);
    }
    const render=(name,node)=>`<details open data-diff-dir><summary>${escapeHtml(name)}</summary>${node.rows.join('')}${[...node.dirs].map(([dir,child])=>render(dir,child)).join('')}</details>`;
    return render('根目录',root);
  }
  function renderDiffView(result,{targetFile=''}={}){
    const files=result.files||[], sections=parseDiffSections(result.diff,files,targetFile), partial=Boolean(targetFile||result.truncated);
    const stats=new Map(files.map(file=>[file.path,{...file,add:Number(file.insertions)||0,del:Number(file.deletions)||0}]));
    for(const part of sections){
      const file=stats.get(part.path)||{path:part.path};
      file.add=partial?(file.insertions??part.add):part.add;file.del=partial?(file.deletions??part.del):part.del;stats.set(part.path,file);
    }
    const rows=[...stats.values()],sum=key=>rows.reduce((total,file)=>total+file[key],0),summary=partial?result.summary||{}:{};
    const large=stats.size>3||sections.reduce((total,part)=>total+part.lines.length,0)>240;
    const cards=sections.map((part,index)=>{
      const {add,del}=stats.get(part.path),open=targetFile||!large||(index<3&&part.lines.length<=80);
      return `<details class="diff-file-card" data-diff-file="${escapeHtml(part.path)}" ${open?'open':''}><summary>${escapeHtml(part.path)} · +${add} / -${del} · ${add+del} 行改动</summary>${renderUnifiedDiff(part.lines.join('\n'))}</details>`;
    }).join('');
    return `<div class="wb-tools"><strong>${escapeHtml(result.branch)}</strong><code class="mono">${escapeHtml(result.repo_root)}</code><b>修改 ${summary.changed??stats.size} 个文件 · +${summary.insertions??sum('add')} / -${summary.deletions??sum('del')}</b><button type="button" class="soft-btn is-sm is-accent" data-worktree>新建 Worktree</button><button type="button" class="soft-btn is-sm" data-diff-open="1">全部展开</button><button type="button" class="soft-btn is-sm" data-diff-open="0">全部折叠</button></div><div class="diff-filter-row"><input type="search" class="clean-input diff-filter-inp" data-diff-filter aria-label="按路径筛选" placeholder="按路径筛选…"><button type="button" class="soft-btn is-sm" data-review="">全部改动</button></div><nav class="diff-tree">${diffTree(rows)}</nav>${cards||'暂无文本差异'}${result.truncated?'<p class="quota-note">差异已截断，可按文件查看。</p>':''}`;
  }
  function filterDiffView(pane,value){
    const term=value.trim().toLowerCase();
    for(const row of pane.querySelectorAll('.diff-tree [data-review],[data-diff-file]'))row.hidden=!(row.dataset.review??row.dataset.diffFile).toLowerCase().includes(term);
    for(const dir of pane.querySelectorAll('[data-diff-dir]'))dir.hidden=!dir.querySelector('[data-review]:not([hidden])');
  }
  // ---- PURE-HELPERS-BEGIN ----
  // 纯函数：构造 git-diff 请求 URL。workspace_dir 恒带；有云端会话就带 thread_id；仅本轮模式追加 only_turn=1。
  function buildDiffSheetUrl(dir, opts){
    const o=opts||{};
    const params=['workspace_dir='+encodeURIComponent(dir||'')];
    if(o.threadId)params.push('thread_id='+encodeURIComponent(String(o.threadId)));
    if(o.onlyTurn)params.push('only_turn=1');
    if(o.targetFile)params.push('file='+encodeURIComponent(o.targetFile));
    return '/api/workspaces/git-diff?'+params.join('&');
  }
  // 纯函数：归一化 Send & Next 模式。仅 enter / ctrl_enter / off 有效，空值或非法值一律回退默认 enter。
  function normalizeSendNextMode(raw){
    return raw==='enter'||raw==='ctrl_enter'||raw==='off'?raw:'enter';
  }
  // 纯函数：Send & Next 判定。enter 模式下普通 Enter 与 Ctrl/Cmd+Enter 均可触发；ctrl_enter 模式仅 Ctrl/Cmd+Enter。
  function sendNextJumpDecision(event, ctx){
    const c=ctx||{};
    const mode=normalizeSendNextMode(c.mode);
    if(mode==='off') return false;
    if(!event || event.key!=='Enter' || event.shiftKey || event.altKey) return false;
    if(mode==='ctrl_enter' && !(event.metaKey || event.ctrlKey)) return false;
    if(c.isPcSession) return false;
    if(!c.hasDraft) return false;
    if(!c.threadId || !c.thread) return false;
    const thread=c.thread;
    return Boolean(thread.awaiting_input || thread.pending_question || thread.inbox_manual || thread.inbox_kind==='needs_confirm');
  }
  // ---- PURE-HELPERS-END ----
  // 「全部未提交 / 仅看本轮改动」筛选模式；模块级记忆，切换后重新拉取差异。
  let diffFilterMode='all';
  async function openDiffSheet(targetFile=''){
    if(typeof activateRightDockMode==='function')activateRightDockMode('files');
    const dir=state.workspaceDir;openSheet('Git 改动审查','<section id="diffPane">正在读取差异…</section>',true);
    const pane=$('diffPane');if(!pane)return;
    try{const result=await apiFetch(buildDiffSheetUrl(dir,{
        targetFile,
        threadId:state.activeThreadId && !state.activePcSessionId ? state.activeThreadId : '',
        onlyTurn:diffFilterMode==='turn',
      }));
      if(!result.is_git){pane.textContent='当前工作区不是 Git 仓库';return;}
      pane.innerHTML=renderDiffView(result,{targetFile});
      // 渲染 Git 差异后接入行内批注能力，按工作区目录隔离批注作用域。
      window.DiffAnnotations?.enhanceDiffPane?.(pane, { scopeKey: 'git:' + dir, dir });
      // 挂载「全部未提交 / 仅看本轮改动」切换条；切换后按新模式重新拉取差异。
      const turnCount=Number(result.turn_files_count)||0;
      window.DiffAnnotations?.mountTurnFilterBar?.(pane,{
        mode:diffFilterMode,
        turnFilesCount:turnCount,
        allFilesCount:(result.files||[]).length,
        hasTurnData:turnCount>0,
        onChange:mode=>{diffFilterMode=mode==='turn'?'turn':'all';openDiffSheet(targetFile);},
      });
      pane.oninput=event=>{if(event.target.matches('[data-diff-filter]'))filterDiffView(pane,event.target.value);};
      pane.onclick=event=>{
        const button=event.target.closest('button');if(!button)return;
        if(button.hasAttribute('data-worktree'))openWorktree();
        else if(button.hasAttribute('data-review'))openDiffSheet(button.dataset.review);
        else if(button.hasAttribute('data-diff-open'))for(const card of pane.querySelectorAll('[data-diff-file]'))card.open=button.dataset.diffOpen==='1';
      };
    }catch(error){pane.textContent=error.message;}
  }
  // Worktree 弹窗说明卡的单色线性分支图标
  const WORKTREE_INTRO_ICON='<svg viewBox="0 0 24 24" width="20" height="20" stroke="currentColor" fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M6 7.5v9M8.5 5h5a3 3 0 0 1 3 3v1.5M13.5 12H12a4 4 0 0 0-4 4v.5"/></svg>';
  function openWorktree(){
    ensureComposerCmdStyles();
    const dir=state.workspaceDir;
    openSheet('新建隔离分支对话 (Worktree)',`<form id="worktreeCreateForm" class="custom-form-box"><div class="wt-intro-card">${WORKTREE_INTRO_ICON}<p>在独立 Git Worktree 目录中新建分支会话，与当前工作区改动完全隔离，互不污染。</p></div><label class="field-label" for="worktreeLabelInp">分支简短标识（可选，留空自动命名）</label><div class="wt-input-wrap"><span class="wt-input-prefix mono" aria-hidden="true">分支</span><input id="worktreeLabelInp" class="clean-input mono" maxlength="48" placeholder="输入分支名称" autocomplete="off"></div><div class="wt-prefix-chips" role="group" aria-label="常用分支前缀"><button type="button" class="wt-chip mono" data-wt-prefix="feat-">feat-</button><button type="button" class="wt-chip mono" data-wt-prefix="fix-">fix-</button><button type="button" class="wt-chip mono" data-wt-prefix="chore-">chore-</button></div><div class="quota-actions"><button type="button" class="soft-btn" id="worktreeCancelBtn">取消</button><button type="submit" class="solid-btn" id="worktreeSubmitBtn">创建并进入对话</button></div></form>`);
    const form=$('worktreeCreateForm'), input=$('worktreeLabelInp'), cancel=$('worktreeCancelBtn'), submit=$('worktreeSubmitBtn');
    // 常用前缀微胶囊：点击把前缀填入输入框并聚焦；已输入的正文保留，仅替换旧前缀。
    for(const chip of (form?.querySelectorAll('[data-wt-prefix]')||[])){
      chip.onclick=()=>{
        if(!input) return;
        input.value=(chip.dataset.wtPrefix||'')+input.value.replace(/^(?:feat-|fix-|chore-)/,'');
        input.focus();
      };
    }
    input?.focus();
    if(cancel) cancel.onclick=()=>closeSheet();
    if(form) form.onsubmit=async event=>{
      event.preventDefault();
      if(submit) submit.disabled=true;
      try{
        const result=await postWorkbench('/api/workspaces/worktree',{workspace_dir:dir,label:(input?.value||'').trim()});
        state.workspaces=result.workspaces;closeSheet();await startFreshCanvas(result.worktree_path);
        showToast('已创建隔离 Worktree 分支');
      }catch(error){if(submit) submit.disabled=false;showToast(error.message);}
    };
  }
  // —— /relay 与 /remind 网页级命令实现：调用 window.TailAIWaitRelay 打开接力弹窗或提醒面板 ——
  // 收集当前编辑器已选配置，作为空白新对话创建接力时的 draftConfig；
  // 字段口径与后端 POST /api/relays 的 create_target 入参完全一致。
  function wrRelayDraftConfig(){
    return {
      workspace_dir: state.workspaceDir || '',
      engine: state.selectedEngine || '',
      model: state.selectedModel || '',
      reasoning_effort: state.selectedEffort || '',
      preferred_account_mode: state.selectedAccountMode || '',
      preferred_account: state.selectedAccountMode === 'fixed' ? (state.selectedAccount || '') : '',
      permission_mode: state.permissionMode || '',
      exit_mode: state.selectedExit || '',
    };
  }
  // 接力保存后的内存态同步：优先走 91 导出的 applySavedRelayToState 契约方法；
  // 模块暂未提供时本地兜底合并（upsert 新会话行并挂 waiting_relay），保证提交后侧栏徽标零延迟可见。
  function wrApplyRelaySavedMemory(savedRelay, newThread, explicitTargetId){
    const prevActiveId = state.activeThreadId != null ? String(state.activeThreadId) : '';
    const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
    let handled = false;
    if (relay && typeof relay.applySavedRelayToState === 'function') {
      try { relay.applySavedRelayToState(state, savedRelay, newThread, explicitTargetId); handled = true; }
      catch (_) { handled = false; }
    }
    if (!handled) {
      const targetId = String(explicitTargetId || savedRelay?.target_thread_id || newThread?.id || '');
      if (savedRelay && typeof savedRelay === 'object' && targetId) {
        const row = state.threads.find(item => String(item.id) === targetId) || null;
        if (row) row.waiting_relay = Object.assign({}, row.waiting_relay || {}, savedRelay);
        if (state.activeThread && String(state.activeThread.id) === targetId) {
          state.activeThread.waiting_relay = Object.assign({}, state.activeThread.waiting_relay || {}, savedRelay);
        }
      }
      if (newThread && newThread.id != null) {
        const nid = String(newThread.id);
        const index = state.threads.findIndex(item => String(item.id) === nid);
        if (index < 0) state.threads.unshift(newThread);
        else state.threads[index] = Object.assign({}, state.threads[index], newThread);
        if (state.activeThreadId === nid) state.activeThread = Object.assign({}, state.activeThread || {}, newThread);
      }
    }
    // 原地编辑当前活跃会话时，先同步目标偏好与底栏；新建不同会话时才切过去。
    const currentUpdated = Boolean(newThread && newThread.id != null && prevActiveId && String(newThread.id) === prevActiveId);
    if (currentUpdated) {
      const hooks = buildWaitRelayHooks();
      if (hooks && typeof hooks.onTargetThreadUpdated === 'function') hooks.onTargetThreadUpdated(newThread);
    }
    // 返回了新建下游会话（from_upstream 或空白新对话 create_target）时立即切入。
    if (newThread && newThread.id != null && !currentUpdated) void selectThread(newThread.id, true);
    renderThreads();
    syncControlsUI();
  }
  // 提醒开关切换后的内存态同步：优先走 91 导出的 applyReminderToState 契约方法；
  // 缺失时本地兜底写入 push_when_done 开关，随后刷新侧栏徽标与状态条。
  function wrApplyReminderMemory(threadId, pushWhenDone){
    const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
    const tid = String(threadId == null ? '' : threadId);
    const pushOn = pushWhenDone === true;
    let handled = false;
    if (relay && typeof relay.applyReminderToState === 'function') {
      try { relay.applyReminderToState(state, tid, pushOn); handled = true; }
      catch (_) { handled = false; }
    }
    if (!handled && tid) {
      for (const row of [state.threads.find(item => String(item.id) === tid),
        state.activeThread && String(state.activeThread.id) === tid ? state.activeThread : null]) {
        if (!row) continue;
        row.push_when_done = pushOn;
        if (row.reminder && typeof row.reminder === 'object') row.reminder.push_when_done = pushOn;
      }
    }
    renderThreads();
    syncControlsUI();
  }
  // /relay：已有空闲云端会话时为其配置接力（for_target）；运行/压缩中时按「完成后接力到新会话」打开（from_upstream）；
  // 空白新对话（无 activeThread 或 id 为空）以目标视角打开，附带 draftConfig 与 create_target 标记，由后端新建目标会话。
  function openWaitRelaySlash(){
    const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
    if (!relay || typeof relay.openRelayModal !== 'function') return showToast('接力模块尚未加载，请稍后重试');
    if (state.activePcSessionId) return showToast('接力仅支持云端会话');
    const thread = (state.activeThread && state.activeThread.id) ? state.activeThread
      : (state.threads.find(t => t.id === state.activeThreadId) || null);
    if (thread && (thread.running || thread.compacting)) {
      relay.openRelayModal({ mode: 'from_upstream', upstreamThread: thread, threads: state.threads, apiFetch, showToast, hooks: buildWaitRelayHooks(),
        onSaved: (savedRelay, newThread) => {
          // 立即合并内存态；waiting_relay 必须挂下游目标行，explicitTargetId 传空串，
          // 由 savedRelay.target_thread_id 解析目标，绝不能传上游 thread.id 以免徽标挂错且无法清理。
          wrApplyRelaySavedMemory(savedRelay, newThread, '');
        } });
    } else {
      const opts = { mode: 'for_target', targetThread: thread, threads: state.threads, apiFetch, showToast, hooks: buildWaitRelayHooks(),
        onSaved: (savedRelay, newThread) => {
          wrApplyRelaySavedMemory(savedRelay, newThread, thread ? thread.id : '');
        } };
      if (!thread) { opts.draftConfig = wrRelayDraftConfig(); opts.create_target = true; opts.createTarget = true; }
      relay.openRelayModal(opts);
    }
  }
  // /remind：on|off 切换当前云端会话「跑完推我」（切换后立即同步内存态并刷新侧栏与状态条）；
  // 无参数直接打开全局提醒设置弹窗（长任务默认 30 分钟）。
  function openWaitRemindSlash(args){
    const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
    if (!relay || typeof relay.openReminderSettingsModal !== 'function') return showToast('提醒模块尚未加载，请稍后重试');
    const arg = String(args || '').trim().toLowerCase();
    if (arg !== 'on' && arg !== 'off') return void relay.openReminderSettingsModal({ apiFetch, showToast });
    if (state.activePcSessionId || !state.activeThreadId) return showToast('请先打开一个云端会话再切换推送');
    if (typeof relay.togglePushWhenDone !== 'function') return showToast('提醒模块尚未加载，请稍后重试');
    const thread = (state.activeThread && state.activeThread.id) ? state.activeThread
      : (state.threads.find(t => t.id === state.activeThreadId) || null);
    const pushOn = Boolean(thread && (thread.push_when_done === true || thread?.reminder?.push_when_done === true));
    if ((arg === 'on') === pushOn) return showToast(arg === 'on' ? '当前会话已开启「跑完推我」' : '当前会话未开启「跑完推我」');
    void relay.togglePushWhenDone(state.activeThreadId, pushOn, { apiFetch, showToast,
      // 切换受理后立即合并内存态（优走 91 契约方法），侧栏铃铛徽标零延迟刷新。
      onChanged: (finalVal, tid) => { wrApplyReminderMemory(tid, finalVal === true); },
      onRefresh: () => { renderThreads(); syncControlsUI(); } });
  }
  const savedCloud=()=>Boolean(state.activeThreadId && !state.activePcSessionId);
  // 与后端一致的官方上游目录；动态发现不可用时才使用本地回退，不混入网页动作或终端占位项。
  const upstreamFallback = {
    agy: [
      ['goal', '持续执行，直到指定目标完全达成。'],
      ['compact', '立即压缩当前会话（总结历史内容以释放上下文窗口）。', 'native_compact'],
      ['schedule', '按周期计划或一次性定时执行指令。'],
      ['browser', '调用浏览器智能体处理网页任务。'],
      ['plan', '执行任务前先制定详细计划。'],
      ['grill-me', '通过交互式问答对齐方案细节。'],
      ['teamwork', '调用多智能体协作团队自主完成大型项目。'],
      ['learn', '总结近期经验或修正项，沉淀为可复用的技能或规则。'],
      ['boost', '调用 Boost 多智能体编排器深度处理复杂任务。'],
      ['agy-customizations', '加载 Antigravity 定制系统参考指南（规则、技能、插件、Hooks 与 MCP）。', 'native_passthrough', 'skill'],
      ['antigravity-guide', '查询 Google Antigravity（CLI、桌面端、IDE 与 SDK）官方使用与配置指南。', 'native_passthrough', 'skill'],
      ['run-workflow', '编写并运行编排多智能体并行与流水线任务的 Python 工作流脚本。', 'native_passthrough', 'skill'],
      ['swarm', '启动多智能体集群在共享消息板上并行协作与交叉核验。']
    ],
    codex: [
      ['init', '初始化工作区 AGENTS.md 协作规则说明。'],
      ['review', '调用上游代码审查器检查当前工作区改动。', 'native_rpc'],
      ['compact', '立即压缩当前会话（总结历史内容以释放上下文窗口）。', 'native_compact'],
      ['goal', '持续执行，直到指定目标完全达成。']
    ],
    claude: [
      ['init', '初始化项目 CLAUDE.md 协作引导文件。'],
      ['review', '审查当前分支或工作区的代码变更。'],
      ['compact', '立即压缩当前会话（总结历史内容以释放上下文窗口）。', 'native_compact'],
      ['goal', '持续执行，直到指定目标完全达成。']
    ],
    workbuddy: [
      ['init', '初始化当前项目协作配置。'],
      ['security-review', '审查当前工作区代码的安全隐患。'],
      ['compact', '立即压缩当前会话（总结历史内容以释放上下文窗口）。', 'native_compact'],
      ['goal', '持续执行，直到指定目标完全达成。']
    ],
    kimi: [
      ['yolo', '按需询问：常规编辑与命令自动执行，风险操作、提问与计划仍会确认。'],
      ['auto', '永不询问：全部自动执行，仅计划模式中的计划等待审核。'],
      ['permission', '选择权限模式。'],
      ['settings', '打开终端界面设置。'],
      ['plan', '切换计划模式。'],
      ['swarm', '切换集群模式，或以集群模式执行单个任务。'],
      ['tower', '查看 Tower 状态、切换 Tower 模式或指定基础分支启用。'],
      ['model', '切换大语言模型。'],
      ['secondary-model', '配置子智能体使用的次要模型。'],
      ['effort', '切换思考强度。'],
      ['provider', '管理 AI 提供商（添加、删除或刷新）。'],
      ['btw', '向分叉的侧边智能体提问。'],
      ['help', '显示可用命令与快捷键。'],
      ['find', '搜索会话内容。'],
      ['new', '在当前环境开始新会话。'],
      ['clear', '开始新会话（new 的别名）。'],
      ['sessions', '浏览并恢复历史会话。'],
      ['worktree', '打开、创建或删除当前仓库的 worktree。'],
      ['tasks', '浏览后台任务与运行中的前台智能体。'],
      ['mcp', '显示 MCP 服务器状态。'],
      ['plugins', '管理插件。'],
      ['add-dir', '添加或列出额外工作区目录。'],
      ['lab', '打开实验室管理 Beta 与实验功能。'],
      ['reload', '重新加载会话并应用 config.toml 与 tui.toml 设置。'],
      ['reload-tui', '仅重新加载 tui.toml 界面设置。'],
      ['compact', '立即压缩当前会话（总结历史内容以释放上下文窗口）。', 'native_compact'],
      ['goal', '启动或管理自主目标。'],
      ['init', '分析代码库并生成 AGENTS.md。'],
      ['fork', '将当前会话分叉为副本且不切换过去。'],
      ['title', '设置或显示会话标题。'],
      ['usage', '显示会话 Token、上下文窗口与套餐配额。'],
      ['status', '显示当前会话与运行时状态。'],
      ['workspace', '切换个人或企业工作区。'],
      ['feedback', '发送反馈帮助改进 Kimi Code。'],
      ['undo', '撤回最近一次提问。'],
      ['editor', '设置 Ctrl-G 使用的外部编辑器。'],
      ['theme', '设置终端界面主题。'],
      ['logout', '退出已配置的提供商。'],
      ['login', '选择平台并完成认证。'],
      ['export-md', '将当前会话导出为 Markdown 文件。'],
      ['export-debug-zip', '将当前会话导出为调试 ZIP 压缩包。'],
      ['import-sessions', '导入近期 Claude Code 与 Codex 会话。'],
      ['copy', '复制最近一条助手消息。'],
      ['web', '启动新服务器并在 Web 界面打开当前会话。'],
      ['desktop', '在浏览器中打开 Kimi Code 桌面应用页面。'],
      ['remote-control', '通过 Kimi Remote Control 打开当前会话。'],
      ['exit', '退出应用。'],
      ['version', '显示版本信息。']
    ],
    droid: [
      ['review', '审查当前工作区的代码变更。'],
      ['compact', '立即压缩当前会话（总结历史内容以释放上下文窗口）。', 'native_compact']
    ],
    pi: [], deepseek: [], muse: [], openclaw: []
  };
  const slashCache=new Map(), slashRequests=new Map();
  const slashKey=()=>JSON.stringify([state.selectedEngine,state.workspaceDir]);
  let lastSlashKey=null;
  async function refreshSlashDirectory(force=false){
    if(!state.slashCaps?.discovery){lastSlashKey=null;return;}
    const key=slashKey();if(!force && lastSlashKey===key)return;
    lastSlashKey=key;
    const request=Symbol();slashRequests.set(key,request);
    try{
      const data=await apiFetch(`/api/slash-commands?engine=${encodeURIComponent(state.selectedEngine)}&workspace_dir=${encodeURIComponent(state.workspaceDir||'')}`,{silent:true});
      if(!Array.isArray(data.commands))throw Error('命令目录无效');
      if(slashRequests.get(key)===request)slashCache.set(key,data);
    }catch{if(slashRequests.get(key)===request)slashCache.delete(key);}
    finally{if(slashRequests.get(key)===request)slashRequests.delete(key);}
    if(key===slashKey() && document.activeElement===$('promptInput'))showSlashMenu(false);
  }
  function slashDirectory(){
    const driver=slashDriver(), live=state.slashCaps?.discovery && slashCache.get(slashKey());
    let rows;
    if(Array.isArray(live?.commands)){
      const isLegacyBackend=live.commands.some(r=>r && ['web','terminal'].includes(r.source));
      if(!isLegacyBackend){
        // 动态目录只展示官方上游原生命令与技能，并保持后端返回的原始顺序。
        rows=live.commands.filter(row=>row && ['native','skill'].includes(row.source)).map(row=>({...row,aliases:[...(row.aliases||[])]}));
      }else{
        // 双槽排空过渡期：旧实例仍返回网页/终端槽，按官方目录兜底并追加新发现的技能。
        rows=(upstreamFallback[driver]||[]).map(([name,description,execution='native_passthrough',source='native'])=>({
          name:'/'+name,source,execution,description,aliases:[]
        }));
        const names=new Set(rows.map(row=>row.name));
        rows.push(...live.commands.filter(row=>row && row.source==='skill' && !names.has(row.name)).map(row=>({...row,aliases:[...(row.aliases||[])]})));
      }
    }else{
      rows=(upstreamFallback[driver]||[]).map(([name,description,execution='native_passthrough',source='native'])=>({
        name:'/'+name,source,execution,description,aliases:[]
      }));
    }
    const compact=rows.find(row=>row.name==='/compact');
    if(compact && !compact.aliases.includes('/compress'))compact.aliases.push('/compress');
    // 追加 /relay 与 /remind 网页级命令：同名去重，避免与后端目录未来条目冲突。
    rows=[...rows,...wrWebCommands.filter(row=>!rows.some(item=>item.name===row.name))];
    return {rows,live:Array.isArray(live?.commands)?live:null,driver};
  }
  function slashReason(row){
    // 菜单与提交共用原生压缩校验；其他上游命令始终由官方 CLI 处理。
    if(row?.name!=='/compact' && row?.execution!=='native_compact')return '';
    const local=Boolean(state.activePcSessionId);
    if(local)return '需已保存云端会话';
    if(state.compactingThreads.has(state.activeThreadId)||state.activeThread?.compacting)return '本会话正在压缩上下文';
    if(isConversationRunning())return '当前回复完成后可用';
    if(!state.activeThreadId)return '请先发送消息';
    if(!state.slashCaps?.compact)return '后端未加载压缩接口';
    return '';
  }
  // 全局命令面板复用工作台动作，斜杠菜单只保留官方上游命令与技能。
  if(typeof window!=='undefined'){
    window.TailWorkbenchActions=Object.assign(window.TailWorkbenchActions||{},{
      openDiffSheet,openRulesSheet,openWorktree,openDotsSheet,openContextBreakdownSheet,showSlashUsage
    });
  }
  function showSlashHelp(){
    const {rows,driver,live}=slashDirectory();
    const label=live?.cli_label || slashCatalog[driver]?.[0] || driver;
    const items=rows.map(row=>`<li><strong>${escapeHtml([row.name,...row.aliases].join(' · '))}</strong>：${escapeHtml(row.description)}</li>`).join('');
    openSheet('官方上游命令与技能',`<p>${escapeHtml(label)} · 当前引擎的官方上游命令与技能</p><section class="quota-card"><ul>${items||'<li>暂无官方上游命令与技能</li>'}</ul></section>`);
  }
  let slashIndex = 0, slashItems = [];
  let slashRenderSig = '', slashQueryKey = null;
  let mentionKey='', mentionTimer, mentionVersion=0, harnessRequest, harnessRows;
  function mentionAt(input){
    if(!input || state.activePcSessionId) return null;
    const end=input.selectionStart??input.value.length;
    if((input.selectionEnd??end)!==end)return null;
    const text=input.value.slice(0,end);
    // 子代理提及允许冒号或横向空白作为分隔符；普通文件提及仍以空白结束。
    const sub=text.match(/(?:^|[\s（(，。；：、])(@sub(?:(?::[ \t]*|[ \t]+)([^\s@`]*))?)$/iu);
    if(sub)return {start:end-sub[1].length,end,query:sub[2]||'',subagent:true};
    const match=text.match(/(?:^|[\s（(，。；：、])@([^\s@`]*?)$/u);
    return match?{start:end-match[1].length-1,end,query:match[1]}:null;
  }
  function slashAt(input){
    if(!input)return null;
    const end=input.selectionStart??input.value.length;
    if((input.selectionEnd??end)!==end)return null;
    const text=input.value.slice(0,end);
    // 行首、空白、常见标点或中文后允许直接跟斜杠；路径与 URL 的斜杠前字符不在此列。
    const match=text.match(/(?:^|[\s（(\[【「『《{，。；：、！？,;\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])\/([^\s/]*)$/u);
    return match?{start:end-match[1].length-1,end,query:match[1]}:null;
  }
  function clearMention(){
    mentionKey='';mentionVersion++;
    if(mentionTimer!==undefined){clearTimeout(mentionTimer);mentionTimer=undefined;}
  }
  function setSuggestVisible(visible){
    for(const box of [$('composerSuggest'),$('slashMenu')]) if(box)box.hidden=!visible;
  }
  // 统一的单色线性图标，只用于斜杠命令，不改变 @ 提及的既有渲染结构。
  const slashIconPaths={
    goal:'<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 1.5M9 2h6M12 2v3M18.5 6.5l1.5-1.5"/>',
    compact:'<path d="M12 3v6M8.5 6.5 12 3l3.5 3.5M12 21v-6M8.5 17.5 12 21l3.5-3.5"/>',
    schedule:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    browser:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.2 3 14.8 0 18M12 3c-3 3.2-3 14.8 0 18"/>',
    plan:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16M9 9v11M13 13h4M13 16h4"/>',
    'grill-me':'<path d="M3 4h11a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H8l-5 3V4Z"/><path d="M17 9h1a3 3 0 0 1 3 3v5l-3-2h-6a3 3 0 0 1-3-3"/>',
    teamwork:'<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M10.5 7 7 15.5M13.5 7l3.5 8.5M7.5 18h9"/>',
    swarm:'<circle cx="12" cy="12" r="3"/><circle cx="5" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="m6.5 6.5 3 3M14.5 9.5l3-3M6.5 17.5l3-3M14.5 14.5l3 3"/>',
    learn:'<path d="M9 18h6M10 21h4M8.5 15.5a6 6 0 1 1 7 0c-.8.6-1.5 1.4-1.5 2.5h-4c0-1.1-.7-1.9-1.5-2.5Z"/>',
    boost:'<path d="m13 2-9 12h7l-1 8 10-13h-7l1-7Z"/>',
    review:'<path d="M12 3 4.5 6v5.5c0 4.5 3 7.7 7.5 9.5 4.5-1.8 7.5-5 7.5-9.5V6L12 3Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
    'security-review':'<path d="M12 3 4.5 6v5.5c0 4.5 3 7.7 7.5 9.5 4.5-1.8 7.5-5 7.5-9.5V6L12 3Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
    init:'<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5Z"/><path d="M14 3v5h5M12 11v6M9 14h6"/>',
    default:'<path d="m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4L12 3Z"/>'
  };
  function slashIcon(name){
    const key=name.replace(/^\//,'').toLowerCase();
    const paths=slashIconPaths[key]||slashIconPaths[key==='security-review'?key:'default'];
    return `<i class="slash-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" fill="none" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths}</svg></i>`;
  }
  function drawSuggestions(opts={}){
    const input=$('promptInput'), menu=$('slashMenu');if(!menu || !input)return;
    setSuggestVisible(Boolean(slashItems.length));
    // 内容签名只依赖候选列表与模式，不依赖选中下标，用于判断能否原地刷新。
    const listSig=JSON.stringify([mentionKey?'mention':'slash',slashItems.map(row=>[row[0],row[1],row[2],row[3]])]);
    const existing=menu.querySelectorAll?.('[data-slash]');
    if(existing && listSig===slashRenderSig && existing.length===slashItems.length){
      for(let index=0;index<existing.length;index++)existing[index].setAttribute?.('aria-selected',index===slashIndex?'true':'false');
      if(slashItems.length)input.setAttribute?.('aria-activedescendant',`slash-opt-${slashIndex}`);
      else input.removeAttribute?.('aria-activedescendant');
      return;
    }
    const prevScrollTop=typeof menu.scrollTop==='number'?menu.scrollTop:0;
    if(mentionKey){
      // @sub 与 @文件提及沿用原结构，确保选择器及补全行为完全兼容。
      menu.innerHTML=slashItems.map(([name,hint,,completion],index)=>`<button type="button" tabindex="-1" role="option" id="slash-opt-${index}" data-slash="${escapeHtml(name)}" aria-selected="${index===slashIndex}"><strong>${escapeHtml(name)}</strong><span>${escapeHtml(hint+(completion?' · '+completion:''))}</span></button>`).join('');
    }else{
      menu.innerHTML=slashItems.map(([name,hint],index)=>{
        const visibleName=name.replace(/^\//,'');
        return `<button type="button" tabindex="-1" role="option" id="slash-opt-${index}" data-slash="${escapeHtml(name)}" aria-selected="${index===slashIndex}">${slashIcon(name)}<strong>${escapeHtml(visibleName)}</strong><span title="${escapeHtml(hint)}">${escapeHtml(hint)}</span></button>`;
      }).join('');
      // 鼠标点击：网页级 /relay 与 /remind 直接弹窗（viaClick=true），其余命令仍只补全参数；
      // 阻止冒泡以兼容旧菜单监听器传入的 Enter 语义。
      for(const button of menu.querySelectorAll?.('[data-slash]')||[])button.onclick=event=>{event.stopPropagation();acceptSlash(button.dataset.slash,false,true);};
    }
    slashRenderSig=listSig;
    if(typeof menu.scrollTop==='number')menu.scrollTop=opts.preserveScroll?prevScrollTop:0;
    if(slashItems.length)input.setAttribute?.('aria-activedescendant',`slash-opt-${slashIndex}`);
    else input.removeAttribute?.('aria-activedescendant');
  }
  function showMentions(input,token){
    const value=input.value, key=JSON.stringify([state.workspaceDir,navigation,value,token.end]);if(key===mentionKey)return;
    clearMention();mentionKey=key;slashItems=[];slashIndex=0;slashQueryKey=null;
    const version=mentionVersion, dir=state.workspaceDir, epoch=navigation;
    const current=()=>version===mentionVersion && epoch===navigation && state.workspaceDir===dir && mentionAt(input)?.end===token.end && input.value===value;
    const query=token.query.toLowerCase();
    const agentChoices=rows=>rows.flatMap(row=>{
      if(!isNativeCli(row) || !row.installed || !row.logged_in)return [];
      const title=({codex:'Codex',claude:'Claude Code',agy:'Antigravity',droid:'Factory Droid'})[row.id]||row.name;
      if(![row.id,row.name,title,...(row.aliases||[])].join(' ').toLowerCase().includes(query))return [];
      const name='@sub:'+row.id;
      return [[name,'🤖 '+title+' Harness',name+' ']];
    });
    let agents=harnessRows?agentChoices(harnessRows):[], paths=[];
    const draw=()=>{if(current()){const selected=slashItems[slashIndex]?.[0];slashItems=[...agents,...paths];slashIndex=Math.max(0,slashItems.findIndex(row=>row[0]===selected));drawSuggestions(slashRenderSig?{preserveScroll:true}:undefined);}};
    draw();
    if(!harnessRows)requestHarnesses().then(rows=>{agents=agentChoices(rows);draw();});
    if(token.subagent)return;
    mentionTimer=setTimeout(async()=>{mentionTimer=undefined;
      try{const result=await apiFetch(workspaceApi('/api/workspaces/files',dir)+'&q='+encodeURIComponent(token.query)+'&limit=24',{silent:true});
        paths=(result.files||[]).map(file=>['@'+file.path,'工作区文件','`'+file.path+'`']);draw();}catch{/* 检索失败不影响已就绪的子代理。 */}
    },120);
  }
  function hideSlashMenu(){
    clearMention();slashItems=[];slashIndex=0;slashRenderSig='';slashQueryKey=null;setSuggestVisible(false);
    $('promptInput')?.removeAttribute?.('aria-activedescendant');
  }
  function showSlashMenu(reset=true){
    const input=$('promptInput');if(!input)return;
    const token=mentionAt(input);if(token)return showMentions(input,token);
    if(mentionKey)clearMention();
    // 按光标前的最后一个斜杠词识别命令，兼容文中补全且不把 URL、路径当命令。
    const slashToken=slashAt(input);if(!slashToken)return hideSlashMenu();
    const keyword=slashToken.query.toLowerCase(), query='/'+keyword;
    slashItems=slashDirectory().rows.flatMap(row=>{
      const score=name=>name.toLowerCase()===query?0:name.toLowerCase().startsWith(query)?1:name.toLowerCase().slice(1).includes(keyword)?2:3;
      const match=[row.name,...row.aliases].sort((left,right)=>score(left)-score(right))[0], rank=score(match);
      if(rank===3 && !row.description?.toLowerCase().includes(keyword))return [];
      return [[match,(match!==row.name?row.name+' · ':'')+row.description,null,row.source,null,rank]];
    }).sort((left,right)=>keyword?left[5]-right[5]:0);
    if(!slashItems.length) return hideSlashMenu();
    const nextQueryKey=JSON.stringify([state.selectedEngine,state.workspaceDir,slashToken.start,keyword]);
    const wasOpen=slashQueryKey!==null;
    const shouldReset=reset && (!wasOpen || slashQueryKey!==nextQueryKey);
    slashQueryKey=nextQueryKey;
    if(shouldReset) slashIndex=0;
    else if(slashIndex>=slashItems.length || slashIndex<0) slashIndex=0;
    drawSuggestions({preserveScroll:!shouldReset});
  }
  function acceptSlash(name,fromEnter=false,viaClick=false){
    const input=$('promptInput');if(!input)return;
    if(mentionKey){
      const token=mentionAt(input), choice=slashItems.find(row=>row[0]===name);
      if(!token || !choice || mentionKey!==JSON.stringify([state.workspaceDir,navigation,input.value,token.end]))return hideSlashMenu();
      const value=choice[2], caret=token.start+value.length;
      const reuseSpace=value.startsWith('@sub:') && input.value[token.end]===' ';
      input.value=input.value.slice(0,token.start)+value+input.value.slice(token.end+Number(reuseSpace));input.setSelectionRange?.(caret,caret);
      hideSlashMenu();storeDraft();syncComposerActions();input.focus?.();return;
    }
    const token=slashAt(input);if(!token)return hideSlashMenu();
    const canonicalName=name.startsWith('/')?name:'/'+name;
    const prefix=input.value.slice(0,token.start), suffix=input.value.slice(token.end);
    const standaloneSlash=!prefix.trim() && !suffix.trim() && !files.length && !state.quotes.length;
    const compactOnly=/^\/comp(?:act|ress)$/iu.test(canonicalName);
    if(fromEnter===true && compactOnly && standaloneSlash && savedCloud() && !isConversationRunning()){
      input.value=canonicalName;
      return submitComposer();
    }
    // 网页级 /relay 与 /remind：回车或点击菜单命中时直接关闭菜单、清掉行尾斜杠触发词并立即打开
    // 对应弹窗，不再要求二次回车；Tab 补全路径（fromEnter 与 viaClick 均为假）保持原补全行为。
    const wrRow=wrWebCommands.find(row=>row.name===canonicalName || (row.aliases||[]).includes(canonicalName));
    if(wrRow && (fromEnter===true || viaClick===true)){
      if(standaloneSlash){
        input.value=prefix;
        if(input.style) input.style.height='auto';
        hideSlashMenu();storeDraft();syncComposerActions();
        if(wrRow.execution==='wr_relay') openWaitRelaySlash();
        else openWaitRemindSlash('');
        return;
      }
    }
    const reuseSpace=suffix.startsWith(' ');
    input.value=prefix+canonicalName+' '+(reuseSpace?suffix.slice(1):suffix);
    const caret=prefix.length+canonicalName.length+1;
    input.setSelectionRange?.(caret,caret);
    storeDraft();hideSlashMenu();syncComposerActions();input.focus?.();
  }
  function slashKeys(event){
    if(event.key==='Escape' && mentionKey){event.preventDefault();event.stopPropagation?.();hideSlashMenu();return true;}
    if(!slashItems.length || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    if(!['ArrowUp','ArrowDown','Tab','Enter','Escape'].includes(event.key)) return false;
    event.preventDefault(); event.stopPropagation?.();
    if(event.key==='Escape') hideSlashMenu();
    else if(event.key==='Tab' || event.key==='Enter') acceptSlash(slashItems[slashIndex][0],event.key==='Enter');
    else {slashIndex=(slashIndex+slashItems.length+(event.key==='ArrowDown'?1:-1))%slashItems.length;drawSuggestions({preserveScroll:true});document.getElementById(`slash-opt-${slashIndex}`)?.scrollIntoView?.({block:'nearest'});}
    return true;
  }

  const compactRequests=new Set(), compactNotices=new Map();
  function setCompactState(tid,meta,thread){
    if(meta)state.compactingThreads.set(tid,meta);else state.compactingThreads.delete(tid);
    for(const item of [state.threads.find(row=>row.id===tid),tid===state.activeThreadId&&state.activeThread]){
      if(item)Object.assign(item,{compacting:!!meta,compacting_meta:meta,running:!!meta||!!thread?.running});
    }
    if(meta&&tid===state.activeThreadId&&visiblePage()){
      const clock=$('chatStream')?.querySelector('[data-compact-clock]');
      if(clock)clock.textContent=compactElapsed(meta);
    }
  }
  function syncCompactThread(thread){
    if(thread.compacting)setCompactState(thread.id,thread.compacting_meta||{engine:thread.last_engine,started_at:Date.now()/1000},thread);
    else if(!compactRequests.has(thread.id)&&state.compactingThreads.has(thread.id))setCompactState(thread.id,null,thread);
  }
  function mergeCompactResult(tid,result){
    // 压缩结果合并后同步清理内存与持久化详情缓存
    const p='/api/threads/'+encodeURIComponent(tid);
    (typeof evictDetailCache==='function'?evictDetailCache(p):detailCache.delete(p));
    if(tid!==state.activeThreadId)return;
    if(result.compaction_status!==undefined)state.compactionStatus=result.compaction_status;
    if(Array.isArray(result.compact_events))state.compactEvents=result.compact_events;
    else if(result.event&&!state.compactEvents.some(event=>event.id===result.event.id))state.compactEvents.push(result.event);
    // 压缩完成瞬间立刻刷新底栏与高占用提示条，避免提示条残留旧占用。
    if (typeof updateConversationMeters === 'function') updateConversationMeters();
    if(meterMenu?.kind==='context')drawMeter(meterMenu);
  }
  function compactNotice(tid,title,result){
    const key=result.started_at||result.event?.id;
    if(key&&compactNotices.get(tid)===key)return;
    if(key)compactNotices.set(tid,key);
    const active=tid===state.activeThreadId;
    const label=result.message||(result.mode==='native'?'工具原生压缩已完成':'上下文压缩已完成');
    showToast((active?'':`「${title||tid}」`)+label+(result.duration_ms!=null?` · ${fmtDuration(result.duration_ms)}`:''),active?4200:4800);
  }
  function handleCompactResult(thread,result){
    setCompactState(thread.id,null,thread);mergeCompactResult(thread.id,result);
    if(!compactRequests.has(thread.id))compactNotice(thread.id,thread.title,result);
  }
  async function compactFromComposer(instructions=''){
    const reason=slashReason({name:'/compact',execution:'native_compact'});if(reason)return showToast(reason);
    const tid=state.activeThreadId,title=state.activeThread?.title||tid,engine=state.selectedEngine;
    if(compactRequests.has(tid))return showToast('本会话正在压缩上下文');
    const startedMs=Date.now();
    compactRequests.add(tid);setCompactState(tid,{engine,started_at:startedMs/1000,phase:'正在准备压缩'});
    syncComposerActions();renderThreads();renderStream();scrollBottom(true);showToast(`正在压缩上下文（${agentName(engine)}）…`,3200);
    try {
      const result=await apiFetch(`/api/threads/${encodeURIComponent(tid)}/compact`,{method:'POST',body:JSON.stringify({engine,instructions,fallback_web:true})});
      if(tid===state.activeThreadId&&!('compact_events' in result)&&!('event' in result)&&!('compaction_status' in result)&&result.mode&&!['cancelled','error'].includes(result.mode)&&result.compacted!==false&&!(result.mode==='web_fallback'&&result.message?.includes('没有需要压缩'))){
        const now=Date.now();
        result.event={id:'local-'+now,after_msg_id:state.messages.at(-1)?.id||0,mode:result.mode,engine:result.engine||engine,message:result.message||'',summary:result.summary||'',reason:result.reason||'',duration_ms:result.duration_ms??(now-startedMs),created_at:now/1000};
      }
      mergeCompactResult(tid,result);compactNotice(tid,title,result);
    } catch(e){compactNotice(tid,title,{message:e.message});}
    // 压缩收尾时同步清理内存与持久化详情缓存
    finally{const p='/api/threads/'+encodeURIComponent(tid);(typeof evictDetailCache==='function'?evictDetailCache(p):detailCache.delete(p));compactRequests.delete(tid);if(state.compactingThreads.has(tid))setCompactState(tid,null);renderThreads();if(tid===state.activeThreadId){syncComposerActions();renderStream();}}
  }

  async function showSlashUsage(){
    const tid=state.activeThreadId, pc=state.activePcSessionId, engine=state.selectedEngine;
    openSheet('当前会话用量', '<div class="quota-card"><strong>会话 Token · 已结束轮次</strong><div id="slashTokens">读取中…</div></div><div class="quota-card"><strong>所选引擎账号额度</strong><div id="slashQuota">读取中…</div></div>');
    const tokens=$('slashTokens'), quota=$('slashQuota');
    async function readTokens(){
      if(pc || !tid){tokens.textContent=pc?'本机会话未提供实报统计':'0 Token · 尚无消息';return;}
      try {
        const u=await apiFetch(`/api/threads/${encodeURIComponent(tid)}/usage`);
        tokens.textContent=(!u.turns?'尚无已结束轮次':u.reported_turns?`实报合计 ${u.reported_tokens.toLocaleString()} Token`:'暂无实报 Token') + (u.turns>u.reported_turns?`；${u.turns-u.reported_turns} 轮无完整实报，未计入`: '');
      } catch(e){tokens.textContent='无法读取：'+e.message;}
    }
    async function readQuota(){
      try {
        // 只读缓存：优先复用现有用量快照；缺失时也只取 quotas_only 轻快照，绝不触发上游强刷。
        let q=(state.usageCache?.quotas||[]).find(item=>item.engine===engine);
        if(!q){
          const res=await apiFetch('/api/usage/summary?quotas_only=1',{silent:true});
          q=(res.quotas||[]).find(item=>item.engine===engine);
        }
        const parts=[];
        const intlFree=isWorkbuddyIntlFree(engine,q);
        if(intlFree && q?.quota_known===false && !(q?.windows||[]).length) parts.push('限额未知 / 待刷新');
        else if(q?.credits_total!=null && !intlFree) {
          const capTxt=q.credits_capacity?` / 总额 ${q.credits_capacity}`:'';
          const usedTxt=q.credits_used!=null?` · 已用 ${q.credits_used}`:'';
          const pctTxt=q.credits_used_pct!=null?` (${Number(q.credits_used_pct).toFixed(0)}%)`:'';
          parts.push(`剩余 ${q.credits_total} 积分${capTxt}${usedTxt}${pctTxt}`);
        }
        else if(q?.credits && !intlFree) parts.push(`余额 ${q.credits}`);
        for(const w of q?.windows||[]){
          const value=w.value_text || (Number.isFinite(w.used_pct)?`剩余 ${(100-w.used_pct).toFixed(1)}%`:'');
          if(value) parts.push(`${w.label}：${value}`);
        }
        if(!intlFree && Array.isArray(q?.credit_groups) && q.credit_groups.length){
          const winLabels=new Set((q.windows||[]).map(w=>String(w?.label||'').trim()));
          const missing=q.credit_groups.filter(g=>g&&(g.name||g.label)&&!winLabels.has(String(g.label||g.name||'').trim()));
          if(missing.length) parts.push(`积分分组：${missing.map(g=>`${g.label||g.name} 剩余 ${g.remain!=null?g.remain:'—'}`).join('、')}`);
        }
        if(!intlFree){
          const nearestMs=typeof nearestCreditExpiryMs==='function'?nearestCreditExpiryMs(q):null;
          if(nearestMs!=null&&typeof fmtCreditExpiry==='function') parts.push(`最近到期：${fmtCreditExpiry(nearestMs)}`);
          if(Array.isArray(q?.credit_expiries)&&q.credit_expiries.length){
            const batches=q.credit_expiries.filter(item=>{
              const ms=typeof quotaTimestamp==='function'?quotaTimestamp(item?.expires_at_iso):null;
              return ms!==null&&ms>Date.now()&&Number(item?.remain)>0;
            });
            if(batches.length){
              parts.push(`到期明细：${batches.map(item=>{
                const ms=quotaTimestamp(item.expires_at_iso);
                return `${item.package||item.group||'积分包'} ${Number(item.remain).toLocaleString('zh-CN',{maximumFractionDigits:2})} 积分（${fmtCreditExpiry(ms)}）`;
              }).join('；')}`);
            }
          }
        }
        quota.textContent=`${q?.name || engine} · ${parts.join('；') || '当前无法查询剩余额度'}`+(q?.stale && parts.length?'（上次查询结果）':'');
      } catch(e){quota.textContent='无法读取：'+e.message;}
    }
    await Promise.all([readTokens(),readQuota()]);
  }

  let composing=false;
  function enterSubmits(event){
    if(!isTouchLayout())return true;
    const ipad=/iPad/.test(navigator.userAgent)||(navigator.platform==='MacIntel' && navigator.maxTouchPoints>1);
    const soft=window.visualViewport && innerHeight-window.visualViewport.height>120;
    return (event.ctrlKey || event.metaKey || pointerKind==='mouse' || (ipad && !soft && event.code==='Enter') || localStorage.getItem('tailai:enter')==='on');
  }
  // 局部安全读取 Send & Next 模式：优先 A 路设置读取器，缺失时回退 localStorage 并经纯函数归一化。
  // 注意：不得命名为 getSendNextMode，避免与 40_settings_history.js 同 IIFE 内的同名读取器冲突。
  function readSendNextMode(){
    if(typeof getSendNextMode==='function'){try{return normalizeSendNextMode(getSendNextMode());}catch(_){return 'enter';}}
    try{return normalizeSendNextMode(localStorage.getItem('tailai:send_next_mode'));}catch(_){return 'enter';}
  }
  // Send & Next 判定包装：把当前会话状态与用户模式注入纯函数，便于单测覆盖判定逻辑。
  function shouldJumpNextAfterSend(event){
    return sendNextJumpDecision(event,{
      mode:readSendNextMode(),
      threadId:state.activeThreadId,
      thread:state.activeThread,
      hasDraft:hasComposerDraft(),
      isPcSession:Boolean(state.activePcSessionId),
    });
  }
  // 发送完成后异步跳到下一条待处理会话；仅在发送被服务端受理且草稿未回填、用户未手动切走时触发。
  const SEND_NEXT_JUMP_DELAY_MS=150;
  function sendWithJumpNext(){
    const curTid=state.activeThreadId;
    const startNav=typeof navigation==='number'?navigation:0;
    const stillHere=()=>state.activeThreadId===curTid&&(typeof navigation!=='number'||navigation===startNav);
    return Promise.resolve(sendOrStop()).then((accepted)=>{
      if(accepted!==true||hasComposerDraft()||!stillHere())return;
      const triage=window.TailAISidebarTriage;
      if(triage&&typeof triage.jumpToNextPendingTriage==='function'){
        void triage.jumpToNextPendingTriage(curTid,{delayMs:SEND_NEXT_JUMP_DELAY_MS,sentNotice:true,toastMs:1000,guard:stillHere});
      }
    });
  }
  function composerKeydown(event){
    if(composing || event.isComposing || event.keyCode===229) return;
    if(isConversationRunning() && !(state.activePcSessionId && state.pcTargetMode!=='B') && hasComposerDraft() && event.key==='Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey){
      event.preventDefault();return submitComposer('queue');
    }
    if(slashKeys(event)) return;
    if(event.key!=='Enter' || event.shiftKey || event.altKey) return;
    if(!enterSubmits(event))return;
    const jumpNext=shouldJumpNextAfterSend(event);
    if(isConversationRunning()){event.preventDefault();if(hasComposerDraft())return jumpNext?sendWithJumpNext():sendOrStop();return;}
    event.preventDefault();
    return jumpNext?sendWithJumpNext():sendOrStop();
  }

  // 返回值约定：请求真正被服务端受理且正常结束返回 true；校验拦截 / 本地网页命令 / 异常一律返回 false，
  // 供 sendWithJumpNext 判断是否跳转下一条，避免失败或本地命令误触发跳转。
  async function submitComposer(mode) {
    if (loadingConversation || sending) return false;

    const ta = $('promptInput');
    const originalDraft = ta.value, rawDraft = originalDraft.trim();
    const batch = files.slice();
    const activeQuotes = cloneQuotes(state.quotes);
    if (!rawDraft && !batch.length && !activeQuotes.length) return false;

    const ref=activeQuotes.find(q=>q.threadId), snippets=activeQuotes.filter(q=>!q.threadId);
    if(ref && (!state.threadHistoryEnabled || state.activePcSessionId)){showToast('当前会话不支持云端引用');return false;}
    let nativeSlash=false, draft=rawDraft;
    if(!batch.length && !activeQuotes.length && rawDraft.startsWith('/')){
      const token=rawDraft.split(/\s+/,1)[0], args=rawDraft.slice(token.length).trim();
      const rows=slashDirectory().rows, matches=name=>name.toLowerCase()===token.toLowerCase();
      const row=rows.find(item=>matches(item.name)) || rows.find(item=>item.aliases.some(matches));
      // 网页级动作命令：/relay 与 /remind 不进入上游 CLI，本地直接打开接力弹窗或提醒面板。
      if(row?.execution==='wr_relay'){ta.value='';ta.style.height='auto';hideSlashMenu();storeDraft();syncComposerActions();openWaitRelaySlash();return false;}
      if(row?.execution==='wr_remind'){ta.value='';ta.style.height='auto';hideSlashMenu();storeDraft();syncComposerActions();openWaitRemindSlash(args);return false;}
      // 压缩保留完整原生状态条、进度与结果合并逻辑，且仅在提交时检查可用状态。
      if(row?.execution==='native_compact'){
        const reason=slashReason(row);if(reason)return showToast(reason);
        ta.value='';ta.style.height='auto';hideSlashMenu();storeDraft();syncComposerActions();
        void compactFromComposer(args);
        return false;
      }
      const nativeDriver=Boolean(upstreamFallback[slashDriver()]) || ['pi','deepseek','muse','openclaw'].includes(slashDriver());
      nativeSlash=Boolean(row) || (nativeDriver && /^\/[a-zA-Z0-9][\w:-]{0,95}$/u.test(token));
      if(nativeSlash && row)draft=row.name+rawDraft.slice(token.length);
    }
    let text = formatQuotePayload(snippets,draft);

    // 先立即保存本次模型选择，供在途新建对话读取；远端同步定时器在发送前暂停。
    rememberModelChoice(false);

    if(ref && !text)text='请结合所选历史继续讨论。';
    const turnId=state.activeThread?.active_turn_id;
    const requestId=mode==='steer'?newRequestId():null;
    const target = state.activeThreadId || 'new';
    const targetId = state.activeThreadId;
    // 已有空闲会话且长连接仍处于 OPEN 态时，发送全程复用该连接。
    const reuseOpenThreadWs = !mode && !state.activePcSessionId && target !== 'new' && Boolean(state.threadWs && state.threadWs.readyState === 1);
    if(mode && !state.turnControls){showToast('服务升级后可在运行中发送，草稿已保留');return false;}
    const origin=draftKey(), epoch=navigation, pair=mode?[]:waitingPairWithAttachments(text,batch);
    const pcWasRunning = Boolean(state.activePcSessionId && (state.activePcSession?.running || state.messages.some((m) => m.status === 'streaming')));
    const pcActiveTurnId = state.activePcSession?.active_turn_id;
    // 模式 B 不发送附件，存在待发文件时直接阻止并保留草稿，绝不静默吞掉附件。
    if (state.activePcSessionId && state.pcTargetMode === 'B' && batch.length) {
      showToast('本机模式 B 不支持随消息发送附件，请先移除附件或切回模式 A 转云端发送');
      return false;
    }
    if(state.activePcSessionId && state.pcTargetMode==='B' && !(primaryPcHost()?.mode==='B' && primaryPcHost()?.ws_connected)){openPcControlSheet(true);return false;}
    if(mode && state.activePcSessionId && state.pcTargetMode!=='B'){showToast('请先切换至本机模式 B 后再续发');return false;}
    // 普通发送、steer 与 queue 都在乐观上屏前同步失效旧详情。
    invalidateThreadDetailAfterSend(targetId);
    if(!mode){if(state.activePcSessionId) closePcSessionWs();else if (!reuseOpenThreadWs) connectThreadWs(null);
      state.messages.push(...pair);
      renderStream(); scrollBottom(true);
    }
    // 通过全部前置校验后立即让出隧道带宽，远端偏好同步延后到发送收尾。
    if (typeof stopIdleDetail === 'function') stopIdleDetail();
    if (prefsSaveTimer) { clearTimeout(prefsSaveTimer); prefsSaveTimer = null; }
    files=[];renderFiles();storeDraft(origin,'',[],[]);
    sending = true;stopQueued=false;
    let clientThreadId = '', optimisticNewThread = null;
    if (!mode && !state.activePcSessionId && target === 'new') {
      do { clientThreadId = newRequestId().slice(0, 12).toLowerCase(); }
      while (!/^[0-9a-f]{12}$/.test(clientThreadId) || state.threads.some(t => t.id === clientThreadId));
      const nowSec = Date.now() / 1000;
      optimisticNewThread = {
        id: clientThreadId, title: optimisticFirstTurnTitle(draft || text, batch), title_source: 'heuristic',
        workspace_dir: state.workspaceDir, preferred_engine: state.selectedEngine, preferred_model: state.selectedModel,
        preferred_effort: state.selectedEffort, preferred_exit: state.selectedExit, permission_mode: state.permissionMode,
        last_engine: state.selectedEngine, last_model: state.selectedModel, last_status: 'running',
        last_started_at: nowSec, created_at: nowSec, updated_at: nowSec, message_count: 2,
        unread_done: 0, running: true, optimistic: true
      };
      state.pendingNewThreads.set(clientThreadId, { thread: optimisticNewThread, pair });
      state.compactEvents = []; state.compactionStatus = null;
      state.activeThreadId = clientThreadId; state.activeThread = optimisticNewThread;
      state.threads = [optimisticNewThread, ...state.threads.filter(t => t.id !== clientThreadId)];
      updateHistoryLocation(clientThreadId);
      if (typeof migrateDraftSubagentOverride === 'function') migrateDraftSubagentOverride(clientThreadId);
      renderThreads(new Set([clientThreadId])); syncControlsUI();
    }
    // 排队与追加先乐观上屏；失败时只回滚本次临时项，不改动已同步的服务端数据。
    let prevQueuedTurns, prevQueuedCount, optimisticThread;
    let steerTargetMsg = null;
    if (!state.activePcSessionId && mode === 'queue' && state.activeThread) {
      optimisticThread = state.activeThread;
      prevQueuedTurns = Array.isArray(optimisticThread.queued_turns) ? optimisticThread.queued_turns.slice() : undefined;
      prevQueuedCount = optimisticThread.queued_count;
      optimisticThread.queued_turns = [...(prevQueuedTurns || []), { id: 'tmpq_' + Date.now(), text, attachments: batch.map(f => attachmentMetadata(f)), optimistic: true }];
      optimisticThread.queued_count = optimisticThread.queued_turns.length;
      renderQueueTray(); syncComposerActions();
    }
    if (!state.activePcSessionId && mode === 'steer' && turnId != null) {
      steerTargetMsg = state.messages.find(x => x.id === turnId);
      if (steerTargetMsg) {
        steerTargetMsg.instructions = [...(steerTargetMsg.instructions || []), { id: requestId, text, status: 'sending', created_at: Date.now() / 1000, attachments: batch.map(f => attachmentMetadata(f)), optimistic: true }];
        if (cards.has(steerTargetMsg.id)) cards.get(steerTargetMsg.id).sig = null;
        renderStream(); scrollBottom(true);
      }
    }
    if(mode==='interrupt') interruptingTurnId=turnId;
    pendingQuoteSlots={key:origin,texts:snippets.map(item=>item.text)};
    ta.value = '';
    ta.style.height = 'auto';
    state.quotes = [];
    renderQuoteTray();

    // 已接收的消息只重新同步界面，不再恢复到草稿。
    let accepted=false;
    try {
      if(mode==='steer') showToast('等待接收');
      if(mode==='interrupt') showToast('正在打断当前轮并续聊…');
      if (batch.length) setAttachmentUploadStatus(true, batch);
      if (state.activePcSessionId && state.activePcSession) {
        const pcsid = state.activePcSessionId;
        const host = primaryPcHost();
        const isModeB = Boolean(host && host.mode === 'B' && host.ws_connected);

        if (state.pcTargetMode === 'B') {
          if (!isModeB) {
            ta.value = originalDraft;
            state.quotes = activeQuotes;
            files=batch;renderFiles();storeDraft();renderQuoteTray();
            openPcControlSheet(true);
            return false;
          }
          const execRes = await apiFetch(`/api/pc/sessions/${encodeURIComponent(pcsid)}/exec`, {
            method: 'POST',
            body: JSON.stringify({
              text, mode,
              engine: state.selectedEngine,
              model: state.selectedModel,
              effort: state.selectedEffort,
              permission_mode: state.permissionMode === 'delegate' ? 'auto' : state.permissionMode,
              workspace_dir: state.activePcSession.workspace_dir || ''
            })
          });
          accepted=true;
          if(epoch!==navigation)return true;
          if(execRes.queued){Object.assign(state.activePcSession,execRes);renderQueueTray();showToast('已排队');return true;}
          if(mode){state.activePcSession=execRes.session;mergeTurn(execRes,false);connectPcSessionWs(pcsid);return true;}
          state.activePcSession = Object.assign(execRes.session, { running: true });
          bindPair(pair,execRes);connectPcSessionWs(pcsid);
          renderThreads();
          renderStream();
          syncControlsUI();
          scrollBottom(false);
          return true;
        }

        // Mode A Default: Seamless Cloud Handoff on Oracle
        const hoRes = await apiFetch(`/api/pc/sessions/${encodeURIComponent(pcsid)}/handoff`, {
          method: 'POST',
          body: attachmentRequestBody({
            text,
            takeover_running: true,
            engine: state.selectedEngine,
            model: state.selectedModel,
            effort: state.selectedEffort,
            exit_id: state.selectedExit,
            permission_mode: state.permissionMode, ...mainAccountOptions(), ...subagentOptions(),
            workspace_dir: state.workspaceDir
          }, batch)
        });
        accepted=true;
        let stopWarning = hoRes.stop_warning || '';
        if (pcWasRunning && !hoRes.handoff_handled_takeover) {
          try {
            await apiFetch(`/api/pc/sessions/${encodeURIComponent(pcsid)}/stop`, {
              method: 'POST',
              silent: true,
              body: JSON.stringify(pcActiveTurnId != null ? { turn_id: pcActiveTurnId } : {})
            });
          } catch (_) {
            stopWarning = '本机未确认停止，已直接转至云端继续';
          }
        }
        applyPcHandoffResult(pcsid, hoRes, {
          epoch,
          action: hoRes.handoff_action || (pcWasRunning ? 'took_over_running' : 'sent'),
          stopWarning,
          notify: Boolean(stopWarning || pcWasRunning)
        });
        return true;
      }

      const res = await apiFetch(`/api/threads/${encodeURIComponent(target)}/${batch.length ? 'send-with-files' : 'send'}`, {
        method: 'POST',
        priority: 'high',
        body: attachmentRequestBody({
          text,
          ...(clientThreadId ? {client_thread_id: clientThreadId} : {}),
          ...(target==='new'?{subagent_override:getThreadSubagentOverride(clientThreadId || '__draft__')}:{}),
          engine: state.selectedEngine,
          model: state.selectedModel,
          effort: state.selectedEffort,
          exit_id: state.selectedExit,
          permission_mode: state.permissionMode, ...mainAccountOptions(), ...subagentOptions(),
          workspace_dir: state.workspaceDir,
          ...(nativeSlash ? {native_slash:true} : {}),
          ...(ref ? {thread_reference:{thread_id:ref.threadId,messages:ref.items.map(({id,version})=>({id,version}))}} : {}),
          ...(mode ? {mode} : {}),
          ...(mode==='steer'?{turn_id:turnId,request_id:requestId}:{}),
          ...(mode==='interrupt'?{turn_id:turnId}:{})
        }, batch)
      });
      accepted=true;
      if(mode){
        if(mode==='steer'){
          const item=res.instruction;
          if(item){
            // 服务端确认后返回正式 instruction id 时，移除同请求的乐观占位，避免同轮出现重复追加。
            if(steerTargetMsg && Array.isArray(steerTargetMsg.instructions) && String(item.id)!==String(requestId)){
              steerTargetMsg.instructions=steerTargetMsg.instructions.filter(inst=>!(inst?.optimistic && String(inst?.id)===String(requestId)));
            }
            const status=applySteerInstructionReceipt(target,turnId,item,steerTargetMsg,true);
            if(status==='waiting' && origin===draftKey())startSteerReceiptPolling(target,turnId,item,steerTargetMsg);
          }
          return true;
        }
        applyQueueThread(res.thread);
        if(epoch!==navigation) return true;
        if(res.queued){showToast('已排队');return true;}
        mergeTurn(res,false);
        connectThreadWs(res.thread.id);
        if(res.interrupted) showToast('已打断当前轮，正在续聊');
        return true;
      }
      if (clientThreadId && optimisticNewThread) {
        state.pendingNewThreads.delete(clientThreadId);
        const realThread = Object.assign({}, res.thread, { running: true });
        // 即使用户已切走，也必须把乐观行原位升级为正式行，不能留下幽灵会话。
        const oldIndex = state.threads.findIndex(t => t.id === clientThreadId || t.id === res.thread.id);
        state.threads = state.threads.filter(t => t.id !== res.thread.id && t.id !== clientThreadId);
        state.threads.splice(Math.max(0, oldIndex), 0, realThread);
        // 服务端极端碰撞回退编号时，把已迁移的草稿覆盖配置转移到真实编号。
        if (res.thread.id !== clientThreadId && state.threadSubagentOverrides?.[clientThreadId]) {
          state.threadSubagentOverrides[res.thread.id] = state.threadSubagentOverrides[clientThreadId];
          delete state.threadSubagentOverrides[clientThreadId];
          if (typeof saveThreadSubagentOverrides === 'function') saveThreadSubagentOverrides(state.threadSubagentOverrides);
        }
        confirmThreadSubagentOverride(res.thread);
        const stillOnThisNewThread = (epoch === navigation) || state.activeThreadId === clientThreadId;
        if (!stillOnThisNewThread) {
          renderThreads(new Set([res.thread.id])); return true;
        }
        state.activeThreadId = res.thread.id; state.activeThread = realThread;
        updateHistoryLocation(res.thread.id); bindPair(pair, res);
        connectThreadWs(res.thread.id);
        renderThreads(new Set([res.thread.id])); renderStream(); syncControlsUI(); scrollBottom(false);
        return true;
      }
      if(epoch!==navigation){return true;}
      if(state.activeThreadId!==res.thread.id){state.compactEvents=[];state.compactionStatus=null;}
      state.activeThreadId=res.thread.id;updateHistoryLocation(res.thread.id);
      if(typeof migrateDraftSubagentOverride==='function')migrateDraftSubagentOverride(res.thread.id);
      state.activeThread = Object.assign(res.thread, { running: true });
      state.threads=[state.activeThread,...state.threads.filter(thread=>thread.id!==res.thread.id)];
      bindPair(pair,res);
      if (!(reuseOpenThreadWs && state.threadWs && state.threadWs.readyState === 1 && res.thread.id === target)) connectThreadWs(res.thread.id);
      renderThreads(new Set([res.thread.id]));
      renderStream();
      syncControlsUI();
      // 乐观上屏已完成贴底；回执只尊重等待期间用户是否主动上滑。
      scrollBottom(false);
      return true;
    } catch (err) {
      if(accepted){
        if(epoch!==navigation)return false;
        try {
          if(state.activeThreadId)connectThreadWs(state.activeThreadId);
          else if(state.activePcSessionId)connectPcSessionWs(state.activePcSessionId);
          else throw err;
          showToast('消息已接收，正在重新同步会话，请勿重复发送');
        } catch(_){showToast('消息已接收，请刷新页面查看，不必重新发送');}
        return false;
      }
      if(mode==='steer' && err instanceof TypeError){
        try {
          const receipt=await apiFetch(`/api/threads/${encodeURIComponent(targetId)}/messages/${turnId}/instructions/${requestId}`,{silent:true});
          if(receipt.instruction){
            batch.forEach(releaseAttachmentPreview);
            const status=applySteerInstructionReceipt(targetId,turnId,receipt.instruction,steerTargetMsg,true);
            if(origin===draftKey()){
              connectThreadWs(targetId);
              if(status==='waiting')startSteerReceiptPolling(targetId,turnId,receipt.instruction,steerTargetMsg);
            }
            return false;
          }
        } catch(_) {showToast('连接中断，无法核对追加回执；未自动重发，请先查看本轮记录');}
      }
      if (optimisticThread && state.activeThread === optimisticThread) {
        optimisticThread.queued_turns = prevQueuedTurns;
        optimisticThread.queued_count = prevQueuedCount;
        renderQueueTray();
      }
      if (steerTargetMsg) {
        steerTargetMsg.instructions = (steerTargetMsg.instructions || []).filter(i => !(i?.optimistic && i.id === requestId));
        if (cards.has(steerTargetMsg.id)) cards.get(steerTargetMsg.id).sig = null;
      }
      if (optimisticNewThread) {
        state.pendingNewThreads.delete(clientThreadId);
        state.threads = state.threads.filter(t => t !== optimisticNewThread && !(t.id === clientThreadId && t.optimistic));
        if (state.activeThreadId === clientThreadId) {
          if (state.threadSubagentOverrides?.[clientThreadId]) {
            state.threadSubagentOverrides.__draft__ = state.threadSubagentOverrides[clientThreadId];
            delete state.threadSubagentOverrides[clientThreadId];
            if (typeof saveThreadSubagentOverrides === 'function') saveThreadSubagentOverrides(state.threadSubagentOverrides);
          }
          // 先回到空白画布，下面的 origin 比较才会把原文、附件与引用恢复进来。
          state.activeThreadId = null; state.activeThread = null; updateHistoryLocation(null);
        }
        renderThreads(); syncControlsUI();
      }
      showToast('发送失败：'+(err.message || '请检查连接'));
      if(origin!==draftKey()){const old=drafts.get(origin)||{};batch.forEach(releaseAttachmentPreview);storeDraft(origin,[originalDraft,old.text].filter(Boolean).join('\n'),[...batch,...(old.attachments||[])],[...activeQuotes,...(old.quotes||[])]);return false;}
      state.messages=state.messages.filter(msg=>!pair.includes(msg));
      ta.value=[originalDraft,ta.value].filter(Boolean).join('\n');files=[...batch,...files];state.quotes=[...activeQuotes,...state.quotes];storeDraft();renderFiles();renderQuoteTray();renderStream();
      if(state.activeThreadId)connectThreadWs(state.activeThreadId);else if(state.activePcSessionId)connectPcSessionWs(state.activePcSessionId);
      return false;
    } finally {
      // 无论后续绑定是否抛错，已受理上传都不在内存中继续持有本地大文件预览。
      if(accepted) batch.forEach(releaseAttachmentPreview);
      setAttachmentUploadStatus(false);
      pendingQuoteSlots=null;interruptingTurnId=null;sending=false;syncComposerActions();
      // 仅恢复发送前已保存偏好的远端同步，不读取发送期间切换到的其他会话模型。
      if (Object.keys(pendingRemotePrefs).length && !prefsSaveTimer) prefsSaveTimer = setTimeout(flushRemotePrefs, 320);
      if(stopQueued && epoch===navigation)stopActiveRun().catch(err=>showToast(err.message));
    }
  }

  // 统一暴露粘贴拦截与暂存控件挂载入口，便于 90_events_init.js 一行接入。
  if(typeof window!=='undefined'){
    window.TailAIComposerHooks=Object.assign(window.TailAIComposerHooks||{},{
      handleComposerPasteEnhancement,
      syncComposerStashControls,
      stashCurrentDraft,
      applyStashEntry,
      openMobileComposerSheet,
    });
    // 共享作用域挂一份，供 90_events_init.js 等模块直接调用手机「+」抽屉。
    window.openMobileComposerSheet=openMobileComposerSheet;
  }
  // 首帧渲染后幂等补挂暂存控件，不依赖附件入队时机。
  if(typeof document!=='undefined'){
    const composerStream=$('chatStream');
    if(composerStream){
      enhanceOptimisticVideoAttachments(composerStream);
      if(typeof MutationObserver==='function'){
        const composerPreviewObserver=new MutationObserver(()=>enhanceOptimisticVideoAttachments(composerStream));
        composerPreviewObserver.observe(composerStream,{childList:true,subtree:true});
      }
    }
  }
  if(typeof window!=='undefined' && typeof requestAnimationFrame==='function'){
    requestAnimationFrame(()=>{try{syncComposerStashControls();}catch{/* 挂载失败不影响主流程 */}});
  }
