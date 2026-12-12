  // 实时会话连接、本机同步与工作区切换。
  function previewUrl(file) {
    if(!previews.has(file)) previews.set(file,URL.createObjectURL(file));return previews.get(file);
  }
  function releasePreview(file) {if(previews.has(file)){URL.revokeObjectURL(previews.get(file));previews.delete(file);}}
  function waitingPair(text,batch=[]) {
    const prefix='tmp'+performance.now();
    const created_at=Date.now()/1000;
    return [{id:prefix+'u',role:'user',created_at,content:text,attachments:batch.map(file=>({name:file.name,is_image:file.type.startsWith('image/'),preview:file.type.startsWith('image/')?previewUrl(file):''}))},
      {id:prefix+'a',role:'assistant',created_at,model:state.selectedModel,engine:state.selectedEngine,status:'streaming',content:''}];
  }
  function bindPair(pair,result) {
    pair.forEach((msg,index)=>{
      const real=index?result.assistant_message:result.user_message, card=cards.get(msg.id);
      if(card){cards.delete(msg.id);cards.set(real.id,card);card.node.dataset.msgId=real.id;}
      // 复用长连接时，实时事件可能先于 HTTP 响应写入临时卡；绑定正式标识时保留这些增量。
      if (index === 1 && String(msg.id).startsWith('tmp')) {
        for (const key of ['content', 'thinking', 'tool_events', 'stage_metrics', 'exit_ip', 'handoff_from']) {
          const liveValue = msg[key];
          const hasLiveValue = typeof liveValue === 'string' ? Boolean(liveValue) : Array.isArray(liveValue) ? liveValue.length > 0 : liveValue && typeof liveValue === 'object' ? Object.keys(liveValue).length > 0 : Boolean(liveValue);
          if (hasLiveValue) real[key] = liveValue;
        }
        if (msg._promptDispatched) real._promptDispatched = true;
      }
      Object.assign(msg,real);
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
        renderStream();
        syncControlsUI();
        scrollBottom();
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
      } else if (msg.type === 'queued_turn_started') {
        applyQueueThread(msg.thread || state.activeThread); mergeTurn(msg);
      } else if (msg.type === 'turn_question' && msg.thread_id === state.activeThreadId) {
        const awaiting = Boolean(msg.awaiting_input && msg.pending_question);
        const pending = awaiting ? msg.pending_question : null;
        const count = pending ? Number((pending.questions || []).length) : 0;
        const mode = pending ? (pending.mode || 'live') : null;
        const questionState = {awaiting_input: awaiting, pending_question: pending, pending_question_count: count, pending_question_mode: mode};
        // 专属连接携带选项全文，活动视图与侧栏行同步后立即可见选择栏。
        if (state.activeThread) Object.assign(state.activeThread, questionState);
        const row = state.threads.find(item => item.id === tid);
        if (row) Object.assign(row, questionState);
        renderThreads(new Set([tid]));
        syncComposerActions();
        const liveMsg = state.messages.findLast(item => item.role === 'assistant' && item.status === 'streaming');
        if (liveMsg) scheduleTurn(liveMsg);
        if (awaiting && follow && typeof scrollBottom === 'function') scrollBottom();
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
      } else if ((msg.type === 'turn_update' || msg.type === 'turn_heartbeat' || msg.type === 'turn_telemetry') && msg.thread_id === state.activeThreadId) {
        const heartbeat=msg.type==='turn_heartbeat';
        const m=state.messages.find(x=>x.id===msg.message_id)
          || state.messages.findLast(x=>x.role==='assistant' && x.status==='streaming' && (heartbeat || String(x.id).startsWith('tmp')));
        const metrics=msg.telemetry?.stage_metrics||msg.telemetry;
        const acp=metrics?.agy_usage_scope==='prompt'||m?.stage_metrics?.agy_usage_scope==='prompt';
        if(m?.status==='cancelled'||(acp&&((m?.id!==msg.message_id&&!String(m?.id).startsWith('tmp'))||finishedAgyTurn(m))))return;
        if (m) {
          // 分发标记仅在首次由假变真时触发刷新，后续重复心跳不得击穿正文快速通道。
          if ((msg.telemetry?.prompt_dispatched || metrics?.prompt_dispatched) && !m._promptDispatched) {
            m._promptDispatched = true;
            if (cards.has(m.id)) cards.get(m.id).sig = null;
          }
          let contentChanged = false;
          let progressAdvanced = false;
          const prevTraceLen = Array.isArray(m.stage_metrics?.trace_stream) ? m.stage_metrics.trace_stream.length : 0;
          const prevTraceTailLen = prevTraceLen ? String(m.stage_metrics.trace_stream[prevTraceLen - 1]?.text || '').length : 0;
          if (msg.content != null && msg.content !== m.content) {
            if (String(msg.content).length > String(m.content || '').length) m._lastBodyGrowAt = Date.now();
            m.content = msg.content; contentChanged = true; progressAdvanced = true;
          }
          if (msg.thinking != null && msg.thinking !== m.thinking) { m.thinking = msg.thinking; contentChanged = true; progressAdvanced = true; }
          if (Array.isArray(msg.tool_events)) {
            const toolSnap = msg.tool_events.map(t => `${t.id || ''}:${t.status || ''}:${String(t.output || '').length}:${String(t.detail || '').length}`).join('|');
            if (toolSnap !== m._lastToolsProgressSig) { m._lastToolsProgressSig = toolSnap; progressAdvanced = true; }
            m.tool_events = msg.tool_events; contentChanged = true;
          }
          // 纯计时心跳会重复推送同一批运行态，只在快照真实变化时更新并触发局部槽刷新。
          if (Array.isArray(msg.subagent_runs) && JSON.stringify(msg.subagent_runs) !== JSON.stringify(m.subagent_runs)) {
            m.subagent_runs = msg.subagent_runs; contentChanged = true; progressAdvanced = true;
          }
          if (msg.exit_ip) m.exit_ip = msg.exit_ip;
          m.status = 'streaming';
          if(msg.telemetry){
            // 切号记录不随遥测合并丢失：新快照未携带时沿用上一份，并补回账号标识
            const prevSm=m.stage_metrics;
            const mergedSm=mergeAgyWindowMetrics(metrics,prevSm);
            const prevSwitches=Array.isArray(prevSm?.account_switches)?prevSm.account_switches:[];
            const mergedSwitches=Array.isArray(mergedSm?.account_switches)?mergedSm.account_switches:[];
            const prevLockQueue=prevSm?.lock_queue;
            const incomingLockQueue=msg.telemetry?.lock_queue || metrics?.lock_queue;
            if(prevSwitches.length && !mergedSwitches.length){
              m.stage_metrics={...mergedSm,account_switches:prevSwitches,
                account_id:mergedSm?.account_id??prevSm.account_id,account_label:mergedSm?.account_label??prevSm.account_label};
            } else if(mergedSwitches.length){
              // 非空切号记录时浅拷贝，避免后续写入突变原对象
              m.stage_metrics={...mergedSm};
            } else m.stage_metrics=mergedSm;
            // 必须在切号与遥测合并完成后回填等锁与压档提示，确保后续心跳不会清空横条。
            const prevEffAdj=prevSm?.effort_adjustment;
            const incomingEffAdj=msg.telemetry?.effort_adjustment || metrics?.effort_adjustment;
            if(prevEffAdj && !incomingEffAdj){
              m.stage_metrics={...(m.stage_metrics||{}),effort_adjustment:prevEffAdj};
            }
            if(prevLockQueue || incomingLockQueue){
              // 保留无 lock_queue 心跳不冲掉横条的合并保护，只对关键展示指纹变化强制刷新。
              const mergedLockQueue={...(prevLockQueue||{}),...(incomingLockQueue||{})};
              const lockQueueFingerprint=q=>JSON.stringify([Boolean(q?.waiting),Boolean(q?.concurrent),q?.holders||'',q?.overlaps||'',q?.bypassed||'',Boolean(Number(q?.waited_ms)>=500)]);
              const lockQueueChanged=lockQueueFingerprint(prevLockQueue)!==lockQueueFingerprint(mergedLockQueue);
              m.stage_metrics={...(m.stage_metrics||{}),lock_queue:mergedLockQueue};
              if(lockQueueChanged){
                stageCache.delete(m);
                if(cards.has(m.id))cards.get(m.id).sig=null;
              }
            }
            for(const key of ['input_tokens','cached_tokens','output_tokens','reasoning_tokens','cost_usd'])if(msg.telemetry[key]!=null)m[key]=msg.telemetry[key];
            // 实时上下文、阶段与步进快照：短会话不会裁剪 stage_metrics，需读顶层字段。
            if(msg.telemetry.elapsed_ms!=null)m._liveElapsedMs=msg.telemetry.elapsed_ms;
            const phase=msg.telemetry.current_phase || m.stage_metrics?.current_phase;
            if(phase)m._livePhase=phase;
            if(msg.telemetry.last_api_step)m._lastApiStep=msg.telemetry.last_api_step;
            if('prev_api_step_input' in msg.telemetry)m._prevApiStepInput=msg.telemetry.prev_api_step_input;
            const nextTrace = m.stage_metrics?.trace_stream;
            const nextTraceLen = Array.isArray(nextTrace) ? nextTrace.length : 0;
            const nextTraceTailLen = nextTraceLen ? String(nextTrace[nextTraceLen - 1]?.text || '').length : 0;
            // 仅在轨迹真正增长时记录新进展，精简心跳省略 trace_stream 时绝不重置静默计时。
            if (!heartbeat && (nextTraceLen > prevTraceLen || (nextTraceLen > 0 && nextTraceLen === prevTraceLen && nextTraceTailLen > prevTraceTailLen))) {
              progressAdvanced = true;
            }
          }
          if (progressAdvanced) m._lastProgressAt = Date.now();
          if (contentChanged || msg.telemetry || msg.type === 'turn_update') scheduleTurn(m);
        }
        if (m || heartbeat) {
          if (typeof syncStreamingMeters === 'function') syncStreamingMeters(); else syncControlsUI();
        }
      } else if (msg.type === 'turn_done' && msg.thread_id === state.activeThreadId) {
        // 兜底提问随轮次结束产生，先写入待回答状态，再继续原有完成与收件箱流程。
        if (msg.thread && (msg.thread.awaiting_input || msg.thread.pending_question) && state.activeThread) {
          Object.assign(state.activeThread, msg.thread);
          const row = state.threads.find(item => item.id === tid);
          if (row) Object.assign(row, msg.thread);
          syncComposerActions();
        }
        const finished=state.messages.find(item=>item.id===msg.message_id);
        const next=state.activeThread && threadAfterTurnEvent(state.activeThread,msg);
        const row={...state.threads.find(item=>item.id===tid),...state.activeThread,...msg.thread};
        notifyInbox({...row,id:tid,running:msg.thread?.running??false,last_status:msg.status,last_msg_id:msg.message_id??row.last_msg_id,
          last_preview:finished?.content||row.last_preview,error_text:msg.error_text||finished?.error_text},msg.status);
        if(finished){if(msg.error_text)finished.error_text = msg.error_text;finished.status = msg.status || "done";scheduleTurn(finished, true);}
        if(next && next!==state.activeThread) applyQueueThread(next);
        if(msg.message_id===interruptingTurnId || (next?.running && next.active_turn_id!==msg.message_id)) return;
        refreshSlashDirectory(true);
        scheduleDiff(true);
        state.usageStale = true;
        if (usageVisible()) void refreshUsageView(false);
        if (state.uiPrefs.drawer_open) void loadDrawerUsage(false);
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
        state.activePcSession = msg.session;
        resetHistory(msg);state.messages=msg.messages||[];
        if (msg.host) state.pcHosts = [msg.host, ...state.pcHosts.filter((h) => h.host_id !== msg.host.host_id)];
        renderStream();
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
        const m = state.messages.find((x) => x.id === msg.message_id);
        if (m) {
          let contentChanged = false;
          let progressAdvanced = false;
          if (msg.content != null && msg.content !== m.content) {
            if (String(msg.content).length > String(m.content || '').length) m._lastBodyGrowAt = Date.now();
            m.content = msg.content; contentChanged = true; progressAdvanced = true;
          }
          if (msg.thinking != null && msg.thinking !== m.thinking) { m.thinking = msg.thinking; contentChanged = true; progressAdvanced = true; }
          if (Array.isArray(msg.tool_events)) {
            const toolSnap = msg.tool_events.map(t => `${t.id || ''}:${t.status || ''}:${String(t.output || '').length}:${String(t.detail || '').length}`).join('|');
            if (toolSnap !== m._lastToolsProgressSig) { m._lastToolsProgressSig = toolSnap; progressAdvanced = true; }
            m.tool_events = msg.tool_events; contentChanged = true;
          }
          if (progressAdvanced) m._lastProgressAt = Date.now();
          m.status = 'streaming';
          if(msg.telemetry){
            m.stage_metrics=msg.telemetry.stage_metrics || msg.telemetry;
            for(const key of ['input_tokens','cached_tokens','output_tokens','reasoning_tokens','cost_usd'])if(msg.telemetry[key]!=null)m[key]=msg.telemetry[key];
            // 实时上下文、阶段与步进快照：短会话不会裁剪 stage_metrics，需读顶层字段。
            if(msg.telemetry.elapsed_ms!=null)m._liveElapsedMs=msg.telemetry.elapsed_ms;
            const phase=msg.telemetry.current_phase || m.stage_metrics?.current_phase;
            if(phase)m._livePhase=phase;
            if(msg.telemetry.last_api_step)m._lastApiStep=msg.telemetry.last_api_step;
            if('prev_api_step_input' in msg.telemetry)m._prevApiStepInput=msg.telemetry.prev_api_step_input;
          }
          if (typeof syncStreamingMeters === 'function') syncStreamingMeters(); else syncControlsUI();
          if (contentChanged || msg.telemetry || msg.type === 'turn_update') scheduleTurn(m);
        }
      } else if (msg.type === 'turn_done' && msg.session_id === state.activePcSessionId) {
        const finished=state.messages.findLast(item=>item.role==='assistant' && item.status==='streaming');
        const listRow=state.pcSessions.find(item=>item.id===sid);
        const row=listRow||state.activePcSession;
        const status=msg.status || (msg.ok===false?'error':'done');
        const ended={...pcCompletionTiming(row),running:false,last_status:status};
        if(status!=='cancelled' && (row?.last_status!=='cancelled'||row.running))notifyInbox({...state.activePcSession,...row,id:sid,running:false,last_status:status,
          taskRun:row?.taskRun??row?.last_started_at??row?.source_updated_at,last_preview:finished?.content||row?.last_preview,error_text:msg.error_text},status,'pc');
        if(listRow){
          if (listRow.running) {
            retainFinishedPcRow(listRow);
            if (!visiblePage() && status !== 'cancelled') state.pcUnreadDone.set(sid, isUnsuccessful(ended) ? 2 : 1);
          }
          Object.assign(listRow,ended);
          renderThreads();
        }
        if(finished){finished.status=status;if(msg.error_text)finished.error_text=msg.error_text;scheduleTurn(finished,true);}
        refreshSlashDirectory(true);
        await selectPcSession(sid, false);
        await refreshPcSessions(false);
      }
    };
  }

  function cleanSessionTitle(title, fallback = '未命名会话') {
    return String(title ?? '').replace(/^(?:\s*@\[Quote\])+\s*/i, '').trim() || fallback;
  }

  function pcCompletionTiming(row, endedAt = Date.now()/1000) {
    const startedAt = positive(row?.last_started_at);
    return {last_done_at: endedAt, last_duration_ms: startedAt ? Math.max(0, Math.round((endedAt-startedAt)*1000)) : 0};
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
        if (session.last_status !== 'cancelled') notifyInbox(session, isUnsuccessful(session) ? session.last_status : 'done', 'pc');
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

  function selectPcSession(sid,reconnect=true){return selectConversation(sid,true,reconnect,loadPcSession);}
  async function loadPcSession(sid, reconnect) {
    if (visiblePage()) clearPcSessionUnread(sid);
    if (state.threadWs) {
      try { state.threadWs.close(); } catch (_) {}
      state.threadWs = null;
    }
    const epoch=reconnect?beginSelection(sid,true):navigation;
    const path=`/api/pc/sessions/${encodeURIComponent(sid)}`, result=await conversationData(path,epoch);
    const data=result?.unchanged?detailCache.get(path):result;
    if(!data || navigation!==epoch || state.activePcSessionId!==sid)return;
    state.activePcSessionId = null;
    state.activePcSession = null;
    state.activeThreadId = null;
    state.activeThread = null;
    state.activePcSessionId = data.session.id;
    state.activePcSession = data.session;
    if(!result.unchanged || renderedPath!==path || renderedVersion!==data.version)state.messages=data.messages?.slice()||[];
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
    const localEngs = (caps.engines || []).join(' / ') || 'codex / claude / agy';

    const statusBadge = !host
      ? `<span class="subtle-tag">尚未连接电脑</span>`
      : (isModeB
          ? `<span class="subtle-tag is-ok">模式 B · 本机执行（剩余约 ${remMin} 分钟）</span>`
          : (isOnline
              ? `<span class="subtle-tag is-accent">模式 A · 在线同步</span>`
              : `<span class="subtle-tag">电脑离线 · 可查看已同步会话</span>`));

    const unlockFormHtml = (host && isWs && !isModeB)
      ? `<form id="pcUnlockBForm" class="custom-form-box" style="margin-top:6px;">
           <div style="font-weight:600;font-size:13px;">临时开启模式 B（本机直接执行）</div>
           <div style="font-size:12px;color:var(--ink-2);line-height:1.55;">
             输入仅保存在你 Windows 电脑本地的<strong>独立解锁 PIN</strong>（云端不保存此 PIN），即可临时允许手机把指令发回电脑原目录调用本地 CLI（<code>${escapeHtml(localEngs)}</code>），到期自动退回只读模式 A。
           </div>
           <div class="form-grid-2">
             <div>
               <label class="field-label" for="pcPinInp">本机独立解锁 PIN</label>
               <input id="pcPinInp" type="password" class="clean-input" placeholder="输入电脑端配置的 PIN" required autocomplete="off" />
             </div>
             <div>
               <label class="field-label" for="pcTtlSel">自动锁回模式 A 时长</label>
               <input type="hidden" id="pcTtlSel" value="60"><div class="effort-pills">${[30,60,120,240].map(ttl=>`<button type="button" class="mini-seg ${ttl===60?'is-active':''}" data-ttl="${ttl}">${ttl} 分钟</button>`).join('')}</div>
             </div>
           </div>
           <div id="pcUnlockErr" class="err-msg" hidden></div>
           <button type="submit" class="solid-btn" id="pcUnlockSubmitBtn">验证 PIN 并开启模式 B</button>
         </form>`
      : (isModeB
          ? `<div class="custom-form-box is-mode-b-box">
               <div class="sheet-sec-bar">
                 <div class="setting-copy">
                   <div class="pc-mode-b-title"><span class="btn-ic">${ICONS.monitor}</span><span>模式 B · 本机执行已开启</span></div>
                   <small>可用引擎：<code>${escapeHtml(localEngs)}</code> · 剩余约 ${remMin} 分钟自动退回模式 A</small>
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
             <li><strong>模式 A（只读同步）</strong>：电脑不开放入站端口，也不执行远程命令。系统会将 AGY / Codex / Claude / WorkBuddy 会话增量同步至云端工作台。</li>
             <li><strong>模式 B（限时本机执行）</strong>：可在电脑上开启，或在电脑在线时输入 PIN 临时开启，在原工作目录中读写代码。</li>
           </ul>
         </div>
         ${unlockFormHtml}
       </div>`;
  }

  function selectThread(tid,reconnect=true){return selectConversation(tid,false,reconnect,loadThread);}
  async function loadThread(tid, reconnect) {
    // 在途新会话只恢复本地乐观视图，绝不请求服务端尚不存在的详情。
    const pending = state.pendingNewThreads?.get(tid);
    if (pending) {
      const epoch = reconnect ? beginSelection(tid, false) : navigation;
      state.activeThreadId = tid; state.activeThread = pending.thread; state.messages = pending.pair;
      state.compactEvents = []; state.compactionStatus = null;
      finishConversationView(epoch, reconnect, null, false);
      if (reconnect) updateHistoryLocation(tid);
      return;
    }
    if(visiblePage())markThreadRead(tid);
    const epoch=reconnect?beginSelection(tid,false):navigation;
    const path=`/api/threads/${encodeURIComponent(tid)}`, result=await conversationData(path,epoch);
    const data=result?.unchanged?detailCache.get(path):result;
    if(!data || navigation!==epoch || state.activeThreadId!==tid)return;
    const row = state.threads.find(item => item.id === data.thread.id);
    // 缓存详情可能早于接力变更：命中旧缓存时以侧栏新态为准；网络详情缺字段时保留本地值。
    for(const key of ['waiting_relay','push_when_done']){
      if(result?.unchanged && row && Object.hasOwn(row,key)) data.thread[key]=row[key];
      else if(!Object.hasOwn(data.thread,key) && row && Object.hasOwn(row,key)) data.thread[key]=row[key];
    }
    state.activeThreadId = data.thread.id;
    confirmThreadSubagentOverride(data.thread);
    overlayThreadChoice(data.thread,data.thread,!result.unchanged);
    state.activeThread = data.thread;
    if (row) Object.assign(row, mergeThreadKeepingTurnControl(row, data.thread));
    state.compactEvents=data.compact_events||[];state.compactionStatus=data.compaction_status??null;syncCompactThread(data.thread);
    if(!result.unchanged || renderedPath!==path || renderedVersion!==data.version){
      state.messages=mergeLiveMessages(data.messages||[],state.messages,true);
    }
    resetHistory(data);
    restoreComposerChoice(data.thread.preferred_engine || state.uiPrefs.last_engine || 'agy',
      data.thread.preferred_model,data.thread.preferred_effort,reconnect,data.thread.preferred_account_mode,data.thread.preferred_account);
    state.selectedExit = data.thread.preferred_exit || 'auto';
    state.permissionMode = data.thread.permission_mode || 'auto';
    state.workspaceDir = data.thread.workspace_dir || state.workspaceDir;

    finishConversationView(epoch,reconnect,data.version,result.unchanged);
    if (reconnect) {updateHistoryLocation(tid);rememberOpen(tid,false);connectThreadWs(tid,data.version,data._liveStamp); }
  }

  async function startFreshCanvas(targetWorkspaceDir = '') {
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
