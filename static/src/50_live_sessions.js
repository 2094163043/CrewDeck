  // 实时会话连接、本机同步与工作区切换。
  function previewUrl(file) {
    if(!previews.has(file)) previews.set(file,URL.createObjectURL(file));return previews.get(file);
  }
  function releasePreview(file) {if(previews.has(file)){URL.revokeObjectURL(previews.get(file));previews.delete(file);}}
  function syncBrowserPreviewToThread(tid) {
    const target = tid == null ? '' : String(tid);
    if (typeof window !== 'undefined') {
      try {
        if (typeof CustomEvent === 'function' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('tailai:active-thread-changed', { detail: { threadId: target } }));
        }
      } catch (_) {}
    }
    const api = typeof window !== 'undefined' ? window.TailAIBrowserPreview : null;
    if (!api) return;
    try {
      if (!target) {
        // 回到空白画布时只清理展示态，不删除服务端已落盘的观察快照。
        api.closeLightbox?.();
        return;
      }
      const dockMode = window.TailAIRightDock?.getState?.()?.mode;
      const cached = Boolean(api.state?.threads?.[target]) || Boolean(api.hasActivity?.(target));
      if (dockMode === 'browser' || cached) {
        const pending = window.TailAIBrowserPreview?.loadThread?.(target);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      }
    } catch (_) {}
  }
  // 实时 429 提示按 key 做 15 秒去重，避免同一轮多条错误事件连续刷屏。
  const rateLimitToastTimes = new Map();
  function notifyRateLimitToast(key, text) {
    const message = String(text || '').trim();
    if (!message) return false;
    const now = Date.now();
    const last = rateLimitToastTimes.get(key) || 0;
    if (now - last < 15000) return false;
    rateLimitToastTimes.set(key, now);
    if (rateLimitToastTimes.size > 200) {
      for (const [k, t] of rateLimitToastTimes) if (now - t >= 15000) rateLimitToastTimes.delete(k);
    }
    if (typeof showToast === 'function') { try { showToast(message); } catch (_) {} }
    else if (typeof window !== 'undefined' && typeof window.showToast === 'function') { try { window.showToast(message); } catch (_) {} }
    return true;
  }
  function isRateLimitText(value) {
    const text = String(value || '');
    if (!text) return false;
    return /\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]*limit|too many requests|频率限制|限流|额度已?用尽|额度耗尽|quota[_\s-]*(?:exhausted|exceeded)|insufficient[_\s-]*quota/i.test(text);
  }
  function extractRateLimitResetText(value) {
    const text = String(value || '');
    if (!text) return '';
    const patterns = [
      /(?:reset(?:_at|_in|s)?|retry[_ -]?after|until_cn|until_iso|until|重置(?:时间)?|恢复(?:时间)?)[^\d]{0,12}(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}:\d{2}(?::\d{2})?|\d+\s*(?:秒|s|分钟|m|小时|h|天|d))/i,
      /(?:until_cn|until_iso|until)[=:：\s]+([^,;。\n)]{1,48})/i,
      /(\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?)\s*(?:重置|恢复)/,
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m && m[1]) return String(m[1]).trim().replace(/[，。;,]+$/, '');
    }
    return '';
  }
  function waitingPair(text,batch=[]) {
    const prefix='tmp'+performance.now();
    const created_at=Date.now()/1000;
    return [{id:prefix+'u',role:'user',created_at,content:text,attachments:batch.map(file=>({name:file.name,is_image:file.type.startsWith('image/'),preview:file.type.startsWith('image/')?previewUrl(file):''}))},
      {id:prefix+'a',role:'assistant',created_at,model:state.selectedModel,engine:state.selectedEngine,status:'streaming',content:''}];
  }
  // 进度帧迟到时不得把已结束消息重新切回流式；新流由 turn_started/queued_turn_started 分支负责。
  const terminalMessageStatuses = new Set(['done', 'error', 'failed', 'interrupted', 'stopped', 'cancelled', 'canceled']);
  function isTerminalMessageStatus(status) {
    return terminalMessageStatuses.has(String(status || '').toLowerCase());
  }
  // 思考流只增不减：瘦身快照可能返回较短的尾部片段，不能覆盖已展示的完整思考。
  function isShorterThinkingSnapshot(m, msg) {
    return Boolean(m?.thinking && msg?.thinking.length < m.thinking.length && m.thinking.startsWith(msg.thinking));
  }
  function bindPair(pair,result) {
    pair.forEach((msg,index)=>{
      const m=index?result.assistant_message:result.user_message, card=cards.get(msg.id);
      if(card){cards.delete(msg.id);cards.set(m.id,card);card.node.dataset.msgId=m.id;}
      // 复用长连接时，实时事件可能先于 HTTP 响应写入临时卡；绑定正式标识时保留这些增量。
      if (index === 1 && String(msg.id).startsWith('tmp')) {
        // 正式消息已有更长思考时，迟到的短快照不得在 ID 绑定时把它截短。
        if (typeof msg.thinking !== 'string') msg.thinking = '';
        if (!(m.thinking && msg.thinking.length < m.thinking.length && m.thinking.startsWith(msg.thinking))) m.thinking=msg.thinking;
        for (const key of ['content', 'tool_events', 'stage_metrics', 'exit_ip', 'handoff_from']) {
          const liveValue = msg[key];
          const hasLiveValue = typeof liveValue === 'string' ? Boolean(liveValue) : Array.isArray(liveValue) ? liveValue.length > 0 : liveValue && typeof liveValue === 'object' ? Object.keys(liveValue).length > 0 : Boolean(liveValue);
          if (hasLiveValue) m[key] = liveValue;
        }
        // 正式 ID 绑定时同步运行态，避免子代理列表与进度计时先闪丢再回填。
        for (const key of ['subagent_runs', '_lastBodyGrowAt', '_lastToolsProgressSig', '_lastToolsVisualSig', '_lastSubagentVisualSig', '_liveElapsedMs', '_livePhase',
          '_lastApiStep', '_prevApiStepInput', '_traceNeedsFullUpgrade', '_pendingTraceReadRequested', '_traceReadRequested']) {
          if (msg[key] !== undefined) m[key] = msg[key];
        }
        if (Number.isFinite(msg._lastProgressAt)) m._lastProgressAt = msg._lastProgressAt;
        if (msg._promptDispatched) m._promptDispatched = true;
      }
      Object.assign(msg,m);
    });
  }
  const retryDelays={threadWs:1000,pcWs:1000};
  function reconnectOnClose(ws,slot,id,current,connect) {
    ws.onclose=ev=>{
      if(state[slot]!==ws || state[current]!==id) return;
      const fast=ev?.code===4012 || ev?.code===1012, delay=fast?120:retryDelays[slot];
      if(!fast)retryDelays[slot]=Math.min(delay*2,10000);
      setTimeout(()=>{if(state[slot]===ws && state[current]===id)connect(id);},delay);
    };
  }
  let termAssets;
  function loadTerminalAssets() {
    if(!termAssets){
      const asset=(name,css=false)=>new Promise((resolve,reject)=>{
        const el=document.createElement(css?'link':'script'), url='/static/vendor/'+name+'?v=20261206-perf';
        if(css){el.rel='stylesheet';el.href=url;}else el.src=url;
        el.onload=resolve;el.onerror=()=>{el.remove();reject(new Error('终端组件加载失败，请重试'));};document.head.append(el);
      });
      termAssets=Promise.all([asset('xterm.css',true),asset('xterm.js').then(()=>asset('addon-fit.js'))]).catch(err=>{termAssets=null;throw err;});
    }return termAssets;
  }

  // 后端滑动窗口只保留末尾文本，但屏幕已展示的完整思考不能被后续瘦身帧腰斩。
  function preserveTraceStreamFullText(nextSm, prevSm) {
    if (!nextSm || typeof nextSm !== 'object' || Array.isArray(nextSm)) return nextSm;
    if (!prevSm || typeof prevSm !== 'object' || Array.isArray(prevSm)) return nextSm;
    const prevTrace = prevSm.trace_stream, nextTrace = nextSm.trace_stream;
    if (!Array.isArray(prevTrace) || !prevTrace.length) return nextSm;
    // 精简心跳省略 trace_stream 时沿用整组引用，只读使用，后续合并仍以浅拷贝写回。
    if (!Array.isArray(nextTrace)) return nextSm.trace_stream === undefined ? {...nextSm, trace_stream:prevTrace} : nextSm;

    // 稳定身份优先用 id；无 id 的工具/提问按业务 id 匹配，最后才退回 kind + ts_ms 与等长同下标。
    const prevById = new Map(), prevByToolId = new Map(), prevByQuestionId = new Map(), prevByKindTs = new Map();
    const indexByKey = (map, key, index) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(index);
    };
    prevTrace.forEach((item, index) => {
      if (!item || typeof item !== 'object') return;
      if (item.id != null && String(item.id)) indexByKey(prevById, String(item.id), index);
      const toolId = String(item.tool_id ?? '').trim();
      if (item.kind === 'tool' && toolId) indexByKey(prevByToolId, toolId, index);
      if (item.kind === 'question') {
        const questionId = String(item.question_id ?? '').trim() || toolId;
        if (questionId) indexByKey(prevByQuestionId, questionId, index);
      }
      if (item.kind != null && item.ts_ms != null) {
        indexByKey(prevByKindTs, `${String(item.kind)}\u0000${Number(item.ts_ms)}`, index);
      }
    });
    const identitiesConflict = (left, right) => {
      if (!left || !right) return false;
      if (left.id != null && right.id != null && String(left.id) !== String(right.id)) return true;
      const leftToolId = String(left.tool_id ?? '').trim(), rightToolId = String(right.tool_id ?? '').trim();
      if (leftToolId && rightToolId && leftToolId !== rightToolId) return true;
      const leftQuestionId = String(left.question_id ?? '').trim(), rightQuestionId = String(right.question_id ?? '').trim();
      return Boolean(leftQuestionId && rightQuestionId && leftQuestionId !== rightQuestionId);
    };
    const matchedPrevIndices = new Set();
    const markStableMatches = (indices = []) => {
      for (const index of indices) matchedPrevIndices.add(index);
      // 同一业务键的历史重复项可能残留污染；最新一条作为主条目恢复文本。
      return indices.at(-1) ?? -1;
    };
    let changed = false;
    const restoredNextTrace = nextTrace.map((entry, nextIndex) => {
      if (!entry || typeof entry !== 'object') return entry;
      let prevIndex = -1;
      if (entry.id != null && String(entry.id)) prevIndex = markStableMatches(prevById.get(String(entry.id)));
      const toolId = String(entry.tool_id ?? '').trim();
      if (prevIndex < 0 && entry.id == null && entry.kind === 'tool' && toolId) {
        prevIndex = markStableMatches(prevByToolId.get(toolId));
      }
      if (prevIndex < 0 && entry.id == null && entry.kind === 'question') {
        const questionId = String(entry.question_id ?? '').trim() || toolId;
        if (questionId) prevIndex = markStableMatches(prevByQuestionId.get(questionId));
      }
      if (prevIndex < 0 && entry.kind != null && entry.ts_ms != null) {
        const candidates = prevByKindTs.get(`${String(entry.kind)}\u0000${Number(entry.ts_ms)}`) || [];
        const candidateIndex = candidates.find(index => !matchedPrevIndices.has(index)
          && !identitiesConflict(entry, prevTrace[index]));
        if (candidateIndex !== undefined) prevIndex = candidateIndex;
      }
      // 某些瘦身帧同时省略 id 与时间戳；仅等长且同下标 kind 一致、稳定身份不冲突时复用旧全文。
      // 长度变化可能意味着滑窗或插入，保守跳过同下标回退，避免错拼另一条轨迹。
      if (prevIndex < 0 && prevTrace.length === nextTrace.length && entry.kind != null) {
        const candidate = prevTrace[nextIndex];
        if (candidate && !matchedPrevIndices.has(nextIndex) && candidate.kind === entry.kind
          && !identitiesConflict(entry, candidate)) prevIndex = nextIndex;
      }
      if (prevIndex < 0) return entry;
      matchedPrevIndices.add(prevIndex);
      const oldEntry = prevTrace[prevIndex];
      const oldText = String(oldEntry.text || ''), nextText = String(entry.text || '');
      const text = oldText.length > nextText.length ? oldText : nextText;
      // 任一显式未截断状态优先；旧条目未截断时，瘦身帧不得重新标为截断。
      const truncated = oldEntry.truncated === false || entry.truncated === false ? false
        : entry.truncated === true ? oldEntry.truncated === true : entry.truncated;
      if (text === nextText && truncated === entry.truncated) return entry;
      changed = true;
      // 只复制需要保真的条目，不修改后端帧或共享条目对象。
      return {...entry, text, truncated};
    });

    // 无 ID/时间戳的瘦身快照可能直接丢掉后续条目；同下标回退不能覆盖这种长度变化。
    // 仅当前缀内容兼容，或旧轨迹含未截断/新增思考增量时保留长轨迹，避免先缩高再弹回。
    if (nextTrace.length < prevTrace.length
      && prevTrace.every(entry => entry?.id == null && entry?.ts_ms == null)
      && nextTrace.every(entry => entry?.id == null && entry?.ts_ms == null)) {
      const prefixCompatible = nextTrace.length > 0 && nextTrace.every((entry, index) => {
        const previous = prevTrace[index];
        if (!previous || previous.kind !== entry.kind) return false;
        const previousText = String(previous.text || ''), nextText = String(entry.text || '');
        return previousText === nextText || previousText.startsWith(nextText);
      });
      const hasThinkingIncrement = prevTrace.some((entry, index) => entry?.kind === 'thinking'
        && String(entry.text || '').trim() && (entry.truncated === false || index >= nextTrace.length));
      if (prefixCompatible || hasThinkingIncrement) return {...nextSm, trace_stream: prevTrace};
    }

    // 先确认仍是同一条消息：有稳定身份交集，或首条时间不早于旧轨迹末尾。
    // 后端会把滑窗外的 question_brief 前置，故从旧轨迹末尾回找连续交集后缀；
    // 其前方未出现在新快照中的旧条目即为滑出前缀，避免把前置 brief 误当窗口起点。
    let prefixLength = 0;
    if (matchedPrevIndices.size) {
      prefixLength = prevTrace.length;
      for (let index = prevTrace.length - 1; index >= 0; index--) {
        if (!matchedPrevIndices.has(index)) break;
        prefixLength = index;
      }
    } else {
      const firstTs = nextTrace[0]?.ts_ms, prevLastTs = prevTrace[prevTrace.length - 1]?.ts_ms;
      if (firstTs != null && prevLastTs != null && Number(firstTs) >= Number(prevLastTs)) prefixLength = prevTrace.length;
    }
    const prefix = prevTrace.slice(0, prefixLength).filter((entry, index) => !matchedPrevIndices.has(index));
    // 滑窗前缀不得重新引入新快照已有的业务身份；重复污染按最后一次出现保留，确保下一帧立即自愈。
    const nextIds = new Set(nextTrace.filter(entry => entry?.id != null && String(entry.id)).map(entry => String(entry.id)));
    const nextToolIds = new Set(nextTrace.filter(entry => entry?.kind === 'tool').map(entry => String(entry.tool_id ?? '').trim()).filter(Boolean));
    const prefixIds = new Set(), prefixToolIds = new Set(), prefixReverse = [];
    for (let index = prefix.length - 1; index >= 0; index--) {
      const entry = prefix[index];
      const id = entry?.id == null ? '' : String(entry.id);
      const toolId = entry?.kind === 'tool' ? String(entry.tool_id ?? '').trim() : '';
      if ((id && nextIds.has(id)) || (toolId && nextToolIds.has(toolId))) continue;
      if (id && prefixIds.has(id)) continue;
      if (toolId && prefixToolIds.has(toolId)) continue;
      if (id) prefixIds.add(id);
      if (toolId) prefixToolIds.add(toolId);
      prefixReverse.push(entry);
    }
    const dedupedPrefix = prefixReverse.reverse();
    if (prefix.length) changed = true;
    const trace_stream = [...dedupedPrefix, ...restoredNextTrace];

    // 单条消息只保留有限缓存；超限时优先淘汰最早的非关键轨迹，保住提问与插话边界。
    while (trace_stream.length > 600) {
      let trimIndex = trace_stream.findIndex(entry => !entry || !(entry.question_brief || entry.kind === 'question' || entry.kind === 'steer'));
      // 极端全关键轨迹仍须守内存上限，至少淘汰最早一条。
      if (trimIndex < 0) trimIndex = 0;
      trace_stream.splice(trimIndex, 1);
      changed = true;
    }
    return changed ? {...nextSm, trace_stream} : nextSm;
  }

  // 纯计时字段只供秒表/时间线使用，不能进入展示指纹，否则 turn_heartbeat 会反复击穿整卡与思考槽 morph。
  const turnTimingFieldNames = new Set(['elapsed_ms', 'duration_ms', 'thinking_ms', 'waited_ms', 'server_ts', 'started_at', 'created_at', 'updated_at', 'finished_at']);
  function turnVisualDataFingerprint(value) {
    if (value === undefined) return '';
    return JSON.stringify(value, (key, item) => turnTimingFieldNames.has(key) ? undefined : item) || '';
  }
  function turnTextVisualFingerprint(value) {
    const text = String(value ?? '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return `${text.length}:${(hash >>> 0).toString(36)}:${text.slice(0, 12)}:${text.slice(-12)}`;
  }
  function turnTraceVisualFingerprint(trace) {
    if (!Array.isArray(trace)) return '';
    // 文本用轻哈希覆盖同长度改写；其余展示字段（含 question_brief、id/kind、截断状态等）完整比较，耗时字段除外。
    return JSON.stringify(trace.map(item => {
      if (!item || typeof item !== 'object') return [item ?? ''];
      const rest = {...item};
      delete rest.text;
      return [turnTextVisualFingerprint(item.text), turnVisualDataFingerprint(rest)];
    }));
  }
  function lockQueueDisplayFingerprint(queue) {
    return JSON.stringify([Boolean(queue?.waiting), Boolean(queue?.concurrent), queue?.holders || '', queue?.overlaps || '', queue?.bypassed || '', Boolean(Number(queue?.waited_ms) >= 500)]);
  }
  function silenceWatchdogDisplayFingerprint(watchdog) {
    if (!watchdog || typeof watchdog !== 'object') return '';
    // 告警条仅在 warning 态按分钟展示；按分钟分桶避免 idle_sec 每秒递增击穿 turn_heartbeat 零调度。
    const state = String(watchdog.state || '');
    const idleMinuteBucket = state === 'warning' ? Math.floor((Number(watchdog.idle_sec) || 0) / 60) : 0;
    return JSON.stringify([
      state,
      idleMinuteBucket,
      Boolean(watchdog.draining),
      Number(watchdog.running_tools) || 0,
      Array.isArray(watchdog.running_tool_ids) ? watchdog.running_tool_ids : [],
      watchdog.cancel_limit_sec ?? null,
      watchdog.reason || '',
      watchdog.message || '',
    ]);
  }
  function turnTelemetryVisualFingerprint(msg) {
    const sm = msg.stage_metrics || {};
    const isStreaming = msg.status === 'streaming';
    const scalarKeys = ['prompt_dispatched', 'current_phase', 'account_id', 'account_label',
      'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens',
      'first_body_ms', 'ttft_ms', 'estimated_body_tps', 'total_tokens', 'cost_usd', 'cost_known', 'exact_usage', 'usage_source',
      'thinking_segments', 'commentary_count', 'thinking_headline', 'agy_usage_scope', 'agy_context_size', 'agy_context_updated_at',
      'workbuddy_site', 'workbuddy_model_rate', 'workbuddy_limited_free', 'workbuddy_rate_tag', 'workbuddy_credits'];
    // ctx_stats 首项是工具耗时，仅保留后续步数/Token 展示；api_steps 与 phases 由统一指纹剔除纯耗时。
    const ctxStats = Array.isArray(sm.ctx_stats) ? sm.ctx_stats.slice(1) : sm.ctx_stats;
    return JSON.stringify([
      Boolean(msg._promptDispatched || sm.prompt_dispatched),
      msg._livePhase || sm.current_phase || '',
      msg.exit_ip || '',
      // 流式期间卡片快速路径不渲染底部 estimated_body_tps（顶栏速率由 syncStreamingMeters 独立刷新），
      // 仅比较有无首值，避免耗时递增引起的速率自然衰减每秒击穿 turn_heartbeat 零调度保护。
      scalarKeys.map(key => (isStreaming && key === 'estimated_body_tps') ? (sm[key] != null) : (sm[key] ?? null)),
      ['input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd', 'total_tokens'].map(key => msg[key] ?? null),
      turnVisualDataFingerprint(sm.account_switches),
      turnVisualDataFingerprint(sm.effort_adjustment),
      lockQueueDisplayFingerprint(sm.lock_queue),
      turnTraceVisualFingerprint(sm.trace_stream),
      turnVisualDataFingerprint(sm.trace_skeleton),
      turnVisualDataFingerprint(ctxStats),
      turnVisualDataFingerprint(sm.last_api_step),
      turnVisualDataFingerprint(msg._lastApiStep),
      msg._prevApiStepInput ?? sm.prev_api_step_input ?? null,
      turnVisualDataFingerprint(sm.api_steps),
      turnVisualDataFingerprint(sm.phases),
      turnVisualDataFingerprint(sm.pricing),
      turnVisualDataFingerprint(sm.context_snapshot),
      turnVisualDataFingerprint(sm.agy_prompt_usage),
      silenceWatchdogDisplayFingerprint(sm.silence_watchdog),
      Boolean(msg.awaiting_input),
      turnVisualDataFingerprint(msg.pending_question),
      msg.pending_question_count ?? null,
      msg.pending_question_mode ?? '',
    ]);
  }

  // 只合并消息数据，视图层自行处理卡片缓存失效与合帧调度。
  function applyTurnUpdateToMessage(msg,event,opts={}){
    const heartbeat=Boolean(opts.heartbeat??event.type==='turn_heartbeat');
    const result={ignored:false,shouldSchedule:false,contentChanged:false,telemetryVisualChanged:false,progressAdvanced:false,promptDispatchedChanged:false,lockQueueChanged:false,usageChanged:false};
    // 终态之后的流式进度属于迟到帧，不能重开思考框或改写最终正文。
    if(!msg||msg.status==='cancelled'||isTerminalMessageStatus(msg.status))return {...result,ignored:true};
    const usageFingerprint = target => [
      target?.input_tokens, target?.cached_tokens, target?.output_tokens, target?.reasoning_tokens, target?.cost_usd,
      target?.stage_metrics?.input_tokens, target?.stage_metrics?.cached_tokens, target?.stage_metrics?.output_tokens,
      target?.stage_metrics?.reasoning_tokens, target?.stage_metrics?.cost_usd, target?.stage_metrics?.total_tokens
    ].map(value => value ?? '').join('|');
    const prevUsageFingerprint = usageFingerprint(msg);
    const prevTelemetryVisualFingerprint=turnTelemetryVisualFingerprint(msg);
    const metrics=event.telemetry?.stage_metrics||event.telemetry;
    if((event.telemetry?.prompt_dispatched||metrics?.prompt_dispatched)&&!msg._promptDispatched){
      msg._promptDispatched=true;result.promptDispatchedChanged=true;
    }
    const prevTraceLen=Array.isArray(msg.stage_metrics?.trace_stream)?msg.stage_metrics.trace_stream.length:0;
    const prevTraceTailLen=prevTraceLen?String(msg.stage_metrics.trace_stream[prevTraceLen-1]?.text||'').length:0;
    if(event.content!=null&&event.content!==msg.content){
      if(String(event.content).length>String(msg.content||'').length)msg._lastBodyGrowAt=Date.now();
      msg.content=event.content;result.contentChanged=true;result.progressAdvanced=true;
    }
    if(event.thinking!=null&&event.thinking!==msg.thinking
      &&!(msg.thinking&&event.thinking.length<msg.thinking.length&&msg.thinking.startsWith(event.thinking))
      // 尾部片段瘦身并非前缀，但思考流仍只增不减，任何较短快照都不能覆盖已展示内容。
      &&!(msg.thinking&&event.thinking.length<msg.thinking.length)
      &&!isShorterThinkingSnapshot(msg,{thinking:event.thinking})){
      msg.thinking=event.thinking;result.contentChanged=true;result.progressAdvanced=true;
    }
    if(Array.isArray(event.tool_events)){
      const toolSnap=event.tool_events.map(t=>`${t.id||''}:${t.status||''}:${String(t.output||'').length}:${String(t.detail||'').length}`).join('|');
      if(toolSnap!==msg._lastToolsProgressSig){msg._lastToolsProgressSig=toolSnap;result.progressAdvanced=true;}
      const prevToolVisualSig=msg._lastToolsVisualSig??turnVisualDataFingerprint(msg.tool_events);
      const nextToolVisualSig=turnVisualDataFingerprint(event.tool_events);
      if(nextToolVisualSig!==prevToolVisualSig){msg._lastToolsVisualSig=nextToolVisualSig;result.contentChanged=true;}
      msg.tool_events=event.tool_events;
    }
    // 子代理秒表只更新 duration_ms；状态、活动、账号、压档、用量等展示变化才触发刷新。
    if(Array.isArray(event.subagent_runs)){
      const prevRunsVisualSig=msg._lastSubagentVisualSig??turnVisualDataFingerprint(msg.subagent_runs);
      const nextRunsVisualSig=turnVisualDataFingerprint(event.subagent_runs);
      if(nextRunsVisualSig!==prevRunsVisualSig){result.contentChanged=true;result.progressAdvanced=true;}
      msg._lastSubagentVisualSig=nextRunsVisualSig;
      msg.subagent_runs=event.subagent_runs;
    }
    if(event.exit_ip!=null)msg.exit_ip=event.exit_ip;
    // 提问状态可能随更新帧到达；单独 turn_question 仍走原路径，这里保证遗漏时也不会静默。
    for(const key of ['awaiting_input','pending_question','pending_question_count','pending_question_mode']){
      if(Object.hasOwn(event,key))msg[key]=event[key];
      else if(metrics&&Object.hasOwn(metrics,key))msg[key]=metrics[key];
    }
    msg.status='streaming';
    if(event.telemetry){
      // 切号记录不随遥测合并丢失：新快照未携带时沿用上一份，并补回账号标识。
      const prevSm=msg.stage_metrics;
      // 仅计时载荷才与旧快照浅合并；完整快照仍按服务端字段覆盖，确保 silence_watchdog 等告警清除生效。
      const timingOnlyMetrics=metrics&&typeof metrics==='object'&&Object.keys(metrics).every(key=>turnTimingFieldNames.has(key));
      const incomingSm=heartbeat&&prevSm&&timingOnlyMetrics?{...prevSm,...metrics}:metrics;
      const mergedSm=preserveTraceStreamFullText(mergeAgyWindowMetrics(incomingSm,prevSm),prevSm);
      const prevSwitches=Array.isArray(prevSm?.account_switches)?prevSm.account_switches:[];
      const mergedSwitches=Array.isArray(mergedSm?.account_switches)?mergedSm.account_switches:[];
      const prevLockQueue=prevSm?.lock_queue;
      const incomingLockQueue=event.telemetry?.lock_queue||metrics?.lock_queue;
      if(prevSwitches.length&&!mergedSwitches.length){
        msg.stage_metrics={...mergedSm,account_switches:prevSwitches,
          account_id:mergedSm?.account_id??prevSm.account_id,account_label:mergedSm?.account_label??prevSm.account_label};
      }else if(mergedSwitches.length){
        // 非空切号记录时浅拷贝，避免后续写入突变原对象。
        msg.stage_metrics={...mergedSm};
      }else msg.stage_metrics=mergedSm;
      // 必须在切号与遥测合并完成后回填等锁与压档提示，确保后续心跳不会清空横条。
      const prevEffAdj=prevSm?.effort_adjustment;
      const incomingEffAdj=event.telemetry?.effort_adjustment||metrics?.effort_adjustment;
      if(prevEffAdj&&!incomingEffAdj)msg.stage_metrics={...(msg.stage_metrics||{}),effort_adjustment:prevEffAdj};
      if(prevLockQueue||incomingLockQueue){
        // 保留无 lock_queue 心跳不冲掉横条的合并保护，只对关键展示指纹变化强制刷新。
        const mergedLockQueue={...(prevLockQueue||{}),...(incomingLockQueue||{})};
        const lockQueueFingerprint=lockQueueDisplayFingerprint;
        result.lockQueueChanged=lockQueueFingerprint(prevLockQueue)!==lockQueueFingerprint(mergedLockQueue);
        msg.stage_metrics={...(msg.stage_metrics||{}),lock_queue:mergedLockQueue};
      }
      // 卡片既读顶层也读 stage_metrics；嵌套 token 单独变化必须同步并参与展示指纹。
      for(const key of ['input_tokens','cached_tokens','output_tokens','reasoning_tokens','cost_usd']){
        const value=event.telemetry[key]??metrics?.[key];
        if(value!=null)msg[key]=value;
      }
      // 实时上下文、阶段与步进快照：短会话不会裁剪 stage_metrics，需读顶层字段。
      if(event.telemetry.elapsed_ms!=null)msg._liveElapsedMs=event.telemetry.elapsed_ms;
      const phase=event.telemetry.current_phase||msg.stage_metrics?.current_phase;
      if(phase)msg._livePhase=phase;
      if(event.telemetry.last_api_step)msg._lastApiStep=event.telemetry.last_api_step;
      if('prev_api_step_input' in event.telemetry)msg._prevApiStepInput=event.telemetry.prev_api_step_input;
      const nextTrace=msg.stage_metrics?.trace_stream;
      const nextTraceLen=Array.isArray(nextTrace)?nextTrace.length:0;
      const nextTraceTailLen=nextTraceLen?String(nextTrace[nextTraceLen-1]?.text||'').length:0;
      // 精简心跳省略 trace_stream 时长度不变；只有真实轨迹增长才推进静默计时，不能因 heartbeat 类型本身更新时间。
      if(nextTraceLen>prevTraceLen||(nextTraceLen>0&&nextTraceLen===prevTraceLen&&nextTraceTailLen>prevTraceTailLen))result.progressAdvanced=true;
    }
    if(pruneAnsweredQuestionFallback(msg))result.contentChanged=true;
    if(result.progressAdvanced)msg._lastProgressAt=Date.now();
    // 非心跳更新保留原有调度语义；纯子代理秒表 turn_update 与无展示变化的 turn_heartbeat 均不触发整卡贴底调度。
    const telemetryVisualChanged=prevTelemetryVisualFingerprint!==turnTelemetryVisualFingerprint(msg);
    const subagentClockOnly=!heartbeat&&event.type==='turn_update'&&Array.isArray(event.subagent_runs)
      &&!result.contentChanged&&!telemetryVisualChanged&&!result.promptDispatchedChanged&&!result.lockQueueChanged
      &&event.content==null&&event.thinking==null&&!Array.isArray(event.tool_events)&&!event.telemetry
      &&!Object.hasOwn(event,'awaiting_input')&&!Object.hasOwn(event,'pending_question');
    const nonHeartbeatUpdate=!heartbeat&&!subagentClockOnly&&(event.type==='turn_update'||event.type==='turn_telemetry');
    result.telemetryVisualChanged=telemetryVisualChanged;
    result.usageChanged=usageFingerprint(msg)!==prevUsageFingerprint;
    result.shouldSchedule=Boolean(result.contentChanged||telemetryVisualChanged||nonHeartbeatUpdate);
    return result;
  }

  // 子代理 duration_ms 秒表在零调度帧中直接原位更新文本节点，避免秒表冻结或触发整卡 morph 与冗余贴底。
  function syncHeartbeatSubagentStats(msg,event,update) {
    if(update.shouldSchedule||!Array.isArray(event.subagent_runs))return;
    if(event.type!=='turn_heartbeat'&&event.type!=='turn_update')return;
    const node=cards.get(msg.id)?.node;
    if(node&&typeof updateStreamingSubagentStats==='function')updateStreamingSubagentStats(node,msg);
  }

  function threadAfterTurnEvent(thread,msg){
    const running=msg.type==='turn_started', turnId=msg.message_id;
    if(!running && turnId!=null && thread.active_turn_id!=null && turnId!==thread.active_turn_id) return thread;
    const sameTurn=running && (turnId==null || turnId===thread.active_turn_id);
    return {...thread,
      running,active_turn_id:running?(turnId??thread.active_turn_id):null,
      running_input_mode:sameTurn?thread.running_input_mode:null,
      supports_steer:sameTurn && Boolean(thread.supports_steer),
      supports_interrupt:sameTurn && Boolean(thread.supports_interrupt),
      ...msg.thread};
  }

  function syncLiveThread(update){
    const thread=state.activeThread;
    if(update?.id && thread?.id===update.id && !state.activePcSessionId){
      const titleChanged = (Object.hasOwn(update,'title') && update.title !== thread.title)
        || (Object.hasOwn(update,'title_source') && update.title_source !== thread.title_source);
      // 结束事件可能晚于续聊响应抵达，不覆盖已开始的新轮状态，但标题变更仍需立即生效。
      if(!update.running && update.last_msg_id!=null && thread.active_turn_id>update.last_msg_id){
        if(titleChanged){
          for(const key of ['title','title_source']) if(Object.hasOwn(update,key)) thread[key]=update[key];
          const row=state.threads.find(item=>item.id===thread.id);
          if(row) for(const key of ['title','title_source']) if(Object.hasOwn(update,key)) row[key]=update[key];
          syncThreadHeaderTitle();renderThreads(new Set([thread.id]));renderQuoteTray();refreshOverview();
        }
        return;
      }
      const incoming=mergeThreadKeepingTurnControl(thread,update);
      overlayThreadChoice(incoming,update,true);
      const questionKeys=['awaiting_input','pending_question','pending_question_count','pending_question_mode'];
      const questionChanged=questionKeys.some(key=>thread[key]!==incoming[key]);
      state.activeThread=incoming;
      const mainChanged=['preferred_engine','preferred_model','preferred_effort','preferred_account_mode','preferred_account'].some(key=>thread[key]!==incoming[key]);
      const subChanged=Object.hasOwn(update,'subagent_override') && JSON.stringify(thread.subagent_override)!==JSON.stringify(incoming.subagent_override);
      if(mainChanged && incoming.preferred_engine){
        restoreComposerChoice(incoming.preferred_engine,incoming.preferred_model,incoming.preferred_effort,false,
          incoming.preferred_account_mode,incoming.preferred_account);
      }
      if(mainChanged || subChanged){
        syncControlsUI();
        if(modelMenu)openModelSheet(modelMenu.engId,false,modelMenu.tab);
      }
      if(titleChanged){
        const row=state.threads.find(item=>item.id===thread.id);
        if(row) for(const key of ['title','title_source']) if(Object.hasOwn(update,key)) row[key]=update[key];
        syncThreadHeaderTitle();renderThreads(new Set([thread.id]));renderQuoteTray();refreshOverview();
        window.MultiChatBoard?.refreshThreadTitle?.(thread.id);
      }
      renderQueueTray();syncComposerActions();
      if(questionChanged)renderStream();
    }
  }

  // 主对话并发隔离状态推送：记录对应消息/会话的隔离并行状态，并轻量刷新消息状态条。
  function handleTurnIsolationActive(msg){
    if(!msg || typeof msg!=='object') return;
    const rawId=msg.message_id ?? msg.msg_id ?? msg.turn_id ?? msg.msgId;
    const mid=rawId==null?'':String(rawId).trim();
    const threadId=String(msg.thread_id ?? msg.threadId ?? '').trim();
    const inactive=msg.active===false || msg.isolation_active===false || msg.isolated===false
      || msg.turn_isolation_active===false || msg.status==='inactive' || msg.status==='ended' || msg.status==='off';
    const active=!inactive;
    const pools=[state.messages, typeof side!=='undefined'?side?.messages:null];
    const touched=new Set();
    for(const messages of pools){
      if(!Array.isArray(messages)) continue;
      let target=null;
      if(mid) target=messages.find(m=>m && String(m.id)===mid) || null;
      if(!target && (!mid || msg.holder_kind==='main_turn')){
        // 未带消息级 id 或消息尚未入库时，回落到当前会话最后一条助手消息。
        for(let i=messages.length-1;i>=0;i--){
          if(messages[i] && messages[i].role==='assistant'){target=messages[i];break;}
        }
      }
      if(!target) continue;
      target._isolationActive=active;
      target.turn_isolation_active=active;
      if(msg.workspace_dir) target._isolationWorkspace=String(msg.workspace_dir);
      if(msg.isolation_mode) target._isolationMode=String(msg.isolation_mode);
      touched.add(target);
    }
    if(threadId && state.activeThread && String(state.activeThread.id)===threadId){
      state.activeThread._turnIsolationActive=active;
    }
    if(msg.workspace_dir) state._turnIsolationWorkspace=String(msg.workspace_dir);
    for(const m of touched){
      try{
        if(typeof cards!=='undefined' && cards.has(m.id)){
          const entry=cards.get(m.id);if(entry)entry.sig=null;
        }
      }catch(_){}
      const refreshed=typeof refreshTurnIsolationBanner==='function'?refreshTurnIsolationBanner(m):false;
      if(!refreshed && typeof scheduleTurn==='function'){
        try{scheduleTurn(m);}catch(_){}
      }
    }
  }
  // 项目级策略更新推送：清空对应工作区缓存，弹层展开时同步刷新面板。
  function handleWorkspaceMergePolicyUpdated(msg){
    const dir=String(msg?.workspace_dir||msg?.workspaceDir||'').trim();
    try{
      if(typeof invalidateWorkspaceMergePolicyCache==='function') invalidateWorkspaceMergePolicyCache(dir);
    }catch(_){}
    try{
      const pop=$('modelPopover');
      const open=Boolean(pop && !pop.hidden && pop.dataset.popoverTab==='subagent' && typeof modeMenu!=='undefined' && modeMenu && modeMenu.tab==='subagent');
      if(!open) return;
      const current=typeof currentProjectWorkspaceDir==='function'?currentProjectWorkspaceDir():'';
      const sameWorkspace=!dir || !current || (typeof normWsPath==='function'?normWsPath(dir)===normWsPath(current):dir===current);
      if(sameWorkspace && typeof refreshWorkspaceProjectPolicyPanel==='function'){
        void refreshWorkspaceProjectPolicyPanel({force:true});
      }
    }catch(_){}
  }
  // 并行隔离融合状态推送：更新内存摘要、缓存与打开中的详情抽屉，并按需给出不阻塞操作的轻提示。
  const subagentMergeToastSeen = new Map();
  function handleSubagentMergeUpdated(msg){
    if(!msg || typeof msg!=='object') return;
    const rawRecord = msg.merge_record && typeof msg.merge_record==='object' ? msg.merge_record
      : (msg.record && typeof msg.record==='object' ? msg.record : null);
    const record = rawRecord || ((msg.run_id || msg.merge_id || msg.id || msg.message_id) && (msg.status || msg.merge_id) ? {...msg} : null);
    if(!record) return;
    const runId = String(msg.run_id || record.run_id || '').trim();
    const status = String(record.status || msg.status || '').trim().toLowerCase();
    const mergeInto = target => {
      const prev = target.merge_record && typeof target.merge_record==='object' ? target.merge_record : {};
      target.merge_record = {...prev, ...record};
    };
    let matchedSubagent=false;
    // 1）更新当前主对话与侧边分支消息内的子代理摘要，并刷新对应消息卡片。
    try {
      const pools = [state.messages, typeof side !== 'undefined' ? side?.messages : null];
      for(const messages of pools){
        if(!Array.isArray(messages)) continue;
        for(const m of messages){
          const runs = m?.subagent_runs;
          if(!Array.isArray(runs)) continue;
          const hit = runs.find(r => r && String(r.id) === runId);
          if(!hit) continue;
          matchedSubagent=true;
          mergeInto(hit);
          m._lastSubagentVisualSig = undefined;
          if(typeof cards !== 'undefined' && cards.has(m.id)){
            const entry = cards.get(m.id);
            if(entry) entry.sig = null;
            if(typeof scheduleTurn === 'function') scheduleTurn(m);
          }
        }
      }
    } catch (_) {}
    // 2）同步子代理运行缓存，保证再次打开详情时直接拿到最新合并记录。
    if(runId){
      try {
        if(typeof getSubagentRunCache === 'function'){
          const cached = getSubagentRunCache(runId);
          if(cached?.run){
            mergeInto(cached.run);
            if(typeof putSubagentRunCache === 'function') putSubagentRunCache(cached.run, cached.version);
          }
        }
      } catch (_) {}
      // 3）若当前正打开该 run 详情抽屉，仅局部刷新详情内容。
      try {
        if(typeof subagentView !== 'undefined' && subagentView && String(subagentView.id) === runId && subagentView.run){
          mergeInto(subagentView.run);
          if(typeof subagentBodyPaintCache !== 'undefined') subagentBodyPaintCache.delete($('subagentBody'));
          if(typeof paintSubagentBody === 'function') paintSubagentBody(subagentView.run);
        }
      } catch (_) {}
    }
    // 4）主对话消息级融合记录：无子代理 run 命中且属于主对话持有者或带消息级 id 时写入消息并局部刷新卡片。
    let matchedMainTurn=false;
    const holderKind=String(msg.holder_kind||record.holder_kind||'').trim();
    const rawMessageId=msg.message_id ?? msg.msg_id ?? record.message_id ?? record.msg_id ?? (holderKind==='main_turn'?msg.holder_id:undefined);
    const messageId=rawMessageId==null?'':String(rawMessageId).trim();
    if(!matchedSubagent && (holderKind==='main_turn' || messageId)){
      try {
        const pools = [state.messages, typeof side !== 'undefined' ? side?.messages : null];
        for(const messages of pools){
          if(!Array.isArray(messages)) continue;
          let target=null;
          if(messageId){
            target=messages.find(m=>m && String(m.id)===messageId && m.role==='assistant')
              || messages.find(m=>m && String(m.id)===messageId)
              || null;
          }
          if(!target && holderKind==='main_turn'){
            for(let i=messages.length-1;i>=0;i--){
              if(messages[i] && messages[i].role==='assistant'){target=messages[i];break;}
            }
          }
          if(!target) continue;
          mergeInto(target);
          target._mergeBusy=false;
          target._lastSubagentVisualSig=undefined;
          matchedMainTurn=true;
          try{
            if(typeof cards!=='undefined' && cards.has(target.id)){
              const entry=cards.get(target.id);if(entry)entry.sig=null;
            }
          }catch(_){}
          try{
            const refreshed=typeof refreshMainTurnMergeCard==='function'?refreshMainTurnMergeCard(target):false;
            if(!refreshed && typeof scheduleTurn==='function') scheduleTurn(target);
          }catch(_){}
          break;
        }
      } catch (_) {}
    }
    // 5）裁决完成或待人工确认时给出轻提示，按记录指纹去重避免多路 WS 重复打扰。
    if(status === 'arbiter_merged' || status === 'conflict_pending'){
      const key = [record.id || msg.merge_id || '', status, record.updated_at || msg.updated_at || '', record.reverted_at || ''].join(':');
      const now = Date.now();
      const last = subagentMergeToastSeen.get(key) || 0;
      if(now - last > 1500){
        subagentMergeToastSeen.set(key, now);
        if(subagentMergeToastSeen.size > 100){
          for(const [k, t] of subagentMergeToastSeen) if(now - t > 10000) subagentMergeToastSeen.delete(k);
        }
        if(typeof showToast === 'function'){
          if(status === 'arbiter_merged'){
            showToast('新 AI 已自动裁决冲突并完成融合');
          }else{
            showToast(matchedMainTurn ? '检测到待决冲突，请在消息融合卡片中确认' : '检测到待决冲突，可在子代理详情中确认');
          }
        }
      }
    }
  }

  // 全局事件也负责已打开会话的轮次能力，侧栏继续沿用原有更新逻辑。
  const applySidebarThreadEvent=applyThreadEvent;
  applyThreadEvent=function(msg){
    if(msg.type==='turn_lock_acquired'){
      if(msg.thread){syncLiveThread(msg.thread);syncBranchThread(msg.thread);}
      // 前台会话由会话连接提示，后台会话仅发送轻量通知，避免重复打扰。
      if(!msg.bypassed && msg.thread_id && msg.thread_id!==state.activeThreadId){
        showToast(`工作区写锁已释放，「${msg.thread?.title || '排队会话'}」已自动开始改动`);
      }
      renderThreads(new Set([msg.thread_id]));
      return;
    }
    if(msg.type==='thread_state' && msg.thread){
      if(msg.title_updated!==true){syncLiveThread(msg.thread);syncBranchThread(msg.thread);}
    }else if(msg.type==='events_snapshot' && !msg.unchanged){
      for(const thread of msg.threads||[]){syncLiveThread(thread);syncBranchThread(thread);}
    }
    applySidebarThreadEvent(msg);
  };

  // 真实提问轨迹覆盖本地兜底后，即使正文指纹未变也必须立即收敛卡片。
  function pruneAnsweredQuestionFallback(m) {
    if (typeof pruneInlineAnsweredQuestions !== 'function' || !pruneInlineAnsweredQuestions(m)) return false;
    if (cards.has(m.id)) cards.get(m.id).sig = null;
    return true;
  }
  function connectThreadWs(tid, version, liveStamp) {
    if (state.threadWs) {
      try { state.threadWs.close(); } catch (_) {}
      state.threadWs = null;
    }
    if (!tid) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const stampQuery = validVersion(version) ? '&known_version='+version : (validVersion(liveStamp) ? '&live_stamp='+liveStamp : '');
    const ws = new WebSocket(`${proto}//${location.host}/ws/threads/${encodeURIComponent(tid)}?page=1&slim=1${stampQuery}`);
    state.threadWs = ws;
    reconnectOnClose(ws,'threadWs',tid,'activeThreadId',connectThreadWs);

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if(state.threadWs!==ws || tid!==state.activeThreadId) return;
      if (msg.type === 'browser_preview_update') {
        if (typeof window !== 'undefined') {
          try { window.TailAIBrowserPreview?.handleWsEvent?.(msg); } catch (_) {}
        }
        return;
      }
      if (msg.type === 'subagent_merge_updated') {
        handleSubagentMergeUpdated(msg);
        return;
      }
      if (msg.type === 'turn_isolation_active') {
        handleTurnIsolationActive(msg);
        return;
      }
      if (msg.type === 'workspace_merge_policy_updated') {
        handleWorkspaceMergePolicyUpdated(msg);
        return;
      }
      if(msg.type==='slot_redirect' && msg.thread_id===state.activeThreadId){
        retryDelays.threadWs=120;
        connectThreadWs(tid);
        return;
      }
      retryDelays.threadWs=1000;
      if(msg.type==='snapshot' && msg.unchanged){
        const okVer=validVersion(version)&&msg.version===version;
        const okLive=validVersion(liveStamp)&&msg.live_stamp===liveStamp;
        if(!okVer && !okLive)connectThreadWs(tid);
        return;
      }
      if (msg.type === 'snapshot' && msg.thread && msg.thread.id === state.activeThreadId) {
        // 建连/重连快照可能缺接力字段，先用活动态与侧栏行补齐，避免横条被旧槽快照清掉。
        const current=state.activeThread, row=state.threads.find(item=>item.id===state.activeThreadId);
        for(const key of ['waiting_relay','push_when_done']){
          if(Object.hasOwn(msg.thread,key)) continue;
          if(current && Object.hasOwn(current,key)) msg.thread[key]=current[key];
          else if(row && Object.hasOwn(row,key)) msg.thread[key]=row[key];
        }
        state.compactEvents=msg.compact_events||[];state.compactionStatus=msg.compaction_status??null;syncCompactThread(msg.thread);
        // 快照与增量共用标题同步入口，重连后也能补齐标题来源与浏览器标题。
        syncLiveThread(msg.thread);
        applyQueueThread(msg.thread);
        resetHistory(msg);state.messages=mergeLiveMessages(msg.messages||[],state.messages,true);
        const snapshotPath='/api/threads/'+encodeURIComponent(tid);
        const sameRendered=validVersion(msg.version)&&renderedPath===snapshotPath&&renderedVersion===msg.version;
        if(!sameRendered){
          renderStream();
          renderedPath=snapshotPath;
          renderedVersion=validVersion(msg.version)?msg.version:'';
        }
        renderedSignature=currentConversationSignature();
        syncControlsUI();
        scrollBottom();
        // 建连与重连快照可能补回丢失的插话终态，对仍等待的回执补查一次。
        void reconcileWaitingSteerInstructions(tid);
      } else if (msg.type === 'thread_state' && msg.thread?.id === tid) {
        syncLiveThread(msg.thread);
      } else if(['compact_started','compact_progress','compact_done'].includes(msg.type)){
        if(msg.type==='compact_done')handleCompactResult(msg.thread,{...msg.result,
          compaction_status:Object.hasOwn(msg,'compaction_status')?msg.compaction_status:msg.result?.compaction_status});
        else setCompactState(tid,msg.compacting_meta);
        renderThreads();renderStream();scrollBottom();
      } else if (msg.type === 'queue_updated') {
        const queued=msg.queued_turns || [];
        applyQueueThread({...state.activeThread,id:tid,queued_turns:queued,queued_count:queued.length,queue_paused:Boolean(msg.queue_paused)});
      } else if (msg.type === 'turn_instructions') {
        const m=state.messages.find(x=>x.id===msg.message_id);if(m){
          // 服务端快照尚未包含的乐观项继续保留；相同标识以服务端状态为准。
          const serverIds=new Set((msg.instructions||[]).map(item=>String(item.id)));
          const pending=(m.instructions||[]).filter(item=>item?.optimistic && !serverIds.has(String(item.id)));
          m.instructions=[...(msg.instructions||[]),...pending];
          if(msg.stage_metrics){m.stage_metrics=msg.stage_metrics;stageCache.delete(m);}
          if(cards.has(m.id))cards.get(m.id).sig=null;renderStream();
        }
        // 终态事件必须先于迟到快照清理等待定时器， accepted/failed 不再继续轮询。
        for(const item of msg.instructions||[])applySteerInstructionReceipt(tid,msg.message_id,item,null,false);
      } else if (msg.type === 'queued_turn_started') {
        applyQueueThread(msg.thread || state.activeThread); mergeTurn(msg);
      } else if (msg.type === 'turn_question' && msg.thread_id === state.activeThreadId) {
        // 提问可能携带新轮次消息，立即淘汰旧详情快照，避免切走再点回时重放只有第一轮的旧内容。
        if (typeof evictDetailCache === 'function') evictDetailCache('/api/threads/' + encodeURIComponent(state.activeThreadId));
        const previousPending = state.activeThread?.pending_question || null;
        const awaiting = Boolean(msg.awaiting_input && msg.pending_question);
        const pending = awaiting ? msg.pending_question : null;
        const eventAction = String(msg.event || msg.action || '').toLowerCase();
        const questionState = questionStateFromThread({...msg, awaiting_input: awaiting});
        // 专属连接携带选项全文，活动视图与侧栏行同步后立即可见内联提问卡片。
        if (state.activeThread) Object.assign(state.activeThread, applyThreadQuestionState(state.activeThread, questionState));
        const row = state.threads.find(item => item.id === tid);
        if (row) Object.assign(row, applyThreadQuestionState(row, questionState));
        const targetPending = pending || previousPending;
        const ownerMsg = findQuestionOwnerMessage(state.messages, targetPending);
        if (pending && ownerMsg) {
          if (ownerMsg.trace_deferred) {
            ownerMsg._pendingTraceReadRequested = true;
            ownerMsg._traceReadRequested = true;
            void readTrace(ownerMsg);
          }
          const entry = cards.get(ownerMsg.id);
          if (entry) entry.sig = null;
          const ownerIndex = state.messages.indexOf(ownerMsg);
          if (ownerIndex >= 0) updateCard(ownerMsg, ownerIndex);
        } else if (pending && !ownerMsg && !loadingConversation && typeof selectThread === 'function') {
          // 新 assistant 尚未合并进消息列表时只保留待回答状态，静默拉取详情，等真实卡片到达后自动挂载定位。
          void selectThread(state.activeThreadId, false).catch(() => {});
        } else if (!pending && previousPending && ownerMsg) {
          // 回答/跳过/取消后立即把归属消息的提问工具归档为已回答卡片，解除思考框强制展开。
          const resolution = resolveQuestionResolution(previousPending, {action: eventAction, payload: msg});
          applyQuestionResolutionToMessage(ownerMsg, previousPending, resolution);
          const entry = cards.get(ownerMsg.id);
          if (entry) entry.sig = null;
          const ownerIndex = state.messages.indexOf(ownerMsg);
          if (ownerIndex >= 0) updateCard(ownerMsg, ownerIndex);
        }
        renderThreads(new Set([tid]));
        syncComposerActions();
        if (pending) {
          const liveMsg = state.messages.findLast(item => item.role === 'assistant' && item.status === 'streaming');
          if (liveMsg && liveMsg !== ownerMsg) scheduleTurn(liveMsg);
          if (follow && typeof scrollBottom === 'function') scrollBottom();
        }
        if (typeof window !== 'undefined' && typeof window.TailAIInteractiveQuestions?.refreshLocator === 'function') {
          try { window.TailAIInteractiveQuestions.refreshLocator(); } catch (_) {}
        }
      } else if (msg.type === 'turn_started' && msg.thread_id === state.activeThreadId) {
        if(state.activeThread) applyQueueThread(threadAfterTurnEvent(state.activeThread,msg));
        const m = state.messages.find((x) => x.id === msg.message_id)
          || state.messages.findLast((x) => x.role === 'assistant' && x.status === 'streaming' && String(x.id).startsWith('tmp'));
        if (m) {
          m._promptDispatched = true;
          if (cards.has(m.id)) cards.get(m.id).sig = null;
          m.exit_ip = msg.exit_ip || m.exit_ip;
          m.handoff_from = msg.handoff_from || m.handoff_from;
        }
        renderStream();
        // 新轮次开始会追加消息卡片，跟随态下立即补一次贴底。
        if (follow && typeof scrollBottom === 'function') scrollBottom();
      } else if (msg.type === 'turn_lock_waiting' && msg.thread_id === state.activeThreadId) {
        const m = state.messages.find(x => x.id === msg.message_id)
          || state.messages.findLast(x => x.role === 'assistant' && x.status === 'streaming' && String(x.id).startsWith('tmp'));
        if (m) {
          m.stage_metrics = { ...(m.stage_metrics || {}), lock_queue: { waiting: true, holders: msg.holders || '', overlaps: msg.overlaps || '', started_at: msg.started_at || 0 } };
          stageCache.delete(m);
          if (cards.has(m.id)) cards.get(m.id).sig = null;
        }
        if (state.activeThread) {
          state.activeThread.waiting_lock = true;
          state.activeThread.waiting_lock_info = { holders: msg.holders || '', overlaps: msg.overlaps || '', message_id: msg.message_id, started_at: msg.started_at || 0 };
          // 侧栏行取自会话集合，与活动会话同步后才能立即切为静态等锁标识。
          const row=state.threads.find(item=>item.id===tid);
          if(row)Object.assign(row,{waiting_lock:true,waiting_lock_info:state.activeThread.waiting_lock_info});
        }
        renderThreads(new Set([tid]));renderStream();
      } else if (msg.type === 'turn_lock_acquired' && msg.thread_id === state.activeThreadId) {
        const m = state.messages.find(x => x.id === msg.message_id)
          || state.messages.findLast(x => x.role === 'assistant' && x.status === 'streaming' && String(x.id).startsWith('tmp'));
        if (m) {
          const prevHolders = m.stage_metrics?.lock_queue?.holders || '';
          m.stage_metrics = { ...(m.stage_metrics || {}), lock_queue: { waiting: false, holders: prevHolders, waited_ms: Number(msg.waited_ms || 0), bypassed: Boolean(msg.bypassed) } };
          stageCache.delete(m);
          if (cards.has(m.id)) cards.get(m.id).sig = null;
        }
        if (state.activeThread) {
          state.activeThread.waiting_lock = false;
          state.activeThread.waiting_lock_info = null;
          const row=state.threads.find(item=>item.id===tid);
          if(row)Object.assign(row,{waiting_lock:false,waiting_lock_info:null});
        }
        renderThreads(new Set([tid]));renderStream();
        showToast(msg.bypassed ? '已跳过等锁，开始执行' : '前序任务已结束释放写锁，开始执行改动');
      } else if (msg.type === 'turn_lock_concurrent' && msg.thread_id === state.activeThreadId) {
        const m = state.messages.find(x => x.id === msg.message_id)
          || state.messages.findLast(x => x.role === 'assistant' && x.status === 'streaming' && String(x.id).startsWith('tmp'));
        if (m) {
          m.stage_metrics = { ...(m.stage_metrics || {}), lock_queue: { waiting: false, concurrent: true, holders: msg.holders || '', overlaps: msg.overlaps || '' } };
          stageCache.delete(m);
          if (cards.has(m.id)) cards.get(m.id).sig = null;
        }
        renderStream();
      } else if (msg.type === 'turn_account_switched' && msg.thread_id === state.activeThreadId) {
        // 运行中自动切号：写入阶段指标后强制刷新该卡片，让切号提示条即时出现
        const m = state.messages.find(x => x.id === msg.message_id);
        if (m) {
          const prevSwitches = Array.isArray(m.stage_metrics?.account_switches) ? m.stage_metrics.account_switches : [];
          m.stage_metrics = { ...(m.stage_metrics || {}),
            account_switches: Array.isArray(msg.account_switches) ? msg.account_switches : [...prevSwitches,
              { from_account: msg.from_account, from_label: msg.from_label, to_account: msg.to_account, to_label: msg.to_label, model: msg.model, trigger: msg.trigger || 'runtime' }],
            account_id: msg.to_account || m.stage_metrics?.account_id,
            account_label: msg.to_label || m.stage_metrics?.account_label };
          stageCache.delete(m);
          if (cards.has(m.id)) cards.get(m.id).sig = null;
          scheduleTurn(m);
        }
        const swList = Array.isArray(msg.account_switches) && msg.account_switches.length
          ? msg.account_switches
          : [{ from_label: msg.from_label, from_account: msg.from_account, to_label: msg.to_label, to_account: msg.to_account, trigger: msg.trigger, reason: msg.reason }];
        const lastSw = swList[swList.length - 1] || {};
        const switchReason = [msg.reason, msg.error_text, msg.trigger, lastSw.reason, lastSw.trigger].filter(Boolean).join(' ');
        if (isRateLimitText(switchReason)) {
          const fromLabel = String(msg.from_label || lastSw.from_label || msg.from_account || lastSw.from_account || '原账号');
          const toLabel = String(msg.to_label || lastSw.to_label || msg.to_account || lastSw.to_account || '备用账号');
          const resetText = extractRateLimitResetText(switchReason);
          const detail = /\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]*limit|too many requests|频率限制|限流/i.test(switchReason)
            ? '触发 429 限流' : '触发限流/额度耗尽';
          const text = `账号「${fromLabel}」${detail}，已自动切换至「${toLabel}」${resetText ? `（预计 ${resetText} 重置）` : ''}`;
          notifyRateLimitToast(`acct-switch:${msg.thread_id || ''}:${msg.message_id ?? ''}:${msg.to_account || lastSw.to_account || ''}`, text);
        }
      } else if ((msg.type === 'turn_update' || msg.type === 'turn_heartbeat' || msg.type === 'turn_telemetry') && msg.thread_id === state.activeThreadId) {
        const heartbeat=msg.type==='turn_heartbeat';
        const m=state.messages.find(x=>x.id===msg.message_id)
          || state.messages.findLast(x=>x.role==='assistant' && x.status==='streaming' && (heartbeat || String(x.id).startsWith('tmp')));
        const metrics=msg.telemetry?.stage_metrics||msg.telemetry;
        const acp=metrics?.agy_usage_scope==='prompt'||m?.stage_metrics?.agy_usage_scope==='prompt';
        if(m?.status==='cancelled'||(acp&&((m?.id!==msg.message_id&&!String(m?.id).startsWith('tmp'))||finishedAgyTurn(m))))return;
        // 终态之后的流式进度属于迟到帧，不能重开思考框或改写最终正文。
        if (isTerminalMessageStatus(m?.status)) return;
        if (m) {
          const update=applyTurnUpdateToMessage(m,msg,{heartbeat});
          if(update.ignored)return;
          // 分发标记仅在首次由假变真时触发刷新，后续重复心跳不得击穿正文快速通道。
          if(update.promptDispatchedChanged&&cards.has(m.id))cards.get(m.id).sig=null;
          if(update.lockQueueChanged){
            stageCache.delete(m);
            if(cards.has(m.id))cards.get(m.id).sig=null;
          }
          if(update.shouldSchedule)scheduleTurn(m);
          else syncHeartbeatSubagentStats(m,msg,update);
          // 流式进度里的 Token/费用变化同样需要同步统计脏标记，并在面板打开时节流静默刷新。
          if(update.usageChanged){
            state.usageStale = true;
            state.usageAnalyticsStale = true;
            if (usageVisible() && (state.usageTab === 'analytics' || usageBody()?.querySelector?.('[data-usage-workbench]'))) {
              if (typeof scheduleUsageAnalyticsRefresh === 'function') scheduleUsageAnalyticsRefresh();
            }
          }
        }
        if (m || heartbeat) {
          if (typeof syncStreamingMeters === 'function') syncStreamingMeters(); else syncControlsUI();
        }
      } else if (msg.type === 'turn_done' && msg.thread_id === state.activeThreadId) {
        // 回合结束时可能没有单独的指令终态事件，立即释放该轮全部对账定时器。
        clearSteerReceiptPoll(tid,msg.message_id);
        // 兜底提问随轮次结束产生，先写入待回答状态，再继续原有完成与收件箱流程。
        const prevPending = state.activeThread?.pending_question || null;
        if (msg.thread && state.activeThread) {
          const incoming = msg.thread;
          const hasQuestionFields = Object.hasOwn(incoming, 'awaiting_input') || Object.hasOwn(incoming, 'pending_question');
          if (hasQuestionFields) {
            const questionState = questionStateFromThread({...incoming, awaiting_input: Boolean(incoming.pending_question)});
            Object.assign(state.activeThread, incoming, applyThreadQuestionState(state.activeThread, questionState));
            const row = state.threads.find(item => item.id === tid);
            if (row) Object.assign(row, incoming, applyThreadQuestionState(row, questionState));
            if (!questionState.pending_question && prevPending) {
              const owner = findQuestionOwnerMessage(state.messages, prevPending);
              if (owner) {
                const resolution = resolveQuestionResolution(prevPending, {action: 'answer'});
                applyQuestionResolutionToMessage(owner, prevPending, resolution);
                const entry = cards.get(owner.id);
                if (entry) entry.sig = null;
                const ownerIndex = state.messages.indexOf(owner);
                if (ownerIndex >= 0) updateCard(owner, ownerIndex);
              }
            }
            syncComposerActions();
            if (typeof window !== 'undefined' && typeof window.TailAIInteractiveQuestions?.refreshLocator === 'function') {
              try { window.TailAIInteractiveQuestions.refreshLocator(); } catch (_) {}
            }
          } else if (incoming.awaiting_input || incoming.pending_question) {
            const questionState = questionStateFromThread(incoming);
            Object.assign(state.activeThread, incoming, applyThreadQuestionState(state.activeThread, questionState));
            const row = state.threads.find(item => item.id === tid);
            if (row) Object.assign(row, incoming, applyThreadQuestionState(row, questionState));
            syncComposerActions();
          }
        }
        const finished=state.messages.find(item=>item.id===msg.message_id);
        // turn_done 已携带前置合成后的完整终态正文：后台标签页或待发队列连跑跳过 selectThread
        // 重拉时，也在 notifyInbox 与 scheduleTurn 之前立即同步 finished.content，
        // 避免主气泡滞留仅含流式尾段的瞬态正文、确认前说明无法与终态合并展示。
        if(finished && typeof msg.content === "string") finished.content = msg.content;
        const next=state.activeThread && threadAfterTurnEvent(state.activeThread,msg);
        const row={...state.threads.find(item=>item.id===tid),...state.activeThread,...msg.thread};
        // 优先沿用线程自身的末条消息编号，确保跨设备通知 tag 与后端 dedup_token 对齐。
        const stableLastMsgId=msg.thread?.last_msg_id??msg.message_id??row.last_msg_id;
        const nativeNotified=notifyInbox({...row,id:tid,running:msg.thread?.running??false,last_status:msg.status,last_msg_id:stableLastMsgId,
          last_preview:finished?.content||row.last_preview,error_text:msg.error_text||finished?.error_text},msg.status)===true;
        if (typeof window !== 'undefined' && msg.status !== 'cancelled' && !nativeNotified) {
          try {
            const nativeTitle = String(msg.thread?.title || state.activeThread?.title || row.title || '会话');
            const nativeBody = String(msg.error_text || finished?.content || row.last_preview || '').trim().slice(0, 160);
            window.TailAINativeBridge?.notifyNativeWorkEvent?.({
              kind: 'turn_done',
              threadId: tid,
              title: `${nativeTitle} · 已完成`,
              body: nativeBody || '本轮任务已完成',
              id: `turn-done:${tid}:${msg.message_id ?? ''}`
            });
          } catch (_) {}
        }
        if(finished){
          pruneAnsweredQuestionFallback(finished);
          if(msg.error_text)finished.error_text = msg.error_text;finished.status = msg.status || "done";scheduleTurn(finished, true);
        }
        const doneErrorText = String(msg.error_text || finished?.error_text || '');
        if (isRateLimitText(doneErrorText)) {
          const resetText = extractRateLimitResetText(doneErrorText);
          notifyRateLimitToast(`turn-done:${msg.thread_id || ''}:${msg.message_id ?? ''}`, `接口触发 429 限流/额度耗尽${resetText ? `（预计 ${resetText} 重置）` : ''}，可在账号设置中切换备用账号后重试`);
        }
        if(next && next!==state.activeThread) applyQueueThread(next);
        if(msg.message_id===interruptingTurnId || (next?.running && next.active_turn_id!==msg.message_id)) return;
        refreshSlashDirectory(true);
        scheduleDiff(true);
        state.usageStale = true;
        state.usageAnalyticsStale = true;
        if (usageVisible() && (state.usageTab === 'analytics' || usageBody()?.querySelector?.('[data-usage-workbench]'))) {
          if (typeof scheduleUsageAnalyticsRefresh === 'function') {
            scheduleUsageAnalyticsRefresh();
          } else {
            state.usageAnalyticsStale = false;
            if (typeof refreshUsageAnalyticsOnly === 'function') void refreshUsageAnalyticsOnly();
            else if (typeof refreshUsageView === 'function') void refreshUsageView(true, false, false);
          }
        }
        if(visiblePage())await selectThread(state.activeThreadId, false);
        else state.hiddenFinishedId=msg.thread_id;
      }
    };
  }

  function closePcSessionWs() {
    if (state.pcWs) {
      try { state.pcWs.close(); } catch (_) {}
      state.pcWs = null;
    }
  }

  function connectPcSessionWs(sid, version) {
    closePcSessionWs();
    if (!sid) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/pc-sessions/${encodeURIComponent(sid)}?page=1&slim=1${validVersion(version)?'&known_version='+version:''}`);
    state.pcWs = ws;
    reconnectOnClose(ws,'pcWs',sid,'activePcSessionId',connectPcSessionWs);
    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if(state.pcWs!==ws) return;
      retryDelays.pcWs=1000;
      if(msg.type==='snapshot' && msg.unchanged){if(!validVersion(version)||msg.version!==version)connectPcSessionWs(sid);return;}
      if (msg.type === 'snapshot' && msg.session && msg.session.id === state.activePcSessionId) {
        const liveStreaming = new Map((state.messages || []).filter(item => item.status === 'streaming').map(item => [item.id, item]));
        state.activePcSession = msg.session;
        resetHistory(msg);
        state.messages = (msg.messages || []).map(snapshotMessage => {
          const live = liveStreaming.get(snapshotMessage.id);
          if (!live) return snapshotMessage;
          let merged = snapshotMessage;
          const liveThinking = live.thinking, snapshotThinking = snapshotMessage.thinking;
          // 同 ID 流式消息重连时，较短快照不能冲短已展示的思考区。
          if (liveThinking && (snapshotThinking == null || snapshotThinking.length < liveThinking.length)) {
            merged = {...merged, thinking:liveThinking};
          }
          const prevSm = live.stage_metrics;
          if (prevSm && Array.isArray(prevSm.trace_stream) && prevSm.trace_stream.length) {
            const nextSm = snapshotMessage.stage_metrics ?? {trace_stream:undefined};
            let mergedSm = preserveTraceStreamFullText(nextSm, prevSm);
            const mergedTrace = mergedSm?.trace_stream;
            // 空数组或无交集的过期短快照也已被同 ID 流式消息身份确认，不能冲掉较长 live 轨迹。
            if (Array.isArray(mergedTrace) && mergedTrace.length < prevSm.trace_stream.length) {
              mergedSm = {...mergedSm, trace_stream:prevSm.trace_stream};
            }
            if (mergedSm !== snapshotMessage.stage_metrics) merged = {...merged, stage_metrics:mergedSm};
          }
          return merged;
        });
        if (msg.host) state.pcHosts = [msg.host, ...state.pcHosts.filter((h) => h.host_id !== msg.host.host_id)];
        const snapshotPath='/api/pc/sessions/'+encodeURIComponent(state.activePcSessionId);
        const sameRendered=validVersion(msg.version)&&renderedPath===snapshotPath&&renderedVersion===msg.version;
        if(!sameRendered){
          renderStream();
          renderedPath=snapshotPath;
          renderedVersion=validVersion(msg.version)?msg.version:'';
        }
        renderedSignature=currentConversationSignature();
        syncControlsUI();
        scrollBottom();
      } else if (msg.type === 'queue_updated') {
        Object.assign(state.activePcSession,msg);renderQueueTray();
      } else if (msg.type === 'error') { showToast(msg.message);
      } else if (msg.type === 'turn_started' && msg.session_id === state.activePcSessionId) {
        const row=state.pcSessions.find(item=>item.id===msg.session_id);
        if(row){row.running=true;row.taskRun=row.last_started_at=Date.now()/1000;state.pcUnreadDone.delete(row.id);renderThreads();}
        if (state.activePcSession) Object.assign(state.activePcSession,{running:true,active_turn_id:msg.active_turn_id});
        if(msg.assistant_message)mergeTurn(msg);
        renderStream();
      } else if ((msg.type === 'turn_update' || msg.type === 'turn_heartbeat' || msg.type === 'turn_telemetry') && msg.session_id === state.activePcSessionId) {
        const heartbeat=msg.type==='turn_heartbeat';
        const m = state.messages.find((x) => x.id === msg.message_id);
        if (m) {
          // PC 会话与线程共用同一展示指纹，纯计时心跳同样不能触发整卡重绘。
          if (isTerminalMessageStatus(m.status)) return;
          const update=applyTurnUpdateToMessage(m,msg,{heartbeat});
          if(update.ignored)return;
          if(update.promptDispatchedChanged&&cards.has(m.id))cards.get(m.id).sig=null;
          if(update.lockQueueChanged){
            stageCache.delete(m);
            if(cards.has(m.id))cards.get(m.id).sig=null;
          }
          if(update.shouldSchedule)scheduleTurn(m);
          else syncHeartbeatSubagentStats(m,msg,update);
          if (typeof syncStreamingMeters === 'function') syncStreamingMeters(); else syncControlsUI();
        }
      } else if (msg.type === 'turn_done' && msg.session_id === state.activePcSessionId) {
        const finished=state.messages.findLast(item=>item.role==='assistant' && item.status==='streaming');
        const listRow=state.pcSessions.find(item=>item.id===sid);
        const row=listRow||state.activePcSession;
        const status=msg.status || (msg.ok===false?'error':'done');
        const ended={...pcCompletionTiming(row),running:false,last_status:status};
        // 与列表刷新共用同一完成 token 与原生事件 id，避免时间戳差异导致二次弹窗。
        const completionToken=pcCompletionToken(row)||pcCompletionToken(state.activePcSession);
        let nativeNotified=false;
        if(status!=='cancelled' && (row?.last_status!=='cancelled'||row.running)){
          nativeNotified=notifyInbox({...state.activePcSession,...row,id:sid,running:false,last_status:status,
            taskRun:row?.taskRun??row?.last_started_at??row?.source_updated_at??state.activePcSession?.taskRun??state.activePcSession?.last_started_at??state.activePcSession?.source_updated_at,
            last_preview:finished?.content||row?.last_preview,error_text:msg.error_text},status,'pc')===true;
        }
        if (typeof window !== 'undefined' && status !== 'cancelled' && !nativeNotified) {
          try {
            const nativeTitle = String(state.activePcSession?.title || row?.title || listRow?.title || '本机会话');
            const nativeBody = String(msg.error_text || finished?.content || row?.last_preview || '').trim().slice(0, 160);
            window.TailAINativeBridge?.notifyNativeWorkEvent?.({
              kind: 'turn_done',
              threadId: sid,
              title: `${nativeTitle} · 已完成`,
              body: nativeBody || '本轮任务已完成',
              id: `turn-done:pc:${sid}:${completionToken}`
            });
          } catch (_) {}
        }
        if(listRow){
          if (listRow.running) {
            retainFinishedPcRow(listRow);
            if (!visiblePage() && status !== 'cancelled') state.pcUnreadDone.set(sid, isUnsuccessful(ended) ? 2 : 1);
          }
          Object.assign(listRow,ended);
          renderThreads();
        }
        if(finished){pruneAnsweredQuestionFallback(finished);finished.status=status;if(msg.error_text)finished.error_text=msg.error_text;scheduleTurn(finished,true);}
        const pcDoneErrorText = String(msg.error_text || finished?.error_text || '');
        if (isRateLimitText(pcDoneErrorText)) {
          const resetText = extractRateLimitResetText(pcDoneErrorText);
          notifyRateLimitToast(`turn-done:${msg.session_id || sid || ''}:${msg.message_id ?? ''}`, `接口触发 429 限流/额度耗尽${resetText ? `（预计 ${resetText} 重置）` : ''}，可在账号设置中切换备用账号后重试`);
        }
        refreshSlashDirectory(true);
        await selectPcSession(sid, false);
        await refreshPcSessions(false);
      }
    };
  }

  // 剥离自动生成标题开头的冗余品牌前缀（如 “CrewDeck Hub ”、“TailAI Hub：”）。
  // 循环处理连续前缀；若剥离后有效字符不足 2 个，则保留剥离前文本，避免纯品牌标题被清空。
  function stripRedundantTitlePrefix(title) {
    const prefixRe = /^(?:crewdeck(?:[\s\-_]*hub)?|tailai(?:[\s\-_]*hub)?)(?:[\s\-_]*(?:工作台|项目|应用))?(?:[\s:：\-—–/·|]+|的(?=\s*[\p{L}\p{N}]))/iu;
    const brandOnlyRe = /^(?:crewdeck(?:[\s\-_]*hub)?|tailai(?:[\s\-_]*hub)?)(?:[\s\-_]*(?:工作台|项目|应用))?$/iu;
    let current = String(title ?? '').trim();
    while (current) {
      // 纯品牌名（如 “CrewDeck Hub”）不剥离，避免正则回溯后只剩 “Hub”。
      if (brandOnlyRe.test(current)) break;
      const stripped = current.replace(prefixRe, '').trim();
      if (stripped === current) break;
      // 兼容 “CrewDeck Hub 的蓝绿发布” 这类空格后再接 “的” 的写法。
      const normalized = stripped.replace(/^的(?=\s*[\p{L}\p{N}])/u, '').trim();
      const candidate = normalized || stripped;
      if ((candidate.match(/[\p{L}\p{N}]/gu) || []).length < 2) break;
      current = candidate;
    }
    return current;
  }

  function cleanSessionTitle(title, fallback = '未命名会话', options = null) {
    const cleaned = String(title ?? '').replace(/^(?:\s*@\[Quote\])+\s*/i, '').trim();
    if (!cleaned) return fallback;
    // 手动命名或显式要求保留品牌词时，不改写展示文本。
    if (options && (options.preserveBrand || options.titleSource === 'manual')) return cleaned;
    return stripRedundantTitlePrefix(cleaned) || fallback;
  }

  function pcCompletionTiming(row, endedAt = Date.now()/1000) {
    const startedAt = positive(row?.last_started_at);
    return {last_done_at: endedAt, last_duration_ms: startedAt ? Math.max(0, Math.round((endedAt-startedAt)*1000)) : 0};
  }
  // 统一本机会话一次完成的去重 token，实时结束事件与列表刷新均以此对齐。
  function pcCompletionToken(row) {
    const token = row?.taskRun ?? row?.last_started_at ?? row?.source_updated_at;
    return token == null ? '' : String(token);
  }
  function retainFinishedPcRow(session) {
    if (!runningOnly || quickFilterScope !== 'pc') return;
    const key = quickFilterKey(session, true);
    if (!runningViewOrder.has(key)) runningViewOrder.set(key, false);
  }
  function applyPcSessionList(sessions) {
    const previous = new Map(state.pcSessions.map(item => [item.id, item]));
    for (const session of sessions) {
      const prev = previous.get(session.id);
      if (session.running) {
        session.last_started_at ||= (prev?.running && prev.last_started_at) || session.source_updated_at || Date.now()/1000;
        session.taskRun = session.last_started_at;
        state.pcUnreadDone.delete(session.id);
        continue;
      }
      session.taskRun = prev?.taskRun ?? prev?.last_started_at ?? prev?.source_updated_at;
      if (prev?.running) {
        retainFinishedPcRow(session);
        const updatedAt = positive(session.source_updated_at || session.updated_at);
        const timing = pcCompletionTiming(prev, updatedAt > positive(prev.last_started_at) ? updatedAt : undefined);
        if (!(state.activePcSessionId === session.id && visiblePage())) state.pcUnreadDone.set(session.id, isUnsuccessful(session) ? 2 : 1);
        if (session.last_status !== 'cancelled') {
          const completionToken=pcCompletionToken(session);
          const nativeNotified=notifyInbox(session, isUnsuccessful(session) ? session.last_status : 'done', 'pc')===true;
          if (typeof window !== 'undefined' && !nativeNotified) {
            try {
              const nativeTitle = String(session.title || '本机会话');
              const nativeBody = String(session.last_preview || session.last_summary || '').trim().slice(0, 160);
              window.TailAINativeBridge?.notifyNativeWorkEvent?.({
                kind: 'turn_done',
                threadId: session.id,
                title: `${nativeTitle} · 已完成`,
                body: nativeBody || '本轮任务已完成',
                id: `turn-done:pc:${session.id}:${completionToken}`
              });
            } catch (_) {}
          }
        }
        session.last_done_at ||= timing.last_done_at;
        session.last_duration_ms ??= timing.last_duration_ms;
      } else if (prev) {
        // 旧版列表不返回结束字段，保留上一轮已从实时事件得知的状态与耗时。
        for (const key of ['last_status', 'last_done_at', 'last_duration_ms']) {
          if (session[key] == null && prev[key] != null) session[key] = prev[key];
        }
      }
    }
    state.pcSessions = sessions;
  }
  let pcListRequest;
  function refreshPcSessions(showError=false,silent=false){return pcListRequest ||= fetchPcSessions(showError,silent).finally(()=>{pcListRequest=null;});}
  async function fetchPcSessions(showError,silent=false) {
    try {
      const data = await apiFetch('/api/pc/sessions?limit=150', {silent});
      state.pcHosts = data.hosts || [];
      applyPcSessionList(data.sessions || []);
      state.pcSessionsLoaded=true;state.pcSessionsDeferred=false;
      state.pcSessionCount=data.session_count ?? data.hosts?.reduce((sum,h)=>sum+(h.session_count||0),0) ?? state.pcSessions.length;
      if(state.sideScope==='pc'||effectiveSidebarGroupBy()==='env')renderThreads();else syncPcStatusUI();
      syncControlsUI();
    } catch (err) {
      if (showError) showToast(err.message || '刷新本机会话失败');
    }
  }

  async function triggerPcSyncNow({ silent = false, refreshActive = true } = {}) {
    if (state.pcSyncInFlight) return null;
    state.pcSyncInFlight = true;
    const topBtn = $('topPcPullBtn');
    const topLbl = $('topPcPullLabel');
    const miniBtn = $('pcRefreshBtn');
    if (!silent && topBtn) {topBtn.classList.add('is-busy');topBtn.title='正在拉取本机会话…';topBtn.setAttribute('aria-busy','true');}
    if (!silent && miniBtn) miniBtn.classList.add('is-busy');
    if (topLbl && !silent) topLbl.textContent = '拉取中…';

    try {
      const host = primaryPcHost();
      const res = await apiFetch('/api/pc/sync-now', {
        method: 'POST', silent: Boolean(silent),
        body: JSON.stringify({ host_id: host ? host.host_id : '' })
      });
      if (res.hosts) state.pcHosts = res.hosts;
      if (res.sessions && !state.pcSessionsDeferred) applyPcSessionList(res.sessions);
      state.pcSessionCount=res.session_count ?? res.hosts?.reduce((sum,h)=>sum+(h.session_count||0),0) ?? state.pcSessionCount;
      if(state.sideScope==='pc'){renderThreads();syncControlsUI();}else syncPcStatusUI();

      if (refreshActive && state.activePcSessionId && !state.activePcSession?.running) {
        const det = await apiFetch(`/api/pc/sessions/${encodeURIComponent(state.activePcSessionId)}`).catch(() => null);
        if (det && det.session) {
          state.activePcSession = det.session;
          state.messages = det.messages || [];
          renderStream();
          // 本机同步拉回新消息后，跟随态立即贴底，避免停在旧位置。
          if (follow && typeof scrollBottom === 'function') scrollBottom();
          syncControlsUI();
        }
      }

      if (topLbl) {
        if (!res.online) {
          topLbl.textContent = silent ? '拉取本机' : '本机离线';
        } else if (Number(res.synced || 0) > 0) {
          topLbl.textContent = `已拉取 +${res.synced}`;
        } else {
          topLbl.textContent = silent ? '拉取本机' : '已是最新';
        }
        if (topLbl.textContent !== '拉取本机') {
          setTimeout(() => {
            if ($('topPcPullLabel') && !state.pcSyncInFlight) $('topPcPullLabel').textContent = '拉取本机';
          }, 2200);
        }
      }
      return res;
    } catch (err) {
      if (!silent && topLbl) {
        topLbl.textContent = '拉取失败';
        setTimeout(() => {
          if ($('topPcPullLabel') && !state.pcSyncInFlight) $('topPcPullLabel').textContent = '拉取本机';
        }, 2200);
      }
      return null;
    } finally {
      state.pcSyncInFlight = false;
      if(topBtn){topBtn.title=topLbl?.textContent||'拉取本机会话';topBtn.setAttribute('aria-busy','false');}
      if (topBtn) topBtn.classList.remove('is-busy');
      if (miniBtn) miniBtn.classList.remove('is-busy');
    }
  }

  function selectPcSession(sid,reconnect=true){
    if(sid!==state.activePcSessionId)clearSteerReceiptPolls();
    return selectConversation(sid,true,reconnect,loadPcSession);
  }
  async function loadPcSession(sid, reconnect) {
    if (visiblePage()) clearPcSessionUnread(sid);
    if (state.threadWs) {
      try { state.threadWs.close(); } catch (_) {}
      state.threadWs = null;
    }
    const epoch=reconnect?beginSelection(sid,true):navigation;
    const path=`/api/pc/sessions/${encodeURIComponent(sid)}`, result=await conversationData(path,epoch);
    const data=resolveConversationData(path,result);
    if(!data || navigation!==epoch || state.activePcSessionId!==sid)return;
    state.activePcSessionId = null;
    state.activePcSession = null;
    state.activeThreadId = null;
    state.activeThread = null;
    state.activePcSessionId = data.session.id;
    state.activePcSession = data.session;
    if(!result.unchanged || renderedPath!==path || (validVersion(data.version)&&renderedVersion!==data.version))state.messages=data.messages?.slice()||[];
    resetHistory(data);
    if (data.host) {
      state.pcHosts = [data.host, ...state.pcHosts.filter((h) => h.host_id !== data.host.host_id)];
    }
    const choice = pcChoices.get(sid);
    if (choice && (isLegacyProvider(choice.preferred_engine) || state.engines.some(e => e.id === choice.preferred_engine))) {
      restoreComposerChoice(choice.preferred_engine,choice.preferred_model,choice.preferred_effort,true,choice.preferred_account_mode,choice.preferred_account);
    } else if (data.session.engine && (isLegacyProvider(data.session.engine) || state.engines.some(e => e.id === data.session.engine))) {
      restoreComposerChoice(data.session.engine,'','',true);
    }
    const host = primaryPcHost();
    if (!(host && host.mode === 'B' && host.ws_connected && state.pcTargetMode === 'B')) {
      state.pcTargetMode = 'A';
    }
    finishConversationView(epoch,reconnect,data.version,result.unchanged);
    if (reconnect) {updateHistoryLocation(null);rememberOpen(sid,true);connectPcSessionWs(sid,data.version); }
  }

  function pcContent(wantUnlockB = false) {
    const host = primaryPcHost();
    const isOnline = Boolean(host && host.online);
    const isWs = Boolean(host && host.ws_connected);
    const isModeB = Boolean(host && host.mode === 'B' && isWs);
    const syncTimeStr = host && host.last_sync_at
      ? new Date(host.last_sync_at * 1000).toLocaleString('zh-CN', { hour12: false })
      : '尚未同步';
    const remMin = isModeB ? Math.max(1, Math.ceil((host.mode_b_remaining_sec || 60) / 60)) : 0;
    const caps = (host && host.capabilities) || {};
    const localEngs = (caps.engines || []).map(engine => String(engine).toLowerCase() === 'agy' ? 'Antigravity' : engine).join(' / ') || 'codex / claude / Antigravity';

    const statusBadge = !host
      ? `<span class="subtle-tag">尚未连接电脑</span>`
      : (isModeB
          ? `<span class="subtle-tag is-ok">模式 B · 本机执行（剩余约 ${remMin} 分钟）</span>`
          : (isOnline
              ? `<span class="subtle-tag is-accent">模式 A · 在线同步</span>`
              : `<span class="subtle-tag">电脑离线 · 可查看已同步会话</span>`));

    const unlockFormHtml = (host && isWs && !isModeB)
      ? `<form id="pcUnlockBForm" class="custom-form-box" style="margin-top:6px;">
           <div style="font-weight:600;font-size:13px;">临时开启本机执行</div>
           <div style="font-size:12px;color:var(--ink-2);line-height:1.55;">
             输入仅保存在你 Windows 电脑本地的<strong>独立解锁 PIN</strong>（云端不保存此 PIN），即可限时允许云端指令在电脑原目录运行，到期自动恢复只读。
           </div>
           <div class="form-grid-2">
             <div>
               <label class="field-label" for="pcPinInp">本机独立解锁 PIN</label>
               <input id="pcPinInp" type="password" class="clean-input" placeholder="输入电脑端配置的 PIN" required autocomplete="off" />
             </div>
             <div>
               <label class="field-label" for="pcTtlSel">自动关闭时长</label>
               <input type="hidden" id="pcTtlSel" value="60"><div class="effort-pills">${[30,60,120,240].map(ttl=>`<button type="button" class="mini-seg ${ttl===60?'is-active':''}" data-ttl="${ttl}">${ttl} 分钟</button>`).join('')}</div>
             </div>
           </div>
           <div id="pcUnlockErr" class="err-msg" hidden></div>
           <button type="submit" class="solid-btn" id="pcUnlockSubmitBtn">验证并开启本机执行</button>
         </form>`
      : (isModeB
          ? `<div class="custom-form-box is-mode-b-box">
               <div class="sheet-sec-bar">
                 <div class="setting-copy">
                   <div class="pc-mode-b-title"><span class="btn-ic">${ICONS.monitor}</span><span>模式 B · 本机执行已开启</span></div>
                   <small>可用工具：<code>${escapeHtml(localEngs)}</code> · 剩余约 ${remMin} 分钟自动恢复只读</small>
                 </div>
                 <button type="button" class="soft-btn is-danger" id="pcSheetLockABtn">切回只读模式</button>
               </div>
             </div>`
          : `<div class="custom-form-box">
               <div class="quota-note" style="color:var(--ink-2);line-height:1.6;">
                 电脑未连接，可能已休眠。你仍可查看已同步的会话，选择<strong>「云端接力」</strong>在云端无缝继续对话。
               </div>
             </div>`);

    return `<div class="pc-setting-stack">
         <div class="quota-card">
           <div class="quota-head">
             <div class="quota-brand">
               <span class="btn-ic is-accent">${ICONS.monitor}</span>
               <span>${escapeHtml(host ? host.host_label : 'Windows 本机')}</span>
               ${statusBadge}
             </div>
             <button type="button" class="soft-btn is-sm" id="pcSheetRefreshBtn"><span class="btn-ic">${ICONS.refresh}</span><span>刷新同步</span></button>
           </div>
           <div class="pc-meta-chips mono">
             <span>已归档 ${host ? host.session_count : 0} 条</span>
             <span>最近同步 ${escapeHtml(syncTimeStr)}</span>
           </div>
           <ul class="setting-feature-list">
             <li><strong>在线同步：</strong>电脑不开放端口，仅将本机会话只读同步至云端。</li>
             <li><strong>本机执行：</strong>输入仅保存在电脑本地的 PIN 后，限时允许云端指令在电脑原目录运行，到期自动恢复只读。</li>
           </ul>
         </div>
         ${unlockFormHtml}
       </div>`;
  }

  function selectThread(tid,reconnect=true){
    // 切换对话立即停止旧会话对账，避免后台请求与旧卡片渲染。
    if(tid!==state.activeThreadId)clearSteerReceiptPolls();
    return selectConversation(tid,false,reconnect,loadThread);
  }
  async function loadThread(tid, reconnect) {
    // 在途新会话只恢复本地乐观视图，绝不请求服务端尚不存在的详情。
    const pending = state.pendingNewThreads?.get(tid);
    if (pending) {
      const epoch = reconnect ? beginSelection(tid, false) : navigation;
      state.activeThreadId = tid; state.activeThread = pending.thread; state.messages = pending.pair;
      state.compactEvents = []; state.compactionStatus = null;
      syncBrowserPreviewToThread(tid);
      finishConversationView(epoch, reconnect, null, false);
      if (reconnect) updateHistoryLocation(tid);
      return;
    }
    if(visiblePage())markThreadRead(tid);
    const epoch=reconnect?beginSelection(tid,false):navigation;
    const path=`/api/threads/${encodeURIComponent(tid)}`, result=await conversationData(path,epoch);
    const data=resolveConversationData(path,result);
    if(!data || navigation!==epoch || state.activeThreadId!==tid)return;
    const row = state.threads.find(item => item.id === data.thread.id);
    // 缓存详情可能早于接力变更：命中旧缓存时以侧栏新态为准；网络详情缺字段时保留本地值。
    for(const key of ['waiting_relay','push_when_done']){
      if(result?.unchanged && row && Object.hasOwn(row,key)) data.thread[key]=row[key];
      else if(!Object.hasOwn(data.thread,key) && row && Object.hasOwn(row,key)) data.thread[key]=row[key];
    }
    state.activeThreadId = data.thread.id;
    syncBrowserPreviewToThread(state.activeThreadId);
    // 主槽详情缺少轮次字段时安全合并，避免空快照覆写旧槽已获取的提问卡片。
    const currentThread=state.activeThread;
    const activeThread=currentThread?.id===data.thread.id && !Object.hasOwn(data.thread,'active_turn_id')
      ? mergeThreadKeepingTurnControl(currentThread,data.thread) : data.thread;
    confirmThreadSubagentOverride(activeThread);
    overlayThreadChoice(activeThread,data.thread,!result.unchanged);
    state.activeThread = activeThread;
    if (row) Object.assign(row, mergeThreadKeepingTurnControl(row, activeThread));
    state.compactEvents=data.compact_events||[];state.compactionStatus=data.compaction_status??null;syncCompactThread(activeThread);
    if(!result.unchanged || renderedPath!==path || (validVersion(data.version)&&renderedVersion!==data.version)){
      state.messages=mergeLiveMessages(data.messages||[],state.messages,true);
    }
    resetHistory(data);
    restoreComposerChoice(activeThread.preferred_engine || state.uiPrefs.last_engine || 'agy',
      activeThread.preferred_model,activeThread.preferred_effort,reconnect,activeThread.preferred_account_mode,activeThread.preferred_account);
    state.selectedExit = activeThread.preferred_exit || 'auto';
    state.permissionMode = activeThread.permission_mode || 'auto';
    state.workspaceDir = activeThread.workspace_dir || state.workspaceDir;

    finishConversationView(epoch,reconnect,data.version,result.unchanged);
    if (reconnect) {updateHistoryLocation(tid);rememberOpen(tid,false);connectThreadWs(tid,data.version,data._liveStamp); }
  }

  async function startFreshCanvas(targetWorkspaceDir = '') {
    clearSteerReceiptPolls();
    const removedSelection = (state.activeThreadId && !state.threads.some(item => item.id === state.activeThreadId)) ||
      (state.activePcSessionId && !state.pcSessions.some(item => item.id === state.activePcSessionId));
    closeMeter();
    closeBranch();
    stopIdleDetail();
    detailController?.abort();selection=null;
    storeDraft();navigation++;loadingConversation=false;resetHistory();
    // 切回空白画布时同步撤掉定位护盾，避免残留 is-positioning 隐身态。
    if (typeof clearScrollPositioning === 'function') clearScrollPositioning();
    closePcSessionWs();
    state.activePcSessionId = null;
    state.activePcSession = null;
    if (state.threadWs) {
      try { state.threadWs.close(); } catch (_) {}
      state.threadWs = null;
    }
    state.activeThreadId = null;
    state.activeThread = null;
    state.messages = [];
    state.compactEvents=[];state.compactionStatus=null;
    syncBrowserPreviewToThread('');
    restoreDraft('new');updateHistoryLocation(null);
    if (targetWorkspaceDir) {
      state.workspaceDir = targetWorkspaceDir;
      saveUiPrefs({ last_workspace_dir: targetWorkspaceDir });
    }
    // 开启新对话时优先沿用上次使用的引擎、模型、思考强度与出口
    applyLastUsedModelPrefs();
    if(removedSelection)renderThreads();else syncSelectedRow();
    renderStream();
    syncControlsUI();
    toggleMobileSidebar(false);
    if ($('promptInput')) {
      // 触屏/iPad 点「开启新对话」时不强拉焦点，避免触发软键盘或视口自动放大；桌面端行为不变。
      try {
        if (typeof focusWithoutKeyboard === 'function') focusWithoutKeyboard($('promptInput'));
        else $('promptInput').focus();
      } catch (_) {}
    }
  }
