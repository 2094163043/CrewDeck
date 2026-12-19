// 侧边对话拥有独立视图状态与轻量缓存协调，消息卡片、思考时间线、轨迹懒加载与流式合帧全部复用主对话实现。
const BRANCH_LIVE_CACHE_MAX = 20;
const BRANCH_LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const branchLiveCache = new Map();
const branchPrefetches = new Map();
let branchLiveCacheGen = 0;

function branchThreadPath(threadId) {
  return threadId ? `/api/threads/${encodeURIComponent(threadId)}` : '';
}

function branchValidVersion(value) {
  if (typeof validVersion === 'function') return validVersion(value);
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function branchDetailUnlocked() {
  return typeof isDetailUnlocked === 'function' ? isDetailUnlocked() : true;
}

function branchCacheGen() {
  return typeof detailCacheGen === 'number' ? detailCacheGen : 0;
}

function syncBranchLiveCacheGen() {
  const gen = branchCacheGen();
  if (gen !== branchLiveCacheGen) {
    branchLiveCache.clear();
    branchPrefetches.clear();
    branchLiveCacheGen = gen;
  }
}

function extractBranchLiveStamp(data) {
  if (!data || typeof data !== 'object') return '';
  if (branchValidVersion(data._liveStamp)) return data._liveStamp;
  if (branchValidVersion(data.live_stamp)) return data.live_stamp;
  return '';
}

function cloneBranchSnapshotData(data, liveStamp = '') {
  const messages = Array.isArray(data.messages)
    ? data.messages.map(item => (item && typeof item === 'object' ? {...item} : item))
    : [];
  const cloned = {
    ...data,
    thread: data.thread && typeof data.thread === 'object' ? {...data.thread} : data.thread,
    messages,
  };
  const stamp = liveStamp || extractBranchLiveStamp(data);
  if (stamp && typeof Object.defineProperty === 'function') {
    Object.defineProperty(cloned, '_liveStamp', {value: stamp, enumerable: false, configurable: true});
  }
  return cloned;
}

function isBranchSnapshotPayload(data, threadId) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (!Array.isArray(data.messages)) return false;
  if (data.thread && data.thread.id != null && threadId != null && String(data.thread.id) !== String(threadId)) {
    return false;
  }
  return true;
}

function buildBranchQuery(options = {}) {
  const parts = ['page=1', 'slim=1'];
  if (options.peek) parts.push('peek=1');
  if (options.before != null && options.before !== '') {
    parts.push(`before=${encodeURIComponent(options.before)}`);
  }
  if (branchValidVersion(options.knownVersion)) {
    parts.push(`known_version=${encodeURIComponent(options.knownVersion)}`);
  } else if (branchValidVersion(options.liveStamp)) {
    parts.push(`live_stamp=${encodeURIComponent(options.liveStamp)}`);
  }
  return parts.join('&');
}

function readBranchCacheEntry(threadId) {
  if (!threadId || !branchDetailUnlocked()) return null;
  syncBranchLiveCacheGen();
  const key = String(threadId);
  const live = branchLiveCache.get(key);
  if (live) {
    if (Date.now() - live.savedAt <= BRANCH_LIVE_CACHE_TTL_MS && isBranchSnapshotPayload(live.data, threadId)) {
      // 命中后移至末尾维持 LRU 顺序。
      branchLiveCache.delete(key);
      branchLiveCache.set(key, live);
      return {data: live.data, source: 'branch'};
    }
    branchLiveCache.delete(key);
  }
  const path = branchThreadPath(threadId);
  if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.get === 'function') {
    const shared = detailCache.get(path);
    if (isBranchSnapshotPayload(shared, threadId)) return {data: shared, source: 'memory'};
  }
  return null;
}

function writeBranchCache(threadId, data) {
  if (!threadId || !branchDetailUnlocked() || !isBranchSnapshotPayload(data, threadId)) return;
  syncBranchLiveCacheGen();
  const path = branchThreadPath(threadId);
  const key = String(threadId);
  const liveStamp = extractBranchLiveStamp(data);
  const cloned = cloneBranchSnapshotData(data, liveStamp);
  if (branchValidVersion(cloned.version)) {
    branchLiveCache.delete(key);
    if (typeof cacheDetail === 'function') {
      cacheDetail(path, cloned);
    } else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.set === 'function') {
      detailCache.set(path, cloned);
    }
    return;
  }
  // 运行中或无合法 version 的快照不落盘 IDB，同时清掉旧静态缓存防止主对话读到过期内容。
  if (typeof evictDetailCache === 'function') evictDetailCache(path);
  else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.delete === 'function') detailCache.delete(path);
  branchLiveCache.delete(key);
  branchLiveCache.set(key, {data: cloned, savedAt: Date.now()});
  while (branchLiveCache.size > BRANCH_LIVE_CACHE_MAX) {
    branchLiveCache.delete(branchLiveCache.keys().next().value);
  }
}

function evictBranchCaches(threadId) {
  if (!threadId) return;
  syncBranchLiveCacheGen();
  const path = branchThreadPath(threadId);
  branchLiveCache.delete(String(threadId));
  if (typeof evictDetailCache === 'function') evictDetailCache(path);
  else if (typeof detailCache !== 'undefined' && detailCache && typeof detailCache.delete === 'function') detailCache.delete(path);
}

function cancelBranchHttp(b) {
  if (!b?.httpController) return;
  try { b.httpController.abort(); } catch (_) {}
  b.httpController = null;
}

function branchMarkReadIfNeeded(b) {
  if (!b?.thread?.id) return;
  if (!b.thread.unread_done) {
    b.markingRead = false;
    return;
  }
  if (b.markingRead) return;
  b.markingRead = true;
  apiFetch(`${branchThreadPath(b.thread.id)}/read`, {method: 'POST', silent: true}).catch(() => {
    b.markingRead = false;
  });
}

function findBranchMessageIndex(b, msg) {
  if (!b || !msg) return -1;
  const cached = b.view?.cards?.get(msg.id);
  if (cached && Number.isInteger(cached.index) && b.messages[cached.index] === msg) return cached.index;
  return b.messages.indexOf(msg);
}

function readBranchTrace(msg, b, view) {
  const targetView = view || b?.view;
  if (!msg || msg.id == null || !b?.thread?.id || !targetView) return Promise.resolve();
  // 优先复用主对话 readTrace，确保请求去重、错误回退、自动翻译与提问定位口径一致。
  if (typeof readTrace === 'function') return readTrace(msg, targetView);
  const url = `${branchThreadPath(b.thread.id)}/messages/${encodeURIComponent(msg.id)}/trace`;
  return apiFetch(url, {silent: true}).then(data => {
    if (!data || typeof data !== 'object') return;
    Object.assign(msg, {
      thinking: data.thinking,
      tool_events: data.tool_events,
      stage_metrics: data.stage_metrics,
      trace_deferred: false,
      _traceNeedsFullUpgrade: false,
    });
    if (data.subagent_runs) msg.subagent_runs = data.subagent_runs;
    stageCache?.delete?.(msg);
    const index = findBranchMessageIndex(b, msg);
    const card = targetView.cards.get(msg.id);
    if (index >= 0 && card) {
      card.sig = null;
      targetView.updateCard(msg, index, null);
    }
  }).catch(() => {});
}

function createBranchMessageView(b) {
  if (b.view) return b.view;
  const log = $('branchLog');
  b.followBottom = true;
  b.inheritedExpanded = Boolean(b.inheritedExpanded);
  b.inheritedRendered = false;
  b.inheritedCount = 0;
  b.branchScrollListener = () => {
    b.followBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  };
  log.addEventListener('scroll', b.branchScrollListener, {passive: true});
  b.view = createMessageView({
    viewId: `branch:${b.thread.id}`,
    messages: () => b.messages,
    thread: () => b.thread,
    threadId: () => b.thread?.id,
    traceScope: () => `branch:${b.thread?.id}`,
    tracePath: () => branchThreadPath(b.thread?.id) || null,
    container: () => $('branchLog'),
    scroller: () => $('branchLog'),
    exits: () => state.exits,
    // 恢复侧边对话轨迹按需懒加载：收起态与流式态不请求，仅展开或显式读取时请求分支自身 /trace。
    readTrace: (msg, targetView) => readBranchTrace(msg, b, targetView),
    capabilities: {copy: true, quote: true, locateQuestions: true},
    scrollHooks: {
      isFollowing() {
        return b.followBottom === true;
      },
      commitScrollBottom() {
        log.scrollTop = log.scrollHeight;
        b.followBottom = true;
      },
      afterPaint() {
        if (b.followBottom) log.scrollTop = log.scrollHeight;
      },
    },
  });
  return b.view;
}

function destroyBranchMessageView(b) {
  if (!b) return;
  cancelBranchHttp(b);
  if (!b.view) return;
  for (const timer of b.view.pendingTurns.values()) clearTimeout(timer);
  b.view.pendingTurns.clear();
  $('branchLog')?.removeEventListener?.('scroll', b.branchScrollListener);
  unregisterMessageView(b.view);
  b.view.cards.clear();
  b.view = null;
}

function branchCardMeta(msg, index, view) {
  return {
    node: null,
    index,
    cardMode: view.permissionMode,
    thinkingDisplay: getThinkingDisplayMode(),
    last: index === view.messages.length - 1,
    status: msg.status,
    sig: msg,
  };
}

function syncBranchSidebarThread(thread) {
  if (!thread?.id) return;
  const row = state.threads.find(item => String(item.id) === String(thread.id));
  if (row) Object.assign(row, mergeThreadKeepingTurnControl(row, thread));
  renderThreads(new Set([thread.id]));
}

function registerBranchCardNode(node, indexById, view) {
  const id = node.getAttribute('data-msg-id');
  const entry = indexById.get(String(id));
  if (!entry) return;
  const {msg, index} = entry;
  node.dataset.branchMsg = String(msg.id);
  view.cards.set(msg.id, {...branchCardMeta(msg, index, view), branchInherited: Boolean(msg.inherited), node});
  // 与主对话 updateCard 保持一致：展开态或显式展开覆盖时触发按需轨迹读取，避免停留在“正在读取明细…”。
  if (typeof shouldReadDeferredTrace === 'function' && shouldReadDeferredTrace(msg, index, view)) {
    msg._traceReadRequested = true;
    if (view.readTrace) void view.readTrace(msg, view);
  }
  syncInlineQuestionsForCard(node, msg, index, view);
  if (msg.status !== 'streaming') enhanceRichContent(node);
}

// 仅在用户真正展开继承历史折叠区时才解析 Markdown 并挂载富文本增强。
function hydrateBranchInherited(b, details, view) {
  if (!b || !details || !details.open) return false;
  const body = details.querySelector?.('.branch-inherited-body');
  if (!body || body.dataset?.inheritedRendered === '1' || body.getAttribute?.('data-inherited-rendered') === '1') {
    return false;
  }
  const log = $('branchLog');
  const prevScrollTop = log ? log.scrollTop : 0;
  const historyEntries = [];
  const indexById = new Map();
  for (let index = 0; index < b.messages.length; index++) {
    const msg = b.messages[index];
    if (!msg?.inherited) continue;
    const entry = {msg, index};
    historyEntries.push(entry);
    if (msg.id != null) indexById.set(String(msg.id), entry);
  }
  if (!historyEntries.length) return false;
  body.innerHTML = historyEntries.map(entry => renderCard(entry.msg, entry.index, undefined, view)).join('');
  if (body.dataset) body.dataset.inheritedRendered = '1';
  body.setAttribute?.('data-inherited-rendered', '1');
  if (details.dataset) details.dataset.inheritedRendered = '1';
  details.setAttribute?.('data-inherited-rendered', '1');
  b.inheritedRendered = true;
  for (const node of body.querySelectorAll?.(':scope > [data-msg-id]') || []) {
    registerBranchCardNode(node, indexById, view);
  }
  if (log && !b.followBottom) log.scrollTop = prevScrollTop;
  return true;
}

function bindBranchInheritedToggle(b, log, view) {
  const details = log.querySelector?.(':scope > .branch-inherited');
  if (!details || typeof details.addEventListener !== 'function') return;
  details.addEventListener('toggle', () => {
    const isOpen = Boolean(details.open);
    b.inheritedExpanded = isOpen;
    if (isOpen) hydrateBranchInherited(b, details, view);
  });
}

function canUpdateBranchHistoryIncrementally(b, view, options = {}) {
  if (options.preserveHeight) return false;
  const log = $('branchLog');
  const existingDetails = log?.querySelector?.(':scope > .branch-inherited') || null;
  const expanded = existingDetails ? Boolean(existingDetails.open) : Boolean(b.inheritedExpanded);
  // 继承区折叠态变化、或刚展开但尚未完成惰性渲染时，走整段重建保证容器结构完整。
  if (expanded !== Boolean(b.inheritedExpanded)) return false;
  if (expanded && b.inheritedCount > 0 && !b.inheritedRendered) return false;
  const messages = b.messages || [];
  if (!messages.length) return false;
  let inheritedCount = 0;
  const indexById = new Map();
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (msg?.id == null) return false;
    if (msg.inherited) inheritedCount++;
    indexById.set(String(msg.id), index);
  }
  if (inheritedCount !== Number(b.inheritedCount || 0)) return false;
  const inheritedVisible = Boolean(expanded && b.inheritedRendered);
  if (!view?.cards?.size) return false;
  const renderedIndexes = [];
  for (const [id, card] of view.cards) {
    const index = indexById.get(String(id));
    if (index === undefined || !card?.node) return false;
    renderedIndexes.push(index);
    const msg = messages[index];
    if (Object.hasOwn(card, 'branchInherited') && card.branchInherited !== Boolean(msg.inherited)) return false;
  }
  for (let i = 1; i < renderedIndexes.length; i++) {
    if (renderedIndexes[i] <= renderedIndexes[i - 1]) return false;
  }
  const renderedIds = new Set(Array.from(view.cards.keys(), String));
  let seenNew = false;
  for (const msg of messages) {
    // 折叠态继承消息未挂载 DOM，不应阻断自有消息的增量更新。
    if (msg.inherited && !inheritedVisible) continue;
    if (renderedIds.has(String(msg.id))) {
      if (seenNew) return false;
      continue;
    }
    // 新增继承消息需要插入折叠容器内部，保持整段渲染避免破坏既有结构。
    if (msg.inherited) return false;
    seenNew = true;
  }
  return true;
}

function updateBranchHistoryIncrementally(b, view, log, options = {}) {
  const prevScrollTop = log.scrollTop, prevHeight = log.scrollHeight;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  const inheritedVisible = Boolean(b.inheritedExpanded && b.inheritedRendered);
  for (const timer of view.pendingTurns.values()) clearTimeout(timer);
  view.pendingTurns.clear();
  for (let index = 0; index < b.messages.length; index++) {
    const msg = b.messages[index];
    if (msg?.inherited && !inheritedVisible) continue;
    updateBranchMessage(b, msg, true, index);
    const card = view.cards.get(msg.id);
    if (!card) continue;
    card.branchInherited = Boolean(msg.inherited);
    if (card.node?.dataset) card.node.dataset.branchMsg = String(msg.id);
  }
  if (options.preserveHeight) log.scrollTop = prevScrollTop + log.scrollHeight - prevHeight;
  else if (atBottom || b.followBottom) log.scrollTop = log.scrollHeight;
  else log.scrollTop = prevScrollTop;
}

function renderBranchHistory(b, options = {}) {
  const view = b.view || createBranchMessageView(b), log = $('branchLog');
  if (canUpdateBranchHistoryIncrementally(b, view, options)) {
    updateBranchHistoryIncrementally(b, view, log, options);
    return;
  }
  const prevScrollTop = log.scrollTop, prevHeight = log.scrollHeight;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  const existingDetails = log.querySelector?.(':scope > .branch-inherited') || null;
  const expanded = existingDetails ? Boolean(existingDetails.open) : Boolean(b.inheritedExpanded);
  for (const timer of view.pendingTurns.values()) clearTimeout(timer);
  view.pendingTurns.clear();
  // 单遍遍历生成分组与 ID->索引映射，消除 indexOf/findIndex 带来的 O(n^2) 开销。
  const historyEntries = [], ownEntries = [], indexById = new Map();
  for (let index = 0; index < b.messages.length; index++) {
    const msg = b.messages[index];
    const entry = {msg, index};
    if (msg?.id != null) indexById.set(String(msg.id), entry);
    if (msg?.inherited) historyEntries.push(entry);
    else ownEntries.push(entry);
  }
  const renderEntry = entry => renderCard(entry.msg, entry.index, undefined, view);
  const inheritedHtml = historyEntries.length
    ? `<details class="branch-inherited"${expanded ? ' open' : ''} data-inherited-rendered="${expanded ? '1' : '0'}"><summary>继承的上下文 · 本页 ${historyEntries.length} 条</summary><div class="branch-inherited-body" data-inherited-body="1" data-inherited-rendered="${expanded ? '1' : '0'}">${expanded ? historyEntries.map(renderEntry).join('') : ''}</div></details>`
    : '';
  b.inheritedExpanded = expanded;
  b.inheritedCount = historyEntries.length;
  b.inheritedRendered = Boolean(historyEntries.length && expanded);
  log.innerHTML = inheritedHtml + ownEntries.map(renderEntry).join('');
  view.cards.clear();
  for (const node of log.querySelectorAll(':scope > [data-msg-id], :scope > .branch-inherited > .branch-inherited-body > [data-msg-id], :scope > .branch-inherited > [data-msg-id]')) {
    registerBranchCardNode(node, indexById, view);
  }
  if (historyEntries.length) bindBranchInheritedToggle(b, log, view);
  if (options.preserveHeight) log.scrollTop = prevScrollTop + log.scrollHeight - prevHeight;
  else if (atBottom || b.followBottom) log.scrollTop = log.scrollHeight;
  else log.scrollTop = prevScrollTop;
}

function updateBranchMessage(b, msg, flush = true, knownIndex = -1) {
  if (!msg || !b?.view) return;
  // 折叠态继承消息尚未生成 DOM，避免误把卡片追加到主日志区。
  if (msg.inherited && !b.view.cards.has(msg.id)) return;
  const index = knownIndex >= 0 ? knownIndex : findBranchMessageIndex(b, msg);
  if (index < 0) return;
  const card = b.view.cards.get(msg.id);
  if (card) {
    card.index = index;
    card.sig = null;
  }
  b.view.scheduleTurn(msg, flush);
}

function applyBranchSnapshot(b, data, options = {}) {
  if (!b || !isBranchSnapshotPayload(data, b.thread?.id)) return false;
  const fromCache = Boolean(options.fromCache);
  const incomingVersion = branchValidVersion(data.version) ? data.version : '';
  const incomingLiveStamp = extractBranchLiveStamp(data);
  if (!fromCache && incomingVersion && b.hasSnapshot && b.renderedVersion === incomingVersion) {
    b.version = incomingVersion;
    b.liveStamp = '';
    b.ready = true;
    b.delay = 500;
    branchControls(b);
    branchMarkReadIfNeeded(b);
    return true;
  }
  if (data.thread && typeof data.thread === 'object') {
    const nextThread = fromCache ? {...data.thread} : data.thread;
    b.thread = b.thread ? mergeThreadKeepingTurnControl(b.thread, nextThread) : nextThread;
  }
  const incomingMessages = fromCache
    ? data.messages.map(item => (item && typeof item === 'object' ? {...item} : item))
    : data.messages;
  // 缓存仅用于首屏 0ms 渲染；网络快照与主会话保持同一合并保护，防止短快照冲短思考/轨迹。
  b.messages = fromCache
    ? incomingMessages
    : (typeof mergeLiveMessages === 'function' ? mergeLiveMessages(incomingMessages, b.messages, true) : incomingMessages);
  b.before = data.before;
  b.hasSnapshot = true;
  b.fromCache = fromCache;
  b.version = incomingVersion;
  b.liveStamp = incomingVersion ? '' : incomingLiveStamp;
  if (!fromCache) {
    b.renderedVersion = incomingVersion;
    b.ready = true;
    b.delay = 500;
    writeBranchCache(b.thread.id, data);
    branchMarkReadIfNeeded(b);
  }
  syncBranchSidebarThread(b.thread);
  renderBranchHistory(b);
  branchControls(b);
  return true;
}

// 供 openBranch 与 connectBranchView 复用的 0ms 同步内存缓存首显路径。
function hydrateBranchFromCache(b, options = {}) {
  if (!b?.thread?.id || (b.hasSnapshot && !options.force)) {
    return {hit: false, source: '', version: b?.version || '', liveStamp: b?.liveStamp || ''};
  }
  const entry = readBranchCacheEntry(b.thread.id);
  if (!entry) return {hit: false, source: '', version: '', liveStamp: ''};
  if (!applyBranchSnapshot(b, entry.data, {fromCache: true})) {
    return {hit: false, source: '', version: '', liveStamp: ''};
  }
  return {
    hit: true,
    source: entry.source,
    version: b.version || '',
    liveStamp: b.liveStamp || '',
  };
}

function hydrateBranchFromIdb(b, cacheSeq) {
  if (!b?.thread?.id || b.hasSnapshot || !branchDetailUnlocked() || typeof idbGetDetail !== 'function') return;
  const path = branchThreadPath(b.thread.id);
  const gen = branchCacheGen();
  void idbGetDetail(path).then(rec => {
    if (side !== b || b.cacheSeq !== cacheSeq || b.hasSnapshot || b.ready) return;
    if (gen !== branchCacheGen() || !branchDetailUnlocked()) return;
    if (!rec || !rec.data || !branchValidVersion(rec.version) || rec.data.version !== rec.version) return;
    if (!isBranchSnapshotPayload(rec.data, b.thread.id)) return;
    if (typeof putMemDetail === 'function') putMemDetail(path, rec.data);
    applyBranchSnapshot(b, rec.data, {fromCache: true});
  }).catch(() => {});
}

// 轻量 HTTP GET slim=1 拉取，与冷 WS 握手并行抢先首显；也供 turn_done 复用避免重连 WS。
async function fetchBranchSlimHttp(b, options = {}) {
  if (!b?.thread?.id || side !== b) return null;
  const ws = options.socket ?? b.socket;
  const startEpoch = b.snapshotEpoch || 0;
  const knownVersion = options.useKnownVersion && b.hasSnapshot && branchValidVersion(b.version) ? b.version : '';
  cancelBranchHttp(b);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  b.httpController = controller;
  const httpSeq = b.httpSeq = (b.httpSeq || 0) + 1;
  const path = branchThreadPath(b.thread.id);
  const url = `${path}?${buildBranchQuery({knownVersion})}`;
  try {
    const fetchOpts = {silent: true};
    if (controller) fetchOpts.signal = controller.signal;
    const data = await apiFetch(url, fetchOpts);
    if (side !== b || b.httpSeq !== httpSeq) return null;
    if (ws && b.socket !== ws) return null;
    if (controller?.signal?.aborted) return null;
    // 若在途期间已有 WS 快照或更新事件抵达，跳过较旧的 HTTP 回包避免状态回退。
    if ((b.snapshotEpoch || 0) !== startEpoch) return null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.unchanged) {
      if (knownVersion && data.version === knownVersion && b.hasSnapshot) {
        b.ready = true;
        b.delay = 500;
        branchControls(b);
      }
      return data;
    }
    if (!isBranchSnapshotPayload(data, b.thread.id)) return null;
    applyBranchSnapshot(b, data, {fromCache: false});
    return data;
  } catch (_) {
    return null;
  } finally {
    if (b.httpController === controller) b.httpController = null;
  }
}

function syncBranchSlimSnapshot(b, options = {}) {
  if (!b?.thread?.id || side !== b) return Promise.resolve(null);
  return fetchBranchSlimHttp(b, {
    socket: b.socket,
    useKnownVersion: Boolean(options.useKnownVersion),
  });
}

// 供 90_events_init.js 悬停或预打开侧边对话时预热 slim=1 缓存，按线程去重。
function prefetchBranchDetail(threadId, options = {}) {
  if (!threadId || !branchDetailUnlocked()) return Promise.resolve(null);
  syncBranchLiveCacheGen();
  const key = String(threadId);
  if (branchPrefetches.has(key)) return branchPrefetches.get(key);
  const cached = !options.force ? readBranchCacheEntry(threadId) : null;
  const knownVersion = cached && branchValidVersion(cached.data?.version) ? cached.data.version : '';
  const url = `${branchThreadPath(threadId)}?${buildBranchQuery({knownVersion, peek: true})}`;
  const promise = apiFetch(url, {silent: true}).then(data => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.unchanged) return cached?.data || null;
    if (!isBranchSnapshotPayload(data, threadId)) return null;
    writeBranchCache(threadId, data);
    return data;
  }).catch(() => null).finally(() => {
    if (branchPrefetches.get(key) === promise) branchPrefetches.delete(key);
  });
  branchPrefetches.set(key, promise);
  return promise;
}

function mergeBranchTurnView(b, result) {
  b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
  b.renderedVersion = '';
  b.version = '';
  b.liveStamp = '';
  evictBranchCaches(b.thread?.id);
  if (result.thread) b.thread = mergeThreadKeepingTurnControl(b.thread, result.thread);
  settlePreviousTurn(b.messages, result);
  for (const msg of [result.user_message, result.assistant_message]) {
    if (msg && !b.messages.some(item => item.id === msg.id)) b.messages.push(msg);
  }
  syncBranchSidebarThread(b.thread);
  renderBranchHistory(b);
  branchControls(b);
}

function prependBranchMessages(b, page) {
  const log = $('branchLog'), height = log.scrollHeight, top = log.scrollTop;
  b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
  b.renderedVersion = '';
  b.messages = (page.messages || []).concat(b.messages);
  b.before = page.before;
  // 整组重建会按新数组下标重算 data-msg-idx，随后恢复旧阅读锚点。
  renderBranchHistory(b, {preserveHeight: true});
  log.scrollTop = top + log.scrollHeight - height;
}

async function loadBranchOlder(b) {
  if (!b?.before || b.paging) return;
  b.paging = true;
  branchControls(b);
  const cursor = b.before, ws = b.socket;
  try {
    const query = buildBranchQuery({before: cursor, peek: true});
    const page = await apiFetch(`${branchThreadPath(b.thread.id)}?${query}`, {silent: true});
    if (side !== b || b.socket !== ws || b.before !== cursor) return;
    prependBranchMessages(b, page);
  } catch (err) {
    showToast(err.message);
  } finally {
    b.paging = false;
    branchControls(b);
  }
}

function branchQuestionRefreshResult(thread, pendingId) {
  const pending = thread?.pending_question || null;
  const same = pending && String(pending.id ?? pending.question_id ?? '') === String(pendingId ?? '');
  return {thread, pending, expired: pendingId != null && String(pendingId) !== '' ? !same : !pending};
}

function applyBranchTurnQuestion(b, event) {
  if (!b || String(event?.thread_id || b.thread.id) !== String(b.thread.id)) return;
  const threadId = b.thread.id;
  b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
  b.renderedVersion = '';
  b.version = '';
  b.liveStamp = '';
  evictBranchCaches(threadId);
  const previousPending = b.thread.pending_question || null;
  const awaiting = Boolean(event.awaiting_input && event.pending_question);
  const pending = awaiting ? event.pending_question : null;
  const eventAction = String(event.event || event.action || '').toLowerCase();
  const questionState = questionStateFromThread({...event, awaiting_input: awaiting});
  b.thread = applyThreadQuestionState(b.thread, questionState);
  syncBranchSidebarThread(b.thread);
  const ownerMsg = findQuestionOwnerMessage(b.messages, pending || previousPending);
  if (pending && ownerMsg) {
    ownerMsg.awaiting_input = true;
    ownerMsg.pending_question = pending;
    ownerMsg.pending_question_count = questionState.pending_question_count;
    const card = b.view?.cards.get(ownerMsg.id);
    if (card) card.sig = null;
    updateBranchMessage(b, ownerMsg, true);
  } else if (!pending && previousPending && ownerMsg) {
    const resolution = resolveQuestionResolution(previousPending, {action: eventAction, payload: event});
    applyQuestionResolutionToMessage(ownerMsg, previousPending, resolution);
    // cancelled 已终结该提问：同步清理消息回退字段，避免同题 pending 卡片残留。
    ownerMsg.awaiting_input = false;
    ownerMsg.pending_question = null;
    ownerMsg.pending_question_count = 0;
    const card = b.view?.cards.get(ownerMsg.id);
    if (card) card.sig = null;
    updateBranchMessage(b, ownerMsg, true);
  } else if (pending || previousPending) {
    // 新 assistant 尚未进入分支消息列表时静默补取详情，拿到真实归属卡片后再挂载完整选项。
    void refreshBranchQuestionThread(threadId).catch(() => {});
  }
  branchControls(b);
}

async function refreshBranchQuestionThread(threadId, pendingId = '') {
  const b = side;
  if (!b || String(b.thread?.id) !== String(threadId)) return {expired: false, pending: null, thread: null};
  const ws = b.socket;
  const startEpoch = b.snapshotEpoch || 0;
  const data = await apiFetch(`${branchThreadPath(threadId)}?${buildBranchQuery({})}`, {silent: true});
  if (side !== b || String(b.thread?.id) !== String(threadId)) return {expired: false, pending: null, thread: null};
  // 重连快照已经到达时，不让较旧的 HTTP 详情回盖新状态。
  if (b.socket !== ws || (b.snapshotEpoch || 0) !== startEpoch) return branchQuestionRefreshResult(b.thread, pendingId);
  if (isBranchSnapshotPayload(data, threadId)) {
    applyBranchSnapshot(b, data, {fromCache: false});
  }
  return branchQuestionRefreshResult(b.thread, pendingId);
}

function connectBranchView(b, options = {}) {
  if (side !== b) return;
  b.cacheSeq = (b.cacheSeq || 0) + 1;
  // 切换或建连时优先检查内存 SWR 缓存，未命中则异步读 IDB 并与 HTTP slim=1 + WS 并行竞速。
  if (!b.hasSnapshot && !options.skipCache) {
    const cacheHit = hydrateBranchFromCache(b);
    if (!cacheHit.hit) hydrateBranchFromIdb(b, b.cacheSeq);
  }
  const canUseCursor = Boolean(b.hasSnapshot && !options.forceSnapshot);
  const sentVersion = canUseCursor && branchValidVersion(b.version) ? b.version : '';
  const sentLiveStamp = !sentVersion && canUseCursor && branchValidVersion(b.liveStamp) ? b.liveStamp : '';
  const wsQuery = buildBranchQuery({knownVersion: sentVersion, liveStamp: sentLiveStamp});
  const ws = b.socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/threads/${encodeURIComponent(b.thread.id)}?${wsQuery}`);
  const shouldFetchHttp = Boolean(!options.skipHttpFetch && (options.forceHttpFetch || !b.hasSnapshot || b.fromCache));
  if (shouldFetchHttp) {
    void fetchBranchSlimHttp(b, {socket: ws, useKnownVersion: Boolean(sentVersion)});
  }
  ws.onmessage = e => {
    if (side !== b || ws !== b.socket) return;
    let event;
    try { event = JSON.parse(e.data); } catch { return; }
    if (event.type === 'slot_redirect' && event.thread_id === b.thread.id) {
      b.delay = 120;
      ws.close();
      return;
    }
    if (event.type === 'snapshot') {
      cancelBranchHttp(b);
      b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
      if (event.unchanged) {
        const okVer = branchValidVersion(sentVersion) && event.version === sentVersion;
        const okLive = branchValidVersion(sentLiveStamp) && event.live_stamp === sentLiveStamp;
        if ((okVer || okLive) && b.hasSnapshot) {
          b.ready = true;
          b.delay = 500;
          branchControls(b);
          branchMarkReadIfNeeded(b);
          return;
        }
        connectBranchView(b, {forceSnapshot: true, skipHttpFetch: true, skipCache: true});
        ws.close();
        return;
      }
      applyBranchSnapshot(b, event, {fromCache: false});
      return;
    }
    if (event.type === 'thread_state' && event.thread) {
      const before = JSON.stringify([b.thread.pending_question, b.thread.awaiting_input]);
      syncBranchThread(event.thread);
      syncBranchSidebarThread(b.thread);
      if (before !== JSON.stringify([b.thread.pending_question, b.thread.awaiting_input])) {
        b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
        b.renderedVersion = '';
        const msg = b.messages.findLast(item => item.role === 'assistant');
        if (msg) updateBranchMessage(b, msg);
      }
      return;
    }
    if (event.type === 'turn_question') {
      applyBranchTurnQuestion(b, event);
      return;
    }
    if (event.type === 'turn_instructions') {
      const msg = b.messages.find(item => item.id === event.message_id);
      if (msg) {
        b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
        b.renderedVersion = '';
        msg.instructions = event.instructions;
        updateBranchMessage(b, msg);
      }
      return;
    }
    if (event.type === 'turn_update') {
      const msg = b.messages.find(item => item.id === event.message_id);
      if (!msg) return;
      const update = applyTurnUpdateToMessage(msg, event);
      if (update.ignored) return;
      b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
      b.renderedVersion = '';
      const card = b.view?.cards.get(msg.id);
      if (card && (update.promptDispatchedChanged || update.lockQueueChanged)) card.sig = null;
      if (update.lockQueueChanged) stageCache.delete(msg);
      // thinking、tool_events、subagent_runs、telemetry 均可独立触发，不能再以 content 作为前置守卫。
      if (update.shouldSchedule) b.view.scheduleTurn(msg);
      return;
    }
    if (event.type === 'queued_turn_started') {
      mergeBranchTurnView(b, event);
      return;
    }
    if (event.type === 'turn_done' || event.type === 'turn_started') {
      b.snapshotEpoch = (b.snapshotEpoch || 0) + 1;
      b.renderedVersion = '';
      b.version = '';
      b.liveStamp = '';
      evictBranchCaches(b.thread.id);
      b.thread = threadAfterTurnEvent(b.thread, event);
      syncBranchSidebarThread(b.thread);
      branchControls(b);
      const msg = b.messages.find(item => item.id === event.message_id);
      if (event.type === 'turn_done' && msg) {
        if (typeof event.content === 'string') msg.content = event.content;
        if (event.error_text) msg.error_text = event.error_text;
        msg.status = event.status || 'done';
        updateBranchMessage(b, msg);
      }
      // 保留既有 WS 长连接，按 slim=1 轻量同步跨窗口消息与终态指标，避免重连再拉 16 条全量非 slim 快照。
      if (!b.pending && (event.type === 'turn_done' || !msg)) {
        void syncBranchSlimSnapshot(b, {useKnownVersion: false});
      }
    }
  };
  ws.onclose = e => {
    if (side !== b || ws !== b.socket) return;
    b.ready = false;
    branchControls(b);
    if ([4403, 4404].includes(e.code)) {
      evictBranchCaches(b.thread?.id);
      closeBranch();
      showToast('无法打开分支：会话不存在或需要解锁');
      return;
    }
    b.retry = setTimeout(() => connectBranchView(b, {skipHttpFetch: true}), b.delay);
    b.delay = Math.min(10000, b.delay * 2);
  };
}

// 供 openBranch、提问提交/跳过/过期刷新复用的安全分支同步钩子；不暴露 side 私有对象。
if (typeof window !== 'undefined') {
  window.TailAIBranchView = {
    getOpenThreadId() { return side?.thread?.id || ''; },
    getThread(threadId) {
      return side && String(side.thread?.id) === String(threadId) ? side.thread : null;
    },
    getView(threadId) {
      return side && String(side.thread?.id) === String(threadId) ? side.view : null;
    },
    hydrateFromCache(threadId) {
      if (!side || String(side.thread?.id) !== String(threadId)) {
        return {hit: false, source: '', version: '', liveStamp: ''};
      }
      return hydrateBranchFromCache(side);
    },
    prefetch(threadId, options = {}) { return prefetchBranchDetail(threadId, options); },
    sync(threadId, options = {}) {
      if (!side || String(side.thread?.id) !== String(threadId)) return Promise.resolve(null);
      return syncBranchSlimSnapshot(side, options);
    },
    syncThread(threadId, update) {
      if (!side || !update || String(side.thread?.id) !== String(threadId)) return false;
      syncBranchThread(update);
      syncBranchSidebarThread(side.thread);
      branchControls(side);
      return true;
    },
    mergeTurn(threadId, result) {
      if (!side || String(side.thread?.id) !== String(threadId)) return false;
      mergeBranchTurnView(side, result);
      return true;
    },
    refresh(threadId, pendingId = '') { return refreshBranchQuestionThread(threadId, pendingId); },
    reconnect(threadId, options = {}) {
      if (!side || String(side.thread?.id) !== String(threadId)) return false;
      const previous = side.socket;
      connectBranchView(side, options);
      previous?.close?.();
      return true;
    },
    scrollToBottom(threadId) {
      if (!side || String(side.thread?.id) !== String(threadId)) return false;
      side.followBottom = true;
      const log = $('branchLog');
      if (log) log.scrollTop = log.scrollHeight;
      return true;
    },
  };
}

function appendBranchQuote(text) {
  const input = $('branchInput'), quote = String(text || '').trim();
  if (!input || !quote) return false;
  input.value = [String(input.value || '').replace(/\s+$/, ''), `> ${quote}`].filter(Boolean).join('\n');
  if (typeof Event !== 'undefined') input.dispatchEvent?.(new Event('input', {bubbles: true}));
  focusWithoutKeyboard(input);
  return true;
}
