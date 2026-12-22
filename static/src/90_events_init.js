  // 页面事件、分支会话与初始化。
  // 统一移动端返回栈桥接：优先取同作用域常量，兼容仅加载单模块源码的测试环境。
  function tailaiOverlayHistoryApi() {
    try {
      if (typeof TailAIOverlayHistory !== 'undefined') return TailAIOverlayHistory;
      if (typeof window !== 'undefined' && window.TailAIOverlayHistory) return window.TailAIOverlayHistory;
      if (typeof globalThis !== 'undefined' && globalThis.TailAIOverlayHistory) return globalThis.TailAIOverlayHistory;
    } catch (_) {}
    return null;
  }
  // 问题快跳列表接入统一返回栈：打开压栈、主动关闭出栈，系统返回仅关闭栈顶一层。
  (function installQuestionQuickSheetHistory() {
    if (typeof openQuestionQuickSheet !== 'function' || typeof closeQuestionQuickSheet !== 'function') return;
    if (openQuestionQuickSheet.__tailaiOverlayHistoryWrapped) return;
    const originalOpen = openQuestionQuickSheet;
    const originalClose = closeQuestionQuickSheet;
    const quickSheetEl = () => {
      try {
        if (typeof $ === 'function') return $('questionQuickSheet');
        if (typeof document !== 'undefined' && typeof document.getElementById === 'function') return document.getElementById('questionQuickSheet');
      } catch (_) {}
      return null;
    };
    const wrappedOpen = function () {
      const sheet = quickSheetEl();
      const wasHidden = !sheet || sheet.hidden;
      const result = originalOpen.apply(this, arguments);
      if (wasHidden && sheet && !sheet.hidden) {
        tailaiOverlayHistoryApi()?.pushLayer?.('question-quick-sheet', () => {
          if (typeof closeQuestionQuickSheet === 'function') closeQuestionQuickSheet({ fromPopstate: true });
        });
      }
      return result;
    };
    wrappedOpen.__tailaiOverlayHistoryWrapped = true;
    openQuestionQuickSheet = wrappedOpen;
    const wrappedClose = function (opts = null) {
      const sheet = quickSheetEl();
      const wasOpen = Boolean(sheet && !sheet.hidden);
      const result = originalClose.apply(this, arguments);
      if (wasOpen && !(opts && (opts.fromPopstate || opts.fromPop || opts.fromStackCleanup))) {
        tailaiOverlayHistoryApi()?.removeLayer?.('question-quick-sheet');
      }
      return result;
    };
    wrappedClose.__tailaiOverlayHistoryWrapped = true;
    closeQuestionQuickSheet = wrappedClose;
  })();
  function bindChatJumpControls(){
    const nav=msgNavState;if(nav.jumpBound)return;nav.jumpBound=true;
    const sheet=$('questionQuickSheet'),closeBtn=$('questionQuickClose'),backdrop=$('questionQuickBackdrop'),list=$('questionQuickList');
    const toggleSheet=()=>{if(!sheet)return;if(sheet.hidden)openQuestionQuickSheet();else closeQuestionQuickSheet();};
    closeBtn?.addEventListener('click',()=>closeQuestionQuickSheet());
    backdrop?.addEventListener('click',()=>closeQuestionQuickSheet());
    list?.addEventListener('click',event=>{const button=event.target?.closest?.('button[data-q-index]');if(!button)return;navJumpQuestionIndex(button.dataset.qIndex);});
    document.addEventListener('click',event=>{
      const title=event.target?.closest?.('#activeThreadTitle');
      if(!title||title.dataset?.hasQuestions!=='true')return;
      event.preventDefault?.();event.stopPropagation?.();
      toggleSheet();
    });
    window.addEventListener('resize',()=>{if(sheet&&!sheet.hidden&&typeof positionQuestionQuickSheet==='function')positionQuestionQuickSheet();});
    if(sheet){
      let touch=null;
      const narrow=()=>Boolean(window.matchMedia?.('(max-width:600px)').matches);
      const start=event=>{if(!narrow())return;const t=event.touches?.[0];if(!t)return;touch={y:t.clientY,dy:0};if(sheet.style)sheet.style.transition='none';};
      const move=event=>{if(!touch)return;const t=event.touches?.[0];if(!t)return;const dy=Math.max(0,t.clientY-touch.y);touch.dy=dy;if(dy>0&&sheet.style)sheet.style.transform=`translateY(${dy}px)`;};
      const end=()=>{if(!touch)return;const dy=touch.dy;touch=null;if(sheet.style){sheet.style.transition='';sheet.style.transform='';}if(dy>48)closeQuestionQuickSheet();};
      for(const el of [sheet.querySelector?.('.q-quick-grab'),sheet.querySelector?.('header')]){
        if(!el)continue;el.addEventListener('touchstart',start,{passive:true});el.addEventListener('touchmove',move,{passive:true});el.addEventListener('touchend',end,{passive:true});el.addEventListener('touchcancel',end,{passive:true});
      }
    }
  }
  function bindMsgNav(){
    const nav=msgNavState,root=$('msgNav'),panel=$('msgNavPanel'),sc=$('chatScroll');if(!root||nav.bound)return;nav.bound=true;
    bindChatJumpControls();
    const unlock=()=>{nav.lock=null;};
    for(const event of ['wheel','touchstart','pointerdown'])sc.addEventListener(event,unlock,{passive:true});
    sc.addEventListener('scroll',()=>scheduleMsgNav(),{passive:true});window.addEventListener('resize',()=>scheduleMsgNav(false,true));
    if(window.ResizeObserver){const observer=new ResizeObserver(()=>scheduleMsgNav(false,true));for(const el of [sc,document.querySelector('.floating-header'),document.querySelector('.composer-stage')])observer.observe(el);}
    const track=$('msgNavTrack');let drag=null,frame=0,repeat=0,skip=null,lastWheel=-Infinity;
    for(const event of ['pointerover','focusin'])track.addEventListener(event,e=>{if(!drag)navPreview(e.target.closest('[data-nav-track-index]'));});
    for(const event of ['pointerleave','focusout','scroll'])track.addEventListener(event,()=>{if(!nav.scrubbing)navPreview(null);});
    const pick=()=>{
      const first=track.children[0]?.getBoundingClientRect();if(!first?.height)return;
      const pos=Math.max(0,Math.min(track.children.length-1,Math.floor((drag.y-first.top)/first.height)));
      if(drag.pos!==pos){drag.pos=pos;navJump(pos,true,false);}navPreview(track.children[pos]);
    };
    const edge=()=>{
      frame=0;if(!nav.scrubbing)return;
      const box=track.getBoundingClientRect(),speed=Math.min(0,drag.y-box.top-18)+Math.max(0,drag.y-box.bottom+18);
      const before=track.scrollTop;track.scrollTop+=Math.max(-18,Math.min(18,speed));
      if(before!==track.scrollTop){pick();frame=requestAnimationFrame(edge);}
    };
    track.addEventListener('pointerdown',event=>{
      if(event.button!==0||drag||event.isPrimary===false)return;
      skip=null;drag={id:event.pointerId,start:event.clientY,y:event.clientY,pos:-1};
      event.target.setPointerCapture?.(event.pointerId);
    });
    track.addEventListener('pointermove',event=>{
      if(!drag||event.pointerId!==drag.id)return;drag.y=event.clientY;
      if(!nav.scrubbing&&Math.abs(drag.y-drag.start)<3)return;
      nav.scrubbing=true;root.classList.add('is-scrubbing');pick();if(!frame)frame=requestAnimationFrame(edge);
    });
    const finish=event=>{
      if(!drag||event.pointerId!==drag.id)return;
      if(nav.scrubbing){if(event.type==='pointerup'){skip=track;navJump(drag.pos,true);}root.classList.remove('is-scrubbing');navPreview(null);}
      drag=null;nav.scrubbing=false;if(frame)cancelAnimationFrame(frame);frame=0;
    };
    for(const event of ['pointerup','pointercancel','lostpointercapture'])track.addEventListener(event,finish);
    const stop=()=>{clearTimeout(repeat);repeat=0;};
    for(const [action,delta] of [['prev',-1],['next',1]]){
      const button=root.querySelector(`[data-nav="${action}"]`);
      if(!button)continue;
      button.addEventListener('pointerdown',event=>{
        if(event.button!==0||event.isPrimary===false)return;stop();skip=null;
        const step=()=>{if(button.disabled)return;skip=button;navJump(nav.current+delta,true,false);repeat=setTimeout(step,95);};repeat=setTimeout(step,320);
      });
      for(const event of ['pointerup','pointerleave','pointercancel','lostpointercapture'])button.addEventListener(event,stop);
    }
    window.addEventListener('blur',()=>{stop();if(drag)finish({pointerId:drag.id});});
    root.addEventListener('wheel',event=>{
      if(panel.contains(event.target)||!event.deltaY)return;
      if(!event.shiftKey&&track.scrollHeight>track.clientHeight+2){if(!track.contains(event.target)){event.preventDefault();track.scrollTop+=event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?track.clientHeight:1);}event.stopPropagation();return;}
      event.preventDefault();event.stopPropagation();if(event.timeStamp-lastWheel<90)return;lastWheel=event.timeStamp;navJump(nav.current+Math.sign(event.deltaY),true);
    },{passive:false});
    const close=(focus=true)=>{panel.hidden=true;if(focus)$('msgNavCount').focus();scheduleMsgNav(true);};
    document.addEventListener('pointerdown',e=>{
      if(!panel.hidden&&!root.contains(e.target))close(false);
      const quickSheet=$('questionQuickSheet'),quickTitle=$('activeThreadTitle');
      if(quickSheet&&!quickSheet.hidden&&!quickSheet.contains(e.target)&&!(quickTitle&&quickTitle.contains?.(e.target)))closeQuestionQuickSheet();
    });
    root.addEventListener('click',event=>{
      if(skip&&event.detail&&(skip===event.target||skip.contains(event.target))){skip=null;return;}
      const button=event.target.closest('button');if(!button)return;const action=button.dataset.nav;
      const index=button.dataset.navIndex??button.dataset.navTrackIndex;if(index!==undefined){navJump(nav.rows.findIndex(row=>row.index===Number(index)));return;}
      if(action==='prev'||action==='next'){navJump(nav.current+(action==='next'?1:-1));return;}
      if(action==='prev-user'){navJumpPrevUser();return;}
      if(action==='top'||action==='bottom'){unlock();sc.scrollTo({top:action==='top'?0:sc.scrollHeight,behavior:'smooth'});return;}
      if(action==='older'){$('olderMessages').click();return;}
      if(action==='toggle'&&panel.hidden){panel.hidden=false;navPreview(null);$('msgNavSearch').focus();}
      else if(action==='close'||action==='toggle'){close();return;}
      else if(action==='user'||action==='all'){nav.filter=action;unlock();}
      scheduleMsgNav(true);
    });
    $('msgNavSearch').addEventListener('input',event=>{nav.query=event.target.value.trim().toLowerCase();unlock();scheduleMsgNav(true);});
    document.addEventListener('keydown',event=>{
      if(event.key==='Escape'){const quickSheet=$('questionQuickSheet');if(quickSheet&&!quickSheet.hidden){event.preventDefault?.();closeQuestionQuickSheet();return;}}
      const titleTrigger=event.target?.closest?.('#activeThreadTitle');
      if(titleTrigger&&(event.key==='Enter'||event.key===' ')){
        event.preventDefault?.();
        if(titleTrigger.dataset?.hasQuestions==='true'){const quickSheet=$('questionQuickSheet');if(quickSheet){if(quickSheet.hidden)openQuestionQuickSheet();else closeQuestionQuickSheet();}}
        return;
      }
      if(root.hidden||event.defaultPrevented||event.isComposing)return;
      if(event.key==='Escape'&&!panel.hidden){close();return;}
      if(!['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key))return;
      if(!event.altKey){unlock();return;}
      if(event.ctrlKey||event.metaKey||event.shiftKey||!['ArrowUp','ArrowDown'].includes(event.key)||event.target.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="dialog"]'))return;
      if(Array.from(document.querySelectorAll('[role="dialog"],#lockOverlay,#overviewDrawer')).some(node=>node.getClientRects().length))return;
      event.preventDefault();navJump(nav.current+(event.key==='ArrowUp'?-1:1));
    });scheduleMsgNav(true);
  }
  // 入口模式切换时只更新预览条文本与复制目标，不重建整块表单，避免输入焦点丢失。
  function syncGatewayEndpointPreview(form) {
    if (!form) return;
    const bar = form.querySelector?.('[data-gw-endpoint-bar]');
    if (!bar) return;
    const modeField = form.elements?.endpoint_mode;
    const mode = (modeField && modeField.value) || 'local';
    const url = mode === 'public' ? (bar.dataset.gwPublicUrl || '') : (bar.dataset.gwLocalUrl || '');
    const urlEl = bar.querySelector?.('.gw-endpoint-url');
    const copyBtn = bar.querySelector?.('.gw-copy-btn');
    if (urlEl && urlEl.textContent !== url) {
      urlEl.textContent = url;
      urlEl.title = url;
    }
    if (copyBtn && copyBtn.dataset.gwCopyUrl !== url) {
      copyBtn.dataset.gwCopyUrl = url;
      if (copyBtn._gwCopyTimer) { clearTimeout(copyBtn._gwCopyTimer); copyBtn._gwCopyTimer = 0; }
      copyBtn.classList.remove('mc-copy-ok');
      copyBtn.textContent = '复制';
    }
  }

  function resolveGatewayDiscoverTab(card) {
    const allowed = ['magpie', 'sub2api', 'generic'];
    let tab = allowed.includes(state.gatewayDiscoverTab) ? state.gatewayDiscoverTab : '';
    if (card) {
      // 面板列表优先从当前卡片读取，兼容仅实现 querySelector 的测试桩。
      const panels = typeof card.querySelectorAll === 'function' ? Array.from(card.querySelectorAll('[data-gw-panel]')) : [];
      const panelNames = panels.map(panel => panel?.dataset?.gwPanel || panel?.getAttribute?.('data-gw-panel') || '').filter(Boolean);
      const hasPanel = name => panelNames.length
        ? panelNames.includes(name)
        : Boolean(typeof card.querySelector === 'function' && card.querySelector(`[data-gw-panel="${name}"]`));
      if (!tab || !hasPanel(tab)) {
        tab = panelNames[0] || '';
        if (!tab && typeof card.querySelector === 'function') {
          for (const name of allowed) {
            if (card.querySelector(`[data-gw-panel="${name}"]`)) { tab = name; break; }
          }
        }
      }
    }
    if (state.gatewayDiscoverTab !== tab) state.gatewayDiscoverTab = tab;
    return tab;
  }

  function syncGatewayDiscoverTabs(card) {
    const root = card || $('gatewayDiscoverCard');
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const tab = resolveGatewayDiscoverTab(root);
    for (const btn of root.querySelectorAll('[data-gw-tab]')) {
      const active = btn.dataset.gwTab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    for (const panel of root.querySelectorAll('[data-gw-panel]')) {
      panel.hidden = panel.dataset.gwPanel !== tab;
    }
  }

  // 页签切换只改状态与显隐，不发起网络请求，也不重绘卡片。
  function setGatewayDiscoverTab(tab) {
    if (!['magpie', 'sub2api', 'generic'].includes(tab)) return;
    const card = $('gatewayDiscoverCard');
    state.gatewayDiscoverTab = tab;
    // 目标面板不存在时回落到卡片中首个可见面板，不再硬编码回到 Magpie。
    resolveGatewayDiscoverTab(card);
    syncGatewayDiscoverTabs(card);
  }

  // 复制入口地址：复用项目剪贴板工具，按钮文案与扫光 1.8 秒后恢复，固定最小宽度避免挤跳。
  async function copyGatewayEndpoint(button) {
    const url = button?.dataset?.gwCopyUrl || '';
    if (!url) return;
    let ok = false;
    try {
      if (typeof copyTextSafe === 'function') ok = await copyTextSafe(url);
      else if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        ok = true;
      }
    } catch (_) { ok = false; }
    if (!ok) {
      showToast('复制失败，请手动复制');
      return;
    }
    const bar = button.closest?.('.gw-endpoint-bar');
    const urlEl = bar?.querySelector?.('.gw-endpoint-url');
    button.textContent = '已复制 ✓';
    button.classList.add('mc-copy-ok');
    if (urlEl) {
      urlEl.classList.remove('mc-copy-flash');
      void urlEl.offsetWidth;
      urlEl.classList.add('mc-copy-flash');
    }
    if (button._gwCopyTimer) clearTimeout(button._gwCopyTimer);
    if (urlEl && urlEl._gwFlashTimer) clearTimeout(urlEl._gwFlashTimer);
    button._gwCopyTimer = setTimeout(() => {
      if (button.isConnected !== false) {
        button.textContent = '复制';
        button.classList.remove('mc-copy-ok');
      }
    }, 1800);
    if (urlEl) {
      urlEl._gwFlashTimer = setTimeout(() => {
        if (urlEl.isConnected !== false) urlEl.classList.remove('mc-copy-flash');
      }, 1800);
    }
    showToast('已复制地址');
  }

  function redrawGatewayDiscover(clearKey = false) {
    const card = $('gatewayDiscoverCard');
    if (!card) return;
    const secret = clearKey ? '' : card.querySelector('[name="api_key"]')?.value;
    card.innerHTML = renderGatewayDiscover();
    const input = card.querySelector('[name="api_key"]');
    if (input && secret) input.value = secret;
    syncGatewayDiscoverTabs(card);
    // 新渲染的 select 立刻完成自定义下拉增强；88_motion_craft 的 MutationObserver 仍会兜底扫描。
    const motion = typeof window !== 'undefined' ? window.TailMotion : null;
    if (motion && typeof motion.syncCustomSelects === 'function') {
      try { motion.syncCustomSelects(card); } catch (_) {}
    } else if (typeof scanCustomSelects === 'function') {
      try { scanCustomSelects(card); } catch (_) {}
    }
  }

  function redrawGatewaySaved() {
    const list = $('gatewaySavedCards');
    if (list) list.innerHTML = renderSavedGatewayProviders();
  }

  function updateGatewayDraft(field) {
    const form = field.form;
    const kind = form?.dataset.gwForm;
    if (!kind || field.name === 'api_key') return;
    const fields = form.elements;
    if (kind === 'bind') {
      const d = state.gatewayBindModal;
      if (!d) return;
      if (!fields.model || !fields.engine || !fields.activate) return;
      Object.assign(d, {engine: fields.engine.value, model: fields.model.value,
        name: (fields.namedItem ? fields.namedItem('name')?.value : fields.name?.value) || d.name || '', activate: fields.activate.checked});
    } else if (kind === 'magpie') {
      Object.assign(state.gatewayMagpieDraft, {
        key_id: fields.key_id?.value || '',
        protocol: fields.protocol?.value || 'openai',
        endpoint_mode: fields.endpoint_mode?.value || 'local'
      });
      if (field.name === 'endpoint_mode') syncGatewayEndpointPreview(form);
    } else {
      const group_id = fields.group_id?.value || '';
      if (field.name === 'group_id') fields.protocol.value = gatewayDefaultProtocol(state.gatewayDiscover?.sub2api?.groups?.find(g => g.id === group_id));
      const key_source = fields.key_source?.value || 'new';
      if (field.name === 'key_source') {
        const blocks = form.querySelectorAll ? form.querySelectorAll('[data-gw-key]') : [];
        for (const block of blocks) block.hidden = block.dataset.gwKey !== key_source;
        if (fields.api_key) {
          fields.api_key.disabled = key_source !== 'new';
          fields.api_key.required = key_source === 'new';
          if (fields.api_key.disabled) fields.api_key.value = '';
        }
      }
      const reuseValue = fields.reuse_provider_id?.value || form.querySelector?.('[name="reuse_provider_id"]:checked')?.value || '';
      Object.assign(state.gatewaySubDraft, {
        group_id,
        protocol: fields.protocol?.value || gatewayDefaultProtocol(state.gatewayDiscover?.sub2api?.groups?.find(g => g.id === group_id)),
        endpoint_mode: fields.endpoint_mode?.value || 'local',
        key_source,
        reuse_provider_id: reuseValue
      });
      if (field.name === 'endpoint_mode') syncGatewayEndpointPreview(form);
    }
  }

  function applyGatewayResult(res,{resetModel=false,clearUsage=true}={}) {
    const engine=state.selectedEngine;
    const previousBinding=state.engines.find(row=>row.id===engine)?.gateway_binding;
    syncDefaultAccountMeta(res.default_account_meta);
    if (res.custom_providers) state.customProviders = res.custom_providers;
    if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
    if (res.gateway_bindings) {
      state.gatewayBindings = res.gateway_bindings;
      state.gatewayModelEfforts = res.gateway_model_efforts || {};
    } else if (res.gateway_model_efforts) state.gatewayModelEfforts = res.gateway_model_efforts;
    if (res.glm_config) state.glmConfig = res.glm_config;
    if (res.kimi_config) state.kimiConfig = res.kimi_config;
    if (res.engines) {
      const spec=res.engines.find(row=>row.id===engine);
      const binding=spec?.gateway_binding || state.gatewayBindings?.[engine]?.[engineGroup(engine).active];
      if(spec && state.selectedAccountMode!=='fixed' && (resetModel || binding || previousBinding)){
        const model=resetModel || (previousBinding&&!binding)
          ? spec.preset_models?.find(row=>row.id===state.selectedModel)?.id || spec.default_model || ''
          : validAccountModel(spec,state.selectedModel,binding);
        if(model!==state.selectedModel){state.selectedModel=model;state.selectedEffort='';}
      }
      replaceEngines(res.engines);
    }
    if(clearUsage)invalidateUsageSnapshot();
    syncControlsUI();
    // 后台刷新时保留用户当前查看的角色页签，避免子代理操作被跳回主模型。
    if(modelMenu && modelMenu.snapshot!==modelMenuSnapshot(modelMenu.engId))openModelSheet(modelMenu.engId, false, modelMenu.tab || "main");
    redrawGatewaySaved();
    const panel = $('accountPanel');
    if (accountPanelVisible(panel)) refreshAccountRows(panel, engineGroup(panel.dataset.engine));
  }

  // 保存渠道并按需挂载 CLI：返回是否成功；opts.skipRefresh 为真时只更新状态、不重绘界面。
  async function saveProviderWithMount(form, opts = {}){
    const skipRefresh = Boolean(opts && opts.skipRefresh);
    const draft=state.customDraft, fields=form.elements, official=form.dataset.official==='true';
    const engine=form.querySelector('[name="bind_engine"]:checked')?.value || '';
    const activate=fields.bind_activate.checked;
    const button=form.querySelector('[type=submit]'), status=form.querySelector('[role=status]');
    const id=draft.id;
    let saved=draft.mount_pending ? state.customProviders.find(row=>row.id===id) : null;
    if(button) button.disabled=true;
    try{
      if(!saved){
        syncCustomDraftInputs();
        const {name,base_url,api_key,protocol,default_exit,models,default_model}=draft;
        // 已有渠道沿用已保存密钥时允许 Key 留空，仅新建渠道强制必填。
        const existing=state.customProviders.find(row=>row.id===(official?officialId:id));
        // 必填校验：普通渠道需名称与地址，校验失败直接返回 false。
        if(!official && (!String(name||'').trim() || !String(base_url||'').trim())){
          if(status) status.textContent='请填写渠道名称与接口地址';
          return false;
        }
        if(!existing?.has_key && !String(api_key||'').trim()){
          if(status) status.textContent='请填写 API Key';
          return false;
        }
        status.textContent=official?'正在同步官方模型…':'正在同步模型并保存…';
        // 远端额度随渠道一并提交：官方与普通渠道都取表单当前值，缺少该区块时保留草稿原值。
        const remote_quota=syncDraftRemoteQuotaInputs(form);
        const body=official?{api_key:api_key.trim(),default_exit,remote_quota}:{id,name,base_url,api_key,protocol:normalizeGatewayProtocol(protocol),default_exit,models,default_model,remote_quota};
        const res=await apiFetch(official?'/api/providers/openai-official':'/api/custom-providers',{
          method:'POST',body:JSON.stringify({...body,...readBudgetInputs(form)})
        });
        saved=official?res.custom_providers?.find(row=>row.id===officialId):res.provider;
        applyGatewayResult(res);
        if(!saved?.id)throw new Error('未找到已保存的渠道');
        if(state.customDraft===draft){
          loadCustomDraftFromId(saved.id);
          Object.assign(state.customDraft,{bind_engine:engine,bind_activate:activate});
        }
      }
      if(engine){
        status.textContent='渠道已保存，正在挂载账号…';
        if(!compatibleGatewayEngines(saved.protocol).some(([id])=>id===engine))throw new Error('目标 CLI 与渠道协议不兼容');
        const existing=Object.entries(state.gatewayBindings[engine] || {}).find(([,binding])=>binding.provider_id===saved.id);
        const name=existing?accountName(engine,existing[0]):saved.name.slice(0,48);
        const res=await apiFetch('/api/gateways/bind-cli',{method:'POST',body:JSON.stringify({
          engine,provider_id:saved.id,name,activate
        })});
        // 用户明确勾选「立即激活」挂载新渠道时，解除该引擎旧的固定账号锁，让底栏与模型目录同步切到新激活渠道。
        if(activate && state.selectedEngine===engine && state.selectedAccountMode==='fixed' && typeof rememberMainAccount==='function'){
          rememberMainAccount(engine,'auto','');
        }
        applyGatewayResult(res);
      }
      if(form.isConnected){
        if(official)loadCustomDraftFromId(officialId);
        else resetCustomDraft();
        // 保存与挂载都成功后收起表单，已保存的渠道只留在列表里。
        state.customFormOpen=false;
        state.customDraft.mount_status=engine?'模型已同步，已挂载到 '+gatewayEngines[engine]+'。':'模型已同步，已存入凭据池。';
        // skipRefresh 时仅更新状态，跳过列表重绘与提示，避免打断其他页面的编辑。
        if(!skipRefresh){
          refreshCustomPane();
          showToast(engine?'渠道已保存并挂载到 '+gatewayEngines[engine]:'渠道已保存');
        }
      }
      // 正常保存成功后重置表单基线并给出已保存提示。
      if(typeof resetSettingsFormBaseline === 'function') resetSettingsFormBaseline(form);
      if(typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已保存');
      return true;
    }catch(error){
      if(form.isConnected && saved?.id){
        Object.assign(state.customDraft,{mount_pending:true,mount_status:'渠道已保存，挂载未完成。'+(error.message || '请重试')});
        if(!skipRefresh) refreshCustomPane();
      }else{
        if(status) status.textContent=error.message || '保存渠道失败';
      }
      return false;
    }finally{
      if(button) button.disabled=false;
    }
  }

  async function gatewayMutation(path, method, body, success) {
    if (state.gatewayBusy) return false;
    state.gatewayBusy = true;
    state.gatewayError = '';
    redrawGatewayDiscover();
    let clearKey = false;
    try {
      const res = await apiFetch('/api/gateways/' + path, {method, body: body ? JSON.stringify(body) : undefined});
      if (path === 'bind-cli' || path === 'rebind-cli') {
        state.gatewayBindModal = null;
        // 显式勾选立即激活新绑定账号时，解除同引擎旧固定锁，避免底栏文案与新激活目录割裂。
        if (body?.activate && body?.engine && state.selectedEngine === body.engine && state.selectedAccountMode === 'fixed' && typeof rememberMainAccount === 'function') {
          rememberMainAccount(body.engine, 'auto', '');
        }
      }
      applyGatewayResult(res);
      clearKey = body?.source === 'sub2api';
      state.gatewayError = res.warning || '';
      showToast(res.warning || success);
      return true;
    } catch (err) {
      state.gatewayError = err.message || '网关操作失败';
      showToast(state.gatewayError);
      return false;
    } finally {
      state.gatewayBusy = false;
      redrawGatewayDiscover(clearKey);
    }
  }

  // 提交网关表单：返回是否成功，成功时重置表单基线并给出已保存提示。
  async function submitGatewayForm(form, opts = {}) {
    const fields = form.elements, kind = form.dataset.gwForm;
    let ok = false;
    if (kind === 'bind') {
      const d = state.gatewayBindModal;
      if (!d) return false;
      const nameVal = (fields.namedItem ? fields.namedItem('name')?.value : fields.name?.value) || d.name || '';
      const activate = Boolean(fields.activate?.checked);
      if (d.mode === 'rebind') {
        const toEngine = fields.engine.value;
        ok = await gatewayMutation('rebind-cli', 'POST', {from_engine: d.from_engine, from_account: d.from_account,
          to_engine: toEngine, model: (fields.model?.value || d.model || '').trim(), name: nameVal.trim(), activate},
          '已换绑到 ' + (gatewayEngines[toEngine] || toEngine));
        const panel = $('accountPanel');
        if (ok && panel && accountPanelVisible(panel) && panel.dataset.engine === d.from_engine) {
          accountPanel(toEngine, engineGroup(toEngine));
        }
      } else {
        ok = await gatewayMutation('bind-cli', 'POST', {provider_id: d.provider_id, engine: fields.engine.value,
          model: (fields.model?.value || d.model || '').trim(), name: nameVal.trim(), activate}, 'CLI 账号已挂载');
      }
    } else {
      const body = {source: kind, protocol: fields.protocol.value};
      if (kind === 'magpie') {
        body.key_id = fields.key_id?.value || '';
        body.endpoint_mode = fields.endpoint_mode?.value || 'local';
      } else {
        Object.assign(body, {group_id: fields.group_id?.value || '', endpoint_mode: fields.endpoint_mode?.value || 'local'});
        if (fields.key_source.value === 'reuse') {
          body.reuse_provider_id = fields.reuse_provider_id?.value || form.querySelector('[name="reuse_provider_id"]:checked')?.value;
          // 复用渠道未选择属于校验失败，直接返回 false。
          if (!body.reuse_provider_id) { showToast('请选择要复用的渠道'); return false; }
        } else body.api_key = fields.api_key.value.trim();
      }
      ok = await gatewayMutation('import', 'POST', body, '网关渠道已导入');
    }
    if (ok) {
      if (typeof resetSettingsFormBaseline === 'function') resetSettingsFormBaseline(form);
      if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已保存');
    }
    return ok;
  }

  async function gatewayAction(button) {
    const {gwAction, provider, engine, account} = button.dataset;
    if (gwAction === 'settings') { resetUsageWorkbenchShell(); openCustomManagerSheet(); return; }
    const refreshAccountPanel = engine => {
      const panel = $('accountPanel');
      if (panel && accountPanelVisible(panel) && (!engine || panel.dataset.engine === engine)) {
        refreshAccountRows(panel, engineGroup(panel.dataset.engine));
      }
    };
    if (gwAction === 'bind') {
      const p = state.customProviders.find(row => row.id === provider);
      state.gatewayBindModal = p ? {mode: 'bind', provider_id: p.id, engine: compatibleGatewayEngines(p.protocol)[0][0], model: p.default_model || p.models?.[0] || '', name: p.name.slice(0, 48), activate: true} : null;
      redrawGatewaySaved();
      return;
    }
    if (gwAction === 'rebind') {
      const binding = state.gatewayBindings?.[engine]?.[account];
      const p = state.customProviders.find(row => row.id === (provider || binding?.provider_id)) ||
        (binding ? {id: binding.provider_id, name: binding.provider_name, protocol: binding.protocol, models: binding.models || [binding.model].filter(Boolean), default_model: binding.model} : null);
      const otherEngines = p ? compatibleGatewayEngines(p.protocol).filter(([id]) => id !== engine) : [];
      state.gatewayBindModal = p && otherEngines.length ? {mode: 'rebind', provider_id: p.id, from_engine: engine, from_account: account,
        engine: otherEngines[0][0], model: binding?.model || p.default_model || p.models?.[0] || '',
        name: (binding?.name || p.name || '网关账号').slice(0, 48), activate: true} : null;
      redrawGatewaySaved();
      refreshAccountPanel(engine);
      return;
    }
    if (gwAction === 'cancel-bind') {
      state.gatewayBindModal = null;
      redrawGatewaySaved();
      refreshAccountPanel();
      return;
    }
    if (state.gatewayBusy) return;
    if (gwAction === 'discover') await loadGatewayDiscover(true);
    if (gwAction === 'sync') await gatewayMutation('sync/' + encodeURIComponent(provider), 'POST', null, '渠道模型已同步');
    if (gwAction === 'unbind') {
      const ok = await gatewayMutation('bind-cli/' + encodeURIComponent(engine) + '/' + encodeURIComponent(account), 'DELETE', null, 'CLI 账号已解绑');
      if (ok) refreshAccountPanel(engine);
    }
  }

  let usageQuotasRefreshedTimer = null;
  let usageCooldownsRefreshTimer = null;
  let usageCooldownRefreshContext = null;
  // refreshUsageView 的轻快照分支会复用同一个在途 Promise；按 Promise 去重，确保每次实际请求只通知一次。
  const usageCooldownRefreshFlights = new WeakSet();
  function scheduleUsageCooldownRefresh(msg = {}) {
    // 429 冷却落库后只补读已落盘的配额快照；事件突发时合并，并由用量模块维持单飞。
    usageCooldownRefreshContext = {
      engine: msg.engine || null,
      account: msg.account || null,
      model: msg.model || null,
    };
    if (usageCooldownsRefreshTimer && typeof clearTimeout === 'function') clearTimeout(usageCooldownsRefreshTimer);
    usageCooldownsRefreshTimer = setTimeout(() => {
      usageCooldownsRefreshTimer = null;
      const notifyComposerQuota = context => {
        const composerQuota = typeof globalThis !== 'undefined' ? globalThis.CrewDeckComposerQuota
          : (typeof window !== 'undefined' ? window.CrewDeckComposerQuota : null);
        if (typeof composerQuota?.render === 'function') composerQuota.render();
        const doc = typeof document !== 'undefined' ? document : null;
        const CustomEventCtor = typeof CustomEvent === 'function' ? CustomEvent
          : (typeof window !== 'undefined' ? window.CustomEvent : null);
        if (doc && typeof doc.dispatchEvent === 'function' && typeof CustomEventCtor === 'function') {
          doc.dispatchEvent(new CustomEventCtor('crewdeck:quota-updated', { detail: context }));
        }
      };
      const context = usageCooldownRefreshContext;
      if (typeof refreshUsageView !== 'function') {
        notifyComposerQuota(context);
        return;
      }
      // 轻快照不推进请求序号、不改按钮反馈，也不等待统计页的 analytics_only 请求。
      let refreshPromise;
      try {
        refreshPromise = Promise.resolve(refreshUsageView(false, false, false, true));
      } catch (_) {
        notifyComposerQuota(context);
        return;
      }
      // async 函数会把复用flight包装成新的外层 Promise；以内层在途 Promise 作为去重键。
      const flightPromise = state?.usageQuotaBackfill?.promise;
      const notificationKey = flightPromise && typeof flightPromise === 'object' ? flightPromise : refreshPromise;
      if (usageCooldownRefreshFlights.has(notificationKey)) return;
      usageCooldownRefreshFlights.add(notificationKey);
      void refreshPromise.catch(() => {}).finally(() => notifyComposerQuota(context));
    }, 250);
  }
  function handleUsageEvent(msg) {
    // 后端每轮/单引擎预取完成后只广播单张卡片：局部合并，不再重拉完整汇总。
    if (msg.type === 'usage_quota_updated') {
      if (typeof applyQuotaCardUpdate === 'function' && msg.engine && msg.card) {
        applyQuotaCardUpdate(msg.engine, msg.card);
      }
      return true;
    }
    // 后端 SWR/异步流式强刷完成一个引擎后推送：弹窗打开时节流静默补齐最新卡片。
    if (msg.type === 'usage_quotas_refreshed') {
      state.usageStale = true;
      const manualRefreshing = usageFeedback?.phase === 'busy' || Boolean(usageLoad?.force);
      if (usageVisible() && !manualRefreshing) {
        if (usageQuotasRefreshedTimer && typeof clearTimeout === 'function') clearTimeout(usageQuotasRefreshedTimer);
        usageQuotasRefreshedTimer = setTimeout(() => {
          usageQuotasRefreshedTimer = null;
          if (!usageVisible()) return;
          // 「✓ 刷新完成」展示期也允许回填；仅占用 busy 或仍在远端强刷时让路。
          if (usageFeedback?.phase === 'busy' || usageLoad?.force) return;
          // 已落盘的轻快照：跳过 36 个远端配额请求与 SQLite 统计，且不改变按钮反馈。
          if (typeof refreshUsageView === 'function') void refreshUsageView(false, false, false, true);
        }, msg.forced === true ? 180 : 400);
      } else if (manualRefreshing) {
        // 强刷 busy 期间保持不立即排定时器，仅把工作台流式广播记到在途请求上待收尾后回填。
        if (typeof window !== 'undefined' && typeof window.noteWorkbenchStreamQuotaRefreshed === 'function') {
          window.noteWorkbenchStreamQuotaRefreshed(msg.forced === true);
        }
      }
      return true;
    }
    if (msg.type !== 'usage_updated') return false;
    // 每轮结束只把统计标为过期，不后台拉配额；面板可见时按节流静默补拉轻量 analytics_only。
    state.usageStale = true;
    state.usageAnalyticsStale = true;
    if (msg.cooldowns_changed === true) scheduleUsageCooldownRefresh(msg);
    if (usageVisible() && (state.usageTab === 'analytics' || $('sheetBody')?.querySelector?.('[data-usage-workbench]'))) {
      if (typeof scheduleUsageAnalyticsRefresh === 'function') {
        scheduleUsageAnalyticsRefresh();
      } else {
        state.usageAnalyticsStale = false;
        if (typeof refreshUsageAnalyticsOnly === 'function') void refreshUsageAnalyticsOnly();
        else if (typeof refreshUsageView === 'function') void refreshUsageView(true, false, false);
      }
    }
    return true;
  }

  let sideFilterBranch = '', sideFilterBeside = false;
  const sideFilterClamp = (value, min, max) => Math.max(min, Math.min(max, value));
  function placeSideFilter() {
    const pop = $('sideFilterPopover'), anchor = $('sideGroupModeBtn');
    if (!pop || pop.hidden || !anchor.getBoundingClientRect) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.right <= 0 || rect.width <= 0) { closeSideFilter(); return; }
    const v = window.visualViewport, pad = 8, gap = 6;
    const left = (v?.offsetLeft || 0) + pad, top = (v?.offsetTop || 0) + pad;
    const right = left + (v?.width || window.innerWidth) - 2 * pad;
    const bottom = top + (v?.height || window.innerHeight) - 2 * pad;
    const main = $('sideFilterMain'), choices = $('sideFilterChoices');
    const width = Math.min(254, Math.max(0, right - left));
    const x = sideFilterClamp(rect.right - width, left, right - width);
    sideFilterBeside = right - (x + width) >= 176;
    if (sideFilterBranch) {
      const slot = $(sideFilterBranch === 'group' ? 'sideFilterGroupSlot' : 'sideFilterSortSlot');
      const target = sideFilterBeside ? pop : slot;
      if (choices.parentElement !== target) target.append(choices);
      choices.classList.toggle('is-inline', !sideFilterBeside);
      choices.style.width = sideFilterBeside ? '170px' : '';
      choices.style.maxHeight = sideFilterBeside ? Math.max(0, bottom - top) + 'px' : '';
    }
    Object.assign(main.style, {width:width + 'px',maxHeight:Math.max(0, bottom - top) + 'px'});
    const h = main.offsetHeight, below = rect.bottom + gap, above = rect.top - gap - h;
    const y = sideFilterClamp(below + h > bottom && above >= top ? above : below, top, bottom - h);
    Object.assign(pop.style, {left:x + 'px',top:y + 'px'});
    if (sideFilterBranch && sideFilterBeside) {
      const row = $(sideFilterBranch === 'group' ? 'sideFilterGroup' : 'sideFilterSort');
      Object.assign(choices.style, {left:x + width + gap + 'px',top:sideFilterClamp(row.getBoundingClientRect().top, top, bottom - choices.offsetHeight) + 'px'});
    }
  }
  function syncSideFilterUI(counts) {
    const group = effectiveSidebarGroupBy(), sort = effectiveSidebarSortBy();
    const label = sidebarGroups.find(([key]) => key === group)[1];
    const pc = state.sideScope === 'pc', archived = archivedOnly();
    const text = (id, value) => { const node = $(id); if (node && node.textContent !== value) node.textContent = value; };
    text('sideFolderHeading', group === 'none' ? '全部对话' : group === 'project' && pc ? '本机项目' : label);
    text('sideGroupModeLabel', label);
    text('sideFilterGroupValue', label);
    text('sideFilterSortValue', sidebarSorts.find(([key]) => key === sort)[1]);
    const add = $('sideAddFolderBtn');
    if (add) add.hidden = pc;
    const toggle = $('sideGroupModeBtn');
    toggle?.setAttribute('aria-label', '侧栏筛选：' + label);
    const status = runningOnly ? 'running' : inboxOnly && !pc ? 'inbox' : doneOnly ? 'done' : '';
    toggle?.classList?.toggle('has-filter', Boolean(archived || status));
    const arch = $('sideArchivedOnly');
    if (arch) {
      arch.disabled = pc;
      arch.setAttribute('aria-checked', String(archived));
    }
    const note = $('sideArchiveNote');
    if (note) note.hidden = !pc;
    if (counts) {
      const bar = $('sideActiveFilterBar'), chips = $('sideActiveFilterChips'), badge = $('sideAdvancedCount');
      if (bar) bar.hidden = !archived && !status;
      if (chips) {
        const labels = {running:'运行中',inbox:'需处理',done:'已完成'};
        const chip = (name, n) => `<span class="side-active-chip">${name} ${n}</span>`;
        const html = (archived ? chip('仅已归档', visibleCloudThreads().length) : '') + (status ? chip(labels[status], counts[status]) : '');
        if (chips.innerHTML !== html) chips.innerHTML = html;
      }
      if (badge) {
        const total = counts.running + counts.inbox + counts.done;
        badge.hidden = !total && !status;
        text('sideAdvancedCount', total ? String(total) : '•');
      }
    }
    placeSideFilter();
  }
  function setSideFilterBranch(branch, focus = false) {
    sideFilterBranch = branch;
    const choices = $('sideFilterChoices');
    $('sideFilterGroup').setAttribute('aria-expanded', String(branch === 'group'));
    $('sideFilterSort').setAttribute('aria-expanded', String(branch === 'sort'));
    choices.hidden = !branch;
    if (branch) {
      const group = branch === 'group';
      choices.setAttribute('aria-label', group ? '分组方式' : '排序方式');
      const selected = group ? effectiveSidebarGroupBy() : effectiveSidebarSortBy();
      choices.innerHTML = (group ? sidebarGroups : sidebarSorts).map(([value,label]) =>
        `<button type="button" class="side-filter-row" data-side-option="${value}" aria-pressed="${value === selected}"><span>${label}</span><span aria-hidden="true">${value === selected ? '✓' : ''}</span></button>`).join('');
    }
    placeSideFilter();
    if (focus && branch) choices.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
  }
  function closeSideFilter(focus = false) {
    const pop = $('sideFilterPopover');
    if (!pop || pop.hidden !== false) return false;
    pop.hidden = true;
    const button = $('sideGroupModeBtn');
    button.setAttribute('aria-expanded', 'false');
    if (focus) button.focus?.({preventScroll:true});
    return true;
  }
  function bindSideFilter() {
    const pop = $('sideFilterPopover'), trigger = $('sideGroupModeBtn');
    if (!pop || !trigger) return;
    const advanced = $('sideFilterAdvanced'), body = $('sideFilterAdvancedBody');
    const setAdvanced = open => {
      body.hidden = !open;
      advanced.setAttribute('aria-expanded', String(open));
      placeSideFilter();
    };
    trigger.addEventListener('click', () => {
      if (closeSideFilter()) return;
      pop.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      setSideFilterBranch('');
      setAdvanced(Boolean(runningOnly || inboxOnly || doneOnly));
      syncSideFilterUI();
      $('sideFilterGroup').focus?.({preventScroll:true});
    });
    for (const id of ['sideFilterGroup','sideFilterSort']) {
      const row = $(id);
      row.addEventListener('pointerenter', event => {
        if (sideFilterBeside && event.pointerType === 'mouse' && sideFilterBranch !== row.dataset.sideChoice) setSideFilterBranch(row.dataset.sideChoice);
      });
      row.addEventListener('click', () => setSideFilterBranch(!sideFilterBeside && sideFilterBranch === row.dataset.sideChoice ? '' : row.dataset.sideChoice, true));
    }
    $('sideFilterChoices').addEventListener('click', event => {
      const value = event.target.closest('[data-side-option]')?.dataset.sideOption;
      const group = sideFilterBranch === 'group';
      if (!sidebarChoice(group ? sidebarGroups : sidebarSorts, value)) return;
      saveUiPrefs(group ? sidebarGroupPatch(value) : {sidebar_sort_by:value});
      closeSideFilter(true);
      renderThreads();
    });
    $('sideArchivedOnly').addEventListener('click', () => {
      if (state.sideScope === 'pc') return;
      saveUiPrefs({sidebar_archived_only:!archivedOnly()});
      resetQuickFilterRows();
      renderThreads();
    });
    advanced.addEventListener('click', () => { setSideFilterBranch(''); setAdvanced(body.hidden); });
    $('sideClearFilters').addEventListener('click', () => {
      runningOnly = inboxOnly = doneOnly = false;
      resetQuickFilterRows();
      if (archivedOnly()) saveUiPrefs({sidebar_archived_only:false});
      renderThreads();
      trigger.focus?.({preventScroll:true});
    });
    document.addEventListener('pointerdown', event => {
      if (!pop.hidden && !pop.contains(event.target) && !trigger.contains(event.target)) closeSideFilter();
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !closeSideFilter(true)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    const resize = () => {
      if (floatingSidebar() && !$('sidebar').classList.contains('is-mobile-open')) closeSideFilter();
      else placeSideFilter();
    };
    window.addEventListener('resize', resize);
    $('sidebar').addEventListener('transitionend', event => { if (event.target === $('sidebar')) placeSideFilter(); });
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', placeSideFilter);
  }

  async function confirmSidebarDelete(button, id, fromMenu = false) {
    if (!button.classList.contains('confirm-del')) {
      const label = button.innerHTML;
      button.classList.add('confirm-del');
      button.textContent = '确认删除？';
      setTimeout(() => { button.classList.remove('confirm-del'); button.innerHTML = label; }, 3000);
      return;
    }
    button.disabled = true;
    try {
      await apiFetch(`/api/threads/${encodeURIComponent(id)}`, {method:'DELETE'});
      // 删除会话成功后同步清理内存与持久化详情缓存
      const delPath = '/api/threads/' + encodeURIComponent(id);
      if (typeof evictDetailCache === 'function') evictDetailCache(delPath);
      else if (typeof detailCache !== 'undefined') detailCache.delete(delPath);
      if (fromMenu) closeSheet();
      if (typeof clearBranchFileDraft === 'function') clearBranchFileDraft(id);
      if (side?.thread.id === id || side?.thread.parent_thread_id === id) closeBranch();
      state.threads = state.threads.filter(t => t.id !== id);
      for (const t of state.threads) if (t.parent_thread_id === id) t.parent_thread_id = null;
      const patch = {};
      if (isThreadArchived(id)) patch.archived_threads = state.uiPrefs.archived_threads.filter(key => key !== id);
      if (state.uiPrefs.sidebar_manual_order.includes(id)) patch.sidebar_manual_order = state.uiPrefs.sidebar_manual_order.filter(key => key !== id);
      if (Object.keys(patch).length) saveUiPrefs(patch);
      if (state.activeThreadId === id) await startFreshCanvas();
      else renderThreads();
    } catch (err) { showToast(err.message); }
    finally { button.disabled = false; }
  }

  // 异步保存/删除回调只在用户仍停留在同一设置页且弹窗未关闭时刷新折叠区，
  // 避免请求返回时把已切页或已关闭弹窗的用户强行拉回原页签。
  function refreshSettingsFold(tab, foldId) {
    if (!$('sheetOverlay')?.hidden && $('settingsPane')?.dataset.tab === tab) {
      openSettingsSheet(tab);
      const fold = $(foldId);
      if (fold) fold.open = true;
    }
  }

  // 设置页通用表单保存：校验拦截或异常返回 false；成功后重置基线、按需刷新折叠区并提示已保存。
  async function submitSettingsSimpleForm(form, opts, save) {
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const ok = await save();
      if (ok === false) return false;
      if (typeof resetSettingsFormBaseline === 'function') resetSettingsFormBaseline(form);
      if (!opts.skipRefresh) refreshSettingsFold(opts.tab, opts.fold);
      if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已保存');
      return true;
    } catch (err) {
      showToast(err.message || '保存失败');
      return false;
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  // 统一处理设置页已知表单提交，返回是否保存成功；opts.skipRefresh 为真时跳过界面重绘。
  async function submitSettingsKnownForm(form, opts = {}) {
    const skipRefresh = Boolean(opts && opts.skipRefresh);
    // 限额表单通过版本号是否变化判断保存结果。
    if (form.dataset.budgetSave) {
      const prevRev = typeof providerBudgetRevision === 'number' ? providerBudgetRevision : -1;
      await saveProviderBudgetForm(form);
      const ok = prevRev < 0 || providerBudgetRevision !== prevRev;
      if (ok && typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('限额已保存');
      if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
      return ok;
    }
    // 网关表单交给 submitGatewayForm，内部已处理基线与提示。
    if (form.dataset.gwForm) return await submitGatewayForm(form, opts);

    if (form.hasAttribute('data-wb-translate-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'general', fold: 'translateConfigFold'}, async () => {
        const fields = form.elements;
        const translate_mode = (fields.translate_mode?.value || '').trim();
        const translate_provider = (fields.translate_provider?.value || '').trim();
        const translate_model = (fields.translate_model?.value || '').trim();
        const translate_exit = (fields.translate_exit?.value || '').trim();
        const res = await apiFetch('/api/settings/workbench-customization', {
          method: 'POST',
          body: JSON.stringify({ translate_mode, translate_provider, translate_model, translate_exit })
        });
        state.workbenchCustomization = res.workbench_customization || state.workbenchCustomization;
        showToast('思考翻译配置已保存');
        return true;
      });
    }
    if (form.hasAttribute('data-custom-exit-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'network', fold: 'customExitsFold'}, async () => {
        const fields = form.elements;
        const id = (fields.id?.value || '').trim();
        const name = (fields.name?.value || '').trim();
        const mode = (fields.mode?.value || '').trim();
        const upstream_host = (fields.upstream_host?.value || '').trim();
        const upstream_port = (fields.upstream_port?.value || '').trim();
        if (!id) {
          showToast('请填写出口 ID');
          return false;
        }
        const payload = { id, name: name || id, mode: mode || 'socks5' };
        if (payload.mode !== 'direct') {
          const port = Number(upstream_port);
          if (!upstream_host || !Number.isInteger(port) || port < 1 || port > 65535) {
            showToast('代理模式须填写有效主机与端口');
            return false;
          }
          payload.upstream_host = upstream_host;
          payload.upstream_port = port;
        }
        const res = await apiFetch('/api/settings/exits', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        state.exits = res.exits || state.exits;
        state.customExits = res.custom_exits || {};
        syncControlsUI();
        showToast('出口配置已保存');
        return true;
      });
    }
    if (form.hasAttribute('data-model-meta-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'auth', fold: 'modelMetadataFold'}, async () => {
        const fields = form.elements;
        const model_id = (fields.model_id?.value || '').trim();
        if (!model_id) {
          showToast('请填写模型 ID');
          return false;
        }
        const payload = { model_id };
        // 数值字段留空表示沿用原值；context_window 与 max_tokens 取正整数，单价取非负数。
        const setNum = (key, input, integer) => {
          const raw = (input?.value || '').trim();
          if (!raw) return;
          let value = Number(raw);
          if (!Number.isFinite(value) || value < 0) return;
          if (integer) value = Math.round(value);
          payload[key] = value;
        };
        setNum('context_window', fields.context_window, true);
        setNum('max_tokens', fields.max_tokens, true);
        setNum('in_per_1m', fields.in_per_1m, false);
        setNum('cache_per_1m', fields.cache_per_1m, false);
        setNum('out_per_1m', fields.out_per_1m, false);
        // 后端只接受 reasoning 与 input 两个能力键，图片能力并入 input 数组。
        payload.reasoning = Boolean(fields.reasoning?.checked);
        payload.input = fields.image?.checked ? ['text', 'image'] : ['text'];
        const res = await apiFetch('/api/settings/model-metadata', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        state.modelMetadataOverrides = res.overrides || {};
        if (res.context_windows) state.contextWindows = res.context_windows;
        // 保存单价覆盖后同步后端有效费率并清空阶段指标缓存，避免旧费率继续展示。
        if (res.model_pricing && typeof res.model_pricing === 'object') state.modelPricing = res.model_pricing;
        if (typeof invalidateStageCache === 'function') invalidateStageCache();
        syncControlsUI();
        showToast('模型元数据已保存');
        return true;
      });
    }
    if (form.hasAttribute('data-local-gw-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'auth', fold: 'localGatewaysFold'}, async () => {
        const fields = form.elements;
        const name = (fields.name?.value || '').trim();
        const url = (fields.url?.value || '').trim();
        const protocol = (fields.protocol?.value || '').trim();
        if (!url) {
          showToast('请填写网关地址');
          return false;
        }
        // 生成符合 ^[a-z0-9][a-z0-9_-]{0,31}$ 的稳定 ID，冲突时覆盖旧项。
        let base = (name || url).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+|_+$/g, '').slice(0, 28);
        if (!base) base = 'gw_' + Date.now().toString(36);
        const nextList = (state.localGateways || []).filter((item) => item && item.id !== base);
        nextList.push({ id: base, name: name || base, url, protocol: protocol || 'openai', enabled: true });
        const res = await apiFetch('/api/settings/local-gateways', {
          method: 'POST',
          body: JSON.stringify({ local_gateways: nextList })
        });
        state.localGateways = res.local_gateways || [];
        state.gatewayPluginConfig = res.gateway_plugin_config || state.gatewayPluginConfig;
        state.gatewayDiscover = null;
        showToast('本机网关已添加');
        return true;
      });
    }
    if (form.hasAttribute('data-gw-plugin-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'auth', fold: 'localGatewaysFold'}, async () => {
        const fields = form.elements;
        const panel_url = (fields.panel_url?.value || '').trim();
        const panel_host = (fields.panel_host?.value || '').trim();
        const sub2api_admin_user = (fields.sub2api_admin_user?.value || '').trim();
        const res = await apiFetch('/api/settings/local-gateways', {
          method: 'POST',
          body: JSON.stringify({ gateway_plugin_config: { panel_url, panel_host, sub2api_admin_user } })
        });
        state.gatewayPluginConfig = res.gateway_plugin_config || {};
        state.gatewayDiscover = null;
        showToast('网关插件配置已保存');
        return true;
      });
    }
    if (form.hasAttribute('data-wb-custom-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'system', fold: 'workbenchCustomFold'}, async () => {
        const fields = form.elements;
        const admin_panel_url = (fields.admin_panel_url?.value || '').trim();
        // 每行 name=rel_path，构建后端要求的映射对象。
        const extra_skill_dirs = {};
        for (const rawLine of (fields.extra_skill_dirs?.value || '').split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          const idx = line.indexOf('=');
          const k = idx >= 0 ? line.slice(0, idx).trim() : '';
          const v = idx >= 0 ? line.slice(idx + 1).trim() : '';
          if (idx <= 0 || !k || !v) throw new Error('外部技能目录格式应为每行 name=rel_path');
          extra_skill_dirs[k] = v;
        }
        const extra_auth_domains = (fields.extra_auth_domains?.value || '')
          .split(/[\n,，]+/).map((item) => item.trim()).filter(Boolean);
        // 每行 alias=engine[:model]，同样构建映射对象。
        const subagent_aliases = {};
        for (const rawLine of (fields.subagent_aliases?.value || '').split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          const idx = line.indexOf('=');
          const k = idx >= 0 ? line.slice(0, idx).trim() : '';
          const v = idx >= 0 ? line.slice(idx + 1).trim() : '';
          if (idx <= 0 || !k || !v) throw new Error('子代理别名格式应为每行 alias=engine[:model]');
          subagent_aliases[k] = v;
        }
        const res = await apiFetch('/api/settings/workbench-customization', {
          method: 'POST',
          body: JSON.stringify({ admin_panel_url, extra_skill_dirs, extra_auth_domains, subagent_aliases })
        });
        state.workbenchCustomization = res.workbench_customization || state.workbenchCustomization;
        state.adminPanelUrl = typeof res.admin_panel_url === 'string' ? res.admin_panel_url : '';
        showToast('高级配置已保存');
        return true;
      });
    }
    if (form.hasAttribute('data-pty-login-form')) {
      return submitSettingsSimpleForm(form, {skipRefresh, tab: 'system', fold: 'workbenchCustomFold'}, async () => {
        const fields = form.elements;
        const id = (fields.id?.value || '').trim();
        const label = (fields.label?.value || '').trim();
        const cmd = (fields.cmd?.value || '').trim();
        const exit_id = (fields.exit_id?.value || '').trim();
        if (!id || !label || !cmd) {
          showToast('请填写 ID、按钮名与登录命令');
          return false;
        }
        const nextList = (state.workbenchCustomization?.custom_pty_logins || []).filter((item) => item && item.id !== id);
        nextList.push({ id, label, cmd, exit_id });
        const res = await apiFetch('/api/settings/workbench-customization', {
          method: 'POST',
          body: JSON.stringify({ custom_pty_logins: nextList })
        });
        state.workbenchCustomization = res.workbench_customization || state.workbenchCustomization;
        renderPtyLoginMenu();
        showToast('已添加终端快捷登录');
        return true;
      });
    }
    if (form.id === 'customProviderForm') return await saveProviderWithMount(form, opts);
    if (form.id === 'passForm') {
      const errBox = $('authFormErr');
      const saveBtn = $('authSaveBtn');
      if (errBox) errBox.hidden = true;
      const username = $('authUserInp') ? $('authUserInp').value.trim() : (state.authInfo?.username || '');
      const currentPassword = $('curPassInp') ? $('curPassInp').value : '';
      const newPassword = $('passInp') ? $('passInp').value : '';
      // 已设密码时必须校验当前密码，缺失则拦截并返回 false。
      if (state.hasPasscode && !currentPassword) {
        if (errBox) {
          errBox.textContent = '修改账号或密码前请先输入当前密码';
          errBox.hidden = false;
        }
        $('curPassInp')?.focus();
        return false;
      }
      if (saveBtn) saveBtn.disabled = true;
      try {
        const res = await apiFetch('/api/auth/credentials', {
          method: 'POST',
          body: JSON.stringify({
            username,
            password: newPassword,
            current_password: currentPassword
          })
        });
        state.hasPasscode = Boolean(res.has_password || res.has_passcode);
        if (res.auth) state.authInfo = Object.assign({}, state.authInfo, res.auth);
        // 仅重采安全区基线，避免把同页其他正在编辑的表单重置为干净态。
        if (!skipRefresh) {
          const bodyBox = $('securityPaneBody');
          if (bodyBox && typeof securityContent === 'function') bodyBox.innerHTML = securityContent();
          if (bodyBox && typeof captureSettingsBaselines === 'function') captureSettingsBaselines(bodyBox, { force: true });
        } else if (typeof resetSettingsFormBaseline === 'function') {
          resetSettingsFormBaseline(form);
        }
        if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
        if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已保存');
        showToast(state.hasPasscode ? '管理员账号密码已保存，其他设备已自动下线' : '已更新访问设置');
        return true;
      } catch (err) {
        if (errBox) {
          errBox.textContent = err.message || '保存失败';
          errBox.hidden = false;
        }
        return false;
      } finally {
        if (saveBtn && saveBtn.isConnected) saveBtn.disabled = false;
      }
    }
    // 其余表单保持原有行为。
    if (form.id === 'customModelForm') {
      const val = $('customModelInp').value.trim();
      const eng = form.querySelector('[data-custom-eng]').getAttribute('data-custom-eng');
      commitModel(eng,val,'');
      return true;
    }
    if (form.id === 'glmKeyForm') {
      const keyVal = $('glmKeyInp').value.trim();
      const res = await apiFetch('/api/providers/glm-key', {
        method: 'POST',
        body: JSON.stringify({ account: keyDraft.account, api_key: keyVal, site: state.glmDraftSite })
      });
      state.glmConfig = res.glm_config;
      if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
      replaceEngines(res.engines || state.engines);
      invalidateUsageSnapshot();
      syncControlsUI();
      openSettingsSheet('auth');
      refreshOverview();
      return true;
    }
    if (form.id === 'kimiKeyForm') {
      const keyVal = $('kimiKeyInp').value.trim();
      const res = await apiFetch('/api/providers/kimi-key', {
        method: 'POST',
        body: JSON.stringify({ account: keyDraft.account, api_key: keyVal })
      });
      state.kimiConfig = res.kimi_config;
      if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
      replaceEngines(res.engines || state.engines);
      invalidateUsageSnapshot();
      syncControlsUI();
      openSettingsSheet('auth');
      refreshOverview();
      return true;
    }
    if (form.id === 'addWsForm') {
      const p = $('wsPathInp').value.trim();
      const n = $('wsNameInp') ? $('wsNameInp').value.trim() : '';
      await submitWorkspaceAddition(p, n);
      return true;
    }
    return false;
  }

  // 判断表单是否由 submitSettingsKnownForm 处理，其余表单完全放行。
  function isBodyKnownSubmitForm(form) {
    if (!form || !form.dataset) return false;
    return Boolean(form.dataset.budgetSave || form.dataset.gwForm
      || form.hasAttribute('data-wb-translate-form') || form.hasAttribute('data-custom-exit-form')
      || form.hasAttribute('data-model-meta-form') || form.hasAttribute('data-local-gw-form')
      || form.hasAttribute('data-gw-plugin-form') || form.hasAttribute('data-wb-custom-form')
      || form.hasAttribute('data-pty-login-form')
      || ['customProviderForm','passForm','customModelForm','glmKeyForm','kimiKeyForm','addWsForm'].includes(form.id));
  }

  // 刷新草稿携带会话作用域，防止本机会话与云端会话之间张冠李戴。
  function reloadDraftScope() {
    if (typeof state !== 'undefined' && state?.activePcSessionId) return { scope: 'pc', id: String(state.activePcSessionId) };
    return { scope: 'cloud', id: String(state?.activeThreadId || '') };
  }

  function flushReloadDraft() {
    const input = $('promptInput');
    if (!input) return null;
    const target = reloadDraftScope();
    const draft = {
      scope: target.scope, id: target.id, text: String(input.value || ''),
      tid: target.id, // 兼容旧恢复器与既有调试工具
      ts: Date.now()
    };
    try { sessionStorage.setItem('tailai_reload_draft_v1', JSON.stringify(draft)); } catch (_) {}
    return draft;
  }

  function hasUnsentAttachments() {
    // 附件是 60_composer_commands.js 的内存状态；通过其渲染的稳定列表检测，不侵入该模块。
    const list = $('attachmentList');
    return Boolean(list && Array.from(list.children).some(node => node.tagName === 'BUTTON'));
  }

  // 操作按钮的即时态与完成态：保存原内容，完成态短暂展示后淡回，失败态保留到下次重试。
  const operationButtonOriginals = new WeakMap();
  const operationButtonTimers = new WeakMap();
  const feedbackSpinner = '<span class="mc-feedback-spin" aria-hidden="true"></span>';

  // 判定是否为固定尺寸纯图标按钮，禁止在状态切换时被硬塞文字导致折行裁切。
  function isFixedIconOnlyButton(button) {
    if (!button) return false;
    return button.dataset?.iconOnly === '1'
      || button.getAttribute?.('data-icon-only') === '1'
      || Boolean(button.classList?.contains?.('usage-icon-btn'))
      || Boolean(button.classList?.contains?.('mcb-icon-btn'))
      || Boolean(button.classList?.contains?.('ghost-icon-btn'));
  }

  function sharedIconButtonFeedback() {
    if (typeof globalThis !== 'undefined' && typeof globalThis.IconButtonFeedback?.setBusy === 'function') return globalThis.IconButtonFeedback;
    if (typeof window !== 'undefined' && typeof window.IconButtonFeedback?.setBusy === 'function') return window.IconButtonFeedback;
    return null;
  }

  function rememberOperationButton(button, idleHtml) {
    if (!button || operationButtonOriginals.has(button)) return;
    operationButtonOriginals.set(button, {
      html: idleHtml === undefined ? button.innerHTML : idleHtml,
      title: button.getAttribute('title'), ariaLabel: button.getAttribute('aria-label'),
      minWidth: button.style?.minWidth ?? '',
    });
  }

  function resetOperationButton(button) {
    if (!button) return;
    const shared = sharedIconButtonFeedback();
    if (shared && isFixedIconOnlyButton(button)) {
      shared.restore(button);
      return;
    }
    const timer = operationButtonTimers.get(button);
    if (timer) clearTimeout(timer);
    operationButtonTimers.delete(button);
    const original = operationButtonOriginals.get(button);
    if (original) {
      button.innerHTML = original.html;
      if (original.title == null) button.removeAttribute('title'); else button.setAttribute('title', original.title);
      if (original.ariaLabel == null) button.removeAttribute('aria-label'); else button.setAttribute('aria-label', original.ariaLabel);
      if (button.style) button.style.minWidth = original.minWidth || '';
      operationButtonOriginals.delete(button);
    }
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.classList.remove('is-feedback-ok', 'is-feedback-error', 'is-spinning', 'mc-feedback-swap');
  }

  function lockButtonWidthForStateSwitch(button) {
    if (!button?.style || button.classList?.contains?.('ghost-icon-btn') || isFixedIconOnlyButton(button)) return;
    const width = Math.ceil(Number(button.getBoundingClientRect?.().width || button.offsetWidth || 0));
    if (width > 0 && !button.style.minWidth) button.style.minWidth = `${width}px`;
  }

  function setOperationBusy(button, text, idleHtml) {
    if (!button) return;
    rememberOperationButton(button, idleHtml);
    const shared = sharedIconButtonFeedback();
    if (shared && isFixedIconOnlyButton(button)) {
      shared.setBusy(button, { busyTitle: text });
      return;
    }
    const timer = operationButtonTimers.get(button);
    if (timer) clearTimeout(timer);
    operationButtonTimers.delete(button);
    button.classList.remove('is-feedback-ok', 'is-feedback-error', 'mc-feedback-swap');
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (isFixedIconOnlyButton(button)) {
      button.classList.add('is-spinning');
      button.title = text;
      button.setAttribute('aria-label', text);
      return;
    }
    lockButtonWidthForStateSwitch(button);
    button.innerHTML = feedbackSpinner + escapeHtml(text);
  }

  function setOperationResult(button, text, ok, restoreMs = 1200) {
    if (!button) return;
    const shared = sharedIconButtonFeedback();
    if (shared && isFixedIconOnlyButton(button)) {
      if (ok) shared.setDone(button, { doneTitle: text, duration: restoreMs });
      else shared.setError(button, { errorTitle: text });
      return;
    }
    rememberOperationButton(button);
    const timer = operationButtonTimers.get(button);
    if (timer) clearTimeout(timer);
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.classList.remove('is-feedback-ok', 'is-feedback-error', 'is-spinning', 'mc-feedback-swap');
    button.classList.add(ok ? 'is-feedback-ok' : 'is-feedback-error');
    if (!isFixedIconOnlyButton(button)) {
      lockButtonWidthForStateSwitch(button);
      button.innerHTML = escapeHtml(text);
    }
    button.title = text;
    button.setAttribute('aria-label', text);
    if (!ok || !button.isConnected) return;
    const swap = window.setTimeout(() => button.classList.add('mc-feedback-swap'), Math.max(0, restoreMs - 110));
    operationButtonTimers.set(button, swap);
    window.setTimeout(() => {
      if (operationButtonTimers.get(button) !== swap) return;
      resetOperationButton(button);
      // 文案已淡出，恢复时再用一次独立透明度动画淡入，避免原生按钮没有 opacity 过渡而硬跳。
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      if (!reduced) button.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 110, easing: 'ease-out' });
    }, restoreMs);
  }

  // 统一刷新入口：保留输入草稿，限时检查更新，再交给浏览器或测试钩子重载。
  // 可选触发源：'top'（顶栏）、'side'（侧栏）、'auto'（默认/其他入口）。
  function reloadWorkbenchApp() {
    const source = arguments.length ? arguments[0] : 'auto';
    if (window.__tailaiReloading === true) return;
    if (hasUnsentAttachments() && !window.confirm('当前还有未发送的内存附件，刷新后会丢失。请先发送、移除或暂存附件；仍要刷新吗？')) return;
    const doReload = async () => {
      window.__tailaiReloading = true;
      const refreshButtons = [$('topRefreshBtn')].filter(Boolean);
      for (const button of refreshButtons) {
        if (isFixedIconOnlyButton(button)) {
          setOperationBusy(button, '刷新中…');
          continue;
        }
        rememberOperationButton(button);
        button.classList.add('is-spinning');
        button.setAttribute('aria-busy', 'true');
        button.setAttribute('aria-label', '刷新中…');
        button.title = '刷新中…';
        button.disabled = true;
      }
      flushReloadDraft();
      try {
        if (typeof sessionStorage !== 'undefined') {
          const cd = Number(window.__tailaiSwCooldownMs);
          const ms = Number.isFinite(cd) && cd >= 0 ? cd : 600000;
          sessionStorage.setItem('tailai_sw_cooldown_until_v1', String(Date.now() + ms));
        }
      } catch (_) {}
      // 更新检查与激活最多等待 1.5 秒，网络异常或浏览器不支持时也继续重载。
      const checkServiceWorkerUpdate = async () => {
        try {
          const registration = await navigator.serviceWorker?.getRegistration?.();
          const activateWaiting = async (worker) => {
            if (worker?.state !== 'installed') return;
            const controllerChanged = new Promise(resolve => {
              const onChange = () => {
                clearTimeout(timer);
                navigator.serviceWorker.removeEventListener?.('controllerchange', onChange);
                resolve();
              };
              const timer = setTimeout(() => {
                navigator.serviceWorker.removeEventListener?.('controllerchange', onChange);
                resolve();
              }, 1500);
              navigator.serviceWorker.addEventListener?.('controllerchange', onChange);
            });
            worker.postMessage({type: 'SKIP_WAITING'});
            await controllerChanged;
          };
          if (registration?.waiting?.state === 'installed') await activateWaiting(registration.waiting);
          else {
            await registration?.update?.();
            if (registration?.waiting?.state === 'installed') await activateWaiting(registration.waiting);
            else if (registration?.installing?.state === 'installed') await activateWaiting(registration.installing);
          }
        } catch (_) {}
      };
      await Promise.race([checkServiceWorkerUpdate(), new Promise(resolve => setTimeout(resolve, 1500))]);
      const resetRefreshButtons = () => {
        window.__tailaiReloading = false;
        for (const button of refreshButtons) {
          if (isFixedIconOnlyButton(button)) {
            resetOperationButton(button);
            continue;
          }
          button.classList.remove('is-spinning');
          button.removeAttribute('aria-busy');
          button.disabled = false;
        }
      };
      // 自动化测试可拦截重载，核验草稿、按钮反馈与更新检查流程。
      if (typeof window.__tailaiReloadHook === 'function') {
        resetRefreshButtons();
        window.__tailaiReloadHook();
        return;
      }
      // 真实浏览器重载：保持旋转加载态，写入一次性完成标记后立即重载；
      // 新页面就绪后由 completeStartup() 中的 consumeReloadDoneFeedback() 展示「已刷新 ✓」。
      // 真实浏览器重载前再次写入 10 分钟冷却，避免刷新完成后立即再次弹出更新条。
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem('tailai_sw_cooldown_until_v1', String(Date.now() + 600000));
          sessionStorage.setItem('tailai_reload_done_v1', JSON.stringify({ ts: Date.now(), source }));
        }
      } catch (_) {}
      // 极端情况下导航被浏览器拦截或取消时兜底解锁按钮，避免常驻「刷新中…」。
      const fallbackTimer = setTimeout(() => resetRefreshButtons(), 4000);
      fallbackTimer?.unref?.();
      window.location.reload();
    };
    const settingsOpen = !$('sheetOverlay')?.hidden && document.querySelector('.sheet-panel.is-settings');
    if (settingsOpen && typeof guardSettingsLeave === 'function') guardSettingsLeave('刷新页面', () => doReload());
    else doReload();
  }
  window.reloadWorkbenchApp = reloadWorkbenchApp;

  // 仅在对应会话恢复；目标已不存在时丢弃，避免把草稿写进另一个会话。
  async function restoreReloadDraft() {
    let draft;
    try {
      const raw = sessionStorage.getItem('tailai_reload_draft_v1');
      if (!raw) return;
      sessionStorage.removeItem('tailai_reload_draft_v1');
      draft = JSON.parse(raw);
    } catch (_) { return; }
    const age = Date.now() - Number(draft?.ts);
    if (!draft || typeof draft.text !== 'string' || !Number.isFinite(age) || age < 0 || age > 60000) return;
    const scope = draft.scope || (draft.tid ? 'cloud' : 'new');
    const id = String(draft.id || draft.tid || '');
    const current = scope === 'pc' ? String(state.activePcSessionId || '') : scope === 'cloud' ? String(state.activeThreadId || '') : '';
    try {
      if (scope === 'pc' && current !== id) {
        if (!id || typeof selectPcSession !== 'function') return;
        await selectPcSession(id, true);
      } else if (scope === 'cloud' && current !== id) {
        if (!id || typeof selectThread !== 'function') return;
        await selectThread(id, true);
      } else if (scope === 'new' && (state.activeThreadId || state.activePcSessionId)) return;
    } catch (_) { return; }
    const restored = scope === 'pc' ? String(state.activePcSessionId || '') : scope === 'cloud' ? String(state.activeThreadId || '') : '';
    if (restored !== id) return;
    const input = $('promptInput');
    if (input && !input.value) {
      input.value = draft.text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  // 安全 Web 更新协调器：同版资源静默接管，高频构建期按冷却窗口合并提示，刷新前再次 flush。
  function installSafeWebUpdater(initialRegistration) {
    if (!('serviceWorker' in navigator)) return;
    // register() 与 init 兜底可能先后调用：全局监听只绑定一次，但新 registration 仍须 watch。
    if (window.__tailaiSafeWebUpdaterReady) {
      if (initialRegistration) window.__tailaiWatchSafeWebUpdater?.(initialRegistration);
      return;
    }
    window.__tailaiSafeWebUpdaterReady = true;
    const COOLDOWN_KEY = 'tailai_sw_cooldown_until_v1';
    const MAX_COOLDOWN_CAP_MS = 3600000;
    const nowMs = () => (typeof window.__tailaiSwNow === 'function' ? Number(window.__tailaiSwNow()) : Date.now());
    const reloadCooldownMs = () => {
      const v = Number(window.__tailaiSwCooldownMs);
      return Number.isFinite(v) && v >= 0 ? v : 600000;
    };
    const snoozeCooldownMs = () => {
      const v = Number(window.__tailaiSwSnoozeMs);
      return Number.isFinite(v) && v >= 0 ? v : 900000;
    };
    const pollIntervalMs = Math.max(15000, Number(window.__tailaiSwPollMs) || 300000);
    let registration = null, waiting = null, dismissedWorker = null, bar = null, disposed = false;
    let cooldownUntil = 0, cooldownTimer = null, lastUpdateCheckAt = nowMs();
    try {
      if (typeof sessionStorage !== 'undefined') {
        const saved = Number(sessionStorage.getItem(COOLDOWN_KEY));
        const now = nowMs();
        if (Number.isFinite(saved) && saved > now && saved - now <= MAX_COOLDOWN_CAP_MS) cooldownUntil = saved;
        else if (saved) sessionStorage.removeItem(COOLDOWN_KEY);
      }
    } catch (_) {}
    const clearCooldownTimer = () => {
      if (cooldownTimer !== null && typeof clearTimeout === 'function') clearTimeout(cooldownTimer);
      cooldownTimer = null;
    };
    const setCooldown = (durationMs) => {
      if (!Number.isFinite(durationMs) || durationMs <= 0) return;
      const targetUntil = Math.min(nowMs() + durationMs, nowMs() + MAX_COOLDOWN_CAP_MS);
      if (targetUntil > cooldownUntil) cooldownUntil = targetUntil;
      try {
        if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(COOLDOWN_KEY, String(cooldownUntil));
      } catch (_) {}
    };
    const cooldownRemainingMs = () => Math.max(0, cooldownUntil - nowMs());
    const observedWorkers = new WeakSet();
    const autoActivatedWorkers = new WeakSet();
    const workerShellCache = new WeakMap();
    let pageShellPromise = null;
    const readAssetHash = (selector, attr) => {
      if (typeof document?.querySelector !== 'function') return '';
      const raw = String(document.querySelector(selector)?.getAttribute?.(attr) || '');
      return /[?&]v=([0-9a-f]{8,})/i.exec(raw)?.[1] || '';
    };
    // 无 crypto.subtle 环境（如 Tailscale HTTP）回退读取构建时写入的 data-shell-key。
    const readDatasetShellKey = () => {
      try {
        return String(document?.documentElement?.dataset?.shellKey || '').trim();
      } catch (_) {
        return '';
      }
    };
    const hasSubtleDigest = () => {
      try {
        return typeof crypto !== 'undefined' && typeof crypto?.subtle?.digest === 'function' && typeof TextEncoder === 'function';
      } catch (_) {
        return false;
      }
    };
    const canCompareShell = () => Boolean(
      (typeof window.__tailaiPageShellKey === 'string' && window.__tailaiPageShellKey)
      || readAssetHash('script[src*="/static/app.js?v="]', 'src')
      || readDatasetShellKey()
    );
    // 计算当前页面已加载的 JS/CSS 组合哈希（与 build_app_js.mjs 生成的 tailai-shell-<hash> 口径一致）。
    const getPageShellKey = () => {
      if (typeof window.__tailaiPageShellKey === 'string' && window.__tailaiPageShellKey) {
        return Promise.resolve(window.__tailaiPageShellKey);
      }
      const jsHash = readAssetHash('script[src*="/static/app.js?v="]', 'src');
      const cssHash = readAssetHash('link[href*="/static/app.css?v="]', 'href');
      const datasetShell = readDatasetShellKey();
      if (!jsHash || !cssHash || !hasSubtleDigest()) {
        return Promise.resolve(datasetShell);
      }
      if (!pageShellPromise) {
        pageShellPromise = crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${jsHash}:${cssHash}`))
          .then(buf => 'tailai-shell-' + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 10))
          .catch(() => '')
          .then(key => key || datasetShell);
      }
      return pageShellPromise;
    };
    // 从 /sw.js 源码兜底提取当前缓存外壳版本键，供 GET_SW_META 超时或返回空串时恢复比对能力。
    const fetchWorkerShellFromSw = async () => {
      try {
        if (typeof fetch !== 'function') return '';
        const response = await fetch('/sw.js', { cache: 'no-store' });
        const text = response && typeof response.text === 'function' ? await response.text() : '';
        const match = /tailai-shell-[0-9a-f]{8,}/.exec(String(text || ''));
        return match ? match[0] : '';
      } catch (_) {
        return '';
      }
    };
    const getWorkerShellKey = (worker) => {
      if (!worker || typeof worker.postMessage !== 'function') return Promise.resolve('');
      if (typeof worker.shellKey === 'string' && worker.shellKey) return Promise.resolve(worker.shellKey);
      if (workerShellCache.has(worker)) return workerShellCache.get(worker);
      if (typeof MessageChannel !== 'function') return fetchWorkerShellFromSw();
      const metaTimeout = Number(window.__tailaiSwMetaTimeoutMs);
      const timeoutMs = Number.isFinite(metaTimeout) && metaTimeout > 0 ? metaTimeout : 1200;
      const job = new Promise(resolve => {
        let settled = false;
        const channel = new MessageChannel();
        const finish = (val) => {
          if (settled) return;
          settled = true;
          if (typeof clearTimeout === 'function') clearTimeout(timer);
          try { channel.port1.onmessage = null; channel.port1.close?.(); } catch (_) {}
          resolve(typeof val === 'string' ? val : '');
        };
        const timer = setTimeout(() => finish(''), timeoutMs);
        channel.port1.onmessage = (ev) => finish(ev?.data?.shell || '');
        try {
          worker.postMessage({type: 'GET_SW_META'}, [channel.port2]);
        } catch (_) {
          finish('');
        }
      }).then(async value => {
        let shell = value;
        if (!shell) shell = await fetchWorkerShellFromSw();
        // 超时或返回空串时删除缓存，避免后续永久复用空结果。
        if (!shell) workerShellCache.delete(worker);
        return shell;
      });
      workerShellCache.set(worker, job);
      return job;
    };
    const composing = () => Boolean(window.__tailaiComposerComposing);
    const busy = () => composing() || Boolean(typeof state !== 'undefined' && state?.pendingNewThreads?.size);
    const hideBar = () => {
      bar?.remove();
      bar = null;
      waiting = null;
    };
    const ensureBar = () => {
      if (bar?.isConnected) return bar;
      bar = document.createElement('div');
      bar.id = 'tailaiSwUpdateBar';
      bar.className = 'tailai-sw-update-bar';
      bar.setAttribute('role', 'status');
      bar.style.cssText = 'position:fixed;right:16px;bottom:max(16px,env(safe-area-inset-bottom));z-index:9990;display:flex;align-items:center;gap:12px;box-sizing:border-box;max-width:calc(100vw - 24px);padding:10px 14px;border:1px solid var(--line,#dbe2ea);border-radius:12px;background:var(--bg,#fff);color:var(--ink,#172033);box-shadow:0 8px 28px rgba(0,0,0,.16);font-size:13px';
      const text = document.createElement('span'); text.className = 'tailai-sw-update-text'; text.textContent = '发现新版本，点击无损刷新';
      text.style.cssText = 'min-width:0;flex:1 1 auto;line-height:1.35';
      const apply = document.createElement('button'); apply.type = 'button'; apply.textContent = '无损刷新';
      apply.style.cssText = 'flex:0 0 auto;white-space:nowrap;padding:5px 10px;border:1px solid var(--line,#dbe2ea);border-radius:7px;background:var(--accent,#2563eb);color:var(--accent-ink,#fff);font:inherit;cursor:pointer';
      const later = document.createElement('button'); later.type = 'button'; later.textContent = '稍后';
      later.style.cssText = 'flex:0 0 auto;white-space:nowrap;padding:5px 10px;border:1px solid var(--line,#dbe2ea);border-radius:7px;background:transparent;color:var(--ink,#172033);font:inherit;cursor:pointer';
      apply.addEventListener('click', () => {
        if (busy()) { text.textContent = '正在输入法组合或提交新会话，请稍候再刷新'; return; }
        if (hasUnsentAttachments() && !window.confirm('还有未发送的内存附件，刷新后会丢失。请先发送、移除或暂存；仍要刷新吗？')) return;
        if (apply.disabled) return;
        apply.disabled = true; later.disabled = true; text.textContent = '刷新中…';
        flushReloadDraft();
        setCooldown(reloadCooldownMs());
        let reloaded = false;
        const reload = () => {
          if (reloaded || disposed) return;
          reloaded = true;
          window.location.reload();
        };
        // 始终优先使用最新 registration.waiting，避免 watch 缓存的旧 worker 已失效。
        const target = (registration?.waiting?.state === 'installed' ? registration.waiting : null)
          || (waiting?.state === 'installed' ? waiting : null);
        // 手动点击无损刷新同样记录已刷新版本，避免同版本再次触发自动刷新循环。
        try {
          if (typeof sessionStorage !== 'undefined') {
            const shellKey = String(target?.shellKey || waiting?.shellKey || '');
            if (shellKey) sessionStorage.setItem('tailai_sw_auto_reloaded_v1', shellKey);
            else if (target) void getWorkerShellKey(target).then(key => { if (key) sessionStorage.setItem('tailai_sw_auto_reloaded_v1', key); }).catch(() => {});
          }
        } catch (_) {}
        if (!target) { reload(); return; }
        navigator.serviceWorker.addEventListener('controllerchange', reload, {once: true});
        try { target.postMessage({type: 'SKIP_WAITING'}); } catch (_) {}
        setTimeout(reload, 1500);
      });
      later.addEventListener('click', () => {
        if (apply.disabled) return;
        dismissedWorker = waiting;
        setCooldown(snoozeCooldownMs());
        hideBar();
        scheduleCooldownWake();
      });
      bar.append(text, apply, later);
      document.body.appendChild(bar);
      return bar;
    };
    const scheduleCooldownWake = () => {
      const rem = cooldownRemainingMs();
      if (rem <= 0 || cooldownTimer !== null || disposed) return;
      cooldownTimer = setTimeout(() => {
        cooldownTimer = null;
        if (disposed || document.hidden) return;
        const candidate = registration?.waiting;
        if (candidate?.state === 'installed') showWhenWaiting(candidate);
      }, rem);
    };
    const presentOrDeferWaiting = (worker) => {
      if (disposed || worker.state !== 'installed' || !navigator.serviceWorker.controller || worker === dismissedWorker) return;
      if (cooldownRemainingMs() > 0) {
        scheduleCooldownWake();
        return;
      }
      clearCooldownTimer();
      waiting = worker;
      ensureBar();
    };
    const showWhenWaiting = (worker) => {
      // 首次安装没有旧 controller，会自动 activating/activated，不能弹“更新”提示。
      if (disposed || !worker || worker.state !== 'installed' || !navigator.serviceWorker.controller || worker === dismissedWorker) return;
      if (!canCompareShell()) {
        presentOrDeferWaiting(worker);
        return;
      }
      Promise.all([getPageShellKey(), getWorkerShellKey(worker)]).then(([pageShell, workerShell]) => {
        if (disposed || worker.state !== 'installed' || !navigator.serviceWorker.controller || worker === dismissedWorker) return;
        // 原生 F5 或下拉刷新后页面已加载最新静态资源：直接静默激活同版 SW，避免重复弹提示。
        if (pageShell && workerShell && pageShell === workerShell) {
          hideBar();
          try {
            if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('tailai_sw_applied_shell_v1', workerShell);
          } catch (_) {}
          if (!autoActivatedWorkers.has(worker)) {
            autoActivatedWorkers.add(worker);
            try { worker.postMessage({type: 'SKIP_WAITING'}); } catch (_) {}
          }
          return;
        }
        // 本机页面确实落后于 waiting 版本：空闲安全态下自动无损刷新，否则展示提示条。
        if (pageShell && workerShell && pageShell !== workerShell) {
          const autoReloadEnabled = window.__tailaiEnableAutoSwReload === true
            || (!window.__tailaiPageShellKey && window.__tailaiDisableAutoSwReload !== true);
          if (autoReloadEnabled && isIdleForAutoReload(workerShell)) {
            try {
              if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('tailai_sw_auto_reloaded_v1', workerShell);
            } catch (_) {}
            flushReloadDraft();
            setCooldown(reloadCooldownMs());
            let reloaded = false;
            const reload = () => {
              if (reloaded || disposed) return;
              reloaded = true;
              try { navigator.serviceWorker.removeEventListener?.('controllerchange', reload); } catch (_) {}
              if (typeof window.__tailaiAutoReloadHook === 'function') {
                window.__tailaiAutoReloadHook(workerShell);
                return;
              }
              window.location.reload();
            };
            navigator.serviceWorker.addEventListener?.('controllerchange', reload, {once: true});
            try { worker.postMessage({type: 'SKIP_WAITING'}); } catch (_) {}
            setTimeout(reload, 1500);
            return;
          }
          presentOrDeferWaiting(worker);
          return;
        }
        presentOrDeferWaiting(worker);
      }).catch(() => presentOrDeferWaiting(worker));
    };
    // 自动无损刷新安全态：无输入法组合/待提交、无草稿与未发附件、无运行流、未打开设置遮罩且未刷新过同版本。
    const isIdleForAutoReload = (workerShell) => {
      try {
        if (busy()) return false;
        if (typeof hasUnsentAttachments === 'function' && hasUnsentAttachments()) return false;
        const input = typeof $ === 'function' ? $('promptInput') : null;
        if (input && String(input.value || '')) return false;
        // 复用会话运行态判断（覆盖本机会话、流式消息与压缩态）；单模块加载时按等价条件兜底。
        if (typeof isConversationRunning === 'function') {
          if (isConversationRunning()) return false;
        } else if (typeof state !== 'undefined' && state) {
          const conversationRunning = Boolean(
            state.activeThread?.running
            || state.activeThread?.compacting
            || (state.activeThreadId && typeof state.compactingThreads?.has === 'function' && state.compactingThreads.has(state.activeThreadId))
            || state.activePcSession?.running
            || (typeof state.messages?.some === 'function' && state.messages.some(message => message?.status === 'streaming'))
          );
          if (conversationRunning) return false;
        }
        const overlay = typeof $ === 'function' ? $('sheetOverlay') : null;
        const settingsOpen = Boolean(overlay && overlay.hidden === false
          && typeof document?.querySelector === 'function' && document.querySelector('.sheet-panel.is-settings'));
        if (settingsOpen) return false;
        if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('tailai_sw_auto_reloaded_v1') === workerShell) return false;
        return true;
      } catch (_) {
        return false;
      }
    };
    const watchWorker = (worker) => {
      if (!worker || observedWorkers.has(worker)) return;
      observedWorkers.add(worker);
      worker.addEventListener('statechange', () => {
        if (['activating', 'activated', 'redundant'].includes(worker.state)) {
          if (waiting === worker) hideBar();
        } else showWhenWaiting(worker);
      });
      showWhenWaiting(worker);
    };
    const watch = (reg) => {
      if (!reg) return;
      if (registration !== reg) {
        registration = reg;
        reg.addEventListener('updatefound', () => watchWorker(reg.installing));
      }
      // 即使当前没有 installing/waiting，也必须持续监听后续 updatefound。
      watchWorker(reg.waiting || reg.installing);
    };
    const checkRegistration = (allowNetworkUpdate) => {
      navigator.serviceWorker.getRegistration?.().then(reg => {
        if (reg?.waiting) { watch(reg); showWhenWaiting(reg.waiting); }
        else {
          hideBar();
          if (allowNetworkUpdate) {
            lastUpdateCheckAt = nowMs();
            return reg?.update?.();
          }
        }
      }).catch(() => {});
    };
    window.__tailaiWatchSafeWebUpdater = watch;
    if (initialRegistration) watch(initialRegistration);
    navigator.serviceWorker.getRegistration?.().then(reg => watch(reg)).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // 另一标签页激活时不强制重载，避免打断当前流式输出；只收起已失效提示。
      hideBar();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      const due = nowMs() - lastUpdateCheckAt >= pollIntervalMs;
      checkRegistration(due);
    });
    setInterval(() => {
      if (document.hidden) return;
      checkRegistration(true);
    }, pollIntervalMs);
    window.__tailaiFlushReloadDraft = flushReloadDraft;
  }

  // —— 跨会话零耗接力（window.TailAIWaitRelay）会话菜单挂载 ——
  // 会话菜单统一入口：先按原逻辑打开菜单，再把等待接力三项动作幂等挂进菜单底部。
  function openHistoryMenuWithRelay(id) {
    showHistoryMenu(id);
    mountWaitRelayMenuActions(id);
  }
  function wrRelayMenuThread(id) {
    return state.threads.find(row => String(row.id) === String(id)) || null;
  }
  function wrRelayMenuButton(action, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'soft-btn mc-stagger-item';
    btn.setAttribute('data-wr-action', action);
    btn.textContent = label;
    return btn;
  }
  // 幂等注入：菜单里已存在三项入口时只更新文案（跑完推我跟随会话开关状态），绝不重复追加。
  function mountWaitRelayMenuActions(id) {
    try {
      const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
      if (!relay || typeof relay.openRelayModal !== 'function') return;
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
      const thread = wrRelayMenuThread(id);
      if (!thread) return;
      const host = $('sheetBody')?.querySelector?.('.history-actions');
      if (!host || typeof host.appendChild !== 'function' || host.dataset?.titleThread !== String(id)) return;
      const pushOn = Boolean(thread.push_when_done === true || thread?.reminder?.push_when_done === true);
      let group = host.querySelector('[data-wr-menu-group]');
      if (!group) {
        group = document.createElement('section');
        group.className = 'history-action-group';
        group.setAttribute('aria-label', '等待接力');
        group.setAttribute('data-wr-menu-group', '1');
        const label = document.createElement('span');
        label.className = 'history-action-label';
        label.textContent = '等待接力';
        group.appendChild(label);
        const relayBtn = wrRelayMenuButton('relay', '完成后接力');
        const pushBtn = wrRelayMenuButton('push_done', pushOn ? '取消跑完推我' : '跑完推我');
        const remindBtn = wrRelayMenuButton('remind_cfg', '长任务提醒设置');
        relayBtn.onclick = () => wrRelayMenuAction('relay', id);
        pushBtn.onclick = () => wrRelayMenuAction('push_done', id);
        remindBtn.onclick = () => wrRelayMenuAction('remind_cfg', id);
        group.appendChild(relayBtn);
        group.appendChild(pushBtn);
        group.appendChild(remindBtn);
        host.appendChild(group);
      } else {
        const pushBtn = group.querySelector('[data-wr-action="push_done"]');
        if (pushBtn) pushBtn.textContent = pushOn ? '取消跑完推我' : '跑完推我';
      }
    } catch (_) { /* 菜单挂载失败不影响原有菜单 */ }
  }
  // 菜单动作分发：分别打开接力弹窗（新建下游会话并切入）、切换跑完推我、打开全局提醒设置。
  function wrRelayMenuAction(action, id) {
    try {
      const relay = typeof window !== 'undefined' ? window.TailAIWaitRelay : null;
      const thread = wrRelayMenuThread(id);
      if (!relay || !thread) return;
      if (action === 'relay') {
        closeSheet();
        relay.openRelayModal({ mode: 'from_upstream', upstreamThread: thread, threads: state.threads, apiFetch, showToast, hooks: buildWaitRelayHooks(),
          onSaved: (savedRelay, newThread) => {
            // 立即合并内存态（优走 91 的 applySavedRelayToState 契约方法，60 内含本地兜底）；
            // waiting_relay 挂下游目标行：explicitTargetId 传空串由 savedRelay.target_thread_id 解析，
            // 不能传上游 thread.id，否则徽标挂错到上游且 relay_updated 终态清理无法命中。
            wrApplyRelaySavedMemory(savedRelay, newThread, '');
          } });
      } else if (action === 'push_done') {
        closeSheet();
        const pushOn = Boolean(thread.push_when_done === true || thread?.reminder?.push_when_done === true);
        void relay.togglePushWhenDone(thread.id, pushOn, {
          apiFetch, showToast,
          // 切换受理后立即合并内存态并刷新侧栏与状态条。
          onChanged: (finalVal, tid) => { wrApplyReminderMemory(tid, finalVal === true); },
          onRefresh: () => { renderThreads(); if (state.activeThreadId === thread.id) syncControlsUI(); },
        });
      } else if (action === 'remind_cfg') {
        closeSheet();
        void relay.openReminderSettingsModal({ apiFetch, showToast, threadId: thread.id });
      }
    } catch (_) { /* 动作失败不影响会话菜单 */ }
  }

  function bindEvents() {
    bindOnboardingGuide();
    document.addEventListener('click', event => {
      const imBtn = event.target.closest?.('#imChannelsBlock button[data-im-toggle], #imChannelsBlock button[data-im-action], #imChannelsBlock button[data-im-tab], #imChannelsBlock button[data-im-domain]');
      if (imBtn) {
        if (typeof handleImChannelsClick === 'function') void handleImChannelsClick(imBtn);
        return;
      }
      const unbindImBtn = event.target.closest?.('[data-action="unbind-thread-im"]');
      if (unbindImBtn && typeof unbindThreadImSource === 'function') {
        void unbindThreadImSource(unbindImBtn.dataset.threadId);
        return;
      }
    });
    document.addEventListener('submit', event => {
      if (event.target?.matches?.('form[data-im-form]')) {
        event.preventDefault();
        if (typeof handleImChannelsSubmit === 'function') void handleImChannelsSubmit(event.target);
      }
    });
    // 点击账号管理入口时同步清理用量工作台专属壳状态，避免设置弹窗继承 .is-usage-split。
    document.addEventListener('click', event => {
      if (event.target?.closest?.('[data-manage-accounts]') && typeof resetUsageWorkbenchShell === 'function') {
        resetUsageWorkbenchShell();
      }
    }, true);
    document.addEventListener('keydown', event => {
      // 手机端用量详情抽屉优先响应 ESC：只收起抽屉，不关闭整个用量弹窗。
      if (event.key === 'Escape' && state.usageMobileDetailOpen) {
        event.preventDefault();
        event.stopImmediatePropagation?.();
        if (typeof closeUsageMobileDrawer === 'function') closeUsageMobileDrawer();
        return;
      }
      // 设置页存在未保存修改时由离开确认接管关闭流程，这里不停 IM 二维码轮询。
      if (event.key === 'Escape' && !$('sheetOverlay').hidden
        && !(typeof hasSettingsDirtyChanges === 'function' && hasSettingsDirtyChanges())) {
        if (typeof stopImStatusPolling === 'function') stopImStatusPolling();
        if (typeof stopImQrPolling === 'function') stopImQrPolling();
      }
    }, true);
    document.addEventListener('click', event => {
      const button = event.target.closest?.('[data-drawer-tool], [data-cowork-open], [data-open-ext-hub]');
      if (!button) return;
      const drawerTool = button.dataset.drawerTool;
      const coworkOpen = button.dataset.coworkOpen;
      const extHubTab = button.dataset.openExtHub;
      if (drawerTool === 'preview' && typeof openPreviewSheet === 'function') openPreviewSheet();
      else if (drawerTool === 'board' && typeof openSubagentBoardSheet === 'function') openSubagentBoardSheet();
      else if (drawerTool === 'split') { if (typeof setOverview === 'function') setOverview(false); window.MultiChatBoard?.toggle(); }
      else {
        const runCoworkOpen = () => {
          if (coworkOpen === 'mcp' && typeof openMcpCenterSheet === 'function') openMcpCenterSheet();
          else if (coworkOpen === 'cli' && typeof openCliDiscoverySheet === 'function') openCliDiscoverySheet();
          else if (coworkOpen === 'skills' && typeof openCoworkSkillsSheet === 'function') openCoworkSkillsSheet();
          else if (coworkOpen === 'plugins' && typeof openPluginsCenterSheet === 'function') openPluginsCenterSheet();
          else if (coworkOpen === 'cron' && typeof openCronHelperSheet === 'function') openCronHelperSheet();
        };
        const runExtHubOpen = () => {
          if (extHubTab && typeof openExtensionsHubSheet === 'function') openExtensionsHubSheet(extHubTab);
        };
        // 设置页有未保存修改时，先经离开守卫确认再打开目标面板。
        if (extHubTab && !$('sheetOverlay').hidden && $('settingsPane')?.dataset.tab
          && typeof hasSettingsDirtyChanges === 'function' && hasSettingsDirtyChanges()
          && typeof guardSettingsLeave === 'function') guardSettingsLeave('切换', runExtHubOpen);
        else if (extHubTab) runExtHubOpen();
        else if (coworkOpen && !$('sheetOverlay').hidden && $('settingsPane')?.dataset.tab
          && typeof hasSettingsDirtyChanges === 'function' && hasSettingsDirtyChanges()
          && typeof guardSettingsLeave === 'function') guardSettingsLeave('切换', runCoworkOpen);
        else runCoworkOpen();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        window.CoworkPreviewBoard?.stopPreviewTimer?.();
        return;
      }
      // 回到主屏时按最新待办数刷新系统角标，能力缺失时保持安静。
      if (typeof syncAppBadge === 'function' && typeof inboxItems === 'function') {
        try { syncAppBadge(inboxItems().length); } catch (_) {}
      }
    });
    bindWaveEvents();
    syncSidebarToggleAria();
    // 筛选仅刷新列表，保留输入框节点与焦点；新建条回车不干扰中文输入法选词。
    $('sheetBody').addEventListener('input', event => {
      if (event.target.id !== 'wsFilterInp') return;
      wsBrowserState.filter = event.target.value;
      renderWsBrowserListOnly();
    });
    $('sheetBody').addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      if (event.target.id === 'wsMkdirInp') {
        event.preventDefault();
        void submitWsMkdir();
      } else if (event.target.id === 'wsFilterInp') {
        event.preventDefault();
      }
    });
    $('sheetBody').addEventListener('change', event => {
      const field = event.target;
      if (field.matches('[data-auto-title-engine]')) {
        const engine = field.value, provider = state.customProviders.find(p => p.id === engine);
        const model = titleCliRecommendedModels(engine)?.[0] || (engine === 'local' ? titleLocalModels[0][0]
          : (!engine || (provider && titleProviderRank(provider) < 2)) ? 'gpt-6-luna'
          : titleSummaryModelOptions(engine, '')[1]?.[0] || '');
        saveUiPrefs({auto_title_engine:engine, auto_title_model:model});
        $('autoTitleModelSel').innerHTML = titleSelectOptions(titleSummaryModelOptions(engine), model);
        const notice=$('[data-title-heavy-notice]');
        if(notice) notice.innerHTML=titleHeavyNotice();
        // 即时保存后给出反馈，并同步底部保存栏状态。
        if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
      } else if (field.matches('[data-auto-title-model]')) {
        saveUiPrefs({auto_title_model:field.value});
        const notice=$('[data-title-heavy-notice]');
        if(notice) notice.innerHTML=titleHeavyNotice();
        if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
      }
    });
    $('sheetBody').addEventListener('click', event => {
      if (event.target.closest('#openOnboardingGuideBtn')) {
        if(typeof guardSettingsLeave==='function') guardSettingsLeave('打开向导',()=>openOnboardingGuide());
        else openOnboardingGuide();
        return;
      }
      if (event.target.closest('#useRecommendedTitleModelBtn')) {
        const engine=state.uiPrefs.auto_title_engine,model=recommendedTitleModel(engine);
        if(!model) { showToast('当前渠道暂未发现可用轻模型，请手动选择');return; }
        saveUiPrefs({auto_title_engine:engine,auto_title_model:model});
        if($('autoTitleModelSel')) $('autoTitleModelSel').innerHTML=titleSelectOptions(titleSummaryModelOptions(engine),model);
        const notice=$('[data-title-heavy-notice]');
        if(notice) notice.innerHTML=titleHeavyNotice();
        if(typeof markSettingsSavedFlash==='function') markSettingsSavedFlash('已即时保存');
        showToast('已切换标题总结模型：'+model);
        return;
      }
      if (event.target.closest('#openBatchRegenTitlesBtn')) {
        // 设置页有未保存修改时先确认再切换。
        if (typeof guardSettingsLeave === 'function') guardSettingsLeave('切换', () => openBatchRegenTitlesSheet());
        else openBatchRegenTitlesSheet();
      }
    });
    $('toggleSidebarBtn').addEventListener('click', () => handleSidebarToggle());
    $('sidebarBackdrop').addEventListener('click', () => toggleMobileSidebar(false));
    $('newChatSideBtn').addEventListener('click', () => startFreshCanvas());
    $('newChatTopBtn').addEventListener('click', () => startFreshCanvas());
    $('topRefreshBtn')?.addEventListener('click', () => reloadWorkbenchApp('top'));
    $('themeBtn').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
    });

    $('composerMoreBtn')?.addEventListener('click', () => {
      const tools = $('composerMoreTools'), btn = $('composerMoreBtn');
      if (!tools || !btn) return;
      const open = !tools.classList.toggle('is-collapsed');
      btn.setAttribute('aria-expanded', String(open));
    });
    bindModelMenu();
    $('modelChipBtn').addEventListener('click', () => {
      if(!modelMenu)openModelSheet(undefined,false,'main','model');
      else if(state.permissionMode==='delegate' ? modelMenu.tab==='main' : modelMenu.openedBy!=='mode')closeModelMenu(true);
      else{modelMenu.openedBy='model';switchModelPopoverTab('main');}
    });
    // 手机顶栏极简模型胶囊：行为对齐输入框模型入口，直接打开/切换模型底部抽屉。
    $('mobileTopModelBtn')?.addEventListener('click', () => {
      if(!modelMenu)openModelSheet(undefined,false,'main','mobileTopModelBtn');
      else if(state.permissionMode==='delegate' ? modelMenu.tab==='main' : modelMenu.openedBy!=='mode')closeModelMenu(true);
      else{modelMenu.openedBy='mobileTopModelBtn';switchModelPopoverTab('main');}
    });
    // 手机输入框「+」：打开聚合附件、暂存、模型/模式、AI 出口与实时用量的底部抽屉。
    $('mobileComposerPlusBtn')?.addEventListener('click', () => {
      if(typeof openMobileComposerSheet==='function') openMobileComposerSheet();
      else window.TailAIComposerHooks?.openMobileComposerSheet?.();
    });
    $('exitChipBtn').addEventListener('click', () => openExitSheet(false));
    $('workspaceBtn').addEventListener('click', () => openWorkspaceSheet());
    bindMeters();
    bindModePopover();

    if ($('sideAddFolderBtn')) {
      $('sideAddFolderBtn').addEventListener('click', () => openAddFolderSheet());
    }
    bindSideFilter();

    bindOverview();
    bindSubagentPane();
    bindInbox();
    bindMsgNav();
    $('topUsageBtn')?.addEventListener('click', () => openUsageSheet(false, 'quotas'));
    // 顶栏「并排」按钮：直接切换多对话并排看板。
    $('topMultiChatBtn')?.addEventListener('click', () => window.MultiChatBoard?.toggle());
    $('sideSettingsBtn').onclick=()=>openSettingsSheet();
    $('quickAuthChip').onclick=()=>openSettingsSheet('auth');

    $('sheetCloseBtn').addEventListener('click', () => {
      // 统一清理预览计时器与 IM 轮询，交由关闭守卫决定是否真正关闭。
      const cleanup = () => {
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        window.CoworkPreviewBoard?.stopPreviewTimer?.();
        if (typeof stopImStatusPolling === 'function') stopImStatusPolling();
        if (typeof stopImQrPolling === 'function') stopImQrPolling();
      };
      if (typeof requestCloseSheet === 'function') requestCloseSheet(cleanup);
      else { cleanup(); closeSheet(); }
    });
    $('sheetOverlay').addEventListener('click', (e) => {
      if (e.target === $('sheetOverlay')) {
        const cleanup = () => {
          if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
          window.CoworkPreviewBoard?.stopPreviewTimer?.();
          if (typeof stopImStatusPolling === 'function') stopImStatusPolling();
          if (typeof stopImQrPolling === 'function') stopImQrPolling();
        };
        if (typeof requestCloseSheet === 'function') requestCloseSheet(cleanup);
        else { cleanup(); closeSheet(); }
      }
    });

    const ta = $('promptInput');
    $('clearDraftText').onclick = () => {
      ta.value = '';
      ta.dispatchEvent(new Event('input', {bubbles:true}));
      ta.focus();
    };
    $('attachBtn').onclick = () => $('attachmentPicker').click();
    $('attachmentPicker').onchange = e => { queueFiles(e.target.files); e.target.value = ''; };
    // 幂等挂载「暂存 / 草稿栈」紧凑控件：钩子未就绪时静默跳过，不影响原有附件流程。
    window.TailAIComposerHooks?.syncComposerStashControls?.();
    ta.addEventListener('paste', e => {
      const clip = e.clipboardData;
      if (!clip) return;
      const pasted = clip.files.length ? [...clip.files] : [...clip.items].filter(x => x.kind === 'file').map(x => x.getAsFile()).filter(Boolean);
      if (pasted.length) { e.preventDefault(); queueFiles(pasted); return; }
      // 大文本粘贴拦截：无图片文件时先交给增强钩子，>=32KiB 长文本已折叠为附件（返回 true）则直接终止默认插入。
      if (window.TailAIComposerHooks?.handleComposerPasteEnhancement?.(e) === true) return;
      const id=parsedReference(clip.getData('text/plain'));
      if(id && state.threadHistoryEnabled && !state.activePcSessionId){e.preventDefault();selectReference(id);}
    });
    let draftSaveTimer = null, resizeRaf = 0;
    const flushDraftSave = () => { if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; storeDraft(); } };
    const scheduleDraftSave = () => { clearTimeout(draftSaveTimer); draftSaveTimer = setTimeout(() => { draftSaveTimer = null; storeDraft(); }, 220); };
    // 手机端单行输入框限制自动增高上限，桌面/平板保持原有 210px 上限。
    const composerAutoMaxHeight = () => (window.matchMedia?.('(max-width: 640px)').matches ? 136 : 210);
    ta.addEventListener('input', event => {
      if(event.isComposing) hideSlashMenu(); else showSlashMenu();
      syncComposerActions();
      scheduleDraftSave();
      if (!resizeRaf) {
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          ta.style.height = 'auto';
          ta.style.height = Math.min(ta.scrollHeight, composerAutoMaxHeight()) + 'px';
        });
      }
    });
    ta.addEventListener('focus',()=>showSlashMenu());
    ta.addEventListener('click',()=>showSlashMenu());
    ta.addEventListener('keyup',event=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key))showSlashMenu();});
    ta.addEventListener('blur',()=>{flushDraftSave();hideSlashMenu();});
    ta.addEventListener('compositionstart',()=>{composing=true;});
    ta.addEventListener('compositionend',()=>{composing=false;showSlashMenu();});
    $('slashMenu').addEventListener('mousedown',event=>event.preventDefault());
    $('slashMenu').addEventListener('click',event=>{const name=event.target.closest('[data-slash]')?.dataset.slash;if(name) acceptSlash(name,true);});
    ta.addEventListener('keydown', composerKeydown);
    $('sendBtn').addEventListener('click', sendOrStop);
    $('queueBtn').addEventListener('click', () => submitComposer('queue'));
    $('queueBtnMobile')?.addEventListener('click', () => submitComposer('queue'));
    const mobileComposerMedia = window.matchMedia?.('(max-width: 640px)');
    if (mobileComposerMedia) {
      const onComposerViewportChange = () => syncComposerActions();
      if (mobileComposerMedia.addEventListener) mobileComposerMedia.addEventListener('change', onComposerViewportChange);
      else mobileComposerMedia.addListener?.(onComposerViewportChange);
    }
    $('stopBtn').addEventListener('click', () => stopActiveRun().catch(error=>showToast(error.message)));
    $('queueTray').addEventListener('click',event=>{
      const button=event.target.closest('button');
      if(button) queueAction(button).catch(error=>showToast(error.message));
    });

    // 选模浮层实时筛选：按空白分词匹配标签、倍率与模型 ID，并同步空结果提示。
    const filterModelRows = (input) => {
      const pop = $('modelPopover'), list = pop?.querySelector('.model-pop-list');
      if (!list) return;
      const tokens = String(input.value || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      let visible = 0;
      list.querySelectorAll('.model-opt-row').forEach((row) => {
        const show = tokens.every((tok) => (row.getAttribute('data-mod-search') || '').includes(tok));
        row.hidden = !show;
        if (show) visible += 1;
      });
      list.scrollTop = 0;
      const hint = list.querySelector('.model-empty-hint');
      if (hint) hint.hidden = visible > 0;
      if (typeof hideModelDepth === 'function') hideModelDepth();
    };
    document.body.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'modelFilterInp') filterModelRows(e.target);
    });
    // Enter 快捷选中当前第一条可见模型，按记忆/默认档位直接提交。
    document.body.addEventListener('keydown', (e) => {
      if (!e.target || e.target.id !== 'modelFilterInp' || e.isComposing || e.key !== 'Enter') return;
      e.preventDefault();
      const list = $('modelPopover')?.querySelector('.model-pop-list');
      const row = list?.querySelector('.model-opt-row:not([hidden])');
      const item = row && modelMenu?.groups?.[Number(row.dataset.group)];
      if (!item) return;
      const opt = item.current || item.options[0];
      commitModel(modelMenu.engId, item.grouped ? opt.id : item.id, item.grouped ? '' : (opt.level || ''));
    });

    document.querySelectorAll('[data-scope-tab]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        closeSideFilter();
        state.sideScope = btn.getAttribute('data-scope-tab') || 'cloud';
        document.querySelectorAll('[data-scope-tab]').forEach((tab) => {
          tab.setAttribute('aria-selected', String(tab === btn));
        });
        syncControlsUI();
        renderThreads();
        if (state.sideScope === 'pc' && (state.pcSessionsDeferred || !state.pcSessionsLoaded)) {
          await refreshPcSessions(false);
        }
      });
    });

    if ($('pcEngChips')) {
      $('pcEngChips').addEventListener('click', (e) => {
        const chip = e.target.closest('[data-pc-eng]');
        if (!chip) return;
        state.pcFilterEngine = chip.getAttribute('data-pc-eng') || '';
        $('pcEngChips').querySelectorAll('.pc-eng-chip').forEach((c) => {
          c.classList.toggle('is-active', c === chip);
        });
        renderThreads();
      });
    }

    if ($('pcSearchInp')) {
      $('pcSearchInp').addEventListener('input', (e) => {
        state.pcSearchQuery = e.target.value || '';
        renderThreads();
      });
    }

    if ($('topPcPullBtn')) {
      $('topPcPullBtn').addEventListener('click', () => {
        triggerPcSyncNow({ silent: false, refreshActive: true });
      });
    }
    if ($('pcRefreshBtn')) {
      $('pcRefreshBtn').addEventListener('click', () => {
        triggerPcSyncNow({ silent: false, refreshActive: true });
      });
    }

    if ($('topPcModeBtn')) {
      $('topPcModeBtn').addEventListener('click', () => openPcControlSheet(false));
    }

    if ($('pcsModeABtn')) {
      $('pcsModeABtn').addEventListener('click', () => {
        handoffActivePcSession();
      });
    }

    if ($('pcsModeBBtn')) {
      $('pcsModeBBtn').addEventListener('click', async () => {
        await refreshPcSessions(false);
        const host = primaryPcHost();
        if (host && host.mode === 'B' && host.ws_connected) {
          state.pcTargetMode = 'B';
          syncControlsUI();
        } else {
          openPcControlSheet(true);
        }
      });
    }

    if ($('pcsLockABtn')) {
      $('pcsLockABtn').addEventListener('click', async () => {
        const host = primaryPcHost();
        await apiFetch('/api/pc/lock-a', {
          method: 'POST',
          body: JSON.stringify({ host_id: host ? host.host_id : '' })
        }).catch(() => {});
        state.pcTargetMode = 'A';
        await refreshPcSessions(false);
      });
    }

    if ($('pcsJumpThreadBtn')) {
      $('pcsJumpThreadBtn').addEventListener('click', async (e) => {
        const jtid = e.currentTarget.dataset.jumpTid;
        if (jtid) {
          state.sideScope = 'cloud';
          await selectThread(jtid, true);
          window.TailMotion?.syncSliders?.(true);
        }
      });
    }

    document.body.addEventListener('submit', async (e) => {
      if (e.target && e.target.id === 'pcUnlockBForm') {
        e.preventDefault();
        const errEl = $('pcUnlockErr');
        const btn = $('pcUnlockSubmitBtn');
        if (errEl) errEl.hidden = true;
        const pin = ($('pcPinInp') && $('pcPinInp').value) || '';
        const ttl = Number(($('pcTtlSel') && $('pcTtlSel').value) || 60);
        const host = primaryPcHost();
        if (btn) btn.disabled = true;
        try {
          const res = await apiFetch('/api/pc/unlock-b', {
            method: 'POST',
            body: JSON.stringify({
              host_id: host ? host.host_id : '',
              pin,
              ttl_minutes: ttl
            })
          });
          if (res.host) {
            state.pcHosts = [res.host, ...state.pcHosts.filter((h) => h.host_id !== res.host.host_id)];
          }
          if (state.activePcSessionId) state.pcTargetMode = 'B';
          closeSheet();
          syncControlsUI();
          renderThreads();
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || '解锁失败';
            errEl.hidden = false;
          }
        } finally {
          if (btn) btn.disabled = false;
        }
      }
    });

    document.body.addEventListener('click', async (e) => {
      if (e.target && e.target.id === 'pcSheetRefreshBtn') {
        await triggerPcSyncNow({ silent: false, refreshActive: true });
        openPcControlSheet(false);
      } else if (e.target && e.target.id === 'pcSheetLockABtn') {
        const host = primaryPcHost();
        await apiFetch('/api/pc/lock-a', {
          method: 'POST',
          body: JSON.stringify({ host_id: host ? host.host_id : '' })
        }).catch(() => {});
        state.pcTargetMode = 'A';
        await refreshPcSessions(false);
        openPcControlSheet(false);
      }
    });

    // 列表交互预取：悬停/按下/触屏时以交互优先级预热详情，跳过行内操作按钮避免误触发
    let hoverTimer;
    const listBox=$('threadList'), hoverRow=event=>event.target?.closest?.('.thread-row');
    const rowActionSel='[data-pin],[data-name],[data-del-tid],[data-archive-tid],[data-history-menu],[data-manual-confirm]';
    const isRowAction=event=>Boolean(event.target?.closest?.(rowActionSel));
    const warm=(row,interactive=false)=>{if(row)prefetchDetail(row.dataset.pcsid||row.dataset.tid,Boolean(row.dataset.pcsid),{interactive});};
    listBox.addEventListener('pointerover',event=>{if(isRowAction(event)){clearTimeout(hoverTimer);return;}const row=hoverRow(event);if(row&&!row.contains(event.relatedTarget)){clearTimeout(hoverTimer);hoverTimer=setTimeout(()=>warm(row,true),45);}});
    listBox.addEventListener('pointerout',event=>{const row=hoverRow(event);if(row&&!row.contains(event.relatedTarget))clearTimeout(hoverTimer);});
    listBox.addEventListener('pointerdown',event=>{clearTimeout(hoverTimer);if(!isRowAction(event))warm(hoverRow(event),true);});
    listBox.addEventListener('touchstart',event=>{clearTimeout(hoverTimer);if(!isRowAction(event))warm(hoverRow(event),true);},{passive:true});
    $('threadList').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target;
      if (!row || typeof row.matches !== 'function' || !row.matches('[role="button"][tabindex="0"]')) return;
      e.preventDefault();
      row.click();
    });
    $('historySearchBtn').onclick=openHistorySearch;
    listBox.addEventListener('contextmenu',e=>{const row=hoverRow(e);if(row?.dataset.tid){e.preventDefault();openHistoryMenuWithRelay(row.dataset.tid);}});
    $('threadList').addEventListener('click', async (e) => {
      const menu=e.target.closest('[data-history-menu]');if(menu){closeSideFilter();openHistoryMenuWithRelay(menu.dataset.historyMenu);return;}
      const archive=e.target.closest('[data-archive-tid]');if(archive){toggleThreadArchive(archive.dataset.archiveTid);return;}
      const newInFolder = e.target.closest('[data-new-in-folder]');
      if (newInFolder) {
        e.stopPropagation();
        const fpath = newInFolder.getAttribute('data-new-in-folder');
        await startFreshCanvas(fpath);
        return;
      }
      const unpinBtn = e.target.closest('[data-unpin-folder]');
      if (unpinBtn) {
        e.stopPropagation();
        const fnorm = unpinBtn.getAttribute('data-unpin-folder');
        const nextFolders = (state.uiPrefs.sidebar_folders || []).filter((x) => normWsPath(x) !== fnorm);
        saveUiPrefs({ sidebar_folders: nextFolders });
        renderThreads();
        return;
      }
      const expandBtn = e.target.closest('[data-expand-folder]');
      if (expandBtn) {
        e.stopPropagation();
        toggleFolderExpand(expandBtn.dataset.expandFolder);
        return;
      }
      const folderHead = e.target.closest('[data-toggle-folder]');
      if (folderHead) {
        const key = normFolderKey(folderHead.dataset.toggleFolder);
        const collapsed = new Set((state.uiPrefs.collapsed_folders || []).map(normFolderKey));
        if (!collapsed.delete(key)) collapsed.add(key);
        saveUiPrefs({ collapsed_folders: [...collapsed] });
        renderThreads();
        return;
      }
      const pcRow = e.target.closest('[data-pcsid]');
      if (pcRow) {
        closeSideFilter();
        await selectPcSession(pcRow.getAttribute('data-pcsid'), true);
        window.TailMotion?.syncSliders?.(true);
        toggleMobileSidebar(false);
        return;
      }
      // 侧栏暂搁徽标一键取消：拦截点击（stopPropagation + preventDefault）避免触发行打开。
      const unsnoozeBtn=e.target.closest('[data-unsnooze-tid]');
      if(unsnoozeBtn){
        e.stopPropagation();
        e.preventDefault();
        const unsnoozeTid=unsnoozeBtn.getAttribute('data-unsnooze-tid')||'';
        if(unsnoozeTid)void window.TailAISidebarTriage?.snoozeThread(unsnoozeTid,'clear');
        return;
      }
      const mcBtn=e.target.closest('[data-manual-confirm]');
      if(mcBtn){e.stopPropagation();void toggleManualConfirm(mcBtn.dataset.manualConfirm);return;}
      const act=e.target.closest('[data-pin],[data-name]');
      if(act){
        const tid=act.dataset.pin||act.dataset.name, thread=state.threads.find(item=>item.id===tid);
        if(!thread) return;
        if(act.dataset.pin) await updateThreadMeta(tid,{pinned:thread.pinned?0:1});
        else openRenameSheet(thread);
        return;
      }
      const del = e.target.closest('[data-del-tid]');
      if (del) {
        e.stopPropagation();
        await confirmSidebarDelete(del, del.dataset.delTid);
        return;
      }
      const row = e.target.closest('[data-tid]');
      if (row) {
        closeSideFilter();
        const thread=state.threads.find(t=>t.id===row.dataset.tid);
        if(thread?.parent_thread_id){
          try{await selectThread(thread.parent_thread_id,true);if(state.activeThreadId===thread.parent_thread_id)openBranch(thread);}catch(err){showToast(err.message);}
        }else await selectThread(row.dataset.tid,true);
        window.TailMotion?.syncSliders?.(true);
        // 切换会话后幂等刷新暂存控件与草稿栈徽标。
        window.TailAIComposerHooks?.syncComposerStashControls?.();
        toggleMobileSidebar(false);
      }
    });

    // 锁定用户手动点击展开/收起的思考与工具折叠状态，防止流式重绘弹回
    $('chatStream').addEventListener('click', handleChatStreamClick);

    // 主对话消息融合卡片统一事件委托：覆盖消息流与侧边分支中的主对话卡片。
    document.addEventListener('click', event => {
      const button = event.target?.closest?.('[data-merge-revert-ask],[data-merge-revert-confirm],[data-merge-revert-cancel],[data-merge-switch-ask],[data-merge-switch-confirm],[data-merge-switch-cancel],[data-merge-retry],[data-merge-retry-send],[data-merge-retry-cancel]');
      if (!button || !button.closest('.main-merge-card')) return;
      void handleMainTurnMergeAction(event, button);
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      const input = event.target?.closest?.('.main-merge-card [data-merge-retry-input]');
      if (!input) return;
      event.preventDefault();
      input.closest('.merge-retry-row')?.querySelector('[data-merge-retry-send]')?.click();
    });

    bindQuoteSelection();

    // 设置内嵌页与独立用量弹窗共用外层容器，重绘后无需重新绑定。
    for (const type of ['mouseover','mouseout','pointerdown','click','keydown']) {
      $('sheetBody')?.addEventListener(type,handleTrendEvent);
    }

    document.body.addEventListener('click', async (e) => {
      // 两个工作区弹窗的目录浏览与原生选择入口统一走事件委托。
      const wsToggle = e.target.closest('[data-ws-browse-toggle]');
      if (wsToggle) { toggleWsBrowser(); return; }
      const wsNative = e.target.closest('[data-ws-native-pick]');
      if (wsNative) {
        if (wsNative.disabled) return;
        wsNative.disabled = true;
        try {
          const path = await pickNativeLocalDirectory(state.workspaceDir);
          if (path) await submitWorkspaceAddition(path, $('wsNameInp')?.value.trim() || '');
        } catch (error) {
          showToast(error?.message || '本机目录选择失败');
        } finally {
          wsNative.disabled = false;
        }
        return;
      }
      const wsNav = e.target.closest('[data-ws-nav]');
      if (wsNav) { await loadWsBrowserDirectory(wsNav.getAttribute('data-ws-nav') || ''); return; }
      if (e.target.closest('[data-ws-up]')) {
        if (wsBrowserState.parentPath !== null) await loadWsBrowserDirectory(wsBrowserState.parentPath);
        return;
      }
      if (e.target.closest('[data-ws-toggle-hidden]')) {
        wsBrowserState.showHidden = !wsBrowserState.showHidden;
        await loadWsBrowserDirectory(wsBrowserState.currentPath);
        return;
      }
      if (e.target.closest('[data-ws-mkdir-toggle]')) {
        wsBrowserState.mkdirOpen = !wsBrowserState.mkdirOpen;
        renderWsBrowserMount();
        if (wsBrowserState.mkdirOpen) $('wsMkdirInp')?.focus();
        return;
      }
      if (e.target.closest('[data-ws-mkdir-cancel]')) {
        wsBrowserState.mkdirOpen = false;
        renderWsBrowserMount();
        return;
      }
      if (e.target.closest('[data-ws-mkdir-submit]')) { await submitWsMkdir(); return; }
      const wsPick = e.target.closest('[data-ws-pick]');
      if (wsPick) {
        if (wsPick.disabled) return;
        await submitWorkspaceAddition(wsPick.getAttribute('data-ws-pick') || '', $('wsNameInp')?.value.trim() || '');
        return;
      }
      // 用量工作台委托：data-usage-select / data-usage-acct-day / data-usage-acct-scope /
      // data-usage-mobile-close / data-usage-alert-jump 统一由 handleUsageChoice 处理。
      if(handleUsageChoice(e.target))return;
      const editRef=e.target.closest('[data-edit-reference]');if(editRef){const ref=state.quotes[Number(editRef.dataset.editReference)];if(ref)selectReference(ref.threadId,ref);return;}
      const link=e.target.closest('[data-history-link]');if(link){if(e.ctrlKey || e.metaKey || e.shiftKey)return;e.preventDefault();await jumpHistory(link.dataset.historyLink);return;}

      // 思考译文：手动点击「译为中文对照 / 收起译文 / 显示中文译文」。
      const thinkBtn=e.target.closest('[data-translate-think]');
      if(thinkBtn){e.preventDefault();await toggleThinkTranslation(thinkBtn.dataset.translateThink,messageViewForNode(thinkBtn));return;}

      // 429/额度限制：一键切换内置引擎的下一个已登录备用账号，成功后可自动重试。
      const switchAcct=e.target.closest('[data-switch-next-acct]');
      if(switchAcct){
        const engine=switchAcct.dataset.switchNextAcct,btn=switchAcct;
        if(btn.disabled)return;
        btn.disabled=true;
        try{
          // 读取按钮携带的当前模型；为空时回退当前会话/引擎的选中模型，供后端按模型筛选与清桶。
          const switchModel=String(switchAcct.dataset.switchNextModel||'').trim()
            || (String(engine)===String(state.selectedEngine||'')?String(state.selectedModel||'').trim():'');
          // 带上当前主引擎与模型：后端据此反向同步子代理账号偏好，并按模型精确切号。
          const res=await apiFetch('/api/engine-accounts/'+encodeURIComponent(engine)+'/switch-next',{method:'POST',body:JSON.stringify({main_engine:state.selectedEngine || '',model:switchModel})});
          syncDefaultAccountMeta(res?.default_account_meta);
          if(res?.switched){
            // ui_prefs 存在时一并合并进分组响应，交由 accountChanged 落地并触发子代理同步
            if(res.group)accountChanged(engine,{...res.group,...(res.ui_prefs?{ui_prefs:res.ui_prefs}:{})},{syncSubagentFromSwitch:true});
            showToast(`已切至备用账号「${res.active_label||res.active_account||'备用'}」`);
            const idx=btn.dataset.regenIdx;
            if(idx!==''&&idx!=null)await replay(Number(idx));
          }else{
            showToast(res?.reason||'没有可用的备用账号');
            await openSettingsSheet('auth');
          }
        }catch(err){showToast(err.message||'切换账号失败');}
        finally{btn.disabled=false;}
        return;
      }

      // CLI 逐跳诊断弹窗内的原地筛选、刷新、复制命令与消息定位。
      const diagFilter=e.target.closest('[data-diag-filter]');
      if(diagFilter){applyCliDiagFilter(diagFilter.dataset.diagFilter);return;}
      if(e.target.closest('[data-diag-refresh]')){void loadCliDiagnostics();return;}
      const diagCopy=e.target.closest('[data-diag-copy]');
      if(diagCopy){
        const cmd=diagCopy.dataset.diagCopy;
        try{await navigator.clipboard.writeText(cmd);showToast('命令已复制');}
        catch{showToast('复制失败，可手动选择命令文本');}
        return;
      }
      const diagJump=e.target.closest('[data-diag-jump]');
      if(diagJump){jumpToCliDiagMessage(diagJump.dataset.diagJump);return;}


      const pinWsBtn = e.target.closest('[data-pin-ws]');
      if (pinWsBtn) {
        const targetPath = pinWsBtn.getAttribute('data-pin-ws');
        pinFolderToSidebar(targetPath);
        closeSheet();
        await startFreshCanvas(targetPath);
        showToast(`已将「${workspaceLabelForPath(targetPath)}」加入侧边栏`);
        return;
      }

      if (e.target.closest('[data-open-custom-mgr]')) {
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        resetCustomDraft();
        openCustomManagerSheet();
        return;
      }

      if (e.target.closest('[data-open-pty]')) { openPtyDrawer(); return; }
      const detailButton = e.target.closest('[data-gw-detail-toggle], [data-gw-detail-close]');
      if (detailButton) {
        setGatewayDetailOpen(detailButton.dataset.gwDetailToggle === 'magpie' && !state.gwDetailOpen);
        return;
      }
      const budgetToggle = e.target.closest('[data-budget-toggle]');
      if (budgetToggle || e.target.closest('[data-budget-close]')) {
        const id = budgetToggle?.dataset.budgetToggle;
        editProviderBudget(id && id !== state.budgetEditingId ? id : '');
        return;
      }
      const sinceMode = e.target.closest('[data-budget-since-mode]');
      if (sinceMode) {
        const form = sinceMode.form, mode = sinceMode.dataset.budgetSinceMode;
        form.elements.total_limit_since_mode.value = mode;
        const at = form.elements.total_limit_since_at;
        // 切到指定时间且尚未填写时，按应用时区预填当前时间。
        if (mode === 'custom' && at && !at.value.trim()) at.value = formatBudgetSinceInput(Date.now() / 1000);
        syncBudgetSinceUi(form);
        if (form.id === 'customProviderForm') {
          state.customDraft.total_limit_since_mode = mode;
          if (at) state.customDraft.total_limit_since_at = at.value;
        }
        return;
      }
      const preset = e.target.closest('[data-budget-preset]');
      if (preset) {
        const field=preset.form?.elements[preset.dataset.budgetField];
        if(field){field.value=preset.dataset.budgetPreset;field.dispatchEvent(new Event('input',{bubbles:true}));field.focus();}
        return;
      }
      const usageLink=e.target.closest('[data-open-usage]');
      if (usageLink) {
        await openUsageBudget(usageLink.dataset.budgetFocus);
        return;
      }

      if (e.target.closest('[data-open-model]')) {
        openModelSheet();
        return;
      }

      const utab = e.target.closest('[data-usage-tab]');
      if (utab) {
        syncCustomDraftInputs();
        const tab = utab.getAttribute('data-usage-tab');
        if (typeof setUsageTab === 'function') {
          setUsageTab(tab);
        } else {
          state.usageTab = tab;
          redrawUsageView();
        }
        window.TailMotion?.syncSliders?.(true);
        $('sheetBody').scrollTop = 0;
        if (state.usageTab === 'analytics' && state.usageAnalyticsStale) {
          state.usageAnalyticsStale = false;
          if (typeof refreshUsageAnalyticsOnly === 'function') void refreshUsageAnalyticsOnly();
          else if (typeof refreshUsageView === 'function') void refreshUsageView(true, false, false);
        }
        return;
      }

      // 领取或切换后按逻辑引擎刷新主卡与各号配额，双站状态互不串用。
      const refreshWbCheckin = async (engine, acct, res) => {
        if (!acct && state.usageCache && Array.isArray(state.usageCache.quotas)) {
          const wbCard = state.usageCache.quotas.find((x) => x.engine === engine);
          if (wbCard && res.checkin) wbCard.checkin = res.checkin;
        }
        if (typeof refreshEngineQuotaCard === 'function') await refreshEngineQuotaCard(engine);
        else if (typeof queryEngineQuota === 'function') await queryEngineQuota(engine);
        else if (typeof refreshUsageView === 'function') await refreshUsageView(true);
        if (typeof loadEngineAccountQuotas === 'function' && state.accountQuotas?.[engine]) {
          await loadEngineAccountQuotas(engine, true);
        }
      };

      // WorkBuddy 双站手动领取积分（主卡与分账号子卡共用，可选 account 参数）
      const wbClaim = e.target.closest('#wbClaimNowBtn,[data-wb-claim-acct]');
      if (wbClaim) {
        const btn = wbClaim;
        const engine = btn.dataset.wbEngine || btn.closest('[data-engine]')?.dataset.engine || 'workbuddy';
        const acct = btn.getAttribute('data-wb-claim-acct') || '';
        btn.disabled = true;
        btn.textContent = '领取中…';
        try {
          const res = await apiFetch('/api/workbuddy/checkin/claim', {
            method: 'POST',
            body: JSON.stringify(acct ? { account: acct, engine } : { engine })
          });
          await refreshWbCheckin(engine, acct, res);
          if (!res.ok && res.message) showToast(res.message);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '重试领取';
          showToast(err.message || '签到请求失败');
        }
        return;
      }

      // WorkBuddy 双站随机自动领取开关（主卡与分账号子卡共用，可选 account 参数）
      const wbTog = e.target.closest('[data-wb-toggle]');
      if (wbTog) {
        const engine = wbTog.dataset.wbEngine || wbTog.closest('[data-engine]')?.dataset.engine || 'workbuddy';
        const nextEnabled = wbTog.getAttribute('data-wb-toggle') === '1';
        const acct = wbTog.getAttribute('data-wb-acct') || '';
        wbTog.disabled = true;
        wbTog.textContent = '保存中…';
        try {
          const res = await apiFetch('/api/workbuddy/checkin/toggle', {
            method: 'POST',
            body: JSON.stringify(acct ? { enabled: nextEnabled, account: acct, engine } : { enabled: nextEnabled, engine })
          });
          await refreshWbCheckin(engine, acct, res);
          if (!res.ok && res.message) showToast(res.message);
        } catch (err) {
          showToast(err.message || '签到开关保存失败');
        } finally {
          wbTog.disabled = false;
        }
        return;
      }

      // AGY Live On-Demand Quota Query：closest 兼容按钮内部节点，查询中禁用时忽略重复点击。
      const agyQueryTarget = e.target.closest('#agyQueryQuotaBtn');
      if (agyQueryTarget) {
        if (agyQueryTarget.disabled) return;
        const ok = typeof queryAgyQuota === 'function' ? await queryAgyQuota() : false;
        if (usageVisible()) showToast(ok ? 'Antigravity 额度已更新' : 'Antigravity 额度未更新，请查看卡片提示');
        return;
      }

      // GLM & Kimi Key Config Sheets
      if (e.target.closest('[data-cfg-glm]')) {
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        openGlmKeySheet();
        return;
      }
      const glmSiteBtn = e.target.closest('[data-glm-site]');
      if (glmSiteBtn) {
        const curVal = $('glmKeyInp') ? $('glmKeyInp').value : '';
        state.glmDraftSite = glmSiteBtn.getAttribute('data-glm-site');
        renderGlmKeySheet();
        if ($('glmKeyInp')) $('glmKeyInp').value = curVal;
        return;
      }
      if (e.target.id === 'clearGlmKeyBtn') {
        const res = await apiFetch('/api/providers/glm-key', {
          method: 'POST',
          body: JSON.stringify({ account: keyDraft.account, api_key: '__CLEAR__', site: state.glmDraftSite })
        });
        state.glmConfig = res.glm_config;
        if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
        replaceEngines(res.engines || state.engines);
        invalidateUsageSnapshot();
        syncControlsUI();
        openSettingsSheet('auth');
        refreshOverview();
        return;
      }

      if (e.target.closest('[data-cfg-kimi]')) {
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        openKimiKeySheet();
        return;
      }
      if (e.target.id === 'clearKimiKeyBtn') {
        const res = await apiFetch('/api/providers/kimi-key', {
          method: 'POST',
          body: JSON.stringify({ account: keyDraft.account, api_key: '__CLEAR__' })
        });
        state.kimiConfig = res.kimi_config;
        if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
        replaceEngines(res.engines || state.engines);
        invalidateUsageSnapshot();
        syncControlsUI();
        openSettingsSheet('auth');
        refreshOverview();
        return;
      }

      const gwTab = e.target.closest('[data-gw-tab]');
      if (gwTab) { setGatewayDiscoverTab(gwTab.dataset.gwTab); return; }
      const gwCopy = e.target.closest('[data-gw-copy-url]');
      if (gwCopy) { await copyGatewayEndpoint(gwCopy); return; }
      const gatewayButton = e.target.closest('[data-gw-action]');
      if (gatewayButton) { await gatewayAction(gatewayButton); return; }

      const editCustom = e.target.closest('[data-edit-custom], [data-official-preset]');
      if (editCustom) {
        const pid = editCustom.dataset.editCustom || officialId;
        if (editCustom.hasAttribute('data-official-preset') && state.customDraft.id === officialId) {
          // 再次点击官方预设视为收起表单，回到干净的渠道列表。
          resetCustomDraft();
          state.customFormOpen = false;
          refreshCustomPane();
          return;
        }
        state.customFormOpen = true;
        if (pid !== officialId || state.customDraft.id !== officialId) {
          loadCustomDraftFromId(pid);
          refreshCustomPane();
        }
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        openCustomManagerSheet();
        requestAnimationFrame(() => $('customProviderForm')?.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest'}));
        return;
      }

      if (e.target.closest('#openNewChannelFormBtn')) {
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        resetCustomDraft();
        state.customFormOpen = true;
        refreshCustomPane();
        requestAnimationFrame(() => $('customProviderForm')?.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest'}));
        return;
      }

      if (e.target.closest('#closeCustomFormBtn')) {
        resetCustomDraft();
        state.customFormOpen = false;
        refreshCustomPane();
        // 收起后表单已离开脏检查范围，重建草稿基线，避免旧快照把收起误判为未保存。
        if (typeof resetSettingsCustomDraftBaseline === 'function') resetSettingsCustomDraftBaseline();
        return;
      }

      const editQuotaBtn = e.target.closest('[data-edit-custom-quota]');
      if (editQuotaBtn) {
        const pid = editQuotaBtn.dataset.editCustomQuota;
        if (!pid) return;
        if (typeof resetUsageWorkbenchShell === 'function') resetUsageWorkbenchShell();
        loadCustomDraftFromId(pid);
        state.customFormOpen = true;
        openCustomManagerSheet();
        refreshCustomPane();
        // 从用量弹窗切入时设置页刚重建，延后一帧再展开额度区块并聚焦预设选择。
        requestAnimationFrame(() => {
          const details = $('remoteQuotaDetails');
          if (details) details.open = true;
          const select = $('cpRqPresetSel');
          if (!select) return;
          select.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center'});
          select.focus({preventScroll: true});
        });
        return;
      }

      const checkQuotaBtn = e.target.closest('[data-check-provider-quota]');
      if (checkQuotaBtn) {
        const pid = checkQuotaBtn.dataset.checkProviderQuota;
        if (!pid || state.providerQuotaChecking[pid]) return;
        const isIconOnly = checkQuotaBtn.dataset.iconOnly === '1' || checkQuotaBtn.classList.contains('usage-icon-btn');
        clearProviderQuotaRefreshDone(pid, false);
        state.providerQuotaChecking[pid] = true;
        refreshCustomPane();
        if (typeof redrawUsageView === 'function') redrawUsageView();
        try {
          const resp = await fetch('/api/custom-providers/test-remote-quota', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({provider_id: pid})
          });
          if (resp.status === 401) {
            openLockScreen();
            return;
          }
          const data = await resp.json().catch(() => ({}));
          const result = (data && data.remote_quota && typeof data.remote_quota === 'object')
            ? data.remote_quota
            : {ok: false, error: data.detail || data.error || ('HTTP ' + resp.status)};
          state.providerQuotaLive[pid] = result;
          const cached = (state.usageCache?.custom_providers || []).find(row => row.id === pid);
          if (cached) {
            cached.remote_quota = result;
            persistUsageSnapshot();
          }
          if (result.ok === true) markProviderQuotaRefreshDone(pid, 1200);
          else clearProviderQuotaRefreshDone(pid, false);
          // 纯图标按钮用原地绿勾替代成功提示；文字按钮保留原有轻量提示。
          if (!isIconOnly || result.ok !== true) showToast(result.ok ? '余额已刷新' : (result.error || '余额查询失败'));
        } catch (err) {
          state.providerQuotaLive[pid] = {ok: false, error: err.message || '网络请求失败'};
          clearProviderQuotaRefreshDone(pid, false);
          showToast(err.message || '余额查询失败');
        } finally {
          delete state.providerQuotaChecking[pid];
          refreshCustomPane();
          if (typeof redrawUsageView === 'function') redrawUsageView();
        }
        return;
      }

      if (e.target.id === 'authLogoutBtn' || e.target.id === 'authLogoutAllBtn') {
        const btn = e.target;
        if (btn.disabled) return;
        const allSessions = e.target.id === 'authLogoutAllBtn';
        btn.disabled = true;
        try {
          const res = await apiFetch('/api/auth/logout', {
            method: 'POST',
            body: JSON.stringify({ all_sessions: allSessions })
          });
          closeSheet();
          if (res.auth?.admin_node_bypass === true && res.auth?.unlocked === true) {
            applyAuthStatus(res.auth);
            showToast('已注销全部公网设备');
            return;
          }
          openLockScreen(allSessions ? '已注销全部公网设备，请重新登录' : '已退出当前设备，请重新登录', res.auth);
          showToast(allSessions ? '已注销全部公网设备' : '已退出当前设备');
        } catch (err) {
          showToast(err.message || '退出失败');
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
        return;
      }

      if (e.target.id === 'authDisableBtn') {
        const btn = e.target;
        if (btn.disabled) return;
        const curPwd = $('curPassInp') ? $('curPassInp').value : '';
        const errBox = $('authFormErr');
        if (errBox) errBox.hidden = true;
        if (!curPwd) {
          if (errBox) {
            errBox.textContent = '关闭密码保护前请先输入当前密码校验身份';
            errBox.hidden = false;
          }
          $('curPassInp')?.focus();
          return;
        }
        btn.disabled = true;
        try {
          const res = await apiFetch('/api/auth/credentials', {
            method: 'POST',
            body: JSON.stringify({ disable_password: true, current_password: curPwd })
          });
          state.hasPasscode = Boolean(res.has_password);
          if (res.auth) state.authInfo = Object.assign({}, state.authInfo, res.auth);
          const bodyBox = $('securityPaneBody');
          if (bodyBox && typeof securityContent === 'function') bodyBox.innerHTML = securityContent();
          showToast('已关闭密码保护');
        } catch (err) {
          if (errBox) {
            errBox.textContent = err.message || '关闭失败';
            errBox.hidden = false;
          }
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
        return;
      }

      if (e.target.id === 'resetCustomDraftBtn') {
        resetCustomDraft();
        refreshCustomPane();
        // 重置草稿后重建基线并同步底部保存栏，避免清空后的表单仍按旧快照判脏。
        if (typeof resetSettingsCustomDraftBaseline === 'function') resetSettingsCustomDraftBaseline();
        return;
      }

      const importLocalGw = e.target.closest('[data-gw-import-local]');
      if (importLocalGw) {
        if (importLocalGw.disabled) return;
        const gatewayId = importLocalGw.getAttribute('data-gw-import-local');
        importLocalGw.disabled = true;
        try {
          // 导入成功后 gatewayMutation 内部已重绘发现区与凭据池。
          await gatewayMutation('import', 'POST', {source: 'local_gateway', gateway_id: gatewayId}, '本机网关已导入');
        } finally {
          if (importLocalGw.isConnected) importLocalGw.disabled = false;
        }
        return;
      }

      const presetBtn = e.target.closest('[data-provider-preset]');
      if (presetBtn) {
        const presetId = presetBtn.getAttribute('data-provider-preset');
        // 官方预设直接载入官方渠道草稿，避免被当成普通兼容渠道保存。
        if (presetId === 'openai_official' || presetId === officialId) {
          loadCustomDraftFromId(officialId);
          state.customDraft.preset_id = 'openai_official';
          state.customFormOpen = true;
          refreshCustomPane();
          // 载入预设后同步底部保存栏状态。
          if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
          $('cpKeyInp')?.focus();
          return;
        }
        const rawPresets = state.providerPresets;
        const presets = Array.isArray(rawPresets) ? rawPresets : rawPresets && typeof rawPresets === 'object' ? Object.values(rawPresets) : [];
        const p = presets.find(item => item && item.id === presetId);
        if (!p) return;
        syncCustomDraftInputs();
        // 新建态下保留用户已输入的 Key，编辑态改为预设新建渠道时不再沿用旧渠道。
        const keepKey = state.customDraft.id ? '' : (state.customDraft.api_key || '');
        const keepExit = state.customDraft.default_exit;
        // 后端预设的额度字段是 remote_quota_preset，只有旧数据才回落到 remote_quota。
        const presetQuota = p.remote_quota_preset
          ? {enabled: true, preset: p.remote_quota_preset}
          : (p.remote_quota && typeof p.remote_quota === 'object' ? JSON.parse(JSON.stringify(p.remote_quota)) : null);
        state.customDraft = {
          id: '',
          name: p.name || p.id,
          base_url: p.base_url || '',
          api_key: keepKey,
          protocol: normalizeGatewayProtocol(p.protocol || 'openai'),
          default_exit: keepExit,
          default_model: p.default_model || '',
          models: Array.isArray(p.models) ? [...p.models] : [],
          preset_id: p.id,
          bind_engine: p.suggested_cli || '',
          bind_activate: false,
          remote_quota: presetQuota,
          remote_quota_test: null,
          remote_quota_testing: false,
          mount_pending: false
        };
        state.customFormOpen = true;
        refreshCustomPane();
        // 载入预设后同步底部保存栏状态。
        if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
        $('cpKeyInp')?.focus();
        return;
      }

      if (e.target.id === 'testRemoteQuotaBtn') {
        const btn = e.target;
        if (btn.disabled) return;
        syncCustomDraftInputs();
        const form = btn.closest('form');
        const rq = typeof readDraftRemoteQuota === 'function' ? readDraftRemoteQuota(form) : state.customDraft.remote_quota;
        if (!rq || rq.enabled === false) {
          showToast('请先选择远端额度预设');
          return;
        }
        const payload = state.customDraft.id
          ? {provider_id: state.customDraft.id, remote_quota: rq}
          : {base_url: state.customDraft.base_url, api_key: state.customDraft.api_key, default_exit: state.customDraft.default_exit, remote_quota: rq};
        btn.disabled = true;
        btn.textContent = '测试中…';
        state.customDraft.remote_quota_testing = true;
        try {
          // 上游失败时后端返回 400 + 已脱敏的 remote_quota，这里按普通响应解析。
          const resp = await fetch('/api/custom-providers/test-remote-quota', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(payload)
          });
          if (resp.status === 401) {
            openLockScreen();
            return;
          }
          const data = await resp.json().catch(() => ({}));
          const result = (data && data.remote_quota && typeof data.remote_quota === 'object')
            ? data.remote_quota
            : {ok: false, error: data.detail || data.error || ('HTTP ' + resp.status)};
          state.customDraft.remote_quota_test = result;
          const resultBox = $('cpRqTestResult');
          if (resultBox) resultBox.innerHTML = renderProviderRemoteQuota(result);
        } catch (err) {
          state.customDraft.remote_quota_test = {ok: false, error: err.message || '网络请求失败'};
          const resultBox = $('cpRqTestResult');
          if (resultBox) resultBox.innerHTML = renderProviderRemoteQuota(state.customDraft.remote_quota_test);
        } finally {
          if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = '测试余额查询';
          }
          state.customDraft.remote_quota_testing = false;
        }
        return;
      }

      const delCustom = e.target.closest('[data-del-custom]');
      if (delCustom) {
        const pid = delCustom.getAttribute('data-del-custom');
        const res = await apiFetch(`/api/custom-providers/${encodeURIComponent(pid)}`, { method: 'DELETE' });
        if (state.customDraft.id === pid) resetCustomDraft();
        applyGatewayResult(res);
        refreshCustomPane();
        return;
      }

      const delExit = e.target.closest('[data-del-exit]');
      if (delExit) {
        if (delExit.disabled) return;
        const eid = delExit.getAttribute('data-del-exit');
        delExit.disabled = true;
        try {
          const res = await apiFetch(`/api/settings/exits/${encodeURIComponent(eid)}`, {method: 'DELETE'});
          state.exits = res.exits || state.exits;
          state.customExits = res.custom_exits || {};
          if (state.selectedExit === eid) state.selectedExit = 'auto';
          syncControlsUI();
          refreshSettingsFold('network', 'customExitsFold');
          showToast('出口已更新');
        } catch (err) {
          delExit.disabled = false;
          showToast(err.message || '删除出口失败');
        }
        return;
      }

      const delModelMeta = e.target.closest('[data-del-model-meta]');
      if (delModelMeta) {
        if (delModelMeta.disabled) return;
        const mid = delModelMeta.getAttribute('data-del-model-meta');
        delModelMeta.disabled = true;
        try {
          const res = await apiFetch(`/api/settings/model-metadata/${encodeURIComponent(mid)}`, {method: 'DELETE'});
          state.modelMetadataOverrides = res.overrides || {};
          if (res.context_windows) state.contextWindows = res.context_windows;
          // 删除覆盖后同样同步费率并清空阶段指标缓存。
          if (res.model_pricing && typeof res.model_pricing === 'object') state.modelPricing = res.model_pricing;
          if (typeof invalidateStageCache === 'function') invalidateStageCache();
          syncControlsUI();
          refreshSettingsFold('auth', 'modelMetadataFold');
          showToast('已删除模型覆盖');
        } catch (err) {
          delModelMeta.disabled = false;
          showToast(err.message || '删除模型覆盖失败');
        }
        return;
      }

      const delLocalGw = e.target.closest('[data-del-local-gw]');
      if (delLocalGw) {
        if (delLocalGw.disabled) return;
        const gwId = delLocalGw.getAttribute('data-del-local-gw');
        delLocalGw.disabled = true;
        try {
          const nextList = (Array.isArray(state.localGateways) ? state.localGateways : []).filter((item) => item && item.id !== gwId);
          const res = await apiFetch('/api/settings/local-gateways', {method: 'POST', body: JSON.stringify({local_gateways: nextList})});
          state.localGateways = res.local_gateways || [];
          state.gatewayPluginConfig = res.gateway_plugin_config || state.gatewayPluginConfig;
          state.gatewayDiscover = null;
          refreshSettingsFold('auth', 'localGatewaysFold');
          showToast('已删除本机网关');
        } catch (err) {
          delLocalGw.disabled = false;
          showToast(err.message || '删除本机网关失败');
        }
        return;
      }

      const delPtyLogin = e.target.closest('[data-del-pty-login]');
      if (delPtyLogin) {
        if (delPtyLogin.disabled) return;
        const loginId = delPtyLogin.getAttribute('data-del-pty-login');
        delPtyLogin.disabled = true;
        try {
          const nextList = (state.workbenchCustomization?.custom_pty_logins || []).filter((item) => item && item.id !== loginId);
          const res = await apiFetch('/api/settings/workbench-customization', {method: 'POST', body: JSON.stringify({custom_pty_logins: nextList})});
          state.workbenchCustomization = res.workbench_customization || state.workbenchCustomization;
          renderPtyLoginMenu();
          refreshSettingsFold('system', 'workbenchCustomFold');
          showToast('已移除快捷登录按钮');
        } catch (err) {
          delPtyLogin.disabled = false;
          showToast(err.message || '移除快捷登录失败');
        }
        return;
      }

      const fetchOfficial = e.target.closest('[data-fetch-official]');
      if (fetchOfficial) {
        const origTxt = fetchOfficial.textContent;
        fetchOfficial.disabled = true;
        fetchOfficial.textContent = '拉取中…';
        try {
          const res = await apiFetch('/api/providers/openai-official/refresh-models', { method: 'POST' });
          applyGatewayResult(res, { resetModel: false, clearUsage: false });
          refreshCustomPane();
          const added = Number(res?.added_count || 0);
          const count = Number(res?.count || 0);
          showToast(added > 0 ? `已拉取 ${count} 个官方模型（新增 ${added} 个）` : `官方模型列表已是最新（共 ${count} 个）`);
        } catch (err) {
          fetchOfficial.disabled = false;
          fetchOfficial.textContent = origTxt;
          showToast(err.message || '拉取官方模型失败');
        }
        return;
      }

      const fetchSaved = e.target.closest('[data-fetch-saved]');
      if (fetchSaved) {
        const pid = fetchSaved.getAttribute('data-fetch-saved');
        const origTxt = fetchSaved.textContent;
        fetchSaved.textContent = '拉取中…';
        try {
          const res = await apiFetch('/api/custom-providers/fetch-models', {
            method: 'POST',
            body: JSON.stringify({ provider_id: pid })
          });
          const cpRes = await apiFetch('/api/custom-providers');
          applyGatewayResult({...res,custom_providers:cpRes.custom_providers});
          refreshCustomPane();
        } catch (err) {
          fetchSaved.textContent = origTxt;
          showToast(err.message || '拉取模型失败');
        }
        return;
      }

      const dProto = e.target.closest('[data-draft-proto]');
      if (dProto) {
        syncCustomDraftInputs();
        state.customDraft.protocol = dProto.getAttribute('data-draft-proto');
        state.customDraft.mount_pending = false;
        refreshCustomPane();
        return;
      }

      const dExit = e.target.closest('[data-draft-exit]');
      if (dExit) {
        syncCustomDraftInputs();
        state.customDraft.default_exit = dExit.getAttribute('data-draft-exit');
        state.customDraft.mount_pending = false;
        refreshCustomPane();
        // 出口路由即时生效，给出已保存提示。
        if (typeof markSettingsSavedFlash === 'function') markSettingsSavedFlash('已即时保存');
        return;
      }

      const dDefMod = e.target.closest('[data-draft-defmod]');
      if (dDefMod) {
        syncCustomDraftInputs();
        state.customDraft.default_model = dDefMod.getAttribute('data-draft-defmod');
        refreshCustomPane();
        return;
      }

      if (e.target.id === 'fetchDraftModelsBtn') {
        syncCustomDraftInputs();
        const btn = e.target;
        btn.disabled = true;
        btn.textContent = '拉取中…';
        try {
          const res = await apiFetch('/api/custom-providers/fetch-models', {
            method: 'POST',
            body: JSON.stringify({
              base_url: state.customDraft.base_url,
              api_key: state.customDraft.api_key,
              provider_id: state.customDraft.id,
              default_exit: state.customDraft.default_exit
            })
          });
          state.customDraft.models = res.models || [];
          if (!state.customDraft.default_model && state.customDraft.models.length) {
            state.customDraft.default_model = state.customDraft.models[0];
          }
          refreshCustomPane();
          const msgEl = $('cpFetchMsg');
          if (msgEl) {
            msgEl.hidden = false;
            msgEl.style.color = 'var(--ok)';
            msgEl.textContent = `✓ 成功拉取 ${res.count} 个模型！点击下方「保存」即可随时切换选模。`;
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '获取模型';
          const msgEl = $('cpFetchMsg');
          if (msgEl) {
            msgEl.hidden = false;
            msgEl.style.color = 'var(--err)';
            msgEl.textContent = err.message || '获取模型列表失败';
          }
        }
        return;
      }

      const udays = e.target.closest('[data-usage-days]');
      if (udays) {
        // 点击切换只触发局部渲染，不再前置强制全页滑块同步回流。
        await changeUsageDays(Number(udays.dataset.usageDays));
        return;
      }

      // 使用 closest 兼容点击按钮内部节点；刷新中禁用时直接忽略重复点击。
      const refreshUsageTarget = e.target.closest('#refreshUsageBtn');
      if (refreshUsageTarget) {
        if (refreshUsageTarget.disabled) return;
        // 新工作台顶栏刷新统一强刷全部引擎与完整统计；旧配额页强刷全部引擎，旧统计页仅强刷统计。
        const workbenchMounted = Boolean($('sheetBody')?.querySelector?.('[data-usage-workbench]'));
        if (workbenchMounted || state.usageTab === 'quotas') {
          if (typeof refreshUsageView === 'function') await refreshUsageView(true, true, true);
        } else if (typeof refreshUsageAnalyticsOnly === 'function') {
          await refreshUsageAnalyticsOnly({ force: true, manual: true });
        } else if (typeof refreshUsageView === 'function') {
          await refreshUsageView(true, false, false);
        }
        return;
      }

      const ptyUsage = e.target.closest('[data-pty-usage]');
      if (ptyUsage) {
        openNativeTuiUsageInPty(ptyUsage.getAttribute('data-pty-usage'));
        return;
      }

      const sexit = e.target.closest('[data-set-exit]');
      if (sexit) {
        // 先核对固定接管态：已被本机网关/渠道默认/账号固定出口接管时，严禁弹误导性的「已切换」提示。
        const effective = typeof resolveEffectiveExitInfo === 'function' ? resolveEffectiveExitInfo() : null;
        const lockState = typeof exitEffectiveLockState === 'function'
          ? exitEffectiveLockState(effective)
          : { locked: Boolean(effective?.locked), lockHint: effective?.lockHint || '' };
        if (lockState.locked) {
          showToast(lockState.lockHint || effective?.lockHint || '当前出口已被固定接管，无法临时切换', 3200);
          return;
        }
        state.selectedExit = sexit.getAttribute('data-set-exit');
        rememberModelChoice();
        syncControlsUI();
        if (typeof syncModelPopoverEgress === 'function') syncModelPopoverEgress();
        if ($('settingsPane')?.dataset.tab === 'network') {
          openSettingsSheet('network');
          showToast('已切换当前对话出口');
        } else {
          closeSheet();
        }
        return;
      }

      const spexit = e.target.closest('[data-set-pty-exit]');
      if (spexit) {
        const eid = spexit.getAttribute('data-set-pty-exit');
        const res = await apiFetch('/api/pty/exit', { method: 'POST', body: JSON.stringify({ exit_id: eid }) });
        state.ptyExitId = res.pty_exit_id;
        syncControlsUI();
        closeSheet();
        showToast('终端出口已切换，对新建终端连接生效');
        if (state.ptyWs && state.ptyWs.readyState === WebSocket.OPEN && state.xterm) {
          const ip = res.probe && res.probe.ip ? res.probe.ip : eid;
          state.xterm.writeln(`\r\n\x1b[32m[终端默认出口已切换至: ${eid} (${ip})，对新建终端连接生效]\x1b[0m`);
        }
        return;
      }

      const sws = e.target.closest('[data-set-ws]');
      if (sws) {
        state.workspaceDir = sws.getAttribute('data-set-ws');
        saveUiPrefs({ last_workspace_dir: state.workspaceDir });
        syncControlsUI();
        if (state.activeThreadId) {
          await apiFetch(`/api/threads/${encodeURIComponent(state.activeThreadId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ workspace_dir: state.workspaceDir })
          });
          const idx = state.threads.findIndex((t) => t.id === state.activeThreadId);
          if (idx >= 0) state.threads[idx].workspace_dir = state.workspaceDir;
          renderThreads();
        }
        closeSheet();
        return;
      }

      const authAct = e.target.closest('[data-auth-action]');
      if (authAct) {
        triggerAuthForEngine(authAct.getAttribute('data-auth-action'));
        return;
      }

      const loginBtn = e.target.closest('[data-login-engine]');
      if (loginBtn) {
        loginEngineInPty(loginBtn.getAttribute('data-login-engine'), $('kimiKeyForm') && !$('sheetOverlay').hidden ? keyDraft.account : undefined);
        return;
      }

      const starter = e.target.closest('[data-starter]');
      if (starter) {
        $('promptInput').value = starter.getAttribute('data-starter');
        sendOrStop();
        return;
      }

      const fileBadge = e.target.closest('[data-copy-path]');
      if(fileBadge){
        const badgePath=fileBadge.dataset.copyPath||'';
        const isDir=fileBadge.classList.contains('is-dir')||fileBadge.dataset.fileKind==='dir';
        // 目录胶囊直接复制并明确提示目录路径，不进入预览。
        if(isDir){
          showToast(await copyTextSafe(badgePath)?'已复制目录路径':'复制失败');
          return;
        }
        // 本地未同步 Windows 图片不可预览：保持复制并提示。
        if(fileBadge.classList.contains('is-local-win-img')){
          showToast(await copyTextSafe(badgePath)?'已复制文件路径':'复制失败');
          return;
        }
        // Shift/Alt 强复制修饰键：直接复制文件路径。
        if(e.shiftKey||e.altKey){
          showToast(await copyTextSafe(badgePath)?'已复制文件路径':'复制失败');
          return;
        }
        // Ctrl/Cmd+点击：在浏览器新标签页打开独立 /file-preview。
        if(e.ctrlKey||e.metaKey){
          const bridge=window.TailAIPreviewBridge;
          if(badgePath && bridge && typeof bridge.openPreviewInNewTab==='function'){
            e.preventDefault();
            bridge.openPreviewInNewTab(badgePath,state.workspaceDir);
            return;
          }
        }
        // 普通单击：右侧预览面板新增/切换标签页；失败时降级复制并给出具体原因。
        const bridge=window.TailAIPreviewBridge;
        if(badgePath && bridge && typeof bridge.openPreviewByPath==='function'){
          try{
            const res=await bridge.openPreviewByPath(badgePath,state.workspaceDir);
            if(res && res.ok===true)return;
            const copied=await copyTextSafe(badgePath);
            const reason=res && res.reason ? res.reason : '';
            if(copied) showToast(reason?(reason+'，已复制路径'):'无法预览，已复制文件路径');
            else showToast(reason?(reason+'，复制失败'):'无法预览，复制失败');
            return;
          }catch(_){/* 预览异常时走下方降级复制 */}
        }
        // 预览桥不可用或异常：优雅降级走原逻辑复制路径。
        const copiedFallback=await copyTextSafe(badgePath);
        showToast(copiedFallback?(bridge&&typeof bridge.openPreviewByPath==='function'?'无法预览，已复制文件路径':'已复制文件路径'):'复制失败');
        return;
      }
      const wrapBtn=e.target.closest('[data-wrap-code]');
      if (wrapBtn) {
        const pre=document.getElementById(wrapBtn.dataset.wrapCode)?.closest('pre');
        if (pre) {
          const wrapped=pre.classList.toggle('is-wrapped'), key=wrapKey(wrapBtn.dataset.wrapCode);
          if (wrapped) wrappedCode.add(key); else wrappedCode.delete(key);
          // 换行状态变化后递增修订号，确保 Markdown 渲染缓存不会返回旧类名。
          markdownRenderRevision++;
          wrapBtn.setAttribute('aria-pressed',String(wrapped));
        }
        return;
      }
      const commandBtn=e.target.closest('[data-copy-command]');
      if (commandBtn) { if(await copyTextSafe(commandBtn.dataset.copyCommand))showToast('✓ 已复制命令'); return; }
      const preview=e.target.closest('[data-preview-svg]');
      if(preview){const card=preview.closest('.code-card'),old=card.querySelector('.svg-preview-img');
        if(old)old.remove();else{const img=document.createElement('img');img.className='svg-preview-img';img.alt='SVG Preview';img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(card.querySelector('pre code').textContent);card.append(img);}
        preview.setAttribute('aria-expanded',String(!old));return;
      }
      const toggle=e.target.closest('[data-toggle-mermaid]');
      if(toggle){const stage=toggle.closest('.mermaid-card').querySelector('.mermaid-stage');
        if(stage.querySelector('svg'))stage.classList.toggle('show-source');else renderDiagram(stage,true);return;
      }
      const convLink=e.target.closest('a.md-file-chip[href^="conversation://"]');
      if(convLink){
        e.preventDefault();
        const cid=convLink.getAttribute('href').replace(/^conversation:\/\//,'').trim();
        if(convLink.dataset.convKind){await openConversationChip(convLink.dataset.convKind,cid);return;}
        const tHit=(state.threads||[]).find(t=>t.id===cid);
        const pcHit=!tHit&&(state.pcSessions||[]).find(s=>s.id===cid||s.native_session_id===cid);
        if(tHit){state.sideScope='cloud';await selectThread(tHit.id,true);}
        else if(pcHit){state.sideScope='pc';await selectPcSession(pcHit.id,true);}
        else if(state.threadHistoryEnabled && parsedReference('conversation://'+cid))await jumpHistory(cid);
        else if(await copyTextSafe(cid))showToast('✓ 已复制会话 ID');
        return;
      }
      const drawing=e.target.closest('.mermaid-stage svg');
      if(drawing){
        const xml=new XMLSerializer().serializeToString(drawing);
        $('fullImage').src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(xml);
        $('fullImage').alt='Mermaid Diagram';
        $('imageOverlay').hidden=false;
        if (typeof syncImageOverlayRootClass === 'function') syncImageOverlayRootClass();
        $('imageOverlay').focus();
        return;
      }
      const copyCodeBtn = e.target.closest('[data-copy-code]');
      if (copyCodeBtn) {
        const codeEl = document.getElementById(copyCodeBtn.getAttribute('data-copy-code'));
        if (codeEl && await copyTextSafe(codeEl.textContent || '')) {
          copyCodeBtn.textContent = '✓ 已复制';
          // 复制成功反馈与原有按钮文案计时并行，不改变剪贴板及文案行为。
          window.TailMotion?.flashCopied?.(codeEl, copyCodeBtn);
          setTimeout(() => { copyCodeBtn.textContent = '复制'; }, 1400);
        }
        return;
      }

      const copyMsgBtn = e.target.closest('[data-copy-msg]');
      if (copyMsgBtn) {
        const mIdx = Number(copyMsgBtn.getAttribute('data-copy-msg'));
        const view = messageViewForNode(copyMsgBtn), msgObj = view.messages[mIdx];
        if (msgObj) {
          const cleanTxt = msgObj.role === 'assistant'
            ? extractInlineThink(msgObj.content, msgObj.thinking).content
            : cleanMessageDisplayText(msgObj.content || '', 'user');
          if (await copyTextSafe(cleanTxt)) {
            copyMsgBtn.classList.add('is-copied');
            const lbl = copyMsgBtn.querySelector('span');
            const orig = msgObj.role === 'user' ? '复制' : '复制全文';
            clearTimeout(copyMsgBtn.copyTimer);
            if (lbl) lbl.textContent = '✓ 已复制';
            copyMsgBtn.copyTimer = setTimeout(() => {
              copyMsgBtn.classList.remove('is-copied');
              if (lbl) lbl.textContent = orig;
            }, 1500);
          }
        }
        return;
      }

      const quoteMsgBtn = e.target.closest('[data-quote-msg]');
      if (quoteMsgBtn) {
        const mIdx = Number(quoteMsgBtn.getAttribute('data-quote-msg'));
        const view = messageViewForNode(quoteMsgBtn), msgObj = view.messages[mIdx];
        if (msgObj) {
          // 若用户当前正在该消息内划选了局部文字，优先引用选区片段；否则引用该条完整正文
          let picked = '';
          const sel = window.getSelection ? window.getSelection() : null;
          if (sel && !sel.isCollapsed && sel.rangeCount) {
            const anc = sel.getRangeAt(0).commonAncestorContainer;
            const hostEl = anc.nodeType === 1 ? anc : anc.parentElement;
            const msgDom = hostEl && hostEl.closest('[data-msg-idx]');
            if (msgDom && Number(msgDom.getAttribute('data-msg-idx')) === mIdx && !hostEl.closest('.trace-block')) {
              picked = sel.toString().trim();
            }
          }
          if (!picked) {
            picked = msgObj.role === 'assistant'
              ? extractInlineThink(msgObj.content, msgObj.thinking).content
              : cleanMessageDisplayText(msgObj.content || '', 'user');
          }
          const src = msgObj.role === 'assistant' ? cleanEngineTitle(msgObj.engine) : '我的提问';
          if (view !== mainMessageView) {
            appendBranchQuote(picked);
          } else {
            openQuoteEditor(picked,src,sel?.rangeCount?sel.getRangeAt(0).getBoundingClientRect():null);
          }
          try { if (sel) sel.removeAllRanges(); } catch (_) {}
          if ($('selectionPopover')) $('selectionPopover').hidden = true;
        }
        return;
      }

      if (e.target.id === 'reprobeBtn') {
        e.target.textContent = '测速中…';
        const inSettings = $('settingsPane')?.dataset.tab === 'network';
        const isPtyExit = !inSettings && ($('sheetTitle')?.textContent || '').includes('终端');
        const res = await apiFetch('/api/exits/probe', { method: 'POST' });
        state.exits = res.exits || state.exits;
        syncControlsUI();
        if (inSettings) openSettingsSheet('network');
        else openExitSheet(isPtyExit);
        return;
      }

      if (e.target.id === 'refreshAuthBtn') {
        e.target.textContent = '刷新中…';
        const res = await apiFetch('/api/engines/refresh', { method: 'POST' });
        syncDefaultAccountMeta(res.default_account_meta);
        if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
        state.gatewayBindings = res.gateway_bindings || {};
        if (res.custom_providers) state.customProviders = res.custom_providers;
        if (res.glm_config) state.glmConfig = res.glm_config;
        if (res.kimi_config) state.kimiConfig = res.kimi_config;
        replaceEngines(res.engines || state.engines);
        syncControlsUI();
        openAuthSheet();
        return;
      }
    });

    // 鼠标中键点击非目录文件胶囊：浏览器新标签页打开独立文件预览。
    document.body.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      const fileBadge = e.target.closest && e.target.closest('[data-copy-path]');
      if (!fileBadge) return;
      if (fileBadge.classList.contains('is-dir') || fileBadge.dataset.fileKind === 'dir') return;
      const badgePath = fileBadge.dataset.copyPath || '';
      const bridge = window.TailAIPreviewBridge;
      if (!badgePath || !bridge || typeof bridge.openPreviewInNewTab !== 'function') return;
      e.preventDefault();
      bridge.openPreviewInNewTab(badgePath, state.workspaceDir);
    });

    document.body.addEventListener('toggle', e => {
      if (e.target.id === 'independentApiSection' && e.target.open && showLocalGatewaysEnabled()) void loadGatewayDiscover();
    }, true);
    document.body.addEventListener('input', e => {
      if (e.target.closest?.('#imChannelsBlock') && e.target.form?.matches?.('form[data-im-form]')) {
        const handle = typeof handleImChannelsChange === 'function' ? handleImChannelsChange : handleImChannelsInput;
        if (typeof handle === 'function') handle(e.target);
        return;
      }
      if (e.target.form?.dataset.gwForm) updateGatewayDraft(e.target);
      const field=e.target, form=field.form;
      if (field.matches('.budget-amount')) {
        for (const chip of field.closest('.budget-field').querySelectorAll('[data-budget-preset]')) {
          const active = presetMatches(field.value, chip.dataset.budgetPreset);
          chip.classList.toggle('is-active', active);
          chip.setAttribute('aria-pressed', String(active));
        }
      }
      if (field.matches('.budget-amount, .budget-since-input') && form) syncBudgetSinceUi(form);
      if(form?.id==='customProviderForm'){
        if(field.name==='bind_engine' && field.checked){
          state.customDraft.bind_engine=field.value;
          form.elements.bind_activate.disabled=!field.value;
        }else if(field.name==='bind_activate'){
          state.customDraft.bind_activate=field.checked;
        }else{
          state.customDraft.mount_pending=false;
          if(Object.hasOwn(budgetFields,field.name))state.customDraft[field.name]=field.value;
        }
        if(field.name==='total_limit_since_at')state.customDraft.total_limit_since_at=field.value;
      }
      if(form?.id==='customProviderForm' && String(field.name||'').startsWith('rq_')) syncDraftRemoteQuotaInputs(form);
      // 表单内容变化后同步底部保存栏状态。
      if (form?.id === 'customProviderForm' || field.matches?.('.budget-amount, .budget-since-input')) {
        if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
      }
    });
    document.body.addEventListener('change', e => {
      const field=e.target;
      if (field.closest?.('#imChannelsBlock') && field.form?.matches?.('form[data-im-form]')) {
        const handle = typeof handleImChannelsChange === 'function' ? handleImChannelsChange : handleImChannelsInput;
        if (typeof handle === 'function') handle(field);
        return;
      }
      // 原生 select 只在 change 时通知，补上后分组/密钥/入口切换与自定义下拉保持同一套草稿同步。
      if (field.form?.dataset.gwForm) updateGatewayDraft(field);
      if (field.matches('.budget-amount, .budget-since-input') && field.form) syncBudgetSinceUi(field.form);
      if(field.form?.id==='customProviderForm' && field.name==='total_limit_since_at') state.customDraft.total_limit_since_at=field.value;
      if ((field.id === 'cpRqPresetSel' || field.id === 'cpRqAuthTypeSel') && field.form) {
        // 切换预设或鉴权方式时重建字段，但保持折叠区展开，便于连续调整。
        syncCustomDraftInputs();
        syncDraftRemoteQuotaInputs(field.form);
        state.customDraft.remote_quota_test = null;
        const wasOpen = Boolean($('remoteQuotaDetails')?.open);
        refreshCustomPane();
        const details = $('remoteQuotaDetails');
        if (details && wasOpen) details.open = true;
        return;
      }
      if(field.form?.id==='customProviderForm' && String(field.name||'').startsWith('rq_')) syncDraftRemoteQuotaInputs(field.form);
      // 表单内容变化后同步底部保存栏状态。
      if (field.form?.id === 'customProviderForm' || field.matches?.('.budget-amount, .budget-since-input')) {
        if (typeof syncSettingsSaveBar === 'function') syncSettingsSaveBar();
      }
    });
    document.body.addEventListener('submit', async (e) => {
      const form = e.target;
      // 仅拦截设置页已知表单，其余表单保持原生行为。
      if (!isBodyKnownSubmitForm(form)) return;
      e.preventDefault();
      await submitSettingsKnownForm(form);
    });

    if ($('ptyAuthPasteForm')) {
      $('ptyAuthPasteForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const inp = $('ptyAuthCodeInput');
        const code = inp ? inp.value.trim() : '';
        if (code && state.ptyWs && state.ptyWs.readyState === WebSocket.OPEN) {
          state.ptyWs.send(JSON.stringify({ type: 'input', data: code + '\r' }));
          inp.value = '';
          $('ptySubmitCodeBtn').textContent = '已提交';
          setTimeout(() => { $('ptySubmitCodeBtn').textContent = '提交登录'; }, 1500);
        }
      });
    }

    $('unlockTogglePwd')?.addEventListener('click', () => {
      const inp = $('unlockInput');
      const btn = $('unlockTogglePwd');
      if (!inp || !btn) return;
      const show = inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      btn.textContent = show ? '隐藏' : '显示';
      btn.setAttribute('aria-pressed', String(show));
    });

    $('unlockForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = $('unlockErr');
      const submitBtn = $('unlockSubmitBtn');
      const userInp = $('unlockUser');
      const pwdInp = $('unlockInput');
      if (submitBtn?.disabled || authRetryUntil > Date.now()) return;
      errBox.hidden = true;
      const username = userInp ? userInp.value.trim() : '';
      const password = pwdInp ? pwdInp.value : '';
      if (!username || !password) {
        errBox.textContent = '请输入管理员用户名和密码';
        errBox.hidden = false;
        (!username ? userInp : pwdInp)?.focus();
        return;
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '登录中…';
        submitBtn.setAttribute('aria-busy', 'true');
      }
      let res;
      try {
        res = await apiFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
      } catch (err) {
        if (err?.authLocked || err?.status === 401) return;
        const retryAfter = Number(err?.retryAfter || /(\d+)\s*秒/.exec(err?.message || '')?.[1] || 0);
        if (err?.status === 429 || retryAfter > 0) showAuthRetry(retryAfter);
        else {
          errBox.textContent = err?.status === 403 ? '用户名或密码不正确' : (err?.message || '登录失败，请稍后重试');
          errBox.hidden = false;
        }
        return;
      } finally {
        if (submitBtn && Date.now() >= authRetryUntil) {
          submitBtn.disabled = false;
          submitBtn.textContent = '登录';
          submitBtn.removeAttribute('aria-busy');
        }
      }

      await completeAuthUnlock(res && res.auth, { source: 'login' });
    });

    $('unlockProbeBtn')?.addEventListener('click', async () => {
      const btn = $('unlockProbeBtn');
      const label = $('unlockProbeLabel');
      const statusEl = $('unlockProbeStatus');
      if (!btn || btn.disabled) return;
      // 手动检测无视自动探测退避冷却，允许用户立即主动探测。
      lockProbeCooldownUntil = 0;
      const restore = () => {
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        if (label) label.textContent = '检测节点 / 刷新';
      };
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      if (label) label.textContent = '检测中…';
      if (statusEl) { statusEl.hidden = true; statusEl.textContent = ''; }
      let status = null;
      try {
        status = await requestAuthStatus();
      } catch (_) {
        restore();
        if (statusEl) {
          statusEl.textContent = '连接检测失败，请检查网络或下拉刷新页面';
          statusEl.hidden = false;
        }
        return;
      }
      if (status && status.unlocked === true) {
        restore();
        await completeAuthUnlock(status, { source: 'manual-probe' });
        return;
      }
      restore();
      if (status && typeof status === 'object') {
        applyAuthStatus(status);
        if (Number(status.retry_after) > 0 && authRetryUntil <= Date.now()) showAuthRetry(status.retry_after);
      }
      if (statusEl) {
        statusEl.textContent = '暂未检测到管理员节点，请确认已开启节点代理后重试';
        statusEl.hidden = false;
      }
    });

    $('ptyCloseBtn').addEventListener('click', () => closePtySession(state.activePtyId || ''));
    // 关闭按钮销毁当前终端进程；隐藏按钮、点空白遮罩均隐藏到右侧边并保持后台运行。
    $('ptyMinimizeBtn')?.addEventListener('click', () => hidePtyDrawer());
    $('ptySideDock')?.addEventListener('click', () => openPtyDrawer());
    $('ptyNewTabBtn')?.addEventListener('click', () => createNewPtySession());
    $('ptyTabList')?.addEventListener('click', (e) => {
      const closeBtn = e.target.closest?.('[data-pty-close]');
      if (closeBtn) {
        e.stopPropagation();
        closePtySession(closeBtn.getAttribute('data-pty-close'));
        return;
      }
      const tab = e.target.closest?.('[data-pty-tab]');
      if (tab) switchPtySession(tab.getAttribute('data-pty-tab'));
    });
    $('ptyOverlay').addEventListener('click', (e) => {
      if (e.target === $('ptyOverlay')) hidePtyDrawer();
    });
    $('ptyExitBtn').addEventListener('click', () => openExitSheet(true));

    // 引擎登录下拉菜单收放与交互
    const ptyLoginBtn = $('ptyLoginMenuBtn'), ptyLoginMenu = $('ptyLoginMenu');
    const closePtyLoginMenu = () => {
      if (!ptyLoginMenu || ptyLoginMenu.hidden) return;
      ptyLoginMenu.hidden = true;
      ptyLoginBtn?.setAttribute('aria-expanded', 'false');
    };
    ptyLoginBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!ptyLoginMenu) return;
      // 首次点击前补齐延迟渲染的自定义登录项，避免空闲帧尚未触发时菜单缺项。
      if (typeof renderPtyLoginMenu === 'function') renderPtyLoginMenu();
      const open = ptyLoginMenu.hidden;
      ptyLoginMenu.hidden = !open;
      ptyLoginBtn.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('pointerdown', (e) => {
      if (ptyLoginMenu && !ptyLoginMenu.hidden && !ptyLoginMenu.contains(e.target) && !ptyLoginBtn?.contains(e.target)) {
        closePtyLoginMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ptyLoginMenu && !ptyLoginMenu.hidden) {
        e.stopImmediatePropagation();
        closePtyLoginMenu();
        ptyLoginBtn?.focus();
      }
    }, true);

    document.querySelectorAll('[data-pty-login]').forEach((b) => {
      b.addEventListener('click', () => {
        closePtyLoginMenu();
        loginEngineInPty(b.getAttribute('data-pty-login'));
      });
    });

    // 终端快捷命令发送、折叠与自定义管理
    const PTY_CMDS_KEY = 'tailai_pty_quick_cmds_v1';
    const PTY_QBAR_KEY = 'tailai_pty_qbar_open';
    const sendPtyQuickCmd = (cmd, fillOnly = false, btnEl = null) => {
      const text = String(cmd || '').trim();
      if (!text) return;
      if (!state.ptyWs || state.ptyWs.readyState !== WebSocket.OPEN) {
        showToast('终端尚未就绪，请稍候再试');
        return;
      }
      state.ptyWs.send(JSON.stringify(fillOnly ? { type: 'input', data: text } : { type: 'run_cmd', cmd: text }));
      if (btnEl) {
        btnEl.classList.add('is-sent');
        setTimeout(() => btnEl.classList.remove('is-sent'), 420);
      }
      if (state.xterm && !isTouchLayout()) state.xterm.focus();
    };
    const loadCustomPtyCmds = () => {
      try {
        const raw = JSON.parse(localStorage.getItem(PTY_CMDS_KEY) || '[]');
        return Array.isArray(raw) ? raw.filter((item) => item && typeof item.label === 'string' && typeof item.cmd === 'string').slice(0, 24) : [];
      } catch (_) {
        return [];
      }
    };
    const saveCustomPtyCmds = (items) => {
      try { localStorage.setItem(PTY_CMDS_KEY, JSON.stringify(items)); } catch (_) {}
    };
    const renderCustomPtyCmds = () => {
      const host = $('ptyCustomCmds');
      if (!host) return;
      const items = loadCustomPtyCmds();
      host.innerHTML = items.map((item, idx) => `
        <span class="pty-qcmd-chip">
          <button type="button" class="pty-qcmd is-custom" data-pty-custom-idx="${idx}" title="${escapeHtml(item.cmd)}${item.fillOnly ? '（仅填入不回车）' : '（Shift+点击仅填入）'}">${escapeHtml(item.label)}${item.fillOnly ? '<em class="pty-qcmd-dot" title="仅填入">✎</em>' : ''}</button>
          <button type="button" class="pty-qcmd-del" data-del-pty-cmd="${idx}" aria-label="删除快捷命令 ${escapeHtml(item.label)}" title="删除">×</button>
        </span>
      `).join('');
    };
    let customPtyCmdsRendered = false;
    const ensureCustomPtyCmds = () => {
      if (customPtyCmdsRendered) return;
      customPtyCmdsRendered = true;
      renderCustomPtyCmds();
    };
    if (typeof window !== 'undefined') window.__tailaiEnsurePtyUi = ensureCustomPtyCmds;
    // 终端快捷命令非首屏内容，首帧后空闲渲染；打开终端/点击快捷栏前按需补齐。
    scheduleAfterFirstFrame(ensureCustomPtyCmds);

    const ptyQuickBar = $('ptyQuickBar'), ptyQuickToggleBtn = $('ptyQuickToggleBtn'), ptyQuickForm = $('ptyQuickForm');
    const syncQuickBarOpen = (open) => {
      if (!ptyQuickBar || !ptyQuickToggleBtn) return;
      ptyQuickBar.hidden = !open;
      if (!open && ptyQuickForm) ptyQuickForm.hidden = true;
      ptyQuickToggleBtn.classList.toggle('is-active', open);
      ptyQuickToggleBtn.setAttribute('aria-expanded', String(open));
      try { localStorage.setItem(PTY_QBAR_KEY, open ? '1' : '0'); } catch (_) {}
      setTimeout(refitPty, 50);
    };
    try {
      if (localStorage.getItem(PTY_QBAR_KEY) === '0') syncQuickBarOpen(false);
    } catch (_) {}
    ptyQuickToggleBtn?.addEventListener('click', () => { ensureCustomPtyCmds(); syncQuickBarOpen(Boolean(ptyQuickBar?.hidden)); });

    $('ptyAddCmdBtn')?.addEventListener('click', () => {
      ensureCustomPtyCmds();
      if (!ptyQuickForm) return;
      const show = ptyQuickForm.hidden;
      ptyQuickForm.hidden = !show;
      setTimeout(refitPty, 50);
      if (show) $('ptyCmdLabelInp')?.focus();
    });
    $('ptyCmdCancelBtn')?.addEventListener('click', () => {
      if (ptyQuickForm) ptyQuickForm.hidden = true;
      setTimeout(refitPty, 50);
    });
    ptyQuickForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const label = ($('ptyCmdLabelInp')?.value || '').trim();
      const cmd = ($('ptyCmdTextInp')?.value || '').trim();
      const fillOnly = Boolean($('ptyCmdFillOnly')?.checked);
      if (!label || !cmd) return;
      const items = loadCustomPtyCmds();
      items.unshift({ label: label.slice(0, 24), cmd: cmd.slice(0, 240), fillOnly });
      saveCustomPtyCmds(items.slice(0, 24));
      customPtyCmdsRendered = true;
      renderCustomPtyCmds();
      ptyQuickForm.reset();
      ptyQuickForm.hidden = true;
      setTimeout(refitPty, 50);
      showToast(`已保存快捷命令「${label}」`);
    });
    $('ptyQuickList')?.addEventListener('click', (e) => {
      ensureCustomPtyCmds();
      const delBtn = e.target.closest('[data-del-pty-cmd]');
      if (delBtn) {
        const idx = Number(delBtn.dataset.delPtyCmd);
        const items = loadCustomPtyCmds();
        if (idx >= 0 && idx < items.length) {
          const [removed] = items.splice(idx, 1);
          saveCustomPtyCmds(items);
          renderCustomPtyCmds();
          showToast(`已移除快捷命令「${removed.label}」`);
        }
        return;
      }
      const customBtn = e.target.closest('[data-pty-custom-idx]');
      if (customBtn) {
        const item = loadCustomPtyCmds()[Number(customBtn.dataset.ptyCustomIdx)];
        if (item) sendPtyQuickCmd(item.cmd, Boolean(item.fillOnly || e.shiftKey), customBtn);
        return;
      }
      const cmdBtn = e.target.closest('[data-pty-cmd]');
      if (cmdBtn) {
        sendPtyQuickCmd(cmdBtn.dataset.ptyCmd, Boolean(e.shiftKey), cmdBtn);
      }
    });
    $('ptyClearBtn')?.addEventListener('click', () => {
      if (state.ptyWs && state.ptyWs.readyState === WebSocket.OPEN) {
        state.ptyWs.send(JSON.stringify({ type: 'input', data: '\x0c' }));
        if (state.xterm && !isTouchLayout()) state.xterm.focus();
      }
    });
    $('ptyTestIpBtn').addEventListener('click', (e) => {
      sendPtyQuickCmd('curl -sS --max-time 6 https://cloudflare.com/cdn-cgi/trace | grep -E "^(ip|loc)="', Boolean(e.shiftKey), e.currentTarget);
    });
    $('ptyCopyCodeBtn').addEventListener('click', async (e) => {
      const code = e.target.dataset.code || '';
      if (code && await copyTextSafe(code)) {
        e.target.textContent = '已复制';
        setTimeout(() => { e.target.textContent = '复制验证码'; }, 1400);
      }
    });
    $('ptyCopyUrlBtn')?.addEventListener('click', copyPtyAuthUrl);

    const KEYS = { esc: '\x1b', tab: '\t', ctrlc: '\x03', ctrll: '\x0c', ctrld: '\x04', up: '\x1b[A', down: '\x1b[B', enter: '\r' };
    document.querySelectorAll('[data-tkey]').forEach((b) => {
      b.addEventListener('click', () => {
        const seq = KEYS[b.getAttribute('data-tkey')];
        if (seq && state.ptyWs && state.ptyWs.readyState === WebSocket.OPEN) {
          state.ptyWs.send(JSON.stringify({ type: 'input', data: seq }));
          if (state.xterm && !isTouchLayout()) state.xterm.focus();
        }
      });
    });
    $('ptyPasteBtn').addEventListener('click', async () => {
      if (!state.ptyWs || state.ptyWs.readyState !== WebSocket.OPEN) return;
      let txt = '';
      if (navigator.clipboard && navigator.clipboard.readText) {
        txt = await navigator.clipboard.readText().catch(() => '');
      }
      if (txt) { state.ptyWs.send(JSON.stringify({ type: 'input', data: txt })); return; }
      openSheet('粘贴文本到终端', `<form id="ptyPasteForm" class="custom-form-box"><p class="quota-note">当前环境无法直接读取系统剪贴板，请将文本粘贴到下方输入框后发送到终端。</p><textarea id="ptyPasteInp" class="clean-input mono" rows="4" style="height:auto;padding:10px 12px;" placeholder="在此粘贴内容…" required></textarea><div class="quota-actions"><button type="button" class="soft-btn" id="ptyPasteCancelBtn">取消</button><button type="submit" class="solid-btn">发送到终端</button></div></form>`);
      const form=$('ptyPasteForm'), inp=$('ptyPasteInp'), cancel=$('ptyPasteCancelBtn');
      inp?.focus();
      if(cancel) cancel.onclick=()=>closeSheet();
      if(form) form.onsubmit=ev=>{
        ev.preventDefault();
        const val=inp?.value||'';
        if(val && state.ptyWs && state.ptyWs.readyState===WebSocket.OPEN) state.ptyWs.send(JSON.stringify({type:'input',data:val}));
        closeSheet();
        if(state.xterm && !isTouchLayout()) state.xterm.focus();
      };
    });


  }

  const SUBAGENT_RUN_CACHE_MAX=60;
  const SUBAGENT_DIFF_CACHE_MAX=120;
  const subagentRunCache=new Map();
  const subagentDiffCache=new Map();
  const subagentDiffInFlight=new Map();
  let subagentCacheGen=0;
  let subagentView=null;
  const subagentBodyPaintCache=new WeakMap();
  // 与主缓存代数对齐，锁屏或账号切换时自动失效子代理与 diff 内存缓存。
  function syncSubagentCacheGen(){
    const gen=typeof detailCacheGen==='number'?detailCacheGen:0;
    if(gen!==subagentCacheGen){
      subagentRunCache.clear();
      subagentDiffCache.clear();
      subagentDiffInFlight.clear();
      subagentCacheGen=gen;
    }
  }
  function isSubagentCacheAllowed(){
    return typeof isDetailUnlocked==='function'?isDetailUnlocked():true;
  }
  function isSubagentRunActive(run){
    const status=String(run?.status||'').toLowerCase();
    return status==='running'||status==='queued'||status==='pending';
  }
  function cloneSubagentRun(run){
    if(!run||typeof run!=='object')return run;
    const cloned={...run};
    if(Array.isArray(run.file_changes)){
      cloned.file_changes=run.file_changes.map(fc=>fc&&typeof fc==='object'?{...fc}:fc);
    }
    return cloned;
  }
  function getSubagentRunCache(runId){
    if(!runId||!isSubagentCacheAllowed())return null;
    syncSubagentCacheGen();
    const key=String(runId);
    const entry=subagentRunCache.get(key);
    if(!entry)return null;
    // 命中后移到末尾维持 LRU 顺序。
    subagentRunCache.delete(key);
    subagentRunCache.set(key,entry);
    return {run:cloneSubagentRun(entry.run),version:entry.version,fetchedAt:entry.fetchedAt};
  }
  function putSubagentRunCache(run,version=''){
    if(!run?.id||run._isSummarySeed||!isSubagentCacheAllowed())return;
    syncSubagentCacheGen();
    const key=String(run.id);
    const ver=String(version||run.version||'').trim();
    subagentRunCache.delete(key);
    subagentRunCache.set(key,{run:cloneSubagentRun(run),version:ver,fetchedAt:Date.now()});
    while(subagentRunCache.size>SUBAGENT_RUN_CACHE_MAX){
      subagentRunCache.delete(subagentRunCache.keys().next().value);
    }
  }
  function touchSubagentRunCache(runId,version=''){
    if(!runId||!isSubagentCacheAllowed())return;
    syncSubagentCacheGen();
    const key=String(runId);
    const entry=subagentRunCache.get(key);
    if(!entry)return;
    entry.fetchedAt=Date.now();
    if(version)entry.version=String(version).trim();
    subagentRunCache.delete(key);
    subagentRunCache.set(key,entry);
  }
  function subagentDiffCacheKey(runId,filePath){
    return `${runId}::${filePath}`;
  }
  function getSubagentDiffCache(runId,filePath){
    if(!runId||!filePath||!isSubagentCacheAllowed())return undefined;
    syncSubagentCacheGen();
    const key=subagentDiffCacheKey(runId,filePath);
    if(!subagentDiffCache.has(key))return undefined;
    const value=subagentDiffCache.get(key);
    subagentDiffCache.delete(key);
    subagentDiffCache.set(key,value);
    return value;
  }
  function putSubagentDiffCache(runId,filePath,diffText){
    if(!runId||!filePath||!isSubagentCacheAllowed())return;
    syncSubagentCacheGen();
    const key=subagentDiffCacheKey(runId,filePath);
    subagentDiffCache.delete(key);
    subagentDiffCache.set(key,typeof diffText==='string'?diffText:'');
    while(subagentDiffCache.size>SUBAGENT_DIFF_CACHE_MAX){
      subagentDiffCache.delete(subagentDiffCache.keys().next().value);
    }
  }
  function invalidateSubagentDiffCache(runId){
    if(!runId)return;
    const prefix=`${runId}::`;
    for(const key of [...subagentDiffCache.keys()]){
      if(key.startsWith(prefix))subagentDiffCache.delete(key);
    }
    for(const key of [...subagentDiffInFlight.keys()]){
      if(key.startsWith(prefix))subagentDiffInFlight.delete(key);
    }
  }
  function buildSubagentRunUrl(runId,knownVersion=''){
    const url='/api/subagents/runs/'+encodeURIComponent(runId)+'?slim=1';
    return knownVersion?url+'&known_version='+encodeURIComponent(knownVersion):url;
  }
  // 从当前主会话或侧边对话已加载消息的 subagent_runs 中检索轻量摘要，避免冷开白屏干等。
  function findSubagentSummarySeed(runId){
    if(!runId)return null;
    const pools=[state?.messages,typeof side!=='undefined'?side?.messages:null];
    for(const messages of pools){
      if(!Array.isArray(messages))continue;
      for(let i=messages.length-1;i>=0;i--){
        const runs=messages[i]?.subagent_runs;
        if(!Array.isArray(runs))continue;
        const found=runs.find(item=>item&&item.id===runId);
        if(found)return found;
      }
    }
    return null;
  }
  function buildSubagentSeedRun(summary){
    const ancestors=Array.isArray(summary.ancestors)&&summary.ancestors.length
      ? summary.ancestors
      : (summary.parent_run_id
        ? [{id:summary.parent_run_id,depth:Math.max(1,(Number(summary.depth)||2)-1)},{id:summary.id,depth:summary.depth||2}]
        : [{id:summary.id,depth:summary.depth||1}]);
    return {
      ...cloneSubagentRun(summary),
      ancestors,
      children:Array.isArray(summary.children)?summary.children:[],
      tool_events:Array.isArray(summary.tool_events)?summary.tool_events:[],
      changed_files:Array.isArray(summary.changed_files)?summary.changed_files:[],
      file_changes:Array.isArray(summary.file_changes)?summary.file_changes.map(fc=>fc&&typeof fc==='object'?{...fc}:fc):[],
      _isSummarySeed:true,
    };
  }
  // 基于结构字段生成轻量签名，彻底移除全量 HTML 字符串正则扫描。
  function subagentSectionOpenForRun(key,defaultOpen,view=subagentView){
    if(!view)return Boolean(defaultOpen);
    if(key==='tools'||key==='think'){
      return view.sectionPrefs?.has(key)?view.sectionPrefs.get(key)===true:Boolean(defaultOpen);
    }
    if(view.openedSections?.has(key))return true;
    if(view.closedSections?.has(key))return false;
    return Boolean(defaultOpen);
  }
  function subagentRunStructuralSignature(run,view=subagentView){
    const wait=run?.lock_wait&&typeof run.lock_wait==='object'?run.lock_wait:null;
    const holders=wait?(Array.isArray(wait.holders)?wait.holders:(wait.holders?[wait.holders]:[])):[];
    const lockWaitSig=wait?[
      wait.waiting===false?0:1,
      holders.map(h=>typeof h==='object'&&h?(h.label||h.holder_label||h.id||''):String(h||'')).join(','),
      Array.isArray(wait.overlap_paths)?wait.overlap_paths.join(','):(wait.overlap_paths||''),
    ].join(':'):'';
    // 并行隔离融合记录：仅纳入影响展示与交互的字段，状态或裁决变化时触发精准刷新。
    const mr=run?.merge_record&&typeof run.merge_record==='object'?run.merge_record:null;
    const mergeSig=mr?[
      mr.id||'',mr.status||'',mr.arbiter_decision||'',mr.reverted_at||0,
      mr.arbiter_model||'',mr.arbiter_rationale||'',mr.verify_passed==null?'':(mr.verify_passed?1:0),mr.verify_summary||'',
      Array.isArray(mr.conflict_files)?mr.conflict_files.join(','):'',
      Array.isArray(mr.merged_files)?mr.merged_files.join(','):'',
      Array.isArray(mr.high_risk_reasons)?mr.high_risk_reasons.join(','):'',
      mr.error_text||'',mr.isolation_mode||'',mr.side||'',
      view?.merging?1:0,
    ].join(':'):'';
    const cp=run?.stage_metrics?.checkpoint;
    const cpSig=cp?[cp.step_count||0,cp.elapsed_sec||0,cp.warning||'',cp.steer_note||''].join(':'):'';
    const replan=run?.stage_metrics?.replan;
    const replanSig=replan?[replan.needed?1:0,replan.reason||''].join(':'):'';
    const effAdj=run?.stage_metrics?.effort_adjustment;
    const effSig=effAdj?[effAdj.requested||'',effAdj.effective||''].join(':'):'';
    const events=Array.isArray(run?.tool_events)?run.tool_events:[];
    const lastTool=events.length?events[events.length-1]:null;
    const lastToolSig=lastTool?[lastTool.id||'',lastTool.status||'',lastTool.title||'',lastTool.duration_ms||0,String(lastTool.output||'').length].join(':'):'';
    const children=Array.isArray(run?.children)?run.children:[];
    const childSig=children.map(c=>[c?.id||'',c?.status||'',visualRunStatus(c),c?.tool_count||0,c?.activity_kind||'',c?.activity_text||'',c?.updated_at||''].join(':')).join('|');
    const files=Array.isArray(run?.file_changes)?run.file_changes:null;
    const fileSig=files
      ? files.map(fc=>{
          const key=run?.id&&fc?.path?subagentDiffCacheKey(run.id,fc.path):'';
          const cachedDiff=key&&subagentDiffCache.has(key)?subagentDiffCache.get(key):undefined;
          const diffLen=fc?.diff_text?String(fc.diff_text).length:(cachedDiff!==undefined?cachedDiff.length:0);
          return [fc?.path||'',fc?.change_type||'',fc?.added_lines||0,fc?.removed_lines||0,fc?.reverted?1:0,fc?.can_revert?1:0,fc?.has_diff?1:0,fc?.diff_lines||0,diffLen,(fc?.fullDiffLoaded||cachedDiff!==undefined)?1:0].join(':');
        }).join('|')
      : [Array.isArray(run?.changed_files)?run.changed_files.length:0,String(run?.change_summary||'').length,String(run?.diff_excerpt||'').length].join(':');
    const content=run?.content==null?'':String(run.content);
    const thinking=run?.thinking==null?'':String(run.thinking);
    const task=run?.task==null?'':String(run.task);
    const errorText=run?.error_text==null?'':String(run.error_text);
    const running=run?.status==='running';
    const hasContent=Boolean(content.trim());
    const hasChanges=Boolean((files&&files.length)||(Array.isArray(run?.changed_files)&&run.changed_files.some(Boolean))||String(run?.diff_excerpt||'').trim()||String(run?.change_summary||'').trim());
    const toolsOpen=subagentSectionOpenForRun('tools',running,view);
    const thinkOpen=subagentSectionOpenForRun('think',running,view);
    const taskOpen=subagentSectionOpenForRun('task',!hasContent&&!hasChanges&&!events.length,view);
    const openFiles=files?files.filter(fc=>fc?.path&&subagentSectionOpenForRun('fc_'+fc.path,false,view)).map(fc=>fc.path).join(','):'';
    return [
      run?.id||'',run?.version||'',run?._isSummarySeed?1:0,
      run?.status||'',visualRunStatus(run),run?.updated_at||'',
      positive(run?.tool_count),events.length,lastToolSig,
      content.length,content.slice(-32),thinking.length,thinking.slice(-32),
      task.length,errorText.length,errorText.slice(0,32),
      run?.activity_kind||'',run?.activity_text||'',
      run?.routing_reason||'',lockWaitSig,mergeSig,cpSig,replanSig,effSig,
      positive(run?.input_tokens),positive(run?.cached_tokens),positive(run?.output_tokens),positive(run?.reasoning_tokens),positive(run?.cost_usd),
      run?.round_index||0,run?.max_rounds||0,run?.resumed_from_run_id||'',
      Array.isArray(run?.ancestors)?run.ancestors.length:0,childSig,fileSig,
      toolsOpen?1:0,thinkOpen?1:0,taskOpen?1:0,openFiles,
    ].join('\u0001');
  }
  // 仅耗时变化时原位更新计时文本节点，跳过模板重建与富文本增强。
  function updateSubagentLiveDurationSlots(body,run){
    const current=body.querySelectorAll('[data-subagent-live-duration]');
    if(!current.length)return false;
    const text=timelineTime(positive(run?.duration_ms));
    for(const item of current){
      if(item.textContent!==text)item.textContent=text;
    }
    return true;
  }
  function resetSubagentRefreshFeedback(){
    resetOperationButton($('subagentRefresh'));
    $('subagentBody')?.classList.remove('mc-subagent-loading');
  }
  function syncSubagentHeader(view,run){
    const label=id=>subagentLabel(subagentIndex(id,view.indexes));
    const title=label(run.id)+' 执行详情';
    if($('subagentTitle').textContent!==title)$('subagentTitle').textContent=title;
    const ancestors=Array.isArray(run.ancestors)?run.ancestors:[];
    const crumbs='<button type="button" data-subagent-root>主对话</button>'+ancestors.map(node=>
      ' › '+(node.id===run.id?`<span aria-current="page">${label(node.id)}</span>`:`<button type="button" data-subagent-id="${escapeHtml(node.id)}">${label(node.id)}</button>`)).join('');
    const crumbsElement=$('subagentCrumbs');
    if(crumbsElement.innerHTML!==crumbs){
      // innerHTML 会规范化属性/文本序列化；用模板归一化后再判重，避免浏览器序列化差异导致每轮重建按钮。
      const normalized=document.createElement('template');normalized.innerHTML=crumbs;
      if(crumbsElement.innerHTML!==normalized.innerHTML)crumbsElement.innerHTML=crumbs;
    }
  }
  function applySubagentRunToView(view,run,version='',first=false,opts={}){
    // 从摘要种子升级到首个完整 slim 快照时，不继承种子缺字段导致的默认展开态。
    const wasSeed=Boolean(view.isSummarySeed);
    view.run=run;
    view.version=String(version||run?.version||'').trim();
    view.isSummarySeed=Boolean(run?._isSummarySeed);
    if(!opts.keepNotice)$('subagentNotice').hidden=true;
    syncSubagentHeader(view,run);
    paintSubagentBody(run,first||(wasSeed&&!view.isSummarySeed));
  }
  function closeSubagent(opts = null){
    const view=subagentView;
    if(!view)return;
    if(!(opts && (opts.fromPopstate || opts.fromStackCleanup))) {
      if (opts && opts.replaceOverlayKey) {
        tailaiOverlayHistoryApi()?.replaceLayer?.('subagent-pane', opts.replaceOverlayKey, null);
      } else {
        tailaiOverlayHistoryApi()?.removeLayer?.('subagent-pane');
      }
    }
    subagentView=null;clearTimeout(view.timer);view.request?.abort();
    resetSubagentRefreshFeedback();
    resetOperationButton($('subagentBack'));
    $('subagentPane').hidden=$('subagentShade').hidden=true;
    $('subagentBody').replaceChildren();view.opener?.focus({preventScroll:true});
  }
  function openSubagent(id,seedOrOpts){
    const previous=subagentView;
    if(previous){clearTimeout(previous.timer);previous.request?.abort();}
    resetSubagentRefreshFeedback();
    if(side)closeBranch({replaceOverlayKey:'subagent-pane'});
    if(state.uiPrefs.drawer_open)setOverview(false);
    const isElement=seedOrOpts&&(seedOrOpts.nodeType===1||typeof seedOrOpts.focus==='function');
    const opts=!isElement&&seedOrOpts&&typeof seedOrOpts==='object'?seedOrOpts:{};
    const opener=isElement?seedOrOpts:(opts.opener||null);
    if(previous&&previous.id!==id&&opener!==$('subagentBack'))resetOperationButton($('subagentBack'));
    const forceRefresh=Boolean(opts.force);
    const explicitSeed=opts.seed||(opts.id===id?opts:null);
    const sameRun=previous?.id===id;
    const view=subagentView={
      id,
      opener:previous?.opener||opener,
      indexes:previous?.indexes||new Map(),
      sectionPrefs:sameRun&&previous.sectionPrefs?previous.sectionPrefs:new Map(),
      openedSections:sameRun&&previous.openedSections?previous.openedSections:new Set(),
      closedSections:sameRun&&previous.closedSections?previous.closedSections:new Set(),
      run:null,
      version:'',
      isSummarySeed:false,
      forceFreshOnce:forceRefresh,
    };
    $('subagentBody').scrollTop=0;
    $('subagentPane').hidden=$('subagentShade').hidden=false;
    $('subagentPane').focus({preventScroll:true});
    tailaiOverlayHistoryApi()?.pushLayer?.('subagent-pane', () => closeSubagent({ fromPopstate: true }));
    const cached=getSubagentRunCache(id);
    if(cached?.run){
      // 终态命中内存缓存且非强制刷新时 0ms 同步直出，免发阻塞请求也不清空 DOM。
      if(!forceRefresh&&!isSubagentRunActive(cached.run)){
        applySubagentRunToView(view,cached.run,cached.version,true);
        return Promise.resolve(true);
      }
      // 运行中或强制刷新命中缓存时先 SWR 秒开，再后台静默拉取 slim=1。
      applySubagentRunToView(view,cached.run,cached.version,true);
      return refreshSubagent(view,false);
    }
    const seed=explicitSeed||findSubagentSummarySeed(id);
    if(seed){
      // 缓存未命中但消息列表已有子代理摘要时，先立即首显头部/状态/任务摘要，避免白屏干等。
      applySubagentRunToView(view,buildSubagentSeedRun(seed),'',true,{keepNotice:true});
      $('subagentNotice').textContent='正在同步完整详情…';$('subagentNotice').hidden=false;
      return refreshSubagent(view,false);
    }
    $('subagentCrumbs').replaceChildren();$('subagentBody').replaceChildren();
    $('subagentTitle').textContent='执行详情';
    $('subagentNotice').textContent='正在读取执行详情…';$('subagentNotice').hidden=false;
    return refreshSubagent(view,false);
  }
  function renderSubagentFileDiffContent(run,fc){
    const path=escapeHtml(fc.path);
    const cachedDiff=getSubagentDiffCache(run.id,fc.path);
    const diffText=fc.diff_text||(cachedDiff!==undefined?cachedDiff:'');
    const foot=`<div class="subagent-diff-foot"><button type="button" class="soft-btn" data-load-full-diff="${path}">查看完整净差异</button></div>`;
    if(diffText){
      const expandedAll=Boolean(fc.fullDiffLoaded||cachedDiff!==undefined);
      return {html:diffPreview(diffText.split('\n'),false,expandedAll?Infinity:160)+foot,state:'1'};
    }
    if(fc.has_diff){
      return {html:`<div class="subagent-diff-loading" role="status">正在加载差异…</div>${foot}`,state:'loading'};
    }
    return {html:foot,state:'1'};
  }
  function renderSubagentToolsHtml(run,list,detailsFn){
    const events=Array.isArray(run.tool_events)?run.tool_events:[];
    if(!events.length)return '';
    const ids=toolRunIds(events,list);
    return events.map((tool,index)=>{
      const html=renderToolStep({tool,index},detailsFn,ids[index]);
      const ms=positive(tool?.duration_ms);
      // 在既有步骤摘要中补耗时，不替换 data-tool-index / data-trace-key / 状态等交互契约。
      return ms&&html.startsWith('<details')?html.replace('<span class="trace-caret"',`<small class="tool-sum-hint">${timelineTime(ms)}</small><span class="trace-caret"`):html;
    }).join('');
  }
  function subagentFileCards(run,changes,isOpen=()=>false){
    const alert=changes.some(fc=>fc.out_of_scope||fc.secret_warning)?'<p class="subagent-guard-alert" role="note">请核查标记的文件：存在越界变更或疑似密钥。</p>':'';
    const summary=run.change_summary?`<p>${escapeHtml(run.change_summary)}</p>`:'';
    return alert+summary+changes.map(fc=>{
      const path=escapeHtml(fc.path),sectionKey='fc_'+fc.path,open=Boolean(isOpen(sectionKey));
      const kind=({added:'新增',modified:'修改',deleted:'删除'})[fc.change_type]||'变更';
      const badges=[[fc.out_of_scope,'越界'],[fc.secret_warning,'疑似密钥'],[fc.reverted,'已回滚']].filter(([on])=>on).map(([,label])=>`<small class="run-tag" data-warning="${label!=='已回滚'}">${label}</small>`).join('');
      const revert=run.status!=='running' && fc.can_revert && !fc.reverted?`<span class="subagent-file-actions"><button type="button" class="soft-btn subagent-revert-btn" data-revert-ask="${path}">回滚此文件</button><span hidden>确认回滚？ <button type="button" class="solid-btn is-danger" data-revert-confirm="${path}">确认</button> <button type="button" class="soft-btn" data-revert-cancel>取消</button></span></span>`:'';
      // 折叠态只输出空占位容器，避免在收起时提前执行 diffPreview。
      const rendered=open?renderSubagentFileDiffContent(run,fc):{html:'',state:'0'};
      return `<details data-run-section="fc_${path}" data-file-path="${path}" class="run-section subagent-file-card"${open?' open':''}><summary><span class="subagent-file-name"><small class="run-tag" data-kind="${escapeHtml(fc.change_type)}">${kind}</small><code>${path}</code></span>${badges?`<span class="subagent-file-flags">${badges}</span>`:''}<span class="subagent-line-count"><b>+${positive(fc.added_lines)}</b> <b>-${positive(fc.removed_lines)}</b></span>${revert}</summary><div class="subagent-lazy-body" data-lazy-section="fc_${path}" data-lazy-rendered="${rendered.state}" data-file-path="${path}">${rendered.html}</div></details>`;
    }).join('');
  }
  function enhanceSubagentSlot(slot,run){
    if(!slot)return;
    enhanceRichContent(slot);
    // 仅当惰性区出现 .wb-diff 时对主容器刷新批注，防止在 <details> 内重复挂载 .da-summary。
    if(slot.querySelector?.('.wb-diff')){
      window.DiffAnnotations?.enhanceDiffPane?.($('subagentBody'),{scopeKey:'subagent:'+(run?.id||''),closeSheet:false});
    }
  }
  function fetchAndPaintSubagentFileDiff(view,run,fc,slot,forceRefresh=false){
    if(!view||!run?.id||!fc?.path)return Promise.resolve(false);
    const runId=run.id,filePath=fc.path,cacheKey=subagentDiffCacheKey(runId,filePath);
    if(!forceRefresh){
      const cachedDiff=getSubagentDiffCache(runId,filePath);
      if(cachedDiff!==undefined){
        fc.diff_text=cachedDiff;fc.fullDiffLoaded=true;
        if(slot){
          const rendered=renderSubagentFileDiffContent(run,fc);
          slot.innerHTML=rendered.html;
          slot.dataset.lazyRendered=rendered.state;
          enhanceSubagentSlot(slot,run);
        }
        return Promise.resolve(true);
      }
    }
    if(subagentDiffInFlight.has(cacheKey))return subagentDiffInFlight.get(cacheKey);
    const url='/api/subagents/runs/'+encodeURIComponent(runId)+'/diff?path='+encodeURIComponent(filePath);
    const promise=apiFetch(url,{silent:true}).then(res=>{
      const diffText=typeof res?.diff==='string'?res.diff:'';
      putSubagentDiffCache(runId,filePath,diffText);
      if(view!==subagentView||view.id!==runId)return false;
      const liveFc=view.run?.file_changes?.find(item=>item.path===filePath)||fc;
      liveFc.diff_text=diffText;liveFc.fullDiffLoaded=true;
      const body=$('subagentBody');
      const liveDetails=[...(body?.querySelectorAll?.('details.subagent-file-card[data-file-path]')||[])].find(el=>el.dataset.filePath===filePath);
      const targetSlot=liveDetails?.querySelector?.(':scope > .subagent-lazy-body')||slot;
      if(targetSlot){
        const rendered=renderSubagentFileDiffContent(view.run||run,liveFc);
        targetSlot.innerHTML=rendered.html;
        targetSlot.dataset.lazyRendered=rendered.state;
        enhanceRichContent(targetSlot);
        window.DiffAnnotations?.enhanceDiffPane?.(body,{scopeKey:'subagent:'+(runId||''),closeSheet:false});
      }
      if(view.run&&body){
        const structuralSig=subagentRunStructuralSignature(view.run,view);
        const fullSig=`${structuralSig}|dur:${positive(view.run.duration_ms)}`;
        subagentBodyPaintCache.set(body,{runId:view.run.id,fullSig,structuralSig});
      }
      return true;
    }).catch(error=>{
      if(view===subagentView&&view.id===runId){
        const body=$('subagentBody');
        const liveDetails=[...(body?.querySelectorAll?.('details.subagent-file-card[data-file-path]')||[])].find(el=>el.dataset.filePath===filePath);
        const targetSlot=liveDetails?.querySelector?.(':scope > .subagent-lazy-body')||slot;
        if(targetSlot){
          const escaped=escapeHtml(filePath);
          targetSlot.innerHTML=`<p class="subagent-diff-error" role="note">差异加载失败：${escapeHtml(error?.message||'请重试')}</p><div class="subagent-diff-foot"><button type="button" class="soft-btn" data-load-full-diff="${escaped}">查看完整净差异</button></div>`;
          targetSlot.dataset.lazyRendered='error';
        }
        if(typeof showToast==='function')showToast(error?.message||'差异加载失败');
      }
      return false;
    }).finally(()=>{
      if(subagentDiffInFlight.get(cacheKey)===promise)subagentDiffInFlight.delete(cacheKey);
    });
    subagentDiffInFlight.set(cacheKey,promise);
    return promise;
  }
  function hydrateSubagentSection(view,section){
    if(!view?.run||!section?.open)return false;
    const key=section.dataset?.runSection;
    if(!key)return false;
    const slot=section.querySelector?.(':scope > .subagent-lazy-body');
    if(!slot||slot.dataset?.lazyRendered==='1'||slot.dataset?.lazyRendered==='loading')return false;
    const run=view.run;
    const hasText=value=>typeof value==='string'?Boolean(value.trim()):value!=null&&Boolean(String(value).trim());
    if(key==='task'&&hasText(run.task)){
      slot.innerHTML=`<div class="run-task md-prose">${renderMarkdown(String(run.task),run.id+'_task')}</div>`;
      slot.dataset.lazyRendered='1';
      enhanceSubagentSlot(slot,run);
      return true;
    }
    if(key==='think'&&hasText(run.thinking)){
      slot.innerHTML=`<div class="md-prose">${renderMarkdown(String(run.thinking),run.id+'_think')}</div>`;
      slot.dataset.lazyRendered='1';
      enhanceSubagentSlot(slot,run);
      return true;
    }
    if(key==='tools'){
      const list=Array.isArray(run.children)?run.children:[];
      const detailsStub=(dKey,cls,title,inside,open=false)=>`<details data-run-section="${escapeHtml(dKey)}" class="${cls}"${open?' open':''}><summary>${title}</summary>${open?(typeof inside==='function'?inside():inside):''}</details>`;
      slot.innerHTML=renderSubagentToolsHtml(run,list,detailsStub);
      slot.dataset.lazyRendered='1';
      enhanceSubagentSlot(slot,run);
      return true;
    }
    if(key.startsWith('fc_')){
      const filePath=section.dataset.filePath||slot.dataset.filePath||key.slice(3);
      const fc=run.file_changes?.find(item=>item.path===filePath);
      if(!fc)return false;
      const rendered=renderSubagentFileDiffContent(run,fc);
      slot.innerHTML=rendered.html;
      slot.dataset.lazyRendered=rendered.state;
      if(rendered.state==='loading'){
        void fetchAndPaintSubagentFileDiff(view,run,fc,slot,false);
      }else{
        enhanceSubagentSlot(slot,run);
      }
      return true;
    }
    return false;
  }
  // 并行隔离融合与裁决卡片：按合并记录状态渲染紧凑信息条、裁决卡片或待决卡片。
  // options 供主对话消息内嵌卡片复用：可覆盖忙碌态、附加样式类与消息级属性。
  function renderSubagentMergeCard(run, options = {}){
    const record=run?.merge_record&&typeof run.merge_record==='object'?run.merge_record:null;
    if(!record)return '';
    const activeView=subagentView&&subagentView.id===run.id?subagentView:null;
    const busy=options.busy!==undefined?Boolean(options.busy):Boolean(activeView?.merging);
    const extraClass=String(options.extraClass||'').trim();
    const extraAttrs=String(options.extraAttrs||'');
    const cardClass=extraClass?`merge-card ${extraClass}`:'merge-card';
    const status=String(record.status||'pending').trim().toLowerCase();
    const esc=escapeHtml;
    const mergeId=String(record.id||'').trim();
    const idAttr=esc(mergeId);
    const listOf=value=>Array.isArray(value)?value.filter(item=>typeof item==='string'?item.trim():item!=null).map(String):[];
    const mergedFiles=listOf(record.merged_files);
    const conflictFiles=listOf(record.conflict_files);
    const isolationRaw=String(record.isolation_mode||'').trim();
    const isolationLabel=isolationRaw==='auto_merge'?'自动融合':(isolationRaw||'隔离工作区');
    const filesHtml=items=>items.length?`<div class="merge-card-files" aria-label="涉及文件">${items.map(file=>`<span class="merge-file-pill" title="${esc(file)}">${esc(file)}</span>`).join('')}</div>`:'';
    const disabledAttr=busy?' disabled':'';
    const revertGroup=`<span class="merge-confirm-group"><button type="button" class="soft-btn" data-merge-revert-ask="${idAttr}"${disabledAttr}>一键撤回</button><span hidden>确认撤回？ <button type="button" class="solid-btn is-danger" data-merge-revert-confirm="${idAttr}"${disabledAttr}>确认</button> <button type="button" class="soft-btn" data-merge-revert-cancel>取消</button></span></span>`;
    const switchGroup=(side,label)=>`<span class="merge-confirm-group"><button type="button" class="soft-btn" data-merge-switch-ask="${side}" data-merge-id="${idAttr}"${disabledAttr}>${esc(label)}</button><span hidden>确认${esc(label)}？ <button type="button" class="solid-btn" data-merge-switch-confirm="${side}" data-merge-id="${idAttr}"${disabledAttr}>确认</button> <button type="button" class="soft-btn" data-merge-switch-cancel>取消</button></span></span>`;
    const retryRow=`<div class="merge-retry-row" data-merge-retry-row hidden><input class="clean-input merge-retry-input" type="text" data-merge-retry-input placeholder="补一句融合指令，例如：保留双方校验逻辑" aria-label="补充融合指令" maxlength="500"${disabledAttr}><button type="button" class="solid-btn" data-merge-retry-send="${idAttr}"${disabledAttr}>重新融合</button><button type="button" class="soft-btn" data-merge-retry-cancel>取消</button></div>`;
    const retryAsk=(label)=>`<button type="button" class="soft-btn" data-merge-retry="${idAttr}"${disabledAttr}>${esc(label)}</button>`;
    const busyText=busy?'<span class="merge-card-status">融合中…</span>':'';
    const verifyText=record.verify_passed===true?'验测通过':record.verify_passed===false?'验测未通过':'';
    const verifySummary=String(record.verify_summary||'').trim();
    const verifyHtml=verifyText||verifySummary?`<div class="merge-card-verify" data-passed="${record.verify_passed===true?'true':record.verify_passed===false?'false':'unknown'}">${esc([verifyText,verifySummary].filter(Boolean).join(' · '))}</div>`:'';
    const rationale=String(record.arbiter_rationale||'').trim();
    const model=String(record.arbiter_model||'').trim();
    const head=(title,meta)=>`<div class="merge-card-head"><span class="merge-card-title">${esc(title)}</span>${meta?`<span class="merge-card-meta">${esc(meta)}</span>`:''}${busyText}</div>`;
    if(status==='clean_merged'){
      const count=mergedFiles.length||positive(record.merged_count);
      return `<section class="${cardClass}" data-merge-status="clean_merged" data-merge-id="${idAttr}"${extraAttrs}>
        ${head('已隔离融合',`隔离模式：${isolationLabel} · 已融合 ${count} 个文件`)}
        ${filesHtml(mergedFiles)}
        <div class="merge-card-actions">${revertGroup}</div>
      </section>`;
    }
    if(status==='arbiter_merged'){
      return `<section class="${cardClass}" data-merge-status="arbiter_merged" data-merge-id="${idAttr}"${extraAttrs}>
        ${head('新 AI 已自动裁决',model?`裁决模型：${model}`:'')}
        ${rationale?`<p class="merge-card-reason">${esc(rationale)}</p>`:''}
        ${filesHtml(conflictFiles)}
        ${verifyHtml}
        <div class="merge-card-actions">${revertGroup}${switchGroup('ours','改选先合入方')}${switchGroup('theirs','改选本任务')}${retryAsk('补指令重合')}</div>
        ${retryRow}
      </section>`;
    }
    if(status==='conflict_pending'||status==='pending'){
      const reasons=listOf(record.high_risk_reasons).filter(Boolean);
      const reasonText=[reasons.join('；'),rationale,String(record.error_text||'').trim()].filter(Boolean).join('；')
        ||(record.verify_passed===false?'验测未通过，已升级人工处理':'等待人工确认合并方案');
      return `<section class="${cardClass}" data-merge-status="conflict_pending" data-merge-id="${idAttr}"${extraAttrs}>
        ${head('待决冲突',conflictFiles.length?`${conflictFiles.length} 个冲突文件`:'需要人工确认')}
        <p class="merge-card-reason">${esc(reasonText)}</p>
        ${filesHtml(conflictFiles)}
        ${verifyHtml}
        <div class="merge-card-actions">${switchGroup('ours','采用先合入方')}${switchGroup('theirs','采用本任务')}${retryAsk('补一句话重融合')}</div>
        ${retryRow}
      </section>`;
    }
    if(status==='reverted'||status==='switched'){
      const side=String(record.side||record.switch_side||'').trim();
      const meta=status==='reverted'?'合并改动已撤回':(side==='ours'?'当前采用先合入方':side==='theirs'?'当前采用本任务':'已改选合并方案');
      return `<section class="${cardClass}" data-merge-status="${esc(status)}" data-merge-id="${idAttr}"${extraAttrs}>
        ${head(status==='reverted'?'已撤回':'已切换',meta)}
        ${filesHtml(mergedFiles.length?mergedFiles:conflictFiles)}
        <div class="merge-card-actions">${switchGroup('ours','重新采用先合入方')}${switchGroup('theirs','重新采用本任务')}${retryAsk('补指令重合')}</div>
        ${retryRow}
      </section>`;
    }
    return `<section class="${cardClass}" data-merge-status="${esc(status)}" data-merge-id="${idAttr}"${extraAttrs}>
      ${head(subagentMergeStatusLabel(status),isolationRaw?`隔离模式：${isolationLabel}`:'')}
      <div class="merge-card-actions">${retryAsk('补指令重合')}</div>
      ${retryRow}
    </section>`;
  }
  function repaintSubagentMergeDetail(view){
    if(!view||view!==subagentView)return;
    const body=$('subagentBody');
    if(body)subagentBodyPaintCache.delete(body);
    if(view.run)paintSubagentBody(view.run);
  }
  function renderSubagentDetail(run){
    const list=Array.isArray(run.children)?run.children:[];
    const normalizedStatus=String(run?.status||'').trim().toLowerCase();
    const failure = typeof subagentFailureInfo === 'function' ? subagentFailureInfo(run) : null;
    const activity = typeof subagentActivityInfo === 'function' ? subagentActivityInfo(run, normalizedStatus) : null;
    const running=normalizedStatus==='running';
    const activeView=subagentView&&subagentView.id===run.id?subagentView:null;
    // 运行中过程区默认展开方便实时观察，结束后默认收起；用户手动切换过的分区优先沿用其偏好。
    const sectionOpen=(key,defaultOpen=running)=>subagentSectionOpenForRun(key,defaultOpen,activeView);
    // 默认收起态只输出空占位容器，避免提前运行 Markdown/工具步骤/Diff 解析。
    const details=(key,cls,title,inside,open=false)=>{
      const bodyHtml=open
        ? `<div class="subagent-lazy-body" data-lazy-section="${escapeHtml(key)}" data-lazy-rendered="1">${typeof inside==='function'?inside():inside}</div>`
        : `<div class="subagent-lazy-body" data-lazy-section="${escapeHtml(key)}" data-lazy-rendered="0"></div>`;
      return `<details data-run-section="${escapeHtml(key)}" class="${cls}"${open?' open':''}><summary>${title}</summary>${bodyHtml}</details>`;
    };
    const hasText=value=>typeof value==='string'?Boolean(value.trim()):value!=null&&Boolean(String(value).trim());
    const placeholder=value=>!hasText(value)||['—','-','默认','default','未记录变更','执行结束后汇总'].includes(String(value).trim());
    const preview=(value,limit=72)=>{
      const text=String(value||'').replace(/^#{1,6}[ \t]+/gm,'').replace(/\*\*(.+?)\*\*/g,'$1').replace(/\x60+([^\x60]+)\x60+/g,'$1').replace(/\s+/g,' ').trim();
      return text.length>limit?text.slice(0,limit).trimEnd()+'…':text;
    };
    const toolPreview=tool=>{
      if(typeof describeToolAction==='function')return describeToolAction(tool,{}, {running:tool?.status==='running'}).label;
      return preview(tool?.title||tool?.name||'工具调用',80);
    };
    const effAdj = run.stage_metrics?.effort_adjustment;
    const effClamped = Boolean(effAdj && effAdj.requested && effAdj.effective && effAdj.requested !== effAdj.effective);
    const meta=[];
    const addMeta=(label,value,span='',attrs='')=>{if(!placeholder(value))meta.push([label,value,span,attrs]);};
    // 核心指标先补齐；默认深度、空出口等无信息量字段不占格，明确默认账户语义单独保留。
    addMeta('编号',subagentLabel(subagentIndex(run.id,subagentView?.indexes||new Map())),'is-summary-meta');
    addMeta('状态',runStatus(normalizedStatus, run),'is-summary-meta',` class="subagent-meta-status" data-status="${escapeHtml(normalizedStatus)}"`);
    addMeta('引擎',run.harness_name||run.harness,'is-identity-meta');
    // “默认”是账户解析器给出的明确语义，不能按空占位过滤；仅账户解析结果缺失时隐藏。
    const accountInfo=typeof subagentAccountInfo==='function'?subagentAccountInfo(run):null;
    const accountLabel=accountInfo?(typeof subagentDetailAccountLabel==='function'?subagentDetailAccountLabel(run):accountInfo.label):'';
    if(hasText(accountLabel))meta.push(['账户',accountLabel,'is-identity-meta']);
    addMeta('模型',run.model,'is-identity-meta mono');
    addMeta('思考深度',effClamped
      ? `${effortLabelText(effAdj.requested)} → 实效 ${effortLabelText(effAdj.effective)}`
      : (run.effort || ''),effClamped?'is-identity-meta is-warn-meta':'is-identity-meta');
    // 耗时文本使用稳定槽位标记，轮询仅推进秒表时只原位更新该节点。
    addMeta('耗时',timelineTime(positive(run.duration_ms)),'is-core-metric mono',' data-subagent-live-duration="1"');
    addMeta('工具步数',positive(run.tool_count),'is-core-metric mono');
    addMeta('轮次',`第 ${positive(run.round_index)||1}/${positive(run.max_rounds)||3} 轮${run.resumed_from_run_id?'（续跑）':''}`,'is-core-metric');
    addMeta('模式',modeLabels[run.permission_mode]||run.permission_mode,'is-core-metric');
    // 工作目录与长文本状态统一整行展示，避免路径、动作和错误挤进指标格。
    const workspace=run.workspace_dir||run.working_dir||run.cwd;
    if(hasText(workspace))meta.push(['工作目录',workspace,'is-full mono']);
    // 抽屉状态后紧跟活动摘要，展示实时进展、完成结果或中断前最后步骤。
    if(activity?.text)meta.push([normalizedStatus === 'running' ? '当前进展' : (normalizedStatus === 'done' ? '执行结果' : '最后停留'), activity.text, 'is-full is-activity-meta', ` data-activity-kind="${escapeHtml(activity.kind)}"${activity.live ? ' data-live="1"' : ''}`]);
    if(failure?.detail)meta.push(['失败原因', failure.detail, 'is-full is-error-meta']);
    // 早停回交：子代理主动请求主审重规划时，紧跟失败原因展示其给出的理由。
    if(run.stage_metrics?.replan?.needed)addMeta('早停回交',run.stage_metrics.replan.reason || '子代理主动请求主审重规划','is-full is-warn-meta');
    // 阶段检查点：仅在有真实步数、追加建议或告警时展示，避免空壳信息挤占抽屉。
    const cp=run.stage_metrics?.checkpoint;
    if(cp && (positive(cp.step_count)>0 || hasText(cp.steer_note) || hasText(cp.warning))){
      const cpText=`已执行 ${positive(cp.step_count)} 步 · 耗时 ${fmtZhDuration(positive(cp.elapsed_sec)*1000,{integerUnderMin:true})}` + (hasText(cp.warning) ? ` · ${cp.warning}` : '');
      meta.push(['阶段检查点', cpText, 'is-full']);
      // 运行中追加的收口建议单独成行，采用暖色强调，方便主审快速定位干预点。
      if(hasText(cp.steer_note))meta.push(['运行中追加', cp.steer_note, 'is-full is-warn-meta']);
    }
    addMeta('出口',run.exit_id,'is-full mono');
    if(positive(run.input_tokens)||positive(run.output_tokens)||positive(run.cost_usd)){
      const source={reported:'实报',mixed:'混合',estimated:'估算'}[run.stage_metrics?.usage_source] || '已记录';
      let referenceFee;
      if(run.stage_metrics?.pricing?.source==='override' && run.stage_metrics?.cost_known!==false){
        referenceFee=dollars(positive(run.cost_usd), 2, 6);
      }else{
        const pricing=pricingFor(run.stage_metrics?.billing_model || run.model,run.harness);
        if(pricing.pricing_known){
          const multiplier=positive(run.stage_metrics?.pricing?.multiplier)||1;
          const scaled=scalePricing(pricing,multiplier);
          const input=positive(run.input_tokens),output=positive(run.output_tokens);
          const cost=referenceCost(scaled,input,positive(run.cached_tokens),output);
          // 零 token 但已有正费用时保留存量费用，避免参考重算覆盖后端有效成本。
          const effectiveCost=input===0 && output===0 && positive(run.cost_usd)>0?positive(run.cost_usd):cost;
          referenceFee=dollars(effectiveCost,2,6);
        }else{
          referenceFee=run.stage_metrics?.cost_known===false?'未定价':dollars(run.cost_usd, 2, 6);
        }
      }
      meta.push(['Token 用量',`${fmtTokens(positive(run.input_tokens)+positive(run.output_tokens))} · ${source}`],
        ['输入 / 缓存',`${fmtTokens(run.input_tokens)} / ${fmtTokens(run.cached_tokens)}`],
        ['输出 / 推理',`${fmtTokens(run.output_tokens)} / ${fmtTokens(run.reasoning_tokens)}`],
        ['参考费用',referenceFee]);
    }
    const queueInfo=subagentQueueInfo(run);
    addMeta('路由策略',queueInfo?queueInfo.routing:run.routing_reason,'is-full');
    if(queueInfo)meta.push(['排队等锁',queueInfo.hint,'is-full',` class="subagent-queue-meta" title="${escapeHtml(queueInfo.title)}"`]);
    if(run.allowed_paths?.length)meta.push(['允许路径',run.allowed_paths.join(', '),'is-full']);

    const changes=Array.isArray(run.file_changes)&&run.file_changes.length?run.file_changes:null;
    const changedFiles=Array.isArray(run.changed_files)?run.changed_files.filter(hasText):[];
    const changeSummary=placeholder(run.change_summary)?'':String(run.change_summary).trim();
    const hasChanges=Boolean(changes||changedFiles.length||hasText(run.diff_excerpt)||changeSummary);
    const changeCount=changes?changes.length:changedFiles.length;
    const added=changes?changes.reduce((sum,item)=>sum+positive(item.added_lines),0):0;
    const removed=changes?changes.reduce((sum,item)=>sum+positive(item.removed_lines),0):0;
    const changeStats=changeCount?`${changeCount} 个文件${changes?` · <b>+${added}</b> <b>-${removed}</b>`:''}`:'';
    const changeSection=hasChanges?`<section><h3>工作区客观变更${changeStats?` <small>${changeStats}</small>`:''}</h3>${changes?subagentFileCards(run,changes,key=>sectionOpen(key,false)):`${changeSummary?`<p>${escapeHtml(changeSummary)}</p>`:''}
      ${changedFiles.length?`<ul>${changedFiles.map(path=>`<li><code>${escapeHtml(path)}</code></li>`).join('')}</ul>`:''}
      ${run.diff_excerpt?diffPreview(run.diff_excerpt.split('\n')):''}`}</section>`:'';

    const events=Array.isArray(run.tool_events)?run.tool_events:[];
    const toolMs=events.reduce((sum,tool)=>sum+positive(tool?.duration_ms),0);
    const latestTool=events[events.length-1];
    const toolSummary=`${events.length} 步${toolMs?` · ${timelineTime(toolMs)}`:''}${latestTool?` · 最近：${preview(toolPreview(latestTool),64)}`:''}`;
    const toolsOpen=sectionOpen('tools',running);
    const toolSection=events.length?details('tools','run-section subagent-tools-section',`<span>工具调用明细</span><small>${escapeHtml(toolSummary)}</small>`,()=>renderSubagentToolsHtml(run,list,details),toolsOpen):'';

    const runningChildren=list.filter(child=>child.status==='running').length;
    const childLatest=[...list].reverse().find(child=>Array.isArray(child.tool_events)&&child.tool_events.length)?.tool_events?.at(-1);
    const childSummary=`${list.length} 个${runningChildren?` · ${runningChildren} 运行中`:''}${childLatest?` · 最近：${preview(toolPreview(childLatest),56)}`:''}`;
    const childSection=list.length?`<section><h3>下属子代理</h3>${subagentCards(list,subagentView?.indexes||new Map())}<p class="subagent-section-summary">${escapeHtml(childSummary)}</p></section>`:'';
    const content=hasText(run.content)?String(run.content):'';
    const contentSection=content?`<section><h3>${normalizedStatus==='running'?'回复正文':'最终回复'}</h3><div class="md-prose">${renderMarkdown(content,run.id)}</div></section>`:'';
    const task=hasText(run.task)?String(run.task):'';
    const taskOpen=sectionOpen('task',!content&&!hasChanges&&!events.length);
    const taskSection=task?details('task','run-section',`<span>派发任务指令</span><small>${escapeHtml(preview(task,64))}</small>`,()=>`<div class="run-task md-prose">${renderMarkdown(task, run.id + "_task")}</div>`,taskOpen):'';
    const thinking=hasText(run.thinking)?String(run.thinking):'';
    const thinkOpen=sectionOpen('think',running);
    const thinkSection=thinking?details('think','run-section',`<span>思考过程</span><small>${thinking.length} 字</small>`,()=>`<div class="md-prose">${renderMarkdown(thinking,run.id+'_think')}</div>`,thinkOpen):'';
    // 运行中控制栏：温和收口当前试错，保留已产生的客观变更并交回主审复核。
    const liveBar=normalizedStatus==='running'?`<div class="subagent-live-bar"><button type="button" class="soft-btn subagent-checkpoint-btn" data-checkpoint-stop="${escapeHtml(run.id)}">中途收口交主审</button><span class="subagent-live-hint">温和终止当前试错并保留已产生的客观变更，交回主审复核</span></div>`:'';
    const errorCard=hasText(run.error_text)?renderErrorCard({...run,engine:run.harness},false):'';
    // 顶部只放精简错误摘要；完整错误卡保留在末元素，兼容既有失败原因测试与错误操作入口。
    const errorSummary=hasText(run.error_text)?`<section class="subagent-error-card" role="alert"><h3>${escapeHtml(runStatus(normalizedStatus,run))}</h3><p>${escapeHtml(preview(failure?.detail||run.error_text,96))}</p></section>`:'';
    // 融合与裁决卡片位于工作区变更区顶部，无合并记录时不渲染。
    const mergeCard=renderSubagentMergeCard(run);
    return `<dl class="subagent-meta is-dense">${meta.map(([label,value,span,attrs=''])=>`<div${span?` class="${span}"`:''}><dt>${label}</dt><dd${attrs}>${escapeHtml(String(value))}</dd></div>`).join('')}</dl>${liveBar}${errorSummary}
      ${mergeCard}${changeSection}${contentSection}${toolSection}${childSection}${taskSection}${thinkSection}${errorCard}`;
  }
  function paintSubagentBody(run,first=false){
    const body=$('subagentBody');
    const cached=subagentBodyPaintCache.get(body);
    const view=subagentView&&subagentView.id===run.id?subagentView:null;
    if(!first&&view&&cached?.runId===run.id){
      // 渲染前同步用户当前展开的惰性分区，确保轮询重绘保留展开内容不退回空占位。
      for(const el of body.querySelectorAll('details[data-run-section]')){
        const key=el.dataset.runSection;
        if(!key||key==='tools'||key==='think')continue;
        if(el.open){view.openedSections?.add(key);view.closedSections?.delete(key);}
        else if(view.openedSections?.has(key)){view.openedSections.delete(key);view.closedSections?.add(key);}
      }
    }
    const structuralSig=subagentRunStructuralSignature(run,view);
    const fullSig=`${structuralSig}|dur:${positive(run.duration_ms)}`;
    // 1500ms 轮询常只推进耗时或未变版本；轻量签名未变时完全跳过模板渲染、DOM 遍历与增强。
    if(!first&&cached?.runId===run.id&&cached.fullSig===fullSig)return;
    // 结构签名一致说明只是耗时秒表变化：仅原位更新计时槽位，绝不整面板 morph 或重复增强富文本。
    if(!first&&cached?.runId===run.id&&cached.structuralSig===structuralSig&&updateSubagentLiveDurationSlots(body,run)){
      subagentBodyPaintCache.set(body,{runId:run.id,fullSig,structuralSig});
      return;
    }
    const html=renderSubagentDetail(run);
    const next=body.cloneNode(false);next.innerHTML=html;
    if(!first){
      // 思考/工具区由运行状态与用户偏好决定开合，其余分区沿用当前 DOM 展开态避免轮询时闪动。
      const opened=new Map([...body.querySelectorAll('[data-run-section]')].filter(el=>!['tools','think'].includes(el.dataset.runSection)).map(el=>[el.dataset.runSection,el.open]));
      for(const el of next.querySelectorAll('[data-run-section]'))if(opened.has(el.dataset.runSection))el.open=opened.get(el.dataset.runSection);
    }
    const scrollTop=body.scrollTop;
    // DiffAnnotations 会在顶部插入 .da-summary，而模板本身不含它。
    // 必须以该节点为偏移局部对齐其余 childNodes，绝不能让它参与顶层 morph。
    const summary=body.firstElementChild?.classList.contains('da-summary')?body.firstElementChild:null;
    const offset=summary?[...body.childNodes].indexOf(summary)+1:0;
    if(summary){
      const incoming=[...next.childNodes];
      for(let i=0;i<incoming.length;i++){
        const current=body.childNodes[i+offset];
        if(current)morph(current,incoming[i]);
        else body.append(incoming[i]);
      }
      while(body.childNodes.length>offset+incoming.length)body.lastChild.remove();
    }else morph(body,next);
    // 仅在存在可见富文本内容时执行 enhanceRichContent；收起态占位容器不含解析结果。
    if(body.querySelector('.md-prose,.math-tex,.mermaid-stage,img[data-md-img],.trace-content')){
      enhanceRichContent(body);
    }
    // 执行详情里仅在存在可见 diff 块时接入行内批注；收起态占位容器不提前调用 enhanceDiffPane。
    if(body.querySelector('.wb-diff,.tool-diff')){
      window.DiffAnnotations?.enhanceDiffPane?.(body, { scopeKey: 'subagent:' + (run.id || ''), closeSheet: false });
    }
    // 若用户已保持某个裁剪文件卡片展开，则在重绘后自动补拉对应 diff。
    if(view){
      for(const el of body.querySelectorAll('details.subagent-file-card[open]')){
        const slot=el.querySelector(':scope > .subagent-lazy-body[data-lazy-rendered="loading"]');
        const filePath=el.dataset.filePath||slot?.dataset?.filePath;
        const fc=filePath?run.file_changes?.find(item=>item.path===filePath):null;
        if(slot&&fc)void fetchAndPaintSubagentFileDiff(view,run,fc,slot,false);
      }
    }
    if(!first)body.scrollTop=scrollTop;
    subagentBodyPaintCache.set(body,{runId:run.id,fullSig,structuralSig});
  }
  async function refreshSubagent(view,manual=false){
    if(!view||view!==subagentView||view.reverting)return false;
    clearTimeout(view.timer);view.request?.abort();
    // 只有手动点击才改变按钮和加载提示；1500ms 轮询始终静默，不能覆盖手动完成态。
    if(manual){
      setOperationBusy($('subagentRefresh'),'刷新中…','刷新');
      $('subagentBody')?.classList.add('mc-subagent-loading');
      $('subagentNotice').textContent='正在刷新执行详情…';$('subagentNotice').hidden=false;
    }
    const useKnownVersion=Boolean(!manual&&!view.forceFreshOnce&&view.run&&!view.isSummarySeed&&view.version);
    view.forceFreshOnce=false;
    const url=buildSubagentRunUrl(view.id,useKnownVersion?view.version:'');
    const request=view.request=new AbortController();
    try{
      const res=await apiFetch(url,{silent:true,signal:request.signal});
      if(view!==subagentView||request!==view.request)return false;
      // 后端命中 known_version 短路返回 unchanged：零渲染、零 DOM diff。
      if(res?.unchanged===true&&view.run&&!view.isSummarySeed){
        const nextVer=String(res.version||view.version||'').trim();
        view.version=nextVer;
        touchSubagentRunCache(view.id,nextVer);
        $('subagentNotice').hidden=true;
        if(manual){
          $('subagentBody')?.classList.remove('mc-subagent-loading');
          setOperationResult($('subagentRefresh'),'已刷新 ✓',true,1200);
          if(typeof showToast==='function')showToast('执行详情已刷新');
        }
        return true;
      }
      const run=res?.run;
      if(!run)throw new Error('未返回执行详情');
      const version=String(res.version||run.version||'').trim();
      const first=!view.run;
      putSubagentRunCache(run,version);
      applySubagentRunToView(view,run,version,first);
      if(manual){
        $('subagentBody')?.classList.remove('mc-subagent-loading');
        setOperationResult($('subagentRefresh'),'已刷新 ✓',true,1200);
        if(typeof showToast==='function')showToast('执行详情已刷新');
      }
      return true;
    }catch(error){
      if(view!==subagentView||request!==view.request)return false;
      // 后台轮询失败不闪告警、不覆盖已展示的成功内容；首次打开与手动刷新仍需明确报错。
      if(manual || !view.run){$('subagentNotice').textContent=error.message;$('subagentNotice').hidden=false;}
      if(error.status===404){
        subagentRunCache.delete(String(view.id));
        invalidateSubagentDiffCache(view.id);
        view.run=null;view.version='';view.isSummarySeed=false;
      }
      if(manual){
        $('subagentBody')?.classList.remove('mc-subagent-loading');
        setOperationResult($('subagentRefresh'),'刷新失败',false);
      }
      return false;
    }finally{
      if(view===subagentView && request===view.request && isSubagentRunActive(view.run))
        view.timer=setTimeout(()=>refreshSubagent(view,false),1500);
    }
  }
  // 统一合并动作请求：子代理详情与主对话消息卡片共用同一组后端端点与载荷格式。
  function mergeApiRequest(mergeId, action, payload){
    return apiFetch('/api/subagents/merges/'+encodeURIComponent(mergeId)+'/'+action,{method:'POST',body:JSON.stringify(payload||{})});
  }
  function findMainTurnMessageById(messageId){
    const pools=[state.messages, typeof side!=='undefined'?side?.messages:null];
    for(const messages of pools){
      if(!Array.isArray(messages))continue;
      const hit=messages.find(item=>item && String(item.id)===String(messageId));
      if(hit)return hit;
    }
    return null;
  }
  // 主对话消息内融合卡片事件委托：在消息卡片内直接完成一键撤回、改选与补指令重融合。
  async function handleMainTurnMergeAction(event, button){
    const card=button?.closest?.('.main-merge-card');
    if(!card)return false;
    const article=button.closest('.turn-assistant[data-msg-id]');
    const msgId=card.dataset.mergeMsgId??article?.dataset.msgId??'';
    const msg=msgId!==''?findMainTurnMessageById(msgId):null;
    if(!msg)return false;
    event.preventDefault();
    if(msg._mergeBusy)return true;
    const data=button.dataset;
    const record=msg.merge_record&&typeof msg.merge_record==='object'?msg.merge_record:null;
    // 二次确认展开/收起与补指令输入行复用子代理卡片同一套 DOM 约定。
    if(data.mergeRevertAsk!==undefined||data.mergeRevertCancel!==undefined||data.mergeSwitchAsk!==undefined||data.mergeSwitchCancel!==undefined){
      const group=button.closest('.merge-confirm-group');
      const ask=group?.querySelector('[data-merge-revert-ask],[data-merge-switch-ask]');
      const confirmWrap=ask?.nextElementSibling;
      if(!ask||!confirmWrap)return true;
      const open=data.mergeRevertAsk!==undefined||data.mergeSwitchAsk!==undefined;
      ask.hidden=open;confirmWrap.hidden=!open;
      (open?confirmWrap.querySelector('button'):ask)?.focus?.({preventScroll:true});
      return true;
    }
    if(data.mergeRetry!==undefined){
      const retryCard=button.closest('.merge-card'),row=retryCard?.querySelector('[data-merge-retry-row]');
      if(!row)return true;
      row.hidden=false;button.hidden=true;
      row.querySelector('[data-merge-retry-input]')?.focus?.({preventScroll:true});
      return true;
    }
    if(data.mergeRetryCancel!==undefined){
      const retryCard=button.closest('.merge-card'),row=retryCard?.querySelector('[data-merge-retry-row]');
      if(row)row.hidden=true;
      const ask=retryCard?.querySelector('[data-merge-retry]');
      if(ask)ask.hidden=false;
      return true;
    }
    const mergeConfirm=data.mergeRevertConfirm!==undefined||data.mergeSwitchConfirm!==undefined||data.mergeRetrySend!==undefined;
    if(!mergeConfirm||!record)return true;
    const mergeId=String(data.mergeRevertConfirm??data.mergeRetrySend??data.mergeId??record.id??'').trim();
    if(!mergeId)return true;
    const applyResponse=(res,fallbackStatus,side)=>{
      const directRecord=res?.merge_record||res?.record||res?.run?.merge_record
        ||(res?.result?.merge_record&&typeof res.result.merge_record==='object'?res.result.merge_record:null);
      const statusList=['clean_merged','arbiter_merged','conflict_pending','pending','reverted','switched'];
      const topStatus=typeof res?.status==='string'&&statusList.includes(res.status)?res.status:'';
      const resultStatus=res?.result&&typeof res.result==='object'&&typeof res.result.status==='string'&&statusList.includes(res.result.status)?res.result.status:'';
      const nextStatus=topStatus||resultStatus||fallbackStatus||'';
      const prev=msg.merge_record&&typeof msg.merge_record==='object'?msg.merge_record:record;
      if(directRecord)msg.merge_record={...prev,...directRecord};
      else if(res?.result&&typeof res.result==='object'&&nextStatus)msg.merge_record={...prev,...res.result,status:nextStatus};
      else if(nextStatus)msg.merge_record={...prev,status:nextStatus,...(nextStatus==='reverted'?{reverted_at:Date.now()/1000}:{})};
      if(side)msg.merge_record={...msg.merge_record,side};
      msg._mergeBusy=false;
      refreshMainTurnMergeCard(msg);
    };
    try{
      if(data.mergeRevertConfirm!==undefined){
        msg._mergeBusy=true;refreshMainTurnMergeCard(msg);
        const res=await mergeApiRequest(mergeId,'revert',{});
        applyResponse(res,'reverted','');
        showToast(res?.result?.message||res?.message||'已撤回融合变更');
      }else if(data.mergeSwitchConfirm!==undefined){
        const side=data.mergeSwitchConfirm==='theirs'?'theirs':'ours';
        const label=side==='ours'?'改选先合入方':'改选本任务';
        msg._mergeBusy=true;refreshMainTurnMergeCard(msg);
        const res=await mergeApiRequest(mergeId,'switch-side',{side});
        applyResponse(res,'switched',side);
        showToast(res?.result?.message||res?.message||(side==='ours'?'已改选先合入方':'已改选本任务'));
      }else if(data.mergeRetrySend!==undefined){
        const retryCard=button.closest('.merge-card');
        const input=retryCard?.querySelector('[data-merge-retry-input]');
        const instruction=String(input?.value||'').trim();
        if(!instruction){
          showToast('请输入补充融合指令');
          input?.focus?.({preventScroll:true});
          return true;
        }
        msg._mergeBusy=true;refreshMainTurnMergeCard(msg);
        const res=await mergeApiRequest(mergeId,'retry-arbiter',{instruction});
        applyResponse(res,'','');
        showToast(res?.result?.message||res?.message||'已提交补充指令，正在重新融合');
      }
    }catch(error){
      msg._mergeBusy=false;
      refreshMainTurnMergeCard(msg);
      const conflict=error?.status===409;
      const message=conflict?('无法完成操作：'+(error?.message||'存在冲突')):(error?.message||'操作失败，请重试');
      showToast(message);
    }
    return true;
  }
  async function handleSubagentFile(event){
    const button=event.target.closest('[data-revert-ask],[data-revert-confirm],[data-revert-cancel],[data-load-full-diff],[data-checkpoint-stop],[data-merge-revert-ask],[data-merge-revert-confirm],[data-merge-revert-cancel],[data-merge-switch-ask],[data-merge-switch-confirm],[data-merge-switch-cancel],[data-merge-retry],[data-merge-retry-send],[data-merge-retry-cancel]');
    const view=subagentView,run=view?.run;
    if(!button||!run)return;
    event.preventDefault();
    if(view.reverting||view.merging)return;
    const data=button.dataset,actions=button.closest('.subagent-file-actions');
    const mergeRecord=run.merge_record&&typeof run.merge_record==='object'?run.merge_record:null;
    // 并行隔离融合卡片：撤回/改选/重融合的二次确认展开与收起。
    if(data.mergeRevertAsk!==undefined||data.mergeRevertCancel!==undefined||data.mergeSwitchAsk!==undefined||data.mergeSwitchCancel!==undefined){
      const group=button.closest('.merge-confirm-group');
      const ask=group?.querySelector('[data-merge-revert-ask],[data-merge-switch-ask]');
      const confirmWrap=ask?.nextElementSibling;
      if(!ask||!confirmWrap)return;
      const open=data.mergeRevertAsk!==undefined||data.mergeSwitchAsk!==undefined;
      ask.hidden=open;confirmWrap.hidden=!open;
      (open?confirmWrap.querySelector('button'):ask)?.focus?.({preventScroll:true});
      return;
    }
    // 补指令重融合：原地展开紧凑单行输入框，输入框字号由样式固定 >=16px。
    if(data.mergeRetry!==undefined){
      const card=button.closest('.merge-card'),row=card?.querySelector('[data-merge-retry-row]');
      if(!row)return;
      row.hidden=false;button.hidden=true;
      row.querySelector('[data-merge-retry-input]')?.focus?.({preventScroll:true});
      return;
    }
    if(data.mergeRetryCancel!==undefined){
      const card=button.closest('.merge-card'),row=card?.querySelector('[data-merge-retry-row]');
      if(row)row.hidden=true;
      const ask=card?.querySelector('[data-merge-retry]');
      if(ask)ask.hidden=false;
      return;
    }
    // 合并记录接口动作：统一处理 loading、409 冲突提示与结果落盘刷新。
    const mergeConfirm=data.mergeRevertConfirm!==undefined||data.mergeSwitchConfirm!==undefined||data.mergeRetrySend!==undefined;
    if(mergeConfirm){
      const mergeId=String(data.mergeRevertConfirm??data.mergeRetrySend??data.mergeId??mergeRecord?.id??'').trim();
      if(!mergeId||!mergeRecord)return;
      const applyMergeResponse=(res,fallbackStatus)=>{
        if(view!==subagentView)return;
        const nextRun=res?.run;
        const directRecord=res?.merge_record||res?.record||(res?.result?.merge_record&&typeof res.result.merge_record==='object'?res.result.merge_record:null);
        const topStatus=typeof res?.status==='string'&&['clean_merged','arbiter_merged','conflict_pending','pending','reverted','switched'].includes(res.status)?res.status:'';
        const resultStatus=res?.result&&typeof res.result==='object'&&typeof res.result.status==='string'&&['clean_merged','arbiter_merged','conflict_pending','pending','reverted','switched'].includes(res.result.status)?res.result.status:'';
        const nextStatus=topStatus||resultStatus||fallbackStatus||'';
        if(nextRun&&typeof nextRun==='object'){
          const nextVer=String(res.version||nextRun.version||view.version||'').trim();
          if(nextVer)putSubagentRunCache(nextRun,nextVer);else subagentRunCache.delete(String(nextRun.id||view.id));
          view.run=nextRun;view.version=nextVer;view.isSummarySeed=false;
          if(directRecord)view.run.merge_record=directRecord;
          else if(view.run.merge_record&&nextStatus)view.run.merge_record={...view.run.merge_record,status:nextStatus};
          syncSubagentHeader(view,nextRun);
        }else if(view.run){
          if(directRecord){
            view.run.merge_record={...(mergeRecord||{}),...directRecord};
          }else if(res?.result&&typeof res.result==='object'&&nextStatus){
            view.run.merge_record={...(mergeRecord||{}),...res.result,status:nextStatus};
          }else if(nextStatus){
            view.run.merge_record={...(mergeRecord||{}),status:nextStatus,...(nextStatus==='reverted'?{reverted_at:Date.now()/1000}:{})};
          }
          const cached=getSubagentRunCache(view.id);
          if(cached?.run){cached.run.merge_record=view.run.merge_record;putSubagentRunCache(cached.run,cached.version);}
          else putSubagentRunCache(view.run,view.version);
        }
      };
      try{
        if(data.mergeRevertConfirm!==undefined){
          view.merging=true;view.request?.abort();view.request=null;
          setOperationBusy(button,'正在撤回…','一键撤回');
          const res=await mergeApiRequest(mergeId,'revert',{});
          if(view!==subagentView)return;
          applyMergeResponse(res,'reverted');
          view.merging=false;
          repaintSubagentMergeDetail(view);
          showToast(res?.result?.message||res?.message||'已撤回融合变更');
          view.forceFreshOnce=true;
          void refreshSubagent(view,false);
        }else if(data.mergeSwitchConfirm!==undefined){
          const side=data.mergeSwitchConfirm==='theirs'?'theirs':'ours';
          const label=side==='ours'?'改选先合入方':'改选本任务';
          view.merging=true;view.request?.abort();view.request=null;
          setOperationBusy(button,'正在切换…',label);
          const res=await mergeApiRequest(mergeId,'switch-side',{side});
          if(view!==subagentView)return;
          applyMergeResponse(res,'switched');
          if(view.run?.merge_record)view.run.merge_record={...view.run.merge_record,side};
          view.merging=false;
          repaintSubagentMergeDetail(view);
          showToast(res?.result?.message||res?.message||(side==='ours'?'已改选先合入方':'已改选本任务'));
          view.forceFreshOnce=true;
          void refreshSubagent(view,false);
        }else if(data.mergeRetrySend!==undefined){
          const card=button.closest('.merge-card');
          const input=card?.querySelector('[data-merge-retry-input]');
          const instruction=String(input?.value||'').trim();
          if(!instruction){
            showToast('请输入补充融合指令');
            input?.focus?.({preventScroll:true});
            return;
          }
          view.merging=true;view.request?.abort();view.request=null;
          setOperationBusy(button,'融合中…','重新融合');
          // 立即重绘以展示融合中状态，避免等待期间重复点击。
          repaintSubagentMergeDetail(view);
          const res=await mergeApiRequest(mergeId,'retry-arbiter',{instruction});
          if(view!==subagentView)return;
          applyMergeResponse(res,'');
          view.merging=false;
          repaintSubagentMergeDetail(view);
          showToast(res?.result?.message||res?.message||'已提交补充指令，正在重新融合');
          view.forceFreshOnce=true;
          void refreshSubagent(view,false);
        }
      }catch(error){
        if(view===subagentView){
          view.merging=false;
          repaintSubagentMergeDetail(view);
          const conflict=error?.status===409;
          const message=conflict?('无法完成操作：'+(error?.message||'存在冲突')):(error?.message||'操作失败，请重试');
          showToast(message);
        }
      }
      return;
    }
    // 中途收口：温和终止当前试错并请求子代理汇总变更交回主审，成功后立即刷新详情。
    if(data.checkpointStop!==undefined){
      const runId=data.checkpointStop;
      setOperationBusy(button,'正在收口…','中途收口交主审');
      try{
        await apiFetch('/api/subagents/runs/'+encodeURIComponent(runId)+'/checkpoint-stop',{method:'POST',body:JSON.stringify({})});
        subagentRunCache.delete(String(runId));
        setOperationResult(button,'已收口 ✓',true,1200);
        showToast('已通知子代理收口，正在汇总变更交回主审');
        void refreshSubagent(subagentView);
      }catch(error){
        setOperationResult(button,'收口失败，重试',false);
        showToast(error.message || '收口请求失败');
      }
      return;
    }
    if(data.revertAsk!==undefined||data.revertCancel!==undefined){
      const ask=actions.querySelector('[data-revert-ask]'),group=ask.nextElementSibling;
      ask.hidden=data.revertAsk!==undefined;group.hidden=!ask.hidden;
      (group.hidden?ask:group.querySelector('[data-revert-cancel]')).focus();return;
    }
    const reverting=data.revertConfirm!==undefined,path=data.revertConfirm??data.loadFullDiff;
    const fc=run.file_changes?.find(item=>item.path===path);
    if(!fc || (reverting && (run.status==='running'||fc.reverted||!fc.can_revert)))return;
    const url='/api/subagents/runs/'+encodeURIComponent(run.id);
    setOperationBusy(button,reverting?'正在回滚…':'加载中…',reverting?'回滚此文件':'查看完整净差异');
    try{
      if(reverting){
        view.reverting=true;view.request?.abort();view.request=null;
        const res=await apiFetch(url+'/revert-file',{method:'POST',body:JSON.stringify({path})});
        if(view!==subagentView)return;
        invalidateSubagentDiffCache(run.id);
        const nextRun=res.run;
        const nextVer=String(res.version||nextRun?.version||'').trim();
        if(nextRun){
          if(nextVer)putSubagentRunCache(nextRun,nextVer);
          else subagentRunCache.delete(String(run.id));
          view.run=nextRun;view.version=nextVer;view.isSummarySeed=false;
        }else{
          subagentRunCache.delete(String(run.id));
        }
        showToast(res.result?.message||'已回滚文件');
      }else{
        const cachedDiff=getSubagentDiffCache(run.id,path);
        if(cachedDiff!==undefined){
          fc.diff_text=cachedDiff;fc.fullDiffLoaded=true;
        }else{
          const res=await apiFetch(url+'/diff?path='+encodeURIComponent(path),{silent:true});
          if(view!==subagentView||view.run!==run)return;
          const diffText=typeof res?.diff==='string'?res.diff:'';
          putSubagentDiffCache(run.id,path,diffText);
          fc.diff_text=diffText;fc.fullDiffLoaded=true;
        }
        const detailsEl=button.closest('details[data-run-section]');
        if(detailsEl?.dataset?.runSection){
          view.openedSections?.add(detailsEl.dataset.runSection);
          view.closedSections?.delete(detailsEl.dataset.runSection);
        }
      }
      paintSubagentBody(view.run);
      // 重绘会替换旧节点：把完成态迁移到新按钮，完整差异加载完成后给出明确的短暂确认。
      const replacement=reverting?null:Array.from($('subagentBody').querySelectorAll('[data-load-full-diff]')).find(el=>el.dataset.loadFullDiff===path);
      if(replacement){rememberOperationButton(replacement,'查看完整净差异');setOperationResult(replacement,'已加载 ✓',true,1200);}
    }catch(error){
      if(view===subagentView){
        setOperationResult(button,reverting?'回滚失败，重试':'加载失败，重试',false);
        showToast(error.message);
      }
    }finally{if(reverting)view.reverting=false;}
  }
  function bindSubagentPane(){
    $('subagentPane').addEventListener('click',handleSubagentFile);
    // 补指令重融合输入框支持回车直接提交。
    $('subagentPane').addEventListener('keydown',event=>{
      if(event.key!=='Enter')return;
      const input=event.target.closest?.('[data-merge-retry-input]');
      if(!input)return;
      event.preventDefault();
      input.closest('.merge-retry-row')?.querySelector('[data-merge-retry-send]')?.click();
    });
    // 只记录用户对思考/工具分区的显式切换；默认开合由运行状态决定，轮询重绘据此保持不往返。
    $('subagentBody').addEventListener('click',event=>{
      const summary=event.target.closest?.('summary');
      if(!summary||event.target.closest('button,a,input,select,textarea'))return;
      const section=summary.parentElement;
      if(!section?.matches?.('details[data-run-section]')||!['tools','think'].includes(section.dataset.runSection))return;
      const view=subagentView;
      if(!view)return;
      if(!view.sectionPrefs)view.sectionPrefs=new Map();
      view.sectionPrefs.set(section.dataset.runSection,!section.open);
    });
    // toggle 不冒泡，使用捕获阶段监听任意折叠区展开后惰性填充与按需拉取 diff。
    $('subagentBody').addEventListener('toggle',event=>{
      const section=event.target;
      if(!section?.matches?.('details[data-run-section]'))return;
      const view=subagentView,key=section.dataset.runSection;
      if(!view||!key)return;
      if(!view.isSummarySeed&&key!=='tools'&&key!=='think'){
        if(section.open){view.openedSections?.add(key);view.closedSections?.delete(key);}
        else{view.openedSections?.delete(key);view.closedSections?.add(key);}
      }
      if(section.open)hydrateSubagentSection(view,section);
    },true);
    function navigate(event){
      const button=event.target.closest('[data-subagent-id],[data-subagent-root]');
      if(!button)return;
      event.preventDefault();event.stopImmediatePropagation();
      if(button.hasAttribute('data-subagent-root'))closeSubagent();
      // 聊天卡片是流式 DOM 稳定节点；抽屉本身已展示加载态，不再用按钮反馈覆盖整张卡片。
      else{void openSubagent(button.dataset.subagentId,button);}
    }
    $('chatStream').addEventListener('click',navigate,true);$('branchLog').addEventListener('click',navigate,true);$('subagentPane').addEventListener('click',navigate,true);
    $('subagentShade').onclick=$('subagentClose').onclick=closeSubagent;
    $('subagentRefresh').onclick=()=>{
      if(subagentView?.reverting){showToast('文件正在回滚，请稍候再刷新');return;}
      void refreshSubagent(subagentView,true);
    };
    $('subagentBack').onclick=async()=>{
      const view=subagentView,parent=view?.run?.parent_run_id,button=$('subagentBack');
      if(!parent){closeSubagent();return;}
      setOperationBusy(button,'返回中…','← 返回上一层');
      const ok=await openSubagent(parent,button);
      if(subagentView?.id===parent){
        if(ok)setOperationResult(button,'已返回 ✓',true,900);
        else setOperationResult(button,'返回失败，重试',false);
      }else{
        // SWR 瞬开后用户可能已继续下钻或关闭抽屉，及时复位返回按钮防止永久禁用。
        resetOperationButton(button);
      }
    };
    document.addEventListener('keydown',event=>{
      if(subagentView && event.key==='Escape' && $('lockOverlay').hidden && $('sheetOverlay').hidden && $('imageOverlay').hidden){
        event.preventDefault();event.stopImmediatePropagation();closeSubagent();
      }
    },true);
  }

  let side=null;
  let branchComposing=false;
  const sideDrafts=new Map();
  // 分支附件按 threadId 独立保存；关闭侧栏只隐藏 DOM，不释放仍待发送的文件。
  const sideFileDrafts=new Map();
  // 同一分支重开视图后仍禁止重复提交在途请求；值为本批附件数，供上传反馈使用。
  const branchSendInFlight=new Map();
  function branchAttachments(b=side){
    if(!b)return [];
    const batch=sideFileDrafts.get(b.thread.id);
    return Array.isArray(batch)?batch:[];
  }
  function clearBranchFileDraft(threadId){
    const batch=sideFileDrafts.get(threadId);
    if(!batch)return;
    sideFileDrafts.delete(threadId);
    for(const file of batch)releaseAttachmentPreview(file);
  }
  function renderBranchFiles(b=side){
    const box=$('branchFiles');
    if(!box)return;
    const batch=branchAttachments(b);
    box.replaceChildren();box.hidden=!batch.length;
    batch.forEach(file=>{
      const chip=document.createElement('div');
      chip.className='branch-file-chip';chip.setAttribute('role','listitem');
      chip.title=`${file.name} · ${formatComposerAttachmentSize(file.size)}`;
      const isVideo=isComposerVideoAttachment(file),isImage=!isVideo&&isImageAttachment(file);
      const preview=(isImage||isVideo)?previewUrl(file):'';
      if(isImage||isVideo){
        const thumb=document.createElement('span');thumb.className='attachment-thumb';
        if(isImage){
          const img=new Image();img.src=preview;img.className='file-preview';img.alt='';thumb.append(img);
        }else{
          const video=document.createElement('video');
          video.src=preview;video.className='file-preview attachment-video-preview';
          video.muted=true;video.playsInline=true;video.preload='metadata';video.setAttribute('aria-hidden','true');
          const badge=document.createElement('span');badge.className='attachment-video-badge';badge.textContent='▶ 视频';
          thumb.append(video,badge);
        }
        chip.append(thumb);
      }else{
        const icon=document.createElement('span');icon.className='attachment-file-icon';icon.textContent='📎';icon.setAttribute('aria-hidden','true');chip.append(icon);
      }
      const info=document.createElement('span');info.className='attachment-info';
      const name=document.createElement('span');name.className='attachment-name';name.textContent=file.name||'附件';name.title=file.name||'附件';
      const size=document.createElement('span');size.className='attachment-size';size.textContent=formatComposerAttachmentSize(file.size);
      info.append(name,size);
      const remove=document.createElement('button');
      remove.type='button';remove.className='branch-file-remove';remove.textContent='×';
      remove.title=`移除 ${file.name||'附件'}`;remove.setAttribute('aria-label',`移除附件 ${file.name||'附件'}`);
      remove.disabled=Boolean(b?.pending);
      remove.onclick=()=>{
        if(!b||b!==side||b.pending)return;
        const current=branchAttachments(b);
        if(!current.includes(file))return;
        releaseAttachmentPreview(file);
        sideFileDrafts.set(b.thread.id,current.filter(item=>item!==file));
        renderBranchFiles(b);
      };
      chip.append(info,remove);box.append(chip);
    });
  }
  function branchPastedFile(file){
    if(file?.name)return file;
    const ext=({ 'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','image/svg+xml':'svg','image/bmp':'bmp' })[String(file?.type||'').toLowerCase()]||'png';
    const name=`pasted-image-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,7)}.${ext}`;
    return typeof File==='function'?new File([file],name,{type:file.type||'image/png',lastModified:file.lastModified}):file;
  }
  function queueBranchFiles(added){
    const b=side;
    if(!b){showToast('请先打开侧边对话');return false;}
    if(b.pending||branchSendInFlight.has(b.thread.id)){showToast('正在发送，请稍候再添加附件');return false;}
    const incoming=Array.from(added||[]).map(branchPastedFile).filter(Boolean);
    if(!incoming.length)return false;
    const current=branchAttachments(b),next=current.concat(incoming);
    if(next.length>COMPOSER_ATTACHMENT_MAX_COUNT||next.reduce((sum,file)=>sum+(Number(file.size)||0),0)>COMPOSER_ATTACHMENT_MAX_BYTES){
      showToast(`每条消息最多 ${COMPOSER_ATTACHMENT_MAX_COUNT} 个附件，合计不超过 ${COMPOSER_ATTACHMENT_MAX_LABEL}`);return false;
    }
    sideFileDrafts.set(b.thread.id,next);renderBranchFiles(b);return true;
  }
  const BRANCH_WIDTH_STORAGE_KEY='crewdeck.branchPaneWidth.v1';
  let branchResizerController=null;
  function defaultBranchWidth(){
    const viewport=Math.max(0,window.innerWidth);
    return viewport<=1180?Math.min(Math.max(0,viewport-24),440):Math.round(Math.max(320,Math.min(580,viewport*.32)));
  }
  function branchWidthLimits(){
    const viewport=Math.max(0,window.innerWidth),pane=$('branchPane');
    if(viewport<=1180){
      const available=Math.max(0,viewport-24);
      return {min:Math.min(300,available),max:Math.max(320,available)};
    }
    const shell=$('appShell'),sidebar=$('sidebar');
    const sidebarWidth=sidebar&&!shell?.classList?.contains('sidebar-collapsed')&&typeof sidebar.getBoundingClientRect==='function'?sidebar.getBoundingClientRect().width:0;
    return {min:300,max:Math.max(300,Math.min(Math.floor(viewport*.72),Math.max(320,viewport-sidebarWidth-360)))};
  }
  function readSavedBranchWidth(){
    try{
      const raw=localStorage.getItem(BRANCH_WIDTH_STORAGE_KEY),value=Number(raw);
      return raw!==null&&Number.isFinite(value)&&value>0?value:null;
    }catch(_){return null;}
  }
  function bindBranchResizer(){
    const pane=$('branchPane'),resizer=$('branchResizer'),root=document.documentElement;
    if(!pane||!resizer)return;
    let savedWidth=readSavedBranchWidth(),drag=null,resizeFrame=0,appliedWidth=defaultBranchWidth();
    const currentWidth=()=>appliedWidth;
    const syncAria=width=>{
      const {min,max}=branchWidthLimits();
      resizer.setAttribute('aria-valuemin',String(min));
      resizer.setAttribute('aria-valuemax',String(max));
      resizer.setAttribute('aria-valuenow',String(Math.round(Math.max(min,Math.min(max,width)))));
    };
    const setWidth=(width,persist=false)=>{
      const {min,max}=branchWidthLimits();
      const next=Math.round(Math.max(min,Math.min(max,Number(width)||min)));
      root.style.setProperty('--branch-pane-width',`${next}px`);appliedWidth=next;syncAria(next);
      if(persist){
        savedWidth=next;
        try{localStorage.setItem(BRANCH_WIDTH_STORAGE_KEY,String(next));}catch(_){}
      }
      return next;
    };
    const applySavedWidth=()=>{
      if(savedWidth!==null)setWidth(savedWidth);
      else syncAria(currentWidth());
    };
    const stopClasses=()=>{root.classList.remove('is-branch-resizing');resizer.classList.remove('is-resizing');};
    const finishDrag=(event,cancel=false)=>{
      if(!drag||event.pointerId!==drag.id)return;
      const active=drag;drag=null;stopClasses();
      if(resizer.hasPointerCapture?.(active.id))resizer.releasePointerCapture(active.id);
      if(cancel)setWidth(active.startWidth);else setWidth(currentWidth(),true);
    };
    resizer.addEventListener('pointerdown',event=>{
      if(event.button!==0||event.isPrimary===false||drag||pane.hidden||getComputedStyle(resizer).display==='none')return;
      event.preventDefault();event.stopPropagation();
      drag={id:event.pointerId,startX:event.clientX,startWidth:currentWidth()};
      resizer.setPointerCapture?.(event.pointerId);
      root.classList.add('is-branch-resizing');resizer.classList.add('is-resizing');
    });
    resizer.addEventListener('pointermove',event=>{
      if(!drag||event.pointerId!==drag.id)return;
      event.preventDefault();setWidth(drag.startWidth+(drag.startX-event.clientX));
    });
    resizer.addEventListener('pointerup',event=>finishDrag(event));
    resizer.addEventListener('pointercancel',event=>finishDrag(event,true));
    resizer.addEventListener('lostpointercapture',event=>finishDrag(event,true));
    const resetWidth=()=>{
      savedWidth=null;appliedWidth=defaultBranchWidth();root.style.removeProperty('--branch-pane-width');
      try{localStorage.removeItem(BRANCH_WIDTH_STORAGE_KEY);}catch(_){}
      syncAria(appliedWidth);showToast('已恢复默认宽度');
    };
    resizer.addEventListener('dblclick',resetWidth);
    resizer.addEventListener('keydown',event=>{
      if(event.isComposing||event.altKey||event.ctrlKey||event.metaKey)return;
      if(event.key==='Enter'){event.preventDefault();resetWidth();return;}
      if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;
      event.preventDefault();
      const delta=(event.key==='ArrowLeft'?1:-1)*(event.shiftKey?64:24);
      setWidth(currentWidth()+delta,true);
    });
    window.addEventListener('blur',()=>{if(drag)finishDrag({pointerId:drag.id},true);});
    window.addEventListener('resize',()=>{
      if(resizeFrame)return;
      resizeFrame=requestAnimationFrame(()=>{
        resizeFrame=0;
        if(drag){setWidth(currentWidth());syncAria(appliedWidth);}
        else if(savedWidth!==null)applySavedWidth();
        else {appliedWidth=defaultBranchWidth();syncAria(appliedWidth);}
      });
    },{passive:true});
    applySavedWidth();
    return {applySavedWidth};
  }
  // 局部同步侧边栏分支高亮 class；目标行不在 DOM 中时再降级整棵 renderThreads()。
  function syncBranchSidebarHighlight(targetThreadId,previousThreadId=''){
    const list=$('threadList');
    if(!list||typeof list.querySelectorAll!=='function'){
      if(targetThreadId||previousThreadId)renderThreads();
      return false;
    }
    const targetKey=targetThreadId==null?'':String(targetThreadId);
    const prevKey=previousThreadId==null?'':String(previousThreadId);
    let foundTarget=!targetKey;
    for(const row of list.querySelectorAll('.thread-row[data-tid]')){
      const tid=String(row.dataset?.tid??row.getAttribute?.('data-tid')??'');
      const shouldHighlight=Boolean(targetKey&&tid===targetKey);
      if(shouldHighlight)foundTarget=true;
      if(row.classList?.contains?.('branch-current')!==shouldHighlight){
        row.classList?.toggle?.('branch-current',shouldHighlight);
      }else if(prevKey&&tid===prevKey&&!shouldHighlight){
        row.classList?.remove?.('branch-current');
      }
    }
    if(!foundTarget){
      renderThreads();
      return false;
    }
    return true;
  }
  function closeBranch(opts){
    branchComposing=false;
    if(!side)return;
    if(!(opts && (opts.fromPopstate || opts.fromStackCleanup || opts.keepOverlayHistory))) {
      if (opts && opts.replaceOverlayKey) {
        tailaiOverlayHistoryApi()?.replaceLayer?.('branch-pane', opts.replaceOverlayKey, null);
      } else {
        tailaiOverlayHistoryApi()?.removeLayer?.('branch-pane');
      }
    }
    const old=side;side=null;sideDrafts.set(old.thread.id,$('branchInput').value);
    clearTimeout(old.retry);destroyBranchMessageView(old);old.socket?.close();$('branchPane').hidden=true;$('branchShade').hidden=true;
    $('branchPane').classList.remove('is-branch-drop-target');renderBranchFiles(null);
    if (typeof syncShellOverlayStateClasses === 'function') syncShellOverlayStateClasses();
    if(!(opts&&opts.skipSidebarSync===true))syncBranchSidebarHighlight('',old.thread.id);
  }
  function branchControls(b){
    if(side!==b)return;
    const action=runningAction(b.thread), copy=runningInputCopy[action], send=$('branchSend');
    const sending=b.pending||branchSendInFlight.has(b.thread.id),uploading=Number(branchSendInFlight.get(b.thread.id))||0;
    send.disabled=!b.ready||sending||Boolean(uploading)||(b.thread.running&&!state.turnControls);
    send.textContent=uploading?`正在上传 ${uploading} 个附件…`:(b.thread.running?copy.label:'发送');
    send.classList?.toggle('is-uploading',Boolean(uploading));
    if(uploading)send.setAttribute('aria-busy','true');else send.removeAttribute('aria-busy');
    send.classList?.toggle('is-interrupt',Boolean(b.thread.running && action==='interrupt'));
    $('branchInput').placeholder=uploading?'附件上传中，请稍候…':(b.thread.running?copy.placeholder:'在这条分支里追问…');
    $('branchQueue').hidden=!b.thread.running;
    $('branchQueue').disabled=send.disabled;
    $('branchStop').hidden=!b.thread.running;
    $('branchAttachBtn').disabled=Boolean(sending);
    $('branchOlder').hidden=!b.before;$('branchOlder').disabled=!!b.paging||!b.ready;
    $('branchStatus').textContent=uploading?`正在上传 ${uploading} 个附件…`:(!b.ready?'正在连接…':b.thread.running?(state.turnControls?copy.hint:'运行中发送需要服务升级，草稿会保留'):cleanEngineTitle(b.thread.preferred_engine));
    for(const button of $('branchFiles').querySelectorAll('.branch-file-remove'))button.disabled=Boolean(sending);
  }
  function syncBranchThread(update){
    const b=side;
    if(!b || update.id!==b.thread.id) return;
    const titleChanged=Object.hasOwn(update,'title') && update.title!==b.thread.title;
    if(!update.running && update.last_msg_id!=null && b.thread.active_turn_id>update.last_msg_id){
      if(titleChanged){b.thread.title=update.title;if($('branchTitle'))$('branchTitle').textContent=update.title||'未命名会话';}
      return;
    }
    b.thread=mergeThreadKeepingTurnControl(b.thread,update);
    if(titleChanged && $('branchTitle')) $('branchTitle').textContent=String(update.title||'').trim()||'未命名会话';
    branchControls(b);
  }
  function branchHistory(b){renderBranchHistory(b);}
  function connectBranch(b){connectBranchView(b);}
  function mergeBranchTurn(b,result){mergeBranchTurnView(b,result);}
  function openBranch(thread){
    branchComposing=false;
    if(subagentView)closeSubagent({replaceOverlayKey:'branch-pane'});
    if($('sidebar').classList?.contains('is-mobile-open'))toggleMobileSidebar(false);
    if(state.uiPrefs.drawer_open)setOverview(false);
    const prevBranchId=side?.thread?.id||'';
    closeBranch({skipSidebarSync:true,keepOverlayHistory:true});
    const b=side={thread,messages:[],ready:false,pending:false,delay:500};
    createBranchMessageView(b);
    $('branchTitle').textContent=thread.title;
    $('branchPane').hidden=false;$('branchShade').hidden=false;
    tailaiOverlayHistoryApi()?.pushLayer?.('branch-pane', () => closeBranch({ fromPopstate: true }));
    branchResizerController?.applySavedWidth();
    if (typeof syncShellOverlayStateClasses === 'function') syncShellOverlayStateClasses();
    $('branchInput').value=sideDrafts.get(thread.id)||'';
    renderBranchFiles(b);
    // 切换不同分支前收起旧分支继承折叠态，避免 renderBranchHistory 误继承展开状态。
    if(prevBranchId&&String(prevBranchId)!==String(thread.id)){
      const prevInherited=$('branchLog').querySelector?.(':scope > .branch-inherited');
      if(prevInherited)prevInherited.open=false;
    }
    // 优先命中内存 SWR 缓存实现 0ms 首显；仅未命中时才清空旧 DOM 并显示轻量加载提示。
    const cacheResult=typeof hydrateBranchFromCache==='function'?hydrateBranchFromCache(b):{hit:false};
    if(!cacheResult?.hit){
      const log=$('branchLog');
      log.replaceChildren();
      const loading=document.createElement('div');
      loading.className='branch-loading-hint';
      loading.dataset.branchLoading='1';
      loading.setAttribute('role','status');
      loading.textContent='正在加载侧边对话…';
      loading.style.cssText='padding:16px 14px;font-size:12.5px;color:var(--ink-3);text-align:center;';
      log.append(loading);
    }
    branchControls(b);
    syncBranchSidebarHighlight(thread.id,prevBranchId);
    connectBranch(b);
    focusWithoutKeyboard($('branchInput'));
  }
  function bindBranch(){
    $('chatStream').addEventListener('click',async e=>{
      const btn=e.target.closest('[data-fork]');if(!btn||btn.disabled)return;
      const parent=state.activeThreadId;btn.disabled=true;
      try{const {thread}=await apiFetch(`/api/threads/${parent}/messages/${btn.dataset.fork}/fork`,{method:'POST'});
        if(!state.threads.some(t=>t.id===thread.id))state.threads.unshift(thread);
        if(state.activeThreadId===parent)openBranch(thread);else renderThreads();
      }catch(err){showToast(err.message);}finally{btn.disabled=false;}
    });
    $('branchLog').addEventListener('click',handleChatStreamClick);
    $('branchShade').onclick=$('branchClose').onclick=closeBranch;
    $('branchOlder').onclick=()=>{const b=side;if(b)void loadBranchOlder(b);};
    $('branchBack').onclick=async()=>{
      const t=side?.thread;if(!t)return;closeBranch();
      while(state.activeThreadId===t.parent_thread_id&&!cards.has(t.fork_message_id)&&historyPage.before>t.fork_message_id){
        const before=historyPage.before;await loadOlder();if(before===historyPage.before)break;
      }
      if(state.activeThreadId!==t.parent_thread_id)return;
      const el=cards.get(t.fork_message_id)?.node;if(!el){showToast('未找到分叉点，原消息可能已被编辑重发');return;}
      el.scrollIntoView({block:'center'});el.classList.add('branch-anchor');setTimeout(()=>el.classList.remove('branch-anchor'),1500);
    };
    async function sendBranch(queue=false){
      const b=side,input=$('branchInput'),raw=input.value,text=raw.trim();
      const batch=branchAttachments(b).slice();
      if(!b||(!text&&!batch.length))return false;
      if(!b.ready){showToast('侧边对话正在连接，请稍候');return false;}
      if(b.pending||branchSendInFlight.has(b.thread.id))return false;
      if(b.thread.running&&!state.turnControls){showToast('运行中发送需要服务升级，草稿会保留');return false;}
      const t=b.thread,mode=t.running?(queue?'queue':runningAction(t)):'start';
      const payload={text,mode,
        ...(mode==='steer'?{turn_id:t.active_turn_id,request_id:newRequestId()}:{}),
        ...(mode==='interrupt'?{turn_id:t.active_turn_id}:{}),
        ...restoreCliChoice(t.preferred_engine||state.selectedEngine,t.preferred_model,t.preferred_effort,true),
        exit_id:t.preferred_exit,permission_mode:t.permission_mode,
        ...mainAccountOptions(t.preferred_account_mode || '',t.preferred_account || ''),...subagentOptions({thread:t})};
      // 附件在受理前一直保留在原分支队列中；失败无需重建，也不会因切分支而丢失。
      const body=batch.length?attachmentRequestBody(payload,batch):JSON.stringify(payload);
      const uploadLabel=`正在上传 ${batch.length} 个附件…`;
      b.pending=true;branchSendInFlight.set(t.id,batch.length);branchControls(b);
      let accepted=false;
      try{
        if(mode==='interrupt')showToast('正在打断当前轮并续聊…');
        if(batch.length)showToast(uploadLabel,600000);
        const result=await apiFetch(`/api/threads/${encodeURIComponent(t.id)}/${batch.length?'send-with-files':'send'}`,{method:'POST',priority:'high',body});
        accepted=true;
        const remaining=(sideFileDrafts.get(t.id)||[]).filter(file=>!batch.includes(file));
        if(remaining.length)sideFileDrafts.set(t.id,remaining);else sideFileDrafts.delete(t.id);
        batch.forEach(releaseAttachmentPreview);
        if(side?.thread.id===t.id){
          if(input.value===raw)input.value='';
          sideDrafts.delete(t.id);renderBranchFiles(side);
        }
        if(side!==b)return false;
        if(result.queued){syncBranchThread(result.thread||t);showToast('已排队');return true;}
        if(result.instruction){
          const msg=b.messages.find(item=>item.id===t.active_turn_id);
          if(msg&&!(msg.instructions||[]).some(item=>item.id===result.instruction.id)){
            msg.instructions=[...(msg.instructions||[]),result.instruction];branchHistory(b);
          }
          showToast('请查看本轮追加回执');return true;
        }
        mergeBranchTurn(b,result);
        const ws=b.socket;connectBranch(b);ws.close();
        if(result.interrupted)showToast('已打断当前轮，正在续聊');
        return true;
      }catch(err){
        if(accepted){
          if(side===b)connectBranch(b);
          showToast('消息已接收，正在重新同步侧边对话，请勿重复发送');return false;
        }
        // 正常失败时队列从未清空；兜底恢复可覆盖上传期间被其他清理路径改动的同一分支。
        if(side===b&&!sideFileDrafts.has(t.id)){sideFileDrafts.set(t.id,batch);renderBranchFiles(b);}
        showToast('发送失败：'+err.message+'；草稿与附件已保留');return false;
      }finally{
        b.pending=false;branchSendInFlight.delete(t.id);
        const toast=$('uxToast');
        if(batch.length&&toast&&toast.textContent===uploadLabel)toast.hidden=true;
        branchControls(b);
      }
    }
    $('branchForm').onsubmit=e=>{e.preventDefault();return sendBranch();};
    $('branchQueue').onclick=()=>sendBranch(true);
    $('branchAttachBtn').onclick=()=>$('branchFileInput').click();
    $('branchFileInput').onchange=e=>{queueBranchFiles(e.target.files);e.target.value='';};
    // 监听整个分支面板，覆盖输入框及面板内其他聚焦元素；纯文本粘贴不拦截。
    $('branchPane').addEventListener('paste',e=>{
      const clip=e.clipboardData;if(!clip)return;
      const pasted=clip.files?.length?[...clip.files]:[...(clip.items||[])].filter(item=>item.kind==='file').map(item=>item.getAsFile()).filter(Boolean);
      if(!pasted.length)return;
      e.preventDefault();queueBranchFiles(pasted);
    });
    const branchInput=$('branchInput');
    branchResizerController=bindBranchResizer();
    branchInput.addEventListener('compositionstart',()=>{branchComposing=true;});
    branchInput.addEventListener('compositionend',()=>{branchComposing=false;});
    // 失焦或组合被异常中断时也要复位，避免后续回车被误判为输入法按键。
    branchInput.addEventListener('compositioncancel',()=>{branchComposing=false;});
    branchInput.addEventListener('blur',()=>{branchComposing=false;});
    branchInput.addEventListener('keydown',e=>{
      if(branchComposing||e.isComposing||e.keyCode===229||e.key==='Process')return;
      if(e.shiftKey||e.altKey||(!branchInput.value.trim()&&!branchAttachments().length))return;
      // 与多对话并排输入保持一致：普通、数字小键盘及 Ctrl/Cmd+Enter 均直接发送。
      const isEnter=e.key==='Enter'||e.code==='Enter'||e.code==='NumpadEnter';
      if(isEnter){e.preventDefault();sendBranch(false);return;}
      if(e.key==='Tab'&&side?.thread.running&&!e.ctrlKey&&!e.metaKey){e.preventDefault();sendBranch(true);}
    });
    $('branchStop').onclick=async()=>{const b=side;if(b)try{await apiFetch(`/api/threads/${b.thread.id}/stop`,{method:'POST',body:JSON.stringify({turn_id:b.thread.active_turn_id})});}catch(err){showToast(err.message);}};
  }

  // 锁定用户手动点击展开/收起的思考与工具折叠状态，防止流式重绘弹回
  function handleChatStreamClick(e) {
    const view=messageViewForNode(e.target);
    if(e.target.closest('[data-stop-compact]')){if(view!==mainMessageView)return;stopActiveRun().catch(error=>showToast(error.message));return;}
    // 静默残留告警条上的「结束本轮」：防连点禁用按钮并即时反馈，复用既有 stopActiveRun。
    const stopSilence=e.target.closest('[data-stop-silence]');
    if(stopSilence){
      if(view!==mainMessageView||stopSilence.disabled)return;
      stopSilence.disabled=true;
      stopSilence.textContent='正在结束…';
      stopActiveRun().catch(error=>{stopSilence.disabled=false;stopSilence.textContent='结束本轮';showToast(error.message);});
      return;
    }
    const trigger=e.target.closest('[data-open-trace-key]');
    if(trigger){
      const tkey=trigger.dataset?.openTraceKey||trigger.getAttribute?.('data-open-trace-key');
      const card=trigger.closest('[data-msg-idx]'),index=Number(card?.dataset?.msgIdx),msg=view.messages[index];
      if(tkey&&msg&&card){
        e.preventDefault();
        setBoundedMap(view.traceOpenOverrides,tkey,true,300);
        if(/:think(?:_\d+)?$/.test(tkey))maybeAutoTranslateThink(msg,view);
        if((msg.trace_deferred||msg._traceNeedsFullUpgrade)&&view.readTrace){msg._traceReadRequested=true;void view.readTrace(msg,view);}
        const escaped=typeof CSS!=='undefined'&&CSS.escape?CSS.escape(tkey):tkey.replace(/[\\"]/g,'\\$&');
        const det=[...card.querySelectorAll('details.trace-item[data-trace-key]')].find(item=>item.getAttribute('data-trace-key')===tkey)||
          card.querySelector(`details.trace-item[data-trace-key="${escaped}"]`);
        if(!det||!toggleTraceItemDom(det,msg,index,tkey,true,view)){
          const entry=view.cards.get(msg.id);if(entry)entry.sig=null;updateCard(msg,index,null,view);
        }
      }
      return;
    }
    const sumEl = e.target.closest('details.trace-item > summary');
    if (sumEl) {
      const det = sumEl.parentElement;
      const tkey = det && det.getAttribute('data-trace-key');
      if (tkey) {
        e.preventDefault();
        // 原生 details 开关即用户意图；折叠控制器在 toggle 快路径中接管并取消过渡。
        const opening=!det.open;
        setBoundedMap(view.traceOpenOverrides, tkey, opening, 300);
        const index=Number(det.closest('[data-msg-idx]').dataset.msgIdx), msg=view.messages[index];
        // 开启「英文思考自动附中文译文」后，展开思考块即静默触发一次翻译。
        if(opening && /:think(?:_\d+)?$/.test(tkey) && msg) maybeAutoTranslateThink(msg,view);
        if(opening&&msg&&(msg.trace_deferred||msg._traceNeedsFullUpgrade)&&view.readTrace&&/:(think(?:_\d+)?|tools|stages|report|timeline_exec)$/.test(tkey)){
          msg._traceReadRequested=true;void view.readTrace(msg,view);
        }
        // 思考折叠优先原地切换子树；只有缺少真实 DOM 能力时才退回整卡重绘。
        if(toggleTraceItemDom(det,msg,index,tkey,opening,view))return;
        // 手动展开思考时沿用当前四档模式；默认展开的折叠操作也参与翻译条件判断。
        const entry=msg&&view.cards.get(msg.id);if(entry){entry.sig=null;updateCard(msg,index,null,view);}
      }
    }
  }

  // 冷启动只恢复扩展执行器所需的公开字段，白名单清洗避免缓存夹带凭据或脏对象。
  function cleanCachedDiscoveredEngines(raw) {
    if (!Array.isArray(raw)) return Array.isArray(state.discoveredEngines) ? state.discoveredEngines : [];
    const text = (value, max = 500) => typeof value === 'string' ? value.slice(0, max) : '';
    const texts = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, 100).map((item) => item.slice(0, 500)) : [];
    const engines = [];
    for (const row of raw.slice(0, 200)) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const rawId = text(row.engine_id || row.id);
      const id = rawId.replace(/^ext:/, '');
      if (!id) continue;
      const model = (item) => {
        if (typeof item === 'string') return {id: item.slice(0, 500), label: item.slice(0, 500)};
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const modelId = text(item.id || item.model || item.name);
        return modelId ? {id: modelId, label: text(item.label || modelId), efforts: texts(item.efforts), tag: text(item.tag, 100)} : null;
      };
      const models = (Array.isArray(row.models) ? row.models : []).slice(0, 300).map(model).filter(Boolean);
      engines.push({
        engine_id: 'ext:' + id, id, name: text(row.name || id), vendor: text(row.vendor),
        binary: text(row.binary || row.binary_path), protocol: text(row.protocol, 30),
        default_exit: text(row.default_exit, 100), custom: row.custom === true,
        enabled: row.enabled !== false, logged_in: row.logged_in === true,
        auth_detail: text(row.auth_detail, 1000), login_cmd: text(row.login_cmd, 1000),
        version: text(row.version || row.registry_version, 100),
        headless_args: texts(row.headless_args), acp_args: texts(row.acp_args),
        default_model: text(row.default_model), efforts: texts(row.efforts),
        models: models.length ? models : (Array.isArray(row.preset_models) ? row.preset_models.slice(0, 300).map(model).filter(Boolean) : [])
      });
    }
    return engines;
  }

  // 已安装 CLI 的冷启动缓存同样只恢复展示字段，并丢弃未安装、重复或夹带敏感数据的条目。
  function cleanCachedInstalledDiscoveredClis(raw) {
    if (!Array.isArray(raw)) return Array.isArray(state.installedDiscoveredClis) ? state.installedDiscoveredClis : [];
    const text = (value, max = 500) => typeof value === 'string' ? value.slice(0, max) : '';
    const clis = [];
    const seenIds = new Set();
    for (const row of raw.slice(0, 200)) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || row.installed !== true) continue;
      const rawId = text(row.engine_id || row.id);
      const id = rawId.replace(/^ext:/, '');
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const protocol = row.protocol === 'acp' || row.protocol === 'headless' ? row.protocol : '';
      clis.push({
        id, engine_id: 'ext:' + id, name: text(row.name || id), vendor: text(row.vendor),
        installed: true, enabled: row.enabled === true, version: text(row.version, 100),
        protocol, acp: row.acp === true, binary_path: text(row.binary_path),
        default_exit: text(row.default_exit, 100), custom: row.custom === true,
        logged_in: row.logged_in === true, auth_detail: text(row.auth_detail, 1000),
        login_cmd: text(row.login_cmd, 1000)
      });
    }
    return clis;
  }

  // 92/93/94 的初始角标会请求业务接口，必须等启动认证或登录成功确认 unlocked 后补挂。
  // 仅记录成功执行的模块；启动与登录恢复共享守卫，重复触发不会重复 init。
  let unlockedExtensionsInitialized = false;
  const initializedUnlockedExtensions = new Set();
  function initUnlockedExtensions() {
    if (unlockedExtensionsInitialized || state.authInfo?.unlocked !== true || isAuthLocked()) return;
    const extensions = [
      ['TailAIMemoryApprovals', window.TailAIMemoryApprovals],
      ['TailAISpacesWorkspace', window.TailAISpacesWorkspace],
      ['TailAIEventsConnectors', window.TailAIEventsConnectors],
    ];
    // 后置模块尚未完成全局注册时，留给登录成功后的再次调用补初始化。
    if (extensions.some(([, extension]) => typeof extension?.init !== 'function')) return;
    for (const [name, extension] of extensions) {
      if (initializedUnlockedExtensions.has(name)) continue;
      try {
        extension.init();
        initializedUnlockedExtensions.add(name);
      } catch (_) { return; /* 初始化失败由后续认证恢复入口重试 */ }
    }
    unlockedExtensionsInitialized = true;
  }

  // 认证后扩展角标初始化延迟到首帧/空闲时段，避免与首屏渲染争用同一长任务；锁屏恢复入口仍可幂等调用。
  let unlockedExtensionsScheduled = false;
  function scheduleUnlockedExtensions() {
    if (unlockedExtensionsScheduled || unlockedExtensionsInitialized || state.authInfo?.unlocked !== true || isAuthLocked()) return;
    unlockedExtensionsScheduled = true;
    const run = () => { unlockedExtensionsScheduled = false; initUnlockedExtensions(); };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 600 });
    } else {
      Promise.resolve().then(run);
    }
  }
  function scheduleAfterFirstFrame(work) {
    const run = () => { try { work(); } catch (_) {} };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(run, { timeout: 800 });
        } else {
          setTimeout(run, 0);
        }
      });
      return;
    }
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(run, { timeout: 800 });
      return;
    }
    Promise.resolve().then(run);
  }

  // 新页面就绪后消费一次性刷新标记：仅当标记时间戳合法且在 30 秒内生效，
  // 对当前视口真实可见的刷新按钮展示完成态；触发源按钮不可见或没有可见按钮时改用轻提示。
  // 普通浏览器刷新（F5 / location.reload() 未走 reloadWorkbenchApp）没有该标记，不会误触发。
  function consumeReloadDoneFeedback() {
    let raw = null;
    try {
      if (typeof sessionStorage === 'undefined') return;
      raw = sessionStorage.getItem('tailai_reload_done_v1');
      if (!raw) return;
      // 无论标记是否有效都立即删除，确保只消费一次。
      sessionStorage.removeItem('tailai_reload_done_v1');
    } catch (_) { return; }
    let payload = null;
    try { payload = JSON.parse(raw); } catch (_) { return; }
    const ts = Number(payload?.ts);
    const age = Date.now() - ts;
    if (!Number.isFinite(ts) || !Number.isFinite(age) || age < 0 || age > 30000) return;
    const source = ['top', 'side', 'auto'].includes(payload?.source) ? payload.source : 'auto';
    // 以真实布局与视口交集判断按钮是否可见，排除窄屏默认收起在屏幕外的侧栏抽屉按钮。
    const isVisibleInViewport = button => {
      if (!button || button.hidden || button.getAttribute?.('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(button);
      if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = button.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return false;
      const vw = Number(window.innerWidth) || 0;
      const vh = Number(window.innerHeight) || 0;
      return rect.right > 0 && rect.bottom > 0 && rect.left < vw && rect.top < vh;
    };
    const topButton = $('topRefreshBtn');
    const visibleButtons = [topButton].filter(isVisibleInViewport);
    const sourceButton = source === 'top' ? topButton : null;
    if (visibleButtons.length) {
      for (const button of visibleButtons) setOperationResult(button, '已刷新 ✓', true, 1400);
      // 触发源按钮不在可见列表（如侧栏重载后默认收起、顶栏按钮被收进「更多」菜单）时补一条轻提示。
      if (source !== 'auto' && !visibleButtons.includes(sourceButton)) {
        if (typeof showToast === 'function') showToast('已刷新 ✓', 1500);
      }
      return;
    }
    if (typeof showToast === 'function') showToast('已刷新 ✓', 1500);
  }

  let pendingStartupCompletion = null;
  async function init() {
    void ensureMarkdownEngine();
    injectIcons();
    // 头部脚本已恢复首帧主题；这里复用同一派生函数对齐状态，再由 applyTheme 统一刷新元信息与原生壳。
    applyThemePreset(document.documentElement.dataset.themePreset || state.uiPrefs.theme_preset, {persist: false, present: false});
    applyAccentColor(state.uiPrefs.accent_color, {persist: false, present: false});
    applyTheme(document.documentElement.getAttribute('data-theme') || 'light');
    applyChatWidth(document.documentElement.getAttribute('data-chat-width') || localStorage.getItem('tailai_chat_width') || 'full');
    bindEvents();
    bindBranch();
    if (typeof initShellOverlayStateObserver === 'function') initShellOverlayStateObserver();
    let enhancementsScheduled = false;
    const initEnhancements = () => {
      if (enhancementsScheduled) return;
      enhancementsScheduled = true;
      scheduleAfterFirstFrame(() => {
        if (typeof initMotionCraft === 'function') initMotionCraft();
        if (typeof initUxEnhancements === 'function') initUxEnhancements();
      });
    };
    const openThreadHash = () => {
      if (document.documentElement.getAttribute('data-auth-locked') === '1') return;
      let id = /^#thread=([0-9a-f]{12})$/i.exec(location.hash)?.[1];
      if (!id) id = new URLSearchParams(location.search).get('thread') || '';
      if (!/^[0-9a-f]{12}$/i.test(id)) return;
      // 70_pty_bootstrap 可能已打开 hash 深链；统一入口按当前会话去重。
      if (String(state.activeThreadId || '') === id && !state.activePcSessionId) return;
      // 历史检索关闭时仍允许通知深链按会话 ID 直接打开。
      const opening = state.threadHistoryEnabled ? jumpHistory(id) : openInboxThread(id);
      Promise.resolve(opening).catch(err => showToast(err?.message || '打开会话失败')).finally(() => window.TailMotion?.syncSliders?.(true));
    };
    const completeStartup = () => {
      openThreadHash();
      if (!$('sheetOverlay').hidden && ['general', 'channels'].includes($('settingsPane')?.dataset.tab)) openSettingsSheet($('settingsPane').dataset.tab);
      initEnhancements();
      restoreReloadDraft();
      consumeReloadDoneFeedback();
      // 首屏初始化完成后延迟空闲预热用量快照，避免首次点开弹窗干等网络。
      if (typeof scheduleUsagePrewarm === 'function') scheduleUsagePrewarm();
      // Hub 服务端新版本提醒：进入工作台后延迟 4 秒静默检查，不阻塞首屏。
      if (typeof startHubUpdateMonitor === 'function') startHubUpdateMonitor();
    };
    window.addEventListener('hashchange', openThreadHash);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener?.('message',event=>{
        if (document.documentElement.getAttribute('data-auth-locked') === '1') return;
        const msg=event.data;
        // Service Worker 询问用户是否正聚焦查看目标会话：通过 MessagePort 立即回复实时状态。
        if(msg?.type==='TAILAI_QUERY_VIEWING'){
          const viewing=typeof isViewingNotificationTarget==='function'?isViewingNotificationTarget(msg.scope,msg.id):false;
          try{event.ports?.[0]?.postMessage?.({viewing});}catch(_){}
          return;
        }
        if(msg?.type==='tailai_open_task'&&['cloud','pc'].includes(msg.scope)&&typeof msg.id==='string'&&msg.id)Promise.resolve(openTaskTarget(msg.scope,msg.id)).finally(() => window.TailMotion?.syncSliders?.(true));
        // Service Worker 已发出系统通知时回传页面，登记互斥状态并关闭同目标网页卡片。
        if(msg?.type==='tailai_system_notified'&&['cloud','pc'].includes(msg.scope)&&typeof msg.id==='string'&&msg.id&&typeof noteSystemNotified==='function')noteSystemNotified(msg.scope,msg.id);
      });
      navigator.serviceWorker.register('/sw.js').then(reg => {
        installSafeWebUpdater(reg);
      }).catch(() => {});
    }

    // 必须先确认登录状态，再读取会话、工作区与草稿缓存。
    let authStatus = null;
    try {
      authStatus = await waitForStartupAuthStatus();
    } catch (_) {
      openLockScreen('暂时无法确认登录状态，请稍后重试', null, true);
      pendingStartupCompletion = completeStartup;
      initEnhancements();
      return;
    }
    if (!authStatus || authStatus.unlocked !== true) {
      openLockScreen(undefined, authStatus);
      pendingStartupCompletion = completeStartup;
      initEnhancements();
      return;
    }
    setAuthLockedAttribute(false);
    scheduleUnlockedExtensions();
    const lockOverlay = $('lockOverlay');
    if (lockOverlay) { lockOverlay.hidden = true; lockOverlay.setAttribute('aria-hidden', 'true'); }
    if (typeof initNativeClientBridge === 'function') void initNativeClientBridge();

    try {
      const cached=JSON.parse(localStorage.getItem('tailai:shell:v17')||'null');
      if(cached && typeof cached==='object'){
        const snapshotKeys=['engines','threads','workspaces','exits'];
        if(snapshotKeys.every(key=>Array.isArray(cached[key])))for(const key of snapshotKeys)state[key]=cached[key];
        if(Array.isArray(cached.discoveredEngines))state.discoveredEngines=cleanCachedDiscoveredEngines(cached.discoveredEngines);
        if(Array.isArray(cached.installedDiscoveredClis))state.installedDiscoveredClis=cleanCachedInstalledDiscoveredClis(cached.installedDiscoveredClis);
        if(snapshotKeys.every(key=>Array.isArray(cached[key]))){applyLastUsedModelPrefs(false);state.workspaceDir=state.uiPrefs.last_workspace_dir||cached.workspaces[0]?.path||'';syncControlsUI();if(typeof scheduleCachedThreadsRender==='function')scheduleCachedThreadsRender();else renderThreads();}
      }
    }catch(_){}
    restoreDraft('new');
    document.addEventListener('compositionstart', () => { window.__tailaiComposerComposing = true; }, true);
    document.addEventListener('compositionend', () => { window.__tailaiComposerComposing = false; }, true);
    installSafeWebUpdater();
    // 草稿恢复后补挂暂存控件，保证暂存按钮与草稿栈徽标立即可用（幂等）。
    window.TailAIComposerHooks?.syncComposerStashControls?.();
    try {
      await loadBootstrap();
    } catch (err) {
      if (err?.authLocked || err?.status === 401 || err?.message === '需要登录验证' || err?.message === '需要口令解锁') {
        openLockScreen();
        pendingStartupCompletion = completeStartup;
        initEnhancements();
        return;
      }
      console.error(err);
    }
    completeStartup();
  }

  // /ws/events 的 socket 与 onmessage 位于 10_shell_threads.js（本单白名单外，禁止改动）。
  // 该 socket 解析 JSON 后统一调用 applyThreadEvent，此处包一层同名处理器，
  // 把已解析的全局事件原样透传给多对话并排看板，达到「收到消息后转发」的等价效果。
  const applyThreadEventBeforeMultiChat = applyThreadEvent;
  applyThreadEvent = function (msg) {
    if (typeof isAuthLocked === 'function' && isAuthLocked()) return;
    applyThreadEventBeforeMultiChat(msg);
    window.MultiChatBoard?.handleWsEvent?.(msg);
    // 并行隔离融合状态更新：全局事件同样同步卡片、缓存与已打开的详情抽屉。
    if (msg && msg.type === 'subagent_merge_updated') {
      try { handleSubagentMergeUpdated(msg); } catch (_) {}
    }
    // 主对话并发隔离状态与项目级策略更新：全局事件同样透传到实时会话处理器。
    if (msg && msg.type === 'turn_isolation_active') {
      try { handleTurnIsolationActive(msg); } catch (_) {}
    }
    if (msg && msg.type === 'workspace_merge_policy_updated') {
      try { handleWorkspaceMergePolicyUpdated(msg); } catch (_) {}
    }
    // 等待接力转发：relay_updated 由基础 applyThreadEvent 忽略，必须先在此把最新接力规则
    // 合并进 state.threads 与当前活跃会话（waiting/blocked 合并摘要，triggered/failed 等终态移除），
    // 再刷新侧栏与等待横条，避免只空跑 renderThreads 渲染旧数据。
    if (msg && msg.type === 'relay_updated') {
      try {
        const relayList = Array.isArray(msg.relays) ? msg.relays
          : (msg.relay ? [msg.relay] : (msg.detail && msg.detail.relay ? [msg.detail.relay] : []));
        for (const relayData of relayList) {
          if (!relayData || typeof relayData !== 'object') continue;
          const rid = String(relayData.target_thread_id ?? relayData.thread_id
            ?? relayData.target_thread?.id ?? '');
          if (!rid) continue;
          const relayId=relayData.relay_id || relayData.id || '';
          const status = String(relayData.status || '');
          if (status && !['waiting', 'blocked'].includes(status)) {
            // 终态统一清掉侧栏行与活动会话的等待数据源，兼容模块尚未挂载的情况。
            if (typeof window.TailAIWaitRelay?.applySavedRelayToState === 'function') {
              window.TailAIWaitRelay.applySavedRelayToState(state, null, null, rid);
            }
            for (const row of [state.threads.find(item => String(item.id) === rid),
              state.activeThread && String(state.activeThread.id) === rid ? state.activeThread : null]) {
              if (!row) continue;
              if (row.waiting_relay && (!relayId || !row.waiting_relay.relay_id
                || String(row.waiting_relay.relay_id) === String(relayId))) {
                row.waiting_relay = null;
              }
            }
          } else {
            const build=window.TailAIWaitRelay?.buildWaitingRelaySummary;
            for (const row of [state.threads.find(item => String(item.id) === rid),
              state.activeThread && String(state.activeThread.id) === rid ? state.activeThread : null]) {
              if (!row) continue;
              const prev=row.waiting_relay || {};
              // 进度事件可能只带局部字段：未下发的上游清单、标题与指令预览继续沿用旧值。
              const merged=Object.assign({},prev,relayData,{
                relay_id:relayData.relay_id || relayData.id || prev.relay_id || '',
              });
              row.waiting_relay=typeof build==='function' ? build(merged,state.threads) : merged;
            }
          }
        }
      } catch (_) { /* 合并失败不影响事件转发 */ }
      try { renderThreads(); syncControlsUI(); } catch (_) { /* 刷新失败由后续事件兜底 */ }
    }
    // relay_updated / thread_state 交给 91 的 handleGlobalEvent 轻刷新；会话事件若命中接力上游，
    // 立即重绘横条与侧栏，避免陈旧完成状态在下一拍才刷新。
    try {
      const upstreamIds=(msg?.type==='events_snapshot' && !msg.unchanged)
        ? (msg.threads || (msg.thread ? [msg.thread] : []))
        : (msg?.type==='thread_state' && msg.thread ? [msg.thread] : []);
      const upstreamKeys=new Set(upstreamIds.filter(Boolean).map(item=>String(item.id)));
      const waiting=state.activeThread?.waiting_relay;
      const relayTouched=Boolean(waiting && (waiting.watch_thread_ids || []).some(id=>upstreamKeys.has(String(id))));
      if (relayTouched) { renderThreads(); syncControlsUI(); }
      if (msg && (msg.type === 'relay_updated' || msg.type === 'thread_state' || relayTouched)) {
        window.TailAIWaitRelay?.handleGlobalEvent?.(msg, {
          refreshThreads: () => renderThreads(),
          refreshBanner: () => syncControlsUI(),
          onRefresh: () => { renderThreads(); syncControlsUI(); },
          onThreadState: () => { renderThreads(); syncControlsUI(); },
        });
      }
    } catch (_) { /* 转发失败不影响原事件处理 */ }
    // 92/93/94 三模块转发：与等待接力共用同一 try/catch 包装器，转发失败不影响主事件链路。
    try {
      if (msg) {
        const t = msg.type;
        if (t === 'action_approval_update' || t === 'memory_update') {
          window.TailAIMemoryApprovals?.handleWsEvent?.(msg);
        }
        if (t === 'space_card_update' || t === 'action_approval_update' || t === 'event_trigger_update') {
          window.TailAISpacesWorkspace?.handleWsEvent?.(msg);
        }
        if (t === 'event_trigger_update') {
          window.TailAIEventsConnectors?.handleWsEvent?.(msg);
        }
      }
    } catch (_) { /* 转发失败不影响原事件处理 */ }
  };

  void '20261222-jp-static-cache-bust';
  init();
