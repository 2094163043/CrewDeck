  // 原生终端、登录、启动数据与交互辅助。
  // 旧后端/旧快照没有协作字段时保持安全空值。
  if (state.builtinAgent === undefined) state.builtinAgent = null;
  if (!Array.isArray(state.discoveredEngines)) state.discoveredEngines = [];
  // 图片灯箱：记录同组图片、当前索引、原始文件路径与递增令牌（防止切图竞态）。
  const lightBoxState = { items: [], index: 0, origPath: '', seq: 0 };
  // 按当前缩放状态同步灯箱按钮文案。
  function updateLightboxZoomBtn(){
    const overlay=$('imageOverlay'),btn=$('imgLbZoom');
    if(!btn)return;
    btn.textContent=overlay&&overlay.classList.contains('is-zoomed')?'适应窗口':'1:1 放大';
  }
  // 组装灯箱信息栏：序号、原始路径、自然分辨率与可选状态文案。
  function setLightboxInfo(item,extra){
    const info=$('imgLbInfo');
    if(!info||!item)return;
    const full=$('fullImage');
    const parts=[`${lightBoxState.index+1} / ${lightBoxState.items.length}`];
    if(item.origPath)parts.push(item.origPath);
    const w=full?.naturalWidth||0,h=full?.naturalHeight||0;
    if(w&&h){
      const tag=item.mode==='orig'?' 原图':(item.mode==='hd'?' 高清':'');
      parts.push(`${w} × ${h}${tag}`);
    }
    if(extra)parts.push(extra);
    info.textContent=parts.join(' · ');
  }
  // 渲染灯箱中的指定图片：缩略图秒开，再后台无缝升级高清，原图按需加载。
  function renderLightboxItem(index){
    const full=$('fullImage'),items=lightBoxState.items;
    if(!full||!items.length)return;
    const safeIndex=Math.max(0,Math.min(index,items.length-1));
    lightBoxState.index=safeIndex;
    const item=items[safeIndex];
    lightBoxState.origPath=item.origPath||'';
    // 每次切图递增令牌，旧的在途回调据此自动失效。
    const token=++lightBoxState.seq;
    const overlay=$('imageOverlay');
    if(overlay)overlay.classList.remove('is-zoomed');
    updateLightboxZoomBtn();
    // 0ms 秒开：原图态直接走无损原图，高清态走高清，默认先展示已缓存的缩略图。
    full.src=item.mode==='orig'?item.fullSrc:(item.mode==='hd'&&item.hdSrc?item.hdSrc:item.thumbSrc);
    full.alt=item.label||'图片预览';
    const title=$('imgLbTitle');
    if(title)title.textContent=item.label||'图片预览';
    let extraText='';
    const refresh=(next)=>{if(next!==undefined)extraText=next;setLightboxInfo(item,extraText);};
    refresh('');
    const copy=$('imgLbCopy');
    if(copy)copy.hidden=!item.origPath;
    const open=$('imgLbOpen');
    if(open){
      // 新窗口始终指向无损原图。
      open.href=item.fullSrc;
      if(/^data:/i.test(item.fullSrc))open.setAttribute('download',item.label||'image');
      else open.removeAttribute('download');
    }
    const prev=$('imgLbPrev'),next=$('imgLbNext');
    if(prev)prev.hidden=items.length<2;
    if(next)next.hidden=items.length<2;
    // 同步「加载原图」按钮的可见与状态。
    const origBtn=$('imgLbOrig');
    if(origBtn){
      if(item.fullSrc===item.thumbSrc){
        // 没有独立原图地址（SVG/GIF/外链等），本图已是原图。
        origBtn.hidden=true;
      }else if(item.mode==='orig'){
        origBtn.hidden=false;
        origBtn.disabled=true;
        origBtn.textContent='已载原图';
        origBtn.classList.add('is-orig-loaded');
      }else{
        origBtn.hidden=false;
        origBtn.disabled=false;
        origBtn.textContent='加载原图';
        origBtn.classList.remove('is-orig-loaded');
      }
    }
    // 加载完成后刷新自然分辨率；切图后只接受当前令牌的结果。
    full.onload=()=>{
      if(lightBoxState.seq!==token)return;
      if(lightBoxState.items[lightBoxState.index]!==item)return;
      refresh();
    };
    // 缩略图态：后台预加载高清图，成功后无缝替换。
    if(item.mode==='thumb'&&item.hdSrc&&item.hdSrc!==item.thumbSrc){
      refresh('高清加载中…');
      const preload=new Image();
      preload.onload=()=>{
        if(lightBoxState.seq!==token)return;
        if(lightBoxState.items[lightBoxState.index]!==item)return;
        if(item.mode==='orig')return;
        item.mode='hd';
        full.src=item.hdSrc;
        refresh('');
      };
      preload.onerror=()=>{
        if(lightBoxState.seq!==token)return;
        if(lightBoxState.items[lightBoxState.index]!==item)return;
        // 高清失败时静默回落，保留缩略图可读。
        refresh('');
      };
      preload.src=item.hdSrc;
    }
  }
  // 按需加载无损原图，成功后在灯箱内无缝替换当前图片。
  function loadLightboxOriginal(){
    const item=lightBoxState.items[lightBoxState.index];
    if(!item||!item.fullSrc||item.mode==='orig')return;
    const full=$('fullImage'),origBtn=$('imgLbOrig');
    const token=++lightBoxState.seq;
    if(origBtn){origBtn.disabled=true;origBtn.textContent='加载原图中…';}
    setLightboxInfo(item,'原图加载中…');
    const preload=new Image();
    preload.onload=()=>{
      if(lightBoxState.seq!==token)return;
      if(lightBoxState.items[lightBoxState.index]!==item)return;
      item.mode='orig';
      if(full)full.src=item.fullSrc;
      // 重新绑定加载回调，刷新为原图分辨率。
      if(full)full.onload=()=>{
        if(lightBoxState.seq!==token)return;
        if(lightBoxState.items[lightBoxState.index]!==item)return;
        setLightboxInfo(item,'');
      };
      if(origBtn){
        origBtn.hidden=false;
        origBtn.disabled=true;
        origBtn.textContent='已载原图';
        origBtn.classList.add('is-orig-loaded');
      }
      setLightboxInfo(item,'');
    };
    preload.onerror=()=>{
      if(lightBoxState.seq!==token)return;
      if(lightBoxState.items[lightBoxState.index]!==item)return;
      if(origBtn){
        origBtn.hidden=false;
        origBtn.disabled=false;
        origBtn.textContent='加载原图';
        origBtn.classList.remove('is-orig-loaded');
      }
      setLightboxInfo(item,'');
      showToast('原图加载失败，请重试');
    };
    preload.src=item.fullSrc;
  }
  // 打开灯箱：从当前消息容器收集同组图片，支持循环浏览。
  function openImagePreview(triggerOrImg){
    let trigger=triggerOrImg;
    if(!trigger)return;
    if(trigger.tagName==='IMG')trigger=trigger.closest('[data-preview]')||trigger;
    const img=trigger.tagName==='IMG'?trigger:trigger.querySelector?.('img');
    const card=trigger.closest?.('.md-img-card');
    if(card?.classList.contains('is-broken')||trigger.dataset?.broken==='1'||img?.dataset?.broken==='1')return;
    const scope=trigger.closest?.('.turn-assistant, .turn-user, .branch-prose, .run-section, .preview-md')||document;
    const nodes=[...scope.querySelectorAll('[data-preview] img')].filter(el=>el.dataset.broken!=='1'&&!el.closest('.md-img-card.is-broken'));
    if(!nodes.length)return;
    lightBoxState.items=nodes.map(el=>{
      const wrap=el.closest('[data-preview]');
      const thumbSrc=el.currentSrc||el.src;
      const hdSrc=wrap?.dataset.hdSrc||'';
      const fullSrc=wrap?.dataset.fullSrc||thumbSrc;
      return {
        thumbSrc,
        hdSrc,
        fullSrc,
        label:(el.alt||wrap?.dataset.imgLabel||'图片').trim(),
        origPath:wrap?.dataset.imgOrig||'',
        // 存在独立原图地址时从缩略图态起步，否则视为已是原图。
        mode:(wrap?.dataset.fullSrc&&wrap.dataset.fullSrc!==thumbSrc)?'thumb':'orig',
      };
    });
    const current=img?nodes.indexOf(img):-1;
    lightBoxState.index=current<0?0:current;
    lightBoxState.origPath=lightBoxState.items[lightBoxState.index].origPath||'';
    renderLightboxItem(lightBoxState.index);
    const overlay=$('imageOverlay');
    if(overlay){overlay.hidden=false;overlay.focus?.();}
  }
  // 关闭灯箱并复位缩放、浏览与「加载原图」按钮状态。
  function closeImagePreview(){
    const overlay=$('imageOverlay');
    if(!overlay)return;
    overlay.hidden=true;
    overlay.classList.remove('is-zoomed');
    updateLightboxZoomBtn();
    // 递增令牌，取消尚未返回的预加载回调。
    ++lightBoxState.seq;
    const prev=$('imgLbPrev'),next=$('imgLbNext');
    if(prev)prev.hidden=true;
    if(next)next.hidden=true;
    // 复位详情区，避免随后由 Mermaid 等旧入口复用灯箱时残留上一张图片的信息。
    const title=$('imgLbTitle'),info=$('imgLbInfo'),copy=$('imgLbCopy'),open=$('imgLbOpen');
    if(title)title.textContent='图片预览';
    if(info)info.textContent='';
    if(copy)copy.hidden=true;
    if(open)open.removeAttribute('href');
    const origBtn=$('imgLbOrig');
    if(origBtn){
      origBtn.hidden=true;
      origBtn.disabled=false;
      origBtn.textContent='加载原图';
      origBtn.classList.remove('is-orig-loaded');
    }
    lightBoxState.items=[];
    lightBoxState.index=0;
    lightBoxState.origPath='';
  }
  // 图片加载失败时切换为友好占位，保留下方复制路径按钮。
  // 在同一消息范围内为图片引用胶囊查找已渲染的图片卡片：依次按槽位、原始路径、引用源匹配。
  function findCardForImgRef(scope, imgRef){
    if(!imgRef)return null;
    const cards=scope.querySelectorAll?.('.md-img-card')||[];
    const slot=imgRef.dataset?.imgSlot;
    if(slot){
      const slotted=scope.querySelectorAll?.('.md-img-card[data-img-card-slot]')||[];
      const matched=[...slotted].find(item=>item.dataset?.imgCardSlot===slot);
      if(matched)return matched;
    }
    const orig=imgRef.dataset?.imgOrig;
    if(orig){
      const matched=[...cards].find(item=>item.querySelector?.('.md-img-wrap')?.dataset?.imgOrig===orig);
      if(matched)return matched;
    }
    const refSrc=imgRef.dataset?.imgRefSrc;
    if(refSrc){
      const matched=[...cards].find(item=>{
        const wrap=item.querySelector?.('.md-img-wrap');
        return wrap?.dataset?.fullSrc===refSrc||item.querySelector?.('img')?.getAttribute('src')===refSrc;
      });
      if(matched)return matched;
    }
    return null;
  }
  function markBrokenMdImage(img){
    if(!img||img.dataset.broken==='1')return;
    const rawSrc=img.getAttribute('src')||'';
    if(rawSrc.startsWith('/api/')&&img.dataset.retried!=='1'){
      img.dataset.retried='1';
      // 刚落盘或刚切槽的图片先退避重试一次，期间保留卡片原状。
      setTimeout(()=>{
        if(img.dataset.broken==='1'||(img.complete&&img.naturalWidth>0))return;
        if(img.isConnected===false&&typeof window.HTMLElement==='function')return;
        const sep=rawSrc.includes('?')?'&':'?';
        img.setAttribute('src',rawSrc.replace(/([?&])_retry=\d+(&|$)/,'$1').replace(/[?&]$/,'')+sep+'_retry=1');
      },650);
      return;
    }
    img.dataset.broken='1';
    img.hidden=true;
    img.style.display='none';
    const card=img.closest('.md-img-card');
    if(card)card.classList.add('is-broken');
    // 行内引用与独立卡片共用槽位，破损状态同步到同一消息内的引用芯片。
    const scope=img.closest('.turn-assistant, .turn-user, .branch-prose, .run-section, .preview-md, .mcb-md')||document;
    if(card?.dataset?.imgCardSlot){
      const slot=card.dataset.imgCardSlot;
      const refs=scope.querySelectorAll?.('[data-img-slot]')||[];
      for(const ref of refs)if(ref.dataset?.imgSlot===slot)ref.classList.add('is-broken');
    }
    const wrap=img.closest('.md-img-wrap');
    // 无槽位的引用胶囊按原始路径或引用源匹配，同样标记破损。
    if(scope.querySelectorAll){
      const orig=wrap?.dataset?.imgOrig;
      const fullSrc=wrap?.dataset?.fullSrc||rawSrc;
      const refs=scope.querySelectorAll('.md-img-inline-ref')||[];
      for(const ref of refs){
        if((orig&&ref.dataset?.imgOrig===orig)||(fullSrc&&ref.dataset?.imgRefSrc===fullSrc))ref.classList.add('is-broken');
      }
    }
    const host=wrap||card;
    if(host){
      host.dataset.broken='1';
      host.setAttribute('aria-disabled','true');
    }
    if(host&&!host.querySelector('.md-img-broken-tip')){
      const tip=document.createElement('span');
      tip.className='md-img-broken-tip';
      tip.innerHTML='<span aria-hidden="true">🖼</span><span>图片文件已不存在或无法读取</span>';
      host.append(tip);
    }
  }
  function refitPty() {
    if (!$('ptyOverlay').hidden && state.fitAddon && state.xterm) {
      try {
        const size=window.innerWidth<768?12.5:13.5;
        if(state.xterm.options.fontSize!==size)state.xterm.options.fontSize=size;
        state.fitAddon.fit();
        if (state.ptyWs && state.ptyWs.readyState === WebSocket.OPEN) {
          state.ptyWs.send(JSON.stringify({ type: 'resize', cols: state.xterm.cols, rows: state.xterm.rows }));
        }
      } catch (_) {}
    }
  }

  let ptyCopyUrlTimer;
  async function copyPtyAuthUrl() {
    const button = $('ptyCopyUrlBtn');
    const url = button.dataset.url || $('ptyOpenUrlBtn').getAttribute('href');
    if (!url || url === '#') return;
    if (!await copyTextSafe(url)) {
      showToast('复制失败，请右键「打开官方授权页」复制链接');
      return;
    }
    clearTimeout(ptyCopyUrlTimer);
    button.textContent = '已复制';
    ptyCopyUrlTimer = setTimeout(() => { button.textContent = '复制链接'; }, 1400);
  }

  async function openPtyDrawer(initCmd = '', exitOverride = '', delayedSlash = '', engine = '', account = '') {
    closeSheet();
    toggleMobileSidebar(false);
    if(engine && !account)account=!$('ptyOverlay').hidden && state.ptyAccountEngine===engine ? state.ptyAccountId : engineGroup(engine).active;
    state.ptyAccountEngine=engine;state.ptyAccountId=account;
    state.ptyNeedsRefresh=Boolean(engine || /\b(login|auth|doctor|kdocs-cli)\b/i.test(initCmd || ''));
    const title=$('ptyOverlay').querySelector('.pty-heading');
    if(title)title.textContent=engine?[cleanEngineTitle(engine),accountName(engine,account)].filter(Boolean).join(' · '):'原生终端';
    const cwdChip = $('ptyCwdChip');
    if (cwdChip) {
      const rawDir = String(state.workspaceDir || '').replace(/\/+$/, '');
      const shortDir = rawDir ? (rawDir.split('/').pop() || rawDir) : '';
      cwdChip.hidden = !shortDir;
      cwdChip.textContent = shortDir ? `~/${shortDir}` : '';
      cwdChip.title = rawDir ? `工作目录：${rawDir}` : '';
    }
    const conn = $('ptyConnState');
    if (conn) {
      conn.textContent = '连接中…';
      conn.classList?.remove?.('is-online', 'is-offline');
    }
    const loginMenu = $('ptyLoginMenu');
    if (loginMenu) loginMenu.hidden = true;
    $('ptyLoginMenuBtn')?.setAttribute?.('aria-expanded', 'false');
    $('ptyOverlay').hidden = false;
    $('ptyAuthBar').hidden = true;
    $('ptyAuthCodeBox').hidden = true;
    $('ptyCopyCodeBtn').hidden = true;
    $('ptyOpenUrlBtn').hidden = true;
    $('ptyOpenUrlBtn').href = '#';
    const copyUrlBtn = $('ptyCopyUrlBtn');
    if (copyUrlBtn) {
      clearTimeout(ptyCopyUrlTimer);
      copyUrlBtn.hidden = true;
      copyUrlBtn.dataset.url = '';
      copyUrlBtn.textContent = '复制链接';
    }
    if ($('ptyAuthPasteForm')) $('ptyAuthPasteForm').hidden = true;

    if (exitOverride && exitOverride !== 'auto') {
      state.ptyExitId = exitOverride;
      syncControlsUI();
    }

    const finish = requestFeedback(true);
    try {await loadTerminalAssets();}catch(err){showToast(err.message);return;}finally{finish();}
    if($('ptyOverlay').hidden)return;
    if (!state.xterm && window.Terminal) {
      const term = new window.Terminal({
        cursorBlink: true,
        fontSize: window.innerWidth < 768 ? 12.5 : 13.5,
        fontFamily: 'JBMonoVar, ui-monospace, Menlo, Consolas, monospace',
        theme: { background: '#0d1017', foreground: '#e2e8f0', cursor: '#818cf8' }
      });
      const fit = window.FitAddon ? new window.FitAddon.FitAddon() : null;
      if (fit) term.loadAddon(fit);
      term.open($('xtermMount'));
      if (fit) { try { fit.fit(); } catch (_) {} }
      term.onData((data) => {
        if (state.ptyWs && state.ptyWs.readyState === WebSocket.OPEN) {
          state.ptyWs.send(JSON.stringify({ type: 'input', data }));
        }
      });
      state.xterm = term;
      state.fitAddon = fit;
    } else if (state.xterm) {
      state.xterm.clear();
    }

    if (state.ptyWs) {
      try { state.ptyWs.close(); } catch (_) {}
      state.ptyWs = null;
    }

    const cols = state.xterm ? state.xterm.cols : 100;
    const rows = state.xterm ? state.xterm.rows : 28;
    const qs = new URLSearchParams({
      cols: String(cols),
      rows: String(rows),
      cwd: state.workspaceDir || '',
      exit_id: state.ptyExitId || defaultDirectExitId(),
      ...(engine?{engine,account:account||engineGroup(engine).active||'default'}:{}),
      cmd: initCmd || ''
    });
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/pty?${qs.toString()}`);
    state.ptyWs = ws;

    ws.onopen = () => {
      const c = $('ptyConnState');
      if (c && state.ptyWs === ws) {
        c.textContent = '已就绪';
        c.classList?.remove?.('is-offline');
        c.classList?.add?.('is-online');
      }
      if (delayedSlash) {
        setTimeout(() => {
          if (state.ptyWs === ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'input', data: delayedSlash + '\r' }));
          }
        }, 1600);
      }
    };

    ws.onclose = () => {
      const c = $('ptyConnState');
      if (c && state.ptyWs === ws) {
        c.textContent = '已断开';
        c.classList?.remove?.('is-online');
        c.classList?.add?.('is-offline');
      }
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === 'output' && state.xterm) {
        state.xterm.write(msg.data);
      } else if (msg.type === 'auth_helper') {
        state.ptyNeedsRefresh = true;
        $('ptyAuthBar').hidden = false;
        if (msg.code) {
          $('ptyAuthCodeBox').hidden = false;
          $('ptyAuthCode').textContent = msg.code;
          $('ptyCopyCodeBtn').hidden = false;
          $('ptyCopyCodeBtn').dataset.code = msg.code;
        }
        if (msg.url) {
          $('ptyOpenUrlBtn').hidden = false;
          $('ptyOpenUrlBtn').href = msg.url;
          if (copyUrlBtn) {
            copyUrlBtn.dataset.url = msg.url;
            copyUrlBtn.hidden = false;
          }
          if ($('ptyAuthPasteForm') && !msg.code) {
            $('ptyAuthPasteForm').hidden = false;
          }
        }
        setTimeout(refitPty, 60);
      }
    };

    setTimeout(() => {
      refitPty();
      if (state.xterm && !isTouchLayout()) state.xterm.focus();
    }, 120);
  }

  async function closePtyDrawer() {
    const accountEngine=state.returnAccountPanel;state.returnAccountPanel='';
    const shouldRefresh = Boolean(state.ptyNeedsRefresh || accountEngine);
    state.ptyNeedsRefresh = false;
    $('ptyOverlay').hidden = true;
    if(accountEngine)accountPanel(accountEngine,engineGroup(accountEngine));
    if (state.ptyWs) {
      try { state.ptyWs.close(); } catch (_) {}
      state.ptyWs = null;
    }
    if (!shouldRefresh) return;
    clearUsageSnapshot();
    const res = await apiFetch('/api/engines/refresh', { method: 'POST', silent: true }).catch(() => null);
    syncDefaultAccountMeta(res?.default_account_meta);
    if (res && res.engines) {
      if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
      state.gatewayBindings = res.gateway_bindings || {};
      if (res.gateway_model_efforts) state.gatewayModelEfforts = res.gateway_model_efforts;
      if (res.custom_providers) state.customProviders = res.custom_providers;
      if (res.glm_config) state.glmConfig = res.glm_config;
      if (res.kimi_config) state.kimiConfig = res.kimi_config;
      if (res.muse_config) state.museConfig = res.muse_config;
      replaceEngines(res.engines);
      syncControlsUI();
      if(accountEngine)refreshAuthAccounts(accountEngine);
    }
  }

  function triggerAuthForEngine(eid) {
    if (eid === 'glm') {
      openGlmKeySheet();
      return;
    }
    if (eid === 'kimi') {
      openKimiKeySheet();
      return;
    }
    if (String(eid).startsWith('custom_')) {
      loadCustomDraftFromId(eid);
      refreshCustomPane();
      openCustomManagerSheet();
      return;
    }
    loginEngineInPty(eid);
  }

  // 按配置动态渲染引擎登录菜单：保留内置按钮，仅在配置了 custom_pty_logins 时追加自定义项。
  function renderPtyLoginMenu() {
    // 无 DOM 的 Node vm 沙箱（如 wave2_frontend.cjs）在 loadBootstrap() 中调用本函数时直接跳过。
    if (typeof document === 'undefined') return;
    const grid = $('ptyLoginGrid');
    if (!grid) return;
    grid.querySelectorAll('[data-pty-custom-login]').forEach(node => node.remove());
    const items = Array.isArray(state.workbenchCustomization?.custom_pty_logins)
      ? state.workbenchCustomization.custom_pty_logins : [];
    for (const item of items) {
      if (!item || typeof item.id !== 'string' || !item.id || typeof item.cmd !== 'string' || !item.cmd.trim()) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pty-menu-item';
      button.setAttribute('role', 'menuitem');
      button.setAttribute('data-pty-login', 'custom:' + item.id);
      button.setAttribute('data-pty-custom-login', item.id);
      button.textContent = String(item.label || item.id).slice(0, 32);
      button.title = '自定义登录：' + item.cmd;
      button.addEventListener('click', () => {
        const menu = $('ptyLoginMenu');
        if (menu) menu.hidden = true;
        $('ptyLoginMenuBtn')?.setAttribute('aria-expanded', 'false');
        loginEngineInPty('custom:' + item.id);
      });
      grid.appendChild(button);
    }
  }

  function loginEngineInPty(eid, account) {
    if (eid === 'factory-status') {
      openNativeTuiUsageInPty('droid');
      return;
    }
    // 自定义登录项：从 workbenchCustomization.custom_pty_logins 取 cmd 与出口后直接打开 PTY。
    if (String(eid).startsWith('custom:')) {
      const id = String(eid).slice('custom:'.length);
      const items = Array.isArray(state.workbenchCustomization?.custom_pty_logins)
        ? state.workbenchCustomization.custom_pty_logins : [];
      const item = items.find(row => row && row.id === id);
      if (!item || typeof item.cmd !== 'string' || !item.cmd.trim()) {
        showToast('自定义登录项已失效，请在设置中重新配置');
        return;
      }
      openPtyDrawer(item.cmd, item.exit_id || defaultDirectExitId());
      return;
    }
    if (eid === 'glm') {
      openGlmKeySheet();
      return;
    }
    const spec = getEngineSpec(eid);
    openPtyDrawer(spec.login_cmd || eid, spec.default_exit || defaultDirectExitId(), '', eid, account);
  }

  function openNativeTuiUsageInPty(eid) {
    const spec = getEngineSpec(eid);
    const exitId = spec.default_exit || defaultDirectExitId();
    if (eid === 'droid') {
      const cmd = state.engines.find((engine) => engine.id === 'droid')?.login_cmd || '"$HOME/.local/bin/droid"';
      openPtyDrawer(`timeout 15 ${cmd} doctor --checks auth --timeout 5000`, exitId, '', eid);
    } else if (eid === 'agy') {
      openPtyDrawer('agy', exitId, '/usage', eid);
    } else if (eid === 'claude') {
      openPtyDrawer('claude', exitId, '/usage', eid);
    } else if (eid === 'kimi') {
      openPtyDrawer('kimi', exitId, '/usage', eid);
    } else if (eid === 'pi' || eid === 'openclaw' || eid === 'deepseek') {
      openPtyDrawer(spec.login_cmd, exitId, '', eid);
    } else if (eid === 'muse') {
      openPtyDrawer('muse usage', exitId, '', eid);
    } else if (eid === 'workbuddy') {
      openPtyDrawer('workbuddy', exitId, '/usage', eid);
    } else {
      openPtyDrawer('codex', exitId, '/status', eid);
    }
  }

  // 保存后的渠道优先使用后端下发的 remote_quota_config；旧数据可能只带配置本体。
  function savedRemoteQuotaConfig(provider) {
    const config = provider?.remote_quota_config;
    if (config && typeof config === 'object' && !Array.isArray(config)) return config;
    const legacy = provider?.remote_quota;
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy) &&
      !Object.hasOwn(legacy, 'ok') && (Object.hasOwn(legacy, 'enabled') || Object.hasOwn(legacy, 'preset'))) return legacy;
    return null;
  }

  function resetCustomDraft() {
    // 每次重建草稿都不携带上一渠道的累计限额起算方式、时间与远程额度试算结果。
    state.customDraft = {
      id: '',
      name: '',
      protocol: 'openai',
      default_exit: defaultDirectExitId(),
      base_url: '',
      api_key: '',
      models: [],
      default_model: '',
      preset_id: '',
      remote_quota: null,
      remote_quota_test: null,
      remote_quota_testing: false
    };
  }

  function syncCustomDraftInputs() {
    if ($('cpNameInp')) state.customDraft.name = $('cpNameInp').value;
    if ($('cpUrlInp')) state.customDraft.base_url = $('cpUrlInp').value;
    if ($('cpKeyInp')) state.customDraft.api_key = $('cpKeyInp').value;
  }

  async function loadGatewayDiscover(force = false) {
    if (state.gatewayDiscoverLoading || state.gatewayBusy || (state.gatewayDiscover && !force)) return;
    const previous = state.gatewayBindings;
    state.gatewayDiscoverLoading = true;
    state.gatewayError = '';
    redrawGatewayDiscover();
    try {
      const res = await apiFetch('/api/gateways/discover' + (force ? '?force=true' : ''), {silent: true});
      state.gatewayDiscover = res;
      if (res.gateway_bindings && state.gatewayBindings===previous && JSON.stringify(res.gateway_bindings)!==JSON.stringify(previous)) {
        state.gatewayBindings = res.gateway_bindings;
        redrawGatewaySaved();
      }
    } catch (err) {
      if(!state.gatewayBusy)state.gatewayError = err.status === 404 ? '当前服务尚未加载网关接口。' : err.message || '网关发现失败';
    } finally {
      state.gatewayDiscoverLoading = false;
      redrawGatewayDiscover();
    }
  }

  function loadCustomDraftFromId(pid) {
    // 切换渠道前先清除旧表单草稿，避免起算时间串用到其他渠道。
    delete state.customDraft.total_limit_since_mode;
    delete state.customDraft.total_limit_since_at;
    // 载入草稿即展开表单，让编辑入口与新增入口表现一致。
    state.customFormOpen = true;
    const found = (state.customProviders || []).find((x) => x.id === pid);
    if (pid === officialId) {
      resetCustomDraft();
      const officialQuota = savedRemoteQuotaConfig(found);
      Object.assign(state.customDraft, {
        id: officialId,
        base_url: openAIBase,
        default_exit: found?.default_exit || 'cloud_us',
        remote_quota: officialQuota ? JSON.parse(JSON.stringify(officialQuota)) : null
      });
      return;
    }
    if (!found) {
      resetCustomDraft();
      return;
    }
    const quota = savedRemoteQuotaConfig(found);
    state.customDraft = {
      id: found.id,
      name: found.name || '',
      protocol: normalizeGatewayProtocol(found.protocol),
      default_exit: found.default_exit || defaultDirectExitId(),
      base_url: found.base_url || '',
      api_key: '',
      models: [...(found.models || [])],
      default_model: found.default_model || '',
      // 远程额度配置深拷贝，避免表单编辑直接改动列表里的渠道对象；实时测试快照不参与回填。
      remote_quota: quota ? JSON.parse(JSON.stringify(quota)) : null,
      remote_quota_test: null,
      remote_quota_testing: false
    };
  }

  const whenIdle=work=>window.requestIdleCallback?window.requestIdleCallback(work,{timeout:1000}):setTimeout(work,16);
  let desktopSyncScheduled=false;
  async function fetchBootstrapData() {
    const pre = typeof window !== 'undefined' ? window.__tailaiBootstrapPreload : null;
    if (pre) {
      window.__tailaiBootstrapPreload = null;
      try {
        const resp = await pre;
        if (resp) {
          if (resp.status === 401) {
            // 401 锁屏时同步清理内存与持久化详情缓存并弹出标准登录框
            openLockScreen();
            throw new Error('需要登录验证');
          }
          if (resp.ok) return await resp.json();
        }
      } catch (err) {
        if (err && (err.message === '需要登录验证' || err.message === '需要口令解锁')) throw err;
      }
    }
    return apiFetch('/api/bootstrap');
  }
  // 远程偏好刷新：2000ms 节流 + 进行中去重，切回前台或断线重连时静默对齐。
  let prefsRefreshInFlight = false, prefsRefreshQueued = false, lastPrefsRefreshAt = 0;
  const PREFS_REFRESH_THROTTLE_MS = 2000;
  function refreshRemoteUiPrefs(force = false) {
    const now = Date.now();
    if (prefsRefreshInFlight) {
      // 已有 GET 在飞：记下补拉意图，等它结束后再强制刷新一次，短时间重连也不漏改动。
      prefsRefreshQueued = true;
      return;
    }
    if (!force && now - lastPrefsRefreshAt < PREFS_REFRESH_THROTTLE_MS) return;
    prefsRefreshInFlight = true;
    lastPrefsRefreshAt = now;
    apiFetch('/api/ui-prefs', {silent: true}).then(res => {
      if (res && res.ui_prefs && typeof res.ui_prefs === 'object' && typeof applyRemoteUiPrefs === 'function') {
        applyRemoteUiPrefs(res.ui_prefs);
      }
    }).catch(() => {}).finally(() => {
      prefsRefreshInFlight = false;
      if (prefsRefreshQueued) { prefsRefreshQueued = false; refreshRemoteUiPrefs(true); }
    });
  }
  async function loadBootstrap() {
    const data = await fetchBootstrapData();
    whenIdle(()=>{try{
      const {engines,workspaces,exits}=data;
      const builtinAgent = data.builtin_agent;
      const discoveredEngines = data.discovered_engines;
      const fields='id title workspace_dir parent_thread_id pinned queued_count running unread_done last_started_at last_done_at last_duration_ms total_tokens updated_at created_at'.split(' ');
      const threads=(data.threads||[]).slice(0,40).map(row=>Object.fromEntries(fields.map(key=>[key,row[key]])));
      localStorage.setItem('tailai:shell:v17',JSON.stringify({engines,workspaces,exits,threads,builtinAgent:builtinAgent||null,discoveredEngines:Array.isArray(discoveredEngines)?discoveredEngines:[]}));
    }catch(_){}});
    state.builtinAgent = data.builtin_agent && typeof data.builtin_agent === 'object' && !Array.isArray(data.builtin_agent) ? data.builtin_agent : null;
    state.discoveredEngines = Array.isArray(data.discovered_engines) ? data.discovered_engines.filter(row => row && typeof row === 'object') : [];
    state.threadHistoryEnabled = data.thread_history_enabled === true;
    syncDefaultAccountMeta(data.default_account_meta);
    state.engineAccounts = data.engine_accounts;
    state.gatewayBindings = data.gateway_bindings || {};
    state.gatewayModelEfforts = data.gateway_model_efforts || {};
    state.contextWindows = data.context_windows;
    state.turnControls = data.turn_controls === 1;
    state.slashCaps = data.slash_capabilities || {};
    state.customProviders = data.custom_providers || [];
    replaceEngines(data.engines || []);
    state.glmConfig = data.glm_config || state.glmConfig;
    state.kimiConfig = data.kimi_config || state.kimiConfig;
    // 通用化配置：旧后端未下发时保持空值默认，不阻塞其余初始化。
    const bootstrapObject = value => value && typeof value === 'object' && !Array.isArray(value);
    if (data.native_orchestrator && typeof data.native_orchestrator === 'object') state.nativeOrchestrator = data.native_orchestrator;
    if (bootstrapObject(data.subagent_runtime_defaults)) state.subagentRuntimeDefaults = data.subagent_runtime_defaults;
    if (bootstrapObject(data.subagent_runtime_limits)) state.subagentRuntimeLimits = data.subagent_runtime_limits;
    if (data.timezone && typeof data.timezone === 'object') state.timezone = data.timezone;
    state.remoteQuotaPresets = Array.isArray(data.remote_quota_presets) ? data.remote_quota_presets : [];
    state.providerPresets = Array.isArray(data.provider_presets) ? data.provider_presets : [];
    state.localTitleModels = Array.isArray(data.local_title_models) ? data.local_title_models : [];
    state.modelMetadataOverrides = bootstrapObject(data.model_metadata_overrides) ? data.model_metadata_overrides : {};
    // 后端统一的有效费率表优先于前端静态快照，同步后清空阶段指标缓存。
    state.modelPricing = bootstrapObject(data.model_pricing) ? data.model_pricing : {};
    if (typeof invalidateStageCache === 'function') invalidateStageCache();
    state.localGateways = Array.isArray(data.local_gateways) ? data.local_gateways : [];
    state.gatewayPluginConfig = bootstrapObject(data.gateway_plugin_config) ? data.gateway_plugin_config : {};
    state.customExits = bootstrapObject(data.custom_exits) ? data.custom_exits : {};
    state.adminPanelUrl = typeof data.admin_panel_url === 'string' ? data.admin_panel_url : '';
    state.workbenchCustomization = bootstrapObject(data.workbench_customization) ? data.workbench_customization : {};
    // 自定义登录项依赖配置，需在状态写入后重建登录菜单。
    renderPtyLoginMenu();
    // 同步常驻主动任务 (Dots) 开关、汇总统计与 Muse 授权配置
    if (data.dots_enabled !== undefined) state.dotsEnabled = Boolean(data.dots_enabled);
    if (data.dots_summary) state.dotsSummary = data.dots_summary;
    if (data.muse_config) state.museConfig = data.muse_config;
    state.exits = data.exits || [];
    state.workspaces = data.workspaces || [];
    state.threads = data.threads || [];
    state.threadsVersion = data.threads_version || '';
    connectEventsWs();
    if (data.pc_status) {
      state.pcHosts = data.pc_status.hosts || [];
      state.pcSessions = data.pc_status.sessions || [];
      state.pcSessionCount=data.pc_status.session_count ?? null;
      state.pcSessionsDeferred=Boolean(data.pc_status.sessions_deferred);
      state.pcSessionsLoaded=!state.pcSessionsDeferred && Array.isArray(data.pc_status.sessions);
    }
    state.ptyExitId = data.pty_exit_id || defaultDirectExitId();
    state.peer = data.peer || null;
    if (data.auth && typeof data.auth === 'object') {
      state.authInfo = Object.assign({}, state.authInfo, data.auth);
    }
    state.hasPasscode = Boolean(data.has_passcode || (data.auth && data.auth.has_password));

    // 合并服务端跨端保存的 ui_prefs（统一走 applyRemoteUiPrefs，优先保留本地最新值）
    if (data.ui_prefs && typeof data.ui_prefs === 'object') {
      applyRemoteUiPrefs(data.ui_prefs, {fromBootstrap: true});
      // 记录一次全量对齐时间，避免首屏立即重复拉取 /api/ui-prefs。
      lastPrefsRefreshAt = Date.now();
    }

    // 若首次升级尚未记录上次模型，则自动继承最近一条历史会话的模型配置
    if (!state.uiPrefs.last_engine && state.threads.length > 0) {
      const latestT = state.threads[0];
      if (latestT.preferred_engine) {
        saveUiPrefs({
          last_engine: latestT.preferred_engine,
          last_model: latestT.preferred_model || '',
          last_account_mode: latestT.preferred_account_mode || '', last_account: latestT.preferred_account || '',
          last_effort: latestT.preferred_effort || '',
          last_exit: latestT.preferred_exit || 'auto',
          last_workspace_dir: latestT.workspace_dir || ''
        }, true);
      }
    }

    if (!state.activeThreadId && !state.activePcSessionId) {
      applyLastUsedModelPrefs();
      if (state.uiPrefs.last_workspace_dir && state.workspaces.some((w) => normWsPath(w.path) === normWsPath(state.uiPrefs.last_workspace_dir))) {
        state.workspaceDir = state.uiPrefs.last_workspace_dir;
      }
    }

    if (!state.workspaceDir && state.workspaces[0]) {
      state.workspaceDir = state.workspaces[0].path;
    }

    syncControlsUI();
    renderThreads();
    renderStream();
    // 启动数据落地后若已在某个会话内且处于跟随态，立即贴到底部再交还交互。
    if (follow && (state.activeThreadId || state.activePcSessionId) && typeof scrollBottom === 'function') scrollBottom();

    // Auto-pull once silently when opened from desktop PC Web and local host is online
    if (window.innerWidth > 820) {
      const pcHost = primaryPcHost();
      if (!desktopSyncScheduled && pcHost?.ws_connected) {
        desktopSyncScheduled=true;setTimeout(()=>whenIdle(()=>{if(visiblePage() && $('lockOverlay').hidden)triggerPcSyncNow({silent:true,refreshActive:false});}),2500);
      }
    }

    const deep=state.threadHistoryEnabled && /^#thread=([0-9a-f]{12})$/.exec(location.hash);
    if(deep && !state.activeThreadId && !state.activePcSessionId)await jumpHistory(deep[1]);
    // 优先单键水合当前会话，全量缓存退避到空闲时段，避免阻塞首屏主线程
    if(typeof hydratePriorityOpenDetail==='function')void hydratePriorityOpenDetail();
    if(typeof hydrateDetailCache==='function') {
      const hydrateAll=()=>hydrateDetailCache();
      if(typeof window!=='undefined' && typeof window.requestIdleCallback==='function')window.requestIdleCallback(hydrateAll,{timeout:600});
      else if(typeof window!=='undefined')setTimeout(hydrateAll,80);
      else hydrateAll();
    }
    scheduleIdleDetail();
    // 复用随 bootstrap 下发的 inbox_kind / inbox_excerpt，仅当旧后端未返回该字段时回退拉取 /api/inbox。
    if (state.threads.length && !state.threads.some(t => 'inbox_kind' in t)) {
      refreshInbox();
    } else {
      syncInboxFromThreads(state.threads, true);
      paintInbox();
    }
    refreshOverview();
    if (typeof syncCoworkChip === 'function') syncCoworkChip();
    if(state.uiPrefs.drawer_open)loadDrawerUsage();
    // 首屏与当前会话加载完成后再检查，避免向导打断首帧或深链接恢复。
    whenIdle(()=>{try{maybeOpenOnboardingGuide();}catch(_){}});
  }

  // 文件还原仅适用于编辑重发，兼容没有快照字段的旧服务。
  function restoreOption(available){
    const hint=available===true?'回到本条发送前的 Git 工作区快照':available===false?'该消息无可用快照或已切换工作区':'需后端支持还原，未生效时将仅重发消息';
    return `<label class="inline-restore-opt"><input type="checkbox" data-restore-workspace ${available===false?'disabled':''}> 同时还原工作区文件 <small>${hint}</small></label>`;
  }
  function restoreFeedback(result,requested){
    const files=Array.isArray(result.restored_files)?result.restored_files:[];
    if(result.workspace_restored===true)return [`已还原 ${files.length} 个工作区文件`+(files.length?`（${files.slice(0,3).join('、')}${files.length>3?'…':''}）`:''),result.restore_note].filter(Boolean).join('；');
    if(requested&&result.workspace_restored===undefined)return '已编辑重发（当前运行后端暂未加载工作区还原能力）';
    if(result.restore_note||result.workspace_restored!==undefined||Array.isArray(result.restored_files))return '已编辑重发；'+(result.restore_note||'未还原工作区文件');
    return '';
  }
  async function replay(index, content, options = {}) {
    if(sending || loadingConversation || !state.activeThreadId)return;
    const original=state.messages.slice(), target=original[index], tid=state.activeThreadId, epoch=navigation;
    const editing=content!==undefined, userIndex=editing?index:original.slice(0,index).map(msg=>msg.role).lastIndexOf('user');
    if(userIndex<0 && historyPage.before!=null && !editing){
      await loadOlder();const next=state.messages.indexOf(target);if(epoch===navigation && next>=0 && next!==index)return replay(next);return;
    }
    if(userIndex<0 || (editing&&!content.trim()))return;
    const pair=waitingPair(editing?content:original[userIndex].content);
    Object.assign(pair[0],original[userIndex],{content:pair[0].content});
    sending=true;stopQueued=false;connectThreadWs(null);
    state.messages=[...original.slice(0,userIndex),...pair];renderStream();scrollBottom(true);
    try {
      const result=await apiFetch(`/api/threads/${encodeURIComponent(tid)}/messages/${target.id}/${editing?'edit':'regenerate'}`,{method:'POST',body:JSON.stringify({content,...(editing?{restore_workspace:Boolean(options?.restoreWorkspace)}:{}),engine:state.selectedEngine,model:state.selectedModel,effort:state.selectedEffort,...mainAccountOptions(),exit_id:state.selectedExit,permission_mode:state.permissionMode,...subagentOptions()})});
      if(epoch!==navigation)return;
      bindPair(pair,result);state.activeThread=result.thread;renderStream();
      const feedback=editing&&restoreFeedback(result,options?.restoreWorkspace);if(feedback)showToast(feedback);
    }catch(err){if(epoch===navigation){state.messages=original;renderStream();if(editing){$('promptInput').value=content;storeDraft();}}showToast(err.message);}
    finally{sending=false;if(epoch===navigation){connectThreadWs(tid);if(stopQueued)stopActiveRun().catch(err=>showToast(err.message));}}
  }
  let pointerKind='', initiatingButton=null, requestsVisible=0;
  const busyButtons=new Map();
  const buttonKey=button=>button?.id || (button?.form?.id?button.form.id+':'+button.type:JSON.stringify({...button?.dataset}));
  function requestFeedback(explicit) {
    const button=initiatingButton, key=buttonKey(button);let visible=false;
    const reveal=()=>{visible=true;requestsVisible++;$('loadBar').classList.add('is-loading');};
    const timer=(explicit||button)?(reveal(),null):setTimeout(reveal,90);
    if(button && button.id!=='sendBtn'){busyButtons.set(key,(busyButtons.get(key)||0)+1);button.classList.add('is-busy');button.setAttribute('aria-busy','true');}
    return ()=>{clearTimeout(timer);if(visible && !--requestsVisible)$('loadBar').classList.remove('is-loading');
      if(button && button.id!=='sendBtn'){const left=busyButtons.get(key)-1;if(left)busyButtons.set(key,left);else{busyButtons.delete(key);button.classList.remove('is-busy');button.removeAttribute('aria-busy');}}
    };
  }
  function bindResponsiveModelPopover() {
    const pop = $('modelPopover'), stage = $('mainStage');
    const island = stage.querySelector('.composer-island');
    const place = () => {
      if (pop.hidden) return;
      const bounds = popoverBounds(), rect = island.getBoundingClientRect();
      const phone = innerWidth <= 640;
      const below = rect.bottom + 8, above = Math.min(bounds.bottom, rect.top - 8);
      // 空白页仅当下方空间真正充足（>=320px 或不小于上方可用高度）时才放下方，否则回退上方。
      const spaceBelow = bounds.bottom - below, spaceAbove = above - bounds.top;
      const useBelow = stage.classList.contains('is-empty') && (spaceBelow >= 320 || spaceBelow >= spaceAbove);
      const useAbove = !useBelow && phone && spaceAbove >= 160;
      pop.toggleAttribute('data-responsive-placement', useBelow || useAbove);
      if (useBelow || useAbove) {
        // 充分利用顶栏与输入岛之间的可用高度，不再按 0.62 视口比例硬截断导致手机端模型列表被挤扁。
        const available = Math.max(0, useBelow ? spaceBelow : spaceAbove);
        pop.style.setProperty('--model-top', useBelow ? `${below}px` : 'auto');
        pop.style.setProperty('--model-bottom', useAbove ? `${innerHeight - above}px` : 'auto');
        pop.style.setProperty('--model-room', `${available}px`);
      }
      if (typeof syncModelPopoverScroll === 'function') syncModelPopoverScroll();
    };
    new MutationObserver(place).observe(pop, {attributes: true, attributeFilter: ['hidden']});
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(place);
      observer.observe(stage);
      observer.observe(island);
    }
    // 软键盘弹起时 visualViewport 会单独 resize，需要重算可用空间与定位。
    window.visualViewport?.addEventListener('resize', place);
    return place;
  }
  function bindWaveEvents() {
    for(const type of ['click','submit']) document.addEventListener(type,event=>{
      const button=event.submitter || event.target.closest('button,[data-tid],[data-pcsid]');
      if(button && busyButtons.has(buttonKey(button))){event.preventDefault();event.stopImmediatePropagation();return;}
      initiatingButton=button;setTimeout(()=>{if(initiatingButton===button)initiatingButton=null;},0);
    },true);
    document.addEventListener('pointerdown',event=>{pointerKind=event.pointerType;},true);
    document.addEventListener('selectionchange',()=>{if(deferredSelection && window.getSelection()?.isCollapsed){deferredSelection=false;renderStream();scrollBottom();}});
    $('olderMessages').addEventListener('click',loadOlder);
    const scroll=$('chatScroll');
    let scrollRaf = 0, lastScrollTop = 0;
    scroll.addEventListener('scroll',()=>{
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        // 定位隐身期与空载期只同步基准，绝不判上滑、绝不触发历史分页。
        if ((typeof scrollPositioning !== 'undefined' && scrollPositioning) || (loadingConversation && !state.messages.length)) {
          lastScrollTop = scroll.scrollTop;
          if (typeof lastTrackedScrollTop === 'number') lastTrackedScrollTop = scroll.scrollTop;
          return;
        }
        const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
        // 精准区分用户上滑与异步布局撑高：只有 scrollTop 真的减小超过 2px 才算上滑。
        const prevTracked = typeof lastTrackedScrollTop === 'number' ? lastTrackedScrollTop : lastScrollTop;
        const movedUp = scroll.scrollTop < prevTracked - 2;
        if (!atBottom) {
          // scrollTop 未减小、仅 scrollHeight 增大（图片/字体/公式）或 clientHeight 减小（输入区增高），
          // 说明仍处于跟随态，立即贴底而不是误杀 follow；只有用户明显上滑 movedUp 才释放跟随。
          if (follow && !movedUp) {
            if (typeof commitScrollBottomNow === 'function') commitScrollBottomNow();
            lastScrollTop = scroll.scrollTop;
            return;
          }
          if (follow) { follow = false; $('backBottom').hidden = false; }
        } else if (!follow) {
          follow = true; $('backBottom').hidden = true;
        }
        const scrollingDown = scroll.scrollTop > lastScrollTop;
        lastScrollTop = scroll.scrollTop;
        if (typeof lastTrackedScrollTop === 'number') lastTrackedScrollTop = scroll.scrollTop;
        if (!follow && !scrollingDown && scroll.scrollTop < 72) loadOlder();
      });
    },{passive:true});
    // 轻量观察器覆盖图片解码、Markdown 回填、公式图表渲染、输入区增高与侧栏开合等异步高度变化。
    if (window.ResizeObserver) {
      const stickObserver = new ResizeObserver(() => {
        if (!follow || !state.messages.length) return;
        if (typeof scrollPositioning !== 'undefined' && scrollPositioning) return;
        // 只有确实离开底部（>1px）才补贴底，避免观察器空转；用户手动上滑后 follow 为假不会被拉回。
        if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 1) {
          if (typeof commitScrollBottomNow === 'function') commitScrollBottomNow();
          else if (typeof scrollBottom === 'function') scrollBottom();
        }
      });
      stickObserver.observe($('chatStream'));
      stickObserver.observe(scroll);
    }
    // 字体就绪后行高会变化一次，仅在跟随态补一次贴底；一次性回调，空闲零开销。
    if (document.fonts?.ready) document.fonts.ready.then(() => { if (follow && state.messages.length && typeof scrollBottom === 'function') scrollBottom(); }).catch(() => {});
    $('chatStream').addEventListener('load',event=>{
      // 图片异步撑高消息流时，仅自动跟随模式补一次贴底。
      if(event.target?.tagName==='IMG' && follow && typeof scrollBottom==='function')scrollBottom();
    },true);
    $('backBottom').onclick=()=>{follow=true;scroll.scrollTo({top:scroll.scrollHeight,behavior:'smooth'});};
    let fitTimer;
    const placeResponsiveModel = bindResponsiveModelPopover();
    // 苹果触控设备标记：iPadOS 13 起 UA 伪装成 MacIntel，需配合 maxTouchPoints 才能识别。
    const isAppleTouch = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1));
    // 独立 PWA 模式判定，供 fitViewport 与 focusout 监听共用。
    const isStandalonePwa=()=>(typeof navigator!=='undefined'&&navigator.standalone===true)||(typeof matchMedia==='function'&&matchMedia('(display-mode: standalone)').matches);
    // iPad 主屏独立 PWA 在冷启动、唤醒或旋转后可能被 WebKit 视口控制器卡在放大态，这里节流且限量重试地复位。
    // 声明置于 fitViewport 之前，避免前向引用造成暂时性死区，也便于单测直接提取本段独立运行。
    let zoomResetLast=0,zoomResetRetries=0;
    const resetStandaloneZoom=()=>{
      if(!(isStandalonePwa()&&isAppleTouch))return;
      const view=window.visualViewport;
      // 未缩放时 scale≈1 且可视视口宽度与布局视口一致；只有异常放大才需要复位。
      const zoomed=Number(view?.scale||1)>1.01||!!(view&&Number(view.width)>0&&(innerWidth||0)>0&&innerWidth-view.width>4);
      if(!zoomed){zoomResetRetries=0;return;}
      const now=Date.now();
      // 距上次复位超过 5 秒视为新一次唤醒/旋屏周期，重新发放 3 次尝试额度，避免计数永久锁死。
      if(now-zoomResetLast>5000)zoomResetRetries=0;
      // 400ms 节流窗口内最多重试 3 次，避免与 WebKit 自身的视口回调反复抢写。
      if(now-zoomResetLast<400||zoomResetRetries>=3)return;
      zoomResetLast=now;zoomResetRetries++;
      const meta=document.querySelector('meta[name="viewport"]');
      if(!meta)return;
      // 先写入 maximum-scale=1.0001 的临时值，迫使 WebKit 丢掉放大态并重新计算视口。
      meta.setAttribute('content','width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0001, user-scalable=no, viewport-fit=cover');
      const restore=()=>{
        meta.setAttribute('content','width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover');
        try{window.scrollTo(0,0);}catch(_){}
      };
      // 下一帧恢复标准锁定值；无 requestAnimationFrame 时用 16ms 兜底。
      if(typeof requestAnimationFrame==='function')requestAnimationFrame(restore);else setTimeout(restore,16);
    };
    const fitViewport=()=>{
      const view=window.visualViewport;
      // 只用浏览器自身只读的 innerHeight 作基准：clientHeight 会被 --standalone-height 等 CSS 高度反向影响，
      // 一旦参与计算会让 deficit 在下次调用时归零，导致 --standalone-height 被反复写入又删除而抖动。
      const baseH = innerHeight || document.documentElement?.clientHeight || 0;
      const rawH = view?.height || baseH;
      const top=view?.offsetTop||0;
      // 可视视口 scale 反映 WebKit 的页面缩放：未缩放为 1，缺失或非法时按 1 兜底。
      const scale = Number(view?.scale) > 0 ? Number(view.scale) : 1;
      // 先折算回未缩放的布局高度：异常放大（如 scale=1.35）会让 view.height 变小，直接比较会误判成软键盘。
      const unzoomedH = rawH * scale;
      // 折算后仍有明显高度差，才是软键盘真正顶起可视区域的信号。
      const gap = Math.max(0, baseH - unzoomedH - top);
      const vkOpen=gap>100;
      // 识别 iPadOS 主屏幕独立 PWA 模式，避免浏览器标签页沿用同一套满高策略。
      const standalone=isStandalonePwa();
      // 当前方向下的物理屏幕逻辑尺寸：iOS/iPadOS 的 screen 宽高可能不随旋转更新，故按长短边归一还原。
      const sw = Number(window.screen?.width) || 0;
      const sh = Number(window.screen?.height) || 0;
      const isLandscape = (innerWidth || 0) >= (innerHeight || 0);
      const expectedW = isLandscape ? Math.max(sw, sh) : Math.min(sw, sh);
      const expectedH = isLandscape ? Math.min(sw, sh) : Math.max(sw, sh);
      // 只有布局视口宽度已铺满物理屏幕宽度，缺失的高度才可能来自被少算的状态栏/安全区。
      const isFullWidth = expectedW > 0 && Math.abs((innerWidth || 0) - expectedW) <= 2;
      // 缺失高度同样以只读 innerHeight 为基准，避免被自身写入的 CSS 高度污染。
      const deficit = expectedH - (innerHeight || 0);
      const style=document.documentElement.style;
      document.documentElement.classList.toggle('is-vk-open',vkOpen);
      document.documentElement.classList.toggle('is-standalone',standalone);
      document.documentElement.classList.toggle('is-apple-touch',isAppleTouch);
      // 常态独立 PWA 用完整布局视口铺满，消除状态栏与底部安全区造成的底部空白带。
      let effectiveH=(!vkOpen&&standalone)?Math.max(rawH,baseH):rawH;
      if(standalone&&isAppleTouch&&!vkOpen){
        // 全宽独占屏幕时才按物理高度补足；分屏 Split View、台前调度 Stage Manager 与页面缩放宽度不满，需排除。
        if(isFullWidth&&deficit>0&&deficit<=80){
          style.setProperty('--standalone-height',Math.round(expectedH)+'px');
          effectiveH=Math.round(expectedH);
        }else{
          style.removeProperty('--standalone-height');
          effectiveH=Math.max(rawH,baseH);
        }
        // 收起软键盘或页面缩放后 WebKit 可能残留滚动与可视视口偏移，会把底部白条重新顶出来。
        if((window.scrollX||0)>0||(window.scrollY||0)>0||(view?.offsetLeft||0)>0||(view?.offsetTop||0)>0){
          try{window.scrollTo(0,0);}catch(_){}
        }
        // 独立 PWA 停留放大态时同步尝试复位，避免缩放卡死不回弹。
        resetStandaloneZoom();
      }else{
        style.removeProperty('--standalone-height');
      }
      style.setProperty('--visual-height',effectiveH+'px');
      style.setProperty('--visual-top',(!vkOpen&&standalone)?'0px':top+'px');
      style.setProperty('--keyboard-gap',(!vkOpen&&standalone)?'0px':gap+'px');
      positionModelMenu();placeResponsiveModel();positionModePopover();positionMeter();
      clearTimeout(fitTimer);if(!$('ptyOverlay').hidden)fitTimer=setTimeout(refitPty,80);
    };
    // 旋转与软键盘收起后 WebKit 的视口数据要延迟若干帧才稳定，用双档延时统一兜底回弹。
    let syncTimerShort=0,syncTimerLong=0;
    const scheduleViewportSync=()=>{
      clearTimeout(syncTimerShort);clearTimeout(syncTimerLong);
      syncTimerShort=setTimeout(fitViewport,120);
      syncTimerLong=setTimeout(fitViewport,350);
    };
    window.addEventListener('resize',()=>{if(!floatingSidebar())toggleMobileSidebar(false);syncSidebarToggleAria();fitViewport();});
    window.addEventListener('orientationchange',scheduleViewportSync);
    // 文本输入类控件判定：软键盘只可能由这些控件唤起；checkbox/radio/button 等选择与按钮型 INPUT 不算。
    const isTextInputTarget=(el)=>{
      const tag=el&&el.tagName;
      if(tag==='TEXTAREA'||tag==='SELECT')return true;
      if(el&&el.isContentEditable)return true;
      return tag==='INPUT'&&!/^(checkbox|radio|button|submit|reset|file|range|color)$/i.test(el.type||'');
    };
    // iPadOS 独立 PWA 收起软键盘时不会触发可靠的高度变化回调，靠文本输入控件失焦补一次回弹；
    // 仅当键盘态已开或失焦目标是文本输入类控件时才双档重算。从带 tabindex='0' 的侧栏对话行、
    // 普通按钮移开焦点不再误触发 120ms/350ms 视口重算与 scrollTo(0,0)，真实收键盘行为保持不变。
    document.addEventListener('focusout',(event)=>{
      if(!(isAppleTouch&&isStandalonePwa()))return;
      if(document.documentElement.classList.contains('is-vk-open')||isTextInputTarget(event?.target))scheduleViewportSync();
    });
    // 主屏 PWA 冷启动或从后台热唤醒时不一定触发 resize，靠 pageshow 与回到前台补齐视口校验。
    window.addEventListener('pageshow',()=>{if(isAppleTouch&&isStandalonePwa())scheduleViewportSync();});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden&&isAppleTouch&&isStandalonePwa())scheduleViewportSync();});
    window.visualViewport?.addEventListener('resize',fitViewport);window.visualViewport?.addEventListener('scroll',fitViewport);fitViewport();
    for(const handle of document.querySelectorAll('.sheet-drag-handle')){
      let start=null;handle.onpointerdown=e=>{start=e.clientY;handle.setPointerCapture(e.pointerId);};handle.onpointercancel=()=>{start=null;};
      handle.onpointerup=e=>{if(start!==null && e.clientY-start>48){if(handle.closest('#ptyOverlay'))closePtyDrawer();else closeSheet();}start=null;};
    }
    let pcRefreshing=false, pcRefreshTimer=null;
    function pollPcSessions(){
      if(pcRefreshing||!state.pcSessions.some(item=>item.running))return;
      pcRefreshing=true;
      refreshPcSessions(false).finally(()=>{pcRefreshing=false;});
    }
    function syncPcRefreshTimer(){
      if(!visiblePage()){
        clearInterval(pcRefreshTimer);
        pcRefreshTimer=null;
      }else if(pcRefreshTimer===null){
        pcRefreshTimer=setInterval(pollPcSessions,5000);
      }
    }
    document.addEventListener('visibilitychange',()=>{
      syncPcRefreshTimer();
      if(!visiblePage())return;
      // 手机从后台切回前台时立即无感对齐服务端最新子代理，不阻塞输入。
      if(typeof refreshRemoteUiPrefs==='function')refreshRemoteUiPrefs();
      if(state.activeThreadId)markThreadRead(state.activeThreadId);
      if(state.activePcSessionId)clearPcSessionUnread(state.activePcSessionId);
      if(sending||loadingConversation)return;
      const pc=state.activePcSessionId, tid=state.activeThreadId, socket=pc?state.pcWs:state.threadWs;
      if((pc||tid) && ((tid && state.hiddenFinishedId===tid)||socket?.readyState!==WebSocket.OPEN || state.messages.some(msg=>msg.status==='streaming'))){
        state.hiddenFinishedId=null;
        const epoch=navigation;
        if(pc)closePcSessionWs();else connectThreadWs(null);
        (pc?selectPcSession(pc,false):selectThread(tid,false)).finally(()=>{if(epoch===navigation)(pc?connectPcSessionWs(pc):connectThreadWs(tid));});
      }
    });
    document.addEventListener('keydown', event => {
      if (!$('sheetOverlay').hidden && event.key === 'Tab') {
        const focusables = [...$('sheetPanel').querySelectorAll('button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
          .filter((el) => !el.hidden && el.getClientRects().length);
        if (focusables.length) {
          const first = focusables[0], last = focusables[focusables.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
          else if (!$('sheetPanel').contains(document.activeElement)) { event.preventDefault(); first.focus(); }
        }
      }
      if (event.key !== 'Escape') return;
      if(!event.defaultPrevented && window.__tailaiHandleBack())event.preventDefault();
    });
    // 捕获阶段监听 Markdown 图片加载失败，避免展示破损裂图。
    document.addEventListener('error', event => {
      const t = event.target;
      if (t && t.tagName === 'IMG' && t.hasAttribute('data-md-img')) markBrokenMdImage(t);
    }, true);
    // 灯箱内部操作：缩放、关闭、循环切图与复制原始路径。
    const imageOverlayEl=$('imageOverlay');
    if(imageOverlayEl)imageOverlayEl.onclick=event=>{
      const target=event.target;
      if(target===$('fullImage')||target.closest?.('#imgLbZoom')){imageOverlayEl.classList.toggle('is-zoomed');updateLightboxZoomBtn();return;}
      if(target.closest?.('#imgLbOrig')){loadLightboxOriginal();return;}
      if(target.closest?.('#imgLbClose')){closeImagePreview();return;}
      if(target.closest?.('#imgLbPrev')||target.closest?.('#imgLbNext')){
        const total=lightBoxState.items.length;
        if(!total)return;
        const step=target.closest('#imgLbPrev')?-1:1;
        renderLightboxItem((lightBoxState.index+step+total)%total);
        return;
      }
      if(target.closest?.('#imgLbCopy')){
        const path=lightBoxState.origPath;
        if(!path){showToast('当前图片没有可复制的原始路径');return;}
        copyTextSafe(path).then(ok=>showToast(ok?'✓ 已复制图片路径':'复制失败，请手动复制'));
        return;
      }
      if(target===imageOverlayEl||target===$('imgLbStage'))closeImagePreview();
    };
    // 灯箱打开且存在多图时，左右方向键循环切图。
    document.addEventListener('keydown',event=>{
      if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;
      const overlay=$('imageOverlay');
      if(!overlay||overlay.hidden||lightBoxState.items.length<2)return;
      const step=event.key==='ArrowLeft'?-1:1;
      renderLightboxItem((lightBoxState.index+step+lightBoxState.items.length)%lightBoxState.items.length);
      event.preventDefault();
    });
    document.addEventListener('click',event=>{
      const ttl=event.target.closest('[data-ttl]');if(ttl){$('pcTtlSel').value=ttl.dataset.ttl;ttl.parentElement.querySelectorAll('button').forEach(btn=>btn.classList.toggle('is-active',btn===ttl));}
      const trigger=event.target.closest('[data-preview]');if(trigger)openImagePreview(trigger);
      const imgRef=event.target.closest('.md-img-inline-ref, [data-img-slot]');
      if(imgRef){
        const scope=imgRef.closest('.turn-assistant, .turn-user, .branch-prose, .run-section, .preview-md, .mcb-md')||document;
        const card=findCardForImgRef(scope, imgRef);
        if(card){
          if(card.classList.contains('is-broken')){
            const orig=imgRef.dataset.imgOrig;
            if(orig)copyTextSafe(orig).then(ok=>showToast(ok?'图片无法读取，已复制路径':'复制失败，请手动复制'));
          }else{
            const previewBtn=card.querySelector('[data-preview]');
            if(previewBtn)openImagePreview(previewBtn);
          }
        }
      }
    });
    startLiveTicker();
    syncPcRefreshTimer();
    $('chatStream').addEventListener('click',event=>{
      const btn=event.target.closest('button');if(!btn)return;
      if(btn.hasAttribute('data-recover-input')){
        const item=state.messages.find(m=>m.id===Number(btn.dataset.turn))?.instructions?.find(i=>i.id===btn.dataset.recoverInput);
        if(item?.status==='failed'){const input=$('promptInput');input.value=[input.value,item.text,...(item.attachments||[]).map(a=>'.tailai_uploads/'+a.rel_path)].filter(Boolean).join('\n');input.dispatchEvent(new Event('input'));input.focus();}
        return;
      }
      if(btn.hasAttribute('data-learn')) return learnFromTurn(Number(btn.dataset.learn));
      if(btn.hasAttribute('data-resume-interrupted')){
        const last=state.messages.at(-1);
        if(savedCloud() && last?.status==='interrupted' && String(last.id)===btn.closest('[data-msg-id]')?.dataset.msgId)runInboxAction({thread_id:state.activeThreadId,last_msg_id:last.id,kind:'interrupted'},'run');
        return;
      }
      if(btn.hasAttribute('data-approve-plan')){
        if(!savedCloud() || state.permissionMode!=='plan' || Number(btn.dataset.approvePlan)!==state.messages.length-1 || isConversationRunning()) return;
        setPermissionMode('auto', true);
        $('promptInput').value='已确认上述方案，请切换为执行模式一次性完整落地修改并完成验证。';
        return submitComposer();
      }
      if(btn.hasAttribute('data-regen'))return replay(Number(btn.dataset.regen));
      if(btn.hasAttribute('data-edit')){
        const col=btn.closest('.user-col');if(col.querySelector('form'))return;
        const index=Number(btn.dataset.edit), form=document.createElement('form');
        form.className='inline-editor';form.innerHTML='<textarea class="clean-input" aria-label="编辑提问" rows="4"></textarea>'+restoreOption(state.messages[index].can_restore_workspace)+'<button class="soft-btn">保存并重发</button> <button type="button" class="soft-btn">取消</button>';
        col.append(form);const area=form.querySelector('textarea');area.value=cleanMessageDisplayText(state.messages[index].content, 'user');area.focus();
        form.lastChild.onclick=()=>form.remove();form.onsubmit=e=>{e.preventDefault();if(area.value.trim()){const box=form.querySelector('[data-restore-workspace]');form.remove();replay(index,area.value,{restoreWorkspace:!box.disabled&&box.checked});}};
      }
    });
  }

  function bindQuoteSelection() {
    bindQuoteEditor();
    const popEl = $('selectionPopover');
    let selTimer = null;
    const hideSelPopover = () => {
      state.pendingSelection=null;
      if (popEl && !popEl.hidden) popEl.hidden = true;
    };
    const updateSelPopover = () => {
      if (!popEl || quoteEditor) return;
      const sel = window.getSelection ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        hideSelPopover();
        return;
      }
      const txt = sel.toString().trim();
      if (!txt) {
        hideSelPopover();
        return;
      }
      const range = sel.getRangeAt(0);
      const anc = range.commonAncestorContainer.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement;
      if (!anc || !anc.closest('#chatStream') || anc.closest('.trace-block') || anc.closest('.turn-actions') || anc.closest('.user-actions') || anc.closest('.code-head')) {
        hideSelPopover();
        return;
      }
      const msgArt = anc.closest('[data-msg-idx]');
      const srcLabel = msgArt
        ? (msgArt.getAttribute('data-msg-source') || (msgArt.classList.contains('turn-user') ? '我的提问' : '助手回复'))
        : '助手回复';
      const rect = range.getBoundingClientRect();
      state.pendingSelection = { text: txt, source: srcLabel, rect };
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hideSelPopover();
        return;
      }
      popEl.hidden = false;
      const popW = popEl.offsetWidth || 176;
      const popH = popEl.offsetHeight || 36;
      let left = rect.left + rect.width / 2 - popW / 2;
      left = Math.max(10, Math.min(window.innerWidth - popW - 10, left));
      const bounds=popoverBounds();
      let top = isTouchLayout()?rect.bottom+12:rect.top-popH-8;
      if(top<bounds.top)top=rect.bottom+8;
      top=Math.max(bounds.top,Math.min(bounds.bottom-popH,top));
      popEl.style.left = `${Math.round(left)}px`;
      popEl.style.top = `${Math.round(top)}px`;
    };

    document.addEventListener('mouseup', (e) => {
      if (popEl && popEl.contains(e.target)) return;
      setTimeout(updateSelPopover, 16);
    });
    document.addEventListener('selectionchange', () => {
      if (selTimer) clearTimeout(selTimer);
      selTimer = setTimeout(updateSelPopover, 130);
    });
    $('chatScroll').addEventListener('scroll', hideSelPopover, { passive: true });

    for(const button of [ $('selQuoteBtn'), $('selCopyBtn') ]){
      button?.addEventListener('pointerdown',event=>event.preventDefault());
      button?.addEventListener('touchstart',event=>{event.preventDefault();button.click();},{passive:false});
    }
    if ($('selQuoteBtn')) {
      $('selQuoteBtn').addEventListener('mousedown', (e) => e.preventDefault());
      $('selQuoteBtn').addEventListener('click', () => {
        if (state.pendingSelection && state.pendingSelection.text) {
          openQuoteEditor(state.pendingSelection.text,state.pendingSelection.source,state.pendingSelection.rect);
          try { window.getSelection().removeAllRanges(); } catch (_) {}
          hideSelPopover();
        }
      });
    }
    if ($('selCopyBtn')) {
      $('selCopyBtn').addEventListener('mousedown', (e) => e.preventDefault());
      $('selCopyBtn').addEventListener('click', async () => {
        if (state.pendingSelection && state.pendingSelection.text) {
          const ok = await copyTextSafe(state.pendingSelection.text);
          if (ok) showToast('✓ 已复制选中内容');
          try { window.getSelection().removeAllRanges(); } catch (_) {}
          hideSelPopover();
        }
      });
    }
    $('quoteTray').addEventListener('click', e=>{
      const editQuote=e.target.closest('[data-edit-quote]');if(editQuote){const quote=state.quotes[Number(editQuote.dataset.editQuote)];if(quote)openQuoteEditor(quote.text,quote.source,editQuote.getBoundingClientRect());return;}
      const delQuoteBtn = e.target.closest('[data-del-quote]');
      if (delQuoteBtn) {
        const qIdx = Number(delQuoteBtn.getAttribute('data-del-quote'));
        state.quotes.splice(qIdx, 1);storeDraft();
        renderQuoteTray();
        return;
      }
    });
  }
