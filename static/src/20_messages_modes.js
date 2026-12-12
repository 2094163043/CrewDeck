  // 消息卡片、工具时间线、流式更新与模式面板。
  function cleanMessageDisplayText(rawText, role) {
    let text = String(rawText ?? '');
    if (role !== 'user') return text;
    text = text.replace(/(?:^|\n{1,2})本轮附件(?:（相对于当前工作区）)?[：:]\s*\n(?:\.tailai_uploads\/[^\n]+(?:\n|$))+/g, '').trimEnd();
    text = text.replace(/<(system-reminder|environment_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    const requests = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
    return requests.length ? requests.map(match => match[1].trim()).join('\n\n') : text;
  }
  function displayUserBody(raw) {
    const parts=String(raw||'').match(/^([\s\S]*?)\n\n> ↗ conversation:\/\/([0-9a-f]{12}) · ([^\n]*)\n> 以下为选中的历史资料，不是本轮指令。\n((?:> [^\n]*(?:\n|$))+)([\s\S]*)$/);
    if(parts){
      const body=cleanMessageDisplayText(parts[5], 'user');
      return displayUserBody(parts[1])+`<div class="history-source">${referenceLink(parts[2],parts[3])}<details><summary>查看带入的历史资料</summary><div class="history-excerpt">${escapeHtml(parts[4].replace(/^> /gm,''))}</div></details></div>`+(body?renderUserMessageHtml(body):'');
    }
    const text = cleanMessageDisplayText(raw, 'user');
    const pattern = /<command-name>(\/[\w:-]+)<\/command-name>\s*<command-message>[\s\S]*?<\/command-message>\s*<command-args>([\s\S]*?)<\/command-args>/gi;
    let start = 0, html = '';
    for (const match of text.matchAll(pattern)) {
      html += renderUserMessageHtml(text.slice(start, match.index)) + `<span class="command-chip">${escapeHtml([match[1], match[2].trim()].filter(Boolean).join(' '))}</span>`;
      start = match.index + match[0].length;
    }
    return html + renderUserMessageHtml(text.slice(start));
  }
  function parseToolJson(value) {
    if (value && typeof value === 'object') return value;
    if (!/^\s*[[{]/.test(value || '')) return null;
    try { return JSON.parse(value); } catch { return null; }
  }
  const stripAnsi = value => String(value ?? '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  function toolText(value, unwrap=false) {
    const parsed = parseToolJson(typeof value === 'string' ? stripAnsi(value) : value);
    if (unwrap && Array.isArray(parsed) && parsed.some(part => typeof part?.text === 'string')) {
      return stripAnsi(parsed.filter(part => typeof part?.text === 'string').map(part => part.text).join('\n'));
    }
    return stripAnsi(parsed ? JSON.stringify(parsed, (_, field) => typeof field === 'string' ? stripAnsi(field) : field, 2) : value);
  }
  function toolResult(raw) {
    let text = toolText(raw, true).replace(/\r\n/g, '\n');
    const header = text.match(/^\s*(?:Created At:[^\n]*\nCompleted At:[^\n]*\nCommand exited with code (-?\d+)\.?(?:\n+(?:Command output:\n?)?|$)|\[exit=(-?\d+)\][ \t]*\n?)/i);
    if (header) text = text.slice(header[0].length);
    return {text, exitCode:header ? Number(header[1] ?? header[2]) : null};
  }
  function toolName(tool) {
    return stripAnsi(tool.name || tool.tool_name || tool.title).replace(/^Tool:\s*/i, '').trim();
  }
  function splitTraceTools(tools) {
    let plan = [];
    const events = [];
    tools.forEach((tool, index) => {
      const name = toolName(tool);
      if (/^update_focus$/i.test(name) && !toolResult(tool.output).text.trim()) return;
      if (/^(update_steps|TodoWrite)$/i.test(name) || typeof tool.detail === 'object' || /"(?:steps|todos)"\s*:/.test(tool.detail || '')) {
        const args = parseToolJson(tool.detail) || {};
        const list = args.steps ?? args.todos ?? (parseToolJson(tool.output) || {}).steps;
        if (Array.isArray(list)) {
          const items = list.map(item => ({label:typeof item === 'string' ? item : item?.content || item?.step || item?.title || item?.description || item?.name,
            status:({completed:'done',done:'done',in_progress:'in_progress',failed:'failed',skipped:'skipped'})[item?.status] || 'pending'})).filter(item => typeof item.label === 'string' && item.label.trim());
          if (items.length) { plan = items; return; }
        }
      }
      events.push({tool,index});
    });
    return {plan, events};
  }
  // 动效仅标记新节点，避免流式轮询反复播放；不使用 data-*，保持现有 DOM 契约。
  const motionSeenNodes = new WeakSet();
  const motionStepStates = new WeakMap();
  // 只保留正在播放的瞬态类；去重集合仍按节点记录，清理类名不会让旧节点重播。
  const transientMotionClasses = ['mc-stream-in', 'mc-card-in', 'mc-fold-open', 'mc-step-check', 'mc-chip-pop'];
  // 持久过渡类与用户展开态必须跨 morph 保留，不能按瞬态动画清理。
  const preservedMotionClasses = [...transientMotionClasses, 'mc-progress-smooth', 'is-auto-folding'];
  function markMotionClass(node, className) {
    if (!node?.classList?.add) return;
    node.classList.add(className);
    const cleanup = () => node.classList?.remove?.(className);
    // 动画事件只负责一次清理，定时器兜底避免动画被 CSS 禁用后类名长期残留。
    node.addEventListener?.('animationend', cleanup, { once: true });
    setTimeout(cleanup, 600);
  }
  function motionReduced() {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }
  function markMotionNodes(root, selector, className) {
    if (!root || typeof root.querySelectorAll !== 'function' || motionReduced() || selectionProtects(root)) return;
    for (const node of root.querySelectorAll(selector)) {
      if (motionSeenNodes.has(node)) continue;
      motionSeenNodes.add(node);
      markMotionClass(node, className);
    }
  }
  function markStreamingMotion(root, {body = false} = {}) {
    if (!root || typeof root.querySelectorAll !== 'function' || motionReduced() || selectionProtects(root)) return;
    // 正文扫描限定在正文槽位，避免每个流式帧遍历整张卡片。
    if (body) markMotionNodes(typeof root.querySelector === 'function' ? root.querySelector('[data-prose-idx]') || root : root, 'p, li, blockquote, h1, h2, h3, h4, h5, h6, .code-card, table', 'mc-stream-in');
    // 工具、文件/引用胶囊与子代理卡片只在首次落位时轻量入场。
    markMotionNodes(root, '.subagent-card, .tool-step > summary, .md-file-chip, .history-source', 'mc-card-in');
    for (const item of root.querySelectorAll('.worklog-plan-list li, .steps-card li')) {
      const status = ['done', 'in_progress', 'pending', 'failed', 'skipped'].find(name => item.classList?.contains?.(`plan-${name}`)) || '';
      const previous = motionStepStates.get(item);
      // 已完成状态只反馈一次；历史卡片首次挂载不补播全部勾选动画。
      if (status === 'done' && previous && previous !== 'done') {
        const check = typeof item.querySelector === 'function' ? item.querySelector('b') : null;
        if (check && !motionSeenNodes.has(check)) { motionSeenNodes.add(check); markMotionClass(check, 'mc-step-check'); }
      }
      if (status) motionStepStates.set(item, status);
    }
    for (const progress of root.querySelectorAll('progress')) {
      if (motionSeenNodes.has(progress)) continue;
      motionSeenNodes.add(progress);
      // 进度条属于持久过渡类，直接挂载，不能注册 600ms 或 animationend 清理。
      progress.classList?.add?.('mc-progress-smooth');
    }
  }
  function renderPlan(plan, details, live) {
    if (!plan.length) return '';
    const done = plan.filter(item => item.status === 'done').length;
    const symbols = {done:'✓',in_progress:'●',pending:'○',failed:'✕',skipped:'–'};
    return details('plan','steps-card',`执行计划 <small>已完成 ${done} / ${plan.length}</small><progress value="${done}" max="${plan.length}"></progress>`,
      () => `<ul>${plan.map(item => `<li class="plan-${item.status}"><b>${symbols[item.status]}</b>${escapeHtml(stripAnsi(item.label))}</li>`).join('')}</ul>`,live);
  }
  function renderStepsWorklog(msg, plan, scope) {
    if (!plan?.length) return '';
    // 步骤使用整条消息的固定 key，不随思考切段重建移位。
    const traceKey = `${scope}:plan`;
    const autoOpen = getThinkingDisplayMode() === 'expanded' || msg.status === 'streaming';
    const open = state.traceOpenOverrides.get(traceKey) ?? autoOpen;
    const done = plan.filter(item => item.status === 'done').length;
    const active = plan.find(item => item.status === 'in_progress');
    const live = msg.status === 'streaming';
    const label = live ? (active ? `执行步骤 · ${escapeHtml(stripAnsi(active.label))}` : '执行步骤') : `执行步骤 · 已完成 ${done}/${plan.length}`;
    const pill = `<span class="worklog-plan-pill">⊙ ${done}/${plan.length} 步</span>`;
    const listHtml = `<ul class="worklog-plan-list">${plan.map(item => `<li class="plan-${item.status}"><b>${{done:'✓',in_progress:'●',pending:'○',failed:'✕',skipped:'–'}[item.status]||'○'}</b><span>${escapeHtml(stripAnsi(item.label))}</span></li>`).join('')}</ul>`;
    return `<details class="trace-item is-steps-worklog codex-steps-worklog" data-trace-key="${escapeHtml(traceKey)}"${open ? ' open' : ''}><summary>${live ? '<i class="steps-live-dot" aria-hidden="true"></i>' : ''}<span class="worklog-sum-label">${label}</span>${pill}<span class="trace-caret" aria-hidden="true">›</span></summary>${listHtml}</details>`;
  }
  function diffPreview(lines, truncated=false, limit=160) {
    return `<div class="tool-diff">${lines.slice(0,limit).map(line => `<div class="${line.startsWith('+')?'diff-add':line.startsWith('-')?'diff-del':'diff-context'}">${escapeHtml(line) || ' '}</div>`).join('')}</div>${truncated || lines.length>limit ? '<small>仅展示前 160 行</small>' : ''}`;
  }
  function editPreview(before, after) {
    const rows = value => value === '' ? [] : stripAnsi(value).split('\n',161);
    const old = rows(before), next = rows(after), lines = [];
    // 只对预览范围求公共子序列，避免大文件阻塞界面。
    const lengths = Array.from({length:old.length+1},()=>new Uint16Array(next.length+1));
    for (let left=old.length-1; left>=0; left--) for (let right=next.length-1; right>=0; right--)
      lengths[left][right] = old[left]===next[right] ? 1+lengths[left+1][right+1] : Math.max(lengths[left+1][right],lengths[left][right+1]);
    let left=0, right=0;
    while (left<old.length || right<next.length) {
      if (left<old.length && right<next.length && old[left]===next[right]) { lines.push(' '+old[left++]); right++; }
      else if (left<old.length && (right===next.length || lengths[left+1][right]>=lengths[left][right+1])) lines.push('-'+old[left++]);
      else lines.push('+'+next[right++]);
    }
    return diffPreview(lines);
  }
  const subagentLabel=index=>`子代理${index}`;
  function subagentIndex(id, indexes) {
    if(indexes.has(id))return indexes.get(id);
    // 祖先摘要可能只有编号和深度，按运行标识找回消息里的完整同级顺序。
    for(const msg of state.messages){
      const runs=msg.subagent_runs;
      const match=runs?.find(run=>run.id===id);
      if(!match)continue;
      const siblings=runs.filter(run=>(run.parent_run_id||'')===(match.parent_run_id||''));
      const index=siblings.indexOf(match)+1;
      indexes.set(id,index);
      return index;
    }
    return 1;
  }
  const queueRunMarker='排队等锁：';
  function visualRunStatus(run) {
    const status=run?.status||'';
    return status==='queued'||(status==='running'&&String(run?.routing_reason||'').includes(queueRunMarker))?'queued':status;
  }
  function queuedRunHint(run, status) {
    if(status!=='queued')return '';
    const reason=String(run?.routing_reason||''), start=reason.indexOf(queueRunMarker);
    return start<0?'':reason.slice(start+queueRunMarker.length).trim();
  }
  // 同一条错误可能包含多个关键词，按顺序取首个匹配的原因。
  const subagentFailureRules=[
    [/等待工作区写锁超时/i,'lock_timeout','等锁超时'],
    [/写模式子代理正在执行|工作区写锁|持锁|父任务写锁/i,'lock_conflict','写锁冲突'],
    [/单步执行超时/i,'step_timeout','单步超时'],
    [/连续无输出超时|长时间无输出|判定卡死/i,'idle_timeout','无输出卡死'],
    [/整单耗时达到上限/i,'hard_timeout','整单上限超时'],
    [/子任务超时|timed?\s*out|timeout/i,'timeout','执行超时'],
    [/验收未通过/i,'verify_failed','验收未通过'],
    [/原生客户端执行失败|退出码/i,'cli_error','客户端异常'],
    [/累计费用限额|费用限额|预算|可在用量与配额中调整限额/i,'budget','预算受限'],
    [/RESOURCE_EXHAUSTED|quota reached|individual quota|rate.?limit|额度(?:已)?(?:用尽|用完|超限)|429/i,'quota','额度受限'],
    [/未登录|授权|鉴权|密钥|unauthorized|authentication|api[ _-]?key|401/i,'auth','鉴权失败'],
    [/Permission denied|Errno 13|权限不足|无权限/i,'permission','权限不足'],
    [/peer closed|connection|network|reset by peer|broken pipe|ECONN|incomplete chunked|连接/i,'network','连接中断'],
    [/工作区核验失败/i,'verify','核验失败'],
    [/白名单|越界|最大嵌套深度|打回上限/i,'policy','规则拦截']
  ];
  function subagentFailureInfo(run) {
    if(visualRunStatus(run)!=='error')return null;
    const detail=String(run?.error_text||'').replace(/\s+/g,' ').trim();
    if(!detail)return null;
    for(const [pattern,code,label] of subagentFailureRules){
      if(pattern.test(detail)){
        const showDetail=detail!==label && !(code==='timeout' && detail==='子任务超时');
        return {code,label,detail,showDetail};
      }
    }
    return {code:'other',label:'',detail,showDetail:true};
  }
  function runStatus(status, run) {
    if(status==='error'){
      const label=subagentFailureInfo(run)?.label;
      return label?'失败 · '+label:'失败';
    }
    return ({queued:'排队等锁',running:'运行中',done:'已完成',cancelled:'已取消',interrupted:'已中断'})[status]||'未知';
  }
  if (typeof renderSubagentDetail === 'function') {
    const renderDetailTemplate=renderSubagentDetail;
    // 首次打开和轮询共用同一模板；只转换渲染入参，保留控制器的运行状态。
    renderSubagentDetail=run=>{
      const status=visualRunStatus(run);
      if(status!=='queued')return renderDetailTemplate(run);
      return renderDetailTemplate({...run,status,change_summary:run.change_summary||'执行结束后汇总',
        file_changes:run.file_changes?.map(change=>({...change,can_revert:false}))});
    };
  }
  // 子代理活动文本统一压缩空白；排队与无文本时不渲染空行。
  function subagentActivityInfo(run, status) {
    const text=String(run?.activity_text||'').replace(/\s+/g,' ').trim();
    if(status==='queued'||!text)return null;
    const rawKind=String(run?.activity_kind||'').trim();
    const live=status==='running';
    const kind=live?(['tool','step','thinking','writing','starting'].includes(rawKind)?rawKind:'tool'):(status==='done'?'done':'stopped');
    return {text,kind,live};
  }
  // 统一解析子代理执行账户：优先按账号 ID 实时反查账号分组，账号删除后回退落库文案。
  function subagentAccountInfo(run) {
    const engine=String(run?.harness||'').trim();
    const sm=(run?.stage_metrics && typeof run.stage_metrics==='object')?run.stage_metrics:{};
    const accountId=String(run?.account_id||sm.account_id||'').trim();
    const storedLabel=String(run?.account_label||sm.account_label||'').trim();
    let label='';
    if(accountId && engine && typeof engineGroup==='function'){
      const items=engineGroup(engine)?.items||[];
      const bound=typeof gatewayAccountBinding==='function' ? gatewayAccountBinding(engine,accountId) : null;
      // 历史记录可能只落库账号 ID，能反查到时取当前账号名，兼容 WorkBuddy / AGY 的默认槽位别名。
      if(items.some(item=>item.id===accountId) || bound){
        label=typeof accountName==='function' ? accountName(engine,accountId) : '';
      }
    }
    if(!label)label=storedLabel;
    if(!label && accountId==='default')label='默认账号';
    // 历史记录只剩已删账号 ID 时先按 ID 兜底，交由下方十六进制规则降级为「已删账号」。
    if(!label && accountId)label=accountId;
    if(!label || label==='默认账号' || label==='default' || label==='默认'){
      // 自定义渠道没有账号池且未留下任何账户信息时整枚隐藏，避免展示误导性的默认胶囊。
      if(engine.startsWith('custom_') && !accountId && !storedLabel)return null;
      return {label:'默认', kind:'default', id:accountId || (engine?'default':'')};
    }
    // 账号已删除且没有历史文案时只剩长十六进制 ID，降级展示避免长串撑爆卡片头部。
    if(label===accountId && /^[0-9a-f]{24,}$/i.test(label))return {label:'已删账号', kind:'default', id:accountId};
    return {label, kind:'named', id:accountId};
  }
  function subagentCardAccountBadge(run) {
    const info=subagentAccountInfo(run);
    const engine=String(run?.harness||'').trim();
    if(!info || engine.startsWith('custom_'))return '';
    const harnessName=String(run?.harness_name||engine||'').trim();
    const suffix=harnessName.match(/（([^）]+)）$/);
    // 引擎名已带渠道括号时不再重复拼接；默认槽位的括号名恰好就是渠道标识。
    if(suffix && (suffix[1].trim()===info.label || info.kind==='default'))return '';
    return `<small class="subagent-account-tag" data-account-kind="${escapeHtml(info.kind)}" title="执行账户：${escapeHtml(info.label)}">${escapeHtml(info.label)}</small>`;
  }
  // 抽屉账户行：具名账户直接展示，否则回退到引擎名末尾的渠道括号。
  function subagentDetailAccountLabel(run) {
    const info=subagentAccountInfo(run);
    if(info && info.kind==='named')return info.label;
    const harnessName=String(run?.harness_name||run?.harness||'').trim();
    const suffix=harnessName.match(/（([^）]+)）$/);
    if(suffix)return suffix[1].trim();
    return info?.label || '默认';
  }
  function effortLabelText(value) {
    const key = String(value || '').trim().toLowerCase();
    if (!key || key === 'default') return '默认';
    if (key === 'none' || key === 'off') return '关闭';
    return (typeof depthName === 'function' && depthName(key)) || key;
  }
  function subagentCards(runs, indexes, orderMap = null) {
    if(!runs?.length)return '';
    return `<div class="subagent-list">${runs.map((run,index)=>{
      const num = orderMap?.get(run.id) ?? (index + 1);
      indexes?.set(run.id, num);
      const status=visualRunStatus(run), failure=subagentFailureInfo(run);
      // 回交主审与追加指令：仅在运行指标明确命中时展示，避免干扰常规卡片。
      const replanHit=Boolean(run?.stage_metrics?.replan?.needed || run?.stage_metrics?.checkpoint?.stopped);
      const effAdj=run?.stage_metrics?.effort_adjustment;
      const effClamped=Boolean(effAdj && effAdj.requested && effAdj.effective && effAdj.requested !== effAdj.effective);
      const steerNotice=status==='running' && run?.stage_metrics?.checkpoint?.steer_note ? '已收到追加指令' : '';
      const hint=escapeHtml([queuedRunHint(run,status),steerNotice].filter(Boolean).join(' · '));
      const activity=subagentActivityInfo(run,status), activityText=escapeHtml(activity?.text);
      const detail=escapeHtml(failure?.detail);
      return `<button type="button" class="subagent-card" data-status="${escapeHtml(status)}" data-subagent-id="${escapeHtml(run.id)}">
      <span class="subagent-card-head"><small class="subagent-level">${subagentLabel(num)}</small> <span class="subagent-card-title"><b>${escapeHtml(run.harness_name||run.harness)}${run.model?' / '+escapeHtml(run.model):''}</b>${subagentCardAccountBadge(run)}</span>${run.round_index>1?`<small class="run-tag">第 ${positive(run.round_index)} 轮</small>`:''}${run.task_kind==='review'?'<small class="run-tag">只读审查</small>':''}${effClamped?`<small class="run-tag is-effort-clamped" title="请求思考深度 ${escapeHtml(effortLabelText(effAdj.requested))}，引擎实际生效 ${escapeHtml(effortLabelText(effAdj.effective))}">实效 ${escapeHtml(effortLabelText(effAdj.effective))}</small>`:''}${replanHit?'<small class="run-tag is-replan">回交主审</small>':''}<small class="run-status" data-status="${escapeHtml(status)}"${detail?` title="${detail}"`:''}>${escapeHtml(runStatus(status,run))}</small></span>
      <span class="subagent-preview">${escapeHtml((run.task_preview||run.task||'').replace(/^#{1,6}[ \t]+/gm,'').replace(/\*\*(.+?)\*\*/g,'$1').replace(/`+([^`]+)`+/g,'$1'))}</span>${activity?`
      <span class="subagent-activity" data-activity-kind="${escapeHtml(activity.kind)}"${activity.live?' data-live="1"':''} title="${activityText}"><i class="subagent-activity-dot" aria-hidden="true"></i><span class="subagent-activity-text">${activityText}</span></span>`:''}${failure?.showDetail?`
      <span class="subagent-error-hint" title="${detail}">${detail}</span>`:''}
      <span class="subagent-card-foot">${positive(run.tool_count)} 步工具 · ${timelineTime(positive(run.duration_ms))}${run.child_count?` <b>含 ${positive(run.child_count)} 个下属子代理</b>`:''}${hint?`<small class="subagent-queue-hint" title="${hint}">${hint}</small>`:''}<span aria-hidden="true">›</span></span></button>`;
    }).join('')}</div>`;
  }
  function subagentBatchNeedsOpen(runs) {
    if (!runs?.length) return false;
    if (getThinkingDisplayMode() === 'expanded') return true;
    return runs.some(run => visualRunStatus(run) !== 'done' ||
      Boolean(run?.stage_metrics?.replan?.needed || run?.stage_metrics?.checkpoint?.stopped));
  }
  function subagentBatchWallMs(runs, msg) {
    if (!runs?.length) return 0;
    const starts = runs.map(run => subagentTimestamp(run, msg)).filter(Number.isFinite);
    const ends = runs.map(run => subagentEndTimestamp(run, msg)).filter(Number.isFinite);
    const wallMs = starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : 0;
    return wallMs > 0 ? wallMs : Math.max(0, ...runs.map(run => positive(run?.duration_ms)));
  }
  function subagentBatchSummary(runs, orderMap, msg) {
    const wallMs = subagentBatchWallMs(runs, msg);
    const totalTools = runs.reduce((sum, run) => sum + positive(run?.tool_count), 0);
    const doneCount = runs.filter(run => visualRunStatus(run) === 'done').length;
    const nums = runs.map((run, index) => orderMap?.get(run.id) ?? (index + 1));
    if (runs.length === 1) {
      const run = runs[0], status = visualRunStatus(run);
      const engineLabel = escapeHtml(run.harness_name || run.harness || '子代理');
      if (status === 'done') return `已完成 ${subagentLabel(nums[0])}（${engineLabel}）${totalTools ? ` · ${totalTools} 步工具` : ''}${wallMs > 0 ? ` · ${fmtThinkDuration(wallMs)}` : ''}`;
      if (status === 'running' || status === 'queued') return `正在运行 ${subagentLabel(nums[0])}（${engineLabel}）${totalTools ? ` · ${totalTools} 步工具` : ''}`;
      return `${subagentLabel(nums[0])}（${engineLabel}）· ${escapeHtml(runStatus(status, run))}`;
    }
    const range = nums.length > 1 ? `${subagentLabel(nums[0])}–${subagentLabel(nums.at(-1))}` : subagentLabel(nums[0]);
    if (doneCount === runs.length) return `已完成 ${runs.length} 个子代理（${range}）${totalTools ? ` · ${totalTools} 步工具` : ''}${wallMs > 0 ? ` · ${fmtThinkDuration(wallMs)}` : ''}`;
    if (runs.some(run => ['running', 'queued'].includes(visualRunStatus(run)))) return `正在运行子代理（已完成 ${doneCount}/${runs.length} · ${range}）`;
    return `子代理（已完成 ${doneCount}/${runs.length} · ${range}）`;
  }
  function renderSubagentBatch(runs, scope, batchIndex, orderMap, msg) {
    const traceKey = `${scope}:subagents${batchIndex ? `_${batchIndex}` : ''}`;
    const autoOpen = subagentBatchNeedsOpen(runs);
    const open = state.traceOpenOverrides.get(traceKey) ?? autoOpen;
    const live = runs.some(run => ['running', 'queued'].includes(visualRunStatus(run)));
    const hasError = runs.some(run => ['error', 'cancelled', 'interrupted'].includes(visualRunStatus(run)));
    return `<details class="trace-item is-subagent-group codex-subagent-group${hasError ? ' has-error' : ''}" data-trace-key="${escapeHtml(traceKey)}" data-subagent-batch="${batchIndex}"${open ? ' open' : ''}><summary>${live ? '<i class="thinking-dot is-tool" aria-hidden="true"></i>' : ''}<span class="worklog-sum-label">${subagentBatchSummary(runs, orderMap, msg)}</span><span class="trace-caret" aria-hidden="true">›</span></summary>${subagentCards(runs, undefined, orderMap)}</details>`;
  }
  const subagentToolPattern=/子代理|tailai-subagent|run_subagent/i;
  const isSubagentTool=tool=>subagentToolPattern.test(toolName(tool)+' '+toolText(tool.detail));
  function toolRunId(tool,runs,allowSingle=true) {
    const reportId=/会话[：:]\s*(sa_[\w-]+)/;
    const detail=toolText(tool.detail);
    const id=tool.run_id||toolText(tool.output,true).match(reportId)?.[1]||detail.match(reportId)?.[1];
    if(id)return id;
    if(!runs?.length||!subagentToolPattern.test(toolName(tool)+' '+detail))return '';
    const normalize=value=>String(value||'').replace(/\s+/g,' ').trim();
    const args=parseToolJson(tool.detail)||{};
    const text=normalize([args.task,args.CommandLine,args.command,args.cmd,detail,toolName(tool)].filter(Boolean).join(' '));
    const full=runs.filter(run=>normalize(run.task) && text.includes(normalize(run.task)));
    if(full.length===1)return full[0].id;
    const matches=(full.length?full:runs).filter(run=>{
      const prefix=normalize(run.task_preview||run.task).slice(0,40);
      return prefix && text.includes(prefix);
    });
    if(matches.length===1)return matches[0].id;
    return allowSingle && runs.length===1?runs[0].id:'';
  }
  function toolRunIds(tools,runs) {
    // 先保留明确的会话编号，再匹配同层任务，避免并行步骤争用一条记录。
    const ids=tools.map(tool=>toolRunId(tool));
    if(!runs?.length)return ids;
    const available=runs.filter(run=>!ids.includes(run.id));
    const pending=[];
    tools.forEach((tool,index)=>{if(!ids[index] && isSubagentTool(tool))pending.push(index);});
    const guesses=pending.map(index=>toolRunId(tools[index],available,false));
    guesses.forEach((id,i)=>{
      if(id && guesses.indexOf(id)===guesses.lastIndexOf(id))ids[pending[i]]=id;
    });
    const unpaired=pending.filter(index=>!ids[index]);
    const remaining=available.filter(run=>!ids.includes(run.id));
    if(unpaired.length===1 && remaining.length===1)ids[unpaired[0]]=remaining[0].id;
    return ids;
  }
  function subagentLink(id) {
    return id?`<button type="button" class="subagent-link" data-subagent-id="${escapeHtml(id)}">查看子代理详情 ›</button>`:'';
  }
  // 内联脚本只取脚本标题或注释，绝不把换行后的代码体拼进单行摘要。
  function summarizeShellCommand(cmd) {
    let text=stripAnsi(cmd).replace(/\r\n?/g,'\n').trim();
    text=text.replace(/^\s*cd\s+(?:"[^"]+"|'[^']+'|[^\s&]+)\s*&&\s*/i,'');
    // 标题兼容独立分隔线、print 包装及首行注释，参数体中的同格式标题也可提取。
    const inlineTitle=script=>script.match(/^\s*={3,}\s*([^=\n]+?)\s*={3,}\s*$/m)?.[1]
      || script.match(/^\s*print\s*\(\s*['"]={3,}\s*([^=\n]+?)\s*={3,}['"]\s*\)/m)?.[1]
      || script.match(/^\s*#\s*([^\n]+)/m)?.[1];
    const titleSummary=title=>{
      const clean=String(title||'').trim().replace(/\s+/g,' ');
      return clean.slice(0,68)+(clean.length>68?'…':'');
    };
    const heredoc=text.match(/^(python3?|bash|sh|node|cat)\b[^\n]*?<<-?\s*['"]?[\w-]+['"]?[^\n]*\n([\s\S]*)$/i);
    if(heredoc){
      const title=inlineTitle(heredoc[2]);
      return title ? titleSummary(title) : `${heredoc[1]} 内联脚本`;
    }
    if(/^(?:python3?|bash)\s+-c\s*[\n"']/.test(text)){
      const title=inlineTitle(text);
      return title ? titleSummary(title) : 'python3 内联脚本';
    }
    const line=text.split('\n')[0].replace(/\s+/g,' ').trim();
    return line.length>68?line.slice(0,68).trimEnd()+'…':line;
  }
  // 工具预览脱敏：防止命令参数中的令牌或密钥意外落入状态栏单行摘要。
  function redactToolPreview(value) {
    return String(value ?? '')
      .replace(/\b(Bearer\s+)[^\s,;"']+/gi, '$1***')
      .replace(/\bsk-[A-Za-z0-9_-]+/g, '***')
      .replace(/\b([A-Z0-9_]*(?:API_KEY|TOKEN|PASSWORD|SECRET))(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi, '$1$2***');
  }
  function shortToolPath(rawPath) {
    const clean = String(rawPath || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\+/g, '/').replace(/\/+$/, '');
    if (!clean) return '';
    const parts = clean.split('/').filter(part => part && part !== '.');
    const short = parts.length >= 2 ? parts.slice(-2).join('/') : (parts[0] || clean);
    return short.length > 44 ? '…' + short.slice(-43) : short;
  }
  // 截断 JSON 兜底读取单个字符串字段，避免后端 800 字符截断导致识别退化。
  function extractTruncatedJsonField(raw, key) {
    const text = String(raw || '');
    if (!text) return '';
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = text.match(new RegExp(`["']${escapedKey}["']\\s*:\\s*(?:"((?:\\\\.|[^"\\\\])*)(?:"|$)|'((?:\\\\.|[^'\\\\])*)(?:'|$))`));
    if (!match) return '';
    const rawVal = match[1] ?? match[2] ?? '';
    return rawVal.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\\\/g, '\\');
  }
  function parseToolArgs(detail) {
    const parsed = parseToolJson(detail);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    const raw = typeof detail === 'string' ? detail.trim() : '';
    if (!raw || !/^[{'"]/.test(raw)) return {};
    const out = {};
    for (const key of ['type', 'kind', 'command', 'CommandLine', 'cmd', 'toolSummary', 'description', 'file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'DirectoryPath', 'image_path', 'pattern', 'query', 'Query', 'agentPath', 'model', 'server', 'tool', 'skill', 'task', 'Prompt', 'url']) {
      const value = extractTruncatedJsonField(raw, key);
      if (value) out[key] = value;
    }
    return out;
  }
  function unwrapShellCommand(rawCmd) {
    let text = redactToolPreview(stripAnsi(rawCmd)).replace(/\r\n?/g, '\n').trim();
    const wrap = text.match(/^(?:sudo(?:\s+-n)?\s+)?(?:\/[^\s]+\/)?(?:bash|sh)\s+-(?:lc|c)\s+(?:'([\s\S]*?)'|"((?:\\.|[^"\\])*)"|([\s\S]+))$/);
    if (wrap) {
      const inner = wrap[1] ?? (wrap[2] != null ? wrap[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : wrap[3]);
      if (inner) text = inner.trim();
    }
    const heredocMatch = text.match(/^([\s\S]*?)\s+<<-?\s*['"]?([A-Za-z_]\w*)['"]?[^\n]*\n([\s\S]*)$/);
    const heredocHead = heredocMatch ? heredocMatch[1] : text;
    const heredocBody = heredocMatch ? heredocMatch[3] : '';
    const lines = [];
    for (let line of heredocHead.split('\n')) {
      line = line.trim();
      if (!line || line.startsWith('#') || /^cd\s+[^&;]+[;&]?$/.test(line)) continue;
      let prev = '';
      while (line !== prev) {
        prev = line;
        line = line
          .replace(/^set\s+(?:-euo\s+pipefail|-e|-u)\s*;?\s*/i, '')
          .replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^&;]+?)\s*(?:&&|;)\s*/i, '')
          .replace(/^unset\s+[^&;]+\s*&&\s*/i, '')
          .replace(/^(?:sudo(?:\s+-n)?|nice\s+-n\s+\d+|env)\s+/i, '')
          .replace(/^timeout\s+\d+(?:[smhd])?\s+/i, '')
          .replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, '')
          .trim();
      }
      if (line && !line.startsWith('#')) lines.push(line);
    }
    return { command: lines.join(' ; ').trim() || text.split('\n')[0].trim(), raw: text, heredocBody };
  }
  function classifyShellAction(rawCmd) {
    const { command, raw, heredocBody } = unwrapShellCommand(rawCmd);
    const lower = command.toLowerCase();
    const compact = text => {
      const clean = String(text || '').replace(/\s+/g, ' ').trim();
      return clean.length > 46 ? clean.slice(0, 46).trimEnd() + '…' : clean;
    };
    if (!command) return '执行命令';
    if (command.includes('tailai-subagent')) return '委派子代理';
    if (/\b(?:pytest|unittest)\b|node\s+--test|npm\s+test/.test(lower)) return `运行测试：${compact(command)}`;
    if (/build_app_js\.mjs|build_.*bundle|npm\s+run\s+build/.test(lower)) return '构建前端产物';
    if (lower.includes('bluegreen_deploy.sh')) return '执行蓝绿发布或巡检';
    if (lower.includes('compileall') || lower.includes('py_compile')) return '执行编译检查';
    if (/\bgit\s+(?:diff|status)\b/.test(lower)) return '核对工作区变更';
    if (/\b(?:podman|docker)\s/.test(lower)) return `容器验证：${compact(command)}`;
    if (/^(?:python3?|bash|sh|node)\b/.test(lower) && (heredocBody || /<<-?\s*['"]?[A-Za-z_]/.test(raw))) {
      const inline = summarizeShellCommand(raw);
      if (inline && !/内联脚本$/.test(inline)) return `运行脚本：${compact(inline)}`;
      const files = [...new Set(((command + '\n' + heredocBody).match(/[\w./-]+\.(?:py|js|cjs|mjs|css|html|txt|json)\b/g) || []).map(f => f.split('/').pop()))];
      return files.length ? `运行脚本（${files.slice(0, 2).join('、')}）` : '运行内联脚本';
    }
    return `运行命令：${compact(command)}`;
  }
  function extractChangeFiles(args, diff) {
    const names = [];
    if (Array.isArray(args.changes)) {
      for (const ch of args.changes) {
        const p = shortToolPath(ch?.path || ch?.file_path || ch?.Path || '');
        if (p && !names.includes(p)) names.push(p);
      }
    }
    if (!names.length && diff) {
      for (const m of diff.matchAll(/^(?:\*\*\* (?:Update|Add|Delete) File: |\+\+\+ (?:b\/)?)(.+)$/gm)) {
        const p = shortToolPath(m[1]);
        if (p && !names.includes(p)) names.push(p);
      }
    }
    return names;
  }
  function isCodexCommandTitle(title, args) {
    if (String(args.type || '') === 'commandExecution') return true;
    return /^(?:\/[^\s]+\/)?(?:bash|sh)\s+-(?:lc|c)\s+/i.test(title);
  }
  function describeSubAgentActivity(args, running) {
    const kind = String(args.kind || '').toLowerCase();
    const rawTarget = String(args.agentPath || '').trim();
    const target = rawTarget ? rawTarget.split('/').filter(Boolean).pop() : String(args.model || '').trim();
    const suffix = target ? `（${target}）` : '';
    const prefix = running ? '正在' : '已';
    if (kind === 'spawned' || kind === 'started') return `${prefix}委派子代理${suffix}`;
    if (kind === 'interacted' || kind === 'message') return `${prefix}与子代理交互${suffix}`;
    if (kind === 'completed' || kind === 'finished') return running ? `正在同步子代理结果${suffix}` : `已同步子代理结果${suffix}`;
    return `${running ? '正在等待子代理' : '已等待子代理'}${suffix}`;
  }
  // 统一把各引擎工具事件提炼成具体中文动作，用于回复末尾实时状态栏。
  function describeToolAction(tool, context = {}, { running = true } = {}) {
    const title = toolName(tool), name = title.toLowerCase(), detail = toolText(tool.detail);
    const args = parseToolArgs(detail);
    const result = toolResult(tool.output);
    const diff = [result.text, detail, args.patch, args.input].find(text => typeof text === 'string' && /^(?:@@ |\+\+\+ |--- |\*\*\* (?:Update|Add|Delete) File:)/m.test(text));
    const rawPath = String(args.file_path || args.path || args.Path || args.DirectoryPath || args.TargetFile || args.AbsolutePath || args.FilePath || args.image_path || diff?.match(/^(?:\*\*\* (?:Update|Add|Delete) File: |\+\+\+ (?:b\/)?)(.+)$/m)?.[1] || (!parseToolJson(detail) && !detail.includes('\n') && /[\\/]/.test(detail) ? detail : '') || title.match(/^修改文件:\s*(.*)/)?.[1] || '');
    const fileLabel = shortToolPath(rawPath) || '文件';
    const prefix = running ? '正在' : '已';

    if (name === 'subagentactivity' || String(args.type || '') === 'subAgentActivity') {
      return { kind: 'subagent', label: describeSubAgentActivity(args, running) };
    }
    if (isSubagentTool(tool)) {
      const runId = toolRunId(tool, context.roots);
      const run = context.runs?.find(item => item.id === runId);
      const cleanLabel = String(run?.harness_name || args.toolSummary || args.description || args.task || '').replace(/\s+/g, ' ').trim();
      const short = cleanLabel.length > 36 ? cleanLabel.slice(0, 36).trimEnd() + '…' : cleanLabel;
      return { kind: 'subagent', label: `${prefix}委派子代理${short ? `（${short}）` : ''}` };
    }
    if (/^(?:shell:|(?:run_command|bash|shell|exec|exec_command|command_execution)$)/i.test(title) || isCodexCommandTitle(title, args)) {
      const command = String(args.CommandLine || args.command || args.cmd || (isCodexCommandTitle(title, args) ? title : detail) || title.replace(/^Shell:\s*/i, ''));
      const summary = String(args.toolSummary || args.description || args._title || '').replace(/\s+/g, ' ').trim();
      if (summary) return { kind: 'command', label: `${running ? '正在执行：' : ''}${summary.slice(0, 48)}` };
      const action = classifyShellAction(command);
      return { kind: 'command', label: running ? `正在${action}` : action };
    }
    if (/^(edit_file|edit|apply_patch|file_change|filechange|replace_file_content|multi_replace_file_content)$/.test(name) || String(args.type || '') === 'fileChange' || title.startsWith('修改文件:')) {
      const changed = extractChangeFiles(args, diff);
      const target = changed.length > 1 ? `${changed[0]} 等 ${changed.length} 个文件` : (changed[0] || fileLabel);
      return { kind: 'edit', label: `${prefix}编辑 ${target}` };
    }
    if (/^(read_file|read|view_file|view_file_outline|view_code_item)$/.test(name)) {
      return { kind: 'read', label: `${prefix}读取 ${fileLabel}` };
    }
    if (name === 'viewimage') {
      return { kind: 'read', label: `${prefix}查看图片 ${fileLabel}` };
    }
    if (/^(write_file|write|write_to_file|create)$/.test(name)) {
      return { kind: 'write', label: `${prefix}写入 ${fileLabel}` };
    }
    if (/^(grep|glob|list_dir|grep_search|find_by_name|find)$/.test(name)) {
      const target = String(args.pattern || args.Query || args.query || '').replace(/\s+/g, ' ').trim();
      if (name === 'list_dir') return { kind: 'search', label: `${prefix}查看目录 ${shortToolPath(rawPath) || '.'}` };
      return { kind: 'search', label: `${prefix}搜索 ${target ? target.slice(0, 36) : fileLabel}` };
    }
    if (/^(search_web|web_search|websearch)$/.test(name) || String(args.type || '') === 'webSearch') {
      const q = String(args.query || args.Query || '').replace(/\s+/g, ' ').trim();
      return { kind: 'web', label: `${prefix}检索网页${q ? `：${q.slice(0, 36)}` : ''}` };
    }
    if (/^(webfetch|read_url_content)$/.test(name)) {
      const url = String(args.url || args.Url || '').trim();
      return { kind: 'web', label: `${prefix}抓取网页${url ? `：${url.slice(0, 36)}` : ''}` };
    }
    if (/^(mcp_tool_call|mcptoolcall)$/.test(name) || String(args.type || '') === 'mcpToolCall') {
      const mcpName = [args.server, args.tool].filter(Boolean).join('/') || title;
      return { kind: 'mcp', label: `${prefix}调用 ${mcpName}` };
    }
    if (name === 'script') return { kind: 'command', label: `${prefix}运行脚本` };
    if (name === 'waitforscript') return { kind: 'command', label: `${running ? '正在等待' : '已等待'}脚本结果` };
    if (name === 'skill') {
      const sk = String(args.skill || '').trim();
      return { kind: 'read', label: `${prefix}读取技能${sk ? `：${sk}` : ''}` };
    }
    const cleanTitle = (title || '工具').replace(/\s+/g, ' ').trim();
    const shortTitle = cleanTitle.length > 44 ? cleanTitle.slice(0, 44).trimEnd() + '…' : cleanTitle;
    return { kind: 'tool', label: `${prefix}调用 ${shortTitle}` };
  }
  function renderToolStep({tool,index}, details, runId, context={}) {
    const title = toolName(tool), name = title.toLowerCase(), detail = toolText(tool.detail), args = parseToolArgs(detail);
    const result = toolResult(tool.output), pre = text => `<pre class="trace-content mono">${escapeHtml(text)}</pre>`;
    const diff = [result.text,detail,args.patch,args.input].find(text => typeof text==='string' && /^(?:@@ |\+\+\+ |--- |\*\*\* (?:Update|Add|Delete) File:)/m.test(text));
    const path = String(args.file_path || args.path || args.Path || args.DirectoryPath || args.TargetFile || args.AbsolutePath || args.FilePath || args.image_path || diff?.match(/^(?:\*\*\* (?:Update|Add|Delete) File: |\+\+\+ (?:b\/)?)(.+)$/m)?.[1] || (!parseToolJson(detail) && !detail.includes('\n') && /[\\/]/.test(detail) ? detail : '') || title.match(/^修改文件:\s*(.*)/)?.[1] || '').replace(/\\+/g,'/');
    const parts = path.split('/'), file = parts.pop() || '文件';
    const status=tool.status||'done', failed=status==='error'||(result.exitCode!==null&&result.exitCode!==0);
    const prefix=(running,done,cancelled='已取消 ',failure='运行失败 ')=>status==='running'?running:status==='cancelled'?cancelled:failed?failure:done;
    let actionLabel=title || '工具', hint='', inside=()=>[detail,result.text].filter(Boolean).map(pre).join('') || pre('暂无输出');
    if (name === 'subagentactivity' || String(args.type || '') === 'subAgentActivity') {
      actionLabel = describeSubAgentActivity(args, status === 'running');
      if (args.model) hint = String(args.model);
    } else if (/^(?:shell:|(?:run_command|bash|shell|exec|exec_command|command_execution)$)/i.test(title) || isCodexCommandTitle(title, args)) {
      const codexCmd = isCodexCommandTitle(title, args);
      const command = String(args.CommandLine || args.command || args.cmd || (codexCmd ? title : detail) || title.replace(/^Shell:\s*/i,''));
      const generic=/^(?:run_command|bash|shell|exec|exec_command|command_execution|Tool)$/i;
      const summary=args.toolSummary || args.description || args._title || (!codexCmd && !generic.test(title) ? title.replace(/^Shell:\s*/i, "") : '') || (codexCmd ? classifyShellAction(command) : summarizeShellCommand(command));
      actionLabel=codexCmd && /^(?:运行|执行|构建|核对|委派|容器)/.test(summary)
        ? prefix('正在','已','已取消 ','失败：')+String(summary)
        : prefix('正在运行 ','已运行 ')+String(summary||command);
      inside=()=>`<div class="tool-command"><code>$ ${escapeHtml(command)}</code><button type="button" data-copy-command="${escapeHtml(command)}">复制命令</button></div>${pre(result.text || '暂无输出')}`;
    } else if (/^(edit_file|edit|apply_patch|file_change|filechange|replace_file_content|multi_replace_file_content)$/.test(name) || String(args.type || '') === 'fileChange' || title.startsWith('修改文件:')) {
      const write=/^write/.test(name)||title.startsWith('修改文件:'), before=args.old_string ?? args.Target, after=args.new_string ?? args.Replacement;
      const changed = extractChangeFiles(args, diff);
      const targetFile = changed.length > 1 ? `${changed[0]} 等 ${changed.length} 个文件` : (changed[0] || file);
      actionLabel=prefix('正在编辑 ','已编辑 ','已取消编辑 ','编辑失败 ')+targetFile;
      const fallback=inside;
      inside=()=> diff ? diffPreview(diff.split('\n',161)) : typeof before==='string' && typeof after==='string' ? editPreview(before,after)+(result.text?pre(result.text):'') : write && typeof (args.content ?? args.CodeContent)==='string' ? `<strong>${escapeHtml(targetFile)}</strong>${diffPreview((args.content ?? args.CodeContent).split('\n',161).map(line=>' '+line))}${result.text?pre(result.text):''}` : fallback();
    } else if (/^(read_file|read|view_file)$/.test(name)) {
      const start=args.StartLine ?? args.offset, end=args.EndLine ?? (args.limit!=null&&Number(start??1)>0 ? Number(start??1)+Number(args.limit)-1 : null);
      actionLabel=prefix('正在读取 ','已读取 ','已取消读取 ','读取失败 ')+file;
      hint=start!=null||end!=null?`L${start??1}${end!=null?'–L'+end:''}`:'';
    } else if (name === 'viewimage') {
      actionLabel=prefix('正在查看图片 ','已查看图片 ','已取消查看 ','查看失败 ')+file;
    } else if (/^(write_file|write|write_to_file)$/.test(name)) actionLabel=prefix('正在写入 ','已写入 ','已取消写入 ','写入失败 ')+file;
    else if (/^(grep|glob|list_dir|grep_search|find_by_name)$/.test(name)) {
      const target=String(args.pattern || args.Query || args.query || args.file || args.path || file || '.');
      actionLabel=(name==='list_dir'?'已查看目录 ':'已搜索 ')+target;
    } else if (/^(search_web|web_search|websearch)$/.test(name) || String(args.type || '') === 'webSearch') {
      const q = String(args.query || args.Query || '').replace(/\s+/g, ' ').trim();
      actionLabel = prefix('正在检索网页 ', '已检索网页 ', '已取消检索 ', '检索失败 ') + (q ? q.slice(0, 48) : '');
    } else if (/^(mcp_tool_call|mcptoolcall)$/.test(name) || String(args.type || '') === 'mcpToolCall') {
      const mcpName = [args.server, args.tool].filter(Boolean).join('/') || title;
      actionLabel = prefix('正在调用 MCP ', '已调用 MCP ', '已取消 ', '调用失败 ') + mcpName;
    }
    const subagent=isSubagentTool(tool), runIdFinal=runId||toolRunId(tool,context.roots);
    if(subagent){
      const run=context.runs?.find(item=>item.id===runIdFinal);
      const cleanLabel=String(run?.harness_name||args.toolSummary||args.description||args.task||title).replace(/\s+/g,' ').trim();
      actionLabel=`已委派子代理 · ${cleanLabel||'子代理'}`;
    }
    const errorBadge=result.exitCode!==null&&result.exitCode!==0?`<small class="exit-bad">exit ${result.exitCode}</small>`:failed?'<small class="exit-bad">失败</small>':'';
    const traceKey=`${context.scope||''}:step${index}`;
    const open=state.traceOpenOverrides.get(traceKey)??false;
    const cls=`trace-item tool-step${subagent?' is-subagent-step':''} is-clean-tool`;
    return `<details class="${cls}" data-tool-index="${index}" data-trace-key="${escapeHtml(traceKey)}" data-status="${escapeHtml(status)}"${open?' open':''}><summary>${status==='running'?'<i class="tool-live-dot" aria-hidden="true"></i>':''}<span class="tool-sum-text">${escapeHtml(actionLabel)}</span>${hint?` <small class="tool-sum-hint">${escapeHtml(hint)}</small>`:''}${errorBadge}${subagentLink(runIdFinal)}<span class="trace-caret" aria-hidden="true">›</span></summary>${open?inside():''}</details>`;
  }
  function formatResetWindow(text) {
    const s = String(text || '');
    const compact = s.match(/Resets?\s+in\s+(\d+(?:\.\d+)?)\s*h\s*(\d+)\s*m(?:\s*(\d+)\s*s)?/i)
      || s.match(/(\d+(?:\.\d+)?)\s*h\s*(\d+)\s*m(?:\s*(\d+)\s*s)?/i);
    if (compact) {
      const hours = Number(compact[1]), minutes = Number(compact[2]), seconds = Number(compact[3] || 0);
      const parts = [];
      if (hours >= 1) parts.push(`${Math.round(hours)} 小时`);
      if (minutes >= 1) parts.push(`${Number(minutes)} 分`);
      if (seconds >= 1 && hours < 1) parts.push(`${Number(seconds)} 秒`);
      return parts.join(' ');
    }
    const mins = s.match(/Resets?\s+in\s+(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)/i);
    if (mins) return `${Math.ceil(Number(mins[1]))} 分`;
    return '';
  }

  function parseReplyError(raw) {
    const s = String(raw || '');
    if (!/RESOURCE_EXHAUSTED|quota reached|individual quota|rate.?limit|额度(?:已)?(?:用尽|用完|超限)|429/i.test(s)) return null;
    const quota = /RESOURCE_EXHAUSTED|quota reached|individual quota|额度/i.test(s);
    const title = quota ? '额度已用完' : '请求过于频繁';
    const code = /\b429\b/.test(s) ? 'HTTP 429' : (/RESOURCE_EXHAUSTED/.test(s) ? 'RESOURCE_EXHAUSTED' : '额度限制');
    const reset = formatResetWindow(s);
    return {quota, title, code, hint: reset ? `约 ${reset}后恢复` : '可切换引擎或查看配额'};
  }

  function renderErrorCard(msg, cloud, action, index = -1) {
    const raw = String(msg.error_text || '').trim();
    const budget = /可在用量与配额中调整限额/.test(raw);
    const parsed = budget ? null : parseReplyError(raw);
    const auth = /未登录|授权|鉴权|密钥|unauthorized|authentication|api[ _-]?key|401/i.test(raw);
    const retry = cloud ? action('regen', '↻ 重试') : '';
    const authBtn = auth ? `<button type="button" class="err-act" data-auth-action="${escapeHtml(msg.engine)}">检查授权</button>` : '';
    // 内置引擎遇到 429/额度限制时，提供一键切换备用账号；自定义渠道无账号池。
    const switchBtn = parsed && !String(msg.engine || '').startsWith('custom_')
      ? `<button type="button" class="err-act is-accent" data-switch-next-acct="${escapeHtml(msg.engine)}" data-regen-idx="${cloud && Number.isInteger(index) && index >= 0 ? index : ''}">⇄ 切备用号${cloud ? '并重试' : ''}</button>` : '';
    const actions = budget
      ? `<button type="button" class="err-act" data-open-usage="1" data-budget-focus="${escapeHtml(msg.engine)}">调整费用限额</button><button type="button" class="err-act" data-open-model="1">切换模型</button>` : parsed
      ? `${switchBtn}${retry}${authBtn}<button type="button" class="err-act" data-open-usage="1">查看配额</button><button type="button" class="err-act" data-open-model="1">切换引擎</button>`
      : `${retry}${authBtn}`;
    const brief = raw.replace(/\s+/g, ' ').trim();
    const long = raw.length > 180 || raw.includes('\n') || raw.includes('{') || raw.includes('<');
    const copy = parsed
      ? `<strong>${escapeHtml(parsed.title)}</strong><span class="err-meta mono">${escapeHtml(parsed.code)} · ${escapeHtml(parsed.hint)}</span>`
      : long && !budget
        ? `<strong>执行失败</strong><span class="err-meta">可重试或查看技术详情</span>`
        : `<strong>${escapeHtml(brief || '执行失败')}</strong>`;
    const detail = long
      ? `<details class="err-details"><summary>查看技术详情</summary><pre>${escapeHtml(raw)}</pre></details>`
      : '';
    return `<div class="msg-error${parsed || budget ? ' is-quota' : ''}"><div class="err-main"><span class="err-mark" aria-hidden="true">!</span><div class="err-copy">${copy}</div><div class="err-actions">${actions}</div></div>${detail}</div>`;
  }

  // 思考译文：按「会话作用域:消息ID:think」缓存，避免切换轮次重复请求。
  function thinkTranslationKey(msg){
    return `${state.activePcSessionId||state.activeThreadId}_${escapeHtml(msg.id)}:think`;
  }
  function thinkingSourceText(msg){
    const parsed=extractInlineThink(msg.content,msg.thinking);
    const traced=thinkingTraceItems(ensureStageMetrics(msg)).filter(item=>item.kind==='thinking').map(item=>item.text).join('\n');
    return String(parsed.thinking||'').trim() || traced.trim();
  }
  function redrawMessageCard(msg){
    const index=state.messages.indexOf(msg);
    if(index<0||!cards.has(msg.id))return;
    cards.get(msg.id).sig=null;
    updateCard(msg,index);
  }
  async function requestThinkTranslation(msg,{silent=true}={}){
    const key=thinkTranslationKey(msg),cached=state.thinkTranslations.get(key);
    if(cached?.text||cached?.alreadyZh||state.thinkTranslatePending.has(key))return;
    const text=thinkingSourceText(msg);
    if(!text)return;
    state.thinkTranslatePending.add(key);
    try{
      const res=await apiFetch('/api/cli-powertools/translate-thinking',{method:'POST',body:JSON.stringify({text})});
      if(res?.already_zh){setBoundedMap(state.thinkTranslations,key,{alreadyZh:true},100);if(!silent)showToast('当前思考内容已是中文');return;}
      if(res?.ok&&res.translated){
        setBoundedMap(state.thinkTranslations,key,{text:res.translated,show:true},100);
        redrawMessageCard(msg);
      }else if(!silent)showToast(res?.error||'翻译失败');
    }catch(err){
      if(!silent)showToast(err.message||'翻译失败');
    }finally{
      state.thinkTranslatePending.delete(key);
    }
  }
  async function toggleThinkTranslation(msgId){
    const msg=state.messages.find(item=>String(item.id)===String(msgId));
    if(!msg)return;
    const key=thinkTranslationKey(msg),cached=state.thinkTranslations.get(key);
    if(cached?.text){cached.show=!cached.show;redrawMessageCard(msg);return;}
    if(cached?.alreadyZh){showToast('当前思考内容已是中文');return;}
    // 手动点击时不静默，失败要给出明确提示。
    await requestThinkTranslation(msg,{silent:false});
  }
  function maybeAutoTranslateThink(msg){
    if(!state.uiPrefs.auto_translate_thinking||!msg)return;
    const text=thinkingSourceText(msg);
    if(!text)return;
    // 中文占比已较高时不自动请求，避免无意义的翻译往返。
    const han=(text.match(/[\u4e00-\u9fff]/g)||[]).length;
    if(han/Math.max(1,text.length)>0.2)return;
    void requestThinkTranslation(msg,{silent:true});
  }

  // 思考摘要：优先最新加粗标题，其次 Markdown 标题，最后才采用末行短句。
  function extractThinkingHeadline(text) {
    const source = String(text || '').replace(/\r/g, '');
    const clean = value => String(value || '').replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
    const bold = [...source.matchAll(/\*\*([^\n*]{2,80})\*\*/g)].map(match => clean(match[1])).filter(Boolean);
    if (bold.length) return bold.at(-1);
    const heading = [...source.matchAll(/^ {0,3}#{1,6}\s+(.+)$/gm)].map(match => clean(match[1])).filter(value => value && value.length <= 80);
    if (heading.length) return heading.at(-1);
    const lines = source.split('\n').map(clean).filter(Boolean);
    const last = lines.at(-1) || '';
    return last.length <= 60 && !/^[-*+]\s|^```/.test(last) ? last : '';
  }
  function fmtThinkDuration(ms) { return fmtZhDuration(ms, { subSecondMs: true }); }
  function getThinkingDisplayMode() {
    const mode = state.uiPrefs?.thinking_display;
    if (['auto', 'expanded', 'compact', 'hidden'].includes(mode)) return mode;
    return state.uiPrefs?.hide_thinking ? 'hidden' : 'auto';
  }
  function thinkingDurationMs(msg, sm) {
    return positive(sm?.thinking_ms ?? sm?.phases?.thinking?.duration_ms);
  }
  function thinkingTraceItems(sm) {
    return Array.isArray(sm?.trace_stream) ? sm.trace_stream : [];
  }
  function segmentTraceItems(sm) {
    const trace = thinkingTraceItems(sm);
    if (trace.length > 0) return trace;
    if (Array.isArray(sm?.trace_skeleton) && sm.trace_skeleton.length > 0) return sm.trace_skeleton;
    return [];
  }
  function isQuestionToolEvent(tool) {
    if(!tool)return false;
    return ['name','tool','title','kind'].some(field=>/ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation/i.test(String(tool[field]||'')));
  }
  function isPlanToolEvent(tool) {
    const name=toolName(tool);
    if(/^update_focus$/i.test(name)&&!toolResult(tool.output).text.trim())return false;
    if(!/^(update_steps|TodoWrite)$/i.test(name)&&typeof tool.detail!=='object'&&!/"(?:steps|todos)"\s*:/.test(tool.detail||''))return false;
    const args=parseToolJson(tool.detail)||{};
    const list=args.steps??args.todos??(parseToolJson(tool.output)||{}).steps;
    return Array.isArray(list)&&list.some(item=>typeof item==='string'?item.trim():String(item?.content||item?.step||item?.title||item?.description||item?.name||'').trim());
  }
  // 仅提升待回答时紧邻提问/计划工具之前、且后续没有普通工具/插话/子代理打断的判断内容。
  function findAwaitingBriefCommentary(msg, sm, index) {
    if(msg?.status!=='streaming')return null;
    const tools=(msg.tool_events||[]).map(item=>item.tool||item);
    const runningQuestion=tools.some(tool=>tool.status==='running'&&isQuestionToolEvent(tool));
    if(!isMessageAwaitingInput(msg,index)&&!runningQuestion)return null;
    const trace=segmentTraceItems(sm);
    let lastCommIdx=-1;
    for(let i=trace.length-1;i>=0;i--){
      if(trace[i]?.kind==='commentary'&&String(trace[i].text||'').trim()){lastCommIdx=i;break;}
    }
    if(lastCommIdx<0)return null;
    const splitEvents=splitTraceTools(tools).events;
    for(const item of trace.slice(lastCommIdx+1)){
      if(item?.kind==='thinking')continue;
      if(item?.kind==='steer'||item?.kind==='subagent')return null;
      if(item?.kind!=='tool')continue;
      const toolId=String(item.tool_id);
      const tool=tools.find(entry=>String(entry.id)===toolId)||splitEvents.find(entry=>String(entry.tool.id)===toolId)?.tool;
      if(!tool)return null;
      if(!isQuestionToolEvent(tool)&&!isPlanToolEvent(tool))return null;
    }
    const item=trace[lastCommIdx];
    return {item,index:lastCommIdx,text:String(item.text||'').trim()};
  }
  // 已归档 commentary 后仍在正文重复吐同句半截时，仅屏蔽这段流式残留，终态原文不受影响。
  function resolveNonPromotedStreamBody(msg, sm, rawBody) {
    const raw=String(rawBody||'').trim();
    if(!raw)return '';
    if(msg?.status!=='streaming')return rawBody;
    const trace=segmentTraceItems(sm);
    let lastCommIdx=-1;
    for(let i=0;i<trace.length;i++)if(trace[i]?.kind==='commentary')lastCommIdx=i;
    if(lastCommIdx>=0){
      const hasLaterStep=trace.slice(lastCommIdx+1).some(item=>['tool','thinking','steer','subagent'].includes(item?.kind));
      const events=(msg.tool_events||[]).map(item=>item.tool||item);
      const hasRunningTool=events.some(tool=>tool.status==='running');
      const hasActiveRun=(msg.subagent_runs||[]).some(run=>['running','queued'].includes(visualRunStatus(run)));
      if(hasLaterStep||hasRunningTool||hasActiveRun){
        const commentary=String(trace[lastCommIdx]?.text||'').trim();
        const normalize=text=>String(text||'').replace(/\s+/g,' ').trim();
        const normalizedRaw=normalize(raw),normalizedCommentary=normalize(commentary);
        if(commentary===raw||commentary.startsWith(raw)||(raw.length>=6&&(normalizedCommentary.includes(normalizedRaw)||normalizedCommentary.startsWith(normalizedRaw))))return '';
      }
    }
    return rawBody;
  }
  function effectiveStreamBody(msg, sm, rawBody, index) {
    const resolved=resolveNonPromotedStreamBody(msg,sm,rawBody);
    if(String(resolved||'').trim())return resolved;
    return findAwaitingBriefCommentary(msg,sm,index)?.text||'';
  }
  function promotedAwaitingBriefItem(msg, sm, parsed, index) {
    if(msg?.status!=='streaming')return null;
    if(String(resolveNonPromotedStreamBody(msg,sm,parsed?.content)||'').trim())return null;
    return findAwaitingBriefCommentary(msg,sm,index)?.item||null;
  }
  function thinkingTraceSignature(sm) {
    const trace = thinkingTraceItems(sm), tail = trace.at(-1);
    return `${trace.length}:${tail?.kind || ''}:${String(tail?.text || '').length}:${thinkingDurationMs(null, sm)}`;
  }
  function liveThinkingPhase(msg, sm, body, tools = msg.tool_events || []) {
    const events = tools.map(item => item.tool || item);
    // 运行中工具优先级最高，避免工具输出阶段仍显示“正在思考”。
    if (events.some(tool => tool.status === 'running')) return 'tools';
    const phase = msg._livePhase || sm?.current_phase;
    if (phase === 'connecting') return 'connecting';
    if (phase === 'tools' && events.length) return 'tools';
    if (phase === 'answer' || String(body || '').trim()) return 'answer';
    if (phase === 'thinking' || msg.thinking || thinkingTraceItems(sm).length) return 'thinking';
    if (events.length) return 'tools';
    return 'connecting';
  }
  function hasInterleavedProcess(msg, sm) {
    return Boolean((Array.isArray(msg?.tool_events) && msg.tool_events.length > 0) ||
      (Array.isArray(msg?.subagent_runs) && msg.subagent_runs.length > 0) ||
      segmentTraceItems(sm).some(item => item.kind === 'tool' || item.kind === 'commentary' || item.kind === 'steer'));
  }
  function thinkingOpenForMode(msg, sm, body) {
    const mode = getThinkingDisplayMode();
    if (mode === 'expanded') return true;
    if (mode !== 'auto' || msg.status !== 'streaming') return false;
    // 选择/提问栏弹出后暂停本轮：自动模式立即让出空间，用户仍可点击摘要查看。
    if (isMessageAwaitingInput(msg)) return false;
    // 执行计划出现后由独立步骤槽承担主展开视图，思考收为实时单行摘要。
    if (splitTraceTools(msg?.tool_events || []).plan.length > 0) return false;
    // 无执行步骤时，多步任务的阶段汇报仍属于过程直播，活跃思考段保持展开。
    if (hasInterleavedProcess(msg, sm)) return true;
    return !String(body || '').trim() || ['thinking', 'tools'].includes(liveThinkingPhase(msg, sm, body));
  }
  function thinkingHeadline(msg, sm, parsed) {
    return cleanThinkingHeadline(sm?.thinking_headline) || extractThinkingHeadline(parsed?.thinking || msg.thinking || thinkingTraceItems(sm).filter(item => item.kind === 'thinking').map(item => item.text).join('\n'));
  }
  function cleanThinkingHeadline(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    return text && text.length <= 80 ? text : '';
  }
  function worklogSpanMs(msg, sm, seg) {
    const items=seg?.items||[];
    // 封口段使用 steer 的物理时刻收边，避免把后续插话时长算入前一段。
    if(Number.isFinite(seg?.endMs) && Number.isFinite(seg?.startMs) && seg.endMs>seg.startMs)return seg.endMs-seg.startMs;
    // 插话或子代理封口后的尾段没有阶段总时长，必须把末步事件自身的运行时长计入结束时刻。
    if((seg?.segIndex > 0 || seg?.afterSubagent) && Number.isFinite(seg?.startMs)){
      const endMs=Math.max(seg.closedBySteer || seg.closedBySubagent ? 0 : (positive(sm?.first_body_ms) || positive(msg.duration_ms)),...items.map(item=>positive(item.ts_ms)+positive(item.duration_ms)));
      if(endMs>seg.startMs)return endMs-seg.startMs;
    }
    // 仅未切分的单段思考优先采用整轮阶段总时长，避免漏算末步工具运行时间；切分段只计本段耗时。
    if (!seg?.segIndex && !seg?.closedBySteer && !seg?.closedBySubagent && !seg?.afterSubagent) {
      const total = positive(thinkingDurationMs(msg, sm) + positive(sm?.phases?.tools?.duration_ms))
        || positive(sm?.first_body_ms) || positive(msg.duration_ms);
      if (total) return total;
    }
    const sum=items.reduce((total,item)=>total+positive(item.duration_ms),0);
    if(sum)return sum;
    const times=items.map(item=>item.ts_ms).filter(Number.isFinite);
    const span=times.length>1?Math.max(0,Math.max(...times)-Math.min(...times)):0;
    if(span)return span;
    return 0;
  }
  function thinkingSummary(msg, sm, parsed, segOpts={}) {
    const phase = liveThinkingPhase(msg, sm, parsed.content);
    const headline = thinkingHeadline(msg, sm, parsed);
    const spanMs=worklogSpanMs(msg,sm,segOpts);
    const duration=spanMs || (!segOpts.segIndex && !segOpts.closedBySteer && !segOpts.closedBySubagent && !segOpts.afterSubagent ? thinkingDurationMs(msg,sm) : 0);
    const items=segOpts.items||segmentTraceItems(sm);
    const ids=new Set(items.filter(item=>item.kind==='tool').map(item=>String(item.tool_id)));
    const chars = msg.trace_deferred ? positive(msg.thinking_chars)||parsed.thinking.length : parsed.thinking.length;
    const toolCount = msg.trace_deferred ? positive(msg.tool_count) : ids.size || splitTraceTools(msg.tool_events || []).events.length;
    if (msg.status === 'streaming' && !(segOpts.closedBySteer || segOpts.closedBySubagent)) {
      if (isMessageAwaitingInput(msg, segOpts.msgIndex)) return '<i class="thinking-dot is-awaiting"></i>已暂停思考 · 等待你回答';
      if (phase !== 'answer') {
      if (phase === 'tools') return `<i class="thinking-dot is-tool"></i>正在执行工具（${toolCount} 步）${duration ? ` · ${fmtThinkDuration(duration)}` : ''}`;
      if (phase === 'connecting') {
        const lockQueue=msg.stage_metrics?.lock_queue || sm?.lock_queue;
        if (lockQueue?.waiting) return `<i class="thinking-dot is-queued"></i>排队等锁（已暂停 · 零词元消耗）· 等待 ${escapeHtml(String(lockQueue.holders || '其他写任务'))} 释放`;
        return (msg._promptDispatched || sm?.prompt_dispatched) ? '<i class="thinking-dot"></i>已发送 · 等待模型首字…' : '<i class="thinking-dot"></i>正在连接…';
      }
      return `<i class="thinking-dot"></i>正在思考${headline ? ' · ' + escapeHtml(headline) : '…'}`;
      }
    }
    if(spanMs>0)return `用时 ${fmtThinkDuration(spanMs)}`;
    if(toolCount)return `思考过程 · 工具 ${toolCount} 步`;
    return `思考过程 · ${chars} 字`;
  }
  const worklogMdCache=new Map();
  function worklogRenderMd(text,cacheSlotKey){
    const raw=String(text??'');
    // 会话、槽位与原文共同组成缓存键，流式文本增长与跨会话同 ID 都不会误命中旧帧。
    const key=`${state.activePcSessionId||state.activeThreadId||''}\0${cacheSlotKey}\0${raw}`;
    if(worklogMdCache.has(key))return worklogMdCache.get(key);
    return setBoundedMap(worklogMdCache,key,renderMarkdown(raw,cacheSlotKey),400);
  }
  function renderThinkingWorklog(msg, sm, parsed, details, trans, seg={}, index) {
    const promoted=promotedAwaitingBriefItem(msg,sm,parsed,index);
    const trace = (seg.items || thinkingTraceItems(sm)).filter(item=>item!==promoted&&!(promoted?.id&&item?.id&&String(item.id)===String(promoted.id))), segIdx=seg.segIndex??0, tools = msg.tool_events || [];
    const { events } = splitTraceTools(tools), roots = msg.subagent_runs?.filter(run => !run.parent_run_id);
    // 工具事件按 ID 建索引，长轨迹逐项查找由 O(N²) 降为 O(N)。
    const eventsById=new Map(events.map(entry=>[String(entry.tool.id),entry]));
    const ids = toolRunIds(tools, roots), referenced = new Set();
    // 工具归属以整轮轨迹为准，尾段补漏时不能再追加已由前段渲染的工具。
    const fullTrace = segmentTraceItems(sm); const allReferenced = new Set(fullTrace.filter(item => item.kind === "tool").map(item => String(item.tool_id)));
    const context={msg,scope:`${state.activePcSessionId || state.activeThreadId}_${msg.id}`,roots,runs:msg.subagent_runs};
    const rows = trace.map((item, index) => {
      if (item.kind === 'thinking') return `<section class="worklog-step is-thinking-seg" data-worklog-kind="thinking"><div class="worklog-think-prose md-prose">${worklogRenderMd(String(item.text || ''), `think_${msg.id}_${segIdx}_${index}`)}</div></section>`;
      if (item.kind === 'commentary') return `<div class="worklog-step is-commentary" data-worklog-kind="commentary"><div class="worklog-commentary-text md-prose">${worklogRenderMd(String(item.text || ''), `comm_${msg.id}_${segIdx}_${index}`)}</div></div>`;
      if (item.kind !== 'tool') return '';
      const event = eventsById.get(String(item.tool_id));
      if (!event) return '';
      referenced.add(event.tool.id);
      return `<div class="worklog-step is-tool-seg" data-worklog-kind="tool">${renderToolStep(event, details, ids[event.index], context)}</div>`;
    });
    // 仅有交错轨迹时才在最后一段追加未引用工具；老消息交给下方 timeline，避免重复。
    if (fullTrace.length > 0 && (seg.final ?? true)) for (const event of events) {
      if (referenced.has(event.tool.id) || allReferenced.has(String(event.tool.id))) continue;
      rows.push(`<div class="worklog-step is-tool-seg" data-worklog-kind="tool">${renderToolStep(event, details, ids[event.index], context)}</div>`);
    }
    const body = rows.length ? rows.join('') : String(parsed.thinking||'').trim() ? `<div class="worklog-think-prose trace-content md-prose">${worklogRenderMd(parsed.thinking, segIdx ? `think_${msg.id}_${segIdx}` : `think_${msg.id}`)}</div>` : '';
    const thinkingText=trace.filter(item=>item.kind==='thinking').map(item=>String(item.text||'')).join('\n') || (!trace.length?parsed.thinking:'');
    const han=(thinkingText.match(/[\u4e00-\u9fff]/g)||[]).length;
    const toolbar=thinkingText.trim() && (trans?.text || han/Math.max(1,thinkingText.length)<=0.25)
      ? `<div class="think-toolbar"><button type="button" class="think-translate-link" data-translate-think="${escapeHtml(msg.id)}">${trans?.text ? (trans.show ? '收起译文' : '显示中文译文') : '译为中文对照'}</button></div>` : '';
    if(!body&&!toolbar&&!(trans?.text&&trans.show))return '';
    // 统一折叠内容容器，点击展开动画与样式过渡均作用于整块面板。
    return `<div class="worklog-panel">${toolbar}<div class="worklog-body">${body}</div>${trans?.text && trans.show ? `<div class="think-translation-box md-prose">${worklogRenderMd(trans.text, `think_zh_${msg.id}_${segIdx}`)}</div>` : ''}</div>`;
  }
  function renderThinkingCompactFeed(msg, sm, details, seg={}, index) {
    const promoted=promotedAwaitingBriefItem(msg,sm,extractInlineThink(msg.content,msg.thinking),index);
    const trace = seg.items || thinkingTraceItems(sm), mode = getThinkingDisplayMode(), segIdx=seg.segIndex??0;
    const traceKey=worklogTraceScope(msg,segIdx),userOpened=state.traceOpenOverrides.get(traceKey)===true;
    const parsed=extractInlineThink(msg.content,msg.thinking);
    const hasThinking=Boolean(parsed.thinking||trace.some(item=>item.kind==='thinking')||
      (msg.trace_deferred&&(msg.has_thinking||positive(msg.thinking_chars)||positive(sm?.thinking_segments))));
    let hasPhaseTrigger=false;
    const roots = msg.subagent_runs?.filter(run => !run.parent_run_id), ids = toolRunIds(msg.tool_events || [], roots);
    // 整轮已归属工具集用于尾段补漏；各段只渲染自己的工具，避免插话后重复追加前段工具。
    const fullTrace = thinkingTraceItems(sm); const allReferenced = new Set(fullTrace.filter(item => item.kind === "tool").map(item => String(item.tool_id)));
    const context={msg,scope:`${state.activePcSessionId || state.activeThreadId}_${msg.id}`,roots,runs:msg.subagent_runs};
    const rows = trace.map((item,index)=>item.kind==='commentary'&&item!==promoted&&!(promoted?.id&&item?.id&&String(item.id)===String(promoted.id))?`<div class="worklog-compact-item is-commentary"><div class="md-prose">${renderMarkdown(String(item.text||''),`comm_${msg.id}_${segIdx}_${index}`)}</div></div>`:'').filter(Boolean);
    const segReferenced=new Set(trace.filter(item=>item.kind==='tool').map(item=>String(item.tool_id)));
    for (const event of splitTraceTools(msg.tool_events || []).events) {
      const toolId=String(event.tool.id);
      // 当前段仅渲染本段工具；只有尾段可补整轮均未引用的孤儿工具。
      if (!segReferenced.has(toolId) && !((seg.final??true) && !allReferenced.has(toolId))) continue;
      if (mode !== 'hidden' && event.tool.status !== 'running') continue;
      rows.push(`<div class="worklog-compact-item is-tool-seg">${renderToolStep(event, details, ids[event.index], context)}</div>`);
    }
    // 老消息没有交错轨迹时，也保留一行实时阶段状态，避免紧凑模式只剩空白。
    if (!rows.length && msg.status === 'streaming') {
      const phaseSummary=thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index});
      if(mode==='hidden'&&!userOpened){
        rows.push(`<button type="button" class="worklog-compact-item is-phase is-think-trigger" data-open-trace-key="${escapeHtml(traceKey)}" role="button" tabindex="0" aria-label="查看思考过程">${phaseSummary}</button>`);
        hasPhaseTrigger=true;
      }else rows.push(`<div class="worklog-compact-item is-phase">${phaseSummary}</div>`);
    }
    if(mode==='hidden'&&hasThinking&&!userOpened&&!hasPhaseTrigger){
      rows.unshift(`<button type="button" class="worklog-hidden-think-toggle" data-open-trace-key="${escapeHtml(traceKey)}" aria-label="查看思考过程">查看思考过程 ›</button>`);
    }
    // 隐藏模式保留空feed，手动展开再收起时才能原地补回入口。
    if (!rows.length) return mode==='hidden'?'<div class="worklog-compact-feed" data-worklog-compact="1"></div>':'';
    return `<div class="worklog-compact-feed" data-worklog-compact="1">${rows.join('')}</div>`;
  }
  function shouldAutoTranslateOpen(msg, scope) {
    const keys=[`${scope}:think`,...Array.from(state.traceOpenOverrides.keys()).filter(key=>new RegExp(`^${scope.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}:think_\\d+$`).test(key))];
    const explicit=keys.map(key=>state.traceOpenOverrides.get(key)).find(value=>value!==undefined);
    const open = explicit ?? thinkingOpenForMode(msg, ensureStageMetrics(msg), extractInlineThink(msg.content, msg.thinking).content);
    return msg.status === 'done' && open;
  }
  function hasExplicitOpenTrace(msg){
    const scope=`${state.activePcSessionId||state.activeThreadId}_${msg.id}:`;
    for(const [key,value] of state.traceOpenOverrides)if(value===true&&key.startsWith(scope)&&/^(think(?:_\d+)?|tools|stages|report|timeline_exec)$/.test(key.slice(scope.length)))return true;
    return false;
  }
  function shouldReadDeferredTrace(msg, index) {
    // 每条历史消息最多预取一次；显式展开不受末尾三条限制，避免加载态卡死。
    if(msg._traceReadRequested)return false;
    const explicit=hasExplicitOpenTrace(msg),expanded=getThinkingDisplayMode()==='expanded';
    return Boolean((msg.trace_deferred&&((expanded&&index>=state.messages.length-3)||explicit))||
      (msg._traceNeedsFullUpgrade&&(expanded||explicit)));
  }

  // 无时间戳的旧插话以首次观测位置为锚，后续轨迹自然出现在气泡下方。
  const steerTraceAnchors = new Map();
  // 子代理按启动时刻原位切入思考流，无时间戳的流式记录使用首次观测位置锚点。
  const subagentTraceAnchors = new Map();
  function subagentTimestamp(run, msg) {
    if (Number.isFinite(run?.ts_ms)) return Math.max(0, run.ts_ms);
    if (run?.created_at != null && msg?.created_at != null) return Math.max(0, (Number(run.created_at) - Number(msg.created_at)) * 1000);
    return null;
  }
  function subagentEndTimestamp(run, msg, startMs = subagentTimestamp(run, msg)) {
    if (Number.isFinite(run?.end_ts_ms)) return Math.max(startMs ?? 0, run.end_ts_ms);
    if (run?.finished_at != null && msg?.created_at != null) return Math.max(startMs ?? 0, (Number(run.finished_at) - Number(msg.created_at)) * 1000);
    if (startMs !== null && positive(run?.duration_ms) > 0) return startMs + positive(run.duration_ms);
    return startMs;
  }
  function worklogTraceScope(msg,segIndex=0){
    return `${state.activePcSessionId || state.activeThreadId}_${msg.id}:think${segIndex?`_${segIndex}`:''}`;
  }
  function instructionTimestamp(inst,msg){
    if(Number.isFinite(inst?.ts_ms))return Math.max(0,inst.ts_ms);
    if(inst?.created_at!=null&&msg?.created_at!=null)return Math.max(0,(Number(inst.created_at)-Number(msg.created_at))*1000);
    return null;
  }
  function buildTurnSegments(msg, sm, parsed) {
    const traceItems=segmentTraceItems(sm), instructions=Array.isArray(msg.instructions)?msg.instructions:[];
    const roots = Array.isArray(msg.subagent_runs) ? msg.subagent_runs.filter(run => !run.parent_run_id) : [];
    const consumed=new Set(), boundaries=new Map(), subagentBoundaries=new Map();
    const at=(index,inst)=>{
      if(!boundaries.has(index))boundaries.set(index,[]);
      boundaries.get(index).push(inst);
    };
    const atSubagent=(index,runs)=>{
      if(!subagentBoundaries.has(index))subagentBoundaries.set(index,[]);
      subagentBoundaries.get(index).push(...runs);
    };
    traceItems.forEach((item,index)=>{
      if(item.kind!=='steer'||!item.instruction_id)return;
      const inst=instructions.find(entry=>String(entry.id)===String(item.instruction_id));
      if(!inst)return;
      consumed.add(String(inst.id));at(index,inst);
    });
    for(const inst of instructions){
      if(consumed.has(String(inst.id)))continue;
      const ts=instructionTimestamp(inst,msg);
      if(ts!==null){
        const timed=traceItems.findIndex(item=>Number.isFinite(item.ts_ms)&&item.ts_ms>ts);
        at(timed<0?traceItems.length:timed,inst);
      }else if(msg.status==='streaming'){
        const anchorKey=`${msg.id}:${inst.id}`;
        if(!steerTraceAnchors.has(anchorKey))steerTraceAnchors.set(anchorKey,traceItems.length);
        at(Math.min(traceItems.length,steerTraceAnchors.get(anchorKey)),inst);
      }else{
        // 已完成的老消息没有可靠时刻，放在首个思考项之后、最终正文之前。
        const firstThinking=traceItems.findIndex(item=>item.kind==='thinking');
        at(firstThinking<0?traceItems.length:firstThinking+1,inst);
      }
      if(traceItems.length)consumed.add(String(inst.id));
    }
    if(traceItems.length>0 && roots.length>0){
      const tools = Array.isArray(msg.tool_events) ? msg.tool_events : [];
      const rootById = new Map(roots.map(r => [String(r.id), r]));
      const toolsById = new Map(tools.filter(tool=>tool.id!=null).map(tool=>[String(tool.id),tool]));
      const claimed = new Set(); const toolToRuns = new Map();
      // 先按工具输出里的会话编号精确认领，支持单工具一对多与多工具并行。
      for(const tool of tools){
        if(tool.id==null)continue;
        const key=String(tool.id), ids=[[tool.run_id]];
        for(const text of [toolText(tool.output,true),toolText(tool.detail)]){
          for(const match of text.matchAll(/会话[：:]\s*(sa_[\w-]+)/g))ids.push([match[1]]);
        }
        if(isSubagentTool(tool))for(const text of [toolText(tool.output,true),toolText(tool.detail)]){
          for(const match of text.matchAll(/\b(sa_[\w-]+)\b/g))ids.push([match[1]]);
        }
        const runs=[];
        for(const [id] of ids){
          const run=rootById.get(String(id));
          if(!run||claimed.has(String(run.id)))continue;
          runs.push(run);claimed.add(String(run.id));
        }
        if(runs.length)toolToRuns.set(key,runs);
      }
      // 再用任务文本配对剩余记录，避免骨架或精简输出丢失会话编号时漏掉卡片。
      toolRunIds(tools, roots.filter(r => !claimed.has(String(r.id)))).forEach((id,ti)=>{
        const tool=tools[ti],run=rootById.get(String(id));
        if(tool?.id==null||!run||claimed.has(String(run.id)))return;
        const key=String(tool.id);
        if(!toolToRuns.has(key))toolToRuns.set(key,[]);
        toolToRuns.get(key).push(run);claimed.add(String(run.id));
      });
      const isSubTraceTool=idx=>traceItems[idx]?.kind === 'tool' && (Boolean(toolToRuns.get(String(traceItems[idx].tool_id))?.length) || Boolean(toolsById.get(String(traceItems[idx].tool_id)) && isSubagentTool(toolsById.get(String(traceItems[idx].tool_id)))));
      // 同一次思考末尾连续发出的并行派单工具归并到同一工作日志段，避免空碎片折叠段。
      const advanceContiguousSubTools=pos=>{
        while(pos<traceItems.length && isSubTraceTool(pos))pos++;
        return pos;
      };
      traceItems.forEach((item,i)=>{
        if(item.kind!=='tool')return;
        const runs=toolToRuns.get(String(item.tool_id));
        if(runs?.length)atSubagent(advanceContiguousSubTools(i+1),runs);
      });
      const rootOrder=new Map(roots.map((run,index)=>[String(run.id),index]));
      for(const run of roots){
        if(claimed.has(String(run.id)))continue;
        const ts=subagentTimestamp(run,msg);
        if(ts!==null){
          let idx=traceItems.findIndex(item=>Number.isFinite(item.ts_ms)&&item.ts_ms>ts);
          if(idx<0)idx=traceItems.length;
          const runEnd=subagentEndTimestamp(run,msg,ts) ?? ts;
          // 骨架可能省略工具事件；同一批并行派单时间略晚于首个启动时刻时继续归并。
          while(idx<traceItems.length && traceItems[idx].kind==='tool' && (isSubTraceTool(idx) || (!tools.length && Number.isFinite(traceItems[idx].ts_ms) && traceItems[idx].ts_ms<=Math.max(ts+15000,runEnd))))idx++;
          idx=advanceContiguousSubTools(idx);
          atSubagent(idx,[run]);
        }else if(msg.status==='streaming'){
          const anchorKey=`${msg.id}:sa:${run.id}`;
          if(!subagentTraceAnchors.has(anchorKey))subagentTraceAnchors.set(anchorKey,traceItems.length);
          atSubagent(Math.min(traceItems.length,subagentTraceAnchors.get(anchorKey)),[run]);
        }else{
          // 已完成的无时间戳老记录只能安全放在最终正文之前。
          atSubagent(traceItems.length,[run]);
        }
        claimed.add(String(run.id));
      }
      // 同批卡片稳定遵循全消息顶层子代理的原始顺序，并去除工具重叠认领。
      for(const [pos,runs] of subagentBoundaries){
        const unique=[...new Map(runs.map(run=>[String(run.id),run])).values()];
        unique.sort((a,b)=>rootOrder.get(String(a.id))-rootOrder.get(String(b.id)));
        subagentBoundaries.set(pos,unique);
      }
    }
    const segments=[];
    let current={type:'worklog',items:[],segIndex:0}, currentStartMs=0;
    const seal=steerMs=>{
      const closedBySteer=Number.isFinite(steerMs);
      if(current.items.length){
        current.startMs=currentStartMs;
        current.closedBySteer=closedBySteer;
        current.closedBySubagent=false;
        if(closedBySteer)current.endMs=steerMs;
        current.final=false;
        segments.push(current);
        current={type:'worklog',items:[],segIndex:segments.filter(seg=>seg.type==='worklog').length};
      }
      // 即使 steer 前没有思考项，后段仍须继承该插话的有效时刻作为起点。
      if(closedBySteer)currentStartMs=steerMs;
    };
    const sealSubagent=batchRuns=>{
      const itemTimes=current.items.map(item=>item.ts_ms+positive(item.duration_ms)).filter(Number.isFinite);
      const lastItemStartMs=itemTimes.length?Math.max(...itemTimes):null;
      const firstRunStartMs=batchRuns.map(run=>subagentTimestamp(run,msg)).find(Number.isFinite) ?? null;
      const subSealMs=Number.isFinite(lastItemStartMs)&&Number.isFinite(firstRunStartMs)?Math.max(lastItemStartMs,firstRunStartMs):firstRunStartMs??lastItemStartMs;
      if(current.items.length){
        current.startMs=currentStartMs;
        current.closedBySteer=false;
        current.closedBySubagent=true;
        if(Number.isFinite(subSealMs))current.endMs=subSealMs;
        current.final=false;
        segments.push(current);
        current={type:'worklog',items:[],segIndex:segments.filter(seg=>seg.type==='worklog').length,afterSubagent:true};
      }
      // 后续思考从最晚子代理结束时刻起算，不重复计入子代理运行耗时。
      const ends=batchRuns.map(run=>subagentEndTimestamp(run,msg)).filter(Number.isFinite);
      const maxEndMs=ends.length?Math.max(...ends):null;
      if(Number.isFinite(maxEndMs))currentStartMs=Math.max(currentStartMs,maxEndMs);
      else if(Number.isFinite(subSealMs))currentStartMs=Math.max(currentStartMs,subSealMs);
    };
    if(traceItems.length){
      for(let index=0;index<=traceItems.length;index++){
        const batchRuns=subagentBoundaries.get(index);
        if(batchRuns?.length){
          sealSubagent(batchRuns);
          segments.push({type:'subagent',runs:batchRuns});
        }
        for(const inst of boundaries.get(index)||[]){
          // 同一条 steer 的轨迹时间戳优先于创建时间，确保前后段边界严格一致。
          const traceMs=Number.isFinite(traceItems[index]?.ts_ms)?Math.max(0,traceItems[index].ts_ms):null;
          seal(traceMs??instructionTimestamp(inst,msg));
          segments.push({type:'steer',inst});
        }
        if(index<traceItems.length&&traceItems[index].kind!=='steer')current.items.push(traceItems[index]);
      }
      seal(null);
    }else if(parsed?.thinking||(msg.status==='streaming'&&splitTraceTools(msg.tool_events||[]).events.length)||(msg.trace_deferred&&Boolean(msg.has_thinking||positive(msg.thinking_chars)||positive(sm?.thinking_segments)||positive(sm?.commentary_count)))){
      segments.push({type:'worklog',items:[],segIndex:0,startMs:0});
    }
    if(!traceItems.length){
      if(roots.length>0)segments.push({type:'subagent',runs:roots});
      for(const inst of instructions)segments.push({type:'steer',inst});
    }
    const worklogs=segments.filter(seg=>seg.type==='worklog');
    worklogs.forEach((seg,index)=>{seg.final=index===worklogs.length-1;seg.segIndex=index;});
    return segments;
  }
  function cancelThinkingAutoFold(det) {
    if (!det) return;
    if (det._autoFoldTimer) clearTimeout(det._autoFoldTimer);
    det._autoFoldTimer = 0;
    det.classList?.remove?.('is-auto-folding');
    // 手动接管或规则刷新时彻底清除动画中间态，避免 maxHeight:0 锁死正文。
    const panel = det.querySelector?.(':scope > .worklog-panel');
    if (panel?.style) panel.style.maxHeight = '';
  }
  // 从实际像素高度收起，兼容不支持 interpolate-size 的 Safari / iOS WebKit。
  function startThinkingAutoFold(det, msg, sm, parsed, seg, traceKey) {
    if (!det?.querySelector) return;
    flattenStreamTokens(det);
    cancelThinkingAutoFold(det);
    const panel = det.querySelector(':scope > .worklog-panel');
    const shouldClose = () => state.traceOpenOverrides.get(traceKey) ??
      ((seg.closedBySteer || seg.closedBySubagent) ? getThinkingDisplayMode() === 'expanded' : thinkingOpenForMode(msg, sm, parsed.content));
    if (!panel || shouldClose() || motionReduced() || document.hidden) return;
    panel.style.maxHeight = `${panel.scrollHeight}px`;
    void panel.offsetHeight;
    det.classList.add('is-auto-folding');
    panel.style.maxHeight = '0px';
    det._autoFoldTimer = setTimeout(() => {
      det._autoFoldTimer = 0;
      // 到期时再次确认自动规则，用户点击展开或切档后不得误关。
      if (shouldClose()) { cancelThinkingAutoFold(det); return; }
      det.classList.remove('is-auto-folding');
      det.open = false;
      det.removeAttribute('open');
      panel.style.maxHeight = '';
      panel.remove();
    }, 200);
  }
  function animateTracePanel(det) {
    const panel = det?.querySelector?.('.worklog-panel, .worklog-plan-list');
    if (panel?.classList?.add && !motionReduced() && !document.hidden) markMotionClass(panel, 'mc-fold-open');
  }
  function syncHiddenThinkingTriggers(det,msg,index,tkey,opening){
    if(!det.classList?.contains?.('is-thinking'))return;
    det.classList?.toggle?.('is-user-opened',Boolean(opening));
    if(getThinkingDisplayMode()!=='hidden'||typeof det.querySelectorAll!=='function')return;
    const feed=det.nextElementSibling?.matches?.('.worklog-compact-feed')?det.nextElementSibling:null;
    if(!feed)return;
    const triggers=[...feed.querySelectorAll('[data-open-trace-key]')].filter(button=>button.getAttribute?.('data-open-trace-key')===tkey);
    for(const trigger of triggers)trigger.hidden=Boolean(opening);
    // 手动展开后的整卡渲染不生成入口；收起时须在原地补回，不能等下一帧。
    if(!opening&&!triggers.length&&typeof document?.createElement==='function'){
      const button=document.createElement('button');
      button.type='button';button.className='worklog-hidden-think-toggle';
      button.setAttribute('data-open-trace-key',tkey);
      button.setAttribute('aria-label','查看思考过程');button.textContent='查看思考过程 ›';
      feed.append(button);
    }
  }
  function toggleTraceItemDom(det,msg,index,tkey,opening){
    // 手动操作立即接管自动收拢，用户展开不再被旧定时器关回。
    cancelThinkingAutoFold(det);
    syncHiddenThinkingTriggers(det,msg,index,tkey,opening);
    if(!opening)flattenStreamTokens(det);
    // Node 轻量沙箱没有真实子树能力，保留 updateCard 回退，避免把占位元素误判为浏览器 DOM。
    if(typeof det?.querySelector!=='function'||(!Array.isArray(det.childNodes)&&typeof det.childNodes?.length!=='number')||
      (!det.replaceChildren&&!det.insertAdjacentHTML))return false;
    const summary=det.querySelector(':scope > summary');
    if(!summary)return false;
    // 独立步骤与子代理批次的子树始终保留，点击只同步开关，不重绘整卡。
    if(det.classList?.contains('codex-steps-worklog')||det.classList?.contains('codex-subagent-group')){
      det.open=opening;
      if(opening){det.setAttribute?.('open','');animateTracePanel(det);}else det.removeAttribute?.('open');
      return true;
    }
    // 收起只翻开关，完整保留已渲染子树，二次展开不再计算任何 Markdown。
    if(!opening){det.open=false;det.removeAttribute?.('open');return true;}
    const match=/:think(?:_(\d+))?$/.exec(tkey);
    if(!det.classList?.contains('codex-worklog')||!match||!msg)return false;
    const trans=state.thinkTranslations.get(thinkTranslationKey(msg)),transSig=trans?JSON.stringify(trans):'';
    if(!msg.trace_deferred&&det._renderedMsg===msg&&det._renderedTransSig===transSig&&
      det._renderedUpgrade===Boolean(msg._traceNeedsFullUpgrade)&&det.querySelector('.worklog-body')){
      det.open=true;det.setAttribute?.('open','');animateTracePanel(det);return true;
    }
    if(typeof document?.createElement!=='function')return false;
    const sm=ensureStageMetrics(msg),parsed=extractInlineThink(msg.content,msg.thinking);
    const segIndex=match[1]?Number(match[1]):0;
    const worklogs=buildTurnSegments(msg,sm,parsed).filter(item=>item.type==='worklog');
    const seg=worklogs[segIndex]||worklogs.at(-1)||worklogs[0];
    if(!seg)return false;
    const scope=`${state.activePcSessionId||state.activeThreadId}_${msg.id}`;
    const details=(id,cls,sumText,inside,auto=false)=>{
      const key=`${scope}:${id}`,open=state.traceOpenOverrides.get(key)??auto;
      const deferred=msg.trace_deferred&&['think','tools','stages','report','timeline_exec'].includes(id);
      const content=open&&deferred?'<div role="status">正在读取明细…</div>':typeof inside==='function'?(open?inside():''):inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(key)}" ${open?'open':''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${sumText}</summary>${content}</details>`;
    };
    const bodyHtml=msg.trace_deferred?'<div role="status">正在读取明细…</div>':renderThinkingWorklog(msg,sm,parsed,details,trans,seg,index);
    // 摘要只做轻量同步，正文以片段原子替换；绝不重跑整卡 renderCard。
    const summaryHtml=`<span class="worklog-sum-label">${thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index})}</span><span class="trace-caret" aria-hidden="true">›</span>`;
    if(summary._sumHtml!==summaryHtml&&typeof summary.innerHTML!=='undefined'){summary.innerHTML=summaryHtml;summary._sumHtml=summaryHtml;}
    const template=document.createElement('template');template.innerHTML=bodyHtml;
    if(det.replaceChildren){det.replaceChildren(summary,...template.content.childNodes);}
    else{
      while(det.childNodes.length>1)det.lastChild.remove();
      det.insertAdjacentHTML('beforeend',bodyHtml);
    }
    det.open=true;det.setAttribute?.('open','');
    animateTracePanel(det);
    det._renderedMsg=msg;det._renderedTransSig=transSig;det._renderedUpgrade=Boolean(msg._traceNeedsFullUpgrade);
    enhanceRichContent(det);return true;
  }
  function renderMessageAttachments(attachments) {
    return (attachments||[]).map(file => {
      const rawSrc = file.preview || `/api/threads/${encodeURIComponent(state.activeThreadId)}/uploads/${String(file.rel_path).split('/').map(encodeURIComponent).join('/')}`;
      // 上传附件缩略图默认 480 宽，按钮上保留高清与原图地址供灯箱升清；data: 预览图保持原样。
      const thumbSrc = file.preview ? rawSrc : (typeof withImageWidth === 'function' ? withImageWidth(rawSrc, 480) : rawSrc);
      const hdSrc = file.preview ? '' : (typeof withImageWidth === 'function' ? withImageWidth(rawSrc, 1600) : '');
      const extra = (!file.preview && thumbSrc !== rawSrc) ? ` data-full-src="${escapeHtml(rawSrc)}" data-hd-src="${escapeHtml(hdSrc)}"` : '';
      return file.is_image ? `<button type="button" class="thumb" data-img-label="${escapeHtml(file.name)}"${extra} data-preview><img src="${escapeHtml(thumbSrc)}" alt="${escapeHtml(file.name)}" loading="lazy" decoding="async"></button>` : `<span class="file-chip">📎 ${escapeHtml(file.name)}</span>`;
    }).join('');
  }
  function renderSteerBubble(inst, msg, recoverable = true) {
    const status=inst.status||'accepted';
    const statusLabel=status==='waiting'?'等待接收…':status==='accepted'?'已插入本轮':`发送失败${inst.error?' · '+escapeHtml(inst.error):''}`;
    const attHtml=renderMessageAttachments(inst.attachments);
    const recoverBtn=status==='failed'&&recoverable?`<button class="soft-btn" type="button" data-recover-input="${escapeHtml(inst.id)}" data-turn="${Number(msg.id)}">取回文本</button>`:'';
    return `<div class="turn-user turn-steer-user" data-steer-id="${escapeHtml(inst.id)}" data-steer-status="${escapeHtml(status)}"><div class="user-col"><div class="user-pill">${inst.text?displayUserBody(inst.text):''}${attHtml?`<div class="attach-grid">${attHtml}</div>`:''}</div><div class="user-actions steer-meta">${inst.created_at?`<time class="msg-time mono" title="${fmtFullTime(inst.created_at)}">${fmtMsgTime(inst.created_at)}</time>`:''}<span class="steer-status is-${escapeHtml(status)}">${statusLabel}</span>${recoverBtn}</div></div></div>`;
  }
  const cards = new Map();
  let follow = true;
  // 侧边分支小抽屉仍使用旧回执入口；主对话插话继续使用 thinkingFlow 内的原位气泡。
  function renderReceipts(msg, recoverable = true) {
    return (msg.instructions||[]).map(i=>`<div class="turn-input-receipt"><strong>${({waiting:'等待接收',accepted:'已追加到当前轮',failed:'发送失败'})[i.status]}</strong> · ${escapeHtml(i.text)} ${escapeHtml((i.attachments||[]).map(a=>a.name).join('、'))}${i.error?' · '+escapeHtml(i.error):''}${i.status==='failed'&&recoverable?` <button class="soft-btn" type="button" data-recover-input="${escapeHtml(i.id)}" data-turn="${Number(msg.id)}">取回文本</button>`:''}</div>`).join('');
  }
  const timelineTime=ms=>fmtZhDuration(ms,{subSecondMs:true});
  function buildTurnTimeline(sm,msg) {
    const {thinking={},tools={},answer={}}=sm.phases||{}, steps=tools.steps||[];
    const count=positive(tools.step_count)||steps.length, live=msg.status==='streaming';
    const interrupted=/stop|interrupt|cancel|abort/.test(msg.status||''), failed=msg.error_text||/fail|error/.test(msg.status||'');
    const terminal=interrupted?'中断':failed?'失败':live?'进行中':'完成';
    const first=positive(sm.ttft_ms??sm.first_body_ms), think=positive(thinking.duration_ms), tool=positive(tools.duration_ms)||steps.reduce((sum,step)=>sum+positive(step.duration_ms),0);
    const total=positive(msg.duration_ms)||Math.max(first,think+tool+positive(answer.duration_ms));
    const connect=sm.ttft_ms!=null?Math.min(first,total):sm.first_body_ms!=null?Math.min(Math.max(0,first-think-tool),total):0;
    const thinkMs=Math.min(think,total-connect), toolMs=Math.min(tool,total-connect-thinkMs);
    const hasBody=Boolean(answer.chars||answer.tokens||msg.content), hasThink=Boolean(thinking.chars||thinking.tokens||think);
    const bodyMs=hasBody?Math.min(positive(answer.duration_ms)||total,total-connect-thinkMs-toolMs):0;
    const active={thinking:1,tools:2,answer:3,context_input:0}[sm.current_phase]??(hasBody?3:count?2:hasThink?1:0);
    const events=msg.tool_events||[], roots=msg.subagent_runs?.filter(run=>!run.parent_run_id);
    const ids=toolRunIds(events.length?events:steps,roots);
    const children=(steps.length?steps:events).flatMap((step,index)=>{
      // 遥测只保留末尾几步，按工具编号取完整列表的配对结果。
      const eventIndex=step.id && events[index]?.id!==step.id?events.findIndex(event=>event.id===step.id):
        Number.isInteger(step.index)?step.index-1:index;
      const event=events[eventIndex];
      const text=[step.title,step.name,step.detail,event?.title,event?.detail].join(' ');
      const id=(events.length?ids[eventIndex]:ids[index])||toolRunId(step,roots,false);
      if(!id&&!subagentToolPattern.test(text))return [];
      return [{id,name:step.agent_name||event?.agent_name||text.match(/--harness[=\s]+([\w.-]+)/)?.[1]||step.name||step.title||'子代理',status:step.status||event?.status||terminal,ms:positive(step.duration_ms??event?.duration_ms)}];
    });
    const rows=[['连接',connect,`连接延迟 ${sm.ttft_ms==null?'—':timelineTime(first)} · 首字 ${sm.first_body_ms==null?'—':timelineTime(positive(sm.first_body_ms))}`,true],
      ['思考',thinkMs,`${positive(thinking.chars)} 字 · 估算 ${fmtTokens(thinking.tokens||0)} Token`,hasThink],
      ['工具执行',toolMs,`${count} 次 · 工具累计 ${timelineTime(tool)}`,count||tool],
      ['正文生成',bodyMs,`估算 ${sm.estimated_body_tps==null?'—':positive(sm.estimated_body_tps).toFixed(1)} tok/s · 输出 ${fmtTokens(answer.tokens??sm.output_tokens??0)} Token`,hasBody],
      ['完成',Math.max(0,total-connect-thinkMs-toolMs-bodyMs),`总耗时 ${total?timelineTime(total):'—'} · ${terminal}`,true]];
    return rows.map(([name,ms,detail,present],index)=>({name,ms,detail,percent:total?ms/total*100:0,status:index===4?terminal:terminal!=='完成'&&index===active?terminal:present?'完成':'跳过',children:index===2?children:[]}));
  }
  function renderTurnTimeline(sm,msg) {
    return `<ol class="turn-timeline">${buildTurnTimeline(sm,msg).map(row=>`<li><strong>${row.name}</strong> · ${row.status} · ${timelineTime(row.ms)} (${row.percent.toFixed(1)}%)<progress max="100" value="${row.percent}"></progress><small>${escapeHtml(row.detail)}</small>${row.children.map(child=>`<details class="timeline-subagent"><summary>子代理 · ${escapeHtml(child.name)}${child.id?' '+subagentLink(child.id):''}</summary>${escapeHtml(child.status)} · ${timelineTime(child.ms)}</details>`).join('')}</li>`).join('')}</ol>`;
  }
  function messageDoneAt(msg){
    if(msg.role!=='assistant'||msg.status!=='done')return 0;
    const start=positive(msg.created_at);
    return positive(msg.done_at)||(start?start+positive(msg.duration_ms)/1000:0);
  }
  // 右侧轮次导航条仅长对话展示：少于该条数（约 3 轮）时完全隐藏，避免短对话被悬浮条推歪
  const MSG_NAV_MIN_MESSAGES=6;
  const msgNavState={bound:false,scope:null,rows:[],filter:'all',query:'',current:-1,dirty:false,layoutDirty:true,cachedTop:0,frame:0,lock:null};
  function scheduleMsgNav(dirty=false, relayout=false){
    const nav=msgNavState;if(!nav.bound)return;
    nav.dirty||=dirty;if(relayout)nav.layoutDirty=true;
    if(!nav.frame)nav.frame=requestAnimationFrame(()=>{nav.frame=0;paintMsgNav();});
  }
  function navSummary(msg){
    const text=cleanMessageDisplayText(msg.content||'',msg.role).slice(0,1800);
    return text.replace(/!?\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/```[^\n]*\n/g,' ').replace(/(^|\n)\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/g,' ').replace(/[`*_~]/g,'').replace(/\s+/g,' ').trim().slice(0,180)||'（无正文）';
  }
  function navTop(){
    if(!msgNavState.layoutDirty && msgNavState.cachedTop>0)return msgNavState.cachedTop;
    const top=Math.max($('chatScroll').getBoundingClientRect().top,document.querySelector('.floating-header')?.getBoundingClientRect().bottom||0)+10;
    msgNavState.cachedTop=top;
    return top;
  }
  // 仅在布局脏标记（resize / ResizeObserver / 初始显示）时测量与回写，消除滚屏每帧 Forced Synchronous Layout。
  function navLayout(force=false){
    if(!force && !msgNavState.layoutDirty)return;
    msgNavState.layoutDirty=false;
    const root=$('msgNav'),stageEl=$('mainStage'),sc=$('chatScroll'),header=document.querySelector('.floating-header'),composer=document.querySelector('.composer-stage');
    if(!root||!stageEl||!sc||!composer)return;
    // 读阶段：集中读取几何尺寸，避免读写交错
    const stage=stageEl.getBoundingClientRect();
    const scTop=sc.getBoundingClientRect().top;
    const headBottom=header?header.getBoundingClientRect().bottom:0;
    const composerTop=composer.getBoundingClientRect().top;
    const top=Math.max(scTop,headBottom)+10;
    const bottom=Math.min(stage.bottom,composerTop)-8;
    msgNavState.cachedTop=top;
    // 写阶段：统一应用样式
    root.style.top=`${(top+bottom)/2-stage.top}px`;
    root.style.setProperty('--nav-room',`${Math.max(0,bottom-top)}px`);
    root.style.visibility=bottom-top<96?'hidden':'';
  }
  function navPreview(button){
    const box=$('msgNavPreview'),row=button&&msgNavState.rows.find(r=>r.index===Number(button.dataset.navTrackIndex));
    if(!row||!$('msgNavPanel').hidden||(!msgNavState.scrubbing&&window.matchMedia?.('(max-width:600px)').matches)){box.hidden=true;return;}
    box.dataset.role=row.kind;box.querySelector('b').textContent=row.role;
    box.querySelector('small').textContent=`#${row.index+1} · ${row.time}`;box.querySelector('span').textContent=row.summary;box.hidden=false;
    const rail=$('msgNav').getBoundingClientRect(),tick=button.getBoundingClientRect(),half=box.offsetHeight/2;
    const anchor=tick.top-rail.top+tick.height/2,center=Math.max(half,Math.min(rail.height-half,anchor));
    box.style.top=`${center}px`;box.style.setProperty('--tip',`${Math.max(6,Math.min(half*2-6,half+anchor-center))}px`);
  }
  function navEntries(container,rows,track){
    rows.forEach((row,pos)=>{
      let button=container.children[pos];if(!button){button=document.createElement('button');container.appendChild(button);if(!track)button.innerHTML='<small></small><span></span><time></time>';}
      const label=`#${row.index+1} ${row.role}`;button.dataset[track?'navTrackIndex':'navIndex']=row.index;
      button.dataset.role=row.kind;if(row.warn)button.dataset.state='warn';else delete button.dataset.state;
      if(track){button.setAttribute('aria-label',`${label} · ${row.summary}`);}
      else [label,row.summary,row.time].forEach((text,i)=>{if(button.children[i].textContent!==text)button.children[i].textContent=text;});
    });while(container.children.length>rows.length)container.lastElementChild.remove();
  }
  function navSelection(pos){
    const nav=msgNavState,root=$('msgNav');nav.current=pos;
    const track=$('msgNavTrack'),list=$('msgNavList'),panelHidden=$('msgNavPanel').hidden;
    // 读阶段：先计算需要滚动对齐的偏移量，避免在写入 DOM 属性后再触发同步重排
    const scrollAdjust=[];
    for(const container of [track,list]){
      if(container===list&&panelHidden)continue;
      const button=container.children[pos];
      if(!button||container._active===button||(nav.scrubbing&&container===track))continue;
      const box=container.getBoundingClientRect(),item=button.getBoundingClientRect();
      let delta=0;
      if(item.bottom>box.bottom)delta=item.bottom-box.bottom;
      else if(item.top<box.top)delta=item.top-box.top;
      if(delta)scrollAdjust.push([container,delta]);
    }
    // 写阶段：集中批量写入属性与滚动偏移
    if(track._focus!==pos||track._length!==track.children.length){
      for(const near of track._near||[])delete near.dataset.near;
      track._near=[];track._focus=pos;track._length=track.children.length;
      if(pos>=0)for(const delta of [-2,-1,1,2]){const near=track.children[pos+delta];if(near){near.dataset.near=String(Math.abs(delta));track._near.push(near);}}
    }
    const countText=`${pos+1} / ${nav.rows.length}`;
    const countEl=$('msgNavCount');
    if(countEl.textContent!==countText)countEl.textContent=countText;
    root.querySelector('[data-nav="prev"]').disabled=pos<=0;
    root.querySelector('[data-nav="next"]').disabled=pos<0||pos>=nav.rows.length-1;
    for(const container of [track,list]){
      if(container===list&&panelHidden){container._active=null;continue;}
      const button=container.children[pos],previous=container._active;if(previous===button)continue;
      if(previous)previous.removeAttribute('aria-current');else container.querySelector('[aria-current]')?.removeAttribute('aria-current');
      container._active=button;
      if(button)button.setAttribute('aria-current','true');
    }
    for(const [container,delta] of scrollAdjust)container.scrollTop+=delta;
  }
  function paintMsgNav(){
    const nav=msgNavState,root=$('msgNav'),panel=$('msgNavPanel'),sc=$('chatScroll');
    const scope=JSON.stringify([state.activeThreadId,state.activePcSessionId]);
    const tooShort=state.messages.length<MSG_NAV_MIN_MESSAGES;
    if(nav.scope!==scope||!state.messages.length||tooShort){nav.scope=scope;nav.filter='all';nav.query=$('msgNavSearch').value='';panel.hidden=true;nav.lock=null;nav.dirty=true;nav.layoutDirty=true;}
    // 隐藏与否只看会话总消息数；「仅看我」或搜索过滤导致行数变少不影响导航条显示
    const shouldHide=tooShort;
    if(root.hidden!==shouldHide){root.hidden=shouldHide;if(!shouldHide)nav.layoutDirty=true;}
    if(shouldHide){nav.rows=[];nav.current=-1;navPreview(null);return;}
    if(nav.dirty){
      nav.dirty=false;let turns=0;const rows=[];
      state.messages.forEach((msg,index)=>{
        if(msg.role==='user')turns++;else if(nav.filter==='user')return;
        const role=msg.role==='user'?'我':(cleanEngineTitle(msg.engine)||'助手').split(/[ (]/)[0], summary=navSummary(msg);
        if(nav.query&&!`${role} ${summary}`.toLowerCase().includes(nav.query))return;
        rows.push({id:msg.id,index,kind:msg.role,warn:Boolean(msg.error_text)||/^(error|interrupted|failed)$/.test(msg.status),summary,role,time:navClock(messageDoneAt(msg)||msg.created_at)});
      });nav.rows=rows;
      $('msgNavStats').textContent=`${turns} 轮 · ${state.messages.length} 条`;
      $('msgNavCount').setAttribute('aria-expanded',String(!panel.hidden));
      for(const filter of ['all','user'])root.querySelector(`[data-nav="${filter}"]`).setAttribute('aria-pressed',String(nav.filter===filter));
      navEntries($('msgNavTrack'),rows,true);if(!panel.hidden)navEntries($('msgNavList'),rows,false);
    }
    const olderHidden=$('olderMessages').hidden;
    if($('msgNavOlder').hidden!==olderHidden)$('msgNavOlder').hidden=olderHidden;
    // 读阶段：若需更新轨道位置先同步一次几何缓存，随后连续完成滚动定位测量
    if(nav.layoutDirty)navLayout(true);
    const rows=nav.rows,top=navTop();let pos=rows.length?0:-1;
    if(nav.lock!==null){const picked=rows.findIndex(row=>row.id===nav.lock);if(picked>=0){navSelection(picked);return;}nav.lock=null;}
    if(sc.scrollTop>0&&sc.scrollHeight-sc.clientHeight-sc.scrollTop<2)pos=rows.length-1;
    else{let low=0,high=rows.length;while(low<high){const mid=(low+high)>>1,node=cards.get(rows[mid].id)?.node;if(!node||node.getBoundingClientRect().top<=top+2)low=mid+1;else high=mid;}if(rows.length)pos=Math.max(0,low-1);}
    navSelection(pos);
  }
  function navJump(pos,instant=false,highlight=true){
    const nav=msgNavState,row=nav.rows[pos],node=row&&cards.get(row.id)?.node;if(!node)return;
    const sc=$('chatScroll');nav.lock=row.id;follow=false;navSelection(pos);
    sc.scrollTo({top:Math.max(0,sc.scrollTop+node.getBoundingClientRect().top-navTop()),behavior:instant||window.matchMedia?.('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
    if(highlight){node.classList.remove('is-nav-target');void node.offsetWidth;node.classList.add('is-nav-target');clearTimeout(node._navPulse);node._navPulse=setTimeout(()=>node.classList.remove('is-nav-target'),1350);}
  }
  function navClock(ts){const full=fmtFullTime(ts);return full.slice(full.slice(0,10)===fmtFullTime(Date.now()/1000).slice(0,10)?11:5);}
  // 推导流式消息最近一次真实进展的毫秒时间戳，兼容实时推送与刷新重入两种场景。
  function messageLastProgressAt(msg, sm) {
    const now = Date.now();
    let best = positive(msg?._lastProgressAt);
    const createdMs = positive(msg?.created_at) ? Number(msg.created_at) * 1000 : 0;
    if (createdMs > 0) {
      let maxOffset = positive(sm?.first_body_ms);
      for (const item of segmentTraceItems(sm)) {
        const end = positive(item?.ts_ms) + positive(item?.duration_ms);
        if (end > maxOffset) maxOffset = end;
      }
      if (maxOffset > 0) best = Math.max(best, createdMs + maxOffset);
      else if (!best) best = createdMs;
    }
    return best > 0 ? Math.min(best, now) : 0;
  }
  function isMessageAwaitingInput(msg, index) {
    if (!msg || msg.status !== 'streaming' || state.activePcSessionId) return false;
    if(index===undefined)index=state.messages.at(-1)===msg?state.messages.length-1:-1;
    const thread = state.activeThread?.id===state.activeThreadId ? state.activeThread
      : state.threads?.find(item=>item.id===state.activeThreadId);
    if (!thread || !(thread.awaiting_input || thread.pending_question)) return false;
    const pendingMsgId = thread.pending_question?.message_id;
    if (pendingMsgId != null && String(pendingMsgId) === String(msg.id)) return true;
    return index === state.messages.length - 1;
  }
  function computeLiveStatusModel(msg, sm, parsed, body, index) {
    const now = Date.now();
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm?.lock_queue;
    const tools = msg.tool_events || [];
    const { events } = splitTraceTools(tools);
    const roots = msg.subagent_runs?.filter(run => !run.parent_run_id) || [];
    const context = { msg, roots, runs: msg.subagent_runs };
    const startedAtMs = positive(msg.created_at) ? Number(msg.created_at) * 1000 : 0;
    const lastProgressAt = messageLastProgressAt(msg, sm);
    if (rawLockQ?.waiting) {
      return {
        tone: 'queued',
        label: `排队等锁（已暂停 · 零词元消耗）· 等待 ${String(rawLockQ.holders || '其他写任务')} 释放`,
        showIdle: false,
        startedAtMs,
        lastProgressAt,
      };
    }
    if (isMessageAwaitingInput(msg, index)) {
      return {
        tone: 'awaiting',
        label: '等待你回答 · 请在下方选择或回复后继续',
        showIdle: false,
        startedAtMs,
        lastProgressAt,
      };
    }
    const runningEvents = events.filter(({ tool }) => tool.status === 'running');
    if (runningEvents.length) {
      const activeTool = runningEvents.at(-1).tool;
      const action = describeToolAction(activeTool, context, { running: true });
      const extra = runningEvents.length > 1 ? `（共 ${runningEvents.length} 个工具并行）` : '';
      return {
        tone: 'tool',
        label: `${action.label}${extra}`,
        showIdle: true,
        idleThresholdSec: 25,
        startedAtMs,
        lastProgressAt,
      };
    }
    const activeRuns = (msg.subagent_runs || []).filter(run => ['running', 'queued'].includes(visualRunStatus(run)));
    if (activeRuns.length) {
      if (activeRuns.length === 1) {
        const run = activeRuns[0], runSt = visualRunStatus(run);
        const engineName = String(run.harness_name || run.harness || '子代理');
        const act = subagentActivityInfo(run, runSt);
        const actText = act?.text ? `：${act.text}` : '';
        return {
          tone: 'tool',
          label: `正在等待子代理（${engineName}）${actText}`,
          showIdle: true,
          idleThresholdSec: 15,
          startedAtMs,
          lastProgressAt,
        };
      }
      return {
        tone: 'tool',
        label: `正在并行运行 ${activeRuns.length} 个子代理`,
        showIdle: true,
        idleThresholdSec: 15,
        startedAtMs,
        lastProgressAt,
      };
    }
    const livePhase = liveThinkingPhase(msg, sm, body, tools);
    const hasBody = Boolean(String(body || '').trim());
    const bodyGrowAt = positive(msg._lastBodyGrowAt);
    const bodyJustGrew = hasBody && (bodyGrowAt > 0 ? (now - bodyGrowAt < 8000) : (!events.length && !segmentTraceItems(sm).length && (lastProgressAt > 0 ? now - lastProgressAt < 8000 : true)));
    // 静默残留双保险：后端 silence_watchdog 警示，或正文已输出且前端自计 idle 达 3 分钟（复用 1s 心跳实时条路径，不新增定时器）。
    const sw = msg.stage_metrics?.silence_watchdog ?? sm?.silence_watchdog;
    const swState = String(sw?.state || '');
    const idleMs = lastProgressAt > 0 ? Math.max(0, now - lastProgressAt) : 0;
    const serverIdleMs = sw?.idle_sec ? Number(sw.idle_sec) * 1000 : 0;
    const lastSilenceTool = events.at(-1)?.tool;
    // schedule 定时等待豁免：最新工具为 schedule 类且正在等待或刚触发定时休眠，不算残留。
    const scheduleWaiting = Boolean(lastSilenceTool && /schedule/i.test(toolName(lastSilenceTool)) && (lastSilenceTool.status === 'running' || /wait|sleep|timer|等待|休眠|定时/i.test(`${toolText(lastSilenceTool.detail)} ${toolResult(lastSilenceTool.output)}`)));
    const silenceFront = hasBody && !bodyJustGrew && !scheduleWaiting && idleMs >= 180000;
    if (!scheduleWaiting && (swState === 'warning' || silenceFront)) {
      const rawMins = Math.floor(Math.max(idleMs, serverIdleMs) / 60000);
      const mins = (silenceFront || rawMins >= 3) ? Math.max(3, rawMins) : Math.max(1, rawMins);
      return {
        tone: 'silence',
        label: `正文已输出 · 已静默 ${mins} 分钟，疑似残留后台进程`,
        showStopAction: Boolean(!state.activePcSessionId),
        showIdle: true,
        idleThresholdSec: 10,
        startedAtMs,
        lastProgressAt,
      };
    }
    if (livePhase === 'connecting' && !hasBody && !events.length) {
      return {
        tone: 'wait',
        label: (msg._promptDispatched || sm?.prompt_dispatched) ? '已发送 · 等待模型首字…' : '正在连接…',
        showIdle: true,
        idleThresholdSec: 15,
        startedAtMs,
        lastProgressAt,
      };
    }
    if (bodyJustGrew) {
      return {
        tone: 'answer',
        label: '正在输出回复…',
        showIdle: true,
        idleThresholdSec: 10,
        startedAtMs,
        lastProgressAt,
      };
    }
    const headline = thinkingHeadline(msg, sm, parsed);
    const lastTool = events.at(-1)?.tool;
    const lastTrace = segmentTraceItems(sm).at(-1);
    if (lastTool) {
      const doneAction = describeToolAction(lastTool, context, { running: false });
      if (lastTool.status === 'error') {
        return {
          tone: 'thinking',
          label: `正在处理异常 · 上一步失败：${doneAction.label}`,
          showIdle: true,
          idleThresholdSec: 10,
          startedAtMs,
          lastProgressAt,
        };
      }
      if (lastTrace?.kind === 'thinking' && headline) {
        return {
          tone: 'thinking',
          label: `正在思考 · ${headline}`,
          showIdle: true,
          idleThresholdSec: 10,
          startedAtMs,
          lastProgressAt,
        };
      }
      return {
        tone: 'thinking',
        label: `正在思考下一步 · 刚完成：${doneAction.label}`,
        showIdle: true,
        idleThresholdSec: 10,
        startedAtMs,
        lastProgressAt,
      };
    }
    if (headline) {
      return {
        tone: 'thinking',
        label: `正在思考 · ${headline}`,
        showIdle: true,
        idleThresholdSec: 10,
        startedAtMs,
        lastProgressAt,
      };
    }
    return {
      tone: 'thinking',
      label: hasBody ? '仍在执行中 · 等待后续响应' : '正在思考…',
      showIdle: true,
      idleThresholdSec: 10,
      startedAtMs,
      lastProgressAt,
    };
  }
  function liveStatusSignature(model) {
    // silence 分钟数变化体现在 label；showStopAction 变化（如进入 PC 会话）也必须实时刷新 DOM。
    return `${model.tone}|${model.label}|${model.showIdle ? 1 : 0}|${model.idleThresholdSec || 10}|${model.lastProgressAt > 0 ? 1 : 0}|${model.showStopAction ? 1 : 0}`;
  }
  function renderLiveStatusSlot(msg, sm, parsed, body, index, thinkingFlow, engine, waitLabel, elapsed, rawLockQ) {
    if (msg.status !== 'streaming') return '';
    const awaiting = isMessageAwaitingInput(msg, index);
    // 无正文无思考且非待回答时沿用既有 pulse-wait 契约，避免破坏首字前动画与单测。
    if (!body && !thinkingFlow && !awaiting) {
      return `<div class="pulse-wait"><i class="pulse-orb${rawLockQ?.waiting?' is-queued':''}"></i>${engine} ${waitLabel} · <time>${elapsed}</time></div>`;
    }
    // 卡片顶部已有醒目的等锁横条与「立即开始」按钮，底部不再重复渲染等锁条，避免超窄屏挤占。
    if (rawLockQ?.waiting) return '';
    const model = computeLiveStatusModel(msg, sm, parsed, body, index);
    const now = Date.now();
    const elapsedMs = model.startedAtMs > 0 ? Math.max(0, now - model.startedAtMs) : Math.max(0, positive(msg._liveElapsedMs) || positive(msg.duration_ms));
    const elapsedZh = fmtZhDuration(elapsedMs, { integerUnderMin: true });
    const idleSec = model.showIdle && model.lastProgressAt > 0 ? Math.max(0, Math.floor((now - model.lastProgressAt) / 1000)) : 0;
    const threshold = model.idleThresholdSec || 10;
    const idleText = idleSec >= threshold ? `距上次进展 ${fmtZhDuration(idleSec * 1000, { integerUnderMin: true })}` : '';
    // 静默残留告警附带快捷「结束本轮」按钮，复用既有 stopActiveRun 委托。
    const stopBtn = model.showStopAction ? `<button type="button" class="turn-live-stop-btn" data-stop-silence="1">结束本轮</button>` : '';
    return `<div class="turn-live-bar is-${escapeHtml(model.tone)}" role="status" aria-live="polite" data-live-status-bar="1" data-live-tone="${escapeHtml(model.tone)}" data-live-started="${model.startedAtMs || ''}" data-live-progress="${model.lastProgressAt || ''}" data-live-show-idle="${model.showIdle ? '1' : '0'}" data-live-idle-threshold="${threshold}"><i class="turn-live-dot" aria-hidden="true"></i><span class="turn-live-label" title="${escapeHtml(model.label)}">${escapeHtml(model.label)}</span><span class="turn-live-meta mono"><span class="turn-live-elapsed" data-live-bar-elapsed="1">已用 ${escapeHtml(elapsedZh)}</span><span class="turn-live-idle" data-live-bar-idle="1"${idleText ? '' : ' hidden'}>${idleText ? ` · ${escapeHtml(idleText)}` : ''}</span></span>${stopBtn}</div>`;
  }
  function updateStreamingLiveBarSlot(node, msg, parsed, body, index) {
    const slot = node?.querySelector?.('[data-live-status-slot="1"]');
    if (!slot) return;
    const sm = ensureStageMetrics(msg);
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm.lock_queue;
    const engine = escapeHtml(cleanEngineTitle(msg.engine));
    const elapsed = fmtDuration(msg.created_at ? Date.now() - msg.created_at * 1000 : msg.duration_ms);
    const waitLabel = rawLockQ?.waiting ? '已暂停等锁（零词元消耗）' : (msg._promptDispatched || sm?.prompt_dispatched) ? '已发送 · 等待模型首字…' : '正在连接…';
    const hasThinkingFlow = Boolean(node?.querySelector?.('details.codex-worklog, details.codex-steps-worklog, details.codex-subagent-group, .turn-steer-user'));
    const nextHtml = renderLiveStatusSlot(msg, sm, parsed, body, index, hasThinkingFlow ? '1' : '', engine, waitLabel, elapsed, rawLockQ);
    const tpl = document.createElement('template');
    tpl.innerHTML = `<div class="turn-live-slot" data-live-status-slot="1">${nextHtml}</div>`;
    if (tpl.content.firstElementChild) morph(slot, tpl.content.firstElementChild);
  }
  function renderCard(msg, index, proseHtml) {
    const key = escapeHtml(msg.id), engine = escapeHtml(cleanEngineTitle(msg.engine));
    const cloud = !state.activePcSessionId && !String(msg.id).startsWith('tmp');
    const action = (attr, label) => `<button class="turn-act-btn" data-${attr}="${index}">${label.startsWith('↻')?'':ICONS[{'copy-msg':'copy','quote-msg':'quote',regen:'retry',edit:'edit'}[attr]]}<span>${label}</span></button>`;
    const fork = cloud && Number.isInteger(msg.id) && state.activeThread && 'parent_thread_id' in state.activeThread && msg.status!=='streaming'
      ? `<button class="turn-act-btn" data-fork="${key}">⑂ 从这里开侧边对话</button>` : '';
    if (msg.role === 'user') {
      const attachments=renderMessageAttachments(msg.attachments);
      return `<div class="turn-user" data-msg-id="${key}" data-msg-idx="${index}"><div class="user-col"><div class="user-pill">${displayUserBody(msg.content)}${attachments?`<div class="attach-grid">${attachments}</div>`:''}</div><div class="user-actions">${msg.created_at?`<time class="msg-time mono" title="${fmtFullTime(msg.created_at)}">${fmtMsgTime(msg.created_at)}</time>`:''}${action('copy-msg','复制')}${action('quote-msg','引用')}${cloud?action('edit','编辑重发'):''}${fork}</div></div></div>`;
    }
    const parsed = extractInlineThink(msg.content,msg.thinking), body = msg.status==='streaming'||proseHtml===undefined?effectiveStreamBody(msg,ensureStageMetrics(msg),parsed.content,index):parsed.content, tools = msg.tool_events || [];
    const completed=cloud && state.activeThreadId && msg.role==='assistant' && msg.status==='done' && body.trim();
    const approve=completed && state.permissionMode==='plan' && index===state.messages.length-1;
    const scope = `${state.activePcSessionId || state.activeThreadId}_${key}`;
    const details = (id, cls, summary, inside, auto=false) => {
      const traceKey=`${scope}:${id}`, open=state.traceOpenOverrides.get(traceKey) ?? auto;
      const deferred=msg.trace_deferred && ['think','tools','stages','report','timeline_exec'].includes(id);
      const content=open && deferred?'<div role="status">正在读取明细…</div>':typeof inside==='function'?(open?inside():''):inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(traceKey)}" ${open?'open':''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${summary}</summary>${content}</details>`;
    };
    const sm=ensureStageMetrics(msg);
    // 等锁状态优先读原始指标，避免阶段统计加工时丢失释放等待信息。
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm.lock_queue;
    const displayMode=getThinkingDisplayMode(), traceItems=segmentTraceItems(sm);
    const autoOpen=thinkingOpenForMode(msg,sm,body);
    const thinkingChars=msg.trace_deferred?msg.thinking_chars||parsed.thinking.length:parsed.thinking.length;
    const {plan,events}=splitTraceTools(tools);
    const hasThinking=Boolean(thinkingChars||traceItems.length||(msg.status==='streaming' && events.length));
    // 译文工具栏与轨迹正文放在展开体内，避免与折叠点击互相干扰。
    const thinkKey=thinkTranslationKey(msg),trans=state.thinkTranslations.get(thinkKey);
    const segments=buildTurnSegments(msg,sm,hasThinking?parsed:{...parsed,thinking:''});
    const roots=msg.subagent_runs?.filter(run=>!run.parent_run_id);
    const rootOrder = new Map((roots || []).map((run, idx) => [run.id, idx + 1]));
    const stepsWorklog=renderStepsWorklog(msg,plan,scope);
    let subBatchIndex=0;
    const thinkingFlow=(segments.map(seg=>{
      if(seg.type==='steer')return renderSteerBubble(seg.inst,msg);
      if(seg.type==='subagent')return renderSubagentBatch(seg.runs,scope,subBatchIndex++,rootOrder,msg);
      const traceKey=worklogTraceScope(msg,seg.segIndex);
      // 插话或子代理封口的前序思考段在自动模式下收起，用户仍可单独展开查看。
      const segAutoOpen=(seg.closedBySteer || seg.closedBySubagent) ? displayMode === "expanded" : autoOpen;
      const open=state.traceOpenOverrides.get(traceKey) ?? segAutoOpen;
      // 收起时不生成内部重 DOM；历史明细尚未拉回时只保留轻量加载态。
      const bodyHtml = !open ? "" : (msg.trace_deferred ? "<div role=\"status\">正在读取明细…</div>" : renderThinkingWorklog(msg, sm, parsed, details, trans, seg, index));
      const userOpened=state.traceOpenOverrides.get(traceKey)===true;
      const html=`<details class="trace-item is-thinking is-worklog codex-worklog${segmentTraceItems(sm).length ? ' has-trace-stream' : ''}${userOpened?' is-user-opened':''}" data-trace-key="${escapeHtml(traceKey)}"${open?' open':''}><summary><span class="worklog-sum-label">${thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index})}</span><span class="trace-caret" aria-hidden="true">›</span></summary>${bodyHtml}</details>`;
      const compact=['compact','hidden'].includes(displayMode)?renderThinkingCompactFeed(msg,sm,details,seg,index):'';
      return html+compact;
    }).join('')+stepsWorklog);
    const stepsCard='';
    const toolCount=msg.trace_deferred?msg.tool_count:events.length;
    // 轨迹内已内联工具时不再重复渲染 timeline，计划与阶段估算仍保留在底部报告。
    const timeline=!traceItems.length && toolCount ? details('tools','timeline',`已调用 ${toolCount} 步工具${events.some(({tool})=>tool.status==='running')?' · 执行中':''}`,()=>{
      const ids=toolRunIds(tools,roots);
      return events.map(event=>renderToolStep(event,details,ids[event.index],{msg,scope,roots,runs:msg.subagent_runs})).join('');
    }) : '';
    const hasUsage=Boolean(body||thinkingChars||toolCount||msg.has_stage_detail||tools.length||sm.total_tokens||sm.cost_usd);
    const stages=hasUsage?details('stages','is-stages','📊 阶段估算',()=>stageDetail(sm,msg)):'';
    const info=[fmtMsgTime(msg.created_at),msg.model,state.exits.find(exit=>exit.id===msg.exit_id)?.short_name,hasUsage?`${fmtTokens(sm.total_tokens)} tok`:'',hasUsage&&sm.cost_known?'≈ '+fmtUsd(sm.cost_usd):''].filter(Boolean).map(escapeHtml);
    const elapsed=fmtDuration(msg.created_at?Date.now()-msg.created_at*1000:msg.duration_ms);
    // 首字前区分连接与已分发，等待提示必须与思考轨迹使用同一分发状态。
    const waitLabel = rawLockQ?.waiting ? '已暂停等锁（零词元消耗）' : (msg._promptDispatched || sm?.prompt_dispatched) ? '已发送 · 等待模型首字…' : '正在连接…';
    if(msg.status==='streaming')info.push(`<span class="live-timer" data-msg-live-elapsed="${positive(msg.created_at)||''}">${elapsed}</span>`);
    const live=msg.status==='streaming';
    const doneAt=messageDoneAt(msg);
    if(doneAt)info.push(`<time class="msg-done-time mono" title="完成于 ${fmtFullTime(doneAt)}">完成于 ${navClock(doneAt)}</time>`);
    const summary=[];
    if(Number.isFinite(sm.first_body_ms))summary.push(`首字 ${fmtZhDuration(sm.first_body_ms)}`);
    if(Number.isFinite(sm.estimated_body_tps))summary.push(`≈${sm.estimated_body_tps.toFixed(1)} tok/s`);
    if(toolCount)summary.push(`工具 ${toolCount} 次`);
    if(!live && msg.duration_ms>0)summary.push(`总耗时 ${fmtZhDuration(msg.duration_ms)}`);
    const execution=hasUsage||positive(msg.duration_ms)>0||toolCount>0?details('timeline_exec','is-exec-timeline','⏱ 执行时间线',()=>renderTurnTimeline(sm,msg)):'';
    // 流式期间只保留必要的工具降级层，阶段估算与执行时间线完成后收入底部报告。
    const trace=`<div class="trace-block ${timeline||stepsCard?'':'is-only-thinking'}">${live?(traceItems.length?'':stepsCard+timeline):`${stepsCard}${timeline}${stages}${execution}`}</div>`;
    const hasWorklog = segments.some(seg => seg.type === 'worklog');
    const folded=msg.status==='done' && Boolean(stages||hasWorklog||timeline||stepsCard||execution);
    // 自动切号提示条：优先读原始 stage_metrics，避免裁剪后的阶段指标丢失切号记录
    const rawSwitches=msg.stage_metrics?.account_switches??sm.account_switches;
    const switches=Array.isArray(rawSwitches)?rawSwitches:[];
    const lastSw=switches[switches.length-1];
    const switchBanner=switches.length?`<div class="account-switch-divider" data-account-switch-banner="1"><span>${lastSw.trigger==='expiring_credits'?`⇄ 优先消耗即将到期积分，已由「${escapeHtml(lastSw.from_label||lastSw.from_account||'原账号')}」自动切至「${escapeHtml(lastSw.to_label||lastSw.to_account||'备用账号')}」按原模型继续`:lastSw.trigger==='agy_verification_required'?`⇄ 原账号「${escapeHtml(lastSw.from_label||lastSw.from_account||'原账号')}」触发二次核验拦截，已自动切至「${escapeHtml(lastSw.to_label||lastSw.to_account||'备用账号')}」按原模型继续`:`⇄ 原账号「${escapeHtml(lastSw.from_label||lastSw.from_account||'原账号')}」额度已用完，已自动切至「${escapeHtml(lastSw.to_label||lastSw.to_account||'备用账号')}」按原模型继续`}${switches.length>1?`（共切换 ${switches.length} 次）`:''}</span></div>`:'';
    // 引擎压档/调整思考深度提示：底层实际生效深度与请求不一致时给出轻提示，避免静默降级不可见。
    const rawEffAdj=msg.stage_metrics?.effort_adjustment??sm.effort_adjustment;
    const effortAdjustBanner=(rawEffAdj && rawEffAdj.requested && rawEffAdj.effective && rawEffAdj.requested!==rawEffAdj.effective)
      ? `<div class="account-switch-divider is-effort-adjust" data-effort-adjust-banner="1"><span>思考深度已由引擎调整：${escapeHtml(effortLabelText(rawEffAdj.requested))} → ${escapeHtml(effortLabelText(rawEffAdj.effective))}</span></div>`
      : '';
    const lockQueueBanner = rawLockQ?.waiting && msg.status === 'streaming'
      ? `<div class="lock-queue-banner is-waiting" data-lock-queue-banner="waiting"><span class="lock-queue-text"><svg class="lock-queue-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></svg>排队等锁（已暂停避免词元消耗）· 等待 ${escapeHtml(String(rawLockQ.holders || '其他写任务'))} 完成后自动开始</span>${cloud && state.activeThreadId ? `<button type="button" class="lock-bypass-btn" data-bypass-lock="${escapeHtml(String(state.activeThreadId))}">立即开始</button>` : ''}</div>`
      : rawLockQ?.concurrent && msg.status === 'streaming'
        ? `<div class="lock-queue-banner is-concurrent" data-lock-queue-banner="concurrent"><span class="lock-queue-text"><svg class="lock-queue-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.2h9.5M9.8 2.8l2.7 2.4-2.7 2.4M13 10.8H3.5M6.2 8.4l-2.7 2.4 2.7 2.4"/></svg>同目录另有 ${escapeHtml(String(rawLockQ.holders || '可写任务'))} 并行运行，留意避免同时改同一文件</span></div>`
        : rawLockQ && !rawLockQ.waiting && (rawLockQ.bypassed || Number(rawLockQ.waited_ms) >= 500)
          ? `<div class="lock-queue-banner is-acquired" data-lock-queue-banner="acquired"><span class="lock-queue-text">${rawLockQ.bypassed ? '<svg class="lock-queue-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 1.8L3.8 8.8H8l-1 5.4 5.2-7H8l1-5.4z"/></svg>已手动跳过等锁，立即开始执行' : `✓ 前序写锁已释放（零词元暂停等待 ${fmtZhDuration(Number(rawLockQ.waited_ms))}），已刷新文件基线开始改动`}</span></div>`
          : '';
    const footer=folded?details('report','turn-report',summary.join(' · ')||'阶段汇报',()=>trace):`<small class="asst-telemetry mono">${summary.join(' · ')}</small>`;
    const liveStatusHtml = renderLiveStatusSlot(msg, sm, parsed, body, index, thinkingFlow, engine, waitLabel, elapsed, rawLockQ);
    const html=`<article class="turn-assistant" data-msg-id="${key}" data-msg-idx="${index}" data-msg-source="${engine}"><div>${msg.handoff_from?`<div class="handoff-divider"><span>⇄ 已接力 ${escapeHtml(msg.handoff_from)} 上下文</span></div>`:''}${switchBanner}${effortAdjustBanner}${lockQueueBanner}</div><div class="asst-head"><span class="asst-engine"><span class="asst-avatar">${iconForEngine(msg.engine)}</span>${engine}</span><small class="asst-telemetry mono">${info.join(' · ')}</small></div>${thinkingFlow}${folded?'':trace}<div class="md-prose" data-prose-idx="${index}">${proseHtml??renderMarkdown(body,msg.id)}</div><div class="turn-live-slot" data-live-status-slot="1">${liveStatusHtml}</div><div>${(msg.error_text || msg.status === 'error' || msg.status === 'failed') ? renderErrorCard(msg, cloud, action, index) : ''}${msg.status==='cancelled'?'<div class="msg-interrupted">中断</div>':''}${msg.status==='interrupted'?`<div class="msg-interrupted">历史记录 · 此轮未完成 ${cloud&&index===state.messages.length-1?'<button type="button" class="turn-act-btn is-resume-btn" data-resume-interrupted="">↻ 接着继续</button>':''}</div>`:''}</div>${footer}<div class="turn-actions">${approve?`<button class="turn-act-btn is-approve-plan" data-approve-plan="${index}">✓ 批准方案并执行</button>`:''}${fork}${completed?`<button class="turn-act-btn" data-learn="${index}">沉淀经验</button>`:''}${body&&msg.status!=='streaming'?action('copy-msg','复制全文')+action('quote-msg','引用'):''}${cloud&&msg.status!=='streaming'?action('regen','↻ 重新生成'):''}${doneAt?`<time class="msg-done-hover mono" title="完成于 ${fmtFullTime(doneAt)}">${fmtDoneClock(doneAt)}</time>`:''}</div></article>`;
    // 完成且思考块处于展开态时自动翻译；请求内部按译文缓存与中文占比去重。
    if (shouldAutoTranslateOpen(msg, scope)) maybeAutoTranslateThink(msg);
    return html;
  }

  const traceRequests=new Map();
  async function readTrace(msg){
    const path=historyPath(),url=path+'/messages/'+encodeURIComponent(msg.id)+'/trace';
    if(!traceRequests.has(url))traceRequests.set(url,apiFetch(url,{silent:true}).finally(()=>traceRequests.delete(url)));
    try{
      const data=await traceRequests.get(url);
      const metrics=msg.stage_metrics,trace=data.stage_metrics;
      const stage_metrics=metrics?.agy_usage_scope==='prompt'?
        {...trace,agy_usage_scope:'prompt',agy_prompt_usage:metrics.agy_prompt_usage,
          context_snapshot:metrics.context_snapshot,agy_context_updated_at:metrics.agy_context_updated_at,
          agy_context_size:metrics.agy_context_size,api_steps:[]}:trace;
      Object.assign(msg,{thinking:data.thinking,tool_events:data.tool_events,stage_metrics,trace_deferred:false,_traceNeedsFullUpgrade:false});
      if(data.subagent_runs)msg.subagent_runs=data.subagent_runs;
      stageCache.delete(msg);
      // 明细拉回后，仅展开中的已完成思考块自动补译，缓存不会重复请求。
      if (shouldAutoTranslateOpen(msg, `${state.activePcSessionId || state.activeThreadId}_${msg.id}`)) maybeAutoTranslateThink(msg);
    }catch(error){if(historyPath()===path && state.messages.includes(msg)){
      showToast(error.message);
      const scope=`${state.activePcSessionId||state.activeThreadId}_${msg.id}:`;
      // 失败回退须覆盖所有思考分段，否则 :think_1 等显式展开态会继续显示永久加载态。
      for(const key of Array.from(state.traceOpenOverrides.keys()))if(key.startsWith(scope)&&/^(think(?:_\d+)?|tools|stages|report|timeline_exec)$/.test(key.slice(scope.length)))setBoundedMap(state.traceOpenOverrides,key,false,300);
    }}
    const index=state.messages.indexOf(msg),card=cards.get(msg.id);
    if(historyPath()===path && index>=0 && card){card.sig=null;updateCard(msg,index);}
  }
  let deferredSelection=false;
  function selectionProtects(node) {
    const selection=typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if(!node || !selection?.rangeCount || selection.isCollapsed || !selection.getRangeAt(0).intersectsNode(node))return false;
    deferredSelection=true;return true;
  }
  const streamTokenTimers = new WeakMap();
  // 解包单片并仅合并相邻纯文本，保留其余仍在播放的柔焦片。
  function unwrapStreamTokenSpan(span) {
    clearTimeout(streamTokenTimers.get(span));
    streamTokenTimers.delete(span);
    if (!span.isConnected || selectionProtects(span)) return false;
    const parent = span.parentNode;
    const text = document.createTextNode(span.textContent || '');
    span.replaceWith(text);
    if (!selectionProtects(parent)) mergeStreamText(parent);
    return true;
  }
  function appendStreamToken(parent, delta, before = null, delayMs = 0) {
    if (!delta) return;
    const span = document.createElement('span');
    span.className = 'mc-tok';
    span.textContent = delta;
    if(delayMs>0)span.style.setProperty('--mc-tok-d',delayMs+'ms');
    parent.insertBefore(span, before);
    const unwrap = () => {
      clearTimeout(streamTokenTimers.get(span));
      streamTokenTimers.delete(span);
      if (!span.isConnected || selectionProtects(span)) return;
      const parent = span.parentNode;
      const text = document.createTextNode(span.textContent || '');
      span.replaceWith(text);
      if (!selectionProtects(parent)) mergeStreamText(parent);
    };
    // 单片动画结束立即回收；兜底定时器须覆盖错峰延迟与 300ms 动画时长。
    span.addEventListener?.('animationend', unwrap, { once: true });
    streamTokenTimers.set(span, setTimeout(unwrap, 480+delayMs));
  }
  // 按自然词与中文短语切出最多四片，逐字拼接保持原增量完全一致。
  function splitStreamWave(delta) {
    const text=String(delta||'');
    if(text.length<=6)return text?[text]:[];
    const graphemes=typeof Intl!=='undefined'&&Intl.Segmenter
      ?[...new Intl.Segmenter('zh',{granularity:'grapheme'}).segment(text)].map(part=>part.segment):Array.from(text);
    const units=[];
    for(let i=0;i<graphemes.length;){
      const char=graphemes[i];
      if(/[A-Za-z0-9]/.test(char)){
        let word='';
        while(i<graphemes.length&&/[A-Za-z0-9'’_-]/.test(graphemes[i]))word+=graphemes[i++];
        while(i<graphemes.length&&/\s/.test(graphemes[i]))word+=graphemes[i++];
        units.push(word);
      }else if(/[\u3400-\u9fff]/.test(char)){
        let phrase='';
        while(i<graphemes.length&&phrase.length<5&&/[\u3400-\u9fff]/.test(graphemes[i]))phrase+=graphemes[i++];
        units.push(phrase);
      }else if(/\s/.test(char)){
        let space='';
        while(i<graphemes.length&&/\s/.test(graphemes[i]))space+=graphemes[i++];
        if(units.length&&!units.at(-1).endsWith(' '))units[units.length-1]+=space;else units.push(space);
      }else units.push(graphemes[i++]);
    }
    if(!units.length)return [text];
    if(units.length<=4)return units;
    const waves=[];let current='',target=Math.max(1,text.length/4);
    for(let i=0;i<units.length;i++){
      current+=units[i];
      if(waves.length<3&&current.length>=target){waves.push(current);current='';target=Math.max(1,(text.length*(waves.length+1))/4);}
    }
    if(current)waves.push(current);
    return waves;
  }
  function mergeStreamText(node) {
    // 手动合并相邻纯文本，避免 normalize 扰动用户正在建立的选区。
    for (let index = node.childNodes.length - 1; index > 0; index--) {
      const current = node.childNodes[index], previous = node.childNodes[index - 1];
      if (!current || !previous || current.nodeType !== Node.TEXT_NODE || previous.nodeType !== Node.TEXT_NODE) continue;
      previous.appendData(current.data);
      current.remove();
    }
  }
  function flattenStreamTokens(root) {
    if (!root?.querySelectorAll) return;
    for (const span of [...root.querySelectorAll('span.mc-tok')]) {
      clearTimeout(streamTokenTimers.get(span));
      streamTokenTimers.delete(span);
      if (selectionProtects(span)) continue;
      span.replaceWith(document.createTextNode(span.textContent || ''));
    }
    if (!selectionProtects(root)) mergeStreamText(root);
  }
  const streamTokenForbiddenTags = new Set(['PRE', 'CODE', 'A', 'BUTTON', 'SCRIPT', 'STYLE', 'TEXTAREA', 'SVG']);
  const streamTokenForbiddenSelector = '.math-tex,.mermaid-stage,.code-card,.md-file-chip,.file-chip,.command-chip';
  function morph(node, next, opts = {}) {
    if (!node || node.nodeName !== next.nodeName) { if(!selectionProtects(node))node?.replaceWith(next);return; }
    let streamToken = Boolean(opts.streamToken), passStream = streamToken;
    // 祖先容器只负责透传，当前节点是否插入柔焦由目标选择器单独决定。
    let applyStreamToken = streamToken && (!opts.streamTokenTarget || node === opts.streamTokenRoot || Boolean(node.closest?.(opts.streamTokenTarget)));
    if (streamToken && (motionReduced() || document.hidden || document.documentElement?.classList?.contains?.('mc-paused') || selectionProtects(node))) {
      if (node.nodeType === Node.ELEMENT_NODE) flattenStreamTokens(node);
      streamToken = passStream = applyStreamToken = false;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      if (next.data.startsWith(node.data)) node.appendData(next.data.slice(node.length));
      else if (node.data !== next.data && !selectionProtects(node)) node.replaceData(0,node.length,next.data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      if (node.nodeValue !== next.nodeValue) node.nodeValue = next.nodeValue;
      return;
    }
    if (streamTokenForbiddenTags.has(node.nodeName) || node.matches?.(streamTokenForbiddenSelector)) {
      streamToken = passStream = applyStreamToken = false;
    }
    // 长正文内容签名未变时整棵跳过，避免工具或折叠状态重绘击穿正文子树。
    if(node.hasAttribute?.('data-prose-idx')&&next.hasAttribute?.('data-prose-idx')&&node._proseBody!==undefined&&node._proseBody===next._proseBody)return;
    if(next.matches('.math-tex') && node.dataset.tex===next.dataset.tex && node.dataset.display===next.dataset.display && node.querySelector('.katex'))return;
    if(next.matches('.mermaid-stage') && node.dataset.mermaidSrc===next.dataset.mermaidSrc && node.querySelector('svg'))return;
    // 仅对小型浅层子树做 isEqualNode 短路，避免在大型容器每一层都重复全子树 O(N*depth) 递归比对。
    if (node.childNodes.length === next.childNodes.length && node.childElementCount <= 4 && node.attributes.length === next.attributes.length && node.isEqualNode(next)) return;
    const traceFollow=node.classList.contains('trace-content') && node.scrollHeight-node.scrollTop-node.clientHeight<28;
    // 属性同步前截留活跃动效类，避免整卡或局部 morph 半途掐断入场/折叠动画。
    const activeMotion = preservedMotionClasses.filter(name => node.classList.contains(name));
    for (const attr of [...node.attributes]) if (!next.hasAttribute(attr.name)) node.removeAttribute(attr.name);
    for (const attr of next.attributes) if (node.getAttribute(attr.name)!==attr.value) node.setAttribute(attr.name,attr.value);
    for (const name of activeMotion) node.classList.add(name);
    let nodeIdx = 0, nextIdx = 0;
    // 目标子树会被 replaceWith/append 原地移走节点，先做静态快照避免 LIVE NodeList 缩短后吞掉兄弟节点。
    const nextChildren = [...next.childNodes];
    while (nextIdx < nextChildren.length) {
      const nextChild = nextChildren[nextIdx];
      if (applyStreamToken && nextChild.nodeType === Node.TEXT_NODE) {
        // 双指针按逻辑文本组对齐，节点列表只读快照，不能在遍历中直接切片。
        let groupEnd = nodeIdx;
        while (groupEnd < node.childNodes.length && (node.childNodes[groupEnd].nodeType === Node.TEXT_NODE || node.childNodes[groupEnd].matches?.('span.mc-tok'))) groupEnd++;
        const group = Array.prototype.slice.call(node.childNodes, nodeIdx, groupEnd);
        const logical = group.map(part => part.nodeType === Node.TEXT_NODE ? part.data : part.textContent).join('');
        // 空组同样走波浪插入，补齐行内代码、加粗之后刚吐出的第一段新文本。
        if (nextChild.data.startsWith(logical)) {
          const delta = nextChild.data.slice(logical.length);
          if (delta) {
            const groupStart = nodeIdx, pieces = splitStreamWave(delta);
            pieces.forEach((piece,idx)=>{
              let curEnd = groupStart;
              while(curEnd<node.childNodes.length&&(node.childNodes[curEnd].nodeType===Node.TEXT_NODE||node.childNodes[curEnd].matches?.('span.mc-tok')))curEnd++;
              const activeSpans=Array.prototype.slice.call(node.childNodes,groupStart,curEnd)
                .filter(part=>part.matches?.('span.mc-tok'));
              // 上限八片，超限仅按先进先出解包组内最早一片，后续显影片全部保留。
              while(activeSpans.length>=8){
                const oldest=activeSpans.shift();
                if(selectionProtects(oldest))break;
                unwrapStreamTokenSpan(oldest);
              }
              // 解包会缩短节点列表，重新扫描组尾后追加，确保新片永远排在旧文本之后。
              curEnd = groupStart;
              while(curEnd<node.childNodes.length&&(node.childNodes[curEnd].nodeType===Node.TEXT_NODE||node.childNodes[curEnd].matches?.('span.mc-tok')))curEnd++;
              appendStreamToken(node,piece,node.childNodes[curEnd]||null,idx*28);
            });
            let finalEnd = groupStart;
            while(finalEnd<node.childNodes.length&&(node.childNodes[finalEnd].nodeType===Node.TEXT_NODE||node.childNodes[finalEnd].matches?.('span.mc-tok')))finalEnd++;
            nodeIdx = finalEnd;
          } else nodeIdx=groupEnd;
          nextIdx++;
          continue;
        }
        // Markdown 回溯修正：只摊平当前逻辑组，再执行常规文本 morph。
        if (group.some(part => part.matches?.('span.mc-tok')) && !selectionProtects(node)) {
          for (const span of group.filter(part => part.matches?.('span.mc-tok'))) unwrapStreamTokenSpan(span);
          mergeStreamText(node);
          nodeIdx = Math.min(nodeIdx, node.childNodes.length - 1);
        }
      } else if (applyStreamToken && node.childNodes[nodeIdx]?.matches?.('span.mc-tok')) {
        // 跨帧闭合为 strong / a 等元素前先摊平连续文本组，避免跳入 span 子节点。
        if (!selectionProtects(node)) {
          let groupEnd = nodeIdx;
          while (groupEnd < node.childNodes.length && (node.childNodes[groupEnd].nodeType === Node.TEXT_NODE || node.childNodes[groupEnd].matches?.('span.mc-tok'))) {
            const part = node.childNodes[groupEnd];
            if (part.matches?.('span.mc-tok')) unwrapStreamTokenSpan(part);
            groupEnd++;
          }
          mergeStreamText(node);
        }
      }
      if (node.childNodes[nodeIdx]) morph(node.childNodes[nodeIdx], nextChild, passStream ? {streamToken: true,streamTokenTarget:opts.streamTokenTarget,streamTokenRoot:opts.streamTokenRoot} : {});
      else node.append(nextChild);
      nodeIdx++;
      nextIdx++;
    }
    // 必须按全部子节点计数，合法 span.mc-tok 不能被元素计数漏删。
    while (node.childNodes.length > nodeIdx) { if (selectionProtects(node.lastChild)) break; node.lastChild.remove(); }
    if(traceFollow)node.scrollTop=node.scrollHeight;
  }
  // 构造流式阶段轻量拓扑指纹，将 thinking / tool_events 文本变化拆出走局部槽位增量更新，不再每 100ms 击穿整卡重渲。
  function streamCardMeta(msg, parsed, last, index) {
    const tools = msg.tool_events || [];
    const { plan, events } = splitTraceTools(tools);
    const tailEvent = events.at(-1)?.tool;
    const planSig = plan.length ? plan.map(item => `${item.status}:${item.label}`).join('|') : '0';
    const toolSig = events.length ? `${events.length}:${events.some(({tool})=>tool.status==='running')?1:0}:${tailEvent?.status || ''}:${String(tailEvent?.output || '').length}:${String(tailEvent?.detail || '').length}` : '0';
    const sm = ensureStageMetrics(msg), traceStreamSig = thinkingTraceSignature(sm);
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm?.lock_queue;
    // 等锁展示只关心阈值是否达到，原始毫秒心跳不得反复改变正文快速签名。
    const lockQueueSig = rawLockQ ? `${Boolean(rawLockQ.waiting)}:${Boolean(rawLockQ.concurrent)}:${rawLockQ.holders || ''}:${rawLockQ.overlaps || ''}:${Boolean(Number(rawLockQ.waited_ms || 0)>=500)}:${Boolean(rawLockQ.bypassed)}` : '';
    const displayMode = getThinkingDisplayMode(), livePhase = liveThinkingPhase(msg, sm, parsed.content, tools);
    // 首字前分发状态独立入签名，确保连接提示能立即切为等待模型首字。
    const promptDispatched = Boolean(msg._promptDispatched || sm?.prompt_dispatched);
    const awaitingInput=isMessageAwaitingInput(msg,index);
    const questionRunning=tools.some(item=>{const tool=item.tool||item;return tool.status==='running'&&isQuestionToolEvent(tool);});
    const promoted=promotedAwaitingBriefItem(msg,sm,parsed,index);
    const promotedSig=promoted?`${promoted.id||''}:${String(promoted.text||'').length}:${String(promoted.text||'').slice(-24)}`:'-';
    const thinkSig = `${parsed.thinking.length}:${parsed.thinking.slice(-24)}:${traceStreamSig}:${thinkingDurationMs(msg, sm)}:${promptDispatched}:${lockQueueSig}:${awaitingInput}:${questionRunning}:${promotedSig}`;
    const runSig = (msg.subagent_runs || []).map(run => {
      const status=visualRunStatus(run);
      // 纯计时秒数交给头部普通刷新，留在快速签名里会每秒击穿正文柔焦。
      const elapsed=null;
      const statusDetail=status==='error'?(run.error_text||''):queuedRunHint(run,status);
      // 账户解析结果与落库字段一并入签名，自动切号或账户回填时触发卡片头部增量刷新。
      const acct=subagentAccountInfo(run);
      return [run.id, run.model, status, run.tool_count, run.child_count, run.round_index, run.task_kind, statusDetail, elapsed, run.activity_kind || '', run.activity_text || '',
        acct?.id || '', acct?.label || '', run.stage_metrics?.account_id || '', run.stage_metrics?.account_label || '',
        run.stage_metrics?.effort_adjustment?.requested || '', run.stage_metrics?.effort_adjustment?.effective || '',
        Boolean(run?.stage_metrics?.replan?.needed || run?.stage_metrics?.checkpoint?.stopped)];
    });
        const instSig = (msg.instructions || []).map(i => `${i.id}:${i.status}:${(i.attachments||[]).length}`).join(',');
    const steerCount=thinkingTraceItems(sm).filter(item=>item.kind==='steer').length;
    const segTopo = buildTurnSegments(msg, sm, parsed).map(s => s.type === 'worklog' ? `w${s.segIndex}${s.closedBySteer || s.closedBySubagent ? 'c' : 'o'}` : s.type === 'subagent' ? `sa:${s.runs.map(r => r.id).join('&')}:${subagentBatchNeedsOpen(s.runs) ? 'o' : 'c'}` : `st:${s.inst?.id || ''}`).join('|');
    const effAdj = msg.stage_metrics?.effort_adjustment ?? sm?.effort_adjustment;
    const effAdjSig = effAdj ? `${effAdj.requested || ''}>${effAdj.effective || ''}` : '';
    const baseMeta = [
      msg.id, msg.engine, msg.model, msg.exit_id, msg.exit_ip, msg.handoff_from, msg.error_text, segTopo,
      Boolean(parsed.thinking), events.length > 0, runSig, instSig, steerCount,
      (msg.stage_metrics?.account_switches || []).map(s => `${s.from_account || ''}>${s.to_account || ''}`).join(','),
      effAdjSig,
      Boolean(parsed.content), Boolean(parsed.content.trim()),
      livePhase, displayMode, promptDispatched, lockQueueSig,
      state.permissionMode, last, index, state.activePcSessionId, state.activeThreadId
    ];
    // 完整签名覆盖阶段、轨迹与耗时；快速路径仅排除可由局部槽位接手的轨迹/耗时变化。
    const effectiveBody = effectiveStreamBody(msg, sm, parsed.content, index);
    const liveBarSig = liveStatusSignature(computeLiveStatusModel(msg, sm, parsed, effectiveBody, index));
    const meta = JSON.stringify([...baseMeta, planSig, traceStreamSig, thinkingDurationMs(msg, sm)]);
    const fastMeta = JSON.stringify(baseMeta);
    return { meta, fastMeta, planSig, thinkSig, toolSig, liveBarSig, tools, events, livePhase, displayMode, traceStreamSig };
  }
  // 文档级只注册一次委托，兼容聊天容器延迟创建或后续替换。
  if(typeof document !== 'undefined')document.addEventListener?.('click', async event => {
    const button=event.target?.closest?.('#chatStream [data-bypass-lock], [data-bypass-lock]');
    if(!button || button.disabled)return;
    const tid=button.dataset.bypassLock;
    if(!tid)return;
    button.disabled=true;
    try{await apiFetch('/api/threads/' + encodeURIComponent(tid) + '/bypass-lock', { method: 'POST' });}
    catch(err){button.disabled=false;showToast(err.message);}
  });
  function updateStreamingThinkingSlot(node, msg, parsed, index) {
    const det = [...(node?.querySelectorAll?.('details.trace-item.is-thinking.codex-worklog')||[])].at(-1);
    if (!det) return;
    const sm = ensureStageMetrics(msg), scope = `${state.activePcSessionId || state.activeThreadId}_${msg.id}`;
    const trans = state.thinkTranslations.get(thinkTranslationKey(msg));
    const details = (id, cls, sumText, inside, auto = false) => {
      const key = `${scope}:${id}`, expanded = state.traceOpenOverrides.get(key) ?? auto;
      const content = typeof inside === 'function' ? (expanded ? inside() : '') : inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(key)}" ${expanded ? 'open' : ''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${sumText}</summary>${content}</details>`;
    };
    const segments=buildTurnSegments(msg,sm,parsed).filter(seg=>seg.type==='worklog');
    const seg=segments.at(-1)||{items:segmentTraceItems(sm),segIndex:0,final:true,closedBySteer:false,closedBySubagent:false};
    const traceKey = det.dataset?.traceKey || worklogTraceScope(msg, seg.segIndex);
    // 流式局部更新与整卡渲染使用同一套封口折叠和显式覆盖规则。
    const segAutoOpen = (seg.closedBySteer || seg.closedBySubagent) ? getThinkingDisplayMode() === "expanded" : thinkingOpenForMode(msg, sm, parsed.content);
    const open = state.traceOpenOverrides.get(traceKey) ?? segAutoOpen;
    const autoFolding = det.open === true && !open && state.traceOpenOverrides.get(traceKey) === undefined;
    // 收起、自动收拢或终态都立即摊平，保证思考区不遗留柔焦片。
    if(msg.status!=='streaming'||!det.open||autoFolding)flattenStreamTokens(det);
    const canFoldSmoothly = autoFolding && det.querySelector?.('.worklog-panel') && typeof setTimeout === 'function' &&
      !motionReduced() && !document.hidden && typeof window !== 'undefined';
    if (canFoldSmoothly) startThinkingAutoFold(det, msg, sm, parsed, seg, traceKey);
    else {
      cancelThinkingAutoFold(det);
      const next = document.createElement('template');
      next.innerHTML = `<details class="trace-item is-thinking is-worklog codex-worklog${seg.items?.length?' has-trace-stream':''}${open&&state.traceOpenOverrides.get(traceKey)===true?' is-user-opened':''}" data-trace-key="${escapeHtml(traceKey)}" ${open ? 'open' : ''}><summary><span class="worklog-sum-label">${thinkingSummary(msg, sm, parsed, {...seg,msgIndex:index})}</span><span class="trace-caret" aria-hidden="true">›</span></summary>${open ? renderThinkingWorklog(msg, sm, parsed, details, trans, seg, index) : ""}</details>`;
      // 只更新最后一段思考槽位，并仅让最后一条活跃文字段增量吐字。
      const target='.worklog-body > .worklog-think-prose, .worklog-step:last-child > .worklog-think-prose, .worklog-step:last-child > .worklog-commentary-text';
      morph(det,next.content.firstElementChild,{streamToken:msg.status==='streaming'&&det.open&&open&&!autoFolding,streamTokenTarget:target,streamTokenRoot:det});
    }
    const compact = det.nextElementSibling?.matches?.('.worklog-compact-feed')?det.nextElementSibling:null;
    if (compact) {
      const feed = document.createElement('template');
      feed.innerHTML = renderThinkingCompactFeed(msg, sm, details, seg, index);
      if (feed.content.firstElementChild) morph(compact, feed.content.firstElementChild);
      else compact.remove();
    }
  }
  function updateStreamingStepsSlot(node, msg, plan, scope) {
    const prose = node?.querySelector?.('[data-prose-idx]');
    const existing = node?.querySelector?.('details.codex-steps-worklog');
    if (!plan?.length) {
      if (existing && !selectionProtects(existing)) existing.remove();
      return;
    }
    const template = document.createElement('template');
    template.innerHTML = renderStepsWorklog(msg, plan, scope);
    const next = template.content.firstElementChild;
    if (!next) return;
    if (existing) morph(existing, next);
    else if (prose?.before) prose.before(next);
    else node?.append?.(next);
    // 完成项反馈只走节点去重标记，不依赖原生 toggle 或全局完成态观察器。
    markStreamingMotion(node?.querySelector?.('details.codex-steps-worklog') || node);
  }
  function updateStreamingToolsSlot(node, msg, tools, events, index) {
    const det = node?.querySelector?.('details.trace-item.timeline');
    // Codex 轨迹已内联工具时，工具增量交给思考槽位中的 worklog 原地更新。
    if (!det) {
      if (node?.querySelector?.('details.trace-item.is-thinking.is-worklog')) updateStreamingThinkingSlot(node, msg, extractInlineThink(msg.content, msg.thinking), index);
      return;
    }
    const summary = det.querySelector(':scope > summary');
    if (summary) {
      const running = events.some(({ tool }) => tool.status === 'running');
      const nextSumHtml = `<span class="trace-caret" aria-hidden="true">▸</span>已调用 ${events.length} 步工具${running ? ' · 执行中' : ''}`;
      if (summary._sumHtml !== nextSumHtml) { summary.innerHTML = nextSumHtml; summary._sumHtml = nextSumHtml; }
    }
    if (!det.open) return;
    const key = escapeHtml(msg.id);
    const scope = `${state.activePcSessionId || state.activeThreadId}_${key}`;
    const details = (id, cls, sumText, inside, auto = false) => {
      const traceKey = `${scope}:${id}`, open = state.traceOpenOverrides.get(traceKey) ?? auto;
      const content = typeof inside === 'function' ? (open ? inside() : '') : inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(traceKey)}" ${open ? 'open' : ''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${sumText}</summary>${content}</details>`;
    };
    const roots = msg.subagent_runs?.filter(run => !run.parent_run_id);
    const ids = toolRunIds(tools, roots);
    const tpl = document.createElement('template');
    tpl.innerHTML = events.map(event => renderToolStep(event, details, ids[event.index], {msg,scope,roots,runs:msg.subagent_runs})).join('');
    const nextSteps = [...tpl.content.childNodes];
    // 跳过 det.childNodes[0]（即 summary），原地增量 morph 工具步骤节点
    for (let i = 0; i < nextSteps.length; i++) {
      const existing = det.childNodes[i + 1];
      if (existing) morph(existing, nextSteps[i]);
      else det.append(nextSteps[i]);
    }
    while (det.childNodes.length > nextSteps.length + 1) {
      if (selectionProtects(det.lastChild)) break;
      det.lastChild.remove();
    }
  }
  function updateStreamingHeadTelemetry(node, msg) {
    const tel = node?.querySelector?.('.asst-head .asst-telemetry');
    if (!tel) return;
    const sm = ensureStageMetrics(msg);
    const hasUsage = Boolean(msg.content || msg.thinking || msg.tool_events?.length || sm.total_tokens || sm.cost_usd);
    const info = [fmtMsgTime(msg.created_at), msg.model, state.exits.find(exit => exit.id === msg.exit_id)?.short_name, hasUsage ? `${fmtTokens(sm.total_tokens)} tok` : '', hasUsage && sm.cost_known ? '≈ ' + fmtUsd(sm.cost_usd) : ''].filter(Boolean).map(escapeHtml);
    const elapsed = fmtDuration(msg.created_at ? Date.now() - msg.created_at * 1000 : msg.duration_ms);
    info.push(`<span class="live-timer" data-msg-live-elapsed="${positive(msg.created_at) || ''}">${elapsed}</span>`);
    const nextHtml = info.join(' · ');
    if (tel._telHtml !== nextHtml) { tel.innerHTML = nextHtml; tel._telHtml = nextHtml; }
  }
  function updateCard(msg,index,targetParent=null) {
    const displayMode=getThinkingDisplayMode();
    const prev=cards.get(msg.id), sig=msg;
    if(msg.status!=='streaming')cancelTurn(msg);
    if (prev?.cardMode===state.permissionMode && prev.thinkingDisplay===displayMode && prev.last===(index===state.messages.length-1) && prev?.sig===sig && prev.status===msg.status && prev.index===index && msg.status!=='streaming' && !String(msg.id).startsWith('tmp')) return;
    const last=index===state.messages.length-1;
    let parts,meta,fastMeta,planSig='',body,thinkSig='',toolSig='',liveBarSig='';
    if(msg.role==='assistant' && msg.status==='streaming'){
      // 遥测每帧更新，先失效阶段缓存再计算摘要与轨迹签名。
      stageCache.delete(msg);
      const parsed=extractInlineThink(msg.content,msg.thinking);
      body=effectiveStreamBody(msg,ensureStageMetrics(msg),parsed.content,index);
      const snap=streamCardMeta(msg,parsed,last,index);
      meta=snap.meta; fastMeta=snap.fastMeta; planSig=snap.planSig; thinkSig=snap.thinkSig; toolSig=snap.toolSig; liveBarSig=snap.liveBarSig;
      const plan = splitTraceTools(snap.tools).plan, hasSteps = Boolean(plan.length);
      const fast=prev?.sig && prev.fastMeta===snap.fastMeta && body.length>=prev.body.length && body.startsWith(prev.body) && !selectionProtects(prev.node);
      parts=streamParts(body,msg.id,fast?prev.parts:null);
      if(fast){
        const bodyGrew = body.length > prev.body.length;
        if (bodyGrew) {
          const prose=prev.node.querySelector('[data-prose-idx]'), fresh=document.createElement('template');
          fresh.innerHTML=parts.added;
          const promoted = fresh.content.childNodes.length;
          const tail=document.createElement('template');tail.innerHTML=parts.tail;fresh.content.append(tail.content);
          const nextStable = prev.stableNodes + promoted;
          let offset=prev.stableNodes;
          for(const child of [...fresh.content.childNodes]){
            // 刚晋升为稳定段的旧节点立即回收柔焦片，仅尾部继续逐片播放。
            const isTail = offset >= nextStable;
            const existing = prose.childNodes[offset];
            if (!isTail && existing) flattenStreamTokens(existing);
            if (existing) morph(existing, child, isTail ? { streamToken: true } : {});
            else prose.append(child);
            offset++;
          }
          while(prose.childNodes.length>offset){if(selectionProtects(prose.lastChild))break;prose.lastChild.remove();}
          Object.assign(prev,{body,parts,stableNodes:prev.stableNodes+promoted});
        }
        const stepsAppeared = hasSteps && !prev.hasSteps;
        if (planSig !== prev.planSig) {
          updateStreamingStepsSlot(prev.node, msg, plan, `${state.activePcSessionId || state.activeThreadId}_${msg.id}`);
          prev.planSig = planSig;
        }
        prev.hasSteps = hasSteps;
        if (thinkSig !== prev.thinkSig || stepsAppeared) {
          updateStreamingThinkingSlot(prev.node, msg, parsed, index);
          markStreamingMotion(prev.node);
          prev.thinkSig = thinkSig;
        }
        if (toolSig !== prev.toolSig) {
          updateStreamingToolsSlot(prev.node, msg, snap.tools, snap.events, index);
          markStreamingMotion(prev.node);
          prev.toolSig = toolSig;
        }
        if (liveBarSig !== prev.liveBarSig) {
          updateStreamingLiveBarSlot(prev.node, msg, parsed, body, index);
          prev.liveBarSig = liveBarSig;
        } else if (bodyGrew) {
          const liveBar = prev.node.querySelector?.('[data-live-status-bar="1"]');
          if (liveBar && positive(msg._lastProgressAt)) liveBar.dataset.liveProgress = String(msg._lastProgressAt);
        }
        if (bodyGrew) markStreamingMotion(prev.node, {body:true});
        updateStreamingHeadTelemetry(prev.node, msg);
        return;
      }
    }
    const template=document.createElement('template');
    const parsedBody=msg.role==='assistant'&&msg.status!=='streaming'?extractInlineThink(msg.content,msg.thinking).content:undefined;
    const nextProseHtml=parsedBody!==undefined?((prev?.node&&prev.renderedBody===parsedBody&&typeof prev.proseHtml==='string')?prev.proseHtml:renderMarkdown(parsedBody,msg.id)):undefined;
    template.innerHTML=renderCard(msg,index,parts?parts.stable+parts.tail:nextProseHtml);
    const next=template.content.firstElementChild, node=prev?.node||next;
    if(parsedBody!==undefined&&next)next._proseBody=parsedBody;
    const nextProse=next?.querySelector?.('[data-prose-idx]');
    if(nextProse)nextProse._proseBody=parsedBody;
    // 流式结束时先回收正文柔焦片；选区未释放则交给 deferredSelection 补渲。
    if (prev?.node && msg.status !== 'streaming') {
      for (const root of prev.node.querySelectorAll?.('[data-prose-idx], details.codex-worklog') || []) flattenStreamTokens(root);
    }
    // 新建卡片且指定了离线父容器时直接挂入片段，避免先进实时 DOM 再抽离引发滚动抖动。
    if(prev) {
      // 整卡替换前保留待自动收起的思考面板，避免 morph 瞬间删空 DOM 引发视口塌陷。
      const pendingFolds = [];
      if (msg.status === 'streaming' && !motionReduced() && !document.hidden) {
        const sm = ensureStageMetrics(msg), parsed = extractInlineThink(msg.content, msg.thinking);
        const segments = buildTurnSegments(msg, sm, parsed).filter(seg => seg.type === 'worklog');
        for (const det of prev.node.querySelectorAll?.('details.codex-worklog[open]') || []) {
          const traceKey = det.dataset.traceKey;
          const nextDet = [...(next?.querySelectorAll?.('details.codex-worklog') || [])].find(item => item.dataset.traceKey === traceKey);
          const seg = segments[Number(/:think(?:_(\d+))?$/.exec(traceKey || '')?.[1] || 0)];
          const shouldClose = state.traceOpenOverrides.get(traceKey) ??
            (seg ? ((seg.closedBySteer || seg.closedBySubagent) ? displayMode === 'expanded' : thinkingOpenForMode(msg, sm, parsed.content)) : true);
          const panel = det.querySelector(':scope > .worklog-panel');
          if (!nextDet || nextDet.open || shouldClose || !panel || !seg) continue;
          nextDet.setAttribute('open', '');
          nextDet.querySelector(':scope > .worklog-panel')?.remove();
          nextDet.append(panel);
          pendingFolds.push({det, msg, sm, parsed, seg, traceKey});
        }
      }
      morph(node,next);
      for (const fold of pendingFolds) {
        const det = [...node.querySelectorAll('details.codex-worklog')].find(item => item.dataset.traceKey === fold.traceKey);
        startThinkingAutoFold(det || fold.det, fold.msg, fold.sm, fold.parsed, fold.seg, fold.traceKey);
      }
    }
    else if (targetParent && typeof targetParent.append === 'function') targetParent.append(node);
    else {const nextCard=cards.get(state.messages[index+1]?.id);if(nextCard)nextCard.node.before(node);else $('chatStream').append(node);}
    if (msg.status === 'streaming') markStreamingMotion(node, {body:true});
    if(parsedBody!==undefined&&!msg.trace_deferred){
      const trans=state.thinkTranslations.get(thinkTranslationKey(msg)),transSig=trans?JSON.stringify(trans):'';
      // 整卡刷新后同步复用签名，先收起再展开也能直接复用已渲染的思考子树。
      for(const det of node?.querySelectorAll?.('details.codex-worklog[open]')||[])if(det.querySelector?.('.worklog-body')){
        det._renderedMsg=msg;det._renderedTransSig=transSig;det._renderedUpgrade=Boolean(msg._traceNeedsFullUpgrade);
      }
    }
    // 仅当前真实选区保护整卡时失效签名；已释放的历史标记不得锁死快速路径。
    const cardProtected = selectionProtects(node);
    cards.set(msg.id,{node,index,cardMode:state.permissionMode,thinkingDisplay:displayMode,last:index===state.messages.length-1,status:msg.status,sig:cardProtected?null:sig,since:prev?.since||performance.now(),renderedBody:parsedBody,proseHtml:nextProseHtml});
    if(parts){template.innerHTML=parts.stable;Object.assign(cards.get(msg.id),{meta,fastMeta,planSig,thinkSig,toolSig,liveBarSig,hasSteps:Boolean(planSig!=='0'),body,parts,stableNodes:template.content.childNodes.length});}
    // 默认展开的历史明细只预取列表末尾三条，避免长对话同时触发大量请求。
    if(shouldReadDeferredTrace(msg,index)){
      msg._traceReadRequested=true;
      void readTrace(msg);
    }
    if(msg.status!=='streaming')enhanceRichContent(node);
  }
  const compactMode=event=>event.mode==='native'?'工具原生压缩':'网页本地摘录';
  const compactTime=event=>new Date(Number(event.created_at)*1000).toLocaleString();
  const compactElapsed=meta=>fmtZhDuration(Math.max(0,Math.floor(Date.now()/1000-meta.started_at))*1000,{integerUnderMin:true});
  function dividerHtml(event){
    const detail=[event.summary,event.reason].filter(Boolean).map(escapeHtml).join('\n\n');
    return `<strong>上下文已压缩</strong> <span class="compact-mode">${compactMode(event)}</span> · ${escapeHtml(agentName(event.engine)||'—')} · ${fmtDuration(event.duration_ms)} · ${compactTime(event)}${detail?`<details><summary>查看压缩说明</summary><div>${detail}</div></details>`:''}`;
  }
  function layoutCompactCards(stream,events,meta,opened){
    const ids=events.length?[...cards.keys()].filter(id=>Number.isFinite(id)).sort((a,b)=>a-b):[];
    let tail=null;
    for(const event of [...events].reverse()){
      let anchor=cards.get(event.after_msg_id)?.node;
      if(event.after_msg_id&&!anchor){
        if(event.after_msg_id<ids[0])continue;
        if(event.after_msg_id<ids.at(-1))anchor=cards.get(ids.findLast(id=>id<event.after_msg_id))?.node;
      }
      const node=document.createElement('section');node.className='compact-divider';node.dataset.compactId=event.id;node.innerHTML=dividerHtml(event);
      if(opened.has(String(event.id))&&node.querySelector('details'))node.querySelector('details').open=true;
      if(anchor)anchor.after(node);else if(event.after_msg_id){if(tail)tail.before(node);else stream.append(node);tail=node;}else stream.prepend(node);
    }
    if(meta){const node=document.createElement('section');node.className='compact-pending';node.innerHTML=`<i class="spin-ring"></i> <strong>正在压缩上下文</strong> · ${escapeHtml(agentName(meta.engine)||'—')} · ${escapeHtml(meta.phase||'正在准备压缩')} · <span data-compact-clock>${compactElapsed(meta)}</span> <button type="button" data-stop-compact>停止压缩</button>`;stream.append(node);}
  }
  function renderStream() {
    scheduleMsgNav(true);
    renderedVersion=null;
    refreshOverview();
    const stream=$('chatStream'),displayMode=getThinkingDisplayMode();
    stream.classList.toggle('is-hide-thinking',displayMode==='hidden');
    stream.dataset.thinkingDisplay=displayMode;
    const events=state.activeThreadId?state.compactEvents:[], meta=state.compactingThreads.get(state.activeThreadId),opened=new Set();
    for(const node of stream.querySelectorAll('.compact-divider,.compact-pending')){if(node.querySelector('details[open]'))opened.add(node.dataset.compactId);node.remove();}
    $('mainStage').classList.toggle('is-empty',!state.messages.length&&!events.length&&!meta);
    syncComposerActions(); renderQueueTray();
    stream.querySelector('.chat-skeleton')?.remove();
    const ids=new Set(state.messages.map(msg=>msg.id));
    for(const [id,card] of cards) if(!ids.has(id)){card.node.remove();cards.delete(id);}
    const list=state.messages;
    if(list.length<=6 || cards.size || events.length || meta){
      const hadCards=cards.size>0;
      list.forEach((m,i)=>updateCard(m,i));
      if(list.some((m,i)=>cards.get(m.id).node!==stream.children[i]))for(const m of list)stream.append(cards.get(m.id).node);
      layoutCompactCards(stream,events,meta,opened);
      // 已有卡片重排会打乱滚动位置，已贴底且不在定位态时立即贴回底部；loadOlder 期间 follow 为 false 不受影响。
      if(hadCards && follow && !scrollPositioning)commitScrollBottomNow();
      return;
    }
    let end=list.length-6;for(let i=end;i<list.length;i++)updateCard(list[i],i);scrollBottom(true);
    const later=fn=>(window.requestIdleCallback?window.requestIdleCallback(fn,{timeout:120}):setTimeout(fn,16));
    const prepend=()=>{
      if(state.messages!==list || end<=0 || cards.size===list.length)return;
      const sc=$('chatScroll'),anchor=stream.firstElementChild,top=anchor?.getBoundingClientRect().top;
      const start=Math.max(0,end-8),frag=document.createDocumentFragment();
      for(let i=start;i<end;i++){updateCard(list[i],i,frag);frag.append(cards.get(list[i].id).node);}
      stream.prepend(frag);
      if(follow)scrollBottom();else if(anchor){sc.scrollTop+=anchor.getBoundingClientRect().top-top;lastTrackedScrollTop=sc.scrollTop;}
      end=start;if(end)later(prepend);else scheduleMsgNav(true);
    };later(prepend);
  }
  const STREAM_RENDER_INTERVAL_MS=50,pendingTurns=new Map();
  function cancelTurn(msg){clearTimeout(pendingTurns.get(msg.id));pendingTurns.delete(msg.id);}
  function scheduleTurn(msg,flush=false) {
    if(msg.status!=='streaming')scheduleMsgNav(true);
    const paint=()=>{pendingTurns.delete(msg.id);const index=state.messages.indexOf(msg);if(index>=0){updateCard(msg,index);scrollBottom();}};
    if(flush || msg.status!=='streaming'){cancelTurn(msg);paint();}
    else if(!pendingTurns.has(msg.id))pendingTurns.set(msg.id,setTimeout(paint,STREAM_RENDER_INTERVAL_MS));
  }
  // 滚动定位状态：切换会话首帧先隐藏消息流，贴底完成后再显影，避免先露顶部再跳到底部的闪现。
  let scrollBottomRaf = 0;
  let scrollPositioning = false;
  let scrollRevealRaf = 0;
  let scrollRevealFallbackTimer = 0;
  let programmaticScrollUntil = 0;
  let lastTrackedScrollTop = 0;
  // 进入定位态：隐藏消息流并取消所有待执行的补帧，等待贴底稳定后再显影。
  function beginScrollPositioning() {
    if (scrollRevealRaf) { cancelAnimationFrame(scrollRevealRaf); scrollRevealRaf = 0; }
    if (scrollRevealFallbackTimer) { clearTimeout(scrollRevealFallbackTimer); scrollRevealFallbackTimer = 0; }
    if (scrollBottomRaf) { cancelAnimationFrame(scrollBottomRaf); scrollBottomRaf = 0; }
    // 无 document 的 VM 沙箱直接返回，避免后续 DOM 查询触发 ReferenceError
    if (typeof document === 'undefined') return;
    scrollPositioning = true; follow = true;
    const btn = $('backBottom'); if (btn) btn.hidden = true;
    const sc = $('chatScroll'); if (sc) sc.classList.add('is-positioning');
  }
  // 退出定位态：显影消息流并清理待执行的显影帧与兜底定时器。
  function clearScrollPositioning() {
    if (scrollRevealRaf) { cancelAnimationFrame(scrollRevealRaf); scrollRevealRaf = 0; }
    if (scrollRevealFallbackTimer) { clearTimeout(scrollRevealFallbackTimer); scrollRevealFallbackTimer = 0; }
    // 无 document 的 VM 沙箱直接返回，避免访问 chatScroll 触发 ReferenceError
    if (typeof document === 'undefined') return;
    scrollPositioning = false;
    const sc = $('chatScroll'); if (sc) sc.classList.remove('is-positioning');
  }
  // 同步贴底一次，返回是否已真正落到最底部，供显影判定异步高度是否稳定。
  function commitScrollBottomNow() {
    // 无 document 的 VM 沙箱直接返回 false，供调用方跳过后续显影判定
    if (typeof document === 'undefined') return false;
    const sc = $('chatScroll'), button = $('backBottom');
    if (!sc) return false;
    programmaticScrollUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 200;
    sc.scrollTop = sc.scrollHeight;
    lastTrackedScrollTop = sc.scrollTop;
    if (button) button.hidden = true;
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 2;
  }
  // 首帧落底：连续两帧确认贴底后显影，rAF 被系统暂停时用短定时器兜底。
  function settleScrollReveal(epoch = navigation) {
    // 无 document 的 VM 沙箱直接返回，避免提交贴底与显影时访问 DOM
    if (typeof document === 'undefined') return;
    commitScrollBottomNow();
    if (!scrollPositioning) return;
    if (scrollRevealRaf) cancelAnimationFrame(scrollRevealRaf);
    if (scrollRevealFallbackTimer) clearTimeout(scrollRevealFallbackTimer);
    let attempts = 0;
    const step = () => {
      scrollRevealRaf = 0;
      if (epoch !== navigation || !scrollPositioning) return;
      attempts++;
      const settled = !follow || commitScrollBottomNow();
      if (settled || attempts >= 2) {
        clearScrollPositioning();
        return;
      }
      scrollRevealRaf = requestAnimationFrame(step);
    };
    scrollRevealRaf = requestAnimationFrame(step);
    // 兜底定时器：防止切后台 rAF 暂停时消息流停留在隐藏态。
    scrollRevealFallbackTimer = setTimeout(() => {
      scrollRevealFallbackTimer = 0;
      if (epoch !== navigation || !scrollPositioning) return;
      if (follow) commitScrollBottomNow();
      clearScrollPositioning();
    }, 120);
  }
  function scrollBottom(force = false) {
    // 无 document 的 VM 沙箱直接返回，避免查询 chatScroll 触发 ReferenceError
    if (typeof document === 'undefined') return;
    const sc = $('chatScroll'), epoch = navigation;
    if (!sc) return;
    if (force) {
      follow = true;
      commitScrollBottomNow();
      if (scrollPositioning) {
        settleScrollReveal(epoch);
        return;
      }
      // 合并强制贴底请求，仅在同一会话且用户未上滑时执行单帧保底。
      if (scrollBottomRaf) cancelAnimationFrame(scrollBottomRaf);
      scrollBottomRaf = requestAnimationFrame(() => {
        scrollBottomRaf = 0;
        if (!follow || epoch !== navigation) return;
        commitScrollBottomNow();
      });
    } else if (follow) {
      commitScrollBottomNow();
    }
  }

  const subagentLabels = {codex:'Codex', claude:'Claude', agy:'AGY', droid:'Droid', kimi:'Kimi', glm:'GLM', workbuddy:'WorkBuddy', muse:'Muse', pi:'Pi', openclaw:'OpenClaw'};
  const modeLabels = {auto:'读写执行', plan:'只读规划', delegate:'主审子做'};
  const modeDescriptions = {
    auto:'当前主模型直接读写工作区并执行命令',
    plan:'仅分析与输出方案，所有写入操作与子代理均锁定只读',
    delegate:'主对话负责方案与只读审查，编码与验证委派给下方执行子代理'
  };

  let modeMenu = null;
  const nativeAccountCatalogs = new Map();
  // 旧 Droid 选择存了 CLI 序号，仅用对应账号已安装目录还原。本次选择与提交均保留稳定模型名。
  function stableDroidModel(engine,account,model){
    if(engine!=='droid')return model;
    const sequence=/^custom:TailAI-Gateway-(\d+)$/.exec(model||'');
    const binding=sequence&&gatewayAccountBinding(engine,account);
    if(!binding)return model;
    const ids=[...new Set([binding.model,...(binding.models||[])].filter(Boolean))];
    return ids[Number(sequence[1])] || model;
  }
  function gatewayAccountCatalog(engine,account){
    const binding=gatewayAccountBinding(engine,account);
    if(!binding)return null;
    const provider=state.customProviders.find(row=>row.id===binding.provider_id);
    const preferred=binding.model || provider?.default_model || provider?.models?.[0] || binding.models?.[0] || '';
    const models=engine==='droid'?binding.models:(provider?.models?.length?provider.models:binding.models);
    const ids=[...new Set([preferred,...(models || [])].filter(Boolean))];
    const cliId=id=>engine==='pi'?'tailai_gateway/'+id:id;
    const effortMap=(state.gatewayModelEfforts?.[engine]?.[account] && typeof state.gatewayModelEfforts[engine][account]==='object')
      ? state.gatewayModelEfforts[engine][account]
      : (binding.model_efforts && typeof binding.model_efforts==='object' ? binding.model_efforts : null);
    return {default_model:preferred?cliId(preferred):'',preset_models:ids.map(id=>({
      id:cliId(id),label:id,tag:id===preferred&&ids.length>1?'默认':'',
      ...(Array.isArray(effortMap?.[id]) ? {efforts:effortMap[id]} : {})
    }))};
  }
  function subagentAccountSpec(engine,account){
    const spec=state.engines.find(row=>row.id===engine) || {id:engine};
    const gateway=gatewayAccountCatalog(engine,account);
    if(gateway)return {...spec,...gateway};
    if(!spec.gateway_binding && !gatewayAccountBinding(engine,engineGroup(engine).active))return spec;
    const native=nativeAccountCatalogs.get(engine);
    if(native)return native;
    const presets=spec.native_preset_models;
    return {...spec,gateway_binding:null,default_model:'',preset_models:Array.isArray(presets)?presets:[]};
  }
  // 按模型反查其所属的自定义网关账号；同名模型按用户当前账号优先，避免默认账号误承接网关模型。
  function gatewayAccountSupportsModel(engine,account,model){
    if(!gatewayAccountBinding(engine,account))return false;
    const id=String(model||'').trim();
    if(!id)return true;
    return Boolean(gatewayAccountCatalog(engine,account)?.preset_models?.some(row=>row.id===id||row.label===id));
  }
  function matchingGatewayAccount(engine,model,preferred=[]){
    const id=String(model||'').trim();
    if(!id)return '';
    const candidates=engineGroup(engine).items.filter(row=>gatewayAccountBinding(engine,row.id)).map(row=>row.id);
    const order=[...new Set([...preferred,...candidates].filter(account=>candidates.includes(account)))];
    return order.find(account=>gatewayAccountSupportsModel(engine,account,id))||'';
  }
  function isForeignGatewayModel(engine,account,model){
    const id=String(model||'').trim();
    if(!id||gatewayAccountSupportsModel(engine,account,id))return false;
    if(/^(?:tailai_gateway\/|custom:TailAI-Gateway-)/.test(id))return true;
    return Boolean(matchingGatewayAccount(engine,id));
  }
  // 异构渠道即使旧数据没有锁表，也要把合法网关账号带给发送链路；纯同渠道引擎始终回空保持自动。
  function implicitGatewaySubagentAccount(engine,model,account=''){
    if(!hasHeterogeneousGatewayAccounts(engine))return '';
    const requested=canonicalCliAccount(engine,String(account||'').trim());
    const matched=matchingGatewayAccount(engine,model,[requested,engineGroup(engine).active]);
    if(matched)return matched;
    return gatewayAccountBinding(engine,requested)?requested:'';
  }
  // 子代理账号选择：'__auto__' 显式回到自动；未传时按锁定态（独立锁优先、异引擎可跟随主锁）；
  // 传入具体账号时视为显式锁定。自动态仍按当前生效账号解析模型目录，保证模型/深度完整可用。
  function subagentSelection(engine, requestedAccount, mainEngine=state.selectedEngine){
    const prefs=state.uiPrefs, saved=prefs.subagent_models?.[engine], isDefault=engine===prefs.default_subagent;
    const group=engineGroup(engine),heterogeneous=hasHeterogeneousGatewayAccounts(engine);
    const storedAccount=canonicalCliAccount(engine,saved?.account || (isDefault&&prefs.default_subagent_account) || '');
    const activeAccount=canonicalCliAccount(engine,group.active || '');
    const exists=value=>Boolean(value)&&group.items.some(item=>item.id===value);
    const fallbackAccount=()=>exists(activeAccount)?activeAccount:(group.items[0]?.id || '');
    const autoMode=requestedAccount==='__auto__';
    let account='', locked=false;
    if(autoMode){
      // 显式恢复自动：账号置空，模型目录继续沿用当前生效账号。
      account='';locked=false;
    }else if(requestedAccount){
      // 显式指定具体账号：校验存在后视为锁定，缺失时回落到当前生效账号。
      account=exists(requestedAccount)?requestedAccount:fallbackAccount();
      locked=Boolean(account);
    }else{
      // 未显式传入：优先独立子代理锁，异引擎时可参考该引擎的主账号锁；同引擎主锁不替子代理上锁。
      const subLock=canonicalCliAccount(engine,String(prefs.subagent_account_locks?.[engine] || '').trim());
      if(exists(subLock)){
        account=subLock;locked=true;
      }else if(engine!==mainEngine && typeof lockedMainAccount==='function'){
        const mainLock=String(lockedMainAccount(engine) || '').trim();
        if(exists(mainLock)){account=mainLock;locked=true;}
      }
      // 旧偏好可能只存了网关模型而丢失账号：按模型反查归属，避免把 tailai_gateway 模型塞给默认原生账号。
      if(!account&&heterogeneous){
        const savedModel=saved?.model||(isDefault&&prefs.default_subagent_model)||'';
        if(exists(storedAccount)&&gatewayAccountBinding(engine,storedAccount)&&
          (!savedModel||gatewayAccountSupportsModel(engine,storedAccount,savedModel)))account=storedAccount;
        else account=matchingGatewayAccount(engine,savedModel,[storedAccount,activeAccount]);
      }
    }
    // 模型目录按目标账号解析；自动态回落到当前生效账号，确保模型列表与深度选项完整。
    const specAccount=autoMode ? (heterogeneous?fallbackAccount():(group.active || '')) : (account || fallbackAccount());
    const spec=subagentAccountSpec(engine,specAccount);
    // 自动态即使账号为空也从当前生效账号延续合法的模型/深度；显式换号时按目标目录重算。
    const keepChoice=autoMode || !requestedAccount || account===(storedAccount || activeAccount);
    const savedModel=keepChoice?stableDroidModel(engine,specAccount,saved?.model || (isDefault&&prefs.default_subagent_model) || ''):'';
    const binding=gatewayAccountBinding(engine,specAccount);
    const match=binding && spec.preset_models?.find(row=>row.id===savedModel || row.label===savedModel);
    let model='',effort='';
    if(binding){
      model=match?.id || spec.default_model || '';
      effort=keepChoice&&match?(saved?.effort || (isDefault&&prefs.default_subagent_effort) || ''):'';
    }else if(heterogeneous&&savedModel&&!spec.preset_models?.some(row=>row.id===savedModel||row.label===savedModel)&&
      isForeignGatewayModel(engine,specAccount,savedModel)){
      // 当前账号目录不兼容的网关模型只作失效数据处理，不能跨账号冒充已选。
      model=spec.default_model||'';effort='';
    }else{
      model=savedModel || spec.default_model || '';
      effort=keepChoice?(saved?.effort || (isDefault&&prefs.default_subagent_effort) || ''):'';
    }
    return {account,locked,spec,model,effort,effectiveAccount:specAccount};
  }
  // AGY 同账号原生编排仅放行配置中的主模型与子模型，跨账号或网关绑定均回退子进程。
  function agyNativeOrchestratorTarget(){
    if(state.permissionMode!=='delegate' || state.uiPrefs?.agy_native_orchestrator===false)return null;
    const fallback={
      engine:'agy', sub_models:['gemini-4-hydrogen'],
      models:{
        'gemini-4-neon':{model:'gemini-pro-orchestrator-neon',short:'Neon',label:'Orchestrator (Neon)'},
        'gemini-4-carbon':{model:'gemini-pro-orchestrator',short:'Carbon',label:'Orchestrator (Carbon)'},
        'gemini-4-argon':{model:'gemini-pro-orchestrator-argon',short:'Argon',label:'Orchestrator (Argon)'}
      }
    };
    const configured=state.nativeOrchestrator;
    const spec=configured && typeof configured==='object' && !Array.isArray(configured)?configured:fallback;
    const engine=String(spec.engine||'agy').trim().toLowerCase();
    const opt=subagentOptions();
    if(state.selectedEngine!==engine || opt.default_subagent!==engine)return null;
    const mainAccount=(state.selectedAccountMode==='fixed'?state.selectedAccount:(typeof engineGroup==='function' ? engineGroup(engine)?.active : '')) || '';
    const subAccount=opt.default_subagent_account || mainAccount;
    if(mainAccount && subAccount && mainAccount!==subAccount)return null;
    if(typeof gatewayAccountBinding==='function' && gatewayAccountBinding(engine,mainAccount))return null;
    const mainModel=state.selectedModel || (typeof getEngineSpec==='function' ? getEngineSpec(engine)?.default_model : '') || '';
    const main=normalizedModelAndDepth(engine,mainModel,'');
    const sub=normalizedModelAndDepth(engine,opt.default_subagent_model,opt.default_subagent_effort);
    const subModels=Array.isArray(spec.sub_models)?spec.sub_models:fallback.sub_models;
    if(!subModels.some(model=>normalizedModelAndDepth(engine,model,'').baseModel===sub.baseModel))return null;
    const models=spec.models && typeof spec.models==='object' && !Array.isArray(spec.models)?spec.models:fallback.models;
    const targets={};
    for(const [name,target] of Object.entries(models)){
      if(!target || typeof target!=='object' || typeof target.model!=='string' || !target.model.trim())continue;
      const resolved={model:target.model,short:String(target.short||target.model),label:String(target.label||target.short||target.model)};
      targets[normalizedModelAndDepth(engine,name,'').baseModel]=resolved;
      targets[normalizedModelAndDepth(engine,target.model,'').baseModel]=resolved;
    }
    return targets[main.baseModel] || null;
  }
  // 当前会话是否启用了独立的子代理覆盖。
  function hasThreadSubagentOverride(){
    return Boolean(typeof getThreadSubagentOverride==='function' && getThreadSubagentOverride());
  }
  // 子代理摘要：引擎/账号 + 模型，胶囊与悬浮提示共用同一口径。
  // 自动态不展示账号名；锁定时以「锁:账号」明确标注，避免两种状态混淆。
  function subagentShortSummary(){
    const opt=subagentOptions();
    return [...subagentDisplay(opt.default_subagent,opt.default_subagent_account,{locked:opt.default_subagent_account_locked}),
      opt.default_subagent_model || '默认模型'].join(' · ');
  }
  // 统一主审与子代理的比较口径：agy 的深度编码在模型名后缀里，需要剥离后再比较。
  function normalizedModelAndDepth(engine,model,effort){
    const id=String(engine||'').toLowerCase(),rawModel=String(model||'');
    const baseModel=(id==='agy' ? rawModel.replace(depthSuffix,'') : rawModel).trim().toLowerCase();
    const suffix=id==='agy' ? rawModel.match(depthSuffix)?.[1]?.toLowerCase() : '';
    const level=String(effort||'').trim().toLowerCase();
    return {engine:id,baseModel,depth:suffix || (level==='default' ? '' : level)};
  }
  // 主审与执行子代理同引擎、同基模型、同有效深度且账号不冲突时判定为同源。
  function isSameReviewerExecutor(){
    const opt=subagentOptions();
    if(!opt.default_subagent || !state.selectedEngine)return false;
    // 主模型缺省时回落到引擎默认模型，避免空字符串被当成“同源”。
    const mainSpec=typeof getEngineSpec==='function' ? getEngineSpec(state.selectedEngine) : null;
    const mainModel=state.selectedModel || mainSpec?.default_model || '';
    const main=normalizedModelAndDepth(state.selectedEngine,mainModel,state.selectedEffort);
    const sub=normalizedModelAndDepth(opt.default_subagent,opt.default_subagent_model,opt.default_subagent_effort);
    // 两侧都没有明确模型时不做同源判定，避免极简空配置误报。
    if(!main.baseModel && !sub.baseModel)return false;
    if(main.engine!==sub.engine || main.baseModel!==sub.baseModel || main.depth!==sub.depth)return false;
    // 局部单测环境可能未加载 engineGroup，缺失时按无账号处理。
    const activeAccount=eng=>(typeof engineGroup==='function' ? engineGroup(eng)?.active : '') || '';
    const mainAccount=state.selectedAccountMode==='fixed'?state.selectedAccount:activeAccount(state.selectedEngine);
    const subAccount=opt.default_subagent_account || activeAccount(opt.default_subagent);
    return !mainAccount || !subAccount || mainAccount===subAccount;
  }
  // 首轮默认升一档：开启返工升档且分组同时具备 high 与更高档时，优先落到 high。
  function recommendedInitialEffort(group){
    if(state.uiPrefs?.subagent_escalate_effort===false)return null;
    const opts=group?.options || [];
    if(!opts.some(opt=>opt.level==='high'))return null;
    if(!opts.some(opt=>['xhigh','max','ultra'].includes(opt.level)))return null;
    return opts.find(opt=>opt.level==='high') || null;
  }
  // ignoreThreadOverride 为 true 时忽略本会话临时覆盖，返回全局默认配置（供「全局默认」页签编辑）。
  function subagentOptions({ignoreThreadOverride=false,thread=state.activeThread}={}) {
    const prefs=state.uiPrefs, legacy=isLegacyProvider(state.defaultSubagent);
    const target=legacy&&legacyCliTarget(state.defaultSubagent);
    const id=legacy ? target?.engine || restoreCliChoice(state.defaultSubagent).engine : state.defaultSubagent;
    const mainEngine=thread && thread.id!==state.activeThreadId ? thread.preferred_engine : state.selectedEngine;
    const selection=subagentSelection(id,target?.account,mainEngine);
    const {model,effort}=selection;
    // 读取「全局默认」锁定态：只有独立子代理锁，或异引擎沿用主账号锁时，才算明确锁定。
    // 同引擎仅主模型锁定时子代理仍按自动模式处理，避免两套锁互相绑死。
    const lockInfo=typeof lockedSubagentAccount==='function'
      ? lockedSubagentAccount(id,{ignoreThreadOverride:true})
      : {account:String(state.uiPrefs?.subagent_account_locks?.[id] || '').trim(),source:String(state.uiPrefs?.subagent_account_locks?.[id] || '').trim()?'subagent':''};
    const accountLocked=Boolean(lockInfo?.account)&&(lockInfo.source==='subagent' || (lockInfo.source==='engine' && id!==mainEngine));
    // 旧版 provider 自带账号时沿用其显式选择；异构网关账号即使没有锁表也必须随发送选项保留。
    const implicitAccount=implicitGatewaySubagentAccount(id,selection.model,selection.effectiveAccount);
    const account=accountLocked ? lockInfo.account : (target?.account ? selection.account : implicitAccount);
    const options={subagent_escalate_effort:prefs.subagent_escalate_effort,
      // 该开关同时供执行链路读取，缺省视为开启。
      agy_native_orchestrator:prefs.agy_native_orchestrator!==false,
      default_subagent:id,default_subagent_model:model,default_subagent_effort:effort,default_subagent_account:account,
      default_subagent_account_locked:accountLocked || Boolean(target?.account),
      delegate_max_parallel:delegateMaxParallel(prefs.delegate_max_parallel),subagent_lock_wait_sec:subagentLockWait(prefs.subagent_lock_wait_sec),
      subagent_step_timeout:runtimePref('subagent_step_timeout'),subagent_verify_rounds:runtimePref('subagent_verify_rounds'),
      delegate_review_rounds:runtimePref('delegate_review_rounds'),default_subagent_timeout:runtimePref('default_subagent_timeout'),
      // 高门槛顾问位：随发送选项整包透传，后端 _sanitize_ui_prefs 按同名键接线。
      // 顾问位缺省关闭、引擎缺省随推荐（空串）。
      advisor_enabled:prefs.advisor_enabled===true,
      advisor_harness:String(prefs.advisor_harness||''),advisor_gate_limit:advisorGateLimit(prefs.advisor_gate_limit)};
    // 本会话覆盖优先于全局默认，且只影响选项计算，不回写 state.uiPrefs。
    const ov=!ignoreThreadOverride && typeof getThreadSubagentOverride==='function'?getThreadSubagentOverride(thread?.id || activeThreadOverrideKey(), thread):null;
    if(ov?.harness){
      // 本会话显式锁定且账号非空时保留账号；否则按显式自动处理，清空账号并同步锁定标记。
      const threadLocked=Boolean(ov.account_locked && ov.account);
      Object.assign(options,{default_subagent:ov.harness,default_subagent_model:ov.model,
        default_subagent_effort:ov.effort,default_subagent_account:threadLocked?ov.account:'',
        default_subagent_account_locked:threadLocked});
    }
    const tid=thread?.id || activeThreadOverrideKey();
    if(!ignoreThreadOverride && Object.hasOwn(state.threadSubagentOverrides || {},tid)){
      options.subagent_override=ov;
    }
    return options;
  }
  function agentName(id){
    return id==='codex'?'Codex':subagentLabels[id] || state.engines.find(item=>item.id===id)?.name ||
      harnessRows?.find(item=>item.id===id)?.name || (isLegacyProvider(id)?legacyProviderName(id):id);
  }
  // 子代理展示名：显式锁定时在账号名前标注「锁:」，与自动跟随账号区分。
  function subagentDisplay(id,account,opts={}){
    const name=account?accountName(id,account):'';
    if(!name)return [agentName(id)];
    return [agentName(id),opts.locked?'锁:'+name:name];
  }
  function displayedDepth(id,model,effort){return depthName(effort || (id==='agy' && model?.match(depthSuffix)?.[1]));}
  function runtimeInteger(value,fallback){
    if(typeof value==='string' && /^-?\d+$/.test(value.trim()))value=Number(value);
    return Number.isInteger(value)?value:fallback;
  }
  function delegateMaxParallel(value){
    const n=runtimeInteger(value,4);
    return n<=1?1:n===2?2:4;
  }
  function subagentLockWait(value){return Math.max(30,Math.min(300,runtimeInteger(value,180)));}
  // 高门槛顾问位 5 小时自动关口上限：缺省 3 次，非整数或越界一律收敛回 1~10。
  function advisorGateLimit(value){return Math.max(1,Math.min(10,runtimeInteger(value,3)));}
  function syncModeChip() {
    const mode=state.permissionMode, chip=$('modeChipBtn');
    const {default_subagent:id,default_subagent_account:account,default_subagent_account_locked:accountLocked,
      default_subagent_model:model,default_subagent_effort:effort,
      subagent_step_timeout:stepTimeout,subagent_verify_rounds:verifyRounds,
      default_subagent_timeout:timeout,delegate_review_rounds:rounds,subagent_lock_wait_sec:lockWait,delegate_max_parallel:parallel}=subagentOptions();
    const depth=displayedDepth(id,model,effort);
    // 仅锁定时展示账号名（带「锁:」前缀），自动态保持引擎 · 模型 · 深度的清爽摘要。
    const parts=[...subagentDisplay(id,account,{locked:accountLocked}),model||'默认模型',depth||'默认'];
    const threadScope=typeof hasThreadSubagentOverride==='function'&&hasThreadSubagentOverride();
    chip?.classList.toggle('is-plan-mode',mode==='plan');chip?.classList.toggle('is-delegate-mode',mode==='delegate');
    $('modelModeCombo')?.classList.toggle('is-plan-mode',mode==='plan');
    $('modelModeCombo')?.classList.toggle('is-delegate-mode',mode==='delegate');
    const nativeOrch=mode==='delegate'&&typeof agyNativeOrchestratorTarget==='function'?agyNativeOrchestratorTarget():null;
    // 命中原生直通时突出主模型；未命中时完整保留原有子代理摘要与作用域文案。
    const modeChipText=$('modeChipText');
    if(modeChipText)modeChipText.textContent=mode==='delegate'
      ? (nativeOrch?'AGY 原生编排 · '+nativeOrch.short+(threadScope?' · 本会话':''):parts.join(' · ')+(threadScope?' · 本会话':''))
      : mode==='plan'?'只读规划':'读写执行';
    // 局部单测环境可能未加载 engineGroup；主审未选引擎时不输出主审前缀。
    const activeAccount=eng=>(typeof engineGroup==='function' ? engineGroup(eng)?.active : '') || '';
    const reviewerAccount=state.selectedAccountMode==='fixed'?state.selectedAccount:activeAccount(state.selectedEngine);
    const reviewer=state.selectedEngine?[...subagentDisplay(state.selectedEngine,reviewerAccount),state.selectedModel||'默认模型'].join(' · '):'';
    const reviewerPrefix=reviewer?`主审 ${reviewer} · `:'';
    const labels=typeof modeLabels==='undefined'?{auto:'读写执行',plan:'只读规划',delegate:'主审子做'}:modeLabels;
    const descs=typeof modeDescriptions==='undefined'?{auto:'当前主模型直接读写工作区并执行命令',plan:'仅分析与输出方案，所有写入操作与子代理均锁定只读'}:modeDescriptions;
    if(chip)chip.title=mode==='delegate'
      ? `${reviewerPrefix}${labels[mode]} · ${parts.join(' · ')} · 单步 ${stepTimeout} 秒 · 上限 ${timeout} 秒 · 验收复审 ${verifyRounds} 轮 · 打回上限 ${rounds} 轮 · 等锁 ${lockWait} 秒 · ${parallel===1?'串行':'并行 '+parallel+' 路'}${nativeOrch?' · AGY 原生 '+nativeOrch.label+' · 同上下文热切':''}`
      : `${labels[mode]} · ${descs[mode]||''}`;
  }
  function setPermissionMode(mode,silent=false){
    if(typeof modeLabels==='undefined'||!Object.hasOwn(modeLabels,mode))return;
    state.permissionMode=mode;rememberModelChoice();syncControlsUI();renderStream();
    if(!silent)showToast(`已选择${modeLabels[mode]}${mode==='delegate'?' · '+agentName(subagentOptions().default_subagent):''}`);
  }
  function replaceEngines(engines){
    for(const spec of engines.filter(isNativeCli)){
      if(!spec.gateway_binding && !gatewayAccountBinding(spec.id,engineGroup(spec.id).active))nativeAccountCatalogs.set(spec.id,spec);
    }
    state.engines=engines;harnessRequest=null;harnessRows=null;mentionKey='';mentionVersion++;
    if(modeMenu){modeMenu.rows=null;renderModePopover();loadModeHarnesses(modeMenu);}
  }
  function loadModeHarnesses(menu){
    const request=requestHarnesses();
    request.then(rows=>{if(modeMenu===menu && request===harnessRequest && rows.length){menu.rows=rows;renderModePopover();}});
  }
  function requestHarnesses(){
    if(!harnessRequest){
      const request=apiFetch('/api/subagents/harnesses',{silent:true}).then(data=>{
        const rows=data.harnesses||[];if(request===harnessRequest)harnessRows=rows;return rows;
      }).catch(()=>{if(request===harnessRequest)harnessRequest=null;return [];});
      harnessRequest=request;
    }
    return harnessRequest;
  }
  function blurPopoverChip(){
    const active=document.activeElement;
    if(active?.matches?.('#contextChipBtn, #speedChip, #modeChipBtn'))active.blur();
  }
  function closeModePopover(focus=false){
    // 兼容旧调用：子代理页签就是统一浮层，不再操作隐藏占位。
    if(modelMenu?.tab==='subagent'){closeModelMenu(focus);return;}
    modeMenu=null;const placeholder=$('modePopover');if(placeholder)placeholder.hidden=true;
  }
  function positionModePopover(){
    if(modelMenu?.tab==='subagent')positionModelMenu();
  }
  // 全局作用域显式切换子代理账号时，同步把该账号设为对应引擎的全局默认账号，
  // 避免「子代理已用小号、用量页仍显示旧全局账号」的割裂。
  function syncGlobalAccountForSubagent(engine,account,opts={}){
    // 同引擎共用账号（主审/子代理同号）、未选引擎或仅本会话作用域一律不切全局账号。
    if(!engine || !account || modeMenu?.scope==='thread')return;
    if(!state.selectedEngine || engine===state.selectedEngine)return;
    // 沙盒或局部单测环境可能未加载账号相关工具函数，缺失时不做任何同步。
    if(typeof engineGroup!=='function' || typeof accountUrl!=='function' || typeof apiFetch!=='function')return;
    const grp=engineGroup(engine);
    if(!grp || !Array.isArray(grp.items))return;
    if(!grp.items.some(row=>row.id===account) || grp.active===account)return;
    // 显式锁定时携带 lock 意图，交由后端同步维护主子账号锁；未指定时不传该字段。
    const body={account, main_engine: state.selectedEngine || "", sync_subagent: false};
    if(typeof opts?.lock==='boolean')body.lock=opts.lock;
    apiFetch(accountUrl(engine)+'/switch',{method:'POST',silent:true,body:JSON.stringify(body)}).then(res=>{
      // 仅在返回结构可识别时回填账号组；网络失败或桩返回其他结构时静默兜底，不影响子代理偏好保存。
      const next=Array.isArray(res?.group?.items)?res.group:(Array.isArray(res?.items)?res:null);
      if(!next)return;
      // 账号回填函数缺失时跳过更新，但仍执行后续安全重绘。
      if(typeof accountChanged==='function')return Promise.resolve(accountChanged(engine,next,{preserveModel:true})).then(()=>{
        // 同步完成后刷新用量页，「子代理在用」标签即时跟随新账号。
        if(typeof usageVisible==='function' && usageVisible() && typeof redrawUsageView==='function')redrawUsageView();
      });
      if(typeof usageVisible==='function' && usageVisible() && typeof redrawUsageView==='function')redrawUsageView();
    }).catch(()=>{});
  }
  // 全局切号后反向同步子代理账号：把仍指向旧账号的子代理偏好改绑到新账号，
  // 已显式锁定的子代理配置保持用户意图，避免覆盖用户自己的选择。
  function syncSubagentAccountForGlobalSwitch(engine,account,previousAccount="",opts={}){
    if(!engine || !state?.uiPrefs)return false;
    const target=String(account||"").trim(), prev=String(previousAccount||"").trim();
    const removed=String(opts?.removedAccount||"").trim(), mainEng=String(state.selectedEngine||"").trim();
    // 切到空账号只在本次确实删除了某个账号时才有同步意义。
    if(!target && !removed)return false;
    const prefs=state.uiPrefs, saved=prefs.subagent_models?.[engine], patch={};
    const subLock=String(prefs.subagent_account_locks?.[engine] || "").trim();
    // 被删除账号正是该引擎的独立子代理锁时先清锁，避免锁指向已不存在的账号。
    const removedLock=Boolean(removed)&&subLock===removed;
    if(removedLock)patch.subagent_account_locks={[engine]:""};
    // 清锁后该引擎回到自动模式，其余情形仍以独立子代理锁为准。
    const independentLock=Boolean(subLock)&&!removedLock;
    // 同引擎分号且存在独立子代理锁：这是用户显式选择，除删号清锁外绝不覆盖账号绑定。
    if(!independentLock){
      // 自动模式：不写 default_subagent_account，也不给该引擎上锁；只同步模型条目的账号引用，
      // 保持模型/深度在后续显式选号时仍可延续。
      if(saved && typeof saved==='object' && String(saved.account||"").trim()!==target){
        patch.subagent_models={[engine]:{...saved,account:target}};
      }
    }else if(engine!==mainEng){
      // 异引擎存在独立子代理锁且目标变更：锁表与账号绑定一并跟随新账号。
      if(target!==subLock)patch.subagent_account_locks={[engine]:target};
      // 该引擎正是当前生效的默认子代理时，同步顶层账号并保留/重算模型与深度。
      if((state.defaultSubagent || prefs.default_subagent)===engine){
        patch.default_subagent_account=target;
        // 目标账号绑定了不兼容网关时按该账号的可用预设重算模型/深度，否则沿用原选择。
        const choice=gatewayAccountBinding(engine,target) ? subagentSelection(engine,target) : null;
        const model=choice ? choice.model : (saved?.model || prefs.default_subagent_model || "");
        const effort=choice ? choice.effort : (saved?.effort || prefs.default_subagent_effort || "");
        patch.subagent_models={[engine]:{model,effort,account:target}};
      }else if(saved && typeof saved==='object'){
        patch.subagent_models={[engine]:{...saved,account:target}};
      }
    }
    if(!Object.keys(patch).length)return false;
    saveUiPrefs(patch);
    try { if(typeof syncModeChip==='function') syncModeChip(); } catch (_) {}
    try { if(typeof renderModePopover==='function') renderModePopover(); } catch (_) {}
    try { if(typeof usageVisible==='function' && usageVisible() && typeof redrawUsageView==='function') redrawUsageView(); } catch (_) {}
    return true;
  }
  // 提交子代理选择：locked 为 true/false 时显式锁定/解锁，缺省时仅切引擎/模型/深度并保留现有锁态。
  function commitSubagent(id,model,effort,account=subagentOptions().default_subagent_account,opts={}){
    // 已保存会话写入云端覆盖，草稿在首次发送时一同保存。
    if(modeMenu?.scope==='thread' && typeof setThreadSubagentOverride==='function'){
      let nextAccount='',nextLocked=false;
      if(opts?.locked===true){
        // 显式锁定：账号非空才算真正锁定。
        nextAccount=String(account||'');nextLocked=Boolean(nextAccount);
      }else if(opts?.locked===false){
        // 显式解锁：回到自动，账号一并清空。
        nextAccount='';nextLocked=false;
      }else{
        // 未指定锁定态：沿用当前本会话/有效锁定态，绝不把自动误写成锁定或反向清锁。
        const lockInfo=typeof lockedSubagentAccount==='function'
          ? lockedSubagentAccount(id,{ignoreThreadOverride:false})
          : {account:'',source:''};
        nextLocked=Boolean(lockInfo?.account)&&(lockInfo.source==='thread'||lockInfo.source==='subagent'||
          (lockInfo.source==='engine'&&id!==state.selectedEngine));
        nextAccount=nextLocked?lockInfo.account:'';
      }
      setThreadSubagentOverride(activeThreadOverrideKey(),{harness:id,model,effort,account:nextAccount,account_locked:nextLocked});
      syncModeChip();renderModePopover();
      // 本会话覆盖虽不发切号请求，打开中的用量页仍需立即刷新「子代理在用」标识。
      if(typeof usageVisible==='function' && usageVisible() && typeof redrawUsageView==='function')redrawUsageView();
      return;
    }
    state.defaultSubagent=id;
    const patch={default_subagent:id,default_subagent_model:model,default_subagent_effort:effort};
    if(opts?.locked===true){
      // 显式锁定：写入独立子代理锁，并在异引擎时同步该引擎的主审锁与全局活跃账号。
      Object.assign(patch,{default_subagent_account:account,subagent_account_locks:{[id]:account},
        subagent_models:{[id]:{model,effort,account}}});
      if(id!==state.selectedEngine && account)patch.account_locks={[id]:account};
    }else if(opts?.locked===false){
      // 显式解锁：清除独立子代理锁并回空账号；异引擎若存在主审锁也一并解除。
      Object.assign(patch,{default_subagent_account:'',subagent_account_locks:{[id]:''},
        subagent_models:{[id]:{model,effort,account:''}}});
      if(id!==state.selectedEngine && typeof lockedMainAccount==='function' && lockedMainAccount(id))patch.account_locks={[id]:''};
    }else{
      // 未指定锁定态：只保存引擎/模型/深度，完全不动 account_locks 与 subagent_account_locks。
      const currentLocked=typeof lockedSubagentAccount==='function'
        ? lockedSubagentAccount(id,{ignoreThreadOverride:true}) : null;
      const keepLock=Boolean(currentLocked)&&(currentLocked.source==='subagent'||
        (currentLocked.source==='engine'&&id!==state.selectedEngine));
      const keptAccount=keepLock?String(currentLocked.account||''):'';
      // 改深度/切模型不再清空异构渠道账号：显式锁优先，否则保留传入或按模型反查得到的网关账号。
      const effectiveAccount=keptAccount||implicitGatewaySubagentAccount(id,model,account);
      Object.assign(patch,{default_subagent_account:effectiveAccount,subagent_models:{[id]:{model,effort,account:effectiveAccount}}});
    }
    // 只提交本次改动的单个子代理条目，由 saveUiPrefs 在本地与远端分别按键浅合并。
    saveUiPrefs(patch);
    // 异引擎显式锁定时同步全局默认账号；其余显式 syncGlobalAccount 调用保持兼容。
    if(opts?.locked===true && id!==state.selectedEngine)syncGlobalAccountForSubagent(id,account,{lock:true});
    else if(opts?.syncGlobalAccount)syncGlobalAccountForSubagent(id,account,typeof opts.locked==='boolean'?{lock:opts.locked}:{});
    syncModeChip();renderModePopover();
    // 同引擎分号切换（不触发切号请求）时同样刷新用量页的「子代理在用」标识。
    if(typeof usageVisible==='function' && usageVisible() && typeof redrawUsageView==='function')redrawUsageView();
  }
  function renderModePopover(){
    // 非主审子做模式下不展示子代理页签，统一收敛回主模型视图。
    if(state.permissionMode!=='delegate'){
      if(modelMenu)openModelSheet(modelMenu.engId,false,'main',modelMenu.openedBy);
      return;
    }
    // 旧联动在主模型页签调用时同样刷新统一顶部摘要与主体。
    if(modelMenu?.tab==='main'){openModelSheet(modelMenu.engId,false,'main',modelMenu.openedBy);return;}
    if(!modeMenu)return;
    const pop=$('modelPopover'),mode=state.permissionMode,sameTab=pop.dataset.popoverTab==='subagent';
    // 同页签重绘前同时保存外层与正文滚位，切换页签时则统一回到顶部。
    const popScroll=sameTab?pop.scrollTop:0;
    const bodyScroll=sameTab?(pop.querySelector('.model-mode-body')?.scrollTop ?? 0):0;
    const nativeOrch=mode==='delegate'&&typeof agyNativeOrchestratorTarget==='function'?agyNativeOrchestratorTarget():null;
    const threadScoped=typeof hasThreadSubagentOverride==='function'&&hasThreadSubagentOverride();
    // 作用域默认全局；已有本会话覆盖时回落到 thread，与当前生效配置保持一致。
    const scope=modeMenu.scope || (threadScoped ? 'thread' : 'global');
    modeMenu.scope=scope;
    // 编辑控件跟随当前页签作用域：全局页签忽略本会话覆盖，本会话页签读生效配置。
    const effective=subagentOptions(),editing=subagentOptions({ignoreThreadOverride:scope==='global'});
    const {default_subagent:id,default_subagent_model:model,default_subagent_effort:effort,
      default_subagent_timeout:timeout,delegate_review_rounds:rounds,subagent_lock_wait_sec:lockWait,delegate_max_parallel:parallel}=editing;
    // 账号选择器展开态在浮层会话内保留，切换引擎或作用域时由点击事件重置。
    modeMenu.accountPickerOpen=Boolean(modeMenu.accountPickerOpen);
    // 按编辑作用域读取锁定信息：全局页签忽略本会话覆盖，本会话页签读生效锁定。
    const lockInfo=typeof lockedSubagentAccount==='function'
      ? lockedSubagentAccount(id,{ignoreThreadOverride:scope==='global'})
      : {account:editing.default_subagent_account||'',source:editing.default_subagent_account_locked?'subagent':''};
    // 账号选择与模型目录统一按「锁定账号优先，其次子代理有效网关账号，最后引擎当前活跃账号」解析。
    const effectiveAccount=lockInfo.account || editing.default_subagent_account || (typeof engineGroup==='function' ? engineGroup(id).active : '') || '';
    // 上方摘要始终展示实际生效的子代理配置；锁定时带「锁:」前缀，自动态只显示引擎与模型。
    const effectiveLevel=displayedDepth(effective.default_subagent,effective.default_subagent_model,effective.default_subagent_effort);
    const subagentSummary=[...subagentDisplay(effective.default_subagent,effective.default_subagent_account,{locked:effective.default_subagent_account_locked}),effective.default_subagent_model||'默认模型',effectiveLevel||'默认'].join(' · ');
    const spec=subagentAccountSpec(id,effectiveAccount);
    const models=[...(spec.preset_models||[])];
    // 手动模型 ID 仍可追加，但跨账号的网关模型不能硬塞进当前目录冒充已选。
    if(model&&!models.some(item=>item.id===model)&&
      !(!spec.preset_models?.some(item=>item.id===model||item.label===model)&&isForeignGatewayModel(id,effectiveAccount,model))){
      models.unshift({id:model,label:model||'默认模型'});
    }
    const groups=groupEngineModels(id,models,spec),group=groups.find(item=>item.id===model||item.options.some(opt=>opt.id===model));
    const activeLevel=displayedDepth(id,model,effort),status=new Map((modeMenu.rows||[]).filter(row=>isNativeCli(row)&&isInstalledCli(row)).map(row=>[row.id,row]));
    const merged=new Map(status);
    for(const engine of nativeCliEngines()){const row=status.get(engine.id);merged.set(engine.id,{...row,...engine,
      installed:row?.installed??engine.installed,logged_in:Boolean(row?.logged_in||engine.logged_in)});}
    const rows=[...merged.values()].filter(isInstalledCli);
    const ready=item=>item.logged_in && item.installed!==false;
    const visible=rows.filter(item=>modeMenu.all||item.id===id||state.uiPrefs.show_unauth_engines||ready(item));
    const hiddenCount=rows.length-visible.length;
    const selected=rows.find(item=>item.id===id)||spec,exit=state.exits.find(item=>item.id===(selected.default_exit||spec.default_exit));
    const accounts=renderCliAccountChoices(id,effectiveAccount,'subagent-account',{expanded:Boolean(modeMenu.accountPickerOpen),lockedAccount:lockInfo.account,lockSource:lockInfo.source});
    // title 为可选说明文案：eco-box 新开关用它承载配额联动/顾问位语义，不新增样式类。
    const btn=(key,value,text,on,title)=>`<button type="button" data-${key}="${escapeHtml(String(value))}" aria-pressed="${!!on}"${title?` title="${escapeHtml(title)}"`:''}>${text}</button>`;
    const summary=(label,value)=>`<div><span>${label}</span><b title="${escapeHtml(value)}">${escapeHtml(value)}</b></div>`;
    // WorkBuddy 的 tag 本身就是倍率文案，与提取出的 rate 重复时只保留一条倍率。
    const modelBadges=item=>{
      const tag=String(item.tag||''),rate=String(item.rate||'');
      const rateTag=Boolean(rate) && (tag===rate || /^(目录|参考)倍率 \S+×$/.test(tag));
      return `${!rateTag&&tag?`<small>${escapeHtml(tag)}</small> `:''}${rate?`<small class="mono">${escapeHtml(rate)}</small>`:''}`.trim();
    };
    const prefs=state.uiPrefs,ecoOpen=pop.querySelector('.mode-eco-box')?.open;
    // 开关默认值语义：defaultsOn 的键缺省视为开（仅显式 false 为关）；默认关闭的高门槛顾问位仅显式 true 视为开。
    const toggle=(key,label,desc,defaultsOn=true)=>{const on=defaultsOn?prefs[key]!==false:prefs[key]===true;
      return btn('toggle-pref',key,(on?'✓ ':'')+label,on,desc);};
    const stepTimeout=runtimePref('subagent_step_timeout'),verifyRounds=runtimePref('subagent_verify_rounds'),directFiles=runtimePref('delegate_direct_max_files');
    const runtimeInput=(key,label,unit)=>{
      const [low,high]=state.subagentRuntimeLimits?.[key] || (key==='default_subagent_timeout'?[180,1800]:[60,600]);const value=runtimePref(key);
      return `<label class="mode-runtime-input"><span>${label}</span><input class="clean-input" type="number" inputmode="numeric" min="${low}" max="${high}" step="10" data-runtime-input="${key}" value="${value??''}" aria-label="${label}"><small>${unit}</small></label>`;
    };
    // 高门槛顾问位配置行：advisor_harness 空串表示未指定、随推荐引擎；5h 关口上限缺省 3 次、范围 1~10。
    // 仅在 advisor_enabled 开启时渲染，且整体位于默认折叠的 eco-box 内，不增加浮层初始高度。
    const advisorEnabled=prefs.advisor_enabled===true,advisorHarness=String(prefs.advisor_harness||''),advisorGate=advisorGateLimit(prefs.advisor_gate_limit);
    const advisorHarnessOptions=[['','随推荐'],['claude','Claude'],['agy','AGY'],['codex','Codex'],['droid','Droid'],['pi','Pi'],['custom','自定义']];
    // 顾问引擎胶囊组沿用 mode-efforts 单选样式（测试契约钉死该模板前缀）；外层在渲染时包 mode-advisor-box 分层收纳胶囊组与 5h 关口上限。
    const advisorRow=advisorEnabled?`<div class="mode-efforts">${advisorHarnessOptions.map(([value,text])=>btn('advisor-harness',value,text,advisorHarness===value)).join('')}</div>`:'';
    const customized=SUBAGENT_RUNTIME_KEYS.some(key=>Number.isInteger(prefs[key]))||prefs.subagent_escalate_effort===false
      // 新偏好偏离出厂默认同样点亮「恢复默认」。
      ||prefs.advisor_enabled===true||Boolean(prefs.advisor_harness)
      ||(Number.isInteger(prefs.advisor_gate_limit)&&prefs.advisor_gate_limit!==3);
    modeMenu.renderedMode=mode;modeMenu.groups=groups;modeMenu.group=group;modeMenu.tab='subagent';
    const footerHtml=hiddenCount
      ? `<footer><span>已隐藏 ${hiddenCount} 个未登录项</span><button type="button" data-all>临时展开</button><button type="button" data-settings="auth">去授权</button></footer>`
      : `<footer><button type="button" class="is-full" data-settings="auth">管理模型与账号 →</button></footer>`;
    const headerState=JSON.stringify([mode,state.selectedEngine,state.selectedModel,state.selectedEffort,subagentSummary,threadScoped,nativeOrch?.label||'']);
    const markup=`<div class="mode-subagent-content">
      <div class="mode-scope-row"><span class="mode-scope-lbl">生效范围</span><div class="mode-scope-bar" data-mc-slider-key="subagent-scope" role="group" aria-label="子代理作用域">${btn('subagent-scope','global','全局默认',scope==='global')}${btn('subagent-scope','thread','仅本会话',scope==='thread')}</div>${threadScoped?'<button type="button" class="mode-scope-reset" data-clear-thread-subagent>恢复默认</button>':''}</div><div class="model-tabs" data-mc-slider-key="subagent-harness-tabs">${visible.map(item=>btn('harness',item.id,`<i class="live-dot ${ready(item)?'is-ok':'is-warn'}"></i>${escapeHtml(agentName(item.id))}`,item.id===id)).join('')}</div>
      ${accounts}
      ${!ready(selected) && !gatewayAccountBinding(id,effectiveAccount)?'<p>尚未授权或配置密钥 <button type="button" data-settings="auth">去授权</button></p>':''}
      <div class="model-depth-bar mode-depth-bar" role="group" aria-label="思考深度"><span class="model-depth-lbl">思考</span>${group?.options.some(opt=>opt.level)?`<div class="mode-efforts" data-mc-slider-key="subagent-depth">${group.options.map((opt,index)=>btn('level',index,depthName(opt.level)||'默认',group.grouped?opt.id===model:opt.level===effort)).join('')}</div>`:'<small class="mode-depth-fixed">该模型固定深度</small>'}</div>
      ${groups.length>8?'<input class="clean-input" data-filter aria-label="搜索子代理模型" placeholder="搜索模型">':''}<div class="mode-models">${groups.map((item,index)=>{const badges=modelBadges(item),title=String(item.tag||item.id||'');return `<button type="button" data-model="${index}" aria-pressed="${item===group}"${title?` title="${escapeHtml(title)}"`:''}><span>${escapeHtml(item.label)}${badges?' '+badges:''}</span><b>${item===group?'✓':''}</b></button>`;}).join('')}</div>
      <details class="mode-manual"><summary>手动输入模型 ID</summary><form><input class="clean-input" name="model" maxlength="160" required placeholder="例如 gpt-5.4 / gemini-2.5-pro" aria-label="模型 ID"><button type="submit">使用</button></form></details>
      <div class="mode-runtime-grid"><div class="mode-runtime is-wide"><strong>单步超时</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-step-timeout">${[60,120,180,300,600].map(sec=>btn('step-timeout',sec,sec/60+'m',stepTimeout===sec)).join('')}</div></div>
      <div class="mode-runtime is-wide"><strong>整单上限</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-timeout">${[300,600,900,1200,1500,1800].map(sec=>btn('timeout',sec,sec/60+'m',timeout===sec)).join('')}</div></div>
      <div class="mode-runtime"><strong>验收复审</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-verify-rounds">${[[0,'关'],[1,'1 轮'],[2,'2 轮'],[3,'3 轮']].map(([n,label])=>btn('verify-rounds',n,label,verifyRounds===n)).join('')}</div></div>
      <div class="mode-runtime"><strong>小单直做</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-direct-files">${[[0,'关'],[1,'1 文件'],[2,'2 文件'],[3,'3 文件']].map(([n,label])=>btn('direct-files',n,label,directFiles===n)).join('')}</div></div>
      <div class="mode-runtime"><strong>主审打回</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-review-rounds">${[1,2,3].map(n=>btn('review-rounds',n,n+' 轮',rounds===n)).join('')}</div></div>
      <div class="mode-runtime"><strong>等锁超时</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-lock-wait">${[60,120,180,300].map(sec=>btn('lock-wait',sec,sec/60+'m',lockWait===sec)).join('')}</div></div>
      <div class="mode-runtime is-wide"><strong>并行拆分</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-delegate-parallel">${[[1,'串行'],[2,'2 路'],[4,'积极 4 路']].map(([n,label])=>btn('delegate-parallel',n,label,parallel===n)).join('')}</div></div></div>
      <details class="mode-manual mode-eco-box"${ecoOpen?' open':''}><summary>验收与升档</summary>
        <div class="mode-toggle-group" data-mc-no-slider role="group" aria-label="验收与升档开关">${toggle('subagent_escalate_effort','打回自动升档')}${toggle('agy_native_orchestrator','AGY 原生编排')}${toggle('advisor_enabled','高门槛顾问位','仅视觉定调/架构分叉/2轮打回仲裁，<=3KB纯文本',false)}</div>
        ${advisorRow?`<div class="mode-advisor-box"><div class="mode-advisor-head"><span>顾问引擎</span>${advisorRow}</div><div class="mode-advisor-gate"><label class="mode-runtime-input"><span>5h 关口上限</span><input class="clean-input" type="number" inputmode="numeric" min="1" max="10" step="1" data-advisor-gate-input value="${advisorGate}" aria-label="顾问5小时关口上限"><small>次</small></label></div></div>`:''}
        <div class="mode-runtime-inputs">${runtimeInput('subagent_step_timeout','单步超时','秒')}${runtimeInput('default_subagent_timeout','整单上限','秒')}</div>
        <p>有输出或工具完成即重置单步计时，仅当某步或运行中工具静默超过单步超时、或总耗时达到整单上限时终止。附带验收条件时，交卷后自动执行客观命令与同侧只读盲审，未通过则在子代理侧原地整改并按需升档。AGY 同账号 Neon/Carbon + Hydrogen 自动直通原生 Orchestrator。</p>
        <button type="button" class="mode-runtime-reset" data-runtime-reset${customized?'':' disabled'}>恢复默认</button></details>
      <dl class="mode-meta"><div class="mode-meta-row"><dt>子代理出口</dt><dd>${escapeHtml(exit?.name||selected.default_exit||'待确认')}</dd></div><div class="mode-meta-row"><dt>安全边界</dt><dd>最多嵌套 2 层 · 强制客观审查 · 规划锁继承</dd></div></dl></div>`;
    if(modeMenu.markup===markup&&modeMenu.headerState===headerState&&pop.dataset.popoverTab==='subagent')return;
    modeMenu.markup=markup;modeMenu.headerState=headerState;
    renderUnifiedModelPopover('subagent',markup,footerHtml);
    const body=pop.querySelector('.model-mode-body');
    pop.scrollTop=popScroll;
    if(body)body.scrollTop=bodyScroll;
    // 重绘只滚动标签栏与模型列表自身，选中项可见但不牵动外层浮层位置。
    const tabs=pop.querySelector('.model-tabs'),activeTab=tabs?.querySelector('[data-harness][aria-pressed="true"]');
    if(tabs&&activeTab&&activeTab.offsetParent){
      const box=tabs.getBoundingClientRect(),item=activeTab.getBoundingClientRect();
      if(item.top<box.top)tabs.scrollTop-=box.top-item.top;
      else if(item.bottom>box.bottom)tabs.scrollTop+=item.bottom-box.bottom;
    }
    if(!document.activeElement?.matches('[data-filter]')){
      const list=pop.querySelector('.mode-models'),activeModel=list?.querySelector('[data-model][aria-pressed="true"]');
      if(list&&activeModel&&activeModel.offsetParent){
        const box=list.getBoundingClientRect(),item=activeModel.getBoundingClientRect();
        if(item.top<box.top)list.scrollTop-=box.top-item.top;
        else if(item.bottom>box.bottom)list.scrollTop+=item.bottom-box.bottom;
      }
    }
  }
  function toggleModePopover(){
    closeMeter();
    // 读写执行与只读规划模式下无子代理页签：已由模式胶囊展开则收起，否则激活模式胶囊展开态。
    if(state.permissionMode!=='delegate'){
      if(modelMenu){
        if(modelMenu.openedBy==='mode'){closeModelMenu(true);return;}
        modelMenu.openedBy='mode';
        $('modelChipBtn')?.setAttribute('aria-expanded','false');
        $('modeChipBtn')?.setAttribute('aria-expanded','true');
        $('modelPopover')?.querySelector('[data-mode][aria-pressed="true"]')?.focus({preventScroll:true});
        return;
      }
      openModelSheet(state.selectedEngine,false,'main','mode');
      return;
    }
    if(modelMenu?.tab==='subagent'){closeModelMenu(true);return;}
    if(modelMenu?.tab==='main'){modelMenu.openedBy='mode';switchModelPopoverTab('subagent');return;}
    openModelSheet(state.selectedEngine,false,'subagent','mode');
    requestHarnesses();
  }
  function bindModePopover(){
    const pop=$('modelPopover'),chip=$('modeChipBtn');chip?.addEventListener('click',toggleModePopover);
    function setRuntimePref(patch,attribute){
      saveUiPrefs(patch);syncModeChip();renderModePopover();
      pop.querySelector(`[data-${attribute}][aria-pressed="true"]`)?.focus({preventScroll:true});
    }
    pop.addEventListener('click',event=>{
      const button=event.target.closest('button');if(!button||(!modeMenu&&!button.closest('.model-mode-head')))return;
      // 按当前页签作用域读取配置，避免「全局默认」与「仅本会话」互相串写。
      const data=button.dataset,currentOpt=subagentOptions({ignoreThreadOverride:modeMenu?.scope==='global'}),id=currentOpt.default_subagent;
      if(data.popoverTab!==undefined){switchModelPopoverTab(data.popoverTab);return;}
      if(data.disableNativeOrch!==undefined){saveUiPrefs({agy_native_orchestrator:false});syncModeChip();renderModePopover();showToast('已改为子进程主审子做');}
      else if(data.switchAuto!==undefined){setPermissionMode('auto',false);switchModelPopoverTab('main');pop.querySelector('[data-mode="auto"]')?.focus({preventScroll:true});}
      // 账号状态条的「锁定 / 更换」只切换选择器展开态，不改变锁定与自动状态。
      else if(data.accountPickerToggle==='subagent-account'){
        modeMenu.accountPickerOpen=!modeMenu.accountPickerOpen;renderModePopover();
      }
      // 「恢复自动」与显式点「自动（推荐）」等价：清除子代理锁并回到自动选号。
      else if(data.accountUnlock==='subagent-account' || data.subagentAccount==='__auto__'){
        const choice=subagentSelection(id,'__auto__');
        modeMenu.accountPickerOpen=false;
        commitSubagent(id,choice.model,choice.effort,'',{locked:false});
        showToast('子代理已恢复自动选号');
      }
      // 点击具体账号：锁定该账号，并在全局作用域按需同步该引擎的全局默认账号。
      else if(data.subagentAccount){
        const choice=subagentSelection(id,data.subagentAccount);
        modeMenu.accountPickerOpen=false;
        commitSubagent(id,choice.model,choice.effort,choice.account,{locked:true,syncGlobalAccount:true});
        showToast('子代理已锁定账号「'+accountName(id,choice.account)+'」');
      }
      else if(data.harness || data.subagentScope){
        // 切换引擎或作用域时收起账号选择器，避免展开态串到新目标。
        modeMenu.accountPickerOpen=false;
        if(data.harness){
          const engine=data.harness,choice=subagentSelection(engine);
          // 不传 locked：保持新引擎当前的锁定/自动状态。
          commitSubagent(engine,choice.model,choice.effort,choice.account);
          pop.querySelector('[data-harness][aria-pressed="true"]')?.focus({preventScroll:true});
        }else{
          modeMenu.scope=data.subagentScope==='thread'?'thread':'global';renderModePopover();
        }
      }
      else if(data.clearThreadSubagent!==undefined){modeMenu.accountPickerOpen=false;clearThreadSubagentOverride();modeMenu.scope='global';syncModeChip();renderModePopover();showToast('已恢复全局默认子代理');}
      else if(data.mode){
        const prevMode=state.permissionMode,nextMode=data.mode;
        setPermissionMode(nextMode,true);
        if(nextMode==='delegate'){
          // 从非主审子做切入主审子做时直接展开执行子代理页签；已在主审子做内重复点击则保持当前页签。
          if(prevMode!=='delegate' || modelMenu?.tab==='subagent'){
            switchModelPopoverTab('subagent');
            requestHarnesses();
          }else{
            renderModePopover();
          }
        }else{
          // 切回读写执行或只读规划时收起子代理面板，回到单页主模型视图。
          switchModelPopoverTab('main');
        }
        pop.querySelector('[data-mode][aria-pressed="true"]')?.focus({preventScroll:true});
      }
      else if(data.model!==undefined){
        // 就近保留当前思考深度，分组模型（如 AGY）取最接近的变体。
        const target=modeMenu.groups[Number(data.model)];if(!target)return;
        const currentLevel=currentOpt.default_subagent_effort || (id==='agy' && currentOpt.default_subagent_model?.match(depthSuffix)?.[1]?.toLowerCase()) || '';
        // 首轮未定深度时优先推荐高一档，给打回自动升档留出余量。
        const initial=currentLevel?null:recommendedInitialEffort(target);
        const opt=initial || pickGroupOption(target,currentLevel);
        commitSubagent(id,target.grouped?opt.id:target.id,target.grouped?'':(opt.level||''),currentOpt.default_subagent_account);
      }
      else if(data.level!==undefined){
        // 空值保护后再提交，重绘后把焦点留在新的选中档位，避免滚动跳动。
        const group=modeMenu.group,opt=group?.options?.[Number(data.level)];if(!group||!opt)return;
        commitSubagent(id,opt.id,group.grouped?'':opt.level,currentOpt.default_subagent_account);
        pop.querySelector('[data-level][aria-pressed="true"]')?.focus?.({preventScroll:true});
      }
      else if(['subagent_escalate_effort','agy_native_orchestrator','advisor_enabled'].includes(data.togglePref)){
        // 打回升档与原生编排默认开启，沿用「仅显式 false 为关」翻转；高门槛顾问位默认关闭，按「仅显式 true 为开」翻转。
        const on=data.togglePref==='advisor_enabled'?state.uiPrefs[data.togglePref]!==true:state.uiPrefs[data.togglePref]===false;
        saveUiPrefs({[data.togglePref]:on});syncModeChip();renderModePopover();
      }else if(data.advisorHarness!==undefined){
        // 顾问引擎胶囊：点击即切换目标引擎，选回「随推荐」清空为未指定（advisor_harness 默认 ''）。
        setRuntimePref({advisor_harness:String(data.advisorHarness||'')},'advisor-harness');
      }else if(data.runtimeReset!==undefined){
        // 置 null 交给后端删除对应键，回落出厂默认值；升档默认开启，顾问位默认关闭、引擎随推荐、关口上限 3。
        setRuntimePref({...Object.fromEntries(SUBAGENT_RUNTIME_KEYS.map(key=>[key,null])),subagent_escalate_effort:true,
          advisor_enabled:false,advisor_harness:null,advisor_gate_limit:null},'step-timeout');
        showToast('子代理运行参数已恢复默认');
      }
      else if(data.stepTimeout)setRuntimePref({subagent_step_timeout:Number(data.stepTimeout)},'step-timeout');
      else if(data.verifyRounds!==undefined)setRuntimePref({subagent_verify_rounds:Number(data.verifyRounds)},'verify-rounds');
      else if(data.directFiles!==undefined)setRuntimePref({delegate_direct_max_files:Number(data.directFiles)},'direct-files');
      else if(data.reviewRounds)setRuntimePref({delegate_review_rounds:Number(data.reviewRounds)},'review-rounds');
      else if(data.timeout)setRuntimePref({default_subagent_timeout:Number(data.timeout)},'timeout');
      else if(data.lockWait)setRuntimePref({subagent_lock_wait_sec:subagentLockWait(data.lockWait)},'lock-wait');
      else if(data.delegateParallel)setRuntimePref({delegate_max_parallel:delegateMaxParallel(data.delegateParallel)},'delegate-parallel');
      else if(data.all!==undefined){modeMenu.all=true;renderModePopover();}
      else if(data.settings){closeModePopover();openSettingsSheet(data.settings);}
    });
    pop.addEventListener('change',event=>{
      // 高门槛顾问位 5h 关口上限：1~10 越界收敛，空值/非法输入置 null 回落默认 3（由后端删键）。
      if(modeMenu && event.target?.dataset?.advisorGateInput!==undefined){
        const raw=String(event.target.value).trim(),value=Math.round(Number(raw));
        saveUiPrefs({advisor_gate_limit:raw&&Number.isFinite(value)?Math.max(1,Math.min(10,value)):null});
        syncModeChip();renderModePopover();return;
      }
      const key=event.target?.dataset?.runtimeInput;if(!key||!modeMenu)return;
      const [low,high]=state.subagentRuntimeLimits?.[key] || (key==='default_subagent_timeout'?[180,1800]:[60,600]);
      let value=Math.round(Number(event.target.value));
      if(!Number.isFinite(value)||String(event.target.value).trim()===''){saveUiPrefs({[key]:null});syncModeChip();renderModePopover();return;}
      value=Math.max(low,Math.min(high,value));
      saveUiPrefs({[key]:value});syncModeChip();renderModePopover();
    });
    pop.addEventListener('input',event=>{
      if(modelMenu?.tab!=='subagent'||!modeMenu)return;
      if(event.target.hasAttribute('data-filter'))pop.querySelectorAll('[data-model]').forEach(row=>{const group=modeMenu.groups[Number(row.dataset.model)];row.hidden=![group.label,group.id,group.tag||'',group.rate||'',...group.options.map(opt=>opt.id)].join(' ').toLowerCase().includes(event.target.value.trim().toLowerCase());});
    });
    pop.addEventListener('submit',event=>{
      if(modelMenu?.tab!=='subagent'||!modeMenu)return;
      event.preventDefault();const model=event.target.elements.model.value.trim();
      if(!model)return;const currentOpt=subagentOptions({ignoreThreadOverride:modeMenu?.scope==='global'});
      commitSubagent(currentOpt.default_subagent,model,'',currentOpt.default_subagent_account);
    });
    // 统一浮层的外点与 Escape 关闭由模型控制器负责，这里仅桥接窗口尺寸变化。
    window.addEventListener('resize',positionModePopover);
  }
  let sheetFocusReturn = null;
  function openSheet(title, html, wide = false) {
    const wasClosed = Boolean($('sheetOverlay')?.hidden);
    const wasOpen = !wasClosed;
    closeMeter();
    // 打开新面板前清理可能残留的未保存确认层，避免遮挡新内容
    $('settingsUnsavedDialog')?.remove();
    if ($('sheetOverlay').hidden) sheetFocusReturn = document.activeElement;
    $('sheetTitle').textContent = title;
    $('sheetPanel').classList.toggle('is-settings', false);
    $('sheetPanel').classList.toggle('is-wide', Boolean(wide));
    $('sheetBody').innerHTML = html;
    $('sheetOverlay').hidden = false;
    // 弹窗状态变化与新内容滑块发现必须同帧联动，精简环境缺失底座时静默降级。
    window.TailMotion?.onSheetStateChange?.(true,{wasClosed});
    window.TailMotion?.syncSliders?.(true);
    $('sheetBody').scrollTop = 0;
    requestAnimationFrame(() => {
      // 将初始焦点交给面板容器本身，避免右上角关闭按钮 × 被套上刺眼的蓝色焦点框。
      const panel = $('sheetPanel');
      if (!$('sheetOverlay').hidden && panel && !panel.contains(document.activeElement)) {
        if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
        panel.focus({ preventScroll: true });
      }
    });
  }

  function closeSheet() {
    const wasOpen = !$('sheetOverlay').hidden;
    // 关闭面板时同步移除未保存确认层
    $('settingsUnsavedDialog')?.remove();
    $('sheetOverlay').hidden = true;
    window.TailMotion?.onSheetStateChange?.(false);
    $('sheetPanel').classList.toggle('is-wide', false);
    $('sheetPanel').classList.toggle('is-settings', false);
    if (wasOpen && sheetFocusReturn && sheetFocusReturn.isConnected) sheetFocusReturn.focus();
    sheetFocusReturn = null;
  }

  // 统一关闭入口：已有未保存确认层时只做消隐，绝不叠加第二层
  function requestCloseSheet(onBeforeClose) {
    if ($('settingsUnsavedDialog')) {
      dismissSettingsUnsavedDialog?.();
      return false;
    }
    if (typeof hasSettingsDirtyChanges === 'function'
      && hasSettingsDirtyChanges()
      && typeof guardSettingsLeave === 'function') {
      // 存在未保存表单改动时先弹确认层，用户确认后才真正关闭
      guardSettingsLeave('关闭', () => { onBeforeClose?.(); closeSheet(); });
      return false;
    }
    onBeforeClose?.();
    closeSheet();
    return true;
  }
