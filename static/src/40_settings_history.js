  // 单分片沙箱未加载共享层时保留原判断，避免能力函数缺席导致 ReferenceError。
  const settingsUiWorkbuddyFamily = eid => typeof isWorkbuddyFamily === 'function'
    ? isWorkbuddyFamily(eid) : eid === 'workbuddy' || eid === 'workbuddy_intl';
  const settingsUiWorkbuddyIntl = eid => typeof isWorkbuddyIntl === 'function'
    ? isWorkbuddyIntl(eid) : eid === 'workbuddy_intl';
  const settingsUiStripDepth = eid => typeof shouldStripEngineDepthSuffix === 'function'
    ? shouldStripEngineDepthSuffix(eid) : String(eid || '').toLowerCase() === 'agy';
  const settingsUiQuotaFamilyMode = eid => typeof engineQuotaFamilyMode === 'function'
    ? engineQuotaFamilyMode(eid) : (eid === 'agy' ? 'agy_split' : eid === 'claude' ? 'claude_opus' : '');
  const settingsUiEngineDisplayLabel = (eid, fallback) => typeof engineDisplayLabel === 'function' ? engineDisplayLabel(eid, fallback) : fallback;

  // 模型选择、设置、账户管理与会话历史。
  function modelRateSuffix(engine, model) {
    if (engine === 'droid') {
      // 上游模型倍率优先；兼容数字字符串，缺失或非正有限数时才回退本地目录倍率。
      const upstreamRate = [model?.rate, model?.multiplier, model?.cost_multiplier]
        .map(v => typeof v === 'string' && v.trim() ? Number(v) : v)
        .find(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
      if (upstreamRate) return ` · ${upstreamRate}×`;
      if (factoryCatalogRates.has(model?.id)) return ` · ${factoryCatalogRates.get(model.id)}×`;
    }
    if (!settingsUiWorkbuddyFamily(engine) || !String(model?.id ?? '').trim()) return '';
    const tag = String(model.tag || '').trim();
    if (tag === '自动路由' || model.billing === 'auto') return '';
    if (model.billing === 'free' || model.limited_free === true
      || (typeof model.rate === 'number' && Math.abs(model.rate) < 1e-9)
      || /^(?:0(?:\.0+)?×\s*限免|免费\s*0×)$/i.test(tag)) {
      return ' · 免费 0×';
    }
    if (typeof model.rate === 'number' && Number.isFinite(model.rate) && model.rate > 0) {
      return ` · 付费 ${Number(model.rate.toPrecision(6))}×`;
    }
    const match = /^(目录|参考)倍率 (\S+×)$/.exec(tag);
    if (match) {
      const numeric = Number(String(match[2]).replace(/×$/, ''));
      if (Number.isFinite(numeric) && Math.abs(numeric) < 1e-9) return ' · 免费 0×';
      return ` · ${match[1] === '参考' ? '参考 ' : '付费 '}${match[2]}`;
    }
    const pure = /^(\d+(?:\.\d+)?)×$/.exec(tag);
    if (pure) {
      return Number(pure[1]) === 0 ? ' · 免费 0×' : ` · 付费 ${pure[1]}×`;
    }
    return '';
  }

  // WorkBuddy 双引擎辅助：中国站专属内部模型、槽位站点解析、固定出口计数与站点模型目录归一化。
  const isWorkbuddyEngineId = settingsUiWorkbuddyFamily;
  const workbuddyChinaOnlyModels = new Set(['hy4flash-free', 'hy4flash']);
  function isWorkbuddyChinaOnlyModel(modelId) {
    const id = String(modelId || '').trim().toLowerCase();
    if (!id) return false;
    if (workbuddyChinaOnlyModels.has(id) || id.startsWith('hy4flash')) return true;
    // 双站模型目录同时下发时，仅存在于中国站目录而不在国际站目录的模型视为中国站专属。
    const spec = workbuddyEngineSpec('workbuddy');
    const normalize = list => (Array.isArray(list) ? list : []).map(item => {
      if (typeof item === 'string') return item.trim().toLowerCase();
      if (!item || typeof item !== 'object') return '';
      return String(item.id ?? item.model ?? item.name ?? '').trim().toLowerCase();
    }).filter(Boolean);
    const chinaIds = normalize(spec?.site_models?.China);
    const intlIds = normalize(spec?.site_models?.International);
    return chinaIds.includes(id) && intlIds.length > 0 && !intlIds.includes(id);
  }
  function workbuddySiteText(site) {
    return site === 'International' ? '国际站' : (site === 'China' ? '中国站' : '');
  }
  function workbuddyEngineSpec(engineId) {
    return (state?.engines || []).find(row => row && row.id === engineId) || {};
  }
  // 按目标槽位解析站点：workbuddy_intl 固定为国际站，workbuddy 优先槽位记录，其次配额缓存与当前激活站点。
  function workbuddyAccountSite(engine, accountId) {
    if (settingsUiWorkbuddyIntl(engine)) return 'International';
    if (engine !== 'workbuddy' || !accountId) return '';
    const group = typeof engineGroup === 'function' ? engineGroup(engine) : null;
    const item = group?.items?.find(row => row && row.id === accountId);
    if (item?.site) return item.site;
    const quota = (state?.accountQuotas?.[engine]?.accounts || []).find(a => a && a.account_id === accountId);
    if (quota?.site) return quota.site;
    const spec = workbuddyEngineSpec(engine);
    if (spec?.active_site && (!item || group?.active === accountId)) return spec.active_site;
    return item?.site || '';
  }
  function workbuddyNormalizeModelEntry(item, allowEmpty = false) {
    if (typeof item === 'string') {
      const id = item.trim();
      return id ? { id, label: id } : null;
    }
    if (!item || typeof item !== 'object') return null;
    const id = String(item.id ?? item.model ?? item.name ?? '').trim();
    // WorkBuddy 直接展示上游原始模型 ID，空 id 才回退目录标签。
    const label = id || item.label || item.name || '';
    if (!id && (!allowEmpty || !label)) return null;
    return { ...item, id, label };
  }
  function workbuddySiteModelList(engineId, site) {
    if (!isWorkbuddyEngineId(engineId) || !site) return [];
    const raw = (workbuddyEngineSpec(engineId)?.site_models?.[site])
      || (workbuddyEngineSpec('workbuddy')?.site_models?.[site]);
    if (!Array.isArray(raw)) return [];
    return raw.map(item => workbuddyNormalizeModelEntry(item)).filter(Boolean);
  }
  // 国际站槽位优先使用站点模型目录；旧数据缺少目录时过滤掉中国站专属模型。
  function workbuddyInternationalModelList(engineId, accountId, spec, fallbackModels) {
    if (!isWorkbuddyEngineId(engineId)) return null;
    if (!settingsUiWorkbuddyIntl(engineId) && workbuddyAccountSite(engineId, accountId) !== 'International') return null;
    const siteModels = workbuddySiteModelList(engineId, 'International');
    if (siteModels.length) return siteModels;
    const source = Array.isArray(fallbackModels) ? fallbackModels : (spec?.preset_models || []);
    return source.map(item => workbuddyNormalizeModelEntry(item, true))
      .filter(item => item && !(item.id && isWorkbuddyChinaOnlyModel(item.id)));
  }
  function workbuddyCompatibleDefaultModel(engineId, accountId, spec) {
    const current = String(spec?.default_model || '').trim();
    if (!isWorkbuddyEngineId(engineId)) return current;
    if (!settingsUiWorkbuddyIntl(engineId) && workbuddyAccountSite(engineId, accountId) !== 'International') return current;
    const siteModels = workbuddySiteModelList(engineId, 'International');
    if (siteModels.length) {
      if (current && siteModels.some(row => row.id === current) && !isWorkbuddyChinaOnlyModel(current)) return current;
      return (siteModels.find(row => !isWorkbuddyChinaOnlyModel(row.id)) || siteModels[0])?.id || '';
    }
    if (current && !isWorkbuddyChinaOnlyModel(current)) return current;
    const presets = (spec?.preset_models || []).map(item => workbuddyNormalizeModelEntry(item, true)).filter(Boolean);
    return (presets.find(row => !isWorkbuddyChinaOnlyModel(row.id)) || {}).id || '';
  }
  function workbuddyAccountDisplayName(engine, accountId) {
    const name = accountName(engine, accountId);
    if (!name) return name;
    return name;
  }
  // 账号固定出口策略：按引擎/共享组读取，旧 WorkBuddy 字段仅作为兼容回退。
  function accountExitPolicy(engine, group) {
    const engineId = String(engine || '').trim();
    const rawGroup = group || state?.engineAccounts?.[engineId] || {};
    const spec = state?.engines?.find(row => row && row.id === engineId);
    mergeAccountExitPolicy(engineId, spec?.account_exit_policy || spec?.exit_policy);
    const incoming = rawGroup.exit_policy && typeof rawGroup.exit_policy === 'object' ? rawGroup.exit_policy : {};
    const policy = mergeAccountExitPolicy(engineId, incoming);
    const usage = rawGroup.exit_usage ?? rawGroup.workbuddy_exit_usage;
    if (usage && typeof usage === 'object' && !Array.isArray(usage)) policy.usage = {...usage};
    if (isWorkbuddyEngineId(engineId)) {
      // 旧后端只有 workbuddy_exit_usage / workbuddy_exit_limit，且默认强制绑定。
      if (policy.enabled === undefined) policy.enabled = true;
      if (policy.allow_bind === undefined) policy.allow_bind = true;
      if (policy.group === undefined) policy.group = 'workbuddy';
      const peerId = engineId === 'workbuddy' ? 'workbuddy_intl' : 'workbuddy';
      const peerGroup = state?.engineAccounts?.[peerId] || {};
      const peerPolicy = state?.accountExitPolicies?.[peerId] || {};
      if (policy.capacity === undefined) {
        const legacyLimit = rawGroup.workbuddy_exit_limit ?? peerGroup.workbuddy_exit_limit ?? peerPolicy.capacity;
        if (legacyLimit !== undefined) policy.capacity = legacyLimit;
      }
      if (policy.usage === undefined) policy.usage = {...(peerPolicy.usage || {})};
    }
    return policy;
  }
  function accountExitBindingSupported(engine, group) {
    const policy = accountExitPolicy(engine, group);
    return Boolean(policy.allow_bind || policy.enabled);
  }
  function accountExitUsageMap(engine, excludeAccountId = '', currentExit = '') {
    const policy = accountExitPolicy(engine);
    const sharedGroup = String(policy.group || engine || '').trim();
    const counts = {};
    const exclude = String(excludeAccountId || '').trim();
    let rowCount = 0;
    for (const [engineId, grp] of Object.entries(state?.engineAccounts || {})) {
      if (engineId !== engine && String(accountExitPolicy(engineId).group || engineId) !== sharedGroup) continue;
      for (const row of grp?.items || []) {
        const rid = String(row?.id || '').trim();
        if (!rid || rid === exclude) continue;
        const eid = String(row?.exit_id || row?.fixed_exit_id || '').trim();
        if (!eid) continue;
        rowCount++;
        counts[eid] = (counts[eid] || 0) + 1;
      }
    }
    if (!rowCount && policy.usage && typeof policy.usage === 'object') {
      Object.assign(counts, policy.usage);
      const current = String(currentExit || '').trim();
      if (exclude && current && Number(counts[current]) > 0) counts[current] = Number(counts[current]) - 1;
    }
    return counts;
  }
  function accountExitLimit(policy) {
    const limit = Number(policy?.capacity);
    return Number.isFinite(limit) && limit > 0 ? limit : 0;
  }
  function accountExitLabel(exitId) {
    const eid = String(exitId || '').trim();
    if (!eid) return '';
    const spec = (state?.exits || []).find(ex => ex && ex.id === eid);
    if (spec) return typeof exitDisplayShortName === 'function' ? exitDisplayShortName(spec) : (spec.short_name || spec.name || eid);
    return typeof exitFallbackLabel === 'function' ? exitFallbackLabel(eid, true) : eid;
  }
  function accountExitSelectorHtml(engine, current = '', opts = {}) {
    const policy = accountExitPolicy(engine);
    const allowAuto = opts.allowAuto ?? !policy.enabled;
    const excludeAccountId = String(opts.excludeAccountId || '').trim();
    const limit = accountExitLimit(policy);
    const usage = accountExitUsageMap(engine, excludeAccountId, current);
    const chosen = String(current || '').trim();
    const excluded = new Set((policy.exclude || []).map(String));
    const candidates = new Set((policy.candidates || []).map(String));
    const concreteExits = (Array.isArray(state?.exits) ? state.exits : [])
      .filter(ex => ex && ex.id && ex.id !== 'auto' && ex.mode !== 'auto' && !excluded.has(ex.id) && (!candidates.size || candidates.has(ex.id)));
    const pills = [];
    if (allowAuto) {
      pills.push(`<button type="button" class="mini-seg${!chosen ? ' is-active' : ''}" data-account-exit-choice="">跟随默认出口（不固定）</button>`);
    }
    for (const ex of concreteExits) {
      const used = Number(usage[ex.id] || 0);
      const isCurrent = chosen === ex.id;
      const shownCount = isCurrent && excludeAccountId ? used + 1 : used;
      const full = Boolean(limit) && !isCurrent && used >= limit;
      const label = `${accountExitLabel(ex.id)} (${shownCount}/${limit || '—'}${full ? ' 已满' : ''})`;
      pills.push(`<button type="button" class="mini-seg${isCurrent ? ' is-active' : ''}" data-account-exit-choice="${escapeHtml(ex.id)}"${full ? ` disabled title="该出口已达单 IP 最多 ${limit} 个账号上限"` : ''}>${escapeHtml(label)}</button>`);
    }
    const engineTitle = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(engine) : engine;
    return `<div class="effort-pills" data-account-exit-pills role="group" aria-label="${escapeHtml(engineTitle)}固定出口 IP">${pills.join('')}</div><input type="hidden" name="exit_id" value="${escapeHtml(chosen)}">`;
  }

  function formatRecentModelLabel(item) {
    const spec = getEngineSpec(item.engine);
    const engTitle = shortTabTitle(item.engine);
    let mLbl = '默认';
    if (item.model) {
      const found = ((spec && spec.preset_models) || []).find((x) => x.id === item.model);
      const wbFamily = settingsUiWorkbuddyFamily(item.engine) && String(item.model).trim();
      mLbl = wbFamily
        ? String(item.model).trim() + modelRateSuffix(item.engine, found || { id: item.model })
        : (found ? found.label + modelRateSuffix(item.engine, found) : item.model);
    }
    return `${engTitle}${item.account_mode==='fixed'&&item.account?' · '+accountName(item.engine,item.account):''} · ${mLbl}${item.effort ? ' (' + item.effort + ')' : ''}`;
  }

  function effortsForSelection(engId, modelId, spec=getEngineSpec(engId)) {
    const model=spec.preset_models?.find(item=>item.id===modelId);
    if(settingsUiStripDepth(engId) && (depthSuffix.test(modelId)||/orchestrator/i.test(modelId)))return [''];
    return model?.efforts || spec.efforts || ['', 'low', 'medium', 'high'];
  }
  function normalizeEffort(){
    if(!state.engines.some(engine=>engine.id===state.selectedEngine)) return;
    const fixed=state.selectedAccountMode==='fixed' && state.selectedAccount;
    const spec=fixed?subagentAccountSpec(state.selectedEngine,fixed):getEngineSpec(state.selectedEngine);
    const levels=effortsForSelection(state.selectedEngine,state.selectedModel,spec);
    if(levels.includes(state.selectedEffort)) return;
    const rank=['','off','minimal','low','medium','high','xhigh','max','adaptive','ultra'];
    const distance=level=>Math.abs(rank.indexOf(level)-rank.indexOf(state.selectedEffort));
    state.selectedEffort=levels.includes('')?'':levels.slice().sort((left,right)=>distance(left)-distance(right))[0] || '';
  }

  const depthOrder = ['','off','minimal','low','medium','high','xhigh','max','adaptive','ultra'];
  const depthSuffix = /-(off|minimal|low|medium|high|xhigh|max|adaptive|ultra)$/i;
  const depthName = value => ({off:'关闭',adaptive:'自适应',xhigh:'XHigh',low:'Low',medium:'Medium',high:'High',minimal:'Minimal',max:'Max',ultra:'Ultra'})[value] || '';
  const cleanModelName = name => name.replace(/(?:\s*\((?:minimal|low|medium|high|xhigh|extra high|max|ultra)\))+$/i,'').trim();
  // 角色卡只展示可读短名：优先使用账号目录标签，再剥离提供商前缀与 AGY 深度后缀。
  function compactRoleModelLabel(engine,model,spec){
    const modelId=String(model||'').trim();
    if(settingsUiWorkbuddyFamily(engine))return modelId||'默认模型';
    const catalog=spec || getEngineSpec(engine);
    const found=((catalog && catalog.preset_models)||[]).find(item=>item.id===modelId);
    const raw=String(found?.label||modelId||'默认模型').trim();
    let label=cleanModelName(raw)||'默认模型';
    if(label.includes('/'))label=label.split('/').filter(Boolean).pop()||label;
    if(settingsUiStripDepth(engine))label=label.replace(depthSuffix,'');
    return label||'默认模型';
  }
  function groupEngineModels(engId, models, spec) {
    const families = new Map();
    for (const model of models) {
      if (!settingsUiStripDepth(engId) || !depthSuffix.test(model.id) || /orchestrator/i.test(model.id)) continue;
      const base=model.id.replace(depthSuffix,'');
      if (!families.has(base)) families.set(base,[]);
      families.get(base).push(model);
    }
    return models.flatMap(model => {
      const base=model.id.replace(depthSuffix,''), variants=families.get(base);
      const grouped=depthSuffix.test(model.id) && variants?.length>1;
      if(grouped && variants[0]!==model) return [];
      const options=grouped
        ? variants.map(item=>({id:item.id,level:item.id.match(depthSuffix)[1].toLowerCase()})).sort((a,b)=>depthOrder.indexOf(a.level)-depthOrder.indexOf(b.level))
        : effortsForSelection(engId,model.id,spec).map(level=>({id:model.id,level}));
      // 不同目录来源可能重复声明同一档位，保留首次出现项，避免重复按钮。
      const seenLevels=new Set(),uniqueOptions=options.filter(option=>{
        const level=option.level||'';
        if(seenLevels.has(level))return false;
        seenLevels.add(level);return true;
      });
      const rawId=String(model.id||'').trim();
      const label=settingsUiWorkbuddyFamily(engId)
        ? (rawId || cleanModelName(model.label || model.id || '默认模型'))
        : cleanModelName(model.label || model.id || '默认模型');
      const search=[model.upstream_name,model.label,model.tag].filter(value=>value!=null&&String(value).trim()).join(' ');
      return [{id:model.id,label:grouped && settingsUiStripDepth(engId)?label.replace(depthSuffix,''):label,grouped,options:uniqueOptions,tag:model.tag,search,rate:modelRateSuffix(engId,model).replace(/^ · /,'')}];
    });
  }
  let modelMenu=null;
  // 手机或平板竖屏底部抽屉态：浮层脱离锚点贴底展示，避免隐藏的锚点矩形把弹窗甩到左上角。
  function isModelSheetViewport(){
    if(typeof window==='undefined')return false;
    // 极简 Node VM 夹具可能只提供全局 innerWidth/innerHeight，逐级回退且缺失视口时按桌面处理。
    const w=Number(window.innerWidth ?? (typeof innerWidth!=='undefined'?innerWidth:0))||0;
    const h=Number(window.innerHeight ?? (typeof innerHeight!=='undefined'?innerHeight:0))||0;
    return w>0 && h>0 && (w<=640 || (w<=860 && h>w));
  }
  // 常规视口保持头尾固定、模型列表独立滚动；仅在主页签空间不足或子代理正文被压到不足 140px 时启用外层兜底滚动。
  function syncModelPopoverScroll(){
    const pop=$('modelPopover');
    if(!pop || pop.hidden)return;
    pop.classList?.toggle?.('is-compact-scroll',false);
    const list=pop.querySelector?.('.model-pop-list')||pop.querySelector?.('.mode-models');
    const manualOpen=Boolean(pop.querySelector?.('.manual-model')?.open||pop.querySelector?.('.mode-manual')?.open);
    const body=pop.querySelector?.('.model-mode-body');
    // 出口固定栏位于 body 与 footer 之间：计算列表可用高度时必须扣减其真实占位，避免手机矮屏多线路裁切。
    const egress=pop.querySelector?.('.mp-egress-section');
    let egressHeight=0;
    if(egress && pop.dataset.popoverTab==='main'){
      const style=typeof getComputedStyle==='function'?getComputedStyle(egress):null;
      const visible=style?(style.display!=='none' && style.visibility!=='hidden'):(egress.offsetHeight>0);
      if(visible && egress.offsetHeight>0){
        const px=name=>parseFloat(style?.[name])||0;
        // offsetHeight 已包含上下 border，额外计入 margin 与 border 作为安全扣减，确保固定栏零裁切。
        egressHeight=egress.offsetHeight+px('marginTop')+px('marginBottom')+px('borderTopWidth')+px('borderBottomWidth');
      }
    }
    if(pop.style?.setProperty)pop.style.setProperty('--mp-egress-height',`${Math.max(0,Math.round(egressHeight))}px`);
    // 先恢复列表的样式上限再测量，避免上一轮内联高度干扰判定。
    if(list)list.style.removeProperty?.('max-height');
    let listAvailable=0;
    if(egressHeight>0 && list && body){
      const popMax=parseFloat(pop.style.maxHeight)||pop.clientHeight||((window.visualViewport?.height||window.innerHeight||0)-16);
      const popStyle=typeof getComputedStyle==='function'?getComputedStyle(pop):null;
      const bodyStyle=typeof getComputedStyle==='function'?getComputedStyle(body):null;
      const head=pop.querySelector?.('.model-mode-head'),footer=pop.querySelector?.('footer');
      const bodyChildren=body.children?[...body.children]:[];
      const otherChildren=bodyChildren.filter(child=>child!==list && !child.contains(list));
      const otherHeight=otherChildren.reduce((sum,child)=>{
        const style=typeof getComputedStyle==='function'?getComputedStyle(child):null;
        const mt=parseFloat(style?.marginTop)||0,mb=parseFloat(style?.marginBottom)||0;
        return sum+(child.offsetHeight||0)+mt+mb;
      },0);
      const bodyGap=parseFloat(bodyStyle?.rowGap||bodyStyle?.gap)||0;
      const popGap=parseFloat(popStyle?.rowGap||popStyle?.gap)||0;
      const popPad=(parseFloat(popStyle?.paddingTop)||0)+(parseFloat(popStyle?.paddingBottom)||0)
        +(parseFloat(popStyle?.borderTopWidth)||0)+(parseFloat(popStyle?.borderBottomWidth)||0);
      const bodyPad=(parseFloat(bodyStyle?.paddingTop)||0)+(parseFloat(bodyStyle?.paddingBottom)||0);
      const fixedH=popPad+(head?.offsetHeight||0)+(footer?.offsetHeight||0)+egressHeight+bodyPad+otherHeight
        +Math.max(0,bodyChildren.length-1)*bodyGap+popGap*3;
      listAvailable=Math.max(0,Math.floor(popMax-fixedH));
    }
    // 桌面与横屏统一采用单栏卡片：主页签空间不足或手动展开项溢出时，均按统一口径启用外层兜底滚动。
    const needCompact=pop.dataset.popoverTab==='subagent'
      ? Boolean(body && body.clientHeight<140)
      : Boolean((list && list.clientHeight<128 && list.scrollHeight>list.clientHeight+1)
        || (egressHeight>0 && list && listAvailable<128 && list.scrollHeight>listAvailable+1)
        || (manualOpen && (body?.scrollHeight>body?.clientHeight+1||pop.scrollHeight>pop.clientHeight+1))
        || (body && body.clientHeight<140));
    if(needCompact){
      pop.classList?.toggle?.('is-compact-scroll',true);
      if(list)list.style.removeProperty?.('max-height');
    }else if(egressHeight>0 && list && listAvailable>0){
      // 主模型页签列表上限同时受 CSS 的 min(44dvh,310px) 约束，扣减出口栏后取更小值。
      const viewH=window.visualViewport?.height||window.innerHeight||0;
      const sheetMode=pop.classList?.contains?.('is-mobile-sheet')||(typeof isModelSheetViewport==='function'&&isModelSheetViewport());
      const cssCap=pop.dataset.popoverTab==='main'
        ? (sheetMode?Math.min(viewH*0.36,240):Math.min(viewH*0.44,310))
        : Math.min(viewH*0.56,360);
      list.style.maxHeight=`${Math.max(120,Math.min(listAvailable,cssCap))}px`;
    }else if(list){
      list.style.removeProperty?.('max-height');
    }
  }
  // 极简 Node VM 夹具的矩形可能省略 width/height：仅对缺失字段补最小尺寸，真实浏览器零值矩形保持原样。
  function rectWithSize(rect){
    if(!rect||typeof rect!=='object')return rect;
    // DOMRect 的几何字段在原型访问器上，展开会丢失；这里显式拷贝标准字段并仅补缺失尺寸。
    const num=value=>Number.isFinite(Number(value))?Number(value):0;
    const left=num(rect.left),top=num(rect.top);
    const width=rect.width===undefined||rect.width===null?1:num(rect.width);
    const height=rect.height===undefined||rect.height===null?1:num(rect.height);
    return {
      left,top,width,height,
      right:rect.right===undefined?left+width:num(rect.right),
      bottom:rect.bottom===undefined?top+height:num(rect.bottom),
      x:rect.x===undefined?left:num(rect.x),
      y:rect.y===undefined?top:num(rect.y)
    };
  }
  // 空白首屏下移让位时显式传入的已偏移矩形集合，供通用定位逻辑识别并避免重复补偿位移。
  const emptyShiftedRects = new WeakSet();
  // 关闭或离开空白首屏时清除让位状态，使输入区平滑回中且不残留 CSS 变量。
  function resetEmptyStagePopoverShift(){
    const stage=$('mainStage');
    if(!stage)return;
    stage.classList?.remove?.('is-empty-popover-open');
    stage.style?.removeProperty?.('--empty-popover-shift');
  }
  // 读取元素当前实时 Y 轴位移，兼容 DOMMatrix 与 matrix/matrix3d 字符串解析，避免动画中途重算时重复累加位移。
  function readCurrentTranslateY(el,fallbackStage){
    const fallback=parseFloat(fallbackStage?.style?.getPropertyValue?.('--empty-popover-shift'))||0;
    if(!el || typeof getComputedStyle!=='function')return fallback;
    let raw='';
    try{raw=getComputedStyle(el)?.transform;}catch(_){return fallback;}
    // 无真实样式的极简测试夹具可能不返回 transform 或返回 none，此时回退到阶段变量。
    if(raw==null || raw==='' || raw==='none')return fallback;
    const text=String(raw);
    if(typeof DOMMatrixReadOnly==='function'){
      try{
        const matrix=new DOMMatrixReadOnly(text);
        if(Number.isFinite(matrix.m42))return matrix.m42;
      }catch(_){}
    }
    const m3=text.match(/^matrix3d\(([^)]+)\)$/i);
    if(m3){
      const value=parseFloat(m3[1].split(',')[13]);
      if(Number.isFinite(value))return value;
    }
    const m2=text.match(/^matrix\(([^)]+)\)$/i);
    if(m2){
      const value=parseFloat(m2[1].split(',')[5]);
      if(Number.isFinite(value))return value;
    }
    return fallback;
  }
  // 清理定位属性与 CSS 变量，避免残留 !important 规则干扰后续锚点展开。
  function clearModelPopoverPlacementState(pop){
    if(!pop)return;
    pop.removeAttribute?.('data-responsive-placement');
    pop.removeAttribute?.('data-placement-dir');
    ['--model-top','--model-bottom','--model-room'].forEach(prop=>pop.style?.removeProperty?.(prop));
  }
  // 仅校准浮层内部标签栏与模型列表自身滚位，绝不调用会牵动外层 #modelPopover 的原生 scrollIntoView。
  function calibrateModelPopoverLocalScroll(pop){
    if(!pop)return;
    const align=(container,item)=>{
      if(!container||!item||!item.offsetParent)return;
      const box=container.getBoundingClientRect(),rect=item.getBoundingClientRect();
      if(rect.left<box.left)container.scrollLeft-=box.left-rect.left;
      else if(rect.right>box.right)container.scrollLeft+=rect.right-box.right;
      if(rect.top<box.top)container.scrollTop-=box.top-rect.top;
      else if(rect.bottom>box.bottom)container.scrollTop+=rect.bottom-box.bottom;
    };
    align(pop.querySelector('.model-tabs'),pop.querySelector('.model-tabs [aria-pressed="true"]'));
    align(pop.querySelector('.model-pop-list'),pop.querySelector('.model-pop-list [aria-current="true"]'));
  }
  function positionModelMenu(){
    if(!modelMenu)return;
    const pop=$('modelPopover');if(!pop)return;
    // 手机或平板竖屏底部抽屉态：直接贴底展示，不依赖可能隐藏的 #modelModeCombo rect。
    if(isModelSheetViewport()){
      resetEmptyStagePopoverShift();
      pop.classList?.add?.('is-mobile-sheet');
      const viewH=window.visualViewport?.height||window.innerHeight||0;
      Object.assign(pop.style,{
        left:'0px',right:'0px',bottom:'0px',top:'auto',width:'auto',maxWidth:'none',
        borderRadius:'16px 16px 0 0',maxHeight:Math.round(viewH*0.86)+'px'
      });
      // 底部抽屉态同步清理桌面锚点定位属性与三个 CSS 变量。
      clearModelPopoverPlacementState(pop);
      syncModelPopoverScroll();
      return;
    }
    pop.classList?.remove?.('is-mobile-sheet');
    ['right','width','maxWidth','borderRadius'].forEach(prop=>pop.style.removeProperty?.(prop));
    const combo=$('modelModeCombo')||$('modelChipBtn'),anchor=document.querySelector?.('.composer-island');
    const mobileTop=$('mobileTopModelBtn');
    const visible=el=>Boolean(el && (el.offsetParent!==null || el.getClientRects?.().length));
    // 锚点为 #mobileTopModelBtn 且处于桌面/平板宽屏时，按该顶栏按钮正常锚定；否则回落到输入框旁入口。
    if(mobileTop && visible(mobileTop) && (!visible(combo) || modelMenu.openedBy==='mobileTop' || modelMenu.openedBy==='mobileTopModelBtn')){
      resetEmptyStagePopoverShift();
      const rect=rectWithSize(mobileTop.getBoundingClientRect());
      clearModelPopoverPlacementState(pop);
      if(typeof placeComposerPopover==='function')placeComposerPopover(pop,rect,rect);
      syncModelPopoverScroll();
      return;
    }
    if(!combo||!anchor||typeof placeComposerPopover!=='function')return;
    const mainStage=$('mainStage');
    clearModelPopoverPlacementState(pop);
    const comboRect=rectWithSize(combo.getBoundingClientRect());
    if(mainStage?.classList?.contains?.('is-empty')){
      // 空白首屏：先临时解除高度限制测量原尺寸卡片自然高度，再让输入区纯 GPU 平滑下移让位。
      pop.style.removeProperty?.('max-height');
      pop.classList?.remove?.('is-compact-scroll');
      pop.querySelector?.('.model-pop-list')?.style?.removeProperty?.('max-height');
      const naturalPopH=pop.offsetHeight || Math.round(rectWithSize(pop.getBoundingClientRect())?.height || 0) || 480;
      // 舒适高度上限保证原尺寸控件零压缩并完整展示约 4.5~5 行模型，与在用会话完全一致；主审子做角色页签较高时也留足列表高度。
      const targetPopH=Math.min(naturalPopH,512);
      const inner=mainStage.querySelector?.('.composer-inner');
      const currentTy=readCurrentTranslateY(inner,mainStage);
      const rawIsland=rectWithSize(anchor.getBoundingClientRect());
      const rawCombo=rectWithSize(combo.getBoundingClientRect());
      // 扣除当前实时位移还原未偏移基准，确保动画中途切换模型页签重算时不会重复累加位移。
      const baseIslandTop=rawIsland.top-currentTy;
      const baseIslandBottom=rawIsland.bottom-currentTy;
      const baseComboTop=rawCombo.top-currentTy;
      const baseComboBottom=rawCombo.bottom-currentTy;
      const bounds=typeof popoverBounds==='function'?popoverBounds():{left:8,right:(window.innerWidth||1440)-8,top:62,bottom:(window.innerHeight||900)-8};
      const maxIslandBottom=Math.max(baseIslandBottom,bounds.bottom-8);
      const maxShift=Math.max(0,maxIslandBottom-baseIslandBottom);
      const unshiftedAvail=Math.max(0,(baseIslandTop-8)-bounds.top);
      const shiftY=Math.round(Math.min(maxShift,Math.max(0,targetPopH-unshiftedAvail)));
      mainStage.classList?.add?.('is-empty-popover-open');
      mainStage.style?.setProperty?.('--empty-popover-shift',shiftY+'px');
      const shiftedCombo={top:baseComboTop+shiftY,bottom:baseComboBottom+shiftY,left:rawCombo.left,right:rawCombo.right,width:rawCombo.width,height:rawCombo.height,x:rawCombo.left,y:baseComboTop+shiftY};
      const shiftedIsland={top:baseIslandTop+shiftY,bottom:baseIslandBottom+shiftY,left:rawIsland.left,right:rawIsland.right,width:rawIsland.width,height:rawIsland.height,x:rawIsland.left,y:baseIslandTop+shiftY};
      emptyShiftedRects.add(shiftedCombo);
      emptyShiftedRects.add(shiftedIsland);
      placeComposerPopover(pop,shiftedCombo,shiftedIsland);
      syncModelPopoverScroll();
      return;
    }
    resetEmptyStagePopoverShift();
    // 非空在用会话：保持原有组合按钮左对齐、输入岛顶部向上展开的定位完全不变。
    placeComposerPopover(pop,comboRect,rectWithSize(anchor.getBoundingClientRect()));
    syncModelPopoverScroll();
  }
  function closeModelMenu(opts = null){
    if(!modelMenu)return;
    const focus = opts === true;
    const popOpts = opts && typeof opts === 'object' ? opts : null;
    const wasFromMobileComposer = modelMenu?.openedBy === 'mobileComposerSheet';
    if(!popOpts?.fromPop && !popOpts?.keepOverlayStack){
      if(wasFromMobileComposer)window.CrewDeckOverlayNav?.remove?.('mobile-composer');
      else window.CrewDeckOverlayNav?.remove?.('model-popover');
    }
    const focusMode=modelMenu.tab==='subagent' || modelMenu.openedBy==='mode';
    modelMenu=null;modeMenu=null;
    // 关闭选模浮层时立即清除空首屏让位状态，输入区平滑回中且欢迎标题恢复显示。
    resetEmptyStagePopoverShift();
    const pop=$('modelPopover');
    if(pop){
      pop.hidden=true;pop.setAttribute('aria-hidden','true');
      pop.classList.remove('is-mobile-sheet');
      pop.removeAttribute?.('data-responsive-placement');
      pop.removeAttribute?.('data-placement-dir');
      ['left','right','bottom','top','width','maxWidth','borderRadius','maxHeight','--model-top','--model-bottom','--model-room'].forEach(prop=>pop.style.removeProperty?.(prop));
      pop.querySelector('.mp-egress-section')?.remove();
    }
    $('modePopover')?.setAttribute('hidden','');
    $('modelChipBtn')?.setAttribute('aria-expanded','false');
    $('modeChipBtn')?.setAttribute('aria-expanded','false');
    $('mobileTopModelBtn')?.setAttribute('aria-expanded','false');
    if(focus)$(focusMode?'modeChipBtn':'modelChipBtn')?.focus();
  }
  function commitModel(engine,model,effort,accountMode=modelMenu?.accountMode || 'auto',account=modelMenu?.account || ''){
    Object.assign(state,{selectedEngine:engine,selectedModel:model,selectedEffort:effort,
      selectedAccountMode:accountMode,selectedAccount:accountMode==='fixed'?account:''});
    rememberModelChoice();syncControlsUI();closeModelMenu(true);
    if(isConversationRunning())showToast('模型选择将在下一轮生效');
  }
  // 按当前思考档位为目标模型就近匹配可用档位，切换模型时保留用户的思考深度偏好。
  function pickGroupOption(group,targetLevel){
    const opts=group?.options||[];
    if(!opts.length)return {id:group?.id||'',level:''};
    const exact=opts.find(opt=>(opt.level||'')===(targetLevel||''));
    if(exact)return exact;
    if(!targetLevel)return group.current||opts[0];
    const targetIdx=depthOrder.indexOf(targetLevel);
    if(targetIdx<0)return group.current||opts[0];
    return opts.slice().sort((a,b)=>Math.abs(depthOrder.indexOf(a.level||'')-targetIdx)-Math.abs(depthOrder.indexOf(b.level||'')-targetIdx))[0]||opts[0];
  }
  function hideModelDepth(){
    const pop=$('modelPopover');
    pop?.querySelector?.('.depth-menu')?.remove();
    pop?.querySelector?.('[aria-expanded="true"]')?.setAttribute('aria-expanded','false');
  }
  // 点击顶部横向思考深度胶囊：立即同步当前档位偏好，/effort 快捷入口则直接提交收起。
  function applyModelDepth(parentIdx,levelIdx){
    const item=modelMenu?.groups?.[Number(parentIdx)], opt=item?.options?.[Number(levelIdx)];
    if(!item || !opt)return;
    const nextEffort=item.grouped?'':(opt.level||'');
    if(modelMenu.effortOnly){
      commitModel(modelMenu.engId,opt.id,nextEffort);
      return;
    }
    item.current=opt;
    modelMenu.activeLevel=opt.level||'';
    Object.assign(state,{selectedEngine:modelMenu.engId,selectedModel:opt.id,selectedEffort:nextEffort,
      selectedAccountMode:modelMenu.accountMode,selectedAccount:modelMenu.accountMode==='fixed'?modelMenu.account:''});
    rememberModelChoice();
    syncControlsUI();
    modelMenu.snapshot=modelMenuSnapshot(modelMenu.engId);
    const pop=$('modelPopover');
    pop?.querySelectorAll?.('.model-depth-pill').forEach((btn,idx)=>{
      btn.setAttribute('aria-pressed',String(idx===Number(levelIdx)));
    });
    const mark=pop?.querySelector?.(`.model-opt-row[data-group="${Number(parentIdx)}"] small`);
    if(mark)mark.textContent=(opt.level?`${depthName(opt.level)} · `:'')+'✓';
  }
  function openEffortSheet(){openModelSheet(state.selectedEngine,true);}
  // 快照纳入当前权限模式与有效子代理摘要：模式切换或本会话临时覆盖后浮层立即失效重绘。
  function modelMenuSnapshot(engine){
    const spec=coworkEngineSpecs().find(row=>row.id===engine) || state.engines.find(row=>row.id===engine), group=engineGroup(engine);
    const meta=defaultAccountMeta(engine);
    // C 路能力以 typeof 守卫按需取用，保证局部单测环境不抛 ReferenceError。
    const subagentSummary=typeof subagentShortSummary==='function'?subagentShortSummary():'';
    // 临时出口选择或固定接管态变化时，出口固定栏必须同步失效重绘。
    const effectiveExit=typeof resolveEffectiveExitInfo==='function'
      ? resolveEffectiveExitInfo(engine || state.selectedEngine,state.selectedExit)
      : null;
    return JSON.stringify([
      state.selectedEngine,state.selectedModel,state.selectedEffort,state.selectedAccountMode,state.selectedAccount,state.uiPrefs.show_unauth_engines,
      state.permissionMode || 'auto',subagentSummary,
      state.selectedExit || 'auto',effectiveExit?.id || '',effectiveExit?.locked === true,
      // 原生直通开关或目标主模型变化时，让模型浮层摘要立即失效重绘。
      state.uiPrefs.agy_native_orchestrator!==false,
      typeof agyNativeOrchestratorTarget==='function'?agyNativeOrchestratorTarget()?.model || '':'',
      nativeCliEngines().map(row=>[row.id,row.logged_in]),group.active,group.active_site,
      group.site_active_ids,
      meta?.display_label,meta?.provider_name,meta?.duplicate_of,
      group.items.map(row=>[row.id,row.name,row.site||'',Boolean(gatewayAccountBinding(engine,row.id))]),
      spec?.site,spec?.default_model,spec?.efforts,spec?.preset_models?.map(row=>[row.id,row.label,row.tag||'',row.efforts]),
      spec?.site_models?.International?.map(row=>typeof row==='string'?row:(row?.id ?? row?.model ?? row?.name ?? '')),
      // 主模型账号锁与账号选择器展开态决定状态条渲染，变化时浮层需立即重绘。
      lockedMainAccount(engine),state.gatewayModelEfforts?.[engine],
      Boolean(modelMenu?.accountPickerOpen && (modelMenu?.tab==='subagent' || modelMenu?.engId === engine))
    ]);
  }

  // 模型与执行模式浮层共享导航头：仅从手机「输入与工具」进入时展示 ← 返回，始终保留明确关闭按钮。
  function renderModelSheetNavHtml() {
    if (modelMenu?.openedBy === 'mobileComposerSheet') {
      return `<div class="model-sheet-nav"><div class="model-sheet-nav-lead"><button type="button" class="overlay-back-btn" data-model-back="1" aria-label="返回输入与工具">← 返回</button><span class="model-sheet-nav-title">模型与执行模式</span></div><button type="button" class="overlay-close-btn dialog-close-btn" data-model-close="1" aria-label="关闭">✕</button></div>`;
    }
    return `<div class="model-sheet-nav"><div class="model-sheet-nav-lead"><span class="model-sheet-nav-title">模型与执行模式</span></div><button type="button" class="overlay-close-btn dialog-close-btn" data-model-close="1" aria-label="关闭">✕</button></div>`;
  }

  // 两个入口共用同一浮层：顶部执行模式固定；仅主审子做展示双角色页签，其余模式直接展示单页主模型列表。
  function renderUnifiedModelPopover(tab,bodyHtml,footerHtml){
    const pop=$('modelPopover'),isDelegate=state.permissionMode==='delegate';
    const activeTab=isDelegate?tab:'main',sameTab=pop.dataset.popoverTab===activeTab;
    // 同页签重绘前同时记住外层与正文滚位，避免布局模式切换后点击控件导致滚动位置归零。
    const popScroll=sameTab?pop.scrollTop:0;
    const bodyScroll=sameTab?(pop.querySelector('.model-mode-body')?.scrollTop ?? 0):0;
    const mode=state.permissionMode,nativeOrch=isDelegate&&typeof agyNativeOrchestratorTarget==='function'?agyNativeOrchestratorTarget():null;
    const labels=typeof modeLabels==='undefined'?{auto:'读写执行',plan:'只读规划',delegate:'主审子做'}:modeLabels;
    const descs=typeof modeDescriptions==='undefined'?{auto:'当前主模型直接读写工作区并执行命令',plan:'仅分析与输出方案，所有写入操作与子代理均锁定只读',delegate:'主对话负责方案与只读审查，编码与验证委派给下方执行子代理'}:modeDescriptions;
    let roleHeaderHtml='';
    if(isDelegate){
      const reviewerDepth=typeof displayedDepth==='function'?(displayedDepth(state.selectedEngine,state.selectedModel,state.selectedEffort)||'默认'):'默认';
      const engineTitle=typeof agentName==='function'?agentName(state.selectedEngine):(state.selectedEngine||'当前引擎');
      const reviewerAccount=state.selectedAccountMode==='fixed'?state.selectedAccount:(state.selectedAccountMode==='auto'?'':lockedMainAccount(state.selectedEngine));
      const reviewerSpec=reviewerAccount&&typeof subagentAccountSpec==='function'?subagentAccountSpec(state.selectedEngine,reviewerAccount):getEngineSpec(state.selectedEngine);
      const reviewerModel=compactRoleModelLabel(state.selectedEngine,state.selectedModel,reviewerSpec);
      const reviewer=`${engineTitle} · ${reviewerModel} · ${reviewerDepth}`;
      const reviewerTitle=`${engineTitle} · ${state.selectedModel||'默认模型'} · ${reviewerDepth}`;
      const threadScoped=typeof hasThreadSubagentOverride==='function'&&hasThreadSubagentOverride();
      const subOptions=typeof subagentOptions==='function'?subagentOptions():null;
      const subEngine=subOptions?.default_subagent||state.defaultSubagent||'';
      const subModel=subOptions?.default_subagent_model||'默认模型';
      const subAccount=subOptions?.default_subagent_account||'';
      const subSpec=subAccount&&typeof subagentAccountSpec==='function'?subagentAccountSpec(subEngine,subAccount):getEngineSpec(subEngine);
      const subDepth=subOptions&&typeof displayedDepth==='function'?(displayedDepth(subEngine,subModel,subOptions.default_subagent_effort)||'默认'):'默认';
      const subParts=typeof subagentDisplay==='function'?subagentDisplay(subEngine,subAccount,{locked:subOptions?.default_subagent_account_locked}):[engineTitle];
      const compactSubSummary=[...subParts,compactRoleModelLabel(subEngine,subModel,subSpec),subDepth].join(' · ');
      const subSummary=nativeOrch?'Antigravity 原生编排 · '+nativeOrch.short:compactSubSummary;
      const fullSubSummary=nativeOrch?'Antigravity 原生编排 · '+nativeOrch.short:[...subParts,subModel,subDepth].join(' · ');
      const subTitle=fullSubSummary+(threadScoped?' · 本会话':'');
      const sameConfig=typeof isSameReviewerExecutor==='function'&&isSameReviewerExecutor();
      roleHeaderHtml=`<div class="model-role-tabs" role="tablist" aria-label="模型角色"><button type="button" role="tab" data-popover-tab="main" aria-selected="${activeTab==='main'}"><span>主审对话</span><small title="${escapeHtml(reviewerTitle)}">${escapeHtml(reviewer)}</small></button><button type="button" role="tab" data-popover-tab="subagent" aria-selected="${activeTab==='subagent'}"><span>执行子代理${threadScoped?'<em class="model-role-scope">本会话</em>':''}</span><small title="${escapeHtml(subTitle)}">${escapeHtml(subSummary)}</small></button></div>${nativeOrch?`<div class="mode-native-orch-banner"><span>已直通 Antigravity 原生 ${escapeHtml(nativeOrch.label)} · 同上下文热切</span><button type="button" data-disable-native-orch>改用子进程</button></div>`:''}${sameConfig?'<div class="mode-same-alert"><span>主审与子代理配置相同，可换更快模型</span><button type="button" data-switch-auto>切读写执行</button></div>':''}`;
    }else if(descs[mode]){
      roleHeaderHtml=`<p class="mode-description mode-head-desc">${escapeHtml(descs[mode])}</p>`;
    }
    pop.innerHTML=`<div class="model-mode-head is-tight-header">${renderModelSheetNavHtml()}<div class="mode-segments" role="group" aria-label="执行模式">${Object.entries(labels).map(([key,title])=>`<button type="button" data-mode="${key}" aria-pressed="${key===mode}">${title}</button>`).join('')}</div>${roleHeaderHtml}</div><div class="model-mode-body" data-popover-panel="${activeTab}">${bodyHtml}</div>${footerHtml}`;
    pop.dataset.popoverTab=activeTab;pop.hidden=false;pop.setAttribute('aria-hidden','false');$('modePopover')?.setAttribute('hidden','');
    // 非主模型页签（含子代理）重绘时清理主对话出口固定栏，避免误挂残留。
    if(activeTab!=='main')pop.querySelector('.mp-egress-section')?.remove();
    // 手机顶栏模型入口沿用模式胶囊的展开态口径，保证移动端入口高亮与桌面一致。
    const expandMode=isDelegate ? activeTab==='subagent' : (modelMenu?.openedBy==='mode' || modelMenu?.openedBy==='mobileTopModelBtn' || modelMenu?.openedBy==='mobileTop');
    $('modelChipBtn')?.setAttribute('aria-expanded',String(!expandMode));
    $('modeChipBtn')?.setAttribute('aria-expanded',String(expandMode));
    $('mobileTopModelBtn')?.setAttribute('aria-expanded','true');
    positionModelMenu();
    syncModelPopoverScroll();
    const body=pop.querySelector('.model-mode-body');
    pop.scrollTop=popScroll;
    if(body)body.scrollTop=bodyScroll;
  }
  function switchModelPopoverTab(tab){
    const nextTab=state.permissionMode==='delegate' && tab==='subagent' ? 'subagent' : 'main';
    if(!modelMenu){openModelSheet(state.selectedEngine,false,nextTab);return;}
    if(nextTab==='subagent'){
      // 从主模型页签切入执行子代理页签时默认直接外露账号胶囊；已在本页签内保留用户收起/展开态。
      // 由主模型入口（而非模式入口）打开时沿用主账号面板的收起态，避免切号后子代理账号排突然弹开。
      if(modelMenu.tab!=='subagent' && !modelMenu.openedFromModel)modelMenu.accountPickerOpen=true;
      modelMenu.tab='subagent';modeMenu=modelMenu;
      // 切到子代理页签立即清理主对话出口固定栏，子代理仅保留只读「子代理出口」信息。
      $('modelPopover')?.querySelector('.mp-egress-section')?.remove();
      if(!modeMenu.rows)loadModeHarnesses(modeMenu);
      renderModePopover();
    }else{
      const keepOpenedBy=modelMenu.openedBy||'model';
      modeMenu=null;openModelSheet(modelMenu.engId,false,'main',keepOpenedBy);
    }
  }
  function openModelSheet(tabEngine,expand=false,tab='main',openedBy=modelMenu?.openedBy||'model'){
    closeMeter();
    const hadModelMenu=Boolean(modelMenu),prevMenuEngine=modelMenu?.engId,prevMenuTab=modelMenu?.tab;
    let requested=typeof tabEngine==='string'?tabEngine:state.selectedEngine;
    if(isCoworkEngine(requested) && !coworkEngineSpecs().some(row=>row.id===requested))requested=state.selectedEngine;
    const {engine:engId}=isCoworkEngine(requested)?{engine:requested}:restoreCliChoice(requested);
    const pop=$('modelPopover'),native=[...coworkEngineSpecs(),...nativeCliEngines().filter(row=>!isCoworkEngine(row.id))];
    const nativeSpec=native.find(row=>row.id===engId) || {id:engId};
    const saved=engId===state.selectedEngine?{model:state.selectedModel,effort:state.selectedEffort,account_mode:state.selectedAccountMode,account:state.selectedAccount}:state.uiPrefs.engine_models?.[engId]||{};
    const accountMode=saved.account_mode || (lockedMainAccount(engId)?'fixed':'auto');
    const lockedAccount=accountMode==='fixed'?(saved.account || lockedMainAccount(engId)):'';
    const account=lockedAccount || engineGroup(engId).active;
    // 异构渠道按当前账号目录渲染，避免全局账号已切换但引擎快照仍是另一渠道时串模型。
    const spec=hasHeterogeneousGatewayAccounts(engId)?subagentAccountSpec(engId,account):nativeSpec;
    let models=[...(spec.preset_models||[])], binding=gatewayAccountBinding(engId,account);
    // WorkBuddy 国际站槽位优先取站点模型目录，并剔除中国站专属模型防止跨站错配。
    const intlModels=workbuddyInternationalModelList(engId,account,spec,models);
    if(intlModels)models=intlModels;
    const nextTab=state.permissionMode==='delegate' && tab==='subagent' ? 'subagent' : 'main';
    // 记录本次浮层是否由模型入口打开：模式入口默认外露子代理账号排，模型入口保持收起态。
    const openedFromModel=openedBy==='mode'?Boolean(modelMenu?.openedFromModel):true;
    // 子代理页签默认展开账号选择器并保留当前展开态；主模型页签维持默认折叠与换引擎重置。
    const accountPickerOpen=nextTab==='subagent'
      ? (modelMenu?.engId===engId ? modelMenu?.accountPickerOpen!==false : true)
      : Boolean(modelMenu?.tab==='main'&&modelMenu?.accountPickerOpen && modelMenu?.engId===engId);
    let selected=validAccountModel(spec,stableDroidModel(engId,account,saved.model),binding);
    const wbIntlAccount=settingsUiWorkbuddyIntl(engId) || (engId==='workbuddy' && workbuddyAccountSite(engId,account)==='International');
    if(wbIntlAccount && (isWorkbuddyChinaOnlyModel(selected) || (models.length && !models.some(item=>String(item.id)===String(selected))))){
      selected=workbuddyCompatibleDefaultModel(engId,account,spec) || (models.find(item=>!isWorkbuddyChinaOnlyModel(item.id))?.id) || selected;
      if(state.selectedEngine===engId && state.selectedModel===saved.model){
        state.selectedModel=selected;
        state.selectedEffort='';
      }
    }
    // 已失效的网关模型不能冒充当前原生账号的已选项，回落到该账号自己的默认模型。
    if(!models.some(item=>item.id===selected)&&isForeignGatewayModel(engId,account,selected))selected=spec.default_model||'';
    if(!models.some(model=>model.id===selected))models.unshift({id:selected,label:selected||'默认模型'});
    const groups=groupEngineModels(engId,models,spec), all=Boolean(modelMenu?.all);
    const engines=native.filter(engine=>all || state.uiPrefs.show_unauth_engines || engine.logged_in===true || [engId,state.selectedEngine].includes(engine.id));
    const hiddenCount=native.length-engines.length;
    const recent=(state.uiPrefs.recent_models||[]).filter(item=>{
      const row=engines.find(engine=>engine.id===item.engine);
      if(!row)return false;
      if(item.account_mode==='fixed')return engineGroup(item.engine).items.some(account=>account.id===item.account);
      return !row.gateway_binding || row.preset_models?.some(model=>model.id===item.model);
    }).slice(0,3);
    const rows=groups.map((group,index)=>{
      const active=group.id===selected || group.options.some(option=>option.id===selected);
      group.current=group.options.find(option=>group.grouped?option.id===selected:active && option.level===(saved.effort||''))||group.options[0];
      const adjustable=group.options.some(opt=>opt.level),level=group.current?.level;
      const rightMark=active?(adjustable && level?`${escapeHtml(depthName(level))} · ✓`:'✓'):'';
      const rateBadgeClass=group.rate?(String(group.rate).startsWith('免费')?' is-free':String(group.rate).startsWith('付费')?' is-paid':''):'';
      return `<button type="button" class="model-opt-row" data-group="${index}" data-mod-search="${escapeHtml([group.label,group.id,group.search||'',group.tag||'',group.rate||'',...group.options.map(opt=>opt.id)].join(' ').toLowerCase())}" title="${escapeHtml(group.tag||group.id)}" aria-current="${active}"><span>${escapeHtml(group.label)}${group.rate?` <span class="model-rate-badge mono${rateBadgeClass}">${escapeHtml(group.rate)}</span>`:''}</span><small>${rightMark}</small></button>`;
    }).join('');
    const activeIdx=Math.max(0,groups.findIndex(group=>group.id===selected || group.options.some(option=>option.id===selected)));
    const activeGroup=groups[activeIdx];
    const activeLevel=activeGroup?.current?.level || saved.effort || '';
    modelMenu={engId,account,accountMode,groups,all,recent,activeLevel,effortOnly:Boolean(expand),accountPickerOpen,openedBy,openedFromModel,tab:nextTab,snapshot:''};
    modelMenu.snapshot=modelMenuSnapshot(engId);
    const tabs=engines.map(engine=>`<button type="button" data-model-tab="${escapeHtml(engine.id)}" aria-pressed="${engine.id===engId}"><i class="live-dot ${engine.logged_in?'is-ok':'is-warn'}"></i>${escapeHtml(shortTabTitle(engine.id))}</button>`).join('');
    const accounts=renderCliAccountChoices(engId,account,'model-account',{expanded:accountPickerOpen,lockedAccount,lockSource:lockedAccount?'main':'',model:selected});
    const depthBarHtml=activeGroup?.options.some(opt=>opt.level)
      ? `<div class="model-depth-bar" role="group" aria-label="思考深度"><span class="model-depth-lbl">思考</span><div class="model-depth-pills">${activeGroup.options.map((option,index)=>`<button type="button" class="model-depth-pill" data-level="${index}" data-parent="${activeIdx}" aria-pressed="${option===activeGroup.current}">${escapeHtml(depthName(option.level)||'默认')}</button>`).join('')}</div></div>`
      : activeGroup
        ? '<div class="model-depth-bar is-fixed-depth" role="group" aria-label="思考深度"><span class="model-depth-lbl">思考</span><small class="mode-depth-fixed">该模型固定深度</small></div>'
        : '';
    const footerHtml=hiddenCount
      ? `<footer><span>已隐藏 ${hiddenCount} 个未登录项</span><button type="button" data-all-models>临时展开</button><button type="button" data-settings="auth">管理模型与账号 →</button></footer>`
      : `<footer><button type="button" class="is-full" data-settings="auth">管理模型与账号 →</button></footer>`;
    const bodyHtml=`<div class="model-tabs">${tabs}</div>${accounts}${depthBarHtml}${recent.length?`<div class="model-recent">最近常用 ${recent.map((item,index)=>{
      // 限制单芯片最大宽度配合省略号，title 保留完整模型名，避免长名称在右边缘被硬截断。
      const recentLabel=formatRecentModelLabel(item);
      return `<button type="button" class="model-recent-chip" data-recent="${index}" title="${escapeHtml(recentLabel)}" style="max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(recentLabel)}</button>`;
    }).join('')}</div>`:''}${!spec.logged_in?`<div class="model-auth">尚未授权 <button type="button" data-auth-action="${escapeHtml(engId)}">去授权</button></div>`:''}${groups.length>6?'<input id="modelFilterInp" class="clean-input" type="search" autocomplete="off" spellcheck="false" placeholder="搜索模型" aria-label="搜索模型">':''}<div class="model-pop-list">${rows}<div class="model-empty-hint" hidden>无匹配模型</div></div><details class="manual-model"><summary>输入模型 ID</summary><form id="customModelForm"><input id="customModelInp" required class="clean-input" aria-label="模型 ID" placeholder="模型 ID"><button data-custom-eng="${escapeHtml(engId)}">使用</button></form></details>`;
    modelMenu.hiddenCount=hiddenCount;
    closeSheet();
    const pushModelOverlay = () => {
      const fromMobileComposer = modelMenu?.openedBy === 'mobileComposerSheet';
      window.CrewDeckOverlayNav?.push?.('model-popover', () => {
        closeModelMenu({ fromPop: true });
        if (fromMobileComposer && typeof openMobileComposerSheet === 'function') openMobileComposerSheet({ fromPop: true });
      });
    };
    if(nextTab==='subagent'){
      modelMenu.tab='subagent';modeMenu=modelMenu;modelMenu.rows ||= harnessRows;
      renderModePopover();loadModeHarnesses(modelMenu);
      // 新打开或切换引擎/页签时外层浮层滚位归零，保证顶部模式、角色页签与账号栏完整可见。
      if(pop && (!hadModelMenu || prevMenuEngine!==engId || prevMenuTab!=='subagent'))pop.scrollTop=0;
      pushModelOverlay();
      return;
    }
    modelMenu.tab='main';modeMenu=null;renderUnifiedModelPopover('main',bodyHtml,footerHtml);
    pushModelOverlay();
    if(modelAccountSwitch?.engine===engId)setModelAccountBusy(pop,true);
    const filterInp=pop.querySelector('#modelFilterInp'),row=pop.querySelector('[aria-current="true"]'),depthBtn=pop.querySelector('.model-depth-pill[aria-pressed="true"]');
    // /effort 优先聚焦思考档位；桌面端聚焦搜索框便于输入筛选；触屏聚焦当前模型行。
    if(expand && depthBtn && !isTouchLayout())depthBtn.focus({preventScroll:true});
    else if(filterInp && !isTouchLayout())filterInp.focus({preventScroll:true});
    else row?.focus({preventScroll:true});
    syncModelPopoverScroll();
    calibrateModelPopoverLocalScroll(pop);
    // 新打开或切换引擎/页签时显式确保外层滚位为 0；仅列表自身滚位承担选中行定位。
    if(!hadModelMenu || prevMenuEngine!==engId || prevMenuTab!=='main')pop.scrollTop=0;
  }
  let modelAccountSwitch=null;
  function setModelAccountBusy(pop,busy){
    const choices=pop.querySelector('.cli-account-choices');
    choices?.setAttribute('aria-busy',String(busy));
    choices?.querySelectorAll('button').forEach(button=>{button.disabled=busy;});
    const status=choices?.querySelector('[role=status]');
    if(status)status.textContent=busy?'正在切换账号…':'';
  }

  // 解锁指定引擎的主模型账号锁：提交空串让后端删除锁键，并同步刷新浮层与设置页。
  function rememberMainAccount(engine,mode,account){
    if(engine===state.selectedEngine){
      state.selectedAccountMode=mode;
      state.selectedAccount=mode==='fixed'?account:'';
      const targetAccount=mode==='fixed'?account:(engineGroup(engine)?.active||'');
      if((settingsUiWorkbuddyIntl(engine) || (engine==='workbuddy' && workbuddyAccountSite(engine,targetAccount)==='International')) && isWorkbuddyChinaOnlyModel(state.selectedModel)){
        const targetSpec=subagentAccountSpec(engine,targetAccount || account);
        state.selectedModel=workbuddyCompatibleDefaultModel(engine,targetAccount || account,targetSpec) || state.selectedModel;
        state.selectedEffort='';
      }else if(mode==='fixed'){
        const spec=subagentAccountSpec(engine,account);
        if(state.selectedModel&&!spec.preset_models?.some(row=>row.id===state.selectedModel)){
          if(gatewayAccountBinding(engine,account)||isForeignGatewayModel(engine,account,state.selectedModel)){
            state.selectedModel=spec.default_model||'';
            state.selectedEffort='';
          }
        }
      }
      rememberModelChoice();
    }else{
      const saved=state.uiPrefs.engine_models?.[engine]||{};
      saveUiPrefs({engine_models:{[engine]:{...saved,account_mode:mode,account:mode==='fixed'?account:''}}});
    }
  }
  function unlockModelAccount(engine){
    const eng=String(engine || '').trim();
    if(!eng)return;
    const patch={account_locks:{[eng]:''}};
    // 跨引擎且已有独立子代理锁时一并解锁，避免残留锁继续把子代理钉在原账号。
    if(eng!==state.selectedEngine && state.uiPrefs?.subagent_account_locks?.[eng]){
      patch.subagent_account_locks={[eng]:''};
    }
    saveUiPrefs(patch);
    rememberMainAccount(eng,'auto','');
    if(modelMenu?.engId===eng){
      modelMenu.accountPickerOpen=false;
      openModelSheet(eng);
    }
    try{if(typeof syncModeChip==='function')syncModeChip();}catch(_){}
    try{if(typeof refreshAuthAccounts==='function')refreshAuthAccounts(eng);}catch(_){}
    try{if(typeof usageVisible==='function'&&usageVisible()&&typeof redrawUsageView==='function')redrawUsageView();}catch(_){}
    showToast('已恢复自动选号');
  }

  async function switchModelAccount(account,{lock=true}={}){
    if(!modelMenu || modelAccountSwitch)return;
    const {engId:engine}=modelMenu, pop=$('modelPopover');
    // 「自动（推荐）」等价于解除该引擎的主模型锁，不再请求切号接口。
    if(account==='__auto__'){unlockModelAccount(engine);return;}
    // 点击当前已在用的账号时只需写入锁定意图，不必再让后端做一次空切号。
    if(engineGroup(engine).active===account){
      saveUiPrefs({account_locks:{[engine]:account},
        ...(engine!==state.selectedEngine && state.uiPrefs?.subagent_account_locks?.[engine] ? {subagent_account_locks:{[engine]:account}} : {})});
      rememberMainAccount(engine,'fixed',account);
      modelMenu.accountPickerOpen=false;
      openModelSheet(engine);
      try{if(typeof syncModeChip==='function')syncModeChip();}catch(_){}
      try{if(typeof refreshAuthAccounts==='function')refreshAuthAccounts(engine);}catch(_){}
      try{if(typeof usageVisible==='function'&&usageVisible()&&typeof redrawUsageView==='function')redrawUsageView();}catch(_){}
      showToast('已锁定账号「'+accountName(engine,account)+'」');
      return;
    }
    const request=modelAccountSwitch={engine,account};
    setModelAccountBusy(pop,true);
    let succeeded=false;
    try{
      // 带上当前主引擎与锁定意图，便于后端按主子账号关系反向同步子代理账号偏好与锁定表
      const group=await apiFetch(accountUrl(engine)+'/switch',{method:'POST',body:JSON.stringify({account,main_engine:state.selectedEngine || '',lock:Boolean(lock)})});
      // 后端未回传权威偏好时本地兜底写入锁定，保证浮层与设置页立即同步。
      if(!group || typeof group.ui_prefs!=='object' || Array.isArray(group.ui_prefs))saveUiPrefs({account_locks:{[engine]:account}});
      // 仅切换活跃账号，不改变该账号真实限流状态；由 accountChanged 统一刷新引擎与用量。
      const refresh=accountChanged(engine,group,{syncSubagentFromSwitch:true});
      if(gatewayAccountCatalog(engine,account) || nativeAccountCatalogs.has(engine)){
        void refresh;
      }else if(!await refresh){
        throw new Error('账号已切换，模型目录刷新失败，请在设置中刷新状态');
      }
      rememberMainAccount(engine,lock?'fixed':'auto',account);
      succeeded=true;
    }catch(error){
      showToast(error.message || '切换账号失败');
    }finally{
      if(modelAccountSwitch===request)modelAccountSwitch=null;
      if(succeeded){
        if(modelMenu?.engId===engine){
          // 切号成功即收起账号选择器并重绘浮层，状态条回到「已锁定」。
          modelMenu.accountPickerOpen=false;
          openModelSheet(engine);
          try{if(typeof syncModeChip==='function')syncModeChip();}catch(_){}
          try{if(typeof usageVisible==='function'&&usageVisible()&&typeof redrawUsageView==='function')redrawUsageView();}catch(_){}
        }
        showToast('已切换并锁定账号「'+accountName(engine,account)+'」');
      }else if(modelMenu?.engId===engine){
        setModelAccountBusy(pop,false);
        pop.querySelector('[data-model-account][aria-pressed="true"]')?.focus({preventScroll:true});
      }
    }
  }

  function bindModelMenu(){
    const pop=$('modelPopover');
    pop.addEventListener('click',event=>{
      const backButton=event.target.closest('[data-model-back]');
      if(backButton){
        event.preventDefault();
        window.CrewDeckOverlayNav?.removeTopIf?.('model-popover');
        closeModelMenu({ keepOverlayStack: true });
        if (typeof openMobileComposerSheet === 'function') openMobileComposerSheet({ fromBack: true });
        return;
      }
      const closeButton=event.target.closest('[data-model-close]');
      if(closeButton){
        event.preventDefault();
        closeModelMenu();
        return;
      }
      const button=event.target.closest('button');if(!button)return;
      // 顶部执行模式与角色页签由统一浮层监听处理，避免模型监听器提前关闭弹窗。
      if(button.closest('.model-mode-head')||modelMenu?.tab==='subagent')return;
      const {modelTab,modelAccount,group,level,parent}=button.dataset;
      // 账号栏「锁定 / 更换 / 单独锁定」只切换选择器展开态，保持浮层打开。
      if(button.dataset.accountPickerToggle==='model-account'){
        if(!modelMenu)return;
        modelMenu.accountPickerOpen=!modelMenu.accountPickerOpen;
        openModelSheet(modelMenu.engId);
        syncModelPopoverScroll();
        return;
      }
      // 「恢复自动」直接清除该引擎的主账号锁，同样保持浮层打开。
      if(button.dataset.accountUnlock==='model-account'){
        if(!modelMenu)return;
        unlockModelAccount(modelMenu.engId);
        return;
      }
      if(modelAccount){void switchModelAccount(modelAccount,{lock:true});return;}
      if(modelAccountSwitch?.engine===modelMenu?.engId && (group!==undefined || level!==undefined || button.dataset.recent!==undefined))return;
      if(button.hasAttribute('data-all-models')){modelMenu.all=true;openModelSheet(modelMenu.engId);return;}
      if(button.dataset.settings){closeModelMenu();openSettingsSheet(button.dataset.settings);return;}
      if(button.dataset.recent!==undefined){const item=modelMenu.recent[button.dataset.recent];commitModel(item.engine,stableDroidModel(item.engine,item.account||engineGroup(item.engine).active,item.model),item.effort||'',item.account_mode||'',item.account||'');return;}
      if(modelTab){openModelSheet(modelTab);return;}
      if(level!==undefined){applyModelDepth(parent,level);return;}
      if(group!==undefined){
        const item=modelMenu.groups[Number(group)];
        if(!item)return;
        const opt=pickGroupOption(item,modelMenu.activeLevel);
        commitModel(modelMenu.engId,item.grouped?opt.id:item.id,item.grouped?'':(opt.level||''));
        return;
      }
      if(!button.closest('form'))closeModelMenu();
    });
    // 输入筛选与 Enter 快捷选模统一在 90_events_init.js 的委托监听中处理，避免重复绑定。
    pop.addEventListener('toggle',syncModelPopoverScroll,true);
    document.addEventListener('pointerdown',event=>{
      const target=event.target;
      // 顶栏模型按钮与输入框入口均在白名单内，避免点击入口先被外点关闭再触发切换。
      const keepOpen=pop.contains(target)
        || $('modelModeCombo')?.contains(target)
        || $('modelChipBtn')?.contains(target)
        || $('modeChipBtn')?.contains(target)
        || $('mobileTopModelBtn')?.contains(target);
      if(!keepOpen)closeModelMenu();
    });
    document.addEventListener('keydown',event=>{if(modelMenu&&event.key==='Escape'){event.stopImmediatePropagation();closeModelMenu(true);}},true);
    window.addEventListener('resize',()=>{if(modelMenu)positionModelMenu();});
    // 手机顶栏模型入口与出口接管拦截统一由 90_events_init.js 的单一权威监听处理，避免重复绑定导致双触发/双 toast。
  }

  function exitContent(forPty = false) {
    const items = forPty ? state.exits.filter((x) => x.id !== 'auto') : state.exits;
    const directId = typeof defaultDirectExitId === 'function' ? defaultDirectExitId() : 'oracle_sg';
    // 非终端面板严格按真实生效出口展示高亮，并读取固定接管态用于顶部提示与点击拦截标记。
    const effective = forPty
      ? null
      : (typeof resolveEffectiveExitInfo === 'function'
        ? resolveEffectiveExitInfo(state.selectedEngine || '', state.selectedExit)
        : null);
    const currentId = forPty ? state.ptyExitId : (effective?.id || state.selectedExit);
    const currentInfo = forPty
      ? { id: currentId, exit: state.exits.find((x) => x.id === currentId) || null }
      : (effective || { id: currentId, exit: state.exits.find((x) => x.id === currentId) || null });
    const currentExit = currentInfo?.exit || null;
    const currentIsDirect = currentExit ? currentExit.mode === 'direct' : currentInfo?.id === directId;
    const locked = !forPty && effective?.locked === true;
    const scopeHint = forPty
      ? '对新建终端连接生效；已建立的终端会话不会被重路由'
      : '仅对当前对话生效（新对话默认沿用上次选择）';
    const protectionHint = currentIsDirect
      ? '当前为本机直连出网（低延迟）'
      : '代理保护已启用，线路异常时自动阻断连接以防直连泄露';

    const listHtml = items.map((ex) => {
      const sel = currentId === ex.id;
      const overridden = locked && !sel;
      const dotCls = typeof exitProbeDotClass === 'function' ? exitProbeDotClass(ex) : 'live-dot';
      const displayName = typeof exitDisplayName === 'function'
        ? exitDisplayName(ex)
        : (ex.id === 'auto' ? '智能分流' : (ex.name || ex.id));
      let sub;
      if (ex.id === 'auto') {
        const desc = ex.description || '按模型自动分流：默认走甲骨文直出，仅 Claude 走家宽，OpenAI 官方 API 走 VMRACK L2';
        sub = String(desc).replace(/智能跟随\s*引擎/g, '智能分流').replace(/引擎/g, '服务');
      } else {
        sub = typeof exitProbeText === 'function' ? exitProbeText(ex) : '待检测';
      }
      const attr = forPty ? `data-set-pty-exit="${escapeHtml(ex.id)}"` : `data-set-exit="${escapeHtml(ex.id)}"`;
      const lockAttrs = overridden ? ' data-exit-locked="1"' : '';
      return `
        <button type="button" class="option-row ${sel ? 'is-selected is-active' : ''}${overridden ? ' is-overridden' : ''}" ${attr}${lockAttrs}>
          <div class="opt-main">
            <div class="opt-title"><span class="${dotCls}"></span><span>${escapeHtml(displayName)}</span></div>
            <div class="opt-sub mono">${escapeHtml(sub)}</div>
          </div>
          ${sel ? `<span class="opt-check">${locked ? '当前生效 ✓' : '✓'}</span>` : ''}
        </button>
      `;
    }).join('');

    const lockBanner = locked
      ? `<div class="exit-lock-banner" data-exit-lock-banner="1"><strong>当前实际生效：${escapeHtml(currentInfo?.name || currentId || '待确认')}</strong><span>接管原因：${escapeHtml(effective?.reason || '')}；${escapeHtml(effective?.lockHint || '')}</span></div>`
      : '';
    return `${lockBanner}<div class="quota-note" data-exit-scope-hint="1">${scopeHint}</div>
       <div class="sheet-sec-bar">
         <span class="sheet-sec-hint">${protectionHint}</span>
         <button type="button" class="soft-btn is-sm" id="reprobeBtn"><span class="btn-ic">${ICONS.refresh}</span><span>检测连通性</span></button>
       </div>
       <div class="option-list">${listHtml}</div>`;
  }

  // 设置 -> 网络：展示物理线路实况与默认分流规则，不再重复临时出口切换列表。
  function renderExitNetworkCard() {
    const exits = (state.exits || []).filter((ex) => ex && ex.id && ex.id !== 'auto');
    const fallbackLines = [
      { id: 'oracle_sg', name: '甲骨文新加坡直出', mode: 'direct' },
      { id: 'vmrack_us', name: 'VMRACK L2 美国', mode: 'socks5' },
      { id: 'vmrack_l3', name: 'VMRACK L3 美国', mode: 'socks5' },
      { id: 'home_att', name: '美国 AT&T 家宽', mode: 'socks5' },
      { id: 'jiaren_us', name: '家人云美国出口', mode: 'socks5' }
    ];
    const lines = exits.length ? exits : fallbackLines;
    const lineRows = lines.map((ex) => {
      const dotCls = typeof exitProbeDotClass === 'function' ? exitProbeDotClass(ex) : 'live-dot';
      const probeState = typeof exitProbeState === 'function'
        ? exitProbeState(ex)
        : (dotCls.includes('is-err') ? 'err' : dotCls.includes('is-ok') ? 'ok' : 'pending');
      const name = typeof exitDisplayName === 'function' ? exitDisplayName(ex) : (ex.name || ex.id);
      const probeText = typeof exitProbeText === 'function' ? exitProbeText(ex) : '待检测';
      return `<div class="network-line-row" data-probe-state="${probeState}">
        <div class="network-line-main"><span class="${dotCls}" aria-hidden="true"></span><span class="network-line-name">${escapeHtml(name)}</span><span class="network-line-id mono">${escapeHtml(ex.id)}</span></div>
        <div class="network-line-probe mono${probeState === 'err' ? ' is-err' : ''}" title="${escapeHtml(probeText)}">${escapeHtml(probeText)}</div>
      </div>`;
    }).join('');
    const exitById = new Map((state.exits || []).filter((ex) => ex && ex.id).map((ex) => [ex.id, ex]));
    const ruleExitLabel = (id, fallback) => {
      if (id === 'vmrack_us') return 'VMRACK L2 美国';
      if (id === 'vmrack_l3') return 'VMRACK L3 美国';
      const row = exitById.get(id);
      return row ? (typeof exitDisplayName === 'function' ? exitDisplayName(row) : (row.name || fallback)) : fallback;
    };
    const ruleEntries = [
      { source: 'Claude 官方', exitId: 'home_att', exitLabel: ruleExitLabel('home_att', '美国 AT&T 家宽') },
      { source: 'OpenAI 官方 API', exitId: 'vmrack_us', exitLabel: ruleExitLabel('vmrack_us', 'VMRACK L2 美国') },
      { source: 'Antigravity / WorkBuddy / 自建与国内渠道 / 思考翻译', exitId: 'oracle_sg', exitLabel: ruleExitLabel('oracle_sg', '甲骨文新加坡直出') }
    ];
    const directId = settingsDirectExitId();
    for (const provider of (state.customProviders || [])) {
      if (!provider || !provider.id || provider.id === 'custom_openai_official') continue;
      const rawDefault = String(provider.default_exit || '').trim();
      const channelRow = rawDefault ? exitById.get(rawDefault) : null;
      const host = typeof exitBaseHost === 'function' ? exitBaseHost(provider.base_url) : '';
      const directHost = typeof isDirectGatewayHost === 'function' ? isDirectGatewayHost(host) : false;
      const forcedProxy = Boolean(channelRow && channelRow.mode && channelRow.mode !== 'direct' && channelRow.mode !== 'auto');
      let defaultExit = rawDefault && rawDefault !== 'auto' ? rawDefault : (provider.id === 'custom_openai_official' ? 'vmrack_us' : directId);
      if (directHost && !forcedProxy) defaultExit = directId;
      ruleEntries.push({ source: provider.name || provider.id, exitId: defaultExit, exitLabel: ruleExitLabel(defaultExit, defaultExit) });
    }
    const ruleHtml = ruleEntries.map((rule) => {
      const targetExit = exitById.get(rule.exitId);
      const targetDotCls = targetExit && typeof exitProbeDotClass === 'function' ? exitProbeDotClass(targetExit) : 'live-dot';
      return `<div class="network-rule-row">
        <span class="network-rule-source">${escapeHtml(rule.source)}</span>
        <span class="network-rule-target"><span class="network-rule-arrow" aria-hidden="true">→</span><span class="network-exit-pill" title="${escapeHtml(rule.exitLabel)}"><span class="${targetDotCls}" aria-hidden="true"></span><span>${escapeHtml(rule.exitLabel)}</span></span></span>
      </div>`;
    }).join('');
    return `<section class="setting-card" id="exitNetworkCard">
      <div class="setting-card-head"><h4 hidden>AI 出口路由</h4><h4>出口线路实况与默认分流规则</h4><div class="setting-card-actions"><button type="button" class="soft-btn is-sm network-reprobe-btn" id="reprobeBtn"><span class="btn-ic">${ICONS.refresh}</span><span>检测连通性</span></button></div></div>
      <div class="network-route-stack">
        <section class="network-route-section" aria-labelledby="networkPhysicalTitle">
          <div class="network-route-subhead" id="networkPhysicalTitle"><span>物理线路</span><span class="network-route-count mono">${lines.length} 条</span></div>
          <div class="network-line-list">${lineRows}</div>
        </section>
        <section class="network-route-section" aria-labelledby="networkRulesTitle">
          <div class="network-route-subhead" id="networkRulesTitle"><span>默认分流规则</span><span class="network-route-count mono">${ruleEntries.length} 条</span></div>
          <div class="network-rule-list">${ruleHtml}</div>
        </section>
      </div>
      <div class="network-route-footnote">如需在某次对话临时切线，桌面/平板可点击输入框旁出口按钮，手机可在顶栏「更多」、输入框「+」或模型抽屉中切换。</div>
    </section>`;
  }

  function pinFolderToSidebar(wsPath) {
    const np = normWsPath(wsPath);
    const list = (state.uiPrefs.sidebar_folders || []).filter((x) => normWsPath(x) !== np);
    list.unshift(wsPath);
    const collapsed = (state.uiPrefs.collapsed_folders || []).map(normFolderKey).filter((key) => key !== np);
    saveUiPrefs({ sidebar_folders: list, collapsed_folders: collapsed, ...sidebarGroupPatch('project') });
  }

  // 两个工作区弹窗共用同一份浏览状态，请求序号用于丢弃过期响应。
  const wsBrowserState = {
    open: false, loading: false, error: '', currentPath: '', parentPath: null,
    selectable: false, selectHint: '', breadcrumbs: [], roots: [], directories: [],
    truncated: false, filter: '', showHidden: false, mkdirOpen: false, mkdirBusy: false,
    mode: 'switch', reqSeq: 0
  };

  function resetWsBrowserState(mode) {
    wsBrowserState.reqSeq += 1;
    Object.assign(wsBrowserState, {
      open: false, loading: false, error: '', currentPath: '', parentPath: null,
      selectable: false, selectHint: '', breadcrumbs: [], roots: [], directories: [],
      truncated: false, filter: '', mkdirOpen: false, mkdirBusy: false, mode
    });
  }

  // 已有原生选择按钮时列表入口使用短文案，避免同排按钮重复强调本机。
  function wsBrowseToggleIdleLabel() {
    if (canPickNativeLocalDirectory()) return '列表浏览';
    return isLoopbackHubHost() ? '浏览本机文件夹' : '浏览服务器文件夹';
  }

  function workspaceBrowserButtons() {
    return `${canPickNativeLocalDirectory() ? '<button type="button" class="soft-btn" data-ws-native-pick>选择本机文件夹</button>' : ''}
      <button type="button" class="soft-btn" data-ws-browse-toggle aria-pressed="false" aria-controls="wsBrowserMount">${wsBrowseToggleIdleLabel()}</button>`;
  }

  function syncWsBrowserToggle() {
    document.querySelectorAll('[data-ws-browse-toggle]').forEach(button => {
      button.setAttribute('aria-pressed', String(wsBrowserState.open));
      button.textContent = wsBrowserState.open ? '收起目录列表' : wsBrowseToggleIdleLabel();
    });
  }

  function toggleWsBrowser() {
    wsBrowserState.open = !wsBrowserState.open;
    syncWsBrowserToggle();
    const mount = $('wsBrowserMount');
    if (!mount) return;
    mount.hidden = !wsBrowserState.open;
    if (!wsBrowserState.open) return;
    // 首次展开或之前加载失败时才请求，已有目录数据直接原地恢复。
    if (!wsBrowserState.currentPath && !wsBrowserState.loading) void loadWsBrowserDirectory('');
    else renderWsBrowserMount();
  }

  function renderWsBrowserListOnly() {
    const mount = $('wsBrowserMount'), list = mount?.querySelector('.ws-browser-list');
    if (!mount || !list) return;
    const query = wsBrowserState.filter.trim().toLowerCase();
    const directories = wsBrowserState.directories.filter(item =>
      String(item.name || '').toLowerCase().includes(query));
    list.innerHTML = wsBrowserState.error
      ? `<div class="ws-browser-empty is-error" role="alert">${escapeHtml(wsBrowserState.error)}<button type="button" class="soft-btn is-sm" data-ws-nav="">返回默认目录</button></div>`
      : wsBrowserState.loading && !wsBrowserState.currentPath
        ? '<div class="ws-browser-empty" role="status">正在读取目录…</div>'
        : !directories.length
          ? `<div class="ws-browser-empty">${query ? '没有匹配当前筛选条件的文件夹。' : '当前目录下没有可浏览的子文件夹。'}</div>`
          : directories.map(item => {
              const path = String(item.path || '');
              return `<div class="ws-dir-row">
                <button type="button" class="ws-dir-enter" data-ws-nav="${escapeHtml(path)}" title="${escapeHtml(path)}">
                  <span class="ws-folder-ic">${ICONS.folder}</span><span class="ws-dir-name">${escapeHtml(item.name || path)}</span>
                  ${item.is_git ? '<span class="ws-dir-tag">Git</span>' : ''}${item.registered ? '<span class="ws-dir-tag is-reg">已添加</span>' : ''}
                </button>
                ${item.selectable ? `<button type="button" class="soft-btn is-sm ws-dir-pick" data-ws-pick="${escapeHtml(path)}">选用</button>` : ''}
              </div>`;
            }).join('');
    const truncated = mount.querySelector('.ws-browser-truncated');
    if (truncated) truncated.hidden = !wsBrowserState.truncated;
  }

  function renderWsBrowserMount() {
    const mount = $('wsBrowserMount');
    if (!mount) return;
    mount.hidden = !wsBrowserState.open;
    syncWsBrowserToggle();
    if (!wsBrowserState.open) return;
    const currentPath = wsBrowserState.currentPath;
    const crumbs = wsBrowserState.breadcrumbs.map((item, index) =>
      `${index ? '<span class="ws-crumb-sep" aria-hidden="true">›</span>' : ''}<button type="button" class="ws-crumb${index === wsBrowserState.breadcrumbs.length - 1 ? ' is-active' : ''}" data-ws-nav="${escapeHtml(item.path)}" title="${escapeHtml(item.path)}">${escapeHtml(item.label || item.path)}</button>`).join('');
    const roots = wsBrowserState.roots.map(item =>
      `<button type="button" class="ws-root-chip${String(item.path) === currentPath ? ' is-active' : ''}" data-ws-nav="${escapeHtml(item.path)}" aria-pressed="${String(item.path) === currentPath}" title="${escapeHtml(item.path)}">${escapeHtml(item.label || item.path)}</button>`).join('');
    mount.innerHTML = `<div class="ws-browser-card" aria-busy="${wsBrowserState.loading}">
      <div class="ws-browser-roots">
        <div class="ws-browser-root-list">${roots}</div>
        <button type="button" class="ws-hidden-toggle" data-ws-toggle-hidden aria-pressed="${wsBrowserState.showHidden}">隐藏项</button>
      </div>
      <div class="ws-browser-toolbar">
        <button type="button" class="soft-btn is-sm" data-ws-up ${wsBrowserState.parentPath === null ? 'disabled' : ''}>↑ 上级</button>
        <nav class="ws-browser-crumbs" aria-label="当前目录路径">${crumbs || '<span class="ws-browser-empty">等待读取目录</span>'}</nav>
        <button type="button" class="soft-btn is-sm" data-ws-mkdir-toggle aria-expanded="${wsBrowserState.mkdirOpen}" ${!currentPath || currentPath === '/' || wsBrowserState.loading ? 'disabled' : ''}>+ 新建</button>
      </div>
      ${wsBrowserState.mkdirOpen ? `<div class="ws-browser-mkdir">
        <input id="wsMkdirInp" class="clean-input" placeholder="新文件夹名称" autocomplete="off" aria-label="新文件夹名称" />
        <button type="button" class="soft-btn is-sm is-accent" data-ws-mkdir-submit ${wsBrowserState.mkdirBusy ? 'disabled' : ''}>创建</button>
        <button type="button" class="soft-btn is-sm" data-ws-mkdir-cancel ${wsBrowserState.mkdirBusy ? 'disabled' : ''}>取消</button>
      </div>` : ''}
      <div class="ws-browser-filter-row">
        <input id="wsFilterInp" class="clean-input" type="search" placeholder="筛选当前层文件夹…" autocomplete="off" value="${escapeHtml(wsBrowserState.filter)}" aria-label="筛选当前层文件夹" />
      </div>
      <div class="ws-browser-list" role="list"></div>
      <div class="ws-browser-truncated quota-note" ${wsBrowserState.truncated ? '' : 'hidden'}>目录较多，仅展示前 300 项，可继续下钻或输入完整路径。</div>
      <div class="ws-browser-foot">
        <div class="ws-browser-cur"><span class="mono" title="${escapeHtml(currentPath)}">${escapeHtml(currentPath || '默认目录')}</span>${!wsBrowserState.selectable && wsBrowserState.selectHint ? `<small>${escapeHtml(wsBrowserState.selectHint)}</small>` : ''}</div>
        <button type="button" class="solid-btn is-sm" data-ws-pick="${escapeHtml(currentPath)}" ${!wsBrowserState.selectable || wsBrowserState.loading || !currentPath ? 'disabled' : ''}>选用当前目录</button>
      </div>
    </div>`;
    renderWsBrowserListOnly();
  }

  async function loadWsBrowserDirectory(targetPath = '') {
    const requestSeq = ++wsBrowserState.reqSeq;
    wsBrowserState.loading = true;
    wsBrowserState.error = '';
    renderWsBrowserMount();
    try {
      const data = await apiFetch('/api/workspaces/browse?path=' + encodeURIComponent(targetPath)
        + (wsBrowserState.showHidden ? '&show_hidden=true' : ''), { silent: true });
      if (requestSeq !== wsBrowserState.reqSeq) return;
      // 切换目录后清空上一层筛选词，避免新目录被旧条件全部隐藏。
      if (targetPath !== wsBrowserState.currentPath) wsBrowserState.filter = '';
      wsBrowserState.currentPath = String(data.current_path || '');
      wsBrowserState.parentPath = data.parent_path === null ? null : String(data.parent_path || '');
      wsBrowserState.selectable = data.selectable === true;
      wsBrowserState.selectHint = String(data.select_hint || '');
      wsBrowserState.breadcrumbs = Array.isArray(data.breadcrumbs) ? data.breadcrumbs : [];
      wsBrowserState.roots = Array.isArray(data.roots) ? data.roots : [];
      wsBrowserState.directories = Array.isArray(data.directories) ? data.directories : [];
      wsBrowserState.truncated = data.truncated === true;
      wsBrowserState.mkdirOpen = false;
      // 主动下钻到具体目录时同步路径输入框，选用后表单无需再次手动填写。
      if (targetPath && wsBrowserState.selectable && $('wsPathInp')) $('wsPathInp').value = wsBrowserState.currentPath;
    } catch (error) {
      if (requestSeq !== wsBrowserState.reqSeq) return;
      wsBrowserState.error = error?.message || '目录读取失败，请返回默认目录重试。';
    } finally {
      if (requestSeq === wsBrowserState.reqSeq) {
        wsBrowserState.loading = false;
        renderWsBrowserMount();
      }
    }
  }

  async function submitWsMkdir() {
    if (wsBrowserState.mkdirBusy) return;
    const name = $('wsMkdirInp')?.value.trim();
    if (!name) { showToast('请输入新文件夹名称'); return; }
    wsBrowserState.mkdirBusy = true;
    $('wsBrowserMount')?.querySelectorAll('[data-ws-mkdir-submit], [data-ws-mkdir-cancel]')
      .forEach(button => { button.disabled = true; });
    try {
      const res = await apiFetch('/api/workspaces/mkdir', {
        method: 'POST', body: JSON.stringify({ parent_path: wsBrowserState.currentPath, name })
      });
      showToast('已创建文件夹「' + res.name + '」');
      await loadWsBrowserDirectory(res.path);
    } catch (error) {
      showToast(error?.message || '创建文件夹失败');
    } finally {
      wsBrowserState.mkdirBusy = false;
    }
  }

  async function submitWorkspaceAddition(targetPath, customName = '') {
    const path = String(targetPath || '').trim();
    if (!path) { showToast('请先选择或输入文件夹路径'); return; }
    const name = String(customName || '').trim();
    const res = await apiFetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ path, name }) });
    state.workspaces = res.workspaces || state.workspaces;
    if (res.added && res.added.path) {
      pinFolderToSidebar(res.added.path);
      // 活跃会话只迁移工作目录，不新建画布；空白会话与侧栏添加仍新建画布。
      if (wsBrowserState.mode === 'switch' && state.activeThreadId) {
        state.workspaceDir = res.added.path;
        saveUiPrefs({ last_workspace_dir: state.workspaceDir });
        syncControlsUI();
        await apiFetch('/api/threads/' + encodeURIComponent(state.activeThreadId), {
          method: 'PATCH', body: JSON.stringify({ workspace_dir: state.workspaceDir })
        });
        const thread = state.threads.find(item => item.id === state.activeThreadId);
        if (thread) thread.workspace_dir = state.workspaceDir;
        renderThreads();
        closeSheet();
        showToast('已切换工作目录至「' + (res.added.name || path) + '」');
      } else {
        closeSheet();
        await startFreshCanvas(res.added.path);
        showToast('已选用文件夹「' + (res.added.name || path) + '」');
      }
    } else {
      syncControlsUI();
      renderThreads();
      closeSheet();
    }
  }

  function openAddFolderSheet() {
    resetWsBrowserState('sidebar');
    const activePaths = new Set([
      ...state.threads.map((t) => normWsPath(t.workspace_dir)),
      ...(state.uiPrefs.sidebar_folders || []).map(normWsPath)
    ]);
    const hiddenWorkspaces = (state.workspaces || []).filter((w) => !activePaths.has(normWsPath(w.path)));

    const presetRows = hiddenWorkspaces.length
      ? `<div style="display:flex;flex-direction:column;gap:5px;">
           <span class="field-label">添加到侧边栏的已有工作区（点击即显示在侧栏并可发起对话）：</span>
           <div class="option-list">
             ${hiddenWorkspaces.map((w) => `
               <button type="button" class="option-row" data-pin-ws="${escapeHtml(w.path)}">
                 <div class="opt-main">
                   <div class="opt-title"><span class="ws-folder-ic">${ICONS.folder}</span><span>${escapeHtml(workspaceDisplayName(w.name))}</span></div>
                   <div class="opt-sub mono">${escapeHtml(w.path)}</div>
                 </div>
                 <span class="soft-btn is-sm is-accent">+ 添加</span>
               </button>
             `).join('')}
           </div>
         </div>`
      : `<div class="quota-note">当前所有预设工作区均已显示在侧栏文件夹列表中。</div>`;

    openSheet(
      '添加工作区文件夹到侧边栏',
      `${presetRows}
       <form id="addWsForm" class="custom-form-box ws-add-form" style="margin-top:4px;">
         <div class="ws-add-fields form-grid-2">
           <div>
             <label class="field-label" for="wsNameInp">文件夹显示名称（可选）</label>
             <input id="wsNameInp" class="clean-input" placeholder="输入工作区名称" autocomplete="off" />
           </div>
           <div>
             <label class="field-label" for="wsPathInp">文件夹名或绝对路径</label>
             <input id="wsPathInp" class="clean-input mono" placeholder="输入名称新建，或浏览选择目录" required autocomplete="off" />
           </div>
         </div>
         <div class="quota-note ws-add-note">直接填名称（如 <code>my-proj</code>）将自动创建在 <code>workspaces/my-proj</code>；也可填 <code>/</code> 开头的任意宿主机目录。</div>
         <div class="ws-add-actions">
           <div class="ws-browse-actions">${workspaceBrowserButtons()}</div>
           <button type="submit" class="solid-btn">创建并加入侧栏</button>
         </div>
       </form>
       <div id="wsBrowserMount" class="ws-browser-mount" hidden></div>`
    );
  }

  function openWorkspaceSheet() {
    resetWsBrowserState('switch');
    const listHtml = state.workspaces.map((w) => {
      const sel = normWsPath(w.path) === normWsPath(state.workspaceDir);
      return `
        <button type="button" class="option-row ${sel ? 'is-selected' : ''}" data-set-ws="${escapeHtml(w.path)}">
          <div class="opt-main">
            <div class="opt-title">${escapeHtml(workspaceDisplayName(w.name))}</div>
            <div class="opt-sub mono">${escapeHtml(w.path)}</div>
          </div>
          ${sel ? '<span class="opt-check">✓</span>' : ''}
        </button>
      `;
    }).join('');

    openSheet(
      '宿主机本地工作目录 (Agent 读写根路径)',
      `<div class="option-list">${listHtml}</div>
       <form id="addWsForm" class="ws-add-form" style="padding-top:6px;border-top:1px solid var(--line);">
         <input id="wsPathInp" class="clean-input mono" placeholder="输入名称新建，或浏览选择目录" required autocomplete="off" />
         <div class="ws-browse-actions">${workspaceBrowserButtons()}</div>
         <button type="submit" class="solid-btn">添加</button>
       </form>
       <div id="wsBrowserMount" class="ws-browser-mount" hidden></div>`
    );
  }

  const settingsTabs={general:'通用与外观',channels:'推送与通道',auth:'模型与账号',cowork:'扩展与自动化',network:'本机与网络',system:'安全与管理'};
  const settingsMeta={
    general:{icon:'sun',desc:'主题、宽度与输入方式'},
    channels:{icon:'bell',desc:'提醒方式与聊天通道'},
    auth:{icon:'key',desc:'账号、API Key 与本机网关'},
    cowork:{icon:'layers',desc:'技能、MCP 与定时任务'},
    network:{icon:'monitor',desc:'本机连接与出口分流'},
    system:{icon:'lock',desc:'登录保护与客户端下载'},
  };
  // 已导入网关即使关闭发现入口也仍需管理，因此保留对应文案。
  const gatewaySettingsVisible = () => showLocalGatewaysEnabled() || hasImportedGatewayProvider();
  const localBasicServerOptions = () => state.runtimeProfile === 'local' && state.showLocalServerAdvanced !== true;
  const serverSettingsVisible = cap => state.runtimeProfile === 'local'
    ? state.showLocalServerAdvanced === true
    : (typeof hasCap === 'function' ? hasCap(cap) : true);
  const settingsVisibleTabs = () => Object.keys(settingsTabs).filter(key => !(localBasicServerOptions() && key === 'network'));
  function settingChoice(title,key,current,choices,hint=''){
    // 统一行卡是 PI-Desktop 设置骨架的最小单元；原有 data-* 与事件契约全部保留。
    return `<article class="setting-row-card" data-setting-row-card><div class="setting-choice"><div class="setting-copy"><strong>${title}</strong>${hint?`<small>${hint}</small>`:''}</div><div class="setting-seg" role="group" aria-label="${title}" data-mc-slider-key="setting-seg-${escapeHtml(key)}">${choices.map(([value,label,ic])=>`<button type="button" data-setting="${key}" data-value="${value}" aria-pressed="${String(current)===String(value)}">${ic?`<span class="seg-ic">${ICONS[ic]}</span>`:''}<span>${label}</span></button>`).join('')}</div></div></article>`;
  }
  const THEME_ACCENT_PRESETS = Object.freeze([
    '#4f63eb', '#5e72ff', '#d95d39', '#13966b', '#0ea5a4', '#d48216', '#d94862',
  ]);
  function selectedThemeAccent() {
    return normalizeAccentColor(state.uiPrefs?.accent_color || '');
  }
  function effectiveThemeAccent() {
    const selected = selectedThemeAccent();
    if (selected) return selected;
    try {
      const value = normalizeAccentColor(getComputedStyle(document.documentElement).getPropertyValue('--accent'));
      if (value) return value;
    } catch (_) {}
    return '#4f63eb';
  }
  function themeAccentSetting() {
    const current = selectedThemeAccent();
    const customSelected = Boolean(current) && !THEME_ACCENT_PRESETS.includes(current);
    const customDotStyle = customSelected ? ` style="--custom-swatch:${current}"` : '';
    const picks = THEME_ACCENT_PRESETS.map(hex => {
      const active = current === hex;
      return `<button type="button" class="theme-accent-swatch" data-accent-preset="${hex}" aria-pressed="${active}" aria-label="主题强调色 ${hex}" title="${hex}"><span class="theme-accent-dot" style="--swatch:${hex};--swatch-ink:${accentInkColor(hex)}"><span class="theme-accent-check" aria-hidden="true">✓</span></span></button>`;
    }).join('');
    return `<article class="setting-row-card" data-setting-row-card><div class="setting-choice"><div class="setting-copy"><strong>主题强调色</strong><small class="theme-accent-value">${current ? `当前 ${current}` : '跟随当前风格'}</small></div><div class="theme-accent-controls" role="group" aria-label="主题强调色"><button type="button" class="theme-accent-follow" data-accent-preset="" aria-pressed="${!current}" aria-label="跟随当前风格默认">默认</button>${picks}<label class="theme-accent-custom${customSelected ? ' is-selected' : ''}" title="自定义主题强调色"><input type="color" value="${effectiveThemeAccent()}" data-accent-color aria-label="自定义主题强调色" /><span class="theme-accent-custom-dot" aria-hidden="true"${customDotStyle}></span><span>自定义</span></label></div></div></article>`;
  }
  function syncThemeAccentControlState() {
    const pane = $('settingsPane');
    if (!pane) return;
    const current = selectedThemeAccent();
    pane.querySelectorAll('[data-accent-preset]').forEach(button => {
      button.setAttribute('aria-pressed', String((button.dataset.accentPreset || '') === current));
    });
    const custom = pane.querySelector('.theme-accent-custom');
    if (custom) {
      const customSelected = Boolean(current) && !THEME_ACCENT_PRESETS.includes(current);
      custom.classList.toggle('is-selected', customSelected);
      const input = custom.querySelector('input[type="color"]');
      if (input) input.value = effectiveThemeAccent();
      const dot = custom.querySelector('.theme-accent-custom-dot');
      if (dot) {
        if (customSelected) dot.style.setProperty('--custom-swatch', current);
        else dot.style.removeProperty('--custom-swatch');
      }
    }
    const value = pane.querySelector('.theme-accent-value');
    if (value) value.textContent = current ? `当前 ${current}` : '跟随当前风格';
  }
  // 待办发送后自动切换对话的偏好：仅白名单值合法，空值/非法值/读取异常一律回退默认 Enter。
  function getSendNextMode(){
    try{
      const mode=localStorage.getItem('tailai:send_next_mode');
      return mode==='enter'||mode==='ctrl_enter'||mode==='off'?mode:'enter';
    }catch(_){return 'enter';}
  }
  function settingToggle(title,key,checked,hint='',attr='data-setting'){
    const on=Boolean(checked);
    return `<article class="setting-row-card" data-setting-row-card><div class="setting-choice is-toggle"><div class="setting-copy"><strong>${title}</strong>${hint?`<small>${hint}</small>`:''}</div><button type="button" class="setting-switch" role="switch" aria-checked="${on}" aria-label="${title}" ${attr}="${key}" data-value="${!on}"><span class="switch-thumb"></span></button></div></article>`;
  }
  // 单账号并发保底分段控件：经典设置页与 V2 设置页共用，复用行卡与分段按钮样式，四端等宽不换行。
  function renderAccountConcurrencyFloorControl(prefs){
    const current=subagentAccountConcurrencyFloor(prefs?.subagent_account_concurrency_floor);
    const choices=[1,2,3,4,6,8];
    const buttons=choices.map(n=>{
      const active=current===n;
      return `<button type="button" data-account-concurrency-floor="${n}" class="${active?'is-active':''}" aria-pressed="${active}" style="min-width:0;min-height:32px;padding:0 4px;white-space:nowrap;">${n} 路</button>`;
    }).join('');
    // 统一采用上下堆叠 + 6 列等宽网格，避免 iPad 竖屏挤压说明文案或手机端 flex-basis 被拉成超高灰块。
    return `<article class="setting-row-card" data-setting-row-card><div class="setting-choice" style="display:flex;flex-direction:column;align-items:stretch;gap:10px;"><div class="setting-copy"><strong>单账号并发保底</strong><small>多账号并跑时每个账号至少保留的并发槽位（串行模式固定为 1），单号仍按总并行路数放满</small></div><div class="mode-timeout-group setting-seg" role="group" aria-label="单账号并发保底" style="display:grid;grid-template-columns:repeat(6,minmax(0,1fr));width:100%;height:auto;flex:none;">${buttons}</div></div></article>`;
  }
  // 应用单账号并发保底：乐观更新状态与分段按钮高亮，持久化并显示轻提示。
  function applyAccountConcurrencyFloor(value){
    const n=subagentAccountConcurrencyFloor(value);
    state.uiPrefs=state.uiPrefs&&typeof state.uiPrefs==='object'?state.uiPrefs:{};
    state.uiPrefs.subagent_account_concurrency_floor=n;
    if(typeof document!=='undefined'&&typeof document.querySelectorAll==='function'){
      document.querySelectorAll('[data-account-concurrency-floor]').forEach(btn=>{
        const active=Number(btn.dataset?.accountConcurrencyFloor)===n;
        btn.classList?.toggle('is-active',active);
        btn.setAttribute?.('aria-pressed',String(active));
      });
    }
    saveUiPrefs({subagent_account_concurrency_floor:n});
    if(typeof showToast==='function')showToast('已将单账号并发保底设为 '+n+' 路',1600);
  }
  // 分渠道最低可用积分水线元数据：键、展示名、提示用短名；四渠道倍率不同需独立计算。
  const MIN_USABLE_CREDITS_CHANNEL_META = [
    ['workbuddy_intl', 'WB 国际 (0.03×)', 'WB 国际'],
    ['workbuddy', 'WB 国内 (0.11×)', 'WB 国内'],
    ['qoder', 'Qoder', 'Qoder'],
    ['other', '其他渠道', '其他渠道']
  ];
  // 付费模型最低可用积分水线（分渠道）：经典设置页与 V2 设置页共用，单张行卡上下两段式排版。
  function renderMinUsableCreditsControl(prefs){
    const map=normalizeMinUsableCreditsMap(prefs?.min_usable_credits_by_channel, prefs?.min_usable_credits);
    // 每个渠道单元采用轻量扁平内联行，不嵌套卡片；窄屏单列铺满、桌面自动多列齐平，输入框字号固定 16px。
    const cells=MIN_USABLE_CREDITS_CHANNEL_META.map(([key,label,shortName])=>`<label style="display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;max-width:100%;"><span title="${label}" style="flex:1 1 auto;min-width:0;font-size:12.5px;color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${label}</span><input type="number" class="clean-input mono" data-min-usable-credits-channel="${key}" data-settings-ignore-dirty="1" min="0" max="1000" step="1" inputmode="decimal" enterkeyhint="done" value="${map[key]}" aria-label="${shortName}最低可用积分" autocomplete="off" style="width:72px;min-width:0;height:34px;padding:0 6px;box-sizing:border-box;text-align:right;font-size:16px !important;line-height:1.2;font-variant-numeric:tabular-nums;flex-shrink:0;" /><span style="font-size:12px;color:var(--ink-3);white-space:nowrap;flex-shrink:0;user-select:none;">积分</span></label>`).join('');
    // 顶层保持单个行卡，上下两段式；网格限制最大宽度避免桌面四列挤压渠道标签。
    return `<article class="setting-row-card" data-setting-row-card><div class="setting-choice" style="display:flex;flex-direction:column;align-items:stretch;gap:0;min-width:0;max-width:100%;"><div class="setting-copy" style="min-width:0;flex:0 0 auto;"><strong>付费模型最低可用积分（分渠道单独计算）</strong><small style="overflow-wrap:anywhere;">低于对应水线直接视同耗尽并自动切号或发前停机（填 0 单独关闭；0× 限免豁免，WB 双站按所填基准随模型倍率同比例缩放并以套餐总容量 20% 封顶）</small></div><div class="min-usable-credits-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(236px,1fr));gap:10px 24px;margin-top:10px;width:100%;min-width:0;">${cells}</div></div></article>`;
  }
  // 应用单个渠道的最低可用积分水线：归一化后回写对应输入框与四渠道映射，持久化并提示具体渠道。
  function applyMinUsableCreditsChannel(channelKey, raw){
    const meta=MIN_USABLE_CREDITS_CHANNEL_META.find(([key])=>key===channelKey);
    if(!meta)return false;
    const current=normalizeMinUsableCreditsMap(state.uiPrefs?.min_usable_credits_by_channel, state.uiPrefs?.min_usable_credits);
    const prev=current[channelKey];
    const n=normalizeMinUsableCreditsChannelValue(raw, prev);
    const nextMap={...current, [channelKey]: n};
    state.uiPrefs=state.uiPrefs&&typeof state.uiPrefs==='object'?state.uiPrefs:{};
    state.uiPrefs.min_usable_credits_by_channel=nextMap;
    if(typeof document!=='undefined'&&typeof document.querySelectorAll==='function'){
      document.querySelectorAll(`[data-min-usable-credits-channel="${channelKey}"]`).forEach(input=>{
        const next=String(n);
        if(String(input.value)!==next)input.value=next;
      });
    }
    // 登记本地编辑保护，防止旧轮询或旧远端快照把刚改的渠道值覆盖回去。
    if(typeof localSidebarEdits!=='undefined')localSidebarEdits.add('min_usable_credits_by_channel');
    saveUiPrefs({min_usable_credits_by_channel:nextMap});
    if(typeof markSettingsSavedFlash==='function')markSettingsSavedFlash('已即时保存');
    if(n!==prev&&typeof showToast==='function'){
      const name=meta[2];
      showToast(n>0?`已将 ${name}最低可用积分基准设为 ${n} 积分`:`已关闭 ${name} 最低可用积分水线`,1600);
    }
    return true;
  }
  // 应用付费模型最低可用积分水线（旧单值兼容入口）：归一化后回写输入框与状态，持久化并显示轻提示。
  function applyMinUsableCredits(raw){
    const prev=normalizeMinUsableCredits(state.uiPrefs?.min_usable_credits);
    const n=normalizeMinUsableCredits(raw);
    state.uiPrefs=state.uiPrefs&&typeof state.uiPrefs==='object'?state.uiPrefs:{};
    state.uiPrefs.min_usable_credits=n;
    if(typeof document!=='undefined'&&typeof document.querySelectorAll==='function'){
      document.querySelectorAll('[data-min-usable-credits-input]').forEach(input=>{
        const next=String(n);
        if(String(input.value)!==next)input.value=next;
      });
    }
    saveUiPrefs({min_usable_credits:n});
    // 登记本地编辑保护，防止旧轮询或旧远端快照把刚改的值覆盖回去。
    if(typeof localSidebarEdits!=='undefined')localSidebarEdits.add('min_usable_credits');
    if(typeof markSettingsSavedFlash==='function')markSettingsSavedFlash('已即时保存');
    if(n!==prev&&typeof showToast==='function')showToast(n>0?`已将付费模型最低可用积分设为 ${n} 积分`:'已关闭最低可用积分水线',1600);
    return n;
  }
  // 付费模型最低可用积分输入框变更处理：优先匹配分渠道输入框，同时兼容旧单值输入框。
  function handleMinUsableCreditsChange(target){
    const channelInput=target?.closest?.('[data-min-usable-credits-channel]');
    if(channelInput){
      applyMinUsableCreditsChannel(channelInput.dataset?.minUsableCreditsChannel, channelInput.value);
      return true;
    }
    const input=target?.closest?.('[data-min-usable-credits-input]');
    if(!input)return false;
    applyMinUsableCredits(input.value);
    return true;
  }
  function handleMinUsableCreditsKeydown(event){
    const channelInput=event?.target?.closest?.('[data-min-usable-credits-channel]');
    if(channelInput){
      if(event.key==='Enter'&&!event.isComposing&&event.keyCode!==229){
        event.preventDefault();
        event.stopPropagation();
        applyMinUsableCreditsChannel(channelInput.dataset?.minUsableCreditsChannel, channelInput.value);
        return true;
      }
      return false;
    }
    const input=event?.target?.closest?.('[data-min-usable-credits-input]');
    if(!input)return false;
    if(event.key==='Enter'&&!event.isComposing&&event.keyCode!==229){
      event.preventDefault();
      event.stopPropagation();
      applyMinUsableCredits(input.value);
      return true;
    }
    return false;
  }
  // 底栏监控胶囊多选按钮，aria-pressed 直接反映当前启用状态。
  function hudCapsuleChoices(){
    const picked=hudCapsuleSet();
    const meta=[['context','窗口占比'],['delta','本步增量'],['cache','缓存命中'],['speed','生成速率'],['phase','实时阶段秒表']];
    return meta.map(([key,label])=>`<button type="button" data-hud-capsule="${key}" aria-pressed="${picked.has(key)}">${label}</button>`).join('');
  }
  // 多引擎通用自动压缩阈值：复用设置行卡与分段胶囊，自定义项在原地切换为等高内联输入。
  function renderAgyAutoCompactSetting(){
    const pct=getAutoCompactThresholdPct();
    const isPreset=AUTO_COMPACT_PRESET_PCTS.some(([value])=>value===pct);
    const summary=describeAutoCompactThreshold(pct,{compact:false});
    const picks=AUTO_COMPACT_PRESET_PCTS.map(([value,label])=>`<button type="button" data-auto-compact-pct="${value}" aria-pressed="${pct===value}">${label}</button>`).join('');
    const customLabel=isPreset?'自定义':pct+'%';
    return `<article class="setting-row-card" data-setting-row-card><div class="setting-choice"><div class="setting-copy"><strong>自动压缩阈值</strong><small data-auto-compact-summary="settings">${summary}</small></div><div class="auto-compact-control" data-auto-compact-scope="settings"><div class="setting-seg is-auto-compact-seg" role="group" aria-label="自动压缩阈值" data-mc-slider-key="setting-seg-auto_compact_threshold">${picks}<button type="button" data-auto-compact-custom-open="1" aria-pressed="${!isPreset}">${customLabel}</button></div><div class="auto-compact-inline-editor" data-auto-compact-editor="1" hidden><button type="button" class="auto-compact-inline-back" data-auto-compact-cancel="1" aria-label="返回预设档位">‹</button><input type="text" class="auto-compact-inline-input" data-auto-compact-input="1" data-settings-ignore-dirty="1" inputmode="numeric" enterkeyhint="done" placeholder="25~100" aria-label="自定义自动压缩阈值百分比" autocomplete="off" spellcheck="false" /><span class="auto-compact-inline-unit">%</span><button type="button" class="auto-compact-inline-apply" data-auto-compact-apply="1">确定</button></div></div></div></article>`;
  }
  function renderAuthServices(){
    const external = typeof externalCliServices === 'function' ? externalCliServices() : [];
    const seen = new Set();
    const services = [...nativeCliEngines(), ...external].filter((engine) => {
      const id = String(engine?.id || '');
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const ready = services.filter(engine => engine.logged_in === true).length;
    return `<div class="setting-card-head"><h4>模型服务 · 已就绪 ${ready} / ${services.length}</h4><div class="setting-card-actions"><button type="button" class="soft-btn is-sm" id="refreshAuthBtn"><span class="btn-ic">${ICONS.refresh}</span><span>刷新状态</span></button></div></div>${authContent(true)}`;
  }

  function titleSelectOptions(options, value) {
    return options.map(([id,label]) => `<option value="${escapeHtml(id)}"${id === value ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
  }
  // 通用化设置：出口、渠道与键值列表的共用渲染，缺省数据时保持空列表提示。
  const settingsWb = () => (state.workbenchCustomization && typeof state.workbenchCustomization === 'object') ? state.workbenchCustomization : {};
  const settingsDirectExitId = () => typeof defaultDirectExitId === 'function'
    ? defaultDirectExitId()
    : ((state.exits || []).find((ex) => ex && ex.mode === 'direct')?.id || 'oracle_sg');
  function settingsExitOptions(current, autoLabel = '默认直连（新加坡直出）') {
    const rows = autoLabel === null ? [] : [`<option value="">${escapeHtml(autoLabel)}</option>`];
    for (const ex of (state.exits || [])) {
      if (!ex || !ex.id || ex.id === 'auto') continue;
      const label = typeof exitDisplayShortName === 'function' ? exitDisplayShortName(ex) : (ex.short_name || ex.name || ex.id);
      rows.push(`<option value="${escapeHtml(ex.id)}"${String(current) === String(ex.id) ? ' selected' : ''}>${escapeHtml(label)}</option>`);
    }
    return rows.join('');
  }
  function settingsProviderOptions(current) {
    const rows = [`<option value=""${!current ? ' selected' : ''}>请选择渠道</option>`];
    rows.push(`<option value="local"${current === 'local' ? ' selected' : ''}>本机模型（local）</option>`);
    for (const provider of (state.customProviders || [])) {
      if (!provider?.id) continue;
      rows.push(`<option value="${escapeHtml(provider.id)}"${current === provider.id ? ' selected' : ''}>${escapeHtml(provider.name || provider.id)}</option>`);
    }
    return rows.join('');
  }
  function settingsMetaNumber(value) {
    return value === null || value === undefined || value === '' ? '—' : String(value);
  }
  function settingsMetaPrice(value) {
    return value === null || value === undefined || value === '' ? '—' : '$' + Number(value).toLocaleString('en-US', { maximumFractionDigits: 4 });
  }
  function renderTranslateConfig() {
    const wc = settingsWb();
    const mode = wc.translate_mode === 'provider' ? 'provider' : 'google';
    const showExit = serverSettingsVisible('show_exits');
    return `<details class="setting-fold" id="translateConfigFold"><summary>思考翻译与出口</summary>
      <div class="setting-fold-body">
        <p class="quota-note">Google 免费；自定义渠道可复用 API Key 或本机模型，默认新加坡直连。</p>
        <form class="gen-form-grid" data-wb-translate-form>
          <label class="gen-field"><span class="field-label">翻译模式</span><select class="clean-input" name="translate_mode"><option value="google"${mode === 'google' ? ' selected' : ''}>Google 翻译</option><option value="provider"${mode === 'provider' ? ' selected' : ''}>自定义 API 渠道或本机模型</option></select></label>
          <label class="gen-field"><span class="field-label">自定义渠道</span><select class="clean-input" name="translate_provider">${settingsProviderOptions(wc.translate_provider || '')}</select></label>
          <label class="gen-field"><span class="field-label">模型</span><input class="clean-input mono" name="translate_model" value="${escapeHtml(wc.translate_model || '')}" placeholder="留空使用渠道默认模型" autocomplete="off" /></label>
          ${showExit ? `<label class="gen-field"><span class="field-label">翻译出口</span><select class="clean-input" name="translate_exit">${settingsExitOptions(wc.translate_exit || '', '默认直连（新加坡直出）')}</select></label>` : `<input type="hidden" name="translate_exit" value="${escapeHtml(wc.translate_exit || '')}" />`}
          <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存翻译设置</button><span class="quota-note">修改后仅影响新生成的思考译文。</span></div>
        </form>
      </div>
    </details>`;
  }
  function renderCustomExitsPanel() {
    const directId = settingsDirectExitId();
    const customIds = new Set(Object.keys(state.customExits || {}));
    const rows = (state.exits || []).filter((ex) => ex && ex.id && ex.id !== 'auto');
    const list = rows.length
      ? `<div class="gen-kv-list">${rows.map((ex) => {
          const mode = String(ex.mode || (customIds.has(ex.id) ? 'socks5' : 'direct'));
          const upstream = ex.upstream_host ? ` · ${ex.upstream_host}:${ex.upstream_port || ''}` : '';
          const canDelete = ex.id !== directId;
          return `<div class="gen-kv-row"><div class="gen-kv-main"><div class="gen-kv-title">${escapeHtml(ex.name || ex.id)} <span class="gen-tag mono">${escapeHtml(ex.id)}</span></div><div class="gen-kv-sub mono">${escapeHtml(mode)}${escapeHtml(upstream)}${customIds.has(ex.id) ? ' · 自定义' : ''}</div></div>${canDelete ? `<div class="gen-kv-actions"><button type="button" class="soft-btn is-sm is-danger" data-del-exit="${escapeHtml(ex.id)}">${customIds.has(ex.id) ? '删除' : '隐藏'}</button></div>` : '<span class="quota-note">默认直连</span>'}</div>`;
        }).join('')}</div>`
      : '<div class="quota-note">当前没有可管理的出口。</div>';
    return `<details class="setting-card setting-fold" id="customExitsFold"><summary>自定义代理出口管理 <span class="gen-count">${rows.length}</span></summary>
      <div class="setting-fold-body">
        ${list}
        <form class="gen-form-grid" data-custom-exit-form>
          <label class="gen-field"><span class="field-label">出口 ID</span><input class="clean-input mono" name="id" placeholder="输入出口标识" pattern="[A-Za-z0-9_-]{1,32}" required autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">名称</span><input class="clean-input" name="name" placeholder="输入出口名称" autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">模式</span><select class="clean-input" name="mode"><option value="socks5">socks5</option><option value="http">http</option><option value="direct">direct</option></select></label>
          <label class="gen-field"><span class="field-label">代理主机</span><input class="clean-input mono" name="upstream_host" placeholder="主机地址" autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">端口</span><input class="clean-input mono" name="upstream_port" type="number" min="1" max="65535" placeholder="端口号" /></label>
          <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存出口</button><span class="quota-note">内置线路不可覆盖；同一标识会更新现有线路，直连无需填写主机与端口。</span></div>
        </form>
      </div>
    </details>`;
  }
  function renderModelMetadataPanel() {
    const entries = Object.entries(state.modelMetadataOverrides || {});
    const list = entries.length
      ? `<div class="gen-kv-list">${entries.map(([modelId, meta]) => {
          const m = meta && typeof meta === 'object' ? meta : {};
          const windowSize = m.context_window ?? m.contextWindow;
          const maxTokens = m.max_tokens ?? m.maxTokens;
          const image = Array.isArray(m.input) && m.input.includes('image');
          return `<div class="gen-kv-row"><div class="gen-kv-main"><div class="gen-kv-title mono">${escapeHtml(modelId)} <span class="gen-tag">窗口 ${escapeHtml(settingsMetaNumber(windowSize))}</span><span class="gen-tag">输出 ${escapeHtml(settingsMetaNumber(maxTokens))}</span>${m.reasoning === true ? '<span class="gen-tag">思考</span>' : ''}${image ? '<span class="gen-tag">图片</span>' : ''}</div><div class="gen-kv-sub mono">输入 ${settingsMetaPrice(m.in_per_1m)} · 缓存 ${settingsMetaPrice(m.cache_per_1m)} · 输出 ${settingsMetaPrice(m.out_per_1m)} / 1M</div></div><div class="gen-kv-actions"><button type="button" class="soft-btn is-sm is-danger" data-del-model-meta="${escapeHtml(modelId)}">删除</button></div></div>`;
        }).join('')}</div>`
      : '<div class="quota-note">尚未覆盖模型能力或单价，计费与上下文窗口沿用内置目录。</div>';
    return `<details class="setting-card setting-fold" id="modelMetadataFold"><summary>模型能力与单价覆盖 <span class="gen-count">${entries.length}</span></summary>
      <div class="setting-fold-body">
        ${list}
        <form class="gen-form-grid" data-model-meta-form>
          <label class="gen-field is-wide"><span class="field-label">模型 ID</span><input class="clean-input mono" name="model_id" placeholder="输入模型 ID" required autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">上下文窗口</span><input class="clean-input mono" name="context_window" type="number" min="1" placeholder="输入 token 数" /></label>
          <label class="gen-field"><span class="field-label">最大输出</span><input class="clean-input mono" name="max_tokens" type="number" min="1" placeholder="输入 token 数" /></label>
          <label class="gen-field"><span class="field-label">输入 $/1M</span><input class="clean-input mono" name="in_per_1m" type="number" min="0" step="0.0001" placeholder="输入单价" /></label>
          <label class="gen-field"><span class="field-label">缓存 $/1M</span><input class="clean-input mono" name="cache_per_1m" type="number" min="0" step="0.0001" placeholder="输入单价" /></label>
          <label class="gen-field"><span class="field-label">输出 $/1M</span><input class="clean-input mono" name="out_per_1m" type="number" min="0" step="0.0001" placeholder="输入单价" /></label>
          <div class="gen-field is-wide"><span class="field-label">能力</span><div class="gen-check-row"><label><input type="checkbox" name="reasoning" /> 支持思考</label><label><input type="checkbox" name="image" /> 支持图片</label></div></div>
          <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存覆盖</button><span class="quota-note">留空的字段保持原值；单价按每百万 Token 计。</span></div>
        </form>
      </div>
    </details>`;
  }
  function renderLocalGatewaysPanel() {
    const gateways = Array.isArray(state.localGateways) ? state.localGateways : [];
    const plugin = state.gatewayPluginConfig && typeof state.gatewayPluginConfig === 'object' ? state.gatewayPluginConfig : {};
    const protocolLabel = { openai: 'OpenAI /v1', 'openai-responses': 'OpenAI Responses', anthropic: 'Anthropic' };
    const list = gateways.length
      ? `<div class="gen-kv-list">${gateways.map((gw) => `<div class="gen-kv-row"><div class="gen-kv-main"><div class="gen-kv-title">${escapeHtml(gw.name || gw.id || '本机网关')} <span class="gen-tag mono">${escapeHtml(protocolLabel[gw.protocol] || gw.protocol || 'openai')}</span></div><div class="gen-kv-sub mono">${escapeHtml(gw.url || '')}</div></div><div class="gen-kv-actions"><button type="button" class="soft-btn is-sm is-danger" data-del-local-gw="${escapeHtml(gw.id || '')}">删除</button></div></div>`).join('')}</div>`
      : '<div class="quota-note">尚未配置通用本机网关，可添加 Ollama、LM Studio 等回环地址。</div>';
    return `<details class="setting-card setting-fold" id="localGatewaysFold"><summary>通用本机网关与插件配置 <span class="gen-count">${gateways.length}</span></summary>
      <div class="setting-fold-body">
        ${list}
        <form class="gen-form-grid" data-local-gw-form>
          <label class="gen-field"><span class="field-label">名称</span><input class="clean-input" name="name" placeholder="输入网关名称" autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">地址</span><input class="clean-input mono" name="url" placeholder="输入接口地址" required autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">协议</span><select class="clean-input" name="protocol"><option value="openai">openai</option><option value="openai-responses">openai-responses</option><option value="anthropic">anthropic</option></select></label>
          <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">添加本机网关</button><span class="quota-note">仅支持本机地址（127.0.0.1）。</span></div>
        </form>
        <form class="gen-form-grid gen-plugin-form" data-gw-plugin-form>
          <label class="gen-field"><span class="field-label">面板地址</span><input class="clean-input mono" name="panel_url" value="${escapeHtml(plugin.panel_url || '')}" placeholder="输入服务地址" autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">面板 Host</span><input class="clean-input mono" name="panel_host" value="${escapeHtml(plugin.panel_host || '')}" placeholder="输入域名" autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">Sub2API 关注用户名</span><input class="clean-input mono" name="sub2api_admin_user" value="${escapeHtml(plugin.sub2api_admin_user || '')}" placeholder="留空或 * 显示全部" autocomplete="off" /></label>
          <div class="gen-form-actions"><button type="submit" class="soft-btn">保存插件配置</button></div>
        </form>
      </div>
    </details>`;
  }
  function renderWorkbenchCustomPanel() {
    const wc = settingsWb();
    const showAdminUrl = serverSettingsVisible('show_admin_panel');
    const showExit = serverSettingsVisible('show_exits');
    const skillLines = Object.entries(wc.extra_skill_dirs || {}).map(([name, rel]) => `${name}=${rel}`).join('\n');
    const aliasLines = Object.entries(wc.subagent_aliases || {}).map(([alias, target]) => `${alias}=${target}`).join('\n');
    const domains = Array.isArray(wc.extra_auth_domains) ? wc.extra_auth_domains.join(', ') : '';
    const logins = Array.isArray(wc.custom_pty_logins) ? wc.custom_pty_logins : [];
    const loginList = logins.length
      ? `<div class="gen-kv-list">${logins.map((item) => `<div class="gen-kv-row"><div class="gen-kv-main"><div class="gen-kv-title">${escapeHtml(item.label || item.id || '自定义登录')} <span class="gen-tag mono">${escapeHtml(item.id || '')}</span></div><div class="gen-kv-sub mono">${escapeHtml(item.cmd || '')}${item.exit_id && showExit ? ' · 出口 ' + escapeHtml(item.exit_id) : ''}</div></div><div class="gen-kv-actions"><button type="button" class="soft-btn is-sm is-danger" data-del-pty-login="${escapeHtml(item.id || '')}">删除</button></div></div>`).join('')}</div>`
      : '<div class="quota-note">尚未添加自定义终端快捷登录。</div>';
    return `<details class="setting-card setting-fold" id="workbenchCustomFold"><summary>高级通用化配置</summary>
      <div class="setting-fold-body">
        <form class="gen-form-grid" data-wb-custom-form>
          ${showAdminUrl ? `<label class="gen-field is-wide"><span class="field-label">管理台外链 URL</span><input class="clean-input mono" name="admin_panel_url" value="${escapeHtml(state.adminPanelUrl || wc.admin_panel_url || '')}" placeholder="留空则隐藏管理工作台入口" autocomplete="off" /></label>` : `<input type="hidden" name="admin_panel_url" value="${escapeHtml(state.adminPanelUrl || wc.admin_panel_url || '')}" />`}
          <label class="gen-field is-wide"><span class="field-label">受信任外部技能目录（每行 name=rel_path）</span><textarea class="clean-input mono gen-textarea" name="extra_skill_dirs" rows="3" placeholder="名称=相对路径（每行一条）">${escapeHtml(skillLines)}</textarea></label>
          <label class="gen-field is-wide"><span class="field-label">终端登录授权域名（逗号分隔）</span><input class="clean-input mono" name="extra_auth_domains" value="${escapeHtml(domains)}" placeholder="输入域名，逗号分隔" autocomplete="off" /></label>
          <label class="gen-field is-wide"><span class="field-label">子代理自定义别名（每行 alias=engine[:model]）</span><textarea class="clean-input mono gen-textarea" name="subagent_aliases" rows="3" placeholder="别名=引擎:模型（每行一条）">${escapeHtml(aliasLines)}</textarea></label>
          <div class="gen-form-actions"><button type="submit" class="soft-btn is-accent">保存高级配置</button></div>
        </form>
        <div class="gen-subhead">自定义终端快捷登录</div>
        ${loginList}
        <form class="gen-form-grid" data-pty-login-form>
          <label class="gen-field"><span class="field-label">ID</span><input class="clean-input mono" name="id" placeholder="输入标识" pattern="[A-Za-z0-9_-]{1,32}" required autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">按钮名</span><input class="clean-input" name="label" placeholder="输入按钮名称" maxlength="32" required autocomplete="off" /></label>
          <label class="gen-field"><span class="field-label">登录命令</span><input class="clean-input mono" name="cmd" placeholder="输入执行命令" maxlength="200" required autocomplete="off" /></label>
          ${showExit ? `<label class="gen-field"><span class="field-label">出口</span><select class="clean-input" name="exit_id">${settingsExitOptions(settingsDirectExitId(), null)}</select></label>` : `<input type="hidden" name="exit_id" value="${escapeHtml(settingsDirectExitId())}" />`}
          <div class="gen-form-actions"><button type="submit" class="soft-btn">添加登录按钮</button><span class="quota-note">保存后立即刷新终端登录菜单。</span></div>
        </form>
      </div>
    </details>`;
  }
  // 从现有引擎目录实时汇总 CLI 就绪情况，缺省时给柔和兜底文案。
  function coworkCliReadyBadge(){
    const engines=Array.isArray(state.engines)?state.engines:[];
    const total=engines.length;
    if(!total)return '等待服务目录同步';
    const ready=engines.filter(engine=>engine?.logged_in===true).length;
    return `${ready} / ${total} 已就绪`;
  }
  // Cron 卡片轻状态：有常驻任务摘要时展示启用数，否则回退静态能力说明。
  function cronLightBadge(){
    const enabled=Number(state.dotsSummary?.enabled);
    if(Number.isFinite(enabled)&&enabled>0)return `已启用 ${enabled} 项 · 常驻调度`;
    return '可视化规则 · 常驻调度';
  }
  function coworkOverviewItems() {
    const cowork = window.CoworkPreviewBoard?.coworkState;
    const enabledSkills = cowork?.loaded
      ? (Array.isArray(cowork.enabledSkills) ? cowork.enabledSkills : []).filter(id => !(cowork.disabledSkills || []).includes(id)).length
      : null;
    const engines = Array.isArray(state.engines) ? state.engines : [];
    const readyClis = engines.filter(engine => engine?.logged_in === true).length;
    const enabledTasks = Number(state.dotsSummary?.enabled) || 0;
    return [
      ['skills', enabledSkills === null ? '技能 · 助手与市场' : `技能 · ${enabledSkills} 项已启用`],
      ['mcp', 'MCP · 服务与市场'],
      ['plugins', '插件 · Antigravity / Codex / Pi'],
      ['cron', `常驻任务 · ${enabledTasks} 项启用`],
      ['cli', `CLI · ${readyClis} / ${engines.length} 已就绪`]
    ];
  }
  function renderCoworkSettingsCards() {
    const cards = [
      ['cli', 'terminal', 'CLI 发现与内置 Agent', '发现本机已安装的 AI 工具，管理内置助手与执行方式', coworkCliReadyBadge()],
      ['cron', 'clock', '可视化 Cron 速填', '用一句话描述时间即可生成定时规则；对话中输入 <code>/cron</code> 可随时唤起。', cronLightBadge()]
    ];
    const overview = coworkOverviewItems().map(([key, label]) =>
      `<span class="cowork-overview-item" data-cowork-overview="${key}"><i class="live-dot is-ok"></i>${escapeHtml(label)}</span>`
    ).join('');
    return `<div class="ext-hub-banner">
        <div class="ext-hub-banner-copy">
          <strong>扩展中心（Skill · 市场 · MCP · 插件）</strong>
          <span>管理助手、技能、MCP 与插件，探索技能与 MCP 市场，并同步多端原生插件。</span>
        </div>
        <div class="ext-hub-banner-actions" role="group" aria-label="扩展中心快捷入口">
          <button type="button" class="solid-btn is-sm" data-open-ext-hub="skills">打开扩展中心</button>
        </div>
        <div class="cowork-overview-strip" aria-label="扩展与自动化实时状态">${overview}</div>
      </div>` + '<div class="cowork-settings-grid">' + cards.map(([key, icon, title, desc, badge]) =>
      `<article class="cowork-entry-card"><div class="cowork-entry-head"><span class="cowork-entry-icon">${ICONS[icon]}</span><div class="cowork-entry-copy"><h4>${title}</h4></div><button type="button" class="soft-btn is-accent cowork-entry-cta" data-cowork-open="${key}">打开 ›</button></div><p>${desc}</p><span class="cowork-entry-badge"><i class="live-dot is-ok"></i>${escapeHtml(badge)}</span></article>`
    ).join('') + '</div>';
  }
  // 后台推送设置只依赖 B1 的桥接函数；并行模块未就绪时保留可交互的本地降级视图。
  // 每项保持 [key, label, desc, group] 结构，兼容既有 [key] / [key, label] 解构。
  const pushEventOptions = [
    ['done', '任务完成', '对话轮次结束时发送提醒', 'chat'],
    ['needs_confirm', '待确认', '需要人工确认或继续时提醒', 'chat'],
    ['error', '异常中断', '任务异常终止或失败时提醒', 'chat'],
    ['dots', '定时主动任务', '定时主动任务执行后提醒', 'auto'],
    ['pc_done', '本机会话', '本机同步会话完成时提醒', 'chat'],
    ['remind', '长任务提醒', '', 'chat'],
    ['question_remind', '待回答催办', '出现待回答提问时立即催办', 'chat'],
    ['relay', '跨会话接力通知', '跨会话接力触发或完成时提醒', 'auto'],
    ['action_approval', '高风险动作审批', '遇到高风险操作待审批时提醒', 'auto'],
    ['event_trigger', '定时与事件触发器', '定时与事件触发器命中时提醒', 'auto'],
  ];
  const PUSH_EVENT_GROUPS = [
    ['chat', '对话与任务'],
    ['auto', '自动化与协作'],
  ];
  // 全局提醒阈值前端状态：默认 30 分钟，可由 pushConfig.reminder_settings 或接口同步覆盖。
  if (typeof state !== 'undefined' && state && (!state.reminderSettings || typeof state.reminderSettings !== 'object')) {
    state.reminderSettings = { long_task_threshold_min: 30 };
  }
  // 事件开关缺省开启，但后端明确返回 false 时必须保留；保存时发送完整集合，避免遗漏新增项。
  function pushEventSettingsSnapshot(config = pushConfigSnapshot()) {
    const events = config && typeof config === 'object' && config.events && typeof config.events === 'object' ? config.events : {};
    return Object.fromEntries(pushEventOptions.map(([key]) => [key, events[key] !== false]));
  }
  function pushConfigSnapshot(){
    const config=state.pushConfig;
    return config && typeof config==='object' ? config : {};
  }
  function pushEnvSnapshot(){
    if(typeof detectPushEnv==='function'){
      try{return detectPushEnv() || {};}catch(_){}
    }
    return {reasonCode:'push_bridge_pending',reasonText:'推送模块正在加载',deviceLabel:'当前设备',platform:'unknown'};
  }
  // 读取或生成本机推送设备标识；localStorage 不可用时回退到进程内临时标识。
  let pushDeviceIdFallback = '';
  function getLocalPushDeviceId() {
    try {
      if (typeof localStorage !== 'undefined') {
        const stored = localStorage.getItem('tailai_push_device_id');
        if (stored && String(stored).trim()) return String(stored).trim();
      }
    } catch (_) {}
    if (!pushDeviceIdFallback) {
      try {
        const cryptoObj = typeof crypto !== 'undefined' ? crypto : (typeof window !== 'undefined' ? window.crypto : null);
        const randomId = cryptoObj && typeof cryptoObj.randomUUID === 'function' ? cryptoObj.randomUUID() : '';
        pushDeviceIdFallback = randomId || ('pushdev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
      } catch (_) {
        pushDeviceIdFallback = 'pushdev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      }
    }
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
        localStorage.setItem('tailai_push_device_id', pushDeviceIdFallback);
      }
    } catch (_) {}
    return pushDeviceIdFallback;
  }
  // 计算推送端点 SHA-256 摘要前 16 位小写十六进制，与服务端 endpoint_hash 口径一致。
  async function computePushEndpointHash(endpoint) {
    const text = String(endpoint || '');
    if (!text) return '';
    try {
      const cryptoObj = typeof crypto !== 'undefined' ? crypto : (typeof window !== 'undefined' ? window.crypto : null);
      const subtle = cryptoObj && cryptoObj.subtle;
      if (!subtle || typeof subtle.digest !== 'function' || typeof TextEncoder !== 'function') return '';
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
    } catch (_) {
      return '';
    }
  }
  // 空闲预热本机推送状态：仅真实浏览器、已授权且存在 fetch 时静默执行，失败不抛错。
  let pushStateHydratePromise = null;
  function ensurePushStateHydrated() {
    if (pushStateHydratePromise) return pushStateHydratePromise;
    let eligible = false;
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : (typeof window !== 'undefined' ? window.navigator : null);
      const notificationCtor = typeof Notification !== 'undefined' ? Notification : (typeof window !== 'undefined' ? window.Notification : undefined);
      const fetchFn = typeof fetch === 'function' ? fetch : (typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch : null);
      eligible = typeof window !== 'undefined' && Boolean(window)
        && Boolean(nav?.serviceWorker)
        && notificationCtor?.permission === 'granted'
        && typeof fetchFn === 'function';
    } catch (_) {
      eligible = false;
    }
    if (!eligible) return Promise.resolve(state.pushConfig || null);
    pushStateHydratePromise = (async () => {
      try {
        let subscription = null;
        try {
          const nav = typeof navigator !== 'undefined' ? navigator : window.navigator;
          const container = nav.serviceWorker;
          let registration;
          if (typeof container.getRegistration === 'function') registration = await container.getRegistration();
          else if (typeof container.ready?.then === 'function') registration = await container.ready;
          if (typeof registration?.pushManager?.getSubscription === 'function') subscription = await registration.pushManager.getSubscription();
        } catch (_) {}
        const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint : '';
        state.localPushEndpoint = endpoint;
        state.localPushEndpointHash = endpoint ? await computePushEndpointHash(endpoint) : '';
        try {
          const fetchFn = typeof fetch === 'function' ? fetch : window.fetch;
          const resp = await fetchFn('/api/push/config', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
          if (resp && resp.ok !== false) {
            const data = await resp.json().catch(() => null);
            if (data && typeof data === 'object' && !Array.isArray(data)) state.pushConfig = data;
          }
        } catch (_) {}
      } catch (_) {}
      return state.pushConfig || null;
    })();
    return pushStateHydratePromise;
  }
  function pushLocalSubscription(config){
    const subscriptions=(Array.isArray(config.subscriptions)?config.subscriptions:[]).filter(Boolean);
    let localSubId=String(state.localPushSubId || '');
    if(!localSubId){
      try{localSubId=String(localStorage.getItem('tailai_push_sub_id') || '');}catch(_){}
    }
    // Apple 多台设备常共用 web.push.apple.com，必须先按订阅 ID / 完整端点精确匹配。
    if(localSubId){
      const exact=subscriptions.find(item=>String(item.id)===localSubId);
      if(exact)return exact;
    }
    const local=state.localPushEndpoint || '';
    if(local){
      const exact=subscriptions.find(item=>item.endpoint===local || item.endpoint_full===local);
      if(exact)return exact;
    }
    // 端点哈希与设备标识均为跨端精准匹配依据，优先于域名模糊兜底。
    const localHash=String(state.localPushEndpointHash || '');
    if(localHash){
      const byHash=subscriptions.find(item=>String(item.endpoint_hash || '')===localHash);
      if(byHash)return byHash;
    }
    const deviceId=getLocalPushDeviceId();
    if(deviceId){
      const byDevice=subscriptions.find(item=>String(item.device_id || '')===deviceId);
      if(byDevice)return byDevice;
    }
    const hosts=subscriptions.filter(item=>item.endpoint_host && local.includes(item.endpoint_host));
    if(!localSubId && local && hosts.length===1)return hosts[0];
    return subscriptions.find(item=>item.is_current===true) || null;
  }
  let pushActionNotice={text:'',isError:false};
  function setPushActionNotice(text,isError=false){
    pushActionNotice={text:String(text || ''),isError:Boolean(isError)};
    const status=$('pushActionStatus');
    if(status){status.textContent=pushActionNotice.text;status.classList.toggle('is-error',pushActionNotice.isError);}
  }
  function pushEventScopeSummary(config=pushConfigSnapshot()){
    const events=config&&typeof config==='object'&&config.events&&typeof config.events==='object'?config.events:{};
    const count=pushEventOptions.filter(([key])=>events[key]!==false).length;
    return `通知事件范围（已开启 ${count}/${pushEventOptions.length}）`;
  }
  let reminderSettingsLoaded=false;
  let reminderSettingsLoading=null;
  let reminderStatusText='';
  function reminderThresholdNumber(value,fallback=NaN){
    const num=Number(value);
    return Number.isInteger(num)&&num>=5&&num<=240?num:fallback;
  }
  function ensureReminderSettings(){
    const existing=state.reminderSettings&&typeof state.reminderSettings==='object'?state.reminderSettings:null;
    let threshold=existing?reminderThresholdNumber(existing.long_task_threshold_min):NaN;
    if(!Number.isFinite(threshold)){
      const pushReminder=state.pushConfig&&typeof state.pushConfig==='object'&&state.pushConfig.reminder_settings&&typeof state.pushConfig.reminder_settings==='object'
        ?state.pushConfig.reminder_settings:null;
      threshold=pushReminder?reminderThresholdNumber(pushReminder.long_task_threshold_min):NaN;
    }
    if(!Number.isFinite(threshold))threshold=30;
    if(!existing)state.reminderSettings={long_task_threshold_min:threshold};
    else if(existing.long_task_threshold_min!==threshold)existing.long_task_threshold_min=threshold;
    return state.reminderSettings;
  }
  function reminderThresholdValue(){
    return ensureReminderSettings().long_task_threshold_min;
  }
  function pushEventGroupOf(key){
    const row=pushEventOptions.find(item=>item[0]===key);
    if(row&&row[3])return row[3];
    return ['done','needs_confirm','error','remind','question_remind','pc_done'].includes(key)?'chat':'auto';
  }
  function pushEventDesc(key,threshold=reminderThresholdValue()){
    if(key==='remind')return `运行超过 ${threshold} 分钟后完成时提醒`;
    const row=pushEventOptions.find(item=>item[0]===key);
    return row&&row[2]?row[2]:'';
  }
  function applyReminderSettingsPayload(payload){
    if(!payload||typeof payload!=='object')return false;
    const nested=payload.reminder_settings&&typeof payload.reminder_settings==='object'?payload.reminder_settings:null;
    const threshold=reminderThresholdNumber(payload.long_task_threshold_min!==undefined?payload.long_task_threshold_min:nested?.long_task_threshold_min);
    if(!Number.isFinite(threshold))return false;
    ensureReminderSettings().long_task_threshold_min=threshold;
    const config=state.pushConfig;
    if(config&&typeof config==='object'&&config.reminder_settings&&typeof config.reminder_settings==='object'){
      config.reminder_settings.long_task_threshold_min=threshold;
    }
    return true;
  }
  function findReminderNode(id){
    try{
      if(typeof $==='function'){
        const node=$(id);
        if(node)return node;
      }
    }catch(_){}
    try{
      if(typeof document!=='undefined'&&document&&typeof document.getElementById==='function')return document.getElementById(id);
    }catch(_){}
    return null;
  }
  function setReminderInlineStatus(text,isError=false){
    reminderStatusText=String(text||'');
    const status=findReminderNode('pushReminderStatus');
    if(status){
      status.textContent=reminderStatusText;
      if(status.classList&&typeof status.classList.toggle==='function')status.classList.toggle('is-error',Boolean(isError));
    }
  }
  function syncReminderControlsUI(thresholdOverride){
    const threshold=reminderThresholdNumber(thresholdOverride,reminderThresholdValue());
    const input=findReminderNode('pushLongTaskThresholdInput');
    if(input&&String(input.value)!==String(threshold))input.value=String(threshold);
    let presets=[];
    try{
      if(typeof document!=='undefined'&&document&&typeof document.querySelectorAll==='function'){
        presets=Array.from(document.querySelectorAll('[data-reminder-preset]'));
      }
    }catch(_){}
    presets.forEach(btn=>{
      const active=Number(btn?.dataset?.reminderPreset)===threshold;
      if(btn?.classList&&typeof btn.classList.toggle==='function')btn.classList.toggle('is-active',active);
      if(typeof btn?.setAttribute==='function')btn.setAttribute('aria-pressed',String(active));
    });
    let descNode=null;
    try{
      if(typeof document!=='undefined'&&document&&typeof document.querySelector==='function'){
        descNode=document.querySelector('[data-push-event-desc="remind"]');
      }
    }catch(_){}
    if(descNode)descNode.textContent=pushEventDesc('remind',threshold);
    return threshold;
  }
  async function loadReminderSettings(force=false){
    const settings=ensureReminderSettings();
    const pushReminder=state.pushConfig&&typeof state.pushConfig==='object'&&state.pushConfig.reminder_settings&&typeof state.pushConfig.reminder_settings==='object'
      ?state.pushConfig.reminder_settings:null;
    if(pushReminder&&!reminderSettingsLoaded){
      const pushed=reminderThresholdNumber(pushReminder.long_task_threshold_min);
      if(Number.isFinite(pushed))settings.long_task_threshold_min=pushed;
    }
    if(!force&&reminderSettingsLoaded){
      syncReminderControlsUI();
      return settings;
    }
    if(!force&&reminderSettingsLoading)return reminderSettingsLoading;
    if(typeof apiFetch!=='function'){
      syncReminderControlsUI();
      return settings;
    }
    const task=(async()=>{
      try{
        const data=await apiFetch('/api/reminders/settings',{method:'GET',silent:true});
        if(applyReminderSettingsPayload(data))reminderSettingsLoaded=true;
      }catch(_){
        // 静默容错：读取失败时沿用本地默认值，不打断通知设置页。
      }
      syncReminderControlsUI();
      return ensureReminderSettings();
    })();
    reminderSettingsLoading=task;
    try{
      return await task;
    }finally{
      if(reminderSettingsLoading===task)reminderSettingsLoading=null;
    }
  }
  async function saveReminderThreshold(minutes,triggerEl){
    const value=reminderThresholdNumber(minutes);
    if(!Number.isFinite(value)){
      setReminderInlineStatus('请输入 5–240 的整数分钟',true);
      if(typeof showToast==='function')showToast('长任务提醒阈值需为 5–240 的整数分钟');
      return false;
    }
    if(typeof apiFetch!=='function'){
      setReminderInlineStatus('推送模块尚未就绪，请稍后重试',true);
      if(typeof showToast==='function')showToast('推送模块尚未就绪，请稍后重试');
      return false;
    }
    const isTriggerButton=triggerEl&&typeof triggerEl==='object'
      &&(triggerEl.tagName==='BUTTON'||(triggerEl.dataset&&(triggerEl.dataset.reminderSave!==undefined||triggerEl.dataset.reminderPreset!==undefined)));
    const triggerButton=isTriggerButton&&typeof triggerEl.disabled==='boolean'?triggerEl:null;
    const originalText=triggerButton&&typeof triggerButton.textContent==='string'?triggerButton.textContent:'';
    if(triggerButton)triggerButton.disabled=true;
    try{
      const saved=await apiFetch('/api/reminders/settings',{
        method:'POST',
        silent:true,
        body:JSON.stringify({long_task_threshold_min:value}),
      });
      if(saved&&saved.ok===false)throw Error(saved.error||saved.detail||'保存失败');
      const finalThreshold=applyReminderSettingsPayload(saved)?reminderThresholdValue():value;
      ensureReminderSettings().long_task_threshold_min=finalThreshold;
      reminderSettingsLoaded=true;
      syncReminderControlsUI(finalThreshold);
      setReminderInlineStatus(`已保存：长任务提醒阈值为 ${finalThreshold} 分钟`);
      if(typeof markSettingsSavedFlash==='function')markSettingsSavedFlash('已即时保存');
      return true;
    }catch(err){
      const msg=err&&err.message?err.message:'保存失败';
      setReminderInlineStatus('保存失败：'+msg,true);
      if(typeof showToast==='function')showToast('保存失败：'+msg);
      return false;
    }finally{
      if(triggerButton){
        triggerButton.disabled=false;
        if(originalText)triggerButton.textContent=originalText;
      }
    }
  }
  if(typeof window!=='undefined'&&typeof window.addEventListener==='function'){
    // 外部弹窗（/remind 或单会话菜单）更新全局阈值后，同步本地状态并局部刷新控件。
    window.addEventListener('tailai:reminder-settings-updated',event=>{
      const detail=event&&event.detail;
      const nested=detail&&typeof detail==='object'?(detail.reminder_settings||detail.settings):null;
      const raw=typeof detail==='number'?detail
        :(detail&&typeof detail==='object'
          ?(detail.long_task_threshold_min!==undefined?detail.long_task_threshold_min
            :(nested&&nested.long_task_threshold_min!==undefined?nested.long_task_threshold_min
              :(detail.global&&detail.global.long_task_threshold_min!==undefined?detail.global.long_task_threshold_min:detail.threshold)))
          :undefined);
      const next=reminderThresholdNumber(raw);
      if(!Number.isFinite(next)){
        reminderSettingsLoaded=false;
        void loadReminderSettings(true);
        return;
      }
      const settings=ensureReminderSettings();
      settings.long_task_threshold_min=next;
      reminderSettingsLoaded=true;
      const config=state.pushConfig;
      if(config&&typeof config==='object'&&config.reminder_settings&&typeof config.reminder_settings==='object'){
        config.reminder_settings.long_task_threshold_min=next;
      }
      syncReminderControlsUI(next);
      setReminderInlineStatus(`已同步全局阈值：${next} 分钟`);
    });
  }
  function renderPushSettingsBlock(opts={}){
    const config=pushConfigSnapshot(), env=pushEnvSnapshot();
    const bark=config.bark || {}, webhook=config.webhook || {};
    const events=config.events || {}, subscriptions=Array.isArray(config.subscriptions)?config.subscriptions:[];
    const local=pushLocalSubscription(config), secure=env.isSecureContext!==false;
    const canSubscribe=Boolean(env.canWebPush && (config.web_push_ready !== false || config.vapid_public_key));
    const perm=env.notificationPermission || (typeof Notification !== 'undefined' && typeof Notification.permission === 'string' ? Notification.permission : '');
    const permissionDenied=!local && env.reasonCode==='ok' && perm==='denied';
    let envLabel='未开启', envClass='';
    if(local){envLabel='已开启本设备推送';envClass='is-ok';}
    else if(permissionDenied){envLabel='通知权限已拒绝';envClass='is-warn';}
    else if(env.reasonCode==='ios_need_pwa'){envLabel='iPad 需添加到主屏幕';envClass='is-warn';}
    else if(!secure){envLabel='需 HTTPS';envClass='is-warn';}
    else if(env.reasonCode && env.reasonCode!=='ready' && env.reasonCode!=='ok'){envLabel='当前环境未就绪';envClass='is-warn';}
    let envHint=local?'关闭页面后也能收到提醒':String(env.reasonText || (canSubscribe?'开启后可在关闭页面时接收提醒':'请使用支持推送的浏览器'));
    if(permissionDenied){
      envHint=env.isAppleTouch
        ? '通知权限已被系统拒绝，请在 iPad「设置 → 通知 → CrewDeck」开启后重试；若列表无 CrewDeck，请移除主屏图标后用 Safari 重新「添加到主屏幕」'
        : '通知权限已被浏览器阻止，请在地址栏站点权限中允许通知后重试';
    }
    const guide=env.reasonCode==='ios_need_pwa'?`<div class="push-pwa-guide" id="pushPwaGuide" role="note"><strong>在 iPad 上启用</strong><ol><li>使用 Safari 打开本站 HTTPS 入口</li><li>点「分享」→「添加到主屏幕」</li><li>从桌面图标打开本页，再点「开启本设备推送」</li></ol></div>`:'';
    const threshold=reminderThresholdValue();
    const reminderStatus=typeof reminderStatusText==='string'?reminderStatusText:'';
    const eventFoldOpen=(()=>{
      if(opts&&typeof opts.eventFoldOpen==='boolean')return opts.eventFoldOpen;
      const existing=findReminderNode('pushEventScopeFold');
      return existing?existing.open===true:true;
    })();
    const eventGroups=PUSH_EVENT_GROUPS.map(([groupKey,groupTitle])=>{
      const groupKeys=groupKey==='chat'
        ?['done','needs_confirm','error','remind','question_remind','pc_done']
        :['dots','relay','action_approval','event_trigger'];
      const buttons=pushEventOptions
        .filter(([key])=>pushEventGroupOf(key)===groupKey)
        .sort((a,b)=>groupKeys.indexOf(a[0])-groupKeys.indexOf(b[0]))
        .map(([key,label])=>{
          const enabled=events[key]!==false;
          const desc=pushEventDesc(key,threshold);
          return `<button type="button" class="push-event-pill${enabled?' is-active':''}" data-push-event="${key}" aria-pressed="${enabled}"><span class="push-event-copy"><strong class="push-event-title">${escapeHtml(label)}</strong><small class="push-event-desc" data-push-event-desc="${key}">${escapeHtml(desc)}</small></span><span class="push-event-toggle" aria-hidden="true"><span class="push-event-thumb"></span></span></button>`;
        }).join('');
      return `<div class="push-event-group" data-push-event-group="${groupKey}"><div class="push-event-group-title">${groupTitle}</div><div class="push-event-grid">${buttons}</div></div>`;
    }).join('');
    const thresholdPresets=[15,30,60].map(m=>`<button type="button" class="push-preset-btn${threshold===m?' is-active':''}" data-reminder-preset="${m}" aria-pressed="${threshold===m}">${m} 分</button>`).join('');
    const devices=subscriptions.length?`<section class="push-device-section" aria-labelledby="pushDeviceTitle"><h5 id="pushDeviceTitle">已订阅设备</h5><div class="push-device-list">${subscriptions.map(item=>{
      const id=String(item.id ?? ''), current=item===local;
      const name=item.label || env.deviceLabel || '未命名设备';
      const host=item.endpoint_host || item.endpoint_masked || '设备地址未知';
      return `<div class="push-device-row"><div class="push-device-copy"><div class="push-device-name"><strong>${escapeHtml(name)}</strong>${current?'<span class="push-tag is-current">当前设备</span>':''}<span class="push-tag">${escapeHtml(item.platform || '浏览器')}</span></div><small class="push-device-host" title="${escapeHtml(item.endpoint_masked || host)}">${escapeHtml(host)}</small>${item.last_error?`<small class="push-device-error">最近错误：${escapeHtml(item.last_error)}</small>`:''}</div><button type="button" class="soft-btn is-sm push-remove-btn" data-push-remove="${escapeHtml(id)}"${id?'':' disabled'}>移除</button></div>`;
    }).join('')}</div></section>`:'';
    const barkConfigured=Boolean(bark.configured), webhookConfigured=Boolean(webhook.configured);
    const baseUrl=config.public_base_url || (typeof location!=='undefined' && location.origin && location.origin!=='null'?location.origin:'https://ai.example.com');
    return `<section class="push-settings-card" aria-labelledby="pushDeviceHeading">
      <div class="push-section push-device-section-top">
        <div class="push-device-head"><div class="push-device-copy"><h5 id="pushDeviceHeading">本设备后台推送</h5><p id="pushEnvHint">${escapeHtml(envHint)}</p></div><span id="pushEnvStatus" class="push-status-pill ${envClass}">${envLabel}</span></div>
        ${guide}
        <div class="push-actions"><button type="button" class="soft-btn is-accent" id="pushSubscribeBtn" data-push-action="subscribe"${canSubscribe?'':' disabled'}>${local?'关闭本设备推送':'开启本设备推送'}</button><button type="button" class="soft-btn" id="pushTestBtn" data-push-action="test"${local?'':' disabled'}>发测试推送</button></div>
        <p id="pushActionStatus" class="push-action-status${pushActionNotice.isError?' is-error':''}" role="status" aria-live="polite">${escapeHtml(pushActionNotice.text)}</p>
      </div>
      <section class="push-section push-reminder-section" id="pushReminderRulesSection" data-v2-anchor="push_reminder_rules" aria-labelledby="pushReminderHeading">
        <div class="push-section-head"><h5 id="pushReminderHeading">提醒规则与长任务阈值</h5><span id="pushReminderStatus" class="push-inline-status" role="status" aria-live="polite">${escapeHtml(reminderStatus)}</span></div>
        <div class="push-threshold-row">
          <div class="push-threshold-copy"><strong>长任务提醒阈值</strong><small>超过该时长且完成时推送，单会话可在会话菜单单独覆盖</small></div>
          <div class="push-threshold-controls">
            <div class="push-threshold-presets" role="group" aria-label="长任务阈值快捷选项">${thresholdPresets}</div>
            <div class="push-threshold-input-wrap"><input type="number" inputmode="numeric" min="5" max="240" id="pushLongTaskThresholdInput" class="clean-input push-threshold-input" value="${threshold}" aria-label="长任务提醒阈值（分钟）" /><span class="push-threshold-unit">分钟</span></div>
            <button type="button" class="soft-btn is-sm push-threshold-save-btn" id="pushLongTaskThresholdSaveBtn" data-reminder-save="1">应用</button>
          </div>
        </div>
      </section>
      <details class="settings-fold-card push-event-fold" id="pushEventScopeFold"${eventFoldOpen?' open':''}><summary>${pushEventScopeSummary(config)}</summary><div class="push-event-section" id="pushEventPills" role="group" aria-label="推送事件范围">${eventGroups}</div></details>
      ${devices}
      <details id="pushExternalChannels" class="setting-fold push-external-fold"><summary>Bark 与 Webhook</summary><div class="setting-fold-body push-external-body">
        <form class="push-form push-base-form" data-push-form="base"><label class="push-field push-field-wide"><span>通知点击跳转地址</span><input class="clean-input" id="pushPublicBaseUrl" name="public_base_url" type="url" inputmode="url" value="${escapeHtml(baseUrl)}" placeholder="输入公网访问地址" autocomplete="url" /><small class="push-field-hint">网页推送与 IM 聊天通道（微信/飞书/Telegram）共用此跳转地址</small></label><div class="push-form-actions"><button type="submit" class="soft-btn is-sm" id="pushSaveBaseBtn">保存基础网址</button></div></form>
        <details class="settings-fold-card push-channel-fold" id="pushBarkFold"><summary>Bark 配置</summary><section class="push-channel-card" aria-labelledby="pushBarkTitle"><div class="push-channel-head"><h5 id="pushBarkTitle">Bark</h5><button type="button" class="setting-switch" role="switch" aria-checked="${Boolean(bark.enabled)}" aria-label="启用 Bark" data-push-toggle="bark" data-value="${!bark.enabled}"><span class="switch-thumb"></span></button></div>
          <form class="push-form" data-push-form="bark"><label class="push-field push-field-wide"><span>Bark 推送地址</span><input class="clean-input" id="pushBarkUrl" name="url" type="url" inputmode="url" autocomplete="off" placeholder="${escapeHtml(barkConfigured?bark.url_masked || '已配置，留空保持不变':'输入 Bark 推送地址')}" /><button type="button" class="push-clear-btn" data-push-clear="bark"${barkConfigured?'':' disabled'}>清空</button></label><label class="push-field"><span>分组</span><input class="clean-input" id="pushBarkGroup" name="group" value="${escapeHtml(bark.group || '')}" placeholder="输入推送分组" autocomplete="off" /></label><label class="push-field"><span>级别</span><select class="clean-input" id="pushBarkLevel" name="level"><option value="timeSensitive"${bark.level==='timeSensitive'?' selected':''}>时效性 · 可穿透专注模式</option><option value="active"${bark.level!=='timeSensitive' && bark.level!=='passive'?' selected':''}>默认</option><option value="passive"${bark.level==='passive'?' selected':''}>静默</option></select></label><label class="push-field push-field-wide"><span>铃声 <small>可选</small></span><input class="clean-input" id="pushBarkSound" name="sound" value="${escapeHtml(bark.sound || '')}" placeholder="留空使用 Bark 默认铃声" autocomplete="off" /></label><div class="push-form-actions"><button type="submit" class="soft-btn is-sm" id="pushSaveBarkBtn">保存 Bark</button><button type="button" class="soft-btn is-sm" id="pushTestBarkBtn" data-push-action="test" data-channel="bark"${barkConfigured?'':' disabled'}>测试 Bark</button></div></form>
        </section></details>
        <details class="settings-fold-card push-channel-fold" id="pushWebhookFold"><summary>Webhook 配置</summary><section class="push-channel-card" aria-labelledby="pushWebhookTitle"><div class="push-channel-head"><h5 id="pushWebhookTitle">Webhook</h5><button type="button" class="setting-switch" role="switch" aria-checked="${Boolean(webhook.enabled)}" aria-label="启用 Webhook" data-push-toggle="webhook" data-value="${!webhook.enabled}"><span class="switch-thumb"></span></button></div>
          <form class="push-form" data-push-form="webhook"><label class="push-field"><span>格式</span><select class="clean-input" id="pushWebhookFormat" name="format"><option value="generic"${webhook.format!=='ntfy' && webhook.format!=='feishu'?' selected':''}>通用 JSON</option><option value="ntfy"${webhook.format==='ntfy'?' selected':''}>ntfy</option><option value="feishu"${webhook.format==='feishu'?' selected':''}>飞书</option></select></label><label class="push-field"><span>密钥 Secret <small>可选</small></span><input class="clean-input" id="pushWebhookSecret" name="secret" type="password" autocomplete="new-password" placeholder="${webhook.secret_configured?'已配置，留空保持不变':'可选'}" /></label><label class="push-field push-field-wide"><span>Webhook 地址</span><input class="clean-input" id="pushWebhookUrl" name="url" type="url" inputmode="url" autocomplete="off" placeholder="${escapeHtml(webhookConfigured?webhook.url_masked || '已配置，留空保持不变':'输入 Webhook 地址')}" /><button type="button" class="push-clear-btn" data-push-clear="webhook"${webhookConfigured?'':' disabled'}>清空</button></label><div class="push-form-actions"><button type="submit" class="soft-btn is-sm" id="pushSaveWebhookBtn">保存 Webhook</button><button type="button" class="soft-btn is-sm" id="pushTestWebhookBtn" data-push-action="test" data-channel="webhook"${webhookConfigured?'':' disabled'}>测试 Webhook</button></div></form>
        </section></details>
      </div></details>
    </section>`;
  }
  let pushRefreshSeq=0;
  async function refreshPushSettingsBlock(force=false){
    const seq=++pushRefreshSeq;
    let reminderTask=Promise.resolve(null);
    if(typeof loadReminderSettings==='function'){
      try{reminderTask=Promise.resolve(loadReminderSettings(force)).catch(()=>null);}catch(_){reminderTask=Promise.resolve(null);}
    }
    if(typeof loadPushConfig!=='function'){
      await reminderTask;
      return pushConfigSnapshot();
    }
    try{
      const config=await loadPushConfig(force);
      if(config && typeof config==='object')state.pushConfig=config;
    }catch(err){
      if(seq===pushRefreshSeq)showToast(err.message || '推送配置读取失败');
    }
    const block=$('pushSettingsBlock');
    if(block && $('settingsPane')?.dataset.tab==='channels' && seq===pushRefreshSeq){
      // 后台刷新不得冲掉用户正在编辑的推送表单，有脏表单时直接返回当前快照。
      if(!force && typeof block.querySelectorAll==='function' && Array.from(block.querySelectorAll('form')).some(form=>isSettingsFormDirty(form))){
        await reminderTask;
        return pushConfigSnapshot();
      }
      const open=block.querySelector('#pushExternalChannels')?.open;
      const foldIds=['pushEventScopeFold','pushBarkFold','pushWebhookFold'];
      const foldState=Object.fromEntries(foldIds.map(id=>[id,block.querySelector('#'+id)?.open===true]));
      const eventFoldExists=Boolean(block.querySelector('#pushEventScopeFold'));
      const eventFoldOpen=eventFoldExists?foldState.pushEventScopeFold:true;
      const focused=block.contains(document.activeElement)?document.activeElement.id:'';
      const top=block.getBoundingClientRect().top;
      block.innerHTML=renderPushSettingsBlock({eventFoldOpen});
      if(open)$('pushExternalChannels').open=true;
      for(const id of foldIds){const fold=$(id);if(fold&&foldState[id])fold.open=true;}
      if(focused)$(focused)?.focus({preventScroll:true});
      else if(top<0){
        if(typeof scrollChildIntoContainer==='function')scrollChildIntoContainer(null,block,{block:'nearest'});
        else block.scrollIntoView({block:'nearest'});
      }
      // 重绘后重建基线并同步底栏，避免新表单被误判为「未保存」。
      captureSettingsBaselines(block,{force:true});
      syncSettingsSaveBar();
    }
    await reminderTask;
    if(typeof syncReminderControlsUI==='function')syncReminderControlsUI();
    return pushConfigSnapshot();
  }
  async function runPushSettingsAction(button, pendingText, action, successText, opts = {}){
    if(!button || button.disabled)return false;
    const original=button.textContent;
    try{
      const pending=action();
      button.disabled=true;button.textContent=pendingText;
      setPushActionNotice(pendingText);
      const result=await pending;
      if(result && result.ok===false)throw Error(result.message || result.error || result.detail || '操作失败');
      const results=result?.results;
      const failed=Array.isArray(results)?results.find(item=>item?.ok===false)
        : results && typeof results==='object'?Object.values(results).find(item=>item?.ok===false):null;
      if(failed)throw Error(failed.error || failed.detail || failed.message || '测试推送发送失败');
      const msg=typeof successText==='function'?successText(result):successText;
      if(msg===false){
        const env=pushEnvSnapshot();
        let failureText='';
        if(env.reasonCode && env.reasonCode!=='ok' && env.reasonCode!=='ready'){
          failureText=String(env.reasonText || '请按指引完成环境准备后重试');
        }else{
          const permissionError=String(state.lastPushPermissionError || '').trim();
          failureText=permissionError || (env.isAppleTouch
            ? '通知权限已被系统拒绝，请在 iPad「设置 → 通知 → CrewDeck」开启后重试；若列表无 CrewDeck，请移除主屏图标后用 Safari 重新「添加到主屏幕」'
            : '通知权限已被浏览器阻止，请在地址栏站点权限中允许通知后重试');
        }
        if(!failureText.startsWith('本设备推送未开启'))failureText=`本设备推送未开启：${failureText}`;
        setPushActionNotice(failureText,true);
        return false;
      }
      setPushActionNotice(msg);
      showToast(msg);
      return true;
    }catch(err){
      setPushActionNotice(err.message || '操作失败，请重试',true);
      showToast(err.message || '操作失败，请重试');
      return false;
    }finally{
      if(button.isConnected){button.disabled=false;button.textContent=original;}
      // 批量保存时跳过重绘，避免重建 DOM 让后续表单脱离文档。
      if(opts.skipRefresh)syncSettingsSaveBar();
      else await refreshPushSettingsBlock(true);
    }
  }
  function pushSettingsPatch(form, channel){
    const value=name=>String(form.elements[name]?.value ?? '').trim();
    const config=pushConfigSnapshot();
    if(channel==='base')return {public_base_url:value('public_base_url')};
    if(channel==='bark'){
      const patch={bark:{enabled:Boolean(config.bark?.enabled),group:value('group'),level:value('level'),sound:value('sound')}};
      const url=value('url');
      if(form.dataset.clearUrl==='1' && !url)patch.bark.clear_url=true;
      else if(url || !config.bark?.configured)patch.bark.url=url;
      return patch;
    }
    const patch={webhook:{enabled:Boolean(config.webhook?.enabled),format:value('format')}};
    const url=value('url'), secret=value('secret');
    if(form.dataset.clearUrl==='1' && !url)patch.webhook.clear_url=true;
    else if(url || !config.webhook?.configured)patch.webhook.url=url;
    if(secret)patch.webhook.secret=secret;
    return patch;
  }
  async function handlePushSettingsForm(form, opts = {}){
    const channel=form.dataset.pushForm;
    if(!['base','bark','webhook'].includes(channel) || typeof savePushSettings!=='function')return false;
    const button=form.querySelector('button[type="submit"]');
    const ok=await runPushSettingsAction(button, '保存中…', async()=>{
      const config=await savePushSettings(pushSettingsPatch(form, channel));
      if(config && typeof config==='object')state.pushConfig=config;
      return config;
    }, channel==='base'?'基础网址已保存':channel==='bark'?'Bark 已保存':'Webhook 已保存', opts);
    // 保存成功即刷新该表单基线；批量保存时由外层统一提示，不逐表闪显。
    if(ok){
      resetSettingsFormBaseline(form);
      if(!opts.skipRefresh)markSettingsSavedFlash('已保存');
    }
    return ok;
  }
  async function handlePushSettingsClick(button){
    if(button.disabled)return;
    const action=button.dataset.pushAction;
    if(action){
      const subscribe=action==='subscribe', local=pushLocalSubscription(pushConfigSnapshot());
      if(subscribe)state.lastPushPermissionError='';
      // B1 函数位于构建 IIFE 的词法作用域，必须直接调用，不能挂到 globalThis。
      const fn=subscribe
        ? (local ? (typeof unsubscribeWebPush==='function'?unsubscribeWebPush:null) : (typeof subscribeWebPush==='function'?subscribeWebPush:null))
        : (typeof sendPushTest==='function'?sendPushTest:null);
      if(!fn){showToast('推送模块尚未就绪，请稍后重试');return;}
      const testing=action==='test', channel=testing?(button.dataset.channel || 'web_push'):'';
      const subscriptionId=testing?(channel==='web_push'?(local?.id || ''):''):'';
      return runPushSettingsAction(button, testing?'发送中…':subscribe?'处理中…':'关闭中…',
        ()=>fn(...(testing?[channel,subscriptionId]:[])),
        testing?'测试推送已发送':local?'本设备推送已关闭':(res=>res?'本设备推送已开启':false));
    }
    const removeId=button.dataset.pushRemove;
    if(removeId){
      if(typeof removePushSubscription!=='function'){showToast('推送模块尚未就绪，请稍后重试');return;}
      return runPushSettingsAction(button, '移除中…', ()=>removePushSubscription(removeId), '设备已移除');
    }
    const clear=button.dataset.pushClear;
    if(clear==='bark' || clear==='webhook'){
      const form=button.closest('form');form.elements.url.value='';
      form.dataset.clearUrl='1';
      form.elements.url.placeholder='保存后清空已配置地址';
      button.disabled=true;syncSettingsSaveBar();return;
    }
    const eventKey=button.dataset.pushEvent;
    if(eventKey && pushEventOptions.some(([key])=>key===eventKey)){
      const enabled=button.getAttribute('aria-pressed')!=='true';
      button.setAttribute('aria-pressed',String(enabled));button.classList.toggle('is-active',enabled);
      const config=pushConfigSnapshot(), events={...(config.events || {})};
      events[eventKey]=enabled;config.events=events;state.pushConfig=config;
      const summary=button.closest('#pushEventScopeFold')?.querySelector('summary');
      const syncEventScopeSummary=()=>{if(summary)summary.textContent=pushEventScopeSummary(config);};
      syncEventScopeSummary();
      if(typeof savePushSettings!=='function'){showToast('推送模块尚未就绪，事件范围暂未保存');return;}
      try{const saved=await savePushSettings({events:pushEventSettingsSnapshot(config)});if(saved && typeof saved==='object')state.pushConfig=saved;markSettingsSavedFlash('已即时保存');}
      catch(err){button.setAttribute('aria-pressed',String(!enabled));button.classList.toggle('is-active',!enabled);events[eventKey]=!enabled;syncEventScopeSummary();showToast(err.message || '事件范围保存失败');}
      return;
    }
    const toggle=button.dataset.pushToggle;
    if(toggle==='bark' || toggle==='webhook'){
      const enabled=button.dataset.value==='true';
      button.disabled=true;
      const config=pushConfigSnapshot();config[toggle]={...(config[toggle] || {}),enabled};state.pushConfig=config;
      button.setAttribute('aria-checked',String(enabled));
      try{
        if(typeof savePushSettings!=='function')throw Error('推送模块尚未就绪，请稍后重试');
        const saved=await savePushSettings({[toggle]:{enabled}});
        if(saved && typeof saved==='object')state.pushConfig=saved;
        await refreshPushSettingsBlock(true);
        markSettingsSavedFlash('已即时保存');
      }catch(err){
        button.disabled=false;button.setAttribute('aria-checked',String(!enabled));config[toggle].enabled=!enabled;
        showToast(err.message || '保存失败');
      }
    }
  }
  function settingsContent(tab){
    const prefs=state.uiPrefs;
    switch(tab){
      case 'cowork':return renderCoworkSettingsCards();
      // 推送与通道：站内/桌面提醒置顶，随后是本设备后台推送与 IM 聊天通道
      case 'channels':return `<div class="setting-group-label">站内与桌面提醒</div><div class="setting-group">
        ${settingToggle('页面内完成提醒','task_popup_notify',prefs.task_popup_notify,'在页面右上角弹出轻提示')}
        ${settingToggle('系统桌面通知','browser_notify',prefs.browser_notify,'窗口在后台时优先发系统通知，不重复弹页面卡片')}</div>
        <div class="setting-group-label">后台推送与远程通道</div>
        <div id="pushSettingsBlock" class="push-settings-block">${renderPushSettingsBlock()}</div><div id="imChannelsBlock" class="push-settings-block im-channels-block">${typeof renderImChannelsBlock==='function'?renderImChannelsBlock():''}</div>`;
      case 'auth': {
        const gatewayAware = gatewaySettingsVisible();
        return `<div class="setting-group-label">账号与模型服务</div><div class="setting-group">${settingToggle('在选模菜单中显示未登录项','show_unauth_engines',prefs.show_unauth_engines,'关闭后，模型选择列表仅展示已完成登录或配置密钥的服务')}${settingToggle('显示本机网关与中转发现','show_local_gateways',prefs.show_local_gateways,'关闭后，未接入的本机服务不在用量与账号列表中展示，并停止后台检测')}</div><section id="authServices" class="setting-card">${renderAuthServices()}</section><div class="setting-group-label">API 渠道与本机网关</div><details id="independentApiSection" class="setting-card setting-fold independent-api"><summary>${gatewayAware ? 'API Key 凭据池与本机网关' : 'API Key 凭据池'}</summary><div class="independent-api-body">${renderCustomProvidersPane()}</div></details><div class="setting-group-label">模型能力与线路</div>${renderModelMetadataPanel()}${renderLocalGatewaysPanel()}`;
      }
      case 'network':{
        if(localBasicServerOptions())return '';
        const showExits = serverSettingsVisible('show_exits');
        const showPcBridge = serverSettingsVisible('show_pc_bridge');
        const parts = [];
        if (typeof renderNetworkWorkbenchCard === 'function') { const card = renderNetworkWorkbenchCard(); if (card) parts.push(card); }
        if (showPcBridge) parts.push(`<div class="setting-group-label">本机连接</div><section class="setting-card pc-bridge-setting-card" id="pcBridgeCard"><div class="setting-card-head"><h4>本机连接</h4></div>${pcContent()}</section>`);
        if (showExits) parts.push(`<div class="setting-group-label">网络与出口</div>${renderExitNetworkCard()}${renderCustomExitsPanel()}`);
        return parts.join('');
      }
      case 'system':{
        const adminPanelUrl = String(state.adminPanelUrl || '').trim();
        const showAdminCard = serverSettingsVisible('show_admin_panel') && /^https?:\/\//i.test(adminPanelUrl);
        const adminCard = showAdminCard
          ? `<section class="setting-card setting-link-card"><div class="setting-copy"><h4>管理工作台</h4><p>在独立页面管理账号、节点订阅与服务状态。</p></div><a class="soft-btn is-accent" href="${escapeHtml(adminPanelUrl)}" target="_blank" rel="noopener noreferrer">打开管理工作台 ↗</a></section>`
          : '';
        const adminHead = adminCard ? `<div class="setting-link-inline">${adminCard}</div>` : '';
        return `<div class="setting-group-label">登录与访问控制</div><section class="setting-card"><div class="setting-card-head"><h4>登录与访问控制</h4>${adminHead}</div><div id="securityPaneBody">${securityContent()}</div></section><div class="setting-group-label">客户端与工作区</div>${typeof renderClientAppsPanel==='function'?renderClientAppsPanel():''}${renderWorkbenchCustomPanel()}`;
      }
      default:return `
        <div class="setting-group-label">界面显示</div><div class="setting-group">
        ${settingChoice('界面主题','theme',document.documentElement.dataset.theme,[['light','浅色','sun'],['dark','深色','moon']],'')}
        ${settingChoice('视觉风格','theme_preset',document.documentElement.dataset.themePreset||prefs.theme_preset,[['default','默认'],['linear','冷静极客'],['paper','温润纸张']],'预设只调整视觉层级与氛围，不改变内容布局')}
        ${themeAccentSetting()}
        ${settingChoice('对话宽度','chat_width',document.documentElement.dataset.chatWidth||'full',[['full','铺满'],['wide','宽屏'],['standard','适中']],'铺满更开阔；宽屏与适中会收窄阅读区')}
        ${settingChoice('思考过程','thinking_display',prefs.thinking_display||(prefs.hide_thinking?'hidden':'auto'),[['auto','自动收起'],['expanded','默认展开'],['compact','紧凑阶段'],['hidden','隐藏']],'自动：过程展开、正文收起；紧凑：仅留阶段汇报与运行工具')}
        ${settingChoice('侧栏默认分组','sidebar_group_by',effectiveSidebarGroupBy(),sidebarGroups,'按项目目录、Git 仓库、运行环境或会话状态归类，也可平铺展示')}</div>
        <div class="setting-group-label">输入方式</div><div class="setting-group">
        ${settingToggle('按 Enter 发送消息','enter',localStorage.getItem('tailai:enter')==='on','Enter 发送，Shift+Enter 换行；关闭后改用 Ctrl+Enter')}
        ${settingChoice('待办发送后切换对话','send_next_mode',getSendNextMode(),[['enter','Enter'],['ctrl_enter','Ctrl+Enter'],['off','关闭']],'回复后自动切至下一条待处理对话')}</div>
        <details class="settings-fold-card" id="monitorPresetsFold"><summary>监控快捷入口与推荐预设</summary><div class="settings-fold-body">
        ${renderOnboardingEntry()}
        <div class="setting-group-label">CLI 监控与辅助</div><div class="setting-group">
        <article class="setting-row-card" data-setting-row-card><div class="setting-choice"><div class="setting-copy"><strong>底栏监控胶囊</strong><small>选择底栏实时展示的上下文与阶段信息，至少保留一项</small></div><div class="hud-capsule-picks" role="group" aria-label="底栏监控胶囊">${hudCapsuleChoices()}</div></div></article></div>
        </div></details>
        <details class="setting-card setting-fold" id="advancedContextFold"><summary class="setting-fold-summary"><span>高级上下文与翻译配置</span></summary><div class="setting-fold-body">
        <div class="setting-group-label">上下文压缩</div><div class="setting-group">
        ${renderAgyAutoCompactSetting()}</div>
        <div class="setting-group-label">思考翻译</div><div class="setting-group">
        ${settingToggle('英文思考自动附中文译文','auto_translate_thinking',prefs.auto_translate_thinking,'展开英文为主的推理过程时，自动在下方显示中文对照翻译','data-pref-toggle')}${renderTranslateConfig()}</div>
        <div class="setting-group-label">对话标题总结</div><div class="setting-group title-settings">
        <p class="title-settings-note">Antigravity / Kimi 自动同步原 CLI 标题，不额外消耗；Codex / Claude / Pi / Droid 等首轮后用下方轻模型总结并回写同步。</p>
        ${settingToggle('自动同步 / 总结对话标题','auto_title_enabled',prefs.auto_title_enabled,'首轮回复后后台异步提炼标题，不覆盖手动重命名','data-pref-toggle')}
        <div id="titleHeavyNotice" data-title-heavy-notice>${titleHeavyNotice()}</div>
        <article class="setting-row-card" data-setting-row-card><label class="setting-choice"><span class="setting-copy"><strong>总结渠道</strong></span><select class="setting-select" id="autoTitleEngineSel" data-auto-title-engine>${titleEngineSelectOptions()}</select></label></article>
        <article class="setting-row-card" data-setting-row-card><label class="setting-choice"><span class="setting-copy"><strong>总结模型</strong></span><select class="setting-select" id="autoTitleModelSel" data-auto-title-model>${titleSelectOptions(titleSummaryModelOptions(prefs.auto_title_engine), prefs.auto_title_model)}</select></label></article>
        <article class="setting-row-card" data-setting-row-card><div class="setting-choice title-history-action"><div class="setting-copy"><strong>历史对话标题</strong><small>按批次补全历史旧标题</small></div><button type="button" class="soft-btn" id="openBatchRegenTitlesBtn">批量重新生成</button></div></article></div>
        </div></details>${renderLanPairingCard()}`;
    }
  }
  // 自定义渠道双栏表单：左侧目录勾选，右侧单模型参数。
  // 渠道保存仍走原有 /api/custom-providers 字段；模型参数复用已有 /api/settings/model-metadata 契约。
  let providerDualSelectedModel='';
  const providerThinkingLevels=['off','minimal','low','medium','high','xhigh','max'];
  function providerDualModelList(draft){
    return [...new Set((Array.isArray(draft?.models)?draft.models:[]).map(model=>String(model||'').trim()).filter(Boolean))];
  }
  function providerDualSavedProvider(draft){
    return (state.customProviders||[]).find(provider=>provider.id===draft?.id)||null;
  }
  function providerDualMetadata(model,savedProvider){
    const source=savedProvider?.model_metadata;
    const providerMeta=source&&typeof source==='object'?(source[model]||Object.entries(source).find(([key])=>key.toLocaleLowerCase()===model.toLocaleLowerCase())?.[1]):null;
    const overrides=state.modelMetadataOverrides||{};
    const override=overrides[model]||Object.entries(overrides).find(([key])=>key.toLocaleLowerCase()===model.toLocaleLowerCase())?.[1];
    return {...(providerMeta&&typeof providerMeta==='object'?providerMeta:{}),...(override&&typeof override==='object'?override:{})};
  }
  function providerDualTokenText(value){
    const number=Number(value);
    if(!Number.isFinite(number)||number<=0)return '未设置';
    return number>=1000000?`${(number/1000000).toFixed(number%1000000?1:0)}M`:number>=1000?`${(number/1000).toFixed(number%1000?1:0)}K`:String(number);
  }
  function providerDualEffortSet(meta){return providerThinkingLevels.filter(level=>meta?.thinking_level_map?.[level]!==null&&meta?.thinking_level_map?.[level]!==undefined);}
  function providerDualModelRowsHtml(draft){
    const saved=providerDualSavedProvider(draft),models=providerDualModelList(draft);
    if(!models.length)return '<div class="provider-model-empty quota-note" data-provider-model-empty>尚未获取模型。可先填写地址与 Key 获取，或在下方手动追加模型 ID。</div>';
    return models.map(model=>{
      const meta=providerDualMetadata(model,saved),efforts=providerDualEffortSet(meta),image=Array.isArray(meta.input)&&meta.input.includes('image');
      const summary=[`上下文 ${providerDualTokenText(meta.context_window)}`,`输出 ${providerDualTokenText(meta.max_tokens)}`,efforts.length?`思考 ${efforts.join('/')}`:'思考未配置',image?'附件图片':'纯文本'].join(' · ');
      return `<div class="provider-model-row${providerDualSelectedModel===model?' is-selected':''}" data-provider-model-row="${escapeHtml(model)}" style="border:1px solid var(--line);border-radius:10px;padding:9px;display:flex;gap:9px;align-items:flex-start">
        <label style="display:flex;align-items:center;min-height:24px"><input type="checkbox" data-provider-model-toggle value="${escapeHtml(model)}" name="provider_model_selection" ${draft.models.includes(model)?'checked':''} aria-label="启用模型 ${escapeHtml(model)}" /></label>
        <button type="button" data-provider-model-select="${escapeHtml(model)}" class="provider-model-select" style="border:0;background:transparent;color:inherit;text-align:left;padding:0;min-width:0;flex:1;cursor:pointer"><strong class="mono" style="display:block;overflow-wrap:anywhere">${escapeHtml(model)}</strong><small style="display:block;color:var(--ink-3);line-height:1.5;margin-top:3px">${escapeHtml(summary)}</small></button>
      </div>`;
    }).join('');
  }
  function providerDualGridStyle(){
    return `display:grid;gap:14px;align-items:start;grid-template-columns:${window.matchMedia?.('(min-width:761px)')?.matches?'minmax(0,1fr) minmax(0,1fr)':'minmax(0,1fr)'}`;
  }
  function syncProviderDualLayout(){
    const body=$('customProviderForm')?.querySelector('.provider-dual-body');if(body)body.setAttribute('style',providerDualGridStyle());
  }
  if(typeof window!=='undefined'&&typeof window.addEventListener==='function')window.addEventListener('resize',syncProviderDualLayout);
  function providerDualParamsHtml(draft){
    const model=providerDualSelectedModel;
    if(!model)return '<div class="provider-model-params-empty quota-note">先从左侧选择或追加一个模型，再微调参数。</div>';
    const meta=providerDualMetadata(model,providerDualSavedProvider(draft)),efforts=new Set(providerDualEffortSet(meta)),image=Array.isArray(meta.input)&&meta.input.includes('image');
    return `<div class="provider-model-params-head"><strong class="mono" data-provider-param-model>${escapeHtml(model)}</strong><small>参数通过现有模型元数据接口保存，不改变渠道 JSON 必填字段。</small></div>
      <div class="provider-model-param-grid" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px">
        <label><span class="field-label">上下文窗口</span><input class="clean-input mono" type="number" min="1" step="1" data-provider-context value="${escapeHtml(meta.context_window??'')}" placeholder="输入上下文上限" /></label>
        <label><span class="field-label">最大输出</span><input class="clean-input mono" type="number" min="1" step="1" data-provider-max-output value="${escapeHtml(meta.max_tokens??'')}" placeholder="输入输出上限" /></label>
      </div>
      <div class="provider-model-effort"><span class="field-label">思考等级</span><div class="effort-pills" role="group" aria-label="模型思考等级">${providerThinkingLevels.map(level=>`<button type="button" class="mini-seg${efforts.has(level)?' is-active':''}" data-provider-effort="${level}" aria-pressed="${efforts.has(level)}">${level}</button>`).join('')}</div></div>
      <label class="provider-model-attachment" style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-provider-attachment ${image?'checked':''} /> 支持图片附件</label>
      <div class="provider-model-param-actions" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button type="button" class="soft-btn is-accent btn-mono-primary" data-provider-model-save>保存模型参数</button><span class="quota-note" data-provider-param-status role="status"></span></div>`;
  }
  function refreshProviderDualParams(){
    const form=$('customProviderForm');if(!form)return;
    const slot=form.querySelector('[data-provider-model-params]');if(slot)slot.innerHTML=providerDualParamsHtml(state.customDraft);
    form.querySelectorAll('[data-provider-model-row]').forEach(row=>row.classList.toggle('is-selected',row.dataset.providerModelRow===providerDualSelectedModel));
  }
  function filterProviderDualModels(raw){
    const form=$('customProviderForm');if(!form)return;
    const query=String(raw||'').trim().toLocaleLowerCase();let count=0;
    form.querySelectorAll('[data-provider-model-row]').forEach(row=>{const hit=!query||(row.textContent||'').toLocaleLowerCase().includes(query);row.hidden=!hit;if(hit)count++;});
    const empty=form.querySelector('[data-provider-model-empty]');if(empty)empty.hidden=Boolean(query&&count);
    const status=form.querySelector('[data-provider-model-count]');if(status)status.textContent=query?`${count} 个匹配模型`:`${form.querySelectorAll('[data-provider-model-row]').length} 个模型`;
  }
  async function saveProviderDualModelParams(button){
    const form=button?.closest?.('#customProviderForm'),model=providerDualSelectedModel;
    if(!form||!model)return;
    const contextRaw=String(form.querySelector('[data-provider-context]')?.value||'').trim();
    const maxRaw=String(form.querySelector('[data-provider-max-output]')?.value||'').trim();
    const context=contextRaw?Number(contextRaw):null,maxOutput=maxRaw?Number(maxRaw):null;
    const validPositive=value=>value===null||(Number.isInteger(value)&&value>0&&value<=2147483647);
    if(!validPositive(context)||!validPositive(maxOutput)||(context&&maxOutput&&maxOutput>context)){
      const status=form.querySelector('[data-provider-param-status]');if(status)status.textContent='请填写正整数，且最大输出不能超过上下文窗口。';
      return;
    }
    const efforts=new Set([...form.querySelectorAll('[data-provider-effort][aria-pressed="true"]')].map(item=>item.dataset.providerEffort));
    const thinkingMap=Object.fromEntries(providerThinkingLevels.map(level=>[level,efforts.has(level)?level:null]));
    const payload={model_id:model,reasoning:efforts.size>0,input:form.querySelector('[data-provider-attachment]')?.checked?['text','image']:['text'],thinking_level_map:thinkingMap};
    if(context!==null)payload.context_window=context;
    if(maxOutput!==null)payload.max_tokens=maxOutput;
    button.disabled=true;button.textContent='保存中…';
    try{
      const res=await apiFetch('/api/settings/model-metadata',{method:'POST',body:JSON.stringify(payload)});
      state.modelMetadataOverrides=res.overrides||state.modelMetadataOverrides||{};
      if(res.context_windows)state.contextWindows=res.context_windows;
      if(res.model_pricing)state.modelPricing=res.model_pricing;
      if(typeof invalidateStageCache==='function')invalidateStageCache();
      const status=form.querySelector('[data-provider-param-status]');if(status)status.textContent='已保存';
      showToast('模型参数已保存');
      // 只刷新左栏摘要与右栏回显，保留搜索词和正在编辑的渠道基础字段。
      const list=form.querySelector('[data-provider-model-list]');if(list)list.innerHTML=providerDualModelRowsHtml(state.customDraft);
      refreshProviderDualParams();
      filterProviderDualModels(form.querySelector('[data-provider-model-search]')?.value||'');
    }catch(error){const status=form.querySelector('[data-provider-param-status]');if(status)status.textContent=error.message||'模型参数保存失败';}
    finally{button.disabled=false;button.textContent='保存模型参数';}
  }

  // 覆盖 30_usage_analytics.js 的同名渲染函数；所有既有 id/data-* 与保存入口保持兼容。
  function renderCustomProviderForm(){
    const official=state.customProviders.find(provider=>provider.id===officialId);
    const draft=state.customDraft,preset=draft.id===officialId;
    const protocol=preset?'openai-responses':normalizeGatewayProtocol(draft.protocol);
    const protoPills=gatewayProtocols.map(([id,label])=>`<button type="button" class="mini-seg ${protocol===id?'is-active':''}" data-draft-proto="${id}" aria-pressed="${protocol===id}">${escapeHtml(label)}</button>`).join('');
    const exitPills=availableExitOptions().map(exit=>`<button type="button" class="mini-seg ${draft.default_exit===exit.id?'is-active':''}" data-draft-exit="${exit.id}">${escapeHtml(exit.label)}</button>`).join('');
    const savedProvider=providerDualSavedProvider(draft),limits=renderBudgetInputs({...savedProvider,...draft});
    const presetBar=renderProviderPresetBar(draft),remoteConfig=renderRemoteQuotaConfig(draft,savedProvider);
    const models=providerDualModelList(draft);
    if(!models.includes(providerDualSelectedModel))providerDualSelectedModel=draft.default_model&&models.includes(draft.default_model)?draft.default_model:(models[0]||'');
    const head=`<div class="channel-form-head"><strong>${!draft.id?'新增 API 渠道':(preset?'编辑渠道：OpenAI 官方 API':'编辑渠道：'+escapeHtml(draft.name))}</strong><div class="quota-actions">${draft.id?'<button type="button" class="soft-btn is-sm" id="resetCustomDraftBtn">切换新建</button>':''}${state.customProviders.length>0?'<button type="button" class="soft-btn is-sm" id="closeCustomFormBtn">收起</button>':''}</div></div>${presetBar}`;
    if(preset)return `<form id="customProviderForm" class="custom-form-box provider-dual-modal" data-official="true">${head}
      <label><span class="field-label">Base URL（官方地址）</span><input class="clean-input mono" value="${openAIBase}" readonly></label>
      <label for="cpKeyInp"><span class="field-label">${official?'OpenAI API Key（留空同步模型，输入新 Key 可替换）':'OpenAI API Key'}</span><input id="cpKeyInp" class="clean-input mono" type="password" autocomplete="new-password" placeholder="输入 API Key" value="${escapeHtml(draft.api_key)}" ${official?'':'required'}></label>
      <div><span class="field-label">默认出口线路</span><div class="effort-pills">${exitPills}</div></div>${limits}${remoteConfig}${renderProviderMountFields(protocol,draft)}
      <div class="quota-actions"><button type="submit" class="solid-btn btn-mono-primary">${draft.mount_pending?'重试挂载':'保存并同步模型'}</button></div><div class="quota-note" role="status" id="officialKeyStatus">${escapeHtml(draft.mount_status||'')}</div></form>`;
    return `<form id="customProviderForm" class="custom-form-box provider-dual-modal" data-official="false">${head}
      <div class="provider-dual-basics" style="display:grid;gap:10px">
        <div class="form-grid-2"><div><label class="field-label">渠道名称</label><input id="cpNameInp" class="clean-input" placeholder="输入渠道名称" value="${escapeHtml(draft.name)}" required /></div><div><label class="field-label">Base URL（自动兼容末尾有无 /v1）</label><input id="cpUrlInp" class="clean-input mono" placeholder="输入接口地址" value="${escapeHtml(draft.base_url)}" required /></div></div>
        <div><label class="field-label">API Key${draft.id?'（留空则保持原已存密钥不变）':''}</label><div style="display:flex;gap:8px;flex-wrap:wrap"><input id="cpKeyInp" type="password" class="clean-input mono" placeholder="${draft.id?'已加密保存，如需更换请输入新 Key':'输入 API Key'}" value="${escapeHtml(draft.api_key)}" ${draft.id?'':'required'} /><button type="button" class="soft-btn" id="fetchDraftModelsBtn">获取模型</button></div></div>
        <div><span class="field-label">协议格式</span><div class="effort-pills">${protoPills}</div></div>
        <div><span class="field-label">默认出口线路</span><div class="effort-pills">${exitPills}</div></div>
        <div id="cpFetchMsg" class="quota-note" hidden></div>
      </div>
      <div class="provider-dual-body" style="${providerDualGridStyle()}">
        <section class="provider-model-list" aria-label="模型目录" style="min-width:0;border:1px solid var(--line);border-radius:12px;padding:12px;display:grid;gap:9px">
          <div class="provider-model-list-head"><strong>模型目录</strong><span class="quota-note" data-provider-model-count>${models.length} 个模型</span></div>
          <input type="search" class="clean-input" data-provider-model-search placeholder="搜索模型 ID…" autocomplete="off" aria-label="搜索模型 ID" />
          <div class="provider-model-list-rows" data-provider-model-rows style="display:grid;gap:7px;max-height:330px;overflow-y:auto">${providerDualModelRowsHtml(draft)}</div>
          <div class="provider-model-append" style="display:flex;gap:7px;flex-wrap:wrap"><input class="clean-input mono" data-provider-model-add placeholder="手动追加模型 ID" autocomplete="off" style="flex:1;min-width:140px" /><button type="button" class="soft-btn is-sm" data-provider-model-add-btn>追加</button></div>
        </section>
        <section class="provider-model-params" data-provider-model-params aria-label="模型参数" style="min-width:0;border:1px solid var(--line);border-radius:12px;padding:12px;display:grid;gap:12px">${providerDualParamsHtml(draft)}</section>
      </div>
      ${limits}${remoteConfig}${renderProviderMountFields(protocol,draft)}
      <div class="quota-actions"><button type="submit" class="solid-btn btn-mono-primary" id="saveCustomProvBtn">${draft.mount_pending?'重试挂载':draft.id?'保存修改':'保存渠道'}</button></div><div class="quota-note" role="status" id="customProviderStatus">${escapeHtml(draft.mount_status||'')}</div>
    </form>`;
  }

  // 新双栏控件使用文档级委托，局部刷新插槽后无需重新绑定，也不干扰 90_events_init.js 的既有事件。
  if(typeof document!=='undefined'&&document.body?.addEventListener){
    document.body.addEventListener('click',event=>{
      const target=event.target;
      const select=target.closest?.('[data-provider-model-select]');
      if(select){event.preventDefault();event.stopImmediatePropagation();providerDualSelectedModel=select.dataset.providerModelSelect;refreshProviderDualParams();return;}
      const effort=target.closest?.('[data-provider-effort]');
      if(effort){event.preventDefault();event.stopImmediatePropagation();const active=effort.getAttribute('aria-pressed')==='true';effort.setAttribute('aria-pressed',String(!active));effort.classList.toggle('is-active',!active);return;}
      const add=target.closest?.('[data-provider-model-add-btn]');
      if(add){event.preventDefault();event.stopImmediatePropagation();const form=add.closest('form'),input=form?.querySelector('[data-provider-model-add]'),model=String(input?.value||'').trim();if(!model){input?.focus();return;}state.customDraft.models=providerDualModelList({models:[...(state.customDraft.models||[]),model]});providerDualSelectedModel=model;if(!state.customDraft.default_model)state.customDraft.default_model=model;state.customDraft.mount_pending=false;refreshCustomPane();return;}
      const save=target.closest?.('[data-provider-model-save]');
      if(save){event.preventDefault();event.stopImmediatePropagation();void saveProviderDualModelParams(save);}
    },true);
    document.body.addEventListener('change',event=>{
      const checkbox=event.target.closest?.('[data-provider-model-toggle]');if(!checkbox)return;
      event.stopImmediatePropagation();
      const model=checkbox.value,models=providerDualModelList(state.customDraft);
      if(checkbox.checked&&!models.includes(model))models.push(model);
      if(!checkbox.checked&&models.length===1){checkbox.checked=true;showToast('至少保留一个模型');return;}
      state.customDraft.models=checkbox.checked?models:models.filter(item=>item!==model);
      if(!state.customDraft.models.includes(state.customDraft.default_model))state.customDraft.default_model=state.customDraft.models[0]||'';
      if(!state.customDraft.models.includes(providerDualSelectedModel))providerDualSelectedModel=state.customDraft.default_model;
      state.customDraft.mount_pending=false;refreshProviderDualParams();
      if(typeof syncSettingsSaveBar==='function')syncSettingsSaveBar();
    },true);
    document.body.addEventListener('input',event=>{
      const search=event.target.closest?.('[data-provider-model-search]');if(search)filterProviderDualModels(search.value);
    },true);
    document.body.addEventListener('keydown',event=>{
      if(event.key==='Enter'&&event.target.matches?.('[data-provider-model-add]')){event.preventDefault();event.stopImmediatePropagation();event.target.closest('form')?.querySelector('[data-provider-model-add-btn]')?.click();}
    },true);
  }

  const ONBOARDING_KEY='tailai:onboarding:v1';
  const RECOMMENDED_SNAPSHOT_KEY='tailai:recommended_snapshot:v2';
  const recommendedPresets={
    balanced:{name:'均衡省额',values:{subagent_step_timeout:180,default_subagent_timeout:1500,delegate_max_parallel:2,subagent_verify_rounds:2,delegate_review_rounds:2,delegate_direct_max_files:2,subagent_escalate_effort:true,auto_title_enabled:true,light_title:true,default_relay_handoff_mode:'links',task_popup_notify:true,long_task_threshold_min:30,question_timeout_min:10,auto_switch_account:true,prefer_expiring_credits:true,client_update_channel:'stable'}},
    speed:{name:'极速开发',values:{subagent_step_timeout:120,default_subagent_timeout:1200,delegate_max_parallel:4,subagent_verify_rounds:1,delegate_review_rounds:1,delegate_direct_max_files:3,long_task_threshold_min:15,question_timeout_min:10}},
    unattended:{name:'无人值守长跑',values:{subagent_step_timeout:300,default_subagent_timeout:1800,delegate_max_parallel:2,subagent_verify_rounds:2,delegate_review_rounds:3,delegate_direct_max_files:2,subagent_escalate_effort:true,long_task_threshold_min:60,question_timeout_min:15,auto_switch_account:true,client_update_channel:'stable'}}
  };
  const recommendedFields=[
    {key:'subagent_step_timeout',group:'schedule',title:'单步活跃超时',unit:'秒',kind:'time',min:60,max:600,quick:[120,180,300,600],reason:'兼顾慢思考与空转超时。',impact:'稳态'},
    {key:'default_subagent_timeout',group:'schedule',title:'整单超时上限',unit:'秒',kind:'time',min:180,max:1800,quick:[600,1200,1500,1800],reason:'预留多轮执行与验收时间。',impact:'稳态'},
    {key:'delegate_max_parallel',group:'schedule',title:'并发上限',kind:'segment',choices:[[1,'1'],[2,'2'],[4,'4'],[6,'6'],[8,'8']],reason:'平衡速度与额度消耗。',impact:'省额'},
    {key:'subagent_account_concurrency_floor',group:'schedule',title:'单账号并发保底',kind:'segment',choices:[[1,'1 路'],[2,'2 路'],[3,'3 路'],[4,'4 路'],[6,'6 路'],[8,'8 路']],reason:'多账号并跑时每号至少保留的并发槽位（默认 4 路，串行固定 1）。',impact:'吞吐'},
    {key:'subagent_verify_rounds',group:'schedule',title:'自动整改轮次',kind:'segment',choices:[[0,'0'],[1,'1'],[2,'2'],[3,'3']],reason:'验收未过时，允许原会话继续整改。',impact:'稳态'},
    {key:'delegate_review_rounds',group:'schedule',title:'主审打回轮次',kind:'segment',choices:[[1,'1'],[2,'2'],[3,'3']],reason:'限制返工，避免无限审查。',impact:'省额'},
    {key:'delegate_direct_max_files',group:'schedule',title:'小单直做上限',kind:'segment',choices:[[0,'关'],[1,'1 文件'],[2,'2 文件'],[3,'3 文件']],reason:'小改动直接执行，0 表示全部委派。',impact:'体验'},
    {key:'subagent_escalate_effort',group:'schedule',title:'打回自动升档',kind:'switch',reason:'打回续跑时提升思考强度。',impact:'稳态'},
    {key:'auto_title_enabled',group:'title',title:'自动生成对话标题',kind:'switch',reason:'优先原生标题，缺失时用轻模型生成。',impact:'体验'},
    {key:'light_title',group:'title',title:'智能轻模型检测',kind:'switch',reason:'减少标题超时与额度消耗。',impact:'省额'},
    {key:'default_relay_handoff_mode',group:'title',title:'新建接力默认交接',kind:'segment',choices:[['none','仅指令'],['links','附链接'],['summary','附摘要']],reason:'仅用于新建接力。',impact:'体验'},
    {key:'task_popup_notify',group:'remind',title:'页面完成弹窗',kind:'switch',reason:'任务完成时轻提示。',impact:'体验'},
    {key:'browser_notify',group:'remind',title:'系统通知',kind:'switch',reason:'关闭页面后也可接收提醒。',impact:'体验'},
    {key:'long_task_threshold_min',group:'remind',title:'长任务提醒阈值',unit:'分钟',kind:'time',min:5,max:240,quick:[15,30,60,120],reason:'运行超过设定时长后提醒。',impact:'体验'},
    {key:'question_timeout_min',group:'remind',title:'待回答催办阈值',unit:'分钟',kind:'time',min:0,max:120,quick:[0,10,15,30],reason:'0 表示关闭，超时提醒待回答问题。',impact:'体验'},
    {key:'auto_switch_account',group:'remind',title:'同渠道多号自动切号',kind:'switch',reason:'同渠道需至少 2 个已登录账号。',impact:'稳态'},
    {key:'prefer_expiring_credits',group:'remind',title:'临期积分优先',kind:'switch',reason:'优先消耗最早到期的积分。',impact:'省额'},
    {key:'client_update_channel',group:'remind',title:'客户端更新通道',kind:'segment',choices:[['stable','正式版'],['beta','测试版']],reason:'测试版仅手动检查。',impact:'体验'}
  ];
  let recommendedDraft=null,recommendedCurrent=null,recommendedPreset='balanced',recommendedBusy=false,recommendedOnlyChanged=false,recommendedError='',recommendedUndoTimer=null;
  const recommendedPresetHints={
    balanced:'2 并发 · 30m 提醒 · 自动切号',
    speed:'4 并发 · 1 轮快审 · 15m 提醒',
    unattended:'30m 宽超时 · 3 轮严审 · 稳态续跑'
  };
  function onboardingRecord() {
    try {const value=JSON.parse(localStorage.getItem(ONBOARDING_KEY)||'null');return value&&['done','skipped'].includes(value.status)?value:null;} catch (_) { return null; }
  }
  function readRecommendedSnapshot(){
    try{const value=JSON.parse(localStorage.getItem(RECOMMENDED_SNAPSHOT_KEY)||'null');return value?.version===2&&value.ui_prefs&&value.push_config?value:null;}catch(_){return null;}
  }
  function onboardingReady() {
    const cli=(state.engines||[]).some(engine=>engine.logged_in===true),api=(state.customProviders||[]).some(provider=>provider.has_key===true);
    return {cli,api,ready:cli||api};
  }
  function recommendedAccountCount(){return Math.max(0,...(state.engines||[]).map(engine=>engineGroup(engine.id).items.filter(item=>item?.id).length));}
  function recommendedBaseValues(){
    const p=state.uiPrefs||{},r=state.recommendedReminderConfig||{};
    return {subagent_step_timeout:runtimePref('subagent_step_timeout')??180,default_subagent_timeout:runtimePref('default_subagent_timeout')??1500,
      delegate_max_parallel:delegateMaxParallel(p.delegate_max_parallel),
      // 单账号并发保底：默认 4 路，跨端同步后统一归一化到 1~8 路。
      subagent_account_concurrency_floor:subagentAccountConcurrencyFloor(p.subagent_account_concurrency_floor),
      // 推荐预设保持既有键集合（由契约测试精确校验）；旧版固定并发档位已改为自动耦合，固定输出 null。
      subagent_account_max_concurrency:null,
      subagent_verify_rounds:runtimePref('subagent_verify_rounds')??2,delegate_review_rounds:runtimePref('delegate_review_rounds')??2,
      delegate_direct_max_files:runtimePref('delegate_direct_max_files')??2,subagent_escalate_effort:p.subagent_escalate_effort!==false,auto_title_enabled:p.auto_title_enabled!==false,light_title:false,
      default_relay_handoff_mode:p.default_relay_handoff_mode||'none',task_popup_notify:p.task_popup_notify!==false,browser_notify:p.browser_notify===true,
      long_task_threshold_min:Number.isInteger(r.long_task_threshold_min)?r.long_task_threshold_min:30,question_timeout_min:Number.isInteger(r.question_timeout_min)?r.question_timeout_min:10,
      auto_switch_account:p.auto_switch_account!==false,prefer_expiring_credits:p.prefer_expiring_credits!==false,client_update_channel:p.client_update_channel==='beta'?'beta':'stable'};
  }
  function recommendedActiveFields(){const s=titleSummarySelection();return recommendedFields.filter(f=>f.key!=='light_title'||(recommendedCurrent?.auto_title_enabled&&isHeavyTitleModel(s.engine,s.model)));}
  // 纯函数：完整快照序列化与还原差分，existed=false 的键通过 remove_keys 恢复默认。
  function serializeRecommendedSnapshot(uiPrefs,pushConfig){
    const prefs=uiPrefs&&typeof uiPrefs==='object'?uiPrefs:{},push=pushConfig&&typeof pushConfig==='object'?pushConfig:{};
    const entries=Object.fromEntries(Object.keys(prefs).sort().map(key=>[key,{existed:true,value:prefs[key]}]));
    for(const field of recommendedFields)if(field.key!=='light_title'&&!Object.hasOwn(entries,field.key))entries[field.key]={existed:false,value:null};
    return JSON.stringify({version:2,at:Date.now(),ui_prefs:entries,push_config:JSON.parse(JSON.stringify(push))});
  }
  function recommendedRestoreDiff(snapshot,currentPrefs={}){
    if(!snapshot?.ui_prefs)return {patch:{},remove_keys:[]};
    const patch={},remove_keys=[];
    for(const [key,entry] of Object.entries(snapshot.ui_prefs)){if(entry?.existed)patch[key]=entry.value;else remove_keys.push(key);}
    for(const key of Object.keys(currentPrefs))if(!Object.hasOwn(snapshot.ui_prefs,key))remove_keys.push(key);
    return {patch,remove_keys:[...new Set(remove_keys)]};
  }
  function recommendedDiff(){
    if(!recommendedCurrent||!recommendedDraft)return [];
    return recommendedActiveFields().map(field=>{const current=recommendedCurrent[field.key],target=recommendedDraft[field.key],optimal=recommendedPresets.balanced.values[field.key];
      return {...field,current,target,changed:JSON.stringify(current)!==JSON.stringify(target),optimal:optimal!==undefined&&JSON.stringify(optimal)===JSON.stringify(target)};});
  }
  function recommendedMatchedPreset(){
    if(!recommendedDraft)return 'custom';
    return Object.entries(recommendedPresets).find(([,preset])=>recommendedActiveFields().every(field=>{
      const expected=preset.values[field.key],fallback=recommendedPresets.balanced.values[field.key];
      return expected===undefined&&field.key!=='light_title'?true:JSON.stringify(recommendedDraft[field.key])===JSON.stringify(expected===undefined?fallback:expected);
    }))?.[0]||'custom';
  }
  function recommendedFormatValue(field,value){
    if(field.kind==='switch')return value?'开启':'关闭';
    if(field.key==='default_relay_handoff_mode')return ({none:'仅指令',links:'附链接',summary:'附摘要'})[value]||String(value);
    if(field.key==='client_update_channel')return value==='beta'?'测试版':'正式版';
    return field.unit?`${value} ${field.unit}`:field.choices?.find(([id])=>String(id)===String(value))?.[1]||String(value);
  }
  function renderRecommendedSummaryHtml(changed,optimal){
    return changed
      ?`<span class="rec-sum-pill is-active"><strong>${changed}</strong> 项待变更</span><span class="rec-sum-dot" aria-hidden="true">·</span><span class="rec-sum-pill"><strong>${optimal}</strong> 项已最优</span>`
      :`<span class="rec-sum-pill is-ok">当前与所选预设一致（<strong>${optimal}</strong> 项最优）</span>`;
  }
  function renderOnboardingEntry(){
    const record=onboardingRecord(),snapshot=readRecommendedSnapshot();
    const pill=record?.status==='done'?'<span class="rec-entry-pill is-done">已配置</span>':'<span class="rec-entry-pill">3 套场景预设</span>';
    return `<div class="setting-group onboarding-entry"><div class="rec-entry-lead"><span class="rec-entry-icon" aria-hidden="true"><svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M3 5h10M16 5h1M13 3v4M3 10h4M10 10h7M7 8v4M3 15h8M14 15h3M11 13v4"/></svg></span><div class="setting-copy"><div class="rec-entry-title"><strong>推荐设置</strong>${pill}</div><small>选择场景预设，按需微调运行偏好。</small></div></div><div class="onboarding-entry-actions">${snapshot?'<button type="button" class="soft-btn" data-onboarding-restore>还原上次</button>':''}<button type="button" class="soft-btn is-accent" id="openOnboardingGuideBtn"><span>配置推荐项</span><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg></button></div></div>`;
  }
  // 首次访问不自动弹出 17 项大弹窗阻挡首页输入框，保留「设置 → 推荐设置」入口供按需配置；
  // local 模式首启改为 3 步开干引导（工作区 / CLI 扫描 / 权限档），vps 模式绝不弹出。
  function localOnboardingCompleted() {
    try {
      const raw = localStorage.getItem(ONBOARDING_KEY);
      if (raw) {
        const record = JSON.parse(raw);
        if (record && (record.local_onboarding_done === true || record.status === 'done' || record.status === 'skipped')) return true;
      }
    } catch (_) {}
    return state.uiPrefs?.local_onboarding_done === true;
  }
  function maybeOpenOnboardingGuide() {
    if (state.runtimeProfile !== 'local') return false;
    if (localOnboardingCompleted()) return false;
    const overlay = $('onboardingOverlay');
    if (!overlay) return false;
    return openFirstRunGuide();
  }
  function closeOnboardingGuide(status) {
    if(status)try{localStorage.setItem(ONBOARDING_KEY,JSON.stringify({status,at:Date.now()}));}catch(_){}
    const overlay=$('onboardingOverlay');if(!overlay||overlay.hidden)return;
    overlay.hidden=true;overlay.setAttribute('aria-hidden','true');document.body.classList.remove('onboarding-open');
    if(onboardingReturnFocus?.isConnected)onboardingReturnFocus.focus();
  }
  let onboardingReturnFocus=null;

  // ── local 模式首启 3 步开干引导 ──
  let firstRunDraft = { step: 1, workspaceDir: '', permissionMode: 'managed_auto', busy: false, scanBusy: false, error: '' };
  const FIRST_RUN_PERMISSION_OPTIONS = [
    { id: 'managed_auto', title: '托管自动（推荐）', desc: '常规读写放行，删改越界与高危命令弹卡审批' },
    { id: 'plan', title: '仅规划', desc: '只读分析与输出方案，所有写入操作与子代理锁定只读' },
    { id: 'auto', title: '全自动', desc: '读写执行直接放行，不弹审批卡' }
  ];
  function firstRunWorkspaceLabel(workspace) {
    const rawName = String(workspace?.name || workspace?.path || '');
    return typeof workspaceDisplayName === 'function' ? workspaceDisplayName(rawName) : rawName;
  }
  function firstRunCliRows() {
    const rows = [], seen = new Set();
    for (const engine of (Array.isArray(state.engines) ? state.engines : [])) {
      if (!engine || typeof engine !== 'object' || !engine.id || engine.installed === false) continue;
      const id = String(engine.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const name = typeof cleanEngineTitle === 'function' ? cleanEngineTitle(id) : String(engine.name || engine.display_name || id);
      const ready = engine.logged_in === true;
      const detail = String(engine.auth_detail || engine.login_hint || (engine.version ? 'v' + engine.version : '') || '本机 CLI');
      rows.push({ id, name, ready, detail });
    }
    const external = [
      ...(Array.isArray(state.installedDiscoveredClis) ? state.installedDiscoveredClis : []),
      ...(Array.isArray(state.discoveredEngines) ? state.discoveredEngines : [])
    ];
    for (const item of external) {
      if (!item || typeof item !== 'object' || item.installed === false) continue;
      const rawId = String(item.engine_id || item.id || '').trim();
      if (!rawId) continue;
      const id = rawId.startsWith('ext:') ? rawId : 'ext:' + rawId.replace(/^ext:/, '');
      if (seen.has(id)) continue;
      seen.add(id);
      const name = String(item.name || item.display_name || id.replace(/^ext:/, ''));
      const ready = item.logged_in === true || item.ready === true || item.authenticated === true;
      const detail = String(item.auth_detail || item.login_hint || item.version || '本机已发现外部 CLI');
      rows.push({ id, name, ready, detail });
    }
    return rows;
  }
  function renderFirstRunStepWorkspace() {
    const workspaces = Array.isArray(state.workspaces) ? state.workspaces : [];
    const selectedPath = String(firstRunDraft.workspaceDir || '');
    const samePath = value => {
      const path = String(value || '');
      if (typeof normWsPath === 'function') return normWsPath(path) === normWsPath(selectedPath);
      return path.replace(/[\\/]+$/, '') === selectedPath.replace(/[\\/]+$/, '');
    };
    const rows = workspaces.length
      ? workspaces.map(workspace => {
          const path = String(workspace?.path || '');
          const selected = samePath(path);
          return `<button type="button" class="option-row${selected ? ' is-selected' : ''}" data-firstrun-ws="${escapeHtml(path)}" aria-pressed="${selected}" style="min-width:0;text-align:left">
            <div class="opt-main" style="min-width:0"><div class="opt-title"><span class="ws-folder-ic">${ICONS.folder}</span><span>${escapeHtml(firstRunWorkspaceLabel(workspace))}</span></div><div class="opt-sub mono" style="overflow-wrap:anywhere">${escapeHtml(path)}</div></div>
            ${selected ? '<span class="opt-check">✓</span>' : ''}
          </button>`;
        }).join('')
      : '<div class="quota-note">暂无已添加工作区，可直接输入目录路径或选择文件夹。</div>';
    const canPick = typeof canPickNativeLocalDirectory === 'function' && canPickNativeLocalDirectory();
    return `<section class="onboarding-section" data-firstrun-step="1" style="min-width:0">
      <div class="onboarding-section-head"><h3><span>01</span>选择本机项目工作区</h3><small>Agent 读写根路径</small></div>
      <div class="option-list">${rows}</div>
      <div class="setting-group" style="min-width:0">
        <label class="field-label" for="firstRunWsInput">本机目录路径</label>
        <input id="firstRunWsInput" class="clean-input mono" type="text" data-firstrun-ws-input value="${escapeHtml(selectedPath)}" placeholder="输入本地目录路径" autocomplete="off" spellcheck="false" style="width:100%;min-width:0;max-width:100%;overflow-wrap:anywhere" />
        <div class="ws-browse-actions" style="display:flex;flex-wrap:wrap;gap:8px;min-width:0">
          ${canPick ? '<button type="button" class="soft-btn" data-firstrun-pick-folder style="white-space:nowrap">选择文件夹</button>' : ''}
          <button type="button" class="soft-btn is-accent" data-firstrun-add-ws ${firstRunDraft.busy ? 'disabled' : ''} style="white-space:nowrap">添加并选用此目录</button>
        </div>
        <p class="quota-note" style="margin:0;overflow-wrap:anywhere">已选目录：<span class="mono" style="overflow-wrap:anywhere">${escapeHtml(selectedPath || '尚未选择')}</span></p>
      </div>
    </section>`;
  }
  function renderFirstRunStepCli() {
    const rows = firstRunCliRows();
    const listHtml = rows.length
      ? `<div class="option-list">${rows.map(row => `<div class="option-row is-static" data-firstrun-cli="${escapeHtml(row.id)}" style="min-width:0">
          <div class="opt-main" style="min-width:0">
            <div class="opt-title"><span class="provider-dot">${typeof iconForEngine === 'function' ? iconForEngine(row.id) : ''}</span><span>${escapeHtml(row.name)}</span><span class="subtle-tag ${row.ready ? 'is-ok' : ''}">${row.ready ? '已就绪' : '未登录'}</span></div>
            <div class="opt-sub" style="overflow-wrap:anywhere">${escapeHtml(row.detail)}</div>
          </div>
          ${row.ready ? '' : `<button type="button" class="soft-btn is-sm is-accent" data-firstrun-login="${escapeHtml(row.id)}" style="white-space:nowrap">一键登录授权</button>`}
        </div>`).join('')}</div>`
      : '<div class="quota-note">暂未检测到本机 CLI，点击「重新扫描」检测 AGY / Codex / Claude / Pi 等已安装 CLI。</div>';
    return `<section class="onboarding-section" data-firstrun-step="2" style="min-width:0">
      <div class="onboarding-section-head"><h3><span>02</span>扫描本机 CLI</h3><button type="button" class="soft-btn is-sm" data-firstrun-rescan ${firstRunDraft.scanBusy ? 'disabled' : ''} style="white-space:nowrap">${firstRunDraft.scanBusy ? '扫描中…' : '重新扫描'}</button></div>
      <p class="quota-note" style="margin:0;overflow-wrap:anywhere">已安装且已就绪的 CLI 会直接用于对话；未登录项可一键拉起本机授权终端。</p>
      ${listHtml}
    </section>`;
  }
  function renderFirstRunStepPermission() {
    const cards = FIRST_RUN_PERMISSION_OPTIONS.map(option => {
      const active = firstRunDraft.permissionMode === option.id;
      return `<button type="button" class="option-row${active ? ' is-selected' : ''}" data-firstrun-perm="${option.id}" aria-pressed="${active}" style="min-width:0;text-align:left">
        <div class="opt-main" style="min-width:0">
          <div class="opt-title"><span>${escapeHtml(option.title)}</span>${active ? '<span class="opt-check">✓</span>' : ''}</div>
          <div class="opt-sub" style="white-space:normal;overflow-wrap:anywhere">${escapeHtml(option.desc)}</div>
        </div>
      </button>`;
    }).join('');
    return `<section class="onboarding-section" data-firstrun-step="3" style="min-width:0">
      <div class="onboarding-section-head"><h3><span>03</span>选择默认权限档</h3><small>随时可在对话底栏切换</small></div>
      <p class="quota-note" style="margin:0;overflow-wrap:anywhere">推荐「托管自动」：常规读写自动放行，删改越界与高危命令弹卡审批，安全与效率兼顾。</p>
      <div class="option-list">${cards}</div>
    </section>`;
  }
  function renderFirstRunGuide() {
    const overlay = $('onboardingOverlay');
    if (!overlay) return;
    const step = Math.min(3, Math.max(1, Number(firstRunDraft.step) || 1));
    firstRunDraft.step = step;
    overlay.dataset.mode = 'first-run';
    const stepLabels = [['1', '工作区'], ['2', 'CLI 扫描'], ['3', '权限档']];
    const stepper = `<div class="first-run-steps" role="list" aria-label="引导步骤" style="display:flex;gap:8px;flex-wrap:wrap;min-width:0">${stepLabels.map(([num, label], index) => {
      const active = index + 1 === step, done = index + 1 < step;
      return `<span role="listitem" class="onboarding-eyebrow${active ? ' is-active' : ''}" data-firstrun-step-indicator="${index + 1}" aria-current="${active ? 'step' : 'false'}" style="max-width:100%;overflow-wrap:anywhere;${active ? 'color:var(--accent);border-color:var(--accent);' : ''}"><b>${done ? '✓' : num}</b> ${label}</span>`;
    }).join('')}</div>`;
    const body = step === 1 ? renderFirstRunStepWorkspace() : step === 2 ? renderFirstRunStepCli() : renderFirstRunStepPermission();
    const errorHtml = firstRunDraft.error ? `<div class="rec-error" data-firstrun-error role="alert" style="overflow-wrap:anywhere">${escapeHtml(firstRunDraft.error)}</div>` : '';
    overlay.innerHTML = `<div class="onboarding-card first-run-card" role="dialog" aria-modal="true" aria-labelledby="firstRunTitle" aria-describedby="firstRunDesc" tabindex="-1" data-firstrun-step-current="${step}" style="min-width:0;max-width:100%">
      <header class="onboarding-head"><div class="rec-heading"><div class="rec-title-line"><h2 id="firstRunTitle">3 步开干引导</h2><span class="onboarding-eyebrow">本地模式 · 首次启动</span></div><p id="firstRunDesc">选择工作区、确认本机 CLI 状态，并设置默认权限档。</p></div><button type="button" class="onboarding-close" data-firstrun-close aria-label="关闭并跳过">✕</button></header>
      <div style="padding:10px 22px 0;min-width:0">${stepper}</div>
      <div class="onboarding-body" style="min-width:0">${errorHtml}${body}</div>
      <footer class="onboarding-foot" style="flex-wrap:wrap;min-width:0"><button type="button" class="soft-btn" data-firstrun-skip style="white-space:nowrap">跳过引导</button><div class="rec-foot-actions" style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;min-width:0">
        ${step > 1 ? '<button type="button" class="soft-btn" data-firstrun-prev style="white-space:nowrap">上一步</button>' : ''}
        ${step < 3 ? '<button type="button" class="solid-btn" data-firstrun-next style="white-space:nowrap">下一步</button>' : `<button type="button" class="solid-btn" data-firstrun-finish ${firstRunDraft.busy ? 'disabled' : ''} style="white-space:nowrap">${firstRunDraft.busy ? '正在保存…' : '开始使用'}</button>`}
      </div></footer>
    </div>`;
    overlay.hidden = false;
    overlay.setAttribute('aria-hidden', 'false');
    document.body?.classList?.add('onboarding-open');
    overlay.querySelector('.onboarding-card')?.focus?.();
  }
  function openFirstRunGuide() {
    if (state.runtimeProfile !== 'local') return false;
    const overlay = $('onboardingOverlay');
    if (!overlay) return false;
    onboardingReturnFocus = typeof document !== 'undefined' ? document.activeElement : null;
    firstRunDraft = {
      step: 1,
      workspaceDir: String(state.workspaceDir || state.uiPrefs?.last_workspace_dir || '').trim(),
      permissionMode: 'managed_auto',
      busy: false,
      scanBusy: false,
      error: ''
    };
    renderFirstRunGuide();
    return true;
  }
  function closeFirstRunGuide(status) {
    if (status) {
      try { localStorage.setItem(ONBOARDING_KEY, JSON.stringify({ status, local_onboarding_done: true, at: Date.now() })); } catch (_) {}
      if (status === 'done' || status === 'skipped') {
        state.uiPrefs = state.uiPrefs && typeof state.uiPrefs === 'object' ? state.uiPrefs : {};
        state.uiPrefs.local_onboarding_done = true;
      }
    }
    const overlay = $('onboardingOverlay');
    if (!overlay) return;
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    delete overlay.dataset.mode;
    document.body?.classList?.remove('onboarding-open');
    if (onboardingReturnFocus?.isConnected) onboardingReturnFocus.focus();
  }
  async function addFirstRunWorkspace(pathOverride) {
    const path = String(pathOverride ?? firstRunDraft.workspaceDir ?? '').trim();
    if (!path) { firstRunDraft.error = '请先输入或选择工作区目录'; renderFirstRunGuide(); return false; }
    const workspaces = Array.isArray(state.workspaces) ? state.workspaces : [];
    const same = workspace => {
      const value = String(workspace?.path || '');
      if (typeof normWsPath === 'function') return normWsPath(value) === normWsPath(path);
      return value.replace(/[\\/]+$/, '') === path.replace(/[\\/]+$/, '');
    };
    if (workspaces.some(same)) {
      firstRunDraft.workspaceDir = path; firstRunDraft.error = ''; renderFirstRunGuide(); return true;
    }
    if (typeof apiFetch !== 'function') {
      firstRunDraft.workspaceDir = path; firstRunDraft.error = ''; renderFirstRunGuide(); return true;
    }
    firstRunDraft.busy = true; firstRunDraft.error = ''; renderFirstRunGuide();
    try {
      const res = await apiFetch('/api/workspaces', { method: 'POST', body: JSON.stringify({ path, name: '' }) });
      if (res?.workspaces) state.workspaces = res.workspaces;
      firstRunDraft.workspaceDir = String(res?.added?.path || path);
      if (typeof showToast === 'function') showToast('已选用工作区');
    } catch (error) {
      firstRunDraft.error = '添加工作区失败：' + (error?.message || error);
    } finally {
      firstRunDraft.busy = false; renderFirstRunGuide();
    }
    return !firstRunDraft.error;
  }
  async function pickFirstRunWorkspace() {
    if (typeof pickNativeLocalDirectory !== 'function') {
      firstRunDraft.error = '当前环境不支持原生文件夹选择'; renderFirstRunGuide(); return;
    }
    let path = '';
    try { path = String(await pickNativeLocalDirectory(firstRunDraft.workspaceDir) || '').trim(); }
    catch (error) { firstRunDraft.error = '选择文件夹失败：' + (error?.message || error); renderFirstRunGuide(); return; }
    if (!path) return;
    firstRunDraft.workspaceDir = path; firstRunDraft.error = ''; renderFirstRunGuide();
    await addFirstRunWorkspace(path);
  }
  async function rescanFirstRunClis() {
    if (firstRunDraft.scanBusy) return;
    firstRunDraft.scanBusy = true; firstRunDraft.error = ''; renderFirstRunGuide();
    try {
      if (typeof apiFetch !== 'function') throw new Error('接口暂不可用');
      const res = await apiFetch('/api/engines/refresh', { method: 'POST' });
      if (res && typeof res === 'object') {
        if (Array.isArray(res.engines)) {
          if (typeof replaceEngines === 'function') replaceEngines(res.engines);
          else state.engines = res.engines;
        }
        if (Array.isArray(res.installed_discovered_clis)) state.installedDiscoveredClis = res.installed_discovered_clis;
        if (Array.isArray(res.discovered_engines)) state.discoveredEngines = res.discovered_engines;
        if (res.engine_accounts) state.engineAccounts = res.engine_accounts;
        if (res.custom_providers) state.customProviders = res.custom_providers;
      }
      if (typeof showToast === 'function') showToast('已重新扫描本机 CLI');
    } catch (error) {
      firstRunDraft.error = '扫描失败：' + (error?.message || error);
    } finally {
      firstRunDraft.scanBusy = false; renderFirstRunGuide();
    }
  }
  function launchFirstRunLogin(id) {
    const eid = String(id || '').trim();
    if (!eid) return;
    const overlay = $('onboardingOverlay');
    const hide = () => { if (overlay) { overlay.hidden = true; overlay.setAttribute('aria-hidden', 'true'); } document.body?.classList?.remove('onboarding-open'); };
    const restore = () => { if (overlay && state.runtimeProfile === 'local' && !localOnboardingCompleted()) renderFirstRunGuide(); };
    hide();
    try {
      if (typeof triggerAuthForEngine === 'function') triggerAuthForEngine(eid);
      else if (typeof loginEngineInPty === 'function') loginEngineInPty(eid);
      else { if (typeof showToast === 'function') showToast('授权入口暂不可用'); restore(); return; }
    } catch (error) {
      if (typeof showToast === 'function') showToast('拉起授权失败：' + (error?.message || error));
      restore(); return;
    }
    const pty = $('ptyOverlay');
    if (!pty || pty.hidden) { restore(); return; }
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (pty.hidden === true || tries > 1200) { clearInterval(timer); restore(); }
    }, 500);
  }
  async function finishFirstRunGuide() {
    if (firstRunDraft.busy) return;
    const mode = FIRST_RUN_PERMISSION_OPTIONS.some(option => option.id === firstRunDraft.permissionMode) ? firstRunDraft.permissionMode : 'managed_auto';
    const workspaceDir = String(firstRunDraft.workspaceDir || '').trim();
    firstRunDraft.busy = true; firstRunDraft.error = ''; renderFirstRunGuide();
    const patch = { default_permission_mode: mode, local_onboarding_done: true, last_permission_mode: mode };
    if (workspaceDir) patch.last_workspace_dir = workspaceDir;
    try {
      if (typeof saveUiPrefsNow === 'function') {
        const result = await saveUiPrefsNow(patch);
        if (result && result.ok === false && typeof saveUiPrefs === 'function') saveUiPrefs(patch, false);
      } else if (typeof saveUiPrefs === 'function') {
        saveUiPrefs(patch, false);
      }
    } catch (_) {
      if (typeof saveUiPrefs === 'function') saveUiPrefs(patch, false);
    }
    state.uiPrefs = state.uiPrefs && typeof state.uiPrefs === 'object' ? state.uiPrefs : {};
    state.uiPrefs.default_permission_mode = mode;
    state.uiPrefs.local_onboarding_done = true;
    state.uiPrefs.last_permission_mode = mode;
    if (workspaceDir) state.uiPrefs.last_workspace_dir = workspaceDir;
    try {
      localStorage.setItem('tailai_ui_prefs_v1', JSON.stringify(state.uiPrefs));
      localStorage.setItem(ONBOARDING_KEY, JSON.stringify({ status: 'done', local_onboarding_done: true, mode, at: Date.now() }));
    } catch (_) {}
    state.permissionMode = mode;
    if (workspaceDir) state.workspaceDir = workspaceDir;
    if (typeof syncControlsUI === 'function') syncControlsUI();
    firstRunDraft.busy = false;
    const overlay = $('onboardingOverlay');
    if (overlay) { overlay.hidden = true; overlay.setAttribute('aria-hidden', 'true'); delete overlay.dataset.mode; }
    document.body?.classList?.remove('onboarding-open');
    if (onboardingReturnFocus?.isConnected) onboardingReturnFocus.focus();
    if (typeof showToast === 'function') showToast('设置完成，已进入对话');
  }
  function handleFirstRunGuideClick(button, event) {
    if (!button) return;
    if (button.hasAttribute('data-firstrun-close') || button.hasAttribute('data-firstrun-skip')) { closeFirstRunGuide('skipped'); return; }
    if (button.hasAttribute('data-firstrun-prev')) {
      if (firstRunDraft.step > 1) { firstRunDraft.step--; firstRunDraft.error = ''; renderFirstRunGuide(); }
      return;
    }
    if (button.hasAttribute('data-firstrun-next')) {
      if (firstRunDraft.step < 3) { firstRunDraft.step++; firstRunDraft.error = ''; renderFirstRunGuide(); }
      return;
    }
    if (button.dataset.firstrunWs !== undefined) {
      firstRunDraft.workspaceDir = button.dataset.firstrunWs || ''; firstRunDraft.error = ''; renderFirstRunGuide(); return;
    }
    if (button.hasAttribute('data-firstrun-add-ws')) { void addFirstRunWorkspace(); return; }
    if (button.hasAttribute('data-firstrun-pick-folder')) { void pickFirstRunWorkspace(); return; }
    if (button.hasAttribute('data-firstrun-rescan')) { void rescanFirstRunClis(); return; }
    if (button.dataset.firstrunLogin) { launchFirstRunLogin(button.dataset.firstrunLogin); return; }
    if (button.dataset.firstrunPerm) {
      if (FIRST_RUN_PERMISSION_OPTIONS.some(option => option.id === button.dataset.firstrunPerm)) {
        firstRunDraft.permissionMode = button.dataset.firstrunPerm; firstRunDraft.error = ''; renderFirstRunGuide();
      }
      return;
    }
    if (button.hasAttribute('data-firstrun-finish')) { void finishFirstRunGuide(); return; }
  }

  // ── 内置纯 JS 离线 QR 码生成器（Byte Mode，Version 1-6，标准 Reed-Solomon 纠错与掩码） ──
  const LAN_QR_TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172];
  const LAN_QR_EC_TABLE = {
    L: { ecPerBlock: [0, 7, 10, 15, 20, 26, 18], blocks: [0, 1, 1, 1, 1, 1, 2] },
    M: { ecPerBlock: [0, 10, 16, 26, 18, 24, 16], blocks: [0, 1, 1, 1, 2, 2, 4] },
    Q: { ecPerBlock: [0, 13, 22, 18, 26, 18, 24], blocks: [0, 1, 1, 2, 2, 4, 4] },
    H: { ecPerBlock: [0, 17, 28, 22, 16, 22, 28], blocks: [0, 1, 1, 2, 4, 4, 4] }
  };
  const LAN_QR_EC_BITS = { L: 1, M: 0, Q: 3, H: 2 };
  const LAN_QR_GF_EXP = new Array(512);
  const LAN_QR_GF_LOG = new Array(256);
  (() => {
    let value = 1;
    for (let i = 0; i < 255; i++) {
      LAN_QR_GF_EXP[i] = value;
      LAN_QR_GF_LOG[value] = i;
      value <<= 1;
      if (value & 0x100) value ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) LAN_QR_GF_EXP[i] = LAN_QR_GF_EXP[i - 255];
  })();
  function lanQrGfMul(a, b) {
    return a && b ? LAN_QR_GF_EXP[LAN_QR_GF_LOG[a] + LAN_QR_GF_LOG[b]] : 0;
  }
  function lanQrUtf8Bytes(text) {
    const out = [];
    for (const char of String(text || '')) {
      const cp = char.codePointAt(0);
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return out;
  }
  function lanQrCapacityBytes(version, ecl) {
    const table = LAN_QR_EC_TABLE[ecl];
    const dataCodewords = LAN_QR_TOTAL_CODEWORDS[version] - table.ecPerBlock[version] * table.blocks[version];
    return Math.max(0, dataCodewords - 2);
  }
  function lanQrRsGenerator(degree) {
    const result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < degree; j++) {
        result[j] = lanQrGfMul(result[j], root);
        if (j + 1 < degree) result[j] ^= result[j + 1];
      }
      root = lanQrGfMul(root, 0x02);
    }
    return result;
  }
  function lanQrRsRemainder(data, divisor) {
    const result = new Array(divisor.length).fill(0);
    for (const byte of data) {
      const factor = byte ^ result[0];
      result.shift();
      result.push(0);
      for (let i = 0; i < divisor.length; i++) result[i] ^= lanQrGfMul(divisor[i], factor);
    }
    return result;
  }
  function lanQrBuildDataCodewords(bytes, version, ecl) {
    const table = LAN_QR_EC_TABLE[ecl];
    const dataCapacity = LAN_QR_TOTAL_CODEWORDS[version] - table.ecPerBlock[version] * table.blocks[version];
    const capacityBits = dataCapacity * 8;
    const bits = [];
    const appendBits = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
    appendBits(0x4, 4);
    appendBits(bytes.length, 8);
    for (const byte of bytes) appendBits(byte, 8);
    for (let i = 0; i < 4 && bits.length < capacityBits; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const out = [];
    for (let i = 0; i < bits.length; i += 8) {
      let value = 0;
      for (let j = 0; j < 8; j++) value = (value << 1) | bits[i + j];
      out.push(value);
    }
    for (let pad = 0; out.length < dataCapacity; pad++) out.push(pad % 2 === 0 ? 0xec : 0x11);
    return out;
  }
  function lanQrInterleave(data, version, ecl) {
    const table = LAN_QR_EC_TABLE[ecl];
    const total = LAN_QR_TOTAL_CODEWORDS[version];
    const ecLen = table.ecPerBlock[version];
    const numBlocks = table.blocks[version];
    const rawCodewords = total;
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);
    const shortDataLen = shortBlockLen - ecLen;
    const divisor = lanQrRsGenerator(ecLen);
    const blocks = [];
    let offset = 0;
    for (let i = 0; i < numBlocks; i++) {
      const dataLen = shortDataLen + (i < numShortBlocks ? 0 : 1);
      const dat = data.slice(offset, offset + dataLen);
      offset += dataLen;
      blocks.push({ dat, ecc: lanQrRsRemainder(dat, divisor) });
    }
    const out = [];
    const maxDataLen = shortDataLen + (numShortBlocks < numBlocks ? 1 : 0);
    for (let i = 0; i < maxDataLen; i++) {
      for (let j = 0; j < numBlocks; j++) if (i < blocks[j].dat.length) out.push(blocks[j].dat[i]);
    }
    for (let i = 0; i < ecLen; i++) {
      for (let j = 0; j < numBlocks; j++) out.push(blocks[j].ecc[i]);
    }
    return out;
  }
  function lanQrDrawFormat(size, ecl, mask, setter) {
    const data = (LAN_QR_EC_BITS[ecl] << 3) | mask;
    let remainder = data << 10;
    for (let i = 14; i >= 10; i--) if ((remainder >>> i) & 1) remainder ^= 0x537 << (i - 10);
    const bits = ((data << 10) | remainder) ^ 0x5412;
    const bit = index => (bits >>> index) & 1;
    for (let i = 0; i <= 5; i++) setter(8, i, bit(i));
    setter(8, 7, bit(6));
    setter(8, 8, bit(7));
    setter(7, 8, bit(8));
    for (let i = 9; i < 15; i++) setter(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) setter(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) setter(8, size - 15 + i, bit(i));
    setter(8, size - 8, 1);
  }
  function lanQrMaskBit(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5: return (x * y) % 2 + (x * y) % 3 === 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
      default: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    }
  }
  function lanQrPenalty(modules, size) {
    let penalty = 0;
    const scoreLine = line => {
      let runColor = line[0], runLen = 1;
      for (let i = 1; i < line.length; i++) {
        if (line[i] === runColor) runLen++;
        else { if (runLen >= 5) penalty += 3 + (runLen - 5); runColor = line[i]; runLen = 1; }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
      const pattern = [1, 0, 1, 1, 1, 0, 1];
      for (let i = 0; i + 7 <= line.length; i++) {
        let matched = true;
        for (let j = 0; j < 7; j++) if (line[i + j] !== pattern[j]) { matched = false; break; }
        if (!matched) continue;
        let before = i >= 4, after = i + 11 <= line.length;
        for (let j = 1; j <= 4 && before; j++) if (line[i - j] !== 0) before = false;
        for (let j = 7; j <= 10 && after; j++) if (line[i + j] !== 0) after = false;
        if (before || after) penalty += 40;
      }
    };
    for (let y = 0; y < size; y++) scoreLine(modules[y]);
    for (let x = 0; x < size; x++) {
      const column = new Array(size);
      for (let y = 0; y < size; y++) column[y] = modules[y][x];
      scoreLine(column);
    }
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const color = modules[y][x];
        if (modules[y][x + 1] === color && modules[y + 1][x] === color && modules[y + 1][x + 1] === color) penalty += 3;
      }
    }
    let dark = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) dark += modules[y][x];
    const percent = dark / (size * size) * 100;
    penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;
    return penalty;
  }
  function lanQrBuildMatrix(text) {
    const payload = String(text ?? '');
    if (!payload) throw new Error('二维码内容为空');
    const bytes = lanQrUtf8Bytes(payload);
    if (bytes.length > 255) throw new Error('二维码内容过长');
    let version = 0, ecl = 'M';
    for (let v = 1; v <= 6; v++) if (bytes.length <= lanQrCapacityBytes(v, 'M')) { version = v; ecl = 'M'; break; }
    if (!version) for (let v = 1; v <= 6; v++) if (bytes.length <= lanQrCapacityBytes(v, 'L')) { version = v; ecl = 'L'; break; }
    if (!version) throw new Error('配对链接过长，无法生成 Version 1-6 二维码');
    const dataCodewords = lanQrBuildDataCodewords(bytes, version, ecl);
    const codewords = lanQrInterleave(dataCodewords, version, ecl);
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Array(size).fill(0));
    const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
    const setFunction = (x, y, value) => {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      modules[y][x] = value ? 1 : 0;
      isFunction[y][x] = true;
    };
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4);
        }
      }
    }
    for (let i = 8; i < size - 8; i++) {
      setFunction(i, 6, i % 2 === 0);
      setFunction(6, i, i % 2 === 0);
    }
    if (version >= 2) {
      const center = size - 7;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) setFunction(center + dx, center + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
    lanQrDrawFormat(size, ecl, 0, setFunction);
    let bitIndex = 0;
    const totalBits = codewords.length * 8;
    const dataBit = index => (codewords[index >>> 3] >>> (7 - (index & 7))) & 1;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          if (isFunction[y][x]) continue;
          let dark = false;
          if (bitIndex < totalBits) { dark = dataBit(bitIndex) === 1; bitIndex++; }
          modules[y][x] = dark ? 1 : 0;
        }
      }
    }
    let bestMask = 0, bestPenalty = Infinity, bestModules = null;
    for (let mask = 0; mask < 8; mask++) {
      const trial = modules.map(row => row.slice());
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (!isFunction[y][x] && lanQrMaskBit(mask, x, y)) trial[y][x] ^= 1;
        }
      }
      lanQrDrawFormat(size, ecl, mask, (x, y, value) => { trial[y][x] = value ? 1 : 0; });
      const penalty = lanQrPenalty(trial, size);
      if (penalty < bestPenalty) { bestPenalty = penalty; bestMask = mask; bestModules = trial; }
    }
    return { version, size, ecl, mask: bestMask, modules: bestModules || modules, penalty: bestPenalty };
  }
  function lanQrSvg(payload) {
    const text = String(payload || '').trim();
    if (!text) return '';
    let qr;
    try { qr = lanQrBuildMatrix(text); }
    catch (error) { return `<div class="lan-pairing-qr-error" role="alert" style="overflow-wrap:anywhere">${escapeHtml(error?.message || '二维码生成失败')}</div>`; }
    const quiet = 4, dimension = qr.size + quiet * 2;
    let path = '';
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.modules[y][x]) path += `M${x + quiet} ${y + quiet}h1v1h-1z`;
      }
    }
    return `<svg class="lan-pairing-qr-svg" viewBox="0 0 ${dimension} ${dimension}" width="100%" height="100%" role="img" aria-label="局域网手机配对二维码" data-qr-version="${qr.version}" data-qr-ec="${qr.ecl}" data-qr-mask="${qr.mask}" shape-rendering="crispEdges" style="display:block;width:100%;height:auto;max-width:100%;background:#ffffff"><rect width="${dimension}" height="${dimension}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`;
  }
  function recommendedRow(field){
    const item=recommendedDiff().find(row=>row.key===field.key);if(!item)return '';
    const value=recommendedDraft[field.key],disabled=recommendedBusy||(field.key==='auto_switch_account'&&recommendedAccountCount()<2);
    const badge=item.changed?(item.optimal?'建议优化':'将调整'):'已匹配';
    const hint=field.key==='auto_switch_account'&&recommendedAccountCount()<2?'同渠道需至少 2 个已登录账号。':field.reason;
    const diffBox=`<div class="rec-diff${item.changed?'':' is-same'}" aria-label="当前值 ${escapeHtml(recommendedFormatValue(field,item.current))}，目标值 ${escapeHtml(recommendedFormatValue(field,item.target))}"><span>${escapeHtml(recommendedFormatValue(field,item.current))}</span><b aria-hidden="true">→</b><span class="rec-target">${escapeHtml(recommendedFormatValue(field,item.target))}</span></div>`;
    if(field.kind==='switch'){
      const sw=`<button type="button" class="setting-switch rec-switch" role="switch" aria-checked="${value}" aria-label="${field.title}" data-rec-key="${field.key}" ${disabled?'disabled':''}><span class="switch-thumb"></span></button>`;
      return `<article class="rec-row is-switch${item.changed?' is-changed':''}${recommendedError?.key===field.key?' has-error':''}" data-rec-row="${field.key}"><div class="rec-switch-main"><div class="rec-switch-copy"><div class="rec-row-title"><strong>${field.title}</strong><span class="rec-impact">${field.impact}</span><span class="rec-badge ${item.changed?'is-change':''}">${badge}</span></div><p class="rec-reason">${hint}</p>${diffBox}</div>${sw}</div></article>`;
    }
    let control='';
    if(field.kind==='segment')control=`<div class="rec-segments" role="group" aria-label="${field.title}">${field.choices.map(([id,label])=>`<button type="button" data-rec-key="${field.key}" data-rec-value="${id}" aria-pressed="${String(value)===String(id)}" ${disabled?'disabled':''}>${label}</button>`).join('')}</div>`;
    else control=`<div class="rec-number-control"><div class="rec-quick" role="group" aria-label="${field.title}快捷档位">${field.quick.map(n=>`<button type="button" data-rec-key="${field.key}" data-rec-value="${n}" aria-pressed="${value===n}" ${disabled?'disabled':''}>${n}</button>`).join('')}</div><label class="rec-number"><input type="number" inputmode="numeric" min="${field.min}" max="${field.max}" step="1" value="${value}" aria-label="${field.title}（${field.min}–${field.max}${field.unit}）" data-rec-number="${field.key}" ${disabled?'disabled':''}><span>${field.unit}</span></label></div>`;
    return `<article class="rec-row${item.changed?' is-changed':''}${recommendedError?.key===field.key?' has-error':''}" data-rec-row="${field.key}"><div class="rec-row-head"><div class="rec-row-title"><strong>${field.title}</strong><span class="rec-impact">${field.impact}</span></div><div class="rec-row-meta">${diffBox}<span class="rec-badge ${item.changed?'is-change':''}">${badge}</span></div></div><p class="rec-reason">${hint}</p><div class="rec-row-control">${control}</div></article>`;
  }
  function renderRecommendedBody(){
    const overlay=$('onboardingOverlay');if(!overlay||!recommendedDraft)return;
    const diff=recommendedDiff(),changed=diff.filter(i=>i.changed).length,optimal=diff.filter(i=>!i.changed&&i.optimal).length;
    overlay.querySelector('[data-rec-summary]').innerHTML=renderRecommendedSummaryHtml(changed,optimal);
    overlay.querySelector('[data-rec-filter]').setAttribute('aria-checked',String(recommendedOnlyChanged));
    overlay.querySelector('[data-rec-apply]').disabled=recommendedBusy||!changed;
    overlay.querySelector('[data-rec-apply]').innerHTML=recommendedBusy?'<span class="rec-spinner" aria-hidden="true"></span> 正在保存…':`应用所选设置（${changed} 项）`;
    overlay.querySelector('.onboarding-card').setAttribute('aria-busy',String(recommendedBusy));
    overlay.querySelector('[data-rec-error]').hidden=!recommendedError;overlay.querySelector('[data-rec-error]').textContent=recommendedError?.message||'';
    for(const [group] of [['schedule'],['title'],['remind']]){
      const section=overlay.querySelector(`[data-rec-group="${group}"]`);if(!section)continue;
      section.hidden=recommendedOnlyChanged&&!diff.some(i=>i.group===group&&i.changed);
      section.querySelector('.rec-group-grid').innerHTML=diff.filter(i=>i.group===group&&(!recommendedOnlyChanged||i.changed)).map(recommendedRow).join('')||'<p class="rec-empty">这一组没有待变更项</p>';
    }
    const selection=titleSummarySelection(),heavy=recommendedDraft.auto_title_enabled&&isHeavyTitleModel(selection.engine,selection.model),light=recommendedTitleModel(selection.engine);
    overlay.querySelector('[data-rec-title-warning]').hidden=!heavy;
    overlay.querySelector('[data-rec-title-warning]').innerHTML=heavy?(light?`<div class="rec-warn-copy"><span class="rec-warn-dot" aria-hidden="true"></span><span>当前标题模型偏重，易超时或增加消耗</span></div><button type="button" class="soft-btn is-sm" data-rec-light="1">切为轻模型 ${escapeHtml(light)}</button>`:'<div class="rec-warn-copy"><span class="rec-warn-dot" aria-hidden="true"></span><span>当前标题模型偏重，此渠道暂无可用轻模型，已保留原配置</span></div>'):'';
    overlay.querySelectorAll('[data-rec-preset]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.recPreset===recommendedPreset)));
    overlay.querySelector('[data-rec-custom]').hidden=recommendedPreset!=='custom';overlay.querySelector('[data-rec-restore]').hidden=!readRecommendedSnapshot();
  }
  function setRecommendedPreset(id,render=true){
    if(!recommendedCurrent)return;const preset=recommendedPresets[id];if(!preset)return;
    recommendedDraft={...recommendedPresets.balanced.values,...recommendedCurrent,...preset.values};
    // 全新用户可能没有 browser_notify 历史值；预设绝不能把安全默认覆盖成 undefined。
    recommendedDraft.browser_notify=recommendedCurrent.browser_notify===true;
    if(!recommendedActiveFields().some(f=>f.key==='light_title'))recommendedDraft.light_title=false;
    recommendedPreset=id;recommendedError='';if(render)renderRecommendedBody();
  }
  function openOnboardingGuide() {
    const overlay=$('onboardingOverlay');if(!overlay)return;
    overlay.dataset.mode='recommended';
    recommendedCurrent=recommendedBaseValues();recommendedOnlyChanged=false;recommendedError='';setRecommendedPreset('balanced',false);
    onboardingReturnFocus=document.activeElement;
    overlay.innerHTML=`<div class="onboarding-card" role="dialog" aria-modal="true" aria-labelledby="onboardingTitle" aria-describedby="onboardingDesc" tabindex="-1">
      <header class="onboarding-head"><div class="rec-heading"><div class="rec-title-line"><span class="rec-head-icon" aria-hidden="true"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 5h10M16 5h1M13 3v4M3 10h4M10 10h7M7 8v4M3 15h8M14 15h3M11 13v4"/></svg></span><h2 id="onboardingTitle">推荐设置</h2><span class="onboarding-eyebrow">17 项运行偏好</span></div><p id="onboardingDesc">仅调整运行偏好，确认后生效。</p></div><div class="rec-head-actions"><button type="button" class="soft-btn is-sm" data-rec-restore hidden>还原上次</button><button type="button" class="onboarding-close" data-onboarding-close aria-label="关闭并跳过">✕</button></div></header>
      <div class="rec-preset-bar"><div class="rec-presets" role="group" aria-label="场景预设"><span class="rec-preset-slider" aria-hidden="true"></span>${Object.entries(recommendedPresets).map(([id,p])=>`<button type="button" data-rec-preset="${id}" aria-pressed="${id==='balanced'}"><span class="rec-preset-top"><span class="rec-preset-name">${p.name}</span>${id==='balanced'?'<small class="rec-preset-tag">推荐</small>':''}</span><span class="rec-preset-sub">${recommendedPresetHints[id]||''}</span></button>`).join('')}</div><div class="rec-summary-bar"><div class="rec-summary-left"><div data-rec-summary></div><span class="rec-custom" data-rec-custom hidden>已手动微调</span></div><button type="button" class="rec-filter" role="switch" aria-checked="false" data-rec-filter><span class="switch-thumb"></span><span>仅看变更项</span></button></div></div>
      <div class="onboarding-body"><div class="rec-restore-confirm" data-rec-restore-confirm hidden><div><strong>还原到上次应用前的设置？</strong><p>将恢复上次应用前的运行偏好与提醒阈值，不影响其他未涉及的配置。</p></div><div class="rec-restore-actions"><button type="button" class="soft-btn is-sm" data-rec-restore-cancel>取消</button><button type="button" class="solid-btn is-sm" data-rec-restore-confirm-btn>确认还原</button></div></div><div class="rec-title-warning" data-rec-title-warning role="status" hidden></div><div class="rec-error" data-rec-error role="alert" hidden></div>
        <section class="onboarding-section rec-section" data-rec-group="schedule"><div class="onboarding-section-head"><h3><span>01</span>子代理调度与超时</h3><small>调度与验收</small></div><div class="rec-group-grid"></div></section>
        <section class="onboarding-section rec-section" data-rec-group="title"><div class="onboarding-section-head"><h3><span>02</span>对话标题与接力</h3><small>总结与交接</small></div><div class="rec-group-grid"></div></section>
        <section class="onboarding-section rec-section" data-rec-group="remind"><div class="onboarding-section-head"><h3><span>03</span>提醒、切号与更新</h3><small>提醒与更新</small></div><div class="rec-group-grid"></div></section>
      </div><footer class="onboarding-foot"><span class="rec-foot-note">应用后 10 秒内可撤回，也可随时在设置页还原</span><div class="rec-foot-actions"><button type="button" class="soft-btn" data-onboarding-skip>${onboardingRecord()?'取消':'跳过，以后再说'}</button><button type="button" class="solid-btn" data-rec-apply>应用所选设置</button></div></footer></div>`;
    overlay.hidden=false;overlay.setAttribute('aria-hidden','false');document.body.classList.add('onboarding-open');renderRecommendedBody();overlay.querySelector('.onboarding-card')?.focus();
    void apiFetch('/api/reminders/settings',{method:'GET',silent:true}).then(data=>{
      if(!data||overlay.hidden)return;state.recommendedReminderConfig=data;
      recommendedCurrent.long_task_threshold_min=Number.isInteger(data.long_task_threshold_min)?data.long_task_threshold_min:30;
      recommendedCurrent.question_timeout_min=Number.isInteger(data.question_timeout_min)?data.question_timeout_min:10;
      recommendedPreset==='custom'?renderRecommendedBody():setRecommendedPreset(recommendedPreset);
    }).catch(error=>{if(!overlay.hidden){recommendedError={message:'读取提醒阈值失败：'+(error.message||error)+'。请检查后重试。'};renderRecommendedBody();}});
  }
  function recommendedValidate(){
    for(const field of recommendedActiveFields()){
      const value=recommendedDraft[field.key];
      if(field.kind==='time'&&(!Number.isInteger(value)||value<field.min||value>field.max))throw Object.assign(new Error(`${field.title}需为 ${field.min}–${field.max} 的整数${field.unit}`),{key:field.key});
      if(field.kind==='segment'&&!field.choices.some(([id])=>String(id)===String(value)))throw Object.assign(new Error(`${field.title}选项无效`),{key:field.key});
      if(field.kind==='switch'&&typeof value!=='boolean')throw Object.assign(new Error(`${field.title}开关无效`),{key:field.key});
    }
  }
  function recommendedSnapshot(){return JSON.parse(serializeRecommendedSnapshot(state.uiPrefs,{...state.pushConfig,
    long_task_threshold_min:recommendedCurrent.long_task_threshold_min,question_timeout_min:recommendedCurrent.question_timeout_min,reminder_existed:Boolean(state.recommendedReminderConfig)}));}
  function showRecommendedUndo(snapshot){
    document.querySelector('.rec-undo')?.remove();clearInterval(recommendedUndoTimer);
    const toast=document.createElement('div');toast.className='rec-undo';toast.setAttribute('role','status');
    toast.innerHTML='<span class="rec-undo-line" aria-hidden="true"></span><div><strong>推荐设置已保存</strong><small>10 秒内可撤回本次变更</small></div><button type="button" class="soft-btn is-sm">撤回</button>';
    document.body.appendChild(toast);const started=Date.now();
    const timer=setInterval(()=>{const left=Math.max(0,10-Math.floor((Date.now()-started)/1000));toast.querySelector('small').textContent=left?`${left} 秒内可撤回本次变更`:'本次撤回提示已结束，仍可在设置中还原';if(!left){clearInterval(timer);toast.classList.add('is-expired');}},1000);
    recommendedUndoTimer=timer;setTimeout(()=>{if(recommendedUndoTimer===timer)toast.remove();},10500);
    toast.querySelector('button').onclick=()=>{void restoreRecommendedSnapshot(snapshot);};
  }
  async function restoreRecommendedSnapshot(snapshot){
    if(!snapshot||recommendedBusy)return false;recommendedBusy=true;renderRecommendedBody();
    const {patch,remove_keys}=recommendedRestoreDiff(snapshot,state.uiPrefs),result=await saveUiPrefsNow(patch,{remove_keys});
    let error=result.ok?'':'偏好还原失败：'+result.error;const push=snapshot.push_config||{};
    if(result.ok&&Number.isInteger(push.long_task_threshold_min)&&Number.isInteger(push.question_timeout_min)){
      try{const saved=await apiFetch('/api/reminders/settings',{method:'POST',silent:true,body:JSON.stringify({long_task_threshold_min:push.long_task_threshold_min,question_timeout_min:push.question_timeout_min})});if(!saved||saved.ok===false)throw new Error(saved?.error||'响应无效');state.recommendedReminderConfig=saved;}catch(err){error='提醒阈值还原失败：'+(err.message||err);}
    }
    recommendedBusy=false;recommendedError=error?{message:error}:'';
    if(error){renderRecommendedBody();showToast(error);return false;}
    recommendedCurrent=recommendedBaseValues();setRecommendedPreset(recommendedPreset);document.querySelector('.rec-undo')?.remove();closeOnboardingGuide('done');showToast('已还原到上次应用前的状态');
    if(typeof openSettingsSheet==='function'&&$('settingsPane')&&!$('settingsPane').hidden)openSettingsSheet('general');return true;
  }
  async function applyOnboardingGuide() {
    const overlay=$('onboardingOverlay');if(!overlay||recommendedBusy||!recommendedDraft)return;
    recommendedBusy=true;recommendedError='';renderRecommendedBody();
    try{
      recommendedValidate();const snapshot=recommendedSnapshot();
      try{localStorage.setItem(RECOMMENDED_SNAPSHOT_KEY,JSON.stringify(snapshot));}catch(_){throw new Error('无法保存还原快照，请检查浏览器存储空间');}
      const patch={},reminders={},diff=recommendedDiff();
      for(const field of recommendedActiveFields()){
        const value=recommendedDraft[field.key];if(!diff.find(i=>i.key===field.key)?.changed)continue;
        if(field.key==='long_task_threshold_min'||field.key==='question_timeout_min')reminders[field.key]=value;else if(field.key!=='light_title')patch[field.key]=value;
      }
      // 通知授权必须由点击手势同步发起，且在任何网络 await 之前。
      if(patch.browser_notify===true&&recommendedCurrent.browser_notify===false){
        await toggleInboxNotify();if(state.uiPrefs.browser_notify!==true)throw Object.assign(new Error('系统通知未开启：请允许通知权限，或关闭该项后重试'),{key:'browser_notify'});
      }
      if(Object.keys(reminders).length){
        const saved=await apiFetch('/api/reminders/settings',{method:'POST',silent:true,body:JSON.stringify(reminders)});if(!saved||saved.ok===false)throw new Error(saved?.error||saved?.detail||'提醒阈值保存失败');state.recommendedReminderConfig=saved;
      }
      if(Object.keys(patch).length){
        const selection=titleSummarySelection(),heavy=isHeavyTitleModel(selection.engine,selection.model);
        if(patch.auto_title_enabled&&recommendedDraft.light_title&&heavy){const model=recommendedTitleModel(selection.engine);if(model)Object.assign(patch,{auto_title_engine:selection.engine,auto_title_model:model});}
        const result=await saveUiPrefsNow(patch);if(!result.ok)throw Object.assign(new Error('偏好保存失败：'+result.error),{key:patch.browser_notify===false?'browser_notify':''});
      }
      recommendedBusy=false;closeOnboardingGuide('done');showRecommendedUndo(snapshot);
      if(typeof openSettingsSheet==='function'&&$('settingsPane')&&!$('settingsPane').hidden)openSettingsSheet('general');
    }catch(error){recommendedBusy=false;recommendedError={key:error.key||'',message:(error.message||String(error))+'；已保留草稿，可修正后重试。'};renderRecommendedBody();}
  }
  function bindOnboardingGuide() {
    const overlay=$('onboardingOverlay');if(!overlay)return;
    overlay.addEventListener('click',event=>{
      const button=event.target.closest('button');
      if(overlay.dataset.mode==='first-run'){
        if(!button){if(event.target===overlay)closeFirstRunGuide('skipped');return;}
        handleFirstRunGuideClick(button,event);return;
      }
      if(!button)return;
      if(button.dataset.recPreset){setRecommendedPreset(button.dataset.recPreset);return;}
      if(button.hasAttribute('data-rec-filter')){recommendedOnlyChanged=!recommendedOnlyChanged;renderRecommendedBody();return;}
      if(button.hasAttribute('data-rec-light')){recommendedDraft.light_title=true;recommendedPreset='custom';renderRecommendedBody();return;}
      if(button.dataset.recKey&&!recommendedBusy){
        const key=button.dataset.recKey,raw=button.dataset.recValue;
        recommendedDraft[key]=raw===undefined?!recommendedDraft[key]:raw==='true'?true:raw==='false'?false:/^\d+$/.test(raw)?Number(raw):raw;
        recommendedPreset=recommendedMatchedPreset();recommendedError='';renderRecommendedBody();return;
      }
      if(button.hasAttribute('data-rec-restore')){const confirmBox=overlay.querySelector('[data-rec-restore-confirm]');confirmBox.hidden=false;overlay.querySelector('.onboarding-body')?.scrollTo({top:0,behavior:'smooth'});return;}
      if(button.hasAttribute('data-rec-restore-cancel')){overlay.querySelector('[data-rec-restore-confirm]').hidden=true;return;}
      if(button.hasAttribute('data-rec-restore-confirm-btn')){const snapshot=readRecommendedSnapshot();if(snapshot)void restoreRecommendedSnapshot(snapshot);return;}
      if(button.hasAttribute('data-onboarding-restore')){openOnboardingGuide();overlay.querySelector('[data-rec-restore-confirm]').hidden=false;return;}
      if(button.hasAttribute('data-rec-apply')){void applyOnboardingGuide();return;}
      if(event.target===overlay||button.hasAttribute('data-onboarding-skip')||button.hasAttribute('data-onboarding-close')){closeOnboardingGuide('skipped');return;}
    });
    overlay.addEventListener('input',event=>{
      if(overlay.dataset.mode==='first-run'){
        const wsInput=event.target.closest('[data-firstrun-ws-input]');
        if(wsInput){firstRunDraft.workspaceDir=String(wsInput.value||'');firstRunDraft.error='';}
        return;
      }
      const input=event.target.closest('[data-rec-number]');if(!input||recommendedBusy)return;
      const field=recommendedFields.find(i=>i.key===input.dataset.recNumber);if(!field)return;
      const raw=input.value.trim(),value=raw===''?NaN:Number(raw),invalid=!Number.isInteger(value)||value<field.min||value>field.max;
      recommendedDraft[field.key]=value;recommendedPreset=recommendedMatchedPreset();recommendedError='';input.setAttribute('aria-invalid',String(invalid));
      const item=recommendedDiff().find(i=>i.key===field.key),row=input.closest('[data-rec-row]');
      row?.classList.toggle('has-error',invalid);
      row?.classList.toggle('is-changed',Boolean(item?.changed));
      const diffEl=row?.querySelector('.rec-diff');if(diffEl)diffEl.classList.toggle('is-same',!item?.changed);
      const target=row?.querySelector('.rec-target');if(target&&item)target.textContent=recommendedFormatValue(field,value);
      const badgeEl=row?.querySelector('.rec-badge');
      if(badgeEl&&item){badgeEl.textContent=item.changed?(item.optimal?'建议优化':'将调整'):'已匹配';badgeEl.classList.toggle('is-change',item.changed);}
      row?.querySelectorAll('.rec-quick button').forEach(btn=>btn.setAttribute('aria-pressed',String(Number(btn.dataset.recValue)===value)));
      const diff=recommendedDiff(),changed=diff.filter(i=>i.changed).length,optimal=diff.filter(i=>!i.changed&&i.optimal).length;
      overlay.querySelector('[data-rec-summary]').innerHTML=renderRecommendedSummaryHtml(changed,optimal);
      overlay.querySelector('[data-rec-apply]').disabled=!changed||invalid;overlay.querySelector('[data-rec-apply]').textContent=`应用所选设置（${changed} 项）`;
      overlay.querySelectorAll('[data-rec-preset]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.recPreset===recommendedPreset)));overlay.querySelector('[data-rec-custom]').hidden=recommendedPreset!=='custom';
    });
    document.addEventListener('keydown',event=>{
      if(overlay.hidden)return;if(event.key==='Escape'&&!recommendedBusy){event.preventDefault();event.stopImmediatePropagation();if(overlay.dataset.mode==='first-run')closeFirstRunGuide('skipped');else closeOnboardingGuide('skipped');return;}
      if(event.key!=='Tab')return;const focusable=[...overlay.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex="0"]')].filter(e=>!e.closest('[hidden]'));if(!focusable.length)return;
      const first=focusable[0],last=focusable.at(-1);
      if(event.shiftKey&&(document.activeElement===first||document.activeElement===overlay.querySelector('.onboarding-card'))){event.preventDefault();last.focus();}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
    },true);
  }

  function titleHeavyNotice() {
    if(!state.uiPrefs.auto_title_enabled) return '';
    const {engine,model}=titleSummarySelection();
    if(!isHeavyTitleModel(engine,model)) return '';
    const recommended=recommendedTitleModel(engine);
    return `<div class="title-heavy-notice" role="status"><div><strong>当前总结模型偏重</strong><p>偏重模型易超时、耗额；建议切换轻模型。</p>${recommended?`<small>推荐：${escapeHtml(recommended)}</small>`:''}</div>${recommended?'<button type="button" class="soft-btn" id="useRecommendedTitleModelBtn">一键切为推荐轻模型</button>':''}</div>`;
  }
  function titleEngineSelectOptions() {
    const options = titleSummaryEngineOptions(), current = state.uiPrefs.auto_title_engine;
    const unavailable = current && !options.some(([id]) => id === current);
    return titleSelectOptions(options, current) + (unavailable
      ? `<option value="${escapeHtml(current)}" selected disabled>${escapeHtml(current)} · 暂不可用</option>` : '');
  }
  // ── 设置保存守卫核心：表单基线、脏项收集、底栏同步与离页确认 ──
  const settingsFormBaselines = new WeakMap();
  let settingsCustomDraftBaseline = null, settingsInstantSavedTimer = null, settingsInstantSavedText = '', settingsSaving = false;
  let settingsAuthErrorObserver = null;
  // 登录与访问控制表单由事件模块提交，这里只观察错误显隐并补轻抖反馈。
  function observeSettingsAuthError(root) {
    if (settingsAuthErrorObserver) settingsAuthErrorObserver.disconnect();
    settingsAuthErrorObserver = null;
    if (typeof MutationObserver !== 'function') return;
    const error = root?.querySelector?.('#authFormErr');
    const form = root?.querySelector?.('#passForm');
    if (!error || !form) return;
    settingsAuthErrorObserver = new MutationObserver(() => {
      if (!error.hidden && String(error.textContent || '').trim()) window.TailMotion?.shake?.($('passForm'));
    });
    settingsAuthErrorObserver.observe(error, { attributes: true, attributeFilter: ['hidden'], childList: true, subtree: true, characterData: true });
  }
  // 凭据保存由事件模块异步完成，观察列表重绘后仅高亮本次新增或编辑的卡片。
  function highlightSavedProviderAfterSubmit(form) {
    const list = $('gatewaySavedCards');
    if (typeof window === 'undefined' || !list || typeof window.MutationObserver !== 'function') return;
    const previousIds = new Set((state.customProviders || []).map(provider => provider.id));
    const draftId = state.customDraft?.id || '';
    let settled = false;
    const finish = () => { if (!settled) { settled = true; observer.disconnect(); window.clearTimeout?.(timer); } };
    const highlight = () => {
      const provider = draftId
        ? (state.customProviders || []).find(item => item.id === draftId)
        : (state.customProviders || []).find(item => !previousIds.has(item.id));
      if (!provider?.id) return;
      const card = Array.from(list.querySelectorAll?.('.channel-card') || []).find(item => Array.from(item.querySelectorAll?.('[data-provider]') || []).some(button => button.dataset.provider === provider.id));
      if (!card) return;
      // 直接复用复制扫光类，不依赖未暴露的额外动画接口。
      card.classList.remove('mc-copy-flash');
      void card.offsetWidth;
      card.classList.add('mc-copy-flash');
      window.setTimeout?.(() => card.classList.remove('mc-copy-flash'), 560);
      finish();
    };
    const observer = new window.MutationObserver(highlight);
    observer.observe(list, { childList: true, subtree: true });
    const timer = window.setTimeout?.(finish, 12000);
  }
  function isSettingsSheetOpen() {
    return Boolean($('sheetOverlay') && !$('sheetOverlay').hidden && $('settingsPane'));
  }
  // 需要跟踪改动的表单：跳过显式忽略、解锁表单与待删除账号表单。
  function isSettingsFormTracked(form) {
    // 密码启停表单自带明确语义的提交按钮，不纳入底栏脏表单追踪。
    if (!form || form.dataset?.settingsIgnoreDirty === '1' || form.id === 'pcUnlockBForm' || form.id === 'passForm') return false;
    return !(form.id === 'accountEditForm' && (form.dataset?.action === 'remove' || form.dataset?.action === 'logout'));
  }
  function serializeSettingsForm(form) {
    if (!form) return '';
    const parts = [];
    Array.from(form.elements || []).forEach(el => {
      if ((!el.name && !el.id) || el.disabled) return;
      const tag = String(el.tagName || '').toLowerCase(), type = String(el.type || '').toLowerCase();
      if (tag === 'button' || tag === 'fieldset' || type === 'submit' || type === 'reset') return;
      const key = el.name || el.id;
      const value = (type === 'checkbox' || type === 'radio') ? (el.checked ? '1' : '0') : String(el.value ?? '');
      parts.push(`${key}=${value}`);
    });
    parts.push(`clearUrl=${form.dataset?.clearUrl === '1' ? '1' : '0'}`);
    return parts.join('&');
  }
  // 按表单特征给未保存项一个可读中文名，用于底栏提示与离页弹层。
  function describeSettingsForm(form) {
    if (!form) return '当前表单';
    const d = form.dataset || {};
    // V2 二级编辑表单显式声明中文标签，优先于按特征推断。
    if (d.v2FormLabel) return d.v2FormLabel;
    if (d.wbTranslateForm !== undefined) return '思考翻译与出口';
    if (d.pushForm !== undefined) return ({ base: '通知点击跳转地址', bark: 'Bark 推送', webhook: 'Webhook 推送' })[d.pushForm] || '推送设置';
    if (d.imForm !== undefined) return ({ wechat: '个人微信通道', feishu: '飞书通道', telegram: 'Telegram 通道', defaults: 'IM 默认对话路由' })[d.imForm] || 'IM 通道';
    if (form.id === 'customProviderForm') return 'API Key 渠道';
    if (d.budgetSave !== undefined) return '渠道预算限额';
    if (d.gwForm !== undefined) return '网关接入';
    if (d.modelMetaForm !== undefined) return '模型能力与单价覆盖';
    if (d.localGwForm !== undefined) return '通用本机网关';
    if (d.gwPluginForm !== undefined) return '网关插件配置';
    if (form.id === 'accountAddForm') return '新增账号';
    if (form.id === 'accountEditForm') return '修改账号备注';
    if (form.id === 'accountKeyForm') return '专属 API Key';
    if (form.id === 'accountGatewayForm') return '网关接入';
    if (d.customExitForm !== undefined) return '自定义代理出口';
    if (form.id === 'passForm') return '登录与访问控制';
    if (d.clientConfigForm !== undefined) return '多端客户端更新源配置';
    if (d.wbCustomForm !== undefined) return '高级通用化配置';
    if (d.ptyLoginForm !== undefined) return '自定义终端快捷登录';
    const summary = form.closest?.('details')?.querySelector?.('summary')?.textContent?.trim();
    if (summary) return summary;
    return form.closest?.('.setting-card')?.querySelector?.('h4')?.textContent?.trim() || '当前表单';
  }
  // 采集基线；自定义渠道草稿单独持有，避免同页重绘丢失草稿口径。
  function captureSettingsBaselines(root = $('settingsPane'), opts = {}) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('form').forEach(form => {
      if (!isSettingsFormTracked(form)) return;
      if (form.id === 'customProviderForm' && !(opts.force || settingsCustomDraftBaseline === null)) {
        settingsFormBaselines.set(form, settingsCustomDraftBaseline);
        return;
      }
      const snapshot = serializeSettingsForm(form);
      settingsFormBaselines.set(form, snapshot);
      if (form.id === 'customProviderForm') settingsCustomDraftBaseline = snapshot;
    });
  }
  function isSettingsFormDirty(form) {
    if (!isSettingsFormTracked(form)) return false;
    if (!settingsFormBaselines.has(form)) {
      settingsFormBaselines.set(form, serializeSettingsForm(form));
      return false;
    }
    return serializeSettingsForm(form) !== settingsFormBaselines.get(form);
  }
  function resetSettingsFormBaseline(form) {
    if (!isSettingsFormTracked(form)) return;
    const snapshot = serializeSettingsForm(form);
    settingsFormBaselines.set(form, snapshot);
    if (form.id === 'customProviderForm') settingsCustomDraftBaseline = snapshot;
    syncSettingsSaveBar();
  }
  // 丢弃自定义渠道草稿基线后按当前表单重采，供外部在重建表单后恢复干净态。
  function resetSettingsCustomDraftBaseline() {
    settingsCustomDraftBaseline = null;
    const form = $('customProviderForm');
    if (form) {
      const snapshot = serializeSettingsForm(form);
      settingsFormBaselines.set(form, snapshot);
      settingsCustomDraftBaseline = snapshot;
    }
    syncSettingsSaveBar();
  }
  // 收集当前设置页所有未保存项；通道页补充 IM 模块自身的脏表单。
  function collectSettingsDirtyItems() {
    if (!isSettingsSheetOpen()) return [];
    const pane = $('settingsPane'), items = [];
    const forms = pane?.querySelectorAll?.('form') || [];
    forms.forEach(form => {
      if (form?.dataset?.imForm && typeof getImDirtyItems === 'function') return;
      if (isSettingsFormDirty(form)) items.push({ form, label: describeSettingsForm(form) });
    });
    if (pane?.dataset?.tab === 'channels' && typeof getImDirtyItems === 'function') {
      const imItems = getImDirtyItems();
      if (Array.isArray(imItems)) items.push(...imItems);
    }
    return items;
  }
  function hasSettingsDirtyChanges() {
    return collectSettingsDirtyItems().length > 0;
  }
  function renderSettingsSaveBar(tab) {
    const v2Active = typeof window !== 'undefined' && typeof window.isSettingsV2Enabled === 'function' && window.isSettingsV2Enabled();
    if (v2Active) {
      if (typeof window.shouldRenderSettingsV2SaveBar === 'function' && !window.shouldRenderSettingsV2SaveBar(tab)) return '';
    } else if (tab === 'cowork') {
      // V2 关闭时保持经典契约：协作与扩展页不渲染底部保存栏。
      return '';
    }
    return `<footer id="settingsSaveBar" class="settings-save-bar is-clean" data-dirty="false" role="region" aria-label="设置保存状态" hidden><div class="settings-save-status" aria-live="polite"><span class="settings-save-dot" aria-hidden="true"></span><span id="settingsSaveHint">已同步最新设置</span></div><div class="settings-save-actions"><button type="button" id="settingsDiscardBtn" class="soft-btn is-sm" hidden>还原修改</button><button type="button" id="settingsSaveBtn" class="solid-btn is-sm btn-mono-primary" disabled hidden>保存本页</button></div></footer>`;
  }
  // 底栏与左侧激活页签的状态同步；测试环境可能没有完整 DOM，全部走安全判空。
  function syncSettingsSaveBar() {
    const bar = $('settingsSaveBar'), dirty = collectSettingsDirtyItems(), isDirty = dirty.length > 0;
    if (bar) bar.hidden = !(isDirty || settingsSaving || Boolean(settingsInstantSavedText));
    if (bar?.classList?.toggle) {
      bar.classList.toggle('is-clean', !isDirty);
      bar.classList.toggle('is-dirty', isDirty);
    }
    if (bar?.dataset) {
      bar.dataset.dirty = String(isDirty);
      bar.dataset.savedFlash = (!isDirty && Boolean(settingsInstantSavedText)) ? 'true' : 'false';
    }
    const hint = $('settingsSaveHint');
    if (hint) {
      if (settingsSaving) hint.textContent = '正在保存更改…';
      else if (isDirty) hint.textContent = dirty.length === 1
        ? `有 1 项未保存更改 · ${dirty[0].label}`
        : `有 ${dirty.length} 项未保存更改 · ${dirty.slice(0, 2).map(x => x.label).join('、')}${dirty.length > 2 ? ' 等' : ''}`;
      else if (settingsInstantSavedText) hint.textContent = `✓ ${settingsInstantSavedText}`;
      else hint.textContent = '已同步最新设置';
    }
    const discardBtn = $('settingsDiscardBtn');
    if (discardBtn) { discardBtn.hidden = !isDirty || settingsSaving; discardBtn.textContent = '还原修改'; }
    const saveBtn = $('settingsSaveBtn');
    if (saveBtn) {
      saveBtn.hidden = !isDirty || settingsSaving;
      saveBtn.disabled = !isDirty || settingsSaving;
      saveBtn.textContent = settingsSaving ? '保存中…' : '保存本页';
    }
    const activeTab = $('settingsPane')?.dataset?.tab;
    const navButtons = $('sheetPanel')?.querySelectorAll?.('[data-settings-tab]');
    if (navButtons && typeof navButtons.forEach === 'function') navButtons.forEach(btn => {
      const active = btn?.dataset?.settingsTab === activeTab;
      if (btn?.classList?.toggle) btn.classList.toggle('has-unsaved', isDirty && active);
    });
  }
  function markSettingsSavedFlash(text = '已即时保存') {
    settingsInstantSavedText = text;
    syncSettingsSaveBar();
    if (settingsInstantSavedTimer && typeof clearTimeout === 'function') clearTimeout(settingsInstantSavedTimer);
    if (typeof setTimeout === 'function') {
      settingsInstantSavedTimer = setTimeout(() => {
        settingsInstantSavedTimer = null;
        settingsInstantSavedText = '';
        syncSettingsSaveBar();
      }, 2200);
    }
  }
  function dismissSettingsUnsavedDialog() {
    $('settingsUnsavedDialog')?.remove();
  }
  // 同页重绘后的恢复特征：优先 id，其次各类 data 标记。
  function settingsFormSelector(form) {
    if (!form) return '';
    if (form.id) return `#${form.id}`;
    const d = form.dataset || {};
    if (d.wbTranslateForm !== undefined) return '[data-wb-translate-form]';
    if (d.pushForm !== undefined) return `[data-push-form="${d.pushForm}"]`;
    if (d.customExitForm !== undefined) return '[data-custom-exit-form]';
    if (d.modelMetaForm !== undefined) return '[data-model-meta-form]';
    if (d.localGwForm !== undefined) return '[data-local-gw-form]';
    if (d.gwPluginForm !== undefined) return '[data-gw-plugin-form]';
    if (d.wbCustomForm !== undefined) return '[data-wb-custom-form]';
    if (d.ptyLoginForm !== undefined) return '[data-pty-login-form]';
    if (d.clientConfigForm !== undefined) return '[data-client-config-form]';
    if (d.gwForm !== undefined) return `[data-gw-form="${d.gwForm}"]`;
    if (d.budgetSave !== undefined) return `[data-budget-save="${d.budgetSave}"]`;
    return '';
  }
  // 逐表保存当前页脏表单；beforeLeave 用于离页前静默保存，不触发整页重绘与闪显。
  async function saveAllSettingsDirtyForms({ beforeLeave = false } = {}) {
    if (settingsSaving) return false;
    settingsSaving = true;
    syncSettingsSaveBar();
    try {
      const pane = $('settingsPane'), targets = [];
      const forms = pane?.querySelectorAll?.('form') || [];
      forms.forEach(form => {
        if (form?.dataset?.imForm && typeof getImDirtyItems === 'function') return;
        if (isSettingsFormDirty(form)) targets.push(form);
      });
      for (const form of targets) {
        const details = form.closest?.('details');
        if (details && !details.open) details.open = true;
        if (typeof form.checkValidity === 'function' && !form.checkValidity()) {
          form.reportValidity?.();
          const invalid = form.querySelector?.(':invalid');
          (invalid || form).focus?.();
          return false;
        }
        let ok = true;
        // 批量保存期间禁止各表单自行重绘，否则后续表单会脱离 DOM 而无法提交。
        const bulkOpts = { skipRefresh: true, skipReload: true };
        if (form.dataset?.v2EntityForm && typeof window.submitSettingsV2EntityForm === 'function') {
          // V2 列表卡片二级编辑表单统一交由 V2 实体提交入口处理。
          ok = await window.submitSettingsV2EntityForm(form, { beforeLeave });
        } else if (form.dataset?.pushForm) {
          if (typeof handlePushSettingsForm === 'function') ok = await handlePushSettingsForm(form, bulkOpts);
        } else if (['accountAddForm', 'accountEditForm', 'accountKeyForm', 'accountGatewayForm'].includes(form.id) && typeof submitAccountPanelForm === 'function') {
          ok = await submitAccountPanelForm(form, bulkOpts);
        } else if (form.hasAttribute?.('data-client-config-form') && typeof saveClientConfig === 'function') {
          ok = await saveClientConfig(form, bulkOpts);
        } else if (typeof submitSettingsKnownForm === 'function') {
          ok = await submitSettingsKnownForm(form, bulkOpts);
        }
        if (ok === false) {
          if (details && !details.open) details.open = true;
          const focusEl = form.querySelector?.(':invalid') || form.querySelector?.('input,select,textarea');
          focusEl?.focus?.();
          return false;
        }
        resetSettingsFormBaseline(form);
      }
      if (typeof getImDirtyItems === 'function' && getImDirtyItems().length && typeof saveAllDirtyImForms === 'function') {
        // 由外层统一刷新 IM 区块，避免逐表保存时重复重绘。
        const ok = await saveAllDirtyImForms({ skipRefresh: true });
        if (ok === false) return false;
      }
      if (!beforeLeave) {
        // 记录展开的折叠区、当前页签与滚屏位置，刷新列表后原样恢复，避免视口跳动。
        const pane = $('settingsPane');
        const curTab = pane?.dataset?.tab || 'general';
        const openDetails = Array.from(pane?.querySelectorAll?.('details[id]') || []).filter(box => box.open).map(box => box.id);
        const scrollTop = Number(pane?.scrollTop) || 0;
        if (pane?.dataset?.tab === 'channels') {
          if (typeof refreshPushSettingsBlock === 'function') await refreshPushSettingsBlock(true);
          if (typeof refreshImChannelsBlock === 'function') refreshImChannelsBlock();
        } else if (pane && !(pane.dataset.tab === 'auth' && $('accountPanel'))) {
          // 非通道页整体刷新当前视图，让服务端回显与列表状态一致；V2 下保持当前子页。
          openSettingsSheet(curTab, { discardDirty: true });
        }
        const nextPane = $('settingsPane');
        for (const id of openDetails) {
          const box = nextPane?.querySelector?.(`#${id}`);
          if (box) box.open = true;
        }
        if (nextPane) nextPane.scrollTop = scrollTop;
        captureSettingsBaselines($('settingsPane'), { force: true });
        markSettingsSavedFlash('本页更改已保存');
        if (typeof showToast === 'function') showToast('本页更改已保存');
      }
      return true;
    } finally {
      settingsSaving = false;
      syncSettingsSaveBar();
    }
  }
  function discardSettingsDirtyForms() {
    // V2 二级编辑弹窗同步放弃，避免仅清理主面板后残留草稿。
    try { window.discardSettingsV2SubModal?.(); } catch (_) {}
    const tab = $('settingsPane')?.dataset?.tab || 'general';
    // 还原前先判断渠道草稿是否有改动，有则回到已保存版本，避免残留未保存内容。
    const customForm = tab === 'auth' ? $('customProviderForm') : null;
    const customDirty = Boolean(customForm && typeof isSettingsFormDirty === 'function' && isSettingsFormDirty(customForm));
    if (tab === 'channels' && typeof discardImChanges === 'function') discardImChanges();
    if (tab === 'auth') {
      settingsCustomDraftBaseline = null;
      if (customDirty) {
        if (state.customDraft?.id && typeof loadCustomDraftFromId === 'function') loadCustomDraftFromId(state.customDraft.id);
        else if (typeof resetCustomDraft === 'function') resetCustomDraft();
      }
    }
    const panel = $('accountPanel'), engine = panel?.dataset?.engine;
    if (panel && engine && typeof accountPanel === 'function' && typeof engineGroup === 'function') {
      accountPanel(engine, engineGroup(engine), panel.dataset.mode);
    } else {
      openSettingsSheet(tab, { discardDirty: true });
    }
    if (typeof showToast === 'function') showToast('已还原未保存更改', 1400);
  }
  // 离开设置页前拦截：无脏项直接放行，有脏项弹层让用户保存、放弃或继续编辑。
  function guardSettingsLeave(actionWord, proceedFn) {
    if (!hasSettingsDirtyChanges()) {
      proceedFn();
      return true;
    }
    dismissSettingsUnsavedDialog();
    const panel = $('sheetPanel');
    if (!panel) {
      proceedFn();
      return true;
    }
    const dirty = collectSettingsDirtyItems();
    const names = dirty.slice(0, 3).map(x => x.label).join('、') + (dirty.length > 3 ? ' 等' : '');
    const overlay = document.createElement('div');
    overlay.id = 'settingsUnsavedDialog';
    overlay.className = 'settings-guard-overlay';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'settingsGuardTitle');
    overlay.innerHTML = `<div class="settings-guard-card"><h4 id="settingsGuardTitle">当前页面有未保存更改</h4><p class="settings-guard-desc">${escapeHtml(names)} 尚未保存，${escapeHtml(actionWord)}后更改将丢失。</p><div class="settings-guard-actions"><button type="button" id="settingsGuardSaveBtn" class="solid-btn">保存并${escapeHtml(actionWord)}</button><button type="button" id="settingsGuardDiscardBtn" class="soft-btn is-danger">放弃更改</button><button type="button" id="settingsGuardCancelBtn" class="soft-btn">继续编辑</button></div></div>`;
    panel.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
    overlay.querySelector('#settingsGuardCancelBtn')?.addEventListener('click', close);
    overlay.querySelector('#settingsGuardDiscardBtn')?.addEventListener('click', () => {
      if (typeof discardImChanges === 'function') discardImChanges();
      settingsCustomDraftBaseline = null;
      close();
      proceedFn();
    });
    const saveBtn = overlay.querySelector('#settingsGuardSaveBtn');
    saveBtn?.addEventListener('click', async () => {
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      saveBtn.textContent = '正在保存…';
      const ok = await saveAllSettingsDirtyForms({ beforeLeave: true });
      close();
      if (ok) proceedFn();
    });
    return false;
  }
  // PI-Desktop 设置骨架：主题化左轨 + 四组导航 + 可搜索的高亮行卡。
  // 保留 settings-layout / settings-nav / #settingsPane 等旧类，既有布局与测试选择器继续有效；视觉统一交给 CSS 变量与明暗主题类。
  const settingsRailGroups=[
    {title:'偏好',tabs:['general']},
    {title:'引擎与模型',tabs:['auth']},
    {title:'协作与扩展',tabs:['channels','cowork']},
    {title:'工作区与系统',tabs:['network','system']}
  ];
  function renderSettingsRail(activeTab){
    const visibleTabs=new Set(settingsVisibleTabs());
    const railGroups=settingsRailGroups.map(group=>({...group,tabs:group.tabs.filter(key=>visibleTabs.has(key))})).filter(group=>group.tabs.length);
    return `<nav class="settings-nav settings-rail" aria-label="设置分组">
      <label class="settings-rail-search"><span class="sr-only">搜索设置项</span><input type="search" class="settings-rail-search-input" data-settings-search placeholder="搜索设置项…" autocomplete="off" aria-label="搜索设置项" /></label>
      <div class="settings-rail-nav" data-mc-slider-key="settings-nav">${railGroups.map(group=>`<section class="settings-rail-group" data-settings-rail-group="${group.title}"><div class="settings-rail-group-title">${group.title}</div><div class="settings-nav-list">${group.tabs.map(key=>{const active=key===activeTab;return `<button type="button" data-settings-tab="${key}" data-settings-scroll="top" aria-pressed="${active}"><span class="side-ic">${ICONS[settingsMeta[key]?.icon||'settings']}</span><span>${settingsTabs[key]}</span></button>`;}).join('')}</div></section>`).join('')}</div>
      <div class="settings-rail-search-status" data-settings-search-status role="status" aria-live="polite"></div>
    </nav>`;
  }
  function clearSettingsSearch(root){
    if(!root)return;
    root.querySelectorAll('mark.settings-search-mark').forEach(mark=>mark.replaceWith(document.createTextNode(mark.textContent||'')));
    root.querySelectorAll('[data-setting-row-card],.option-row,.channel-card,.setting-card-head,.setting-fold > summary').forEach(row=>{row.hidden=false;delete row.dataset.settingsSearchHit;});
    root.querySelectorAll('.setting-group').forEach(group=>{group.hidden=false;});
  }
  function highlightSettingsSearchText(root,query){
    if(!query)return 0;
    const escaped=query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),regex=new RegExp(escaped,'gi'),probe=new RegExp(escaped,'i');
    let count=0;
    for(const row of root.querySelectorAll('[data-setting-search-hit="true"]')){
      const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT,{acceptNode(node){
        const parent=node.parentElement;
        if(!parent || parent.closest('mark,script,style,input,select,textarea,button'))return NodeFilter.FILTER_REJECT;
        return node.nodeValue&&probe.test(node.nodeValue)?NodeFilter.FILTER_ACCEPT:NodeFilter.FILTER_REJECT;
      }});
      const nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
      for(const node of nodes){
        const text=node.nodeValue||'';regex.lastIndex=0;
        const parts=text.split(regex);if(parts.length<2)continue;
        const fragment=document.createDocumentFragment();
        for(let i=0;i<parts.length;i++){
          const part=parts[i];if(!part)continue;
          if(i%2){count++;const mark=document.createElement('mark');mark.className='settings-search-mark';mark.textContent=part;fragment.appendChild(mark);}
          else fragment.appendChild(document.createTextNode(part));
        }
        node.replaceWith(fragment);
      }
    }
    return count;
  }
  function applySettingsSearch(root,raw){
    if(!root)return;
    clearSettingsSearch(root);
    const query=String(raw||'').trim();
    if(!query){const status=root.querySelector('[data-settings-search-status]');if(status)status.textContent='';return;}
    const needle=query.toLocaleLowerCase();
    const selectors='[data-setting-row-card],.option-row,.channel-card,.setting-card-head,.setting-fold > summary';
    const rows=[...root.querySelectorAll(selectors)].filter(row=>!row.parentElement?.closest(selectors));
    for(const row of rows){
      const matched=(row.textContent||'').toLocaleLowerCase().includes(needle);
      row.dataset.settingsSearchHit=String(matched);row.hidden=!matched;
      if(matched)row.closest('details')?.setAttribute('open','');
    }
    // 一个分组内的行卡全部命中失败时收起空壳，但保留其他独立卡片与折叠区。
    root.querySelectorAll('.setting-group').forEach(group=>{
      const cards=[...group.querySelectorAll('[data-setting-row-card]')];
      if(cards.length&&cards.every(card=>card.hidden))group.hidden=true;
    });
    const matches=rows.filter(row=>!row.hidden).length;
    highlightSettingsSearchText(root,query);
    const status=root.querySelector('[data-settings-search-status]');if(status)status.textContent=matches?`${matches} 个匹配设置项`:'没有匹配的设置项';
  }
  function enhanceSettingsPrimaryActions(root){
    if(!root)return;
    root.querySelectorAll?.('#settingsSaveBtn,#saveCustomProvBtn,button[type="submit"].solid-btn,.setting-card-actions .is-accent').forEach(button=>button.classList.add('btn-mono-primary'));
  }
  function bindSettingsShell(root){
    if(!root)return;
    const search=root.querySelector('[data-settings-search]');
    if(search)search.addEventListener('input',()=>applySettingsSearch(root,search.value));
    root.querySelectorAll?.('[data-settings-scroll="top"]').forEach(button=>button.addEventListener('click',()=>{
      // 跨页签由既有委托处理器重绘；延后一帧滚动新面板，同页签则直接平滑定位。
      requestAnimationFrame(()=>{const pane=$('settingsPane');pane?.scrollTo?.({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});});
    }));
    enhanceSettingsPrimaryActions(root);
  }

  function renderLocalServerToggle(){
    if(state.runtimeProfile!=='local')return '';
    const expanded=state.showLocalServerAdvanced===true;
    return `<div class="local-server-toggle-row" data-local-server-options>
      <div class="local-server-toggle-copy"><strong>${expanded?'高级/服务器选项已展开':'本地模式已隐藏服务器选项'}</strong><small>${expanded?'可管理出口节点、PC Bridge、管理员面板与终端登录出口；随时可收起。':'出口节点、PC Bridge、管理员面板与终端登录出口等服务器重配置默认收起，按需开启后可继续管理。'}</small></div>
      <button type="button" class="soft-btn is-sm local-server-toggle-btn" data-local-server-toggle aria-expanded="${expanded}">${expanded?'收起高级/服务器选项':'显示高级/服务器选项'}</button>
    </div>`;
  }

  // ── local 模式：局域网 / Tailscale 手机扫码接力设置卡片 ──
  let lanPairingState = { loaded: false, loading: false, busy: false, enabled: false, activeSessions: 0, ips: { lan_ips: [], tailscale_ips: [], preferred_ip: '' }, pairingUrl: '', qrPayload: '', expiresAt: 0, tokenPreview: '', error: '' };
  function lanNormalizeIps(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const list = value => Array.isArray(value) ? value.map(item => String(item || '').trim()).filter(Boolean) : [];
    return { lan_ips: list(source.lan_ips), tailscale_ips: list(source.tailscale_ips), preferred_ip: String(source.preferred_ip || '').trim() };
  }
  function applyLanPairingStatus(data, options = {}) {
    const source = data && typeof data === 'object' ? data : {};
    lanPairingState.enabled = source.enabled === true;
    lanPairingState.activeSessions = Number(source.active_sessions ?? source.active_paired_sessions ?? source.paired_sessions ?? 0) || 0;
    const ips = lanNormalizeIps(source.ips && typeof source.ips === 'object' ? source.ips : { lan_ips: source.lan_ips, tailscale_ips: source.tailscale_ips, preferred_ip: source.preferred_ip });
    if (ips.lan_ips.length || ips.tailscale_ips.length || ips.preferred_ip || source.ips) lanPairingState.ips = ips;
    const pending = source.pending_token && typeof source.pending_token === 'object' ? source.pending_token : null;
    const url = String(source.pairing_url || source.qr_payload || '').trim();
    if (url) {
      lanPairingState.pairingUrl = url;
      lanPairingState.qrPayload = String(source.qr_payload || url);
    } else if (!options.keepPairing && !lanPairingState.enabled) {
      lanPairingState.pairingUrl = '';
      lanPairingState.qrPayload = '';
    }
    const expires = Number(source.expires_at ?? pending?.expires_at ?? 0);
    if (Number.isFinite(expires) && expires > 0) lanPairingState.expiresAt = expires;
    else if (!lanPairingState.enabled) lanPairingState.expiresAt = 0;
    const preview = String(source.token_preview ?? pending?.token_preview ?? '');
    if (preview) lanPairingState.tokenPreview = preview;
    else if (!lanPairingState.enabled) lanPairingState.tokenPreview = '';
    if (!lanPairingState.enabled) lanPairingState.activeSessions = 0;
  }
  function lanPairingCardInner() {
    const st = lanPairingState;
    const enabled = st.enabled, busy = st.busy, loading = st.loading;
    const switchBtn = `<button type="button" class="setting-switch" role="switch" aria-checked="${enabled}" aria-label="允许局域网 / Tailscale 手机访问" data-lan-pairing-action="toggle" ${busy || loading ? 'disabled' : ''} style="flex:none"><span class="switch-thumb"></span></button>`;
    const ips = st.ips || { lan_ips: [], tailscale_ips: [], preferred_ip: '' };
    const preferred = ips.preferred_ip ? `<span class="subtle-tag" data-lan-preferred-ip style="max-width:100%;overflow-wrap:anywhere;white-space:normal">优先 ${escapeHtml(ips.preferred_ip)}</span>` : '';
    const lanTags = (ips.lan_ips || []).map(ip => `<span class="subtle-tag is-ok" data-lan-ip="lan" style="max-width:100%;overflow-wrap:anywhere;white-space:normal">局域网 · ${escapeHtml(ip)}</span>`).join('');
    const tailscaleTags = (ips.tailscale_ips || []).map(ip => `<span class="subtle-tag" data-lan-ip="tailscale" style="max-width:100%;overflow-wrap:anywhere;white-space:normal">Tailscale · ${escapeHtml(ip)}</span>`).join('');
    const ipBlock = `<div class="lan-pairing-ips" style="display:flex;flex-wrap:wrap;gap:6px;min-width:0;max-width:100%">${preferred}${lanTags}${tailscaleTags}${(!preferred && !lanTags && !tailscaleTags) ? '<span class="quota-note" style="margin:0;overflow-wrap:anywhere">未探测到局域网 / Tailscale IP，可在手机与电脑同网后重试。</span>' : ''}</div>`;
    const qrPayload = String(st.qrPayload || st.pairingUrl || '');
    const qrHtml = qrPayload
      ? `<div class="lan-pairing-qr" data-lan-pairing-qr style="width:min(220px,100%);max-width:100%;min-width:0;padding:10px;background:#fff;border:1px solid var(--line);border-radius:12px">${lanQrSvg(qrPayload)}</div>`
      : '<div class="quota-note" data-lan-pairing-qr-empty style="margin:0;overflow-wrap:anywhere">当前未持有明文配对令牌，点击「刷新令牌」生成新的离线二维码。</div>';
    let expiresText = '';
    if (st.expiresAt > 0) {
      try {
        const date = new Date(st.expiresAt * 1000);
        if (!Number.isNaN(date.getTime())) expiresText = '有效期至 ' + date.toLocaleTimeString('zh-CN', { hour12: false });
      } catch (_) {}
    }
    const metaParts = [];
    if (st.tokenPreview) metaParts.push('令牌预览 ' + escapeHtml(st.tokenPreview));
    if (expiresText) metaParts.push(escapeHtml(expiresText));
    metaParts.push('已配对会话 ' + st.activeSessions);
    const urlHtml = st.pairingUrl
      ? `<div class="lan-pairing-url-row" style="display:grid;gap:6px;min-width:0;max-width:100%">
          <span class="field-label" style="margin:0">一次性配对链接</span>
          <code class="lan-pairing-url mono" data-lan-pairing-url style="display:block;min-width:0;max-width:100%;white-space:normal;overflow-wrap:anywhere;word-break:break-word;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface-soft);font-size:11.5px;line-height:1.5">${escapeHtml(st.pairingUrl)}</code>
          <div style="display:flex;flex-wrap:wrap;gap:8px;min-width:0"><button type="button" class="soft-btn is-sm" data-lan-pairing-action="copy" ${busy ? 'disabled' : ''} style="white-space:nowrap">复制配对链接</button></div>
        </div>`
      : '';
    const enabledHtml = `<div class="lan-pairing-active" data-lan-pairing-active style="display:grid;gap:12px;min-width:0;max-width:100%">
      ${ipBlock}
      <div class="lan-pairing-qr-row" style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start;min-width:0;max-width:100%">
        ${qrHtml}
        <div style="display:grid;gap:10px;flex:1 1 240px;min-width:0;max-width:100%">
          ${urlHtml}
          <div class="quota-note" style="margin:0;overflow-wrap:anywhere">${metaParts.join(' · ')}</div>
          <div class="lan-pairing-actions" style="display:flex;flex-wrap:wrap;gap:8px;min-width:0">
            <button type="button" class="soft-btn is-sm" data-lan-pairing-action="refresh" ${busy ? 'disabled' : ''} style="white-space:nowrap">刷新令牌</button>
            <button type="button" class="soft-btn is-sm is-danger" data-lan-pairing-action="disable" ${busy ? 'disabled' : ''} style="white-space:nowrap">关闭并吊销临时令牌</button>
          </div>
        </div>
      </div>
    </div>`;
    const errorHtml = st.error ? `<div class="quota-note" data-lan-pairing-error role="alert" style="color:var(--danger, #c2410c);margin:0;overflow-wrap:anywhere">${escapeHtml(st.error)}</div>` : '';
    return `<div class="setting-card-head" style="min-width:0"><h4>手机扫码接力（局域网 / Tailscale）</h4></div>
      <div style="display:grid;gap:12px;min-width:0;max-width:100%">
        <div class="setting-choice is-toggle" style="display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;max-width:100%">
          <div class="setting-copy" style="min-width:0"><strong>允许局域网 / Tailscale 手机访问</strong><small style="overflow-wrap:anywhere">开启后自动识别本机局域网 IP / Tailscale IP 并生成一次性配对二维码；手机扫码即进入现有 CrewDeck PWA 审批本机 Diff 与提问卡，随时可关闭并吊销临时令牌。</small></div>
          ${switchBtn}
        </div>
        ${loading ? '<div class="quota-note" role="status" style="margin:0">正在读取局域网访问状态…</div>' : ''}
        ${errorHtml}
        ${enabled ? enabledHtml : '<div class="quota-note" style="margin:0;overflow-wrap:anywhere">当前未开启。开启后手机扫码即进入现有 CrewDeck PWA，审批本机 Diff 与提问卡。</div>'}
      </div>`;
  }
  function renderLanPairingCard() {
    if (state.runtimeProfile !== 'local') return '';
    return `<section id="lanPairingCard" class="setting-card lan-pairing-card" style="min-width:0;max-width:100%;overflow:hidden">${lanPairingCardInner()}</section>`;
  }
  function refreshLanPairingCardDom() {
    const card = $('lanPairingCard');
    if (!card) return;
    if (state.runtimeProfile !== 'local') { card.remove(); return; }
    card.innerHTML = lanPairingCardInner();
  }
  async function loadLanPairingStatus() {
    if (state.runtimeProfile !== 'local' || typeof apiFetch !== 'function' || lanPairingState.loading) return;
    lanPairingState.loading = true;
    lanPairingState.error = '';
    refreshLanPairingCardDom();
    try {
      const data = await apiFetch('/api/lan-pairing/status', { method: 'GET', silent: true });
      applyLanPairingStatus(data, { keepPairing: true });
      lanPairingState.loaded = true;
    } catch (error) {
      lanPairingState.error = '读取局域网访问状态失败：' + (error?.message || error);
    } finally {
      lanPairingState.loading = false;
      refreshLanPairingCardDom();
    }
  }
  async function copyLanPairingText(text) {
    const value = String(text || '');
    if (!value) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return true; }
    } catch (_) {}
    try {
      if (typeof document !== 'undefined' && document.createElement && document.body) {
        const area = document.createElement('textarea');
        area.value = value; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0';
        document.body.appendChild(area); area.select?.();
        const ok = document.execCommand ? document.execCommand('copy') : false;
        area.remove?.();
        return ok !== false;
      }
    } catch (_) {}
    return false;
  }
  async function handleLanPairingAction(action) {
    if (!action) return;
    if (action === 'copy') {
      const ok = await copyLanPairingText(lanPairingState.pairingUrl);
      if (typeof showToast === 'function') showToast(ok ? '已复制配对链接' : '复制失败，请手动选择链接复制');
      return;
    }
    if (lanPairingState.busy || state.runtimeProfile !== 'local') return;
    if (typeof apiFetch !== 'function') { lanPairingState.error = '接口暂不可用'; refreshLanPairingCardDom(); return; }
    lanPairingState.busy = true; lanPairingState.error = ''; refreshLanPairingCardDom();
    try {
      if (action === 'toggle' || action === 'disable') {
        if (action === 'toggle' && !lanPairingState.enabled) {
          const data = await apiFetch('/api/lan-pairing/enable', { method: 'POST', body: JSON.stringify({}) });
          applyLanPairingStatus({ ...data, enabled: true });
          if (typeof showToast === 'function') showToast('已开启局域网访问并生成一次性配对二维码');
        } else {
          const data = await apiFetch('/api/lan-pairing/disable', { method: 'POST' });
          const revokedTokens = Number(data?.revoked_tokens || 0) || 0;
          const revokedSessions = Number(data?.revoked_sessions || 0) || 0;
          applyLanPairingStatus({ ...data, enabled: false, active_sessions: 0 });
          lanPairingState.pairingUrl = ''; lanPairingState.qrPayload = ''; lanPairingState.expiresAt = 0;
          lanPairingState.tokenPreview = ''; lanPairingState.activeSessions = 0;
          if (typeof showToast === 'function') showToast(`已关闭并吊销临时令牌（令牌 ${revokedTokens} · 会话 ${revokedSessions}）`);
        }
      } else if (action === 'refresh') {
        const data = await apiFetch('/api/lan-pairing/refresh', { method: 'POST', body: JSON.stringify({}) });
        applyLanPairingStatus({ ...data, enabled: true });
        if (typeof showToast === 'function') showToast('已刷新一次性配对令牌');
      } else if (action === 'reload') {
        lanPairingState.busy = false;
        await loadLanPairingStatus();
        return;
      }
    } catch (error) {
      lanPairingState.error = '操作失败：' + (error?.message || error);
    } finally {
      lanPairingState.busy = false;
      refreshLanPairingCardDom();
    }
  }

  function openSettingsSheet(initialTab='general',opts={}){
    // 窄屏打开设置或用量弹窗前先收起侧栏抽屉及背景遮罩，避免遮挡设置面板。
    if (typeof toggleMobileSidebar === 'function' && $('sidebar')) toggleMobileSidebar(false);
    if(initialTab==='usage'){
      openUsageSheet(false, 'quotas');
      return;
    }
    // 设置 V2 分发：非强制经典模式且 V2 开关开启时，转交 V2 双栏外壳。
    if(!opts?.forceLegacy && typeof window.isSettingsV2Enabled === 'function' && window.isSettingsV2Enabled()
        && typeof window.openSettingsV2Sheet === 'function'){
      return window.openSettingsV2Sheet(initialTab, opts);
    }
    const jumpToChannels=initialTab==='custom';
    const requestedTab=jumpToChannels?'auth':Object.hasOwn(settingsTabs,initialTab)?initialTab:'general';
    const visibleTabs=settingsVisibleTabs();
    const tab=visibleTabs.includes(requestedTab)?requestedTab:(visibleTabs[0]||'general');
    const prevPane=$('settingsPane');
    const prevTab=prevPane?.dataset?.tab || '';
    const prevScrollTop=Number(prevPane?.scrollTop)||0;
    const wasSheetOpen=Boolean(!$('sheetOverlay')?.hidden);
    if(jumpToChannels && wasSheetOpen && $('independentApiSection')){
      revealIndependentApi();return;
    }
    const keepChannels=tab==='auth' && wasSheetOpen && $('independentApiSection')?.open;
    const keepScroll=prevPane?.dataset?.tab===tab?Number(prevPane.dataset.authScroll??prevScrollTop)||0:0;
    const paneChanged=Boolean(wasSheetOpen&&prevTab&&prevTab!==tab);
    const meta={...(settingsMeta[tab]||settingsMeta.general)};
    if(tab==='auth')meta.desc=gatewaySettingsVisible()
      ? '账号、API Key 与本机网关'
      : '账号与 API Key';
    // 同页重绘前先快照未保存表单的值、基线与展开状态，重绘后原样恢复。
    // 注意：弹窗已关闭后重新打开同一页签时，严禁从隐藏旧 DOM 复活先前已放弃的脏表单，故必须先确认弹窗处于打开状态。
    const samePageRedraw=Boolean(wasSheetOpen && prevPane?.dataset?.tab===tab && !opts.discardDirty && !$('accountPanel'));
    let dirtySnapshot=null;
    if(samePageRedraw&&prevPane){
      dirtySnapshot=[];
      prevPane.querySelectorAll?.('form')?.forEach?.(form=>{
        if(form?.dataset?.imForm||!isSettingsFormDirty(form))return;
        const fields=[];
        Array.from(form.elements||[]).forEach(el=>{
          if(!el.name&&!el.id)return;
          const type=String(el.type||'').toLowerCase(), isPick=type==='checkbox'||type==='radio';
          fields.push([isPick?(el.checked?'1':'0'):String(el.value??''),isPick]);
        });
        dirtySnapshot.push({selector:settingsFormSelector(form),baseline:settingsFormBaselines.get(form),fields,clearUrl:form.dataset?.clearUrl==='1'?'1':'0'});
      });
      dirtySnapshot.openDetails=Array.from(prevPane.querySelectorAll?.('details[id]')||[]).filter(box=>box.open).map(box=>box.id);
    }
    if(opts.discardDirty||prevPane?.dataset?.tab!==tab)settingsCustomDraftBaseline=null;
    closeModelMenu();
    openSheet('设置',`<div class="settings-layout settings-layout-shell">${renderSettingsRail(tab)}<section id="settingsPane" class="settings-main-col" data-tab="${tab}"><header class="settings-pane-head"><h3>${settingsTabs[tab]}</h3><p>${meta.desc}</p></header><div class="settings-pane-body">${settingsContent(tab)}${renderLocalServerToggle()}</div>${renderSettingsSaveBar(tab)}</section></div>`,true);
    $('sheetPanel').classList.toggle('is-settings',true);
    // 原版 V1 渲染后显式移除 V2 外壳类，避免切回经典时残留双栏样式。
    $('sheetPanel')?.classList?.remove('is-settings-v2');
    bindSettingsShell($('sheetPanel'));
    const nextPane=$('settingsPane');
    observeSettingsAuthError(nextPane);
    if(nextPane&&keepScroll)nextPane.scrollTop=keepScroll;
    // 重绘完成后重建基线，再恢复同页脏表单的草稿与展开状态。
    captureSettingsBaselines($('settingsPane'));
    if(dirtySnapshot){
      for(const snap of dirtySnapshot){
        const form=nextPane?.querySelector?.(snap.selector);
        if(!form)continue;
        if(snap.clearUrl==='1')form.dataset.clearUrl='1';else delete form.dataset.clearUrl;
        let index=0;
        Array.from(form.elements||[]).forEach(el=>{
          if(!el.name&&!el.id)return;
          const row=snap.fields[index++];
          if(!row)return;
          if(row[1])el.checked=row[0]==='1';else el.value=row[0];
        });
        settingsFormBaselines.set(form,snap.baseline);
      }
      for(const id of dirtySnapshot.openDetails||[]){
        const box=nextPane?.querySelector?.(`#${id}`);
        if(box)box.open=true;
      }
    }
    syncSettingsSaveBar();
    // 仅设置页内部跨分组时播放柔焦切页；同页重绘保持原有滚动与草稿恢复。
    if(paneChanged){
      const paneEl=nextPane?.querySelector?.('.settings-pane-body');
      window.TailMotion?.onSheetStateChange?.(true,{wasClosed:false,paneEl});
      window.TailMotion?.syncSliders?.(true);
    }else{
      window.TailMotion?.syncSliders?.(true);
    }
    if(jumpToChannels||keepChannels)revealIndependentApi(jumpToChannels);
    // 弹窗首帧不等待网络；配置返回后仅替换推送区块。
    if(tab==='channels'){
      if(typeof startImStatusPolling==='function')startImStatusPolling();
      void refreshPushSettingsBlock(false);
      if(typeof loadImChannelsData==='function')void loadImChannelsData(false);
    }else{
      if(typeof stopImStatusPolling==='function')stopImStatusPolling();
      if(typeof stopImQrPolling==='function')stopImQrPolling();
    }
    if(tab==='system'&&typeof loadClientAppsData==='function')void loadClientAppsData(false);
    if(tab==='general'&&state.runtimeProfile==='local')void loadLanPairingStatus();
  }
  function revealIndependentApi(scroll=true){
    // V2 模式下独立 API 渠道位于 model_api 子页，直接切页而不依赖经典折叠区。
    if(typeof window!=='undefined' && typeof window.isSettingsV2Enabled==='function' && window.isSettingsV2Enabled()
        && typeof window.openSettingsV2Sheet==='function'){
      window.openSettingsV2Sheet('model_api',{discardDirty:true,pushDetail:true});
      return;
    }
    const region=$('independentApiSection');
    if(!region)return;
    region.open=true;
    if(showLocalGatewaysEnabled())void loadGatewayDiscover();
    if(scroll){
      if(typeof scrollChildIntoContainer==='function')scrollChildIntoContainer(null,region,{block:'start'});
      else region.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'start'});
    }
  }
  function refreshCustomPane(){
    if($('sheetOverlay')?.hidden||$('settingsPane')?.dataset.tab!=='auth'||!$('independentApiSection'))return;
    redrawGatewaySaved();
    redrawGatewayDiscover();
    // 同步刷新顶栏统计与「+ 新增 API 渠道」按钮
    const bar=$('channelPaneBar');
    if(bar&&typeof renderChannelPaneBar==='function')bar.outerHTML=renderChannelPaneBar();
    // 表单重绘前记录所有 details 的展开状态（包括 #remoteQuotaDetails），避免查余额后自动折叠。
    const slot=$('customProviderSlot');
    const detailsOpen=new Map();
    if(slot)[...slot.querySelectorAll('details')].forEach((el,index)=>detailsOpen.set(el.id||`details:${index}`,el.open));
    if(slot)slot.innerHTML=typeof renderCustomProviderSlot==='function'?renderCustomProviderSlot():renderCustomProviderForm();
    if(slot)[...slot.querySelectorAll('details')].forEach((el,index)=>{
      const key=el.id||`details:${index}`;
      if(detailsOpen.has(key))el.open=detailsOpen.get(key);
    });
    enhanceSettingsPrimaryActions($('settingsPane'));
    // 局部重绘后同步基线与底栏，避免按钮状态停留在旧快照。
    captureSettingsBaselines($('settingsPane'));
    syncSettingsSaveBar();
  }
  function openAuthSheet(){openSettingsSheet('auth');}
  function openCustomManagerSheet(){openSettingsSheet('custom');}
  function openExitSheet(forPty=false,opts=null){openSheet(forPty?'切换终端默认出口（对新建终端连接生效）':'选择 AI 出口路由',exitContent(forPty),false,opts);}
  function openPcControlSheet(wantUnlockB=false){openSettingsSheet('network');if(wantUnlockB)$('pcPinInp')?.focus();}

  function overviewProgress(message){
    const tools=message?.tool_events||[], {plan}=splitTraceTools(tools), closed=plan.filter(item=>item.status==='done'||item.status==='skipped').length;
    let html='';
    if(plan.length){
      const status=String(message?.status||''), streaming=status==='streaming';
      const outcome=effectiveTurnOutcome(message);
      const interrupted=outcome.isInterrupted||outcome.isFailed;
      const percent=Math.round(100*closed/plan.length);
      html=`<strong>任务进度 ${closed}/${plan.length}</strong><p>◉ ${interrupted?'已中断':closed===plan.length?'已完成':'进行中'} <b>${percent}%</b></p><span class="drawer-bar"><i style="width:${percent}%"></i></span><ul>${plan.slice(0,5).map(item=>`<li>${({done:'✓',in_progress:'◉',pending:'○',failed:'×',skipped:'–'})[item.status]} ${escapeHtml(item.label)}</li>`).join('')}${plan.length>5?'<li>…</li>':''}</ul>`;
    }else{
      const ctx=computeActiveContextStats();
      const pct=Math.min(100,Math.max(0,Math.round(ctx.pct||0)));
      html=`<strong>上下文 · ${fmtTokens(ctx.activeUsed)} Token</strong><p>${ctx.pct==null?'窗口未知':`已用窗口 ${Math.round(ctx.pct)}%`}</p><span class="drawer-bar"><i style="width:${pct}%"></i></span>`;
    }
    const seconds=Math.max(0,Math.floor((message?.duration_ms || (message?.status==='streaming'&&message.created_at?Date.now()-message.created_at*1000:0))/1000));
    const clockText=`${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;
    return html+`<div class="progress-foot"><button type="button" data-drawer-tool="context">工具调用 ${tools.length} ›</button>用时 <span data-overview-clock class="mono">${clockText}</span></div>`;
  }
  function overviewQuotaRows(cache){
    const rows=[];
    for(const quota of cache?.quotas||[]){
      if(quota.logged_in!==true)continue;
      const groups=new Map();
      const engineTitle=settingsUiEngineDisplayLabel(quota.engine, shortTabTitle(quota.engine));
      for(const win of quota.windows||[]){
        const label=String(win.label||''), kind=String(win.window||'');
        const family=settingsUiQuotaFamilyMode(quota.engine)==='agy_split'?(/gemini/i.test(label)?'Gemini':/claude|gpt/i.test(label)?'Claude/GPT':'Antigravity'):label.includes(' · ')?engineTitle+' '+label.split(' · ')[0]:engineTitle;
        if(!groups.has(family))groups.set(family,[]);
        const winLbl=kind==='5h'||/5\s*(小时|h)/i.test(label)?'5h':kind==='week'||/周|7\s*(天|d)|week/i.test(label)?'周':label.replace(/^.* · /,'');
        groups.get(family).push({label:winLbl,used:win.used_pct});
      }
      if(settingsUiWorkbuddyFamily(quota.engine)&&isWorkbuddyIntlFree(quota.engine,quota)){
        const nums=freeQuotaNumbers(quota);
        const known=isWorkbuddyFreeQuotaKnown(quota);
        groups.clear();
        const title=settingsUiWorkbuddyIntl(quota.engine)?settingsUiEngineDisplayLabel('workbuddy_intl', 'WorkBuddy 国际'):'WorkBuddy';
        if(known){groups.set(title,[{label:'周期额度',used:nums.pct}]);}
        else{groups.set(title,[{label:'限额未知 / 待刷新',used:null}]);}
      }else if(settingsUiWorkbuddyFamily(quota.engine)&&quota.credits_total!=null){
        groups.clear();
        const title=settingsUiEngineDisplayLabel(quota.engine, shortTabTitle(quota.engine));
        const nearestMs=typeof nearestCreditExpiryMs==='function'?nearestCreditExpiryMs(quota):null;
        const expiryTxt=nearestMs!=null&&typeof fmtShortCreditExpiry==='function'?` · ${fmtShortCreditExpiry(nearestMs)}到期`:'';
        groups.set(title,[{label:`${quota.credits_total} 积分${expiryTxt}`,used:quota.credits_used_pct}]);
      }
      for(const [family,windows] of groups){
        const displayFamily=quota.engine==='droid'?family.replace(/^Factory (Droid (?:Standard|Core))$/,'$1'):family;
        for(let index=0;index<windows.length;index+=2){
          rows.push(`<button type="button" class="quota-mini" data-drawer-tool="usage"><strong title="${escapeHtml(family)}">${escapeHtml(displayFamily)}</strong>${windows.slice(index,index+2).map(win=>{
            const used=win.used==null?null:Math.min(100,Math.max(0,Number(win.used)||0));
            const rem=used===null?null:Math.round(100-used);
            const cls=used===null?'':used>=85?'hot':used>=60?'warm':'';
            const trackWidth=rem===null?'0':`${rem}%`;
            return `<span class="quota-mini-pill ${cls}"><span class="quota-mini-top"><em>${escapeHtml(win.label)}</em><b class="mono">${rem===null?'':rem+'%'}</b></span><i class="quota-mini-bar"><i style="width:${trackWidth}"></i></i></span>`;
          }).join('')}</button>`);
        }
      }
    }
    for(const provider of cache?.custom_providers || []){
      if(!provider.budget)continue;
      const b=provider.budget;
      rows.push(`<button type="button" class="quota-mini" data-drawer-tool="usage"><strong title="API 渠道费用与限额">${escapeHtml(provider.name)}</strong><span class="quota-mini-pill ${b.exhausted?'hot':''}"><span class="quota-mini-top"><em>${b.exhausted?'限额已达':'今日费用'}</em><b class="mono">${budgetMoney(b.today_cost_usd)}</b></span></span></button>`);
    }
    return rows;
  }
  let overviewBound=false,overviewBusy=false,overviewError='',lastQuotaCacheRef=Symbol(),lastQuotaBusy=null,lastQuotaErr=null;
  // 秒级计时器仅原位更新时间文本，不重建概览抽屉的任务与额度区。
  function tickOverviewClock(){
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    if(!overviewBound || !state.uiPrefs.drawer_open)return;
    const clock=$('drawerProgress')?.querySelector?.('[data-overview-clock]');
    if(!clock)return;
    const msg=state.messages.findLast(message=>message.role==='assistant');
    if(!msg || msg.status!=='streaming' || !msg.created_at)return;
    const seconds=Math.max(0,Math.floor((Date.now()-msg.created_at*1000)/1000));
    clock.textContent=`${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;
  }
  function refreshOverview(){
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    if(!overviewBound)return;
    const open=state.uiPrefs.drawer_open,pinned=state.uiPrefs.drawer_pinned,button=$('toggleDrawerBtn');
    const tasks=state.threads.filter(thread=>thread.running||thread.queued_count>0||thread.unread_done>0);
    button.classList.toggle('has-activity',Number($('drawerDiff').textContent)>0||tasks.some(thread=>thread.running)||(state.dotsSummary?.running||0)>0);button.setAttribute('aria-expanded',String(open));
    $('overviewDrawer').hidden=!open;$('drawerShade').hidden=!open;$('appShell').classList.toggle('drawer-pinned',open&&pinned);$('drawerPin').setAttribute('aria-pressed',String(pinned));$('drawerPin').title=pinned?'取消钉住':'钉住概览';
    if(!open){stopDrawerHostMetricsTimer();stopDrawerSubagentTimer();return;}
    const fill=(id,html)=>{const node=$(id);if(node._overviewHtml!==html){node.innerHTML=html;node._overviewHtml=html;}};
    // 活跃云端会话列表之后，按需附带常驻主动任务 (Dots) 快捷入口
    const dotsEntry=((state.dotsSummary?.enabled||0)>0||state.dotsEnabled)?`<button type="button" class="overview-task is-dots-entry" data-drawer-tool="dots">◷ <span>常驻主动任务 (Dots)</span><small>${Number(state.dotsSummary?.enabled || 0)} 项启用</small></button>`:'';
    const taskRows=tasks.slice(0,5).map(thread=>`<button class="overview-task" data-overview-thread="${escapeHtml(thread.id)}">${rowState(thread)||'◷'} <span>${escapeHtml(thread.title||'未命名会话')}</span><small>${escapeHtml(shortTabTitle(thread.preferred_engine||thread.engine||''))}</small></button>`).join('')+dotsEntry;
    $('taskCount').textContent=tasks.length;fill('drawerTasks',taskRows||'暂无后台任务');
    const progressMessage=state.messages.findLast(message=>message.role==='assistant');
    const progressHtml=overviewProgress(progressMessage);
    fill('drawerProgress',progressHtml);
    // 空画布且无活跃会话时隐藏「当前任务进度」空标题所在区块；一旦出现任务进度或真实上下文占用即恢复显示。
    const progressSection=$('drawerProgress')?.closest?.('section')||$('drawerProgress')?.parentElement;
    if(progressSection){
      const hasPlan=progressHtml.includes('任务进度');
      const ctxStats=hasPlan?null:computeActiveContextStats();
      const hasContext=Boolean(ctxStats)&&(Number(ctxStats.activeUsed)>0||(ctxStats.pct!=null&&Math.round(ctxStats.pct)>0));
      progressSection.hidden=!(hasPlan||hasContext);
    }
    if(state.usageCache!==lastQuotaCacheRef || overviewBusy!==lastQuotaBusy || overviewError!==lastQuotaErr){
      lastQuotaCacheRef=state.usageCache;lastQuotaBusy=overviewBusy;lastQuotaErr=overviewError;
      const rows=overviewQuotaRows(state.usageCache);$('quotaCount').textContent=rows.length;$('drawerRefresh').disabled=overviewBusy;
      fill('drawerQuotas',rows.join('')||overviewError||(overviewBusy?'正在读取额度…':'暂无已登录服务的额度窗口'));
    }
    // 概览抽屉扩展：宿主机负载条与子代理谱系树（各自内置节流缓存与可见性守卫）
    ensureDrawerHostMetricsFlow();
    void refreshDrawerSubagentTree();
    scheduleDrawerSubagentTick();
  }

  /* ==================== 概览抽屉扩展：宿主机负载条与子代理谱系树 ==================== */

  const HOST_METRICS_TTL_MS = 15000, SUBAGENT_TREE_TTL_MS = 8000;
  let drawerHostMetricsCache = null, drawerHostMetricsAt = 0, drawerHostMetricsInFlight = null, drawerHostMetricsTimer = null;
  let drawerSaTreeCache = null, drawerSaTreeAt = 0, drawerSaTreeInFlight = null, drawerSaTreeTimer = null;

  // 概览抽屉扩展样式：一次性注入，纯 CSS 变量配色，不使用毛玻璃滤镜
  function ensureDrawerExtrasStyle() {
    if (document.getElementById('tailaiDrawerExtrasStyle')) return;
    const style = document.createElement('style');
    style.id = 'tailaiDrawerExtrasStyle';
    style.textContent = [
      '#drawerHostMetrics h3,#drawerSubagentTree h3{display:flex;align-items:center;gap:8px;margin:0 0 6px;font-size:13px;color:var(--ink-2,#475467)}',
      '#drawerHostMetrics h3 small,#drawerSubagentTree h3 small{font-weight:400;color:var(--ink-3,#667085)}',
      '.drawer-host-refresh{margin-left:auto;font-size:12px;padding:2px 8px;color:var(--ink-2,#475467);border-radius:8px}',
      '.drawer-host-line{font-size:12px;color:var(--ink-2,#475467)}',
      '.drawer-host-warnline{margin-top:4px;font-size:12px;color:var(--warn,#d48216)}',
      '#drawerHostMetrics.is-warn h3,#drawerHostMetrics.is-warn .drawer-host-line{color:var(--warn,#d48216)}',
      '#drawerHostMetrics.is-critical h3,#drawerHostMetrics.is-critical .drawer-host-line{color:var(--err,#d94862)}',
      '.sa-tree-row{display:flex;align-items:center;gap:6px;width:100%;font-size:12px;line-height:1.6;text-align:left}',
      '.sa-tree-row .sa-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink,#141824)}',
      '.sa-tree-row .sa-dur,.sa-tree-row .sa-acct{flex:none;font-size:11px;color:var(--ink-3,#667085)}',
      '.sa-tree-row .sa-pending{flex:none;font-size:10px;padding:1px 6px;border-radius:999px;color:#fff;background:var(--warn,#d48216)}',
      '.sa-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--ink-3,#667085)}',
      '.sa-dot.st-running{background:var(--accent,#4f7df3)}',
      '.sa-dot.st-done{background:var(--ok,#13966b)}',
      '.sa-dot.st-error{background:var(--err,#d94862)}',
      // 宿主机负载三行微进度条基础样式：主精致样式由 app.css 统一增强
      '.host-metric-list{display:flex;flex-direction:column;gap:9px}',
      '.host-metric-row{display:flex;flex-direction:column;gap:3px}',
      '.host-metric-top{display:flex;justify-content:space-between;align-items:baseline;font-size:12px;line-height:1.4}',
      '.host-metric-lbl{color:var(--ink-2,#475467)}',
      '.host-metric-val{color:var(--ink,#141824);font-variant-numeric:tabular-nums}',
      '.host-metric-bar{display:block;height:4px;border-radius:999px;background:var(--line,#e4e7ee);overflow:hidden}',
      '.host-metric-bar>i{display:block;height:100%;border-radius:999px;background:var(--accent,#4f7df3)}',
      '.host-metric-row.is-warn .host-metric-bar>i{background:var(--warn,#d48216)}',
      '.host-metric-row.is-critical .host-metric-bar>i{background:var(--err,#d94862)}',
      '.host-metric-row.is-warn .host-metric-val{color:var(--warn,#d48216)}',
      '.host-metric-row.is-critical .host-metric-val{color:var(--err,#d94862)}',
      '.host-metric-empty{font-size:12px;color:var(--ink-3,#667085)}'
    ].join('\n');
    document.head.appendChild(style);
  }

  // 从原始指标提炼三行微进度条数据：CPU 负载比、内存占用、磁盘用量；缺失项不产出行。
  // 右侧数值直接写全（如 CPU `0.18/4 · 5%`、内存 `28% · 余 16.2 GiB`、磁盘 `余 47.1 GiB`），
  // 使进度条下方无需再重复渲染整行摘要纯文本。
  function hostMetricRows(metrics) {
    const m = metrics && typeof metrics === 'object' ? metrics : {};
    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const clamp = v => Math.min(100, Math.max(0, Math.round(v)));
    const load1 = num(m.load_1m), cores = num(m.cpu_count);
    const ratio = load1 != null && cores > 0 ? load1 / cores : num(m.load_ratio);
    const memPct = num(m.mem_used_pct);
    const memAvailMb = num(m.mem_avail_mb);
    const memAvailGb = memAvailMb != null ? memAvailMb / 1024 : null;
    const diskFree = num(m.disk_free_gb), diskTotal = num(m.disk_total_gb);
    const diskUsed = num(m.disk_used_pct) != null ? num(m.disk_used_pct)
      : (diskFree != null && diskTotal > 0 ? clamp(100 - diskFree / diskTotal * 100) : null);
    const rows = [];
    if (ratio != null) rows.push({ label: 'CPU 负载', value: load1 != null && cores > 0 ? load1.toFixed(2) + '/' + cores + ' · ' + Math.round(ratio * 100) + '%' : Math.round(ratio * 100) + '%', pct: clamp(ratio * 100) });
    if (memPct != null) rows.push({ label: '内存', value: Math.round(memPct) + '%' + (memAvailGb != null ? ' · 余 ' + memAvailGb.toFixed(1) + ' GiB' : ''), pct: clamp(memPct) });
    if (diskFree != null || diskUsed != null) rows.push({ label: '磁盘', value: diskFree != null ? '余 ' + diskFree.toFixed(1) + ' GiB' : Math.round(diskUsed) + '%', pct: diskUsed == null ? 0 : clamp(diskUsed) });
    return rows;
  }

  // 宿主机指标纯格式化：返回 { level, summary, warning }，供渲染与单测复用
  function formatHostMetricsSummary(metrics) {
    const m = metrics && typeof metrics === 'object' ? metrics : {};
    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const load1 = num(m.load_1m), cores = num(m.cpu_count);
    const ratio = load1 != null && cores > 0 ? load1 / cores : num(m.load_ratio);
    const memPct = num(m.mem_used_pct);
    const memAvailMb = num(m.mem_avail_mb);
    const memAvailGb = memAvailMb != null ? memAvailMb / 1024 : null;
    const diskFree = num(m.disk_free_gb);
    const status = String(m.status || '').toLowerCase();
    const level = status === 'warn' || status === 'critical' ? status : 'ok';
    const parts = [];
    if (load1 != null) parts.push('CPU ' + load1.toFixed(2) + (cores > 0 ? '/' + cores : '') + (ratio != null ? '（' + Math.round(ratio * 100) + '%）' : ''));
    if (memPct != null) parts.push('内存 ' + Math.round(memPct) + '%' + (memAvailGb != null ? '（余 ' + memAvailGb.toFixed(1) + ' GiB）' : ''));
    if (diskFree != null) parts.push('磁盘余 ' + diskFree.toFixed(1) + ' GiB');
    const warnings = Array.isArray(m.warnings) ? m.warnings.filter(Boolean) : [];
    return { level, summary: parts.join(' · ') || '指标暂缺', warning: level === 'ok' ? '' : String(warnings[0] || '') };
  }

  // 子代理谱系树纯渲染：主→子→孙递归缩进的紧凑行；stats.total 为 0 时返回空串（调用方据此隐藏区块）
  function renderSubagentTreeHtml(tree) {
    const data = tree && typeof tree === 'object' ? tree : {};
    const stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
    if (!(Number(stats.total) > 0)) return '';
    const pending = new Set((Array.isArray(data.pending_questions) ? data.pending_questions : [])
      .map(q => String((q && typeof q === 'object') ? (q.source_run_id || q.run_id || '') : '')).filter(Boolean));
    const roots = Array.isArray(data.roots) ? data.roots.filter(Boolean) : [];
    const fmtDuration = ms => {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return '';
      const s = n / 1000;
      return s < 60 ? (s < 10 ? s.toFixed(1) : String(Math.round(s))) + 's' : Math.floor(s / 60) + '分' + String(Math.round(s % 60)).padStart(2, '0') + '秒';
    };
    const dotClass = s => ({ running: 'st-running', done: 'st-done', error: 'st-error', cancelled: 'st-cancelled' }[String(s || '')] || '');
    const row = (node, depth) => {
      if (!node || typeof node !== 'object') return '';
      const kids = Array.isArray(node.children) ? node.children.filter(Boolean) : [];
      const task = String(node.task_preview || '').trim();
      const role = String(node.harness_name || '').trim();
      const title = task || role || String(node.model || '').trim() || String(node.id || '未命名');
      const dur = fmtDuration(node.duration_ms) || (String(node.status) === 'running' ? '运行中' : '');
      const acct = String(node.account_label || node.account_id || '').trim().slice(0, 12);
      return '<button type="button" class="sa-tree-row" data-sa-open="' + escapeHtml(String(node.id || '')) + '" style="padding-left:' + (8 + depth * 14) + 'px">' +
        '<i class="sa-dot ' + dotClass(node.status) + '"></i>' +
        '<span class="sa-title" title="' + escapeHtml(task || title) + '">' + escapeHtml(title) + '</span>' +
        (dur ? '<span class="sa-dur">' + escapeHtml(dur) + '</span>' : '') +
        (acct ? '<span class="sa-acct">' + escapeHtml(acct) + '</span>' : '') +
        (pending.has(String(node.id || '')) ? '<span class="sa-pending">待回答</span>' : '') +
        '</button>' + kids.map(k => row(k, depth + 1)).join('');
    };
    return roots.map(n => row(n, 0)).join('');
  }

  // 幂等创建抽屉底部的宿主机负载区块（强制刷新按钮只绑定一次）
  function ensureDrawerHostMetricsSection() {
    let sec = document.getElementById('drawerHostMetrics');
    if (sec) return sec;
    const drawer = document.getElementById('overviewDrawer');
    if (!drawer) return null;
    ensureDrawerExtrasStyle();
    sec = document.createElement('section');
    sec.id = 'drawerHostMetrics';
    sec.hidden = true;
    sec.innerHTML = '<h3>宿主机负载 <button type="button" class="drawer-host-refresh" title="强制刷新宿主机指标" aria-label="强制刷新宿主机指标">↻</button></h3><div class="drawer-host-body"></div>';
    drawer.appendChild(sec);
    const refreshBtn = sec.querySelector('.drawer-host-refresh');
    if (refreshBtn) refreshBtn.onclick = () => { void refreshDrawerHostMetrics(true); };
    return sec;
  }

  // 幂等渲染宿主机负载区块：三行微进度条指标卡 + warn/critical 高亮并附首条 warnings 摘要
  function renderDrawerHostMetrics(metrics) {
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    const sec = ensureDrawerHostMetricsSection();
    if (!sec) return;
    const body = sec.querySelector('.drawer-host-body');
    if (!body) return;
    const info = formatHostMetricsSummary(metrics);
    sec.hidden = false;
    sec.classList.toggle('is-warn', info.level === 'warn');
    sec.classList.toggle('is-critical', info.level === 'critical');
    const rows = hostMetricRows(metrics);
    // 三行进度条右侧数值已写全（aria-label 保留完整摘要供无障碍阅读），
    // 不再在列表下方重复渲染 .drawer-host-line 摘要纯文本，避免重复与「磁/盘」断字换行
    const html = rows.length
      ? `<div class="host-metric-list" title="${escapeHtml(info.summary)}" aria-label="${escapeHtml(info.summary)}">` + rows.map(row => {
          const stateCls = row.pct >= 85 ? ' is-critical' : row.pct >= 70 ? ' is-warn' : '';
          return `<div class="host-metric-row${stateCls}"><span class="host-metric-top"><span class="host-metric-lbl">${escapeHtml(row.label)}</span><span class="host-metric-val mono">${escapeHtml(row.value)}</span></span><span class="host-metric-bar"><i style="width:${row.pct}%"></i></span></div>`;
        }).join('') + `</div>`
      : `<div class="host-metric-empty">暂未采集到负载指标</div>`;
    const fullHtml = html + (info.warning ? '<div class="drawer-host-warnline">⚠ ' + escapeHtml(info.warning) + '</div>' : '');
    if (body._hostHtml !== fullHtml) { body.innerHTML = fullHtml; body._hostHtml = fullHtml; }
  }

  // 拉取宿主机指标：15 秒前端节流缓存 + 在途去重；仅抽屉打开且页面可见时触发
  async function refreshDrawerHostMetrics(force = false) {
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    if (!overviewBound || !state.uiPrefs.drawer_open || document.visibilityState === 'hidden') return;
    if (!force && drawerHostMetricsCache && Date.now() - drawerHostMetricsAt < HOST_METRICS_TTL_MS) { renderDrawerHostMetrics(drawerHostMetricsCache); return; }
    if (drawerHostMetricsInFlight) return;
    drawerHostMetricsInFlight = (async () => {
      try {
        const d = await apiFetch('/api/host-metrics' + (force ? '?force=1' : ''));
        if (d && d.metrics && typeof d.metrics === 'object') {
          drawerHostMetricsCache = d.metrics;
          drawerHostMetricsAt = Date.now();
          renderDrawerHostMetrics(d.metrics);
        }
      } catch (e) { /* 失败静默：保留旧缓存，不打扰用户 */ }
      finally { drawerHostMetricsInFlight = null; }
    })();
    await drawerHostMetricsInFlight;
  }

  // 抽屉打开时自续 15 秒巡检；切后台或关抽屉后链条终止，零轮询
  function scheduleDrawerHostMetricsTick() {
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    if (drawerHostMetricsTimer) clearTimeout(drawerHostMetricsTimer);
    drawerHostMetricsTimer = null;
    if (!overviewBound || !state.uiPrefs.drawer_open || document.visibilityState === 'hidden') return;
    drawerHostMetricsTimer = setTimeout(() => {
      drawerHostMetricsTimer = null;
      void refreshDrawerHostMetrics(false);
      scheduleDrawerHostMetricsTick();
    }, HOST_METRICS_TTL_MS);
  }

  function stopDrawerHostMetricsTimer() {
    if (drawerHostMetricsTimer) { clearTimeout(drawerHostMetricsTimer); drawerHostMetricsTimer = null; }
  }

  function ensureDrawerHostMetricsFlow() {
    void refreshDrawerHostMetrics(false);
    scheduleDrawerHostMetricsTick();
  }

  // 云端会话判定：存在当前线程且不在 PC 本机会话中，返回线程 id 或空串
  function drawerCloudThreadId() {
    const pcSession = !!(state.currentPcSessionId || state.activePcSessionId);
    const tid = typeof currentThreadId === 'function' ? currentThreadId() : (state.currentThreadId || state.activeThreadId || '');
    return !pcSession && tid ? String(tid) : '';
  }

  // 幂等创建「当前任务进度」与「当前额度」之间的子代理谱系区块（行点击委托只绑一次）
  function ensureDrawerSubagentSection() {
    let sec = document.getElementById('drawerSubagentTree');
    if (sec) return sec;
    const drawer = document.getElementById('overviewDrawer');
    if (!drawer) return null;
    ensureDrawerExtrasStyle();
    sec = document.createElement('section');
    sec.id = 'drawerSubagentTree';
    sec.hidden = true;
    sec.innerHTML = '<h3><span class="drawer-sa-title">子代理谱系</span></h3><div class="drawer-sa-body"></div>';
    const quotaSec = document.getElementById('drawerQuotas');
    const progressSec = document.getElementById('drawerProgress');
    const quotaSection = quotaSec ? quotaSec.closest('section') : null;
    const progressSection = progressSec ? progressSec.closest('section') : null;
    if (quotaSection && quotaSection.parentElement) quotaSection.parentElement.insertBefore(sec, quotaSection);
    else if (progressSection && progressSection.parentElement) progressSection.parentElement.insertBefore(sec, progressSection.nextSibling);
    else drawer.appendChild(sec);
    sec.addEventListener('click', ev => {
      const row = ev.target && ev.target.closest ? ev.target.closest('[data-sa-open]') : null;
      if (row && typeof openSubagent === 'function') openSubagent(row.dataset.saOpen);
    });
    return sec;
  }

  // 渲染子代理谱系区块：无数据或 total 为 0 时直接隐藏，不留空框
  function renderDrawerSubagentTree(tree) {
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    const sec = ensureDrawerSubagentSection();
    if (!sec) return;
    const body = sec.querySelector('.drawer-sa-body');
    if (!body) return;
    const stats = tree && tree.stats && typeof tree.stats === 'object' ? tree.stats : {};
    if (!(Number(stats.total) > 0)) {
      sec.hidden = true;
      if (body._saHtml !== '') { body.innerHTML = ''; body._saHtml = ''; }
      return;
    }
    sec.hidden = false;
    const title = sec.querySelector('.drawer-sa-title');
    const titleText = '子代理谱系（总计 ' + (Number(stats.total) || 0) + ' · 运行中 ' + (Number(stats.running) || 0) + '）';
    if (title && title.textContent !== titleText) title.textContent = titleText;
    const html = renderSubagentTreeHtml(tree);
    if (body._saHtml !== html) { body.innerHTML = html; body._saHtml = html; }
  }

  // 拉取子代理谱系：8 秒节流 + 在途去重；仅云端会话且抽屉打开时触发，非云端一律隐藏
  async function refreshDrawerSubagentTree() {
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    if (!overviewBound || !state.uiPrefs.drawer_open || document.visibilityState === 'hidden') return;
    const tid = drawerCloudThreadId();
    if (!tid) { renderDrawerSubagentTree(null); return; }
    if (drawerSaTreeCache && drawerSaTreeCache._tid === tid && Date.now() - drawerSaTreeAt < SUBAGENT_TREE_TTL_MS) { renderDrawerSubagentTree(drawerSaTreeCache._data); return; }
    if (drawerSaTreeInFlight) return;
    drawerSaTreeInFlight = (async () => {
      try {
        const d = await apiFetch('/api/threads/' + encodeURIComponent(tid) + '/subagents/tree');
        if (d && typeof d === 'object') {
          drawerSaTreeCache = { _tid: tid, _data: d };
          drawerSaTreeAt = Date.now();
          renderDrawerSubagentTree(d);
        }
      } catch (e) { /* 失败静默：保留空态，不打扰用户 */ }
      finally { drawerSaTreeInFlight = null; }
    })();
    await drawerSaTreeInFlight;
  }

  // 抽屉打开时自续 8 秒巡检；切后台或关抽屉后链条终止，零轮询
  function scheduleDrawerSubagentTick() {
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    if (drawerSaTreeTimer) clearTimeout(drawerSaTreeTimer);
    drawerSaTreeTimer = null;
    if (!overviewBound || !state.uiPrefs.drawer_open || document.visibilityState === 'hidden') return;
    drawerSaTreeTimer = setTimeout(() => {
      drawerSaTreeTimer = null;
      void refreshDrawerSubagentTree();
      scheduleDrawerSubagentTick();
    }, SUBAGENT_TREE_TTL_MS);
  }

  function stopDrawerSubagentTimer() {
    if (drawerSaTreeTimer) { clearTimeout(drawerSaTreeTimer); drawerSaTreeTimer = null; }
  }
  function drawerRefreshEngine(){
    const active = state.activeThread || state.activePcSession || null;
    return String(active?.preferred_engine || active?.engine || state.selectedEngine || '').trim();
  }
  async function loadDrawerUsage(force=false, engine=''){
    if(typeof isAuthLocked==='function'&&isAuthLocked())return;
    // 普通打开抽屉只读现有缓存，不发起任何后台刷新。
    if(!force){refreshOverview();return;}
    if(overviewBusy)return;
    const targetEngine=String(engine || drawerRefreshEngine() || '').trim();
    const refreshBtn=$('drawerRefresh');
    overviewBusy=true;overviewError='';globalThis.IconButtonFeedback.setBusy(refreshBtn);refreshOverview();
    let ok;
    try {
      // 抽屉统一在 finally 提示一次失败，避免底层刷新重复弹 Toast。
      if(targetEngine && typeof refreshEngineQuotaCard === 'function') ok = await refreshEngineQuotaCard(targetEngine, {suppressToast:true});
      else if(targetEngine && typeof queryEngineQuota === 'function') ok = await queryEngineQuota(targetEngine);
      else if(typeof refreshUsageView === 'function') ok = await refreshUsageView(true, true);
      if(ok === false)overviewError='额度读取失败，请刷新重试';
    } catch(err) {
      ok=false;overviewError=err?.message||'额度读取失败，请刷新重试';
    } finally {
      overviewBusy=false;refreshOverview();
      if(ok !== false && !overviewError)globalThis.IconButtonFeedback.setDone(refreshBtn);
      else{
        // 失败必须原地清除忙碌态，避免按钮持续转圈并误报可访问加载状态。
        globalThis.IconButtonFeedback.setError(refreshBtn,{errorTitle:overviewError||'额度读取失败，请刷新重试'});
        if(typeof showToast==='function')showToast(overviewError||'额度读取失败，请刷新重试');
      }
    }
  }
  function setOverview(open){if(open){toggleMobileSidebar(false);if(side)closeBranch();if($('subagentPane')?.hidden===false)closeSubagent();}saveUiPrefs({drawer_open:open});refreshOverview();if(open){scheduleDiff(true);loadDrawerUsage();}else $('toggleDrawerBtn').focus();}
  // 账号面板表单提交：返回是否保存成功；批量保存传 skipRefresh 跳过逐表基线与闪显。
  async function submitAccountPanelForm(form, opts = {}){
    const panel=$('accountPanel');
    if(!panel?.contains(form))return false;
    const engine=panel.dataset.engine, button=form.querySelector('button[type="submit"]');
    if(button?.disabled)return false;
    if(button)button.disabled=true;
    let ok=true;
    try{
      if(form.id==='accountAddForm'){
        const prevActive=engineGroup(engine).active;
        const addPayload={name:form.elements.account_label.value.trim()};
        if(isWorkbuddyEngineId(engine) && form.elements.site)addPayload.site=form.elements.site.value;
        if(form.elements.exit_id)addPayload.exit_id=form.elements.exit_id.value;
        const data=await apiFetch(accountUrl(engine)+'/add',{method:'POST',body:JSON.stringify(addPayload)});
        const group=accountGroupFromResponse(data,engine);
        if(prevActive!==group.active)accountChanged(engine,data);
        else (state.engineAccounts ||= {})[engine]=group;
        if(accountPanelVisible(panel)){
          form.reset();state.workbuddyNewAccountSite='';
          refreshAccountRows(panel,group);
          const exitSlot=panel.querySelector('[data-account-exit-slot]');
          if(exitSlot)exitSlot.innerHTML=accountExitSelectorHtml(engine,'', {allowAuto:!accountExitPolicy(engine,group).enabled});
          if(state.accountQuotas?.[engine])void loadEngineAccountQuotas(engine,false);
          if(panel.dataset.mode==='key')await openAccountKey(panel,group.items.at(-1).id);
        }
      }else if(form.id==='accountEditForm'){
        const editSite=form.elements.site?form.elements.site.value:undefined;
        const editExit=form.elements.exit_id?form.elements.exit_id.value:undefined;
        await mutateAccount(engine,form.dataset.action,form.dataset.account,form.elements.account_label?.value.trim(),editSite,editExit);
        form.remove();
      }else if(form.id==='accountKeyForm'){
        // saveAccountKey 校验拦截时返回 false，避免把未提交的改动标记为已保存。
        ok=await saveAccountKey(form,opts.clearKey===true);
      }else if(form.id==='accountGatewayForm'){
        ok=await submitAccountGateway(form);
      }else{
        return false;
      }
    }catch(err){
      if(typeof showToast==='function')showToast(err.message || '操作失败，请重试');
      return false;
    }finally{
      if(button)button.disabled=false;
    }
    if(ok===false)return false;
    if(!opts.skipRefresh){
      captureSettingsBaselines($('settingsPane'),{force:true});
      markSettingsSavedFlash('已保存');
    }
    return true;
  }
  function bindOverview(){
    $('mainStage').addEventListener('click',event=>{if(innerWidth>860 && state.uiPrefs.drawer_open && (!state.uiPrefs.drawer_pinned||innerWidth<=1180) && event.target.matches('#mainStage,#chatScroll,#chatStream,.ambient-glow'))setOverview(false);});
    overviewBound=true;$('toggleDrawerBtn').onclick=()=>setOverview(!state.uiPrefs.drawer_open);$('drawerClose').onclick=$('drawerShade').onclick=()=>setOverview(false);
    $('drawerPin').onclick=()=>{saveUiPrefs({drawer_pinned:!state.uiPrefs.drawer_pinned});refreshOverview();};$('drawerRefresh').onclick=()=>loadDrawerUsage(true);
    // 账号行更多菜单：点外部关闭，点真实操作后关闭；summary 自身仍由原生 details 切换。
    document.addEventListener('click',event=>{
      const wrap=event.target?.closest?.('.acct-row-more-wrap');
      const button=event.target?.closest?.('button');
      // summary 仅保留所属菜单的原生切换，同时关闭其他菜单；按钮与外部点击均关闭。
      document.querySelectorAll('.acct-row-more-wrap[open]').forEach(menu=>{if(!wrap||button||!menu.contains(wrap))menu.open=false;});
    });
    // 抽屉扩展巡检：切后台立即停表（零轮询），回前台由 refreshOverview 按需恢复
    document.addEventListener('visibilitychange',()=>{
      if(document.visibilityState==='hidden'){stopDrawerHostMetricsTimer();stopDrawerSubagentTimer();}
      else refreshOverview();
    });
    $('overviewDrawer').onclick=event=>{const button=event.target.closest('button');if(!button)return;
      if(button.dataset.overviewThread){if(innerWidth<=860)setOverview(false);selectThread(button.dataset.overviewThread);return;}
      const actions={diff:()=>openDiffSheet(),rules:()=>openRulesSheet(),pty:()=>openPtyDrawer(),tree:()=>openWorktree(),usage:()=>openUsageSheet(false,'quotas'),context:()=>openContextBreakdownSheet(),'cli-diag':()=>openCliDiagnosticsSheet(),dots:()=>typeof openDotsSheet==='function'&&openDotsSheet()};actions[button.dataset.drawerTool]?.();};
    $('sheetBody').addEventListener('submit',async event=>{
      const form=event.target, panel=$('accountPanel');
      if(form.id==='customProviderForm')highlightSavedProviderAfterSubmit(form);
      if(form.dataset.pushForm){event.preventDefault();await handlePushSettingsForm(form);return;}
      if(!panel?.contains(form))return;
      event.preventDefault();
      await submitAccountPanelForm(form, { clearKey: event.submitter?.dataset.clearKey === '1' });
    });
    $('sheetBody').addEventListener('input',event=>{
      const field=event.target;
      if(field.matches?.('[data-accent-color]')){
        applyAccentColor(field.value);
        syncThemeAccentControlState();
        markSettingsSavedFlash('已即时保存');
        return;
      }
      if(field.name==='url' && field.value.trim() && field.form?.dataset.pushForm){delete field.form.dataset.clearUrl;}
      if (isSettingsSheetOpen()) syncSettingsSaveBar();
    });
    $('sheetBody').addEventListener('keydown',event=>{
      if(handleMinUsableCreditsKeydown(event))return;
      if(event.target?.closest?.('[data-auto-compact-input]')&&typeof handleAutoCompactKeydown==='function'&&handleAutoCompactKeydown(event))return;
      if(event.target?.id==='pushLongTaskThresholdInput'&&event.key==='Enter'&&!event.isComposing&&event.keyCode!==229){
        event.preventDefault();event.stopPropagation();
        void saveReminderThreshold(event.target.value,event.target);
      }
    });
    $('sheetBody').addEventListener('change',event=>{
      const field=event.target, form=field.form;
      if(handleMinUsableCreditsChange(field)){if(isSettingsSheetOpen())syncSettingsSaveBar();return;}
      if(field.matches?.('[data-accent-color]')){
        applyAccentColor(field.value);
        syncThemeAccentControlState();
        markSettingsSavedFlash('已即时保存');
        return;
      }
      if(field.matches?.('[data-push-toggle]')){void handlePushSettingsClick(field);if(isSettingsSheetOpen())syncSettingsSaveBar();return;}
      if(form?.id==='accountGatewayForm'){
        if(field.name==='source')updateAccountGatewaySource(form);
        if(field.name==='provider_id')redrawAccountGatewayModel(form);
      }
      if (isSettingsSheetOpen()) syncSettingsSaveBar();
    });
    $('sheetBody').addEventListener('click',async event=>{const button=event.target.closest('button');if(!button)return;
      if(button.id==='settingsSaveBtn'){await saveAllSettingsDirtyForms();return;}
      if(button.id==='settingsDiscardBtn'){discardSettingsDirtyForms();return;}
      if(button.dataset.lanPairingAction){await handleLanPairingAction(button.dataset.lanPairingAction);return;}
      if(button.dataset.localServerToggle!==undefined){
        state.showLocalServerAdvanced=!state.showLocalServerAdvanced;
        openSettingsSheet($('settingsPane')?.dataset.tab||'general');
        return;
      }
      if(button.dataset.accentPreset!==undefined){
        applyAccentColor(button.dataset.accentPreset || '');
        syncThemeAccentControlState();
        markSettingsSavedFlash('已即时保存');
        return;
      }
      const discoveredToggle=button.dataset.discoveredCliToggle;
      if(discoveredToggle){
        if(button.disabled)return;
        const enabled=button.dataset.value==='true';
        button.disabled=true;
        button.setAttribute('aria-checked',String(enabled));
        let saved=false;
        try{
          await apiFetch('/api/cli-discovery/toggle',{method:'POST',body:JSON.stringify({cli_id:discoveredToggle,enabled})});
          saved=true;
          await loadBootstrap();
          if(typeof refreshAuthAccounts==='function')refreshAuthAccounts('ext:'+discoveredToggle);
          if(!enabled && state.selectedEngine==='ext:'+discoveredToggle && !coworkEngineSpecs().some(row=>row.id===state.selectedEngine))
            restoreComposerChoice(state.selectedEngine,state.selectedModel,state.selectedEffort);
          syncControlsUI();
          // 设置页打开时选模器已关闭；仅在独立选模器仍打开时重绘，避免 openModelSheet 关闭设置页。
          const selectorTab=modelMenu?.tab||'main',selectorOpenedBy=modelMenu?.openedBy||'model';
          if(modelMenu && $('modelPopover') && !$('modelPopover').hidden && $('sheetOverlay')?.hidden)
            openModelSheet(state.selectedEngine,false,selectorTab,selectorOpenedBy);
          const authServices=$('authServices');
          if(authServices)authServices.innerHTML=renderAuthServices();
        }catch(err){
          if(!saved)button.setAttribute('aria-checked',String(!enabled));
          showToast((saved?'已切换，刷新失败：':'切换失败：')+(err?.message||'未知错误'));
        }finally{button.disabled=false;}
        return;
      }
      // 自动压缩阈值分段胶囊与内联编辑条：立即乐观更新并保存，不重绘整页。
      if(button.closest?.('[data-auto-compact-scope]')&&typeof handleAutoCompactButtonClick==='function'&&handleAutoCompactButtonClick(button))return;
      if(button.dataset.reminderPreset!==undefined){
        const minutes=Number(button.dataset.reminderPreset);
        const input=$('pushLongTaskThresholdInput');
        if(input)input.value=String(minutes);
        await saveReminderThreshold(minutes,button);
        return;
      }
      if(button.dataset.reminderSave!==undefined){
        const input=$('pushLongTaskThresholdInput');
        await saveReminderThreshold(input?input.value:'',button);
        return;
      }
      if(button.dataset.pushAction || button.dataset.pushRemove || button.dataset.pushClear || button.dataset.pushEvent || button.dataset.pushToggle){await handlePushSettingsClick(button);return;}
      const panel=$('accountPanel');
      if(button.dataset.accountMode && panel){
        // 仅在接入方式真正变化时拦截，避免重复点击当前模式也弹保存确认。
        if(button.dataset.accountMode!==panel.dataset.mode){
          guardSettingsLeave('切换',()=>{
            accountPanel(panel.dataset.engine,engineGroup(panel.dataset.engine),button.dataset.accountMode);
            $('accountPanel')?.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
          });
        }
        return;
      }
      if(button.dataset.cancelAccountEdit){button.form.remove();syncSettingsSaveBar();return;}
      if(button.dataset.accountOpenai){
        const form=button.form;
        form.elements.base_url.value=openAIBase;form.elements.protocol.value='openai-responses';form.elements.base_url.focus();
        syncSettingsSaveBar();return;
      }
      if(button.dataset.manageAccounts){
        guardSettingsLeave('切换',async()=>{
          try{await manageAccounts(button);}catch(err){showToast(err.message);}
        });
        return;
      }
      if(button.dataset.accountExitChoice!==undefined){
        const form=button.form;
        if(!form)return;
        const val=button.dataset.accountExitChoice||'';
        const hidden=form.querySelector('input[name="exit_id"]');
        if(hidden)hidden.value=val;
        form.querySelectorAll('[data-account-exit-choice]').forEach(btn=>btn.classList.toggle('is-active',(btn.dataset.accountExitChoice||'')===val));
        if(isSettingsSheetOpen())syncSettingsSaveBar();
        return;
      }
      if(button.dataset.accountSiteChoice!==undefined){
        const form=button.form;
        if(!form)return;
        const val=button.dataset.accountSiteChoice||'';
        const hidden=form.querySelector('input[name="site"]');
        if(hidden)hidden.value=val;
        form.querySelectorAll('[data-account-site-choice]').forEach(btn=>btn.classList.toggle('is-active',(btn.dataset.accountSiteChoice||'')===val));
        // 记录新建账号表单当前选中的站点，供登录提示按目标站点精准匹配并即时刷新提示条。
        if(form.id==='accountAddForm'){
          state.workbuddyNewAccountSite=val;
          state.workbuddyLoginTarget=null;
          const accountPanelEl=$('accountPanel');
          if(accountPanelEl?.dataset.engine==='workbuddy'){
            syncWorkbuddyLoginHintBar(accountPanelEl,'workbuddy',workbuddyLoginHintFor(workbuddyEngineSpec('workbuddy'),val||''));
          }
        }
        return;
      }
      if(button.dataset.accountAction){
        try{
          if(!panel||button.disabled)return;
          button.disabled=true;
          await handleAccountAction(panel,button);
        }catch(err){showToast(err.message);}finally{button.disabled=false;}return;
      }
      if(button.dataset.settingsTab){
        const tab=button.dataset.settingsTab, pane=$('settingsPane');
        // 跨页切换或账号面板展开时先过保存守卫，其余情况保持原页签重绘行为。
        if(tab!==pane?.dataset?.tab || $('accountPanel'))guardSettingsLeave('切换',()=>openSettingsSheet(tab,{discardDirty:true}));
        else openSettingsSheet(tab);
        return;
      }
      const capsule=button.dataset.hudCapsule;
      if(capsule){
        const picked=hudCapsuleSet();
        if(picked.has(capsule)&&picked.size<=1){showToast('至少保留一个监控胶囊');return;}
        if(picked.has(capsule))picked.delete(capsule);else picked.add(capsule);
        saveUiPrefs({hud_capsules:HUD_CAPSULE_KEYS.filter(key=>picked.has(key))});
        if(typeof updateConversationMeters==='function')updateConversationMeters();
        openSettingsSheet('general');
        markSettingsSavedFlash('已即时保存');
        return;
      }
      // 单账号并发保底分段按钮：立即乐观高亮、保存并提示，不重绘整页。
      if(button.dataset.accountConcurrencyFloor){
        applyAccountConcurrencyFloor(button.dataset.accountConcurrencyFloor);
        return;
      }
      const key=button.dataset.setting;
      if(!key){
        const prefKey=button.dataset.prefToggle;
        if(prefKey){
          const enabled=button.dataset.value==='true';
          saveUiPrefs({[prefKey]:enabled});
          // 保留当前打开的页签；自动切号开关位于模型与账号页，切换后不跳回通用设置。
          const curTab=$('settingsPane')?.dataset.tab||'general';
          openSettingsSheet(curTab);
          markSettingsSavedFlash('已即时保存');
          if(prefKey==='auto_switch_account')showToast(enabled?'已开启额度用尽自动切号':'已关闭额度用尽自动切号',1600);
          else if(prefKey==='prefer_expiring_credits')showToast(enabled?'已开启即将到期积分优先':'已关闭即将到期积分优先',1600);
          else if(prefKey==='auto_refresh_models_daily')showToast(enabled?'已开启账号每日首次使用自动拉取新模型':'已关闭账号每日首次使用自动拉取新模型',1600);
        }
        return;
      }
      const value=button.dataset.value;
      if(key==='browser_notify'){
        if(state.uiPrefs.browser_notify!==(value==='true')){
          await toggleInboxNotify();
          const curTab=$('settingsPane')?.dataset.tab;
          if(curTab==='channels')openSettingsSheet('channels');
          // V2 通知子页同样需要刷新开关状态，经典页保持原通道页行为。
          else if(curTab==='notify' && typeof window.isSettingsV2Enabled==='function' && window.isSettingsV2Enabled())openSettingsSheet('notify');
          markSettingsSavedFlash('已即时保存');
        }
        return;
      }
      if(key==='show_local_gateways'){
        const enabled=value==='true';
        saveUiPrefs({show_local_gateways:enabled});
        state.usageStale=true;
        if(!enabled&&!hasImportedGatewayProvider()&&state.usageCache){
          state.usageCache={...state.usageCache,gateways:null};
          try{if(typeof persistUsageSnapshot==='function')persistUsageSnapshot();}catch(_){}
        }
        if(typeof usageVisible==='function'&&usageVisible()&&typeof redrawUsageView==='function')redrawUsageView();
      }else if(key==='thinking_display'){
        // 四档显示模式与旧隐藏开关同步落盘、同步远端，并立即刷新消息流。
        saveUiPrefs({thinking_display:value,hide_thinking:value==='hidden'});
        for(const key of state.traceOpenOverrides.keys())if(key.endsWith(':think'))state.traceOpenOverrides.delete(key);
        for(const key of state.traceOpenOverrides.keys())if(/:think_\d+$/.test(key))state.traceOpenOverrides.delete(key);
        for(const key of state.traceOpenOverrides.keys())if(/:(?:plan|subagents(?:_\d+)?)$/.test(key))state.traceOpenOverrides.delete(key);
        if(typeof renderStream==='function')renderStream();
        else if(typeof syncControlsUI==='function')syncControlsUI();
      }else if(key==='theme'){window.TailMotion?.spinIcon?.(button.querySelector?.('.seg-ic'),'theme');applyTheme(value);}else if(key==='theme_preset'){applyThemePreset(value);}else if(key==='chat_width')applyChatWidth(value);else if(key==='enter')localStorage.setItem('tailai:enter',value==='true'?'on':'off');else if(key==='send_next_mode'){try{localStorage.setItem('tailai:send_next_mode',(value==='ctrl_enter'||value==='off')?value:'enter');}catch(_){}if(typeof syncComposerActions==='function')syncComposerActions();}else if(key==='sidebar_group_by')saveUiPrefs(sidebarGroupPatch(value));else saveUiPrefs({[key]:value==='true'});
      syncControlsUI();renderThreads();openSettingsSheet($('settingsPane').dataset.tab);markSettingsSavedFlash('已即时保存');});
    refreshOverview();
  }

  const defaultAccounts = () => ({active:'default',items:[{id:'default',name:'默认账号'}]});
  const emptyAccounts = () => ({active:'',items:[]});
  function engineGroup(engine){
    // 外部 CLI（ext:*）同样使用后端下发的账号分组，无记录时返回空组避免伪造默认账号。
    if(String(engine||'').startsWith('ext:')){
      const group=state.engineAccounts && state.engineAccounts[engine];
      return group && Array.isArray(group.items) ? group : emptyAccounts();
    }
    if(!state.engineAccounts)return defaultAccounts();
    const group=state.engineAccounts[engine];
    return group && Array.isArray(group.items) ? group : emptyAccounts();
  }
  function syncDefaultAccountMeta(meta){
    if(Object.prototype.toString.call(meta)==='[object Object]')state.defaultAccountMeta=meta;
  }
  function syncAccountExitPolicy(engine,data){
    const policy=accountExitPolicy(engine,data);
    (state.accountExitPolicies ||= {})[engine]=policy;
    return policy;
  }
  function accountGroupFromResponse(data,engine){
    // 剔除 ui_prefs：它属于全局偏好而非账号分组字段，避免写入 state.engineAccounts[engine]
    const policyEngine=engine || data?.engine;
    if(policyEngine && data && typeof data==='object')syncAccountExitPolicy(policyEngine,data);
    const {default_account_meta:meta,gateway_bindings:bindings,ui_prefs:_uiPrefs,...group}=data;
    syncDefaultAccountMeta(meta);
    if(bindings)state.gatewayBindings=bindings;
    return group;
  }
  function defaultAccountMeta(engine){return state.defaultAccountMeta?.[engine] || null;}
  function canonicalCliAccount(engine,account){
    if(account!=='default')return account;
    const duplicate=defaultAccountMeta(engine)?.duplicate_of;
    return duplicate && engineGroup(engine).items.some(row=>row.id===duplicate) ? duplicate : account;
  }
  function defaultAccountDisplayLabel(engine,rawName){
    if(rawName && rawName!=='默认账号')return rawName;
    const meta=defaultAccountMeta(engine);
    return meta?.display_label || (meta?.provider_name && meta.provider_name+' · 本地') || rawName || '默认账号';
  }
  function gatewayAccountBinding(engine,account){
    return state.gatewayBindings?.[engine]?.[account] ||
      state.engines.find(row=>row.id===engine && row.gateway_binding?.account_id===account)?.gateway_binding;
  }
  // Pi/Droid 的网关模型带独立命名空间前缀（tailai_gateway/*、custom:TailAI-Gateway-*），
  // 与原生账号模型目录完全互斥，必须按渠道直选；Codex/Claude 等同协议引擎保留原有自动/锁定交互。
  function hasHeterogeneousGatewayAccounts(engine,items=engineGroup(engine).items){
    if(engine!=='pi'&&engine!=='droid')return false;
    const visible=Array.isArray(items)?items:[];
    return visible.length>=2 && visible.some(row=>gatewayAccountBinding(engine,row.id));
  }
  function accountName(engine,id){
    if(!id)return '';
    const item=engineGroup(engine).items.find(row=>row.id===id);
    const binding=gatewayAccountBinding(engine,id);
    if(id==='default')return defaultAccountDisplayLabel(engine,item?.name);
    return item?.name || binding?.name || binding?.provider_name || id;
  }
  function validAccountModel(spec,model,binding){
    return model && (!binding || spec.preset_models?.some(row=>row.id===model)) ? model : spec.default_model || '';
  }
  // 主模型账号锁：只认确实存在的账号，旧数据里的失效锁定自然回落为自动。
  function lockedMainAccount(engine){
    const raw=String(state.uiPrefs?.account_locks?.[engine] || '').trim();
    if(!raw)return '';
    const id=canonicalCliAccount(engine,raw);
    return engineGroup(engine).items.some(row=>row.id===id)?id:'';
  }
  // 子代理账号锁：本会话覆盖优先，其次独立子代理锁，最后才跟随主模型锁。
  function lockedSubagentAccount(engine,{ignoreThreadOverride=false}={}){
    const items=engineGroup(engine).items, valid=id=>Boolean(id&&items.some(row=>row.id===id));
    if(!ignoreThreadOverride && typeof getThreadSubagentOverride==='function'){
      const ov=getThreadSubagentOverride();
      if(ov?.harness===engine){
        // 本会话显式自动时直接回到自动，不再回落到全局锁，避免两层作用域互相打架。
        return ov.account_locked && valid(ov.account)
          ? {account:ov.account,source:'thread'}
          : {account:'',source:''};
      }
    }
    const sub=String(state.uiPrefs?.subagent_account_locks?.[engine] || '').trim();
    if(valid(sub))return {account:sub,source:'subagent'};
    const main=lockedMainAccount(engine);
    if(valid(main))return {account:main,source:'engine'};
    return {account:'',source:''};
  }
  // 账号冷却作用域与模型分桶：与后端 ENGINE_COOLDOWN_POLICIES 保持一致，
  // 用于区分整号冷却、当前模型命中冷却与仅其他模型受限三种展示口径。
  const accountCooldownModelEngines=new Set(['agy','claude','codex','droid','pi','workbuddy','workbuddy_intl']);
  function accountCooldownModelBucket(engine,model){
    const id=String(engine||'').trim().toLowerCase(),raw=String(model||'').trim(),low=raw.toLowerCase();
    if(id==='agy'){
      if(/claude|gpt|o1|o3|o4/.test(low))return 'claude_gpt';
      if(!low || low.includes('gemini'))return 'gemini';
      return 'all';
    }
    if(id==='claude'){
      const normalized=low.includes('/')?low.slice(low.lastIndexOf('/')+1):low;
      if(normalized.includes('opus'))return 'opus';
      if(normalized.includes('sonnet'))return 'sonnet';
      return 'all';
    }
    if(id==='workbuddy'||id==='workbuddy_intl'||id==='codex'||id==='droid'||id==='pi')return low||'all';
    return 'all';
  }
  // 判定单条冷却是否阻塞整号：scope 明确时直接采信；缺省时按后端策略回退推断。
  function accountCooldownIsAccount(engine,cd){
    const scope=String(cd?.scope||'').trim().toLowerCase();
    if(scope==='credits')return false;
    if(scope==='account')return true;
    if(scope==='model')return false;
    const id=String(engine||'').trim().toLowerCase();
    if(!accountCooldownModelEngines.has(id))return true;
    // 后端在旧列表接口中不返回 scope 时，按账户级额度/积分/二次核验特征回推整号冷却。
    const reason=String(cd?.reason||'');
    const accountWideReason=/(?:积分(?:已)?(?:用尽|用完|不足)|额度(?:已)?(?:用尽|用完)|购买加量包|out\s+of\s+credits|credits?.*exhausted|insufficient\s+credits?|upgrade\s+to\s+pro|no\s+credits?\s+remaining|credits?\s+(?:are\s+)?depleted|usage\s+limit|quota\s+(?:exceeded|reached|exhausted|depleted)|individual\s+quota|limit\s+(?:reached|exceeded|exhausted)|(?:hit|reached|exceeded)\s+(?:your\s+)?(?:usage\s+)?limit|out\s+of\s+quota|no\s+quota\s+remaining|free\s+quota|account\s+limit|daily\s+limit|insufficient[_\s]+quota|credit\s+balance\s+is\s+too\s+low|billing\s+hard\s+limit|余额不足|账户余额|套餐(?:已)?(?:用尽|用完|耗尽|过期))/i;
    const agyVerify=id==='agy'&&/(?:Verification\s+Required|Verify\s+your\s+account\s+to\s+continue|VALIDATION_REQUIRED)/i.test(reason);
    if(accountWideReason.test(reason)||agyVerify)return true;
    const bucket=String(cd?.bucket||'').trim().toLowerCase();
    const model=String(cd?.model||'').trim().toLowerCase();
    // WorkBuddy/Codex/Droid/Pi 只有全账号桶为 all；AGY/Claude 按 all 桶与模型桶回退推断。
    if(id==='workbuddy'||id==='workbuddy_intl'||id==='codex'||id==='droid'||id==='pi')return bucket==='all';
    if(bucket!=='all')return false;
    if(!model||model==='all')return true;
    // 模型本身属于具体分组（opus/sonnet/claude_gpt 等）却落在 all 桶，只能是整号升格。
    return accountCooldownModelBucket(id,model)!=='all';
  }
  // 判断模型桶冷却是否命中当前模型；整号冷却由 accountCooldownIsAccount 单独处理。
  function accountCooldownHitsModel(engine,cd,model){
    const current=String(model||'').trim();
    if(!current)return false;
    if(accountCooldownIsAccount(engine,cd))return true;
    const entryBucket=String(cd?.bucket||'').trim().toLowerCase()||accountCooldownModelBucket(engine,cd?.model);
    return entryBucket===accountCooldownModelBucket(engine,current);
  }
  function accountCooldownModelLabel(engine,cd){
    const model=String(cd?.model||'').trim();
    if(model)return model;
    const bucket=String(cd?.bucket||'').trim();
    if(bucket && bucket.toLowerCase()!=='all')return bucket;
    return '整号';
  }
  // 多条冷却并存时取最早重置时间，避免只展示第一条造成信息不全。
  function accountCooldownEarliestReset(cds){
    let bestTs=Infinity,bestLabel='',fallback='';
    for(const cd of cds||[]){
      const label=String(cd?.until_cn||cd?.until_iso||'').trim();
      if(label && !fallback)fallback=label;
      const rawUntil=Number(cd?.until);
      const iso=String(cd?.until_iso||'').trim();
      const ts=Number.isFinite(rawUntil)&&rawUntil>0?rawUntil*1000:(iso?Date.parse(iso):NaN);
      if(Number.isFinite(ts) && ts<bestTs){bestTs=ts;bestLabel=label;}
    }
    return bestLabel||fallback;
  }
  function accountCooldownTagTitle(kind,engine,cds,activeModel){
    const models=[...new Set((cds||[]).map(cd=>accountCooldownModelLabel(engine,cd)).filter(Boolean))];
    const reasons=[...new Set((cds||[]).map(cd=>String(cd?.reason||'').trim()).filter(Boolean))];
    const reset=accountCooldownEarliestReset(cds);
    const parts=[];
    if(kind==='account')parts.push('整号冷却');
    else if(kind==='model')parts.push(`${activeModel} 命中 429 冷却`);
    else parts.push(`仅 ${models.join('、')||'部分模型'} 受限 · 其余模型仍可用`);
    if(models.length>1 && kind!=='partial')parts.push(`受限模型：${models.join('、')}`);
    if(reasons.length)parts.push(reasons.slice(0,2).join('；'));
    if(reset)parts.push(`重置 ${reset}`);
    return parts.filter(Boolean).join(' · ')||'429 冷却中';
  }
  // 账号状态条 + 按需展开的账号按钮排：自动态只留一行，锁定后才露出解锁与更换入口。
  function renderCliAccountChoices(engine,account,attribute,opts={}){
    const group=engineGroup(engine);
    const sourceItems=Array.isArray(group?.items)?group.items:[];
    let items=account!=='default' && canonicalCliAccount(engine,'default')!=='default'
      ? sourceItems.filter(row=>row?.id!=='default') : sourceItems;
    // 防御过滤后为空：回退原始账号列表，再用网关绑定兜底，绝不只渲染「自动（推荐）」。
    if(!items.length && sourceItems.length)items=sourceItems;
    if(!items.length){
      const binding=gatewayAccountBinding(engine,account);
      if(binding)items=[{id:account,name:binding.name || binding.provider_name || account}];
    }
    if(!items.length)return '';
    if(items.length<2 && !gatewayAccountBinding(engine,account))return '';
    // 当前模型优先取调用方显式传入；未传时回退当前引擎选中的模型，供冷却分档判定。
    const inferredModel=String(opts.model||'').trim()
      || (String(engine||'')===String(state?.selectedEngine||'')?String(state?.selectedModel||'').trim():'');
    // 429 标注分三档：整号冷却显示「整号 429」，命中当前模型显示「429 冷却」，仅其他模型受限显示柔和「部分 429」。
    const cooldownTag=(item)=>{
      const cds=(Array.isArray(item?.cooldowns)?item.cooldowns:[])
        .filter(cd=>cd && String(cd.scope||'').trim().toLowerCase()!=='credits' && String(cd.kind||'')!=='credits_exhausted');
      if(!(item?.rate_limited || cds.length)) return '';
      // 旧数据只有 rate_limited 标记而无明细时按整号冷却保守兜底。
      if(!cds.length)return '<span class="acct-429-tag" title="429 冷却中">429 冷却</span>';
      const accountWide=cds.filter(cd=>accountCooldownIsAccount(engine,cd));
      const modelHits=inferredModel?cds.filter(cd=>!accountCooldownIsAccount(engine,cd)&&accountCooldownHitsModel(engine,cd,inferredModel)):[];
      if(accountWide.length){
        const title=accountCooldownTagTitle('account',engine,cds,inferredModel);
        return `<span class="acct-429-tag is-account" title="${escapeHtml(title)}">整号 429</span>`;
      }
      if(modelHits.length){
        const title=accountCooldownTagTitle('model',engine,cds,inferredModel);
        return `<span class="acct-429-tag" title="${escapeHtml(title)}">429 冷却</span>`;
      }
      const title=accountCooldownTagTitle('partial',engine,cds,inferredModel);
      return `<span class="acct-429-tag is-partial" title="${escapeHtml(title)}">部分 429</span>`;
    };
    // 异构渠道默认直接外露账号按钮；纯同渠道官方多账号仍完整走下方原有自动/锁定折叠交互。
    if(hasHeterogeneousGatewayAccounts(engine,items)){
      const currentId=String(opts.lockedAccount || account || group.active || items[0]?.id || '').trim();
      const choices=items.map((item)=>{
        const id=item.id;
        const binding=gatewayAccountBinding(engine,id),name=workbuddyAccountDisplayName(engine,id);
        const label=binding?name+' · Key':name;
        return `<button type="button" class="mini-seg" data-${attribute}="${escapeHtml(id)}" aria-pressed="${id===currentId}">${escapeHtml(label)}${cooldownTag(item)}</button>`;
      }).join('');
      // 标签与按钮合并为一行，避免独立账号区把模型列表挤进浮层底栏。
      return `<div class="cli-account-group"><div class="cli-account-bar"><span class="model-depth-lbl">渠道</span><div class="cli-account-choices" role="group" aria-label="选择 CLI 渠道账号">${choices}<span class="cli-account-status" role="status"></span></div></div></div>`;
    }
    const lockedId=String(opts.lockedAccount || '').trim();
    const lockSource=String(opts.lockSource || '');
    const expanded=Boolean(opts.expanded);
    const currentId=lockedId || account || group.active || items[0]?.id || '';
    const currentLabel=currentId?workbuddyAccountDisplayName(engine,currentId):'';
    const currentIsGateway=Boolean(currentId&&gatewayAccountBinding(engine,currentId));
    const displayLabel=escapeHtml(currentLabel?(currentIsGateway?currentLabel+' · Key':currentLabel):'待选择');
    // 同引擎子代理仅继承主模型锁：契约上不算独立锁定，但仍需提示来源并只开放「单独锁定」。
    const followsEngine=Boolean(lockedId) && lockSource==='engine' && attribute==='subagent-account' && engine===state.selectedEngine;
    const showLocked=Boolean(lockedId) && !followsEngine;
    const barClass='cli-account-bar'+(showLocked?' is-locked':'');
    const lockDot=showLocked?'<span class="cli-account-lock-dot" aria-hidden="true"></span>':'';
    const info=showLocked?`已锁定 · ${displayLabel}`
      :followsEngine?`账号：跟随主模型锁定 · ${displayLabel}`
      :`账号：自动 · 当前 ${displayLabel}`;
    // 跟随主模型锁时不提供「恢复自动」，避免误触把主模型锁一并清掉；展开态按钮统一显示「收起」。
    const toggleLabel=expanded?'收起':showLocked?'更换':followsEngine?'单独锁定':'锁定';
    const actions=showLocked
      ? `<button type="button" class="cli-account-lock-btn" data-account-picker-toggle="${attribute}" aria-expanded="${expanded}">${toggleLabel}</button><button type="button" class="cli-account-lock-btn" data-account-unlock="${attribute}">恢复自动</button>`
      : `<button type="button" class="cli-account-lock-btn" data-account-picker-toggle="${attribute}" aria-expanded="${expanded}">${toggleLabel}</button>`;
    const bar=`<div class="${barClass}">${lockDot}<span class="cli-account-bar-info">${info}</span><span class="cli-account-bar-actions">${actions}</span></div>`;
    if(!expanded)return `<div class="cli-account-group">${bar}</div>`;
    const choices=items.map((item)=>{
      const id=item.id;
      const binding=gatewayAccountBinding(engine,id), name=workbuddyAccountDisplayName(engine,id);
      const label=binding?name+' · Key':id==='default'?name:name+' · 官方';
      return `<button type="button" class="mini-seg" data-${attribute}="${escapeHtml(id)}" aria-pressed="${showLocked && id===lockedId}">${escapeHtml(label)}${cooldownTag(item)}</button>`;
    }).join('');
    return `<div class="cli-account-group">${bar}<div class="cli-account-choices" role="group" aria-label="选择或锁定 CLI 账号"><button type="button" class="mini-seg" data-${attribute}="__auto__" aria-pressed="${!showLocked}">自动（推荐）</button>${choices}<span class="cli-account-status" role="status"></span></div></div>`;
  }
  function workbuddySiteSelectorHtml(current = '', id = '') {
    const site = current === 'International' ? 'International' : (current === 'China' ? 'China' : '');
    const option = (value, label) => `<button type="button" class="mini-seg${site === value ? ' is-active' : ''}" data-account-site-choice="${value}">${label}</button>`;
    return `<div class="effort-pills" data-account-site-pills role="group" aria-label="WorkBuddy 站点">${option('', '自动识别站点')}${option('China', '中国站')}${option('International', '国际站')}</div><input type="hidden"${id ? ` id="${escapeHtml(id)}"` : ''} name="site" value="${escapeHtml(site)}">`;
  }
  // 登录提示按目标待登录槽位或新建表单所选站点匹配，无明确站点时才回退到当前激活站点与通用提示。
  function workbuddyTargetLoginSite(engineId) {
    if (!isWorkbuddyEngineId(engineId)) return '';
    if (settingsUiWorkbuddyIntl(engineId)) return 'International';
    const target = state?.workbuddyLoginTarget;
    if (target?.engine === engineId) {
      const explicit = String(target.site || '').trim();
      if (explicit) return explicit;
      const site = workbuddyAccountSite(engineId, target.account);
      if (site) return site;
    }
    const formSite = String(state?.workbuddyNewAccountSite || '').trim();
    if (formSite) return formSite;
    if (typeof document !== 'undefined') {
      const field = document.getElementById?.('accountSite') || document.querySelector?.('#accountPanel input[name="site"]');
      const value = String(field?.value || '').trim();
      if (value) return value;
    }
    return '';
  }
  function workbuddyLoginHintFor(engineOrId, target = '') {
    const engineId = typeof engineOrId === 'string' ? engineOrId : engineOrId?.id;
    const spec = typeof engineOrId === 'object' && engineOrId
      ? engineOrId
      : (state?.engines || []).find(row => row && row.id === engineId) || { id: engineId };
    if (!isWorkbuddyEngineId(engineId)) return String(spec.login_hint || '');
    const hints = spec.login_hints && typeof spec.login_hints === 'object' ? spec.login_hints : null;
    if (settingsUiWorkbuddyIntl(engineId)) {
      return String(hints?.International || spec.login_hint || '');
    }
    let site = '';
    const targetText = String(target || '').trim();
    if (targetText === 'China' || targetText === 'International') {
      site = targetText;
    } else if (targetText) {
      site = workbuddyAccountSite(engineId, targetText);
      if (!site) {
        const item = (engineGroup(engineId).items || []).find(row => row && (row.id === targetText || row.name === targetText));
        site = String(item?.site || '');
      }
    } else {
      site = workbuddyTargetLoginSite(engineId);
    }
    if (!site) site = workbuddyAccountSite(engineId, engineGroup(engineId).active);
    if (!site) site = String(spec.active_site || 'China');
    if (site && hints?.[site]) return String(hints[site]);
    return String(spec.login_hint || '');
  }
  function syncWorkbuddyLoginHintBar(panel, engine, hint) {
    const bar = panel?.querySelector?.('[data-workbuddy-login-hint="1"]');
    if (!bar) return;
    const text = hint !== undefined ? String(hint || '') : workbuddyLoginHintFor(workbuddyEngineSpec(engine || 'workbuddy'), '');
    bar.textContent = text;
  }
  function accountUrl(engine){return '/api/engine-accounts/'+encodeURIComponent(engine);}
  // Key 能力优先读取引擎/账号元数据；详情尚未拉取时保留既有三个引擎的可见入口。
  function supportsAccountKey(engine) {
    const spec = state?.engines?.find(row => row && row.id === engine)
      || (typeof getEngineSpec === 'function' ? getEngineSpec(engine) : null);
    const engineSpec = spec?.id === engine ? spec : {};
    const group = state?.engineAccounts?.[engine];
    const row = group?.items?.find(item => item && item.id === group.active) || group?.items?.[0];
    const sources = [engineSpec, group, row, defaultAccountMeta(engine)];
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue;
      for (const key of ['supports_api_key', 'supports_account_key', 'api_key_supported', 'account_key_supported', 'supports_key']) {
        if (typeof source[key] === 'boolean') return source[key];
      }
      if (Array.isArray(source.auth_modes)) return source.auth_modes.includes('api_key');
      if (source.has_api_key === true || source.has_key === true) return true;
    }
    return engine === 'glm' || engine === 'kimi';
  }
  const accountPanelVisible = panel => panel?.isConnected && !$('sheetOverlay').hidden;
  // 拉取指定引擎下各账号的配额状态与容量推算数据
  function syncAccountQuotaButtons(engine) {
    const busy = Boolean(state.acctQuotaLoading[engine]?.force);
    for (const btn of document.querySelectorAll?.('[data-quota-label]') || []) {
      if ((btn.dataset.loadAcctQuotas || btn.closest('#accountPanel')?.dataset.engine) !== engine) continue;
      btn.disabled = busy;
      btn.classList.toggle('is-busy', busy);
      if (busy) btn.setAttribute('aria-busy','true');
      else btn.removeAttribute('aria-busy');
      if (typeof window !== 'undefined' && typeof window.applyQuotaRefreshButtonContent === 'function') {
        window.applyQuotaRefreshButtonContent(btn, btn.dataset.quotaLabel, busy);
      } else if (btn.dataset?.iconOnly === '1' || btn.classList?.contains?.('usage-icon-btn') || btn.classList?.contains?.('mcb-icon-btn')) {
        // 纯图标按钮禁止覆写文字，仅同步提示文案。
        if (!btn.dataset.iconIdleTitle) btn.dataset.iconIdleTitle = btn.getAttribute?.('title') || btn.getAttribute?.('aria-label') || '刷新';
        const tip = busy ? '刷新中…' : btn.dataset.iconIdleTitle;
        btn.setAttribute?.('title', tip);
        btn.setAttribute?.('aria-label', tip);
      } else btn.textContent = busy ? '刷新中…' : btn.dataset.quotaLabel;
    }
    if (typeof syncQuotaCardRefreshDom === 'function') syncQuotaCardRefreshDom(engine);
  }

  async function loadEngineAccountQuotas(engine, force = false, notify = force) {
    const previous = state.acctQuotaLoading[engine];
    if (previous && (!force || previous.force)) return false;
    const request = state.acctQuotaLoading[engine] = {force};
    syncAccountQuotaButtons(engine);
    try {
      const res = await apiFetch(accountUrl(engine) + "/quotas" + (force ? "?force=1" : ""), {silent:true});
      if (state.acctQuotaLoading[engine] !== request) return false;
      if(res?.exit_policy || res?.exit_usage || res?.workbuddy_exit_usage)syncAccountExitPolicy(engine,res);
      syncDefaultAccountMeta(res?.default_account_meta);
      if (!Array.isArray(res?.accounts)) throw new Error('未收到账号配额');
      const accounts = res.accounts;
      state.accountQuotas[engine] = {accounts, ts:Date.now(), revision:++accountQuotaRevision};
      const card = state.usageCache?.quotas?.find(q => q.engine === engine);
      if (card) {
        mergeAccountQuotaCard(card, accounts);
        state.usageCache = {...state.usageCache};
        persistUsageSnapshot();
        refreshOverview();
      }
      const panel = $('accountPanel');
      if (panel?.dataset.engine === engine && accountPanelVisible(panel)) refreshAccountRows(panel, engineGroup(engine));
      if (usageVisible()) redrawUsageView();
      if (notify) {
        const issues = accounts.filter(a => accountQuotaIssue(a)).map(a => `${a.account_label}：${accountQuotaIssue(a)}`);
        showToast(issues.length ? `部分额度未更新 · ${issues.join('；')}` : '已刷新各账号容量与限额', issues.length ? 6500 : 1700);
      }
      return true;
    } catch (err) {
      if (notify && state.acctQuotaLoading[engine] === request) showToast(err.message || '刷新账号额度失败');
      return false;
    } finally {
      if (state.acctQuotaLoading[engine] === request) {
        delete state.acctQuotaLoading[engine];
        syncAccountQuotaButtons(engine);
      }
    }
  }
  function accountPanel(engine,group,mode){
    // 终端授权返回时先恢复设置外壳；分段切换不重建导航。
    if($('sheetOverlay').hidden||$('settingsPane')?.dataset.tab!=='auth')openAuthSheet();
    const pane=$('settingsPane'), current=$('accountPanel'), entering=current?.dataset.engine!==engine;
    const scroll=entering?0:pane.scrollTop, supportsKey=supportsAccountKey(engine), supportsGateway=Object.hasOwn(gatewayEngines,engine);
    const spec=state.engines.find(row=>row.id===engine) || (typeof getEngineSpec==='function'?getEngineSpec(engine):{});
    const engineSpec=spec?.id===engine?spec:{};
    // 纯 Key 引擎不展示官方登录分段；双模引擎继续允许 API Key / OAuth 并存。
    const pureKey=supportsKey && (engineSpec.supports_oauth===false || engine==='glm');
    const method=pureKey?'key':mode||(!entering && current.dataset.mode)||'official';
    if(pane.dataset.authScroll===undefined)pane.dataset.authScroll=String(pane.scrollTop);
    const head=pane.querySelector('.settings-pane-head');
    head.innerHTML=`<button type="button" class="soft-btn is-sm" data-settings-tab="auth">← 返回模型与账号</button><h3 class="account-title">${escapeHtml(cleanEngineTitle(engine))} · 账号管理</h3>`;
    const methods=!pureKey&&(supportsKey||supportsGateway)
      ? `<div class="setting-seg" role="group" aria-label="接入方式">${[['official','官方登录'],['key','API Key / 网关接入']].map(([value,label])=>`<button type="button" data-account-mode="${value}" aria-pressed="${method===value}">${label}</button>`).join('')}</div>` : '';
    const isWb = isWorkbuddyEngineId(engine);
    const exitPolicy=accountExitPolicy(engine,group), canBindExit=accountExitBindingSupported(engine,group);
    const exitLimit=accountExitLimit(exitPolicy), sharedExit=exitPolicy.group && exitPolicy.group!==engine;
    const exitSelect = canBindExit
      ? `<div style="margin-top:8px"><span class="field-label">固定出口 IP${exitLimit?`（单 IP 最多 ${exitLimit} 个账号${sharedExit?'，同组合并计数':''}）`:''}</span><div data-account-exit-slot>${accountExitSelectorHtml(engine,'', {allowAuto:!exitPolicy.enabled})}</div></div>`
      : '';
    const add=`<form id="accountAddForm" class="custom-form-box"><label class="field-label" for="accountLabel">新账号备注</label><div class="inline-form-row"><input id="accountLabel" name="account_label" class="clean-input" maxlength="48" required placeholder="输入账号备注" autocomplete="off"><button type="submit" class="solid-btn">${method==='key'?'+ 添加并配置 Key':'+ 添加账号'}</button></div>${exitSelect}</form>`;
    // 自动切号提示与模型与账号页开关同源，避免旧键残留导致状态不一致。
    let accountNote=state.uiPrefs.auto_switch_account!==false?'已开启额度用尽自动切号；手动切换账号仅对工作台的新任务生效。':'切换账号仅对工作台的新任务生效。';
    // 积分制引擎（如 WorkBuddy 国内）且两个开关均开启时，补充即将到期积分优先说明。
    const acctCards=state.accountQuotas?.[engine]?.accounts||[];
    const creditsEngine=engine==='workbuddy'
      ? acctCards.some(a=>a && !isWorkbuddyIntlFree(engine,a) && (a.display_mode==='credits'||a.credits_total!=null))
      : acctCards.some(a=>a&&a.display_mode==='credits');
    if(creditsEngine&&state.uiPrefs.auto_switch_account!==false&&state.uiPrefs.prefer_expiring_credits!==false){
      accountNote=accountNote.replace('已开启额度用尽自动切号','已开启额度用尽自动切号（同站点优先消耗即将到期积分）');
    }
    const workbuddyLoginHintBar=isWb&&method==='official'
      ? `<div class="quota-note" data-workbuddy-login-hint="1">${escapeHtml(workbuddyLoginHintFor(workbuddyEngineSpec(engine), ''))}</div>`
      : '';
    const activeId=group?.active||group?.items?.[0]?.id||'';
    const activeRow=(group?.items||[]).find(item=>item&&item.id===activeId)||null;
    const headerModelSyncBtn=activeId&&accountSupportsModelSync(activeRow)
      ? accountModelSyncHeaderButton(engine,activeId,activeRow)
      : '';
    pane.querySelector('.settings-pane-body').innerHTML=`<section id="accountPanel" class="account-panel" data-engine="${escapeHtml(engine)}" data-mode="${method}">${methods}
      <div class="account-note-bar" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap"><p class="quota-note" style="margin:0">${engine==='glm'?'智谱使用专属 API Key，无需终端登录。 ':''}${accountNote}</p><div style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;flex-shrink:0">${headerModelSyncBtn}${accountQuotaButton(engine, '↻ 刷新各号限额', true)}</div></div>
      ${workbuddyLoginHintBar}
      <div class="option-list" data-account-rows></div>
      <div class="account-edit-slot" data-account-edit-slot></div>
      ${method==='official'||supportsKey?add:''}
      <div data-account-key-slot></div>
      ${method==='key'&&supportsGateway?renderAccountGatewayForm(engine):''}</section>`;
    const panel=$('accountPanel');
    refreshAccountRows(panel,group);
    void loadEngineAccountQuotas(engine,false);
    if(method==='key'&&supportsKey)void openAccountKey(panel,group.active||'default',false).catch(err=>showToast(err.message));
    pane.scrollTop=scroll;
    if(entering)head.querySelector('button').focus({preventScroll:true});
    // 面板重绘后立即建立表单基线，避免刚渲染的账号表单被误判为未保存。
    captureSettingsBaselines($('settingsPane'));
    syncSettingsSaveBar();
  }

  function refreshAccountRows(panel,group){
    const {engine,mode}=panel.dataset;
    // 配额异步刷新只更新账号行；暂存行内表单，重绘后原样挂回，避免打断确认或编辑。
    const editSlot=panel.querySelector('#accountEditForm')?.closest?.('[data-account-row-edit-slot]');
    const editing=editSlot&&panel.contains(editSlot)?panel.querySelector('#accountEditForm'):null;
    const activeElement=editing&&document.activeElement&&editing.contains(document.activeElement)?document.activeElement:null;
    panel.querySelector('[data-account-rows]').innerHTML=renderAccountRows(engine,group,mode);
    if(editing){
      const accountId=editing.dataset.account;
      if(group.items.some(row=>row.id===accountId)){
        const slot=Array.from(panel.querySelectorAll('[data-account-row-edit-slot]')).find(el=>el.dataset.accountRowEditSlot===accountId);
        if(slot){
          editing.classList.add('is-restored');
          slot.append(editing);
          if(activeElement)activeElement.focus?.({preventScroll:true});
        }
      }else syncSettingsSaveBar();
    }
    syncAccountModelSyncButtons(panel,engine);
    const form=panel.querySelector('#accountKeyForm');
    const keepInitial=form?.dataset.account==='default' && group.items.length===0;
    if(form && !keepInitial && !group.items.some(row=>row.id===form.dataset.account))form.remove();
    else if(form)form.querySelector('strong').textContent=(keepInitial?'首个账号':accountName(engine,form.dataset.account))+' · 专属 API Key';
  }

  function renderAccountRows(engine,group,mode){
    // Key 与 OAuth 是两条独立状态：双模引擎即使已登录，也不能把“未配置 Key”显示成已配置。
    const authStatusHtml=(aq,row,rowName,isLoggedIn)=>{
      const hasKey=Boolean(aq?.has_key || row?.has_key || row?.has_api_key);
      const authMode=String(aq?.auth_mode || row?.auth_mode || '').trim();
      const oauthLoggedIn=isLoggedIn && (authMode==='oauth' || (!hasKey && authMode!=='api_key'));
      const keyTag=supportsAccountKey(engine)&&hasKey?'<span class="subtle-tag">已配置 Key</span>':'';
      const boundAccount=aq?.account || row?.auth_account || rowName || '';
      if(!isLoggedIn)return `${keyTag}<span class="subtle-tag">未登录</span>${aq?.note?` <small>${escapeHtml(aq.note)}</small>`:''}`;
      return `${keyTag}<span class="subtle-tag is-ok">${supportsAccountKey(engine)&&oauthLoggedIn?'已登录（OAuth）':'已登录'}</span>${aq?.plan?` <span class="plan-pill mono">${escapeHtml(aq.plan)}</span>`:''}${boundAccount?` <small class="mono">${escapeHtml(boundAccount)}</small>`:''}`;
    };
    if(!group?.items?.length){
      const loginBtn=mode==='official'
        ? `<div class="quota-actions"><button type="button" class="solid-btn is-sm" data-account-action="login" data-account-id="default">一键登录</button></div>`
        : '';
      const hint=mode==='key'
        ? (supportsAccountKey(engine)?'在下方填入专属 API Key 或添加账号，即可成为第一个账号。':'在下方挂载渠道或网关后，将自动成为当前引擎的第一个账号。')
        : '点击右侧一键登录，或在下方添加账号；首个登录或挂载的即为当前账号。';
      return `<div class="option-row account-row is-empty-account"><div class="opt-main"><strong>暂无已登录账号</strong><div class="opt-sub">${hint}</div></div>${loginBtn}</div>`;
    }
    // 格式化积分数值，保留整数原貌并收敛浮点尾差
    const fmtCredit=v=>{const n=Number(String(v).replace(/,/g,''));return Number.isFinite(n)?String(Math.round(n*100)/100):escapeHtml(String(v??0));};
    // WorkBuddy（国内/国际）积分模式在账号列表顶部汇总可用积分、容量与最近到期。
    const wbCreditsAccounts=isWorkbuddyEngineId(engine)
      ?(state.accountQuotas?.[engine]?.accounts||[]).filter(a=>a&&a.logged_in!==false&&!isWorkbuddyIntlFree(engine,a)&&a.credits_total!=null)
      :[];
    let creditsSummaryHtml='';
    if(wbCreditsAccounts.length){
      const totalAvail=wbCreditsAccounts.reduce((sum,a)=>sum+(parseQuotaNum(a.credits_total??a.credits)||0),0);
      const totalCap=wbCreditsAccounts.reduce((sum,a)=>sum+(parseQuotaNum(a.credits_capacity)||0),0);
      const nearest=wbCreditsAccounts.map(a=>nearestCreditExpiryMs(a)).filter(ms=>ms!=null).sort((a,b)=>a-b)[0];
      creditsSummaryHtml=`<div class="account-credits-summary mono" data-account-credits-summary="1">总可用积分 ${fmtCompactCredit(totalAvail)}${totalCap>0?` / 总额 ${fmtCompactCredit(totalCap)}`:''} · ${wbCreditsAccounts.length} 个账号${nearest!=null?` · 最近到期 ${escapeHtml(fmtShortCreditExpiry(nearest))}`:''}</div>`;
    }
    const renderedRows=group.items.map(row=>{
      const id=escapeHtml(row.id),active=row.active===true||(row.active==null&&row.id===group.active),binding=gatewayAccountBinding(engine,row.id);
      const meta=row.id==='default' && !binding ? defaultAccountMeta(engine) : null;
      // 账号名兜底：普通账号目录缺失时回退后端条目名，确保账号行始终可辨识。
      const rowName=accountName(engine,row.id) || row.name || row.id;
      // 同一登录身份重复绑定提醒：优先展示后端给出的冲突槽位名称。
      const duplicatePeers=(Array.isArray(row.duplicate_peers)?row.duplicate_peers:[])
        .map(name=>String(name||'').trim()).filter(Boolean);
      const duplicateBinding=row.duplicate_binding===true || duplicatePeers.length>0;
      const duplicateTag=duplicateBinding
        ? `<span class="subtle-tag is-warn" data-account-duplicate="1">与「${escapeHtml(duplicatePeers.join('、') || '其他账号')}」重复绑定</span>`
        : '';
      // 主模型账号锁命中当前账号时展示锁定标记与解锁入口。
      const locked=lockedMainAccount(engine)===row.id;
      const sourceTag=meta?.duplicate_of
        ? `<span class="subtle-tag">已收口至 ${escapeHtml(meta.duplicate_name || accountName(engine,meta.duplicate_of))}</span>`
        : meta?.provider_name ? '<span class="subtle-tag">本地配置</span>' : '';
      const action=(key,label,cls='')=>`<button type="button" class="soft-btn is-sm ${cls}" data-account-action="${key}" data-account-id="${id}">${label}</button>`;
      const bindingProvider=state.customProviders.find(p=>p.id===binding?.provider_id);
      const canRebind=binding && compatibleGatewayEngines(binding.protocol || bindingProvider?.protocol).some(([id])=>id!==engine);
      const d=state.gatewayBindModal;
      const inlineRebind=canRebind && d?.mode==='rebind' && d.from_engine===engine && d.from_account===row.id;
      const aq=(state.accountQuotas?.[engine]?.accounts||[]).find(a=>a.account_id===row.id);
      // 登录态优先采用配额接口结果，配额未返回时回退账号列表自带标记。
      const isLoggedIn = Boolean(aq ? aq.logged_in : row.logged_in);
      const isWb = isWorkbuddyEngineId(engine);
      const rowSite=row.site||aq?.site||(settingsUiWorkbuddyIntl(engine)?'International':'');
      const siteActive=false;
      const canBindExit=accountExitBindingSupported(engine,group);
      const rowExitId=canBindExit?String(row.exit_id||row.fixed_exit_id||aq?.exit_id||'').trim():'';
      const exitUsage=canBindExit?accountExitUsageMap(engine):{};
      const exitLimit=accountExitLimit(accountExitPolicy(engine,group));
      const siteTag=canBindExit && rowExitId
        ? `<span class="subtle-tag" data-account-exit="${escapeHtml(rowExitId)}" title="账号专属固定出口，登录/对话/子代理/配额/签到均走此 IP">出口 · ${escapeHtml(accountExitLabel(rowExitId))} (${Number(exitUsage[rowExitId]||0)}/${exitLimit||'—'})</span>`
        : '';
      let quotaStrip='', probeBtnHtml='';
      if(aq){
        // 状态栏：区分 Key 与 OAuth，并按引擎能力展示单账号即时查额入口。
        const statusHtml=authStatusHtml(aq,row,rowName,isLoggedIn);
        const intlFree=isWorkbuddyIntlFree(engine,aq);
        const canProbe=Boolean((aq.live_query_supported || engine==='agy') && aq.logged_in);
        const probeBusy=accountQuotaProbeFlights.has(`${engine}:${row.id}`);
        const probeBtn=canProbe
          ?` <button type="button" class="soft-btn is-sm" data-account-action="probe-engine-quota" data-account-id="${id}"${probeBusy?' disabled aria-busy="true"':''}>${probeBusy?'查询中…':'查此号配额'}</button>`:'';
        probeBtnHtml=probeBtn;
        // 限额条与积分信息：仅周期额度回退模式按周期额度展示；积分模式展示积分、分组与到期包
        const windowsHtml=Array.isArray(aq.windows)&&aq.windows.length
          ?renderQuotaWindowsHtml(aq.windows,aq.display_mode==='credits'&&!intlFree):'';
        let creditsHtml='';
        if(intlFree){
          const nums=freeQuotaNumbers(aq);
          const known=isWorkbuddyFreeQuotaKnown(aq);
          if(known){
            const remainTxt=nums.remain!=null?fmtCompactCredit(nums.remain):(nums.total!=null&&nums.used!=null?fmtCompactCredit(Math.max(0,nums.total-nums.used)):'—');
            const totalTxt=nums.total!=null?fmtCompactCredit(nums.total):'未知';
            const usedTxt=nums.used!=null?fmtCompactCredit(nums.used):'—';
            const resetSource=(Array.isArray(aq.windows)&&aq.windows.find(w=>w&&(w.kind==='free_quota'||w.reset_at_iso||w.reset_at)))||aq;
            const hasReset=quotaTimestamp(resetSource.reset_at)!=null||quotaTimestamp(resetSource.reset_at_iso)!=null||Boolean(resetSource.reset_text);
            const resetTxt=hasReset?fmtResetTime(resetSource,false):'';
            const pctTxt=nums.pct==null?'占比未知':`${nums.pct.toFixed(0)}%`;
            creditsHtml=`<div class="account-credits-line mono">周期额度 剩余 ${escapeHtml(remainTxt)} / 总量 ${escapeHtml(totalTxt)} · 已用 ${escapeHtml(usedTxt)} (${escapeHtml(pctTxt)})${resetTxt?` · ${escapeHtml(resetTxt)}`:''}</div>`;
          }else{
            creditsHtml=`<div class="account-credits-line mono">限额未知 / 待刷新</div>`;
          }
        }else{
          const creditsAvail=aq.credits_remaining??aq.credits_available??aq.credits_balance??aq.credits_left??((aq.display_mode==='credits'||settingsUiWorkbuddyFamily(engine))?aq.credits_total:aq.credits_used!=null?Math.max(0,Number(aq.credits_total)-Number(aq.credits_used)):0);
          const capNum=parseQuotaNum(aq.credits_capacity??aq.credits_total);
          const availNum=parseQuotaNum(creditsAvail);
          const usedNum=parseQuotaNum(aq.credits_used)??(capNum!=null&&availNum!=null?Math.max(0,capNum-availNum):null);
          const usedPct=parseQuotaNum(aq.credits_used_pct)??(capNum>0&&usedNum!=null?usedNum*100/capNum:null);
          const progressTxt=usedNum!=null?` · 已用 ${fmtCredit(usedNum)}${usedPct!=null?` (${Number(usedPct).toFixed(0)}%)`:''}`:(usedPct!=null?` · 已用 ${Number(usedPct).toFixed(0)}%`:'');
          creditsHtml=aq.credits_total!=null
            ?`<div class="account-credits-line mono">可用积分 ${fmtCredit(creditsAvail)} / 总额 ${fmtCredit(aq.credits_capacity??aq.credits_total)}${progressTxt}</div>`:'';
        }
        // 容量推算行
        const forecasts=(aq.forecasts||[]).filter(f=>f.est_limit_tokens>0);
        const capHtml=forecasts.length
          ?`<div class="account-cap-line mono">${forecasts.map(f=>`${f.window==='5h'?'5h':'周'}容量上限 ≈ ${fmtTokens(f.est_limit_tokens)}（预计余 ${fmtTokens(f.est_remaining_tokens||0)}）`).join(' · ')}</div>`:'';
        const groupsHtml=intlFree?'':renderCreditGroupsHtml(aq);
        const expiryHtml=intlFree?'':renderCreditExpiries(aq);
        const nearestExpiryHtml=intlFree?'':renderNearestCreditExpiryNote(aq);
        quotaStrip=`<div class="account-quota-strip"><div class="account-quota-status">${statusHtml}</div>${windowsHtml}${creditsHtml}${groupsHtml}${expiryHtml}${nearestExpiryHtml}${capHtml}</div>`;
      }else if(isWb||supportsAccountKey(engine)){
        // 配额未返回时也保留 Key/OAuth 状态，避免双模账号在慢请求期间被误展示。
        const statusHtml=authStatusHtml(aq,row,rowName,isLoggedIn);
        quotaStrip=`<div class="account-quota-strip"><div class="account-quota-status">${statusHtml}</div></div>`;
      }
      const loginHint=isWb?workbuddyLoginHintFor(state.engines?.find(e=>e&&e.id===engine)||{id:engine},row.id):'';
      // 按引擎配置的 rebind 能力展示一步「换绑」：清理旧凭据后直接重新登录。
      const rebindCfg=(workbuddyEngineSpec(engine)?.rebind && typeof workbuddyEngineSpec(engine).rebind==='object') ? workbuddyEngineSpec(engine).rebind : {};
      const rebindAllowed=rebindCfg.enabled===true && (row.id!=='default' || rebindCfg.allow_default===true);
      const oneStepRebind=rebindAllowed && isLoggedIn;
      const loginBtnHtml=mode==='official'&&!binding
        ? (oneStepRebind
          ? `<button type="button" class="soft-btn is-sm${row.duplicate_binding?' is-accent':''}" data-account-action="rebind" data-account-id="${id}" title="清理当前槽位旧登录凭据并重新打开授权终端">换绑</button>`
          : `<button type="button" class="soft-btn is-sm" data-account-action="login" data-account-id="${id}"${loginHint?` title="${escapeHtml(loginHint)}"`:''}>登录</button>`)
        : '';
      const logoutBtnHtml=mode==='official'&&!binding&&isLoggedIn&&engine!=='glm'
        ? action('logout','退出登录','is-danger')
        : '';
      const badgeHtml=active
        ? '<span class="subtle-tag is-ok">当前使用</span>'
        : (siteActive?'<span class="subtle-tag is-accent" data-site-default-badge="1">本站点默认</span>':'');
      const rowCooldowns=Array.isArray(row.cooldowns)?row.cooldowns.filter(Boolean):[];
      // 账号管理行区分整号冷却（阻塞全部模型）与仅部分模型冷却，后者不标红整行。
      const accountBlocked=rowCooldowns.length?rowCooldowns.some(cd=>accountCooldownIsAccount(engine,cd)):Boolean(row.rate_limited);
      const partialLimited=rowCooldowns.length>0&&!accountBlocked;
      const rateLimited=accountBlocked;
      // 行内保留具体受限模型明细（模型名、重置时间与原因）。
      const cooldownHtml=typeof window!=='undefined' && typeof window.__tailaiRenderCooldownBadges==='function'
        ? window.__tailaiRenderCooldownBadges(row.cooldowns) : '';
      const tokenUsageHtml=typeof window!=='undefined' && typeof window.__tailaiRenderAccountTokenUsage==='function'
        ? window.__tailaiRenderAccountTokenUsage(row.token_usage) : '';
      const keyBtnHtml=mode==='key'&&supportsAccountKey(engine)?action('key','配置 / 更换 Key'):'';
      const switchBtnHtml=active?'':action('switch','切换到此账号','is-accent');
      const rebindBtnHtml=canRebind?`<button type="button" class="soft-btn is-sm is-accent" data-gw-action="rebind" data-provider="${escapeHtml(binding.provider_id)}" data-engine="${escapeHtml(engine)}" data-account="${id}">换绑</button>`:'';
      const unbindBtnHtml=binding?`<button type="button" class="soft-btn is-sm" data-gw-action="unbind" data-engine="${escapeHtml(engine)}" data-account="${id}">解绑</button>`:'';
      const unlockBtnHtml=locked?`<button type="button" class="soft-btn is-sm" data-account-action="unlock" data-account-id="${id}">解锁</button>`:'';
      const removeBtnHtml=!binding&&id!=='default'?action('remove','移除','is-danger'):'';
      const canSyncModels=accountSupportsModelSync(row);
      const modelSyncBusy=accountModelSyncFlights.has(`${engine}:${row.id}`);
      const modelSyncHint=formatAccountModelSyncHint(row);
      const refreshModelsBtnHtml=canSyncModels
        ? `<button type="button" class="soft-btn is-sm" data-account-action="refresh-models" data-account-id="${id}" title="${escapeHtml(modelSyncHint)}" style="white-space:nowrap;min-width:70px"${modelSyncBusy?' disabled aria-busy="true"':''}>${modelSyncBusy?'拉取中…':'拉取模型'}</button>`
        : '';
      // 主区最多两个动作：优先登录 / 配置 Key，其次切换；其余能力全部进入单行更多菜单。
      const primaryActions=binding
        ? [...(active?[rebindBtnHtml]:[switchBtnHtml,rebindBtnHtml])]
        : [loginBtnHtml,keyBtnHtml,switchBtnHtml].filter(Boolean).slice(0,2);
      const moreActions=[
        probeBtnHtml,
        refreshModelsBtnHtml,
        ...(binding?[rebindBtnHtml,unbindBtnHtml,keyBtnHtml]:[]),
        loginBtnHtml,logoutBtnHtml,keyBtnHtml,switchBtnHtml,unlockBtnHtml,
        action('rename',canBindExit?'改名 / 出口':'改名'),removeBtnHtml
      ].filter(html=>html && !primaryActions.includes(html)).join('');
      const moreHtml=moreActions
        ? `<details class="acct-row-more-wrap"><summary class="acct-row-more-btn" aria-label="更多操作">⋯</summary><div class="acct-row-more-menu" role="group" aria-label="账号更多操作">${moreActions}</div></details>`
        : '';
      const html=`<div class="option-row account-row${rateLimited?' acct-rate-limited':''}${partialLimited?' acct-partial-limited':''}" data-account-row-id="${id}" data-account-row-site="${escapeHtml(rowSite)}"><div class="opt-main"><strong>${escapeHtml(rowName)}</strong> ${siteTag} ${duplicateTag} ${locked?'<span class="acct-lock-badge">已锁定</span>':''} ${binding ? `<span class="gw-chip gw-binding">网关 · ${escapeHtml(binding.provider_name)}</span>` : sourceTag} ${badgeHtml}</div><div class="quota-actions">
        ${primaryActions.join('')}${moreHtml}</div><div class="account-row-edit-slot" data-account-row-edit-slot="${id}"></div>${quotaStrip}${cooldownHtml}${tokenUsageHtml}${inlineRebind?renderGatewayBindForm(bindingProvider || {id:binding.provider_id,protocol:binding.protocol || 'openai',models:binding.models || [binding.model].filter(Boolean)},d):''}</div>`;
      return {id: row.id, site: rowSite, active, siteActive, html};
    });
    return `${creditsSummaryHtml}${renderedRows.map(r=>r.html).join('')}`;
  }

  // 账号动态模型拉取：按引擎 + 账号单飞，支持原生动态探测引擎与网关/API 渠道挂载账号。
  const accountModelSyncFlights = new Map();
  function accountSupportsModelSync(row) {
    return Boolean(row && row.model_sync && row.model_sync.supported);
  }
  function formatAccountModelSyncHint(row) {
    const sync = row?.model_sync;
    if (sync?.synced_today) {
      let timeText = '';
      if (Number(sync.last_synced_at) > 0) {
        try {
          timeText = ' ' + new Date(Number(sync.last_synced_at) * 1000).toLocaleTimeString('zh-CN', {
            hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai',
          });
        } catch (_) {}
      }
      const countText = sync.model_count != null ? `（共 ${sync.model_count} 个）` : '';
      return `今日${timeText}已同步模型${countText}，点击重新拉取`;
    }
    return '拉取该账号最新模型列表';
  }
  function accountModelSyncHeaderButton(engine,accountId,row) {
    const key = `${engine}:${accountId}`;
    const busy = accountModelSyncFlights.has(key);
    const hint = formatAccountModelSyncHint(row);
    return `<button type="button" class="soft-btn is-sm" data-account-action="refresh-models" data-account-id="${escapeHtml(accountId)}" data-header-model-sync="1" title="${escapeHtml(hint)}" style="white-space:nowrap;min-width:86px"${busy?' disabled aria-busy="true"':''}>${busy?'拉取中…':'↻ 拉取模型'}</button>`;
  }
  function syncAccountModelSyncButtons(panel,engine) {
    if (!panel?.isConnected || panel.dataset.engine !== engine) return;
    const group = engineGroup(engine);
    const activeId = group?.active || group?.items?.[0]?.id || '';
    const activeRow = (group?.items || []).find(item => item && item.id === activeId) || null;
    for (const btn of panel.querySelectorAll?.('[data-header-model-sync="1"]') || []) {
      const targetId = activeId || btn.dataset.accountId || '';
      const busy = accountModelSyncFlights.has(`${engine}:${targetId}`);
      btn.dataset.accountId = targetId;
      btn.disabled = busy;
      if (busy) btn.setAttribute('aria-busy', 'true');
      else btn.removeAttribute('aria-busy');
      btn.textContent = busy ? '拉取中…' : '↻ 拉取模型';
      btn.title = formatAccountModelSyncHint(activeRow);
    }
  }
  function refreshAccountModels(engine,account,panel) {
    const accountId = String(account || engineGroup(engine).active || 'default').trim();
    const key = `${engine}:${accountId}`;
    const previous = accountModelSyncFlights.get(key);
    if (previous) return previous;
    const flight = apiFetch(accountUrl(engine) + '/refresh-models', {
      method: 'POST',
      silent: true,
      body: JSON.stringify({ account: accountId, force: true }),
    }).then(res => {
      if (res?.group) {
        const group = accountGroupFromResponse(res.group, engine);
        (state.engineAccounts ||= {})[engine] = group;
      }
      if (typeof applyGatewayResult === 'function') {
        applyGatewayResult(res, { resetModel: false, clearUsage: false });
      }
      if (typeof syncControlsUI === 'function') syncControlsUI();
      if (panel?.isConnected && panel.dataset.engine === engine) {
        refreshAccountRows(panel, engineGroup(engine));
      } else {
        refreshAuthAccounts(engine);
      }
      const added = Number(res?.added_count || 0);
      const count = Number(res?.count || (res?.models || []).length || 0);
      showToast(added > 0
        ? `已拉取 ${count} 个模型（新增 ${added} 个）`
        : `模型列表已是最新（共 ${count} 个模型）`, 2400);
      return res;
    }).catch(err => {
      showToast(err?.message || '拉取模型失败，请稍后重试', 3600);
      return null;
    }).finally(() => {
      if (accountModelSyncFlights.get(key) === flight) accountModelSyncFlights.delete(key);
      if (panel?.isConnected && panel.dataset.engine === engine) {
        refreshAccountRows(panel, engineGroup(engine));
        syncAccountModelSyncButtons(panel, engine);
      }
    });
    accountModelSyncFlights.set(key, flight);
    if (panel?.isConnected && panel.dataset.engine === engine) {
      refreshAccountRows(panel, engineGroup(engine));
      syncAccountModelSyncButtons(panel, engine);
    }
    return flight;
  }

  // 单账号即时查额按引擎 + 账号单飞，不同账号可并行；结果直接回写账号行与主卡片。
  const accountQuotaProbeFlights = new Map();
  function isNotFoundError(err) {
    return Number(err?.status ?? err?.response?.status ?? err?.statusCode) === 404;
  }
  function probeAccountQuota(engine,account,panel) {
    const accountId=String(account || '').trim(), key=`${engine}:${accountId}`;
    const previous=accountQuotaProbeFlights.get(key);
    if(previous)return previous;
    const payload={account:accountId};
    if(engine==='agy'){
      const model=typeof selectedAgyQueryModel==='function'?selectedAgyQueryModel():'';
      if(model)payload.model=model;
    }
    const request=path=>apiFetch(path,{method:'POST',silent:true,body:JSON.stringify(payload)});
    const flight=request(`/api/usage/${encodeURIComponent(engine)}/quota-query`)
      .catch(err=>{
        if(engine!=='agy'||!isNotFoundError(err))throw err;
        return request('/api/usage/agy-query');
      }).then(res=>{
        const quota=res?.quota || res?.account_quota || (res && typeof res==='object' && ('logged_in' in res || 'windows' in res || 'display_mode' in res) ? res : null);
        if(!quota)throw new Error(res?.error || '未收到配额数据');
        if(res?.ok===false)throw new Error(res.error || '额度查询失败');
        if(typeof syncEngineAccountQuota === 'function')syncEngineAccountQuota(engine,{...quota,engine},accountId);
        if(state.usageCache)state.usageCache={...state.usageCache};
        persistUsageSnapshot();
        refreshOverview();
        if(typeof redrawUsageView==='function')redrawUsageView();
        if(panel?.isConnected&&panel.dataset.engine===engine)refreshAccountRows(panel,engineGroup(engine));
        showToast('已更新该账号配额');
        return true;
      }).catch(err=>{
        if(typeof syncEngineAccountQuota === 'function')syncEngineAccountQuota(engine,{engine,stale:true,error:err.message || '额度查询失败'},accountId);
        if(state.usageCache)state.usageCache={...state.usageCache};
        persistUsageSnapshot();
        if(panel?.isConnected&&panel.dataset.engine===engine)refreshAccountRows(panel,engineGroup(engine));
        showToast(err.message || '额度未更新，请稍后重试');
        return false;
      }).finally(()=>{
        if(accountQuotaProbeFlights.get(key)===flight)accountQuotaProbeFlights.delete(key);
        if(panel?.isConnected&&panel.dataset.engine===engine)refreshAccountRows(panel,engineGroup(engine));
      });
    accountQuotaProbeFlights.set(key,flight);
    if(panel?.isConnected&&panel.dataset.engine===engine)refreshAccountRows(panel,engineGroup(engine));
    return flight;
  }

  async function handleAccountAction(panel,button){
    const engine=panel.dataset.engine,{accountId:id,accountAction:action}=button.dataset;
    if(action==='refresh-quotas'){
      await loadEngineAccountQuotas(engine,true);
      return;
    }
    if(action==='probe-engine-quota'||action==='probe-agy'){
      await probeAccountQuota(engine,id,panel);
      return;
    }
    if(action==='refresh-models'){
      await refreshAccountModels(engine,id,panel);
      return;
    }
    // 一键解锁：清除该引擎主模型锁后立即重绘账号行，去掉徽标与解锁按钮并同步浮层/用量页。
    if(action==='unlock'){
      unlockModelAccount(engine);
      refreshAccountRows(panel,engineGroup(engine));
      return;
    }
    if(action==='login'){
      if(isWorkbuddyEngineId(engine)){
        const site=workbuddyAccountSite(engine,id);
        state.workbuddyLoginTarget={engine,account:id,site:site||''};
        const hint=workbuddyLoginHintFor(state.engines?.find(row=>row&&row.id===engine)||{id:engine},id);
        syncWorkbuddyLoginHintBar(panel,engine,hint);
        // 终端抽屉会关闭设置面板，额外弹出 Toast 保证切入终端后仍能立即看到站点专属登录提示。
        if(hint&&typeof showToast==='function')showToast(hint,6500);
      }
      state.returnAccountPanel=engine;loginEngineInPty(engine,id);return;
    }
    // 一步换绑：清理旧槽位授权与本地配额缓存，随后直接打开终端重新登录。
    if(action==='rebind'){
      button.disabled=true;
      try{
        const data=await apiFetch(accountUrl(engine)+'/rebind',{method:'POST',body:JSON.stringify({account:id})});
        const group=accountGroupFromResponse(data,engine);
        (state.engineAccounts ||= {})[engine]=group;
        void invalidateAccountUsage(engine,id,{removeAccount:true,refresh:false});
        if (typeof refreshEngineQuotaCard === 'function') void refreshEngineQuotaCard(engine);
        else if (typeof queryEngineQuota === 'function') void queryEngineQuota(engine);
        if (typeof loadEngineAccountQuotas === 'function') void loadEngineAccountQuotas(engine, true, false);
        if(typeof syncControlsUI==='function')syncControlsUI();
        if(panel?.isConnected && panel.querySelector?.('[data-account-rows]'))refreshAccountRows(panel,engineGroup(engine));
        else refreshAuthAccounts(engine);
        let toastText;
        if(settingsUiWorkbuddyIntl(engine)){
          toastText='已清理旧登录态，登录新国际站账号请复制链接到无痕窗口打开';
        }else if(isWorkbuddyEngineId(engine)){
          toastText='已清理旧登录态，请在终端中重新扫码登录';
        }else{
          toastText='已清理旧登录态，请在终端中重新登录';
        }
        if(data?.has_api_key===true){
          toastText+='；该槽位仍配置了 API Key，请同时前往 Key 配置中清理';
        }
        showToast(toastText);
        if(isWorkbuddyEngineId(engine)){
          const site=workbuddyAccountSite(engine,id);
          state.workbuddyLoginTarget={engine,account:id,site:site||''};
        }
        state.returnAccountPanel=engine;
        loginEngineInPty(engine,id);
      }catch(err){
        showToast(err?.message || '换绑失败，请稍后重试');
      }finally{
        button.disabled=false;
      }
      return;
    }
    if(action==='set_site'){
      await mutateAccount(engine,'set_site',id,'',button.dataset.site||'');
      return;
    }
    if(action==='key'){await openAccountKey(panel,id);return;}
    if(action==='clear-key'){
      button.hidden=true;button.form.querySelector('[data-clear-key]').hidden=false;return;
    }
    if(action==='rename'||action==='remove'||action==='logout'){
      // 同时只保留一张账号卡片的行内表单；按数据集逐项匹配，避免账号 ID 的特殊字符影响选择器。
      panel.querySelector('#accountEditForm')?.remove?.();
      const slot=Array.from(panel.querySelectorAll('[data-account-row-edit-slot]')).find(el=>el.dataset.accountRowEditSlot===id)
        || panel.querySelector('[data-account-edit-slot]');
      const rename=action==='rename';
      const row=engineGroup(engine).items.find(item=>item.id===id);
      const aq=(state.accountQuotas?.[engine]?.accounts||[]).find(item=>item.account_id===id);
      const name=rename ? row?.name || '' : accountName(engine,id);
      const currentExit=rename && accountExitBindingSupported(engine) ? (row?.exit_id || row?.fixed_exit_id || aq?.exit_id || '') : '';
      const exitField=rename && accountExitBindingSupported(engine)
        ? `<div style="margin-top:8px"><span class="field-label">固定出口 IP${accountExitLimit(accountExitPolicy(engine))?`（单 IP 最多 ${accountExitLimit(accountExitPolicy(engine))} 个账号）`:''}</span>${accountExitSelectorHtml(engine,currentExit, {allowAuto:!accountExitPolicy(engine).enabled, excludeAccountId:id})}</div>`
        : '';
      const editPrompt=action==='logout'
        ? `<p class="quota-note account-inline-confirm-desc">退出「${escapeHtml(name)}」的登录状态？本地授权凭据将安全归档到回收站，保留账号槽位、会话记录与配置，后续可随时重新登录。</p>`
        : `<p class="quota-note account-inline-confirm-desc">移除「${escapeHtml(name)}」？账号目录会移到回收站；若它正在使用，将自动切换到剩余账号。</p>`;
      const confirmTitle=action==='logout'?`确认退出「${escapeHtml(name)}」的登录状态？`:`确认移除「${escapeHtml(name)}」？`;
      const dangerHead=`<div class="account-inline-confirm-head"><svg class="account-inline-confirm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg><strong>${confirmTitle}</strong></div>`;
      const submitLabel=action==='rename'?'保存':action==='logout'?'确认退出':'确认移除';
      const confirmClass=rename?'account-inline-confirm is-inline-edit':'account-inline-confirm is-danger-confirm';
      slot.innerHTML=`<form id="accountEditForm" class="${confirmClass}" data-action="${action}" data-account="${escapeHtml(id)}">
        ${rename?`<label><span class="field-label">修改账号备注</span><input name="account_label" class="clean-input" maxlength="48" value="${escapeHtml(name)}" required autocomplete="off"></label>${exitField}`:`${dangerHead}${editPrompt}`}
        <div class="quota-actions account-inline-confirm-actions"><button type="submit" class="${rename?'solid-btn':'solid-btn is-danger-solid'}">${submitLabel}</button><button type="button" class="soft-btn" data-cancel-account-edit="1">取消</button></div></form>`;
      const form=slot.querySelector('#accountEditForm');
      form.querySelector(rename?'input':'[data-cancel-account-edit]').focus({preventScroll:true});
      const rect=form.getBoundingClientRect();
      if(rect.top<16||rect.bottom>window.innerHeight-16||(rect.top+rect.bottom)/2<window.innerHeight*.2||(rect.top+rect.bottom)/2>window.innerHeight*.8){
        if(typeof scrollChildIntoContainer==='function')scrollChildIntoContainer(null,form,{block:'nearest'});
        else form.scrollIntoView?.({block:'nearest',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
      }
      // 仅同步新渲染的编辑表单基线，避免把同页其他表单的未保存输入误标为已保存。
      captureSettingsBaselines(slot);
      syncSettingsSaveBar();
      return;
    }
    if(action==='switch')await mutateAccount(engine,action,id);
  }

  async function mutateAccount(engine,action,id,name,site,exitId){
    const body={account:id};
    if(action==='rename'){
      body.name=name;
      // 改名表单同时支持调整固定出口 IP 与站点，无需删号重建。
      if(isWorkbuddyEngineId(engine) && site!==undefined)body.site=site||'';
      if(exitId!==undefined)body.exit_id=exitId||'';
    }
    if(action==='set_site'){
      body.account_id=id;
      body.site=site||'';
    }
    if(action==='set_exit'){
      body.account_id=id;
      body.exit_id=exitId||'';
    }
    // 切换/移除账号时带上当前主引擎，后端据此判断是否需要反向同步子代理账号
    if(action==='switch'||action==='remove')body.main_engine=state.selectedEngine || '';
    if(action==='logout'){
      const logoutName=accountName(engine,id)||id;
      const data=await apiFetch(accountUrl(engine)+'/logout',{method:'POST',body:JSON.stringify(body)});
      const group=accountGroupFromResponse(data,engine);
      (state.engineAccounts ||= {})[engine]=group;
      void invalidateAccountUsage(engine,id,{removeAccount:true,refresh:false});
      const panel=$('accountPanel');
      panel?.querySelector?.('#accountEditForm')?.remove?.();
      panel?.querySelector?.('[data-account-edit-slot]')?.replaceChildren?.();
      if(panel?.isConnected && panel.querySelector?.('[data-account-rows]'))refreshAccountRows(panel,engineGroup(engine));
      else refreshAuthAccounts(engine);
      if(typeof syncControlsUI==='function')syncControlsUI();
      const refreshRes=await apiFetch('/api/engines/refresh',{method:'POST',silent:true}).catch(()=>null);
      // applyGatewayResult 定义于 90_events_init.js，内部调用 replaceEngines 回写 state.engines 与引擎就绪状态。
      if(refreshRes?.engines){
        applyGatewayResult(refreshRes,{resetModel:false,clearUsage:false});
        syncControlsUI();
      }
      // 外部 CLI 登录态来自发现摘要，登出后需刷新 bootstrap 才能同步卡片状态。
      if(String(engine).startsWith('ext:') && typeof loadBootstrap==='function')await loadBootstrap().catch(()=>null);
      refreshAuthAccounts(engine);
      if (typeof refreshEngineQuotaCard === 'function') await refreshEngineQuotaCard(engine);
      else if (typeof queryEngineQuota === 'function') await queryEngineQuota(engine);
      else if (typeof refreshUsageView === 'function') await refreshUsageView(true,false,true);
      if (typeof loadEngineAccountQuotas === 'function') await loadEngineAccountQuotas(engine, true, false);
      showToast(data.has_api_key
        ? '已退出本地登录态；该账号仍配置有专属 API Key，如需停用请在密钥设置中清除'
        : data.logout_archived===false
          ? '该账号当前无本地登录凭据'
          : `已退出「${logoutName}」登录`);
      return;
    }
    const previous=engineGroup(engine).active;
    const data=await apiFetch(accountUrl(engine)+'/'+action,{method:'POST',body:JSON.stringify(body)});
    // 仅删除会移除账号及其旧冷却；switch 必须保留目标账号的真实 429。
    // 后续 accountChanged 会继续标脏并刷新。
    if(action==='remove')invalidateAccountUsage(engine,id,{removeAccount:true,refresh:false});
    // switch 即使 previous === data.active（历史错位）也必须进入 accountChanged 触发反向同步
    if(action==='switch'||action==='remove'||previous!==data.active)
      accountChanged(engine,data,{syncSubagentFromSwitch:action==='switch'||action==='remove',removedAccount:action==='remove'?id:''});
    else{
      (state.engineAccounts ||= {})[engine] = accountGroupFromResponse(data,engine);
      if(action==='rename'||action==='set_site'||action==='set_exit'){
        // 改名/改出口后同步内存配额列表的账号备注与出口，避免配额页与账号页显示旧信息
        const acctList=state.accountQuotas?.[engine]?.accounts;
        const row=Array.isArray(acctList)?acctList.find(a=>a.account_id===id):null;
        if(row){
          if(action==='rename')row.account_label=accountName(engine,id);
          if(isWorkbuddyEngineId(engine) && site!==undefined)row.site=site||'';
          if(exitId!==undefined)row.exit_id=exitId||'';
        }
        if(isWorkbuddyEngineId(engine) && state.workbuddyLoginTarget?.account===id && site!==undefined){
          state.workbuddyLoginTarget={...state.workbuddyLoginTarget,site:site||''};
        }
        if(action==='set_site'||action==='set_exit'||site!==undefined){
          void invalidateAccountUsage(engine,id,{refresh:false});
          if (typeof refreshEngineQuotaCard === 'function') void refreshEngineQuotaCard(engine);
          else if (typeof queryEngineQuota === 'function') void queryEngineQuota(engine);
        }
        else invalidateUsageSnapshot({refresh:false});
        if(typeof redrawUsageView==='function'&&usageVisible())redrawUsageView();
        syncControlsUI();
      }
      refreshAuthAccounts(engine);
      const panel=$('accountPanel');
      if(accountExitBindingSupported(engine) && panel?.isConnected){
        const exitSlot=panel.querySelector('[data-account-exit-slot]');
        if(exitSlot)exitSlot.innerHTML=accountExitSelectorHtml(engine,'', {allowAuto:!accountExitPolicy(engine).enabled});
      }
    }
    showToast(action==='rename'?'账号设置已更新':action==='set_exit'?'账号固定出口已更新':action==='set_site'?'账号站点已更新':action==='remove'?'账号已移除':'已切换到 '+accountName(engine,id)+'，下次任务生效');
  }

  let accountKeyRequest;
  function normalizeAccountKeyConfig(engine,account,raw,legacy=false){
    const response=raw && typeof raw==='object'?raw:{};
    const nested=response.state && typeof response.state==='object'?response.state
      :(response.config && typeof response.config==='object'?response.config
      :[response.glm_config,response.kimi_config].find(item=>item && typeof item==='object') || null);
    const config=nested?{...nested,...response}:response;
    const hasKey=config.has_key===true;
    const loggedIn=typeof config.logged_in==='boolean'?config.logged_in:(hasKey || config.auth_mode==='api_key');
    const authMode=String(config.auth_mode || (hasKey?'api_key':(loggedIn?'oauth':'none'))).trim();
    const options=config.options && typeof config.options==='object'&&!Array.isArray(config.options)?{...config.options}:{};
    // 旧 GLM key-config 只有顶层 site，兼容回填到选项表。
    if(legacy && engine==='glm' && options.site===undefined && config.site)options.site=config.site;
    const legacySchema=engine==='glm'?[{key:'site',label:'站点',type:'select',options:[
      {value:'cn',label:'国内站'},{value:'intl',label:'国际站'}
    ]}]:[];
    const optionSchema=Array.isArray(config.option_schema)?config.option_schema:(legacy?legacySchema:[]);
    const dualMode=engine==='kimi';
    return {
      supported:config.supported!==false,
      account:config.account || account,
      has_key:hasKey,
      masked_key:String(config.masked_key || ''),
      logged_in:loggedIn,
      auth_mode:authMode,
      can_clear:typeof config.can_clear==='boolean'?config.can_clear:hasKey,
      options,
      option_schema:optionSchema,
      hint:String(config.hint || (dualMode?'同时配置 API Key 与本地 OAuth 时，优先使用 API Key':'')),
      default_account_meta:config.default_account_meta
    };
  }
  async function fetchAccountKeyConfig(engine,account){
    const encodedEngine=encodeURIComponent(engine),encodedAccount=encodeURIComponent(account);
    try{
      const raw=await apiFetch(`/api/engine-accounts/${encodedEngine}/${encodedAccount}/api-key`);
      return normalizeAccountKeyConfig(engine,account,raw,false);
    }catch(err){
      if(!isNotFoundError(err))throw err;
      const raw=await apiFetch(`/api/engine-accounts/${encodedEngine}/${encodedAccount}/key-config`);
      return normalizeAccountKeyConfig(engine,account,raw,true);
    }
  }
  function accountKeyOptionFields(config){
    return (config.option_schema || []).map(field=>{
      const key=String(field?.key || '').trim();
      if(!key)return '';
      const label=String(field.label || key), type=String(field.type || 'text').toLowerCase();
      const value=config.options?.[key] ?? '';
      if(type==='select'){
        const choices=(Array.isArray(field.options)?field.options:[]).map(item=>{
          const option=item && typeof item==='object'?item:{value:item,label:item};
          return `<option value="${escapeHtml(String(option.value ?? ''))}"${String(option.value)===String(value)?' selected':''}>${escapeHtml(String(option.label ?? option.value ?? ''))}</option>`;
        }).join('');
        return `<label><span class="field-label">${escapeHtml(label)}</span><select name="${escapeHtml(key)}" data-key-option="${escapeHtml(key)}" class="clean-input">${choices}</select></label>`;
      }
      return `<label><span class="field-label">${escapeHtml(label)}</span><input name="${escapeHtml(key)}" data-key-option="${escapeHtml(key)}" class="clean-input" type="text" value="${escapeHtml(String(value))}" autocomplete="off"></label>`;
    }).join('');
  }
  function accountKeyStatusText(config){
    const parts=[config.has_key?`已配置 Key${config.masked_key?` · ${config.masked_key}`:''}`:'未配置 Key'];
    parts.push(config.logged_in?(config.auth_mode==='oauth'?'已登录（OAuth）':'已登录'):'未登录');
    return parts.join(' · ');
  }
  async function openAccountKey(panel,account,focus=true){
    const engine=panel.dataset.engine, request=accountKeyRequest=Symbol();
    const config=await fetchAccountKeyConfig(engine,account);
    const isInitial=account==='default' && engineGroup(engine).items.length===0;
    if(request!==accountKeyRequest||!accountPanelVisible(panel)||(!isInitial&&!engineGroup(engine).items.some(row=>row.id===account)))return;
    syncDefaultAccountMeta(config.default_account_meta);
    const slot=panel.querySelector('[data-account-key-slot]');
    if(!config.supported){
      slot.innerHTML=`<p class="quota-note">当前引擎不支持账号级 API Key 配置。</p>`;
      return;
    }
    slot.innerHTML=`<form id="accountKeyForm" class="custom-form-box" data-account="${escapeHtml(account)}" data-engine="${escapeHtml(engine)}">
      <strong>${escapeHtml(isInitial?'首个账号':accountName(engine,account))} · 专属 API Key</strong>
      <p class="quota-note" data-account-key-status="1">${escapeHtml(accountKeyStatusText(config))}</p>
      ${config.hint?`<p class="quota-note">${escapeHtml(config.hint)}</p>`:''}
      ${accountKeyOptionFields(config)}
      <label><span class="field-label">${config.has_key?'已配置 · 输入新 Key 可替换':'输入专属 API Key'}</span><input name="api_key" class="clean-input mono" type="password" autocomplete="new-password" placeholder="${escapeHtml(config.masked_key||'API Key')}" required></label>
      <div class="quota-actions"><button type="submit" class="solid-btn">保存密钥</button>${config.can_clear?`<button type="button" class="soft-btn is-danger" data-account-action="clear-key" data-account-id="${escapeHtml(account)}">清除密钥</button><button type="submit" formnovalidate class="soft-btn is-danger" data-clear-key="1" hidden>确认清除</button>`:''}</div></form>`;
    const form=slot.querySelector('form');
    // 保留未在 schema 中出现的兼容选项，保存时一并回传。
    form.accountKeyOptions={...config.options};
    if(focus)form.querySelector('input[type="password"]').focus();
    // 仅同步新渲染的 Key 表单基线，保留同页其他表单的脏状态。
    captureSettingsBaselines(slot);
    syncSettingsSaveBar();
  }

  function applyAccountKeyMutation(engine,account,res){
    const response=res && typeof res==='object'?res:{};
    syncDefaultAccountMeta(response.default_account_meta);
    if(response.engine_accounts)state.engineAccounts=response.engine_accounts;
    const keyState=normalizeAccountKeyConfig(engine,account,response,true);
    const hasKeyState=['has_key','logged_in','auth_mode','state','config','glm_config','kimi_config']
      .some(key=>response[key]!==undefined);
    const row=engineGroup(engine).items.find(item=>item.id===account);
    if(row && hasKeyState){
      row.has_key=keyState.has_key;
      row.has_api_key=keyState.has_key;
      row.logged_in=keyState.logged_in;
      row.auth_mode=keyState.auth_mode;
    }
    if(response[engine+'_config'])state[engine+'Config']=response[engine+'_config'];
    else if(hasKeyState)state[engine+'Config']=keyState;
    if(response.engines)replaceEngines(response.engines);
    return keyState;
  }

  async function saveAccountKey(form,clear=false){
    const {account,engine}=form.dataset, fields=form.elements, panel=$('accountPanel');
    const options={...(form.accountKeyOptions || {})};
    for(const field of form.querySelectorAll('[data-key-option]'))options[field.name]=field.value;
    const apiKey=fields.api_key.value.trim();
    if(!clear && (!apiKey || apiKey==='__CLEAR__')){showToast(apiKey==='__CLEAR__'?'请使用「清除密钥」按钮':'请输入 API Key');return false;}
    const encodedEngine=encodeURIComponent(engine),encodedAccount=encodeURIComponent(account);
    const keyUrl=`/api/engine-accounts/${encodedEngine}/${encodedAccount}/api-key`;
    const legacyUrl='/api/providers/'+encodedEngine+'-key';
    let res;
    if(clear){
      try{
        res=await apiFetch(keyUrl,{method:'DELETE'});
      }catch(err){
        if(!isNotFoundError(err))throw err;
        res=await apiFetch(legacyUrl,{method:'POST',body:JSON.stringify({account,api_key:'__CLEAR__'})});
      }
    }else{
      try{
        res=await apiFetch(keyUrl,{method:'PUT',body:JSON.stringify({api_key:apiKey,options})});
      }catch(err){
        if(!isNotFoundError(err))throw err;
        const legacyBody={account,api_key:apiKey};
        if(engine==='glm'&&options.site)legacyBody.site=options.site;
        res=await apiFetch(legacyUrl,{method:'POST',body:JSON.stringify(legacyBody)});
      }
    }
    applyAccountKeyMutation(engine,account,res);
    fields.api_key.value='';
    void invalidateAccountUsage(engine,account,{refresh:false});
    if (typeof refreshEngineQuotaCard === 'function') void refreshEngineQuotaCard(engine);
    else if (typeof queryEngineQuota === 'function') void queryEngineQuota(engine);
    syncControlsUI();refreshOverview();
    showToast(clear?'密钥已清除':'密钥已保存');
    void loadEngineAccountQuotas(engine,true);
    if(panel&&accountPanelVisible(panel)){
      refreshAccountRows(panel,engineGroup(engine));
      if(form.isConnected){
        const target=engineGroup(engine).items.some(row=>row.id===account)?account:(engineGroup(engine).active||'default');
        await openAccountKey(panel,target,false);
      }
    }
    return true;
  }

  const reusableAccountProviders=engine=>state.customProviders.filter(p=>p.has_key &&
    compatibleGatewayEngines(p.protocol).some(([id])=>id===engine));
  function renderAccountGatewayForm(engine){
    const providers=reusableAccountProviders(engine), first=providers[0], defaultProtocol=({codex:'openai-responses',claude:'anthropic'})[engine]||'openai';
    return `<form id="accountGatewayForm" class="gw-block" data-engine="${escapeHtml(engine)}">
      ${gatewayChoices('网关接入方式','source',[['reuse','复用已有渠道/网关'],['new','直接填新 Key / 地址挂载']],first?'reuse':'new')}
      <fieldset class="account-gateway-fields" data-account-gateway="reuse" ${first?'':'hidden disabled'}>
        <div data-account-provider-choices>${renderAccountProviderChoices(providers,first?.id)}</div><div data-account-gateway-model>${renderAccountGatewayModel(first)}</div>
      </fieldset>
      <fieldset class="account-gateway-fields" data-account-gateway="new" ${first?'hidden disabled':''}>
        <label><span class="field-label">Base URL</span><input name="base_url" class="clean-input mono" type="url" required placeholder="输入接口地址"></label>
        ${engine==='codex'?`<div class="effort-pills"><button type="button" class="mini-seg" data-account-openai="1">填入 OpenAI 官方地址</button></div>`:''}
        <label><span class="field-label">API Key</span><input name="api_key" class="clean-input mono" type="password" required autocomplete="new-password"></label>
        ${gatewayChoices('协议','protocol',gatewayProtocols.filter(([protocol])=>compatibleGatewayEngines(protocol).some(([id])=>id===engine)),defaultProtocol)}
        <label><span class="field-label">默认模型 ID（可选）</span><input name="model" class="clean-input" placeholder="留空自动获取模型"></label>
      </fieldset>
      <label><span class="field-label">账号备注</span><input name="account_label" class="clean-input" maxlength="48" required autocomplete="off"></label>
      <label><input name="activate" type="checkbox" checked> 挂载后立即切换到此账号</label>
      <p class="quota-note" role="status" data-account-gateway-status></p>
      <button type="submit" class="solid-btn">确认挂载</button>
    </form>`;
  }
  function renderAccountProviderChoices(providers,id){
    return providers.length?gatewayChoices('已有渠道或网关','provider_id',providers.map(p=>[p.id,p.name]),id):'<p class="quota-note">暂无可复用渠道，请直接填新 Key / 地址。</p>';
  }
  function renderAccountGatewayModel(provider){
    if(!provider)return '';
    return provider.models?.length
      ? gatewayChoices('默认模型（可选）','reuse_model',[['','由渠道默认'],...provider.models.map(model=>[model,model])],'')
      : '<label><span class="field-label">默认模型 ID（可选）</span><input name="reuse_model" class="clean-input" placeholder="留空使用渠道默认模型"></label>';
  }
  function redrawAccountGatewayModel(form){
    const id=form.querySelector('[name="provider_id"]:checked')?.value;
    form.querySelector('[data-account-gateway-model]').innerHTML=renderAccountGatewayModel(reusableAccountProviders(form.dataset.engine).find(p=>p.id===id));
  }
  function updateAccountGatewaySource(form){
    for(const fieldset of form.querySelectorAll('[data-account-gateway]')){
      fieldset.disabled=fieldset.hidden=fieldset.dataset.accountGateway!==form.elements.source.value;
    }
  }
  async function submitAccountGateway(form){
    const fields=form.elements, isNew=fields.source.value==='new', status=form.querySelector('[data-account-gateway-status]');
    const name=fields.account_label.value.trim(),model=(isNew?fields.model:fields.reuse_model)?.value.trim() || '';
    let provider_id=form.querySelector('[name="provider_id"]:checked')?.value;
    if(!name||(!isNew&&!provider_id)){showToast('请填写账号备注，并选择或配置渠道');return false;}
    if(state.gatewayBusy){showToast('正在处理其他网关操作，请稍后重试');return false;}
    status.textContent='正在挂载…';
    try{
      if(isNew){
        const api_key=fields.api_key.value.trim(),base_url=fields.base_url.value.trim();
        if(!api_key||!base_url)throw new Error('请填写 Base URL 和 API Key');
        if([name,model,base_url].some(value=>value.includes(api_key)))throw new Error('账号备注、模型和地址不能包含 API Key');
        const res=await apiFetch('/api/custom-providers',{method:'POST',body:JSON.stringify({
          name,base_url,api_key,protocol:fields.protocol.value,default_model:model
        })});
        provider_id=res.provider.id;
        applyGatewayResult(res);
        // 保存成功后改为复用同一渠道；挂载失败再试时不创建重复渠道。
        fields.api_key.value='';
        form.querySelector('[data-account-provider-choices]').innerHTML=renderAccountProviderChoices(reusableAccountProviders(form.dataset.engine),provider_id);
        fields.source.value='reuse';updateAccountGatewaySource(form);redrawAccountGatewayModel(form);
        if(fields.reuse_model)fields.reuse_model.value=model;
      }
      const ok=await gatewayMutation('bind-cli','POST',{provider_id,engine:form.dataset.engine,name,model,activate:fields.activate.checked},'CLI 账号已挂载');
      status.textContent=ok?'账号已挂载。':isNew?'渠道已保存，挂载未完成。请修正后复用该渠道重试。':'挂载未完成，请检查账号备注和模型后重试。';
      if(ok)fields.account_label.value='';
      return ok;
    }catch(err){status.textContent=err.message;showToast(err.message);return false;}
  }
  let accountRequest;
  async function manageAccounts(button){
    const engine=button.dataset.manageAccounts,request=accountRequest=Symbol();
    const data=await apiFetch(accountUrl(engine));
    if(request!==accountRequest||!button.isConnected||$('sheetOverlay').hidden)return;
    const group=accountGroupFromResponse(data,engine);
    (state.engineAccounts ||= {})[engine]=group;
    accountPanel(engine,group);
  }
  function refreshAuthAccounts(engine){
    if($('sheetOverlay').hidden||$('settingsPane')?.dataset.tab!=='auth')return;
    const active=$('accountPanel')?.dataset.engine;
    if(active===engine)refreshAccountRows($('accountPanel'),engineGroup(engine));
    else if(!active && $('authServices'))$('authServices').innerHTML=renderAuthServices();
  }
  let accountRevision=0, accountRefresh=null;
  function accountChanged(engine, data, opts = {}){
    const preserveModel = Boolean(opts?.preserveModel);
    // 后端切号可能带回反向同步后的全局偏好：先读取，命中去重短路时也要落地，避免合并请求丢掉新偏好。
    const syncedPrefs=(data && typeof data.ui_prefs==='object' && !Array.isArray(data.ui_prefs) ? data.ui_prefs : null)
      || (opts?.uiPrefs && typeof opts.uiPrefs==='object' && !Array.isArray(opts.uiPrefs) ? opts.uiPrefs : null);
    const group=accountGroupFromResponse(data,engine);
    if(accountRefresh?.engine===engine && accountRefresh.active===group.active){
      // 去重短路只补应用偏好，不重复刷新，避免并发切号互相覆盖。
      if(syncedPrefs && typeof applyRemoteUiPrefs==='function')applyRemoteUiPrefs(syncedPrefs);
      return accountRefresh.promise;
    }
    const previousSpec=state.engines.find(row=>row.id===engine);
    const previous=previousSpec?.gateway_binding?.account_id || engineGroup(engine).active;
    state.engineAccounts ||= {};state.engineAccounts[engine]=group;
    // 切号请求尚在途中时，WebSocket 广播可能先于 HTTP 响应到达；若广播目标正是当前锁定切换目标，
    // 先对齐本地固定账号，避免随后的 syncControlsUI/openModelSheet 复用旧 accountLabel。
    if(modelAccountSwitch && modelAccountSwitch.engine===engine && group.active===modelAccountSwitch.account){
      rememberMainAccount(engine,'fixed',modelAccountSwitch.account);
      // 切号目标已生效时同步收起账号按钮排，避免 WebSocket 先于 HTTP 响应时短暂停留展开态。
      if(modelMenu?.engId===engine)modelMenu.accountPickerOpen=false;
    }
    // 本地多账号配额缓存就地同步活跃标记：仅改 is_active，不动 accountQuotaRevision，
    // 避免覆盖随后由 /api/usage/summary 拉回的新数据；无论从模型选择器、子代理浮层、
    // 账号管理面板还是 WebSocket engine_account_changed 切号，当前使用标记都即时对齐。
    const quotaAccounts=state.accountQuotas?.[engine]?.accounts;
    if(Array.isArray(quotaAccounts))quotaAccounts.forEach(a=>{a.is_active=a.account_id===group.active;});
    // 先回填账号组与本地活跃标记，再应用后端权威偏好或前端兜底推导，保证用量页读取到一致状态。
    if(syncedPrefs){
      if(typeof applyRemoteUiPrefs==='function')applyRemoteUiPrefs(syncedPrefs);
    }else if(opts?.syncSubagentFromSwitch && typeof syncSubagentAccountForGlobalSwitch==='function'){
      syncSubagentAccountForGlobalSwitch(engine,group.active,previous,{removedAccount:opts.removedAccount || ''});
    }
    // 底部胶囊与执行模式浮层展示主子代理账号，切号后安全重绘
    try{if(typeof syncModeChip==='function')syncModeChip();}catch(_){}
    try{if(typeof renderModePopover==='function')renderModePopover();}catch(_){}
    const rev=++accountRevision, changed=previous!==group.active;
    invalidateUsageSnapshot({refresh:false});
    if(usageVisible()){
      if(typeof refreshEngineQuotaCard==='function'){
        void refreshEngineQuotaCard(engine);
        if(typeof loadEngineAccountQuotas==='function')void loadEngineAccountQuotas(engine, true, false);
      }else if(typeof queryEngineQuota==='function'){
        void queryEngineQuota(engine);
        if(typeof loadEngineAccountQuotas==='function')void loadEngineAccountQuotas(engine, true, false);
      }else if(typeof refreshUsageView === 'function'){
        void refreshUsageView(false);
      }
    }
    refreshAuthAccounts(engine);
    const request=accountRefresh={engine,active:group.active};
    const binding=gatewayAccountBinding(engine,group.active), catalog=gatewayAccountCatalog(engine,group.active);
    const cached=previousSpec && (catalog?{...previousSpec,...catalog,logged_in:true,
      gateway_binding:{...binding,account_id:group.active},default_exit:binding.default_exit || previousSpec.default_exit}
      :nativeAccountCatalogs.get(engine));
    // 自动切号严格保留用户当前选中的模型与思考深度，避免新账号目录差异触发重置。
    const keepModel=preserveModel && state.selectedEngine===engine ? state.selectedModel : null;
    const keepEffort=state.selectedEffort;
    const applyResult=(res,options)=>{
      applyGatewayResult(res,options);
      if(keepModel===null || state.selectedEngine!==engine)return;
      state.selectedModel=keepModel;state.selectedEffort=keepEffort;
      if(typeof syncControlsUI==='function')syncControlsUI();
    };
    if(cached && changed)applyResult({engines:state.engines.map(row=>row.id===engine?cached:row)},{resetModel:preserveModel?false:state.selectedEngine===engine,clearUsage:false});
    request.promise=apiFetch('/api/engines/refresh',{method:'POST',silent:true}).then(res=>{
      if(rev!==accountRevision)return true;
      applyResult(res,{resetModel:preserveModel?false:(!cached && changed && state.selectedEngine===engine),clearUsage:false});
      refreshOverview();refreshAuthAccounts(engine);
      return true;
    }).catch(()=>false).finally(()=>{if(accountRefresh===request)accountRefresh=null;});
    return request.promise;
  }
  // 外部 CLI 只展示本机已安装项；旧 bootstrap 缺少独立列表时回退到已发现引擎摘要。
  function installedExternalClis(){
    const normalize=row=>{
      if(!row||typeof row!=='object'||row.installed===false)return null;
      const engineId=String(row.engine_id||'').trim();
      const id=String(row.id||(engineId.startsWith('ext:')?engineId.slice(4):'')).trim();
      if(!id)return null;
      return {...row,id,engine_id:engineId||'ext:'+id,name:String(row.name||id),enabled:row.enabled!==false,
        logged_in:row.logged_in===true,auth_detail:String(row.auth_detail||''),login_cmd:String(row.login_cmd||'')};
    };
    const installed=(Array.isArray(state.installedDiscoveredClis)?state.installedDiscoveredClis:[]).map(normalize).filter(Boolean);
    if(installed.length)return installed;
    return (Array.isArray(state.discoveredEngines)?state.discoveredEngines:[])
      .filter(row=>row&&typeof row==='object'&&String(row.engine_id||'').startsWith('ext:'))
      .map(normalize).filter(Boolean);
  }
  // 将外部 CLI 摘要转换为与内置引擎一致的标准服务对象，供设置页与模型菜单统一渲染。
  function externalCliService(cli){
    if(!cli||typeof cli!=='object')return null;
    const rawId=String(cli.id||cli.engine_id||'').trim().replace(/^ext:/,'');
    if(!rawId)return null;
    const eid='ext:'+rawId;
    return {...cli,id:eid,engine_id:eid,name:String(cli.name||rawId),enabled:cli.enabled!==false,
      installed:cli.installed!==false,is_external:true,logged_in:Boolean(cli.logged_in),
      auth_detail:String(cli.auth_detail||''),login_cmd:String(cli.login_cmd||'')};
  }
  function externalCliServices({enabledOnly=true}={}){
    const rows=installedExternalClis().map(externalCliService).filter(Boolean);
    return enabledOnly?rows.filter(row=>row.enabled!==false):rows;
  }
  function authContent(embedded = false) {
    const renderRow = (e) => {
      const activeAcct = state.engineAccounts?.[e.id]?.items?.find(row => row.id === state.engineAccounts?.[e.id]?.active);
      // WorkBuddy 按目标待登录槽位（或新建表单所选站点）匹配专属提示，其余引擎沿用激活账号站点提示。
      const targetLogin = isWorkbuddyEngineId(e.id) && state.workbuddyLoginTarget?.engine === e.id
        ? (state.workbuddyLoginTarget.site || state.workbuddyLoginTarget.account || '')
        : '';
      const siteHint = isWorkbuddyEngineId(e.id)
        ? workbuddyLoginHintFor(e, targetLogin)
        : (e.login_hints && activeAcct?.site && e.login_hints[activeAcct.site]);
      let rawDetail;
      if (isWorkbuddyEngineId(e.id)) {
        rawDetail = String(e.auth_detail || '').trim()
          || (e.logged_in ? '已就绪' : (settingsUiWorkbuddyIntl(e.id) ? '尚未登录 WorkBuddy 国际站' : '尚未登录 WorkBuddy'));
      } else if (e.is_external) {
        rawDetail = String(e.auth_detail || '').trim() || (e.logged_in ? '已就绪' : '尚未登录外部 CLI');
      } else {
        rawDetail = e.auth_detail || siteHint || e.login_hint || '';
      }
      const detail = rawDetail.trim().split(/\s+·\s+/)
        .map(part => part.replace(/^(?:not logged in|none)$/i, '未登录'))
        .filter((part, index, parts) => index === 0 || part !== parts[index - 1])
        .join(' · ');
      let btnHtml = '';
      if (e.id === 'glm') {
        btnHtml = `<button type="button" class="soft-btn is-sm" data-cfg-glm="1">${e.logged_in ? '更换 Key' : '配置 Key'}</button>`;
      } else if (e.id === 'kimi') {
        btnHtml = `<div class="auth-btn-pair"><button type="button" class="soft-btn is-sm" data-cfg-kimi="1">填 Key</button><button type="button" class="soft-btn is-sm" data-login-engine="kimi">扫码</button></div>`;
      } else {
        btnHtml = `<button type="button" class="soft-btn is-sm" data-login-engine="${escapeHtml(e.id)}">${e.logged_in ? '重登/查看' : '一键登录'}</button>`;
      }

      const activeAccountLabel = accountName(e.id, engineGroup(e.id).active);
      const manageLabel = activeAccountLabel ? '账号管理 · ' + escapeHtml(activeAccountLabel) : '账号管理';
      const manageBtn = (state.engineAccounts || e.is_external)
        ? `<button type="button" class="soft-btn is-sm" style="white-space:nowrap;flex-shrink:0" data-manage-accounts="${escapeHtml(e.id)}">${manageLabel}</button>`
        : btnHtml;
      const externalToggle = e.is_external
        ? `<button type="button" class="setting-switch" role="switch" aria-checked="true" aria-label="停用 ${escapeHtml(cleanEngineTitle(e.id))}" title="停用外部 CLI" style="flex-shrink:0" data-discovered-cli-toggle="${escapeHtml(String(e.id).replace(/^ext:/, ''))}" data-value="false"><span class="switch-thumb"></span></button>`
        : '';
      return `
        <div class="option-row is-static" data-service-id="${escapeHtml(e.id)}">
          <div class="opt-main" style="min-width:0;overflow-wrap:anywhere">
            <div class="opt-title" style="flex-wrap:wrap;min-width:0">
              <span class="provider-dot">${iconForEngine(e.id)}</span>
              <span>${escapeHtml(cleanEngineTitle(e.id))}</span>
              <span class="subtle-tag ${e.logged_in ? 'is-ok' : ''}" style="flex-shrink:0;white-space:nowrap">${e.logged_in ? '已就绪' : '待授权'}</span>
            </div>
            <div class="opt-sub">${escapeHtml(detail)}</div>
          </div>
          <div class="auth-row-actions" style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:nowrap">${manageBtn}${externalToggle}</div>
        </div>
      `;
    };
    const seen = new Set();
    const services = [...nativeCliEngines(), ...externalCliServices()].filter((e) => {
      const id = String(e?.id || '');
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    const readyList = services.filter((e) => e.logged_in === true);
    const unauthList = services.filter((e) => e.logged_in !== true);
    // 已有就绪服务时，将本机已安装但未登录的服务收进默认折叠组，避免刷屏；全未登录时直接展开便于上手配置。
    const mainRows = (readyList.length ? readyList : unauthList).map(renderRow).join('');
    const unauthFold = readyList.length && unauthList.length
      ? `<details class="setting-fold auth-unauth-fold"><summary>待授权 / 未配置服务 <span class="gen-count">${unauthList.length}</span></summary><div class="option-list">${unauthList.map(renderRow).join('')}</div></details>`
      : '';

    const header = embedded
      ? `<p class="quota-note" style="margin:0 2px 6px;">仅显示已安装 CLI；API Key 可从下方凭据池挂载。</p>`
      : `<div class="sheet-sec-bar">
           <span class="sheet-sec-hint">各模型服务可单独管理账号。</span>
           <div class="auth-btn-pair">
             <button type="button" class="soft-btn is-sm" id="refreshAuthBtn">刷新状态</button>
           </div>
         </div>`;
    // 自动切号与每日模型拉取开关放在账号列表上方，沿用通用设置的开关形态保持一致。
    const autoSwitch=`<div class="setting-group">${settingToggle('额度用尽自动切号','auto_switch_account',state.uiPrefs.auto_switch_account!==false,'当前账号额度用完时，自动切到同渠道其他有额度的已登录账号并按原模型继续','data-pref-toggle')}${settingToggle('积分制优先消耗即将到期账号','prefer_expiring_credits',state.uiPrefs.prefer_expiring_credits!==false,'多账号积分制渠道（如 WorkBuddy）在发消息、自动切号或快捷切号时，优先切到同站点最早到期且高于最低可用积分水线的账号','data-pref-toggle')}${renderMinUsableCreditsControl(state.uiPrefs)}${settingToggle('账号每日首次使用自动拉取新模型','auto_refresh_models_daily',state.uiPrefs.auto_refresh_models_daily!==false,'切到对应账号或当天首次发起对话时，后台异步拉取最新模型列表（按东八区自然日去重，不阻塞发消息）','data-pref-toggle')}${renderAccountConcurrencyFloorControl(state.uiPrefs)}</div>`;
    const listHtml = mainRows
      ? `<div class="option-list">${mainRows}</div>${unauthFold}`
      : '<div class="quota-note">当前本机未检测到已安装的内置 CLI，可前往「扩展与自动化 → CLI 发现与内置 Agent」扫描或启用内置 Agent。</div>';
    // 底部仅保留已停用的外部 CLI，开启开关后经 bootstrap 刷新立即升入上方服务列表。
    const discoveredRows=installedExternalClis().filter(cli=>cli.enabled===false).map(cli=>{
      const name=cli.name||cli.id;
      const protocol=String(cli.protocol||'').trim();
      const protocolLabel=protocol.toLowerCase()==='acp'?'ACP':protocol.toLowerCase()==='headless'?'Headless':protocol.toUpperCase();
      const meta=[cli.version,protocolLabel].filter(Boolean).join(' · ')||'本机外部 CLI';
      return `<div class="option-row is-static">
        <div class="opt-main" style="min-width:0;overflow-wrap:anywhere">
          <div class="opt-title" style="flex-wrap:wrap;min-width:0"><span>${escapeHtml(name)}</span><span class="subtle-tag" style="flex-shrink:0;white-space:nowrap">已停用</span></div>
          <div class="opt-sub">${escapeHtml(meta)}</div>
        </div>
        <button type="button" class="setting-switch" role="switch" aria-checked="false" aria-label="${escapeHtml(name)}开关" style="flex-shrink:0" data-discovered-cli-toggle="${escapeHtml(cli.id)}" data-value="true"><span class="switch-thumb"></span></button>
      </div>`;
    }).join('');
    const discoveredHtml=discoveredRows?`<div class="setting-group-label">本机已发现外部 CLI</div><div class="option-list">${discoveredRows}</div>`:'';
    return `${header}${autoSwitch}${listHtml}${discoveredHtml}`;
  }

  function securityContent() {
    const info = state.authInfo || {};
    const mode = info.access_mode === 'password' ? 'password' : 'private';
    const hasPwd = Boolean(state.hasPasscode || info.has_password);
    const adminBypass = info.admin_node_bypass === true;
    const username = String(info.username || '');
    const minLen = Number(info.min_password_len || 8);
    const canDisable = mode !== 'password' && info.can_disable_password !== false;
    const statusTag = adminBypass
      ? '<span class="subtle-tag is-ok">管理员专属节点免登 · 公网已启用密码保护</span>'
      : mode === 'password'
        ? `<span class="subtle-tag is-ok">公网密码模式 · 已登录${username ? `（${escapeHtml(username)}）` : ''}</span>`
        : hasPwd
          ? `<span class="subtle-tag is-ok">内网模式 · 已设密码保护${username ? `（${escapeHtml(username)}）` : ''}</span>`
          : '<span class="subtle-tag">内网模式 · 未设密码</span>';
    const modeDesc = adminBypass
      ? '此节点通过管理员专属连接访问，无需登录；公网访问已启用密码保护。'
      : mode === 'password'
        ? '当前设备已通过公网密码登录。请妥善保管登录凭据并定期更新密码。'
        : hasPwd
          ? '内网模式已设置密码保护；管理员专属节点仍可免登。'
          : '仅限本机与内网访问，如需额外加锁可在下方设置账号密码。';
    const curPwdField = hasPwd
      ? `<label class="auth-field" for="curPassInp">
           <span>当前密码（修改账号密码时必填）</span>
           <input id="curPassInp" type="password" class="clean-input" placeholder="输入当前密码" autocomplete="current-password" />
         </label>`
      : '';
    const sessionActions = hasPwd ? adminBypass ? '' : '<button type="button" id="authLogoutBtn" class="soft-btn">退出当前设备</button>' : '';
    const dangerActions = hasPwd
      ? `<button type="button" id="authLogoutAllBtn" class="soft-btn is-danger">注销全部公网设备</button>
         ${canDisable ? '<button type="button" id="authDisableBtn" class="soft-btn is-danger">关闭密码保护</button>' : ''}`
      : '';
    return `<div class="auth-status-row">${statusTag}</div>
       <p class="quota-note" style="margin:0 0 12px;">${modeDesc}</p>
       <form id="passForm" novalidate>
         <div class="auth-form-grid is-inline-submit">
           <label class="auth-field" for="authUserInp">
             <span>管理员用户名</span>
             <input id="authUserInp" type="text" class="clean-input" value="${escapeHtml(username)}" placeholder="管理员用户名" autocomplete="username" autocapitalize="none" spellcheck="false" />
           </label>
           ${curPwdField}
           <label class="auth-field" for="passInp">
             <span>${hasPwd ? '新密码（留空则仅修改用户名）' : `管理员密码（至少 ${minLen} 位）`}</span>
             <input id="passInp" type="password" class="clean-input" placeholder="${hasPwd ? `输入 ${minLen} 位以上新密码` : `设置 ${minLen} 位以上密码`}" autocomplete="new-password" />
           </label>
           <button type="submit" id="authSaveBtn" class="solid-btn auth-submit-btn">${hasPwd ? '更新账号密码' : '启用账号密码保护'}</button>
         </div>
         <div id="authFormErr" class="err-msg auth-form-err" hidden role="alert"></div>
         ${sessionActions ? `<div class="auth-action-row auth-session-actions">${sessionActions}</div>` : ''}
       </form>
       ${dangerActions ? `<div class="sec-danger-zone" role="group" aria-label="危险操作"><div class="setting-group-label">危险操作</div><p class="quota-note">以下操作会影响其他设备或取消公网密码保护，请谨慎执行。</p><div class="auth-action-row auth-session-actions">${dangerActions}</div></div>` : ''}`;
  }

  let navigation = 0, loadingConversation = false, stopQueued = false;
  const detailCache=new Map();
  // 会话详情多级缓存与预取参数（内存 LRU + IndexedDB 持久层 + 运行态短时复用槽）
  const DETAIL_CACHE_MAX = 50;
  const DETAIL_IDB_NAME = 'tailai_detail_cache_v1';
  const DETAIL_IDB_STORE = 'details';
  const DETAIL_IDB_MAX = 40;
  const DETAIL_IDB_MAX_BYTES = 262144;
  const LIVE_PREFETCH_TTL = 2500;
  const IDLE_WARMUP_LIMIT = 6;
  const IDLE_WARMUP_CONCURRENCY = 2;
  const livePrefetchHits = new Map();
  let detailDbPromise = null, detailCacheGen = 0, hydratePromise = null, hydratingEvicted = null;
  let idleWarmupToken = 0, idleWarmupTimer = null, idleWarmupIdleId = null;
  let selection=null, detailController=null;
  const validVersion=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
  const lastOpenKey='tailai:last-open:1';
  const prefetches=new Map();
  let renderedPath='',renderedVersion='',renderedSignature='',skeletonTimer;
  // 轻量内容签名：版本号不可用时用于识别 liveHit / prefetched / 服务端回包是否与已渲染内容一致。
  function conversationSignature(data) {
    const list = Array.isArray(data?.messages) ? data.messages : [];
    const compactEvents = Array.isArray(data?.compact_events) ? data.compact_events : [];
    const meta = data?.thread || data?.session || null;
    let h1 = 2166136261 >>> 0, h2 = 5381 >>> 0;
    const mix = value => {
      const text = String(value == null ? '' : value);
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        h1 ^= code; h1 = Math.imul(h1, 16777619);
        h2 = (Math.imul(h2, 33) + code) >>> 0;
      }
      h1 ^= 0x1f; h1 = Math.imul(h1, 16777619);
      h2 = (Math.imul(h2, 33) + 0x1f) >>> 0;
    };
    for (const msg of list) {
      mix(msg?.id); mix(msg?.role); mix(msg?.status); mix(msg?.content); mix(msg?.thinking);
      try { mix(JSON.stringify(msg?.tool_events || null)); } catch (_) { mix('!tool'); }
      try { mix(JSON.stringify(msg?.stage_metrics || null)); } catch (_) { mix('!stage'); }
    }
    try { mix(JSON.stringify(compactEvents)); } catch (_) { mix('!compact'); }
    mix(data?.compaction_status ?? '');
    try {
      mix(meta ? JSON.stringify([meta.id, meta.running, meta.active_turn_id, meta.awaiting_input,
        meta.pending_question || null, meta.permission_mode || '']) : '');
    } catch (_) { mix('!meta'); }
    return `${list.length}:${h1.toString(16)}:${h2.toString(16)}`;
  }
  function currentConversationSignature() {
    return conversationSignature({
      messages: state.messages,
      compact_events: state.compactEvents,
      compaction_status: state.compactionStatus,
      thread: state.activeThread,
      session: state.activePcSession,
    });
  }
  function conversationMatchesRendered(path, data) {
    if (!data || renderedPath !== path) return false;
    // 双方都有合法版本时以版本为唯一权威；版本缺失（运行中 liveHit）才退回消息签名比对。
    if (validVersion(data.version) && validVersion(renderedVersion)) return data.version === renderedVersion;
    return Boolean(renderedSignature) && conversationSignature(data) === renderedSignature;
  }
  function markRenderedUnchanged(path, data) {
    if (!data || typeof data !== 'object') return data;
    if (!conversationMatchesRendered(path, data)) return data;
    return Object.assign({}, data, {unchanged: true});
  }
  function resolveConversationData(path, result) {
    if (!result?.unchanged) return result;
    if (Array.isArray(result.messages) || result.thread || result.session) return result;
    return detailCache.get(path);
  }
  // 判断当前是否未锁屏（测试环境缺失 document 或 lockOverlay 节点时默认视为未锁屏）
  const isDetailUnlocked = () => {
    if (typeof document === 'undefined') return true;
    const lock = $('lockOverlay');
    return !lock || Boolean(lock.hidden);
  };
  // 打开轻量化 IndexedDB 持久层；无 indexedDB 或异常时静默降级为纯内存缓存
  function openDetailDb() {
    if (typeof indexedDB === 'undefined' || !indexedDB) return Promise.resolve(null);
    if (detailDbPromise) return detailDbPromise;
    detailDbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open(DETAIL_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(DETAIL_IDB_STORE)) {
            const store = db.createObjectStore(DETAIL_IDB_STORE, { keyPath: 'path' });
            store.createIndex('savedAt', 'savedAt', { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch (_) {} detailDbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { detailDbPromise = null; resolve(null); };
        req.onblocked = () => { detailDbPromise = null; resolve(null); };
      } catch (_) {
        detailDbPromise = null;
        resolve(null);
      }
    });
    return detailDbPromise;
  }
  // 异步写入 IDB 并在超出 40 条时按 savedAt 淘汰最旧记录
  function idbPutDetail(path, data, gen) {
    if (typeof indexedDB === 'undefined' || !indexedDB || !data || !validVersion(data.version)) return Promise.resolve();
    let rawLen = 0;
    try { rawLen = JSON.stringify(data).length; } catch (_) { return Promise.resolve(); }
    if (rawLen > DETAIL_IDB_MAX_BYTES) return Promise.resolve();
    const record = { path, version: data.version, data, savedAt: Date.now() };
    return openDetailDb().then(db => {
      if (!db || gen !== detailCacheGen) return;
      return new Promise(resolve => {
        try {
          const tx = db.transaction(DETAIL_IDB_STORE, 'readwrite');
          const store = tx.objectStore(DETAIL_IDB_STORE);
          store.put(record);
          const countReq = store.count();
          countReq.onsuccess = () => {
            let overflow = (countReq.result || 0) - DETAIL_IDB_MAX;
            if (overflow <= 0) return;
            if (store.indexNames.contains('savedAt')) {
              const curReq = store.index('savedAt').openKeyCursor();
              curReq.onsuccess = () => {
                const cursor = curReq.result;
                if (!cursor || overflow <= 0) return;
                if (cursor.primaryKey !== path) {
                  store.delete(cursor.primaryKey);
                  overflow--;
                }
                if (overflow > 0) cursor.continue();
              };
            } else {
              const allReq = store.getAll();
              allReq.onsuccess = () => {
                const rows = (allReq.result || []).filter(r => r && r.path && r.path !== path);
                rows.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
                for (let i = 0; i < Math.min(overflow, rows.length); i++) store.delete(rows[i].path);
              };
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch (_) { resolve(); }
      });
    }).catch(() => {});
  }
  function idbGetDetail(path) {
    if (typeof indexedDB === 'undefined' || !indexedDB || !path) return Promise.resolve(null);
    return openDetailDb().then(db => {
      if (!db) return null;
      return new Promise(resolve => {
        try {
          const tx = db.transaction(DETAIL_IDB_STORE, 'readonly');
          const req = tx.objectStore(DETAIL_IDB_STORE).get(path);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
      });
    }).catch(() => null);
  }
  function idbDeleteDetail(path) {
    if (typeof indexedDB === 'undefined' || !indexedDB || !path) return Promise.resolve();
    return openDetailDb().then(db => {
      if (!db) return;
      return new Promise(resolve => {
        try {
          const tx = db.transaction(DETAIL_IDB_STORE, 'readwrite');
          tx.objectStore(DETAIL_IDB_STORE).delete(path);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch (_) { resolve(); }
      });
    }).catch(() => {});
  }
  function idbClearDetail() {
    if (typeof indexedDB === 'undefined' || !indexedDB) return Promise.resolve();
    return openDetailDb().then(db => {
      if (!db) return;
      return new Promise(resolve => {
        try {
          const tx = db.transaction(DETAIL_IDB_STORE, 'readwrite');
          tx.objectStore(DETAIL_IDB_STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch (_) { resolve(); }
      });
    }).catch(() => {});
  }
  function idbGetAllDetails() {
    if (typeof indexedDB === 'undefined' || !indexedDB) return Promise.resolve([]);
    return openDetailDb().then(db => {
      if (!db) return [];
      return new Promise(resolve => {
        try {
          const tx = db.transaction(DETAIL_IDB_STORE, 'readonly');
          const req = tx.objectStore(DETAIL_IDB_STORE).getAll();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
        } catch (_) { resolve([]); }
      });
    }).catch(() => []);
  }
  // 仅同步更新内存 LRU（不触发 IDB 写入），上限 50
  function putMemDetail(path, data) {
    detailCache.delete(path);
    detailCache.set(path, data);
    while (detailCache.size > DETAIL_CACHE_MAX) {
      detailCache.delete(detailCache.keys().next().value);
    }
  }
  // 同步写内存 detailCache，并对带合法 version 且体积合规的详情异步落盘 IDB
  function cacheDetail(path, data) {
    if (!path || !data) return;
    putMemDetail(path, data);
    if (validVersion(data.version)) {
      void idbPutDetail(path, data, detailCacheGen);
    }
  }
  // 同步移除单条内存缓存与短时运行态复用槽，并异步删除 IDB 对应记录
  function evictDetailCache(path) {
    if (!path) return;
    detailCache.delete(path);
    livePrefetchHits.delete(path);
    if (hydratingEvicted) hydratingEvicted.add(path);
    void idbDeleteDetail(path);
  }
  // 本地快照用于 SWR 首显：运行中、待回答、消息增长或分页不足都不能阻止展示；
  // 侧栏的新状态交给 known_version 后台增量校验，再与实时消息合并。
  function isDetailCacheFresh(id, pc, snap) {
    return Boolean(snap && Array.isArray(snap.messages));
  }
  // 同步清空全部内存缓存与短时复用槽，并异步清空 IDB
  function clearDetailCache() {
    detailCacheGen++;
    detailCache.clear();
    livePrefetchHits.clear();
    void idbClearDetail();
  }
  // 首屏仅按上次打开的会话路径做 IndexedDB 单键读取，避免全量扫描阻塞首屏
  function hydratePriorityOpenDetail() {
    if (!isDetailUnlocked()) return Promise.resolve(false);
    try {
      let target = null;
      const hash = typeof location !== 'undefined' ? /^#thread=([^&]+)/.exec(location.hash || '') : null;
      if (hash) target = { id: decodeURIComponent(hash[1]), pc: false };
      else if (typeof localStorage !== 'undefined') target = JSON.parse(localStorage.getItem(lastOpenKey) || 'null');
      if (!target || typeof target.id !== 'string' || !target.id) return Promise.resolve(false);
      const path = (target.pc ? '/api/pc/sessions/' : '/api/threads/') + encodeURIComponent(target.id);
      if (detailCache.has(path)) return Promise.resolve(true);
      return idbGetDetail(path).then(rec => {
        if (!rec || !rec.data || !validVersion(rec.version) || rec.data.version !== rec.version || detailCache.has(path)) return false;
        putMemDetail(path, rec.data);
        return true;
      }).catch(() => false);
    } catch (_) { return Promise.resolve(false); }
  }
  // 未锁屏时从 IDB 一次性读出全部记录按 savedAt 排序回填内存（仅补缺不覆盖，上限 50）
  function hydrateDetailCache() {
    if (!isDetailUnlocked()) return Promise.resolve(0);
    if (hydratePromise) return hydratePromise;
    const gen = detailCacheGen;
    const evicted = new Set();
    hydratingEvicted = evicted;
    hydratePromise = idbGetAllDetails().then(rows => {
      if (!rows.length || gen !== detailCacheGen || !isDetailUnlocked()) return 0;
      const capacity = DETAIL_CACHE_MAX - detailCache.size;
      if (capacity <= 0) return 0;
      const candidates = rows.filter(rec =>
        rec && typeof rec.path === 'string' && rec.data &&
        validVersion(rec.version) && rec.data.version === rec.version &&
        !evicted.has(rec.path) && !detailCache.has(rec.path)
      );
      if (!candidates.length) return 0;
      // 优先保留最新 savedAt，再按旧->新写入 LRU Map 保持淘汰序正确
      candidates.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      const picked = candidates.slice(0, capacity).reverse();
      for (const rec of picked) {
        if (!detailCache.has(rec.path) && detailCache.size < DETAIL_CACHE_MAX) {
          detailCache.set(rec.path, rec.data);
        }
      }
      return picked.length;
    }).catch(() => 0).finally(() => {
      if (hydratingEvicted === evicted) hydratingEvicted = null;
      hydratePromise = null;
    });
    return hydratePromise;
  }
  // 写入与消费一次性运行态短时复用槽（2500ms TTL，不落长期 detailCache/IDB）
  function setLivePrefetchHit(path, data) {
    const now = Date.now();
    for (const [k, v] of livePrefetchHits) {
      if (!v || now > v.expires) livePrefetchHits.delete(k);
    }
    livePrefetchHits.set(path, { data, expires: now + LIVE_PREFETCH_TTL });
  }
  function takeLivePrefetchHit(path) {
    const hit = livePrefetchHits.get(path);
    if (!hit) return null;
    livePrefetchHits.delete(path);
    if (Date.now() > hit.expires) return null;
    return hit.data || null;
  }
  // 中止空闲预热队列的定时器与后续任务
  function cancelIdleWarmup() {
    idleWarmupToken++;
    if (idleWarmupIdleId !== null && typeof window !== 'undefined' && window.cancelIdleCallback) {
      try { window.cancelIdleCallback(idleWarmupIdleId); } catch (_) {}
      idleWarmupIdleId = null;
    }
    if (idleWarmupTimer !== null) {
      clearTimeout(idleWarmupTimer);
      idleWarmupTimer = null;
    }
  }
  // 取消除 except 外的所有空闲与过时预取，确保不误杀刚触发的目标交互预取
  function stopIdleDetail(except) {
    cancelIdleWarmup();
    for (const [path, entry] of prefetches) {
      if (path !== except) {
        entry.controller.abort();
        prefetches.delete(path);
      }
    }
  }
  // 预取会话详情：空闲模式低优先级跳过运行中会话；交互模式高优先级支持运行中会话并复用在途/短时槽
  function prefetchDetail(id, pc, opts = {}) {
    const interactive = Boolean(opts && opts.interactive);
    const allowDataSaver = Boolean(opts && opts.allowDataSaver);
    const path = (pc ? '/api/pc/sessions/' : '/api/threads/') + encodeURIComponent(id);
    const row = (pc ? state.pcSessions : state.threads).find(item => item.id === id);
    if (!row || !visiblePage() || !isDetailUnlocked() || (!allowDataSaver && navigator.connection?.saveData)) return null;
    // 预分配编号尚未落库，任何详情预取都会得到 404。
    if (row.optimistic || state.pendingNewThreads?.has(id)) return null;
    if (!interactive && row.running) return null;
    const existing = prefetches.get(path);
    if (existing) return existing.promise;
    if (!row.running && detailCache.has(path)) return null;
    if (row.running) {
      const hit = livePrefetchHits.get(path);
      if (hit && Date.now() <= hit.expires) return Promise.resolve(hit.data);
    }
    const controller = new AbortController();
    const entry = { controller, interactive };
    prefetches.set(path, entry);
    entry.promise = apiFetch(path + '?page=1&slim=1&peek=1', {
      signal: controller.signal,
      silent: true,
      cache: 'no-store',
      priority: interactive ? 'high' : 'low',
    }).then(data => {
      if (controller.signal.aborted || !data) return;
      if ((data.thread || data.session)?.id !== id) return;
      if (validVersion(data.version)) {
        cacheDetail(path, data);
        return data;
      }
      // 运行中会话无合法 version 时保留 _liveStamp 写入短时复用槽，并直接返回给在途调用方复用
      if (interactive) {
        setLivePrefetchHit(path, data);
        return data;
      }
    }).catch(() => {}).finally(() => {
      if (prefetches.get(path) === entry) prefetches.delete(path);
    });
    return entry.promise;
  }
  function rememberOpen(id,pc){
    try{localStorage.setItem(lastOpenKey,JSON.stringify({id,pc}));}catch(_){}
  }
  // 弱网/省流量时后台预热条数自适应缩减，避免空闲预取占用首屏带宽。
  function idleWarmupLimit() {
    const conn = typeof navigator !== 'undefined' ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
    if (!conn) return IDLE_WARMUP_LIMIT;
    const type = String(conn.effectiveType || '').toLowerCase();
    const slow = Boolean(conn.saveData) || type === 'slow-2g' || type === '2g' || type === '3g' || /(?:^|-)2g$/.test(type) || /(?:^|-)3g$/.test(type);
    return slow ? Math.min(IDLE_WARMUP_LIMIT, 2) : IDLE_WARMUP_LIMIT;
  }
  // 空闲期批量预热：除上次打开会话外，预取侧栏顶部非运行中云端会话（置顶优先，并发上限 2）
  function scheduleIdleDetail() {
    cancelIdleWarmup();
    const token = idleWarmupToken;
    const startNav = navigation;
    const canRun = () =>
      token === idleWarmupToken && navigation === startNav && !sending &&
      visiblePage() && isDetailUnlocked();
    const work = async () => {
      idleWarmupIdleId = null;
      idleWarmupTimer = null;
      if (!canRun()) return;
      // 等待正在进行的 IDB 水合完成后再判断缓存命中，避免重复发起空闲预取
      if (hydratePromise) { await hydratePromise; if (!canRun()) return; }
      const warmupLimit = idleWarmupLimit();
      const queue = [];
      const seen = new Set();
      const pushTask = (id, pc) => {
        if (!id || typeof id !== 'string') return;
        const path = (pc ? '/api/pc/sessions/' : '/api/threads/') + encodeURIComponent(id);
        if (seen.has(path) || detailCache.has(path) || prefetches.has(path)) return;
        const row = (pc ? state.pcSessions : state.threads).find(item => item.id === id);
        if (!row || row.running) return;
        seen.add(path);
        queue.push({ id, pc });
      };
      try {
        const last = JSON.parse(localStorage.getItem(lastOpenKey));
        if (last && typeof last.pc === 'boolean' && typeof last.id === 'string') {
          pushTask(last.id, last.pc);
        }
      } catch (_) {}
      // 遵循 state.threads 原有顺序，将置顶非运行中云端会话排在前面，按网络状况跳过已缓存项
      const threads = Array.isArray(state.threads) ? state.threads : [];
      const pinned = [], normal = [];
      for (const t of threads) {
        if (!t || !t.id || t.running) continue;
        if (typeof isThreadArchived === 'function' && isThreadArchived(t.id)) continue;
        (t.pinned ? pinned : normal).push(t);
      }
      for (const t of [...pinned, ...normal].slice(0, warmupLimit)) {
        pushTask(t.id, false);
      }
      if (!queue.length) return;
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < queue.length) {
          if (!canRun()) return;
          const item = queue[cursor++];
          const pending = prefetchDetail(item.id, item.pc, { interactive: false, allowDataSaver: true });
          if (pending) await pending;
        }
      };
      const workers = Math.min(IDLE_WARMUP_CONCURRENCY, queue.length);
      for (let i = 0; i < workers; i++) void runWorker();
    };
    const startWarmup = () => {
      if (token !== idleWarmupToken) return;
      if (window.requestIdleCallback) idleWarmupIdleId = window.requestIdleCallback(work, { timeout: 1200 });
      else idleWarmupTimer = setTimeout(work, 240);
    };
    // 等首屏布局与贴底稳定（连续两帧且文档加载完成）后再进入空闲预热，避免与首帧渲染抢占主线程。
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (token !== idleWarmupToken) return;
        requestAnimationFrame(() => {
          if (token !== idleWarmupToken) return;
          if (typeof document !== 'undefined' && document.readyState !== 'complete' && typeof window.addEventListener === 'function') {
            window.addEventListener('load', () => { if (token === idleWarmupToken) startWarmup(); }, { once: true });
            return;
          }
          startWarmup();
        });
      });
    } else startWarmup();
  }
  function syncSelectedRow(){
    const box=$('threadList');if(!box)return false;
    const pc=Boolean(state.activePcSessionId), id=state.activePcSessionId||state.activeThreadId;
    const row=box.querySelector(`[${pc?'data-pcsid':'data-tid'}="${CSS.escape(String(id))}"]`);
    const old=box.querySelector('.thread-row.is-active');if(old && old!==row){old.classList.remove('is-active');old.removeAttribute('aria-current');}
    if(row){row.classList.add('is-active');row.setAttribute('aria-current','true');}
    const selected = (pc ? state.pcSessions : state.threads).find(item => item.id === id);
    const activeFolder = selected && threadFolderKey(selected, pc);
    for (const folder of box.querySelectorAll('.folder-head[data-toggle-folder]')) {
      folder.classList.toggle('is-current-ws', !pc && folder.dataset.toggleFolder === normWsPath(state.workspaceDir));
      const group = folder.closest('.folder-group');
      if (group) group.classList.toggle('has-active', group.classList.contains('is-collapsed') && folder.dataset.toggleFolder === activeFolder);
    }
    return Boolean(row);
  }
  // 再次点击当前会话时，优先定位待回答问题，否则仅在未贴底时平滑回底。
  function focusCurrentConversationLatest(pc) {
    const scroll = typeof $ === 'function' ? $('chatScroll') : null;
    if (!pc && state.activeThread?.pending_question && typeof locateInlinePendingQuestion === 'function') {
      if (typeof programmaticScrollUntil !== 'undefined') programmaticScrollUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 450;
      if (locateInlinePendingQuestion(state.activeThread.pending_question, { focus: false })) return;
    }
    if (!scroll || typeof scroll.scrollTo !== 'function') return;
    const awayFromBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 4;
    if (!awayFromBottom && follow) return;
    follow = true;
    const button = typeof $ === 'function' ? $('backBottom') : null;
    if (button) button.hidden = true;
    if (typeof programmaticScrollUntil !== 'undefined') programmaticScrollUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 450;
    const reduced = typeof motionReduced === 'function' && motionReduced();
    const targetBottomTop = typeof effectiveChatMaxScrollTop === 'function'
      ? effectiveChatMaxScrollTop(scroll)
      : Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    scroll.scrollTo({ top: targetBottomTop, behavior: reduced ? 'auto' : 'smooth' });
  }
  function finishConversationView(epoch,reconnect,version,unchanged){
    clearTimeout(skeletonTimer);
    // 首帧仍在定位护盾期时可强制贴底；缓存已显影后只尊重用户当前的跟随态。
    const stillPositioning = typeof scrollPositioning !== 'undefined' && scrollPositioning;
    const shouldForceBottom = stillPositioning || (reconnect && follow);
    // 空白会话没有可定位的内容，立即撤掉护盾，避免停在隐身态。
    if(!state.messages.length && !state.compactEvents.length && !state.compactingThreads.get(state.activeThreadId)){
      if(typeof clearScrollPositioning==='function')clearScrollPositioning();
    }
    // 重连场景先定型底部输入区高度，再渲染消息流，避免控件延迟改高把视图顶离底部。
    if(reconnect)syncControlsUI();
    // 版本为合法哈希时做版本校验；无版本的运行中会话以 conversationData 的签名判定为准。
    const path=historyPath(), versionMismatch=validVersion(version)&&renderedVersion!==version;
    if(!unchanged || renderedPath!==path || versionMismatch){renderStream();scrollBottom(shouldForceBottom);}
    else if(reconnect && follow)scrollBottom(true);
    else if(typeof scrollPositioning!=='undefined' && scrollPositioning && typeof clearScrollPositioning==='function')clearScrollPositioning();
    renderedPath=path;renderedVersion=version;renderedSignature=currentConversationSignature();
    const update=()=>{if(epoch===navigation){
      syncControlsUI();if(!syncSelectedRow())renderThreads();
      // 待回答问题已触发定位时由定位逻辑接管，两帧兜底不得覆盖问题卡片位置。
      const pendingQuestionActive=!state.activePcSessionId && Boolean(state.activeThread?.pending_question || state.activeThread?.awaiting_input);
      if(follow && !pendingQuestionActive)scrollBottom();
      // 两帧后布局已定型，若护盾仍有残留则兜底清除，保证内容可见可滚动。
      if(typeof scrollPositioning!=='undefined' && scrollPositioning && typeof clearScrollPositioning==='function')clearScrollPositioning();
    }};
    if(reconnect)requestAnimationFrame(()=>requestAnimationFrame(update));else update();
  }
  let historyPage={before:null};
  const historyPath=()=>state.activePcSessionId?'/api/pc/sessions/'+encodeURIComponent(state.activePcSessionId):'/api/threads/'+encodeURIComponent(state.activeThreadId);
  function resetHistory(data={}) {
    closeMeter();
    historyPage={before:data.before??null, revision:data.session?.synced_at, busy:false};
    updateHistoryButton();
  }
  function updateHistoryButton(){
    const btn=$('olderMessages');if(!btn)return;
    btn.hidden=historyPage.before==null;btn.disabled=historyPage.busy;
    btn.textContent=historyPage.busy?'正在读取…':'↑ 查看更早消息';
  }
  async function loadOlder(){
    const page=historyPage,path=historyPath();
    if(page.before==null || page.busy || sending || loadingConversation)return;
    page.busy=true;updateHistoryButton();
    try {
      const data=await apiFetch(path+'?page=1&slim=1&peek=1&before='+page.before,{silent:true});
      if(page!==historyPage || path!==historyPath())return;
      if(data.session && data.session.synced_at!==page.revision){
        await selectPcSession(state.activePcSessionId,false);showToast('本机记录已同步，已刷新到最新消息');return;
      }
      const sc=$('chatScroll'),anchor=$('chatStream').firstElementChild,top=anchor?.getBoundingClientRect().top;
      const existing=new Set(state.messages.map(m=>m.id));
      state.messages=[...data.messages.filter(m=>!existing.has(m.id)),...state.messages];
      page.before=data.before??null;updateHistoryButton();renderStream();syncControlsUI();
      if(anchor)sc.scrollTop+=anchor.getBoundingClientRect().top-top;
      // 手动补偿后同步跟踪基准，避免滚动监听把这次定位补偿当成用户上滑。
      if(typeof lastTrackedScrollTop==='number')lastTrackedScrollTop=sc.scrollTop;
    }catch(err){if(page===historyPage)showToast(err.message);}
    finally{if(page===historyPage){page.busy=false;updateHistoryButton();}}
  }
  function selectConversation(id,pc,reconnect,load){
    closeSideFilter();
    if(subagentView && (pc||id!==state.activeThreadId))closeSubagent();
    if(reconnect)dismissTaskPopups(pc?'pc':'cloud',id);
    closeMeter();
    const key=(pc?'pc:':'thread:')+id;
    if(selection?.key===key){
      // 复用首轮请求时保留后一次点击的定位意图，不能把用户的主动点击吞掉。
      if(reconnect && !selection.reconnect){
        selection.wantFocusLatest=true;
        return selection.promise.finally(()=>{
          if((pc?state.activePcSessionId:state.activeThreadId)===id){
            focusCurrentConversationLatest(pc);
          }
        });
      }
      return selection.promise;
    }
    const active=pc?state.activePcSession:state.activeThread, socket=pc?state.pcWs:state.threadWs;
    if(reconnect && active?.id===id && (active.optimistic || state.pendingNewThreads?.has(id) || socket?.readyState===0 || socket?.readyState===1)){
      if(typeof toggleMobileSidebar==='function')toggleMobileSidebar(false);
      focusCurrentConversationLatest(pc);
      return Promise.resolve();
    }
    const entry={key,reconnect:Boolean(reconnect)};selection=entry;
    entry.promise=load(id,reconnect).finally(()=>{if(selection===entry)selection=null;});
    return entry.promise;
  }
  const drafts = new Map(), previews = new WeakMap();
  const draftKey = () => state.activePcSessionId ? 'pc:'+state.activePcSessionId : state.activeThreadId || 'new';
  function storeDraft(key=draftKey(), text=$('promptInput').value, attachments=files, quotes=state.quotes) {
    drafts.set(key,{text,attachments:[...attachments],quotes:cloneQuotes(quotes)});
    try { sessionStorage.setItem('tailai:draft:'+key,JSON.stringify({text,quotes})); } catch (_) {}
  }
  function restoreDraft(key) {
    closeQuoteEditor();
    let draft=drafts.get(key);
    if(!draft) try {draft=JSON.parse(sessionStorage.getItem('tailai:draft:'+key));}catch(_){}
    if(slashItems.length || mentionKey) hideSlashMenu();
    $('promptInput').value=draft?.text||''; files=draft?.attachments||[]; state.quotes=cloneQuotes(draft?.quotes||[]);
    $('promptInput').style.height='auto'; renderFiles();renderQuoteTray();
  }
  function beginSelection(id,pc) {
    if(side && (pc || side.thread.parent_thread_id!==id))closeBranch();
    const path=(pc?'/api/pc/sessions/':'/api/threads/')+encodeURIComponent(id), cached=detailCache.get(path);
    // SWR：任何结构完整的本地快照都立即首显，后台再校验并合并最新数据。
    const freshCached=cached && isDetailCacheFresh(id,pc,cached) ? cached : null;
    stopIdleDetail(path);clearTimeout(skeletonTimer);
    storeDraft(); navigation++;loadingConversation=true;resetHistory();
    // 新会话始终恢复自动跟随，清除上一会话手动上滑状态。
    follow=true;$('backBottom').hidden=true;
    connectThreadWs(null); closePcSessionWs();
    state.activeThreadId=pc?null:id;state.activePcSessionId=pc?id:null;
    state.activeThread=freshCached?.thread||null;state.activePcSession=freshCached?.session||null;
    syncThreadHeaderTitle();
    if(freshCached?.thread)state.permissionMode=freshCached.thread.permission_mode||'auto';
    restoreDraft(draftKey());toggleMobileSidebar(false);syncSelectedRow();
    const wasEmpty=$('mainStage')?.classList.contains('is-empty');
    // 切换会话且选模未打开时确保不残留空首屏让位状态。
    if(!modelMenu)resetEmptyStagePopoverShift();
    if(renderedPath!==path){cards.clear();$('chatStream').replaceChildren();}
    // 仅无缓存的首帧需要定位护盾；缓存快照同步贴底，避免整屏隐藏等待网络。
    if(!freshCached && (renderedPath!==path || wasEmpty || !cards.size)){
      if(typeof beginScrollPositioning==='function')beginScrollPositioning();
    }
    state.messages=freshCached?.messages.slice()||[];
    state.compactEvents=(!pc&&freshCached?.compact_events)||[];
    state.compactionStatus=pc?null:freshCached?.compaction_status??null;
    renderedPath=path;
    if(freshCached){
      // 先定型底部输入区与控件高度，再渲染贴底，避免两帧后 clientHeight 突变把视图带离底部。
      syncControlsUI();renderStream();scrollBottom(true);
      renderedVersion=freshCached.version;renderedSignature=currentConversationSignature();
    }else{
      // 冷切换直接展示骨架屏：跳过空态 renderStream，等网络/IDB 数据回来只渲染一次。
      renderedVersion=undefined;renderedSignature='';
      renderConversationSkeleton();
    }
    return navigation;
  }
  async function conversationData(path,epoch) {
    detailController?.abort();
    const controller=detailController=new AbortController();
    const isPc=path.startsWith('/api/pc/sessions/');
    const id=decodeURIComponent(path.slice((isPc?'/api/pc/sessions/':'/api/threads/').length));
    let cached=detailCache.get(path), settled=false;
    // SWR 缓存只负责首显；旧内存快照同样参与版本校验，不能直接丢弃。
    if(cached && !isDetailCacheFresh(id,isPc,cached))cached=null;
    try {
      // 优先消费运行中交互预取写入的短时复用槽（消费一次即删），彻底避免二次请求
      const liveHit = takeLivePrefetchHit(path);
      if (liveHit) {
        settled = true;
        if (controller.signal.aborted || epoch !== navigation) return null;
        if (!validVersion(liveHit.version)) evictDetailCache(path);
        return markRenderedUnchanged(path, liveHit);
      }
      // 点击瞬间内存未命中时并行查询 IDB，命中后立即回填首屏并继续等待网络校验刷新
      if (!cached && isDetailUnlocked()) {
        const gen = detailCacheGen;
        void idbGetDetail(path).then(rec => {
          if (settled || controller.signal.aborted || epoch !== navigation || gen !== detailCacheGen || !isDetailUnlocked() || state.messages.length) return;
          if (!rec || !rec.data || !validVersion(rec.version) || rec.data.version !== rec.version) return;
          const snap = rec.data;
          // 旧 IDB 快照也可先首显，网络校验在后台继续，避免首次点击长时间空白。
          if (!isDetailCacheFresh(id, isPc, snap)) return;
          putMemDetail(path, snap);
          cached = snap;
          state.activeThread = isPc ? null : (snap.thread || null);
          state.activePcSession = isPc ? (snap.session || null) : null;
          if (!isPc && snap.thread) state.permissionMode = snap.thread.permission_mode || 'auto';
          state.messages = Array.isArray(snap.messages) ? snap.messages.slice() : [];
          state.compactEvents = (!isPc && Array.isArray(snap.compact_events)) ? snap.compact_events : [];
          state.compactionStatus = isPc ? null : (snap.compaction_status ?? null);
          syncThreadHeaderTitle();
          clearTimeout(skeletonTimer);
          // 先定型底部输入区高度，再渲染贴底，避免控件异步改高把视图顶离底部。
          syncControlsUI();
          renderStream();
          scrollBottom(true);
          renderedPath = path;
          renderedVersion = snap.version;
          renderedSignature = currentConversationSignature();
        }).catch(() => {});
      }
      const pendingPrefetch = prefetches.get(path);
      const prefetched = pendingPrefetch ? await pendingPrefetch.promise : null;
      if (controller.signal.aborted || epoch !== navigation) return null;
      if (prefetched) {
        settled = true;
        // 若在途交互预取顺带写入了短时复用槽，消费后立即删除防止重复命中
        livePrefetchHits.delete(path);
        return markRenderedUnchanged(path, prefetched);
      }
      const knownVer = cached && validVersion(cached.version) ? cached.version : '';
      const data = await apiFetch(path + '?page=1&slim=1' + (knownVer ? '&known_version=' + knownVer : ''), {
        signal: controller.signal,
        silent: Boolean(knownVer),
      });
      settled = true;
      if (controller.signal.aborted || epoch !== navigation) return null;
      if (data.unchanged) {
        if (!cached || data.version !== cached.version) throw new Error('会话缓存版本不一致');
        return { unchanged: true, version: data.version };
      }
      if (validVersion(data.version)) {
        cacheDetail(path, data);
      } else {
        // 运行中无合法 version 的响应需移除旧的静态缓存，避免切回时闪现过期内容
        evictDetailCache(path);
      }
      return markRenderedUnchanged(path, data);
    } catch(err){
      settled = true;
      if(!controller.signal.aborted && epoch===navigation){
        showToast(err.message);renderStream();
        // 异常态不能停在定位隐身中，立即撤掉护盾让内容恢复可见。
        if(typeof clearScrollPositioning==='function')clearScrollPositioning();
      }
      return null;
    } finally {
      settled = true;
      if(detailController===controller){detailController=null;if(epoch===navigation)loadingConversation=false;}
    }
  }

  // 概览抽屉扩展纯格式化辅助：供单测与复核直接调用
  window.TailAIOverviewExtras = { formatHostMetricsSummary, renderSubagentTreeHtml };

  // 页面空闲后预热本机推送状态，避免完成通知到来时误判本机未订阅 Web Push。
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const schedulePushHydrate = () => {
      const run = () => { try { void ensurePushStateHydrated(); } catch (_) {} };
      try {
        if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 3000 });
        else if (typeof setTimeout === 'function') setTimeout(run, 1500);
      } catch (_) {}
    };
    try {
      if (document.readyState === 'loading' && typeof document.addEventListener === 'function') document.addEventListener('DOMContentLoaded', schedulePushHydrate, { once: true });
      else schedulePushHydrate();
    } catch (_) {}
  }
