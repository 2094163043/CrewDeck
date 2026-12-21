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
  // 子代理卡片按「所属消息 id + data-subagent-id」跨节点替换去重，避免 worklog 重建时重复播放入场动画。
  const motionSeenSubagentKeys = new Set();
  const MOTION_SEEN_SUBAGENT_LIMIT = 600;
  // 工具摘要与子代理卡片同理按稳定逻辑键去重，morph 替换节点后也不能重复播放入场动画。
  const motionSeenToolKeys = new Set();
  const MOTION_SEEN_TOOL_LIMIT = 1200;
  function markSubagentMotionCards(root) {
    if (!root || typeof root.querySelectorAll !== 'function' || motionReduced() || selectionProtects(root)) return;
    const cards = [];
    if (root.matches?.('.subagent-card')) cards.push(root);
    cards.push(...root.querySelectorAll('.subagent-card'));
    for (const card of cards) {
      if (!card?.classList || motionSeenNodes.has(card)) continue;
      const subagentId = card.dataset?.subagentId ?? card.getAttribute?.('data-subagent-id') ?? '';
      if (!subagentId) continue;
      const owner = card.closest?.('[data-msg-id]') || root.closest?.('[data-msg-id]') || root;
      const msgId = owner?.dataset?.msgId ?? owner?.getAttribute?.('data-msg-id') ?? '';
      const key = `${msgId}\0${subagentId}`;
      if (motionSeenSubagentKeys.has(key)) {
        // 逻辑键已播放过：即使 DOM 节点被重建也直接记入节点去重，绝不重复触发入场动画。
        motionSeenNodes.add(card);
        continue;
      }
      motionSeenSubagentKeys.add(key);
      if (motionSeenSubagentKeys.size > MOTION_SEEN_SUBAGENT_LIMIT) {
        const oldest = motionSeenSubagentKeys.values().next().value;
        motionSeenSubagentKeys.delete(oldest);
      }
      motionSeenNodes.add(card);
      markMotionClass(card, 'mc-card-in');
    }
  }
  // 只保留正在播放的瞬态类；去重集合仍按节点记录，清理类名不会让旧节点重播。
  const transientMotionClasses = ['mc-stream-in', 'mc-card-in', 'mc-fold-open', 'mc-step-check', 'mc-chip-pop'];
  // 持久过渡类与用户展开态必须跨 morph 保留，不能按瞬态动画清理。
  const preservedMotionClasses = [...transientMotionClasses, 'mc-progress-smooth'];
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
      if (className === 'mc-card-in' && node.matches?.('.tool-step > summary')) {
        const details = node.parentElement;
        const traceKey = details?.classList?.contains?.('tool-step')
          ? (details.dataset?.traceKey ?? details.getAttribute?.('data-trace-key') ?? '') : '';
        const owner = details?.closest?.('[data-msg-id]') || root.closest?.('[data-msg-id]') || root;
        const msgId = owner?.dataset?.msgId ?? owner?.getAttribute?.('data-msg-id') ?? '';
        const toolIndex = details?.dataset?.toolIndex ?? details?.getAttribute?.('data-tool-index') ?? '';
        const key = traceKey ? `trace\0${traceKey}` : (msgId && toolIndex !== '' ? `${msgId}\0${toolIndex}` : '');
        if (key && motionSeenToolKeys.has(key)) {
          motionSeenNodes.add(node);
          continue;
        }
        if (key) {
          motionSeenToolKeys.add(key);
          if (motionSeenToolKeys.size > MOTION_SEEN_TOOL_LIMIT) {
            const oldest = motionSeenToolKeys.values().next().value;
            motionSeenToolKeys.delete(oldest);
          }
        }
      }
      motionSeenNodes.add(node);
      markMotionClass(node, className);
    }
  }
  function markStreamingMotion(root, {body = false} = {}) {
    if (!root || typeof root.querySelectorAll !== 'function' || motionReduced() || selectionProtects(root)) return;
    // 正文扫描限定在正文槽位，避免每个流式帧遍历整张卡片。
    if (body) markMotionNodes(typeof root.querySelector === 'function' ? root.querySelector('[data-prose-idx]') || root : root, 'p, li, blockquote, h1, h2, h3, h4, h5, h6, .code-card, table', 'mc-stream-in');
    // 工具与引用胶囊只在首次落位时轻量入场；文件胶囊统一由 88_motion_craft 的 mc-chip-pop 单一管理，避免双动画冲突。
    markMotionNodes(root, '.tool-step > summary, .history-source', 'mc-card-in');
    // 子代理卡片按稳定逻辑键去重，节点被 worklog 重建替换后也不会重复播放入场动画。
    markSubagentMotionCards(root);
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
  function renderStepsWorklog(msg, plan, scope, view = mainMessageView) {
    if (!plan?.length) return '';
    // 步骤使用整条消息的固定 key，不随思考切段重建移位。
    const traceKey = `${scope}:plan`;
    const autoOpen = getThinkingDisplayMode() === 'expanded' || msg.status === 'streaming';
    const open = view.traceOpenOverrides.get(traceKey) ?? autoOpen;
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
  function subagentIndex(id, indexes, view = mainMessageView) {
    if(indexes.has(id))return indexes.get(id);
    // 祖先摘要可能只有编号和深度，按运行标识找回消息里的完整同级顺序。
    for(const msg of view.messages){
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
  function subagentLockWaitActive(run) {
    const wait=run?.lock_wait;
    return Boolean(wait && typeof wait==='object' && wait.waiting!==false);
  }
  function normalizeRunStatus(status) {
    return String(status||'').trim().toLowerCase();
  }
  function isFailureRunStatus(status) {
    const normalized=normalizeRunStatus(status);
    return normalized==='error'||normalized==='failed';
  }
  function visualRunStatus(run) {
    const status=normalizeRunStatus(run?.status);
    return status==='queued'||(status==='running'&&(String(run?.routing_reason||'').includes(queueRunMarker)||subagentLockWaitActive(run)))?'queued':status;
  }
  function queuePathList(value) {
    const values=Array.isArray(value)?value:(value==null||value===''?[]:[value]);
    return values.flatMap(item=>String(item).split(/[、,，]/)).map(item=>item.trim()).filter(Boolean);
  }
  function queueHolderLabel(value) {
    let text=String(value||'').trim();
    if(!text)return '';
    text=text.replace(/^等待\s*/,'').replace(/\s*释放$/,'').replace(/sa_[a-z0-9_-]+/gi,'子代理').replace(/\s+/g,' ').trim();
    return text||'子代理';
  }
  function subagentLockHolderLabel(holder) {
    if(typeof holder==='string'||typeof holder==='number')return queueHolderLabel(holder);
    if(!holder||typeof holder!=='object')return '';
    const raw=holder.label||holder.holder_label||holder.name||'';
    const title=String(holder.thread_title||holder.conversation_title||holder.title||'').trim();
    const index=holder.subagent_index??holder.subagent_no??holder.index??holder.subagent;
    // 结构化 label 已由后端整理为「对话标题」子代理 N；仅裸 run_id 需要降级，避免泄露 sa_xxx。
    if(raw && !/^sa_[a-z0-9_-]+$/i.test(String(raw).trim()))return queueHolderLabel(raw);
    if(title){
      const cleanTitle=title.replace(/^[「“]|[」”]$/g,'');
      return `「${cleanTitle}」${index?`子代理${index}`:''}`;
    }
    if(index)return `子代理${index}`;
    return queueHolderLabel(raw)||'子代理';
  }
  function subagentQueueInfo(run) {
    if(visualRunStatus(run)!=='queued')return null;
    const wait=run?.lock_wait&&typeof run.lock_wait==='object'?run.lock_wait:null;
    const holders=wait?(Array.isArray(wait.holders)?wait.holders:(wait.holders?[wait.holders]:[])):[];
    const labels=holders.map(subagentLockHolderLabel).filter(Boolean);
    // 生产后端把路径放在各 holder 内；同时兼容旧版顶层字段，并按展示顺序去重。
    let paths=wait?[...new Set([
      ...queuePathList(wait.overlap_paths??wait.overlaps??wait.paths),
      ...holders.flatMap(holder=>queuePathList(holder?.overlap_paths??holder?.overlaps??holder?.paths)),
    ])]:[];
    const titles=holders.map(holder=>String(holder?.thread_title||holder?.conversation_title||holder?.title||'').trim()).filter(Boolean);
    const reason=String(run?.routing_reason||'');
    const marker=reason.indexOf(queueRunMarker);
    const routing=marker<0?reason.trim():reason.slice(0,marker).replace(/\s*[|｜]\s*$/,'').trim();
    let legacy=marker>=0?reason.slice(marker+queueRunMarker.length).trim():'';
    const tail=legacy.match(/[（(]([^（）()]*)[)）]\s*$/);
    if(tail){
      if(!paths.length)paths=queuePathList(tail[1]);
      legacy=legacy.slice(0,tail.index).trim();
    }
    if(!labels.length&&marker>=0){
      labels.push(queueHolderLabel(legacy));
    }
    if(!labels.length)labels.push('其他写任务');
    const hint=`等待 ${labels.join('、')} 释放`;
    const tooltip=[];
    if(titles.length)tooltip.push('持锁对话：'+[...new Set(titles)].join('、'));
    else tooltip.push('持锁方：'+labels.join('、'));
    if(paths.length)tooltip.push('重叠路径：'+paths.join('、'));
    return {hint,title:tooltip.join('\n'),routing,labels,paths};
  }
  function queuedRunHint(run, status) {
    if(status!=='queued')return '';
    return subagentQueueInfo(run)?.hint||'';
  }
  // 同一条错误可能包含多个关键词，按顺序取首个匹配的原因。
  const subagentFailureRules=[
    // 只读越权写入会将终态覆写为 failed 并可能拼在原错误后，优先识别避免被核验或拦截类规则吞掉。
    [/只读越权写入|只读模式检测到.*越权|只读子代理触发写工具/i,'readonly_violation','只读越权'],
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
    if(!isFailureRunStatus(visualRunStatus(run)))return null;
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
    const normalized=normalizeRunStatus(status);
    if(isFailureRunStatus(normalized)){
      const label=subagentFailureInfo(run)?.label;
      return label?'失败 · '+label:'失败';
    }
    return ({queued:'排队等锁',running:'运行中',done:'已完成',cancelled:'已取消',interrupted:'已中断'})[normalized]||'未知';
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
    if(status==='queued')return null;
    // 运行中始终保留同一活动行，首个心跳从“准备”切到实测文案时不再插拔节点或撑高卡片。
    if(status==='running'&&!text)return {text:'正在准备执行…',kind:'starting',live:true};
    if(!text)return null;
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
      const queue=status==='queued'?subagentQueueInfo(run):null;
      const hint=escapeHtml([queue?.hint,steerNotice].filter(Boolean).join(' · '));
      const hintTitle=escapeHtml(queue?.title||'');
      const activity=subagentActivityInfo(run,status), activityText=escapeHtml(activity?.text);
      const detail=escapeHtml(failure?.detail);
      // 并行隔离融合记录：仅展示极轻紧凑徽标，不撑宽卡片且不折行。
      const mergeRecord=run?.merge_record&&typeof run.merge_record==='object'?run.merge_record:null;
      const mergeStatus=mergeRecord?String(mergeRecord.status||'pending').trim().toLowerCase():'';
      const mergePill=mergeRecord?`<small class="subagent-merge-pill" data-merge-status="${escapeHtml(mergeStatus)}" data-merge-tone="${subagentMergeStatusTone(mergeStatus)}" title="隔离融合状态：${escapeHtml(subagentMergeStatusLabel(mergeStatus))}">${escapeHtml(subagentMergeStatusLabel(mergeStatus))}</small>`:'';
      const tags=[
        run.round_index>1?`<small class="run-tag">第 ${positive(run.round_index)} 轮</small>`:'',
        run.task_kind==='review'?'<small class="run-tag">只读审查</small>':'',
        effClamped?`<small class="run-tag is-effort-clamped" title="请求思考深度 ${escapeHtml(effortLabelText(effAdj.requested))}，引擎实际生效 ${escapeHtml(effortLabelText(effAdj.effective))}">实效 ${escapeHtml(effortLabelText(effAdj.effective))}</small>`:'',
        replanHit?'<small class="run-tag is-replan">回交主审</small>':'',
        mergePill
      ].join('');
      return `<button type="button" class="subagent-card" data-status="${escapeHtml(status)}" data-subagent-id="${escapeHtml(run.id)}">
      <span class="subagent-card-head"><span class="subagent-card-main"><small class="subagent-level">${subagentLabel(num)}</small> <span class="subagent-card-title"><b>${escapeHtml(run.harness_name||run.harness)}${run.model?' / '+escapeHtml(run.model):''}</b>${subagentCardAccountBadge(run)}</span></span><small class="run-status" data-status="${escapeHtml(status)}"${detail?` title="${detail}"`:''}>${escapeHtml(runStatus(status,run))}</small></span>${tags?`<span class="subagent-card-tags">${tags}</span>`:''}</span>
      <span class="subagent-preview">${escapeHtml((run.task_preview||run.task||'').replace(/^#{1,6}[ \t]+/gm,'').replace(/\*\*(.+?)\*\*/g,'$1').replace(/`+([^`]+)`+/g,'$1'))}</span>${activity?`
      <span class="subagent-activity" data-activity-kind="${escapeHtml(activity.kind)}"${activity.live?' data-live="1"':''} title="${activityText}"><i class="subagent-activity-dot" aria-hidden="true"></i><span class="subagent-activity-text">${activityText}</span></span>`:''}${failure?.showDetail?`
      <span class="subagent-error-hint" title="${detail}">${detail}</span>`:''}
      <span class="subagent-card-foot"><span class="subagent-card-stats">${positive(run.tool_count)} 步工具 <i aria-hidden="true">·</i> ${timelineTime(positive(run.duration_ms))}${run.child_count?` <i aria-hidden="true">·</i> 含 ${positive(run.child_count)} 个下属子代理`:''}</span>${hint?`<small class="subagent-queue-hint"${hintTitle?` title="${hintTitle}"`:''}>${hint}</small>`:''}<svg class="subagent-card-chevron" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m7.5 4.5 5.5 5.5-5.5 5.5"></path></svg></span></button>`;
    }).join('')}</div>`;
  }
  // 卡片实际高度随文案变化，等分坐标会忽略 gap；按真实卡片中线回写 SVG，保证任何宽度都一对一连接。
  function syncSubagentTopologyLines() {
    if (typeof document === 'undefined') return;
    for (const workers of document.querySelectorAll('.subagent-topo-workers')) {
      const svg = workers.querySelector('.subagent-topo-lines');
      const cards = [...workers.querySelectorAll('.subagent-card')];
      if (!svg || cards.length < 2) continue;
      const box = workers.getBoundingClientRect();
      if (!box.height) continue;
      svg.setAttribute('viewBox', '0 0 100 100');
      svg.querySelector('.subagent-topo-trunk')?.setAttribute('d', 'M 0 50 H 30');
      const branches = [...svg.querySelectorAll('.subagent-topo-branch')];
      cards.forEach((card, index) => {
        const rect = card.getBoundingClientRect();
        const y = (rect.top + rect.height / 2 - box.top) / box.height * 100;
        branches[index]?.setAttribute('d', `M 30 50 H 46 C 62 50 56 ${y} 74 ${y} H 100`);
      });
    }
  }
  function scheduleSubagentTopologySync() {
    queueMicrotask(() => {
      syncSubagentTopologyLines();
      requestAnimationFrame(() => syncSubagentTopologyLines());
      // 后台标签页可能暂停 rAF；补两个轻量定时兜底，确保展开/折叠动画结束后仍按真实卡片中线对齐。
      setTimeout(syncSubagentTopologyLines, 60);
      setTimeout(syncSubagentTopologyLines, 180);
    });
    if (typeof window !== 'undefined' && !window.__tailaiTopoSyncBound) {
      window.__tailaiTopoSyncBound = true;
      window.addEventListener('resize', scheduleSubagentTopologySync, { passive: true });
      document.addEventListener('toggle', event => {
        if (event.target.matches?.('.is-subagent-group')) scheduleSubagentTopologySync();
      }, true);
    }
  }
  // 多子代理保持原有卡片与事件合约，只在外层增加「主审 → 并行子代理」拓扑。
  // 单卡不包拓扑容器，避免普通委派被额外层级撑高。
  function renderSubagentTopology(runs, orderMap, msg) {
    const cards = subagentCards(runs, undefined, orderMap);
    if (runs.length < 2) return cards;
    const doneCount = runs.filter(run => visualRunStatus(run) === 'done').length;
    const totalTools = runs.reduce((sum, run) => sum + positive(run?.tool_count), 0);
    const wallMs = subagentBatchWallMs(runs, msg);
    const live = runs.some(run => ['running', 'queued'].includes(visualRunStatus(run)));
    // 连线使用独立坐标空间：主审位于中线，各子任务均匀分布；由后续 CSS 负责三列/手机纵排。
    const height = Math.max(100, runs.length * 24), middle = height / 2;
    const branches = runs.map((run, index) => {
      const y = (index + 0.5) * height / runs.length;
      return `<path class="subagent-topo-branch" data-worker-index="${index}" d="M 30 ${middle} H 46 C 62 ${middle} 56 ${y} 74 ${y} H 100"></path>`;
    }).join('');
    scheduleSubagentTopologySync();
    return `<div class="subagent-topo-card" data-count="${runs.length}">
      <div class="subagent-topo-head"><span class="subagent-topo-title">Subagent 并行委派 · 已完成 ${doneCount}/${runs.length}</span><span class="subagent-topo-meta">${wallMs > 0 ? `总耗时 ${timelineTime(wallMs)} · ` : ''}${totalTools} 步工具 · 点击卡片查看详情</span></div>
      <div class="subagent-topo-canvas">
        <div class="subagent-topo-master"><span class="subagent-topo-role">主审官 / 主会话</span><strong>${live ? '正在协调' : '已协调'} ${runs.length} 个子任务</strong><small>并行执行 · 统一验收</small></div>
        <div class="subagent-topo-workers"><svg class="subagent-topo-lines" viewBox="0 0 100 ${height}" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path class="subagent-topo-trunk" d="M 0 ${middle} H 30"></path>${branches}</svg>${cards}</div>
      </div>
    </div>`;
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
  function renderSubagentBatch(runs, scope, batchIndex, orderMap, msg, view = mainMessageView) {
    const traceKey = `${scope}:subagents${batchIndex ? `_${batchIndex}` : ''}`;
    const autoOpen = subagentBatchNeedsOpen(runs);
    const open = view.traceOpenOverrides.get(traceKey) ?? autoOpen;
    const live = runs.some(run => ['running', 'queued'].includes(visualRunStatus(run)));
    const hasError = runs.some(run => {
      const status = visualRunStatus(run);
      return isFailureRunStatus(status) || status === 'cancelled' || status === 'interrupted';
    });
    return `<details class="trace-item is-subagent-group codex-subagent-group${hasError ? ' has-error' : ''}" data-trace-key="${escapeHtml(traceKey)}" data-subagent-batch="${batchIndex}"${open ? ' open' : ''}><summary>${live ? '<i class="thinking-dot is-tool" aria-hidden="true"></i>' : ''}<span class="worklog-sum-label">${subagentBatchSummary(runs, orderMap, msg)}</span><span class="trace-caret" aria-hidden="true">›</span></summary>${renderSubagentTopology(runs, orderMap, msg)}</details>`;
  }
  const subagentCommandPattern=/(?:tailai|crewdeck)-subagent|modules\.subagent_harness|run_subagent/i;
  const subagentCommandToolName=/(?:^|[\s_-])(?:run_command|exec_command|bash|shell|command)(?:$|[\s_-])|终端|执行命令/i;
  function isSubagentTool(tool) {
    const name=toolName(tool);
    // 普通工具参数里提到“子代理”不等于委派；必须具名、带 run_id，或是真实命令入口。
    return Boolean(tool?.run_id || /子代理|delegate|invoke_subagent|run_subagent|(?:tailai|crewdeck)-subagent/i.test(name) ||
      ((!name || subagentCommandToolName.test(name)) && subagentCommandPattern.test(toolText(tool?.detail))));
  }
  function toolRunId(tool,runs,allowSingle=true) {
    const reportId=/会话[：:]\s*(sa_[\w-]+)/;
    const detail=toolText(tool.detail);
    const id=tool.run_id||toolText(tool.output,true).match(reportId)?.[1]||detail.match(reportId)?.[1];
    if(id)return id;
    if(!runs?.length||!isSubagentTool(tool))return '';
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
    if (subagentCommandPattern.test(command)) return '委派子代理';
    if (/\b(?:pytest|unittest)\b|node\s+--test|npm\s+test/.test(lower)) return `运行测试：${compact(command)}`;
    if (/build_app_js\.mjs|build_.*bundle|npm\s+run\s+build/.test(lower)) return '构建前端产物';
    if (/\bdeploy(?:_[\w-]+)?\.(?:sh|py)\b|(?:^|\/)[\w-]*deploy[\w-]*\.(?:sh|py)\b/.test(lower)) return '执行部署或巡检';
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
    const view = context.view || mainMessageView;
    if (isQuestionToolEvent(tool)) {
      const msg = context?.msg || context?.message || null;
      const pending = msg ? inlinePendingQuestionForMessage(msg, undefined, view) : null;
      const pendingMatches = pending && questionToolMatchesPending(tool, pending);
      if (pendingMatches) return renderPendingQuestionCardHtml(pending, msg, view);
      return renderAnsweredQuestionCardHtml(tool, msg);
    }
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
    const subagent=isSubagentTool(tool);
    const siblingSubagentTools=(context.msg?.tool_events||[]).filter(item=>isSubagentTool(item?.tool||item)).length;
    const runIdFinal=runId||(siblingSubagentTools<=1?toolRunId(tool,context.roots):'');
    if(subagent){
      const run=context.runs?.find(item=>item.id===runIdFinal);
      const cleanLabel=String(run?.harness_name||args.toolSummary||args.description||args.task||title).replace(/\s+/g,' ').trim();
      actionLabel=`已委派子代理 · ${cleanLabel||'子代理'}`;
    }
    const errorBadge=result.exitCode!==null&&result.exitCode!==0?`<small class="exit-bad">exit ${result.exitCode}</small>`:failed?'<small class="exit-bad">失败</small>':'';
    const traceKey=`${context.scope||''}:step${index}`;
    const open=view.traceOpenOverrides.get(traceKey)??false;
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
    return {quota, title, code, hint: reset ? `约 ${reset}后恢复` : '可切换服务或查看配额'};
  }

  function renderErrorCard(msg, cloud, action, index = -1, view = mainMessageView) {
    const raw = String(msg.error_text || '').trim();
    const budget = /可在用量与配额中调整限额/.test(raw);
    const parsed = budget ? null : parseReplyError(raw);
    const auth = /未登录|授权|鉴权|密钥|unauthorized|authentication|api[ _-]?key|401/i.test(raw);
    const retry = cloud && view.capabilities.regen ? action('regen', '重试') : '';
    const authBtn = auth && view.capabilities.auth ? `<button type="button" class="err-act" data-auth-action="${escapeHtml(msg.engine)}">检查授权</button>` : '';
    // 内置引擎遇到 429/额度限制时，提供一键切换备用账号；自定义渠道无账号池。
    // 携带当前轮次所用模型（缺失时回退当前会话同引擎的选中模型），供后端按模型筛选与清桶。
    const switchModel = String(msg.model || '').trim()
      || (String(msg.engine || '') === String(state?.selectedEngine || '') ? String(state?.selectedModel || '').trim() : '');
    const switchBtn = parsed && view.capabilities.switchAccount && !String(msg.engine || '').startsWith('custom_')
      ? `<button type="button" class="err-act is-accent" data-switch-next-acct="${escapeHtml(msg.engine)}" data-switch-next-model="${escapeHtml(switchModel)}" data-regen-idx="${cloud && view.capabilities.regen && Number.isInteger(index) && index >= 0 ? index : ''}">⇄ 切备用号${cloud && view.capabilities.regen ? '并重试' : ''}</button>` : '';
    const actions = budget
      ? `${view.capabilities.usage ? '<button type="button" class="err-act" data-open-usage="1" data-budget-focus="'+escapeHtml(msg.engine)+'">调整费用限额</button>' : ''}${view.capabilities.model ? '<button type="button" class="err-act" data-open-model="1">切换模型</button>' : ''}` : parsed
      ? `${switchBtn}${retry}${authBtn}${view.capabilities.usage ? '<button type="button" class="err-act" data-open-usage="1">查看配额</button>' : ''}${view.capabilities.model ? '<button type="button" class="err-act" data-open-model="1">切换模型</button>' : ''}`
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
  function thinkTranslationKey(msg, view = mainMessageView){
    return `${view.traceScope}_${escapeHtml(msg.id)}:think`;
  }
  function thinkingSourceText(msg){
    const parsed=extractInlineThink(msg.content,msg.thinking);
    const traced=thinkingTraceItems(ensureStageMetrics(msg)).filter(item=>item.kind==='thinking').map(item=>item.text).join('\n');
    return String(parsed.thinking||'').trim() || traced.trim();
  }
  function redrawMessageCard(msg, view = mainMessageView){
    const index=view.messages.indexOf(msg);
    if(index<0||!view.cards.has(msg.id))return;
    view.cards.get(msg.id).sig=null;
    updateCard(msg,index,null,view);
  }
  async function requestThinkTranslation(msg,{silent=true}={}, view = mainMessageView){
    const key=thinkTranslationKey(msg,view),cached=state.thinkTranslations.get(key);
    if(cached?.text||cached?.alreadyZh||state.thinkTranslatePending.has(key))return;
    const text=thinkingSourceText(msg);
    if(!text)return;
    state.thinkTranslatePending.add(key);
    try{
      const res=await apiFetch('/api/cli-powertools/translate-thinking',{method:'POST',body:JSON.stringify({text})});
      if(res?.already_zh){setBoundedMap(state.thinkTranslations,key,{alreadyZh:true},100);if(!silent)showToast('当前思考内容已是中文');return;}
      if(res?.ok&&res.translated){
        setBoundedMap(state.thinkTranslations,key,{text:res.translated,show:true},100);
        redrawMessageCard(msg,view);
      }else if(!silent)showToast(res?.error||'翻译失败');
    }catch(err){
      if(!silent)showToast(err.message||'翻译失败');
    }finally{
      state.thinkTranslatePending.delete(key);
    }
  }
  async function toggleThinkTranslation(msgId, view = mainMessageView){
    const msg=view.messages.find(item=>String(item.id)===String(msgId));
    if(!msg)return;
    const key=thinkTranslationKey(msg,view),cached=state.thinkTranslations.get(key);
    if(cached?.text){cached.show=!cached.show;redrawMessageCard(msg,view);return;}
    if(cached?.alreadyZh){showToast('当前思考内容已是中文');return;}
    // 手动点击时不静默，失败要给出明确提示。
    await requestThinkTranslation(msg,{silent:false},view);
  }
  function maybeAutoTranslateThink(msg, view = mainMessageView){
    if(!state.uiPrefs.auto_translate_thinking||!msg)return;
    const text=thinkingSourceText(msg);
    if(!text)return;
    // 中文占比已较高时不自动请求，避免无意义的翻译往返。
    const han=(text.match(/[\u4e00-\u9fff]/g)||[]).length;
    if(han/Math.max(1,text.length)>0.2)return;
    void requestThinkTranslation(msg,{silent:true},view);
  }

  // 思考摘要：流式仅认已闭合显式标题，历史消息仍兼容末行短句。
  function extractThinkingHeadline(text, streaming = false) {
    const source = String(text || '').replace(/\r/g, '');
    const clean = value => String(value || '').replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
    const bold = [...source.matchAll(/\*\*([^\n*]{2,80})\*\*/g)].map(match => clean(match[1])).filter(Boolean);
    if (bold.length) return bold.at(-1);
    // 井号标题必须已带换行，避免流式尾行每蹦一字就改写摘要宽度。
    const headingPattern = streaming ? /^ {0,3}#{1,6}\s+([^\n]+)\n/gm : /^ {0,3}#{1,6}\s+(.+)$/gm;
    const heading = [...source.matchAll(headingPattern)].map(match => clean(match[1])).filter(value => value && value.length <= 80);
    if (heading.length) return heading.at(-1);
    if (streaming) return '';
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
  // 提问工具/轨迹匹配与归档原语统一在 00_state_markdown.js，跨事件与渲染路径共用。
  function questionToolMatchesPending(tool, pending) {
    if (!questionToolCanCarryPending(tool, pending)) return false;
    const toolId = String(tool?.id ?? '').trim();
    const pendingToolId = String(pending?.tool_id ?? '').trim();
    const toolQuestionId = questionSourceId(tool);
    return Boolean((pendingToolId && toolId === pendingToolId) || (toolQuestionId && pendingQuestionIds(pending).has(toolQuestionId)));
  }
  function questionTraceItemMatchesPending(item, pending) {
    if (!questionTraceItemCanCarryPending(item, pending)) return false;
    const itemQuestionId = questionSourceId(item, true);
    const pendingToolId = String(pending?.tool_id ?? '').trim();
    return pendingQuestionIds(pending).has(itemQuestionId)
      || Boolean(pendingToolId && String(item.tool_id ?? '').trim() === pendingToolId);
  }
  function questionTraceCoversTool(item, tool) {
    if (item?.kind !== 'question' || !isQuestionToolEvent(tool)) return false;
    const itemToolId = String(item.tool_id ?? '').trim();
    const toolId = String(tool?.id ?? '').trim();
    if (itemToolId && toolId && itemToolId === toolId) return true;
    const itemQuestionId = questionSourceId(item, true);
    const toolQuestionId = questionSourceId(tool);
    return Boolean(itemQuestionId && toolQuestionId && itemQuestionId === toolQuestionId);
  }
  // 提问标识在工具、轨迹与本地兜底项中的字段名略有差异，统一取值后判重。
  function inlineQuestionSourceId(source) {
    return String(source?.question_resolution?.question_id ?? source?.question_id ?? source?.id ?? '').trim();
  }
  function inlineQuestionTextSignature(source) {
    return fallbackQuestionList(source).map(question => String(question.question || question.title || question.prompt || question.label || '')
      .replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  }
  function inlineAnsweredQuestionCovered(item, msg) {
    if (!item) return false;
    const itemId = inlineQuestionSourceId(item);
    const itemToolId = String(item.tool_id ?? '').trim();
    const itemSignature = inlineQuestionTextSignature(item);
    const tools = (msg?.tool_events || []).filter(isQuestionToolEvent);
    return tools.some(tool => {
      if (itemId && itemId === inlineQuestionSourceId(tool)) return true;
      if (itemToolId && itemToolId === String(tool.id ?? '').trim()) return true;
      const signature = inlineQuestionTextSignature(tool);
      const completed = Boolean(tool.question_resolution) || ['done', 'completed', 'success', 'cancelled', 'canceled', 'skipped'].includes(String(tool.status || '').toLowerCase());
      // 多轮提问可能复用完全相同的问题文案；双方都有明确 question_id 时不得仅凭文案判重。
      if (itemId && inlineQuestionSourceId(tool)) return false;
      return Boolean(completed && itemSignature && signature && itemSignature === signature);
    }) || (msg?.stage_metrics?.trace_stream || []).some(traceItem => traceItem?.kind === 'question'
      && Boolean(itemId) && itemId === String(traceItem.question_id ?? traceItem.id ?? '').trim());
  }
  function uncoveredInlineAnsweredQuestionItems(msg) {
    return inlineAnsweredQuestionItems(msg).filter(item => !inlineAnsweredQuestionCovered(item, msg));
  }
  // 真实工具或轨迹到达后移除本地兜底，避免同一提问以无耗时卡片重复归档。
  function pruneInlineAnsweredQuestions(msg) {
    if (!Array.isArray(msg?._inlineAnsweredQuestions)) return false;
    const remaining = uncoveredInlineAnsweredQuestionItems(msg);
    if (remaining.length === msg._inlineAnsweredQuestions.length) return false;
    if (remaining.length) msg._inlineAnsweredQuestions = remaining;
    else delete msg._inlineAnsweredQuestions;
    return true;
  }
  function activeThreadForInlineQuestions(view = mainMessageView) {
    if (view.sessionId) return null;
    if (view.thread && (!view.threadId || String(view.thread.id) === String(view.threadId))) return view.thread;
    return view === mainMessageView ? state.threads?.find(item => String(item.id) === String(view.threadId)) || null : null;
  }
  function inlinePendingOwnerIndex(messages, pending) {
    const owner = findQuestionOwnerMessage(messages, pending);
    return owner ? messages.indexOf(owner) : -1;
  }
  function inlinePendingQuestionForMessage(msg, index, view = mainMessageView) {
    if (!msg || msg.role !== 'assistant') return null;
    const thread = activeThreadForInlineQuestions(view);
    const pending = (thread && typeof thread.pending_question === 'object' && thread.pending_question)
      || (msg.awaiting_input && msg.pending_question && typeof msg.pending_question === 'object' ? msg.pending_question : null);
    if (!pending) return null;
    const messages = view.messages || [];
    const ownerIndex = inlinePendingOwnerIndex(messages, pending);
    if (ownerIndex < 0) return null;
    let msgIndex = Number.isInteger(index) ? index : messages.indexOf(msg);
    if (msgIndex < 0 && messages.at(-1) === msg) msgIndex = messages.length - 1;
    return msgIndex >= 0 && msgIndex === ownerIndex ? pending : null;
  }
  function inlineQuestionCount(pending) {
    const count = Array.isArray(pending?.questions) ? pending.questions.length : Number(pending?.pending_question_count || 0);
    return count > 0 ? count : 1;
  }
  // 本地提交/跳过但消息缺少提问工具事件时，仍保留已答卡片数据供思考框内原位归档。
  function inlineAnsweredQuestionItems(msg) {
    return Array.isArray(msg?._inlineAnsweredQuestions) ? msg._inlineAnsweredQuestions.filter(Boolean) : [];
  }
  function hasRunningSubagent(msg) {
    // 只有流式轮次内的运行中子代理才强制展开思考框，已完成轮次即使残留运行状态也按默认规则收起。
    if (msg?.status !== 'streaming') return false;
    return Boolean((msg?.subagent_runs || []).some(run => ['running', 'queued'].includes(visualRunStatus(run))));
  }
  function hasSubagentActivity(msg) {
    // 本轮只要出现过子代理，plan 与多批次子代理切换间隙也保持思考展开，避免状态机震荡。
    if (msg?.status !== 'streaming') return false;
    return Boolean((Array.isArray(msg?.subagent_runs) && msg.subagent_runs.length > 0) ||
      (msg?.tool_events || []).some(item => { const t = item?.tool || item; return t && isSubagentTool(t); }));
  }
  function inlineQuestionApi() {
    return typeof window !== 'undefined' && window.TailAIInteractiveQuestions ? window.TailAIInteractiveQuestions : null;
  }
  function fallbackQuestionList(source) {
    const candidates = [
      source?.question_resolution?.questions, source?.questions, source?.question,
      parseToolJson(source?.detail)?.questions, parseToolJson(source?.input)?.questions,
      parseToolJson(source?.arguments)?.questions, parseToolJson(source?.args)?.questions,
    ];
    const list = candidates.find(Array.isArray);
    return Array.isArray(list) ? list.filter(item => item && typeof item === 'object') : [];
  }
  function fallbackAnsweredQuestionCard(itemOrTool, msg) {
    const resolution = itemOrTool?.question_resolution && typeof itemOrTool.question_resolution === 'object' ? itemOrTool.question_resolution : null;
    const detailObj = parseToolJson(itemOrTool?.detail) || {};
    const outputObj = parseToolJson(itemOrTool?.output) || {};
    const action = String(resolution?.action || itemOrTool?.action || itemOrTool?.status || '').toLowerCase();
    const skipped = ['skip', 'skipped', 'decline', 'cancel', 'cancelled', 'canceled'].includes(action);
    const questions = fallbackQuestionList(itemOrTool);
    const answers = resolution?.answers && typeof resolution.answers === 'object' ? resolution.answers
      : (outputObj.answers && typeof outputObj.answers === 'object' ? outputObj.answers : null);
    const note = String(resolution?.note ?? detailObj.note ?? '').trim();
    let title = String(resolution?.title || detailObj.title || detailObj.message || itemOrTool?.question_title || '').trim();
    if (/^(?:Tool:\s*)?(?:ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation)$/i.test(title)) title = '';
    const durationMs = Number(resolution?.duration_ms ?? itemOrTool?.duration_ms ?? 0);
    const durationText = durationMs > 0 ? (durationMs < 1000 ? `${Math.round(durationMs)} ms` : durationMs < 60000 ? `${Math.round(durationMs / 100) / 10} 秒` : `${Math.floor(durationMs / 60000)} 分`) : '';
    const rows = questions.map((question, idx) => {
      const text = String(question.question || question.title || question.prompt || question.label || '请选择或填写回复');
      const qId = String(question.id ?? question.question_id ?? ('q-' + (idx + 1)));
      const rawAnswer = answers ? (answers[qId] ?? answers[text] ?? answers[String(idx)]) : null;
      const selected = Array.isArray(rawAnswer?.selected) ? rawAnswer.selected : (Array.isArray(rawAnswer) ? rawAnswer : rawAnswer ? [rawAnswer] : []);
      const otherText = String(rawAnswer?.other_text ?? rawAnswer?.text ?? rawAnswer?.note ?? '').trim();
      const selectedLabels = selected.map(value => {
        const option = (question.options || []).find(opt => opt === value || opt?.value === value || opt?.label === value || opt?.text === value);
        const label = option && typeof option === 'object' ? (option.label ?? option.text ?? option.value) : option;
        return String(label ?? value);
      });
      const hasAnswer = selectedLabels.length > 0 || Boolean(otherText);
      const options = (Array.isArray(question.options) ? question.options : []).map(option => {
        const raw = option && typeof option === 'object' ? (option.label ?? option.text ?? option.value ?? '') : String(option ?? '');
        const clean = String(raw).replace(/^\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\])\s*/i, '').replace(/\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\])\s*$/i, '').trim();
        const recommended = Boolean(option && typeof option === 'object' && (option.recommended || option.is_recommended)) || /recommended|推荐/i.test(String(raw));
        const isSelected = selected.some(value => value === option || (option && typeof option==='object' && (option.value === value || option.label === value)));
        return `<span class="iq-answered-option${isSelected ? ' is-selected' : ''}">${escapeHtml(clean)}${recommended ? '<span class="iq-recommend">推荐</span>' : ''}</span>`;
      }).join('');
      const answerHtml = hasAnswer
        ? `<div class="iq-answered-answer"><span class="iq-answered-label">已选</span><span class="iq-answered-values">${selectedLabels.length ? selectedLabels.map(label => `<span class="iq-answered-chip">${escapeHtml(label)}</span>`).join('') : '<span class="iq-answered-chip">未选择选项</span>'}</span></div>${otherText ? `<div class="iq-answered-note-wrap"><span class="iq-answered-label">补充说明</span><span class="iq-answered-note">${escapeHtml(otherText)}</span></div>` : ''}`
        : `<div class="iq-answered-options">${options || '<span class="iq-answered-empty">未记录选项</span>'}</div>`;
      return `<div class="iq-answered-question" data-question-id="${escapeHtml(qId)}"><div class="iq-answered-q-title"><span class="iq-question-index">第 ${idx + 1} 题</span>${escapeHtml(text)}</div>${answerHtml}${note && !otherText ? `<div class="iq-answered-note-wrap"><span class="iq-answered-label">备注</span><span class="iq-answered-note">${escapeHtml(note)}</span></div>` : ''}</div>`;
    }).join('');
    const id = resolution?.question_id ?? resolution?.id ?? itemOrTool?.question_id ?? itemOrTool?.id ?? '';
    return `<section class="inline-question-card is-answered" data-inline-question-id="${escapeHtml(String(id))}" data-inline-question-kind="answered" data-question-status="${skipped ? 'skipped' : 'answered'}"><div class="iq-card-head"><span class="iq-card-kicker">交互提问</span>${title ? `<span class="iq-card-title">${escapeHtml(title)}</span>` : ''}<span class="iq-card-status ${skipped ? 'is-skipped' : 'is-answered'}">${skipped ? '已跳过' : '已回答'}${durationText ? ` · ${escapeHtml(durationText)}` : ''}</span></div><div class="iq-answered-list">${rows || '<div class="iq-answered-empty">已完成该提问</div>'}</div></section>`;
  }
  function fallbackPendingQuestionCard(pending, msg) {
    const questions = Array.isArray(pending?.questions) ? pending.questions : [];
    const title = String(pending?.title || pending?.message || '需要你的选择');
    const rows = questions.map((question, idx) => `<div class="iq-answered-question"><div class="iq-answered-q-title"><span class="iq-question-index">第 ${idx + 1} 题</span>${escapeHtml(String(question?.question || question?.title || question?.prompt || '请选择或填写回复'))}</div></div>`).join('');
    return `<section class="inline-question-card is-pending" data-inline-question-id="${escapeHtml(String(pending?.id ?? pending?.question_id ?? ''))}" data-inline-question-kind="pending" data-msg-id="${escapeHtml(String(msg?.id ?? ''))}"><div class="iq-card-head"><span class="iq-card-kicker">待你回答</span><span class="iq-card-title">${escapeHtml(title)}</span><span class="iq-card-status">待回答 · ${questions.length || 1} 题</span></div><div class="iq-answered-list">${rows}</div></section>`;
  }
  function renderPendingQuestionCardHtml(pending, msg, view = mainMessageView) {
    const api = inlineQuestionApi();
    const threadId = view?.threadId || view?.thread?.id || pending?.thread_id || '';
    if (api && typeof api.renderInlinePendingQuestionCard === 'function') return api.renderInlinePendingQuestionCard(pending, msg, threadId, view?.viewId);
    return fallbackPendingQuestionCard(pending, msg);
  }
  function renderAnsweredQuestionCardHtml(itemOrTool, msg) {
    const api = inlineQuestionApi();
    if (api && typeof api.renderInlineAnsweredQuestionCard === 'function') return api.renderInlineAnsweredQuestionCard(itemOrTool, msg);
    return fallbackAnsweredQuestionCard(itemOrTool, msg);
  }
  function isPlanToolEvent(tool) {
    const name=toolName(tool);
    if(/^update_focus$/i.test(name)&&!toolResult(tool.output).text.trim())return false;
    if(!/^(update_steps|TodoWrite)$/i.test(name)&&typeof tool.detail!=='object'&&!/"(?:steps|todos)"\s*:/.test(tool.detail||''))return false;
    const args=parseToolJson(tool.detail)||{};
    const list=args.steps??args.todos??(parseToolJson(tool.output)||{}).steps;
    return Array.isArray(list)&&list.some(item=>typeof item==='string'?item.trim():String(item?.content||item?.step||item?.title||item?.description||item?.name||'').trim());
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
      const commentary=String(trace[lastCommIdx]?.text||'').trim();
      const normalize=text=>String(text||'').replace(/\s+/g,' ').trim();
      const normalizedRaw=normalize(raw),normalizedCommentary=normalize(commentary);
      // 只屏蔽完全一致或正文仍是 commentary 前缀的未分叉残留；包含关系会把已分叉的新正文误藏。
      const matched=commentary===raw||normalizedCommentary===normalizedRaw||
        (normalizedRaw.length>=6&&normalizedCommentary.startsWith(normalizedRaw));
      if(matched)return '';
    }
    return rawBody;
  }
  // 空白归一化：提问前说明与正文拼接处的换行差异不影响前缀包含判定。
  function normBriefText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }
  // 按空白归一化结果定位原始文本中被消费的结束偏移，保留剩余正文原有格式。
  function consumeNormalizedPrefix(text, normalizedPrefix) {
    const source = String(text ?? '');
    const target = String(normalizedPrefix ?? '');
    if (!target) return null;
    const chars = [], ends = [];
    let pendingSpace = false, started = false;
    for (let index = 0; index < source.length; index++) {
      const ch = source[index];
      if (/\s/.test(ch)) {
        if (started) pendingSpace = true;
        continue;
      }
      if (pendingSpace) { chars.push(' '); ends.push(index); pendingSpace = false; }
      chars.push(ch); ends.push(index + 1); started = true;
    }
    if (chars.join('').startsWith(target)) return ends[target.length - 1] ?? source.length;
    return null;
  }
  // 正文头部剥离已归档的提问前说明：兼容旧历史数据里后端未剥离的正文，全部为说明时返回空串。
  function stripPrependedQuestionBriefs(rawBody, traceItems) {
    let remain = String(rawBody ?? '');
    if (!normBriefText(remain)) return '';
    const briefs = (Array.isArray(traceItems) ? traceItems : [])
      .filter(item => item?.kind === 'commentary' && item?.question_brief === true && normBriefText(item.text))
      .map(item => normBriefText(item.text));
    if (!briefs.length) return remain;
    let changed = false;
    for (const brief of briefs) {
      if (!normBriefText(remain)) return '';
      const end = consumeNormalizedPrefix(remain, brief);
      if (end === null) continue;
      remain = remain.slice(end).replace(/^\s+/, '');
      changed = true;
    }
    return changed ? remain.trim() : remain;
  }
  // 收集本轮所有已归档提问前说明，仅用于流式签名感知说明变化，不再前置到框外正文。
  function collectQuestionBriefCommentaries(msg, sm) {
    return segmentTraceItems(sm)
      .filter(item => item?.kind === 'commentary' && item?.question_brief === true && String(item.text || '').trim())
      .map(item => ({ item, text: String(item.text).trim() }));
  }
  function effectiveStreamBody(msg, sm, rawBody, index) {
    const resolved = resolveNonPromotedStreamBody(msg, sm, rawBody);
    const stripped = stripPrependedQuestionBriefs(resolved, segmentTraceItems(sm));
    return normBriefText(stripped) ? stripped : '';
  }
  // 引擎先以 content 吐出阶段汇报，后续工具到达才归档为 commentary；实测 commentary p99≈738、p95≈404 字，
  // 而最终回复 p50≈2029 字，故以 480 字作为流式正文晋升阈值，避免把短暂过程汇报当成正式回复。
  const PROVISIONAL_BODY_PROMOTE_CHARS = 480;
  // 晋升状态按“本段开始前 commentary 条数”分段；archive 后 content 清空即进入新段，整卡 morph 不会丢失粘滞状态。
  const provisionalBodySegments = new WeakMap();
  let nextThinkingBodyRoundKey = 1;
  function newThinkingBodyRoundKey() { return `round-${nextThinkingBodyRoundKey++}`; }
  function streamBodyState(msg, sm, rawBody, index) {
    const resolved = effectiveStreamBody(msg, sm, rawBody, index);
    const segmentKey = segmentTraceItems(sm).filter(item => item?.kind === 'commentary').length;
    // 消息对象切换天然隔离；同消息结束/re-streaming 或轮次标识变化才是明确的新轮次。
    const turnId = String(msg.turn_id ?? msg.turnId ?? msg.active_turn_id ?? msg.activeTurnId ?? msg.request_id ?? '');
    let segment = provisionalBodySegments.get(msg);
    if (msg?.status !== 'streaming') {
      if (segment) segment.status = msg?.status;
      return {body: resolved, provisionalBody: '', promoted: true, segmentKey: null, roundKey: segment?.roundKey || ''};
    }
    const newRound = segment && (segment.status !== 'streaming' || Boolean(turnId && segment.turnId !== turnId));
    if (!segment || newRound || (!segment.promoted && segment.key !== segmentKey)) {
      segment = {key: segmentKey, promoted: false, status: 'streaming', turnId,
        roundKey: !segment || newRound ? newThinkingBodyRoundKey() : segment.roundKey};
      provisionalBodySegments.set(msg, segment);
    } else {
      // 迟到 commentary 只增长段号，不得把已晋升正文打回 provisional，避免正文与思考区往返迁移。
      segment.key = segmentKey;
      segment.status = 'streaming';
      segment.turnId = turnId;
    }
    if (normBriefText(resolved).length >= PROVISIONAL_BODY_PROMOTE_CHARS || /^\s*```/.test(resolved)) segment.promoted = true;
    return {
      body: segment.promoted ? resolved : '',
      provisionalBody: segment.promoted ? '' : resolved,
      promoted: segment.promoted,
      segmentKey,
      roundKey: segment.roundKey,
    };
  }
  function promotedStreamBody(msg, sm, rawBody, index) {
    return streamBodyState(msg, sm, rawBody, index).body;
  }
  function provisionalStreamBody(msg, sm, rawBody, index) {
    return streamBodyState(msg, sm, rawBody, index).provisionalBody;
  }
  function latestProvisionalSentence(text) {
    // 摘要按纯文本显示：先把链接（含尚未写完的）收成标签，去掉行首块标记与强调符号，避免露出 Markdown 原文。
    const source = String(text || '')
      .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)?/g, '$1')
      .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/gm, '')
      .replace(/\*\*|__|\x60/g, '')
      .trim();
    if (!source) return '';
    const sentences = source.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [source];
    const latest = String(sentences.at(-1) || source).trim();
    return latest.length > 80 ? `…${latest.slice(-79)}` : latest;
  }
  function renderWorklogCommentaryRow(text, cacheKey, live, provisional, view = mainMessageView) {
    return `<div class="worklog-step is-commentary" data-worklog-kind="commentary"${provisional ? ' data-provisional-commentary="1"' : ''}><div class="worklog-commentary-text md-prose">${worklogRenderMd(String(text || ''), cacheKey, live, view)}</div></div>`;
  }
  // 轨迹内容签名只描述条目与文本；对外 traceStreamSig 另保留耗时契约。
  // 流式帧通常复用同一 trace 数组与条目对象：数组级 WeakMap 短路重复哈希/JSON 序列化，
  // 条目级缓存供新数组复用旧条目；仍逐项核对 id/kind/text，保留中段改写检测能力。
  const thinkingTraceArrayCache = new WeakMap();
  const thinkingTraceEntryCache = new WeakMap();
  function thinkingTraceContentSignature(sm) {
    const trace = thinkingTraceItems(sm);
    const textSig = text => {
      const source = String(text || '');
      let hash = 0x811c9dc5;
      for (let index = 0; index < source.length; index++) {
        hash ^= source.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }
      return `${source.length}:${(hash >>> 0).toString(36)}:${source.slice(0, 12)}:${source.slice(-12)}`;
    };
    const entrySig = item => {
      const source = String(item?.text || '');
      let cached = item && typeof item === 'object' ? thinkingTraceEntryCache.get(item) : null;
      if (!cached || cached.id !== item?.id || cached.kind !== item?.kind || cached.text !== source) {
        cached = {id: item?.id, kind: item?.kind, text: source, sig: textSig(source)};
        if (item && typeof item === 'object') thinkingTraceEntryCache.set(item, cached);
      }
      return cached;
    };
    const cachedArray = thinkingTraceArrayCache.get(trace);
    if (cachedArray && cachedArray.length === trace.length) {
      let unchanged = true;
      for (let index = 0; index < trace.length; index++) {
        const item = trace[index], cached = cachedArray.entries[index];
        const source = String(item?.text || '');
        if (cached.item !== item || cached.id !== item?.id || cached.kind !== item?.kind || cached.text !== source) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return cachedArray.signature;
    }
    const entries = trace.map(item => {
      const cached = entrySig(item);
      return {item, id: cached.id, kind: cached.kind, text: cached.text, sig: cached.sig};
    });
    const signature = JSON.stringify(entries.map(entry => [entry.id ?? '', entry.kind ?? '', entry.sig]));
    thinkingTraceArrayCache.set(trace, {length: trace.length, entries, signature});
    return signature;
  }
  // 兼容既有调用/测试：完整轨迹签名仍感知耗时；thinkSig 只使用上面的无耗时内容签名。
  function thinkingTraceSignature(sm) {
    return `${thinkingDurationMs(null, sm)}:${thinkingTraceContentSignature(sm)}`;
  }
  // streamCardMeta 的对外字段保留旧版“长度:尾类型:尾文本长度:耗时”契约。
  function thinkingTraceStreamSignature(sm) {
    const trace = thinkingTraceItems(sm), tail = trace.at(-1);
    return `${trace.length}:${tail?.kind || ''}:${String(tail?.text || '').length}:${thinkingDurationMs(null, sm)}`;
  }
  function liveThinkingPhase(msg, sm, body, tools = msg.tool_events || [], view = mainMessageView) {
    const events = tools.map(item => item.tool || item);
    // 运行中工具优先级最高，避免工具输出阶段仍显示“正在思考”。
    if (events.some(tool => tool.status === 'running')) return 'tools';
    const phase = msg._livePhase || sm?.current_phase;
    // 服务端可能先把阶段汇报标成 answer/connecting；只要正文尚未晋升，就仍按思考/汇报阶段处理。
    const provisional = !String(body || '').trim() && msg?.status === 'streaming'
      ? provisionalStreamBody(msg, sm, extractInlineThink(msg.content, msg.thinking).content, view.messages.indexOf(msg)) : '';
    if (provisional && phase !== 'tools') return 'thinking';
    if (phase === 'connecting') return 'connecting';
    if (phase === 'tools' && events.length) return 'tools';
    if (phase === 'answer' || String(body || '').trim()) return 'answer';
    if (phase === 'thinking' || msg.thinking || thinkingTraceItems(sm).length) return 'thinking';
    if (events.length) return 'tools';
    return 'connecting';
  }
  function thinkingWaitingElapsedMs(msg, sm) {
    const liveMs = Number(msg?._liveElapsedMs);
    if (Number.isFinite(liveMs) && liveMs >= 0) return liveMs;
    const createdMs = positive(msg?.created_at) ? Number(msg.created_at) * 1000 : 0;
    if (createdMs > 0) return Math.max(0, Date.now() - createdMs);
    return positive(msg?.duration_ms);
  }
  function hasInterleavedProcess(msg, sm) {
    return Boolean((Array.isArray(msg?.tool_events) && msg.tool_events.length > 0) ||
      (Array.isArray(msg?.subagent_runs) && msg.subagent_runs.length > 0) ||
      segmentTraceItems(sm).some(item => item.kind === 'tool' || item.kind === 'commentary' || item.kind === 'steer'));
  }
  // 每个消息视图懒持有一个折叠控制器；模块求值早于 21 号状态源，不能在视图创建时提前访问其注册表。
  function thinkingFoldControllerFor(view = mainMessageView) {
    if (!view.thinkingFoldController) {
      view.thinkingFoldController = createThinkingFoldController({
        getScroller: () => view.scroller || (view === mainMessageView ? $('chatScroll') : null),
        isFollowing: () => view === mainMessageView ? follow :
          (typeof view.scrollHooks?.isFollowing === 'function' ? view.scrollHooks.isFollowing() : true),
        commitScrollBottom: () => {
          if (view === mainMessageView) commitScrollBottomNow();
          else view.scrollHooks?.commitScrollBottom?.();
        },
        reducedMotion: motionReduced,
      });
    }
    return view.thinkingFoldController;
  }
  function computeThinkingViewState(msg, sm, body, seg, index, view = mainMessageView, roundKey = '') {
    const traceKey = worklogTraceScope(msg, seg.segIndex ?? 0, view);
    const pendingQuestion = Boolean(inlinePendingQuestionForMessage(msg, index, view)) && (seg.final ?? true);
    return thinkingViewState({
      status: msg.status,
      displayMode: getThinkingDisplayMode(),
      declaredPhase: msg._livePhase || sm?.current_phase,
      phase: liveThinkingPhase(msg, sm, body, msg.tool_events || [], view),
      hasBody: Boolean(String(body || '').trim()),
      bodyPromoted: true,
      segPending: pendingQuestion,
      pendingQuestion,
      awaiting: isMessageAwaitingInput(msg, index, view),
      // 已归档提问且仍只有临时汇报时让位；正式正文或真实工具到达后恢复旧展开规则。
      answeredQuestionOnly: inlineAnsweredQuestionItems(msg).length > 0 &&
        !hasInterleavedProcess(msg, sm) && !String(body || '').trim(),
      hasRunningSubagent: hasRunningSubagent(msg),
      hasSubagent: hasSubagentActivity(msg),
      isPlanTurn: splitTraceTools(msg?.tool_events || []).plan.length > 0,
      closedBySteer: seg.closedBySteer === true,
      closedBySubagent: seg.closedBySubagent === true,
      hasInterleavedProcess: hasInterleavedProcess(msg, sm),
      hasLiveSubagentExclusion: hasLiveSubagentViewportExclusion(msg, seg),
      userOverride: view.traceOpenOverrides.get(traceKey),
      foldCommitted: thinkingFoldControllerFor(view).hasCommitted(traceKey, roundKey),
    });
  }
  // 同一帧内每个思考段只调用一次状态源；整卡、局部槽与折叠入口共享这份结果。
  function buildThinkingViewContext(msg, sm, parsed, index, view = mainMessageView, bodyState = null) {
    const resolvedBodyState = bodyState || streamBodyState(msg, sm, parsed.content, index);
    const segments = buildTurnSegments(msg, sm, parsed, view);
    const states = new Map();
    for (const seg of segments) {
      if (seg.type !== 'worklog') continue;
      states.set(seg.segIndex, computeThinkingViewState(msg, sm, resolvedBodyState.body, seg, index, view, resolvedBodyState.roundKey));
    }
    return {bodyState: resolvedBodyState, segments, states};
  }
  function hasLiveSubagentViewportExclusion(msg, seg) {
    // 子代理拓扑必须自然舒展；工具已发起但 run 尚未回填时也不能短暂闪回内滚动视窗。
    return Boolean((Array.isArray(msg?.subagent_runs) && msg.subagent_runs.length > 0) || seg?.inlineSubagentBatches?.length ||
      (msg?.tool_events || []).some(item => { const tool = item?.tool || item; return tool && isSubagentTool(tool); }));
  }
  function thinkingHeadline(msg, sm, parsed) {
    const source = parsed?.thinking || msg.thinking || thinkingTraceItems(sm).filter(item => item.kind === 'thinking').map(item => item.text).join('\n');
    // 流式摘要不采用服务端动态 headline，避免普通尾行随吐字撑宽又闪退。
    if (msg.status === 'streaming') return extractThinkingHeadline(source, true);
    return cleanThinkingHeadline(sm?.thinking_headline) || extractThinkingHeadline(source);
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
  // 已完成轮次把过程噪声压成单行；流式与待回答轮次绝不走此分支，实时状态栏仍可见。
  function completedTraceTurnSummary(msg, sm, parsed, seg = {}, view = mainMessageView) {
    if (msg?.status !== 'done' || inlinePendingQuestionForMessage(msg, undefined, view)) return '';
    const trace = seg.items || segmentTraceItems(sm);
    const thinkingText = trace.filter(item => item.kind === 'thinking').map(item => String(item.text || '')).join('\n') || (!trace.length ? parsed?.thinking : '');
    const hasThinking = Boolean(String(thinkingText || '').trim() || (msg.trace_deferred && (msg.has_thinking || positive(msg.thinking_chars))));
    const events = splitTraceTools(msg?.tool_events || []).events;
    const traceToolIds = new Set(trace.filter(item => item.kind === 'tool').map(item => String(item.tool_id)).filter(Boolean));
    const toolCount = msg.trace_deferred ? positive(msg.tool_count) : (traceToolIds.size || ((seg.final ?? true) ? events.length : 0));
    if (!hasThinking && !toolCount) return '';
    const spanMs = worklogSpanMs(msg, sm, seg);
    const parts = [];
    if (spanMs > 0) parts.push(`已处理 ${fmtThinkDuration(spanMs)}`);
    if (toolCount) parts.push(`${toolCount} 个工具`);
    if (!parts.length) return '';
    return `<span class="worklog-sum-label trace-turn-summary">${parts.join(' · ')}</span>`;
  }
  function thinkingSummary(msg, sm, parsed, segOpts={}, view = mainMessageView, includeDuration = false) {
    const msgIndex = segOpts.msgIndex ?? view.messages.indexOf(msg);
    const bodyState = streamBodyState(msg, sm, parsed.content, msgIndex);
    const phase = liveThinkingPhase(msg, sm, bodyState.body, msg.tool_events, view);
    const headline = thinkingHeadline(msg, sm, parsed);
    const spanMs=worklogSpanMs(msg,sm,segOpts);
    const duration=spanMs || (!segOpts.segIndex && !segOpts.closedBySteer && !segOpts.closedBySubagent && !segOpts.afterSubagent ? thinkingDurationMs(msg,sm) : 0);
    const suffix=includeDuration&&duration?` · ${fmtThinkDuration(duration)}`:'';
    const items=segOpts.items||segmentTraceItems(sm);
    const ids=new Set(items.filter(item=>item.kind==='tool').map(item=>String(item.tool_id)));
    const chars = msg.trace_deferred ? positive(msg.thinking_chars)||parsed.thinking.length : parsed.thinking.length;
    const toolCount = msg.trace_deferred ? positive(msg.tool_count) : ids.size || splitTraceTools(msg.tool_events || []).events.length;
    const wrap = (icon, text) => `${icon}<span class="worklog-sum-text">${text}${suffix}</span>`;
    const pendingQuestion = inlinePendingQuestionForMessage(msg, segOpts.msgIndex, view);
    if (pendingQuestion && segOpts.final !== false) {
      return wrap('<i class="thinking-dot is-awaiting"></i>', `待你回答 · ${inlineQuestionCount(pendingQuestion)} 题`);
    }
    const allRoots = (msg.subagent_runs || []).filter(run => !run.parent_run_id);
    const activeRuns = allRoots.filter(run => ['running', 'queued'].includes(visualRunStatus(run)));
    if (activeRuns.length) {
      const subLabel = activeRuns.length === 1
        ? `正在运行子代理（${escapeHtml(String(activeRuns[0].harness_name || activeRuns[0].harness || '子代理'))}）`
        : `正在运行 ${activeRuns.length} 个子代理`;
      return wrap('<i class="thinking-dot is-tool"></i>', subLabel);
    }
    if (allRoots.length && segOpts.final !== false) {
      const rootOrder = new Map(allRoots.map((run, idx) => [String(run.id), idx + 1]));
      const subSummary = subagentBatchSummary(allRoots, rootOrder, msg);
      if (subSummary) return wrap('<i class="thinking-dot is-tool"></i>', subSummary);
    }
    if (msg.status === 'streaming' && !(segOpts.closedBySteer || segOpts.closedBySubagent)) {
      if (isMessageAwaitingInput(msg, segOpts.msgIndex, view)) return wrap('<i class="thinking-dot is-awaiting"></i>', '已暂停思考 · 等待你回答');
      if (phase !== 'answer' || !String(bodyState.body || '').trim()) {
      if (phase === 'tools') return wrap('<i class="thinking-dot is-tool"></i>', `正在执行工具（${toolCount} 步）`);
      if (bodyState.provisionalBody) {
        const latest = latestProvisionalSentence(bodyState.provisionalBody);
        return wrap('<i class="thinking-dot"></i>', `正在汇报${latest ? ' · ' + escapeHtml(latest) : '…'}`);
      }
      if (phase === 'connecting') {
        const lockQueue=msg.stage_metrics?.lock_queue || sm?.lock_queue;
        if (lockQueue?.waiting) return wrap('<i class="thinking-dot is-queued"></i>', `排队等锁（已暂停 · 零词元消耗）· 等待 ${escapeHtml(String(lockQueue.holders || '其他写任务'))} 释放`);
        return wrap('<i class="thinking-dot"></i>', formatThinkingWaitingText(thinkingWaitingElapsedMs(msg, sm)));
      }
      const waitingMs = thinkingWaitingElapsedMs(msg, sm);
      const hasTiming = positive(msg?.created_at) || Number.isFinite(Number(msg?._liveElapsedMs)) || positive(msg?.duration_ms);
      const waitingText = hasTiming ? formatThinkingWaitingText(waitingMs) : '正在思考…';
      return wrap('<i class="thinking-dot"></i>', `${waitingText}${headline ? ' · ' + escapeHtml(headline) : ''}`);
      }
    }
    if(spanMs>0)return wrap('<i class="thinking-dot"></i>', '思考过程');
    if(toolCount)return wrap('<i class="thinking-dot is-tool"></i>', `思考过程 · 工具 ${toolCount} 步`);
    return wrap('<i class="thinking-dot"></i>', `思考过程 · ${chars} 字`);
  }
  function thinkingTimerModel(msg, sm, seg = {}, nowMs = Date.now()) {
    const items = seg.items || segmentTraceItems(sm);
    const relativeStart = Number.isFinite(seg.startMs) ? Math.max(0, seg.startMs) :
      (items.map(item => item.ts_ms).filter(Number.isFinite).sort((a, b) => a - b)[0] || 0);
    const createdMs = positive(msg.created_at) * 1000;
    const startMs = createdMs ? createdMs + relativeStart : 0;
    let frozenMs = null;
    if (Number.isFinite(seg.endMs) && Number.isFinite(seg.startMs) && seg.endMs > seg.startMs) frozenMs = seg.endMs - seg.startMs;
    else if (msg.status !== 'streaming' || (sm?.current_phase === 'answer' && positive(thinkingDurationMs(msg, sm)))) frozenMs = worklogSpanMs(msg, sm, seg) || thinkingDurationMs(msg, sm);
    const elapsedMs = frozenMs ?? (startMs ? Math.max(0, nowMs - startMs) : (worklogSpanMs(msg, sm, seg) || thinkingDurationMs(msg, sm)));
    return {startMs, frozenMs, text: formatThinkElapsed(elapsedMs)};
  }
  function renderThinkingSummarySlot(msg, sm, parsed, seg, index, view = mainMessageView) {
    const timer = thinkingTimerModel(msg, sm, seg);
    const frozenAttr = timer.frozenMs === null ? '' : ` data-think-frozen-ms="${Math.max(0, Math.round(timer.frozenMs))}"`;
    const startAttr = timer.startMs ? ` data-think-start="${Math.round(timer.startMs)}"` : '';
    return `<span class="worklog-sum-label">${thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index},view)}</span><span class="worklog-sum-timer" data-think-timer${startAttr}${frozenAttr}>${timer.text}</span>`;
  }
  function syncThinkingSummaryTimer(timer, msg, sm, seg) {
    if (!timer) return;
    const model = thinkingTimerModel(msg, sm, seg);
    if (model.startMs) timer.setAttribute?.('data-think-start', String(Math.round(model.startMs)));
    else timer.removeAttribute?.('data-think-start');
    if (model.frozenMs === null) timer.removeAttribute?.('data-think-frozen-ms');
    else timer.setAttribute?.('data-think-frozen-ms', String(Math.max(0, Math.round(model.frozenMs))));
    writeThinkClock(timer, model.text);
  }
  const worklogMdCache=new Map();
  // 活跃思考按会话与槽位复用稳定前缀，只重解析尚未闭合的尾部。
  const thinkingStreamMdCache=new Map();
  function worklogRenderMd(text,cacheSlotKey,live=false,view=mainMessageView){
    const raw=String(text??'');
    const sessionKey=`${view.cacheScope}\0${cacheSlotKey}`;
    if(live){
      const prev=thinkingStreamMdCache.get(sessionKey);
      const reuse=prev&&raw.startsWith(prev.text)?prev.parts:null;
      const parts=streamParts(raw,cacheSlotKey,reuse);
      setBoundedMap(thinkingStreamMdCache,sessionKey,{text:raw,parts},200);
      return parts.stable+parts.tail;
    }
    thinkingStreamMdCache.delete(sessionKey);
    // 会话、槽位与原文共同组成缓存键，流式文本增长与跨会话同 ID 都不会误命中旧帧。
    const key=`${sessionKey}\0${raw}`;
    if(worklogMdCache.has(key))return worklogMdCache.get(key);
    return setBoundedMap(worklogMdCache,key,renderMarkdown(raw,cacheSlotKey),400);
  }
  function renderThinkingWorklog(msg, sm, parsed, details, trans, seg={}, index, view = mainMessageView) {
    const trace = seg.items || thinkingTraceItems(sm), segIdx=seg.segIndex??0, tools = msg.tool_events || [];
    const bodyState = streamBodyState(msg, sm, parsed.content, index ?? view.messages.indexOf(msg));
    const { events } = splitTraceTools(tools), roots = msg.subagent_runs?.filter(run => !run.parent_run_id) || [];
    const rootOrder = new Map(roots.map((run, idx) => [String(run.id), idx + 1]));
    // 工具事件按 ID 建索引，长轨迹逐项查找由 O(N²) 降为 O(N)。
    const eventsById=new Map(events.map(entry=>[String(entry.tool.id),entry]));
    const ids = toolRunIds(tools, roots), referenced = new Set();
    // 工具归属以整轮轨迹为准，尾段补漏时不能再追加已由前段渲染的工具。
    const fullTrace = segmentTraceItems(sm); const allReferenced = new Set(fullTrace.filter(item => item.kind === "tool").map(item => String(item.tool_id)));
    const scope = `${view.traceScope}_${msg.id}`;
    const context={msg,scope,roots,runs:msg.subagent_runs,view};
    const pending = (seg.final ?? true) ? inlinePendingQuestionForMessage(msg, index, view) : null;
    const traceQuestionItems = fullTrace.filter(item => item?.kind === 'question');
    const isDuplicateQuestionTool = tool => traceQuestionItems.some(item => questionTraceCoversTool(item, tool));
    // 待回答卡片锚点优先级：原生提问条目 / 当前工具 / 紧邻说明之后 / 活跃提问工具 / 思考框末尾。
    const placement = { kind: 'end', value: null };
    if (pending) {
      const pendingToolId = String(pending.tool_id ?? '').trim();
      const matchingQuestionIndex = trace.findIndex(item => questionTraceItemMatchesPending(item, pending));
      const pendingEvent = pendingToolId ? eventsById.get(pendingToolId) : null;
      const activeTraceQuestionToolIds = trace
        .filter(item => item?.kind === 'tool' && eventsById.get(String(item.tool_id)) && questionToolCanCarryPending(eventsById.get(String(item.tool_id)).tool, pending))
        .map(item => String(item.tool_id));
      const activeOrphanQuestionIds = (seg.final ?? true)
        ? events.filter(entry => questionToolCanCarryPending(entry.tool, pending) && !allReferenced.has(String(entry.tool.id))).map(entry => String(entry.tool.id))
        : [];
      if (matchingQuestionIndex >= 0) {
        placement.kind = 'question'; placement.value = matchingQuestionIndex;
      } else if (pendingEvent && questionToolCanCarryPending(pendingEvent.tool, pending)) {
        placement.kind = 'tool'; placement.value = pendingToolId;
      } else if (pending.anchor_trace_id != null && trace.some(item => item?.kind === 'commentary' && String(item.id ?? '') === String(pending.anchor_trace_id))) {
        placement.kind = 'after-commentary'; placement.value = String(pending.anchor_trace_id);
      } else if (activeTraceQuestionToolIds.length) {
        placement.kind = 'tool'; placement.value = activeTraceQuestionToolIds.at(-1);
      } else if (activeOrphanQuestionIds.length) {
        placement.kind = 'tool'; placement.value = activeOrphanQuestionIds.at(-1);
      }
    }
    let pendingPlaced = false;
    const pendingHtml = pending ? renderPendingQuestionCardHtml(pending, msg, view) : '';
    const renderPendingRow = () => {
      if (!pendingHtml || pendingPlaced) return '';
      pendingPlaced = true;
      return `<div class="worklog-step is-question-seg is-pending-question" data-worklog-kind="question">${pendingHtml}</div>`;
    };
    const batches = Array.isArray(seg.inlineSubagentBatches)
      ? seg.inlineSubagentBatches.slice().sort((a, b) => (a.offset || 0) - (b.offset || 0))
      : [];
    const emittedBatchKeys = new Set();
    const emitBatches = offset => batches.filter(batch => (batch.offset || 0) === offset).map(batch => {
      const key = String(batch.runs?.[0]?.id ?? offset);
      if (emittedBatchKeys.has(key)) return '';
      emittedBatchKeys.add(key);
      const firstOrder = rootOrder.get(String(batch.runs?.[0]?.id));
      const batchIndex = firstOrder ? Math.max(0, firstOrder - 1) : 0;
      return `<div class="worklog-step is-subagent-seg" data-worklog-kind="subagent">${renderSubagentBatch(batch.runs, scope, batchIndex, rootOrder, msg, view)}</div>`;
    }).join('');
    const rows = [];
    const pushRow = html => { if (html) rows.push(html); };
    // 无结构化轨迹的老消息先渲染思考正文，再在其后衔接待回答卡片/子代理等内联条目。
    if (!fullTrace.length && String(parsed.thinking || '').trim()) {
      pushRow(`<div class="worklog-think-prose trace-content md-prose">${worklogRenderMd(parsed.thinking, segIdx ? `think_${msg.id}_${segIdx}` : `think_${msg.id}`, msg.status === 'streaming', view)}</div>`);
    }
    for (let itemIndex = 0; itemIndex <= trace.length; itemIndex++) {
      pushRow(emitBatches(itemIndex));
      if (itemIndex >= trace.length) break;
      const item = trace[itemIndex];
      if (item.kind === 'thinking') {
        pushRow(`<section class="worklog-step is-thinking-seg" data-worklog-kind="thinking"><div class="worklog-think-prose md-prose">${worklogRenderMd(String(item.text || ''), `think_${msg.id}_${segIdx}_${itemIndex}`, msg.status === 'streaming', view)}</div></section>`);
        continue;
      }
      if (item.kind === 'commentary') {
        // 轨迹内汇报在流式期间仍可能被追加（如 Codex 按 item 续写），与思考段一样走流式尾段渲染，半截链接不会先撑高再回缩。
        pushRow(renderWorklogCommentaryRow(String(item.text || ''), `comm_${msg.id}_${segIdx}_${itemIndex}`, msg.status === 'streaming', false, view));
        if (placement.kind === 'after-commentary' && String(item.id ?? '') === placement.value) pushRow(renderPendingRow());
        continue;
      }
      if (item.kind === 'question') {
        if (pending && placement.kind === 'question' && placement.value === itemIndex) {
          pushRow(renderPendingRow());
        } else {
          pushRow(`<div class="worklog-step is-question-seg" data-worklog-kind="question">${renderAnsweredQuestionCardHtml(item, msg)}</div>`);
        }
        continue;
      }
      if (item.kind !== 'tool') continue;
      const event = eventsById.get(String(item.tool_id));
      if (!event || referenced.has(event.tool.id)) continue;
      referenced.add(event.tool.id);
      if (pending && placement.kind === 'tool' && placement.value === String(event.tool.id)) {
        pushRow(renderPendingRow());
        continue;
      }
      if (isQuestionToolEvent(event.tool)) {
        // pending 已由原生轨迹或 commentary 锚点承载时，同一当前提问工具不再另画一张已答卡。
        if (pending && questionToolMatchesPending(event.tool, pending)) continue;
        if (!isDuplicateQuestionTool(event.tool)) pushRow(`<div class="worklog-step is-tool-seg is-question-tool" data-worklog-kind="tool">${renderAnsweredQuestionCardHtml(event.tool, msg)}</div>`);
        continue;
      }
      pushRow(`<div class="worklog-step is-tool-seg" data-worklog-kind="tool">${renderToolStep(event, details, ids[event.index], context)}</div>`);
    }
    // provisional 与归档 commentary 共用模板和稳定 cache key；放在尾段补漏工具之前，归档时原位转正。
    if ((seg.final ?? true) && bodyState.provisionalBody) {
      pushRow(renderWorklogCommentaryRow(bodyState.provisionalBody, `comm_${msg.id}_${segIdx}_${trace.length}`, msg.status === 'streaming', true, view));
    }
    // 尾段补漏：提问类工具始终以卡片归档；普通未引用工具仅在存在结构化轨迹时补齐。
    if (seg.final ?? true) for (const event of events) {
      const toolId = String(event.tool.id);
      if (referenced.has(event.tool.id) || allReferenced.has(toolId)) continue;
      referenced.add(event.tool.id);
      if (isQuestionToolEvent(event.tool)) {
        if (pending && placement.kind === 'tool' && placement.value === toolId) pushRow(renderPendingRow());
        else if (!(pending && questionToolMatchesPending(event.tool, pending)) && !isDuplicateQuestionTool(event.tool)) pushRow(`<div class="worklog-step is-tool-seg is-question-tool" data-worklog-kind="tool">${renderAnsweredQuestionCardHtml(event.tool, msg)}</div>`);
        continue;
      }
      if (!fullTrace.length) continue;
      if (pending && placement.kind === 'tool' && placement.value === toolId) { pushRow(renderPendingRow()); continue; }
      pushRow(`<div class="worklog-step is-tool-seg" data-worklog-kind="tool">${renderToolStep(event, details, ids[event.index], context)}</div>`);
    }
    if (seg.final ?? true) for (const item of uncoveredInlineAnsweredQuestionItems(msg)) {
      pushRow(`<div class="worklog-step is-question-seg" data-worklog-kind="question">${renderAnsweredQuestionCardHtml(item, msg)}</div>`);
    }
    pushRow(renderPendingRow());
    // 存在结构化轨迹时不回退渲染 parsed.thinking，避免重复复现已归档内容；仅无轨迹老消息已在上方回退。
    const body = rows.length ? rows.join('') : '';
    const thinkingText=trace.filter(item=>item.kind==='thinking').map(item=>String(item.text||'')).join('\n') || (!trace.length?parsed.thinking:'');
    const han=(thinkingText.match(/[\u4e00-\u9fff]/g)||[]).length;
    // 流式期工具栏存在性只随译文变化，避免中英占比跨越 25% 时反复插拔。
    const showToolbar=thinkingText.trim() && (trans?.text || (msg.status !== 'streaming' && han/Math.max(1,thinkingText.length)<=0.25));
    const toolbar=showToolbar
      ? `<header class="think-toolbar"><button type="button" class="think-translate-link" data-translate-think="${escapeHtml(msg.id)}">${trans?.text ? (trans.show ? '收起译文' : '显示中文译文') : '译为中文对照'}</button></header>` : '';
    if(!body&&!toolbar&&!(trans?.text&&trans.show))return '';
    // 统一折叠内容容器，点击展开动画与样式过渡均作用于整块面板。
    return `<div class="worklog-panel">${toolbar}<div class="worklog-body">${body}</div>${trans?.text && trans.show ? `<div class="think-translation-box md-prose">${worklogRenderMd(trans.text, `think_zh_${msg.id}_${segIdx}`, false, view)}</div>` : ''}</div>`;
  }
  function renderThinkingCompactFeed(msg, sm, details, seg={}, index, view = mainMessageView) {
    const trace = seg.items || thinkingTraceItems(sm), mode = getThinkingDisplayMode(), segIdx=seg.segIndex??0;
    const traceKey=worklogTraceScope(msg,segIdx,view),userOpened=view.traceOpenOverrides.get(traceKey)===true;
    const parsed=extractInlineThink(msg.content,msg.thinking);
    const bodyState=streamBodyState(msg,sm,parsed.content,index??view.messages.indexOf(msg));
    const hasThinking=Boolean(parsed.thinking||trace.some(item=>item.kind==='thinking')||
      (msg.trace_deferred&&(msg.has_thinking||positive(msg.thinking_chars)||positive(sm?.thinking_segments))));
    let hasPhaseTrigger=false;
    const roots = msg.subagent_runs?.filter(run => !run.parent_run_id) || [], ids = toolRunIds(msg.tool_events || [], roots);
    const rootOrder = new Map(roots.map((run, idx) => [String(run.id), idx + 1]));
    // 整轮已归属工具集用于尾段补漏；各段只渲染自己的工具，避免插话后重复追加前段工具。
    const fullTrace = thinkingTraceItems(sm); const allReferenced = new Set(fullTrace.filter(item => item.kind === "tool").map(item => String(item.tool_id)));
    const scope = `${view.traceScope}_${msg.id}`;
    const context={msg,scope,roots,runs:msg.subagent_runs,view};
    const eventsById = new Map(splitTraceTools(msg.tool_events || []).events.map(entry => [String(entry.tool.id), entry]));
    const renderedToolIds = new Set();
    const traceQuestionItems = segmentTraceItems(sm).filter(item => item?.kind === 'question');
    const isDuplicateQuestionTool = tool => traceQuestionItems.some(item => questionTraceCoversTool(item, tool));
    const rows = [];
    const push = html => { if (html) rows.push(html); };
    const batches = Array.isArray(seg.inlineSubagentBatches)
      ? seg.inlineSubagentBatches.slice().sort((a, b) => (a.offset || 0) - (b.offset || 0))
      : [];
    const emittedBatchKeys = new Set();
    const emitBatches = offset => batches.filter(batch => (batch.offset || 0) === offset).forEach(batch => {
      const key = String(batch.runs?.[0]?.id ?? offset);
      if (emittedBatchKeys.has(key)) return;
      emittedBatchKeys.add(key);
      const firstOrder = rootOrder.get(String(batch.runs?.[0]?.id));
      const batchIndex = firstOrder ? Math.max(0, firstOrder - 1) : 0;
      push(`<div class="worklog-compact-item is-subagent-seg">${renderSubagentBatch(batch.runs, scope, batchIndex, rootOrder, msg, view)}</div>`);
    });
    for (let itemIndex = 0; itemIndex <= trace.length; itemIndex++) {
      emitBatches(itemIndex);
      if (itemIndex >= trace.length) break;
      const item = trace[itemIndex];
      if (item.kind === 'commentary') {
        push(`<div class="worklog-compact-item is-commentary"><div class="md-prose">${renderMarkdown(String(item.text||''),`comm_${msg.id}_${segIdx}_${itemIndex}`)}</div></div>`);
      } else if (item.kind === 'question') {
        push(`<div class="worklog-compact-item is-question-seg">${renderAnsweredQuestionCardHtml(item, msg)}</div>`);
      } else if (item.kind === 'tool') {
        const event = eventsById.get(String(item.tool_id));
        if (!event) continue;
        const toolId = String(event.tool.id);
        if (renderedToolIds.has(toolId)) continue;
        if (event && (mode === 'hidden' || event.tool.status === 'running' || isQuestionToolEvent(event.tool))) {
          if (!isQuestionToolEvent(event.tool) || !isDuplicateQuestionTool(event.tool)) {
            renderedToolIds.add(toolId);
            push(`<div class="worklog-compact-item is-tool-seg">${renderToolStep(event, details, ids[event.index], context)}</div>`);
          }
        }
      }
    }
    if ((seg.final ?? true) && bodyState.provisionalBody) {
      const latest=latestProvisionalSentence(bodyState.provisionalBody);
      push(`<div class="worklog-compact-item is-commentary" data-provisional-commentary="1"><div class="md-prose">${escapeHtml(latest)}</div></div>`);
    }
    const segReferenced=new Set(trace.filter(item=>item.kind==='tool').map(item=>String(item.tool_id)));
    for (const event of splitTraceTools(msg.tool_events || []).events) {
      const toolId=String(event.tool.id);
      if (renderedToolIds.has(toolId)) continue;
      // 当前段仅渲染本段工具；只有尾段可补整轮均未引用的孤儿工具。
      if (!segReferenced.has(toolId) && !((seg.final??true) && !allReferenced.has(toolId))) continue;
      if (segReferenced.has(toolId)) continue;
      if (mode !== 'hidden' && event.tool.status !== 'running' && !isQuestionToolEvent(event.tool)) continue;
      if (isQuestionToolEvent(event.tool) && isDuplicateQuestionTool(event.tool)) continue;
      renderedToolIds.add(toolId);
      push(`<div class="worklog-compact-item is-tool-seg">${renderToolStep(event, details, ids[event.index], context)}</div>`);
    }
    // 老消息没有交错轨迹时，也保留一行实时阶段状态，避免紧凑模式只剩空白。
    if (!rows.length && msg.status === 'streaming') {
      const phaseSummary=thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index},view,true);
      if(mode==='hidden'&&!userOpened){
        rows.push(`<button type="button" class="worklog-compact-item is-phase is-think-trigger" data-open-trace-key="${escapeHtml(traceKey)}" role="button" tabindex="0" aria-label="查看思考过程">${phaseSummary}</button>`);
        hasPhaseTrigger=true;
      }else rows.push(`<div class="worklog-compact-item is-phase">${phaseSummary}</div>`);
    }
    if (seg.final ?? true) for (const item of uncoveredInlineAnsweredQuestionItems(msg)) {
      push(`<div class="worklog-compact-item is-question-seg">${renderAnsweredQuestionCardHtml(item, msg)}</div>`);
    }
    if(mode==='hidden'&&hasThinking&&!userOpened&&!hasPhaseTrigger){
      rows.unshift(`<button type="button" class="worklog-hidden-think-toggle" data-open-trace-key="${escapeHtml(traceKey)}" aria-label="查看思考过程">查看思考过程 ›</button>`);
    }
    // 隐藏模式保留空feed，手动展开再收起时才能原地补回入口。
    if (!rows.length) return mode==='hidden'?'<div class="worklog-compact-feed" data-worklog-compact="1"></div>':'';
    return `<div class="worklog-compact-feed" data-worklog-compact="1">${rows.join('')}</div>`;
  }
  function shouldAutoTranslateOpen(msg, scope, view = mainMessageView, thinkingContext = null) {
    const keys=[`${scope}:think`,...Array.from(view.traceOpenOverrides.keys()).filter(key=>new RegExp(`^${scope.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}:think_\\d+$`).test(key))];
    const explicit=keys.map(key=>view.traceOpenOverrides.get(key)).find(value=>value!==undefined);
    const open = explicit ?? (thinkingContext?.states?.get(0)?.open ?? getThinkingDisplayMode() === 'expanded');
    return msg.status === 'done' && open;
  }
  function hasExplicitOpenTrace(msg, view = mainMessageView){
    const scope=`${view.traceScope}_${msg.id}:`;
    for(const [key,value] of view.traceOpenOverrides)if(value===true&&key.startsWith(scope)&&/^(think(?:_\d+)?|tools|stages|report|timeline_exec)$/.test(key.slice(scope.length)))return true;
    return false;
  }
  function shouldReadDeferredTrace(msg, index, view = mainMessageView) {
    // 每条历史消息最多预取一次；显式展开不受末尾三条限制，避免加载态卡死。
    if(typeof view.readTrace!=='function'||msg._traceReadRequested)return false;
    const explicit=hasExplicitOpenTrace(msg,view),expanded=getThinkingDisplayMode()==='expanded';
    return Boolean((msg.trace_deferred&&((expanded&&index>=view.messages.length-3)||explicit))||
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
  function worklogTraceScope(msg,segIndex=0,view=mainMessageView){
    return `${view.traceScope}_${msg.id}:think${segIndex?`_${segIndex}`:''}`;
  }
  function instructionTimestamp(inst,msg){
    if(Number.isFinite(inst?.ts_ms))return Math.max(0,inst.ts_ms);
    if(inst?.created_at!=null&&msg?.created_at!=null)return Math.max(0,(Number(inst.created_at)-Number(msg.created_at))*1000);
    return null;
  }
  function buildTurnSegments(msg, sm, parsed, view = mainMessageView) {
    const traceItems=segmentTraceItems(sm), instructions=Array.isArray(msg.instructions)?msg.instructions:[];
    const roots = Array.isArray(msg.subagent_runs) ? msg.subagent_runs.filter(run => !run.parent_run_id) : [];
    const msgIndex = Array.isArray(view.messages) ? view.messages.indexOf(msg) : -1;
    const anchorPrefix = view === mainMessageView ? '' : `${view.traceScope}\0`;
    const hasPendingForMsg = Boolean(inlinePendingQuestionForMessage(msg, msgIndex, view));
    const hasQuestionTools = (msg.tool_events || []).some(item => isQuestionToolEvent(item?.tool || item));
    const hasAnsweredInline = inlineAnsweredQuestionItems(msg).length > 0;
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
        const anchorKey=`${anchorPrefix}${msg.id}:${inst.id}`;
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
      // 同一次思考末尾连续发出的并行派单工具归并到同一时间线位置，避免空碎片卡片。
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
          const anchorKey=`${anchorPrefix}${msg.id}:sa:${run.id}`;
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
    let current={type:'worklog',items:[],inlineSubagentBatches:[],segIndex:0}, currentStartMs=0;
    const hasContent = segment => Boolean(segment.items.length || (segment.inlineSubagentBatches || []).length);
    const seal=steerMs=>{
      const closedBySteer=Number.isFinite(steerMs);
      if(hasContent(current)){
        current.startMs=currentStartMs;
        current.closedBySteer=closedBySteer;
        current.closedBySubagent=false;
        if(closedBySteer)current.endMs=steerMs;
        current.final=false;
        segments.push(current);
        current={type:'worklog',items:[],inlineSubagentBatches:[],segIndex:segments.filter(seg=>seg.type==='worklog').length};
      }
      // 即使 steer 前没有思考项，后段仍须继承该插话的有效时刻作为起点。
      if(closedBySteer)currentStartMs=steerMs;
    };
    if(traceItems.length){
      for(let index=0;index<=traceItems.length;index++){
        const batchRuns=subagentBoundaries.get(index);
        if(batchRuns?.length){
          current.inlineSubagentBatches.push({offset:current.items.length, runs:batchRuns});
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
      if(!segments.some(seg=>seg.type==='worklog') && (hasPendingForMsg || roots.length || hasQuestionTools || hasAnsweredInline)){
        const extra={type:'worklog',items:[],inlineSubagentBatches:[],startMs:0};
        if(roots.length)extra.inlineSubagentBatches.push({offset:0,runs:roots});
        segments.push(extra);
      }
    }else{
      const needsWorklog = roots.length>0 || hasQuestionTools || hasAnsweredInline || hasPendingForMsg || Boolean(parsed?.thinking)
        || (msg.status==='streaming'&&splitTraceTools(msg.tool_events||[]).events.length)
        || Boolean(provisionalStreamBody(msg,sm,parsed.content,msgIndex))
        || (msg.trace_deferred&&Boolean(msg.has_thinking||positive(msg.thinking_chars)||positive(sm?.thinking_segments)||positive(sm?.commentary_count)));
      if(needsWorklog){
        const seg={type:'worklog',items:[],inlineSubagentBatches:[],segIndex:0,startMs:0};
        if(roots.length){
          const ordered = roots.slice().sort((a,b)=>(a?.ts_ms ?? 0) - (b?.ts_ms ?? 0));
          seg.inlineSubagentBatches.push({offset:0,runs:ordered});
        }
        segments.push(seg);
      }
      for(const inst of instructions)segments.push({type:'steer',inst});
    }
    const worklogs=segments.filter(seg=>seg.type==='worklog');
    worklogs.forEach((seg,index)=>{seg.final=index===worklogs.length-1;seg.segIndex=index;});
    return segments;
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
  function toggleTraceItemDom(det,msg,index,tkey,opening,view=mainMessageView){
    if(tkey&&det.classList?.contains?.('codex-worklog')){
      thinkingFoldControllerFor(view).noteUserToggle(tkey,opening);
      setBoundedMap(view.traceOpenOverrides,tkey,opening,300);
    }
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
    const trans=state.thinkTranslations.get(thinkTranslationKey(msg,view)),transSig=trans?JSON.stringify(trans):'';
    if(!msg.trace_deferred&&det._renderedMsg===msg&&det._renderedTransSig===transSig&&
      det._renderedUpgrade===Boolean(msg._traceNeedsFullUpgrade)&&det.querySelector('.worklog-body')){
      det.open=true;det.setAttribute?.('open','');animateTracePanel(det);return true;
    }
    if(typeof document?.createElement!=='function')return false;
    const sm=ensureStageMetrics(msg),parsed=extractInlineThink(msg.content,msg.thinking);
    const segIndex=match[1]?Number(match[1]):0;
    const worklogs=buildTurnSegments(msg,sm,parsed,view).filter(item=>item.type==='worklog');
    const seg=worklogs[segIndex]||worklogs.at(-1)||worklogs[0];
    if(!seg)return false;
    const scope=`${view.traceScope}_${msg.id}`;
    const details=(id,cls,sumText,inside,auto=false)=>{
      const key=`${scope}:${id}`,open=view.traceOpenOverrides.get(key)??auto;
      const deferred=msg.trace_deferred&&['think','tools','stages','report','timeline_exec'].includes(id);
      const content=open&&deferred?'<div role="status">正在读取明细…</div>':typeof inside==='function'?(open?inside():''):inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(key)}" ${open?'open':''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${sumText}</summary>${content}</details>`;
    };
    const pendingForMsg=inlinePendingQuestionForMessage(msg,index,view);
    const deferredPendingHtml=pendingForMsg?`<div role="status">正在读取明细…</div>${renderThinkingWorklog(msg,sm,parsed,details,trans,seg,index,view)}`:'<div role="status">正在读取明细…</div>';
    const bodyHtml=msg.trace_deferred?deferredPendingHtml:renderThinkingWorklog(msg,sm,parsed,details,trans,seg,index,view);
    const template=document.createElement('template');template.innerHTML=bodyHtml;
    const summaryNode=det.querySelector(':scope > summary');
    const label=summaryNode?.querySelector(':scope > .worklog-sum-label');
    if(label)syncThinkingSummaryText(label,thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index},view));
    const timer=summaryNode?.querySelector(':scope > .worklog-sum-timer');
    if(timer)syncThinkingSummaryTimer(timer,msg,sm,seg);
    // 只替换正文子树，摘要及其计时槽始终保持原节点身份。
    for(const child of [...det.childNodes])if(child!==summaryNode)child.remove();
    det.append(template.content);
    det.open=true;det.setAttribute?.('open','');
    animateTracePanel(det);
    det._renderedMsg=msg;det._renderedTransSig=transSig;det._renderedUpgrade=Boolean(msg._traceNeedsFullUpgrade);
    enhanceRichContent(det);return true;
  }
  function isMessageVideoAttachment(file) {
    return Boolean(file?.is_video) || /^video\//i.test(file?.mime || '') || /\.(mp4|mov|webm|m4v|mkv|3gp|avi|ogv)$/i.test(file?.name || file?.rel_path || '');
  }
  function renderMessageAttachments(attachments, view = mainMessageView) {
    return (attachments||[]).map(file => {
      const name = String(file.name || file.rel_path || '附件').split(/[\\/]/).pop() || '附件';
      const rawSrc = file.preview || (file.rel_path ? `/api/threads/${encodeURIComponent(view.threadId)}/uploads/${String(file.rel_path).split('/').map(encodeURIComponent).join('/')}` : '');
      // 优先复用上传模块的 File 判定；历史/只读附件再按 MIME、扩展名等元数据兜底。
      const isVideo = (typeof isVideoAttachment === 'function' && isVideoAttachment(file)) || isMessageVideoAttachment(file);
      if (isVideo && rawSrc) {
        const size = Number(file.size);
        const hasSize = file.size != null && file.size !== '' && Number.isFinite(size) && size >= 0;
        const sizeText = hasSize ? `<span class="attach-video-size">${escapeHtml(fmtBytes(size))}</span>` : '';
        const safeName = escapeHtml(name), safeSrc = escapeHtml(rawSrc);
        return `<div class="attach-video-card"><video class="attach-video-player" controls playsinline preload="metadata" src="${safeSrc}" aria-label="视频附件：${safeName}"></video><div class="attach-video-meta"><svg class="attach-video-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m10 9 5 3-5 3Z"></path></svg><span class="attach-video-name" title="${safeName}">${safeName}</span>${sizeText}<a class="attach-video-download" href="${safeSrc}" download="${safeName}" title="下载 ${safeName}" aria-label="下载 ${safeName}">下载</a></div></div>`;
      }
      // 上传附件缩略图默认 480 宽，按钮上保留高清与原图地址供灯箱升清；data: 预览图保持原样。
      const thumbSrc = file.preview ? rawSrc : (typeof withImageWidth === 'function' ? withImageWidth(rawSrc, 480) : rawSrc);
      const hdSrc = file.preview ? '' : (typeof withImageWidth === 'function' ? withImageWidth(rawSrc, 1600) : '');
      const extra = (!file.preview && thumbSrc !== rawSrc) ? ` data-full-src="${escapeHtml(rawSrc)}" data-hd-src="${escapeHtml(hdSrc)}"` : '';
      return file.is_image ? `<button type="button" class="thumb" data-img-label="${escapeHtml(name)}"${extra} data-preview><img src="${escapeHtml(thumbSrc)}" alt="${escapeHtml(name)}" loading="lazy" decoding="async"></button>` : `<span class="file-chip" title="${escapeHtml(name)}"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-2px;margin-right:4px"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg><span class="file-chip-name">${escapeHtml(name)}</span></span>`;
    }).join('');
  }
  function renderSteerBubble(inst, msg, recoverable = true, view = mainMessageView) {
    const status=inst.status||'accepted';
    const statusLabel=status==='waiting'?'等待接收…':status==='accepted'?'已插入本轮':`发送失败${inst.error?' · '+escapeHtml(inst.error):''}`;
    const attHtml=renderMessageAttachments(inst.attachments,view);
    const recoverBtn=status==='failed'&&recoverable&&view.capabilities.recover?`<button class="soft-btn" type="button" data-recover-input="${escapeHtml(inst.id)}" data-turn="${Number(msg.id)}">取回文本</button>`:'';
    return `<div class="turn-user turn-steer-user" data-steer-id="${escapeHtml(inst.id)}" data-steer-status="${escapeHtml(status)}"><div class="user-col"><div class="user-pill">${inst.text?displayUserBody(inst.text):''}${attHtml?`<div class="attach-grid">${attHtml}</div>`:''}</div><div class="user-actions steer-meta">${inst.created_at?`<time class="msg-time mono" title="${fmtFullTime(inst.created_at)}">${fmtMsgTime(inst.created_at)}</time>`:''}<span class="steer-status is-${escapeHtml(status)}">${statusLabel}</span>${recoverBtn}</div></div></div>`;
  }
  const cards = new Map();
  const STREAM_RENDER_INTERVAL_MS=50,pendingTurns=new Map();
  const MESSAGE_VIEW_CAPABILITY_DEFAULTS=Object.freeze({fork:false,regen:false,edit:false,approve:false,resume:false,quote:false,copy:false,learn:false,recover:false,bypassLock:false,stop:false,switchAccount:false,auth:false,usage:false,model:false,locateQuestions:false});
  const messageViews=new Set(),messageViewContainers=new WeakMap();
  let messageViewSequence=0;
  const messageViewOption=value=>typeof value==='function'?value():value;
  function registerMessageView(view){
    messageViews.add(view);
    return view;
  }
  function unregisterMessageView(view){
    messageViews.delete(view);
  }
  function messageViewForThread(threadId){
    if(threadId==null||threadId==='')return null;
    if(!state.activePcSessionId&&String(state.activeThreadId)===String(threadId))return mainMessageView;
    for(const view of messageViews){
      if(view===mainMessageView||view.sessionId)continue;
      if(String(view.threadId||view.thread?.id||'')===String(threadId))return view;
    }
    return null;
  }
  function messageViewForNode(node){
    for(let current=node;current;current=current.parentElement||current.parentNode){
      const registered=messageViewContainers.get(current);
      if(registered){
        if(messageViews.has(registered)&&registered.container===current)return registered;
        messageViewContainers.delete(current);
      }
      for(const view of messageViews)if(view.container===current){
        messageViewContainers.set(current,view);
        return view;
      }
    }
    return mainMessageView;
  }
  function createMessageView(opts={}){
    const viewId=opts.viewId||`message-view-${++messageViewSequence}`;
    const hasTraceOpenOverrides=Object.hasOwn(opts,'traceOpenOverrides');
    const defaultTraceOpenOverrides=new Map(),defaultMessages=[],defaultExits=[];
    const view={
      viewId,
      get messages(){return messageViewOption(opts.messages)||defaultMessages;},
      get thread(){return messageViewOption(opts.thread)||null;},
      get threadId(){return Object.hasOwn(opts,'threadId')?messageViewOption(opts.threadId):messageViewOption(opts.thread)?.id??null;},
      get sessionId(){return Object.hasOwn(opts,'sessionId')?messageViewOption(opts.sessionId):null;},
      get traceScope(){return Object.hasOwn(opts,'traceScope')?messageViewOption(opts.traceScope):`${this.sessionId||this.threadId}`;},
      get cacheScope(){return Object.hasOwn(opts,'cacheScope')?messageViewOption(opts.cacheScope):(this.traceScope||'');},
      cards:opts.cards||new Map(),
      // 单一脏消息集合 + 单一帧句柄：同一 view 的流式增量不再各自 setTimeout。
      pendingTurns:opts.pendingTurns||new Map(),
      streamFrame:0,
      streamFrameUsesRaf:false,
      streamLastFlushAt:0,
      streamHasFlushed:false,
      thinkingFoldController:null,
      get container(){return messageViewOption(opts.container)||null;},
      get scroller(){return messageViewOption(opts.scroller)||null;},
      get traceOpenOverrides(){return hasTraceOpenOverrides?messageViewOption(opts.traceOpenOverrides):defaultTraceOpenOverrides;},
      get permissionMode(){return Object.hasOwn(opts,'permissionMode')?messageViewOption(opts.permissionMode):this.thread?.permission_mode||'auto';},
      get exits(){return Object.hasOwn(opts,'exits')?messageViewOption(opts.exits)||defaultExits:defaultExits;},
      get tracePath(){return Object.hasOwn(opts,'tracePath')?messageViewOption(opts.tracePath):null;},
      scrollHooks:opts.scrollHooks||null,
      readTrace:typeof opts.readTrace==='function'?opts.readTrace:null,
      capabilities:Object.freeze({...MESSAGE_VIEW_CAPABILITY_DEFAULTS,...(opts.capabilities||{})}),
      isLast(index){return index===this.messages.length-1;},
      findMessage(indexOrId){return Number.isInteger(indexOrId)?this.messages[indexOrId]||null:this.messages.find(msg=>String(msg.id)===String(indexOrId))||null;},
      updateCard(msg,index,parent=null){return updateCard(msg,index,parent,view);},
      scheduleTurn(msg,flush=false){return scheduleTurn(msg,flush,view);},
    };
    return registerMessageView(view);
  }
  const mainMessageView=createMessageView({
    viewId:'main',messages:()=>state.messages,thread:()=>state.activeThread,threadId:()=>state.activeThreadId,
    sessionId:()=>state.activePcSessionId,traceScope:()=>`${state.activePcSessionId||state.activeThreadId}`,
    cacheScope:()=>`${state.activePcSessionId||state.activeThreadId||''}`,
    cards,pendingTurns,container:()=>$('chatStream'),scroller:()=>$('chatScroll'),
    traceOpenOverrides:()=>state.traceOpenOverrides,permissionMode:()=>state.permissionMode,exits:()=>state.exits,
    tracePath:()=>historyPath(),readTrace:msg=>readTrace(msg,mainMessageView),
    capabilities:{fork:true,regen:true,edit:true,approve:true,resume:true,quote:true,copy:true,learn:true,recover:true,bypassLock:true,stop:true,switchAccount:true,auth:true,usage:true,model:true,locateQuestions:true},
  });
  let follow = true;
  // 侧边分支小抽屉仍使用旧回执入口；主对话插话继续使用 thinkingFlow 内的原位气泡。
  function renderReceipts(msg, recoverable = true, view = mainMessageView) {
    return (msg.instructions||[]).map(i=>`<div class="turn-input-receipt"><strong>${({waiting:'等待接收',accepted:'已追加到当前轮',failed:'发送失败'})[i.status]}</strong> · ${escapeHtml(i.text)} ${escapeHtml((i.attachments||[]).map(a=>a.name).join('、'))}${i.error?' · '+escapeHtml(i.error):''}${i.status==='failed'&&recoverable&&view.capabilities.recover?` <button class="soft-btn" type="button" data-recover-input="${escapeHtml(i.id)}" data-turn="${Number(msg.id)}">取回文本</button>`:''}</div>`).join('');
  }
  const timelineTime=ms=>fmtZhDuration(ms,{subSecondMs:true});
  function buildTurnTimeline(sm,msg) {
    const {thinking={},tools={},answer={}}=sm.phases||{}, steps=tools.steps||[];
    const count=positive(tools.step_count)||steps.length, live=msg.status==='streaming';
    const outcome=effectiveTurnOutcome(msg);
    const terminal=outcome.isInterrupted?'中断':outcome.isFailed?'失败':outcome.outcome==='pending'&&msg.status==='streaming'?'进行中':outcome.isEffectiveDone?'完成':'完成';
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
      if(!id&&!isSubagentTool(event||step))return [];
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
  function messageDoneAt(msg, thread){
    if(msg.role!=='assistant'||!effectiveTurnOutcome(msg,thread).isEffectiveDone)return 0;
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
    syncMsgNavUserBtn();
  }
  function paintMsgNav(){
    const nav=msgNavState,root=$('msgNav'),panel=$('msgNavPanel'),sc=$('chatScroll');
    const scope=JSON.stringify([state.activeThreadId,state.activePcSessionId]);
    const tooShort=state.messages.length<MSG_NAV_MIN_MESSAGES;
    if(nav.scope!==scope||!state.messages.length||tooShort){nav.scope=scope;nav.filter='all';nav.query=$('msgNavSearch').value='';panel.hidden=true;nav.lock=null;nav.dirty=true;nav.layoutDirty=true;}
    // 隐藏与否只看会话是否明显溢出；「仅看我」或搜索过滤导致行数变少不影响导航条显示
    const shouldHide=tooShort;
    if(root.hidden!==shouldHide){root.hidden=shouldHide;if(!shouldHide){nav.dirty=true;nav.layoutDirty=true;}}
    if(shouldHide){nav.rows=[];nav.current=-1;navPreview(null);syncMsgNavUserBtn();syncHeaderQuestionTrigger();}
    const list=$('msgNavList');
    const hideList=shouldHide||panel.hidden||(typeof isAuthLocked==='function'&&isAuthLocked());
    if(list){
      list.hidden=hideList;
      list.setAttribute('aria-hidden',String(hideList));
    }
    if(shouldHide)return;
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
    syncMsgNavUserBtn();
    syncHeaderQuestionTrigger();
  }
  function navPrevUserTarget(){
    const top=navTop(),users=[];
    state.messages.forEach((msg,index)=>{if(msg.role!=='user')return;const node=cards.get(msg.id)?.node;if(node)users.push({msg,index,node});});
    if(!users.length)return {users,top,target:null};
    let current=-1;
    for(let i=0;i<users.length;i++){if(users[i].node.getBoundingClientRect().top<=top+24)current=i;else break;}
    let target;
    if(current<0)target=users[0];
    else{const rect=users[current].node.getBoundingClientRect();target=Math.abs(rect.top-top)<=36?(current>0?users[current-1]:users[current]):users[current];}
    return {users,top,target};
  }
  function navJumpPrevUser(){
    const sc=$('chatScroll');if(!sc)return;
    const {target,top}=navPrevUserTarget();if(!target)return;
    const nav=msgNavState,node=target.node,pos=nav.rows.findIndex(row=>row.id===target.msg.id);
    follow=false;
    markChatScrollIntent(900);
    const reduce=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    sc.scrollTo({top:Math.max(0,sc.scrollTop+node.getBoundingClientRect().top-top),behavior:reduce?'auto':'smooth'});
    if(pos>=0){nav.lock=target.msg.id;navSelection(pos);}
    node.classList.remove('is-nav-target');void node.offsetWidth;node.classList.add('is-nav-target');clearTimeout(node._navPulse);node._navPulse=setTimeout(()=>node.classList.remove('is-nav-target'),1350);
  }
  function syncMsgNavUserBtn(){
    const btn=$('msgNavUser');if(!btn)return;
    const {users,target}=navPrevUserTarget();
    btn.disabled=!users.length;
    if(!users.length){btn.title='回到本轮/上一条提问';return;}
    const summary=navSummary(target.msg),brief=summary.length>28?`${summary.slice(0,28)}…`:summary;
    btn.title=`回到提问：${brief}`;
  }
  function jumpQuestionUserEntries(){
    const out=[];
    state.messages.forEach((msg,index)=>{if(msg.role!=='user')return;const node=cards.get(msg.id)?.node;if(node)out.push({msg,index,node});});
    return out;
  }
  function questionUserCount(){
    return Array.isArray(state.messages)?state.messages.reduce((count,msg)=>count+(msg&&msg.role==='user'?1:0),0):0;
  }
  function syncHeaderQuestionTrigger(){
    if(typeof document==='undefined')return;
    const label=$('activeThreadTitle');if(!label)return;
    const sheet=$('questionQuickSheet');
    const userCount=questionUserCount();
    if(userCount>0){
      const base=String(label.textContent||'').replace(/（点击查看本对话 \d+ 条提问）$/,'').trim();
      label.dataset.hasQuestions='true';
      label.setAttribute('role','button');
      label.tabIndex=0;
      label.setAttribute('aria-haspopup','dialog');
      label.setAttribute('aria-controls','questionQuickSheet');
      label.setAttribute('aria-expanded',String(Boolean(sheet&&!sheet.hidden)));
      const tip=`${base}（点击查看本对话 ${userCount} 条提问）`;
      if(base&&label.title!==tip)label.title=tip;
    }else{
      delete label.dataset.hasQuestions;
      label.removeAttribute('aria-expanded');
      label.removeAttribute('role');
      label.removeAttribute('aria-haspopup');
      label.removeAttribute('aria-controls');
      label.removeAttribute('tabindex');
      if(sheet&&!sheet.hidden)closeQuestionQuickSheet();
    }
  }
  function renderQuestionQuickList(){
    const list=$('questionQuickList');if(!list)return;
    const entries=jumpQuestionUserEntries();
    const countEl=$('questionQuickCount');if(countEl)countEl.textContent=`${entries.length} 条`;
    while(list.children.length)list.lastElementChild.remove();
    const {target}=navPrevUserTarget();
    entries.forEach((entry,i)=>{
      const button=document.createElement('button');button.type='button';
      button.dataset.qIndex=String(i);button.dataset.msgId=String(entry.msg.id);
      const summary=navSummary(entry.msg);button.title=summary;
      if(target&&target.msg.id===entry.msg.id)button.setAttribute('aria-current','true');
      const idx=document.createElement('small');idx.textContent=`#${i+1}`;
      const span=document.createElement('span');span.textContent=summary;
      const time=document.createElement('time');time.textContent=navClock(messageDoneAt(entry.msg)||entry.msg.created_at);
      button.appendChild(idx);button.appendChild(span);button.appendChild(time);
      list.appendChild(button);
    });
  }
  function positionQuestionQuickSheet(){
    const sheet=$('questionQuickSheet');if(!sheet||!sheet.style)return;
    const narrow=Boolean(window.matchMedia?.('(max-width:600px)').matches);
    if(narrow){sheet.style.top='';sheet.style.left='';return;}
    const title=$('activeThreadTitle');
    const rect=title?.getBoundingClientRect?.()||{};
    const header=typeof document.querySelector==='function'?document.querySelector('.floating-header'):null;
    const headRect=header?.getBoundingClientRect?.()||{};
    const vw=Number(window.innerWidth)||Number(document.documentElement?.clientWidth)||1024;
    const sheetW=Math.min(380,Math.max(220,vw-24));
    const headerBottom=[headRect.bottom,rect.bottom].find(v=>Number.isFinite(v)&&v>0)||48;
    const desiredTop=Math.round(headerBottom+6);
    const anchorLeft=Number.isFinite(rect.left)?rect.left:(Number.isFinite(rect.right)?rect.right-sheetW:16);
    const desiredLeft=Math.round(Math.max(12,Math.min(Math.max(12,vw-sheetW-12),anchorLeft)));
    sheet.style.top=`${desiredTop}px`;sheet.style.left=`${desiredLeft}px`;
    // 兼容 #mainStage 建立 fixed 包含块（如 contain/transform）：扣除包含块左/顶偏移，避免展开侧栏时整体右偏。
    const placed=sheet.getBoundingClientRect?.();
    if(placed&&Number.isFinite(placed.left)&&placed.width>0){
      const dx=Math.round(placed.left-desiredLeft);
      const dy=Math.round(placed.top-desiredTop);
      if(Math.abs(dx)>2)sheet.style.left=`${desiredLeft-dx}px`;
      if(Math.abs(dy)>12)sheet.style.top=`${desiredTop-dy}px`;
    }
  }
  function openQuestionQuickSheet(){
    const sheet=$('questionQuickSheet'),backdrop=$('questionQuickBackdrop');
    if(!sheet)return;
    renderQuestionQuickList();
    const narrow=Boolean(window.matchMedia?.('(max-width:600px)').matches);
    sheet.hidden=false;
    if(sheet.style)sheet.style.transform='';
    positionQuestionQuickSheet();
    if(backdrop)backdrop.hidden=!narrow;
    const title=$('activeThreadTitle');title?.setAttribute?.('aria-expanded','true');
  }
  function closeQuestionQuickSheet(){
    const sheet=$('questionQuickSheet'),backdrop=$('questionQuickBackdrop');
    if(sheet){sheet.hidden=true;if(sheet.style){sheet.style.transform='';sheet.style.top='';sheet.style.left='';}}
    if(backdrop)backdrop.hidden=true;
    const title=$('activeThreadTitle');title?.setAttribute?.('aria-expanded','false');
  }
  function navJumpQuestionIndex(index){
    const entry=jumpQuestionUserEntries()[Number(index)];if(!entry)return;
    const sc=$('chatScroll'),node=entry.node;if(!sc)return;
    follow=false;markChatScrollIntent(900);
    const reduce=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    sc.scrollTo({top:Math.max(0,sc.scrollTop+node.getBoundingClientRect().top-navTop()),behavior:reduce?'auto':'smooth'});
    if(typeof node.classList?.remove==='function')node.classList.remove('is-nav-target');
    void node.offsetWidth;
    if(typeof node.classList?.add==='function')node.classList.add('is-nav-target');
    clearTimeout(node._navPulse);node._navPulse=setTimeout(()=>node.classList?.remove?.('is-nav-target'),1350);
    closeQuestionQuickSheet();
  }
  function navJump(pos,instant=false,highlight=true){
    const nav=msgNavState,row=nav.rows[pos],node=row&&cards.get(row.id)?.node;if(!node)return;
    const sc=$('chatScroll');nav.lock=row.id;follow=false;navSelection(pos);
    markChatScrollIntent(instant?250:900);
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
  function isMessageAwaitingInput(msg, index, view = mainMessageView) {
    if (!msg || msg.status !== 'streaming' || view.sessionId) return false;
    const messages=view.messages||[];
    if(index===undefined)index=messages.at(-1)===msg?messages.length-1:-1;
    const thread = view.thread?.id===view.threadId ? view.thread
      : view === mainMessageView ? state.threads?.find(item=>item.id===view.threadId) : view.thread;
    if (!thread || !(thread.awaiting_input || thread.pending_question)) return false;
    const pendingMsgId = thread.pending_question?.message_id;
    if (pendingMsgId != null && String(pendingMsgId) === String(msg.id)) return true;
    return index === messages.length - 1;
  }
  function computeLiveStatusModel(msg, sm, parsed, body, index, view = mainMessageView) {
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
    if (isMessageAwaitingInput(msg, index, view)) {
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
    const livePhase = liveThinkingPhase(msg, sm, body, tools, view);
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
        showStopAction: Boolean(!view.sessionId && view.capabilities.stop),
        showIdle: true,
        idleThresholdSec: 10,
        startedAtMs,
        lastProgressAt,
      };
    }
    if (livePhase === 'connecting' && !hasBody && !events.length) {
      const waitingElapsed = thinkingWaitingElapsedMs(msg, sm);
      return {
        tone: 'wait',
        label: formatThinkingWaitingText(waitingElapsed),
        thinkingWait: true,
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
      const waitingNoBody = !hasBody && !events.length;
      const waitingElapsed = thinkingWaitingElapsedMs(msg, sm);
      return {
        tone: waitingNoBody ? 'wait' : 'thinking',
        label: waitingNoBody
          ? `${formatThinkingWaitingText(waitingElapsed)} · ${headline}`
          : `正在思考 · ${headline}`,
        thinkingWait: waitingNoBody,
        showIdle: true,
        idleThresholdSec: 10,
        startedAtMs,
        lastProgressAt,
      };
    }
    const waitingNoBody = !hasBody && !events.length;
    return {
      tone: waitingNoBody ? 'wait' : 'thinking',
      label: hasBody ? '仍在执行中 · 等待后续响应' : formatThinkingWaitingText(thinkingWaitingElapsedMs(msg, sm)),
      thinkingWait: waitingNoBody,
      showIdle: true,
      idleThresholdSec: 10,
      startedAtMs,
      lastProgressAt,
    };
  }
  function liveStatusSignature(model) {
    // silence 分钟数变化体现在 label；showStopAction 变化（如进入 PC 会话）也必须实时刷新 DOM。
    // 首字等待秒数由 1s 心跳原位刷新，不进入签名避免每次事件跨秒都触发整槽 morph。
    const label = model?.thinkingWait
      ? String(model.label || '').replace(/^思考中，已 \d+ 秒/, '思考中，已 … 秒')
      : model?.label;
    return `${model.tone}|${label}|${model.showIdle ? 1 : 0}|${model.idleThresholdSec || 10}|${model.lastProgressAt > 0 ? 1 : 0}|${model.showStopAction ? 1 : 0}`;
  }
  function renderLiveStatusSlot(msg, sm, parsed, body, index, thinkingFlow, engine, waitLabel, elapsed, rawLockQ, view = mainMessageView) {
    if (msg.status !== 'streaming') return '';
    const awaiting = isMessageAwaitingInput(msg, index, view);
    // 无正文无思考且非待回答时沿用既有 pulse-wait 容器；等锁保留静态队列提示，其余统一展示「思考中，已 xx 秒」。
    if (!body && !thinkingFlow && !awaiting) {
      if (rawLockQ?.waiting) {
        return `<div class="pulse-wait"><i class="pulse-orb is-queued"></i>${engine} ${waitLabel} · <time>${elapsed}</time></div>`;
      }
      const runningTool = splitTraceTools(msg.tool_events || []).events.some(({ tool }) => tool?.status === 'running');
      if (!runningTool) {
        const waitingElapsed = thinkingWaitingElapsedMs(msg, sm);
        return `<div class="pulse-wait" role="status" aria-live="polite" data-thinking-wait="1"><i class="pulse-orb"></i><span class="pulse-wait-label">${formatThinkingWaitingHtml(waitingElapsed)}</span></div>`;
      }
    }
    // 卡片顶部已有醒目的等锁横条与「立即开始」按钮，底部不再重复渲染等锁条，避免超窄屏挤占。
    if (rawLockQ?.waiting) return '';
    const model = computeLiveStatusModel(msg, sm, parsed, body, index, view);
    const now = Date.now();
    const elapsedMs = model.startedAtMs > 0 ? Math.max(0, now - model.startedAtMs) : Math.max(0, positive(msg._liveElapsedMs) || positive(msg.duration_ms));
    const elapsedZh = fmtZhDuration(elapsedMs, { integerUnderMin: true });
    const idleSec = model.showIdle && model.lastProgressAt > 0 ? Math.max(0, Math.floor((now - model.lastProgressAt) / 1000)) : 0;
    const threshold = model.idleThresholdSec || 10;
    const idleText = idleSec >= threshold ? `距上次进展 ${fmtZhDuration(idleSec * 1000, { integerUnderMin: true })}` : '';
    // 静默残留告警附带快捷「结束本轮」按钮，复用既有 stopActiveRun 委托。
    const stopBtn = model.showStopAction ? `<button type="button" class="turn-live-stop-btn" data-stop-silence="1">结束本轮</button>` : '';
    return `<div class="turn-live-bar is-${escapeHtml(model.tone)}" role="status" aria-live="polite" data-live-status-bar="1" data-live-tone="${escapeHtml(model.tone)}" data-live-started="${model.startedAtMs || ''}" data-live-progress="${model.lastProgressAt || ''}" data-live-show-idle="${model.showIdle ? '1' : '0'}" data-live-idle-threshold="${threshold}"${model.thinkingWait ? ' data-live-thinking-wait="1"' : ''}><i class="turn-live-dot" aria-hidden="true"></i><span class="turn-live-label" title="${escapeHtml(model.label)}">${escapeHtml(model.label)}</span><span class="turn-live-meta mono"><span class="turn-live-elapsed" data-live-bar-elapsed="1">已用 ${escapeHtml(elapsedZh)}</span><span class="turn-live-idle" data-live-bar-idle="1"${idleText ? '' : ' hidden'}>${idleText ? escapeHtml(idleText) : ''}</span></span>${stopBtn}</div>`;
  }
  function updateStreamingLiveBarSlot(node, msg, parsed, body, index, view = mainMessageView) {
    const slot = node?.querySelector?.('[data-live-status-slot="1"]');
    if (!slot) return;
    const sm = ensureStageMetrics(msg);
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm.lock_queue;
    const engine = escapeHtml(cleanEngineTitle(msg.engine));
    const elapsed = fmtDuration(msg.created_at ? Date.now() - msg.created_at * 1000 : msg.duration_ms);
    const waitLabel = rawLockQ?.waiting ? '已暂停等锁（零词元消耗）' : formatThinkingWaitingText(thinkingWaitingElapsedMs(msg, sm));
    const hasThinkingFlow = Boolean(node?.querySelector?.('details.codex-worklog, details.codex-steps-worklog, details.codex-subagent-group, .turn-steer-user'));
    const nextHtml = renderLiveStatusSlot(msg, sm, parsed, body, index, hasThinkingFlow ? '1' : '', engine, waitLabel, elapsed, rawLockQ, view);
    const tpl = document.createElement('template');
    tpl.innerHTML = `<div class="turn-live-slot" data-live-status-slot="1">${nextHtml}</div>`;
    if (tpl.content.firstElementChild) morph(slot, tpl.content.firstElementChild);
  }
  // 看板/分支侧栏共享的流式投影：只组合纯解析与正文状态，不读写 DOM、不拉取详情。
  // 调用方须传 index（消息在列表中的下标）与 thread（当前会话快照）；缺省 index=0、thread=null。
  function projectStreamMessage(msg, opts = {}, view = mainMessageView) {
    const source = msg && typeof msg === 'object' ? msg : {};
    const options = opts || {};
    const context = options.view || (arguments.length >= 3 ? view : null);
    const index = Number.isInteger(options.index) ? options.index : (context ? context.messages.indexOf(source) : 0);
    const thread = 'thread' in options ? (options.thread ?? null) : (context && index===context.messages.length-1 ? context.thread : null);
    const parsed = extractInlineThink(source.content, source.thinking);
    const sm = ensureStageMetrics(source);
    const bodyState = streamBodyState(source, sm, parsed.content, index);
    const outcome = effectiveTurnOutcome(source, thread);
    return {
      parsed, sm, bodyState,
      body: bodyState.body,
      provisionalBody: bodyState.provisionalBody,
      isPromoted: bodyState.promoted,
      thinking: parsed.thinking,
      outcome,
      isStreaming: source.status === 'streaming',
      hasThinking: Boolean(parsed.thinking || segmentTraceItems(sm).length || (source.tool_events || []).length || bodyState.provisionalBody),
    };
  }
  if (typeof window !== 'undefined') window.TailAIStreamProjection = Object.freeze({projectStreamMessage});

  function headTelemetryParts(msg, sm, view, hasUsage, elapsed, live) {
    const exitRow = view.exits.find(exit => exit.id === msg.exit_id);
    const exitLabel = exitRow ? (typeof exitDisplayShortName === 'function' ? exitDisplayShortName(exitRow) : exitRow.short_name) : '';
    const parts = [];
    const time = fmtMsgTime(msg.created_at);
    if (time) parts.push(`<span data-tel-key="time">${escapeHtml(time)}</span>`);
    if (msg.model) parts.push(`<span data-tel-key="model">${escapeHtml(msg.model)}</span>`);
    if (exitLabel) parts.push(`<span data-tel-key="exit">${escapeHtml(exitLabel)}</span>`);
    parts.push(...renderTurnUsageInfo(msg, sm, hasUsage));
    if (live) parts.push(`<span class="live-timer" data-tel-key="elapsed" data-msg-live-elapsed="${positive(msg.created_at)||''}">${elapsed}</span>`);
    return parts;
  }
  // 主对话实时隔离状态条：同目录并发时自动进入隔离副本，文案保持克制清爽。
  function turnIsolationBannerHtml(){
    return '<div class="turn-isolation-banner" data-turn-isolation-banner="1" role="status"><span class="turn-isolation-dot" aria-hidden="true"></span><span class="turn-isolation-text">同目录并发 · 已自动进入隔离副本并行修改，完工自动融合</span></div>';
  }
  // 主对话消息融合卡片：复用子代理详情卡片的属性结构与视觉规范，仅附加消息级标识与主对话样式类。
  function renderMainTurnMergeCard(msg){
    const record=msg?.merge_record&&typeof msg.merge_record==='object'?msg.merge_record:null;
    if(!record)return '';
    if(typeof renderSubagentMergeCard!=='function')return '';
    return renderSubagentMergeCard({id:'main_'+String(msg.id),merge_record:record},{
      busy:Boolean(msg._mergeBusy),
      extraClass:'main-merge-card',
      extraAttrs:` data-merge-msg-id="${escapeHtml(String(msg.id))}"`
    });
  }
  // 局部替换某条消息内的主对话融合卡片，避免整条消息重绘打断阅读位置。
  function refreshMainTurnMergeCard(msg){
    if(!msg||typeof document==='undefined')return false;
    const id=String(msg.id);
    const article=[...document.querySelectorAll('.turn-assistant[data-msg-id]')].find(el=>el.dataset.msgId===id);
    if(!article)return false;
    let slot=article.querySelector('[data-main-merge-slot]');
    if(!slot){
      slot=document.createElement('div');
      slot.className='turn-main-merge-slot';
      slot.dataset.mainMergeSlot='1';
      const actions=article.querySelector('.turn-actions');
      if(actions)actions.before(slot);else article.append(slot);
    }
    slot.innerHTML=renderMainTurnMergeCard(msg);
    try{
      const entry=cards.get(msg.id);
      if(entry)entry.sig=null;
    }catch(_){}
    return true;
  }
  // 局部刷新某条消息的隔离状态条，不重建整条消息节点。
  function refreshTurnIsolationBanner(msg){
    if(!msg||typeof document==='undefined')return false;
    const id=String(msg.id);
    const article=[...document.querySelectorAll('.turn-assistant[data-msg-id]')].find(el=>el.dataset.msgId===id);
    if(!article)return false;
    const active=Boolean(msg._isolationActive||msg.turn_isolation_active);
    const existing=article.querySelector('.turn-isolation-banner');
    if(!active){
      existing?.remove();
      return true;
    }
    if(existing)return true;
    const template=document.createElement('template');
    template.innerHTML=turnIsolationBannerHtml();
    const node=template.content.firstElementChild;
    if(!node)return false;
    const head=article.querySelector('.asst-head');
    if(head)head.before(node);else article.prepend(node);
    return true;
  }
  function renderCard(msg, index, proseHtml, view = mainMessageView, thinkingContext = null) {
    const key = escapeHtml(msg.id), engine = escapeHtml(cleanEngineTitle(msg.engine));
    const cloud = !view.sessionId && !String(msg.id).startsWith('tmp');
    const action = (attr, label) => view.capabilities[{'copy-msg':'copy','quote-msg':'quote',regen:'regen',edit:'edit'}[attr]]
      ? `<button class="turn-act-btn" data-${attr}="${index}">${ICONS[{'copy-msg':'copy','quote-msg':'quote',regen:'retry',edit:'edit'}[attr]]}<span>${label}</span></button>` : '';
    const forkIcon = '<svg class="turn-act-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="6.5" r="1.5"/><path d="M4.5 5v6M4.5 9c0-1.9 2.1-2.5 5.5-2.5"/></svg>';
    const fork = cloud && view.capabilities.fork && Number.isInteger(msg.id) && view.thread && 'parent_thread_id' in view.thread && msg.status!=='streaming'
      ? `<button class="turn-act-btn" data-fork="${key}">${forkIcon}<span>从这里开侧边对话</span></button>` : '';
    if (msg.role === 'user') {
      const attachments=renderMessageAttachments(msg.attachments,view);
      return `<div class="turn-user" data-msg-id="${key}" data-msg-idx="${index}"><div class="user-col"><div class="user-pill">${displayUserBody(msg.content)}${attachments?`<div class="attach-grid">${attachments}</div>`:''}</div><div class="user-actions">${msg.created_at?`<time class="msg-time mono" title="${fmtFullTime(msg.created_at)}">${fmtMsgTime(msg.created_at)}</time>`:''}${action('copy-msg','复制')}${action('quote-msg','引用')}${cloud?action('edit','编辑重发'):''}${fork}</div></div></div>`;
    }
    const {parsed, sm, bodyState, body, outcome} = projectStreamMessage(msg, {index, thread: index===view.messages.length-1?view.thread:null}, view);
    const tools = msg.tool_events || [];
    const completed=cloud && view.threadId && msg.role==='assistant' && outcome.isEffectiveDone && body.trim();
    const approve=completed && view.capabilities.approve && view.permissionMode==='plan' && index===view.messages.length-1;
    const scope = `${view.traceScope}_${key}`;
    const details = (id, cls, summary, inside, auto=false) => {
      const traceKey=`${scope}:${id}`, open=view.traceOpenOverrides.get(traceKey) ?? auto;
      const deferred=msg.trace_deferred && ['think','tools','stages','report','timeline_exec'].includes(id);
      const content=open && deferred?'<div role="status">正在读取明细…</div>':typeof inside==='function'?(open?inside():''):inside;
      const compactSummary = id === 'tools' ? completedTraceTurnSummary(msg, sm, extractInlineThink(msg.content, msg.thinking), {}, view) : '';
      return `<details class="trace-item ${cls}${compactSummary ? ' is-compact-trace' : ''}" data-trace-key="${escapeHtml(traceKey)}" ${open?'open':''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${compactSummary || summary}</summary>${content}</details>`;
    };
    // 等锁状态优先读原始指标，避免阶段统计加工时丢失释放等待信息。
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm.lock_queue;
    const displayMode=getThinkingDisplayMode(), traceItems=segmentTraceItems(sm);
    const thinkingChars=msg.trace_deferred?msg.thinking_chars||parsed.thinking.length:parsed.thinking.length;
    const {plan,events}=splitTraceTools(tools);
    const hasThinking=Boolean(thinkingChars||traceItems.length||(msg.status==='streaming' && (events.length||bodyState.provisionalBody)));
    // 译文工具栏与轨迹正文放在展开体内，避免与折叠点击互相干扰。
    const thinkKey=thinkTranslationKey(msg,view),trans=state.thinkTranslations.get(thinkKey);
    const context=thinkingContext||buildThinkingViewContext(msg,sm,hasThinking?parsed:{...parsed,thinking:''},index,view,bodyState);
    const segments=context.segments;
    const roots=msg.subagent_runs?.filter(run=>!run.parent_run_id);
    const pendingForMsg=inlinePendingQuestionForMessage(msg,index,view);
    const stepsWorklog=renderStepsWorklog(msg,plan,scope,view);
    const thinkingFlow=(segments.map(seg=>{
      if(seg.type==='steer')return renderSteerBubble(seg.inst,msg,true,view);
      const traceKey=worklogTraceScope(msg,seg.segIndex,view);
      const segPending=Boolean(pendingForMsg)&&(seg.final??true);
      const viewState=context.states.get(seg.segIndex);
      const open=viewState.open;
      const deferredHtml='<div role="status">正在读取明细…</div>';
      // 收起时不生成内部重 DOM；历史明细尚未拉回时只保留轻量加载态，待回答卡片仍先原位渲染。
      const bodyHtml = !open ? "" : (msg.trace_deferred ? (segPending ? deferredHtml+renderThinkingWorklog(msg, sm, parsed, details, trans, seg, index, view) : deferredHtml) : renderThinkingWorklog(msg, sm, parsed, details, trans, seg, index, view));
      const userOpened=view.traceOpenOverrides.get(traceKey)===true;
      const turnSummary = completedTraceTurnSummary(msg, sm, parsed, {...seg,msgIndex:index}, view);
      const summaryHtml=turnSummary||renderThinkingSummarySlot(msg,sm,parsed,seg,index,view);
      const html=`<details class="trace-item is-thinking is-worklog codex-worklog${segmentTraceItems(sm).length ? ' has-trace-stream' : ''}${userOpened?' is-user-opened':''}${segPending?' is-awaiting-question':''}${turnSummary?' is-compact-trace':''}" data-trace-key="${escapeHtml(traceKey)}"${open?' open':''}><summary>${summaryHtml}<span class="trace-caret" aria-hidden="true">›</span></summary>${bodyHtml}</details>`;
      let compact=['compact','hidden'].includes(displayMode)?renderThinkingCompactFeed(msg,sm,details,seg,index,view):'';
      // 子代理运行或待回答期间保留紧凑 feed 节点并仅隐藏，条件解除后可原地复用既有胶囊与卡片。
      if(compact&&(segPending||hasRunningSubagent(msg)))compact=compact.replace('<div class="worklog-compact-feed"','<div class="worklog-compact-feed" hidden');
      return html+compact;
    }).join('')+stepsWorklog);
    const stepsCard='';
    const toolCount=msg.trace_deferred?msg.tool_count:events.length;
    // 提问工具已在思考框内以卡片归档，普通工具在无轨迹老消息中仍由 timeline 渲染。
    const timelineEvents=events.filter(event=>!isQuestionToolEvent(event.tool));
    // 轨迹内已内联工具时不再重复渲染 timeline，计划与阶段估算仍保留在底部报告。
    const timeline=!traceItems.length && timelineEvents.length ? details('tools','timeline',`已调用 ${timelineEvents.length} 步工具${timelineEvents.some(({tool})=>tool.status==='running')?' · 执行中':''}`,()=>{
      const ids=toolRunIds(tools,roots);
      return timelineEvents.map(event=>renderToolStep(event,details,ids[event.index],{msg,scope,roots,runs:msg.subagent_runs,view})).join('');
    }) : '';
    const subUsage=computeTurnCombinedUsage(msg,sm);
    const hasUsage=Boolean(body||thinkingChars||toolCount||msg.has_stage_detail||tools.length||sm.total_tokens||sm.cost_usd||subUsage.hasSubUsage);
    const stages=hasUsage?details('stages','is-stages',`<svg class="trace-item-ic" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>阶段估算`,()=>stageDetail(sm,msg)):'';
    const elapsed=fmtDuration(msg.created_at?Date.now()-msg.created_at*1000:msg.duration_ms);
    const info=headTelemetryParts(msg,sm,view,hasUsage,elapsed,msg.status==='streaming');
    // 首字前统一展示「思考中，已 xx 秒」，等锁场景保留静态队列提示。
    const waitLabel = rawLockQ?.waiting ? '已暂停等锁（零词元消耗）' : formatThinkingWaitingText(thinkingWaitingElapsedMs(msg, sm));
    const live=msg.status==='streaming';
    const doneAt=messageDoneAt(msg, index===view.messages.length-1?view.thread:null);
    if(doneAt)info.push(`<time class="msg-done-time mono" title="完成于 ${fmtFullTime(doneAt)}">完成于 ${navClock(doneAt)}</time>`);
    const summary=[];
    if(Number.isFinite(sm.first_body_ms))summary.push(`首字 ${fmtZhDuration(sm.first_body_ms)}`);
    if(Number.isFinite(sm.estimated_body_tps))summary.push(`≈${sm.estimated_body_tps.toFixed(1)} tok/s`);
    if(toolCount)summary.push(`工具 ${toolCount} 次`);
    if(!live && msg.duration_ms>0)summary.push(`总耗时 ${fmtZhDuration(msg.duration_ms)}`);
    const execution=hasUsage||positive(msg.duration_ms)>0||toolCount>0?details('timeline_exec','is-exec-timeline',`<svg class="trace-item-ic" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>执行时间线`,()=>renderTurnTimeline(sm,msg)):'';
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
      ? `<div class="lock-queue-banner is-waiting" data-lock-queue-banner="waiting"><span class="lock-queue-text"><svg class="lock-queue-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/></svg>排队等锁（已暂停避免词元消耗）· 等待 ${escapeHtml(String(rawLockQ.holders || '其他写任务'))} 完成后自动开始</span>${cloud && view.capabilities.bypassLock && view.threadId ? `<button type="button" class="lock-bypass-btn" data-bypass-lock="${escapeHtml(String(view.threadId))}">立即开始</button>` : ''}</div>`
      : rawLockQ?.concurrent && msg.status === 'streaming'
        ? `<div class="lock-queue-banner is-concurrent" data-lock-queue-banner="concurrent"><span class="lock-queue-text"><svg class="lock-queue-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.2h9.5M9.8 2.8l2.7 2.4-2.7 2.4M13 10.8H3.5M6.2 8.4l-2.7 2.4 2.7 2.4"/></svg>同目录另有 ${escapeHtml(String(rawLockQ.holders || '可写任务'))} 并行运行，留意避免同时改同一文件</span></div>`
        : rawLockQ && !rawLockQ.waiting && (rawLockQ.bypassed || Number(rawLockQ.waited_ms) >= 500)
          ? `<div class="lock-queue-banner is-acquired" data-lock-queue-banner="acquired"><span class="lock-queue-text">${rawLockQ.bypassed ? '<svg class="lock-queue-ic" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 1.8L3.8 8.8H8l-1 5.4 5.2-7H8l1-5.4z"/></svg>已手动跳过等锁，立即开始执行' : `✓ 前序写锁已释放（零词元暂停等待 ${fmtZhDuration(Number(rawLockQ.waited_ms))}），已刷新文件基线开始改动`}</span></div>`
          : '';
    const footer=folded?details('report','turn-report',summary.join(' · ')||'阶段汇报',()=>trace):`<small class="asst-telemetry mono">${summary.join(' · ')}</small>`;
    const liveStatusHtml = renderLiveStatusSlot(msg, sm, parsed, body, index, thinkingFlow, engine, waitLabel, elapsed, rawLockQ, view);
    const renderedProse = proseHtml ?? renderMarkdown(body,msg.id);
    const emptyBody = !String(body || '').trim() && (proseHtml === undefined || String(proseHtml || '') === '');
    // 主对话并发隔离状态条与融合卡片：仅在对应状态存在时渲染，保持普通消息零额外节点。
    const isolationBanner = (msg._isolationActive || msg.turn_isolation_active) ? turnIsolationBannerHtml() : '';
    const mainMergeCard = renderMainTurnMergeCard(msg);
    const html=`<article class="turn-assistant${msg.status==='streaming'?' is-streaming':''}" data-msg-id="${key}" data-msg-idx="${index}" data-msg-source="${engine}"><div>${msg.handoff_from?`<div class="handoff-divider"><span>⇄ 已接力 ${escapeHtml(msg.handoff_from)} 上下文</span></div>`:''}${switchBanner}${effortAdjustBanner}${lockQueueBanner}${isolationBanner}</div><div class="asst-head"><span class="asst-engine"><span class="asst-avatar">${iconForEngine(msg.engine)}</span>${engine}</span><small class="asst-telemetry mono">${info.join(' · ')}</small></div>${thinkingFlow}${folded?'':trace}<div class="md-prose${emptyBody?' is-empty':''}" data-prose-idx="${index}"${emptyBody?' hidden':''}>${renderedProse}</div><div class="turn-live-slot" data-live-status-slot="1">${liveStatusHtml}</div><div class="turn-main-merge-slot" data-main-merge-slot="1">${mainMergeCard}</div><div>${(msg.error_text || msg.status === 'error' || msg.status === 'failed') ? renderErrorCard(msg, cloud, action, index, view) : ''}${msg.status==='cancelled'?'<div class="msg-interrupted">中断</div>':''}${msg.status==='interrupted'?`<div class="msg-interrupted">历史记录 · 此轮未完成 ${cloud&&view.capabilities.resume&&index===view.messages.length-1?'<button type="button" class="turn-act-btn is-resume-btn" data-resume-interrupted="">${ICONS.retry}<span>接着继续</span></button>':''}</div>`:''}</div>${footer}<div class="turn-actions">${approve?`<button class="turn-act-btn is-approve-plan" data-approve-plan="${index}">✓ 批准方案并执行</button>`:''}${fork}${completed&&view.capabilities.learn?`<button class="turn-act-btn" data-learn="${index}">沉淀经验</button>`:''}${body&&msg.status!=='streaming'?action('copy-msg','复制全文')+action('quote-msg','引用'):''}${cloud&&msg.status!=='streaming'?action('regen','重新生成'):''}${doneAt?`<time class="msg-done-hover mono" title="完成于 ${fmtFullTime(doneAt)}">${fmtDoneClock(doneAt)}</time>`:''}</div></article>`;
    // 完成且思考块处于展开态时自动翻译；请求内部按译文缓存与中文占比去重。
    if (shouldAutoTranslateOpen(msg, scope, view, context)) maybeAutoTranslateThink(msg,view);
    return html;
  }

  const traceRequests=new Map();
  async function readTrace(msg,view=mainMessageView){
    const path=view===mainMessageView?historyPath():view.tracePath;
    if(!path)return;
    const url=path+'/messages/'+encodeURIComponent(msg.id)+'/trace';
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
      if (shouldAutoTranslateOpen(msg, `${view.traceScope}_${msg.id}`,view)) maybeAutoTranslateThink(msg,view);
    }catch(error){if(path===view.tracePath && view.messages.includes(msg)){
      showToast(error.message);
      const scope=`${view.traceScope}_${msg.id}:`;
      // 失败回退须覆盖所有思考分段，否则 :think_1 等显式展开态会继续显示永久加载态。
      for(const key of Array.from(view.traceOpenOverrides.keys()))if(key.startsWith(scope)&&/^(think(?:_\d+)?|tools|stages|report|timeline_exec)$/.test(key.slice(scope.length)))setBoundedMap(view.traceOpenOverrides,key,false,300);
    }}
    const index=view.messages.indexOf(msg),card=view.cards.get(msg.id);
    if(path===view.tracePath && index>=0 && card){card.sig=null;updateCard(msg,index,null,view);
      // 轨迹延迟加载补齐真实工具后，若当前提问仍归属该消息且尚未定位成功，则补跑一次自动定位。
      const pending=activeThreadForInlineQuestions(view)?.pending_question;
      if(pending && inlinePendingQuestionForMessage(msg,index,view))scheduleAutoLocatePendingQuestion(view.threadId,pending,view);
    }
  }
  const autoLocatedInlineQuestions = new Set();
  const locatingInlineQuestions = new Set();
  let inlineQuestionInteractionUntil = 0;
  function noteInlineQuestionInteraction(ms = 1200) {
    const now = typeof readingNow === 'function' ? readingNow() : (typeof performance !== 'undefined' ? performance.now() : Date.now());
    inlineQuestionInteractionUntil = Math.max(inlineQuestionInteractionUntil, now + ms);
    if (typeof markChatScrollIntent === 'function') markChatScrollIntent(900);
    // 交互期间暂停自动贴底跟随，避免流式重排或留白收缩把提问卡片拽离视口。
    if (follow) {
      follow = false;
      if (typeof syncBackBottomButton === 'function') syncBackBottomButton(typeof $ === 'function' ? $('chatScroll') : null);
    }
  }
  function inlineQuestionInteractionActive() {
    const now = typeof readingNow === 'function' ? readingNow() : (typeof performance !== 'undefined' ? performance.now() : Date.now());
    return now < inlineQuestionInteractionUntil;
  }
  function bindInlineQuestionInteractionGuards() {
    if (bindInlineQuestionInteractionGuards.bound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    bindInlineQuestionInteractionGuards.bound = true;
    const onInteract = event => {
      const card = event.target?.closest?.('.inline-question-card.is-pending');
      if (!card) return;
      noteInlineQuestionInteraction(1200);
    };
    // 捕获阶段先同步滚动意图，确保后续卡片重绘或焦点切换不会触发意外跳滚。
    for (const type of ['pointerdown', 'click', 'focusin', 'input']) document.addEventListener(type, onInteract, true);
  }
  if (typeof document !== 'undefined') bindInlineQuestionInteractionGuards();
  // 复合键区分同一消息中的多个提问，避免自动定位机会被彼此抢占。
  function inlinePendingAutoLocateKey(threadId, pending) {
    const firstQuestion = Array.isArray(pending?.questions) ? pending.questions[0] : null;
    const text = String(firstQuestion?.question || firstQuestion?.title || firstQuestion?.prompt || firstQuestion?.label || pending?.question || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    return [threadId ?? '', pending?.id ?? '', pending?.question_id ?? '', pending?.tool_id ?? '', pending?.message_id ?? '', text].join('\0');
  }
  function findInlineQuestionCard(questionId, ownerMessageId, view = mainMessageView) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const root = view === mainMessageView ? document : view.container;
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    const target = String(questionId ?? '');
    for (const card of root.querySelectorAll('.inline-question-card.is-pending')) {
      if (String(card?.dataset?.inlineQuestionId ?? card?.getAttribute?.('data-inline-question-id') ?? '') !== target) continue;
      // 同一提问标识重复时仍要求卡片位于真实归属消息内，避免误定位旧轮次。
      if (ownerMessageId != null && card.closest) {
        const owner = card.closest('[data-msg-id]');
        if (owner && String(owner.getAttribute?.('data-msg-id') ?? owner.dataset?.msgId ?? '') !== String(ownerMessageId)) continue;
      }
      return card;
    }
    return null;
  }
  function focusFirstInlineQuestionControl(card) {
    if (!card || typeof card.querySelector !== 'function') return;
    const control = card.querySelector('button.iq-option:not(:disabled), .iq-editor:not(:disabled), button[data-action="submit"]:not(:disabled), button:not(:disabled)');
    if (!control) return;
    try {
      if (typeof control.focus === 'function') control.focus({ preventScroll: true });
    } catch (_) { try { control.focus?.(); } catch (_) {} }
  }
  function scrollInlineQuestionCardIntoView(card, focus = false, opts = {}, view = mainMessageView) {
    if (!card) return false;
    const mainView = view === mainMessageView;
    const instant = Boolean(scrollPositioning || opts.instant || motionReduced());
    if (mainView) markChatScrollIntent(instant ? 250 : 900);
    const scroller = mainView ? (typeof $ === 'function' ? $('chatScroll') : null) : view.scroller;
    if (mainView) {
      const now = typeof readingNow === 'function' ? readingNow() : (typeof performance !== 'undefined' ? performance.now() : Date.now());
      // 定位窗口内保持阅读锚点，避免流式重绘把提问卡片拽离视口。
      inlineQuestionInteractionUntil = Math.max(inlineQuestionInteractionUntil, now + (instant ? 300 : 900));
    }
    let targetTop = scroller?.scrollTop || 0;
    try {
      let usedRectScroll = false;
      if (scroller && typeof scroller.getBoundingClientRect === 'function' && typeof scroller.scrollTo === 'function') {
        const scRect = scroller.getBoundingClientRect(), cardRect = card.getBoundingClientRect?.();
        if (scRect && cardRect && scRect.height > 0) {
          targetTop = scroller.scrollTop + (cardRect.top - scRect.top) - Math.max(12, (scroller.clientHeight - cardRect.height) / 2);
          usedRectScroll = true;
        } else if (typeof card.scrollIntoView === 'function') {
          card.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'center' });
        }
      } else if (typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'center' });
      }
      if (scroller) {
        if (mainView) {
          const maxScrollTop = typeof effectiveChatMaxScrollTop === 'function'
            ? effectiveChatMaxScrollTop(scroller)
            : Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          // 真实内容可滚动上限用于兜底定位，禁止把提问卡片滚出内容边界。
          const clampedTop = Math.max(0, Math.min(targetTop, maxScrollTop));
          if (usedRectScroll) scroller.scrollTo({ top: clampedTop, behavior: instant ? 'auto' : 'smooth' });
          // 只有真实 smooth 动画需要保护；同步落位立即交还用户滚动控制权。
          if (!instant) programmaticScrollUntil = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 480;
          else programmaticScrollUntil = 0;
          // 用真实内容底边间隙判断 nearBottom，避免把远离底部的提问卡片误判为跟随态。
          const baseGap = typeof effectiveChatContentBottomGap === 'function'
            ? effectiveChatContentBottomGap(scroller)
            : (scroller.scrollHeight - (Number(scroller.scrollTop) || 0) - scroller.clientHeight);
          const contentGap = baseGap + ((Number(scroller.scrollTop) || 0) - clampedTop);
          const nearBottom = contentGap >= -2 && contentGap < 90;
          // 问题卡片在底部附近时保持流式跟随，否则交还用户滚动控制权。
          follow = nearBottom;
          if (typeof syncBackBottomButton === 'function') syncBackBottomButton(scroller);
          else {
            const button = $('backBottom');
            if (button) button.hidden = nearBottom;
          }
          lastTrackedScrollTop = instant ? scroller.scrollTop : clampedTop;
          if (instant && scrollPositioning) {
            const epoch = navigation;
            const exitShield = () => { if (epoch === navigation && scrollPositioning) clearScrollPositioning(); };
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(exitShield); else setTimeout(exitShield, 0);
          }
        } else if (usedRectScroll) {
          scroller.scrollTo({ top: Math.max(0, targetTop), behavior: instant ? 'auto' : 'smooth' });
        }
      }
    } catch (_) { try { card.scrollIntoView?.({ behavior: instant ? 'auto' : 'smooth', block: 'center' }); } catch (_) {} }
    if (card._iqLocatePulse !== false) {
      card.classList?.add?.('is-locate-target');
      clearTimeout(card._iqLocateTimer);
      card._iqLocateTimer = setTimeout(() => card.classList?.remove?.('is-locate-target'), 1400);
    }
    if (focus) {
      const runFocus = () => focusFirstInlineQuestionControl(card);
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(runFocus); else runFocus();
    }
    return true;
  }
  function inlinePendingStillActive(pending, view = mainMessageView) {
    if (!pending) return false;
    const thread = activeThreadForInlineQuestions(view);
    const current = thread?.pending_question;
    if (!current) return false;
    const a = String(current.id ?? current.question_id ?? ''), b = String(pending.id ?? pending.question_id ?? '');
    return a && b ? a === b : current === pending;
  }
  function locateInlinePendingQuestion(pending, opts = {}, view = mainMessageView) {
    if (!pending) return false;
    const focus = Boolean(opts.focus);
    const maxAttempts = Number(opts.maxAttempts || 0);
    let attempts = Number(opts.attempts || 0);
    const done = success => { try { opts.onComplete?.(Boolean(success)); } catch (_) {} };
    const messages = view.messages || [];
    // 显式标识未命中时立即退出，绝不展开旧消息思考框或改写其 traceOpenOverrides。
    const msgIndex = inlinePendingOwnerIndex(messages, pending);
    if (msgIndex < 0) { done(false); return false; }
    const msg = messages[msgIndex];
    if (msg.trace_deferred) {
      // 工具明细未到齐时先等待轨迹，拿到真实归属工具后再查找并展开问题卡片。
      if (!msg._pendingTraceReadRequested) {
        msg._pendingTraceReadRequested = true;
        msg._traceReadRequested = true;
        const request = view.readTrace?.(msg,view);
        if (!request || typeof request.then !== 'function') { done(false); return false; }
        void request.then(() => {
          if (!inlinePendingStillActive(pending,view)) { done(false); return; }
          if (!msg.trace_deferred) locateInlinePendingQuestion(pending, { ...opts, attempts: attempts + 1 }, view);
          else done(false);
        });
      } else done(false);
      return false;
    }
    const scope = `${view.traceScope}_${msg.id}`;
    const segs = buildTurnSegments(msg, ensureStageMetrics(msg), extractInlineThink(msg.content, msg.thinking), view).filter(seg => seg.type === 'worklog');
    for (const seg of segs) setBoundedMap(view.traceOpenOverrides, worklogTraceScope(msg, seg.segIndex, view), true, 300);
    setBoundedMap(view.traceOpenOverrides, `${scope}:think`, true, 300);
    const cardNode = view.cards.get(msg.id)?.node;
    if (cardNode && typeof cardNode.querySelectorAll === 'function') {
      for (const det of cardNode.querySelectorAll('details.codex-worklog')) {
        det.open = true;
        det.setAttribute?.('open', '');
      }
    }
    let card = findInlineQuestionCard(pending.id ?? pending.question_id ?? '', msg.id, view);
    if (card && typeof card.closest === 'function') {
      let ancestor = card.parentElement;
      while (ancestor) {
        if (String(ancestor.tagName || '').toUpperCase() === 'DETAILS') { ancestor.open = true; ancestor.setAttribute?.('open', ''); }
        ancestor = ancestor.parentElement;
      }
    }
    if (!card && attempts < maxAttempts) {
      attempts += 1;
      setTimeout(() => {
        if (inlinePendingStillActive(pending,view)) locateInlinePendingQuestion(pending, { ...opts, focus, maxAttempts, attempts }, view);
        else done(false);
      }, 60);
      return false;
    }
    if (!card && view.messages.includes(msg)) {
      const entry = view.cards.get(msg.id);
      if (entry) entry.sig = null;
      updateCard(msg, msgIndex, null, view);
      card = findInlineQuestionCard(pending.id ?? pending.question_id ?? '', msg.id, view);
    }
    if (!card) { done(false); return false; }
    try {
      const iq = inlineQuestionApi();
      if (iq && typeof iq.expandInlineQuestion === 'function') iq.expandInlineQuestion(pending.id ?? pending.question_id ?? '', {threadId: view.threadId || view.thread?.id, view, viewId: view.viewId});
    } catch (_) {}
    const success = scrollInlineQuestionCardIntoView(card, focus, { instant: Boolean(opts.instant) }, view);
    try {
      const iq = inlineQuestionApi();
      if (iq && typeof iq.mountOrSyncInlineQuestionDom === 'function') iq.mountOrSyncInlineQuestionDom(card, msg, pending, {threadId: view.threadId || view.thread?.id, view, viewId: view.viewId});
      if (iq && typeof iq.refreshLocator === 'function' && view === mainMessageView) iq.refreshLocator();
    } catch (_) {}
    done(success);
    return success;
  }
  // 同一会话同一提问只自动定位滚动一次；仅真实卡片定位成功后才记账。
  function scheduleAutoLocatePendingQuestion(threadId, pending, view = mainMessageView) {
    if (!pending || !view.capabilities.locateQuestions) return;
    const key = inlinePendingAutoLocateKey(threadId ?? view.threadId, pending);
    if (autoLocatedInlineQuestions.has(key) || locatingInlineQuestions.has(key)) return;
    locatingInlineQuestions.add(key);
    // 首屏护盾内发起的定位即使显影帧先退出护盾，也须保持无动画落位，避免与问题卡片抢滚动。
    const instant = Boolean(scrollPositioning);
    const attempt = () => {
      if (!inlinePendingStillActive(pending,view)) { locatingInlineQuestions.delete(key); return; }
      locateInlinePendingQuestion(pending, { focus: false, instant, maxAttempts: 24, attempts: 0, onComplete(success) {
        if (success && inlinePendingStillActive(pending,view)) autoLocatedInlineQuestions.add(key);
        locatingInlineQuestions.delete(key);
      } });
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(attempt, 0));
    else setTimeout(attempt, 0);
  }
  function syncInlineQuestionsForCard(root, msg, index, view = mainMessageView) {
    if (!root || !msg) return;
    const pending = inlinePendingQuestionForMessage(msg, index, view);
    if (pending) {
      if (msg.trace_deferred && !msg._pendingTraceReadRequested) {
        msg._pendingTraceReadRequested = true;
        msg._traceReadRequested = true;
        if (view.readTrace) void view.readTrace(msg,view);
      }
      try {
        const iq = inlineQuestionApi();
        if (iq && typeof iq.mountOrSyncInlineQuestionDom === 'function') iq.mountOrSyncInlineQuestionDom(root, msg, pending, {threadId: view.threadId || view.thread?.id, view, viewId: view.viewId});
        if (view === mainMessageView && iq && typeof iq.refreshLocator === 'function') iq.refreshLocator();
      } catch (_) {}
      scheduleAutoLocatePendingQuestion(view.threadId, pending, view);
    }
  }
  // 供底部定位胶囊调用：展开思考框并滚到内联提问卡片，聚焦首个可交互控件。
  function locateInlineQuestion(questionId, opts = {}, view = mainMessageView) {
    const thread = activeThreadForInlineQuestions(view);
    const pending = opts.pending || thread?.pending_question || null;
    if (!pending) return false;
    if (questionId != null && String(questionId) !== '') {
      const id = String(pending.id ?? pending.question_id ?? '');
      if (id && id !== String(questionId)) return false;
    }
    return locateInlinePendingQuestion(pending, { focus: opts.focus !== false, maxAttempts: 8, attempts: 0 }, view);
  }
  // 本地回答成功后立即归档卡片并解除待回答强制展开；view 必须与 threadId 同属目标视图。
  function finalizeAnsweredQuestionUI(threadId, pending, action, payload, view = null) {
    if (!pending) return;
    const targetView = view && messageViews.has(view) ? view
      : (messageViewForThread(threadId) || (String(threadId) === String(state.activeThreadId) ? mainMessageView : null));
    if (!targetView) return;
    const thread = activeThreadForInlineQuestions(targetView);
    const pendingId = String(pending.id ?? pending.question_id ?? '');
    const current = thread?.pending_question;
    const cleared = questionStateFromThread({awaiting_input: false, pending_question: null});
    if (current && String(current.id ?? current.question_id ?? '') === pendingId) {
      Object.assign(thread, cleared);
    }
    const row = state.threads?.find(item => String(item.id) === String(threadId));
    if (row) Object.assign(row, cleared);
    const messages = targetView.messages || [];
    const msgIndex = inlinePendingOwnerIndex(messages, pending);
    const msg = msgIndex >= 0 ? messages[msgIndex] : null;
    if (msg) {
      const resolution = resolveQuestionResolution(pending, {action, payload});
      applyQuestionResolutionToMessage(msg, pending, resolution);
      // 线程态已清除时，消息上的旧 pending 字段不能再被内联卡片回退复用。
      msg.awaiting_input = false;
      msg.pending_question = null;
      msg.pending_question_count = 0;
      // 提问归档后清除定位阶段写入的强制展开覆盖，让已答卡片随思考框按当前显示模式收起。
      const traceScope = `${targetView.traceScope}_${msg.id}`;
      for (const key of Array.from(targetView.traceOpenOverrides.keys())) {
        if (key === `${traceScope}:think` || key.startsWith(`${traceScope}:think_`)) targetView.traceOpenOverrides.delete(key);
      }
      const entry = targetView.cards.get(msg.id);
      if (entry) entry.sig = null;
      updateCard(msg, msgIndex, null, targetView);
    }
    if (targetView === mainMessageView && typeof syncComposerActions === 'function') syncComposerActions();
    if (targetView === mainMessageView) try { inlineQuestionApi()?.refreshLocator?.(); } catch (_) {}
  }
  let deferredSelection=false;
  function selectionProtects(node) {
    const selection=typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if(!node || !selection?.rangeCount || selection.isCollapsed || !selection.getRangeAt(0).intersectsNode(node))return false;
    // 仅主视图选区释放后触发主对话补渲，侧边视图不能污染主渲染调度。
    if(messageViewForNode(node)===mainMessageView)deferredSelection=true;
    return true;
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
    // 空白没有可渐显的字形：开头的空白并入下一片，避免生成纯空白柔焦片。
    if(units.length>1&&!/\S/.test(units[0]))units.splice(0,2,units[0]+units[1]);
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
  // 待回答卡片自身或其直接承载行携带同一稳定 ID，位置变化时先移动旧节点再对齐。
  function inlinePendingCardId(child) {
    const card = child?.matches?.('.inline-question-card.is-pending') ? child : child?.querySelector?.(':scope > .inline-question-card.is-pending');
    const id = card?.dataset?.inlineQuestionId ?? card?.getAttribute?.('data-inline-question-id');
    return id == null ? '' : String(id);
  }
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
    // 待回答内联卡片在重绘/morph 时复用原 DOM 节点，避免输入草稿丢失与焦点跳走。
    if (node.classList?.contains?.('inline-question-card') && next.classList?.contains?.('inline-question-card')
      && node.classList.contains('is-pending') && next.classList.contains('is-pending')) {
      const nid = node.dataset?.inlineQuestionId ?? node.getAttribute?.('data-inline-question-id');
      const nextId = next.dataset?.inlineQuestionId ?? next.getAttribute?.('data-inline-question-id');
      if (nid && nextId && String(nid) === String(nextId)) {
        try {
          const view = opts.view || messageViewForNode(node);
          const threadId = view?.threadId || view?.thread?.id || opts.pending?.thread_id || '';
          inlineQuestionApi()?.mountOrSyncInlineQuestionDom?.(node, opts.msg || null, opts.pending || null, {threadId, view, viewId: view?.viewId});
        } catch (_) {}
        return;
      }
    }
    if (streamTokenForbiddenTags.has(node.nodeName) || node.matches?.(streamTokenForbiddenSelector)) {
      streamToken = passStream = applyStreamToken = false;
    }
    // 思考摘要按稳定角色 key 对齐：阶段切换只更新 label 内容，caret 不拆建、不错位。
    if (node.nodeName === 'SUMMARY' && next.nodeName === 'SUMMARY' && node.parentElement?.classList?.contains?.('codex-worklog')) {
      const keyOf = child => child?.nodeType === Node.ELEMENT_NODE
        ? (child.classList.contains('worklog-sum-label') ? 'label' : child.classList.contains('worklog-sum-timer') ? 'timer' : child.classList.contains('trace-caret') ? 'caret' : '')
        : '';
      const oldChildren = [...node.childNodes], nextChildren = [...next.childNodes];
      let oldIndex = 0;
      for (const nextChild of nextChildren) {
        const key = keyOf(nextChild);
        const oldChild = key ? oldChildren.find((child, index) => index >= oldIndex && keyOf(child) === key) : null;
        if (oldChild) {
          if (oldChild !== node.childNodes[oldIndex]) node.insertBefore(oldChild, node.childNodes[oldIndex] || null);
          morph(oldChild, nextChild, {msg:opts.msg || null,pending:opts.pending || null,view:opts.view || null});
        } else node.insertBefore(nextChild, node.childNodes[oldIndex] || null);
        oldIndex++;
      }
      while (node.childNodes.length > oldIndex) { if (selectionProtects(node.lastChild)) break; node.lastChild.remove(); }
      return;
    }
    // 长正文内容签名未变时整棵跳过，避免工具或折叠状态重绘击穿正文子树。
    if(node.hasAttribute?.('data-prose-idx')&&next.hasAttribute?.('data-prose-idx')&&node._proseBody!==undefined&&node._proseBody===next._proseBody)return;
    if(next.matches('.math-tex') && node.dataset.tex===next.dataset.tex && node.dataset.display===next.dataset.display && node.querySelector('.katex'))return;
    if(next.matches('.mermaid-stage') && node.dataset.mermaidSrc===next.dataset.mermaidSrc && node.querySelector('svg'))return;
    // 仅对小型浅层子树做 isEqualNode 短路，避免在大型容器每一层都重复全子树 O(N*depth) 递归比对。
    if (node.childNodes.length === next.childNodes.length && node.childElementCount <= 4 && node.attributes.length === next.attributes.length && node.isEqualNode(next)) return;
    const traceFollow=node.classList.contains('trace-content') && node.scrollHeight-node.scrollTop-node.clientHeight<28;
    // 属性同步前截留活跃动效类；class 必须合并后一次比对/写入，不能先删除再加回。
    const activeMotion = preservedMotionClasses.filter(name => node.classList.contains(name));
    for (const attr of [...node.attributes]) {
      if (!next.hasAttribute(attr.name) && !(attr.name === 'class' && activeMotion.length)) node.removeAttribute(attr.name);
    }
    if (!next.hasAttribute('class') && activeMotion.length) {
      const currentClasses = new Set((node.getAttribute('class') || '').split(/\s+/).filter(Boolean));
      const targetClasses = new Set(activeMotion);
      if (currentClasses.size !== targetClasses.size || [...targetClasses].some(name => !currentClasses.has(name))) node.setAttribute('class', [...targetClasses].join(' '));
    }
    for (const attr of next.attributes) {
      let value = attr.value;
      if (attr.name === 'class') {
        const currentClasses = new Set((node.getAttribute('class') || '').split(/\s+/).filter(Boolean));
        const targetClasses = new Set(`${value} ${activeMotion.join(' ')}`.split(/\s+/).filter(Boolean));
        // 仅类名顺序不同也视为等价，避免无意义重设 class 触发动画重播。
        if (currentClasses.size === targetClasses.size && [...targetClasses].every(name => currentClasses.has(name))) continue;
        value = [...targetClasses].join(' ');
      }
      if (node.getAttribute(attr.name)!==value) node.setAttribute(attr.name,value);
    }
    // 工具栏改为 header 后，首个子节点增删必须精确对齐，不能把旧正文错位 morph 成工具栏。
    let nodeIdx = 0, nextIdx = 0;
    if (node.classList?.contains?.('worklog-panel') && next.classList?.contains?.('worklog-panel')) {
      const oldFirst=node.firstChild, nextFirst=next.firstChild;
      const isToolbar=child=>child?.nodeType===Node.ELEMENT_NODE&&child.classList?.contains?.('think-toolbar');
      if (isToolbar(nextFirst) && !isToolbar(oldFirst)) {
        // header 已从目标移入旧节点，后续快照不再包含它；旧节点索引须跳过新 header。
        if (!selectionProtects(node)) { node.insertBefore(nextFirst,oldFirst||null); nodeIdx++; }
      } else if (!isToolbar(nextFirst) && isToolbar(oldFirst) && !selectionProtects(oldFirst)) oldFirst.remove();
    }
    // 目标子树会被 replaceWith/append 原地移走节点，先做静态快照避免 LIVE NodeList 缩短后吞掉兄弟节点。
    const nextChildren = [...next.childNodes];
    while (nextIdx < nextChildren.length) {
      const nextChild = nextChildren[nextIdx];
      const nextPendingId = inlinePendingCardId(nextChild);
      const currentChild = node.childNodes[nodeIdx];
      const currentPendingId = inlinePendingCardId(currentChild);
      // 当前旧节点是 pending 且与目标角色不符时，绝不能先按位置 morph 它；
      // 优先把后面的同角色旧节点/普通节点换到前面，否则把新节点插在 pending 之前。
      if (currentPendingId && currentPendingId !== nextPendingId) {
        if (selectionProtects(currentChild)) return;
        const candidate = [...node.childNodes].slice(nodeIdx + 1).find(child => nextPendingId
          ? inlinePendingCardId(child) === nextPendingId
          : !inlinePendingCardId(child) && !selectionProtects(child));
        if (candidate) {
          if (selectionProtects(candidate)) return;
          node.insertBefore(candidate, currentChild);
        } else {
          node.insertBefore(nextChild, currentChild);
          nodeIdx++;
          nextIdx++;
          continue;
        }
      }
      // 前置思考/工具节点增删不能把旧提问卡片按位置替换掉；按 ID 原地对齐可保住焦点、IME 与动画。
      if (nextPendingId) {
        const oldPendingChild = [...node.childNodes].find(child => inlinePendingCardId(child) === nextPendingId);
        if (oldPendingChild && oldPendingChild !== node.childNodes[nodeIdx] && !selectionProtects(oldPendingChild)) {
          node.insertBefore(oldPendingChild, node.childNodes[nodeIdx] || null);
        }
      }
      if (applyStreamToken && nextChild.nodeType === Node.TEXT_NODE) {
        // 双指针按逻辑文本组对齐，节点列表只读快照，不能在遍历中直接切片。
        let groupEnd = nodeIdx;
        while (groupEnd < node.childNodes.length && (node.childNodes[groupEnd].nodeType === Node.TEXT_NODE || node.childNodes[groupEnd].matches?.('span.mc-tok'))) groupEnd++;
        const group = Array.prototype.slice.call(node.childNodes, nodeIdx, groupEnd);
        const logical = group.map(part => part.nodeType === Node.TEXT_NODE ? part.data : part.textContent).join('');
        // 空组同样走波浪插入，补齐行内代码、加粗之后刚吐出的第一段新文本。
        if (nextChild.data.startsWith(logical)) {
          const delta = nextChild.data.slice(logical.length);
          if (delta && !/\S/.test(delta)) {
            // 纯空白增量（如块级段落之间的换行）没有可渐显的字形；包成 span 会让前一段失去 :last-child，
            // 多出的段落下边距在拆包时回落，贴底时整片内容随之下跳。直接并入纯文本，保持元素结构不变。
            const tail = groupEnd > nodeIdx ? node.childNodes[groupEnd - 1] : null;
            if (tail?.nodeType === Node.TEXT_NODE) tail.appendData(delta);
            else node.insertBefore(document.createTextNode(delta), node.childNodes[groupEnd] || null);
            let finalEnd = nodeIdx;
            while(finalEnd<node.childNodes.length&&(node.childNodes[finalEnd].nodeType===Node.TEXT_NODE||node.childNodes[finalEnd].matches?.('span.mc-tok')))finalEnd++;
            nodeIdx = finalEnd;
          } else if (delta) {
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
      const morphOpts = passStream
        ? {streamToken:true,streamTokenTarget:opts.streamTokenTarget,streamTokenRoot:opts.streamTokenRoot,msg:opts.msg || null,pending:opts.pending || null,view:opts.view || null}
        : {msg:opts.msg || null,pending:opts.pending || null,view:opts.view || null};
      if (node.childNodes[nodeIdx]) morph(node.childNodes[nodeIdx], nextChild, morphOpts);
      else node.append(nextChild);
      nodeIdx++;
      nextIdx++;
    }
    // 必须按全部子节点计数，合法 span.mc-tok 不能被元素计数漏删。
    while (node.childNodes.length > nodeIdx) { if (selectionProtects(node.lastChild)) break; node.lastChild.remove(); }
    // 贴底写入超大值由浏览器自动钳制到最大滚动位置，避免写后回读 scrollHeight 触发强制同步布局。
    if(traceFollow)node.scrollTop=1e9;
  }
  // 记录待回答卡片节点与焦点，重绘前后复用原节点，避免草稿丢失或输入焦点跳走。
  function captureInlinePendingCardState(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const saved = [];
    for (const node of root.querySelectorAll('.inline-question-card.is-pending')) {
      const id = String(node?.dataset?.inlineQuestionId ?? node?.getAttribute?.('data-inline-question-id') ?? '');
      if (!id) continue;
      const focused = active && node.contains?.(active) ? active : null;
      let range = null;
      if (focused && typeof focused.selectionStart === 'number') {
        try { range = [focused.selectionStart, focused.selectionEnd]; } catch (_) {}
      }
      saved.push({ node, id, focused, range });
    }
    return saved;
  }
  function restoreInlinePendingCardState(root, saved) {
    if (!root || !saved?.length) return;
    for (const item of saved) {
      if (!item.node?.isConnected) {
        let target = null;
        if (typeof root.querySelectorAll === 'function') {
          for (const card of root.querySelectorAll('.inline-question-card.is-pending')) {
            const id = String(card?.dataset?.inlineQuestionId ?? card?.getAttribute?.('data-inline-question-id') ?? '');
            if (id === item.id) { target = card; break; }
          }
        }
        if (target && target !== item.node) {
          try { target.replaceWith(item.node); } catch (_) {
            try { target.parentNode?.replaceChild?.(item.node, target); } catch (_) {}
          }
        }
      }
      if (item.focused && typeof document !== 'undefined' && document.activeElement !== item.focused && item.focused.isConnected !== false) {
        try {
          item.focused.focus?.({ preventScroll: true });
          if (item.range && typeof item.focused.setSelectionRange === 'function') item.focused.setSelectionRange(item.range[0], item.range[1]);
        } catch (_) {}
      }
    }
  }
  // 构造流式阶段轻量拓扑指纹，将 thinking / tool_events 文本变化拆出走局部槽位增量更新，不再每 100ms 击穿整卡重渲。
  function streamCardMeta(msg, parsed, last, index, view = mainMessageView) {
    const tools = msg.tool_events || [];
    const { plan, events } = splitTraceTools(tools);
    const tailEvent = events.at(-1)?.tool;
    const planSig = plan.length ? plan.map(item => `${item.status}:${item.label}`).join('|') : '0';
    const toolSig = events.length ? `${events.length}:${events.some(({tool})=>tool.status==='running')?1:0}:${tailEvent?.status || ''}:${String(tailEvent?.output || '').length}:${String(tailEvent?.detail || '').length}` : '0';
    const sm = ensureStageMetrics(msg), traceContentSig = thinkingTraceContentSignature(sm), traceStreamSig = thinkingTraceStreamSignature(sm);
    const rawLockQ = msg.stage_metrics?.lock_queue ?? sm?.lock_queue;
    // 等锁展示只关心阈值是否达到，原始毫秒心跳不得反复改变正文快速签名。
    const lockQueueSig = rawLockQ ? `${Boolean(rawLockQ.waiting)}:${Boolean(rawLockQ.concurrent)}:${rawLockQ.holders || ''}:${rawLockQ.overlaps || ''}:${Boolean(Number(rawLockQ.waited_ms || 0)>=500)}:${Boolean(rawLockQ.bypassed)}` : '';
    const bodyState = streamBodyState(msg, sm, parsed.content, index);
    const thinkingContext = buildThinkingViewContext(msg, sm, parsed, index, view, bodyState);
    const effectiveBody = bodyState.body;
    const provisionalBody = bodyState.provisionalBody;
    const displayMode = getThinkingDisplayMode();
    const summarySeg = thinkingContext.segments.filter(s => s.type === 'worklog').at(-1);
    const livePhase = summarySeg ? thinkingContext.states.get(summarySeg.segIndex).phase : liveThinkingPhase(msg, sm, effectiveBody, tools, view);
    // 首字前分发状态独立入签名，确保连接提示能立即切为等待模型首字。
    const promptDispatched = Boolean(msg._promptDispatched || sm?.prompt_dispatched);
    const awaitingInput=isMessageAwaitingInput(msg,index,view);
    const questionRunning=tools.some(item=>{const tool=item.tool||item;return tool.status==='running'&&isQuestionToolEvent(tool);});
    // 签名必须感知 question_brief 变化与待回答提问进退，确保思考槽及时原位刷新。
    const briefs=collectQuestionBriefCommentaries(msg,sm);
    const briefSig=briefs.length?briefs.map(entry=>`${entry.item?.id??''}:${String(entry.text).length}:${String(entry.text).slice(-24)}`).join('|'):'-';
    const pendingQ=inlinePendingQuestionForMessage(msg,index,view);
    const pendingSig=pendingQ?`${pendingQ.id??pendingQ.question_id??''}:${pendingQ.tool_id??''}:${pendingQ.anchor_trace_id??''}:${inlineQuestionCount(pendingQ)}`:'-';
    // 快速签名只保留拓扑和大状态；计数、活动文案与 livePhase 都交给 thinkSig 局部刷新。
    const runTopoSig = (msg.subagent_runs || []).map(run => [run.id, Boolean(run.parent_run_id), visualRunStatus(run)]);
    const runLiveSig = (msg.subagent_runs || []).map(run => {
      const status=visualRunStatus(run);
      // 纯计时秒数交给头部普通刷新，留在快速签名里会每秒击穿正文柔焦。
      const elapsed=null;
      const statusDetail=isFailureRunStatus(status)?(run.error_text||''):queuedRunHint(run,status);
      // 账户解析结果与落库字段一并入签名，自动切号或账户回填时触发卡片头部增量刷新。
      const acct=subagentAccountInfo(run);
      return [run.id, run.model, status, run.tool_count, run.child_count, run.round_index, run.task_kind, statusDetail, elapsed, run.activity_kind || '', run.activity_text || '',
        acct?.id || '', acct?.label || '', run.stage_metrics?.account_id || '', run.stage_metrics?.account_label || '',
        run.stage_metrics?.effort_adjustment?.requested || '', run.stage_metrics?.effort_adjustment?.effective || '',
        Boolean(run?.stage_metrics?.replan?.needed || run?.stage_metrics?.checkpoint?.stopped)];
    });
    const thinkSig = `${parsed.thinking.length}:${parsed.thinking.slice(-24)}:${traceContentSig}:${promptDispatched}:${lockQueueSig}:${awaitingInput}:${questionRunning}:${briefSig}:${pendingSig}:${livePhase}:${provisionalBody.length}:${provisionalBody.slice(-24)}:${JSON.stringify(runLiveSig)}`;
    const instSig = (msg.instructions || []).map(i => `${i.id}:${i.status}:${(i.attachments||[]).length}`).join(',');
    const steerCount=thinkingTraceItems(sm).filter(item=>item.kind==='steer').length;
    const segments = thinkingContext.segments;
    const segTopo = segments.map(s => s.type === 'worklog' ? `w${s.segIndex}${s.closedBySteer || s.closedBySubagent ? 'c' : 'o'}:${(s.inlineSubagentBatches || []).map(b => `${b.offset}:${b.runs.map(r => r.id).join('&')}`).join(',')}` : `st:${s.inst?.id || ''}`).join('|');
    const summaryHtml = summarySeg ? thinkingSummary(msg, sm, parsed, {...summarySeg,msgIndex:index}, view) : '';
    const effAdj = msg.stage_metrics?.effort_adjustment ?? sm?.effort_adjustment;
    const effAdjSig = effAdj ? `${effAdj.requested || ''}>${effAdj.effective || ''}` : '';
    const baseMeta = [
      msg.id, msg.engine, msg.model, msg.exit_id, msg.exit_ip, msg.handoff_from, msg.error_text, segTopo,
      Boolean(parsed.thinking), events.length > 0, runTopoSig, instSig, steerCount,
      (msg.stage_metrics?.account_switches || []).map(s => `${s.from_account || ''}>${s.to_account || ''}`).join(','),
      effAdjSig,
      Boolean(effectiveBody), Boolean(effectiveBody.trim()),
      displayMode, promptDispatched, lockQueueSig,
      view.permissionMode, last, index, view.sessionId, view.threadId
    ];
    // 完整签名覆盖阶段、轨迹与耗时；快速路径仅排除可由局部槽位接手的轨迹/耗时变化。
    const liveBarSig = liveStatusSignature(computeLiveStatusModel(msg, sm, parsed, effectiveBody, index, view));
    const meta = JSON.stringify([...baseMeta, planSig, traceStreamSig, thinkingDurationMs(msg, sm)]);
    const fastMeta = JSON.stringify(baseMeta);
    return { meta, fastMeta, planSig, thinkSig, toolSig, liveBarSig, tools, events, livePhase, displayMode, traceStreamSig, summaryHtml, thinkingContext };
  }
  if(typeof document !== 'undefined')document.addEventListener?.('click', async event => {
    const button=event.target?.closest?.('#chatStream [data-bypass-lock], [data-bypass-lock]');
    if(!button || button.disabled)return;
    const view=messageViewForNode(button);
    if(!view.capabilities.bypassLock)return;
    const tid=button.dataset.bypassLock;
    if(!tid)return;
    button.disabled=true;
    try{await apiFetch('/api/threads/' + encodeURIComponent(tid) + '/bypass-lock', { method: 'POST' });}
    catch(err){button.disabled=false;showToast(err.message);}
  });
  // 思考稳定前缀晋升后按元素节点回收柔焦片，避免误伤尾部仍在播放的片段。
  function flattenStableThinkingTokens(det,msg,sm,parsed,seg,view=mainMessageView) {
    if (!det?.querySelectorAll || !parsed) return;
    const trace=seg.items||thinkingTraceItems(sm), segIdx=seg.segIndex??0;
    const slots=[];
    const fullTrace=segmentTraceItems(sm);
    if(!fullTrace.length&&String(parsed.thinking||'').trim())slots.push(segIdx?`think_${msg.id}_${segIdx}`:`think_${msg.id}`);
    trace.forEach((item,itemIndex)=>{if(item.kind==='thinking')slots.push(`think_${msg.id}_${segIdx}_${itemIndex}`);});
    const roots=[...det.querySelectorAll('.worklog-think-prose')];
    const session=`${view.cacheScope}`;
    roots.forEach((root,rootIndex)=>{
      const cached=thinkingStreamMdCache.get(`${session}\0${slots[rootIndex]||''}`);
      if(!cached?.parts?.stable)return;
      const stable=document.createElement('template');stable.innerHTML=cached.parts.stable;
      const count=stable.content.children.length;
      for(let index=0;index<count&&index<root.children.length;index++)flattenStreamTokens(root.children[index]);
    });
  }
  // follow=false 时仅复用具名业务节点补偿阅读锚点，程序滚动保护避免误判用户滚动。
  let scrollAnchorDepth = 0;
  let cardBatchDepth = 0;
  function chatScrollAnchorKey(node) {
    const id=node?.dataset?.subagentId, trace=node?.dataset?.traceKey, message=node?.dataset?.msgId;
    return id ? `subagent:${id}` : trace ? `trace:${trace}` : message != null ? `message:${message}` : '';
  }
  // 只读取视口附近的少量顶层块，避免对全表节点逐个 getBoundingClientRect / getComputedStyle。
  function captureChatScrollAnchor() {
    if (typeof document === 'undefined' || follow !== false || scrollPositioning || scrollAnchorDepth) return null;
    const sc = $('chatScroll');
    if (!sc || sc.classList.contains('is-positioning')) return null;
    const stream = $('chatStream') || sc.querySelector?.('#chatStream');
    if (!stream) return null;
    const viewport = sc.getBoundingClientRect();
    if (!viewport.height) return null;
    const named = '[data-msg-id], .subagent-card[data-subagent-id], details.codex-worklog[data-trace-key], details.codex-subagent-group[data-trace-key]';
    const target = viewport.top + 8;
    const topLevel = stream.children;
    if (!topLevel?.length) return null;
    // 顶层消息块按文档顺序排列，二分找到首个与视口相交的块，不再扫描整张列表。
    let lo = 0, hi = topLevel.length - 1, start = hi;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (topLevel[mid].getBoundingClientRect().bottom <= viewport.top + 4) lo = mid + 1;
      else { start = mid; hi = mid - 1; }
    }
    let anchor = null, fallback = null, best = Infinity, fallbackHeight = Infinity, anchorTop = 0, fallbackTop = 0;
    const consider = node => {
      const rect = node.getBoundingClientRect();
      if (!rect.height || rect.width < 8 || rect.bottom <= viewport.top + 4 || rect.top >= viewport.bottom - 4) return;
      if (typeof node.checkVisibility === 'function' && !node.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return;
      if (rect.top >= viewport.top + 4 && rect.top < viewport.bottom - 4) {
        const distance = Math.abs(rect.top - target);
        if (distance < best) { best = distance; anchor = node; anchorTop = rect.top; }
      } else if (rect.top <= viewport.top + 4 && rect.bottom > viewport.top + 4 && rect.height < fallbackHeight) {
        fallbackHeight = rect.height; fallback = node; fallbackTop = rect.top;
      }
    };
    for (let i = Math.max(0, start - 1); i < topLevel.length; i++) {
      const block = topLevel[i], blockRect = block.getBoundingClientRect();
      if (blockRect.top >= viewport.bottom - 4) break;
      if (blockRect.bottom <= viewport.top + 4) continue;
      if (block.matches?.(named)) consider(block);
      for (const node of block.querySelectorAll?.(named) || []) consider(node);
    }
    const chosen = anchor || fallback;
    const anchorKey = chatScrollAnchorKey(chosen);
    if (!chosen || !anchorKey) return null;
    scrollAnchorDepth++;
    return {node: chosen, anchorKey, oldTop: anchor ? anchorTop : fallbackTop, sc, beforeTop: sc.scrollTop};
  }
  function restoreChatScrollAnchor(anchor) {
    if (!anchor) return;
    scrollAnchorDepth = Math.max(0, scrollAnchorDepth - 1);
    const sc = anchor.sc;
    if (scrollAnchorDepth || follow !== false || scrollPositioning || !anchor.node.isConnected ||
      chatScrollAnchorKey(anchor.node) !== anchor.anchorKey || sc.classList.contains('is-positioning')) return;
    // 先读完所有几何量，再统一写 scrollTop，避免写后回读触发强制回流。
    const currentTop = sc.scrollTop;
    if (currentTop !== anchor.beforeTop) return;
    const delta = anchor.node.getBoundingClientRect().top - anchor.oldTop;
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // 大块子代理或长思考展开常超过一屏；只做有限值与滚动边界保护，不能再按屏高放弃补偿。
    const maxScrollTop = Math.max(0, anchor.sc.scrollHeight - anchor.sc.clientHeight);
    const nextTop = Math.max(0, Math.min(maxScrollTop, currentTop + delta));
    if (!Number.isFinite(nextTop) || !Number.isFinite(maxScrollTop)) return;
    programmaticScrollUntil = Math.max(programmaticScrollUntil, now + 80);
    sc.scrollTop = nextTop;
    lastTrackedScrollTop = nextTop;
  }
  // 阅读位置保持层：follow=false 时以视口顶部最深的可见阅读块为锚点，按其内容坐标位移校正 scrollTop。
  // .chat-scroll 关闭了 overflow-anchor，iPad Safari 也不支持滚动锚定；上方流式增量、自动折叠、
  // 子代理面板伸缩以及下方内容收缩导致的 scrollTop 钳制都只能在这里统一抵消。
  // 锚点内容坐标未变的滚动（用户手势、查找、程序跳转）一律视为有意滚动，只重选锚点不回写。
  const READING_LEAF_SELECTOR = 'p,li,pre,blockquote,table,h1,h2,h3,h4,h5,h6,summary,hr,img,svg,video,canvas,.asst-head,.user-pill,.compact-divider,.compact-pending';
  // 垫高后至少留出的底部余量须大于滚动监听回到跟随态的 90px 阈值，否则恢复位置后会被翻回跟随并贴底。
  const READING_FLOOR_GAP = 96;
  // 状态挂在函数属性上，避免 renderStream 首帧早于本段 let 初始化时触发暂时性死区。
  function readingKeeperState() {
    return readingKeeperState.s || (readingKeeperState.s = {
      bound: false, anchor: null, raf: 0, settleUntil: 0, touchAt: 0, dragAt: 0,
      gestureUntil: 0, intentUntil: 0, lastIntentScrollAt: 0, toggleUntil: 0, floor: null, floorPx: 0, dirty: false, frozen: null,
    });
  }
  const readingNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  // 等待秒表原位刷新：仅改写文本节点数据，保留思考摘要子树节点身份（避免 textContent 整段重建）。
  if (typeof updateThinkingWaitingClocks === 'function') {
    const setTextPreserveNode = (el, text) => {
      if (!el) return;
      const next = String(text);
      if (el.textContent === next) return;
      if (el.firstChild?.nodeType === 3 && el.childNodes?.length === 1) el.firstChild.data = next;
      else el.textContent = next;
    };
    updateThinkingWaitingClocks = function(article, elapsedMs) {
      if (!article || typeof article.querySelector !== 'function') return;
      const seconds = Math.floor(Math.max(0, Number(elapsedMs) || 0) / 1000);
      const waitSec = article.querySelector('.pulse-wait-sec');
      if (waitSec) setTextPreserveNode(waitSec, String(seconds));
      const waitingText = typeof formatThinkingWaitingText === 'function'
        ? formatThinkingWaitingText(elapsedMs) : `思考中，已 ${seconds} 秒`;
      const replaceWaitingPrefix = el => {
        if (!el) return;
        const current = String(el.textContent || '');
        if (!current.startsWith('思考中，已 ')) return;
        const next = current.replace(/^思考中，已 \d+ 秒/, waitingText);
        if (next !== current) setTextPreserveNode(el, next);
      };
      replaceWaitingPrefix(article.querySelector('[data-live-thinking-wait="1"] .turn-live-label'));
      for (const el of article.querySelectorAll?.('.worklog-sum-label .worklog-sum-text') || []) replaceWaitingPrefix(el);
    };
  }
  // 记录用户滚动意图与最近一次上滑时间，供零死区脱锁和主动下滑恢复跟随判定使用。
  let lastUserScrollIntentAt = -1e9;
  let lastUserUpIntentAt = -1e9;
  // 程序主动跳转（导航、问题卡定位、诊断跳转等）前调用，期间不回写 scrollTop，以免打断平滑滚动。
  function markChatScrollIntent(ms = 900) {
    const k = readingKeeperState();
    k.intentUntil = Math.max(k.intentUntil, readingNow() + ms);
    k.anchor = null;
  }
  function readingGestureActive(k, now) {
    // 触摸或拖动滚动条最多按 10 秒计，防止丢失结束事件后永久停止保持。
    return (k.touchAt && now - k.touchAt < 10000) || (k.dragAt && now - k.dragAt < 10000) ||
      now < k.gestureUntil || now < k.intentUntil || now - k.lastIntentScrollAt < 160;
  }
  function releaseReadingFloor() {
    const k = readingKeeperState.s;
    if (!k) return;
    k.anchor = null;
    if (k.floor && k.floorPx) { k.floorPx = 0; k.floor.style.height = '0px'; }
  }
  // 用布局偏移累加内容坐标，不受 transform 入场动画与当前 scrollTop 影响。
  function readingContentTop(el, sc) {
    let top = 0, node = el;
    while (node && node !== sc) { top += node.offsetTop || 0; node = node.offsetParent; }
    if (node === sc) return top;
    return el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
  }
  function pickReadingAnchorAt(sc, stream, scRect, line) {
    const nodes = [], path = [];
    let parent = stream;
    for (let depth = 0; depth < 16 && parent; depth++) {
      let picked = null, index = -1, pickedStyle = null, below = null, belowIndex = -1, belowStyle = null;
      const kids = parent.children;
      for (let i = 0; i < kids.length; i++) {
        const el = kids[i], r = el.getBoundingClientRect();
        if ((!r.height && !r.width) || r.bottom <= line || r.top >= scRect.bottom) continue;
        const cs = getComputedStyle(el);
        // 悬浮、粘顶元素的位置随滚动变化，不能作为内容锚点。
        if (cs.position === 'absolute' || cs.position === 'fixed' || cs.position === 'sticky') continue;
        if (r.top <= line) { picked = el; index = i; pickedStyle = cs; break; }
        if (!below) { below = el; belowIndex = i; belowStyle = cs; }
      }
      if (!picked) { picked = below; index = belowIndex; pickedStyle = belowStyle; }
      if (!picked) break;
      nodes.push(picked);
      path.push({i: index, tag: picked.tagName, pos: readingContentTop(picked, sc)});
      if (picked.matches?.(READING_LEAF_SELECTOR) || !picked.firstElementChild) break;
      // 内部滚动容器自带滚动位置，锚点停在容器本身。
      if (/(auto|scroll)/.test(pickedStyle.overflowY) && picked.scrollHeight > picked.clientHeight + 1) break;
      parent = picked;
    }
    if (!nodes.length) return null;
    const root = nodes[0];
    const key = root.dataset?.msgId != null ? ['data-msg-id', root.dataset.msgId]
      : root.dataset?.compactId != null ? ['data-compact-id', root.dataset.compactId] : null;
    return {nodes, path, key, sig: String(nodes.at(-1).textContent || '').trim().slice(0, 64)};
  }
  // 视口内取多条探测线各选一个锚点：整段重绘替换掉顶部锚点时，下方仍存活的节点依然能给出精确位移。
  function pickReadingAnchor(sc, stream) {
    const scRect = sc.getBoundingClientRect();
    if (!scRect.height) return null;
    const headerBottom = document.querySelector('.floating-header')?.getBoundingClientRect?.().bottom || 0;
    const line = Math.max(scRect.top, Math.min(headerBottom, scRect.bottom - 48)) + 8;
    const span = Math.max(0, scRect.bottom - 24 - line), list = [];
    for (const ratio of [0, 0.3, 0.6, 1]) {
      const anchor = pickReadingAnchorAt(sc, stream, scRect, line + span * ratio);
      if (anchor && !list.some(item => item.nodes.at(-1) === anchor.nodes.at(-1))) list.push(anchor);
    }
    if (!list.length) return null;
    return {sc, list, st: sc.scrollTop, scope: `${state.activePcSessionId || ''}|${state.activeThreadId || ''}`};
  }
  const readingVisible = (node, stream) => Boolean(node?.isConnected && stream.contains(node) && node.getClientRects().length);
  function locateReadingAnchor(a, stream) {
    for (const item of a.list) {
      const leaf = item.nodes.at(-1);
      if (readingVisible(leaf, stream)) return {el: leaf, pos: item.path.at(-1).pos};
    }
    // 锚点全被替换：在最深的存活祖先内按同标签与文本前缀找回同一段内容，取离原位置最近者。
    for (const item of a.list) {
      if (item.sig.length < 6) continue;
      let scope = stream;
      for (let d = item.nodes.length - 2; d >= 0; d--) if (readingVisible(item.nodes[d], stream)) { scope = item.nodes[d]; break; }
      const pos = item.path.at(-1).pos, tag = item.path.at(-1).tag;
      let best = null, bestDistance = Infinity, scanned = 0;
      for (const node of scope.getElementsByTagName(tag)) {
        if (++scanned > 800) break;
        if (!node.getClientRects().length || !String(node.textContent || '').trim().startsWith(item.sig)) continue;
        const distance = Math.abs(readingContentTop(node, a.sc) - pos);
        if (distance < bestDistance) { bestDistance = distance; best = node; }
      }
      if (best) return {el: best, pos};
    }
    // 最后退回按下标与标签逐层找回首个锚点。
    const first = a.list[0];
    let depth = -1, el = null;
    for (let d = first.nodes.length - 1; d >= 0; d--) if (readingVisible(first.nodes[d], stream)) { depth = d; el = first.nodes[d]; break; }
    if (!el) {
      if (!first.key || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return null;
      el = stream.querySelector(`:scope > [${first.key[0]}="${CSS.escape(String(first.key[1]))}"]`);
      if (!el || !el.getClientRects().length) return null;
      depth = 0;
    }
    for (let d = depth + 1; d < first.path.length; d++) {
      const next = el.children[first.path[d].i];
      if (!next || next.tagName !== first.path[d].tag || !next.getClientRects().length) break;
      el = next; depth = d;
    }
    return {el, pos: first.path[depth].pos};
  }
  function readingFloor(sc) {
    const k = readingKeeperState();
    if (!k.floor) {
      k.floor = document.createElement('div');
      k.floor.className = 'chat-reading-floor';
      k.floor.setAttribute('aria-hidden', 'true');
      k.floor.style.cssText = 'height:0;margin:0;padding:0;border:0;pointer-events:none;overflow-anchor:none';
      k.floorPx = 0;
    }
    if (k.floor.parentNode !== sc || sc.lastElementChild !== k.floor) sc.append(k.floor);
    return k.floor;
  }
  function applyReadingTarget(k, sc, target, allowFloor) {
    // 读阶段：一次性取齐几何量，写 floor/style 后绝不再回读 scrollHeight。
    const ch = sc.clientHeight, scrollHeight = sc.scrollHeight, currentTop = sc.scrollTop;
    const oldFloorPx = k.floorPx || 0, contentH = Math.max(0, scrollHeight - oldFloorPx);
    let nextFloorPx = oldFloorPx, max = Math.max(0, scrollHeight - ch);
    if (target > max + 0.5) {
      if (allowFloor) {
        const need = Math.ceil(target + ch + READING_FLOOR_GAP - contentH);
        if (need > nextFloorPx) nextFloorPx = need;
      }
      max = Math.max(0, contentH + nextFloorPx - ch);
      target = Math.min(target, max);
    }
    target = Math.max(0, target);
    // 写阶段：先写垫块高度，再写 scrollTop，不读回任何布局属性。
    if (nextFloorPx !== oldFloorPx) {
      if (nextFloorPx > 0) {
        const floor = readingFloor(sc);
        floor.style.height = `${nextFloorPx}px`;
      } else if (k.floor) {
        k.floor.style.height = '0px';
      }
      k.floorPx = nextFloorPx;
    }
    if (Math.abs(currentTop - target) < 0.5) return;
    programmaticScrollUntil = Math.max(programmaticScrollUntil, readingNow() + 80);
    sc.scrollTop = target;
    lastTrackedScrollTop = target;
  }
  // 垫高只保证当前视口不被钳制并留出余量，随下方内容增长或用户上移逐步收回。
  function shrinkReadingFloor(k, sc) {
    if (!k.floorPx || !k.floor) return;
    // 读阶段完成后只写一次高度。
    const ch = sc.clientHeight, scrollHeight = sc.scrollHeight, scrollTop = sc.scrollTop;
    const contentH = Math.max(0, scrollHeight - k.floorPx);
    const keep = Math.max(0, Math.ceil(scrollTop + ch + READING_FLOOR_GAP - contentH));
    if (keep < k.floorPx) { k.floorPx = keep; k.floor.style.height = `${keep}px`; }
  }
  function runReadingKeeper() {
    if (typeof document === 'undefined') return;
    const k = readingKeeperState(), sc = $('chatScroll'), stream = $('chatStream');
    if (!sc || !stream) return;
    const active = follow === false && !scrollPositioning && state.messages.length > 0 &&
      !sc.classList.contains('is-positioning');
    if (!active) { releaseReadingFloor(); return; }
    // ===== 读阶段：先取齐滚动几何，再定位锚点与采集下一帧锚点，期间不写样式/scrollTop =====
    const st = sc.scrollTop, ch = sc.clientHeight, scrollHeight = sc.scrollHeight;
    if (!ch) { releaseReadingFloor(); return; }
    const now = readingNow(), a = k.anchor;
    const scope = `${state.activePcSessionId || ''}|${state.activeThreadId || ''}`;
    let target = null, allowFloor = false;
    if (a && a.sc === sc && a.scope === scope && !readingGestureActive(k, now)) {
      const hit = locateReadingAnchor(a, stream);
      if (hit) {
        const shift = readingContentTop(hit.el, sc) - hit.pos;
        const toggling = now < k.toggleUntil;
        // 上方自然增长只推动阅读内容，不撑垫块；只有内容收缩导致的钳制才允许垫高。
        if (Math.abs(shift) >= 1) { target = a.st + shift; allowFloor = !toggling && shift < 0; }
        // 锚点没动但 scrollTop 变小：要么正被压在新的最大值（下方收缩），要么是重绘中途先删后加、
        // 被中间态钳低后内容又长回来（无任何脚本滚动调用）。两者都不是用户滚动，垫高后恢复原位。
        else if (!toggling && st < a.st - 1 && (k.dirty || st >= scrollHeight - ch - 1)) { target = a.st; allowFloor = true; }
      }
    }
    const nextAnchor = pickReadingAnchor(sc, stream);
    // ===== 计算阶段：基于同一份只读几何快照推导垫块与目标滚动位置 =====
    const oldFloorPx = k.floorPx || 0, contentH = Math.max(0, scrollHeight - oldFloorPx);
    let nextFloorPx = oldFloorPx, targetTop = st;
    if (target != null) {
      const max0 = Math.max(0, scrollHeight - ch);
      if (target > max0 + 0.5) {
        if (allowFloor) {
          const need = Math.ceil(target + ch + READING_FLOOR_GAP - contentH);
          if (need > nextFloorPx) nextFloorPx = need;
        }
        const maxAfter = Math.max(0, contentH + nextFloorPx - ch);
        targetTop = Math.max(0, Math.min(target, maxAfter));
      } else {
        targetTop = Math.max(0, Math.min(target, max0));
      }
    }
    const keep = Math.max(0, Math.ceil(targetTop + ch + READING_FLOOR_GAP - contentH));
    if (keep < nextFloorPx) nextFloorPx = keep;
    const maxFinal = Math.max(0, contentH + nextFloorPx - ch);
    if (targetTop > maxFinal) targetTop = maxFinal;
    // ===== 写阶段：统一提交垫块高度与 scrollTop，写后不再读取布局 =====
    if (nextFloorPx !== oldFloorPx) {
      if (nextFloorPx > 0) {
        const floor = readingFloor(sc);
        floor.style.height = `${nextFloorPx}px`;
      } else if (k.floor) {
        k.floor.style.height = '0px';
      }
      k.floorPx = nextFloorPx;
    }
    const moved = target != null && Math.abs(st - targetTop) >= 0.5;
    if (moved) {
      programmaticScrollUntil = Math.max(programmaticScrollUntil, now + 80);
      sc.scrollTop = targetTop;
      lastTrackedScrollTop = targetTop;
    }
    k.dirty = false;
    if (nextAnchor) { nextAnchor.st = moved ? targetTop : st; k.anchor = nextAnchor; }
    else k.anchor = null;
  }
  // 非跟随态整卡重绘期间锁住消息流高度，避免先删后加的中间态把 scrollTop 钳低。
  function freezeReadingHeight() {
    if (typeof document === 'undefined' || follow !== false || scrollPositioning) return false;
    const k = readingKeeperState(), stream = $('chatStream');
    if (k.frozen || !stream?.style) return false;
    const height = Number(stream.offsetHeight) || 0;
    if (!height) return false;
    k.frozen = {stream, prev: stream.style.minHeight};
    stream.style.minHeight = `${height}px`;
    return true;
  }
  function thawReadingHeight(frozen) {
    const k = readingKeeperState.s;
    if (!frozen || !k?.frozen) return;
    const {stream, prev} = k.frozen;
    k.frozen = null;
    stream.style.minHeight = prev;
  }
  function bindReadingKeeper() {
    const k = readingKeeperState();
    if (k.bound || typeof document === 'undefined' || typeof requestAnimationFrame !== 'function') return;
    const sc = $('chatScroll'), stream = $('chatStream');
    if (!sc || !stream || typeof sc.addEventListener !== 'function') return;
    k.bound = true;
    const passive = {passive: true}, capture = {passive: true, capture: true};
    // ResizeObserver / scroll / MutationObserver 统一合批到单帧 rAF，避免同帧多次重入与读写交错。
    const settle = () => {
      if (k.raf) return;
      k.raf = requestAnimationFrame(() => {
        k.raf = 0;
        try { runReadingKeeper(); } catch (_) {}
        if (readingNow() < k.settleUntil && follow === false) settle();
      });
    };
    sc.addEventListener('scroll', () => {
      const now = readingNow();
      if (readingGestureActive(k, now)) { k.lastIntentScrollAt = now; settle(); return; }
      // 非手势滚动也走单帧 rAF 合批，避免滚动事件同帧反复进入阅读位置保持层。
      settle();
    }, passive);
    sc.addEventListener('wheel', () => { k.gestureUntil = Math.max(k.gestureUntil, readingNow() + 220); }, passive);
    sc.addEventListener('touchstart', () => { k.touchAt = readingNow(); }, passive);
    const touchEnd = event => {
      if (event.touches?.length) return;
      k.touchAt = 0;
      k.gestureUntil = Math.max(k.gestureUntil, readingNow() + 260);
    };
    sc.addEventListener('touchend', touchEnd, passive);
    sc.addEventListener('touchcancel', touchEnd, passive);
    sc.addEventListener('pointerdown', event => { if (event.target === sc) k.dragAt = readingNow(); }, passive);
    document.addEventListener('pointerdown', event => {
      const target = event.target;
      if (target?.closest?.('#chatStream')) {
        k.toggleUntil = readingNow() + 700;
        if (event.pointerType !== 'touch') k.dragAt = readingNow();
        return;
      }
      if (target === sc || target?.closest?.('.composer-stage')) return;
      markChatScrollIntent(900);
    }, capture);
    const pointerEnd = () => {
      if (!k.dragAt) return;
      k.dragAt = 0;
      k.gestureUntil = Math.max(k.gestureUntil, readingNow() + 200);
    };
    document.addEventListener('pointerup', pointerEnd, capture);
    document.addEventListener('pointercancel', pointerEnd, capture);
    document.addEventListener('keydown', event => {
      if (event.target?.closest?.('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
      markChatScrollIntent(700);
    }, capture);
    if (typeof MutationObserver === 'function') {
      new MutationObserver(records => {
        if (follow !== false) return;
        // 计时器只替换文本节点，不会让内容先变短；元素删除与属性切换才可能触发中间态钳制。
        if (!k.dirty) k.dirty = records.some(record => record.type === 'attributes' ||
          (record.type === 'childList' && [...record.removedNodes].some(node => node.nodeType === 1)));
        k.settleUntil = readingNow() + 300;
        settle();
      }).observe(stream, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'open', 'hidden', 'style']});
    }
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(() => { k.dirty = true; settle(); });
      observer.observe(stream);
      observer.observe(sc);
    }
  }
  function updateStreamingThinkingSlot(node, msg, parsed, index, view = mainMessageView, thinkingContext = null) {
    const det = [...(node?.querySelectorAll?.('details.trace-item.is-thinking.codex-worklog')||[])].at(-1);
    if (!det) return;
    const sm = ensureStageMetrics(msg), scope = `${view.traceScope}_${msg.id}`;
    const context = thinkingContext || buildThinkingViewContext(msg, sm, parsed, index, view);
    const trans = state.thinkTranslations.get(thinkTranslationKey(msg,view));
    const details = (id, cls, sumText, inside, auto = false) => {
      const key = `${scope}:${id}`, expanded = view.traceOpenOverrides.get(key) ?? auto;
      const content = typeof inside === 'function' ? (expanded ? inside() : '') : inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(key)}" ${expanded ? 'open' : ''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${sumText}</summary>${content}</details>`;
    };
    const segments=context.segments.filter(seg=>seg.type==='worklog');
    const seg=segments.at(-1)||{items:segmentTraceItems(sm),segIndex:0,final:true,closedBySteer:false,closedBySubagent:false};
    const pendingForMsg=inlinePendingQuestionForMessage(msg,index,view);
    const segPending=Boolean(pendingForMsg)&&(seg.final??true);
    const traceKey = det.dataset?.traceKey || worklogTraceScope(msg, seg.segIndex, view);
    const viewState = context.states.get(seg.segIndex) || computeThinkingViewState(msg, sm, context.bodyState.body, seg, index, view, context.bodyState.roundKey);
    // 收起、自动收拢或终态都立即摊平，保证思考区不遗留柔焦片。
    if(msg.status!=='streaming'||!det.open||!viewState.open)flattenStreamTokens(det);
    const next = document.createElement('template');
    const deferredHtml='<div role="status">正在读取明细…</div>';
    const slotBody = viewState.open ? (msg.trace_deferred ? (segPending ? deferredHtml+renderThinkingWorklog(msg, sm, parsed, details, trans, seg, index, view) : deferredHtml) : renderThinkingWorklog(msg, sm, parsed, details, trans, seg, index, view)) : '';
    next.innerHTML = `<details class="trace-item is-thinking is-worklog codex-worklog${seg.items?.length?' has-trace-stream':''}${viewState.open&&view.traceOpenOverrides.get(traceKey)===true?' is-user-opened':''}${segPending?' is-awaiting-question':''}" data-trace-key="${escapeHtml(traceKey)}" ${viewState.open ? 'open' : ''}><summary>${renderThinkingSummarySlot(msg,sm,parsed,seg,index,view)}<span class="trace-caret" aria-hidden="true">›</span></summary>${slotBody}</details>`;
    // 只更新最后一段思考槽位，并仅让最后一条活跃文字段增量吐字。
    const savedPendingCards = captureInlinePendingCardState(det);
    const target='.worklog-body > .worklog-think-prose, .worklog-step:last-child > .worklog-think-prose, .worklog-step:last-child > .worklog-commentary-text';
    morph(det,next.content.firstElementChild,{msg,pending:pendingForMsg,view,streamToken:msg.status==='streaming'&&det.open&&viewState.open,streamTokenTarget:target,streamTokenRoot:det});
    // morph 可能给刚晋升的稳定段补了尾字柔焦；必须在动画落地后立即摊平。
    if(msg.status==='streaming'&&viewState.open)flattenStableThinkingTokens(det,msg,sm,parsed,seg,view);
    restoreInlinePendingCardState(det, savedPendingCards);
    syncInlineQuestionsForCard(node, msg, index, view);
    const compact = det.nextElementSibling?.matches?.('.worklog-compact-feed')?det.nextElementSibling:null;
    if (compact) {
      if (segPending || hasRunningSubagent(msg)) {
        // 子代理运行或待回答期间只隐藏紧凑 feed，保留节点供条件解除后原地复用，避免销毁重建造成闪烁。
        compact.hidden = true;
        return;
      }
      if (compact.hidden) compact.hidden = false;
      const feed = document.createElement('template');
      feed.innerHTML = renderThinkingCompactFeed(msg, sm, details, seg, index, view);
      if (feed.content.firstElementChild) morph(compact, feed.content.firstElementChild, {msg,pending:pendingForMsg,view});
      else compact.remove();
    }
  }
  function updateStreamingStepsSlot(node, msg, plan, scope, view = mainMessageView) {
    const prose = node?.querySelector?.('[data-prose-idx]');
    const existing = node?.querySelector?.('details.codex-steps-worklog');
    if (!plan?.length) {
      if (existing && !selectionProtects(existing)) existing.remove();
      return;
    }
    const template = document.createElement('template');
    template.innerHTML = renderStepsWorklog(msg, plan, scope, view);
    const next = template.content.firstElementChild;
    if (!next) return;
    if (existing) morph(existing, next);
    else if (prose?.before) prose.before(next);
    else node?.append?.(next);
    // 完成项反馈只走节点去重标记，不依赖原生 toggle 或全局完成态观察器。
    markStreamingMotion(node?.querySelector?.('details.codex-steps-worklog') || node);
  }
  function updateStreamingToolsSlot(node, msg, tools, events, index, view = mainMessageView) {
    const det = node?.querySelector?.('details.trace-item.timeline');
    // Codex 轨迹已内联工具时，工具增量交给思考槽位中的 worklog 原地更新。
    if (!det) {
      if (node?.querySelector?.('details.trace-item.is-thinking.is-worklog')) updateStreamingThinkingSlot(node, msg, extractInlineThink(msg.content, msg.thinking), index, view);
      return;
    }
    const summary = det.querySelector(':scope > summary');
    if (summary) {
      const running = events.some(({ tool }) => tool.status === 'running');
      const nextSumHtml = `<span class="trace-caret" aria-hidden="true">▸</span>已调用 ${events.length} 步工具${running ? ' · 执行中' : ''}`;
      if (summary._sumHtml !== nextSumHtml) { summary.innerHTML = nextSumHtml; summary._sumHtml = nextSumHtml; }
    }
    if (!det.open) return;
    const pendingForMsg = inlinePendingQuestionForMessage(msg, index, view);
    const key = escapeHtml(msg.id);
    const scope = `${view.traceScope}_${key}`;
    const details = (id, cls, sumText, inside, auto = false) => {
      const traceKey = `${scope}:${id}`, open = view.traceOpenOverrides.get(traceKey) ?? auto;
      const content = typeof inside === 'function' ? (open ? inside() : '') : inside;
      return `<details class="trace-item ${cls}" data-trace-key="${escapeHtml(traceKey)}" ${open ? 'open' : ''}><summary><span class="trace-caret" aria-hidden="true">▸</span>${sumText}</summary>${content}</details>`;
    };
    const roots = msg.subagent_runs?.filter(run => !run.parent_run_id);
    const ids = toolRunIds(tools, roots);
    const tpl = document.createElement('template');
    tpl.innerHTML = events.map(event => renderToolStep(event, details, ids[event.index], {msg,scope,roots,runs:msg.subagent_runs,view})).join('');
    const nextSteps = [...tpl.content.childNodes];
    // 跳过 det.childNodes[0]（即 summary），原地增量 morph 工具步骤节点
    for (let i = 0; i < nextSteps.length; i++) {
      let existing = det.childNodes[i + 1];
      const nextPendingId = inlinePendingCardId(nextSteps[i]);
      const currentPendingId = inlinePendingCardId(existing);
      // 与 worklog 一致：旧 pending 不得先被非匹配步骤按位置 morph/替换。
      if (currentPendingId && currentPendingId !== nextPendingId) {
        if (selectionProtects(existing)) return;
        const candidate = [...det.childNodes].slice(i + 2).find(child => nextPendingId
          ? inlinePendingCardId(child) === nextPendingId
          : !inlinePendingCardId(child) && !selectionProtects(child));
        if (candidate) {
          if (selectionProtects(candidate)) return;
          det.insertBefore(candidate, existing);
        } else { det.insertBefore(nextSteps[i], existing); continue; }
        existing = det.childNodes[i + 1];
      }
      if (existing) morph(existing, nextSteps[i], {msg,pending:pendingForMsg,view});
      else det.append(nextSteps[i]);
    }
    while (det.childNodes.length > nextSteps.length + 1) {
      if (selectionProtects(det.lastChild)) break;
      det.lastChild.remove();
    }
  }
  function updateStreamingHeadTelemetry(node, msg, view = mainMessageView) {
    const tel = node?.querySelector?.('.asst-head .asst-telemetry');
    if (!tel) return;
    const sm = ensureStageMetrics(msg);
    const subUsage=computeTurnCombinedUsage(msg,sm);
    const hasUsage = Boolean(msg.content || msg.thinking || msg.tool_events?.length || sm.total_tokens || sm.cost_usd || subUsage.hasSubUsage);
    const elapsed = fmtDuration(msg.created_at ? Date.now() - msg.created_at * 1000 : msg.duration_ms);
    const template=document.createElement('template');
    template.innerHTML=headTelemetryParts(msg,sm,view,hasUsage,elapsed,true).join(' · ');
    const targets=[...template.content.querySelectorAll('[data-tel-key]')];
    const current=[...tel.querySelectorAll('[data-tel-key]')];
    const sameKeys=targets.length===current.length&&targets.every((item,index)=>item.dataset.telKey===current[index]?.dataset.telKey);
    if(!sameKeys){
      // 仅在遥测拓扑变化时重建子项；普通秒表与用量刷新一律按 key 原位写文本。
      tel.replaceChildren(...template.content.childNodes);
      return;
    }
    targets.forEach((target,index)=>{
      const item=current[index];
      if(item.textContent!==target.textContent)item.textContent=target.textContent;
      if(item.className!==target.className)item.className=target.className;
      if(item.getAttribute('title')!==target.getAttribute('title')){
        if(target.hasAttribute('title'))item.setAttribute('title',target.getAttribute('title'));
        else item.removeAttribute('title');
      }
      for(const attr of ['data-msg-live-elapsed']){
        const value=target.getAttribute(attr);
        if(value===null)item.removeAttribute(attr);
        else if(item.getAttribute(attr)!==value)item.setAttribute(attr,value);
      }
    });
  }
  function updateStreamingSubagentStats(node, msg) {
    // 秒表与活动指纹解耦：仅原位刷新统计文本，不重建卡片或等锁提示。
    for (const run of msg.subagent_runs || []) {
      const card = [...(node?.querySelectorAll?.('.subagent-card[data-subagent-id]') || [])]
        .find(item => item.dataset.subagentId === String(run.id));
      const stats = card?.querySelector?.('.subagent-card-stats');
      if (!stats) continue;
      const toolCount = positive(run.tool_count), childCount = positive(run.child_count);
      const durationText = timelineTime(positive(run.duration_ms));
      const html = `${toolCount} 步工具 <i aria-hidden="true">·</i> ${durationText}${childCount?` <i aria-hidden="true">·</i> 含 ${childCount} 个下属子代理`:''}`;
      if (stats.innerHTML === html) continue;
      // 秒表跳动只改文本节点，保留分隔符与卡片结构，避免无意义的 DOM 重建。
      const textParts = [`${toolCount} 步工具 `, ` ${durationText}`];
      if (childCount) textParts.push(' ', ` 含 ${childCount} 个下属子代理`);
      const textNodes = [...stats.childNodes].filter(part => part.nodeType === 3);
      if (textNodes.length === textParts.length && stats.querySelectorAll('i').length === (childCount ? 2 : 1)) {
        textNodes.forEach((part, partIndex) => { if (part.data !== textParts[partIndex]) part.data = textParts[partIndex]; });
      } else {
        stats.innerHTML = html;
      }
    }
  }
  // 摘要耗时只改文本节点；结构或角色变化仍交给 thinkSig 触发的正常 morph。
  function syncThinkingSummaryText(root, nextHtml) {
    if (!root || !nextHtml || selectionProtects(root)) return;
    const template = document.createElement('template');
    template.innerHTML = nextHtml;
    const children = [...root.childNodes], targetChildren = [...template.content.childNodes];
    if (children.length !== targetChildren.length || children.some((child, index) => child.nodeType !== targetChildren[index].nodeType)) return;
    const syncText = (node, target) => {
      if (target.nodeType === Node.TEXT_NODE) {
        if (node.nodeType === Node.TEXT_NODE) {
          if (node.data !== target.data) node.data = target.data;
          return true;
        }
        if (node.nodeType === Node.ELEMENT_NODE && node.childNodes.length === 1 && node.firstChild.nodeType === Node.TEXT_NODE) {
          if (node.firstChild.data !== target.data) node.firstChild.data = target.data;
          return true;
        }
        return false;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || target.nodeType !== Node.ELEMENT_NODE
        || node.nodeName !== target.nodeName) return false;
      // 角色类名与数据属性可原位同步；节点身份不变，避免摘要图标切换时重建。
      if (node.className !== target.className) node.className = target.className;
      for (const attr of [...target.attributes]) {
        if (attr.name === 'class') continue;
        if (node.getAttribute(attr.name) !== attr.value) node.setAttribute(attr.name, attr.value);
      }
      for (const attr of [...node.attributes]) {
        if (attr.name !== 'class' && !target.hasAttribute(attr.name)) node.removeAttribute(attr.name);
      }
      const nodeChildren = [...node.childNodes], targetNodes = [...target.childNodes];
      if (nodeChildren.length !== targetNodes.length || nodeChildren.some((child, index) => child.nodeType !== targetNodes[index].nodeType)) return false;
      return nodeChildren.every((child, index) => syncText(child, targetNodes[index]));
    };
    children.forEach((child, index) => syncText(child, targetChildren[index]));
  }
  function updateCard(msg,index,targetParent=null,view = mainMessageView) {
    const displayMode=getThinkingDisplayMode();
    const prev=view.cards.get(msg.id), sig=msg;
    if(msg.status!=='streaming')cancelTurn(msg,view);
    if (prev?.cardMode===view.permissionMode && prev.thinkingDisplay===displayMode && prev.last===(index===view.messages.length-1) && prev?.sig===sig && prev.status===msg.status && prev.index===index && msg.status!=='streaming' && !String(msg.id).startsWith('tmp')) return;
    const batchManaged = cardBatchDepth > 0;
    // 整批渲染由外层 runCardBatch 统一采集/恢复一次锚点与冻结高度，逐卡不再触发布局读写。
    const scrollAnchor = view === mainMessageView && !batchManaged ? captureChatScrollAnchor() : null;
    // 流式更新只做原位增量 morph，不锁 min-height，避免每次事件触发高度往返。
    const readingFrozen = !batchManaged && view === mainMessageView && msg.status !== 'streaming' && freezeReadingHeight();
    try {
    const cardPendingForMsg = inlinePendingQuestionForMessage(msg, index, view);
    const last=index===view.messages.length-1;
    let parts,meta,fastMeta,planSig='',body,thinkSig='',toolSig='',liveBarSig='',thinkingContext=null;
    if(msg.role==='assistant' && msg.status==='streaming'){
      // 遥测每帧更新，先失效阶段缓存再计算摘要与轨迹签名。
      stageCache.delete(msg);
      const parsed=extractInlineThink(msg.content,msg.thinking);
      const snap=streamCardMeta(msg,parsed,last,index,view);
      thinkingContext=snap.thinkingContext;
      body=thinkingContext.bodyState.body;
      meta=snap.meta; fastMeta=snap.fastMeta; planSig=snap.planSig; thinkSig=snap.thinkSig; toolSig=snap.toolSig; liveBarSig=snap.liveBarSig;
      const plan = splitTraceTools(snap.tools).plan, hasSteps = Boolean(plan.length);
      const fast=prev?.sig && prev.fastMeta===snap.fastMeta && body.length>=prev.body.length && body.startsWith(prev.body) && !selectionProtects(prev.node);
      parts=streamParts(body,msg.id,fast?prev.parts:null);
      if(fast){
        const bodyGrew = body.length > prev.body.length;
        const stepsAppeared = hasSteps && !prev.hasSteps;
        // 先判定是否需要贴底，再批量写入 DOM，避免写后读取滚动几何触发强制同步布局。
        const fastSc = view === mainMessageView ? (view.scroller || $('chatScroll')) : null;
        const needStickBottom = Boolean(fastSc && follow && !scrollPositioning &&
          (bodyGrew || planSig !== prev.planSig || thinkSig !== prev.thinkSig || stepsAppeared || toolSig !== prev.toolSig || liveBarSig !== prev.liveBarSig));
        if (bodyGrew) {
          const prose=prev.node.querySelector('[data-prose-idx]'), fresh=document.createElement('template');
          if (prose?.classList?.remove) prose.classList.remove('is-empty');
          prose?.removeAttribute?.('hidden');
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
            if (existing) morph(existing, child, isTail ? { streamToken: true,msg,pending:cardPendingForMsg,view } : {msg,pending:cardPendingForMsg,view});
            else prose.append(child);
            offset++;
          }
          while(prose.childNodes.length>offset){if(selectionProtects(prose.lastChild))break;prose.lastChild.remove();}
          Object.assign(prev,{body,parts,stableNodes:prev.stableNodes+promoted});
        }
        const planStepsAppeared = stepsAppeared;
        if (planSig !== prev.planSig) {
          updateStreamingStepsSlot(prev.node, msg, plan, `${view.traceScope}_${msg.id}`, view);
          prev.planSig = planSig;
        }
        prev.hasSteps = hasSteps;
        if (thinkSig !== prev.thinkSig || planStepsAppeared) {
          updateStreamingThinkingSlot(prev.node, msg, parsed, index, view, thinkingContext);
          markStreamingMotion(prev.node);
          prev.thinkSig = thinkSig;
        }
        // 秒级计时不进入签名；逐段原位同步摘要与独立计时槽，保留整个 summary 子树。
        const sm=ensureStageMetrics(msg);
        for(const det of prev.node.querySelectorAll?.('details.codex-worklog.is-thinking')||[]){
          const segIndex=Number(/:think(?:_(\d+))?$/.exec(det.dataset?.traceKey||'')?.[1]||0);
          const seg=thinkingContext.segments.find(item=>item.type==='worklog'&&item.segIndex===segIndex);
          if(!seg)continue;
          const label=det.querySelector(':scope > summary > .worklog-sum-label');
          if(label)syncThinkingSummaryText(label,thinkingSummary(msg,sm,parsed,{...seg,msgIndex:index},view));
          syncThinkingSummaryTimer(det.querySelector(':scope > summary > .worklog-sum-timer'),msg,sm,seg);
        }
        if (toolSig !== prev.toolSig) {
          updateStreamingToolsSlot(prev.node, msg, snap.tools, snap.events, index, view);
          markStreamingMotion(prev.node);
          prev.toolSig = toolSig;
        }
        if (liveBarSig !== prev.liveBarSig) {
          updateStreamingLiveBarSlot(prev.node, msg, parsed, body, index, view);
          prev.liveBarSig = liveBarSig;
        } else if (bodyGrew) {
          const liveBar = prev.node.querySelector?.('[data-live-status-bar="1"]');
          if (liveBar && positive(msg._lastProgressAt)) liveBar.dataset.liveProgress = String(msg._lastProgressAt);
        }
        if (bodyGrew) markStreamingMotion(prev.node, {body:true});
        updateStreamingSubagentStats(prev.node, msg);
        updateStreamingHeadTelemetry(prev.node, msg, view);
        // 正文增量与工具插入同帧落底，不能等下一帧再发现高度变化；已贴底时不再冗余提交。
        if (needStickBottom) commitScrollBottomNow();
        return;
      }
    }
    const template=document.createElement('template');
    const parsedBody=msg.role==='assistant'&&msg.status!=='streaming'?effectiveStreamBody(msg,ensureStageMetrics(msg),extractInlineThink(msg.content,msg.thinking).content,index):undefined;
    const nextProseHtml=parsedBody!==undefined?((parsedBody.trim()==='')?'':((prev?.node&&prev.renderedBody===parsedBody&&typeof prev.proseHtml==='string')?prev.proseHtml:renderMarkdown(parsedBody,msg.id))):undefined;
    template.innerHTML=renderCard(msg,index,parts?parts.stable+parts.tail:nextProseHtml,view,thinkingContext);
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
      const savedPendingCards = captureInlinePendingCardState(prev.node);
      morph(node,next,{msg,pending:cardPendingForMsg,view});
      restoreInlinePendingCardState(node, savedPendingCards);
    }
    else if (targetParent && typeof targetParent.append === 'function') targetParent.append(node);
    else {const nextCard=view.cards.get(view.messages[index+1]?.id);if(nextCard)nextCard.node.before(node);else view.container.append(node);}
    if (msg.status === 'streaming') markStreamingMotion(node, {body:true});
    if(parsedBody!==undefined&&!msg.trace_deferred){
      const trans=state.thinkTranslations.get(thinkTranslationKey(msg,view)),transSig=trans?JSON.stringify(trans):'';
      // 整卡刷新后同步复用签名，先收起再展开也能直接复用已渲染的思考子树。
      for(const det of node?.querySelectorAll?.('details.codex-worklog[open]')||[])if(det.querySelector?.('.worklog-body')){
        det._renderedMsg=msg;det._renderedTransSig=transSig;det._renderedUpgrade=Boolean(msg._traceNeedsFullUpgrade);
      }
    }
    // 仅当前真实选区保护整卡时失效签名；已释放的历史标记不得锁死快速路径。
    const cardProtected = selectionProtects(node);
    view.cards.set(msg.id,{node,index,cardMode:view.permissionMode,thinkingDisplay:displayMode,last:index===view.messages.length-1,status:msg.status,sig:cardProtected?null:sig,since:prev?.since||performance.now(),renderedBody:parsedBody,proseHtml:nextProseHtml});
    if(parts){template.innerHTML=parts.stable;Object.assign(view.cards.get(msg.id),{meta,fastMeta,planSig,thinkSig,toolSig,liveBarSig,hasSteps:Boolean(planSig!=='0'),body,parts,stableNodes:template.content.childNodes.length});}
    // 默认展开的历史明细只预取列表末尾三条，避免长对话同时触发大量请求。
    if(shouldReadDeferredTrace(msg,index,view)){
      msg._traceReadRequested=true;
      if(view.readTrace)void view.readTrace(msg,view);
    }
    syncInlineQuestionsForCard(node, msg, index, view);
    if(msg.status!=='streaming')enhanceRichContent(node);
    } finally {
      if (!batchManaged) { thawReadingHeight(readingFrozen); restoreChatScrollAnchor(scrollAnchor); }
    }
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
  // 超长首屏异步补帧状态须在函数调用前完成初始化，避免首帧同步进入时触发暂时性死区。
  let initialPrependPending = false;
  // 整批卡片渲染外层：整批前单次读锚点，整批写 DOM 后单次校正，避免 O(卡片数 × 候选数) 回流。
  function runCardBatch(render) {
    if (cardBatchDepth > 0) return render();
    const anchor = captureChatScrollAnchor();
    const frozen = freezeReadingHeight();
    cardBatchDepth++;
    try { return render(); }
    finally {
      cardBatchDepth--;
      restoreChatScrollAnchor(anchor);
      thawReadingHeight(frozen);
    }
  }
  function renderStream() {
    try { bindReadingKeeper(); } catch (_) {}
    renderStreamNow();
  }
  // 无新鲜缓存的冷切换：只做轻量清场并立即显示骨架屏，避免先跑一遍空态 renderStream 再被覆盖。
  function renderConversationSkeleton() {
    scheduleMsgNav(true);
    refreshOverview();
    const stream = $('chatStream'), displayMode = getThinkingDisplayMode();
    if (stream) {
      stream.classList.toggle('is-hide-thinking', displayMode === 'hidden');
      stream.dataset.thinkingDisplay = displayMode;
      stream.replaceChildren();
    }
    cards.clear();
    initialPrependPending = false;
    $('mainStage')?.classList.remove('is-empty');
    syncComposerActions();
    renderQueueTray();
    if (stream) stream.innerHTML = '<div class="chat-skeleton" role="status">正在读取会话…</div>';
  }
  function renderStreamNow() {
    return runCardBatch(() => {
    scheduleMsgNav(true);
    syncHeaderQuestionTrigger();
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
    const list=state.messages,buildingFirstFrame=!cards.size;
    if(buildingFirstFrame)initialPrependPending=false;
    if(list.length<=20 || cards.size || events.length || meta){
      const hadCards=cards.size>0,frag=buildingFirstFrame&&typeof document!=='undefined'&&typeof document.createDocumentFragment==='function'?document.createDocumentFragment():null;
      list.forEach((m,i)=>updateCard(m,i,frag||null));
      if(frag)stream.append(frag);
      else if(list.some((m,i)=>cards.get(m.id).node!==stream.children[i]))for(const m of list)stream.append(cards.get(m.id).node);
      layoutCompactCards(stream,events,meta,opened);
      // 已有卡片重排会打乱滚动位置，已贴底且不在定位态时立即贴回底部；loadOlder 期间 follow 为 false 不受影响。
      if(hadCards && follow && !scrollPositioning)commitScrollBottomNow();
      return;
    }
    // 后端单页最多 20 条；超长首屏先同步渲染末 20 条，剩余历史在定位护盾内静默补齐。
    let end=list.length-20;
    const initialFrag=document.createDocumentFragment();
    for(let i=end;i<list.length;i++){updateCard(list[i],i,initialFrag);initialFrag.append(cards.get(list[i].id).node);}
    stream.append(initialFrag);
    initialPrependPending=true;
    if(scrollPositioning)commitScrollBottomNow();else scrollBottom(true);
    const later=fn=>(window.requestIdleCallback?window.requestIdleCallback(fn,{timeout:120}):setTimeout(fn,16));
    const prepend=()=>{
      if(state.messages!==list || end<=0 || cards.size===list.length){initialPrependPending=false;return;}
      const sc=$('chatScroll'),anchor=stream.firstElementChild,top=anchor?.getBoundingClientRect().top;
      const start=Math.max(0,end-8),frag=document.createDocumentFragment();
      // 历史补帧也按整批渲染处理，避免逐卡采集锚点与冻结高度。
      runCardBatch(() => {
        for(let i=start;i<end;i++){updateCard(list[i],i,frag);frag.append(cards.get(list[i].id).node);}
      });
      stream.prepend(frag);
      // 护盾内补帧后同步刷新程序滚动窗口并贴底，完成前不提前显影。
      if(follow){if(scrollPositioning)commitScrollBottomNow();else scrollBottom();}
      else if(anchor){sc.scrollTop+=anchor.getBoundingClientRect().top-top;lastTrackedScrollTop=sc.scrollTop;}
      end=start;
      if(end)later(prepend);
      else{initialPrependPending=false;scheduleMsgNav(true);if(scrollPositioning&&follow)settleScrollReveal();}
    };later(prepend);
    });
  }
  function streamRenderingPaused() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }
  function cancelScheduledStreamFrame(view) {
    if (!view.streamFrame) return;
    if (view.streamFrameUsesRaf) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame
        : (typeof window !== 'undefined' ? window.cancelAnimationFrame : null);
      if (cancel) {
        if (typeof window !== 'undefined' && typeof cancelAnimationFrame !== 'function') cancel.call(window, view.streamFrame);
        else cancel(view.streamFrame);
      }
    } else if (typeof clearTimeout === 'function') clearTimeout(view.streamFrame);
    view.streamFrame = 0;
    view.streamFrameUsesRaf = false;
  }
  function flushTurnQueue(view) {
    if (streamRenderingPaused() || !view.pendingTurns.size) return;
    const queued = [...view.pendingTurns.keys()]
      .map(id => view.messages.find(msg => String(msg.id) === String(id)))
      .filter(Boolean);
    view.pendingTurns.clear();
    if (!queued.length) return;
    const sc = view === mainMessageView && typeof document !== 'undefined' ? $('chatScroll') : null;
    // 先读完旧滚动范围，再批量写 DOM；写完后只走一次统一贴底提交。
    const prevMaxTop = sc ? effectiveChatMaxScrollTop(sc) : -1;
    const painted = [];
    let hadStreaming = false;
    for (const msg of queued) {
      const index = view.messages.indexOf(msg);
      if (index < 0) continue;
      updateCard(msg, index, null, view);
      painted.push(msg);
      if (msg.status === 'streaming') hadStreaming = true;
    }
    view.streamLastFlushAt = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    view.streamHasFlushed = true;
    if (view === mainMessageView) {
      if (painted.some(msg => msg.status !== 'streaming')) scheduleMsgNav(true);
      if (follow && !scrollPositioning) {
        const epoch = navigation;
        commitScrollBottomNow();
        const nextMaxTop = sc ? effectiveChatMaxScrollTop(sc) : -1;
        // 与旧单消息路径一致：滚动范围未变且已在底部容差内时不额外排贴底帧。
        if (!sc || !hadStreaming || nextMaxTop !== prevMaxTop || Math.abs(nextMaxTop - (Number(sc.scrollTop) || 0)) > 1) {
          scheduleFollowScrollBottom();
        }
        if (painted.some(msg => msg.status !== 'streaming')) {
          const defer = typeof queueMicrotask === 'function' ? queueMicrotask : fn => Promise.resolve().then(fn);
          defer(() => { if (follow && epoch === navigation && !scrollPositioning) commitScrollBottomNow(); });
        }
      }
    } else {
      for (const msg of painted) view.scrollHooks?.afterPaint?.(msg);
    }
  }
  function requestStreamFrame(view, force = false) {
    if (!view.pendingTurns.size || view.streamFrame || streamRenderingPaused()) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame
      : (typeof window !== 'undefined' ? window.requestAnimationFrame : null);
    if (raf) {
      const tick = () => {
        if (streamRenderingPaused()) { view.streamFrame = 0; view.streamFrameUsesRaf = false; return; }
        const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
        const wait = force || !view.streamHasFlushed ? 0 : Math.max(0, STREAM_RENDER_INTERVAL_MS - (now - view.streamLastFlushAt));
        if (wait > 0) { view.streamFrame = raf.call(typeof window !== 'undefined' ? window : globalThis, tick); return; }
        view.streamFrame = 0;
        view.streamFrameUsesRaf = false;
        flushTurnQueue(view);
      };
      view.streamFrameUsesRaf = true;
      view.streamFrame = raf.call(typeof window !== 'undefined' ? window : globalThis, tick);
      return;
    }
    // 无 rAF 的 VM/单测环境保留定时器降级，首个窗口与旧行为一致等待 50ms。
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    const delay = force ? 0 : view.streamHasFlushed
      ? Math.max(0, STREAM_RENDER_INTERVAL_MS - (now - view.streamLastFlushAt))
      : STREAM_RENDER_INTERVAL_MS;
    view.streamFrameUsesRaf = false;
    view.streamFrame = setTimeout(() => {
      view.streamFrame = 0;
      flushTurnQueue(view);
    }, delay);
  }
  function cancelTurn(msg,view=mainMessageView){
    view.pendingTurns.delete(msg.id);
    if (!view.pendingTurns.size) cancelScheduledStreamFrame(view);
  }
  function paintTurnImmediately(msg,view) {
    const index=view.messages.indexOf(msg);
    if(index<0)return;
    const sc=view===mainMessageView&&typeof document!=='undefined'?$('chatScroll'):null;
    const prevMaxTop=sc?effectiveChatMaxScrollTop(sc):-1;
    updateCard(msg,index,null,view);
    // 所有 WS 绘制入口（首帧、晋升、正文增量、终态）都在 DOM 提交后同任务落底。
    if(view===mainMessageView){
      const epoch=navigation;
      if(follow&&!scrollPositioning){
        commitScrollBottomNow();
        const nextMaxTop=sc?effectiveChatMaxScrollTop(sc):-1;
        if(!sc||msg.status!=='streaming'||nextMaxTop!==prevMaxTop||Math.abs(nextMaxTop-(Number(sc.scrollTop)||0))>1){
          scheduleFollowScrollBottom();
        }
        if(msg.status!=='streaming'){
          const defer=typeof queueMicrotask==='function'?queueMicrotask:fn=>Promise.resolve().then(fn);
          defer(()=>{if(follow&&epoch===navigation&&!scrollPositioning)commitScrollBottomNow();});
        }
      }
    }else view.scrollHooks?.afterPaint?.(msg);
  }
  function scheduleTurn(msg,flush=false,view=mainMessageView) {
    if(view===mainMessageView&&msg.status!=='streaming')scheduleMsgNav(true);
    if(flush || msg.status!=='streaming'){cancelTurn(msg,view);paintTurnImmediately(msg,view);return;}
    view.pendingTurns.set(msg.id,true);
    requestStreamFrame(view);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (streamRenderingPaused()) {
        for (const view of messageViews) cancelScheduledStreamFrame(view);
        return;
      }
      // 回前台后立即在下一帧补齐脏队列，不受后台停留时长影响。
      for (const view of messageViews) if (view.pendingTurns.size) requestStreamFrame(view, true);
    });
  }
  // 滚动定位状态：切换会话首帧先隐藏消息流，贴底完成后再显影，避免先露顶部再跳到底部的闪现。
  let scrollBottomRaf = 0;
  let followScrollRaf = 0;
  let scrollPositioning = false;
  let scrollRevealRaf = 0;
  let scrollRevealFallbackTimer = 0;
  let programmaticScrollUntil = 0;
  let lastTrackedScrollTop = 0;
  // iPadOS Safari 跨进程滚动层（WKChildScrollView）在特定视口下可能将最大滚动偏移钳在 rawMaxTop - slack（<=80px）；
  // 按视口尺寸与滚动区 clientHeight 记忆零用户手势下的原生回钳余量，既阻断流式增长期往复拉扯，也覆盖输入台横条伸缩恢复。
  const nativeBottomClampByCh = new Map();
  let nativeBottomClampViewportKey = '';
  let lastBottomCommitMeta = null;
  function syncNativeBottomClampViewport() {
    const vpKey = typeof window !== 'undefined'
      ? `${Math.round(Number(window.innerWidth) || 0)}x${Math.round(Number(window.innerHeight) || 0)}`
      : '';
    if (vpKey !== nativeBottomClampViewportKey) {
      nativeBottomClampByCh.clear();
      nativeBottomClampViewportKey = vpKey;
    }
  }
  function resetNativeBottomClampSlack() {
    nativeBottomClampByCh.clear();
    nativeBottomClampViewportKey = '';
    lastBottomCommitMeta = null;
  }
  function hasKnownNativeBottomClamp(sc) {
    if (!sc) return false;
    syncNativeBottomClampViewport();
    const chKey = Math.round(Number(sc.clientHeight) || 0);
    return (nativeBottomClampByCh.get(chKey) || 0) > 0;
  }
  function effectiveChatMaxScrollTop(sc) {
    if (!sc) return 0;
    syncNativeBottomClampViewport();
    const scrollH = Number(sc.scrollHeight) || 0, clientH = Number(sc.clientHeight) || 0;
    const rawMaxTop = Math.max(0, scrollH - clientH);
    const knownSlack = nativeBottomClampByCh.get(Math.round(clientH)) || 0;
    const slack = (knownSlack > 0 && rawMaxTop > knownSlack) ? knownSlack : 0;
    return Math.max(0, rawMaxTop - slack);
  }
  function effectiveChatBottomGap(sc) {
    if (!sc) return 0;
    return effectiveChatMaxScrollTop(sc) - (Number(sc.scrollTop) || 0);
  }
  // 真实内容底边间隙：只扣除阅读垫块，反映实际消息内容到视口底边的距离。
  function effectiveChatContentBottomGap(sc) {
    if (!sc) return 0;
    const k = readingKeeperState.s;
    const floorPx = Number(k?.floorPx) || 0;
    const scrollH = Number(sc.scrollHeight) || 0;
    const clientH = Number(sc.clientHeight) || 0;
    const contentH = Math.max(0, scrollH - floorPx);
    return contentH - (Number(sc.scrollTop) || 0) - clientH;
  }
  function syncBackBottomButton(sc) {
    if (typeof document === 'undefined') return;
    if (!sc) sc = $('chatScroll');
    const btn = $('backBottom');
    if (!btn) return;
    if (follow) { btn.hidden = true; return; }
    if (!sc) return;
    btn.hidden = !(effectiveChatContentBottomGap(sc) > 24);
  }
  function disengageFollow(sc, opts = {}) {
    if (!sc && typeof $ === 'function') sc = $('chatScroll');
    const now = readingNow();
    follow = false;
    // 脱锁后短暂标记阅读意图并清空旧锚点，防止真实上滑被阅读保持层回写旧底部；停稳后再采集新锚点。
    markChatScrollIntent(220);
    if (scrollBottomRaf) { cancelAnimationFrame(scrollBottomRaf); scrollBottomRaf = 0; }
    if (followScrollRaf) { cancelAnimationFrame(followScrollRaf); followScrollRaf = 0; }
    lastUserScrollIntentAt = Math.max(lastUserScrollIntentAt, now);
    if (opts && opts.fromUpIntent) lastUserUpIntentAt = Math.max(lastUserUpIntentAt, now);
    if (sc) syncBackBottomButton(sc);
  }
  function noteNativeChatScrollClamp(sc) {
    // 仅 Apple 触屏环境学习原生回钳，避免桌面浏览器把用户小幅上滑误判为 iPadOS 回钳。
    if (typeof document !== 'undefined' && !document.documentElement?.classList?.contains?.('is-apple-touch')) return false;
    if (!sc || !follow || !lastBottomCommitMeta) return false;
    const now = readingNow();
    const committedAt = Number(lastBottomCommitMeta.at);
    // 仅最近一次贴底提交后的短暂窗口内，且用户超过 600ms 无任何滚动意图/手势时，才可能是 Safari 原生回钳。
    if (!Number.isFinite(committedAt) || now - committedAt > 180) return false;
    if (now - lastUserScrollIntentAt <= 600) return false;
    const k = readingKeeperState.s;
    if (k && readingGestureActive(k, now)) return false;
    syncNativeBottomClampViewport();
    const scrollH = Number(sc.scrollHeight) || 0, clientH = Number(sc.clientHeight) || 0;
    if (!(scrollH > 0 && clientH > 0)) return false;
    // 仅排除内容变矮导致的正常钳制；放行首帧护盾期内及输入区增高（如 529->504->446）后的原生回钳。
    if (scrollH < lastBottomCommitMeta.sh - 1) return false;
    const rawMaxTop = Math.max(0, scrollH - clientH);
    const currentTop = Number(sc.scrollTop) || 0;
    const prevTop = Number.isFinite(lastTrackedScrollTop) ? lastTrackedScrollTop : lastBottomCommitMeta.targetTop;
    const gap = rawMaxTop - currentTop;
    if (currentTop < prevTop - 0.5 && gap > 1 && gap <= 80) {
      const chKey = Math.round(clientH);
      if (!nativeBottomClampByCh.has(chKey) && nativeBottomClampByCh.size >= 8) {
        const oldestKey = nativeBottomClampByCh.keys().next().value;
        nativeBottomClampByCh.delete(oldestKey);
      }
      nativeBottomClampByCh.set(chKey, gap);
      lastBottomCommitMeta = { sh: scrollH, ch: clientH, targetTop: currentTop, at: now };
      lastTrackedScrollTop = currentTop;
      return true;
    }
    return false;
  }
  // 进入定位态：隐藏消息流并取消所有待执行的补帧，等待贴底稳定后再显影。
  function beginScrollPositioning() {
    if (scrollRevealRaf) { cancelAnimationFrame(scrollRevealRaf); scrollRevealRaf = 0; }
    if (scrollRevealFallbackTimer) { clearTimeout(scrollRevealFallbackTimer); scrollRevealFallbackTimer = 0; }
    if (scrollBottomRaf) { cancelAnimationFrame(scrollBottomRaf); scrollBottomRaf = 0; }
    if (followScrollRaf) { cancelAnimationFrame(followScrollRaf); followScrollRaf = 0; }
    resetNativeBottomClampSlack();
    // 无 document 的 VM 沙箱直接返回，避免后续 DOM 查询触发 ReferenceError
    if (typeof document === 'undefined') return;
    releaseReadingFloor();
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
    if (!readingKeeperState.s?.bound) { try { bindReadingKeeper(); } catch (_) {} }
    releaseReadingFloor();
    // 计算扣除原生回钳余量后的有效最大滚动偏移；已在 1px 容差内时不再重复触发 setter 写入。
    const scrollH = Number(sc.scrollHeight) || 0, clientH = Number(sc.clientHeight) || 0;
    const targetTop = effectiveChatMaxScrollTop(sc);
    if (!Number.isFinite(sc.scrollTop) || Math.abs(targetTop - sc.scrollTop) > 1) {
      sc.scrollTop = targetTop;
    }
    lastBottomCommitMeta = { sh: scrollH, ch: clientH, targetTop: sc.scrollTop, at: readingNow() };
    lastTrackedScrollTop = sc.scrollTop;
    if (button) button.hidden = true;
    return Math.abs(effectiveChatMaxScrollTop(sc) - sc.scrollTop) <= 2;
  }
  // 首帧落底：连续两帧确认贴底后显影，rAF 被系统暂停时用短定时器兜底。
  function settleScrollReveal(epoch = navigation) {
    // 无 document 的 VM 沙箱直接返回，避免提交贴底与显影时访问 DOM
    if (typeof document === 'undefined') return;
    // 首帧已把待回答卡片精准定位到非底部时，显影不得再执行贴底把视图拉离问题。
    if (scrollPositioning && activeThreadForInlineQuestions()?.pending_question && !follow) {
      clearScrollPositioning();
      return;
    }
    // 超长首屏仍在补帧时保持护盾，避免末段先显影后 prepend 造成二次回跳。
    if(initialPrependPending){if(scrollPositioning)return;initialPrependPending=false;}
    const locatingPending=Boolean(scrollPositioning&&activeThreadForInlineQuestions()?.pending_question&&follow);
    // 待回答首帧先让自动定位落位；若定位未成功，后续显影判定仍会贴底并解除护盾。
    if(!locatingPending)commitScrollBottomNow();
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
  // 非强制贴底合帧：同一帧内渲染与观察器重复请求只提交一次，无 rAF 沙箱保持同步兼容。
  function scheduleFollowScrollBottom() {
    if (!follow || typeof document === 'undefined') return;
    if (typeof requestAnimationFrame !== 'function') { commitScrollBottomNow(); return; }
    if (followScrollRaf) return;
    const epoch = navigation;
    followScrollRaf = requestAnimationFrame(() => {
      followScrollRaf = 0;
      if (follow && epoch === navigation) commitScrollBottomNow();
    });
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
      scheduleFollowScrollBottom();
    }
  }

  const subagentLabels = {codex:'Codex', claude:'Claude', agy:'Antigravity', droid:'Droid', kimi:'Kimi', glm:'GLM', workbuddy:'WB国内', workbuddy_intl:'WB国际', muse:'Muse', pi:'Pi', openclaw:'OpenClaw'};
  // 跨引擎完整摘要使用可读全名，紧凑页签仍沿用短标签。
  const subagentFullLabels = {workbuddy:'WorkBuddy', workbuddy_intl:'WorkBuddy 国际'};
  // 执行模式白名单与中文文案：managed_auto 为托管自动，常规读写放行，越界/高危弹卡审批。
  const modeLabels = {auto:'读写执行', plan:'只读规划', delegate:'主审子做', managed_auto:'托管自动'};
  const modeDescriptions = {
    auto:'当前主模型直接读写工作区并执行命令',
    plan:'仅分析与输出方案，所有写入操作与子代理均锁定只读',
    delegate:'主对话负责方案与只读审查，编码与验证委派给下方执行子代理',
    managed_auto:'常规读写放行，删改越界与高危命令弹卡审批'
  };
  const VALID_PERMISSION_MODES = Object.freeze(['auto','plan','delegate','managed_auto']);
  // 模式选项悬停说明：统一从 labels/descs 取值，避免与菜单渲染漂移。
  function applyModeButtonHints(root){
    if(!root || typeof root.querySelectorAll!=='function')return;
    root.querySelectorAll('.mode-segments [data-mode]').forEach(btn=>{
      const key=btn?.dataset?.mode;
      if(!key || !Object.hasOwn(modeDescriptions,key))return;
      const label=modeLabels[key]||key, desc=modeDescriptions[key]||'';
      btn.title=desc ? `${label} · ${desc}` : label;
      btn.setAttribute?.('aria-label',desc ? `${label}：${desc}` : label);
    });
  }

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
    let spec=subagentAccountSpec(engine,specAccount);
    // WorkBuddy 国际站账号优先使用站点模型目录，并过滤中国站专属模型，防止子代理跨站错配。
    const wbIntlModels=typeof workbuddyInternationalModelList==='function'
      ? workbuddyInternationalModelList(engine,specAccount,spec,spec.preset_models) : null;
    if((engine==='workbuddy'||engine==='workbuddy_intl') && wbIntlModels){
      const compatibleDefault=typeof workbuddyCompatibleDefaultModel==='function'
        ? workbuddyCompatibleDefaultModel(engine,specAccount,spec) : (spec.default_model || '');
      spec={...spec,preset_models:wbIntlModels,default_model:compatibleDefault || spec.default_model || ''};
    }
    // 自动态即使账号为空也从当前生效账号延续合法的模型/深度；显式换号时按目标目录重算。
    const keepChoice=autoMode || !requestedAccount || account===(storedAccount || activeAccount);
    let savedModel=keepChoice?stableDroidModel(engine,specAccount,saved?.model || (isDefault&&prefs.default_subagent_model) || ''):'';
    if((engine==='workbuddy'||engine==='workbuddy_intl') && specAccount && typeof workbuddyAccountSite==='function'
      && workbuddyAccountSite(engine,specAccount)==='International'
      && typeof isWorkbuddyChinaOnlyModel==='function' && isWorkbuddyChinaOnlyModel(savedModel)){
      savedModel=spec.default_model || spec.preset_models?.find(item=>!isWorkbuddyChinaOnlyModel(item.id))?.id || '';
    }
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
    // 兼容旧偏好：未锁定时若默认子代理仍保存了显式账号，继续透传给发送链路。
    const legacyAccount=id===prefs.default_subagent ? canonicalCliAccount(id, prefs.default_subagent_account || '') : '';
    const account=accountLocked ? lockInfo.account : (target?.account ? selection.account : (implicitAccount || legacyAccount));
    const options={subagent_escalate_effort:prefs.subagent_escalate_effort,
      // 该开关同时供执行链路读取，缺省视为开启。
      agy_native_orchestrator:prefs.agy_native_orchestrator!==false,
      default_subagent:id,default_subagent_model:model,default_subagent_effort:effort,default_subagent_account:account,
      default_subagent_account_locked:accountLocked || Boolean(target?.account),
      delegate_max_parallel:delegateMaxParallel(prefs.delegate_max_parallel),subagent_lock_wait_sec:subagentLockWait(prefs.subagent_lock_wait_sec),
      // 并行隔离写与冲突裁决：随发送选项整包透传，读取时归一化。
      subagent_isolation_mode:subagentIsolationMode(prefs.subagent_isolation_mode),
      subagent_conflict_policy:subagentConflictPolicy(prefs.subagent_conflict_policy),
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
    // 跨引擎完整摘要优先展示引擎全名，便于确认子代理归属引擎。
    const displayName=opts.fullName?(state.engines?.find?.(item=>item.id===id)?.name || subagentFullLabels[id] || agentName(id)):agentName(id);
    const rawName=account?accountName(id,account):'';
    // WorkBuddy 账号追加站点标识，便于主审与子代理确认当前槽位归属站点。
    const siteName=rawName && id==='workbuddy' && typeof workbuddyAccountSite==='function' && typeof workbuddySiteText==='function'
      ? workbuddySiteText(workbuddyAccountSite(id,account)) : '';
    const name=rawName && siteName ? `${rawName} · ${siteName}` : rawName;
    if(!name)return [displayName];
    return [displayName,opts.locked?'锁:'+name:name];
  }
  function displayedDepth(id,model,effort){return depthName(effort || (id==='agy' && model?.match(depthSuffix)?.[1]));}
  function runtimeInteger(value,fallback){
    if(typeof value==='string' && /^-?\d+$/.test(value.trim()))value=Number(value);
    return Number.isInteger(value)?value:fallback;
  }
  function delegateMaxParallel(value){
    const n=runtimeInteger(value,4);
    return n<=1?1:n===2?2:n<=4?4:n<=6?6:8;
  }
  function subagentLockWait(value){return Math.max(30,Math.min(300,runtimeInteger(value,180)));}
  // 旧版固定并发档位已改为按总路数与可用账号数自动耦合，保留函数返回 null 兼容旧调用方。
  function subagentAccountConcurrency(value){
    return null;
  }
  // 高门槛顾问位 5 小时自动关口上限：缺省 3 次，非整数或越界一律收敛回 1~10。
  function advisorGateLimit(value){return Math.max(1,Math.min(10,runtimeInteger(value,3)));}
  // 并行隔离写与冲突裁决归一化读取：显式传参用于初始化与远端同步，未传参时读取当前偏好。
  function subagentIsolationMode(value){
    const raw=arguments.length?value:state.uiPrefs?.subagent_isolation_mode;
    return String(raw??'').trim().toLowerCase()==='off'?'off':'auto_merge';
  }
  function subagentConflictPolicy(value){
    const raw=arguments.length?value:state.uiPrefs?.subagent_conflict_policy;
    const key=String(raw??'').trim().toLowerCase();
    return ['auto_last_intent','auto_compat_only','manual'].includes(key)?key:'auto_last_intent';
  }
  // 合并记录状态文案与色调：卡片轻徽标与详情裁决卡片共用同一套映射。
  function subagentMergeStatusLabel(status){
    const key=String(status||'').trim().toLowerCase();
    return ({clean_merged:'已隔离融合',arbiter_merged:'AI 已裁决',conflict_pending:'待决冲突',pending:'待决冲突',reverted:'已撤回',switched:'已切换'})[key]||'融合记录';
  }
  function subagentMergeStatusTone(status){
    const key=String(status||'').trim().toLowerCase();
    if(key==='clean_merged')return 'ok';
    if(key==='arbiter_merged')return 'accent';
    if(key==='conflict_pending'||key==='pending')return 'warn';
    return 'muted';
  }
  function syncModeChip() {
    const mode=state.permissionMode, chip=$('modeChipBtn');
    const {default_subagent:id,default_subagent_account:account,default_subagent_account_locked:accountLocked,
      default_subagent_model:model,default_subagent_effort:effort,
      subagent_step_timeout:stepTimeout,subagent_verify_rounds:verifyRounds,
      default_subagent_timeout:timeout,delegate_review_rounds:rounds,subagent_lock_wait_sec:lockWait,delegate_max_parallel:parallel}=subagentOptions();
    const depth=displayedDepth(id,model,effort);
    // 仅锁定时展示账号名（带「锁:」前缀），自动态保持引擎 · 模型 · 深度的清爽摘要。
    const parts=[...subagentDisplay(id,account,{locked:accountLocked,fullName:true}),model||'默认模型',depth||'默认'];
    const threadScope=typeof hasThreadSubagentOverride==='function'&&hasThreadSubagentOverride();
    chip?.classList.toggle('is-plan-mode',mode==='plan');chip?.classList.toggle('is-delegate-mode',mode==='delegate');
    chip?.classList.toggle('is-managed-auto-mode',mode==='managed_auto');
    if(chip && chip.style){
      // 托管自动胶囊用柔和中性色，沿用宿主变量随浅/深色切换；其他模式恢复原样式。
      if(mode==='managed_auto'){
        chip.style.color='var(--ink-2,#5b6472)';
        chip.style.backgroundColor='var(--surface-soft,#f3f5f9)';
      }else{
        chip.style.color='';
        chip.style.backgroundColor='';
      }
    }
    $('modelModeCombo')?.classList.toggle('is-plan-mode',mode==='plan');
    $('modelModeCombo')?.classList.toggle('is-delegate-mode',mode==='delegate');
    $('modelModeCombo')?.classList.toggle('is-managed-auto-mode',mode==='managed_auto');
    const nativeOrch=mode==='delegate'&&typeof agyNativeOrchestratorTarget==='function'?agyNativeOrchestratorTarget():null;
    // 命中原生直通时突出主模型；未命中时完整保留原有子代理摘要与作用域文案。
    const modeChipText=$('modeChipText');
    // 委派模式底栏只展示紧凑短标签（如「主审 · WB国际」），完整明细保留在 chip.title 与模型弹窗中。
    const shortSubagent=()=>{
      if(id==='workbuddy_intl')return 'WB国际';
      if(id==='workbuddy'){
        const site=typeof workbuddyAccountSite==='function'?workbuddyAccountSite(id,account):'';
        return site==='International'?'WB国际':site==='China'?'WB中国':'WB';
      }
      return agentName(id);
    };
    // 同引擎自动态用紧凑短标签；跨引擎或显式锁定账号时保留完整摘要，便于确认引擎、模型与锁定归属。
    const sameEngineSub=Boolean(id && state.selectedEngine && id===state.selectedEngine);
    if(modeChipText)modeChipText.textContent=mode==='delegate'
      ? (nativeOrch?'原生编排 · '+nativeOrch.short+(threadScope?' · 本会话':'')
        :(accountLocked || !sameEngineSub)?`${parts.join(' · ')}${threadScope?' · 本会话':''}`
        :'主审 · '+shortSubagent()+(threadScope?' · 本会话':''))
      : mode==='plan'?'只读规划':mode==='managed_auto'?'托管自动':'读写执行';
    // 局部单测环境可能未加载 engineGroup；主审未选引擎时不输出主审前缀。
    const activeAccount=eng=>(typeof engineGroup==='function' ? engineGroup(eng)?.active : '') || '';
    const reviewerAccount=state.selectedAccountMode==='fixed'?state.selectedAccount:activeAccount(state.selectedEngine);
    const reviewer=state.selectedEngine?[...subagentDisplay(state.selectedEngine,reviewerAccount),state.selectedModel||'默认模型'].join(' · '):'';
    const reviewerPrefix=reviewer?`主审 ${reviewer} · `:'';
    const labels=typeof modeLabels==='undefined'?{auto:'读写执行',plan:'只读规划',delegate:'主审子做',managed_auto:'托管自动'}:modeLabels;
    const descs=typeof modeDescriptions==='undefined'?{auto:'当前主模型直接读写工作区并执行命令',plan:'仅分析与输出方案，所有写入操作与子代理均锁定只读',managed_auto:'常规读写放行，删改越界与高危命令弹卡审批'}:modeDescriptions;
    if(chip)chip.title=mode==='delegate'
      ? `${reviewerPrefix}${labels[mode]} · ${parts.join(' · ')} · 单步 ${stepTimeout} 秒 · 上限 ${timeout} 秒 · 验收复审 ${verifyRounds} 轮 · 打回上限 ${rounds} 轮 · 等锁 ${lockWait} 秒 · ${parallel===1?'串行':'并行 '+parallel+' 路'}${nativeOrch?' · Antigravity 原生 '+nativeOrch.label+' · 同上下文热切':''}`
      : `${labels[mode]} · ${descs[mode]||''}`;
  }
  function setPermissionMode(mode,silent=false,syncGlobalMode=true){
    // 模式校验白名单：仅接受 auto / plan / delegate / managed_auto，未知值静默拒绝。
    if(typeof modeLabels==='undefined'||!VALID_PERMISSION_MODES.includes(mode)||!Object.hasOwn(modeLabels,mode))return;
    state.permissionMode=mode;rememberModelChoice(true,syncGlobalMode);syncControlsUI();renderStream();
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
      // 未指定锁定态时优先保留显式传入的账号，避免改深度/切模型时丢失账号引用。
      const effectiveAccount=keptAccount||String(account||'').trim()||implicitGatewaySubagentAccount(id,model,account);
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
  // 主模型页签由统一浮层控制器绘制；初始化绑定后挂接出口区，两个页签都落在同一弹窗内。
  let modelPopoverEgressHooked=false;
  function hookModelPopoverEgress(){
    if(modelPopoverEgressHooked)return;
    const base=renderUnifiedModelPopover;
    renderUnifiedModelPopover=function(tab,bodyHtml,footerHtml){
      base(tab,bodyHtml,footerHtml);
      const pop=$('modelPopover');
      // 仅主模型页签挂载出口固定栏；切到子代理页签时立即清理残留节点。
      if(tab==='main' && pop?.getAttribute('data-popover-tab')==='main')renderModelPopoverEgress();
      else pop?.querySelector('.mp-egress-section')?.remove();
    };
    modelPopoverEgressHooked=true;
  }
  // 统一读取主对话当前引擎的真实生效出口，避免高亮仍停留在失效的临时选择上。
  function resolveModelPopoverEgressInfo(){
    const engineId=state.selectedEngine || '';
    return typeof resolveEffectiveExitInfo==='function'
      ? resolveEffectiveExitInfo(engineId, state.selectedExit)
      : null;
  }
  // 模型/模式弹窗内的出口线路区：直接复用出口状态与切换逻辑，避免手机端再套一层线路弹窗。
  function syncModelPopoverEgress(){
    const pop=$('modelPopover'),section=pop?.querySelector('.mp-egress-section');
    if(!pop||!section)return;
    // 子代理页签绝不展示主对话出口区。
    if(pop.getAttribute('data-popover-tab')!=='main'){
      section.remove();
      return;
    }
    const effective=resolveModelPopoverEgressInfo();
    const currentExit=effective?.exit || state.exits?.find?.(item=>item.id===effective?.id) || null;
    const currentName=effective?.shortName || effective?.name || (typeof exitDisplayShortName==='function'&&currentExit?exitDisplayShortName(currentExit):'') || effective?.id || '待确认';
    const dot=section.querySelector('.mp-egress-current-dot'),label=section.querySelector('.mp-egress-current-name');
    if(dot){
      dot.classList.remove('is-ok','is-err');
      const dotClass=typeof exitProbeDotClass==='function'?exitProbeDotClass(currentExit):'live-dot';
      dotClass.split(/\s+/).filter(Boolean).forEach(name=>dot.classList.add(name));
    }
    if(label){
      label.textContent=currentName;
      label.parentElement?.setAttribute?.('title',effective?.reason||'');
    }
    const activeId=String(effective?.id || '');
    const locked=effective?.locked === true;
    section.querySelectorAll('[data-mp-egress-id]').forEach(button=>{
      const active=button.dataset.mpEgressId===activeId;
      const overridden=locked && !active;
      button.classList.toggle('is-active',active);
      button.classList.toggle('is-overridden',overridden);
      button.setAttribute('aria-pressed',String(active));
      if(overridden)button.setAttribute('data-exit-locked','1');
      else button.removeAttribute('data-exit-locked');
    });
    // 固定接管时展示原因与修改入口，并保持高亮停在真实生效线路上。
    let note=section.querySelector('.mp-egress-lock-note');
    if(locked){
      if(!note){
        note=document.createElement('div');
        note.className='mp-egress-lock-note';
        const list=section.querySelector('.mp-egress-list');
        if(list)section.insertBefore(note,list);
        else section.append(note);
      }
      note.textContent=effective?.lockHint || effective?.reason || '';
    }else if(note){
      note.remove();
    }
    if(typeof syncModelPopoverScroll==='function')syncModelPopoverScroll();
  }
  function renderModelPopoverEgress(){
    const pop=$('modelPopover');if(!pop)return;
    pop.querySelector('.mp-egress-section')?.remove();
    // 只在主模型页签渲染，子代理页签保留其自身的只读「子代理出口」信息。
    if(pop.getAttribute('data-popover-tab')!=='main')return;
    const effective=resolveModelPopoverEgressInfo();
    const currentExit=effective?.exit || state.exits?.find?.(item=>item.id===effective?.id) || null;
    const currentName=effective?.shortName || effective?.name || (typeof exitDisplayShortName==='function'&&currentExit?exitDisplayShortName(currentExit):'') || effective?.id || '待确认';
    const dotClass=typeof exitProbeDotClass==='function'?exitProbeDotClass(currentExit):'live-dot';
    const activeId=String(effective?.id || '');
    const locked=effective?.locked === true;
    const pills=state.exits.filter(exit=>exit&&exit.id).map(exit=>{
      const active=exit.id===activeId,overridden=locked&&!active,dot=typeof exitProbeDotClass==='function'?exitProbeDotClass(exit):'live-dot';
      const name=typeof exitDisplayShortName==='function'?exitDisplayShortName(exit):(exit.short_name||exit.name||exit.id);
      return `<button type="button" class="mp-egress-pill${active?' is-active':''}${overridden?' is-overridden':''}" data-mp-egress-id="${escapeHtml(exit.id)}"${overridden?' data-exit-locked="1"':''} aria-pressed="${active}" title="${escapeHtml(typeof exitDisplayName==='function'?exitDisplayName(exit):name)}"><i class="${dot}"></i><span>${escapeHtml(name)}</span></button>`;
    }).join('');
    const lockNote=locked
      ? `<div class="mp-egress-lock-note">${escapeHtml(effective?.lockHint || effective?.reason || '')}</div>`
      : '';
    const section=document.createElement('div');
    section.className='mp-egress-section';
    // 独立固定栏：直接挂在 #modelPopover 内 .model-mode-body 之后、footer 之前。
    section.style.flex='none';
    section.style.flexShrink='0';
    section.innerHTML=`<div class="mp-egress-head"><span>出口线路</span><small title="${escapeHtml(effective?.reason||'')}"><i class="mp-egress-current-dot ${dotClass}"></i><b class="mp-egress-current-name">${escapeHtml(currentName)}</b></small></div>${lockNote}<div class="mp-egress-list" role="group" aria-label="出口线路">${pills||`<button type="button" class="mp-egress-pill" data-mp-open-egress>选择出口线路</button>`}</div>`;
    const body=pop.querySelector('.model-mode-body');
    const footer=pop.querySelector('footer');
    if(body && body.parentElement===pop)body.insertAdjacentElement('afterend',section);
    else if(footer)pop.insertBefore(section,footer);
    else pop.append(section);
    if(typeof syncModelPopoverScroll==='function')syncModelPopoverScroll();
  }
  // 供其他模块与事件层以 typeof 安全探测调用。
  if(typeof globalThis!=='undefined')globalThis.syncModelPopoverEgress=syncModelPopoverEgress;
  if(typeof window!=='undefined')window.syncModelPopoverEgress=syncModelPopoverEgress;
  // 项目级隔离与融合策略：本地短缓存 + 展开按需拉取，避免重绘闪烁与重复请求。
  const WORKSPACE_MERGE_POLICY_TTL_MS = 15000;
  const workspaceMergePolicyCache = new Map();
  const workspaceMergePolicyInflight = new Map();
  const projectPolicyUi = {menuRef:null,open:false,workspaceDir:'',drafts:new Map(),dirty:new Set(),saving:false,resetting:false,error:''};
  const PROJECT_ECO_LABELS = Object.freeze({python:'Python',node:'Node',go:'Go',rust:'Rust','java-gradle':'Java'});
  const PROJECT_ISOLATION_OPTIONS = Object.freeze([['','跟随全局'],['auto_merge','隔离自动融合'],['off','排队等锁']]);
  const PROJECT_CONFLICT_OPTIONS = Object.freeze([['','跟随全局'],['auto_last_intent','新 AI 自动裁决'],['auto_compat_only','仅兼容合并'],['manual','遇冲突问我']]);
  const PROJECT_ISOLATE_MAIN_OPTIONS = Object.freeze([['','跟随全局'],['true','开启'],['false','关闭']]);
  function policyWorkspaceKey(dir){
    const raw=String(dir||'').trim();
    if(!raw)return '';
    return typeof normWsPath==='function'?normWsPath(raw):raw.replace(/\\/g,'/').replace(/\/+$/,'');
  }
  function currentProjectWorkspaceDir(){
    const dir=state.workspaceDir || state.activeThread?.workspace_dir || state.workspaces?.[0]?.path || '';
    return String(dir||'').trim();
  }
  function normalizeWorkspacePolicyResponse(res){
    if(!res||typeof res!=='object')return {};
    if(res.policy&&typeof res.policy==='object')return res.policy;
    if(res.data&&typeof res.data==='object'&&res.data.policy&&typeof res.data.policy==='object')return res.data.policy;
    if(res.saved&&typeof res.saved==='object')return res.saved;
    return res;
  }
  function projectPolicySourceInfo(policy){
    const source=String(policy?.source||'').trim();
    if(source==='project_file'||policy?.has_project_file)return {key:'project_file',label:'项目配置文件'};
    if(source==='db'||source==='explicit'||policy?.has_db_override)return {key:'db',label:'本项目覆盖'};
    return {key:'global',label:'继承全局'};
  }
  function projectWorkspaceDisplayName(dir,policy){
    const target=String(policy?.workspace_dir||dir||'').trim();
    if(!target)return '未选择工作区';
    if(typeof workspaceLabelForPath==='function')return workspaceLabelForPath(target);
    if(typeof basenamePath==='function')return basenamePath(target);
    return target;
  }
  function splitProjectPolicyList(raw){
    const seen=new Set(),result=[];
    for(const part of String(raw??'').split(/[\n,，]+/)){
      const text=part.trim();
      if(!text||seen.has(text))continue;
      seen.add(text);result.push(text);
    }
    return result;
  }
  function projectPolicyDraftFromPolicy(policy){
    const override=policy?.db_override&&typeof policy.db_override==='object'?policy.db_override
      :(policy?.override&&typeof policy.override==='object'?policy.override:null);
    const sourceKey=projectPolicySourceInfo(policy).key;
    const fieldPresent=key=>override?Object.prototype.hasOwnProperty.call(override,key):sourceKey!=='global';
    const pick=(key,allowed)=>{
      if(!fieldPresent(key))return '';
      const value=String(policy?.[key]??'').trim();
      return allowed.includes(value)?value:'';
    };
    let isolateMain='';
    if(fieldPresent('isolate_main_turns')){
      if(policy?.isolate_main_turns===true)isolateMain='true';
      else if(policy?.isolate_main_turns===false)isolateMain='false';
    }
    const listText=value=>Array.isArray(value)?value.map(item=>String(item??'').trim()).filter(Boolean).join('\n'):'';
    return {
      isolation_mode:pick('isolation_mode',['auto_merge','off']),
      conflict_policy:pick('conflict_policy',['auto_last_intent','auto_compat_only','manual']),
      isolate_main_turns:isolateMain,
      extra_skip_dirs:listText(policy?.extra_skip_dirs),
      extra_high_risk_patterns:listText(policy?.extra_high_risk_patterns),
      verify_cmds:listText(policy?.verify_cmds)
    };
  }
  function ensureProjectPolicyDraft(dir,policy=null){
    const key=policyWorkspaceKey(dir);
    if(!key)return {isolation_mode:'',conflict_policy:'',isolate_main_turns:'',extra_skip_dirs:'',extra_high_risk_patterns:'',verify_cmds:''};
    if(!projectPolicyUi.drafts.has(key)){
      const cached=policy||workspaceMergePolicyCache.get(key)?.policy||{};
      projectPolicyUi.drafts.set(key,projectPolicyDraftFromPolicy(cached));
    }
    return projectPolicyUi.drafts.get(key);
  }
  function invalidateWorkspaceMergePolicyCache(workspaceDir=''){
    if(workspaceDir){
      const key=policyWorkspaceKey(workspaceDir);
      workspaceMergePolicyCache.delete(key);
      projectPolicyUi.drafts.delete(key);
      projectPolicyUi.dirty.delete(key);
    }else{
      workspaceMergePolicyCache.clear();
      projectPolicyUi.drafts.clear();
      projectPolicyUi.dirty.clear();
    }
  }
  function renderProjectPolicySeg(attr,label,options,current,disabled){
    return `<div class="mode-project-seg" role="group" aria-label="${escapeHtml(label)}" data-mc-no-slider>${options.map(([value,text])=>`<button type="button" data-${attr}="${escapeHtml(String(value))}" aria-pressed="${String(value)===String(current)}"${disabled?' disabled':''}>${escapeHtml(text)}</button>`).join('')}</div>`;
  }
  function renderProjectPolicyPanelHtml(workspaceDir,policy){
    const dir=String(workspaceDir||'').trim();
    const draft=ensureProjectPolicyDraft(dir,policy);
    const source=projectPolicySourceInfo(policy);
    const workspaceName=projectWorkspaceDisplayName(dir,policy);
    const ecosystems=Array.isArray(policy?.ecosystems)?policy.ecosystems:[];
    const ecoHtml=ecosystems.length?ecosystems.map(name=>{
      const raw=String(name||'').trim().toLowerCase();
      if(!raw)return '';
      const label=PROJECT_ECO_LABELS[raw]||String(name).trim();
      return `<span class="mode-project-eco" data-eco="${escapeHtml(raw)}">${escapeHtml(label)}</span>`;
    }).join(''):'<span class="mode-project-eco is-empty">通用项目</span>';
    const busy=projectPolicyUi.saving||projectPolicyUi.resetting;
    const errorHtml=projectPolicyUi.error?`<div class="mode-project-error" role="status">${escapeHtml(projectPolicyUi.error)}</div>`:'';
    const hint=text=>`<span class="mode-project-hint">${escapeHtml(text)}</span>`;
    return `<details class="mode-project-policy" data-project-policy data-policy-workspace="${escapeHtml(dir)}"${projectPolicyUi.open?' open':''}>
      <summary class="mode-project-policy-head">
        <span class="mode-project-policy-title">当前项目专属规则</span>
        <span class="mode-project-ws" title="${escapeHtml(dir)}">${escapeHtml(workspaceName)}</span>
        <span class="mode-project-source" data-policy-source="${escapeHtml(source.key)}">${escapeHtml(source.label)}</span>
        <span class="mode-project-ecos" data-project-ecos>${ecoHtml}</span>
        <span class="mode-project-caret" aria-hidden="true">›</span>
      </summary>
      <div class="mode-project-policy-body" data-project-body>
        <div class="mode-project-row">
          <div class="mode-project-row-head"><strong>本项目并行策略</strong>${hint('未单独覆盖时沿用全局设置')}</div>
          ${renderProjectPolicySeg('project-isolation-mode','本项目并行策略',PROJECT_ISOLATION_OPTIONS,draft.isolation_mode,busy)}
        </div>
        <div class="mode-project-row">
          <div class="mode-project-row-head"><strong>本项目冲突裁决</strong>${hint('仅在隔离自动融合下生效')}</div>
          ${renderProjectPolicySeg('project-conflict-policy','本项目冲突裁决',PROJECT_CONFLICT_OPTIONS,draft.conflict_policy,busy)}
        </div>
        <div class="mode-project-row">
          <div class="mode-project-row-head"><strong>并发主对话自动隔离开关</strong>${hint('同目录并发时自动进入隔离副本')}</div>
          ${renderProjectPolicySeg('project-isolate-main','并发主对话自动隔离开关',PROJECT_ISOLATE_MAIN_OPTIONS,draft.isolate_main_turns,busy)}
        </div>
        <label class="mode-project-field"><span>额外跳过目录</span><textarea class="clean-input mode-project-input" rows="2" data-project-field="extra_skip_dirs" placeholder="逗号或换行分隔，例如 tmp, cache" spellcheck="false"${busy?' disabled':''}>${escapeHtml(draft.extra_skip_dirs)}</textarea></label>
        <label class="mode-project-field"><span>自定义高风险路径</span><textarea class="clean-input mode-project-input" rows="2" data-project-field="extra_high_risk_patterns" placeholder="逗号或换行分隔，例如 billing/*, db/migrations/*" spellcheck="false"${busy?' disabled':''}>${escapeHtml(draft.extra_high_risk_patterns)}</textarea></label>
        <label class="mode-project-field"><span>默认合后验测命令</span><textarea class="clean-input mode-project-input" rows="2" data-project-field="verify_cmds" placeholder="逗号或换行分隔，例如 pytest -q" spellcheck="false"${busy?' disabled':''}>${escapeHtml(draft.verify_cmds)}</textarea></label>
        <div class="mode-project-actions">
          <button type="button" class="solid-btn" data-project-save${busy?' disabled':''}>${projectPolicyUi.saving?'保存中…':'保存本项目规则'}</button>
          <button type="button" class="soft-btn" data-project-reset${busy?' disabled':''}>${projectPolicyUi.resetting?'恢复中…':'恢复继承全局'}</button>
        </div>
        ${errorHtml}
      </div>
    </details>`;
  }
  function forceRenderProjectPolicyPanel(){
    if(!modeMenu||modeMenu.tab!=='subagent')return;
    modeMenu.markup=null;
    if(typeof renderModePopover==='function')renderModePopover();
  }
  async function loadWorkspaceProjectPolicy(workspaceDir=currentProjectWorkspaceDir(),opts={}){
    const dir=String(workspaceDir||'').trim();
    if(!dir)return null;
    const key=policyWorkspaceKey(dir);
    const cached=workspaceMergePolicyCache.get(key);
    if(!opts.force&&cached&&Date.now()-cached.ts<WORKSPACE_MERGE_POLICY_TTL_MS){
      ensureProjectPolicyDraft(dir,cached.policy);
      return cached.policy;
    }
    if(workspaceMergePolicyInflight.has(key))return workspaceMergePolicyInflight.get(key);
    projectPolicyUi.error='';
    const request=(async()=>{
      try{
        const res=await apiFetch('/api/workspaces/merge-policy?workspace_dir='+encodeURIComponent(dir),{silent:true});
        const policy=normalizeWorkspacePolicyResponse(res)||{};
        workspaceMergePolicyCache.set(key,{policy,ts:Date.now()});
        // 服务端策略首次返回时刷新未编辑草稿，已有用户改动则保留避免覆盖输入。
        if(!projectPolicyUi.dirty.has(key))projectPolicyUi.drafts.set(key,projectPolicyDraftFromPolicy(policy));
        forceRenderProjectPolicyPanel();
        return policy;
      }catch(error){
        projectPolicyUi.error=error?.message||'项目规则读取失败';
        if(typeof showToast==='function')showToast(projectPolicyUi.error);
        forceRenderProjectPolicyPanel();
        return null;
      }finally{
        workspaceMergePolicyInflight.delete(key);
      }
    })();
    workspaceMergePolicyInflight.set(key,request);
    return request;
  }
  async function saveWorkspaceProjectPolicy(){
    if(projectPolicyUi.saving||projectPolicyUi.resetting)return null;
    const dir=currentProjectWorkspaceDir();
    const key=policyWorkspaceKey(dir);
    if(!dir){
      if(typeof showToast==='function')showToast('请先选择当前工作区');
      return null;
    }
    const draft=ensureProjectPolicyDraft(dir);
    const patch={
      isolation_mode:draft.isolation_mode||null,
      conflict_policy:draft.conflict_policy||null,
      isolate_main_turns:draft.isolate_main_turns===''?null:draft.isolate_main_turns==='true',
      extra_skip_dirs:splitProjectPolicyList(draft.extra_skip_dirs),
      extra_high_risk_patterns:splitProjectPolicyList(draft.extra_high_risk_patterns),
      verify_cmds:splitProjectPolicyList(draft.verify_cmds)
    };
    const prev=workspaceMergePolicyCache.get(key)?.policy||{};
    projectPolicyUi.saving=true;projectPolicyUi.error='';
    forceRenderProjectPolicyPanel();
    try{
      const res=await apiFetch('/api/workspaces/merge-policy?workspace_dir='+encodeURIComponent(dir),{
        method:'PUT',
        body:JSON.stringify({workspace_dir:dir,...patch})
      });
      const saved=normalizeWorkspacePolicyResponse(res)||{};
      const nextPolicy={...prev,...saved,workspace_dir:saved.workspace_dir||prev.workspace_dir||dir,source:saved.source||'db',has_db_override:true};
      if(!Array.isArray(nextPolicy.ecosystems))nextPolicy.ecosystems=Array.isArray(prev.ecosystems)?prev.ecosystems:[];
      if(patch.isolation_mode&&!nextPolicy.isolation_mode)nextPolicy.isolation_mode=patch.isolation_mode;
      if(patch.conflict_policy&&!nextPolicy.conflict_policy)nextPolicy.conflict_policy=patch.conflict_policy;
      if(typeof patch.isolate_main_turns==='boolean'&&typeof nextPolicy.isolate_main_turns!=='boolean')nextPolicy.isolate_main_turns=patch.isolate_main_turns;
      if(!Array.isArray(nextPolicy.extra_skip_dirs))nextPolicy.extra_skip_dirs=patch.extra_skip_dirs;
      if(!Array.isArray(nextPolicy.extra_high_risk_patterns))nextPolicy.extra_high_risk_patterns=patch.extra_high_risk_patterns;
      if(!Array.isArray(nextPolicy.verify_cmds))nextPolicy.verify_cmds=patch.verify_cmds;
      workspaceMergePolicyCache.set(key,{policy:nextPolicy,ts:Date.now()});
      projectPolicyUi.drafts.delete(key);
      projectPolicyUi.dirty.delete(key);
      projectPolicyUi.saving=false;
      if(typeof showToast==='function')showToast('已保存本项目专属规则');
      forceRenderProjectPolicyPanel();
      return nextPolicy;
    }catch(error){
      projectPolicyUi.saving=false;
      projectPolicyUi.error=error?.message||'保存失败，请重试';
      if(typeof showToast==='function')showToast(projectPolicyUi.error);
      forceRenderProjectPolicyPanel();
      return null;
    }
  }
  async function resetWorkspaceProjectPolicy(){
    if(projectPolicyUi.saving||projectPolicyUi.resetting)return null;
    const dir=currentProjectWorkspaceDir();
    const key=policyWorkspaceKey(dir);
    if(!dir){
      if(typeof showToast==='function')showToast('请先选择当前工作区');
      return null;
    }
    const prev=workspaceMergePolicyCache.get(key)?.policy||{};
    projectPolicyUi.resetting=true;projectPolicyUi.error='';
    forceRenderProjectPolicyPanel();
    try{
      const res=await apiFetch('/api/workspaces/merge-policy?workspace_dir='+encodeURIComponent(dir),{method:'DELETE'});
      const restored=normalizeWorkspacePolicyResponse(res)||{};
      workspaceMergePolicyCache.delete(key);
      projectPolicyUi.drafts.delete(key);
      projectPolicyUi.dirty.delete(key);
      if(restored&&Object.keys(restored).length){
        const nextPolicy={...prev,...restored,workspace_dir:restored.workspace_dir||prev.workspace_dir||dir};
        workspaceMergePolicyCache.set(key,{policy:nextPolicy,ts:Date.now()});
        projectPolicyUi.resetting=false;
        if(typeof showToast==='function')showToast('已恢复继承全局规则');
        forceRenderProjectPolicyPanel();
        return nextPolicy;
      }
      projectPolicyUi.resetting=false;
      if(typeof showToast==='function')showToast('已恢复继承全局规则');
      forceRenderProjectPolicyPanel();
      return await loadWorkspaceProjectPolicy(dir,{force:true});
    }catch(error){
      projectPolicyUi.resetting=false;
      projectPolicyUi.error=error?.message||'恢复失败，请重试';
      if(typeof showToast==='function')showToast(projectPolicyUi.error);
      forceRenderProjectPolicyPanel();
      return null;
    }
  }
  async function refreshWorkspaceProjectPolicyPanel(opts={}){
    const dir=currentProjectWorkspaceDir();
    if(!dir)return null;
    const policy=await loadWorkspaceProjectPolicy(dir,{force:opts.force!==false});
    forceRenderProjectPolicyPanel();
    return policy;
  }
  function renderModePopover(){
    // 非主审子做模式（auto / plan / managed_auto）不展示子代理页签，统一收敛回主模型视图。
    if(state.permissionMode!=='delegate'){
      if(modelMenu)openModelSheet(modelMenu.engId,false,'main',modelMenu.openedBy);
      applyModeButtonHints($('modelPopover'));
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
    let {default_subagent:id,default_subagent_model:model,default_subagent_effort:effort,
      default_subagent_timeout:timeout,delegate_review_rounds:rounds,subagent_lock_wait_sec:lockWait,delegate_max_parallel:parallel}=editing;
    // 账号选择器展开态在浮层会话内保留；子代理页签默认直接外露，仅用户显式收起时折叠。
    modeMenu.accountPickerOpen=modeMenu.accountPickerOpen!==false;
    // 按编辑作用域读取锁定信息：全局页签忽略本会话覆盖，本会话页签读生效锁定。
    const lockInfo=typeof lockedSubagentAccount==='function'
      ? lockedSubagentAccount(id,{ignoreThreadOverride:scope==='global'})
      : {account:editing.default_subagent_account||'',source:editing.default_subagent_account_locked?'subagent':''};
    // 账号选择与模型目录统一按「锁定账号优先，其次子代理有效网关账号，最后引擎当前活跃账号」解析。
    const effectiveAccount=lockInfo.account || editing.default_subagent_account || (typeof engineGroup==='function' ? engineGroup(id).active : '') || '';
    // 上方摘要始终展示实际生效的子代理配置；锁定时带「锁:」前缀，自动态只显示引擎与模型。
    const effectiveLevel=displayedDepth(effective.default_subagent,effective.default_subagent_model,effective.default_subagent_effort);
    const subagentSummary=[...subagentDisplay(effective.default_subagent,effective.default_subagent_account,{locked:effective.default_subagent_account_locked}),effective.default_subagent_model||'默认模型',effectiveLevel||'默认'].join(' · ');
    const baseSpec=subagentAccountSpec(id,effectiveAccount);
    const wbIntlModels=typeof workbuddyInternationalModelList==='function'
      ? workbuddyInternationalModelList(id,effectiveAccount,baseSpec,baseSpec.preset_models) : null;
    const compatibleDefault=wbIntlModels && typeof workbuddyCompatibleDefaultModel==='function'
      ? workbuddyCompatibleDefaultModel(id,effectiveAccount,baseSpec) : '';
    const spec=wbIntlModels
      ? {...baseSpec,preset_models:wbIntlModels,default_model:compatibleDefault || baseSpec.default_model || ''}
      : baseSpec;
    const models=[...(spec.preset_models||[])];
    // 仅国际站子代理账号才回退中国站专属模型；中国站账号保持原有已选国内模型。
    if((id==='workbuddy'||id==='workbuddy_intl') && Boolean(wbIntlModels) && typeof isWorkbuddyChinaOnlyModel==='function' && isWorkbuddyChinaOnlyModel(model)){
      model=spec.default_model || models.find(item=>!isWorkbuddyChinaOnlyModel(item.id))?.id || '';
    }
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
    const selected=rows.find(item=>item.id===id)||spec;
    const subagentExitInfo=typeof resolveEffectiveExitInfo==='function'
      ? resolveEffectiveExitInfo(id,'auto',effectiveAccount)
      : null;
    const subagentExitName=subagentExitInfo?.name || (() => {
      const exit=state.exits.find(item=>item.id===(selected.default_exit||spec.default_exit));
      return exit ? (typeof exitDisplayName==='function'?exitDisplayName(exit):exit.name) : (selected.default_exit||spec.default_exit||'待确认');
    })();
    // 将当前所选子代理模型传给账号渲染器，按模型精准区分整号 429 与仅其他模型受限。
    const accounts=renderCliAccountChoices(id,effectiveAccount,'subagent-account',{expanded:Boolean(modeMenu.accountPickerOpen),lockedAccount:lockInfo.account,lockSource:lockInfo.source,model:model||spec.default_model||''});
    // title 为可选说明文案：eco-box 新开关用它承载配额联动/顾问位语义，不新增样式类。
    const btn=(key,value,text,on,title)=>`<button type="button" data-${key}="${escapeHtml(String(value))}" aria-pressed="${!!on}"${title?` title="${escapeHtml(title)}"`:''}>${text}</button>`;
    const summary=(label,value)=>`<div><span>${label}</span><b title="${escapeHtml(value)}">${escapeHtml(value)}</b></div>`;
    // WorkBuddy 的 tag 本身就是倍率文案，与提取出的 rate 重复时只保留一条倍率。
    const modelBadges=item=>{
      const tag=String(item.tag||'').trim(),rate=String(item.rate||'').trim();
      const rateTag=Boolean(rate) && (tag===rate || /^(目录|参考)倍率 \S+×$/.test(tag)
        || /^(?:0(?:\.0+)?×\s*限免|免费\s*0×)$/i.test(tag) || /^\d+(?:\.\d+)?×$/.test(tag));
      const rateClass=rate?(rate.startsWith('免费')?' is-free':rate.startsWith('付费')?' is-paid':''):'';
      return `${!rateTag&&tag?`<small>${escapeHtml(tag)}</small> `:''}${rate?`<small class="mono${rateClass}">${escapeHtml(rate)}</small>`:''}`.trim();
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
    const advisorHarnessOptions=[['','随推荐'],['claude','Claude'],['agy','Antigravity'],['codex','Codex'],['droid','Droid'],['pi','Pi'],['custom','自定义']];
    // 顾问引擎胶囊组沿用 mode-efforts 单选样式（测试契约钉死该模板前缀）；外层在渲染时包 mode-advisor-box 分层收纳胶囊组与 5h 关口上限。
    const advisorRow=advisorEnabled?`<div class="mode-efforts">${advisorHarnessOptions.map(([value,text])=>btn('advisor-harness',value,text,advisorHarness===value)).join('')}</div>`:'';
    // 并行隔离写与冲突裁决：分段切换项读取当前归一化偏好。
    const isolationMode=subagentIsolationMode(prefs.subagent_isolation_mode);
    const conflictPolicy=subagentConflictPolicy(prefs.subagent_conflict_policy);
    const isolationOn=isolationMode!=='off';
    const customized=SUBAGENT_RUNTIME_KEYS.some(key=>Number.isInteger(prefs[key]))||prefs.subagent_escalate_effort===false
      // 新偏好偏离出厂默认同样点亮「恢复默认」。
      ||prefs.advisor_enabled===true||Boolean(prefs.advisor_harness)
      ||(Number.isInteger(prefs.advisor_gate_limit)&&prefs.advisor_gate_limit!==3);
    modeMenu.renderedMode=mode;modeMenu.groups=groups;modeMenu.group=group;modeMenu.tab='subagent';
    const footerHtml=hiddenCount
      ? `<footer><span>已隐藏 ${hiddenCount} 个未登录项</span><button type="button" data-all>临时展开</button><button type="button" data-settings="auth">去授权</button></footer>`
      : `<footer><button type="button" class="is-full" data-settings="auth">管理模型与账号 →</button></footer>`;
    const headerState=JSON.stringify([mode,state.selectedEngine,state.selectedModel,state.selectedEffort,subagentSummary,threadScoped,nativeOrch?.label||'',modelMenu?.openedBy||'']);
    // 项目专属规则面板状态：换弹层实例或切换工作区时收起折叠块，避免沿用上一个项目的展开态。
    if(projectPolicyUi.menuRef!==modeMenu){projectPolicyUi.menuRef=modeMenu;projectPolicyUi.open=false;projectPolicyUi.error='';}
    const projectWorkspaceDir=currentProjectWorkspaceDir();
    if(projectPolicyUi.workspaceDir!==projectWorkspaceDir){projectPolicyUi.workspaceDir=projectWorkspaceDir;projectPolicyUi.open=false;projectPolicyUi.error='';}
    const projectPolicyKey=policyWorkspaceKey(projectWorkspaceDir);
    const projectPolicy=workspaceMergePolicyCache.get(projectPolicyKey)?.policy||null;
    const projectPolicyHtml=renderProjectPolicyPanelHtml(projectWorkspaceDir,projectPolicy);
    const markup=`<div class="mode-subagent-content">
      <div class="mode-scope-row"><span class="mode-scope-lbl">生效范围</span><div class="mode-scope-bar" data-mc-slider-key="subagent-scope" role="group" aria-label="子代理作用域">${btn('subagent-scope','global','全局默认',scope==='global')}${btn('subagent-scope','thread','仅本会话',scope==='thread')}</div>${threadScoped?'<button type="button" class="mode-scope-reset" data-clear-thread-subagent>恢复默认</button>':''}</div><div class="model-tabs" data-mc-slider-key="subagent-harness-tabs">${visible.map(item=>btn('harness',item.id,`<i class="live-dot ${ready(item)?'is-ok':'is-warn'}"></i>${escapeHtml(agentName(item.id))}`,item.id===id)).join('')}</div>
      ${accounts}
      <div class="mode-merge-policy" data-merge-policy>
        <div class="mode-merge-row" data-merge-row="isolation">
          <div class="mode-merge-row-head"><strong>并行写策略</strong><span class="mode-merge-row-hint">${isolationOn?'隔离执行 · 无冲突自动融合':'串行排队等写锁'}</span></div>
          <div class="mode-seg-group" role="group" aria-label="并行写策略" data-mc-no-slider>${[['auto_merge','隔离自动融合','子代理在隔离工作区并行写，无冲突自动融合回主工作区'],['off','排队等锁','沿用串行等锁，不启用隔离融合']].map(([value,label,title])=>btn('isolation-mode',value,label,isolationMode===value,title)).join('')}</div>
        </div>
        <div class="mode-merge-row${isolationOn?'':' is-dimmed'}" data-merge-row="conflict">
          <div class="mode-merge-row-head"><strong>冲突裁决</strong><span class="mode-merge-row-hint">${isolationOn?'冲突时按策略自动处理':'隔离关闭时不生效'}</span></div>
          <div class="mode-seg-group" role="group" aria-label="冲突裁决" data-mc-no-slider>${[['auto_last_intent','新 AI 自动裁决','由新 AI 按后发指令优先自动裁决冲突'],['auto_compat_only','仅兼容合并','仅自动保留可共存改动，其余升级人工'],['manual','遇冲突问我','冲突时暂停并交由你决定']].map(([value,label,title])=>btn('conflict-policy',value,label,conflictPolicy===value,title)).join('')}</div>
        </div>
      </div>
      ${projectPolicyHtml}
      ${!ready(selected) && !gatewayAccountBinding(id,effectiveAccount)?'<p>尚未授权或配置密钥 <button type="button" data-settings="auth">去授权</button></p>':''}
      <div class="model-depth-bar mode-depth-bar" role="group" aria-label="思考深度"><span class="model-depth-lbl">思考</span>${group?.options.some(opt=>opt.level)?`<div class="mode-efforts" data-mc-slider-key="subagent-depth">${group.options.map((opt,index)=>btn('level',index,depthName(opt.level)||'默认',group.grouped?opt.id===model:opt.level===effort)).join('')}</div>`:'<small class="mode-depth-fixed">该模型固定深度</small>'}</div>
      ${groups.length>8?'<input class="clean-input" data-filter aria-label="搜索子代理模型" placeholder="搜索模型">':''}<div class="mode-models">${groups.map((item,index)=>{const badges=modelBadges(item),title=String(item.tag||item.id||'');return `<button type="button" data-model="${index}" aria-pressed="${item===group}"${title?` title="${escapeHtml(title)}"`:''}><span>${escapeHtml(item.label)}${badges?' '+badges:''}</span><b>${item===group?'✓':''}</b></button>`;}).join('')}</div>
      <details class="mode-manual"><summary>手动输入模型 ID</summary><form><input class="clean-input" name="model" maxlength="160" required placeholder="输入模型 ID" aria-label="模型 ID"><button type="submit">使用</button></form></details>
      <div class="mode-runtime-grid"><div class="mode-runtime is-wide"><strong>单步超时</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-step-timeout">${[60,120,180,300,600].map(sec=>btn('step-timeout',sec,sec/60+'m',stepTimeout===sec)).join('')}</div></div>
      <div class="mode-runtime is-wide"><strong>整单上限</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-timeout">${[300,600,900,1200,1500,1800].map(sec=>btn('timeout',sec,sec/60+'m',timeout===sec)).join('')}</div></div>
      <div class="mode-runtime"><strong>验收复审</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-verify-rounds">${[[0,'关'],[1,'1 轮'],[2,'2 轮'],[3,'3 轮']].map(([n,label])=>btn('verify-rounds',n,label,verifyRounds===n)).join('')}</div></div>
      <div class="mode-runtime"><strong>小单直做</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-direct-files">${[[0,'关'],[1,'1 文件'],[2,'2 文件'],[3,'3 文件']].map(([n,label])=>btn('direct-files',n,label,directFiles===n)).join('')}</div></div>
      <div class="mode-runtime"><strong>主审打回</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-review-rounds">${[1,2,3].map(n=>btn('review-rounds',n,n+' 轮',rounds===n)).join('')}</div></div>
      <div class="mode-runtime"><strong>等锁超时</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-lock-wait">${[60,120,180,300].map(sec=>btn('lock-wait',sec,sec/60+'m',lockWait===sec)).join('')}</div></div>
      <div class="mode-runtime is-wide"><strong>并行拆分</strong><div class="mode-timeout-group" data-mc-slider-key="subagent-delegate-parallel">${[[1,'串行'],[2,'2 路'],[4,'4 路'],[6,'6 路'],[8,'8 路']].map(([n,label])=>btn('delegate-parallel',n,label,parallel===n)).join('')}</div></div></div>
      <details class="mode-manual mode-eco-box"${ecoOpen?' open':''}><summary>验收与升档</summary>
        <div class="mode-toggle-group" data-mc-no-slider role="group" aria-label="验收与升档开关">${toggle('subagent_escalate_effort','打回自动升档')}${toggle('agy_native_orchestrator','Antigravity 原生编排')}${toggle('advisor_enabled','高门槛顾问位','仅视觉定调/架构分叉/2轮打回仲裁，<=3KB纯文本',false)}</div>
        ${advisorRow?`<div class="mode-advisor-box"><div class="mode-advisor-head"><span>顾问引擎</span>${advisorRow}</div><div class="mode-advisor-gate"><label class="mode-runtime-input"><span>5h 关口上限</span><input class="clean-input" type="number" inputmode="numeric" min="1" max="10" step="1" data-advisor-gate-input value="${advisorGate}" aria-label="顾问5小时关口上限"><small>次</small></label></div></div>`:''}
        <div class="mode-runtime-inputs">${runtimeInput('subagent_step_timeout','单步超时','秒')}${runtimeInput('default_subagent_timeout','整单上限','秒')}</div>
        <p>有输出或工具完成即重置单步计时，仅当某步或运行中工具静默超过单步超时、或总耗时达到整单上限时终止。附带验收条件时，交卷后自动执行客观命令与同侧只读盲审，未通过则在子代理侧原地整改并按需升档。Antigravity 同账号 Neon/Carbon + Hydrogen 自动直通原生 Orchestrator。</p>
        <button type="button" class="mode-runtime-reset" data-runtime-reset${customized?'':' disabled'}>恢复默认</button></details>
      <dl class="mode-meta"><div class="mode-meta-row"><dt>子代理出口</dt><dd title="${escapeHtml(subagentExitInfo?.reason || '')}">${escapeHtml(subagentExitName || '待确认')}</dd></div><div class="mode-meta-row"><dt>安全边界</dt><dd>最多嵌套 2 层 · 强制客观审查 · 规划锁继承</dd></div></dl></div>`;
    if(modeMenu.markup===markup&&modeMenu.headerState===headerState&&pop.dataset.popoverTab==='subagent'){
      // 子代理页签重绘命中缓存时同样确保不残留主对话出口固定栏。
      pop.querySelector('.mp-egress-section')?.remove();
      return;
    }
    modeMenu.markup=markup;modeMenu.headerState=headerState;
    renderUnifiedModelPopover('subagent',markup,footerHtml);
    // 子代理页签只展示自身只读「子代理出口」，绝不挂载主对话出口区。
    pop.querySelector('.mp-egress-section')?.remove();
    // 折叠块处于展开态但缓存缺失时补拉一次，避免重绘后停留在未加载状态。
    if(projectPolicyUi.open && projectWorkspaceDir && !workspaceMergePolicyCache.has(projectPolicyKey) && !workspaceMergePolicyInflight.has(projectPolicyKey)){
      void loadWorkspaceProjectPolicy(projectWorkspaceDir,{force:true});
    }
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
    hookModelPopoverEgress();
    // 模式选择器每轮重绘后补齐悬停说明，managed_auto 与既有模式共用同一套提示。
    if(typeof renderUnifiedModelPopover==='function' && !bindModePopover.hintsHooked){
      const baseRender=renderUnifiedModelPopover;
      renderUnifiedModelPopover=function(tab,bodyHtml,footerHtml){
        baseRender(tab,bodyHtml,footerHtml);
        const pop=$('modelPopover');
        applyModeButtonHints(pop);
        const activeMode=pop?.querySelector?.('[data-mode][aria-pressed="true"]');
        if(activeMode && state.permissionMode==='managed_auto'){
          const desc=modeDescriptions.managed_auto;
          activeMode.title=`${modeLabels.managed_auto} · ${desc}`;
          activeMode.setAttribute('aria-label',`${modeLabels.managed_auto}：${desc}`);
        }
      };
      bindModePopover.hintsHooked=true;
    }
    const pop=$('modelPopover'),chip=$('modeChipBtn');chip?.addEventListener('click',toggleModePopover);
    function setRuntimePref(patch,attribute){
      saveUiPrefs(patch);syncModeChip();renderModePopover();
      pop.querySelector(`[data-${attribute}][aria-pressed="true"]`)?.focus({preventScroll:true});
    }
    // 捕获阶段先处理出口胶囊，避免主模型页签的通用委托随后收起浮层。
    pop.addEventListener('click',event=>{
      const button=event.target.closest('button');if(!button)return;
      if(button.dataset.mpEgressId!==undefined){
        event.preventDefault();event.stopPropagation();
        const effective=resolveModelPopoverEgressInfo();
        // 已被固定出口接管时严禁假装切换生效或弹“已切换”，只提示接管原因与修改入口。
        if(effective?.locked===true){
          showToast(effective.lockHint || effective.reason || '当前出口已被固定接管');
          syncModelPopoverEgress();
          return;
        }
        state.selectedExit=button.dataset.mpEgressId;
        rememberModelChoice();syncControlsUI();syncModelPopoverEgress();
        showToast('已切换当前对话出口');
      }else if(button.hasAttribute('data-mp-open-egress')){
        event.preventDefault();event.stopPropagation();openExitSheet(false);
      }
    },true);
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
      // 「恢复自动」与显式点「自动（推荐）」等价：清除子代理锁并回到自动选号，仍保持账号胶囊外露。
      else if(data.accountUnlock==='subagent-account' || data.subagentAccount==='__auto__'){
        const choice=subagentSelection(id,'__auto__');
        modeMenu.accountPickerOpen=!modeMenu.openedFromModel;
        commitSubagent(id,choice.model,choice.effort,'',{locked:false});
        showToast('子代理已恢复自动选号');
      }
      // 点击具体账号：锁定该账号，并在全局作用域按需同步该引擎的全局默认账号；保持外露便于继续切换。
      else if(data.subagentAccount){
        const choice=subagentSelection(id,data.subagentAccount);
        modeMenu.accountPickerOpen=!modeMenu.openedFromModel;
        commitSubagent(id,choice.model,choice.effort,choice.account,{locked:true,syncGlobalAccount:true});
        showToast('子代理已锁定账号「'+accountName(id,choice.account)+'」');
      }
      else if(data.harness || data.subagentScope){
        // 切换引擎或作用域时保持账号选择器展开，直接展示新目标下的可选账号胶囊；模型入口打开时沿用收起态。
        if(!modeMenu.openedFromModel)modeMenu.accountPickerOpen=true;
        if(data.harness){
          const engine=data.harness,choice=subagentSelection(engine);
          // 不传 locked：保持新引擎当前的锁定/自动状态。
          commitSubagent(engine,choice.model,choice.effort,choice.account);
          pop.querySelector('[data-harness][aria-pressed="true"]')?.focus({preventScroll:true});
        }else{
          modeMenu.scope=data.subagentScope==='thread'?'thread':'global';renderModePopover();
        }
      }
      else if(data.clearThreadSubagent!==undefined){if(!modeMenu.openedFromModel)modeMenu.accountPickerOpen=true;clearThreadSubagentOverride();modeMenu.scope='global';syncModeChip();renderModePopover();showToast('已恢复全局默认子代理');}
      else if(data.mode){
        const prevMode=state.permissionMode,nextMode=data.mode;
        if(!VALID_PERMISSION_MODES.includes(nextMode))return;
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
      }else if(data.projectIsolationMode!==undefined){
        // 项目专属并行策略：只改本地草稿，点击「保存本项目规则」后统一落库。
        const dir=currentProjectWorkspaceDir(),draft=ensureProjectPolicyDraft(dir);
        draft.isolation_mode=String(data.projectIsolationMode||'');
        projectPolicyUi.dirty.add(policyWorkspaceKey(dir));
        button.closest('.mode-project-seg')?.querySelectorAll('[data-project-isolation-mode]').forEach(item=>item.setAttribute('aria-pressed',String(String(item.dataset.projectIsolationMode||'')===draft.isolation_mode)));
      }else if(data.projectConflictPolicy!==undefined){
        const dir=currentProjectWorkspaceDir(),draft=ensureProjectPolicyDraft(dir);
        draft.conflict_policy=String(data.projectConflictPolicy||'');
        projectPolicyUi.dirty.add(policyWorkspaceKey(dir));
        button.closest('.mode-project-seg')?.querySelectorAll('[data-project-conflict-policy]').forEach(item=>item.setAttribute('aria-pressed',String(String(item.dataset.projectConflictPolicy||'')===draft.conflict_policy)));
      }else if(data.projectIsolateMain!==undefined){
        const dir=currentProjectWorkspaceDir(),draft=ensureProjectPolicyDraft(dir);
        draft.isolate_main_turns=String(data.projectIsolateMain||'');
        projectPolicyUi.dirty.add(policyWorkspaceKey(dir));
        button.closest('.mode-project-seg')?.querySelectorAll('[data-project-isolate-main]').forEach(item=>item.setAttribute('aria-pressed',String(String(item.dataset.projectIsolateMain||'')===draft.isolate_main_turns)));
      }else if(data.projectSave!==undefined){
        event.preventDefault();
        void saveWorkspaceProjectPolicy();
      }else if(data.projectReset!==undefined){
        event.preventDefault();
        void resetWorkspaceProjectPolicy();
      }else if(data.isolationMode!==undefined){
        // 并行写策略：立即落库并同步状态，冲突裁决行随隔离开关高亮或柔和降权。
        const mode=subagentIsolationMode(data.isolationMode);
        setRuntimePref({subagent_isolation_mode:mode},'isolation-mode');
        showToast(mode==='off'?'已改为排队等锁':'已开启隔离自动融合');
      }else if(data.conflictPolicy!==undefined){
        // 冲突裁决策略：三档枚举由归一化函数兜底，写入后即时重绘选中态。
        setRuntimePref({subagent_conflict_policy:subagentConflictPolicy(data.conflictPolicy)},'conflict-policy');
      }else if(data.runtimeReset!==undefined){
        // 置 null 交给后端删除对应键，回落出厂默认值；升档默认开启，顾问位默认关闭、引擎随推荐、关口上限 3。
        setRuntimePref({...Object.fromEntries(SUBAGENT_RUNTIME_KEYS.map(key=>[key,null])),subagent_account_max_concurrency:null,
          subagent_escalate_effort:true,advisor_enabled:false,advisor_harness:null,advisor_gate_limit:null},'step-timeout');
        showToast('子代理运行参数已恢复默认');
      }
      else if(data.stepTimeout)setRuntimePref({subagent_step_timeout:Number(data.stepTimeout)},'step-timeout');
      else if(data.verifyRounds!==undefined)setRuntimePref({subagent_verify_rounds:Number(data.verifyRounds)},'verify-rounds');
      else if(data.directFiles!==undefined)setRuntimePref({delegate_direct_max_files:Number(data.directFiles)},'direct-files');
      else if(data.reviewRounds)setRuntimePref({delegate_review_rounds:Number(data.reviewRounds)},'review-rounds');
      else if(data.timeout)setRuntimePref({default_subagent_timeout:Number(data.timeout)},'timeout');
      else if(data.lockWait)setRuntimePref({subagent_lock_wait_sec:subagentLockWait(data.lockWait)},'lock-wait');
      // 并行拆分保存时顺带清理库中残留的旧并发档位值，交给后端自动耦合分配。
      else if(data.delegateParallel)setRuntimePref({delegate_max_parallel:delegateMaxParallel(data.delegateParallel),subagent_account_max_concurrency:null},'delegate-parallel');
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
      // 项目规则多行输入：实时写入本地草稿，避免弹层重绘丢字。
      const projectField=event.target?.dataset?.projectField;
      if(projectField){
        const dir=currentProjectWorkspaceDir(),draft=ensureProjectPolicyDraft(dir);
        draft[projectField]=event.target.value;
        projectPolicyUi.dirty.add(policyWorkspaceKey(dir));
        return;
      }
      if(event.target.hasAttribute('data-filter'))pop.querySelectorAll('[data-model]').forEach(row=>{const group=modeMenu.groups[Number(row.dataset.model)];row.hidden=![group.label,group.id,group.search||'',group.tag||'',group.rate||'',...group.options.map(opt=>opt.id)].join(' ').toLowerCase().includes(event.target.value.trim().toLowerCase());});
    });
    // 项目专属规则折叠块展开时按需拉取策略；toggle 不冒泡，使用捕获阶段监听。
    pop.addEventListener('toggle',event=>{
      const details=event.target;
      if(!details?.matches?.('details.mode-project-policy'))return;
      projectPolicyUi.open=Boolean(details.open);
      if(details.open)void loadWorkspaceProjectPolicy(currentProjectWorkspaceDir(),{force:false});
    },true);
    pop.addEventListener('submit',event=>{
      if(modelMenu?.tab!=='subagent'||!modeMenu)return;
      event.preventDefault();const model=event.target.elements.model.value.trim();
      if(!model)return;const currentOpt=subagentOptions({ignoreThreadOverride:modeMenu?.scope==='global'});
      commitSubagent(currentOpt.default_subagent,model,'',currentOpt.default_subagent_account);
    });
    // 统一浮层的外点与 Escape 关闭由模型控制器负责，这里仅桥接窗口尺寸变化。
    window.addEventListener('resize',positionModePopover);
  }
  // 轻量浮层历史栈：统一接管手机返回手势，逐层退回并避免与 hash 路由互相干扰。
  const overlayNav = (() => {
    const stack = [];
    let seq = 0;
    let suppressPopCount = 0;
    let handlingPop = false;
    const canUseHistory = () => typeof window !== 'undefined'
      && typeof history !== 'undefined'
      && typeof history.pushState === 'function'
      && typeof location !== 'undefined';
    function onPopState() {
      if (suppressPopCount > 0) { suppressPopCount--; return; }
      if (!stack.length) return;
      const top = stack.pop();
      handlingPop = true;
      try {
        if (typeof top.closeFromPop === 'function') top.closeFromPop();
      } finally {
        handlingPop = false;
      }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('popstate', onPopState);
    }
    function push(id, closeFromPop) {
      if (!id) return;
      const top = stack[stack.length - 1];
      if (top && top.id === id) {
        top.closeFromPop = closeFromPop;
        return;
      }
      const entry = { id, closeFromPop, hasHistory: false };
      stack.push(entry);
      if (canUseHistory()) {
        try {
          history.pushState({ __cdOverlay: id, __cdSeq: ++seq }, '', location.href);
          entry.hasHistory = true;
        } catch (_) {}
      }
    }
    function remove(id) {
      const index = stack.findIndex(item => item.id === id);
      if (index < 0) return;
      const removed = stack.splice(index);
      const removedHistoryCount = removed.filter(item => item.hasHistory).length;
      if (!handlingPop && removedHistoryCount > 0) {
        // history.go(-N) 跨多级回退只触发一次 popstate，抑制计数按一次遍历记，避免残留吞掉后续系统返回。
        suppressPopCount += 1;
        try { history.go(-removedHistoryCount); } catch (_) {}
      }
    }
    function removeTopIf(id) {
      const top = stack[stack.length - 1];
      if (!top || top.id !== id) return;
      stack.pop();
      if (!handlingPop && top.hasHistory) {
        suppressPopCount += 1;
        try { history.back(); } catch (_) {}
      }
    }
    function isHandlingPop() { return handlingPop; }
    function stackIds() { return stack.map(item => item.id); }
    return { push, remove, removeTopIf, isHandlingPop, stackIds };
  })();
  if (typeof globalThis !== 'undefined') globalThis.CrewDeckOverlayNav = overlayNav;
  if (typeof window !== 'undefined') window.CrewDeckOverlayNav = overlayNav;
  let sheetFocusReturn = null;
  let sheetBackHandler = null;
  let sheetOverlayId = '';
  let sheetBackClickBound = false;
  function openSheet(title, html, wide = false, opts = null) {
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
    sheetOverlayId = opts?.overlayId || '';
    const backBtn = $('sheetBackBtn');
    if (typeof opts?.onBack === 'function') {
      sheetBackHandler = opts.onBack;
      if (backBtn) {
        backBtn.hidden = false;
        if (opts.backLabel) {
          const lbl = backBtn.querySelector('span:last-child');
          if (lbl) lbl.textContent = opts.backLabel;
        }
      }
    } else {
      sheetBackHandler = null;
      if (backBtn) backBtn.hidden = true;
    }
    if (backBtn && !sheetBackClickBound) {
      sheetBackClickBound = true;
      backBtn.addEventListener('click', () => {
        if (typeof sheetBackHandler === 'function') sheetBackHandler();
      });
    }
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

  function closeSheet(opts = null) {
    const closingId = sheetOverlayId;
    sheetBackHandler = null;
    sheetOverlayId = '';
    const backBtn = $('sheetBackBtn');
    if (backBtn) backBtn.hidden = true;
    if (!opts?.fromPop && !opts?.keepOverlayStack && closingId) {
      if (closingId === 'mobile-exit') overlayNav.remove('mobile-composer');
      else overlayNav.remove(closingId);
    }
    const wasOpen = !$('sheetOverlay').hidden;
    // 关闭面板时同步移除未保存确认层
    $('settingsUnsavedDialog')?.remove();
    $('sheetOverlay').hidden = true;
    window.TailMotion?.onSheetStateChange?.(false);
    $('sheetPanel').classList.toggle('is-wide', false);
    $('sheetPanel').classList.toggle('is-settings', false);
    $('sheetPanel').classList.remove('is-usage-split');
    if (wasOpen && sheetFocusReturn && sheetFocusReturn.isConnected) { markChatScrollIntent(400); sheetFocusReturn.focus(); }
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
