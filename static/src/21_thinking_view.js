// 思考区唯一状态源：这里只接收调用方算好的普通数据，不读取消息、指标或 DOM。
// 与旧展开规则的对应关系：
// 1. 待回答提问仍最高优先自然展开；expanded 与运行中子代理沿用旧优先级。
// 2. 非 auto / 非 streaming、等待输入、已归档提问仅剩临时汇报、已有子代理活动、plan、插话过程依次沿用旧判定。
// 3. 运行中一律按自然高度展开，中途不以正文晋升或阶段切换折叠；折叠资格只在整轮结束后成立。
// 4. foldCommitted 按轮次隔离；待回答提问仍最高优先强制展开，userOverride 可手动接管。
// 5. liveViewport 字段保留恒为 false，兼容既有调用方；运行中不再有内滚视窗。
function thinkingViewState(input = {}) {
  const status = input.status;
  const displayMode = input.displayMode;
  const declaredPhase = input.declaredPhase;
  const phase = input.phase || declaredPhase || 'connecting';
  const userOverride = input.userOverride === true ? true : input.userOverride === false ? false : undefined;
  const foldCommitted = input.foldCommitted === true;
  const pendingQuestion = input.pendingQuestion === true || input.segPending === true;
  const closedSegment = input.closedBySteer === true || input.closedBySubagent === true;

  const pureAnswerReady = input.hasBody === true && input.bodyPromoted !== false &&
    phase === 'answer' && declaredPhase !== 'thinking' && declaredPhase !== 'tools';
  let autoOpen = pendingQuestion;
  if (!pendingQuestion && !foldCommitted) {
    if (displayMode === 'expanded') autoOpen = true;
    else if (input.hasRunningSubagent === true) autoOpen = true;
    else if (displayMode !== 'auto' || status !== 'streaming') autoOpen = false;
    else if (input.awaiting === true) autoOpen = false;
    else if (input.answeredQuestionOnly === true) autoOpen = false;
    else if (input.hasSubagent === true) autoOpen = true;
    else if (input.isPlanTurn === true) autoOpen = false;
    else if (closedSegment) autoOpen = false;
    // 无交错工具的纯回答轮次，正式正文晋升后平滑收拢思考区，避免整段撑在正文上方直到结束才骤塌
    else if (pureAnswerReady && !input.hasInterleavedProcess) autoOpen = false;
    else autoOpen = true;
  }
  const open = userOverride === undefined ? autoOpen : userOverride;
  const hasNaturalHeightException = pendingQuestion || input.awaiting === true ||
    input.hasRunningSubagent === true || input.hasSubagent === true ||
    input.hasLiveSubagentExclusion === true || input.isPlanTurn === true;
  const pureAnswerStreamFold = status === 'streaming' && pureAnswerReady;
  const foldEligible = !foldCommitted && userOverride === undefined && !hasNaturalHeightException &&
    !closedSegment && !input.hasInterleavedProcess && (status !== 'streaming' || pureAnswerStreamFold);
  return {phase, autoOpen, open, liveViewport: false, foldEligible};
}

function formatThinkElapsed(ms) {
  const value = Number(ms);
  const totalSeconds = Math.floor(Number.isFinite(value) ? Math.max(0, value) / 1000 : 0);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    return `${minutes} 分 ${String(totalSeconds % 60).padStart(2, '0')} 秒`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  return `${hours} 小时 ${String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0')} 分`;
}

// 首字等待提示统一按秒格式化：0~59 秒严格输出「思考中，已 N 秒」，60 秒起保留秒级递增便于实时心跳。
function thinkingWaitingSeconds(ms) {
  const value = Number(ms);
  return Math.floor(Number.isFinite(value) ? Math.max(0, value) / 1000 : 0);
}

function formatThinkingWaitingText(ms) {
  return `思考中，已 ${thinkingWaitingSeconds(ms)} 秒`;
}

function formatThinkingWaitingHtml(ms) {
  return `思考中，已 <time class="pulse-wait-sec" data-pulse-wait-sec="1">${thinkingWaitingSeconds(ms)}</time> 秒`;
}

function syncThinkingClocks(root, nowMs) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const now = Number(nowMs);
  for (const timer of root.querySelectorAll('[data-think-timer]')) {
    const frozen = timer.getAttribute?.('data-think-frozen-ms');
    if (frozen !== null && frozen !== undefined && frozen !== '') {
      const frozenMs = Number(frozen);
      if (Number.isFinite(frozenMs)) writeThinkClock(timer, formatThinkElapsed(frozenMs));
      continue;
    }
    const start = timer.getAttribute?.('data-think-start');
    if (start === null || start === undefined || start === '' || !Number.isFinite(now)) continue;
    const startMs = Number(start);
    if (!Number.isFinite(startMs)) continue;
    writeThinkClock(timer, formatThinkElapsed(now - startMs));
  }
}

function writeThinkClock(timer, text) {
  if (timer.textContent === text) return;
  // 浏览器优先改写既有文本节点，避免计时心跳替换摘要子树中的节点。
  if (timer.firstChild?.nodeType === 3 && timer.childNodes.length === 1) {
    timer.firstChild.data = text;
    return;
  }
  timer.textContent = text;
}

// 控制器只记录提交与用户覆盖，不在模块加载时创建计时器、监听器或读写 DOM。
const thinkingFoldCommittedKeys = new Set();
const thinkingFoldUserOverrides = new Map();
const THINKING_FOLD_HISTORY_LIMIT = 500;

// 折叠只在整轮结束后由整卡重绘触发，一次提交到位；不再做高度过渡与逐帧滚动补偿。
function createThinkingFoldController({isFollowing, commitScrollBottom} = {}) {
  const controller = {
    request(det, key, roundKey) {
      const baseKey = normalizeThinkingFoldKey(det, key);
      const foldKey = normalizeThinkingFoldKey(det, key, roundKey);
      if (foldKey === null || thinkingFoldCommittedKeys.has(foldKey) || thinkingFoldUserOverrides.has(baseKey)) return false;
      if (det?.open !== true) return false;
      det.open = false;
      det.removeAttribute?.('open');
      thinkingFoldCommittedKeys.add(foldKey);
      trimThinkingFoldHistory(thinkingFoldCommittedKeys);
      if (thinkingFoldIsFollowing(isFollowing)) commitScrollBottom?.();
      return true;
    },
    hasCommitted(key, roundKey) { return thinkingFoldCommittedKeys.has(normalizeThinkingFoldKey(null, key, roundKey)); },
    noteUserToggle(key, open) {
      const foldKey = normalizeThinkingFoldKey(null, key);
      if (foldKey === null) return;
      // 用户一旦明确接管（无论展开还是收起），后续自动折叠必须让位。
      if (open === true || open === false) {
        thinkingFoldUserOverrides.set(foldKey, open);
        trimThinkingFoldHistory(thinkingFoldUserOverrides);
      } else thinkingFoldUserOverrides.delete(foldKey);
    },
  };
  return controller;
}

// Set 与 Map 都按插入顺序遍历；达到容量后只淘汰最早的历史记录。
function trimThinkingFoldHistory(collection) {
  while (collection.size > THINKING_FOLD_HISTORY_LIMIT) {
    collection.delete(collection.keys().next().value);
  }
}

function normalizeThinkingFoldKey(det, key, roundKey) {
  const value = key ?? det?.dataset?.traceKey;
  if (value === null || value === undefined || value === '') return null;
  const baseKey = String(value);
  if (roundKey === null || roundKey === undefined || roundKey === '') return baseKey;
  return `${baseKey}\0${String(roundKey)}`;
}

function thinkingFoldIsFollowing(isFollowing) {
  return typeof isFollowing === 'function' && isFollowing() === true;
}
